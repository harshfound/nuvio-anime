/**
 * AniLight provider for modern Nuvio QuickJS runtime.
 * Fixes unsorted `Direct 2` labeling, eliminates cross-provider subtitle duplication,
 * keeps valid Misa HLS streams on transient probe errors, enforces single 4-wide probe pool,
 * and wires `parseUserSettings` (pre-fetch `audioFilter`, `customOrigin`, display/ranking).
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { createLruCache } from "../../core/cache";
import { runBounded } from "../../core/concurrency";
import { isValidHlsPlaylist, parseHlsMaster } from "../../core/hls-parser";
import { decodeHtmlEntities } from "../../core/html-utils";
import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  debugLog,
  fetchJson,
  fetchText,
  isHttpUrl,
  probeMp4SizeBytes,
} from "../../core/http";
import { fetchArmEntries, parseIdentityRequest, resolveIdentityFromArm } from "../../core/identity";
import { parseUserSettings } from "../../core/settings";
import { buildStreams, hasDualAudioTracks } from "../../core/stream-builder";
import { normalizeSubtitles } from "../../core/subtitles";
import { buildSearchQueries, pickBestMatch, type MatchCandidate } from "../../core/title-matcher";
import type {
  AnimeFormat,
  AnimeIdentity,
  AudioMode,
  Budget,
  NuvioStream,
  NuvioSubtitle,
  StreamCandidate,
  UserConfig,
} from "../../core/types";

const PROVIDER_ID = "anilight";
const PROVIDER_NAME = "AniLight";
const SITE_ORIGIN = "https://anilight.live";
const API_BASE = "https://api.anilight.live/api";

interface AniLightTitle {
  readonly english?: string | null;
  readonly romaji?: string | null;
  readonly native?: string | null;
  readonly userPreferred?: string | null;
}

interface AniLightMediaItem {
  readonly id?: number;
  readonly slug?: string;
  readonly anilistId?: number | null;
  readonly idMal?: number | null;
  readonly title?: AniLightTitle | null;
  readonly format?: string | null;
  readonly episodes?: number | null;
  readonly seasonYear?: number | null;
  readonly startDate?: { readonly year?: number | null; readonly month?: number | null; readonly day?: number | null } | null;
  readonly isAdult?: boolean;
}

interface AniLightVerifyResponse { readonly sessionToken?: string; }
interface AniLightSourceRaw { readonly quality?: string | number; readonly type?: string; readonly url?: string | readonly string[]; }
interface AniLightTrackRaw { readonly kind?: string; readonly lang?: string; readonly label?: string; readonly url?: string; }
interface AniLightSourcesResponse {
  readonly sources?: readonly AniLightSourceRaw[];
  readonly tracks?: readonly AniLightTrackRaw[];
  readonly streamProxies?: readonly string[];
  readonly provider?: string;
}
interface ResolvedTarget { readonly animeId: number; readonly episode: number; }
interface SourceFetchJob { readonly language: "sub" | "dub"; readonly backup: boolean; }
interface ChannelTaskInput {
  readonly language: "sub" | "dub";
  readonly primary: AniLightSourcesResponse | null;
  readonly backup: AniLightSourcesResponse | null;
}

const sessionCache = createLruCache<string>(2, 10 * 60_000);
const catalogCache = createLruCache<ResolvedTarget>(40, 30 * 60_000);

function normalizeFormat(raw: string | null | undefined): AnimeFormat {
  const up = (raw ?? "").trim().toUpperCase();
  return up === "MOVIE" || up === "TV_SHORT" || up === "OVA" || up === "ONA" || up === "SPECIAL" || up === "TV" ? up : "UNKNOWN";
}

function compactKey(raw: string): string {
  return decodeHtmlEntities(raw).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function titleVariants(item: AniLightMediaItem): string[] {
  const t = item.title;
  const out: string[] = [];
  for (const entry of [t?.english, t?.romaji, t?.userPreferred, t?.native]) {
    if (typeof entry === "string" && entry.trim().length > 0) out.push(decodeHtmlEntities(entry).trim());
  }
  return out;
}

function startTs(item: AniLightMediaItem): number {
  const d = item.startDate;
  if (d && typeof d.year === "number" && d.year > 1900) {
    const m = typeof d.month === "number" && d.month >= 1 && d.month <= 12 ? d.month - 1 : 0;
    const day = typeof d.day === "number" && d.day >= 1 && d.day <= 31 ? d.day : 1;
    return Date.UTC(d.year, m, day);
  }
  return typeof item.seasonYear === "number" && item.seasonYear > 1900 ? Date.UTC(item.seasonYear, 0, 1) : Number.MAX_SAFE_INTEGER;
}

function isValidItem(item: AniLightMediaItem): item is AniLightMediaItem & { id: number; slug: string } {
  return typeof item.id === "number" && item.id > 0 && typeof item.slug === "string" && item.slug.trim().length > 0 && item.isAdult !== true;
}

function selectTargetForEpisode(
  items: readonly (AniLightMediaItem & { id: number; slug: string })[],
  matched: AniLightMediaItem & { id: number; slug: string },
  epNum: number
): ResolvedTarget {
  if (typeof matched.episodes === "number" && matched.episodes > 0 && epNum > matched.episodes) {
    const baseKeys = titleVariants(matched).map(compactKey).filter((k) => k.length > 0);
    const siblings = items
      .filter((item) => {
        if (item.id === matched.id) return true;
        if (normalizeFormat(item.format) === "MOVIE") return false;
        return titleVariants(item).map(compactKey).some((k) => baseKeys.some((b) => k.startsWith(b) || b.startsWith(k)));
      })
      .sort((a, b) => startTs(a) - startTs(b) || a.id - b.id);

    let offset = 0;
    for (let i = 0; i < siblings.length; i += 1) {
      const cour = siblings[i];
      if (!cour) continue;
      const count = typeof cour.episodes === "number" && cour.episodes > 0 ? cour.episodes : null;
      const isLast = i === siblings.length - 1;
      if (count === null && !isLast) break;
      if (isLast || (count !== null && epNum <= offset + count)) {
        if (epNum > offset) return { animeId: cour.id, episode: epNum - offset };
        break;
      }
      offset += count ?? 0;
    }
  }
  return { animeId: matched.id, episode: epNum };
}

function formatServerLabel(raw: string | undefined, fallback: string): string {
  const clean = (raw ?? "").trim();
  if (!clean) return fallback;
  return /^[a-z]{3,}$/.test(clean) ? clean.charAt(0).toUpperCase() + clean.slice(1) : clean;
}

function extractQuality(raw: string | number | undefined): string {
  const text = String(raw ?? "").trim();
  const m = /(\d{3,4})p/i.exec(text);
  return m?.[1] ? `${m[1]}p` : text || "auto";
}

function resolutionScore(quality: string): number {
  const m = /(\d{3,4})/.exec(quality);
  return m?.[1] ? Number.parseInt(m[1], 10) : 0;
}

function firstToken(raw: string | readonly string[] | undefined): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (Array.isArray(raw)) {
    for (const item of raw) if (typeof item === "string" && item.trim()) return item.trim();
  }
  return null;
}

function resolveDirectUrl(tokenOrUrl: string, proxyBase: string | undefined): string | null {
  const clean = tokenOrUrl.trim();
  if (!clean) return null;
  if (isHttpUrl(clean)) return clean;
  return proxyBase && isHttpUrl(proxyBase) ? `${proxyBase.replace(/\/+$/, "")}/e/${clean}` : null;
}

function extractPayloadCaptions(payload: AniLightSourcesResponse | null, apiBase: string, prefLang: string): NuvioSubtitle[] {
  const tracks = payload?.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const rawList: { url: string; lang?: string; label?: string; kind?: string }[] = [];
  for (const t of tracks) {
    if (!t || typeof t.url !== "string" || !t.url.trim()) continue;
    const token = t.url.trim();
    const url = isHttpUrl(token) ? token : `${apiBase}/proxy/captions?token=${encodeURIComponent(token)}`;
    rawList.push({ url, lang: t.lang, label: t.label, kind: t.kind });
  }
  return normalizeSubtitles(rawList, prefLang);
}

async function acquireToken(
  siteOrigin: string,
  apiBase: string,
  budget: Budget,
  forceRefresh = false
): Promise<{ token: string | null; cfBlocked: boolean }> {
  const cacheKey = `session:${apiBase}`;
  if (!forceRefresh) {
    const cached = sessionCache.get(cacheKey);
    if (cached) return { token: cached, cfBlocked: false };
  }
  const res = await fetchJson<AniLightVerifyResponse>(`${apiBase}/sources/verify`, {
    method: "POST",
    headers: buildBrowserHeaders(siteOrigin, { "Content-Type": "application/json" }),
    body: JSON.stringify({ token: "direct" }),
    budget, minRemainingMs: 1_200, maxBytes: 64_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `Verify failed (${res.error.code})`, res.error.message);
    return { token: null, cfBlocked: res.error.code === "CF_BLOCKED" };
  }
  const token = typeof res.value.sessionToken === "string" ? res.value.sessionToken.trim() : "";
  if (!token) return { token: null, cfBlocked: false };
  sessionCache.set(cacheKey, token);
  return { token, cfBlocked: false };
}

async function resolveCatalogTarget(
  identity: AnimeIdentity,
  siteOrigin: string,
  apiBase: string,
  budget: Budget
): Promise<{ target: ResolvedTarget | null; cfBlocked: boolean }> {
  const cacheKey = `${apiBase}:${identity.anilistId ?? identity.tmdbId}:${identity.targetEpisode}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return { target: cached, cfBlocked: false };

  const queries = buildSearchQueries(identity, 2);
  if (queries.length === 0) return { target: null, cfBlocked: false };

  let cfBlocked = false;
  const settled = await runBounded(
    queries,
    async (query) => {
      if (cfBlocked) return [];
      const res = await fetchJson<unknown>(`${apiBase}/search?q=${encodeURIComponent(query)}&hideAdult=true`, {
        headers: buildBrowserHeaders(siteOrigin),
        budget, minRemainingMs: 1_100, maxBytes: 256_000,
      });
      if (!res.ok) {
        if (res.error.code === "CF_BLOCKED") cfBlocked = true;
        return [];
      }
      if (!Array.isArray(res.value)) return [];
      return res.value.filter(
        (e): e is AniLightMediaItem & { id: number; slug: string } => typeof e === "object" && e !== null && isValidItem(e as AniLightMediaItem)
      );
    },
    { concurrency: 2, budget, minRemainingMs: 900 }
  );
  if (cfBlocked) return { target: null, cfBlocked: true };

  const byId = new Map<number, AniLightMediaItem & { id: number; slug: string }>();
  for (const out of settled) {
    if (out.status !== "fulfilled") continue;
    for (const item of out.value) byId.set(item.id, item);
  }
  const items = Array.from(byId.values());
  if (items.length === 0) return { target: null, cfBlocked: false };

  const exact = items.find(
    (item) => (identity.anilistId !== null && item.anilistId === identity.anilistId) || (identity.malId !== null && item.idMal === identity.malId)
  );
  let target: ResolvedTarget | null = null;
  if (exact) {
    target = selectTargetForEpisode(items, exact, identity.targetEpisode);
  } else {
    const candidates: MatchCandidate[] = items.map((item) => {
      const primary = titleVariants(item)[0] ?? item.slug;
      return {
        id: String(item.id), title: primary,
        titles: {
          primary,
          english: typeof item.title?.english === "string" ? decodeHtmlEntities(item.title.english).trim() : null,
          romaji: typeof item.title?.romaji === "string" ? decodeHtmlEntities(item.title.romaji).trim() : null,
          native: typeof item.title?.native === "string" ? decodeHtmlEntities(item.title.native).trim() : null,
        },
        format: normalizeFormat(item.format),
        year: typeof item.seasonYear === "number" ? item.seasonYear : null,
        episodeCount: typeof item.episodes === "number" ? item.episodes : null,
        anilistId: typeof item.anilistId === "number" ? item.anilistId : null,
        malId: typeof item.idMal === "number" ? item.idMal : null,
      };
    });
    const best = pickBestMatch(identity, candidates, 450);
    const matched = best ? byId.get(Number.parseInt(best.id, 10)) : undefined;
    if (matched) target = selectTargetForEpisode(items, matched, identity.targetEpisode);
  }
  if (target) catalogCache.set(cacheKey, target);
  return { target, cfBlocked: false };
}

async function fetchSources(
  target: ResolvedTarget,
  job: SourceFetchJob,
  siteOrigin: string,
  apiBase: string,
  token: string,
  budget: Budget
): Promise<{ data: AniLightSourcesResponse | null; unauthorized: boolean }> {
  const url = `${apiBase}/sources?id=${target.animeId}&episode=${target.episode}&language=${job.language}${job.backup ? "&backup=true" : ""}`;
  const res = await fetchJson<AniLightSourcesResponse>(url, {
    headers: buildBrowserHeaders(siteOrigin, { "x-source-session": token }),
    budget, minRemainingMs: 900, maxBytes: 256_000,
  });
  if (!res.ok) {
    return { data: null, unauthorized: res.error.status === 401 || res.error.status === 403 };
  }
  return { data: res.value, unauthorized: false };
}

function buildProbeTasks(
  channels: readonly ChannelTaskInput[],
  apiBase: string,
  mediaHeaders: Record<string, string>,
  identity: AnimeIdentity,
  prefLang: string,
  startedAtMs: number,
  budget: Budget
): (() => Promise<StreamCandidate | null>)[] {
  const isTvSeries = identity.isSeries && identity.format === "TV";
  const tasks: (() => Promise<StreamCandidate | null>)[] = [];

  for (const ch of channels) {
    const baseAudio: AudioMode = ch.language === "dub" ? "dub" : "sub";
    const primaryLabel = formatServerLabel(ch.primary?.provider, "Direct");
    const primarySubs = extractPayloadCaptions(ch.primary, apiBase, prefLang);
    const primarySubMode = primarySubs.length > 0 ? "soft" : baseAudio === "dub" ? "none" : "hard";
    const primaryProxy = ch.primary?.streamProxies?.[0];

    // Sort primary sources by resolution descending BEFORE assigning server labels
    const primaryEntries = (Array.isArray(ch.primary?.sources) ? ch.primary.sources : [])
      .map((entry) => {
        const token = firstToken(entry.url);
        const url = token ? resolveDirectUrl(token, primaryProxy) : null;
        const quality = extractQuality(entry.quality);
        return url ? { entry, url, quality, rank: resolutionScore(quality) } : null;
      })
      .filter((x): x is { entry: AniLightSourceRaw; url: string; quality: string; rank: number } => x !== null)
      .sort((a, b) => b.rank - a.rank);

    for (const item of primaryEntries) {
      tasks.push(async (): Promise<StreamCandidate | null> => {
        const isHls = (item.entry.type ?? "").toLowerCase() === "hls" || /\.m3u8(?:[?#]|$)/i.test(item.url);
        const sizeBytes = !isHls && hasBudget(budget, 4_000)
          ? await probeMp4SizeBytes(item.url, mediaHeaders, budget)
          : null;
        return {
          providerName: PROVIDER_NAME,
          server: primaryLabel,
          url: item.url,
          format: isHls ? "hls" : "mp4",
          quality: item.quality,
          ...(sizeBytes !== null ? { sizeBytes } : {}),
          durationMinutes: identity.durationMinutes,
          isTvSeries,
          audio: baseAudio,
          subMode: primarySubMode,
          headers: mediaHeaders,
          latencyMs: Date.now() - startedAtMs,
          ...(primarySubs.length > 0 ? { subtitles: primarySubs } : {}),
        };
      });
    }

    const backupLabel = formatServerLabel(ch.backup?.provider, "Misa");
    const backupSubs = extractPayloadCaptions(ch.backup, apiBase, prefLang);
    const backupSubMode = backupSubs.length > 0 ? "soft" : baseAudio === "dub" ? "none" : "hard";
    const backupProxy = ch.backup?.streamProxies?.[0];
    const backupSources = Array.isArray(ch.backup?.sources) ? ch.backup.sources : [];

    for (const entry of backupSources) {
      const token = firstToken(entry.url);
      const url = token ? resolveDirectUrl(token, backupProxy) : null;
      if (!url) continue;
      tasks.push(async (): Promise<StreamCandidate | null> => {
        let quality = extractQuality(entry.quality);
        let codec: string | undefined;
        let bitrateBps: number | undefined;
        let audio: AudioMode = baseAudio;

        const plRes = await fetchText(url, { headers: mediaHeaders, budget, minRemainingMs: 700, maxBytes: 256_000 });
        if (plRes.ok) {
          if (!isValidHlsPlaylist(plRes.value.text)) return null;
          const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || url);
          if (parsed.bestQuality !== "auto") quality = parsed.bestQuality;
          codec = parsed.bestCodec;
          bitrateBps = parsed.bestBitrateBps;
          if (hasDualAudioTracks(parsed.audioTracks)) audio = "dual";
        } else if (
          plRes.error.code === "CF_BLOCKED" ||
          plRes.error.status === 403 ||
          plRes.error.status === 404 ||
          plRes.error.status === 410
        ) {
          return null;
        }
        return {
          providerName: PROVIDER_NAME,
          server: backupLabel,
          url,
          format: "hls",
          quality,
          codec,
          bitrateBps,
          durationMinutes: identity.durationMinutes,
          isTvSeries,
          audio,
          subMode: backupSubMode,
          headers: mediaHeaders,
          latencyMs: Date.now() - startedAtMs,
          ...(backupSubs.length > 0 ? { subtitles: backupSubs } : {}),
        };
      });
    }
  }
  return tasks;
}

export async function getStreams(
  tmdbId: string | number,
  mediaType: string,
  season?: string | number,
  episode?: string | number,
  userConfig: UserConfig = {}
): Promise<NuvioStream[]> {
  const cfg = parseUserSettings(userConfig);
  const siteOrigin = cfg.customOrigin || SITE_ORIGIN;
  const apiBase = cfg.customOrigin && cfg.customOrigin !== SITE_ORIGIN ? `${cfg.customOrigin}/api` : API_BASE;
  const budget = createBudget(DEFAULT_SOFT_BUDGET_MS);

  const reqRes = parseIdentityRequest(tmdbId, mediaType, season, episode);
  if (!reqRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${reqRes.error.code})`, reqRes.error.message);
    return [];
  }

  const armRes = await fetchArmEntries(reqRes.value.tmdbId, budget);
  if (!armRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${armRes.error.code})`, armRes.error.message);
    return [];
  }

  const [idSettled, tokenSettled] = await Promise.allSettled([
    resolveIdentityFromArm(reqRes.value, armRes.value, budget),
    acquireToken(siteOrigin, apiBase, budget),
  ]);
  if (idSettled.status !== "fulfilled" || !idSettled.value.ok) return [];
  if (tokenSettled.status !== "fulfilled" || tokenSettled.value.cfBlocked || !tokenSettled.value.token) return [];

  const identity = idSettled.value.value;
  let sessionToken = tokenSettled.value.token;

  const catalog = await resolveCatalogTarget(identity, siteOrigin, apiBase, budget);
  if (catalog.cfBlocked || !catalog.target || !hasBudget(budget, 900)) return [];

  const jobs: SourceFetchJob[] = [];
  if (cfg.audioFilter !== "dub") {
    jobs.push({ language: "sub", backup: false }, { language: "sub", backup: true });
  }
  if (cfg.audioFilter !== "sub") {
    jobs.push({ language: "dub", backup: false }, { language: "dub", backup: true });
  }

  const startedAtMs = Date.now();
  let payloadSettled = await runBounded(
    jobs,
    (job) => fetchSources(catalog.target as ResolvedTarget, job, siteOrigin, apiBase, sessionToken, budget),
    { concurrency: 4, budget, minRemainingMs: 900 }
  );

  const hadAuthFail = payloadSettled.some((o) => o.status === "fulfilled" && o.value.unauthorized);
  if (hadAuthFail && payloadSettled.every((o) => o.status !== "fulfilled" || !o.value.data)) {
    sessionCache.delete(`session:${apiBase}`);
    const refreshed = await acquireToken(siteOrigin, apiBase, budget, true);
    if (refreshed.token) {
      sessionToken = refreshed.token;
      payloadSettled = await runBounded(
        jobs,
        (job) => fetchSources(catalog.target as ResolvedTarget, job, siteOrigin, apiBase, sessionToken, budget),
        { concurrency: 4, budget, minRemainingMs: 900 }
      );
    }
  }

  const findPayload = (lang: "sub" | "dub", backup: boolean): AniLightSourcesResponse | null => {
    const idx = jobs.findIndex((j) => j.language === lang && j.backup === backup);
    return idx >= 0 && payloadSettled[idx]?.status === "fulfilled" ? payloadSettled[idx].value.data : null;
  };

  const channels: ChannelTaskInput[] = [];
  if (cfg.audioFilter !== "dub") {
    channels.push({ language: "sub", primary: findPayload("sub", false), backup: findPayload("sub", true) });
  }
  if (cfg.audioFilter !== "sub") {
    channels.push({ language: "dub", primary: findPayload("dub", false), backup: findPayload("dub", true) });
  }

  const mediaHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${siteOrigin}/`,
    Origin: siteOrigin,
  };
  const tasks = buildProbeTasks(channels, apiBase, mediaHeaders, identity, cfg.preferredSubLang, startedAtMs, budget);
  const settled = await runBounded(tasks, (fn) => fn(), { concurrency: 4, budget, minRemainingMs: 800 });
  const all: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value) all.push(outcome.value);
  }
  return buildStreams(all, cfg);
}
