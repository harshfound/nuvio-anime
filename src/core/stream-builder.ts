/**
 * Clutter-free Nuvio stream formatter, URL validator, deduplicator, and smart ranker.
 *
 * NuvioMobile KMP StreamCard renders:
 * - Line 1 (`name`):    `<Server> · <AUDIO_MODE>[ · <Softsub|Hardsub>]`
 * - Line 2 (`quality`): `<Resolution> · <Lang/Sub Status>[ · <Bitrate>][ · <Size>]`
 *
 * Zero technical clutter (`HLS`, `MP4`, `H.264`, `HEVC`, `AV1`) in any text field.
 * Hierarchy: Priority Tier > Resolution > Bitrate/Size > Latency.
 */

import { normalizeQualityLabel } from "./hls-parser";
import { buildCdnHeaders, isHttpUrl } from "./http";
import { isEnglishSubtitleLang, normalizeSubtitles } from "./subtitles";
import type { AudioMode, NuvioStream, NuvioSubtitle, StreamCandidate, SubMode } from "./types";

const KEEP_UPPER = new Set(["HD", "SD", "FHD", "UHD", "CDN", "VIP", "TV", "JP", "EN"]);
const MODE_BRACKET_RE = /\s*(?:\([^)]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^)]*\)|\[[^\]]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^\]]*\])\s*$/i;
const MODE_WORD_RE = /\s+(?:softsub|hardsub|dual|sub|dub|raw)$/i;
const BYTES_GB = 1_073_741_824;
const BYTES_MB = 1_048_576;

