# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4 + v2.1).
- **Stage**: **v2.2.0** complete — live-verified Folder Merge (`B -> A` / `A -> B`) + `Partial` folder-overlap mode shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.2.0`, 8 modules, 355,685 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 59/59 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 18 including mock-DOM boot, 10.5k scale, 2.5k folder-overlap, page-scoped T1, empty-folder trash, exact-backup-aware fuzzy lock, folder-trash guard, Partial mode & live-verified Folder Merge tests).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety, Not a Duplicate & troubleshooting).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- Shipped v2.2.0: opt-in `Partial` folder-overlap mode (`>=25%` containment, `>=3` shared `hash+size`) and live-verified `Merge B -> A` / `Merge A -> B` with unified progressive Undo receipt, conflict/subfolder preservation, and optional live-verified empty-source trash.

## Dead Ends & Gotchas
- M4 UI boot crash: relying only on `node --check` + pure unit tests missed dropped `ui-shadow.js` setters -> automated headless mock-DOM boot test in `tests/milestone4.test.mjs` now executes `dist/pikpak-dedupe-helper.user.js` directly.
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **v2.2.0 Folder Merge & Partial Mode (2026-12-26)**: Live-verified `Merge B->A`/`A->B`, `Partial` (`>=25%`, `>=3`) selector, unified progressive Undo receipt, conflict/subfolder safety; 355,685 B, 59/59 pass.
- **v2.1.0 Folder Overlap Lock & Trash A/B (2026-12-26)**: Exact-backup-aware fuzzy lock, protected canonical rep, Select Folder A, guarded Trash Folder A/B modal; 303,737 B, 56/56 pass.
- **v2.1.0 Trash Empty Folders (2026-12-26)**: Opt-in checkbox, live `isFolderLiveEmpty`/`findEmptyFolderIds`, `trashVerifiedEmptyFolders` guardrails; 291,031 B, 54/54 pass.
- **v2.1.0 Page-Scoped T1 Select (2026-12-26)**: Added `Auto-Select T1 (This Page)` button & `currentPageOnly` handler (40-group page slice, Folders-tab guard); 278,949 B, 53/53 pass.
- **v2.1.0 Folder-Overlap Fix (2026-12-26)**: O(1) `selectFolderOverlapCopies` guards/indexing, active-tab-only `renderReviewState`, O(1) `renderFolderCard`; 2.5k bench 6.6ms, 52/52 pass.

## Exact Next Steps
1. Update Tampermonkey from GitHub Raw `dist/pikpak-dedupe-helper.user.js` (v2.2.0).
2. Smoke-test live on `mypikpak.com` (Folders tab Partial mode, Merge B->A preview/execution, 1-Click Undo).
