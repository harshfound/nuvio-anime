import type { SubtitleTrack } from "../../../vesper-sdk/sdk";
import { BROWSER_USER_AGENT, classifyHttpFailure, httpText } from "../../../vesper-sdk/src/lib/host";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../vesper-sdk/src/lib/media";
import { decodeHtmlEntities, getOrigin, parseUrl, resolveUrl } from "../../../vesper-sdk/src/lib/net";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./index";

export function unwrapAstroValue(node: unknown): unknown {
  if (!Array.isArray(node)) {
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = unwrapAstroValue(v);
      }
      return out;
    }
    return node;
  }
  if (node.length === 2 && typeof node[0] === "number") {
    if (node[0] === 0) return unwrapAstroValue(node[1]);
    if (node[0] === 1 && Array.isArray(node[1])) return node[1].map(unwrapAstroValue);
  }
  return node.map(unwrapAstroValue);
}

interface KrussdomiProps {
  manifest?: string;
  subtitles?: Array<{ src?: string; language?: string; name?: string; default?: boolean }>;
}

export const krussdomiExtractor: VideoExtractor = {
  id: "krussdomi",
  name: "Krussdomi Cat-Player",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("krussdomi.com") || host.includes("birdstream") || embedUrl.includes("/cat-player/");
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const embedOrigin = getOrigin(input.embedUrl) || "https://krussdomi.com";

    const reqOpts = {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: input.referer,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    };

    let res = await httpText(input.embedUrl, reqOpts);
    if (!res.ok && (res.status === 0 || res.status >= 500)) {
      res = await httpText(input.embedUrl, reqOpts);
    }

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        message: `Krussdomi player returned HTTP ${res.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let parsedProps: KrussdomiProps | null = null;
    for (const match of res.body.matchAll(/<astro-island[^>]*\bprops="([^"]+)"/gi)) {
      if (!match[1]) continue;
      try {
        const unwrapped = unwrapAstroValue(JSON.parse(decodeHtmlEntities(match[1]))) as KrussdomiProps;
        if (typeof unwrapped?.manifest === "string" && unwrapped.manifest.length > 0) {
          parsedProps = unwrapped;
          break;
        }
      } catch {
        // try next island
      }
    }

    if (!parsedProps?.manifest) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Could not locate manifest inside Krussdomi <astro-island> props",
        retryable: false,
      });
      return out;
    }

    const manifestUrl = resolveUrl(input.embedUrl, parsedProps.manifest);

    // Media3 contract: krussdomi.com CDNs reject Referer with HTTP 403 and require Origin only.
    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: embedOrigin,
    };

    let quality = "auto";
    let bitrate: number | undefined;
    let codec: string | undefined;
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    const m3u8Res = await httpText(manifestUrl, {
      headers: streamHeaders,
      timeoutMs: Math.min(timeoutMs, 6_000),
      cancelToken: input.cancelToken,
    });

    if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
      const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || manifestUrl);
      quality = parsed.bestQuality;
      bitrate = parsed.bestBitrate;
      codec = parsed.bestCodec;
      if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
    } else if (!m3u8Res.ok) {
      const classified = classifyHttpFailure(m3u8Res);
      out.diagnostics.push({
        code: m3u8Res.status === 403 ? "FORBIDDEN_HEADERS" : classified.code,
        severity: "error",
        stage: "playlist",
        extractor: this.id,
        server: input.server,
        url: manifestUrl,
        httpStatus: m3u8Res.status,
        elapsedMs: m3u8Res.elapsedMs,
        message: `Krussdomi master playlist returned HTTP ${m3u8Res.status}`,
        retryable: classified.retryable,
        hint: "Krussdomi requires Origin header with NO Referer header.",
      });
      return out;
    }

    const source = createStreamSource({
      url: manifestUrl,
      format: "hls",
      quality,
      codec,
      bitrate,
      extensionId: input.extensionId,
      providerAlias: input.providerAlias || "Krussdomi",
      server: input.server,
      category: input.category,
      subType: input.subType,
      presentation: input.presentation,
      headers: streamHeaders,
      audioTracks,
      latencyMs: Date.now() - startedAt,
      serverBonus: input.serverBonus,
    });
    out.sources.push(source);

    if (Array.isArray(parsedProps.subtitles)) {
      for (const sub of parsedProps.subtitles) {
        if (!sub?.src) continue;
        const track: SubtitleTrack | null = normalizeSubtitleTrack({
          url: resolveUrl(input.embedUrl, sub.src),
          label: sub.name || sub.language,
          language: sub.language || sub.name,
          isDefault: Boolean(sub.default) || (sub.language || "").toLowerCase().startsWith("en"),
          extensionId: input.extensionId,
          sourceExtensionId: input.extensionId,
          boundStreamId: source.streamId,
          isExternal: false,
          headers: streamHeaders,
        });
        if (track) out.subtitles.push(track);
      }
    }

    return out;
  },
};
