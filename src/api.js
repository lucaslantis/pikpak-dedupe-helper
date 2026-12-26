export const ALLOWED_API_HOSTS = new Map([
  ["mypikpak.com", "https://api-drive.mypikpak.com"],
  ["www.mypikpak.com", "https://api-drive.mypikpak.com"],
  ["mypikpak.net", "https://api-drive.mypikpak.net"],
  ["www.mypikpak.net", "https://api-drive.mypikpak.net"],
  ["pikpak.me", "https://api-drive.pikpak.me"],
  ["www.pikpak.me", "https://api-drive.pikpak.me"],
]);

const ALLOWED_API_BASES = new Set(ALLOWED_API_HOSTS.values());

function resolveDefaultFetch() {
  if (typeof window !== "undefined" && typeof window.fetch === "function") {
    return window.fetch.bind(window);
  }
  if (typeof fetch === "function") {
    return fetch.bind(globalThis);
  }
  return null;
}

function resolveDefaultStorage(storageKey) {
  try {
    if (typeof window !== "undefined" && window[storageKey]) {
      return window[storageKey];
    }
  } catch {
    // fall through to globalThis
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis[storageKey]) {
      return globalThis[storageKey];
    }
  } catch {
    // ignore inaccessible storage
  }
  return null;
}

export const MIN_CONCURRENCY = 2;
export const MAX_CONCURRENCY = 4;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_CRAWL_DELAY_MS = 200;
export const DEFAULT_CRAWL_JITTER_MS = 120;
export const DEFAULT_CRAWL_MAX_RETRIES = 4;
export const DEFAULT_MAX_AUTH_RETRIES = 5;
export const DEFAULT_CRAWL_BASE_BACKOFF_MS = 1000;
export const DEFAULT_CRAWL_MAX_BACKOFF_MS = 30000;

export const LIST_FILTERS_JSON = JSON.stringify({
  phase: { eq: "PHASE_TYPE_COMPLETE" },
  trashed: { eq: false },
});

export const LIVE_EMPTY_FOLDER_FILTERS_JSON = JSON.stringify({
  trashed: { eq: false },
});

export function resolveApiBase(hostname) {
  if (typeof hostname !== "string" || !hostname) return null;
  return ALLOWED_API_HOSTS.get(hostname.trim().toLowerCase()) || null;
}

export function clampConcurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_CONCURRENCY;
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(num)));
}

export function detectCurrentFolderId(locationLike) {
  if (!locationLike) return "";
  const pathname = typeof locationLike.pathname === "string" ? locationLike.pathname : "";
  const search = typeof locationLike.search === "string" ? locationLike.search : "";
  const hash = typeof locationLike.hash === "string" ? locationLike.hash : "";

  const reserved = new Set([
    "",
    "drive",
    "all",
    "folder",
    "folders",
    "recent",
    "trash",
    "starred",
    "offline",
    "share",
    "home",
  ]);

  const queryMatch = /[?&]parent_id=([^&#]+)/i.exec(search) || /[?&]parent_id=([^&#]+)/i.exec(hash);
  if (queryMatch && queryMatch[1]) {
    const decoded = decodeURIComponent(queryMatch[1]).trim();
    if (decoded && !reserved.has(decoded.toLowerCase())) return decoded;
  }

  const pathMatch = /\/drive\/(?:all|folders?)\/([^/?#]+)/i.exec(pathname) ||
    /\/drive\/(?:all|folders?)\/([^/?#]+)/i.exec(hash);
  if (pathMatch && pathMatch[1]) {
    const decoded = decodeURIComponent(pathMatch[1]).trim();
    if (decoded && !reserved.has(decoded.toLowerCase())) return decoded;
  }

  return "";
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseEpochMillis(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return num > 0 && num < 1e12 ? num * 1000 : num;
      }
    }
    const parsedDate = Date.parse(trimmed);
    return Number.isFinite(parsedDate) ? parsedDate : null;
  }
  return null;
}

export function readAuthHeaders(primaryStorage, fallbackStorage) {
  let authorization = "";
  let deviceId = "";
  let clientId = "";
  const captchaCandidates = [];
  let captchaOrder = 0;
  const nowMs = Date.now();

  const stores = [];
  if (primaryStorage) stores.push(primaryStorage);
  if (fallbackStorage && fallbackStorage !== primaryStorage) stores.push(fallbackStorage);

  for (const store of stores) {
    if (!store || typeof store.length !== "number" || typeof store.key !== "function") continue;
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key) continue;
      const lower = key.toLowerCase();
      const raw = store.getItem(key);
      if (!raw) continue;

      if (!authorization && lower.startsWith("credentials")) {
        const parsed = parseJsonSafe(raw);
        if (parsed && typeof parsed.access_token === "string" && parsed.access_token.trim()) {
          const tokenType =
            typeof parsed.token_type === "string" && parsed.token_type.trim()
              ? parsed.token_type.trim()
              : "Bearer";
          authorization = `${tokenType} ${parsed.access_token.trim()}`;
        }
      }

      if (lower.startsWith("captcha_") || lower.startsWith("captcha")) {
        const parsed = parseJsonSafe(raw);
        let token = "";
        let expiresAt = null;
        let updatedAt = null;

        if (parsed && typeof parsed === "object") {
          if (typeof parsed.captcha_token === "string" && parsed.captcha_token.trim()) {
            token = parsed.captcha_token.trim();
          } else if (typeof parsed.token === "string" && parsed.token.trim()) {
            token = parsed.token.trim();
          }
          expiresAt = parseEpochMillis(
            parsed.expires_at ?? parsed.expire_at ?? parsed.expires ?? parsed.exp
          );
          updatedAt = parseEpochMillis(
            parsed.updated_at ?? parsed.created_at ?? parsed.timestamp ?? parsed.ts ?? parsed.time
          );
          if (expiresAt === null && updatedAt !== null && Number.isFinite(Number(parsed.expires_in))) {
            expiresAt = updatedAt + Number(parsed.expires_in) * 1000;
          }
        } else if (typeof parsed === "string" && parsed.trim()) {
          token = parsed.trim();
        } else if (!parsed && raw.trim()) {
          token = raw.trim();
        }

        if (token) {
          const expired = expiresAt !== null && expiresAt <= nowMs;
          const freshnessTs = expiresAt !== null ? expiresAt : updatedAt !== null ? updatedAt : -1;
          captchaCandidates.push({
            token,
            expired,
            freshnessTs,
            order: captchaOrder,
          });
          captchaOrder += 1;
        }
      }

      if (
        !deviceId &&
        (lower === "deviceid" || lower === "x-device-id" || lower.startsWith("deviceid"))
      ) {
        const parsed = parseJsonSafe(raw);
        if (typeof parsed === "string" && parsed.trim()) {
          deviceId = parsed.trim();
        } else if (parsed && typeof parsed.device_id === "string" && parsed.device_id.trim()) {
          deviceId = parsed.device_id.trim();
        } else if (!parsed && raw.trim()) {
          deviceId = raw.trim();
        }
      }

      if (
        !clientId &&
        (lower === "x-client-id" || lower === "client_id" || lower === "clientid")
      ) {
        const parsed = parseJsonSafe(raw);
        if (typeof parsed === "string" && parsed.trim()) {
          clientId = parsed.trim();
        } else if (parsed && typeof parsed.client_id === "string" && parsed.client_id.trim()) {
          clientId = parsed.client_id.trim();
        } else if (!parsed && raw.trim()) {
          clientId = raw.trim();
        }
      }
    }
  }

  let captchaToken = "";
  if (captchaCandidates.length > 0) {
    captchaCandidates.sort((a, b) => {
      if (a.expired !== b.expired) return a.expired ? 1 : -1;
      const aHasTs = a.freshnessTs >= 0 ? 1 : 0;
      const bHasTs = b.freshnessTs >= 0 ? 1 : 0;
      if (aHasTs !== bHasTs) return bHasTs - aHasTs;
      if (a.freshnessTs !== b.freshnessTs) return b.freshnessTs - a.freshnessTs;
      return b.order - a.order;
    });
    captchaToken = captchaCandidates[0].token;
  }

  if (!authorization) {
    const err = new Error(
      "PikPak access token not found in localStorage (expected a 'credentials*' entry)."
    );
    err.status = 401;
    err.isAuthError = true;
    throw err;
  }

  const headers = {
    Authorization: authorization,
    "Content-Type": "application/json",
  };
  if (deviceId) headers["x-device-id"] = deviceId;
  if (captchaToken) headers["x-captcha-token"] = captchaToken;
  if (clientId) headers["x-client-id"] = clientId;
  return headers;
}

export function buildListFilesUrl(apiBase, parentId = "", pageToken = "") {
  const params = new URLSearchParams();
  params.set("parent_id", parentId || "");
  params.set("limit", "100");
  params.set("thumbnail_size", "SIZE_MEDIUM");
  params.set("filters", LIST_FILTERS_JSON);
  if (pageToken) {
    params.set("page_token", pageToken);
  }
  return `${apiBase}/drive/v1/files?${params.toString()}`;
}

export function isAuthOrCaptchaError(status, payload) {
  if (status === 401) return true;
  if (!payload || typeof payload !== "object") return false;

  const code = Number(payload.error_code ?? payload.code);
  if (code === 9 || code === 16 || code === 401) return true;

  const text = `${payload.error || ""} ${payload.error_description || ""} ${payload.message || ""}`.toLowerCase();
  return (
    text.includes("captcha") ||
    text.includes("verification_required") ||
    text.includes("unauthenticated") ||
    text.includes("invalid_token") ||
    text.includes("token_expired")
  );
}

function readApiHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

export function computeCrawlBackoffMs(
  attempt,
  retryAfterHeader = null,
  baseMs = DEFAULT_CRAWL_BASE_BACKOFF_MS,
  maxMs = DEFAULT_CRAWL_MAX_BACKOFF_MS
) {
  if (retryAfterHeader !== null && retryAfterHeader !== undefined && retryAfterHeader !== "") {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1000), maxMs);
    }
  }
  return Math.min(Math.round(baseMs * Math.pow(2, attempt)), maxMs);
}

