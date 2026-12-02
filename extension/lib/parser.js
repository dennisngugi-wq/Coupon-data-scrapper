/* Coupon parsing: OCR lines -> coupon rows -> workbook rows.
 *
 * Works in the extension page (globalThis.CouponParser) and in Node (module.exports)
 * so it can be tested against verified data.
 *
 * A "line" is an OCR text segment: { text, x0, y0, x1, y1, score } in image pixels.
 */
(function (root) {
  "use strict";

  const BRANDS = (root.COUPON_BRANDS || []).slice().sort((a, b) => b.length - a.length);

  // ------------------------------------------------------------------ helpers
  const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
  const cx = (l) => (l.x0 + l.x1) / 2;
  const cy = (l) => (l.y0 + l.y1) / 2;
  const num = (s) => parseFloat(String(s).replace(/,/g, ""));
  const money = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
  const round2 = (v) => Math.round(v * 100) / 100;

  function detectBrand(description) {
    const plain = description.replace(/[®™]/g, "");
    const low = plain.toLowerCase();
    for (const brand of BRANDS) {
      if (low.startsWith(brand.toLowerCase())) {
        const rest = plain.slice(brand.length);
        if (!rest || " ,-".includes(rest[0])) return brand;
      }
    }
    return null;
  }

  function detectChannel(text) {
    const online = /\+\s*(?:ONLINE|0NLINE|ON1INE)\b/i.test(text);
    const business = /\+\s*BUSINESS\s*CENTER\b/i.test(text);
    if (online && business) return "Online, Business Center";
    if (online) return "Online";
    if (business) return "Business Center";
    return null;
  }

  function cleanDescription(lines) {
    let t = norm(lines.join(" "));
    t = t.replace(/(\w)-\s+(\w)/g, "$1-$2");
    t = t.replace(/[”“]/g, '"').replace(/[’‘]/g, "'");
    t = t.replace(/^(?:PKG|PER)\s+/i, "").replace(/^PRICE\s+VARIES\s+/i, "");
    t = t.replace(/,(?=[^\s\d])|(?<=\D),(?=\d)/g, ", ");
    t = t.replace(/(\d)\s+0z\b/g, "$1 oz");
    t = t.replace(/(\d)\s+(OZ|LBS?|FL OZ)\b/g, (m, d, u) => `${d} ${u.toLowerCase()}`);
    return norm(t).replace(/^[\s,]+|[\s,]+$/g, "");
  }

  function parseLimit(text) {
    if (/NO\s+LIMIT/i.test(text)) return "NO LIMIT";
    const m = text.match(/LIMIT\s*(\d+)\s*(EACH|PER\s+SIZE)?/i);
    if (!m) return null;
    return `LIMIT ${m[1]}` + (m[2] ? ` ${norm(m[2]).toUpperCase()}` : "");
  }

  // ------------------------------------------------------------ weekly pages
  const LABEL_RE = /^(?:FEATURED|SEASONAL)\s+ITEM$/i;
  const NEW_PRICE_RE = /^(?:NEW\s+LOWER\s+PRICE|NEW(?:\s+AT\s+THE\s+FOOD\s+COURT)?)$/i;
  const SAVE_RE = /^SAVE\s*\$?\s*\d/i;
  const AFTER_RE = /\$\s*[\d,]+(?:\.\d+)?\s+(?:AFTER|OFF)\b/i;
  const OFF_PER_RE = /^\$?[\d,]+(?:\.\d+)?\s*(?:OFF\b|PER\s+(?:LB|PKG|EA)\b)/i;
  const PER_PRICE_RE = /^\$?\s*[\d,]+(?:\.\d+)?\s*PER\s+(?:LB|PKG|EA)\b/i;
  const PRICE_ONLY_RE = /^\$\s*[\d,]+(?:\.\d+)?\s*$/;
  const PRICE_VARIES_RE = /^PRICE\s+VARIES$/i;
  const RANGE_RE = /^\$\s*[\d,]+\s*-\s*\$\s*[\d,]+\s*OFF/i;
  const META_RE = /^(?:ITEM\s+\d|SHOP\s+ONLINE|SELECTION\s+VARIES|PRICING\s+MAY\s+VARY|LIMIT\b|NO\s+LIMIT|VALID\b|KEEP\s+FROZEN|NET\s+WT|CONT\.)/i;

  const isAnchor = (t) => {
    t = norm(t);
    return LABEL_RE.test(t) || NEW_PRICE_RE.test(t) || SAVE_RE.test(t) || AFTER_RE.test(t) ||
      PRICE_ONLY_RE.test(t) || PER_PRICE_RE.test(t) || OFF_PER_RE.test(t) || PRICE_VARIES_RE.test(t) ||
      RANGE_RE.test(t);
  };
  const isHeaderLine = (t) => {
    t = norm(t);
    return isAnchor(t) || /^OFF$/i.test(t) || /^(?:SAVE|PKG|PER)\s*$/i.test(t) ||
      /^\$?[\d,]+(?:\.\d+)?\s*(?:OFF|PER\s+(?:LB|PKG|EA))\b/i.test(t);
  };

  function columnBounds(anchors, width, height) {
    const centers = [...new Set(anchors.map((a) => Math.round(a.x0 / 20) * 20))].sort((a, b) => a - b);
    const merged = [];
    for (const c of centers) {
      if (merged.length && c - merged[merged.length - 1] < 80) merged[merged.length - 1] = (merged[merged.length - 1] + c) / 2;
      else merged.push(c);
    }
    if (merged.length >= 2) {
      const b = [[0, (merged[0] + merged[1]) / 2]];
      for (let i = 1; i < merged.length - 1; i++) b.push([(merged[i - 1] + merged[i]) / 2, (merged[i] + merged[i + 1]) / 2]);
      b.push([(merged[merged.length - 2] + merged[merged.length - 1]) / 2, width]);
      return b;
    }
    const columns = width > height ? 4 : 3;
    const cell = width / columns;
    const index = Math.min(Math.floor((merged[0] || 0) / cell), columns - 1);
    return [[index * cell, (index + 1) * cell]];
  }

  function groupAnchors(anchors) {
    const groups = [];
    for (const a of anchors.slice().sort((p, q) => p.y0 - q.y0)) {
      if (groups.length && Math.abs(a.y0 - groups[groups.length - 1][0].y0) <= 45) groups[groups.length - 1].push(a);
      else groups.push([a]);
    }
    return groups;
  }

  function parsePrice(header) {
    const h = norm(header.replace(/\*/g, ""));
    let price = null, discount = null, unit = null, m;
    if ((m = h.match(/\$\s*([\d,]+(?:\.\d+)?)\s*AFTER\s*\$?\s*([\d,]+(?:\.\d+)?)/i))) {
      price = num(m[1]); discount = num(m[2]);
    } else if ((m = h.match(/SAVE\s*\$?\s*([\d,]+(?:\.\d+)?)/i))) {
      discount = num(m[1]);
    } else if ((m = h.match(/\$\s*([\d,]+(?:\.\d+)?)\s*OFF/i))) {
      discount = num(m[1]);
    }
    if ((m = h.match(/\$\s*([\d,]+(?:\.\d+)?)\s*PER\s*(LB|EA)/i))) {
      price = num(m[1]); unit = m[2].toUpperCase();
    } else if (price === null && discount === null && (m = h.match(/\$\s*([\d,]+(?:\.\d+)?)/))) {
      price = num(m[1]);
    }
    if (/PER\s+PKG/i.test(h)) unit = "PKG";
    return { price, discount, unit };
  }

  function parseValidity(meta) {
    const m = meta.match(/VALID\s+(THROUGH\s+)?(\d{1,2}\/\d{1,2}\/\d{2,4})(?:\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4}))?/i);
    if (!m) return null;
    if (m[1]) return `Valid through ${m[2]}`;
    if (m[3]) return `${m[2]} - ${m[3]}`;
    return `Valid ${m[2]}`;
  }

  /** Weekly coupon page (grid of coupons, price/discount anchor on top of each). */
  async function parseWeeklyPage(lines, width, height, pageName, reocrLine) {
    const anchors = lines.filter((l) => isAnchor(l.text));
    const rows = [];
    for (const [left, right] of columnBounds(anchors, width, height)) {
      const col = lines.filter((l) => l.x0 >= left && l.x0 < right);
      const groups = groupAnchors(col.filter((l) => isAnchor(l.text)));
      for (let gi = 0; gi < groups.length; gi++) {
        const group = groups[gi];
        const top = Math.min(...group.map((a) => a.y0)) - 6;
        const bottom = gi + 1 < groups.length ? groups[gi + 1][0].y0 - 6 : height + 1;
        const block = col.filter((l) => l.y0 >= top && l.y0 < bottom).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
        const header = [], description = [], meta = [];
        let state = "header", lastY1 = top;
        for (const line of block) {
          const t = line.text;
          if (state === "header") {
            if (isHeaderLine(t)) { header.push(t); lastY1 = line.y1; continue; }
            state = "description";
          }
          if (state === "description") {
            if (META_RE.test(t)) { state = "meta"; meta.push(t); lastY1 = line.y1; continue; }
            if (description.length && line.y0 - lastY1 > 45) break;
            if (isAnchor(t)) break;
            description.push(line); lastY1 = line.y1;
          } else {
            if (line.y0 - lastY1 > 45) break;
            meta.push(t); lastY1 = line.y1;
          }
        }
        if (!description.length) continue;
        const descriptionLines = [];
        for (const line of description) {
          let t = line.text;
          if (reocrLine && line.score < 0.85) { // re-read low-confidence lines at higher resolution
            const better = await reocrLine(line);
            if (better && better.length >= t.length) t = better;
          }
          descriptionLines.push(t);
        }
        const headerText = norm(header.join(" "));
        const metaText = norm(meta.join(" "));
        let { price, discount, unit } = parsePrice(headerText);
        if (!headerText) continue; // packaging text with no price/discount heading
        let text = cleanDescription(descriptionLines);
        const brand = detectBrand(text);
        if (brand) text = brand + text.slice(brand.length); // "KIrkland" printed -> "Kirkland"
        let discountText = null;
        const range = headerText.match(/\$\s*([\d,]+(?:\.\d+)?)\s*-\s*\$\s*([\d,]+(?:\.\d+)?)\s*OFF/i);
        if (range) {
          discountText = `SAVE $${money(num(range[1]))} - $${money(num(range[2]))}`;
          discount = null;
        } else if (discount !== null) {
          discountText = `SAVE $${money(discount)}` + (unit === "PKG" ? " PER PKG" : unit === "LB" && !price ? " PER LB" : "");
        }
        const validity = parseValidity(metaText);
        rows.push({
          item_brand: brand,
          item_description: text,
          discount: discountText,
          discount_cleaned: discount,
          count_limit: parseLimit(metaText),
          channel: detectChannel(`${headerText} ${text} ${metaText}`),
          coupon_validity: validity,
          item_original_price: PRICE_VARIES_RE.test(headerText) ? null : price !== null ? round2(price + (discount || 0)) : null,
          sale_price: price,
          per_unit: unit === "LB" || unit === "EA" ? unit : null,
          _header: headerText,
          _page: pageName,
          _y: Math.min(...group.map((a) => a.y0)),
          _x: Math.min(...group.map((a) => a.x0)),
        });
      }
    }
    rows.sort((a, b) => Math.round(a._y / 100) - Math.round(b._y / 100) || a._x - b._x);
    return rows;
  }

  // ----------------------------------------------------------- monthly book
  const BOOK_AMOUNT_RE = /^\$\s*[\d,]+(?:\s*[-–]\s*\$?\s*[\d,]+)?\s*\*?$/;
  const BOOK_STOP_RE = /^(?:Item\s*\d|Item\b|LIMIT\b|NO\s+LIMIT|Warehouse\s+Price|Instant\s+Savings|YOUR\s+COST)/i;
  const BOOK_SKIP_RE = /^(?:Selection\s+varies|by\s+location|Shop\s+online|savings\s+on\s+a|expanded\s+selection|for\s+additional|Additional\s+(?:sizes|finishes|colors)|May\s+be\s+available|.*available\s+online|.*delivered\s+price|\*?Online\s+prices|Pricing\s+may|Online\s+Only|\+\s*(?:Online|0nline|Business))/i;
  const SEGMENT_RE = /\$\s*([\d,]+(?:\.\d{2})?)\s*OFF\b\s*/gi;
  const ALIGN = 28;

  function dollars(digits, warehouse) {
    const value = parseFloat(digits);
    if (digits.length === 3 && !digits.endsWith("00")) {
      const cents = parseFloat(`${digits[0]}.${digits.slice(1)}`);
      if (warehouse === null || warehouse === undefined || value >= warehouse) return cents;
    }
    return value;
  }

  function parseBookAmount(text, warehouse) {
    const t = String(text).replace(/[, ]/g, "");
    let m = t.match(/\$(\d+)[-–]\$?(\d+)/);
    if (m) return [dollars(m[1], warehouse), dollars(m[2], warehouse)];
    m = t.match(/\$(\d+)/);
    return m ? [dollars(m[1], warehouse), null] : [null, null];
  }

  function rowValue(row, re, label, block) {
    const inline = label.text.match(re);
    if (inline) return num(inline[1]);
    for (const l of block) {
      if (Math.abs(cy(l) - cy(label)) < 12 && l.x0 >= label.x1 - 5 && l.x0 <= label.x1 + 220) {
        const m = l.text.match(re);
        if (m) return num(m[1]);
      }
    }
    return null;
  }

  /** Monthly coupon book page. `reocr(box)` re-reads a SAVE heading's amount (async, optional). */
  async function parseBookPage(lines, width, height, pageName, reocr) {
    const anchors = [];
    for (const line of lines) {
      if (!/^SAVE\b/i.test(line.text)) continue;
      let amount = line.text.slice(4).trim();
      if (!/\d/.test(amount)) {
        const below = lines.filter((o) => o !== line && BOOK_AMOUNT_RE.test(o.text.replace(/ /g, "")) &&
          o.y0 >= line.y0 - 5 && o.y0 <= line.y1 + 45 && Math.abs(o.x0 - line.x0) < 60);
        if (below.length) amount = below.sort((a, b) => a.y0 - b.y0)[0].text;
      }
      anchors.push({ line, amount });
    }
    const heads = new Set(anchors.map((a) => a.line));
    const amountLines = new Set(lines.filter((o) => BOOK_AMOUNT_RE.test(o.text.replace(/ /g, "")) &&
      anchors.some(({ line: a }) => o.y0 >= a.y0 - 5 && o.y0 <= a.y1 + 45 && Math.abs(o.x0 - a.x0) < 60)));

    const rows = [];
    for (const { line: anchor, amount: amountRaw } of anchors) {
      let amountText = amountRaw;
      const right = Math.min(width, ...anchors.filter(({ line: a }) => a.x0 > anchor.x0 + 100 && Math.abs(cy(a) - cy(anchor)) < 120).map(({ line: a }) => a.x0));
      const bottom = Math.min(height, ...anchors.filter(({ line: a }) => a.y0 > anchor.y1 + 10 && a.x0 < right - 50 && a.x1 > anchor.x0 - 10).map(({ line: a }) => a.y0));
      const block = lines.filter((o) => o.y0 >= anchor.y0 - 25 && o.y0 < bottom && o.x0 >= anchor.x0 - ALIGN && o.x0 < right - 15 && !heads.has(o))
        .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

      const description = [];
      let stopped = false;
      for (const l of block) {
        if (amountLines.has(l) || l.y1 <= anchor.y1 - 5) continue;
        if (Math.abs(l.x0 - anchor.x0) > ALIGN) continue;
        if (BOOK_STOP_RE.test(l.text)) stopped = true;
        if (stopped || BOOK_SKIP_RE.test(l.text)) continue;
        description.push(l.text);
      }
      const meta = block.map((o) => o.text).join(" ");
      let limit = parseLimit(meta);
      const badges = lines.filter((o) => Math.abs(cy(o) - cy(anchor)) < 45 && o.x0 >= anchor.x0 - 10 && o.x0 < right).map((o) => o.text).join(" ");

      const warehouse = block.find((o) => /^Warehouse\s+Price/i.test(o.text));
      const original = warehouse ? rowValue(null, /\$?\s*([\d,]+\.\d{2})/, warehouse, block) : null;
      const savingsLine = block.find((o) => /^Instant\s+Savings/i.test(o.text));
      const printedSavings = savingsLine ? rowValue(null, /([\d,]+\.\d{2})/, savingsLine, block) : null;

      if (!/\d/.test(amountText) && printedSavings === null && reocr) {
        amountText = (await reocr({ x0: anchor.x0, y0: anchor.y0, y1: anchor.y1 })) || amountText;
      }
      let [low, high] = parseBookAmount(amountText, original);
      if (printedSavings !== null && high === null) low = printedSavings;

      const base = { channel: detectChannel(badges), _header: `SAVE ${amountText}`, _page: pageName, _y: anchor.y0, _x: anchor.x0 };
      const joined = cleanDescription(description);
      const segments = [...joined.matchAll(SEGMENT_RE)];
      if (segments.length) {
        const prefix = joined.slice(0, segments[0].index).replace(/^[\s,]+|[\s,]+$/g, "");
        if (limit) limit = limit.replace(/\s+EACH$/, "");
        segments.forEach((m, i) => {
          const end = i + 1 < segments.length ? segments[i + 1].index : joined.length;
          let body = joined.slice(m.index + m[0].length, end).replace(/^[\s,]+|[\s,]+$/g, "").replace(/\s+AND\/OR$/, "");
          const text = prefix ? `${prefix} ${body}`.trim() : body;
          if (text) rows.push(bookRow(text, num(m[1]), null, limit, base));
        });
        continue;
      }
      if (!joined) continue;
      if (high !== null) rows.push(bookRow(joined, null, null, limit, base, `SAVE $${money(low)} - $${money(high)}`));
      else rows.push(bookRow(joined, low, original, limit, base));
    }
    rows.sort((a, b) => Math.round(a._y / 60) - Math.round(b._y / 60) || a._x - b._x);
    return rows;
  }

  function bookRow(text, value, original, limit, base, discountText) {
    return {
      item_brand: detectBrand(text),
      item_description: text,
      discount: discountText || (value !== null && value !== undefined ? `SAVE $${money(value)}` : null),
      discount_cleaned: value,
      count_limit: limit,
      item_original_price: original,
      coupon_validity: null,
      ...base,
    };
  }

  // ------------------------------------------------------- workbook formats
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function ordinal(d) {
    const s = d % 100 >= 11 && d % 100 <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[d % 10] || "th";
    return `${d}${s}`;
  }
  const proseDate = (mdy) => { const [m, d] = mdy.split("/").map(Number); return `${MONTHS[m - 1]} ${ordinal(d)}`; };

  function weeklyPeriod(validity, articlePeriod) {
    if (!validity) return articlePeriod;
    const start = (articlePeriod || "").split(" and go through ")[0] || null;
    let m = validity.match(/^(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4})$/);
    if (m) return `${proseDate(m[1])} and go through ${proseDate(m[2])}`;
    m = validity.match(/^Valid through (\d{1,2}\/\d{1,2}\/\d{2,4})$/i);
    if (m && start) return `${start} and go through ${proseDate(m[1])}`;
    m = validity.match(/^Valid (\d{1,2}\/\d{1,2}\/\d{2,4})$/i);
    if (m) return `${proseDate(m[1])} and go through ${proseDate(m[1])}`;
    return articlePeriod;
  }
  function weeklyDiscount(save) {
    if (!save) return null;
    const m = save.match(/^SAVE\s+(\$[\d.,]+(?:\s*-\s*\$[\d.,]+)?)\s*(.*)$/i);
    if (!m) return save;
    return `${m[1]} OFF${m[2].trim() ? " " + m[2].trim() : ""}`;
  }
  function weeklyArticleName(title) {
    const m = String(title).trim().match(/^(Costco\s+\w+\s+\d+\w*)\s+\d{4}\s+Coupons$/i);
    return m ? `${m[1]} Weekly Insider Deals` : title;
  }

  /** Coupon rows -> the 11 workbook columns for the chosen format. */
  function toSheetRows(rows, article, mode, scrapedAt) {
    const publish = article.publishDate;
    const name = mode === "weekly" ? weeklyArticleName(article.title) : article.title;
    return rows.map((r) => {
      if (mode === "weekly") {
        const perUnitPrice = r.per_unit && !r.discount && r.sale_price !== null ? `${money(r.sale_price)} PER ${r.per_unit}` : null;
        return [scrapedAt, name, publish, r.item_brand, r.item_description, weeklyDiscount(r.discount),
          r.discount_cleaned, r.count_limit, r.channel, weeklyPeriod(r.coupon_validity, article.period),
          perUnitPrice || r.item_original_price];
      }
      return [scrapedAt, name, publish, r.item_brand, r.item_description, r.discount, r.discount_cleaned,
        r.count_limit, r.channel, article.period, r.item_original_price];
    });
  }

  function fileName(mode, article, when) {
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
    if (mode === "weekly") return `${stamp}_${ordinal(when.getDate())} ${MONTHS[when.getMonth()]} ${when.getFullYear()}_Weekly Insider Deals.xlsx`;
    const m = String(article.title).match(/(\w+ \d{4}) Coupon Book/);
    return `${stamp}_${m ? m[1] : article.title}_Coupon Books.xlsx`.replace(/[\/\\:*?"<>|]/g, "-");
  }

  /** "costco-december-2026-coupon-book" -> monthly. */
  const detectMode = (url) => (/coupon-book/i.test(url) ? "monthly" : "weekly");

  /** "...valid from November 30th through December 6th" -> "November 30th and go through December 6th". */
  function extractPeriod(text) {
    const m = String(text).match(/(?:valid|runs?|from|starts?)[^.]{0,60}?([A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th))\s*(?:through|to|until|-|–)\s*([A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th))/i);
    return m ? `${m[1]} and go through ${m[2]}` : null;
  }

  const api = { parseWeeklyPage, parseBookPage, toSheetRows, fileName, detectMode, extractPeriod, detectBrand, cleanDescription, ordinal };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CouponParser = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
