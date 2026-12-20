/**
 * AnimeX provider for modern Nuvio QuickJS runtime.
 *
 * Optimizations:
 * - Fail-fast ARM check first (zero AnimeX calls on non-anime TMDB IDs).
 * - When ARM returns 1 AniList ID, fetches `plyr.animex.one/__data.json` IN PARALLEL
 *   with `graphql.anilist.co` (cuts a full round-trip on seasonal S1 & movies).
 * - Soft-budget guard stops extra server probes after 10s when streams already exist.
 * - Full raw subtitle label/lang forwarded to canonical `normalizeSubtitles`.
 */

import { createBudget, DEFAULT_PROBE_BUDGET_MS, DEFAULT_SOFT_BUDGET_MS, elapsedMs, hasBudget } from "../../core/budget";
import { runBounded } from "../../core/concurrency";
import { isValidHlsPlaylist, parseHlsMaster } from "../../core/hls-parser";
import {
  BROWSER_USER_AGENT,
  debugLog,
  fetchJson,
  fetchText,
  isHttpUrl,
  parseUrlParts,
} from "../../core/http";
import { fetchArmEntries, parseIdentityRequest, resolveIdentityFromArm } from "../../core/identity";
import { buildStreams } from "../../core/stream-builder";
import { normalizeSubtitles } from "../../core/subtitles";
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

interface ProviderDescriptor { readonly id: string; readonly name: string; }
interface EpisodeMeta { readonly slug: string; readonly subProviders: readonly ProviderDescriptor[]; readonly dubProviders: readonly ProviderDescriptor[]; }
interface ServerJob { readonly type: "sub" | "dub"; readonly providerId: string; readonly label: string; }
interface AnimeXSourcesResponse {
  readonly sources?: readonly { readonly url?: string; readonly file?: string; readonly isM3U8?: boolean; readonly quality?: string | number }[];
  readonly tracks?: readonly { readonly url?: string; readonly file?: string; readonly label?: string; readonly lang?: string; readonly kind?: string }[];
  readonly headers?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDevalue(table: readonly unknown[], value: unknown, depth = 0): unknown {
  if (depth > 8 || typeof value !== "number" || value < 0 || value >= table.length) return value;
  const entry = table[value];
  if (entry === null || entry === undefined || typeof entry !== "object") return entry;
  if (Array.isArray(entry)) {
    return entry.map((item) => (typeof item === "number" ? resolveDevalue(table, item, depth + 1) : item));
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
    const name = typeof item["name"] === "string" && item["name"].trim().length > 0 ? item["name"].trim() : id;
    out.push({ id, name });
  }
  return out;
}

function parseEpisodeMeta(body: string): EpisodeMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (cause) {
    debugLog(PROVIDER_ID, "Invalid __data.json", cause instanceof Error ? cause.message : String(cause));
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
    const fallback = FALLBACK_PROVIDERS.map((id) => ({ id, name: id }));
    return {
      slug,
      subProviders: subProviders.length > 0 ? subProviders : fallback,
      dubProviders: dubProviders.length > 0 ? dubProviders : fallback,
    };
  }
  return null;
}

function resolveStreamHeaders(providerId: string, streamUrl: string, apiHeaders?: Record<string, string>): Record<string, string> {
  const host = parseUrlParts(streamUrl)?.host ?? "";
  const id = providerId.toLowerCase();
  if (id === "sora" || host.includes("krussdomi.com") || host.includes("birdstream")) {
    return { "User-Agent": BROWSER_USER_AGENT, Origin: "https://krussdomi.com" };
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
    if (!out["Referer"] && !out["referer"]) out["Referer"] = "https://animex.one/";
    return out;
  }
  if (!out["Referer"] && !out["referer"]) out["Referer"] = "https://megaplay.buzz/";
  if (!out["Origin"] && !out["origin"]) out["Origin"] = "https://megaplay.buzz";
  return out;
}

function registrableDomain(host: string): string {
  const parts = host.toLowerCase().split(".").filter((p) => p.length > 0);
  return parts.length <= 2 ? parts.join(".") : parts.slice(-2).join(".");
}

function isSubtitleHeaderCompatible(trackUrl: string, streamUrl: string, streamHeaders: Record<string, string>): boolean {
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
  return Boolean(subHost && streamHost && registrableDomain(subHost) === registrableDomain(streamHost));
}

function collectCompatibleSubtitles(
  tracks: AnimeXSourcesResponse["tracks"],
  streamUrl: string,
  streamHeaders: Record<string, string>
): NuvioSubtitle[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const filtered: { url: string; lang?: string; label?: string; kind?: string }[] = [];
  for (const raw of tracks) {
    if (!raw) continue;
    const url = (raw.url ?? raw.file ?? "").trim();
    if (!isHttpUrl(url)) continue;
    if (!isSubtitleHeaderCompatible(url, streamUrl, streamHeaders)) continue;
    filtered.push({ url, lang: raw.lang, label: raw.label, kind: raw.kind });
  }
  return normalizeSubtitles(filtered);
}

async function resolveEpisodeMeta(
  anilistId: number,
  epCandidates: readonly number[],
  budget: Budget
): Promise<{ meta: EpisodeMeta; activeEp: number; cfBlocked: boolean } | null> {
  for (const epNum of epCandidates) {
    if (!hasBudget(budget, 1_200)) break;
    const url = `${PLAYER_ORIGIN}/e/${encodeURIComponent(String(anilistId))}/${encodeURIComponent(String(epNum))}/__data.json`;
    const res = await fetchText(url, {
      headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json", Referer: `${PLAYER_ORIGIN}/` },
      budget, minRemainingMs: 1_000, maxBytes: 128_000,
    });
    if (!res.ok) {
      if (res.error.code === "CF_BLOCKED") {
        return { meta: { slug: "", subProviders: [], dubProviders: [] }, activeEp: epNum, cfBlocked: true };
      }
      continue;
    }
    const meta = parseEpisodeMeta(res.value.text);
    if (meta) return { meta, activeEp: epNum, cfBlocked: false };
  }
  return null;
}

