#!/usr/bin/env python3
"""OCR a monthly Costco Coupon Book (Costco Insider) into coupon rows.

Coupon book pages differ from the weekly coupon pages: every coupon starts with
a "SAVE $X" heading, the product text is left-aligned under that heading, and
priced items end with a "Warehouse Price / Instant Savings / YOUR COST" block.

Usage:
    python parse_book.py work/<article-slug>        # writes coupons.json + review CSV
"""

from __future__ import annotations

import csv
import json
import re
import sys
from pathlib import Path

from rapidocr import RapidOCR

from parse_coupons import Line, clean_description, detect_brand, detect_channel, ocr_page

SAVE_HEAD_RE = re.compile(r"^SAVE\b", re.I)
AMOUNT_RE = re.compile(r"^\$\s*[\d,]+(?:\s*[-–]\s*\$?\s*[\d,]+)?\s*\*?$")
STOP_RE = re.compile(r"^(?:Item\s*\d|Item\b|LIMIT\b|NO\s+LIMIT|Warehouse\s+Price|Instant\s+Savings|YOUR\s+COST)", re.I)
SKIP_RE = re.compile(
    r"^(?:Selection\s+varies|by\s+location|Shop\s+online|savings\s+on\s+a|expanded\s+selection|"
    r"for\s+additional|Additional\s+(?:sizes|finishes|colors)|May\s+be\s+available|.*available\s+online|.*delivered\s+price|\*?Online\s+prices|Pricing\s+may|"
    r"Online\s+Only|\+\s*(?:Online|0nline|Business))",
    re.I,
)
SEGMENT_RE = re.compile(r"\$\s*([\d,]+(?:\.\d{2})?)\s*OFF\b\s*", re.I)
ALIGN = 28  # px: coupon text is left-aligned with its SAVE heading


def money(value: float) -> str:
    return f"{value:.2f}" if value != int(value) else f"{int(value)}"


def dollars(digits: str, warehouse: float | None) -> float:
    """Superscript cents read as one number: '370' is $3.70, '300' is $300.

    Three digits not ending in 00 are cents, unless the printed warehouse price
    shows the saving really is that many dollars (e.g. $170 off $599.99).
    """
    value = float(digits)
    if len(digits) == 3 and not digits.endswith("00"):
        cents = float(f"{digits[0]}.{digits[1:]}")
        if warehouse is None or value >= warehouse:
            return cents
    return value


def parse_amount(text: str, warehouse: float | None = None) -> tuple[float | None, float | None]:
    """'$3*'->3, '$370*'->3.70, '$120-250*'->(120,250), '$300'->300."""
    t = text.replace(",", "").replace(" ", "")
    match = re.search(r"\$(\d+)[-–]\$?(\d+)", t)
    if match:
        return dollars(match.group(1), warehouse), dollars(match.group(2), warehouse)
    match = re.search(r"\$(\d+)", t)
    if not match:
        return None, None
    return dollars(match.group(1), warehouse), None


def reocr_amount(path: Path, anchor: Line, ocr: RapidOCR | None) -> str:
    """Re-read a SAVE heading whose big red digits OCR dropped.

    The amount glyphs are very large, so a tight crop read at a few smaller
    scales recovers them far more reliably than upscaling.
    """
    import numpy as np
    from PIL import Image, ImageOps

    ocr = ocr or RapidOCR()
    with Image.open(path) as image:
        x0 = max(0, int(anchor.x0) - 5)
        box = (x0, max(0, int(anchor.y0) - 20), min(image.width, x0 + 230), min(image.height, int(anchor.y1) + 55))
        crop = image.convert("RGB").crop(box)
    for scale in (1.0, 0.5, 0.35):
        size = (max(1, int(crop.width * scale)), max(1, int(crop.height * scale)))
        padded = ImageOps.expand(crop.resize(size), border=20, fill="white")
        text = " ".join(ocr(np.array(padded)).txts or [])
        match = re.search(r"\$\s*\d[\d,]*(?:\s*[-–]\s*\$?\s*[\d,]+)?", text)
        if match:
            return match.group(0)
    return ""


def price_on_row(label: Line, lines: list[Line], right_limit: float) -> float | None:
    inline = re.search(r"\$\s*([\d,]+\.\d{2})", label.text)
    if inline:
        return float(inline.group(1).replace(",", ""))
    for line in lines:
        if abs(line.cy - label.cy) < 12 and label.x1 - 5 <= line.x0 <= right_limit:
            match = re.search(r"\$?\s*([\d,]+\.\d{2})", line.text)
            if match:
                return float(match.group(1).replace(",", ""))
    return None


def find_anchors(lines: list[Line]) -> list[tuple[Line, str]]:
    """Each SAVE heading with its amount text (which may be on the next line)."""
    anchors = []
    for line in lines:
        if not SAVE_HEAD_RE.match(line.text):
            continue
        amount = line.text[4:].strip()
        if not re.search(r"\d", amount):
            below = [
                other for other in lines
                if other is not line and AMOUNT_RE.match(other.text.replace(" ", ""))
                and line.y0 - 5 <= other.y0 <= line.y1 + 45 and abs(other.x0 - line.x0) < 60
            ]
            if below:
                amount = min(below, key=lambda o: o.y0).text
        anchors.append((line, amount))
    return anchors


