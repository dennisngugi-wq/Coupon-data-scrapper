# Costco Insider coupon scraper

Scrapes Costco Insider coupon articles, OCRs the coupon-page images, and writes
Excel workbooks in the same schema as
`2026-11-16_December 2026_Coupon Books.xlsx`.

The traversal follows the site exactly:

```
Coupons category page
  -> each "Read More" article
    -> each coupon page linked under that article
      -> the full-size coupon image on that page
        -> OCR each of the coupons printed on the image
```

## Setup

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/playwright install chromium
```

## Run

Newest article only (first **Read More**):

```bash
.venv/bin/python run.py
```

Every weekly coupon article on the category page (books and ads are skipped):

```bash
.venv/bin/python run.py --all
```

Walk more category listing pages and include coupon books / ads:

```bash
.venv/bin/python run.py --all --max-pages 2 --include-books
```

One specific article:

```bash
.venv/bin/python run.py --article https://www.costcoinsider.com/costco-november-23rd-2026-coupons/
```

Outputs:

- one workbook per article: `YYYY-MM-DD_<article name>.xlsx`
- one combined workbook for multi-article runs:
  `YYYY-MM-DD_Costco Coupons Combined.xlsx`

## Chrome extension (paste a link → Excel)

1. Start the local engine (runs Playwright + OCR on this computer, localhost only):

   ```bash
   ./start_server.sh
   ```

2. Load the extension once: open `chrome://extensions`, turn on **Developer mode**,
   click **Load unpacked** and choose the `chrome_extension/` folder.
3. Click the extension icon. Paste a link (or open the extension while on a
   costcoinsider.com page) and press **Start**.
   - Article link (weekly coupons or a coupon book): scraped directly.
   - Coupons page (`https://www.costcoinsider.com/category/coupons/`): the first
     **Read More** article is shown for you to confirm. **Yes** continues, **No** stops
     and waits for the correct link.
4. The engine opens the article, clicks every coupon page and its image to the
   full-size file (kept in a temporary folder), runs OCR, builds the workbook in
   `outputs/` and the extension downloads it.

Sheet type is detected from the link (coupon book → Monthly, otherwise Weekly) or
chosen with the Auto / Weekly / Monthly switch:

| | Weekly | Monthly |
|---|---|---|
| file | `YYYY-MM-DD_1st December 2026_Weekly Insider Deals.xlsx` | `YYYY-MM-DD_December 2026_Coupon Books.xlsx` |
| discount | `$5 OFF`, `$7 OFF PER PKG` | `SAVE $3` |
| discount_period | per coupon from its printed dates | the book's fixed period |
| parser | `parse_coupons.py` | `parse_book.py` |

## How it works

1. `scrape_category.py` — Playwright opens the Coupons category page, collects
   every **Read More** link (and optionally later listing pages), then reads each
   article's title, publish date and article-wide validity phrase. It skips
   `*-coupon-book` and `*-ad` articles unless `--include-books` is passed.
2. `scrape_site.py` — for one article, collects every child `*-page-N` link and
   downloads the full-size coupon image on each page into `work/<article-slug>/`.
3. `parse_coupons.py` — RapidOCR reads each image. Coupons are located from their
   price/discount anchors, grouped by column and row, then brand, description,
   discount, limit, channel, validity and original price are extracted. Low
   confidence description lines are re-read at higher resolution.
4. `build_workbook.py` — writes the article workbook, or `--all` writes the
   combined workbook, using the attached sheet's columns, widths, date formats,
   frozen header and auto-filter.

Intermediate files (`article.json`, `coupons.json`, `coupons_review.csv`, page
images) stay under `work/<article-slug>/` for review.

## Field notes

- `scrape_datetime`, `article_name`, `publish_date` are constant for every row in
  one article's output.
- `discount_period` is the article-wide validity phrase in the same prose style as
  the attached sheet, for example `November 30th and go through December 6th`.
  The per-coupon printed date is kept in `coupons.json` as `coupon_validity`.
- `discount` keeps the printed wording normalised to `SAVE $X`
  (for example `SAVE $7 PER PKG`, or `SAVE $5 - $10` for a range);
  `discount_cleaned` is the numeric value, and is blank for a range.
- `count_limit` is copied only when the image prints `LIMIT n` / `NO LIMIT`.
- `channel` is copied only when the image prints `+Online` / `+Business Center`.
- `item_original_price` is sale price + discount when both are printed. When there
  is no discount, the listed price is used, including per-lb prices. It is blank
  only when the coupon prints a discount but no price, or the item says
  `Price Varies`.
- Labels such as `Featured Item`, `Seasonal Item`, `New Lower Price`,
  `Price Varies`, `PKG` and `PER` are dropped.
- A brand is only assigned when the description starts with a known brand.
  Size-led descriptions (for example `75" ...` or `7.5' ...`) keep `item_brand`
  blank, as do genuinely unbranded items like a floral bouquet or raspberries.
