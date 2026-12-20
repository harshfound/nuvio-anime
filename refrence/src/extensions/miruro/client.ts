/**
 * Miruro Live HTTP/2 Wire Client (Proven Core Preserved)
 *
 * Preserves Miruro's hardened residential-IP / Android WebView transport:
 * - `.cx` -> `.bz` -> `.to` mirror failover (hydrated via OTA `mirrors.json` + safe baked fallbacks)
 * - Chrome/134 `Sec-CH-UA*` / `Sec-Fetch-*` header discipline over HTTP/2
 * - Base64-body Cloudflare challenge detection & stale `cf_clearance` force-refresh via WebView
 * - `/api/config` with SSR `window.__SSR_CONFIG__` HTML fallback
 * - Plain UTF-8 JSON with transparent XOR("miruro/catalog") + GZIP decompression
 * - Strict `/api/v1/anime?q=...&limit=15` search pagination discipline
 */

import type {
  AnimeFormat,
  AnimeIdentity,
  DiagnosticCode,
  HostHttpResponse,
} from "../../../../vesper-sdk/sdk";
import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  classifyHttpFailure,
  getCachedJson,
  getHost,
  httpBytes,
  httpText,
  isCancelled,
  isCloudflareChallenge,
  resolveMirrors,
  setCachedJson,
  solveChallengeCached,
} from "../../../../vesper-sdk/src/lib/host";
import {
  buildSearchQueries,
  resolveBestAnimeMatch,
  type MatchCandidate,
} from "../../../../vesper-sdk/src/lib/identity";
import {
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
} from "../../../../vesper-sdk/src/lib/net";

export const MIRURO_ORIGINS = [
  "https://www.miruro.cx",
  "https://www.miruro.bz",
  "https://www.miruro.to",
  "https://www.miruro.tv",
] as const;

export const MIRURO_XOR_KEY = "miruro/catalog";
const CONFIG_TTL_MS = 15 * 60_000;

export interface MiruroConfig {
  origin: string;
  streaming?: {
    proxyUrl?: string;
    fallbackProxyUrl?: string;
  };
  providerOrder?: string[];
  providerLabels?: Record<string, string>;
  providerFlags?: Record<string, boolean>;
}

export interface MiruroClientOptions {
  preferredOrigin?: string;
  timeoutMs?: number;
  cancelToken?: string;
  useWebView?: boolean;
}

export type MiruroApiResult<T> =
  | { ok: true; data: T; origin: string; elapsedMs: number }
  | {
      ok: false;
      code: DiagnosticCode;
      status: number;
      origin: string;
      message: string;
      retryable: boolean;
      hint?: string;
    };

export function getCandidateOrigins(preferredOrigin?: string): string[] {
  return resolveMirrors("miruro", MIRURO_ORIGINS, preferredOrigin);
}

/**
 * Performs an HTTP/2 request with cached `cf_clearance` cookie if present, and
 * automatically triggers a WebView clearance solve (with `forceRefresh` if a
 * cached cookie became stale) on Cloudflare challenge responses.
 */
async function requestWithCloudflareFallback(
  origin: string,
  path: string,
  opts: {
    binary: boolean;
    accept?: string;
    timeoutMs: number;
    cancelToken?: string;
    useWebView?: boolean;
  }
): Promise<HostHttpResponse> {
  const url = `${origin}${path}`;
  const cachedClearance = await getCachedJson<{ cookieHeader: string; userAgent: string }>(
    `cf_clearance:${origin}`
  );

  const makeHeaders = (clearance?: { cookieHeader: string; userAgent: string } | null) => {
    const h = buildBrowserHeaders(origin, {
      "User-Agent": clearance?.userAgent || BROWSER_USER_AGENT,
      "Sec-Fetch-Site": "same-origin",
      ...(opts.accept ? { Accept: opts.accept } : {}),
    });
    if (clearance?.cookieHeader) {
      h["Cookie"] = clearance.cookieHeader;
    }
    return h;
  };

  let res = opts.binary
    ? await httpBytes(url, {
        headers: makeHeaders(cachedClearance),
        timeoutMs: opts.timeoutMs,
        transport: "http2",
        cancelToken: opts.cancelToken,
      })
    : await httpText(url, {
        headers: makeHeaders(cachedClearance),
        timeoutMs: opts.timeoutMs,
        transport: "http2",
        cancelToken: opts.cancelToken,
      });

  if (isCloudflareChallenge(res) && opts.useWebView !== false) {
    const solved = await solveChallengeCached(origin, {
      timeoutMs: Math.min(opts.timeoutMs, 15_000),
      forceRefresh: Boolean(cachedClearance?.cookieHeader),
    });
    if (solved?.cookieHeader) {
      res = opts.binary
        ? await httpBytes(url, {
            headers: makeHeaders(solved),
            timeoutMs: opts.timeoutMs,
            transport: "http2",
            cancelToken: opts.cancelToken,
          })
        : await httpText(url, {
            headers: makeHeaders(solved),
            timeoutMs: opts.timeoutMs,
            transport: "http2",
            cancelToken: opts.cancelToken,
          });
    }
  }

  return res;
}

