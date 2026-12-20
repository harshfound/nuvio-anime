/**
 * Real QuickJS WASM sandbox runner simulating modern Nuvio's runtime.
 *
 * Enforces:
 * - Zero Node/browser/timer globals (`Buffer`, `process`, `setTimeout`, `setInterval`, `WebAssembly`, `window`, `document`).
 * - Text-only `FetchBridge`: coerces `body` via `String()`, exposes ONLY
 *   `ok`, `status`, `url`, `headers`, `text()`, `json()` (no `arrayBuffer()` / `blob()`).
 * - Strict dangling-job check: asserts zero unresolved/pending async jobs remain after `getStreams` settles.
 */

import { readFileSync } from "node:fs";
import { getQuickJS } from "quickjs-emscripten";

let cachedQuickJs = null;

async function loadQuickJs() {
  if (!cachedQuickJs) {
    cachedQuickJs = await getQuickJS();
  }
  return cachedQuickJs;
}

function defaultHostFetch(url, init) {
  return fetch(url, {
    method: init?.method ?? "GET",
    headers: init?.headers,
    ...(init?.body !== undefined ? { body: String(init.body) } : {}),
    signal: AbortSignal.timeout(12_000),
  });
}

function drainPendingJobs(runtime) {
  let total = 0;
  while (runtime.hasPendingJob()) {
    const res = runtime.executePendingJobs();
    if (res.error) {
      const errObj = res.error;
      const dumped = errObj.consume ? undefined : String(errObj);
      if (typeof errObj.dispose === "function") errObj.dispose();
      throw new Error(`QuickJS unhandled job rejection: ${dumped ?? "unknown error"}`);
    }
    total += Number(res.value ?? 0);
    if (total > 10_000) {
      throw new Error("QuickJS pending job loop exceeded 10,000 steps");
    }
  }
  return total;
}

/**
 * Evaluates a compiled CJS bundle inside a fresh isolated QuickJS context
 * and invokes `getStreams(tmdbId, mediaType, season, episode, userConfig)`.
 */
