import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeDHashFromGrayscale9x8,
  rgbaToGrayscale9x8,
  isDegenerateDHash,
  hammingDistanceHex64,
  isDurationProximityCompatible,
  groupVisualDuplicates,
  fetchThumbnailBlobViaGM,
  createThumbnailHasher,
} from "../src/dedupe-dhash.js";
import { detectDuplicateGroups } from "../src/dedupe-engine.js";
import { extractPreviewStreamUrls, fetchFileDetail } from "../src/api.js";
import { createMemoryCacheDb } from "../src/cache-db.js";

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

function makePatternPixels() {
  // Deterministic non-monotonic 9x8 pattern producing a rich, non-degenerate dHash
  const pixels = new Array(72);
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 9; col += 1) {
      pixels[row * 9 + col] = ((row * 37 + col * 53 + (col % 2 === 0 ? 40 : 0)) % 200) + 20;
    }
  }
  return pixels;
}

test("computeDHashFromGrayscale9x8 handles gradients, identical frames, minor shifts, and degenerate blanks", () => {
  // Pure decreasing horizontal gradient: px[x] > px[x+1] always true -> all 1s (degenerate)
  const decGrad = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) decGrad.push(250 - c * 20);
  }
  const decHash = computeDHashFromGrayscale9x8(decGrad);
  assert.equal(decHash, "ffffffffffffffff");
  assert.equal(isDegenerateDHash(decHash), true);

  // Uniform black and uniform white frames -> all 0s (degenerate)
  const allBlack = new Array(72).fill(0);
  const allWhite = new Array(72).fill(255);
  assert.equal(computeDHashFromGrayscale9x8(allBlack), "0000000000000000");
  assert.equal(computeDHashFromGrayscale9x8(allWhite), "0000000000000000");
  assert.equal(isDegenerateDHash("0000000000000000"), true);
  assert.equal(isDegenerateDHash("not-a-hash"), true);

  // Identical non-monotonic pattern -> identical 16-char lowercase hex, non-degenerate
  const p1 = makePatternPixels();
  const h1 = computeDHashFromGrayscale9x8(p1);
  const h2 = computeDHashFromGrayscale9x8(p1.slice());
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.equal(h1, h2);
  assert.equal(isDegenerateDHash(h1), false);

  // Minor brightness offset (+10 to every pixel) preserves relative differences -> dist 0
  const pBright = p1.map((v) => v + 10);
  assert.equal(computeDHashFromGrayscale9x8(pBright), h1);

  // Flipping one pixel pair reverses 1-2 bits -> small Hamming distance
  const pMinor = p1.slice();
  const tmp = pMinor[0];
  pMinor[0] = pMinor[1];
  pMinor[1] = tmp;
  const hMinor = computeDHashFromGrayscale9x8(pMinor);
  const dist = hammingDistanceHex64(h1, hMinor);
  assert.ok(dist >= 1 && dist <= 2, `Expected small Hamming distance 1..2, got ${dist}`);

  // rgbaToGrayscale9x8 helper sanity
  const rgba = new Uint8Array(72 * 4);
  for (let i = 0; i < 72; i += 1) {
    rgba[i * 4] = p1[i];
    rgba[i * 4 + 1] = p1[i];
    rgba[i * 4 + 2] = p1[i];
    rgba[i * 4 + 3] = 255;
  }
  assert.equal(computeDHashFromGrayscale9x8(rgbaToGrayscale9x8(rgba)), h1);
  assert.throws(() => computeDHashFromGrayscale9x8([1, 2, 3]));
});

