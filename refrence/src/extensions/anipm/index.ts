/**
 * Vesper Extension — Ani.pm v1.2.1 (Settlar JSON API + Fast Beta Server + Self-Hosted Edge + Skip)
 *
 * Upgraded architecture (100% pure HTTP inside QuickJS):
 *   1. Direct AniList/MAL bootstrap OR parallel `/api/anime/search` + `/api/anime/series/:id?routes=e3`
 *      with synthetic ID normalization (`usableId` & `id - 1_000_000` fallback).
 *   2. Concurrent resolution across ALL available channels:
 *      - Beta Server (`beta.cno.to`): 0-KB fast folder derivation (`-v2` / exact from `beta-server`
 *        watch path) with `library.json` fallback, parsing 1080p dual-audio + multi-sub `master.m3u8`.
 *      - Settlar JSON API (`embed.settlar.io/api/embed/session?t=...`): resolves `sub`, `subhard`,
 *        `dub`, and `dubhard` streams plus native Settlar subtitles using `_packages` hardsub flags.
 *      - Self-hosted `/api/anime/anipm-server/*.m3u8` packages when `subOwn`/`dubOwn` is flagged.
 *   3. Exact Media3 / ass-media headers (`x-anitv-peek: 1` / `Referer` on Beta, `Referer: https://embed.settlar.io/`
 *      on Settlar) plus native OP/ED skip markers from `playback-bootstrap`.
 */

import {
  defineExtension,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type SkipMarker,
  type SkipRequest,
  type StreamBundle,
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  classifyHttpFailure,
  computeBudgetedTimeout,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import {
  buildSearchQueries,
  resolveBestAnimeMatch,
  resolveNamespaceId,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../../vesper-sdk/src/lib/media";
import { resolveUrl } from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "anipm";
const BAKED_ORIGINS = ["https://anipm.pk", "https://ani.vg", "https://lite.anipm.pk"] as const;
const BAKED_BETA_ORIGINS = ["https://beta.cno.to"] as const;
const BAKED_SETTLAR_ORIGINS = ["https://embed.settlar.io"] as const;

interface AniPmSettings extends Record<string, unknown> {
  customOrigin: string;
  customBetaOrigin: string;
  customSettlarOrigin: string;
}

const DEFAULT_SETTINGS: AniPmSettings = {
  customOrigin: "",
  customBetaOrigin: "",
  customSettlarOrigin: "",
};

const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customOrigin",
    label: "Custom Ani.pm Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for Ani.pm (e.g. https://anipm.pk).",
  },
  {
    key: "customBetaOrigin",
    label: "Custom Beta Server Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for Ani.pm Beta Server (e.g. https://beta.cno.to).",
  },
  {
    key: "customSettlarOrigin",
    label: "Custom Settlar Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for Settlar embed API (e.g. https://embed.settlar.io).",
  },
];

interface AniPmBootstrap {
  core?: {
    id?: number;
    anilistId?: number;
    malId?: number;
  };
  availability?: { sub?: boolean; dub?: boolean };
  skip?: {
    op?: { start?: number; end?: number } | null;
    ed?: { start?: number; end?: number } | null;
  } | null;
  settlarSelection?: string | null;
  anipmPackages?: {
    episodes?: Record<
      string,
      {
        master?: string;
        subMaster?: string;
        dubMaster?: string;
        subOwn?: boolean;
        dubOwn?: boolean;
        subhard?: boolean;
        dubhard?: boolean;
      }
    >;
  } | null;
}

interface AniPmPackagesPayload {
  episodes?: Record<
    string,
    {
      sub?: boolean;
      dub?: boolean;
      subhard?: boolean;
      dubhard?: boolean;
      subOwn?: boolean;
      dubOwn?: boolean;
      master?: string;
      subMaster?: string;
      dubMaster?: string;
    }
  >;
}

interface AniPmSeriesPayload {
  id?: number;
  anilistId?: number;
  malId?: number;
  episodes?: Array<{
    number?: number;
    sub?: boolean;
    dub?: boolean;
  }>;
}

interface AniPmBetaServer {
  available?: boolean;
  origin?: string;
  path?: string;
  episodes?: number[];
  sub?: boolean;
  dub?: boolean;
  audio?: string[];
  subs?: string[];
}

