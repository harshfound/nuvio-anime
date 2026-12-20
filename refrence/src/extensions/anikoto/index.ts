/**
 * Vesper Extension — Anikoto v1.2.0 (Fast `data-tip` Direct Lookup + MegaPlay + Skip + Subtitles)
 *
 * Optimized pipeline (100% pure HTTP inside QuickJS):
 *   1. Searches `/filter?keyword=...` (with `/ajax/anime/search` JSON fallback) and extracts
 *      `data-tip="<numericId>"` directly from search cards — eliminating `/watch/{slug}` round-trips.
 *   2. Resolves multi-season slugs via `/api/seasons/{id}` when `seasonNumber > 1` is needed.
 *   3. Fetches `/ajax/episode/list/{id}` -> `/ajax/server/list` (prioritizing `HD` & `softsub`
 *      servers) -> concurrent `megaPlayExtractor` extraction with automatic softsub promotion.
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
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
  type SubtitleType,
} from "../../../../vesper-sdk/sdk";
import { megaPlayExtractor } from "../../extractors/megaplay";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  classifyHttpFailure,
  buildBrowserHeaders,
  computeBudgetedTimeout,
  getHost,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import {
  buildSearchQueries,
  extractTitleTraits,
  findEpisodeMatch,
  resolveBestAnimeMatch,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import { normalizeSkipMarker } from "../../../../vesper-sdk/src/lib/media";
import {
  decodeHtmlEntities,
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
  runBounded,
} from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "anikoto";
const BAKED_ORIGINS = ["https://anikototv.bz", "https://anikoto.cz", "https://anikoto.to", "https://anikoto.bz"] as const;

interface AnikotoSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: AnikotoSettings = { customOrigin: "" };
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

interface AnikotoShowRef {
  slug: string;
  origin: string;
  numericId?: string;
}

interface AnikotoEpisode {
  number: number;
  serverToken: string;
}

interface AnikotoServerLink {
  linkId: string;
  name: string;
  category: AudioCategory;
  subType: SubtitleType;
}

const FORMAT_TOKENS: Array<[string, AnimeFormat]> = [
  ["MOVIE", "MOVIE"],
  ["OVA", "OVA"],
  ["ONA", "ONA"],
  ["SPECIAL", "SPECIAL"],
  ["TV", "TV"],
];

function parseFormatHint(raw: string): AnimeFormat {
  const up = raw.toUpperCase();
  for (const [needle, fmt] of FORMAT_TOKENS) {
    if (up.includes(needle)) return fmt;
  }
  return "UNKNOWN";
}

function unwrapAjaxHtml(body: string): string {
  try {
    const parsed = JSON.parse(body) as { result?: string | { html?: string } };
    if (typeof parsed.result === "string") return parsed.result;
    if (parsed.result && typeof parsed.result === "object" && typeof parsed.result.html === "string") {
      return parsed.result.html;
    }
  } catch {
    // Raw HTML fallback
  }
  return body;
}

async function fetchAnikoto(
  path: string,
  origins: readonly string[],
  opts: { timeoutMs: number; cancelToken?: string; xhr?: boolean; refererPath?: string }
): Promise<{ ok: true; origin: string; body: string } | { ok: false; status: number; code: string; message: string }> {
  let lastStatus = 0;
  let lastCode = "UPSTREAM_DOWN";
  let lastMessage = "No healthy Anikoto mirror available.";

  for (const origin of origins) {
    if (isCancelled(opts.cancelToken)) {
      return { ok: false, status: 499, code: "CANCELLED", message: "Cancelled." };
    }
    const circuitKey = `anikoto:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const headers = buildBrowserHeaders(origin, {
      Accept: opts.xhr ? "application/json, text/javascript, */*; q=0.01" : "text/html,application/xhtml+xml,*/*;q=0.8",
      ...(opts.refererPath ? { Referer: `${origin}${opts.refererPath}` } : {}),
      ...(opts.xhr ? { "X-Requested-With": "XMLHttpRequest" } : {}),
    });

    const res = await httpText(`${origin}${path}`, {
      headers,
      timeoutMs: opts.timeoutMs,
      cancelToken: opts.cancelToken,
    });
    if (res.ok && res.body) {
      recordCircuitSuccess(circuitKey);
      return { ok: true, origin, body: res.body };
    }

    lastStatus = res.status;
    const classified = classifyHttpFailure(res);
    lastCode = classified.code;
    lastMessage = `${origin}${path} returned HTTP ${res.status}`;
    if (classified.retryable || res.status === 0 || res.status === 403 || res.status >= 500) {
      recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
      continue;
    }
    break;
  }

  return { ok: false, status: lastStatus, code: lastCode, message: lastMessage };
}

function parseSearchCards(html: string): Array<MatchCandidate & { numericId?: string }> {
  const host = getHost();
  const cards = host.html.select(html, ".item, .aitem, .film_list-wrap .flw-item, a.item");
  const out: Array<MatchCandidate & { numericId?: string }> = [];
  const seen = new Set<string>();

  for (const card of cards) {
    const link = host.html.selectOne(card.html, 'a[href*="/watch/"]') ?? (card.attrs?.href?.includes("/watch/") ? card : null);
    const slug = link?.attrs?.href?.match(/\/watch\/([^/?#]+)/)?.[1]?.trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const tipNode = host.html.selectOne(card.html, "[data-tip]");
    const numericId = tipNode?.attrs?.["data-tip"]?.match(/^\d+$/)?.[0];
    const titleNode = host.html.selectOne(card.html, "a.name.d-title, .name.d-title, a.title, .name a, .film-name a");
    const title = decodeHtmlEntities(titleNode?.text || link?.attrs?.title || link?.text || "").trim();
    if (!title) continue;

    const romaji = titleNode?.attrs?.["data-jp"] ? decodeHtmlEntities(titleNode.attrs["data-jp"]).trim() : null;
    const epNum = Number.parseInt((host.html.selectOne(card.html, ".sub, .tick-sub")?.text || "").replace(/[^\d]/g, ""), 10);
    const typeText = host.html.selectOne(card.html, ".type, .fdi-item, .info b")?.text || "";
    const yearMatch = card.text.match(/\b(19\d{2}|20\d{2})\b/);

    out.push({
      id: slug,
      numericId,
      title,
      titles: { primary: title, romaji },
      format: parseFormatHint(typeText),
      year: yearMatch?.[1] ? Number.parseInt(yearMatch[1], 10) : null,
      episodeCount: Number.isFinite(epNum) && epNum > 0 ? epNum : null,
    });
  }
  return out;
}

async function resolveShow(
  req: StreamRequest | SubtitleRequest,
  origins: readonly string[],
  startedAt: number
): Promise<AnikotoShowRef | null> {
  const customSlug = req.anime.ids?.custom?.anikoto || (req.anime.id.startsWith("anikoto:") ? req.anime.id.slice(8) : "");
  if (customSlug) return { slug: customSlug, origin: origins[0] ?? BAKED_ORIGINS[0] };

  const swr = await withSwrCache<AnikotoShowRef | null>(
    {
      key: `anikoto:show:v2:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.slug),
    },
    async () => {
      let best: (AnikotoShowRef & { score: number }) | null = null;
      for (const q of buildSearchQueries(req.anime)) {
        if (isCancelled(req.cancelToken)) break;
        const encoded = encodeURIComponent(q);
        let res = await fetchAnikoto(`/filter?keyword=${encoded}&page=1`, origins, {
          timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });
        let html = res.ok ? res.body : "";
        if (!html || parseSearchCards(html).length === 0) {
          const ajaxRes = await fetchAnikoto(`/ajax/anime/search?keyword=${encoded}`, origins, {
            timeoutMs: computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
            xhr: true,
          });
          if (ajaxRes.ok) {
            res = ajaxRes;
            html = unwrapAjaxHtml(ajaxRes.body);
          }
        }
        if (!res.ok || !html) continue;

        const cands = parseSearchCards(html);
        const match = resolveBestAnimeMatch(req.anime, cands, 380);
        if (match && (!best || match.matchScore > best.score)) {
          best = { slug: match.id, origin: res.origin, numericId: match.numericId, score: match.matchScore };
          if (match.matchScore >= 760) break;
        }
      }
      return best ? { slug: best.slug, origin: best.origin, numericId: best.numericId } : null;
    }
  );
  return swr.value;
}

async function resolveNumericAnimeId(
  origins: readonly string[],
  show: AnikotoShowRef,
  seasonNumber: number | null | undefined,
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<{ id: string; origin: string; slug: string } | null> {
  let activeOrigin = show.origin;
  let activeSlug = show.slug;
  let numericId = show.numericId || "";

  if (!numericId) {
    const watchRes = await fetchAnikoto(`/watch/${encodeURIComponent(activeSlug)}`, origins, {
      timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
      cancelToken: req.cancelToken,
    });
    if (!watchRes.ok) return null;
    activeOrigin = watchRes.origin;
    const host = getHost();
    numericId =
      host.html.selectOne(watchRes.body, "#watch-main[data-id], .rate-box[data-id], [data-mal][data-id]")?.attrs?.["data-id"] ||
      watchRes.body.match(/data-id="(\d+)"/i)?.[1] ||
      "";
  }
  if (!numericId) return null;

  // If caller asked for Season > 1 but search landed on Season 1 hub, check `/api/seasons/:id`
  if (seasonNumber && seasonNumber > 1) {
    const seasonRes = await fetchAnikoto(`/api/seasons/${encodeURIComponent(numericId)}`, [activeOrigin], {
      timeoutMs: computeBudgetedTimeout(3_500, req.budgetMs, startedAt),
      cancelToken: req.cancelToken,
      xhr: true,
      refererPath: `/watch/${activeSlug}`,
    });
    if (seasonRes.ok) {
      const seasonHtml = unwrapAjaxHtml(seasonRes.body);
      const slides = getHost().html.select(seasonHtml, "a[href*='/watch/']");
      const match = slides.find((a) => extractTitleTraits(decodeHtmlEntities(a.text || "")).season === seasonNumber);
      const seasonSlug = match?.attrs?.href?.match(/\/watch\/([^/?#]+)/)?.[1]?.trim();
      if (seasonSlug && seasonSlug !== activeSlug) {
        const altWatch = await fetchAnikoto(`/watch/${encodeURIComponent(seasonSlug)}`, [activeOrigin], {
          timeoutMs: computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });
        const altId = altWatch.ok ? altWatch.body.match(/data-id="(\d+)"/i)?.[1] : undefined;
        if (altId) {
          numericId = altId;
          activeSlug = seasonSlug;
        }
      }
    }
  }

  return { id: numericId, origin: activeOrigin, slug: activeSlug };
}

async function fetchEpisodes(
  origins: readonly string[],
  resolved: { id: string; origin: string; slug: string },
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<AnikotoEpisode[]> {
  const swr = await withSwrCache<AnikotoEpisode[]>(
    {
      key: `anikoto:eps:v3:${resolved.id}`,
      ttlMs: 20 * 60_000,
      staleWhileRevalidateMs: 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => v.length > 0,
    },
    async () => {
      const epRes = await fetchAnikoto(`/ajax/episode/list/${encodeURIComponent(resolved.id)}`, origins, {
        timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
        xhr: true,
        refererPath: `/watch/${resolved.slug}`,
      });
      if (!epRes.ok) return [];

      const out: AnikotoEpisode[] = [];
      for (const n of getHost().html.select(unwrapAjaxHtml(epRes.body), "a[data-num], a[data-ids], a[data-id]")) {
        const num = Number.parseFloat(n.attrs["data-num"] || n.text || "");
        const token = n.attrs["data-ids"] || n.attrs["data-id"] || "";
        if (Number.isFinite(num) && token) out.push({ number: num, serverToken: token });
      }
      return out;
    }
  );
  return swr.value;
}

async function fetchServers(
  origin: string,
  slug: string,
  serverToken: string,
  categoryFilter: StreamRequest["category"],
  req: StreamRequest | SubtitleRequest,
  startedAt: number
): Promise<AnikotoServerLink[]> {
  const res = await httpText(`${origin}/ajax/server/list?servers=${encodeURIComponent(serverToken)}`, {
    headers: buildBrowserHeaders(origin, {
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${origin}/watch/${slug}`,
      "X-Requested-With": "XMLHttpRequest",
    }),
    timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  if (!res.ok || !res.body) return [];

  const host = getHost();
  const html = unwrapAjaxHtml(res.body);
  const out: AnikotoServerLink[] = [];
  const seen = new Set<string>();

  for (const group of host.html.select(html, ".type[data-type], [data-type]")) {
    const rawType = (group.attrs["data-type"] || "").toLowerCase();
    const category: AudioCategory = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
    const subType: SubtitleType =
      rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : rawType === "softsub" || rawType === "ssub" ? "soft" : "hard";
    if (categoryFilter !== "all" && category !== categoryFilter) continue;

    for (const item of host.html.select(group.html, "li[data-link-id], [data-link-id]")) {
      const linkId = item.attrs["data-link-id"] || "";
      if (!linkId || seen.has(linkId)) continue;
      seen.add(linkId);
      const name = decodeHtmlEntities(item.text || `Server ${out.length + 1}`).trim() || "MegaPlay";
      out.push({ linkId, name, category, subType });
    }
  }

  // Prefer softsub servers, then HD mirrors (`HD-2` etc.) ahead of others
  return out.sort((a, b) => {
    const softDiff = (a.subType === "soft" ? 0 : 1) - (b.subType === "soft" ? 0 : 1);
    if (softDiff !== 0) return softDiff;
    const hdDiff = (b.name.toLowerCase().includes("hd") ? 1 : 0) - (a.name.toLowerCase().includes("hd") ? 1 : 0);
    return hdDiff;
  });
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = resolveMirrors("anikoto", BAKED_ORIGINS, settings.customOrigin);

  const show = await resolveShow(req, origins, startedAt);
  if (!show) {
    collector.diag("NO_MATCH", "search", `No Anikoto match found for "${req.anime.title}".`);
    return collector.finalize();
  }

  const orderedOrigins = [show.origin, ...origins.filter((o) => o !== show.origin)];
  const resolved = await resolveNumericAnimeId(orderedOrigins, show, req.episode.seasonNumber, req, startedAt);
  if (!resolved) {
    collector.diag("NO_MATCH", "resolve", `Unable to resolve Anikoto numeric anime ID for "${show.slug}".`);
    return collector.finalize();
  }

  const episodes = await fetchEpisodes(orderedOrigins, resolved, req, startedAt);
  const ep = findEpisodeMatch(episodes, req.episode);
  if (!ep) {
    collector.diag("NO_EPISODES", "resolve", `Episode ${req.episode.number} not found for Anikoto "${resolved.slug}".`);
    return collector.finalize();
  }

  const servers = await fetchServers(resolved.origin, resolved.slug, ep.serverToken, req.category, req, startedAt);
  if (servers.length === 0) {
    collector.diag("NO_SERVERS", "servers", `No Anikoto servers returned for episode ${ep.number}.`);
    return collector.finalize();
  }

  collector.emitProgress("servers", 0, servers.length);
  let completed = 0;

  await runBounded(
    servers,
    6,
    async (srv) => {
      if (isCancelled(req.cancelToken)) return;

      const ajaxRes = await httpText(`${resolved.origin}/ajax/server?get=${encodeURIComponent(srv.linkId)}`, {
        headers: buildBrowserHeaders(resolved.origin, {
          Accept: "application/json, text/javascript, */*; q=0.01",
          Referer: `${resolved.origin}/watch/${resolved.slug}`,
          "X-Requested-With": "XMLHttpRequest",
        }),
        timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });

      completed += 1;
      collector.emitProgress("extract", completed, servers.length);

      if (!ajaxRes.ok || !ajaxRes.body) {
        const classified = classifyHttpFailure(ajaxRes);
        collector.diag(classified.code, "servers", `Anikoto server ${srv.name} failed (${ajaxRes.status}).`, {
          server: srv.name,
          httpStatus: ajaxRes.status,
          retryable: classified.retryable,
        });
        return;
      }

      let embedUrl = "";
      let skipData: { intro?: [number, number]; outro?: [number, number] } | undefined;
      try {
        const parsed = JSON.parse(ajaxRes.body) as { result?: { url?: string; skip_data?: { intro?: [number, number]; outro?: [number, number] } } };
        embedUrl = parsed.result?.url || "";
        skipData = parsed.result?.skip_data;
      } catch {
        collector.diag("MALFORMED_RESPONSE", "servers", `Invalid JSON from Anikoto server ${srv.name}.`, { server: srv.name });
        return;
      }

      for (const [kind, range] of [["intro", skipData?.intro], ["outro", skipData?.outro]] as const) {
        if (!Array.isArray(range) || range.length < 2) continue;
        const marker = normalizeSkipMarker({ kind, startSeconds: range[0], endSeconds: range[1], source: EXTENSION_ID });
        if (marker) collector.emitSkip(marker);
      }

      if (!embedUrl || !megaPlayExtractor.canHandle(embedUrl)) return;
      const presentation = srv.subType === "soft" ? "softsub" : srv.subType === "hard" ? "hardsub" : srv.subType === "dub" ? "dub" : "raw";

      const extracted = await megaPlayExtractor.extract({
        embedUrl,
        referer: `${resolved.origin}/watch/${resolved.slug}`,
        extensionId: EXTENSION_ID,
        server: `${srv.name} (${srv.category})`,
        category: srv.category,
        subType: srv.subType,
        presentation,
        serverBonus: srv.name.toLowerCase().includes("hd") ? 22 : 12,
        timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });

      for (const s of extracted.sources) collector.emitSource(s);
      for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
      for (const skip of extracted.skipMarkers) collector.emitSkip(skip);
      for (const d of extracted.diagnostics) collector.emitDiagnostic(d);
    },
    { isCancelled: () => isCancelled(req.cancelToken), budgetMs: req.budgetMs, startedAtMs: startedAt }
  );

  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Anikoto",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "anikoto:"],
  getSettingsSchema: () => SETTINGS_SCHEMA,
  resolveStreams: resolveStreamsInternal,
  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({ ...req, category: "sub" });
    let tracks = res.data.subtitles;
    if (req.preferredLanguages?.length) {
      const prefs = new Set(req.preferredLanguages.map((l) => l.toLowerCase()));
      tracks = [...tracks].sort((a, b) => (prefs.has(a.language) ? 0 : 1) - (prefs.has(b.language) ? 0 : 1));
    }
    return createEnvelope(tracks, { startedAtMs: startedAt, diagnostics: res.diagnostics, partial: res.partial });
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
    return createEnvelope(res.data.skipMarkers, { startedAtMs: startedAt, diagnostics: res.diagnostics, partial: res.partial });
  },
});
