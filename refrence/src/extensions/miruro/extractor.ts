/**
 * Miruro Play Payload Extractor (Proven Core Preserved)
 *
 * Preserves Miruro's provider ordering, friendly alias labels, track/subType
 * mapping (`ssub`/`sub`/`dub`/`raw`), server priority bias, and strict stream
 * & subtitle header scoping (including Krussdomi Origin-only / no-Referer rule).
 */

import type {
  AudioCategory,
  SkipMarker,
  StreamQueryCategory,
  StreamSource,
  SubtitleTrack,
  SubtitleType,
} from "../../../../vesper-sdk/sdk";
import { BROWSER_USER_AGENT } from "../../../../vesper-sdk/src/lib/host";
import {
  createStreamSource,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
} from "../../../../vesper-sdk/src/lib/media";
import { getOrigin, resolveUrl } from "../../../../vesper-sdk/src/lib/net";
import type { MiruroConfig } from "./client";

export const DEFAULT_PROVIDER_ORDER: readonly string[] = [
  "icarus",
  "anikoto",
  "kickassanime",
  "aniwaves",
  "allmanga",
  "animepahe",
  "animegg",
  "kwik",
  "nun",
  "bun",
  "cog",
];

export const DEFAULT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  icarus: "sun",
  anikoto: "bee",
  kickassanime: "hop",
  aniwaves: "knob",
  allmanga: "ally",
  animepahe: "kiwi",
  animegg: "moo",
  kwik: "telli",
  nun: "nun",
  bun: "bun",
  cog: "cog",
};

export interface MiruroEmbedTarget {
  embedUrl: string;
  referer: string;
  providerName: string;
  providerAlias: string;
  serverName: string;
  category: AudioCategory;
  subType: SubtitleType;
  serverBonus: number;
}

export interface MiruroExtractionResult {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
  embedTargets: MiruroEmbedTarget[];
}

interface MiruroTrackStream {
  url?: string;
  file?: string;
  src?: string;
  format?: string;
  quality?: string | number | null;
  resolution?: string | null;
  codec?: string | null;
  type?: string;
  isM3U8?: boolean;
  headers?: Record<string, string>;
  embed?: string | { url?: string | null } | null;
}

interface MiruroTrackSubtitle {
  url?: string;
  file?: string;
  src?: string;
  label?: string | null;
  lang?: string | null;
  language?: string | null;
  format?: string | null;
  kind?: string | null;
  default?: boolean;
  headers?: Record<string, string>;
}

interface MiruroServerPayload {
  id?: string;
  name?: string;
  server?: string;
  url?: string;
  embed?: string | { url?: string | null } | null;
  embedUrl?: string;
  referer?: string;
  headers?: Record<string, string>;
  streams?: MiruroTrackStream[];
  sources?: MiruroTrackStream[];
  subtitles?: MiruroTrackSubtitle[];
  tracks?: MiruroTrackSubtitle[];
  intro?: { start?: number; end?: number } | null;
  outro?: { start?: number; end?: number } | null;
  recap?: { start?: number; end?: number } | null;
}

interface MiruroTrackProviderPayload {
  provider?: string;
  intro?: { start?: number; end?: number } | null;
  outro?: { start?: number; end?: number } | null;
  recap?: { start?: number; end?: number } | null;
  subtitles?: MiruroTrackSubtitle[];
  servers?: MiruroServerPayload[];
}

interface MiruroTrackGroupPayload {
  track?: string;
  providers?: MiruroTrackProviderPayload[];
}

function extractEmbedUrlValue(
  ...candidates: Array<string | { url?: string | null } | null | undefined>
): string | undefined {
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === "string" && /^https?:\/\//i.test(c.trim())) return c.trim();
    if (typeof c === "object" && typeof c.url === "string" && /^https?:\/\//i.test(c.url.trim())) {
      return c.url.trim();
    }
  }
  return undefined;
}

function mapTrackKey(trackKey: string): {
  category: AudioCategory;
  subType: SubtitleType;
  presentation: "softsub" | "hardsub" | "dub" | "raw";
} {
  const k = trackKey.toLowerCase();
  if (k === "ssub" || k === "softsub" || k === "soft") {
    return { category: "sub", subType: "soft", presentation: "softsub" };
  }
  if (k === "dub") {
    return { category: "dub", subType: "dub", presentation: "dub" };
  }
  if (k === "raw") {
    return { category: "raw", subType: "raw", presentation: "raw" };
  }
  return { category: "sub", subType: "hard", presentation: "hardsub" };
}

