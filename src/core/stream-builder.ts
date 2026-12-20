/**
 * Minimal Nuvio stream formatter, filter, deduplicator, and ranker.
 * Size is emitted ONLY in `stream.size` (never duplicated inside `stream.quality`).
 */

import { normalizeQualityLabel } from "./hls-parser";
import { buildCdnHeaders, isHttpUrl } from "./http";
import { parseUserSettings, type PluginSettings } from "./settings";
import { isPreferredSubtitleLang, normalizeSubtitles } from "./subtitles";
import type { AudioMode, HlsAudioTrack, NuvioStream, NuvioSubtitle, StreamCandidate, SubMode, UserConfig } from "./types";

const KEEP_UP = new Set(["HD", "SD", "FHD", "UHD", "CDN", "VIP", "TV", "JP", "EN"]);
const MODE_BR = /\s*(?:\([^)]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^)]*\)|\[[^\]]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^\]]*\])\s*$/i;
const MODE_WD = /\s+(?:softsub|hardsub|dual|sub|dub|raw)$/i;
const GB = 1_073_741_824;
const MB = 1_048_576;

export function hasDualAudioTracks(tracks: readonly HlsAudioTrack[] | undefined): boolean {
  if (!tracks || tracks.length < 2) return false;
  let ja = false;
  let en = false;
  for (const t of tracks) {
    const l = t.language.toLowerCase();
    if (l === "ja") ja = true;
    else if (l === "en") en = true;
  }
  return ja && en;
}

export function cleanServerName(raw: string, providerName: string): string {
  let c = raw.trim().replace(/\s+/g, " ");
  if (!c) return "Primary";
  const prov = providerName.trim();
  if (prov) {
    const re = new RegExp(`^${prov.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[·\\-:|/]\\s*|\\s+)`, "i");
    if (re.test(c)) c = c.replace(re, "").trim();
    else if (c.toLowerCase() === prov.toLowerCase()) return "Primary";
  }
  let prev = "";
  while (c && c !== prev) { prev = c; c = c.replace(MODE_BR, "").replace(MODE_WD, "").trim(); }
  if (!c) return "Primary";
  return c.split(" ").map((t) =>
    KEEP_UP.has(t.toUpperCase()) ? t.toUpperCase() : /^[A-Z]{4,}$|^[a-z]{4,}$/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t
  ).join(" ");
}

const resNum = (r: string): number => r === "2160p" ? 2160 : r === "1440p" ? 1440 : r === "1080p" ? 1080 : r === "720p" ? 720 : r === "480p" ? 480 : r === "360p" ? 360 : 0;

function tierOf(a: AudioMode, s: SubMode, p: boolean, pd: boolean): number {
  if (a === "dual") return 1;
  if (pd) return a === "dub" ? 2 : a === "sub" && s === "soft" && p ? 3 : a === "sub" && s === "hard" ? 4 : a === "sub" ? 5 : 6;
  return a === "sub" && s === "soft" && p ? 2 : a === "sub" && s === "hard" ? 3 : a === "dub" ? 4 : a === "sub" ? 5 : 6;
}

const line1 = (srv: string, a: AudioMode, s: SubMode): string =>
  a === "dual" ? `${srv} · DUAL` : a === "dub" ? `${srv} · DUB` : a === "raw" ? `${srv} · RAW` : s === "hard" ? `${srv} · Hardsub` : `${srv} · SUB`;

function subSummary(a: AudioMode, s: SubMode, subs: readonly NuvioSubtitle[], pref: string): { text: string; hasPref: boolean } {
  const n = subs.length;
  const tag = pref.split("-")[0]?.toUpperCase() || "EN";
  const hasPref = subs.some((x) => isPreferredSubtitleLang(x.label ?? x.lang, pref));
  if (a === "dual") return { text: !n ? "JP/EN" : hasPref ? (n === 1 ? `JP/EN · ${tag}` : `JP/EN · ${tag} +${n - 1}`) : `JP/EN · ${n} subs`, hasPref };
  if (a === "dub") return { text: n > 0 && hasPref ? "EN Audio · CC" : "EN Audio", hasPref };
  if (a === "raw") return { text: "JP Audio", hasPref };
  if (s === "hard") return { text: "Burned EN", hasPref: true };
  if (s === "soft") return { text: hasPref ? (n === 1 ? `Softsub · ${tag}` : `Softsub · ${tag} +${n - 1}`) : n > 0 ? `Softsub · No ${tag} (${n})` : "Softsub", hasPref };
  return { text: "Sub", hasPref };
}

export function formatFileSize(bytes: number, est: boolean): string | null {
  if (!Number.isFinite(bytes) || bytes < 100_000) return null;
  return `${est ? "~" : ""}${bytes >= 1e9 ? `${(bytes / GB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MB))} MB`}`;
}

