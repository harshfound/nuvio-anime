/**
 * AnimeX provider for modern Nuvio QuickJS runtime.
 *
 * Pipeline:
 * 1. Resolves TMDB -> AniList ID + exact target episode (`resolveAnimeIdentity`).
 * 2. Fetches SvelteKit `__data.json` from `plyr.animex.one/e/<anilistId>/<ep>/__data.json`
 *    and resolves devalue table references (depth-limited to 8) for slug + server lists.
 * 3. Queries `pp.animex.one/rest/api/sources` across sub/dub servers (bounded concurrency 4)
 *    with strict per-CDN header scoping:
 *    - `sora` / `krussdomi.com`: `Origin: https://krussdomi.com` ONLY (NO `Referer`)
 *    - `zuna` / `dramahot`: `User-Agent` ONLY
 *    - `nero` / `megavid`: `Referer: https://animex.one/`
 *    - `yuki` / `megaplay`: `Referer` + `Origin` `https://megaplay.buzz`
 * 4. Validates HLS playlists live and only attaches subtitle tracks whose CDN headers
 *    are compatible with the emitted stream headers.
 */

import { createBudget, DEFAULT_SOFT_BUDGET_MS, hasBudget } from "../../core/budget";
import { runBounded } from "../../core/concurrency";
import { isValidHlsPlaylist, parseHlsMaster } from "../../core/hls-parser";
import {
  BROWSER_USER_AGENT,
  debugLog,
  fetchJson,
  isHttpUrl,
  parseUrlParts,
  fetchText,
} from "../../core/http";
import { resolveAnimeIdentity } from "../../core/identity";
import { buildStreams } from "../../core/stream-builder";
import type {
  AudioMode,
  Budget,
  NuvioStream,
  NuvioSubtitle,
  StreamCandidate,
  UserConfig,
} from "../../core/types";

const PROVIDER_ID = "animex";
const PROVIDER_NAME = "AnimeX";
const PLAYER_ORIGIN = "https://plyr.animex.one";
const API_ORIGIN = "https://pp.animex.one";
const FALLBACK_PROVIDERS = ["nero", "yuki", "sora"] as const;

interface ProviderDescriptor {
  readonly id: string;
  readonly name: string;
}

interface EpisodeMeta {
  readonly slug: string;
  readonly subProviders: readonly ProviderDescriptor[];
  readonly dubProviders: readonly ProviderDescriptor[];
}

interface ServerJob {
  readonly type: "sub" | "dub";
  readonly providerId: string;
  readonly label: string;
}

interface AnimeXSourcesResponse {
  readonly sources?: readonly {
    readonly url?: string;
    readonly file?: string;
    readonly isM3U8?: boolean;
    readonly quality?: string | number;
  }[];
  readonly tracks?: readonly {
    readonly url?: string;
    readonly file?: string;
    readonly label?: string;
    readonly lang?: string;
    readonly kind?: string;
  }[];
  readonly headers?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDevalue(table: readonly unknown[], value: unknown, depth = 0): unknown {
  if (depth > 8 || typeof value !== "number" || value < 0 || value >= table.length) {
    return value;
  }
  const entry = table[value];
  if (entry === null || entry === undefined || typeof entry !== "object") {
    return entry;
  }
  if (Array.isArray(entry)) {
    return entry.map((item) =>
      typeof item === "number" ? resolveDevalue(table, item, depth + 1) : item
    );
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(entry)) {
    const child = (entry as Record<string, unknown>)[key];
    out[key] = typeof child === "number" ? resolveDevalue(table, child, depth + 1) : child;
  }
  return out;
}

function mapProviderList(raw: unknown): ProviderDescriptor[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderDescriptor[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item["id"] === "string" ? item["id"].trim().toLowerCase() : "";
    if (!id) continue;
    const name = typeof item["name"] === "string" && item["name"].trim().length > 0
      ? item["name"].trim()
      : id.toUpperCase();
    out.push({ id, name });
  }
  return out;
}

function parseEpisodeMeta(body: string): EpisodeMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    debugLog(PROVIDER_ID, "Invalid __data.json", message);
    return null;
  }

  if (!isRecord(parsed) || !Array.isArray(parsed["nodes"])) return null;
  for (const node of parsed["nodes"]) {
    if (!isRecord(node) || !Array.isArray(node["data"]) || node["data"].length === 0) continue;
    const root = resolveDevalue(node["data"], 0);
    if (!isRecord(root)) continue;
    const slug = typeof root["id"] === "string" ? root["id"].trim() : "";
    if (!slug) continue;

    const servers = isRecord(root["servers"]) ? root["servers"] : null;
    const subProviders = mapProviderList(servers?.["subProviders"]);
    const dubProviders = mapProviderList(servers?.["dubProviders"]);
    const fallbackList = FALLBACK_PROVIDERS.map((id) => ({ id, name: id.toUpperCase() }));

    return {
      slug,
      subProviders: subProviders.length > 0 ? subProviders : fallbackList,
      dubProviders: dubProviders.length > 0 ? dubProviders : fallbackList,
    };
  }
  return null;
}

