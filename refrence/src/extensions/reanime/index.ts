/**
 * Vesper Extension — Re:Anime (Streams + Styled .ass Subtitles + Chapters via FlixCloud)
 *
 * Direct 1-hop AniList/MAL ID lookup (`/api/flix/{anilistId}/{ep}?mal={malId}`) ->
 * resolves ALL available FlixCloud servers (HD-1 dual-audio, HD-2 dual-audio, H-SUB hardsub)
 * concurrently via pure-QuickJS WASM VM + AES-CBC + XOR playlist decryption.
 */

import {
  defineExtension,
  type AnimeFormat,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type SkipMarker,
  type SkipRequest,
  type StreamBundle,
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { flixCloudExtractor } from "../../extractors/flixcloud";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  buildBrowserHeaders,
  classifyHttpFailure,
  computeBudgetedTimeout,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import {
  buildSearchQueries,
  resolveBestAnimeMatch,
  resolveNamespaceId,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import {
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
  runBounded,
} from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "reanime";
const BAKED_ORIGINS = ["https://reanime.cz", "https://reanime.to"] as const;

interface ReAnimeSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: ReAnimeSettings = {
  customOrigin: "",
};

const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customOrigin",
    label: "Custom Origin Override",
    type: "text",
    default: "",
    group: "network",
    description: "Optional mirror override (empty uses OTA mirrors.json).",
  },
];

interface ReAnimeRawServer {
  $id?: string;
  serverName?: string;
  dataLink?: string;
  dataType?: string;
  softsub?: boolean;
  hardsub?: boolean;
}

interface ReAnimeFlixResponse {
  success?: boolean;
  servers?: ReAnimeRawServer[];
}

interface ResolvedTarget {
  serverName: string;
  dataLink: string;
  hasSub: boolean;
  hasDub: boolean;
  isHardsub: boolean;
}

function getOrigins(settings: ReAnimeSettings): string[] {
  return resolveMirrors("reanime", BAKED_ORIGINS, settings.customOrigin);
}

function parseReAnimeFormat(raw?: string | null): AnimeFormat {
  const up = (raw || "").toUpperCase();
  if (up === "TV_SHORT") return "TV_SHORT";
  if (up === "MOVIE") return "MOVIE";
  if (up === "OVA") return "OVA";
  if (up === "ONA") return "ONA";
  if (up === "SPECIAL") return "SPECIAL";
  if (up === "TV") return "TV";
  return "UNKNOWN";
}

