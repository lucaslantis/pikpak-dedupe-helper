import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeMediaName,
  detectDuplicateGroups,
  sortDuplicateItems,
  filterDuplicateGroups,
} from "../src/dedupe-engine.js";
import {
  chooseKeeperItem,
  createSelectionManager,
  checkAllCopiesLock,
} from "../src/selection.js";
import {
  normalizeFileRecord,
  readAuthHeaders,
  createActionController,
  findOrCreateQuarantineFolder,
  batchMoveFiles,
  batchTrashFiles,
  groupReceiptItemsByParent,
  undoMoveReceipt,
} from "../src/api.js";
import {
  buildMoveReceipt,
  filterReceiptToMovedIds,
  createMemoryCacheDb,
} from "../src/cache-db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function makeStorage(initial = {}) {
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
  };
}

function makeJsonRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async json() {
      return body;
    },
  };
}

test("Tier 1 exact matching groups identical non-empty GCID hash+size and excludes empty hashes", () => {
  const files = [
    { id: "a1", parent_id: "p1", path: "/A/v1.mp4", name: "v1.mp4", size: 5000, hash: "ABCDEF1234", duration: 100 },
    { id: "a2", parent_id: "p2", path: "/B/v1_copy.mp4", name: "v1_copy.mp4", size: 5000, hash: "abcdef1234", duration: 100 },
    { id: "a3", parent_id: "p3", path: "/C/diff_size.mp4", name: "diff_size.mp4", size: 5001, hash: "abcdef1234", duration: 100 },
    { id: "e1", parent_id: "p1", path: "/A/nohash1.mp4", name: "nohash1.mp4", size: 9000, hash: "", duration: 0 },
    { id: "e2", parent_id: "p2", path: "/B/nohash2.mp4", name: "nohash2.mp4", size: 9000, hash: "   ", duration: 0 },
  ];

  const res = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(res.byTier.exact.length, 1);
  assert.deepEqual(
    res.byTier.exact[0].items.map((f) => f.id).sort(),
    ["a1", "a2"]
  );
  assert.equal(res.byTier.exact[0].recoverableBytes, 5000);
});

test("Tier 3 duration matching respects bounded-span Strict/Balanced/Loose tolerances and excludes Tier 1 exact pairs", () => {
  const files = [
    // Exact pair (same hash + size + duration) -> collapses to 1 rep, NOT a standalone Tier 3 pair
    { id: "ex1", parent_id: "p1", path: "/E/x1.mp4", name: "alpha.mp4", size: 1000, hash: "h_exact", duration: 600 },
    { id: "ex2", parent_id: "p2", path: "/E/x2.mp4", name: "beta.mp4", size: 1000, hash: "h_exact", duration: 600 },
    // Non-exact duration items at 120s, 121s, 122s, 123s (bounded span: maxSec - minSec <= tol)
    { id: "d1", parent_id: "p1", path: "/D/d1.mp4", name: "clip_one.mp4", size: 2000, hash: "h1", duration: 120 },
    { id: "d2", parent_id: "p2", path: "/D/d2.mp4", name: "clip_two.mp4", size: 2200, hash: "h2", duration: 121 },
    { id: "d3", parent_id: "p3", path: "/D/d3.mp4", name: "clip_three.mp4", size: 2400, hash: "h3", duration: 122 },
    { id: "d4", parent_id: "p4", path: "/D/d4.mp4", name: "clip_four.mp4", size: 2600, hash: "h4", duration: 123 },
  ];

  const strict = detectDuplicateGroups(files, { preset: "strict" });
  assert.equal(strict.byTier.exact.length, 1);
  assert.equal(strict.byTier.duration.length, 2);
  for (const g of strict.byTier.duration) {
    const secs = g.items.map((f) => f.duration);
    assert.ok(Math.max(...secs) - Math.min(...secs) <= 1);
  }

  const balanced = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(balanced.byTier.duration.length, 1);
  assert.deepEqual(
    balanced.byTier.duration[0].items.map((f) => f.id).sort(),
    ["d1", "d2", "d3"]
  );

  const loose = detectDuplicateGroups(files, { preset: "loose" });
  assert.equal(loose.byTier.duration.length, 1);
  assert.deepEqual(
    loose.byTier.duration[0].items.map((f) => f.id).sort(),
    ["d1", "d2", "d3", "d4"]
  );
});