export async function getMiruroConfig(
  opts: MiruroClientOptions = {}
): Promise<MiruroApiResult<MiruroConfig>> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const origins = getCandidateOrigins(opts.preferredOrigin);
  let lastError: MiruroApiResult<MiruroConfig> = {
    ok: false,
    code: "CIRCUIT_OPEN",
    status: 0,
    origin: origins[0] ?? MIRURO_ORIGINS[0],
    message: "All Miruro origins are currently circuit-open.",
    retryable: true,
  };

  for (const origin of origins) {
    if (isCancelled(opts.cancelToken)) {
      return {
        ok: false,
        code: "CANCELLED",
        status: 499,
        origin,
        message: "Miruro config fetch cancelled.",
        retryable: false,
      };
    }

    const circuitKey = `miruro:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const cacheKey = `miruro:config:v2:${origin}`;
    const cached = await getCachedJson<MiruroConfig>(cacheKey);
    if (cached && cached.origin) {
      return { ok: true, data: cached, origin: cached.origin, elapsedMs: Date.now() - startedAt };
    }

    const apiRes = await requestWithCloudflareFallback(origin, "/api/config", {
      binary: false,
      accept: "application/json",
      timeoutMs,
      cancelToken: opts.cancelToken,
      useWebView: opts.useWebView,
    });

    if (apiRes.ok && apiRes.body) {
      try {
        const json = JSON.parse(apiRes.body) as Partial<MiruroConfig>;
        if (json && (json.streaming || json.providerOrder)) {
          const cfg: MiruroConfig = { ...json, origin };
          await setCachedJson(cacheKey, cfg, CONFIG_TTL_MS, CONFIG_TTL_MS);
          recordCircuitSuccess(circuitKey);
          return { ok: true, data: cfg, origin, elapsedMs: Date.now() - startedAt };
        }
      } catch {
        // Fall through to SSR HTML config extraction
      }
    }

    if (classifyHttpFailure(apiRes).code !== "CLOUDFLARE_CHALLENGE") {
      const htmlRes = await requestWithCloudflareFallback(origin, "/", {
        binary: false,
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        timeoutMs,
        cancelToken: opts.cancelToken,
        useWebView: opts.useWebView,
      });

      if (htmlRes.ok && htmlRes.body) {
        const m = htmlRes.body.match(/window\.__SSR_CONFIG__\s*=\s*(\{[\s\S]*?\});/);
        if (m?.[1]) {
          try {
            const json = JSON.parse(m[1]) as Partial<MiruroConfig>;
            const cfg: MiruroConfig = { ...json, origin };
            await setCachedJson(cacheKey, cfg, CONFIG_TTL_MS, CONFIG_TTL_MS);
            recordCircuitSuccess(circuitKey);
            return { ok: true, data: cfg, origin, elapsedMs: Date.now() - startedAt };
          } catch {
            // Malformed SSR JSON
          }
        }
      }

      const failureRes = !apiRes.ok ? apiRes : htmlRes;
      const classified = classifyHttpFailure(failureRes);
      recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
      lastError = {
        ok: false,
        code: classified.code,
        status: failureRes.status,
        origin,
        message: `Miruro config failed on ${origin} (HTTP ${failureRes.status}).`,
        retryable: classified.retryable,
        hint: classified.hint,
      };
    } else {
      const classified = classifyHttpFailure(apiRes);
      recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
      lastError = {
        ok: false,
        code: classified.code,
        status: apiRes.status,
        origin,
        message: `Miruro config blocked by Cloudflare on ${origin} (HTTP ${apiRes.status}).`,
        retryable: classified.retryable,
        hint: classified.hint,
      };
    }
  }

  return lastError;
}

export async function fetchMiruroJson<T>(
  path: string,
  opts: MiruroClientOptions = {}
): Promise<MiruroApiResult<T>> {
  const startedAt = Date.now();
  const host = getHost();
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const origins = getCandidateOrigins(opts.preferredOrigin);

  let lastError: MiruroApiResult<T> = {
    ok: false,
    code: "CIRCUIT_OPEN",
    status: 0,
    origin: origins[0] ?? MIRURO_ORIGINS[0],
    message: "All Miruro origins are currently circuit-open.",
    retryable: true,
  };

  for (const origin of origins) {
    if (isCancelled(opts.cancelToken)) {
      return {
        ok: false,
        code: "CANCELLED",
        status: 499,
        origin,
        message: "Miruro request cancelled.",
        retryable: false,
      };
    }

    const circuitKey = `miruro:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const res = await requestWithCloudflareFallback(origin, path, {
      binary: true,
      timeoutMs,
      cancelToken: opts.cancelToken,
      useWebView: opts.useWebView,
    });

    if (!res.ok) {
      let bodyText = res.body || "";
      if (!bodyText && res.bodyBase64) {
        try {
          bodyText = host.crypto.base64DecodeToUtf8(res.bodyBase64);
        } catch {
          bodyText = "";
        }
      }
      const classified = classifyHttpFailure({ ...res, body: bodyText });
      lastError = {
        ok: false,
        code: classified.code,
        status: res.status,
        origin,
        message: `${origin}${path} returned HTTP ${res.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      };
      if (classified.retryable || res.status === 0 || res.status === 403 || res.status === 429 || res.status >= 500) {
        recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
        continue;
      }
      return lastError;
    }

    const payloadB64 = res.bodyBase64 || "";
    if (!payloadB64) {
      lastError = {
        ok: false,
        code: "MALFORMED_RESPONSE",
        status: res.status,
        origin,
        message: `${origin}${path} returned an empty response body.`,
        retryable: true,
      };
      continue;
    }

    // 1. Try plain UTF-8 JSON first
    try {
      const plainText = host.crypto.base64DecodeToUtf8(payloadB64);
      const trimmed = plainText.trimStart();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const data = JSON.parse(trimmed) as T;
        recordCircuitSuccess(circuitKey);
        return { ok: true, data, origin, elapsedMs: Date.now() - startedAt };
      }
    } catch {
      // Expected for XOR+GZIP binary payloads
    }

    // 2. Decode XOR("miruro/catalog") + GZIP wire payload via native host bridge
    try {
      const decodedText = await host.compress.xorAndGunzipToUtf8(payloadB64, MIRURO_XOR_KEY);
      const data = JSON.parse(decodedText) as T;
      recordCircuitSuccess(circuitKey);
      return { ok: true, data, origin, elapsedMs: Date.now() - startedAt };
    } catch (err) {
      lastError = {
        ok: false,
        code: "MALFORMED_RESPONSE",
        status: res.status,
        origin,
        message: `Failed to decode Miruro payload from ${origin}${path}: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      };
    }
  }

  return lastError;
}

