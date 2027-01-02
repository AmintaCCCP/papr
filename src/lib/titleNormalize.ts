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

/**
 * Inline wrapper tags that often delimit separate title segments in CMS markup
 * (e.g. `<span>Part one</span><span>Part two</span>`). Stripping these inserts
 * a space when both surrounding characters are alphanumeric.
 */
const BOUNDARY_INLINE_TAGS = new Set(["a", "data", "span", "time"]);

/**
 * Intra-word inline formatting tags (e.g. `un<b>der</b>line`) stripped without
 * inserting whitespace.
 */
const INLINE_TAGS = new Set([
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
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
  "strike",
  "strong",
  "sub",
  "sup",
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
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const ENDS_WITH_ALNUM_RE = /[\p{L}\p{N}]$/u;
// Non-whitespace C0/C1/DEL controls plus Unicode bidi embedding/override/isolate
// characters (`U+202A`–`U+202E`, `U+2066`–`U+2069`).
const DISALLOWED_CONTROL_OR_BIDI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally stripping C0/C1 control characters from untrusted titles
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const MAX_TITLE_CACHE_SIZE = 2000;
const MAX_CACHED_TITLE_LEN = 512;
const titleCache = new Map<string, string>();

function isDisallowedControlOrBidiCode(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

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
  let pendingBoundarySpace = false;

  while (i < len) {
    if (input[i] !== "<") {
      const cp = input.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      if (pendingBoundarySpace) {
        if (ALNUM_CHAR_RE.test(ch)) {
          out += " ";
        }
        pendingBoundarySpace = false;
      }
      out += ch;
      i += ch.length;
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
      pendingBoundarySpace = false;
      out += "<";
      i += 1;
      continue;
    }

    if (j >= len || !/[>/ \t\r\n]/.test(input[j])) {
      pendingBoundarySpace = false;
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
      pendingBoundarySpace = false;
      out += "<";
      i += 1;
      continue;
    }

    const lower = tagName.toLowerCase();
    const isBlock = BLOCK_TAGS.has(lower);
    const isBoundaryInline = !isBlock && BOUNDARY_INLINE_TAGS.has(lower);
    const isInline = !isBlock && !isBoundaryInline && INLINE_TAGS.has(lower);
    if (!isBlock && !isBoundaryInline && !isInline) {
      pendingBoundarySpace = false;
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
      pendingBoundarySpace = false;
      out += "<";
      i += 1;
      continue;
    }

    if (isBlock) {
      out += " ";
      pendingBoundarySpace = false;
    } else if (isBoundaryInline && ENDS_WITH_ALNUM_RE.test(out)) {
      pendingBoundarySpace = true;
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
      if (
        Number.isFinite(code) &&
        code >= 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
      ) {
        if (isDisallowedControlOrBidiCode(code)) {
          return "";
        }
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

// Intentionally runs up to two passes to clean up double-encoded RSS/Atom feeds
// (e.g. `&amp;quot;` -> `"`), even though titles discussing HTML entity syntax
// literally will also be decoded.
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
  const cached = titleCache.get(raw);
  if (cached !== undefined) return cached;

  const unwrapped = unwrapEscapedCdata(raw);
  const stripped = stripKnownHtmlTags(unwrapped);
  const decoded = decodeTitleEntities(stripped);
  const unwrappedAfter = unwrapEscapedCdata(decoded);
  const cleaned =
    unwrappedAfter.includes("<") && unwrappedAfter.includes(">")
      ? stripKnownHtmlTags(unwrappedAfter)
      : unwrappedAfter;
  const result = cleaned
    .replace(DISALLOWED_CONTROL_OR_BIDI_RE, "")
    .replace(/[\s\u00a0\u3000]+/g, " ")
    .trim();

  if (raw.length <= MAX_CACHED_TITLE_LEN) {
    if (titleCache.size >= MAX_TITLE_CACHE_SIZE) {
      const oldest = titleCache.keys().next().value;
      if (oldest !== undefined) titleCache.delete(oldest);
    }
    titleCache.set(raw, result);
  }
  return result;
}