test("Tier 4 name normalization strips release/Telegram/copy noise and excludes Tier 1 pairs", () => {
  assert.equal(
    normalizeMediaName("[TG_Channel] @handle Movie.Title.1080p.x265.HEVC (1).mkv"),
    "movie title"
  );
  assert.equal(
    normalizeMediaName("Movie Title 4K h264 copy.mp4"),
    "movie title"
  );

  const files = [
    // Tier 1 exact pair with same name -> excluded from Tier 4
    { id: "t1a", parent_id: "p1", path: "/A/exact.mp4", name: "Exact Video 1080p.mp4", size: 500, hash: "same", duration: 0 },
    { id: "t1b", parent_id: "p2", path: "/B/exact.mp4", name: "Exact Video 1080p.mp4", size: 500, hash: "same", duration: 0 },
    // Tier 4 normalized name match (different hashes/sizes)
    { id: "n1", parent_id: "p1", path: "/A/m1.mkv", name: "[VIP] @bot Sunset.Drive.1080p.x265.mkv", size: 3000, hash: "hn1", duration: 0 },
    { id: "n2", parent_id: "p2", path: "/B/m2.mp4", name: "Sunset Drive 720p h264 (1).mp4", size: 1500, hash: "hn2", duration: 0 },
    // Unrelated short/long name -> pruned by length ratio & token index
    { id: "u1", parent_id: "p1", path: "/A/other.mp4", name: "Completely Different Documentary About Penguins.mp4", size: 4000, hash: "hu1", duration: 0 },
  ];

  const res = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(res.byTier.exact.length, 1);
  assert.equal(res.byTier.name.length, 1);
  assert.deepEqual(
    res.byTier.name[0].items.map((f) => f.id).sort(),
    ["n1", "n2"]
  );

  // Sorting & filtering helpers
  const sortedByPath = sortDuplicateItems(res.byTier.name[0].items, "path");
  assert.equal(sortedByPath[0].id, "n1");
  const filtered = filterDuplicateGroups(res.groups, { tier: "name", keyword: "sunset" });
  assert.equal(filtered.length, 1);
});

test("Keep-1 rules pick expected keeper and default auto-select targets Tier 1 (exact) only", () => {
  const exactGroup = {
    key: "exact:h1::100",
    tier: "exact",
    items: [
      { id: "f1", path: "/Archive/2025/a.mp4", name: "a.mp4", size: 1000, created_time: "2025-01-01T00:00:00Z" },
      { id: "f2", path: "/Keep/a.mp4", name: "a.mp4", size: 2000, created_time: "2026-01-01T00:00:00Z" },
      { id: "f3", path: "/a.mp4", name: "a.mp4", size: 1500, created_time: "2025-06-01T00:00:00Z" },
    ],
  };
  const nameGroup = {
    key: "name:clip:n1_n2",
    tier: "name",
    items: [
      { id: "n1", path: "/X/clip.mp4", name: "clip.mp4", size: 5000, created_time: "2025-01-01T00:00:00Z" },
      { id: "n2", path: "/Y/clip (1).mp4", name: "clip (1).mp4", size: 4000, created_time: "2026-01-01T00:00:00Z" },
    ],
  };

  assert.equal(chooseKeeperItem(exactGroup.items, "largest").id, "f2");
  assert.equal(chooseKeeperItem(exactGroup.items, "oldest").id, "f1");
  assert.equal(chooseKeeperItem(exactGroup.items, "newest").id, "f2");
  assert.equal(chooseKeeperItem(exactGroup.items, "shortest_path").id, "f3");
  assert.equal(chooseKeeperItem(exactGroup.items, "preferred_folder", "/Keep").id, "f2");

  const sel = createSelectionManager();
  // Default tiers = ["exact"] only -> must NOT select items from nameGroup
  sel.applyKeepOne([exactGroup, nameGroup], { rule: "largest" });
  assert.deepEqual(sel.getSelectedIds().sort(), ["f1", "f3"]);
  assert.equal(sel.isSelected("n1"), false);
  assert.equal(sel.isSelected("n2"), false);

  // Explicit fuzzy tier selection
  sel.applyKeepOne([exactGroup, nameGroup], { rule: "largest", tiers: ["name"] });
  assert.deepEqual(sel.getSelectedIds(), ["n2"]);
});

