import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_BATCH_SIZE,
  stripCopySuffix,
  groupExactDuplicates,
  groupSimilarDuplicates,
  createSelectionManager,
  chunkIds,
  computeBackoffMs,
  executeWithRetry,
  runBatchTrash,
  buildScanReport,
} from "../src/dedupe-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function makeFile(overrides) {
  return {
    id: overrides.id,
    name: overrides.name ?? `${overrides.id}.mp4`,
    path: overrides.path ?? `/Movies/${overrides.name ?? `${overrides.id}.mp4`}`,
    parent_id: overrides.parent_id ?? "root",
    hash: overrides.hash ?? "",
    size: overrides.size ?? 1000,
    kind: overrides.kind ?? "drive#file",
    created_time: overrides.created_time ?? "2026-01-01T00:00:00Z",
    modified_time: overrides.modified_time ?? "2026-01-01T00:00:00Z",
    trashed: overrides.trashed ?? false,
  };
}

test("exact grouping matches hash+size (case-insensitive) and excludes empty hashes, folders, and trashed items", () => {
  const files = [
    makeFile({ id: "f1", hash: "ABC123", size: "1048576", created_time: "2026-01-01T00:00:00Z" }),
    makeFile({ id: "f2", hash: "abc123", size: 1048576, created_time: "2026-02-01T00:00:00Z" }),
    makeFile({ id: "f3", hash: "abc123", size: 2048, name: "different-size.mp4" }),
    makeFile({ id: "e1", hash: "", size: 500 }),
    makeFile({ id: "e2", hash: "   ", size: 500 }),
    makeFile({ id: "e3", hash: null, size: 500 }),
    makeFile({ id: "tr1", hash: "abc123", size: 1048576, trashed: true }),
    makeFile({ id: "dir1", hash: "abc123", size: 1048576, kind: "drive#folder" }),
    makeFile({ id: "solo", hash: "unique999", size: 999 }),
  ];

  const groups = groupExactDuplicates(files);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].hash, "abc123");
  assert.equal(groups[0].size, 1048576);
  assert.deepEqual(
    groups[0].files.map((f) => f.id),
    ["f1", "f2"]
  );
});

test("similar-name grouping catches (1)/(2) and compound extensions while skipping pure exact duplicate groups", () => {
  assert.equal(stripCopySuffix("archive (2).tar.gz").normalizedKey, "archive.tar.gz");
  assert.equal(stripCopySuffix("archive (2).tar.gz").hadCopySuffix, true);
  assert.equal(stripCopySuffix("Movie - Copy (1).mkv").normalizedKey, "movie.mkv");

  const files = [
    // Same name pattern, different hash -> should appear in similarGroups
    makeFile({ id: "s1", name: "holiday.mp4", hash: "h1", size: 100 }),
    makeFile({ id: "s2", name: "holiday (1).mp4", hash: "h2", size: 102 }),
    makeFile({ id: "s3", name: "holiday (2).mp4", hash: "", size: 100 }),
    // Same name pattern, identical exact hash+size -> already in exactGroups, excluded from similarGroups
    makeFile({ id: "x1", name: "exact.mp4", hash: "same", size: 500 }),
    makeFile({ id: "x2", name: "exact (1).mp4", hash: "same", size: 500 }),
    // Same name without copy suffix across folders -> excluded from similarGroups
    makeFile({ id: "n1", name: "cover.jpg", path: "/A/cover.jpg", hash: "c1", size: 10 }),
    makeFile({ id: "n2", name: "cover.jpg", path: "/B/cover.jpg", hash: "c2", size: 12 }),
  ];

  const exactGroups = groupExactDuplicates(files);
  const similarGroups = groupSimilarDuplicates(files, exactGroups);

  assert.equal(exactGroups.length, 1);
  assert.equal(similarGroups.length, 1);
  assert.equal(similarGroups[0].normalizedName, "holiday.mp4");
  assert.deepEqual(
    similarGroups[0].files.map((f) => f.id).sort(),
    ["s1", "s2", "s3"]
  );
});

test("selection Set integrity: check then uncheck removes item so it never enters delete payload", () => {
  const exactGroups = groupExactDuplicates([
    makeFile({ id: "a1", hash: "h1", size: 100 }),
    makeFile({ id: "a2", hash: "h1", size: 100 }),
    makeFile({ id: "a3", hash: "h1", size: 100 }),
  ]);
  const mgr = createSelectionManager(exactGroups, []);

  assert.equal(mgr.toggle("a2", true), true);
  assert.equal(mgr.toggle("a3", true), true);
  assert.equal(mgr.isSelected("a2"), true);
  assert.equal(mgr.isSelected("a3"), true);

  // Uncheck a2 — must not appear in delete plan
  mgr.toggle("a2", false);
  assert.equal(mgr.isSelected("a2"), false);

  // Attempt selecting unknown ID — ignored
  assert.equal(mgr.select("non-existent-id"), false);

  const plan = mgr.buildSafeDeletePlan({ allowDeleteAll: false });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.deleteIds, ["a3"]);
  assert.equal(plan.totalBytes, 100);
});

