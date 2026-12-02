#!/usr/bin/env python3
"""OCR the downloaded coupon page images and parse them into coupon rows.

Reads work/<slug>/article.json, writes work/<slug>/coupons.json and a review CSV.
"""

from __future__ import annotations

import csv
import json
import re
import sys
from dataclasses import dataclass, asdict
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from rapidocr import RapidOCR

try:
    import openpyxl

    BASE_BRANDS = sorted(
        {
            row[3]
            for row in openpyxl.load_workbook(
                "2026-11-16_December 2026_Coupon Books.xlsx", read_only=True
            )["Sheet1"].iter_rows(min_row=2, values_only=True)
            if row[3]
        }
    )
except Exception:
    BASE_BRANDS = []

EXTRA_BRANDS = [
    "Kirkland Signature",
    "Sabatasso's",
    "Sabatino's",
    "Honeyque",
    "Carole Hochman",
    "Sharper Image",
    "Nourison",
    "USPS",
    "General Mills",
    "Jarlsberg",
    "Dr. Squatch",
    "Feit",
    "Polaroid",
    "Tommy Bahama",
    "Cangshan",
    "MIU",
    "OmniHeat",
    "Lasko",
    "Serenity by Tempur-Pedic",
    "Berkshire Life",
    "Wabash",
    "Advil",
    "Badgley Mischka",
    "Hulken",
    "Dixie",
    "TCL",
    "Bergner",
    "Tramontina",
    "Safdie & Co.",
    "Dyson",
    "Berkshire",
    "Martinelli's",
    "Trudeau",
    "David",
    "Seed",
    "Wilson",
    "GreenPan",
    "AG1",
    "Black Forest",
    "Frito Lay",
    "Amara",
    "Rana",
    "Q-tips",
    "Colgate",
    "Nintendo",
    "TIKI Brand",
    "T-fal",
    "Monte & Jardin",
    "Nestle Tollhouse",
]
BRANDS = sorted(set(BASE_BRANDS) | set(EXTRA_BRANDS), key=len, reverse=True)

LABEL_RE = re.compile(r"^(?:FEATURED|SEASONAL)\s+ITEM$", re.I)
NEW_PRICE_RE = re.compile(r"^NEW\s+LOWER\s+PRICE$", re.I)
SAVE_RE = re.compile(r"^SAVE\s*\$?\s*[\d]", re.I)
AFTER_RE = re.compile(r"\$\s*[\d,]+(?:\.\d+)?\s+(?:AFTER|OFF)\b", re.I)
OFF_PER_RE = re.compile(
    r"^[\d,]+(?:\.\d+)?\s*(?:OFF\b|PER\s+(?:LB|PKG|EA)\b)", re.I
)
PER_PRICE_RE = re.compile(
    r"^\$?\s*[\d,]+(?:\.\d+)?\s*PER\s+(?:LB|PKG|EA)\b", re.I
)
PRICE_ONLY_RE = re.compile(r"^\$\s*[\d,]+(?:\.\d+)?\s*$")
OFF_ALONE_RE = re.compile(r"^OFF$", re.I)

META_RE = re.compile(
    r"^(?:ITEM\s+\d|SHOP\s+ONLINE|SELECTION\s+VARIES|PRICING\s+MAY\s+VARY|"
    r"LIMIT\b|NO\s+LIMIT|VALID\b|KEEP\s+FROZEN|NET\s+WT|CONT\.)",
    re.I,
)


@dataclass
class Line:
    text: str
    x0: float
    x1: float
    y0: float
    y1: float
    score: float

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2


