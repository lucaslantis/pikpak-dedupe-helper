import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const MODULE_ORDER = [
  "src/api.js",
  "src/cache-db.js",
  "src/dedupe-dhash.js",
  "src/dedupe-folders.js",
  "src/dedupe-engine.js",
  "src/selection.js",
  "src/ui-shadow.js",
  "src/main.js",
];

const OUT_FILE = path.join(rootDir, "dist", "pikpak-dedupe-helper.user.js");

const USERSCRIPT_HEADER = `// ==UserScript==
// @name         PikPak Dedupe Helper
// @namespace    local.pikpak.dedupe.helper
// @version      2.4.0
// @description  Smart Video Deduplicator v2.4.0: 4-tier duplicate detection (Exact GCID, Visual dHash, Duration, Name), Folder-Level Overlap (Partial mode, live-verified Merge B->A / A->B, Batch Clean 100% Folder B with anti-chain keeper pinning), live Check Empty Folders scanner & cleaner, opt-in Receipt JSON auto-download, Protected Folders Whitelist, persistent Not a Duplicate (Dismiss Group), Keep-1 with All-Copies Lock, Quarantine batchMove with 1-Click Undo, chunked batchTrash, and Quick Video Preview.
// @match        https://mypikpak.com/*
// @match        https://mypikpak.net/*
// @match        https://pikpak.me/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==
`;

/**
 * Strip ESM import/export declarations (including multi-line blocks) so modules
 * can be concatenated cleanly inside a single IIFE without external bundlers.
 */
export function stripModuleSyntax(source) {
  let out = source.replace(/\r\n/g, "\n");

  // 1. Multi-line or single-line: import ... from "...";
  out = out.replace(
    /^[ \t]*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["'][^"']+["'];?[ \t]*\n?/gm,
    ""
  );

  // 2. Side-effect imports: import "...";
  out = out.replace(/^[ \t]*import\s+["'][^"']+["'];?[ \t]*\n?/gm, "");

  // 3. Multi-line or single-line: export { ... }; or export { ... } from "...";
  out = out.replace(
    /^[ \t]*export\s*\{[\s\S]*?\}(?:\s*from\s*["'][^"']+["'])?;?[ \t]*\n?/gm,
    ""
  );

  // 4. Multi-line or single-line: export * from "...";
  out = out.replace(
    /^[ \t]*export\s+\*(?:\s+as\s+\w+)?\s+from\s+["'][^"']+["'];?[ \t]*\n?/gm,
    ""
  );

  // 5. Inline export modifiers: export (async function|function|const|let|var|class)
  out = out.replace(
    /^([ \t]*)export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm,
    "$1"
  );

  // 6. export default
  out = out.replace(/^([ \t]*)export\s+default\s+/gm, "$1");

  return out.trim();
}

export function buildBundle({
  modulePaths = MODULE_ORDER,
  outputPath = OUT_FILE,
  baseDir = rootDir,
} = {}) {
  const sections = [];

  for (const relPath of modulePaths) {
    const absPath = path.join(baseDir, relPath);
    const raw = fs.readFileSync(absPath, "utf8");
    const stripped = stripModuleSyntax(raw);
    sections.push(
      `  // === MODULE: ${relPath} ===\n${stripped
        .split("\n")
        .map((line) => (line.length > 0 ? `  ${line}` : ""))
        .join("\n")}`
    );
  }

  const bundle = `${USERSCRIPT_HEADER}
(() => {
  "use strict";

${sections.join("\n\n")}
})();
`;

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, bundle, "utf8");
  return { outputPath, bytes: Buffer.byteLength(bundle, "utf8"), modules: modulePaths.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildBundle();
  console.log(
    `Built ${path.relative(rootDir, result.outputPath)} (${result.bytes} bytes, ${result.modules} modules)`
  );
}
