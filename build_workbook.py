#!/usr/bin/env python3
"""Write parsed coupon rows to an Excel workbook in the weekly or monthly format.

Weekly  (e.g. 2026-12-01_1st December 2026_Weekly Insider Deals.xlsx)
  discount        printed wording: "$5 OFF", "$7 OFF PER PKG"
  discount_period per coupon, from its printed dates
                  ("11/30/26 - 12/13/26" -> "November 30th and go through December 13th")
  per-lb price    "4.29 PER LB"
Monthly (e.g. 2026-11-16_December 2026_Coupon Books.xlsx)
  discount        "SAVE $3"
  discount_period the coupon book's fixed validity, the same on every row

Usage:
    python build_workbook.py ARTICLE_DIR [--mode weekly|monthly] [--out DIR]
    python build_workbook.py --all [--out DIR]       # combined weekly workbook for work/*
"""

from __future__ import annotations

import argparse
import json
import re
from datetime import date, datetime
from pathlib import Path

import openpyxl
from openpyxl.styles import Alignment, Font

HEADERS = [
    "scrape_datetime", "article_name", "publish_date", "item_brand", "item_description",
    "discount", "discount_cleaned", "count_limit", "channel", "discount_period",
    "item_original_price",
]
FORMATS = {
    "weekly": {
        "widths": {"A": 17.8, "B": 37.2, "C": 11.1, "D": 15.7, "E": 68.9, "F": 18.2,
                   "G": 15.0, "H": 9.4, "I": 7.2, "J": 39.2, "K": 16.0, "L": 13.9},
        "datetime_format": "yyyy/mm/dd\\ hh:mm:ss",
    },
    "monthly": {
        "widths": {"A": 18.66, "B": 31.89, "C": 11.33, "D": 19.44, "E": 107.89, "F": 10.55,
                   "G": 15.33, "H": 14.55, "I": 7.33, "J": 40.0, "K": 16.78},
        "datetime_format": "yyyy/mm/dd\\Thh:mm:ss",
    },
}
MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
          "September", "October", "November", "December"]


def ordinal(day: int) -> str:
    suffix = "th" if 11 <= day % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")
    return f"{day}{suffix}"


def prose_date(mdy: str) -> str:
    month, day = (int(part) for part in mdy.split("/")[:2])
    return f"{MONTHS[month - 1]} {ordinal(day)}"


def parse_publish_date(value: str) -> date:
    cleaned = re.sub(r"(\d)(st|nd|rd|th)", r"\1", value)
    return datetime.strptime(cleaned, "%B %d %Y").date()


def detect_mode(article: dict) -> str:
    return "monthly" if "coupon-book" in article.get("slug", "") else "weekly"


def weekly_period(validity: str | None, article_period: str | None) -> str | None:
    """Printed coupon dates in the weekly sheet's prose style."""
    if not validity:
        return article_period
    start = (article_period or "").split(" and go through ")[0] or None
    match = re.match(r"^(\d{1,2}/\d{1,2}/\d{2,4})\s*-\s*(\d{1,2}/\d{1,2}/\d{2,4})$", validity)
    if match:
        return f"{prose_date(match.group(1))} and go through {prose_date(match.group(2))}"
    match = re.match(r"^Valid through (\d{1,2}/\d{1,2}/\d{2,4})$", validity, re.I)
    if match and start:
        return f"{start} and go through {prose_date(match.group(1))}"
    match = re.match(r"^Valid (\d{1,2}/\d{1,2}/\d{2,4})$", validity, re.I)
    if match:
        day = prose_date(match.group(1))
        return f"{day} and go through {day}"
    return article_period


def weekly_discount(save_text: str | None) -> str | None:
    """'SAVE $7 PER PKG' -> '$7 OFF PER PKG'; 'SAVE $5 - $10' -> '$5 - $10 OFF'."""
    if not save_text:
        return None
    match = re.match(r"^SAVE\s+(\$[\d.,]+(?:\s*-\s*\$[\d.,]+)?)\s*(.*)$", save_text, re.I)
    if not match:
        return save_text
    suffix = f" {match.group(2).strip()}" if match.group(2).strip() else ""
    return f"{match.group(1)} OFF{suffix}"


def weekly_price(row: dict):
    header = row.get("_header") or ""
    per = re.search(r"\$\s*([\d,]+(?:\.\d+)?)\s*PER\s+(LB|EA)\b", header, re.I)
    if per and not row.get("discount"):
        return f"{per.group(1)} PER {per.group(2).upper()}"
    return row.get("item_original_price")


def weekly_article_name(title: str) -> str:
    match = re.match(r"^(Costco\s+\w+\s+\d+\w*)\s+\d{4}\s+Coupons$", title.strip(), re.I)
    return f"{match.group(1)} Weekly Insider Deals" if match else title


def output_name(mode: str, articles: list[dict], when: datetime, combined: bool) -> str:
    if combined:
        return f"{when:%Y-%m-%d}_Costco Coupons Combined.xlsx"
    if mode == "weekly":
        return f"{when:%Y-%m-%d}_{ordinal(when.day)} {when:%B %Y}_Weekly Insider Deals.xlsx"
    match = re.search(r"(\w+ \d{4}) Coupon Book", articles[0]["article_name"])
    label = match.group(1) if match else articles[0]["article_name"]
    return f"{when:%Y-%m-%d}_{label}_Coupon Books.xlsx".replace("/", "-")


