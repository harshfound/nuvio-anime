import { BROWSER_USER_AGENT, classifyHttpFailure, httpText } from "../../../vesper-sdk/src/lib/host";
import { createStreamSource } from "../../../vesper-sdk/src/lib/media";
import { parseUrl, resolveUrl } from "../../../vesper-sdk/src/lib/net";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./index";

export function parseVidCacheSources(html: string): Array<{ file: string; label: string }> {
  const results: Array<{ file: string; label: string }> = [];
  const block = html.match(/videoSources\s*=\s*\[([\s\S]*?)\]/)?.[1];
  if (!block) return results;

  const objRe = /\{[^}]*file\s*:\s*["']([^"']+)["'][^}]*label\s*:\s*["']([^"']+)["'][^}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(block)) !== null) {
    if (m[1]) results.push({ file: m[1].replace(/\\\//g, "/"), label: m[2] || "auto" });
  }
  if (results.length === 0) {
    const revRe = /\{[^}]*label\s*:\s*["']([^"']+)["'][^}]*file\s*:\s*["']([^"']+)["'][^}]*\}/g;
    while ((m = revRe.exec(block)) !== null) {
      if (m[2]) results.push({ file: m[2].replace(/\\\//g, "/"), label: m[1] || "auto" });
    }
  }
  return results;
}

export const vidCacheExtractor: VideoExtractor = {
  id: "vidcache",
  name: "VidCache Direct MP4",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("animegg.org") || host.includes("vidcache.net");
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const res = await httpText(input.embedUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: input.referer,
      },
      timeoutMs: input.timeoutMs ?? 12_000,
      cancelToken: input.cancelToken,
    });

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        message: `VidCache embed returned HTTP ${res.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const entries = parseVidCacheSources(res.body);
    if (entries.length === 0) {
      out.diagnostics.push({
        code: "NO_SERVERS",
        severity: "warn",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "VidCache embed contained no videoSources entries",
        retryable: false,
      });
      return out;
    }

    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: input.embedUrl,
    };
    const elapsed = Date.now() - startedAt;

    for (const entry of entries) {
      out.sources.push(
        createStreamSource({
          url: resolveUrl(input.embedUrl, entry.file),
          format: "mp4",
          quality: entry.label,
          extensionId: input.extensionId,
          providerAlias: input.providerAlias || "VidCache",
          server: `${input.server}-${entry.label}`,
          category: input.category,
          subType: input.subType ?? (input.category === "dub" ? "dub" : "hard"),
          headers: streamHeaders,
          latencyMs: elapsed,
          serverBonus: input.serverBonus,
        })
      );
    }

    return out;
  },
};
