# PikPak Smart Video Deduplicator (`v2.4.0`) — User Manual

A quick, practical guide to installing, scanning, reviewing, and safely cleaning duplicate videos on PikPak Web (`mypikpak.com`, `mypikpak.net`, `pikpak.me`).

---

## 1. Quick Install

1. Install the **Tampermonkey** extension in Chrome, Edge, Firefox, or Brave.
2. **Chrome / Edge check (required for MV3):** Open `chrome://extensions` (or `edge://extensions`) → open Tampermonkey **Details** → enable **Allow User Scripts** (or toggle **Developer mode** on if your browser requires it).
3. Open the 1-click GitHub Raw install URL:
   - https://raw.githubusercontent.com/lucaslantis/pikpak-dedupe-helper/main/dist/pikpak-dedupe-helper.user.js
4. Click **Install** in the Tampermonkey prompt. *(Fallback: open Tampermonkey Dashboard → **Create a new script**, paste `dist/pikpak-dedupe-helper.user.js`, and press `Ctrl+S`.)*
5. Sign in to `https://mypikpak.com`, `https://mypikpak.net`, or `https://pikpak.me`.
6. Click the floating **PikPak Dedupe** button in the bottom-right corner to open **PikPak Smart Dedupe v2.4**.

> **Note:** On first visual thumbnail scan, Tampermonkey may ask permission for `@connect *` so the script can read PikPak thumbnail CDN images anonymously (zero auth headers sent).

---

## 2. First-Run Safe Workflow

Follow this order on your first run to keep things fast and reversible:

1. **Test on one folder first:**
   - Open a small test folder in PikPak Web (it auto-populates **Folder ID** when possible).
   - Set **Scan Scope** to **Current Folder (upsert)** (or **Selected Folder (upsert)** with a pasted ID).
   - Keep defaults **3 workers (default)** and **200** ms **Delay (ms)**, then click **Start Scan**.
   - Check the counters (**Folders Scanned**, **Folders Queued**, **Files Found**, **Dup Groups**) and header badge **Cached: N files**.
2. **Scan your full drive:**
   - Switch **Scan Scope** to **Full Drive (replaces cache)** and click **Start Scan**.
   - Use **Pause**, **Resume**, or **Cancel** anytime. Click **Hide Scan/Cache** after scanning to give more room to review results.
3. **Back up and reuse the IndexedDB cache (`PikPakDedupeCacheDB`):**
   - Your file index, computed thumbnail dHashes, **Protected Folders**, **Dismissed** groups, and move receipts are saved locally in your browser's IndexedDB.
   - Click **Export JSON** after a full scan to save a local backup (preserves `dhash` values, protected folders, and dismissed groups).
   - Click **Import JSON** later to reload a snapshot without re-crawling PikPak.
   - Incremental **Current Folder (upsert)** / **Selected Folder (upsert)** scans preserve cached `dhash` values for unchanged files; **Full Drive (replaces cache)** and **Clear Cache** wipe the cached file index.

---

## 3. Detection Tiers, Folders Tab & Presets

Exact matches (**Exact T1**) are collapsed to a single representative before fuzzy tiers run, keeping downstream tabs clean. Results paginate at **40 groups per page** (**← Prev** / **Next →**). Use **Keyword**, **Min Size (MB)**, **Folder Filter**, and **Per-Group Sort** (`Sort items: Size`, `Date`, `Path`, `Name`) to narrow results.

### Tabs Overview

| Tab | How It Matches | Key Safeguards |
| --- | --- | --- |
| **All** | Shows all file-level duplicate groups across T1–T4 together. | **Auto-Select Active Tab** still defaults to **Exact T1** here so fuzzy matches are never auto-checked by accident. |
| **Exact T1** | Identical non-empty GCID `hash` and exact byte `size`. | Highest confidence; safe starting point for Keep-1 cleanup. |
| **Visual (dHash)** | Compares 64-bit `9×8` thumbnail perceptual hashes after you click **Hash Video Thumbnails**. | Anchor-only Hamming clustering, blank-frame rejection, incremental IndexedDB caching, and optional **Duration guard (±5s / 5%)**. Use **Max dHash Distance** slider to tune live. |
| **Duration T3** | Matches videos with nearly identical duration plus size-ratio checks. | Bounded-span grouping (no transitive chaining across unrelated lengths). |
| **Name T4** | Strips resolution/codec/noise tags and `(1)`/`copy` suffixes, then anchor-clusters names. | Episode/part sequence guard prevents `S01E01` from grouping with `S01E02`. |
| **Folders** | Finds folder pairs sharing duplicate files using **Jaccard** (`\|A ∩ B\| / \|A ∪ B\|`) and **Containment** (`\|A ∩ B\| / min(\|A\|, \|B\|)`). | Requires ≥ 2 hashed files per folder; excludes `/_Duplicates_Review/` and parent/subfolder pairs. Includes a **Folder Overlap Sensitivity** selector (`Preset (default)` / `Partial (>=25%, >=3 shared)`), live-verified **Merge B -> A** / **Merge A -> B**, **Select shared copies in Folder A / B**, and guarded **Trash Folder A / B**. |

