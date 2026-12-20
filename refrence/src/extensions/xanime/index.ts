/**
 * Vesper Extension — Xanime (Pure GraphQL `/z2/` · Self-Hosted HLS + Sub/Dub + VTT Subs + OP/ED Jump)
 *
 * Pipeline (100% pure HTTP inside QuickJS):
 *   1. Searches via GraphQL `get_q27` across title & romaji aliases, ranking exact AniList (`al_id`)
 *      and MAL (`ani_id_mal`) ID hits first and falling back to SDK `scoreAnimeMatch`.
 *   2. Paginates episodes via GraphQL `get_q01` (`page = ceil(ep / 50)`) so 1000+ episode series
 *      like One Piece resolve cleanly in 1 request.
 *   3. Extracts `sourcesNode_list` (`souPath` + `m3u8_lists`), external `.vtt` caption tracks, and
 *      native OP/ED `jump` skip markers via GraphQL `get_q07`, validating each `.m3u8` master live.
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

const EXTENSION_ID = "xanime";
const BAKED_ORIGINS = ["https://xanime.app"] as const;
const PAGE_SIZE = 50;

interface XanimeSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: XanimeSettings = { customOrigin: "" };
const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customOrigin",
    label: "Custom Xanime Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for Xanime (e.g. https://xanime.app).",
  },
];

interface XanimeSearchAnimeData {
  ani_id?: string | number;
  ani_id_mal?: string | number | null;
  al_id?: string | number | null;
  info_title?: string;
  info_aliases?: string | string[] | null;
  info_alternative_titles?: Array<{ type?: string; title?: string }> | null;
  info_meta_year?: string | number | null;
  info_meta_type?: string | string[] | null;
  ep_total?: number | null;
  is_hentai?: boolean;
}

interface XanimeSearchItem {
  id: string;
  data?: XanimeSearchAnimeData;
}

interface XanimeEpisodeItem {
  id: string;
  data?: { ani_id?: string; ep_id?: string; ep_index?: number | null };
}

interface XanimeTrackRaw {
  label?: string | null;
  kind?: string | null;
  default?: boolean | null;
  trackPath?: string | null;
}

interface XanimeJumpBound {
  start?: number | null;
  end?: number | null;
}

interface XanimeSourceNode {
  id: string;
  data?: {
    sou_id?: string | null;
    src_name?: string | null;
    src_type?: string | null;
    souPath?: string | null;
    track?: XanimeTrackRaw[] | null;
    jump?: { intro?: XanimeJumpBound | null; outro?: XanimeJumpBound | null } | null;
    m3u8_lists?: Array<{ name?: string | null; iframe?: string | null }> | null;
  };
}

interface RankedEntry {
  aniId: string;
  epTotal: number;
  score: number;
}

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
          jump {
            intro { start end }
            outro { start end }
          }
          m3u8_lists { name iframe }
        }
      }
    }
  }
}`;

function buildHeaders(origin: string, extra: Record<string, string> = {}): Record<string, string> {
  return buildBrowserHeaders(origin, {
    accept: "application/json, text/plain, */*",
    origin,
    referer: `${origin}/`,
    ...extra,
  });
}

