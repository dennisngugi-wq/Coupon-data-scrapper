/* Excel workbook in the weekly or monthly reference format (ExcelJS). */
(function (root) {
  "use strict";
  const HEADERS = ["scrape_datetime", "article_name", "publish_date", "item_brand", "item_description", "discount",
    "discount_cleaned", "count_limit", "channel", "discount_period", "item_original_price"];
  const FORMATS = {
    weekly: {
      widths: [17.8, 37.2, 11.1, 15.7, 68.9, 18.2, 15.0, 9.4, 7.2, 39.2, 16.0, 13.9],
      datetime: "yyyy/mm/dd\\ hh:mm:ss",
    },
    monthly: {
      widths: [18.66, 31.89, 11.33, 19.44, 107.89, 10.55, 15.33, 14.55, 7.33, 40.0, 16.78],
      datetime: "yyyy/mm/dd\\Thh:mm:ss",
    },
  };
  // ExcelJS stores Dates as UTC; shift so Excel shows the local wall-clock time.
  const excelDate = (y, m, d, h = 0, mi = 0) => new Date(Date.UTC(y, m, d, h, mi));

  async function buildWorkbook({ rows, article, mode, scrapedAt, sourceUrl }) {
    const wb = new ExcelJS.Workbook();
    wb.creator = "Coupon Scraper";
    const ws = wb.addWorksheet("Sheet1", { views: [{ state: "frozen", ySplit: 1 }] });
    const fmt = FORMATS[mode];
    ws.columns = fmt.widths.map((width) => ({ width }));
    ws.addRow(HEADERS);
    const stamp = excelDate(scrapedAt.getFullYear(), scrapedAt.getMonth(), scrapedAt.getDate(), scrapedAt.getHours(), scrapedAt.getMinutes());
    const [py, pm, pd] = article.publishParts;
    const sheetRows = CouponParser.toSheetRows(rows, { ...article, publishDate: excelDate(py, pm - 1, pd) }, mode, stamp);
    for (const r of sheetRows) ws.addRow(r);
    ws.eachRow((row, i) => {
      row.font = { name: "Calibri", size: 11 };
      if (i > 1) {
        row.getCell(1).numFmt = fmt.datetime;
        row.getCell(3).numFmt = "mm-dd-yy";
      }
    });
    ws.autoFilter = `A1:K${ws.rowCount}`;

    const notes = wb.addWorksheet("Notes");
    notes.columns = [{ width: 24 }, { width: 110 }];
    const n = [
      ["Format", mode === "weekly" ? "Weekly Insider Deals" : "Monthly Coupon Book"],
      ["Source", sourceUrl],
      ["Scrape method", "Opened the article, clicked each coupon page and its image to the full-size file, then OCR (RapidOCR PP-OCRv6 models) in the browser"],
      ["Scraped at", scrapedAt.toLocaleString()],
      ["Coupons", String(sheetRows.length)],
    ];
    if (mode === "weekly") {
      n.push(["discount", "Printed wording, e.g. '$5 OFF', '$7 OFF PER PKG'."],
        ["discount_period", "From each coupon's printed dates; 'Valid through' uses the week's start date; coupons with no printed date use the article's week."],
        ["item_original_price", "Sale price + discount when both are printed, otherwise the listed price ('4.29 PER LB' for per-lb items). Blank when only a discount is printed."]);
    } else {
      n.push(["discount", "'SAVE $X' as printed on the coupon heading."],
        ["discount_period", "The coupon book's validity, the same for every coupon."],
        ["item_original_price", "The printed Warehouse Price; blank when the coupon prints none."],
        ["Multi-product coupons", "Coupons with several '$N OFF' tiers give one row per tier, keeping the printed product wording."]);
    }
    n.push(["Rules", "Brand only when the description starts with a known brand; count_limit and channel only when printed on the coupon."]);
    n.forEach(([a, b]) => {
      const row = notes.addRow([a, b]);
      row.getCell(1).font = { name: "Calibri", bold: true };
      row.getCell(2).alignment = { wrapText: true, vertical: "top" };
    });
    return { buffer: await wb.xlsx.writeBuffer(), count: sheetRows.length, preview: sheetRows };
  }

  root.CouponWorkbook = { buildWorkbook };
})(globalThis);