function resolveStreamHeaders(
  providerId: string,
  streamUrl: string,
  apiHeaders: Record<string, string> | undefined
): Record<string, string> {
  const host = parseUrlParts(streamUrl)?.host ?? "";
  const id = providerId.toLowerCase();

  if (id === "sora" || host.includes("krussdomi.com") || host.includes("birdstream")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: "https://krussdomi.com",
    };
  }
  if (id === "zuna" || host.includes("dramahot")) {
    return { "User-Agent": BROWSER_USER_AGENT };
  }

  const out: Record<string, string> = { "User-Agent": BROWSER_USER_AGENT };
  if (apiHeaders) {
    for (const key of Object.keys(apiHeaders)) {
      const value = apiHeaders[key];
      if (typeof value === "string" && value.length > 0) out[key] = value;
    }
  }

  if (id === "nero" || host.includes("megavid")) {
    if (!out["Referer"] && !out["referer"]) {
      out["Referer"] = "https://animex.one/";
    }
    return out;
  }

  if (!out["Referer"] && !out["referer"]) {
    out["Referer"] = "https://megaplay.buzz/";
  }
  if (!out["Origin"] && !out["origin"]) {
    out["Origin"] = "https://megaplay.buzz";
  }
  return out;
}

function getRegistrableDomain(host: string): string {
  const parts = host.toLowerCase().split(".").filter((p) => p.length > 0);
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function isThumbnailTrack(raw: {
  readonly url?: string;
  readonly file?: string;
  readonly label?: string;
  readonly kind?: string;
}): boolean {
  const kind = (raw.kind ?? "").toLowerCase();
  if (kind === "thumbnails" || kind === "chapters" || kind === "metadata") return true;
  const label = (raw.label ?? "").toLowerCase();
  if (label.includes("thumb") || label.includes("sprite") || label.includes("preview")) return true;
  const url = (raw.url ?? raw.file ?? "").toLowerCase();
  return /\/preview\/|thumbnails?\.vtt|sprite/i.test(url);
}

/**
 * Only attach subtitles whose CDN header requirements match the stream's headers.
 * Prevents attaching `mysubsplay.com` (requires `megaplay.buzz`) or foreign 403 hosts
 * (e.g. `dramahot.top` / `emeralddrift.world`) onto `megavid`/`nero` streams.
 */
function isSubtitleHeaderCompatible(
  trackUrl: string,
  streamUrl: string,
  streamHeaders: Record<string, string>
): boolean {
  const subHost = parseUrlParts(trackUrl)?.host ?? "";
  const streamHost = parseUrlParts(streamUrl)?.host ?? "";
  const referer = (streamHeaders["Referer"] ?? streamHeaders["referer"] ?? "").toLowerCase();
  const origin = (streamHeaders["Origin"] ?? streamHeaders["origin"] ?? "").toLowerCase();

  if (subHost.includes("mysubsplay.com") || subHost.includes("megaplay")) {
    return referer.includes("megaplay.buzz") || origin.includes("megaplay.buzz");
  }
  if (subHost.includes("krussdomi.com") || subHost.includes("birdstream")) {
    return origin.includes("krussdomi.com") && referer.length === 0;
  }
  if (subHost && streamHost) {
    return getRegistrableDomain(subHost) === getRegistrableDomain(streamHost);
  }
  return false;
}

function collectCompatibleSubtitles(
  tracks: AnimeXSourcesResponse["tracks"],
  streamUrl: string,
  streamHeaders: Record<string, string>
): NuvioSubtitle[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const out: NuvioSubtitle[] = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const raw = tracks[i];
    if (!raw || isThumbnailTrack(raw)) continue;
    const url = (raw.url ?? raw.file ?? "").trim();
    if (!isHttpUrl(url)) continue;
    if (!isSubtitleHeaderCompatible(url, streamUrl, streamHeaders)) continue;

    const rawLang = (raw.lang ?? raw.label ?? "en").trim().toLowerCase();
    const lang = rawLang.slice(0, 8) || "en";
    out.push({
      id: `animex-${lang}-${i + 1}`,
      url,
      lang,
    });
  }
  return out;
}

