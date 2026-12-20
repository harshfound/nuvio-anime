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

  it("identity: handles movie filtering, multi-season sorting, split-cour math, and long-runner offset scans", async () => {
    const { selectSeasonOrCourEntry, scanAniZipAbsoluteEpisode, scanCinemetaSeasonOffset } =
      await loadCoreModule("src/core/identity.ts");

    // 1. Chronological sorting + format filtering (ignore OVA/MOVIE for TV)
    const frierenNodes = [
      { id: 182255, format: "TV", episodes: 10, startDate: { year: 2026, month: 1, day: 16 }, title: { english: "Frieren: Beyond Journey's End Season 2" } },
      { id: 999999, format: "MOVIE", episodes: 1, startDate: { year: 2024, month: 5, day: 1 }, title: { english: "Frieren Movie" } },
      { id: 154587, format: "TV", episodes: 28, startDate: { year: 2023, month: 9, day: 29 }, title: { english: "Frieren: Beyond Journey's End" } },
    ];
    const s1 = selectSeasonOrCourEntry(frierenNodes, true, 1, 1);
    assert.equal(s1.entry.id, 154587);
    assert.equal(s1.targetEpisode, 1);
    assert.equal(s1.isSingleLongRunner, false);

    const s2 = selectSeasonOrCourEntry(frierenNodes, true, 2, 1);
    assert.equal(s2.entry.id, 182255);
    assert.equal(s2.targetEpisode, 1);

    const mov = selectSeasonOrCourEntry(frierenNodes, false, 1, 1);
    assert.equal(mov.entry.id, 999999);

    // 2. Split-cour TMDB S1 Ep 15 across two 12-ep cours -> Cour 2, Ep 3
    const splitCours = [
      { id: 101, format: "TV", episodes: 12, startDate: { year: 2024, month: 1, day: 1 }, title: { english: "Show" } },
      { id: 102, format: "TV", episodes: 12, startDate: { year: 2024, month: 7, day: 1 }, title: { english: "Show Part 2" } },
    ];
    const courHit = selectSeasonOrCourEntry(splitCours, true, 1, 15);
    assert.equal(courHit.entry.id, 102);
    assert.equal(courHit.targetEpisode, 3);

    // 3. Single long-runner flags offset lookup when season > 1
    const onePiece = [{ id: 21, format: "TV", episodes: null, startDate: { year: 1999, month: 10, day: 20 }, title: { english: "One Piece" } }];
    const opSel = selectSeasonOrCourEntry(onePiece, true, 21, 194);
    assert.equal(opSel.entry.id, 21);
    assert.equal(opSel.isSingleLongRunner, true);

    // 4. Zero-allocation api.ani.zip exact (season, episode) -> absoluteEpisodeNumber scanner
    const mockAniZip =
      '{"episodes":{"1084":{"tvdbShowId":81797,"seasonNumber":21,"episodeNumber":193,"absoluteEpisodeNumber":1084},"1085":{"tvdbShowId":81797,"seasonNumber":21,"episodeNumber":194,"absoluteEpisodeNumber":1085}}}';
    assert.equal(scanAniZipAbsoluteEpisode(mockAniZip, 21, 194), 1085);
    assert.equal(scanAniZipAbsoluteEpisode(mockAniZip, 21, 999), null);
    assert.equal(scanAniZipAbsoluteEpisode("{}", 21, 194), null);

    // 5. Zero-allocation Cinemeta season-offset scanner (handles gaps via maxEpisode!)
    const mockCinemeta = JSON.stringify({
      meta: {
        videos: [
          { season: 0, episode: 1, name: "Special" }, // ignored
          { season: 1, episode: 1 },
          { season: 1, episode: 8 },
          { season: 2, episode: 1 },
          { season: 2, episode: 22 },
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

  it("stream-builder: validates URLs, deduplicates, enforces Krussdomi header rule, formats two-line NuvioMobile cards, and ranks accurately", async () => {
    const { buildStreams, cleanServerName, isEnglishSubtitleLang } = await loadCoreModule(
      "src/core/stream-builder.ts"
    );

    assert.equal(isEnglishSubtitleLang("en"), true);
    assert.equal(isEnglishSubtitleLang("eng"), true);
    assert.equal(isEnglishSubtitleLang("en-US"), true);
    assert.equal(isEnglishSubtitleLang("English"), true);
    assert.equal(isEnglishSubtitleLang("es"), false);
    assert.equal(isEnglishSubtitleLang("de"), false);

    assert.equal(cleanServerName("Anikoto · HD-2 (sub)", "Anikoto"), "HD-2");
    assert.equal(cleanServerName("MISA SUB", "AniLight"), "Misa");
    assert.equal(cleanServerName("misa", "AniLight"), "Misa");
    assert.equal(cleanServerName("SORA", "AnimeX"), "Sora");
    assert.equal(cleanServerName("Anikoto", "Anikoto"), "Primary");
    assert.equal(cleanServerName("Vidplay [DUB]", "Xanime"), "Vidplay");

    const streams = buildStreams([
      {
        providerName: "TestA",
        server: "HD-1",
        url: "javascript:alert(1)",
        format: "hls",
        quality: "1080p",
        audio: "sub",
        subMode: "soft",
        headers: {},
      },
      {
        providerName: "Anikoto",
        server: "Anikoto · HD-1 (sub)",
        url: "https://cdn.example/hard-en.m3u8",
        format: "hls",
        quality: "1080p",
        audio: "sub",
        subMode: "hard",
        subLang: "en",
        headers: { Referer: "https://site.example/" },
        latencyMs: 100,
      },
      {
        providerName: "Xanime",
        server: "Mirror",
        url: "https://cdn.example/hard-unknown.m3u8",
        format: "hls",
        quality: "1080p",
        audio: "sub",
        subMode: "hard",
        headers: {},
        latencyMs: 50,
      },
      {
        providerName: "AnimeX",
        server: "SORA",
        url: "https://cdn.krussdomi.com/master.m3u8",
        format: "hls",
        quality: "1080p",
        audio: "dual",
        subMode: "soft",
        codec: "avc1.640028",
        bitrateBps: 3_500_000,
        headers: { Referer: "https://animex.one/", Origin: "https://krussdomi.com" },
        latencyMs: 250,
        subtitles: [
          { id: "en-1", url: "https://subs.example/en.vtt", lang: "en-us" },
          { id: "bad", url: "ftp://subs.example/bad.vtt", lang: "es" },
        ],
      },
      {
        providerName: "AniLight",
        server: "MISA SUB",
        url: "https://cdn.example/sub-en-many.m3u8",
        format: "hls",
        quality: "1080p",
        audio: "sub",
        subMode: "soft",
        codec: "hvc1.1.6.L120.90",
        bitrateBps: 4_200_000,
        headers: {},
        latencyMs: 120,
        subtitles: [
          { id: "s1", url: "https://subs.example/1.vtt", lang: "es" },
          { id: "s2", url: "https://subs.example/2.vtt", lang: "fr" },
          { id: "s3", url: "https://subs.example/3.vtt", lang: "de" },
          { id: "s4", url: "https://subs.example/4.vtt", lang: "it" },
          { id: "s5", url: "https://subs.example/5.vtt", lang: "pt" },
          { id: "s6", url: "https://subs.example/6.vtt", lang: "ar" },
          { id: "s7", url: "https://subs.example/7.vtt", lang: "ru" },
          { id: "s8", url: "https://subs.example/8.vtt", lang: "ja" },
          { id: "s9", url: "https://subs.example/9.vtt", lang: "english" },
        ],
      },
      {
        providerName: "AniLight",
        server: "Direct",
        url: "https://cdn.example/dub.mp4",
        format: "mp4",
        quality: "1080p",
        audio: "dub",
        subMode: "none",
        bitrateBps: 50_000, // below 100k threshold -> omitted
        headers: {},
        latencyMs: 80,
      },
      {
        providerName: "AniLight",
        server: "YUKI",
        url: "https://cdn.example/dub-sub.m3u8",
        format: "hls",
        quality: "1080p",
        audio: "dub",
        subMode: "none", // auto-promotes to soft when tracks exist
        headers: {},
        latencyMs: 200,
        subtitles: [
          { id: "d1", url: "https://subs.example/dub-en.vtt", lang: "eng" },
          { id: "d2", url: "https://subs.example/dub-es.vtt", lang: "es" },
          { id: "d3", url: "https://subs.example/dub-fr.vtt", lang: "fr" },
        ],
      },
      {
        providerName: "Xanime",
        server: "Primary",
        url: "https://cdn.example/raw.m3u8",
        format: "hls",
        quality: "auto",
        audio: "raw",
        subMode: "none",
        codec: "av01.0.08M.08",
        headers: {},
        latencyMs: 90,
      },
      {
        providerName: "TestC",
        server: "Low",
        url: "https://cdn.example/720-no-en.m3u8",
        format: "hls",
        quality: "720p",
        audio: "sub",
        subMode: "soft",
        headers: {},
        latencyMs: 50,
        subtitles: [
          { id: "x1", url: "https://subs.example/es.vtt", lang: "es" },
          { id: "x2", url: "https://subs.example/fr.vtt", lang: "fr" },
          { id: "x3", url: "https://subs.example/de.vtt", lang: "de" },
        ],
      },
      {
        providerName: "TestC",
        server: "Low",
        url: "https://cdn.example/720-no-en-dup-name.m3u8",
        format: "hls",
        quality: "720p",
        audio: "sub",
        subMode: "soft",
        headers: {},
        latencyMs: 60,
        subtitles: [
          { id: "y1", url: "https://subs.example/y1.vtt", lang: "es" },
          { id: "y2", url: "https://subs.example/y2.vtt", lang: "fr" },
          { id: "y3", url: "https://subs.example/y3.vtt", lang: "de" },
        ],
      },
      {
        providerName: "TestC",
        server: "EmptySoft",
        url: "https://cdn.example/720-empty-soft.m3u8",
        format: "hls",
        quality: "720p",
        audio: "sub",
        subMode: "soft",
        headers: {},
        latencyMs: 40,
      },
      {
        providerName: "TestB-Dup",
        server: "Sora-Dup",
        url: "https://cdn.krussdomi.com/master.m3u8/",
        format: "hls",
        quality: "1080p",
        audio: "sub",
        subMode: "hard",
        headers: {},
      },
    ]);

    assert.equal(streams.length, 10);

    // 1. 1080p DUAL Softsub with EN sub + Krussdomi header scoping
    assert.equal(streams[0].name, "AnimeX · Sora · DUAL · Softsub");
    assert.equal(streams[0].quality, "1080p · JP/EN Audio · EN Sub · HLS · H.264 · 3.5 Mbps");
    assert.equal(streams[0].title, "Sora · DUAL · Softsub");
    assert.equal(streams[0].description, streams[0].quality);
    assert.equal(streams[0].headers.Referer, undefined);
    assert.equal(streams[0].headers.Origin, "https://krussdomi.com");
    assert.equal(streams[0].subtitles.length, 1);

    // 2. 1080p SUB Softsub EN + 8 Subs (faster than DUB+Softsub)
    assert.equal(streams[1].name, "AniLight · Misa · SUB · Softsub");
    assert.equal(streams[1].quality, "1080p · EN +8 Subs · HLS · HEVC · 4.2 Mbps");
    assert.equal(isEnglishSubtitleLang(streams[1].subtitles[0].lang), true); // EN sorted first

    // 3. 1080p DUB Softsub with EN + 2 Subs
    assert.equal(streams[2].name, "AniLight · Yuki · DUB · Softsub");
    assert.equal(streams[2].quality, "1080p · EN Audio · EN +2 Subs · HLS");

    // 4. 1080p DUB (no subs, bitrate < 100k omitted)
    assert.equal(streams[3].name, "AniLight · Direct · DUB");
    assert.equal(streams[3].quality, "1080p · EN Audio · MP4");

    // 5. 1080p Hardsub EN beats 1080p Hardsub unknown even with higher latency
    assert.equal(streams[4].name, "Anikoto · HD-1 · SUB · Hardsub");
    assert.equal(streams[4].quality, "1080p · Burned EN · HLS");
    assert.equal(streams[5].name, "Xanime · Mirror · SUB · Hardsub");
    assert.equal(streams[5].quality, "1080p · Hardsub · HLS");

    // 6. 720p Softsub (no EN, 3 subs, duplicate name disambiguated)
    assert.equal(streams[6].name, "TestC · EmptySoft · SUB · Softsub");
    assert.equal(streams[6].quality, "720p · Softsub · HLS");
    assert.equal(streams[7].name, "TestC · Low · SUB · Softsub");
    assert.equal(streams[7].quality, "720p · No EN · 3 Subs · HLS");
    assert.equal(streams[8].name, "TestC · Low 2 · SUB · Softsub");

    // 7. Auto RAW with AV1
    assert.equal(streams[9].name, "Xanime · Primary · RAW");
    assert.equal(streams[9].quality, "Auto · JP Audio · No Subs · HLS · AV1");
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
    assert.throws(() => pkcs7Unpad(badPad), /Corrupted PKCS#7/);
    assert.throws(() => pkcs7Unpad(new Uint8Array(16).fill(0x00)), /Invalid PKCS#7/);
    assert.throws(() => pkcs7Unpad(new Uint8Array(16).fill(0x11)), /Invalid PKCS#7/);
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
    assert.equal(run.result[0].name, "Mock · S1 · SUB · Softsub");
    assert.equal(run.result[0].quality, "1080p · Softsub · HLS");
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
