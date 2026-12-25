import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveApiBase,
  clampConcurrency,
  detectCurrentFolderId,
  readAuthHeaders,
  buildListFilesUrl,
  isAuthOrCaptchaError,
  computeCrawlBackoffMs,
  createCrawler,
} from "../src/api.js";
import {
  CACHE_SCHEMA_VERSION,
  FILE_RECORD_FIELDS,
  mergeFileRecord,
  buildCacheExport,
  validateAndParseCacheImport,
  createMemoryCacheDb,
} from "../src/cache-db.js";
import { stripModuleSyntax } from "../scripts/build.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function makeMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function makeJsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async json() {
      return body;
    },
  };
}

test("clampConcurrency enforces 2-4 bounds and crawler never exceeds peak concurrency cap", async () => {
  assert.equal(clampConcurrency(1), 2);
  assert.equal(clampConcurrency(2), 2);
  assert.equal(clampConcurrency(3), 3);
  assert.equal(clampConcurrency(4), 4);
  assert.equal(clampConcurrency(99), 4);

  const storage = makeMockStorage({
    credentials_abc: JSON.stringify({ access_token: "tok-1", token_type: "Bearer" }),
  });

  // Root contains 8 subfolders; each subfolder contains 1 file.
  let inFlight = 0;
  let peakInFlight = 0;

  const fetchFn = async (url) => {
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 15));
    const parsed = new URL(url);
    const parentId = parsed.searchParams.get("parent_id") || "";
    inFlight -= 1;

    if (parentId === "") {
      return makeJsonResponse(200, {
        files: Array.from({ length: 8 }, (_, i) => ({
          id: `dir-${i}`,
          parent_id: "",
          name: `Folder ${i}`,
          kind: "drive#folder",
          trashed: false,
        })),
        next_page_token: "",
      });
    }

    return makeJsonResponse(200, {
      files: [
        {
          id: `file-${parentId}`,
          parent_id: parentId,
          name: `${parentId}.mp4`,
          kind: "drive#file",
          size: "12345",
          hash: "AABBCC",
          mime_type: "video/mp4",
          created_time: "2026-01-01T00:00:00Z",
          modified_time: "2026-01-02T00:00:00Z",
          thumbnail_link: "https://mypikpak.com/thumb.jpg",
          video_media_metadata: { duration: 120, width: 1920, height: 1080 },
          trashed: false,
        },
      ],
      next_page_token: "",
    });
  };

  const crawler = createCrawler({
    apiBase: "https://api-drive.mypikpak.com",
    fetchFn,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
  });

  const result = await crawler.scan({ scope: "full" });
  assert.equal(result.cancelled, false);
  assert.equal(result.foldersScanned, 9);
  assert.equal(result.files.length, 8);
  assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);
  assert.equal(peakInFlight, 2);
});

test("dynamic localStorage auth reader re-reads rotating captcha, deviceid, and x-client-id before every request", async () => {
  const storage = makeMockStorage({
    credentials_main: JSON.stringify({ access_token: "token-v1", token_type: "Bearer" }),
    captcha_token_1: JSON.stringify({ captcha_token: "cap-v1" }),
    deviceid: "dev-123",
    "x-client-id": "cli-999",
  });

  const h1 = readAuthHeaders(storage, null);
  assert.equal(h1.Authorization, "Bearer token-v1");
  assert.equal(h1["x-captcha-token"], "cap-v1");
  assert.equal(h1["x-device-id"], "dev-123");
  assert.equal(h1["x-client-id"], "cli-999");

  const seenCaptchaHeaders = [];
  let pageCall = 0;

  const fetchFn = async (url, init) => {
    seenCaptchaHeaders.push(init.headers["x-captcha-token"]);
    pageCall += 1;
    if (pageCall === 1) {
      // Simulate PikPak rotating captcha token mid-scan
      storage.setItem("captcha_token_1", JSON.stringify({ captcha_token: "cap-v2" }));
      return makeJsonResponse(200, {
        files: [{ id: "f1", name: "a.mp4", kind: "drive#file", size: 10, hash: "h1" }],
        next_page_token: "page-2",
      });
    }
    return makeJsonResponse(200, {
      files: [{ id: "f2", name: "b.mp4", kind: "drive#file", size: 20, hash: "h2" }],
      next_page_token: "",
    });
  };

  const crawler = createCrawler({
    apiBase: "https://api-drive.mypikpak.com",
    fetchFn,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
  });

  const result = await crawler.scan({ scope: "selected", rootParentId: "folder-abc" });
  assert.equal(result.files.length, 2);
  assert.deepEqual(seenCaptchaHeaders, ["cap-v1", "cap-v2"]);
});

