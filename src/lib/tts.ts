// Web Speech API (zero-key, offline-capable) read-aloud helpers:
//   - DOM-preserving sentence extraction (skips scripts/images/decorative markup,
//     reads through user `mark[data-hl]` annotations without mutating them)
//   - Click-to-sentence hit-testing
//   - Non-destructive active sentence highlighting via CSS Custom Highlight API
//   - SpeechSynthesis voice discovery and lifecycle helpers

export const TTS_HIGHLIGHT_NAME = "papr-tts-sentence";

export type BilingualTtsFilter = "translated" | "source" | "all";

export interface ExtractSentencesOptions {
  /** How to filter interleaved `.papr-bilingual-tr` blocks when present.
   *  Defaults to `"translated"` so bilingual views speak only translated blocks. */
  bilingualFilter?: BilingualTtsFilter;
}

export interface DomSentence {
  index: number;
  text: string;
  startNode: Text;
  startOffset: number;
  endNode: Text;
  endOffset: number;
  toRange: () => Range;
}

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "SVG",
  "IMG",
  "PICTURE",
  "IFRAME",
  "VIDEO",
  "AUDIO",
  "CANVAS",
  "OBJECT",
  "EMBED",
  "TEMPLATE",
  "BUTTON",
  "INPUT",
  "SELECT",
  "TEXTAREA",
  "NAV",
]);

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

// Source blocks that may fall back to their own text when no translation was
// produced for them. Deliberately narrower than BLOCK_TAGS: tweet chrome
// (handles, timestamps) must stay silent in translated mode.
const FALLBACK_BLOCK_TAGS = new Set([
  "P",
  "LI",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "FIGCAPTION",
  "TD",
  "TH",
]);

const HAS_SPOKEN_CHARS = /[\p{L}\p{N}]/u;

interface TextRunSegment {
  node: Text;
  start: number;
  end: number;
}

function isSkippedElement(el: Element): boolean {
  if (SKIPPED_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.hasAttribute("hidden")) return true;
  if (
    el instanceof HTMLElement &&
    (el.style.display === "none" || el.style.visibility === "hidden")
  ) {
    return true;
  }
  return false;
}

interface RawSentenceSlice {
  start: number;
  end: number;
}

function splitTextIntoSentenceSlices(
  text: string,
  lang?: string,
): RawSentenceSlice[] {
  if (!text) return [];
  const slices: RawSentenceSlice[] = [];

  type SegmenterCtor = new (
    locales?: string | string[],
    options?: { granularity?: "grapheme" | "word" | "sentence" },
  ) => {
    segment: (input: string) => Iterable<{ segment: string; index: number }>;
  };
  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterCtor })
    .Segmenter;

  if (typeof Segmenter === "function") {
    try {
      const seg = new Segmenter(lang || undefined, { granularity: "sentence" });
      for (const part of seg.segment(text)) {
        slices.push({
          start: part.index,
          end: part.index + part.segment.length,
        });
      }
      return slices;
    } catch {
      // Fall through to regex splitter if locale tag is invalid.
    }
  }

  // Fallback sentence boundary regex for environments without Intl.Segmenter.
  const re = /[^.!?。！？\n]+(?:[.!?。！？]+(?=\s|$)|$)/g;
  let match = re.exec(text);
  while (match) {
    slices.push({
      start: match.index,
      end: match.index + match[0].length,
    });
    match = re.exec(text);
  }
  return slices;
}

function locateInSegments(
  segments: TextRunSegment[],
  offset: number,
  isEnd: boolean,
): { node: Text; offset: number } | null {
  for (const seg of segments) {
    if (
      isEnd
        ? offset > seg.start && offset <= seg.end
        : offset >= seg.start && offset < seg.end
    ) {
      return {
        node: seg.node,
        offset: offset - seg.start,
      };
    }
  }
  if (isEnd && segments.length > 0) {
    const last = segments[segments.length - 1];
    return { node: last.node, offset: last.node.data.length };
  }
  if (!isEnd && segments.length > 0) {
    return { node: segments[0].node, offset: 0 };
  }
  return null;
}