test("hammingDistanceHex64 computes exact 0, 1, 64 distances and rejects invalid inputs", () => {
  assert.equal(hammingDistanceHex64("a5a5a5a5a5a5a5a5", "a5a5a5a5a5a5a5a5"), 0);
  assert.equal(hammingDistanceHex64("A5A5A5A5A5A5A5A5", "a5a5a5a5a5a5a5a4"), 1);
  assert.equal(hammingDistanceHex64("0000000000000000", "ffffffffffffffff"), 64);
  assert.equal(hammingDistanceHex64("f0f0f0f0f0f0f0f0", "0f0f0f0f0f0f0f0f"), 64);
  assert.equal(hammingDistanceHex64("0000000000000000", "000000000000000f"), 4);

  // Invalid inputs return null
  assert.equal(hammingDistanceHex64("short", "0000000000000000"), null);
  assert.equal(hammingDistanceHex64("zzzzzzzzzzzzzzzz", "0000000000000000"), null);
  assert.equal(hammingDistanceHex64(null, "0000000000000000"), null);
  assert.equal(hammingDistanceHex64("0000000000000000", undefined), null);
});

test("Tier 2 anchor clustering enforces Strict/Balanced/Loose presets, manual override, and zero transitive chaining", () => {
  // Flip disjoint bit positions relative to base so v4, v7, v10 are far from each other
  // base: 123456789abc0000
  // d4:   123456789abc000f -> 4 bits flipped (bits 0..3)
  // d7:   123456789abc07f0 -> 7 bits flipped (bits 4..10)
  // d10:  123456789ab3f800 ->Wait: flip 10 disjoint bits at positions 12..21:
  //       nibble 3 (bits 12..15): 0 ^ f = f (4 bits)
  //       nibble 4 (bits 16..19): c(1100) ^ 3(0011) = f (4 bits)
  //       nibble 5 (bits 20..23): b(1011) ^ 8(1000) = 3 (2 bits) => total 10 bits!
  const base = "123456789abc0000";
  const d4 = "123456789abc000f";
  const d7 = "123456789abc07f0";
  const d10 = "123456789a83f000";
  assert.equal(hammingDistanceHex64(base, d4), 4);
  assert.equal(hammingDistanceHex64(base, d7), 7);
  assert.equal(hammingDistanceHex64(base, d10), 10);
  assert.equal(hammingDistanceHex64(d4, d7), 11);
  assert.equal(hammingDistanceHex64(d7, d10), 17);

  const presetFiles = [
    { id: "v0", name: "a.mp4", size: 5000, hash: "h0", duration: 120, dhash: base },
    { id: "v4", name: "b.mp4", size: 4000, hash: "h4", duration: 120, dhash: d4 },
    { id: "v7", name: "c.mp4", size: 3000, hash: "h7", duration: 120, dhash: d7 },
    { id: "v10", name: "d.mp4", size: 2000, hash: "h10", duration: 120, dhash: d10 },
  ];

  const strict = groupVisualDuplicates(presetFiles, { preset: "strict" });
  assert.equal(strict.length, 1);
  assert.deepEqual(strict[0].items.map((f) => f.id).sort(), ["v0", "v4"]);

  const balanced = groupVisualDuplicates(presetFiles, { preset: "balanced" });
  assert.equal(balanced.length, 1);
  assert.deepEqual(balanced[0].items.map((f) => f.id).sort(), ["v0", "v4", "v7"]);

  const loose = groupVisualDuplicates(presetFiles, { preset: "loose" });
  assert.equal(loose.length, 1);
  assert.deepEqual(loose[0].items.map((f) => f.id).sort(), ["v0", "v10", "v4", "v7"]);

  // Manual slider override maxDistance=0 matches only identical dHash
  const zeroManual = groupVisualDuplicates(presetFiles, { preset: "loose", maxDistance: 0 });
  assert.equal(zeroManual.length, 0);

  // Anti-chaining test: A->B dist 6, B->C dist 6, A->C dist 12 (threshold 7)
  const hA = "123456789abc0000";
  const hB = "123456789abc003f";
  const hC = "123456789abc0fff";
  assert.equal(hammingDistanceHex64(hA, hB), 6);
  assert.equal(hammingDistanceHex64(hB, hC), 6);
  assert.equal(hammingDistanceHex64(hA, hC), 12);

  const chainFiles = [
    { id: "chainA", name: "a.mp4", size: 9000, hash: "ha", duration: 300, dhash: hA },
    { id: "chainB", name: "b.mp4", size: 8000, hash: "hb", duration: 300, dhash: hB },
    { id: "chainC", name: "c.mp4", size: 7000, hash: "hc", duration: 300, dhash: hC },
  ];
  const noChain = groupVisualDuplicates(chainFiles, { preset: "balanced" });
  assert.equal(noChain.length, 1);
  assert.deepEqual(
    noChain[0].items.map((f) => f.id).sort(),
    ["chainA", "chainB"],
    "C must NOT chain transitively through B into A's cluster"
  );
});

