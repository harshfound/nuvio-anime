/**
 * Nuvio Stream formatting, strict URL validation, deduplication, and deterministic ranking.
 *
 * Ranking priority: resolution > softsub/dual over hardsub > latency.
 */

import { normalizeQualityLabel } from "./hls-parser";
import { buildCdnHeaders, isHttpUrl } from "./http";
import type { AudioMode, NuvioStream, NuvioSubtitle, StreamCandidate, SubMode } from "./types";

function resolutionScore(quality: string): number {
  switch (quality) {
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

function formatBitrate(bps: number | undefined): string | null {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) return null;
  const mbps = bps / 1_000_000;
  if (mbps >= 1) return `${mbps.toFixed(1)} Mbps`;
  return `${Math.round(bps / 1_000)} kbps`;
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
  return clean;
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
  readonly latencyMs: number;
}

export function buildStreams(candidates: readonly StreamCandidate[]): NuvioStream[] {
  const deduped = new Map<string, RankedEntry>();

  for (const cand of candidates) {
    const url = cand.url.trim();
    if (!isHttpUrl(url)) continue;

    const quality = normalizeQualityLabel(cand.quality);
    const subtitles = sanitizeSubtitles(cand.subtitles);
    const audioTag = formatAudioTag(cand.audio);
    const subTag = formatSubTag(cand.subMode);

    const titleParts = [cand.server.trim() || cand.providerName, audioTag];
    if (subTag) titleParts.push(subTag);

    const descParts: string[] = [cand.format.toUpperCase()];
    if (cand.codec) descParts.push(cand.codec);
    const bitrateLabel = formatBitrate(cand.bitrateBps);
    if (bitrateLabel) descParts.push(bitrateLabel);
    if (subtitles.length > 0) {
      const langs = Array.from(new Set(subtitles.map((s) => s.lang.toUpperCase()))).slice(0, 4);
      descParts.push(`${subtitles.length} sub${subtitles.length === 1 ? "" : "s"} (${langs.join("/")})`);
    } else if (cand.subMode === "hard") {
      descParts.push("Burned-in subs");
    }

    const stream: NuvioStream = {
      name: `${cand.providerName} · ${quality}`,
      title: titleParts.join(" · "),
      description: descParts.join(" · "),
      url,
      quality,
      headers: sanitizeHeaders(url, cand.headers),
      ...(cand.size ? { size: cand.size } : {}),
      ...(subtitles.length > 0 ? { subtitles } : {}),
    };

    const entry: RankedEntry = {
      stream,
      resScore: resolutionScore(quality),
      trackScore: trackPreferenceScore(cand.audio, cand.subMode),
      latencyMs: typeof cand.latencyMs === "number" && Number.isFinite(cand.latencyMs)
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
        newSubCount > existingSubCount)
    ) {
      deduped.set(key, entry);
    }
  }

  return Array.from(deduped.values())
    .sort(
      (a, b) =>
        b.resScore - a.resScore ||
        b.trackScore - a.trackScore ||
        a.latencyMs - b.latencyMs ||
        a.stream.url.localeCompare(b.stream.url)
    )
    .map((entry) => entry.stream);
}
