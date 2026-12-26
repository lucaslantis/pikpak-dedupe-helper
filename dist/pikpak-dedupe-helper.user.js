// ==UserScript==
// @name         PikPak Dedupe Helper
// @namespace    local.pikpak.dedupe.helper
// @version      2.4.0
// @description  Smart Video Deduplicator v2.4.0: 4-tier duplicate detection (Exact GCID, Visual dHash, Duration, Name), Folder-Level Overlap (Partial mode, live-verified Merge B->A / A->B, Batch Clean 100% Folder B with anti-chain keeper pinning), live Check Empty Folders scanner & cleaner, opt-in Receipt JSON auto-download, Protected Folders Whitelist, persistent Not a Duplicate (Dismiss Group), Keep-1 with All-Copies Lock, Quarantine batchMove with 1-Click Undo, chunked batchTrash, and Quick Video Preview.
// @match        https://mypikpak.com/*
// @match        https://mypikpak.net/*
// @match        https://pikpak.me/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  // === MODULE: src/api.js ===
  const ALLOWED_API_HOSTS = new Map([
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

  const MIN_CONCURRENCY = 2;
  const MAX_CONCURRENCY = 4;
  const DEFAULT_CONCURRENCY = 3;
  const DEFAULT_CRAWL_DELAY_MS = 200;
  const DEFAULT_CRAWL_JITTER_MS = 120;
  const DEFAULT_CRAWL_MAX_RETRIES = 4;
  const DEFAULT_MAX_AUTH_RETRIES = 5;
  const DEFAULT_CRAWL_BASE_BACKOFF_MS = 1000;
  const DEFAULT_CRAWL_MAX_BACKOFF_MS = 30000;

  const LIST_FILTERS_JSON = JSON.stringify({
    phase: { eq: "PHASE_TYPE_COMPLETE" },
    trashed: { eq: false },
  });

  const LIVE_EMPTY_FOLDER_FILTERS_JSON = JSON.stringify({
    trashed: { eq: false },
  });

  function resolveApiBase(hostname) {
    if (typeof hostname !== "string" || !hostname) return null;
    return ALLOWED_API_HOSTS.get(hostname.trim().toLowerCase()) || null;
  }

  function clampConcurrency(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return DEFAULT_CONCURRENCY;
    return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(num)));
  }

  function detectCurrentFolderId(locationLike) {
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

  function readAuthHeaders(primaryStorage, fallbackStorage) {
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

  function buildListFilesUrl(apiBase, parentId = "", pageToken = "") {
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

  function isAuthOrCaptchaError(status, payload) {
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

  function computeCrawlBackoffMs(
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

  function normalizeFileRecord(raw, parentPath = "") {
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

  function createCrawler(options = {}) {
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

  const DEFAULT_BATCH_CHUNK_SIZE = 50;
  const DEFAULT_QUARANTINE_FOLDER_NAME = "_Duplicates_Review";

  function chunkIdList(ids, chunkSize = DEFAULT_BATCH_CHUNK_SIZE) {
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

  function createActionController() {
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

  async function findOrCreateQuarantineFolder(options = {}) {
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

  async function batchMoveFiles(options = {}) {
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

  async function batchTrashFiles(options = {}) {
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

  function groupReceiptItemsByParent(receipt) {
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

  async function undoMoveReceipt(options = {}) {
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
  function extractPreviewStreamUrls(detail) {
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
  async function fetchFileDetail(options = {}) {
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
  async function isFolderLiveEmpty(options = {}) {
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
  async function findEmptyFolderIds(options = {}) {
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
  async function listFolderChildrenLive(options = {}) {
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
  async function scanEmptyFoldersLive({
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

  // === MODULE: src/cache-db.js ===
  const CACHE_DB_NAME = "PikPakDedupeCacheDB";
  const CACHE_DB_VERSION = 2;
  const CACHE_SCHEMA_VERSION = 1;

  const FILE_RECORD_FIELDS = [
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

  function sanitizeDismissedGroupEntries(list) {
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

  function sanitizeFileRecord(raw) {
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
  function mergeFileRecord(existing, incoming) {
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

  function buildCacheExport({ files = [], meta = {}, exportedAt = new Date().toISOString() } = {}) {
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

  function validateAndParseCacheImport(input) {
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

  function buildMoveReceipt({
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

  function filterReceiptToMovedIds(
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

  function createCacheDb({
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
  function createMemoryCacheDb() {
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

  // === MODULE: src/dedupe-dhash.js ===
  const DHASH_PRESET_THRESHOLDS = {
    strict: 4,
    balanced: 7,
    loose: 10,
  };

  const DHASH_MAX_THRESHOLD = 16;
  const DHASH_DEFAULT_CONCURRENCY = 3;
  const DHASH_MAX_CONCURRENCY = 3;
  const DHASH_DEFAULT_TIMEOUT_MS = 15000;

  const DHASH_VIDEO_EXTENSIONS = new Set([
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

  function normalizeDHashHex(hex) {
    if (typeof hex !== "string") return null;
    const clean = hex.trim().toLowerCase();
    return DHASH_HEX_REGEX.test(clean) ? clean : null;
  }

  function isDegenerateDHash(hex) {
    const clean = normalizeDHashHex(hex);
    if (!clean) return true;
    return clean === "0000000000000000" || clean === "ffffffffffffffff";
  }

  function isValidHttpsThumbUrl(url) {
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

  function isVideoFileRecord(file) {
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

  function rgbaToGrayscale9x8(rgbaData) {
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
  function computeDHashFromGrayscale9x8(pixels72) {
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
  function hammingDistanceHex64(hexA, hexB) {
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

  function isDurationProximityCompatible(durA, durB) {
    const a = dhashNormalizeDurationSec(durA);
    const b = dhashNormalizeDurationSec(durB);
    if (a === null || b === null) return true;
    const maxDur = Math.max(a, b);
    return Math.abs(a - b) <= Math.max(5, 0.05 * maxDur) + 1e-9;
  }

  function resolveDHashThreshold(preset = "balanced", manualThreshold = null) {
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
  function groupVisualDuplicates(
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
  function fetchThumbnailBlobViaGM({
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

  async function decodeBlobToDHash(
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

  function createThumbnailHasher(options = {}) {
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

  // === MODULE: src/dedupe-folders.js ===
  const FOLDER_OVERLAP_THRESHOLDS = {
    strict: 0.9,
    balanced: 0.75,
    loose: 0.6,
  };

  const FOLDER_PARTIAL_MODE = {
    minContainment: 0.25,
    minSharedCount: 3,
  };

  /**
   * Returns canonical "hash::size" key for exact content matching, or "" if
   * hash is empty or size is invalid.
   */
  function getExactContentKey(file) {
    if (!file || typeof file !== "object") return "";
    const hash = typeof file.hash === "string" ? file.hash.trim().toLowerCase() : "";
    const size = Number(file.size);
    if (!hash || !Number.isFinite(size) || size < 0) return "";
    return `${hash}::${Math.floor(size)}`;
  }

  /**
   * Normalizes a folder or file path to POSIX forward slashes with a leading slash
   * and no trailing slash (except root "/"). Returns "" for empty input.
   */
  function normalizeFolderPath(rawPath) {
    if (typeof rawPath !== "string") return "";
    let s = rawPath.trim().replace(/\\+/g, "/");
    if (!s) return "";
    s = s.replace(/\/+/g, "/");
    if (!s.startsWith("/")) {
      s = `/${s}`;
    }
    if (s.length > 1 && s.endsWith("/")) {
      s = s.replace(/\/+$/g, "");
    }
    return s || "/";
  }

  /**
   * Normalizes a Protected Folder prefix and explicitly rejects bare root "/"
   * so users cannot accidentally lock their entire drive or create "//" prefixes.
   */
  function normalizeProtectedFolderPrefix(rawPath) {
    const norm = normalizeFolderPath(rawPath);
    if (!norm || norm === "/") return "";
    return norm;
  }

  /**
   * Extracts the normalized parent folder path from a file record or full file path.
   */
  function extractItemFolderPath(itemOrPath) {
    const raw =
      typeof itemOrPath === "string"
        ? itemOrPath
        : itemOrPath && typeof itemOrPath.path === "string"
        ? itemOrPath.path
        : "";
    const norm = normalizeFolderPath(raw);
    if (!norm || norm === "/") return "/";
    const lastSlash = norm.lastIndexOf("/");
    return lastSlash > 0 ? norm.slice(0, lastSlash) : "/";
  }

  /**
   * Normalizes and deduplicates an array of protected folder prefixes,
   * rejecting empty strings and bare root "/".
   */
  function normalizeProtectedFolders(list) {
    const input = Array.isArray(list) ? list : typeof list === "string" ? [list] : [];
    const seenLower = new Set();
    const out = [];

    for (const raw of input) {
      const clean = normalizeProtectedFolderPrefix(raw);
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (seenLower.has(lower)) continue;
      seenLower.add(lower);
      out.push(clean);
    }

    return out;
  }

  /**
   * Path-segment-safe protected folder check:
   * "/Fav" matches "/Fav", "/Fav/clip.mp4", and "/Fav/sub/a.mp4",
   * but NEVER matches "/Favorites/clip.mp4". Bare "/" prefixes are ignored.
   */
  function isPathProtected(targetPathOrItem, protectedFolders) {
    if (!protectedFolders) return false;
    const prefixes = Array.isArray(protectedFolders)
      ? protectedFolders
      : protectedFolders instanceof Set
      ? Array.from(protectedFolders)
      : [];
    if (prefixes.length === 0) return false;

    const rawTarget =
      typeof targetPathOrItem === "string"
        ? targetPathOrItem
        : targetPathOrItem && typeof targetPathOrItem.path === "string"
        ? targetPathOrItem.path
        : "";
    const normTarget = normalizeFolderPath(rawTarget);
    if (!normTarget) return false;
    const targetLower = normTarget.toLowerCase();

    for (const rawPrefix of prefixes) {
      const cleanPrefix = normalizeProtectedFolderPrefix(rawPrefix);
      if (!cleanPrefix) continue;
      const prefixLower = cleanPrefix.toLowerCase();
      if (targetLower === prefixLower || targetLower.startsWith(`${prefixLower}/`)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Returns true if one folder path is a strict ancestor or descendant of the other.
   * Equal paths (e.g. two distinct sibling folders with the same display name) return false.
   */
  function isAncestorOrDescendantFolder(pathA, pathB) {
    const a = normalizeFolderPath(pathA).toLowerCase();
    const b = normalizeFolderPath(pathB).toLowerCase();
    if (!a || !b || a === b) return false;
    if (a === "/" || b === "/") return true;
    return b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
  }

  function isFolderFileInQuarantine(file, quarantinePrefixLower, excludedParentSet) {
    if (file.parent_id && excludedParentSet.has(file.parent_id)) {
      return true;
    }
    if (quarantinePrefixLower && typeof file.path === "string") {
      const lowerPath = normalizeFolderPath(file.path).toLowerCase();
      if (
        lowerPath === quarantinePrefixLower.slice(0, -1) ||
        lowerPath.startsWith(quarantinePrefixLower)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Folder-Level Duplicate Detection:
   * Groups non-trashed, non-quarantined files by folder (parent_id + folder path),
   * skips folders with < 2 non-empty hashed files, excludes ancestor-descendant pairs,
   * and computes Jaccard + Containment similarity over unique child GCID hash sets.
   */
  function detectFolderDuplicates(
    files,
    {
      preset = "balanced",
      threshold = null,
      folderSensitivity = "preset",
      quarantineFolderName = "_Duplicates_Review",
      excludeParentIds = [],
    } = {}
  ) {
    const isPartialMode = folderSensitivity === "partial" || preset === "partial";
    const activeThreshold =
      typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0 && threshold <= 1
        ? threshold
        : isPartialMode
        ? FOLDER_PARTIAL_MODE.minContainment
        : FOLDER_OVERLAP_THRESHOLDS[preset] ?? FOLDER_OVERLAP_THRESHOLDS.balanced;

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

    const folderMap = new Map();

    for (const file of Array.isArray(files) ? files : []) {
      if (!file || typeof file !== "object" || typeof file.id !== "string" || !file.id) continue;
      if (file.trashed === true) continue;
      if (isFolderFileInQuarantine(file, quarantinePrefixLower, excludedParentSet)) continue;

      const parentId = typeof file.parent_id === "string" ? file.parent_id.trim() : "";
      const folderPath = extractItemFolderPath(file);
      const folderKey = `${parentId}::${folderPath}`;

      let entry = folderMap.get(folderKey);
      if (!entry) {
        entry = {
          key: folderKey,
          parentId,
          path: folderPath,
          files: [],
          hashedFiles: [],
          hashSet: new Set(),
          filesByHash: new Map(),
          exactKeySet: new Set(),
          filesByExactKey: new Map(),
          totalBytes: 0,
        };
        folderMap.set(folderKey, entry);
      }

      const sz = Math.max(0, Number(file.size) || 0);
      entry.files.push(file);
      entry.totalBytes += sz;

      const hash = typeof file.hash === "string" ? file.hash.trim().toLowerCase() : "";
      if (hash) {
        entry.hashedFiles.push(file);
        entry.hashSet.add(hash);
        let list = entry.filesByHash.get(hash);
        if (!list) {
          list = [];
          entry.filesByHash.set(hash, list);
        }
        list.push(file);

        const exactKey = getExactContentKey(file);
        if (exactKey) {
          entry.exactKeySet.add(exactKey);
          let exactList = entry.filesByExactKey.get(exactKey);
          if (!exactList) {
            exactList = [];
            entry.filesByExactKey.set(exactKey, exactList);
          }
          exactList.push(file);
        }
      }
    }

    // Keep only folders with >= 2 non-empty hashed files
    const eligibleFolders = [];
    for (const entry of folderMap.values()) {
      if (entry.hashedFiles.length >= 2 && entry.hashSet.size > 0) {
        eligibleFolders.push(entry);
      }
    }

    if (eligibleFolders.length < 2) return [];

    // Deterministic ordering for reproducible pair keys
    eligibleFolders.sort((a, b) => a.path.localeCompare(b.path) || a.parentId.localeCompare(b.parentId));

    // Inverted index: hash -> folder indices sharing that hash
    const hashToFolders = new Map();
    for (let i = 0; i < eligibleFolders.length; i += 1) {
      for (const h of eligibleFolders[i].hashSet) {
        let list = hashToFolders.get(h);
        if (!list) {
          list = [];
          hashToFolders.set(h, list);
        }
        list.push(i);
      }
    }

    // Collect candidate pairs that share at least 1 hash
    // Skip hyper-common boilerplate hashes (> 200 folders) to prevent O(F^2) Map blowup
    const MAX_FOLDERS_PER_HASH = 200;
    const pairIntersection = new Map();
    const folderCount = eligibleFolders.length;
    for (const indices of hashToFolders.values()) {
      if (indices.length < 2 || indices.length > MAX_FOLDERS_PER_HASH) continue;
      for (let a = 0; a < indices.length; a += 1) {
        const i = indices[a];
        for (let b = a + 1; b < indices.length; b += 1) {
          const j = indices[b];
          const pairCode = i * folderCount + j;
          pairIntersection.set(pairCode, (pairIntersection.get(pairCode) || 0) + 1);
        }
      }
    }

    const results = [];
    for (const [pairCode, intersectionCount] of pairIntersection.entries()) {
      const i = Math.floor(pairCode / folderCount);
      const j = pairCode % folderCount;
      const f1 = eligibleFolders[i];
      const f2 = eligibleFolders[j];

      // Never flag a parent folder and its own subfolder as duplicate folders
      if (isAncestorOrDescendantFolder(f1.path, f2.path)) continue;

      const size1 = f1.hashSet.size;
      const size2 = f2.hashSet.size;
      const unionCount = size1 + size2 - intersectionCount;
      const minSize = Math.min(size1, size2);
      if (unionCount <= 0 || minSize <= 0) continue;

      let jaccard = intersectionCount / unionCount;
      let containment = intersectionCount / minSize;
      let score = Math.max(jaccard, containment);
      let effectiveSharedCount = intersectionCount;

      if (isPartialMode) {
        const exactSize1 = f1.exactKeySet.size;
        const exactSize2 = f2.exactKeySet.size;
        const exactMinSize = Math.min(exactSize1, exactSize2);
        if (exactMinSize < FOLDER_PARTIAL_MODE.minSharedCount) continue;

        const smallerExact = exactSize1 <= exactSize2 ? f1.exactKeySet : f2.exactKeySet;
        const largerExact = smallerExact === f1.exactKeySet ? f2.exactKeySet : f1.exactKeySet;
        let sharedExactCount = 0;
        for (const ek of smallerExact) {
          if (largerExact.has(ek)) sharedExactCount += 1;
        }
        if (sharedExactCount < FOLDER_PARTIAL_MODE.minSharedCount) continue;
        const exactUnion = exactSize1 + exactSize2 - sharedExactCount;
        if (exactUnion <= 0) continue;
        containment = sharedExactCount / exactMinSize;
        jaccard = sharedExactCount / exactUnion;
        score = Math.max(jaccard, containment);
        effectiveSharedCount = sharedExactCount;
        if (containment + 1e-9 < activeThreshold) continue;
      } else if (score + 1e-9 < activeThreshold) {
        continue;
      }

      // Order Folder A as primary/larger reference, Folder B as subset/redundant target
      let primary = f1;
      let secondary = f2;
      const f2ShouldBePrimary =
        f2.hashSet.size > f1.hashSet.size ||
        (f2.hashSet.size === f1.hashSet.size && f2.totalBytes > f1.totalBytes) ||
        (f2.hashSet.size === f1.hashSet.size &&
          f2.totalBytes === f1.totalBytes &&
          f2.path.length < f1.path.length);
      if (f2ShouldBePrimary) {
        primary = f2;
        secondary = f1;
      }

      const sharedHashes = [];
      const sharedFilesA = [];
      const sharedFilesB = [];
      let recoverableBytes = 0;

      if (isPartialMode) {
        const smallerExact =
          primary.exactKeySet.size <= secondary.exactKeySet.size
            ? primary.exactKeySet
            : secondary.exactKeySet;
        const largerExact =
          smallerExact === primary.exactKeySet ? secondary.exactKeySet : primary.exactKeySet;
        for (const ek of smallerExact) {
          if (!largerExact.has(ek)) continue;
          const hashPart = ek.slice(0, ek.indexOf("::"));
          if (hashPart) sharedHashes.push(hashPart);
          const listA = primary.filesByExactKey.get(ek) || [];
          const listB = secondary.filesByExactKey.get(ek) || [];
          for (const item of listA) sharedFilesA.push(item);
          for (const item of listB) {
            sharedFilesB.push(item);
            recoverableBytes += Math.max(0, Number(item.size) || 0);
          }
        }
      } else {
        const smallerHashSet =
          primary.hashSet.size <= secondary.hashSet.size ? primary.hashSet : secondary.hashSet;
        const largerHashSet = smallerHashSet === primary.hashSet ? secondary.hashSet : primary.hashSet;

        for (const h of smallerHashSet) {
          if (!largerHashSet.has(h)) continue;
          sharedHashes.push(h);
          const listA = primary.filesByHash.get(h) || [];
          const listB = secondary.filesByHash.get(h) || [];
          for (const item of listA) sharedFilesA.push(item);
          for (const item of listB) {
            sharedFilesB.push(item);
            recoverableBytes += Math.max(0, Number(item.size) || 0);
          }
        }
      }

      sharedHashes.sort();
      const sortBySizeDesc = (a, b) =>
        (Number(b.size) || 0) - (Number(a.size) || 0) || String(a.id).localeCompare(String(b.id));
      sharedFilesA.sort(sortBySizeDesc);
      sharedFilesB.sort(sortBySizeDesc);

      results.push({
        key: `folder:${primary.key}::${secondary.key}`,
        tier: "folders",
        label: `${primary.path} ↔ ${secondary.path}`,
        folderA: {
          key: primary.key,
          parentId: primary.parentId,
          path: primary.path,
          fileCount: primary.files.length,
          hashedFileCount: primary.hashedFiles.length,
          uniqueHashCount: primary.hashSet.size,
          totalBytes: primary.totalBytes,
        },
        folderB: {
          key: secondary.key,
          parentId: secondary.parentId,
          path: secondary.path,
          fileCount: secondary.files.length,
          hashedFileCount: secondary.hashedFiles.length,
          uniqueHashCount: secondary.hashSet.size,
          totalBytes: secondary.totalBytes,
        },
        sharedHashCount: effectiveSharedCount,
        sharedHashes,
        sharedFilesA,
        sharedFilesB,
        jaccard,
        containment,
        score,
        count: sharedFilesB.length,
        recoverableBytes,
      });
    }

    results.sort(
      (a, b) =>
        b.recoverableBytes - a.recoverableBytes ||
        b.score - a.score ||
        b.sharedHashCount - a.sharedHashCount ||
        a.key.localeCompare(b.key)
    );

    return results;
  }

  /**
   * Validates whether merging `sourceFolder` -> `targetFolder` is allowed.
   * Blocks if either folder is missing a valid parentId, is root "/", is inside
   * the quarantine folder (by ID or path), if source is protected, or if the
   * folders are ancestor/descendant or identical.
   */
  function validateFolderMergeTargets(
    sourceFolder,
    targetFolder,
    {
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = "_Duplicates_Review",
    } = {}
  ) {
    if (!sourceFolder || typeof sourceFolder !== "object") {
      return { ok: false, reason: "Invalid source folder." };
    }
    if (!targetFolder || typeof targetFolder !== "object") {
      return { ok: false, reason: "Invalid target folder." };
    }

    const sourceParentId =
      typeof sourceFolder.parentId === "string" ? sourceFolder.parentId.trim() : "";
    const targetParentId =
      typeof targetFolder.parentId === "string" ? targetFolder.parentId.trim() : "";

    if (!sourceParentId) {
      return { ok: false, reason: "Cannot merge: source folder is missing a valid PikPak folder ID." };
    }
    if (!targetParentId) {
      return { ok: false, reason: "Cannot merge: target folder is missing a valid PikPak folder ID." };
    }
    if (sourceParentId === targetParentId) {
      return { ok: false, reason: "Cannot merge a folder into itself." };
    }

    const sourcePath = normalizeFolderPath(sourceFolder.path);
    const targetPath = normalizeFolderPath(targetFolder.path);

    if (!sourcePath || sourcePath === "/") {
      return { ok: false, reason: "Cannot merge: source folder cannot be root '/'." };
    }
    if (!targetPath || targetPath === "/") {
      return { ok: false, reason: "Cannot merge: target folder cannot be root '/'." };
    }

    const cleanQuarantineId =
      typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    const quarantinePrefix = normalizeProtectedFolderPrefix(
      quarantineFolderName || "_Duplicates_Review"
    );

    if (
      (cleanQuarantineId && sourceParentId === cleanQuarantineId) ||
      (quarantinePrefix && isPathProtected(sourcePath, [quarantinePrefix]))
    ) {
      return {
        ok: false,
        reason: `Cannot merge: source folder "${sourcePath}" is inside the Quarantine folder.`,
      };
    }
    if (
      (cleanQuarantineId && targetParentId === cleanQuarantineId) ||
      (quarantinePrefix && isPathProtected(targetPath, [quarantinePrefix]))
    ) {
      return {
        ok: false,
        reason: `Cannot merge: target folder "${targetPath}" is inside the Quarantine folder.`,
      };
    }

    if (isPathProtected(sourcePath, protectedFolders)) {
      return {
        ok: false,
        reason: `Blocked: source folder "${sourcePath}" is a Protected Folder. Remove it from Protected Folders first.`,
      };
    }

    if (isAncestorOrDescendantFolder(sourcePath, targetPath)) {
      return {
        ok: false,
        reason: `Cannot merge ancestor/descendant folders ("${sourcePath}" and "${targetPath}").`,
      };
    }

    return {
      ok: true,
      reason: "",
      sourceFolder: { parentId: sourceParentId, path: sourcePath },
      targetFolder: { parentId: targetParentId, path: targetPath },
    };
  }

  /**
   * Pure folder-merge planner:
   * - Direct child files only (`parent_id === folder.parentId`); never moves or trashes subfolders.
   * - Shared = exact non-empty `hash + size` match between source and target.
   * - Everything else (including unhashed files & subtitles) is unique.
   * - Classifies source files into `toMove`, `toQuarantine`, and `conflicts`
   *   (case-insensitive filename collision with different content in target — left untouched in source).
   */
  function buildFolderMergePlan({
    sourceFolder,
    targetFolder,
    files = null,
    sourceFiles = null,
    targetFiles = null,
    protectedFolders = [],
    quarantineFolderId = "",
    quarantineFolderName = "_Duplicates_Review",
  } = {}) {
    const guard = validateFolderMergeTargets(sourceFolder, targetFolder, {
      protectedFolders,
      quarantineFolderId,
      quarantineFolderName,
    });

    if (!guard.ok) {
      return {
        ok: false,
        reason: guard.reason,
        sourceFolder: sourceFolder
          ? {
              parentId: typeof sourceFolder.parentId === "string" ? sourceFolder.parentId.trim() : "",
              path: normalizeFolderPath(sourceFolder.path),
            }
          : { parentId: "", path: "" },
        targetFolder: targetFolder
          ? {
              parentId: typeof targetFolder.parentId === "string" ? targetFolder.parentId.trim() : "",
              path: normalizeFolderPath(targetFolder.path),
            }
          : { parentId: "", path: "" },
        toMove: [],
        toQuarantine: [],
        conflicts: [],
        toMoveIds: [],
        toQuarantineIds: [],
        conflictIds: [],
        totalMoveBytes: 0,
        totalQuarantineBytes: 0,
      };
    }

    const { parentId: srcPid } = guard.sourceFolder;
    const { parentId: tgtPid } = guard.targetFolder;

    const rawSourceList = Array.isArray(sourceFiles)
      ? sourceFiles
      : Array.isArray(files)
      ? files
      : [];
    const rawTargetList = Array.isArray(targetFiles)
      ? targetFiles
      : Array.isArray(files)
      ? files
      : [];

    const isDirectChildFile = (f, expectedParentId) =>
      Boolean(
        f &&
          typeof f === "object" &&
          typeof f.id === "string" &&
          f.id.trim() &&
          f.trashed !== true &&
          f.kind !== "drive#folder" &&
          typeof f.parent_id === "string" &&
          f.parent_id.trim() === expectedParentId
      );

    const directSourceFiles = [];
    const seenSourceIds = new Set();
    for (const f of rawSourceList) {
      if (!isDirectChildFile(f, srcPid)) continue;
      const id = f.id.trim();
      if (seenSourceIds.has(id)) continue;
      seenSourceIds.add(id);
      directSourceFiles.push(f);
    }

    const directTargetFiles = [];
    const seenTargetIds = new Set();
    for (const f of rawTargetList) {
      if (!isDirectChildFile(f, tgtPid)) continue;
      const id = f.id.trim();
      if (seenTargetIds.has(id)) continue;
      seenTargetIds.add(id);
      directTargetFiles.push(f);
    }

    const targetByContentKey = new Map();
    const targetLowerNames = new Set();

    for (const tf of directTargetFiles) {
      const contentKey = getExactContentKey(tf);
      if (contentKey) {
        let idSet = targetByContentKey.get(contentKey);
        if (!idSet) {
          idSet = new Set();
          targetByContentKey.set(contentKey, idSet);
        }
        idSet.add(tf.id.trim());
      }
      const lowerName = typeof tf.name === "string" ? tf.name.trim().toLowerCase() : "";
      if (lowerName) {
        targetLowerNames.add(lowerName);
      }
    }

    const sortFilesDeterministically = (a, b) =>
      String(a.name || "").localeCompare(String(b.name || "")) ||
      String(a.id || "").localeCompare(String(b.id || ""));
    directSourceFiles.sort(sortFilesDeterministically);

    const toMove = [];
    const toQuarantine = [];
    const conflicts = [];
    let totalMoveBytes = 0;
    let totalQuarantineBytes = 0;

    for (const sf of directSourceFiles) {
      const srcId = sf.id.trim();
      const contentKey = getExactContentKey(sf);
      let hasTargetExactMatch = false;
      if (contentKey && targetByContentKey.has(contentKey)) {
        const targetIds = targetByContentKey.get(contentKey);
        for (const tid of targetIds) {
          if (tid !== srcId) {
            hasTargetExactMatch = true;
            break;
          }
        }
      }

      if (hasTargetExactMatch) {
        toQuarantine.push(sf);
        totalQuarantineBytes += Math.max(0, Number(sf.size) || 0);
        continue;
      }

      const lowerName = typeof sf.name === "string" ? sf.name.trim().toLowerCase() : "";
      if (lowerName && targetLowerNames.has(lowerName)) {
        conflicts.push(sf);
      } else {
        toMove.push(sf);
        totalMoveBytes += Math.max(0, Number(sf.size) || 0);
      }
    }

    const toMoveIds = toMove.map((f) => f.id.trim()).sort();
    const toQuarantineIds = toQuarantine.map((f) => f.id.trim()).sort();
    const conflictIds = conflicts.map((f) => f.id.trim()).sort();

    return {
      ok: true,
      reason: "",
      sourceFolder: guard.sourceFolder,
      targetFolder: guard.targetFolder,
      toMove,
      toQuarantine,
      conflicts,
      toMoveIds,
      toQuarantineIds,
      conflictIds,
      totalMoveBytes,
      totalQuarantineBytes,
    };
  }

  function areSortedStringArraysEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * Compares two merge plans by their sorted `{ toMoveIds, toQuarantineIds, conflictIds }` sets.
   */
  function areFolderMergePlansEqual(planA, planB) {
    if (!planA || !planB || !planA.ok || !planB.ok) return false;
    const moveA = Array.isArray(planA.toMoveIds)
      ? planA.toMoveIds.slice().sort()
      : (Array.isArray(planA.toMove) ? planA.toMove.map((f) => f.id.trim()) : []).sort();
    const moveB = Array.isArray(planB.toMoveIds)
      ? planB.toMoveIds.slice().sort()
      : (Array.isArray(planB.toMove) ? planB.toMove.map((f) => f.id.trim()) : []).sort();
    const quarA = Array.isArray(planA.toQuarantineIds)
      ? planA.toQuarantineIds.slice().sort()
      : (Array.isArray(planA.toQuarantine) ? planA.toQuarantine.map((f) => f.id.trim()) : []).sort();
    const quarB = Array.isArray(planB.toQuarantineIds)
      ? planB.toQuarantineIds.slice().sort()
      : (Array.isArray(planB.toQuarantine) ? planB.toQuarantine.map((f) => f.id.trim()) : []).sort();
    const confA = Array.isArray(planA.conflictIds)
      ? planA.conflictIds.slice().sort()
      : (Array.isArray(planA.conflicts) ? planA.conflicts.map((f) => f.id.trim()) : []).sort();
    const confB = Array.isArray(planB.conflictIds)
      ? planB.conflictIds.slice().sort()
      : (Array.isArray(planB.conflicts) ? planB.conflicts.map((f) => f.id.trim()) : []).sort();

    return (
      areSortedStringArraysEqual(moveA, moveB) &&
      areSortedStringArraysEqual(quarA, quarB) &&
      areSortedStringArraysEqual(confA, confB)
    );
  }

  /**
   * Pure planner for "Batch Clean 100% Folder B":
   * - Qualifies cards where containment >= 0.999999, folderB.fileCount > 0, and
   *   (sharedFilesB || []).length === folderB.fileCount (0 unique/unhashed cached files in B).
   * - When `requireExactJaccard` is true, also requires jaccard >= 0.999999.
   * - Excludes protected B, root "/" folders, quarantine folders, missing parentId,
   *   self-pairs, and ancestor/descendant pairs.
   * - Enforces anti-chain / keeper pinning via `pinnedKeepers` & `plannedSources`
   *   so 3-folder chains/cycles (X==Y, Y==Z, X==Z) never delete all copies.
   */
  function buildBatchExactBPlan(
    folderGroups,
    {
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = "_Duplicates_Review",
      requireExactJaccard = false,
    } = {}
  ) {
    const pairs = [];
    let skippedProtected = 0;
    let skippedChain = 0;
    let skippedNot100 = 0;
    let totalFiles = 0;
    let totalBytes = 0;

    const pinnedKeepers = new Set();
    const plannedSources = new Set();

    for (const fg of Array.isArray(folderGroups) ? folderGroups : []) {
      if (!fg || typeof fg !== "object" || !fg.folderA || !fg.folderB) {
        skippedNot100 += 1;
        continue;
      }

      const fileCountB = Number(fg.folderB.fileCount) || 0;
      const sharedBCount = Array.isArray(fg.sharedFilesB) ? fg.sharedFilesB.length : 0;
      const containment = Number(fg.containment) || 0;
      const jaccard = Number(fg.jaccard) || 0;

      const qualifies100 =
        containment >= 0.999999 &&
        fileCountB > 0 &&
        sharedBCount === fileCountB &&
        (!requireExactJaccard || jaccard >= 0.999999);

      if (!qualifies100) {
        skippedNot100 += 1;
        continue;
      }

      if (isPathProtected(fg.folderB.path, protectedFolders)) {
        skippedProtected += 1;
        continue;
      }

      const guard = validateFolderMergeTargets(fg.folderB, fg.folderA, {
        protectedFolders,
        quarantineFolderId,
        quarantineFolderName,
      });
      if (!guard.ok) {
        continue;
      }

      const keyA = guard.targetFolder.parentId || fg.folderA.key || guard.targetFolder.path;
      const keyB = guard.sourceFolder.parentId || fg.folderB.key || guard.sourceFolder.path;

      if (plannedSources.has(keyB) || pinnedKeepers.has(keyB) || plannedSources.has(keyA)) {
        skippedChain += 1;
        continue;
      }

      pinnedKeepers.add(keyA);
      plannedSources.add(keyB);

      const bytesB = Math.max(0, Number(fg.folderB.totalBytes) || 0);
      pairs.push({
        key: fg.key || `batch:${keyA}::${keyB}`,
        folderGroup: fg,
        folderA: {
          ...fg.folderA,
          parentId: guard.targetFolder.parentId,
          path: guard.targetFolder.path,
        },
        folderB: {
          ...fg.folderB,
          parentId: guard.sourceFolder.parentId,
          path: guard.sourceFolder.path,
        },
        fileCount: fileCountB,
        totalBytes: bytesB,
        containment,
        jaccard,
      });

      totalFiles += fileCountB;
      totalBytes += bytesB;
    }

    return {
      pairs,
      skippedProtected,
      skippedChain,
      skippedNot100,
      totalFiles,
      totalBytes,
    };
  }

  /**
   * Pure bottom-up empty folder analyzer.
   * A folder is empty ONLY if:
   * - directFileCount === 0
   * - NOT root ("" or "/")
   * - NOT quarantine (by ID or path)
   * - NOT protected (isPathProtected)
   * - ALL of its childFolderIds exist in folderNodes and are also empty
   *   (any folder containing a file, unvisited child, protected subfolder, or quarantine subfolder is NEVER empty).
   * Tags each empty folder with:
   * - emptyKind: "leaf" (0 subfolders) | "subtree" (emptySubfolderCount empty subfolders, 0 files)
   * - emptySubfolderCount: total count of empty descendant folders
   * - isTopmostEmpty: true when its parent is NOT empty
   * Returns sorted candidates (topmost empty folders first, then path order).
   */
  function findEmptyFolderCandidates(
    folderNodes,
    {
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = "_Duplicates_Review",
    } = {}
  ) {
    const cleanQuarantineId =
      typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    const quarantinePrefix = normalizeProtectedFolderPrefix(
      quarantineFolderName || "_Duplicates_Review"
    );

    const nodeMap = new Map();
    for (const raw of Array.isArray(folderNodes) ? folderNodes : []) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const parentId = typeof raw.parentId === "string" ? raw.parentId.trim() : "";
      const normPath = normalizeFolderPath(raw.path);
      const directFileCount = Number(raw.directFileCount);
      const safeFileCount = Number.isFinite(directFileCount) && directFileCount >= 0 ? directFileCount : 1;

      const childFolderIds = [];
      const seenChild = new Set();
      for (const cid of Array.isArray(raw.childFolderIds) ? raw.childFolderIds : []) {
        const cleanCid = typeof cid === "string" ? cid.trim() : "";
        if (!cleanCid || seenChild.has(cleanCid)) continue;
        seenChild.add(cleanCid);
        childFolderIds.push(cleanCid);
      }

      nodeMap.set(id, {
        id,
        parentId,
        path: normPath || "/",
        directFileCount: safeFileCount,
        childFolderIds,
      });
    }

    const memo = new Map();
    const visiting = new Set();

    function evaluateNode(id) {
      if (memo.has(id)) return memo.get(id);
      const node = nodeMap.get(id);
      if (!node) {
        return { empty: false, emptySubfolderCount: 0 };
      }
      if (visiting.has(id)) {
        return { empty: false, emptySubfolderCount: 0 };
      }

      const isRoot = !node.id || !node.path || node.path === "/";
      const isQuarantine =
        (cleanQuarantineId && node.id === cleanQuarantineId) ||
        (quarantinePrefix && isPathProtected(node.path, [quarantinePrefix]));
      const isProtected = isPathProtected(node.path, protectedFolders);

      if (isRoot || isQuarantine || isProtected || node.directFileCount > 0) {
        const res = { empty: false, emptySubfolderCount: 0 };
        memo.set(id, res);
        return res;
      }

      visiting.add(id);
      let emptySubfolderCount = 0;
      let allChildrenEmpty = true;

      for (const childId of node.childFolderIds) {
        if (!nodeMap.has(childId)) {
          allChildrenEmpty = false;
          break;
        }
        const childRes = evaluateNode(childId);
        if (!childRes.empty) {
          allChildrenEmpty = false;
          break;
        }
        emptySubfolderCount += 1 + childRes.emptySubfolderCount;
      }

      visiting.delete(id);
      const res = allChildrenEmpty
        ? { empty: true, emptySubfolderCount }
        : { empty: false, emptySubfolderCount: 0 };
      memo.set(id, res);
      return res;
    }

    for (const id of nodeMap.keys()) {
      evaluateNode(id);
    }

    const candidates = [];
    for (const node of nodeMap.values()) {
      const res = memo.get(node.id);
      if (!res || !res.empty) continue;
      const parentRes = node.parentId ? memo.get(node.parentId) : null;
      const isTopmostEmpty = !(parentRes && parentRes.empty);
      const emptyKind = res.emptySubfolderCount === 0 ? "leaf" : "subtree";

      candidates.push({
        id: node.id,
        parentId: node.parentId,
        path: node.path,
        directFileCount: 0,
        childFolderIds: node.childFolderIds.slice(),
        emptyKind,
        emptySubfolderCount: res.emptySubfolderCount,
        isTopmostEmpty,
      });
    }

    candidates.sort(
      (a, b) =>
        (b.isTopmostEmpty ? 1 : 0) - (a.isTopmostEmpty ? 1 : 0) ||
        a.path.localeCompare(b.path) ||
        a.id.localeCompare(b.id)
    );

    return candidates;
  }

  // === MODULE: src/dedupe-engine.js ===
  const DEFAULT_GROUP_PAGE_SIZE = 40;

  const DEDUPE_PRESETS = {
    strict: {
      id: "strict",
      label: "Strict",
      dhashThreshold: DHASH_PRESET_THRESHOLDS.strict,
      folderOverlapThreshold: FOLDER_OVERLAP_THRESHOLDS.strict,
      durationToleranceSec: 1,
      minDurationSizeRatio: 0.15,
      nameTokenOverlap: 0.9,
      nameSimilarity: 0.92,
    },
    balanced: {
      id: "balanced",
      label: "Balanced",
      dhashThreshold: DHASH_PRESET_THRESHOLDS.balanced,
      folderOverlapThreshold: FOLDER_OVERLAP_THRESHOLDS.balanced,
      durationToleranceSec: 2,
      minDurationSizeRatio: 0.05,
      nameTokenOverlap: 0.75,
      nameSimilarity: 0.82,
    },
    loose: {
      id: "loose",
      label: "Loose",
      dhashThreshold: DHASH_PRESET_THRESHOLDS.loose,
      folderOverlapThreshold: FOLDER_OVERLAP_THRESHOLDS.loose,
      durationToleranceSec: 3,
      minDurationSizeRatio: 0,
      nameTokenOverlap: 0.6,
      nameSimilarity: 0.72,
    },
  };

  const ENGINE_KNOWN_EXTENSIONS = new Set([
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
    "iso",
    "zip",
    "rar",
    "7z",
    "jpg",
    "jpeg",
    "png",
    "webp",
    "gif",
    "mp3",
    "flac",
    "aac",
    "wav",
    "pdf",
  ]);

  const ENGINE_NOISE_TOKENS = new Set([
    "2160p",
    "1440p",
    "1080p",
    "720p",
    "540p",
    "480p",
    "360p",
    "4k",
    "8k",
    "uhd",
    "fhd",
    "hd",
    "sd",
    "x264",
    "x265",
    "h264",
    "h265",
    "hevc",
    "avc",
    "av1",
    "vp9",
    "10bit",
    "8bit",
    "hdr",
    "hdr10",
    "webdl",
    "webrip",
    "bluray",
    "bdrip",
    "hdrip",
    "dvdrip",
    "remux",
    "aac",
    "ac3",
    "dts",
    "copy",
  ]);

  const ENGINE_SEQ_PREFIXES = new Set([
    "ep",
    "episode",
    "e",
    "part",
    "pt",
    "cd",
    "disc",
    "disk",
    "vol",
    "volume",
    "ch",
    "chapter",
    "season",
  ]);

  function normalizeDurationSeconds(value) {
    if (value === null || value === undefined || value === "") return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return null;
    // PikPak video_media_metadata may occasionally report duration_millis (> 86400s = 24h)
    return num > 86400 ? num / 1000 : num;
  }

  function normalizeMediaName(rawName) {
    if (typeof rawName !== "string") return "";
    let s = rawName.trim().toLowerCase();
    if (!s) return "";

    // Strip known file extension
    const lastDot = s.lastIndexOf(".");
    if (lastDot > 0 && lastDot < s.length - 1) {
      const ext = s.slice(lastDot + 1);
      if (ENGINE_KNOWN_EXTENSIONS.has(ext) || /^[a-z0-9]{2,4}$/.test(ext)) {
        s = s.slice(0, lastDot);
      }
    }

    // Strip Telegram/release bracket tags like [1080p], [ChannelName], and @handles
    s = s.replace(/\[[^\]]*\]/g, " ");
    s = s.replace(/(?:^|[\s._-])@[a-z0-9_.-]+/gi, " ");

    // Strip trailing or parenthesized copy suffixes: (1), (2), (copy), - copy, copy of
    s = s.replace(/\(\s*(?:\d+|copy(?:\s*\d*)?)\s*\)/gi, " ");
    s = s.replace(/\bcopy\s+of\b/gi, " ");
    s = s.replace(/(?:[\s._-]+copy(?:\s*\d*)?)+$/gi, " ");

    // Strip compound codec/source tags before punctuation normalization
    s = s.replace(/\b(?:h\.?264|h\.?265|web-?dl|web-?rip|blu-?ray)\b/gi, " ");

    // Replace separators and punctuation with spaces
    s = s.replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, " ");

    // Filter out resolution/codec/copy noise tokens
    const tokens = s
      .trim()
      .split(/\s+/)
      .filter((tok) => tok && !ENGINE_NOISE_TOKENS.has(tok));

    return tokens.join(" ");
  }

  function tokenizeNormalizedName(normalized) {
    if (!normalized) return [];
    return normalized.split(" ").filter(Boolean);
  }

  /**
   * Extract normalized episode/sequence/number signature from a normalized name.
   * Returns "" if no sequence/number tokens exist, or a canonical key like "s1e2" or "part1".
   */
  function extractSequenceSignature(normalized) {
    const tokens = tokenizeNormalizedName(normalized);
    if (tokens.length === 0) return "";
    const seq = [];

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];

      // S01E02 or 1x02
      let m = /^s0*(\d+)e0*(\d+)$/i.exec(tok) || /^0*(\d+)x0*(\d+)$/i.exec(tok);
      if (m) {
        seq.push(`s${parseInt(m[1], 10)}e${parseInt(m[2], 10)}`);
        continue;
      }

      // Combined prefix + number: ep03, e04, part2, pt1, cd1, disc2, vol3, ch01
      m = /^(episode|ep|e|part|pt|cd|disc|disk|volume|vol|chapter|ch|season)0*(\d+)$/i.exec(tok);
      if (m) {
        const p = m[1].toLowerCase();
        const canonicalPrefix =
          p === "episode" || p === "ep" || p === "e"
            ? "e"
            : p === "part" || p === "pt"
            ? "part"
            : p === "disc" || p === "disk"
            ? "disc"
            : p === "volume" || p === "vol"
            ? "vol"
            : p === "chapter" || p === "ch"
            ? "ch"
            : p;
        seq.push(`${canonicalPrefix}${parseInt(m[2], 10)}`);
        continue;
      }

      // Spaced prefix + number: "part 2", "ep 03", "cd 1"
      if (ENGINE_SEQ_PREFIXES.has(tok) && i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1])) {
        const canonicalPrefix =
          tok === "episode" || tok === "ep" || tok === "e"
            ? "e"
            : tok === "part" || tok === "pt"
            ? "part"
            : tok === "disc" || tok === "disk"
            ? "disc"
            : tok === "volume" || tok === "vol"
            ? "vol"
            : tok === "chapter" || tok === "ch"
            ? "ch"
            : tok;
        seq.push(`${canonicalPrefix}${parseInt(tokens[i + 1], 10)}`);
        i += 1;
        continue;
      }

      // Standalone number token
      if (/^\d+$/.test(tok)) {
        seq.push(`n${parseInt(tok, 10)}`);
      }
    }

    return seq.join("|");
  }

  function computeTokenOverlap(tokensA, tokensB) {
    if (!tokensA.length || !tokensB.length) return 0;
    const setA = new Set(tokensA);
    const setB = new Set(tokensB);
    let intersection = 0;
    for (const tok of setA) {
      if (setB.has(tok)) intersection += 1;
    }
    const union = setA.size + setB.size - intersection;
    return union > 0 ? intersection / union : 0;
  }

  let engineLevPrev = null;
  let engineLevCurr = null;

  function computeLevenshteinDistance(a, b, maxAllowed = Infinity) {
    if (a === b) return 0;
    const lenA = a.length;
    const lenB = b.length;
    if (Math.abs(lenA - lenB) > maxAllowed) return maxAllowed + 1;
    if (lenA === 0) return lenB;
    if (lenB === 0) return lenA;

    // Trim common prefix
    let start = 0;
    const minLen = lenA < lenB ? lenA : lenB;
    while (start < minLen && a.charCodeAt(start) === b.charCodeAt(start)) {
      start += 1;
    }

    // Trim common suffix
    let endA = lenA;
    let endB = lenB;
    while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
      endA -= 1;
      endB -= 1;
    }

    const effA = endA - start;
    const effB = endB - start;
    if (effA === 0) return effB;
    if (effB === 0) return effA;

    const isFiniteMax = Number.isFinite(maxAllowed);
    const bandLimit = isFiniteMax ? Math.floor(maxAllowed) : Infinity;
    if (bandLimit <= 0) return maxAllowed + 1;

    // Ensure s2 is the shorter effective slice for lower DP width
    let s1 = a;
    let s2 = b;
    let n = effA;
    let m = effB;
    if (effA < effB) {
      s1 = b;
      s2 = a;
      n = effB;
      m = effA;
    }

    const needed = m + 1;
    if (!engineLevPrev || engineLevPrev.length < needed) {
      let cap = engineLevPrev ? engineLevPrev.length : 256;
      while (cap < needed) cap *= 2;
      engineLevPrev = new Int32Array(cap);
      engineLevCurr = new Int32Array(cap);
    }

    let prev = engineLevPrev;
    let curr = engineLevCurr;
    const INF = isFiniteMax ? bandLimit + 1 : 0x3fffffff;

    const initEnd = isFiniteMax && bandLimit < m ? bandLimit : m;
    for (let j = 0; j <= initEnd; j += 1) prev[j] = j;
    if (isFiniteMax && initEnd < m) prev[initEnd + 1] = INF;

    for (let i = 1; i <= n; i += 1) {
      const jMin = isFiniteMax && i - bandLimit > 1 ? i - bandLimit : 1;
      const jMax = isFiniteMax && i + bandLimit < m ? i + bandLimit : m;

      if (jMin === 1) {
        curr[0] = i;
      } else {
        curr[jMin - 1] = INF;
      }

      let rowMin = jMin === 1 ? i : INF;
      const ch1 = s1.charCodeAt(start + i - 1);

      for (let j = jMin; j <= jMax; j += 1) {
        const cost = ch1 === s2.charCodeAt(start + j - 1) ? 0 : 1;
        const del = prev[j] + 1;
        const ins = curr[j - 1] + 1;
        const sub = prev[j - 1] + cost;
        let val = del < ins ? del : ins;
        if (sub < val) val = sub;
        curr[j] = val;
        if (val < rowMin) rowMin = val;
      }

      if (isFiniteMax && jMax < m) {
        curr[jMax + 1] = INF;
      }

      if (rowMin > bandLimit) return maxAllowed + 1;

      const tmp = prev;
      prev = curr;
      curr = tmp;
    }

    const result = prev[m];
    return result > maxAllowed ? maxAllowed + 1 : result;
  }

  function computeNameSimilarity(normA, normB, minThreshold = 0) {
    if (!normA || !normB) return 0;
    if (normA === normB) return 1;
    const maxLen = Math.max(normA.length, normB.length);
    const minLen = Math.min(normA.length, normB.length);
    if (maxLen === 0) return 0;

    // Length-ratio pruning: max possible Levenshtein similarity is minLen / maxLen
    if (minLen / maxLen < minThreshold) return 0;

    const maxAllowedDist =
      minThreshold > 0 ? Math.floor(maxLen * (1 - minThreshold) + 1e-9) : Infinity;
    const dist = computeLevenshteinDistance(normA, normB, maxAllowedDist);
    if (dist > maxAllowedDist) return 0;
    return 1 - dist / maxLen;
  }

  function areNameEntriesCompatible(a, b, activePreset) {
    // Episode/sequence guard: reject when both contain sequence/number tokens that differ
    if (a.seqKey && b.seqKey && a.seqKey !== b.seqKey) {
      return false;
    }

    if (a.norm === b.norm) return true;

    // Quick token overlap check (zero-allocation direct Set intersection)
    const setA = a.tokenSet;
    const setB = b.tokenSet;
    const sizeA = setA.size;
    const sizeB = setB.size;
    const minTokens = sizeA < sizeB ? sizeA : sizeB;
    const maxTokens = sizeA > sizeB ? sizeA : sizeB;
    if (maxTokens > 0 && minTokens / maxTokens >= activePreset.nameTokenOverlap) {
      const smaller = sizeA <= sizeB ? setA : setB;
      const larger = smaller === setA ? setB : setA;
      let intersection = 0;
      for (const tok of smaller) {
        if (larger.has(tok)) intersection += 1;
      }
      const union = sizeA + sizeB - intersection;
      if (union > 0 && intersection / union >= activePreset.nameTokenOverlap) return true;
    }

    // Prune Levenshtein when length ratio cannot reach threshold
    const minLen = Math.min(a.norm.length, b.norm.length);
    const maxLen = Math.max(a.norm.length, b.norm.length);
    if (maxLen === 0 || minLen / maxLen < activePreset.nameSimilarity) {
      return false;
    }

    const sim = computeNameSimilarity(a.norm, b.norm, activePreset.nameSimilarity);
    return sim >= activePreset.nameSimilarity;
  }

  function isFileInQuarantine(file, quarantinePrefixLower, excludedParentSet) {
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

  function buildEngineGroup(key, tier, label, items) {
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

    return {
      key,
      tier,
      label,
      items: sorted,
      count: sorted.length,
      totalBytes,
      recoverableBytes: Math.max(0, totalBytes - maxBytes),
    };
  }

  function formatByteSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = num;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    const decimals = idx === 0 ? 0 : idx >= 3 ? 2 : 1;
    return `${value.toFixed(decimals)} ${units[idx]}`;
  }

  function formatDurationLabel(durationVal) {
    const sec = normalizeDurationSeconds(durationVal);
    if (sec === null) return "--";
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function computeDeduplicatedRecoverableBytes(groups, { protectedFolders = [] } = {}) {
    const recoverableById = new Map();

    for (const group of Array.isArray(groups) ? groups : []) {
      const items = Array.isArray(group && group.items) ? group.items : [];
      if (items.length < 2) continue;

      const sorted = items.slice().sort((a, b) => {
        const aProt = isPathProtected(a, protectedFolders) ? 1 : 0;
        const bProt = isPathProtected(b, protectedFolders) ? 1 : 0;
        if (aProt !== bProt) return bProt - aProt;
        const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
        if (sizeDiff !== 0) return sizeDiff;
        return String(a.id || "").localeCompare(String(b.id || ""));
      });

      for (let i = 1; i < sorted.length; i += 1) {
        const item = sorted[i];
        if (!item || !item.id) continue;
        if (isPathProtected(item, protectedFolders)) continue;
        if (!recoverableById.has(item.id)) {
          recoverableById.set(item.id, Math.max(0, Number(item.size) || 0));
        }
      }
    }

    let total = 0;
    for (const bytes of recoverableById.values()) {
      total += bytes;
    }
    return total;
  }

  function sliceGroupWindow(groups, { page = 1, pageSize = DEFAULT_GROUP_PAGE_SIZE } = {}) {
    const list = Array.isArray(groups) ? groups : [];
    const totalItems = list.length;
    const parsedSize = Math.floor(Number(pageSize));
    const safePageSize =
      Number.isFinite(parsedSize) && parsedSize >= 1 ? parsedSize : DEFAULT_GROUP_PAGE_SIZE;
    const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
    const parsedPage = Math.floor(Number(page));
    const safePage = Number.isFinite(parsedPage)
      ? Math.min(totalPages, Math.max(1, parsedPage))
      : 1;
    const startIndex = totalItems === 0 ? 0 : (safePage - 1) * safePageSize;
    const endIndex = Math.min(totalItems, startIndex + safePageSize);

    return {
      items: list.slice(startIndex, endIndex),
      page: safePage,
      pageSize: safePageSize,
      totalItems,
      totalPages,
      startIndex,
      endIndex,
      hasPrev: safePage > 1,
      hasNext: safePage < totalPages,
    };
  }

  function computeGroupDismissKey(group) {
    if (!group || typeof group !== "object") return "";
    const tier = typeof group.tier === "string" ? group.tier.trim().toLowerCase() : "";

    if (tier === "folders" || (group.folderA && group.folderB)) {
      const keyA =
        group.folderA && typeof group.folderA.key === "string" ? group.folderA.key.trim() : "";
      const keyB =
        group.folderB && typeof group.folderB.key === "string" ? group.folderB.key.trim() : "";
      const pair = [keyA, keyB].filter(Boolean).sort();
      return pair.length === 2 ? `folders::${pair[0]}::${pair[1]}` : "";
    }

    if (!tier || !Array.isArray(group.items) || group.items.length === 0) return "";
    const ids = Array.from(
      new Set(
        group.items
          .map((item) => (item && typeof item.id === "string" ? item.id.trim() : ""))
          .filter(Boolean)
      )
    ).sort();
    return ids.length > 0 ? `${tier}::${ids.join(",")}` : "";
  }

  function getGroupMemberIds(group) {
    if (!group || typeof group !== "object") return [];
    const seen = new Set();
    const out = [];
    const collect = (list) => {
      for (const item of Array.isArray(list) ? list : []) {
        const id = item && typeof item.id === "string" ? item.id.trim() : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
    };
    if (group.tier === "folders" || (group.folderA && group.folderB)) {
      collect(group.sharedFilesA);
      collect(group.sharedFilesB);
    } else {
      collect(group.items);
    }
    return out;
  }

  function toDismissedKeySet(dismissedGroups) {
    const keySet = new Set();
    if (!dismissedGroups) return keySet;
    const iter =
      dismissedGroups instanceof Set
        ? dismissedGroups
        : Array.isArray(dismissedGroups)
        ? dismissedGroups
        : [];
    for (const entry of iter) {
      if (typeof entry === "string") {
        const clean = entry.trim();
        if (clean) keySet.add(clean);
      } else if (entry && typeof entry === "object" && typeof entry.key === "string") {
        const clean = entry.key.trim();
        if (clean) keySet.add(clean);
      }
    }
    return keySet;
  }

  function filterDismissedGroups(groups, dismissedGroups) {
    const list = Array.isArray(groups) ? groups : [];
    const keySet = toDismissedKeySet(dismissedGroups);
    if (keySet.size === 0) return list;
    return list.filter((group) => {
      const dismissKey = computeGroupDismissKey(group);
      return !dismissKey || !keySet.has(dismissKey);
    });
  }

  function detectDuplicateGroups(
    files,
    {
      preset = "balanced",
      quarantineFolderName = "_Duplicates_Review",
      excludeParentIds = [],
      dhashThreshold = null,
      visualDurationGuard = true,
      folderOverlapThreshold = null,
      folderSensitivity = "preset",
      protectedFolders = [],
      dismissedGroups = [],
    } = {}
  ) {
    const activePreset = DEDUPE_PRESETS[preset] || DEDUPE_PRESETS.balanced;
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

    const validFiles = Array.isArray(files)
      ? files.filter(
          (f) =>
            f &&
            typeof f === "object" &&
            typeof f.id === "string" &&
            f.id &&
            !isFileInQuarantine(f, quarantinePrefixLower, excludedParentSet)
        )
      : [];

    // === TIER 1: EXACT (non-empty GCID hash + exact size) ===
    const exactBuckets = new Map();
    for (const file of validFiles) {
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

    const exactGroups = [];
    const collapsedCloneIds = new Set();

    for (const [bucketKey, items] of exactBuckets.entries()) {
      if (items.length < 2) continue;
      const shortHash = items[0].hash.slice(0, 10);
      const group = buildEngineGroup(
        `exact:${bucketKey}`,
        "exact",
        `Exact GCID ${shortHash} (${formatByteSize(items[0].size)})`,
        items
      );
      exactGroups.push(group);
      // Keep only 1 canonical representative for Tiers 2–4 (prefer protected copy if present)
      let canonical = group.items[0];
      if (Array.isArray(protectedFolders) && protectedFolders.length > 0) {
        const protectedItem = group.items.find((it) => isPathProtected(it, protectedFolders));
        if (protectedItem) {
          canonical = protectedItem;
        }
      }
      for (let i = 0; i < group.items.length; i += 1) {
        if (group.items[i].id !== canonical.id) {
          collapsedCloneIds.add(group.items[i].id);
        }
      }
    }

    const fuzzyCandidates = validFiles.filter((f) => !collapsedCloneIds.has(f.id));

    // === TIER 2: VISUAL THUMBNAIL dHash (anchor clustering + duration guard) ===
    const visualGroups = groupVisualDuplicates(fuzzyCandidates, {
      preset: activePreset.id,
      maxDistance: dhashThreshold,
      durationGuard: visualDurationGuard,
      preFiltered: true,
    });

    // === TIER 3: DURATION (bounded-span grouping, no transitive chaining, size-ratio sanity) ===
    const durationEntries = [];
    for (const file of fuzzyCandidates) {
      const sec = normalizeDurationSeconds(file.duration);
      if (sec !== null && sec > 0) {
        durationEntries.push({ file, sec, size: Math.max(0, Number(file.size) || 0) });
      }
    }
    durationEntries.sort((a, b) => a.sec - b.sec || a.file.id.localeCompare(b.file.id));

    const durUsed = new Uint8Array(durationEntries.length);
    const tol = activePreset.durationToleranceSec;
    const minRatio = activePreset.minDurationSizeRatio || 0;
    const durationGroups = [];

    for (let i = 0; i < durationEntries.length; i += 1) {
      if (durUsed[i]) continue;
      const anchor = durationEntries[i];
      const cluster = [anchor];
      const clusterIndices = [i];
      let minPosSize = anchor.size > 0 ? anchor.size : Infinity;
      let maxPosSize = anchor.size > 0 ? anchor.size : 0;

      for (let j = i + 1; j < durationEntries.length; j += 1) {
        if (durUsed[j]) continue;
        const cand = durationEntries[j];
        if (cand.sec - anchor.sec > tol + 1e-9) break;

        if (minRatio > 0 && cand.size > 0 && maxPosSize > 0) {
          const nextMin = Math.min(minPosSize, cand.size);
          const nextMax = Math.max(maxPosSize, cand.size);
          if (nextMin / nextMax < minRatio) continue;
        }

        cluster.push(cand);
        clusterIndices.push(j);
        if (cand.size > 0) {
          if (cand.size < minPosSize) minPosSize = cand.size;
          if (cand.size > maxPosSize) maxPosSize = cand.size;
        }
      }

      if (cluster.length >= 2) {
        for (const idx of clusterIndices) durUsed[idx] = 1;
        const items = cluster.map((e) => e.file);
        const minSec = cluster[0].sec;
        const maxSec = cluster[cluster.length - 1].sec;
        const keyIds = items
          .map((f) => f.id)
          .sort()
          .slice(0, 3)
          .join("_");
        const durLabel =
          Math.round(minSec) === Math.round(maxSec)
            ? `Duration ~${formatDurationLabel(minSec)} (±${tol}s)`
            : `Duration ${formatDurationLabel(minSec)}–${formatDurationLabel(maxSec)} (±${tol}s)`;
        durationGroups.push(
          buildEngineGroup(`duration:${Math.round(minSec)}:${keyIds}`, "duration", durLabel, items)
        );
      }
    }

    // === TIER 4: NORMALIZED NAME (anchor clustering + episode guard + sorted window) ===
    const nameEntries = [];
    for (const file of fuzzyCandidates) {
      const norm = normalizeMediaName(file.name);
      if (norm.length < 3 || /^\d+$/.test(norm)) continue;
      const tokens = tokenizeNormalizedName(norm);
      nameEntries.push({
        file,
        norm,
        tokens,
        tokenSet: new Set(tokens),
        seqKey: extractSequenceSignature(norm),
      });
    }

    // Sort lexicographically by normalized name so local window catches common-word titles
    nameEntries.sort((a, b) => a.norm.localeCompare(b.norm) || a.file.id.localeCompare(b.file.id));

    const tokenToIndices = new Map();
    const exactNormMap = new Map();
    const prefixBuckets = new Map();

    for (let idx = 0; idx < nameEntries.length; idx += 1) {
      const entry = nameEntries[idx];
      let normList = exactNormMap.get(entry.norm);
      if (!normList) {
        normList = [];
        exactNormMap.set(entry.norm, normList);
      }
      normList.push(idx);

      for (const tok of entry.tokenSet) {
        let idxList = tokenToIndices.get(tok);
        if (!idxList) {
          idxList = [];
          tokenToIndices.set(tok, idxList);
        }
        idxList.push(idx);
      }

      const prefix = entry.norm.slice(0, 3);
      if (prefix.length >= 3) {
        let pList = prefixBuckets.get(prefix);
        if (!pList) {
          pList = [];
          prefixBuckets.set(prefix, pList);
        }
        pList.push(idx);
      }
    }

    const MAX_BUCKET_FANOUT = 100;
    const MAX_CANDIDATES_PER_ANCHOR = 120;
    const SORTED_WINDOW = 12;
    const nameAssigned = new Uint8Array(nameEntries.length);
    const nameGroups = [];

    for (let i = 0; i < nameEntries.length; i += 1) {
      if (nameAssigned[i]) continue;
      const anchor = nameEntries[i];
      const candidateIndices = new Set();

      // 1. Exact normalized-name bucket (uncapped)
      const sameNorm = exactNormMap.get(anchor.norm);
      if (sameNorm && sameNorm.length > 1) {
        for (const j of sameNorm) {
          if (j > i && !nameAssigned[j]) candidateIndices.add(j);
        }
      }

      // 2. Sorted lexicographical local window (uncapped; eliminates MAX_BUCKET_FANOUT blind spot)
      const windowEnd = Math.min(nameEntries.length, i + 1 + SORTED_WINDOW);
      for (let j = i + 1; j < windowEnd; j += 1) {
        if (!nameAssigned[j]) candidateIndices.add(j);
      }

      const fuzzyCap = candidateIndices.size + MAX_CANDIDATES_PER_ANCHOR;

      // 3. Rare token buckets (capped)
      for (const tok of anchor.tokenSet) {
        if (candidateIndices.size >= fuzzyCap) break;
        const list = tokenToIndices.get(tok);
        if (!list || list.length < 2 || list.length > MAX_BUCKET_FANOUT) continue;
        for (const j of list) {
          if (j > i && !nameAssigned[j]) {
            candidateIndices.add(j);
            if (candidateIndices.size >= fuzzyCap) break;
          }
        }
      }

      // 4. Prefix buckets (for single-token typos; capped)
      if (candidateIndices.size < fuzzyCap) {
        const prefix = anchor.norm.slice(0, 3);
        const pList = prefixBuckets.get(prefix);
        if (pList && pList.length >= 2 && pList.length <= MAX_BUCKET_FANOUT) {
          for (const j of pList) {
            if (j > i && !nameAssigned[j]) {
              candidateIndices.add(j);
              if (candidateIndices.size >= fuzzyCap) break;
            }
          }
        }
      }

      if (candidateIndices.size === 0) continue;

      // Anchor-only matching: every member must directly match the anchor (no A->B->C drift)
      const matchedIndices = [i];
      for (const j of candidateIndices) {
        if (areNameEntriesCompatible(anchor, nameEntries[j], activePreset)) {
          matchedIndices.push(j);
        }
      }

      if (matchedIndices.length >= 2) {
        for (const idx of matchedIndices) nameAssigned[idx] = 1;
        const items = matchedIndices.map((idx) => nameEntries[idx].file);
        const keyIds = items
          .map((f) => f.id)
          .sort()
          .slice(0, 3)
          .join("_");
        nameGroups.push(
          buildEngineGroup(
            `name:${anchor.norm.slice(0, 32)}:${keyIds}`,
            "name",
            `Name "${anchor.norm}"`,
            items
          )
        );
      }
    }

    const sortGroupsDesc = (a, b) =>
      b.recoverableBytes - a.recoverableBytes || b.count - a.count || a.key.localeCompare(b.key);

    const dismissedKeySet = toDismissedKeySet(dismissedGroups);
    const activeExactGroups = filterDismissedGroups(exactGroups, dismissedKeySet).sort(sortGroupsDesc);
    const activeVisualGroups = filterDismissedGroups(visualGroups, dismissedKeySet).sort(sortGroupsDesc);
    const activeDurationGroups = filterDismissedGroups(durationGroups, dismissedKeySet).sort(
      sortGroupsDesc
    );
    const activeNameGroups = filterDismissedGroups(nameGroups, dismissedKeySet).sort(sortGroupsDesc);

    const groups = [
      ...activeExactGroups,
      ...activeVisualGroups,
      ...activeDurationGroups,
      ...activeNameGroups,
    ];
    const rawFolderGroups = detectFolderDuplicates(validFiles, {
      preset: activePreset.id,
      threshold: folderOverlapThreshold,
      folderSensitivity,
      quarantineFolderName,
      excludeParentIds,
    });
    const folderGroups = filterDismissedGroups(rawFolderGroups, dismissedKeySet);

    return {
      preset: activePreset.id,
      groups,
      folderGroups,
      byTier: {
        exact: activeExactGroups,
        visual: activeVisualGroups,
        duration: activeDurationGroups,
        name: activeNameGroups,
        folders: folderGroups,
      },
      stats: {
        totalFiles: validFiles.length,
        totalGroups: groups.length,
        exactGroups: activeExactGroups.length,
        visualGroups: activeVisualGroups.length,
        durationGroups: activeDurationGroups.length,
        nameGroups: activeNameGroups.length,
        folderGroups: folderGroups.length,
        recoverableBytes: computeDeduplicatedRecoverableBytes(groups, { protectedFolders }),
      },
    };
  }

  function sortDuplicateItems(items, sortBy = "size") {
    const list = Array.isArray(items) ? items.slice() : [];
    return list.sort((a, b) => {
      if (sortBy === "date") {
        const ta = Date.parse(a.created_time || "") || 0;
        const tb = Date.parse(b.created_time || "") || 0;
        if (ta !== tb) return ta - tb;
      } else if (sortBy === "path") {
        const cmp = String(a.path || "").localeCompare(String(b.path || ""));
        if (cmp !== 0) return cmp;
      } else if (sortBy === "name") {
        const cmp = String(a.name || "").localeCompare(String(b.name || ""));
        if (cmp !== 0) return cmp;
      } else {
        const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
        if (sizeDiff !== 0) return sizeDiff;
      }
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
  }

  function filterDuplicateGroups(
    groups,
    { tier = "all", keyword = "", minSizeBytes = 0, folderQuery = "" } = {}
  ) {
    const kw = String(keyword || "").trim().toLowerCase();
    const folder = String(folderQuery || "").trim().toLowerCase();
    const minBytes = Math.max(0, Number(minSizeBytes) || 0);

    return (Array.isArray(groups) ? groups : []).filter((group) => {
      if (tier && tier !== "all" && group.tier !== tier) return false;

      if (minBytes > 0) {
        const hasLargeEnough = group.items.some((item) => (Number(item.size) || 0) >= minBytes);
        if (!hasLargeEnough) return false;
      }

      if (kw) {
        const matchedKw =
          String(group.label || "").toLowerCase().includes(kw) ||
          group.items.some(
            (item) =>
              String(item.name || "").toLowerCase().includes(kw) ||
              String(item.path || "").toLowerCase().includes(kw) ||
              String(item.hash || "").toLowerCase().includes(kw)
          );
        if (!matchedKw) return false;
      }

      if (folder) {
        const matchedFolder = group.items.some((item) =>
          String(item.path || "").toLowerCase().includes(folder)
        );
        if (!matchedFolder) return false;
      }

      return true;
    });
  }

  function filterFolderGroups(
    folderGroups,
    { keyword = "", minSizeBytes = 0, folderQuery = "" } = {}
  ) {
    const kw = String(keyword || "").trim().toLowerCase();
    const folder = String(folderQuery || "").trim().toLowerCase();
    const minBytes = Math.max(0, Number(minSizeBytes) || 0);

    return (Array.isArray(folderGroups) ? folderGroups : []).filter((fg) => {
      if (!fg) return false;
      if (minBytes > 0 && (Number(fg.recoverableBytes) || 0) < minBytes) return false;

      const pathA = String(fg.folderA && fg.folderA.path ? fg.folderA.path : "").toLowerCase();
      const pathB = String(fg.folderB && fg.folderB.path ? fg.folderB.path : "").toLowerCase();

      if (folder && !pathA.includes(folder) && !pathB.includes(folder)) {
        return false;
      }

      if (kw) {
        const matchedPath = pathA.includes(kw) || pathB.includes(kw);
        const matchedFile =
          (Array.isArray(fg.sharedFilesB) &&
            fg.sharedFilesB.some((f) => String(f.name || "").toLowerCase().includes(kw))) ||
          (Array.isArray(fg.sharedFilesA) &&
            fg.sharedFilesA.some((f) => String(f.name || "").toLowerCase().includes(kw)));
        if (!matchedPath && !matchedFile) return false;
      }

      return true;
    });
  }

  // === MODULE: src/selection.js ===
  const KEEP_ONE_RULES = [
    { id: "largest", label: "Keep Largest" },
    { id: "oldest", label: "Keep Oldest" },
    { id: "newest", label: "Keep Newest" },
    { id: "shortest_path", label: "Keep Shortest Path" },
    { id: "preferred_folder", label: "Keep Preferred Folder" },
  ];

  function parseItemTimestamp(item, fallbackValue) {
    const ts = Date.parse(item && (item.created_time || item.modified_time) ? (item.created_time || item.modified_time) : "");
    return Number.isFinite(ts) ? ts : fallbackValue;
  }

  function getFolderPath(item) {
    const full = typeof item?.path === "string" ? item.path : "";
    const slash = full.lastIndexOf("/");
    return slash > 0 ? full.slice(0, slash) : "/";
  }

  function chooseKeeperItem(
    items,
    rule = "largest",
    preferredFolder = "",
    protectedFolders = []
  ) {
    if (!Array.isArray(items) || items.length === 0) return null;
    const pref = String(preferredFolder || "").trim().toLowerCase();

    const sorted = items.slice().sort((a, b) => {
      // Hard guardrail: protected copies always rank ahead of unprotected copies
      const aProt = isPathProtected(a, protectedFolders) ? 1 : 0;
      const bProt = isPathProtected(b, protectedFolders) ? 1 : 0;
      if (aProt !== bProt) return bProt - aProt;

      if (rule === "preferred_folder" && pref) {
        const aMatch = String(a.path || "").toLowerCase().includes(pref) ? 1 : 0;
        const bMatch = String(b.path || "").toLowerCase().includes(pref) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }

      if (rule === "largest") {
        const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
        if (sizeDiff !== 0) return sizeDiff;
      } else if (rule === "oldest") {
        const ta = parseItemTimestamp(a, Number.MAX_SAFE_INTEGER);
        const tb = parseItemTimestamp(b, Number.MAX_SAFE_INTEGER);
        if (ta !== tb) return ta - tb;
      } else if (rule === "newest") {
        const ta = parseItemTimestamp(a, 0);
        const tb = parseItemTimestamp(b, 0);
        if (ta !== tb) return tb - ta;
      } else if (rule === "shortest_path") {
        const lenA = String(a.path || a.name || "").length;
        const lenB = String(b.path || b.name || "").length;
        if (lenA !== lenB) return lenA - lenB;
        const depthA = getFolderPath(a).split("/").filter(Boolean).length;
        const depthB = getFolderPath(b).split("/").filter(Boolean).length;
        if (depthA !== depthB) return depthA - depthB;
      } else {
        // Fallback tie-break for preferred_folder when both or neither match: keep largest
        const sizeDiff = (Number(b.size) || 0) - (Number(a.size) || 0);
        if (sizeDiff !== 0) return sizeDiff;
      }

      // Deterministic tie-breakers: oldest created_time, shortest path, lexical id
      const ta = parseItemTimestamp(a, Number.MAX_SAFE_INTEGER);
      const tb = parseItemTimestamp(b, Number.MAX_SAFE_INTEGER);
      if (ta !== tb) return ta - tb;
      const pathDiff = String(a.path || "").length - String(b.path || "").length;
      if (pathDiff !== 0) return pathDiff;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

    return sorted[0];
  }

  /**
   * Smart Keep-1 batch selector.
   * Defaults to Tier 1 ("exact") only unless caller explicitly passes fuzzy tiers.
   * Hard guardrail: NEVER auto-selects files inside protectedFolders; keeps protected copies.
   */
  function applyKeepOneSelection(
    groups,
    selectedSet,
    {
      rule = "largest",
      tiers = ["exact"],
      preferredFolder = "",
      protectedFolders = [],
      clearBefore = true,
    } = {}
  ) {
    const allowedTiers = new Set(Array.isArray(tiers) && tiers.length > 0 ? tiers : ["exact"]);
    if (clearBefore) {
      selectedSet.clear();
    }

    let groupsAffected = 0;
    let itemsSelected = 0;
    let skippedProtected = 0;

    const pref = String(preferredFolder || "").trim().toLowerCase();

    for (const group of Array.isArray(groups) ? groups : []) {
      if (!group || !allowedTiers.has(group.tier)) continue;
      if (!Array.isArray(group.items) || group.items.length < 2) continue;

      if (rule === "preferred_folder") {
        if (!pref) continue;
        const hasMatch = group.items.some((item) =>
          String(item.path || "").toLowerCase().includes(pref)
        );
        if (!hasMatch) continue;
      }

      const keeper = chooseKeeperItem(group.items, rule, preferredFolder, protectedFolders);
      if (!keeper) continue;

      selectedSet.delete(keeper.id);
      let selectedInGroup = 0;
      for (const item of group.items) {
        if (item.id === keeper.id) continue;
        if (isPathProtected(item, protectedFolders)) {
          selectedSet.delete(item.id);
          skippedProtected += 1;
          continue;
        }
        selectedSet.add(item.id);
        itemsSelected += 1;
        selectedInGroup += 1;
      }
      if (selectedInGroup > 0) {
        groupsAffected += 1;
      }
    }

    return { groupsAffected, itemsSelected, skippedProtected, totalSelected: selectedSet.size };
  }

  function selectFilesByFolder(
    groups,
    selectedSet,
    folderQuery,
    { additive = true, protectedFolders = [] } = {}
  ) {
    const q = String(folderQuery || "").trim().toLowerCase();
    if (!additive) selectedSet.clear();
    if (!q) return { matched: 0, skippedProtected: 0, totalSelected: selectedSet.size };

    let matched = 0;
    let skippedProtected = 0;
    const seen = new Set();
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of group.items || []) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const folderPath = getFolderPath(item).toLowerCase();
        const fullPath = String(item.path || "").toLowerCase();
        if (folderPath.includes(q) || fullPath.includes(q)) {
          if (isPathProtected(item, protectedFolders)) {
            selectedSet.delete(item.id);
            skippedProtected += 1;
            continue;
          }
          selectedSet.add(item.id);
          matched += 1;
        }
      }
    }
    return { matched, skippedProtected, totalSelected: selectedSet.size };
  }

  function invertGroupSelection(groups, selectedSet, { protectedFolders = [] } = {}) {
    let skippedProtected = 0;
    const seen = new Set();
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of group.items || []) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (selectedSet.has(item.id)) {
          selectedSet.delete(item.id);
        } else if (isPathProtected(item, protectedFolders)) {
          skippedProtected += 1;
        } else {
          selectedSet.add(item.id);
        }
      }
    }
    return { skippedProtected, totalSelected: selectedSet.size };
  }

  /**
   * Safely selects shared copies in Folder B (or Folder A) of a folder-overlap card,
   * enforcing both Protected Folders Whitelist and the hard All-Copies Deletion Lock.
   */
  function selectFolderOverlapCopies(
    folderGroup,
    selectedSet,
    { target = "B", protectedFolders = [], allGroups = [] } = {}
  ) {
    if (!folderGroup || typeof folderGroup !== "object") {
      return { selected: 0, skippedProtected: 0, skippedLock: 0, totalSelected: selectedSet.size };
    }

    const targetFiles =
      target === "A"
        ? Array.isArray(folderGroup.sharedFilesA)
          ? folderGroup.sharedFilesA
          : []
        : Array.isArray(folderGroup.sharedFilesB)
        ? folderGroup.sharedFilesB
        : [];
    const counterpartFiles =
      target === "A"
        ? Array.isArray(folderGroup.sharedFilesB)
          ? folderGroup.sharedFilesB
          : []
        : Array.isArray(folderGroup.sharedFilesA)
        ? folderGroup.sharedFilesA
        : [];

    const hasProtected = Array.isArray(protectedFolders) && protectedFolders.length > 0;

    // Pre-deselect any protected target items so exact-backup & unselected counts stay invariant during the loop
    if (hasProtected) {
      for (const item of targetFiles) {
        if (item && item.id && isPathProtected(item, protectedFolders)) {
          selectedSet.delete(item.id);
        }
      }
    }

    // Build target ID set so we only index relevant groups from allGroups
    const targetIdSet = new Set();
    for (const item of targetFiles) {
      if (item && item.id) {
        targetIdSet.add(item.id);
      }
    }

    // O(1) Guard 1: track unselected counterpart counts by lowercase hash
    const unselectedCounterpartCountByHash = new Map();
    const counterpartIdToHash = new Map();
    const seenCounterpartIds = new Set();
    for (const f of counterpartFiles) {
      if (!f || !f.id) continue;
      const h = typeof f.hash === "string" ? f.hash.trim().toLowerCase() : "";
      if (!h) continue;
      if (seenCounterpartIds.has(f.id)) continue;
      seenCounterpartIds.add(f.id);
      counterpartIdToHash.set(f.id, h);
      if (!selectedSet.has(f.id)) {
        unselectedCounterpartCountByHash.set(
          h,
          (unselectedCounterpartCountByHash.get(h) || 0) + 1
        );
      }
    }

    // Precompute which item IDs belong to an exact group with >= 1 unselected item.
    // Since Guard 2 never lets any exact group drop from >= 1 to 0 unselected items,
    // this set remains invariant throughout the selection loop below.
    const exactBackedUpIds = new Set();
    const groupList = Array.isArray(allGroups) ? allGroups : [];
    for (let gi = 0; gi < groupList.length; gi += 1) {
      const g = groupList[gi];
      if (!g || g.tier !== "exact") continue;
      const items = Array.isArray(g.items) ? g.items : [];
      let hasUnselected = false;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it && it.id && !selectedSet.has(it.id)) {
          hasUnselected = true;
          break;
        }
      }
      if (!hasUnselected) continue;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it && it.id) {
          exactBackedUpIds.add(it.id);
        }
      }
    }

    // O(1) Guard 2: index only groups containing at least one target ID and precompute unselected counts.
    // Exact groups are always strictly guarded; fuzzy groups are guarded only if >= 1 item lacks an unselected exact backup.
    const groupsByItemId = new Map();
    const unselectedCountByGroup = new Map();
    for (let gi = 0; gi < groupList.length; gi += 1) {
      const g = groupList[gi];
      const items = Array.isArray(g && g.items) ? g.items : [];
      let hasTarget = false;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it && it.id && targetIdSet.has(it.id)) {
          hasTarget = true;
          break;
        }
      }
      if (!hasTarget) continue;

      const isExact = g.tier === "exact";
      let unselectedCount = 0;
      let hasUnbackedItem = isExact;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (!it || !it.id) continue;
        if (!selectedSet.has(it.id)) {
          unselectedCount += 1;
        }
        if (!hasUnbackedItem && !exactBackedUpIds.has(it.id)) {
          hasUnbackedItem = true;
        }
      }
      if (!isExact && !hasUnbackedItem) continue;

      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it && it.id && targetIdSet.has(it.id)) {
          let list = groupsByItemId.get(it.id);
          if (!list) {
            list = [];
            groupsByItemId.set(it.id, list);
          }
          list.push(g);
        }
      }
      unselectedCountByGroup.set(g, unselectedCount);
    }

    let selected = 0;
    let skippedProtected = 0;
    let skippedLock = 0;

    for (const item of targetFiles) {
      if (!item || !item.id) continue;
      if (hasProtected && isPathProtected(item, protectedFolders)) {
        skippedProtected += 1;
        continue;
      }
      if (selectedSet.has(item.id)) continue;

      // Guard 1: ensure at least one counterpart copy in the other folder remains unselected
      const h = typeof item.hash === "string" ? item.hash.trim().toLowerCase() : "";
      const minNeededCounterparts = counterpartIdToHash.get(item.id) === h ? 1 : 0;
      const safeCounterpartCount = h ? unselectedCounterpartCountByHash.get(h) || 0 : 0;
      if (safeCounterpartCount <= minNeededCounterparts) {
        skippedLock += 1;
        continue;
      }

      // Guard 2: ensure selecting item does not trigger All-Copies Lock in any active duplicate group
      const relatedGroups = groupsByItemId.get(item.id);
      let wouldLock = false;
      if (relatedGroups) {
        for (let i = 0; i < relatedGroups.length; i += 1) {
          if ((unselectedCountByGroup.get(relatedGroups[i]) || 0) <= 1) {
            wouldLock = true;
            break;
          }
        }
      }
      if (wouldLock) {
        skippedLock += 1;
        continue;
      }

      selectedSet.add(item.id);
      selected += 1;
      if (relatedGroups) {
        for (let i = 0; i < relatedGroups.length; i += 1) {
          const g = relatedGroups[i];
          unselectedCountByGroup.set(g, (unselectedCountByGroup.get(g) || 0) - 1);
        }
      }
      if (counterpartIdToHash.has(item.id)) {
        const ch = counterpartIdToHash.get(item.id);
        unselectedCounterpartCountByHash.set(
          ch,
          (unselectedCounterpartCountByHash.get(ch) || 0) - 1
        );
      }
    }

    return { selected, skippedProtected, skippedLock, totalSelected: selectedSet.size };
  }

  function deselectProtectedItems(files, selectedSet, protectedFolders = []) {
    let deselected = 0;
    for (const item of Array.isArray(files) ? files : []) {
      if (!item || !item.id) continue;
      if (selectedSet.has(item.id) && isPathProtected(item, protectedFolders)) {
        selectedSet.delete(item.id);
        deselected += 1;
      }
    }
    return { deselected, totalSelected: selectedSet.size };
  }

  /**
   * Hard All-Copies Deletion Lock:
   * - Tier 1 ("exact"): ALWAYS strictly blocked if EVERY file in the group is selected.
   * - Fuzzy tiers ("visual"/"duration"/"name"): blocked if every file in the group is selected
   *   AND at least one item in that group lacks an unselected Tier 1 ("exact") backup.
   */
  function checkAllCopiesLock(groups, selectedSet) {
    const groupList = Array.isArray(groups) ? groups : [];
    const exactBackedUpIds = new Set();

    for (const group of groupList) {
      if (!group || group.tier !== "exact") continue;
      const items = Array.isArray(group.items) ? group.items : [];
      if (items.length === 0) continue;
      let hasUnselected = false;
      for (const item of items) {
        if (item && item.id && !selectedSet.has(item.id)) {
          hasUnselected = true;
          break;
        }
      }
      if (!hasUnselected) continue;
      for (const item of items) {
        if (item && item.id) {
          exactBackedUpIds.add(item.id);
        }
      }
    }

    const offendingGroupKeys = [];
    const selectedItemMap = new Map();
    const knownItemIds = new Set();

    for (const group of groupList) {
      const items = Array.isArray(group.items) ? group.items : [];
      if (items.length === 0) continue;

      let selectedInGroup = 0;
      let hasUnbackedItem = group.tier === "exact";
      for (const item of items) {
        knownItemIds.add(item.id);
        if (selectedSet.has(item.id)) {
          selectedInGroup += 1;
          if (!selectedItemMap.has(item.id)) {
            selectedItemMap.set(item.id, item);
          }
        }
        if (!hasUnbackedItem && !exactBackedUpIds.has(item.id)) {
          hasUnbackedItem = true;
        }
      }

      if (selectedInGroup === items.length && hasUnbackedItem) {
        offendingGroupKeys.push(group.key);
      }
    }

    const unknownSelectedIds = [];
    for (const id of selectedSet) {
      if (!knownItemIds.has(id)) {
        unknownSelectedIds.push(id);
      }
    }

    const selectedItems = Array.from(selectedItemMap.values());
    const totalBytes = selectedItems.reduce((sum, item) => sum + Math.max(0, Number(item.size) || 0), 0);

    return {
      ok: offendingGroupKeys.length === 0 && unknownSelectedIds.length === 0,
      offendingGroupKeys,
      unknownSelectedIds,
      selectedItems,
      selectedCount: selectedItems.length,
      totalBytes,
    };
  }

  function createSelectionManager() {
    const selectedIds = new Set();

    return {
      selectedIds,
      isSelected(id) {
        return selectedIds.has(id);
      },
      setSelected(id, checked) {
        if (!id) return false;
        if (checked) {
          selectedIds.add(id);
        } else {
          selectedIds.delete(id);
        }
        return selectedIds.has(id);
      },
      toggle(id) {
        if (!id) return false;
        if (selectedIds.has(id)) {
          selectedIds.delete(id);
          return false;
        }
        selectedIds.add(id);
        return true;
      },
      clear() {
        selectedIds.clear();
      },
      pruneToValidIds(validIdSet) {
        for (const id of Array.from(selectedIds)) {
          if (!validIdSet.has(id)) selectedIds.delete(id);
        }
      },
      getSelectedIds() {
        return Array.from(selectedIds);
      },
      size() {
        return selectedIds.size;
      },
      applyKeepOne(groups, options) {
        return applyKeepOneSelection(groups, selectedIds, options);
      },
      selectByFolder(groups, folderQuery, options) {
        return selectFilesByFolder(groups, selectedIds, folderQuery, options);
      },
      invert(groups, options) {
        return invertGroupSelection(groups, selectedIds, options);
      },
      selectFolderOverlap(folderGroup, options) {
        return selectFolderOverlapCopies(folderGroup, selectedIds, options);
      },
      deselectProtected(files, protectedFolders) {
        return deselectProtectedItems(files, selectedIds, protectedFolders);
      },
      checkLock(groups) {
        return checkAllCopiesLock(groups, selectedIds);
      },
    };
  }

  // === MODULE: src/ui-shadow.js ===
  const SHADOW_STYLES = `
  :host {
    all: initial;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #e6edf3;
  }
  * {
    box-sizing: border-box;
  }
  .ppd-launcher {
    position: fixed;
    right: 20px;
    bottom: 84px;
    z-index: 2147483640;
    background: #1f6feb;
    color: #ffffff;
    border: 1px solid #388bfd;
    border-radius: 999px;
    padding: 10px 16px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    transition: background 0.15s ease, transform 0.15s ease;
  }
  .ppd-launcher:hover {
    background: #388bfd;
    transform: translateY(-1px);
  }
  .ppd-backdrop {
    position: fixed;
    inset: 0;
    z-index: 2147483645;
    background: rgba(5, 8, 14, 0.76);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 14px;
  }
  .ppd-backdrop.open {
    display: flex;
  }
  .ppd-modal {
    width: 1040px;
    max-width: 96vw;
    max-height: 92vh;
    overflow: hidden;
    background: #0d1117;
    color: #e6edf3;
    border: 1px solid #30363d;
    border-radius: 12px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65);
    display: flex;
    flex-direction: column;
    position: relative;
  }
  .ppd-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    border-bottom: 1px solid #21262d;
    background: #161b22;
    flex-shrink: 0;
  }
  .ppd-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ppd-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
  }
  .ppd-badge {
    background: #21262d;
    color: #8b949e;
    border: 1px solid #30363d;
    border-radius: 999px;
    padding: 2px 9px;
    font-size: 11px;
    font-weight: 600;
  }
  .ppd-badge-recoverable {
    background: rgba(46, 160, 67, 0.16);
    color: #56d364;
    border-color: rgba(46, 160, 67, 0.45);
  }
  .ppd-close {
    background: transparent;
    color: #8b949e;
    border: 1px solid #30363d;
    border-radius: 6px;
    width: 28px;
    height: 28px;
    cursor: pointer;
    font-size: 14px;
  }
  .ppd-close:hover {
    color: #ffffff;
    border-color: #8b949e;
  }
  .ppd-body {
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
    flex: 1;
  }
  .ppd-card {
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 8px;
    padding: 11px 13px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .ppd-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ppd-card-title {
    margin: 0;
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #8b949e;
  }
  .ppd-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .ppd-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    flex: 1;
    min-width: 125px;
  }
  .ppd-label {
    font-size: 11px;
    color: #8b949e;
  }
  .ppd-input,
  .ppd-select {
    background: #0d1117;
    color: #e6edf3;
    border: 1px solid #30363d;
    border-radius: 6px;
    padding: 6px 9px;
    font-size: 12px;
  }
  .ppd-input:disabled,
  .ppd-select:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .ppd-btn {
    background: #21262d;
    color: #e6edf3;
    border: 1px solid #30363d;
    border-radius: 6px;
    padding: 6px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .ppd-btn:hover:not(:disabled) {
    background: #30363d;
  }
  .ppd-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .ppd-btn-primary {
    background: #238636;
    border-color: #2ea043;
    color: #ffffff;
  }
  .ppd-btn-primary:hover:not(:disabled) {
    background: #2ea043;
  }
  .ppd-btn-info {
    background: #1f6feb;
    border-color: #388bfd;
    color: #ffffff;
  }
  .ppd-btn-info:hover:not(:disabled) {
    background: #388bfd;
  }
  .ppd-btn-danger {
    background: #da3633;
    border-color: #f85149;
    color: #ffffff;
  }
  .ppd-btn-danger:hover:not(:disabled) {
    background: #f85149;
  }
  .ppd-btn-warn {
    background: #9e6a03;
    border-color: #d29922;
    color: #ffffff;
  }
  .ppd-btn-warn:hover:not(:disabled) {
    background: #bb8009;
  }
  .ppd-auth-banner {
    display: none;
    background: rgba(187, 128, 9, 0.16);
    border: 1px solid #d29922;
    border-radius: 8px;
    padding: 10px 12px;
    gap: 8px;
    flex-direction: column;
  }
  .ppd-auth-banner.visible {
    display: flex;
  }
  .ppd-auth-text {
    font-size: 12px;
    color: #f2cc60;
    line-height: 1.45;
  }
  .ppd-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
  }
  .ppd-stat {
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 7px 9px;
  }
  .ppd-stat-label {
    font-size: 11px;
    color: #8b949e;
  }
  .ppd-stat-val {
    font-size: 15px;
    font-weight: 700;
    margin-top: 2px;
  }
  .ppd-status-line {
    font-size: 12px;
    color: #c9d1d9;
    min-height: 17px;
  }
  .ppd-hidden-input {
    display: none;
  }
  .ppd-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ppd-tab {
    background: #0d1117;
    color: #8b949e;
    border: 1px solid #30363d;
    border-radius: 999px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .ppd-tab.active {
    background: #1f6feb;
    border-color: #388bfd;
    color: #ffffff;
  }
  .ppd-groups-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ppd-group-card {
    background: #0d1117;
    border: 1px solid #30363d;
    border-radius: 8px;
    overflow: hidden;
  }
  .ppd-group-card.locked-error {
    border-color: #f85149;
    box-shadow: 0 0 0 1px rgba(248, 81, 73, 0.45);
  }
  .ppd-group-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 11px;
    background: #161b22;
    border-bottom: 1px solid #21262d;
  }
  .ppd-group-header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ppd-group-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    font-weight: 600;
  }
  .ppd-tier-badge {
    border-radius: 4px;
    padding: 2px 6px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
  }
  .ppd-tier-exact {
    background: rgba(46, 160, 67, 0.2);
    color: #56d364;
    border: 1px solid rgba(46, 160, 67, 0.45);
  }
  .ppd-tier-visual {
    background: rgba(163, 113, 247, 0.2);
    color: #d2a8ff;
    border: 1px solid rgba(163, 113, 247, 0.45);
  }
  .ppd-tier-duration {
    background: rgba(56, 139, 253, 0.2);
    color: #79c0ff;
    border: 1px solid rgba(56, 139, 253, 0.45);
  }
  .ppd-tier-name {
    background: rgba(210, 153, 34, 0.2);
    color: #e3b341;
    border: 1px solid rgba(210, 153, 34, 0.45);
  }
  .ppd-tier-folders {
    background: rgba(57, 197, 207, 0.2);
    color: #56d4dd;
    border: 1px solid rgba(57, 197, 207, 0.45);
  }
  .ppd-protected-badge {
    display: inline-block;
    background: rgba(46, 160, 67, 0.2);
    color: #56d364;
    border: 1px solid rgba(46, 160, 67, 0.55);
    border-radius: 4px;
    padding: 1px 6px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    flex-shrink: 0;
  }
  .ppd-protected-panel {
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ppd-protected-panel.collapsed {
    display: none;
  }
  .ppd-dismissed-panel {
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ppd-dismissed-panel.collapsed {
    display: none;
  }
  .ppd-dismissed-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ppd-dismissed-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 220px;
    overflow-y: auto;
  }
  .ppd-dismissed-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: #161b22;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 6px 9px;
  }
  .ppd-dismissed-info {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1;
    flex-wrap: wrap;
  }
  .ppd-dismissed-label {
    font-size: 12px;
    color: #e6edf3;
    word-break: break-word;
  }
  .ppd-dismissed-date {
    font-size: 11px;
    color: #8b949e;
    white-space: nowrap;
  }
  .ppd-protected-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ppd-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(46, 160, 67, 0.14);
    color: #7ee787;
    border: 1px solid rgba(46, 160, 67, 0.45);
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 11px;
    font-weight: 600;
  }
  .ppd-chip-remove {
    background: transparent;
    border: none;
    color: #7ee787;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 2px;
  }
  .ppd-chip-remove:hover {
    color: #ff7b72;
  }
  .ppd-item-name-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .ppd-item-row.protected-row {
    background: rgba(46, 160, 67, 0.05);
  }
  .ppd-folder-card-body {
    padding: 10px 11px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .ppd-folder-pair {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .ppd-folder-box {
    background: #161b22;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .ppd-folder-path {
    font-size: 12px;
    font-weight: 600;
    color: #e6edf3;
    word-break: break-all;
  }
  .ppd-folder-samples {
    font-size: 11px;
    color: #8b949e;
    line-height: 1.45;
  }
  .ppd-pagination {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 6px;
    padding: 7px 11px;
  }
  .ppd-page-info {
    font-size: 12px;
    color: #8b949e;
  }
  .ppd-dhash-bar {
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ppd-progress-track {
    width: 100%;
    height: 7px;
    background: #21262d;
    border-radius: 999px;
    overflow: hidden;
  }
  .ppd-progress-fill {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #8957e5, #388bfd);
    transition: width 0.15s ease;
  }
  .ppd-slider-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 185px;
  }
  .ppd-slider {
    width: 100%;
    accent-color: #a371f7;
    cursor: pointer;
  }
  .ppd-check-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #c9d1d9;
    cursor: pointer;
    user-select: none;
  }
  .ppd-lock-badge {
    background: rgba(248, 81, 73, 0.2);
    color: #ff7b72;
    border: 1px solid #f85149;
    border-radius: 4px;
    padding: 2px 6px;
    font-size: 10px;
    font-weight: 700;
  }
  .ppd-group-meta {
    font-size: 11px;
    color: #8b949e;
  }
  .ppd-item-row {
    display: grid;
    grid-template-columns: 24px 56px minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    padding: 8px 11px;
    border-bottom: 1px solid #21262d;
  }
  .ppd-item-row:last-child {
    border-bottom: none;
  }
  .ppd-item-row.selected {
    background: rgba(248, 81, 73, 0.08);
  }
  .ppd-thumb {
    width: 56px;
    height: 36px;
    border-radius: 4px;
    object-fit: cover;
    background: #161b22;
    border: 1px solid #30363d;
    cursor: pointer;
  }
  .ppd-thumb:hover {
    border-color: #58a6ff;
  }
  .ppd-thumb-placeholder {
    width: 56px;
    height: 36px;
    border-radius: 4px;
    background: #161b22;
    border: 1px solid #21262d;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    color: #6e7681;
    cursor: pointer;
  }
  .ppd-thumb-placeholder:hover {
    border-color: #58a6ff;
    color: #e6edf3;
  }
  .ppd-item-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ppd-btn-sm {
    padding: 4px 8px;
    font-size: 11px;
  }
  .ppd-item-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ppd-item-name {
    font-size: 12px;
    font-weight: 600;
    color: #e6edf3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ppd-item-path {
    font-size: 11px;
    color: #8b949e;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ppd-item-meta {
    font-size: 11px;
    color: #8b949e;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .ppd-item-link {
    color: #58a6ff;
    font-size: 11px;
    text-decoration: none;
    font-weight: 600;
    white-space: nowrap;
  }
  .ppd-item-link:hover {
    text-decoration: underline;
  }
  .ppd-empty {
    text-align: center;
    padding: 20px 12px;
    color: #8b949e;
    font-size: 12px;
  }
  .ppd-confirm-overlay {
    position: absolute;
    inset: 0;
    background: rgba(5, 8, 14, 0.8);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 20;
  }
  .ppd-confirm-overlay.open {
    display: flex;
  }
  .ppd-confirm-dialog {
    width: 540px;
    max-width: 100%;
    max-height: 88vh;
    overflow-y: auto;
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 10px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.7);
  }
  .ppd-confirm-preview {
    display: none;
    flex-direction: column;
    gap: 8px;
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 10px;
    font-size: 12px;
  }
  .ppd-confirm-preview.visible {
    display: flex;
  }
  .ppd-confirm-paths {
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: #e6edf3;
    word-break: break-all;
  }
  .ppd-confirm-counts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ppd-confirm-file-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ppd-confirm-file-list {
    max-height: 110px;
    overflow-y: auto;
    background: #161b22;
    border: 1px solid #21262d;
    border-radius: 5px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 11px;
    color: #c9d1d9;
  }
  .ppd-folder-sensitivity-bar {
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 8px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .ppd-folder-sensitivity-bar.collapsed {
    display: none;
  }
  .ppd-confirm-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
  }
  .ppd-confirm-summary {
    font-size: 13px;
    color: #c9d1d9;
    line-height: 1.5;
  }
  .ppd-confirm-note {
    display: none;
    background: rgba(210, 153, 34, 0.14);
    border: 1px solid #d29922;
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
    color: #f2cc60;
    line-height: 1.45;
  }
  .ppd-confirm-note.visible {
    display: block;
  }
  .ppd-lock-alert {
    display: none;
    background: rgba(248, 81, 73, 0.14);
    border: 1px solid #f85149;
    border-radius: 6px;
    padding: 10px;
    font-size: 12px;
    color: #ff7b72;
    line-height: 1.45;
  }
  .ppd-lock-alert.visible {
    display: block;
  }
  .ppd-scan-body.collapsed {
    display: none;
  }
  .ppd-preview-overlay {
    position: absolute;
    inset: 0;
    background: rgba(5, 8, 14, 0.84);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 25;
  }
  .ppd-preview-overlay.open {
    display: flex;
  }
  .ppd-preview-dialog {
    width: 760px;
    max-width: 100%;
    max-height: 88vh;
    overflow-y: auto;
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 10px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.75);
  }
  .ppd-preview-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .ppd-preview-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ppd-preview-stage {
    background: #010409;
    border: 1px solid #21262d;
    border-radius: 8px;
    min-height: 200px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    padding: 8px;
    gap: 8px;
  }
  .ppd-preview-video {
    width: 100%;
    max-height: 380px;
    background: #000000;
    border-radius: 6px;
    display: none;
  }
  .ppd-preview-video.visible {
    display: block;
  }
  .ppd-preview-img {
    max-width: 100%;
    max-height: 260px;
    border-radius: 6px;
    object-fit: contain;
    display: none;
  }
  .ppd-preview-img.visible {
    display: block;
  }
  .ppd-preview-note {
    font-size: 12px;
    color: #8b949e;
    text-align: center;
  }
  .ppd-preview-meta {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 12px;
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 10px;
    font-size: 12px;
  }
  .ppd-preview-meta-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .ppd-preview-meta-row.full {
    grid-column: 1 / -1;
  }
  .ppd-preview-meta-val {
    color: #e6edf3;
    word-break: break-all;
  }
  .ppd-preview-retry {
    display: none;
  }
  .ppd-preview-retry.visible {
    display: inline-block;
  }
  .ppd-empty-overlay {
    position: absolute;
    inset: 0;
    background: rgba(5, 8, 14, 0.8);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 18;
  }
  .ppd-empty-overlay.open {
    display: flex;
  }
  .ppd-empty-dialog {
    width: 720px;
    max-width: 100%;
    max-height: 86vh;
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 10px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.7);
  }
  .ppd-empty-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .ppd-empty-progress {
    font-size: 12px;
    color: #8b949e;
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
    padding: 8px 10px;
  }
  .ppd-empty-list {
    flex: 1 1 auto;
    min-height: 160px;
    max-height: 46vh;
    overflow-y: auto;
    background: #0d1117;
    border: 1px solid #21262d;
    border-radius: 6px;
  }
  .ppd-empty-row {
    display: grid;
    grid-template-columns: 22px minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid #21262d;
  }
  .ppd-empty-row:last-child {
    border-bottom: none;
  }
  .ppd-empty-row.selected {
    background: rgba(248, 81, 73, 0.08);
  }
  .ppd-empty-row-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ppd-empty-path {
    font-size: 12px;
    font-weight: 600;
    color: #e6edf3;
    word-break: break-all;
  }
  .ppd-empty-meta {
    font-size: 11px;
    color: #8b949e;
  }
  @media (max-width: 720px) {
    .ppd-launcher {
      right: 12px;
      bottom: 72px;
      padding: 8px 13px;
      font-size: 12px;
    }
    .ppd-backdrop {
      padding: 6px;
      align-items: flex-end;
    }
    .ppd-modal {
      width: 100vw;
      max-width: 100vw;
      max-height: 95vh;
      border-radius: 10px;
    }
    .ppd-header {
      padding: 10px 12px;
      align-items: flex-start;
      gap: 8px;
    }
    .ppd-body {
      padding: 10px 12px;
      gap: 10px;
    }
    .ppd-card {
      padding: 9px 10px;
    }
    .ppd-card-header {
      flex-direction: column;
      align-items: stretch;
    }
    .ppd-stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .ppd-field {
      min-width: calc(50% - 4px);
    }
    .ppd-tabs {
      flex-wrap: nowrap;
      overflow-x: auto;
      padding-bottom: 3px;
    }
    .ppd-tab {
      flex-shrink: 0;
    }
    .ppd-item-row {
      grid-template-columns: 22px 48px minmax(0, 1fr);
      gap: 8px;
      padding: 8px 9px;
    }
    .ppd-thumb,
    .ppd-thumb-placeholder {
      width: 48px;
      height: 32px;
    }
    .ppd-item-actions {
      grid-column: 1 / -1;
      justify-content: flex-start;
      flex-wrap: wrap;
    }
    .ppd-folder-pair {
      grid-template-columns: 1fr;
    }
    .ppd-pagination {
      flex-wrap: wrap;
      justify-content: center;
    }
    .ppd-preview-overlay,
    .ppd-confirm-overlay {
      padding: 8px;
    }
    .ppd-preview-dialog {
      width: 100%;
      max-height: 92vh;
      padding: 11px 12px;
    }
    .ppd-preview-meta {
      grid-template-columns: 1fr;
    }
  }
  `;

  function createEl(doc, tag, attrs = {}, children = []) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "className") {
        node.className = v;
      } else if (k === "textContent") {
        node.textContent = v;
      } else if (k === "disabled") {
        node.disabled = Boolean(v);
      } else if (k === "checked") {
        node.checked = Boolean(v);
      } else if (k === "value") {
        node.value = v;
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (child !== null && child !== undefined) {
        node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
      }
    }
    return node;
  }

  function buildOpenFolderHref(origin, parentId) {
    const safeOrigin = typeof origin === "string" && origin.startsWith("https://") ? origin : "";
    if (!safeOrigin) return "#";
    return parentId
      ? `${safeOrigin}/drive/all/${encodeURIComponent(parentId)}`
      : `${safeOrigin}/drive/all`;
  }

  function formatShortDate(iso) {
    if (!iso || typeof iso !== "string") return "--";
    return iso.length >= 10 ? iso.slice(0, 10) : iso;
  }

  function createShadowUI({
    doc = document,
    appOrigin = "",
    initialFolderId = "",
    onStartScan = () => {},
    onPause = () => {},
    onResume = () => {},
    onCancel = () => {},
    onAuthRetry = () => {},
    onExportJson = () => {},
    onImportJson = () => {},
    onClearCache = () => {},
    onFilterChange = () => {},
    onToggleItem = () => {},
    onAutoSelect = () => {},
    onSelectByFolder = () => {},
    onInvertSelection = () => {},
    onClearSelection = () => {},
    onRequestQuarantine = () => {},
    onRequestTrash = () => {},
    onUndoMove = () => {},
    onDownloadReceipt = () => {},
    onPauseAction = () => {},
    onResumeAction = () => {},
    onCancelAction = () => {},
    onStartHashing = () => {},
    onPauseHashing = () => {},
    onResumeHashing = () => {},
    onCancelHashing = () => {},
    onPreviewItem = () => {},
    onClosePreview = () => {},
    onRetryPreview = () => {},
    onAddProtectedFolder = () => {},
    onRemoveProtectedFolder = () => {},
    onDismissGroup = () => {},
    onRestoreDismissedGroup = () => {},
    onRestoreAllDismissed = () => {},
    onSelectFolderOverlap = () => {},
    onRequestTrashFolder = () => {},
    onRequestMergeFolders = () => {},
    onRequestBatchExactB = () => {},
    onAutoDownloadReceiptChange = () => {},
    onStartEmptyFoldersScan = () => {},
    onPauseEmptyFoldersScan = () => {},
    onResumeEmptyFoldersScan = () => {},
    onCancelEmptyFoldersScan = () => {},
    onProtectEmptyFolder = () => {},
    onRequestTrashEmptyFolders = () => {},
    onCloseEmptyFolders = () => {},
    onPageChange = () => {},
  } = {}) {
    const host = doc.createElement("div");
    host.id = "ppd-v2-host";
    const shadow = host.attachShadow({ mode: "open" });

    const styleEl = doc.createElement("style");
    styleEl.textContent = SHADOW_STYLES;
    shadow.appendChild(styleEl);

    const cachedBadge = createEl(doc, "span", {
      className: "ppd-badge",
      textContent: "Cached: 0 files",
    });
    const recoverableBadge = createEl(doc, "span", {
      className: "ppd-badge ppd-badge-recoverable",
      textContent: "Recoverable: 0 B",
    });
    const selectedBadge = createEl(doc, "span", {
      className: "ppd-badge",
      textContent: "Selected: 0 (0 B)",
    });

    const authText = createEl(doc, "div", { className: "ppd-auth-text", textContent: "" });
    const authRetryBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-warn",
      type: "button",
      textContent: "Refresh PikPak session / retry",
      onClick: () => onAuthRetry(),
    });
    const authBanner = createEl(doc, "div", { className: "ppd-auth-banner" }, [
      authText,
      createEl(doc, "div", { className: "ppd-row" }, [authRetryBtn]),
    ]);

    // === Scan & Cache Controls (M1 preserved) ===
    const scopeSelect = createEl(doc, "select", { className: "ppd-select" }, [
      createEl(doc, "option", { value: "full", textContent: "Full Drive (replaces cache)" }),
      createEl(doc, "option", { value: "current", textContent: "Current Folder (upsert)" }),
      createEl(doc, "option", { value: "selected", textContent: "Selected Folder (upsert)" }),
    ]);

    const folderIdInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "text",
      placeholder: "Folder ID (blank = root)",
      value: initialFolderId,
      disabled: true,
    });

    const concurrencySelect = createEl(doc, "select", { className: "ppd-select" }, [
      createEl(doc, "option", { value: "2", textContent: "2 workers" }),
      createEl(doc, "option", { value: "3", textContent: "3 workers (default)" }),
      createEl(doc, "option", { value: "4", textContent: "4 workers" }),
    ]);
    concurrencySelect.value = "3";

    const delayInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "number",
      min: "0",
      max: "5000",
      step: "50",
      value: "200",
    });

    function syncFolderInputState() {
      const scope = scopeSelect.value;
      if (scope === "full") {
        folderIdInput.disabled = true;
        folderIdInput.placeholder = "Full Drive (parent_id = '')";
      } else if (scope === "current") {
        folderIdInput.disabled = false;
        folderIdInput.placeholder = "Auto-detected or paste Folder ID";
      } else {
        folderIdInput.disabled = false;
        folderIdInput.placeholder = "Enter target Folder ID";
      }
    }
    scopeSelect.addEventListener("change", syncFolderInputState);
    syncFolderInputState();

    const startBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-primary",
      type: "button",
      textContent: "Start Scan",
      onClick: () => {
        onStartScan({
          scope: scopeSelect.value,
          folderId: folderIdInput.value.trim(),
          concurrency: Number(concurrencySelect.value),
          delayMs: Math.max(0, Number(delayInput.value) || 0),
        });
      },
    });
    const pauseBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Pause",
      disabled: true,
      onClick: () => onPause(),
    });
    const resumeBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Resume",
      disabled: true,
      onClick: () => onResume(),
    });
    const cancelBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Cancel",
      disabled: true,
      onClick: () => onCancel(),
    });

    const statFolders = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
    const statQueued = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
    const statFiles = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
    const statGroups = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
    const statusLine = createEl(doc, "div", { className: "ppd-status-line", textContent: "Ready." });
    const cacheSummary = createEl(doc, "div", {
      className: "ppd-status-line",
      textContent: "IndexedDB cache: 0 files",
    });

    const importInput = createEl(doc, "input", {
      className: "ppd-hidden-input",
      type: "file",
      accept: "application/json,.json",
      onChange: () => {
        const file = importInput.files && importInput.files[0];
        if (file) {
          onImportJson(file);
          importInput.value = "";
        }
      },
    });

    const exportBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Export JSON",
      onClick: () => onExportJson(),
    });
    const importBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Import JSON",
      onClick: () => importInput.click(),
    });
    const clearCacheBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Clear Cache",
      onClick: () => onClearCache(),
    });
    const checkEmptyFoldersBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Check Empty Folders",
      title: "Live-scan the selected scope for empty folders and empty folder trees",
      onClick: () => {
        onStartEmptyFoldersScan({
          scope: scopeSelect.value,
          folderId: folderIdInput.value.trim(),
          concurrency: Number(concurrencySelect.value),
          delayMs: Math.max(0, Number(delayInput.value) || 0),
        });
      },
    });

    const scanBody = createEl(doc, "div", { className: "ppd-scan-body" }, [
      createEl(doc, "div", { className: "ppd-row" }, [
        createEl(doc, "div", { className: "ppd-field" }, [
          createEl(doc, "label", { className: "ppd-label", textContent: "Scan Scope" }),
          scopeSelect,
        ]),
        createEl(doc, "div", { className: "ppd-field" }, [
          createEl(doc, "label", { className: "ppd-label", textContent: "Folder ID" }),
          folderIdInput,
        ]),
        createEl(doc, "div", { className: "ppd-field" }, [
          createEl(doc, "label", { className: "ppd-label", textContent: "Concurrency (2-4)" }),
          concurrencySelect,
        ]),
        createEl(doc, "div", { className: "ppd-field" }, [
          createEl(doc, "label", { className: "ppd-label", textContent: "Delay (ms)" }),
          delayInput,
        ]),
      ]),
      createEl(doc, "div", { className: "ppd-row" }, [
        startBtn,
        pauseBtn,
        resumeBtn,
        cancelBtn,
        exportBtn,
        importBtn,
        clearCacheBtn,
        checkEmptyFoldersBtn,
        importInput,
      ]),
      createEl(doc, "div", { className: "ppd-stats" }, [
        createEl(doc, "div", { className: "ppd-stat" }, [
          createEl(doc, "div", { className: "ppd-stat-label", textContent: "Folders Scanned" }),
          statFolders,
        ]),
        createEl(doc, "div", { className: "ppd-stat" }, [
          createEl(doc, "div", { className: "ppd-stat-label", textContent: "Folders Queued" }),
          statQueued,
        ]),
        createEl(doc, "div", { className: "ppd-stat" }, [
          createEl(doc, "div", { className: "ppd-stat-label", textContent: "Files Found" }),
          statFiles,
        ]),
        createEl(doc, "div", { className: "ppd-stat" }, [
          createEl(doc, "div", { className: "ppd-stat-label", textContent: "Dup Groups" }),
          statGroups,
        ]),
      ]),
      cacheSummary,
    ]);

    const toggleScanBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Hide Scan/Cache",
      onClick: () => {
        const collapsed = scanBody.classList.toggle("collapsed");
        toggleScanBtn.textContent = collapsed ? "Show Scan/Cache" : "Hide Scan/Cache";
      },
    });

    // === M2/M3 Duplicate Review Controls ===
    let activeTier = "all";
    let customDhashThreshold = null;

    function updateDhashSliderLabel() {
      const val = Number(dhashSlider.value);
      const presetDefault = DHASH_PRESET_THRESHOLDS[presetSelect.value] ?? 7;
      const modeLabel =
        customDhashThreshold === null || val === presetDefault
          ? presetSelect.value.charAt(0).toUpperCase() + presetSelect.value.slice(1)
          : "Custom";
      dhashSliderLabel.textContent = `Max dHash Distance: ${val} (${modeLabel})`;
    }

    function emitFilterState() {
      onFilterChange({
        tier: activeTier,
        preset: presetSelect.value,
        folderSensitivity: folderSensitivitySelect.value,
        dhashThreshold: customDhashThreshold,
        visualDurationGuard: durationGuardCheckbox.checked,
        keyword: keywordInput.value,
        minSizeMb: Math.max(0, Number(minSizeInput.value) || 0),
        folderQuery: folderFilterInput.value,
        sortBy: sortSelect.value,
      });
    }

    const folderSensitivitySelect = createEl(
      doc,
      "select",
      {
        className: "ppd-select",
        onChange: emitFilterState,
      },
      [
        createEl(doc, "option", { value: "preset", textContent: "Preset (default)" }),
        createEl(doc, "option", { value: "partial", textContent: "Partial (>=25%, >=3 shared)" }),
      ]
    );
    folderSensitivitySelect.value = "preset";

    let batchExactBEligibleCount = 0;
    let isActionCurrentlyRunning = false;
    let isActionCurrentlyPaused = false;

    const batchExactBBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-warn",
      type: "button",
      textContent: "Batch 100% Folder B (0)",
      disabled: true,
      title: "Live-verified batch clean for 100%-contained Folder B copies with anti-chain keeper pinning",
      onClick: () =>
        onRequestBatchExactB({
          trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
        }),
    });

    const folderSensitivityBar = createEl(
      doc,
      "div",
      { className: "ppd-folder-sensitivity-bar collapsed" },
      [
        createEl(doc, "div", { className: "ppd-row" }, [
          createEl(doc, "span", {
            className: "ppd-label",
            textContent:
              "Folder Overlap Sensitivity (applies to Folders tab only; leaves global file preset unchanged):",
          }),
          folderSensitivitySelect,
        ]),
        batchExactBBtn,
      ]
    );

    const tierTabs = {};
    const tierDefs = [
      { id: "all", label: "All" },
      { id: "exact", label: "Exact T1" },
      { id: "visual", label: "Visual (dHash)" },
      { id: "duration", label: "Duration T3" },
      { id: "name", label: "Name T4" },
      { id: "folders", label: "Folders" },
    ];

    const tabsRow = createEl(
      doc,
      "div",
      { className: "ppd-tabs" },
      tierDefs.map((def) => {
        const btn = createEl(doc, "button", {
          className: `ppd-tab${def.id === "all" ? " active" : ""}`,
          type: "button",
          textContent: `${def.label} (0)`,
          onClick: () => {
            activeTier = def.id;
            for (const key of Object.keys(tierTabs)) {
              tierTabs[key].classList.toggle("active", key === activeTier);
            }
            folderSensitivityBar.classList.toggle("collapsed", activeTier !== "folders");
            emitFilterState();
          },
        });
        tierTabs[def.id] = btn;
        return btn;
      })
    );

    const presetSelect = createEl(
      doc,
      "select",
      {
        className: "ppd-select",
        onChange: () => {
          const nextDefault = DHASH_PRESET_THRESHOLDS[presetSelect.value] ?? 7;
          customDhashThreshold = null;
          dhashSlider.value = String(nextDefault);
          updateDhashSliderLabel();
          emitFilterState();
        },
      },
      [
        createEl(doc, "option", { value: "strict", textContent: "Strict (±1s / ≤4 bits / ≥90%)" }),
        createEl(doc, "option", { value: "balanced", textContent: "Balanced (±2s / ≤7 bits / ≥75%)" }),
        createEl(doc, "option", { value: "loose", textContent: "Loose (±3s / ≤10 bits / ≥60%)" }),
      ]
    );
    presetSelect.value = "balanced";

    const dhashSliderLabel = createEl(doc, "label", {
      className: "ppd-label",
      textContent: "Max dHash Distance: 7 (Balanced)",
    });
    const dhashSlider = createEl(doc, "input", {
      className: "ppd-slider",
      type: "range",
      min: "0",
      max: String(DHASH_MAX_THRESHOLD),
      step: "1",
      value: String(DHASH_PRESET_THRESHOLDS.balanced),
      onInput: () => {
        customDhashThreshold = Number(dhashSlider.value);
        updateDhashSliderLabel();
        emitFilterState();
      },
    });

    const durationGuardCheckbox = createEl(doc, "input", {
      type: "checkbox",
      checked: true,
      onChange: emitFilterState,
    });
    const durationGuardToggle = createEl(doc, "label", { className: "ppd-check-label" }, [
      durationGuardCheckbox,
      "Duration guard (±5s / 5%)",
    ]);

    // Thumbnail dHash Hashing Controls
    const hashStartBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info",
      type: "button",
      textContent: "Hash Video Thumbnails",
      onClick: () => onStartHashing(),
    });
    const hashPauseBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Pause",
      disabled: true,
      onClick: () => onPauseHashing(),
    });
    const hashResumeBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Resume",
      disabled: true,
      onClick: () => onResumeHashing(),
    });
    const hashCancelBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Cancel",
      disabled: true,
      onClick: () => onCancelHashing(),
    });
    const hashProgressFill = createEl(doc, "div", { className: "ppd-progress-fill" });
    const hashProgressText = createEl(doc, "div", {
      className: "ppd-status-line",
      textContent: "Visual dHash: idle (0 hashed, 0 cached, 0 skipped, 0 failed).",
    });
    const dhashBar = createEl(doc, "div", { className: "ppd-dhash-bar" }, [
      createEl(doc, "div", { className: "ppd-row" }, [
        hashStartBtn,
        hashPauseBtn,
        hashResumeBtn,
        hashCancelBtn,
        createEl(doc, "div", { className: "ppd-slider-field" }, [dhashSliderLabel, dhashSlider]),
        durationGuardToggle,
      ]),
      createEl(doc, "div", { className: "ppd-progress-track" }, [hashProgressFill]),
      hashProgressText,
    ]);

    const keywordInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "text",
      placeholder: "Search filename, path, or hash...",
      onInput: emitFilterState,
    });

    const minSizeInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "number",
      min: "0",
      step: "10",
      value: "0",
      placeholder: "Min MB",
      onInput: emitFilterState,
    });

    const folderFilterInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "text",
      placeholder: "Filter or select folder path...",
      onInput: emitFilterState,
    });

    const sortSelect = createEl(
      doc,
      "select",
      { className: "ppd-select", onChange: emitFilterState },
      [
        createEl(doc, "option", { value: "size", textContent: "Sort items: Size" }),
        createEl(doc, "option", { value: "date", textContent: "Sort items: Date" }),
        createEl(doc, "option", { value: "path", textContent: "Sort items: Path" }),
        createEl(doc, "option", { value: "name", textContent: "Sort items: Name" }),
      ]
    );

    // Smart Keep-1 & Selection Toolbar
    const keepRuleSelect = createEl(
      doc,
      "select",
      { className: "ppd-select" },
      KEEP_ONE_RULES.map((r) => createEl(doc, "option", { value: r.id, textContent: r.label }))
    );

    const preferredFolderInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "text",
      placeholder: "Preferred folder (for Keep Preferred Folder)",
    });

    const autoSelectExactBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info",
      type: "button",
      textContent: "Auto-Select Exact (T1)",
      onClick: () =>
        onAutoSelect({
          rule: keepRuleSelect.value,
          preferredFolder: preferredFolderInput.value.trim(),
          tiers: ["exact"],
        }),
    });

    const autoSelectExactPageBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info",
      type: "button",
      title: "Apply Keep-1 to Tier 1 Exact groups on the current page only (clears off-page selection)",
      textContent: "Auto-Select T1 (This Page)",
      onClick: () =>
        onAutoSelect({
          rule: keepRuleSelect.value,
          preferredFolder: preferredFolderInput.value.trim(),
          tiers: ["exact"],
          currentPageOnly: true,
        }),
    });

    const autoSelectTabBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Auto-Select Active Tab",
      onClick: () =>
        onAutoSelect({
          rule: keepRuleSelect.value,
          preferredFolder: preferredFolderInput.value.trim(),
          // Default to Tier 1 Exact on All or Folders tab; only select Visual/Duration/Name when explicitly on that tab
          tiers: activeTier === "all" || activeTier === "folders" ? ["exact"] : [activeTier],
        }),
    });

    const selectByFolderBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Select by Folder",
      onClick: () => onSelectByFolder(folderFilterInput.value.trim()),
    });

    const invertSelBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Invert",
      onClick: () => onInvertSelection(),
    });

    const clearSelBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Clear Selection",
      onClick: () => onClearSelection(),
    });

    // Safe Cleanup Action Bar
    const quarantineBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-warn",
      type: "button",
      textContent: "Quarantine (_Duplicates_Review)",
      disabled: true,
      onClick: () => onRequestQuarantine(),
    });

    const undoMoveBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-primary",
      type: "button",
      textContent: "1-Click Undo Move",
      disabled: true,
      onClick: () => onUndoMove(),
    });

    const downloadReceiptBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Download Receipt",
      disabled: true,
      onClick: () => onDownloadReceipt(),
    });

    const autoDownloadReceiptCheckbox = createEl(doc, "input", {
      type: "checkbox",
      checked: false,
      onChange: () => onAutoDownloadReceiptChange(Boolean(autoDownloadReceiptCheckbox.checked)),
    });

    const autoDownloadReceiptToggle = createEl(
      doc,
      "label",
      {
        className: "ppd-check-label",
        title:
          "When enabled, automatically downloads the Undo Receipt JSON file after Quarantine, Merge, or Batch Merge (receipts are always saved to IndexedDB)",
      },
      [autoDownloadReceiptCheckbox, "Auto-download Receipt JSON"]
    );

    const trashEmptyFoldersCheckbox = createEl(doc, "input", {
      type: "checkbox",
      checked: false,
    });

    const trashEmptyFoldersToggle = createEl(
      doc,
      "label",
      {
        className: "ppd-check-label",
        title:
          "Verifies via PikPak API that affected folders have 0 remaining files/subfolders before trashing them",
      },
      [trashEmptyFoldersCheckbox, "Trash empty folders after Delete"]
    );

    const trashBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Move to Trash",
      disabled: true,
      onClick: () =>
        onRequestTrash({ trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked) }),
    });

    const pauseActionBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Pause Action",
      disabled: true,
      onClick: () => {
        if (isActionCurrentlyPaused) {
          onResumeAction();
        } else {
          onPauseAction();
        }
      },
    });

    const cancelActionBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Cancel Action",
      disabled: true,
      onClick: () => onCancelAction(),
    });

    // Protected Folders Whitelist Manager Panel
    const protectedInput = createEl(doc, "input", {
      className: "ppd-input",
      type: "text",
      placeholder: "Add protected folder path (e.g. /Favorites or /Archive/Keep)",
    });
    const addProtectedBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-primary",
      type: "button",
      textContent: "Add Protected Folder",
      onClick: () => {
        const val = protectedInput.value.trim();
        if (!val) return;
        onAddProtectedFolder(val);
        protectedInput.value = "";
      },
    });
    const protectedChips = createEl(doc, "div", { className: "ppd-protected-chips" }, [
      createEl(doc, "span", {
        className: "ppd-label",
        textContent: "No protected folders configured yet. Files in protected folders are never auto-selected.",
      }),
    ]);
    const protectedPanel = createEl(doc, "div", { className: "ppd-protected-panel collapsed" }, [
      createEl(doc, "div", { className: "ppd-row" }, [
        createEl(doc, "div", { className: "ppd-field" }, [protectedInput]),
        addProtectedBtn,
      ]),
      protectedChips,
    ]);
    const toggleProtectedBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Protected Folders (0)",
      onClick: () => {
        protectedPanel.classList.toggle("collapsed");
      },
    });

    // Dismissed ("Not a Duplicate") Restore Panel
    const restoreAllDismissedBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-sm ppd-btn-warn",
      type: "button",
      textContent: "Restore All",
      disabled: true,
      onClick: () => onRestoreAllDismissed(),
    });
    const dismissedList = createEl(doc, "div", { className: "ppd-dismissed-list" }, [
      createEl(doc, "span", {
        className: "ppd-label",
        textContent:
          "No dismissed groups yet. Click 'Not a Duplicate' on any group card to hide false positives.",
      }),
    ]);
    const dismissedPanel = createEl(doc, "div", { className: "ppd-dismissed-panel collapsed" }, [
      createEl(doc, "div", { className: "ppd-dismissed-header" }, [
        createEl(doc, "span", {
          className: "ppd-label",
          textContent: "Dismissed groups stay hidden across refreshes, presets, and rescans until restored.",
        }),
        restoreAllDismissedBtn,
      ]),
      dismissedList,
    ]);
    const toggleDismissedBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Dismissed (0)",
      onClick: () => {
        dismissedPanel.classList.toggle("collapsed");
      },
    });

    const groupsContainer = createEl(doc, "div", { className: "ppd-groups-list" }, [
      createEl(doc, "div", {
        className: "ppd-empty",
        textContent: "No duplicate groups yet. Run a scan or import a cached JSON file.",
      }),
    ]);

    // Confirmation Modal inside Shadow DOM
    const confirmTitle = createEl(doc, "h3", { className: "ppd-confirm-title", textContent: "" });
    const confirmSummary = createEl(doc, "div", { className: "ppd-confirm-summary", textContent: "" });
    const confirmPreviewBox = createEl(doc, "div", { className: "ppd-confirm-preview" });
    const confirmNote = createEl(doc, "div", { className: "ppd-confirm-note", textContent: "" });
    const confirmLockAlert = createEl(doc, "div", { className: "ppd-lock-alert", textContent: "" });
    let confirmCallback = null;

    const confirmCancelBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Cancel",
      onClick: () => closeConfirmModal(),
    });

    const confirmProceedBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Confirm",
      onClick: () => {
        const fn = confirmCallback;
        closeConfirmModal();
        if (typeof fn === "function") fn();
      },
    });

    const confirmOverlay = createEl(doc, "div", { className: "ppd-confirm-overlay" }, [
      createEl(doc, "div", { className: "ppd-confirm-dialog" }, [
        confirmTitle,
        confirmSummary,
        confirmPreviewBox,
        confirmNote,
        confirmLockAlert,
        createEl(doc, "div", { className: "ppd-row" }, [confirmCancelBtn, confirmProceedBtn]),
      ]),
    ]);

    function clearConfirmPreview() {
      while (confirmPreviewBox.firstChild) {
        confirmPreviewBox.removeChild(confirmPreviewBox.firstChild);
      }
      confirmPreviewBox.classList.remove("visible");
    }

    function renderMergePreviewSection(titleText, files) {
      if (!Array.isArray(files) || files.length === 0) return null;
      const listEl = createEl(
        doc,
        "div",
        { className: "ppd-confirm-file-list" },
        files.map((f) =>
          createEl(doc, "div", {
            textContent: `${f.name || f.id} (${formatByteSize(f.size || 0)})`,
          })
        )
      );
      return createEl(doc, "div", { className: "ppd-confirm-file-section" }, [
        createEl(doc, "span", { className: "ppd-label", textContent: titleText }),
        listEl,
      ]);
    }

    function openConfirmModal({
      mode = "default",
      folder = null,
      sharedFiles = [],
      side = "B",
      plan = null,
      pageFolderGroups = [],
      allFolderGroups = [],
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = "_Duplicates_Review",
      trashEmptyFolders = false,
      staleWarning = "",
      title = "",
      summary = "",
      extraNote = "",
      proceedLabel = "",
      proceedClass = "ppd-btn ppd-btn-danger",
      lockBlocked = false,
      lockMessage = "",
      onConfirm = null,
    }) {
      clearConfirmPreview();

      let resolvedTitle = title;
      let resolvedSummary = summary;
      let resolvedNote = extraNote || "";
      let resolvedProceedLabel = proceedLabel || "Confirm";
      let resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-danger";
      let resolvedBlocked = Boolean(lockBlocked);

      if (mode === "batch-exact-b") {
        resolvedTitle = title || "Batch Clean 100% Folder B";
        resolvedSummary =
          summary ||
          "Live-verified batch cleanup for 100%-contained Folder B copies. Anti-chain keeper pinning guarantees every kept Folder A is protected from deletion across overlapping chains.";

        const scopeSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
          createEl(doc, "option", { value: "page", textContent: "This Page only" }),
          createEl(doc, "option", { value: "all", textContent: "All Filtered Folders" }),
        ]);
        scopeSelectModal.value = "page";

        const exactnessSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
          createEl(doc, "option", {
            value: "contained",
            textContent: "100% Contained B (all files in B exist in A)",
          }),
          createEl(doc, "option", {
            value: "identical",
            textContent: "100% Identical only (Jaccard 100%)",
          }),
        ]);
        exactnessSelectModal.value = "contained";

        const actionModeSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
          createEl(doc, "option", {
            value: "merge",
            textContent: "Merge / Quarantine B -> A (Undoable — recommended)",
          }),
          createEl(doc, "option", {
            value: "trash",
            textContent: "Trash Whole Folder B (Fast — live-verified 100% only)",
          }),
        ]);
        actionModeSelectModal.value = "merge";

        const summaryCountsWrap = createEl(doc, "div", { className: "ppd-confirm-counts" });
        const pairListWrap = createEl(doc, "div", { className: "ppd-confirm-file-list" });
        const pairListSection = createEl(doc, "div", { className: "ppd-confirm-file-section" }, [
          createEl(doc, "span", { className: "ppd-label", textContent: "Planned Folder B -> Folder A Pairs" }),
          pairListWrap,
        ]);

        confirmPreviewBox.appendChild(
          createEl(doc, "div", { className: "ppd-row" }, [
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Scope" }),
              scopeSelectModal,
            ]),
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Exactness" }),
              exactnessSelectModal,
            ]),
          ])
        );
        confirmPreviewBox.appendChild(
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Action Mode" }),
            actionModeSelectModal,
          ])
        );
        confirmPreviewBox.appendChild(summaryCountsWrap);
        confirmPreviewBox.appendChild(pairListSection);
        confirmPreviewBox.classList.add("visible");

        let currentBatchPlan = null;

        function refreshBatchPreview() {
          const scope = scopeSelectModal.value === "all" ? "all" : "page";
          const requireExactJaccard = exactnessSelectModal.value === "identical";
          const actionMode = actionModeSelectModal.value === "trash" ? "trash" : "merge";
          const sourceGroups = scope === "all" ? allFolderGroups : pageFolderGroups;

          currentBatchPlan = buildBatchExactBPlan(sourceGroups, {
            protectedFolders,
            quarantineFolderId,
            quarantineFolderName,
            requireExactJaccard,
          });

          while (summaryCountsWrap.firstChild) {
            summaryCountsWrap.removeChild(summaryCountsWrap.firstChild);
          }
          summaryCountsWrap.appendChild(
            createEl(doc, "span", {
              className: "ppd-badge ppd-badge-recoverable",
              textContent: `Pairs: ${currentBatchPlan.pairs.length} • Files: ${currentBatchPlan.totalFiles} • Recoverable: ${formatByteSize(currentBatchPlan.totalBytes)}`,
            })
          );
          summaryCountsWrap.appendChild(
            createEl(doc, "span", {
              className: "ppd-badge",
              textContent: `Skipped chain: ${currentBatchPlan.skippedChain}`,
            })
          );
          summaryCountsWrap.appendChild(
            createEl(doc, "span", {
              className: "ppd-badge",
              textContent: `Skipped protected: ${currentBatchPlan.skippedProtected}`,
            })
          );

          while (pairListWrap.firstChild) {
            pairListWrap.removeChild(pairListWrap.firstChild);
          }
          if (currentBatchPlan.pairs.length === 0) {
            pairListWrap.appendChild(
              createEl(doc, "div", {
                textContent: "No eligible 100% Folder B pairs match the selected scope and exactness.",
              })
            );
          } else {
            for (const p of currentBatchPlan.pairs) {
              pairListWrap.appendChild(
                createEl(doc, "div", {
                  textContent: `${p.folderB.path} -> ${p.folderA.path} (${p.fileCount} files, ${formatByteSize(p.totalBytes)})`,
                })
              );
            }
          }

          const modeNote =
            actionMode === "trash"
              ? "Fast Trash Mode: Each Folder B is live-verified before trashing. Any Folder B with live subfolders or any live file missing an exact hash+size match in Folder A is automatically skipped."
              : trashEmptyFolders
              ? "Undoable Merge Mode: Moves any live unique files to A, quarantines 100% shared files into ONE combined 1-Click Undo receipt, skips pairs with live filename conflicts, and trashes Folder B only if live-verified completely empty."
              : "Undoable Merge Mode: Moves any live unique files to A, quarantines 100% shared files into ONE combined 1-Click Undo receipt, and skips pairs with live filename conflicts (empty Folder B containers are kept while 'Trash empty folders' is OFF).";

          confirmNote.textContent = modeNote;
          confirmNote.classList.add("visible");

          const hasPairs = currentBatchPlan.pairs.length > 0;
          confirmProceedBtn.disabled = !hasPairs;
          confirmProceedBtn.className =
            actionMode === "trash" ? "ppd-btn ppd-btn-danger" : "ppd-btn ppd-btn-primary";
          confirmProceedBtn.textContent =
            actionMode === "trash"
              ? `Trash ${currentBatchPlan.pairs.length} Folder(s) B`
              : `Merge / Quarantine ${currentBatchPlan.pairs.length} Folder(s) B`;
          confirmCallback = hasPairs
            ? () => {
                if (typeof onConfirm === "function") {
                  onConfirm({
                    plan: currentBatchPlan,
                    mode: actionMode,
                    scope,
                    requireExactJaccard,
                  });
                }
              }
            : null;
        }

        scopeSelectModal.addEventListener("change", refreshBatchPreview);
        exactnessSelectModal.addEventListener("change", refreshBatchPreview);
        actionModeSelectModal.addEventListener("change", refreshBatchPreview);

        confirmTitle.textContent = resolvedTitle;
        confirmSummary.textContent = resolvedSummary;
        confirmLockAlert.textContent = "";
        confirmLockAlert.classList.remove("visible");
        refreshBatchPreview();
        confirmOverlay.classList.add("open");
        return;
      } else if (mode === "trash-folder" && folder) {
        const sideLabel = side === "A" ? "Folder A" : "Folder B";
        const totalFiles = Math.max(0, Number(folder.fileCount) || 0);
        const sharedCount = Array.isArray(sharedFiles) ? sharedFiles.length : 0;
        const uniqueFiles = Math.max(0, totalFiles - sharedCount);
        const folderPath = folder.path || "/";
        const totalSizeLabel = formatByteSize(folder.totalBytes || 0);

        resolvedTitle = title || `Confirm Trash ${sideLabel}`;
        resolvedSummary =
          summary ||
          `Move entire folder "${folderPath}" (${totalFiles} total file(s), ${sharedCount} shared file(s), ${totalSizeLabel}) to PikPak Trash. Any subfolders inside it will also move to PikPak Trash (recoverable from PikPak Trash).`;
        resolvedNote =
          extraNote ||
          (uniqueFiles > 0
            ? `WARNING: This folder has ${uniqueFiles} non-shared file(s) that will ALSO be moved to PikPak Trash!`
            : `Note: Any subfolders inside "${folderPath}" will also move to PikPak Trash (recoverable from PikPak Trash).`);
        resolvedProceedLabel = proceedLabel || `Trash ${sideLabel}`;
        resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-danger";
      } else if (mode === "merge-folders" && plan) {
        const moveCount = Array.isArray(plan.toMove) ? plan.toMove.length : 0;
        const quarCount = Array.isArray(plan.toQuarantine) ? plan.toQuarantine.length : 0;
        const conflictCount = Array.isArray(plan.conflicts) ? plan.conflicts.length : 0;
        const srcPath = (plan.sourceFolder && plan.sourceFolder.path) || "/";
        const tgtPath = (plan.targetFolder && plan.targetFolder.path) || "/";

        resolvedTitle = title || (staleWarning ? "Reconfirm Updated Folder Merge" : "Confirm Folder Merge");
        resolvedSummary =
          summary ||
          "Live-verified merge of direct child files only. Subfolders are never moved or trashed, and 1-Click Undo restores both moved and quarantined files back to the source folder.";

        confirmPreviewBox.appendChild(
          createEl(doc, "div", { className: "ppd-confirm-paths" }, [
            createEl(doc, "div", { textContent: `Source: ${srcPath}` }),
            createEl(doc, "div", { textContent: `Target: ${tgtPath}` }),
          ])
        );
        confirmPreviewBox.appendChild(
          createEl(doc, "div", { className: "ppd-confirm-counts" }, [
            createEl(doc, "span", {
              className: "ppd-badge ppd-badge-recoverable",
              textContent: `Move to target: ${moveCount} (${formatByteSize(plan.totalMoveBytes || 0)})`,
            }),
            createEl(doc, "span", {
              className: "ppd-badge",
              textContent: `Quarantine shared: ${quarCount} (${formatByteSize(plan.totalQuarantineBytes || 0)})`,
            }),
            createEl(doc, "span", {
              className: "ppd-badge",
              textContent: `Conflicts (left in source): ${conflictCount}`,
            }),
          ])
        );

        const moveSec = renderMergePreviewSection(`Files to Move to Target (${moveCount})`, plan.toMove);
        const quarSec = renderMergePreviewSection(
          `Shared Duplicates to Quarantine (${quarCount})`,
          plan.toQuarantine
        );
        const confSec = renderMergePreviewSection(
          `Filename Conflicts — Left Untouched in Source (${conflictCount})`,
          plan.conflicts
        );
        if (moveSec) confirmPreviewBox.appendChild(moveSec);
        if (quarSec) confirmPreviewBox.appendChild(quarSec);
        if (confSec) confirmPreviewBox.appendChild(confSec);
        confirmPreviewBox.classList.add("visible");

        const notes = [];
        if (staleWarning) notes.push(staleWarning);
        if (conflictCount > 0) {
          notes.push(
            `${conflictCount} filename conflict(s) with different content will be left untouched in "${srcPath}" (never overwritten or auto-renamed).`
          );
        }
        if (trashEmptyFolders) {
          notes.push(
            `Empty-folder cleanup is ON: "${srcPath}" will be moved to PikPak Trash only if live-verified completely empty after merge.`
          );
        }
        if (moveCount === 0 && quarCount === 0) {
          notes.push("No direct child files to move or quarantine.");
          resolvedBlocked = true;
        }
        resolvedNote = extraNote || notes.join(" ");
        resolvedProceedLabel = proceedLabel || `Merge (${moveCount} Move, ${quarCount} Quarantine)`;
        resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-primary";
      }

      confirmTitle.textContent = resolvedTitle;
      confirmSummary.textContent = resolvedSummary;
      confirmNote.textContent = resolvedNote;
      confirmNote.classList.toggle("visible", Boolean(resolvedNote));
      confirmProceedBtn.textContent = resolvedProceedLabel;
      confirmProceedBtn.className = resolvedProceedClass;
      confirmProceedBtn.disabled = resolvedBlocked;
      confirmLockAlert.textContent = lockMessage;
      confirmLockAlert.classList.toggle("visible", Boolean(resolvedBlocked && lockMessage));
      confirmCallback = resolvedBlocked ? null : onConfirm;
      confirmOverlay.classList.add("open");
    }

    function closeConfirmModal() {
      confirmOverlay.classList.remove("open");
      clearConfirmPreview();
      confirmCallback = null;
    }

    // Inline Quick Video Preview Modal inside Shadow DOM
    const previewTitle = createEl(doc, "h3", { className: "ppd-preview-title", textContent: "" });
    const previewVideo = createEl(doc, "video", {
      className: "ppd-preview-video",
      controls: "controls",
      preload: "metadata",
    });
    const previewImg = createEl(doc, "img", {
      className: "ppd-preview-img",
      alt: "Video thumbnail preview",
    });
    const previewNote = createEl(doc, "div", { className: "ppd-preview-note", textContent: "" });
    let currentPreviewItem = null;
    const previewRetryBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info ppd-btn-sm ppd-preview-retry",
      type: "button",
      textContent: "Retry Stream",
      onClick: () => {
        if (currentPreviewItem) {
          onRetryPreview(currentPreviewItem);
        }
      },
    });

    const previewMetaName = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
    const previewMetaPath = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
    const previewMetaSize = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
    const previewMetaDuration = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
    const previewMetaRes = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
    const previewMetaDhash = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });

    function resetPreviewVideo() {
      try {
        previewVideo.pause();
      } catch {
        // ignore pause errors
      }
      previewVideo.removeAttribute("src");
      previewVideo.src = "";
      try {
        previewVideo.load();
      } catch {
        // ignore load errors
      }
      previewVideo.classList.remove("visible");
    }

    previewVideo.addEventListener("error", () => {
      if (!previewVideo.classList.contains("visible")) return;
      resetPreviewVideo();
      previewRetryBtn.classList.add("visible");
      previewNote.textContent =
        "Video stream expired or format unsupported by browser — click Retry Stream to fetch a fresh signed link, or use Open Folder to play in PikPak.";
    });

    function renderPreviewMeta(item) {
      previewTitle.textContent = item && item.name ? item.name : "Quick Preview";
      previewMetaName.textContent = (item && item.name) || "--";
      previewMetaPath.textContent = (item && item.path) || "--";
      previewMetaSize.textContent = formatByteSize(item ? item.size : 0);
      previewMetaDuration.textContent = formatDurationLabel(item ? item.duration : null);
      previewMetaRes.textContent =
        item && item.width && item.height ? `${item.width}x${item.height}` : "--";
      previewMetaDhash.textContent = (item && item.dhash) || "--";
    }

    function closePreviewModal() {
      const wasOpen = previewOverlay.classList.contains("open");
      currentPreviewItem = null;
      resetPreviewVideo();
      previewImg.removeAttribute("src");
      previewImg.classList.remove("visible");
      previewRetryBtn.classList.remove("visible");
      previewNote.textContent = "";
      previewOverlay.classList.remove("open");
      if (wasOpen) {
        onClosePreview();
      }
    }

    function openPreviewModal(item) {
      currentPreviewItem = item || null;
      resetPreviewVideo();
      previewRetryBtn.classList.remove("visible");
      renderPreviewMeta(item);
      if (item && typeof item.thumbnail_link === "string" && item.thumbnail_link.startsWith("https://")) {
        previewImg.src = item.thumbnail_link;
        previewImg.classList.add("visible");
      } else {
        previewImg.removeAttribute("src");
        previewImg.classList.remove("visible");
      }
      previewNote.textContent = "Loading video stream from PikPak...";
      previewOverlay.classList.add("open");
    }

    function setPreviewDetail({ item = null, streamUrl = "", thumbnailUrl = "", error = "" } = {}) {
      if (item) {
        currentPreviewItem = item;
        renderPreviewMeta(item);
      }
      if (typeof thumbnailUrl === "string" && thumbnailUrl.startsWith("https://")) {
        previewImg.src = thumbnailUrl;
        previewImg.classList.add("visible");
      }
      if (error) {
        resetPreviewVideo();
        previewRetryBtn.classList.add("visible");
        previewNote.textContent = `Stream unavailable (${error}) — click Retry Stream to request a fresh link, or inspect thumbnail preview below.`;
        return;
      }
      if (typeof streamUrl === "string" && streamUrl.startsWith("https://")) {
        previewRetryBtn.classList.remove("visible");
        previewVideo.src = streamUrl;
        previewVideo.classList.add("visible");
        previewNote.textContent = "";
      } else {
        resetPreviewVideo();
        previewRetryBtn.classList.add("visible");
        previewNote.textContent =
          "No playable HTTPS stream returned (file may be non-video or transcoding unavailable) — showing thumbnail preview only.";
      }
    }

    const previewCloseBtn = createEl(doc, "button", {
      className: "ppd-close",
      type: "button",
      title: "Close preview",
      textContent: "×",
      onClick: closePreviewModal,
    });

    const previewOverlay = createEl(
      doc,
      "div",
      {
        className: "ppd-preview-overlay",
        onClick: (ev) => {
          if (ev.target === previewOverlay) closePreviewModal();
        },
      },
      [
        createEl(doc, "div", { className: "ppd-preview-dialog" }, [
          createEl(doc, "div", { className: "ppd-preview-header" }, [previewTitle, previewCloseBtn]),
          createEl(doc, "div", { className: "ppd-preview-stage" }, [
            previewVideo,
            previewImg,
            previewNote,
            previewRetryBtn,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta" }, [
            createEl(doc, "div", { className: "ppd-preview-meta-row full" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Filename" }),
              previewMetaName,
            ]),
            createEl(doc, "div", { className: "ppd-preview-meta-row full" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Full Path" }),
              previewMetaPath,
            ]),
            createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Size" }),
              previewMetaSize,
            ]),
            createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Duration" }),
              previewMetaDuration,
            ]),
            createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Resolution" }),
              previewMetaRes,
            ]),
            createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
              createEl(doc, "span", { className: "ppd-label", textContent: "Visual dHash" }),
              previewMetaDhash,
            ]),
          ]),
        ]),
      ]
    );

    // Empty Folders Live Scanner Modal
    let emptyFoldersCandidates = [];
    const emptyFoldersSelectedIds = new Set();
    let emptyFoldersScanState = "idle"; // idle | running | paused | paused-auth | cancelled | completed | error
    let isScanCurrentlyActive = false;

    const emptyFoldersProgressText = createEl(doc, "div", {
      className: "ppd-empty-progress",
      textContent: "Folders checked: 0 • Empty found: 0",
    });
    const emptyFoldersPauseBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Pause",
      disabled: true,
      onClick: () => onPauseEmptyFoldersScan(),
    });
    const emptyFoldersResumeBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Resume",
      disabled: true,
      onClick: () => onResumeEmptyFoldersScan(),
    });
    const emptyFoldersCancelBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Cancel",
      disabled: true,
      onClick: () => onCancelEmptyFoldersScan(),
    });
    const emptyFoldersTopmostCheckbox = createEl(doc, "input", {
      type: "checkbox",
      checked: true,
      onChange: () => renderEmptyFoldersList(),
    });
    const emptyFoldersTopmostToggle = createEl(
      doc,
      "label",
      {
        className: "ppd-check-label",
        title: "Show only topmost empty folders so trashing a parent cleans its empty subfolders in one call",
      },
      [emptyFoldersTopmostCheckbox, "Topmost empty folders only"]
    );
    const emptyFoldersSelectAllBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Select All",
      disabled: true,
      onClick: () => {
        for (const c of getVisibleEmptyCandidates()) {
          emptyFoldersSelectedIds.add(c.id);
        }
        renderEmptyFoldersList();
      },
    });
    const emptyFoldersClearBtn = createEl(doc, "button", {
      className: "ppd-btn",
      type: "button",
      textContent: "Clear",
      disabled: true,
      onClick: () => {
        emptyFoldersSelectedIds.clear();
        renderEmptyFoldersList();
      },
    });
    const emptyFoldersTrashBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger",
      type: "button",
      textContent: "Trash Selected Empty Folders (0)",
      disabled: true,
      onClick: () => {
        const selected = getVisibleEmptyCandidates().filter((c) => emptyFoldersSelectedIds.has(c.id));
        if (selected.length === 0) return;
        onRequestTrashEmptyFolders(selected);
      },
    });
    const emptyFoldersListEl = createEl(doc, "div", { className: "ppd-empty-list" }, [
      createEl(doc, "div", {
        className: "ppd-empty",
        textContent: "Ready to scan for empty folders.",
      }),
    ]);
    const emptyFoldersCloseBtn = createEl(doc, "button", {
      className: "ppd-close",
      type: "button",
      title: "Close",
      textContent: "×",
      onClick: () => {
        closeEmptyFoldersModal();
        onCloseEmptyFolders();
      },
    });
    const emptyFoldersOverlay = createEl(doc, "div", { className: "ppd-empty-overlay" }, [
      createEl(doc, "div", { className: "ppd-empty-dialog" }, [
        createEl(doc, "div", { className: "ppd-empty-header" }, [
          createEl(doc, "h3", { className: "ppd-confirm-title", textContent: "Empty Folders" }),
          emptyFoldersCloseBtn,
        ]),
        emptyFoldersProgressText,
        createEl(doc, "div", { className: "ppd-row" }, [
          emptyFoldersPauseBtn,
          emptyFoldersResumeBtn,
          emptyFoldersCancelBtn,
          emptyFoldersTopmostToggle,
        ]),
        createEl(doc, "div", { className: "ppd-row" }, [
          emptyFoldersSelectAllBtn,
          emptyFoldersClearBtn,
          emptyFoldersTrashBtn,
        ]),
        emptyFoldersListEl,
      ]),
    ]);

    function getVisibleEmptyCandidates() {
      const topmostOnly = Boolean(emptyFoldersTopmostCheckbox.checked);
      return topmostOnly
        ? emptyFoldersCandidates.filter((c) => c && c.isTopmostEmpty)
        : emptyFoldersCandidates.slice();
    }

    function syncEmptyFoldersActionButtons() {
      const scanning =
        emptyFoldersScanState === "running" ||
        emptyFoldersScanState === "paused" ||
        emptyFoldersScanState === "paused-auth";
      const visible = getVisibleEmptyCandidates();
      let selectedVisibleCount = 0;
      for (const c of visible) {
        if (emptyFoldersSelectedIds.has(c.id)) selectedVisibleCount += 1;
      }
      emptyFoldersSelectAllBtn.disabled = scanning || isActionCurrentlyRunning || visible.length === 0;
      emptyFoldersClearBtn.disabled = scanning || isActionCurrentlyRunning || selectedVisibleCount === 0;
      emptyFoldersTrashBtn.textContent = `Trash Selected Empty Folders (${selectedVisibleCount})`;
      emptyFoldersTrashBtn.disabled = scanning || isActionCurrentlyRunning || selectedVisibleCount === 0;
    }

    function syncCheckEmptyFoldersBtnState() {
      const emptyScanActive =
        emptyFoldersScanState === "running" ||
        emptyFoldersScanState === "paused" ||
        emptyFoldersScanState === "paused-auth";
      checkEmptyFoldersBtn.disabled =
        isScanCurrentlyActive || isActionCurrentlyRunning || emptyScanActive;
    }

    function renderEmptyFoldersList() {
      while (emptyFoldersListEl.firstChild) {
        emptyFoldersListEl.removeChild(emptyFoldersListEl.firstChild);
      }

      const visible = getVisibleEmptyCandidates();
      if (visible.length === 0) {
        const msg =
          emptyFoldersScanState === "running" ||
          emptyFoldersScanState === "paused" ||
          emptyFoldersScanState === "paused-auth"
            ? "Scanning folders live..."
            : emptyFoldersCandidates.length > 0
            ? "No topmost empty folders match the current filter."
            : "No empty folders found.";
        emptyFoldersListEl.appendChild(createEl(doc, "div", { className: "ppd-empty", textContent: msg }));
        syncEmptyFoldersActionButtons();
        return;
      }

      const frag = doc.createDocumentFragment();
      for (const cand of visible) {
        const checked = emptyFoldersSelectedIds.has(cand.id);
        const cb = createEl(doc, "input", {
          type: "checkbox",
          checked,
          onChange: () => {
            if (cb.checked) {
              emptyFoldersSelectedIds.add(cand.id);
            } else {
              emptyFoldersSelectedIds.delete(cand.id);
            }
            row.classList.toggle("selected", Boolean(cb.checked));
            syncEmptyFoldersActionButtons();
          },
        });
        const detailText =
          cand.emptyKind === "subtree"
            ? `empty tree: ${cand.emptySubfolderCount} subfolder${cand.emptySubfolderCount === 1 ? "" : "s"}`
            : "0 items";
        const protectBtn = createEl(doc, "button", {
          className: "ppd-btn ppd-btn-sm",
          type: "button",
          textContent: "Protect",
          onClick: () => onProtectEmptyFolder(cand.path),
        });
        const row = createEl(
          doc,
          "div",
          { className: `ppd-empty-row${checked ? " selected" : ""}` },
          [
            cb,
            createEl(doc, "div", { className: "ppd-empty-row-main" }, [
              createEl(doc, "div", { className: "ppd-empty-path", textContent: cand.path }),
              createEl(doc, "div", { className: "ppd-empty-meta", textContent: detailText }),
            ]),
            protectBtn,
          ]
        );
        frag.appendChild(row);
      }
      emptyFoldersListEl.appendChild(frag);
      syncEmptyFoldersActionButtons();
    }

    function openEmptyFoldersModal() {
      emptyFoldersOverlay.classList.add("open");
      renderEmptyFoldersList();
    }

    function closeEmptyFoldersModal() {
      emptyFoldersOverlay.classList.remove("open");
    }

    function setEmptyFoldersState(state) {
      emptyFoldersScanState = state || "idle";
      const running = emptyFoldersScanState === "running";
      const paused = emptyFoldersScanState === "paused" || emptyFoldersScanState === "paused-auth";
      const active = running || paused;

      emptyFoldersPauseBtn.disabled = !running;
      emptyFoldersResumeBtn.disabled = !paused;
      emptyFoldersCancelBtn.disabled = !active;
      syncCheckEmptyFoldersBtnState();
      syncEmptyFoldersActionButtons();
    }

    function setEmptyFoldersProgress({ foldersChecked = 0, emptyFound = 0, statusNote = "" } = {}) {
      const suffix = statusNote ? ` • ${statusNote}` : "";
      emptyFoldersProgressText.textContent = `Folders checked: ${foldersChecked} • Empty found: ${emptyFound}${suffix}`;
    }

    function setEmptyFoldersCandidates(candidates = [], { preserveSelection = true } = {}) {
      emptyFoldersCandidates = Array.isArray(candidates) ? candidates.slice() : [];
      const validIds = new Set(emptyFoldersCandidates.map((c) => c.id));
      if (!preserveSelection) {
        emptyFoldersSelectedIds.clear();
      } else {
        for (const id of Array.from(emptyFoldersSelectedIds)) {
          if (!validIds.has(id)) emptyFoldersSelectedIds.delete(id);
        }
      }
      renderEmptyFoldersList();
    }

    const closeModal = () => {
      closePreviewModal();
      closeEmptyFoldersModal();
      backdrop.classList.remove("open");
    };
    const openModal = () => backdrop.classList.add("open");

    const closeBtn = createEl(doc, "button", {
      className: "ppd-close",
      type: "button",
      title: "Close",
      textContent: "×",
      onClick: closeModal,
    });

    const modal = createEl(doc, "div", { className: "ppd-modal" }, [
      createEl(doc, "div", { className: "ppd-header" }, [
        createEl(doc, "div", { className: "ppd-title-wrap" }, [
          createEl(doc, "h2", { className: "ppd-title", textContent: "PikPak Smart Dedupe v2.4" }),
          cachedBadge,
          recoverableBadge,
          selectedBadge,
        ]),
        closeBtn,
      ]),
      createEl(doc, "div", { className: "ppd-body" }, [
        authBanner,
        statusLine,
        createEl(doc, "div", { className: "ppd-card" }, [
          createEl(doc, "div", { className: "ppd-card-header" }, [
            createEl(doc, "h3", { className: "ppd-card-title", textContent: "Scan & IndexedDB Cache" }),
            toggleScanBtn,
          ]),
          scanBody,
        ]),
        createEl(doc, "div", { className: "ppd-card" }, [
          createEl(doc, "div", { className: "ppd-card-header" }, [
            createEl(doc, "h3", { className: "ppd-card-title", textContent: "Duplicate Review & Filters" }),
            tabsRow,
          ]),
          createEl(doc, "div", { className: "ppd-row" }, [
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Preset" }),
              presetSelect,
            ]),
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Keyword" }),
              keywordInput,
            ]),
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Min Size (MB)" }),
              minSizeInput,
            ]),
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Folder Filter" }),
              folderFilterInput,
            ]),
            createEl(doc, "div", { className: "ppd-field" }, [
              createEl(doc, "label", { className: "ppd-label", textContent: "Per-Group Sort" }),
              sortSelect,
            ]),
          ]),
          createEl(doc, "div", { className: "ppd-row" }, [
            keepRuleSelect,
            preferredFolderInput,
            autoSelectExactBtn,
            autoSelectExactPageBtn,
            autoSelectTabBtn,
            selectByFolderBtn,
            invertSelBtn,
            clearSelBtn,
          ]),
          createEl(doc, "div", { className: "ppd-row" }, [
            quarantineBtn,
            trashBtn,
            trashEmptyFoldersToggle,
            undoMoveBtn,
            downloadReceiptBtn,
            autoDownloadReceiptToggle,
            pauseActionBtn,
            cancelActionBtn,
            toggleProtectedBtn,
            toggleDismissedBtn,
          ]),
          protectedPanel,
          dismissedPanel,
          folderSensitivityBar,
          dhashBar,
        ]),
        groupsContainer,
      ]),
      emptyFoldersOverlay,
      confirmOverlay,
      previewOverlay,
    ]);

    const backdrop = createEl(
      doc,
      "div",
      {
        className: "ppd-backdrop",
        onClick: (ev) => {
          if (ev.target === backdrop) closeModal();
        },
      },
      [modal]
    );

    const launcher = createEl(doc, "button", {
      id: "ppd-v2-launcher",
      className: "ppd-launcher",
      type: "button",
      textContent: "PikPak Dedupe",
      onClick: openModal,
    });

    shadow.appendChild(launcher);
    shadow.appendChild(backdrop);

    function mount(parent = doc.body) {
      if (parent && !host.isConnected) {
        parent.appendChild(host);
      }
    }

    function setStatus(text) {
      statusLine.textContent = text;
    }

    function setProgress({ foldersScanned = 0, foldersQueued = 0, filesFound = 0 } = {}) {
      statFolders.textContent = String(foldersScanned);
      statQueued.textContent = String(foldersQueued);
      statFiles.textContent = String(filesFound);
    }

    function setScanState(state) {
      const running = state === "running";
      const paused = state === "paused" || state === "paused-auth";
      const active = running || paused;
      isScanCurrentlyActive = active;

      startBtn.disabled = active;
      scopeSelect.disabled = active;
      concurrencySelect.disabled = active;
      delayInput.disabled = active;
      folderIdInput.disabled = active || scopeSelect.value === "full";

      pauseBtn.disabled = !running;
      resumeBtn.disabled = !paused;
      cancelBtn.disabled = !active;
      syncCheckEmptyFoldersBtnState();
    }

    function setActionRunning(running, { paused = false } = {}) {
      isActionCurrentlyRunning = Boolean(running);
      isActionCurrentlyPaused = Boolean(running && paused);
      cancelActionBtn.disabled = !isActionCurrentlyRunning;
      pauseActionBtn.disabled = !isActionCurrentlyRunning;
      pauseActionBtn.textContent = isActionCurrentlyPaused ? "Resume Action" : "Pause Action";
      batchExactBBtn.disabled = isActionCurrentlyRunning || batchExactBEligibleCount <= 0;
      if (isActionCurrentlyRunning) {
        quarantineBtn.disabled = true;
        trashBtn.disabled = true;
        undoMoveBtn.disabled = true;
      }
      syncCheckEmptyFoldersBtnState();
      syncEmptyFoldersActionButtons();
    }

    function setBatchExactBCount(count = 0, { actionRunning = isActionCurrentlyRunning } = {}) {
      batchExactBEligibleCount = Math.max(0, Number(count) || 0);
      batchExactBBtn.textContent = `Batch 100% Folder B (${batchExactBEligibleCount})`;
      batchExactBBtn.disabled = Boolean(actionRunning) || batchExactBEligibleCount <= 0;
    }

    function showAuthPause(message) {
      authText.textContent =
        `Paused: ${message}. Refresh or interact with PikPak in another tab/window to renew session/captcha tokens, then click Retry.`;
      authBanner.classList.add("visible");
    }

    function hideAuthPause() {
      authBanner.classList.remove("visible");
    }

    function setCacheCount(count, lastScanMeta = null) {
      cachedBadge.textContent = `Cached: ${count} files`;
      const metaSuffix =
        lastScanMeta && lastScanMeta.updatedAt
          ? ` • Last scan: ${lastScanMeta.updatedAt} (${lastScanMeta.scope || "unknown"})`
          : "";
      cacheSummary.textContent = `IndexedDB cache: ${count} files${metaSuffix}`;
    }

    function setDetectedFolderId(id) {
      if (!folderIdInput.value && id) {
        folderIdInput.value = id;
      }
    }

    function setHashState(state) {
      const running = state === "running";
      const paused = state === "paused";
      const active = running || paused;
      hashStartBtn.disabled = active;
      hashPauseBtn.disabled = !running;
      hashResumeBtn.disabled = !paused;
      hashCancelBtn.disabled = !active;
    }

    function setHashProgress({
      state = "idle",
      totalEligible = 0,
      processed = 0,
      hashed = 0,
      cached = 0,
      skipped = 0,
      failed = 0,
    } = {}) {
      const pct =
        totalEligible > 0
          ? Math.min(100, Math.round((processed / totalEligible) * 100))
          : state === "completed"
          ? 100
          : 0;
      hashProgressFill.style.width = `${pct}%`;
      hashProgressText.textContent = `Visual dHash (${state}): ${processed}/${totalEligible} • Hashed: ${hashed} • Cached: ${cached} • Skipped: ${skipped} • Failed: ${failed}`;
    }

    function setTierCounts({
      all = 0,
      exact = 0,
      visual = 0,
      duration = 0,
      name = 0,
      folders = 0,
    } = {}) {
      tierTabs.all.textContent = `All (${all})`;
      tierTabs.exact.textContent = `Exact T1 (${exact})`;
      tierTabs.visual.textContent = `Visual (dHash) (${visual})`;
      tierTabs.duration.textContent = `Duration T3 (${duration})`;
      tierTabs.name.textContent = `Name T4 (${name})`;
      tierTabs.folders.textContent = `Folders (${folders})`;
      statGroups.textContent = String(all);
    }

    function setRecoverableSummary(bytes = 0) {
      recoverableBadge.textContent = `Recoverable: ${formatByteSize(bytes)}`;
    }

    function setProtectedFolders(folders = []) {
      const list = Array.isArray(folders) ? folders : [];
      toggleProtectedBtn.textContent = `Protected Folders (${list.length})`;
      while (protectedChips.firstChild) {
        protectedChips.removeChild(protectedChips.firstChild);
      }
      if (list.length === 0) {
        protectedChips.appendChild(
          createEl(doc, "span", {
            className: "ppd-label",
            textContent: "No protected folders configured yet. Files in protected folders are never auto-selected.",
          })
        );
        return;
      }
      for (const prefix of list) {
        const removeBtn = createEl(doc, "button", {
          className: "ppd-chip-remove",
          type: "button",
          title: `Remove ${prefix}`,
          textContent: "×",
          onClick: () => onRemoveProtectedFolder(prefix),
        });
        protectedChips.appendChild(
          createEl(doc, "span", { className: "ppd-chip" }, [prefix, removeBtn])
        );
      }
    }

    function setDismissedGroups(entries = []) {
      const list = Array.isArray(entries) ? entries : [];
      toggleDismissedBtn.textContent = `Dismissed (${list.length})`;
      restoreAllDismissedBtn.disabled = list.length === 0;
      while (dismissedList.firstChild) {
        dismissedList.removeChild(dismissedList.firstChild);
      }
      if (list.length === 0) {
        dismissedList.appendChild(
          createEl(doc, "span", {
            className: "ppd-label",
            textContent:
              "No dismissed groups yet. Click 'Not a Duplicate' on any group card to hide false positives.",
          })
        );
        return;
      }
      for (const entry of list) {
        const tier = typeof entry.tier === "string" ? entry.tier.toLowerCase() : "unknown";
        const tierBadgeClass =
          tier === "exact"
            ? "ppd-tier-badge ppd-tier-exact"
            : tier === "visual"
            ? "ppd-tier-badge ppd-tier-visual"
            : tier === "duration"
            ? "ppd-tier-badge ppd-tier-duration"
            : tier === "folders"
            ? "ppd-tier-badge ppd-tier-folders"
            : "ppd-tier-badge ppd-tier-name";

        const infoChildren = [
          createEl(doc, "span", {
            className: tierBadgeClass,
            textContent: tier.toUpperCase(),
          }),
          createEl(doc, "span", {
            className: "ppd-dismissed-label",
            textContent: entry.label || entry.key,
          }),
        ];
        if (entry.dismissedAt) {
          infoChildren.push(
            createEl(doc, "span", {
              className: "ppd-dismissed-date",
              textContent: formatShortDate(entry.dismissedAt),
            })
          );
        }

        const restoreBtn = createEl(doc, "button", {
          className: "ppd-btn ppd-btn-sm",
          type: "button",
          textContent: "Restore",
          onClick: () => onRestoreDismissedGroup(entry.key),
        });

        dismissedList.appendChild(
          createEl(doc, "div", { className: "ppd-dismissed-row" }, [
            createEl(doc, "div", { className: "ppd-dismissed-info" }, infoChildren),
            restoreBtn,
          ])
        );
      }
    }

    function setSelectionSummary({ selectedCount = 0, totalBytes = 0, actionRunning = false } = {}) {
      const count = Number(selectedCount) || 0;
      const bytes = Number(totalBytes) || 0;
      const disabled = Boolean(actionRunning) || count <= 0;
      selectedBadge.textContent = `Selected: ${count} (${formatByteSize(bytes)})`;
      quarantineBtn.disabled = disabled;
      trashBtn.disabled = disabled;
      quarantineBtn.textContent =
        count > 0
          ? `Quarantine (${count} • ${formatByteSize(bytes)})`
          : "Quarantine (_Duplicates_Review)";
      trashBtn.textContent = count > 0 ? `Move to Trash (${count})` : "Move to Trash";
    }

    function setLatestReceipt(receipt, { actionRunning = false } = {}) {
      const items = receipt && Array.isArray(receipt.items) ? receipt.items : [];
      const hasItems = items.length > 0;
      undoMoveBtn.disabled = Boolean(actionRunning) || !hasItems;
      downloadReceiptBtn.disabled = !hasItems;
      undoMoveBtn.textContent = hasItems
        ? `1-Click Undo Move (${items.length})`
        : "1-Click Undo Move";
    }

    function buildPaginationBar(win) {
      const prevBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-sm",
        type: "button",
        textContent: "← Prev",
        disabled: !win.hasPrev,
        onClick: () => onPageChange(win.page - 1),
      });
      const nextBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-sm",
        type: "button",
        textContent: "Next →",
        disabled: !win.hasNext,
        onClick: () => onPageChange(win.page + 1),
      });
      const startNum = win.totalItems === 0 ? 0 : win.startIndex + 1;
      const info = createEl(doc, "span", {
        className: "ppd-page-info",
        textContent: `Page ${win.page} / ${win.totalPages} (showing ${startNum}–${win.endIndex} of ${win.totalItems})`,
      });
      return createEl(doc, "div", { className: "ppd-pagination" }, [prevBtn, info, nextBtn]);
    }

    function isFolderTrashDisabled(folder, isProtectedFlag, quarantineFolderId, quarantinePrefix) {
      if (!folder || typeof folder !== "object") return true;
      if (isProtectedFlag) return true;
      const pid = typeof folder.parentId === "string" ? folder.parentId.trim() : "";
      if (!pid) return true;
      const normPath = normalizeFolderPath(folder.path);
      if (!normPath || normPath === "/") return true;
      if (quarantineFolderId && pid === quarantineFolderId) return true;
      if (quarantinePrefix && isPathProtected(normPath, [quarantinePrefix])) return true;
      return false;
    }

    function renderFolderCard(
      fg,
      protectedFolders,
      selectedSet,
      { quarantineFolderId = "", quarantineFolderName = "_Duplicates_Review" } = {}
    ) {
      const hasProtected = Array.isArray(protectedFolders) && protectedFolders.length > 0;
      const protA = hasProtected && isPathProtected(fg.folderA.path, protectedFolders);
      const protB = hasProtected && isPathProtected(fg.folderB.path, protectedFolders);
      const quarantinePrefix = normalizeProtectedFolderPrefix(quarantineFolderName);
      const jaccardPct = Math.round((Number(fg.jaccard) || 0) * 100);
      const containmentPct = Math.round((Number(fg.containment) || 0) * 100);
      const sharedA = fg.sharedFilesA || [];
      const sharedB = fg.sharedFilesB || [];

      let selectedInA = 0;
      for (let i = 0; i < sharedA.length; i += 1) {
        if (selectedSet.has(sharedA[i].id)) selectedInA += 1;
      }
      let selectableInA = 0;
      if (!hasProtected) {
        selectableInA = sharedA.length;
      } else if (protA) {
        selectableInA = 0;
      } else {
        for (let i = 0; i < sharedA.length; i += 1) {
          if (!isPathProtected(sharedA[i], protectedFolders)) selectableInA += 1;
        }
      }

      let selectedInB = 0;
      for (let i = 0; i < sharedB.length; i += 1) {
        if (selectedSet.has(sharedB[i].id)) selectedInB += 1;
      }
      let selectableInB = 0;
      if (!hasProtected) {
        selectableInB = sharedB.length;
      } else if (protB) {
        selectableInB = 0;
      } else {
        for (let i = 0; i < sharedB.length; i += 1) {
          if (!isPathProtected(sharedB[i], protectedFolders)) selectableInB += 1;
        }
      }

      const totalSelectedInPair = selectedInA + selectedInB;

      const headerLeft = createEl(doc, "div", { className: "ppd-group-title" }, [
        createEl(doc, "span", {
          className: "ppd-tier-badge ppd-tier-folders",
          textContent: "FOLDERS",
        }),
        createEl(doc, "span", {
          textContent: `${fg.sharedHashCount} shared file(s) • Jaccard ${jaccardPct}% • Containment ${containmentPct}%`,
        }),
      ]);

      const dismissFolderBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-sm",
        type: "button",
        title: "Mark this folder pair as Not a Duplicate",
        textContent: "Not a Duplicate",
        onClick: () => onDismissGroup(fg),
      });

      const headerRight = createEl(doc, "div", { className: "ppd-group-header-right" }, [
        createEl(doc, "span", {
          className: "ppd-group-meta",
          textContent: `Recoverable: ${formatByteSize(fg.recoverableBytes)}${totalSelectedInPair > 0 ? ` • ${totalSelectedInPair} selected` : ""}`,
        }),
        dismissFolderBtn,
      ]);

      const folderATitle = createEl(doc, "div", { className: "ppd-row" }, [
        createEl(doc, "span", { className: "ppd-label", textContent: "Folder A (Reference)" }),
        protA ? createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" }) : null,
      ]);
      const folderBTitle = createEl(doc, "div", { className: "ppd-row" }, [
        createEl(doc, "span", { className: "ppd-label", textContent: "Folder B (Overlap Copy)" }),
        protB ? createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" }) : null,
      ]);

      const folderABox = createEl(doc, "div", { className: "ppd-folder-box" }, [
        folderATitle,
        createEl(doc, "div", { className: "ppd-folder-path", textContent: fg.folderA.path }),
        createEl(doc, "div", {
          className: "ppd-group-meta",
          textContent: `${fg.folderA.fileCount} files (${fg.folderA.uniqueHashCount} unique hashes) • ${formatByteSize(fg.folderA.totalBytes)}`,
        }),
      ]);

      const folderBBox = createEl(doc, "div", { className: "ppd-folder-box" }, [
        folderBTitle,
        createEl(doc, "div", { className: "ppd-folder-path", textContent: fg.folderB.path }),
        createEl(doc, "div", {
          className: "ppd-group-meta",
          textContent: `${fg.folderB.fileCount} files (${fg.folderB.uniqueHashCount} unique hashes) • ${formatByteSize(fg.folderB.totalBytes)}`,
        }),
      ]);

      const sampleNames = sharedB
        .slice(0, 5)
        .map((f) => f.name)
        .join(", ");
      const remaining = Math.max(0, sharedB.length - 5);
      const sampleText = sampleNames
        ? `Shared copies in Folder B: ${sampleNames}${remaining > 0 ? ` (+${remaining} more)` : ""}`
        : "";

      const selectABtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-info ppd-btn-sm",
        type: "button",
        textContent: protA
          ? "Folder A Protected"
          : `Select shared copies in Folder A (${selectableInA})`,
        disabled: protA || selectableInA === 0,
        onClick: () => onSelectFolderOverlap(fg, "A"),
      });

      const selectBBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-info ppd-btn-sm",
        type: "button",
        textContent: protB
          ? "Folder B Protected"
          : `Select shared copies in Folder B (${selectableInB})`,
        disabled: protB || selectableInB === 0,
        onClick: () => onSelectFolderOverlap(fg, "B"),
      });

      const trashADisabled = isFolderTrashDisabled(
        fg.folderA,
        protA,
        quarantineFolderId,
        quarantinePrefix
      );
      const trashBDisabled = isFolderTrashDisabled(
        fg.folderB,
        protB,
        quarantineFolderId,
        quarantinePrefix
      );

      const trashABtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-danger ppd-btn-sm",
        type: "button",
        textContent: "Trash Folder A",
        disabled: trashADisabled,
        onClick: () => onRequestTrashFolder(fg, "A"),
      });

      const trashBBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-danger ppd-btn-sm",
        type: "button",
        textContent: "Trash Folder B",
        disabled: trashBDisabled,
        onClick: () => onRequestTrashFolder(fg, "B"),
      });

      const mergeBtoAGuard = validateFolderMergeTargets(fg.folderB, fg.folderA, {
        protectedFolders,
        quarantineFolderId,
        quarantineFolderName,
      });
      const mergeAtoBGuard = validateFolderMergeTargets(fg.folderA, fg.folderB, {
        protectedFolders,
        quarantineFolderId,
        quarantineFolderName,
      });

      const mergeBtoABtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-primary ppd-btn-sm",
        type: "button",
        textContent: "Merge B -> A",
        disabled: !mergeBtoAGuard.ok,
        title: mergeBtoAGuard.ok
          ? `Move unique direct files from ${fg.folderB.path} to ${fg.folderA.path} and quarantine shared duplicates`
          : mergeBtoAGuard.reason,
        onClick: () =>
          onRequestMergeFolders(fg, "B_TO_A", {
            trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
          }),
      });

      const mergeAtoBBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-primary ppd-btn-sm",
        type: "button",
        textContent: "Merge A -> B",
        disabled: !mergeAtoBGuard.ok,
        title: mergeAtoBGuard.ok
          ? `Move unique direct files from ${fg.folderA.path} to ${fg.folderB.path} and quarantine shared duplicates`
          : mergeAtoBGuard.reason,
        onClick: () =>
          onRequestMergeFolders(fg, "A_TO_B", {
            trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
          }),
      });

      const actionButtons = [
        mergeBtoABtn,
        mergeAtoBBtn,
        selectABtn,
        selectBBtn,
        trashABtn,
        trashBBtn,
      ];
      if (!protA && fg.folderA.path && fg.folderA.path !== "/") {
        actionButtons.push(
          createEl(doc, "button", {
            className: "ppd-btn ppd-btn-sm",
            type: "button",
            textContent: "Protect Folder A",
            onClick: () => onAddProtectedFolder(fg.folderA.path),
          })
        );
      }
      if (!protB && fg.folderB.path && fg.folderB.path !== "/") {
        actionButtons.push(
          createEl(doc, "button", {
            className: "ppd-btn ppd-btn-sm",
            type: "button",
            textContent: "Protect Folder B",
            onClick: () => onAddProtectedFolder(fg.folderB.path),
          })
        );
      }

      return createEl(doc, "div", { className: "ppd-group-card" }, [
        createEl(doc, "div", { className: "ppd-group-header" }, [headerLeft, headerRight]),
        createEl(doc, "div", { className: "ppd-folder-card-body" }, [
          createEl(doc, "div", { className: "ppd-folder-pair" }, [folderABox, folderBBox]),
          sampleText ? createEl(doc, "div", { className: "ppd-folder-samples", textContent: sampleText }) : null,
          createEl(doc, "div", { className: "ppd-row" }, actionButtons),
        ]),
      ]);
    }

    function renderGroups({
      groups = [],
      folderGroups = [],
      tier = activeTier,
      page = 1,
      pageSize = DEFAULT_GROUP_PAGE_SIZE,
      totalCachedFiles = 0,
      totalAllGroups = 0,
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = "_Duplicates_Review",
      selectedSet = new Set(),
      offendingGroupKeys = [],
      sortItemsFn = (items) => items,
    } = {}) {
      while (groupsContainer.firstChild) {
        groupsContainer.removeChild(groupsContainer.firstChild);
      }

      const isFolderTab = tier === "folders";
      const sourceList = isFolderTab ? folderGroups || [] : groups || [];

      if (!sourceList || sourceList.length === 0) {
        let emptyMsg = "No duplicate groups match the current tab and filters. Try clearing filters or switching presets.";
        if (totalCachedFiles === 0) {
          emptyMsg = "No cached files yet. Run a scan or import a cached JSON file.";
        } else if (isFolderTab) {
          emptyMsg =
            "No overlapping duplicate folders found at the current preset threshold (folders need at least 2 hashed files and cannot be parent/subfolder pairs).";
        } else if (totalAllGroups === 0) {
          emptyMsg = `No duplicate groups found across ${totalCachedFiles} cached file(s).`;
        }

        groupsContainer.appendChild(
          createEl(doc, "div", {
            className: "ppd-empty",
            textContent: emptyMsg,
          })
        );
        return;
      }

      const win = sliceGroupWindow(sourceList, { page, pageSize });
      const frag = doc.createDocumentFragment();

      if (win.totalPages > 1) {
        frag.appendChild(buildPaginationBar(win));
      }

      if (isFolderTab) {
        for (const fg of win.items) {
          frag.appendChild(
            renderFolderCard(fg, protectedFolders, selectedSet, {
              quarantineFolderId,
              quarantineFolderName,
            })
          );
        }
      } else {
        const offendingSet = new Set(offendingGroupKeys || []);
        for (const group of win.items) {
          const isLocked = offendingSet.has(group.key);
          const tierBadgeClass =
            group.tier === "exact"
              ? "ppd-tier-badge ppd-tier-exact"
              : group.tier === "visual"
              ? "ppd-tier-badge ppd-tier-visual"
              : group.tier === "duration"
              ? "ppd-tier-badge ppd-tier-duration"
              : "ppd-tier-badge ppd-tier-name";

          const headerLeft = createEl(doc, "div", { className: "ppd-group-title" }, [
            createEl(doc, "span", {
              className: tierBadgeClass,
              textContent: group.tier.toUpperCase(),
            }),
            createEl(doc, "span", { textContent: group.label }),
          ]);

          if (isLocked) {
            headerLeft.appendChild(
              createEl(doc, "span", {
                className: "ppd-lock-badge",
                textContent: "ALL COPIES SELECTED (BLOCKED)",
              })
            );
          }

          const dismissGroupBtn = createEl(doc, "button", {
            className: "ppd-btn ppd-btn-sm",
            type: "button",
            title: "Mark this group as Not a Duplicate",
            textContent: "Not a Duplicate",
            onClick: () => onDismissGroup(group),
          });

          const headerRight = createEl(doc, "div", { className: "ppd-group-header-right" }, [
            createEl(doc, "span", {
              className: "ppd-group-meta",
              textContent: `${group.count} items • Recoverable: ${formatByteSize(group.recoverableBytes)}`,
            }),
            dismissGroupBtn,
          ]);

          const card = createEl(
            doc,
            "div",
            { className: `ppd-group-card${isLocked ? " locked-error" : ""}` },
            [createEl(doc, "div", { className: "ppd-group-header" }, [headerLeft, headerRight])]
          );

          const orderedItems = sortItemsFn(group.items);
          for (const item of orderedItems) {
            const itemProtected = isPathProtected(item, protectedFolders);
            const checked = !itemProtected && selectedSet.has(item.id);
            const checkbox = createEl(doc, "input", {
              type: "checkbox",
              checked,
              disabled: itemProtected,
              title: itemProtected
                ? "Protected folder — remove from Protected Folders to select"
                : "Select file",
              onChange: () => onToggleItem(item.id, checkbox.checked),
            });

            let thumbNode;
            if (typeof item.thumbnail_link === "string" && item.thumbnail_link.startsWith("https://")) {
              thumbNode = createEl(doc, "img", {
                className: "ppd-thumb",
                src: item.thumbnail_link,
                alt: "",
                title: "Quick Preview",
                loading: "lazy",
                onClick: () => onPreviewItem(item),
              });
            } else {
              thumbNode = createEl(doc, "div", {
                className: "ppd-thumb-placeholder",
                title: "Quick Preview",
                textContent: item.file_extension ? item.file_extension.toUpperCase() : "FILE",
                onClick: () => onPreviewItem(item),
              });
            }

            const resText =
              item.width && item.height ? `${item.width}x${item.height}` : "--";
            const shortHash = item.hash ? item.hash.slice(0, 10) : "no-hash";

            const metaChildren = [
              createEl(doc, "span", { textContent: formatByteSize(item.size) }),
              createEl(doc, "span", { textContent: `Dur: ${formatDurationLabel(item.duration)}` }),
              createEl(doc, "span", { textContent: `Res: ${resText}` }),
              createEl(doc, "span", { textContent: `Created: ${formatShortDate(item.created_time)}` }),
              createEl(doc, "span", { textContent: `Hash: ${shortHash}` }),
            ];
            if (item.dhash) {
              metaChildren.push(createEl(doc, "span", { textContent: `dHash: ${item.dhash.slice(0, 8)}` }));
            }

            const previewBtn = createEl(doc, "button", {
              className: "ppd-btn ppd-btn-sm",
              type: "button",
              textContent: "Preview",
              onClick: () => onPreviewItem(item),
            });

            const itemFolder = extractItemFolderPath(item);
            const actionsChildren = [previewBtn];
            if (!itemProtected && itemFolder && itemFolder !== "/") {
              actionsChildren.push(
                createEl(doc, "button", {
                  className: "ppd-btn ppd-btn-sm",
                  type: "button",
                  title: `Protect ${itemFolder}`,
                  textContent: "Protect Folder",
                  onClick: () => onAddProtectedFolder(itemFolder),
                })
              );
            }

            const openLink = createEl(doc, "a", {
              className: "ppd-item-link",
              href: buildOpenFolderHref(appOrigin, item.parent_id),
              target: "_blank",
              rel: "noopener noreferrer",
              textContent: "Open Folder",
            });
            actionsChildren.push(openLink);

            const nameLineChildren = [
              createEl(doc, "div", { className: "ppd-item-name", title: item.name, textContent: item.name }),
            ];
            if (itemProtected) {
              nameLineChildren.push(
                createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" })
              );
            }

            const row = createEl(
              doc,
              "div",
              {
                className: `ppd-item-row${checked ? " selected" : ""}${itemProtected ? " protected-row" : ""}`,
              },
              [
                checkbox,
                thumbNode,
                createEl(doc, "div", { className: "ppd-item-main" }, [
                  createEl(doc, "div", { className: "ppd-item-name-line" }, nameLineChildren),
                  createEl(doc, "div", { className: "ppd-item-path", title: item.path, textContent: item.path }),
                  createEl(doc, "div", { className: "ppd-item-meta" }, metaChildren),
                ]),
                createEl(doc, "div", { className: "ppd-item-actions" }, actionsChildren),
              ]
            );
            card.appendChild(row);
          }

          frag.appendChild(card);
        }
      }

      if (win.totalPages > 1) {
        frag.appendChild(buildPaginationBar(win));
      }

      groupsContainer.appendChild(frag);
    }

    return {
      host,
      shadow,
      mount,
      openModal,
      closeModal,
      setStatus,
      setProgress,
      setScanState,
      setHashState,
      setHashProgress,
      setActionRunning,
      setBatchExactBCount,
      showAuthPause,
      hideAuthPause,
      setCacheCount,
      setDetectedFolderId,
      setTierCounts,
      setRecoverableSummary,
      setProtectedFolders,
      setDismissedGroups,
      setSelectionSummary,
      setLatestReceipt,
      renderGroups,
      openConfirmModal,
      closeConfirmModal,
      openPreviewModal,
      setPreviewDetail,
      closePreviewModal,
      isAutoDownloadReceiptEnabled: () => Boolean(autoDownloadReceiptCheckbox.checked),
      setAutoDownloadReceiptEnabled: (val) => {
        autoDownloadReceiptCheckbox.checked = Boolean(val);
      },
      openEmptyFoldersModal,
      closeEmptyFoldersModal,
      setEmptyFoldersState,
      setEmptyFoldersProgress,
      setEmptyFoldersCandidates,
    };
  }

  // === MODULE: src/main.js ===
  function triggerJsonDownload(filename, dataObj) {
    const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Validates that a folder target is safe to trash as a whole folder.
   * Rejects empty/missing parentId, root "/", quarantine folder (by ID or path),
   * and any Protected Folder.
   */
  function validateTrashFolderTarget(
    folder,
    {
      protectedFolders = [],
      quarantineFolderId = "",
      quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
    } = {}
  ) {
    if (!folder || typeof folder !== "object") {
      return { ok: false, reason: "Invalid folder target." };
    }
    const parentId = typeof folder.parentId === "string" ? folder.parentId.trim() : "";
    if (!parentId) {
      return { ok: false, reason: "Cannot trash folder without a valid PikPak folder ID." };
    }
    const normPath = normalizeFolderPath(folder.path);
    if (!normPath || normPath === "/") {
      return { ok: false, reason: "Cannot trash root folder '/'." };
    }
    const cleanQuarantineId =
      typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    if (cleanQuarantineId && parentId === cleanQuarantineId) {
      return { ok: false, reason: "Cannot trash the Quarantine folder." };
    }
    const quarantinePrefix = normalizeProtectedFolderPrefix(quarantineFolderName);
    if (quarantinePrefix && isPathProtected(normPath, [quarantinePrefix])) {
      return { ok: false, reason: `Cannot trash Quarantine folder "${normPath}".` };
    }
    if (isPathProtected(normPath, protectedFolders)) {
      return {
        ok: false,
        reason: `Blocked: "${normPath}" is a Protected Folder. Remove it from Protected Folders first.`,
      };
    }
    return { ok: true, reason: "", parentId, path: normPath };
  }

  /**
   * Collects unique candidate parent folders from trashed items, excluding root (""),
   * quarantine folder (by ID or path), and any protected folder path.
   */
  function collectEmptyFolderCandidates(
    trashedItems,
    {
      quarantineFolderId = "",
      quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
      protectedFolders = [],
    } = {}
  ) {
    const cleanQuarantineId = typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    const quarantinePrefix = normalizeProtectedFolderPrefix(quarantineFolderName);
    const quarantinePrefixes = quarantinePrefix ? [quarantinePrefix] : [];
    const byParentId = new Map();
    const excludedParentIds = new Set();

    for (const item of Array.isArray(trashedItems) ? trashedItems : []) {
      if (!item || typeof item !== "object") continue;
      const parentId = typeof item.parent_id === "string" ? item.parent_id.trim() : "";
      if (!parentId) continue;
      if (cleanQuarantineId && parentId === cleanQuarantineId) {
        excludedParentIds.add(parentId);
        continue;
      }

      const folderPath = extractItemFolderPath(item);
      if (quarantinePrefixes.length > 0 && folderPath && isPathProtected(folderPath, quarantinePrefixes)) {
        excludedParentIds.add(parentId);
        continue;
      }
      if (folderPath && isPathProtected(folderPath, protectedFolders)) {
        excludedParentIds.add(parentId);
        continue;
      }

      if (!byParentId.has(parentId)) {
        byParentId.set(parentId, { parentId, folderPath });
      }
    }

    const candidates = [];
    for (const [parentId, entry] of byParentId.entries()) {
      if (!excludedParentIds.has(parentId)) {
        candidates.push(entry);
      }
    }
    return candidates;
  }

  /**
   * Live-verifies candidate parent folders via PikPak API and trashes only those
   * confirmed to have 0 remaining files/subfolders.
   */
  async function trashVerifiedEmptyFolders({
    apiBase,
    trashedItems = [],
    quarantineFolderId = "",
    quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
    protectedFolders = [],
    controller = null,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    onStatus = null,
    onRetry = null,
    onAuthPause = null,
  } = {}) {
    const candidates = collectEmptyFolderCandidates(trashedItems, {
      quarantineFolderId,
      quarantineFolderName,
      protectedFolders,
    });

    if (candidates.length === 0) {
      return {
        candidateCount: 0,
        trashedFolderIds: [],
        keptNonEmptyCount: 0,
        cancelled: false,
      };
    }

    if (typeof onStatus === "function") {
      onStatus(`Checking ${candidates.length} folder(s) for emptiness...`);
    }

    const checkRes = await findEmptyFolderIds({
      apiBase,
      folderIds: candidates.map((c) => c.parentId),
      controller,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      onRetry,
      onAuthPause,
      onProgress({ checked, total }) {
        if (typeof onStatus === "function") {
          onStatus(`Checking ${total} folder(s) for emptiness (${checked}/${total})...`);
        }
      },
    });

    if (checkRes.cancelled) {
      return {
        candidateCount: candidates.length,
        trashedFolderIds: [],
        keptNonEmptyCount: checkRes.nonEmptyIds.length,
        cancelled: true,
      };
    }

    if (checkRes.emptyIds.length === 0) {
      return {
        candidateCount: candidates.length,
        trashedFolderIds: [],
        keptNonEmptyCount: checkRes.nonEmptyIds.length,
        cancelled: false,
      };
    }

    if (typeof onStatus === "function") {
      onStatus(`Trashing ${checkRes.emptyIds.length} verified empty folder(s)...`);
    }

    const trashRes = await batchTrashFiles({
      apiBase,
      ids: checkRes.emptyIds,
      controller,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      onRetry,
      onAuthPause,
    });

    return {
      candidateCount: candidates.length,
      trashedFolderIds: trashRes.trashedIds,
      keptNonEmptyCount: checkRes.nonEmptyIds.length,
      cancelled: Boolean(trashRes.cancelled),
    };
  }

  /**
   * Live-verifies and trashes user-selected empty folder candidates:
   * - Re-verifies each leaf folder via `isFolderLiveEmpty` and each subtree folder recursively
   *   via `scanEmptyFoldersLive` (requiring 0 non-trashed files and 0 protected/quarantine descendants).
   * - Skips any folder that is no longer empty, became protected, is root, or is quarantine.
   * - Trashes verified-empty folder IDs via `batchTrashFiles` (50/chunk).
   */
  async function executeTrashEmptyFoldersLive({
    apiBase,
    selectedFolders = [],
    protectedFolders = [],
    quarantineFolderId = "",
    quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    randomFn,
    controller = null,
    onStatus = null,
    onRetry,
    onAuthPause,
  } = {}) {
    const activeController = controller || createActionController();
    const cleanQuarantineId =
      typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    const quarantinePrefix = normalizeProtectedFolderPrefix(
      quarantineFolderName || DEFAULT_QUARANTINE_FOLDER_NAME
    );

    const isDisallowedFolder = (id, rawPath) => {
      const cleanId = typeof id === "string" ? id.trim() : "";
      const normPath = normalizeFolderPath(rawPath);
      if (!cleanId || !normPath || normPath === "/") return true;
      if (cleanQuarantineId && cleanId === cleanQuarantineId) return true;
      if (quarantinePrefix && isPathProtected(normPath, [quarantinePrefix])) return true;
      if (isPathProtected(normPath, protectedFolders)) return true;
      return false;
    };

    const uniqueFolders = [];
    const seenIds = new Set();
    for (const item of Array.isArray(selectedFolders) ? selectedFolders : []) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      uniqueFolders.push({
        id,
        path: normalizeFolderPath(item.path),
        emptyKind: item.emptyKind === "subtree" ? "subtree" : "leaf",
      });
    }

    const verifiedEmptyIds = [];
    const skippedIds = [];
    let cancelled = false;

    for (let i = 0; i < uniqueFolders.length; i += 1) {
      if (activeController.signal.aborted || activeController.getState() === "cancelled") {
        cancelled = true;
        break;
      }
      const folder = uniqueFolders[i];
      if (typeof onStatus === "function") {
        onStatus(`Live-verifying empty folder ${i + 1}/${uniqueFolders.length}: ${folder.path}...`);
      }

      if (isDisallowedFolder(folder.id, folder.path)) {
        skippedIds.push(folder.id);
        continue;
      }

      let stillEmpty = false;
      try {
        if (folder.emptyKind === "subtree") {
          const subNodes = await scanEmptyFoldersLive({
            apiBase,
            rootParentId: folder.id,
            rootPath: folder.path,
            concurrency: 2,
            delayMs: 100,
            fetchFn,
            getLocalStorage,
            getSessionStorage,
            maxRetries,
            maxAuthRetries,
            baseBackoffMs,
            maxBackoffMs,
            sleepFn,
            randomFn,
            controller: activeController,
            onRetry,
            onAuthPause,
          });
          if (subNodes.cancelled || activeController.signal.aborted || activeController.getState() === "cancelled") {
            cancelled = true;
            break;
          }
          stillEmpty =
            Array.isArray(subNodes) &&
            subNodes.length > 0 &&
            subNodes.every(
              (n) =>
                n &&
                Number(n.directFileCount) === 0 &&
                !isDisallowedFolder(n.id, n.path)
            );
        } else {
          stillEmpty = await isFolderLiveEmpty({
            apiBase,
            folderId: folder.id,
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
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          break;
        }
        stillEmpty = false;
      }

      if (activeController.signal.aborted || activeController.getState() === "cancelled") {
        cancelled = true;
        break;
      }

      if (stillEmpty) {
        verifiedEmptyIds.push(folder.id);
      } else {
        skippedIds.push(folder.id);
      }
    }

    if (cancelled || verifiedEmptyIds.length === 0) {
      return {
        trashedIds: [],
        skippedIds,
        skippedCount: skippedIds.length,
        verifiedCount: verifiedEmptyIds.length,
        cancelled,
      };
    }

    if (typeof onStatus === "function") {
      onStatus(`Moving ${verifiedEmptyIds.length} verified empty folder(s) to PikPak Trash...`);
    }

    const trashRes = await batchTrashFiles({
      apiBase,
      ids: verifiedEmptyIds,
      chunkSize,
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

    return {
      trashedIds: trashRes.trashedIds,
      skippedIds,
      skippedCount: skippedIds.length,
      verifiedCount: verifiedEmptyIds.length,
      cancelled: Boolean(trashRes.cancelled),
    };
  }

  /**
   * Live-verified Folder Merge orchestrator:
   * a) Re-lists source & target live with full pagination, rebuilds plan, and aborts for
   *    reconfirmation if `{ toMove, toQuarantine, conflicts }` changed since confirmation.
   * b) Creates ONE progressive Undo receipt (`sourceFolder.parentId` as `original_parent_id`)
   *    and moves `toMove` files to target via `batchMoveFiles`.
   * c) Re-lists target live and verifies every moved file ID arrived before quarantining.
   * d) For each `toQuarantine` file, verifies a live `hash + size` counterpart (`id !== source.id`)
   *    exists in target, then moves source copy to `_Duplicates_Review` and appends to the SAME receipt.
   * e) Trashes source folder ONLY if `trashEmptyFolders` is ON AND `isFolderLiveEmpty` returns true.
   */
  async function executeFolderMergeLive({
    apiBase,
    sourceFolder,
    targetFolder,
    confirmedPlan,
    quarantineFolderId = "",
    quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
    protectedFolders = [],
    trashEmptyFolders = false,
    cacheDb,
    controller = null,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    now = () => new Date(),
    onStatus = null,
    onRetry = null,
    onAuthPause = null,
    onReceiptDownload = null,
    prelistedSource = null,
    prelistedTarget = null,
    manageReceipt = true,
    onReceiptItemsUpdate = null,
  } = {}) {
    const activeController = controller || createActionController();
    const apiCommon = {
      apiBase,
      controller: activeController,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      onRetry,
      onAuthPause,
    };

    let activeQuarantineId = typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";

    const setStatusMsg = (msg) => {
      if (typeof onStatus === "function") onStatus(msg);
    };

    // Step a: Re-list source & target live with full pagination and rebuild plan
    setStatusMsg(`Verifying live contents of "${sourceFolder?.path || ""}" and "${targetFolder?.path || ""}"...`);

    const preGuard = validateFolderMergeTargets(sourceFolder, targetFolder, {
      protectedFolders,
      quarantineFolderId: activeQuarantineId,
      quarantineFolderName,
    });
    if (!preGuard.ok) {
      return {
        status: "blocked",
        reason: preGuard.reason,
        livePlan: null,
        movedIds: [],
        quarantinedIds: [],
        unverifiedQuarantineIds: [],
        conflicts: [],
        locationUpdates: [],
        receipt: null,
        trashedSourceFolder: false,
        quarantineFolderId: activeQuarantineId,
      };
    }

    let liveSource = prelistedSource;
    let liveTarget = prelistedTarget;
    if (!liveSource || !liveTarget) {
      try {
        if (!liveSource) {
          liveSource = await listFolderChildrenLive({
            ...apiCommon,
            folderId: preGuard.sourceFolder.parentId,
            folderPath: preGuard.sourceFolder.path,
          });
        }
        if (!liveTarget) {
          liveTarget = await listFolderChildrenLive({
            ...apiCommon,
            folderId: preGuard.targetFolder.parentId,
            folderPath: preGuard.targetFolder.path,
          });
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          return {
            status: "cancelled",
            reason: "Folder merge cancelled during live verification.",
            livePlan: null,
            movedIds: [],
            quarantinedIds: [],
            unverifiedQuarantineIds: [],
            conflicts: [],
            locationUpdates: [],
            receipt: null,
            trashedSourceFolder: false,
            quarantineFolderId: activeQuarantineId,
          };
        }
        throw err;
      }
    }

    const livePlan = buildFolderMergePlan({
      sourceFolder: preGuard.sourceFolder,
      targetFolder: preGuard.targetFolder,
      sourceFiles: liveSource.files,
      targetFiles: liveTarget.files,
      protectedFolders,
      quarantineFolderId: activeQuarantineId,
      quarantineFolderName,
    });

    if (!livePlan.ok) {
      return {
        status: "blocked",
        reason: livePlan.reason,
        livePlan,
        movedIds: [],
        quarantinedIds: [],
        unverifiedQuarantineIds: [],
        conflicts: [],
        locationUpdates: [],
        receipt: null,
        trashedSourceFolder: false,
        quarantineFolderId: activeQuarantineId,
      };
    }

    if (!areFolderMergePlansEqual(confirmedPlan, livePlan)) {
      return {
        status: "stale_plan",
        reason:
          "Folder contents changed since preview. Review the updated live plan and confirm again.",
        livePlan,
        movedIds: [],
        quarantinedIds: [],
        unverifiedQuarantineIds: [],
        conflicts: livePlan.conflicts,
        locationUpdates: [],
        receipt: null,
        trashedSourceFolder: false,
        quarantineFolderId: activeQuarantineId,
      };
    }

    // Step b: Create ONE progressive Undo receipt covering both moved and quarantined files
    const allPlannedItems = [...livePlan.toMove, ...livePlan.toQuarantine].map((f) => ({
      id: f.id,
      name: f.name,
      original_parent_id: livePlan.sourceFolder.parentId,
      original_path: f.path || `${livePlan.sourceFolder.path}/${f.name}`,
    }));

    const plannedReceipt =
      allPlannedItems.length > 0
        ? buildMoveReceipt({
            targetFolderId: livePlan.targetFolder.parentId,
            items: allPlannedItems,
            now: typeof now === "function" ? now() : now,
            status: "in_progress",
          })
        : null;

    let receiptSavedOnce = false;
    let confirmedReceiptIds = [];
    let movedIds = [];
    let quarantinedIds = [];
    let unverifiedQuarantineIds = [];
    const locationUpdates = [];
    let latestSavedReceipt = null;

    async function persistProgressiveReceipt(status, uncertainIds = []) {
      if (!plannedReceipt) return null;
      if (!manageReceipt) {
        if (typeof onReceiptItemsUpdate === "function") {
          const filtered =
            confirmedReceiptIds.length > 0 || uncertainIds.length > 0
              ? filterReceiptToMovedIds(plannedReceipt, confirmedReceiptIds, {
                  status,
                  uncertainIds,
                })
              : null;
          await onReceiptItemsUpdate({
            items: filtered ? filtered.items : [],
            status,
            uncertainIds,
          });
        }
        return null;
      }
      if (!cacheDb) return null;
      if (confirmedReceiptIds.length === 0 && uncertainIds.length === 0) {
        if (receiptSavedOnce) {
          await cacheDb.deleteReceipt(plannedReceipt.receiptId);
          receiptSavedOnce = false;
        }
        latestSavedReceipt = null;
        return null;
      }
      const filtered = filterReceiptToMovedIds(plannedReceipt, confirmedReceiptIds, {
        status,
        uncertainIds,
      });
      await cacheDb.saveReceipt(filtered);
      receiptSavedOnce = true;
      latestSavedReceipt = filtered;
      return filtered;
    }

    async function recordLocationUpdates(items, newParentId, newFolderPath) {
      const cleanFolder = newFolderPath.replace(/\/+$/, "");
      const updates = items.map((item) => ({
        id: item.id,
        parent_id: newParentId,
        path: `${cleanFolder}/${item.name}`,
      }));
      if (updates.length > 0) {
        if (cacheDb) {
          await cacheDb.updateFilesLocation(updates);
        }
        locationUpdates.push(...updates);
      }
    }

    // Move unique files (`toMove`) to target folder
    if (livePlan.toMove.length > 0) {
      setStatusMsg(
        `Moving ${livePlan.toMove.length} unique file(s) from "${livePlan.sourceFolder.path}" to "${livePlan.targetFolder.path}"...`
      );
      try {
        const moveRes = await batchMoveFiles({
          ...apiCommon,
          ids: livePlan.toMove.map((f) => f.id),
          targetParentId: livePlan.targetFolder.parentId,
          chunkSize,
          async onChunkSuccess(_chunk, confirmedMovedSoFar) {
            confirmedReceiptIds = confirmedMovedSoFar.slice();
            await persistProgressiveReceipt("in_progress");
          },
          onProgress({ processed, total, chunkIndex, chunkCount }) {
            setStatusMsg(
              `Merging: moved ${processed}/${total} unique file(s) (chunk ${chunkIndex}/${chunkCount})...`
            );
          },
        });
        movedIds = moveRes.movedIds.slice();
        confirmedReceiptIds = movedIds.slice();

        if (moveRes.cancelled) {
          const movedSet = new Set(movedIds);
          await recordLocationUpdates(
            livePlan.toMove.filter((f) => movedSet.has(f.id)),
            livePlan.targetFolder.parentId,
            livePlan.targetFolder.path
          );
          const r = await persistProgressiveReceipt("partial_cancelled");
          if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
          return {
            status: "cancelled",
            reason: `Folder merge cancelled after moving ${movedIds.length}/${livePlan.toMove.length} unique file(s).`,
            livePlan,
            movedIds,
            quarantinedIds: [],
            unverifiedQuarantineIds: [],
            conflicts: livePlan.conflicts,
            locationUpdates,
            receipt: r,
            trashedSourceFolder: false,
            quarantineFolderId: activeQuarantineId,
          };
        }
      } catch (err) {
        movedIds = Array.isArray(err && err.movedIds) ? err.movedIds.slice() : movedIds;
        confirmedReceiptIds = movedIds.slice();
        const isNetworkMidFlight = (!err || !err.status || err.status === 0) && err?.name !== "AbortError";
        const uncertainIds =
          isNetworkMidFlight && Array.isArray(err.failedChunkIds) ? err.failedChunkIds : [];
        const movedSet = new Set(movedIds);
        await recordLocationUpdates(
          livePlan.toMove.filter((f) => movedSet.has(f.id)),
          livePlan.targetFolder.parentId,
          livePlan.targetFolder.path
        );
        const r = await persistProgressiveReceipt("partial_error", uncertainIds);
        if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
        return {
          status: "error",
          reason: `Folder merge stopped during Move after ${movedIds.length}/${livePlan.toMove.length} file(s): ${err && err.message ? err.message : String(err)}`,
          livePlan,
          movedIds,
          quarantinedIds: [],
          unverifiedQuarantineIds: [],
          conflicts: livePlan.conflicts,
          locationUpdates,
          receipt: r,
          trashedSourceFolder: false,
          quarantineFolderId: activeQuarantineId,
        };
      }
    }

    // Step c: Re-list target live and verify every moved file ID arrived
    let liveTargetAfterMove = liveTarget;
    if (movedIds.length > 0) {
      setStatusMsg(`Verifying ${movedIds.length} moved file(s) arrived in "${livePlan.targetFolder.path}"...`);
      try {
        liveTargetAfterMove = await listFolderChildrenLive({
          ...apiCommon,
          folderId: livePlan.targetFolder.parentId,
          folderPath: livePlan.targetFolder.path,
        });
      } catch (err) {
        const status = err && err.name === "AbortError" ? "cancelled" : "error";
        const r = await persistProgressiveReceipt(
          status === "cancelled" ? "partial_cancelled" : "partial_error"
        );
        if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
        return {
          status,
          reason:
            status === "cancelled"
              ? "Folder merge cancelled while verifying moved files. Partial Undo receipt saved."
              : `Failed to verify moved files in target: ${err && err.message ? err.message : String(err)}`,
          livePlan,
          movedIds,
          quarantinedIds: [],
          unverifiedQuarantineIds: [],
          conflicts: livePlan.conflicts,
          locationUpdates,
          receipt: r,
          trashedSourceFolder: false,
          quarantineFolderId: activeQuarantineId,
        };
      }

      const arrivedIdSet = new Set(liveTargetAfterMove.files.map((f) => f.id));
      const arrivedMovedIds = movedIds.filter((id) => arrivedIdSet.has(id));
      const missingMovedIds = movedIds.filter((id) => !arrivedIdSet.has(id));

      const arrivedSet = new Set(arrivedMovedIds);
      await recordLocationUpdates(
        livePlan.toMove.filter((f) => arrivedSet.has(f.id)),
        livePlan.targetFolder.parentId,
        livePlan.targetFolder.path
      );

      if (missingMovedIds.length > 0) {
        const r = await persistProgressiveReceipt("partial_error");
        if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
        return {
          status: "verify_failed",
          reason: `Verification failed: ${missingMovedIds.length} moved file(s) not found in "${livePlan.targetFolder.path}". Stopped before quarantining duplicates; partial Undo receipt saved.`,
          livePlan,
          movedIds,
          arrivedMovedIds,
          missingMovedIds,
          quarantinedIds: [],
          unverifiedQuarantineIds: [],
          conflicts: livePlan.conflicts,
          locationUpdates,
          receipt: r,
          trashedSourceFolder: false,
          quarantineFolderId: activeQuarantineId,
        };
      }
    }

    // Step d: Verify live hash + size match in target for each toQuarantine file, then quarantine
    if (livePlan.toQuarantine.length > 0) {
      const liveTargetExactMap = new Map();
      for (const tf of liveTargetAfterMove.files) {
        const key = getExactContentKey(tf);
        if (!key) continue;
        let idSet = liveTargetExactMap.get(key);
        if (!idSet) {
          idSet = new Set();
          liveTargetExactMap.set(key, idSet);
        }
        idSet.add(tf.id);
      }

      const verifiedQuarantine = [];
      for (const qf of livePlan.toQuarantine) {
        const key = getExactContentKey(qf);
        let hasLiveCounterpart = false;
        if (key && liveTargetExactMap.has(key)) {
          for (const tid of liveTargetExactMap.get(key)) {
            if (tid !== qf.id) {
              hasLiveCounterpart = true;
              break;
            }
          }
        }
        if (hasLiveCounterpart) {
          verifiedQuarantine.push(qf);
        } else {
          unverifiedQuarantineIds.push(qf.id);
        }
      }

      if (verifiedQuarantine.length > 0) {
        let qFolder = null;
        try {
          setStatusMsg(`Finding or creating quarantine folder '${quarantineFolderName}'...`);
          qFolder = await findOrCreateQuarantineFolder({
            ...apiCommon,
            name: quarantineFolderName,
          });
          activeQuarantineId = qFolder.id;
          if (cacheDb) {
            await cacheDb.setMeta("quarantineFolderId", qFolder.id);
          }

          setStatusMsg(
            `Quarantining ${verifiedQuarantine.length} verified duplicate(s) from "${livePlan.sourceFolder.path}"...`
          );
          const qRes = await batchMoveFiles({
            ...apiCommon,
            ids: verifiedQuarantine.map((f) => f.id),
            targetParentId: qFolder.id,
            chunkSize,
            async onChunkSuccess(_chunk, confirmedQSoFar) {
              confirmedReceiptIds = [...movedIds, ...confirmedQSoFar];
              await persistProgressiveReceipt("in_progress");
            },
            onProgress({ processed, total, chunkIndex, chunkCount }) {
              setStatusMsg(
                `Merging: quarantined ${processed}/${total} shared duplicate(s) (chunk ${chunkIndex}/${chunkCount})...`
              );
            },
          });

          quarantinedIds = qRes.movedIds.slice();
          confirmedReceiptIds = [...movedIds, ...quarantinedIds];

          const qMovedSet = new Set(quarantinedIds);
          await recordLocationUpdates(
            verifiedQuarantine.filter((f) => qMovedSet.has(f.id)),
            qFolder.id,
            `/${qFolder.name}`
          );

          if (qRes.cancelled) {
            const r = await persistProgressiveReceipt("partial_cancelled");
            if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
            return {
              status: "cancelled",
              reason: `Folder merge cancelled during quarantine (${movedIds.length} moved, ${quarantinedIds.length}/${verifiedQuarantine.length} quarantined).`,
              livePlan,
              movedIds,
              quarantinedIds,
              unverifiedQuarantineIds,
              conflicts: livePlan.conflicts,
              locationUpdates,
              receipt: r,
              trashedSourceFolder: false,
              quarantineFolderId: activeQuarantineId,
            };
          }
        } catch (err) {
          const errMoved = Array.isArray(err && err.movedIds) ? err.movedIds.slice() : [];
          quarantinedIds = errMoved;
          confirmedReceiptIds = [...movedIds, ...quarantinedIds];
          const isNetworkMidFlight =
            (!err || !err.status || err.status === 0) && err?.name !== "AbortError";
          const uncertainIds =
            isNetworkMidFlight && Array.isArray(err.failedChunkIds) ? err.failedChunkIds : [];
          if (qFolder && quarantinedIds.length > 0) {
            const qMovedSet = new Set(quarantinedIds);
            await recordLocationUpdates(
              verifiedQuarantine.filter((f) => qMovedSet.has(f.id)),
              qFolder.id,
              `/${qFolder.name}`
            );
          }
          const r = await persistProgressiveReceipt("partial_error", uncertainIds);
          if (r && typeof onReceiptDownload === "function") onReceiptDownload(r);
          return {
            status: "error",
            reason: `Folder merge failed during Quarantine (${movedIds.length} moved, ${quarantinedIds.length} quarantined): ${err && err.message ? err.message : String(err)}`,
            livePlan,
            movedIds,
            quarantinedIds,
            unverifiedQuarantineIds,
            conflicts: livePlan.conflicts,
            locationUpdates,
            receipt: r,
            trashedSourceFolder: false,
            quarantineFolderId: activeQuarantineId,
          };
        }
      }
    }

    // Finalize progressive Undo receipt
    const finalReceiptStatus = unverifiedQuarantineIds.length > 0 ? "partial_error" : "completed";
    latestSavedReceipt = await persistProgressiveReceipt(finalReceiptStatus);
    if (latestSavedReceipt && typeof onReceiptDownload === "function") {
      onReceiptDownload(latestSavedReceipt);
    }

    // Step e: Trash source folder ONLY if toggle is ON AND isFolderLiveEmpty returns true
    let trashedSourceFolder = false;
    if (trashEmptyFolders) {
      const trashGuard = validateTrashFolderTarget(livePlan.sourceFolder, {
        protectedFolders,
        quarantineFolderId: activeQuarantineId,
        quarantineFolderName,
      });
      if (trashGuard.ok) {
        setStatusMsg(`Checking if source folder "${livePlan.sourceFolder.path}" is now empty...`);
        const isEmpty = await isFolderLiveEmpty({
          ...apiCommon,
          folderId: livePlan.sourceFolder.parentId,
        });
        if (isEmpty) {
          try {
            setStatusMsg(`Trashing verified empty source folder "${livePlan.sourceFolder.path}"...`);
            const trashRes = await batchTrashFiles({
              ...apiCommon,
              ids: [livePlan.sourceFolder.parentId],
            });
            trashedSourceFolder = trashRes.trashedIds.includes(livePlan.sourceFolder.parentId);
          } catch {
            trashedSourceFolder = false;
          }
        }
      }
    }

    return {
      status: "completed",
      reason: "",
      livePlan,
      movedIds,
      quarantinedIds,
      unverifiedQuarantineIds,
      conflicts: livePlan.conflicts,
      locationUpdates,
      receipt: latestSavedReceipt,
      trashedSourceFolder,
      quarantineFolderId: activeQuarantineId,
    };
  }

  /**
   * Live-verified orchestrator for "Batch Clean 100% Folder B":
   * - Mode 1 (`merge`): reuses live-verified merge logic per pair, skips pairs with live
   *   filename conflicts or unexpected errors, appends all moved/quarantined items across
   *   all completed pairs into ONE combined progressive Undo receipt, and trashes empty B
   *   only when `trashEmptyFolders` is ON and `isFolderLiveEmpty` passes.
   * - Mode 2 (`trash`): live-verifies both A and B, skips B if ANY live subfolder exists
   *   or ANY live file in B lacks an exact `hash + size` counterpart (`id !== bFile.id`) in A,
   *   otherwise calls `batchTrashFiles([B.parentId])` and removes B's subtree from cache.
   */
  async function executeBatchExactBLive({
    apiBase,
    pairs = [],
    mode = "merge",
    quarantineFolderId = "",
    quarantineFolderName = DEFAULT_QUARANTINE_FOLDER_NAME,
    protectedFolders = [],
    trashEmptyFolders = false,
    cacheDb,
    cachedFiles = null,
    controller = null,
    waitIfPaused = null,
    fetchFn,
    getLocalStorage,
    getSessionStorage,
    maxRetries,
    maxAuthRetries,
    baseBackoffMs,
    maxBackoffMs,
    sleepFn,
    chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
    now = () => new Date(),
    onStatus = null,
    onRetry = null,
    onAuthPause = null,
    onReceiptDownload = null,
  } = {}) {
    const normMode = mode === "trash" ? "trash" : "merge";
    const activeController = controller || createActionController();
    const apiCommon = {
      apiBase,
      controller: activeController,
      fetchFn,
      getLocalStorage,
      getSessionStorage,
      maxRetries,
      maxAuthRetries,
      baseBackoffMs,
      maxBackoffMs,
      sleepFn,
      onRetry,
      onAuthPause,
    };

    let activeQuarantineId = typeof quarantineFolderId === "string" ? quarantineFolderId.trim() : "";
    const pairList = Array.isArray(pairs) ? pairs : [];
    const totalPairs = pairList.length;

    let processedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    let cancelled = false;
    const skippedDetails = [];
    const errorDetails = [];
    const movedIds = [];
    const quarantinedIds = [];
    const trashedFolderIds = [];
    const removedFileIds = [];
    const locationUpdates = [];

    const setStatusMsg = (msg) => {
      if (typeof onStatus === "function") onStatus(msg);
    };

    // Combined progressive Undo receipt for Mode 1 (merge)
    const combinedReceiptMap = new Map();
    const receiptSeedTime = typeof now === "function" ? now() : now;
    const baseCombinedReceipt = buildMoveReceipt({
      targetFolderId: activeQuarantineId || "batch_merge",
      items: [],
      now: receiptSeedTime,
      status: "in_progress",
    });
    let latestCombinedReceipt = null;

    async function saveCombinedReceipt(status) {
      if (normMode !== "merge" || !cacheDb) return latestCombinedReceipt;
      const items = Array.from(combinedReceiptMap.values());
      if (items.length === 0) {
        return null;
      }
      const receipt = {
        ...baseCombinedReceipt,
        targetFolderId: activeQuarantineId || baseCombinedReceipt.targetFolderId,
        status,
        items,
      };
      await cacheDb.saveReceipt(receipt);
      latestCombinedReceipt = receipt;
      return receipt;
    }

    async function checkPauseAndCancel() {
      if (activeController.signal.aborted || activeController.getState() === "cancelled") {
        cancelled = true;
        return false;
      }
      try {
        await activeController.waitWhilePaused();
        if (typeof waitIfPaused === "function") {
          await waitIfPaused();
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          return false;
        }
        throw err;
      }
      if (activeController.signal.aborted || activeController.getState() === "cancelled") {
        cancelled = true;
        return false;
      }
      return true;
    }

    for (let i = 0; i < pairList.length; i += 1) {
      const canContinue = await checkPauseAndCancel();
      if (!canContinue) break;

      const pair = pairList[i];
      const folderA = pair && pair.folderA;
      const folderB = pair && pair.folderB;
      const labelB = (folderB && folderB.path) || "(unknown B)";
      const labelA = (folderA && folderA.path) || "(unknown A)";
      const stepPrefix = `Batch 100% B: folder ${i + 1}/${totalPairs} — "${labelB}" -> "${labelA}"`;
      setStatusMsg(`${stepPrefix}: verifying live contents...`);

      const mergeGuard = validateFolderMergeTargets(folderB, folderA, {
        protectedFolders,
        quarantineFolderId: activeQuarantineId,
        quarantineFolderName,
      });
      if (!mergeGuard.ok) {
        skippedCount += 1;
        skippedDetails.push({ sourcePath: labelB, targetPath: labelA, reason: mergeGuard.reason });
        continue;
      }

      if (normMode === "trash") {
        const trashGuard = validateTrashFolderTarget(mergeGuard.sourceFolder, {
          protectedFolders,
          quarantineFolderId: activeQuarantineId,
          quarantineFolderName,
        });
        if (!trashGuard.ok) {
          skippedCount += 1;
          skippedDetails.push({ sourcePath: labelB, targetPath: labelA, reason: trashGuard.reason });
          continue;
        }
      }

      let liveA;
      let liveB;
      try {
        liveA = await listFolderChildrenLive({
          ...apiCommon,
          folderId: mergeGuard.targetFolder.parentId,
          folderPath: mergeGuard.targetFolder.path,
        });
        liveB = await listFolderChildrenLive({
          ...apiCommon,
          folderId: mergeGuard.sourceFolder.parentId,
          folderPath: mergeGuard.sourceFolder.path,
        });
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          break;
        }
        errorCount += 1;
        errorDetails.push({
          sourcePath: labelB,
          targetPath: labelA,
          reason: err && err.message ? err.message : String(err),
        });
        continue;
      }

      if (normMode === "trash") {
        if (liveB.hasSubfolders || (Array.isArray(liveB.subfolders) && liveB.subfolders.length > 0)) {
          skippedCount += 1;
          skippedDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: "Folder B has live subfolder(s).",
          });
          continue;
        }

        if (!Array.isArray(liveB.files) || liveB.files.length === 0) {
          skippedCount += 1;
          skippedDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: "Folder B has 0 live files.",
          });
          continue;
        }

        const liveAExactMap = new Map();
        for (const af of Array.isArray(liveA.files) ? liveA.files : []) {
          const key = getExactContentKey(af);
          if (!key) continue;
          let idSet = liveAExactMap.get(key);
          if (!idSet) {
            idSet = new Set();
            liveAExactMap.set(key, idSet);
          }
          idSet.add(af.id);
        }

        let allLiveMatched = true;
        for (const bf of liveB.files) {
          const key = getExactContentKey(bf);
          if (!key || !liveAExactMap.has(key)) {
            allLiveMatched = false;
            break;
          }
          let hasOtherId = false;
          for (const tid of liveAExactMap.get(key)) {
            if (tid !== bf.id) {
              hasOtherId = true;
              break;
            }
          }
          if (!hasOtherId) {
            allLiveMatched = false;
            break;
          }
        }

        if (!allLiveMatched) {
          skippedCount += 1;
          skippedDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: "Live file in Folder B missing exact hash+size match in Folder A.",
          });
          continue;
        }

        setStatusMsg(`${stepPrefix}: trashing live-verified 100% redundant folder...`);
        try {
          const trashRes = await batchTrashFiles({
            ...apiCommon,
            ids: [mergeGuard.sourceFolder.parentId],
          });
          if (trashRes.cancelled) {
            cancelled = true;
            break;
          }
          if (trashRes.trashedIds.includes(mergeGuard.sourceFolder.parentId)) {
            processedCount += 1;
            trashedFolderIds.push(mergeGuard.sourceFolder.parentId);

            const sourceFilesPool = Array.isArray(cachedFiles)
              ? cachedFiles
              : cacheDb
              ? await cacheDb.getAllFiles()
              : [];
            const folderPathLower = mergeGuard.sourceFolder.path.toLowerCase();
            const prefixLower = `${folderPathLower}/`;
            const subtreeIds = [];
            for (const f of sourceFilesPool) {
              if (!f || !f.id) continue;
              if (
                f.parent_id === mergeGuard.sourceFolder.parentId ||
                normalizeFolderPath(f.path).toLowerCase().startsWith(prefixLower)
              ) {
                subtreeIds.push(f.id);
              }
            }
            if (subtreeIds.length > 0) {
              if (cacheDb) {
                await cacheDb.removeFilesByIds(subtreeIds);
              }
              removedFileIds.push(...subtreeIds);
            }
          } else {
            skippedCount += 1;
            skippedDetails.push({
              sourcePath: mergeGuard.sourceFolder.path,
              targetPath: mergeGuard.targetFolder.path,
              reason: "Folder B was not trashed.",
            });
          }
        } catch (err) {
          if (err && err.name === "AbortError") {
            cancelled = true;
            break;
          }
          errorCount += 1;
          errorDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: err && err.message ? err.message : String(err),
          });
        }
        continue;
      }

      // Mode 1: live-verified merge/quarantine B -> A with combined progressive Undo receipt
      const livePlan = buildFolderMergePlan({
        sourceFolder: mergeGuard.sourceFolder,
        targetFolder: mergeGuard.targetFolder,
        sourceFiles: liveB.files,
        targetFiles: liveA.files,
        protectedFolders,
        quarantineFolderId: activeQuarantineId,
        quarantineFolderName,
      });

      if (!livePlan.ok) {
        skippedCount += 1;
        skippedDetails.push({
          sourcePath: mergeGuard.sourceFolder.path,
          targetPath: mergeGuard.targetFolder.path,
          reason: livePlan.reason,
        });
        continue;
      }

      if (livePlan.conflicts.length > 0) {
        skippedCount += 1;
        skippedDetails.push({
          sourcePath: mergeGuard.sourceFolder.path,
          targetPath: mergeGuard.targetFolder.path,
          reason: `${livePlan.conflicts.length} live filename conflict(s) detected.`,
        });
        continue;
      }

      if (livePlan.toMove.length === 0 && livePlan.toQuarantine.length === 0) {
        skippedCount += 1;
        skippedDetails.push({
          sourcePath: mergeGuard.sourceFolder.path,
          targetPath: mergeGuard.targetFolder.path,
          reason: "No direct child files to merge or quarantine.",
        });
        continue;
      }

      try {
        const mergeRes = await executeFolderMergeLive({
          ...apiCommon,
          sourceFolder: mergeGuard.sourceFolder,
          targetFolder: mergeGuard.targetFolder,
          confirmedPlan: livePlan,
          prelistedSource: liveB,
          prelistedTarget: liveA,
          quarantineFolderId: activeQuarantineId,
          quarantineFolderName,
          protectedFolders,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          cacheDb,
          chunkSize,
          now,
          manageReceipt: false,
          onStatus: (msg) => setStatusMsg(`${stepPrefix}: ${msg}`),
          async onReceiptItemsUpdate({ items }) {
            for (const it of Array.isArray(items) ? items : []) {
              if (it && it.id) {
                combinedReceiptMap.set(it.id, it);
              }
            }
            await saveCombinedReceipt("in_progress");
          },
        });

        if (mergeRes.quarantineFolderId) {
          activeQuarantineId = mergeRes.quarantineFolderId;
        }
        if (Array.isArray(mergeRes.movedIds) && mergeRes.movedIds.length > 0) {
          movedIds.push(...mergeRes.movedIds);
        }
        if (Array.isArray(mergeRes.quarantinedIds) && mergeRes.quarantinedIds.length > 0) {
          quarantinedIds.push(...mergeRes.quarantinedIds);
        }
        if (Array.isArray(mergeRes.locationUpdates) && mergeRes.locationUpdates.length > 0) {
          locationUpdates.push(...mergeRes.locationUpdates);
        }
        if (mergeRes.trashedSourceFolder) {
          trashedFolderIds.push(mergeGuard.sourceFolder.parentId);
        }

        if (mergeRes.status === "cancelled") {
          cancelled = true;
          break;
        }
        if (mergeRes.status === "completed") {
          processedCount += 1;
        } else if (mergeRes.status === "blocked" || mergeRes.status === "stale_plan") {
          skippedCount += 1;
          skippedDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: mergeRes.reason || mergeRes.status,
          });
        } else {
          errorCount += 1;
          errorDetails.push({
            sourcePath: mergeGuard.sourceFolder.path,
            targetPath: mergeGuard.targetFolder.path,
            reason: mergeRes.reason || mergeRes.status,
          });
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          cancelled = true;
          break;
        }
        errorCount += 1;
        errorDetails.push({
          sourcePath: mergeGuard.sourceFolder.path,
          targetPath: mergeGuard.targetFolder.path,
          reason: err && err.message ? err.message : String(err),
        });
      }
    }

    if (normMode === "merge" && combinedReceiptMap.size > 0) {
      const finalReceiptStatus = cancelled
        ? "partial_cancelled"
        : errorCount > 0
        ? "partial_error"
        : "completed";
      const finalized = await saveCombinedReceipt(finalReceiptStatus);
      if (finalized && typeof onReceiptDownload === "function") {
        onReceiptDownload(finalized);
      }
    }

    return {
      status: cancelled ? "cancelled" : errorCount > 0 ? "completed_with_errors" : "completed",
      mode: normMode,
      totalPairs,
      processedCount,
      skippedCount,
      errorCount,
      cancelled,
      movedIds,
      quarantinedIds,
      trashedFolderIds,
      removedFileIds,
      locationUpdates,
      receipt: latestCombinedReceipt,
      skippedDetails,
      errorDetails,
      quarantineFolderId: activeQuarantineId,
    };
  }

  function initApp() {
    if (typeof window === "undefined" || typeof document === "undefined") return null;

    const apiBase = resolveApiBase(window.location.hostname);
    if (!apiBase) return null;

    if (document.getElementById("ppd-v2-host")) return null;

    const cacheDb = createCacheDb();
    const selection = createSelectionManager();
    let activeCrawler = null;
    let activeEmptyScanController = null;
    let emptyScanNodes = [];
    let emptyScanCandidates = [];
    let autoDownloadReceipt = false;
    let activeActionController = null;
    let actionUserPaused = false;
    let actionPauseWaiters = [];
    let activeHasher = null;
    let activePreviewController = null;
    let activePreviewFileId = null;
    let cachedFiles = [];
    let lastScanMeta = null;
    let quarantineFolderId = "";
    let protectedFolders = [];
    let dismissedGroups = [];
    let currentPage = 1;
    let rawDetectionResult = detectDuplicateGroups([], { preset: "balanced" });
    let detectionResult = rawDetectionResult;
    let latestReceipt = null;
    let offendingGroupKeys = [];

    const filterState = {
      tier: "all",
      preset: "balanced",
      folderSensitivity: "preset",
      dhashThreshold: null,
      visualDurationGuard: true,
      keyword: "",
      minSizeMb: 0,
      folderQuery: "",
      sortBy: "size",
    };

    function yieldToUi() {
      return new Promise((resolve) => setTimeout(resolve, 0));
    }

    function flushActionPauseWaiters() {
      const list = actionPauseWaiters;
      actionPauseWaiters = [];
      for (const fn of list) fn();
    }

    function resetActionPauseState() {
      actionUserPaused = false;
      flushActionPauseWaiters();
    }

    async function waitIfActionUserPaused() {
      while (actionUserPaused) {
        if (activeActionController && activeActionController.signal.aborted) {
          const err = new Error("Action cancelled");
          err.name = "AbortError";
          throw err;
        }
        await new Promise((resolve) => {
          actionPauseWaiters.push(resolve);
        });
      }
    }

    function applyLocationUpdatesInMemory(updates) {
      if (!Array.isArray(updates) || updates.length === 0) return;
      const updateMap = new Map(updates.map((u) => [u.id, u]));
      for (let i = 0; i < cachedFiles.length; i += 1) {
        const u = updateMap.get(cachedFiles[i].id);
        if (u) {
          cachedFiles[i] = {
            ...cachedFiles[i],
            parent_id: u.parent_id,
            path: u.path,
          };
        }
      }
    }

    function removeFilesInMemory(ids) {
      if (!Array.isArray(ids) || ids.length === 0) return;
      const idSet = new Set(ids);
      cachedFiles = cachedFiles.filter((f) => !idSet.has(f.id));
    }

    function applyDismissedAndProtectedView() {
      const dismissedKeySet = toDismissedKeySet(dismissedGroups);
      const activeExact = filterDismissedGroups(rawDetectionResult.byTier.exact, dismissedKeySet);
      const activeVisual = filterDismissedGroups(rawDetectionResult.byTier.visual, dismissedKeySet);
      const activeDuration = filterDismissedGroups(
        rawDetectionResult.byTier.duration,
        dismissedKeySet
      );
      const activeName = filterDismissedGroups(rawDetectionResult.byTier.name, dismissedKeySet);
      const activeFolders = filterDismissedGroups(
        rawDetectionResult.folderGroups || [],
        dismissedKeySet
      );
      const groups = [...activeExact, ...activeVisual, ...activeDuration, ...activeName];

      detectionResult = {
        preset: rawDetectionResult.preset,
        groups,
        folderGroups: activeFolders,
        byTier: {
          exact: activeExact,
          visual: activeVisual,
          duration: activeDuration,
          name: activeName,
          folders: activeFolders,
        },
        stats: {
          totalFiles: rawDetectionResult.stats.totalFiles,
          totalGroups: groups.length,
          exactGroups: activeExact.length,
          visualGroups: activeVisual.length,
          durationGroups: activeDuration.length,
          nameGroups: activeName.length,
          folderGroups: activeFolders.length,
          recoverableBytes: computeDeduplicatedRecoverableBytes(groups, { protectedFolders }),
        },
      };

      const groupIdSet = new Set();
      for (const group of detectionResult.groups) {
        for (const item of group.items) {
          groupIdSet.add(item.id);
        }
      }
      selection.pruneToValidIds(groupIdSet);
      selection.deselectProtected(cachedFiles, protectedFolders);
    }

    function runDetectionAndPruneSelection() {
      rawDetectionResult = detectDuplicateGroups(cachedFiles, {
        preset: filterState.preset,
        folderSensitivity: filterState.folderSensitivity,
        dhashThreshold: filterState.dhashThreshold,
        visualDurationGuard: filterState.visualDurationGuard,
        quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
        excludeParentIds: quarantineFolderId ? [quarantineFolderId] : [],
        protectedFolders,
        dismissedGroups: [],
      });
      applyDismissedAndProtectedView();
    }

    function getVisibleGroups() {
      return filterDuplicateGroups(detectionResult.groups, {
        tier: filterState.tier === "folders" ? "all" : filterState.tier,
        keyword: filterState.keyword,
        minSizeBytes: Math.round((Number(filterState.minSizeMb) || 0) * 1024 * 1024),
        folderQuery: filterState.folderQuery,
      });
    }

    function getVisibleFolderGroups() {
      return filterFolderGroups(detectionResult.folderGroups || [], {
        keyword: filterState.keyword,
        minSizeBytes: Math.round((Number(filterState.minSizeMb) || 0) * 1024 * 1024),
        folderQuery: filterState.folderQuery,
      });
    }

    function renderReviewState(ui) {
      const lockCheck = selection.checkLock(detectionResult.groups);
      offendingGroupKeys = lockCheck.offendingGroupKeys;

      const isFoldersTab = filterState.tier === "folders";
      const visibleGroups = isFoldersTab ? [] : getVisibleGroups();
      const visibleFolderGroups = isFoldersTab ? getVisibleFolderGroups() : [];
      const activeList = isFoldersTab ? visibleFolderGroups : visibleGroups;
      const clampedWindow = sliceGroupWindow(activeList, {
        page: currentPage,
        pageSize: DEFAULT_GROUP_PAGE_SIZE,
      });
      currentPage = clampedWindow.page;

      ui.setTierCounts({
        all: detectionResult.stats.totalGroups,
        exact: detectionResult.stats.exactGroups,
        visual: detectionResult.stats.visualGroups,
        duration: detectionResult.stats.durationGroups,
        name: detectionResult.stats.nameGroups,
        folders: detectionResult.stats.folderGroups || 0,
      });
      ui.setRecoverableSummary(detectionResult.stats.recoverableBytes || 0);
      ui.setProtectedFolders(protectedFolders);
      ui.setDismissedGroups(dismissedGroups);
      ui.setSelectionSummary({
        selectedCount: lockCheck.selectedCount,
        totalBytes: lockCheck.totalBytes,
        actionRunning: Boolean(activeActionController),
      });
      const batchExactEligibleCount = isFoldersTab
        ? buildBatchExactBPlan(visibleFolderGroups, {
            protectedFolders,
            quarantineFolderId,
            quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
            requireExactJaccard: false,
          }).pairs.length
        : 0;
      ui.setBatchExactBCount(batchExactEligibleCount, {
        actionRunning: Boolean(activeActionController),
      });
      ui.setLatestReceipt(latestReceipt, { actionRunning: Boolean(activeActionController) });
      ui.renderGroups({
        groups: visibleGroups,
        folderGroups: visibleFolderGroups,
        tier: filterState.tier,
        page: currentPage,
        pageSize: DEFAULT_GROUP_PAGE_SIZE,
        totalCachedFiles: cachedFiles.length,
        totalAllGroups: detectionResult.stats.totalGroups,
        protectedFolders,
        quarantineFolderId,
        quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
        selectedSet: selection.selectedIds,
        offendingGroupKeys,
        sortItemsFn: (items) => sortDuplicateItems(items, filterState.sortBy),
      });
    }

    async function recomputeFromMemory(ui, { statusMessage = "" } = {}) {
      ui.setCacheCount(cachedFiles.length, lastScanMeta);
      if (cachedFiles.length > 0) {
        ui.setStatus(`Analyzing ${cachedFiles.length} cached files...`);
        await yieldToUi();
      }
      runDetectionAndPruneSelection();
      renderReviewState(ui);
      if (statusMessage) {
        ui.setStatus(statusMessage);
      }
    }

    async function recomputeFromCache(ui, { statusMessage = "" } = {}) {
      try {
        const [files, lastScan, receipt, storedQuarantineId, storedProtected, storedDismissed] =
          await Promise.all([
            cacheDb.getAllFiles(),
            cacheDb.getMeta("lastScan"),
            cacheDb.getLatestReceipt(),
            cacheDb.getMeta("quarantineFolderId"),
            cacheDb.getProtectedFolders(),
            cacheDb.getDismissedGroups(),
          ]);
        cachedFiles = files;
        lastScanMeta = lastScan;
        latestReceipt = receipt;
        quarantineFolderId = typeof storedQuarantineId === "string" ? storedQuarantineId : "";
        protectedFolders = normalizeProtectedFolders(storedProtected);
        dismissedGroups = Array.isArray(storedDismissed) ? storedDismissed : [];
        ui.setCacheCount(files.length, lastScan);

        if (files.length > 0) {
          ui.setStatus(`Analyzing ${files.length} cached files...`);
          await yieldToUi();
        }

        runDetectionAndPruneSelection();
        renderReviewState(ui);
        if (statusMessage) {
          ui.setStatus(statusMessage);
        } else if (files.length > 0) {
          ui.setStatus(
            `Ready: analyzed ${files.length} cached files (${detectionResult.stats.totalGroups} duplicate groups).`
          );
        }
      } catch (err) {
        ui.setStatus(`Cache read warning: ${err.message}`);
      }
    }

    async function executeQuarantineMove(ui, selectedItems) {
      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();
      ui.setStatus(`Finding or creating quarantine folder '${DEFAULT_QUARANTINE_FOLDER_NAME}'...`);

      const commonCallbacks = {
        apiBase,
        controller: activeActionController,
        onRetry({ attempt, maxRetries, delayMs, status }) {
          ui.setStatus(
            `Batch move rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
          );
        },
        onAuthPause({ message }) {
          ui.showAuthPause(message);
          ui.setStatus("Batch move paused: waiting for refreshed PikPak session/captcha.");
        },
      };

      let plannedReceipt = null;
      let movedIds = [];
      let quarantineFolder = null;
      let finalStatus = "";

      try {
        quarantineFolder = await findOrCreateQuarantineFolder({
          ...commonCallbacks,
          name: DEFAULT_QUARANTINE_FOLDER_NAME,
        });
        quarantineFolderId = quarantineFolder.id;
        await cacheDb.setMeta("quarantineFolderId", quarantineFolder.id);

        plannedReceipt = buildMoveReceipt({
          targetFolderId: quarantineFolder.id,
          items: selectedItems,
          status: "in_progress",
        });

        // Persist initial receipt before moving, then update progressively after each chunk
        await cacheDb.saveReceipt(plannedReceipt);

        ui.setStatus(`Moving ${selectedItems.length} files to ${quarantineFolder.name}...`);
        const moveRes = await batchMoveFiles({
          ...commonCallbacks,
          ids: selectedItems.map((i) => i.id),
          targetParentId: quarantineFolder.id,
          async onChunkSuccess(_chunk, confirmedMovedIds) {
            await cacheDb.saveReceipt(
              filterReceiptToMovedIds(plannedReceipt, confirmedMovedIds, { status: "in_progress" })
            );
          },
          onProgress({ processed, total, chunkIndex, chunkCount }) {
            ui.setStatus(
              `Quarantining: ${processed}/${total} files moved (chunk ${chunkIndex}/${chunkCount})...`
            );
          },
        });

        movedIds = moveRes.movedIds;

        // Finalize receipt to actually moved IDs and download JSON once final set is known
        if (movedIds.length === 0) {
          await cacheDb.deleteReceipt(plannedReceipt.receiptId);
        } else {
          const finalReceipt = filterReceiptToMovedIds(plannedReceipt, movedIds, {
            status: moveRes.cancelled ? "partial_cancelled" : "completed",
          });
          await cacheDb.saveReceipt(finalReceipt);
          if (autoDownloadReceipt) {
            triggerJsonDownload(`${finalReceipt.receiptId}.json`, finalReceipt);
          }
        }

        if (movedIds.length > 0) {
          const movedSet = new Set(movedIds);
          const locationUpdates = selectedItems
            .filter((item) => movedSet.has(item.id))
            .map((item) => ({
              id: item.id,
              parent_id: quarantineFolder.id,
              path: `/${quarantineFolder.name}/${item.name}`,
            }));
          await cacheDb.updateFilesLocation(locationUpdates);
          applyLocationUpdatesInMemory(locationUpdates);
          for (const id of movedIds) selection.setSelected(id, false);
        }

        ui.hideAuthPause();
        finalStatus = moveRes.cancelled
          ? `Quarantine cancelled after moving ${movedIds.length}/${selectedItems.length} files. Undo receipt updated to moved files only.`
          : `Quarantined ${movedIds.length} files to ${quarantineFolder.name}. 1-Click Undo is ready.`;
        ui.setStatus(finalStatus);
      } catch (err) {
        movedIds = Array.isArray(err.movedIds) ? err.movedIds : movedIds;
        const isNetworkMidFlight = (!err || !err.status || err.status === 0) && err?.name !== "AbortError";
        const uncertainIds =
          isNetworkMidFlight && Array.isArray(err.failedChunkIds) ? err.failedChunkIds : [];

        if (plannedReceipt) {
          if (movedIds.length === 0 && uncertainIds.length === 0) {
            await cacheDb.deleteReceipt(plannedReceipt.receiptId);
          } else {
            const finalReceipt = filterReceiptToMovedIds(plannedReceipt, movedIds, {
              status: "partial_error",
              uncertainIds,
            });
            await cacheDb.saveReceipt(finalReceipt);
            if (autoDownloadReceipt) {
              triggerJsonDownload(`${finalReceipt.receiptId}.json`, finalReceipt);
            }
          }
        }
        if (movedIds.length > 0 && quarantineFolder) {
          const movedSet = new Set(movedIds);
          const locationUpdates = selectedItems
            .filter((item) => movedSet.has(item.id))
            .map((item) => ({
              id: item.id,
              parent_id: quarantineFolder.id,
              path: `/${quarantineFolder.name}/${item.name}`,
            }));
          await cacheDb.updateFilesLocation(locationUpdates);
          applyLocationUpdatesInMemory(locationUpdates);
          for (const id of movedIds) selection.setSelected(id, false);
        }
        finalStatus = `Quarantine failed after ${movedIds.length} files: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
        try {
          latestReceipt = await cacheDb.getLatestReceipt();
        } catch (_err) {
          // Keep previous receipt if meta read fails
        }
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }
    }

    async function executeBatchTrash(ui, selectedItems, { trashEmptyFolders = false } = {}) {
      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();
      ui.setStatus(`Moving ${selectedItems.length} files to PikPak Trash...`);

      const onRetry = ({ attempt, maxRetries, delayMs, status }) => {
        ui.setStatus(
          `Batch trash rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
        );
      };
      const onAuthPause = ({ message }) => {
        ui.showAuthPause(message);
        ui.setStatus("Batch trash paused: waiting for refreshed PikPak session/captcha.");
      };

      let trashedIds = [];
      let finalStatus = "";
      try {
        const res = await batchTrashFiles({
          apiBase,
          ids: selectedItems.map((i) => i.id),
          controller: activeActionController,
          onRetry,
          onAuthPause,
          onProgress({ processed, total, chunkIndex, chunkCount }) {
            ui.setStatus(
              `Moving to Trash: ${processed}/${total} files (chunk ${chunkIndex}/${chunkCount})...`
            );
          },
        });
        trashedIds = res.trashedIds;
        if (trashedIds.length > 0) {
          await cacheDb.removeFilesByIds(trashedIds);
          removeFilesInMemory(trashedIds);
          for (const id of trashedIds) selection.setSelected(id, false);
        }
        ui.hideAuthPause();

        if (res.cancelled) {
          finalStatus = `Move to Trash cancelled after ${trashedIds.length}/${selectedItems.length} files.`;
        } else if (trashEmptyFolders && trashedIds.length > 0) {
          const trashedSet = new Set(trashedIds);
          const trashedItems = selectedItems.filter((item) => trashedSet.has(item.id));
          try {
            const folderRes = await trashVerifiedEmptyFolders({
              apiBase,
              trashedItems,
              quarantineFolderId,
              quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
              protectedFolders,
              controller: activeActionController,
              onStatus: (msg) => ui.setStatus(msg),
              onRetry,
              onAuthPause,
            });
            ui.hideAuthPause();
            const trashedCount = folderRes.trashedFolderIds.length;
            const keptCount = folderRes.keptNonEmptyCount;
            if (folderRes.cancelled) {
              finalStatus = `Moved ${trashedIds.length} files to Trash; empty-folder cleanup cancelled after trashing ${trashedCount} folder(s).`;
            } else if (trashedCount > 0 && keptCount > 0) {
              finalStatus = `Moved ${trashedIds.length} files to Trash and trashed ${trashedCount} empty folder(s) (${keptCount} non-empty folder(s) kept).`;
            } else if (trashedCount > 0) {
              finalStatus = `Moved ${trashedIds.length} files to Trash and trashed ${trashedCount} empty folder(s).`;
            } else if (keptCount > 0) {
              finalStatus = `Moved ${trashedIds.length} files to Trash (${keptCount} non-empty folder(s) kept).`;
            } else {
              finalStatus = `Moved ${trashedIds.length} files to PikPak Trash (0 eligible empty folders to trash).`;
            }
          } catch (folderErr) {
            finalStatus = `Moved ${trashedIds.length} files to Trash; empty-folder cleanup failed: ${folderErr && folderErr.message ? folderErr.message : String(folderErr)}`;
          }
        } else {
          finalStatus = `Moved ${trashedIds.length} files to PikPak Trash.`;
        }
        ui.setStatus(finalStatus);
      } catch (err) {
        trashedIds = Array.isArray(err.trashedIds) ? err.trashedIds : trashedIds;
        if (trashedIds.length > 0) {
          await cacheDb.removeFilesByIds(trashedIds);
          removeFilesInMemory(trashedIds);
          for (const id of trashedIds) selection.setSelected(id, false);
        }
        finalStatus = `Move to Trash failed after ${trashedIds.length} files: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }
    }

    async function executeTrashFolder(ui, folderGroup, side = "B") {
      if (activeActionController) return;
      const normSide = side === "A" ? "A" : "B";
      const folder = normSide === "A" ? folderGroup && folderGroup.folderA : folderGroup && folderGroup.folderB;
      const guard = validateTrashFolderTarget(folder, {
        protectedFolders,
        quarantineFolderId,
        quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
      });
      if (!guard.ok) {
        ui.setStatus(guard.reason);
        return;
      }

      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();
      ui.setStatus(`Moving folder "${guard.path}" to PikPak Trash...`);

      const onRetry = ({ attempt, maxRetries, delayMs, status }) => {
        ui.setStatus(
          `Folder trash rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
        );
      };
      const onAuthPause = ({ message }) => {
        ui.showAuthPause(message);
        ui.setStatus("Folder trash paused: waiting for refreshed PikPak session/captcha.");
      };

      let finalStatus = "";
      try {
        const res = await batchTrashFiles({
          apiBase,
          ids: [guard.parentId],
          controller: activeActionController,
          onRetry,
          onAuthPause,
        });
        ui.hideAuthPause();

        if (res.cancelled) {
          finalStatus = `Trash folder "${guard.path}" cancelled.`;
        } else if (res.trashedIds.includes(guard.parentId)) {
          const folderPathLower = guard.path.toLowerCase();
          const prefixLower = `${folderPathLower}/`;
          const removedIds = [];
          for (const f of cachedFiles) {
            if (!f || !f.id) continue;
            if (
              f.parent_id === guard.parentId ||
              normalizeFolderPath(f.path).toLowerCase().startsWith(prefixLower)
            ) {
              removedIds.push(f.id);
            }
          }
          if (removedIds.length > 0) {
            await cacheDb.removeFilesByIds(removedIds);
            removeFilesInMemory(removedIds);
            for (const id of removedIds) selection.setSelected(id, false);
          }
          finalStatus = `Moved folder "${guard.path}" to PikPak Trash (removed ${removedIds.length} cached file(s)).`;
        } else {
          finalStatus = `Folder "${guard.path}" was not trashed.`;
        }
        ui.setStatus(finalStatus);
      } catch (err) {
        finalStatus = `Trash folder "${guard.path}" failed: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }
    }

    async function executeFolderMerge(
      ui,
      folderGroup,
      direction,
      confirmedPlan,
      { trashEmptyFolders = false } = {}
    ) {
      if (activeActionController) return;
      const isBtoA = direction === "B_TO_A";
      const sourceFolder = isBtoA ? folderGroup && folderGroup.folderB : folderGroup && folderGroup.folderA;
      const targetFolder = isBtoA ? folderGroup && folderGroup.folderA : folderGroup && folderGroup.folderB;

      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();

      let finalStatus = "";
      let staleLivePlan = null;

      try {
        const res = await executeFolderMergeLive({
          apiBase,
          sourceFolder,
          targetFolder,
          confirmedPlan,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          protectedFolders,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          cacheDb,
          controller: activeActionController,
          onStatus: (msg) => ui.setStatus(msg),
          onRetry({ attempt, maxRetries, delayMs, status }) {
            ui.setStatus(
              `Folder merge rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
            );
          },
          onAuthPause({ message }) {
            ui.showAuthPause(message);
            ui.setStatus("Folder merge paused: waiting for refreshed PikPak session/captcha.");
          },
          onReceiptDownload(receipt) {
            if (autoDownloadReceipt) {
              triggerJsonDownload(`${receipt.receiptId}.json`, receipt);
            }
          },
        });

        if (res.quarantineFolderId) {
          quarantineFolderId = res.quarantineFolderId;
        }

        if (Array.isArray(res.locationUpdates) && res.locationUpdates.length > 0) {
          applyLocationUpdatesInMemory(res.locationUpdates);
          for (const u of res.locationUpdates) {
            selection.setSelected(u.id, false);
          }
        }

        ui.hideAuthPause();

        if (res.status === "stale_plan") {
          staleLivePlan = res.livePlan;
          finalStatus = res.reason;
        } else if (res.status === "completed") {
          const parts = [
            `Merged "${res.livePlan.sourceFolder.path}" -> "${res.livePlan.targetFolder.path}":`,
            `${res.movedIds.length} moved`,
            `${res.quarantinedIds.length} quarantined`,
          ];
          if (res.conflicts.length > 0) {
            parts.push(`${res.conflicts.length} conflict(s) left in source`);
          }
          if (res.unverifiedQuarantineIds.length > 0) {
            parts.push(`${res.unverifiedQuarantineIds.length} unverified duplicate(s) skipped`);
          }
          if (res.trashedSourceFolder) {
            parts.push("empty source folder trashed");
          }
          finalStatus = `${parts.join(", ")}.`;
        } else {
          finalStatus = res.reason || `Folder merge finished with status: ${res.status}.`;
        }
        ui.setStatus(finalStatus);
      } catch (err) {
        finalStatus = `Folder merge failed: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
        try {
          latestReceipt = await cacheDb.getLatestReceipt();
        } catch (_err) {
          // Keep previous receipt if meta read fails
        }
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }

      if (staleLivePlan) {
        ui.openConfirmModal({
          mode: "merge-folders",
          plan: staleLivePlan,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          staleWarning:
            "Live folder contents changed since your previous preview. Please review the updated counts below and confirm again.",
          onConfirm: () =>
            executeFolderMerge(ui, folderGroup, direction, staleLivePlan, {
              trashEmptyFolders: Boolean(trashEmptyFolders),
            }),
        });
      }
    }

    async function executeBatchExactB(ui, plan, { mode = "merge", trashEmptyFolders = false } = {}) {
      if (activeActionController) return;
      if (!plan || !Array.isArray(plan.pairs) || plan.pairs.length === 0) return;

      resetActionPauseState();
      activeActionController = createActionController();
      ui.setActionRunning(true, { paused: false });
      ui.hideAuthPause();

      let finalStatus = "";
      try {
        const res = await executeBatchExactBLive({
          apiBase,
          pairs: plan.pairs,
          mode,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          protectedFolders,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          cacheDb,
          cachedFiles,
          controller: activeActionController,
          waitIfPaused: waitIfActionUserPaused,
          onStatus: (msg) => ui.setStatus(msg),
          onRetry({ attempt, maxRetries, delayMs, status }) {
            ui.setStatus(
              `Batch 100% B rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
            );
          },
          onAuthPause({ message }) {
            ui.showAuthPause(message);
            ui.setStatus("Batch 100% B paused: waiting for refreshed PikPak session/captcha.");
          },
          onReceiptDownload(receipt) {
            if (autoDownloadReceipt) {
              triggerJsonDownload(`${receipt.receiptId}.json`, receipt);
            }
          },
        });

        if (res.quarantineFolderId) {
          quarantineFolderId = res.quarantineFolderId;
        }

        if (Array.isArray(res.locationUpdates) && res.locationUpdates.length > 0) {
          applyLocationUpdatesInMemory(res.locationUpdates);
          for (const u of res.locationUpdates) {
            selection.setSelected(u.id, false);
          }
        }

        if (Array.isArray(res.removedFileIds) && res.removedFileIds.length > 0) {
          removeFilesInMemory(res.removedFileIds);
          for (const id of res.removedFileIds) {
            selection.setSelected(id, false);
          }
        }

        ui.hideAuthPause();
        const prefix = res.cancelled ? "Batch 100% B cancelled: " : "Batch 100% B complete: ";
        finalStatus = `${prefix}Processed ${res.processedCount}/${res.totalPairs} folders, skipped ${res.skippedCount}, errors ${res.errorCount}.`;
        ui.setStatus(finalStatus);
      } catch (err) {
        finalStatus = `Batch 100% B failed: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        resetActionPauseState();
        activeActionController = null;
        ui.setActionRunning(false);
        try {
          latestReceipt = await cacheDb.getLatestReceipt();
        } catch (_err) {
          // Keep previous receipt if meta read fails
        }
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }
    }

    async function executeUndoMove(ui) {
      if (!latestReceipt || !Array.isArray(latestReceipt.items) || latestReceipt.items.length === 0) {
        ui.setStatus("No move receipt available to undo.");
        return;
      }

      const receiptToUndo = latestReceipt;
      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();
      ui.setStatus(`Undoing ${receiptToUndo.receiptId} (${receiptToUndo.items.length} files)...`);

      let restoredIds = [];
      let finalStatus = "";
      try {
        const res = await undoMoveReceipt({
          apiBase,
          receipt: receiptToUndo,
          controller: activeActionController,
          onRetry({ attempt, maxRetries, delayMs, status }) {
            ui.setStatus(
              `Undo move rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
            );
          },
          onAuthPause({ message }) {
            ui.showAuthPause(message);
            ui.setStatus("Undo move paused: waiting for refreshed PikPak session/captcha.");
          },
          onProgress({ processed, total, groupIndex, groupCount }) {
            ui.setStatus(
              `Restoring files: ${processed}/${total} (folder ${groupIndex}/${groupCount})...`
            );
          },
        });
        restoredIds = res.restoredIds;

        const restoredSet = new Set(restoredIds);
        const updates = receiptToUndo.items
          .filter((it) => restoredSet.has(it.id))
          .map((it) => ({
            id: it.id,
            parent_id: it.original_parent_id || "",
            path: it.original_path || `/${it.name}`,
          }));
        if (updates.length > 0) {
          await cacheDb.updateFilesLocation(updates);
          applyLocationUpdatesInMemory(updates);
        }

        if (res.failedIds.length === 0) {
          await cacheDb.deleteReceipt(receiptToUndo.receiptId);
        } else {
          await cacheDb.saveReceipt(
            filterReceiptToMovedIds(receiptToUndo, res.failedIds, { status: "partial_undo" })
          );
        }

        ui.hideAuthPause();
        if (res.cancelled) {
          finalStatus = `Undo cancelled after restoring ${restoredIds.length}/${receiptToUndo.items.length} files.`;
        } else if (Array.isArray(res.failedGroups) && res.failedGroups.length > 0) {
          finalStatus =
            restoredIds.length > 0
              ? `Undo restored ${restoredIds.length} file(s); ${res.failedIds.length} file(s) could not be restored because ${res.failedGroups.length} original folder(s) were trashed/deleted (HTTP 404). Receipt preserved.`
              : `Undo could not restore ${res.failedIds.length} file(s) because ${res.failedGroups.length} original folder(s) were trashed/deleted (HTTP 404). Receipt preserved — restore the folder from PikPak Trash and retry Undo.`;
        } else {
          finalStatus = `Undo complete: restored ${restoredIds.length} files to their original folders.`;
        }
        ui.setStatus(finalStatus);
      } catch (err) {
        restoredIds = Array.isArray(err.restoredIds) ? err.restoredIds : restoredIds;
        const restoredSet = new Set(restoredIds);
        if (restoredIds.length > 0) {
          const updates = receiptToUndo.items
            .filter((it) => restoredSet.has(it.id))
            .map((it) => ({
              id: it.id,
              parent_id: it.original_parent_id || "",
              path: it.original_path || `/${it.name}`,
            }));
          await cacheDb.updateFilesLocation(updates);
          applyLocationUpdatesInMemory(updates);
          const remainingIds = receiptToUndo.items
            .map((it) => it.id)
            .filter((id) => !restoredSet.has(id));
          if (remainingIds.length === 0) {
            await cacheDb.deleteReceipt(receiptToUndo.receiptId);
          } else {
            await cacheDb.saveReceipt(
              filterReceiptToMovedIds(receiptToUndo, remainingIds, { status: "partial_undo" })
            );
          }
        }
        finalStatus = `Undo failed after restoring ${restoredIds.length} files: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
        try {
          latestReceipt = await cacheDb.getLatestReceipt();
        } catch (_err) {
          // Keep previous receipt if meta read fails
        }
        await recomputeFromMemory(ui, { statusMessage: finalStatus });
      }
    }

    async function executeTrashEmptyFolders(ui, selectedFolders) {
      if (activeActionController || activeEmptyScanController) return;
      if (!Array.isArray(selectedFolders) || selectedFolders.length === 0) return;

      activeActionController = createActionController();
      ui.setActionRunning(true);
      ui.hideAuthPause();

      let finalStatus = "";
      try {
        const res = await executeTrashEmptyFoldersLive({
          apiBase,
          selectedFolders,
          protectedFolders,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          controller: activeActionController,
          onStatus: (msg) => {
            ui.setStatus(msg);
            ui.setEmptyFoldersProgress({
              foldersChecked: emptyScanNodes.length,
              emptyFound: emptyScanCandidates.length,
              statusNote: msg,
            });
          },
          onRetry({ attempt, maxRetries, delayMs, status }) {
            ui.setStatus(
              `Empty folder trash rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${delayMs}ms...`
            );
          },
          onAuthPause({ message }) {
            ui.showAuthPause(message);
            ui.setStatus("Empty folder trash paused: waiting for refreshed PikPak session/captcha.");
          },
        });

        ui.hideAuthPause();

        if (res.trashedIds.length > 0) {
          const trashedSet = new Set(res.trashedIds);
          const trashedPathsLower = selectedFolders
            .filter((f) => trashedSet.has(f.id))
            .map((f) => normalizeFolderPath(f.path).toLowerCase())
            .filter((p) => p && p !== "/");

          emptyScanNodes = emptyScanNodes.filter((n) => {
            if (trashedSet.has(n.id)) return false;
            const p = normalizeFolderPath(n.path).toLowerCase();
            return !trashedPathsLower.some((tp) => p === tp || p.startsWith(`${tp}/`));
          });
          for (const n of emptyScanNodes) {
            if (Array.isArray(n.childFolderIds)) {
              n.childFolderIds = n.childFolderIds.filter((cid) => !trashedSet.has(cid));
            }
          }
          emptyScanCandidates = findEmptyFolderCandidates(emptyScanNodes, {
            protectedFolders,
            quarantineFolderId,
            quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          });
          ui.setEmptyFoldersCandidates(emptyScanCandidates, { preserveSelection: true });
        }

        if (res.cancelled) {
          finalStatus = `Empty folder cleanup cancelled. Trashed ${res.trashedIds.length} empty folder(s), skipped ${res.skippedCount} non-empty.`;
        } else {
          finalStatus = `Trashed ${res.trashedIds.length} empty folder(s), skipped ${res.skippedCount} non-empty.`;
        }
        ui.setEmptyFoldersProgress({
          foldersChecked: emptyScanNodes.length,
          emptyFound: emptyScanCandidates.length,
          statusNote: finalStatus,
        });
        ui.setStatus(finalStatus);
      } catch (err) {
        finalStatus = `Empty folder cleanup failed: ${err && err.message ? err.message : String(err)}`;
        ui.setStatus(finalStatus);
      } finally {
        activeActionController = null;
        ui.setActionRunning(false);
      }
    }

    const ui = createShadowUI({
      doc: document,
      appOrigin: window.location.origin,
      initialFolderId: detectCurrentFolderId(window.location),
      async onStartScan({ scope, folderId, concurrency, delayMs }) {
        const resolvedFolderId =
          scope === "full"
            ? ""
            : folderId || (scope === "current" ? detectCurrentFolderId(window.location) : "");

        if (scope === "selected" && !resolvedFolderId) {
          ui.setStatus("Enter a Folder ID for Selected Folder scan.");
          return;
        }

        ui.hideAuthPause();
        ui.setProgress({ foldersScanned: 0, foldersQueued: 1, filesFound: 0 });
        ui.setScanState("running");
        ui.setStatus(
          scope === "full"
            ? "Starting Full Drive scan (clearing previous cache)..."
            : `Starting ${scope} folder scan (upserting into cache)...`
        );

        try {
          if (scope === "full") {
            await cacheDb.clearFiles();
          }
        } catch (err) {
          ui.setStatus(`Cache prep error: ${err.message}`);
        }

        activeCrawler = createCrawler({
          apiBase,
          concurrency,
          delayMs,
          onProgress(progress) {
            ui.setProgress(progress);
            ui.setScanState(progress.state);
          },
          async onFilesBatch(batch) {
            await cacheDb.upsertFiles(batch, { preserveDhash: true });
          },
          onRetry({ attempt, maxRetries, delayMs: waitMs, status }) {
            ui.setStatus(
              `Rate limit / server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${waitMs}ms...`
            );
          },
          onAuthPause({ message }) {
            ui.setScanState("paused-auth");
            ui.showAuthPause(message);
            ui.setStatus("Paused: waiting for refreshed PikPak session/captcha.");
          },
        });

        try {
          const result = await activeCrawler.scan({
            scope,
            rootParentId: resolvedFolderId,
          });

          await cacheDb.setMeta("lastScan", {
            scope,
            rootParentId: result.rootParentId,
            foldersScanned: result.foldersScanned,
            filesDiscovered: result.files.length,
            cancelled: result.cancelled,
            updatedAt: new Date().toISOString(),
          });

          ui.hideAuthPause();
          ui.setScanState(result.cancelled ? "cancelled" : "completed");
          ui.setStatus(
            result.cancelled
              ? `Scan cancelled. Saved ${result.files.length} files discovered so far.`
              : `Scan complete: ${result.files.length} files across ${result.foldersScanned} folders.`
          );
        } catch (err) {
          ui.setScanState("error");
          ui.setStatus(`Scan failed: ${err && err.message ? err.message : String(err)}`);
        } finally {
          activeCrawler = null;
          await recomputeFromCache(ui);
        }
      },
      onPause() {
        if (activeCrawler) {
          activeCrawler.pause();
          ui.setScanState("paused");
          ui.setStatus("Scan paused.");
        }
      },
      onResume() {
        if (activeCrawler) {
          ui.hideAuthPause();
          activeCrawler.resume();
          ui.setScanState("running");
          ui.setStatus("Resuming scan...");
        }
      },
      onCancel() {
        if (activeCrawler) {
          ui.hideAuthPause();
          activeCrawler.cancel();
          ui.setStatus("Cancelling scan...");
        }
      },
      onAuthRetry() {
        if (activeCrawler) {
          ui.hideAuthPause();
          activeCrawler.resume();
          ui.setScanState("running");
          ui.setStatus("Re-reading localStorage tokens and retrying scan...");
        } else if (activeEmptyScanController) {
          ui.hideAuthPause();
          activeEmptyScanController.resume();
          ui.setEmptyFoldersState("running");
          ui.setStatus("Re-reading localStorage tokens and retrying empty folder scan...");
        } else if (activeActionController) {
          ui.hideAuthPause();
          activeActionController.resume();
          ui.setStatus("Re-reading localStorage tokens and retrying batch action...");
        } else if (activePreviewController) {
          ui.hideAuthPause();
          activePreviewController.resume();
          ui.setStatus("Re-reading localStorage tokens and retrying preview...");
        }
      },
      async onExportJson() {
        try {
          const [files, meta] = await Promise.all([cacheDb.getAllFiles(), cacheDb.getAllMeta()]);
          const payload = buildCacheExport({ files, meta });
          triggerJsonDownload(`pikpak-cache-${new Date().toISOString().slice(0, 10)}.json`, payload);
          ui.setStatus(`Exported ${files.length} cached files to JSON.`);
        } catch (err) {
          ui.setStatus(`Export failed: ${err.message}`);
        }
      },
      async onImportJson(file) {
        try {
          const text = await file.text();
          const parsed = validateAndParseCacheImport(text);
          if (!parsed.ok) {
            ui.setStatus(`Import rejected: ${parsed.error}`);
            return;
          }
          const importedCount = await cacheDb.upsertFiles(parsed.data.files, {
            preserveDhash: true,
          });
          if (parsed.data.meta && parsed.data.meta.lastScan) {
            await cacheDb.setMeta("lastScan", parsed.data.meta.lastScan);
          }
          if (parsed.data.meta && Array.isArray(parsed.data.meta.protectedFolders)) {
            await cacheDb.setProtectedFolders(parsed.data.meta.protectedFolders);
          }
          if (parsed.data.meta && Array.isArray(parsed.data.meta.dismissedGroups)) {
            await cacheDb.setDismissedGroups(parsed.data.meta.dismissedGroups);
          }
          await recomputeFromCache(ui);
          ui.setStatus(`Imported ${importedCount} files into IndexedDB cache.`);
        } catch (err) {
          ui.setStatus(`Import failed: ${err.message}`);
        }
      },
      async onClearCache() {
        try {
          await cacheDb.clearAll();
          selection.clear();
          await recomputeFromCache(ui);
          ui.setStatus("IndexedDB cache cleared.");
        } catch (err) {
          ui.setStatus(`Clear cache failed: ${err.message}`);
        }
      },
      onFilterChange(next) {
        const detectionChanged =
          next.preset !== filterState.preset ||
          next.folderSensitivity !== filterState.folderSensitivity ||
          next.dhashThreshold !== filterState.dhashThreshold ||
          next.visualDurationGuard !== filterState.visualDurationGuard;
        Object.assign(filterState, next);
        currentPage = 1;
        if (detectionChanged) {
          runDetectionAndPruneSelection();
        }
        renderReviewState(ui);
      },
      onPageChange(nextPage) {
        currentPage = Math.max(1, Number(nextPage) || 1);
        renderReviewState(ui);
      },
      onToggleItem(id, checked) {
        if (checked) {
          const fileObj = cachedFiles.find((f) => f.id === id);
          if (fileObj && isPathProtected(fileObj, protectedFolders)) {
            ui.setStatus(
              `Blocked: "${fileObj.path}" is inside a Protected Folder. Remove it from Protected Folders first.`
            );
            renderReviewState(ui);
            return;
          }
        }
        selection.setSelected(id, checked);
        renderReviewState(ui);
      },
      onAutoSelect({ rule, preferredFolder, tiers, currentPageOnly = false }) {
        if (currentPageOnly) {
          if (filterState.tier === "folders") {
            ui.setStatus(
              "Switch to All or Exact (T1) tab to auto-select T1 groups on the current page."
            );
            return;
          }
          const win = sliceGroupWindow(getVisibleGroups(), {
            page: currentPage,
            pageSize: DEFAULT_GROUP_PAGE_SIZE,
          });
          currentPage = win.page;
          const res = selection.applyKeepOne(win.items, {
            rule,
            preferredFolder,
            tiers: ["exact"],
            protectedFolders,
            clearBefore: true,
          });
          renderReviewState(ui);
          const protNote =
            res.skippedProtected > 0 ? ` (${res.skippedProtected} protected file(s) skipped)` : "";
          ui.setStatus(
            `Keep-1 (${rule}) selected ${res.itemsSelected} duplicate(s) across ${res.groupsAffected} T1 group(s) on Page ${win.page}${protNote}.`
          );
          return;
        }

        const res = selection.applyKeepOne(detectionResult.groups, {
          rule,
          preferredFolder,
          tiers,
          protectedFolders,
          clearBefore: true,
        });
        renderReviewState(ui);
        const protNote =
          res.skippedProtected > 0 ? ` (${res.skippedProtected} protected file(s) skipped)` : "";
        ui.setStatus(
          `Keep-1 (${rule}) selected ${res.itemsSelected} duplicate(s) across ${res.groupsAffected} group(s)${protNote}.`
        );
      },
      onSelectByFolder(folderQuery) {
        if (!folderQuery) {
          ui.setStatus("Enter a folder filter path before clicking Select by Folder.");
          return;
        }
        const res = selection.selectByFolder(getVisibleGroups(), folderQuery, {
          additive: true,
          protectedFolders,
        });
        renderReviewState(ui);
        const protNote =
          res.skippedProtected > 0 ? ` (${res.skippedProtected} protected file(s) skipped)` : "";
        ui.setStatus(`Selected ${res.matched} item(s) matching folder "${folderQuery}"${protNote}.`);
      },
      onInvertSelection() {
        const res = selection.invert(getVisibleGroups(), { protectedFolders });
        renderReviewState(ui);
        const protNote =
          res.skippedProtected > 0 ? ` (${res.skippedProtected} protected file(s) skipped)` : "";
        ui.setStatus(`Inverted selection (${res.totalSelected} selected${protNote}).`);
      },
      onSelectFolderOverlap(folderGroup, target = "B") {
        const side = target === "A" ? "A" : "B";
        const targetFolder = side === "A" ? folderGroup.folderA : folderGroup.folderB;
        const res = selection.selectFolderOverlap(folderGroup, {
          target: side,
          protectedFolders,
          allGroups: detectionResult.groups,
        });
        renderReviewState(ui);
        const notes = [];
        if (res.skippedProtected > 0) notes.push(`${res.skippedProtected} protected skipped`);
        if (res.skippedLock > 0) notes.push(`${res.skippedLock} skipped by All-Copies Lock`);
        const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
        ui.setStatus(
          `Selected ${res.selected} shared copy(ies) in ${targetFolder.path}${suffix}.`
        );
      },
      onRequestTrashFolder(folderGroup, side = "B") {
        if (activeActionController) return;
        const normSide = side === "A" ? "A" : "B";
        const folder = normSide === "A" ? folderGroup && folderGroup.folderA : folderGroup && folderGroup.folderB;
        const sharedFiles =
          normSide === "A"
            ? (folderGroup && folderGroup.sharedFilesA) || []
            : (folderGroup && folderGroup.sharedFilesB) || [];

        const guard = validateTrashFolderTarget(folder, {
          protectedFolders,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
        });
        if (!guard.ok) {
          ui.setStatus(guard.reason);
          return;
        }

        ui.openConfirmModal({
          mode: "trash-folder",
          folder,
          sharedFiles,
          side: normSide,
          onConfirm: () => executeTrashFolder(ui, folderGroup, normSide),
        });
      },
      onRequestMergeFolders(folderGroup, direction = "B_TO_A", { trashEmptyFolders = false } = {}) {
        if (activeActionController) return;
        const normDir = direction === "A_TO_B" ? "A_TO_B" : "B_TO_A";
        const sourceFolder =
          normDir === "B_TO_A"
            ? folderGroup && folderGroup.folderB
            : folderGroup && folderGroup.folderA;
        const targetFolder =
          normDir === "B_TO_A"
            ? folderGroup && folderGroup.folderA
            : folderGroup && folderGroup.folderB;

        const plan = buildFolderMergePlan({
          sourceFolder,
          targetFolder,
          files: cachedFiles,
          protectedFolders,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
        });

        if (!plan.ok) {
          ui.setStatus(plan.reason);
          return;
        }

        ui.openConfirmModal({
          mode: "merge-folders",
          plan,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          onConfirm: () =>
            executeFolderMerge(ui, folderGroup, normDir, plan, {
              trashEmptyFolders: Boolean(trashEmptyFolders),
            }),
        });
      },
      onRequestBatchExactB({ trashEmptyFolders = false } = {}) {
        if (activeActionController) return;
        const allFilteredFolders = getVisibleFolderGroups();
        const win = sliceGroupWindow(allFilteredFolders, {
          page: currentPage,
          pageSize: DEFAULT_GROUP_PAGE_SIZE,
        });
        ui.openConfirmModal({
          mode: "batch-exact-b",
          pageFolderGroups: win.items,
          allFolderGroups: allFilteredFolders,
          protectedFolders,
          quarantineFolderId,
          quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          trashEmptyFolders: Boolean(trashEmptyFolders),
          onConfirm: ({ plan, mode }) =>
            executeBatchExactB(ui, plan, {
              mode,
              trashEmptyFolders: Boolean(trashEmptyFolders),
            }),
        });
      },
      async onAddProtectedFolder(rawPath) {
        const clean = normalizeProtectedFolderPrefix(rawPath);
        if (!clean) {
          ui.setStatus(
            "Cannot protect root '/' or empty path — enter a specific folder path (e.g. /Favorites)."
          );
          return;
        }
        const next = normalizeProtectedFolders([...protectedFolders, clean]);
        try {
          protectedFolders = await cacheDb.setProtectedFolders(next);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          ui.setStatus(`Protected folder added: ${clean} (files inside are now locked from auto-selection).`);
        } catch (err) {
          ui.setStatus(`Failed to save protected folder: ${err.message}`);
        }
      },
      async onRemoveProtectedFolder(folderPath) {
        const targetLower = String(folderPath || "").trim().toLowerCase();
        const next = protectedFolders.filter((p) => p.toLowerCase() !== targetLower);
        try {
          protectedFolders = await cacheDb.setProtectedFolders(next);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          ui.setStatus(`Removed protected folder: ${folderPath}`);
        } catch (err) {
          ui.setStatus(`Failed to update protected folders: ${err.message}`);
        }
      },
      async onDismissGroup(group) {
        const key = computeGroupDismissKey(group);
        if (!key) return;

        for (const id of getGroupMemberIds(group)) {
          selection.setSelected(id, false);
        }

        const entry = {
          key,
          tier: typeof group.tier === "string" && group.tier ? group.tier : "unknown",
          label: typeof group.label === "string" && group.label ? group.label : key,
          dismissedAt: new Date().toISOString(),
        };
        const next = [...dismissedGroups.filter((d) => d.key !== key), entry];
        try {
          dismissedGroups = await cacheDb.setDismissedGroups(next);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          ui.setStatus(`Marked as Not a Duplicate: ${entry.label}`);
        } catch (err) {
          ui.setStatus(`Failed to save dismissed group: ${err.message}`);
        }
      },
      async onRestoreDismissedGroup(key) {
        const targetKey = typeof key === "string" ? key.trim() : "";
        if (!targetKey) return;
        const next = dismissedGroups.filter((d) => d.key !== targetKey);
        try {
          dismissedGroups = await cacheDb.setDismissedGroups(next);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          ui.setStatus("Restored dismissed group back into duplicate review.");
        } catch (err) {
          ui.setStatus(`Failed to restore dismissed group: ${err.message}`);
        }
      },
      async onRestoreAllDismissed() {
        if (dismissedGroups.length === 0) return;
        try {
          dismissedGroups = await cacheDb.setDismissedGroups([]);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          ui.setStatus("Restored all dismissed groups.");
        } catch (err) {
          ui.setStatus(`Failed to restore dismissed groups: ${err.message}`);
        }
      },
      onClearSelection() {
        selection.clear();
        renderReviewState(ui);
        ui.setStatus("Selection cleared.");
      },
      onRequestQuarantine() {
        const lock = selection.checkLock(detectionResult.groups);
        renderReviewState(ui);
        if (lock.selectedCount === 0 && lock.unknownSelectedIds.length === 0) return;

        const lockReasons = [];
        if (lock.offendingGroupKeys.length > 0) {
          lockReasons.push(
            `All-Copies Deletion Lock triggered: every copy is selected in ${lock.offendingGroupKeys.length} group(s) (${lock.offendingGroupKeys.slice(0, 3).join(", ")}). Uncheck at least 1 copy per highlighted red group.`
          );
        }
        if (lock.unknownSelectedIds.length > 0) {
          lockReasons.push(
            `Selection contains ${lock.unknownSelectedIds.length} stale file ID(s) not present in active duplicate groups. Clear selection and retry.`
          );
        }

        ui.openConfirmModal({
          title: "Confirm Quarantine Move",
          summary: `Move ${lock.selectedCount} file(s) totaling ${formatByteSize(lock.totalBytes)} to folder "${DEFAULT_QUARANTINE_FOLDER_NAME}". An Undo receipt JSON will be saved to IndexedDB${autoDownloadReceipt ? " and downloaded" : ""} for moved files.`,
          proceedLabel: `Quarantine ${lock.selectedCount} File(s)`,
          proceedClass: "ppd-btn ppd-btn-warn",
          lockBlocked: !lock.ok,
          lockMessage: lockReasons.join(" "),
          onConfirm: () => executeQuarantineMove(ui, lock.selectedItems),
        });
      },
      onRequestTrash({ trashEmptyFolders = false } = {}) {
        const lock = selection.checkLock(detectionResult.groups);
        renderReviewState(ui);
        if (lock.selectedCount === 0 && lock.unknownSelectedIds.length === 0) return;

        const lockReasons = [];
        if (lock.offendingGroupKeys.length > 0) {
          lockReasons.push(
            `All-Copies Deletion Lock triggered: every copy is selected in ${lock.offendingGroupKeys.length} group(s) (${lock.offendingGroupKeys.slice(0, 3).join(", ")}). Uncheck at least 1 copy per highlighted red group.`
          );
        }
        if (lock.unknownSelectedIds.length > 0) {
          lockReasons.push(
            `Selection contains ${lock.unknownSelectedIds.length} stale file ID(s) not present in active duplicate groups. Clear selection and retry.`
          );
        }

        const emptyFoldersNote = trashEmptyFolders
          ? "Empty-folder cleanup enabled: after trashing files, affected parent folders will be verified live via PikPak API and trashed only if 0 remaining files/subfolders exist (root, quarantine, and protected folders are skipped)."
          : "";

        ui.openConfirmModal({
          title: "Confirm Move to Trash",
          summary: `Move ${lock.selectedCount} file(s) totaling ${formatByteSize(lock.totalBytes)} to PikPak Trash (recoverable from Trash). Permanent deletion is disabled.`,
          extraNote: emptyFoldersNote,
          proceedLabel: `Move ${lock.selectedCount} File(s) to Trash`,
          proceedClass: "ppd-btn ppd-btn-danger",
          lockBlocked: !lock.ok,
          lockMessage: lockReasons.join(" "),
          onConfirm: () =>
            executeBatchTrash(ui, lock.selectedItems, {
              trashEmptyFolders: Boolean(trashEmptyFolders),
            }),
        });
      },
      onUndoMove() {
        executeUndoMove(ui);
      },
      onDownloadReceipt() {
        if (!latestReceipt) return;
        triggerJsonDownload(`${latestReceipt.receiptId}.json`, latestReceipt);
        ui.setStatus(`Downloaded receipt ${latestReceipt.receiptId}.json.`);
      },
      onAutoDownloadReceiptChange(enabled) {
        autoDownloadReceipt = Boolean(enabled);
        ui.setStatus(
          autoDownloadReceipt
            ? "Auto-download Receipt JSON enabled."
            : "Auto-download Receipt JSON disabled (receipts are still saved to IndexedDB)."
        );
      },
      async onStartEmptyFoldersScan({ scope, folderId, concurrency, delayMs }) {
        if (activeCrawler || activeActionController || activeEmptyScanController) return;

        const resolvedFolderId =
          scope === "full"
            ? ""
            : folderId || (scope === "current" ? detectCurrentFolderId(window.location) : "");

        if (scope === "selected" && !resolvedFolderId) {
          ui.setStatus("Enter a Folder ID for Selected Folder empty-folder scan.");
          return;
        }

        emptyScanNodes = [];
        emptyScanCandidates = [];
        activeEmptyScanController = createActionController();
        ui.hideAuthPause();
        ui.openEmptyFoldersModal();
        ui.setEmptyFoldersCandidates([], { preserveSelection: false });
        ui.setEmptyFoldersProgress({ foldersChecked: 0, emptyFound: 0, statusNote: "Scanning live..." });
        ui.setEmptyFoldersState("running");
        ui.setStatus(
          scope === "full"
            ? "Checking empty folders across Full Drive..."
            : `Checking empty folders in ${scope} folder (${resolvedFolderId || "root"})...`
        );

        let finalNote = "";
        try {
          const nodes = await scanEmptyFoldersLive({
            apiBase,
            rootParentId: resolvedFolderId,
            rootPath: resolvedFolderId ? `/${resolvedFolderId}` : "/",
            concurrency,
            delayMs,
            controller: activeEmptyScanController,
            onProgress({ foldersChecked }) {
              ui.setEmptyFoldersProgress({
                foldersChecked,
                emptyFound: emptyScanCandidates.length,
                statusNote: "Scanning live...",
              });
            },
            onRetry({ attempt, maxRetries, delayMs: waitMs, status }) {
              ui.setStatus(
                `Empty folder scan rate limit/server error (HTTP ${status || "network"}). Retry ${attempt}/${maxRetries} in ${waitMs}ms...`
              );
            },
            onAuthPause({ message }) {
              ui.setEmptyFoldersState("paused-auth");
              ui.showAuthPause(message);
              ui.setStatus("Empty folder scan paused: waiting for refreshed PikPak session/captcha.");
            },
          });

          emptyScanNodes = Array.isArray(nodes) ? nodes : [];
          emptyScanCandidates = findEmptyFolderCandidates(emptyScanNodes, {
            protectedFolders,
            quarantineFolderId,
            quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          });

          ui.hideAuthPause();
          const wasCancelled = Boolean(nodes && nodes.cancelled);
          ui.setEmptyFoldersState(wasCancelled ? "cancelled" : "completed");
          ui.setEmptyFoldersCandidates(emptyScanCandidates, { preserveSelection: false });
          finalNote = wasCancelled
            ? `Scan cancelled (${emptyScanCandidates.length} empty found in completed folders).`
            : `Scan complete.`;
          ui.setEmptyFoldersProgress({
            foldersChecked: emptyScanNodes.length,
            emptyFound: emptyScanCandidates.length,
            statusNote: finalNote,
          });
          ui.setStatus(
            wasCancelled
              ? `Empty folder scan cancelled after checking ${emptyScanNodes.length} folders (${emptyScanCandidates.length} empty found).`
              : `Empty folder scan complete: checked ${emptyScanNodes.length} folders, found ${emptyScanCandidates.length} empty.`
          );
        } catch (err) {
          ui.setEmptyFoldersState("error");
          finalNote = `Scan failed: ${err && err.message ? err.message : String(err)}`;
          ui.setEmptyFoldersProgress({
            foldersChecked: emptyScanNodes.length,
            emptyFound: emptyScanCandidates.length,
            statusNote: finalNote,
          });
          ui.setStatus(`Empty folder scan failed: ${err && err.message ? err.message : String(err)}`);
        } finally {
          activeEmptyScanController = null;
        }
      },
      onPauseEmptyFoldersScan() {
        if (activeEmptyScanController) {
          activeEmptyScanController.pause();
          ui.setEmptyFoldersState("paused");
          ui.setStatus("Empty folder scan paused.");
        }
      },
      onResumeEmptyFoldersScan() {
        if (activeEmptyScanController) {
          ui.hideAuthPause();
          activeEmptyScanController.resume();
          ui.setEmptyFoldersState("running");
          ui.setStatus("Resuming empty folder scan...");
        }
      },
      onCancelEmptyFoldersScan() {
        if (activeEmptyScanController) {
          ui.hideAuthPause();
          activeEmptyScanController.cancel();
          ui.setStatus("Cancelling empty folder scan...");
        }
      },
      async onProtectEmptyFolder(folderPath) {
        const clean = normalizeProtectedFolderPrefix(folderPath);
        if (!clean) return;
        const next = normalizeProtectedFolders([...protectedFolders, clean]);
        try {
          protectedFolders = await cacheDb.setProtectedFolders(next);
          applyDismissedAndProtectedView();
          renderReviewState(ui);
          emptyScanCandidates = findEmptyFolderCandidates(emptyScanNodes, {
            protectedFolders,
            quarantineFolderId,
            quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
          });
          ui.setEmptyFoldersCandidates(emptyScanCandidates, { preserveSelection: true });
          ui.setEmptyFoldersProgress({
            foldersChecked: emptyScanNodes.length,
            emptyFound: emptyScanCandidates.length,
            statusNote: `Protected ${clean}`,
          });
          ui.setStatus(`Protected folder added: ${clean} (excluded from empty-folder cleanup).`);
        } catch (err) {
          ui.setStatus(`Failed to protect folder: ${err.message}`);
        }
      },
      onRequestTrashEmptyFolders(selectedFolders) {
        if (!Array.isArray(selectedFolders) || selectedFolders.length === 0) return;
        const sample = selectedFolders
          .slice(0, 5)
          .map((f) => f.path)
          .join(", ");
        const more = selectedFolders.length > 5 ? ` (+${selectedFolders.length - 5} more)` : "";
        ui.openConfirmModal({
          title: "Confirm Trash Empty Folders",
          summary: `Move ${selectedFolders.length} selected empty folder(s) to PikPak Trash (recoverable from Trash): ${sample}${more}.`,
          extraNote:
            "Each selected folder will be re-verified live via PikPak API immediately before trashing (including recursive check for empty folder trees). Any folder that is no longer empty or became protected will be skipped.",
          proceedLabel: `Trash ${selectedFolders.length} Empty Folder(s)`,
          proceedClass: "ppd-btn ppd-btn-danger",
          onConfirm: () => executeTrashEmptyFolders(ui, selectedFolders),
        });
      },
      onCloseEmptyFolders() {
        if (activeEmptyScanController) {
          ui.hideAuthPause();
          activeEmptyScanController.cancel();
        }
      },
      onPauseAction() {
        if (activeActionController && !actionUserPaused) {
          actionUserPaused = true;
          ui.setActionRunning(true, { paused: true });
          ui.setStatus("Batch action pausing after current step...");
        }
      },
      onResumeAction() {
        if (activeActionController && actionUserPaused) {
          actionUserPaused = false;
          flushActionPauseWaiters();
          ui.setActionRunning(true, { paused: false });
          ui.setStatus("Resuming batch action...");
        }
      },
      onCancelAction() {
        if (activeActionController) {
          ui.hideAuthPause();
          resetActionPauseState();
          activeActionController.cancel();
          ui.setStatus("Cancelling batch action...");
        }
      },
      async onStartHashing() {
        if (activeHasher) return;
        if (!cachedFiles || cachedFiles.length === 0) {
          ui.setStatus("No cached files yet. Run a scan or import cache JSON first.");
          return;
        }

        const fileIndexById = new Map(cachedFiles.map((f) => [f.id, f]));
        const HASH_REFRESH_INTERVAL_MS = 5000;
        let lastVisualRefreshAt = Date.now();
        let finalHashStatus = "";

        activeHasher = createThumbnailHasher({
          files: cachedFiles,
          concurrency: 3,
          async onHashBatch(batch) {
            await cacheDb.updateFileDHashes(batch);
            for (const entry of batch) {
              const existing = fileIndexById.get(entry.id);
              if (existing) existing.dhash = entry.dhash;
            }
            // Throttle live refresh to Tier 2 visual groups only (avoid re-running full 70k-file 4-tier + folder scan per batch)
            const now = Date.now();
            if (now - lastVisualRefreshAt >= HASH_REFRESH_INTERVAL_MS) {
              lastVisualRefreshAt = now;
              const visualGroups = groupVisualDuplicates(cachedFiles, {
                preset: filterState.preset,
                maxDistance: filterState.dhashThreshold,
                durationGuard: filterState.visualDurationGuard,
                quarantineFolderName: DEFAULT_QUARANTINE_FOLDER_NAME,
                excludeParentIds: quarantineFolderId ? [quarantineFolderId] : [],
              }).sort(
                (a, b) =>
                  b.recoverableBytes - a.recoverableBytes ||
                  b.count - a.count ||
                  a.key.localeCompare(b.key)
              );
              rawDetectionResult = {
                ...rawDetectionResult,
                byTier: {
                  ...rawDetectionResult.byTier,
                  visual: visualGroups,
                },
              };
              applyDismissedAndProtectedView();
              renderReviewState(ui);
            }
          },
          onProgress(progress) {
            ui.setHashState(progress.state);
            ui.setHashProgress(progress);
          },
        });

        ui.setHashState("running");
        ui.setStatus("Hashing video thumbnails via GM_xmlhttpRequest (concurrency 3)...");

        try {
          const res = await activeHasher.run();
          ui.setHashState(res.cancelled ? "cancelled" : "completed");
          ui.setHashProgress({
            state: res.cancelled ? "cancelled" : "completed",
            totalEligible: res.totalEligible,
            processed: res.hashed + res.failed,
            hashed: res.hashed,
            cached: res.cached,
            skipped: res.skipped,
            failed: res.failed,
          });
          finalHashStatus = res.cancelled
            ? `Thumbnail hashing cancelled: ${res.hashed} newly hashed, ${res.cached} cached, ${res.failed} failed.`
            : `Thumbnail hashing complete: ${res.hashed} newly hashed, ${res.cached} cached, ${res.skipped} skipped, ${res.failed} failed.`;
          ui.setStatus(finalHashStatus);
        } catch (err) {
          ui.setHashState("idle");
          finalHashStatus = `Thumbnail hashing failed: ${err && err.message ? err.message : String(err)}`;
          ui.setStatus(finalHashStatus);
        } finally {
          activeHasher = null;
          await recomputeFromMemory(ui, { statusMessage: finalHashStatus });
        }
      },
      onPauseHashing() {
        if (activeHasher) {
          activeHasher.pause();
          ui.setHashState("paused");
          ui.setStatus("Thumbnail hashing paused.");
        }
      },
      onResumeHashing() {
        if (activeHasher) {
          activeHasher.resume();
          ui.setHashState("running");
          ui.setStatus("Resuming thumbnail hashing...");
        }
      },
      onCancelHashing() {
        if (activeHasher) {
          activeHasher.cancel();
          ui.setStatus("Cancelling thumbnail hashing...");
        }
      },
      onRetryPreview(item) {
        if (item && item.id) {
          loadPreviewForItem(item);
        }
      },
      onPreviewItem(item) {
        loadPreviewForItem(item);
      },
      onClosePreview() {
        activePreviewFileId = null;
        if (activePreviewController) {
          activePreviewController.cancel();
          activePreviewController = null;
        }
      },
    });

    async function loadPreviewForItem(item) {
      if (!item || !item.id) return;
      if (activePreviewController) {
        activePreviewController.cancel();
        activePreviewController = null;
      }
      activePreviewFileId = item.id;
      ui.openPreviewModal(item);

      const ctrl = createActionController();
      activePreviewController = ctrl;

      try {
        const detail = await fetchFileDetail({
          apiBase,
          fileId: item.id,
          controller: ctrl,
          onAuthPause({ message }) {
            ui.showAuthPause(message);
            ui.setStatus("Preview paused: waiting for refreshed PikPak session/captcha.");
          },
        });
        if (activePreviewFileId !== item.id) return;

        const mergedItem = {
          ...item,
          duration: detail.file.duration ?? item.duration,
          width: detail.file.width ?? item.width,
          height: detail.file.height ?? item.height,
          thumbnail_link: detail.thumbnailUrl || item.thumbnail_link,
        };
        ui.hideAuthPause();
        ui.setPreviewDetail({
          item: mergedItem,
          streamUrl: detail.streamUrl,
          thumbnailUrl: detail.thumbnailUrl || item.thumbnail_link,
        });
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (activePreviewFileId !== item.id) return;
        ui.setPreviewDetail({
          item,
          thumbnailUrl: item.thumbnail_link,
          error: err && err.message ? err.message : String(err),
        });
      } finally {
        if (activePreviewController === ctrl) {
          activePreviewController = null;
        }
      }
    }

    ui.mount(document.body);
    recomputeFromCache(ui);
    return { ui, cacheDb, selection };
  }

  initApp();
})();
