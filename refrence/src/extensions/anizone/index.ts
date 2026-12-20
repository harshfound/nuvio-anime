/**
 * Vesper Extension — AniZone (Livewire Multi-Server HLS + Native .ass/.srt Subtitles + VTT Chapters)
 *
 * Pipeline (100% pure HTTP inside QuickJS):
 *   1. Searches `${origin}/anime?search=...&sort=title-asc` with stripped base titles first,
 *      parsing `@js($items)` payloads (plus `anmTitles` DOM fallback) via SDK year/format scoring.
 *   2. Resolves `${origin}/anime/{slug}/{ep}` (falling back to `${origin}/anime/{slug}` on 404).
 *   3. Extracts `vidstackPlayer` configs (plus `<media-player>` fallback) and switches any extra
 *      `setVideo(id)` Livewire servers concurrently using parsed CSRF + clean `Cookie` pairs.
 */

import {
  defineExtension,
  type AnimeFormat,
  type AudioCategory,
  type ResourceEnvelope,
  type SettingField,
  type SkipKind,
  type SkipMarker,
  type SkipRequest,
  type StreamBundle,
  type StreamPresentation,
  type StreamRequest,
  type SubtitleFormat,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  classifyHttpFailure,
  computeBudgetedTimeout,
  getHeader,
  getHost,
  httpText,
  isCancelled,
  readSettings,
  resolveMirrors,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import { buildSearchQueries, resolveBestAnimeMatch, type MatchCandidate } from "../../../../vesper-sdk/src/lib/identity";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
} from "../../../../vesper-sdk/src/lib/media";
import {
  decodeHtmlEntities,
  isCircuitOpen,
  recordCircuitFailure,
  recordCircuitSuccess,
} from "../../../../vesper-sdk/src/lib/net";

const EXTENSION_ID = "anizone";
const BAKED_ORIGINS = ["https://anizone.to"] as const;

interface AniZoneSettings extends Record<string, unknown> {
  customOrigin: string;
}

const DEFAULT_SETTINGS: AniZoneSettings = { customOrigin: "" };
const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "customOrigin",
    label: "Custom AniZone Origin",
    type: "text",
    default: "",
    description: "Optional mirror override for AniZone (e.g. https://anizone.to).",
  },
];

interface AniZoneSearchItem {
  slug?: string;
  main_title?: string;
  title_list?: Record<string, string>;
  type?: string;
  start_year?: number;
  episode_count?: number;
}

interface AniZoneSubtitleRaw {
  title?: string;
  format?: string;
  language?: string;
  default?: boolean;
  forced?: boolean | string;
  file?: string;
}

interface AniZonePlayerConfig {
  src?: string;
  chapter?: string;
  serverName?: string;
  subtitles?: AniZoneSubtitleRaw[];
}

interface VideoButtonSpec {
  id: number;
  label: string;
}

const FORMAT_MAP: Array<[string, AnimeFormat]> = [
  ["SPECIAL", "SPECIAL"],
  ["MOVIE", "MOVIE"],
  ["OVA", "OVA"],
  ["WEB", "ONA"],
  ["ONA", "ONA"],
  ["TV", "TV"],
];

function parseFormat(raw?: string): AnimeFormat {
  const up = (raw || "").toUpperCase();
  for (const [needle, fmt] of FORMAT_MAP) {
    if (up.includes(needle)) return fmt;
  }
  return "UNKNOWN";
}

function parseEmbeddedJson<T>(jsQuoted: string): T | null {
  if (!jsQuoted) return null;
  const decoded = decodeHtmlEntities(jsQuoted).replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, seq: string) => {
    if (seq.startsWith("u") && seq.length === 5) {
      return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
    }
    if (seq === "n") return "\n";
    if (seq === "r") return "\r";
    if (seq === "t") return "\t";
    return seq;
  });
  try {
    return JSON.parse(decoded) as T;
  } catch {
    return null;
  }
}

function extractCookieHeader(rawSetCookie: string): string {
  if (!rawSetCookie) return "";
  return rawSetCookie
    .split(/,(?=\s*[A-Za-z0-9_.-]+=)/)
    .map((part) => part.split(";")[0]?.trim() || "")
    .filter((pair) => pair.includes("="))
    .join("; ");
}

