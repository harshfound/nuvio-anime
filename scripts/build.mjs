/**
 * Standalone esbuild compiler for modern Nuvio QuickJS providers.
 *
 * - Compiles each `src/providers/<id>/index.ts` -> `providers/<id>.js` (CJS, ES2020, neutral).
 * - Generates root `manifest.json` matching the modern Nuvio object schema:
 *   `{ id, name, version, scrapers: [...] }`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const ROOT = resolve(process.cwd());
const SRC_PROVIDERS_DIR = join(ROOT, "src", "providers");
const OUT_PROVIDERS_DIR = join(ROOT, "providers");
const MANIFEST_PATH = join(ROOT, "manifest.json");

const REPO_META = {
  id: "nuvio-anime-plugins",
  name: "Nuvio Anime Plugins",
  version: "1.0.0",
};

function discoverProviders() {
  if (!existsSync(SRC_PROVIDERS_DIR)) return [];
  const entries = readdirSync(SRC_PROVIDERS_DIR, { withFileTypes: true });
  const providers = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const entryFile = join(SRC_PROVIDERS_DIR, id, "index.ts");
    if (!existsSync(entryFile)) continue;

    const metaPath = join(SRC_PROVIDERS_DIR, id, "provider.json");
    const customMeta = existsSync(metaPath)
      ? JSON.parse(readFileSync(metaPath, "utf8"))
      : {};

    providers.push({
      id,
      entryFile,
      name: typeof customMeta.name === "string" ? customMeta.name : id,
      version: typeof customMeta.version === "string" ? customMeta.version : REPO_META.version,
      supportedTypes: Array.isArray(customMeta.supportedTypes)
        ? customMeta.supportedTypes
        : ["movie", "tv"],
      enabled: typeof customMeta.enabled === "boolean" ? customMeta.enabled : true,
      contentLanguage: Array.isArray(customMeta.contentLanguage)
        ? customMeta.contentLanguage
        : ["en", "ja"],
      formats: Array.isArray(customMeta.formats)
        ? customMeta.formats
        : ["hls"],
    });
  }

  return providers.sort((a, b) => a.id.localeCompare(b.id));
}

async function main() {
  mkdirSync(OUT_PROVIDERS_DIR, { recursive: true });
  const providers = discoverProviders();
  const activeFiles = new Set(providers.map((p) => `${p.id}.js`));

  // Remove stale bundles from dropped providers
  for (const existing of readdirSync(OUT_PROVIDERS_DIR)) {
    if (existing.endsWith(".js") && !activeFiles.has(existing)) {
      rmSync(join(OUT_PROVIDERS_DIR, existing));
    }
  }

  const scrapers = [];

  for (const provider of providers) {
    const outFile = join(OUT_PROVIDERS_DIR, `${provider.id}.js`);
    await build({
      entryPoints: [provider.entryFile],
      outfile: outFile,
      bundle: true,
      format: "cjs",
      platform: "neutral",
      target: "es2020",
      mainFields: ["module", "main"],
      minifySyntax: true,
      minifyWhitespace: true,
      minifyIdentifiers: false,
      legalComments: "none",
      logLevel: "warning",
    });

    const sizeBytes = readFileSync(outFile).byteLength;
    console.log(`[build] providers/${provider.id}.js (${(sizeBytes / 1024).toFixed(2)} KB)`);

    scrapers.push({
      id: provider.id,
      name: provider.name,
      filename: `providers/${provider.id}.js`,
      version: provider.version,
      supportedTypes: provider.supportedTypes,
      enabled: provider.enabled,
      contentLanguage: provider.contentLanguage,
      formats: provider.formats,
    });
  }

  const manifest = {
    id: REPO_META.id,
    name: REPO_META.name,
    version: REPO_META.version,
    scrapers,
  };

  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`[build] manifest.json updated (${scrapers.length} scraper${scrapers.length === 1 ? "" : "s"})`);
}

main().catch((error) => {
  console.error("[build] FAILED:", error);
  process.exit(1);
});
