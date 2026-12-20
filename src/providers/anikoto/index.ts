/**
 * Anikoto provider for modern Nuvio QuickJS runtime.
 *
 * - Zero DOM parser: uses linear `extractElements` / `extractOpeningTags` / `extractAttr`.
 * - Single `parseSearchCards()` pass per response (no duplicate parsing).
 * - Preserves `data-tip="<numericId>"` direct lookup and `/api/seasons/:id` multi-season lookup.
 * - Extracts MegaPlay streams via `src/extractors/megaplay.ts` (bounded concurrency max 4).
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { runBounded } from "../../core/concurrency";
import {
  decodeHtmlEntities,
  extractAttr,
  extractElements,
  extractOpeningTags,
  stripHtmlTags,
} from "../../core/html-utils";
import {
  buildBrowserHeaders,
  debugLog,
  fetchText,
  isHttpUrl,
} from "../../core/http";
import { resolveAnimeIdentity } from "../../core/identity";
import { buildStreams } from "../../core/stream-builder";
import {
  buildSearchQueries,
  extractTitleTraits,
  pickBestMatch,
  type MatchCandidate,
} from "../../core/title-matcher";
import type {
  AnimeFormat,
  AnimeIdentity,
  AudioMode,
  Budget,
  NuvioStream,
  StreamCandidate,
  SubMode,
  UserConfig,
} from "../../core/types";
import { canHandleMegaPlay, extractMegaPlay } from "../../extractors/megaplay";

const PROVIDER_ID = "anikoto";
const PROVIDER_NAME = "Anikoto";
const ORIGINS = [
  "https://anikototv.bz",
  "https://anikoto.cz",
  "https://anikoto.to",
  "https://anikoto.bz",
] as const;

interface SearchCardCandidate extends MatchCandidate {
  readonly numericId: string | null;
}

interface AnikotoShowRef {
  readonly slug: string;
  readonly origin: string;
  readonly numericId: string | null;
}

interface AnikotoEpisode {
  readonly number: number;
  readonly serverToken: string;
}

interface AnikotoServerLink {
  readonly linkId: string;
  readonly name: string;
  readonly audio: AudioMode;
  readonly subMode: SubMode;
}

function parseFormatHint(raw: string): AnimeFormat {
  const up = raw.toUpperCase();
  if (up.includes("MOVIE")) return "MOVIE";
  if (up.includes("OVA")) return "OVA";
  if (up.includes("ONA")) return "ONA";
  if (up.includes("SPECIAL")) return "SPECIAL";
  if (up.includes("TV")) return "TV";
  return "UNKNOWN";
}

function unwrapAjaxHtml(body: string): string {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith("{")) return body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "result" in parsed) {
      const result = (parsed as { result?: unknown }).result;
      if (typeof result === "string") return result;
      if (result && typeof result === "object" && typeof (result as { html?: unknown }).html === "string") {
        return (result as { html: string }).html;
      }
    }
  } catch (cause) {
    debugLog(PROVIDER_ID, "AJAX JSON fallback to HTML", cause instanceof Error ? cause.message : String(cause));
  }
  return body;
}

async function fetchFromMirrors(
  path: string,
  origins: readonly string[],
  budget: Budget,
  opts: { xhr?: boolean; refererPath?: string; maxBytes?: number } = {}
): Promise<{ origin: string; body: string } | null> {
  for (const origin of origins) {
    if (!hasBudget(budget, 1_200)) break;
    const extra: Record<string, string> = {
      Accept: opts.xhr
        ? "application/json, text/javascript, */*; q=0.01"
        : "text/html,application/xhtml+xml,*/*;q=0.8",
    };
    if (opts.refererPath) extra["Referer"] = `${origin}${opts.refererPath}`;
    if (opts.xhr) extra["X-Requested-With"] = "XMLHttpRequest";

    const res = await fetchText(`${origin}${path}`, {
      headers: buildBrowserHeaders(origin, extra),
      budget,
      minRemainingMs: 1_000,
      maxBytes: opts.maxBytes ?? 512_000,
    });
    if (res.ok) {
      return { origin, body: res.value.text };
    }
    debugLog(PROVIDER_ID, `Mirror ${origin}${path} (${res.error.code})`, res.error.message);
    if (res.error.status !== undefined && res.error.status >= 400 && res.error.status < 500 && res.error.status !== 403 && res.error.status !== 429) {
      break;
    }
  }
  return null;
}

function hasClassToken(tag: string, tokens: readonly string[]): boolean {
  const cls = (extractAttr(tag, "class") ?? "").toLowerCase();
  if (!cls) return false;
  const parts = cls.split(/\s+/);
  for (const token of tokens) {
    if (parts.includes(token)) return true;
  }
  return false;
}