test("Selection Set integrity, Select by Folder, Invert, and hard All-Copies Deletion Lock", () => {
  const groups = [
    {
      key: "exact:g1",
      tier: "exact",
      items: [
        { id: "g1a", path: "/Inbox/clip.mp4", name: "clip.mp4", size: 100 },
        { id: "g1b", path: "/Archive/clip.mp4", name: "clip.mp4", size: 100 },
      ],
    },
    {
      key: "exact:g2",
      tier: "exact",
      items: [
        { id: "g2a", path: "/Inbox/movie.mp4", name: "movie.mp4", size: 500 },
        { id: "g2b", path: "/Inbox/sub/movie.mp4", name: "movie.mp4", size: 500 },
      ],
    },
  ];

  const sel = createSelectionManager();
  sel.selectByFolder(groups, "/Inbox");
  // g2a and g2b are BOTH in /Inbox -> All-Copies Lock MUST trigger for exact:g2!
  const lock1 = sel.checkLock(groups);
  assert.equal(lock1.ok, false);
  assert.deepEqual(lock1.offendingGroupKeys, ["exact:g2"]);

  // Unchecking g2a resolves the lock
  sel.setSelected("g2a", false);
  const lock2 = checkAllCopiesLock(groups, sel.selectedIds);
  assert.equal(lock2.ok, true);
  assert.deepEqual(lock2.offendingGroupKeys, []);
  assert.equal(lock2.selectedCount, 2);
  assert.equal(lock2.totalBytes, 600);

  // Invert flips g1a,g2b -> g1b,g2a
  sel.invert(groups);
  assert.deepEqual(sel.getSelectedIds().sort(), ["g1b", "g2a"]);
});

test("findOrCreateQuarantineFolder reuses existing folder or creates missing folder", async () => {
  const storage = makeStorage({
    credentials_1: JSON.stringify({ access_token: "tok-1", token_type: "Bearer" }),
  });

  // Case 1: Existing folder in root
  const resExisting = await findOrCreateQuarantineFolder({
    apiBase: "https://api-drive.mypikpak.com",
    name: "_Duplicates_Review",
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    fetchFn: async () =>
      makeJsonRes(200, {
        files: [{ id: "q-existing", kind: "drive#folder", name: "_Duplicates_Review", trashed: false }],
        next_page_token: "",
      }),
  });
  assert.deepEqual(resExisting, { id: "q-existing", name: "_Duplicates_Review", created: false });

  // Case 2: Missing folder -> creates via POST /drive/v1/files
  const calls = [];
  const resCreated = await findOrCreateQuarantineFolder({
    apiBase: "https://api-drive.mypikpak.com",
    name: "_Duplicates_Review",
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === "GET") {
        return makeJsonRes(200, { files: [], next_page_token: "" });
      }
      return makeJsonRes(200, { id: "q-new", kind: "drive#folder", name: "_Duplicates_Review" });
    },
  });
  assert.deepEqual(resCreated, { id: "q-new", name: "_Duplicates_Review", created: true });
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].body.kind, "drive#folder");
  assert.equal(calls[1].body.name, "_Duplicates_Review");
});