function extractExtension(name, explicitExt) {
  if (typeof explicitExt === "string" && explicitExt.trim()) {
    return explicitExt.trim().replace(/^\./, "").toLowerCase();
  }
  if (typeof name !== "string") return "";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toLowerCase();
  }
  return "";
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function resolveRawDurationSeconds(raw, videoMeta, params) {
  if (raw.duration !== undefined && raw.duration !== null && raw.duration !== "") {
    return toFiniteNumberOrNull(raw.duration);
  }
  if (videoMeta.duration !== undefined && videoMeta.duration !== null && videoMeta.duration !== "") {
    return toFiniteNumberOrNull(videoMeta.duration);
  }
  if (
    videoMeta.duration_millis !== undefined &&
    videoMeta.duration_millis !== null &&
    videoMeta.duration_millis !== ""
  ) {
    const ms = toFiniteNumberOrNull(videoMeta.duration_millis);
    return ms !== null ? ms / 1000 : null;
  }
  if (params.duration !== undefined && params.duration !== null && params.duration !== "") {
    return toFiniteNumberOrNull(params.duration);
  }
  if (
    params.duration_millis !== undefined &&
    params.duration_millis !== null &&
    params.duration_millis !== ""
  ) {
    const ms = toFiniteNumberOrNull(params.duration_millis);
    return ms !== null ? ms / 1000 : null;
  }
  return null;
}

export function normalizeFileRecord(raw, parentPath = "") {
  const name = typeof raw.name === "string" ? raw.name : "";
  const cleanParent = parentPath ? parentPath.replace(/\/+$/, "") : "";
  const fullPath = cleanParent ? `${cleanParent}/${name}` : `/${name}`;

  const firstMediaVideo =
    Array.isArray(raw.medias) && raw.medias[0] && raw.medias[0].video
      ? raw.medias[0].video
      : null;
  const videoMeta = raw.video_media_metadata || firstMediaVideo || {};
  const params = raw.params && typeof raw.params === "object" ? raw.params : {};

  const sizeNum = Number(raw.size);
  const safeSize = Number.isFinite(sizeNum) && sizeNum >= 0 ? Math.floor(sizeNum) : 0;

  return {
    id: String(raw.id || ""),
    parent_id: typeof raw.parent_id === "string" ? raw.parent_id : "",
    path: typeof raw.path === "string" && raw.path ? raw.path : fullPath,
    name,
    size: safeSize,
    hash: typeof raw.hash === "string" ? raw.hash.trim().toLowerCase() : "",
    mime_type: typeof raw.mime_type === "string" ? raw.mime_type : "",
    file_extension: extractExtension(name, raw.file_extension),
    created_time: typeof raw.created_time === "string" ? raw.created_time : "",
    modified_time: typeof raw.modified_time === "string" ? raw.modified_time : "",
    duration: resolveRawDurationSeconds(raw, videoMeta, params),
    width: toFiniteNumberOrNull(raw.width ?? videoMeta.width ?? params.width),
    height: toFiniteNumberOrNull(raw.height ?? videoMeta.height ?? params.height),
    thumbnail_link: typeof raw.thumbnail_link === "string" ? raw.thumbnail_link : "",
    dhash: typeof raw.dhash === "string" ? raw.dhash : null,
  };
}

function makeCrawlAbortError() {
  const err = new Error("Scan cancelled");
  err.name = "AbortError";
  return err;
}

function defaultCrawlSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeCrawlAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeCrawlAbortError());
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createCrawler(options = {}) {
  const {
    apiBase,
    fetchFn = resolveDefaultFetch(),
    getLocalStorage = () => resolveDefaultStorage("localStorage"),
    getSessionStorage = () => resolveDefaultStorage("sessionStorage"),
    concurrency = DEFAULT_CONCURRENCY,
    delayMs = DEFAULT_CRAWL_DELAY_MS,
    jitterMs = DEFAULT_CRAWL_JITTER_MS,
    maxRetries = DEFAULT_CRAWL_MAX_RETRIES,
    maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES,
    baseBackoffMs = DEFAULT_CRAWL_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_CRAWL_MAX_BACKOFF_MS,
    sleepFn = defaultCrawlSleep,
    randomFn = Math.random,
    onProgress = null,
    onFilesBatch = null,
    onRetry = null,
    onAuthPause = null,
  } = options;

  if (!apiBase) {
    throw new Error("createCrawler requires a valid PikPak apiBase");
  }
  if (typeof fetchFn !== "function") {
    throw new Error("createCrawler requires a fetch implementation");
  }

  const workerLimit = clampConcurrency(concurrency);
  let state = "idle"; // idle | running | paused | paused-auth | cancelled | completed | error
  let abortController = new AbortController();
  let pauseResolvers = [];

  function notifyWaiters() {
    const list = pauseResolvers;
    pauseResolvers = [];
    for (const resolve of list) resolve();
  }

  function pause() {
    if (state === "running") {
      state = "paused";
    }
  }

  function resume() {
    if (state === "paused" || state === "paused-auth") {
      state = "running";
      notifyWaiters();
    }
  }

  function cancel() {
    state = "cancelled";
    abortController.abort();
    notifyWaiters();
  }

  function getState() {
    return state;
  }

  async function waitWhilePaused() {
    while (state === "paused" || state === "paused-auth") {
      if (abortController.signal.aborted) throw makeCrawlAbortError();
      await new Promise((resolve) => {
        pauseResolvers.push(resolve);
      });
    }
    if (state === "cancelled" || abortController.signal.aborted) {
      throw makeCrawlAbortError();
    }
  }

  async function requestPageWithRecovery(folderId, pageToken) {
    let attempt = 0;
    let authRetries = 0;

    while (true) {
      await waitWhilePaused();

      let headers;
      try {
        headers = readAuthHeaders(getLocalStorage(), getSessionStorage());
      } catch (authErr) {
        authRetries += 1;
        if (authRetries > maxAuthRetries) {
          const capErr = new Error(
            `PikPak authentication failed after ${maxAuthRetries} retries (${authErr.message}). Reload PikPak and sign in again.`
          );
          capErr.status = 401;
          capErr.isAuthError = true;
          throw capErr;
        }
        state = "paused-auth";
        if (typeof onAuthPause === "function") {
          onAuthPause({
            reason: "missing-token",
            status: 401,
            folderId,
            message: authErr.message,
          });
        }
        await waitWhilePaused();
        continue;
      }

      const url = buildListFilesUrl(apiBase, folderId, pageToken);
      let response;
      try {
        response = await fetchFn(url, {
          method: "GET",
          headers,
          signal: abortController.signal,
        });
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        if (attempt < maxRetries) {
          const waitMs = computeCrawlBackoffMs(attempt, null, baseBackoffMs, maxBackoffMs);
          if (typeof onRetry === "function") {
            onRetry({ attempt: attempt + 1, maxRetries, delayMs: waitMs, status: 0, folderId });
          }
          await sleepFn(waitMs, abortController.signal);
          attempt += 1;
          continue;
        }
        throw err;
      }

      const status = typeof response.status === "number" ? response.status : 0;

      if (status === 429 || (status >= 500 && status < 600)) {
        if (attempt >= maxRetries) {
          const err = new Error(`PikPak API HTTP ${status} after ${maxRetries} retries`);
          err.status = status;
          throw err;
        }
        const retryAfter = readApiHeader(response.headers, "Retry-After");
        const waitMs = computeCrawlBackoffMs(attempt, retryAfter, baseBackoffMs, maxBackoffMs);
        if (typeof onRetry === "function") {
          onRetry({ attempt: attempt + 1, maxRetries, delayMs: waitMs, status, folderId });
        }
        await sleepFn(waitMs, abortController.signal);
        attempt += 1;
        continue;
      }

      let payload = null;
      if (typeof response.json === "function") {
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
      }

      if (isAuthOrCaptchaError(status, payload)) {
        authRetries += 1;
        if (authRetries > maxAuthRetries) {
          const capErr = new Error(
            `PikPak authentication/captcha failed after ${maxAuthRetries} manual retries (HTTP ${status}). Reload PikPak and sign in again.`
          );
          capErr.status = status || 401;
          capErr.isAuthError = true;
          throw capErr;
        }
        state = "paused-auth";
        if (typeof onAuthPause === "function") {
          onAuthPause({
            reason: status === 401 ? "http-401" : "captcha",
            status,
            folderId,
            message:
              (payload && (payload.error_description || payload.error || payload.message)) ||
              `Authentication or captcha challenge (HTTP ${status})`,
          });
        }
        await waitWhilePaused();
        continue;
      }

      if (response.ok === false) {
        const err = new Error(
          `PikPak list API failed with HTTP ${status}${
            payload && payload.error ? ` (${payload.error})` : ""
          }`
        );
        err.status = status;
        throw err;
      }

      return payload || { files: [], next_page_token: "" };
    }
  }

  async function scan({ scope = "full", rootParentId = "", rootPath = "" } = {}) {
    abortController = new AbortController();
    state = "running";

    const startParentId = scope === "full" ? "" : String(rootParentId || "").trim();
    const queue = [{ id: startParentId, path: rootPath || "" }];
    const visitedFolders = new Set([startParentId]);
    const allFiles = [];

    let foldersScanned = 0;
    let activeWorkers = 0;
    let firstFatalError = null;
    const idleWaiters = [];

    const emitProgress = () => {
      if (typeof onProgress === "function") {
        onProgress({
          state,
          foldersScanned,
          foldersQueued: queue.length,
          activeWorkers,
          filesFound: allFiles.length,
        });
      }
    };

    const wakeIdleWorkers = () => {
      while (idleWaiters.length > 0) {
        const fn = idleWaiters.shift();
        fn();
      }
    };

    async function processFolder(folder) {
      let pageToken = "";
      while (true) {
        await waitWhilePaused();
        const data = await requestPageWithRecovery(folder.id, pageToken);
        const items = Array.isArray(data.files) ? data.files : [];
        const batchFiles = [];

        for (const item of items) {
          if (!item || typeof item !== "object" || !item.id) continue;
          if (item.trashed === true) continue;

          if (item.kind === "drive#folder") {
            if (!visitedFolders.has(item.id)) {
              visitedFolders.add(item.id);
              const subPath = folder.path ? `${folder.path}/${item.name}` : `/${item.name}`;
              queue.push({ id: item.id, path: subPath });
              wakeIdleWorkers();
            }
          } else {
            const normalized = normalizeFileRecord(item, folder.path);
            allFiles.push(normalized);
            batchFiles.push(normalized);
          }
        }

        if (batchFiles.length > 0 && typeof onFilesBatch === "function") {
          await onFilesBatch(batchFiles);
        }

        pageToken = typeof data.next_page_token === "string" ? data.next_page_token : "";
        emitProgress();

        if (!pageToken) break;

        const waitMs = delayMs + Math.floor(randomFn() * Math.max(0, jitterMs));
        if (waitMs > 0) {
          await sleepFn(waitMs, abortController.signal);
        }
      }
    }

    async function workerLoop() {
      while (true) {
        if (firstFatalError || state === "cancelled" || abortController.signal.aborted) {
          return;
        }
        await waitWhilePaused();

        if (queue.length === 0) {
          if (activeWorkers === 0) return;
          await new Promise((resolve) => {
            idleWaiters.push(resolve);
          });
          continue;
        }

        const folder = queue.shift();
        activeWorkers += 1;
        emitProgress();

        try {
          await processFolder(folder);
          foldersScanned += 1;
        } catch (err) {
          if (err && err.name === "AbortError") {
            state = "cancelled";
          } else if (!firstFatalError) {
            firstFatalError = err;
            state = "error";
            abortController.abort();
          }
          wakeIdleWorkers();
          return;
        } finally {
          activeWorkers -= 1;
          emitProgress();
          if (queue.length === 0 && activeWorkers === 0) {
            wakeIdleWorkers();
          }
        }

        const waitMs = delayMs + Math.floor(randomFn() * Math.max(0, jitterMs));
        if (waitMs > 0 && queue.length > 0 && !firstFatalError && state !== "cancelled") {
          try {
            await sleepFn(waitMs, abortController.signal);
          } catch (err) {
            if (err && err.name === "AbortError") {
              state = "cancelled";
              wakeIdleWorkers();
              return;
            }
          }
        }
      }
    }

    const workers = Array.from({ length: workerLimit }, () => workerLoop());
    await Promise.all(workers);

    if (firstFatalError) {
      throw firstFatalError;
    }

    if (state !== "cancelled") {
      state = "completed";
    }
    emitProgress();

    return {
      files: allFiles,
      foldersScanned,
      cancelled: state === "cancelled",
      scope,
      rootParentId: startParentId,
    };
  }

  return {
    scan,
    pause,
    resume,
    cancel,
    getState,
    concurrency: workerLimit,
  };
}

