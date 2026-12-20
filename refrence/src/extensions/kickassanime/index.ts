/**
 * Vesper Extension — KickAssAnime (Streams + Subtitles via Krussdomi Cat-Player)
 *
 * Mirror failover via `mirrors.json` ("kickassanime") -> POST /api/search ->
 * /api/show/{slug} -> O(1) targeted episode page lookup (handles 1000+ ep shows
 * like One Piece in 1 request) -> /api/show/{slug}/episode/... -> Krussdomi extractor.
 */

import {
  defineExtension,
  type AnimeFormat,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type StreamBundle,
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { krussdomiExtractor } from "../../extractors/krussdomi";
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
  findEpisodeMatch,
  resolveBestAnimeMatch,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import {
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
  runBounded,
} from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "kickassanime";
const BAKED_ORIGINS = ["https://kaa.lt", "https://kaa.mx", "https://kickassanime.am"] as const;

interface KaaSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: KaaSettings = {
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

interface KaaSearchItem {
  slug?: string;
  title?: string;
  title_en?: string;
  title_original?: string;
  type?: string;
  year?: number;
  start_date?: string;
  episode_count?: number;
}

interface KaaEpisodeItem {
  slug: string;
  episode_number: number;
  episode_string: string;
}

function parseKaaFormat(raw?: string): AnimeFormat {
  const up = (raw || "").toUpperCase();
  if (up === "MOVIE") return "MOVIE";
  if (up === "OVA") return "OVA";
  if (up === "ONA") return "ONA";
  if (up === "SPECIAL") return "SPECIAL";
  if (up === "TV" || up === "SERIES") return "TV";
  return "UNKNOWN";
}

function getOrigins(settings: KaaSettings): string[] {
  return resolveMirrors("kickassanime", BAKED_ORIGINS, settings.customOrigin);
}

async function requestKaaJson<T>(
  path: string,
  origins: readonly string[],
  opts: { method?: "GET" | "POST"; body?: string; timeoutMs: number; cancelToken?: string }
): Promise<{ ok: true; origin: string; data: T } | { ok: false; status: number; code: string }> {
  let lastStatus = 0;
  let lastCode = "UPSTREAM_DOWN";

  for (const origin of origins) {
    if (isCancelled(opts.cancelToken)) return { ok: false, status: 499, code: "CANCELLED" };
    const circuitKey = `kaa:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const res = await httpText(`${origin}${path}`, {
      method: opts.method ?? "GET",
      headers: buildBrowserHeaders(origin, {
        Accept: "application/json",
        ...(opts.body ? { "Content-Type": "application/json", Origin: origin } : {}),
      }),
      body: opts.body,
      timeoutMs: opts.timeoutMs,
      cancelToken: opts.cancelToken,
    });

    if (res.ok && res.body) {
      try {
        const data = JSON.parse(res.body) as T;
        recordCircuitSuccess(circuitKey);
        return { ok: true, origin, data };
      } catch {
        lastCode = "MALFORMED_RESPONSE";
        continue;
      }
    }

    lastStatus = res.status;
    const classified = classifyHttpFailure(res);
    lastCode = classified.code;
    if (classified.retryable || res.status === 0 || res.status === 403 || res.status >= 500) {
      recordCircuitFailure(circuitKey, { threshold: 4, cooldownMs: 45_000 });
      continue;
    }
    break;
  }

  return { ok: false, status: lastStatus, code: lastCode };
}

async function resolveShow(
  req: StreamRequest | SubtitleRequest,
  origins: readonly string[],
  startedAt: number
): Promise<{ slug: string; origin: string } | null> {
  const customSlug = req.anime.ids?.custom?.kaa;
  if (customSlug) return { slug: customSlug, origin: origins[0] ?? BAKED_ORIGINS[0] };

  const swr = await withSwrCache<{ slug: string; origin: string } | null>(
    {
      key: `kaa:show:v1:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.slug),
    },
    async () => {
      const queries = buildSearchQueries(req.anime);
      let best: { slug: string; origin: string; score: number } | null = null;

      for (const q of queries) {
        if (isCancelled(req.cancelToken)) break;
        const res = await requestKaaJson<KaaSearchItem[]>("/api/search", origins, {
          method: "POST",
          body: JSON.stringify({ query: q }),
          timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });
        if (!res.ok || !Array.isArray(res.data)) continue;

        const candidates: MatchCandidate[] = res.data
          .filter((item): item is KaaSearchItem & { slug: string } => Boolean(item?.slug))
          .map((item) => {
            const parsedYear = typeof item.year === "number"
              ? item.year
              : Number.parseInt(String(item.start_date || "").slice(0, 4), 10);
            return {
              id: item.slug,
              title: item.title_en || item.title || item.slug,
              titles: {
                primary: item.title_en || item.title || item.slug,
                english: item.title_en ?? null,
                romaji: item.title ?? null,
                native: item.title_original ?? null,
              },
              format: parseKaaFormat(item.type),
              year: Number.isFinite(parsedYear) && parsedYear > 1900 ? parsedYear : null,
              episodeCount: typeof item.episode_count === "number" ? item.episode_count : null,
            };
          });

        const match = resolveBestAnimeMatch(req.anime, candidates, 400);
        if (match && (!best || match.matchScore > best.score)) {
          best = { slug: match.id, origin: res.origin, score: match.matchScore };
          if (match.matchScore >= 760) break;
        }
      }

      return best ? { slug: best.slug, origin: best.origin } : null;
    }
  );

  return swr.value;
}