function getServerBonus(providerName: string, serverName: string, providerOrder: readonly string[]): number {
  const pIdx = providerOrder.indexOf(providerName.toLowerCase());
  const providerBonus = pIdx >= 0 ? Math.max(0, 15 - pIdx) * 8 : 0;

  const s = serverName.toLowerCase();
  let serverBias = 0;
  if (/^icarus-[123]\b/.test(s)) serverBias = 12;
  else if (s.includes("vidstream-1") || s.includes("vidstreaming") || s === "vid" || s === "cat") serverBias = 8;
  else if (s.includes("hd-1") || s.includes("hd-2") || s.includes("cloudflare")) serverBias = 4;
  else if (s.includes("birdstream")) serverBias = -10;
  else if (s.includes("vault-6")) serverBias = -25;
  else if (s.includes("vault-7")) serverBias = -35;

  return providerBonus + serverBias;
}

/**
 * CRITICAL Header Scoping (Miruro Proven Rule):
 * - Starts with `{ "User-Agent": BROWSER_USER_AGENT, ...(rawHeaders ?? {}) }`.
 * - If `providerName === "kickassanime"` OR Referer points to `krussdomi.com`,
 *   DELETES `Referer`/`referer` and scopes `Origin` ONLY (Krussdomi rejects Referer on HLS segments).
 */
export function normalizeMiruroServerHeaders(
  providerName: string,
  rawHeaders?: Record<string, string>,
  fallbackReferer?: string
): Record<string, string> {
  const out: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    ...(rawHeaders ?? {}),
  };

  const ref = out["Referer"] || out["referer"] || fallbackReferer || "";
  const isKrussdomi =
    providerName.toLowerCase() === "kickassanime" ||
    ref.toLowerCase().includes("krussdomi.com");

  if (isKrussdomi) {
    delete out["Referer"];
    delete out["referer"];
    out["Origin"] = getOrigin(ref) || out["Origin"] || "https://krussdomi.com";
  } else if (ref && !out["Referer"] && !out["referer"]) {
    out["Referer"] = ref;
  }

  return out;
}