test("last-copy protection blocks deleting all copies unless allowDeleteAll is explicitly enabled", () => {
  const exactGroups = groupExactDuplicates([
    makeFile({ id: "old", hash: "hx", size: 200, created_time: "2025-01-01T00:00:00Z" }),
    makeFile({ id: "new", hash: "hx", size: 200, created_time: "2026-01-01T00:00:00Z" }),
  ]);
  const mgr = createSelectionManager(exactGroups, []);

  // Selecting first copy is allowed
  assert.equal(mgr.canSelectFile("old"), true);
  mgr.select("old");

  // Selecting the last remaining copy is rejected by canSelectFile when allowDeleteAll=false
  assert.equal(mgr.canSelectFile("new", { allowDeleteAll: false }), false);
  assert.equal(mgr.canSelectFile("new", { allowDeleteAll: true }), true);

  // Even if both are somehow forced into the Set, buildSafeDeletePlan still protects the oldest copy
  mgr.select("new");
  const guardedPlan = mgr.buildSafeDeletePlan({ allowDeleteAll: false });
  assert.equal(guardedPlan.ok, false);
  assert.deepEqual(guardedPlan.deleteIds, ["new"]);
  assert.deepEqual(guardedPlan.keptByGuardIds, ["old"]);
  assert.equal(guardedPlan.blockedGroups.length, 1);

  // Explicit override permits deleting both
  const overridePlan = mgr.buildSafeDeletePlan({ allowDeleteAll: true });
  assert.equal(overridePlan.ok, true);
  assert.deepEqual(overridePlan.deleteIds.sort(), ["new", "old"]);
  assert.equal(overridePlan.totalBytes, 400);
});

test("autoSelectExact honors keep strategies and never selects similar/fuzzy matches", () => {
  const files = [
    makeFile({
      id: "e1",
      name: "movie.mp4",
      path: "/Very/Long/Folder/Path/movie.mp4",
      hash: "h_exact",
      size: 1000,
      created_time: "2024-01-01T00:00:00Z",
    }),
    makeFile({
      id: "e2",
      name: "movie (1).mp4",
      path: "/m.mp4",
      hash: "h_exact",
      size: 1000,
      created_time: "2025-01-01T00:00:00Z",
    }),
    makeFile({
      id: "e3",
      name: "movie (2).mp4",
      path: "/Folder/movie (2).mp4",
      hash: "h_exact",
      size: 1000,
      created_time: "2026-01-01T00:00:00Z",
    }),
    makeFile({ id: "f1", name: "clip.mp4", hash: "h_a", size: 500 }),
    makeFile({ id: "f2", name: "clip (1).mp4", hash: "h_b", size: 510 }),
  ];

  const exactGroups = groupExactDuplicates(files);
  const similarGroups = groupSimilarDuplicates(files, exactGroups);
  const mgr = createSelectionManager(exactGroups, similarGroups);

  mgr.autoSelectExact("oldest");
  assert.equal(mgr.isSelected("e1"), false);
  assert.equal(mgr.isSelected("e2"), true);
  assert.equal(mgr.isSelected("e3"), true);
  assert.equal(mgr.isSelected("f1"), false);
  assert.equal(mgr.isSelected("f2"), false);

  mgr.autoSelectExact("newest");
  assert.equal(mgr.isSelected("e3"), false);
  assert.equal(mgr.isSelected("e1"), true);
  assert.equal(mgr.isSelected("e2"), true);
  assert.equal(mgr.isSelected("f1"), false);
  assert.equal(mgr.isSelected("f2"), false);

  mgr.autoSelectExact("shortest-path");
  assert.equal(mgr.isSelected("e2"), false);
  assert.equal(mgr.isSelected("e1"), true);
  assert.equal(mgr.isSelected("e3"), true);
  assert.equal(mgr.isSelected("f1"), false);
  assert.equal(mgr.isSelected("f2"), false);
});

test("chunkIds splits into 50-item chunks and deduplicates IDs", () => {
  assert.equal(DEFAULT_BATCH_SIZE, 50);
  const raw = Array.from({ length: 125 }, (_, i) => `id-${i}`);
  raw.push("id-0", "id-10", ""); // duplicates & empty ignored

  const chunks = chunkIds(raw, 50);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, 50);
  assert.equal(chunks[1].length, 50);
  assert.equal(chunks[2].length, 25);
  assert.throws(() => chunkIds(["a"], 0));
});

