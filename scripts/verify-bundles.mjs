/**
 * Static safety auditor for compiled QuickJS provider bundles.
 *
 * Verifies:
 * 1. Modern Nuvio `manifest.json` object schema and referenced bundle existence.
 * 2. Zero forbidden Node/Browser/Timer/Host-SDK globals.
 * 3. Bundle size within Smart TV safety budget (<= 60 KB per provider).
 * 4. Presence of `getStreams` CommonJS export.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(process.cwd());
const PROVIDERS_DIR = join(ROOT, "providers");
const MANIFEST_PATH = join(ROOT, "manifest.json");
const MAX_BUNDLE_BYTES = 60 * 1024;

const FORBIDDEN_PATTERNS = [
  { label: "Node Buffer", regex: /\bBuffer\b/ },
  { label: "Node process", regex: /\bprocess\b/ },
  { label: "Node fs/path/crypto/require", regex: /\brequire\s*\(/ },
  { label: "Node builtin specifier", regex: /["']node:/ },
  { label: "WebAssembly global", regex: /\bWebAssembly\b/ },
  { label: "DOM window", regex: /\bwindow\b/ },
  { label: "DOM document", regex: /\bdocument\b/ },
  { label: "Timer setTimeout", regex: /\bsetTimeout\b/ },
  { label: "Timer setInterval", regex: /\bsetInterval\b/ },
  { label: "AbortSignal.timeout", regex: /\bAbortSignal\b/ },
  { label: "Dynamic eval", regex: /\beval\s*\(/ },
  { label: "Dynamic Function constructor", regex: /\b(?:new\s+)?Function\s*\(/ },
  { label: "Binary arrayBuffer()", regex: /\.arrayBuffer\s*\(/ },
  { label: "Binary blob()", regex: /\.blob\s*\(/ },
  { label: "Undocumented host global (__get_tmdb)", regex: /\b__get_tmdb\w*/ },
  { label: "Undocumented host global (__native)", regex: /\b__native\w*/ },
  { label: "Forbidden package", regex: /\b(cheerio|axios|lodash|node-fetch)\b/ },
];

function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      while (i < code.length && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function validateManifest() {
  if (!existsSync(MANIFEST_PATH)) {
    return ["Missing root manifest.json"];
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  } catch (err) {
    return [`Invalid JSON in manifest.json: ${err.message}`];
  }

  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["manifest.json must be a top-level JSON object (never an array)"];
  }
  for (const key of ["id", "name", "version"]) {
    if (typeof manifest[key] !== "string" || manifest[key].length === 0) {
      errors.push(`manifest.json missing string field "${key}"`);
    }
  }
  if (!Array.isArray(manifest.scrapers)) {
    errors.push('manifest.json missing array field "scrapers"');
    return errors;
  }

  for (const entry of manifest.scrapers) {
    for (const key of ["id", "name", "filename", "version"]) {
      if (typeof entry[key] !== "string" || entry[key].length === 0) {
        errors.push(`scraper entry missing string field "${key}"`);
      }
    }
    if (!Array.isArray(entry.supportedTypes) || entry.supportedTypes.length === 0) {
      errors.push(`scraper "${entry.id}" missing supportedTypes array`);
    }
    if (typeof entry.enabled !== "boolean") {
      errors.push(`scraper "${entry.id}" missing boolean enabled`);
    }
    if (!Array.isArray(entry.contentLanguage)) {
      errors.push(`scraper "${entry.id}" missing contentLanguage array`);
    }
    if (!Array.isArray(entry.formats)) {
      errors.push(`scraper "${entry.id}" missing formats array`);
    }
    if (typeof entry.filename === "string" && !existsSync(join(ROOT, entry.filename))) {
      errors.push(`scraper "${entry.id}" references missing file ${entry.filename}`);
    }
  }
  return errors;
}

function main() {
  const errors = [...validateManifest()];
  const files = existsSync(PROVIDERS_DIR)
    ? readdirSync(PROVIDERS_DIR).filter((f) => f.endsWith(".js")).sort()
    : [];

  for (const file of files) {
    const fullPath = join(PROVIDERS_DIR, file);
    const code = readFileSync(fullPath, "utf8");
    const sizeBytes = Buffer.byteLength(code, "utf8");

    if (sizeBytes > MAX_BUNDLE_BYTES) {
      errors.push(`${file}: size ${sizeBytes}B exceeds ${MAX_BUNDLE_BYTES}B limit`);
    }
    if (!/\bgetStreams\b/.test(code)) {
      errors.push(`${file}: missing getStreams export identifier`);
    }

    const stripped = stripCommentsAndStrings(code);
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(stripped)) {
        errors.push(`${file}: forbidden pattern detected (${rule.label})`);
      }
    }
    // Check raw code for node: specifier inside strings as well
    if (/["']node:[^"']+["']/.test(code)) {
      errors.push(`${file}: forbidden node: import specifier`);
    }
    console.log(`[verify] ${file}: ${(sizeBytes / 1024).toFixed(2)} KB — OK`);
  }

  if (files.length === 0) {
    console.log("[verify] No provider bundles present yet (manifest schema validated).");
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`[verify] FAIL: ${err}`);
    process.exit(1);
  }
  console.log("[verify] All bundle & manifest checks passed.");
}

main();
