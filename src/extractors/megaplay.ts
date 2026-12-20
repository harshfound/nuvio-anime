/**
 * Fast MegaPlay / VidTube extractor for modern Nuvio QuickJS runtime.
 *
 * Optimizations:
 * - Bounded lazy LRU cache for AES-256-CBC keys (zero top-level side effects).
 * - Skips embed HTML fetch whenever `epId` is already present in `embedUrl`.
 * - Tries cached/known AES key first (0ms); fetches player JS only on decrypt failure.
 * - Normalizes subtitles via canonical `normalizeSubtitles` (full human names, no truncation).
 */

import { createLruCache } from "../core/cache";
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
import { normalizeSubtitles } from "../core/subtitles";
import type { AudioMode, Budget, StreamCandidate, SubMode } from "../core/types";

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
  readonly durationMinutes?: number | null;
  readonly isTvSeries?: boolean;
}

const FALLBACK_KEYS: MegaPlayKeys = { key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" };
const keyCache = createLruCache<MegaPlayKeys>(20, 30 * 60_000);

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

function parseKeys(scriptBody: string): MegaPlayKeys | null {
  const k =
    /SOURCE_ENC_KEY\s*=\s*["']([^"']+)["']/.exec(scriptBody)?.[1] ??
    /TRUST_AES_KEY["']\s*\]\s*,\s*["']([^"']+)["']/.exec(scriptBody)?.[1];
  const v =
    /SOURCE_ENC_IV\s*=\s*["']([^"']+)["']/.exec(scriptBody)?.[1] ??
    /TRUST_AES_IV["']\s*\]\s*,\s*["']([^"']+)["']/.exec(scriptBody)?.[1];
  return k && v ? { key: k, iv: v } : null;
}

async function fetchFreshKeys(
  embedHtml: string | null,
  embedOrigin: string,
  embedUrl: string,
  budget: Budget
): Promise<MegaPlayKeys | null> {
  if (embedHtml) {
    const inline = parseKeys(embedHtml);
    if (inline) {
      keyCache.set(embedOrigin, inline);
      return inline;
    }
  }
  const e1 = embedHtml ? /<script[^>]+src=["']([^"']*e1-player[^"']*\.js[^"']*)["']/i.exec(embedHtml)?.[1] : undefined;
  const nc = embedHtml ? /<script[^>]+src=["']([^"']*newclient[^"']*\.js[^"']*)["']/i.exec(embedHtml)?.[1] : undefined;
  const urls = [
    e1 ? resolveUrl(embedUrl, e1) : `${embedOrigin}/assets/e1-player.min.js`,
    nc ? resolveUrl(embedUrl, nc) : `${embedOrigin}/lib/newclient.min.js`,
    "https://megaplay.buzz/lib/e1-player.min.js",
  ];
  for (const scriptUrl of urls) {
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
    const parsed = parseKeys(res.value.text);
    if (parsed) {
      keyCache.set(embedOrigin, parsed);
      return parsed;
    }
  }
  return null;
}

function extractFileWithKeys(payload: MegaPlaySourcesPayload, keys: MegaPlayKeys): string | null {
  if (typeof payload.enc === "string" && payload.enc.length > 0) {
    try {
      const parsed: unknown = JSON.parse(decryptAes256CbcUtf8(payload.enc, keys.key, keys.iv));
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
      debugLog("megaplay", "AES decrypt miss", cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }
  if (Array.isArray(payload.sources)) {
    const first = payload.sources[0];
    return typeof first?.file === "string" ? first.file.trim() : null;
  }
  if (payload.sources && typeof payload.sources === "object" && "file" in payload.sources) {
    return typeof payload.sources.file === "string" ? payload.sources.file.trim() : null;
  }
  return null;
}

export async function extractMegaPlay(input: MegaPlayExtractInput): Promise<StreamCandidate | null> {
  const startedAtMs = Date.now();
  const embedOrigin = getOrigin(input.embedUrl);
  if (!embedOrigin) return null;

  let embedHtml: string | null = null;
  let epId = /\/stream\/s-\d+\/(\d+)/i.exec(input.embedUrl)?.[1] ?? null;

  // Fast path: skip embed HTML fetch entirely when epId is already in URL
  if (!epId) {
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
    embedHtml = embedRes.value.text;
    epId = /data-id="(\d+)"/i.exec(embedHtml)?.[1] ?? null;
  }
  if (!epId) return null;

  const sParam = getQueryParam(input.embedUrl, "s");
  const reqHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    Referer: input.embedUrl,
  };

  let srcRes = await fetchJson<MegaPlaySourcesPayload>(
    `${embedOrigin}/stream/getSources?id=${encodeURIComponent(epId)}${sParam ? `&s=${encodeURIComponent(sParam)}` : ""}`,
    { headers: reqHeaders, budget: input.budget, minRemainingMs: 1_000, maxBytes: 128_000 }
  );
  if (!srcRes.ok) {
    srcRes = await fetchJson<MegaPlaySourcesPayload>(
      `${embedOrigin}/stream/getSourcesNew?id=${encodeURIComponent(epId)}&s=${encodeURIComponent(sParam || "tcdn")}`,
      { headers: reqHeaders, budget: input.budget, minRemainingMs: 1_000, maxBytes: 128_000 }
    );
  }
  if (!srcRes.ok) return null;

  const payload = srcRes.value;
  // Key-first fast path: try cached or known key (0ms) before fetching player JS
  const primaryKeys = keyCache.get(embedOrigin) ?? FALLBACK_KEYS;
  let streamFile = extractFileWithKeys(payload, primaryKeys);

  if (!streamFile && typeof payload.enc === "string" && payload.enc.length > 0) {
    if (!embedHtml) {
      const htmlRes = await fetchText(input.embedUrl, {
        headers: { "User-Agent": BROWSER_USER_AGENT, Referer: input.referer },
        budget: input.budget,
        minRemainingMs: 1_000,
        maxBytes: 256_000,
      });
      if (htmlRes.ok) embedHtml = htmlRes.value.text;
    }
    const freshKeys = await fetchFreshKeys(embedHtml, embedOrigin, input.embedUrl, input.budget);
    if (freshKeys) {
      streamFile = extractFileWithKeys(payload, freshKeys);
    }
  }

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
    if (!plRes.ok || !isValidHlsPlaylist(plRes.value.text)) return null;
    const parsed = parseHlsMaster(plRes.value.text, plRes.value.url || streamFile);
    quality = parsed.bestQuality;
    codec = parsed.bestCodec;
    bitrateBps = parsed.bestBitrateBps;
  }

  const subtitles = normalizeSubtitles(
    payload.tracks?.map((t) => ({ url: t.file ?? "", label: t.label, kind: t.kind }))
  );
  const effectiveSubMode: SubMode =
    subtitles.length > 0 ? "soft" : input.audio === "dub" || input.audio === "raw" ? "none" : input.subMode;

  return {
    providerName: input.providerName,
    server: input.server,
    url: streamFile,
    format: isHls ? "hls" : "mp4",
    quality,
    codec,
    bitrateBps,
    durationMinutes: input.durationMinutes,
    isTvSeries: input.isTvSeries,
    audio: input.audio,
    subMode: effectiveSubMode,
    headers: streamHeaders,
    latencyMs: Date.now() - startedAtMs,
    ...(subtitles.length > 0 ? { subtitles } : {}),
  };
}
