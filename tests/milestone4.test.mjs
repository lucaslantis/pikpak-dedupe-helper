import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  FOLDER_OVERLAP_THRESHOLDS,
  FOLDER_PARTIAL_MODE,
  normalizeFolderPath,
  normalizeProtectedFolderPrefix,
  normalizeProtectedFolders,
  isPathProtected,
  isAncestorOrDescendantFolder,
  detectFolderDuplicates,
  validateFolderMergeTargets,
  buildFolderMergePlan,
  areFolderMergePlansEqual,
  buildBatchExactBPlan,
  findEmptyFolderCandidates,
} from "../src/dedupe-folders.js";
import {
  detectDuplicateGroups,
  computeLevenshteinDistance,
  computeGroupDismissKey,
  getGroupMemberIds,
  computeDeduplicatedRecoverableBytes,
  sliceGroupWindow,
  DEFAULT_GROUP_PAGE_SIZE,
  filterFolderGroups,
} from "../src/dedupe-engine.js";
import {
  chooseKeeperItem,
  createSelectionManager,
  applyKeepOneSelection,
  selectFilesByFolder,
  invertGroupSelection,
  selectFolderOverlapCopies,
  checkAllCopiesLock,
} from "../src/selection.js";
import {
  createMemoryCacheDb,
  buildCacheExport,
  validateAndParseCacheImport,
} from "../src/cache-db.js";
import {
  isFolderLiveEmpty,
  findEmptyFolderIds,
  listFolderChildrenLive,
  scanEmptyFoldersLive,
  batchMoveFiles,
  undoMoveReceipt,
  createActionController,
} from "../src/api.js";
import {
  collectEmptyFolderCandidates,
  trashVerifiedEmptyFolders,
  validateTrashFolderTarget,
  executeFolderMergeLive,
  executeBatchExactBLive,
  executeTrashEmptyFoldersLive,
} from "../src/main.js";
import { createShadowUI } from "../src/ui-shadow.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("Folder-level duplicate detection computes Jaccard & containment and honors Strict/Balanced/Loose thresholds", () => {
  assert.deepEqual(FOLDER_OVERLAP_THRESHOLDS, { strict: 0.9, balanced: 0.75, loose: 0.6 });

  const files = [
    // Identical folders: /MoviesA and /MoviesB share 3/3 hashes (Jaccard=1.0, Containment=1.0)
    { id: "a1", parent_id: "pa", path: "/MoviesA/m1.mp4", name: "m1.mp4", size: 1000, hash: "h1" },
    { id: "a2", parent_id: "pa", path: "/MoviesA/m2.mp4", name: "m2.mp4", size: 2000, hash: "h2" },
    { id: "a3", parent_id: "pa", path: "/MoviesA/m3.mp4", name: "m3.mp4", size: 3000, hash: "h3" },
    { id: "b1", parent_id: "pb", path: "/MoviesB/m1.mp4", name: "m1.mp4", size: 1000, hash: "h1" },
    { id: "b2", parent_id: "pb", path: "/MoviesB/m2.mp4", name: "m2.mp4", size: 2000, hash: "h2" },
    { id: "b3", parent_id: "pb", path: "/MoviesB/m3.mp4", name: "m3.mp4", size: 3000, hash: "h3" },

    // Subset folder: /Subset has 2/2 hashes inside /Superset (5 hashes) -> Jaccard=0.40, Containment=1.00
    { id: "s1", parent_id: "psup", path: "/Superset/f1.mp4", name: "f1.mp4", size: 500, hash: "hs1" },
    { id: "s2", parent_id: "psup", path: "/Superset/f2.mp4", name: "f2.mp4", size: 600, hash: "hs2" },
    { id: "s3", parent_id: "psup", path: "/Superset/f3.mp4", name: "f3.mp4", size: 700, hash: "hs3" },
    { id: "s4", parent_id: "psup", path: "/Superset/f4.mp4", name: "f4.mp4", size: 800, hash: "hs4" },
    { id: "s5", parent_id: "psup", path: "/Superset/f5.mp4", name: "f5.mp4", size: 900, hash: "hs5" },
    { id: "sub1", parent_id: "psub", path: "/Subset/f1.mp4", name: "f1.mp4", size: 500, hash: "hs1" },
    { id: "sub2", parent_id: "psub", path: "/Subset/f2.mp4", name: "f2.mp4", size: 600, hash: "hs2" },

    // Partial overlap folder: /PartA (3 hashes) vs /PartB (3 hashes) share 2 hashes -> Jaccard=0.50, Containment=0.667
    // Should match ONLY on Loose (>= 0.60), NOT on Balanced (>= 0.75) or Strict (>= 0.90)
    { id: "p1", parent_id: "ppa", path: "/PartA/x1.mp4", name: "x1.mp4", size: 100, hash: "hp1" },
    { id: "p2", parent_id: "ppa", path: "/PartA/x2.mp4", name: "x2.mp4", size: 100, hash: "hp2" },
    { id: "p3", parent_id: "ppa", path: "/PartA/x3.mp4", name: "x3.mp4", size: 100, hash: "hp3" },
    { id: "q1", parent_id: "ppb", path: "/PartB/x1.mp4", name: "x1.mp4", size: 100, hash: "hp1" },
    { id: "q2", parent_id: "ppb", path: "/PartB/x2.mp4", name: "x2.mp4", size: 100, hash: "hp2" },
    { id: "q4", parent_id: "ppb", path: "/PartB/x4.mp4", name: "x4.mp4", size: 100, hash: "hp4" },
  ];

  const strictRes = detectFolderDuplicates(files, { preset: "strict" });
  assert.equal(strictRes.length, 2);

  const identicalCard = strictRes.find(
    (g) => g.folderA.path === "/MoviesA" && g.folderB.path === "/MoviesB"
  );
  assert.ok(identicalCard, "Expected identical folder pair");
  assert.equal(identicalCard.jaccard, 1);
  assert.equal(identicalCard.containment, 1);
  assert.equal(identicalCard.sharedHashCount, 3);
  assert.equal(identicalCard.recoverableBytes, 6000);

  const subsetCard = strictRes.find(
    (g) => g.folderA.path === "/Superset" && g.folderB.path === "/Subset"
  );
  assert.ok(subsetCard, "Expected /Superset as Folder A and /Subset as Folder B");
  assert.equal(subsetCard.containment, 1);
  assert.equal(subsetCard.jaccard, 0.4);
  assert.equal(subsetCard.recoverableBytes, 1100);

  // Balanced (>= 0.75) still excludes 2/3 = 0.667 overlap
  const balancedRes = detectFolderDuplicates(files, { preset: "balanced" });
  assert.equal(balancedRes.length, 2);

  // Loose (>= 0.60) includes /PartA <-> /PartB (containment 2/3 = 0.667)
  const looseRes = detectFolderDuplicates(files, { preset: "loose" });
  assert.equal(looseRes.length, 3);
  const partialCard = looseRes.find((g) => g.folderA.path === "/PartA" && g.folderB.path === "/PartB");
  assert.ok(partialCard);
  assert.ok(Math.abs(partialCard.containment - 2 / 3) < 1e-6);
  assert.equal(partialCard.jaccard, 0.5);

  // Folder filter helper
  assert.equal(filterFolderGroups(looseRes, { folderQuery: "subset" }).length, 1);
  assert.equal(filterFolderGroups(looseRes, { minSizeBytes: 5000 }).length, 1);
});

test("Folder detection excludes ancestor-descendant pairs, quarantine folders, and folders with < 2 hashed files", () => {
  assert.equal(isAncestorOrDescendantFolder("/Movies", "/Movies/2025"), true);
  assert.equal(isAncestorOrDescendantFolder("/Movies/2025/Clips", "/Movies"), true);
  assert.equal(isAncestorOrDescendantFolder("/", "/Sub"), true);
  assert.equal(isAncestorOrDescendantFolder("/Fav", "/Favorites"), false);
  assert.equal(isAncestorOrDescendantFolder("/Movies", "/Movies"), false);

  const files = [
    // Parent /Archive and its own subfolder /Archive/Backup share identical hashes -> MUST NOT flag
    { id: "par1", parent_id: "p_arch", path: "/Archive/a.mp4", name: "a.mp4", size: 1000, hash: "ha1" },
    { id: "par2", parent_id: "p_arch", path: "/Archive/b.mp4", name: "b.mp4", size: 1000, hash: "ha2" },
    { id: "chi1", parent_id: "p_sub", path: "/Archive/Backup/a.mp4", name: "a.mp4", size: 1000, hash: "ha1" },
    { id: "chi2", parent_id: "p_sub", path: "/Archive/Backup/b.mp4", name: "b.mp4", size: 1000, hash: "ha2" },

    // Quarantined folder by path and by excludeParentIds -> MUST NOT flag
    { id: "q1", parent_id: "pq1", path: "/_Duplicates_Review/a.mp4", name: "a.mp4", size: 1000, hash: "ha1" },
    { id: "q2", parent_id: "pq1", path: "/_Duplicates_Review/b.mp4", name: "b.mp4", size: 1000, hash: "ha2" },
    { id: "qe1", parent_id: "quar_id", path: "/CustomQ/a.mp4", name: "a.mp4", size: 1000, hash: "ha1" },
    { id: "qe2", parent_id: "quar_id", path: "/CustomQ/b.mp4", name: "b.mp4", size: 1000, hash: "ha2" },

    // Folder with only 1 non-empty hashed file (+ 1 empty hash file) -> MUST NOT flag (< 2 hashed files)
    { id: "s1", parent_id: "p_tiny1", path: "/TinyA/only.mp4", name: "only.mp4", size: 1000, hash: "htiny" },
    { id: "s2", parent_id: "p_tiny1", path: "/TinyA/nohash.mp4", name: "nohash.mp4", size: 1000, hash: "" },
    { id: "s3", parent_id: "p_tiny2", path: "/TinyB/only.mp4", name: "only.mp4", size: 1000, hash: "htiny" },
    { id: "s4", parent_id: "p_tiny2", path: "/TinyB/nohash.mp4", name: "nohash.mp4", size: 1000, hash: "   " },

    // Trashed files -> MUST NOT flag
    { id: "t1", parent_id: "p_tr", path: "/TrashedCopy/a.mp4", name: "a.mp4", size: 1000, hash: "ha1", trashed: true },
    { id: "t2", parent_id: "p_tr", path: "/TrashedCopy/b.mp4", name: "b.mp4", size: 1000, hash: "ha2", trashed: true },
  ];

  const res = detectFolderDuplicates(files, {
    preset: "loose",
    excludeParentIds: ["quar_id"],
  });
  assert.equal(res.length, 0);
});

test("Path-segment-safe isPathProtected enforces /Fav vs /Favorites boundary, rejects root '/', and persists in cache DB", async () => {
  assert.equal(normalizeFolderPath("Favorites/"), "/Favorites");
  assert.equal(normalizeProtectedFolderPrefix("/"), "");
  assert.equal(normalizeProtectedFolderPrefix("///"), "");
  assert.equal(normalizeProtectedFolderPrefix("  "), "");
  assert.equal(normalizeProtectedFolderPrefix("Fav/"), "/Fav");

  assert.deepEqual(
    normalizeProtectedFolders(["/", "  ", "/Fav/", "/fav", "Archive\\Keep/"]),
    ["/Fav", "/Archive/Keep"]
  );

  // Segment-safe matching
  assert.equal(isPathProtected("/Fav/clip.mp4", ["/Fav"]), true);
  assert.equal(isPathProtected("/Fav/sub/a.mp4", ["/Fav"]), true);
  assert.equal(isPathProtected("/Fav", ["/Fav"]), true);
  assert.equal(isPathProtected("/fav/SUB/clip.mp4", ["/Fav"]), true);
  assert.equal(isPathProtected("/Favorites/clip.mp4", ["/Fav"]), false);
  assert.equal(isPathProtected("/My/Fav/clip.mp4", ["/Fav"]), false);

  // Bare root "/" must NEVER protect anything
  assert.equal(isPathProtected("/Movies/clip.mp4", ["/"]), false);
  assert.equal(isPathProtected("/clip.mp4", ["/", ""]), false);

  // Cache DB persistence round-trip
  const db = createMemoryCacheDb();
  const saved = await db.setProtectedFolders(["/", "/Favorites/", "/Archive/Keep", "/favorites"]);
  assert.deepEqual(saved, ["/Favorites", "/Archive/Keep"]);
  assert.deepEqual(await db.getProtectedFolders(), ["/Favorites", "/Archive/Keep"]);
});

test("Protected Folders hard guardrail enforced across Keep-1, Select by Folder, Invert Selection, and Folder Overlap", () => {
  const protectedFolders = ["/Fav"];
  const groups = [
    {
      key: "exact:g1",
      tier: "exact",
      items: [
        // Larger unprotected copy vs smaller protected copy -> Keep-1 MUST keep protected copy!
        { id: "big_unprot", path: "/Favorites/clip.mp4", name: "clip.mp4", size: 9000, hash: "h1", created_time: "2024-01-01T00:00:00Z" },
        { id: "small_prot", path: "/Fav/clip.mp4", name: "clip.mp4", size: 5000, hash: "h1", created_time: "2026-01-01T00:00:00Z" },
      ],
    },
    {
      key: "exact:g2",
      tier: "exact",
      items: [
        // Both copies protected -> Keep-1 must select NEITHER
        { id: "p_a", path: "/Fav/a/vid.mp4", name: "vid.mp4", size: 2000, hash: "h2" },
        { id: "p_b", path: "/Fav/b/vid.mp4", name: "vid.mp4", size: 2000, hash: "h2" },
      ],
    },
  ];

  // chooseKeeperItem ranks protected item ahead even under "largest" or "oldest"
  assert.equal(chooseKeeperItem(groups[0].items, "largest", "", protectedFolders).id, "small_prot");
  assert.equal(chooseKeeperItem(groups[0].items, "oldest", "", protectedFolders).id, "small_prot");

  // 1. Keep-1 selects only /Favorites/clip.mp4 (not protected!) and never any /Fav/* file
  const selSet = new Set();
  const kRes = applyKeepOneSelection(groups, selSet, {
    rule: "largest",
    tiers: ["exact"],
    protectedFolders,
  });
  assert.equal(kRes.groupsAffected, 1);
  assert.equal(kRes.itemsSelected, 1);
  assert.deepEqual(Array.from(selSet), ["big_unprot"]);

  // 2. Select by Folder matching "fav" selects /Favorites/clip.mp4 but NEVER /Fav/*
  selSet.clear();
  const fRes = selectFilesByFolder(groups, selSet, "fav", { protectedFolders });
  assert.equal(fRes.matched, 1);
  assert.equal(fRes.skippedProtected, 3);
  assert.deepEqual(Array.from(selSet), ["big_unprot"]);

  // 3. Invert Selection deselects big_unprot and NEVER selects any /Fav/* file
  const iRes = invertGroupSelection(groups, selSet, { protectedFolders });
  assert.equal(iRes.totalSelected, 0);
  assert.equal(iRes.skippedProtected, 3);

  // 4. Folder Overlap selection respects both Protected Folders and All-Copies Lock
  const folderFiles = [
    { id: "fa1", parent_id: "pa", path: "/FolderA/v1.mp4", name: "v1.mp4", size: 1000, hash: "fh1" },
    { id: "fa2", parent_id: "pa", path: "/FolderA/v2.mp4", name: "v2.mp4", size: 1000, hash: "fh2" },
    { id: "fb1", parent_id: "pb", path: "/FolderB/v1.mp4", name: "v1.mp4", size: 1000, hash: "fh1" },
    { id: "fb2", parent_id: "pb", path: "/FolderB/v2.mp4", name: "v2.mp4", size: 1000, hash: "fh2" },
  ];
  const det = detectDuplicateGroups(folderFiles, { preset: "balanced" });
  assert.equal(det.folderGroups.length, 1);

  const mgr = createSelectionManager();
  // Pre-select fa1 in FolderA -> selecting shared copies in FolderB must skip fb1 due to All-Copies Lock!
  mgr.setSelected("fa1", true);
  const ovRes = selectFolderOverlapCopies(det.folderGroups[0], mgr.selectedIds, {
    target: "B",
    protectedFolders: [],
    allGroups: det.groups,
  });
  assert.equal(ovRes.selected, 1);
  assert.equal(ovRes.skippedLock, 1);
  assert.equal(mgr.isSelected("fb1"), false);
  assert.equal(mgr.isSelected("fb2"), true);
  assert.equal(mgr.checkLock(det.groups).ok, true);

  // When FolderB is protected -> 0 copies selected
  const mgr2 = createSelectionManager();
  const ovProt = mgr2.selectFolderOverlap(det.folderGroups[0], {
    target: "B",
    protectedFolders: ["/FolderB"],
    allGroups: det.groups,
  });
  assert.equal(ovProt.selected, 0);
  assert.equal(ovProt.skippedProtected, 2);
});

