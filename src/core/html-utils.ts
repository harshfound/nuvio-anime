/**
 * Zero-dependency HTML entity decoder and targeted, non-backtracking extractors.
 * Keeps bundle size tiny and avoids bundling any DOM parser.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(input: string): string {
  if (!input || input.indexOf("&") < 0) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

export function stripHtmlTags(input: string): string {
  let out = "";
  let inTag = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "<") {
      inTag = true;
    } else if (ch === ">") {
      inTag = false;
    } else if (!inTag && ch !== undefined) {
      out += ch;
    }
  }
  return out;
}

/**
 * Extracts an attribute value from a single HTML opening tag using linear scanning.
 */
export function extractAttr(tag: string, attrName: string): string | null {
  const lowerTag = tag.toLowerCase();
  const target = attrName.toLowerCase();
  let pos = 0;

  while (pos < lowerTag.length) {
    const idx = lowerTag.indexOf(target, pos);
    if (idx < 0) return null;

    const prev = idx > 0 ? lowerTag[idx - 1] : " ";
    if (prev !== " " && prev !== "\t" && prev !== "\n" && prev !== "\r" && prev !== "<") {
      pos = idx + target.length;
      continue;
    }

    let cursor = idx + target.length;
    while (cursor < tag.length && (tag[cursor] === " " || tag[cursor] === "\t")) {
      cursor += 1;
    }
    if (tag[cursor] !== "=") {
      pos = cursor;
      continue;
    }
    cursor += 1;
    while (cursor < tag.length && (tag[cursor] === " " || tag[cursor] === "\t")) {
      cursor += 1;
    }

    const quote = tag[cursor];
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, cursor + 1);
      if (end < 0) return null;
      return decodeHtmlEntities(tag.slice(cursor + 1, end));
    }

    let end = cursor;
    while (end < tag.length) {
      const c = tag[end];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ">") break;
      end += 1;
    }
    return decodeHtmlEntities(tag.slice(cursor, end));
  }

  return null;
}

/**
 * Linearly extracts every opening tag matching `tagName` (e.g. "astro-island", "a").
 */
export function extractOpeningTags(html: string, tagName: string): string[] {
  const needle = `<${tagName.toLowerCase()}`;
  const lower = html.toLowerCase();
  const tags: string[] = [];
  let pos = 0;

  while (pos < lower.length) {
    const start = lower.indexOf(needle, pos);
    if (start < 0) break;
    const afterName = lower[start + needle.length];
    if (
      afterName !== " " &&
      afterName !== "\t" &&
      afterName !== "\n" &&
      afterName !== "\r" &&
      afterName !== ">" &&
      afterName !== "/"
    ) {
      pos = start + needle.length;
      continue;
    }

    let cursor = start + needle.length;
    let inQuote: string | null = null;
    while (cursor < html.length) {
      const ch = html[cursor];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        tags.push(html.slice(start, cursor + 1));
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    pos = cursor;
  }

  return tags;
}

/**
 * Extracts a balanced JSON/JS array literal starting at the first `[` after `key`.
 */
export function extractBalancedArray(source: string, key: string): string | null {
  const keyIdx = source.indexOf(key);
  if (keyIdx < 0) return null;
  const openIdx = source.indexOf("[", keyIdx + key.length);
  if (openIdx < 0) return null;

  let depth = 0;
  let inStr: string | null = null;
  let escaped = false;

  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx, i + 1);
    }
  }
  return null;
}

export interface HtmlElementMatch {
  readonly tag: string;
  readonly innerHtml: string;
}

/**
 * Linearly extracts balanced `<tagName ...>...</tagName>` elements.
 * Supports nested tags of the same name without backtracking regexes.
 */
export function extractElements(html: string, tagName: string): HtmlElementMatch[] {
  const lower = html.toLowerCase();
  const name = tagName.toLowerCase();
  const openNeedle = `<${name}`;
  const closeNeedle = `</${name}`;
  const out: HtmlElementMatch[] = [];
  let pos = 0;

  while (pos < lower.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) break;
    const afterOpen = lower[start + openNeedle.length];
    if (
      afterOpen !== " " &&
      afterOpen !== "\t" &&
      afterOpen !== "\n" &&
      afterOpen !== "\r" &&
      afterOpen !== ">" &&
      afterOpen !== "/"
    ) {
      pos = start + openNeedle.length;
      continue;
    }

    const openEnd = findTagClose(html, start + openNeedle.length);
    if (openEnd < 0) break;
    const tag = html.slice(start, openEnd + 1);
    if (tag.endsWith("/>")) {
      out.push({ tag, innerHtml: "" });
      pos = openEnd + 1;
      continue;
    }

    let depth = 1;
    let cursor = openEnd + 1;
    let contentEnd = -1;
    while (cursor < lower.length && depth > 0) {
      const nextOpen = lower.indexOf(openNeedle, cursor);
      const nextClose = lower.indexOf(closeNeedle, cursor);
      if (nextClose < 0) break;

      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = lower[nextOpen + openNeedle.length];
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ">" || ch === "/") {
          const nestedEnd = findTagClose(html, nextOpen + openNeedle.length);
          if (nestedEnd < 0) break;
          if (!html.slice(nextOpen, nestedEnd + 1).endsWith("/>")) {
            depth += 1;
          }
          cursor = nestedEnd + 1;
          continue;
        }
        cursor = nextOpen + openNeedle.length;
        continue;
      }

      const closeChar = lower[nextClose + closeNeedle.length];
      if (closeChar === ">" || closeChar === " " || closeChar === "\t" || closeChar === "\n" || closeChar === "\r") {
        depth -= 1;
        const closeTagEnd = lower.indexOf(">", nextClose + closeNeedle.length);
        if (closeTagEnd < 0) break;
        if (depth === 0) {
          contentEnd = nextClose;
          pos = closeTagEnd + 1;
          break;
        }
        cursor = closeTagEnd + 1;
        continue;
      }
      cursor = nextClose + closeNeedle.length;
    }

    if (contentEnd >= 0) {
      out.push({ tag, innerHtml: html.slice(openEnd + 1, contentEnd) });
    } else {
      pos = openEnd + 1;
    }
  }

  return out;
}

function findTagClose(html: string, start: number): number {
  let inQuote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

