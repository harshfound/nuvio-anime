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

const ORDINAL_RE = /\b(\d+)(?:st|nd|rd|th)\s+season\b/i;
const SEASON_RE = /\bseason\s*(\d+)\b/i;
const SHORT_S_RE = /\bs(\d{1,2})\b/i;
const PART_RE = /\b(?:part|cour)\s*(\d+)\b/i;
const SPECIAL_WORDS_RE = /\b(ova|oad|special|recap|movie|film|theatrical|picture drama)\b/i;

export function normalizeTitle(raw: string): string {
  return decodeHtmlEntities(raw)
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTitleTraits(raw: string): TitleTraits {
  const clean = decodeHtmlEntities(raw);
  const seasonMatch =
    ORDINAL_RE.exec(clean) ??
    SEASON_RE.exec(clean) ??
    SHORT_S_RE.exec(clean);
  const partMatch = PART_RE.exec(clean);

  const season = seasonMatch?.[1] ? Number.parseInt(seasonMatch[1], 10) : null;
  const part = partMatch?.[1] ? Number.parseInt(partMatch[1], 10) : null;

  return {
    season: season !== null && Number.isFinite(season) && season > 0 ? season : null,
    part: part !== null && Number.isFinite(part) && part > 0 ? part : null,
    isSpecial: SPECIAL_WORDS_RE.test(clean),
  };
}

export function stripSeasonSuffix(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/\s*[:\-–]\s*(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|cour\s*\d+).*$/i, "")
    .replace(/\s+(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|cour\s*\d+|s\d{1,2})$/i, "")
    .trim();
}

function tokenize(norm: string): string[] {
  return norm.split(" ").filter((t) => t.length > 0);
}

function tokenJaccard(a: string, b: string): number {
  const setA = new Set(tokenize(a));
  const setB = new Set(tokenize(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const token of setA) {
    if (setB.has(token)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function collectTitles(titles: Partial<AnimeTitles> | undefined, fallback: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string | null | undefined): void => {
    if (!val) return;
    const trimmed = decodeHtmlEntities(val).trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  push(titles?.english);
  push(titles?.romaji);
  push(titles?.primary);
  push(fallback);
  if (titles?.synonyms) {
    for (const syn of titles.synonyms) push(syn);
  }
  return out;
}

export function buildSearchQueries(identity: AnimeIdentity, maxQueries = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined): void => {
    if (!raw || out.length >= maxQueries) return;
    const cleaned = decodeHtmlEntities(raw).trim();
    if (cleaned.length < 2) return;
    const key = normalizeTitle(cleaned);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  push(identity.titles.english);
  push(identity.titles.romaji);
  push(identity.titles.primary);
  push(stripSeasonSuffix(identity.titles.english ?? identity.titles.primary));
  push(stripSeasonSuffix(identity.titles.romaji ?? ""));
  for (const syn of identity.titles.synonyms) {
    push(syn);
    if (out.length >= maxQueries) break;
  }
  return out;
}

export function scoreAnimeMatch(identity: AnimeIdentity, candidate: MatchCandidate): number {
  if (identity.anilistId && candidate.anilistId && identity.anilistId === candidate.anilistId) {
    return 1000;
  }
  if (identity.malId && candidate.malId && identity.malId === candidate.malId) {
    return 980;
  }

  const targetTitles = collectTitles(identity.titles, identity.titles.primary);
  const candTitles = collectTitles(candidate.titles, candidate.title);

  let titleScore = 0;
  for (const t of targetTitles) {
    const nt = normalizeTitle(t);
    if (!nt) continue;
    for (const c of candTitles) {
      const nc = normalizeTitle(c);
      if (!nc) continue;
      if (nt === nc) {
        titleScore = Math.max(titleScore, 600);
      } else if (nt.length >= 4 && nc.length >= 4 && (nc.includes(nt) || nt.includes(nc))) {
        const ratio = Math.min(nt.length, nc.length) / Math.max(nt.length, nc.length);
        titleScore = Math.max(titleScore, Math.round(360 + ratio * 180));
      } else {
        const jac = tokenJaccard(nt, nc);
        if (jac > 0) titleScore = Math.max(titleScore, Math.round(jac * 480));
      }
    }
  }

  if (titleScore === 0) return 0;

  let score = titleScore;

  // Format alignment
  if (candidate.format && candidate.format !== "UNKNOWN" && identity.format !== "UNKNOWN") {
    const wantMovie = identity.format === "MOVIE";
    const candMovie = candidate.format === "MOVIE";
    if (wantMovie === candMovie) {
      score += 80;
    } else {
      score -= 220;
    }
  }

  // Year alignment
  if (identity.year && candidate.year) {
    const diff = Math.abs(identity.year - candidate.year);
    if (diff === 0) score += 120;
    else if (diff === 1) score += 40;
    else if (diff >= 2) score -= Math.min(200, diff * 45);
  }

  // Season / part trait alignment
  const targetTraits = extractTitleTraits(identity.titles.primary);
  const candTraits = extractTitleTraits(candidate.title);
  const wantSeason = targetTraits.season ?? (identity.requestedSeason > 1 ? identity.requestedSeason : null);

  if (wantSeason !== null && wantSeason > 1) {
    if (candTraits.season === wantSeason) score += 140;
    else if (candTraits.season !== null && candTraits.season !== wantSeason) score -= 180;
  } else if (candTraits.season !== null && candTraits.season > 1) {
    // Penalize sequel season when looking for season 1
    if (!identity.year || !candidate.year || Math.abs(identity.year - candidate.year) > 0) {
      score -= 140;
    }
  }

  if (targetTraits.part !== null && candTraits.part !== null) {
    score += targetTraits.part === candTraits.part ? 80 : -120;
  }

  return Math.max(0, Math.min(1000, score));
}

export function pickBestMatch<T extends MatchCandidate>(
  identity: AnimeIdentity,
  candidates: readonly T[],
  minScore = 400
): (T & { readonly matchScore: number }) | null {
  let best: (T & { readonly matchScore: number }) | null = null;
  for (const cand of candidates) {
    const matchScore = scoreAnimeMatch(identity, cand);
    if (matchScore < minScore) continue;
    if (!best || matchScore > best.matchScore) {
      best = { ...cand, matchScore };
    }
  }
  return best;
}
