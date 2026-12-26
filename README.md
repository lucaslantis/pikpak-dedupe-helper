# PikPak Smart Video Deduplicator (`v2.4.0`)

A Tampermonkey userscript for PikPak Web (`mypikpak.com`, `mypikpak.net`, `pikpak.me`) that scans your drive into a local IndexedDB cache, detects duplicate videos across **4 matching tiers + Folder-Level Overlap**, scans & cleans **Empty Folders** live, protects whitelisted folders, previews videos inline, and safely cleans up confirmed duplicates via **Folder Merge**, **Batch Clean 100% Folder B**, **Quarantine + 1-Click Undo**, or **Move to Trash**.

> **Install target (v2.4.0)**: [`dist/pikpak-dedupe-helper.user.js`](dist/pikpak-dedupe-helper.user.js)  
> *(The legacy v1 script remains preserved untouched at `pikpak-dedupe-helper.user.js`.)*

---

## Install (`v2.4.0`)

1. Install the **Tampermonkey** browser extension.
2. Open Tampermonkey Dashboard → **Create a new script**.
3. Copy the full contents of **`dist/pikpak-dedupe-helper.user.js`**, paste it in, and save (`Ctrl+S`).
4. Open `https://mypikpak.com`, `https://mypikpak.net`, or `https://pikpak.me` while signed in.
5. Click the floating **PikPak Dedupe** button in the bottom-right corner.

---

## Detection Tiers & Folder-Level Overlap

The deduplication engine runs locally on your cached IndexedDB file index (with **Strict**, **Balanced**, and **Loose** presets and deduplicated recoverable-GB header stats):

1. **Tier 1 — Exact (`Exact T1`)**: Identical non-empty GCID `hash` + exact byte `size`. Exact clones collapse to 1 canonical representative before fuzzy tiers so downstream groups stay clean.
2. **Tier 2 — Visual Thumbnail dHash (`Visual (dHash)`)**: On-demand 64-bit `9×8` perceptual difference hashing over video thumbnails (concurrency capped at 3, cached incrementally in IndexedDB). Uses anchor-only Hamming distance clustering (Strict `≤ 4`, Balanced `≤ 7`, Loose `≤ 10`, or custom slider) with a duration proximity guard (`±5s` or `5%`) and blank-frame rejection.
3. **Tier 3 — Duration (`Duration T3`)**: Bounded-span video duration matching (`±1s` / `±2s` / `±3s`) without transitive chaining, plus size-ratio sanity checks.
4. **Tier 4 — Normalized Name (`Name T4`)**: Strips resolution/codec/Telegram tags and `(1)`/`copy` suffixes with anchor clustering and an episode/part sequence guard (so `S01E01` never groups with `S01E02`).
5. **Folder-Level Overlap (`Folders` tab)**: Compares folders (with `≥ 2` hashed files, excluding `/_Duplicates_Review/` and parent/subfolder pairs) using **Jaccard similarity** (`|A ∩ B| / |A ∪ B|`) and **Containment ratio** (`|A ∩ B| / min(|A|, |B|)`). Presets match at Strict `≥ 90%`, Balanced `≥ 75%`, Loose `≥ 60%`, plus an opt-in **Partial (`≥ 25%` containment & `≥ 3` shared `hash + size` matches)** Folder Overlap Sensitivity mode on the **Folders** tab. Folder cards support **Merge B -> A** / **Merge A -> B** (live-verified direct-child merge that moves unique files to target, quarantines verified shared duplicates, leaves filename conflicts and subfolders untouched, and records everything in one **1-Click Undo** receipt), **Select shared copies in Folder A / B**, and guarded **Trash Folder A / B**. The Folders toolbar also includes **Batch 100% Folder B (N)** with anti-chain keeper pinning, scope/exactness toggles, Pause/Cancel controls, and two live-verified modes: **Merge / Quarantine B -> A (Undoable)** (combined 1-Click Undo receipt) or **Trash Whole Folder B (Fast — live-verified 100% & subfolder-free only)**.

Large libraries (10,000+ files/groups) are automatically paginated into **40-group windows** with Prev/Next controls so the Shadow DOM stays fast and responsive, including on narrow/mobile screens (`≤ 720px`).

---

## Safe Cleanup: Quarantine, 1-Click Undo & Trash

- **No permanent delete**: `batchDelete` is never used anywhere in the codebase.
- **Hard All-Copies Deletion Lock**: Refuses to Quarantine or Trash if *every* copy in any duplicate group is selected, highlighting offending groups in red inside the confirmation modal.
- **Smart Keep-1 Selector**: Defaults to Tier 1 Exact matches (`Keep Largest`, `Keep Oldest`, `Keep Newest`, `Keep Shortest Path`, `Keep Preferred Folder`). Fuzzy tiers are only auto-selected if you explicitly switch to that tab and click **Auto-Select Active Tab**.
- **Quarantine (`/_Duplicates_Review/`) + 1-Click Undo**:
  1. Click **Quarantine (`_Duplicates_Review`)** to move selected files into a root `/_Duplicates_Review` folder via chunked `batchMove` (50 IDs/chunk with 429/5xx exponential backoff).
  2. Every move saves a progressive **Move Receipt** in IndexedDB (`receipts` store) recording each file's `original_parent_id` and `original_path`. Automatic `move_<timestamp>.json` download is opt-in via **Auto-download Receipt JSON** (OFF by default); the manual **Download Receipt** button works anytime.
  3. Quarantined files are automatically excluded from duplicate detection until reviewed.
  4. Click **1-Click Undo Move** anytime to restore quarantined files back to their original folders (HTTP 404 deleted-folder resilient).
