/* Drives costcoinsider.com in a helper browser window, the same way the Python
 * scraper does with Playwright:
 *   article -> click the "page-N" link -> click the coupon image -> full-size JPG.
 * Uses chrome.tabs / chrome.scripting; DOM clicks so ad overlays can't swallow them. */
(function (root) {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class Site {
    constructor({ visible = false, onLog = () => {}, onOpen = () => {} } = {}) {
      this.visible = visible;
      this.log = onLog;
      this.onOpen = onOpen; // told the helper window id, so a later session can close a leftover one
      this.windowId = null;
      this.tabId = null;
    }

    async open(url) {
      const win = await chrome.windows.create({
        url, focused: this.visible, state: this.visible ? "normal" : "minimized",
        ...(this.visible ? { width: 1100, height: 850 } : {}),
      });
      this.windowId = win.id;
      this.tabId = win.tabs[0].id;
      try { await this.onOpen(win.id); } catch { /* bookkeeping only */ }
      await this.waitFor((u) => u.startsWith("https://"), 45000);
    }

    /** Reopen the helper window on `url` if it was closed (by the user or a crash). */
    async recover(url) {
      if (this.tabId !== null) {
        try { await chrome.tabs.get(this.tabId); return; } catch { /* gone */ }
      }
      await this.close();
      this.log("The helper window was closed; reopening it…");
      await this.open(url);
    }

    async close() {
      if (this.windowId !== null) {
        try { await chrome.windows.remove(this.windowId); } catch { /* already closed */ }
      }
      this.windowId = this.tabId = null;
    }

    /** Wait until the helper tab is on a URL passing `test` and finished loading. */
    async waitFor(test, timeout = 15000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        let tab;
        try { tab = await chrome.tabs.get(this.tabId); } catch { throw new Error("The helper browser window was closed."); }
        const url = tab.pendingUrl || tab.url || "";
        if (test(url) && tab.status === "complete") return url;
        await sleep(250);
      }
      return null;
    }

    async goto(url) {
      await chrome.tabs.update(this.tabId, { url });
      const ok = await this.waitFor((u) => u.split("#")[0] === url, 45000);
      if (!ok) throw new Error(`The page did not load: ${url}`);
      await sleep(600);
    }

    async exec(func, ...args) {
      const [res] = await chrome.scripting.executeScript({ target: { tabId: this.tabId }, func, args });
      return res ? res.result : undefined;
    }

    async currentUrl() {
      try {
        const tab = await chrome.tabs.get(this.tabId);
        return tab.pendingUrl || tab.url || "";
      } catch { throw new Error("The helper browser window was closed."); }
    }

    /** Click (DOM click) and wait to land on a URL matching `expected`; dismiss ad vignettes.
     *  `startUrl` is the page the link lives on: if a retry finds the tab somewhere else
     *  (e.g. a slow, ad-heavy load), it goes back there before clicking again. */
    async clickAndWait(clickFunc, args, expected, startUrl) {
      const matches = (u) => expected.test(u.split("#")[0]) && !u.includes("#google_vignette");
      for (let attempt = 0; attempt < 3; attempt++) {
        const here = await this.currentUrl();
        if (matches(here)) {
          // The previous click did navigate; the page was just slow to finish loading.
          await this.waitFor(matches, 20000);
          return here.split("#")[0];
        }
        if (attempt > 0 && startUrl && here.split("#")[0] !== startUrl) await this.goto(startUrl);
        const clicked = await this.exec(clickFunc, ...args);
        if (!clicked) return null;
        const url = await this.waitFor(matches, 20000);
        if (url) return url.split("#")[0];
        await this.exec(() => {
          document.querySelectorAll('ins.adsbygoogle, iframe[id^="aswift"], [id*="google_vignette"]').forEach((e) => e.remove());
          if (location.hash === "#google_vignette") history.replaceState(null, "", location.pathname + location.search);
        });
        await sleep(300);
      }
      return null;
    }

    /** On a category page: the first "Read More" article. */
    async firstReadMore() {
      return this.exec(() => {
        const a = [...document.querySelectorAll("a")].find((x) => /read more/i.test(x.innerText || ""));
        return a ? a.href : null;
      });
    }

    /** On an article page: title, publish date, validity text and coupon page links. */
    async readArticle(articleUrl) {
      const slug = new URL(articleUrl).pathname.replace(/\/$/, "").split("/").pop();
      return this.exec((slugArg) => {
        const clean = (t) => (t || "").replace(/\s+/g, " ").trim();
        const title = [...document.querySelectorAll("h2")].map((h) => clean(h.innerText)).find((h) => h && h !== h.toUpperCase()) || slugArg;
        const body = document.body.innerText;
        const date = body.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th),\s+(\d{4})/);
        const paragraphs = [...document.querySelectorAll("p")].map((p) => clean(p.innerText)).filter(Boolean).slice(0, 8);
        const re = new RegExp(`/${slugArg}/.*-page-(\\d+)/?$`);
        const pages = [...new Set([...document.querySelectorAll("a")].map((a) => a.href).filter((h) => re.test(h)))]
          .sort((a, b) => +a.match(/-page-(\d+)/)[1] - +b.match(/-page-(\d+)/)[1]);
        const thumb = [...document.images].map((i) => i.src).find((s) => /\/wp-content\/uploads\//.test(s)) || null;
        // Backup for each page: the full-size image named in the article's own thumbnail
        // (srcset / src minus the "-WxH" size suffix), used if clicking through fails.
        const pageImages = pages.map((href) => {
          const num = href.match(/-page-(\d+)\/?$/)[1];
          const want = href.replace(/\/$/, "");
          const a = [...document.querySelectorAll("a")].find((x) => x.href.replace(/\/$/, "") === want && x.querySelector("img"));
          const img = a && a.querySelector("img");
          if (!img) return null;
          const urls = ["srcset", "data-srcset", "data-lazy-srcset"].map((k) => img.getAttribute(k) || "")
            .join(",").split(",").map((s) => s.trim().split(/\s+/)[0]).filter(Boolean)
            .concat([img.currentSrc, img.src, img.getAttribute("data-src"), img.getAttribute("data-lazy-src"), a.href].filter(Boolean))
            .filter((u) => !u.startsWith("data:"))
            .map((u) => new URL(u, location.href).href)
            .filter((u) => new RegExp(`-page-${num}(-\\d+x\\d+)?\\.(jpe?g|png|webp)$`, "i").test(u));
          const exact = urls.find((u) => new RegExp(`-page-${num}\\.(jpe?g|png|webp)$`, "i").test(u));
          return exact || (urls[0] ? urls[0].replace(/-\d+x\d+(\.(jpe?g|png|webp))$/i, "$1") : null);
        });
        return { title, date: date ? [date[1], +date[2], +date[3]] : null, paragraphs, body: body.slice(0, 20000), pages, pageImages, thumb };
      }, slug);
    }

    /** Article -> click page link -> click coupon image -> URL of the full-size image. */
    async clickThrough(articleUrl, pageUrl) {
      await this.goto(articleUrl);
      const n = pageUrl.match(/-page-(\d+)\/?$/i)[1];
      const pageRe = new RegExp("^" + pageUrl.replace(/\/$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/?$");
      const landed = await this.clickAndWait((href) => {
        const want = href.replace(/\/$/, "");
        const a = [...document.querySelectorAll("a")].find((x) => x.href.replace(/\/$/, "") === want);
        if (!a) return false;
        a.click();
        return true;
      }, [pageUrl], pageRe, articleUrl);
      if (!landed) throw new Error(`Could not open coupon page ${n} by clicking its link.`);
      await sleep(500);
      const imageRe = new RegExp(`-page-${n}\\.(jpe?g|png|webp)$`, "i");
      const full = await this.clickAndWait((num) => {
        const re = new RegExp(`-page-${num}(-\\d+x\\d+)?\\.(jpe?g|png|webp)$`, "i");
        let best = null, area = -1;
        for (const img of document.querySelectorAll("img[src*='/wp-content/uploads/']")) {
          const r = img.getBoundingClientRect();
          if (re.test(img.getAttribute("src") || "") && r.width * r.height > area) { best = img; area = r.width * r.height; }
        }
        if (!best) return false;
        (best.closest("a") || best).click();
        return true;
      }, [n], imageRe, landed);
      if (!full) throw new Error(`Clicking the coupon image on page ${n} did not open the full-size image.`);
      return full;
    }
  }

  root.CouponSite = Site;
})(globalThis);
