/**
 * Nuvio Stream formatting, strict URL validation, deduplication, and deterministic ranking.
 *
 * NuvioMobile KMP's StreamCard renders ONLY two fields:
 * - Line 1 (`name`):    `<Provider> · <Server> · <AUDIO_TAG>[ · <SUB_TYPE>]`
 * - Line 2 (`quality`): `<Resolution> · <Lang/Sub Status> · <FORMAT>[ · <Codec>][ · <Bitrate>]`
 *
 * `title` and `description` are also populated with the same factual metadata
 * for NuvioTV and NuvioDesktop parity.
 *
 * Ranking priority: resolution > softsub/dual over hardsub > English available > latency.
 */

import { normalizeQualityLabel } from "./hls-parser";
import { buildCdnHeaders, isHttpUrl } from "./http";
import type { AudioMode, NuvioStream, NuvioSubtitle, StreamCandidate, SubMode } from "./types";

const ENGLISH_LANG_REGEX = /^(?:en|eng|english)(?:[-_\s(]|$)/i;
const TRAILING_MODE_TAG_REGEX =
  /\s*(?:\([^)]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^)]*\)|\[[^\]]*\b(?:sub|dub|softsub|hardsub|dual|raw|jp|jpn|en|eng)\b[^\]]*\])\s*$/i;
const TRAILING_MODE_WORD_REGEX = /\s+(?:softsub|hardsub|dual|sub|dub|raw)$/i;
const KEEP_UPPERCASE_TOKENS = new Set(["HD", "SD", "FHD", "UHD", "HLS", "MP4", "CDN", "VIP", "TV", "JP", "EN"]);

export function isEnglishSubtitleLang(lang: string): boolean {
  return ENGLISH_LANG_REGEX.test(lang.trim());
}

export function cleanServerName(rawServer: string, providerName: string): string {
  let clean = rawServer.trim().replace(/\s+/g, " ");
  if (!clean) return "Primary";

  // Strip redundant leading provider name (e.g. "Anikoto · HD-1" or "Anikoto - Sora")
  const providerPrefix = providerName.trim();
  if (providerPrefix.length > 0) {
    const escaped = providerPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const prefixRegex = new RegExp(`^${escaped}(?:\\s*[·\\-:|/]\\s*|\\s+)`, "i");
    if (prefixRegex.test(clean)) {
      clean = clean.replace(prefixRegex, "").trim();
    } else if (clean.toLowerCase() === providerPrefix.toLowerCase()) {
      return "Primary";
    }
  }

  // Strip redundant mode suffixes such as "(sub)", "[dub]", "SUB", "DUB"
  let changed = true;
  while (changed && clean.length > 0) {
    changed = false;
    const withoutBracket = clean.replace(TRAILING_MODE_TAG_REGEX, "").trim();
    if (withoutBracket && withoutBracket !== clean) {
      clean = withoutBracket;
      changed = true;
      continue;
    }
    const withoutWord = clean.replace(TRAILING_MODE_WORD_REGEX, "").trim();
    if (withoutWord && withoutWord !== clean) {
      clean = withoutWord;
      changed = true;
    }
  }

  if (!clean) return "Primary";

  // Title-case plain all-caps or all-lowercase alphabetic words >= 4 chars (e.g. "SORA" -> "Sora", "misa" -> "Misa")
  clean = clean
    .split(" ")
    .map((token) => {
      if (KEEP_UPPERCASE_TOKENS.has(token.toUpperCase())) return token.toUpperCase();
      if (/^[A-Z]{4,}$/.test(token) || /^[a-z]{4,}$/.test(token)) {
        return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
      }
      return token;
    })
    .join(" ");

  return clean;
}

function resolutionScore(resolution: string): number {
  switch (resolution) {
    case "2160p":
      return 2160;
    case "1440p":
      return 1440;
    case "1080p":
      return 1080;
    case "720p":
      return 720;
    case "480p":
      return 480;
    case "360p":
      return 360;
    default:
      return 0;
  }
}

function formatResolutionLabel(raw: string): string {
  const normalized = normalizeQualityLabel(raw);
  return normalized === "auto" ? "Auto" : normalized;
}

function trackPreferenceScore(audio: AudioMode, subMode: SubMode): number {
  if (audio === "dual" && subMode !== "hard") return 40;
  if (subMode === "soft") return 30;
  if (audio === "dub" && subMode !== "hard") return 25;
  if (subMode === "hard") return 10;
  return 5;
}

function formatAudioTag(audio: AudioMode): string {
  switch (audio) {
    case "dual":
      return "DUAL";
    case "dub":
      return "DUB";
    case "raw":
      return "RAW";
    default:
      return "SUB";
  }
}

