/**
 * Zero-API-key TMDB -> Anime identity resolver for modern Nuvio.
 *
 * Pipeline (Smart TV 16 MiB RAM safe):
 * 1. `arm.haglund.dev/api/v2/themoviedb?id=<tmdbId>&include=imdb,anilist,myanimelist,kitsu`
 *    (tiny ~44-250B JSON mapping array).
 * 2. Single batched `graphql.anilist.co` `Page(perPage: 50) { media(id_in: $ids, type: ANIME) }`
 *    query (no dynamic GraphQL aliases).
 * 3. Format-filtered, chronologically sorted season & split-cour resolution:
 *    - `movie` -> `MOVIE` entries only
 *    - `tv`/`series` -> `TV` / `ONA` / `TV_SHORT` sorted by `startDate`
 *    - Split-cour episode math across sibling cours
 * 4. Long-runner absolute episode resolution via `api.ani.zip` (primary) with Cinemeta
 *    fallback — strict byte-size guard + zero-allocation linear scanner avoiding
 *    `JSON.parse` on 1+ MB payloads.
 */

import { createLruCache } from "./cache";
import { debugLog, fetchJson, fetchText } from "./http";
import { extractTitleTraits } from "./title-matcher";
import {
  err,
  normalizeMediaType,
  ok,
  type AnimeFormat,
  type AnimeIdentity,
  type Budget,
  type Result,
} from "./types";

const ARM_API_BASE = "https://arm.haglund.dev/api/v2/themoviedb";
const ANILIST_GRAPHQL_URL = "https://graphql.anilist.co";
const CINEMETA_SERIES_BASE = "https://v3-cinemeta.strem.io/meta/series";
const MAX_CINEMETA_BYTES = 2_000_000;
const IDENTITY_CACHE_TTL_MS = 30 * 60_000;

const armCache = createLruCache<ArmEntry[]>(40, IDENTITY_CACHE_TTL_MS);
const anilistCache = createLruCache<AniListMediaNode[]>(40, IDENTITY_CACHE_TTL_MS);
const absEpCache = createLruCache<number>(40, IDENTITY_CACHE_TTL_MS);

const ANILIST_BATCH_QUERY =
  "query($ids:[Int]){Page(perPage:50){media(id_in:$ids,type:ANIME){id idMal format seasonYear episodes duration startDate{year month day}title{english romaji native}synonyms}}}";

export interface ArmEntry {
  readonly imdb?: string | null;
  readonly anilist?: number | null;
  readonly myanimelist?: number | null;
  readonly kitsu?: number | null;
}

export interface AniListMediaNode {
  readonly id: number;
  readonly idMal?: number | null;
  readonly format?: string | null;
  readonly seasonYear?: number | null;
  readonly episodes?: number | null;
  readonly duration?: number | null;
  readonly startDate?: {
    readonly year?: number | null;
    readonly month?: number | null;
    readonly day?: number | null;
  } | null;
  readonly title?: {
    readonly english?: string | null;
    readonly romaji?: string | null;
    readonly native?: string | null;
  } | null;
  readonly synonyms?: readonly string[] | null;
}

