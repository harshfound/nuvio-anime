/**
 * Text-only QuickJS-safe HTTP wrapper, URL helpers, CDN header discipline,
 * and fail-fast Cloudflare / WAF detection.
 *
 * Avoids `globalThis.URL`, `method: "HEAD"`, duplicate `Set-Cookie` parsing,
 * binary response APIs, and timer-based timeouts.
 */

import { hasBudget } from "./budget";
import { err, ok, type Budget, type QuickJsHeaders, type Result } from "./types";

export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;

export interface HttpResponseText {
  readonly status: number;
  readonly url: string;
  readonly text: string;
  readonly headers: QuickJsHeaders | Record<string, string | undefined> | undefined;
}

export interface HttpRequestOptions {
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly budget?: Budget;
  readonly minRemainingMs?: number;
  readonly maxBytes?: number;
}

export interface ParsedUrlParts {
  readonly protocol: string;
  readonly host: string;
  readonly origin: string;
  readonly path: string;
}

export function isHttpUrl(raw: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(raw.trim());
}

export function parseUrlParts(raw: string): ParsedUrlParts | null {
  const trimmed = raw.trim();
  const match = /^(https?):\/\/([^/?#\s]+)([^#]*)?(?:#.*)?$/i.exec(trimmed);
  if (!match || !match[1] || !match[2]) return null;
  const protocol = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  const path = match[3] && match[3].length > 0 ? match[3] : "/";
  return {
    protocol,
    host,
    origin: `${protocol}://${host}`,
    path,
  };
}

export function getOrigin(raw: string): string | null {
  return parseUrlParts(raw)?.origin ?? null;
}

export function getQueryParam(rawUrl: string, key: string): string | null {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx < 0) return null;
  const hashIdx = rawUrl.indexOf("#", qIdx);
  const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  if (!query) return null;
  const target = key.toLowerCase();
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const rawKey = part.slice(0, eq);
    if (decodeURIComponentSafe(rawKey).toLowerCase() === target) {
      return decodeURIComponentSafe(part.slice(eq + 1).replace(/\+/g, " "));
    }
  }
  return null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (cause) {
    if (cause instanceof URIError) return value;
    throw cause;
  }
}

export function resolveUrl(base: string, target: string): string {
  const cleanTarget = target.trim().replace(/^https?:\/\/\/+/i, (m) =>
    m.toLowerCase().startsWith("https") ? "https://" : "http://"
  );
  if (!cleanTarget) return "";
  if (/^https?:\/\//i.test(cleanTarget)) return cleanTarget;

  const baseParts = parseUrlParts(base);
  if (!baseParts) return cleanTarget;

  if (cleanTarget.startsWith("//")) {
    return `${baseParts.protocol}:${cleanTarget}`;
  }
  if (cleanTarget.startsWith("/")) {
    return `${baseParts.origin}${cleanTarget}`;
  }

  const pathOnly = baseParts.path.split("?")[0] ?? "/";
  const lastSlash = pathOnly.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? pathOnly.slice(0, lastSlash + 1) : "/";
  const combined = `${baseDir}${cleanTarget}`;
  const segments = combined.split("/");
  const normalized: string[] = [];

  for (const seg of segments) {
    if (seg === "" && normalized.length === 0) {
      normalized.push("");
      continue;
    }
    if (seg === "." || seg === "") continue;
    if (seg === "..") {
      if (normalized.length > 1) normalized.pop();
      continue;
    }
    normalized.push(seg);
  }

  const joined = normalized.join("/");
  return `${baseParts.origin}${joined.startsWith("/") ? joined : `/${joined}`}`;
}

export function getHeaderValue(
  headers: QuickJsHeaders | Record<string, string | undefined> | undefined,
  name: string
): string {
  if (!headers) return "";
  const lower = name.toLowerCase();

  if (typeof (headers as QuickJsHeaders).get === "function") {
    const val = (headers as QuickJsHeaders).get(name) ?? (headers as QuickJsHeaders).get(lower);
    return typeof val === "string" ? val : "";
  }

  const record = headers as Record<string, string | undefined>;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === lower) {
      const val = record[key];
      return typeof val === "string" ? val : "";
    }
  }
  return "";
}

export function isCloudflareChallenge(
  status: number,
  headers: QuickJsHeaders | Record<string, string | undefined> | undefined,
  body: string
): boolean {
  const mitigated = getHeaderValue(headers, "cf-mitigated").toLowerCase();
  if (mitigated.includes("challenge")) return true;

  if (status !== 403 && status !== 503 && status !== 429) {
    return false;
  }

  const sample = body.slice(0, 4096).toLowerCase();
  if (sample.includes("just a moment") || sample.includes("challenge-platform")) {
    return true;
  }
  if (sample.includes("cf-chl-") || sample.includes("turnstile")) {
    return true;
  }

  const hasCfRay = getHeaderValue(headers, "cf-ray").length > 0;
  if (hasCfRay && (sample.includes("<html") || sample.includes("<!doctype html"))) {
    return true;
  }

  return false;
}