### Presets: When to Use Each

| Preset | Thresholds (`Duration` / `dHash` / `Folders`) | Best For |
| --- | --- | --- |
| **Strict (±1s / ≤4 bits / ≥90%)** | ±1s • ≤4 bits • ≥90% overlap | Safest cleanup pass with minimal false positives; best for quick sweeps on huge libraries. |
| **Balanced (±2s / ≤7 bits / ≥75%)** *(default)* | ±2s • ≤7 bits • ≥75% overlap | Everyday deduplication; catches re-encodes, renamed files, and near-mirror folders. |
| **Loose (±3s / ≤10 bits / ≥60%)** | ±3s • ≤10 bits • ≥60% overlap | Manual detective work when hunting heavily re-encoded clips or partially copied folders. **Always review visually before moving.** |

> **Tip:** To run visual matching, click **Hash Video Thumbnails** inside the review card (supports **Pause**, **Resume**, and **Cancel**). Keep **Duration guard (±5s / 5%)** checked unless you intentionally want to compare clips of different lengths.

---

## 4. Smart Selection & Safety Guardrails

### Keep-1 Rules

Choose a rule from the dropdown before clicking **Auto-Select Exact (T1)** or **Auto-Select Active Tab**:

| Rule | Keeps |
| --- | --- |
| **Keep Largest** | Biggest file size in bytes (highest bitrate/quality). |
| **Keep Oldest** | Earliest created/modified timestamp. |
| **Keep Newest** | Most recent created/modified timestamp. |
| **Keep Shortest Path** | Shortest full path (breaks ties by shallowest folder depth). |
| **Keep Preferred Folder** | Copy matching the path typed in **Preferred folder (for Keep Preferred Folder)**. |

- **Auto-Select Exact (T1)** always targets **Exact T1** groups regardless of active tab.
- **Auto-Select Active Tab** targets **Exact T1** when on **All** or **Folders**; it only selects **Visual (dHash)**, **Duration T3**, or **Name T4** when you explicitly switch to that tab first.
- Other helpers: **Select by Folder** (uses **Folder Filter** text), **Invert**, **Clear Selection**, and **Select shared copies in Folder B (N)** on folder cards.

### Protected Folders Whitelist

- Click **Protected Folders (N)** to open the whitelist panel, enter a prefix (e.g. `/Favorites` or `/Archive/Keep`), and click **Add Protected Folder** — or click **Protect Folder** on any file row (**Protect Folder A** / **Protect Folder B** on folder cards).
- Matching is **segment-safe** (`/Fav` protects `/Fav/a.mp4` and `/Fav/sub/b.mp4`, never `/Favorites/c.mp4`). Bare root `/` is rejected so you cannot lock the entire drive.
- Protected items show a green **PROTECTED** badge with disabled checkboxes and are **never** selected by Keep-1, **Select by Folder**, **Invert**, or **Folders** overlap selection.

### Not a Duplicate (Dismiss Group)

- Click **Not a Duplicate** in the header of any file-group or folder-overlap card to hide false positives across refreshes, preset changes, and rescans (any selected copies in that group are immediately deselected, and recoverable space/counts update automatically).
- Click **Dismissed (N)** next to **Protected Folders (N)** to review hidden groups and bring back individual groups via **Restore** or clear all via **Restore All**. Dismissed groups are persisted in IndexedDB and included in JSON cache exports/imports.

### Hard All-Copies Lock

- If *every* copy in any duplicate group is selected, the confirmation dialog blocks the action, highlights offending cards in red with **ALL COPIES SELECTED (BLOCKED)**, and disables the confirm button until at least one copy is unchecked.

### Safe Folder Merge (`Merge B -> A` / `Merge A -> B`) & Batch 100% Folder B