export function cleanServerName(raw: string, providerName: string): string {
  let clean = raw.trim().replace(/\s+/g, " ");
  if (!clean) return "Primary";

  const prov = providerName.trim();
  if (prov) {
    const esc = prov.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${esc}(?:\\s*[·\\-:|/]\\s*|\\s+)`, "i");
    if (re.test(clean)) clean = clean.replace(re, "").trim();
    else if (clean.toLowerCase() === prov.toLowerCase()) return "Primary";
  }

  let prev = "";
  while (clean && clean !== prev) {
    prev = clean;
    clean = clean.replace(MODE_BRACKET_RE, "").replace(MODE_WORD_RE, "").trim();
  }
  if (!clean) return "Primary";

  return clean
    .split(" ")
    .map((tok) => {
      if (KEEP_UPPER.has(tok.toUpperCase())) return tok.toUpperCase();
      if (/^[A-Z]{4,}$/.test(tok) || /^[a-z]{4,}$/.test(tok)) {
        return tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase();
      }
      return tok;
    })
    .join(" ");
}

function resRank(resolution: string): number {
  switch (resolution) {
    case "2160p": return 2160;
    case "1440p": return 1440;
    case "1080p": return 1080;
    case "720p": return 720;
    case "480p": return 480;
    case "360p": return 360;
    default: return 0;
  }
}

/** Lower tier = higher priority: DUAL > SUB Soft EN > SUB Hard EN > DUB > SUB No-EN > RAW */
function priorityTier(audio: AudioMode, subMode: SubMode, hasEnSub: boolean): number {
  if (audio === "dual") return 1;
  if (audio === "sub" && subMode === "soft" && hasEnSub) return 2;
  if (audio === "sub" && subMode === "hard") return 3;
  if (audio === "dub") return 4;
  if (audio === "sub" && subMode === "soft") return 5;
  if (audio === "raw") return 6;
  return 5;
}

function audioTag(audio: AudioMode): string {
  return audio === "dual" ? "DUAL" : audio === "dub" ? "DUB" : audio === "raw" ? "RAW" : "SUB";
}

function subWord(count: number): string {
  return count === 1 ? "1 Sub" : `${count} Subs`;
}

function formatLangStatus(audio: AudioMode, subMode: SubMode, subs: readonly NuvioSubtitle[]): { text: string; hasEn: boolean } {
  const total = subs.length;
  const hasEn = subs.some((s) => isEnglishSubtitleLang(s.label ?? s.lang));
  if (audio === "dual") {
    if (subMode === "soft" && total > 0 && hasEn) {
      return { text: total === 1 ? "JP/EN · EN Sub" : `JP/EN · EN +${subWord(total - 1)}`, hasEn };
    }
    return { text: "JP/EN Audio", hasEn };
  }
  if (audio === "dub") {
    if (subMode === "soft" && total > 0 && hasEn) {
      return { text: total === 1 ? "EN Audio · EN Sub" : `EN Audio · EN +${subWord(total - 1)}`, hasEn };
    }
    return { text: "EN Audio", hasEn };
  }
  if (audio === "raw") return { text: "JP Audio · No Subs", hasEn };
  if (subMode === "hard") return { text: "Burned EN", hasEn: true };
  if (subMode === "soft") {
    if (hasEn) return { text: total === 1 ? "EN Sub" : `EN +${subWord(total - 1)}`, hasEn };
    if (total > 0) return { text: `No EN · ${subWord(total)}`, hasEn };
    return { text: "Softsub", hasEn };
  }
  return { text: "Sub", hasEn };
}

export function formatFileSize(bytes: number, estimated: boolean): string | null {
  if (!Number.isFinite(bytes) || bytes < 100_000) return null;
  const p = estimated ? "~" : "";
  if (bytes >= 1_000_000_000) return `${p}${(bytes / BYTES_GB).toFixed(1)} GB`;
  return `${p}${Math.max(1, Math.round(bytes / BYTES_MB))} MB`;
}

function resolveMetrics(cand: StreamCandidate): { bitrateBps: number; sizeBytes: number; bitrateLabel: string | null; sizeLabel: string | null } {
  const durMin =
    typeof cand.durationMinutes === "number" && cand.durationMinutes > 0
      ? cand.durationMinutes
      : cand.isTvSeries && cand.format === "hls"
        ? 24
        : null;

  let bitrateBps = typeof cand.bitrateBps === "number" && cand.bitrateBps >= 100_000 ? cand.bitrateBps : 0;
  let sizeBytes = typeof cand.sizeBytes === "number" && cand.sizeBytes >= 100_000 ? cand.sizeBytes : 0;
  let sizeLabel: string | null = cand.size ?? null;

  if (sizeBytes > 0) {
    sizeLabel = formatFileSize(sizeBytes, false);
    if (bitrateBps === 0 && durMin) {
      bitrateBps = Math.round((sizeBytes * 8) / (durMin * 60));
    }
  } else if (bitrateBps > 0 && durMin && cand.format === "hls") {
    sizeBytes = Math.round((bitrateBps / 8) * durMin * 60);
    sizeLabel = formatFileSize(sizeBytes, true);
  }

  const bitrateLabel = bitrateBps >= 100_000 ? `${(bitrateBps / 1_000_000).toFixed(1)} Mbps` : null;
  return { bitrateBps, sizeBytes, bitrateLabel, sizeLabel };
}

function sanitizeHeaders(url: string, headers: Record<string, string>): Record<string, string> {
  const referer = headers["Referer"] ?? headers["referer"];
  const origin = headers["Origin"] ?? headers["origin"];
  const extra: Record<string, string> = {};
  for (const key of Object.keys(headers)) {
    const low = key.toLowerCase();
    if (low === "user-agent" || low === "referer" || low === "origin") continue;
    const val = headers[key];
    if (val !== undefined) extra[key] = val;
  }
  return buildCdnHeaders(url, { referer, origin, extra });
}

interface RankedEntry {
  readonly stream: NuvioStream;
  readonly tier: number;
  readonly res: number;
  readonly qualityScore: number;
  readonly latencyMs: number;
}

export function buildStreams(candidates: readonly StreamCandidate[]): NuvioStream[] {
  const deduped = new Map<string, RankedEntry>();

  for (const cand of candidates) {
    const url = cand.url.trim();
    if (!isHttpUrl(url)) continue;

    const rawRes = normalizeQualityLabel(cand.quality);
    const resolution = rawRes === "auto" ? "Auto" : rawRes;
    const subtitles = normalizeSubtitles(
      cand.subtitles?.map((s) => ({ url: s.url, lang: s.lang, label: s.label ?? s.lang }))
    );
    const effSubMode: SubMode = subtitles.length > 0 && cand.subMode === "none" ? "soft" : cand.subMode;
    const serverName = cleanServerName(cand.server, cand.providerName);
    const modeTag = audioTag(cand.audio);
    const subTag = effSubMode === "soft" ? "Softsub" : effSubMode === "hard" ? "Hardsub" : "";

    const nameParts = [serverName, modeTag];
    if (subTag) nameParts.push(subTag);
    const name = nameParts.join(" · ");

    const { text: status, hasEn } = formatLangStatus(cand.audio, effSubMode, subtitles);
    const { bitrateBps, sizeBytes, bitrateLabel, sizeLabel } = resolveMetrics(cand);

    const qualParts = [resolution, status];
    if (bitrateLabel) qualParts.push(bitrateLabel);
    if (sizeLabel) qualParts.push(sizeLabel);
    const qualityLine = qualParts.join(" · ");

    const stream: NuvioStream = {
      name,
      title: name,
      description: qualityLine,
      url,
      quality: qualityLine,
      headers: sanitizeHeaders(url, cand.headers),
      ...(sizeLabel ? { size: sizeLabel } : {}),
      ...(subtitles.length > 0 ? { subtitles } : {}),
    };

    const entry: RankedEntry = {
      stream,
      tier: priorityTier(cand.audio, effSubMode, hasEn),
      res: resRank(resolution),
      qualityScore: bitrateBps > 0 ? bitrateBps : sizeBytes,
      latencyMs: typeof cand.latencyMs === "number" && Number.isFinite(cand.latencyMs) ? Math.max(0, cand.latencyMs) : 99_999,
    };

    const key = url.replace(/\/+$/, "");
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, entry);
      continue;
    }

    const oldSubs = existing.stream.subtitles?.length ?? 0;
    const newSubs = stream.subtitles?.length ?? 0;
    if (
      entry.tier < existing.tier ||
      (entry.tier === existing.tier && entry.res > existing.res) ||
      (entry.tier === existing.tier && entry.res === existing.res && entry.qualityScore > existing.qualityScore) ||
      (entry.tier === existing.tier && entry.res === existing.res && entry.qualityScore === existing.qualityScore && newSubs > oldSubs)
    ) {
      deduped.set(key, entry);
    }
  }

  const ranked = Array.from(deduped.values()).sort(
    (a, b) =>
      a.tier - b.tier ||
      b.res - a.res ||
      b.qualityScore - a.qualityScore ||
      a.latencyMs - b.latencyMs ||
      a.stream.url.localeCompare(b.stream.url)
  );

  const counts = new Map<string, number>();
  return ranked.map((entry) => {
    const count = (counts.get(entry.stream.name) ?? 0) + 1;
    counts.set(entry.stream.name, count);
    if (count === 1) return entry.stream;
    const parts = entry.stream.name.split(" · ");
    parts[0] = `${parts[0] ?? "Server"} ${count}`;
    const renamed = parts.join(" · ");
    return { ...entry.stream, name: renamed, title: renamed };
  });
}
