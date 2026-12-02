// Toolbar click: open (or focus) the scraper app, passing the current tab's link.
chrome.action.onClicked.addListener(async (tab) => {
  const app = chrome.runtime.getURL("app.html");
  const link = /^https:\/\/(www\.)?costcoinsider\.com\//.test(tab?.url || "") ? tab.url : "";
  const [existing] = await chrome.tabs.query({ url: app + "*" });
  const target = app + (link ? `?url=${encodeURIComponent(link)}` : "");
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, ...(link ? { url: target } : {}) });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: target });
  }
});