function flushBlockRuns(
  segments: TextRunSegment[],
  rawText: string,
  lang: string | undefined,
  out: DomSentence[],
): void {
  if (segments.length === 0 || !rawText.trim()) return;
  const slices = splitTextIntoSentenceSlices(rawText, lang);
  for (const slice of slices) {
    const rawSlice = rawText.slice(slice.start, slice.end);
    const leadingWs = rawSlice.length - rawSlice.trimStart().length;
    const trailingWs = rawSlice.length - rawSlice.trimEnd().length;
    const trimmedStart = slice.start + leadingWs;
    const trimmedEnd = slice.end - trailingWs;
    if (trimmedEnd <= trimmedStart) continue;

    const normalized = rawText
      .slice(trimmedStart, trimmedEnd)
      .replace(/\s+/g, " ")
      .trim();
    if (!normalized || !HAS_SPOKEN_CHARS.test(normalized)) continue;

    const startLoc = locateInSegments(segments, trimmedStart, false);
    const endLoc = locateInSegments(segments, trimmedEnd, true);
    if (!startLoc || !endLoc) continue;

    const sentence: DomSentence = {
      index: out.length,
      text: normalized,
      startNode: startLoc.node,
      startOffset: startLoc.offset,
      endNode: endLoc.node,
      endOffset: endLoc.offset,
      toRange() {
        const range = document.createRange();
        range.setStart(this.startNode, this.startOffset);
        range.setEnd(this.endNode, this.endOffset);
        return range;
      },
    };
    out.push(sentence);
  }
}

/**
 * Extract ordered sentences from a rendered article body element without
 * mutating the DOM or disturbing `mark[data-hl]` user highlights.
 */
export function extractSentencesFromElement(
  root: HTMLElement,
  lang?: string,
  options?: ExtractSentencesOptions,
): DomSentence[] {
  const out: DomSentence[] = [];
  let segments: TextRunSegment[] = [];
  let rawText = "";

  const requestedFilter = options?.bilingualFilter ?? "translated";
  const hasBilingualBlocks =
    requestedFilter !== "all" &&
    (root.classList.contains("papr-bilingual-tr") ||
      root.querySelector(".papr-bilingual-tr") !== null);
  const activeFilter: BilingualTtsFilter = hasBilingualBlocks
    ? requestedFilter
    : "all";

  // Source blocks that have a translation are skipped in "translated" mode so
  // the same content isn't read twice. Blocks that never received a
  // translation (partial/streaming translations, untranslated tables or
  // nested lists) stay readable as source fallbacks instead of being dropped.
  const translatedSources = new WeakSet<Element>();
  if (activeFilter === "translated") {
    const trNodes = root.classList.contains("papr-bilingual-tr")
      ? [root]
      : Array.from(root.querySelectorAll(".papr-bilingual-tr"));
    for (const tr of trNodes) {
      if (
        tr.classList.contains("papr-bilingual-li") ||
        tr.classList.contains("papr-bilingual-caption") ||
        tr.classList.contains("papr-bilingual-tweet-tr")
      ) {
        if (tr.parentElement) translatedSources.add(tr.parentElement);
      } else if (tr.previousElementSibling) {
        translatedSources.add(tr.previousElementSibling);
      }
    }
  }

  const flush = () => {
    flushBlockRuns(segments, rawText, lang, out);
    segments = [];
    rawText = "";
  };

  const walk = (
    node: Node,
    inTranslated: boolean,
    inTranslatedSource: boolean,
    inFallbackBlock: boolean,
  ) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (
        activeFilter === "translated" &&
        !inTranslated &&
        (inTranslatedSource || !inFallbackBlock)
      ) {
        return;
      }
      const textNode = node as Text;
      const val = textNode.data;
      if (val.length > 0) {
        const start = rawText.length;
        rawText += val;
        segments.push({ node: textNode, start, end: rawText.length });
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el !== root && isSkippedElement(el)) return;

    const isBilingualTr = el.classList.contains("papr-bilingual-tr");
    if (activeFilter === "source" && isBilingualTr) return;
    const nextInTranslated = inTranslated || isBilingualTr;
    const nextInTranslatedSource = nextInTranslated
      ? false
      : inTranslatedSource || translatedSources.has(el);
    const nextInFallbackBlock = nextInTranslated
      ? false
      : inFallbackBlock || FALLBACK_BLOCK_TAGS.has(el.tagName);
    const textAllowed =
      activeFilter !== "translated" ||
      nextInTranslated ||
      (!nextInTranslatedSource && nextInFallbackBlock);

    if (el.tagName === "BR") {
      if (textAllowed) {
        flush();
      }
      return;
    }

    const isBlock = el !== root && BLOCK_TAGS.has(el.tagName);
    if (isBlock && textAllowed) {
      flush();
    }

    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(
        child,
        nextInTranslated,
        nextInTranslatedSource,
        nextInFallbackBlock,
      );
    }

    if (isBlock && textAllowed) {
      flush();
    }
  };

  walk(
    root,
    root.classList.contains("papr-bilingual-tr"),
    translatedSources.has(root),
    false,
  );
  flush();
  return out;
}

