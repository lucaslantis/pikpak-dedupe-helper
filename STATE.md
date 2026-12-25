# Project State — pikpak-dedupe-helper

## Overall Goal & Live Counts
- **Goal**: Smart Video Deduplicator userscript for PikPak Web (M1–M4 + v2.1).
- **Stage**: **v2.1.0** complete — persistent "Not a Duplicate" (Dismiss Group) + headless mock-DOM boot test shipped.
- **Repo**: https://github.com/lucaslantis/pikpak-dedupe-helper (public, `UNLICENSED` / All Rights Reserved).
- **Bundle**: `dist/pikpak-dedupe-helper.user.js` (`2.1.0`, 8 modules, 266,261 bytes, `@grant GM_xmlhttpRequest`, `@connect *`).
- **Tests**: 50/50 passing (`dedupe`: 9, `crawler`: 8, `milestone2`: 16, `dhash`: 8, `milestone4`: 9 including mock-DOM boot).
- **Docs**: [`USER_MANUAL.md`](USER_MANUAL.md) (end-user install, workflow, tiers, safety, Not a Duplicate & troubleshooting).
- **Rollback**: `.backup-v1/` (v1 files preserved; root v1 parity untouched at 9/9).

## Current Focus
- Shipped v2.1.0 persistent "Not a Duplicate" (Dismiss Group) and automated mock-DOM bundle boot test in `tests/milestone4.test.mjs`; ready for live PikPak smoke-testing.

## Dead Ends & Gotchas
- M4 UI boot crash: relying only on `node --check` + pure unit tests missed dropped `ui-shadow.js` setters -> automated headless mock-DOM boot test in `tests/milestone4.test.mjs` now executes `dist/pikpak-dedupe-helper.user.js` directly.
- Root `pikpak-dedupe-helper.user.js`, `src/dedupe-core.js`, and `tests/dedupe.test.mjs` must remain untouched for v1 parity (9/9 green).
- `scripts/build.mjs` concatenates all `src/` modules into one IIFE; keep top-level symbols unique and module dependencies strictly one-way.
- Never write `innerHTML` or `batchDelete` (even in comments) or non-PikPak hardcoded URLs in `src/` — enforced by bundle security tests.
- `GM_xmlhttpRequest` is isolated to `fetchThumbnailBlobViaGM` (GET + `responseType: "blob"` + `anonymous: true`, zero auth headers); API calls use `fetch()` on `ALLOWED_API_HOSTS`.
- Protected folder matching rejects bare root `/` and enforces segment boundaries (`/Fav` never matches `/Favorites`).
- PikPak captcha tokens rotate ~5 min; `readAuthHeaders` picks the freshest non-expired `captcha*` key and caps consecutive auth retries at 5.

## Recent Milestones
- **v2.1.0 (2026-12-26)**: Added persistent Not a Duplicate (`computeGroupDismissKey`, IDB + JSON export/import, Dismissed panel + Restore) & mock-DOM boot test; 50/50 pass.
- **v2.0.0 UI Hotfix (2026-12-26)**: Restored `setSelectionSummary` & `setLatestReceipt` in `src/ui-shadow.js`, rebuilt `dist/pikpak-dedupe-helper.user.js` (253,431 B), verified 48/48 tests.
- **M4 / v2.0.0 (2026-12-26)**: Added `src/dedupe-folders.js` (Jaccard/containment + ancestor exclusion), Protected Folders Whitelist, 40-group pagination, deduped GB stats, mobile CSS; 48/48 pass.
- **M3 (2026-12-25)**: Added `src/dedupe-dhash.js` (9x8 dHash, duration-windowed anchor clustering, `anonymous: true` GM loader), Quick Video Preview, and `tests/dhash.test.mjs`; 41/41 pass.
- **M2.1 (2026-12-25)**: Hardened fuzzy grouping (bounded-span T3, anchor T4 + episode guard, T1 collapse, quarantine exclusion), progressive receipts, 404-resilient Undo, multi-tab IDB; 33/33 pass.

## Exact Next Steps
1. Update Tampermonkey from GitHub Raw `dist/pikpak-dedupe-helper.user.js` (v2.1.0).
2. Smoke-test live on `mypikpak.com` (scan, dHash, Folders tab, Protected Folders, Not a Duplicate / Dismissed restore, Quarantine + 1-Click Undo).
