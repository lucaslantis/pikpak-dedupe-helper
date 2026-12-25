# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4).
- **Stage**: Milestone 4 complete — final **v2.0.0** release shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Release Commit**: `cebca48` (`cebca481a0e0df717d7888b13758ac9faf388283`).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.0.0`, 8 modules, 252,404 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 48/48 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 7).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety & troubleshooting guide).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- All M1–M4 milestones complete; ready for live Tampermonkey installation and optional user testing on PikPak Web.

## Dead Ends & Gotchas
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **M4 / v2.0.0 (2026-12-26)**: Added `src/dedupe-folders.js` (Jaccard/containment + ancestor exclusion), Protected Folders Whitelist, 40-group pagination, deduped GB stats, mobile CSS, README; 48/48 pass.
- **M3 (2026-12-25)**: Added `src/dedupe-dhash.js` (9x8 dHash, duration-windowed anchor clustering, `anonymous: true` GM loader), Quick Video Preview, and `tests/dhash.test.mjs`; 41/41 pass.
- **M2.1 (2026-12-25)**: Hardened fuzzy grouping (bounded-span T3, anchor T4 + episode guard, T1 collapse, quarantine exclusion), progressive receipts, 404-resilient Undo, multi-tab IDB; 33/33 pass.
- **M2 (2026-12-25)**: Added `src/dedupe-engine.js`, `src/selection.js`, Quarantine `batchMove` + IndexedDB `receipts` + 1-Click Undo, `batchTrash`, grouped Shadow DOM review UI; 26/26 pass.
- **M1 (2026-12-25)**: Built zero-dep `scripts/build.mjs` bundler, `src/api.js`, `src/cache-db.js`, `src/ui-shadow.js`, `src/main.js`; 17/17 pass.

## Exact Next Steps
1. Install `dist/pikpak-dedupe-helper.user.js` in Tampermonkey and smoke-test live on PikPak Web (scan, dHash, Folders tab, Protected Folders, Quarantine + Undo).
2. Capture any live API/UI edge cases from DevTools if PikPak changes endpoints or headers.