/**
 * Fast DOM check for whether `root` contains any spoken text (skipping
 * non-spoken elements) without allocating sentence segments or `Intl.Segmenter`.
 */
export function hasReadableTextInElement(root: Element): boolean {
  const walk = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      return HAS_SPOKEN_CHARS.test((node as Text).data);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as Element;
    if (el !== root && isSkippedElement(el)) return false;
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (walk(child)) return true;
    }
    return false;
  };
  return walk(root);
}

const SKIPPED_HTML_BLOCKS_RE =
  /<(script|style|noscript|svg|template|nav|button|select|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_COMMENT_OR_TAG_RE = /<!--[\s\S]*?-->|<[^>]*>/g;
const NAMED_ENTITY_RE = /&[a-zA-Z]+;/g;
const NUMERIC_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|(\d+));/g;

/**
 * Lightweight DOM-free check for whether an HTML string contains spoken text
 * (used for streaming/derived bodies without incurring an extra `DOMParser` pass).
 */
export function hasReadableTextInHtml(html: string): boolean {
  if (!html) return false;
  const stripped = html
    .replace(SKIPPED_HTML_BLOCKS_RE, " ")
    .replace(HTML_COMMENT_OR_TAG_RE, " ")
    .replace(NAMED_ENTITY_RE, " ")
    .replace(
      NUMERIC_ENTITY_RE,
      (_, hex: string | undefined, dec: string | undefined) => {
        const cp = hex
          ? Number.parseInt(hex, 16)
          : Number.parseInt(dec ?? "", 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return " ";
        try {
          return String.fromCodePoint(cp);
        } catch {
          return " ";
        }
      },
    );
  return HAS_SPOKEN_CHARS.test(stripped);
}

/**
 * Extract ordered spoken sentences from an HTML string (used when the reader
 * body element is not currently mounted, e.g. while in web view).
 */
export function extractSentencesFromHtml(
  html: string,
  lang?: string,
  options?: ExtractSentencesOptions,
): string[] {
  if (!html || !html.trim()) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  return extractSentencesFromElement(doc.body, lang, options).map(
    (s) => s.text,
  );
}

/** Resolve a viewport click `(x, y)` to a DOM `(node, offset)` pair. */
function caretPointFromCoordinates(
  x: number,
  y: number,
): { node: Node; offset: number } | null {
  type CaretPos = { offsetNode: Node; offset: number };
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => CaretPos | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  return null;
}

/**
 * Locate the sentence covering viewport coordinates `(x, y)` (or the clicked
 * DOM node as a fallback when caret APIs are unavailable, such as in jsdom).
 */
export function findSentenceAtPoint(
  sentences: DomSentence[],
  x: number,
  y: number,
  fallbackTarget?: Node | null,
): DomSentence | null {
  if (sentences.length === 0) return null;

  const caret = caretPointFromCoordinates(x, y);
  if (caret) {
    for (const s of sentences) {
      if (!s.startNode.isConnected || !s.endNode.isConnected) continue;
      try {
        const r = s.toRange();
        if (r.isPointInRange(caret.node, caret.offset)) {
          return s;
        }
      } catch {
        // Ignore cross-tree range errors.
      }
    }
  }

  // Fallback: match the first sentence whose range intersects the clicked node.
  if (fallbackTarget) {
    for (const s of sentences) {
      if (!s.startNode.isConnected || !s.endNode.isConnected) continue;
      try {
        const r = s.toRange();
        if (r.intersectsNode(fallbackTarget)) {
          return s;
        }
      } catch {
        // Ignore cross-tree range errors.
      }
    }
  }

  return null;
}

interface CustomHighlightRegistry {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => boolean;
}

function getCustomHighlightRegistry(): CustomHighlightRegistry | null {
  if (typeof CSS === "undefined") return null;
  const highlights = (
    CSS as unknown as { highlights?: CustomHighlightRegistry }
  ).highlights;
  if (!highlights || typeof highlights.set !== "function") return null;
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
  ).Highlight;
  if (typeof HighlightCtor !== "function") return null;
  return highlights;
}