async function gqlQuery<T>(
  origin: string,
  query: string,
  variables: Record<string, unknown>,
  timeoutMs: number,
  cancelToken?: string
): Promise<T | null> {
  const res = await httpText(`${origin}/z2/`, {
    method: "POST",
    headers: buildHeaders(origin, { "content-type": "application/json" }),
    body: JSON.stringify({ query: query.trim(), variables }),
    timeoutMs,
    cancelToken,
  });
  if (!res.ok || !res.body) return null;
  try {
    return (JSON.parse(res.body) as { data?: T }).data ?? null;
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: string | number | null | undefined): number | undefined {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function normalizeFormat(raw: string | string[] | null | undefined): AnimeFormat {
  const upper = String(Array.isArray(raw) ? raw[0] : raw || "").trim().toUpperCase();
  if (upper.includes("MOVIE")) return "MOVIE";
  if (upper.includes("OVA")) return "OVA";
  if (upper.includes("ONA")) return "ONA";
  if (upper.includes("SPECIAL")) return "SPECIAL";
  if (upper.includes("SHORT")) return "TV_SHORT";
  return "TV";
}

function collectAliases(data: XanimeSearchAnimeData): string[] {
  const out: string[] = [];
  if (Array.isArray(data.info_aliases)) {
    for (const a of data.info_aliases) {
      if (typeof a === "string" && a.trim()) out.push(decodeHtmlEntities(a.trim()));
    }
  } else if (typeof data.info_aliases === "string" && data.info_aliases.trim()) {
    for (const part of data.info_aliases.split(",")) {
      const clean = decodeHtmlEntities(part.trim());
      if (clean) out.push(clean);
    }
  }
  for (const alt of data.info_alternative_titles || []) {
    if (alt?.title?.trim()) out.push(decodeHtmlEntities(alt.title.trim()));
  }
  return out;
}

async function resolveAnimeEntries(
  req: StreamRequest,
  origin: string,
  startedAt: number
): Promise<RankedEntry[]> {
  const primaryId = req.anime.ids?.primary || req.anime.id;
  const cacheKey = `${EXTENSION_ID}:search:${primaryId}`;

  const { value } = await withSwrCache<RankedEntry[]>(
    { key: cacheKey, ttlMs: 300_000, staleWhileRevalidateMs: 600_000, allowStale: req.allowStale },
    async () => {
      const queries = buildSearchQueries(req.anime).slice(0, 4);
      const settled = await Promise.allSettled(
        queries.map((word) =>
          gqlQuery<{ get_q27?: { items?: XanimeSearchItem[] } }>(
            origin,
            GQL_SEARCH,
            { select: { word, size: 10, page: 1, sortby: "field_score" } },
            computeBudgetedTimeout(6_500, req.budgetMs, startedAt),
            req.cancelToken
          )
        )
      );

      const byAniId = new Map<string, XanimeSearchAnimeData>();
      for (const r of settled) {
        if (r.status !== "fulfilled" || !r.value?.get_q27?.items) continue;
        for (const item of r.value.get_q27.items) {
          const d = item.data;
          const aniId = String(d?.ani_id || item.id || "").trim();
          if (aniId && d && d.is_hentai !== true) byAniId.set(aniId, d);
        }
      }

      if (byAniId.size === 0) return [];

      const alTarget = req.anime.ids?.anilist;
      const malTarget = req.anime.ids?.mal;
      const exactHits: RankedEntry[] = [];
      const scoredHits: RankedEntry[] = [];

      for (const [aniId, d] of byAniId.entries()) {
        const alId = parsePositiveInt(d.al_id);
        const malId = parsePositiveInt(d.ani_id_mal);
        const title = decodeHtmlEntities(String(d.info_title || "")).trim() || aniId;
        const epTotal = Number(d.ep_total || 0);

        let idScore = 0;
        if (alTarget && alId === alTarget) idScore += 2;
        if (malTarget && malId === malTarget) idScore += 2;
        if (epTotal > 0) idScore += 1;

        if ((alTarget && alId === alTarget) || (malTarget && malId === malTarget)) {
          exactHits.push({ aniId, epTotal, score: idScore });
          continue;
        }

        const canonical = alId ? (`anilist:${alId}` as const) : malId ? (`mal:${malId}` as const) : (`xanime:${aniId}` as const);
        const candidate: MatchCandidate = {
          id: aniId,
          title,
          titles: { primary: title, synonyms: collectAliases(d) },
          year: parsePositiveInt(d.info_meta_year),
          format: normalizeFormat(d.info_meta_type),
          episodeCount: epTotal > 0 ? epTotal : undefined,
          ids: buildCanonicalIds(canonical, { anilist: alId, mal: malId }),
        };
        const matchScore = scoreAnimeMatch(req.anime, candidate);
        if (matchScore >= 450) {
          scoredHits.push({ aniId, epTotal, score: matchScore });
        }
      }

      if (exactHits.length > 0) {
        return exactHits.sort((a, b) => b.score - a.score || b.epTotal - a.epTotal).slice(0, 2);
      }
      return scoredHits.sort((a, b) => b.score - a.score || b.epTotal - a.epTotal).slice(0, 2);
    }
  );
  return value;
}

async function resolveEpisodeId(
  origin: string,
  aniId: string,
  req: StreamRequest,
  startedAt: number
): Promise<string | null> {
  const epNum = req.episode.number;
  const targetPage = Math.max(1, Math.ceil(epNum / PAGE_SIZE));
  const pages = targetPage > 1 ? [targetPage, targetPage - 1] : [1];

  for (const page of pages) {
    if (isCancelled(req.cancelToken)) return null;
    const data = await gqlQuery<{ get_q01?: { items?: XanimeEpisodeItem[] } }>(
      origin,
      GQL_EPISODES,
      { select: { ani_id: aniId, init: PAGE_SIZE, size: PAGE_SIZE, page } },
      computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
      req.cancelToken
    );
    const items = data?.get_q01?.items || [];
    const exact = items.find((item) => item.data?.ep_index === epNum);
    if (exact) return String(exact.data?.ep_id || exact.id);
    if (items.length === 0) break;
  }
  return null;
}

function mapLanguageCode(label: string): string {
  const low = label.toLowerCase();
  if (low.includes("english") || low === "en" || low === "eng") return "en";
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

function collectNodeSubtitles(
  rawTracks: XanimeTrackRaw[] | null | undefined,
  headers: Record<string, string>
): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  for (const raw of rawTracks || []) {
    const subUrl = raw?.trackPath?.trim();
    if (!subUrl || !/^https?:\/\//i.test(subUrl)) continue;
    const kind = String(raw.kind || "captions").toLowerCase();
    if (kind === "thumbnails") continue;

    const label = decodeHtmlEntities(String(raw.label || "English")).trim() || "English";
    const fmt: SubtitleFormat = /\.ass(?:[?#]|$)/i.test(subUrl) ? "ass" : /\.srt(?:[?#]|$)/i.test(subUrl) ? "srt" : "vtt";
    const track = normalizeSubtitleTrack({
      url: subUrl,
      label,
      language: mapLanguageCode(label),
      format: fmt,
      isDefault: Boolean(raw.default),
      extensionId: EXTENSION_ID,
      sourceExtensionId: EXTENSION_ID,
      isExternal: false,
      headers,
    });
    if (track) tracks.push(track);
  }
  return tracks;
}

function collectNodeSkips(jump: NonNullable<XanimeSourceNode["data"]>["jump"]): SkipMarker[] {
  const markers: SkipMarker[] = [];
  const intro = jump?.intro;
  if (typeof intro?.start === "number" && typeof intro?.end === "number") {
    const m = normalizeSkipMarker({ kind: "intro", startSeconds: intro.start, endSeconds: intro.end, source: "xanime" });
    if (m) markers.push(m);
  }
  const outro = jump?.outro;
  if (typeof outro?.start === "number" && typeof outro?.end === "number") {
    const m = normalizeSkipMarker({ kind: "outro", startSeconds: outro.start, endSeconds: outro.end, source: "xanime" });
    if (m) markers.push(m);
  }
  return markers;
}

async function emitSourceNode(
  node: XanimeSourceNode,
  origin: string,
  req: StreamRequest,
  startedAt: number,
  collector: StreamCollector
): Promise<boolean> {
  const d = node.data;
  if (!d) return false;

  const category: AudioCategory = String(d.src_type || "sub").toLowerCase() === "dub" ? "dub" : "sub";
  const mediaHeaders = { "User-Agent": BROWSER_USER_AGENT, Referer: `${origin}/`, Origin: origin };

  const subs = collectNodeSubtitles(d.track, mediaHeaders);
  for (const sub of subs) collector.emitSubtitle(sub);
  for (const marker of collectNodeSkips(d.jump)) collector.emitSkip(marker);

  const hasSubs = subs.length > 0;
  const presentation: StreamPresentation = category === "dub" ? "dub" : hasSubs ? "softsub" : "hardsub";

  const candidateUrls: Array<{ label: string; url: string }> = [];
  if (d.souPath && /\.m3u8(?:[?#]|$)/i.test(d.souPath)) {
    candidateUrls.push({
      label: d.src_name ? `Xanime ${d.src_name}` : "Xanime Primary",
      url: d.souPath.trim(),
    });
  }
  for (const extra of d.m3u8_lists || []) {
    const u = extra?.iframe?.trim();
    if (u && /\.m3u8(?:[?#]|$)/i.test(u) && !candidateUrls.some((c) => c.url === u)) {
      candidateUrls.push({ label: extra?.name ? `Xanime ${extra.name}` : "Xanime Mirror", url: u });
    }
  }

  let emitted = false;
  const t0 = Date.now();
  await Promise.allSettled(
    candidateUrls.map(async (item, idx) => {
      const plRes = await httpText(item.url, {
        headers: mediaHeaders,
        timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });
      if (!plRes.ok || !isValidHlsPlaylist(plRes.body)) return;

      const parsed = parseHlsMaster(plRes.body, plRes.url || item.url);
      const src: StreamSource = createStreamSource({
        url: item.url,
        format: "hls",
        quality: parsed.bestQuality || "720p",
        codec: parsed.bestCodec,
        bitrate: parsed.bestBitrate,
        extensionId: EXTENSION_ID,
        providerAlias: "Xanime",
        server: idx === 0 ? item.label : `${item.label} #${idx + 1}`,
        category,
        subType: category === "dub" ? "dub" : hasSubs ? "soft" : "hard",
        presentation,
        audioTracks: parsed.audioTracks.length > 0 ? parsed.audioTracks : undefined,
        headers: mediaHeaders,
        latencyMs: Date.now() - t0,
        serverBonus: idx === 0 ? 20 : 12,
      });
      collector.emitSource(src);
      emitted = true;
    })
  );

  return emitted;
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = resolveMirrors(EXTENSION_ID, BAKED_ORIGINS, settings.customOrigin);
  const origin = origins.find((o) => !isCircuitOpen(o)) ?? origins[0] ?? BAKED_ORIGINS[0];

  const entries = await resolveAnimeEntries(req, origin, startedAt);
  if (entries.length === 0) {
    collector.diag("NOT_FOUND", "search", `No Xanime catalog match for "${req.anime.title}".`);
    return collector.finalize();
  }

  for (const entry of entries) {
    if (isCancelled(req.cancelToken)) break;
    const epId = await resolveEpisodeId(origin, entry.aniId, req, startedAt);
    if (!epId) continue;

    const epData = await gqlQuery<{ get_q07?: { data?: { sourcesNode_list?: XanimeSourceNode[] } } }>(
      origin,
      GQL_EPISODE_SOURCES,
      { select: { id: epId } },
      computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
      req.cancelToken
    );

    const nodes = (epData?.get_q07?.data?.sourcesNode_list || []).filter((node) => {
      const nodeCat = String(node.data?.src_type || "sub").toLowerCase();
      if (req.category === "dub") return nodeCat === "dub";
      if (req.category === "sub") return nodeCat !== "dub";
      return true;
    });

    await Promise.allSettled(nodes.map((node) => emitSourceNode(node, origin, req, startedAt, collector)));
    if (collector.sourceCount() > 0) break;
  }

  if (collector.sourceCount() > 0) {
    recordCircuitSuccess(origin);
  } else {
    recordCircuitFailure(origin);
    collector.diag("NO_SERVERS", "extract", `Xanime returned no active streams for episode ${req.episode.number}.`);
  }

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Xanime",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "xanime:"],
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