def load_articles(article_dirs: list[Path]) -> list[dict]:
    articles = []
    for directory in article_dirs:
        if not (directory / "article.json").exists() or not (directory / "coupons.json").exists():
            print(f"Skipping {directory} (missing article.json/coupons.json)")
            continue
        meta = json.loads((directory / "article.json").read_text())
        meta["_rows"] = json.loads((directory / "coupons.json").read_text())
        articles.append(meta)
    articles.sort(key=lambda a: parse_publish_date(a["publish_date"]), reverse=True)
    return articles


def build(article_dirs: list[Path], combined: bool, mode: str | None = None,
          out_dir: Path = Path(".")) -> Path:
    articles = load_articles(article_dirs)
    if not articles:
        raise SystemExit("No parsed articles found to export.")
    mode = mode or detect_mode(articles[0])
    fmt = FORMATS[mode]
    scrape_time = datetime.now().replace(second=0, microsecond=0)

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    ws.append(HEADERS)
    for article in articles:
        publish = parse_publish_date(article["publish_date"])
        period = article.get("discount_period")
        name = weekly_article_name(article["article_name"]) if mode == "weekly" else article["article_name"]
        for row in article["_rows"]:
            if mode == "weekly":
                discount = weekly_discount(row["discount"])
                row_period = weekly_period(row.get("coupon_validity"), period)
                price = weekly_price(row)
            else:
                discount, row_period, price = row["discount"], period, row["item_original_price"]
            ws.append([scrape_time, name, publish, row["item_brand"], row["item_description"],
                       discount, row["discount_cleaned"], row["count_limit"], row["channel"],
                       row_period, price])

    for row_cells in ws.iter_rows():
        for cell in row_cells:
            cell.font = Font(name="Calibri", size=11)
    for column, width in fmt["widths"].items():
        ws.column_dimensions[column].width = width
    for cell in ws["A"][1:]:
        cell.number_format = fmt["datetime_format"]
    for cell in ws["C"][1:]:
        cell.number_format = "mm-dd-yy"
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:K{ws.max_row}"

    notes = wb.create_sheet("Notes")
    notes.column_dimensions["A"].width = 24
    notes.column_dimensions["B"].width = 110
    notes_rows = [
        ("Format", "Weekly Insider Deals" if mode == "weekly" else "Monthly Coupon Book"),
        ("Source", ", ".join(a["url"] for a in articles)),
        ("Scrape method", "Playwright: opened the article, clicked each coupon page and its image "
                          "to the full-size file, then local OCR (RapidOCR)"),
        ("Scraped at", scrape_time.strftime("%Y-%m-%d %H:%M")),
        ("Coupons", str(ws.max_row - 1)),
    ]
    if mode == "weekly":
        notes_rows += [
            ("discount", "Printed wording, e.g. '$5 OFF', '$7 OFF PER PKG'."),
            ("discount_period", "From each coupon's printed dates; 'Valid through' uses the week's "
                                "start date; coupons with no printed date use the article's week."),
            ("item_original_price", "Sale price + discount when both are printed, otherwise the listed "
                                    "price ('4.29 PER LB' for per-lb items). Blank when only a discount "
                                    "is printed."),
        ]
    else:
        notes_rows += [
            ("discount", "'SAVE $X' as printed on the coupon heading."),
            ("discount_period", "The coupon book's validity, the same for every coupon."),
            ("item_original_price", "The printed Warehouse Price; blank when the coupon prints none."),
            ("Multi-product coupons", "Coupons with several '$N OFF' tiers give one row per tier, "
                                      "keeping the printed product wording."),
        ]
    notes_rows.append(("Rules", "Brand only when the description starts with a known brand; "
                                "count_limit and channel only when printed on the coupon."))
    for index, (label, value) in enumerate(notes_rows, start=1):
        notes.cell(row=index, column=1, value=label).font = Font(name="Calibri", bold=True)
        notes.cell(row=index, column=2, value=value).alignment = Alignment(wrap_text=True, vertical="top")

    out_dir.mkdir(parents=True, exist_ok=True)
    output = out_dir / output_name(mode, articles, scrape_time, combined)
    wb.save(output)
    print(f"Saved {output} ({ws.max_row - 1} rows, {len(articles)} article(s), {mode})")
    return output


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("article_dir", nargs="?")
    parser.add_argument("--all", action="store_true", help="combine every work/* article")
    parser.add_argument("--mode", choices=["weekly", "monthly"])
    parser.add_argument("--out", default=".")
    args = parser.parse_args()
    if args.all:
        build(sorted(Path("work").glob("*/")), combined=True, mode=args.mode, out_dir=Path(args.out))
    else:
        build([Path(args.article_dir or "work/costco-november-30th-2026-coupons")],
              combined=False, mode=args.mode, out_dir=Path(args.out))


if __name__ == "__main__":
    main()