test("chunked batchMove and batchTrash split into chunks of 50 and retry on HTTP 429", async () => {
  const storage = makeStorage({
    credentials_1: JSON.stringify({ access_token: "tok-1", token_type: "Bearer" }),
  });

  const ids = Array.from({ length: 120 }, (_, i) => `f-${i + 1}`);
  const moveChunkSizes = [];
  let firstChunk429Done = false;
  let retries = 0;

  const moveRes = await batchMoveFiles({
    apiBase: "https://api-drive.mypikpak.com",
    ids,
    targetParentId: "q1",
    chunkSize: 50,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    sleepFn: async () => {},
    onRetry: () => {
      retries += 1;
    },
    fetchFn: async (url, init) => {
      assert.match(url, /\/drive\/v1\/files:batchMove$/);
      const body = JSON.parse(init.body);
      if (!firstChunk429Done) {
        firstChunk429Done = true;
        return makeJsonRes(429, { error: "rate_limited" }, { "Retry-After": "1" });
      }
      moveChunkSizes.push(body.ids.length);
      assert.equal(body.to.parent_id, "q1");
      return makeJsonRes(200, { task_id: "ok" });
    },
  });

  assert.equal(retries, 1);
  assert.deepEqual(moveChunkSizes, [50, 50, 20]);
  assert.equal(moveRes.movedIds.length, 120);
  assert.equal(moveRes.cancelled, false);

  // batchTrash chunks of 50
  const trashChunkSizes = [];
  const trashRes = await batchTrashFiles({
    apiBase: "https://api-drive.mypikpak.com",
    ids: ids.slice(0, 55),
    chunkSize: 50,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    sleepFn: async () => {},
    fetchFn: async (url, init) => {
      assert.match(url, /\/drive\/v1\/files:batchTrash$/);
      const body = JSON.parse(init.body);
      trashChunkSizes.push(body.ids.length);
      return makeJsonRes(200, { task_id: "ok" });
    },
  });
  assert.deepEqual(trashChunkSizes, [50, 5]);
  assert.equal(trashRes.trashedIds.length, 55);
});

test("partial batchMove cancel records only actually moved IDs and 1-Click Undo groups back to original parent_ids", async () => {
  const storage = makeStorage({
    credentials_1: JSON.stringify({ access_token: "tok-1", token_type: "Bearer" }),
  });

  const plannedItems = [
    { id: "f1", name: "a.mp4", parent_id: "p1" },
    { id: "f2", name: "b.mp4", parent_id: "p2" },
    { id: "f3", name: "c.mp4", parent_id: "p1" },
    { id: "f4", name: "d.mp4", parent_id: "" },
  ];

  const receipt = buildMoveReceipt({
    targetFolderId: "q1",
    items: plannedItems,
    now: new Date("2026-12-25T16:00:00Z"),
  });
  assert.equal(receipt.receiptId, "move_2026-12-25T16-00-00Z");
  assert.equal(receipt.createdAt, "2026-12-25T16:00:00Z");

  // Simulate cancel after first chunk of 2 succeeds
  const ctrl = createActionController();
  const partialRes = await batchMoveFiles({
    apiBase: "https://api-drive.mypikpak.com",
    ids: plannedItems.map((x) => x.id),
    targetParentId: "q1",
    chunkSize: 2,
    controller: ctrl,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    onChunkSuccess: () => {
      ctrl.cancel();
    },
    fetchFn: async () => makeJsonRes(200, { ok: true }),
  });

  assert.equal(partialRes.cancelled, true);
  assert.deepEqual(partialRes.movedIds, ["f1", "f2"]);

  const db = createMemoryCacheDb();
  const activeReceipt = filterReceiptToMovedIds(receipt, partialRes.movedIds);
  await db.saveReceipt(activeReceipt);
  const stored = await db.getLatestReceipt();
  assert.deepEqual(
    stored.items.map((x) => x.id),
    ["f1", "f2"]
  );

  // Verify Undo grouping on full multi-parent receipt
  const grouped = groupReceiptItemsByParent(receipt);
  assert.deepEqual(
    grouped.map((g) => ({ parentId: g.parentId, ids: g.ids })),
    [
      { parentId: "p1", ids: ["f1", "f3"] },
      { parentId: "p2", ids: ["f2"] },
      { parentId: "", ids: ["f4"] },
    ]
  );

  const undoCalls = [];
  const undoRes = await undoMoveReceipt({
    apiBase: "https://api-drive.mypikpak.com",
    receipt,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      undoCalls.push({ parent_id: body.to.parent_id, ids: body.ids });
      return makeJsonRes(200, { ok: true });
    },
  });

  assert.equal(undoRes.cancelled, false);
  assert.equal(undoRes.restoredIds.length, 4);
  assert.deepEqual(undoCalls, [
    { parent_id: "p1", ids: ["f1", "f3"] },
    { parent_id: "p2", ids: ["f2"] },
    { parent_id: "", ids: ["f4"] },
  ]);
});