function parseSearchCards(html: string): MatchCandidate[] {
  const embedded = html.match(/items:\s*JSON\.parse\('((?:\\.|[^'])*)'\)/)?.[1];
  const parsedItems = embedded ? parseEmbeddedJson<AniZoneSearchItem[]>(embedded) : null;
  if (Array.isArray(parsedItems) && parsedItems.length > 0) {
    const candidates: MatchCandidate[] = [];
    for (const item of parsedItems) {
      const slug = item.slug?.trim();
      const main = item.main_title?.trim();
      if (!slug || !main) continue;
      const list = item.title_list ?? {};
      const synonyms = Object.values(list).filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      candidates.push({
        id: slug,
        title: list["1"] || main,
        titles: {
          primary: main,
          english: list["1"] || null,
          romaji: list["5"] || main,
          native: list["8"] || null,
          synonyms,
        },
        format: parseFormat(item.type),
        year: typeof item.start_year === "number" ? item.start_year : null,
        episodeCount: typeof item.episode_count === "number" ? item.episode_count : null,
      });
    }
    if (candidates.length > 0) return candidates;
  }

  // Fallback for markup-only index pages without embedded `@js($items)`
  const host = getHost();
  const out: MatchCandidate[] = [];
  for (const card of host.html.select(html, '[x-data*="anmTitles"]')) {
    const link = host.html.selectOne(card.html, 'a[href*="/anime/"]');
    const slug = link?.attrs?.href?.split("/").filter(Boolean).pop()?.trim();
    if (!slug) continue;
    const rawTitles = (card.attrs["x-data"] || "").match(/JSON\.parse\('((?:\\.|[^'])*)'\)/)?.[1];
    const titleObj = rawTitles ? parseEmbeddedJson<Record<string, string>>(rawTitles) : null;
    const synonyms = titleObj ? Object.values(titleObj).filter(Boolean) : [];
    const primary = synonyms[0] || decodeHtmlEntities(link?.text || slug).trim();
    out.push({ id: slug, title: primary, titles: { primary, synonyms } });
  }
  return out;
}