test("list URL includes SIZE_MEDIUM, PHASE_TYPE_COMPLETE, trashed=false, and page_token; detectCurrentFolderId parses URLs", () => {
  const url = new URL(buildListFilesUrl("https://api-drive.mypikpak.com", "folder123", "tok9"));
  assert.equal(url.pathname, "/drive/v1/files");
  assert.equal(url.searchParams.get("parent_id"), "folder123");
  assert.equal(url.searchParams.get("limit"), "100");
  assert.equal(url.searchParams.get("thumbnail_size"), "SIZE_MEDIUM");
  assert.equal(url.searchParams.get("page_token"), "tok9");
  assert.deepEqual(JSON.parse(url.searchParams.get("filters")), {
    phase: { eq: "PHASE_TYPE_COMPLETE" },
    trashed: { eq: false },
  });

  assert.equal(detectCurrentFolderId({ pathname: "/drive/all/VN12345", search: "", hash: "" }), "VN12345");
  assert.equal(detectCurrentFolderId({ pathname: "/drive/all", search: "", hash: "" }), "");
  assert.equal(detectCurrentFolderId({ pathname: "/drive/all", search: "?parent_id=XYZ99", hash: "" }), "XYZ99");
  assert.equal(resolveApiBase("mypikpak.com"), "https://api-drive.mypikpak.com");
  assert.equal(resolveApiBase("evil.example.com"), null);
});

test("429 and 5xx trigger exponential backoff with Retry-After support and retry cap", async () => {
  assert.equal(computeCrawlBackoffMs(0, null, 500, 10000), 500);
  assert.equal(computeCrawlBackoffMs(1, null, 500, 10000), 1000);
  assert.equal(computeCrawlBackoffMs(2, "3", 500, 10000), 3000);

  const storage = makeMockStorage({
    credentials_1: JSON.stringify({ access_token: "tok" }),
  });

  const sleeps = [];
  const retries = [];
  let attempt = 0;

  const fetchFn = async () => {
    attempt += 1;
    if (attempt === 1) return makeJsonResponse(429, { error: "rate_limited" }, { "Retry-After": "2" });
    if (attempt === 2) return makeJsonResponse(503, { error: "unavailable" });
    if (attempt === 3) return makeJsonResponse(500, { error: "internal" });
    return makeJsonResponse(200, {
      files: [{ id: "ok-1", name: "vid.mp4", kind: "drive#file", size: 500, hash: "h1" }],
      next_page_token: "",
    });
  };

  const crawler = createCrawler({
    apiBase: "https://api-drive.mypikpak.com",
    fetchFn,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
    maxRetries: 4,
    baseBackoffMs: 500,
    sleepFn: async (ms) => sleeps.push(ms),
    onRetry: (info) => retries.push(info),
  });

  const result = await crawler.scan({ scope: "full" });
  assert.equal(result.files.length, 1);
  assert.deepEqual(sleeps, [2000, 1000, 2000]);
  assert.deepEqual(
    retries.map((r) => r.status),
    [429, 503, 500]
  );

  // Persistent 502 exhausts retries cleanly
  const failingCrawler = createCrawler({
    apiBase: "https://api-drive.mypikpak.com",
    fetchFn: async () => makeJsonResponse(502, { error: "bad_gateway" }),
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    maxRetries: 2,
    baseBackoffMs: 100,
    sleepFn: async () => {},
  });

  await assert.rejects(() => failingCrawler.scan({ scope: "full" }), (err) => err.status === 502);
});

