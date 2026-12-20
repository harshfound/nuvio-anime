/**
 * Zero-dependency local preview & QuickJS sandbox inspector server.
 *
 * Serves `manifest.json`, compiled `providers/<id>.js` bundles, and a minimal
 * web UI on port 3000 so the repository runs cleanly under `npm run dev`
 * without adding any runtime dependencies or touching plugin bundles.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { runBundleFileInQuickJs } from "../tests/quickjs-sandbox.mjs";

const ROOT = resolve(process.cwd());
const MANIFEST_PATH = join(ROOT, "manifest.json");
const PORT = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const HOST = "0.0.0.0";
const MAX_BODY_BYTES = 16 * 1024;

function loadManifestWithSizes() {
  const raw = readFileSync(MANIFEST_PATH, "utf8");
  const manifest = JSON.parse(raw);
  const scrapers = Array.isArray(manifest.scrapers)
    ? manifest.scrapers.map((entry) => {
        const bundlePath = typeof entry.filename === "string" ? join(ROOT, entry.filename) : "";
        const sizeBytes = bundlePath && existsSync(bundlePath) ? statSync(bundlePath).size : 0;
        return { ...entry, sizeBytes };
      })
    : [];
  return { raw, manifest, scrapers };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        rejectBody(new Error("Invalid JSON body"));
      }
    });
    req.on("error", rejectBody);
  });
}

function buildIndexHtml(manifest, scrapers) {
  const totalBytes = scrapers.reduce((sum, s) => sum + s.sizeBytes, 0);
  const initialData = JSON.stringify({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    totalBytes,
    scrapers: scrapers.map((s) => ({
      id: s.id,
      name: s.name,
      filename: s.filename,
      version: s.version,
      supportedTypes: s.supportedTypes,
      contentLanguage: s.contentLanguage,
      formats: s.formats,
      enabled: s.enabled,
      sizeBytes: s.sizeBytes,
    })),
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Nuvio Anime Plugins — QuickJS Dev Preview</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0d12;
      --panel: #121620;
      --panel-2: #171c28;
      --border: #232a3b;
      --text: #e8ecf4;
      --muted: #8b95aa;
      --accent: #5eead4;
      --accent-dim: rgba(94, 234, 212, 0.12);
      --danger: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .wrap {
      max-width: 1080px;
      margin: 0 auto;
      padding: 32px 20px 64px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--border);
    }
    h1 {
      margin: 0;
      font-size: 26px;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 6px 0 0;
      color: var(--muted);
      font-size: 14px;
    }
    .links {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }
    a.btn, button {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      padding: 8px 14px;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
    }
    a.btn:hover, button:hover { border-color: #3a455e; }
    button.primary {
      background: var(--accent);
      color: #06211d;
      border-color: var(--accent);
      font-weight: 600;
    }
    button.primary:disabled {
      opacity: 0.6;
      cursor: wait;
    }
    .meta-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin: 24px 0;
    }
    .stat {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .stat-label {
      color: var(--muted);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    .stat-value {
      margin-top: 4px;
      font-size: 20px;
      font-weight: 600;
      font-family: var(--mono);
    }
    h2 {
      font-size: 14px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
      margin: 32px 0 12px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      font-size: 13px;
    }
    th, td {
      padding: 12px 14px;
      text-align: left;
      border-bottom: 1px solid var(--border);
    }
    th {
      color: var(--muted);
      font-weight: 500;
      background: var(--panel-2);
    }
    tr:last-child td { border-bottom: none; }
    code {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--accent);
    }
    .runner {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 20px;
    }
    .presets {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 16px;
    }
    .presets button {
      font-size: 12px;
      padding: 6px 10px;
      background: var(--panel-2);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 12px;
      align-items: end;
    }
    label {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
      color: var(--muted);
    }
    input, select {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 13px;
      font-family: var(--mono);
    }
    .status-line {
      margin-top: 16px;
      font-size: 13px;
      font-family: var(--mono);
      color: var(--muted);
    }
    .status-line.err { color: var(--danger); }
    .results {
      margin-top: 14px;
      display: grid;
      gap: 10px;
    }
    .stream-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px 14px;
      font-size: 13px;
    }
    .stream-head {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-weight: 600;
    }
    .stream-url {
      margin-top: 6px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
      word-break: break-all;
    }
    pre {
      margin: 14px 0 0;
      padding: 12px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
      overflow-x: auto;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1 id="repo-name">Nuvio Anime Plugins</h1>
        <p class="subtitle">Zero-dependency QuickJS media provider repository &amp; live sandbox inspector</p>
      </div>
      <div class="links">
        <a class="btn" href="/manifest.json" target="_blank" rel="noreferrer">manifest.json</a>
        <a class="btn" href="/api/manifest" target="_blank" rel="noreferrer">/api/manifest</a>
      </div>
    </header>

    <div class="meta-row" id="stats"></div>

    <h2>Compiled QuickJS Bundles</h2>
    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Bundle</th>
          <th>Formats</th>
          <th>Languages</th>
          <th>Size</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody id="providers-body"></tbody>
    </table>

    <h2>Live QuickJS Sandbox Runner (16 MiB WASM)</h2>
    <div class="runner">
      <div class="presets" id="presets"></div>
      <form id="test-form" class="grid">
        <label>
          Provider
          <select id="provider-select"></select>
        </label>
        <label>
          TMDB ID
          <input id="tmdb-input" value="209867" />
        </label>
        <label>
          Media Type
          <select id="type-select">
            <option value="tv">tv</option>
            <option value="series">series</option>
            <option value="movie">movie</option>
          </select>
        </label>
        <label>
          Season
          <input id="season-input" type="number" value="1" />
        </label>
        <label>
          Episode
          <input id="episode-input" type="number" value="1" />
        </label>
        <button class="primary" id="run-btn" type="submit">Run in QuickJS</button>
      </form>
      <div class="status-line" id="status-line">Ready. Pick a provider and press Run in QuickJS.</div>
      <div class="results" id="results"></div>
      <pre id="logs" hidden></pre>
    </div>
  </div>

  <script>
    const DATA = ${initialData};
    const PRESETS = [
      { label: "Frieren S1E1", tmdbId: "209867", mediaType: "tv", season: "1", episode: "1" },
      { label: "Frieren S2E1 (series)", tmdbId: "209867", mediaType: "series", season: "2", episode: "1" },
      { label: "One Piece S21E194", tmdbId: "37854", mediaType: "tv", season: "21", episode: "194" },
      { label: "Spirited Away (Movie)", tmdbId: "129", mediaType: "movie", season: "", episode: "" },
      { label: "Breaking Bad (Non-Anime)", tmdbId: "1396", mediaType: "tv", season: "1", episode: "1" },
    ];

    function el(tag, text, cls) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (cls) node.className = cls;
      return node;
    }

    document.getElementById("repo-name").textContent = DATA.name;

    const stats = document.getElementById("stats");
    for (const [label, value] of [
      ["Manifest ID", DATA.id],
      ["Version", DATA.version],
      ["Active Providers", String(DATA.scrapers.length)],
      ["Total Bundle Size", (DATA.totalBytes / 1024).toFixed(2) + " KB"],
    ]) {
      const card = el("div", undefined, "stat");
      card.append(el("div", label, "stat-label"), el("div", value, "stat-value"));
      stats.append(card);
    }

    const tbody = document.getElementById("providers-body");
    const select = document.getElementById("provider-select");
    for (const s of DATA.scrapers) {
      const tr = document.createElement("tr");
      const nameTd = el("td", s.name + " ");
      nameTd.append(el("code", "(" + s.id + ")"));
      const fileTd = el("td");
      fileTd.append(el("code", s.filename));
      const fmtTd = el("td", (s.formats || []).join(", "));
      const langTd = el("td", (s.contentLanguage || []).join(", "));
      const sizeTd = el("td", (s.sizeBytes / 1024).toFixed(2) + " KB");
      const actTd = document.createElement("td");
      const link = el("a", "View bundle", "btn");
      link.href = "/" + s.filename;
      link.target = "_blank";
      link.rel = "noreferrer";
      actTd.append(link);
      tr.append(nameTd, fileTd, fmtTd, langTd, sizeTd, actTd);
      tbody.append(tr);

      const opt = el("option", s.name + " (" + s.id + ")");
      opt.value = s.id;
      select.append(opt);
    }

    const presetsEl = document.getElementById("presets");
    for (const p of PRESETS) {
      const btn = el("button", p.label);
      btn.type = "button";
      btn.addEventListener("click", () => {
        document.getElementById("tmdb-input").value = p.tmdbId;
        document.getElementById("type-select").value = p.mediaType;
        document.getElementById("season-input").value = p.season;
        document.getElementById("episode-input").value = p.episode;
      });
      presetsEl.append(btn);
    }

    const form = document.getElementById("test-form");
    const runBtn = document.getElementById("run-btn");
    const statusLine = document.getElementById("status-line");
    const resultsEl = document.getElementById("results");
    const logsEl = document.getElementById("logs");

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      runBtn.disabled = true;
      statusLine.className = "status-line";
      statusLine.textContent = "Executing inside isolated 16 MiB QuickJS runtime...";
      resultsEl.replaceChildren();
      logsEl.hidden = true;
      logsEl.textContent = "";

      const seasonRaw = document.getElementById("season-input").value.trim();
      const episodeRaw = document.getElementById("episode-input").value.trim();
      const payload = {
        providerId: select.value,
        tmdbId: document.getElementById("tmdb-input").value.trim(),
        mediaType: document.getElementById("type-select").value,
        season: seasonRaw === "" ? undefined : Number(seasonRaw),
        episode: episodeRaw === "" ? undefined : Number(episodeRaw),
      };

      try {
        const res = await fetch("/api/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || "Request failed");
        }
        statusLine.textContent =
          data.providerId +
          " returned " +
          data.streams.length +
          " stream(s) in " +
          data.elapsedMs +
          "ms (" +
          data.fetchCalls +
          " fetch call(s))";

        for (const stream of data.streams) {
          const card = el("div", undefined, "stream-card");
          const head = el("div", undefined, "stream-head");
          head.append(
            el("span", stream.title || stream.name || "Stream"),
            el("code", stream.quality || "")
          );
          card.append(head);
          if (stream.description) {
            card.append(el("div", stream.description, "subtitle"));
          }
          card.append(el("div", stream.url || "", "stream-url"));
          if (Array.isArray(stream.subtitles) && stream.subtitles.length > 0) {
            card.append(
              el(
                "div",
                "Subtitles: " + stream.subtitles.map((sub) => sub.lang).join(", "),
                "subtitle"
              )
            );
          }
          resultsEl.append(card);
        }

        if (Array.isArray(data.logs) && data.logs.length > 0) {
          logsEl.hidden = false;
          logsEl.textContent = data.logs.join("\\n");
        }
      } catch (err) {
        statusLine.className = "status-line err";
        statusLine.textContent = "Error: " + (err instanceof Error ? err.message : String(err));
      } finally {
        runBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

const server = createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const urlPath = (req.url ?? "/").split("?")[0];

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return;
  }

  if (method === "GET" && urlPath === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  let snapshot;
  try {
    snapshot = loadManifestWithSizes();
  } catch (err) {
    sendJson(res, 500, {
      error: `Failed to read manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  if (method === "GET" && (urlPath === "/" || urlPath === "/index.html")) {
    const html = buildIndexHtml(snapshot.manifest, snapshot.scrapers);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(html);
    return;
  }

  if (method === "GET" && urlPath === "/manifest.json") {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(snapshot.raw);
    return;
  }

  if (method === "GET" && urlPath === "/api/manifest") {
    sendJson(res, 200, { ...snapshot.manifest, scrapers: snapshot.scrapers });
    return;
  }

  if (method === "GET" && urlPath.startsWith("/providers/")) {
    const matched = snapshot.scrapers.find((entry) => `/${entry.filename}` === urlPath);
    if (!matched) {
      sendJson(res, 404, { error: "Provider bundle not found" });
      return;
    }
    const bundlePath = join(ROOT, matched.filename);
    if (!existsSync(bundlePath)) {
      sendJson(res, 404, { error: "Bundle file missing on disk" });
      return;
    }
    res.writeHead(200, {
      "content-type": "application/javascript; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(readFileSync(bundlePath, "utf8"));
    return;
  }

  if (method === "POST" && urlPath === "/api/test") {
    try {
      const body = await readJsonBody(req);
      const providerId = typeof body.providerId === "string" ? body.providerId : "";
      const matched = snapshot.scrapers.find((entry) => entry.id === providerId);
      if (!matched) {
        sendJson(res, 400, { error: "Unknown providerId" });
        return;
      }
      const tmdbId = typeof body.tmdbId === "string" ? body.tmdbId.trim().slice(0, 20) : "";
      const mediaType = typeof body.mediaType === "string" ? body.mediaType.trim() : "";
      const season =
        typeof body.season === "number" && Number.isFinite(body.season) ? body.season : undefined;
      const episode =
        typeof body.episode === "number" && Number.isFinite(body.episode)
          ? body.episode
          : undefined;

      const start = Date.now();
      const output = await runBundleFileInQuickJs(join(ROOT, matched.filename), [
        tmdbId,
        mediaType,
        season,
        episode,
      ]);
      sendJson(res, 200, {
        providerId: matched.id,
        streams: Array.isArray(output.result) ? output.result : [],
        fetchCalls: output.fetchCalls,
        elapsedMs: Date.now() - start,
        logs: output.logs,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`[dev-server] Serving Nuvio Anime Plugins preview on http://localhost:${PORT}`);
});