async function resolveAnilistViaSearch(
  req: StreamRequest,
  origins: readonly string[],
  startedAt: number
): Promise<number | null> {
  const swr = await withSwrCache<number | null>(
    {
      key: `reanime:search-al:v1:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => typeof v === "number" && v > 0,
    },
    async () => {
      const queries = buildSearchQueries(req.anime).slice(0, 3);
      const primaryOrigin = origins[0] ?? BAKED_ORIGINS[0];
      const pages = await Promise.all(
        queries.map(async (q) => {
          if (isCancelled(req.cancelToken)) return [];
          for (const origin of origins.length > 0 ? origins : [primaryOrigin]) {
            const res = await httpText(`${origin}/api/v1/search?q=${encodeURIComponent(q)}&limit=10&offset=0`, {
              headers: buildBrowserHeaders(origin, { Accept: "application/json" }),
              timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
              cancelToken: req.cancelToken,
            });
            if (!res.ok || !res.body) continue;
            try {
              const json = JSON.parse(res.body) as {
                results?: Array<{
                  anime_id?: string;
                  anilist_id?: number;
                  title?: { english?: string | null; romaji?: string | null; native?: string | null };
                  format?: string | null;
                  season_year?: number | null;
                  episodes?: number | null;
                }>;
              };
              if (Array.isArray(json.results)) return json.results;
            } catch {
              // try next mirror
            }
          }
          return [];
        })
      );

      const seen = new Set<number>();
      const cands: MatchCandidate[] = [];
      for (const list of pages) {
        for (const r of list) {
          if (typeof r.anilist_id !== "number" || r.anilist_id <= 0 || seen.has(r.anilist_id)) continue;
          seen.add(r.anilist_id);
          const eng = r.title?.english || null;
          const rom = r.title?.romaji || null;
          cands.push({
            id: String(r.anilist_id),
            ids: { anilist: r.anilist_id },
            title: eng || rom || r.anime_id || String(r.anilist_id),
            titles: {
              primary: eng || rom || String(r.anilist_id),
              english: eng,
              romaji: rom,
              native: r.title?.native ?? null,
            },
            format: parseReAnimeFormat(r.format),
            year: typeof r.season_year === "number" ? r.season_year : null,
            episodeCount: typeof r.episodes === "number" ? r.episodes : null,
          });
        }
      }

      const best = resolveBestAnimeMatch(req.anime, cands, 420);
      return best ? Number(best.id) : null;
    }
  );
  return swr.value;
}

async function fetchReAnimeServersByPath(
  cacheKey: string,
  path: string,
  origins: readonly string[],
  req: { budgetMs?: number; cancelToken?: string; allowStale?: boolean },
  startedAt: number
): Promise<
  | { ok: true; origin: string; servers: ReAnimeRawServer[] }
  | { ok: false; status: number; code: string; message: string; retryable: boolean }
> {
  const swr = await withSwrCache<
    | { ok: true; origin: string; servers: ReAnimeRawServer[] }
    | { ok: false; status: number; code: string; message: string; retryable: boolean }
  >(
    {
      key: cacheKey,
      ttlMs: 10 * 60_000,
      staleWhileRevalidateMs: 30 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => v.ok && v.servers.length > 0,
    },
    async () => {
      let lastStatus = 0;
      let lastCode = "UPSTREAM_DOWN";
      let lastMessage = "No healthy Re:Anime mirror available.";
      let lastRetryable = true;

      for (const origin of origins) {
        if (isCancelled(req.cancelToken)) {
          return { ok: false, status: 499, code: "CANCELLED", message: "Cancelled.", retryable: false };
        }
        const circuitKey = `reanime:${origin}`;
        if (isCircuitOpen(circuitKey)) continue;

        const res = await httpText(`${origin}${path}`, {
          headers: buildBrowserHeaders(origin, { Accept: "application/json" }),
          timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });

        if (res.ok && res.body) {
          try {
            const json = JSON.parse(res.body) as ReAnimeFlixResponse;
            if (Array.isArray(json.servers)) {
              recordCircuitSuccess(circuitKey);
              return { ok: true, origin, servers: json.servers };
            }
          } catch {
            lastCode = "MALFORMED_RESPONSE";
            lastMessage = `Re:Anime returned invalid JSON for ${path}`;
            continue;
          }
        }

        lastStatus = res.status;
        const classified = classifyHttpFailure(res);
        lastCode = classified.code;
        lastMessage = `${origin}${path} returned HTTP ${res.status}`;
        lastRetryable = classified.retryable;
        if (classified.retryable || res.status === 0 || res.status === 403 || res.status >= 500) {
          recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
          continue;
        }
        break;
      }

      return { ok: false, status: lastStatus, code: lastCode, message: lastMessage, retryable: lastRetryable };
    }
  );

  return swr.value;
}

function consolidateTargets(rawServers: ReAnimeRawServer[], category: StreamRequest["category"]): ResolvedTarget[] {
  const byLink = new Map<string, ResolvedTarget>();

  for (const srv of rawServers) {
    const link = (srv.dataLink || "").trim();
    if (!link || !/^https?:\/\//i.test(link)) continue;
    const type = (srv.dataType || "sub").toLowerCase();
    const isHardsub = Boolean(srv.hardsub) || (srv.serverName || "").toUpperCase().includes("H-SUB");

    const existing = byLink.get(link);
    if (existing) {
      if (type === "dub") existing.hasDub = true;
      else existing.hasSub = true;
      if (isHardsub) existing.isHardsub = true;
    } else {
      byLink.set(link, {
        serverName: (srv.serverName || "FlixCloud").trim(),
        dataLink: link,
        hasSub: type !== "dub",
        hasDub: type === "dub",
        isHardsub,
      });
    }
  }

  const filtered = [...byLink.values()].filter((t) => {
    if (category === "all") return true;
    if (category === "dub") return t.hasDub;
    if (category === "sub") return t.hasSub;
    return false;
  });

  // Prioritize fastest/most-reliable dual-audio edge (HD-2) first, hardsub backup last.
  const rank = (t: ResolvedTarget): number => {
    if (t.isHardsub) return 3;
    const name = t.serverName.toUpperCase();
    if (name.includes("HD-2")) return 0;
    if (name.includes("HD-1")) return 1;
    return 2;
  };
  return filtered.sort((a, b) => rank(a) - rank(b));
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = getOrigins(settings);

  const rawAnilist = resolveNamespaceId(req.anime.id, req.anime.ids, "anilist");
  let anilistId = rawAnilist ? Number(rawAnilist) : 0;
  const rawMal = resolveNamespaceId(req.anime.id, req.anime.ids, "mal");
  const malId = rawMal ? Number(rawMal) : undefined;
  const rawTmdb = resolveNamespaceId(req.anime.id, req.anime.ids, "tmdb");
  const tmdbId = rawTmdb ? Number(rawTmdb) : 0;

  const epCandidates: number[] = [req.episode.number];
  if (
    typeof req.episode.absoluteNumber === "number" &&
    req.episode.absoluteNumber > 0 &&
    req.episode.absoluteNumber !== req.episode.number
  ) {
    epCandidates.push(req.episode.absoluteNumber);
  }

  let origin = origins[0] ?? BAKED_ORIGINS[0];
  let rawServers: ReAnimeRawServer[] = [];

  if (!Number.isFinite(anilistId) || anilistId <= 0) {
    if (Number.isFinite(tmdbId) && tmdbId > 0) {
      const season = req.episode.seasonNumber || 1;
      for (const epNum of epCandidates) {
        if (isCancelled(req.cancelToken)) break;
        const res = await fetchReAnimeServersByPath(
          `reanime:tmdb:v1:${tmdbId}:${season}:${epNum}`,
          `/api/flix/0/${encodeURIComponent(String(epNum))}?tmdb=${encodeURIComponent(String(tmdbId))}&season=${encodeURIComponent(String(season))}`,
          origins,
          req,
          startedAt
        );
        if (res.ok && res.servers.length > 0) {
          origin = res.origin;
          rawServers = res.servers;
          break;
        }
      }
    }

    if (rawServers.length === 0) {
      const foundAl = await resolveAnilistViaSearch(req, origins, startedAt);
      if (foundAl && foundAl > 0) anilistId = foundAl;
    }
  }

  if (rawServers.length === 0) {
    if (!Number.isFinite(anilistId) || anilistId <= 0) {
      collector.diag("NO_MATCH", "resolve", `Re:Anime could not resolve AniList/TMDB match for "${req.anime.title}".`);
      return collector.finalize();
    }

    const query = malId ? `?mal=${encodeURIComponent(String(malId))}` : "";
    for (const epNum of epCandidates) {
      if (isCancelled(req.cancelToken)) break;
      const res = await fetchReAnimeServersByPath(
        `reanime:flix:v1:${anilistId}:${epNum}`,
        `/api/flix/${encodeURIComponent(String(anilistId))}/${encodeURIComponent(String(epNum))}${query}`,
        origins,
        req,
        startedAt
      );
      if (res.ok && res.servers.length > 0) {
        origin = res.origin;
        rawServers = res.servers;
        break;
      }
      if (!res.ok) {
        collector.diag(res.code as never, "servers", res.message, {
          httpStatus: res.status,
          retryable: res.retryable,
        });
      }
    }
  }

  const targets = consolidateTargets(rawServers, req.category);
  if (targets.length === 0) {
    collector.diag(
      "NO_SERVERS",
      "servers",
      `No Re:Anime servers available for anilist:${anilistId} ep ${req.episode.number}.`
    );
    return collector.finalize();
  }

  const hasPrimary = targets.some((t) => !t.isHardsub);
  collector.emitProgress("extract", 0, targets.length);
  let completed = 0;

  const extractTarget = async (target: ResolvedTarget): Promise<boolean> => {
    if (isCancelled(req.cancelToken)) return false;

    const requestedCategory: AudioCategory =
      req.category === "dub" ? "dub" : target.hasSub ? "sub" : "dub";

    const baseCapMs = target.isHardsub && hasPrimary ? 5_500 : 16_000;
    const extracted = await flixCloudExtractor.extract({
      embedUrl: target.dataLink,
      referer: `${origin}/`,
      extensionId: EXTENSION_ID,
      providerAlias: "Re:Anime",
      server: target.serverName,
      category: requestedCategory,
      subType: target.isHardsub ? "hard" : requestedCategory === "dub" ? "dub" : "soft",
      isHardsub: target.isHardsub,
      hasDualAudioHint: target.hasSub && target.hasDub,
      serverBonus: target.isHardsub ? 5 : 28,
      allowStale: req.allowStale,
      timeoutMs: computeBudgetedTimeout(baseCapMs, req.budgetMs ? Math.max(4_000, req.budgetMs - 1_200) : undefined, startedAt),
      cancelToken: req.cancelToken,
    } as Parameters<typeof flixCloudExtractor.extract>[0]);

    completed += 1;
    collector.emitProgress("extract", completed, targets.length);

    for (const s of extracted.sources) collector.emitSource(s);
    for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
    for (const skip of extracted.skipMarkers) collector.emitSkip(skip);
    for (const d of extracted.diagnostics) collector.emitDiagnostic(d);
    return extracted.sources.length > 0;
  };

  await runBounded(targets, 3, extractTarget, {
    isCancelled: () => isCancelled(req.cancelToken),
    budgetMs: req.budgetMs,
    startedAtMs: startedAt,
  });

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Re:Anime",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "tmdb:", "kitsu:", "reanime:"],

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
