// Pure text scanning, lossless highlighting (CSS Custom Highlight API with
// reversible `<mark data-reader-find="1">` fallback), and smooth scroll-to-match
// utilities for the in-article floating find bar.

export const FIND_HIGHLIGHT_ALL = "papr-find-match";
export const FIND_HIGHLIGHT_CURRENT = "papr-find-current";
export const FIND_MARK_ATTR = "data-reader-find";
export const FIND_MARK_CURRENT_ATTR = "data-reader-find-current";

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "SVG",
]);

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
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
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface TextGroup {
  text: string;
  segments: TextSegment[];
}

interface CssHighlightRegistry {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

function getCssHighlights(): {
  registry: CssHighlightRegistry;
  HighlightCtor: new (...ranges: Range[]) => unknown;
} | null {
  try {
    const registry = (
      globalThis.CSS as unknown as { highlights?: CssHighlightRegistry }
    )?.highlights;
    const HighlightCtor = (
      globalThis as unknown as {
        Highlight?: new (...ranges: Range[]) => unknown;
      }
    ).Highlight;
    if (registry && typeof registry.set === "function" && HighlightCtor) {
      return { registry, HighlightCtor };
    }
  } catch {
    // Fall back to DOM mark wrapping when CSS Custom Highlight API is absent.
  }
  return null;
}

function isSkippedElement(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute("hidden")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (
    el.classList.contains("img-action-bar") ||
    el.classList.contains("reader-find-bar") ||
    el.classList.contains("reader-find-anchor")
  ) {
    return true;
  }
  if (el instanceof HTMLElement && el.style.display === "none") return true;
  return false;
}

function findNearestBlockAncestor(node: Node, root: HTMLElement): Element {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    if (BLOCK_TAGS.has(cur.tagName)) return cur;
    cur = cur.parentElement;
  }
  return root;
}

/** Collect visible text nodes inside `container` grouped by nearest block
 *  ancestor so matches spanning inline formatting or `mark[data-hl]` highlights
 *  are still discovered without crossing paragraph/bilingual boundaries. */
function collectTextGroups(container: HTMLElement): TextGroup[] {
  const groups: TextGroup[] = [];
  let currentBlock: Element | null = null;
  let currentSegments: TextSegment[] = [];
  let currentText = "";

  const flush = () => {
    if (currentSegments.length > 0) {
      groups.push({ text: currentText, segments: currentSegments });
      currentSegments = [];
      currentText = "";
    }
  };

  const doc = container.ownerDocument;
  const walker = doc.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (isSkippedElement(node as Element)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        if (node.nodeType === Node.TEXT_NODE) {
          const value = node.nodeValue ?? "";
          if (value.length === 0) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      },
    },
  );

  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const block = findNearestBlockAncestor(textNode, container);
    if (block !== currentBlock) {
      flush();
      currentBlock = block;
    }
    const val = textNode.nodeValue ?? "";
    const start = currentText.length;
    const end = start + val.length;
    currentSegments.push({ node: textNode, start, end });
    currentText += val;
    node = walker.nextNode();
  }
  flush();
  return groups;
}

function locateOffset(
  segments: readonly TextSegment[],
  offset: number,
  isEnd: boolean,
): { node: Text; offset: number } | null {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (isEnd) {
      if (offset >= seg.start && offset <= seg.end) {
        return { node: seg.node, offset: offset - seg.start };
      }
    } else if (offset >= seg.start && offset < seg.end) {
      return { node: seg.node, offset: offset - seg.start };
    }
  }
  return null;
}

/** Find all non-overlapping text match `Range`s inside `container` in document
 *  order, including bilingual `.papr-bilingual-tr` blocks and text inside
 *  existing user `mark[data-hl]` highlights. */
