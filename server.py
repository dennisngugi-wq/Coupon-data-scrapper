#!/usr/bin/env python3
"""Local engine for the Costco Coupon Scraper Chrome extension.

    ./start_server.sh            # http://127.0.0.1:8765  (localhost only)

Job flow
  1. resolve   article link -> used as is
               category link (…/category/coupons/) -> Playwright opens it, takes the
               first "Read More" article and asks the user to confirm it
  2. confirm   the user approves (continue) or rejects (stop and wait for a new link)
  3. scrape    Playwright opens the article, clicks every coupon page and its image to
               the full-size file; images go to a temporary folder
  4. ocr       RapidOCR -> weekly parser (parse_coupons.py) or monthly (parse_book.py)
  5. excel     build_workbook.py --mode weekly|monthly -> outputs/<name>.xlsx
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

ROOT = Path(__file__).resolve().parent
OUTPUTS = ROOT / "outputs"
HOST, PORT = "127.0.0.1", 8765
SITE = "https://www.costcoinsider.com"
ARTICLE_RE = re.compile(r"^https://www\.costcoinsider\.com/[a-z0-9-]+/$")
CATEGORY_RE = re.compile(r"^https://www\.costcoinsider\.com/category/[a-z0-9-]+/(?:page/\d+/)?$")
PYTHON = sys.executable

JOBS: dict[str, dict] = {}
RUN_LOCK = threading.Lock()  # one browser/OCR run at a time


def normalise(url: str) -> tuple[str | None, str | None]:
    """Return (kind, url) where kind is 'article' or 'category'."""
    url = (url or "").strip().split("#")[0].split("?")[0]
    if url and not url.endswith("/"):
        url += "/"
    url = url.replace("http://", "https://").replace("https://costcoinsider.com", SITE)
    match = re.match(r"^(https://www\.costcoinsider\.com/[a-z0-9-]+/)[a-z0-9-]+-page-\d+/$", url)
    if match:  # a coupon page link -> its article
        url = match.group(1)
    if CATEGORY_RE.match(url):
        return "category", url
    if ARTICLE_RE.match(url):
        return "article", url
    return None, None


def mode_for(url: str, requested: str) -> str:
    if requested in ("weekly", "monthly"):
        return requested
    return "monthly" if "coupon-book" in url else "weekly"


def set_step(job: dict, step: str, status: str, progress: float | None = None) -> None:
    job["step"] = step
    job["status"] = status
    if progress is not None:
        job["progress"] = round(progress, 3)
    job["updated"] = time.time()


def run_streaming(job: dict, command: list[str], on_line=None) -> None:
    job["log"].append("$ " + " ".join(Path(c).name if i < 2 else c for i, c in enumerate(command)))
    proc = subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, bufsize=1)
    for line in proc.stdout:
        line = line.rstrip()
        if not line or "[RapidOCR]" in line or line.startswith("\x1b"):
            continue
        job["log"].append(line)
        if on_line:
            on_line(line)
    if proc.wait() != 0:
        raise RuntimeError(f"{Path(command[1]).name} failed (exit {proc.returncode}); see the log")


def resolve_category(job: dict) -> None:
    """Open the category page, take the first Read More article, describe it."""
    from playwright.sync_api import sync_playwright

    import scrape_site

    set_step(job, "resolve", "Opening the coupons page and finding the first Read More…", 0.03)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=not job["show_browser"])
        page = browser.new_page(user_agent=scrape_site.USER_AGENT)
        page.goto(job["input_url"], wait_until="domcontentloaded", timeout=60_000)
        page.wait_for_timeout(1_500)
        url = scrape_site.first_article_url(page)
        article = scrape_site.read_article(page, url)
        thumb = page.eval_on_selector_all(
            "img[src*='/wp-content/uploads/']", "els => els.map(e => e.src)[0] || null")
        browser.close()
    job["candidate"] = {
        "url": url,
        "title": article["article_name"],
        "publish_date": article["publish_date"],
        "period": article["discount_period"],
        "pages": len(article["page_urls"]),
        "thumbnail": thumb,
        "mode": mode_for(url, job["requested_mode"]),
    }


def run_job(job_id: str) -> None:
    job = JOBS[job_id]
    with RUN_LOCK:
        try:
            if job["kind"] == "category":
                resolve_category(job)
                set_step(job, "confirm", "Waiting for you to confirm the article", 0.08)
                job["decision"].wait()
                if not job["approved"]:
                    set_step(job, "rejected", "Stopped. Paste the correct link and start again.")
                    return
                job["article_url"] = job["candidate"]["url"]
            job["mode"] = mode_for(job["article_url"], job["requested_mode"])
            process(job)
        except Exception as exc:  # noqa: BLE001
            job["error"] = str(exc)
            set_step(job, "error", f"Error: {exc}")


def process(job: dict) -> None:
    temp = Path(tempfile.mkdtemp(prefix="costco-coupons-"))
    job["temp"] = str(temp)
    try:
        # 3. scrape: click every coupon page and image
        set_step(job, "scrape", "Opening the article…", 0.1)
        total = {"n": 0}

        def scrape_progress(line: str) -> None:
            found = re.match(r"Found (\d+) coupon pages: (.*)", line)
            if found:
                total["n"] = int(found.group(1))
                job["title"] = found.group(2)
                set_step(job, "scrape", f"Found {total['n']} coupon pages", 0.12)
            clicked = re.match(r"\s*page (\d+)/(\d+): clicked through -> (\S+)", line)
            if clicked:
                n, of = int(clicked.group(1)), int(clicked.group(2))
                job["images"].append(clicked.group(3))
                set_step(job, "scrape", f"Clicked page {n} of {of} and its coupon image", 0.12 + 0.38 * n / of)

        command = [PYTHON, "-u", "scrape_site.py", "--article", job["article_url"], "--out", str(temp)]
        if job["show_browser"]:
            command.append("--headed")
        run_streaming(job, command, scrape_progress)
        article_dir = next(d for d in temp.iterdir() if (d / "article.json").exists())
        meta = json.loads((article_dir / "article.json").read_text())
        job["title"] = meta["article_name"]
        job["publish_date"] = meta["publish_date"]
        job["period"] = meta["discount_period"]
        job["pages"] = len(meta["page_urls"])
        job["images"] = [p["image_url"] for p in meta["page_urls"]]

        # 4. OCR
        parser = "parse_book.py" if job["mode"] == "monthly" else "parse_coupons.py"

        def ocr_progress(line: str) -> None:
            match = re.match(r"OCR page (\d+)/(\d+)", line)
            if match:
                n, of = int(match.group(1)), int(match.group(2))
                set_step(job, "ocr", f"Reading coupons on page {n} of {of} (OCR)", 0.5 + 0.4 * (n - 1) / of)

        set_step(job, "ocr", "Starting OCR…", 0.5)
        run_streaming(job, [PYTHON, "-u", parser, str(article_dir)], ocr_progress)

        # 5. Excel
        set_step(job, "excel", "Building the Excel workbook…", 0.93)
        lines: list[str] = []
        run_streaming(job, [PYTHON, "-u", "build_workbook.py", str(article_dir), "--mode", job["mode"],
                            "--out", str(OUTPUTS)], lines.append)
        saved = next((re.match(r"Saved (.+\.xlsx) \((\d+) rows", l) for l in lines if l.startswith("Saved")), None)
        if not saved:
            raise RuntimeError("The workbook was not saved")
        job["file"] = Path(saved.group(1)).name
        job["rows"] = int(saved.group(2))
        job["preview"] = preview_rows(OUTPUTS / job["file"])
        set_step(job, "done", f"Done: {job['rows']} coupons from {job['pages']} pages", 1.0)
    finally:
        shutil.rmtree(temp, ignore_errors=True)  # images were only needed for OCR


def preview_rows(path: Path) -> dict:
    import openpyxl

    sheet = openpyxl.load_workbook(path, read_only=True)["Sheet1"]
    rows = list(sheet.iter_rows(values_only=True))
    def plain(value):
        return value.isoformat(sep=" ") if hasattr(value, "isoformat") else value
    return {"headers": list(rows[0]), "rows": [[plain(v) for v in r] for r in rows[1:]]}


def public(job: dict) -> dict:
    hidden = {"decision", "temp"}
    data = {k: v for k, v in job.items() if k not in hidden}
    data["log"] = job["log"][-200:]
    return data


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, data) -> None:
        self._send(code, json.dumps(data, default=str).encode(), "application/json")

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return {}

    def do_OPTIONS(self) -> None:
        self._send(204, b"", "text/plain")

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/health":
            return self._json(200, {"ok": True, "busy": RUN_LOCK.locked()})
        if path == "/files":
            files = sorted(OUTPUTS.glob("*.xlsx"), key=lambda f: f.stat().st_mtime, reverse=True)
            return self._json(200, [{"name": f.name, "size": f.stat().st_size,
                                     "modified": f.stat().st_mtime} for f in files[:30]])
        parts = path.strip("/").split("/", 1)
        if len(parts) == 2 and parts[0] == "status" and parts[1] in JOBS:
            return self._json(200, public(JOBS[parts[1]]))
        if len(parts) == 2 and parts[0] == "files":
            name = Path(unquote(parts[1])).name
            target = OUTPUTS / name
            if target.suffix == ".xlsx" and target.exists():
                return self._send(200, target.read_bytes(),
                                  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                                  {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        body = self._body()
        if path == "/run":
            kind, url = normalise(body.get("url", ""))
            if not kind:
                return self._json(400, {"error": "Paste a costcoinsider.com link: an article such as "
                                                 "https://www.costcoinsider.com/costco-november-30th-2026-coupons/ "
                                                 "or the coupons page https://www.costcoinsider.com/category/coupons/"})
            if RUN_LOCK.locked():
                return self._json(409, {"error": "A scrape is already running. Wait for it to finish."})
            job_id = uuid.uuid4().hex[:12]
            JOBS[job_id] = {
                "id": job_id, "kind": kind, "input_url": url,
                "article_url": url if kind == "article" else None,
                "requested_mode": body.get("mode", "auto"),
                "mode": mode_for(url, body.get("mode", "auto")) if kind == "article" else None,
                "show_browser": bool(body.get("show_browser")),
                "step": "queued", "status": "Starting…", "progress": 0.0, "log": [], "images": [],
                "decision": threading.Event(), "approved": None, "started": time.time(),
            }
            threading.Thread(target=run_job, args=(job_id,), daemon=True).start()
            return self._json(202, {"job": job_id, "kind": kind, "url": url})
        parts = path.strip("/").split("/")
        if len(parts) == 2 and parts[0] == "confirm" and parts[1] in JOBS:
            job = JOBS[parts[1]]
            if job["step"] != "confirm":
                return self._json(409, {"error": "This job is not waiting for confirmation."})
            job["approved"] = bool(body.get("approve"))
            if job["approved"] and body.get("mode") in ("weekly", "monthly"):
                job["requested_mode"] = body["mode"]
            job["decision"].set()
            return self._json(200, {"ok": True})
        self._json(404, {"error": "not found"})

    def log_message(self, fmt: str, *args) -> None:
        pass


if __name__ == "__main__":
    OUTPUTS.mkdir(exist_ok=True)
    print(f"Costco Coupon Scraper engine running at http://{HOST}:{PORT} (Ctrl+C to stop)")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