export const DEFAULT_BATCH_CHUNK_SIZE = 50;
export const DEFAULT_QUARANTINE_FOLDER_NAME = "_Duplicates_Review";

export function chunkIdList(ids, chunkSize = DEFAULT_BATCH_CHUNK_SIZE) {
  const safeSize = Math.max(1, Math.floor(Number(chunkSize) || DEFAULT_BATCH_CHUNK_SIZE));
  const unique = [];
  const seen = new Set();
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks = [];
  for (let i = 0; i < unique.length; i += safeSize) {
    chunks.push(unique.slice(i, i + safeSize));
  }
  return chunks;
}

export function createActionController() {
  const abortController = new AbortController();
  let state = "running"; // running | paused | paused-auth | cancelled
  let waiters = [];

  function flushWaiters() {
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  }

  return {
    signal: abortController.signal,
    getState() {
      return state;
    },
    pause() {
      if (state === "running") state = "paused";
    },
    pauseForAuth() {
      if (state !== "cancelled") state = "paused-auth";
    },
    resume() {
      if (state === "paused" || state === "paused-auth") {
        state = "running";
        flushWaiters();
      }
    },
    cancel() {
      state = "cancelled";
      abortController.abort();
      flushWaiters();
    },
    async waitWhilePaused() {
      while (state === "paused" || state === "paused-auth") {
        if (abortController.signal.aborted) throw makeCrawlAbortError();
        await new Promise((resolve) => {
          waiters.push(resolve);
        });
      }
      if (state === "cancelled" || abortController.signal.aborted) {
        throw makeCrawlAbortError();
      }
    },
  };
}

async function requestPikPakJsonWithRecovery({
  apiBase,
  url,
  method = "GET",
  body = null,
  expectedStatus = null,
  fetchFn = resolveDefaultFetch(),
  getLocalStorage = () => resolveDefaultStorage("localStorage"),
  getSessionStorage = () => resolveDefaultStorage("sessionStorage"),
  maxRetries = DEFAULT_CRAWL_MAX_RETRIES,
  maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES,
  baseBackoffMs = DEFAULT_CRAWL_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_CRAWL_MAX_BACKOFF_MS,
  sleepFn = defaultCrawlSleep,
  controller = null,
  onRetry = null,
  onAuthPause = null,
} = {}) {
  if (!apiBase) throw new Error("PikPak API call requires a valid apiBase");
  if (typeof fetchFn !== "function") throw new Error("PikPak API call requires fetchFn");

  const activeController = controller || createActionController();
  let attempt = 0;
  let authRetries = 0;

  while (true) {
    await activeController.waitWhilePaused();

    let headers;
    try {
      headers = readAuthHeaders(getLocalStorage(), getSessionStorage());
    } catch (authErr) {
      authRetries += 1;
      if (authRetries > maxAuthRetries) {
        const capErr = new Error(
          `PikPak authentication failed after ${maxAuthRetries} retries (${authErr.message}). Reload PikPak and sign in again.`
        );
        capErr.status = 401;
        capErr.isAuthError = true;
        throw capErr;
      }
      activeController.pauseForAuth();
      if (typeof onAuthPause === "function") {
        onAuthPause({
          reason: "missing-token",
          status: 401,
          message: authErr.message,
        });
      }
      await activeController.waitWhilePaused();
      continue;
    }

    let response;
    try {
      const init = {
        method,
        headers,
        signal: activeController.signal,
      };
      if (body !== null && body !== undefined) {
        init.body = JSON.stringify(body);
      }
      response = await fetchFn(url, init);
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      if (attempt < maxRetries) {
        const waitMs = computeCrawlBackoffMs(attempt, null, baseBackoffMs, maxBackoffMs);
        if (typeof onRetry === "function") {
          onRetry({ attempt: attempt + 1, maxRetries, delayMs: waitMs, status: 0 });
        }
        await sleepFn(waitMs, activeController.signal);
        attempt += 1;
        continue;
      }
      throw err;
    }

    const status = typeof response.status === "number" ? response.status : 0;

    if (status === 429 || (status >= 500 && status < 600)) {
      if (attempt >= maxRetries) {
        const err = new Error(`PikPak API HTTP ${status} after ${maxRetries} retries`);
        err.status = status;
        throw err;
      }
      const retryAfter = readApiHeader(response.headers, "Retry-After");
      const waitMs = computeCrawlBackoffMs(attempt, retryAfter, baseBackoffMs, maxBackoffMs);
      if (typeof onRetry === "function") {
        onRetry({ attempt: attempt + 1, maxRetries, delayMs: waitMs, status });
      }
      await sleepFn(waitMs, activeController.signal);
      attempt += 1;
      continue;
    }

    let payload = null;
    if (typeof response.json === "function") {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    }

    if (isAuthOrCaptchaError(status, payload)) {
      authRetries += 1;
      if (authRetries > maxAuthRetries) {
        const capErr = new Error(
          `PikPak authentication/captcha failed after ${maxAuthRetries} manual retries (HTTP ${status}). Reload PikPak and sign in again.`
        );
        capErr.status = status || 401;
        capErr.isAuthError = true;
        throw capErr;
      }
      activeController.pauseForAuth();
      if (typeof onAuthPause === "function") {
        onAuthPause({
          reason: status === 401 ? "http-401" : "captcha",
          status,
          message:
            (payload && (payload.error_description || payload.error || payload.message)) ||
            `Authentication or captcha challenge (HTTP ${status})`,
        });
      }
      await activeController.waitWhilePaused();
      continue;
    }

    if (response.ok === false || (expectedStatus !== null && status !== expectedStatus)) {
      const err = new Error(
        `PikPak API ${method} failed with HTTP ${status}${
          payload && payload.error ? ` (${payload.error})` : ""
        }`
      );
      err.status = status;
      throw err;
    }

    return payload || {};
  }
}

