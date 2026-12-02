/* Saved progress of the current scrape, so a refresh, a closed tab or a closed browser
 * never loses work. Lives in the extension's own IndexedDB (no size worries for the page
 * images). Keys: "job" (state), "img:<i>" (page image blob), "rows:<i>" (coupons read). */
(function (root) {
  "use strict";
  const DB = "coupon-scraper";
  const STORE = "checkpoint";
  let dbPromise = null;

  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbPromise = null; reject(req.error); };
      });
    }
    return dbPromise;
  }

  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error("Saving progress was aborted"));
    });
  }

  root.Checkpoint = {
    get: (key) => tx("readonly", (s) => s.get(key)),
    put: (key, value) => tx("readwrite", (s) => s.put(value, key)),
    clear: () => tx("readwrite", (s) => s.clear()),
  };
})(globalThis);
