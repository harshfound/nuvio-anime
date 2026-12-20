/**
 * AniLight provider for modern Nuvio QuickJS runtime.
 *
 * Pure REST JSON pipeline:
 * 1. Resolves TMDB -> anime identity & acquires a request-scoped `x-source-session`
 *    token (`POST /sources/verify` with `{ token: "direct" }`) concurrently.
 *    Zero shared mutable session cache across invocations.
 * 2. Searches `/search?q=...&hideAdult=true` (bounded concurrency), matches exact
 *    AniList/MAL IDs first, falls back to deterministic title scoring + split-cour math.
 * 3. Fetches primary (1080p MP4) and backup (HLS) sources for sub/dub, resolves
 *    playable URLs via direct `streamProxies[0]` `/e/<token>` (zero HEAD calls),
 *    validates backup `.m3u8` playlists live, and attaches VTT/ASS/SRT captions.
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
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
} from "../../core/http";
import { resolveAnimeIdentity } from "../../core/identity";
import { buildStreams } from "../../core/stream-builder";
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
  readonly startDate?: {
    readonly year?: number | null;
    readonly month?: number | null;
    readonly day?: number | null;
  } | null;
  readonly isAdult?: boolean;
}

interface AniLightVerifyResponse {
  readonly sessionToken?: string;
}

interface AniLightSourceRaw {
  readonly quality?: string | number;
  readonly type?: string;
  readonly url?: string | readonly string[];
}

interface AniLightTrackRaw {
  readonly kind?: string;
  readonly lang?: string;
  readonly label?: string;
  readonly url?: string;
}

interface AniLightSourcesResponse {
  readonly sources?: readonly AniLightSourceRaw[];
  readonly tracks?: readonly AniLightTrackRaw[];
  readonly streamProxies?: readonly string[];
  readonly provider?: string;
}

interface ResolvedTarget {
  readonly animeId: number;
  readonly episode: number;
}

interface SourceFetchJob {
  readonly language: "sub" | "dub";
  readonly backup: boolean;
}

function buildApiHeaders(extra: Record<string, string> = {}): Record<string, string> {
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

function normalizeCompactKey(raw: string): string {
  return decodeHtmlEntities(raw).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function collectTitleVariants(item: AniLightMediaItem): string[] {
  const t = item.title;
  const raw = [t?.english, t?.romaji, t?.userPreferred, t?.native];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = decodeHtmlEntities(entry).trim();
    if (clean.length > 0) out.push(clean);
  }
  return out;
}

function toStartTimestamp(item: AniLightMediaItem): number {
  const d = item.startDate;
  if (d && typeof d.year === "number" && d.year > 1900) {
    const month = typeof d.month === "number" && d.month >= 1 && d.month <= 12 ? d.month - 1 : 0;
    const day = typeof d.day === "number" && d.day >= 1 && d.day <= 31 ? d.day : 1;
    return Date.UTC(d.year, month, day);
  }
  if (typeof item.seasonYear === "number" && item.seasonYear > 1900) {
    return Date.UTC(item.seasonYear, 0, 1);
  }
  return Number.MAX_SAFE_INTEGER;
}

function isValidMediaItem(item: AniLightMediaItem): item is AniLightMediaItem & { id: number; slug: string } {
  return (
    typeof item.id === "number" &&
    item.id > 0 &&
    typeof item.slug === "string" &&
    item.slug.trim().length > 0 &&
    item.isAdult !== true
  );
}

function toMatchCandidate(item: AniLightMediaItem & { id: number; slug: string }): MatchCandidate {
  const variants = collectTitleVariants(item);
  const primary = variants[0] ?? item.slug;
  return {
    id: String(item.id),
    title: primary,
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
}

function selectTargetForEpisode(
  items: readonly (AniLightMediaItem & { id: number; slug: string })[],
  matched: AniLightMediaItem & { id: number; slug: string },
  epNum: number
): ResolvedTarget {
  if (typeof matched.episodes === "number" && matched.episodes > 0 && epNum > matched.episodes) {
    const baseKeys = collectTitleVariants(matched).map(normalizeCompactKey).filter((k) => k.length > 0);
    const siblings = items
      .filter((item) => {
        if (item.id === matched.id) return true;
        if (normalizeFormat(item.format) === "MOVIE") return false;
        const keys = collectTitleVariants(item).map(normalizeCompactKey);
        return keys.some((k) => baseKeys.some((b) => k.startsWith(b) || b.startsWith(k)));
      })
      .sort((a, b) => toStartTimestamp(a) - toStartTimestamp(b) || a.id - b.id);

    let offset = 0;
    for (let i = 0; i < siblings.length; i += 1) {
      const cour = siblings[i];
      if (!cour) continue;
      const count = typeof cour.episodes === "number" && cour.episodes > 0 ? cour.episodes : null;
      const isLast = i === siblings.length - 1;
      if (count === null && !isLast) break;
      if (isLast || (count !== null && epNum <= offset + count)) {
        if (epNum > offset) {
          return { animeId: cour.id, episode: epNum - offset };
        }
        break;
      }
      offset += count ?? 0;
    }
  }
  return { animeId: matched.id, episode: epNum };
}

async function acquireSessionToken(budget: Budget): Promise<{ token: string | null; cfBlocked: boolean }> {
  const res = await fetchJson<AniLightVerifyResponse>(`${API_BASE}/sources/verify`, {
    method: "POST",
    headers: buildApiHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ token: "direct" }),
    budget,
    minRemainingMs: 1_500,
    maxBytes: 64_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `Session verify failed (${res.error.code})`, res.error.message);
    return { token: null, cfBlocked: res.error.code === "CF_BLOCKED" };
  }
  const token = typeof res.value.sessionToken === "string" ? res.value.sessionToken.trim() : "";
  return { token: token.length > 0 ? token : null, cfBlocked: false };
}

async function resolveCatalogTarget(
  identity: AnimeIdentity,
  budget: Budget
): Promise<{ target: ResolvedTarget | null; cfBlocked: boolean }> {
  const queries = buildSearchQueries(identity, 3);
  if (queries.length === 0) return { target: null, cfBlocked: false };

  let cfBlocked = false;
  const settled = await runBounded(
    queries,
    async (query) => {
      if (cfBlocked) return [];
      const url = `${API_BASE}/search?q=${encodeURIComponent(query)}&hideAdult=true`;
      const res = await fetchJson<unknown>(url, {
        headers: buildApiHeaders(),
        budget,
        minRemainingMs: 1_500,
        maxBytes: 256_000,
      });
      if (!res.ok) {
        if (res.error.code === "CF_BLOCKED") cfBlocked = true;
        debugLog(PROVIDER_ID, `Search failed (${res.error.code})`, res.error.message);
        return [];
      }
      if (!Array.isArray(res.value)) return [];
      return res.value.filter(
        (entry): entry is AniLightMediaItem & { id: number; slug: string } =>
          typeof entry === "object" && entry !== null && isValidMediaItem(entry as AniLightMediaItem)
      );
    },
    { concurrency: 3, budget, minRemainingMs: 1_000 }
  );

  if (cfBlocked) return { target: null, cfBlocked: true };

  const byId = new Map<number, AniLightMediaItem & { id: number; slug: string }>();
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled") continue;
    for (const item of outcome.value) {
      byId.set(item.id, item);
    }
  }

  const items = Array.from(byId.values());
  if (items.length === 0) return { target: null, cfBlocked: false };

  const exact = items.find(
    (item) =>
      (identity.anilistId !== null && item.anilistId === identity.anilistId) ||
      (identity.malId !== null && item.idMal === identity.malId)
  );
  if (exact) {
    return { target: selectTargetForEpisode(items, exact, identity.targetEpisode), cfBlocked: false };
  }

  const candidates = items.map(toMatchCandidate);
  const best = pickBestMatch(identity, candidates, 450);
  if (!best) return { target: null, cfBlocked: false };
  const matched = byId.get(Number.parseInt(best.id, 10));
  if (!matched) return { target: null, cfBlocked: false };
  return { target: selectTargetForEpisode(items, matched, identity.targetEpisode), cfBlocked: false };
}

function firstUrlToken(raw: string | readonly string[] | undefined): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim().length > 0) return item.trim();
    }
  }
  return null;
}

function resolveDirectPlayableUrl(
  tokenOrUrl: string,
  proxyBase: string | undefined
): string | null {
  const clean = tokenOrUrl.trim();
  if (!clean) return null;
  if (isHttpUrl(clean)) return clean;
  if (proxyBase && isHttpUrl(proxyBase)) {
    return `${proxyBase.replace(/\/+$/, "")}/e/${clean}`;
  }
  return null;
}

function collectCaptions(payload: AniLightSourcesResponse | null): NuvioSubtitle[] {
  const tracks = payload?.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const out: NuvioSubtitle[] = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const raw = tracks[i];
    if (!raw) continue;
    const kind = (raw.kind ?? "captions").toLowerCase();
    if (kind !== "captions" && kind !== "subtitles") continue;
    const token = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!token) continue;

    const url = isHttpUrl(token)
      ? token
      : `${API_BASE}/proxy/captions?token=${encodeURIComponent(token)}`;
    const rawLang = (raw.lang ?? raw.label ?? "en").trim().toLowerCase();
    const langCode = rawLang.split("-")[0]?.slice(0, 8) || "en";
    out.push({
      id: `anilight-${langCode}-${i + 1}`,
      url,
      lang: langCode,
    });
  }
  return out;
}

function extractQualityLabel(raw: string | number | undefined): string {
  const text = String(raw ?? "").trim();
  const match = /(\d{3,4})p/i.exec(text);
  return match?.[1] ? `${match[1]}p` : text || "auto";
}

function dedupeSubtitles(groups: readonly (readonly NuvioSubtitle[])[]): NuvioSubtitle[] {
  const seen = new Set<string>();
  const out: NuvioSubtitle[] = [];
  for (const group of groups) {
    for (const sub of group) {
      if (seen.has(sub.url)) continue;
      seen.add(sub.url);
      out.push(sub);
    }
  }
  return out.sort((a, b) => {
    const aEn = a.lang.startsWith("en") ? 0 : 1;
    const bEn = b.lang.startsWith("en") ? 0 : 1;
    return aEn - bEn;
  });
}

async function fetchSourcesPayload(
  target: ResolvedTarget,
  job: SourceFetchJob,
  sessionToken: string,
  budget: Budget
): Promise<AniLightSourcesResponse | null> {
  const url =
    `${API_BASE}/sources?id=${target.animeId}` +
    `&episode=${target.episode}` +
    `&language=${job.language}` +
    `${job.backup ? "&backup=true" : ""}`;
  const res = await fetchJson<AniLightSourcesResponse>(url, {
    headers: buildApiHeaders({ "x-source-session": sessionToken }),
    budget,
    minRemainingMs: 1_000,
    maxBytes: 256_000,
  });
  if (!res.ok) {
    debugLog(
      PROVIDER_ID,
      `Sources ${job.language}${job.backup ? "/backup" : ""} failed (${res.error.code})`,
      res.error.message
    );
    return null;
  }
  return res.value;
}

async function buildChannelCandidates(
  language: "sub" | "dub",
  primary: AniLightSourcesResponse | null,
  backup: AniLightSourcesResponse | null,
  mediaHeaders: Record<string, string>,
  startedAtMs: number,
  budget: Budget
): Promise<StreamCandidate[]> {
  const subtitles = dedupeSubtitles([collectCaptions(primary), collectCaptions(backup)]);
  const audio: AudioMode = language === "dub" ? "dub" : "sub";
  const subMode = subtitles.length > 0 ? "soft" : audio === "dub" ? "none" : "hard";
  const subLang = audio === "sub" && subMode === "hard" ? "en" : undefined;
  const candidates: StreamCandidate[] = [];

  const primarySources = Array.isArray(primary?.sources) ? primary.sources : [];
  const primaryProxy = primary?.streamProxies?.[0];
  for (let i = 0; i < primarySources.length; i += 1) {
    const entry = primarySources[i];
    if (!entry) continue;
    const token = firstUrlToken(entry.url);
    if (!token) continue;
    const url = resolveDirectPlayableUrl(token, primaryProxy);
    if (!url) continue;

    const isHls = (entry.type ?? "").toLowerCase() === "hls" || /\.m3u8(?:[?#]|$)/i.test(url);
    candidates.push({
      providerName: PROVIDER_NAME,
      server: `Direct${i > 0 ? ` ${i + 1}` : ""}`,
      url,
      format: isHls ? "hls" : "mp4",
      quality: extractQualityLabel(entry.quality),
      audio,
      subMode,
      ...(subLang ? { subLang } : {}),
      headers: mediaHeaders,
      latencyMs: Date.now() - startedAtMs,
      ...(subtitles.length > 0 ? { subtitles } : {}),
    });
  }

  const backupSources = Array.isArray(backup?.sources) ? backup.sources : [];
  const backupProxy = backup?.streamProxies?.[0];
  const backupLabel = backup?.provider?.trim() || "HLS";
  const backupTasks = backupSources.map((entry, idx) => ({ entry, idx }));

  const backupSettled = await runBounded(
    backupTasks,
    async ({ entry, idx }): Promise<StreamCandidate | null> => {
      const token = firstUrlToken(entry.url);
      if (!token) return null;
      const url = resolveDirectPlayableUrl(token, backupProxy);
      if (!url) return null;

      const plRes = await fetchText(url, {
        headers: mediaHeaders,
        budget,
        minRemainingMs: 800,
        maxBytes: 256_000,
      });
      if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) {
        if (!plRes.ok) {
          debugLog(PROVIDER_ID, `Backup HLS check failed (${plRes.error.code})`, plRes.error.message);
        }
        return null;
      }

      const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || url);
      return {
        providerName: PROVIDER_NAME,
        server: `${backupLabel}${idx > 0 ? ` ${idx + 1}` : ""}`,
        url,
        format: "hls",
        quality: parsed.bestQuality !== "auto" ? parsed.bestQuality : extractQualityLabel(entry.quality),
        codec: parsed.bestCodec,
        bitrateBps: parsed.bestBitrateBps,
        audio,
        subMode,
        ...(subLang ? { subLang } : {}),
        headers: mediaHeaders,
        latencyMs: Date.now() - startedAtMs,
        ...(subtitles.length > 0 ? { subtitles } : {}),
      };
    },
    { concurrency: 3, budget, minRemainingMs: 800 }
  );

  for (const outcome of backupSettled) {
    if (outcome.status === "fulfilled" && outcome.value) {
      candidates.push(outcome.value);
    }
  }

  return candidates;
}

export async function getStreams(
  tmdbId: string | number,
  mediaType: string,
  season?: string | number,
  episode?: string | number,
  _userConfig: UserConfig = {}
): Promise<NuvioStream[]> {
  const budget = createBudget(DEFAULT_SOFT_BUDGET_MS);

  // Fail fast on malformed or non-anime TMDB IDs before contacting AniLight
  const identityRes = await resolveAnimeIdentity(tmdbId, mediaType, season, episode, budget);
  if (!identityRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${identityRes.error.code})`, identityRes.error.message);
    return [];
  }

  const identity = identityRes.value;

  // Acquire request-scoped session token and resolve catalog entry concurrently
  const [tokenSettled, catalogSettled] = await Promise.allSettled([
    acquireSessionToken(budget),
    resolveCatalogTarget(identity, budget),
  ]);

  if (tokenSettled.status !== "fulfilled" || tokenSettled.value.cfBlocked || !tokenSettled.value.token) {
    return [];
  }
  if (catalogSettled.status !== "fulfilled" || catalogSettled.value.cfBlocked || !catalogSettled.value.target) {
    return [];
  }

  const sessionToken = tokenSettled.value.token;
  const catalog = catalogSettled.value;
  if (!hasBudget(budget, 1_000)) {
    return [];
  }

  const jobs: SourceFetchJob[] = [
    { language: "sub", backup: false },
    { language: "sub", backup: true },
    { language: "dub", backup: false },
    { language: "dub", backup: true },
  ];

  const startedAtMs = Date.now();
  const payloadSettled = await runBounded(
    jobs,
    (job) => fetchSourcesPayload(catalog.target as ResolvedTarget, job, sessionToken, budget),
    { concurrency: 4, budget, minRemainingMs: 1_000 }
  );

  const subPrimary = payloadSettled[0]?.status === "fulfilled" ? payloadSettled[0].value : null;
  const subBackup = payloadSettled[1]?.status === "fulfilled" ? payloadSettled[1].value : null;
  const dubPrimary = payloadSettled[2]?.status === "fulfilled" ? payloadSettled[2].value : null;
  const dubBackup = payloadSettled[3]?.status === "fulfilled" ? payloadSettled[3].value : null;

  const mediaHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${SITE_ORIGIN}/`,
    Origin: SITE_ORIGIN,
  };

  const [subSettled, dubSettled] = await Promise.allSettled([
    buildChannelCandidates("sub", subPrimary, subBackup, mediaHeaders, startedAtMs, budget),
    buildChannelCandidates("dub", dubPrimary, dubBackup, mediaHeaders, startedAtMs, budget),
  ]);

  const allCandidates: StreamCandidate[] = [];
  if (subSettled.status === "fulfilled") allCandidates.push(...subSettled.value);
  if (dubSettled.status === "fulfilled") allCandidates.push(...dubSettled.value);

  return buildStreams(allCandidates);
}
