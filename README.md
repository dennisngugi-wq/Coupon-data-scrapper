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

## Chrome extension (recommended): get it, load it, paste a link

The `extension/` folder is a self-contained Chrome extension. OCR runs inside
the browser, so there is no Python, server or install step.

1. **Get it**: download this repo (green **Code** button, then **Download ZIP**, and unzip it)
   or clone it:

   ```bash
   git clone https://github.com/dennisngugi-wq/Coupon-data-scrapper.git
   ```

2. **Load it** (once): open `chrome://extensions`, turn on **Developer mode**
   (top right), click **Load unpacked** and choose the `extension/` folder
   (the one containing `manifest.json`).
3. **Paste a link**: click the extension icon and paste a link into **Link**:
   - a weekly article, for example
     `https://www.costcoinsider.com/costco-november-30th-2026-coupons/`
   - a coupon book article
   - or the Coupons page `https://www.costcoinsider.com/category/coupons/`
     (the **Latest from Coupons page** button fills this in). The newest article is
     shown for you to confirm: **Yes, scrape this** continues, **No, stop** cancels.
4. Leave **Auto** selected (coupon book links become Monthly, everything else
   Weekly), or force **Weekly** / **Monthly**. Press **Start**.
5. When it finishes, preview and filter the rows, then press **Download Excel**.
   If it stops part-way, press **Continue where it stopped**.

To update later, pull or re-download the repo, then click the reload icon on the
extension at `chrome://extensions`.

### Alternative: extension + local Python engine

`chrome_extension/` is the older version that sends the link to a local Python
engine (Playwright + OCR, localhost only):

1. Start the engine: `./start_server.sh`
2. Load `chrome_extension/` with **Load unpacked**, as above.
3. Paste a link and press **Start**. Workbooks are written to `outputs/` and downloaded.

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