export async function runBundleInQuickJs(
  bundleCode,
  args = [],
  options = {}
) {
  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024); // Match Smart TV 16 MiB WASM cap
  const vm = runtime.newContext();

  const hostFetch = options.fetchImpl ?? defaultHostFetch;
  const activePromises = new Set();
  const pendingDeferreds = new Set();
  const logs = [];
  let fetchCalls = 0;
  let disposed = false;

  try {
    // Verify forbidden globals are absent by default in QuickJS
    const probeHandle = vm.evalCode(`({
      Buffer: typeof Buffer,
      process: typeof process,
      setTimeout: typeof setTimeout,
      setInterval: typeof setInterval,
      WebAssembly: typeof WebAssembly,
      window: typeof window,
      document: typeof document
    })`);
    if (probeHandle.error) {
      probeHandle.error.dispose();
      throw new Error("Failed to probe QuickJS globals");
    }
    const globalsProbe = vm.dump(probeHandle.value);
    probeHandle.value.dispose();
    for (const [name, type] of Object.entries(globalsProbe)) {
      if (type !== "undefined") {
        throw new Error(`Sandbox leak: global "${name}" has type "${type}"`);
      }
    }

    // Minimal console shim (no Node stdout leak)
    const consoleObj = vm.newObject();
    for (const level of ["debug", "warn", "error", "log"]) {
      const fn = vm.newFunction(level, (...fnArgs) => {
        logs.push(`[${level}] ${fnArgs.map((a) => String(vm.dump(a))).join(" ")}`);
      });
      vm.setProp(consoleObj, level, fn);
      fn.dispose();
    }
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();

    // Text-only FetchBridge matching modern Nuvio
    const bridgeFetchFn = vm.newFunction("__nuvioFetch", (urlHandle, initHandle) => {
      fetchCalls += 1;
      const url = vm.getString(urlHandle);
      const rawInit = initHandle ? vm.dump(initHandle) : undefined;
      const init = rawInit && typeof rawInit === "object"
        ? {
            method: rawInit.method === "POST" ? "POST" : "GET",
            headers: rawInit.headers && typeof rawInit.headers === "object"
              ? Object.fromEntries(
                  Object.entries(rawInit.headers).map(([k, v]) => [String(k), String(v)])
                )
              : undefined,
            body: rawInit.body !== undefined ? String(rawInit.body) : undefined,
          }
        : undefined;

      const deferred = vm.newPromise();
      pendingDeferreds.add(deferred);
      const job = Promise.resolve()
        .then(async () => {
          if (disposed) return null;
          const res = await hostFetch(url, init);
          const clHeader = res.headers?.get ? res.headers.get("content-length") : undefined;
          const isRangeProbe = Boolean(init?.headers?.Range === "bytes=0-0" || init?.headers?.range === "bytes=0-0");
          const bodyText =
            isRangeProbe && res.status === 200 && Number(clHeader) > 2_000_000
              ? ""
              : await res.text();
          const headersRecord = {};
          if (res.headers && typeof res.headers.forEach === "function") {
            res.headers.forEach((value, key) => {
              headersRecord[String(key).toLowerCase()] = String(value);
            });
          } else if (res.headers && typeof res.headers === "object") {
            for (const [k, v] of Object.entries(res.headers)) {
              if (v !== undefined) headersRecord[String(k).toLowerCase()] = String(v);
            }
          }
          return {
            ok: Boolean(res.ok),
            status: Number(res.status),
            url: typeof res.url === "string" ? res.url : url,
            headers: headersRecord,
            bodyText: String(bodyText),
          };
        })
        .then(
          (payload) => {
            if (disposed || !vm.alive || !pendingDeferreds.has(deferred)) return;
            pendingDeferreds.delete(deferred);
            const obj = vm.newObject();
            const okHandle = payload.ok ? vm.true : vm.false;
            const statusHandle = vm.newNumber(payload.status);
            const urlOutHandle = vm.newString(payload.url);
            const bodyHandle = vm.newString(payload.bodyText);
            const hdrObj = vm.newObject();
            for (const [k, v] of Object.entries(payload.headers)) {
              const vh = vm.newString(v);
              vm.setProp(hdrObj, k, vh);
              vh.dispose();
            }
            vm.setProp(obj, "ok", okHandle);
            vm.setProp(obj, "status", statusHandle);
            vm.setProp(obj, "url", urlOutHandle);
            vm.setProp(obj, "headers", hdrObj);
            vm.setProp(obj, "bodyText", bodyHandle);
            statusHandle.dispose();
            urlOutHandle.dispose();
            hdrObj.dispose();
            bodyHandle.dispose();
            deferred.resolve(obj);
            obj.dispose();
            drainPendingJobs(runtime);
          },
          (err) => {
            if (disposed || !vm.alive || !pendingDeferreds.has(deferred)) return;
            pendingDeferreds.delete(deferred);
            const errHandle = vm.newString(err instanceof Error ? err.message : String(err));
            deferred.reject(errHandle);
            errHandle.dispose();
            drainPendingJobs(runtime);
          }
        )
        .finally(() => {
          activePromises.delete(job);
        });

      activePromises.add(job);
      deferred.settled.then(() => {
        if (!disposed && vm.alive) drainPendingJobs(runtime);
      });
      return deferred.handle;
    });
    vm.setProp(vm.global, "__nuvioFetch", bridgeFetchFn);
    bridgeFetchFn.dispose();

    // Install strict text-only `fetch` wrapper (no arrayBuffer/blob/body stream)
    const fetchShim = `
      globalThis.fetch = function fetch(url, init) {
        const coercedInit = init ? {
          method: init.method || "GET",
          headers: init.headers || undefined,
          body: init.body !== undefined ? String(init.body) : undefined,
        } : undefined;
        return globalThis.__nuvioFetch(String(url), coercedInit).then(function (data) {
          const hdrs = data.headers || {};
          return {
            ok: Boolean(data.ok),
            status: data.status,
            url: data.url,
            headers: {
              get: function (name) {
                const key = String(name || "").toLowerCase();
                return Object.prototype.hasOwnProperty.call(hdrs, key) ? hdrs[key] : null;
              }
            },
            text: function () { return Promise.resolve(data.bodyText); },
            json: function () { return Promise.resolve(JSON.parse(data.bodyText)); },
          };
        });
      };
      var module = { exports: {} };
      var exports = module.exports;
    `;
    const shimRes = vm.evalCode(fetchShim, "nuvio-fetch-shim.js");
    if (shimRes.error) {
      const dumped = vm.dump(shimRes.error);
      shimRes.error.dispose();
      throw new Error(`Fetch shim failed: ${JSON.stringify(dumped)}`);
    }
    shimRes.value.dispose();

    // Evaluate provider bundle (verifies zero top-level network calls!)
    const evalRes = vm.evalCode(bundleCode, "provider.js");
    if (evalRes.error) {
      const dumped = vm.dump(evalRes.error);
      evalRes.error.dispose();
      throw new Error(`Bundle evaluation failed: ${JSON.stringify(dumped)}`);
    }
    evalRes.value.dispose();

    if (fetchCalls > 0) {
      throw new Error(`Top-level side effect detected: ${fetchCalls} fetch call(s) during module evaluation`);
    }

    // Invoke `module.exports.getStreams(...args)`
    const argsJson = JSON.stringify(args);
    const invokeCode = `
      (function () {
        if (typeof module.exports.getStreams !== "function") {
          throw new Error("module.exports.getStreams is not a function");
        }
        const args = ${argsJson};
        return Promise.resolve(module.exports.getStreams.apply(null, args)).then(function (out) {
          return JSON.stringify(out);
        });
      })()
    `;
    const invokeRes = vm.evalCode(invokeCode, "invoke.js");
    if (invokeRes.error) {
      const dumped = vm.dump(invokeRes.error);
      invokeRes.error.dispose();
      throw new Error(`getStreams invocation failed: ${JSON.stringify(dumped)}`);
    }

    let settled = false;
    let resolvedValue = null;
    let rejectedReason = null;
    const promiseNative = vm.resolvePromise(invokeRes.value);
    invokeRes.value.dispose();

    promiseNative.then(
      (handle) => {
        if (handle.error) {
          rejectedReason = vm.dump(handle.error);
          handle.error.dispose();
        } else {
          resolvedValue = vm.dump(handle.value);
          handle.value.dispose();
        }
        settled = true;
      },
      (err) => {
        rejectedReason = err;
        settled = true;
      }
    );

    // Pump microtasks & host bridge promises until settled
    let pumpCount = 0;
    while (!settled) {
      drainPendingJobs(runtime);
      if (activePromises.size > 0) {
        await Promise.race(activePromises);
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
      pumpCount += 1;
      if (pumpCount > 500 && !settled) {
        throw new Error("QuickJS getStreams timed out waiting for settlement");
      }
    }

    drainPendingJobs(runtime);

    // Assert zero dangling host promises or pending QuickJS microtasks
    if (activePromises.size > 0) {
      throw new Error(`Dangling async bridge promises remaining: ${activePromises.size}`);
    }
    if (runtime.hasPendingJob()) {
      throw new Error("Dangling pending QuickJS jobs remaining after getStreams settled");
    }

    if (rejectedReason !== null) {
      throw new Error(`getStreams rejected: ${JSON.stringify(rejectedReason)}`);
    }

    return {
      result: typeof resolvedValue === "string" ? JSON.parse(resolvedValue) : resolvedValue,
      fetchCalls,
      logs,
      globalsProbe,
    };
  } finally {
    disposed = true;
    for (const deferred of pendingDeferreds) {
      if (deferred.alive) {
        deferred.dispose();
      }
    }
    pendingDeferreds.clear();
    if (runtime.hasPendingJob()) {
      runtime.executePendingJobs();
    }
    vm.dispose();
    runtime.dispose();
  }
}

