/**
 * Anikoto provider for modern Nuvio QuickJS runtime.
 *
 * Optimizations:
 * - Lazy LRU caches for show ref, resolved season numericId, and episode list (15-30m TTL).
 * - Prioritizes top 4 servers (softsub HD -> hardsub HD -> dub HD) with max 4 concurrency.
 * - Uses fast-path MegaPlay extraction (skips embed HTML + JS key fetch on warm/direct hits).
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { createLruCache } from "../../core/cache";
import { runBounded } from "../../core/concurrency";
import {
  decodeHtmlEntities,
  extractAttr,
  extractElements,
  extractOpeningTags,
  stripHtmlTags,
} from "../../core/html-utils";
import { buildBrowserHeaders, debugLog, fetchText, isHttpUrl } from "../../core/http";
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
const ORIGINS = ["https://anikototv.bz", "https://anikoto.cz", "https://anikoto.to", "https://anikoto.bz"] as const;

interface SearchCardCandidate extends MatchCandidate { readonly numericId: string | null; }
interface ShowRef { readonly slug: string; readonly origin: string; readonly numericId: string | null; }
interface ResolvedShow { readonly id: string; readonly origin: string; readonly slug: string; }
interface EpEntry { readonly number: number; readonly serverToken: string; }
interface ServerLink { readonly linkId: string; readonly name: string; readonly audio: AudioMode; readonly subMode: SubMode; }

const showCache = createLruCache<ShowRef>(30, 30 * 60_000);
const resolvedCache = createLruCache<ResolvedShow>(30, 30 * 60_000);
const epListCache = createLruCache<EpEntry[]>(12, 15 * 60_000);

function parseFormatHint(raw: string): AnimeFormat {
  const up = raw.toUpperCase();
  for (const f of ["MOVIE", "OVA", "ONA", "SPECIAL", "TV"] as const) {
    if (up.includes(f)) return f;
  }
  return "UNKNOWN";
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    debugLog(PROVIDER_ID, "JSON parse", cause instanceof Error ? cause.message : String(cause));
    return null;
  }
}

function xhrHeaders(origin: string, refererPath?: string): Record<string, string> {
  const extra: Record<string, string> = {
    Accept: "application/json, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
  };
  if (refererPath) extra["Referer"] = `${origin}${refererPath}`;
  return buildBrowserHeaders(origin, extra);
}

function unwrapAjaxHtml(body: string): string {
  if (!body.trimStart().startsWith("{")) return body;
  const parsed = tryJson(body);
  if (parsed && typeof parsed === "object" && "result" in parsed) {
    const r = (parsed as { result?: unknown }).result;
    if (typeof r === "string") return r;
    if (r && typeof r === "object" && typeof (r as { html?: unknown }).html === "string") {
      return (r as { html: string }).html;
    }
  }
  return body;
}

async function fetchMirrors(
  path: string,
  origins: readonly string[],
  budget: Budget,
  opts: { xhr?: boolean; refererPath?: string; maxBytes?: number } = {}
): Promise<{ origin: string; body: string } | null> {
  for (const origin of origins) {
    if (!hasBudget(budget, 1_000)) break;
    const headers = opts.xhr
      ? xhrHeaders(origin, opts.refererPath)
      : buildBrowserHeaders(origin, {
          Accept: "text/html,*/*;q=0.8",
          ...(opts.refererPath ? { Referer: `${origin}${opts.refererPath}` } : {}),
        });
    const res = await fetchText(`${origin}${path}`, {
      headers,
      budget,
      minRemainingMs: 900,
      maxBytes: opts.maxBytes ?? 512_000,
    });
    if (res.ok) return { origin, body: res.value.text };
    const st = res.error.status;
    if (st !== undefined && st >= 400 && st < 500 && st !== 403 && st !== 429) break;
  }
  return null;
}

function hasClass(tag: string, tokens: readonly string[]): boolean {
  const parts = (extractAttr(tag, "class") ?? "").toLowerCase().split(/\s+/);
  return tokens.some((t) => parts.includes(t));
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ">";
}