test("HTTP 401 and captcha errors pause gracefully without crashing and resume with fresh tokens", async () => {
  assert.equal(isAuthOrCaptchaError(401, null), true);
  assert.equal(isAuthOrCaptchaError(400, { error: "captcha_invalid" }), true);
  assert.equal(isAuthOrCaptchaError(200, { files: [] }), false);

  const storage = makeMockStorage({
    credentials_1: JSON.stringify({ access_token: "expired-tok" }),
    captcha_1: JSON.stringify({ captcha_token: "old-cap" }),
  });

  let callCount = 0;
  const authPauses = [];
  const seenAuth = [];

  let crawler;
  const fetchFn = async (_url, init) => {
    seenAuth.push({
      auth: init.headers.Authorization,
      cap: init.headers["x-captcha-token"],
    });
    callCount += 1;

    if (callCount === 1) {
      // First page succeeds and queues a second page
      return makeJsonResponse(200, {
        files: [{ id: "f1", name: "first.mp4", kind: "drive#file", size: 100, hash: "h1" }],
        next_page_token: "p2",
      });
    }
    if (callCount === 2) {
      // Second page hits HTTP 401
      return makeJsonResponse(401, { error: "unauthenticated" });
    }
    if (callCount === 3) {
      // Retry hits captcha challenge
      return makeJsonResponse(400, { error: "captcha_invalid", error_code: 9 });
    }
    // Final retry succeeds with refreshed tokens
    return makeJsonResponse(200, {
      files: [{ id: "f2", name: "second.mp4", kind: "drive#file", size: 200, hash: "h2" }],
      next_page_token: "",
    });
  };

  crawler = createCrawler({
    apiBase: "https://api-drive.mypikpak.com",
    fetchFn,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
    onAuthPause(info) {
      authPauses.push(info.reason);
      // Simulate user refreshing session/captcha and clicking Retry
      if (authPauses.length === 1) {
        storage.setItem("credentials_1", JSON.stringify({ access_token: "fresh-tok" }));
      } else {
        storage.setItem("captcha_1", JSON.stringify({ captcha_token: "fresh-cap" }));
      }
      queueMicrotask(() => crawler.resume());
    },
  });

  const result = await crawler.scan({ scope: "full" });
  assert.equal(result.cancelled, false);
  assert.deepEqual(authPauses, ["http-401", "captcha"]);
  assert.deepEqual(
    result.files.map((f) => f.id),
    ["f1", "f2"]
  );
  assert.equal(seenAuth[3].auth, "Bearer fresh-tok");
  assert.equal(seenAuth[3].cap, "fresh-cap");
});

test("cache upsert preserves existing dhash when id, hash, and modified_time are unchanged", async () => {
  const db = createMemoryCacheDb();

  // Seed existing cached files with a computed dhash
  await db.upsertFiles([
    {
      id: "v1",
      parent_id: "dirA",
      path: "/dirA/clip.mp4",
      name: "clip.mp4",
      size: 5000,
      hash: "abc123",
      modified_time: "2026-01-01T00:00:00Z",
      dhash: "0f1e2d3c4b5a6978",
    },
    {
      id: "v-other",
      parent_id: "dirB",
      path: "/dirB/other.mp4",
      name: "other.mp4",
      size: 9000,
      hash: "zzz999",
      modified_time: "2026-01-01T00:00:00Z",
      dhash: "ffffffff00000000",
    },
  ]);

  // Simulate Current/Selected Folder rescan of dirA where v1 is unchanged (incoming dhash is null)
  await db.upsertFiles(
    [
      {
        id: "v1",
        parent_id: "dirA",
        path: "/dirA/clip.mp4",
        name: "clip.mp4",
        size: 5000,
        hash: "abc123",
        modified_time: "2026-01-01T00:00:00Z",
        dhash: null,
      },
    ],
    { preserveDhash: true }
  );

  const allAfterUnchanged = await db.getAllFiles();
  assert.equal(allAfterUnchanged.length, 2, "Upsert must not clear files from other folders");
  const v1Unchanged = allAfterUnchanged.find((f) => f.id === "v1");
  assert.equal(v1Unchanged.dhash, "0f1e2d3c4b5a6978");

  // If modified_time changes, cached dhash must NOT be preserved
  const changed = mergeFileRecord(v1Unchanged, {
    ...v1Unchanged,
    modified_time: "2026-02-01T00:00:00Z",
    dhash: null,
  });
  assert.equal(changed.dhash, null);
});