function formatSubTag(subMode: SubMode): string {
  if (subMode === "soft") return "Softsub";
  if (subMode === "hard") return "Hardsub";
  return "";
}

function normalizeCodecLabel(codec: string | undefined): string | null {
  if (!codec) return null;
  const trimmed = codec.trim();
  if (!trimmed) return null;
  const low = trimmed.toLowerCase();
  if (low.includes("av01") || low === "av1") return "AV1";
  if (low.includes("hvc1") || low.includes("hev1") || low.includes("hevc") || low.includes("h.265") || low.includes("h265")) {
    return "HEVC";
  }
  if (low.includes("avc1") || low.includes("h.264") || low.includes("h264")) return "H.264";
  if (/^[A-Za-z0-9.+-]{2,8}$/.test(trimmed)) return trimmed.toUpperCase();
  return null;
}

function formatBitrate(bps: number | undefined): string | null {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 100_000) return null;
  return `${(bps / 1_000_000).toFixed(1)} Mbps`;
}

function formatExtraSubCount(count: number): string {
  return count === 1 ? "1 Sub" : `${count} Subs`;
}

function formatLangSubStatus(
  audio: AudioMode,
  subMode: SubMode,
  subtitles: readonly NuvioSubtitle[],
  subLang: string | undefined
): { status: string; hasEnglishSub: boolean } {
  const total = subtitles.length;
  const hasEnglishSub = subtitles.some((s) => isEnglishSubtitleLang(s.lang));

  if (audio === "dub") {
    if (subMode === "soft" && total > 0 && hasEnglishSub) {
      return {
        status: total === 1 ? "EN Audio · EN Sub" : `EN Audio · EN +${formatExtraSubCount(total - 1)}`,
        hasEnglishSub,
      };
    }
    return { status: "EN Audio", hasEnglishSub };
  }

  if (audio === "dual") {
    if (subMode === "soft" && total > 0 && hasEnglishSub) {
      return {
        status: total === 1 ? "JP/EN Audio · EN Sub" : `JP/EN Audio · EN +${formatExtraSubCount(total - 1)}`,
        hasEnglishSub,
      };
    }
    return { status: "JP/EN Audio", hasEnglishSub };
  }

  if (audio === "raw") {
    return { status: "JP Audio · No Subs", hasEnglishSub };
  }

  // audio === "sub"
  if (subMode === "soft") {
    if (hasEnglishSub && total === 1) return { status: "EN Sub", hasEnglishSub };
    if (hasEnglishSub && total > 1) {
      return { status: `EN +${formatExtraSubCount(total - 1)}`, hasEnglishSub };
    }
    if (!hasEnglishSub && total > 0) {
      return { status: `No EN · ${formatExtraSubCount(total)}`, hasEnglishSub };
    }
    return { status: "Softsub", hasEnglishSub };
  }

  if (subMode === "hard") {
    const burnedEn = Boolean(subLang && isEnglishSubtitleLang(subLang));
    return { status: burnedEn ? "Burned EN" : "Hardsub", hasEnglishSub: burnedEn };
  }

  return { status: "Sub", hasEnglishSub: false };
}

function normalizeUrlKey(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function sanitizeSubtitles(subs: readonly NuvioSubtitle[] | undefined): NuvioSubtitle[] {
  if (!subs || subs.length === 0) return [];
  const seen = new Set<string>();
  const clean: NuvioSubtitle[] = [];
  for (const sub of subs) {
    const url = sub.url.trim();
    if (!isHttpUrl(url)) continue;
    const key = normalizeUrlKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      id: sub.id.trim() || `sub-${clean.length + 1}`,
      url,
      lang: sub.lang.trim() || "en",
    });
  }
  return clean.sort((a, b) => {
    const aEn = isEnglishSubtitleLang(a.lang) ? 0 : 1;
    const bEn = isEnglishSubtitleLang(b.lang) ? 0 : 1;
    return aEn - bEn;
  });
}

function sanitizeHeaders(url: string, headers: Record<string, string>): Record<string, string> {
  const referer = headers["Referer"] ?? headers["referer"];
  const origin = headers["Origin"] ?? headers["origin"];
  const extra: Record<string, string> = {};
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "user-agent" || lower === "referer" || lower === "origin") continue;
    const value = headers[key];
    if (value !== undefined) extra[key] = value;
  }
  return buildCdnHeaders(url, { referer, origin, extra });
}

interface RankedEntry {
  readonly stream: NuvioStream;
  readonly resScore: number;
  readonly trackScore: number;
  readonly hasEnglish: boolean;
  readonly latencyMs: number;
}

