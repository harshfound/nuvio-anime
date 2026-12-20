/**
 * Lossless subtitle normalizer for NuvioMobile KMP / Media3 / Stremio.
 * Preserves all upstream qualifiers (AI, Forced, SDH, CC, Signs & Songs, Full, regions, numbers).
 */

import { decodeHtmlEntities } from "./html-utils";
import { isHttpUrl } from "./http";
import type { NuvioSubtitle } from "./types";

const LANG_DATA =
  "en:English:eng|es:Spanish:spa castilian espanol|pt:Portuguese:por portugues|ar:Arabic:ara|fr:French:fre fra francais|de:German:ger deu deutsch|it:Italian:ita italiano|ru:Russian:rus|id:Indonesian:ind bahasa|ja:Japanese:jpn nihongo|ko:Korean:kor|zh:Chinese:chi zho mandarin|hi:Hindi:hin|tr:Turkish:tur turkce|vi:Vietnamese:vie|th:Thai:tha|pl:Polish:pol polski|nl:Dutch:dut nld nederlands|cs:Czech:cze ces|ro:Romanian:rum ron|hu:Hungarian:hun|sv:Swedish:swe|fi:Finnish:fin|da:Danish:dan|no:Norwegian:nor nob nno|he:Hebrew:heb|ms:Malay:may msa|uk:Ukrainian:ukr|el:Greek:gre ell|bg:Bulgarian:bul|fil:Filipino:tl tagalog|fa:Persian:per fas farsi|ca:Catalan:cat|hr:Croatian:hrv|sk:Slovak:slo slk|sl:Slovenian:slv|sr:Serbian:srp|bn:Bengali:ben|ta:Tamil:tam|te:Telugu:tel|ur:Urdu:urd";

let mapCache: Map<string, readonly [string, string]> | null = null;
function lookup(): Map<string, readonly [string, string]> {
  if (mapCache) return mapCache;
  const m = new Map<string, readonly [string, string]>();
  for (const row of LANG_DATA.split("|")) {
    const [c, n, ex] = row.split(":");
    if (!c || !n) continue;
    const p: readonly [string, string] = [c, n];
    m.set(c, p);
    m.set(n.toLowerCase(), p);
    if (ex) for (const a of ex.split(" ")) m.set(a, p);
  }
  return (mapCache = m);
}

const GARBAGE_RE = /\b(?:thumbnails?|sprites?|preview|chapters?|metadata)\b/i;
const UP_TOK_RE = /^(?:ai|cc|sdh|br|pt|la|es|eu|ca|us|uk|au|jp|cn|tw|hk)$/i;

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
  readonly variantRank: number;
}

export function isPreferredSubtitleLang(val: string, prefCode = "en"): boolean {
  const pref = prefCode.trim().toLowerCase().split("-")[0] || "en";
  const c = val.trim().toLowerCase();
  if (!c) return false;
  if (pref === "en") return /^(?:en|eng|english)(?:[-_\s(]|$)/.test(c);
  const name = lookup().get(pref)?.[1]?.toLowerCase();
  if (name && (c === name || c.startsWith(`${name} `) || c.startsWith(`${name}(`))) return true;
  return c === pref || c.startsWith(`${pref}-`) || c.startsWith(`${pref} `);
}

export function isEnglishSubtitleLang(raw: string): boolean {
  return isPreferredSubtitleLang(raw, "en");
}

function titleCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\s+/g, " ").trim().split(" ").map((t) =>
    !t ? t : UP_TOK_RE.test(t) ? t.toUpperCase() : /^[a-z]/.test(t) && t.length > 2 ? t.charAt(0).toUpperCase() + t.slice(1) : t
  ).join(" ");
}

function rankVariant(lbl: string): number {
  const l = lbl.toLowerCase();
  if (/\b(?:full|default)\b/.test(l)) return 0;
  if (/\b(?:cc|sdh)\b/.test(l)) return 2;
  if (/\bsigns?\b|\bsongs?\b/.test(l)) return 3;
  if (/\bforced\b/.test(l)) return 4;
  if (/\bai\b/.test(l)) return 5;
  return !lbl.includes("(") && !/\b\d+$/.test(l) ? 1 : 6;
}

