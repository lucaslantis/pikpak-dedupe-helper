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

export {
  DEFAULT_BATCH_SIZE,
  DEFAULT_REQUEST_DELAY_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  normalizeHash,
  normalizeSize,
  formatBytes,
  stripCopySuffix,
  chooseKeepFile,
  groupExactDuplicates,
  groupSimilarDuplicates,
  createSelectionManager,
  chunkIds,
  computeBackoffMs,
  executeWithRetry,
  runBatchTrash,
  buildScanReport,
};
