/**
 * Xanime provider for modern Nuvio QuickJS runtime.
 *
 * Optimizations:
 * - Bounded lazy LRU caches for search entries (30m) and episode pages (15m).
 * - At most 2 concise search queries in parallel (primary + romaji).
 * - Skips redundant mirrors once primary + top backup resolve.
 * - Full raw subtitle labels forwarded to canonical `normalizeSubtitles`.
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { createLruCache } from "../../core/cache";
import { runBounded } from "../../core/concurrency";
import { isValidHlsPlaylist, parseHlsMaster } from "../../core/hls-parser";
import { decodeHtmlEntities } from "../../core/html-utils";
import { BROWSER_USER_AGENT, buildBrowserHeaders, debugLog, fetchJson, fetchText, isHttpUrl } from "../../core/http";
import { resolveAnimeIdentity } from "../../core/identity";
import { buildStreams } from "../../core/stream-builder";
import { normalizeSubtitles } from "../../core/subtitles";
import { buildSearchQueries, scoreAnimeMatch, type MatchCandidate } from "../../core/title-matcher";
import type {
  AnimeFormat,
  AnimeIdentity,
  AudioMode,
  Budget,
  NuvioStream,
  StreamCandidate,
  UserConfig,
} from "../../core/types";

const PROVIDER_ID = "xanime";
const PROVIDER_NAME = "Xanime";
const SITE_ORIGIN = "https://xanime.app";
const GRAPHQL_URL = `${SITE_ORIGIN}/z2/`;
const EPISODES_PAGE_SIZE = 50;

const GQL_SEARCH = `query get_q27($select: SearchAnime_Select){get_q27(select:$select){items{id data{ani_id ani_id_mal al_id info_title info_aliases info_alternative_titles{type title} info_meta_year info_meta_type ep_total is_hentai}}}}`;
const GQL_EPISODES = `query get_q01($select: AnimesEpisodesList_Select){get_q01(select:$select){items{id data{ani_id ep_id ep_index}}}}`;
const GQL_SOURCES = `query get_q07($select: Episodes_Select){get_q07(select:$select){id data{sourcesNode_list{id data{sou_id src_name src_type souPath track{label kind default trackPath} m3u8_lists{name iframe}}}}}}`;

interface XanimeSearchAnimeData {
  readonly ani_id?: string | number | null;
  readonly ani_id_mal?: string | number | null;
  readonly al_id?: string | number | null;
  readonly info_title?: string | null;
  readonly info_aliases?: string | readonly string[] | null;
  readonly info_alternative_titles?: readonly { readonly type?: string; readonly title?: string }[] | null;
  readonly info_meta_year?: string | number | null;
  readonly info_meta_type?: string | readonly string[] | null;
  readonly ep_total?: number | null;
  readonly is_hentai?: boolean;
}
interface XanimeSearchItem { readonly id?: string; readonly data?: XanimeSearchAnimeData | null; }
interface XanimeEpisodeItem { readonly id?: string; readonly data?: { readonly ep_id?: string; readonly ep_index?: number | null } | null; }
interface XanimeTrackRaw { readonly label?: string | null; readonly kind?: string | null; readonly trackPath?: string | null; }
interface XanimeSourceNode {
  readonly data?: {
    readonly src_name?: string | null;
    readonly src_type?: string | null;
    readonly souPath?: string | null;
    readonly track?: readonly XanimeTrackRaw[] | null;
    readonly m3u8_lists?: readonly { readonly name?: string | null; readonly iframe?: string | null }[] | null;
  } | null;
}
interface RankedEntry { readonly aniId: string; readonly epTotal: number; readonly score: number; }
interface EpCacheItem { readonly index: number; readonly epId: string; }

const searchCache = createLruCache<RankedEntry[]>(30, 30 * 60_000);
const epPageCache = createLruCache<EpCacheItem[]>(30, 15 * 60_000);

function parsePosInt(raw: string | number | null | undefined): number | null {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeFormat(raw: string | readonly string[] | null | undefined): AnimeFormat {
  const up = String((Array.isArray(raw) ? raw[0] : raw) ?? "").trim().toUpperCase();
  if (up.includes("MOVIE")) return "MOVIE";
  if (up.includes("SHORT")) return "TV_SHORT";
  if (up.includes("OVA")) return "OVA";
  if (up.includes("ONA")) return "ONA";
  if (up.includes("SPECIAL")) return "SPECIAL";
  return up.length > 0 ? "TV" : "UNKNOWN";
}

function collectAliases(data: XanimeSearchAnimeData): string[] {
  const out: string[] = [];
  if (Array.isArray(data.info_aliases)) {
    for (const a of data.info_aliases) if (typeof a === "string" && a.trim()) out.push(decodeHtmlEntities(a.trim()));
  } else if (typeof data.info_aliases === "string" && data.info_aliases.trim()) {
    for (const part of data.info_aliases.split(",")) if (part.trim()) out.push(decodeHtmlEntities(part.trim()));
  }
  if (Array.isArray(data.info_alternative_titles)) {
    for (const alt of data.info_alternative_titles) if (typeof alt.title === "string" && alt.title.trim()) out.push(decodeHtmlEntities(alt.title.trim()));
  }
  return out;
}

async function gqlQuery<T>(query: string, variables: Record<string, unknown>, budget: Budget): Promise<{ data: T | null; cfBlocked: boolean }> {
  const res = await fetchJson<{ data?: T }>(GRAPHQL_URL, {
    method: "POST",
    headers: buildBrowserHeaders(SITE_ORIGIN, { "Content-Type": "application/json" }),
    body: JSON.stringify({ query, variables }),
    budget, minRemainingMs: 1_000, maxBytes: 256_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `GraphQL failed (${res.error.code})`, res.error.message);
    return { data: null, cfBlocked: res.error.code === "CF_BLOCKED" };
  }
  return { data: res.value.data ?? null, cfBlocked: false };
}

async function resolveAnimeEntries(identity: AnimeIdentity, budget: Budget): Promise<{ entries: RankedEntry[]; cfBlocked: boolean }> {
  const cacheKey = identity.anilistId ? `al:${identity.anilistId}` : `t:${identity.tmdbId}:${identity.requestedSeason}`;
  const cached = searchCache.get(cacheKey);
  if (cached) return { entries: cached, cfBlocked: false };

  const queries = buildSearchQueries(identity, 2);
  if (queries.length === 0) return { entries: [], cfBlocked: false };

  let cfBlocked = false;
  const settled = await runBounded(
    queries,
    async (word) => {
      if (cfBlocked) return [];
      const res = await gqlQuery<{ get_q27?: { items?: readonly XanimeSearchItem[] } }>(
        GQL_SEARCH,
        { select: { word, size: 10, page: 1, sortby: "field_score" } },
        budget
      );
      if (res.cfBlocked) cfBlocked = true;
      return res.data?.get_q27?.items ?? [];
    },
    { concurrency: 2, budget, minRemainingMs: 1_000 }
  );
  if (cfBlocked) return { entries: [], cfBlocked: true };

  const byAniId = new Map<string, XanimeSearchAnimeData>();
  for (const out of settled) {
    if (out.status !== "fulfilled") continue;
    for (const item of out.value) {
      if (!item.data || item.data.is_hentai === true) continue;
      const id = String(item.data.ani_id ?? item.id ?? "").trim();
      if (id) byAniId.set(id, item.data);
    }
  }
  if (byAniId.size === 0) return { entries: [], cfBlocked: false };

  const exact: RankedEntry[] = [];
  const scored: RankedEntry[] = [];
  for (const [aniId, data] of byAniId.entries()) {
    const alId = parsePosInt(data.al_id);
    const malId = parsePosInt(data.ani_id_mal);
    const epTotal = typeof data.ep_total === "number" && data.ep_total > 0 ? data.ep_total : 0;
    const alHit = identity.anilistId !== null && alId === identity.anilistId;
    const malHit = identity.malId !== null && malId === identity.malId;
    if (alHit || malHit) {
      exact.push({ aniId, epTotal, score: (alHit ? 2 : 0) + (malHit ? 2 : 0) + (epTotal > 0 ? 1 : 0) });
      continue;
    }
    const title = decodeHtmlEntities(String(data.info_title ?? "")).trim() || aniId;
    const cand: MatchCandidate = {
      id: aniId, title, titles: { primary: title, synonyms: collectAliases(data) },
      year: parsePosInt(data.info_meta_year), format: normalizeFormat(data.info_meta_type),
      episodeCount: epTotal > 0 ? epTotal : null, anilistId: alId, malId,
    };
    const score = scoreAnimeMatch(identity, cand);
    if (score >= 450) scored.push({ aniId, epTotal, score });
  }

  const ranked = (exact.length > 0 ? exact : scored).sort((a, b) => b.score - a.score || b.epTotal - a.epTotal).slice(0, 2);
  if (ranked.length > 0) searchCache.set(cacheKey, ranked);
  return { entries: ranked, cfBlocked: false };
}

async function resolveEpisodeId(aniId: string, epNum: number, budget: Budget): Promise<{ epId: string | null; cfBlocked: boolean }> {
  const targetPage = Math.max(1, Math.ceil(epNum / EPISODES_PAGE_SIZE));
  for (const page of targetPage > 1 ? [targetPage, targetPage - 1] : [1]) {
    const cacheKey = `${aniId}:${page}`;
    let pageItems = epPageCache.get(cacheKey);
    if (!pageItems) {
      if (!hasBudget(budget, 1_000)) break;
      const res = await gqlQuery<{ get_q01?: { items?: readonly XanimeEpisodeItem[] } }>(
        GQL_EPISODES,
        { select: { ani_id: aniId, init: EPISODES_PAGE_SIZE, size: EPISODES_PAGE_SIZE, page } },
        budget
      );
      if (res.cfBlocked) return { epId: null, cfBlocked: true };
      pageItems = (res.data?.get_q01?.items ?? [])
        .map((item) => ({
          index: item.data?.ep_index ?? -1,
          epId: String(item.data?.ep_id ?? item.id ?? "").trim(),
        }))
        .filter((x) => x.index > 0 && x.epId.length > 0);
      if (pageItems.length > 0) epPageCache.set(cacheKey, pageItems);
    }
    const exact = pageItems.find((x) => x.index === epNum);
    if (exact) return { epId: exact.epId, cfBlocked: false };
    if (pageItems.length === 0) break;
  }
  return { epId: null, cfBlocked: false };
}

async function resolveNodeCandidates(
  node: XanimeSourceNode,
  mediaHeaders: Record<string, string>,
  identity: AnimeIdentity,
  budget: Budget
): Promise<StreamCandidate[]> {
  const data = node.data;
  if (!data) return [];
  const rawType = (data.src_type ?? "sub").trim().toLowerCase();
  const audio: AudioMode = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
  const subtitles = normalizeSubtitles(
    data.track?.map((t) => ({ url: t.trackPath ?? "", label: t.label, kind: t.kind }))
  );
  const subMode = subtitles.length > 0 ? "soft" : audio === "dub" || audio === "raw" ? "none" : "hard";

  const targets: { server: string; url: string }[] = [];
  const seen = new Set<string>();
  const addTarget = (rawServer: string, rawUrl: string | null | undefined): void => {
    const url = (rawUrl ?? "").trim();
    if (!isHttpUrl(url) || !/\.m3u8(?:[?#]|$)/i.test(url) || seen.has(url) || targets.length >= 2) return;
    seen.add(url);
    targets.push({ server: rawServer.trim() || "Primary", url });
  };
  addTarget(data.src_name ?? "Primary", data.souPath);
  if (Array.isArray(data.m3u8_lists)) {
    for (let i = 0; i < data.m3u8_lists.length; i += 1) {
      const m = data.m3u8_lists[i];
      if (m) addTarget(m.name ?? `Mirror ${i + 1}`, m.iframe);
    }
  }

  const startedAtMs = Date.now();
  const isTvSeries = identity.isSeries && identity.format === "TV";
  const settled = await runBounded(
    targets,
    async (item): Promise<StreamCandidate | null> => {
      const plRes = await fetchText(item.url, { headers: mediaHeaders, budget, minRemainingMs: 800, maxBytes: 256_000 });
      if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) return null;
      const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || item.url);
      return {
        providerName: PROVIDER_NAME,
        server: item.server,
        url: item.url,
        format: "hls",
        quality: parsed.bestQuality,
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
    },
    { concurrency: 2, budget, minRemainingMs: 800 }
  );

  const out: StreamCandidate[] = [];
  for (const outcome of settled) if (outcome.status === "fulfilled" && outcome.value) out.push(outcome.value);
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
  const idRes = await resolveAnimeIdentity(tmdbId, mediaType, season, episode, budget);
  if (!idRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${idRes.error.code})`, idRes.error.message);
    return [];
  }
  const identity = idRes.value;
  const searchRes = await resolveAnimeEntries(identity, budget);
  if (searchRes.cfBlocked || searchRes.entries.length === 0) return [];

  const mediaHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Origin: SITE_ORIGIN,
    Referer: `${SITE_ORIGIN}/`,
  };
  const candidates: StreamCandidate[] = [];
  for (const entry of searchRes.entries) {
    if (!hasBudget(budget, 1_200)) break;
    const epRes = await resolveEpisodeId(entry.aniId, identity.targetEpisode, budget);
    if (epRes.cfBlocked) return [];
    if (!epRes.epId) continue;

    const srcRes = await gqlQuery<{ get_q07?: { data?: { sourcesNode_list?: readonly XanimeSourceNode[] } } }>(
      GQL_SOURCES, { select: { id: epRes.epId } }, budget
    );
    if (srcRes.cfBlocked) return [];
    const settled = await runBounded(
      srcRes.data?.get_q07?.data?.sourcesNode_list ?? [],
      (node) => resolveNodeCandidates(node, mediaHeaders, identity, budget),
      { concurrency: 3, budget, minRemainingMs: 800 }
    );
    for (const outcome of settled) if (outcome.status === "fulfilled") candidates.push(...outcome.value);
    if (candidates.length > 0) break;
  }
  return buildStreams(candidates);
}
