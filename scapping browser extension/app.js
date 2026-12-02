/* Coupon Scraper app: everything runs inside the extension.
 *   1 Find article   (Coupons page link -> first "Read More")
 *   2 Confirm        (user approves, or rejects and pastes the right link)
 *   3 Open pages     (click each coupon page and its image -> full-size file, kept in memory)
 *   4 Read coupons   (RapidOCR PP-OCRv6 models via ONNX Runtime Web + coupon parsers)
 *   5 Excel          (ExcelJS workbook -> download)
 */
"use strict";

const STEPS = ["resolve", "confirm", "scrape", "ocr", "excel"];
const MAX_HISTORY = 5; // "Recent workbooks" keeps only the latest 5
const isRunning = (j) => Boolean(j) && !["done", "error", "rejected"].includes(j.step);
const MODE_HINTS = {
  auto: "Detected from the link: coupon book articles are Monthly, everything else is Weekly.",
  weekly: "Weekly Insider Deals: discounts as printed (\"$5 OFF\"), dates per coupon.",
  monthly: "Monthly Coupon Book: discounts as \"SAVE $X\", one fixed date range for the book.",
};
const ARTICLE_RE = /^https:\/\/www\.costcoinsider\.com\/[a-z0-9-]+\/$/;
const CATEGORY_RE = /^https:\/\/www\.costcoinsider\.com\/category\/[a-z0-9-]+\/(?:page\/\d+\/)?$/;
const $ = (id) => document.getElementById(id);

let mode = "auto";
let job = null;
let ocrEngine = null;
let ocrLoading = null;