test("Tier 2 enforces duration proximity guard, Tier 1 collapse, quarantine exclusion, and degenerate hash skip", () => {
  // Duration guard formula check: |durA - durB| <= max(5, 0.05 * max(durA, durB))
  assert.equal(isDurationProximityCompatible(20, 25), true); // diff 5 <= max(5, 1.25)
  assert.equal(isDurationProximityCompatible(20, 26), false); // diff 6 > 5
  assert.equal(isDurationProximityCompatible(1000, 1050), true); // diff 50 <= 0.05 * 1050 (52.5)
  assert.equal(isDurationProximityCompatible(1000, 1060), false); // diff 60 > 53
  assert.equal(isDurationProximityCompatible(100, 0), true); // missing duration bypasses guard
  assert.equal(isDurationProximityCompatible(null, 500), true);

  const dhashSame = "abcdef0123456789";
  const files = [
    // Tier 1 exact pair -> collapses to 1 canonical rep ("t1a")
    { id: "t1a", parent_id: "p1", path: "/A/clip.mp4", name: "clip.mp4", size: 5000, hash: "exacthash", duration: 200, dhash: dhashSame },
    { id: "t1b", parent_id: "p2", path: "/B/clip.mp4", name: "clip.mp4", size: 5000, hash: "exacthash", duration: 200, dhash: dhashSame },
    // Different re-encode with matching dHash and compatible duration (204s -> diff 4 <= 10.2)
    { id: "vis_ok", parent_id: "p3", path: "/C/clip_720.mp4", name: "clip_720.mp4", size: 2500, hash: "reencode", duration: 204, dhash: dhashSame },
    // Different video with matching dHash (same intro frame!) but wildly different duration (200s vs 600s)
    { id: "vis_far_dur", parent_id: "p4", path: "/D/other_ep.mp4", name: "other_ep.mp4", size: 4500, hash: "other", duration: 600, dhash: dhashSame },
    // Quarantined files (by path & excludeParentIds)
    { id: "q_path", parent_id: "pq", path: "/_Duplicates_Review/clip.mp4", name: "clip.mp4", size: 3000, hash: "hq1", duration: 200, dhash: dhashSame },
    { id: "q_id", parent_id: "quar_custom", path: "/Moved/clip.mp4", name: "clip.mp4", size: 3000, hash: "hq2", duration: 200, dhash: dhashSame },
    // Degenerate blank hashes -> must NEVER cluster
    { id: "blk1", parent_id: "p5", path: "/E/black1.mp4", name: "black1.mp4", size: 1000, hash: "hb1", duration: 100, dhash: "0000000000000000" },
    { id: "blk2", parent_id: "p6", path: "/E/black2.mp4", name: "black2.mp4", size: 1100, hash: "hb2", duration: 100, dhash: "0000000000000000" },
    { id: "wht1", parent_id: "p7", path: "/E/white1.mp4", name: "white1.mp4", size: 1000, hash: "hw1", duration: 100, dhash: "ffffffffffffffff" },
    { id: "wht2", parent_id: "p8", path: "/E/white2.mp4", name: "white2.mp4", size: 1100, hash: "hw2", duration: 100, dhash: "ffffffffffffffff" },
  ];

  // With durationGuard ON (default) via detectDuplicateGroups
  const guarded = detectDuplicateGroups(files, {
    preset: "balanced",
    excludeParentIds: ["quar_custom"],
    visualDurationGuard: true,
  });
  assert.equal(guarded.byTier.exact.length, 1);
  assert.equal(guarded.byTier.visual.length, 1);
  assert.deepEqual(
    guarded.byTier.visual[0].items.map((f) => f.id).sort(),
    ["t1a", "vis_ok"]
  );

  // With durationGuard OFF, vis_far_dur joins the visual cluster (still collapsing t1b and excluding quarantine/blanks)
  const unguarded = detectDuplicateGroups(files, {
    preset: "balanced",
    excludeParentIds: ["quar_custom"],
    visualDurationGuard: false,
  });
  assert.equal(unguarded.byTier.visual.length, 1);
  assert.deepEqual(
    unguarded.byTier.visual[0].items.map((f) => f.id).sort(),
    ["t1a", "vis_far_dur", "vis_ok"]
  );
});

