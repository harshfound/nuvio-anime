/**
 * Zero-dependency HTML entity decoder and linear, non-backtracking extractors.
 */

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const isTagBnd = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r" || c === ">" || c === "/";

function findClose(s: string, start: number): number {
  let q: string | null = null;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === ">") return i;
  }
  return -1;
}

export function decodeHtmlEntities(inp: string): string {
  if (!inp || inp.indexOf("&") < 0) return inp;
  return inp.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    const l = e.toLowerCase();
    if (l[0] === "#") {
      const cp = l[1] === "x" ? Number.parseInt(l.slice(2), 16) : Number.parseInt(l.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[l] ?? m;
  });
}

export function stripHtmlTags(inp: string): string {
  let out = "";
  let inTag = false;
  for (let i = 0; i < inp.length; i += 1) {
    const c = inp[i];
    if (c === "<") inTag = true;
    else if (c === ">") inTag = false;
    else if (!inTag && c !== undefined) out += c;
  }
  return out;
}

export function extractAttr(tag: string, name: string): string | null {
  const lt = tag.toLowerCase();
  const tg = name.toLowerCase();
  for (let p = 0; p < lt.length;) {
    const i = lt.indexOf(tg, p);
    if (i < 0) return null;
    const pv = i > 0 ? lt[i - 1] : " ";
    if (pv !== " " && pv !== "\t" && pv !== "\n" && pv !== "\r" && pv !== "<") { p = i + tg.length; continue; }
    let c = i + tg.length;
    while (c < tag.length && (tag[c] === " " || tag[c] === "\t")) c += 1;
    if (tag[c] !== "=") { p = c; continue; }
    c += 1;
    while (c < tag.length && (tag[c] === " " || tag[c] === "\t")) c += 1;
    const q = tag[c];
    if (q === '"' || q === "'") {
      const e = tag.indexOf(q, c + 1);
      return e < 0 ? null : decodeHtmlEntities(tag.slice(c + 1, e));
    }
    let e = c;
    while (e < tag.length && !isTagBnd(tag[e])) e += 1;
    return decodeHtmlEntities(tag.slice(c, e));
  }
  return null;
}

export function extractOpeningTags(html: string, name: string): string[] {
  const nd = `<${name.toLowerCase()}`;
  const low = html.toLowerCase();
  const out: string[] = [];
  for (let p = 0; p < low.length;) {
    const s = low.indexOf(nd, p);
    if (s < 0) break;
    if (!isTagBnd(low[s + nd.length])) { p = s + nd.length; continue; }
    const e = findClose(html, s + nd.length);
    if (e < 0) break;
    out.push(html.slice(s, e + 1));
    p = e + 1;
  }
  return out;
}

export function extractBalancedArray(src: string, key: string): string | null {
  const ki = src.indexOf(key);
  const oi = ki >= 0 ? src.indexOf("[", ki + key.length) : -1;
  if (oi < 0) return null;
  let d = 0;
  let q: string | null = null;
  let esc = false;
  for (let i = oi; i < src.length; i += 1) {
    const c = src[i];
    if (q) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === "[") d += 1;
    else if (c === "]" && --d === 0) return src.slice(oi, i + 1);
  }
  return null;
}

export interface HtmlElementMatch {
  readonly tag: string;
  readonly innerHtml: string;
}

export function extractElements(html: string, name: string): HtmlElementMatch[] {
  const low = html.toLowerCase();
  const n = name.toLowerCase();
  const oNd = `<${n}`;
  const cNd = `</${n}`;
  const out: HtmlElementMatch[] = [];
  for (let p = 0; p < low.length;) {
    const s = low.indexOf(oNd, p);
    if (s < 0) break;
    if (!isTagBnd(low[s + oNd.length])) { p = s + oNd.length; continue; }
    const oe = findClose(html, s + oNd.length);
    if (oe < 0) break;
    const tag = html.slice(s, oe + 1);
    if (tag.endsWith("/>")) { out.push({ tag, innerHtml: "" }); p = oe + 1; continue; }
    let d = 1;
    let cur = oe + 1;
    let end = -1;
    while (cur < low.length && d > 0) {
      const no = low.indexOf(oNd, cur);
      const nc = low.indexOf(cNd, cur);
      if (nc < 0) break;
      if (no >= 0 && no < nc) {
        if (isTagBnd(low[no + oNd.length])) {
          const ne = findClose(html, no + oNd.length);
          if (ne < 0) break;
          if (!html.slice(no, ne + 1).endsWith("/>")) d += 1;
          cur = ne + 1;
          continue;
        }
        cur = no + oNd.length;
        continue;
      }
      if (isTagBnd(low[nc + cNd.length])) {
        const ce = low.indexOf(">", nc + cNd.length);
        if (ce < 0) break;
        if (--d === 0) { end = nc; p = ce + 1; break; }
        cur = ce + 1;
        continue;
      }
      cur = nc + cNd.length;
    }
    if (end >= 0) out.push({ tag, innerHtml: html.slice(oe + 1, end) });
    else p = oe + 1;
  }
  return out;
}
