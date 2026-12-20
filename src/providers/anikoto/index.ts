/**
 * Anikoto provider for modern Nuvio QuickJS runtime.
 * Wires user settings before network calls, skips redundant `/api/seasons/:id` fetches,
 * balances SUB/DUB server selection (eliminating DUB starvation), and stays well below 56 KB.
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { createLruCache } from "../../core/cache";
import { runBounded } from "../../core/concurrency";
import { decodeHtmlEntities, extractAttr, extractElements, extractOpeningTags, stripHtmlTags } from "../../core/html-utils";
import { buildBrowserHeaders, debugLog, fetchText, isHttpUrl } from "../../core/http";
import { resolveAnimeIdentity } from "../../core/identity";
import { parseUserSettings, type PluginSettings } from "../../core/settings";
import { buildStreams } from "../../core/stream-builder";
import { buildSearchQueries, extractTitleTraits, pickBestMatch, type MatchCandidate } from "../../core/title-matcher";
import type { AnimeFormat, AnimeIdentity, AudioMode, Budget, NuvioStream, StreamCandidate, SubMode, UserConfig } from "../../core/types";
import { canHandleMegaPlay, extractMegaPlay } from "../../extractors/megaplay";

const ID = "anikoto";
const NAME = "Anikoto";
const ORIGINS = ["https://anikototv.bz", "https://anikoto.cz", "https://anikoto.to", "https://anikoto.bz"] as const;

interface Card extends MatchCandidate { readonly numId: string | null; }
interface ShowRef { readonly slug: string; readonly title: string; readonly origin: string; readonly numId: string | null; }
interface ResShow { readonly id: string; readonly origin: string; readonly slug: string; }
interface Ep { readonly num: number; readonly tok: string; }
interface Srv { readonly id: string; readonly name: string; readonly audio: AudioMode; readonly sub: SubMode; }

const showCache = createLruCache<ShowRef>(30, 30 * 60_000);
const resCache = createLruCache<ResShow>(30, 30 * 60_000);
const epCache = createLruCache<Ep[]>(12, 15 * 60_000);

const originsFor = (custom: string): string[] => custom ? [custom, ...ORIGINS.filter((o) => o !== custom)] : [...ORIGINS];
const mirrorFor = (orig: string, all: readonly string[]): string[] => [orig, ...all.filter((o) => o !== orig)];

function fmtOf(raw: string): AnimeFormat {
  const u = raw.toUpperCase();
  for (const f of ["MOVIE", "OVA", "ONA", "SPECIAL", "TV"] as const) if (u.includes(f)) return f;
  return "UNKNOWN";
}

function tryJson(t: string): unknown {
  try { return JSON.parse(t); } catch (e) { debugLog(ID, "json", e instanceof Error ? e.message : String(e)); return null; }
}

function xhrHdr(o: string, ref?: string): Record<string, string> {
  return buildBrowserHeaders(o, { Accept: "application/json, */*; q=0.01", "X-Requested-With": "XMLHttpRequest", ...(ref ? { Referer: `${o}${ref}` } : {}) });
}

function unwrap(body: string): string {
  if (!body.trimStart().startsWith("{")) return body;
  const r = (tryJson(body) as { result?: unknown } | null)?.result;
  if (typeof r === "string") return r;
  return r && typeof r === "object" && typeof (r as { html?: unknown }).html === "string" ? (r as { html: string }).html : body;
}

async function fetchMir(
  path: string,
  origs: readonly string[],
  b: Budget,
  o: { xhr?: boolean; ref?: string; max?: number } = {}
): Promise<{ origin: string; body: string } | null> {
  for (const orig of origs) {
    if (!hasBudget(b, 900)) break;
    const h = o.xhr
      ? xhrHdr(orig, o.ref)
      : buildBrowserHeaders(orig, { Accept: "text/html,*/*;q=0.8", ...(o.ref ? { Referer: `${orig}${o.ref}` } : {}) });
    const r = await fetchText(`${orig}${path}`, { headers: h, budget: b, minRemainingMs: 800, maxBytes: o.max ?? 512_000 });
    if (r.ok) return { origin: orig, body: r.value.text };
    const st = r.error.status;
    if (st !== undefined && st >= 400 && st < 500 && st !== 403 && st !== 429) break;
  }
  return null;
}

const hasCls = (tag: string, toks: readonly string[]): boolean => {
  const p = (extractAttr(tag, "class") ?? "").toLowerCase().split(/\s+/);
  return toks.some((t) => p.includes(t));
};
const isBnd = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r" || c === ">";

