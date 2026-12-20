/**
 * Xanime provider for modern Nuvio QuickJS runtime.
 *
 * Pure GraphQL `/z2/` pipeline:
 * 1. `get_q27`: search by title/romaji queries, match exact AniList/MAL ID first,
 *    fallback to deterministic scoring (`pickBestMatch`).
 * 2. `get_q01`: O(1) paginated episode lookup (`Math.ceil(ep / 50)`).
 * 3. `get_q07`: extract `sourcesNode_list` HLS streams + VTT/ASS/SRT subtitles,
 *    validate each `.m3u8` master live before emitting.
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
import { buildSearchQueries, scoreAnimeMatch, type MatchCandidate } from "../../core/title-matcher";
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

const PROVIDER_ID = "xanime";
const PROVIDER_NAME = "Xanime";
const SITE_ORIGIN = "https://xanime.app";
const GRAPHQL_URL = `${SITE_ORIGIN}/z2/`;
const EPISODES_PAGE_SIZE = 50;

const GQL_SEARCH = `
query get_q27($select: SearchAnime_Select) {
  get_q27(select: $select) {
    items {
      id
      data {
        ani_id
        ani_id_mal
        al_id
        info_title
        info_aliases
        info_alternative_titles { type title }
        info_meta_year
        info_meta_type
        ep_total
        is_hentai
      }
    }
  }
}`;

const GQL_EPISODES = `
query get_q01($select: AnimesEpisodesList_Select) {
  get_q01(select: $select) {
    items {
      id
      data {
        ani_id
        ep_id
        ep_index
      }
    }
  }
}`;

const GQL_EPISODE_SOURCES = `
query get_q07($select: Episodes_Select) {
  get_q07(select: $select) {
    id
    data {
      sourcesNode_list {
        id
        data {
          sou_id
          src_name
          src_type
          souPath
          track { label kind default trackPath }
          m3u8_lists { name iframe }
        }
      }
    }
  }
}`;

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

interface XanimeSearchItem {
  readonly id?: string;
  readonly data?: XanimeSearchAnimeData | null;
}

interface XanimeEpisodeItem {
  readonly id?: string;
  readonly data?: {
    readonly ani_id?: string;
    readonly ep_id?: string;
    readonly ep_index?: number | null;
  } | null;
}

interface XanimeTrackRaw {
  readonly label?: string | null;
  readonly kind?: string | null;
  readonly default?: boolean | null;
  readonly trackPath?: string | null;
}

interface XanimeSourceNode {
  readonly id?: string;
  readonly data?: {
    readonly src_name?: string | null;
    readonly src_type?: string | null;
    readonly souPath?: string | null;
    readonly track?: readonly XanimeTrackRaw[] | null;
    readonly m3u8_lists?: readonly { readonly name?: string | null; readonly iframe?: string | null }[] | null;
  } | null;
}

interface RankedAnimeEntry {
  readonly aniId: string;
  readonly epTotal: number;
  readonly score: number;
}

function parsePositiveInt(raw: string | number | null | undefined): number | null {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeFormat(raw: string | readonly string[] | null | undefined): AnimeFormat {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const up = String(first ?? "").trim().toUpperCase();
  if (up.includes("MOVIE")) return "MOVIE";
  if (up.includes("SHORT")) return "TV_SHORT";
  if (up.includes("OVA")) return "OVA";
  if (up.includes("ONA")) return "ONA";
  if (up.includes("SPECIAL")) return "SPECIAL";
  if (up.length > 0) return "TV";
  return "UNKNOWN";
}

function collectAliases(data: XanimeSearchAnimeData): string[] {
  const out: string[] = [];
  if (Array.isArray(data.info_aliases)) {
    for (const alias of data.info_aliases) {
      if (typeof alias === "string" && alias.trim().length > 0) {
        out.push(decodeHtmlEntities(alias.trim()));
      }
    }
  } else if (typeof data.info_aliases === "string" && data.info_aliases.trim().length > 0) {
    for (const part of data.info_aliases.split(",")) {
      const clean = decodeHtmlEntities(part.trim());
      if (clean.length > 0) out.push(clean);
    }
  }
  if (Array.isArray(data.info_alternative_titles)) {
    for (const alt of data.info_alternative_titles) {
      if (typeof alt.title === "string" && alt.title.trim().length > 0) {
        out.push(decodeHtmlEntities(alt.title.trim()));
      }
    }
  }
  return out;
}

async function gqlQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  budget: Budget
): Promise<{ data: T | null; cfBlocked: boolean }> {
  const res = await fetchJson<{ data?: T }>(GRAPHQL_URL, {
    method: "POST",
    headers: buildBrowserHeaders(SITE_ORIGIN, { "Content-Type": "application/json" }),
    body: JSON.stringify({ query: query.trim(), variables }),
    budget,
    minRemainingMs: 1_200,
    maxBytes: 256_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `GraphQL failed (${res.error.code})`, res.error.message);
    return { data: null, cfBlocked: res.error.code === "CF_BLOCKED" };
  }
  return { data: res.value.data ?? null, cfBlocked: false };
}

async function resolveAnimeEntries(
  identity: AnimeIdentity,
  budget: Budget
): Promise<{ entries: RankedAnimeEntry[]; cfBlocked: boolean }> {
  const queries = buildSearchQueries(identity, 3);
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
    { concurrency: 3, budget, minRemainingMs: 1_200 }
  );

  if (cfBlocked) return { entries: [], cfBlocked: true };

  const byAniId = new Map<string, XanimeSearchAnimeData>();
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled") continue;
    for (const item of outcome.value) {
      const data = item.data;
      if (!data || data.is_hentai === true) continue;
      const aniId = String(data.ani_id ?? item.id ?? "").trim();
      if (aniId.length > 0) byAniId.set(aniId, data);
    }
  }

  if (byAniId.size === 0) return { entries: [], cfBlocked: false };

  const exactHits: RankedAnimeEntry[] = [];
  const scoredHits: RankedAnimeEntry[] = [];

  for (const [aniId, data] of byAniId.entries()) {
    const alId = parsePositiveInt(data.al_id);
    const malId = parsePositiveInt(data.ani_id_mal);
    const epTotal = typeof data.ep_total === "number" && data.ep_total > 0 ? data.ep_total : 0;

    const alMatched = identity.anilistId !== null && alId === identity.anilistId;
    const malMatched = identity.malId !== null && malId === identity.malId;
    if (alMatched || malMatched) {
      const score = (alMatched ? 2 : 0) + (malMatched ? 2 : 0) + (epTotal > 0 ? 1 : 0);
      exactHits.push({ aniId, epTotal, score });
      continue;
    }

    const title = decodeHtmlEntities(String(data.info_title ?? "")).trim() || aniId;
    const candidate: MatchCandidate = {
      id: aniId,
      title,
      titles: { primary: title, synonyms: collectAliases(data) },
      year: parsePositiveInt(data.info_meta_year),
      format: normalizeFormat(data.info_meta_type),
      episodeCount: epTotal > 0 ? epTotal : null,
      anilistId: alId,
      malId,
    };
    const score = scoreAnimeMatch(identity, candidate);
    if (score >= 450) {
      scoredHits.push({ aniId, epTotal, score });
    }
  }

  const ranked = (exactHits.length > 0 ? exactHits : scoredHits)
    .sort((a, b) => b.score - a.score || b.epTotal - a.epTotal)
    .slice(0, 2);

  return { entries: ranked, cfBlocked: false };
}

async function resolveEpisodeId(
  aniId: string,
  epNum: number,
  budget: Budget
): Promise<{ epId: string | null; cfBlocked: boolean }> {
  const targetPage = Math.max(1, Math.ceil(epNum / EPISODES_PAGE_SIZE));
  const pages = targetPage > 1 ? [targetPage, targetPage - 1] : [1];

  for (const page of pages) {
    if (!hasBudget(budget, 1_200)) break;
    const res = await gqlQuery<{ get_q01?: { items?: readonly XanimeEpisodeItem[] } }>(
      GQL_EPISODES,
      { select: { ani_id: aniId, init: EPISODES_PAGE_SIZE, size: EPISODES_PAGE_SIZE, page } },
      budget
    );
    if (res.cfBlocked) return { epId: null, cfBlocked: true };
    const items = res.data?.get_q01?.items ?? [];
    const exact = items.find((item) => item.data?.ep_index === epNum);
    if (exact) {
      const epId = String(exact.data?.ep_id ?? exact.id ?? "").trim();
      return { epId: epId.length > 0 ? epId : null, cfBlocked: false };
    }
    if (items.length === 0) break;
  }

  return { epId: null, cfBlocked: false };
}

function mapLanguageCode(label: string): string {
  const low = label.trim().toLowerCase();
  if (low.includes("english") || low === "en" || low === "eng" || low.startsWith("en-") || low.startsWith("en_") || low.startsWith("eng-")) {
    return "en";
  }
  if (low.includes("spanish") || low === "es") return "es";
  if (low.includes("portuguese") || low === "pt") return "pt";
  if (low.includes("french") || low === "fr") return "fr";
  if (low.includes("german") || low === "de") return "de";
  if (low.includes("italian") || low === "it") return "it";
  if (low.includes("arabic") || low === "ar") return "ar";
  if (low.includes("russian") || low === "ru") return "ru";
  if (low.includes("japanese") || low === "ja") return "ja";
  return low.slice(0, 2) || "en";
}

function collectNodeSubtitles(rawTracks: readonly XanimeTrackRaw[] | null | undefined): NuvioSubtitle[] {
  if (!Array.isArray(rawTracks) || rawTracks.length === 0) return [];
  const out: NuvioSubtitle[] = [];
  for (let i = 0; i < rawTracks.length; i += 1) {
    const raw = rawTracks[i];
    if (!raw) continue;
    const url = (raw.trackPath ?? "").trim();
    if (!isHttpUrl(url)) continue;
    if ((raw.kind ?? "captions").toLowerCase() === "thumbnails") continue;
    const label = decodeHtmlEntities(raw.label ?? "English").trim() || "English";
    const lang = mapLanguageCode(label);
    out.push({
      id: `xanime-${lang}-${i + 1}`,
      url,
      lang,
    });
  }
  return out;
}

async function resolveNodeCandidates(
  node: XanimeSourceNode,
  mediaHeaders: Record<string, string>,
  budget: Budget
): Promise<StreamCandidate[]> {
  const data = node.data;
  if (!data) return [];

  const rawType = (data.src_type ?? "sub").trim().toLowerCase();
  const audio: AudioMode = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
  const subtitles = collectNodeSubtitles(data.track);
  const subMode = subtitles.length > 0 ? "soft" : audio === "dub" || audio === "raw" ? "none" : "hard";
  const subLang = audio === "sub" && subMode === "hard" ? "en" : undefined;

  const targets: { readonly server: string; readonly url: string }[] = [];
  const seen = new Set<string>();
  const labelCounts = new Map<string, number>();
  const addTarget = (rawServer: string, rawUrl: string | null | undefined): void => {
    const url = (rawUrl ?? "").trim();
    if (!isHttpUrl(url) || !/\.m3u8(?:[?#]|$)/i.test(url) || seen.has(url)) return;
    seen.add(url);
    const base = rawServer.trim() || "Primary";
    const countKey = base.toLowerCase();
    const nextCount = (labelCounts.get(countKey) ?? 0) + 1;
    labelCounts.set(countKey, nextCount);
    const server = nextCount > 1 ? `${base} ${nextCount}` : base;
    targets.push({ server, url });
  };

  addTarget(data.src_name?.trim() || "Primary", data.souPath);
  if (Array.isArray(data.m3u8_lists)) {
    for (let i = 0; i < data.m3u8_lists.length; i += 1) {
      const mirror = data.m3u8_lists[i];
      if (!mirror) continue;
      addTarget(mirror.name?.trim() || `Mirror ${i + 1}`, mirror.iframe);
    }
  }

  const startedAtMs = Date.now();
  const settled = await runBounded(
    targets,
    async (item): Promise<StreamCandidate | null> => {
      const plRes = await fetchText(item.url, {
        headers: mediaHeaders,
        budget,
        minRemainingMs: 800,
        maxBytes: 256_000,
      });
      if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) {
        if (!plRes.ok) {
          debugLog(PROVIDER_ID, `HLS validation failed (${plRes.error.code})`, plRes.error.message);
        }
        return null;
      }

      const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || item.url);
      return {
        providerName: PROVIDER_NAME,
        server: item.server,
        url: item.url,
        format: "hls",
        quality: parsed.bestQuality,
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
    { concurrency: 4, budget, minRemainingMs: 800 }
  );

  const out: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value) {
      out.push(outcome.value);
    }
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
  const idRes = await resolveAnimeIdentity(tmdbId, mediaType, season, episode, budget);
  if (!idRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${idRes.error.code})`, idRes.error.message);
    return [];
  }

  const identity = idRes.value;
  const searchRes = await resolveAnimeEntries(identity, budget);
  if (searchRes.cfBlocked || searchRes.entries.length === 0) {
    return [];
  }

  const mediaHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Origin: SITE_ORIGIN,
    Referer: `${SITE_ORIGIN}/`,
  };

  const candidates: StreamCandidate[] = [];
  for (const entry of searchRes.entries) {
    if (!hasBudget(budget, 1_500)) break;
    const epRes = await resolveEpisodeId(entry.aniId, identity.targetEpisode, budget);
    if (epRes.cfBlocked) return [];
    if (!epRes.epId) continue;

    const srcRes = await gqlQuery<{
      get_q07?: { data?: { sourcesNode_list?: readonly XanimeSourceNode[] } };
    }>(GQL_EPISODE_SOURCES, { select: { id: epRes.epId } }, budget);
    if (srcRes.cfBlocked) return [];

    const nodes = srcRes.data?.get_q07?.data?.sourcesNode_list ?? [];
    const settled = await runBounded(
      nodes,
      (node) => resolveNodeCandidates(node, mediaHeaders, budget),
      { concurrency: 3, budget, minRemainingMs: 800 }
    );

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        candidates.push(...outcome.value);
      }
    }

    if (candidates.length > 0) break;
  }

  return buildStreams(candidates);
}