test("429 exponential backoff, Retry-After header, retry cap, and batch chunk execution", async () => {
  assert.equal(computeBackoffMs(0, null, 1000, 30000), 1000);
  assert.equal(computeBackoffMs(1, null, 1000, 30000), 2000);
  assert.equal(computeBackoffMs(2, null, 1000, 30000), 4000);
  assert.equal(computeBackoffMs(0, "3", 1000, 30000), 3000);
  assert.equal(computeBackoffMs(10, null, 1000, 15000), 15000);

  const sleeps = [];
  let calls = 0;
  const res = await executeWithRetry(
    async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429, headers: { "Retry-After": "2" } };
      if (calls === 2) return { ok: false, status: 429, headers: {} };
      return { ok: true, status: 200 };
    },
    {
      maxRetries: 3,
      baseBackoffMs: 500,
      sleepFn: async (ms) => sleeps.push(ms),
    }
  );
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [2000, 1000]);

  // Exhaust retries on persistent 429
  await assert.rejects(
    () =>
      executeWithRetry(
        async () => ({ ok: false, status: 429, headers: {} }),
        {
          maxRetries: 2,
          baseBackoffMs: 100,
          sleepFn: async () => {},
        }
      ),
    (err) => err.status === 429
  );

  // Batch trash splits 120 IDs into 50/50/20 and recovers from a 429 on chunk 2
  const ids = Array.from({ length: 120 }, (_, i) => `f-${i}`);
  const seenChunks = [];
  let chunk2Attempts = 0;
  const batchSleeps = [];
  const batchResult = await runBatchTrash(
    ids,
    async (chunk, idx) => {
      seenChunks.push({ idx, len: chunk.length });
      if (idx === 1 && chunk2Attempts === 0) {
        chunk2Attempts += 1;
        return { ok: false, status: 429, headers: {} };
      }
      return { ok: true, status: 200 };
    },
    {
      batchSize: 50,
      delayMs: 350,
      baseBackoffMs: 500,
      sleepFn: async (ms) => batchSleeps.push(ms),
    }
  );

  assert.equal(batchResult.cancelled, false);
  assert.equal(batchResult.failedChunks.length, 0);
  assert.equal(batchResult.trashedIds.length, 120);
  assert.equal(batchResult.totalChunks, 3);
  assert.deepEqual(seenChunks, [
    { idx: 0, len: 50 },
    { idx: 1, len: 50 },
    { idx: 1, len: 50 },
    { idx: 2, len: 20 },
  ]);
  assert.deepEqual(batchSleeps, [350, 500, 350]);

  // Cancellation stops before processing remaining chunks
  const controller = new AbortController();
  const cancelResult = await runBatchTrash(
    ids,
    async () => {
      controller.abort();
      return { ok: true, status: 200 };
    },
    {
      batchSize: 50,
      delayMs: 350,
      signal: controller.signal,
      sleepFn: async () => {
        const err = new Error("Operation cancelled");
        err.name = "AbortError";
        throw err;
      },
    }
  );
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelResult.trashedIds.length, 50);
});

test("buildScanReport matches requested dry-run JSON schema", () => {
  const exactGroups = groupExactDuplicates([
    makeFile({ id: "f1", hash: "abc123", size: 104857600, created_time: "2026-01-01T00:00:00Z" }),
    makeFile({ id: "f2", hash: "abc123", size: 104857600, created_time: "2026-01-02T00:00:00Z" }),
  ]);
  const mgr = createSelectionManager(exactGroups, []);
  mgr.autoSelectExact("oldest");

  const report = buildScanReport({
    scannedAt: "2026-12-25T15:00:00Z",
    totalFiles: 1240,
    exactGroups,
    similarGroups: [],
    selectionManager: mgr,
    keepStrategy: "oldest",
  });

  assert.deepEqual(report, {
    scannedAt: "2026-12-25T15:00:00Z",
    totalFiles: 1240,
    exactGroups: [{ hash: "abc123", size: 104857600, keepId: "f1", deleteIds: ["f2"] }],
    similarGroups: [],
  });
});

test("userscript embeds identical core logic and enforces zero @connect with @grant none", () => {
  const coreSrc = fs.readFileSync(path.join(rootDir, "src", "dedupe-core.js"), "utf8");
  const scriptSrc = fs.readFileSync(path.join(rootDir, "pikpak-dedupe-helper.user.js"), "utf8");

  const extractBlock = (src) => {
    const startMarker = "// === BEGIN DEDUPE CORE ===";
    const endMarker = "// === END DEDUPE CORE ===";
    const start = src.indexOf(startMarker);
    const end = src.indexOf(endMarker);
    assert.ok(start !== -1 && end !== -1 && end > start, "Missing core markers");
    return src.slice(start, end + endMarker.length).replace(/\r\n/g, "\n");
  };

  assert.equal(extractBlock(scriptSrc), extractBlock(coreSrc));
  assert.match(scriptSrc, /^\/\/ @grant\s+none$/m);
  assert.doesNotMatch(scriptSrc, /^\/\/ @connect\b/m);
  assert.match(scriptSrc, /^\/\/ @match\s+https:\/\/mypikpak\.com\/\*$/m);
  assert.match(scriptSrc, /^\/\/ @match\s+https:\/\/mypikpak\.net\/\*$/m);
  assert.match(scriptSrc, /^\/\/ @match\s+https:\/\/pikpak\.me\/\*$/m);
  assert.doesNotMatch(scriptSrc, /innerHTML/);
});
