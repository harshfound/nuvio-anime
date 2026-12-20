/**
 * Vesper Extension — Gotaku (Streams + Skip Markers via GotakuPlay)
 *
 * `/api/v1/titles?q=` search -> `?k=11` AES-256-GCM/HKDF-sealed episodes & episode detail ->
 * exhaustively resolves ALL available track types (`soft_sub`, `hard_sub`, `dub`) across ALL
 * servers (`[1, 2]`) concurrently -> GotakuPlay `remote: true` unencrypted HLS (`0x47` MPEG-TS).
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
  type StreamPresentation,
  type StreamRequest,
  type SubtitleType,
} from "../../../../vesper-sdk/sdk";
import { decryptGotakuSealedJson, gotakuPlayExtractor } from "../../extractors/gotakuplay";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  buildBrowserHeaders,
  classifyHttpFailure,
  computeBudgetedTimeout,
  httpBytes,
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
import { normalizeSkipMarker } from "../../../../vesper-sdk/src/lib/media";
import {
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
  runBounded,
} from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "gotaku";
const BAKED_ORIGINS = ["https://gotaku.to"] as const;

interface GotakuSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: GotakuSettings = {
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

interface GotakuTitleItem {
  id?: string | number;
  name?: string;
  name_romaji?: string;
  year?: number | string;
  format?: string;
  episode_count?: number;
}

interface GotakuEpisodeItem {
  id: string | number;
  number: number;
}

interface GotakuEpisodeDetail {
  id?: string | number;
  number?: number;
  hard_sub?: boolean;
  soft_sub?: boolean;
  dub?: boolean;
  servers?: number[];
}

interface GotakuEmbedData {
  url?: string;
  skip?: {
    intro?: [number, number] | { start?: number; end?: number };
    outro?: [number, number] | { start?: number; end?: number };
  };
}

function parseGotakuFormat(raw?: string): AnimeFormat {
  const up = (raw || "").toUpperCase();
  if (up.includes("MOVIE")) return "MOVIE";
  if (up.includes("OVA")) return "OVA";
  if (up.includes("ONA")) return "ONA";
  if (up.includes("SPECIAL")) return "SPECIAL";
  if (up.includes("TV")) return "TV";
  return "UNKNOWN";
}

function getOrigins(settings: GotakuSettings): string[] {
  return resolveMirrors("gotaku", BAKED_ORIGINS, settings.customOrigin);
}

async function fetchSealedJson<T>(
  origin: string,
  path: string,
  timeoutMs: number,
  cancelToken?: string
): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; message: string; retryable: boolean }> {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${origin}${path}${sep}k=11`;
  const res = await httpBytes(url, {
    headers: buildBrowserHeaders(origin, { Accept: "*/*" }),
    timeoutMs,
    cancelToken,
  });

  if (!res.ok || !res.bodyBase64) {
    const classified = classifyHttpFailure(res);
    return {
      ok: false,
      status: res.status,
      code: classified.code,
      message: `${url} returned HTTP ${res.status}`,
      retryable: classified.retryable,
    };
  }

  try {
    const decoded = await decryptGotakuSealedJson<T>(res.bodyBase64);
    return { ok: true, data: decoded };
  } catch (err) {
    return {
      ok: false,
      status: res.status,
      code: "KEY_EXPIRED",
      message: `Gotaku seal decryption failed: ${err instanceof Error ? err.message : String(err)}`,
      retryable: false,
    };
  }
}

