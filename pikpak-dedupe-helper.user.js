// ==UserScript==
// @name         PikPak Dedupe Helper
// @namespace    local.pikpak.dedupe.helper
// @version      1.0.0
// @description  Safely scan PikPak Web for duplicate files, preview Exact vs Similar matches, export JSON dry-run reports, and move confirmed duplicates to Trash.
// @match        https://mypikpak.com/*
// @match        https://mypikpak.net/*
// @match        https://pikpak.me/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  const ALLOWED_HOSTS = new Map([
    ["mypikpak.com", "https://api-drive.mypikpak.com"],
    ["www.mypikpak.com", "https://api-drive.mypikpak.com"],
    ["mypikpak.net", "https://api-drive.mypikpak.net"],
    ["www.mypikpak.net", "https://api-drive.mypikpak.net"],
    ["pikpak.me", "https://api-drive.pikpak.me"],
    ["www.pikpak.me", "https://api-drive.pikpak.me"],
  ]);

  const API_BASE = ALLOWED_HOSTS.get(window.location.hostname.toLowerCase());
  if (!API_BASE) return;

  // Avoid duplicate injection
  if (document.getElementById("ppd-launcher-btn")) return;

  // === BEGIN DEDUPE CORE ===
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_REQUEST_DELAY_MS = 350;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30000;

function normalizeHash(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function normalizeSize(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : -1;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : -1;
  }
  return -1;
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const ts = Date.parse(value);
    return Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER;
  }
  return Number.MAX_SAFE_INTEGER;
}

