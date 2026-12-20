/**
 * MegaPlay / VidTube extractor for modern Nuvio QuickJS runtime.
 *
 * - Zero shared mutable cross-request key cache.
 * - Pure-JS AES-256-CBC decryption via `src/core/crypto-aes.ts`.
 * - Live HLS master verification and thumbnail VTT filtering.
 */

import { decryptAes256CbcUtf8 } from "../core/crypto-aes";
import { isValidHlsPlaylist, parseHlsMaster } from "../core/hls-parser";
import {
  BROWSER_USER_AGENT,
  debugLog,
  fetchJson,
  fetchText,
  getOrigin,
  getQueryParam,
  isHttpUrl,
  parseUrlParts,
  resolveUrl,
} from "../core/http";
import type { AudioMode, Budget, NuvioSubtitle, StreamCandidate, SubMode } from "../core/types";

interface MegaPlayKeys {
  readonly key: string;
  readonly iv: string;
}

interface MegaPlaySourcesPayload {
  readonly sources?: { readonly file?: string } | readonly { readonly file?: string }[];
  readonly enc?: string;
  readonly tracks?: readonly {
    readonly file?: string;
    readonly label?: string;
    readonly kind?: string;
  }[];
}

export interface MegaPlayExtractInput {
  readonly embedUrl: string;
  readonly referer: string;
  readonly providerName: string;
  readonly server: string;
  readonly audio: AudioMode;
  readonly subMode: SubMode;
  readonly budget: Budget;
}

