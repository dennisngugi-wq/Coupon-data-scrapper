/* OCR + parsing of one coupon page image: RapidOCR (JS) -> weekly or book parser,
 * including the same higher-resolution re-reads the Python version does. */
(function (root) {
  "use strict";
  const R = root.RapidOcrJs || (typeof require !== "undefined" && require("./rapidocr.js"));
  const P = root.CouponParser || (typeof require !== "undefined" && require("./parser.js"));

  async function ocrPage(ocr, img, mode, pageName) {
    const lines = await ocr.run(img);
    if (mode === "monthly") {
      const reocrAmount = async (a) => {
        const x0 = Math.max(0, a.x0 - 5);
        const box = R.crop(img, x0, a.y0 - 20, x0 + 230, a.y1 + 55);
        for (const scale of [1, 0.5, 0.35]) {
          const scaled = R.resize(box, box.width * scale, box.height * scale);
          const found = (await ocr.run(R.pad(scaled, 20))).map((l) => l.text).join(" ");
          const m = found.match(/\$\s*\d[\d,]*(?:\s*[-–]\s*\$?\s*[\d,]+)?/);
          if (m) return m[0];
        }
        return "";
      };
      return P.parseBookPage(lines, img.width, img.height, pageName, reocrAmount);
    }
    const reocrLine = async (line) => {
      const c = R.crop(img, line.x0 - 8, line.y0 - 8, line.x1 + 8, line.y1 + 8);
      if (!c.width || !c.height) return "";
      const scale = Math.max(3, Math.min(10, Math.floor(600 / c.width)));
      const big = R.resize(R.grayAutocontrast(c), c.width * scale, c.height * scale);
      const parts = await ocr.run(big);
      parts.sort((a, b) => Math.round(a.y0 / 20) - Math.round(b.y0 / 20) || a.x0 - b.x0);
      return parts.map((p) => p.text).join(" ").replace(/\s+/g, " ").trim();
    };
    return P.parseWeeklyPage(lines, img.width, img.height, pageName, reocrLine);
  }

  const api = { ocrPage };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CouponEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