function normQual(code: string, raw: string): string {
  const q = raw.replace(/^[-–:\s]+|[-–:\s]+$/g, "").trim();
  const l = q.toLowerCase();
  if (!q || l === "us") return "";
  if (code === "pt") return l === "br" || l.includes("brazil") ? "BR" : l === "pt" || l === "eu" || l.includes("europe") ? "PT" : titleCase(q);
  if (code === "es") return l === "419" || l.includes("latin") || l === "la" || l.includes("latam") ? "LA" : l === "es" || l.includes("spain") || l.includes("castilian") ? "ES" : l.includes("europe") ? "European" : titleCase(q);
  if (code === "zh") return /tw|hk|hant|traditional/.test(l) ? "Trad" : /cn|sg|hans|simplified/.test(l) ? "Simp" : titleCase(q);
  if (code === "fr" && (l === "ca" || l.includes("canad"))) return "CA";
  if (l === "sdh" || l === "cc" || l === "ai") return l.toUpperCase();
  if (l === "hearing impaired") return "CC";
  if (l === "forced" || l === "full") return titleCase(l);
  if (/^signs?(?:\s*(?:&|and)\s*songs?)?$/.test(l)) return l.includes("song") ? "Signs & Songs" : "Signs";
  return titleCase(q);
}

export function normalizeSubtitleLanguage(rawInput: string | null | undefined): NormalizedLanguage | null {
  const orig = decodeHtmlEntities(rawInput ?? "").replace(/_/g, " ").replace(/\s+/g, " ").replace(/\(\s*-\s*/g, "(").trim();
  const low = orig.toLowerCase();
  if (!orig || low === "und" || low === "unknown" || low === "none" || GARBAGE_RE.test(low)) return null;

  const map = lookup();
  const ded = orig.replace(/^([a-z]+)\s*[-–(]+\s*\1\s*\(([^)]+)\)\s*\)?$/i, "$1 ($2)");
  const norm = ded.toLowerCase().replace(/_/g, "-");
  const head = /^([a-z]{2,12})(?:[\s\-:(/]|$)/.exec(norm)?.[1] ?? "";
  let pair = map.get(norm) ?? map.get(head);
  if (!pair && head.length >= 6) {
    for (const [a, c] of map.entries()) if (a.length >= 7 && a.startsWith(head)) { pair = c; break; }
  }
  if (!pair) {
    const clean = titleCase(ded);
    return { code: clean.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 6) || "sub", label: clean, isEnglish: false, variantRank: rankVariant(clean) };
  }

  const [code, base] = pair;
  const rem = ded.slice(head.length).trim();
  const quals: string[] = [];
  let left = rem;
  let m: RegExpExecArray | null;
  const pr = /\(([^)]+)\)/g;
  while ((m = pr.exec(rem)) !== null) {
    const q = normQual(code, m[1] ?? "");
    if (q && !quals.includes(q)) quals.push(q);
    left = left.replace(m[0], " ");
  }
  left = left.replace(/^[\s\-–:/,]+|[\s\-–:/,]+$/g, "").trim();
  let num = "";
  if (left) {
    if (/^\d{1,2}$/.test(left)) num = ` ${left}`;
    else {
      const tn = /^(.*?)\s+(\d{1,2})$/.exec(left);
      const q = normQual(code, tn?.[1] ?? left);
      if (q && !quals.includes(q)) quals.push(q);
      if (tn?.[2]) num = ` ${tn[2]}`;
    }
  }
  const label = `${base}${quals.length ? ` (${quals.join(", ")})` : ""}${num}`;
  return { code, label, isEnglish: code === "en", variantRank: rankVariant(label) };
}

export function normalizeSubtitles(tracks: readonly RawSubtitleTrack[] | undefined, prefLang = "en"): NuvioSubtitle[] {
  if (!tracks?.length) return [];
  const seen = new Set<string>();
  const rows: { url: string; label: string; code: string; pref: boolean; rank: number }[] = [];

  for (const t of tracks) {
    if (!t) continue;
    const k = (t.kind ?? "").trim().toLowerCase();
    if (k && k !== "captions" && k !== "subtitles" && k !== "sub") continue;
    const url = t.url.trim();
    const uk = url.replace(/\/+$/, "");
    if (!isHttpUrl(url) || GARBAGE_RE.test(url) || seen.has(uk)) continue;
    seen.add(uk);
    const info = normalizeSubtitleLanguage(t.label) ?? normalizeSubtitleLanguage(t.lang) ?? { code: "sub", label: "Subtitle", isEnglish: false, variantRank: 6 };
    rows.push({ url, label: info.label, code: info.code, pref: isPreferredSubtitleLang(info.label, prefLang), rank: info.variantRank });
  }

  rows.sort((a, b) => a.pref !== b.pref ? (a.pref ? -1 : 1) : a.pref && a.rank !== b.rank ? a.rank - b.rank : a.label.localeCompare(b.label) || a.url.localeCompare(b.url));
  const used = new Set<string>();
  return rows.map((r, i) => {
    let lbl = r.label;
    if (used.has(lbl.toLowerCase())) {
      let n = 2;
      while (used.has(`${r.label} ${n}`.toLowerCase())) n += 1;
      lbl = `${r.label} ${n}`;
    }
    used.add(lbl.toLowerCase());
    return { id: `${r.code}-${i}`, url: r.url, lang: lbl, label: lbl };
  });
}
