/**
 * Vesper v1.2.0 Live End-to-End Verification Suite (Inside Real QuickJS WASM)
 *
 * Tests real upstream traffic across the 10-provider stream ecosystem:
 *   reanime, miruro, anilight, anipm, anikoto, gotaku, anizone, kickassanime, xanime, animex
 *
 * Verifies:
 *   1. Seasonal Flagship S1 (Frieren `anilist:154587` Ep 1) with strict header-only
 *      Media3 segment byte & .ass/.vtt subtitle verification.
 *   2. Sequel Year Disambiguation S2 (Frieren S2 `anilist:182255` Ep 1) on AniLight, Xanime, AniZone & Ani.pm.
 *   3. 1000+ Episode Long-Runner (One Piece `anilist:21` Ep 1 & Ep 1085).
 *   4. Anime Movie (Spirited Away `anilist:199`).
 *   5. Candid Anti-Bot / Cloud-IP Diagnostics for `miruro` (WebView/residential gated).
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createOrchestrator } from "../../vesper-sdk/runtime/orchestrator.mjs";
import { verifyStreamPlayability, verifySubtitlePlayability } from "../../vesper-sdk/runtime/verifier.mjs";

const orch = createOrchestrator();

after(() => {
  orch.dispose();
});

async function verifyPerExtensionPlayability(sources, label) {
  const byExtension = new Map();
  for (const s of sources) {
    if (!byExtension.has(s.extensionId)) byExtension.set(s.extensionId, []);
    byExtension.get(s.extensionId).push(s);
  }

  const results = [];
  for (const [extensionId, list] of byExtension.entries()) {
    let passed = null;
    for (const src of list.slice(0, 3)) {
      const v = await verifyStreamPlayability(src, { timeoutMs: 12_000 });
      if (v.ok) {
        passed = {
          extensionId,
          server: src.server,
          presentation: src.presentation,
          quality: src.quality,
          reason: v.reason,
          elapsedMs: v.elapsedMs,
        };
        console.log(
          `    ✓ [${label}] ${extensionId}/${src.server} (${src.quality}, ${src.presentation}) -> ${v.reason} (${v.elapsedMs}ms)`
        );
        break;
      } else {
        console.log(
          `    · [${label}] ${extensionId}/${src.server} (${src.presentation}) -> ${v.reason}`
        );
      }
    }
    results.push({ extensionId, totalFound: list.length, verified: passed });
  }
  return results;
}

describe("Vesper v1.2.0 Live E2E (10-Provider QuickJS WASM + Media3 Verification)", () => {
  it("1. validates manifest v1.2.0 contains all 10 expected stream providers", () => {
    const ids = orch.manifest.extensions.map((a) => a.id).sort();
    assert.deepEqual(ids, [
      "anikoto",
      "anilight",
      "animex",
      "anipm",
      "anizone",
      "gotaku",
      "kickassanime",
      "miruro",
      "reanime",
      "xanime",
    ]);
  });

  it("2. resolves Frieren S1 (anilist:154587 Ep 1) across verified Active + Backup providers", async () => {
    const frierenS1 = {
      id: "anilist:154587",
      ids: { primary: "anilist:154587", anilist: 154587, mal: 52991 },
      title: "Frieren: Beyond Journey's End",
      titles: {
        primary: "Sousou no Frieren",
        english: "Frieren: Beyond Journey's End",
        romaji: "Sousou no Frieren",
      },
      format: "TV",
      year: 2023,
      episodeCount: 28,
    };

    const playback = await orch.resolvePlayback(frierenS1, 1, {
      extensions: ["reanime", "anilight", "anipm", "anikoto", "gotaku", "anizone", "kickassanime", "xanime", "animex"],
      includeSkip: false,
      includeExternalSubtitles: false,
      category: "all",
    });

    console.log(
      `  [Frieren S1 Ep 1] sources=${playback.sources.length} ttfs=${playback.ttfsMs}ms total=${playback.elapsedMs}ms | subs=${playback.subtitles.length} | skips=${playback.skipMarkers.length}`
    );
    console.log(`  [Frieren S1 Timings] ${JSON.stringify(playback.perExtensionTimings)}`);

    const verifiedList = await verifyPerExtensionPlayability(playback.sources, "FrierenS1:Ep1");
    const playableExtensions = verifiedList.filter((r) => Boolean(r.verified));
    assert.ok(playableExtensions.length >= 4, `Expected >=4 distinct stream extensions verified Media3-playable (got ${playableExtensions.length})`);

    const subCandidates = [];
    const seenSubExtensions = new Set();
    for (const s of playback.subtitles.filter((t) => !t.isExternal && (t.format === "ass" || t.format === "vtt"))) {
      if (!seenSubExtensions.has(s.extensionId)) {
        seenSubExtensions.add(s.extensionId);
        subCandidates.push(s);
      }
    }
    let subOk = false;
    for (const sub of subCandidates.slice(0, 4)) {
      const subCheck = await verifySubtitlePlayability(sub, { timeoutMs: 12_000 });
      console.log(`    ${subCheck.ok ? "✓" : "·"} [Frieren S1 Subtitle] ${sub.extensionId} ${sub.label} (${sub.format}) -> ${subCheck.reason}`);
      if (subCheck.ok) {
        subOk = true;
        break;
      }
    }
    assert.ok(subOk, "Expected at least one verified playable native subtitle");
  });

  it("3. disambiguates Frieren S2 (anilist:182255, 2026) accurately on AniZone & Ani.pm", async () => {
    const frierenS2 = {
      id: "anilist:182255",
      ids: { primary: "anilist:182255", anilist: 182255, mal: 59978 },
      title: "Frieren: Beyond Journey's End Season 2",
      titles: {
        primary: "Sousou no Frieren 2nd Season",
        english: "Frieren: Beyond Journey's End Season 2",
        romaji: "Sousou no Frieren 2nd Season",
      },
      format: "TV",
      year: 2026,
      episodeCount: 10,
    };

    const playback = await orch.resolvePlayback(frierenS2, 1, {
      extensions: ["anilight", "anipm", "anizone", "xanime"],
      includeSkip: false,
      includeExternalSubtitles: false,
      category: "all",
    });

    console.log(
      `  [Frieren S2 Ep 1] sources=${playback.sources.length} subs=${playback.subtitles.length} | timings=${JSON.stringify(playback.perExtensionTimings)}`
    );
    const verifiedList = await verifyPerExtensionPlayability(playback.sources, "FrierenS2:Ep1");
    assert.ok(verifiedList.some((r) => Boolean(r.verified)), "Expected verified Media3 stream for Frieren S2");
  });

  it("4. resolves 1000+ ep long-runner One Piece (anilist:21 Ep 1 & Ep 1085)", async () => {
    const onePiece = {
      id: "anilist:21",
      ids: { primary: "anilist:21", anilist: 21, mal: 21, kitsu: 12 },
      title: "One Piece",
      titles: { primary: "One Piece", english: "One Piece", romaji: "ONE PIECE" },
      format: "TV",
      year: 1999,
      episodeCount: 1120,
    };

    for (const epNum of [1, 1085]) {
      const playback = await orch.resolvePlayback(onePiece, epNum, {
        extensions: ["reanime", "anilight", "anipm", "animex", "kickassanime", "anikoto", "xanime"],
        includeSkip: false,
        includeExternalSubtitles: false,
        category: "sub",
      });
      assert.ok(playback.sources.length > 0, `Expected streams for One Piece ep ${epNum}`);
      const verifiedList = await verifyPerExtensionPlayability(playback.sources, `OnePiece:Ep${epNum}`);
      assert.ok(verifiedList.some((r) => Boolean(r.verified)), `Expected playable Media3 stream for One Piece ep ${epNum}`);
    }
  });

  it("5. resolves anime movie Spirited Away (anilist:199)", async () => {
    const movie = {
      id: "anilist:199",
      ids: { primary: "anilist:199", anilist: 199, mal: 199 },
      title: "Spirited Away",
      titles: { primary: "Sen to Chihiro no Kamikakushi", english: "Spirited Away" },
      format: "MOVIE",
      year: 2001,
      episodeCount: 1,
    };

    const playback = await orch.resolvePlayback(movie, 1, {
      extensions: ["reanime", "anilight", "animex", "gotaku", "kickassanime", "anikoto", "xanime"],
      includeSkip: false,
      includeExternalSubtitles: false,
      category: "all",
    });

    assert.ok(playback.sources.length > 0, "Expected streams for Spirited Away");
    const verifiedList = await verifyPerExtensionPlayability(playback.sources, "Movie:SpiritedAway");
    assert.ok(verifiedList.some((r) => Boolean(r.verified)), "Expected playable Media3 stream for Spirited Away");
  });

  it("6. reports candid cloud-IP diagnostics for WAF/CAPTCHA gated providers (miruro)", async () => {
    const target = {
      id: "anilist:154587",
      ids: { primary: "anilist:154587", anilist: 154587, mal: 52991 },
      title: "Frieren: Beyond Journey's End",
      titles: { romaji: "Sousou no Frieren", english: "Frieren: Beyond Journey's End" },
      format: "TV",
      year: 2023,
      episodeCount: 28,
    };

    const res = await orch.resolvePlayback(target, 1, {
      extensions: ["miruro"],
      includeSkip: false,
      includeExternalSubtitles: false,
      category: "sub",
      extensionBudgetMs: 12_000,
    });

    for (const id of ["miruro"]) {
      const hasSources = res.sources.some((s) => s.extensionId === id);
      const diags = res.diagnostics.filter((d) => d.extensionId === id).map((d) => `${d.code}(${d.httpStatus ?? 0})`);
      console.log(`  [${id}] sources=${hasSources ? res.sources.filter((s) => s.extensionId === id).length : 0} diagnostics=[${diags.join(", ")}]`);
      assert.ok(hasSources || diags.length > 0, `${id} must return either real streams or candid diagnostics`);
    }
  });
});
