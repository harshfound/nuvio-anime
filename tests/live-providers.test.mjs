/**
 * Live QuickJS E2E + real media playability + HLS #EXTINF duration sanity guard
 * for all compiled CJS bundles inside `manifest.json`.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runBundleFileInQuickJs } from "./quickjs-sandbox.mjs";

const MANIFEST_PATH = resolve(process.cwd(), "manifest.json");
const BENCHMARK_CASES = [
  { label: "Black Clover S2E1", args: ["73223", "tv", 2, 1], isTv: true, minMin: 15, maxMin: 35, printCards: true },
  { label: "Demon Slayer S3E1 (47m special premiere)", args: ["85937", "tv", 3, 1], isTv: true, minMin: 42, maxMin: 52, printCards: false },
  { label: "Attack on Titan S3E13", args: ["1429", "tv", 3, 13], isTv: true, minMin: 15, maxMin: 35, printCards: false },
  { label: "Spy x Family S1E15", args: ["120089", "tv", 1, 15], isTv: true, minMin: 15, maxMin: 35, printCards: false },
  { label: "Frieren S1E1", args: ["209867", "tv", 1, 1], isTv: true, minMin: 15, maxMin: 35, printCards: true },
  { label: "One Piece S21E194", args: ["37854", "tv", 21, 194], isTv: true, minMin: 15, maxMin: 35, printCards: false },
  { label: "Spirited Away", args: ["129", "movie", undefined, undefined], isTv: false, minMin: 90, maxMin: 160, printCards: false },
];

function assertStreamSchema(stream, providerId) {
  assert.equal(typeof stream.name, "string", `${providerId}: stream.name must be string`);
  assert.equal(typeof stream.title, "string", `${providerId}: stream.title must be string`);
  assert.equal(typeof stream.description, "string", `${providerId}: stream.description must be string`);
  assert.match(stream.url, /^https?:\/\//i, `${providerId}: invalid stream URL ${stream.url}`);
  assert.equal(typeof stream.quality, "string", `${providerId}: stream.quality must be string`);
  assert.equal(typeof stream.headers, "object", `${providerId}: stream.headers must be object`);
  assert.doesNotMatch(stream.name, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i, `${providerId}: clutter in name (${stream.name})`);
  assert.doesNotMatch(stream.quality, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i, `${providerId}: clutter in quality (${stream.quality})`);
  assert.doesNotMatch(stream.name, /DUB\s*·\s*Softsub/i, `${providerId}: forbidden DUB · Softsub in name`);
  assert.doesNotMatch(stream.quality, /DUB\s*·\s*Softsub/i, `${providerId}: forbidden DUB · Softsub in quality`);
  assert.doesNotMatch(stream.quality, /~?\d+(?:\.\d+)?\s*(?:MB|GB)\b/i, `${providerId}: double-size leak in quality (${stream.quality})`);
  assert.doesNotMatch(stream.description, /~?\d+(?:\.\d+)?\s*(?:MB|GB)\b/i, `${providerId}: double-size leak in description (${stream.description})`);
  if (stream.size !== undefined) {
    assert.ok(!stream.quality.includes(stream.size), `${providerId}: size duplicated inside quality`);
  }
  if (stream.subtitles !== undefined) {
    assert.ok(Array.isArray(stream.subtitles), `${providerId}: stream.subtitles must be array`);
    for (const sub of stream.subtitles) {
      assert.equal(typeof sub.id, "string");
      assert.equal(typeof sub.lang, "string");
      assert.equal(typeof sub.label, "string", `${providerId}: subtitle.label must be string`);
      assert.notEqual(sub.lang.toLowerCase(), "unknown", `${providerId}: subtitle.lang must not be Unknown`);
      assert.notEqual(sub.label.toLowerCase(), "unknown", `${providerId}: subtitle.label must not be Unknown`);
      assert.match(sub.url, /^https?:\/\//i, `${providerId}: invalid subtitle URL ${sub.url}`);
    }
  }
}

function resolveRelativeUrl(base, target) {
  return new URL(target.trim(), base).toString();
}

function firstNonCommentLine(text) {
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return null;
}

function sumExtinfSeconds(playlistText) {
  let total = 0;
  let count = 0;
  const re = /#EXTINF:([0-9]+(?:\.[0-9]+)?)/g;
  let m;
  while ((m = re.exec(playlistText)) !== null) {
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val) && val > 0) {
      total += val;
      count += 1;
    }
  }
  return count > 0 ? total : null;
}

async function verifyHlsPlayable(stream, bench) {
  const res = await fetch(stream.url, {
    headers: stream.headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return { ok: false, reason: `master HTTP ${res.status}`, durBad: false };
  const masterText = await res.text();
  if (!masterText.trimStart().startsWith("#EXTM3U")) {
    return { ok: false, reason: "master missing #EXTM3U", durBad: false };
  }

  const baseUrl = res.url || stream.url;
  const firstEntry = firstNonCommentLine(masterText);
  if (!firstEntry) return { ok: false, reason: "playlist contains no variant/segment URI", durBad: false };

  let mediaText = masterText;
  let mediaPlaylistUrl = baseUrl;
  let segmentUrl = resolveRelativeUrl(baseUrl, firstEntry);

  if (masterText.includes("#EXT-X-STREAM-INF:")) {
    mediaPlaylistUrl = segmentUrl;
    const varRes = await fetch(mediaPlaylistUrl, {
      headers: stream.headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!varRes.ok) return { ok: false, reason: `variant HTTP ${varRes.status}`, durBad: false };
    mediaText = await varRes.text();
    if (!mediaText.trimStart().startsWith("#EXTM3U")) {
      return { ok: false, reason: "variant missing #EXTM3U", durBad: false };
    }
    const firstSeg = firstNonCommentLine(mediaText);
    if (!firstSeg) return { ok: false, reason: "variant playlist has no segment URI", durBad: false };
    segmentUrl = resolveRelativeUrl(varRes.url || mediaPlaylistUrl, firstSeg);
  }

  const durSec = sumExtinfSeconds(mediaText);
  const durMin = durSec !== null ? durSec / 60 : null;
  const durTag = durMin !== null ? `, dur=${durMin.toFixed(1)}m` : "";
  if (durSec !== null && (durSec < bench.minMin * 60 || durSec > bench.maxMin * 60)) {
    return {
      ok: false,
      durBad: true,
      reason: `Duration sanity FAILED: ${durMin.toFixed(1)}m (expected ${bench.minMin}–${bench.maxMin}m)`,
    };
  }

  const segRes = await fetch(segmentUrl, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (segRes.headers.get("content-type") ?? "").toLowerCase();
  if (segRes.status !== 200 && segRes.status !== 206) {
    return { ok: false, reason: `segment HTTP ${segRes.status}${durTag}`, durBad: false };
  }
  if (ct.includes("text/html")) {
    return { ok: false, reason: `segment returned HTML (${ct})${durTag}`, durBad: false };
  }
  return { ok: true, durBad: false, detail: `HLS 200 + seg ${segRes.status} (${ct || "binary"}${durTag})` };
}

async function verifyMp4Playable(stream) {
  const res = await fetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (res.status !== 200 && res.status !== 206) return { ok: false, durBad: false, reason: `MP4 HTTP ${res.status}` };
  if (ct.includes("text/html") || ct.includes("application/json")) {
    return { ok: false, durBad: false, reason: `MP4 returned non-media content-type (${ct})` };
  }
  return { ok: true, durBad: false, detail: `MP4 range ${res.status} (${ct || "binary"})` };
}

async function verifySubtitle(sub, headers) {
  const res = await fetch(sub.url, { headers, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  const text = (await res.text()).trimStart();
  const valid =
    text.startsWith("WEBVTT") ||
    text.includes("[Script Info]") ||
    /^\d+\s*\r?\n\d{2}:\d{2}:\d{2}/.test(text);
  return valid
    ? { ok: true, detail: `${sub.lang} HTTP ${res.status} (${text.slice(0, 12).replace(/\s+/g, " ")})` }
    : { ok: false, reason: `unexpected body start: ${text.slice(0, 40)}` };
}

async function verifyStreamPlayability(stream, bench) {
  if (/\.m3u8(?:[?#]|$)/i.test(stream.url)) return verifyHlsPlayable(stream, bench);
  if (/\.(?:mp4|mkv|webm)(?:[?#]|$)/i.test(stream.url)) return verifyMp4Playable(stream);
  const probe = await fetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (probe.headers.get("content-type") ?? "").toLowerCase();
  if (probe.status !== 200 && probe.status !== 206) return { ok: false, durBad: false, reason: `HTTP ${probe.status}` };
  if (ct.includes("mpegurl") || ct.includes("text/plain")) {
    const sample = (await probe.text()).trimStart();
    if (sample.startsWith("#EXTM3U")) return verifyHlsPlayable(stream, bench);
  }
  if (ct.includes("text/html") || ct.includes("application/json")) {
    return { ok: false, durBad: false, reason: `non-media content-type (${ct})` };
  }
  return { ok: true, durBad: false, detail: `MP4 range ${probe.status} (${ct || "binary"})` };
}

function printVisualCards(streams) {
  console.log("    CARDS:");
  for (const s of streams) {
    const subs = Array.isArray(s.subtitles) ? s.subtitles : [];
    console.log(`      name="${s.name}" | quality="${s.quality}" | size=${s.size ?? "(none)"} | subs=${subs.length}`);
    if (subs.length > 0) {
      const sample = subs.slice(0, 5).map((t) => `{id:${t.id}, lang:"${t.lang}", label:"${t.label}"}`).join(", ");
      console.log(`        top5 subs: ${sample}`);
    }
  }
}

async function main() {
  assert.ok(existsSync(MANIFEST_PATH), "manifest.json missing — run npm run build first");
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.ok(Array.isArray(manifest.scrapers) && manifest.scrapers.length > 0, "No scrapers in manifest.json");

  const filterArg = process.argv.find((a) => a.startsWith("--provider="));
  const filterId = filterArg ? filterArg.slice("--provider=".length).trim() : "";
  const selectedScrapers = filterId ? manifest.scrapers.filter((s) => s.id === filterId) : manifest.scrapers;
  assert.ok(selectedScrapers.length > 0, `No scraper matched filter "${filterId}"`);

  let anyHardFailure = false;

  for (const scraper of selectedScrapers) {
    const bundlePath = resolve(process.cwd(), scraper.filename);
    const sizeKb = (readFileSync(bundlePath).byteLength / 1024).toFixed(2);
    console.log(`\n=== ${scraper.id} (${scraper.filename}, ${sizeKb} KB) ===`);

    let providerPlayableCount = 0;
    let providerSubOkCount = 0;
    let providerStreamTotal = 0;
    let providerDurFailures = 0;

    for (const bench of BENCHMARK_CASES) {
      const t0 = Date.now();
      let run;
      try {
        run = await runBundleFileInQuickJs(bundlePath, bench.args);
      } catch (err) {
        console.log(`  [FAIL] ${bench.label}: QuickJS error: ${err.message}`);
        anyHardFailure = true;
        continue;
      }
      const elapsed = Date.now() - t0;
      const streams = Array.isArray(run.result) ? run.result : [];
      providerStreamTotal += streams.length;

      for (const s of streams) assertStreamSchema(s, scraper.id);

      if (streams.length === 0) {
        console.log(`  [EMPTY] ${bench.label} (${elapsed}ms, ${run.fetchCalls} fetches)`);
        if (run.logs.length > 0) console.log(`    logs: ${run.logs.slice(0, 4).join(" | ")}`);
        continue;
      }

      const toCheck = streams.slice(0, 2);
      const checks = [];
      let casePlayable = false;
      for (const s of toCheck) {
        const res = await verifyStreamPlayability(s, bench);
        checks.push(`${s.name} [${s.quality}]: ${res.ok ? res.detail : `FAIL(${res.reason})`}`);
        if (res.durBad) {
          providerDurFailures += 1;
          anyHardFailure = true;
        }
        if (res.ok) {
          providerPlayableCount += 1;
          casePlayable = true;
        }
      }

      let subStatus = "no subs";
      const subStream = streams.find((s) => Array.isArray(s.subtitles) && s.subtitles.length > 0);
      if (subStream) {
        const sub = subStream.subtitles[0];
        const subRes = await verifySubtitle(sub, subStream.headers);
        subStatus = subRes.ok ? `sub OK (${subRes.detail})` : `sub FAIL (${subRes.reason})`;
        if (subRes.ok) providerSubOkCount += 1;
      }

      console.log(`  [${casePlayable ? "OK" : "NO_PLAY"}] ${bench.label} (${elapsed}ms, ${run.fetchCalls} fetches, ${streams.length} streams, ${subStatus})`);
      for (const line of checks) console.log(`    - ${line}`);
      if (bench.printCards) printVisualCards(streams);
    }

    console.log(
      `  SUMMARY ${scraper.id}: totalStreams=${providerStreamTotal}, playableChecks=${providerPlayableCount}, subChecksOk=${providerSubOkCount}, durFailures=${providerDurFailures}`
    );
    if (providerPlayableCount === 0 || providerDurFailures > 0) anyHardFailure = true;
  }

  if (anyHardFailure) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[test:live] FAILED:", err);
  process.exit(1);
});