export async function findOrCreateQuarantineFolder(options = {}) {
  const {
    apiBase,
    name = DEFAULT_QUARANTINE_FOLDER_NAME,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  } = options;

  const targetName = String(name || DEFAULT_QUARANTINE_FOLDER_NAME).trim();
  if (!targetName) throw new Error("Quarantine folder name cannot be empty");

  let pageToken = "";
  while (true) {
    const url = buildListFilesUrl(apiBase, "", pageToken);
    const data = await requestPikPakJsonWithRecovery({
      apiBase,
      url,
      method: "GET",
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      controller,
      onRetry,
      onAuthPause,
    });

    const items = Array.isArray(data.files) ? data.files : [];
    for (const item of items) {
      if (
        item &&
        item.kind === "drive#folder" &&
        item.trashed !== true &&
        item.name === targetName &&
        item.id
      ) {
        return { id: String(item.id), name: targetName, created: false };
      }
    }

    pageToken = typeof data.next_page_token === "string" ? data.next_page_token : "";
    if (!pageToken) break;
  }

  const created = await requestPikPakJsonWithRecovery({
    apiBase,
    url: `${apiBase}/drive/v1/files`,
    method: "POST",
    body: {
      kind: "drive#folder",
      name: targetName,
      parent_id: "",
    },
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  });

  const folderId = String((created && (created.id || (created.file && created.file.id))) || "");
  if (!folderId) {
    throw new Error(`Failed to create quarantine folder '${targetName}': missing folder id`);
  }
  return { id: folderId, name: targetName, created: true };
}

export async function batchMoveFiles(options = {}) {
  const {
    apiBase,
    ids = [],
    targetParentId = "",
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
    onProgress = null,
    onChunkSuccess = null,
  } = options;

  const chunks = chunkIdList(ids, chunkSize);
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const movedIds = [];
  let chunksCompleted = 0;

  if (total === 0) {
    return { movedIds: [], failedIds: [], cancelled: false, total: 0, chunksCompleted: 0 };
  }

  const activeController = controller || createActionController();

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    try {
      await requestPikPakJsonWithRecovery({
        apiBase,
        url: `${apiBase}/drive/v1/files:batchMove`,
        method: "POST",
        body: {
          ids: chunk,
          to: { parent_id: String(targetParentId || "") },
        },
        fetchFn,
        getLocalStorage,
        getSessionStorage,
        maxRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        controller: activeController,
        onRetry,
        onAuthPause,
      });
    } catch (err) {
      const movedSet = new Set(movedIds);
      const failedIds = chunks.flat().filter((id) => !movedSet.has(id));
      if (err && err.name === "AbortError") {
        return {
          movedIds,
          failedIds,
          cancelled: true,
          total,
          chunksCompleted,
        };
      }
      err.movedIds = movedIds.slice();
      err.failedIds = failedIds;
      err.failedChunkIds = chunk.slice();
      throw err;
    }

    movedIds.push(...chunk);
    chunksCompleted += 1;
    if (typeof onChunkSuccess === "function") {
      await onChunkSuccess(chunk.slice(), movedIds.slice());
    }
    if (typeof onProgress === "function") {
      onProgress({
        processed: movedIds.length,
        total,
        chunkIndex: i + 1,
        chunkCount: chunks.length,
      });
    }
  }

  return {
    movedIds,
    failedIds: [],
    cancelled: false,
    total,
    chunksCompleted,
  };
}

export async function batchTrashFiles(options = {}) {
  const {
    apiBase,
    ids = [],
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
    onProgress = null,
    onChunkSuccess = null,
  } = options;

  const chunks = chunkIdList(ids, chunkSize);
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const trashedIds = [];
  let chunksCompleted = 0;

  if (total === 0) {
    return { trashedIds: [], failedIds: [], cancelled: false, total: 0, chunksCompleted: 0 };
  }

  const activeController = controller || createActionController();

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    try {
      await requestPikPakJsonWithRecovery({
        apiBase,
        url: `${apiBase}/drive/v1/files:batchTrash`,
        method: "POST",
        body: { ids: chunk },
        fetchFn,
        getLocalStorage,
        getSessionStorage,
        maxRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        controller: activeController,
        onRetry,
        onAuthPause,
      });
    } catch (err) {
      const trashedSet = new Set(trashedIds);
      const failedIds = chunks.flat().filter((id) => !trashedSet.has(id));
      if (err && err.name === "AbortError") {
        return {
          trashedIds,
          failedIds,
          cancelled: true,
          total,
          chunksCompleted,
        };
      }
      err.trashedIds = trashedIds.slice();
      err.failedIds = failedIds;
      throw err;
    }

    trashedIds.push(...chunk);
    chunksCompleted += 1;
    if (typeof onChunkSuccess === "function") {
      await onChunkSuccess(chunk.slice(), trashedIds.slice());
    }
    if (typeof onProgress === "function") {
      onProgress({
        processed: trashedIds.length,
        total,
        chunkIndex: i + 1,
        chunkCount: chunks.length,
      });
    }
  }

  return {
    trashedIds,
    failedIds: [],
    cancelled: false,
    total,
    chunksCompleted,
  };
}