function buildMiruroSubtitleHeaders(
  trackUrl: string,
  providerName: string,
  fallbackHeaders: Record<string, string>,
  explicitHeaders?: Record<string, string>
): Record<string, string> {
  const host = (resolveUrl(trackUrl, trackUrl).match(/^https?:\/\/([^/?#]+)/i)?.[1] ?? "").toLowerCase();
  if (host.includes("krussdomi.com") || providerName.toLowerCase() === "kickassanime") {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: "https://krussdomi.com",
    };
  }
  if (host.includes("mysubsplay.com") || host.includes("megaplay")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: "https://megaplay.buzz/",
      Origin: "https://megaplay.buzz",
    };
  }
  return explicitHeaders
    ? { "User-Agent": BROWSER_USER_AGENT, ...explicitHeaders }
    : { ...fallbackHeaders };
}

function normalizeTrackList(
  raw: MiruroTrackSubtitle[] | undefined,
  baseUrl: string,
  headers: Record<string, string>,
  providerName: string,
  extensionId: string,
  boundStreamId?: string
): SubtitleTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: SubtitleTrack[] = [];
  for (const item of raw) {
    const rawUrl = item.url || item.file || item.src;
    if (!rawUrl) continue;
    if (item.kind && item.kind.toLowerCase() === "thumbnails") continue;
    const absUrl = resolveUrl(baseUrl, rawUrl);
    const trackHeaders = buildMiruroSubtitleHeaders(absUrl, providerName, headers, item.headers);
    const track = normalizeSubtitleTrack({
      url: absUrl,
      label: item.label || item.lang || item.language,
      language: item.lang || item.language || item.label,
      format: item.format ?? undefined,
      isDefault: Boolean(item.default),
      extensionId,
      sourceExtensionId: extensionId,
      boundStreamId,
      isExternal: false,
      headers: trackHeaders,
    });
    if (track) out.push(track);
  }
  return out;
}

export function extractMiruroPlayPayload(
  payload: unknown,
  opts: {
    extensionId: string;
    origin: string;
    category: StreamQueryCategory;
    config?: MiruroConfig | null;
  }
): MiruroExtractionResult {
  const result: MiruroExtractionResult = {
    sources: [],
    subtitles: [],
    skipMarkers: [],
    embedTargets: [],
  };

  if (!payload || typeof payload !== "object") return result;
  const root = payload as Record<string, unknown>;

  const providerOrder =
    opts.config?.providerOrder && opts.config.providerOrder.length > 0
      ? opts.config.providerOrder
      : DEFAULT_PROVIDER_ORDER;
  const providerLabels: Record<string, string> = {
    ...DEFAULT_PROVIDER_LABELS,
    ...(opts.config?.providerLabels ?? {}),
  };

  const addSkipRange = (
    kind: "intro" | "outro" | "recap",
    range?: { start?: number; end?: number } | null
  ): void => {
    if (!range || range.start === undefined || range.end === undefined) return;
    const m = normalizeSkipMarker({ kind, startSeconds: range.start, endSeconds: range.end, source: opts.extensionId });
    if (m) result.skipMarkers.push(m);
  };

  addSkipRange("intro", root["intro"] as { start?: number; end?: number } | null | undefined);
  addSkipRange("outro", root["outro"] as { start?: number; end?: number } | null | undefined);

  const emitProviderServers = (
    providerName: string,
    providerAlias: string,
    trackKey: string,
    rawServers: MiruroServerPayload[],
    providerLevelSubs?: MiruroTrackSubtitle[],
    providerLevelSkips?: {
      intro?: { start?: number; end?: number } | null;
      outro?: { start?: number; end?: number } | null;
      recap?: { start?: number; end?: number } | null;
    }
  ): void => {
    const { category, subType, presentation } = mapTrackKey(trackKey);
    const includeVideo = opts.category === "all" || opts.category === category;

    addSkipRange("intro", providerLevelSkips?.intro);
    addSkipRange("outro", providerLevelSkips?.outro);
    addSkipRange("recap", providerLevelSkips?.recap);

    let firstProviderStreamId: string | undefined;
    let firstProviderHeaders: Record<string, string> | undefined;

    for (const rawSrv of rawServers) {
      if (!rawSrv || typeof rawSrv !== "object") continue;
      const serverName = rawSrv.server || rawSrv.name || rawSrv.id || providerAlias;
      const serverBonus = getServerBonus(providerName, serverName, providerOrder);
      const scopedHeaders = normalizeMiruroServerHeaders(providerName, rawSrv.headers, rawSrv.referer);
      if (!firstProviderHeaders) firstProviderHeaders = scopedHeaders;

      addSkipRange("intro", rawSrv.intro);
      addSkipRange("outro", rawSrv.outro);
      addSkipRange("recap", rawSrv.recap);

      const rawStreams = rawSrv.streams ?? rawSrv.sources ?? [];
      let emittedDirect = false;
      let firstServerStreamId: string | undefined;

      if (includeVideo) {
        for (const st of rawStreams) {
          const streamUrl = st.url || st.file || st.src;
          if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) continue;
          emittedDirect = true;

          const streamHeaders = st.headers
            ? normalizeMiruroServerHeaders(providerName, { ...scopedHeaders, ...st.headers }, rawSrv.referer)
            : scopedHeaders;

          const explicitFormat =
            st.format === "mp4" || st.format === "dash" || st.format === "hls"
              ? st.format
              : st.isM3U8
                ? "hls"
                : undefined;

          const source = createStreamSource({
            url: streamUrl,
            format: explicitFormat,
            quality: st.quality ?? st.resolution ?? "auto",
            codec: st.codec ?? undefined,
            extensionId: opts.extensionId,
            providerAlias,
            server: `${providerAlias}:${serverName}`,
            category,
            subType,
            presentation,
            audioLangs: category === "dub" ? ["en"] : ["ja"],
            burnedInSubLang: presentation === "hardsub" ? "en" : undefined,
            headers: streamHeaders,
            serverBonus,
          });
          if (!firstServerStreamId) firstServerStreamId = source.streamId;
          if (!firstProviderStreamId) firstProviderStreamId = source.streamId;
          result.sources.push(source);
        }
      }

      const srvSubs = normalizeTrackList(
        rawSrv.subtitles ?? rawSrv.tracks,
        opts.origin,
        scopedHeaders,
        providerName,
        opts.extensionId,
        firstServerStreamId
      );
      result.subtitles.push(...srvSubs);

      if (includeVideo && !emittedDirect) {
        const embedUrl = extractEmbedUrlValue(
          rawSrv.embed,
          rawSrv.embedUrl,
          rawSrv.url,
          ...(rawStreams.map((st) => st.embed))
        );
        if (embedUrl) {
          result.embedTargets.push({
            embedUrl,
            referer: rawSrv.referer || scopedHeaders["Referer"] || `${opts.origin}/`,
            providerName,
            providerAlias,
            serverName: `${providerAlias}:${serverName}`,
            category,
            subType,
            serverBonus,
          });
        }
      }
    }

    if (providerLevelSubs && providerLevelSubs.length > 0 && (includeVideo || opts.category === "sub")) {
      const subs = normalizeTrackList(
        providerLevelSubs,
        opts.origin,
        firstProviderHeaders ?? normalizeMiruroServerHeaders(providerName),
        providerName,
        opts.extensionId,
        firstProviderStreamId
      );
      result.subtitles.push(...subs);
    }
  };

  // Schema 1 (Live Miruro `/api/v1/anime/:id/episodes/:ep/play`):
  // `tracks: [{ track: "ssub"|"sub"|"dub"|"raw", providers: [{ provider, servers, subtitles, intro, outro, recap }] }]`
  const rawTracks = root["tracks"] as MiruroTrackGroupPayload[] | undefined;
  if (Array.isArray(rawTracks) && rawTracks.length > 0) {
    for (const trackGroup of rawTracks) {
      if (!trackGroup || typeof trackGroup !== "object" || !trackGroup.track) continue;
      const providersList = Array.isArray(trackGroup.providers) ? trackGroup.providers : [];
      const sortedProviders = [...providersList].sort((a, b) => {
        const ia = providerOrder.indexOf((a.provider || "").toLowerCase());
        const ib = providerOrder.indexOf((b.provider || "").toLowerCase());
        return (ia === -1 ? 50 : ia) - (ib === -1 ? 50 : ib);
      });

      for (const provider of sortedProviders) {
        const providerName = (provider.provider || "").trim();
        if (!providerName) continue;
        if (opts.config?.providerFlags && opts.config.providerFlags[providerName] === false) continue;
        const providerAlias = providerLabels[providerName.toLowerCase()] || providerName;
        const rawServers = Array.isArray(provider.servers) ? provider.servers : [];

        emitProviderServers(
          providerName,
          providerAlias,
          trackGroup.track,
          rawServers,
          provider.subtitles,
          { intro: provider.intro, outro: provider.outro, recap: provider.recap }
        );
      }
    }
    return result;
  }

  // Schema 2 (Legacy fallback `providers: { <providerName>: { ssub|sub|dub|raw: ServerPayload[] } }`)
  const providersMap =
    (root["providers"] as Record<string, unknown> | undefined) ??
    ((root["data"] as Record<string, unknown> | undefined)?.["providers"] as Record<string, unknown> | undefined) ??
    {};

  const orderedNames = [
    ...providerOrder.filter((p) => Object.prototype.hasOwnProperty.call(providersMap, p)),
    ...Object.keys(providersMap).filter((p) => !providerOrder.includes(p)),
  ];

  for (const providerName of orderedNames) {
    if (opts.config?.providerFlags && opts.config.providerFlags[providerName] === false) continue;
    const providerData = providersMap[providerName];
    if (!providerData || typeof providerData !== "object") continue;

    const providerAlias = providerLabels[providerName.toLowerCase()] || providerName;
    for (const [trackKey, rawServers] of Object.entries(providerData as Record<string, unknown>)) {
      if (!Array.isArray(rawServers)) continue;
      emitProviderServers(providerName, providerAlias, trackKey, rawServers as MiruroServerPayload[]);
    }
  }

  return result;
}