interface MiruroSearchEntry {
  id?: string | number;
  slug?: string;
  title?: string | { romaji?: string; english?: string; native?: string };
  title_english?: string;
  title_romaji?: string;
  title_native?: string;
  format?: string;
  type?: string;
  year?: number;
  seasonYear?: number;
  episodes?: number;
  external_ids?: {
    anilist?: number | string | Array<number | string>;
    mal?: number | string | Array<number | string>;
    kitsu?: number | string | Array<number | string>;
  };
  anilist_id?: number;
  mal_id?: number;
  kitsu_id?: number;
}

function parseMiruroFormat(raw?: string): AnimeFormat {
  const up = (raw || "").toUpperCase();
  if (up === "MOVIE") return "MOVIE";
  if (up === "OVA") return "OVA";
  if (up === "ONA") return "ONA";
  if (up === "SPECIAL") return "SPECIAL";
  if (up === "TV_SHORT") return "TV_SHORT";
  if (up === "TV") return "TV";
  return "UNKNOWN";
}

function toInt(v: unknown): number | null {
  const first = Array.isArray(v) ? v[0] : v;
  const n = typeof first === "number" ? first : typeof first === "string" ? Number.parseInt(first, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function resolveMiruroAnimeId(
  anime: AnimeIdentity,
  opts: MiruroClientOptions = {}
): Promise<MiruroApiResult<string>> {
  const startedAt = Date.now();
  const defaultOrigin = getCandidateOrigins(opts.preferredOrigin)[0] ?? MIRURO_ORIGINS[0];

  if (anime.ids?.custom?.miruro) {
    return { ok: true, data: anime.ids.custom.miruro, origin: defaultOrigin, elapsedMs: 0 };
  }

  const alId = anime.ids?.anilist ?? null;
  const malId = anime.ids?.mal ?? null;

  if (alId) {
    const cached = await getCachedJson<string>(`miruro:id:al:${alId}`);
    if (cached) return { ok: true, data: cached, origin: defaultOrigin, elapsedMs: 0 };
  }
  if (malId) {
    const cached = await getCachedJson<string>(`miruro:id:mal:${malId}`);
    if (cached) return { ok: true, data: cached, origin: defaultOrigin, elapsedMs: 0 };
  }

  const queries = buildSearchQueries(anime);
  let bestId: string | null = null;
  let bestScore = -1;
  let bestOrigin = defaultOrigin;
  let lastError: MiruroApiResult<string> = {
    ok: false,
    code: "NO_MATCH",
    status: 404,
    origin: defaultOrigin,
    message: `No Miruro match found for "${anime.title}".`,
    retryable: false,
  };

  for (const q of queries) {
    if (isCancelled(opts.cancelToken)) {
      return {
        ok: false,
        code: "CANCELLED",
        status: 499,
        origin: defaultOrigin,
        message: "Miruro search cancelled.",
        retryable: false,
      };
    }

    // MUST use limit=15 — other limits return HTTP 400 on Miruro /api/v1/anime
    const res = await fetchMiruroJson<unknown>(
      `/api/v1/anime?q=${encodeURIComponent(q)}&limit=15`,
      opts
    );
    if (!res.ok) {
      lastError = res;
      if (res.code === "CLOUDFLARE_CHALLENGE" || res.code === "CIRCUIT_OPEN" || res.code === "CANCELLED") {
        break;
      }
      continue;
    }

    const rawList: MiruroSearchEntry[] = Array.isArray(res.data)
      ? res.data
      : Array.isArray((res.data as { data?: unknown[] })?.data)
        ? ((res.data as { data: MiruroSearchEntry[] }).data)
        : Array.isArray((res.data as { results?: unknown[] })?.results)
          ? ((res.data as { results: MiruroSearchEntry[] }).results)
          : [];

    const candidates: MatchCandidate[] = [];
    for (const item of rawList) {
      const idVal = item.id !== undefined && item.id !== null ? String(item.id) : item.slug || "";
      if (!idVal) continue;

      const tObj = typeof item.title === "object" && item.title ? item.title : null;
      const primaryTitle =
        (typeof item.title === "string" ? item.title : null) ||
        tObj?.english ||
        tObj?.romaji ||
        item.title_english ||
        item.title_romaji ||
        idVal;

      const candAl = toInt(item.external_ids?.anilist ?? item.anilist_id);
      const candMal = toInt(item.external_ids?.mal ?? item.mal_id);
      const candKitsu = toInt(item.external_ids?.kitsu ?? item.kitsu_id);

      if (candAl) void setCachedJson(`miruro:id:al:${candAl}`, idVal, 12 * 60 * 60_000, 48 * 60 * 60_000);
      if (candMal) void setCachedJson(`miruro:id:mal:${candMal}`, idVal, 12 * 60 * 60_000, 48 * 60 * 60_000);

      candidates.push({
        id: idVal,
        title: primaryTitle,
        titles: {
          primary: primaryTitle,
          english: tObj?.english ?? item.title_english ?? null,
          romaji: tObj?.romaji ?? item.title_romaji ?? null,
          native: tObj?.native ?? item.title_native ?? null,
        },
        ids: {
          anilist: candAl,
          mal: candMal,
          kitsu: candKitsu,
        },
        format: parseMiruroFormat(item.format || item.type),
        year: toInt(item.year ?? item.seasonYear),
        episodeCount: toInt(item.episodes),
      });
    }

    const match = resolveBestAnimeMatch(anime, candidates, 400);
    if (match && match.matchScore > bestScore) {
      bestScore = match.matchScore;
      bestId = match.id;
      bestOrigin = res.origin;
      if (match.matchScore >= 780) break;
    }
  }

  if (bestId && bestScore >= 400) {
    if (alId) await setCachedJson(`miruro:id:al:${alId}`, bestId, 12 * 60 * 60_000, 48 * 60 * 60_000);
    if (malId) await setCachedJson(`miruro:id:mal:${malId}`, bestId, 12 * 60 * 60_000, 48 * 60 * 60_000);
    return { ok: true, data: bestId, origin: bestOrigin, elapsedMs: Date.now() - startedAt };
  }

  return lastError;
}
