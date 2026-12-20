/**
 * Vesper Extension — Miruro (Streams + Subtitles)
 *
 * Outer Vesper v1.1.0 shell around Miruro's preserved working core (`client.ts` + `extractor.ts`).
 */

import {
  defineExtension,
  type ResourceEnvelope,
  type SettingField,
  type StreamBundle,
  type StreamRequest,
  type SubtitleRequest,
  type SubtitleTrack,
} from "../../../../vesper-sdk/sdk";
import { ALL_EXTRACTORS } from "../../extractors";
import { createEnvelope, createStreamCollector } from "../../../../vesper-sdk/src/lib/envelope";
import {
  computeBudgetedTimeout,
  isCancelled,
  readSettings,
  withSwrCache,
} from "../../../../vesper-sdk/src/lib/host";
import { runBounded } from "../../../../vesper-sdk/src/lib/net";
import {
  fetchMiruroJson,
  getMiruroConfig,
  resolveMiruroAnimeId,
  type MiruroConfig,
} from "./client";
import { extractMiruroPlayPayload } from "./extractor";

const EXTENSION_ID = "miruro";

interface MiruroSettings extends Record<string, unknown> {
  preferredOrigin: string;
  useWebViewClearance: boolean;
}

const DEFAULT_SETTINGS: MiruroSettings = {
  preferredOrigin: "",
  useWebViewClearance: true,
};

const SETTINGS_SCHEMA: SettingField[] = [
  {
    key: "preferredOrigin",
    label: "Preferred Origin",
    type: "select",
    default: "",
    group: "network",
    options: [
      { label: "Auto (OTA mirrors.json)", value: "" },
      { label: "miruro.cx", value: "https://www.miruro.cx" },
      { label: "miruro.bz", value: "https://www.miruro.bz" },
      { label: "miruro.to", value: "https://www.miruro.to" },
    ],
  },
  {
    key: "useWebViewClearance",
    label: "WebView CF Clearance",
    type: "toggle",
    default: true,
    group: "network",
    description: "Use VesperHost.webview when Cloudflare challenges a Miruro mirror.",
  },
];

