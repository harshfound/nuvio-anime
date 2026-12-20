/**
 * Vesper Extension — AnimeX (Direct AniList Multi-Server Streams + Subtitles + Chapters)
 *
 * 1-hop AniList lookup via `plyr.animex.one/e/{anilistId}/{ep}/__data.json` ->
 * exhaustively resolves ALL active servers (`nero`, `yuki`, `sora` x `sub`/`dub`)
 * concurrently via `pp.animex.one/rest/api/sources` with strict per-CDN header
 * scoping (notably Krussdomi `Origin`-only / no-`Referer` on `sora`).
 */

import {
  defineExtension,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type SkipKind,
  type SkipMarker,
  type SkipRequest,
  type StreamBundle,
  type StreamPresentation,
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import { resolveNamespaceId } from "../../../../vesper-sdk/src/lib/identity";
import {
  BROWSER_USER_AGENT,
  classifyHttpFailure,
  computeBudgetedTimeout,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../../vesper-sdk/src/lib/media";
import { parseUrl, runBounded } from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "animex";
const BAKED_PLAYER_ORIGINS = ["https://plyr.animex.one"] as const;
const BAKED_API_ORIGINS = ["https://pp.animex.one"] as const;
const FALLBACK_PROVIDERS = ["nero", "yuki", "sora"] as const;

interface AnimeXSettings extends Record<string, unknown> {
  customPlayerOrigin: string;
  customApiOrigin: string;
}

const DEFAULT_SETTINGS: AnimeXSettings = {
  customPlayerOrigin: "",
  customApiOrigin: "",
};

const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customPlayerOrigin",
    label: "Custom Player Origin",
    type: "text",
    default: "",
    group: "network",
    description: "Optional plyr.animex.one mirror override.",
  },
  {
    key: "customApiOrigin",
    label: "Custom API Origin",
    type: "text",
    default: "",
    group: "network",
    description: "Optional pp.animex.one mirror override.",
  },
];

interface AnimeXJob {
  type: "sub" | "dub";
  providerId: string;
  label: string;
}

interface AnimeXEpisodeMeta {
  slug: string;
  subProviders: Array<{ id: string; name: string }>;
  dubProviders: Array<{ id: string; name: string }>;
}

interface AnimeXSourcesResponse {
  sources?: Array<{ url?: string; file?: string; isM3U8?: boolean; quality?: string | number }>;
  tracks?: Array<{ url?: string; file?: string; label?: string; lang?: string; kind?: string; default?: boolean }>;
  chapters?: Array<{ start?: number; end?: number; title?: string }>;
  headers?: Record<string, string>;
}

/**
 * Resolves a SvelteKit `__data.json` devalue index recursively (depth-limited).
 */
