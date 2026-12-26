# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4 + v2.1).
- **Stage**: **v2.4.0** complete — opt-in **Auto-download Receipt JSON** (OFF by default) + live-verified **Check Empty Folders** scanner & cleaner shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.4.0`, 8 modules, 433,168 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 66/66 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 25 including mock-DOM boot, 10.5k scale, 2.5k folder-overlap, page-scoped T1, empty-folder trash, exact-backup-aware fuzzy lock, folder-trash guard, Partial mode, Folder Merge, Batch 100% Folder B, live Check Empty Folders scanner/cleaner, and opt-in receipt auto-download).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety, Not a Duplicate & troubleshooting).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- Shipped v2.4.0: opt-in `Auto-download Receipt JSON` checkbox (default OFF, receipts always saved to IndexedDB, manual `Download Receipt` unconditional) + live-verified `Check Empty Folders` scanner & cleaner (`scanEmptyFoldersLive`, `findEmptyFolderCandidates`, `executeTrashEmptyFoldersLive`, Empty Folders modal with Pause/Cancel, Topmost-only toggle, per-row Protect, and live re-verification before trash).

## Dead Ends & Gotchas
- M4 UI boot crash: relying only on `node --check` + pure unit tests missed dropped `ui-shadow.js` setters -> automated headless mock-DOM boot test in `tests/milestone4.test.mjs` now executes `dist/pikpak-dedupe-helper.user.js` directly.
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **v2.4.0 Empty Folders & Opt-In Receipt Download (2026-12-26)**: Opt-in Receipt JSON auto-download (OFF by default), live `scanEmptyFoldersLive`, bottom-up `findEmptyFolderCandidates`, Empty Folders modal & live-verified cleaner; 433,168 B, 66/66 pass.
- **v2.3.0 Batch 100% Folder B (2026-12-26)**: Pure `buildBatchExactBPlan` with keeper pinning, Folders-tab batch modal, live Merge (combined Undo receipt) & subfolder-free Trash, Pause/Cancel; 390,284 B, 62/62 pass.
- **v2.2.0 Folder Merge & Partial Mode (2026-12-26)**: Live-verified `Merge B->A`/`A->B`, `Partial` (`>=25%`, `>=3`) selector, unified progressive Undo receipt, conflict/subfolder safety; 355,685 B, 59/59 pass.
- **v2.1.0 Folder Overlap Lock & Trash A/B (2026-12-26)**: Exact-backup-aware fuzzy lock, protected canonical rep, Select Folder A, guarded Trash Folder A/B modal; 303,737 B, 56/56 pass.

## Exact Next Steps
1. Update Tampermonkey from GitHub Raw `dist/pikpak-dedupe-helper.user.js` (v2.4.0).
2. Smoke-test live on `mypikpak.com` (`Auto-download Receipt JSON` OFF by default + `Check Empty Folders` live scan, Topmost toggle, Protect, and live-verified Trash).
