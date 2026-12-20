/**
 * Phase 1 unit tests for `src/core/*` and the real QuickJS WASM sandbox harness.
 * Bundles `src/core/` modules in memory with `esbuild` (zero compiled artifacts left behind).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { build } from "esbuild";
import { runBundleInQuickJs } from "./quickjs-sandbox.mjs";

async function loadCoreModule(entryPath) {
  const result = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2020",
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(dataUrl);
}

describe("Core Runtime Modules", () => {
  it("budget: enforces monotonic deadline without timers", async () => {
    const { createBudget, hasBudget, remainingMs, elapsedMs } = await loadCoreModule("src/core/budget.ts");
    const budget = createBudget(10_000, 1_000);
    assert.equal(remainingMs(budget, 1_000), 10_000);
    assert.equal(remainingMs(budget, 9_500), 1_500);
    assert.equal(elapsedMs(budget, 3_250), 2_250);
    assert.equal(hasBudget(budget, 500, 10_500), true);
    assert.equal(hasBudget(budget, 500, 10_600), false);
    assert.equal(remainingMs(budget, 20_000), 0);
  });

  it("concurrency: caps workers at 4 and settles all branches including rejections", async () => {
    const { runBounded } = await loadCoreModule("src/core/concurrency.ts");
    let active = 0;
    let peak = 0;
    const settled = await runBounded(
      [1, 2, 3, 4, 5, 6],
      async (n) => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        if (n === 3) throw new Error("boom");
        return n * 10;
      },
      { concurrency: 99 } // Must clamp to MAX_PROVIDER_CONCURRENCY (4)
    );
    assert.ok(peak <= 4, `Expected peak concurrency <= 4, got ${peak}`);
    assert.equal(settled.length, 6);
    assert.equal(settled[0].status, "fulfilled");
    assert.equal(settled[0].value, 10);
    assert.equal(settled[2].status, "rejected");
    assert.equal(settled[5].status, "fulfilled");
    assert.equal(settled[5].value, 60);
  });

  it("http: URL resolving, CF challenge detection, and strict Krussdomi header scoping", async () => {
    const { resolveUrl, isCloudflareChallenge, buildCdnHeaders, parseUrlParts } = await loadCoreModule(
      "src/core/http.ts"
    );
    assert.equal(
      resolveUrl("https://cdn.example.com/hls/abc/master.m3u8", "1080/index.m3u8"),
      "https://cdn.example.com/hls/abc/1080/index.m3u8"
    );
    assert.equal(
      resolveUrl("https://cdn.example.com/hls/abc/master.m3u8", "/v2/seg.ts"),
      "https://cdn.example.com/v2/seg.ts"
    );
    assert.equal(
      resolveUrl("https://cdn.example.com/a/b", "https:////other.example/x.m3u8"),
      "https://other.example/x.m3u8"
    );
    assert.equal(parseUrlParts("https://krussdomi.com/cat/123")?.origin, "https://krussdomi.com");

    // Cloudflare detection
    assert.equal(isCloudflareChallenge(403, { "cf-mitigated": "challenge" }, ""), true);
    assert.equal(
      isCloudflareChallenge(403, {}, "<html><title>Just a moment...</title></html>"),
      true
    );
    assert.equal(isCloudflareChallenge(503, { "cf-ray": "abc123" }, "<!DOCTYPE html><html>"), true);
    assert.equal(isCloudflareChallenge(200, { "cf-ray": "abc123" }, '{"ok":true}'), false);
    assert.equal(isCloudflareChallenge(404, {}, "Not found"), false);

    // Krussdomi must NEVER receive Referer
    const krussHeaders = buildCdnHeaders("https://srv.krussdomi.com/master.m3u8", {
      referer: "https://kaa.lt/",
      origin: "https://krussdomi.com",
    });
    assert.equal(krussHeaders.Origin, "https://krussdomi.com");
    assert.equal(krussHeaders.Referer, undefined);

    const dramahotHeaders = buildCdnHeaders("https://hls.dramahot.top/x.m3u8", {
      referer: "https://animex.one/",
    });
    assert.equal(dramahotHeaders.Referer, undefined);
    assert.equal(dramahotHeaders.Origin, undefined);
  });

  it("html-utils: decodes entities and extracts astro-island attributes linearly", async () => {
    const { decodeHtmlEntities, extractAttr, extractOpeningTags, extractBalancedArray } =
      await loadCoreModule("src/core/html-utils.ts");
    assert.equal(decodeHtmlEntities("A &amp; B &#x27;C&#39; &quot;D&quot;"), `A & B 'C' "D"`);
    const tags = extractOpeningTags(
      `<div><astro-island uid="1" props="{&quot;manifest&quot;:&quot;https://k.com/m.m3u8&quot;}"></astro-island></div>`,
      "astro-island"
    );
    assert.equal(tags.length, 1);
    const propsRaw = extractAttr(tags[0], "props");
    assert.equal(JSON.parse(propsRaw).manifest, "https://k.com/m.m3u8");
    const arr = extractBalancedArray(`var x = { subtitles: [{"url":"a[1]"}, {"url":"b"}], z: 1 };`, "subtitles");
    assert.equal(JSON.parse(arr).length, 2);
  });

  it("hls-parser: extracts best variant, codec, bitrate, and audio tracks", async () => {
    const { isValidHlsPlaylist, parseHlsMaster, normalizeQualityLabel } = await loadCoreModule(
      "src/core/hls-parser.ts"
    );
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="jpn",DEFAULT=YES
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="eng",DEFAULT=NO
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,mp4a.40.2"
1080p/index.m3u8
`;
    assert.equal(isValidHlsPlaylist(master), true);
    assert.equal(isValidHlsPlaylist("<html>403</html>"), false);
    const parsed = parseHlsMaster(master, "https://edge.example/ep1/master.m3u8");
    assert.equal(parsed.isMaster, true);
    assert.equal(parsed.bestQuality, "1080p");
    assert.equal(parsed.bestBitrateBps, 4_200_000);
    assert.equal(parsed.bestCodec, "HEVC");
    assert.equal(parsed.variants[0].url, "https://edge.example/ep1/1080p/index.m3u8");
    assert.deepEqual(
      parsed.audioTracks.map((t) => t.language),
      ["ja", "en"]
    );
    assert.equal(normalizeQualityLabel("FHD"), "1080p");
    assert.equal(normalizeQualityLabel("4K"), "2160p");
  });

  it("identity: handles all 5 anime topologies, SEQUEL bridging, spin-off/short exclusion, split-cour overflow, and safe scanners", async () => {
    const { selectSeasonOrCourEntry, scanAniZipAbsoluteEpisode, scanCinemetaSeasonOffset } =
      await loadCoreModule("src/core/identity.ts");

    // 1. Standard multi-season sequels (ignore MOVIE for TV)
    const frierenNodes = [
      { id: 182255, format: "TV", episodes: 10, duration: 24, startDate: { year: 2026, month: 1, day: 16 }, title: { english: "Frieren: Beyond Journey's End Season 2" } },
      { id: 999999, format: "MOVIE", episodes: 1, duration: 110, startDate: { year: 2024, month: 5, day: 1 }, title: { english: "Frieren Movie" } },
      { id: 154587, format: "TV", episodes: 28, duration: 24, startDate: { year: 2023, month: 9, day: 29 }, title: { english: "Frieren: Beyond Journey's End" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 182255, format: "TV", duration: 24 } }] } },
    ];
    const s1 = selectSeasonOrCourEntry(frierenNodes, true, 1, 1);
    assert.equal(s1.entry.id, 154587);
    assert.equal(s1.targetEpisode, 1);
    const s2 = selectSeasonOrCourEntry(frierenNodes, true, 2, 1);
    assert.equal(s2.entry.id, 182255);
    assert.equal(s2.targetEpisode, 1);
    assert.equal(selectSeasonOrCourEntry(frierenNodes, false, 1, 1).entry.id, 999999);

    // 2. Franchise with 3-min ONA spin-off & TV->MOVIE->TV SEQUEL bridge (Demon Slayer)
    const dsNodes = [
      { id: 101922, format: "TV", episodes: 26, duration: 24, startDate: { year: 2019, month: 4, day: 6 }, title: { english: "Demon Slayer" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 112151, format: "MOVIE", duration: 117 } }, { relationType: "SPIN_OFF", node: { id: 129627, format: "ONA", duration: 3 } }] } },
      { id: 129627, format: "ONA", episodes: 4, duration: 3, startDate: { year: 2021, month: 2, day: 14 }, title: { english: "Kimetsu Academy: Valentine Edition" } },
      { id: 112151, format: "MOVIE", episodes: 1, duration: 117, startDate: { year: 2020, month: 10, day: 16 }, title: { english: "Mugen Train Movie" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 142329, format: "TV", duration: 24 } }] } },
      { id: 142329, format: "TV", episodes: 11, duration: 24, startDate: { year: 2021, month: 12, day: 5 }, title: { english: "Entertainment District Arc" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 145139, format: "TV", duration: 24 } }] } },
      { id: 145139, format: "TV", episodes: 11, duration: 24, startDate: { year: 2023, month: 4, day: 9 }, title: { english: "Swordsmith Village Arc" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 166240, format: "TV", duration: 30 } }] } },
      { id: 166240, format: "TV", episodes: 8, duration: 30, startDate: { year: 2024, month: 5, day: 12 }, title: { english: "Hashira Training Arc" } },
    ];
    assert.equal(selectSeasonOrCourEntry(dsNodes, true, 2, 1).entry.id, 142329); // Bridged past MOVIE & skipped 3m ONA
    assert.equal(selectSeasonOrCourEntry(dsNodes, true, 3, 1).entry.id, 145139);
    assert.equal(selectSeasonOrCourEntry(dsNodes, true, 4, 1).entry.id, 166240);

    // 3. Split-cour overflow inside S1 (Spy x Family S1E15) & inside S3/S4 (AoT S3E13 & S4E17)
    const sxf = [
      { id: 140960, format: "TV", episodes: 12, duration: 24, startDate: { year: 2022, month: 4, day: 9 }, title: { english: "SPY x FAMILY" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 142838, format: "TV", duration: 24 } }] } },
      { id: 142838, format: "TV", episodes: 13, duration: 24, startDate: { year: 2022, month: 10, day: 1 }, title: { english: "SPY x FAMILY Cour 2" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 158927, format: "TV", duration: 24 } }] } },
      { id: 158927, format: "TV", episodes: 12, duration: 24, startDate: { year: 2023, month: 10, day: 7 }, title: { english: "SPY x FAMILY Season 2" } },
    ];
    const sxfHit = selectSeasonOrCourEntry(sxf, true, 1, 15);
    assert.equal(sxfHit.entry.id, 142838);
    assert.equal(sxfHit.targetEpisode, 3);
    assert.equal(selectSeasonOrCourEntry(sxf, true, 2, 1).entry.id, 158927);

    const aot = [
      { id: 16498, format: "TV", episodes: 25, duration: 24, startDate: { year: 2013, month: 4, day: 7 }, title: { english: "Attack on Titan" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 20958, format: "TV", duration: 24 } }] } },
      { id: 20958, format: "TV", episodes: 12, duration: 24, startDate: { year: 2017, month: 4, day: 1 }, title: { english: "Attack on Titan Season 2" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 99147, format: "TV", duration: 24 } }] } },
      { id: 99147, format: "TV", episodes: 12, duration: 24, startDate: { year: 2018, month: 7, day: 23 }, title: { english: "Attack on Titan Season 3" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 104578, format: "TV", duration: 24 } }] } },
      { id: 104578, format: "TV", episodes: 10, duration: 24, startDate: { year: 2019, month: 4, day: 29 }, title: { english: "Attack on Titan Season 3 Part 2" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 110277, format: "TV", duration: 24 } }] } },
      { id: 110277, format: "TV", episodes: 16, duration: 24, startDate: { year: 2020, month: 12, day: 7 }, title: { english: "Attack on Titan Final Season" }, synonyms: ["Attack on Titan Season 4"], relations: { edges: [{ relationType: "SEQUEL", node: { id: 131681, format: "TV", duration: 24 } }] } },
      { id: 131681, format: "TV", episodes: 12, duration: 24, startDate: { year: 2022, month: 1, day: 10 }, title: { english: "Attack on Titan Final Season Part 2" } },
    ];
    const aotS3E13 = selectSeasonOrCourEntry(aot, true, 3, 13);
    assert.equal(aotS3E13.entry.id, 104578);
    assert.equal(aotS3E13.targetEpisode, 1);
    const aotS4E17 = selectSeasonOrCourEntry(aot, true, 4, 17);
    assert.equal(aotS4E17.entry.id, 131681);
    assert.equal(aotS4E17.targetEpisode, 1);

    // 4. Black Clover S2E1 & finite-season out-of-bounds guard (S3E1 -> null, never 195/170!)
    const bc = [
      { id: 87528, format: "SPECIAL", episodes: 1, duration: 27, startDate: { year: 2016, month: 11, day: 27 }, title: { english: "Jump Festa" } },
      { id: 110318, format: "TV_SHORT", episodes: 8, duration: 4, startDate: { year: 2019, month: 7, day: 1 }, title: { english: "Mugyutto! Black Clover" } },
      { id: 97940, format: "TV", episodes: 170, duration: 24, startDate: { year: 2017, month: 10, day: 3 }, title: { english: "Black Clover" }, relations: { edges: [{ relationType: "SEQUEL", node: { id: 195604, format: "TV", duration: 24 } }] } },
      { id: 195604, format: "TV", episodes: 13, duration: 24, startDate: { year: 2026, month: 10, day: 3 }, title: { english: "Black Clover Season 2" } },
    ];
    assert.equal(selectSeasonOrCourEntry(bc, true, 2, 1).entry.id, 195604);
    assert.equal(selectSeasonOrCourEntry(bc, true, 3, 1), null);

    // 5. Single long-runner flags offset lookup when season > 1
    const onePiece = [{ id: 21, format: "TV", episodes: null, duration: 24, startDate: { year: 1999, month: 10, day: 20 }, title: { english: "One Piece" } }];
    const opSel = selectSeasonOrCourEntry(onePiece, true, 21, 194);
    assert.equal(opSel.entry.id, 21);
    assert.equal(opSel.isSingleLongRunner, true);

    // 6. Key-order/whitespace-independent ani.zip scanner
    const mockAniZip =
      '{ "episodes": { "1085": { "absoluteEpisodeNumber" : 1085, "episodeNumber" : 194, "seasonNumber" : 21, "title": { "en": "Wano" } } } }';
    assert.equal(scanAniZipAbsoluteEpisode(mockAniZip, 21, 194), 1085);
    assert.equal(scanAniZipAbsoluteEpisode(mockAniZip, 21, 999), null);
    assert.equal(scanAniZipAbsoluteEpisode("{}", 21, 194), null);

    // 7. Brace-depth-safe Cinemeta season-offset scanner (nested objects inside video entries!)
    const mockCinemeta = JSON.stringify({
      meta: {
        videos: [
          { season: 0, episode: 1, name: "Special" },
          { season: 1, episode: 1, extra: { nested: true } },
          { season: 1, episode: 8, extra: { nested: true } },
          { season: 2, episode: 1, extra: { nested: true } },
          { season: 2, episode: 22, extra: { nested: true } },
          { season: 3, episode: 1 },
        ],
      },
    });
    assert.equal(scanCinemetaSeasonOffset(mockCinemeta, 3), 30);
    assert.equal(scanCinemetaSeasonOffset(mockCinemeta, 1), 0);
    assert.equal(scanCinemetaSeasonOffset("{}", 3), null);
  });

  it("title-matcher: prefers exact year/format/season match over wrong sequel or movie", async () => {
    const { pickBestMatch, buildSearchQueries } = await loadCoreModule("src/core/title-matcher.ts");
    const identity = {
      tmdbId: "209867",
      mediaType: "tv",
      isSeries: true,
      requestedSeason: 2,
      requestedEpisode: 1,
      anilistId: null,
      malId: null,
      kitsuId: null,
      imdbId: null,
      targetEpisode: 1,
      absoluteEpisode: 1,
      titles: {
        primary: "Frieren: Beyond Journey's End Season 2",
        english: "Frieren: Beyond Journey's End Season 2",
        romaji: "Sousou no Frieren 2nd Season",
        native: "葬送のフリーレン 第2期",
        synonyms: [],
      },
      format: "TV",
      year: 2026,
      episodeCount: 10,
    };

    const queries = buildSearchQueries(identity);
    assert.ok(queries.length >= 2);
    assert.ok(queries.some((q) => q.includes("Frieren")));

    const best = pickBestMatch(identity, [
      { id: "s1", title: "Frieren: Beyond Journey's End", format: "TV", year: 2023 },
      { id: "mov", title: "Frieren: Beyond Journey's End Season 2", format: "MOVIE", year: 2026 },
      { id: "s2", title: "Frieren: Beyond Journey's End Season 2", format: "TV", year: 2026 },
    ]);
    assert.equal(best?.id, "s2");
  });

  it("subtitles: preserves all track qualifiers, unfamiliar labels, unique numbering, and variant sort order", async () => {
    const { normalizeSubtitles, normalizeSubtitleLanguage } = await loadCoreModule("src/core/subtitles.ts");

    assert.equal(normalizeSubtitleLanguage("en")?.label, "English");
    assert.equal(normalizeSubtitleLanguage("eng")?.label, "English");
    assert.equal(normalizeSubtitleLanguage("en-us")?.label, "English");
    assert.equal(normalizeSubtitleLanguage("English - Full")?.label, "English (Full)");
    assert.equal(normalizeSubtitleLanguage("English (CC)")?.label, "English (CC)");
    assert.equal(normalizeSubtitleLanguage("English (SDH)")?.label, "English (SDH)");
    assert.equal(normalizeSubtitleLanguage("English (Forced)")?.label, "English (Forced)");
    assert.equal(normalizeSubtitleLanguage("English (AI)")?.label, "English (AI)");
    assert.equal(normalizeSubtitleLanguage("English - Signs & Songs")?.label, "English (Signs & Songs)");
    assert.equal(normalizeSubtitleLanguage("English (Japanese Subtitles)")?.label, "English (Japanese Subtitles)");
    assert.equal(normalizeSubtitleLanguage("es-419")?.label, "Spanish (LA)");
    assert.equal(normalizeSubtitleLanguage("Spanish (European)")?.label, "Spanish (European)");
    assert.equal(normalizeSubtitleLanguage("es-2")?.label, "Spanish 2");
    assert.equal(normalizeSubtitleLanguage("Chinese 2")?.label, "Chinese 2");
    assert.equal(normalizeSubtitleLanguage("Portuguese - Portuguese(Brazil)")?.label, "Portuguese (BR)");
    assert.equal(normalizeSubtitleLanguage("Portuguese (- Portuguese(Brazil))")?.label, "Portuguese (BR)");
    assert.equal(normalizeSubtitleLanguage("Arabic (Saudi Arabia)")?.label, "Arabic (Saudi Arabia)");
    assert.equal(normalizeSubtitleLanguage("zh-tw")?.label, "Chinese (Trad)");
    assert.equal(normalizeSubtitleLanguage("zh-cn")?.label, "Chinese (Simp)");
    assert.equal(normalizeSubtitleLanguage("Esperanto (Fansub)")?.label, "Esperanto (Fansub)"); // unfamiliar passthrough
    assert.equal(normalizeSubtitleLanguage("und"), null);
    assert.equal(normalizeSubtitleLanguage("unknown"), null);
    assert.equal(normalizeSubtitleLanguage("thumbnails"), null);

    const normalized = normalizeSubtitles([
      { url: "https://s.test/thumb.vtt", label: "Thumbnails", kind: "thumbnails" },
      { url: "ftp://s.test/ftp.vtt", label: "Spanish" },
      { url: "https://s.test/ar.vtt", lang: "ara" },
      { url: "https://s.test/en-ai.vtt", label: "English (AI)" },
      { url: "https://s.test/en-forced.vtt", label: "English (Forced)" },
      { url: "https://s.test/en-signs.vtt", label: "English (Signs & Songs)" },
      { url: "https://s.test/en-sdh.vtt", label: "English (SDH)" },
      { url: "https://s.test/en-cc.vtt", label: "English (CC)" },
      { url: "https://s.test/en-full.vtt", label: "English - Full" },
      { url: "https://s.test/en-1.vtt", label: "English" },
      { url: "https://s.test/en-2.vtt", label: "English" }, // distinct URL, same clean label -> English 2
      { url: "https://s.test/klingon.vtt", label: "Klingon" },
      { url: "https://s.test/en-full.vtt", label: "English" }, // duplicate URL skipped
    ]);

    assert.deepEqual(normalized.map((s) => s.label), [
      "English (Full)",
      "English",
      "English 2",
      "English (CC)",
      "English (SDH)",
      "English (Signs & Songs)",
      "English (Forced)",
      "English (AI)",
      "Arabic",
      "Klingon",
    ]);
    assert.deepEqual(normalized.map((s) => s.lang), normalized.map((s) => s.label));
    assert.equal(new Set(normalized.map((s) => s.id)).size, normalized.length);
  });

  it("cache: enforces lazy LRU eviction and TTL expiration without timers", async () => {
    const { createLruCache } = await loadCoreModule("src/core/cache.ts");
    const cache = createLruCache(2, 60_000);
    assert.equal(cache.size, 0);
    cache.set("a", 1);
    cache.set("b", 2);
    assert.equal(cache.get("a"), 1); // marks "a" MRU
    cache.set("c", 3); // evicts "b"
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a"), 1);
    assert.equal(cache.get("c"), 3);
    cache.set("exp", 9, -1); // expired immediately
    assert.equal(cache.get("exp"), undefined);
  });

  it("stream-builder: emits minimal cards with zero double size, zero DUB Softsub, DUAL detection, and smart 6-tier sorting", async () => {
    const { buildStreams, cleanServerName, formatFileSize, hasDualAudioTracks } = await loadCoreModule("src/core/stream-builder.ts");

    assert.equal(cleanServerName("Anikoto · HD-2 (sub)", "Anikoto"), "HD-2");
    assert.equal(cleanServerName("MISA SUB", "AniLight"), "Misa");
    assert.equal(cleanServerName("SORA", "AnimeX"), "Sora");
    assert.equal(cleanServerName("Anikoto", "Anikoto"), "Primary");
    assert.equal(formatFileSize(356_515_840, false), "340 MB");
    assert.equal(formatFileSize(1_503_238_553, true), "~1.4 GB");
    assert.equal(hasDualAudioTracks([{ language: "ja", name: "JP", isDefault: true }, { language: "en", name: "EN", isDefault: false }]), true);
    assert.equal(hasDualAudioTracks([{ language: "ja", name: "JP", isDefault: true }]), false);

    const streams = buildStreams([
      { providerName: "Bad", server: "X", url: "javascript:alert(1)", format: "hls", quality: "1080p", audio: "sub", subMode: "soft", headers: {} },
      {
        providerName: "Xanime", server: "Primary", url: "https://cdn.test/raw.m3u8",
        format: "hls", quality: "1080p", audio: "raw", subMode: "none", bitrateBps: 2_000_000, durationMinutes: 24, headers: {},
      },
      {
        providerName: "TestC", server: "Low", url: "https://cdn.test/sub-no-en.m3u8",
        format: "hls", quality: "1080p", audio: "sub", subMode: "soft", bitrateBps: 1_800_000, durationMinutes: 24, headers: {},
        subtitles: [
          { id: "1", url: "https://s.test/es.vtt", lang: "es" },
          { id: "2", url: "https://s.test/fr.vtt", lang: "fr" },
          { id: "3", url: "https://s.test/de.vtt", lang: "de" },
        ],
      },
      {
        providerName: "AniLight", server: "Kira", url: "https://cdn.test/dub.mp4",
        format: "mp4", quality: "1080p", audio: "dub", subMode: "none", sizeBytes: 356_515_840, durationMinutes: 24, headers: {},
        subtitles: [{ id: "1", url: "https://s.test/en-cc.vtt", lang: "English (CC)" }],
      },
      {
        providerName: "Anikoto", server: "Anikoto · HD-1 (sub)", url: "https://cdn.test/hard.m3u8",
        format: "hls", quality: "1080p", audio: "sub", subMode: "hard", bitrateBps: 3_100_000, durationMinutes: 24, headers: {},
      },
      {
        providerName: "AniLight", server: "misa", url: "https://cdn.test/soft-en-hi.m3u8",
        format: "hls", quality: "1080p", audio: "sub", subMode: "soft", codec: "hvc1.1.6", bitrateBps: 4_200_000, durationMinutes: 24, headers: {},
        subtitles: [
          { id: "1", url: "https://s.test/1.vtt", lang: "english" },
          { id: "2", url: "https://s.test/2.vtt", lang: "es" },
          { id: "3", url: "https://s.test/3.vtt", lang: "fr" },
        ],
      },
      {
        providerName: "AnimeX", server: "SORA", url: "https://cdn.krussdomi.com/master.m3u8",
        format: "hls", quality: "720p", audio: "dual", subMode: "soft", codec: "avc1.640028", bitrateBps: 3_500_000, durationMinutes: 120,
        headers: { Referer: "https://animex.one/", Origin: "https://krussdomi.com" },
        subtitles: [{ id: "en-1", url: "https://s.test/en.vtt", lang: "en-us" }],
      },
      {
        providerName: "Dup", server: "Sora-Dup", url: "https://cdn.krussdomi.com/master.m3u8/",
        format: "hls", quality: "720p", audio: "sub", subMode: "hard", headers: {},
      },
    ]);

    assert.equal(streams.length, 6);
    for (const s of streams) {
      assert.doesNotMatch(s.name, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i);
      assert.doesNotMatch(s.name, /DUB\s*·\s*Softsub/i);
      assert.doesNotMatch(s.quality, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i);
      assert.doesNotMatch(s.quality, /\b(?:MB|GB)\b/); // ZERO size inside quality!
      assert.doesNotMatch(s.description, /\b(?:MB|GB)\b/);
    }

    assert.equal(streams[0].name, "Sora · DUAL");
    assert.equal(streams[0].quality, "720p · JP/EN · EN · 3.5 Mbps");
    assert.equal(streams[0].size, "~2.9 GB");
    assert.equal(streams[0].headers.Referer, undefined);
    assert.equal(streams[0].headers.Origin, "https://krussdomi.com");

    assert.equal(streams[1].name, "Misa · SUB");
    assert.equal(streams[1].quality, "1080p · Softsub · EN +2 · 4.2 Mbps");
    assert.equal(streams[1].size, "~721 MB");

    assert.equal(streams[2].name, "HD-1 · Hardsub");
    assert.equal(streams[2].quality, "1080p · Burned EN · 3.1 Mbps");
    assert.equal(streams[2].size, "~532 MB");

    assert.equal(streams[3].name, "Kira · DUB");
    assert.equal(streams[3].quality, "1080p · EN Audio · CC · 2.0 Mbps");
    assert.equal(streams[3].size, "340 MB");

    assert.equal(streams[4].name, "Low · SUB");
    assert.equal(streams[4].quality, "1080p · Softsub · No EN (3) · 1.8 Mbps");

    assert.equal(streams[5].name, "Primary · RAW");
    assert.equal(streams[5].quality, "1080p · JP Audio · 2.0 Mbps");
  });

  it("settings: validates userConfig defensively and applies audio/quality/hardsub/preferDub/display rules", async () => {
    const { parseUserSettings, normalizeHttpsOrigin } = await loadCoreModule("src/core/settings.ts");
    const { buildStreams } = await loadCoreModule("src/core/stream-builder.ts");

    assert.equal(normalizeHttpsOrigin("https://mirror.example.com/"), "https://mirror.example.com");
    assert.equal(normalizeHttpsOrigin("http://insecure.example.com"), "");
    assert.equal(normalizeHttpsOrigin("https://evil.test/path"), "");
    assert.equal(normalizeHttpsOrigin("javascript:alert(1)"), "");

    const defaults = parseUserSettings({});
    assert.equal(defaults.audioFilter, "all");
    assert.equal(defaults.minQuality, "any");
    assert.equal(defaults.hideHardsub, false);
    assert.equal(defaults.preferDub, false);
    assert.equal(defaults.preferredSubLang, "en");
    assert.equal(defaults.showBitrate, true);
    assert.equal(defaults.showSize, true);
    assert.equal(defaults.customOrigin, "");

    const sample = [
      { providerName: "P", server: "S1", url: "https://a.test/sub1080.m3u8", format: "hls", quality: "1080p", audio: "sub", subMode: "soft", bitrateBps: 2_000_000, durationMinutes: 24, headers: {}, subtitles: [{ id: "1", url: "https://s.test/en.vtt", lang: "en" }] },
      { providerName: "P", server: "S2", url: "https://a.test/hard1080.m3u8", format: "hls", quality: "1080p", audio: "sub", subMode: "hard", bitrateBps: 2_000_000, durationMinutes: 24, headers: {} },
      { providerName: "P", server: "S3", url: "https://a.test/dub720.m3u8", format: "hls", quality: "720p", audio: "dub", subMode: "none", bitrateBps: 1_200_000, durationMinutes: 24, headers: {} },
      { providerName: "P", server: "S4", url: "https://a.test/sub480.m3u8", format: "hls", quality: "480p", audio: "sub", subMode: "soft", bitrateBps: 800_000, durationMinutes: 24, headers: {}, subtitles: [{ id: "1", url: "https://s.test/en.vtt", lang: "en" }] },
    ];

    const filtered = buildStreams(sample, {
      minQuality: "720p",
      hideHardsub: true,
      preferDub: true,
      showBitrate: false,
      showSize: false,
    });
    assert.deepEqual(filtered.map((s) => s.name), ["S3 · DUB", "S1 · SUB"]);
    assert.equal(filtered[0].quality, "720p · EN Audio");
    assert.equal(filtered[0].size, undefined);

    const dubOnly = buildStreams(sample, { audioFilter: "dub" });
    assert.deepEqual(dubOnly.map((s) => s.name), ["S3 · DUB"]);
  });

  it("html-utils + http: extractElements handles nested tags and getQueryParam avoids URL global", async () => {
    const { extractElements } = await loadCoreModule("src/core/html-utils.ts");
    const { getQueryParam } = await loadCoreModule("src/core/http.ts");
    const els = extractElements(
      `<div class="card"><div class="inner">Hello</div><a href="/watch/foo-1" data-tip="42">Title</a></div>`,
      "div"
    );
    assert.equal(els.length, 1);
    assert.ok(els[0].innerHtml.includes(`class="inner"`));
    assert.equal(getQueryParam("https://embed.test/api?t=abc%2B1&s=tcdn#frag", "t"), "abc+1");
    assert.equal(getQueryParam("https://embed.test/api?t=abc&s=tcdn", "s"), "tcdn");
    assert.equal(getQueryParam("https://embed.test/api", "t"), null);
  });

  it("crypto-aes: matches Node crypto AES-256-CBC, PKCS#7 edge cases, and MegaPlay key padding", async () => {
    const { createCipheriv, createDecipheriv } = await import("node:crypto");
    const {
      aes256CbcEncrypt,
      aes256CbcDecrypt,
      decryptAes256CbcUtf8,
      padUtf8ToBytes,
      pkcs7Unpad,
      utf8ToBytes,
      bytesToUtf8,
    } = await loadCoreModule("src/core/crypto-aes.ts");

    // 1. Official NIST-style 32-byte key / 16-byte IV cross-checked against Node crypto
    const key = Uint8Array.from({ length: 32 }, (_, i) => i);
    const iv = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
    const sample = utf8ToBytes('[{"file":"https://cdn.example/master.m3u8"}]');

    const nodeCipher = createCipheriv("aes-256-cbc", key, iv);
    const expectedCt = new Uint8Array(Buffer.concat([nodeCipher.update(sample), nodeCipher.final()]));
    const actualCt = aes256CbcEncrypt(sample, key, iv);
    assert.deepEqual(actualCt, expectedCt);

    const decrypted = aes256CbcDecrypt(expectedCt, key, iv);
    assert.equal(bytesToUtf8(decrypted), '[{"file":"https://cdn.example/master.m3u8"}]');

    // 2. Exact 16-byte block plaintext (requires full 16-byte PKCS#7 pad block)
    const exact16 = utf8ToBytes("0123456789abcdef");
    const ct16 = aes256CbcEncrypt(exact16, key, iv);
    assert.equal(ct16.length, 32);
    assert.equal(bytesToUtf8(aes256CbcDecrypt(ct16, key, iv)), "0123456789abcdef");

    // 3. Empty plaintext round-trip (single 0x10 pad block)
    const ctEmpty = aes256CbcEncrypt(new Uint8Array(0), key, iv);
    assert.equal(ctEmpty.length, 16);
    assert.equal(aes256CbcDecrypt(ctEmpty, key, iv).length, 0);

    // 4. MegaPlay zero-padded 16-char key/IV + base64url ciphertext + UTF-8 multi-byte
    const mpKey = "i?LMTAx0Q6,:}50U";
    const mpIv = "W0;27ToaUpl_P%'c";
    const payload = JSON.stringify({ file: "https://ncdn.imgnex.top/葬送/master.m3u8" });
    const mpCipher = createCipheriv(
      "aes-256-cbc",
      padUtf8ToBytes(mpKey, 32),
      padUtf8ToBytes(mpIv, 16)
    );
    const mpEncBytes = Buffer.concat([mpCipher.update(payload, "utf8"), mpCipher.final()]);
    const mpBase64Url = mpEncBytes
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    assert.equal(decryptAes256CbcUtf8(mpBase64Url, mpKey, mpIv), payload);

    // Confirm Node decodes our encrypt output identically
    const nodeDec = createDecipheriv("aes-256-cbc", key, iv);
    const nodePlain = Buffer.concat([nodeDec.update(actualCt), nodeDec.final()]).toString("utf8");
    assert.equal(nodePlain, '[{"file":"https://cdn.example/master.m3u8"}]');

    // 5. Rejects corrupted/invalid PKCS#7 padding
    const badPad = new Uint8Array(16).fill(0x03);
    badPad[15] = 0x04;
    assert.throws(() => pkcs7Unpad(badPad), /Bad PKCS7/);
    assert.throws(() => pkcs7Unpad(new Uint8Array(16).fill(0x00)), /Bad PKCS7/);
    assert.throws(() => pkcs7Unpad(new Uint8Array(16).fill(0x11)), /Bad PKCS7/);
  });
});

describe("QuickJS WASM Sandbox Harness", () => {
  it("strips forbidden globals, enforces text-only FetchBridge, and detects zero dangling jobs", async () => {
    const built = await build({
      stdin: {
        contents: `
          import { createBudget } from "./src/core/budget.ts";
          import { fetchJson } from "./src/core/http.ts";
          import { buildStreams } from "./src/core/stream-builder.ts";
          export async function getStreams(tmdbId: string, mediaType: string) {
            const budget = createBudget(5000);
            const res = await fetchJson<{ url: string; quality: string }>("https://mock.test/api", {
              method: "POST",
              body: JSON.stringify({ tmdbId, mediaType }),
              budget,
            });
            if (!res.ok) return [];
            return buildStreams([{
              providerName: "Mock",
              server: "S1",
              url: res.value.url,
              format: "hls",
              quality: res.value.quality,
              audio: "sub",
              subMode: "soft",
              headers: { Origin: "https://mock.test" },
            }]);
          }
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      target: "es2020",
    });

    let seenBody = "";
    const run = await runBundleInQuickJs(
      built.outputFiles[0].text,
      ["209867", "tv", 1, 1],
      {
        fetchImpl: async (_url, init) => {
          seenBody = init.body;
          return {
            ok: true,
            status: 200,
            url: "https://mock.test/api",
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => JSON.stringify({ url: "https://cdn.mock.test/master.m3u8", quality: "1080p" }),
          };
        },
      }
    );

    assert.equal(seenBody, '{"tmdbId":"209867","mediaType":"tv"}');
    assert.equal(run.fetchCalls, 1);
    assert.equal(run.result.length, 1);
    assert.equal(run.result[0].name, "S1 · SUB");
    assert.equal(run.result[0].quality, "1080p · Softsub");
    assert.equal(run.globalsProbe.Buffer, "undefined");
    assert.equal(run.globalsProbe.setTimeout, "undefined");
    assert.equal(run.globalsProbe.WebAssembly, "undefined");
  });

  it("blocks top-level fetch side effects during module evaluation", async () => {
    await assert.rejects(
      () =>
        runBundleInQuickJs(
          `fetch("https://evil.test"); module.exports = { getStreams: async () => [] };`,
          ["1", "movie", 1, 1],
          {
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              url: "https://evil.test",
              headers: {},
              text: async () => "",
            }),
          }
        ),
      /Top-level side effect detected/
    );
  });

  it("identity + providers fail fast on malformed inputs and non-anime TMDB IDs without querying anime sites", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const bundleFiles = readdirSync("providers").filter((f) => f.endsWith(".js")).sort();
    assert.ok(bundleFiles.length > 0, "Expected compiled providers/*.js bundles");

    for (const file of bundleFiles) {
      const code = readFileSync(`providers/${file}`, "utf8");
      const seenUrls = [];
      const mockNonAnimeFetch = async (url) => {
        seenUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          url: String(url),
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => "[]",
        };
      };

      // 1. Malformed inputs must produce ZERO fetch calls
      for (const badArgs of [
        ["", "tv", 1, 1],
        ["abc", "movie", 1, 1],
        ["1396", "invalid", 0, -1],
      ]) {
        seenUrls.length = 0;
        const r = await runBundleInQuickJs(code, badArgs, { fetchImpl: mockNonAnimeFetch });
        assert.deepEqual(r.result, [], `${file} should return [] for ${JSON.stringify(badArgs)}`);
        assert.equal(r.fetchCalls, 0, `${file} must make 0 fetches for ${JSON.stringify(badArgs)}`);
      }

      // 2. Non-anime TMDB ID must query ARM only (1 fetch) and never touch any anime site
      seenUrls.length = 0;
      const nonAnimeRun = await runBundleInQuickJs(code, ["1396", "tv", 1, 1], {
        fetchImpl: mockNonAnimeFetch,
      });
      assert.deepEqual(nonAnimeRun.result, [], `${file} must return [] for non-anime TV`);
      assert.equal(nonAnimeRun.fetchCalls, 1, `${file} must stop after ARM miss (got ${seenUrls.join(", ")})`);
      assert.match(seenUrls[0], /^https:\/\/arm\.haglund\.dev\//);
    }
  });

  it("loads every compiled bundle inside a strict CommonJS wrapper with zero globalThis pollution", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { getQuickJS } = await import("quickjs-emscripten");
    const QuickJS = await getQuickJS();
    const bundleFiles = readdirSync("providers").filter((f) => f.endsWith(".js")).sort();

    for (const file of bundleFiles) {
      const code = readFileSync(`providers/${file}`, "utf8");
      const runtime = QuickJS.newRuntime();
      runtime.setMemoryLimit(16 * 1024 * 1024);
      const vm = runtime.newContext();
      try {
        const harness = `
          (function () {
            const before = Object.getOwnPropertyNames(globalThis).sort().join("|");
            const mod = { exports: {} };
            const req = function () { throw new Error("require() is forbidden in Nuvio QuickJS"); };
            (function (exports, require, module) {
              ${code}
            })(mod.exports, req, mod);
            const after = Object.getOwnPropertyNames(globalThis).sort().join("|");
            return JSON.stringify({
              hasGetStreams: typeof mod.exports.getStreams === "function",
              polluted: before !== after,
            });
          })()
        `;
        const res = vm.evalCode(harness, file);
        if (res.error) {
          const dumped = vm.dump(res.error);
          res.error.dispose();
          throw new Error(`${file} CJS wrapper load failed: ${JSON.stringify(dumped)}`);
        }
        const info = JSON.parse(vm.dump(res.value));
        res.value.dispose();
        assert.equal(info.hasGetStreams, true, `${file}: module.exports.getStreams must be a function`);
        assert.equal(info.polluted, false, `${file}: bundle must not pollute globalThis`);
      } finally {
        vm.dispose();
        runtime.dispose();
      }
    }
  });
});