export function buildStreams(candidates: readonly StreamCandidate[]): NuvioStream[] {
  const deduped = new Map<string, RankedEntry>();

  for (const cand of candidates) {
    const url = cand.url.trim();
    if (!isHttpUrl(url)) continue;

    const resolution = formatResolutionLabel(cand.quality);
    const subtitles = sanitizeSubtitles(cand.subtitles);
    const effectiveSubMode: SubMode =
      subtitles.length > 0 && cand.subMode === "none" ? "soft" : cand.subMode;

    const providerName = cand.providerName.trim();
    const serverName = cleanServerName(cand.server, providerName);
    const audioTag = formatAudioTag(cand.audio);
    const subTag = formatSubTag(effectiveSubMode);

    const nameParts = [providerName, serverName, audioTag];
    if (subTag) nameParts.push(subTag);

    const titleParts = [serverName, audioTag];
    if (subTag) titleParts.push(subTag);

    const { status: langSubStatus, hasEnglishSub } = formatLangSubStatus(
      cand.audio,
      effectiveSubMode,
      subtitles,
      cand.subLang
    );

    const codecLabel = normalizeCodecLabel(cand.codec);
    const bitrateLabel = formatBitrate(cand.bitrateBps);

    const qualityParts: string[] = [resolution, langSubStatus, cand.format.toUpperCase()];
    if (codecLabel) qualityParts.push(codecLabel);
    if (bitrateLabel) qualityParts.push(bitrateLabel);
    const qualityLine = qualityParts.join(" · ");

    const descParts = [...qualityParts];
    if (cand.size) descParts.push(cand.size);

    const stream: NuvioStream = {
      name: nameParts.join(" · "),
      title: titleParts.join(" · "),
      description: descParts.join(" · "),
      url,
      quality: qualityLine,
      headers: sanitizeHeaders(url, cand.headers),
      ...(cand.size ? { size: cand.size } : {}),
      ...(subtitles.length > 0 ? { subtitles } : {}),
    };

    const hasEnglish =
      hasEnglishSub ||
      cand.audio === "dub" ||
      cand.audio === "dual" ||
      (effectiveSubMode === "hard" && Boolean(cand.subLang && isEnglishSubtitleLang(cand.subLang)));

    const entry: RankedEntry = {
      stream,
      resScore: resolutionScore(resolution),
      trackScore: trackPreferenceScore(cand.audio, effectiveSubMode),
      hasEnglish,
      latencyMs:
        typeof cand.latencyMs === "number" && Number.isFinite(cand.latencyMs)
          ? Math.max(0, cand.latencyMs)
          : 99_999,
    };

    const key = normalizeUrlKey(url);
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, entry);
      continue;
    }

    const existingSubCount = existing.stream.subtitles?.length ?? 0;
    const newSubCount = stream.subtitles?.length ?? 0;
    if (
      entry.resScore > existing.resScore ||
      (entry.resScore === existing.resScore && entry.trackScore > existing.trackScore) ||
      (entry.resScore === existing.resScore &&
        entry.trackScore === existing.trackScore &&
        Number(entry.hasEnglish) > Number(existing.hasEnglish)) ||
      (entry.resScore === existing.resScore &&
        entry.trackScore === existing.trackScore &&
        entry.hasEnglish === existing.hasEnglish &&
        newSubCount > existingSubCount) ||
      (entry.resScore === existing.resScore &&
        entry.trackScore === existing.trackScore &&
        entry.hasEnglish === existing.hasEnglish &&
        newSubCount === existingSubCount &&
        entry.latencyMs < existing.latencyMs)
    ) {
      deduped.set(key, entry);
    }
  }

  const ranked = Array.from(deduped.values()).sort(
    (a, b) =>
      b.resScore - a.resScore ||
      b.trackScore - a.trackScore ||
      Number(b.hasEnglish) - Number(a.hasEnglish) ||
      a.latencyMs - b.latencyMs ||
      a.stream.url.localeCompare(b.stream.url)
  );

  const labelCounts = new Map<string, number>();
  return ranked.map((entry) => {
    const baseName = entry.stream.name;
    const count = (labelCounts.get(baseName) ?? 0) + 1;
    labelCounts.set(baseName, count);
    if (count === 1) return entry.stream;

    const parts = baseName.split(" · ");
    if (parts.length >= 2 && parts[1]) {
      parts[1] = `${parts[1]} ${count}`;
      const titleParts = entry.stream.title.split(" · ");
      if (titleParts[0]) titleParts[0] = `${titleParts[0]} ${count}`;
      return {
        ...entry.stream,
        name: parts.join(" · "),
        title: titleParts.join(" · "),
      };
    }
    return {
      ...entry.stream,
      name: `${baseName} ${count}`,
    };
  });
}