export async function runBundleFileInQuickJs(filePath, args = [], options = {}) {
  const code = readFileSync(filePath, "utf8");
  return runBundleInQuickJs(code, args, options);
}

/**
 * Evaluates a bundle ONCE in a fresh 16 MiB QuickJS VM and runs multiple sequential
 * `getStreams(...args)` calls inside that same context to measure cold vs warm caching.
 */
export async function runBundleCallsInQuickJs(filePath, callsList, options = {}) {
  const code = readFileSync(filePath, "utf8");
  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  const vm = runtime.newContext();
  const hostFetch = options.fetchImpl ?? defaultHostFetch;
  const activePromises = new Set();
  const pendingDeferreds = new Set();
  let fetchCalls = 0;
  let disposed = false;

  try {
    const consoleObj = vm.newObject();
    for (const level of ["debug", "warn", "error", "log"]) {
      const fn = vm.newFunction(level, () => {});
      vm.setProp(consoleObj, level, fn);
      fn.dispose();
    }
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();

    const bridgeFetchFn = vm.newFunction("__nuvioFetch", (urlHandle, initHandle) => {
      fetchCalls += 1;
      const url = vm.getString(urlHandle);
      const rawInit = initHandle ? vm.dump(initHandle) : undefined;
      const init = rawInit && typeof rawInit === "object"
        ? {
            method: rawInit.method === "POST" ? "POST" : "GET",
            headers: rawInit.headers && typeof rawInit.headers === "object"
              ? Object.fromEntries(Object.entries(rawInit.headers).map(([k, v]) => [String(k), String(v)]))
              : undefined,
            body: rawInit.body !== undefined ? String(rawInit.body) : undefined,
          }
        : undefined;
      const deferred = vm.newPromise();
      pendingDeferreds.add(deferred);
      const job = Promise.resolve()
        .then(async () => {
          if (disposed) return null;
          const res = await hostFetch(url, init);
          const clHeader = res.headers?.get ? res.headers.get("content-length") : undefined;
          const isRangeProbe = Boolean(init?.headers?.Range === "bytes=0-0" || init?.headers?.range === "bytes=0-0");
          const bodyText = isRangeProbe && res.status === 200 && Number(clHeader) > 2_000_000 ? "" : await res.text();
          const headersRecord = {};
          if (res.headers && typeof res.headers.forEach === "function") {
            res.headers.forEach((value, key) => { headersRecord[String(key).toLowerCase()] = String(value); });
          }
          return {
            ok: Boolean(res.ok),
            status: Number(res.status),
            url: typeof res.url === "string" ? res.url : url,
            headers: headersRecord,
            bodyText: String(bodyText),
          };
        })
        .then(
          (payload) => {
            if (disposed || !vm.alive || !pendingDeferreds.has(deferred)) return;
            pendingDeferreds.delete(deferred);
            const obj = vm.newObject();
            const hdrObj = vm.newObject();
            for (const [k, v] of Object.entries(payload.headers)) {
              const vh = vm.newString(v); vm.setProp(hdrObj, k, vh); vh.dispose();
            }
            const statusH = vm.newNumber(payload.status);
            const urlH = vm.newString(payload.url);
            const bodyH = vm.newString(payload.bodyText);
            vm.setProp(obj, "ok", payload.ok ? vm.true : vm.false);
            vm.setProp(obj, "status", statusH);
            vm.setProp(obj, "url", urlH);
            vm.setProp(obj, "headers", hdrObj);
            vm.setProp(obj, "bodyText", bodyH);
            statusH.dispose(); urlH.dispose(); hdrObj.dispose(); bodyH.dispose();
            deferred.resolve(obj); obj.dispose();
            drainPendingJobs(runtime);
          },
          (err) => {
            if (disposed || !vm.alive || !pendingDeferreds.has(deferred)) return;
            pendingDeferreds.delete(deferred);
            const errH = vm.newString(err instanceof Error ? err.message : String(err));
            deferred.reject(errH); errH.dispose();
            drainPendingJobs(runtime);
          }
        )
        .finally(() => activePromises.delete(job));
      activePromises.add(job);
      deferred.settled.then(() => { if (!disposed && vm.alive) drainPendingJobs(runtime); });
      return deferred.handle;
    });
    vm.setProp(vm.global, "__nuvioFetch", bridgeFetchFn);
    bridgeFetchFn.dispose();

    const shimRes = vm.evalCode(`
      globalThis.fetch = function (url, init) {
        const c = init ? { method: init.method || "GET", headers: init.headers || undefined, body: init.body !== undefined ? String(init.body) : undefined } : undefined;
        return globalThis.__nuvioFetch(String(url), c).then(function (d) {
          const h = d.headers || {};
          return {
            ok: Boolean(d.ok), status: d.status, url: d.url,
            headers: { get: function (n) { const k = String(n || "").toLowerCase(); return Object.prototype.hasOwnProperty.call(h, k) ? h[k] : null; } },
            text: function () { return Promise.resolve(d.bodyText); },
            json: function () { return Promise.resolve(JSON.parse(d.bodyText)); },
          };
        });
      };
      var module = { exports: {} }; var exports = module.exports;
    `);
    if (shimRes.error) { shimRes.error.dispose(); throw new Error("shim failed"); }
    shimRes.value.dispose();

    const evalRes = vm.evalCode(code, "provider.js");
    if (evalRes.error) { evalRes.error.dispose(); throw new Error("eval failed"); }
    evalRes.value.dispose();

    const outputs = [];
    for (const args of callsList) {
      const beforeFetches = fetchCalls;
      const t0 = Date.now();
      const inv = vm.evalCode(`Promise.resolve(module.exports.getStreams.apply(null, ${JSON.stringify(args)})).then(JSON.stringify)`);
      if (inv.error) { inv.error.dispose(); throw new Error("invoke failed"); }
      let settled = false; let val = null; let rej = null;
      const prom = vm.resolvePromise(inv.value); inv.value.dispose();
      prom.then(
        (h) => { if (h.error) { rej = vm.dump(h.error); h.error.dispose(); } else { val = vm.dump(h.value); h.value.dispose(); } settled = true; },
        (e) => { rej = e; settled = true; }
      );
      while (!settled) {
        drainPendingJobs(runtime);
        if (activePromises.size > 0) await Promise.race(activePromises);
        else await new Promise((r) => setImmediate(r));
      }
      drainPendingJobs(runtime);
      if (rej !== null) throw new Error(`call rejected: ${JSON.stringify(rej)}`);
      if (runtime.hasPendingJob()) throw new Error("Dangling pending QuickJS jobs");
      outputs.push({
        result: typeof val === "string" ? JSON.parse(val) : val,
        elapsedMs: Date.now() - t0,
        fetchCalls: fetchCalls - beforeFetches,
      });
    }
    return outputs;
  } finally {
    disposed = true;
    for (const d of pendingDeferreds) if (d.alive) d.dispose();
    pendingDeferreds.clear();
    if (runtime.hasPendingJob()) runtime.executePendingJobs();
    vm.dispose();
    runtime.dispose();
  }
}