function extractMatchingDivSlices(html: string, classTokens: readonly string[]): string[] {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let pos = 0;

  while (pos < lower.length) {
    const start = lower.indexOf("<div", pos);
    if (start < 0) break;
    const after = lower[start + 4];
    if (after !== " " && after !== "\t" && after !== "\n" && after !== "\r" && after !== ">") {
      pos = start + 4;
      continue;
    }
    const openEnd = lower.indexOf(">", start + 4);
    if (openEnd < 0) break;
    const tag = html.slice(start, openEnd + 1);
    if (!hasClassToken(tag, classTokens)) {
      pos = openEnd + 1;
      continue;
    }

    let depth = 1;
    let cursor = openEnd + 1;
    while (cursor < lower.length && depth > 0) {
      const nextOpen = lower.indexOf("<div", cursor);
      const nextClose = lower.indexOf("</div", cursor);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = lower[nextOpen + 4];
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ">") {
          depth += 1;
        }
        cursor = nextOpen + 4;
      } else {
        depth -= 1;
        const closeEnd = lower.indexOf(">", nextClose + 5);
        if (closeEnd < 0) break;
        if (depth === 0) {
          out.push(html.slice(start, closeEnd + 1));
          pos = closeEnd + 1;
          break;
        }
        cursor = closeEnd + 1;
      }
    }
    if (depth > 0) {
      pos = openEnd + 1;
    }
  }
  return out;
}