test("createThumbnailHasher enforces concurrency <= 3, video filter, anonymous GET-only GM requests, and incremental cache DB persistence", async () => {
  const db = createMemoryCacheDb();
  const seedFiles = [
    { id: "v1", name: "movie1.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 1000, thumbnail_link: "https://cdn.mypikpak.com/t1.jpg", dhash: null },
    { id: "v2", name: "movie2.mkv", mime_type: "", file_extension: "mkv", size: 1200, thumbnail_link: "https://cdn.mypikpak.com/t2.jpg", dhash: null },
    { id: "v3", name: "broken.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 1300, thumbnail_link: "https://cdn.mypikpak.com/404.jpg", dhash: null },
    { id: "v4", name: "movie4.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 1400, thumbnail_link: "https://cdn.mypikpak.com/t4.jpg", dhash: null },
    { id: "v5", name: "movie5.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 1500, thumbnail_link: "https://cdn.mypikpak.com/t5.jpg", dhash: null },
    { id: "cached", name: "done.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 900, thumbnail_link: "https://cdn.mypikpak.com/done.jpg", dhash: "1122334455667788" },
    { id: "doc1", name: "notes.pdf", mime_type: "application/pdf", file_extension: "pdf", size: 100, thumbnail_link: "https://cdn.mypikpak.com/pdf.jpg", dhash: null },
    { id: "nothumb", name: "empty.mp4", mime_type: "video/mp4", file_extension: "mp4", size: 500, thumbnail_link: "", dhash: null },
  ];
  await db.upsertFiles(seedFiles);

  // Reject non-HTTPS thumbnail URLs immediately
  await assert.rejects(() =>
    fetchThumbnailBlobViaGM({
      url: "http://insecure.example.com/a.jpg",
      gmRequestFn: () => {},
    })
  );

  let inFlight = 0;
  let peakInFlight = 0;
  const gmCalls = [];

  const gmRequestFn = (opts) => {
    gmCalls.push(opts);
    assert.equal(opts.method, "GET");
    assert.equal(opts.responseType, "blob");
    assert.equal(opts.anonymous, true);
    assert.equal(opts.headers, undefined, "GM_xmlhttpRequest must NEVER send auth or custom headers");
    assert.ok(opts.url.startsWith("https://"));

    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;

    const timer = setTimeout(() => {
      inFlight -= 1;
      if (opts.url.includes("404.jpg")) {
        opts.onload({ status: 404, response: null });
      } else {
        opts.onload({ status: 200, response: { size: 128, tag: opts.url } });
      }
    }, 10);

    return { abort: () => clearTimeout(timer) };
  };

  const hashMap = new Map([
    ["https://cdn.mypikpak.com/t1.jpg", "1234567890abcdef"],
    ["https://cdn.mypikpak.com/t2.jpg", "2234567890abcdef"],
    ["https://cdn.mypikpak.com/t4.jpg", "4234567890abcdef"],
    ["https://cdn.mypikpak.com/t5.jpg", "5234567890abcdef"],
  ]);

  const hasher = createThumbnailHasher({
    files: await db.getAllFiles(),
    concurrency: 99, // Must be clamped to 3
    flushBatchSize: 2,
    gmRequestFn,
    decodeBlobFn: async (blob) => hashMap.get(blob.tag),
    onHashBatch: async (batch) => {
      await db.updateFileDHashes(batch);
    },
  });

  assert.equal(hasher.concurrency, 3);
  const res = await hasher.run();
  assert.equal(res.cancelled, false);
  assert.equal(res.hashed, 4);
  assert.equal(res.cached, 1);
  assert.equal(res.skipped, 2); // doc1 + nothumb
  assert.equal(res.failed, 1); // v3 (404)
  assert.ok(peakInFlight <= 3, `Expected peakInFlight <= 3, got ${peakInFlight}`);
  assert.equal(gmCalls.length, 5);

  // Verify incremental persistence into cache DB (all other fields untouched)
  const stored = await db.getAllFiles();
  const v1 = stored.find((f) => f.id === "v1");
  assert.equal(v1.dhash, "1234567890abcdef");
  assert.equal(v1.size, 1000);
  assert.equal(stored.find((f) => f.id === "cached").dhash, "1122334455667788");

  // Repeat run skips all 5 already-hashed videos and only retries the failed v3
  const secondCalls = [];
  const hasher2 = createThumbnailHasher({
    files: stored,
    gmRequestFn: (opts) => {
      secondCalls.push(opts.url);
      opts.onload({ status: 404, response: null });
    },
    decodeBlobFn: async () => "aaaaaaaaaaaaaaaa",
  });
  const res2 = await hasher2.run();
  assert.equal(res2.cached, 5);
  assert.equal(res2.totalEligible, 1);
  assert.deepEqual(secondCalls, ["https://cdn.mypikpak.com/404.jpg"]);
});

test("fetchFileDetail calls GET /drive/v1/files/<id> and extracts only valid https:// stream URLs", async () => {
  const extracted = extractPreviewStreamUrls({
    thumbnail_link: "https://thumb.mypikpak.com/large.jpg",
    medias: [
      { media_name: "bad", link: { url: "http://insecure.example.com/v.mp4" } },
      { media_name: "xss", link: { url: "javascript:alert(1)" } },
      { media_name: "hls", mime_type: "application/x-mpegURL", link: { url: "https://cdn.mypikpak.com/stream.m3u8" } },
      { media_name: "orig", mime_type: "video/mp4", link: { url: "https://cdn.mypikpak.com/video.mp4" } },
    ],
    web_content_link: "https://dl.mypikpak.com/fallback.mp4",
  });

  // Prefers valid https:// video/mp4 over hls/fallback and strips non-https schemes
  assert.equal(extracted.streamUrl, "https://cdn.mypikpak.com/video.mp4");
  assert.deepEqual(extracted.streams, [
    "https://cdn.mypikpak.com/video.mp4",
    "https://cdn.mypikpak.com/stream.m3u8",
    "https://dl.mypikpak.com/fallback.mp4",
  ]);
  assert.equal(extracted.thumbnailUrl, "https://thumb.mypikpak.com/large.jpg");

  // Graceful fallback when no playable stream exists
  const emptyStreams = extractPreviewStreamUrls({
    thumbnail_link: "http://not-https.example.com/t.jpg",
    medias: [{ link: { url: "data:video/mp4;base64,AAA" } }],
  });
  assert.equal(emptyStreams.streamUrl, "");
  assert.equal(emptyStreams.thumbnailUrl, "");

  // Rejects non-allowlisted apiBase
  await assert.rejects(() =>
    fetchFileDetail({
      apiBase: "https://evil.example.com",
      fileId: "f-1",
      fetchFn: async () => ({}),
    })
  );

  // Full fetchFileDetail call hits GET /drive/v1/files/<id> with dynamic auth headers
  const storage = makeStorage({
    credentials_1: JSON.stringify({ access_token: "tok-preview", token_type: "Bearer" }),
    captcha_1: JSON.stringify({ captcha_token: "cap-preview" }),
  });

  let requestedUrl = "";
  let requestedMethod = "";
  let seenAuth = "";

  const detail = await fetchFileDetail({
    apiBase: "https://api-drive.mypikpak.com",
    fileId: "vid/123",
    getLocalStorage: () => storage,
    getSessionStorage: () => null,
    fetchFn: async (url, init) => {
      requestedUrl = url;
      requestedMethod = init.method;
      seenAuth = init.headers.Authorization;
      return {
        ok: true,
        status: 200,
        headers: {},
        async json() {
          return {
            id: "vid/123",
            name: "sample.mp4",
            size: "98765",
            video_media_metadata: { duration: 42, width: 1280, height: 720 },
            web_content_link: "https://dl.mypikpak.com/sample.mp4",
            thumbnail_link: "https://thumb.mypikpak.com/sample.jpg",
          };
        },
      };
    },
  });

  assert.equal(requestedMethod, "GET");
  assert.equal(requestedUrl, "https://api-drive.mypikpak.com/drive/v1/files/vid%2F123");
  assert.equal(seenAuth, "Bearer tok-preview");
  assert.equal(detail.streamUrl, "https://dl.mypikpak.com/sample.mp4");
  assert.equal(detail.file.duration, 42);
  assert.equal(detail.file.width, 1280);
});

test("duration-windowed visual grouping scales cleanly across 2,500+ videos", () => {
  const bigLibrary = [];
  const mask64 = 0xffffffffffffffffn;
  for (let i = 0; i < 2500; i += 1) {
    // SplitMix64 mixer -> well-distributed 64-bit hashes with ~32-bit pairwise distance
    let z = (BigInt(i + 1) * 0x9e3779b97f4a7c15n) & mask64;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & mask64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & mask64;
    z = (z ^ (z >> 31n)) & mask64;
    const hex = z.toString(16).padStart(16, "0");
    bigLibrary.push({
      id: `lib-${i}`,
      name: `vid_${i}.mp4`,
      size: 10_000 + i,
      hash: `h-${i}`,
      duration: 10 + i * 4,
      dhash: hex,
    });
  }
  // Inject one true visual duplicate pair within 5% duration window
  bigLibrary.push({
    id: "dup-pair-b",
    name: "vid_500_reencode.mp4",
    size: 5_000,
    hash: "h-reencode",
    duration: bigLibrary[500].duration + 3,
    dhash: bigLibrary[500].dhash,
  });

  const t0 = Date.now();
  const groups = groupVisualDuplicates(bigLibrary, { preset: "balanced", durationGuard: true });
  const elapsed = Date.now() - t0;

  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].items.map((f) => f.id).sort(), ["dup-pair-b", "lib-500"]);
  assert.ok(elapsed < 1000, `Expected duration-windowed 2500-video clustering < 1000ms, took ${elapsed}ms`);
});

test("static v2.3.0 bundle enforces @version 2.3.0, GET-only anonymous GM_xmlhttpRequest with zero auth headers, zero innerHTML, zero batchDelete", () => {
  const distPath = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");
  assert.ok(fs.existsSync(distPath), "dist/pikpak-dedupe-helper.user.js must exist");
  const distSrc = fs.readFileSync(distPath, "utf8");

  assert.match(distSrc, /^\/\/ @version\s+2\.3\.0$/m);
  assert.match(distSrc, /^\/\/ @grant\s+GM_xmlhttpRequest$/m);
  assert.match(distSrc, /^\/\/ @connect\s+\*$/m);
  assert.doesNotMatch(distSrc, /innerHTML/);
  assert.doesNotMatch(distSrc, /batchDelete/);

  // Inspect fetchThumbnailBlobViaGM block to guarantee GET + blob + anonymous + zero auth headers
  const gmFnMatch = /function fetchThumbnailBlobViaGM\([\s\S]*?(?=\n  function createOffscreenCanvas9x8)/m.exec(distSrc);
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
