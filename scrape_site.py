#!/usr/bin/env python3
"""Scrape a Costco Insider coupon article with Playwright.

Default: open the Coupons category page, follow the first "Read More" article,
collect its coupon page URLs, and download every coupon page image.

Usage:
    python scrape_site.py [--article URL] [--category URL] [--out DIR]
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

CATEGORY_URL = "https://www.costcoinsider.com/category/coupons/"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DATE_RE = re.compile(
    r"(January|February|March|April|May|June|July|August|September|"
    r"October|November|December)\s+(\d{1,2})(?:st|nd|rd|th),\s+(\d{4})"
)
DATE_RANGE_RE = re.compile(
    r"(?:valid|runs?|from|starts?)[^.]{0,60}?"
    r"([A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th))"
    r"\s*(?:through|to|until|-|–)\s*"
    r"([A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th))",
    re.I,
)


def extract_period(text: str) -> str | None:
    match = DATE_RANGE_RE.search(text)
    if not match:
        return None
    return f"{match.group(1)} and go through {match.group(2)}"


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def slug_from_url(url: str) -> str:
    return urlparse(url).path.strip("/").split("/")[-1]


def read_more_urls(page) -> list[str]:
    links = page.eval_on_selector_all(
        "a", "els => els.map(e => [e.innerText.trim(), e.href])"
    )
    urls: list[str] = []
    for text, href in links:
        if "read more" in (text or "").lower() and href not in urls:
            urls.append(href)
    return urls


def first_article_url(page) -> str:
    urls = read_more_urls(page)
    if not urls:
        raise RuntimeError("No 'Read More' link found on the category page")
    return urls[0]


def read_article(page, url: str) -> dict:
    page.goto(url, wait_until="domcontentloaded", timeout=60_000)
    page.wait_for_timeout(2_000)

    headings = [clean(t) for t in page.locator("h2").all_inner_texts()]
    title = next(
        (h for h in headings if h and not h.isupper()), slug_from_url(url)
    )

    body_text = page.locator("body").inner_text()
    date_match = DATE_RE.search(body_text)
    publish_date = " ".join(date_match.groups()) if date_match else None

    intro = ""
    period = None
    for para in page.locator("p").all_inner_texts()[:8]:
        para = clean(para)
        if not para:
            continue
        candidate = extract_period(para)
        if candidate:
            intro = para
            period = candidate
            break
    if period is None:
        period = extract_period(body_text)

    links = page.eval_on_selector_all(
        "a", "els => els.map(e => [e.innerText.trim(), e.href])"
    )
    page_urls: list[str] = []
    for _, href in links:
        if re.search(rf"/{re.escape(slug_from_url(url))}/.*-page-\d+/?$", href):
            if href not in page_urls:
                page_urls.append(href)
    page_urls.sort(key=lambda u: int(re.search(r"-page-(\d+)", u).group(1)))

    return {
        "url": url,
        "slug": slug_from_url(url),
        "article_name": title,
        "publish_date": publish_date,
        "intro": intro,
        "discount_period": period,
        "page_urls": page_urls,
    }


COUPON_IMG_SELECTOR = "img[src*='/wp-content/uploads/']"
VIGNETTE_CLEANUP = """() => {
    document.querySelectorAll('ins.adsbygoogle, iframe[id^="aswift"], [id*="google_vignette"]')
        .forEach(e => e.remove());
    if (location.hash === '#google_vignette') history.replaceState(null, '', location.pathname + location.search);
}"""


def click_navigate(page, locator, expected: re.Pattern, attempts: int = 3) -> bool:
    """Click a link/image and wait until the page lands on a URL matching `expected`.

    Google "vignette" ads hijack the first click on some links (the URL gains
    #google_vignette and a full-screen ad appears). Dismiss it and click again.
    """
    for _ in range(attempts):
        try:
            # DOM click on the element itself (or its wrapping <a>): same effect as
            # a user click, but ad overlays on top of it cannot swallow it.
            locator.evaluate("e => (e.closest('a') || e).click()", timeout=5_000)
        except Exception:  # noqa: BLE001
            pass
        try:
            page.wait_for_url(expected, timeout=8_000, wait_until="commit")
            return True
        except Exception:  # noqa: BLE001
            page.evaluate(VIGNETTE_CLEANUP)
            page.wait_for_timeout(300)
    return False


def click_through_page(page, article_url: str, page_url: str) -> tuple[str, bytes] | None:
    """Article -> click the page-N link -> click the coupon image -> full-size JPG.

    Returns (image_url, image_bytes) from the full-size image the click opens,
    or None if the clicks could not be performed (caller falls back).
    """
    try:
        page.goto(article_url, wait_until="domcontentloaded", timeout=60_000)
        page.wait_for_timeout(1_000)
        link = page.locator(f"a[href='{page_url}'], a[href='{page_url.rstrip('/')}']").first
        if not click_navigate(page, link, re.compile(re.escape(page_url.rstrip("/")) + r"/?$")):
            print(f"  could not open {page_url} by clicking its link")
            return None
        page.wait_for_timeout(1_000)

        # The coupon image for THIS page (…-Page-N.jpg), the largest one if several;
        # the sidebar/thumbnail Page-1 image must not be picked on later pages.
        number = re.search(r"-page-(\d+)/?$", page_url, re.I).group(1)
        index = page.eval_on_selector_all(
            COUPON_IMG_SELECTOR,
            """(els, n) => {
                const re = new RegExp('-page-' + n + '(-\\\\d+x\\\\d+)?\\\\.(jpe?g|png|webp)$', 'i');
                let best = -1, area = -1;
                els.forEach((e, i) => {
                    const a = e.getBoundingClientRect().width * e.getBoundingClientRect().height;
                    if (re.test(e.getAttribute('src') || '') && a > area) { best = i; area = a; }
                });
                return best;
            }""",
            number,
        )
        if index < 0:
            print(f"  no Page-{number} image on {page_url}")
            return None
        image = page.locator(COUPON_IMG_SELECTOR).nth(index)
        image_re = re.compile(rf"-page-{number}\.(jpe?g|png|webp)$", re.I)
        if not click_navigate(page, image, image_re):
            print(f"  clicking the Page-{number} image did not open the full-size file ({page.url})")
            return None
        opened = page.url
        if not re.search(rf"-page-{number}\.(jpe?g|png|webp)$", urlparse(opened).path, re.I):
            print(f"  clicking the image on {page_url} opened {opened}, not Page-{number}")
            return None
        # Save the original file at the URL the click opened. The browser's own
        # navigation may be served as WebP or from cache (304), so download it.
        fetched = page.context.request.get(opened, timeout=60_000)
        if not fetched.ok:
            print(f"  full-size image {page.url} returned {fetched.status}")
            return None
        return opened, fetched.body()
    except Exception as exc:  # noqa: BLE001 - fall back to direct download
        print(f"  click-through failed for {page_url}: {exc}")
        return None


def download_images(page, article: dict, out_dir: Path) -> list[Path]:
    paths: list[Path] = []
    for index, page_url in enumerate(article["page_urls"], start=1):
        clicked = click_through_page(page, article["url"], page_url)
        if clicked:
            image_url, body = clicked
            ext = Path(urlparse(image_url).path).suffix or ".jpg"
            path = out_dir / f"page-{index:02d}{ext}"
            path.write_bytes(body)
            paths.append(path)
            article["page_urls"][index - 1] = {
                "page_url": page_url,
                "image_url": image_url,
                "image_file": str(path),
                "method": "clicked page link and coupon image",
            }
            print(f"  page {index}/{len(article['page_urls'])}: clicked through -> {image_url}", flush=True)
            continue

        page.goto(page_url, wait_until="domcontentloaded", timeout=60_000)
        page.wait_for_timeout(1_000)

        image_url = page.eval_on_selector_all(
            "img",
            """els => {
                const urls = els.map(e => e.src || '').filter(
                    u => u.includes('/wp-content/uploads/')
                );
                const exact = urls.find(u => /-page-\\d+\\.(jpe?g|png|webp)$/i.test(u));
                return exact || urls[0] || null;
            }""",
        )
        if not image_url:
            raise RuntimeError(f"No coupon image found on {page_url}")

        response = page.context.request.get(image_url, timeout=60_000)
        if not response.ok:
            raise RuntimeError(f"Image download failed ({response.status}): {image_url}")

        ext = Path(urlparse(image_url).path).suffix or ".jpg"
        path = out_dir / f"page-{index:02d}{ext}"
        path.write_bytes(response.body())
        paths.append(path)
        article["page_urls"][index - 1] = {
            "page_url": page_url,
            "image_url": image_url,
            "image_file": str(path),
        }
    return paths


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--article", help="Article URL (defaults to first Read More)")
    parser.add_argument("--category", default=CATEGORY_URL)
    parser.add_argument("--out", default="work")
    parser.add_argument("--headed", action="store_true", help="show the browser window")
    args = parser.parse_args()

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=not args.headed)
        page = browser.new_page(user_agent=USER_AGENT)

        if args.article:
            article_url = args.article
        else:
            page.goto(args.category, wait_until="domcontentloaded", timeout=60_000)
            page.wait_for_timeout(2_000)
            article_url = first_article_url(page)

        article = read_article(page, article_url)
        print(f"Found {len(article['page_urls'])} coupon pages: {article['article_name']}", flush=True)
        out_dir = Path(args.out) / article["slug"]
        out_dir.mkdir(parents=True, exist_ok=True)
        download_images(page, article, out_dir)
        browser.close()

    meta_path = out_dir / "article.json"
    meta_path.write_text(json.dumps(article, indent=2, ensure_ascii=False))
    print(f"Article : {article['article_name']}")
    print(f"Published: {article['publish_date']}")
    print(f"Pages   : {len(article['page_urls'])}")
    print(f"Saved   : {meta_path}")


if __name__ == "__main__":
    main()
