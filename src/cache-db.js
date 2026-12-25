export const CACHE_DB_NAME = "PikPakDedupeCacheDB";
export const CACHE_DB_VERSION = 2;
export const CACHE_SCHEMA_VERSION = 1;

export const FILE_RECORD_FIELDS = [
  "id",
  "parent_id",
  "path",
  "name",
  "size",
  "hash",
  "mime_type",
  "file_extension",
  "created_time",
  "modified_time",
  "duration",
  "width",
  "height",
  "thumbnail_link",
  "dhash",
];

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeCacheDHash(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(clean) ? clean : null;
}

function sanitizeProtectedFolderEntries(list) {
  const arr = Array.isArray(list) ? list : typeof list === "string" ? [list] : [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    if (typeof raw !== "string") continue;
    let s = raw.trim().replace(/\\+/g, "/").replace(/\/+/g, "/");
    if (!s) continue;
    if (!s.startsWith("/")) s = `/${s}`;
    if (s.length > 1 && s.endsWith("/")) s = s.replace(/\/+$/g, "");
    if (!s || s === "/") continue;
    const lower = s.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(s);
  }
  return out;
}

export function sanitizeDismissedGroupEntries(list) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const key = typeof raw.key === "string" ? raw.key.trim() : "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      tier: typeof raw.tier === "string" && raw.tier.trim() ? raw.tier.trim().toLowerCase() : "unknown",
      label: typeof raw.label === "string" ? raw.label.trim() : "",
      dismissedAt: typeof raw.dismissedAt === "string" ? raw.dismissedAt.trim() : "",
    });
  }
  return out;
}

export function sanitizeFileRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!id || !name) return null;

  const sizeNum = Number(raw.size);
  const size = Number.isFinite(sizeNum) && sizeNum >= 0 ? Math.floor(sizeNum) : 0;

  return {
    id,
    parent_id: typeof raw.parent_id === "string" ? raw.parent_id : "",
    path: typeof raw.path === "string" ? raw.path : `/${name}`,
    name,
    size,
    hash: typeof raw.hash === "string" ? raw.hash.trim().toLowerCase() : "",
    mime_type: typeof raw.mime_type === "string" ? raw.mime_type : "",
    file_extension: typeof raw.file_extension === "string" ? raw.file_extension.toLowerCase() : "",
    created_time: typeof raw.created_time === "string" ? raw.created_time : "",
    modified_time: typeof raw.modified_time === "string" ? raw.modified_time : "",
    duration: toNumberOrNull(raw.duration),
    width: toNumberOrNull(raw.width),
    height: toNumberOrNull(raw.height),
    thumbnail_link: typeof raw.thumbnail_link === "string" ? raw.thumbnail_link : "",
    dhash: typeof raw.dhash === "string" && raw.dhash.trim() ? raw.dhash.trim() : null,
  };
}

/**
 * Upsert merge helper: preserves existing cached `dhash` when `id`, `hash`,
 * and `modified_time` are unchanged and incoming record has no `dhash`.
 */
export function mergeFileRecord(existing, incoming) {
  const next = sanitizeFileRecord(incoming);
  if (!next) return null;
  if (!existing || typeof existing !== "object") return next;

  const sameIdentity =
    existing.id === next.id &&
    existing.hash === next.hash &&
    existing.modified_time === next.modified_time;

  if (sameIdentity && next.dhash === null && typeof existing.dhash === "string" && existing.dhash) {
    return { ...next, dhash: existing.dhash };
  }
  return next;
}

export function buildCacheExport({ files = [], meta = {}, exportedAt = new Date().toISOString() } = {}) {
  const sanitized = [];
  for (const item of files) {
    const clean = sanitizeFileRecord(item);
    if (clean) sanitized.push(clean);
  }
  return {
    schemaVersion: CACHE_SCHEMA_VERSION,
    exportedAt,
    meta: meta && typeof meta === "object" ? { ...meta } : {},
    files: sanitized,
  };
}

