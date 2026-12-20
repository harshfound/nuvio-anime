# Nuvio Anime Plugins

Zero-dependency, sandboxed **QuickJS** anime stream providers built from scratch for modern **Nuvio** clients (`NuvioMobile`, `NuvioTV`, `NuvioDesktop`, and `NuvioTVSmart` webOS/Tizen).

## Install in Nuvio

Add either repository manifest URL in Nuvio's plugin manager:

- **GitHub Raw:**
  ```
  https://raw.githubusercontent.com/rawsilex/nuvio-plugin/main/manifest.json
  ```
- **jsDelivr CDN Mirror:**
  ```
  https://cdn.jsdelivr.net/gh/rawsilex/nuvio-plugin@main/manifest.json
  ```

All providers work **100% zero-config** out of the box.

## Active Verified Providers

| ID | Provider | Formats | Languages | Notes |
| --- | --- | --- | --- | --- |
| `anikoto` | **Anikoto** | HLS | `en`, `ja` | `data-tip` direct lookup, multi-season `/api/seasons/:id`, pure-JS AES-256-CBC MegaPlay extractor, English-first WebVTT subs |
| `anilight` | **AniLight** | MP4, HLS | `en`, `ja` | Request-scoped session token, direct 1080p MP4 + HLS backup, split-cour episode math, English-first WebVTT subs |
| `animex` | **AnimeX** | HLS | `en`, `ja` | SvelteKit devalue metadata, multi-server (`sora` / `nero` / `yuki`), disguised `.txt` HLS probing, strict per-CDN header scoping |
| `xanime` | **Xanime** | HLS | `en`, `ja` | Pure GraphQL `/z2/`, O(1) paginated episodes (`Math.ceil(ep / 50)`), live HLS master validation |

Only providers that pass live QuickJS WASM E2E and media segment/range verification are included in `manifest.json`.

## Architecture & Runtime Guarantees

- **Modern QuickJS-only target:** Standalone CommonJS bundles (`target: "es2020"`, `format: "cjs"`, `platform: "neutral"`) exporting `module.exports = { getStreams }`.
- **Zero runtime dependencies:** Pure TypeScript/ES2020 — no `cheerio`, `axios`, `lodash`, Node builtins, DOM APIs, timers, or `WebAssembly`.
- **Smart TV 16 MiB RAM safe:** Every bundle is well under `60 KB`, zero top-level side effects or module-level mutable session caches, and linear zero-allocation scanning for `api.ani.zip` / Cinemeta long-runner episode offsets.
- **Fail-fast & deterministic:** Monotonic `16_000ms` soft budget (`Date.now()`), bounded concurrency (max 4), full `Promise.allSettled` settlement (zero dangling promises), fail-fast Cloudflare/WAF detection, and instant `[]` return on non-anime or malformed TMDB IDs (zero wasted anime-site calls).
- **Exact identity resolution:** `arm.haglund.dev` → batched AniList GraphQL (`Page(perPage: 50)`) with format filtering, chronological season/split-cour math, and `api.ani.zip` absolute episode mapping for long-runners (e.g., One Piece S21E194 → ep `1085`).

## Local Development & Verification

Requires **Node.js >= 20**.

```bash
npm ci
npm run typecheck       # Strict TypeScript check
npm run build           # Compile providers/<id>.js and regenerate manifest.json
npm run verify:bundles  # Size (< 60 KB), manifest schema & forbidden-global scan
npm run test:core       # Unit tests + FIPS-197 AES-256-CBC vectors + QuickJS sandbox checks
npm run verify          # Run all of the above
npm run test:live       # Live QuickJS WASM E2E + HLS segment / MP4 range / subtitle checks
```

Filter live verification to a single provider:

```bash
node tests/live-providers.test.mjs --provider=anikoto
```

## Disclaimer

This repository provides open-source scraping code intended solely for educational and research purposes. It does not host, store, or distribute any media content. Users are responsible for complying with applicable laws in their jurisdiction and respecting the terms of service of upstream websites.
