/* Background text reader (OCR). Runs RapidOCR + the coupon parsers in a Web Worker so
 * the Coupon Scraper page never freezes ("Page Unresponsive") while pages are read.
 *   in : { id, type: "init" }                         -> { id, ok }
 *   in : { id, type: "page", blob, mode, name }       -> { id, ok, rows }
 *   err: { id, ok: false, error }                                         */
"use strict";
importScripts("../vendor/ort.wasm.min.js", "brands.js", "parser.js", "rapidocr.js", "engine.js");

const here = (path) => new URL(path, self.location.href).href;
let enginePromise = null;

function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      ort.env.wasm.wasmPaths = here("../vendor/");
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
      const keys = await (await fetch(here("rec_keys.json"))).json();
      return RapidOcrJs.RapidOCR.create(ort, {
        det: here("../models/PP-OCRv6_det_small.onnx"),
        rec: here("../models/PP-OCRv6_rec_small.onnx"),
      }, keys);
    })().catch((err) => { enginePromise = null; throw err; });
  }
  return enginePromise;
}

async function decode(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return RapidOcrJs.fromRGBA(data, canvas.width, canvas.height);
}

self.onmessage = async ({ data: msg }) => {
  try {
    const ocr = await getEngine();
    if (msg.type === "init") return self.postMessage({ id: msg.id, ok: true });
    if (msg.type === "page") {
      const img = await decode(msg.blob);
      const rows = await CouponEngine.ocrPage(ocr, img, msg.mode, msg.name);
      return self.postMessage({ id: msg.id, ok: true, rows });
    }
    throw new Error(`Unknown request: ${msg.type}`);
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String((err && err.message) || err) });
  }
};