test("computeDeduplicatedRecoverableBytes never double-counts files appearing in multiple tiers", () => {
  const files = [
    // Exact pair (f1 & f2: 1000 bytes each) -> f2 recoverable (1000)
    { id: "f1", parent_id: "p1", path: "/A/concert_1080p.mp4", name: "Sunset Concert 1080p.mp4", size: 1000, hash: "h_exact", duration: 300, dhash: "123456789abcdef0" },
    { id: "f2", parent_id: "p2", path: "/B/concert_1080p.mp4", name: "Sunset Concert 1080p.mp4", size: 1000, hash: "h_exact", duration: 300, dhash: "123456789abcdef0" },
    // Re-encode f3 (600 bytes) matches f1 across Visual (T2), Duration (T3), AND Name (T4)!
    { id: "f3", parent_id: "p3", path: "/C/concert_720p.mp4", name: "Sunset Concert 720p.mp4", size: 600, hash: "h_reenc", duration: 301, dhash: "123456789abcdef0" },
  ];

  const res = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(res.byTier.exact.length, 1);
  assert.equal(res.byTier.visual.length, 1);
  assert.equal(res.byTier.duration.length, 1);
  assert.equal(res.byTier.name.length, 1);

  // Naive sum would be 1000 + 600 + 600 + 600 = 2800; deduplicated MUST be 1000 + 600 = 1600!
  const naiveSum = res.groups.reduce((acc, g) => acc + g.recoverableBytes, 0);
  assert.equal(naiveSum, 2800);
  assert.equal(res.stats.recoverableBytes, 1600);
  assert.equal(computeDeduplicatedRecoverableBytes(res.groups), 1600);

  // If /C is protected, f3 is kept and f1 (1000) + f2 (1000) are recoverable -> Wait: in exact {f1,f2} f2 is recoverable (1000), in visual/dur/name {f3(prot), f1} f1 is recoverable (1000)
  // If /B and /C are both protected: only f1 is unprotected (1000)
  const protBytes = computeDeduplicatedRecoverableBytes(res.groups, {
    protectedFolders: ["/B", "/C"],
  });
  assert.equal(protBytes, 1000);
});

test("sliceGroupWindow paginates 10,000+ groups cleanly with default pageSize 40 and boundary clamping", () => {
  assert.equal(DEFAULT_GROUP_PAGE_SIZE, 40);

  const manyGroups = Array.from({ length: 10050 }, (_, idx) => ({
    key: `g:${idx}`,
    tier: "exact",
    items: [],
  }));

  const t0 = Date.now();
  const p1 = sliceGroupWindow(manyGroups, { page: 1 });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 100, `Expected sliceGroupWindow < 100ms, took ${elapsed}ms`);
  assert.equal(p1.page, 1);
  assert.equal(p1.pageSize, 40);
  assert.equal(p1.totalItems, 10050);
  assert.equal(p1.totalPages, 252);
  assert.equal(p1.items.length, 40);
  assert.equal(p1.startIndex, 0);
  assert.equal(p1.endIndex, 40);
  assert.equal(p1.hasPrev, false);
  assert.equal(p1.hasNext, true);
  assert.equal(p1.items[0].key, "g:0");
  assert.equal(p1.items[39].key, "g:39");

  // Last page (252) has 10 remaining items (10050 - 251*40 = 10)
  const pLast = sliceGroupWindow(manyGroups, { page: 9999 });
  assert.equal(pLast.page, 252);
  assert.equal(pLast.items.length, 10);
  assert.equal(pLast.startIndex, 10040);
  assert.equal(pLast.endIndex, 10050);
  assert.equal(pLast.hasPrev, true);
  assert.equal(pLast.hasNext, false);

  // Page <= 0 clamps to page 1
  assert.equal(sliceGroupWindow(manyGroups, { page: -5 }).page, 1);

  // Empty array
  const emptyWin = sliceGroupWindow([], { page: 3 });
  assert.equal(emptyWin.page, 1);
  assert.equal(emptyWin.totalPages, 1);
  assert.equal(emptyWin.items.length, 0);
  assert.equal(emptyWin.hasPrev, false);
  assert.equal(emptyWin.hasNext, false);
});

test("final v2.4.0 bundle passes static security audit (version, GET-only anonymous GM_xmlhttpRequest, zero innerHTML, zero batchDelete, PikPak-only URLs)", () => {
  const distPath = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");
  assert.ok(fs.existsSync(distPath), "dist/pikpak-dedupe-helper.user.js must exist");
  const distSrc = fs.readFileSync(distPath, "utf8");

  assert.match(distSrc, /^\/\/ @version\s+2\.4\.0$/m);
  assert.match(distSrc, /^\/\/ @grant\s+GM_xmlhttpRequest$/m);
  assert.match(distSrc, /^\/\/ @connect\s+\*$/m);
  assert.doesNotMatch(distSrc, /innerHTML/);
  assert.doesNotMatch(distSrc, /batchDelete/);

  // Verify Milestone 4 modules & responsive media query are bundled
  assert.match(distSrc, /\/\/ === MODULE: src\/dedupe-folders\.js ===/);
  assert.match(distSrc, /@media\s*\(max-width:\s*720px\)/);

  // Inspect fetchThumbnailBlobViaGM block: strictly GET + blob + anonymous: true + zero auth headers
  const gmFnMatch = /function fetchThumbnailBlobViaGM\([\s\S]*?(?=\n  function createOffscreenCanvas9x8)/m.exec(
    distSrc
  );
  assert.ok(gmFnMatch, "Expected fetchThumbnailBlobViaGM in bundle");
  const gmBlock = gmFnMatch[0];
  assert.match(gmBlock, /method:\s*"GET"/);
  assert.match(gmBlock, /responseType:\s*"blob"/);
  assert.match(gmBlock, /anonymous:\s*true/);
  assert.doesNotMatch(gmBlock, /Authorization|x-captcha-token|x-device-id|x-client-id|headers\s*:/);

  // Zero hardcoded external URLs outside PikPak domains
  const urls = distSrc.match(/https?:\/\/[^\s"'`)]+/g) || [];
  assert.ok(urls.length > 0);
  for (const u of urls) {
    assert.match(
      u,
      /^https:\/\/(?:api-drive\.)?(?:mypikpak\.com|mypikpak\.net|pikpak\.me)(?:\/|$)/,
      `Unexpected external URL in bundle: ${u}`
    );
  }
});

test("Not a Duplicate: computeGroupDismissKey is deterministic, filters file & folder groups from detection/stats, persists in cache + JSON export/import, and cleans selection", async () => {
  const files = [
    { id: "a1", parent_id: "pa", path: "/FolderA/alpha_sunrise.mp4", name: "alpha_sunrise.mp4", size: 2000, hash: "h1", duration: 120 },
    { id: "a2", parent_id: "pa", path: "/FolderA/beta_ocean.mp4", name: "beta_ocean.mp4", size: 3000, hash: "h2", duration: 240 },
    { id: "b1", parent_id: "pb", path: "/FolderB/alpha_sunrise.mp4", name: "alpha_sunrise.mp4", size: 2000, hash: "h1", duration: 120 },
    { id: "b2", parent_id: "pb", path: "/FolderB/beta_ocean.mp4", name: "beta_ocean.mp4", size: 3000, hash: "h2", duration: 240 },
  ];

  // Determinism independent of item/folder ordering
  const kFile1 = computeGroupDismissKey({ tier: "exact", items: [{ id: "b1" }, { id: "a1" }] });
  const kFile2 = computeGroupDismissKey({ tier: "exact", items: [{ id: "a1" }, { id: "b1" }] });
  assert.equal(kFile1, "exact::a1,b1");
  assert.equal(kFile1, kFile2);

  const kFolder1 = computeGroupDismissKey({
    tier: "folders",
    folderA: { key: "pb::/FolderB" },
    folderB: { key: "pa::/FolderA" },
  });
  const kFolder2 = computeGroupDismissKey({
    tier: "folders",
    folderA: { key: "pa::/FolderA" },
    folderB: { key: "pb::/FolderB" },
  });
  assert.equal(kFolder1, "folders::pa::/FolderA::pb::/FolderB");
  assert.equal(kFolder1, kFolder2);

  // Baseline detection: 2 exact groups (5000 recoverable) + 1 folder group
  const base = detectDuplicateGroups(files, { preset: "balanced" });
  assert.equal(base.stats.exactGroups, 2);
  assert.equal(base.stats.totalGroups, 2);
  assert.equal(base.stats.folderGroups, 1);
  assert.equal(base.stats.recoverableBytes, 5000);

  const exactGroup1 = base.byTier.exact.find((g) => g.items.some((i) => i.id === "a1"));
  const folderGroup1 = base.folderGroups[0];
  assert.ok(exactGroup1 && folderGroup1);

  // Selection cleanup when dismissing a selected file group
  const mgr = createSelectionManager();
  mgr.setSelected("b1", true);
  mgr.setSelected("b2", true);
  for (const id of getGroupMemberIds(exactGroup1)) {
    mgr.setSelected(id, false);
  }
  assert.equal(mgr.isSelected("b1"), false);
  assert.equal(mgr.isSelected("b2"), true);

  // Persist dismissed entries in cache DB (with dedupe & sanitization)
  const db = createMemoryCacheDb();
  await db.upsertFiles(files);
  const dismissedSaved = await db.setDismissedGroups([
    {
      key: computeGroupDismissKey(exactGroup1),
      tier: exactGroup1.tier,
      label: exactGroup1.label,
      dismissedAt: "2026-12-26T00:00:00Z",
    },
    {
      key: computeGroupDismissKey(exactGroup1),
      tier: exactGroup1.tier,
      label: "duplicate entry ignored",
      dismissedAt: "2026-12-26T00:01:00Z",
    },
    {
      key: computeGroupDismissKey(folderGroup1),
      tier: folderGroup1.tier,
      label: folderGroup1.label,
      dismissedAt: "2026-12-26T00:02:00Z",
    },
    { key: "   ", tier: "exact", label: "invalid empty key" },
  ]);
  assert.equal(dismissedSaved.length, 2);
  assert.deepEqual(await db.getDismissedGroups(), dismissedSaved);

  // Detection with dismissedGroups filters both file & folder groups + updates recoverableBytes & tier counts
  const filtered = detectDuplicateGroups(files, {
    preset: "loose",
    dismissedGroups: dismissedSaved,
  });
  assert.equal(filtered.stats.exactGroups, 1);
  assert.equal(filtered.stats.totalGroups, 1);
  assert.equal(filtered.stats.folderGroups, 0);
  assert.equal(filtered.folderGroups.length, 0);
  assert.equal(filtered.stats.recoverableBytes, 3000);

  // JSON export/import round-trip preserves dismissedGroups in meta
  const exported = buildCacheExport({
    files: await db.getAllFiles(),
    meta: await db.getAllMeta(),
  });
  const imported = validateAndParseCacheImport(JSON.stringify(exported));
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.data.meta.dismissedGroups, dismissedSaved);

  // Restoring removes dismissal and brings groups + recoverableBytes back
  await db.setDismissedGroups([]);
  const restored = detectDuplicateGroups(files, {
    preset: "balanced",
    dismissedGroups: await db.getDismissedGroups(),
  });
  assert.equal(restored.stats.exactGroups, 2);
  assert.equal(restored.stats.folderGroups, 1);
  assert.equal(restored.stats.recoverableBytes, 5000);
});

test("headless mock-DOM boot test mounts dist/pikpak-dedupe-helper.user.js cleanly with zero ReferenceErrors and supports Not a Duplicate + Restore", async () => {
  const distPath = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");
  const distSrc = fs.readFileSync(distPath, "utf8");

  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    syncFromString(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === true) {
        this._set.add(name);
        return true;
      }
      if (force === false) {
        this._set.delete(name);
        return false;
      }
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class MockNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.parentNode = null;
      this.children = [];
      this.isConnected = false;
      this.textContent = "";
    }
    get firstChild() {
      return this.children.length > 0 ? this.children[0] : null;
    }
    _setConnected(val) {
      this.isConnected = val;
      for (const child of this.children) {
        child._setConnected(val);
      }
      if (this.shadowRoot) {
        this.shadowRoot._setConnected(val);
      }
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        const moved = child.children.slice();
        child.children.length = 0;
        for (const c of moved) {
          this.appendChild(c);
        }
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      if (this.isConnected) {
        child._setConnected(true);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
        child._setConnected(false);
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1, String(tagName || "").toUpperCase());
      this.id = "";
      this._className = "";
      this.classList = new MockClassList(this);
      this.style = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.disabled = false;
      this.checked = false;
      this.value = "";
      this.files = [];
      this.shadowRoot = null;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList.syncFromString(this._className);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") this.id = String(v);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    addEventListener(type, fn) {
      const key = String(type).toLowerCase();
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(fn);
    }
    click() {
      for (const fn of this.listeners.get("click") || []) {
        fn({ target: this, currentTarget: this });
      }
    }
    pause() {}
    load() {}
    attachShadow() {
      const sr = new MockNode(11, "#shadow-root");
      sr.nodeType = 1;
      sr.host = this;
      sr.isConnected = this.isConnected;
      this.shadowRoot = sr;
      return sr;
    }
  }

  function findAll(root, predicate, out = []) {
    if (!root) return out;
    if (predicate(root)) out.push(root);
    for (const child of root.children || []) {
      findAll(child, predicate, out);
    }
    if (root.shadowRoot) {
      findAll(root.shadowRoot, predicate, out);
    }
    return out;
  }

  // Minimal working async IndexedDB stub seeded with 2 exact duplicate files
  const idbStores = {
    files: new Map([
      [
        "boot1",
        {
          id: "boot1",
          parent_id: "p1",
          path: "/BootA/movie.mp4",
          name: "movie.mp4",
          size: 4096,
          hash: "boot_hash_1",
          mime_type: "video/mp4",
          file_extension: "mp4",
          created_time: "2026-01-01T00:00:00Z",
          modified_time: "2026-01-01T00:00:00Z",
          duration: 120,
          width: 1920,
          height: 1080,
          thumbnail_link: "",
          dhash: null,
        },
      ],
      [
        "boot2",
        {
          id: "boot2",
          parent_id: "p2",
          path: "/BootB/movie.mp4",
          name: "movie.mp4",
          size: 4096,
          hash: "boot_hash_1",
          mime_type: "video/mp4",
          file_extension: "mp4",
          created_time: "2026-01-02T00:00:00Z",
          modified_time: "2026-01-02T00:00:00Z",
          duration: 120,
          width: 1920,
          height: 1080,
          thumbnail_link: "",
          dhash: null,
        },
      ],
    ]),
    meta: new Map(),
    receipts: new Map(),
  };

  function makeIdbReq(resultFn) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = resultFn();
        if (typeof req.onsuccess === "function") req.onsuccess();
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === "function") req.onerror();
      }
    });
    return req;
  }

  const mockIndexedDB = {
    open() {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onblocked: null,
        onsuccess: null,
        onerror: null,
      };
      const db = {
        objectStoreNames: {
          contains: (name) => Object.prototype.hasOwnProperty.call(idbStores, name),
        },
        createObjectStore(name) {
          if (!idbStores[name]) idbStores[name] = new Map();
          return { createIndex() {} };
        },
        close() {},
        transaction(_names) {
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(storeName) {
              const map = idbStores[storeName] || (idbStores[storeName] = new Map());
              const keyField =
                storeName === "meta" ? "key" : storeName === "receipts" ? "receiptId" : "id";
              return {
                getAll: () => makeIdbReq(() => Array.from(map.values())),
                get: (k) => makeIdbReq(() => map.get(k)),
                count: () => makeIdbReq(() => map.size),
                put: (val) => makeIdbReq(() => map.set(val[keyField], val)),
                delete: (k) => makeIdbReq(() => map.delete(k)),
                clear: () => makeIdbReq(() => map.clear()),
              };
            },
          };
          setTimeout(() => {
            if (typeof tx.oncomplete === "function") tx.oncomplete();
          }, 0);
          return tx;
        },
      };
      queueMicrotask(() => {
        req.result = db;
        if (typeof req.onupgradeneeded === "function") req.onupgradeneeded();
        if (typeof req.onsuccess === "function") req.onsuccess();
      });
      return req;
    },
  };

  const mockBody = new MockElement("body");
  mockBody.isConnected = true;

  const mockDocument = {
    body: mockBody,
    createElement: (tag) => new MockElement(tag),
    createTextNode: (text) => {
      const n = new MockNode(3, "#text");
      n.textContent = String(text ?? "");
      return n;
    },
    createDocumentFragment: () => new MockNode(11, "#document-fragment"),
    getElementById(id) {
      const matches = findAll(mockBody, (n) => n.id === id);
      return matches[0] || null;
    },
  };

  const mockWindow = {
    location: {
      hostname: "mypikpak.com",
      origin: "https://mypikpak.com",
      pathname: "/drive/all",
      href: "https://mypikpak.com/drive/all",
    },
    localStorage: { length: 0, key: () => null, getItem: () => null },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    indexedDB: mockIndexedDB,
    localStorage: mockWindow.localStorage,
    sessionStorage: mockWindow.sessionStorage,
    URL,
    Blob,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    Set,
    Map,
    Uint8Array,
    Int32Array,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    JSON,
    Error,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  };

  // Must boot with zero synchronous ReferenceErrors
  assert.doesNotThrow(() => {
    vm.runInNewContext(distSrc, sandbox, { filename: "dist/pikpak-dedupe-helper.user.js" });
  });

  const host = mockDocument.getElementById("ppd-v2-host");
  assert.ok(host, "Expected #ppd-v2-host to mount into document.body");
  assert.ok(host.shadowRoot, "Expected #ppd-v2-host to attach a ShadowRoot");

  // Wait for async recomputeFromCache(ui) to settle
  await new Promise((r) => setTimeout(r, 30));

  const statusNodes = findAll(host.shadowRoot, (n) => n.className === "ppd-status-line");
  for (const sn of statusNodes) {
    assert.doesNotMatch(
      sn.textContent,
      /Cache read warning|ReferenceError|TypeError/,
      `Unexpected runtime UI error in status line: ${sn.textContent}`
    );
  }

  const launcher = findAll(host.shadowRoot, (n) => n.id === "ppd-v2-launcher")[0];
  assert.ok(launcher, "Expected floating #ppd-v2-launcher inside ShadowRoot");

  // Verify "Not a Duplicate" button rendered on the exact duplicate group card, and clicking it persists + hides the card
  const dismissButtons = findAll(
    host.shadowRoot,
    (n) => n.tagName === "BUTTON" && n.textContent === "Not a Duplicate"
  );
  assert.equal(dismissButtons.length, 1, "Expected 1 'Not a Duplicate' button for the seeded duplicate group");

  dismissButtons[0].click();
  await new Promise((r) => setTimeout(r, 30));

  const dismissedToggle = findAll(
    host.shadowRoot,
    (n) => n.tagName === "BUTTON" && n.textContent.startsWith("Dismissed (")
  )[0];
  assert.ok(dismissedToggle, "Expected Dismissed (N) toggle button");
  assert.equal(dismissedToggle.textContent, "Dismissed (1)");

  const remainingDismissButtons = findAll(
    host.shadowRoot,
    (n) => n.tagName === "BUTTON" && n.textContent === "Not a Duplicate"
  );
  assert.equal(remainingDismissButtons.length, 0, "Dismissed group card should disappear immediately");

  // Click Restore All and confirm group reappears
  const restoreAllBtn = findAll(
    host.shadowRoot,
    (n) => n.tagName === "BUTTON" && n.textContent === "Restore All"
  )[0];
  assert.ok(restoreAllBtn, "Expected Restore All button");
  assert.equal(restoreAllBtn.disabled, false);

  restoreAllBtn.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(dismissedToggle.textContent, "Dismissed (0)");
  const restoredDismissButtons = findAll(
    host.shadowRoot,
    (n) => n.tagName === "BUTTON" && n.textContent === "Not a Duplicate"
  );
  assert.equal(restoredDismissButtons.length, 1, "Restored group card should reappear");
});