async function resolveGotakuTitle(
  req: StreamRequest,
  origins: readonly string[],
  startedAt: number,
  collector: ReturnType<typeof createStreamCollector>
): Promise<{ titleId: string; origin: string; failedWithHttp?: boolean } | null> {
  const customId = req.anime.ids?.custom?.gotaku;
  if (customId) return { titleId: customId, origin: origins[0] ?? BAKED_ORIGINS[0] };

  let sawHttpError = false;
  const swr = await withSwrCache<{ titleId: string; origin: string } | null>(
    {
      key: `gotaku:title:v1:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.titleId),
    },
    async () => {
      const queries = buildSearchQueries(req.anime);
      let best: { titleId: string; origin: string; score: number } | null = null;

      for (const q of queries) {
        if (isCancelled(req.cancelToken)) break;
        for (const origin of origins) {
          const circuitKey = `gotaku:${origin}`;
          if (isCircuitOpen(circuitKey)) {
            sawHttpError = true;
            collector.diag("RATE_LIMITED", "search", `Gotaku search cooling down on ${origin} after rate limit.`, {
              retryable: true,
            });
            continue;
          }

          const res = await httpText(`${origin}/api/v1/titles?q=${encodeURIComponent(q)}`, {
            headers: buildBrowserHeaders(origin, { Accept: "application/json" }),
            timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });

          if (!res.ok || !res.body) {
            sawHttpError = true;
            const classified = classifyHttpFailure(res);
            if (res.status === 0 || res.status === 403 || res.status === 429 || res.status >= 500) {
              recordCircuitFailure(circuitKey, { threshold: res.status === 429 ? 1 : 2, cooldownMs: 60_000 });
            }
            collector.diag(classified.code, "search", `Gotaku search returned HTTP ${res.status}`, {
              httpStatus: res.status,
              retryable: classified.retryable,
            });
            continue;
          }
          recordCircuitSuccess(circuitKey);

          let items: GotakuTitleItem[] = [];
          try {
            const parsed = JSON.parse(res.body) as { data?: GotakuTitleItem[] };
            if (Array.isArray(parsed.data)) items = parsed.data;
          } catch {
            continue;
          }

          const candidates: MatchCandidate[] = items
            .filter((it) => it?.id !== undefined && it?.id !== null)
            .map((it) => {
              const yearNum = typeof it.year === "number" ? it.year : Number.parseInt(String(it.year ?? ""), 10);
              return {
                id: String(it.id),
                title: (it.name || it.name_romaji || String(it.id)).trim(),
                titles: {
                  primary: (it.name || it.name_romaji || String(it.id)).trim(),
                  english: it.name ?? null,
                  romaji: it.name_romaji ?? null,
                },
                format: parseGotakuFormat(it.format),
                year: Number.isFinite(yearNum) ? yearNum : null,
                episodeCount: typeof it.episode_count === "number" ? it.episode_count : null,
              };
            });

          const match = resolveBestAnimeMatch(req.anime, candidates, 380);
          if (match && (!best || match.matchScore > best.score)) {
            best = { titleId: match.id, origin, score: match.matchScore };
            if (match.matchScore >= 760) break;
          }
          if (items.length > 0) break;
        }
        if (best && best.score >= 760) break;
      }

      return best ? { titleId: best.titleId, origin: best.origin } : null;
    }
  );

  if (!swr.value && sawHttpError) return { titleId: "", origin: "", failedWithHttp: true };
  return swr.value;
}

async function fetchGotakuEpisodes(
  origins: readonly string[],
  titleId: string,
  req: StreamRequest,
  startedAt: number
): Promise<{ episodes: GotakuEpisodeItem[]; origin: string }> {
  const swr = await withSwrCache<{ episodes: GotakuEpisodeItem[]; origin: string }>(
    {
      key: `gotaku:eps:v2:${titleId}`,
      ttlMs: 20 * 60_000,
      staleWhileRevalidateMs: 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => v.episodes.length > 0,
    },
    async () => {
      for (const origin of origins) {
        if (isCancelled(req.cancelToken)) break;
        const res = await fetchSealedJson<{ data?: Array<{ id?: string | number; number?: number | string }> }>(
          origin,
          `/api/v1/titles/${encodeURIComponent(titleId)}/episodes`,
          computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
          req.cancelToken
        );
        if (!res.ok || !Array.isArray(res.data?.data)) continue;
        const out: GotakuEpisodeItem[] = [];
        for (const ep of res.data.data) {
          const num = Number(ep.number);
          if (ep.id !== undefined && Number.isFinite(num)) {
            out.push({ id: ep.id, number: num });
          }
        }
        if (out.length > 0) return { episodes: out, origin };
      }
      return { episodes: [], origin: origins[0] ?? BAKED_ORIGINS[0] };
    }
  );
  return swr.value;
}

function extractSkipRange(
  raw: [number, number] | { start?: number; end?: number } | undefined
): { start: number; end: number } | null {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length >= 2) {
    return { start: Number(raw[0]), end: Number(raw[1]) };
  }
  if (!Array.isArray(raw) && typeof raw.start === "number" && typeof raw.end === "number") {
    return { start: raw.start, end: raw.end };
  }
  return null;
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = getOrigins(settings);

  const show = await resolveGotakuTitle(req, origins, startedAt, collector);
  if (!show || !show.titleId) {
    if (!show?.failedWithHttp) {
      collector.diag("NO_MATCH", "search", `No Gotaku match found for "${req.anime.title}".`);
    }
    return collector.finalize();
  }

  const orderedOrigins = [show.origin, ...origins.filter((o) => o !== show.origin)];
  const epLookup = await fetchGotakuEpisodes(orderedOrigins, show.titleId, req, startedAt);
  const episodes = epLookup.episodes;
  const activeOrigin = epLookup.origin;
  const ep = findEpisodeMatch(episodes, req.episode);
  if (!ep) {
    collector.diag(
      "NO_EPISODES",
      "resolve",
      `Episode ${req.episode.number} not found for Gotaku title #${show.titleId} (${episodes.length} episodes).`
    );
    return collector.finalize();
  }

  const detailRes = await fetchSealedJson<{ data?: GotakuEpisodeDetail }>(
    activeOrigin,
    `/api/v1/episodes/${encodeURIComponent(String(ep.id))}`,
    computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
    req.cancelToken
  );
  if (!detailRes.ok || !detailRes.data?.data) {
    collector.diag(
      (detailRes.ok ? "NO_SERVERS" : detailRes.code) as never,
      "servers",
      detailRes.ok ? `Gotaku episode #${ep.id} returned empty detail` : detailRes.message
    );
    return collector.finalize();
  }

  const detail = detailRes.data.data;
  const serverIds = Array.isArray(detail.servers) && detail.servers.length > 0 ? detail.servers : [1];

  interface GotakuJob {
    apiType: "soft_sub" | "hard_sub" | "dub";
    category: AudioCategory;
    subType: SubtitleType;
    presentation: StreamPresentation;
    serverIndex: number;
    label: string;
  }

  const jobs: GotakuJob[] = [];
  if (req.category === "all" || req.category === "sub") {
    if (detail.hard_sub) {
      for (const s of serverIds) {
        jobs.push({
          apiType: "hard_sub",
          category: "sub",
          subType: "hard",
          presentation: "hardsub",
          serverIndex: s,
          label: `Gotaku S${s} (Hardsub)`,
        });
      }
    }
    if (detail.soft_sub) {
      for (const s of serverIds) {
        jobs.push({
          apiType: "soft_sub",
          category: "sub",
          subType: "soft",
          presentation: "softsub",
          serverIndex: s,
          label: `Gotaku S${s} (Softsub)`,
        });
      }
    }
  }
  if ((req.category === "all" || req.category === "dub") && detail.dub) {
    for (const s of serverIds) {
      jobs.push({
        apiType: "dub",
        category: "dub",
        subType: "dub",
        presentation: "dub",
        serverIndex: s,
        label: `Gotaku S${s} (Dub)`,
      });
    }
  }

  if (jobs.length === 0) {
    collector.diag("NO_SERVERS", "servers", `No Gotaku servers available for episode ${ep.number}.`);
    return collector.finalize();
  }

  collector.emitProgress("extract", 0, jobs.length);
  let completed = 0;

  await runBounded(
    jobs,
    4,
    async (job) => {
      if (isCancelled(req.cancelToken)) return;

      const embedRes = await fetchSealedJson<{ data?: GotakuEmbedData }>(
        activeOrigin,
        `/api/v1/episodes/${encodeURIComponent(String(ep.id))}/embed?type=${encodeURIComponent(job.apiType)}&server=${encodeURIComponent(String(job.serverIndex))}`,
        computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
        req.cancelToken
      );

      completed += 1;
      collector.emitProgress("extract", completed, jobs.length);

      if (!embedRes.ok || !embedRes.data?.data?.url) {
        if (!embedRes.ok) {
          collector.diag(embedRes.code as never, "servers", `Gotaku ${job.label}: ${embedRes.message}`, {
            server: job.label,
            httpStatus: embedRes.status,
            retryable: embedRes.retryable,
          });
        }
        return;
      }

      const embedData = embedRes.data.data;
      const introRange = extractSkipRange(embedData.skip?.intro);
      if (introRange) {
        const m = normalizeSkipMarker({
          kind: "intro",
          startSeconds: introRange.start,
          endSeconds: introRange.end,
          source: EXTENSION_ID,
        });
        if (m) collector.emitSkip(m);
      }
      const outroRange = extractSkipRange(embedData.skip?.outro);
      if (outroRange) {
        const m = normalizeSkipMarker({
          kind: "outro",
          startSeconds: outroRange.start,
          endSeconds: outroRange.end,
          source: EXTENSION_ID,
        });
        if (m) collector.emitSkip(m);
      }

      const extracted = await gotakuPlayExtractor.extract({
        embedUrl: embedData.url!,
        referer: `${activeOrigin}/`,
        extensionId: EXTENSION_ID,
        providerAlias: "Gotaku",
        server: job.label,
        category: job.category,
        subType: job.subType,
        presentation: job.presentation,
        serverIndex: job.serverIndex,
        serverBonus: job.serverIndex === 1 ? 24 : 18,
        timeoutMs: computeBudgetedTimeout(7_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      } as Parameters<typeof gotakuPlayExtractor.extract>[0]);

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

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Gotaku",
  version: "1.0.0",
  resources: ["streams", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "gotaku:"],

  getSettingsSchema(): SettingField[] {
    return SETTINGS_SCHEMA;
  },

  async resolveStreams(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
    return resolveStreamsInternal(req);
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
