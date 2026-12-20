/**
 * Lightweight M3U8 master/media playlist parser for QuickJS.
 */

import { resolveUrl } from "./http";
import type { HlsAudioTrack, HlsVariant, ParsedHlsPlaylist } from "./types";

export function isValidHlsPlaylist(body: string): boolean {
  const trimmed = body.trimStart();
  return trimmed.startsWith("#EXTM3U");
}

function parseAttributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === " " || raw[i] === ",")) i += 1;
    const eq = raw.indexOf("=", i);
    if (eq < 0) break;
    const key = raw.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    let value = "";
    if (raw[i] === '"') {
      const end = raw.indexOf('"', i + 1);
      if (end < 0) break;
      value = raw.slice(i + 1, end);
      i = end + 1;
    } else {
      const comma = raw.indexOf(",", i);
      value = (comma < 0 ? raw.slice(i) : raw.slice(i, comma)).trim();
      i = comma < 0 ? raw.length : comma + 1;
    }
    if (key) out[key] = value;
  }
  return out;
}

export function normalizeQualityLabel(raw: string | number | undefined, height?: number): string {
  if (typeof height === "number" && Number.isFinite(height) && height > 0) {
    if (height >= 2000) return "2160p";
    if (height >= 1400) return "1440p";
    if (height >= 1000) return "1080p";
    if (height >= 680) return "720p";
    if (height >= 450) return "480p";
    if (height >= 320) return "360p";
    return `${height}p`;
  }
  const str = String(raw ?? "").trim().toLowerCase();
  if (!str || str === "auto" || str === "default") return "auto";
  if (str === "4k" || str === "uhd" || str.includes("2160")) return "2160p";
  if (str === "2k" || str === "qhd" || str.includes("1440")) return "1440p";
  if (str === "fhd" || str.includes("1080")) return "1080p";
  if (str === "hd" || str.includes("720")) return "720p";
  if (str === "sd" || str.includes("480")) return "480p";
  const m = /(\d{3,4})p/.exec(str) ?? /^(\d{3,4})$/.exec(str);
  return m?.[1] ? `${m[1]}p` : "auto";
}

function normalizeAudioLang(raw: string | undefined): string {
  const low = (raw ?? "").trim().toLowerCase();
  if (!low) return "und";
  if (low.startsWith("ja") || low.startsWith("jpn") || low.includes("japan")) return "ja";
  if (low.startsWith("en") || low.startsWith("eng") || low.includes("english")) return "en";
  return low.slice(0, 2);
}

function simplifyCodec(codecs: string | undefined): string | undefined {
  if (!codecs) return undefined;
  const low = codecs.toLowerCase();
  if (low.includes("av01")) return "AV1";
  if (low.includes("hev1") || low.includes("hvc1")) return "HEVC";
  if (low.includes("avc1")) return "H.264";
  return undefined;
}

export function parseHlsMaster(body: string, baseUrl: string): ParsedHlsPlaylist {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const variants: HlsVariant[] = [];
  const audioTracks: HlsAudioTrack[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if ((attrs["TYPE"] ?? "").toUpperCase() === "AUDIO") {
        const name = attrs["NAME"] ?? attrs["LANGUAGE"] ?? "Audio";
        audioTracks.push({
          language: normalizeAudioLang(attrs["LANGUAGE"] ?? name),
          name,
          isDefault: (attrs["DEFAULT"] ?? "").toUpperCase() === "YES",
        });
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      let uri = "";
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = (lines[j] ?? "").trim();
        if (!next) continue;
        if (!next.startsWith("#")) {
          uri = next;
          i = j;
        }
        break;
      }
      if (!uri) continue;

      const bandwidth = Number.parseInt(attrs["AVERAGE-BANDWIDTH"] ?? attrs["BANDWIDTH"] ?? "0", 10);
      const resParts = (attrs["RESOLUTION"] ?? "").split("x");
      const width = Number.parseInt(resParts[0] ?? "0", 10);
      const height = Number.parseInt(resParts[1] ?? "0", 10);
      const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
      const safeHeight = Number.isFinite(height) && height > 0 ? height : 0;

      variants.push({
        url: resolveUrl(baseUrl, uri),
        bandwidth: Number.isFinite(bandwidth) && bandwidth > 0 ? bandwidth : 0,
        width: safeWidth,
        height: safeHeight,
        quality: normalizeQualityLabel(undefined, safeHeight),
        codecs: attrs["CODECS"] ?? null,
      });
    }
  }

  variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);

  const best = variants[0];
  return {
    isMaster: variants.length > 0,
    bestQuality: best ? best.quality : "auto",
    bestBitrateBps: best && best.bandwidth > 0 ? best.bandwidth : undefined,
    bestCodec: best ? simplifyCodec(best.codecs ?? undefined) : undefined,
    variants,
    audioTracks,
  };
}