export function resolveDevalue(table: unknown[], idx: unknown, depth = 0): unknown {
  if (depth > 8 || typeof idx !== "number" || idx < 0 || idx >= table.length) return idx;
  const val = table[idx];
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val.map((item) => (typeof item === "number" ? resolveDevalue(table, item, depth + 1) : item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = typeof v === "number" ? resolveDevalue(table, v, depth + 1) : v;
  }
  return out;
}

function parseDevalueEpisodeMeta(body: string): AnimeXEpisodeMeta | null {
  try {
    const parsed = JSON.parse(body) as { nodes?: Array<{ data?: unknown[] }> };
    const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    for (const node of nodes) {
      if (!Array.isArray(node?.data) || node.data.length === 0) continue;
      const root = resolveDevalue(node.data, 0) as Record<string, unknown> | undefined;
      if (!root || typeof root !== "object") continue;
      const slug = typeof root["id"] === "string" ? root["id"].trim() : "";
      if (!slug) continue;

      const servers = root["servers"] as
        | {
            subProviders?: Array<{ id?: string; name?: string }>;
            dubProviders?: Array<{ id?: string; name?: string }>;
          }
        | undefined;

      const mapList = (list?: Array<{ id?: string; name?: string }>): Array<{ id: string; name: string }> =>
        Array.isArray(list)
          ? list
              .filter((p): p is { id: string; name?: string } => typeof p?.id === "string" && p.id.length > 0)
              .map((p) => ({ id: p.id.toLowerCase(), name: (p.name || p.id).trim() }))
          : [];

      const subProviders = mapList(servers?.subProviders);
      const dubProviders = mapList(servers?.dubProviders);

      return {
        slug,
        subProviders:
          subProviders.length > 0
            ? subProviders
            : FALLBACK_PROVIDERS.map((id) => ({ id, name: id.toUpperCase() })),
        dubProviders:
          dubProviders.length > 0
            ? dubProviders
            : FALLBACK_PROVIDERS.map((id) => ({ id, name: id.toUpperCase() })),
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Strict CDN-verified playback headers for AnimeX upstream providers:
 * - `sora` / `krussdomi.com`: MUST send `Origin: https://krussdomi.com` with NO `Referer`!
 * - `nero` / `megavid`: requires `Referer: https://animex.one/`.
 * - `yuki` / `megaplay`: uses `Origin` + `Referer` from API response (default `https://megaplay.buzz`).
 */
export function buildAnimeXStreamHeaders(
  providerId: string,
  streamUrl: string,
  apiHeaders?: Record<string, string>
): Record<string, string> {
  const host = parseUrl(streamUrl)?.host.toLowerCase() ?? "";
  const id = providerId.toLowerCase();

  if (id === "sora" || host.includes("krussdomi.com")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: "https://krussdomi.com",
    };
  }

  if (id === "zuna" || host.includes("dramahot")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
    };
  }

  if (id === "nero" || host.includes("megavid")) {
    const out: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      ...(apiHeaders ?? {}),
    };
    if (!out["Referer"] && !out["referer"]) {
      out["Referer"] = "https://animex.one/";
    }
    return out;
  }

  const out: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    ...(apiHeaders ?? {}),
  };
  if (!out["Referer"] && !out["referer"]) {
    out["Referer"] = "https://megaplay.buzz/";
  }
  if (!out["Origin"] && !out["origin"]) {
    out["Origin"] = "https://megaplay.buzz";
  }
  return out;
}

/**
 * Scope subtitle CDN headers to the subtitle host itself (AnimeX `nero` serves video
 * via megavid with `animex.one` Referer, while its `.vtt` subtitles sit on `mysubsplay.com`
 * which strictly requires `megaplay.buzz` Referer/Origin).
 */
export function buildAnimeXSubtitleHeaders(
  trackUrl: string,
  fallbackHeaders?: Record<string, string>
): Record<string, string> {
  const host = parseUrl(trackUrl)?.host.toLowerCase() ?? "";
  if (host.includes("krussdomi.com")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: "https://krussdomi.com",
    };
  }
  if (host.includes("mysubsplay.com") || host.includes("megaplay")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: "https://megaplay.buzz/",
      Origin: "https://megaplay.buzz",
    };
  }
  return fallbackHeaders ? { ...fallbackHeaders } : { "User-Agent": BROWSER_USER_AGENT };
}

function mapChapterKind(title: string): SkipKind | null {
  const lower = title.toLowerCase().trim();
  if (lower === "op" || lower.includes("opening") || lower.includes("intro")) return "intro";
  if (lower === "ed" || lower.includes("ending") || lower.includes("outro")) return "outro";
  if (lower.includes("recap")) return "recap";
  return null;
}