test("banded Levenshtein exactness and large-scale (10k+ files + boilerplate folder hash) guardrails", () => {
  // Reference unbanded O(N*M) Levenshtein DP
  function naiveLevenshtein(a, b) {
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i += 1) dp[i][0] = i;
    for (let j = 0; j <= m; j += 1) dp[0][j] = j;
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return dp[n][m];
  }

  const pairs = [
    ["", ""],
    ["", "abc"],
    ["abc", ""],
    ["kitten", "sitting"],
    ["flaw", "lawn"],
    ["sunset concert live", "sunset concrt live"],
    ["prefix_middle_a_suffix", "prefix_middle_b_suffix"],
    ["abcdefghij", "abcdefghij"],
    ["abcdefghij", "klmnopqrst"],
    ["short", "a much longer string with spaces"],
    ["东京电影2025", "东京电影2026"],
    ["aaabbbccc", "aaaxxxccc"],
  ];

  for (const [a, b] of pairs) {
    const expected = naiveLevenshtein(a, b);
    assert.equal(computeLevenshteinDistance(a, b), expected, `Infinity bound mismatch for (${a}, ${b})`);
    for (let maxAllowed = 0; maxAllowed <= 8; maxAllowed += 1) {
      const actual = computeLevenshteinDistance(a, b, maxAllowed);
      if (expected <= maxAllowed) {
        assert.equal(
          actual,
          expected,
          `Exact mismatch for (${a}, ${b}) with maxAllowed=${maxAllowed}`
        );
      } else {
        assert.ok(
          actual > maxAllowed,
          `Expected > ${maxAllowed} for (${a}, ${b}), got ${actual}`
        );
      }
    }
  }

  // Large-scale guardrail: 10,000+ files with noisy shared tokens + 300 folders sharing a boilerplate hash
  const largeFiles = [];
  let seq = 0;

  // 300 folders each sharing a boilerplate promo hash + 1 unique file (should NOT cause O(F^2) blowup)
  for (let f = 0; f < 300; f += 1) {
    const pid = `pf_${f}`;
    const dir = `/Series_${f}`;
    largeFiles.push({
      id: `id_${seq++}`,
      parent_id: pid,
      path: `${dir}/promo_intro.mp4`,
      name: "promo_intro.mp4",
      size: 50000,
      hash: "h_boilerplate_promo",
      duration: 15,
    });
    largeFiles.push({
      id: `id_${seq++}`,
      parent_id: pid,
      path: `${dir}/unique_clip_${f}.mp4`,
      name: `video_archive_unique_${f}.mp4`,
      size: 1000000 + f * 100,
      hash: `h_unique_folder_${f}`,
      duration: 600 + f * 5,
    });
  }

  // Add 1 genuine duplicate folder pair (/RealDupA <-> /RealDupB) that must still be detected
  for (let k = 0; k < 3; k += 1) {
    largeFiles.push({
      id: `id_${seq++}`,
      parent_id: "p_real_a",
      path: `/RealDupA/movie_${k}.mp4`,
      name: `real_dup_movie_${k}.mp4`,
      size: 5000000 + k * 1000,
      hash: `h_real_dup_${k}`,
      duration: 3600 + k * 60,
    });
    largeFiles.push({
      id: `id_${seq++}`,
      parent_id: "p_real_b",
      path: `/RealDupB/movie_${k}.mp4`,
      name: `real_dup_movie_${k}.mp4`,
      size: 5000000 + k * 1000,
      hash: `h_real_dup_${k}`,
      duration: 3600 + k * 60,
    });
  }

  // Fill to 10,500 files with noisy shared tokens ("video", "archive", "collection")
  while (largeFiles.length < 10500) {
    const idx = largeFiles.length;
    largeFiles.push({
      id: `id_${seq++}`,
      parent_id: `p_misc_${idx % 50}`,
      path: `/Misc_${idx % 50}/video_archive_collection_item_${idx}.mp4`,
      name: `video_archive_collection_item_${idx}.mp4`,
      size: 2000000 + (idx % 997) * 1024,
      hash: `h_misc_${idx}`,
      duration: 120 + (idx % 3000) * 10,
    });
  }

  // Add a Tier 4 typo pair that must still be detected cleanly
  largeFiles.push({
    id: "typo_1",
    parent_id: "p_typo_1",
    path: "/TypoA/interstellar_documentary_cut.mp4",
    name: "interstellar_documentary_cut.mp4",
    size: 8000000,
    hash: "h_typo_1",
    duration: 4200,
  });
  largeFiles.push({
    id: "typo_2",
    parent_id: "p_typo_2",
    path: "/TypoB/interstellar_documntary_cut.mp4",
    name: "interstellar_documntary_cut.mp4",
    size: 7500000,
    hash: "h_typo_2",
    duration: 4210,
  });

  const t0 = Date.now();
  const res = detectDuplicateGroups(largeFiles, { preset: "balanced" });
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 3000, `Expected 10.5k-file detection < 3000ms, took ${elapsedMs}ms`);
  assert.equal(
    res.folderGroups.some(
      (fg) => fg.folderA.path === "/RealDupA" && fg.folderB.path === "/RealDupB"
    ),
    true,
    "Expected genuine duplicate folder pair to be detected despite boilerplate hash cap"
  );
  assert.equal(
    res.byTier.name.some(
      (g) => g.items.some((i) => i.id === "typo_1") && g.items.some((i) => i.id === "typo_2")
    ),
    true,
    "Expected Tier 4 typo pair to be detected"
  );
});