def parse_page(path: Path, ocr: RapidOCR, cached: tuple[list[Line], int, int] | None = None) -> list[dict]:
    lines, width, height = cached or ocr_page(path, ocr)
    anchors = find_anchors(lines)
    heads = {id(a) for a, _ in anchors}
    amount_lines = {
        id(o) for o in lines
        if AMOUNT_RE.match(o.text.replace(" ", "")) and any(
            a.y0 - 5 <= o.y0 <= a.y1 + 45 and abs(o.x0 - a.x0) < 60 for a, _ in anchors)
    }
    rows: list[dict] = []
    for anchor, amount_text in anchors:
        # the coupon's column: up to the next SAVE heading to the right on this row
        right = min(
            [a.x0 for a, _ in anchors if a.x0 > anchor.x0 + 100 and abs(a.cy - anchor.cy) < 120]
            + [width]
        )
        # the coupon ends at the next SAVE heading below in the same column
        bottom = min(
            [a.y0 for a, _ in anchors if a.y0 > anchor.y1 + 10 and a.x0 < right - 50 and a.x1 > anchor.x0 - 10]
            + [height]
        )
        block = sorted(
            (o for o in lines if anchor.y0 - 25 <= o.y0 < bottom and anchor.x0 - ALIGN <= o.x0 < right - 15
             and id(o) not in heads),
            key=lambda o: (o.y0, o.x0),
        )

        description: list[str] = []
        stopped = False
        for line in block:
            if id(line) in amount_lines or line.y1 <= anchor.y1 - 5:
                continue
            if abs(line.x0 - anchor.x0) > ALIGN:
                continue
            if STOP_RE.match(line.text):
                stopped = True
            if stopped:
                continue
            if SKIP_RE.match(line.text):
                continue
            description.append(line.text)

        meta = " ".join(o.text for o in block)
        limit = None
        if re.search(r"NO\s+LIMIT", meta, re.I):
            limit = "NO LIMIT"
        else:
            match = re.search(r"LIMIT\s*(\d+)\s*(EACH|PER\s+SIZE)?", meta, re.I)
            if match:
                limit = f"LIMIT {match.group(1)}" + (
                    f" {re.sub(r'\s+', ' ', match.group(2)).upper()}" if match.group(2) else "")

        badges = " ".join(
            o.text for o in lines if abs(o.cy - anchor.cy) < 45 and anchor.x0 - 10 <= o.x0 < right
        )
        channel = detect_channel(badges)

        warehouse = next((o for o in block if re.match(r"^Warehouse\s+Price", o.text, re.I)), None)
        original = price_on_row(warehouse, block, warehouse.x1 + 200) if warehouse else None
        savings = next((o for o in block if re.match(r"^Instant\s+Savings", o.text, re.I)), None)
        printed_savings = None
        if savings:
            value = re.search(r"([\d,]+\.\d{2})", savings.text)
            if value:
                printed_savings = float(value.group(1).replace(",", ""))
            else:
                for o in block:
                    if abs(o.cy - savings.cy) < 12 and o.x0 >= savings.x1 - 5:
                        value = re.search(r"([\d,]+\.\d{2})", o.text)
                        if value:
                            printed_savings = float(value.group(1).replace(",", ""))
                            break

        if not re.search(r"\d", amount_text) and printed_savings is None:
            amount_text = reocr_amount(path, anchor, ocr) or amount_text
        low, high = parse_amount(amount_text, original)
        if printed_savings is not None and high is None:
            low = printed_savings  # the printed savings line is exact (no superscript guessing)

        base = {
            "count_limit": limit,
            "channel": channel,
            "_header": f"SAVE {amount_text}",
            "_page": path.name,
            "_y": anchor.y0,
            "_x": anchor.x0,
        }

        joined = clean_description(description)
        segments = list(SEGMENT_RE.finditer(joined))
        if segments:
            # "SAVE $2.50-8": one row per printed "$N OFF <items>" tier
            prefix = joined[: segments[0].start()].strip(" ,")
            if limit:
                base["count_limit"] = re.sub(r"\s+EACH$", "", limit)
            for n, match in enumerate(segments):
                end = segments[n + 1].start() if n + 1 < len(segments) else len(joined)
                value = float(match.group(1).replace(",", ""))
                body = joined[match.end() : end].strip(" ,")
                body = re.sub(r"\s+AND/OR$", "", body)
                text = f"{prefix} {body}".strip() if prefix else body
                if text:
                    rows.append(row(text, value, None, base))
            continue

        text = clean_description(description)
        if not text:
            continue
        if high is not None:
            rows.append(row(text, None, None, base, discount_text=f"SAVE ${money(low)} - ${money(high)}"))
        else:
            rows.append(row(text, low, original, base))
    rows.sort(key=lambda r: (round(r["_y"] / 60), r["_x"]))
    return rows


def row(text: str, value: float | None, original: float | None, base: dict,
        discount_text: str | None = None) -> dict:
    return {
        "item_brand": detect_brand(re.sub(r"[®™]", "", text)),
        "item_description": text,
        "discount": discount_text or (f"SAVE ${money(value)}" if value is not None else None),
        "discount_cleaned": value,
        "item_original_price": original,
        "coupon_validity": None,
        **base,
    }


def main() -> None:
    article_dir = Path(sys.argv[1])
    article = json.loads((article_dir / "article.json").read_text())
    ocr = RapidOCR()
    rows: list[dict] = []
    for number, page in enumerate(article["page_urls"], start=1):
        print(f"OCR page {number}/{len(article['page_urls'])}", flush=True)
        rows.extend(parse_page(Path(page["image_file"]), ocr))
    for item in rows:
        item["discount_period"] = article.get("discount_period")
    (article_dir / "coupons.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False))
    with (article_dir / "coupons_review.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)
    print(f"{len(rows)} coupons -> {article_dir / 'coupons.json'}")


if __name__ == "__main__":
    main()