test("built v2.3.0 bundle preserves @version 2.3.0 and strict security constraints", () => {
  const distPath = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");
  assert.ok(fs.existsSync(distPath), "dist/pikpak-dedupe-helper.user.js must exist");
  const src = fs.readFileSync(distPath, "utf8");

  assert.match(src, /^\/\/ @version\s+2\.3\.0$/m);
  assert.match(src, /^\/\/ @grant\s+GM_xmlhttpRequest$/m);
  assert.match(src, /^\/\/ @connect\s+\*$/m);
  assert.doesNotMatch(src, /innerHTML/);
  assert.doesNotMatch(src, /batchDelete/);
});

test("M2.1: Tier 3 prevents transitive duration chaining and rejects extreme size ratios on Strict", () => {
  const chainFiles = [100, 101, 102, 103, 104].map((sec, idx) => ({
    id: `c${idx}`,
    parent_id: "p1",
    path: `/Chain/v${idx}.mp4`,
    name: `unique_title_${idx}.mp4`,
    size: 50_000_000,
    hash: `hc${idx}`,
    duration: sec,
  }));

  const strictChain = detectDuplicateGroups(chainFiles, { preset: "strict" });
  assert.equal(strictChain.byTier.duration.length, 2);
  for (const g of strictChain.byTier.duration) {
    const secs = g.items.map((f) => f.duration);
    assert.ok(
      Math.max(...secs) - Math.min(...secs) <= 1,
      "Strict duration group must never exceed 1s span"
    );
  }

  // Extreme size ratio: 100 KB vs 100 MB (ratio 0.001 < 0.15) rejected on Strict, allowed on Loose
  const ratioFiles = [
    { id: "r1", parent_id: "p1", path: "/R/small.mp4", name: "preview_alpha.mp4", size: 100_000, hash: "hr1", duration: 300 },
    { id: "r2", parent_id: "p2", path: "/R/huge.mp4", name: "full_beta.mp4", size: 100_000_000, hash: "hr2", duration: 300 },
  ];
  assert.equal(detectDuplicateGroups(ratioFiles, { preset: "strict" }).byTier.duration.length, 0);
  assert.equal(detectDuplicateGroups(ratioFiles, { preset: "loose" }).byTier.duration.length, 1);
});

test("M2.1: Tier 4 rejects episode/part false positives even on Loose while matching real episode duplicates", () => {
  const files = [
    { id: "ep1", parent_id: "p1", path: "/TV/s1e1.mp4", name: "Show S01E01.mp4", size: 500, hash: "h1", duration: 0 },
    { id: "ep2", parent_id: "p1", path: "/TV/s1e2.mp4", name: "Show S01E02.mp4", size: 510, hash: "h2", duration: 0 },
    { id: "pt1", parent_id: "p1", path: "/M/p1.mp4", name: "Movie Part 1.mp4", size: 600, hash: "h3", duration: 0 },
    { id: "pt2", parent_id: "p1", path: "/M/p2.mp4", name: "Movie Part 2.mp4", size: 610, hash: "h4", duration: 0 },
    // Real duplicate of S01E01 with codec/copy noise
    { id: "ep1_dup", parent_id: "p2", path: "/Inbox/s1e1_dup.mkv", name: "Show S01E01 [1080p] (1).mkv", size: 900, hash: "h5", duration: 0 },
    // Pure numeric/short stubs must be ignored
    { id: "num1", parent_id: "p1", path: "/N/01.mp4", name: "01.mp4", size: 100, hash: "h6", duration: 0 },
    { id: "num2", parent_id: "p2", path: "/N/01_copy.mp4", name: "01 (1).mp4", size: 120, hash: "h7", duration: 0 },
  ];

  const loose = detectDuplicateGroups(files, { preset: "loose" });
  assert.equal(loose.byTier.name.length, 1);
  assert.deepEqual(
    loose.byTier.name[0].items.map((f) => f.id).sort(),
    ["ep1", "ep1_dup"]
  );
});

