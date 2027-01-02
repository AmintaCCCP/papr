/**
 * Lightweight pure title normalization for display fallback on already-stored
 * SQLite articles. Mirrors `papr_core::sanitize::normalize_title`:
 * - Unwraps double-escaped CDATA wrappers (`<![CDATA[...]]>` / `&lt;![CDATA[...]]&gt;`).
 * - Strips known HTML tags & comments while preserving math/generics (`a < b`, `Vec<T>`).
 * - Decodes HTML entities (including double-encoded entities like `&amp;quot;`).
 * - Collapses newlines, tabs, NBSP/full-width spaces, and repeated whitespace.
 */

const BLOCK_TAGS = new Set([
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "img",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
};

const CDATA_LITERAL_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const CDATA_ESCAPED_RE = /&lt;!\[CDATA\[([\s\S]*?)\]\]&gt;/gi;
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]{1,15});/gi;

/** Unwrap literal `<![CDATA[...]]>` and entity-escaped `&lt;![CDATA[...]]&gt;` wrappers. */
export function unwrapEscapedCdata(raw: string): string {
  if (!raw.includes("CDATA[")) return raw;
  let current = raw;
  for (let i = 0; i < 5; i++) {
    const next = current
      .replace(CDATA_LITERAL_RE, "$1")
      .replace(CDATA_ESCAPED_RE, "$1");
    if (next === current) break;
    current = next;
  }
  return current;
}

function stripKnownHtmlTags(input: string): string {
  if (!input.includes("<")) return input;
  const len = input.length;
  let out = "";
  let i = 0;

  while (i < len) {
    if (input[i] !== "<") {
      out += input[i];
      i += 1;
      continue;
    }

    if (input.startsWith("<!--", i)) {
      const endIdx = input.indexOf("-->", i + 4);
      if (endIdx !== -1) {
        i = endIdx + 3;
        continue;
      }
    }

    let j = i + 1;
    const isClosing = j < len && input[j] === "/";
    if (isClosing) j += 1;

    const nameStart = j;
    while (j < len && /[A-Za-z0-9]/.test(input[j])) {
      j += 1;
    }
    const tagName = input.slice(nameStart, j);
    if (!tagName || !/^[A-Za-z]/.test(tagName)) {
      out += "<";
      i += 1;
      continue;
    }

    if (j >= len || !/[>/ \t\r\n]/.test(input[j])) {
      out += "<";
      i += 1;
      continue;
    }

    let k = j;
    let quote: string | null = null;
    let foundClose = false;
    while (k < len) {
      const ch = input[k];
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        foundClose = true;
        break;
      }
      k += 1;
    }
    if (!foundClose) {
      out += "<";
      i += 1;
      continue;
    }

    const lower = tagName.toLowerCase();
    const isBlock = BLOCK_TAGS.has(lower);
    const isInline = !isBlock && INLINE_TAGS.has(lower);
    if (!isBlock && !isInline) {
      out += "<";
      i += 1;
      continue;
    }

    // Protect single-letter uppercase generics preceded by an identifier, e.g. `Box<B>`.
    const attrsPart = input.slice(j, k).trim();
    const prevIsIdent = i > 0 && /[A-Za-z0-9_]/.test(input[i - 1]);
    if (
      !isClosing &&
      tagName.length === 1 &&
      tagName >= "A" &&
      tagName <= "Z" &&
      attrsPart.length === 0 &&
      prevIsIdent
    ) {
      out += "<";
      i += 1;
      continue;
    }

    if (isBlock) {
      out += " ";
    }
    i = k + 1;
  }

  return out;
}

function decodeEntitiesOnce(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(ENTITY_RE, (full, token: string) => {
    if (token.startsWith("#")) {
      const isHex = token[1] === "x" || token[1] === "X";
      const code = Number.parseInt(
        isHex ? token.slice(2) : token.slice(1),
        isHex ? 16 : 10,
      );
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const mapped = NAMED_ENTITIES[token.toLowerCase()];
    return mapped ?? full;
  });
}

function decodeTitleEntities(input: string): string {
  const first = decodeEntitiesOnce(input);
  if (first.includes("&")) {
    const second = decodeEntitiesOnce(first);
    if (second !== first) return second;
  }
  return first;
}

/** Normalize an article or feed title for clean single-line UI display. */
export function normalizeTitle(raw: string): string {
  if (!raw) return "";
  const unwrapped = unwrapEscapedCdata(raw);
  const stripped = stripKnownHtmlTags(unwrapped);
  const decoded = decodeTitleEntities(stripped);
  const unwrappedAfter = unwrapEscapedCdata(decoded);
  const cleaned =
    unwrappedAfter.includes("<") && unwrappedAfter.includes(">")
      ? stripKnownHtmlTags(unwrappedAfter)
      : unwrappedAfter;
  return cleaned.replace(/[\s\u00a0\u3000]+/g, " ").trim();
}