export function supportsCustomHighlight(): boolean {
  return getCustomHighlightRegistry() !== null;
}

/**
 * Apply or clear the active TTS sentence highlight using the CSS Custom
 * Highlight API (`::highlight(papr-tts-sentence)`). Returns `true` if handled
 * by the native API, or `false` if the caller should use a coordinate overlay.
 */
export function applyTtsHighlight(range: Range | null): boolean {
  const registry = getCustomHighlightRegistry();
  if (!registry) return false;
  if (!range) {
    registry.delete(TTS_HIGHLIGHT_NAME);
    return true;
  }
  const HighlightCtor = (
    globalThis as unknown as { Highlight: new (...ranges: Range[]) => unknown }
  ).Highlight;
  registry.set(TTS_HIGHLIGHT_NAME, new HighlightCtor(range));
  return true;
}

export function clearTtsHighlight(): void {
  const registry = getCustomHighlightRegistry();
  registry?.delete(TTS_HIGHLIGHT_NAME);
}

/** Whether the runtime exposes `window.speechSynthesis` + `SpeechSynthesisUtterance`. */
export function isSpeechSynthesisSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    window.speechSynthesis != null &&
    typeof window.speechSynthesis.speak === "function" &&
    typeof SpeechSynthesisUtterance !== "undefined"
  );
}

export function getAvailableVoices(): SpeechSynthesisVoice[] {
  if (!isSpeechSynthesisSupported()) return [];
  try {
    return window.speechSynthesis.getVoices() ?? [];
  } catch {
    return [];
  }
}

export function subscribeVoices(onChange: () => void): () => void {
  if (!isSpeechSynthesisSupported()) return () => {};
  const synth = window.speechSynthesis;
  const handler = () => onChange();
  if (typeof synth.addEventListener === "function") {
    synth.addEventListener("voiceschanged", handler);
    return () => synth.removeEventListener("voiceschanged", handler);
  }
  const prev = synth.onvoiceschanged;
  synth.onvoiceschanged = handler;
  return () => {
    if (synth.onvoiceschanged === handler) {
      synth.onvoiceschanged = prev;
    }
  };
}

/**
 * Resolve the preferred `SpeechSynthesisVoice` from the user's saved `voiceUri`
 * (or fall back to a voice matching `langHint` or the system default voice).
 */
export function resolveVoice(
  voices: SpeechSynthesisVoice[],
  voiceUri: string,
  langHint?: string,
): SpeechSynthesisVoice | null {
  if (voices.length === 0) return null;
  if (voiceUri) {
    const exact = voices.find((v) => v.voiceURI === voiceUri);
    if (exact) return exact;
  }
  if (langHint) {
    const target = langHint.toLowerCase();
    const base = target.split("-")[0];
    const exactLang = voices.find((v) => v.lang.toLowerCase() === target);
    if (exactLang) return exactLang;
    const prefixLang = voices.find(
      (v) =>
        v.lang.toLowerCase().startsWith(`${base}-`) ||
        v.lang.toLowerCase() === base,
    );
    if (prefixLang) return prefixLang;
  }
  return voices.find((v) => v.default) ?? voices[0] ?? null;
}

export function cancelSpeech(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // Ignore teardown errors on unload.
  }
}
