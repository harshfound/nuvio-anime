/**
 * Gotaku API-Seal & GotakuPlay Manifest Extractor (Pure-QuickJS)
 *
 * 1. Decrypts Gotaku `?k=11` sealed binary API responses:
 *    - `buf[0] === 0x0b`, `iv = buf[1..13]`, `ctAndTag = buf[13..]`
 *    - `HKDF-SHA256(rawKey, salt="", info="api-seal|v1", len=32)` -> AES-256-GCM -> zlib inflate -> JSON
 * 2. Extracts unencrypted HLS streams (`remoteSource`) from `gotakuplay.nl/embed/...`:
 *    - Encrypts `{ nonce, stamp, remote: true, ...(server===2 ? {server:2} : {}) }` with AES-256-GCM
 *    - Decrypts `manifestBase/<base64url(iv || ct || tag)>` via `HKDF-SHA256(gpKey, salt=nonce, info="manifest-resp|v1", len=32)`
 *    - Returns standard unencrypted HLS master playlist + releaseTag + expiresAtMs (zero custom headers needed for segments).
 */

import type { StreamPresentation } from "../../../vesper-sdk/sdk";
import { BROWSER_USER_AGENT, classifyHttpFailure, getHost, httpText } from "../../../vesper-sdk/src/lib/host";
import { createStreamSource, isValidHlsPlaylist, parseHlsMaster } from "../../../vesper-sdk/src/lib/media";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  getOrigin,
  hexToBytes,
  parseUrl,
  randomBytes,
  utf8ToBytes,
} from "../../../vesper-sdk/src/lib/net";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./index";

const GOTAKU_API_SEAL_KEY_HEX =
  "f50c25cdc4fb974c90aace7684388e5a64521117877bab8a342dff0f36902907";
const GOTAKUPLAY_MASTER_KEY_HEX =
  "458e5403c40a73332706df406193dd6b040a2ea97a6bb59b52b294a61006e6ef";

let cachedSealKeyB64: string | null = null;

/**
 * Decrypts a Gotaku `?k=11` sealed binary payload (passed as standard Base64).
 */
export async function decryptGotakuSealedJson<T>(sealedBase64: string): Promise<T> {
  const host = getHost();
  if (!host.crypto.hkdfSha256Base64 || !host.compress.inflateBase64ToUtf8) {
    throw new Error("Host bridge missing hkdfSha256Base64 or inflateBase64ToUtf8 for Gotaku seal");
  }

  const buf = base64ToBytes(sealedBase64);
  if (buf.length < 30 || buf[0] !== 0x0b) {
    throw new Error(`Unexpected Gotaku seal header byte 0x${(buf[0] ?? 0).toString(16)}`);
  }

  if (!cachedSealKeyB64) {
    const rawKeyB64 = bytesToBase64(hexToBytes(GOTAKU_API_SEAL_KEY_HEX));
    cachedSealKeyB64 = await host.crypto.hkdfSha256Base64(rawKeyB64, "", "api-seal|v1", 32);
  }

  const iv = buf.subarray(1, 13);
  const ctAndTag = buf.subarray(13);
  const plainB64 = await host.crypto.aesDecryptBase64(
    bytesToBase64(ctAndTag),
    cachedSealKeyB64,
    bytesToBase64(iv),
    "AES-GCM"
  );
  const jsonText = await host.compress.inflateBase64ToUtf8(plainB64);
  return JSON.parse(jsonText) as T;
}

interface GotakuPlayManifest {
  title?: string;
  remoteSource?: string;
  remoteExpiresAt?: number;
  source?: string;
}

export interface GotakuPlayExtractOptions extends ExtractorInput {
  serverIndex?: number;
  presentation?: StreamPresentation;
}

