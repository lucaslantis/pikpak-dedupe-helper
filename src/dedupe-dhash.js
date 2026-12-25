export const DHASH_PRESET_THRESHOLDS = {
  strict: 4,
  balanced: 7,
  loose: 10,
};

export const DHASH_MAX_THRESHOLD = 16;
export const DHASH_DEFAULT_CONCURRENCY = 3;
export const DHASH_MAX_CONCURRENCY = 3;
export const DHASH_DEFAULT_TIMEOUT_MS = 15000;

export const DHASH_VIDEO_EXTENSIONS = new Set([
  "mp4",
  "mkv",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "m4v",
  "mpg",
  "mpeg",
  "ts",
  "m2ts",
  "3gp",
  "rmvb",
  "rm",
  "vob",
  "ogv",
]);

const DHASH_HEX_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
const DHASH_HEX_REGEX = /^[0-9a-f]{16}$/;

function dhashPopcount32(v) {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function normalizeDHashHex(hex) {
  if (typeof hex !== "string") return null;
  const clean = hex.trim().toLowerCase();
  return DHASH_HEX_REGEX.test(clean) ? clean : null;
}

export function isDegenerateDHash(hex) {
  const clean = normalizeDHashHex(hex);
  if (!clean) return true;
  return clean === "0000000000000000" || clean === "ffffffffffffffff";
}

export function isValidHttpsThumbUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isVideoFileRecord(file) {
  if (!file || typeof file !== "object") return false;
  if (typeof file.mime_type === "string" && file.mime_type.trim().toLowerCase().startsWith("video/")) {
    return true;
  }
  let ext = typeof file.file_extension === "string" ? file.file_extension.trim().toLowerCase() : "";
  if (!ext && typeof file.name === "string") {
    const dot = file.name.lastIndexOf(".");
    if (dot > 0 && dot < file.name.length - 1) {
      ext = file.name.slice(dot + 1).toLowerCase();
    }
  }
  ext = ext.replace(/^\./, "");
  return Boolean(ext && DHASH_VIDEO_EXTENSIONS.has(ext));
}

export function rgbaToGrayscale9x8(rgbaData) {
  if (!rgbaData || rgbaData.length < 9 * 8 * 4) {
    throw new Error("rgbaToGrayscale9x8 requires at least 288 RGBA bytes (9x8x4)");
  }
  const gray = new Float32Array(72);
  for (let i = 0; i < 72; i += 1) {
    const off = i * 4;
    gray[i] = 0.299 * rgbaData[off] + 0.587 * rgbaData[off + 1] + 0.114 * rgbaData[off + 2];
  }
  return gray;
}

/**
 * Computes a 64-bit difference hash (dHash) from 72 grayscale pixel values (9 cols x 8 rows).
 * Each row performs 8 horizontal comparisons `px[x] > px[x+1]` -> 1 byte (2 hex chars).
 * Returns a 16-character lowercase hex string.
 */
export function computeDHashFromGrayscale9x8(pixels72) {
  if (!pixels72 || typeof pixels72.length !== "number" || pixels72.length !== 72) {
    throw new Error("computeDHashFromGrayscale9x8 requires exactly 72 grayscale pixels (9x8)");
  }
  let hex = "";
  for (let row = 0; row < 8; row += 1) {
    let byteVal = 0;
    const rowOffset = row * 9;
    for (let col = 0; col < 8; col += 1) {
      const left = Number(pixels72[rowOffset + col]);
      const right = Number(pixels72[rowOffset + col + 1]);
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        throw new Error("computeDHashFromGrayscale9x8 received non-finite pixel value");
      }
      byteVal = (byteVal << 1) | (left > right ? 1 : 0);
    }
    hex += byteVal.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Exact Hamming distance (0..64) between two 16-char 64-bit hex strings.
 * Returns null if either input is not a valid 16-char hex string.
 */
export function hammingDistanceHex64(hexA, hexB) {
  const a = normalizeDHashHex(hexA);
  const b = normalizeDHashHex(hexB);
  if (!a || !b) return null;
  let dist = 0;
  for (let i = 0; i < 16; i += 1) {
    dist += DHASH_HEX_POPCOUNT[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  }
  return dist;
}

function dhashNormalizeDurationSec(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 86400 ? num / 1000 : num;
}

export function isDurationProximityCompatible(durA, durB) {
  const a = dhashNormalizeDurationSec(durA);
  const b = dhashNormalizeDurationSec(durB);
  if (a === null || b === null) return true;
  const maxDur = Math.max(a, b);
  return Math.abs(a - b) <= Math.max(5, 0.05 * maxDur) + 1e-9;
}

export function resolveDHashThreshold(preset = "balanced", manualThreshold = null) {
  if (manualThreshold !== null && manualThreshold !== undefined && manualThreshold !== "") {
    const num = Number(manualThreshold);
    if (Number.isFinite(num)) {
      return Math.max(0, Math.min(DHASH_MAX_THRESHOLD, Math.round(num)));
    }
  }
  return DHASH_PRESET_THRESHOLDS[preset] ?? DHASH_PRESET_THRESHOLDS.balanced;
}

function dhashIsFileInQuarantine(file, quarantinePrefixLower, excludedParentSet) {
  if (file.parent_id && excludedParentSet.has(file.parent_id)) {
    return true;
  }
  if (quarantinePrefixLower && typeof file.path === "string") {
    const lowerPath = file.path.trim().toLowerCase();
    if (
      lowerPath.startsWith(quarantinePrefixLower) ||
      lowerPath === quarantinePrefixLower.slice(0, -1)
    ) {
      return true;
    }
  }
  return false;
}

function dhashCollapseTier1Clones(files) {
  const exactBuckets = new Map();
  for (const file of files) {
    const hash = typeof file.hash === "string" ? file.hash.trim().toLowerCase() : "";
    const size = Number(file.size);
    if (!hash || !Number.isFinite(size) || size < 0) continue;
    const key = `${hash}::${Math.floor(size)}`;
    let list = exactBuckets.get(key);
    if (!list) {
      list = [];
      exactBuckets.set(key, list);
    }
    list.push(file);
  }

  const collapsedCloneIds = new Set();
  for (const items of exactBuckets.values()) {
    if (items.length < 2) continue;
    const sorted = items.slice().sort((a, b) => {
      const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
      if (sizeDiff !== 0) return sizeDiff;
      return String(a.id).localeCompare(String(b.id));
    });
    for (let i = 1; i < sorted.length; i += 1) {
      collapsedCloneIds.add(sorted[i].id);
    }
  }

  return files.filter((f) => !collapsedCloneIds.has(f.id));
}

function dhashLowerBoundByDur(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].dur < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function dhashUpperBoundByDur(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].dur <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function dhashBuildGroup(anchorDhash, items, threshold, maxDistObserved) {
  const sorted = items.slice().sort((a, b) => {
    const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
    if (sizeDiff !== 0) return sizeDiff;
    return String(a.id).localeCompare(String(b.id));
  });

  let totalBytes = 0;
  let maxBytes = 0;
  for (const item of sorted) {
    const sz = Math.max(0, Number(item.size) || 0);
    totalBytes += sz;
    if (sz > maxBytes) maxBytes = sz;
  }

  const keyIds = sorted
    .map((f) => f.id)
    .sort()
    .slice(0, 3)
    .join("_");
  const distSuffix = maxDistObserved === 0 ? "dist 0" : `max dist ${maxDistObserved}`;

  return {
    key: `visual:${anchorDhash.slice(0, 8)}:${keyIds}`,
    tier: "visual",
    label: `Visual dHash (≤${threshold} bits, ${distSuffix})`,
    items: sorted,
    count: sorted.length,
    totalBytes,
    recoverableBytes: Math.max(0, totalBytes - maxBytes),
    maxHamming: maxDistObserved,
    threshold,
  };
}

/**
 * Tier 2 visual duplicate grouping via 64-bit dHash anchor-based clustering.
 * - Excludes quarantined files and collapses Tier 1 exact clones (unless pre-filtered).
 * - Skips blank/degenerate hashes (`0000000000000000` / `ffffffffffffffff`).
 * - Uses anchor-based clustering (zero transitive A->B->C chaining).
 * - When `durationGuard` is true, pre-sorts videos with `duration > 0` and searches
 *   only within the `±max(5s, 5%)` duration window so 10k+ libraries stay instant.
 */
export function groupVisualDuplicates(
  files,
  {
    preset = "balanced",
    maxDistance = null,
    durationGuard = true,
    quarantineFolderName = "_Duplicates_Review",
    excludeParentIds = [],
    preFiltered = false,
  } = {}
) {
  const threshold = resolveDHashThreshold(preset, maxDistance);
  let candidates = Array.isArray(files) ? files : [];

  if (!preFiltered) {
    const cleanQuarantineName = String(quarantineFolderName || "_Duplicates_Review")
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    const quarantinePrefixLower = cleanQuarantineName ? `/${cleanQuarantineName}/` : "";
    const excludedParentSet = new Set(
      (Array.isArray(excludeParentIds) ? excludeParentIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean)
    );

    const liveFiles = candidates.filter(
      (f) =>
        f &&
        typeof f === "object" &&
        typeof f.id === "string" &&
        f.id &&
        !dhashIsFileInQuarantine(f, quarantinePrefixLower, excludedParentSet)
    );
    candidates = dhashCollapseTier1Clones(liveFiles);
  }

  const entries = [];
  for (const file of candidates) {
    if (!file || typeof file !== "object" || !file.id) continue;
    const cleanHash = normalizeDHashHex(file.dhash);
    if (!cleanHash || isDegenerateDHash(cleanHash)) continue;
    entries.push({
      idx: 0,
      file,
      dhash: cleanHash,
      hi: parseInt(cleanHash.slice(0, 8), 16) >>> 0,
      lo: parseInt(cleanHash.slice(8, 16), 16) >>> 0,
      dur: dhashNormalizeDurationSec(file.duration),
      size: Math.max(0, Number(file.size) || 0),
    });
  }

  if (entries.length < 2) return [];

  // Deterministic anchor order: largest file first, then lexical ID
  entries.sort((a, b) => b.size - a.size || String(a.file.id).localeCompare(String(b.file.id)));
  for (let i = 0; i < entries.length; i += 1) {
    entries[i].idx = i;
  }

  // Pre-sort duration > 0 entries for O(log N + window) matching when durationGuard is ON
  const withDurSorted = [];
  const noDurEntries = [];
  if (durationGuard) {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].dur !== null) {
        withDurSorted.push(entries[i]);
      } else {
        noDurEntries.push(entries[i]);
      }
    }
    withDurSorted.sort((a, b) => a.dur - b.dur || a.idx - b.idx);
  }

  const assigned = new Uint8Array(entries.length);
  const groups = [];

  for (let i = 0; i < entries.length; i += 1) {
    if (assigned[i]) continue;
    const anchor = entries[i];
    const matched = [anchor];
    let maxDistObserved = 0;

    if (durationGuard && anchor.dur !== null) {
      // Exact window for |x - D| <= max(5, 0.05 * max(x, D)):
      // lower = D - max(5, 0.05 * D), upper = max(D + 5, D / 0.95)
      const lowerDur = anchor.dur - Math.max(5, 0.05 * anchor.dur) - 1e-9;
      const upperDur = Math.max(anchor.dur + 5, anchor.dur / 0.95) + 1e-9;
      const start = dhashLowerBoundByDur(withDurSorted, lowerDur);
      const end = dhashUpperBoundByDur(withDurSorted, upperDur);

      for (let k = start; k < end; k += 1) {
        const cand = withDurSorted[k];
        if (cand.idx <= i || assigned[cand.idx]) continue;
        const dist = dhashPopcount32(anchor.hi ^ cand.hi) + dhashPopcount32(anchor.lo ^ cand.lo);
        if (dist <= threshold && isDurationProximityCompatible(anchor.dur, cand.dur)) {
          matched.push(cand);
          if (dist > maxDistObserved) maxDistObserved = dist;
        }
      }

      // Items lacking duration bypass duration guard
      for (let k = 0; k < noDurEntries.length; k += 1) {
        const cand = noDurEntries[k];
        if (cand.idx <= i || assigned[cand.idx]) continue;
        const dist = dhashPopcount32(anchor.hi ^ cand.hi) + dhashPopcount32(anchor.lo ^ cand.lo);
        if (dist <= threshold) {
          matched.push(cand);
          if (dist > maxDistObserved) maxDistObserved = dist;
        }
      }
    } else {
      for (let j = i + 1; j < entries.length; j += 1) {
        if (assigned[j]) continue;
        const cand = entries[j];
        const dist = dhashPopcount32(anchor.hi ^ cand.hi) + dhashPopcount32(anchor.lo ^ cand.lo);
        if (dist <= threshold) {
          matched.push(cand);
          if (dist > maxDistObserved) maxDistObserved = dist;
        }
      }
    }

    if (matched.length >= 2) {
      for (const entry of matched) assigned[entry.idx] = 1;
      groups.push(
        dhashBuildGroup(
          anchor.dhash,
          matched.map((e) => e.file),
          threshold,
          maxDistObserved
        )
      );
    }
  }

  groups.sort(
    (a, b) => b.recoverableBytes - a.recoverableBytes || b.count - a.count || a.key.localeCompare(b.key)
  );
  return groups;
}