def normalize_space(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def is_anchor(text: str) -> bool:
    t = normalize_space(text)
    return bool(
        LABEL_RE.match(t)
        or NEW_PRICE_RE.match(t)
        or SAVE_RE.match(t)
        or AFTER_RE.search(t)
        or PRICE_ONLY_RE.match(t)
        or PER_PRICE_RE.match(t)
        or OFF_PER_RE.match(t)
    )


def is_header_line(text: str) -> bool:
    t = normalize_space(text)
    return bool(
        is_anchor(t)
        or LABEL_RE.match(t)
        or NEW_PRICE_RE.match(t)
        or OFF_ALONE_RE.match(t)
        or re.match(r"^(?:SAVE|PKG|PER)\s*$", t, re.I)
        or re.match(
            r"^\$?[\d,]+(?:\.\d+)?\s*(?:OFF|PER\s+(?:LB|PKG|EA))\b", t, re.I
        )
    )


def ocr_page(path: Path, ocr: RapidOCR) -> tuple[list[Line], int, int]:
    with Image.open(path) as image:
        width, height = image.size
    result = ocr(str(path))
    lines = [
        Line(normalize_space(text), float(min(p[0] for p in box)), float(max(p[0] for p in box)),
             float(min(p[1] for p in box)), float(max(p[1] for p in box)), float(score))
        for box, text, score in zip(result.boxes, result.txts, result.scores)
        if normalize_space(text)
    ]
    lines.sort(key=lambda line: (line.y0, line.x0))
    return lines, width, height


def column_bounds(anchors: list[Line], width: int, height: int) -> list[tuple[float, float]]:
    centers = sorted({round(a.x0 / 20) * 20 for a in anchors})
    merged: list[float] = []
    for center in centers:
        if merged and center - merged[-1] < 80:
            merged[-1] = (merged[-1] + center) / 2
        else:
            merged.append(center)
    if len(merged) >= 2:
        bounds = [(0.0, (merged[0] + merged[1]) / 2)]
        bounds += [
            ((merged[i - 1] + merged[i]) / 2, (merged[i] + merged[i + 1]) / 2)
            for i in range(1, len(merged) - 1)
        ]
        bounds.append(((merged[-2] + merged[-1]) / 2, float(width)))
        return bounds

    # A page with a single coupon column: estimate the grid from the page shape.
    columns = 4 if width > height else 3
    cell = width / columns
    index = min(int((merged[0] if merged else 0) / cell), columns - 1)
    return [(index * cell, (index + 1) * cell)]


def group_anchors(anchors: list[Line]) -> list[list[Line]]:
    groups: list[list[Line]] = []
    for anchor in sorted(anchors, key=lambda a: a.y0):
        if groups and abs(anchor.y0 - groups[-1][0].y0) <= 45:
            groups[-1].append(anchor)
        else:
            groups.append([anchor])
    return groups


def parse_price(header: str) -> tuple[float | None, float | None, str | None]:
    h = normalize_space(header.replace("*", ""))
    price = discount = None
    unit = None

    match = re.search(
        r"\$\s*([\d,]+(?:\.\d+)?)\s*AFTER\s*\$?\s*([\d,]+(?:\.\d+)?)", h, re.I
    )
    if match:
        price = float(match.group(1).replace(",", ""))
        discount = float(match.group(2).replace(",", ""))
    else:
        match = re.search(r"SAVE\s*\$?\s*([\d,]+(?:\.\d+)?)", h, re.I)
        if match:
            discount = float(match.group(1).replace(",", ""))
        else:
            match = re.search(r"\$\s*([\d,]+(?:\.\d+)?)\s*OFF", h, re.I)
            if match:
                discount = float(match.group(1).replace(",", ""))

    match = re.search(r"\$\s*([\d,]+(?:\.\d+)?)\s*PER\s*(LB|PKG|EA)", h, re.I)
    if match:
        price = float(match.group(1).replace(",", ""))
        unit = match.group(2).upper()
    elif price is None and discount is None:
        match = re.search(r"\$\s*([\d,]+(?:\.\d+)?)", h)
        if match:
            price = float(match.group(1).replace(",", ""))

    if re.search(r"PER\s+PKG", h, re.I):
        unit = "PKG"
    return price, discount, unit


def money(value: float) -> str:
    return f"{value:.2f}" if value != int(value) else f"{int(value)}"


def parse_meta(meta: str) -> tuple[str | None, str | None]:
    limit = None
    if re.search(r"NO\s+LIMIT", meta, re.I):
        limit = "NO LIMIT"
    else:
        match = re.search(r"LIMIT\s*(\d+)\s*(EACH|PER\s+SIZE)?", meta, re.I)
        if match:
            limit = f"LIMIT {match.group(1)}"
            if match.group(2):
                limit += " " + normalize_space(match.group(2)).upper()

    period = None
    match = re.search(
        r"VALID\s+(THROUGH\s+)?(\d{1,2}/\d{1,2}/\d{2,4})"
        r"(?:\s*-\s*(\d{1,2}/\d{1,2}/\d{2,4}))?",
        meta,
        re.I,
    )
    if match:
        if match.group(1):
            period = f"Valid through {match.group(2)}"
        elif match.group(3):
            period = f"{match.group(2)} - {match.group(3)}"
        else:
            period = f"Valid {match.group(2)}"
    return limit, period


def detect_channel(text: str) -> str | None:
    online = bool(re.search(r"\+\s*(?:ONLINE|0NLINE|ON1INE)\b", text, re.I))
    business = bool(re.search(r"\+\s*BUSINESS\s*CENTER\b", text, re.I))
    if online and business:
        return "Online, Business Center"
    if online:
        return "Online"
    if business:
        return "Business Center"
    return None


def detect_brand(description: str) -> str | None:
    low = description.lower()
    for brand in BRANDS:
        if low.startswith(brand.lower()):
            rest = description[len(brand):]
            if not rest or rest[0] in " ,-":
                return brand
    return None


def parse_discount_range(header: str) -> tuple[float, float] | None:
    match = re.search(
        r"\$\s*([\d,]+(?:\.\d+)?)\s*-\s*\$\s*([\d,]+(?:\.\d+)?)\s*OFF",
        header,
        re.I,
    )
    if not match:
        return None
    low = float(match.group(1).replace(",", ""))
    high = float(match.group(2).replace(",", ""))
    return (low, high)


def clean_description(lines: list[str]) -> str:
    text = normalize_space(" ".join(lines))
    text = re.sub(r"(\w)-\s+(\w)", r"\1-\2", text)
    text = text.replace("”", '"').replace("“", '"').replace("’", "'")
    text = re.sub(r"^(?:PKG|PER)\s+", "", text, flags=re.I)
    text = re.sub(r"^PRICE\s+VARIES\s+", "", text, flags=re.I)
    # a comma joined to the next word by a line break ("6.4 oz,5-Pack"), but not 10,000
    text = re.sub(r",(?=[^\s\d])|(?<=\D),(?=\d)", ", ", text)
    # unit casing as printed on the coupons ("21.16 OZ" -> "21.16 oz")
    text = re.sub(r"(\d)\s+0z\b", r"\1 oz", text)
    text = re.sub(r"(\d)\s+(OZ|LBS?|FL OZ)\b", lambda m: f"{m.group(1)} {m.group(2).lower()}", text)
    text = normalize_space(text)
    return text.strip(" ,")


def reocr_line(image: Image.Image, line: Line, ocr: RapidOCR) -> str:
    """Re-read a low-confidence line at higher resolution."""
    pad = 8
    box = (
        max(0, int(line.x0) - pad),
        max(0, int(line.y0) - pad),
        min(image.width, int(line.x1) + pad),
        min(image.height, int(line.y1) + pad),
    )
    crop = image.crop(box).convert("L")
    if crop.width == 0 or crop.height == 0:
        return ""
    scale = max(3, min(10, int(600 / crop.width)))
    crop = crop.resize((crop.width * scale, crop.height * scale), Image.LANCZOS)
    crop = ImageOps.autocontrast(crop)
    result = ocr(np.array(crop))
    if not getattr(result, "txts", None):
        return ""
    fragments = sorted(
        (
            (min(p[1] for p in b), min(p[0] for p in b), t)
            for b, t in zip(result.boxes, result.txts)
        ),
        key=lambda item: (round(item[0] / 20), item[1]),
    )
    return normalize_space(" ".join(t for _, _, t in fragments))



def parse_page(path: Path, ocr: RapidOCR) -> list[dict]:
    lines, width, height = ocr_page(path, ocr)
    anchors = [line for line in lines if is_anchor(line.text)]
    bounds = column_bounds(anchors, width, height)
    page_image = Image.open(path)

    rows: list[dict] = []
    for left, right in bounds:
        column_lines = [line for line in lines if left <= line.x0 < right]
        column_anchors = [line for line in column_lines if is_anchor(line.text)]
        groups = group_anchors(column_anchors)
        for index, group in enumerate(groups):
            top = min(anchor.y0 for anchor in group) - 6
            bottom = groups[index + 1][0].y0 - 6 if index + 1 < len(groups) else height + 1
            block = [line for line in column_lines if top <= line.y0 < bottom]

            header: list[str] = []
            description: list[Line] = []
            meta: list[str] = []
            state = "header"
            last_y1 = top
            for line in block:
                text = line.text
                if state == "header":
                    if is_header_line(text):
                        header.append(text)
                        last_y1 = line.y1
                        continue
                    state = "description"

                if state == "description":
                    if META_RE.match(text):
                        state = "meta"
                        meta.append(text)
                        last_y1 = line.y1
                        continue
                    if description and line.y0 - last_y1 > 45:
                        break
                    if is_anchor(text):
                        break
                    description.append(line)
                    last_y1 = line.y1
                else:
                    if line.y0 - last_y1 > 45:
                        break
                    meta.append(text)
                    last_y1 = line.y1

            if not description:
                continue

            header_text = normalize_space(" ".join(header))
            meta_text = normalize_space(" ".join(meta))
            price, discount, unit = parse_price(header_text)
            discount_range = parse_discount_range(header_text)
            limit, period = parse_meta(meta_text)
            description_lines: list[str] = []
            for line in description:
                text = line.text
                if line.score < 0.85:
                    better = reocr_line(page_image, line, ocr)
                    if better and len(better) >= len(text):
                        text = better
                description_lines.append(text)
            description_text = clean_description(description_lines)
            brand = detect_brand(description_text)
            if brand:
                description_text = re.sub(
                    rf"^{re.escape(brand)}", brand, description_text, count=1, flags=re.I
                )
            full_text = normalize_space(f"{header_text} {description_text} {meta_text}")

            discount_text = None
            if discount_range is not None:
                low, high = discount_range
                discount_text = f"SAVE ${money(low)} - ${money(high)}"
                discount = None
            elif discount is not None:
                discount_text = f"SAVE ${money(discount)}"
                if unit == "PKG":
                    discount_text += " PER PKG"
                elif unit == "LB":
                    discount_text += " PER LB"

            rows.append(
                {
                    "item_brand": brand,
                    "item_description": description_text,
                    "discount": discount_text,
                    "discount_cleaned": discount,
                    "count_limit": limit,
                    "channel": detect_channel(full_text),
                    "discount_period": period,
                    "coupon_validity": period,
                    "item_original_price": (
                        round(price + (discount or 0), 2)
                        if price is not None
                        else None
                    ),
                    "sale_price": price,
                    "_header": header_text,
                    "_meta": meta_text,
                    "_page": path.name,
                    "_y": min(anchor.y0 for anchor in group),
                    "_x": min(anchor.x0 for anchor in group),
                }
            )
    page_image.close()
    return rows


def main() -> None:
    article_dir = Path(sys.argv[1] if len(sys.argv) > 1 else
                       "work/costco-november-30th-2026-coupons")
    article = json.loads((article_dir / "article.json").read_text())

    ocr = RapidOCR()
    rows: list[dict] = []
    for number, page in enumerate(article["page_urls"], start=1):
        print(f"OCR page {number}/{len(article['page_urls'])}", flush=True)
        rows.extend(parse_page(Path(page["image_file"]), ocr))

    rows.sort(key=lambda row: (row["_page"], round(row["_y"] / 100), row["_x"]))

    (article_dir / "coupons.json").write_text(
        json.dumps(rows, indent=2, ensure_ascii=False)
    )
    with (article_dir / "coupons_review.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)

    for row in rows:
        print(
            f"{row['_page']:10} | {str(row['item_brand']):18} | "
            f"{row['item_description'][:80]:80} | {str(row['discount']):16} | "
            f"{str(row['count_limit']):10} | {str(row['discount_period'])}"
        )
    print(f"\n{len(rows)} coupons -> {article_dir / 'coupons.json'}")


if __name__ == "__main__":
    main()
