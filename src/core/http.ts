/**
 * Text-only QuickJS-safe HTTP wrapper, URL helpers, CDN header scoping,
 * and fail-fast Cloudflare/WAF detection (no `URL`, `HEAD`, or timers).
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

export const isHttpUrl = (raw: string): boolean => /^https?:\/\/[^\s]+$/i.test(raw.trim());

export function parseUrlParts(raw: string): ParsedUrlParts | null {
  const m = /^(https?):\/\/([^/?#\s]+)([^#]*)?(?:#.*)?$/i.exec(raw.trim());
  if (!m || !m[1] || !m[2]) return null;
  const protocol = m[1].toLowerCase();
  const host = m[2].toLowerCase();
  return { protocol, host, origin: `${protocol}://${host}`, path: m[3] || "/" };
}

export const getOrigin = (raw: string): string | null => parseUrlParts(raw)?.origin ?? null;

function dec(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch (e) {
    if (e instanceof URIError) return v;
    throw e;
  }
}

export function getQueryParam(u: string, key: string): string | null {
  const qi = u.indexOf("?");
  if (qi < 0) return null;
  const hi = u.indexOf("#", qi);
  const q = hi >= 0 ? u.slice(qi + 1, hi) : u.slice(qi + 1);
  if (!q) return null;
  const tk = key.toLowerCase();
  for (const p of q.split("&")) {
    const eq = p.indexOf("=");
    if (eq >= 0 && dec(p.slice(0, eq)).toLowerCase() === tk) return dec(p.slice(eq + 1).replace(/\+/g, " "));
  }
  return null;
}

export function resolveUrl(base: string, target: string): string {
  const t = target.trim().replace(/^https?:\/\/\/+/i, (m) => m.toLowerCase().startsWith("https") ? "https://" : "http://");
  if (!t) return "";
  if (/^https?:\/\//i.test(t)) return t;
  const bp = parseUrlParts(base);
  if (!bp) return t;
  if (t.startsWith("//")) return `${bp.protocol}:${t}`;
  if (t.startsWith("/")) return `${bp.origin}${t}`;
  const po = bp.path.split("?")[0] ?? "/";
  const ls = po.lastIndexOf("/");
  const out: string[] = [];
  for (const s of `${ls >= 0 ? po.slice(0, ls + 1) : "/"}${t}`.split("/")) {
    if (s === "" && !out.length) out.push("");
    else if (s === "..") { if (out.length > 1) out.pop(); }
    else if (s && s !== ".") out.push(s);
  }
  const j = out.join("/");
  return `${bp.origin}${j.startsWith("/") ? j : `/${j}`}`;
}

export function getHeaderValue(
  h: QuickJsHeaders | Record<string, string | undefined> | undefined,
  name: string
): string {
  if (!h) return "";
  const lo = name.toLowerCase();
  if (typeof (h as QuickJsHeaders).get === "function") {
    const v = (h as QuickJsHeaders).get(name) ?? (h as QuickJsHeaders).get(lo);
    return typeof v === "string" ? v : "";
  }
  const r = h as Record<string, string | undefined>;
  for (const k of Object.keys(r)) {
    if (k.toLowerCase() === lo) {
      const v = r[k];
      return typeof v === "string" ? v : "";
    }
  }
  return "";
}

export function isCloudflareChallenge(
  status: number,
  h: QuickJsHeaders | Record<string, string | undefined> | undefined,
  body: string
): boolean {
  if (getHeaderValue(h, "cf-mitigated").toLowerCase().includes("challenge")) return true;
  if (status !== 403 && status !== 503 && status !== 429) return false;
  const s = body.slice(0, 4096).toLowerCase();
  if (s.includes("just a moment") || s.includes("challenge-platform") || s.includes("cf-chl-") || s.includes("turnstile")) return true;
  return getHeaderValue(h, "cf-ray").length > 0 && (s.includes("<html") || s.includes("<!doctype html"));
}

const copyHdr = (dst: Record<string, string>, src?: Record<string, string>): Record<string, string> => {
  if (src) for (const k of Object.keys(src)) { const v = src[k]; if (v !== undefined) dst[k] = v; }
  return dst;
};

export function buildBrowserHeaders(origin?: string, extra?: Record<string, string>): Record<string, string> {
  const b: Record<string, string> = { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json, text/plain, */*" };
  if (origin && isHttpUrl(origin)) { b["Origin"] = origin; b["Referer"] = `${origin.replace(/\/+$/, "")}/`; }
  return copyHdr(b, extra);
}