function resolveDefaultGmRequest() {
  if (typeof GM_xmlhttpRequest === "function") {
    return GM_xmlhttpRequest;
  }
  if (typeof GM !== "undefined" && GM && typeof GM.xmlHttpRequest === "function") {
    return GM.xmlHttpRequest.bind(GM);
  }
  return null;
}

function makeDHashAbortError() {
  const err = new Error("Thumbnail hashing cancelled");
  err.name = "AbortError";
  return err;
}

/**
 * Isolated GM_xmlhttpRequest wrapper for thumbnail image blobs ONLY.
 * Hard security invariants:
 * - Strictly validates `https://` URLs.
 * - Strictly issues `method: "GET"`, `responseType: "blob"`, `anonymous: true`.
 * - NEVER attaches any auth, captcha, device, or client headers.
 */
export function fetchThumbnailBlobViaGM({
  url,
  gmRequestFn = resolveDefaultGmRequest(),
  timeoutMs = DHASH_DEFAULT_TIMEOUT_MS,
  signal = null,
} = {}) {
  if (!isValidHttpsThumbUrl(url)) {
    return Promise.reject(new Error("Thumbnail URL must be a valid https:// URL"));
  }
  if (typeof gmRequestFn !== "function") {
    return Promise.reject(new Error("GM_xmlhttpRequest is not available in this environment"));
  }
  if (signal && signal.aborted) {
    return Promise.reject(makeDHashAbortError());
  }

  const cleanUrl = url.trim();

  return new Promise((resolve, reject) => {
    let settled = false;
    let handle = null;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onSignalAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (blob) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(blob);
    };

    const onSignalAbort = () => {
      try {
        if (handle && typeof handle.abort === "function") handle.abort();
      } catch {
        // ignore abort errors
      }
      fail(makeDHashAbortError());
    };

    if (signal) {
      signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    try {
      handle = gmRequestFn({
        method: "GET",
        url: cleanUrl,
        responseType: "blob",
        anonymous: true,
        timeout: timeoutMs,
        onload(res) {
          const status = typeof res?.status === "number" ? res.status : 0;
          if (status < 200 || status >= 300) {
            const err = new Error(`Thumbnail HTTP ${status}`);
            err.status = status;
            fail(err);
            return;
          }
          const blob = res?.response;
          if (!blob || (typeof blob.size === "number" && blob.size === 0)) {
            fail(new Error("Empty thumbnail response"));
            return;
          }
          succeed(blob);
        },
        onerror() {
          fail(new Error("Thumbnail network request failed"));
        },
        ontimeout() {
          fail(new Error("Thumbnail request timed out"));
        },
        onabort() {
          fail(makeDHashAbortError());
        },
      });
    } catch (err) {
      fail(err);
    }
  });
}

