/**
 * Live QuickJS E2E + real media playability verification for compiled CJS bundles.
 *
 * Executes every scraper listed in `manifest.json` (`providers/<id>.js`) inside
 * `runBundleFileInQuickJs` (16 MiB WASM cap, zero Node/browser/timer globals,
 * text-only FetchBridge, strict zero dangling jobs).
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runBundleFileInQuickJs } from "./quickjs-sandbox.mjs";

const MANIFEST_PATH = resolve(process.cwd(), "manifest.json");
const BENCHMARK_CASES = [
  { label: "Frieren S1E1", args: ["209867", "tv", 1, 1] },
  { label: "Frieren S2E1 (series)", args: ["209867", "series", 2, 1] },
  { label: "One Piece S1E1", args: ["37854", "tv", 1, 1] },
  { label: "One Piece S21E194", args: ["37854", "tv", 21, 194] },
  { label: "Spirited Away", args: ["129", "movie", undefined, undefined] },
];

function assertStreamSchema(stream, providerId) {
  assert.equal(typeof stream.name, "string", `${providerId}: stream.name must be string`);
  assert.equal(typeof stream.title, "string", `${providerId}: stream.title must be string`);
  assert.equal(typeof stream.description, "string", `${providerId}: stream.description must be string`);
  assert.match(stream.url, /^https?:\/\//i, `${providerId}: invalid stream URL ${stream.url}`);
  assert.equal(typeof stream.quality, "string", `${providerId}: stream.quality must be string`);
  assert.equal(typeof stream.headers, "object", `${providerId}: stream.headers must be object`);
  if (stream.subtitles !== undefined) {
    assert.ok(Array.isArray(stream.subtitles), `${providerId}: stream.subtitles must be array`);
    for (const sub of stream.subtitles) {
      assert.equal(typeof sub.id, "string");
      assert.equal(typeof sub.lang, "string");
      assert.equal(typeof sub.label, "string", `${providerId}: subtitle.label must be string`);
      assert.notEqual(sub.lang.toLowerCase(), "unknown", `${providerId}: subtitle.lang must not be Unknown`);
      assert.match(sub.url, /^https?:\/\//i, `${providerId}: invalid subtitle URL ${sub.url}`);
    }
  }
  assert.doesNotMatch(stream.name, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i, `${providerId}: clutter in name`);
  assert.doesNotMatch(stream.quality, /\b(?:HLS|MP4|H\.264|HEVC|AV1)\b/i, `${providerId}: clutter in quality`);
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

async function verifyHlsPlayable(stream) {
  const res = await fetch(stream.url, {
    headers: stream.headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { ok: false, reason: `master HTTP ${res.status}` };
  }
  const masterText = await res.text();
  if (!masterText.trimStart().startsWith("#EXTM3U")) {
    return { ok: false, reason: "master missing #EXTM3U" };
  }

  const baseUrl = res.url || stream.url;
  const firstEntry = firstNonCommentLine(masterText);
  if (!firstEntry) {
    return { ok: false, reason: "playlist contains no variant/segment URI" };
  }

  let mediaPlaylistUrl = baseUrl;
  let segmentUrl = resolveRelativeUrl(baseUrl, firstEntry);

  if (masterText.includes("#EXT-X-STREAM-INF:")) {
    mediaPlaylistUrl = segmentUrl;
    const varRes = await fetch(mediaPlaylistUrl, {
      headers: stream.headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!varRes.ok) {
      return { ok: false, reason: `variant HTTP ${varRes.status}` };
    }
    const varText = await varRes.text();
    if (!varText.trimStart().startsWith("#EXTM3U")) {
      return { ok: false, reason: "variant missing #EXTM3U" };
    }
    const firstSeg = firstNonCommentLine(varText);
    if (!firstSeg) {
      return { ok: false, reason: "variant playlist has no segment URI" };
    }
    segmentUrl = resolveRelativeUrl(varRes.url || mediaPlaylistUrl, firstSeg);
  }

  const segRes = await fetch(segmentUrl, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (segRes.headers.get("content-type") ?? "").toLowerCase();
  if (segRes.status !== 200 && segRes.status !== 206) {
    return { ok: false, reason: `segment HTTP ${segRes.status}` };
  }
  if (ct.includes("text/html")) {
    return { ok: false, reason: `segment returned HTML (${ct})` };
  }
  return { ok: true, detail: `HLS master 200 + seg ${segRes.status} (${ct || "binary"})` };
}

async function verifyMp4Playable(stream) {
  const res = await fetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (res.status !== 200 && res.status !== 206) {
    return { ok: false, reason: `MP4 HTTP ${res.status}` };
  }
  if (ct.includes("text/html") || ct.includes("application/json")) {
    return { ok: false, reason: `MP4 returned non-media content-type (${ct})` };
  }
  return { ok: true, detail: `MP4 range ${res.status} (${ct || "binary"})` };
}

async function verifySubtitle(sub, headers) {
  const res = await fetch(sub.url, {
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    return { ok: false, reason: `HTTP ${res.status}` };
  }
  const text = (await res.text()).trimStart();
  const valid =
    text.startsWith("WEBVTT") ||
    text.includes("[Script Info]") ||
    /^\d+\s*\r?\n\d{2}:\d{2}:\d{2}/.test(text);
  return valid
    ? { ok: true, detail: `${sub.lang} HTTP ${res.status} (${text.slice(0, 12).replace(/\s+/g, " ")})` }
    : { ok: false, reason: `unexpected body start: ${text.slice(0, 40)}` };
}

async function verifyStreamPlayability(stream) {
  if (/\.m3u8(?:[?#]|$)/i.test(stream.url)) return verifyHlsPlayable(stream);
  if (/\.(?:mp4|mkv|webm)(?:[?#]|$)/i.test(stream.url)) return verifyMp4Playable(stream);
  const probe = await fetch(stream.url, {
    headers: { ...stream.headers, Range: "bytes=0-1023" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = (probe.headers.get("content-type") ?? "").toLowerCase();
  if (probe.status !== 200 && probe.status !== 206) {
    return { ok: false, reason: `HTTP ${probe.status}` };
  }
  if (ct.includes("mpegurl") || ct.includes("text/plain")) {
    const sample = (await probe.text()).trimStart();
    if (sample.startsWith("#EXTM3U")) return verifyHlsPlayable(stream);
  }
  if (ct.includes("text/html") || ct.includes("application/json")) {
    return { ok: false, reason: `non-media content-type (${ct})` };
  }
  return { ok: true, detail: `MP4 range ${probe.status} (${ct || "binary"})` };
}

async function main() {
  assert.ok(existsSync(MANIFEST_PATH), "manifest.json missing — run npm run build first");
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.ok(Array.isArray(manifest.scrapers) && manifest.scrapers.length > 0, "No scrapers in manifest.json");

  const filterArg = process.argv.find((a) => a.startsWith("--provider="));
  const filterId = filterArg ? filterArg.slice("--provider=".length).trim() : "";
  const selectedScrapers = filterId
    ? manifest.scrapers.filter((s) => s.id === filterId)
    : manifest.scrapers;
  assert.ok(selectedScrapers.length > 0, `No scraper matched filter "${filterId}"`);

  let anyHardFailure = false;

  for (const scraper of selectedScrapers) {
    const bundlePath = resolve(process.cwd(), scraper.filename);
    const sizeKb = (readFileSync(bundlePath).byteLength / 1024).toFixed(2);
    console.log(`\n=== ${scraper.id} (${scraper.filename}, ${sizeKb} KB) ===`);

    let providerPlayableCount = 0;
    let providerSubOkCount = 0;
    let providerStreamTotal = 0;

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

      for (const s of streams) {
        assertStreamSchema(s, scraper.id);
      }

      if (streams.length === 0) {
        console.log(`  [EMPTY] ${bench.label} (${elapsed}ms, ${run.fetchCalls} fetches)`);
        if (run.logs.length > 0) {
          console.log(`    logs: ${run.logs.slice(0, 4).join(" | ")}`);
        }
        continue;
      }

      // Verify playability of up to first 2 distinct streams (prefer checking both HLS/MP4 if present)
      const toCheck = streams.slice(0, 2);
      const checks = [];
      let casePlayable = false;
      for (const s of toCheck) {
        const res = await verifyStreamPlayability(s);
        checks.push(`${s.name} [${s.title}]: ${res.ok ? res.detail : `FAIL(${res.reason})`}`);
        if (res.ok) {
          providerPlayableCount += 1;
          casePlayable = true;
        }
      }

      // Verify at least 1 subtitle when present on top stream
      let subStatus = "no subs";
      const subStream = streams.find((s) => Array.isArray(s.subtitles) && s.subtitles.length > 0);
      if (subStream) {
        const sub = subStream.subtitles[0];
        const subRes = await verifySubtitle(sub, subStream.headers);
        subStatus = subRes.ok ? `sub OK (${subRes.detail})` : `sub FAIL (${subRes.reason})`;
        if (subRes.ok) providerSubOkCount += 1;
      }

      console.log(
        `  [${casePlayable ? "OK" : "NO_PLAY"}] ${bench.label} (${elapsed}ms, ${run.fetchCalls} fetches, ${streams.length} streams, ${subStatus})`
      );
      for (const line of checks) {
        console.log(`    - ${line}`);
      }
    }

    console.log(
      `  SUMMARY ${scraper.id}: totalStreams=${providerStreamTotal}, playableChecks=${providerPlayableCount}, subChecksOk=${providerSubOkCount}`
    );
    if (providerPlayableCount === 0) {
      anyHardFailure = true;
    }
  }

  if (anyHardFailure) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[test:live] FAILED:", err);
  process.exit(1);
});