test("JSON export/import schema round-trips all 15 canonical fields and rejects invalid payloads", () => {
  const sampleFile = {
    id: "file-1",
    parent_id: "dir-1",
    path: "/Movies/demo.mp4",
    name: "demo.mp4",
    size: 1048576,
    hash: "deadbeef",
    mime_type: "video/mp4",
    file_extension: "mp4",
    created_time: "2026-01-01T00:00:00Z",
    modified_time: "2026-01-02T00:00:00Z",
    duration: 3600,
    width: 1920,
    height: 1080,
    thumbnail_link: "https://mypikpak.com/thumb/file-1",
    dhash: "a1b2c3d4e5f60708",
  };

  const exported = buildCacheExport({
    files: [sampleFile],
    meta: { lastScan: { scope: "full", updatedAt: "2026-12-25T15:00:00Z" } },
    exportedAt: "2026-12-25T15:00:00Z",
  });

  assert.equal(exported.schemaVersion, CACHE_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(exported.files[0]), FILE_RECORD_FIELDS);

  const parsed = validateAndParseCacheImport(JSON.stringify(exported));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.files[0], sampleFile);
  assert.deepEqual(parsed.data.meta, exported.meta);

  // Invalid cases
  assert.equal(validateAndParseCacheImport("{bad json").ok, false);
  assert.equal(validateAndParseCacheImport({ schemaVersion: 99, files: [] }).ok, false);
  assert.equal(validateAndParseCacheImport({ schemaVersion: 1, files: "nope" }).ok, false);
  assert.equal(validateAndParseCacheImport({ schemaVersion: 1, files: [{ name: "no-id.mp4" }] }).ok, false);
});

test("bundler strips multi-line ESM imports/exports and built dist userscript satisfies Milestone 1 security rules", () => {
  const sample = `
import {
  alpha,
  beta,
} from "./mod.js";
export const VALUE = 42;
export {
  VALUE,
  alpha,
};
`;
  const stripped = stripModuleSyntax(sample);
  assert.doesNotMatch(stripped, /\bimport\b/);
  assert.doesNotMatch(stripped, /\bexport\b/);
  assert.match(stripped, /const VALUE = 42;/);

  const distPath = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");
  assert.ok(fs.existsSync(distPath), "dist/pikpak-dedupe-helper.user.js must exist");
  const distSrc = fs.readFileSync(distPath, "utf8");

  assert.match(distSrc, /^\/\/ @grant\s+GM_xmlhttpRequest$/m);
  assert.match(distSrc, /^\/\/ @connect\s+\*$/m);
  assert.doesNotMatch(distSrc, /innerHTML/);

  // Zero external URLs outside PikPak domains
  const urls = distSrc.match(/https?:\/\/[^\s"'`)]+/g) || [];
  assert.ok(urls.length > 0, "Expected PikPak domain URLs in userscript");
  for (const u of urls) {
    assert.match(
      u,
      /^https:\/\/(?:api-drive\.)?(?:mypikpak\.com|mypikpak\.net|pikpak\.me)(?:\/|$)/,
      `Unexpected external URL in bundle: ${u}`
    );
  }
});
