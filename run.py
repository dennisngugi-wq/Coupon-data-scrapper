#!/usr/bin/env python3
"""Run the full pipeline: Playwright scrape -> OCR parse -> Excel workbook.

Usage:
    python run.py                          # first "Read More" on the Coupons page
    python run.py --article <article-url>  # any specific coupon article
    python run.py --all                    # every coupon article on the category page
    python run.py --all --max-pages 2 --include-books
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import scrape_site


def parse_and_build(directories: list[Path]) -> None:
    python = sys.executable
    for directory in directories:
        subprocess.run([python, "parse_coupons.py", str(directory)], check=True)
        subprocess.run([python, "build_workbook.py", str(directory)], check=True)
    if len(directories) > 1:
        subprocess.run([python, "build_workbook.py", "--all"], check=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--article", help="Coupon article URL (default: first Read More)")
    parser.add_argument("--all", action="store_true",
                        help="scrape every coupon article on the category page")
    parser.add_argument("--category", default=scrape_site.CATEGORY_URL)
    parser.add_argument("--max-pages", type=int, default=1,
                        help="category listing pages to walk with --all")
    parser.add_argument("--include-books", action="store_true",
                        help="with --all, also scrape coupon books and ads")
    parser.add_argument("--out", default="work")
    args = parser.parse_args()

    python = sys.executable

    if args.all:
        command = [
            python, "scrape_category.py",
            "--category", args.category,
            "--out", args.out,
            "--max-pages", str(args.max_pages),
        ]
        if args.include_books:
            command.append("--include-books")
        subprocess.run(command, check=True)
        directories = sorted(Path(args.out).glob("*/"))
        directories = [d for d in directories if (d / "article.json").exists()]
        parse_and_build(directories)
        return

    if args.article:
        article_url = args.article
    else:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(user_agent=scrape_site.USER_AGENT)
            page.goto(args.category, wait_until="domcontentloaded", timeout=60_000)
            page.wait_for_timeout(2_000)
            article_url = scrape_site.first_article_url(page)
            browser.close()

    subprocess.run(
        [python, "scrape_site.py", "--article", article_url, "--out", args.out],
        check=True,
    )

    slug = scrape_site.slug_from_url(article_url)
    parse_and_build([Path(args.out) / slug])


if __name__ == "__main__":
    main()
