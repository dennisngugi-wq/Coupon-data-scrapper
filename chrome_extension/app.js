const API = "http://127.0.0.1:8765";
const STEPS = ["resolve", "confirm", "scrape", "ocr", "excel"];
const MODE_HINTS = {
  auto: "Detected from the link: coupon book articles are Monthly, everything else is Weekly.",
  weekly: "Weekly Insider Deals: discounts as printed (\"$5 OFF\"), dates per coupon.",
  monthly: "Monthly Coupon Book: discounts as \"SAVE $X\", one fixed date range for the book.",
};
const $ = (id) => document.getElementById(id);

let mode = "auto";
let jobId = null;
let poll = null;
let lastJob = null;
let shownImages = 0;
let engineOnline = false;

// ---------- helpers ----------
function store(key, value) {
  try { chrome.storage?.local.set({ [key]: value }); } catch { /* storage optional */ }
}
async function recall(key) {
  try { return (await chrome.storage.local.get(key))[key]; } catch { return undefined; }
}
async function api(path, options = {}) {
  const res = await fetch(API + path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
function show(el, visible) { el.classList.toggle("hidden", !visible); }
function fmtValue(v) {
  if (v === null || v === undefined || v === "") return "";
  return typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(2)) : String(v);
}
function download(name) {
  chrome.downloads.download({ url: `${API}/files/${encodeURIComponent(name)}`, filename: name, saveAs: false });
}

// ---------- engine status ----------
async function checkEngine() {
  const pill = $("engine");
  try {
    const health = await api("/health");
    engineOnline = true;
    pill.className = "pill " + (health.busy ? "pill-busy" : "pill-ok");
    $("engineText").textContent = health.busy ? "Engine busy" : "Engine ready";
    show($("offline"), false);
  } catch {
    engineOnline = false;
    pill.className = "pill pill-bad";
    $("engineText").textContent = "Engine offline";
    show($("offline"), true);
  }
  $("start").disabled = !engineOnline || Boolean(poll);
}

// ---------- mode ----------
function setMode(next) {
  mode = next;
  document.querySelectorAll(".segmented button").forEach((b) =>
    b.setAttribute("aria-checked", String(b.dataset.mode === next)));
  $("modeHint").textContent = MODE_HINTS[next];
  store("mode", next);
}

// ---------- run ----------
async function start() {
  const url = $("url").value.trim();
  show($("urlError"), false);
  if (!/^https?:\/\/(www\.)?costcoinsider\.com\//i.test(url)) {
    $("urlError").textContent = "Paste a costcoinsider.com link (an article, or the Coupons page).";
    show($("urlError"), true);
    $("url").focus();
    return;
  }
  $("start").disabled = true;
  try {
    const data = await api("/run", {
      method: "POST",
      body: JSON.stringify({ url, mode, show_browser: $("showBrowser").checked }),
    });
    store("lastUrl", url);
    beginTracking(data.job);
  } catch (err) {
    $("urlError").textContent = err.message;
    show($("urlError"), true);
    $("start").disabled = false;
  }
}

function resetRunView() {
  shownImages = 0;
  $("thumbs").innerHTML = "";
  $("log").textContent = "";
  $("barFill").className = "bar-fill";
  show($("confirmBox"), false);
  show($("progressBox"), true);
  show($("resultBox"), false);
  show($("stopBox"), false);
  show($("newScrape"), false);
  document.querySelectorAll("#stepper li").forEach((li) => (li.className = ""));
}

function beginTracking(id) {
  jobId = id;
  store("jobId", id);
  resetRunView();
  show($("runCard"), true);
  $("runCard").scrollIntoView({ behavior: "smooth", block: "start" });
  clearInterval(poll);
  poll = setInterval(refresh, 1200);
  refresh();
}

async function refresh() {
  if (!jobId) return;
  let job;
  try {
    job = await api(`/status/${jobId}`);
  } catch {
    // job unknown (engine restarted) or engine offline
    if (engineOnline) { stopTracking(); show($("runCard"), false); }
    return;
  }
  lastJob = job;
  render(job);
  if (["done", "error", "rejected"].includes(job.step)) stopTracking();
}

function stopTracking() {
  clearInterval(poll);
  poll = null;
  store("jobId", null);
  $("start").disabled = !engineOnline;
  show($("newScrape"), true);
  loadFiles();
}

function render(job) {
  // stepper
  const current = job.step === "done" ? STEPS.length : STEPS.indexOf(job.step);
  document.querySelectorAll("#stepper li").forEach((li) => {
    const i = STEPS.indexOf(li.dataset.step);
    const skipped = job.kind === "article" && (li.dataset.step === "resolve" || li.dataset.step === "confirm");
    li.className = skipped ? "skipped" : i < current || job.step === "done" ? "done" : i === current ? "active" : "";
  });

  // progress
  const pct = Math.round((job.progress || 0) * 100);
  $("barFill").style.width = `${pct}%`;
  $("barFill").classList.toggle("ok", job.step === "done");
  $("percent").textContent = `${pct}%`;
  $("statusText").textContent = job.status;
  const log = $("log");
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  log.textContent = (job.log || []).join("\n");
  if (atBottom) log.scrollTop = log.scrollHeight;

  // clicked full-size coupon images
  const images = job.images || [];
  for (; shownImages < images.length; shownImages++) {
    const a = document.createElement("a");
    a.href = images[shownImages];
    a.target = "_blank";
    a.rel = "noopener";
    a.title = `Coupon page ${shownImages + 1}`;
    const img = document.createElement("img");
    img.src = images[shownImages];
    img.alt = `Coupon page ${shownImages + 1}`;
    img.loading = "lazy";
    a.append(img);
    $("thumbs").append(a);
  }

  // confirmation
  const confirming = job.step === "confirm" && job.candidate;
  show($("confirmBox"), confirming);
  show($("progressBox"), !confirming && job.step !== "done");
  if (confirming) {
    const c = job.candidate;
    $("cTitle").textContent = c.title;
    $("cDate").textContent = c.publish_date || "–";
    $("cPeriod").textContent = c.period || "–";
    $("cPages").textContent = c.pages;
    $("cMode").textContent = c.mode === "monthly" ? "Monthly coupon book" : "Weekly deals";
    $("cOpen").href = c.url;
    if (c.thumbnail) { $("cThumb").src = c.thumbnail; show($("cThumb"), true); } else show($("cThumb"), false);
  }

  // finished / stopped
  if (job.step === "done") showResult(job);
  if (job.step === "rejected" || job.step === "error") {
    show($("stopBox"), true);
    $("stopBox").className = "notice" + (job.step === "error" ? " err" : "");
    $("stopTitle").textContent = job.step === "error" ? "Something went wrong" : "Stopped";
    $("stopText").textContent = job.step === "error"
      ? `${job.error || job.status}. The activity log above has the details.`
      : "Nothing was scraped. Paste the correct link above and press Start.";
    if (job.step === "rejected") { $("url").focus(); $("url").select(); }
  }
}

let resultShownFor = null;
async function showResult(job) {
  show($("resultBox"), true);
  show($("progressBox"), false);
  $("rTitle").textContent = job.title || "Workbook ready";
  $("rFile").textContent = job.file;
  $("sRows").textContent = job.rows;
  $("sPages").textContent = job.pages;
  $("sType").textContent = job.mode === "monthly" ? "Monthly" : "Weekly";
  const rows = job.preview?.rows || [];
  $("sDisc").textContent = rows.filter((r) => r[5]).length;
  renderTable(rows);
  if (resultShownFor !== job.id) {
    resultShownFor = job.id;
    const autoDownloaded = await recall("downloaded");
    if (autoDownloaded !== job.id) { download(job.file); store("downloaded", job.id); }
  }
}

function renderTable(rows) {
  const q = $("filter").value.trim().toLowerCase();
  const body = document.querySelector("#preview tbody");
  body.innerHTML = "";
  const visible = rows.filter((r) => !q || r.some((v) => String(v ?? "").toLowerCase().includes(q)));
  for (const r of visible) {
    const tr = document.createElement("tr");
    const cells = [
      [r[3], ""], [r[4], "desc"], [r[5], ""], [fmtValue(r[6]), "num"],
      [r[7], ""], [r[8], ""], [r[9], ""], [fmtValue(r[10]), "num"],
    ];
    for (const [value, cls] of cells) {
      const td = document.createElement("td");
      td.className = cls + (value === null || value === undefined || value === "" ? " empty" : "");
      td.textContent = value === null || value === undefined || value === "" ? "—" : value;
      tr.append(td);
    }
    body.append(tr);
  }
  $("rowCount").textContent = q ? `${visible.length} of ${rows.length} rows` : `${rows.length} rows`;
}

async function decide(approve) {
  $("approve").disabled = $("reject").disabled = true;
  try {
    await api(`/confirm/${jobId}`, { method: "POST", body: JSON.stringify({ approve, mode }) });
    refresh();
  } catch (err) {
    alertInline(err.message);
  } finally {
    $("approve").disabled = $("reject").disabled = false;
  }
}
function alertInline(message) {
  $("statusText").textContent = message;
}

// ---------- recent files ----------
async function loadFiles() {
  const list = $("files");
  try {
    const files = await api("/files");
    list.innerHTML = "";
    if (!files.length) { list.innerHTML = '<li class="muted">No workbooks yet.</li>'; return; }
    for (const f of files) {
      const li = document.createElement("li");
      const kind = /Coupon Books/.test(f.name) ? "monthly" : "weekly";
      const left = document.createElement("div");
      left.style.minWidth = "0";
      const name = document.createElement("div");
      name.className = "file-name";
      const tag = document.createElement("span");
      tag.className = `file-type ${kind}`;
      tag.textContent = kind === "monthly" ? "Monthly" : "Weekly";
      name.append(tag, document.createTextNode(f.name));
      const meta = document.createElement("div");
      meta.className = "file-meta";
      meta.textContent = `${new Date(f.modified * 1000).toLocaleString()} · ${(f.size / 1024).toFixed(1)} KB`;
      left.append(name, meta);
      const btn = document.createElement("button");
      btn.className = "btn btn-ghost btn-sm";
      btn.type = "button";
      btn.textContent = "Download";
      btn.addEventListener("click", () => download(f.name));
      li.append(left, btn);
      list.append(li);
    }
  } catch {
    list.innerHTML = '<li class="muted">Start the engine to see your workbooks.</li>';
  }
}

// ---------- wire up ----------
document.querySelectorAll(".segmented button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
document.querySelectorAll("[data-fill]").forEach((b) => b.addEventListener("click", () => { $("url").value = b.dataset.fill; $("url").focus(); }));
$("clearUrl").addEventListener("click", () => { $("url").value = ""; $("url").focus(); });
$("start").addEventListener("click", start);
$("url").addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("start").disabled) start(); });
$("approve").addEventListener("click", () => decide(true));
$("reject").addEventListener("click", () => decide(false));
$("download").addEventListener("click", () => lastJob?.file && download(lastJob.file));
$("filter").addEventListener("input", () => renderTable(lastJob?.preview?.rows || []));
$("refreshFiles").addEventListener("click", loadFiles);
$("newScrape").addEventListener("click", () => {
  show($("runCard"), false);
  $("url").value = "";
  $("url").focus();
  window.scrollTo({ top: 0, behavior: "smooth" });
});
$("copyCmd").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("startCmd").textContent);
  $("copyCmd").textContent = "Copied";
  setTimeout(() => ($("copyCmd").textContent = "Copy"), 1500);
});

(async function init() {
  setMode((await recall("mode")) || "auto");
  const fromTab = new URLSearchParams(location.search).get("url");
  $("url").value = fromTab || "";
  await checkEngine();
  setInterval(checkEngine, 5000);
  loadFiles();
  const running = await recall("jobId");
  if (running && engineOnline) beginTracking(running);
})();