export function groupReceiptItemsByParent(receipt) {
  const byParent = new Map();
  const items = receipt && Array.isArray(receipt.items) ? receipt.items : [];
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    const parentId = typeof item.original_parent_id === "string" ? item.original_parent_id : "";
    let bucket = byParent.get(parentId);
    if (!bucket) {
      bucket = { parentId, ids: [], items: [] };
      byParent.set(parentId, bucket);
    }
    bucket.ids.push(item.id.trim());
    bucket.items.push(item);
  }
  return Array.from(byParent.values());
}

export async function undoMoveReceipt(options = {}) {
  const {
    apiBase,
    receipt,
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
    onProgress = null,
  } = options;

  const groups = groupReceiptItemsByParent(receipt);
  const total = groups.reduce((sum, g) => sum + g.ids.length, 0);
  const restoredIds = [];
  const failedIds = [];
  const failedGroups = [];
  let groupsCompleted = 0;

  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx];
    const baseDone = restoredIds.length;
    try {
      const res = await batchMoveFiles({
        apiBase,
        ids: group.ids,
        targetParentId: group.parentId,
        chunkSize,
        fetchFn,
        getLocalStorage,
        getSessionStorage,
        maxRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        controller,
        onRetry,
        onAuthPause,
        onProgress(p) {
          if (typeof onProgress === "function") {
            onProgress({
              processed: baseDone + p.processed,
              total,
              groupIndex: gIdx + 1,
              groupCount: groups.length,
            });
          }
        },
      });
      restoredIds.push(...res.movedIds);
      if (res.cancelled) {
        const restoredSet = new Set(restoredIds);
        const remainingIds = groups.flatMap((g) => g.ids).filter((id) => !restoredSet.has(id));
        return {
          restoredIds,
          failedIds: remainingIds,
          failedGroups,
          cancelled: true,
          groupsCompleted,
          total,
        };
      }
      groupsCompleted += 1;
    } catch (err) {
      if (Array.isArray(err.movedIds)) {
        restoredIds.push(...err.movedIds);
      }
      const restoredSet = new Set(restoredIds);
      if (err && err.status === 404) {
        const groupFailed = group.ids.filter((id) => !restoredSet.has(id));
        failedIds.push(...groupFailed);
        failedGroups.push({
          parentId: group.parentId,
          status: 404,
          ids: groupFailed,
          message: err.message || "Original folder not found or trashed (HTTP 404)",
        });
        continue;
      }
      err.restoredIds = restoredIds.slice();
      err.failedIds = groups.flatMap((g) => g.ids).filter((id) => !restoredSet.has(id));
      err.failedGroups = failedGroups.slice();
      throw err;
    }
  }

  return {
    restoredIds,
    failedIds,
    failedGroups,
    cancelled: false,
    groupsCompleted,
    total,
  };
}

function isValidHttpsPreviewUrl(url) {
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

/**
 * Extracts valid https:// stream URLs from a PikPak file detail response
 * (`medias[]` entries first, then `web_content_link`) plus an optional enlarged thumbnail URL.
 */
export function extractPreviewStreamUrls(detail) {
  const raw = detail && typeof detail === "object" ? detail : {};
  const preferredStreams = [];
  const otherStreams = [];
  const seen = new Set();

  const pushStream = (candidate, isPreferred = false) => {
    if (!isValidHttpsPreviewUrl(candidate)) return;
    const clean = candidate.trim();
    if (seen.has(clean)) return;
    seen.add(clean);
    if (isPreferred) {
      preferredStreams.push(clean);
    } else {
      otherStreams.push(clean);
    }
  };

  if (Array.isArray(raw.medias)) {
    for (const media of raw.medias) {
      if (!media || typeof media !== "object") continue;
      const mime = String(media.mime_type || media.video?.mime_type || "").toLowerCase();
      const mediaName = String(media.media_name || "").toLowerCase();
      const isMp4 = mime.includes("mp4") || mediaName.includes("mp4");
      const candidates = [
        media.link && typeof media.link === "object" ? media.link.url : null,
        typeof media.link === "string" ? media.link : null,
        media.url,
        media.video && typeof media.video === "object" ? media.video.url : null,
      ];
      for (const c of candidates) {
        pushStream(c, isMp4);
      }
    }
  }

  pushStream(raw.web_content_link, false);

  const streams = [...preferredStreams, ...otherStreams];
  const thumbnailUrl = isValidHttpsPreviewUrl(raw.thumbnail_link) ? raw.thumbnail_link.trim() : "";

  return {
    streamUrl: streams[0] || "",
    streams,
    thumbnailUrl,
  };
}

/**
 * On-demand single-file detail fetch (`GET /drive/v1/files/<file_id>`) for Quick Video Preview.
 * Uses the standard PikPak fetch + dynamic auth/retry pipeline restricted to ALLOWED_API_HOSTS.
 */
export async function fetchFileDetail(options = {}) {
  const {
    apiBase,
    fileId,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  } = options;

  const cleanBase = typeof apiBase === "string" ? apiBase.trim().replace(/\/+$/, "") : "";
  if (!ALLOWED_API_BASES.has(cleanBase)) {
    throw new Error("fetchFileDetail requires an allowlisted PikPak apiBase");
  }
  const cleanId = typeof fileId === "string" ? fileId.trim() : "";
  if (!cleanId) {
    throw new Error("fetchFileDetail requires a non-empty fileId");
  }

  const url = `${cleanBase}/drive/v1/files/${encodeURIComponent(cleanId)}`;
  const raw = await requestPikPakJsonWithRecovery({
    apiBase: cleanBase,
    url,
    method: "GET",
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  });

  const mediaInfo = extractPreviewStreamUrls(raw);
  return {
    raw,
    file: normalizeFileRecord(raw),
    streamUrl: mediaInfo.streamUrl,
    streams: mediaInfo.streams,
    thumbnailUrl: mediaInfo.thumbnailUrl,
  };
}

/**
 * Live-verifies via PikPak API whether a folder has 0 remaining non-trashed children
 * (omitting phase=PHASE_TYPE_COMPLETE so subfolders and pending downloads count as non-empty).
 * Fail-safe: returns true ONLY on HTTP 200 with Array.isArray(data.files) && data.files.length === 0.
 */
export async function isFolderLiveEmpty(options = {}) {
  const {
    apiBase,
    folderId,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  } = options;

  const cleanBase = typeof apiBase === "string" ? apiBase.trim().replace(/\/+$/, "") : "";
  if (!ALLOWED_API_BASES.has(cleanBase)) return false;

  const cleanId = typeof folderId === "string" ? folderId.trim() : "";
  if (!cleanId) return false;

  const url = `${cleanBase}/drive/v1/files?parent_id=${encodeURIComponent(cleanId)}&limit=1&filters=${encodeURIComponent(LIVE_EMPTY_FOLDER_FILTERS_JSON)}`;

  try {
    const data = await requestPikPakJsonWithRecovery({
      apiBase: cleanBase,
      url,
      method: "GET",
      expectedStatus: 200,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      controller,
      onRetry,
      onAuthPause,
    });
    return Boolean(data && Array.isArray(data.files) && data.files.length === 0);
  } catch {
    return false;
  }
}

/**
 * Checks a list of candidate folder IDs live via PikPak API and partitions them into
 * verified-empty vs non-empty (fail-safe on errors or cancellation).
 */
export async function findEmptyFolderIds(options = {}) {
  const {
    apiBase,
    folderIds = [],
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onProgress = null,
    onRetry,
    onAuthPause,
  } = options;

  const uniqueIds = [];
  const seen = new Set();
  for (const raw of Array.isArray(folderIds) ? folderIds : []) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }

  const activeController = controller || createActionController();
  const emptyIds = [];
  const nonEmptyIds = [];
  let cancelled = false;

  for (let i = 0; i < uniqueIds.length; i += 1) {
    if (activeController.signal.aborted || activeController.getState() === "cancelled") {
      cancelled = true;
      break;
    }
    const folderId = uniqueIds[i];
    if (typeof onProgress === "function") {
      onProgress({
        checked: i,
        total: uniqueIds.length,
        folderId,
        emptyCount: emptyIds.length,
      });
    }
    const empty = await isFolderLiveEmpty({
      apiBase,
      folderId,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      controller: activeController,
      onRetry,
      onAuthPause,
    });
    if (activeController.signal.aborted || activeController.getState() === "cancelled") {
      cancelled = true;
      break;
    }
    if (empty) {
      emptyIds.push(folderId);
    } else {
      nonEmptyIds.push(folderId);
    }
  }

  if (!cancelled && typeof onProgress === "function") {
    onProgress({
      checked: uniqueIds.length,
      total: uniqueIds.length,
      folderId: "",
      emptyCount: emptyIds.length,
    });
  }

  return {
    emptyIds,
    nonEmptyIds,
    checkedCount: emptyIds.length + nonEmptyIds.length,
    total: uniqueIds.length,
    cancelled,
  };
}