export interface SeasonCourResolution {
  readonly entry: AniListMediaNode;
  readonly targetEpisode: number;
  readonly isSingleLongRunner: boolean;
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

function toStartTimestamp(node: AniListMediaNode): number {
  const d = node.startDate;
  if (d && typeof d.year === "number" && d.year > 1900) {
    const m = typeof d.month === "number" && d.month >= 1 && d.month <= 12 ? d.month - 1 : 0;
    const day = typeof d.day === "number" && d.day >= 1 && d.day <= 31 ? d.day : 1;
    return Date.UTC(d.year, m, day);
  }
  return typeof node.seasonYear === "number" && node.seasonYear > 1900 ? Date.UTC(node.seasonYear, 0, 1) : Number.MAX_SAFE_INTEGER;
}

function parsePositiveInt(raw: string | number | undefined): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function filterAndSortByFormat(
  nodes: readonly AniListMediaNode[],
  isSeries: boolean
): AniListMediaNode[] {
  const filtered = nodes.filter((node) => {
    const fmt = normalizeFormat(node.format);
    if (!isSeries) return fmt === "MOVIE";
    return fmt === "TV" || fmt === "ONA" || fmt === "TV_SHORT";
  });

  // Sort chronologically by startDate, then AniList ID for determinism
  return [...filtered].sort((a, b) => toStartTimestamp(a) - toStartTimestamp(b) || a.id - b.id);
}

/**
 * Pure season/cour resolver over format-filtered, chronologically sorted AniList nodes.
 * - Handles `movie` selection.
 * - Handles split-cour TMDB S1 (e.g. S1 Ep 15 across two 12-ep cours -> Cour 2, Ep 3).
 * - Handles multi-season shows (explicit season trait match first, then chronological index).
 * - Flags single long-running TV entries when `requestedSeason > 1` so caller resolves absolute offset.
 */
export function selectSeasonOrCourEntry(
  nodes: readonly AniListMediaNode[],
  isSeries: boolean,
  requestedSeason: number,
  requestedEpisode: number
): SeasonCourResolution | null {
  const eligible = filterAndSortByFormat(nodes, isSeries);
  if (eligible.length === 0) return null;

  if (!isSeries) {
    return {
      entry: eligible[0] as AniListMediaNode,
      targetEpisode: 1,
      isSingleLongRunner: false,
    };
  }

  const season = Math.max(1, Math.floor(requestedSeason));
  const episode = Math.max(1, Math.floor(requestedEpisode));

  if (eligible.length === 1) {
    return {
      entry: eligible[0] as AniListMediaNode,
      targetEpisode: episode,
      isSingleLongRunner: season > 1,
    };
  }

  // Case A: Season 1 with episode exceeding Cour 1 -> walk cumulative split-cour counts
  if (season === 1) {
    const first = eligible[0] as AniListMediaNode;
    if (typeof first.episodes === "number" && first.episodes > 0 && episode > first.episodes) {
      let remaining = episode;
      for (const cour of eligible) {
        const count = cour.episodes;
        if (typeof count === "number" && count > 0) {
          if (remaining <= count) {
            return { entry: cour, targetEpisode: remaining, isSingleLongRunner: false };
          }
          remaining -= count;
        } else {
          // Ongoing or unknown-count cour absorbs remaining episodes
          return { entry: cour, targetEpisode: remaining, isSingleLongRunner: false };
        }
      }
      const last = eligible[eligible.length - 1] as AniListMediaNode;
      return { entry: last, targetEpisode: Math.max(1, remaining), isSingleLongRunner: false };
    }
    return { entry: first, targetEpisode: episode, isSingleLongRunner: false };
  }

  // Case B: Season > 1 — check explicit season number trait on titles/synonyms first
  const traitMatch = eligible.find((node) => {
    const names = [node.title?.english, node.title?.romaji, ...(node.synonyms ?? [])];
    for (const name of names) {
      if (typeof name === "string" && extractTitleTraits(name).season === season) {
        return true;
      }
    }
    return false;
  });
  if (traitMatch) {
    return { entry: traitMatch, targetEpisode: episode, isSingleLongRunner: false };
  }

  // Chronological fallback over format-filtered TV/ONA/TV_SHORT entries
  const byOrder = eligible[season - 1];
  if (byOrder) {
    return { entry: byOrder, targetEpisode: episode, isSingleLongRunner: false };
  }

  // If season index exceeds known AniList entries (e.g., TMDB split arcs), check cumulative overflow
  return {
    entry: eligible[0] as AniListMediaNode,
    targetEpisode: episode,
    isSingleLongRunner: true,
  };
}

const ANIZIP_MAPPINGS_BASE = "https://api.ani.zip/mappings";
const MAX_OFFSET_BYTES = 2_000_000;

/**
 * Zero-allocation linear scanner over `api.ani.zip` JSON text to find the exact
 * `absoluteEpisodeNumber` for `(targetSeason, targetEpisode)` without `JSON.parse()`.
 */
export function scanAniZipAbsoluteEpisode(
  rawJson: string,
  targetSeason: number,
  targetEpisode: number
): number | null {
  if (targetSeason <= 0 || targetEpisode <= 0) return null;
  const episodesIdx = rawJson.indexOf('"episodes"');
  if (episodesIdx < 0) return null;

  const seasonNeedle = `"seasonNumber":${targetSeason},`;
  const episodeNeedle = `"episodeNumber":${targetEpisode},`;
  let pos = episodesIdx;

  while (pos < rawJson.length) {
    const sIdx = rawJson.indexOf(seasonNeedle, pos);
    if (sIdx < 0) break;

    const nextClose = rawJson.indexOf("}", sIdx);
    const nextOpen = rawJson.indexOf("{", sIdx);
    const endIdx = Math.min(
      nextClose >= 0 ? nextClose : sIdx + 180,
      nextOpen >= 0 ? nextOpen : sIdx + 180,
      sIdx + 180
    );
    const entrySlice = rawJson.slice(sIdx, endIdx);
    if (entrySlice.includes(episodeNeedle)) {
      const absMatch = /"absoluteEpisodeNumber"\s*:\s*(\d+)/.exec(entrySlice);
      if (absMatch?.[1]) {
        const abs = Number.parseInt(absMatch[1], 10);
        if (Number.isFinite(abs) && abs > 0) return abs;
      }
    }
    pos = sIdx + seasonNeedle.length;
  }

  return null;
}

/**
 * Zero-allocation linear scanner over Cinemeta JSON text to compute the episode offset
 * before `targetSeason` (sum of `maxEpisode` for seasons `1 .. targetSeason - 1`).
 * Avoids `JSON.parse()` on 1+ MB long-runner metadata payloads on 16 MiB Smart TV workers.
 */
export function scanCinemetaSeasonOffset(rawJson: string, targetSeason: number): number | null {
  if (targetSeason <= 1) return 0;

  const videosIdx = rawJson.indexOf('"videos"');
  if (videosIdx < 0) return null;

  const maxEpPerSeason = new Map<number, number>();
  let pos = videosIdx;

  while (pos < rawJson.length) {
    const braceStart = rawJson.indexOf("{", pos);
    if (braceStart < 0) break;

    const nextBrace = rawJson.indexOf("}", braceStart + 1);
    if (nextBrace < 0) break;

    const chunk = rawJson.slice(braceStart, nextBrace + 1);
    const sMatch = /"season"\s*:\s*(\d+)/.exec(chunk);
    const eMatch = /"episode"\s*:\s*(\d+)/.exec(chunk);

    if (sMatch?.[1] && eMatch?.[1]) {
      const s = Number.parseInt(sMatch[1], 10);
      const e = Number.parseInt(eMatch[1], 10);
      if (s > 0 && s < targetSeason && e > 0) {
        const prev = maxEpPerSeason.get(s) ?? 0;
        if (e > prev) maxEpPerSeason.set(s, e);
      }
    }

    pos = nextBrace + 1;
  }

  if (maxEpPerSeason.size === 0) return null;

  let offset = 0;
  for (const count of maxEpPerSeason.values()) {
    offset += count;
  }
  return offset > 0 ? offset : null;
}

async function resolveLongRunnerAbsoluteEpisode(
  anilistId: number,
  imdbId: string | null,
  targetSeason: number,
  targetEpisode: number,
  budget: Budget
): Promise<number | null> {
  const cacheKey = `${anilistId}:${targetSeason}:${targetEpisode}`;
  const cached = absEpCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const aniZipUrl = `${ANIZIP_MAPPINGS_BASE}?anilist_id=${encodeURIComponent(String(anilistId))}`;
  const aniZipRes = await fetchText(aniZipUrl, {
    budget,
    minRemainingMs: 1_500,
    maxBytes: MAX_OFFSET_BYTES,
  });
  if (aniZipRes.ok) {
    const exact = scanAniZipAbsoluteEpisode(aniZipRes.value.text, targetSeason, targetEpisode);
    if (exact !== null) {
      absEpCache.set(cacheKey, exact);
      return exact;
    }
  } else {
    debugLog("identity", `ani.zip offset skipped (${aniZipRes.error.code})`, aniZipRes.error.message);
  }

  if (!imdbId) return null;
  const cinemetaUrl = `${CINEMETA_SERIES_BASE}/${encodeURIComponent(imdbId)}.json`;
  const cinRes = await fetchText(cinemetaUrl, {
    budget,
    minRemainingMs: 1_500,
    maxBytes: MAX_CINEMETA_BYTES,
  });
  if (!cinRes.ok) {
    debugLog("identity", `Cinemeta offset skipped (${cinRes.error.code})`, cinRes.error.message);
    return null;
  }
  const offset = scanCinemetaSeasonOffset(cinRes.value.text, targetSeason);
  if (offset !== null && offset > 0) {
    const abs = offset + targetEpisode;
    absEpCache.set(cacheKey, abs);
    return abs;
  }
  return null;
}

export interface ParsedIdentityRequest {
  readonly tmdbId: string;
  readonly mediaType: "movie" | "tv";
  readonly isSeries: boolean;
  readonly requestedSeason: number;
  readonly requestedEpisode: number;
}

export function parseIdentityRequest(
  tmdbIdRaw: string | number,
  mediaTypeRaw: string,
  seasonRaw: string | number | undefined,
  episodeRaw: string | number | undefined
): Result<ParsedIdentityRequest> {
  const tmdbId = String(tmdbIdRaw ?? "").trim();
  if (!/^\d+$/.test(tmdbId)) {
    return err("NO_MATCH", `Invalid TMDB ID: "${tmdbId}"`);
  }
  const rawMedia = String(mediaTypeRaw ?? "").trim().toLowerCase();
  if (rawMedia !== "tv" && rawMedia !== "series" && rawMedia !== "movie") {
    return err("NO_MATCH", `Unsupported mediaType: "${mediaTypeRaw}"`);
  }
  const mediaType = normalizeMediaType(rawMedia);
  const isSeries = mediaType === "tv";
  return ok({
    tmdbId,
    mediaType,
    isSeries,
    requestedSeason: isSeries ? parsePositiveInt(seasonRaw) : 1,
    requestedEpisode: isSeries ? parsePositiveInt(episodeRaw) : 1,
  });
}

export async function fetchArmEntries(tmdbId: string, budget: Budget): Promise<Result<ArmEntry[]>> {
  const cached = armCache.get(tmdbId);
  if (cached) return ok(cached);

  const armUrl = `${ARM_API_BASE}?id=${encodeURIComponent(tmdbId)}&include=imdb,anilist,myanimelist,kitsu`;
  const armRes = await fetchJson<ArmEntry[]>(armUrl, { budget, minRemainingMs: 1_000, maxBytes: 128_000 });
  if (!armRes.ok) return armRes;
  if (!Array.isArray(armRes.value) || armRes.value.length === 0) {
    return err("NO_MATCH", `No ARM mapping: ${tmdbId}`);
  }
  armCache.set(tmdbId, armRes.value);
  return ok(armRes.value);
}

export async function resolveIdentityFromArm(
  req: ParsedIdentityRequest,
  armEntries: readonly ArmEntry[],
  budget: Budget
): Promise<Result<AnimeIdentity>> {
  const byAl = new Map<number, ArmEntry>();
  let fallbackImdb: string | null = null;
  for (const row of armEntries) {
    if (!row) continue;
    if (typeof row.imdb === "string" && row.imdb && !fallbackImdb) fallbackImdb = row.imdb;
    if (typeof row.anilist === "number" && row.anilist > 0 && !byAl.has(row.anilist)) byAl.set(row.anilist, row);
  }

  const ids = Array.from(byAl.keys()).slice(0, 50);
  if (ids.length === 0) return err("NO_MATCH", `No AniList ID: ${req.tmdbId}`);

  const idsKey = ids.join(",");
  let mediaList = anilistCache.get(idsKey);
  if (!mediaList) {
    const gqlRes = await fetchJson<{ data?: { Page?: { media?: AniListMediaNode[] } } }>(
      ANILIST_GRAPHQL_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: ANILIST_BATCH_QUERY, variables: { ids } }),
        budget,
        minRemainingMs: 1_000,
        maxBytes: 256_000,
      }
    );
    if (!gqlRes.ok) return gqlRes;
    const fetched = gqlRes.value.data?.Page?.media;
    if (!Array.isArray(fetched) || fetched.length === 0) return err("NO_MATCH", `No AniList media: ${req.tmdbId}`);
    mediaList = fetched;
    anilistCache.set(idsKey, mediaList);
  }

  const selection = selectSeasonOrCourEntry(mediaList, req.isSeries, req.requestedSeason, req.requestedEpisode);
  if (!selection) return err("NO_MATCH", `No match: ${req.tmdbId} S${req.requestedSeason}E${req.requestedEpisode}`);

  const node = selection.entry;
  const armRow = byAl.get(node.id);
  const imdbId =
    (typeof armRow?.imdb === "string" && armRow.imdb.length > 0 ? armRow.imdb : null) ?? fallbackImdb;

  let targetEpisode = selection.targetEpisode;
  let absoluteEpisode: number | null = null;

  if (selection.isSingleLongRunner && req.requestedSeason > 1) {
    const resolvedAbs = await resolveLongRunnerAbsoluteEpisode(
      node.id,
      imdbId,
      req.requestedSeason,
      req.requestedEpisode,
      budget
    );
    if (resolvedAbs !== null && resolvedAbs > 0) {
      absoluteEpisode = resolvedAbs;
      targetEpisode = resolvedAbs;
    }
  } else if (req.isSeries && req.requestedSeason === 1) {
    absoluteEpisode = req.requestedEpisode;
  }

  const english = node.title?.english?.trim() || null;
  const romaji = node.title?.romaji?.trim() || null;
  const native = node.title?.native?.trim() || null;
  const primary = english ?? romaji ?? native ?? `TMDB ${req.tmdbId}`;
  const synonyms = Array.isArray(node.synonyms)
    ? node.synonyms.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const durationMinutes =
    typeof node.duration === "number" && Number.isFinite(node.duration) && node.duration > 0
      ? node.duration
      : null;

  return ok({
    tmdbId: req.tmdbId,
    mediaType: req.mediaType,
    isSeries: req.isSeries,
    requestedSeason: req.requestedSeason,
    requestedEpisode: req.requestedEpisode,
    anilistId: node.id,
    malId: node.idMal ?? armRow?.myanimelist ?? null,
    kitsuId: armRow?.kitsu ?? null,
    imdbId,
    targetEpisode,
    absoluteEpisode,
    titles: { primary, english, romaji, native, synonyms },
    format: normalizeFormat(node.format),
    year: typeof node.seasonYear === "number" ? node.seasonYear : null,
    episodeCount: typeof node.episodes === "number" ? node.episodes : null,
    durationMinutes,
  });
}

export async function resolveAnimeIdentity(
  tmdbIdRaw: string | number,
  mediaTypeRaw: string,
  seasonRaw: string | number | undefined,
  episodeRaw: string | number | undefined,
  budget: Budget
): Promise<Result<AnimeIdentity>> {
  const reqRes = parseIdentityRequest(tmdbIdRaw, mediaTypeRaw, seasonRaw, episodeRaw);
  if (!reqRes.ok) return reqRes;
  const armRes = await fetchArmEntries(reqRes.value.tmdbId, budget);
  if (!armRes.ok) return armRes;
  return resolveIdentityFromArm(reqRes.value, armRes.value, budget);
}