interface BetaLibraryIndex {
  al: Record<string, string>;
  mal: Record<string, string>;
}

function padEpisode(ep: number): string {
  const whole = Math.max(0, Math.floor(ep));
  const padded = String(whole).padStart(4, "0");
  return Number.isInteger(ep) ? padded : `${padded}${String(ep).slice(String(whole).length)}`;
}

function usableId(rawId: number, anilistId?: number | null): number {
  if (rawId >= 1_000_000 && typeof anilistId === "number" && anilistId > 0) {
    return anilistId;
  }
  return rawId;
}

async function fetchJsonSafe<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  cancelToken?: string
): Promise<{ ok: boolean; status: number; data: T | null; body?: string; raw?: Awaited<ReturnType<typeof httpText>> }> {
  const res = await httpText(url, { headers, timeoutMs, cancelToken });
  if (!res.ok || !res.body) {
    return { ok: false, status: res.status, data: null, body: res.body, raw: res };
  }
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.body) as T, body: res.body, raw: res };
  } catch {
    return { ok: false, status: res.status, data: null, body: res.body, raw: res };
  }
}

async function fetchSeriesWithFallback(
  origin: string,
  id: string,
  req: { budgetMs?: number; cancelToken?: string },
  startedAt: number
): Promise<AniPmSeriesPayload | null> {
  const numId = Number.parseInt(id, 10);
  const headers = buildBrowserHeaders(origin, { Accept: "application/json" });
  const first = await fetchJsonSafe<AniPmSeriesPayload>(
    `${origin}/api/anime/series/${encodeURIComponent(id)}?routes=e3`,
    headers,
    computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
    req.cancelToken
  );
  if (first.ok && first.data) return first.data;
  if (Number.isFinite(numId) && numId >= 1_000_000) {
    const fallback = await fetchJsonSafe<AniPmSeriesPayload>(
      `${origin}/api/anime/series/${numId - 1_000_000}?routes=e3`,
      headers,
      computeBudgetedTimeout(4_000, req.budgetMs, startedAt),
      req.cancelToken
    );
    if (fallback.ok && fallback.data) return fallback.data;
  }
  return null;
}

async function resolveTargetIds(
  req: StreamRequest,
  origins: readonly string[],
  startedAt: number
): Promise<{
  source: "anilist" | "settlar";
  routeId: string;
  anilistId: number | null;
  malId: number | null;
  origin: string;
} | null> {
  const al = resolveNamespaceId(req.anime.id, req.anime.ids, "anilist");
  const mal = resolveNamespaceId(req.anime.id, req.anime.ids, "mal");
  const alNum = al ? Number(al) : 0;
  const malNum = mal ? Number(mal) : 0;

  if (Number.isFinite(alNum) && alNum > 0) {
    return {
      source: "anilist",
      routeId: String(alNum),
      anilistId: alNum,
      malId: Number.isFinite(malNum) && malNum > 0 ? malNum : null,
      origin: origins[0] ?? BAKED_ORIGINS[0],
    };
  }

  const origin = origins[0] ?? BAKED_ORIGINS[0];
  const swr = await withSwrCache<{
    source: "anilist" | "settlar";
    routeId: string;
    anilistId: number | null;
    malId: number | null;
    origin: string;
  } | null>(
    {
      key: `anipm:target:v1:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.routeId),
    },
    async () => {
      const queries = buildSearchQueries(req.anime);
      const searchResults = await Promise.all(
        queries.slice(0, 3).map(async (q) => {
          if (isCancelled(req.cancelToken)) return [];
          const res = await fetchJsonSafe<{
            items?: Array<{
              id?: number;
              source?: string;
              title?: string;
              native?: string;
              year?: number;
              type?: string;
              episodeCount?: number;
              anilistId?: number;
              malId?: number;
            }>;
          }>(
            `${origin}/api/anime/search?q=${encodeURIComponent(q)}`,
            buildBrowserHeaders(origin, { Accept: "application/json" }),
            computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
            req.cancelToken
          );
          return res.data?.items ?? [];
        })
      );

      const seen = new Set<string>();
      const candidates: MatchCandidate[] = [];
      for (const list of searchResults) {
        for (const it of list) {
          if (it?.id === undefined) continue;
          const uid = usableId(it.id, it.anilistId);
          const key = `${it.source || "settlar"}:${uid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({
            id: key,
            ids: {
              anilist: it.anilistId ?? (it.source === "anilist" ? uid : undefined),
              mal: it.malId ?? undefined,
            },
            title: it.title || it.native || String(uid),
            titles: { primary: it.title || "", native: it.native ?? null },
            year: typeof it.year === "number" ? it.year : null,
            episodeCount: typeof it.episodeCount === "number" ? it.episodeCount : null,
          });
        }
      }

      const best = resolveBestAnimeMatch(req.anime, candidates, 400);
      if (!best) return null;

      const [src, rawId] = best.id.split(":");
      let effectiveAlId = best.ids?.anilist ?? (src === "anilist" ? Number(rawId) || null : null);
      const series = await fetchSeriesWithFallback(origin, rawId || best.id, req, startedAt);
      if (!effectiveAlId && series?.anilistId) {
        effectiveAlId = series.anilistId;
      }

      return {
        source: effectiveAlId ? "anilist" : "settlar",
        routeId: effectiveAlId ? String(effectiveAlId) : rawId || best.id,
        anilistId: effectiveAlId,
        malId: best.ids?.mal ?? series?.malId ?? (Number.isFinite(malNum) && malNum > 0 ? malNum : null),
        origin,
      };
    }
  );

  return swr.value;
}

