/**
 * AniLight provider for modern Nuvio QuickJS runtime.
 *
 * Optimizations:
 * - Fail-fast ARM validation before hitting AniLight.
 * - Runs `POST /sources/verify` token acquisition in parallel with AniList GraphQL.
 * - Bounded lazy LRU caches for `x-source-session` token (10m, auto-refreshed on 401/403)
 *   and catalog target (30m).
 * - Probes exact MP4 byte length via 1-byte `GET Range: bytes=0-0` in parallel with HLS checks.
 * - Passes full raw caption label/lang into canonical `normalizeSubtitles` (no truncation).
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
import { buildStreams } from "../../core/stream-builder";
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

const sessionCache = createLruCache<string>(2, 10 * 60_000);
const catalogCache = createLruCache<ResolvedTarget>(40, 30 * 60_000);

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return buildBrowserHeaders(SITE_ORIGIN, extra);
}

function normalizeFormat(raw: string | null | undefined): AnimeFormat {
  const up = (raw ?? "").trim().toUpperCase();
  if (up === "MOVIE") return "MOVIE";
  if (up === "TV_SHORT") return "TV_SHORT";
  if (up === "OVA") return "OVA";
  if (up === "ONA") return "ONA";
  if (up === "SPECIAL") return "SPECIAL";
  if (up === "TV") return "TV";
  return "UNKNOWN";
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

async function acquireToken(budget: Budget, forceRefresh = false): Promise<{ token: string | null; cfBlocked: boolean }> {
  if (!forceRefresh) {
    const cached = sessionCache.get("session");
    if (cached) return { token: cached, cfBlocked: false };
  }
  const res = await fetchJson<AniLightVerifyResponse>(`${API_BASE}/sources/verify`, {
    method: "POST",
    headers: apiHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ token: "direct" }),
    budget, minRemainingMs: 1_200, maxBytes: 64_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `Verify failed (${res.error.code})`, res.error.message);
    return { token: null, cfBlocked: res.error.code === "CF_BLOCKED" };
  }
  const token = typeof res.value.sessionToken === "string" ? res.value.sessionToken.trim() : "";
  if (!token) return { token: null, cfBlocked: false };
  sessionCache.set("session", token);
  return { token, cfBlocked: false };
}

async function resolveCatalogTarget(identity: AnimeIdentity, budget: Budget): Promise<{ target: ResolvedTarget | null; cfBlocked: boolean }> {
  const cacheKey = `${identity.anilistId ?? identity.tmdbId}:${identity.targetEpisode}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return { target: cached, cfBlocked: false };

  const queries = buildSearchQueries(identity, 2);
  if (queries.length === 0) return { target: null, cfBlocked: false };

  let cfBlocked = false;
  const settled = await runBounded(
    queries,
    async (query) => {
      if (cfBlocked) return [];
      const res = await fetchJson<unknown>(`${API_BASE}/search?q=${encodeURIComponent(query)}&hideAdult=true`, {
        headers: apiHeaders(), budget, minRemainingMs: 1_200, maxBytes: 256_000,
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

function collectCaptions(primary: AniLightSourcesResponse | null, backup: AniLightSourcesResponse | null): NuvioSubtitle[] {
  const rawList: { url: string; lang?: string; label?: string; kind?: string }[] = [];
  for (const payload of [primary, backup]) {
    const tracks = payload?.tracks;
    if (!Array.isArray(tracks)) continue;
    for (const t of tracks) {
      if (!t || typeof t.url !== "string" || !t.url.trim()) continue;
      const token = t.url.trim();
      const url = isHttpUrl(token) ? token : `${API_BASE}/proxy/captions?token=${encodeURIComponent(token)}`;
      rawList.push({ url, lang: t.lang, label: t.label, kind: t.kind });
    }
  }
  return normalizeSubtitles(rawList);
}

function extractQuality(raw: string | number | undefined): string {
  const text = String(raw ?? "").trim();
  const m = /(\d{3,4})p/i.exec(text);
  return m?.[1] ? `${m[1]}p` : text || "auto";
}

async function fetchSources(
  target: ResolvedTarget,
  job: SourceFetchJob,
  token: string,
  budget: Budget
): Promise<{ data: AniLightSourcesResponse | null; unauthorized: boolean }> {
  const url = `${API_BASE}/sources?id=${target.animeId}&episode=${target.episode}&language=${job.language}${job.backup ? "&backup=true" : ""}`;
  const res = await fetchJson<AniLightSourcesResponse>(url, {
    headers: apiHeaders({ "x-source-session": token }),
    budget, minRemainingMs: 900, maxBytes: 256_000,
  });
  if (!res.ok) {
    return { data: null, unauthorized: res.error.status === 401 || res.error.status === 403 };
  }
  return { data: res.value, unauthorized: false };
}

async function buildChannelCandidates(
  language: "sub" | "dub",
  primary: AniLightSourcesResponse | null,
  backup: AniLightSourcesResponse | null,
  mediaHeaders: Record<string, string>,
  identity: AnimeIdentity,
  startedAtMs: number,
  budget: Budget
): Promise<StreamCandidate[]> {
  const subtitles = collectCaptions(primary, backup);
  const audio: AudioMode = language === "dub" ? "dub" : "sub";
  const subMode = subtitles.length > 0 ? "soft" : audio === "dub" ? "none" : "hard";
  const isTvSeries = identity.isSeries && identity.format === "TV";

  const primarySources = Array.isArray(primary?.sources) ? primary.sources : [];
  const primaryProxy = primary?.streamProxies?.[0];
  const backupSources = Array.isArray(backup?.sources) ? backup.sources : [];
  const backupProxy = backup?.streamProxies?.[0];
  const backupLabel = backup?.provider?.trim() || "HLS";

  const primaryTasks = primarySources.map((entry, idx) => async (): Promise<StreamCandidate | null> => {
    const token = firstToken(entry.url);
    const url = token ? resolveDirectUrl(token, primaryProxy) : null;
    if (!url) return null;
    const isHls = (entry.type ?? "").toLowerCase() === "hls" || /\.m3u8(?:[?#]|$)/i.test(url);
    const sizeBytes = !isHls ? await probeMp4SizeBytes(url, mediaHeaders, budget) : null;
    return {
      providerName: PROVIDER_NAME,
      server: `Direct${idx > 0 ? ` ${idx + 1}` : ""}`,
      url,
      format: isHls ? "hls" : "mp4",
      quality: extractQuality(entry.quality),
      ...(sizeBytes !== null ? { sizeBytes } : {}),
      durationMinutes: identity.durationMinutes,
      isTvSeries,
      audio,
      subMode,
      headers: mediaHeaders,
      latencyMs: Date.now() - startedAtMs,
      ...(subtitles.length > 0 ? { subtitles } : {}),
    };
  });

  const backupTasks = backupSources.map((entry, idx) => async (): Promise<StreamCandidate | null> => {
    const token = firstToken(entry.url);
    const url = token ? resolveDirectUrl(token, backupProxy) : null;
    if (!url) return null;
    const plRes = await fetchText(url, { headers: mediaHeaders, budget, minRemainingMs: 800, maxBytes: 256_000 });
    if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) return null;
    const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || url);
    return {
      providerName: PROVIDER_NAME,
      server: `${backupLabel}${idx > 0 ? ` ${idx + 1}` : ""}`,
      url,
      format: "hls",
      quality: parsed.bestQuality !== "auto" ? parsed.bestQuality : extractQuality(entry.quality),
      codec: parsed.bestCodec,
      bitrateBps: parsed.bestBitrateBps,
      durationMinutes: identity.durationMinutes,
      isTvSeries,
      audio,
      subMode,
      headers: mediaHeaders,
      latencyMs: Date.now() - startedAtMs,
      ...(subtitles.length > 0 ? { subtitles } : {}),
    };
  });

  // Run MP4 1-byte Range size probes in parallel with HLS playlist checks
  const settled = await runBounded([...primaryTasks, ...backupTasks], (fn) => fn(), { concurrency: 4, budget, minRemainingMs: 800 });
  const out: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value) out.push(outcome.value);
  }
  return out;
}

export async function getStreams(
  tmdbId: string | number,
  mediaType: string,
  season?: string | number,
  episode?: string | number,
  _userConfig: UserConfig = {}
): Promise<NuvioStream[]> {
  const budget = createBudget(DEFAULT_SOFT_BUDGET_MS);
  const reqRes = parseIdentityRequest(tmdbId, mediaType, season, episode);
  if (!reqRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${reqRes.error.code})`, reqRes.error.message);
    return [];
  }

  // Fail fast on non-anime TMDB IDs via ARM before touching AniLight
  const armRes = await fetchArmEntries(reqRes.value.tmdbId, budget);
  if (!armRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${armRes.error.code})`, armRes.error.message);
    return [];
  }

  // Run AniList GraphQL and AniLight session verify IN PARALLEL
  const [idSettled, tokenSettled] = await Promise.allSettled([
    resolveIdentityFromArm(reqRes.value, armRes.value, budget),
    acquireToken(budget),
  ]);
  if (idSettled.status !== "fulfilled" || !idSettled.value.ok) return [];
  if (tokenSettled.status !== "fulfilled" || tokenSettled.value.cfBlocked || !tokenSettled.value.token) return [];

  const identity = idSettled.value.value;
  let sessionToken = tokenSettled.value.token;

  const catalog = await resolveCatalogTarget(identity, budget);
  if (catalog.cfBlocked || !catalog.target || !hasBudget(budget, 900)) return [];

  const jobs: SourceFetchJob[] = [
    { language: "sub", backup: false },
    { language: "sub", backup: true },
    { language: "dub", backup: false },
    { language: "dub", backup: true },
  ];

  const startedAtMs = Date.now();
  let payloadSettled = await runBounded(
    jobs,
    (job) => fetchSources(catalog.target as ResolvedTarget, job, sessionToken, budget),
    { concurrency: 4, budget, minRemainingMs: 900 }
  );

  // If cached session token expired server-side (401/403), refresh once cleanly
  const hadAuthFail = payloadSettled.some((o) => o.status === "fulfilled" && o.value.unauthorized);
  if (hadAuthFail && payloadSettled.every((o) => o.status !== "fulfilled" || !o.value.data)) {
    sessionCache.delete("session");
    const refreshed = await acquireToken(budget, true);
    if (refreshed.token) {
      sessionToken = refreshed.token;
      payloadSettled = await runBounded(
        jobs,
        (job) => fetchSources(catalog.target as ResolvedTarget, job, sessionToken, budget),
        { concurrency: 4, budget, minRemainingMs: 900 }
      );
    }
  }

  const pick = (i: number): AniLightSourcesResponse | null =>
    payloadSettled[i]?.status === "fulfilled" ? payloadSettled[i].value.data : null;

  const mediaHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${SITE_ORIGIN}/`,
    Origin: SITE_ORIGIN,
  };

  const [subS, dubS] = await Promise.allSettled([
    buildChannelCandidates("sub", pick(0), pick(1), mediaHeaders, identity, startedAtMs, budget),
    buildChannelCandidates("dub", pick(2), pick(3), mediaHeaders, identity, startedAtMs, budget),
  ]);

  const all: StreamCandidate[] = [];
  if (subS.status === "fulfilled") all.push(...subS.value);
  if (dubS.status === "fulfilled") all.push(...dubS.value);
  return buildStreams(all);
}
