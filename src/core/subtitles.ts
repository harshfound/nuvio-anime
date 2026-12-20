/**
 * Canonical subtitle normalizer for NuvioMobile KMP / Media3 / Stremio.
 *
 * Emits both `lang` and `label` as clean human language names (e.g. "English",
 * "Spanish (LA)", "Portuguese (BR)") so track pickers never fall back to "Unknown".
 */

import { isHttpUrl } from "./http";
import type { NuvioSubtitle } from "./types";

/** Compact "code:Name:alias1 alias2|..." table (parsed lazily, zero top-level allocation). */
const LANG_DATA =
  "en:English:eng|es:Spanish:spa castilian espanol|pt:Portuguese:por portugues|ar:Arabic:ara|fr:French:fre fra francais|de:German:ger deu deutsch|it:Italian:ita italiano|ru:Russian:rus|id:Indonesian:ind bahasa|ja:Japanese:jpn nihongo|ko:Korean:kor|zh:Chinese:chi zho mandarin|hi:Hindi:hin|tr:Turkish:tur turkce|vi:Vietnamese:vie|th:Thai:tha|pl:Polish:pol polski|nl:Dutch:dut nld nederlands|cs:Czech:cze ces|ro:Romanian:rum ron|hu:Hungarian:hun|sv:Swedish:swe|fi:Finnish:fin|da:Danish:dan|no:Norwegian:nor nob nno|he:Hebrew:heb|ms:Malay:may msa|uk:Ukrainian:ukr|el:Greek:gre ell|bg:Bulgarian:bul|fil:Filipino:tl tagalog|fa:Persian:per fas farsi|ca:Catalan:cat|hr:Croatian:hrv|sk:Slovak:slo slk|sl:Slovenian:slv|sr:Serbian:srp|bn:Bengali:ben|ta:Tamil:tam|te:Telugu:tel|ur:Urdu:urd";

let lookupMap: Map<string, readonly [string, string]> | null = null;
function getLookup(): Map<string, readonly [string, string]> {
  if (lookupMap) return lookupMap;
  const map = new Map<string, readonly [string, string]>();
  for (const row of LANG_DATA.split("|")) {
    const [code, name, extra] = row.split(":");
    if (!code || !name) continue;
    const pair: readonly [string, string] = [code, name];
    map.set(code, pair);
    map.set(name.toLowerCase(), pair);
    if (extra) {
      for (const alias of extra.split(" ")) map.set(alias, pair);
    }
  }
  lookupMap = map;
  return map;
}

const GARBAGE_RE = /\b(?:thumb|thumbnail|thumbnails|sprite|sprites|preview|chapter|chapters|metadata)\b/i;

export interface RawSubtitleTrack {
  readonly url: string;
  readonly lang?: string | null;
  readonly label?: string | null;
  readonly kind?: string | null;
}

export interface NormalizedLanguage {
  readonly code: string;
  readonly label: string;
  readonly isEnglish: boolean;
  readonly isVariant: boolean;
}

export function isEnglishSubtitleLang(raw: string): boolean {
  const clean = raw.trim().toLowerCase();
  return /^(?:en|eng|english)(?:[-_\s(]|$)/.test(clean);
}

export function normalizeSubtitleLanguage(rawInput: string | null | undefined): NormalizedLanguage | null {
  const original = (rawInput ?? "").trim().replace(/\s+/g, " ");
  if (!original) return null;
  const low = original.toLowerCase();
  if (low === "und" || low === "unknown" || low === "none" || GARBAGE_RE.test(low)) return null;

  const map = getLookup();
  const norm = low.replace(/_/g, "-");
  let pair = map.get(norm);
  let suffix = "";

  if (!pair) {
    const headMatch = /^([a-z]{2,12})(?:[\s\-:(/]|$)/.exec(norm);
    const head = headMatch?.[1] ?? "";
    pair = map.get(head);
    if (!pair && head.length >= 6) {
      // Handle rare truncated upstream tokens like "portugue"
      for (const [alias, candidate] of map.entries()) {
        if (alias.length >= 7 && alias.startsWith(head)) {
          pair = candidate;
          break;
        }
      }
    }
    if (!pair) return null;
  }

  const [code, baseName] = pair;

  // Preserve concise, meaningful regional or accessibility suffixes
  const rules: readonly (readonly [string, RegExp, string])[] = [
    ["pt", /\bbr\b|brazil/i, " (BR)"],
    ["pt", /\bpt-pt\b|european/i, " (PT)"],
    ["es", /\b419\b|latin|latam|\bla\b/i, " (LA)"],
    ["es", /\bes-es\b|\bspain\b|castilian/i, " (ES)"],
    ["zh", /tw|hk|hant|traditional/i, " (Trad)"],
    ["zh", /cn|sg|hans|simplified/i, " (Simp)"],
    ["fr", /\bca\b|canadian/i, " (CA)"],
    ["*", /\b(?:cc|sdh|hearing)\b/i, " (CC)"],
    ["en", /\b(?:forced|signs?|songs?)\b/i, " (Signs)"],
  ];
  for (const [rc, re, label] of rules) {
    if ((rc === "*" || rc === code) && re.test(norm)) {
      suffix = label;
      break;
    }
  }

  return {
    code,
    label: `${baseName}${suffix}`,
    isEnglish: code === "en",
    isVariant: suffix.length > 0,
  };
}

function subSortRank(info: NormalizedLanguage): number {
  if (info.isEnglish) return info.isVariant ? 1 : 0;
  return 2;
}

export function normalizeSubtitles(tracks: readonly RawSubtitleTrack[] | undefined): NuvioSubtitle[] {
  if (!tracks || tracks.length === 0) return [];
  const seenUrls = new Set<string>();
  const rows: { sub: NuvioSubtitle; rank: number; code: string }[] = [];

  for (const track of tracks) {
    if (!track) continue;
    const kind = (track.kind ?? "").trim().toLowerCase();
    if (kind && kind !== "captions" && kind !== "subtitles" && kind !== "sub") continue;
    const url = track.url.trim();
    if (!isHttpUrl(url) || GARBAGE_RE.test(url)) continue;

    const urlKey = url.replace(/\/+$/, "");
    if (seenUrls.has(urlKey)) continue;

    // Prefer richer descriptive label when available, fall back to lang
    const info =
      normalizeSubtitleLanguage(track.label) ??
      normalizeSubtitleLanguage(track.lang);
    if (!info) continue;

    seenUrls.add(urlKey);
    rows.push({
      sub: { id: "", url, lang: info.label, label: info.label },
      rank: subSortRank(info),
      code: info.code,
    });
  }

  rows.sort((a, b) => a.rank - b.rank || a.sub.lang.localeCompare(b.sub.lang));

  return rows.map((row, idx) => ({
    id: `${row.code}-${idx}`,
    url: row.sub.url,
    lang: row.sub.lang,
    label: row.sub.label,
  }));
}
