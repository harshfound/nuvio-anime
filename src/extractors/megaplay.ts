/**
 * Fast MegaPlay / VidTube extractor for modern Nuvio QuickJS runtime.
 * Fixes `/videojs/` real `data-id` fetch, generalizes `fetch\d*.nexabloom.top` rewrite,
 * and preserves valid decrypted streams on transient HLS probe timeouts.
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
import { hasDualAudioTracks } from "../core/stream-builder";
import { normalizeSubtitles } from "../core/subtitles";
import type { AudioMode, Budget, StreamCandidate, SubMode } from "../core/types";

interface Keys { readonly key: string; readonly iv: string; }
interface SourcesResp {
  readonly sources?: { readonly file?: string } | readonly { readonly file?: string }[];
  readonly enc?: string;
  readonly tracks?: readonly { readonly file?: string; readonly label?: string; readonly kind?: string }[];
}

export interface MegaPlayExtractInput {
  readonly embedUrl: string;
  readonly referer: string;
  readonly providerName: string;
  readonly server: string;
  readonly audio: AudioMode;
  readonly subMode: SubMode;
  readonly budget: Budget;
  readonly preferredSubLang?: string;
  readonly durationMinutes?: number | null;
  readonly isTvSeries?: boolean;
}

const FB_KEYS: Keys = { key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" };
const keyCache = createLruCache<Keys>(20, 30 * 60_000);

export function canHandleMegaPlay(u: string): boolean {
  const h = parseUrlParts(u)?.host ?? "";
  return h.includes("megaplay.buzz") || h.includes("vidtube.site") || h.includes("megaplay.") || h.includes("rapid-cloud") || u.includes("/stream/s-");
}

function parseKeys(js: string): Keys | null {
  const key = /SOURCE_ENC_KEY\s*=\s*["']([^"']+)["']/.exec(js)?.[1] ?? /TRUST_AES_KEY["']\s*\]\s*,\s*["']([^"']+)["']/.exec(js)?.[1];
  const iv = /SOURCE_ENC_IV\s*=\s*["']([^"']+)["']/.exec(js)?.[1] ?? /TRUST_AES_IV["']\s*\]\s*,\s*["']([^"']+)["']/.exec(js)?.[1];
  return key && iv ? { key, iv } : null;
}

async function freshKeys(html: string | null, orig: string, url: string, b: Budget): Promise<Keys | null> {
  const inl = html ? parseKeys(html) : null;
  if (inl) { keyCache.set(orig, inl); return inl; }
  const e1 = html ? /<script[^>]+src=["']([^"']*e1-player[^"']*\.js[^"']*)["']/i.exec(html)?.[1] : undefined;
  const nc = html ? /<script[^>]+src=["']([^"']*newclient[^"']*\.js[^"']*)["']/i.exec(html)?.[1] : undefined;
  const list = [
    e1 ? resolveUrl(url, e1) : `${orig}/assets/e1-player.min.js`,
    nc ? resolveUrl(url, nc) : `${orig}/lib/newclient.min.js`,
    "https://megaplay.buzz/lib/e1-player.min.js",
  ];
  for (const s of list) {
    const r = await fetchText(s, { headers: { "User-Agent": BROWSER_USER_AGENT, Referer: url }, budget: b, minRemainingMs: 900, maxBytes: 512_000 });
    if (!r.ok) { if (r.error.code === "CF_BLOCKED") break; continue; }
    const k = parseKeys(r.value.text);
    if (k) { keyCache.set(orig, k); return k; }
  }
  return null;
}

function decryptFile(p: SourcesResp, k: Keys): string | null {
  if (typeof p.enc === "string" && p.enc) {
    try {
      const v: unknown = JSON.parse(decryptAes256CbcUtf8(p.enc, k.key, k.iv));
      const o: unknown = Array.isArray(v) ? v[0] : v;
      return o && typeof o === "object" && typeof (o as { file?: unknown }).file === "string"
        ? (o as { file: string }).file.trim()
        : null;
    } catch (e) {
      debugLog("mp", "decrypt", e instanceof Error ? e.message : String(e));
      return null;
    }
  }
  const s = Array.isArray(p.sources) ? p.sources[0] : p.sources;
  return s && typeof s === "object" && typeof s.file === "string" ? s.file.trim() : null;
}

export async function extractMegaPlay(inp: MegaPlayExtractInput): Promise<StreamCandidate | null> {
  const t0 = Date.now();
  const orig = getOrigin(inp.embedUrl);
  if (!orig) return null;

  let html: string | null = null;
  let epId = !/\/videojs\//i.test(inp.embedUrl)
    ? /\/stream\/s-\d+\/(\d+)/i.exec(inp.embedUrl)?.[1] ?? null
    : null;

  if (!epId) {
    const r = await fetchText(inp.embedUrl, {
      headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "text/html,application/xhtml+xml,*/*;q=0.8", Referer: inp.referer },
      budget: inp.budget, minRemainingMs: 1_100, maxBytes: 256_000,
    });
    if (!r.ok) { debugLog("mp", r.error.code, r.error.message); return null; }
    html = r.value.text;
    epId = /data-id=["'](\d+)["']/i.exec(html)?.[1] ?? null;
  }
  if (!epId) return null;

  const sp = getQueryParam(inp.embedUrl, "s");
  const hdr: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    Referer: inp.embedUrl,
  };
  let sr = await fetchJson<SourcesResp>(
    `${orig}/stream/getSources?id=${encodeURIComponent(epId)}${sp ? `&s=${encodeURIComponent(sp)}` : ""}`,
    { headers: hdr, budget: inp.budget, minRemainingMs: 900, maxBytes: 128_000 }
  );
  if (!sr.ok && sr.error.code !== "CF_BLOCKED") {
    sr = await fetchJson<SourcesResp>(
      `${orig}/stream/getSourcesNew?id=${encodeURIComponent(epId)}&s=${encodeURIComponent(sp || "tcdn")}`,
      { headers: hdr, budget: inp.budget, minRemainingMs: 900, maxBytes: 128_000 }
    );
  }
  if (!sr.ok) return null;

  const p = sr.value;
  let file = decryptFile(p, keyCache.get(orig) ?? FB_KEYS);
  if (!file && typeof p.enc === "string" && p.enc) {
    if (!html) {
      const hr = await fetchText(inp.embedUrl, {
        headers: { "User-Agent": BROWSER_USER_AGENT, Referer: inp.referer },
        budget: inp.budget, minRemainingMs: 900, maxBytes: 256_000,
      });
      if (hr.ok) html = hr.value.text;
    }
    const fk = await freshKeys(html, orig, inp.embedUrl, inp.budget);
    if (fk) file = decryptFile(p, fk);
  }
  if (!file || !isHttpUrl(file)) return null;
  file = file.replace(/fetch\d*\.nexabloom\.top/i, "ncdn.imgnex.top");

  const sh: Record<string, string> = { "User-Agent": BROWSER_USER_AGENT, Referer: `${orig}/`, Origin: orig };
  const isHls = file.includes(".m3u8") || !/\.(?:mp4|mkv|webm)(?:[?#]|$)/i.test(file);
  let quality = "auto";
  let codec: string | undefined;
  let bitrateBps: number | undefined;
  let audio: AudioMode = inp.audio;

  if (isHls) {
    const pr = await fetchText(file, { headers: sh, budget: inp.budget, minRemainingMs: 700, maxBytes: 256_000 });
    if (pr.ok) {
      if (!isValidHlsPlaylist(pr.value.text)) return null;
      const m = parseHlsMaster(pr.value.text, pr.value.url || file);
      quality = m.bestQuality;
      codec = m.bestCodec;
      bitrateBps = m.bestBitrateBps;
      if (hasDualAudioTracks(m.audioTracks)) audio = "dual";
    } else if (
      pr.error.code === "CF_BLOCKED" ||
      pr.error.status === 403 ||
      pr.error.status === 404 ||
      pr.error.status === 410
    ) {
      debugLog("mp", pr.error.code, pr.error.message);
      return null;
    }
  }

  const subs = normalizeSubtitles(
    p.tracks?.map((t) => ({ url: t.file ?? "", label: t.label, kind: t.kind })),
    inp.preferredSubLang
  );
  const subMode: SubMode = subs.length > 0 ? "soft" : audio === "dub" || audio === "raw" ? "none" : inp.subMode;
  return {
    providerName: inp.providerName,
    server: inp.server,
    url: file,
    format: isHls ? "hls" : "mp4",
    quality,
    codec,
    bitrateBps,
    durationMinutes: inp.durationMinutes,
    isTvSeries: inp.isTvSeries,
    audio,
    subMode,
    headers: sh,
    latencyMs: Date.now() - t0,
    ...(subs.length > 0 ? { subtitles: subs } : {}),
  };
}
