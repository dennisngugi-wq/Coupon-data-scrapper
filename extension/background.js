// Opens the Coupon Scraper page: right after installation, on every toolbar click, and
// when Chrome starts again while a scrape was unfinished (it then resumes by itself).
const APP = chrome.runtime.getURL("app.html");

async function openApp(link) {
  const target = APP + (link ? `?url=${encodeURIComponent(link)}` : "");
  const [existing] = await chrome.tabs.query({ url: APP + "*" });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, ...(link ? { url: target } : {}) });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: target });
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") chrome.tabs.create({ url: APP + "?welcome=1" });
});

chrome.action.onClicked.addListener((tab) => {
  const onSite = /^https:\/\/(www\.)?costcoinsider\.com\//.test(tab?.url || "");
  openApp(onSite ? tab.url : "");
});

// Browser closed by mistake mid-scrape: when Chrome opens again, reopen the scraper.
// The page itself finds the saved progress and continues from the last finished step.
chrome.runtime.onStartup.addListener(async () => {
  const { pending } = await chrome.storage.local.get("pending");
  if (!pending) return;
  chrome.action.setBadgeText({ text: pending.step === "error" ? "!" : "…" });
  // give Chrome a moment to restore its own tabs (it may restore the scraper tab itself)
  await new Promise((r) => setTimeout(r, 2500));
  await openApp("");
});
