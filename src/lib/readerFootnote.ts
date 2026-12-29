export type FootnoteSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "code"; text: string }
  | { kind: "em"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "break" };

export interface ExtractedFootnote {
  id: string;
  label: string;
  segments: FootnoteSegment[];
  plainText: string;
  targetEl: HTMLElement;
}

const FOOTNOTE_HASH_RE =
  /^(?:fn(?:[:_-]|\d)|footnote(?:[:_-]|\d|$)|note[-_:]?\d|endnote[-_:]?\d|ref[-_:]?\d|user-content-fn(?:[:_-]|\d))/i;

const FOOTNOTE_CLASS_RE = /\b(?:footnote-ref|noteref|fn-ref|footnote)\b/i;

const BACKLINK_CLASS_RE =
  /\b(?:footnote-back|footnote-backref|reversefootnote|backref|fn-back)\b/i;

const BACKLINK_TEXT_RE = /^(?:[↩↵↑^]+|back|return|返回)$/iu;

const TRAILING_BACK_ARROW_RE =
  /[\s\u00a0]*(?:↩|↵|↑|\u21a9|\ufe0e|\ufe0f)+[\s\u00a0]*$/u;

function escapeCssIdentifier(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/([^\w-])/g, "\\$1");
}

function isHeadingElement(el: Element | null): boolean {
  if (!el) return false;
  return /^H[1-6]$/.test(el.tagName);
}

/** Resolve an in-page hash target within the article body root. */
export function findFootnoteTarget(
  hash: string,
  root: ParentNode,
): HTMLElement | null {
  if (!hash) return null;
  const escaped = escapeCssIdentifier(hash);
  const direct = root.querySelector<HTMLElement>(
    `[id="${escaped}"], a[name="${escaped}"]`,
  );
  if (!direct) return null;

  // Legacy `<a name="fn1"></a>` or empty anchor inside a list item / paragraph.
  if (
    (direct.tagName === "A" || direct.tagName === "SPAN") &&
    (direct.textContent ?? "").trim().length === 0
  ) {
    const parentBlock = direct.closest<HTMLElement>("li, p, dd, aside, div");
    if (parentBlock && root.contains(parentBlock) && parentBlock !== root) {
      return parentBlock;
    }
  }
  return direct;
}

/**
 * Determine whether an in-page `#fragment` anchor represents a footnote
 * reference rather than an ordinary heading / table-of-contents link.
 */
export function isFootnoteLink(
  link: HTMLAnchorElement,
  hash: string,
  root?: ParentNode | null,
): boolean {
  if (!hash) return false;

  const epubType = (link.getAttribute("epub:type") ?? "").toLowerCase();
  const role = (link.getAttribute("role") ?? "").toLowerCase();
  if (
    epubType.split(/\s+/).includes("noteref") ||
    role === "doc-noteref" ||
    link.hasAttribute("data-footnote-ref") ||
    FOOTNOTE_CLASS_RE.test(link.className)
  ) {
    return true;
  }

  if (FOOTNOTE_HASH_RE.test(hash)) {
    return true;
  }

  // `sup > a[href^="#"]` or `a[href^="#"] > sup` — exclude links pointing to headings.
  const isSupRef =
    link.closest("sup") !== null || link.querySelector("sup") !== null;
  if (isSupRef) {
    if (!root) return true;
    const target = findFootnoteTarget(hash, root);
    if (!target) return false;
    if (isHeadingElement(target)) return false;
    if (target.closest("h1, h2, h3, h4, h5, h6")) return false;
    return true;
  }

  return false;
}

function normalizeLabel(link: HTMLAnchorElement, hash: string): string {
  const raw = (link.textContent ?? "")
    .trim()
    .replace(/^[[(（]+|[\])）]+$/g, "")
    .trim();
  if (raw.length > 0 && raw.length <= 12) {
    return raw;
  }
  const digits = hash.match(/(\d+)$/);
  if (digits) return digits[1];
  return "1";
}

function isBacklinkAnchor(el: Element): boolean {
  if (el.tagName !== "A") return false;
  const href = el.getAttribute("href") ?? "";
  const role = (el.getAttribute("role") ?? "").toLowerCase();
  const epubType = (el.getAttribute("epub:type") ?? "").toLowerCase();
  if (
    role === "doc-backlink" ||
    epubType.split(/\s+/).includes("backlink") ||
    el.hasAttribute("data-footnote-backref") ||
    BACKLINK_CLASS_RE.test(el.className)
  ) {
    return true;
  }
  const text = (el.textContent ?? "").replace(/[\ufe0e\ufe0f]/g, "").trim();
  return href.startsWith("#") && BACKLINK_TEXT_RE.test(text);
}