test("M2.1: Tier 1 collapses exact clones to 1 canonical representative before Tiers 3 & 4", () => {
  const files = [
    { id: "a", parent_id: "p1", path: "/A/concert.mp4", name: "Live Concert 1080p.mp4", size: 5000, hash: "samehash", duration: 400 },
    { id: "b", parent_id: "p2", path: "/B/concert.mp4", name: "Live Concert 1080p.mp4", size: 5000, hash: "samehash", duration: 400 },
    { id: "c", parent_id: "p3", path: "/C/concert_720.mp4", name: "Live Concert 720p.mp4", size: 3000, hash: "otherhash", duration: 401 },
  ];

  const res = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(res.byTier.exact.length, 1);
  assert.deepEqual(res.byTier.exact[0].items.map((f) => f.id).sort(), ["a", "b"]);

  // Tier 3 and Tier 4 must contain {rep("a"), "c"} of size 2 — never {"a", "b", "c"}
  assert.equal(res.byTier.duration.length, 1);
  assert.deepEqual(res.byTier.duration[0].items.map((f) => f.id).sort(), ["a", "c"]);
  assert.equal(res.byTier.name.length, 1);
  assert.deepEqual(res.byTier.name[0].items.map((f) => f.id).sort(), ["a", "c"]);
});

test("M2.1: Quarantined files under /_Duplicates_Review/ and excludeParentIds are excluded from grouping", () => {
  const files = [
    { id: "live1", parent_id: "p1", path: "/Movies/clip.mp4", name: "clip.mp4", size: 5000, hash: "h_same", duration: 200 },
    { id: "q1", parent_id: "q_folder", path: "/_Duplicates_Review/clip.mp4", name: "clip.mp4", size: 5000, hash: "h_same", duration: 200 },
    { id: "q2", parent_id: "custom_q", path: "/Moved/clip.mp4", name: "clip.mp4", size: 5000, hash: "h_same", duration: 200 },
  ];

  const res = detectDuplicateGroups(files, {
    preset: "balanced",
    excludeParentIds: ["custom_q"],
  });
  assert.equal(res.groups.length, 0);
  assert.equal(res.stats.totalFiles, 1);
});

test("M2.1: Keep Preferred Folder skips groups without matching items and lock refuses unknown IDs", () => {
  const groups = [
    {
      key: "exact:matched",
      tier: "exact",
      items: [
        { id: "m1", path: "/KeepMe/a.mp4", name: "a.mp4", size: 1000 },
        { id: "m2", path: "/Temp/a.mp4", name: "a.mp4", size: 2000 },
      ],
    },
    {
      key: "exact:unmatched",
      tier: "exact",
      items: [
        { id: "u1", path: "/OtherA/b.mp4", name: "b.mp4", size: 1000 },
        { id: "u2", path: "/OtherB/b.mp4", name: "b.mp4", size: 2000 },
      ],
    },
  ];

  const sel = createSelectionManager();
  // Empty preferredFolder skips all groups
  const emptyRes = sel.applyKeepOne(groups, { rule: "preferred_folder", preferredFolder: "" });
  assert.equal(emptyRes.groupsAffected, 0);
  assert.equal(sel.size(), 0);

  // Non-empty preferredFolder selects only in matched group and skips unmatched group
  const res = sel.applyKeepOne(groups, { rule: "preferred_folder", preferredFolder: "/KeepMe" });
  assert.equal(res.groupsAffected, 1);
  assert.deepEqual(sel.getSelectedIds(), ["m2"]);
  assert.equal(sel.isSelected("u1"), false);
  assert.equal(sel.isSelected("u2"), false);

  // Belt-and-suspenders: unknown/stale ID in selection Set causes checkAllCopiesLock to refuse
  sel.setSelected("stale-ghost-id", true);
  const lock = sel.checkLock(groups);
  assert.equal(lock.ok, false);
  assert.deepEqual(lock.unknownSelectedIds, ["stale-ghost-id"]);
});