test("selectFolderOverlapCopies scale regression: 2,500 shared files across 5,000+ groups completes < 200ms and enforces Protected + All-Copies Lock", () => {
  const SHARED_COUNT = 2500;
  const UNRELATED_GROUPS = 2500;
  const sharedFilesA = [];
  const sharedFilesB = [];
  const allGroups = [];

  for (let i = 0; i < SHARED_COUNT; i += 1) {
    const hash = `h_shared_${i}`;
    const fa = {
      id: `a_${i}`,
      parent_id: "pa",
      path: `/FolderA/video_${i}.mp4`,
      name: `video_${i}.mp4`,
      size: 100000 + i,
      hash,
    };
    const isProtSub = i < 50;
    const fb = {
      id: `b_${i}`,
      parent_id: "pb",
      path: isProtSub ? `/FolderB/KeepSub/video_${i}.mp4` : `/FolderB/video_${i}.mp4`,
      name: `video_${i}.mp4`,
      size: 100000 + i,
      hash,
    };
    sharedFilesA.push(fa);
    sharedFilesB.push(fb);
    allGroups.push({
      key: `exact:${hash}`,
      tier: "exact",
      items: [fa, fb],
    });
  }

  // Add a large 500-item multi-tier group touching Folder B to catch any O(K^2) regression in Guard 2
  const megaGroupItems = [];
  for (let i = 0; i < 500; i += 1) {
    megaGroupItems.push(sharedFilesB[i]);
  }
  megaGroupItems.push({
    id: "mega_anchor",
    parent_id: "p_mega",
    path: "/Anchor/mega.mp4",
    name: "mega.mp4",
    size: 500000,
    hash: "h_mega_anchor",
  });
  allGroups.push({
    key: "name:mega_500",
    tier: "name",
    items: megaGroupItems,
  });

  // Add 2,500 unrelated groups that do not touch Folder B (must not be indexed)
  for (let j = 0; j < UNRELATED_GROUPS; j += 1) {
    allGroups.push({
      key: `exact:unrel_${j}`,
      tier: "exact",
      items: [
        { id: `u1_${j}`, path: `/Other1/f_${j}.mp4`, name: `f_${j}.mp4`, size: 1000, hash: `hu_${j}` },
        { id: `u2_${j}`, path: `/Other2/f_${j}.mp4`, name: `f_${j}.mp4`, size: 1000, hash: `hu_${j}` },
      ],
    });
  }

  const folderGroup = {
    key: "folders:pa::pb",
    tier: "folders",
    folderA: { path: "/FolderA" },
    folderB: { path: "/FolderB" },
    sharedFilesA,
    sharedFilesB,
  };

  // Pre-select 10 counterparts in Folder A (indices 50..59) + the mega_anchor so Guard 1 & Guard 2 both activate
  const mgr = createSelectionManager();
  for (let i = 50; i < 60; i += 1) {
    mgr.setSelected(`a_${i}`, true);
  }
  mgr.setSelected("mega_anchor", true);

  const t0 = Date.now();
  const res = mgr.selectFolderOverlap(folderGroup, {
    target: "B",
    protectedFolders: ["/FolderB/KeepSub"],
    allGroups,
  });
  const elapsedMs = Date.now() - t0;

  assert.ok(
    elapsedMs < 200,
    `Expected selectFolderOverlapCopies on ${SHARED_COUNT} shared files / ${allGroups.length} groups < 200ms, took ${elapsedMs}ms`
  );
  // 50 protected (0..49) + 10 locked by pre-selected Folder A counterparts (50..59) = 60 skipped -> 2440 selected
  // Note: megaGroupItems has b_0..b_49 (protected, unselected) so mega_500 still has 50 unselected items.
  assert.equal(res.skippedProtected, 50);
  assert.equal(res.skippedLock, 10);
  assert.equal(res.selected, SHARED_COUNT - 60);
  assert.equal(mgr.checkLock(allGroups).ok, true);

  // Also test with empty protectedFolders and mega_anchor pre-selected -> mega_500 MUST leave 1 copy unselected!
  const mgr2 = createSelectionManager();
  mgr2.setSelected("mega_anchor", true);
  const t1 = Date.now();
  const res2 = mgr2.selectFolderOverlap(folderGroup, {
    target: "B",
    protectedFolders: [],
    allGroups,
  });
  const elapsedMs2 = Date.now() - t1;

  assert.ok(
    elapsedMs2 < 200,
    `Expected unprotected selectFolderOverlapCopies < 200ms, took ${elapsedMs2}ms`
  );
  assert.equal(res2.skippedProtected, 0);
  assert.equal(res2.skippedLock, 1, "Expected Guard 2 to block the final unselected item in mega_500");
  assert.equal(res2.selected, SHARED_COUNT - 1);
  assert.equal(mgr2.checkLock(allGroups).ok, true);
});

test("Auto-Select T1 (This Page) selects only Exact (T1) duplicates on the active page, clears off-page selection, ignores non-Exact tiers, and honors Protected Folders", () => {
  const groups = [];
  // Page 1 (indices 0..39): 38 exact groups + 2 non-exact groups (name, duration)
  for (let i = 0; i < 38; i += 1) {
    groups.push({
      key: `exact:p1_${i}`,
      tier: "exact",
      items: [
        { id: `p1_${i}_a`, path: `/A/p1_${i}.mp4`, name: `p1_${i}.mp4`, size: 2000, hash: `hp1_${i}` },
        { id: `p1_${i}_b`, path: `/B/p1_${i}.mp4`, name: `p1_${i}.mp4`, size: 2000, hash: `hp1_${i}` },
      ],
    });
  }
  groups.push({
    key: "name:p1_non_exact",
    tier: "name",
    items: [
      { id: "p1_name_a", path: "/A/clip_1080p.mp4", name: "clip_1080p.mp4", size: 4000, hash: "hna" },
      { id: "p1_name_b", path: "/B/clip_720p.mp4", name: "clip_720p.mp4", size: 2000, hash: "hnb" },
    ],
  });
  groups.push({
    key: "duration:p1_non_exact",
    tier: "duration",
    items: [
      { id: "p1_dur_a", path: "/A/dur_a.mp4", name: "dur_a.mp4", size: 4000, hash: "hda" },
      { id: "p1_dur_b", path: "/B/dur_b.mp4", name: "dur_b.mp4", size: 3000, hash: "hdb" },
    ],
  });

  // Page 2 (indices 40..79): 37 normal exact + 1 protected-both exact + 1 protected-keeper exact + 1 visual tier
  for (let i = 0; i < 37; i += 1) {
    groups.push({
      key: `exact:p2_${i}`,
      tier: "exact",
      items: [
        { id: `p2_${i}_a`, path: `/A/p2_${i}.mp4`, name: `p2_${i}.mp4`, size: 5000, hash: `hp2_${i}` },
        { id: `p2_${i}_b`, path: `/B/p2_${i}.mp4`, name: `p2_${i}.mp4`, size: 5000, hash: `hp2_${i}` },
      ],
    });
  }
  groups.push({
    key: "exact:p2_both_prot",
    tier: "exact",
    items: [
      { id: "p2_bp_a", path: "/Protected/v1.mp4", name: "v1.mp4", size: 5000, hash: "hbp" },
      { id: "p2_bp_b", path: "/Protected/sub/v1.mp4", name: "v1.mp4", size: 5000, hash: "hbp" },
    ],
  });
  groups.push({
    key: "exact:p2_one_prot",
    tier: "exact",
    items: [
      { id: "p2_op_big", path: "/Unprotected/v2.mp4", name: "v2.mp4", size: 9000, hash: "hop" },
      { id: "p2_op_small_prot", path: "/Protected/v2.mp4", name: "v2.mp4", size: 3000, hash: "hop" },
    ],
  });
  groups.push({
    key: "visual:p2_non_exact",
    tier: "visual",
    items: [
      { id: "p2_vis_a", path: "/A/vis_a.mp4", name: "vis_a.mp4", size: 4000, hash: "hva" },
      { id: "p2_vis_b", path: "/B/vis_b.mp4", name: "vis_b.mp4", size: 3000, hash: "hvb" },
    ],
  });

  // Page 3 (indices 80..84): 5 exact groups
  for (let i = 0; i < 5; i += 1) {
    groups.push({
      key: `exact:p3_${i}`,
      tier: "exact",
      items: [
        { id: `p3_${i}_a`, path: `/A/p3_${i}.mp4`, name: `p3_${i}.mp4`, size: 2000, hash: `hp3_${i}` },
        { id: `p3_${i}_b`, path: `/B/p3_${i}.mp4`, name: `p3_${i}.mp4`, size: 2000, hash: `hp3_${i}` },
      ],
    });
  }

  const mgr = createSelectionManager();
  // Pre-select an off-page item on Page 1 and Page 3 -> must be cleared when running on Page 2
  mgr.setSelected("p1_0_b", true);
  mgr.setSelected("p3_0_b", true);

  const page2Win = sliceGroupWindow(groups, { page: 2, pageSize: DEFAULT_GROUP_PAGE_SIZE });
  assert.equal(page2Win.page, 2);
  assert.equal(page2Win.items.length, 40);

  const res = mgr.applyKeepOne(page2Win.items, {
    rule: "largest",
    tiers: ["exact"],
    protectedFolders: ["/Protected"],
    clearBefore: true,
  });

  // 37 normal exact + 1 unprotected copy from p2_one_prot = 38 selected; both-protected skipped (1), visual ignored, off-page cleared
  assert.equal(res.groupsAffected, 38);
  assert.equal(res.itemsSelected, 38);
  assert.equal(res.skippedProtected, 1);
  assert.equal(mgr.size(), 38);
  assert.equal(mgr.isSelected("p1_0_b"), false, "Page 1 selection must be cleared");
  assert.equal(mgr.isSelected("p3_0_b"), false, "Page 3 selection must be cleared");
  assert.equal(mgr.isSelected("p2_vis_b"), false, "Non-Exact visual group on Page 2 must be untouched");
  assert.equal(mgr.isSelected("p2_bp_a"), false, "Protected copy must never be selected");
  assert.equal(mgr.isSelected("p2_bp_b"), false, "Protected copy must never be selected");
  assert.equal(mgr.isSelected("p2_op_small_prot"), false, "Protected smaller copy must be kept");
  assert.equal(mgr.isSelected("p2_op_big"), true, "Unprotected larger copy must be selected when other copy is protected");
  assert.equal(mgr.checkLock(groups).ok, true);

  // Also verify Page 1 skips name & duration tiers
  const page1Win = sliceGroupWindow(groups, { page: 1, pageSize: DEFAULT_GROUP_PAGE_SIZE });
  const res1 = mgr.applyKeepOne(page1Win.items, {
    rule: "largest",
    tiers: ["exact"],
    protectedFolders: ["/Protected"],
    clearBefore: true,
  });
  assert.equal(res1.groupsAffected, 38);
  assert.equal(res1.itemsSelected, 38);
  assert.equal(mgr.isSelected("p1_name_b"), false);
  assert.equal(mgr.isSelected("p1_dur_b"), false);
  assert.equal(mgr.isSelected("p2_op_big"), false, "Page 2 selection must be cleared when selecting Page 1");
});

test("Trash empty folders after Delete: live-verifies emptiness (files: [] trashed, non-empty/subfolder kept, fail-safe on error), skips root/protected/quarantine, and never runs on Quarantine", async () => {
  const apiBase = "https://api-drive.mypikpak.com";
  const mockStorage = {
    length: 1,
    key: (i) => (i === 0 ? "credentials_test" : null),
    getItem: (k) =>
      k === "credentials_test" ? JSON.stringify({ access_token: "tok_test", token_type: "Bearer" }) : null,
  };
  const noSleep = async () => {};

  // 1. Candidate filtering: skips root "", quarantineFolderId, /_Duplicates_Review, and protected folders
  const candidates = collectEmptyFolderCandidates(
    [
      { id: "f_root", parent_id: "", path: "/root_clip.mp4", name: "root_clip.mp4" },
      { id: "f_qid", parent_id: "quar_folder_id", path: "/CustomQ/a.mp4", name: "a.mp4" },
      { id: "f_qpath", parent_id: "p_qpath", path: "/_Duplicates_Review/b.mp4", name: "b.mp4" },
      { id: "f_qsub", parent_id: "p_qsub", path: "/_Duplicates_Review/sub/c.mp4", name: "c.mp4" },
      { id: "f_prot", parent_id: "p_prot", path: "/Favorites/keep/d.mp4", name: "d.mp4" },
      { id: "f_empty_1", parent_id: "p_empty", path: "/TempA/e1.mp4", name: "e1.mp4" },
      { id: "f_empty_2", parent_id: "p_empty", path: "/TempA/e2.mp4", name: "e2.mp4" },
      { id: "f_nonempty", parent_id: "p_has_file", path: "/TempB/n1.mp4", name: "n1.mp4" },
      { id: "f_subfolder", parent_id: "p_has_sub", path: "/TempC/s1.mp4", name: "s1.mp4" },
    ],
    {
      quarantineFolderId: "quar_folder_id",
      protectedFolders: ["/Favorites"],
    }
  );
  assert.deepEqual(
    candidates.map((c) => c.parentId),
    ["p_empty", "p_has_file", "p_has_sub"]
  );

  // 2. Live API verification + batchTrashFiles only for verified-empty folders
  const fetchCalls = [];
  const trashedPayloads = [];
  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || "GET", body: init.body || null });
    if (url.includes("/drive/v1/files:batchTrash")) {
      const parsed = JSON.parse(init.body);
      trashedPayloads.push(parsed.ids);
      return { status: 200, ok: true, json: async () => ({}) };
    }
    const parsedUrl = new URL(url);
    const parentId = parsedUrl.searchParams.get("parent_id");
    const limit = parsedUrl.searchParams.get("limit");
    const filters = JSON.parse(parsedUrl.searchParams.get("filters") || "{}");

    // Must query limit=1 with trashed:false and WITHOUT phase:PHASE_TYPE_COMPLETE
    assert.equal(limit, "1");
    assert.deepEqual(filters, { trashed: { eq: false } });
    assert.equal(Object.prototype.hasOwnProperty.call(filters, "phase"), false);

    if (parentId === "p_empty") {
      return { status: 200, ok: true, json: async () => ({ files: [] }) };
    }
    if (parentId === "p_has_file") {
      return {
        status: 200,
        ok: true,
        json: async () => ({ files: [{ id: "remaining_file", kind: "drive#file" }] }),
      };
    }
    if (parentId === "p_has_sub") {
      return {
        status: 200,
        ok: true,
        json: async () => ({ files: [{ id: "remaining_sub", kind: "drive#folder" }] }),
      };
    }
    return { status: 500, ok: false, json: async () => ({ error: "server_error" }) };
  };

  const statuses = [];
  const res = await trashVerifiedEmptyFolders({
    apiBase,
    trashedItems: [
      { id: "f_root", parent_id: "", path: "/root_clip.mp4", name: "root_clip.mp4" },
      { id: "f_qid", parent_id: "quar_folder_id", path: "/CustomQ/a.mp4", name: "a.mp4" },
      { id: "f_qpath", parent_id: "p_qpath", path: "/_Duplicates_Review/b.mp4", name: "b.mp4" },
      { id: "f_prot", parent_id: "p_prot", path: "/Favorites/d.mp4", name: "d.mp4" },
      { id: "f_empty", parent_id: "p_empty", path: "/TempA/e1.mp4", name: "e1.mp4" },
      { id: "f_has_file", parent_id: "p_has_file", path: "/TempB/n1.mp4", name: "n1.mp4" },
      { id: "f_has_sub", parent_id: "p_has_sub", path: "/TempC/s1.mp4", name: "s1.mp4" },
    ],
    quarantineFolderId: "quar_folder_id",
    protectedFolders: ["/Favorites"],
    fetchFn: mockFetch,
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: noSleep,
    onStatus: (msg) => statuses.push(msg),
  });

  assert.equal(res.candidateCount, 3);
  assert.deepEqual(res.trashedFolderIds, ["p_empty"]);
  assert.equal(res.keptNonEmptyCount, 2);
  assert.equal(res.cancelled, false);
  assert.deepEqual(trashedPayloads, [["p_empty"]]);
  assert.ok(statuses.some((s) => s.includes("Checking 3 folder(s) for emptiness")));

  // Protected, root, and quarantine folders must NEVER even be queried
  const queriedParents = fetchCalls
    .filter((c) => c.method === "GET")
    .map((c) => new URL(c.url).searchParams.get("parent_id"));
  assert.deepEqual(queriedParents, ["p_empty", "p_has_file", "p_has_sub"]);

  // 3. Fail-safe checks on isFolderLiveEmpty / findEmptyFolderIds (empty id, HTTP != 200, network error)
  assert.equal(
    await isFolderLiveEmpty({
      apiBase,
      folderId: "",
      fetchFn: mockFetch,
      getLocalStorage: () => mockStorage,
      getSessionStorage: () => null,
    }),
    false
  );
  assert.equal(
    await isFolderLiveEmpty({
      apiBase,
      folderId: "p_err",
      fetchFn: mockFetch,
      getLocalStorage: () => mockStorage,
      getSessionStorage: () => null,
      maxRetries: 0,
      sleepFn: noSleep,
    }),
    false
  );
  const non200Res = await findEmptyFolderIds({
    apiBase,
    folderIds: ["p_204"],
    fetchFn: async () => ({ status: 204, ok: true, json: async () => ({ files: [] }) }),
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: noSleep,
  });
  assert.deepEqual(non200Res.emptyIds, []);
  assert.deepEqual(non200Res.nonEmptyIds, ["p_204"]);

  // 4. Quarantine flow (batchMoveFiles + executeQuarantineMove source invariant) NEVER calls batchTrash
  const moveCalls = [];
  await batchMoveFiles({
    apiBase,
    ids: ["f_empty"],
    targetParentId: "quar_folder_id",
    fetchFn: async (url, init = {}) => {
      moveCalls.push({ url, method: init.method });
      return { status: 200, ok: true, json: async () => ({}) };
    },
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: noSleep,
  });
  assert.equal(moveCalls.length, 1);
  assert.match(moveCalls[0].url, /\/drive\/v1\/files:batchMove$/);
  assert.equal(
    moveCalls.some((c) => c.url.includes("batchTrash")),
    false,
    "Quarantine move must never call batchTrash"
  );

  // Verify executeQuarantineMove in src/main.js does not invoke trashVerifiedEmptyFolders or batchTrashFiles
  const mainSrc = fs.readFileSync(path.join(rootDir, "src", "main.js"), "utf8");
  const qFnMatch = /async function executeQuarantineMove\([\s\S]*?(?=\n  async function executeBatchTrash)/m.exec(
    mainSrc
  );
  assert.ok(qFnMatch, "Expected executeQuarantineMove in src/main.js");
  assert.doesNotMatch(
    qFnMatch[0],
    /trashVerifiedEmptyFolders|findEmptyFolderIds|batchTrashFiles/,
    "Quarantine flow must never trash empty folders"
  );
});