export const gotakuPlayExtractor: VideoExtractor = {
  id: "gotakuplay",
  name: "GotakuPlay HLS",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("gotakuplay.") || host.includes("gotaku.");
  },

  async extract(input: GotakuPlayExtractOptions): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const host = getHost();

    if (!host.crypto.aesEncryptBase64 || !host.crypto.hkdfSha256Base64) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Host bridge missing aesEncryptBase64 or hkdfSha256Base64 required by GotakuPlay",
        retryable: false,
      });
      return out;
    }

    const embedRes = await httpText(input.embedUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: input.referer,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    });

    if (!embedRes.ok || !embedRes.body) {
      const classified = classifyHttpFailure(embedRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: embedRes.status,
        elapsedMs: embedRes.elapsedMs,
        message: `GotakuPlay embed returned HTTP ${embedRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const manifestBase = embedRes.body.match(/data-manifest-base="([^"]+)"/i)?.[1]?.replace(/\/+$/, "");
    const manifestStamp = embedRes.body.match(/data-manifest-stamp="([^"]+)"/i)?.[1];
    if (!manifestBase || !manifestStamp) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "GotakuPlay embed missing data-manifest-base or data-manifest-stamp",
        retryable: false,
      });
      return out;
    }

    const embedOrigin = getOrigin(input.embedUrl) || "https://gotakuplay.nl";
    const gpKeyB64 = bytesToBase64(hexToBytes(GOTAKUPLAY_MASTER_KEY_HEX));
    const nonce = randomBytes(16);
    const iv = randomBytes(12);

    const payloadObj: Record<string, unknown> = {
      nonce: bytesToBase64Url(nonce),
      stamp: manifestStamp,
      remote: true,
    };
    if (input.serverIndex && input.serverIndex > 1) {
      payloadObj["server"] = input.serverIndex;
    }

    let manifestUrl = "";
    try {
      const ctB64 = await host.crypto.aesEncryptBase64(
        bytesToBase64(utf8ToBytes(JSON.stringify(payloadObj))),
        gpKeyB64,
        bytesToBase64(iv),
        "AES-GCM"
      );
      const ctBytes = base64ToBytes(ctB64);
      const tokenBuf = new Uint8Array(iv.length + ctBytes.length);
      tokenBuf.set(iv, 0);
      tokenBuf.set(ctBytes, iv.length);
      manifestUrl = `${manifestBase}/${bytesToBase64Url(tokenBuf)}`;
    } catch (err) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: `GotakuPlay token encryption failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      });
      return out;
    }

    const manRes = await httpText(manifestUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "*/*",
        Referer: `${embedOrigin}/`,
        Origin: embedOrigin,
      },
      timeoutMs: Math.min(timeoutMs, 7_000),
      cancelToken: input.cancelToken,
    });

    if (!manRes.ok || !manRes.body) {
      const classified = classifyHttpFailure(manRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: manifestUrl,
        httpStatus: manRes.status,
        elapsedMs: manRes.elapsedMs,
        message: `GotakuPlay manifest returned HTTP ${manRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let manifest: GotakuPlayManifest;
    try {
      const raw = base64UrlToBytes(manRes.body.trim());
      if (raw.length < 28) throw new Error("Manifest ciphertext too short");
      const rIv = raw.subarray(0, 12);
      const rCtTag = raw.subarray(12);
      const respKeyB64 = await host.crypto.hkdfSha256Base64(
        gpKeyB64,
        bytesToBase64(nonce),
        "manifest-resp|v1",
        32
      );
      const plain = await host.crypto.aesDecryptUtf8(
        bytesToBase64(rCtTag),
        respKeyB64,
        bytesToBase64(rIv),
        "AES-GCM"
      );
      manifest = JSON.parse(plain) as GotakuPlayManifest;
    } catch (err) {
      out.diagnostics.push({
        code: "KEY_EXPIRED",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: manifestUrl,
        message: `GotakuPlay manifest decryption failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      });
      return out;
    }

    const streamUrl = (manifest.remoteSource || "").trim();
    if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) {
      out.diagnostics.push({
        code: "NO_SERVERS",
        severity: "warn",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: manifestUrl,
        message: "GotakuPlay manifest did not provide an unencrypted remoteSource URL",
        retryable: false,
      });
      return out;
    }

    // Verify master playlist & discover resolution/bitrate/codec (remoteSource requires no custom Referer!)
    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
    };

    let quality = "auto";
    let bitrate: number | undefined;
    let codec: string | undefined;
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    const m3u8Res = await httpText(streamUrl, {
      headers: streamHeaders,
      timeoutMs: Math.min(timeoutMs, 6_000),
      cancelToken: input.cancelToken,
    });
    if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
      const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || streamUrl);
      quality = parsed.bestQuality;
      bitrate = parsed.bestBitrate;
      codec = parsed.bestCodec;
      if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
    } else if (!m3u8Res.ok) {
      const classified = classifyHttpFailure(m3u8Res);
      out.diagnostics.push({
        code: m3u8Res.status === 403 || m3u8Res.status === 404 ? "SEGMENT_BLOCKED" : classified.code,
        severity: "error",
        stage: "playlist",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: streamUrl,
        httpStatus: m3u8Res.status,
        elapsedMs: m3u8Res.elapsedMs,
        message: `GotakuPlay remoteSource playlist returned HTTP ${m3u8Res.status}`,
        retryable: classified.retryable,
      });
      return out;
    }

    const presentation: StreamPresentation =
      input.presentation ??
      (input.subType === "hard" ? "hardsub" : input.category === "dub" ? "dub" : "softsub");

    out.sources.push(
      createStreamSource({
        url: streamUrl,
        format: "hls",
        quality,
        codec,
        bitrate,
        releaseTag: manifest.title?.trim() || undefined,
        extensionId: input.extensionId,
        providerAlias: input.providerAlias || "GotakuPlay",
        server: input.server,
        category: input.category,
        subType: input.subType,
        presentation,
        audioLangs: presentation === "dub" ? ["en"] : ["ja"],
        burnedInSubLang: presentation === "hardsub" ? "en" : undefined,
        headers: streamHeaders,
        audioTracks,
        expiresAtMs:
          typeof manifest.remoteExpiresAt === "number" && manifest.remoteExpiresAt > 0
            ? manifest.remoteExpiresAt * 1000
            : undefined,
        latencyMs: Date.now() - startedAt,
        serverBonus: input.serverBonus,
      })
    );

    // Note: GotakuPlay's `captions[].src` tracks are AES-CTR encrypted binary blobs for its web player,
    // so we intentionally do NOT emit undecryptable caption blobs as broken Media3 subtitle tracks.
    return out;
  },
};
