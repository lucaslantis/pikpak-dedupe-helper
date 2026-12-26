# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4 + v2.1).
- **Stage**: **v2.3.0** complete — live-verified **Batch Clean 100% Folder B** (Merge/Quarantine & Fast Trash) with anti-chain keeper pinning shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.3.0`, 8 modules, 390,284 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 62/62 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 21 including mock-DOM boot, 10.5k scale, 2.5k folder-overlap, page-scoped T1, empty-folder trash, exact-backup-aware fuzzy lock, folder-trash guard, Partial mode, Folder Merge, and Batch 100% Folder B planner + live merge/trash tests).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety, Not a Duplicate & troubleshooting).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- Shipped v2.3.0: Folders-tab `Batch 100% Folder B (N)` modal (`This Page` / `All Filtered`, `100% Contained` / `Jaccard 100%`, Undoable Merge with combined receipt vs Fast live-verified subfolder-free Trash, Pause/Cancel, and anti-chain keeper pinning).

## Dead Ends & Gotchas
- M4 UI boot crash: relying only on `node --check` + pure unit tests missed dropped `ui-shadow.js` setters -> automated headless mock-DOM boot test in `tests/milestone4.test.mjs` now executes `dist/pikpak-dedupe-helper.user.js` directly.
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **v2.3.0 Batch 100% Folder B (2026-12-26)**: Pure `buildBatchExactBPlan` with keeper pinning, Folders-tab batch modal, live Merge (combined Undo receipt) & subfolder-free Trash, Pause/Cancel; 390,284 B, 62/62 pass.
- **v2.2.0 Folder Merge & Partial Mode (2026-12-26)**: Live-verified `Merge B->A`/`A->B`, `Partial` (`>=25%`, `>=3`) selector, unified progressive Undo receipt, conflict/subfolder safety; 355,685 B, 59/59 pass.
- **v2.1.0 Folder Overlap Lock & Trash A/B (2026-12-26)**: Exact-backup-aware fuzzy lock, protected canonical rep, Select Folder A, guarded Trash Folder A/B modal; 303,737 B, 56/56 pass.
- **v2.1.0 Trash Empty Folders (2026-12-26)**: Opt-in checkbox, live `isFolderLiveEmpty`/`findEmptyFolderIds`, `trashVerifiedEmptyFolders` guardrails; 291,031 B, 54/54 pass.

## Exact Next Steps
1. Update Tampermonkey from GitHub Raw `dist/pikpak-dedupe-helper.user.js` (v2.3.0).
2. Smoke-test live on `mypikpak.com` (Folders tab `Batch 100% Folder B` modal, Undoable Merge combined receipt, Fast Trash subfolder guard, Pause/Cancel).