test("Exact-backup-aware All-Copies Lock: fuzzy groups backed by unselected exact copies pass, unbacked fuzzy & all exact groups stay strictly blocked, and protected canonical is preferred", () => {
  // 1. Folder A (protected/unselected) + Folder B (100% exact overlap) where B1 & B2 also share a Tier 3/4 fuzzy group
  const files = [
    { id: "a1", parent_id: "pa", path: "/KeepA/clip_alpha.mp4", name: "clip_alpha.mp4", size: 5000, hash: "h1", duration: 120 },
    { id: "a2", parent_id: "pa", path: "/KeepA/clip_alpha_cut.mp4", name: "clip_alpha_cut.mp4", size: 5000, hash: "h2", duration: 120 },
    { id: "b1", parent_id: "pb", path: "/DupB/clip_alpha.mp4", name: "clip_alpha.mp4", size: 5000, hash: "h1", duration: 120 },
    { id: "b2", parent_id: "pb", path: "/DupB/clip_alpha_cut.mp4", name: "clip_alpha_cut.mp4", size: 5000, hash: "h2", duration: 120 },
  ];

  // When /KeepA is protected, detectDuplicateGroups must prefer /KeepA items as canonical reps for Tiers 2-4
  const detProt = detectDuplicateGroups(files, {
    preset: "balanced",
    protectedFolders: ["/KeepA"],
  });
  assert.equal(detProt.byTier.exact.length, 2);
  assert.equal(detProt.byTier.duration.length, 1);
  assert.deepEqual(
    detProt.byTier.duration[0].items.map((i) => i.id).sort(),
    ["a1", "a2"],
    "Expected protected /KeepA items to be chosen as canonical representatives for Tier 3"
  );

  // Even when a fuzzy group contains {b1, b2} directly (e.g., unprotected detection where b1/b2 won canonical or synthetic groups),
  // selecting {b1, b2} while {a1, a2} remain unselected MUST NOT trigger false-positive lock!
  const syntheticGroups = [
    { key: "exact:h1", tier: "exact", items: [files[0], files[2]] },
    { key: "exact:h2", tier: "exact", items: [files[1], files[3]] },
    { key: "duration:b1_b2", tier: "duration", items: [files[2], files[3]] },
    { key: "name:b1_b2", tier: "name", items: [files[2], files[3]] },
  ];
  const folderGroup = {
    key: "folders:pa::pb",
    tier: "folders",
    folderA: { parentId: "pa", path: "/KeepA", fileCount: 2, totalBytes: 10000 },
    folderB: { parentId: "pb", path: "/DupB", fileCount: 2, totalBytes: 10000 },
    sharedFilesA: [files[0], files[1]],
    sharedFilesB: [files[2], files[3]],
  };

  const selB = new Set();
  const resB = selectFolderOverlapCopies(folderGroup, selB, {
    target: "B",
    protectedFolders: ["/KeepA"],
    allGroups: syntheticGroups,
  });
  assert.equal(resB.selected, 2);
  assert.equal(resB.skippedLock, 0);
  assert.equal(resB.skippedProtected, 0);
  assert.deepEqual(Array.from(selB).sort(), ["b1", "b2"]);
  assert.equal(checkAllCopiesLock(syntheticGroups, selB).ok, true);

  // 2. Fuzzy group WITHOUT exact backup MUST remain strictly blocked
  const unbackedFuzzyGroups = [
    { key: "exact:h1", tier: "exact", items: [files[0], files[2]] },
    {
      key: "duration:b1_unbacked",
      tier: "duration",
      items: [
        files[2],
        { id: "c_only", parent_id: "pc", path: "/Solo/c_only.mp4", name: "c_only.mp4", size: 5000, hash: "hc", duration: 120 },
      ],
    },
  ];
  const selUnbacked = new Set(["b1", "c_only"]);
  const lockUnbacked = checkAllCopiesLock(unbackedFuzzyGroups, selUnbacked);
  assert.equal(lockUnbacked.ok, false);
  assert.deepEqual(lockUnbacked.offendingGroupKeys, ["duration:b1_unbacked"]);

  // 3. Tier 1 exact group MUST ALWAYS remain strictly blocked even if another group exists
  const selAllExact = new Set(["a1", "b1"]);
  const lockExact = checkAllCopiesLock(syntheticGroups, selAllExact);
  assert.equal(lockExact.ok, false);
  assert.equal(lockExact.offendingGroupKeys.includes("exact:h1"), true);

  // 4. selectFolderOverlapCopies works for both target: "A" and target: "B"
  const selA = new Set();
  const resA = selectFolderOverlapCopies(folderGroup, selA, {
    target: "A",
    protectedFolders: [],
    allGroups: syntheticGroups,
  });
  assert.equal(resA.selected, 2);
  assert.equal(resA.skippedLock, 0);
  assert.deepEqual(Array.from(selA).sort(), ["a1", "a2"]);
  assert.equal(checkAllCopiesLock(syntheticGroups, selA).ok, true);
});

test("validateTrashFolderTarget rejects protected folders, root '/', empty parentId, and quarantine folder", () => {
  // Rejects empty / missing parentId
  assert.equal(
    validateTrashFolderTarget({ parentId: "", path: "/DupB" }).ok,
    false
  );
  assert.equal(
    validateTrashFolderTarget({ parentId: "   ", path: "/DupB" }).ok,
    false
  );
  assert.equal(validateTrashFolderTarget(null).ok, false);

  // Rejects root "/" and empty path
  assert.equal(
    validateTrashFolderTarget({ parentId: "root_id", path: "/" }).ok,
    false
  );
  assert.equal(
    validateTrashFolderTarget({ parentId: "root_id", path: "" }).ok,
    false
  );

  // Rejects quarantine folder by ID and by path (including subfolder)
  assert.equal(
    validateTrashFolderTarget(
      { parentId: "quar_id_123", path: "/CustomQuarantine" },
      { quarantineFolderId: "quar_id_123" }
    ).ok,
    false
  );
  assert.equal(
    validateTrashFolderTarget(
      { parentId: "p_q1", path: "/_Duplicates_Review" },
      { quarantineFolderId: "" }
    ).ok,
    false
  );
  assert.equal(
    validateTrashFolderTarget(
      { parentId: "p_q2", path: "/_Duplicates_Review/sub" },
      { quarantineFolderId: "" }
    ).ok,
    false
  );

  // Rejects Protected Folders (segment-safe)
  assert.equal(
    validateTrashFolderTarget(
      { parentId: "p_fav", path: "/Fav" },
      { protectedFolders: ["/Fav"] }
    ).ok,
    false
  );
  assert.equal(
    validateTrashFolderTarget(
      { parentId: "p_fav_sub", path: "/Fav/Sub" },
      { protectedFolders: ["/Fav"] }
    ).ok,
    false
  );

  // Allows unprotected sibling /Favorites when only /Fav is protected
  const validRes = validateTrashFolderTarget(
    { parentId: "p_favorites", path: "/Favorites" },
    { protectedFolders: ["/Fav"], quarantineFolderId: "quar_id_123" }
  );
  assert.equal(validRes.ok, true);
  assert.equal(validRes.parentId, "p_favorites");
  assert.equal(validRes.path, "/Favorites");
});

function createMockPikPakDrive(initialFolders = {}) {
  const apiBase = "https://api-drive.mypikpak.com";
  const mockStorage = {
    length: 1,
    key: (i) => (i === 0 ? "credentials_merge" : null),
    getItem: (k) =>
      k === "credentials_merge"
        ? JSON.stringify({ access_token: "tok_merge", token_type: "Bearer" })
        : null,
  };

  // folderId -> Array<item>
  const folders = new Map();
  const trashedFolders = new Set();
  for (const [fid, items] of Object.entries(initialFolders)) {
    folders.set(
      fid,
      items.map((it) => ({ ...it }))
    );
  }
  if (!folders.has("")) folders.set("", []);

  const calls = [];
  let quarantineId = "";
  let failOnMoveChunk = null; // optional (ids, targetParentId) => status or Error
  let dropOnVerifyIds = new Set();
  let dropOnVerifyFolderId = "";

  function findItemById(id) {
    for (const [fid, list] of folders.entries()) {
      const idx = list.findIndex((x) => x.id === id);
      if (idx >= 0) return { folderId: fid, index: idx, item: list[idx] };
    }
    return null;
  }

  const fetchFn = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });

    if (method === "GET" && url.includes("/drive/v1/files?")) {
      const u = new URL(url);
      const pid = u.searchParams.get("parent_id") || "";
      const limit = Number(u.searchParams.get("limit") || "100");
      const filters = JSON.parse(u.searchParams.get("filters") || "{}");
      const pageToken = u.searchParams.get("page_token") || "";
      const offset = pageToken ? Number(pageToken) : 0;

      if (trashedFolders.has(pid)) {
        return { status: 404, ok: false, json: async () => ({ error: "file_not_found" }) };
      }

      const rawList = (folders.get(pid) || []).filter((it) => it.trashed !== true);
      const filtered =
        filters.phase && filters.phase.eq === "PHASE_TYPE_COMPLETE"
          ? rawList.filter(
              (it) =>
                it.kind !== "drive#folder" &&
                !(pid === dropOnVerifyFolderId && dropOnVerifyIds.has(it.id))
            )
          : rawList;

      const pageSize = Math.min(limit, 7); // force multi-page pagination in tests
      const slice = filtered.slice(offset, offset + pageSize);
      const nextToken = offset + pageSize < filtered.length ? String(offset + pageSize) : "";
      return {
        status: 200,
        ok: true,
        json: async () => ({ files: slice, next_page_token: nextToken }),
      };
    }

    if (method === "POST" && url.endsWith("/drive/v1/files")) {
      quarantineId = "q_folder_live";
      if (!folders.has(quarantineId)) folders.set(quarantineId, []);
      folders.get("").push({
        id: quarantineId,
        parent_id: "",
        kind: "drive#folder",
        name: body.name,
        trashed: false,
      });
      return { status: 200, ok: true, json: async () => ({ id: quarantineId, name: body.name }) };
    }

    if (method === "POST" && url.endsWith("/drive/v1/files:batchMove")) {
      const targetPid = body.to && typeof body.to.parent_id === "string" ? body.to.parent_id : "";
      if (trashedFolders.has(targetPid)) {
        return { status: 404, ok: false, json: async () => ({ error: "parent_not_found" }) };
      }
      if (typeof failOnMoveChunk === "function") {
        const failRes = failOnMoveChunk(body.ids, targetPid);
        if (failRes) {
          return { status: failRes.status || 500, ok: false, json: async () => ({ error: "boom" }) };
        }
      }
      if (!folders.has(targetPid)) folders.set(targetPid, []);
      for (const id of body.ids) {
        const found = findItemById(id);
        if (found) {
          found.item.parent_id = targetPid;
          folders.get(found.folderId).splice(found.index, 1);
          folders.get(targetPid).push(found.item);
        }
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    }

    if (method === "POST" && url.endsWith("/drive/v1/files:batchTrash")) {
      for (const id of body.ids) {
        if (folders.has(id)) {
          trashedFolders.add(id);
        } else {
          const found = findItemById(id);
          if (found) {
            folders.get(found.folderId).splice(found.index, 1);
          }
        }
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    }

    return { status: 404, ok: false, json: async () => ({ error: "not_found" }) };
  };

  return {
    apiBase,
    mockStorage,
    folders,
    trashedFolders,
    calls,
    fetchFn,
    setFailOnMoveChunk(fn) {
      failOnMoveChunk = fn;
    },
    setDropOnVerifyIds(ids, folderId = "p_a") {
      dropOnVerifyIds = new Set(ids);
      dropOnVerifyFolderId = folderId;
    },
  };
}