async function fetchShowLocales(
  origin: string,
  slug: string,
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<string[]> {
  const swr = await withSwrCache<string[]>(
    {
      key: `kaa:locales:v1:${slug}`,
      ttlMs: 6 * 60 * 60_000,
      staleWhileRevalidateMs: 24 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => v.length > 0,
    },
    async () => {
      const res = await requestKaaJson<{ locales?: string[] }>(`/api/show/${encodeURIComponent(slug)}`, [origin], {
        timeoutMs: computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });
      return res.ok && Array.isArray(res.data.locales) ? res.data.locales : ["ja-JP"];
    }
  );
  return swr.value.length > 0 ? swr.value : ["ja-JP"];
}

/**
 * Fetches a single page of KAA episodes (100/page) and maps to `{ number, slug, episode_string }`.
 */
async function fetchEpisodePage(
  origin: string,
  slug: string,
  locale: string,
  page: number,
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<{ items: Array<KaaEpisodeItem & { number: number }>; pageCount: number }> {
  const swr = await withSwrCache<{ items: Array<KaaEpisodeItem & { number: number }>; pageCount: number }>(
    {
      key: `kaa:eppage:v1:${slug}:${locale}:p${page}`,
      ttlMs: 15 * 60_000,
      staleWhileRevalidateMs: 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => v.items.length > 0,
    },
    async () => {
      const res = await requestKaaJson<{
        result?: KaaEpisodeItem[];
        pages?: Array<{ number?: number }>;
      }>(
        `/api/show/${encodeURIComponent(slug)}/episodes?ep=1&lang=${encodeURIComponent(locale)}&page=${page}`,
        [origin],
        {
          timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        }
      );
      if (!res.ok || !Array.isArray(res.data.result)) {
        return { items: [], pageCount: 1 };
      }
      const items = res.data.result
        .filter((e) => Boolean(e?.slug) && Number.isFinite(Number(e.episode_number)))
        .map((e) => ({
          slug: e.slug,
          episode_number: Number(e.episode_number),
          episode_string: e.episode_string || String(e.episode_number),
          number: Number(e.episode_number),
        }));
      return {
        items,
        pageCount: Array.isArray(res.data.pages) && res.data.pages.length > 0 ? res.data.pages.length : 1,
      };
    }
  );
  return swr.value;
}

/**
 * O(1) targeted episode lookup for both short seasonal shows and 1000+ episode long-runners:
 * calculates `Math.ceil(ep / 100)` first instead of linearly scanning pages 1..12.
 */
async function findKaaEpisode(
  origin: string,
  slug: string,
  locale: string,
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<(KaaEpisodeItem & { number: number }) | undefined> {
  const targetNum = req.episode.number > 0 ? req.episode.number : 1;
  const guessedPage = Math.max(1, Math.ceil(targetNum / 100));

  const tried = new Set<number>();
  const probeOrder: number[] = [guessedPage];
  if (typeof req.episode.absoluteNumber === "number" && req.episode.absoluteNumber > 0) {
    const absPage = Math.max(1, Math.ceil(req.episode.absoluteNumber / 100));
    if (!probeOrder.includes(absPage)) probeOrder.push(absPage);
  }
  if (guessedPage > 1 && !probeOrder.includes(guessedPage - 1)) probeOrder.push(guessedPage - 1);
  if (!probeOrder.includes(guessedPage + 1)) probeOrder.push(guessedPage + 1);
  if (!probeOrder.includes(1)) probeOrder.push(1);

  let maxPage = 1;
  for (const page of probeOrder) {
    if (isCancelled(req.cancelToken)) return undefined;
    if (tried.has(page)) continue;
    if (tried.size > 0 && page > maxPage) continue;
    tried.add(page);

    const res = await fetchEpisodePage(origin, slug, locale, page, req, startedAt);
    maxPage = Math.max(maxPage, res.pageCount);
    const hit = findEpisodeMatch(res.items, req.episode);
    if (hit) return hit;
  }

  return undefined;
}

function selectLocalesForCategory(locales: string[], category: StreamRequest["category"]): Array<{ locale: string; category: AudioCategory }> {
  const out: Array<{ locale: string; category: AudioCategory }> = [];
  const hasJa = locales.find((l) => l.toLowerCase().startsWith("ja"));
  const hasEn = locales.find((l) => l.toLowerCase().startsWith("en"));

  if (category === "all" || category === "sub") {
    out.push({ locale: hasJa || locales[0] || "ja-JP", category: "sub" });
  }
  if ((category === "all" || category === "dub") && hasEn) {
    out.push({ locale: hasEn, category: "dub" });
  }
  return out;
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = getOrigins(settings);

  const show = await resolveShow(req, origins, startedAt);
  if (!show) {
    collector.diag("NO_MATCH", "search", `No KickAssAnime match found for "${req.anime.title}".`);
    return collector.finalize();
  }

  const locales = await fetchShowLocales(show.origin, show.slug, req, startedAt);
  const targets = selectLocalesForCategory(locales, req.category);

  await runBounded(
    targets,
    2,
    async (target) => {
      if (isCancelled(req.cancelToken)) return;

      const ep = await findKaaEpisode(show.origin, show.slug, target.locale, req, startedAt);
      if (!ep) {
        collector.diag(
          "NO_EPISODES",
          "resolve",
          `Episode ${req.episode.number} not found on KickAssAnime (${show.slug}, ${target.locale}).`
        );
        return;
      }

      const epPath = `/api/show/${encodeURIComponent(show.slug)}/episode/ep-${encodeURIComponent(ep.episode_string)}-${encodeURIComponent(ep.slug)}`;
      const epRes = await requestKaaJson<{
        servers?: Array<{ name?: string; shortName?: string; src?: string }>;
      }>(epPath, [show.origin], {
        timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });

      if (!epRes.ok || !Array.isArray(epRes.data.servers) || epRes.data.servers.length === 0) {
        collector.diag("NO_SERVERS", "servers", `No KickAssAnime servers for ${show.slug} ep ${ep.episode_string}.`, {
          httpStatus: epRes.ok ? 200 : epRes.status,
        });
        return;
      }

      const servers = epRes.data.servers.filter((s) => Boolean(s.src) && krussdomiExtractor.canHandle(s.src!));
      collector.emitProgress("extract", 0, servers.length);
      let done = 0;

      await runBounded(
        servers,
        6,
        async (srv) => {
          if (isCancelled(req.cancelToken) || !srv.src) return;
          const presentation = target.category === "dub" ? "dub" : "softsub";
          const extracted = await krussdomiExtractor.extract({
            embedUrl: srv.src,
            referer: `${show.origin}/`,
            extensionId: EXTENSION_ID,
            server: `${srv.shortName || srv.name || "Cat-Player"} (${target.locale})`,
            category: target.category,
            subType: target.category === "dub" ? "dub" : "soft",
            presentation,
            serverBonus: 20,
            timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });
          done += 1;
          collector.emitProgress("extract", done, servers.length);

          for (const s of extracted.sources) collector.emitSource(s);
          for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
          for (const skip of extracted.skipMarkers) collector.emitSkip(skip);
          for (const d of extracted.diagnostics) collector.emitDiagnostic(d);
        },
        {
          isCancelled: () => isCancelled(req.cancelToken),
          budgetMs: req.budgetMs,
          startedAtMs: startedAt,
        }
      );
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
  name: "KickAssAnime",
  version: "1.0.0",
  resources: ["streams", "subtitles"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "kaa:"],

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

    let tracks = res.data.subtitles;
    if (req.preferredLanguages && req.preferredLanguages.length > 0) {
      const prefs = new Set(req.preferredLanguages.map((l) => l.toLowerCase()));
      tracks = [...tracks].sort((a, b) => (prefs.has(a.language) ? 0 : 1) - (prefs.has(b.language) ? 0 : 1));
    }

    return createEnvelope(tracks, {
      startedAtMs: startedAt,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },
});