/**
 * Paginated direct-child live lister for a single folder:
 * 1) Lists all `trashed: false` + `PHASE_TYPE_COMPLETE` direct child files with full pagination.
 * 2) Runs a separate `trashed: false` (without phase filter) paginated check for subfolders
 *    and any non-trashed items (including pending downloads).
 */
export async function listFolderChildrenLive(options = {}) {
  const {
    apiBase,
    folderId,
    folderPath = "",
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    controller,
    onRetry,
    onAuthPause,
  } = options;

  const cleanBase = typeof apiBase === "string" ? apiBase.trim().replace(/\/+$/, "") : "";
  if (!ALLOWED_API_BASES.has(cleanBase)) {
    throw new Error("listFolderChildrenLive requires an allowlisted PikPak apiBase");
  }
  const cleanId = typeof folderId === "string" ? folderId.trim() : "";
  if (!cleanId) {
    throw new Error("listFolderChildrenLive requires a non-empty folderId");
  }

  const files = [];
  const seenFileIds = new Set();
  const seenFileTokens = new Set();
  let pageToken = "";

  while (true) {
    const url = buildListFilesUrl(cleanBase, cleanId, pageToken);
    const data = await requestPikPakJsonWithRecovery({
      apiBase: cleanBase,
      url,
      method: "GET",
      expectedStatus: 200,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      controller,
      onRetry,
      onAuthPause,
    });

    const items = Array.isArray(data && data.files) ? data.files : [];
    for (const item of items) {
      if (!item || typeof item !== "object" || !item.id) continue;
      if (item.trashed === true) continue;
      if (item.kind === "drive#folder") continue;
      const id = String(item.id).trim();
      if (!id || seenFileIds.has(id)) continue;
      seenFileIds.add(id);
      const norm = normalizeFileRecord(item, folderPath);
      if (!norm.parent_id) norm.parent_id = cleanId;
      files.push(norm);
    }

    const nextToken = typeof data?.next_page_token === "string" ? data.next_page_token : "";
    if (!nextToken || seenFileTokens.has(nextToken)) break;
    seenFileTokens.add(nextToken);
    pageToken = nextToken;
  }

  // Separate check for subfolders and all non-trashed items (omits phase=PHASE_TYPE_COMPLETE)
  const subfolders = [];
  const seenSubfolderIds = new Set();
  const seenNonTrashedIds = new Set();
  const seenAllTokens = new Set();
  let allToken = "";

  while (true) {
    const params = new URLSearchParams();
    params.set("parent_id", cleanId);
    params.set("limit", "100");
    params.set("filters", LIVE_EMPTY_FOLDER_FILTERS_JSON);
    if (allToken) {
      params.set("page_token", allToken);
    }
    const url = `${cleanBase}/drive/v1/files?${params.toString()}`;
    const data = await requestPikPakJsonWithRecovery({
      apiBase: cleanBase,
      url,
      method: "GET",
      expectedStatus: 200,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      controller,
      onRetry,
      onAuthPause,
    });

    const items = Array.isArray(data && data.files) ? data.files : [];
    for (const item of items) {
      if (!item || typeof item !== "object" || !item.id) continue;
      if (item.trashed === true) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      seenNonTrashedIds.add(id);
      if (item.kind === "drive#folder" && !seenSubfolderIds.has(id)) {
        seenSubfolderIds.add(id);
        subfolders.push({
          id,
          parent_id: typeof item.parent_id === "string" && item.parent_id ? item.parent_id : cleanId,
          name: typeof item.name === "string" ? item.name : "",
        });
      }
    }

    const nextToken = typeof data?.next_page_token === "string" ? data.next_page_token : "";
    if (!nextToken || seenAllTokens.has(nextToken)) break;
    seenAllTokens.add(nextToken);
    allToken = nextToken;
  }

  return {
    folderId: cleanId,
    files,
    subfolders,
    hasSubfolders: subfolders.length > 0,
    nonTrashedCount: seenNonTrashedIds.size,
  };
}

/**
 * Recursively scans folders live via PikPak API using `filters={"trashed":{"eq":false}}`
 * (omitting PHASE_TYPE_COMPLETE so pending/downloading items still count as non-empty).
 * Reuses dynamic auth-reader, 429/5xx backoff, auth-pause, and Pause/Cancel controller.
 * Returns an array of completed visited folder nodes:
 *   `{ id, parentId, path, directFileCount, childFolderIds }`.
 */
