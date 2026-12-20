# Changelog

All notable changes to **Vesper** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed & Optimized
- **Re:Anime (`reanime`) & FlixCloud (`flixcloud`):** Switched FlixCloud PBKDF2-SHA256 (`1000` iter) and SHA-256 key derivation to native `VesperHost.crypto.pbkdf2Sha256Base64` / `hashBase64` (with pure-JS fallback), added `withSwrCache` (`20 min` TTL / `60 min` SWR) on extracted FlixCloud streams, prioritized `HD-2` (`_v8`) first while capping `H-SUB` hardsub backup timeout (`5500 ms`), bounded sequential HTTP steps to remaining budget, and raised `defaultTimeoutBudgetMs` to `24000`.

## [1.2.0] - 2026-12-15

### Added
- **10-Provider Production Stream Roster:**
  - **Ani.pm (`anipm@1.2.1`):** Native AniList/MAL bootstrap (`/api/anime/playback-bootstrap/...`), Settlar JSON API (`sub`, `subhard`, `dub`, `dubhard` + native subtitles), Beta Server Cloudflare Edge HLS (`beta.cno.to`), self-hosted `/api/anime/anipm-server` support, and skip chapters.
  - **AniLight (`anilight@1.2.0`):** Pure REST JSON provider (`api.anilight.live`) with keyless `/sources/verify` session auth, exact AniList/MAL matching + split-cour offset resolution, 1080p MP4 + `backup=true` HLS, 9-language VTT captions, OP/ED skip markers, and `/watch/:slug` MegaPlay fallback *(replaced `allmanga`)*.
  - **AniZone (`anizone@1.2.2`):** Livewire `@js($items)` search parser with year-aware sequel matching, high-bitrate multi-audio HLS (`ToonsHub` / `VARYG`), native `.ass`/`.srt` tracks, and WebVTT chapter skips.
  - **Xanime (`xanime@1.2.0`):** Pure GraphQL `/z2/` backend (`get_q27` / `get_q01` / `get_q07`) with AniList/MAL ID matching, 1000+ ep pagination, self-hosted signed HLS master playlists (`xanivsrc*.org`), external `.vtt` tracks, and OP/ED jump timestamps *(replaced `animenexus`)*.
- Updated scheduling priorities across all 10 manifests and added new mirror entries in `mirrors.json`.

### Changed & Fixed
- **Re:Anime (`reanime`) & AnimeX (`animex`):** Switched ID lookup to `resolveNamespaceId` so direct `anilist:<id>` requests resolve without requiring pre-populated `ids.anilist`, and normalized AnimeX HLS `format` inference for URLs omitting `isM3U8`.
- **Gotaku (`gotaku`) & Anikoto (`anikoto`):** Added fallback-mirror retries during episode/detail fetches and increased Gotaku bounded embed concurrency (`2 -> 4`), cutting Frieren resolution latency by >40%.
- **Live E2E Suite (`tests/live.test.mjs`):** Updated runtime imports to `../../sdk/runtime/*` and added 10-provider verification covering S1/S2 season disambiguation, long-runner episodes, movies, and candid anti-bot diagnostics.

## [1.1.1] - 2026-12-14

### Fixed
- **Miruro (`miruro@1.1.1`):** Fixed live `/api/v1/anime/:id/episodes/:ep/play` payload extraction to parse Miruro's actual `tracks: [{ track, providers: [{ provider, servers, subtitles, intro, outro, recap }] }]` wire format (while keeping legacy `providers` map fallback), unwrapped array-encoded `external_ids` in `/api/v1/anime`, passed explicit subtitle `format`, added `www.miruro.tv` fallback, avoided double-tripping circuit breakers on CF challenges, and increased timeout budget to 24s for interactive Turnstile clearance.
- **AnimeX (`animex@1.1.1`):** Scoped `zuna` (`hls.dramahot.top`) playlist/segment requests without `Referer` or `Origin` headers (eliminating HTTP 403 failures).
- **KickAssAnime (`kickassanime@1.1.1`):** Derived release `year` from `start_date` when `year` is absent, normalized malformed `https:////` protocol-relative URLs in `resolveUrl`, and increased transient circuit failure threshold to avoid prematurely locking out valid mirrors.
- **Gotaku (`gotaku@1.1.1`) & Re:Anime (`reanime@1.1.1`):** Reduced Gotaku embed concurrency to avoid anti-bot rate limits (now classified as `ANTI_BOT_REQUIRED`), added transient `HTTP 0` retry in FlixCloud embed fetches, and increased Re:Anime timeout budget to 18s.

## [1.1.0] - 2026-12-14