/** Per-CDN header scoping (Krussdomi rejects `Referer` with HTTP 403). */
export function buildCdnHeaders(
  streamUrl: string,
  o: { referer?: string; origin?: string; extra?: Record<string, string> } = {}
): Record<string, string> {
  const h = parseUrlParts(streamUrl)?.host ?? "";
  if (h.includes("krussdomi.com") || h.includes("birdstream")) return { "User-Agent": BROWSER_USER_AGENT, Origin: o.origin ?? "https://krussdomi.com" };
  if (h.includes("dramahot")) return { "User-Agent": BROWSER_USER_AGENT };
  if (h.includes("mysubsplay.com") || h.includes("megaplay")) {
    return { "User-Agent": BROWSER_USER_AGENT, Referer: "https://megaplay.buzz/", Origin: "https://megaplay.buzz" };
  }
  const out: Record<string, string> = { "User-Agent": BROWSER_USER_AGENT };
  if (o.referer) out["Referer"] = o.referer;
  if (o.origin) out["Origin"] = o.origin;
  return copyHdr(out, o.extra);
}

export async function fetchText(u: string, o: HttpRequestOptions = {}): Promise<Result<HttpResponseText>> {
  if (!isHttpUrl(u)) return err("NETWORK_ERROR", `Bad URL:${u}`, { url: u });
  if (o.budget && !hasBudget(o.budget, o.minRemainingMs ?? 300)) return err("BUDGET_EXCEEDED", `Budget:${u}`, { url: u });
  const max = o.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string } = {
    method: o.method ?? "GET",
    headers: o.headers ?? { "User-Agent": BROWSER_USER_AGENT },
    ...(o.body !== undefined ? { body: String(o.body) } : {}),
  };
  let r: Awaited<ReturnType<typeof fetch>>;
  try { r = await fetch(u, init); } catch (e) { return err("NETWORK_ERROR", `${e instanceof Error ? e.message : e}`, { url: u }); }
  const dl = Number.parseInt(getHeaderValue(r.headers, "content-length"), 10);
  if (Number.isFinite(dl) && dl > max) return err("SIZE_LIMIT", `Len ${dl}>${max}`, { status: r.status, url: u });
  let t = "";
  try { t = await r.text(); } catch (e) { return err("NETWORK_ERROR", `${e instanceof Error ? e.message : e}`, { status: r.status, url: u }); }
  if (isCloudflareChallenge(r.status, r.headers, t)) return err("CF_BLOCKED", `CF ${r.status}`, { status: r.status, url: u });
  if (!r.ok) return err("HTTP_ERROR", `HTTP ${r.status}`, { status: r.status, url: u });
  if (t.length > max) return err("SIZE_LIMIT", `Body ${t.length}>${max}`, { status: r.status, url: u });
  return ok({ status: r.status, url: typeof r.url === "string" && r.url ? r.url : u, text: t, headers: r.headers });
}

export async function fetchJson<T>(u: string, o: HttpRequestOptions = {}): Promise<Result<T>> {
  const r = await fetchText(u, o);
  if (!r.ok) return r;
  try { return ok(JSON.parse(r.value.text) as T); } catch (e) {
    return err("PARSE_ERROR", `${e instanceof Error ? e.message : e}`, { status: r.value.status, url: u });
  }
}

export async function probeMp4SizeBytes(u: string, h: Record<string, string>, b?: Budget): Promise<number | null> {
  if (!isHttpUrl(u) || (b && !hasBudget(b, 800))) return null;
  try {
    const r = await fetch(u, { method: "GET", headers: { ...h, Range: "bytes=0-0" } });
    const m = /\/(\d+)\s*$/.exec(getHeaderValue(r.headers, "content-range"))?.[1];
    const t = m ? Number.parseInt(m, 10) : r.status === 200 ? Number.parseInt(getHeaderValue(r.headers, "content-length"), 10) : 0;
    return Number.isFinite(t) && t > 100_000 ? t : null;
  } catch (e) {
    debugLog("http", "size probe", e instanceof Error ? e.message : String(e));
    return null;
  }
}

export function debugLog(scope: string, msg: string, detail?: string): void {
  if (typeof console.debug === "function") console.debug(detail ? `[${scope}] ${msg} :: ${detail}` : `[${scope}] ${msg}`);
}