export async function scanEmptyFoldersLive({
  apiBase,
  rootParentId = "",
  rootPath = "/",
  concurrency = DEFAULT_CONCURRENCY,
  delayMs = DEFAULT_CRAWL_DELAY_MS,
  jitterMs = DEFAULT_CRAWL_JITTER_MS,
  fetchFn = resolveDefaultFetch(),
  getLocalStorage = () => resolveDefaultStorage("localStorage"),
  getSessionStorage = () => resolveDefaultStorage("sessionStorage"),
  maxRetries = DEFAULT_CRAWL_MAX_RETRIES,
  maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES,
  baseBackoffMs = DEFAULT_CRAWL_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_CRAWL_MAX_BACKOFF_MS,
  sleepFn = defaultCrawlSleep,
  randomFn = Math.random,
  controller = null,
  onProgress = null,
  onRetry = null,
  onAuthPause = null,
} = {}) {
  const cleanBase = typeof apiBase === "string" ? apiBase.trim().replace(/\/+$/, "") : "";
  if (!ALLOWED_API_BASES.has(cleanBase)) {
    throw new Error("scanEmptyFoldersLive requires an allowlisted PikPak apiBase");
  }
  if (typeof fetchFn !== "function") {
    throw new Error("scanEmptyFoldersLive requires a fetch implementation");
  }

  const activeController = controller || createActionController();
  const workerLimit = clampConcurrency(concurrency);
  const startParentId = typeof rootParentId === "string" ? rootParentId.trim() : "";
  const rawRootPath = typeof rootPath === "string" ? rootPath.trim() : "/";
  const startPath = !rawRootPath || rawRootPath === "/"
    ? "/"
    : `/${rawRootPath.replace(/^\/+|\/+$/g, "")}`;

  const queue = [{ id: startParentId, parentId: "", path: startPath }];
  const visitedFolders = new Set([startParentId]);
  const nodes = [];

  let foldersChecked = 0;
  let activeWorkers = 0;
  let firstFatalError = null;
  let cancelled = false;
  const idleWaiters = [];

  const emitProgress = () => {
    if (typeof onProgress === "function") {
      onProgress({
        foldersChecked,
        foldersQueued: queue.length,
        activeWorkers,
        nodesVisited: nodes.length,
        state: cancelled ? "cancelled" : activeController.getState(),
      });
    }
  };

  const wakeIdleWorkers = () => {
    while (idleWaiters.length > 0) {
      const fn = idleWaiters.shift();
      fn();
    }
  };

  async function processFolder(folder) {
    const seenNonFolderIds = new Set();
    const seenChildFolderIds = new Set();
    const childFolderIds = [];
    const seenTokens = new Set();
    let pageToken = "";

    while (true) {
      await activeController.waitWhilePaused();

      const params = new URLSearchParams();
      params.set("parent_id", folder.id);
      params.set("limit", "100");
      params.set("filters", LIVE_EMPTY_FOLDER_FILTERS_JSON);
      if (pageToken) {
        params.set("page_token", pageToken);
      }
      const url = `${cleanBase}/drive/v1/files?${params.toString()}`;

      const data = await requestPikPakJsonWithRecovery({
        apiBase: cleanBase,
        url,
        method: "GET",
        expectedStatus: 200,
        fetchFn,
        getLocalStorage,
        getSessionStorage,
        maxRetries,
        maxAuthRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        controller: activeController,
        onRetry,
        onAuthPause,
      });

      const items = Array.isArray(data && data.files) ? data.files : [];
      for (const item of items) {
        if (!item || typeof item !== "object" || !item.id) continue;
        if (item.trashed === true) continue;
        const itemId = String(item.id).trim();
        if (!itemId) continue;

        if (item.kind === "drive#folder") {
          if (!seenChildFolderIds.has(itemId)) {
            seenChildFolderIds.add(itemId);
            childFolderIds.push(itemId);
          }
          if (!visitedFolders.has(itemId)) {
            visitedFolders.add(itemId);
            const itemName = typeof item.name === "string" ? item.name : itemId;
            const subPath =
              folder.path && folder.path !== "/"
                ? `${folder.path}/${itemName}`
                : `/${itemName}`;
            queue.push({ id: itemId, parentId: folder.id, path: subPath });
            wakeIdleWorkers();
          }
        } else {
          seenNonFolderIds.add(itemId);
        }
      }

      const nextToken = typeof data?.next_page_token === "string" ? data.next_page_token : "";
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;

      const waitMs = delayMs + Math.floor(randomFn() * Math.max(0, jitterMs));
      if (waitMs > 0) {
        await sleepFn(waitMs, activeController.signal);
      }
    }

    // Only commit completed folder nodes so cancelled/partial listings never look falsely empty
    nodes.push({
      id: folder.id,
      parentId: folder.parentId,
      path: folder.path,
      directFileCount: seenNonFolderIds.size,
      childFolderIds,
    });
  }

  async function workerLoop() {
    while (true) {
      if (
        firstFatalError ||
        cancelled ||
        activeController.signal.aborted ||
        activeController.getState() === "cancelled"
      ) {
        cancelled = cancelled || activeController.signal.aborted || activeController.getState() === "cancelled";
        return;
      }

      try {
        await activeController.waitWhilePaused();
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          wakeIdleWorkers();
          return;
        }
        throw err;
      }

      if (queue.length === 0) {
        if (activeWorkers === 0) return;
        await new Promise((resolve) => {
          idleWaiters.push(resolve);
        });
        continue;
      }

      const folder = queue.shift();
      activeWorkers += 1;
      emitProgress();

      try {
        await processFolder(folder);
        foldersChecked += 1;
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
        } else if (!firstFatalError) {
          firstFatalError = err;
          activeController.cancel();
        }
        wakeIdleWorkers();
        return;
      } finally {
        activeWorkers -= 1;
        emitProgress();
        if (queue.length === 0 && activeWorkers === 0) {
          wakeIdleWorkers();
        }
      }

      const waitMs = delayMs + Math.floor(randomFn() * Math.max(0, jitterMs));
      if (waitMs > 0 && queue.length > 0 && !firstFatalError && !cancelled) {
        try {
          await sleepFn(waitMs, activeController.signal);
        } catch (err) {
          if (err && err.name === "AbortError") {
            cancelled = true;
            wakeIdleWorkers();
            return;
          }
        }
      }
    }
  }

  const workers = Array.from({ length: workerLimit }, () => workerLoop());
  await Promise.all(workers);

  if (firstFatalError) {
    throw firstFatalError;
  }

  emitProgress();
  Object.defineProperty(nodes, "cancelled", {
    value: cancelled,
    enumerable: false,
    configurable: true,
  });
  return nodes;
}