function extractDivs(html: string, cls: readonly string[]): string[] {
  const low = html.toLowerCase();
  const out: string[] = [];
  for (let p = 0; p < low.length;) {
    const s = low.indexOf("<div", p);
    if (s < 0) break;
    if (!isBnd(low[s + 4])) { p = s + 4; continue; }
    const oe = low.indexOf(">", s + 4);
    if (oe < 0) break;
    if (!hasCls(html.slice(s, oe + 1), cls)) { p = oe + 1; continue; }
    let d = 1;
    let c = oe + 1;
    while (c < low.length && d > 0) {
      const no = low.indexOf("<div", c);
      const nc = low.indexOf("</div", c);
      if (nc < 0) break;
      if (no >= 0 && no < nc) { if (isBnd(low[no + 4])) d += 1; c = no + 4; }
      else {
        d -= 1;
        const ce = low.indexOf(">", nc + 5);
        if (ce < 0) break;
        if (d === 0) { out.push(html.slice(s, ce + 1)); p = ce + 1; break; }
        c = ce + 1;
      }
    }
    if (d > 0) p = oe + 1;
  }
  return out;
}

function parseCards(html: string): Card[] {
  const out: Card[] = [];
  const seen = new Set<string>();
  const divs = extractDivs(html, ["item", "flw-item", "aitem"]);
  const chs = divs.length ? divs : extractElements(html, "a").filter((a) => hasCls(a.tag, ["item"]) || (extractAttr(a.tag, "href") ?? "").includes("/watch/")).map((a) => `${a.tag}${a.innerHtml}</a>`);
  for (const ch of chs) {
    let slug: string | null = null;
    let title = "";
    let romaji: string | null = null;
    let numId: string | null = null;
    for (const a of extractElements(ch, "a")) {
      const sm = /\/watch\/([^/?#]+)/.exec(extractAttr(a.tag, "href") ?? "");
      const inn = () => decodeHtmlEntities(stripHtmlTags(a.innerHtml)).trim();
      let hit = false;
      if (sm?.[1] && !slug) { slug = sm[1].trim(); title = (extractAttr(a.tag, "title") ?? "").trim() || inn(); hit = true; }
      if (hasCls(a.tag, ["name", "title", "d-title"])) { const t = inn(); if (t) title = t; hit = true; }
      if (hit) { const jp = extractAttr(a.tag, "data-jp"); if (jp) romaji = jp.trim(); }
      if (!numId) { const tip = extractAttr(a.tag, "data-tip")?.trim(); if (tip && /^\d+$/.test(tip)) numId = tip; }
    }
    if (!title) { const alt = /<img[^>]+alt=["']([^"']+)["']/i.exec(ch)?.[1]; if (alt) title = decodeHtmlEntities(alt).trim(); }
    if (!slug || !title || seen.has(slug)) continue;
    seen.add(slug);
    if (!numId) numId = /data-tip=["'](\d+)["']/i.exec(ch)?.[1] ?? null;
    const pl = decodeHtmlEntities(stripHtmlTags(ch));
    const yr = /\b(19\d{2}|20\d{2})\b/.exec(pl)?.[1];
    const ep = /\b(?:ep|sub)\s*(\d+)\b/i.exec(pl)?.[1];
    out.push({ id: slug, numId, title, titles: { primary: title, romaji }, format: fmtOf(pl), year: yr ? +yr : null, episodeCount: ep ? +ep : null });
  }
  return out;
}

async function resolveShow(id: AnimeIdentity, origs: readonly string[], b: Budget): Promise<ShowRef | null> {
  const k = `${origs[0] ?? ""}:${id.anilistId ? `al:${id.anilistId}` : `t:${id.tmdbId}:${id.requestedSeason}`}`;
  const hit = showCache.get(k);
  if (hit) return hit;
  let best: (ShowRef & { score: number }) | null = null;
  for (const q of buildSearchQueries(id, 2)) {
    if (!hasBudget(b, 1_100)) break;
    const enc = encodeURIComponent(q);
    let r = await fetchMir(`/filter?keyword=${enc}&page=1`, origs, b);
    let cs = r ? parseCards(r.body) : [];
    if (!cs.length) {
      const ax = await fetchMir(`/ajax/anime/search?keyword=${enc}`, origs, b, { xhr: true });
      if (ax) { r = ax; cs = parseCards(unwrap(ax.body)); }
    }
    if (!r || !cs.length) continue;
    const m = pickBestMatch(id, cs, 380);
    if (m && (!best || m.matchScore > best.score)) {
      best = { slug: m.id, title: m.title, origin: r.origin, numId: m.numId, score: m.matchScore };
      if (m.matchScore >= 760) break;
    }
  }
  if (!best) return null;
  const ref: ShowRef = { slug: best.slug, title: best.title, origin: best.origin, numId: best.numId };
  showCache.set(k, ref);
  return ref;
}

async function resolveSeason(show: ShowRef, season: number, origs: readonly string[], b: Budget): Promise<ResShow | null> {
  const k = `${show.origin}:${show.slug}:${season}`;
  const hit = resCache.get(k);
  if (hit) return hit;
  let { origin, slug } = show;
  let id = show.numId ?? "";
  if (!id) {
    const w = await fetchMir(`/watch/${encodeURIComponent(slug)}`, mirrorFor(origin, origs), b);
    if (!w) return null;
    origin = w.origin;
    id = /data-id=["'](\d+)["']/i.exec(w.body)?.[1] ?? "";
  }
  if (!id) return null;

  const already = extractTitleTraits(show.title).season === season || extractTitleTraits(slug.replace(/-/g, " ")).season === season;
  if (season > 1 && !already) {
    const sr = await fetchMir(`/api/seasons/${encodeURIComponent(id)}`, [origin], b, { xhr: true, ref: `/watch/${slug}` });
    if (sr) {
      for (const a of extractElements(unwrap(sr.body), "a")) {
        const sm = /\/watch\/([^/?#]+)/.exec(extractAttr(a.tag, "href") ?? "");
        if (!sm?.[1] || sm[1] === slug) continue;
        if (extractTitleTraits(decodeHtmlEntities(stripHtmlTags(a.innerHtml))).season === season) {
          const alt = await fetchMir(`/watch/${encodeURIComponent(sm[1])}`, [origin], b);
          const ai = alt ? /data-id=["'](\d+)["']/i.exec(alt.body)?.[1] : undefined;
          if (ai) { id = ai; slug = sm[1]; break; }
        }
      }
    }
  }
  const out: ResShow = { id, origin, slug };
  resCache.set(k, out);
  return out;
}

async function fetchEps(rs: ResShow, origs: readonly string[], b: Budget): Promise<Ep[]> {
  const k = `${rs.origin}:${rs.id}`;
  const hit = epCache.get(k);
  if (hit) return hit;
  const r = await fetchMir(`/ajax/episode/list/${encodeURIComponent(rs.id)}`, mirrorFor(rs.origin, origs), b, { xhr: true, ref: `/watch/${rs.slug}`, max: 1_200_000 });
  if (!r) return [];
  const out: Ep[] = [];
  for (const tag of extractOpeningTags(unwrap(r.body), "a")) {
    const num = Number.parseFloat(extractAttr(tag, "data-num") ?? "");
    const tok = (extractAttr(tag, "data-ids") ?? extractAttr(tag, "data-id") ?? "").trim();
    if (Number.isFinite(num) && tok) out.push({ num, tok });
  }
  if (out.length) epCache.set(k, out);
  return out;
}

const sRank = (s: Srv): number => (s.audio === "sub" && s.sub === "soft" ? 0 : s.audio === "sub" ? 1 : s.audio === "dub" ? 2 : 3) * 10 + (s.name.toLowerCase().includes("hd") ? 0 : 1);

function pickServers(list: readonly Srv[], cfg: PluginSettings): Srv[] {
  const filt = list.filter((s) =>
    !(cfg.audioFilter === "sub" && s.audio === "dub") &&
    !(cfg.audioFilter === "dub" && s.audio !== "dub") &&
    !(cfg.hideHardsub && s.audio === "sub" && s.sub === "hard")
  );
  if (filt.length <= 4) return filt;
  const soft = filt.filter((s) => s.audio === "sub" && s.sub === "soft");
  const hard = filt.filter((s) => s.audio === "sub" && s.sub !== "soft");
  const dub = filt.filter((s) => s.audio === "dub");
  const other = filt.filter((s) => s.audio === "raw");
  const picked: Srv[] = [];
  const add = (x: Srv | undefined): void => { if (x && picked.length < 5 && !picked.includes(x)) picked.push(x); };
  if (cfg.preferDub) {
    add(dub[0]); add(dub[1]); add(soft[0]); add(hard[0]); add(soft[1]);
  } else {
    add(soft[0]); add(hard[0]); add(dub[0]); add(dub[1]); add(soft[1]);
  }
  for (const x of [...soft, ...hard, ...dub, ...other]) add(x);
  return picked;
}

async function fetchSrvs(orig: string, slug: string, tok: string, b: Budget): Promise<Srv[]> {
  const r = await fetchText(`${orig}/ajax/server/list?servers=${encodeURIComponent(tok)}`, {
    headers: xhrHdr(orig, `/watch/${slug}`), budget: b, minRemainingMs: 800, maxBytes: 128_000,
  });
  if (!r.ok) return [];
  const out: Srv[] = [];
  const seen = new Set<string>();
  const cnt = new Map<string, number>();
  for (const g of extractDivs(unwrap(r.value.text), ["type"])) {
    const e = g.indexOf(">");
    if (e < 0) continue;
    const rt = (extractAttr(g.slice(0, e + 1), "data-type") ?? "").toLowerCase();
    if (!rt) continue;
    const audio: AudioMode = rt === "dub" ? "dub" : rt === "raw" ? "raw" : "sub";
    const sub: SubMode = rt === "dub" || rt === "raw" ? "none" : rt === "softsub" || rt === "ssub" ? "soft" : "hard";
    for (const li of extractElements(g.slice(e + 1), "li")) {
      const id = (extractAttr(li.tag, "data-link-id") ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const base = decodeHtmlEntities(stripHtmlTags(li.innerHtml)).trim() || "MegaPlay";
      const ck = `${audio}:${sub}:${base.toLowerCase()}`;
      const n = (cnt.get(ck) ?? 0) + 1;
      cnt.set(ck, n);
      out.push({ id, name: n > 1 ? `${base} ${n}` : base, audio, sub });
    }
  }
  return out.sort((a, b2) => sRank(a) - sRank(b2));
}

async function resolveSrv(orig: string, slug: string, s: Srv, id: AnimeIdentity, cfg: PluginSettings, b: Budget): Promise<StreamCandidate | null> {
  const ax = await fetchText(`${orig}/ajax/server?get=${encodeURIComponent(s.id)}`, {
    headers: xhrHdr(orig, `/watch/${slug}`), budget: b, minRemainingMs: 800, maxBytes: 64_000,
  });
  if (!ax.ok) return null;
  const u = (tryJson(ax.value.text) as { result?: { url?: unknown } } | null)?.result?.url;
  const eu = typeof u === "string" ? u.trim() : "";
  if (!eu || !isHttpUrl(eu) || !canHandleMegaPlay(eu)) return null;
  return extractMegaPlay({
    embedUrl: eu,
    referer: `${orig}/watch/${slug}`,
    providerName: NAME,
    server: s.name,
    audio: s.audio,
    subMode: s.sub,
    budget: b,
    preferredSubLang: cfg.preferredSubLang,
    durationMinutes: id.durationMinutes,
    isTvSeries: id.isSeries && id.format === "TV",
  });
}

export async function getStreams(
  tmdbId: string | number,
  mediaType: string,
  season?: string | number,
  episode?: string | number,
  userConfig: UserConfig = {}
): Promise<NuvioStream[]> {
  const cfg = parseUserSettings(userConfig);
  const b = createBudget(DEFAULT_SOFT_BUDGET_MS);
  const idRes = await resolveAnimeIdentity(tmdbId, mediaType, season, episode, b);
  if (!idRes.ok) { debugLog(ID, idRes.error.code, idRes.error.message); return []; }
  const id = idRes.value;
  const origs = originsFor(cfg.customOrigin);
  const show = await resolveShow(id, origs, b);
  if (!show) return [];
  const rs = await resolveSeason(show, id.requestedSeason, origs, b);
  if (!rs) return [];
  const eps = await fetchEps(rs, origs, b);
  const ep = eps.find((x) => x.num === id.targetEpisode) ?? (id.absoluteEpisode !== null ? eps.find((x) => x.num === id.absoluteEpisode) : undefined) ?? eps.find((x) => x.num === id.requestedEpisode);
  if (!ep) return [];
  const srvs = pickServers(await fetchSrvs(rs.origin, rs.slug, ep.tok, b), cfg);
  if (!srvs.length) return [];
  const settled = await runBounded(srvs, (s) => resolveSrv(rs.origin, rs.slug, s, id, cfg, b), { concurrency: 4, budget: b, minRemainingMs: 800 });
  const cands: StreamCandidate[] = [];
  for (const o of settled) if (o.status === "fulfilled" && o.value) cands.push(o.value);
  return buildStreams(cands, cfg);
}
