import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, "..");
const EXT_DIR = path.resolve(WORKER_DIR, "..");
const PUBLIC_DIR = path.join(WORKER_DIR, "public");
const DATA_DIR = path.join(PUBLIC_DIR, "_data");

fs.rmSync(PUBLIC_DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(DATA_DIR, "dist"), { recursive: true });
fs.mkdirSync(path.join(PUBLIC_DIR, "assets", "logos"), { recursive: true });

fs.copyFileSync(path.join(EXT_DIR, "manifest.json"), path.join(DATA_DIR, "manifest.json"));
fs.copyFileSync(path.join(EXT_DIR, "mirrors.json"), path.join(DATA_DIR, "mirrors.json"));

const distDir = path.join(EXT_DIR, "dist");
let bundleCount = 0;
for (const file of fs.readdirSync(distDir)) {
  if (!file.endsWith(".mjs")) continue;
  fs.copyFileSync(path.join(distDir, file), path.join(DATA_DIR, "dist", file));
  bundleCount++;
}

const logosDir = path.join(EXT_DIR, "assets", "logos");
let logoCount = 0;
if (fs.existsSync(logosDir)) {
  for (const file of fs.readdirSync(logosDir)) {
    fs.copyFileSync(path.join(logosDir, file), path.join(PUBLIC_DIR, "assets", "logos", file));
    logoCount++;
  }
}

console.log(`Prepared Worker assets: ${bundleCount} bundles, ${logoCount} logos.`);