async function fetchBootstrap(
  origins: readonly string[],
  source: "anilist" | "settlar",
  routeId: string,
  epNum: number,
  lang: "sub" | "dub",
  req: StreamRequest,
  startedAt: number
): Promise<{ bootstrap: AniPmBootstrap | null; origin: string }> {
  const paths =
    source === "settlar"
      ? [`/api/anime/playback-bootstrap/settlar/${encodeURIComponent(routeId)}`, `/api/anime/playback-bootstrap/anilist/${encodeURIComponent(routeId)}`]
      : [`/api/anime/playback-bootstrap/anilist/${encodeURIComponent(routeId)}`];

  for (const origin of origins) {
    if (isCancelled(req.cancelToken)) break;
    for (const p of paths) {
      const url = `${origin}${p}?ep=${encodeURIComponent(String(epNum))}&lang=${lang}&backup=1`;
      const res = await fetchJsonSafe<AniPmBootstrap>(
        url,
        buildBrowserHeaders(origin, { Accept: "application/json" }),
        computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
        req.cancelToken
      );
      if (res.ok && res.data) {
        return { bootstrap: res.data, origin };
      }
      if (res.status !== 404) break;
    }
  }
  return { bootstrap: null, origin: origins[0] ?? BAKED_ORIGINS[0] };
}

async function getBetaLibraryFolder(
  betaOrigin: string,
  anilistId: number | null,
  malId: number | null,
  req: StreamRequest,
  startedAt: number
): Promise<string | null> {
  if (!anilistId && !malId) return null;

  const swr = await withSwrCache<BetaLibraryIndex | null>(
    {
      key: `anipm:beta-lib:v2:${betaOrigin}`,
      ttlMs: 6 * 60 * 60_000,
      staleWhileRevalidateMs: 24 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v && Object.keys(v.al).length > 0),
    },
    async () => {
      const res = await httpText(`${betaOrigin}/library.json`, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "application/json",
        },
        timeoutMs: computeBudgetedTimeout(7_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });
      if (!res.ok || !res.body) return null;
      try {
        const parsed = JSON.parse(res.body) as {
          titles?: Array<{ id?: number; mal?: number | null; lib?: { folder?: string } }>;
        };
        const al: Record<string, string> = {};
        const mal: Record<string, string> = {};
        for (const t of parsed.titles ?? []) {
          const folder = t?.lib?.folder?.trim();
          if (!folder) continue;
          if (typeof t.id === "number" && t.id > 0) al[String(t.id)] = folder;
          if (typeof t.mal === "number" && t.mal > 0) mal[String(t.mal)] = folder;
        }
        return { al, mal };
      } catch {
        return null;
      }
    }
  );

  const idx = swr.value;
  if (!idx) return null;
  return (anilistId ? idx.al[String(anilistId)] : undefined) || (malId ? idx.mal[String(malId)] : undefined) || null;
}

