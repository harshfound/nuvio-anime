/**
 * Core contracts for modern Nuvio QuickJS anime plugins.
 *
 * Also declares the minimal text-only `fetch` bridge available inside
 * NuvioMobile / NuvioTV / NuvioDesktop / NuvioTVSmart QuickJS workers so
 * `tsconfig.json` can stay strictly on `lib: ["ES2020"]` with zero DOM globals.
 */

export interface QuickJsHeaders {
  get(name: string): string | null;
}

export interface QuickJsResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly url?: string;
  readonly headers?: QuickJsHeaders | Record<string, string | undefined>;
  text(): Promise<string>;
}

export interface QuickJsRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

declare global {
  function fetch(url: string, init?: QuickJsRequestInit): Promise<QuickJsResponse>;
  interface Console {
    debug?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
  }
  const console: Console;
}

export type MediaType = "movie" | "tv" | "series";
export type NormalizedMediaType = "movie" | "tv";
export type AnimeFormat = "TV" | "TV_SHORT" | "MOVIE" | "OVA" | "ONA" | "SPECIAL" | "UNKNOWN";
export type AudioMode = "sub" | "dub" | "dual" | "raw";
export type SubMode = "soft" | "hard" | "none";
export type StreamFormat = "hls" | "mp4";

export type FailureCode =
  | "CF_BLOCKED"
  | "HTTP_ERROR"
  | "NETWORK_ERROR"
  | "PARSE_ERROR"
  | "BUDGET_EXCEEDED"
  | "SIZE_LIMIT"
  | "NO_MATCH";

export interface Failure {
  readonly code: FailureCode;
  readonly message: string;
  readonly status?: number;
  readonly url?: string;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: Failure };

export interface NuvioSubtitle {
  readonly id: string;
  readonly url: string;
  readonly lang: string;
  readonly label?: string;
}

export interface NuvioStream {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly url: string;
  readonly quality: string;
  readonly headers: Record<string, string>;
  readonly size?: string;
  readonly subtitles?: NuvioSubtitle[];
}

export interface StreamCandidate {
  readonly providerName: string;
  readonly server: string;
  readonly url: string;
  readonly format: StreamFormat;
  readonly quality: string;
  readonly audio: AudioMode;
  readonly subMode: SubMode;
  readonly subLang?: string;
  readonly headers: Record<string, string>;
  readonly codec?: string;
  readonly bitrateBps?: number;
  readonly sizeBytes?: number;
  readonly durationMinutes?: number | null;
  readonly isTvSeries?: boolean;
  readonly latencyMs?: number;
  readonly size?: string;
  readonly subtitles?: readonly NuvioSubtitle[];
}

export interface AnimeTitles {
  readonly primary: string;
  readonly english: string | null;
  readonly romaji: string | null;
  readonly native: string | null;
  readonly synonyms: readonly string[];
}

export interface AnimeIdentity {
  readonly tmdbId: string;
  readonly mediaType: NormalizedMediaType;
  readonly isSeries: boolean;
  readonly requestedSeason: number;
  readonly requestedEpisode: number;
  /** AniList entry ID resolved for the exact target season/cour (when mapped). */
  readonly anilistId: number | null;
  readonly malId: number | null;
  readonly kitsuId: number | null;
  readonly imdbId: string | null;
  /** Episode number inside the resolved AniList entry (e.g. Cour 2 Ep 3). */
  readonly targetEpisode: number;
  /** Absolute episode number across a multi-season single-entry show (e.g. One Piece 1085). */
  readonly absoluteEpisode: number | null;
  readonly titles: AnimeTitles;
  readonly format: AnimeFormat;
  readonly year: number | null;
  readonly episodeCount: number | null;
  readonly durationMinutes?: number | null;
}

export interface UserConfig {
  readonly [key: string]: unknown;
}

export interface Budget {
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly softBudgetMs: number;
}

export interface ProviderContext {
  readonly providerId: string;
  readonly budget: Budget;
  readonly userConfig: UserConfig;
}

export interface HlsAudioTrack {
  readonly language: string;
  readonly name: string;
  readonly isDefault: boolean;
}

export interface HlsVariant {
  readonly url: string;
  readonly bandwidth: number;
  readonly width: number;
  readonly height: number;
  readonly quality: string;
  readonly codecs: string | null;
}

export interface ParsedHlsPlaylist {
  readonly isMaster: boolean;
  readonly bestQuality: string;
  readonly bestBitrateBps: number | undefined;
  readonly bestCodec: string | undefined;
  readonly variants: readonly HlsVariant[];
  readonly audioTracks: readonly HlsAudioTrack[];
}

export interface ManifestScraperEntry {
  readonly id: string;
  readonly name: string;
  readonly filename: string;
  readonly version: string;
  readonly supportedTypes: readonly NormalizedMediaType[];
  readonly enabled: boolean;
  readonly contentLanguage: readonly string[];
  readonly formats: readonly StreamFormat[];
}

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err<T>(
  code: FailureCode,
  message: string,
  extra?: { status?: number; url?: string }
): Result<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(extra?.status !== undefined ? { status: extra.status } : {}),
      ...(extra?.url !== undefined ? { url: extra.url } : {}),
    },
  };
}

export function normalizeMediaType(mediaType: string): NormalizedMediaType {
  return mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
}