async function resolveEpisodeMeta(
  anilistId: number,
  episodeCandidates: readonly number[],
  budget: Budget
): Promise<{ meta: EpisodeMeta; activeEp: number; cfBlocked: boolean } | null> {
  for (const epNum of episodeCandidates) {
    if (!hasBudget(budget, 1_500)) break;
    const url = `${PLAYER_ORIGIN}/e/${encodeURIComponent(String(anilistId))}/${encodeURIComponent(String(epNum))}/__data.json`;
    const res = await fetchText(url, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: `${PLAYER_ORIGIN}/`,
      },
      budget,
      minRemainingMs: 1_200,
      maxBytes: 128_000,
    });
    if (!res.ok) {
      debugLog(PROVIDER_ID, `Meta ep ${epNum} failed (${res.error.code})`, res.error.message);
      if (res.error.code === "CF_BLOCKED") {
        return { meta: { slug: "", subProviders: [], dubProviders: [] }, activeEp: epNum, cfBlocked: true };
      }
      continue;
    }
    const meta = parseEpisodeMeta(res.value.text);
    if (meta) {
      return { meta, activeEp: epNum, cfBlocked: false };
    }
  }
  return null;
}

async function fetchServerCandidates(
  slug: string,
  activeEp: number,
  job: ServerJob,
  budget: Budget
): Promise<StreamCandidate[]> {
  const startedAtMs = Date.now();
  const url =
    `${API_ORIGIN}/rest/api/sources?id=${encodeURIComponent(slug)}` +
    `&epNum=${encodeURIComponent(String(activeEp))}` +
    `&type=${encodeURIComponent(job.type)}` +
    `&providerId=${encodeURIComponent(job.providerId)}`;

  const res = await fetchJson<AnimeXSourcesResponse>(url, {
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
      Referer: `${PLAYER_ORIGIN}/`,
      Origin: PLAYER_ORIGIN,
    },
    budget,
    minRemainingMs: 1_000,
    maxBytes: 256_000,
  });
  if (!res.ok) {
    debugLog(PROVIDER_ID, `${job.label} (${job.type}) failed (${res.error.code})`, res.error.message);
    return [];
  }

  const rawSources = Array.isArray(res.value.sources) ? res.value.sources : [];
  const rawTracks = Array.isArray(res.value.tracks) ? res.value.tracks : [];
  const audio: AudioMode = job.type === "dub" ? "dub" : "sub";
  const out: StreamCandidate[] = [];

  for (let i = 0; i < rawSources.length; i += 1) {
    const src = rawSources[i];
    if (!src) continue;
    const streamUrl = (src.url ?? src.file ?? "").trim();
    if (!isHttpUrl(streamUrl)) continue;

    const streamHeaders = resolveStreamHeaders(job.providerId, streamUrl, res.value.headers);
    const isDirectVideo = /\.(?:mp4|mkv|webm)(?:[?#]|$)/i.test(streamUrl);
    const probeAsHls = Boolean(src.isM3U8 || /\.m3u8(?:[?#]|$)/i.test(streamUrl) || !isDirectVideo);
    let isHls = false;
    let quality = typeof src.quality === "string" || typeof src.quality === "number"
      ? String(src.quality)
      : "auto";
    let codec: string | undefined;
    let bitrateBps: number | undefined;

    if (probeAsHls) {
      const m3u8Res = await fetchText(streamUrl, {
        headers: streamHeaders,
        budget,
        minRemainingMs: 800,
        maxBytes: 256_000,
      });
      if (!m3u8Res.ok || !isValidHlsPlaylist(m3u8Res.value.text)) {
        if (!m3u8Res.ok) {
          debugLog(PROVIDER_ID, `${job.label} playlist failed (${m3u8Res.error.code})`, m3u8Res.error.message);
        }
        continue;
      }
      isHls = true;
      const parsed = parseHlsMaster(m3u8Res.value.text, m3u8Res.value.url || streamUrl);
      if (parsed.bestQuality !== "auto") quality = parsed.bestQuality;
      codec = parsed.bestCodec;
      bitrateBps = parsed.bestBitrateBps;
    }

    const subtitles = collectCompatibleSubtitles(rawTracks, streamUrl, streamHeaders);
    const subMode = subtitles.length > 0 ? "soft" : audio === "dub" ? "none" : "hard";
    const serverLabel = rawSources.length > 1 ? `${job.label} ${i + 1}` : job.label;

    out.push({
      providerName: PROVIDER_NAME,
      server: serverLabel,
      url: streamUrl,
      format: isHls ? "hls" : "mp4",
      quality,
      codec,
      bitrateBps,
      audio,
      subMode,
      ...(audio === "sub" && subMode === "hard" ? { subLang: "en" } : {}),
      headers: streamHeaders,
      latencyMs: Date.now() - startedAtMs,
      ...(subtitles.length > 0 ? { subtitles } : {}),
    });
  }

  return out;
}

export async function getStreams(
  tmdbId: string | number,
  mediaType: string,
  season?: string | number,
  episode?: string | number,
  _userConfig: UserConfig = {}
): Promise<NuvioStream[]> {
  const budget = createBudget(DEFAULT_SOFT_BUDGET_MS);
  const idRes = await resolveAnimeIdentity(tmdbId, mediaType, season, episode, budget);
  if (!idRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${idRes.error.code})`, idRes.error.message);
    return [];
  }

  const identity = idRes.value;
  if (identity.anilistId === null || identity.anilistId <= 0) {
    return [];
  }

  const episodeCandidates: number[] = [identity.targetEpisode];
  if (
    identity.absoluteEpisode !== null &&
    identity.absoluteEpisode > 0 &&
    identity.absoluteEpisode !== identity.targetEpisode
  ) {
    episodeCandidates.push(identity.absoluteEpisode);
  }

  const resolved = await resolveEpisodeMeta(identity.anilistId, episodeCandidates, budget);
  if (!resolved || resolved.cfBlocked || !resolved.meta.slug) {
    return [];
  }

  const jobs: ServerJob[] = [];
  for (const p of resolved.meta.subProviders) {
    jobs.push({ type: "sub", providerId: p.id, label: p.name });
  }
  for (const p of resolved.meta.dubProviders) {
    jobs.push({ type: "dub", providerId: p.id, label: p.name });
  }

  const settled = await runBounded(
    jobs,
    (job) => fetchServerCandidates(resolved.meta.slug, resolved.activeEp, job, budget),
    { concurrency: 4, budget, minRemainingMs: 1_000 }
  );

  const candidates: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      candidates.push(...outcome.value);
    }
  }

  return buildStreams(candidates);
}