function deriveFastBetaFolders(info: AniPmBetaServer | null): string[] {
  if (!info?.path) return [];
  const watchPath = String(info.path).replace(/^\/watch\//, "");
  const split = watchPath.lastIndexOf("-");
  if (split <= 0) return [];
  const slug = watchPath.slice(0, split);
  const betaId = watchPath.slice(split + 1);
  if (!slug || !betaId) return [];
  return [`${betaId}-${slug}-v2`, `${betaId}-${slug}`];
}

async function resolveSettlarChannel(
  activeOrigin: string,
  settlarOrigin: string,
  selection: string,
  epNum: number,
  channel: "sub" | "subhard" | "dub" | "dubhard",
  category: AudioCategory,
  isHardsub: boolean,
  label: string,
  req: StreamRequest,
  startedAt: number,
  collector: ReturnType<typeof createStreamCollector>,
  seenSubUrls: Set<string>
): Promise<void> {
  if (isCancelled(req.cancelToken)) return;

  const t0 = Date.now();
  const sesUrl =
    `${activeOrigin}/api/anime/settlar/session?selection=${encodeURIComponent(selection)}` +
    `&provider=anipm&ep=${encodeURIComponent(String(epNum))}&channel=${channel}&telemetry=0`;
  const sesRes = await fetchJsonSafe<{ embedUrl?: string }>(
    sesUrl,
    buildBrowserHeaders(activeOrigin, { Accept: "application/json" }),
    computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
    req.cancelToken
  );

  const token = sesRes.data?.embedUrl ? /[?&]t=([^&]+)/.exec(sesRes.data.embedUrl)?.[1] : undefined;
  if (!token) return;

  // Onyxia-style Settlar JSON API (`/api/embed/session?t=<token>` with Referer: https://embed.settlar.io/embed/v1)
  const apiUrl = `${settlarOrigin}/api/embed/session?t=${encodeURIComponent(token)}`;
  const embRes = await fetchJsonSafe<{
    source?: string;
    subtitles?: Array<{ url?: string; label?: string }>;
  }>(
    apiUrl,
    {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
      Referer: `${settlarOrigin}/embed/v1`,
    },
    computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
    req.cancelToken
  );

  if (!embRes.ok || !embRes.data?.source || !/^https?:\/\//i.test(embRes.data.source)) {
    if (embRes.raw && !embRes.raw.ok) {
      const classified = classifyHttpFailure(embRes.raw);
      collector.diag(classified.code, "extract", `Ani.pm Settlar (${channel}) returned HTTP ${embRes.status}.`, {
        server: label,
        url: apiUrl,
        httpStatus: embRes.status,
        retryable: classified.retryable,
      });
    }
    return;
  }

  const streamHeaders = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${settlarOrigin}/`,
  };
  const streamUrl = embRes.data.source.trim();
  const isHls = streamUrl.includes(".m3u8") || !/\.(mp4|mkv|webm)(\?|$)/i.test(streamUrl);

  let quality = "1080p";
  let codec: string | undefined;
  let bitrate: number | undefined;
  let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;

  if (isHls) {
    const m3Res = await httpText(streamUrl, {
      headers: streamHeaders,
      timeoutMs: computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
      cancelToken: req.cancelToken,
    });
    if (m3Res.ok && isValidHlsPlaylist(m3Res.body)) {
      const parsed = parseHlsMaster(m3Res.body, m3Res.url || streamUrl);
      if (parsed.bestQuality !== "auto") quality = parsed.bestQuality;
      codec = parsed.bestCodec;
      bitrate = parsed.bestBitrate;
      if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
    }
  }

  const source = createStreamSource({
    url: streamUrl,
    format: isHls ? "hls" : "mp4",
    quality,
    codec,
    bitrate,
    extensionId: EXTENSION_ID,
    providerAlias: "Ani.pm",
    server: label,
    category,
    subType: category === "dub" && !isHardsub ? "dub" : isHardsub ? "hard" : "soft",
    presentation: category === "dub" ? "dub" : isHardsub ? "hardsub" : "softsub",
    audioLangs: category === "dub" ? ["en"] : ["ja"],
    burnedInSubLang: isHardsub ? "en" : undefined,
    headers: streamHeaders,
    audioTracks,
    latencyMs: Date.now() - t0,
    serverBonus: isHardsub ? 12 : 24,
  });
  collector.emitSource(source);

  if (!isHardsub && Array.isArray(embRes.data.subtitles)) {
    for (const sub of embRes.data.subtitles) {
      const subUrl = (sub?.url || "").trim();
      if (!subUrl || !/^https?:\/\//i.test(subUrl) || seenSubUrls.has(subUrl)) continue;
      seenSubUrls.add(subUrl);
      const track = normalizeSubtitleTrack({
        url: subUrl,
        label: sub.label || "English",
        language: sub.label || "en",
        extensionId: EXTENSION_ID,
        sourceExtensionId: EXTENSION_ID,
        boundStreamId: source.streamId,
        isExternal: false,
        headers: streamHeaders,
      });
      if (track) collector.emitSubtitle(track);
    }
  }
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = resolveMirrors("anipm", BAKED_ORIGINS, settings.customOrigin);
  const betaOrigins = resolveMirrors("anipm-beta", BAKED_BETA_ORIGINS, settings.customBetaOrigin);
  const settlarOrigins = resolveMirrors("settlar", BAKED_SETTLAR_ORIGINS, settings.customSettlarOrigin);

  const target = await resolveTargetIds(req, origins, startedAt);
  if (!target) {
    collector.diag("NO_MATCH", "search", `No Ani.pm match found for "${req.anime.title}".`);
    return collector.finalize();
  }

  const epNum = req.episode.number;
  const preferredLang: "sub" | "dub" = req.category === "dub" ? "dub" : "sub";
  const effectiveAlId = target.anilistId ?? (target.source === "anilist" ? Number(target.routeId) || null : null);
  const settlarOrigin = settlarOrigins[0] ?? BAKED_SETTLAR_ORIGINS[0];

  const [bootResult, betaMetaRes, packagesRes] = await Promise.all([
    fetchBootstrap(origins, target.source, target.routeId, epNum, preferredLang, req, startedAt),
    effectiveAlId
      ? fetchJsonSafe<AniPmBetaServer>(
          `${target.origin}/api/anime/beta-server/${encodeURIComponent(String(effectiveAlId))}?ep=${encodeURIComponent(String(epNum))}&lang=${preferredLang}`,
          buildBrowserHeaders(target.origin, { Accept: "application/json" }),
          computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
          req.cancelToken
        )
      : Promise.resolve(null),
    effectiveAlId
      ? fetchJsonSafe<AniPmPackagesPayload>(
          `${target.origin}/api/anime/anipm-server/_packages?anilistId=${encodeURIComponent(String(effectiveAlId))}`,
          buildBrowserHeaders(target.origin, { Accept: "application/json" }),
          computeBudgetedTimeout(4_500, req.budgetMs, startedAt),
          req.cancelToken
        )
      : Promise.resolve(null),
  ]);

  const activeOrigin = bootResult.origin;
  const bootstrap = bootResult.bootstrap;
  const effectiveMalId = target.malId ?? bootstrap?.core?.malId ?? null;

  // Emit Skip Markers from bootstrap
  if (bootstrap?.skip?.op && typeof bootstrap.skip.op.start === "number" && typeof bootstrap.skip.op.end === "number") {
    const intro = normalizeSkipMarker({
      kind: "intro",
      startSeconds: bootstrap.skip.op.start,
      endSeconds: bootstrap.skip.op.end,
      source: EXTENSION_ID,
    });
    if (intro) collector.emitSkip(intro);
  }
  if (bootstrap?.skip?.ed && typeof bootstrap.skip.ed.start === "number" && typeof bootstrap.skip.ed.end === "number") {
    const outro = normalizeSkipMarker({
      kind: "outro",
      startSeconds: bootstrap.skip.ed.start,
      endSeconds: bootstrap.skip.ed.end,
      source: EXTENSION_ID,
    });
    if (outro) collector.emitSkip(outro);
  }

  const tasks: Array<Promise<void>> = [];

  // 1. Beta Server (`beta.cno.to`): fast path-derived probe (-v2 / exact) before downloading library.json
  const betaInfo = betaMetaRes?.data ?? null;
  const betaOrigin = (betaInfo?.origin || betaOrigins[0] || BAKED_BETA_ORIGINS[0]).replace(/\/+$/, "");
  const betaHasEp = !betaInfo?.episodes || betaInfo.episodes.length === 0 || betaInfo.episodes.includes(epNum);

  if (betaHasEp && (effectiveAlId || effectiveMalId || betaInfo?.available)) {
    tasks.push(
      (async () => {
        const peekStart = Date.now();
        const epTag = padEpisode(epNum);
        const fastFolders = deriveFastBetaFolders(betaInfo);

        let matchedUrl = "";
        let matchedBody = "";
        let matchedHeaders: Record<string, string> = {
          "User-Agent": BROWSER_USER_AGENT,
          "x-anitv-peek": "1",
        };
        let lastFailRes: Awaited<ReturnType<typeof httpText>> | null = null;

        const headerCandidates: Array<Record<string, string>> = [
          { "User-Agent": BROWSER_USER_AGENT, "x-anitv-peek": "1" },
          { "User-Agent": BROWSER_USER_AGENT, Referer: `${betaOrigin}/` },
        ];

        const tryFolder = async (folder: string): Promise<boolean> => {
          const url = `${betaOrigin}/hls/${folder}/E${epTag}/master.m3u8`;
          for (const hdrs of headerCandidates) {
            const res = await httpText(url, {
              headers: hdrs,
              timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
              cancelToken: req.cancelToken,
            });
            if (res.ok && isValidHlsPlaylist(res.body)) {
              matchedUrl = url;
              matchedBody = res.body;
              matchedHeaders = hdrs;
              return true;
            }
            lastFailRes = res;
          }
          return false;
        };

        for (const folder of fastFolders) {
          if (isCancelled(req.cancelToken)) return;
          if (await tryFolder(folder)) break;
        }

        if (!matchedUrl && !isCancelled(req.cancelToken)) {
          const libFolder = await getBetaLibraryFolder(betaOrigin, effectiveAlId, effectiveMalId, req, startedAt);
          if (libFolder && !fastFolders.includes(libFolder)) {
            await tryFolder(libFolder);
          }
        }

        if (matchedUrl && matchedBody) {
          const parsed = parseHlsMaster(matchedBody, matchedUrl);
          const audioLangs =
            parsed.audioTracks.length > 0
              ? [...new Set(parsed.audioTracks.map((t) => t.language))]
              : betaInfo?.audio?.includes("eng")
                ? ["ja", "en"]
                : ["ja"];
          const isDual = audioLangs.includes("ja") && audioLangs.includes("en");
          const wantDub = req.category === "dub";

          collector.emitSource(
            createStreamSource({
              url: matchedUrl,
              format: "hls",
              quality: parsed.bestQuality,
              codec: parsed.bestCodec,
              bitrate: parsed.bestBitrate,
              extensionId: EXTENSION_ID,
              providerAlias: "Ani.pm",
              server: "Beta Server (Cno.to)",
              category: wantDub ? "dub" : "sub",
              subType: wantDub && !isDual ? "dub" : "soft",
              presentation: isDual ? "dual-audio" : wantDub ? "dub" : "softsub",
              audioLangs,
              headers: matchedHeaders,
              audioTracks: parsed.audioTracks.length > 0 ? parsed.audioTracks : undefined,
              latencyMs: Date.now() - peekStart,
              serverBonus: 26,
            })
          );
        } else {
          const fail = lastFailRes as Awaited<ReturnType<typeof httpText>> | null;
          if (fail && !fail.ok) {
            const classified = classifyHttpFailure(fail);
            collector.diag(classified.code, "playlist", `Ani.pm Beta Server returned HTTP ${fail.status}`, {
              server: "Beta Server (Cno.to)",
              httpStatus: fail.status,
              retryable: classified.retryable,
            });
          }
        }
      })()
    );
  }

  // 2. Self-hosted `/api/anime/anipm-server/*.m3u8` packages when own flags are enabled
  const epPkg =
    packagesRes?.data?.episodes?.[String(epNum)] ?? bootstrap?.anipmPackages?.episodes?.[String(epNum)];
  if (epPkg) {
    const ownCandidates: Array<{ url?: string; category: AudioCategory; label: string }> = [
      { url: epPkg.subOwn ? epPkg.subMaster || epPkg.master : undefined, category: "sub", label: "Ani.pm Edge (Sub)" },
      { url: epPkg.dubOwn ? epPkg.dubMaster || epPkg.master : undefined, category: "dub", label: "Ani.pm Edge (Dub)" },
    ];
    for (const item of ownCandidates) {
      if (!item.url) continue;
      if (req.category !== "all" && req.category !== item.category) continue;
      const fullUrl = resolveUrl(activeOrigin, item.url);
      tasks.push(
        (async () => {
          const t0 = Date.now();
          const hdrs = buildBrowserHeaders(activeOrigin);
          const m3Res = await httpText(fullUrl, {
            headers: hdrs,
            timeoutMs: computeBudgetedTimeout(5_500, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });
          if (!m3Res.ok || !isValidHlsPlaylist(m3Res.body)) return;
          const parsed = parseHlsMaster(m3Res.body, fullUrl);
          collector.emitSource(
            createStreamSource({
              url: fullUrl,
              format: "hls",
              quality: parsed.bestQuality,
              codec: parsed.bestCodec,
              bitrate: parsed.bestBitrate,
              extensionId: EXTENSION_ID,
              providerAlias: "Ani.pm",
              server: item.label,
              category: item.category,
              subType: item.category === "dub" ? "dub" : "soft",
              presentation: item.category === "dub" ? "dub" : "softsub",
              audioLangs: item.category === "dub" ? ["en"] : ["ja"],
              headers: hdrs,
              latencyMs: Date.now() - t0,
              serverBonus: 24,
            })
          );
        })()
      );
    }
  }

  // 3. Settlar JSON API (`/api/embed/session`) for Sub, Hardsub, Dub & Subtitles
  if (bootstrap?.settlarSelection) {
    const seenSubUrls = new Set<string>();
    const settlarVariants: Array<{
      channel: "sub" | "subhard" | "dub" | "dubhard";
      category: AudioCategory;
      isHardsub: boolean;
      label: string;
    }> = [];

    if ((req.category === "all" || req.category === "sub") && bootstrap.availability?.sub !== false) {
      settlarVariants.push({ channel: "sub", category: "sub", isHardsub: false, label: "Settlar (Sub)" });
      if (epPkg?.subhard) {
        settlarVariants.push({ channel: "subhard", category: "sub", isHardsub: true, label: "Settlar (Hardsub)" });
      }
    }
    if ((req.category === "all" || req.category === "dub") && bootstrap.availability?.dub) {
      settlarVariants.push({ channel: "dub", category: "dub", isHardsub: false, label: "Settlar (Dub)" });
      if (epPkg?.dubhard) {
        settlarVariants.push({ channel: "dubhard", category: "dub", isHardsub: true, label: "Settlar (Dub Hardsub)" });
      }
    }

    for (const v of settlarVariants) {
      tasks.push(
        resolveSettlarChannel(
          activeOrigin,
          settlarOrigin,
          bootstrap.settlarSelection,
          epNum,
          v.channel,
          v.category,
          v.isHardsub,
          v.label,
          req,
          startedAt,
          collector,
          seenSubUrls
        )
      );
    }
  }

  await Promise.allSettled(tasks);
  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Ani.pm",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "anipm:"],

  getSettingsSchema(): SettingField[] {
    return SETTINGS_SCHEMA;
  },

  async resolveStreams(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
    return resolveStreamsInternal(req);
  },

  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({
      anime: req.anime,
      episode: req.episode,
      category: "sub",
      settings: req.settings,
      cancelToken: req.cancelToken,
      budgetMs: req.budgetMs,
      allowStale: req.allowStale,
      sink: req.sink,
    });
    return createEnvelope(res.data.subtitles, {
      startedAtMs: startedAt,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },

  async getSkipMarkers(req: SkipRequest): Promise<ResourceEnvelope<SkipMarker[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({
      anime: { id: req.id, ids: { primary: req.id, ...(req.ids ?? {}) }, title: req.id },
      episode: { number: req.episodeNumber || 1 },
      category: "sub",
      settings: req.settings,
      cancelToken: req.cancelToken,
      budgetMs: req.budgetMs,
      allowStale: req.allowStale,
    });
    return createEnvelope(res.data.skipMarkers, {
      startedAtMs: startedAt,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },
});