function buildOrderedQueries(req: StreamRequest | SubtitleRequest): string[] {
  const base = buildSearchQueries(req.anime);
  const queries: string[] = [];
  const push = (q?: string): void => {
    const trimmed = (q || "").trim();
    if (trimmed.length >= 2 && !queries.includes(trimmed)) queries.push(trimmed);
  };
  for (const q of base) {
    push(q.split(/[:\-–(]/)[0]?.replace(/\s*(?:season|\d+(?:st|nd|rd|th)\s+season|saison).*/gi, ""));
  }
  for (const q of base) push(q);
  return queries.slice(0, 4);
}

async function resolveShowSlug(
  req: StreamRequest | SubtitleRequest,
  origins: readonly string[],
  startedAt: number,
  collector: ReturnType<typeof createStreamCollector>
): Promise<{ slug: string; origin: string } | null> {
  const custom = req.anime.ids?.custom?.anizone || (req.anime.id.startsWith("anizone:") ? req.anime.id.slice(8) : "");
  if (custom) return { slug: custom, origin: origins[0] ?? BAKED_ORIGINS[0] };

  const swr = await withSwrCache<{ slug: string; origin: string } | null>(
    {
      key: `anizone:slug:v2:${req.anime.id}`,
      ttlMs: 12 * 60 * 60_000,
      staleWhileRevalidateMs: 48 * 60 * 60_000,
      allowStale: req.allowStale,
      shouldCache: (v) => Boolean(v?.slug),
    },
    async () => {
      let best: { slug: string; origin: string; score: number } | null = null;
      for (const q of buildOrderedQueries(req)) {
        if (isCancelled(req.cancelToken)) break;
        for (const origin of origins) {
          const circuitKey = `anizone:${origin}`;
          if (isCircuitOpen(circuitKey)) continue;

          const res = await httpText(`${origin}/anime?search=${encodeURIComponent(q)}&sort=title-asc`, {
            headers: buildBrowserHeaders(origin, { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" }),
            timeoutMs: computeBudgetedTimeout(10_500, req.budgetMs, startedAt),
            cancelToken: req.cancelToken,
          });
          if (!res.ok || !res.body) {
            const classified = classifyHttpFailure(res);
            if (res.status === 0 || res.status === 429 || res.status >= 500) {
              recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
            }
            collector.diag(classified.code, "search", `AniZone search returned HTTP ${res.status}`, {
              httpStatus: res.status,
              retryable: classified.retryable,
            });
            continue;
          }
          recordCircuitSuccess(circuitKey);

          const cands = parseSearchCards(res.body);
          const match = resolveBestAnimeMatch(req.anime, cands, 420);
          if (match && (!best || match.matchScore > best.score)) {
            best = { slug: match.id, origin, score: match.matchScore };
            if (match.matchScore >= 720) return { slug: best.slug, origin: best.origin };
          }
          if (cands.length > 0) break;
        }
      }
      return best ? { slug: best.slug, origin: best.origin } : null;
    }
  );
  return swr.value;
}

function parseServerButtons(html: string): VideoButtonSpec[] {
  const buttons: VideoButtonSpec[] = [];
  for (const node of getHost().html.select(html, 'button[wire\\:click*="setVideo"]')) {
    const idMatch = (node.attrs["wire:click"] || "").match(/setVideo\((\d+)\)/);
    if (!idMatch?.[1]) continue;
    const rawLabel = decodeHtmlEntities(node.text || "").replace(/\s+/g, " ").trim();
    const shortName = rawLabel.split(/\s+Source:/i)[0]?.trim() || `Server ${buttons.length + 1}`;
    buttons.push({ id: Number.parseInt(idMatch[1], 10), label: shortName });
  }
  return buttons;
}

function parsePlayerConfigs(html: string, defaultServerName?: string): AniZonePlayerConfig[] {
  const out: AniZonePlayerConfig[] = [];
  const re = /vidstackPlayer\(JSON\.parse\('((?:\\.|[^'])*)'\)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const cfg = m[1] ? parseEmbeddedJson<AniZonePlayerConfig>(m[1]) : null;
    if (cfg?.src?.startsWith("http")) {
      out.push({ ...cfg, serverName: defaultServerName || "AniZone HLS" });
    }
  }
  if (out.length > 0) return out;

  const host = getHost();
  const src =
    host.html.selectOne(html, "media-player[src]")?.attrs?.src ||
    html.match(/https:\/\/[^"'\s]+\/master\.m3u8/)?.[0];
  if (!src?.startsWith("http")) return [];

  const subtitles: AniZoneSubtitleRaw[] = host.html
    .select(html, "track[src]")
    .filter((t) => Boolean(t.attrs.src))
    .map((t) => ({
      file: t.attrs.src,
      title: t.attrs.label || t.attrs.srclang || "Subtitle",
      language: t.attrs.srclang || "en",
    }));
  return [{ src, subtitles, serverName: defaultServerName || "AniZone HLS" }];
}

function parseVttChapters(vtt: string): SkipMarker[] {
  const toSec = (ts?: string): number | null => {
    if (!ts) return null;
    const nums = ts.trim().split(":").map(Number.parseFloat);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    return nums.length === 3 ? nums[0]! * 3600 + nums[1]! * 60 + nums[2]! : nums.length === 2 ? nums[0]! * 60 + nums[1]! : null;
  };
  const kindOf = (label: string): SkipKind | null => {
    const low = label.toLowerCase();
    if (low === "op" || low.includes("opening") || low.includes("intro")) return "intro";
    if (low === "ed" || low.includes("ending") || low.includes("outro")) return "outro";
    return low.includes("recap") ? "recap" : null;
  };

  const out: SkipMarker[] = [];
  for (const block of vtt.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const idx = lines.findIndex((l) => l.includes("-->"));
    if (idx < 0) continue;
    const [startRaw, endRaw] = lines[idx]!.split("-->").map((s) => s.trim().split(/\s+/)[0]);
    const start = toSec(startRaw);
    const end = toSec(endRaw);
    const kind = kindOf(lines.slice(idx + 1).join(" "));
    if (start === null || end === null || !kind) continue;
    const marker = normalizeSkipMarker({ kind, startSeconds: start, endSeconds: end, source: EXTENSION_ID });
    if (marker) out.push(marker);
  }
  return out;
}

async function fetchAlternateServers(
  html: string,
  buttons: VideoButtonSpec[],
  origin: string,
  epUrl: string,
  cookieHeader: string,
  req: StreamRequest,
  startedAt: number
): Promise<AniZonePlayerConfig[]> {
  if (buttons.length <= 1 || !cookieHeader) return [];
  const host = getHost();
  const csrf = host.html.selectOne(html, "script[data-csrf]")?.attrs?.["data-csrf"] || "";
  const snapshot = host.html
    .select(html, "[wire\\:snapshot]")
    .map((n) => n.attrs["wire:snapshot"] || "")
    .find((s) => s.includes("pages.episode-show"));
  if (!csrf || !snapshot) return [];

  const decodedSnapshot = decodeHtmlEntities(snapshot);
  const batches = await Promise.all(
    buttons.slice(1, 5).map(async (btn) => {
      if (isCancelled(req.cancelToken)) return [];
      const res = await httpText(`${origin}/livewire/update`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "*/*",
          "Content-Type": "application/json",
          "X-Livewire": "",
          "X-CSRF-TOKEN": csrf,
          Origin: origin,
          Referer: epUrl,
          Cookie: cookieHeader,
        },
        body: JSON.stringify({
          _token: csrf,
          components: [{ snapshot: decodedSnapshot, updates: {}, calls: [{ path: "", method: "setVideo", params: [btn.id] }] }],
        }),
        timeoutMs: computeBudgetedTimeout(5_000, req.budgetMs, startedAt),
        cancelToken: req.cancelToken,
      });
      if (!res.ok || !res.body) return [];
      try {
        const parsed = JSON.parse(res.body) as { components?: Array<{ effects?: { html?: string } }> };
        const frag = parsed.components?.[0]?.effects?.html || "";
        return frag ? parsePlayerConfigs(frag, btn.label) : [];
      } catch {
        return [];
      }
    })
  );
  return batches.flat();
}

async function resolveEpisodeHtml(
  origin: string,
  slug: string,
  epNum: number,
  req: StreamRequest,
  startedAt: number
): Promise<{ res: Awaited<ReturnType<typeof httpText>>; url: string }> {
  const headers = buildBrowserHeaders(origin, {
    Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    Referer: `${origin}/anime/${slug}`,
  });
  const directUrl = `${origin}/anime/${encodeURIComponent(slug)}/${encodeURIComponent(String(epNum))}`;
  const res = await httpText(directUrl, {
    headers,
    timeoutMs: computeBudgetedTimeout(10_500, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  if (res.ok || res.status !== 404) return { res, url: directUrl };

  // Fallback for non-standard episode slugs (e.g. movies or specials listed on show index)
  const indexRes = await httpText(`${origin}/anime/${encodeURIComponent(slug)}`, {
    headers,
    timeoutMs: computeBudgetedTimeout(6_500, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  if (!indexRes.ok || !indexRes.body) return { res, url: directUrl };

  const links = getHost().html.select(indexRes.body, `a[href*="/anime/${slug}/"]`);
  const target =
    links.find((a) => new RegExp(`/${slug}/0*${epNum}(?:$|\\?)`).test(a.attrs.href || "")) ||
    (epNum === 1 ? links[0] : undefined);
  const altHref = target?.attrs?.href;
  if (!altHref) return { res, url: directUrl };

  const altUrl = altHref.startsWith("http") ? altHref : `${origin}${altHref.startsWith("/") ? "" : "/"}${altHref}`;
  const altRes = await httpText(altUrl, {
    headers,
    timeoutMs: computeBudgetedTimeout(8_000, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
  });
  return { res: altRes, url: altUrl };
}

function normalizeFmt(raw?: string): SubtitleFormat | undefined {
  const low = (raw || "").toLowerCase();
  return low === "ass" || low === "ssa" || low === "srt" || low === "vtt" ? low : undefined;
}

async function emitPlayerConfig(
  cfg: AniZonePlayerConfig,
  fallbackIndex: number,
  origin: string,
  req: StreamRequest,
  startedAt: number,
  collector: ReturnType<typeof createStreamCollector>
): Promise<void> {
  if (isCancelled(req.cancelToken) || !cfg.src) return;
  const serverName = cfg.serverName || `AniZone S${fallbackIndex + 1}`;
  const streamHeaders = { "User-Agent": BROWSER_USER_AGENT, Referer: `${origin}/`, Origin: origin };

  const t0 = Date.now();
  const [plRes, chapRes] = await Promise.all([
    httpText(cfg.src, { headers: streamHeaders, timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt), cancelToken: req.cancelToken }),
    cfg.chapter
      ? httpText(cfg.chapter, { headers: streamHeaders, timeoutMs: computeBudgetedTimeout(3_500, req.budgetMs, startedAt), cancelToken: req.cancelToken })
      : Promise.resolve(null),
  ]);

  if (chapRes?.ok && chapRes.body) {
    for (const marker of parseVttChapters(chapRes.body)) collector.emitSkip(marker);
  }
  if (!plRes.ok || !isValidHlsPlaylist(plRes.body)) {
    const classified = classifyHttpFailure(plRes);
    collector.diag(classified.code, "playlist", `AniZone playlist returned HTTP ${plRes.status}`, {
      server: serverName,
      url: cfg.src,
      httpStatus: plRes.status,
      retryable: classified.retryable,
    });
    return;
  }

  const parsed = parseHlsMaster(plRes.body, plRes.url || cfg.src);
  const audioTracks = parsed.audioTracks.length > 0 ? parsed.audioTracks : undefined;
  const audioLangs = audioTracks ? [...new Set(audioTracks.map((t) => t.language))] : ["ja"];
  const isDual = audioLangs.includes("ja") && audioLangs.includes("en");
  const category: AudioCategory = req.category === "dub" && audioLangs.includes("en") ? "dub" : "sub";
  const presentation: StreamPresentation = isDual ? "dual-audio" : category === "dub" ? "dub" : "softsub";

  const source = createStreamSource({
    url: cfg.src,
    format: "hls",
    quality: parsed.bestQuality,
    codec: parsed.bestCodec,
    bitrate: parsed.bestBitrate,
    extensionId: EXTENSION_ID,
    providerAlias: "AniZone",
    server: serverName,
    category,
    subType: category === "dub" && !isDual ? "dub" : "soft",
    presentation,
    audioLangs,
    headers: streamHeaders,
    audioTracks,
    latencyMs: Date.now() - t0,
    serverBonus: 22,
  });
  collector.emitSource(source);

  for (const sub of cfg.subtitles ?? []) {
    const subUrl = sub.file?.trim();
    if (!subUrl || !/^https?:\/\//i.test(subUrl)) continue;
    const track = normalizeSubtitleTrack({
      url: subUrl,
      label: sub.title || sub.language || "Subtitle",
      language: sub.language || "en",
      format: normalizeFmt(sub.format),
      isDefault: Boolean(sub.default),
      isForced: sub.forced === true || String(sub.forced).toLowerCase() === "yes",
      extensionId: EXTENSION_ID,
      sourceExtensionId: EXTENSION_ID,
      boundStreamId: source.streamId,
      isExternal: false,
      headers: streamHeaders,
    });
    if (track) collector.emitSubtitle(track);
  }
}

async function resolveStreamsInternal(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);
  const origins = resolveMirrors("anizone", BAKED_ORIGINS, settings.customOrigin);

  const show = await resolveShowSlug(req, origins, startedAt, collector);
  if (!show) {
    collector.diag("NO_MATCH", "search", `No AniZone match found for "${req.anime.title}".`);
    return collector.finalize();
  }

  const { res: epRes, url: epUrl } = await resolveEpisodeHtml(show.origin, show.slug, req.episode.number, req, startedAt);
  if (!epRes.ok || !epRes.body) {
    const classified = classifyHttpFailure(epRes);
    collector.diag(classified.code, "resolve", `AniZone episode page returned HTTP ${epRes.status}`, {
      url: epUrl,
      httpStatus: epRes.status,
      retryable: classified.retryable,
    });
    return collector.finalize();
  }

  const buttons = parseServerButtons(epRes.body);
  const primary = parsePlayerConfigs(epRes.body, buttons[0]?.label);
  const cookies = extractCookieHeader(getHeader(epRes.headers, "set-cookie"));
  const alternate = await fetchAlternateServers(epRes.body, buttons, show.origin, epUrl, cookies, req, startedAt);

  const seenSrc = new Set<string>();
  const configs = [...primary, ...alternate].filter((c) => Boolean(c.src) && !seenSrc.has(c.src!) && Boolean(seenSrc.add(c.src!)));
  if (configs.length === 0) {
    collector.diag("NO_SERVERS", "extract", `No AniZone player configs found at ${epUrl}.`);
    return collector.finalize();
  }

  await Promise.allSettled(configs.map((cfg, idx) => emitPlayerConfig(cfg, idx, show.origin, req, startedAt, collector)));
  return collector.finalize();
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "AniZone",
  version: "1.0.0",
  resources: ["streams", "subtitles", "skip"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "anizone:"],
  getSettingsSchema: () => SETTINGS_SCHEMA,
  resolveStreams: resolveStreamsInternal,
  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveStreamsInternal({ ...req, category: "sub" });
    return createEnvelope(res.data.subtitles, { startedAtMs: startedAt, diagnostics: res.diagnostics, partial: res.partial });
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
    return createEnvelope(res.data.skipMarkers, { startedAtMs: startedAt, diagnostics: res.diagnostics, partial: res.partial });
  },
});