export function findTextMatchesInContainer(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
): Range[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  if (!needle) return [];

  const doc = container.ownerDocument;
  const groups = collectTextGroups(container);
  const ranges: Range[] = [];

  for (const group of groups) {
    const haystack = caseSensitive ? group.text : group.text.toLowerCase();
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, from);
      if (idx === -1) break;
      const endIdx = idx + needle.length;
      const startPos = locateOffset(group.segments, idx, false);
      const endPos = locateOffset(group.segments, endIdx, true);
      if (startPos && endPos) {
        const range = doc.createRange();
        range.setStart(startPos.node, startPos.offset);
        range.setEnd(endPos.node, endPos.offset);
        ranges.push(range);
      }
      from = endIdx;
    }
  }
  return ranges;
}

/** Remove any fallback `<mark data-reader-find="1">` elements inside
 *  `container` and merge adjacent text nodes without touching `mark[data-hl]`. */
export function unwrapReaderFindMarks(container: HTMLElement): void {
  const marks = container.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`);
  if (marks.length === 0) return;
  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }
  for (const parent of parents) {
    parent.normalize();
  }
}

/** Clear both CSS Custom Highlight entries and any fallback DOM marks. */
export function clearReaderFindHighlights(
  container?: HTMLElement | null,
): void {
  try {
    const registry = (
      globalThis.CSS as unknown as { highlights?: CssHighlightRegistry }
    )?.highlights;
    registry?.delete(FIND_HIGHLIGHT_ALL);
    registry?.delete(FIND_HIGHLIGHT_CURRENT);
  } catch {
    // Ignore when CSS Custom Highlight API is unavailable.
  }
  if (container) {
    unwrapReaderFindMarks(container);
  }
}

/** Wrap a single match range in reversible `<mark data-reader-find="1">` nodes
 *  text-node-by-text-node so existing inline wrappers such as `mark[data-hl]`
 *  are never split or removed. */
function wrapRangeInMarks(
  range: Range,
  matchIndex: number,
  isCurrent: boolean,
): HTMLElement[] {
  const doc = range.startContainer.ownerDocument;
  if (!doc) return [];

  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const textNode = range.startContainer as Text;
    const len = range.endOffset - range.startOffset;
    if (
      len <= 0 ||
      range.startOffset < 0 ||
      range.endOffset > textNode.length
    ) {
      return [];
    }
    const target =
      range.startOffset > 0 ? textNode.splitText(range.startOffset) : textNode;
    if (len < target.length) {
      target.splitText(len);
    }
    const mark = doc.createElement("mark");
    mark.setAttribute(FIND_MARK_ATTR, "1");
    mark.setAttribute("data-reader-find-index", String(matchIndex));
    if (isCurrent) mark.setAttribute(FIND_MARK_CURRENT_ATTR, "1");
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
    return [mark];
  }

  // Multi-node range: collect intersecting text nodes first, then wrap slices.
  const slices: Array<{ node: Text; start: number; end: number }> = [];
  const ancestor = range.commonAncestorContainer;
  const walker = doc.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const len = textNode.nodeValue?.length ?? 0;
    if (len > 0 && range.intersectsNode(textNode)) {
      const start = textNode === range.startContainer ? range.startOffset : 0;
      const end = textNode === range.endContainer ? range.endOffset : len;
      if (end > start && start >= 0 && end <= len) {
        slices.push({ node: textNode, start, end });
      }
    }
    node = walker.nextNode();
  }

  const created: HTMLElement[] = [];
  for (const slice of slices) {
    const target =
      slice.start > 0 ? slice.node.splitText(slice.start) : slice.node;
    const sliceLen = slice.end - slice.start;
    if (sliceLen < target.length) {
      target.splitText(sliceLen);
    }
    const mark = doc.createElement("mark");
    mark.setAttribute(FIND_MARK_ATTR, "1");
    mark.setAttribute("data-reader-find-index", String(matchIndex));
    if (isCurrent) mark.setAttribute(FIND_MARK_CURRENT_ATTR, "1");
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
    created.push(mark);
  }
  return created;
}

/** Update the active match attribute on existing fallback `<mark>` elements in
 *  place without unwrapping/rewrapping text nodes. */
export function setActiveDomFindMark(
  container: HTMLElement,
  activeIndex: number,
): HTMLElement | null {
  const marks = container.querySelectorAll<HTMLElement>(
    `mark[${FIND_MARK_ATTR}="1"]`,
  );
  if (marks.length === 0) return null;
  const targetIdx = String(activeIndex);
  let firstActive: HTMLElement | null = null;
  for (const mark of marks) {
    if (mark.getAttribute("data-reader-find-index") === targetIdx) {
      mark.setAttribute(FIND_MARK_CURRENT_ATTR, "1");
      if (!firstActive) firstActive = mark;
    } else {
      mark.removeAttribute(FIND_MARK_CURRENT_ATTR);
    }
  }
  return firstActive;
}

export interface AppliedFindHighlights {
  mode: "css-highlight" | "dom-mark" | "none";
  /** For `dom-mark` fallback, the first mark element of the active match. */
  activeElement: HTMLElement | null;
}

/** Apply highlights for `matches` with `activeIndex` emphasized.
 *  Prefers CSS Custom Highlight API (`papr-find-match` & `papr-find-current`)
 *  to avoid mutating the article DOM; falls back to reversible `<mark>` nodes. */
export function applyReaderFindHighlights(
  container: HTMLElement,
  matches: readonly Range[],
  activeIndex: number,
): AppliedFindHighlights {
  clearReaderFindHighlights(container);
  if (matches.length === 0) {
    return { mode: "none", activeElement: null };
  }

  const safeIndex =
    activeIndex >= 0 && activeIndex < matches.length ? activeIndex : 0;

  const cssApi = getCssHighlights();
  if (cssApi) {
    try {
      const otherRanges: Range[] = [];
      for (let i = 0; i < matches.length; i++) {
        if (i !== safeIndex) otherRanges.push(matches[i]);
      }
      if (otherRanges.length > 0) {
        cssApi.registry.set(
          FIND_HIGHLIGHT_ALL,
          new cssApi.HighlightCtor(...otherRanges),
        );
      }
      cssApi.registry.set(
        FIND_HIGHLIGHT_CURRENT,
        new cssApi.HighlightCtor(matches[safeIndex]),
      );
      return { mode: "css-highlight", activeElement: null };
    } catch {
      // Fall through to reversible DOM marks if CSS Highlight throws.
    }
  }

  // Wrap in reverse document order so earlier text-node offsets stay valid.
  let activeElement: HTMLElement | null = null;
  for (let i = matches.length - 1; i >= 0; i--) {
    const marks = wrapRangeInMarks(matches[i], i, i === safeIndex);
    if (i === safeIndex && marks.length > 0) {
      activeElement = marks[0];
    }
  }
  return { mode: "dom-mark", activeElement };
}

/** Scroll `scrollEl` smoothly so the active match is centered vertically. */
export function scrollReaderFindMatchIntoView(
  scrollEl: HTMLElement | null,
  target: Range | HTMLElement | null,
): void {
  if (!scrollEl || !target) return;
  try {
    const rect =
      target instanceof HTMLElement
        ? target.getBoundingClientRect()
        : target.getBoundingClientRect();
    const containerRect = scrollEl.getBoundingClientRect();
    if (
      rect.width === 0 &&
      rect.height === 0 &&
      rect.top === 0 &&
      rect.left === 0
    ) {
      return;
    }
    const targetTop = rect.top - containerRect.top + scrollEl.scrollTop;
    const centeredTop = Math.max(
      0,
      targetTop - scrollEl.clientHeight / 2 + rect.height / 2,
    );
    if (typeof scrollEl.scrollTo === "function") {
      scrollEl.scrollTo({ top: centeredTop, behavior: "smooth" });
    } else {
      scrollEl.scrollTop = centeredTop;
    }
  } catch {
    // Ignore detached ranges or jsdom layout stubs.
  }
}

/** Extract a short single-line selection inside `bodyEl` to pre-fill the find
 *  bar when invoked via `Mod+F` or the toolbar button. */
export function getSelectedFindSeed(bodyEl: HTMLElement | null): string {
  if (!bodyEl) return "";
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  if (!anchor || !focus) return "";
  if (!bodyEl.contains(anchor) || !bodyEl.contains(focus)) return "";
  const raw = sel.toString().replace(/\s+/g, " ").trim();
  if (!raw || raw.length > 80) return "";
  return raw;
}