test("M2.1: normalizeFileRecord handles duration_millis/params and readAuthHeaders picks freshest captcha", () => {
  const fromMillis = normalizeFileRecord(
    {
      id: "vm1",
      name: "clip.mp4",
      size: 1234,
      video_media_metadata: { duration_millis: 45000, width: 1280, height: 720 },
    },
    "/Videos"
  );
  assert.equal(fromMillis.duration, 45);
  assert.equal(fromMillis.width, 1280);
  assert.equal(fromMillis.height, 720);

  const fromParams = normalizeFileRecord(
    {
      id: "vp1",
      name: "param_clip.mp4",
      size: 5678,
      params: { duration: "95", width: "1920", height: "1080" },
    },
    "/Videos"
  );
  assert.equal(fromParams.duration, 95);
  assert.equal(fromParams.width, 1920);
  assert.equal(fromParams.height, 1080);

  // Freshest non-expired captcha token wins over older expired token at index 0
  const storage = makeStorage({
    credentials_main: JSON.stringify({ access_token: "acc-1", token_type: "Bearer" }),
    captcha_old: JSON.stringify({ captcha_token: "stale-expired", expires_at: 1600000000 }),
    captcha_fresh: JSON.stringify({ captcha_token: "fresh-valid", expires_at: 4102444800 }),
  });
  const headers = readAuthHeaders(storage, null);
  assert.equal(headers["x-captcha-token"], "fresh-valid");
});

test("M2.1: receipt preserves original_path and undoMoveReceipt continues past HTTP 404 deleted parent", async () => {
  const storage = makeStorage({
    credentials_1: JSON.stringify({ access_token: "tok-1", token_type: "Bearer" }),
  });

  const receipt = buildMoveReceipt({
    targetFolderId: "q1",
    items: [
      { id: "f1", name: "a.mp4", parent_id: "deleted_dir", path: "/OldDeleted/a.mp4" },
      { id: "f2", name: "b.mp4", parent_id: "live_dir", path: "/Movies/Sub/b.mp4" },
    ],
    now: new Date("2026-12-25T16:00:00Z"),
  });
  assert.equal(receipt.items[0].original_path, "/OldDeleted/a.mp4");
  assert.equal(receipt.items[1].original_path, "/Movies/Sub/b.mp4");

  // Uncertain chunk IDs tagged when filtered with uncertainIds
  const uncertainReceipt = filterReceiptToMovedIds(receipt, ["f2"], {
    status: "partial_error",
    uncertainIds: ["f1"],
  });
  assert.equal(uncertainReceipt.items.find((i) => i.id === "f1").uncertain, true);
  assert.equal(uncertainReceipt.items.find((i) => i.id === "f2").uncertain, undefined);

  // Undo continues restoring live_dir even when deleted_dir returns HTTP 404
  const undoRes = await undoMoveReceipt({
    apiBase: "https://api-drive.mypikpak.com",
    receipt,
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.to.parent_id === "deleted_dir") {
        return makeJsonRes(404, { error: "file_not_found" });
      }
      return makeJsonRes(200, { ok: true });
    },
  });

  assert.equal(undoRes.cancelled, false);
  assert.deepEqual(undoRes.restoredIds, ["f2"]);
  assert.deepEqual(undoRes.failedIds, ["f1"]);
  assert.equal(undoRes.failedGroups.length, 1);
  assert.equal(undoRes.failedGroups[0].parentId, "deleted_dir");
  assert.equal(undoRes.failedGroups[0].status, 404);
});