function extractDivs(html: string, classTokens: readonly string[]): string[] {
  const low = html.toLowerCase();
  const out: string[] = [];
  let pos = 0;
  while (pos < low.length) {
    const start = low.indexOf("<div", pos);
    if (start < 0) break;
    if (!isTagBoundary(low[start + 4])) { pos = start + 4; continue; }
    const openEnd = low.indexOf(">", start + 4);
    if (openEnd < 0) break;
    if (!hasClass(html.slice(start, openEnd + 1), classTokens)) { pos = openEnd + 1; continue; }
    let depth = 1;
    let cur = openEnd + 1;
    while (cur < low.length && depth > 0) {
      const nO = low.indexOf("<div", cur);
      const nC = low.indexOf("</div", cur);
      if (nC < 0) break;
      if (nO >= 0 && nO < nC) {
        if (isTagBoundary(low[nO + 4])) depth += 1;
        cur = nO + 4;
      } else {
        depth -= 1;
        const cE = low.indexOf(">", nC + 5);
        if (cE < 0) break;
        if (depth === 0) { out.push(html.slice(start, cE + 1)); pos = cE + 1; break; }
        cur = cE + 1;
      }
    }
    if (depth > 0) pos = openEnd + 1;
  }
  return out;
}

function parseSearchCards(html: string): SearchCardCandidate[] {
  const out: SearchCardCandidate[] = [];
  const seen = new Set<string>();
  const divs = extractDivs(html, ["item", "flw-item", "aitem"]);
  const chunks = divs.length > 0
    ? divs
    : extractElements(html, "a")
        .filter((a) => hasClass(a.tag, ["item"]) || (extractAttr(a.tag, "href") ?? "").includes("/watch/"))
        .map((a) => `${a.tag}${a.innerHtml}</a>`);

  for (const chunk of chunks) {
    let slug: string | null = null;
    let title = "";
    let romaji: string | null = null;
    let numericId: string | null = null;
    for (const a of extractElements(chunk, "a")) {
      const href = extractAttr(a.tag, "href") ?? "";
      const sm = /\/watch\/([^/?#]+)/.exec(href);
      const inner = () => decodeHtmlEntities(stripHtmlTags(a.innerHtml)).trim();
      let matched = false;
      if (sm?.[1] && !slug) {
        slug = sm[1].trim();
        title = (extractAttr(a.tag, "title") ?? "").trim() || inner();
        matched = true;
      }
      if (hasClass(a.tag, ["name", "title", "d-title"])) {
        const t = inner();
        if (t) title = t;
        matched = true;
      }
      if (matched) {
        const jp = extractAttr(a.tag, "data-jp");
        if (jp) romaji = jp.trim();
      }
      if (!numericId) {
        const tip = extractAttr(a.tag, "data-tip")?.trim();
        if (tip && /^\d+$/.test(tip)) numericId = tip;
      }
    }
    if (!title) {
      const alt = /<img[^>]+alt=["']([^"']+)["']/i.exec(chunk)?.[1];
      if (alt) title = decodeHtmlEntities(alt).trim();
    }
    if (!slug || !title || seen.has(slug)) continue;
    seen.add(slug);
    if (!numericId) numericId = /data-tip=["'](\d+)["']/i.exec(chunk)?.[1] ?? null;
    const plain = decodeHtmlEntities(stripHtmlTags(chunk));
    const yr = /\b(19\d{2}|20\d{2})\b/.exec(plain)?.[1];
    const ep = /\b(?:ep|sub)\s*(\d+)\b/i.exec(plain)?.[1];
    out.push({
      id: slug, numericId, title,
      titles: { primary: title, romaji },
      format: parseFormatHint(plain),
      year: yr ? Number.parseInt(yr, 10) : null,
      episodeCount: ep ? Number.parseInt(ep, 10) : null,
    });
  }
  return out;
}

async function resolveShow(identity: AnimeIdentity, budget: Budget): Promise<ShowRef | null> {
  const key = identity.anilistId ? `al:${identity.anilistId}` : `t:${identity.tmdbId}:${identity.requestedSeason}`;
  const hit = showCache.get(key);
  if (hit) return hit;

  let best: (ShowRef & { score: number }) | null = null;
  for (const q of buildSearchQueries(identity, 2)) {
    if (!hasBudget(budget, 1_200)) break;
    const enc = encodeURIComponent(q);
    let res = await fetchMirrors(`/filter?keyword=${enc}&page=1`, ORIGINS, budget);
    let cards = res ? parseSearchCards(res.body) : [];
    if (!cards.length) {
      const ax = await fetchMirrors(`/ajax/anime/search?keyword=${enc}`, ORIGINS, budget, { xhr: true });
      if (ax) { res = ax; cards = parseSearchCards(unwrapAjaxHtml(ax.body)); }
    }
    if (!res || !cards.length) continue;
    const m = pickBestMatch(identity, cards, 380);
    if (m && (!best || m.matchScore > best.score)) {
      best = { slug: m.id, origin: res.origin, numericId: m.numericId, score: m.matchScore };
      if (m.matchScore >= 760) break;
    }
  }
  if (!best) return null;
  const ref: ShowRef = { slug: best.slug, origin: best.origin, numericId: best.numericId };
  showCache.set(key, ref);
  return ref;
}

function mirrorList(origin: string): string[] {
  return [origin, ...ORIGINS.filter((o) => o !== origin)];
}

async function resolveSeasonShow(show: ShowRef, season: number, budget: Budget): Promise<ResolvedShow | null> {
  const key = `${show.slug}:${season}`;
  const hit = resolvedCache.get(key);
  if (hit) return hit;

  let { origin, slug } = show;
  let id = show.numericId ?? "";
  if (!id) {
    const w = await fetchMirrors(`/watch/${encodeURIComponent(slug)}`, mirrorList(origin), budget);
    if (!w) return null;
    origin = w.origin;
    id = /data-id=["'](\d+)["']/i.exec(w.body)?.[1] ?? "";
  }
  if (!id) return null;

  if (season > 1) {
    const sr = await fetchMirrors(`/api/seasons/${encodeURIComponent(id)}`, [origin], budget, { xhr: true, refererPath: `/watch/${slug}` });
    if (sr) {
      for (const a of extractElements(unwrapAjaxHtml(sr.body), "a")) {
        const sm = /\/watch\/([^/?#]+)/.exec(extractAttr(a.tag, "href") ?? "");
        if (!sm?.[1] || sm[1] === slug) continue;
        if (extractTitleTraits(decodeHtmlEntities(stripHtmlTags(a.innerHtml))).season === season) {
          const alt = await fetchMirrors(`/watch/${encodeURIComponent(sm[1])}`, [origin], budget);
          const altId = alt ? /data-id=["'](\d+)["']/i.exec(alt.body)?.[1] : undefined;
          if (altId) { id = altId; slug = sm[1]; break; }
        }
      }
    }
  }
  const out: ResolvedShow = { id, origin, slug };
  resolvedCache.set(key, out);
  return out;
}

async function fetchEpisodes(resolved: ResolvedShow, budget: Budget): Promise<EpEntry[]> {
  const key = `${resolved.origin}:${resolved.id}`;
  const hit = epListCache.get(key);
  if (hit) return hit;

  const res = await fetchMirrors(`/ajax/episode/list/${encodeURIComponent(resolved.id)}`, mirrorList(resolved.origin), budget, {
    xhr: true,
    refererPath: `/watch/${resolved.slug}`,
    maxBytes: 1_200_000,
  });
  if (!res) return [];
  const out: EpEntry[] = [];
  for (const tag of extractOpeningTags(unwrapAjaxHtml(res.body), "a")) {
    const num = Number.parseFloat(extractAttr(tag, "data-num") ?? "");
    const tok = (extractAttr(tag, "data-ids") ?? extractAttr(tag, "data-id") ?? "").trim();
    if (Number.isFinite(num) && tok) out.push({ number: num, serverToken: tok });
  }
  if (out.length) epListCache.set(key, out);
  return out;
}

function serverRank(s: ServerLink): number {
  const tier = s.audio === "sub" && s.subMode === "soft" ? 0 : s.audio === "sub" ? 1 : s.audio === "dub" ? 2 : 3;
  return tier * 10 + (s.name.toLowerCase().includes("hd") ? 0 : 1);
}

async function fetchServers(origin: string, slug: string, token: string, budget: Budget): Promise<ServerLink[]> {
  const res = await fetchText(`${origin}/ajax/server/list?servers=${encodeURIComponent(token)}`, {
    headers: xhrHeaders(origin, `/watch/${slug}`),
    budget, minRemainingMs: 900, maxBytes: 128_000,
  });
  if (!res.ok) return [];
  const out: ServerLink[] = [];
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const grp of extractDivs(unwrapAjaxHtml(res.value.text), ["type"])) {
    const end = grp.indexOf(">");
    if (end < 0) continue;
    const rawType = (extractAttr(grp.slice(0, end + 1), "data-type") ?? "").toLowerCase();
    if (!rawType) continue;
    const audio: AudioMode = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
    const subMode: SubMode = rawType === "dub" || rawType === "raw" ? "none" : rawType === "softsub" || rawType === "ssub" ? "soft" : "hard";
    for (const li of extractElements(grp.slice(end + 1), "li")) {
      const linkId = (extractAttr(li.tag, "data-link-id") ?? "").trim();
      if (!linkId || seen.has(linkId)) continue;
      seen.add(linkId);
      const base = decodeHtmlEntities(stripHtmlTags(li.innerHtml)).trim() || "MegaPlay";
      const ck = `${audio}:${subMode}:${base.toLowerCase()}`;
      const n = (counts.get(ck) ?? 0) + 1;
      counts.set(ck, n);
      out.push({ linkId, name: n > 1 ? `${base} ${n}` : base, audio, subMode });
    }
  }
  return out.sort((a, b) => serverRank(a) - serverRank(b));
}

async function resolveServer(
  origin: string, slug: string, srv: ServerLink, identity: AnimeIdentity, budget: Budget
): Promise<StreamCandidate | null> {
  const ajax = await fetchText(`${origin}/ajax/server?get=${encodeURIComponent(srv.linkId)}`, {
    headers: xhrHeaders(origin, `/watch/${slug}`),
    budget, minRemainingMs: 900, maxBytes: 64_000,
  });
  if (!ajax.ok) return null;
  const parsed = tryJson(ajax.value.text);
  const url = (parsed as { result?: { url?: unknown } } | null)?.result?.url;
  const embedUrl = typeof url === "string" ? url.trim() : "";
  if (!embedUrl || !isHttpUrl(embedUrl) || !canHandleMegaPlay(embedUrl)) return null;
  return extractMegaPlay({
    embedUrl,
    referer: `${origin}/watch/${slug}`,
    providerName: PROVIDER_NAME,
    server: srv.name,
    audio: srv.audio,
    subMode: srv.subMode,
    budget,
    durationMinutes: identity.durationMinutes,
    isTvSeries: identity.isSeries && identity.format === "TV",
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
  const resolved = await resolveSeasonShow(show, identity.requestedSeason, budget);
  if (!resolved) return [];
  const episodes = await fetchEpisodes(resolved, budget);
  const ep =
    episodes.find((x) => x.number === identity.targetEpisode) ??
    (identity.absoluteEpisode !== null ? episodes.find((x) => x.number === identity.absoluteEpisode) : undefined) ??
    episodes.find((x) => x.number === identity.requestedEpisode);
  if (!ep) return [];
  const servers = await fetchServers(resolved.origin, resolved.slug, ep.serverToken, budget);
  if (servers.length === 0) return [];

  const settled = await runBounded(
    servers.slice(0, 4),
    (srv) => resolveServer(resolved.origin, resolved.slug, srv, identity, budget),
    { concurrency: 4, budget, minRemainingMs: 900 }
  );
  const candidates: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value) candidates.push(outcome.value);
  }
  return buildStreams(candidates);
}