function createOffscreenCanvas9x8() {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const canvas = document.createElement("canvas");
    canvas.width = 9;
    canvas.height = 8;
    return canvas;
  }
  if (typeof OffscreenCanvas === "function") {
    return new OffscreenCanvas(9, 8);
  }
  throw new Error("Canvas API is not available for thumbnail hashing");
}

function decodeBlobWithImageElement(blob, ImageCtor, URLImpl) {
  return new Promise((resolve, reject) => {
    if (typeof ImageCtor !== "function" || !URLImpl || typeof URLImpl.createObjectURL !== "function") {
      reject(new Error("Image/URL fallback decoder unavailable"));
      return;
    }
    const objUrl = URLImpl.createObjectURL(blob);
    const img = new ImageCtor();
    const cleanup = () => {
      try {
        URLImpl.revokeObjectURL(objUrl);
      } catch {
        // ignore revoke errors
      }
    };
    img.onload = () => {
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      reject(new Error("Corrupt or unsupported thumbnail image"));
    };
    img.src = objUrl;
  });
}

export async function decodeBlobToDHash(
  blob,
  {
    createImageBitmapFn =
      typeof window !== "undefined" && typeof window.createImageBitmap === "function"
        ? window.createImageBitmap.bind(window)
        : typeof createImageBitmap === "function"
        ? createImageBitmap
        : null,
    createCanvasFn = createOffscreenCanvas9x8,
    ImageCtor =
      typeof window !== "undefined" && typeof window.Image === "function"
        ? window.Image
        : typeof Image === "function"
        ? Image
        : null,
    URLImpl =
      typeof window !== "undefined" && window.URL
        ? window.URL
        : typeof URL !== "undefined"
        ? URL
        : null,
  } = {}
) {
  let source = null;
  let shouldCloseBitmap = false;

  if (typeof createImageBitmapFn === "function") {
    try {
      source = await createImageBitmapFn(blob);
      shouldCloseBitmap = Boolean(source && typeof source.close === "function");
    } catch {
      source = null;
    }
  }

  if (!source) {
    source = await decodeBlobWithImageElement(blob, ImageCtor, URLImpl);
  }

  try {
    const canvas = createCanvasFn();
    canvas.width = 9;
    canvas.height = 8;
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) || canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D canvas context unavailable");
    }
    ctx.clearRect(0, 0, 9, 8);
    ctx.drawImage(source, 0, 0, 9, 8);
    const imageData = ctx.getImageData(0, 0, 9, 8);
    const gray72 = rgbaToGrayscale9x8(imageData.data);
    return computeDHashFromGrayscale9x8(gray72);
  } finally {
    if (shouldCloseBitmap && source && typeof source.close === "function") {
      try {
        source.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

export function createThumbnailHasher(options = {}) {
  const {
    files = [],
    includeNonVideos = false,
    concurrency = DHASH_DEFAULT_CONCURRENCY,
    flushBatchSize = 5,
    timeoutMs = DHASH_DEFAULT_TIMEOUT_MS,
    gmRequestFn = resolveDefaultGmRequest(),
    decodeBlobFn = decodeBlobToDHash,
    onHashBatch = null,
    onProgress = null,
  } = options;

  const workerLimit = Math.max(
    1,
    Math.min(DHASH_MAX_CONCURRENCY, Math.floor(Number(concurrency) || DHASH_DEFAULT_CONCURRENCY))
  );
  const safeFlushSize = Math.max(1, Math.floor(Number(flushBatchSize) || 5));

  let state = "idle"; // idle | running | paused | cancelled | completed
  let abortController = new AbortController();
  let pauseResolvers = [];

  function flushPauseWaiters() {
    const list = pauseResolvers;
    pauseResolvers = [];
    for (const fn of list) fn();
  }

  function pause() {
    if (state === "running") {
      state = "paused";
    }
  }

  function resume() {
    if (state === "paused") {
      state = "running";
      flushPauseWaiters();
    }
  }

  function cancel() {
    state = "cancelled";
    abortController.abort();
    flushPauseWaiters();
  }

  function getState() {
    return state;
  }

  async function waitWhilePaused() {
    while (state === "paused") {
      if (abortController.signal.aborted) throw makeDHashAbortError();
      await new Promise((resolve) => {
        pauseResolvers.push(resolve);
      });
    }
    if (state === "cancelled" || abortController.signal.aborted) {
      throw makeDHashAbortError();
    }
  }

  async function run() {
    abortController = new AbortController();
    state = "running";

    const list = Array.isArray(files) ? files : [];
    const queue = [];
    let cached = 0;
    let skipped = 0;

    for (const file of list) {
      if (!file || typeof file !== "object" || !file.id) continue;
      if (!includeNonVideos && !isVideoFileRecord(file)) {
        skipped += 1;
        continue;
      }
      if (normalizeDHashHex(file.dhash)) {
        cached += 1;
        continue;
      }
      if (!isValidHttpsThumbUrl(file.thumbnail_link)) {
        skipped += 1;
        continue;
      }
      queue.push(file);
    }

    const totalEligible = queue.length;
    const totalFiles = list.length;
    let hashed = 0;
    let failed = 0;
    let cursor = 0;
    let pendingPersist = [];
    let flushChain = Promise.resolve();

    const emitProgress = () => {
      if (typeof onProgress === "function") {
        onProgress({
          state,
          totalFiles,
          totalEligible,
          processed: hashed + failed,
          hashed,
          cached,
          skipped,
          failed,
          remaining: Math.max(0, totalEligible - (hashed + failed)),
        });
      }
    };

    const enqueuePersistFlush = (force = false) => {
      if (!force && pendingPersist.length < safeFlushSize) return;
      if (pendingPersist.length === 0) return;
      const batch = pendingPersist;
      pendingPersist = [];
      if (typeof onHashBatch === "function") {
        flushChain = flushChain.then(() => onHashBatch(batch)).catch(() => {});
      }
    };

    emitProgress();

    if (queue.length === 0) {
      state = "completed";
      emitProgress();
      return {
        state,
        cancelled: false,
        totalFiles,
        totalEligible: 0,
        hashed: 0,
        cached,
        skipped,
        failed: 0,
      };
    }

    async function workerLoop() {
      while (true) {
        try {
          await waitWhilePaused();
        } catch (err) {
          if (err && err.name === "AbortError") return;
          throw err;
        }

        const idx = cursor;
        if (idx >= queue.length) return;
        cursor += 1;
        const file = queue[idx];

        try {
          const blob = await fetchThumbnailBlobViaGM({
            url: file.thumbnail_link,
            gmRequestFn,
            timeoutMs,
            signal: abortController.signal,
          });
          if (state === "cancelled" || abortController.signal.aborted) return;

          const dhash = await decodeBlobFn(blob);
          const clean = normalizeDHashHex(dhash);
          if (clean) {
            hashed += 1;
            pendingPersist.push({ id: file.id, dhash: clean });
            enqueuePersistFlush(false);
          } else {
            failed += 1;
          }
        } catch (err) {
          if (err && err.name === "AbortError") {
            return;
          }
          // Gracefully skip expired/404/corrupt thumbnails
          failed += 1;
        }

        emitProgress();
      }
    }

    const workers = Array.from({ length: Math.min(workerLimit, queue.length) }, () => workerLoop());
    await Promise.all(workers);

    // Flush any remaining computed hashes even on cancel
    enqueuePersistFlush(true);
    await flushChain;

    if (state !== "cancelled") {
      state = "completed";
    }
    emitProgress();

    return {
      state,
      cancelled: state === "cancelled",
      totalFiles,
      totalEligible,
      hashed,
      cached,
      skipped,
      failed,
    };
  }

  return {
    run,
    pause,
    resume,
    cancel,
    getState,
    concurrency: workerLimit,
  };
}
