/**
 * Vesper Extension — AniLight (Pure REST JSON · 1080p MP4 + HLS Backup + Multi-Lang VTT + OP/ED Skip)
 *
 * Pipeline (100% pure HTTP inside QuickJS):
 *   1. Acquires and caches a 24h `x-source-session` token via `POST ${apiBase}/sources/verify`
 *      (`{ token: "direct" }`, zero Turnstile needed) with automatic singleflight & 401/403 retry.
 *   2. Resolves catalog entry via `GET ${apiBase}/search?q=...&hideAdult=true` using deterministic
 *      AniList/MAL ID matching first, SDK `scoreAnimeMatch` fallback, and split-cour offset mapping.
 *   3. Fetches Sub & Dub primary (`1080p` MP4) and backup (`provider: "misa"` HLS) concurrently,
 *      resolving CDN URLs directly via returned `streamProxies` (0 extra HTTP hops, `/lb/e/` redirect
 *      fallback), multi-language VTT captions, native OP/ED skip markers, and `/watch/:slug`
 *      MegaPlay fallback only when primary + backup return no playable streams.
 */

import {
  defineExtension,
  type AnimeFormat,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type SkipKind,
  type SkipMarker,
  type SkipRequest,
  type StreamBundle,
  type StreamPresentation,
  type StreamRequest,
  type StreamSource,
  type SubtitleFormat,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { createEnvelope, createStreamCollector, type StreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  computeBudgetedTimeout,
  getHeader,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import {
  buildCanonicalIds,
  buildSearchQueries,
  scoreAnimeMatch,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../../vesper-sdk/src/lib/media";
import {
  decodeHtmlEntities,
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
} from "../../../../vesper-sdk/src/lib/net";
import { megaPlayExtractor } from "../../extractors/megaplay";

const EXTENSION_ID = "anilight";
const BAKED_ORIGINS = ["https://anilight.live"] as const;
const BAKED_API_BASES = ["https://api.anilight.live/api"] as const;

interface AniLightSettings extends Record<string, unknown> {
  customOrigin: string;
  customApiBase: string;
}

const DEFAULT_SETTINGS: AniLightSettings = {
  customOrigin: "",
  customApiBase: "",
};

const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customOrigin",
    label: "Custom AniLight Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for AniLight web origin (e.g. https://anilight.live).",
  },
  {
    key: "customApiBase",
    label: "Custom AniLight API Base",
    type: "text",
    default: "",
    description: "Optional mirror override for AniLight REST API (e.g. https://api.anilight.live/api).",
  },
];

interface AniLightMediaItem {
  id: number;
  slug: string;
  anilistId?: number | null;
  idMal?: number | null;
  title?: { romaji?: string; english?: string; native?: string; userPreferred?: string };
  format?: string | null;
  episodes?: number | null;
  seasonYear?: number | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  isAdult?: boolean;
}

interface AniLightChapter {
  start?: number;
  end?: number;
  title?: string;
}

interface AniLightSourceRaw {
  quality?: string;
  type?: string;
  url?: string | string[];
}

interface AniLightTrackRaw {
  kind?: string;
  lang?: string;
  label?: string;
  default?: boolean;
  url?: string;
}

interface AniLightSourcesResponse {
  sources?: AniLightSourceRaw[];
  tracks?: AniLightTrackRaw[];
  chapters?: AniLightChapter[];
  streamProxies?: string[];
  provider?: string;
}

interface AniLightWatchResponse {
  episodes?: Array<{
    number?: number;
    embed_url?: { sub?: string; dub?: string };
  }>;
}

interface ResolvedTarget {
  animeId: number;
  slug: string;
  episode: number;
}

const SUB_LANG_NAMES: Record<string, string> = {
  ar: "Arabic", cs: "Czech", da: "Danish", de: "German", en: "English", es: "Spanish",
  fi: "Finnish", fr: "French", he: "Hebrew", hi: "Hindi", hu: "Hungarian", id: "Indonesian",
  it: "Italian", ja: "Japanese", ko: "Korean", ms: "Malay", nl: "Dutch", no: "Norwegian",
  pl: "Polish", pt: "Portuguese", ro: "Romanian", ru: "Russian", sv: "Swedish", th: "Thai",
  tr: "Turkish", uk: "Ukrainian", vi: "Vietnamese", zh: "Chinese",
};

let cachedSession: { apiBase: string; token: string; expiresAt: number } | null = null;
let inFlightSession: Promise<string | null> | null = null;

function buildApiHeaders(origin: string, extra: Record<string, string> = {}): Record<string, string> {
  return buildBrowserHeaders(origin, {
    accept: "application/json, text/plain, */*",
    origin,
    referer: `${origin}/`,
    ...extra,
  });
}

function normalizeFormat(raw?: string | null): AnimeFormat {
  const up = String(raw || "").trim().toUpperCase();
  if (up === "MOVIE" || up === "OVA" || up === "ONA" || up === "SPECIAL" || up === "TV_SHORT") return up;
  return "TV";
}

function normalizeKey(raw?: string | null): string {
  return decodeHtmlEntities(String(raw || "")).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function titleVariants(item: AniLightMediaItem): string[] {
  const t = item.title || {};
  return [t.english, t.romaji, t.userPreferred, t.native]
    .map((v) => decodeHtmlEntities(String(v || "")).trim())
    .filter(Boolean);
}

function startTimestamp(item: AniLightMediaItem): number {
  const d = item.startDate;
  if (d?.year && d.year > 1900) return Date.UTC(d.year, (d.month || 1) - 1, d.day || 1);
  return item.seasonYear ? Date.UTC(item.seasonYear, 0, 1) : Number.MAX_SAFE_INTEGER;
}

function toMatchCandidate(item: AniLightMediaItem): MatchCandidate {
  const names = titleVariants(item);
  const canonical = item.anilistId
    ? (`anilist:${item.anilistId}` as const)
    : item.idMal
      ? (`mal:${item.idMal}` as const)
      : (`anilight:${item.id}` as const);
  return {
    id: String(item.id),
    title: names[0] || item.slug,
    titles: {
      primary: names[0] || item.slug,
      english: decodeHtmlEntities(item.title?.english || "") || undefined,
      romaji: decodeHtmlEntities(item.title?.romaji || "") || undefined,
      native: decodeHtmlEntities(item.title?.native || "") || undefined,
    },
    year: item.seasonYear ?? undefined,
    format: normalizeFormat(item.format),
    episodeCount: item.episodes ?? undefined,
    ids: buildCanonicalIds(canonical, {
      anilist: item.anilistId ?? undefined,
      mal: item.idMal ?? undefined,
    }),
  };
}

function selectTargetForEpisode(items: AniLightMediaItem[], matched: AniLightMediaItem, epNum: number): ResolvedTarget {
  if (matched.episodes && epNum > matched.episodes) {
    const baseKeys = titleVariants(matched).map(normalizeKey).filter(Boolean);
    const siblings = items
      .filter((item) => {
        if (item.id === matched.id) return true;
        if (normalizeFormat(item.format) === "MOVIE") return false;
        const keys = titleVariants(item).map(normalizeKey);
        return keys.some((k) => baseKeys.some((b) => k.startsWith(b) || b.startsWith(k)));
      })
      .sort((a, b) => startTimestamp(a) - startTimestamp(b));

    let offset = 0;
    for (let i = 0; i < siblings.length; i += 1) {
      const cour = siblings[i]!;
      const count = cour.episodes;
      const isLast = i === siblings.length - 1;
      if (count == null && !isLast) break;
      if (isLast || (count != null && epNum <= offset + count)) {
        if (epNum > offset) return { animeId: cour.id, slug: cour.slug, episode: epNum - offset };
        break;
      }
      offset += count ?? 0;
    }
  }
  return { animeId: matched.id, slug: matched.slug, episode: epNum };
}

async function resolveAnimeTarget(
  req: StreamRequest,
  apiBase: string,
  origin: string,
  startedAt: number
): Promise<ResolvedTarget | null> {
  const primaryId = req.anime.ids?.primary || req.anime.id;
  const cacheKey = `${EXTENSION_ID}:match:${primaryId}:ep${req.episode.number}`;

  const { value } = await withSwrCache<ResolvedTarget | null>(
    { key: cacheKey, ttlMs: 300_000, staleWhileRevalidateMs: 600_000, allowStale: req.allowStale },
    async () => {
      const queries = buildSearchQueries(req.anime).slice(0, 4);
      const settled = await Promise.allSettled(
        queries.map(async (q) => {
          const url = `${apiBase}/search?q=${encodeURIComponent(q)}&hideAdult=true`;
          const res = await httpText(url, {
            headers: buildApiHeaders(origin),
            timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });
          if (!res.ok || !res.body) return [] as AniLightMediaItem[];
          const parsed = JSON.parse(res.body);
          return Array.isArray(parsed)
            ? (parsed as AniLightMediaItem[]).filter((m) => m && m.id > 0 && m.slug && m.isAdult !== true)
            : [];
        })
      );

      const byId = new Map<number, AniLightMediaItem>();
      for (const r of settled) {
        if (r.status !== "fulfilled") continue;
        for (const item of r.value) byId.set(item.id, item);
      }

      const items = Array.from(byId.values());
      if (items.length === 0) return null;

      const al = req.anime.ids?.anilist;
      const mal = req.anime.ids?.mal;
      const exact = items.find((m) => (al && m.anilistId === al) || (mal && m.idMal === mal));
      if (exact) return selectTargetForEpisode(items, exact, req.episode.number);

      let bestItem: AniLightMediaItem | undefined;
      let bestScore = 0;
      for (const item of items) {
        const s = scoreAnimeMatch(req.anime, toMatchCandidate(item));
        if (s > bestScore) {
          bestScore = s;
          bestItem = item;
        }
      }
      if (!bestItem || bestScore < 450) return null;
      return selectTargetForEpisode(items, bestItem, req.episode.number);
    }
  );
  return value;
}

async function ensureSessionToken(
  apiBase: string,
  origin: string,
  forceRefresh: boolean,
  req: StreamRequest,
  startedAt: number
): Promise<string | null> {
  const now = Date.now();
  if (!forceRefresh && cachedSession && cachedSession.apiBase === apiBase && cachedSession.expiresAt > now + 60_000) {
    return cachedSession.token;
  }
  if (inFlightSession) return inFlightSession;

  inFlightSession = (async () => {
    try {
      const res = await httpText(`${apiBase}/sources/verify`, {
        method: "POST",
        headers: buildApiHeaders(origin, { "content-type": "application/json" }),
        body: JSON.stringify({ token: "direct" }),
        timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });
      if (!res.ok || !res.body) return null;
      const json = JSON.parse(res.body) as { sessionToken?: string; expiresAt?: number };
      if (!json.sessionToken) return null;
      cachedSession = {
        apiBase,
        token: json.sessionToken,
        expiresAt: Number.isFinite(json.expiresAt) ? Number(json.expiresAt) : Date.now() + 3_600_000,
      };
      return cachedSession.token;
    } catch {
      return null;
    } finally {
      inFlightSession = null;
    }
  })();

  return inFlightSession;
}

async function fetchSourcesPayload(
  apiBase: string,
  origin: string,
  animeId: number,
  episode: number,
  language: "sub" | "dub",
  backup: boolean,
  req: StreamRequest,
  startedAt: number
): Promise<{ payload: AniLightSourcesResponse | null; status: number }> {
  const url = `${apiBase}/sources?id=${animeId}&episode=${episode}&language=${language}${backup ? "&backup=true" : ""}`;
  let lastStatus = 0;

  for (const forceRefresh of [false, true]) {
    if (isCancelled(req.cancelToken)) return { payload: null, status: 0 };
    const token = await ensureSessionToken(apiBase, origin, forceRefresh, req, startedAt);
    if (!token) return { payload: null, status: lastStatus };

    const res = await httpText(url, {
      headers: buildApiHeaders(origin, { "x-source-session": token }),
      timeoutMs: computeBudgetedTimeout(7_000, req.budgetMs, startedAt),
      cancelToken: req.cancelToken,
    });
    lastStatus = res.status;
    if (res.status === 401 || res.status === 403) continue;
    if (!res.ok || !res.body) return { payload: null, status: res.status };
    try {
      return { payload: JSON.parse(res.body) as AniLightSourcesResponse, status: res.status };
    } catch {
      return { payload: null, status: res.status };
    }
  }
  return { payload: null, status: lastStatus };
}

async function resolvePlayableUrl(
  tokenOrUrl: string,
  proxyBase: string | undefined,
  apiBase: string,
  origin: string,
  req: StreamRequest,
  startedAt: number
): Promise<string | null> {
  const raw = tokenOrUrl.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (proxyBase && /^https?:\/\//i.test(proxyBase)) {
    return `${proxyBase.replace(/\/+$/, "")}/e/${raw}`;
  }

  const lbUrl = `${apiBase}/lb/e/${raw}`;
  const res = await httpText(lbUrl, {
    method: "HEAD",
    headers: buildApiHeaders(origin),
    timeoutMs: computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  const loc = getHeader(res.headers, "location");
  if (loc && /^https?:\/\//i.test(loc)) return loc;
  return res.ok && res.url && res.url !== lbUrl ? res.url : null;
}

function collectCaptions(
  payload: AniLightSourcesResponse | null,
  apiBase: string,
  headers: Record<string, string>
): SubtitleTrack[] {
  const out: SubtitleTrack[] = [];
  for (const raw of payload?.tracks || []) {
    if (!raw) continue;
    const kind = String(raw.kind || "captions").toLowerCase();
    if (kind !== "captions" && kind !== "subtitles") continue;
    const token = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!token) continue;

    const subUrl = /^https?:\/\//i.test(token) ? token : `${apiBase}/proxy/captions?token=${encodeURIComponent(token)}`;
    const rawLang = String(raw.lang || raw.label || "en").trim();
    const baseCode = rawLang.split("-")[0]?.toLowerCase() || "en";
    const mapped = SUB_LANG_NAMES[baseCode];
    const cleanLabel = decodeHtmlEntities(String(raw.label || mapped || rawLang))
      .trim()
      .replace(/\(\s*-\s*([^)]+)\)/, "($1)");
    const fmt: SubtitleFormat = /\.ass(?:[?#]|$)/i.test(subUrl) ? "ass" : /\.srt(?:[?#]|$)/i.test(subUrl) ? "srt" : "vtt";

    const track = normalizeSubtitleTrack({
      url: subUrl,
      language: mapped ? baseCode : cleanLabel.toLowerCase(),
      label: cleanLabel || "English",
      format: fmt,
      isDefault: Boolean(raw.default),
      extensionId: EXTENSION_ID,
      sourceExtensionId: EXTENSION_ID,
      isExternal: false,
      headers,
    });
    if (track) out.push(track);
  }
  return out;
}

function collectSkips(payload: AniLightSourcesResponse | null): SkipMarker[] {
  const markers: SkipMarker[] = [];
  for (const ch of payload?.chapters || []) {
    if (typeof ch.start !== "number" || typeof ch.end !== "number") continue;
    const title = String(ch.title || "").toLowerCase();
    const kind: SkipKind =
      title.includes("outro") || title.includes("ending") || title === "ed"
        ? "outro"
        : title.includes("recap")
          ? "recap"
          : "intro";
    const marker = normalizeSkipMarker({ kind, startSeconds: ch.start, endSeconds: ch.end, source: "anilight" });
    if (marker) markers.push(marker);
  }
  return markers;
}

function firstUrlToken(raw: string | string[] | undefined): string | undefined {
  return (Array.isArray(raw) ? raw : [raw]).find((u): u is string => typeof u === "string" && u.trim().length > 0);
}

async function emitLanguageChannel(
  target: ResolvedTarget,
  language: "sub" | "dub",
  apiBase: string,
  origin: string,
  req: StreamRequest,
  startedAt: number,
  collector: StreamCollector
): Promise<boolean> {
  const t0 = Date.now();
  const [primSettled, backSettled] = await Promise.allSettled([
    fetchSourcesPayload(apiBase, origin, target.animeId, target.episode, language, false, req, startedAt),
    fetchSourcesPayload(apiBase, origin, target.animeId, target.episode, language, true, req, startedAt),
  ]);

  const primary = primSettled.status === "fulfilled" ? primSettled.value.payload : null;
  const backup = backSettled.status === "fulfilled" ? backSettled.value.payload : null;
  const mediaHeaders = { "User-Agent": BROWSER_USER_AGENT, Referer: `${origin}/`, Origin: origin };

  const captions = [
    ...collectCaptions(primary, apiBase, mediaHeaders),
    ...collectCaptions(backup, apiBase, mediaHeaders),
  ];
  for (const sub of captions) collector.emitSubtitle(sub);
  for (const marker of [...collectSkips(primary), ...collectSkips(backup)]) collector.emitSkip(marker);

  const category: AudioCategory = language === "dub" ? "dub" : "sub";
  const hasSubs = captions.length > 0;
  const presentation: StreamPresentation = category === "dub" ? "dub" : hasSubs ? "softsub" : "hardsub";
  let emittedCount = 0;

  const emitPrimaryJobs = (primary?.sources || []).map(async (entry, idx) => {
    const tok = firstUrlToken(entry.url);
    if (!tok) return;
    const url = await resolvePlayableUrl(tok, primary?.streamProxies?.[0], apiBase, origin, req, startedAt);
    if (!url) return;
    const isHls = String(entry.type || "").toLowerCase() === "hls" || /\.m3u8(?:[?#]|$)/i.test(url);
    const qualityMatch = /(\d{3,4})p/i.exec(String(entry.quality || ""));
    const src: StreamSource = createStreamSource({
      url,
      format: isHls ? "hls" : "mp4",
      quality: qualityMatch ? `${qualityMatch[1]}p` : entry.quality || "auto",
      extensionId: EXTENSION_ID,
      providerAlias: "AniLight",
      server: `AniLight ${language === "dub" ? "Dub" : "Direct"}${idx > 0 ? ` #${idx + 1}` : ""}`,
      category,
      subType: category === "dub" ? "dub" : hasSubs ? "soft" : "hard",
      presentation,
      headers: mediaHeaders,
      latencyMs: Date.now() - t0,
      serverBonus: 70,
    });
    collector.emitSource(src);
    emittedCount += 1;
  });

  const emitBackupJobs = (backup?.sources || []).map(async (entry, idx) => {
    const tok = firstUrlToken(entry.url);
    if (!tok) return;
    const url = await resolvePlayableUrl(tok, backup?.streamProxies?.[0], apiBase, origin, req, startedAt);
    if (!url) return;

    const plRes = await httpText(url, {
      headers: mediaHeaders,
      timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
      cancelToken: req.cancelToken,
    });
    if (!plRes.ok || !isValidHlsPlaylist(plRes.body)) return;

    const parsed = parseHlsMaster(plRes.body, plRes.url || url);
    const provLabel = backup?.provider ? backup.provider.toUpperCase() : "HLS";
    const src: StreamSource = createStreamSource({
      url,
      format: "hls",
      quality: parsed.bestQuality || entry.quality || "auto",
      codec: parsed.bestCodec,
      bitrate: parsed.bestBitrate,
      extensionId: EXTENSION_ID,
      providerAlias: "AniLight",
      server: `AniLight ${provLabel}${idx > 0 ? ` #${idx + 1}` : ""}`,
      category,
      subType: category === "dub" ? "dub" : hasSubs ? "soft" : "hard",
      presentation,
      headers: mediaHeaders,
      latencyMs: Date.now() - t0,
      serverBonus: 0,
    });
    collector.emitSource(src);
    emittedCount += 1;
  });

  await Promise.allSettled([...emitPrimaryJobs, ...emitBackupJobs]);
  return emittedCount > 0;
}

async function emitMegaPlayFallback(
  target: ResolvedTarget,
  channels: readonly ("sub" | "dub")[],
  apiBase: string,
  origin: string,
  req: StreamRequest,
  startedAt: number,
  collector: StreamCollector
): Promise<void> {
  const res = await httpText(`${apiBase}/watch/${encodeURIComponent(target.slug)}`, {
    headers: buildApiHeaders(origin),
    timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  if (!res.ok || !res.body) return;

  let json: AniLightWatchResponse;
  try {
    json = JSON.parse(res.body) as AniLightWatchResponse;
  } catch {
    return;
  }

  const ep = json.episodes?.find((item) => item.number === target.episode);
  if (!ep?.embed_url) return;

  const jobs = channels.flatMap((lang) => {
    const embedUrl = lang === "dub" ? ep.embed_url?.dub : ep.embed_url?.sub;
    if (!embedUrl || !megaPlayExtractor.canHandle(embedUrl)) return [];
    return [
      megaPlayExtractor.extract({
        embedUrl,
        referer: `${origin}/`,
        extensionId: EXTENSION_ID,
        providerAlias: "AniLight",
        server: `AniLight MegaPlay (${lang.toUpperCase()})`,
        category: lang,
        serverBonus: 10,
        timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      }),
    ];
  });

  const settled = await Promise.allSettled(jobs);
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    for (const src of r.value.sources) collector.emitSource(src);
    for (const sub of r.value.subtitles) collector.emitSubtitle(sub);
    for (const skip of r.value.skipMarkers) collector.emitSkip(skip);
  }
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = resolveMirrors(EXTENSION_ID, BAKED_ORIGINS, settings.customOrigin);
  const apiBases = resolveMirrors("anilight-api", BAKED_API_BASES, settings.customApiBase);

  const origin = origins[0] ?? BAKED_ORIGINS[0];
  const apiBase = apiBases.find((base) => !isCircuitOpen(base)) ?? apiBases[0] ?? BAKED_API_BASES[0];

  const target = await resolveAnimeTarget(req, apiBase, origin, startedAt);
  if (!target) {
    collector.diag("NOT_FOUND", "search", `No AniLight catalog match for "${req.anime.title}".`);
    return collector.finalize();
  }

  const channels: ("sub" | "dub")[] =
    req.category === "dub" ? ["dub"] : req.category === "sub" ? ["sub"] : ["sub", "dub"];

  await Promise.allSettled(
    channels.map((lang) => emitLanguageChannel(target, lang, apiBase, origin, req, startedAt, collector))
  );

  if (collector.sourceCount() === 0 && !isCancelled(req.cancelToken)) {
    await emitMegaPlayFallback(target, channels, apiBase, origin, req, startedAt, collector);
  }

  if (collector.sourceCount() > 0) {
    recordCircuitSuccess(apiBase);
  } else {
    recordCircuitFailure(apiBase);
    collector.diag("NO_SERVERS", "extract", `AniLight yielded no streams for ${target.slug} ep ${target.episode}.`);
  }

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "AniLight",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "anilight:"],
  getSettingsSchema: () => SETTINGS_SCHEMA,
  resolveStreams: resolveStreamsInternal,

  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({ ...req, category: "sub" });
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
