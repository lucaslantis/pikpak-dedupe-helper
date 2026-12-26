export const FOLDER_OVERLAP_THRESHOLDS = {
  strict: 0.9,
  balanced: 0.75,
  loose: 0.6,
};

export const FOLDER_PARTIAL_MODE = {
  minContainment: 0.25,
  minSharedCount: 3,
};

/**
 * Returns canonical "hash::size" key for exact content matching, or "" if
 * hash is empty or size is invalid.
 */
export function getExactContentKey(file) {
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
export function validateFolderMergeTargets(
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
export function buildFolderMergePlan({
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
export function areFolderMergePlansEqual(planA, planB) {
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
export function buildBatchExactBPlan(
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
export function findEmptyFolderCandidates(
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