async function resolveEpisodeMeta(
  anilistId: number,
  epNum: number,
  playerOrigins: readonly string[],
  req: { budgetMs?: number; cancelToken?: string; allowStale?: boolean },
  startedAt: number
): Promise<{ meta: AnimeXEpisodeMeta; playerOrigin: string } | null> {
  const swr = await withSwrCache<{ meta: AnimeXEpisodeMeta; playerOrigin: string } | null>(
    {
      key: `animex:meta:v1:${anilistId}:${epNum}`,
      ttlMs: 20 * 60_000,
      staleWhileRevalidateMs: 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.meta.slug),
    },
    async () => {
      for (const origin of playerOrigins) {
        if (isCancelled(req.cancelToken)) return null;
        const url = `${origin}/e/${encodeURIComponent(String(anilistId))}/${encodeURIComponent(String(epNum))}/__data.json`;
        const res = await httpText(url, {
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            Accept: "application/json",
            Referer: `${origin}/`,
          },
          timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });
        if (!res.ok || !res.body) continue;
        const meta = parseDevalueEpisodeMeta(res.body);
        if (meta) return { meta, playerOrigin: origin };
      }
      return null;
    }
  );

  return swr.value;
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);

  const rawAnilist = resolveNamespaceId(req.anime.id, req.anime.ids, "anilist");
  const anilistId = rawAnilist ? Number(rawAnilist) : 0;
  if (!Number.isFinite(anilistId) || anilistId <= 0) {
    collector.diag("NO_MATCH", "resolve", "AnimeX requires an AniList ID (reconcile via anilist/anizip first).");
    return collector.finalize();
  }

  const playerOrigins = resolveMirrors("animex", BAKED_PLAYER_ORIGINS, settings.customPlayerOrigin);
  const apiOrigins = resolveMirrors("animex-api", BAKED_API_ORIGINS, settings.customApiOrigin);
  const apiOrigin = apiOrigins[0] ?? BAKED_API_ORIGINS[0];

  const epCandidates: number[] = [req.episode.number];
  if (
    typeof req.episode.absoluteNumber === "number" &&
    req.episode.absoluteNumber > 0 &&
    req.episode.absoluteNumber !== req.episode.number
  ) {
    epCandidates.push(req.episode.absoluteNumber);
  }

  let resolvedMeta: { meta: AnimeXEpisodeMeta; playerOrigin: string } | null = null;
  let activeEp = req.episode.number;
  for (const epNum of epCandidates) {
    if (isCancelled(req.cancelToken)) break;
    resolvedMeta = await resolveEpisodeMeta(anilistId, epNum, playerOrigins, req, startedAt);
    if (resolvedMeta) {
      activeEp = epNum;
      break;
    }
  }

  if (!resolvedMeta) {
    collector.diag(
      "NO_MATCH",
      "resolve",
      `AnimeX could not resolve episode ${req.episode.number} for anilist:${anilistId}.`
    );
    return collector.finalize();
  }

  const { meta, playerOrigin } = resolvedMeta;
  const jobs: AnimeXJob[] = [];
  if (req.category === "all" || req.category === "sub") {
    for (const p of meta.subProviders) {
      jobs.push({ type: "sub", providerId: p.id, label: p.name });
    }
  }
  if (req.category === "all" || req.category === "dub") {
    for (const p of meta.dubProviders) {
      jobs.push({ type: "dub", providerId: p.id, label: p.name });
    }
  }

  if (jobs.length === 0) {
    collector.diag("NO_SERVERS", "servers", `No AnimeX servers available for ${meta.slug} ep ${activeEp}.`);
    return collector.finalize();
  }

  collector.emitProgress("extract", 0, jobs.length);
  let completed = 0;

  await runBounded(
    jobs,
    6,
    async (job) => {
      if (isCancelled(req.cancelToken)) return;
      const jobStart = Date.now();
      const serverName = `${job.label} (${job.type.toUpperCase()})`;
      const url =
        `${apiOrigin}/rest/api/sources?id=${encodeURIComponent(meta.slug)}` +
        `&epNum=${encodeURIComponent(String(activeEp))}` +
        `&type=${encodeURIComponent(job.type)}` +
        `&providerId=${encodeURIComponent(job.providerId)}`;

      const res = await httpText(url, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "application/json",
          Referer: `${playerOrigin}/`,
          Origin: playerOrigin,
        },
        timeoutMs: computeBudgetedTimeout(6_500, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });

      completed += 1;
      collector.emitProgress("extract", completed, jobs.length);

      if (!res.ok || !res.body) {
        const classified = classifyHttpFailure(res);
        collector.diag(classified.code, "servers", `AnimeX ${serverName} returned HTTP ${res.status}`, {
          server: serverName,
          httpStatus: res.status,
          retryable: classified.retryable,
        });
        return;
      }

      let data: AnimeXSourcesResponse;
      try {
        data = JSON.parse(res.body) as AnimeXSourcesResponse;
      } catch {
        collector.diag("MALFORMED_RESPONSE", "servers", `AnimeX ${serverName} returned invalid JSON`, {
          server: serverName,
        });
        return;
      }

      const rawSources = Array.isArray(data.sources) ? data.sources : [];
      const rawTracks = Array.isArray(data.tracks) ? data.tracks : [];
      const rawChapters = Array.isArray(data.chapters) ? data.chapters : [];

      for (const ch of rawChapters) {
        if (typeof ch.start !== "number" || typeof ch.end !== "number" || !ch.title) continue;
        const kind = mapChapterKind(ch.title);
        if (!kind) continue;
        const marker = normalizeSkipMarker({
          kind,
          startSeconds: ch.start,
          endSeconds: ch.end,
          source: EXTENSION_ID,
        });
        if (marker) collector.emitSkip(marker);
      }

      const hasSoftTracks = rawTracks.some(
        (t) => Boolean(t.url || t.file) && (t.kind || "").toLowerCase() !== "thumbnails"
      );

      let firstStreamId: string | undefined;
      let firstHeaders: Record<string, string> | undefined;

      for (const s of rawSources) {
        const streamUrl = (s.url || s.file || "").trim();
        if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) continue;

        const streamHeaders = buildAnimeXStreamHeaders(job.providerId, streamUrl, data.headers);
        let quality = typeof s.quality === "string" || typeof s.quality === "number" ? String(s.quality) : "auto";
        let bitrate: number | undefined;
        let codec: string | undefined;
        let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;

        const isHls = Boolean(s.isM3U8 || streamUrl.includes(".m3u8"));
        if (isHls) {
          const m3u8Res = await httpText(streamUrl, {
            headers: streamHeaders,
            timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });
          if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
            const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || streamUrl);
            if (parsed.bestQuality !== "auto") quality = parsed.bestQuality;
            bitrate = parsed.bestBitrate;
            codec = parsed.bestCodec;
            if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
          } else if (!m3u8Res.ok) {
            const classified = classifyHttpFailure(m3u8Res);
            collector.diag(
              m3u8Res.status === 403 ? "FORBIDDEN_HEADERS" : classified.code,
              "playlist",
              `AnimeX ${serverName} playlist returned HTTP ${m3u8Res.status}`,
              { server: serverName, url: streamUrl, httpStatus: m3u8Res.status, retryable: classified.retryable }
            );
            continue;
          }
        }

        const category: AudioCategory = job.type === "dub" ? "dub" : "sub";
        const presentation: StreamPresentation =
          category === "dub" ? "dub" : hasSoftTracks ? "softsub" : "hardsub";

        const source = createStreamSource({
          url: streamUrl,
          format: isHls ? "hls" : undefined,
          quality,
          codec,
          bitrate,
          extensionId: EXTENSION_ID,
          providerAlias: "AnimeX",
          server: serverName,
          category,
          subType: category === "dub" ? "dub" : hasSoftTracks ? "soft" : "hard",
          presentation,
          audioLangs: category === "dub" ? ["en"] : ["ja"],
          burnedInSubLang: presentation === "hardsub" ? "en" : undefined,
          headers: streamHeaders,
          audioTracks,
          latencyMs: Date.now() - jobStart,
          serverBonus: job.providerId === "yuki" ? 26 : job.providerId === "sora" ? 24 : 20,
        });

        if (!firstStreamId) {
          firstStreamId = source.streamId;
          firstHeaders = streamHeaders;
        }
        collector.emitSource(source);
      }

      if (firstStreamId && rawTracks.length > 0) {
        for (const t of rawTracks) {
          const trackUrl = (t.url || t.file || "").trim();
          if (!trackUrl || (t.kind || "").toLowerCase() === "thumbnails") continue;
          const track = normalizeSubtitleTrack({
            url: trackUrl,
            label: t.label || t.lang,
            language: t.lang || t.label,
            isDefault: Boolean(t.default),
            extensionId: EXTENSION_ID,
            sourceExtensionId: EXTENSION_ID,
            boundStreamId: firstStreamId,
            isExternal: false,
            headers: buildAnimeXSubtitleHeaders(trackUrl, firstHeaders),
          });
          if (track) collector.emitSubtitle(track);
        }
      }
    },
    {
      isCancelled: () => isCancelled(req.cancelToken),
      budgetMs: req.budgetMs,
      startedAtMs: startedAt,
    }
  );

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "AnimeX",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:"],

  getSettingsSchema(): SettingField[] {
    return SETTINGS_SCHEMA;
  },

  async resolveStreams(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
    return resolveStreamsInternal(req);
  },

  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({
      anime: req.anime,
      episode: req.episode,
      category: "sub",
      settings: req.settings,
      cancelToken: req.cancelToken,
      budgetMs: req.budgetMs,
      allowStale: req.allowStale,
      sink: req.sink,
    });
    return createEnvelope(res.data.subtitles, {
      startedAtMs: startedAt,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },

  async getSkipMarkers(req: SkipRequest): Promise<ResourceEnvelope<SkipMarker[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({
      anime: { id: req.id, ids: { primary: req.id, ...(req.ids ?? {}) }, title: req.id },
      episode: { number: req.episodeNumber || 1 },
      category: "sub",
      settings: req.settings,
      cancelToken: req.cancelToken,
      budgetMs: req.budgetMs,
      allowStale: req.allowStale,
    });
    return createEnvelope(res.data.skipMarkers, {
      startedAtMs: startedAt,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },
});