export function validateAndParseCacheImport(input) {
  let parsed = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return { ok: false, error: "Invalid JSON syntax." };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Import payload must be a JSON object." };
  }

  if (parsed.schemaVersion !== CACHE_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported schemaVersion: expected ${CACHE_SCHEMA_VERSION}, got ${String(parsed.schemaVersion)}.`,
    };
  }

  if (!Array.isArray(parsed.files)) {
    return { ok: false, error: "Import payload is missing a 'files' array." };
  }

  const files = [];
  for (let i = 0; i < parsed.files.length; i += 1) {
    const clean = sanitizeFileRecord(parsed.files[i]);
    if (!clean) {
      return {
        ok: false,
        error: `Invalid file record at index ${i}: 'id' and 'name' are required strings.`,
      };
    }
    files.push(clean);
  }

  const meta =
    parsed.meta && typeof parsed.meta === "object" && !Array.isArray(parsed.meta)
      ? { ...parsed.meta }
      : {};
  if (Array.isArray(meta.dismissedGroups)) {
    meta.dismissedGroups = sanitizeDismissedGroupEntries(meta.dismissedGroups);
  }

  return {
    ok: true,
    data: {
      schemaVersion: CACHE_SCHEMA_VERSION,
      exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : new Date().toISOString(),
      meta,
      files,
    },
  };
}

export function buildMoveReceipt({
  targetFolderId = "",
  items = [],
  now = new Date(),
  status = "pending",
} = {}) {
  const dateObj = now instanceof Date ? now : new Date(now);
  const iso = dateObj.toISOString().replace(/\.\d{3}Z$/, "Z");
  const receiptId = `move_${iso.replace(/:/g, "-")}`;
  const cleanItems = [];
  const seen = new Set();

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    cleanItems.push({
      id,
      name: typeof item.name === "string" ? item.name : "",
      original_parent_id:
        typeof item.original_parent_id === "string"
          ? item.original_parent_id
          : typeof item.parent_id === "string"
          ? item.parent_id
          : "",
      original_path:
        typeof item.original_path === "string"
          ? item.original_path
          : typeof item.path === "string"
          ? item.path
          : "",
    });
  }

  return {
    receiptId,
    createdAt: iso,
    targetFolderId: String(targetFolderId || ""),
    status,
    items: cleanItems,
  };
}

export function filterReceiptToMovedIds(
  receipt,
  movedIds,
  { status = "completed", uncertainIds = [] } = {}
) {
  if (!receipt || typeof receipt !== "object") return null;
  const movedSet = new Set(Array.isArray(movedIds) ? movedIds : []);
  const uncertainSet = new Set(Array.isArray(uncertainIds) ? uncertainIds : []);
  const filteredItems = [];

  for (const item of Array.isArray(receipt.items) ? receipt.items : []) {
    if (movedSet.has(item.id)) {
      const clean = { ...item };
      delete clean.uncertain;
      filteredItems.push(clean);
    } else if (uncertainSet.has(item.id)) {
      filteredItems.push({ ...item, uncertain: true });
    }
  }

  return {
    receiptId: receipt.receiptId,
    createdAt: receipt.createdAt,
    targetFolderId: receipt.targetFolderId,
    status,
    items: filteredItems,
  };
}

function idbRequestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
  });
}

function idbTxDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

export function createCacheDb({
  dbName = CACHE_DB_NAME,
  version = CACHE_DB_VERSION,
  indexedDBImpl = typeof indexedDB !== "undefined" ? indexedDB : null,
} = {}) {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    if (!indexedDBImpl) {
      return Promise.reject(new Error("IndexedDB is not available in this environment."));
    }
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDBImpl.open(dbName, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("files")) {
          const store = db.createObjectStore("files", { keyPath: "id" });
          store.createIndex("by_parent_id", "parent_id", { unique: false });
          store.createIndex("by_hash", "hash", { unique: false });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("receipts")) {
          db.createObjectStore("receipts", { keyPath: "receiptId" });
        }
      };
      req.onblocked = () => {
        dbPromise = null;
        reject(
          new Error(
            "IndexedDB upgrade blocked by another open PikPak tab. Close other tabs and retry."
          )
        );
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error("Failed to open IndexedDB"));
      };
    });
    return dbPromise;
  }

  /**
   * Upsert file records without clearing the store.
   * Preserves cached `dhash` when `id`, `hash`, and `modified_time` are unchanged.
   */
  async function upsertFiles(records, { preserveDhash = true } = {}) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    const db = await open();
    const tx = db.transaction(["files"], "readwrite");
    const store = tx.objectStore("files");

    let count = 0;
    for (const raw of records) {
      const clean = sanitizeFileRecord(raw);
      if (!clean) continue;

      if (preserveDhash) {
        const existing = await idbRequestToPromise(store.get(clean.id));
        const merged = mergeFileRecord(existing, clean);
        if (merged) {
          store.put(merged);
          count += 1;
        }
      } else {
        store.put(clean);
        count += 1;
      }
    }

    await idbTxDone(tx);
    return count;
  }

  async function getAllFiles() {
    const db = await open();
    const tx = db.transaction(["files"], "readonly");
    const store = tx.objectStore("files");
    const result = await idbRequestToPromise(store.getAll());
    await idbTxDone(tx);
    return Array.isArray(result) ? result : [];
  }

  async function countFiles() {
    const db = await open();
    const tx = db.transaction(["files"], "readonly");
    const store = tx.objectStore("files");
    const count = await idbRequestToPromise(store.count());
    await idbTxDone(tx);
    return typeof count === "number" ? count : 0;
  }

  async function clearFiles() {
    const db = await open();
    const tx = db.transaction(["files"], "readwrite");
    tx.objectStore("files").clear();
    await idbTxDone(tx);
  }

  async function setMeta(key, value) {
    const db = await open();
    const tx = db.transaction(["meta"], "readwrite");
    tx.objectStore("meta").put({ key: String(key), value });
    await idbTxDone(tx);
  }

  async function getMeta(key) {
    const db = await open();
    const tx = db.transaction(["meta"], "readonly");
    const entry = await idbRequestToPromise(tx.objectStore("meta").get(String(key)));
    await idbTxDone(tx);
    return entry ? entry.value : null;
  }

  async function getAllMeta() {
    const db = await open();
    const tx = db.transaction(["meta"], "readonly");
    const entries = await idbRequestToPromise(tx.objectStore("meta").getAll());
    await idbTxDone(tx);
    const out = {};
    for (const entry of entries || []) {
      if (entry && typeof entry.key === "string") {
        out[entry.key] = entry.value;
      }
    }
    return out;
  }

  async function removeFilesByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const db = await open();
    const tx = db.transaction(["files"], "readwrite");
    const store = tx.objectStore("files");
    let removed = 0;
    for (const id of ids) {
      if (typeof id === "string" && id.trim()) {
        store.delete(id.trim());
        removed += 1;
      }
    }
    await idbTxDone(tx);
    return removed;
  }

  async function updateFilesLocation(updates) {
    if (!Array.isArray(updates) || updates.length === 0) return 0;
    const db = await open();
    const tx = db.transaction(["files"], "readwrite");
    const store = tx.objectStore("files");
    let updated = 0;
    for (const u of updates) {
      if (!u || typeof u.id !== "string" || !u.id.trim()) continue;
      const existing = await idbRequestToPromise(store.get(u.id.trim()));
      if (!existing) continue;
      const next = {
        ...existing,
        parent_id: typeof u.parent_id === "string" ? u.parent_id : existing.parent_id,
        path: typeof u.path === "string" && u.path ? u.path : existing.path,
      };
      store.put(next);
      updated += 1;
    }
    await idbTxDone(tx);
    return updated;
  }

  async function updateFileDHashes(updates) {
    if (!Array.isArray(updates) || updates.length === 0) return 0;
    const db = await open();
    const tx = db.transaction(["files"], "readwrite");
    const store = tx.objectStore("files");
    let updated = 0;
    for (const u of updates) {
      if (!u || typeof u.id !== "string" || !u.id.trim()) continue;
      const cleanHash = normalizeCacheDHash(u.dhash);
      if (u.dhash !== null && cleanHash === null) continue;
      const existing = await idbRequestToPromise(store.get(u.id.trim()));
      if (!existing) continue;
      store.put({
        ...existing,
        dhash: cleanHash,
      });
      updated += 1;
    }
    await idbTxDone(tx);
    return updated;
  }

  async function saveReceipt(receipt) {
    if (!receipt || typeof receipt.receiptId !== "string" || !receipt.receiptId) {
      throw new Error("saveReceipt requires a receipt with a valid receiptId");
    }
    const db = await open();
    const tx = db.transaction(["receipts"], "readwrite");
    tx.objectStore("receipts").put(receipt);
    await idbTxDone(tx);
    return receipt;
  }

  async function getReceipts() {
    const db = await open();
    const tx = db.transaction(["receipts"], "readonly");
    const list = await idbRequestToPromise(tx.objectStore("receipts").getAll());
    await idbTxDone(tx);
    return (Array.isArray(list) ? list : []).sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );
  }

  async function getLatestReceipt() {
    const list = await getReceipts();
    return list.length > 0 ? list[0] : null;
  }

  async function deleteReceipt(receiptId) {
    if (!receiptId) return;
    const db = await open();
    const tx = db.transaction(["receipts"], "readwrite");
    tx.objectStore("receipts").delete(String(receiptId));
    await idbTxDone(tx);
  }

  async function getProtectedFolders() {
    const raw = await getMeta("protectedFolders");
    return sanitizeProtectedFolderEntries(raw);
  }

  async function setProtectedFolders(folders) {
    const clean = sanitizeProtectedFolderEntries(folders);
    await setMeta("protectedFolders", clean);
    return clean;
  }

  async function getDismissedGroups() {
    const raw = await getMeta("dismissedGroups");
    return sanitizeDismissedGroupEntries(raw);
  }

  async function setDismissedGroups(entries) {
    const clean = sanitizeDismissedGroupEntries(entries);
    await setMeta("dismissedGroups", clean);
    return clean;
  }

  async function clearAll() {
    const db = await open();
    const tx = db.transaction(["files", "meta"], "readwrite");
    tx.objectStore("files").clear();
    tx.objectStore("meta").clear();
    await idbTxDone(tx);
  }

  return {
    open,
    upsertFiles,
    getAllFiles,
    countFiles,
    clearFiles,
    removeFilesByIds,
    updateFilesLocation,
    updateFileDHashes,
    setMeta,
    getMeta,
    getAllMeta,
    getProtectedFolders,
    setProtectedFolders,
    getDismissedGroups,
    setDismissedGroups,
    saveReceipt,
    getReceipts,
    getLatestReceipt,
    deleteReceipt,
    clearAll,
  };
}

/**
 * Lightweight in-memory cache store with the exact same interface as createCacheDb,
 * useful for unit tests and environments without IndexedDB.
 */
export function createMemoryCacheDb() {
  const filesMap = new Map();
  const metaMap = new Map();
  const receiptsMap = new Map();

  return {
    async open() {
      return true;
    },
    async upsertFiles(records, { preserveDhash = true } = {}) {
      let count = 0;
      for (const raw of records || []) {
        const clean = sanitizeFileRecord(raw);
        if (!clean) continue;
        const next = preserveDhash ? mergeFileRecord(filesMap.get(clean.id), clean) : clean;
        if (next) {
          filesMap.set(next.id, next);
          count += 1;
        }
      }
      return count;
    },
    async getAllFiles() {
      return Array.from(filesMap.values());
    },
    async countFiles() {
      return filesMap.size;
    },
    async clearFiles() {
      filesMap.clear();
    },
    async removeFilesByIds(ids) {
      let removed = 0;
      for (const id of ids || []) {
        if (filesMap.delete(id)) removed += 1;
      }
      return removed;
    },
    async updateFilesLocation(updates) {
      let updated = 0;
      for (const u of updates || []) {
        const existing = u && filesMap.get(u.id);
        if (!existing) continue;
        filesMap.set(u.id, {
          ...existing,
          parent_id: typeof u.parent_id === "string" ? u.parent_id : existing.parent_id,
          path: typeof u.path === "string" && u.path ? u.path : existing.path,
        });
        updated += 1;
      }
      return updated;
    },
    async updateFileDHashes(updates) {
      let updated = 0;
      for (const u of updates || []) {
        if (!u || typeof u.id !== "string" || !u.id.trim()) continue;
        const cleanHash = normalizeCacheDHash(u.dhash);
        if (u.dhash !== null && cleanHash === null) continue;
        const existing = filesMap.get(u.id.trim());
        if (!existing) continue;
        filesMap.set(existing.id, {
          ...existing,
          dhash: cleanHash,
        });
        updated += 1;
      }
      return updated;
    },
    async setMeta(key, value) {
      metaMap.set(String(key), value);
    },
    async getMeta(key) {
      return metaMap.has(String(key)) ? metaMap.get(String(key)) : null;
    },
    async getAllMeta() {
      return Object.fromEntries(metaMap.entries());
    },
    async getProtectedFolders() {
      return sanitizeProtectedFolderEntries(metaMap.get("protectedFolders"));
    },
    async setProtectedFolders(folders) {
      const clean = sanitizeProtectedFolderEntries(folders);
      metaMap.set("protectedFolders", clean);
      return clean;
    },
    async getDismissedGroups() {
      return sanitizeDismissedGroupEntries(metaMap.get("dismissedGroups"));
    },
    async setDismissedGroups(entries) {
      const clean = sanitizeDismissedGroupEntries(entries);
      metaMap.set("dismissedGroups", clean);
      return clean;
    },
    async saveReceipt(receipt) {
      if (!receipt || !receipt.receiptId) {
        throw new Error("saveReceipt requires a receipt with a valid receiptId");
      }
      receiptsMap.set(receipt.receiptId, receipt);
      return receipt;
    },
    async getReceipts() {
      return Array.from(receiptsMap.values()).sort((a, b) =>
        String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
      );
    },
    async getLatestReceipt() {
      const list = await this.getReceipts();
      return list.length > 0 ? list[0] : null;
    },
    async deleteReceipt(receiptId) {
      receiptsMap.delete(String(receiptId));
    },
    async clearAll() {
      filesMap.clear();
      metaMap.clear();
    },
  };
}
