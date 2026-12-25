export const FOLDER_OVERLAP_THRESHOLDS = {
  strict: 0.9,
  balanced: 0.75,
  loose: 0.6,
};

/**
 * Normalizes a folder or file path to POSIX forward slashes with a leading slash
 * and no trailing slash (except root "/"). Returns "" for empty input.
 */
export function normalizeFolderPath(rawPath) {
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
export function normalizeProtectedFolderPrefix(rawPath) {
  const norm = normalizeFolderPath(rawPath);
  if (!norm || norm === "/") return "";
  return norm;
}

/**
 * Extracts the normalized parent folder path from a file record or full file path.
 */
export function extractItemFolderPath(itemOrPath) {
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
export function normalizeProtectedFolders(list) {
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
export function isPathProtected(targetPathOrItem, protectedFolders) {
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
export function isAncestorOrDescendantFolder(pathA, pathB) {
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
export function detectFolderDuplicates(
  files,
  {
    preset = "balanced",
    threshold = null,
    quarantineFolderName = "_Duplicates_Review",
    excludeParentIds = [],
  } = {}
) {
  const activeThreshold =
    typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0 && threshold <= 1
      ? threshold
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

    const jaccard = intersectionCount / unionCount;
    const containment = intersectionCount / minSize;
    const score = Math.max(jaccard, containment);

    if (score + 1e-9 < activeThreshold) continue;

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

    const smallerHashSet = primary.hashSet.size <= secondary.hashSet.size ? primary.hashSet : secondary.hashSet;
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
      sharedHashCount: intersectionCount,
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
