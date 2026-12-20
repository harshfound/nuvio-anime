# Vesper Extensions — Official QuickJS Anime Extensions Repository

[![Manifest Status](https://img.shields.io/badge/Manifest-v1.2.0%20Active-22C55E?style=flat-square)](https://raw.githubusercontent.com/rawsilex/vesper-extension/main/manifest.json)
[![Extension Count](https://img.shields.io/badge/Add--ons-10%20Extensions-0EA5E9?style=flat-square)](#included-extensions)
[![Vesper Compatibility](https://img.shields.io/badge/Vesper-v0.2.0%2B%20(Host%20API%20v1)-A855F7?style=flat-square)](#install-in-vesper)
[![License](https://img.shields.io/badge/License-Open%20Source%20Scripts-64748B?style=flat-square)](#legal-disclaimer)

**Vesper Repository** providing sandboxed **QuickJS Anime Extensions**, stream extractors, subtitle resolvers, and episode metadata connectors for the **Vesper Android** open-source media player (`com.vesper.app`).

Designed for **Vesper App Extensions** (`v0.2.0+`), these **Open-Source Media Player Extensions** bundle into lightweight ES modules (`.mjs`) with SHA-256 verification, skip-time markers, soft/styled `.ass` subtitles, and mirror failover.

---

## Install in Vesper

### 1-Click Deep Link Install (Android)

Tap the button below on an Android device with **Vesper** installed to open the **Add External Repository** prompt directly:

[![Install Vesper Extensions Repository](https://img.shields.io/badge/1--Click%20Install%20in%20Vesper-Add%20Repository-FFFFFF?style=for-the-badge&logo=android&logoColor=000000)](vesper://add-repo?url=https%3A%2F%2Fraw.githubusercontent.com%2Frawsilex%2Fvesper-extension%2Fmain%2Fmanifest.json)

> Direct deep link URI: `vesper://add-repo?url=https%3A%2F%2Fraw.githubusercontent.com%2Frawsilex%2Fvesper-extension%2Fmain%2Fmanifest.json`

---

### Manual Install

Copy the raw `manifest.json` URL below:

```text
https://raw.githubusercontent.com/rawsilex/vesper-extension/main/manifest.json
```

*(CDN mirror fallback: `https://cdn.jsdelivr.net/gh/rawsilex/vesper-extension@main/manifest.json`)*

1. Open **Vesper** on Android and go to **Settings → Extensions**.
2. Tap **+ Add Repo** (top-right).
3. **Paste** the manifest URL above and tap **Add & Fetch**, then install the extensions you want.

---

## Included Extensions

All **10 Vesper Android Stream Extensions** in [`manifest.json`](https://raw.githubusercontent.com/rawsilex/vesper-extension/main/manifest.json) (`v1.2.0`, `minHostApi: 1`):

| Name | ID & Version | Language(s) | Type (Sub / Dub / Capabilities) | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Re:Anime** | `reanime` (`v1.0.0`) | `en`, `ja`, `es`, `pt`, `fr`, `de`, `ar`, `ru`, `id` | Huge anime library with crisp dual-audio streams, rich styled subtitles, hardsub backups, and intro skips. | Active (Verified) |
| **AniLight** | `anilight` (`v1.0.0`) | `en`, `ja`, `es`, `fr`, `de`, `it`, `pt`, `ru`, `ar` | Fast-loading 1080p sub & dub streams across a large library, with multi-language subtitles and skip times. | Active (Verified) |
| **Anikoto** | `anikoto` (`v1.0.0`) | `en`, `ja`, `es`, `pt`, `fr`, `de`, `ar`, `ru`, `id` | Dependable all-rounder with a huge catalog, multiple backup servers, English dubs, and multi-language subtitles. | Active (Verified) |
| **AnimeX** | `animex` (`v1.0.0`) | `en`, `ja`, `es`, `pt`, `fr`, `de`, `ar`, `ru`, `id` | Smooth sub & dub playback with 4 built-in backup servers, soft subtitles, and episode skip markers. | Active (Verified) |
| **Miruro** | `miruro` (`v1.0.0`) | `en`, `ja`, `es`, `pt`, `fr`, `de`, `ar`, `ru`, `id` | All-in-one aggregator combining top anime sources with wide sub, dub, and raw coverage plus soft subtitles. | Residential IP / WebView |
| **Xanime** | `xanime` (`v1.0.0`) | `en`, `ja`, `es`, `fr`, `de`, `it`, `pt`, `ru`, `ar` | Independent self-hosted sub & dub library with steady playback, clean subtitles, and intro/outro skips. | Active (Verified) |
| **Ani.pm** | `anipm` (`v1.0.0`) | `en`, `ja`, `es`, `fr`, `de`, `it`, `pt`, `ru`, `ar` | Fast 1080p dual-audio and hardsub streams across a huge catalog, complete with rich subtitles and skip times. | Active (Verified Beta; Settlar on Residential IP) |
| **AniZone** | `anizone` (`v1.0.0`) | `en`, `ja`, `de`, `es`, `fr`, `it`, `pt`, `ar`, `ru` | High-bitrate dual-audio streams with richly styled subtitles—ideal for seasonal and airing anime. | Active (Verified) |
| **KickAssAnime** | `kickassanime` (`v1.0.0`) | `en`, `ja`, `es`, `pt`, `fr`, `de`, `ar`, `ru`, `id` | Sharp high-bitrate sub & dub streams—up to 4K on select titles—great for fast seasonal releases. | Active (Verified) |
| **Gotaku** | `gotaku` (`v1.0.0`) | `en`, `ja` | Clean custom encodes from a very large library offering softsub, hardsub, and dub options with skip times. | Active (Verified) |

---

## Building & Contributing with `vesper-sdk`

Extension sources live under [`src/`](src/) in TypeScript and compile into sandboxed QuickJS ESM bundles in [`dist/`](dist/) alongside SHA-256 checksums in [`manifest.json`](manifest.json) using the sibling `../sdk` toolchain (**Node.js ≥ 20**).

```bash
# Type-check all extension sources
npm run typecheck

# Compile QuickJS ESM bundles and regenerate manifest checksums
npm run build

# Validate manifest schema, bundle hashes, and exports
npm run doctor

# Full CI verification (typecheck + build + doctor)
npm run verify

# Start local development server for testing extensions
npm run dev
```

When adding or updating an extension:
1. Place TypeScript implementation under `src/` implementing the `VesperHost` / `vesper-sdk` resource interfaces (`resolveStreams`, `resolveSubtitles`, `getSkipMarkers`, `getEpisodes`).
2. Run `npm run verify` to update `dist/*.mjs` and `manifest.json` SHA-256 digests cleanly before committing.

---

## Legal Disclaimer

This repository contains **connector and scraper scripts only** (`src/`, compiled to JavaScript bundles in `dist/`) designed for use with the open-source Vesper media player. **This project does not host, store, upload, stream, or distribute any video, audio, subtitle, or copyrighted media files.** All third-party content remains on external providers outside the control of this repository's maintainers, and users are solely responsible for complying with applicable local laws when installing external repositories.
