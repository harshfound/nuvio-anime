/**
 * Zero-API-key TMDB -> Anime identity resolver for modern Nuvio.
 * Uses ARM + batched AniList GraphQL (`SEQUEL` chain + spin-off/short exclusion +
 * TV->MOVIE->TV bridging + split-cour overflow) and safe `ani.zip` / Cinemeta scanners.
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

const ARM_API = "https://arm.haglund.dev/api/v2/themoviedb";
const AL_GQL = "https://graphql.anilist.co";
const CIN_BASE = "https://v3-cinemeta.strem.io/meta/series";
const ANIZIP_BASE = "https://api.ani.zip/mappings";
const MAX_OFFSET = 2_000_000;
const TTL = 30 * 60_000;
const EXCL_REL = new Set(["SPIN_OFF", "SIDE_STORY", "CHARACTER", "SUMMARY"]);
const QUERY =
  "query($ids:[Int]){Page(perPage:50){media(id_in:$ids,type:ANIME){id idMal format seasonYear episodes duration startDate{year month day}title{english romaji native}synonyms relations{edges{relationType node{id format duration}}}}}}";

const armCache = createLruCache<ArmEntry[]>(40, TTL);
const alCache = createLruCache<AniListMediaNode[]>(40, TTL);
const absCache = createLruCache<number>(40, TTL);

export interface ArmEntry {
  readonly imdb?: string | null;
  readonly anilist?: number | null;
  readonly myanimelist?: number | null;
  readonly kitsu?: number | null;
}

export interface AniListRelationEdge {
  readonly relationType?: string | null;
  readonly node?: {
    readonly id: number;
    readonly format?: string | null;
    readonly duration?: number | null;
  } | null;
}

export interface AniListMediaNode {
  readonly id: number;
  readonly idMal?: number | null;
  readonly format?: string | null;
  readonly seasonYear?: number | null;
  readonly episodes?: number | null;
  readonly duration?: number | null;
  readonly startDate?: { readonly year?: number | null; readonly month?: number | null; readonly day?: number | null } | null;
  readonly title?: { readonly english?: string | null; readonly romaji?: string | null; readonly native?: string | null } | null;
  readonly synonyms?: readonly string[] | null;
  readonly relations?: { readonly edges?: readonly AniListRelationEdge[] | null } | null;
}

export interface SeasonCourResolution {
  readonly entry: AniListMediaNode;
  readonly targetEpisode: number;
  readonly isSingleLongRunner: boolean;
}

function normFmt(raw: string | null | undefined): AnimeFormat {
  const u = (raw ?? "").trim().toUpperCase();
  return u === "MOVIE" || u === "TV_SHORT" || u === "OVA" || u === "ONA" || u === "SPECIAL" || u === "TV" ? u : "UNKNOWN";
}

function ts(n: AniListMediaNode): number {
  const d = n.startDate;
  if (d && typeof d.year === "number" && d.year > 1900) {
    const m = typeof d.month === "number" && d.month >= 1 && d.month <= 12 ? d.month - 1 : 0;
    const day = typeof d.day === "number" && d.day >= 1 && d.day <= 31 ? d.day : 1;
    return Date.UTC(d.year, m, day);
  }
  return typeof n.seasonYear === "number" && n.seasonYear > 1900 ? Date.UTC(n.seasonYear, 0, 1) : Number.MAX_SAFE_INTEGER;
}

const cmp = (a: AniListMediaNode, b: AniListMediaNode): number => ts(a) - ts(b) || a.id - b.id;
const isShort = (d: number | null | undefined): boolean => typeof d === "number" && d > 0 && d < 15;
const posInt = (raw: string | number | undefined): number => {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
};

function buildChain(nodes: readonly AniListMediaNode[]): AniListMediaNode[] {
  const byId = new Map<number, AniListMediaNode>();
  const excl = new Set<number>();
  for (const n of nodes) byId.set(n.id, n);
  for (const n of nodes) {
    if (normFmt(n.format) !== "TV" || isShort(n.duration)) continue;
    for (const e of n.relations?.edges ?? []) {
      if (EXCL_REL.has((e.relationType ?? "").toUpperCase()) && e.node && e.node.id > 0) excl.add(e.node.id);
    }
  }

  const elig = nodes.filter((n) => {
    const f = normFmt(n.format);
    return (f === "TV" || f === "ONA") && !isShort(n.duration) && !excl.has(n.id);
  });
  const tvs = elig.filter((n) => normFmt(n.format) === "TV");
  const pool = tvs.length > 0 ? tvs : elig;
  const pMap = new Map<number, AniListMediaNode>();
  for (const n of pool) pMap.set(n.id, n);

  const succs = (startId: number): AniListMediaNode[] => {
    const out: AniListMediaNode[] = [];
    const seen = new Set([startId]);
    const q = [startId];
    while (q.length > 0) {
      const cur = byId.get(q.shift() as number);
      if (!cur) continue;
      for (const e of cur.relations?.edges ?? []) {
        if ((e.relationType ?? "").toUpperCase() !== "SEQUEL" || !e.node) continue;
        const tid = e.node.id;
        if (seen.has(tid) || excl.has(tid)) continue;
        seen.add(tid);
        const tn = byId.get(tid);
        const tf = normFmt(tn?.format ?? e.node.format);
        if (tf === "TV_SHORT" || isShort(tn?.duration ?? e.node.duration)) continue;
        const hit = pMap.get(tid);
        if (hit) out.push(hit);
        else if (tn && (tf === "MOVIE" || tf === "ONA" || tf === "TV")) q.push(tid);
      }
    }
    return out.sort(cmp);
  };

  const sMap = new Map<number, AniListMediaNode[]>();
  const hasIn = new Set<number>();
  for (const n of pool) {
    const s = succs(n.id);
    sMap.set(n.id, s);
    for (const x of s) hasIn.add(x.id);
  }

  const sorted = [...pool].sort(cmp);
  const vis = new Set<number>();
  const chain: AniListMediaNode[] = [];
  const walk = (n: AniListMediaNode): void => {
    let cur: AniListMediaNode | undefined = n;
    while (cur && !vis.has(cur.id)) {
      vis.add(cur.id);
      chain.push(cur);
      cur = (sMap.get(cur.id) ?? []).find((x) => !vis.has(x.id));
    }
  };
  for (const r of sorted.filter((n) => !hasIn.has(n.id))) walk(r);
  for (const n of sorted) if (!vis.has(n.id)) walk(n);
  return chain;
}

function walkCour(chain: readonly AniListMediaNode[], idx: number, ep: number): SeasonCourResolution {
  let rem = ep;
  for (let i = idx; i < chain.length; i += 1) {
    const c = chain[i] as AniListMediaNode;
    const cnt = c.episodes;
    if (typeof cnt === "number" && cnt > 0) {
      if (rem <= cnt || i === chain.length - 1) return { entry: c, targetEpisode: rem, isSingleLongRunner: false };
      rem -= cnt;
    } else {
      return { entry: c, targetEpisode: rem, isSingleLongRunner: false };
    }
  }
  return { entry: chain[chain.length - 1] as AniListMediaNode, targetEpisode: Math.max(1, rem), isSingleLongRunner: false };
}

function traitIdx(chain: readonly AniListMediaNode[], season: number): number {
  let synIdx = -1;
  const hit = (s: string | null | undefined): boolean => {
    if (typeof s !== "string") return false;
    const t = extractTitleTraits(s);
    return t.season === season && (t.part === null || t.part === 1);
  };
  for (let i = 0; i < chain.length; i += 1) {
    const n = chain[i] as AniListMediaNode;
    if (hit(n.title?.english) || hit(n.title?.romaji)) return i;
    if (synIdx < 0 && (n.synonyms ?? []).some(hit)) synIdx = i;
  }
  return synIdx;
}

export function selectSeasonOrCourEntry(
  nodes: readonly AniListMediaNode[],
  isS: boolean,
  reqS: number,
  reqE: number
): SeasonCourResolution | null {
  if (!isS) {
    const mv = nodes.filter((n) => normFmt(n.format) === "MOVIE").sort(cmp);
    const e = mv.find((m) => (m.duration ?? 0) >= 45) ?? mv[0];
    return e ? { entry: e, targetEpisode: 1, isSingleLongRunner: false } : null;
  }
  const ch = buildChain(nodes);
  const first = ch[0];
  if (!first) return null;
  const s = Math.max(1, Math.floor(reqS));
  const e = Math.max(1, Math.floor(reqE));
  if (ch.length === 1) return { entry: first, targetEpisode: e, isSingleLongRunner: s > 1 };
  if (s === 1) return walkCour(ch, 0, e);
  const ti = traitIdx(ch, s);
  if (ti >= 0) return walkCour(ch, ti, e);
  if (s - 1 < ch.length) return walkCour(ch, s - 1, e);
  const last = ch[ch.length - 1];
  return last && (!last.episodes || last.episodes <= 0) ? { entry: last, targetEpisode: e, isSingleLongRunner: true } : null;
}

function objEnd(raw: string, open: number): number {
  let d = 0;
  let str: string | null = null;
  let esc = false;
  for (let i = open; i < raw.length; i += 1) {
    const ch = raw[i];
    if (str) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === str) str = null;
      continue;
    }
    if (ch === '"' || ch === "'") str = ch;
    else if (ch === "{") d += 1;
    else if (ch === "}" && --d === 0) return i;
  }
  return -1;
}

export function scanAniZipAbsoluteEpisode(raw: string, s: number, e: number): number | null {
  if (s <= 0 || e <= 0) return null;
  const k = raw.indexOf('"episodes"');
  const mo = k >= 0 ? raw.indexOf("{", k + 10) : -1;
  const mc = mo >= 0 ? objEnd(raw, mo) : -1;
  if (mc < 0) return null;
  let p = mo + 1;
  while (p < mc) {
    const o = raw.indexOf("{", p);
    if (o < 0 || o >= mc) break;
    const c = objEnd(raw, o);
    if (c < 0 || c > mc) break;
    const sl = raw.slice(o, c + 1);
    const sm = /"seasonNumber"\s*:\s*(\d+)/.exec(sl)?.[1];
    const em = /"episodeNumber"\s*:\s*(\d+)/.exec(sl)?.[1];
    if (sm && em && +sm === s && +em === e) {
      const am = /"absoluteEpisodeNumber"\s*:\s*(\d+)/.exec(sl)?.[1];
      if (am && +am > 0) return +am;
    }
    p = c + 1;
  }
  return null;
}

export function scanCinemetaSeasonOffset(raw: string, tgt: number): number | null {
  if (tgt <= 1) return 0;
  const k = raw.indexOf('"videos"');
  const ao = k >= 0 ? raw.indexOf("[", k + 8) : -1;
  if (ao < 0) return null;
  const mx = new Map<number, number>();
  let p = ao + 1;
  while (p < raw.length) {
    const o = raw.indexOf("{", p);
    const ae = raw.indexOf("]", p);
    if (o < 0 || (ae >= 0 && ae < o)) break;
    const c = objEnd(raw, o);
    if (c < 0) break;
    const ch = raw.slice(o, c + 1);
    const sm = /"season"\s*:\s*(\d+)/.exec(ch)?.[1];
    const em = /"episode"\s*:\s*(\d+)/.exec(ch)?.[1];
    if (sm && em && +sm > 0 && +sm < tgt && +em > (mx.get(+sm) ?? 0)) mx.set(+sm, +em);
    p = c + 1;
  }
  let sum = 0;
  for (const v of mx.values()) sum += v;
  return sum > 0 ? sum : null;
}

async function resolveAbsEp(alId: number, imdb: string | null, s: number, e: number, budget: Budget): Promise<number | null> {
  const key = `${alId}:${s}:${e}`;
  const hit = absCache.get(key);
  if (hit !== undefined) return hit;

  const az = await fetchText(`${ANIZIP_BASE}?anilist_id=${alId}`, { budget, minRemainingMs: 1_500, maxBytes: MAX_OFFSET });
  if (az.ok) {
    const ex = scanAniZipAbsoluteEpisode(az.value.text, s, e);
    if (ex !== null) { absCache.set(key, ex); return ex; }
  } else debugLog("id", az.error.code, az.error.message);

  if (!imdb) return null;
  const cn = await fetchText(`${CIN_BASE}/${encodeURIComponent(imdb)}.json`, { budget, minRemainingMs: 1_500, maxBytes: MAX_OFFSET });
  if (!cn.ok) { debugLog("id", cn.error.code, cn.error.message); return null; }
  const off = scanCinemetaSeasonOffset(cn.value.text, s);
  if (off !== null && off > 0) { const abs = off + e; absCache.set(key, abs); return abs; }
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
  idRaw: string | number,
  mtRaw: string,
  sRaw: string | number | undefined,
  eRaw: string | number | undefined
): Result<ParsedIdentityRequest> {
  const tmdbId = String(idRaw ?? "").trim();
  if (!/^\d+$/.test(tmdbId)) return err("NO_MATCH", `Bad TMDB:${tmdbId}`);
  const mt = String(mtRaw ?? "").trim().toLowerCase();
  if (mt !== "tv" && mt !== "series" && mt !== "movie") return err("NO_MATCH", `Bad type:${mtRaw}`);
  const mediaType = normalizeMediaType(mt);
  const isSeries = mediaType === "tv";
  return ok({ tmdbId, mediaType, isSeries, requestedSeason: isSeries ? posInt(sRaw) : 1, requestedEpisode: isSeries ? posInt(eRaw) : 1 });
}

export async function fetchArmEntries(tmdbId: string, b: Budget): Promise<Result<ArmEntry[]>> {
  const hit = armCache.get(tmdbId);
  if (hit) return ok(hit);
  const r = await fetchJson<ArmEntry[]>(`${ARM_API}?id=${tmdbId}&include=imdb,anilist,myanimelist,kitsu`, { budget: b, minRemainingMs: 1_000, maxBytes: 128_000 });
  if (!r.ok) return r;
  if (!Array.isArray(r.value) || !r.value.length) return err("NO_MATCH", `No ARM:${tmdbId}`);
  armCache.set(tmdbId, r.value);
  return ok(r.value);
}

export async function resolveIdentityFromArm(
  req: ParsedIdentityRequest,
  arm: readonly ArmEntry[],
  b: Budget
): Promise<Result<AnimeIdentity>> {
  const byAl = new Map<number, ArmEntry>();
  let fb: string | null = null;
  for (const row of arm) {
    if (!row) continue;
    if (typeof row.imdb === "string" && row.imdb && !fb) fb = row.imdb;
    if (typeof row.anilist === "number" && row.anilist > 0 && !byAl.has(row.anilist)) byAl.set(row.anilist, row);
  }
  const ids = Array.from(byAl.keys()).slice(0, 50);
  if (!ids.length) return err("NO_MATCH", `No AL:${req.tmdbId}`);

  const ik = ids.join(",");
  let list = alCache.get(ik);
  if (!list) {
    const gr = await fetchJson<{ data?: { Page?: { media?: AniListMediaNode[] } } }>(AL_GQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: QUERY, variables: { ids } }),
      budget: b, minRemainingMs: 1_000, maxBytes: 256_000,
    });
    if (!gr.ok) return gr;
    const m = gr.value.data?.Page?.media;
    if (!Array.isArray(m) || !m.length) return err("NO_MATCH", `No AL media:${req.tmdbId}`);
    alCache.set(ik, (list = m));
  }

  const sel = selectSeasonOrCourEntry(list, req.isSeries, req.requestedSeason, req.requestedEpisode);
  if (!sel) return err("NO_MATCH", `No match:${req.tmdbId} S${req.requestedSeason}E${req.requestedEpisode}`);

  const n = sel.entry;
  const row = byAl.get(n.id);
  const imdbId = (typeof row?.imdb === "string" && row.imdb ? row.imdb : null) ?? fb;
  const epC = typeof n.episodes === "number" && n.episodes > 0 ? n.episodes : null;
  let te = sel.targetEpisode;
  let ae: number | null = null;

  if (sel.isSingleLongRunner && req.requestedSeason > 1) {
    const abs = await resolveAbsEp(n.id, imdbId, req.requestedSeason, req.requestedEpisode, b);
    if (abs !== null && abs > 0) {
      if (epC !== null && abs > epC) return err("NO_MATCH", `Ep ${abs}>${epC}`);
      te = ae = abs;
    }
  } else if (req.isSeries && req.requestedSeason === 1) ae = req.requestedEpisode;

  const en = n.title?.english?.trim() || null;
  const ro = n.title?.romaji?.trim() || null;
  const na = n.title?.native?.trim() || null;
  return ok({
    tmdbId: req.tmdbId,
    mediaType: req.mediaType,
    isSeries: req.isSeries,
    requestedSeason: req.requestedSeason,
    requestedEpisode: req.requestedEpisode,
    anilistId: n.id,
    malId: n.idMal ?? row?.myanimelist ?? null,
    kitsuId: row?.kitsu ?? null,
    imdbId,
    targetEpisode: te,
    absoluteEpisode: ae,
    titles: {
      primary: en ?? ro ?? na ?? `TMDB ${req.tmdbId}`,
      english: en,
      romaji: ro,
      native: na,
      synonyms: Array.isArray(n.synonyms) ? n.synonyms.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [],
    },
    format: normFmt(n.format),
    year: typeof n.seasonYear === "number" ? n.seasonYear : null,
    episodeCount: epC,
    durationMinutes: typeof n.duration === "number" && Number.isFinite(n.duration) && n.duration > 0 ? n.duration : null,
  });
}

export async function resolveAnimeIdentity(
  idRaw: string | number,
  mtRaw: string,
  sRaw: string | number | undefined,
  eRaw: string | number | undefined,
  b: Budget
): Promise<Result<AnimeIdentity>> {
  const req = parseIdentityRequest(idRaw, mtRaw, sRaw, eRaw);
  if (!req.ok) return req;
  const arm = await fetchArmEntries(req.value.tmdbId, b);
  return arm.ok ? resolveIdentityFromArm(req.value, arm.value, b) : arm;
}