### Added
- **Locked 12-Extension Composable Mesh:**
  - **6 Core / Utility Extensions:** `anilist`, `kitsu`, `anizip` *(with live `arm.haglund.dev` cross-ID failover)*, `aniskip` *(standalone OP/ED/recap timestamps with `api.introdb.app` IMDb fallback)*, `opensubtitles` *(standalone external subtitle provider via keyless OpenSubtitles v3 Stremio API)*, and `animefiller` *(standalone canon/mixed/filler/recap episode overlay via AniPM + AnimeFillerList fallback)*.
  - **6 Stream Extensions:** `reanime` *(FlixCloud pure-QuickJS mini-WASM VM + PBKDF2/AES-CBC + XOR playlist + styled `.ass` fonts + chapters)*, `animex` *(1-hop AniList SvelteKit devalue + concurrent Nero/Yuki/Sora sub & dub extraction with strict Krussdomi Origin-only scoping)*, `gotaku` *(AES-256-GCM/HKDF `?k=11` sealed API + GotakuPlay unencrypted `remoteSource` HLS + skip markers)*, `anikoto` *(updated `anikototv.bz` primary origin, exhaustive multi-server extraction)*, `kickassanime` *(exhaustive multi-locale Krussdomi Cat-Player)*, and `miruro` *(preserved residential/WebView HTTP/2 core with zero server truncation)*.
- **First-Class Media Taxonomy & Zero-Loss Subtitle Pipeline:**
  - Added `StreamPresentation` (`softsub`, `hardsub`, `dub`, `dual-audio`, `multi-audio`, `raw`), `streamId`, `audioLangs`, `burnedInSubLang`, `bitrate`, `releaseTag`, and `AnimeCard.logoUrl` (Metahub logo hydration) to `sdk/types.ts`.
  - Added `sourceExtensionId`, `boundStreamId`, and `isExternal` to `SubtitleTrack`, preserving all distinct tracks per language, keeping provider-native synced `.ass`/`.vtt` tracks ranked ahead of external subtitles, and attaching `fontUrls` for `ass-media`.
- **Backward-Compatible `VesperHost` (`apiVersion: 1`) Crypto & Compression Extensions:** Added optional `crypto.aesEncryptBase64`, `crypto.hkdfSha256Base64`, and `compress.inflateBase64ToUtf8` to `sdk/bridge.ts`, `runtime/host.mjs`, and `runtime/sandbox.mjs`.
- **Orchestrator & Runtime Upgrades:** Added additive `animefiller` overlay onto primary episode guides, parallel standalone `aniskip` + `opensubtitles` fan-out, and `ttfsMs` (time-to-first-stream) tracking.

## [1.0.0] - 2026-12-13

### Added
- **Vesper SDK (`sdk/`):** Clean, unversioned TypeScript contracts for composable anime extensions (`catalog`, `meta`, `episodes`, `mappings`, `schedule`, `streams`, `subtitles`, `skip`), `CanonicalIds`, `AnimeIdentity`, `EpisodeRef`, `ProgressiveSink`, `StreamSource` (`healthScore` 0–1000), `SubtitleTrack` (`isForced`, `fontUrls`), and `VesperHostBridge` (`apiVersion: 1`).
- **OTA Mirror Registry (`mirrors.json`):** Schema-validated live service origin and failover registry exposed to extensions via `VesperHost.mirrors.get(serviceId)` with baked-in fallback safety.
- **QuickJS-Pure Core (`src/lib/`):** Zero-dependency URL parser/resolver, UTF-8/Base64/HTML-entity codecs, per-origin circuit breakers, bounded concurrency, Chrome/134 header builder, base64-body Cloudflare detection & WebView clearance caching, SWR cache with singleflight coalescing, anime-aware season/cour/part/movie disambiguation, HLS master parser, health scoring, and subtitle normalization.
- **Shared Video-Host Extractors (`src/extractors/`):** MegaPlay (multi-origin fallback), Krussdomi Cat-Player (Astro island unwrapper + AES-256-CBC + strict Origin-only/no-Referer header scoping), and VidCache.
- **Core Extension Suite (`src/extensions/`):**
  - `anilist` — Batched GraphQL discovery rails, metadata, and 7-day airing schedules.
  - `kitsu` — Alternate catalog, metadata, and episode guide extension.
  - `anizip` — Cross-ID graph (`anilist` ↔ `mal` ↔ `kitsu` ↔ `tvdb` ↔ `tmdb` ↔ `imdb` ↔ `anidb`), enriched episode metadata, AniSkip v2 skip markers, and AnimeFillerList tags.
  - `kickassanime` — Direct JSON API stream/subtitle extension with O(1) targeted pagination for 1000+ episode long-runners.
  - `anikoto` — Direct HTML/AJAX stream/subtitle extension via MegaPlay.
  - `miruro` — Preserved HTTP/2 multi-upstream core (`.cx`/`.bz`/`.to` failover, Chrome/134 headers, base64-body CF detection & stale `cf_clearance` force-refresh, XOR+GZIP decoding, Krussdomi Origin-only scoping) wired into Vesper `v1.0.0` and `mirrors.json`.
- **Reference Runtime & Verification (`runtime/`, `tests/`):** Node.js `VesperHost`, `quickjs-emscripten` WASM sandbox, esbuild purity pipeline, SHA-256 `manifest.json` generator, composable orchestrator with hard per-extension timeout isolation, strict header-only Media3/`ass-media` verifier, and unit/sandbox/composition/live test suites.