async function fetchServerCandidates(
  slug: string,
  activeEp: number,
  job: ServerJob,
  durationMinutes: number | null | undefined,
  isTvSeries: boolean,
  hasAnyStream: () => boolean,
  budget: Budget
): Promise<StreamCandidate[]> {
  if (hasAnyStream() && elapsedMs(budget) >= DEFAULT_PROBE_BUDGET_MS) return [];
  const startedAtMs = Date.now();
  const url = `${API_ORIGIN}/rest/api/sources?id=${encodeURIComponent(slug)}&epNum=${encodeURIComponent(String(activeEp))}&type=${encodeURIComponent(job.type)}&providerId=${encodeURIComponent(job.providerId)}`;
  const res = await fetchJson<AnimeXSourcesResponse>(url, {
    headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json", Referer: `${PLAYER_ORIGIN}/`, Origin: PLAYER_ORIGIN },
    budget, minRemainingMs: 900, maxBytes: 256_000,
  });
  if (!res.ok) return [];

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
    let quality = typeof src.quality === "string" || typeof src.quality === "number" ? String(src.quality) : "auto";
    let codec: string | undefined;
    let bitrateBps: number | undefined;

    if (probeAsHls) {
      const m3u8Res = await fetchText(streamUrl, { headers: streamHeaders, budget, minRemainingMs: 800, maxBytes: 256_000 });
      if (!m3u8Res.ok || !isValidHlsPlaylist(m3u8Res.value.text)) continue;
      isHls = true;
      const parsed = parseHlsMaster(m3u8Res.value.text, m3u8Res.value.url || streamUrl);
      if (parsed.bestQuality !== "auto") quality = parsed.bestQuality;
      codec = parsed.bestCodec;
      bitrateBps = parsed.bestBitrateBps;
    }

    const subtitles = collectCompatibleSubtitles(rawTracks, streamUrl, streamHeaders);
    const subMode = subtitles.length > 0 ? "soft" : audio === "dub" ? "none" : "hard";
    out.push({
      providerName: PROVIDER_NAME,
      server: rawSources.length > 1 ? `${job.label} ${i + 1}` : job.label,
      url: streamUrl,
      format: isHls ? "hls" : "mp4",
      quality,
      codec,
      bitrateBps,
      durationMinutes,
      isTvSeries,
      audio,
      subMode,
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
  const reqRes = parseIdentityRequest(tmdbId, mediaType, season, episode);
  if (!reqRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${reqRes.error.code})`, reqRes.error.message);
    return [];
  }

  const armRes = await fetchArmEntries(reqRes.value.tmdbId, budget);
  if (!armRes.ok) {
    debugLog(PROVIDER_ID, `Identity failed (${armRes.error.code})`, armRes.error.message);
    return [];
  }

  // Parallel fast path: when ARM yields a single AniList ID on S1/movie, fetch AniList & AnimeX meta together
  const uniqueAlIds = Array.from(
    new Set(armRes.value.map((r) => r.anilist).filter((id): id is number => typeof id === "number" && id > 0))
  );
  const speculativeAlId: number | null =
    uniqueAlIds.length === 1 && reqRes.value.requestedSeason === 1 ? (uniqueAlIds[0] ?? null) : null;
  const speculativeEp = reqRes.value.requestedEpisode;

  const [idSettled, specMetaSettled] = await Promise.allSettled([
    resolveIdentityFromArm(reqRes.value, armRes.value, budget),
    speculativeAlId !== null ? resolveEpisodeMeta(speculativeAlId, [speculativeEp], budget) : Promise.resolve(null),
  ]);

  if (idSettled.status !== "fulfilled" || !idSettled.value.ok) return [];
  const identity = idSettled.value.value;
  if (identity.anilistId === null || identity.anilistId <= 0) return [];

  let resolved =
    speculativeAlId === identity.anilistId &&
    speculativeEp === identity.targetEpisode &&
    specMetaSettled.status === "fulfilled"
      ? specMetaSettled.value
      : null;

  if (!resolved) {
    const epCandidates = [identity.targetEpisode];
    if (identity.absoluteEpisode !== null && identity.absoluteEpisode > 0 && identity.absoluteEpisode !== identity.targetEpisode) {
      epCandidates.push(identity.absoluteEpisode);
    }
    resolved = await resolveEpisodeMeta(identity.anilistId, epCandidates, budget);
  }
  if (!resolved || resolved.cfBlocked || !resolved.meta.slug) return [];

  const jobs: ServerJob[] = [
    ...resolved.meta.subProviders.map((p) => ({ type: "sub" as const, providerId: p.id, label: p.name })),
    ...resolved.meta.dubProviders.map((p) => ({ type: "dub" as const, providerId: p.id, label: p.name })),
  ];

  let foundCount = 0;
  const isTvSeries = identity.isSeries && identity.format === "TV";
  const settled = await runBounded(
    jobs,
    async (job) => {
      const items = await fetchServerCandidates(
        resolved.meta.slug,
        resolved.activeEp,
        job,
        identity.durationMinutes,
        isTvSeries,
        () => foundCount > 0,
        budget
      );
      foundCount += items.length;
      return items;
    },
    { concurrency: 4, budget, minRemainingMs: 900 }
  );

  const candidates: StreamCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") candidates.push(...outcome.value);
  }
  return buildStreams(candidates);
}
