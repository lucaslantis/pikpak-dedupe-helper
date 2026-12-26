import {
  resolveApiBase,
  detectCurrentFolderId,
  createCrawler,
  createActionController,
  findOrCreateQuarantineFolder,
  batchMoveFiles,
  batchTrashFiles,
  isFolderLiveEmpty,
  findEmptyFolderIds,
  listFolderChildrenLive,
  scanEmptyFoldersLive,
  undoMoveReceipt,
  fetchFileDetail,
  DEFAULT_BATCH_CHUNK_SIZE,
  DEFAULT_QUARANTINE_FOLDER_NAME,
} from "./api.js";
import {
  createCacheDb,
  buildCacheExport,
  validateAndParseCacheImport,
  buildMoveReceipt,
  filterReceiptToMovedIds,
} from "./cache-db.js";
import { createThumbnailHasher, groupVisualDuplicates } from "./dedupe-dhash.js";
import {
  getExactContentKey,
  normalizeFolderPath,
  normalizeProtectedFolderPrefix,
  normalizeProtectedFolders,
  extractItemFolderPath,
  isPathProtected,
  validateFolderMergeTargets,
  buildFolderMergePlan,
  areFolderMergePlansEqual,
  buildBatchExactBPlan,
  findEmptyFolderCandidates,
} from "./dedupe-folders.js";
import {
  detectDuplicateGroups,
  computeGroupDismissKey,
  getGroupMemberIds,
  toDismissedKeySet,
  filterDismissedGroups,
  computeDeduplicatedRecoverableBytes,
  sortDuplicateItems,
  filterDuplicateGroups,
  filterFolderGroups,
  sliceGroupWindow,
  DEFAULT_GROUP_PAGE_SIZE,
  formatByteSize,
} from "./dedupe-engine.js";
import { createSelectionManager } from "./selection.js";
import { createShadowUI } from "./ui-shadow.js";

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
export function validateTrashFolderTarget(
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
export function collectEmptyFolderCandidates(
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
export async function trashVerifiedEmptyFolders({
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
export async function executeTrashEmptyFoldersLive({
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
export async function executeFolderMergeLive({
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
export async function executeBatchExactBLive({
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

export function initApp() {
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
