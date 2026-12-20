import type { DiagnosticEvent, SubtitleTrack } from "../../../vesper-sdk/sdk";
import {
  BROWSER_USER_AGENT,
  classifyHttpFailure,
  getCachedJson,
  getHost,
  httpText,
  setCachedJson,
} from "../../../vesper-sdk/src/lib/host";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../vesper-sdk/src/lib/media";
import { base64UrlToBytes, bytesToBase64, getOrigin, getQueryParam, padUtf8ToBytes, parseUrl, resolveUrl } from "../../../vesper-sdk/src/lib/net";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./index";

interface MegaPlayKeys {
  key: string;
  iv: string;
}

const KEY_CACHE_TTL_MS = 30 * 60_000;
const FALLBACK_KEYS: MegaPlayKeys = { key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" };

function parseKeysFromScript(scriptBody: string): MegaPlayKeys | null {
  // Double-quoted pattern first because SOURCE_ENC_IV / TRUST_AES_IV often contains a literal single quote.
  const keyMatch =
    scriptBody.match(/SOURCE_ENC_KEY\s*=\s*"([^"]+)"/) ||
    scriptBody.match(/SOURCE_ENC_KEY\s*=\s*'([^']+)'/) ||
    scriptBody.match(/TRUST_AES_KEY["']\s*\]\s*,\s*"([^"]+)"/) ||
    scriptBody.match(/TRUST_AES_KEY["']\s*\]\s*,\s*'([^']+)'/);
  const ivMatch =
    scriptBody.match(/SOURCE_ENC_IV\s*=\s*"([^"]+)"/) ||
    scriptBody.match(/SOURCE_ENC_IV\s*=\s*'([^']+)'/) ||
    scriptBody.match(/TRUST_AES_IV["']\s*\]\s*,\s*"([^"]+)"/) ||
    scriptBody.match(/TRUST_AES_IV["']\s*\]\s*,\s*'([^']+)'/);
  if (!keyMatch?.[1] || !ivMatch?.[1]) return null;
  return { key: keyMatch[1], iv: ivMatch[1] };
}

async function fetchKeysFromScriptUrl(
  scriptUrl: string,
  embedUrl: string,
  timeoutMs: number,
  cancelToken?: string
): Promise<MegaPlayKeys | null> {
  const cacheKey = `megaplay:keys:${scriptUrl}`;
  const cached = await getCachedJson<MegaPlayKeys>(cacheKey);
  if (cached?.key && cached?.iv) return cached;

  const res = await httpText(scriptUrl, {
    headers: { "User-Agent": BROWSER_USER_AGENT, Referer: embedUrl },
    timeoutMs,
    cancelToken,
  });
  if (!res.ok || !res.body) return null;

  const parsed = parseKeysFromScript(res.body);
  if (parsed) await setCachedJson(cacheKey, parsed, KEY_CACHE_TTL_MS);
  return parsed;
}

async function loadMegaPlayKeys(
  embedHtml: string,
  embedOrigin: string,
  embedUrl: string,
  timeoutMs: number,
  cancelToken?: string
): Promise<MegaPlayKeys | null> {
  const inline = parseKeysFromScript(embedHtml);
  if (inline) return inline;

  const e1Match = embedHtml.match(/<script[^>]+src=["']([^"']*e1-player[^"']*\.js[^"']*)["']/i);
  const newClientMatch = embedHtml.match(/<script[^>]+src=["']([^"']*newclient[^"']*\.js[^"']*)["']/i);

  const candidates = [
    e1Match?.[1] ? resolveUrl(embedUrl, e1Match[1]) : `${embedOrigin}/assets/e1-player.min.js`,
    newClientMatch?.[1] ? resolveUrl(embedUrl, newClientMatch[1]) : `${embedOrigin}/lib/newclient.min.js`,
    "https://megaplay.buzz/lib/e1-player.min.js",
  ];

  for (const scriptUrl of candidates) {
    const parsed = await fetchKeysFromScriptUrl(scriptUrl, embedUrl, timeoutMs, cancelToken);
    if (parsed) return parsed;
  }
  return null;
}

interface MegaPlaySourcesPayload {
  sources?: { file?: string } | Array<{ file?: string }>;
  enc?: string;
  tracks?: Array<{ file?: string; label?: string; kind?: string; default?: boolean }>;
  intro?: { start?: number; end?: number };
  outro?: { start?: number; end?: number };
}

export const megaPlayExtractor: VideoExtractor = {
  id: "megaplay",
  name: "MegaPlay / VidTube",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return (
      host.includes("megaplay.buzz") ||
      host.includes("vidtube.site") ||
      host.includes("megaplay.") ||
      host.includes("rapid-cloud") ||
      embedUrl.includes("/stream/s-")
    );
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const embedOrigin = getOrigin(input.embedUrl);
    if (!embedOrigin) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Invalid MegaPlay embed URL",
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
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: embedRes.status,
        elapsedMs: embedRes.elapsedMs,
        message: `MegaPlay embed returned HTTP ${embedRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const epId =
      embedRes.body.match(/data-id="(\d+)"/i)?.[1] ||
      input.embedUrl.match(/\/stream\/s-\d+\/(\d+)/i)?.[1];
    if (!epId) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Unable to parse episode data-id from MegaPlay embed page",
        retryable: false,
      });
      return out;
    }

    const sParam = getQueryParam(input.embedUrl, "s");
    const suffix = sParam ? `&s=${encodeURIComponent(sParam)}` : "";
    const reqHeaders = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      Referer: input.embedUrl,
    };

    const [keys, primarySourcesRes] = await Promise.all([
      loadMegaPlayKeys(embedRes.body, embedOrigin, input.embedUrl, timeoutMs, input.cancelToken),
      httpText(`${embedOrigin}/stream/getSources?id=${encodeURIComponent(epId)}${suffix}`, {
        headers: reqHeaders,
        timeoutMs,
        cancelToken: input.cancelToken,
      }),
    ]);

    let sourcesUrl = `${embedOrigin}/stream/getSources?id=${encodeURIComponent(epId)}${suffix}`;
    let sourcesRes = primarySourcesRes;
    if (!sourcesRes.ok || !sourcesRes.body) {
      sourcesUrl = `${embedOrigin}/stream/getSourcesNew?id=${encodeURIComponent(epId)}&s=${encodeURIComponent(sParam || "tcdn")}`;
      sourcesRes = await httpText(sourcesUrl, { headers: reqHeaders, timeoutMs, cancelToken: input.cancelToken });
    }

    if (!sourcesRes.ok || !sourcesRes.body) {
      const classified = classifyHttpFailure(sourcesRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        httpStatus: sourcesRes.status,
        elapsedMs: sourcesRes.elapsedMs,
        message: `MegaPlay getSources failed with HTTP ${sourcesRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let payload: MegaPlaySourcesPayload;
    try {
      payload = JSON.parse(sourcesRes.body) as MegaPlaySourcesPayload;
    } catch {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        message: "MegaPlay getSources returned non-JSON payload",
        retryable: false,
      });
      return out;
    }

    let streamFile = "";
    if (payload.enc) {
      const effectiveKeys = keys ?? FALLBACK_KEYS;
      try {
        const decrypted = await getHost().crypto.aesDecryptUtf8(
          bytesToBase64(base64UrlToBytes(payload.enc)),
          bytesToBase64(padUtf8ToBytes(effectiveKeys.key, 32)),
          bytesToBase64(padUtf8ToBytes(effectiveKeys.iv, 16)),
          "AES-CBC"
        );
        const parsed = JSON.parse(decrypted) as { file?: string } | Array<{ file?: string }>;
        streamFile = Array.isArray(parsed) ? (parsed[0]?.file ?? "") : (parsed.file ?? "");
      } catch (err) {
        out.diagnostics.push({
          code: "KEY_EXPIRED",
          severity: "error",
          stage: "extract",
          extractor: this.id,
          server: input.server,
          url: sourcesUrl,
          message: `MegaPlay AES-256-CBC decryption failed: ${err instanceof Error ? err.message : String(err)}`,
          retryable: true,
        });
        return out;
      }
    } else if (Array.isArray(payload.sources)) {
      streamFile = payload.sources[0]?.file ?? "";
    } else if (payload.sources && typeof payload.sources === "object") {
      streamFile = payload.sources.file ?? "";
    }

    if (!streamFile || !/^https?:\/\//i.test(streamFile)) {
      out.diagnostics.push({
        code: "NO_SERVERS",
        severity: "warn",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        message: "MegaPlay getSources yielded no playable stream URL",
        retryable: false,
      });
      return out;
    }

    if (streamFile.includes("fetch.nexabloom.top")) {
      streamFile = streamFile.replace("fetch.nexabloom.top", "ncdn.imgnex.top");
    }

    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: `${embedOrigin}/`,
      Origin: embedOrigin,
    };

    let quality = "auto";
    let bitrate: number | undefined;
    let codec: string | undefined;
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    if (streamFile.includes(".m3u8")) {
      const m3u8Res = await httpText(streamFile, {
        headers: streamHeaders,
        timeoutMs: Math.min(timeoutMs, 6_000),
        cancelToken: input.cancelToken,
      });
      if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
        const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || streamFile);
        quality = parsed.bestQuality;
        bitrate = parsed.bestBitrate;
        codec = parsed.bestCodec;
        if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
      } else if (!m3u8Res.ok) {
        const classified = classifyHttpFailure(m3u8Res);
        const diag: DiagnosticEvent = {
          code: m3u8Res.status === 403 || m3u8Res.status === 404 ? "SEGMENT_BLOCKED" : classified.code,
          severity: "error",
          stage: "playlist",
          extractor: this.id,
          server: input.server,
          url: streamFile,
          httpStatus: m3u8Res.status,
          elapsedMs: m3u8Res.elapsedMs,
          message: `MegaPlay master playlist returned HTTP ${m3u8Res.status}`,
          retryable: classified.retryable,
          hint: classified.hint,
        };
        out.diagnostics.push(diag);
        return out;
      }
    }

    const hasSoftSubTracks =
      Array.isArray(payload.tracks) &&
      payload.tracks.some((t) => Boolean(t?.file) && (t.kind || "").toLowerCase() !== "thumbnails");
    const effectiveSubType = input.category !== "dub" && hasSoftSubTracks ? "soft" : input.subType;
    const effectivePresentation =
      input.category === "dub"
        ? "dub"
        : hasSoftSubTracks
          ? "softsub"
          : input.presentation;

    const source = createStreamSource({
      url: streamFile,
      quality,
      codec,
      bitrate,
      extensionId: input.extensionId,
      providerAlias: input.providerAlias || "MegaPlay",
      server: input.server,
      category: input.category,
      subType: effectiveSubType,
      presentation: effectivePresentation,
      headers: streamHeaders,
      audioTracks,
      latencyMs: Date.now() - startedAt,
      serverBonus: input.serverBonus,
    });
    out.sources.push(source);

    if (Array.isArray(payload.tracks)) {
      for (const t of payload.tracks) {
        if (!t?.file || (t.kind || "").toLowerCase() === "thumbnails") continue;
        const track: SubtitleTrack | null = normalizeSubtitleTrack({
          url: t.file,
          label: t.label,
          language: t.label,
          isDefault: Boolean(t.default),
          extensionId: input.extensionId,
          sourceExtensionId: input.extensionId,
          boundStreamId: source.streamId,
          isExternal: false,
          headers: streamHeaders,
        });
        if (track) out.subtitles.push(track);
      }
    }

    if (payload.intro && typeof payload.intro.start === "number" && typeof payload.intro.end === "number") {
      const m = normalizeSkipMarker({
        kind: "intro",
        startSeconds: payload.intro.start,
        endSeconds: payload.intro.end,
        source: this.id,
      });
      if (m) out.skipMarkers.push(m);
    }
    if (payload.outro && typeof payload.outro.start === "number" && typeof payload.outro.end === "number") {
      const m = normalizeSkipMarker({
        kind: "outro",
        startSeconds: payload.outro.start,
        endSeconds: payload.outro.end,
        source: this.id,
      });
      if (m) out.skipMarkers.push(m);
    }

    return out;
  },
};