function metricsOf(c: StreamCandidate): { bps: number; bytes: number; brLbl: string | null; szLbl: string | null } {
  const dur = typeof c.durationMinutes === "number" && c.durationMinutes > 0 ? c.durationMinutes : c.isTvSeries && c.format === "hls" ? 24 : null;
  let bps = typeof c.bitrateBps === "number" && c.bitrateBps >= 100_000 ? c.bitrateBps : 0;
  let bytes = typeof c.sizeBytes === "number" && c.sizeBytes >= 100_000 ? c.sizeBytes : 0;
  let szLbl: string | null = c.size ?? null;
  if (bytes > 0) {
    szLbl = formatFileSize(bytes, false);
    if (!bps && dur) bps = Math.round((bytes * 8) / (dur * 60));
  } else if (bps > 0 && dur && c.format === "hls") {
    bytes = Math.round((bps / 8) * dur * 60);
    szLbl = formatFileSize(bytes, true);
  }
  return { bps, bytes, brLbl: bps >= 100_000 ? `${(bps / 1e6).toFixed(1)} Mbps` : null, szLbl };
}

function cleanHdr(url: string, h: Record<string, string>): Record<string, string> {
  const ex: Record<string, string> = {};
  for (const k of Object.keys(h)) {
    const l = k.toLowerCase();
    const v = h[k];
    if (l !== "user-agent" && l !== "referer" && l !== "origin" && v !== undefined) ex[k] = v;
  }
  return buildCdnHeaders(url, { referer: h["Referer"] ?? h["referer"], origin: h["Origin"] ?? h["origin"], extra: ex });
}

const keep = (a: AudioMode, s: SubMode, res: number, cfg: PluginSettings): boolean =>
  !(cfg.audioFilter === "sub" && a !== "sub" && a !== "dual") &&
  !(cfg.audioFilter === "dub" && a !== "dub" && a !== "dual") &&
  !(cfg.hideHardsub && a === "sub" && s === "hard") &&
  !(cfg.minQuality === "720p" && res > 0 && res < 720) &&
  !(cfg.minQuality === "1080p" && res > 0 && res < 1080);

interface Ranked {
  readonly stream: NuvioStream;
  readonly tier: number;
  readonly res: number;
  readonly score: number;
  readonly lat: number;
}

export function buildStreams(candidates: readonly StreamCandidate[], settingsInput?: UserConfig | PluginSettings): NuvioStream[] {
  const cfg = parseUserSettings(settingsInput);
  const map = new Map<string, Ranked>();

  for (const c of candidates) {
    const url = c.url.trim();
    if (!isHttpUrl(url)) continue;
    const rawR = normalizeQualityLabel(c.quality);
    const resLbl = rawR === "auto" ? "Auto" : rawR;
    const res = resNum(resLbl);
    const subs = normalizeSubtitles(c.subtitles?.map((x) => ({ url: x.url, lang: x.lang, label: x.label ?? x.lang })), cfg.preferredSubLang);
    const sm: SubMode = subs.length > 0 && c.subMode === "none" ? "soft" : c.subMode;
    if (!keep(c.audio, sm, res, cfg)) continue;

    const name = line1(cleanServerName(c.server, c.providerName), c.audio, sm);
    const { text: sum, hasPref } = subSummary(c.audio, sm, subs, cfg.preferredSubLang);
    const { bps, bytes, brLbl, szLbl } = metricsOf(c);
    const qLine = [resLbl, sum, ...(cfg.showBitrate && brLbl ? [brLbl] : [])].join(" · ");

    const stream: NuvioStream = {
      name,
      title: name,
      description: qLine,
      url,
      quality: qLine,
      headers: cleanHdr(url, c.headers),
      ...(cfg.showSize && szLbl ? { size: szLbl } : {}),
      ...(subs.length > 0 ? { subtitles: subs } : {}),
    };
    const e: Ranked = { stream, tier: tierOf(c.audio, sm, hasPref, cfg.preferDub), res, score: bps || bytes, lat: typeof c.latencyMs === "number" && Number.isFinite(c.latencyMs) ? Math.max(0, c.latencyMs) : 99_999 };
    const k = url.replace(/\/+$/, "");
    const ex = map.get(k);
    if (
      !ex ||
      e.tier < ex.tier ||
      (e.tier === ex.tier && (e.res > ex.res || (e.res === ex.res && (e.score > ex.score || (e.score === ex.score && subs.length > (ex.stream.subtitles?.length ?? 0))))))
    ) map.set(k, e);
  }

  const sorted = Array.from(map.values()).sort((a, b) => a.tier - b.tier || b.res - a.res || b.score - a.score || a.lat - b.lat || a.stream.url.localeCompare(b.stream.url));
  const cnt = new Map<string, number>();
  return sorted.map((e) => {
    const n = (cnt.get(e.stream.name) ?? 0) + 1;
    cnt.set(e.stream.name, n);
    if (n === 1) return e.stream;
    const p = e.stream.name.split(" · ");
    p[0] = `${p[0] ?? "Server"} ${n}`;
    const renamed = p.join(" · ");
    return { ...e.stream, name: renamed, title: renamed };
  });
}