const FALLBACK_KEYS: MegaPlayKeys = { key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" };

export function canHandleMegaPlay(embedUrl: string): boolean {
  const host = parseUrlParts(embedUrl)?.host ?? "";
  return (
    host.includes("megaplay.buzz") ||
    host.includes("vidtube.site") ||
    host.includes("megaplay.") ||
    host.includes("rapid-cloud") ||
    embedUrl.includes("/stream/s-")
  );
}

function parseKeysFromScript(scriptBody: string): MegaPlayKeys | null {
  const keyMatch =
    /SOURCE_ENC_KEY\s*=\s*"([^"]+)"/.exec(scriptBody) ??
    /SOURCE_ENC_KEY\s*=\s*'([^']+)'/.exec(scriptBody) ??
    /TRUST_AES_KEY["']\s*\]\s*,\s*"([^"]+)"/.exec(scriptBody) ??
    /TRUST_AES_KEY["']\s*\]\s*,\s*'([^']+)'/.exec(scriptBody);
  const ivMatch =
    /SOURCE_ENC_IV\s*=\s*"([^"]+)"/.exec(scriptBody) ??
    /SOURCE_ENC_IV\s*=\s*'([^']+)'/.exec(scriptBody) ??
    /TRUST_AES_IV["']\s*\]\s*,\s*"([^"]+)"/.exec(scriptBody) ??
    /TRUST_AES_IV["']\s*\]\s*,\s*'([^']+)'/.exec(scriptBody);
  if (!keyMatch?.[1] || !ivMatch?.[1]) return null;
  return { key: keyMatch[1], iv: ivMatch[1] };
}

async function loadMegaPlayKeys(
  embedHtml: string,
  embedOrigin: string,
  embedUrl: string,
  budget: Budget
): Promise<MegaPlayKeys> {
  const inline = parseKeysFromScript(embedHtml);
  if (inline) return inline;

  const e1Match = /<script[^>]+src=["']([^"']*e1-player[^"']*\.js[^"']*)["']/i.exec(embedHtml);
  const newClientMatch = /<script[^>]+src=["']([^"']*newclient[^"']*\.js[^"']*)["']/i.exec(embedHtml);

  const candidates = [
    e1Match?.[1] ? resolveUrl(embedUrl, e1Match[1]) : `${embedOrigin}/assets/e1-player.min.js`,
    newClientMatch?.[1] ? resolveUrl(embedUrl, newClientMatch[1]) : `${embedOrigin}/lib/newclient.min.js`,
    "https://megaplay.buzz/lib/e1-player.min.js",
  ];

  for (const scriptUrl of candidates) {
    const res = await fetchText(scriptUrl, {
      headers: { "User-Agent": BROWSER_USER_AGENT, Referer: embedUrl },
      budget,
      minRemainingMs: 1_000,
      maxBytes: 512_000,
    });
    if (!res.ok) {
      if (res.error.code === "CF_BLOCKED") break;
      continue;
    }
    const parsed = parseKeysFromScript(res.value.text);
    if (parsed) return parsed;
  }

  return FALLBACK_KEYS;
}

function collectSubtitles(tracks: MegaPlaySourcesPayload["tracks"]): NuvioSubtitle[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const out: NuvioSubtitle[] = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const t = tracks[i];
    if (!t) continue;
    const url = (t.file ?? "").trim();
    if (!isHttpUrl(url)) continue;
    const kind = (t.kind ?? "").toLowerCase();
    const label = (t.label ?? "en").trim().toLowerCase();
    if (kind === "thumbnails" || label.includes("thumb") || /thumbnails?\.vtt|\/preview\//i.test(url)) {
      continue;
    }
    out.push({
      id: `mp-${label.slice(0, 6) || "en"}-${i + 1}`,
      url,
      lang: label.slice(0, 8) || "en",
    });
  }
  return out.sort((a, b) => {
    const aEn = a.lang.startsWith("en") ? 0 : 1;
    const bEn = b.lang.startsWith("en") ? 0 : 1;
    return aEn - bEn;
  });
}

function extractStreamFile(payload: MegaPlaySourcesPayload, keys: MegaPlayKeys): string | null {
  if (typeof payload.enc === "string" && payload.enc.length > 0) {
    try {
      const decrypted = decryptAes256CbcUtf8(payload.enc, keys.key, keys.iv);
      const parsed: unknown = JSON.parse(decrypted);
      if (Array.isArray(parsed)) {
        const first: unknown = parsed[0];
        if (first && typeof first === "object" && typeof (first as { file?: unknown }).file === "string") {
          return (first as { file: string }).file.trim();
        }
      } else if (parsed && typeof parsed === "object" && typeof (parsed as { file?: unknown }).file === "string") {
        return (parsed as { file: string }).file.trim();
      }
      return null;
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      debugLog("megaplay", "AES-256-CBC decrypt failed", msg);
      return null;
    }
  }
  if (Array.isArray(payload.sources)) {
    const first = payload.sources[0];
    return typeof first?.file === "string" ? first.file.trim() : null;
  }
  if (
    payload.sources &&
    typeof payload.sources === "object" &&
    !Array.isArray(payload.sources) &&
    "file" in payload.sources &&
    typeof payload.sources.file === "string"
  ) {
    return payload.sources.file.trim();
  }
  return null;
}

export async function extractMegaPlay(input: MegaPlayExtractInput): Promise<StreamCandidate | null> {
  const startedAtMs = Date.now();
  const embedOrigin = getOrigin(input.embedUrl);
  if (!embedOrigin) return null;

  const embedRes = await fetchText(input.embedUrl, {
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      Referer: input.referer,
    },
    budget: input.budget,
    minRemainingMs: 1_200,
    maxBytes: 256_000,
  });
  if (!embedRes.ok) {
    debugLog("megaplay", `Embed failed (${embedRes.error.code})`, embedRes.error.message);
    return null;
  }

  const epId =
    /data-id="(\d+)"/i.exec(embedRes.value.text)?.[1] ??
    /\/stream\/s-\d+\/(\d+)/i.exec(input.embedUrl)?.[1] ??
    null;
  if (!epId) {
    debugLog("megaplay", "Missing data-id in embed HTML");
    return null;
  }

  const sParam = getQueryParam(input.embedUrl, "s");
  const suffix = sParam ? `&s=${encodeURIComponent(sParam)}` : "";
  const reqHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    Referer: input.embedUrl,
  };

  const [keysSettled, srcSettled] = await Promise.allSettled([
    loadMegaPlayKeys(embedRes.value.text, embedOrigin, input.embedUrl, input.budget),
    fetchJson<MegaPlaySourcesPayload>(
      `${embedOrigin}/stream/getSources?id=${encodeURIComponent(epId)}${suffix}`,
      { headers: reqHeaders, budget: input.budget, minRemainingMs: 1_000, maxBytes: 128_000 }
    ),
  ]);

  let payload: MegaPlaySourcesPayload | null =
    srcSettled.status === "fulfilled" && srcSettled.value.ok ? srcSettled.value.value : null;

  if (!payload) {
    const fallbackRes = await fetchJson<MegaPlaySourcesPayload>(
      `${embedOrigin}/stream/getSourcesNew?id=${encodeURIComponent(epId)}&s=${encodeURIComponent(sParam || "tcdn")}`,
      { headers: reqHeaders, budget: input.budget, minRemainingMs: 1_000, maxBytes: 128_000 }
    );
    if (!fallbackRes.ok) {
      debugLog("megaplay", `getSources failed (${fallbackRes.error.code})`, fallbackRes.error.message);
      return null;
    }
    payload = fallbackRes.value;
  }

  const keys = keysSettled.status === "fulfilled" ? keysSettled.value : FALLBACK_KEYS;
  let streamFile = extractStreamFile(payload, keys);
  if (!streamFile || !isHttpUrl(streamFile)) return null;

  if (streamFile.includes("fetch.nexabloom.top")) {
    streamFile = streamFile.replace("fetch.nexabloom.top", "ncdn.imgnex.top");
  }

  const streamHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${embedOrigin}/`,
    Origin: embedOrigin,
  };

  const isHls = streamFile.includes(".m3u8") || !/\.(?:mp4|mkv|webm)(?:[?#]|$)/i.test(streamFile);
  let quality = "auto";
  let codec: string | undefined;
  let bitrateBps: number | undefined;

  if (isHls) {
    const plRes = await fetchText(streamFile, {
      headers: streamHeaders,
      budget: input.budget,
      minRemainingMs: 800,
      maxBytes: 256_000,
    });
    if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) {
      if (!plRes.ok) {
        debugLog("megaplay", `Playlist failed (${plRes.error.code})`, plRes.error.message);
      }
      return null;
    }
    const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || streamFile);
    quality = parsed.bestQuality;
    codec = parsed.bestCodec;
    bitrateBps = parsed.bestBitrateBps;
  }

  const subtitles = collectSubtitles(payload.tracks);
  const effectiveSubMode: SubMode =
    subtitles.length > 0
      ? "soft"
      : input.audio === "dub" || input.audio === "raw"
        ? "none"
        : input.subMode;

  return {
    providerName: input.providerName,
    server: input.server,
    url: streamFile,
    format: isHls ? "hls" : "mp4",
    quality,
    codec,
    bitrateBps,
    audio: input.audio,
    subMode: effectiveSubMode,
    ...(input.audio === "sub" && effectiveSubMode === "hard" ? { subLang: "en" } : {}),
    headers: streamHeaders,
    latencyMs: Date.now() - startedAtMs,
    ...(subtitles.length > 0 ? { subtitles } : {}),
  };
}