- On the **Folders** tab, switch **Folder Overlap Sensitivity** to **Partial (>=25%, >=3 shared)** to surface partially overlapping series folders (e.g., Episodes 1–20 vs. Episodes 10–30) without changing your global file preset.
- Click **Merge B -> A** or **Merge A -> B** to preview direct child files classified into **Move to target** (unique files, including unhashed files/subtitles), **Quarantine shared** (exact `hash + size` duplicates), and **Conflicts** (same filename case-insensitively with different content — always left untouched in source, never overwritten or renamed). Subfolders are never moved or trashed.
- Before moving anything, the script re-lists both folders live and aborts for reconfirmation if folder contents changed. Unique files are moved and live-verified in target before any duplicates are quarantined, and both steps share a single **1-Click Undo Move** receipt. If **Trash empty folders after Delete** is checked, the source folder is trashed only when live-verified completely empty (0 files and 0 subfolders).
- **Batch 100% Folder B (N)** (Folders tab toolbar): Processes multiple 100%-contained Folder B copies sequentially with **anti-chain keeper pinning** (prevents 3-folder chains/cycles from deleting all copies), **Scope** (`This Page only` / `All Filtered Folders`), **Exactness** (`100% Contained B` / `100% Identical only`), and **Pause Action** / **Cancel Action** controls:
  - **Merge / Quarantine B -> A (Undoable — recommended)**: Re-lists A & B live, skips pairs with live conflicts, appends all moved/quarantined items across completed pairs into **one combined 1-Click Undo receipt**, and trashes empty Folder B only if **Trash empty folders** is ON and live-verified empty.
  - **Trash Whole Folder B (Fast — live-verified 100% only)**: Re-lists A & B live, automatically skips any Folder B with live subfolders or any live file missing an exact `hash + size` match in A, and trashes only provably 100%-redundant Folder B containers.

### Quarantine vs. Move to Trash (Plus Quick Preview)

| Action | What It Does | Reversibility |
| --- | --- | --- |
| **Quarantine (_Duplicates_Review)** *(recommended first)* | Moves selected files into root `/_Duplicates_Review` via chunked `batchMove` (50 files/chunk) and saves a progressive receipt in IndexedDB. Auto-downloading the backup JSON receipt is opt-in via **Auto-download Receipt JSON** (OFF by default). Quarantined files are excluded from future duplicate detection. | **1-Click Undo Move** restores files to their original folders (even if some folders return HTTP 404). Click **Download Receipt** anytime to save the latest receipt manually. |
| **Move to Trash** | Sends selected files to PikPak Trash via chunked `batchTrash` (50 files/chunk). **No permanent delete (`batchDelete`) exists anywhere in the script.** | Recoverable from PikPak Web Trash until purged. |
| **Check Empty Folders** *(Scan/Tools bar)* | Live-scans the current **Scan Scope** (`Full Drive`, `Current Folder`, or `Selected Folder`) using `trashed: false` (so pending downloads still count as non-empty). Lists leaf empty folders and empty folder trees (`Topmost empty folders only` ON by default) with **Pause/Resume/Cancel**, **Select All / Clear**, and per-row **Protect**. | Re-verifies every selected folder live (including recursive subtree checks) before moving verified-empty folders to PikPak Trash (recoverable from Trash). Root, quarantine, and protected folders (plus parents of protected subfolders) are never marked empty. |

- Click **Cancel Action** to abort an in-progress move or trash batch.
- Click any row thumbnail or **Preview** to inspect metadata and play an on-demand HTTPS stream inside the modal (use **Retry Stream** if a signed link expires, or **Open Folder** to open the file in PikPak Web).

---

## 5. Troubleshooting

| Issue | Likely Cause | Fix |
| --- | --- | --- |
| Floating **PikPak Dedupe** button is missing | Unsupported URL, userscript disabled, or Chrome/Edge **Allow User Scripts** is off. | Confirm you are on `mypikpak.com`, `mypikpak.net`, or `pikpak.me`. In `chrome://extensions` / `edge://extensions` → Tampermonkey **Details**, enable **Allow User Scripts**, confirm the script is toggled ON, and reload. |
| Scan pauses with HTTP `401` / captcha banner | PikPak access token or rotating `captcha*` token (~5 min TTL) expired or challenged. | Interact with PikPak in another tab to refresh your session, then click **Refresh PikPak session / retry** in the amber banner. |
| Slowdown or HTTP `429` rate limits | Too many concurrent folder requests or low request delay. | Let automatic exponential backoff finish, or click **Cancel** and re-run with **2 workers** and **Delay (ms)** raised to `500`–`1000`. |
| Tampermonkey CDN prompt during **Hash Video Thumbnails** | First anonymous cross-origin thumbnail fetch triggered by `@connect *`. | Click **Allow** (or **Always allow domain**) — thumbnail requests use `anonymous: true` with zero auth headers. |
| Quick **Preview** shows thumbnail only or playback error | Signed stream URL expired, non-video file, or browser lacks codec support (e.g., MKV/HEVC). | Click **Retry Stream** to request a fresh signed link, or click **Open Folder** to play directly in PikPak Web. |
| Multi-tab IndexedDB upgrade / blocked warning | Another open PikPak tab is holding an older `PikPakDedupeCacheDB` connection open. | Close all other PikPak tabs, reload the active tab, and re-open **PikPak Dedupe**. |
