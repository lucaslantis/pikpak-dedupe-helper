import { isPathProtected } from "./dedupe-folders.js";

export const KEEP_ONE_RULES = [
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

export function chooseKeeperItem(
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
export function applyKeepOneSelection(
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

export function selectFilesByFolder(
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

export function invertGroupSelection(groups, selectedSet, { protectedFolders = [] } = {}) {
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
export function selectFolderOverlapCopies(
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

  // O(1) Guard 2: index only groups containing at least one target ID and precompute unselected counts
  const groupsByItemId = new Map();
  const unselectedCountByGroup = new Map();
  for (const g of Array.isArray(allGroups) ? allGroups : []) {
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

    let unselectedCount = 0;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!it || !it.id) continue;
      if (!selectedSet.has(it.id)) {
        unselectedCount += 1;
      }
      if (targetIdSet.has(it.id)) {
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
      if (selectedSet.delete(item.id)) {
        const protGroups = groupsByItemId.get(item.id);
        if (protGroups) {
          for (let i = 0; i < protGroups.length; i += 1) {
            const g = protGroups[i];
            unselectedCountByGroup.set(g, (unselectedCountByGroup.get(g) || 0) + 1);
          }
        }
        if (counterpartIdToHash.has(item.id)) {
          const ch = counterpartIdToHash.get(item.id);
          unselectedCounterpartCountByHash.set(
            ch,
            (unselectedCounterpartCountByHash.get(ch) || 0) + 1
          );
        }
      }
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

export function deselectProtectedItems(files, selectedSet, protectedFolders = []) {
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
 * Refuses any batchMove or batchTrash if EVERY file in any duplicate group is selected.
 */
export function checkAllCopiesLock(groups, selectedSet) {
  const offendingGroupKeys = [];
  const selectedItemMap = new Map();
  const knownItemIds = new Set();

  for (const group of Array.isArray(groups) ? groups : []) {
    const items = Array.isArray(group.items) ? group.items : [];
    if (items.length === 0) continue;

    let selectedInGroup = 0;
    for (const item of items) {
      knownItemIds.add(item.id);
      if (selectedSet.has(item.id)) {
        selectedInGroup += 1;
        if (!selectedItemMap.has(item.id)) {
          selectedItemMap.set(item.id, item);
        }
      }
    }

    if (selectedInGroup === items.length) {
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

export function createSelectionManager() {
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