test("v2.2.0 Partial mode & Merge B->A: A=Ep1-20, B=Ep10-30 appears in Partial (not Loose), merging B->A leaves 30 episodes in A (10 moved, 11 quarantined)", async () => {
  assert.deepEqual(FOLDER_PARTIAL_MODE, { minContainment: 0.25, minSharedCount: 3 });

  const filesA = [];
  for (let ep = 1; ep <= 20; ep += 1) {
    filesA.push({
      id: `a_ep${ep}`,
      parent_id: "p_a",
      path: `/ShowA/Ep${String(ep).padStart(2, "0")}.mp4`,
      name: `Ep${String(ep).padStart(2, "0")}.mp4`,
      size: 1000 + ep,
      hash: `h_ep${ep}`,
      kind: "drive#file",
    });
  }
  const filesB = [];
  for (let ep = 10; ep <= 30; ep += 1) {
    filesB.push({
      id: `b_ep${ep}`,
      parent_id: "p_b",
      path: `/ShowB/Ep${String(ep).padStart(2, "0")}.mp4`,
      name: `Ep${String(ep).padStart(2, "0")}.mp4`,
      size: 1000 + ep,
      hash: `h_ep${ep}`,
      kind: "drive#file",
    });
  }
  const allFiles = [...filesA, ...filesB];

  // Containment = 11/20 = 0.55 < 0.60 -> must NOT appear in Loose
  const looseDet = detectDuplicateGroups(allFiles, { preset: "loose" });
  assert.equal(looseDet.folderGroups.length, 0);

  // Must appear in Partial (containment 0.55 >= 0.25 AND 11 >= 3 shared hash+size)
  const partialDet = detectDuplicateGroups(allFiles, {
    preset: "balanced",
    folderSensitivity: "partial",
  });
  assert.equal(partialDet.folderGroups.length, 1);
  assert.equal(partialDet.folderGroups[0].sharedHashCount, 11);

  const folderA = { parentId: "p_a", path: "/ShowA" };
  const folderB = { parentId: "p_b", path: "/ShowB" };

  // Build merge plan B -> A
  const plan = buildFolderMergePlan({
    sourceFolder: folderB,
    targetFolder: folderA,
    files: allFiles,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.toMove.length, 10); // Ep 21..30
  assert.equal(plan.toQuarantine.length, 11); // Ep 10..20
  assert.equal(plan.conflicts.length, 0);

  // Execute live merge B -> A with multi-page pagination & cacheDb
  const drive = createMockPikPakDrive({ p_a: filesA, p_b: filesB });
  const cacheDb = createMemoryCacheDb();
  await cacheDb.upsertFiles(allFiles);

  const res = await executeFolderMergeLive({
    apiBase: drive.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: plan,
    cacheDb,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
    chunkSize: 4,
  });

  assert.equal(res.status, "completed");
  assert.equal(res.movedIds.length, 10);
  assert.equal(res.quarantinedIds.length, 11);
  assert.equal(drive.folders.get("p_a").length, 30);
  assert.equal(drive.folders.get("p_b").length, 0);
  assert.equal(drive.folders.get("q_folder_live").length, 11);

  // Single unified Undo receipt covers ALL 21 files (10 moved + 11 quarantined) back to p_b
  const storedReceipt = await cacheDb.getLatestReceipt();
  assert.ok(storedReceipt);
  assert.equal(storedReceipt.items.length, 21);
  assert.equal(
    storedReceipt.items.every((it) => it.original_parent_id === "p_b"),
    true
  );

  // 1-Click Undo restores all 21 files back to Folder B
  const undoRes = await undoMoveReceipt({
    apiBase: drive.apiBase,
    receipt: storedReceipt,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(undoRes.restoredIds.length, 21);
  assert.equal(undoRes.failedIds.length, 0);
  assert.equal(drive.folders.get("p_b").length, 21);
  assert.equal(drive.folders.get("p_a").length, 20);
  assert.equal(drive.folders.get("q_folder_live").length, 0);
});

test("v2.2.0 Folder Merge handles reverse A->B, filename conflicts, unhashed files, and protected/invalid guards", async () => {
  const folderA = { parentId: "p_a", path: "/SeriesA" };
  const folderB = { parentId: "p_b", path: "/SeriesB" };

  const filesA = [
    { id: "a_shared", parent_id: "p_a", path: "/SeriesA/ep1.mp4", name: "ep1.mp4", size: 5000, hash: "h_ep1" },
    { id: "a_unique", parent_id: "p_a", path: "/SeriesA/ep2.mp4", name: "ep2.mp4", size: 6000, hash: "h_ep2" },
    // Unhashed subtitle/file -> must be treated as unique & moved
    { id: "a_sub", parent_id: "p_a", path: "/SeriesA/ep2.srt", name: "ep2.srt", size: 120, hash: "" },
    // Case-insensitive filename conflict with different content in B -> left untouched in A
    { id: "a_conflict", parent_id: "p_a", path: "/SeriesA/Notes.TXT", name: "Notes.TXT", size: 300, hash: "h_notes_a" },
  ];
  const filesB = [
    { id: "b_shared", parent_id: "p_b", path: "/SeriesB/ep1.mp4", name: "ep1.mp4", size: 5000, hash: "h_ep1" },
    { id: "b_conflict", parent_id: "p_b", path: "/SeriesB/notes.txt", name: "notes.txt", size: 450, hash: "h_notes_b" },
  ];

  // Protected source blocked; protected target allowed
  const blockedProt = buildFolderMergePlan({
    sourceFolder: folderA,
    targetFolder: folderB,
    sourceFiles: filesA,
    targetFiles: filesB,
    protectedFolders: ["/SeriesA"],
  });
  assert.equal(blockedProt.ok, false);
  assert.match(blockedProt.reason, /Protected Folder/);

  // Root, missing parentId, quarantine, ancestor/descendant all blocked
  assert.equal(validateFolderMergeTargets({ parentId: "", path: "/A" }, folderB).ok, false);
  assert.equal(validateFolderMergeTargets({ parentId: "p1", path: "/" }, folderB).ok, false);
  assert.equal(
    validateFolderMergeTargets({ parentId: "q1", path: "/_Duplicates_Review" }, folderB).ok,
    false
  );
  assert.equal(
    validateFolderMergeTargets(folderA, { parentId: "p_sub", path: "/SeriesA/Sub" }).ok,
    false
  );

  // Reverse merge A -> B when B is protected (allowed!)
  const planAtoB = buildFolderMergePlan({
    sourceFolder: folderA,
    targetFolder: folderB,
    sourceFiles: filesA,
    targetFiles: filesB,
    protectedFolders: ["/SeriesB"],
  });
  assert.equal(planAtoB.ok, true);
  assert.deepEqual(planAtoB.toMoveIds, ["a_sub", "a_unique"]);
  assert.deepEqual(planAtoB.toQuarantineIds, ["a_shared"]);
  assert.deepEqual(planAtoB.conflictIds, ["a_conflict"]);

  const drive = createMockPikPakDrive({ p_a: filesA, p_b: filesB });
  const cacheDb = createMemoryCacheDb();
  await cacheDb.upsertFiles([...filesA, ...filesB]);

  const res = await executeFolderMergeLive({
    apiBase: drive.apiBase,
    sourceFolder: folderA,
    targetFolder: folderB,
    confirmedPlan: planAtoB,
    protectedFolders: ["/SeriesB"],
    trashEmptyFolders: true, // conflict remains in A -> must NOT trash A!
    cacheDb,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(res.movedIds.sort(), ["a_sub", "a_unique"]);
  assert.deepEqual(res.quarantinedIds, ["a_shared"]);
  assert.equal(res.trashedSourceFolder, false);
  assert.deepEqual(
    drive.folders.get("p_a").map((f) => f.id),
    ["a_conflict"],
    "Conflict file must remain untouched in source"
  );
  assert.equal(drive.folders.get("p_b").some((f) => f.id === "a_sub"), true);
  assert.equal(drive.folders.get("p_b").some((f) => f.id === "b_conflict"), true);
});

test("v2.2.0 Folder Merge aborts on stale live plan, stops before quarantine on partial move failure/verify mismatch, preserves subfolders, and handles trashed-source 404 Undo without losing receipt", async () => {
  const folderA = { parentId: "p_a", path: "/DestA" };
  const folderB = { parentId: "p_b", path: "/SrcB" };

  const filesA = [
    { id: "a1", parent_id: "p_a", path: "/DestA/s1.mp4", name: "s1.mp4", size: 1000, hash: "h1" },
  ];
  const filesB = [
    { id: "b1", parent_id: "p_b", path: "/SrcB/s1.mp4", name: "s1.mp4", size: 1000, hash: "h1" },
    { id: "b2", parent_id: "p_b", path: "/SrcB/u1.mp4", name: "u1.mp4", size: 2000, hash: "h2" },
    { id: "b3", parent_id: "p_b", path: "/SrcB/u2.mp4", name: "u2.mp4", size: 3000, hash: "h3" },
  ];

  const stalePlan = buildFolderMergePlan({
    sourceFolder: folderB,
    targetFolder: folderA,
    sourceFiles: filesB,
    targetFiles: filesA,
  });

  // 1. Stale live plan: a new file appeared live in SrcB after preview -> must abort for reconfirmation
  const driveStale = createMockPikPakDrive({
    p_a: filesA,
    p_b: [
      ...filesB,
      { id: "b_new", parent_id: "p_b", path: "/SrcB/u3.mp4", name: "u3.mp4", size: 4000, hash: "h4" },
    ],
  });
  const cacheDbStale = createMemoryCacheDb();
  const staleRes = await executeFolderMergeLive({
    apiBase: driveStale.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: stalePlan,
    cacheDb: cacheDbStale,
    fetchFn: driveStale.fetchFn,
    getLocalStorage: () => driveStale.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(staleRes.status, "stale_plan");
  assert.equal(areFolderMergePlansEqual(stalePlan, staleRes.livePlan), false);
  assert.equal(staleRes.livePlan.toMoveIds.includes("b_new"), true);
  assert.equal(
    driveStale.calls.some((c) => c.url.includes("batchMove")),
    false,
    "Stale plan must not move any files"
  );

  // 2. Partial move failure (chunk 2 fails): stops before quarantine & preserves progressive receipt
  const driveFail = createMockPikPakDrive({ p_a: filesA, p_b: filesB });
  let moveAttempt = 0;
  driveFail.setFailOnMoveChunk(() => {
    moveAttempt += 1;
    return moveAttempt === 2 ? { status: 500 } : null;
  });
  const cacheDbFail = createMemoryCacheDb();
  await cacheDbFail.upsertFiles([...filesA, ...filesB]);
  const failRes = await executeFolderMergeLive({
    apiBase: driveFail.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: stalePlan,
    cacheDb: cacheDbFail,
    fetchFn: driveFail.fetchFn,
    getLocalStorage: () => driveFail.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
    chunkSize: 1,
  });
  assert.equal(failRes.status, "error");
  assert.equal(failRes.movedIds.length, 1);
  assert.equal(failRes.quarantinedIds.length, 0);
  const partialReceipt = await cacheDbFail.getLatestReceipt();
  assert.ok(partialReceipt);
  assert.equal(partialReceipt.status, "partial_error");
  assert.deepEqual(
    partialReceipt.items.map((i) => i.id),
    failRes.movedIds
  );

  // 3. Target verification failure (moved file missing on target re-list): stops before quarantine & preserves receipt
  const driveVerifyFail = createMockPikPakDrive({ p_a: filesA, p_b: filesB });
  driveVerifyFail.setDropOnVerifyIds(["b3"]);
  const cacheDbVerify = createMemoryCacheDb();
  await cacheDbVerify.upsertFiles([...filesA, ...filesB]);
  const verifyRes = await executeFolderMergeLive({
    apiBase: driveVerifyFail.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: stalePlan,
    cacheDb: cacheDbVerify,
    fetchFn: driveVerifyFail.fetchFn,
    getLocalStorage: () => driveVerifyFail.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(verifyRes.status, "verify_failed");
  assert.deepEqual(verifyRes.missingMovedIds, ["b3"]);
  assert.equal(verifyRes.quarantinedIds.length, 0);
  const verifyReceipt = await cacheDbVerify.getLatestReceipt();
  assert.ok(verifyReceipt);
  assert.equal(verifyReceipt.items.length, 2);

  // 4. Subfolder in source is left untouched and blocks empty-folder trash
  const driveSub = createMockPikPakDrive({
    p_a: filesA,
    p_b: [
      ...filesB,
      { id: "sub_folder_1", parent_id: "p_b", kind: "drive#folder", name: "Extras", trashed: false },
    ],
  });
  const liveListCheck = await listFolderChildrenLive({
    apiBase: driveSub.apiBase,
    folderId: "p_b",
    folderPath: "/SrcB",
    fetchFn: driveSub.fetchFn,
    getLocalStorage: () => driveSub.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(liveListCheck.hasSubfolders, true);
  assert.equal(liveListCheck.subfolders.length, 1);
  assert.equal(liveListCheck.files.length, 3);

  const cacheDbSub = createMemoryCacheDb();
  await cacheDbSub.upsertFiles([...filesA, ...filesB]);
  const subRes = await executeFolderMergeLive({
    apiBase: driveSub.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: stalePlan,
    trashEmptyFolders: true,
    cacheDb: cacheDbSub,
    fetchFn: driveSub.fetchFn,
    getLocalStorage: () => driveSub.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(subRes.status, "completed");
  assert.equal(subRes.trashedSourceFolder, false, "Subfolder must prevent trashing source folder");
  assert.equal(driveSub.trashedFolders.has("p_b"), false);
  assert.deepEqual(
    driveSub.folders.get("p_b").map((x) => x.id),
    ["sub_folder_1"]
  );

  // 5. Empty source folder trashed when toggle is ON + 1-Click Undo reports 404 without losing receipt
  const driveTrash = createMockPikPakDrive({ p_a: filesA, p_b: filesB });
  const cacheDbTrash = createMemoryCacheDb();
  await cacheDbTrash.upsertFiles([...filesA, ...filesB]);
  const trashRes = await executeFolderMergeLive({
    apiBase: driveTrash.apiBase,
    sourceFolder: folderB,
    targetFolder: folderA,
    confirmedPlan: stalePlan,
    trashEmptyFolders: true,
    cacheDb: cacheDbTrash,
    fetchFn: driveTrash.fetchFn,
    getLocalStorage: () => driveTrash.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(trashRes.status, "completed");
  assert.equal(trashRes.trashedSourceFolder, true);
  assert.equal(driveTrash.trashedFolders.has("p_b"), true);

  const receiptAfterTrash = await cacheDbTrash.getLatestReceipt();
  assert.ok(receiptAfterTrash);
  assert.equal(receiptAfterTrash.items.length, 3);

  const undo404 = await undoMoveReceipt({
    apiBase: driveTrash.apiBase,
    receipt: receiptAfterTrash,
    fetchFn: driveTrash.fetchFn,
    getLocalStorage: () => driveTrash.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(undo404.restoredIds.length, 0);
  assert.equal(undo404.failedIds.length, 3);
  assert.equal(undo404.failedGroups.length, 1);
  assert.equal(undo404.failedGroups[0].status, 404);
  assert.equal(undo404.failedGroups[0].parentId, "p_b");
  // Receipt remains intact in cacheDbTrash (not deleted)
  assert.equal((await cacheDbTrash.getLatestReceipt()).items.length, 3);
});

test("v2.3.0 buildBatchExactBPlan selects 100%-contained B, excludes 99%-contained/protected/root/quarantine, honors requireExactJaccard, and enforces keeper-pinning across 3-folder chains/cycles", () => {
  const mkPair = ({
    key,
    aId,
    aPath,
    bId,
    bPath,
    bFiles = 2,
    sharedB = 2,
    bBytes = 2000,
    containment = 1.0,
    jaccard = 1.0,
  }) => ({
    key,
    folderA: { key: `${aId}::${aPath}`, parentId: aId, path: aPath, fileCount: 4, totalBytes: 4000 },
    folderB: { key: `${bId}::${bPath}`, parentId: bId, path: bPath, fileCount: bFiles, totalBytes: bBytes },
    sharedFilesB: Array.from({ length: sharedB }, (_, i) => ({ id: `${bId}_f${i}`, size: 1000 })),
    containment,
    jaccard,
  });

  const groups = [
    // 1. 100% contained subset (jaccard 0.50, containment 1.00) -> qualifies under default, excluded when requireExactJaccard=true
    mkPair({
      key: "sub1",
      aId: "pa1",
      aPath: "/Super1",
      bId: "pb1",
      bPath: "/Sub1",
      bFiles: 2,
      sharedB: 2,
      bBytes: 2500,
      containment: 1.0,
      jaccard: 0.5,
    }),
    // 2. 99% contained (1 unique file in B: sharedB=99 vs bFiles=100) -> MUST be excluded
    mkPair({
      key: "almost",
      aId: "pa2",
      aPath: "/BigA",
      bId: "pb2",
      bPath: "/AlmostB",
      bFiles: 100,
      sharedB: 99,
      bBytes: 10000,
      containment: 0.99,
      jaccard: 0.99,
    }),
    // 3. 100% containment on hashed files, but 1 unhashed file in B (sharedFilesB.length < fileCount) -> MUST be excluded
    mkPair({
      key: "unhashed",
      aId: "pa3",
      aPath: "/HashedA",
      bId: "pb3",
      bPath: "/UnhashedB",
      bFiles: 3,
      sharedB: 2,
      bBytes: 3000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    // 4. Protected Folder B -> MUST be excluded and counted in skippedProtected
    mkPair({
      key: "prot",
      aId: "pa4",
      aPath: "/OtherA",
      bId: "pb4",
      bPath: "/Favorites/KeepMe",
      bFiles: 2,
      sharedB: 2,
      bBytes: 2000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    // 5. Root folder B -> MUST be excluded
    mkPair({
      key: "rootB",
      aId: "pa5",
      aPath: "/SomeA",
      bId: "pb5",
      bPath: "/",
      bFiles: 2,
      sharedB: 2,
      bBytes: 2000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    // 6. Quarantine folder B -> MUST be excluded
    mkPair({
      key: "quarB",
      aId: "pa6",
      aPath: "/SomeA2",
      bId: "q_id",
      bPath: "/_Duplicates_Review",
      bFiles: 2,
      sharedB: 2,
      bBytes: 2000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    // 7-9. 3-folder chain/cycle: X==Y, Y==Z, Z==X -> keeper pinning guarantees X is NEVER deleted!
    mkPair({
      key: "xy",
      aId: "px",
      aPath: "/ChainX",
      bId: "py",
      bPath: "/ChainY",
      bFiles: 3,
      sharedB: 3,
      bBytes: 3000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    mkPair({
      key: "yz",
      aId: "py",
      aPath: "/ChainY",
      bId: "pz",
      bPath: "/ChainZ",
      bFiles: 3,
      sharedB: 3,
      bBytes: 3000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    mkPair({
      key: "zx",
      aId: "pz",
      aPath: "/ChainZ",
      bId: "px",
      bPath: "/ChainX",
      bFiles: 3,
      sharedB: 3,
      bBytes: 3000,
      containment: 1.0,
      jaccard: 1.0,
    }),
    // 10. X==Z -> allowed since X is pinned keeper and Z is neither keeper nor planned source yet
    mkPair({
      key: "xz",
      aId: "px",
      aPath: "/ChainX",
      bId: "pz",
      bPath: "/ChainZ",
      bFiles: 3,
      sharedB: 3,
      bBytes: 3000,
      containment: 1.0,
      jaccard: 1.0,
    }),
  ];

  const defaultPlan = buildBatchExactBPlan(groups, {
    protectedFolders: ["/Favorites"],
    quarantineFolderId: "q_id",
    requireExactJaccard: false,
  });

  assert.deepEqual(
    defaultPlan.pairs.map((p) => p.key),
    ["sub1", "xy", "xz"]
  );
  assert.equal(defaultPlan.skippedNot100, 2); // almost + unhashed
  assert.equal(defaultPlan.skippedProtected, 1); // prot
  assert.equal(defaultPlan.skippedChain, 2); // yz (A=Y already planned source) + zx (B=X is pinned keeper)
  assert.equal(defaultPlan.totalFiles, 2 + 3 + 3);
  assert.equal(defaultPlan.totalBytes, 2500 + 3000 + 3000);
  // Keeper X is never a planned source
  assert.equal(
    defaultPlan.pairs.some((p) => p.folderB.parentId === "px"),
    false
  );

  // requireExactJaccard=true excludes sub1 (jaccard 0.5)
  const exactPlan = buildBatchExactBPlan(groups, {
    protectedFolders: ["/Favorites"],
    quarantineFolderId: "q_id",
    requireExactJaccard: true,
  });
  assert.deepEqual(
    exactPlan.pairs.map((p) => p.key),
    ["xy", "xz"]
  );
  assert.equal(exactPlan.skippedNot100, 3);
});

test("v2.3.0 Live Mode 2 (trash) skips B on live subfolder or unshared file, and trashes B only when 0 subfolders + 100% hash+size match in A", async () => {
  const drive = createMockPikPakDrive({
    // Pair 1: 100% exact match, 0 subfolders -> MUST trash p_b1
    p_a1: [
      { id: "a1_1", parent_id: "p_a1", path: "/Keep1/v1.mp4", name: "v1.mp4", size: 1000, hash: "h1", kind: "drive#file" },
      { id: "a1_2", parent_id: "p_a1", path: "/Keep1/v2.mp4", name: "v2.mp4", size: 2000, hash: "h2", kind: "drive#file" },
    ],
    p_b1: [
      { id: "b1_1", parent_id: "p_b1", path: "/Dup1/v1.mp4", name: "v1.mp4", size: 1000, hash: "h1", kind: "drive#file" },
      { id: "b1_2", parent_id: "p_b1", path: "/Dup1/v2.mp4", name: "v2.mp4", size: 2000, hash: "h2", kind: "drive#file" },
    ],
    // Pair 2: live API reveals a subfolder inside p_b2 -> MUST skip p_b2
    p_a2: [
      { id: "a2_1", parent_id: "p_a2", path: "/Keep2/v1.mp4", name: "v1.mp4", size: 1000, hash: "h3", kind: "drive#file" },
    ],
    p_b2: [
      { id: "b2_1", parent_id: "p_b2", path: "/Dup2/v1.mp4", name: "v1.mp4", size: 1000, hash: "h3", kind: "drive#file" },
      { id: "sub_b2", parent_id: "p_b2", kind: "drive#folder", name: "NestedExtras", trashed: false },
    ],
    // Pair 3: live API reveals an unshared file in p_b3 -> MUST skip p_b3
    p_a3: [
      { id: "a3_1", parent_id: "p_a3", path: "/Keep3/v1.mp4", name: "v1.mp4", size: 1000, hash: "h4", kind: "drive#file" },
    ],
    p_b3: [
      { id: "b3_1", parent_id: "p_b3", path: "/Dup3/v1.mp4", name: "v1.mp4", size: 1000, hash: "h4", kind: "drive#file" },
      { id: "b3_extra", parent_id: "p_b3", path: "/Dup3/unique.mp4", name: "unique.mp4", size: 500, hash: "h_unique", kind: "drive#file" },
    ],
  });

  const cached = [
    ...drive.folders.get("p_a1"),
    ...drive.folders.get("p_b1"),
    ...drive.folders.get("p_a2"),
    drive.folders.get("p_b2")[0],
    ...drive.folders.get("p_a3"),
    drive.folders.get("p_b3")[0],
  ];
  const cacheDb = createMemoryCacheDb();
  await cacheDb.upsertFiles(cached);

  const pairs = [
    { folderA: { parentId: "p_a1", path: "/Keep1" }, folderB: { parentId: "p_b1", path: "/Dup1" } },
    { folderA: { parentId: "p_a2", path: "/Keep2" }, folderB: { parentId: "p_b2", path: "/Dup2" } },
    { folderA: { parentId: "p_a3", path: "/Keep3" }, folderB: { parentId: "p_b3", path: "/Dup3" } },
  ];

  const res = await executeBatchExactBLive({
    apiBase: drive.apiBase,
    pairs,
    mode: "trash",
    cacheDb,
    cachedFiles: cached,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });

  assert.equal(res.status, "completed");
  assert.equal(res.processedCount, 1);
  assert.equal(res.skippedCount, 2);
  assert.equal(res.errorCount, 0);
  assert.deepEqual(res.trashedFolderIds, ["p_b1"]);
  assert.equal(drive.trashedFolders.has("p_b1"), true);
  assert.equal(drive.trashedFolders.has("p_b2"), false);
  assert.equal(drive.trashedFolders.has("p_b3"), false);
  assert.deepEqual(res.removedFileIds.sort(), ["b1_1", "b1_2"]);

  // Cache DB no longer has p_b1's files
  const remainingCachedIds = (await cacheDb.getAllFiles()).map((f) => f.id);
  assert.equal(remainingCachedIds.includes("b1_1"), false);
  assert.equal(remainingCachedIds.includes("b1_2"), false);
  assert.equal(remainingCachedIds.includes("b2_1"), true);
  assert.equal(remainingCachedIds.includes("b3_1"), true);
});

test("v2.3.0 Live Mode 1 (merge) processes multiple pairs sequentially into ONE combined Undo receipt and honors mid-batch Cancel without losing completed entries", async () => {
  // 1. Full 2-pair sequential merge into ONE combined Undo receipt + 1-Click Undo
  const drive = createMockPikPakDrive({
    p_a1: [
      { id: "a1_1", parent_id: "p_a1", path: "/KeepA1/v1.mp4", name: "v1.mp4", size: 1000, hash: "h1", kind: "drive#file" },
    ],
    p_b1: [
      { id: "b1_1", parent_id: "p_b1", path: "/DupB1/v1.mp4", name: "v1.mp4", size: 1000, hash: "h1", kind: "drive#file" },
      { id: "b1_u", parent_id: "p_b1", path: "/DupB1/live_extra.mp4", name: "live_extra.mp4", size: 500, hash: "h_u1", kind: "drive#file" },
    ],
    p_a2: [
      { id: "a2_1", parent_id: "p_a2", path: "/KeepA2/v2.mp4", name: "v2.mp4", size: 2000, hash: "h2", kind: "drive#file" },
    ],
    p_b2: [
      { id: "b2_1", parent_id: "p_b2", path: "/DupB2/v2.mp4", name: "v2.mp4", size: 2000, hash: "h2", kind: "drive#file" },
    ],
  });

  const cacheDb = createMemoryCacheDb();
  await cacheDb.upsertFiles([
    ...drive.folders.get("p_a1"),
    ...drive.folders.get("p_b1"),
    ...drive.folders.get("p_a2"),
    ...drive.folders.get("p_b2"),
  ]);

  const pairs = [
    { folderA: { parentId: "p_a1", path: "/KeepA1" }, folderB: { parentId: "p_b1", path: "/DupB1" } },
    { folderA: { parentId: "p_a2", path: "/KeepA2" }, folderB: { parentId: "p_b2", path: "/DupB2" } },
  ];

  const res = await executeBatchExactBLive({
    apiBase: drive.apiBase,
    pairs,
    mode: "merge",
    trashEmptyFolders: false,
    cacheDb,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });

  assert.equal(res.status, "completed");
  assert.equal(res.processedCount, 2);
  assert.equal(res.skippedCount, 0);
  assert.equal(res.errorCount, 0);
  assert.deepEqual(res.movedIds, ["b1_u"]);
  assert.deepEqual(res.quarantinedIds.sort(), ["b1_1", "b2_1"]);

  // Combined receipt has all 3 items with their respective original_parent_id (p_b1 & p_b2)
  const combinedReceipt = await cacheDb.getLatestReceipt();
  assert.ok(combinedReceipt);
  assert.equal(combinedReceipt.status, "completed");
  assert.equal(combinedReceipt.items.length, 3);
  assert.equal(combinedReceipt.items.find((i) => i.id === "b1_1").original_parent_id, "p_b1");
  assert.equal(combinedReceipt.items.find((i) => i.id === "b1_u").original_parent_id, "p_b1");
  assert.equal(combinedReceipt.items.find((i) => i.id === "b2_1").original_parent_id, "p_b2");

  // 1-Click Undo restores all 3 files back to their original folders
  const undoRes = await undoMoveReceipt({
    apiBase: drive.apiBase,
    receipt: combinedReceipt,
    fetchFn: drive.fetchFn,
    getLocalStorage: () => drive.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
  });
  assert.equal(undoRes.restoredIds.length, 3);
  assert.equal(drive.folders.get("p_b1").length, 2);
  assert.equal(drive.folders.get("p_b2").length, 1);

  // 2. Mid-batch Cancel after pair 1 completes -> pair 2 skipped/not started, pair 1 receipt preserved!
  const driveCancel = createMockPikPakDrive({
    p_a1: [
      { id: "ca1", parent_id: "p_a1", path: "/CA1/v1.mp4", name: "v1.mp4", size: 1000, hash: "hc1", kind: "drive#file" },
    ],
    p_b1: [
      { id: "cb1", parent_id: "p_b1", path: "/CB1/v1.mp4", name: "v1.mp4", size: 1000, hash: "hc1", kind: "drive#file" },
    ],
    p_a2: [
      { id: "ca2", parent_id: "p_a2", path: "/CA2/v2.mp4", name: "v2.mp4", size: 2000, hash: "hc2", kind: "drive#file" },
    ],
    p_b2: [
      { id: "cb2", parent_id: "p_b2", path: "/CB2/v2.mp4", name: "v2.mp4", size: 2000, hash: "hc2", kind: "drive#file" },
    ],
  });
  const cacheDbCancel = createMemoryCacheDb();
  const controller = createActionController();

  const cancelRes = await executeBatchExactBLive({
    apiBase: driveCancel.apiBase,
    pairs: [
      { folderA: { parentId: "p_a1", path: "/CA1" }, folderB: { parentId: "p_b1", path: "/CB1" } },
      { folderA: { parentId: "p_a2", path: "/CA2" }, folderB: { parentId: "p_b2", path: "/CB2" } },
    ],
    mode: "merge",
    cacheDb: cacheDbCancel,
    controller,
    fetchFn: driveCancel.fetchFn,
    getLocalStorage: () => driveCancel.mockStorage,
    getSessionStorage: () => null,
    maxRetries: 0,
    sleepFn: async () => {},
    onStatus(msg) {
      // Trigger cancel right as folder 2/2 is about to begin
      if (msg.includes("folder 2/2")) {
        controller.cancel();
      }
    },
  });

  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.status, "cancelled");
  assert.equal(cancelRes.processedCount, 1);
  assert.deepEqual(cancelRes.quarantinedIds, ["cb1"]);
  // Folder 2/2 was never touched
  assert.equal(driveCancel.folders.get("p_b2").length, 1);
  // Receipt from pair 1 is preserved with partial_cancelled status
  const partialReceipt = await cacheDbCancel.getLatestReceipt();
  assert.ok(partialReceipt);
  assert.equal(partialReceipt.status, "partial_cancelled");
  assert.deepEqual(
    partialReceipt.items.map((i) => i.id),
    ["cb1"]
  );
});

test("v2.4.0 findEmptyFolderCandidates detects leaf & subtree empty folders, flags isTopmostEmpty, and excludes root/quarantine/protected/non-empty trees", () => {
  const nodes = [
    { id: "", parentId: "", path: "/", directFileCount: 0, childFolderIds: ["f_leaf", "f_tree", "f_has_file", "f_prot_parent", "f_quar"] },
    { id: "f_leaf", parentId: "", path: "/EmptyLeaf", directFileCount: 0, childFolderIds: [] },
    { id: "f_tree", parentId: "", path: "/EmptyTree", directFileCount: 0, childFolderIds: ["f_sub1"] },
    { id: "f_sub1", parentId: "f_tree", path: "/EmptyTree/Sub1", directFileCount: 0, childFolderIds: ["f_sub2"] },
    { id: "f_sub2", parentId: "f_sub1", path: "/EmptyTree/Sub1/Sub2", directFileCount: 0, childFolderIds: [] },
    { id: "f_has_file", parentId: "", path: "/WithFile", directFileCount: 0, childFolderIds: ["f_child_file", "f_child_empty"] },
    { id: "f_child_file", parentId: "f_has_file", path: "/WithFile/Busy", directFileCount: 1, childFolderIds: [] },
    { id: "f_child_empty", parentId: "f_has_file", path: "/WithFile/EmptyChild", directFileCount: 0, childFolderIds: [] },
    { id: "f_prot_parent", parentId: "", path: "/ProtParent", directFileCount: 0, childFolderIds: ["f_prot_child"] },
    { id: "f_prot_child", parentId: "f_prot_parent", path: "/ProtParent/Keep", directFileCount: 0, childFolderIds: [] },
    { id: "f_quar", parentId: "", path: "/_Duplicates_Review", directFileCount: 0, childFolderIds: [] },
  ];

  const candidates = findEmptyFolderCandidates(nodes, {
    protectedFolders: ["/ProtParent/Keep"],
    quarantineFolderId: "f_quar",
    quarantineFolderName: "_Duplicates_Review",
  });

  const byId = new Map(candidates.map((c) => [c.id, c]));

  // Excluded: root, quarantine, protected child, parent of protected child, folder containing busy child
  assert.equal(byId.has(""), false);
  assert.equal(byId.has("f_quar"), false);
  assert.equal(byId.has("f_prot_child"), false);
  assert.equal(byId.has("f_prot_parent"), false);
  assert.equal(byId.has("f_has_file"), false);
  assert.equal(byId.has("f_child_file"), false);

  // Included leaf & subtree with accurate isTopmostEmpty and emptySubfolderCount
  assert.equal(byId.get("f_leaf")?.emptyKind, "leaf");
  assert.equal(byId.get("f_leaf")?.isTopmostEmpty, true);
  assert.equal(byId.get("f_leaf")?.emptySubfolderCount, 0);

  assert.equal(byId.get("f_tree")?.emptyKind, "subtree");
  assert.equal(byId.get("f_tree")?.isTopmostEmpty, true);
  assert.equal(byId.get("f_tree")?.emptySubfolderCount, 2);

  assert.equal(byId.get("f_sub1")?.emptyKind, "subtree");
  assert.equal(byId.get("f_sub1")?.isTopmostEmpty, false);
  assert.equal(byId.get("f_sub1")?.emptySubfolderCount, 1);

  assert.equal(byId.get("f_sub2")?.emptyKind, "leaf");
  assert.equal(byId.get("f_sub2")?.isTopmostEmpty, false);

  assert.equal(byId.get("f_child_empty")?.emptyKind, "leaf");
  assert.equal(byId.get("f_child_empty")?.isTopmostEmpty, true);

  // Sorted: topmost empty folders first, then path order
  const topmost = candidates.filter((c) => c.isTopmostEmpty);
  assert.deepEqual(
    topmost.map((c) => c.path),
    ["/EmptyLeaf", "/EmptyTree", "/WithFile/EmptyChild"]
  );
  assert.equal(candidates[0].isTopmostEmpty, true);
  assert.equal(candidates[candidates.length - 1].isTopmostEmpty, false);
});

test("v2.4.0 scanEmptyFoldersLive counts non-complete (trashed:false) items as non-empty and supports Cancel", async () => {
  const apiBase = "https://api-drive.mypikpak.com";
  const mockStorage = {
    length: 1,
    key: (i) => (i === 0 ? "credentials_test" : null),
    getItem: (k) => (k === "credentials_test" ? JSON.stringify({ access_token: "tok_v24" }) : null),
  };

  const tree = new Map([
    [
      "",
      [
        { id: "f_pending", name: "PendingDir", kind: "drive#folder", trashed: false },
        { id: "f_empty", name: "EmptyDir", kind: "drive#folder", trashed: false },
      ],
    ],
    [
      "f_pending",
      [
        // Pending/downloading item (NOT PHASE_TYPE_COMPLETE) must still count as non-empty!
        { id: "dl_1", name: "movie.part", kind: "drive#file", phase: "PHASE_TYPE_RUNNING", trashed: false },
      ],
    ],
    ["f_empty", []],
  ]);

  const seenUrls = [];
  const fetchFn = async (url) => {
    seenUrls.push(String(url));
    const parsed = new URL(url);
    const parentId = parsed.searchParams.get("parent_id") || "";
    // Verify filters does NOT include PHASE_TYPE_COMPLETE
    const filters = JSON.parse(parsed.searchParams.get("filters") || "{}");
    assert.deepEqual(filters, { trashed: { eq: false } });
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() {
        return { files: tree.get(parentId) || [], next_page_token: "" };
      },
    };
  };

  const nodes = await scanEmptyFoldersLive({
    apiBase,
    rootParentId: "",
    rootPath: "/",
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
    fetchFn,
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    sleepFn: async () => {},
  });

  assert.equal(Array.isArray(nodes), true);
  assert.equal(nodes.cancelled, false);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(byId.get("f_pending")?.directFileCount, 1);
  assert.equal(byId.get("f_empty")?.directFileCount, 0);

  const candidates = findEmptyFolderCandidates(nodes);
  assert.deepEqual(
    candidates.map((c) => c.id),
    ["f_empty"]
  );

  // Cancel test: cancel immediately on first folder progress
  const cancelController = createActionController();
  const cancelledNodes = await scanEmptyFoldersLive({
    apiBase,
    rootParentId: "",
    rootPath: "/",
    concurrency: 2,
    delayMs: 0,
    jitterMs: 0,
    controller: cancelController,
    fetchFn: async (url, init) => {
      if (init?.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      cancelController.cancel();
      return fetchFn(url);
    },
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    sleepFn: async () => {},
  });
  assert.equal(Array.isArray(cancelledNodes), true);
  assert.equal(cancelledNodes.cancelled, true);
  assert.ok(cancelledNodes.length < 3, "Cancelled scan should stop before visiting all folders");
});

test("v2.4.0 executeTrashEmptyFoldersLive re-verifies leaf & subtree folders live, skips non-empty/protected, and trashes verified empty folders", async () => {
  const apiBase = "https://api-drive.mypikpak.com";
  const mockStorage = {
    length: 1,
    key: (i) => (i === 0 ? "credentials_test" : null),
    getItem: (k) => (k === "credentials_test" ? JSON.stringify({ access_token: "tok_v24" }) : null),
  };

  // Live state:
  // - f_leaf_ok: still empty
  // - f_leaf_busy: now has a new file!
  // - f_tree_ok: empty parent with empty child f_tree_child
  // - f_tree_busy: empty parent whose child now has a file!
  // - f_prot: became protected
  const liveTree = new Map([
    ["f_leaf_ok", []],
    ["f_leaf_busy", [{ id: "new1", name: "arrived.mp4", kind: "drive#file", trashed: false }]],
    ["f_tree_ok", [{ id: "f_tree_child", name: "Child", kind: "drive#folder", trashed: false }]],
    ["f_tree_child", []],
    ["f_tree_busy", [{ id: "f_tree_busy_child", name: "BusyChild", kind: "drive#folder", trashed: false }]],
    ["f_tree_busy_child", [{ id: "new2", name: "surprise.mp4", kind: "drive#file", trashed: false }]],
    ["f_prot", []],
  ]);

  const trashedCalls = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.includes(":batchTrash")) {
      const body = JSON.parse(init.body || "{}");
      trashedCalls.push(body.ids || []);
      return { ok: true, status: 200, headers: new Map(), async json() { return {}; } };
    }
    const parsed = new URL(u);
    const parentId = parsed.searchParams.get("parent_id") || "";
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() {
        return { files: liveTree.get(parentId) || [], next_page_token: "" };
      },
    };
  };

  const res = await executeTrashEmptyFoldersLive({
    apiBase,
    selectedFolders: [
      { id: "f_leaf_ok", path: "/LeafOk", emptyKind: "leaf" },
      { id: "f_leaf_busy", path: "/LeafBusy", emptyKind: "leaf" },
      { id: "f_tree_ok", path: "/TreeOk", emptyKind: "subtree" },
      { id: "f_tree_busy", path: "/TreeBusy", emptyKind: "subtree" },
      { id: "f_prot", path: "/KeepMe", emptyKind: "leaf" },
    ],
    protectedFolders: ["/KeepMe"],
    fetchFn,
    getLocalStorage: () => mockStorage,
    getSessionStorage: () => null,
    sleepFn: async () => {},
  });

  assert.equal(res.cancelled, false);
  assert.deepEqual(res.trashedIds.sort(), ["f_leaf_ok", "f_tree_ok"]);
  assert.equal(res.skippedCount, 3);
  assert.deepEqual(res.skippedIds.sort(), ["f_leaf_busy", "f_prot", "f_tree_busy"]);
  assert.deepEqual(trashedCalls, [["f_leaf_ok", "f_tree_ok"]]);
});

test("v2.4.0 Auto-download Receipt JSON defaults to OFF while manual Download Receipt works unconditionally", () => {
  // Minimal mock DOM for createShadowUI
  function makeNode(tag) {
    const el = {
      tagName: String(tag || "DIV").toUpperCase(),
      children: [],
      childNodes: [],
      style: {},
      attributes: new Map(),
      listeners: new Map(),
      textContent: "",
      value: "",
      checked: false,
      disabled: false,
      className: "",
      classList: {
        _set: new Set(),
        add(...cls) { for (const c of cls) this._set.add(c); },
        remove(...cls) { for (const c of cls) this._set.delete(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) {
            this._set.add(c);
          } else {
            this._set.delete(c);
          }
        },
        contains(c) { return this._set.has(c); },
      },
      get firstChild() { return this.childNodes[0] || null; },
      appendChild(child) {
        if (child && child.tagName === "#FRAGMENT") {
          for (const c of child.childNodes) this.appendChild(c);
          return child;
        }
        this.childNodes.push(child);
        if (child && child.tagName !== "#TEXT") this.children.push(child);
        return child;
      },
      removeChild(child) {
        const i = this.childNodes.indexOf(child);
        if (i >= 0) this.childNodes.splice(i, 1);
        const j = this.children.indexOf(child);
        if (j >= 0) this.children.splice(j, 1);
        return child;
      },
      setAttribute(k, v) { this.attributes.set(k, v); },
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of this.listeners.get(type) || []) fn({ target: this });
      },
      attachShadow() {
        const sr = makeNode("#SHADOW");
        this.shadowRoot = sr;
        return sr;
      },
    };
    return el;
  }

  const mockDoc = {
    body: makeNode("body"),
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ tagName: "#TEXT", textContent: String(text) }),
    createDocumentFragment: () => makeNode("#FRAGMENT"),
  };

  let autoDownloadFlag = false;
  let manualDownloads = 0;

  const ui = createShadowUI({
    doc: mockDoc,
    appOrigin: "https://mypikpak.com",
    onAutoDownloadReceiptChange(enabled) {
      autoDownloadFlag = enabled;
    },
    onDownloadReceipt() {
      manualDownloads += 1;
    },
  });

  // Default OFF
  assert.equal(ui.isAutoDownloadReceiptEnabled(), false);
  assert.equal(autoDownloadFlag, false);

  // Locate Download Receipt button and Auto-download checkbox in shadow tree
  const allNodes = [];
  (function walk(node) {
    if (!node) return;
    allNodes.push(node);
    for (const c of node.childNodes || []) walk(c);
  })(ui.shadow);

  const downloadBtn = allNodes.find(
    (n) => n.tagName === "BUTTON" && n.textContent === "Download Receipt"
  );
  assert.ok(downloadBtn, "Expected Download Receipt button");

  const autoLabel = allNodes.find(
    (n) =>
      n.tagName === "LABEL" &&
      (n.childNodes || []).some((c) => c.textContent === "Auto-download Receipt JSON")
  );
  assert.ok(autoLabel, "Expected Auto-download Receipt JSON label");
  const autoCheckbox = autoLabel.childNodes.find((c) => c.tagName === "INPUT");
  assert.ok(autoCheckbox, "Expected Auto-download Receipt JSON checkbox");
  assert.equal(autoCheckbox.checked, false);

  // Manual Download Receipt still works when auto-download is OFF
  ui.setLatestReceipt({ receiptId: "rcpt_1", items: [{ id: "f1" }] });
  assert.equal(downloadBtn.disabled, false);
  downloadBtn.dispatch("click");
  assert.equal(manualDownloads, 1);

  // Enabling auto-download updates flag
  autoCheckbox.checked = true;
  autoCheckbox.dispatch("change");
  assert.equal(ui.isAutoDownloadReceiptEnabled(), true);
  assert.equal(autoDownloadFlag, true);
});