function parseSearchCards(html: string): SearchCardCandidate[] {
  const out: SearchCardCandidate[] = [];
  const seen = new Set<string>();

  const divCards = extractMatchingDivSlices(html, ["item", "flw-item", "aitem"]);
  const ajaxAnchorCards =
    divCards.length === 0
      ? extractElements(html, "a")
          .filter((a) => hasClassToken(a.tag, ["item"]) || (extractAttr(a.tag, "href") ?? "").includes("/watch/"))
          .map((a) => `${a.tag}${a.innerHtml}</a>`)
      : [];

  const scanHtmls = divCards.length > 0 ? divCards : ajaxAnchorCards;

  for (const chunk of scanHtmls) {
    const anchors = extractElements(chunk, "a");
    let slug: string | null = null;
    let title = "";
    let romaji: string | null = null;
    let numericId: string | null = null;

    for (const a of anchors) {
      const href = extractAttr(a.tag, "href") ?? "";
      const slugMatch = /\/watch\/([^/?#]+)/.exec(href);
      if (slugMatch?.[1] && !slug) {
        slug = slugMatch[1].trim();
        const attrTitle = extractAttr(a.tag, "title") ?? "";
        const textTitle = decodeHtmlEntities(stripHtmlTags(a.innerHtml)).trim();
        title = attrTitle.trim() || textTitle;
        const jp = extractAttr(a.tag, "data-jp");
        if (jp) romaji = jp.trim();
      }
      if (hasClassToken(a.tag, ["name", "title", "d-title"])) {
        const textTitle = decodeHtmlEntities(stripHtmlTags(a.innerHtml)).trim();
        if (textTitle) title = textTitle;
        const jp = extractAttr(a.tag, "data-jp");
        if (jp) romaji = jp.trim();
      }
      if (!numericId) {
        const tip = extractAttr(a.tag, "data-tip");
        if (tip && /^\d+$/.test(tip.trim())) numericId = tip.trim();
      }
    }

    if (!title) {
      const imgAlt = /<img[^>]+alt=["']([^"']+)["']/i.exec(chunk)?.[1];
      if (imgAlt) title = decodeHtmlEntities(imgAlt).trim();
    }
    if (!slug || !title || seen.has(slug)) continue;
    seen.add(slug);

    if (!numericId) {
      const tipMatch = /data-tip=["'](\d+)["']/i.exec(chunk);
      if (tipMatch?.[1]) numericId = tipMatch[1];
    }

    const plainText = decodeHtmlEntities(stripHtmlTags(chunk));
    const yearMatch = /\b(19\d{2}|20\d{2})\b/.exec(plainText);
    const epMatch = /\b(?:ep|sub)\s*(\d+)\b/i.exec(plainText);

    out.push({
      id: slug,
      numericId,
      title,
      titles: { primary: title, romaji },
      format: parseFormatHint(plainText),
      year: yearMatch?.[1] ? Number.parseInt(yearMatch[1], 10) : null,
      episodeCount: epMatch?.[1] ? Number.parseInt(epMatch[1], 10) : null,
    });
  }

  return out;
}

async function resolveShow(identity: AnimeIdentity, budget: Budget): Promise<AnikotoShowRef | null> {
  const queries = buildSearchQueries(identity, 3);
  let best: (AnikotoShowRef & { score: number }) | null = null;

  for (const query of queries) {
    if (!hasBudget(budget, 1_500)) break;
    const encoded = encodeURIComponent(query);

    let res = await fetchFromMirrors(`/filter?keyword=${encoded}&page=1`, ORIGINS, budget);
    let cards = res ? parseSearchCards(res.body) : [];

    if (cards.length === 0) {
      const ajaxRes = await fetchFromMirrors(`/ajax/anime/search?keyword=${encoded}`, ORIGINS, budget, { xhr: true });
      if (ajaxRes) {
        res = ajaxRes;
        cards = parseSearchCards(unwrapAjaxHtml(ajaxRes.body));
      }
    }

    if (!res || cards.length === 0) continue;
    const match = pickBestMatch(identity, cards, 380);
    if (match && (!best || match.matchScore > best.score)) {
      best = {
        slug: match.id,
        origin: res.origin,
        numericId: match.numericId,
        score: match.matchScore,
      };
      if (match.matchScore >= 760) break;
    }
  }

  return best ? { slug: best.slug, origin: best.origin, numericId: best.numericId } : null;
}

async function resolveNumericIdAndSeason(
  show: AnikotoShowRef,
  requestedSeason: number,
  budget: Budget
): Promise<{ id: string; origin: string; slug: string } | null> {
  let activeOrigin = show.origin;
  let activeSlug = show.slug;
  let numericId = show.numericId ?? "";
  const orderedOrigins = [show.origin, ...ORIGINS.filter((o) => o !== show.origin)];

  if (!numericId) {
    const watchRes = await fetchFromMirrors(`/watch/${encodeURIComponent(activeSlug)}`, orderedOrigins, budget);
    if (!watchRes) return null;
    activeOrigin = watchRes.origin;
    numericId = /data-id=["'](\d+)["']/i.exec(watchRes.body)?.[1] ?? "";
  }
  if (!numericId) return null;

  if (requestedSeason > 1) {
    const seasonRes = await fetchFromMirrors(`/api/seasons/${encodeURIComponent(numericId)}`, [activeOrigin], budget, {
      xhr: true,
      refererPath: `/watch/${activeSlug}`,
    });
    if (seasonRes) {
      const anchors = extractElements(unwrapAjaxHtml(seasonRes.body), "a");
      for (const a of anchors) {
        const href = extractAttr(a.tag, "href") ?? "";
        const slugMatch = /\/watch\/([^/?#]+)/.exec(href);
        if (!slugMatch?.[1]) continue;
        const text = decodeHtmlEntities(stripHtmlTags(a.innerHtml)).trim();
        if (extractTitleTraits(text).season === requestedSeason && slugMatch[1] !== activeSlug) {
          const altWatch = await fetchFromMirrors(`/watch/${encodeURIComponent(slugMatch[1])}`, [activeOrigin], budget);
          const altId = altWatch ? /data-id=["'](\d+)["']/i.exec(altWatch.body)?.[1] : undefined;
          if (altId) {
            numericId = altId;
            activeSlug = slugMatch[1];
            break;
          }
        }
      }
    }
  }

  return { id: numericId, origin: activeOrigin, slug: activeSlug };
}

async function fetchEpisodes(
  resolved: { id: string; origin: string; slug: string },
  budget: Budget
): Promise<AnikotoEpisode[]> {
  const orderedOrigins = [resolved.origin, ...ORIGINS.filter((o) => o !== resolved.origin)];
  const epRes = await fetchFromMirrors(
    `/ajax/episode/list/${encodeURIComponent(resolved.id)}`,
    orderedOrigins,
    budget,
    { xhr: true, refererPath: `/watch/${resolved.slug}`, maxBytes: 1_200_000 }
  );
  if (!epRes) return [];

  const html = unwrapAjaxHtml(epRes.body);
  const out: AnikotoEpisode[] = [];
  for (const tag of extractOpeningTags(html, "a")) {
    const numRaw = extractAttr(tag, "data-num") ?? "";
    const token = extractAttr(tag, "data-ids") ?? extractAttr(tag, "data-id") ?? "";
    const num = Number.parseFloat(numRaw);
    if (Number.isFinite(num) && token.trim().length > 0) {
      out.push({ number: num, serverToken: token.trim() });
    }
  }
  return out;
}

async function fetchServers(
  origin: string,
  slug: string,
  serverToken: string,
  budget: Budget
): Promise<AnikotoServerLink[]> {
  const res = await fetchText(`${origin}/ajax/server/list?servers=${encodeURIComponent(serverToken)}`, {
    headers: buildBrowserHeaders(origin, {
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${origin}/watch/${slug}`,
      "X-Requested-With": "XMLHttpRequest",
    }),
    budget,
    minRemainingMs: 1_000,
    maxBytes: 128_000,
  });
  if (!res.ok) return [];

  const html = unwrapAjaxHtml(res.value.text);
  const groups = extractMatchingDivSlices(html, ["type"]);
  const out: AnikotoServerLink[] = [];
  const seen = new Set<string>();
  const labelCounts = new Map<string, number>();

  for (const groupHtml of groups) {
    const openEnd = groupHtml.indexOf(">");
    if (openEnd < 0) continue;
    const openTag = groupHtml.slice(0, openEnd + 1);
    const rawType = (extractAttr(openTag, "data-type") ?? "").toLowerCase();
    if (!rawType) continue;
    const audio: AudioMode = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
    const subMode: SubMode =
      rawType === "dub" || rawType === "raw"
        ? "none"
        : rawType === "softsub" || rawType === "ssub"
          ? "soft"
          : "hard";

    for (const li of extractElements(groupHtml.slice(openEnd + 1), "li")) {
      const linkId = (extractAttr(li.tag, "data-link-id") ?? "").trim();
      if (!linkId || seen.has(linkId)) continue;
      seen.add(linkId);
      const baseName = decodeHtmlEntities(stripHtmlTags(li.innerHtml)).trim() || "MegaPlay";
      const countKey = `${audio}:${subMode}:${baseName.toLowerCase()}`;
      const nextCount = (labelCounts.get(countKey) ?? 0) + 1;
      labelCounts.set(countKey, nextCount);
      const name = nextCount > 1 ? `${baseName} ${nextCount}` : baseName;
      out.push({ linkId, name, audio, subMode });
    }
  }

  return out.sort((a, b) => {
    const softDiff = (a.subMode === "soft" ? 0 : 1) - (b.subMode === "soft" ? 0 : 1);
    if (softDiff !== 0) return softDiff;
    return (b.name.toLowerCase().includes("hd") ? 1 : 0) - (a.name.toLowerCase().includes("hd") ? 1 : 0);
  });
}

async function resolveServerCandidate(
  origin: string,
  slug: string,
  srv: AnikotoServerLink,
  budget: Budget
): Promise<StreamCandidate | null> {
  const ajaxRes = await fetchText(`${origin}/ajax/server?get=${encodeURIComponent(srv.linkId)}`, {
    headers: buildBrowserHeaders(origin, {
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${origin}/watch/${slug}`,
      "X-Requested-With": "XMLHttpRequest",
    }),
    budget,
    minRemainingMs: 1_000,
    maxBytes: 64_000,
  });
  if (!ajaxRes.ok) return null;

  let embedUrl = "";
  try {
    const parsed: unknown = JSON.parse(ajaxRes.value.text);
    if (parsed && typeof parsed === "object" && "result" in parsed) {
      const r = (parsed as { result?: { url?: unknown } }).result;
      if (typeof r?.url === "string") embedUrl = r.url.trim();
    }
  } catch (cause) {
    debugLog(PROVIDER_ID, `Server ${srv.name} invalid JSON`, cause instanceof Error ? cause.message : String(cause));
    return null;
  }

  if (!embedUrl || !isHttpUrl(embedUrl) || !canHandleMegaPlay(embedUrl)) return null;
  return extractMegaPlay({
    embedUrl,
    referer: `${origin}/watch/${slug}`,
    providerName: PROVIDER_NAME,
    server: srv.name,
    audio: srv.audio,
    subMode: srv.subMode,
    budget,
  });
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
  const show = await resolveShow(identity, budget);
  if (!show) return [];

  const resolved = await resolveNumericIdAndSeason(show, identity.requestedSeason, budget);
  if (!resolved) return [];

  const episodes = await fetchEpisodes(resolved, budget);
  if (episodes.length === 0) return [];

  const ep =
    episodes.find((item) => item.number === identity.targetEpisode) ??
    (identity.absoluteEpisode !== null
      ? episodes.find((item) => item.number === identity.absoluteEpisode)
      : undefined) ??
    episodes.find((item) => item.number === identity.requestedEpisode);
  if (!ep) return [];

  const servers = await fetchServers(resolved.origin, resolved.slug, ep.serverToken, budget);
  if (servers.length === 0) return [];

  const settled = await runBounded(
    servers.slice(0, 6),
    (srv) => resolveServerCandidate(resolved.origin, resolved.slug, srv, budget),
    { concurrency: 4, budget, minRemainingMs: 1_000 }
  );

  const candidates: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value) {
      candidates.push(outcome.value);
    }
  }

  return buildStreams(candidates);
}