- **Check Empty Folders (Live Scanner & Cleaner)**: Click **Check Empty Folders** in the Scan/Tools bar to live-scan the selected scope (`filters={"trashed":{"eq":false}}`, counting pending/downloading items as non-empty). Detects leaf empty folders and empty folder trees (`Topmost empty folders only` ON by default), excludes root/quarantine/protected folders and any folder containing a protected subfolder, supports per-row **Protect**, and live-verifies every selected folder (including recursive subtree checks) immediately before moving to PikPak Trash.
- **Move to Trash**: Moves confirmed duplicates to PikPak Trash (`POST /drive/v1/files:batchTrash`, 50 IDs/chunk, recoverable from Trash).
- **Quick Video Preview**: Click any thumbnail or **Preview** button to fetch an on-demand signed HTTPS stream via `GET /drive/v1/files/<id>` inside the modal (with a **Retry Stream** button if a signed link expires or fails to play).

---

## Protected Folders Whitelist

Use Protected Folders to lock important directories (such as `/Favorites` or `/Archive/Keep`) against accidental selection:

1. Click **Protected Folders (N)** in the review toolbar to open the manager panel, type a folder path prefix (e.g., `/Favorites`), and click **Add Protected Folder** — or click **Protect Folder** directly on any duplicate row or folder-overlap card.
2. Protected prefixes are stored persistently in IndexedDB (`meta.protectedFolders`) and included in JSON cache exports/imports.
3. Prefix matching is **path-segment-safe**: `/Fav` protects `/Fav/clip.mp4` and `/Fav/sub/a.mp4`, and **never** accidentally matches `/Favorites/clip.mp4`. Bare root `/` is rejected so you cannot accidentally lock your entire drive.
4. **Hard enforcement**: Keep-1 (always retains the protected copy), Select by Folder, Invert Selection, and Folder Overlap selection will never select files inside protected folders, and protected rows display a green `PROTECTED` badge with disabled checkboxes.

---

## Security & Privacy Model

- **PikPak API calls**: Exclusively via `fetch()` restricted to PikPak's `ALLOWED_API_HOSTS` (`api-drive.mypikpak.com`, `api-drive.mypikpak.net`, `api-drive.pikpak.me`), re-reading auth/captcha tokens from `localStorage` before every request.
- **Thumbnail dHash fetching**: Isolated strictly to `GM_xmlhttpRequest` (`GET`, `responseType: "blob"`, `anonymous: true`, **zero auth headers**, validated `https://` URLs only).
- **Zero `innerHTML`**: Entire Shadow DOM UI is built via `document.createElement` and `textContent`.

---

## DevTools Troubleshooting

If scanning, previewing, or cleanup stops working after a PikPak Web update, open browser DevTools (`F12`):

1. **Auth & Captcha Headers (`Application` → `Local Storage`)**:
   - `credentials*` — JSON containing `access_token` (and optional `token_type`, default `Bearer`).
   - `captcha*` — rotating token (~5 min TTL); the script picks the freshest non-expired entry for `x-captcha-token`. If PikPak challenges your session (`401` / captcha error), the script pauses automatically — interact with PikPak in another tab and click **Refresh PikPak session / retry**.
   - `deviceid` / `x-device-id` and optional `x-client-id`.
2. **API Endpoints (`Network` → `Fetch/XHR`)**:
   - **List files**: `GET https://api-drive.<domain>/drive/v1/files` (`limit=100`, `thumbnail_size=SIZE_MEDIUM`, `filters={"phase":{"eq":"PHASE_TYPE_COMPLETE"},"trashed":{"eq":false}}`, `parent_id`, `page_token`).
   - **File detail / preview**: `GET https://api-drive.<domain>/drive/v1/files/<id>`.
   - **Create quarantine folder**: `POST https://api-drive.<domain>/drive/v1/files` (`kind: "drive#folder"`).
   - **Quarantine / Undo move**: `POST https://api-drive.<domain>/drive/v1/files:batchMove` (`{ ids, to: { parent_id } }`).
   - **Move to Trash**: `POST https://api-drive.<domain>/drive/v1/files:batchTrash` (`{ ids }`).
3. **Preview stream expired / won't play**: Signed PikPak stream URLs expire quickly or may use codecs your browser cannot decode natively (e.g., MKV/HEVC). Click **Retry Stream** in the preview modal or **Open Folder** to open the file in PikPak Web.
4. **IndexedDB blocked**: If you see an IndexedDB upgrade/blocked warning, close other open PikPak tabs and reload.

---

## Local Development & Verification

Requires Node.js (zero npm dependencies):

```bash
npm run build
npm run check
npm test
```
