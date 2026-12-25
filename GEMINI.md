# PikPak Dedupe Helper — Architecture & Safety Rules

## Project Overview
Tampermonkey userscript for PikPak Web (`mypikpak.com`, `mypikpak.net`, `pikpak.me`) evolving from v1 (`pikpak-dedupe-helper.user.js`) into the modular Smart Video Deduplicator (`dist/pikpak-dedupe-helper.user.js`). See [`USER_MANUAL.md`](USER_MANUAL.md) for the end-user guide.

## Module Layout
- `scripts/build.mjs`: Zero-dependency Node bundler. Strips single-line and multi-line ESM `import`/`export` declarations from `src/` modules and emits `dist/pikpak-dedupe-helper.user.js` with Tampermonkey metadata.
- `src/api.js`: Dynamic `localStorage` auth reader (`credentials*`, `captcha_*`, `deviceid`, optional `x-client-id` re-read before every request), PikPak `api-drive.*` host allowlist, `SIZE_MEDIUM` + `PHASE_TYPE_COMPLETE` list endpoint, rate-limited recursive crawler (concurrency 2–4, delay + jitter, 429/5xx exponential backoff, graceful pause/retry on 401/captcha).
- `src/cache-db.js`: IndexedDB wrapper (`PikPakDedupeCacheDB`, stores `files` + `meta`), 15-field file schema, upsert with `dhash` preservation when `id`/`hash`/`modified_time` match, and schema-validated JSON export/import.
- `src/ui-shadow.js`: Floating launcher + Shadow DOM dark-mode modal shell (zero `innerHTML`).
- `src/main.js`: Runtime entry point wiring host check, cache, crawler, and Shadow DOM UI.
- `src/dedupe-core.js`: Preserved v1 pure grouping, selection, chunking, retry, and report-building engine (tested by `tests/dedupe.test.mjs`).

## Canonical File Record Schema (15 fields)
`id`, `parent_id`, `path`, `name`, `size`, `hash`, `mime_type`, `file_extension`, `created_time`, `modified_time`, `duration`, `width`, `height`, `thumbnail_link`, `dhash`.

## Security & Safety Guardrails
- **Zero external URLs** outside PikPak domains (`mypikpak.com`, `mypikpak.net`, `pikpak.me`, and `api-drive.*`).
- **Zero `innerHTML`**: construct all DOM via `document.createElement` and `textContent`.
- **Userscript grants**: `@grant none` and zero `@connect` in Milestone 1 (add `GM_xmlhttpRequest` only in Milestone 3 for cross-origin thumbnail dHash fetching).
- **Cache safety**: clear `files` store only on Full Rescan or Clear Cache; Current/Selected Folder scans upsert and preserve cached `dhash` when `id`, `hash`, and `modified_time` are unchanged.
- **No secrets in repo**: never commit credentials, tokens, or real user file data.

## Milestone Boundaries
- **M1 (Done)**: Bundler, `src/api.js`, `src/cache-db.js`, `src/ui-shadow.js`, `src/main.js`, IndexedDB + JSON export/import.
- **M2 (Next)**: Wire `src/dedupe-core.js` exact/similar duplicate views, selection Set, last-copy guard, and `batchMove`/`batchTrash` UI into Shadow DOM.
- **M3**: Thumbnail `dhash` perceptual matching (`GM_xmlhttpRequest` + canvas).
- **M4**: Folder-level deduplication.