// ------------------------------------------------------------------ utils
function store(key, value) { return chrome.storage.local.set({ [key]: value }); }
async function recall(key) { return (await chrome.storage.local.get(key))[key]; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Briefly confirm a click on a button ("Downloaded ✓"), then restore its label. */
function flash(btn, text, restore) {
  btn.textContent = text; btn.classList.add("done-flash");
  clearTimeout(btn._flash);
  btn._flash = setTimeout(() => { btn.textContent = restore; btn.classList.remove("done-flash"); }, 1600);
}
function show(el, visible) { el.classList.toggle("hidden", !visible); }
const fmtValue = (v) => (v === null || v === undefined || v === "" ? "" : typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(2)) : v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

function normalise(raw) {
  let url = (raw || "").trim().split("#")[0].split("?")[0];
  if (!url) return [null, null];
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  url = url.replace(/^http:\/\//i, "https://").replace(/^https:\/\/costcoinsider\.com/i, "https://www.costcoinsider.com");
  if (!url.endsWith("/")) url += "/";
  const page = url.match(/^(https:\/\/www\.costcoinsider\.com\/[a-z0-9-]+\/)[a-z0-9-]+-page-\d+\/$/i);
  if (page) url = page[1];
  url = url.toLowerCase();
  if (CATEGORY_RE.test(url)) return ["category", url];
  if (ARTICLE_RE.test(url)) return ["article", url];
  return [null, null];
}
const modeFor = (url) => (mode === "weekly" || mode === "monthly" ? mode : CouponParser.detectMode(url));

function setStep(step, status, progress) {
  job.step = step;
  job.status = status;
  if (progress !== undefined) job.progress = progress;
  render();
  if (step !== "done" && step !== "rejected") saveJob();
}
function log(line) {
  job.log.push(line);
  const el = $("log");
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
  el.textContent = job.log.join("\n");
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ------------------------------------------------------------------ OCR engine
// The OCR engine runs in a background worker (lib/ocr-worker.js) so this page stays
// responsive. A page that crashes or hangs the worker only costs that page: the worker is
// restarted for the next one.
let ocrWorker = null;
let ocrReady = null;
let ocrSeq = 0;
const ocrPending = new Map();

function resetOcr(err) {
  if (ocrWorker) ocrWorker.terminate();
  ocrWorker = null;
  ocrReady = null;
  for (const p of ocrPending.values()) { clearTimeout(p.timer); p.reject(err); }
  ocrPending.clear();
}
function ocrCall(msg, timeoutMs) {
  if (!ocrWorker) {
    ocrWorker = new Worker("lib/ocr-worker.js");
    ocrWorker.onmessage = ({ data }) => {
      const p = ocrPending.get(data.id);
      if (!p) return;
      ocrPending.delete(data.id);
      clearTimeout(p.timer);
      if (data.ok) p.resolve(data); else p.reject(new Error(data.error));
    };
    ocrWorker.onerror = (e) => { e.preventDefault(); resetOcr(new Error(e.message || "The text reader stopped unexpectedly")); };
  }
  return new Promise((resolve, reject) => {
    const id = ++ocrSeq;
    const timer = setTimeout(() => resetOcr(new Error(`The text reader took longer than ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    ocrPending.set(id, { resolve, reject, timer });
    ocrWorker.postMessage({ ...msg, id });
  });
}
function getOcr() {
  if (!ocrReady) {
    setPill("busy", "Loading OCR…");
    ocrReady = ocrCall({ type: "init" }, 180000).then(
      () => setPill("ok", "Ready"),
      (err) => { ocrReady = null; setPill("bad", "OCR failed to load"); throw err; });
  }
  return ocrReady;
}
async function ocrPage(blob, mode, name) {
  await getOcr();
  return (await ocrCall({ type: "page", blob, mode, name }, 300000)).rows;
}
function setPill(state, text) {
  $("engine").className = `pill pill-${state === "ok" ? "ok" : state === "bad" ? "bad" : "busy"}`;
  $("engineText").textContent = text;
}

async function loadImage(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Image download failed (${res.status}): ${url}`);
  const blob = await res.blob();
  (await createImageBitmap(blob)).close(); // make sure it is a real, readable image
  return { blob };
}

// ------------------------------------------------------------------ saved progress
// Everything a run has done is saved after each step (lib/checkpoint.js), so a refresh,
// a closed tab or a closed browser picks up where it stopped instead of starting over.
const PERSIST = ["id", "kind", "inputUrl", "modeChoice", "articleUrl", "approved", "candidate", "meta", "title", "pages",
  "pageState", "ocrState", "skipped", "log", "step", "status", "progress", "error", "startedAt", "resumeCount"];
const MAX_AUTO_RESUMES = 5;
let saving = Promise.resolve();

function saveJob() {
  if (!job || !job.id) return saving;
  const data = {};
  for (const k of PERSIST) if (job[k] !== undefined) data[k] = job[k];
  if (data.candidate) { const { thumbBlob, ...rest } = data.candidate; data.candidate = rest; }
  data.updatedAt = Date.now();
  const pending = { title: job.title || job.inputUrl, step: job.step, updatedAt: data.updatedAt };
  saving = saving.then(async () => {
    await Checkpoint.put("job", data);
    await store("pending", pending);
    setBadge(job && job.step === "error" ? "!" : "…");
  }).catch((err) => console.warn("Could not save progress", err));
  return saving;
}
async function clearCheckpoint() {
  await saving;
  try { await Checkpoint.clear(); } catch (err) { console.warn(err); }
  await chrome.storage.local.remove("pending");
  setBadge("");
}
function setBadge(text) {
  try {
    chrome.action.setBadgeText({ text });
    if (text) chrome.action.setBadgeBackgroundColor({ color: text === "!" ? "#b91c1c" : "#1e40af" });
  } catch { /* badge is cosmetic */ }
}
/** Close a helper window left behind by a refreshed/closed session (only if it is ours). */
async function closeLeftoverHelper() {
  const id = await recall("helperWindow");
  if (typeof id !== "number") return;
  await chrome.storage.local.remove("helperWindow");
  try {
    const win = await chrome.windows.get(id, { populate: true });
    if (win.tabs.length && win.tabs.every((t) => /^https:\/\/(www\.)?costcoinsider\.com\//.test(t.url || t.pendingUrl || ""))) {
      await chrome.windows.remove(id);
    }
  } catch { /* already gone */ }
}
const jobMode = (url) => (job.modeChoice === "weekly" || job.modeChoice === "monthly" ? job.modeChoice : CouponParser.detectMode(url));

async function restoreThumbs() {
  (job.images || []).forEach((u) => URL.revokeObjectURL(u));
  job.images = [];
  const st = job.pageState || [];
  for (let i = 0; i < st.length; i++) {
    if (st[i] !== "ok") continue;
    const blob = await Checkpoint.get(`img:${i}`).catch(() => null);
    if (blob) job.images.push(URL.createObjectURL(blob));
    else { st[i] = undefined; job.ocrState[i] = undefined; } // lost: open that page again
  }
  render();
}

// ------------------------------------------------------------------ run
async function start() {
  if (isRunning(job)) return;
  const [kind, url] = normalise($("url").value);
  show($("urlError"), false);
  if (!kind) {
    $("urlError").textContent = "Paste a costcoinsider.com link: an article such as https://www.costcoinsider.com/costco-november-30th-2026-coupons/ or the Coupons page https://www.costcoinsider.com/category/coupons/";
    show($("urlError"), true);
    $("url").focus();
    return;
  }
  store("lastUrl", url);
  await clearCheckpoint();
  job = { id: Date.now(), kind, inputUrl: url, modeChoice: mode, step: "queued", status: "Starting…", progress: 0,
    log: [], images: [], decision: null, pageState: [], ocrState: [], skipped: [], startedAt: Date.now(), resumeCount: 0 };
  launch(false);
}

/** Run (or resume) the job; a lock makes sure only one Coupon Scraper tab works on it. */
function launch(resumed) {
  resetRunView();
  show($("runCard"), true);
  $("runCard").scrollIntoView({ behavior: "smooth", block: "start" });
  return navigator.locks.request("coupon-scraper-run", { ifAvailable: true }, async (lock) => {
    if (!lock) {
      job = null;
      show($("runCard"), false);
      showBanner("A scrape is already running in another Coupon Scraper tab.", "Switch to that tab to follow it.");
      return;
    }
    await run(resumed);
  });
}

async function run(resumed) {
  $("start").disabled = true;
  await closeLeftoverHelper();
  const site = new CouponSite({ visible: $("showBrowser").checked, onLog: log, onOpen: (id) => store("helperWindow", id) });
  const visit = async (url) => { if (site.tabId === null) await site.open(url); else await site.goto(url); };
  try {
    if (resumed) {
      log(`— Picked up where it stopped (${new Date().toLocaleString()}) —`);
      await restoreThumbs();
    }
    getOcr().catch(() => {}); // warm up the OCR engine while the pages load

    if (job.kind === "category" && !job.articleUrl) {
      setStep("resolve", "Opening the Coupons page and finding the first Read More…", 0.03);
      log(`Open ${job.inputUrl}`);
      await visit(job.inputUrl);
      const found = await site.firstReadMore();
      if (!found) throw new Error("No “Read More” article was found on that page.");
      job.articleUrl = found;
      log(`First Read More: ${found}`);
      await saveJob();
    }
    if (job.kind === "article") job.articleUrl = job.inputUrl;

    if (job.kind === "category" && !job.approved) {
      setStep("resolve", "Reading the article…", 0.05);
      await visit(job.articleUrl);
      const meta = await describe(site, job.articleUrl);
      job.candidate = { url: job.articleUrl, title: meta.title, publish: meta.publishText, period: meta.period, pages: meta.pages.length, thumbnail: meta.thumb, mode: jobMode(job.articleUrl) };
      if (meta.thumb) {
        try { job.candidate.thumbBlob = URL.createObjectURL(await (await fetch(meta.thumb)).blob()); } catch { /* preview is optional */ }
      }
      setStep("confirm", "Waiting for you to confirm the article", 0.08);
      const approved = await new Promise((resolve) => (job.decision = resolve));
      if (!approved) {
        await site.close();
        await clearCheckpoint();
        setStep("rejected", "Stopped. Paste the correct link and start again.");
        return;
      }
      job.approved = true;
      await saveJob();
    }
    await scrape(site, visit);
  } catch (err) {
    console.error(err);
    job.error = err.message || String(err);
    log(`ERROR: ${job.error}`);
    setStep("error", `Error: ${job.error}`); // progress stays saved: "Continue where it stopped"
  } finally {
    await site.close();
    await chrome.storage.local.remove("helperWindow");
    finish();
  }
}

async function describe(site, articleUrl) {
  const meta = await site.readArticle(articleUrl);
  let period = null;
  for (const p of meta.paragraphs) { period = CouponParser.extractPeriod(p); if (period) break; }
  if (!period) period = CouponParser.extractPeriod(meta.body);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const parts = meta.date ? [meta.date[2], months.indexOf(meta.date[0]) + 1, meta.date[1]] : null;
  return { ...meta, period, publishParts: parts, publishText: meta.date ? `${meta.date[0]} ${meta.date[1]} ${meta.date[2]}` : "–" };
}

async function scrape(site, visit) {
  const articleUrl = job.articleUrl;
  job.mode = jobMode(articleUrl);
  if (!job.meta) {
    setStep("scrape", "Reading the article…", 0.1);
    await visit(articleUrl);
    const m = await describe(site, articleUrl);
    if (!m.pages.length) throw new Error("This article has no coupon pages (…-page-1/ links).");
    if (!m.publishParts) throw new Error("Could not find the article's publish date.");
    job.meta = { title: m.title, period: m.period, publishParts: m.publishParts, publishText: m.publishText, pages: m.pages, pageImages: m.pageImages || [] };
    job.title = m.title;
    job.pages = m.pages.length;
    log(`${m.title} | published ${m.publishText} | ${m.period || "no period found"} | ${m.pages.length} coupon pages | ${job.mode}`);
    await saveJob();
  }
  const meta = job.meta;
  const total = meta.pages.length;
  const backups = meta.pageImages || [];

  // 3. click through every coupon page to its full-size image; each image is saved as soon as it arrives.
  // A slow ad, a closed window or a failed download only costs retries; it never stops the run.
  const done = job.pageState.filter((s) => s === "ok" || s === "skipped").length;
  if (done) setStep("scrape", `${done} of ${total} pages already saved, continuing…`, 0.12 + 0.33 * done / total);
  for (let i = 0; i < total; i++) {
    if (job.pageState[i] === "ok" || job.pageState[i] === "skipped") continue;
    const n = i + 1;
    setStep("scrape", `Opening page ${n} of ${total}…`, job.progress);
    let full = null;
    for (let attempt = 1; attempt <= 3 && !full; attempt++) {
      try {
        await site.recover(articleUrl);
        full = await site.clickThrough(articleUrl, meta.pages[i]);
        log(`page ${n}/${total}: clicked through -> ${full}`);
      } catch (err) {
        log(`page ${n}/${total}: attempt ${attempt} failed (${err.message || err})${attempt < 3 ? ", retrying…" : ""}`);
        await sleep(1500 * attempt);
      }
    }
    if (!full && backups[i]) {
      full = backups[i];
      log(`page ${n}/${total}: using the image linked from the article -> ${full}`);
    }
    let loaded = null;
    for (const candidate of [...new Set([full, backups[i]].filter(Boolean))]) {
      for (let attempt = 1; attempt <= 3 && !loaded; attempt++) {
        try { loaded = await loadImage(candidate); full = candidate; } catch (err) {
          log(`page ${n}/${total}: image download attempt ${attempt} failed (${err.message || err})`);
          await sleep(1500 * attempt);
        }
      }
      if (loaded) break;
    }
    if (!loaded) {
      job.pageState[i] = "skipped";
      if (!job.skipped.includes(n)) job.skipped.push(n);
      log(`page ${n}/${total}: SKIPPED, its coupon image could not be opened`);
      await saveJob();
      continue;
    }
    await Checkpoint.put(`img:${i}`, loaded.blob);
    job.pageState[i] = "ok";
    job.resumeCount = 0;
    job.images.push(URL.createObjectURL(loaded.blob));
    setStep("scrape", `Clicked page ${n} of ${total} and its coupon image`, 0.12 + 0.33 * n / total);
    await saveJob();
  }
  await site.close();
  const okPages = [];
  for (let i = 0; i < total; i++) if (job.pageState[i] === "ok") okPages.push(i);
  if (!okPages.length) throw new Error("None of the coupon pages could be opened. Check your connection and try again.");

  // 4. OCR + parse; the coupons of each page are saved as soon as that page is read
  setStep("ocr", "Preparing the text reader…", 0.46);
  await getOcr();
  for (let k = 0; k < okPages.length; k++) {
    const i = okPages[k];
    job.ocrIndex = k;
    if (job.ocrState[i] === "done") continue;
    setStep("ocr", `Reading coupons on page ${k + 1} of ${okPages.length}`, 0.47 + 0.45 * k / okPages.length);
    let pageRows = [];
    try {
      const blob = await Checkpoint.get(`img:${i}`);
      pageRows = await ocrPage(blob, job.mode, `page-${String(i + 1).padStart(2, "0")}.jpg`);
      log(`OCR page ${k + 1}/${okPages.length}: ${pageRows.length} coupons`);
    } catch (err) {
      log(`OCR page ${k + 1}/${okPages.length}: FAILED (${err.message || err}), continuing with the other pages`);
    }
    await Checkpoint.put(`rows:${i}`, pageRows);
    job.ocrState[i] = "done";
    job.resumeCount = 0;
    await saveJob();
  }
  job.ocrIndex = okPages.length;
  render();
  let rows = [];
  for (const i of okPages) rows = rows.concat((await Checkpoint.get(`rows:${i}`)) || []);
  if (!rows.length) throw new Error("No coupons were recognised on these pages.");

  // 5. Excel
  setStep("excel", "Building the Excel workbook…", 0.95);
  const scrapedAt = new Date();
  const article = { title: meta.title, period: meta.period, publishParts: meta.publishParts };
  const { buffer, count, preview } = await CouponWorkbook.buildWorkbook({ rows, article, mode: job.mode, scrapedAt, sourceUrl: articleUrl });
  const name = CouponParser.fileName(job.mode, article, scrapedAt);
  const b64 = toBase64(buffer);
  job.file = name;
  job.rows = count;
  job.preview = preview;
  job.b64 = b64;
  await saveHistory({ name, mode: job.mode, rows: count, pages: okPages.length, title: meta.title, when: Date.now(), b64 });
  log(`Saved ${name} (${count} rows)`);
  download(name, b64);
  await clearCheckpoint(); // finished: nothing left to resume
  const missed = job.skipped.length ? ` (could not open page ${job.skipped.join(", ")}; see the log)` : "";
  setStep("done", `Done: ${count} coupons from ${okPages.length} of ${total} pages${missed}`, 1);
}

function finish() {
  $("start").disabled = false;
  show($("newScrape"), true);
  loadFiles();
}

// ------------------------------------------------------------------ files
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function download(name, b64) {
  const url = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${b64}`;
  chrome.downloads.download({ url, filename: name, saveAs: false });
}
async function saveHistory(entry) {
  const list = (await recall("history")) || [];
  list.unshift(entry);
  await store("history", list.slice(0, MAX_HISTORY));
}
async function loadFiles() {
  const list = $("files");
  list.setAttribute("aria-busy", "true");
  let files = (await recall("history")) || [];
  if (files.length > MAX_HISTORY) { files = files.slice(0, MAX_HISTORY); await store("history", files); }
  list.removeAttribute("aria-busy");
  list.innerHTML = "";
  if (!files.length) { list.innerHTML = '<li class="muted">No workbooks yet.</li>'; return; }
  files.forEach((f) => {
    const li = document.createElement("li");
    const left = document.createElement("div");
    left.style.minWidth = "0";
    const name = document.createElement("div");
    name.className = "file-name";
    const tag = document.createElement("span");
    tag.className = `file-type ${f.mode}`;
    tag.textContent = f.mode === "monthly" ? "Monthly" : "Weekly";
    name.append(tag, document.createTextNode(f.name));
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = `${new Date(f.when).toLocaleString()} · ${f.rows} coupons · ${f.pages} pages · ${f.title}`;
    left.append(name, meta);
    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "8px";
    const dl = document.createElement("button");
    dl.className = "btn btn-ghost btn-sm"; dl.type = "button"; dl.textContent = "Download";
    dl.addEventListener("click", () => { download(f.name, f.b64); flash(dl, "Downloaded ✓", "Download"); });
    const rm = document.createElement("button");
    rm.className = "btn btn-ghost btn-sm"; rm.type = "button";
    rm.innerHTML = '<span class="spinner spinner-sm" aria-hidden="true"></span><span>Remove</span>';
    rm.setAttribute("aria-label", `Remove ${f.name} from this list`);
    rm.addEventListener("click", async () => {
      rm.classList.add("loading"); rm.disabled = true;
      const all = (await recall("history")) || [];
      await store("history", all.filter((x) => !(x.when === f.when && x.name === f.name)));
      loadFiles();
    });
    actions.append(dl, rm);
    li.append(left, actions);
    list.append(li);
  });
}

// ------------------------------------------------------------------ view
function setMode(next) {
  mode = next;
  document.querySelectorAll(".segmented button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.mode === next)));
  $("modeHint").textContent = MODE_HINTS[next];
  store("mode", next);
}

function resetRunView() {
  $("thumbs").innerHTML = "";
  $("log").textContent = "";
  $("barFill").className = "bar-fill";
  $("filter").value = "";
  show($("confirmBox"), false);
  show($("progressBox"), true);
  show($("resultBox"), false);
  show($("stopBox"), false);
  show($("newScrape"), false);
  document.querySelectorAll("#stepper li").forEach((li) => (li.className = ""));
}

let shownImages = 0;
function render() {
  if (!job) return;
  const current = job.step === "done" ? STEPS.length : STEPS.indexOf(job.step);
  document.querySelectorAll("#stepper li").forEach((li) => {
    const i = STEPS.indexOf(li.dataset.step);
    const skipped = job.kind === "article" && (li.dataset.step === "resolve" || li.dataset.step === "confirm");
    li.className = skipped ? "skipped" : i < current || job.step === "done" ? "done" : i === current ? "active" : "";
    if (li.className === "active" && isRunning(job)) li.classList.add(job.step === "confirm" ? "waiting" : "working");
  });
  const running = isRunning(job);
  const working = running && job.step !== "confirm";
  $("start").disabled = running;
  $("start").classList.toggle("loading", working);
  $("startLabel").textContent = !running ? "Start" : working ? "Working…" : "Waiting for you…";
  show($("statusSpin"), working);
  $("runCard").setAttribute("aria-busy", String(working));
  if (job.step !== "confirm") { $("approve").classList.remove("loading"); $("approve").disabled = false; $("reject").disabled = false; }
  const pct = Math.round((job.progress || 0) * 100);
  $("barFill").style.width = `${pct}%`;
  $("barFill").classList.toggle("ok", job.step === "done");
  $("percent").textContent = `${pct}%`;
  $("statusText").textContent = job.status;

  if (job.images.length < shownImages) { $("thumbs").innerHTML = ""; shownImages = 0; }
  $("thumbs").querySelectorAll(".ph").forEach((el) => el.remove());
  for (; shownImages < job.images.length; shownImages++) {
    const a = document.createElement("a");
    a.href = job.images[shownImages];
    a.target = "_blank";
    a.title = `Coupon page ${shownImages + 1}`;
    const img = document.createElement("img");
    img.src = job.images[shownImages];
    img.alt = `Coupon page ${shownImages + 1}`;
    a.append(img);
    $("thumbs").append(a);
  }
  // placeholders for the coupon pages still to be opened
  if (job.step === "scrape" && job.pages > shownImages) {
    for (let k = shownImages; k < job.pages; k++) {
      const ph = document.createElement("div");
      ph.className = "ph" + (k === shownImages ? " next" : "");
      ph.innerHTML = k === shownImages ? `<span class="ph-in"><span class="spinner"></span>${k + 1}</span>` : String(k + 1);
      $("thumbs").append(ph);
    }
  }
  // while reading coupons: spinner on the page being read, tick on the ones done
  $("thumbs").querySelectorAll("a").forEach((a, k) => {
    const ocr = job.step === "ocr" || job.step === "excel" || job.step === "done";
    a.classList.toggle("reading", job.step === "ocr" && k === job.ocrIndex);
    a.classList.toggle("read", ocr && job.ocrIndex !== undefined && k < job.ocrIndex);
  });

  const confirming = job.step === "confirm" && job.candidate;
  show($("confirmBox"), confirming);
  show($("progressBox"), !confirming && job.step !== "done");
  if (confirming) {
    const c = job.candidate;
    $("cTitle").textContent = c.title;
    $("cDate").textContent = c.publish;
    $("cPeriod").textContent = c.period || "–";
    $("cPages").textContent = c.pages;
    $("cMode").textContent = c.mode === "monthly" ? "Monthly coupon book" : "Weekly deals";
    $("cOpen").href = c.url;
    if (c.thumbBlob) $("cThumb").src = c.thumbBlob;
    show($("cThumb"), Boolean(c.thumbBlob));
    $("confirmBox").classList.toggle("no-thumb", !c.thumbBlob);
  }
  if (job.step === "done") showResult();
  show($("resumeActions"), job.step === "error" && Boolean(job.id) && job.kind !== undefined);
  if (job.step !== "error") $("resume").classList.remove("loading");
  if (job.step === "rejected" || job.step === "error") {
    show($("stopBox"), true);
    $("stopBox").className = "notice" + (job.step === "error" ? " err" : "");
    $("stopTitle").textContent = job.step === "error" ? "Something went wrong" : "Stopped";
    $("stopText").textContent = job.step === "error"
      ? `${job.error}. Everything done so far is saved: press “Continue where it stopped”, or open “Activity log” for details.`
      : "Nothing was scraped. Paste the correct link above and press Start.";
    if (job.step === "rejected") { $("url").focus(); $("url").select(); }
  }
}

function showResult() {
  show($("resultBox"), true);
  show($("progressBox"), false);
  $("rTitle").textContent = job.title;
  $("rFile").textContent = job.file;
  $("sRows").textContent = job.rows;
  $("sPages").textContent = job.pages;
  $("sType").textContent = job.mode === "monthly" ? "Monthly" : "Weekly";
  $("sDisc").textContent = job.preview.filter((r) => r[5]).length;
  renderTable();
}

const LABELS = ["Brand", "Description", "Discount", "Value", "Limit", "Channel", "Period", "Price"];
function renderTable() {
  const rows = job?.preview || [];
  const q = $("filter").value.trim().toLowerCase();
  const body = document.querySelector("#preview tbody");
  body.innerHTML = "";
  const visible = rows.filter((r) => !q || r.some((v) => fmtValue(v).toLowerCase().includes(q)));
  for (const r of visible) {
    const tr = document.createElement("tr");
    [[r[3], ""], [r[4], "desc"], [r[5], "nowrap"], [r[6], "num"], [r[7], "nowrap"], [r[8], ""], [r[9], "period"], [r[10], "num"]].forEach(([v, cls]) => {
      const td = document.createElement("td");
      const text = fmtValue(v);
      td.className = cls + (text ? "" : " empty");
      td.textContent = text || "—";
      td.dataset.label = LABELS[tr.children.length];
      tr.append(td);
    });
    body.append(tr);
  }
  $("rowCount").textContent = q ? `${visible.length} of ${rows.length} rows` : `${rows.length} rows`;
}

// ------------------------------------------------------------------ wiring
document.querySelectorAll(".segmented button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
document.querySelectorAll("[data-fill]").forEach((b) => b.addEventListener("click", () => { $("url").value = b.dataset.fill; $("url").focus(); }));
$("clearUrl").addEventListener("click", () => { $("url").value = ""; $("url").focus(); });
$("start").addEventListener("click", start);
$("url").addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("start").disabled) start(); });
$("approve").addEventListener("click", () => {
  if (!job?.decision) return;
  $("approve").classList.add("loading"); $("approve").disabled = true; $("reject").disabled = true;
  job.decision(true);
});
$("reject").addEventListener("click", () => job?.decision && job.decision(false));
$("download").addEventListener("click", () => { if (job?.b64) { download(job.file, job.b64); flash($("download"), "Downloaded ✓", "Download Excel"); } });
$("filter").addEventListener("input", renderTable);
$("refreshFiles").addEventListener("click", async () => {
  const b = $("refreshFiles");
  b.classList.add("loading"); b.disabled = true;
  await Promise.all([loadFiles(), sleep(450)]); // keep the spinner visible long enough to notice
  b.classList.remove("loading"); b.disabled = false;
});
$("resume").addEventListener("click", () => {
  if (!job || isRunning(job)) return;
  $("resume").classList.add("loading");
  job.error = undefined;
  job.resumeCount = 0;
  launch(true);
});
$("discard").addEventListener("click", async () => {
  await clearCheckpoint();
  job = null;
  show($("runCard"), false);
  $("url").focus();
});
$("newScrape").addEventListener("click", () => {
  show($("runCard"), false);
  $("url").value = "";
  $("url").focus();
  window.scrollTo({ top: 0, behavior: "smooth" });
});
$("closeWelcome").addEventListener("click", () => show($("welcome"), false));
function showBanner(title, text) {
  $("resumeTitle").textContent = title;
  $("resumeText").textContent = text;
  show($("resumeBanner"), true);
}

(async function init() {
  const params = new URLSearchParams(location.search);
  show($("welcome"), params.has("welcome"));
  setMode((await recall("mode")) || "auto");
  $("url").value = params.get("url") || "";
  setPill("ok", "Ready");
  loadFiles();
  await resumeSaved();
})();

/** On opening the page: continue an unfinished scrape automatically (refresh, closed tab,
 *  browser restart), or offer "Continue where it stopped" if it ended with an error. */
async function resumeSaved() {
  let saved = null;
  try { saved = await Checkpoint.get("job"); } catch (err) { console.warn(err); }
  if (!saved || saved.step === "done" || saved.step === "rejected") { await clearCheckpoint(); return; }
  job = { pageState: [], ocrState: [], skipped: [], log: [], ...saved, images: [], decision: null };
  $("url").value = job.inputUrl || "";
  if (job.modeChoice) setMode(job.modeChoice);
  const label = job.title || job.inputUrl;
  if (job.step === "error" || (job.resumeCount || 0) >= MAX_AUTO_RESUMES) {
    if (job.step !== "error") { job.error = "It was interrupted several times in a row"; job.step = "error"; job.status = `Error: ${job.error}`; }
    resetRunView();
    show($("runCard"), true);
    $("log").textContent = job.log.join("\n");
    await restoreThumbs();
    showBanner("Your last scrape did not finish.", `${label}: everything done so far is saved.`);
    return;
  }
  job.resumeCount = (job.resumeCount || 0) + 1;
  showBanner("Picking up where you left off…", `${label}: your progress was saved, so only the remaining steps run.`);
  setTimeout(() => show($("resumeBanner"), false), 12000);
  $("log").textContent = job.log.join("\n");
  launch(true);
}
