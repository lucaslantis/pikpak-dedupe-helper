import { groupVisualDuplicates, DHASH_PRESET_THRESHOLDS } from "./dedupe-dhash.js";
import {
  detectFolderDuplicates,
  FOLDER_OVERLAP_THRESHOLDS,
  isPathProtected,
} from "./dedupe-folders.js";

export const DEFAULT_GROUP_PAGE_SIZE = 40;

export const DEDUPE_PRESETS = {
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

export function normalizeDurationSeconds(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  // PikPak video_media_metadata may occasionally report duration_millis (> 86400s = 24h)
  return num > 86400 ? num / 1000 : num;
}

export function normalizeMediaName(rawName) {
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

export function tokenizeNormalizedName(normalized) {
  if (!normalized) return [];
  return normalized.split(" ").filter(Boolean);
}

/**
 * Extract normalized episode/sequence/number signature from a normalized name.
 * Returns "" if no sequence/number tokens exist, or a canonical key like "s1e2" or "part1".
 */
export function extractSequenceSignature(normalized) {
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

export function computeTokenOverlap(tokensA, tokensB) {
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

export function computeLevenshteinDistance(a, b, maxAllowed = Infinity) {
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

export function computeNameSimilarity(normA, normB, minThreshold = 0) {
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

export function formatByteSize(bytes) {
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

export function formatDurationLabel(durationVal) {
  const sec = normalizeDurationSeconds(durationVal);
  if (sec === null) return "--";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v) => String(v).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function computeDeduplicatedRecoverableBytes(groups, { protectedFolders = [] } = {}) {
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

export function sliceGroupWindow(groups, { page = 1, pageSize = DEFAULT_GROUP_PAGE_SIZE } = {}) {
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

export function computeGroupDismissKey(group) {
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

export function getGroupMemberIds(group) {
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

export function toDismissedKeySet(dismissedGroups) {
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

export function filterDismissedGroups(groups, dismissedGroups) {
  const list = Array.isArray(groups) ? groups : [];
  const keySet = toDismissedKeySet(dismissedGroups);
  if (keySet.size === 0) return list;
  return list.filter((group) => {
    const dismissKey = computeGroupDismissKey(group);
    return !dismissKey || !keySet.has(dismissKey);
  });
}

export function detectDuplicateGroups(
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

export function sortDuplicateItems(items, sortBy = "size") {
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

export function filterDuplicateGroups(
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

export function filterFolderGroups(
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
