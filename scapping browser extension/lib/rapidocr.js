/* RapidOCR in JavaScript: the same PP-OCRv6 det/rec ONNX models and the same
 * pre/post-processing as the Python `rapidocr` package (config defaults):
 *   det: limit_side_len 736 (min), mean/std 0.5, thresh 0.3, box_thresh 0.5,
 *        unclip_ratio 1.6, 2x2 dilation, "fast" box score
 *   rec: height 48, base width 320, batch 6, CTC greedy decode, text_score 0.5
 * Text on coupon images is horizontal, so boxes are axis-aligned rectangles.
 *
 * Images are { width, height, data } with data = Uint8 RGB (3 bytes per pixel).
 * Runs with onnxruntime-web in the extension page and in Node for testing.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------ image ops
  function fromRGBA(rgba, width, height) {
    const data = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2];
    }
    return { width, height, data };
  }

  function crop(img, x0, y0, x1, y1) {
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(img.width, Math.ceil(x1)); y1 = Math.min(img.height, Math.ceil(y1));
    const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0);
    const data = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      const src = ((y0 + y) * img.width + x0) * 3;
      data.set(img.data.subarray(src, src + w * 3), y * w * 3);
    }
    return { width: w, height: h, data };
  }

  /** Bilinear resize (cv2.INTER_LINEAR pixel-centre convention). */
  function resize(img, w, h) {
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    const out = new Uint8Array(w * h * 3);
    const sx = img.width / w, sy = img.height / h;
    for (let y = 0; y < h; y++) {
      let fy = (y + 0.5) * sy - 0.5; if (fy < 0) fy = 0;
      const y0 = Math.min(Math.floor(fy), img.height - 1), y1 = Math.min(y0 + 1, img.height - 1), wy = fy - y0;
      for (let x = 0; x < w; x++) {
        let fx = (x + 0.5) * sx - 0.5; if (fx < 0) fx = 0;
        const x0 = Math.min(Math.floor(fx), img.width - 1), x1 = Math.min(x0 + 1, img.width - 1), wx = fx - x0;
        const a = (y0 * img.width + x0) * 3, b = (y0 * img.width + x1) * 3, c = (y1 * img.width + x0) * 3, d = (y1 * img.width + x1) * 3;
        const o = (y * w + x) * 3;
        for (let k = 0; k < 3; k++) {
          const top = img.data[a + k] * (1 - wx) + img.data[b + k] * wx;
          const bot = img.data[c + k] * (1 - wx) + img.data[d + k] * wx;
          out[o + k] = Math.round(top * (1 - wy) + bot * wy);
        }
      }
    }
    return { width: w, height: h, data: out };
  }

  function pad(img, border, value = 255) {
    const w = img.width + border * 2, h = img.height + border * 2;
    const data = new Uint8Array(w * h * 3).fill(value);
    for (let y = 0; y < img.height; y++) {
      data.set(img.data.subarray(y * img.width * 3, (y + 1) * img.width * 3), ((y + border) * w + border) * 3);
    }
    return { width: w, height: h, data };
  }

  /** Grayscale + autocontrast (PIL ImageOps.autocontrast), returned as 3-channel. */
  function grayAutocontrast(img) {
    const n = img.width * img.height, g = new Uint8Array(n);
    let lo = 255, hi = 0;
    for (let i = 0; i < n; i++) {
      const v = Math.round((img.data[i * 3] * 299 + img.data[i * 3 + 1] * 587 + img.data[i * 3 + 2] * 114) / 1000);
      g[i] = v; if (v < lo) lo = v; if (v > hi) hi = v;
    }
    const scale = hi > lo ? 255 / (hi - lo) : 1;
    const data = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { const v = Math.round((g[i] - lo) * scale); data[i * 3] = data[i * 3 + 1] = data[i * 3 + 2] = v; }
    return { width: img.width, height: img.height, data };
  }

  function rot90(img) { // np.rot90: counter-clockwise
    const w = img.height, h = img.width, data = new Uint8Array(w * h * 3);
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const nx = y, ny = img.width - 1 - x, s = (y * img.width + x) * 3, d = (ny * w + nx) * 3;
      data[d] = img.data[s]; data[d + 1] = img.data[s + 1]; data[d + 2] = img.data[s + 2];
    }
    return { width: w, height: h, data };
  }

  /** RGB image -> normalised BGR CHW float tensor data (models were trained on BGR). */
  function toTensorBGR(img, outW, outH, target, offset = 0) {
    const plane = outW * outH;
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const s = (y * img.width + x) * 3, p = offset + y * outW + x;
      target[p] = (img.data[s + 2] / 255 - 0.5) / 0.5;
      target[p + plane] = (img.data[s + 1] / 255 - 0.5) / 0.5;
      target[p + 2 * plane] = (img.data[s] / 255 - 0.5) / 0.5;
    }
  }

  // ------------------------------------------------------------- detection
  function detPostprocess(pred, mapW, mapH, srcW, srcH) {
    const n = mapW * mapH, mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = pred[i] > 0.3 ? 1 : 0;
    const dil = new Uint8Array(n); // 2x2 dilation (anchor at kernel centre)
    for (let y = 0; y < mapH; y++) for (let x = 0; x < mapW; x++) {
      const i = y * mapW + x;
      dil[i] = mask[i] || (x > 0 && mask[i - 1]) || (y > 0 && mask[i - mapW]) || (x > 0 && y > 0 && mask[i - mapW - 1]) ? 1 : 0;
    }
    const label = new Int32Array(n), boxes = [];
    const stack = new Int32Array(n);
    let next = 0;
    for (let start = 0; start < n && boxes.length < 1000; start++) {
      if (!dil[start] || label[start]) continue;
      next++;
      let top = 0, x0 = mapW, y0 = mapH, x1 = -1, y1 = -1;
      stack[top++] = start; label[start] = next;
      while (top) {
        const i = stack[--top], x = i % mapW, y = (i - x) / mapW;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= mapW || ny >= mapH) continue;
          const j = ny * mapW + nx;
          if (dil[j] && !label[j]) { label[j] = next; stack[top++] = j; }
        }
      }
      const w = x1 - x0, h = y1 - y0;
      if (Math.min(w, h) < 3) continue;
      let sum = 0, cnt = 0; // "fast" score: mean probability inside the box
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { sum += pred[y * mapW + x]; cnt++; }
      const score = sum / cnt;
      if (score < 0.5) continue;
      const dist = (w * h * 1.6) / (2 * (w + h)); // unclip
      const ux0 = x0 - dist, uy0 = y0 - dist, ux1 = x1 + dist, uy1 = y1 + dist;
      if (Math.min(ux1 - ux0, uy1 - uy0) < 5) continue;
      const bx0 = Math.min(Math.max(Math.round(ux0 / mapW * srcW), 0), srcW);
      const bx1 = Math.min(Math.max(Math.round(ux1 / mapW * srcW), 0), srcW);
      const by0 = Math.min(Math.max(Math.round(uy0 / mapH * srcH), 0), srcH);
      const by1 = Math.min(Math.max(Math.round(uy1 / mapH * srcH), 0), srcH);
      if (bx1 - bx0 <= 3 || by1 - by0 <= 3) continue;
      boxes.push({ x0: bx0, y0: by0, x1: bx1, y1: by1, score });
    }
    // sorted_boxes: by top, then left within rows closer than 10px
    boxes.sort((a, b) => a.y0 - b.y0);
    let line = 0;
    boxes.forEach((b, i) => { if (i && b.y0 - boxes[i - 1].y0 >= 10) line++; b.line = line; });
    boxes.sort((a, b) => a.line - b.line || a.x0 - b.x0);
    return boxes;
  }

  // ------------------------------------------------------------- recognition
  function ctcDecode(probs, T, C, keys) {
    let text = "", conf = 0, count = 0, prev = -1;
    for (let t = 0; t < T; t++) {
      let best = 0, bestP = -Infinity;
      const base = t * C;
      for (let c = 0; c < C; c++) { const p = probs[base + c]; if (p > bestP) { bestP = p; best = c; } }
      if (best !== 0 && best !== prev) { text += keys[best]; conf += bestP; count++; }
      prev = best;
    }
    return { text, score: count ? conf / count : 0 };
  }

  class RapidOCR {
    constructor(ort, det, rec, keys) { this.ort = ort; this.det = det; this.rec = rec; this.keys = keys; }

    /** models: { det, rec } as URL/path or bytes; keys: array of characters from the rec model. */
    static async create(ort, models, keys, options = {}) {
      const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all", ...options };
      const det = await ort.InferenceSession.create(models.det, opts);
      const rec = await ort.InferenceSession.create(models.rec, opts);
      return new RapidOCR(ort, det, rec, ["blank", ...keys, " "]);
    }

    async detect(img) {
      let ratio = 1;
      const minSide = Math.min(img.width, img.height);
      if (minSide < 736) ratio = 736 / minSide;
      const rh = Math.max(32, Math.round(Math.floor(img.height * ratio) / 32) * 32);
      const rw = Math.max(32, Math.round(Math.floor(img.width * ratio) / 32) * 32);
      const resized = resize(img, rw, rh);
      const input = new Float32Array(3 * rw * rh);
      toTensorBGR(resized, rw, rh, input);
      const feeds = { [this.det.inputNames[0]]: new this.ort.Tensor("float32", input, [1, 3, rh, rw]) };
      const out = (await this.det.run(feeds))[this.det.outputNames[0]];
      const [, , mh, mw] = out.dims;
      return detPostprocess(out.data, mw, mh, img.width, img.height);
    }

    async recognize(crops) {
      const order = crops.map((c, i) => [c.width / c.height, i]).sort((a, b) => a[0] - b[0]).map((p) => p[1]);
      const results = new Array(crops.length);
      for (let b = 0; b < order.length; b += 6) {
        const batch = order.slice(b, b + 6);
        let maxRatio = 320 / 48;
        for (const i of batch) maxRatio = Math.max(maxRatio, crops[i].width / crops[i].height);
        const W = Math.floor(48 * maxRatio), plane = 48 * W;
        const input = new Float32Array(batch.length * 3 * plane); // zero padding
        batch.forEach((i, k) => {
          const c = crops[i];
          const rw = Math.min(W, Math.ceil(48 * c.width / c.height));
          toTensorBGR(resize(c, rw, 48), W, 48, input, k * 3 * plane);
        });
        const feeds = { [this.rec.inputNames[0]]: new this.ort.Tensor("float32", input, [batch.length, 3, 48, W]) };
        const out = (await this.rec.run(feeds))[this.rec.outputNames[0]];
        const [, T, C] = out.dims;
        batch.forEach((i, k) => { results[i] = ctcDecode(out.data.subarray(k * T * C, (k + 1) * T * C), T, C, this.keys); });
      }
      return results;
    }

    /** Full OCR: [{ text, x0, y0, x1, y1, score }], sorted top-to-bottom, left-to-right. */
    async run(img, textScore = 0.5) {
      const boxes = await this.detect(img);
      if (!boxes.length) return [];
      const crops = boxes.map((b) => {
        let c = crop(img, b.x0, b.y0, b.x1, b.y1);
        if (c.height / c.width >= 1.5) c = rot90(c);
        return c;
      });
      const recs = await this.recognize(crops);
      const lines = [];
      boxes.forEach((b, i) => {
        const text = recs[i].text.replace(/\s+/g, " ").trim();
        if (text && recs[i].score >= textScore) lines.push({ text, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, score: recs[i].score });
      });
      lines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      return lines;
    }
  }

  const api = { RapidOCR, fromRGBA, crop, resize, pad, grayAutocontrast };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.RapidOcrJs = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