function formatBytes(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = safe;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${unitIndex === 0 ? value : value.toFixed(2)} ${units[unitIndex]}`;
}

function isScannableFile(item) {
  if (!item || typeof item !== "object") return false;
  if (!item.id || typeof item.id !== "string") return false;
  if (item.trashed === true) return false;
  if (item.kind === "drive#folder") return false;
  return true;
}

function splitFileExtension(fileName) {
  const name = typeof fileName === "string" ? fileName.trim() : "";
  const lower = name.toLowerCase();
  const compoundExts = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];
  for (const ext of compoundExts) {
    if (lower.endsWith(ext) && name.length > ext.length) {
      return { base: name.slice(0, -ext.length), ext: name.slice(-ext.length) };
    }
  }
  const dot = name.lastIndexOf(".");
  if (dot > 0 && name.length - dot <= 11) {
    return { base: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { base: name, ext: "" };
}

function stripCopySuffix(fileName) {
  const { base, ext } = splitFileExtension(fileName);
  let cleaned = base.trim();
  let hadCopySuffix = false;

  const patterns = [
    /\s*-\s*copy(?:\s*\(\d+\)|\s+\d+)?$/i,
    /\s+copy(?:\s*\(\d+\)|\s+\d+)?$/i,
    /\s*\(\d+\)$/,
  ];

  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of patterns) {
      if (pattern.test(cleaned)) {
        const next = cleaned.replace(pattern, "").trim();
        if (next.length > 0 && next !== cleaned) {
          cleaned = next;
          hadCopySuffix = true;
          changed = true;
        }
      }
    }
  }

  const displayBase = cleaned;
  const normalizedExt = ext.toLowerCase();
  const normalizedKey = `${displayBase.toLowerCase().replace(/\s+/g, " ")}${normalizedExt}`;
  return {
    normalizedKey,
    displayName: `${displayBase}${ext}`,
    ext: normalizedExt,
    hadCopySuffix,
  };
}

function compareByOldest(a, b) {
  const ta = parseTimestamp(a.created_time || a.modified_time);
  const tb = parseTimestamp(b.created_time || b.modified_time);
  if (ta !== tb) return ta - tb;
  return String(a.id).localeCompare(String(b.id));
}

function compareByNewest(a, b) {
  const ta = parseTimestamp(a.created_time || a.modified_time);
  const tb = parseTimestamp(b.created_time || b.modified_time);
  if (ta !== tb) return tb - ta;
  return String(a.id).localeCompare(String(b.id));
}

function compareByShortestPath(a, b) {
  const pa = typeof a.path === "string" ? a.path : a.name || "";
  const pb = typeof b.path === "string" ? b.path : b.name || "";
  if (pa.length !== pb.length) return pa.length - pb.length;
  return compareByOldest(a, b);
}

function chooseKeepFile(files, strategy = "oldest") {
  if (!Array.isArray(files) || files.length === 0) return null;
  const copy = files.slice();
  if (strategy === "newest") {
    copy.sort(compareByNewest);
  } else if (strategy === "shortest-path") {
    copy.sort(compareByShortestPath);
  } else {
    copy.sort(compareByOldest);
  }
  return copy[0];
}

function groupExactDuplicates(files) {
  const buckets = new Map();
  for (const item of files || []) {
    if (!isScannableFile(item)) continue;
    const hash = normalizeHash(item.hash);
    if (!hash) continue;
    const size = normalizeSize(item.size);
    if (size < 0) continue;

    const key = `${hash}::${size}`;
    if (!buckets.has(key)) {
      buckets.set(key, { key, hash, size, groupType: "exact", files: [] });
    }
    const group = buckets.get(key);
    if (!group.files.some((f) => f.id === item.id)) {
      group.files.push({
        ...item,
        hash,
        size,
      });
    }
  }

  const groups = [];
  for (const group of buckets.values()) {
    if (group.files.length >= 2) {
      group.files.sort(compareByOldest);
      groups.push(group);
    }
  }

  groups.sort((a, b) => {
    const wasteDiff = b.size * (b.files.length - 1) - a.size * (a.files.length - 1);
    if (wasteDiff !== 0) return wasteDiff;
    return a.key.localeCompare(b.key);
  });

  return groups;
}

function groupSimilarDuplicates(files, exactGroups = []) {
  const exactGroupByFileId = new Map();
  for (const eg of exactGroups || []) {
    for (const f of eg.files || []) {
      exactGroupByFileId.set(f.id, eg.key);
    }
  }

  const buckets = new Map();
  for (const item of files || []) {
    if (!isScannableFile(item)) continue;
    if (!item.name || typeof item.name !== "string") continue;

    const meta = stripCopySuffix(item.name);
    if (!meta.normalizedKey) continue;

    if (!buckets.has(meta.normalizedKey)) {
      buckets.set(meta.normalizedKey, {
        key: `similar::${meta.normalizedKey}`,
        normalizedName: meta.normalizedKey,
        displayName: meta.displayName,
        groupType: "similar",
        hasCopySuffix: false,
        files: [],
      });
    }
    const group = buckets.get(meta.normalizedKey);
    if (!group.files.some((f) => f.id === item.id)) {
      if (meta.hadCopySuffix) group.hasCopySuffix = true;
      group.files.push({
        ...item,
        hash: normalizeHash(item.hash),
        size: Math.max(0, normalizeSize(item.size)),
      });
    }
  }

  const groups = [];
  for (const group of buckets.values()) {
    if (group.files.length < 2) continue;
    if (!group.hasCopySuffix) continue;

    const firstExactKey = exactGroupByFileId.get(group.files[0].id);
    const allInSameExactGroup =
      Boolean(firstExactKey) &&
      group.files.every((f) => exactGroupByFileId.get(f.id) === firstExactKey);
    if (allInSameExactGroup) continue;

    group.files.sort(compareByOldest);
    groups.push({
      key: group.key,
      normalizedName: group.normalizedName,
      displayName: group.displayName,
      groupType: "similar",
      files: group.files,
    });
  }

  groups.sort((a, b) => a.normalizedName.localeCompare(b.normalizedName));
  return groups;
}

function createSelectionManager(exactGroups = [], similarGroups = []) {
  const selectedIds = new Set();
  const fileMap = new Map();
  const exactIdSet = new Set();
  const similarIdSet = new Set();

  for (const group of exactGroups) {
    for (const file of group.files) {
      fileMap.set(file.id, file);
      exactIdSet.add(file.id);
    }
  }
  for (const group of similarGroups) {
    for (const file of group.files) {
      if (!fileMap.has(file.id)) fileMap.set(file.id, file);
      similarIdSet.add(file.id);
    }
  }

  const allGroups = [...exactGroups, ...similarGroups];

  function select(id) {
    if (fileMap.has(id)) {
      selectedIds.add(id);
      return true;
    }
    return false;
  }

  function deselect(id) {
    return selectedIds.delete(id);
  }

  function toggle(id, checked) {
    if (typeof checked === "boolean") {
      return checked ? select(id) : deselect(id);
    }
    if (selectedIds.has(id)) {
      selectedIds.delete(id);
      return false;
    }
    return select(id);
  }

  function isSelected(id) {
    return selectedIds.has(id);
  }

  function clear() {
    selectedIds.clear();
  }

  function clearGroup(groupKey) {
    const group = allGroups.find((g) => g.key === groupKey);
    if (!group) return;
    for (const file of group.files) {
      selectedIds.delete(file.id);
    }
  }

  function getSelectedIds() {
    return Array.from(selectedIds);
  }

  function autoSelectExact(strategy = "oldest") {
    for (const group of exactGroups) {
      if (!group.hash || group.files.length < 2) continue;
      for (const file of group.files) {
        selectedIds.delete(file.id);
      }
      const keep = chooseKeepFile(group.files, strategy);
      for (const file of group.files) {
        if (keep && file.id !== keep.id) {
          selectedIds.add(file.id);
        }
      }
    }
    return getSelectedIds();
  }

  function findAllSelectedGroups() {
    const violations = [];
    for (const group of allGroups) {
      if (group.files.length < 2) continue;
      const selectedCount = group.files.reduce(
        (count, file) => count + (selectedIds.has(file.id) ? 1 : 0),
        0
      );
      if (selectedCount >= group.files.length) {
        violations.push({
          key: group.key,
          groupType: group.groupType,
          fileCount: group.files.length,
          selectedCount,
        });
      }
    }
    return violations;
  }

  function canSelectFile(id, { allowDeleteAll = false } = {}) {
    if (!fileMap.has(id)) return false;
    if (allowDeleteAll || selectedIds.has(id)) return true;

    for (const group of allGroups) {
      if (group.files.length < 2) continue;
      if (!group.files.some((f) => f.id === id)) continue;
      const uncheckedOthers = group.files.filter(
        (f) => f.id !== id && !selectedIds.has(f.id)
      );
      if (uncheckedOthers.length === 0) {
        return false;
      }
    }
    return true;
  }

  function buildSafeDeletePlan({ allowDeleteAll = false } = {}) {
    const candidateIds = new Set();
    for (const id of selectedIds) {
      if (fileMap.has(id)) candidateIds.add(id);
    }

    const blockedGroups = [];
    const keptByGuardIds = new Set();

    if (!allowDeleteAll) {
      for (const group of allGroups) {
        if (group.files.length < 2) continue;
        const selectedInGroup = group.files.filter((f) => candidateIds.has(f.id));
        if (selectedInGroup.length >= group.files.length) {
          const keep = chooseKeepFile(group.files, "oldest");
          blockedGroups.push({
            key: group.key,
            groupType: group.groupType,
            keptId: keep ? keep.id : null,
            fileIds: group.files.map((f) => f.id),
          });
          if (keep) {
            candidateIds.delete(keep.id);
            keptByGuardIds.add(keep.id);
          }
        }
      }
    }

    const deleteIds = Array.from(candidateIds);
    let totalBytes = 0;
    for (const id of deleteIds) {
      const file = fileMap.get(id);
      totalBytes += Math.max(0, normalizeSize(file ? file.size : 0));
    }

    return {
      ok: blockedGroups.length === 0,
      deleteIds,
      keptByGuardIds: Array.from(keptByGuardIds),
      blockedGroups,
      totalCount: deleteIds.length,
      totalBytes,
    };
  }

  function getSummary({ allowDeleteAll = false } = {}) {
    const plan = buildSafeDeletePlan({ allowDeleteAll });
    let exactSelectedCount = 0;
    let similarSelectedCount = 0;
    for (const id of selectedIds) {
      if (exactIdSet.has(id)) exactSelectedCount += 1;
      if (similarIdSet.has(id)) similarSelectedCount += 1;
    }
    return {
      selectedCount: selectedIds.size,
      safeDeleteCount: plan.totalCount,
      safeDeleteBytes: plan.totalBytes,
      exactSelectedCount,
      similarSelectedCount,
      blockedGroups: plan.blockedGroups,
    };
  }

  return {
    select,
    deselect,
    toggle,
    isSelected,
    clear,
    clearGroup,
    getSelectedIds,
    autoSelectExact,
    findAllSelectedGroups,
    canSelectFile,
    buildSafeDeletePlan,
    getSummary,
  };
}

function chunkIds(ids, chunkSize = DEFAULT_BATCH_SIZE) {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error("chunkSize must be a positive integer");
  }
  const unique = [];
  const seen = new Set();
  for (const id of ids || []) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks = [];
  for (let i = 0; i < unique.length; i += chunkSize) {
    chunks.push(unique.slice(i, i + chunkSize));
  }
  return chunks;
}

function createAbortError(message = "Operation cancelled") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function readHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

function computeBackoffMs(
  attempt,
  retryAfterHeader = null,
  baseMs = DEFAULT_BASE_BACKOFF_MS,
  maxMs = DEFAULT_MAX_BACKOFF_MS
) {
  if (retryAfterHeader !== null && retryAfterHeader !== undefined && retryAfterHeader !== "") {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1000), maxMs);
    }
  }
  return Math.min(Math.round(baseMs * Math.pow(2, attempt)), maxMs);
}

async function executeWithRetry(fn, options = {}) {
  const {
    maxRetries = DEFAULT_MAX_RETRIES,
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    sleepFn = defaultSleep,
    signal = null,
    onRetry = null,
  } = options;

  let attempt = 0;
  while (true) {
    if (signal && signal.aborted) throw createAbortError();

    let result;
    try {
      result = await fn(attempt);
    } catch (err) {
      const status = err && typeof err.status === "number" ? err.status : 0;
      if (status === 429 && attempt < maxRetries) {
        const retryAfter = err.retryAfter ?? readHeaderValue(err.headers, "Retry-After");
        const delayMs = computeBackoffMs(attempt, retryAfter, baseBackoffMs, maxBackoffMs);
        if (typeof onRetry === "function") {
          onRetry({ attempt: attempt + 1, maxRetries, delayMs, status });
        }
        await sleepFn(delayMs, signal);
        attempt += 1;
        continue;
      }
      throw err;
    }

    if (result && typeof result.status === "number" && result.status === 429) {
      if (attempt >= maxRetries) {
        const err = new Error(`HTTP 429 rate limit exceeded after ${maxRetries} retries`);
        err.status = 429;
        throw err;
      }
      const retryAfter = readHeaderValue(result.headers, "Retry-After");
      const delayMs = computeBackoffMs(attempt, retryAfter, baseBackoffMs, maxBackoffMs);
      if (typeof onRetry === "function") {
        onRetry({ attempt: attempt + 1, maxRetries, delayMs, status: 429 });
      }
      await sleepFn(delayMs, signal);
      attempt += 1;
      continue;
    }

    return result;
  }
}

async function runBatchTrash(ids, trashChunkFn, options = {}) {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    delayMs = DEFAULT_REQUEST_DELAY_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    sleepFn = defaultSleep,
    signal = null,
    isPaused = () => false,
    onProgress = null,
    onRetry = null,
  } = options;

  const chunks = chunkIds(ids, batchSize);
  const totalRequested = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const trashedIds = [];
  const failedChunks = [];
  let cancelled = false;

  for (let i = 0; i < chunks.length; i += 1) {
    while (isPaused()) {
      if (signal && signal.aborted) {
        cancelled = true;
        break;
      }
      await sleepFn(150, signal).catch(() => {
        cancelled = true;
      });
      if (cancelled) break;
    }
    if (cancelled || (signal && signal.aborted)) {
      cancelled = true;
      break;
    }

    const chunk = chunks[i];
    try {
      const response = await executeWithRetry(() => trashChunkFn(chunk, i), {
        maxRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        signal,
        onRetry,
      });

      if (response && response.ok === false) {
        const err = new Error(`batchTrash failed with HTTP ${response.status}`);
        err.status = response.status;
        throw err;
      }

      trashedIds.push(...chunk);
      if (typeof onProgress === "function") {
        onProgress({
          done: trashedIds.length,
          total: totalRequested,
          chunkIndex: i + 1,
          totalChunks: chunks.length,
          chunkIds: chunk.slice(),
        });
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        cancelled = true;
        break;
      }
      failedChunks.push({
        chunkIndex: i,
        ids: chunk.slice(),
        error: err && err.message ? err.message : String(err),
        status: err && typeof err.status === "number" ? err.status : 0,
      });
    }

    if (i < chunks.length - 1 && delayMs > 0) {
      try {
        await sleepFn(delayMs, signal);
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          break;
        }
      }
    }
  }

  return {
    trashedIds,
    failedChunks,
    cancelled,
    totalRequested,
    totalChunks: chunks.length,
  };
}

function buildScanReport({
  scannedAt = new Date().toISOString(),
  totalFiles = 0,
  exactGroups = [],
  similarGroups = [],
  selectionManager = null,
  keepStrategy = "oldest",
}) {
  const formatGroup = (group, includeExactMeta) => {
    const deleteIds = [];
    const uncheckedFiles = [];
    for (const file of group.files) {
      if (selectionManager && selectionManager.isSelected(file.id)) {
        deleteIds.push(file.id);
      } else {
        uncheckedFiles.push(file);
      }
    }
    const keepFile =
      uncheckedFiles.length > 0
        ? chooseKeepFile(uncheckedFiles, keepStrategy)
        : chooseKeepFile(group.files, keepStrategy);

    if (includeExactMeta) {
      return {
        hash: group.hash,
        size: group.size,
        keepId: keepFile ? keepFile.id : null,
        deleteIds,
      };
    }
    return {
      normalizedName: group.normalizedName,
      keepId: keepFile ? keepFile.id : null,
      deleteIds,
    };
  };

  return {
    scannedAt,
    totalFiles,
    exactGroups: exactGroups.map((g) => formatGroup(g, true)),
    similarGroups: similarGroups.map((g) => formatGroup(g, false)),
  };
}
// === END DEDUPE CORE ===

  // ---- Runtime PikPak auth & API helpers ----
  function readPikPakAuthHeaders() {
    let authorization = "";
    let deviceId = "";
    let captchaToken = "";

    const stores = [window.localStorage, window.sessionStorage];
    for (const store of stores) {
      if (!store) continue;
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (!key) continue;
        const lower = key.toLowerCase();
        const raw = store.getItem(key);
        if (!raw) continue;

        if (!authorization && lower.startsWith("credentials")) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.access_token) {
              const type = parsed.token_type || "Bearer";
              authorization = `${type} ${parsed.access_token}`;
            }
          } catch {
            // ignore non-JSON entries
          }
        }

        if (!deviceId && (lower === "deviceid" || lower === "x-device-id" || lower.startsWith("deviceid"))) {
          try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === "string") {
              deviceId = parsed;
            } else if (parsed && typeof parsed.device_id === "string") {
              deviceId = parsed.device_id;
            }
          } catch {
            deviceId = raw.trim();
          }
        }

        if (!captchaToken && lower.startsWith("captcha")) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.captcha_token === "string") {
              captchaToken = parsed.captcha_token;
            } else if (parsed && typeof parsed.token === "string") {
              captchaToken = parsed.token;
            }
          } catch {
            // ignore non-JSON entries
          }
        }
      }
    }

    if (!authorization) {
      throw new Error(
        "Could not find PikPak access token in browser storage (expected a 'credentials*' key). Make sure you are signed in, or inspect localStorage in DevTools (see README)."
      );
    }

    const headers = {
      Authorization: authorization,
      "Content-Type": "application/json",
    };
    if (deviceId) headers["x-device-id"] = deviceId;
    if (captchaToken) headers["x-captcha-token"] = captchaToken;
    return headers;
  }

  async function fetchFolderPage({ parentId, pageToken, signal, onRetry }) {
    const headers = readPikPakAuthHeaders();
    const params = new URLSearchParams({
      parent_id: parentId || "",
      limit: "100",
      thumbnail_size: "SIZE_SMALL",
      filters: JSON.stringify({ trashed: { eq: false } }),
    });
    if (pageToken) params.set("page_token", pageToken);

    const url = `${API_BASE}/drive/v1/files?${params.toString()}`;
    const response = await executeWithRetry(
      () => fetch(url, { method: "GET", headers, signal }),
      {
        maxRetries: DEFAULT_MAX_RETRIES,
        baseBackoffMs: DEFAULT_BASE_BACKOFF_MS,
        signal,
        onRetry,
      }
    );

    if (!response.ok) {
      throw new Error(`PikPak list API returned HTTP ${response.status} for parent_id="${parentId || "root"}"`);
    }
    return response.json();
  }

  async function trashChunkRequest(ids, signal) {
    const headers = readPikPakAuthHeaders();
    const url = `${API_BASE}/drive/v1/files:batchTrash`;
    return fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids }),
      signal,
    });
  }

  // ---- Application State ----
  const state = {
    open: false,
    activeTab: "exact",
    delayMs: DEFAULT_REQUEST_DELAY_MS,
    keepStrategy: "oldest",
    allowDeleteAll: false,
    busyMode: null, // null | "scan" | "trash"
    paused: false,
    abortController: null,
    scannedAt: null,
    allFiles: [],
    exactGroups: [],
    similarGroups: [],
    selection: createSelectionManager([], []),
    statusMessage: "Idle. Click Scan Drive to inspect files (read-only).",
    noticeMessage: "",
    progressText: "",
    progressPercent: 0,
    confirmOpen: false,
  };

  // ---- Styles ----
  const styleEl = document.createElement("style");
  styleEl.textContent = `
    #ppd-launcher-btn {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 2147483640;
      background: #1d4ed8;
      color: #ffffff;
      border: 1px solid #3b82f6;
      border-radius: 999px;
      padding: 10px 16px;
      font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }
    #ppd-launcher-btn:hover { background: #2563eb; }
    #ppd-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483645;
      background: rgba(9, 13, 22, 0.72);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #e5e7eb;
    }
    #ppd-overlay.ppd-open { display: flex; }
    .ppd-panel {
      width: min(1020px, 96vw);
      height: min(86vh, 820px);
      background: #111827;
      border: 1px solid #374151;
      border-radius: 12px;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
      position: relative;
    }
    .ppd-header, .ppd-controls, .ppd-tabs, .ppd-toolbar, .ppd-footer {
      padding: 10px 14px;
      border-bottom: 1px solid #1f2937;
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ppd-footer { border-bottom: none; border-top: 1px solid #1f2937; justify-content: space-between; background: #0f172a; }
    .ppd-title { font-size: 15px; font-weight: 700; color: #f9fafb; margin-right: auto; }
    .ppd-meta { font-size: 11px; color: #9ca3af; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .ppd-btn {
      background: #1f2937;
      color: #f3f4f6;
      border: 1px solid #374151;
      border-radius: 6px;
      padding: 6px 11px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .ppd-btn:hover:not(:disabled) { background: #374151; }
    .ppd-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .ppd-btn-primary { background: #1d4ed8; border-color: #2563eb; }
    .ppd-btn-primary:hover:not(:disabled) { background: #2563eb; }
    .ppd-btn-danger { background: #b91c1c; border-color: #dc2626; }
    .ppd-btn-danger:hover:not(:disabled) { background: #dc2626; }
    .ppd-input, .ppd-select {
      background: #0f172a;
      color: #f3f4f6;
      border: 1px solid #374151;
      border-radius: 6px;
      padding: 5px 8px;
      font-size: 12px;
    }
    .ppd-input-sm { width: 76px; }
    .ppd-progress-wrap {
      padding: 8px 14px;
      background: #0b1120;
      border-bottom: 1px solid #1f2937;
    }
    .ppd-progress-track {
      height: 6px;
      background: #1f2937;
      border-radius: 999px;
      overflow: hidden;
      margin-top: 5px;
    }
    .ppd-progress-bar {
      height: 100%;
      width: 0%;
      background: #3b82f6;
      transition: width 0.15s ease;
    }
    .ppd-notice {
      padding: 6px 14px;
      background: #422006;
      color: #fde68a;
      border-bottom: 1px solid #854d0e;
      font-size: 12px;
      display: none;
    }
    .ppd-notice.ppd-show { display: block; }
    .ppd-tab {
      background: transparent;
      color: #9ca3af;
      border: none;
      border-bottom: 2px solid transparent;
      padding: 6px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .ppd-tab.ppd-active { color: #60a5fa; border-bottom-color: #3b82f6; }
    .ppd-banner {
      font-size: 12px;
      color: #fbbf24;
      background: rgba(120, 53, 15, 0.35);
      border: 1px solid #92400e;
      border-radius: 6px;
      padding: 4px 8px;
    }
    .ppd-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ppd-empty { color: #9ca3af; text-align: center; padding: 36px 16px; }
    .ppd-group {
      border: 1px solid #273244;
      border-radius: 8px;
      background: #0f172a;
      overflow: hidden;
    }
    .ppd-group-head {
      padding: 8px 10px;
      background: #172033;
      border-bottom: 1px solid #273244;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 12px;
    }
    .ppd-group-title { font-weight: 600; color: #e2e8f0; word-break: break-all; }
    .ppd-group-sub { color: #94a3b8; font-size: 11px; white-space: nowrap; }
    .ppd-row {
      display: grid;
      grid-template-columns: 24px 1fr 90px 135px;
      gap: 8px;
      align-items: center;
      padding: 7px 10px;
      border-top: 1px solid #1e293b;
      font-size: 12px;
    }
    .ppd-row:first-of-type { border-top: none; }
    .ppd-row.ppd-selected { background: rgba(185, 28, 28, 0.16); }
    .ppd-file-name { font-weight: 600; color: #f3f4f6; word-break: break-all; }
    .ppd-file-path { color: #94a3b8; font-size: 11px; word-break: break-all; }
    .ppd-file-meta { color: #cbd5e1; font-size: 11px; text-align: right; white-space: nowrap; }
    .ppd-badge {
      display: inline-block;
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      margin-left: 6px;
      background: #1e293b;
      color: #93c5fd;
    }
    .ppd-badge-warn { background: #451a03; color: #fdba74; }
    .ppd-warn-label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: #fca5a5; cursor: pointer; }
    .ppd-confirm-backdrop {
      position: absolute;
      inset: 0;
      background: rgba(2, 6, 23, 0.8);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 5;
    }
    .ppd-confirm-backdrop.ppd-open { display: flex; }
    .ppd-confirm-box {
      width: min(460px, 92%);
      background: #111827;
      border: 1px solid #4b5563;
      border-radius: 10px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ppd-confirm-title { font-size: 15px; font-weight: 700; color: #f9fafb; }
    .ppd-confirm-stats {
      background: #0f172a;
      border: 1px solid #273244;
      border-radius: 8px;
      padding: 10px;
      font-size: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ppd-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
  `;
  document.head.appendChild(styleEl);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "onClick") node.addEventListener("click", v);
      else if (k === "onChange") node.addEventListener("change", v);
      else if (k === "disabled" || k === "checked") node[k] = Boolean(v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  function formatDateShort(value) {
    if (!value) return "—";
    const ts = Date.parse(value);
    if (!Number.isFinite(ts)) return String(value).slice(0, 16);
    return new Date(ts).toISOString().replace("T", " ").slice(0, 16);
  }

  function triggerJsonDownload(reportObj) {
    const json = JSON.stringify(reportObj, null, 2);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pikpak-dedupe-report-${dateStamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- Build Static Shell ----
  const launcherBtn = el("button", {
    id: "ppd-launcher-btn",
    text: "PikPak Dedupe",
    onClick: () => {
      state.open = !state.open;
      overlay.classList.toggle("ppd-open", state.open);
      render();
    },
  });

  const overlay = el("div", { id: "ppd-overlay" });
  const panel = el("div", { className: "ppd-panel" });

  const statusTextEl = el("div", { text: state.statusMessage });
  const progressBarEl = el("div", { className: "ppd-progress-bar" });
  const progressTextEl = el("div", { className: "ppd-meta", text: "" });
  const noticeEl = el("div", { className: "ppd-notice" });

  const delayInput = el("input", {
    className: "ppd-input ppd-input-sm",
    type: "number",
    min: "0",
    max: "5000",
    step: "50",
    value: String(state.delayMs),
    onChange: (e) => {
      const val = Number(e.target.value);
      state.delayMs = Number.isFinite(val) && val >= 0 ? Math.min(5000, Math.round(val)) : DEFAULT_REQUEST_DELAY_MS;
      e.target.value = String(state.delayMs);
    },
  });

  const scanBtn = el("button", { className: "ppd-btn ppd-btn-primary", text: "Scan Drive", onClick: startScan });
  const pauseBtn = el("button", {
    className: "ppd-btn",
    text: "Pause",
    onClick: () => {
      state.paused = !state.paused;
      renderControls();
    },
  });
  const cancelBtn = el("button", {
    className: "ppd-btn ppd-btn-danger",
    text: "Cancel",
    onClick: () => {
      if (state.abortController) state.abortController.abort();
      state.paused = false;
      state.statusMessage = "Cancelling...";
      renderControls();
    },
  });

  const exactTabBtn = el("button", {
    className: "ppd-tab ppd-active",
    text: "Exact Matches (0)",
    onClick: () => {
      state.activeTab = "exact";
      render();
    },
  });
  const similarTabBtn = el("button", {
    className: "ppd-tab",
    text: "Similar Names (0)",
    onClick: () => {
      state.activeTab = "similar";
      render();
    },
  });

  const toolbarEl = el("div", { className: "ppd-toolbar" });
  const bodyEl = el("div", { className: "ppd-body" });

  const summaryEl = el("div", { className: "ppd-meta", text: "Selected: 0 files (0 B)" });
  const allowAllCheckbox = el("input", {
    type: "checkbox",
    onChange: (e) => {
      state.allowDeleteAll = Boolean(e.target.checked);
      if (state.allowDeleteAll) {
        state.noticeMessage = "Warning: 'Allow delete all' is enabled. Last-copy protection is overridden.";
      } else {
        state.noticeMessage = "";
      }
      render();
    },
  });
  const exportBtn = el("button", {
    className: "ppd-btn",
    text: "Export JSON Report",
    onClick: () => {
      const report = buildScanReport({
        scannedAt: state.scannedAt || new Date().toISOString(),
        totalFiles: state.allFiles.length,
        exactGroups: state.exactGroups,
        similarGroups: state.similarGroups,
        selectionManager: state.selection,
        keepStrategy: state.keepStrategy,
      });
      triggerJsonDownload(report);
      state.noticeMessage = "Downloaded dry-run JSON scan report.";
      renderNotice();
    },
  });
  const trashBtn = el("button", {
    className: "ppd-btn ppd-btn-danger",
    text: "Move Selected to Trash",
    onClick: () => {
      state.confirmOpen = true;
      renderConfirm();
    },
  });

  const confirmBackdrop = el("div", { className: "ppd-confirm-backdrop" });
  const confirmBox = el("div", { className: "ppd-confirm-box" });
  confirmBackdrop.appendChild(confirmBox);

  const headerEl = el("div", { className: "ppd-header" }, [
    el("div", { className: "ppd-title", text: "PikPak Dedupe Helper" }),
    el("div", { className: "ppd-meta", text: `API: ${API_BASE}` }),
    el("button", {
      className: "ppd-btn",
      text: "Close",
      onClick: () => {
        state.open = false;
        overlay.classList.remove("ppd-open");
      },
    }),
  ]);

  const controlsEl = el("div", { className: "ppd-controls" }, [
    scanBtn,
    pauseBtn,
    cancelBtn,
    el("label", { className: "ppd-meta", text: "Delay (ms):" }),
    delayInput,
  ]);

  const progressWrap = el("div", { className: "ppd-progress-wrap" }, [
    statusTextEl,
    progressTextEl,
    el("div", { className: "ppd-progress-track" }, [progressBarEl]),
  ]);

  const tabsEl = el("div", { className: "ppd-tabs" }, [exactTabBtn, similarTabBtn]);

  const footerEl = el("div", { className: "ppd-footer" }, [
    el("div", { style: "display:flex;align-items:center;gap:12px;flex-wrap:wrap;" }, [
      summaryEl,
      el("label", { className: "ppd-warn-label" }, [
        allowAllCheckbox,
        el("span", { text: "Allow delete all" }),
      ]),
    ]),
    el("div", { style: "display:flex;align-items:center;gap:8px;" }, [exportBtn, trashBtn]),
  ]);

  panel.append(headerEl, controlsEl, progressWrap, noticeEl, tabsEl, toolbarEl, bodyEl, footerEl, confirmBackdrop);
  overlay.appendChild(panel);
  document.body.append(launcherBtn, overlay);

  // ---- Actions ----
  async function waitIfPaused(signal) {
    while (state.paused) {
      if (signal.aborted) throw createAbortError();
      await defaultSleep(150, signal);
    }
  }

  async function startScan() {
    if (state.busyMode) return;
    state.busyMode = "scan";
    state.paused = false;
    state.abortController = new AbortController();
    state.noticeMessage = "";
    state.progressPercent = 0;
    state.statusMessage = "Starting read-only scan...";
    render();

    const signal = state.abortController.signal;
    const files = [];
    const queue = [{ id: "", path: "" }];
    let foldersDone = 0;
    let totalFoldersSeen = 1;
    let emptyHashCount = 0;
    let cancelled = false;

    try {
      while (queue.length > 0) {
        await waitIfPaused(signal);
        const current = queue.shift();
        let pageToken = "";

        do {
          await waitIfPaused(signal);
          const data = await fetchFolderPage({
            parentId: current.id,
            pageToken,
            signal,
            onRetry: ({ attempt, maxRetries, delayMs }) => {
              state.statusMessage = `HTTP 429 rate limit — retrying (${attempt}/${maxRetries}) in ${Math.round(delayMs / 1000)}s...`;
              renderProgress();
            },
          });

          const items = Array.isArray(data.files) ? data.files : [];
          for (const item of items) {
            if (!item || item.trashed === true) continue;
            const itemPath = current.path ? `${current.path}/${item.name}` : `/${item.name}`;
            if (item.kind === "drive#folder") {
              queue.push({ id: item.id, path: itemPath });
              totalFoldersSeen += 1;
            } else {
              if (!normalizeHash(item.hash)) emptyHashCount += 1;
              files.push({
                id: item.id,
                name: item.name || "",
                path: itemPath,
                parent_id: item.parent_id || current.id || "",
                hash: item.hash || "",
                size: item.size,
                kind: item.kind || "drive#file",
                created_time: item.created_time || "",
                modified_time: item.modified_time || "",
                trashed: Boolean(item.trashed),
              });
            }
          }

          pageToken = data.next_page_token || "";
          state.statusMessage = `Scanning... ${files.length} files, ${foldersDone}/${totalFoldersSeen} folders`;
          state.progressPercent = Math.min(95, Math.round((foldersDone / Math.max(1, totalFoldersSeen)) * 100));
          renderProgress();

          if (pageToken && state.delayMs > 0) {
            await defaultSleep(state.delayMs, signal);
          }
        } while (pageToken);

        foldersDone += 1;
        state.progressPercent = Math.min(99, Math.round((foldersDone / Math.max(1, totalFoldersSeen)) * 100));
        renderProgress();

        if (queue.length > 0 && state.delayMs > 0) {
          await defaultSleep(state.delayMs, signal);
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        cancelled = true;
      } else {
        state.noticeMessage = `Scan error: ${err && err.message ? err.message : String(err)}`;
      }
    } finally {
      state.allFiles = files;
      state.scannedAt = new Date().toISOString();
      state.exactGroups = groupExactDuplicates(files);
      state.similarGroups = groupSimilarDuplicates(files, state.exactGroups);
      state.selection = createSelectionManager(state.exactGroups, state.similarGroups);
      state.busyMode = null;
      state.paused = false;
      state.abortController = null;
      state.progressPercent = cancelled ? state.progressPercent : 100;
      state.statusMessage = cancelled
        ? `Scan cancelled (${files.length} files scanned so far).`
        : `Scan complete: ${files.length} files across ${foldersDone} folders (${emptyHashCount} without hash, ignored for Exact Matches).`;
      render();
    }
  }

  function removeTrashedFromState(trashedIdSet) {
    state.allFiles = state.allFiles.filter((f) => !trashedIdSet.has(f.id));
    state.exactGroups = groupExactDuplicates(state.allFiles);
    state.similarGroups = groupSimilarDuplicates(state.allFiles, state.exactGroups);
    state.selection = createSelectionManager(state.exactGroups, state.similarGroups);
  }

  async function executeConfirmedTrash() {
    state.confirmOpen = false;
    renderConfirm();

    const plan = state.selection.buildSafeDeletePlan({ allowDeleteAll: state.allowDeleteAll });
    if (plan.deleteIds.length === 0) {
      state.noticeMessage = "No eligible files to move to Trash.";
      renderNotice();
      return;
    }

    state.busyMode = "trash";
    state.paused = false;
    state.abortController = new AbortController();
    state.progressPercent = 0;
    state.statusMessage = `Moving ${plan.totalCount} files to PikPak Trash in chunks of ${DEFAULT_BATCH_SIZE}...`;
    render();

    const signal = state.abortController.signal;
    const result = await runBatchTrash(
      plan.deleteIds,
      (chunk) => trashChunkRequest(chunk, signal),
      {
        batchSize: DEFAULT_BATCH_SIZE,
        delayMs: state.delayMs,
        maxRetries: DEFAULT_MAX_RETRIES,
        baseBackoffMs: DEFAULT_BASE_BACKOFF_MS,
        signal,
        isPaused: () => state.paused,
        onRetry: ({ attempt, maxRetries, delayMs }) => {
          state.statusMessage = `HTTP 429 during batchTrash — retrying (${attempt}/${maxRetries}) in ${Math.round(delayMs / 1000)}s...`;
          renderProgress();
        },
        onProgress: ({ done, total, chunkIndex, totalChunks }) => {
          state.progressPercent = Math.round((done / Math.max(1, total)) * 100);
          state.statusMessage = `Trashed ${done}/${total} files (chunk ${chunkIndex}/${totalChunks})...`;
          renderProgress();
        },
      }
    );

    const trashedSet = new Set(result.trashedIds);
    if (trashedSet.size > 0) {
      removeTrashedFromState(trashedSet);
    }

    state.busyMode = null;
    state.paused = false;
    state.abortController = null;

    if (result.cancelled) {
      state.statusMessage = `Trash cancelled. Moved ${result.trashedIds.length}/${result.totalRequested} files before stopping.`;
    } else if (result.failedChunks.length > 0) {
      state.statusMessage = `Moved ${result.trashedIds.length}/${result.totalRequested} files. ${result.failedChunks.length} chunk(s) failed.`;
      state.noticeMessage = `Failed chunk error: ${result.failedChunks[0].error}`;
    } else {
      state.progressPercent = 100;
      state.statusMessage = `Done. Moved ${result.trashedIds.length} duplicate file(s) to PikPak Trash.`;
    }
    render();
  }

  // ---- Rendering ----
  function renderControls() {
    const busy = Boolean(state.busyMode);
    scanBtn.disabled = busy;
    delayInput.disabled = busy;
    pauseBtn.disabled = !busy;
    pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    cancelBtn.disabled = !busy;
  }

  function renderProgress() {
    statusTextEl.textContent = state.statusMessage;
    progressBarEl.style.width = `${state.progressPercent}%`;
    progressTextEl.textContent = state.allFiles.length > 0
      ? `Files: ${state.allFiles.length} | Exact groups: ${state.exactGroups.length} | Similar groups: ${state.similarGroups.length}`
      : "";
  }

  function renderNotice() {
    noticeEl.textContent = state.noticeMessage;
    noticeEl.classList.toggle("ppd-show", Boolean(state.noticeMessage));
  }

  function renderToolbar() {
    toolbarEl.textContent = "";
    if (state.activeTab === "exact") {
      const strategySelect = el("select", {
        className: "ppd-select",
        onChange: (e) => {
          state.keepStrategy = e.target.value;
        },
      }, [
        el("option", { value: "oldest", text: "Keep oldest" }),
        el("option", { value: "newest", text: "Keep newest" }),
        el("option", { value: "shortest-path", text: "Keep shortest path" }),
      ]);
      strategySelect.value = state.keepStrategy;

      const autoBtn = el("button", {
        className: "ppd-btn ppd-btn-primary",
        text: "Auto-select Exact Duplicates",
        disabled: Boolean(state.busyMode) || state.exactGroups.length === 0,
        onClick: () => {
          state.selection.autoSelectExact(state.keepStrategy);
          state.noticeMessage = `Auto-selected Exact Matches using "${state.keepStrategy}" (1 copy kept unchecked per group).`;
          render();
        },
      });

      const clearBtn = el("button", {
        className: "ppd-btn",
        text: "Clear Selection",
        disabled: Boolean(state.busyMode),
        onClick: () => {
          state.selection.clear();
          state.noticeMessage = "";
          render();
        },
      });

      toolbarEl.append(strategySelect, autoBtn, clearBtn);
    } else {
      toolbarEl.append(
        el("div", {
          className: "ppd-banner",
          text: "Safety rule: Fuzzy/similar matches are NEVER auto-selected. Manually check only files you verify are unwanted.",
        }),
        el("button", {
          className: "ppd-btn",
          text: "Clear Selection",
          disabled: Boolean(state.busyMode),
          onClick: () => {
            state.selection.clear();
            state.noticeMessage = "";
            render();
          },
        })
      );
    }
  }

  function renderBody() {
    bodyEl.textContent = "";
    const groups = state.activeTab === "exact" ? state.exactGroups : state.similarGroups;

    if (groups.length === 0) {
      const msg = state.allFiles.length === 0
        ? "No scan results yet. Click Scan Drive to inspect your PikPak files."
        : state.activeTab === "exact"
          ? "No exact hash+size duplicate groups found."
          : "No similar-name (1)/(2) duplicate groups found.";
      bodyEl.appendChild(el("div", { className: "ppd-empty", text: msg }));
      return;
    }

    for (const group of groups) {
      const isExact = group.groupType === "exact";
      const wasteBytes = isExact ? group.size * (group.files.length - 1) : 0;
      const headTitle = isExact
        ? `Hash: ${group.hash.slice(0, 16)}... (${formatBytes(group.size)})`
        : `${group.displayName}`;
      const headSub = isExact
        ? `${group.files.length} copies · reclaimable ${formatBytes(wasteBytes)}`
        : `${group.files.length} similar items · verify manually`;

      const groupEl = el("div", { className: "ppd-group" }, [
        el("div", { className: "ppd-group-head" }, [
          el("div", { className: "ppd-group-title", title: isExact ? group.hash : group.normalizedName, text: headTitle }),
          el("div", { className: "ppd-group-sub", text: headSub }),
        ]),
      ]);

      for (const file of group.files) {
        const checked = state.selection.isSelected(file.id);
        const checkbox = el("input", {
          type: "checkbox",
          checked,
          disabled: Boolean(state.busyMode),
          onChange: (e) => {
            const wantsChecked = Boolean(e.target.checked);
            if (wantsChecked && !state.selection.canSelectFile(file.id, { allowDeleteAll: state.allowDeleteAll })) {
              e.target.checked = false;
              state.noticeMessage = "Last-copy guardrail: At least 1 copy must remain unchecked in each group (enable 'Allow delete all' to override).";
              renderNotice();
              return;
            }
            state.selection.toggle(file.id, wantsChecked);
            state.noticeMessage = "";
            renderBody();
            renderFooter();
            renderNotice();
          },
        });

        const nameWrap = el("div", {}, [
          el("div", { className: "ppd-file-name" }, [
            el("span", { text: file.name || file.id }),
            !isExact && !file.hash
              ? el("span", { className: "ppd-badge ppd-badge-warn", text: "no hash" })
              : null,
            checked ? el("span", { className: "ppd-badge ppd-badge-warn", text: "TRASH" }) : null,
          ]),
          el("div", { className: "ppd-file-path", text: `${file.path || "/"} · id:${file.id}` }),
        ]);

        groupEl.appendChild(
          el("div", { className: `ppd-row${checked ? " ppd-selected" : ""}` }, [
            checkbox,
            nameWrap,
            el("div", { className: "ppd-file-meta", text: formatBytes(file.size) }),
            el("div", { className: "ppd-file-meta", text: formatDateShort(file.created_time) }),
          ])
        );
      }

      bodyEl.appendChild(groupEl);
    }
  }

  function renderFooter() {
    const summary = state.selection.getSummary({ allowDeleteAll: state.allowDeleteAll });
    const gb = (summary.safeDeleteBytes / (1024 ** 3)).toFixed(3);
    summaryEl.textContent = `Selected: ${summary.safeDeleteCount} file(s) · ${formatBytes(summary.safeDeleteBytes)} (${gb} GB)`;
    allowAllCheckbox.checked = state.allowDeleteAll;
    allowAllCheckbox.disabled = Boolean(state.busyMode);
    exportBtn.disabled = Boolean(state.busyMode) || state.allFiles.length === 0;
    trashBtn.disabled = Boolean(state.busyMode) || summary.safeDeleteCount === 0;
  }

  function renderConfirm() {
    confirmBackdrop.classList.toggle("ppd-open", state.confirmOpen);
    if (!state.confirmOpen) return;

    const summary = state.selection.getSummary({ allowDeleteAll: state.allowDeleteAll });
    const plan = state.selection.buildSafeDeletePlan({ allowDeleteAll: state.allowDeleteAll });
    const gb = (plan.totalBytes / (1024 ** 3)).toFixed(3);

    confirmBox.textContent = "";
    confirmBox.append(
      el("div", { className: "ppd-confirm-title", text: "Confirm Move to PikPak Trash" }),
      el("div", {
        text: `Files are moved to PikPak Trash (not permanently deleted) via batchTrash in chunks of ${DEFAULT_BATCH_SIZE} with HTTP 429 retry backoff.`,
      }),
      el("div", { className: "ppd-confirm-stats" }, [
        el("div", { text: `Files to Trash: ${plan.totalCount}` }),
        el("div", { text: `Total size: ${formatBytes(plan.totalBytes)} (${gb} GB)` }),
        el("div", { text: `Exact selected: ${summary.exactSelectedCount} | Similar selected: ${summary.similarSelectedCount}` }),
        plan.blockedGroups.length > 0
          ? el("div", {
              style: "color:#fde68a;",
              text: `Last-copy guard kept 1 file out of Trash in ${plan.blockedGroups.length} group(s).`,
            })
          : null,
        state.allowDeleteAll
          ? el("div", {
              style: "color:#fca5a5;font-weight:700;",
              text: "Warning: 'Allow delete all' is ON — entire groups may be moved to Trash.",
            })
          : null,
      ]),
      el("div", { className: "ppd-confirm-actions" }, [
        el("button", {
          className: "ppd-btn",
          text: "Cancel",
          onClick: () => {
            state.confirmOpen = false;
            renderConfirm();
          },
        }),
        el("button", {
          className: "ppd-btn ppd-btn-danger",
          text: `Move ${plan.totalCount} File(s) to Trash`,
          onClick: executeConfirmedTrash,
        }),
      ])
    );
  }

  function render() {
    exactTabBtn.textContent = `Exact Matches (${state.exactGroups.length})`;
    exactTabBtn.classList.toggle("ppd-active", state.activeTab === "exact");
    similarTabBtn.textContent = `Similar Names (${state.similarGroups.length})`;
    similarTabBtn.classList.toggle("ppd-active", state.activeTab === "similar");
    renderControls();
    renderProgress();
    renderNotice();
    renderToolbar();
    renderBody();
    renderFooter();
    renderConfirm();
  }
})();