async function resolveMiruroStreams(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
  const startedAt = Date.now();
  const collector = createStreamCollector(EXTENSION_ID, req.sink);
  const settings = readSettings(DEFAULT_SETTINGS, req.settings);

  const clientOpts = {
    preferredOrigin: settings.preferredOrigin || undefined,
    timeoutMs: computeBudgetedTimeout(8_000, req.budgetMs, startedAt),
    cancelToken: req.cancelToken,
    useWebView: Boolean(settings.useWebViewClearance),
  };

  // Fetch config and anime ID in parallel to minimize cold latency
  const [cfgRes, idRes] = await Promise.all([
    getMiruroConfig(clientOpts),
    resolveMiruroAnimeId(req.anime, clientOpts),
  ]);

  let config: MiruroConfig | null = null;
  if (cfgRes.ok) {
    config = cfgRes.data;
  } else {
    collector.diag(cfgRes.code, "resolve", cfgRes.message, {
      severity: cfgRes.code === "CLOUDFLARE_CHALLENGE" ? "error" : "warn",
      httpStatus: cfgRes.status,
      retryable: cfgRes.retryable,
      hint: cfgRes.hint,
    });
  }

  if (!idRes.ok) {
    collector.diag(idRes.code, "search", idRes.message, {
      httpStatus: idRes.status,
      retryable: idRes.retryable,
      hint: idRes.hint,
    });
    return collector.finalize();
  }

  const miruroId = idRes.data;
  const preferredOrigin = idRes.origin || config?.origin || clientOpts.preferredOrigin;
  const epCandidates: number[] = [req.episode.number];
  if (
    typeof req.episode.absoluteNumber === "number" &&
    req.episode.absoluteNumber > 0 &&
    req.episode.absoluteNumber !== req.episode.number
  ) {
    epCandidates.push(req.episode.absoluteNumber);
  }

  let playPayload: unknown = null;
  let playOrigin = preferredOrigin || "https://www.miruro.cx";
  let cacheHint;

  for (const epNum of epCandidates) {
    if (isCancelled(req.cancelToken)) break;
    const swr = await withSwrCache<{ ok: true; data: unknown; origin: string } | { ok: false; error: Awaited<ReturnType<typeof fetchMiruroJson>> }>(
      {
        key: `miruro:play:v2:${miruroId}:ep:${epNum}`,
        ttlMs: 3 * 60_000,
        staleWhileRevalidateMs: 10 * 60_000,
        allowStale: req.allowStale,
        shouldCache: (v) => v.ok,
      },
      async () => {
        const res = await fetchMiruroJson<unknown>(
          `/api/v1/anime/${encodeURIComponent(miruroId)}/episodes/${epNum}/play`,
          {
            ...clientOpts,
            preferredOrigin,
            timeoutMs: computeBudgetedTimeout(8_000, req.budgetMs, startedAt),
          }
        );
        if (res.ok) return { ok: true, data: res.data, origin: res.origin };
        return { ok: false, error: res };
      }
    );

    cacheHint = swr.cache;
    if (swr.value.ok) {
      playPayload = swr.value.data;
      playOrigin = swr.value.origin;
      break;
    } else if (!swr.value.error.ok) {
      const err = swr.value.error;
      collector.diag(err.code, "servers", err.message, {
        httpStatus: err.status,
        retryable: err.retryable,
        hint: err.hint,
      });
      if (err.code === "CLOUDFLARE_CHALLENGE" || err.code === "CIRCUIT_OPEN" || err.code === "CANCELLED") {
        break;
      }
    }
  }

  if (!playPayload) {
    return collector.finalize(cacheHint);
  }

  const extracted = extractMiruroPlayPayload(playPayload, {
    extensionId: EXTENSION_ID,
    origin: playOrigin,
    category: req.category,
    config,
  });

  for (const s of extracted.sources) collector.emitSource(s);
  for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
  for (const skip of extracted.skipMarkers) collector.emitSkip(skip);

  // Fallback to shared video-host extractors if Miruro returned only embed URLs (exhaustive, no server cap)
  if (collector.sourceCount() === 0 && extracted.embedTargets.length > 0) {
    const targets = extracted.embedTargets;
    await runBounded(
      targets,
      5,
      async (target) => {
        if (isCancelled(req.cancelToken)) return;
        const extractor = ALL_EXTRACTORS.find((e) => e.canHandle(target.embedUrl));
        if (!extractor) return;
        const out = await extractor.extract({
          embedUrl: target.embedUrl,
          referer: target.referer,
          extensionId: EXTENSION_ID,
          providerAlias: target.providerAlias,
          server: target.serverName,
          category: target.category,
          subType: target.subType,
          serverBonus: target.serverBonus,
          timeoutMs: computeBudgetedTimeout(6_000, req.budgetMs, startedAt),
          cancelToken: req.cancelToken,
        });
        for (const s of out.sources) collector.emitSource(s);
        for (const sub of out.subtitles) collector.emitSubtitle(sub);
        for (const skip of out.skipMarkers) collector.emitSkip(skip);
        for (const d of out.diagnostics) collector.emitDiagnostic(d);
      },
      {
        isCancelled: () => isCancelled(req.cancelToken),
        budgetMs: req.budgetMs,
        startedAtMs: startedAt,
      }
    );
  }

  if (collector.sourceCount() === 0) {
    collector.diag(
      "NO_SERVERS",
      "servers",
      `Miruro returned zero playable servers for ${miruroId} ep ${req.episode.number}.`
    );
  }

  return collector.finalize(cacheHint);
}

export default defineExtension({
  apiVersion: 1,
  id: EXTENSION_ID,
  name: "Miruro",
  version: "1.0.0",
  resources: ["streams", "subtitles"],
  idPrefixes: ["anilist:", "mal:", "kitsu:", "miruro:"],

  getSettingsSchema(): SettingField[] {
    return SETTINGS_SCHEMA;
  },

  async resolveStreams(req: StreamRequest): Promise<ResourceEnvelope<StreamBundle>> {
    return resolveMiruroStreams(req);
  },

  async resolveSubtitles(req: SubtitleRequest): Promise<ResourceEnvelope<SubtitleTrack[]>> {
    const startedAt = Date.now();
    const res = await resolveMiruroStreams({
      anime: req.anime,
      episode: req.episode,
      category: "sub",
      settings: req.settings,
      cancelToken: req.cancelToken,
      budgetMs: req.budgetMs,
      allowStale: req.allowStale,
      sink: req.sink,
    });

    let tracks = res.data.subtitles;
    if (req.preferredLanguages && req.preferredLanguages.length > 0) {
      const prefs = new Set(req.preferredLanguages.map((l) => l.toLowerCase()));
      tracks = [...tracks].sort((a, b) => (prefs.has(a.language) ? 0 : 1) - (prefs.has(b.language) ? 0 : 1));
    }

    return createEnvelope(tracks, {
      startedAtMs: startedAt,
      cache: res.cache,
      diagnostics: res.diagnostics,
      partial: res.partial,
    });
  },
});
