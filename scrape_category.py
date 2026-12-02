#!/usr/bin/env python3
"""Scrape every coupon article linked from the Coupons category page.

For each "Read More" article on the category page (optionally across several
category pages), the script:
    1. reads the article metadata (title, publish date, validity phrase),
    2. collects every coupon-page link under the article,
    3. downloads each full-size coupon image into work/<slug>/,
    4. writes work/<slug>/article.json.

Book/ad articles (slug contains "coupon-book" or ends with "-ad") are skipped
unless --include-books is passed.

Usage:
    python scrape_category.py
    python scrape_category.py --max-pages 2 --include-books
    python scrape_category.py --limit 3
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from playwright.sync_api import sync_playwright

import scrape_site


def category_page_url(base: str, number: int) -> str:
    if number == 1:
        return base
    return f"{base.rstrip('/')}/page/{number}/"


def is_book_or_ad(url: str) -> bool:
    slug = scrape_site.slug_from_url(url)
    return "coupon-book" in slug or slug.endswith("-ad")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--category", default=scrape_site.CATEGORY_URL)
    parser.add_argument("--out", default="work")
    parser.add_argument("--max-pages", type=int, default=1,
                        help="number of category listing pages to walk")
    parser.add_argument("--limit", type=int, default=0,
                        help="stop after N articles (0 = no limit)")
    parser.add_argument("--include-books", action="store_true",
                        help="also scrape coupon books and ad articles")
    args = parser.parse_args()

    article_urls: list[str] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(user_agent=scrape_site.USER_AGENT)

        for number in range(1, args.max_pages + 1):
            listing = category_page_url(args.category, number)
            page.goto(listing, wait_until="domcontentloaded", timeout=60_000)
            page.wait_for_timeout(2_000)
            found = scrape_site.read_more_urls(page)
            for url in found:
                if url not in article_urls:
                    article_urls.append(url)
            print(f"Category page {number}: {len(found)} articles")

        selected = [
            url for url in article_urls
            if args.include_books or not is_book_or_ad(url)
        ]
        skipped = [url for url in article_urls if url not in selected]
        if args.limit:
            selected = selected[: args.limit]

        print(f"Scraping {len(selected)} article(s); skipping {len(skipped)}")
        for url in skipped:
            print(f"  skipped: {url}")

        failures: list[tuple[str, str]] = []
        for index, url in enumerate(selected, start=1):
            print(f"\n[{index}/{len(selected)}] {url}")
            try:
                article = scrape_site.read_article(page, url)
                out_dir = Path(args.out) / article["slug"]
                out_dir.mkdir(parents=True, exist_ok=True)
                scrape_site.download_images(page, article, out_dir)
                (out_dir / "article.json").write_text(
                    json.dumps(article, indent=2, ensure_ascii=False)
                )
                print(
                    f"  {article['article_name']} | {article['publish_date']} | "
                    f"{len(article['page_urls'])} page(s) | "
                    f"period: {article['discount_period']}"
                )
            except Exception as exc:  # keep going on a single bad article
                failures.append((url, str(exc)))
                print(f"  FAILED: {exc}")

        browser.close()

    if failures:
        print("\nFailures:")
        for url, message in failures:
            print(f"  {url}: {message}")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