export function buildBrowserHeaders(
  origin?: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const base: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/plain, */*",
  };
  if (origin && isHttpUrl(origin)) {
    base["Origin"] = origin;
    base["Referer"] = `${origin.replace(/\/+$/, "")}/`;
  }
  for (const key of Object.keys(extra)) {
    const val = extra[key];
    if (val !== undefined) base[key] = val;
  }
  return base;
}

/**
 * Enforces strict per-CDN header scoping.
 * Krussdomi rejects requests carrying a `Referer` header with HTTP 403 and expects `Origin` only.
 */
export function buildCdnHeaders(
  streamUrl: string,
  options: { referer?: string; origin?: string; extra?: Record<string, string> } = {}
): Record<string, string> {
  const host = parseUrlParts(streamUrl)?.host ?? "";
  if (host.includes("krussdomi.com") || host.includes("birdstream")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: options.origin ?? "https://krussdomi.com",
    };
  }
  if (host.includes("dramahot")) {
    return { "User-Agent": BROWSER_USER_AGENT };
  }
  if (host.includes("mysubsplay.com") || host.includes("megaplay")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: "https://megaplay.buzz/",
      Origin: "https://megaplay.buzz",
    };
  }

  const out: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
  };
  if (options.referer) out["Referer"] = options.referer;
  if (options.origin) out["Origin"] = options.origin;
  if (options.extra) {
    for (const key of Object.keys(options.extra)) {
      const val = options.extra[key];
      if (val !== undefined) out[key] = val;
    }
  }
  return out;
}

export async function fetchText(
  url: string,
  options: HttpRequestOptions = {}
): Promise<Result<HttpResponseText>> {
  if (!isHttpUrl(url)) {
    return err("NETWORK_ERROR", `Invalid HTTP URL: ${url}`, { url });
  }

  if (options.budget && !hasBudget(options.budget, options.minRemainingMs ?? 300)) {
    return err("BUDGET_EXCEEDED", `Soft deadline exhausted before fetching ${url}`, { url });
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string } = {
    method: options.method ?? "GET",
    headers: options.headers ?? { "User-Agent": BROWSER_USER_AGENT },
  };
  if (options.body !== undefined) {
    init.body = String(options.body);
  }

  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(url, init);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return err("NETWORK_ERROR", `Fetch failed for ${url}: ${message}`, { url });
  }

  const declaredLen = Number.parseInt(getHeaderValue(res.headers, "content-length"), 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return err("SIZE_LIMIT", `Response exceeded ${maxBytes}B limit (${declaredLen}B)`, {
      status: res.status,
      url,
    });
  }

  let text = "";
  try {
    text = await res.text();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return err("NETWORK_ERROR", `Failed reading text body for ${url}: ${message}`, {
      status: res.status,
      url,
    });
  }

  if (isCloudflareChallenge(res.status, res.headers, text)) {
    return err("CF_BLOCKED", `Cloudflare/WAF challenge detected (HTTP ${res.status})`, {
      status: res.status,
      url,
    });
  }

  if (!res.ok) {
    return err("HTTP_ERROR", `HTTP ${res.status} for ${url}`, { status: res.status, url });
  }

  if (text.length > maxBytes) {
    return err("SIZE_LIMIT", `Text body exceeded ${maxBytes} chars (${text.length})`, {
      status: res.status,
      url,
    });
  }

  return ok({
    status: res.status,
    url: typeof res.url === "string" && res.url.length > 0 ? res.url : url,
    text,
    headers: res.headers,
  });
}

export async function fetchJson<T>(
  url: string,
  options: HttpRequestOptions = {}
): Promise<Result<T>> {
  const res = await fetchText(url, options);
  if (!res.ok) return res;

  try {
    const parsed: unknown = JSON.parse(res.value.text);
    return ok(parsed as T);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return err("PARSE_ERROR", `Invalid JSON from ${url}: ${message}`, {
      status: res.value.status,
      url,
    });
  }
}

export async function probeMp4SizeBytes(
  url: string,
  headers: Record<string, string>,
  budget?: Budget
): Promise<number | null> {
  if (!isHttpUrl(url)) return null;
  if (budget && !hasBudget(budget, 800)) return null;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { ...headers, Range: "bytes=0-0" },
    });
    const contentRange = getHeaderValue(res.headers, "content-range");
    const match = /\/(\d+)\s*$/.exec(contentRange);
    if (match?.[1]) {
      const total = Number.parseInt(match[1], 10);
      if (Number.isFinite(total) && total > 100_000) return total;
    }
    if (res.status === 200) {
      const cl = Number.parseInt(getHeaderValue(res.headers, "content-length"), 10);
      if (Number.isFinite(cl) && cl > 100_000) return cl;
    }
  } catch (cause) {
    debugLog("http", "MP4 size probe failed", cause instanceof Error ? cause.message : String(cause));
  }
  return null;
}

export function debugLog(scope: string, message: string, detail?: string): void {
  if (typeof console.debug === "function") {
    console.debug(detail ? `[${scope}] ${message} :: ${detail}` : `[${scope}] ${message}`);
  }
}
