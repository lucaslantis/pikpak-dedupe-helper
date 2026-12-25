# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4 + v2.1).
- **Stage**: **v2.1.0** complete — persistent "Not a Duplicate" (Dismiss Group) + headless mock-DOM boot test shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.1.0`, 8 modules, 303,737 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 56/56 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 15 including mock-DOM boot, 10.5k scale, 2.5k folder-overlap, page-scoped T1, empty-folder trash, exact-backup-aware fuzzy lock & folder-trash guard tests).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety, Not a Duplicate & troubleshooting).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- Fixed cross-tier All-Copies Lock false positives on Folder Overlap selection (exact-backup-aware fuzzy lock + protected canonical preference) and added Folder A selection plus confirmation-guarded whole-folder Trash A/B actions.

## Dead Ends & Gotchas
- M4 UI boot crash: relying only on `node --check` + pure unit tests missed dropped `ui-shadow.js` setters -> automated headless mock-DOM boot test in `tests/milestone4.test.mjs` now executes `dist/pikpak-dedupe-helper.user.js` directly.
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **v2.1.0 Folder Overlap Lock & Trash A/B (2026-12-26)**: Exact-backup-aware fuzzy lock, protected canonical rep, Select Folder A, guarded Trash Folder A/B modal; 303,737 B, 56/56 pass.
- **v2.1.0 Trash Empty Folders (2026-12-26)**: Opt-in checkbox, live `isFolderLiveEmpty`/`findEmptyFolderIds`, `trashVerifiedEmptyFolders` guardrails; 291,031 B, 54/54 pass.
- **v2.1.0 Page-Scoped T1 Select (2026-12-26)**: Added `Auto-Select T1 (This Page)` button & `currentPageOnly` handler (40-group page slice, Folders-tab guard); 278,949 B, 53/53 pass.
- **v2.1.0 Folder-Overlap Fix (2026-12-26)**: O(1) `selectFolderOverlapCopies` guards/indexing, active-tab-only `renderReviewState`, O(1) `renderFolderCard`; 2.5k bench 6.6ms, 52/52 pass.
- **v2.1.0 Perf/OOM Fix (2026-12-26)**: Banded `Int32Array` Levenshtein, Tier 4/folder caps, in-memory post-action updates, instant Dismiss, & throttled hashing; 70.6k benchmark 694ms, 51/51 pass.

## Exact Next Steps
1. Update Tampermonkey from GitHub Raw `dist/pikpak-dedupe-helper.user.js` (v2.1.0).
2. Smoke-test live on `mypikpak.com` (scan, dHash, Folders tab, Protected Folders, Not a Duplicate / Dismissed restore, Quarantine + 1-Click Undo).