function collectSegments(node: Node, out: FootnoteSegment[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = node.textContent ?? "";
    const cleaned = raw.replace(/\s+/g, " ");
    if (cleaned.length > 0) {
      out.push({ kind: "text", text: cleaned });
    }
    return;
  }

  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as Element;
  const tag = el.tagName.toUpperCase();

  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
  if (isBacklinkAnchor(el)) return;

  if (tag === "BR") {
    out.push({ kind: "break" });
    return;
  }

  if (tag === "A") {
    const href = (el.getAttribute("href") ?? "").trim();
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) return;
    if (href && !href.startsWith("#")) {
      out.push({ kind: "link", text, href });
    } else {
      out.push({ kind: "text", text });
    }
    return;
  }

  if (tag === "CODE") {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) out.push({ kind: "code", text });
    return;
  }

  if (tag === "EM" || tag === "I") {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) out.push({ kind: "em", text });
    return;
  }

  if (tag === "STRONG" || tag === "B") {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) out.push({ kind: "strong", text });
    return;
  }

  const isBlock =
    tag === "P" ||
    tag === "DIV" ||
    tag === "BLOCKQUOTE" ||
    tag === "LI" ||
    tag === "DD";
  const beforeLen = out.length;
  for (const child of Array.from(el.childNodes)) {
    collectSegments(child, out);
  }
  if (isBlock && out.length > beforeLen) {
    out.push({ kind: "break" });
  }
}

function normalizeSegments(raw: FootnoteSegment[]): FootnoteSegment[] {
  const merged: FootnoteSegment[] = [];
  for (const seg of raw) {
    if (seg.kind === "break") {
      if (merged.length === 0 || merged[merged.length - 1].kind === "break") {
        continue;
      }
      merged.push(seg);
      continue;
    }
    if (seg.kind === "text") {
      const prev = merged[merged.length - 1];
      if (prev && prev.kind === "text") {
        prev.text = `${prev.text}${seg.text}`.replace(/\s+/g, " ");
        continue;
      }
    }
    merged.push({ ...seg });
  }

  // Trim leading whitespace/breaks.
  while (merged.length > 0) {
    const first = merged[0];
    if (first.kind === "break") {
      merged.shift();
      continue;
    }
    if (first.kind === "text") {
      first.text = first.text.trimStart();
      if (!first.text) {
        merged.shift();
        continue;
      }
    }
    break;
  }

  // Trim trailing breaks, whitespace, and stray back-arrows (`↩`, `↵`, `↑`).
  while (merged.length > 0) {
    const last = merged[merged.length - 1];
    if (last.kind === "break") {
      merged.pop();
      continue;
    }
    if (last.kind === "text") {
      last.text = last.text.replace(TRAILING_BACK_ARROW_RE, "").trimEnd();
      if (!last.text) {
        merged.pop();
        continue;
      }
    }
    break;
  }

  return merged;
}

/**
 * Extract safe, cleaned footnote preview content from the rendered article DOM.
 */
export function extractFootnoteData(
  link: HTMLAnchorElement,
  hash: string,
  root: ParentNode,
): ExtractedFootnote | null {
  const targetEl = findFootnoteTarget(hash, root);
  if (!targetEl) return null;

  const rawSegments: FootnoteSegment[] = [];
  for (const child of Array.from(targetEl.childNodes)) {
    collectSegments(child, rawSegments);
  }
  const segments = normalizeSegments(rawSegments);
  const plainText = segments
    .map((s) => (s.kind === "break" ? "\n" : s.text))
    .join("")
    .trim();

  if (!plainText) return null;

  return {
    id: hash,
    label: normalizeLabel(link, hash),
    segments,
    plainText,
    targetEl,
  };
}

/**
 * Compute remaining reading minutes from total estimated minutes and scroll ratio.
 * Returns `null` when total reading time is under 1 minute (hidden),
 * `0` when the reader is near the end (`scrollRatio >= 0.96`, "Almost done"),
 * or a positive integer minute count otherwise.
 */
export function computeRemainingMinutes(
  totalMinutes: number,
  scrollRatio: number,
): number | null {
  if (!Number.isFinite(totalMinutes) || totalMinutes < 1) {
    return null;
  }
  const clamped = Math.min(
    1,
    Math.max(0, Number.isFinite(scrollRatio) ? scrollRatio : 0),
  );
  if (clamped >= 0.96) {
    return 0;
  }
  return Math.max(1, Math.ceil(totalMinutes * (1 - clamped)));
}
