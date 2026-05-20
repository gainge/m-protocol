"use strict";

// IndexedDB wrapper for stored BTT runs. One object store ("runs") keyed by
// autoincrement id, indexed by createdAt for chronological queries. Each run
// record is the full schema-v2 JSON assembled by Recorder.

const Storage_ = (function () {
  const DB_NAME = "input-history";
  const DB_VERSION = 1;
  const STORE = "runs";

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
          store.createIndex("createdAt", "createdAt", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(mode) {
    return open().then((db) => db.transaction(STORE, mode).objectStore(STORE));
  }
  function req2promise(r) {
    return new Promise((res, rej) => {
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }

  async function putRun(record) {
    const store = await tx("readwrite");
    return req2promise(store.add(record));
  }
  async function getRun(id) {
    const store = await tx("readonly");
    return req2promise(store.get(id));
  }
  async function deleteRun(id) {
    const store = await tx("readwrite");
    return req2promise(store.delete(id));
  }
  async function clearAll() {
    const store = await tx("readwrite");
    return req2promise(store.clear());
  }
  async function count() {
    const store = await tx("readonly");
    return req2promise(store.count());
  }

  // Newest-first list of run summaries (no samples — keep payloads small for
  // sidebar rendering). Sidebar only needs id + createdAt + result + stage.
  async function listRuns({ limit = 200 } = {}) {
    const store = await tx("readonly");
    const idx = store.index("createdAt");
    return new Promise((res, rej) => {
      const out = [];
      const req = idx.openCursor(null, "prev"); // newest first
      req.onsuccess = () => {
        const c = req.result;
        if (!c || out.length >= limit) {
          res(out);
          return;
        }
        const r = c.value;
        out.push({
          id: r.id,
          createdAt: r.createdAt,
          resultName: r.result ? r.result.name : null,
          stageId: r.metadata ? r.metadata.stageId : null,
          stageName: r.metadata ? r.metadata.stageName : null,
          elapsedMs: r.result ? r.result.elapsedMs : null,
          elapsedFrames: r.result ? r.result.elapsedFrames : null,
        });
        c.continue();
      };
      req.onerror = () => rej(req.error);
    });
  }

  async function pruneToLimit(maxN) {
    const total = await count();
    if (total <= maxN) return;
    const toDrop = total - maxN;
    const store = await tx("readwrite");
    const idx = store.index("createdAt");
    return new Promise((res, rej) => {
      let dropped = 0;
      const req = idx.openCursor(null, "next"); // oldest first
      req.onsuccess = () => {
        const c = req.result;
        if (!c || dropped >= toDrop) {
          res(dropped);
          return;
        }
        c.delete();
        dropped++;
        c.continue();
      };
      req.onerror = () => rej(req.error);
    });
  }

  return { putRun, getRun, deleteRun, clearAll, count, listRuns, pruneToLimit };
})();
