/**
 * Deterministic anime title normalization, trait extraction, query builder,
 * and year/format/season scoring (zero external dependencies).
 */

import { decodeHtmlEntities } from "./html-utils";
import type { AnimeFormat, AnimeIdentity, AnimeTitles } from "./types";

export interface MatchCandidate {
  readonly id: string;
  readonly title: string;
  readonly titles?: Partial<AnimeTitles>;
  readonly format?: AnimeFormat;
  readonly year?: number | null;
  readonly episodeCount?: number | null;
  readonly anilistId?: number | null;
  readonly malId?: number | null;
}

export interface TitleTraits {
  readonly season: number | null;
  readonly part: number | null;
  readonly isSpecial: boolean;
}

const ORD_RE = /\b(\d+)(?:st|nd|rd|th)\s+season\b/i;
const SEA_RE = /\bseason\s*(\d+)\b/i;
const SHS_RE = /\bs(\d{1,2})\b/i;
const PRT_RE = /\b(?:part|cour)\s*(\d+)\b/i;
const SPC_RE = /\b(ova|oad|special|recap|movie|film|theatrical|picture drama)\b/i;

export const normalizeTitle = (raw: string): string =>
  decodeHtmlEntities(raw).toLowerCase().replace(/['’`]/g, "").replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();

export function extractTitleTraits(raw: string): TitleTraits {
  const c = decodeHtmlEntities(raw);
  const sm = (ORD_RE.exec(c) ?? SEA_RE.exec(c) ?? SHS_RE.exec(c))?.[1];
  const pm = PRT_RE.exec(c)?.[1];
  const s = sm ? Number.parseInt(sm, 10) : 0;
  const p = pm ? Number.parseInt(pm, 10) : 0;
  return { season: s > 0 ? s : null, part: p > 0 ? p : null, isSpecial: SPC_RE.test(c) };
}

export const stripSeasonSuffix = (raw: string): string =>
  decodeHtmlEntities(raw)
    .replace(/\s*[:\-–]\s*(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|cour\s*\d+).*$/i, "")
    .replace(/\s+(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|cour\s*\d+|s\d{1,2})$/i, "")
    .trim();

function jaccard(a: string, b: string): number {
  const sa = new Set(a.split(" ").filter(Boolean));
  const sb = new Set(b.split(" ").filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let hit = 0;
  for (const t of sa) if (sb.has(t)) hit += 1;
  return hit / (sa.size + sb.size - hit);
}

function titlesOf(ts: Partial<AnimeTitles> | undefined, fb: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (v: string | null | undefined): void => {
    const t = v ? decodeHtmlEntities(v).trim() : "";
    const k = t.toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  };
  add(ts?.english); add(ts?.romaji); add(ts?.primary); add(fb);
  for (const s of ts?.synonyms ?? []) add(s);
  return out;
}

export function buildSearchQueries(id: AnimeIdentity, max = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string | null | undefined): void => {
    if (!raw || out.length >= max) return;
    const c = decodeHtmlEntities(raw).trim();
    const k = c.length >= 2 ? normalizeTitle(c) : "";
    if (k && !seen.has(k)) { seen.add(k); out.push(c); }
  };
  add(id.titles.english);
  add(id.titles.romaji);
  add(id.titles.primary);
  add(stripSeasonSuffix(id.titles.english ?? id.titles.primary));
  add(stripSeasonSuffix(id.titles.romaji ?? ""));
  for (const s of id.titles.synonyms) { add(s); if (out.length >= max) break; }
  return out;
}

export function scoreAnimeMatch(id: AnimeIdentity, c: MatchCandidate): number {
  if (id.anilistId && c.anilistId && id.anilistId === c.anilistId) return 1000;
  if (id.malId && c.malId && id.malId === c.malId) return 980;
  const tg = titlesOf(id.titles, id.titles.primary).map(normalizeTitle).filter(Boolean);
  const cs = titlesOf(c.titles, c.title).map(normalizeTitle).filter(Boolean);
  let ts = 0;
  for (const a of tg) {
    for (const b of cs) {
      if (a === b) ts = Math.max(ts, 600);
      else if (a.length >= 4 && b.length >= 4 && (b.includes(a) || a.includes(b))) {
        ts = Math.max(ts, Math.round(360 + (Math.min(a.length, b.length) / Math.max(a.length, b.length)) * 180));
      } else {
        const j = jaccard(a, b);
        if (j > 0) ts = Math.max(ts, Math.round(j * 480));
      }
    }
  }
  if (!ts) return 0;
  let sc = ts;
  if (c.format && c.format !== "UNKNOWN" && id.format !== "UNKNOWN") sc += (id.format === "MOVIE") === (c.format === "MOVIE") ? 80 : -220;
  if (id.year && c.year) {
    const d = Math.abs(id.year - c.year);
    sc += d === 0 ? 120 : d === 1 ? 40 : -Math.min(200, d * 45);
  }
  const tt = extractTitleTraits(id.titles.primary);
  const ct = extractTitleTraits(c.title);
  const ws = tt.season ?? (id.requestedSeason > 1 ? id.requestedSeason : null);
  if (ws !== null && ws > 1) sc += ct.season === ws ? 140 : ct.season !== null ? -180 : 0;
  else if (ct.season !== null && ct.season > 1 && (!id.year || !c.year || id.year !== c.year)) sc -= 140;
  if (tt.part !== null && ct.part !== null) sc += tt.part === ct.part ? 80 : -120;
  return Math.max(0, Math.min(1000, sc));
}

export function pickBestMatch<T extends MatchCandidate>(
  id: AnimeIdentity,
  cands: readonly T[],
  min = 400
): (T & { readonly matchScore: number }) | null {
  let best: (T & { readonly matchScore: number }) | null = null;
  for (const c of cands) {
    const matchScore = scoreAnimeMatch(id, c);
    if (matchScore >= min && (!best || matchScore > best.matchScore)) best = { ...c, matchScore };
  }
  return best;
}
