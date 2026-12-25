- **M2 (2026-12-25)**: Added `src/dedupe-engine.js`, `src/selection.js`, Quarantine `batchMove` + IndexedDB `receipts` + 1-Click Undo, `batchTrash`, grouped Shadow DOM review UI; 26/26 pass.
- **M2.1 (2026-12-25)**: Hardened fuzzy grouping (bounded-span T3, anchor T4 + episode guard, T1 collapse, quarantine exclusion), progressive receipts, 404-resilient Undo, multi-tab IDB; 33/33 pass.
- **M3 (2026-12-25)**: Added `src/dedupe-dhash.js` (9x8 dHash, duration-windowed anchor clustering, `anonymous: true` GM loader), Quick Video Preview, and `tests/dhash.test.mjs`; 41/41 pass.
- **M4 / v2.0.0 (2026-12-26)**: Added `src/dedupe-folders.js` (Jaccard/containment + ancestor exclusion), Protected Folders Whitelist, 40-group pagination, deduped GB stats, mobile CSS; 48/48 pass.

- **v2.0.0 UI Hotfix (2026-12-26)**: Restored `setSelectionSummary` & `setLatestReceipt` in `src/ui-shadow.js`, rebuilt `dist/pikpak-dedupe-helper.user.js` (253,431 B), verified 48/48 tests.
- **v2.1.0 (2026-12-26)**: Persistent Not a Duplicate (IDB/JSON, Restore), mock-DOM boot test, & launcher offset (`84px`/`72px`); 266,261 B, 50/50 pass.
