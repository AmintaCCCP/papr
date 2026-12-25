// DOM glue for the highlight layer (feature F7).
//
// `anchor.ts` resolves a highlight to a *character range* within the article's
// rendered plain text. This module bridges that abstract range back to the
// live DOM: it walks the body's text nodes, maps plain-text offsets to
// (node, offset) pairs, and wraps the matching run in <mark> elements.
//
// Kept apart from `anchor.ts` so the anchoring algorithm stays DOM-free and
// node-testable; this module is exercised in the running webview.

import type { Highlight } from "../types";
import {
  findAnchorScored,
  type HighlightAnchor,
  type ScoredAnchorRange,
} from "./anchor";
import { highlightColorKey } from "./highlightColors";

/** A text node plus the running plain-text offset at which it starts. */
interface TextSpan {
  node: Text;
  start: number;
}

/**
 * Collect every text node under `root` in document order, each tagged with
 * the cumulative character offset where it begins. The concatenation of the
 * node values is the "plain text" the anchor offsets are measured against.
 *
 * Text inside an existing <mark> is skipped — re-applying highlights should
 * not nest marks, and a fresh render never has any.
 */
function collectTextSpans(root: HTMLElement): {
  spans: TextSpan[];
  text: string;
} {
  const spans: TextSpan[] = [];
  let text = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement;
      if (parent && parent.closest("mark[data-hl]")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n = walker.nextNode();
  while (n) {
    const t = n as Text;
    spans.push({ node: t, start: text.length });
    text += t.data;
    n = walker.nextNode();
  }
  return { spans, text };
}

/** The plain text the anchor offsets in stored highlights refer to. */
export function plainText(root: HTMLElement): string {
  return collectTextSpans(root).text;
}

/**
 * Wrap the character range `[start, end)` of the plain text in <mark>
 * elements. A range crossing several text nodes is split into one <mark> per
 * node so block structure is preserved. Returns the created marks.
 */
function wrapRange(
  spans: TextSpan[],
  start: number,
  end: number,
  group: Highlight[],
  formatMarkLabel?: (primary: Highlight, group: Highlight[]) => string,
): HTMLElement[] {
  const primary = group[0];
  const ids = group.map((h) => h.id);
  const marks: HTMLElement[] = [];
  for (const span of spans) {
    const nodeEnd = span.start + span.node.data.length;
    if (nodeEnd <= start || span.start >= end) continue; // no overlap

    const localStart = Math.max(0, start - span.start);
    const localEnd = Math.min(span.node.data.length, end - span.start);
    if (localEnd <= localStart) continue;

    const range = document.createRange();
    range.setStart(span.node, localStart);
    range.setEnd(span.node, localEnd);

    const mark = document.createElement("mark");
    mark.dataset.hl = String(primary.id);
    // Highlights that resolve to exactly the same range share one mark; keep
    // every id so none of them is silently dropped from the database view.
    if (ids.length > 1) mark.dataset.hlIds = ids.join(",");
    mark.dataset.hlColor = highlightColorKey(primary.color);
    if (group.some((h) => h.note.trim())) mark.dataset.note = "1";
    try {
      range.surroundContents(mark);
      if (marks.length === 0) {
        mark.tabIndex = 0;
        mark.setAttribute("role", "button");
        const label =
          formatMarkLabel?.(primary, group) ??
          `Highlight: ${primary.quote.slice(0, 80)}`;
        mark.setAttribute("aria-label", label);
      }
      marks.push(mark);
    } catch {
      // surroundContents throws if the range partially selects a non-text
      // node — skip that fragment rather than breaking the whole article.
    }
  }
  return marks;
}

interface LegacySegment {
  lStart: number;
  lEnd: number;
  rStart: number;
  rEnd: number;
  anchorEl: HTMLElement | null;
}

interface LegacyView {
  legacyText: string;
  segments: LegacySegment[];
  hasRewritten: boolean;
}

function buildLegacyView(spans: TextSpan[]): LegacyView {
  const segments: LegacySegment[] = [];
  let legacyText = "";
  let hasRewritten = false;

  let i = 0;
  while (i < spans.length) {
    const span = spans[i];
    const anchorEl = span.node.parentElement?.closest(
      "a[data-orig-text]",
    ) as HTMLElement | null;
    const origText =
      anchorEl && !anchorEl.hasAttribute("data-expanded-text")
        ? anchorEl.getAttribute("data-orig-text")
        : null;
    if (anchorEl && origText) {
      let j = i + 1;
      while (
        j < spans.length &&
        spans[j].node.parentElement?.closest("a[data-orig-text]") === anchorEl
      ) {
        j++;
      }
      const rStart = span.start;
      const last = spans[j - 1];
      const rEnd = last.start + last.node.data.length;
      if (rEnd > rStart) {
        hasRewritten = true;
        const lStart = legacyText.length;
        legacyText += origText;
        segments.push({
          lStart,
          lEnd: legacyText.length,
          rStart,
          rEnd,
          anchorEl,
        });
      }
      i = j;
      continue;
    }
    const lStart = legacyText.length;
    legacyText += span.node.data;
    segments.push({
      lStart,
      lEnd: legacyText.length,
      rStart: span.start,
      rEnd: span.start + span.node.data.length,
      anchorEl: null,
    });
    i++;
  }

  return { legacyText, segments, hasRewritten };
}

function mapLegacyMatchToRendered(
  segments: LegacySegment[],
  legacyTextLen: number,
  legacyMatch: ScoredAnchorRange,
): { start: number; end: number; scored: ScoredAnchorRange } | null {
  const mapOffset = (lPos: number, isEnd: boolean): number | null => {
    for (const seg of segments) {
      if (
        isEnd
          ? lPos > seg.lStart && lPos <= seg.lEnd
          : lPos >= seg.lStart && lPos < seg.lEnd
      ) {
        if (seg.anchorEl) return isEnd ? seg.rEnd : seg.rStart;
        return seg.rStart + (lPos - seg.lStart);
      }
    }
    if (isEnd && lPos === 0 && segments.length > 0) return segments[0].rStart;
    if (!isEnd && lPos === legacyTextLen && segments.length > 0) {
      return segments[segments.length - 1].rEnd;
    }
    return null;
  };

  const start = mapOffset(legacyMatch.start, false);
  const end = mapOffset(legacyMatch.end, true);
  if (start == null || end == null || end <= start) return null;
  return { start, end, scored: legacyMatch };
}

function preferLegacy(
  current: ScoredAnchorRange | null,
  legacy: ScoredAnchorRange | null,
): boolean {
  if (!legacy) return false;
  if (!current) return true;
  if (legacy.contextScore !== current.contextScore) {
    return legacy.contextScore > current.contextScore;
  }
  if (legacy.exactOffset !== current.exactOffset) {
    return legacy.exactOffset;
  }
  if (legacy.distance !== current.distance) {
    return legacy.distance < current.distance;
  }
  return false;
}

function resolveHighlightRange(
  spans: TextSpan[],
  text: string,
  anchor: HighlightAnchor,
): { start: number; end: number } | null {
  const currentMatch = findAnchorScored(text, anchor);
  const legacyResult = findLegacyRewrittenRange(spans, anchor);
  if (legacyResult && preferLegacy(currentMatch, legacyResult.scored)) {
    return { start: legacyResult.start, end: legacyResult.end };
  }
  return currentMatch
    ? { start: currentMatch.start, end: currentMatch.end }
    : null;
}

/** Fallback anchor resolver for legacy highlights created before `t.co` anchor
 *  labels were rewritten in `Reader.tsx` (`data-orig-text`). Reconstructs the
 *  pre-rewrite plain text, locates the legacy anchor, and maps its bounds back
 *  onto the rendered DOM spans. */
function findLegacyRewrittenRange(
  spans: TextSpan[],
  anchor: HighlightAnchor,
): { start: number; end: number; scored: ScoredAnchorRange } | null {
  const view = buildLegacyView(spans);
  if (!view.hasRewritten) return null;
  const legacyMatch = findAnchorScored(view.legacyText, anchor);
  if (!legacyMatch) return null;
  return mapLegacyMatchToRendered(
    view.segments,
    view.legacyText.length,
    legacyMatch,
  );
}

/**
 * Re-apply every stored highlight to a freshly rendered article body. Existing
 * marks are stripped first so this is idempotent. Returns the highlight ids
 * that could not be anchored (their quote is gone from the current text).
 */
export function applyHighlights(
  root: HTMLElement,
  highlights: Highlight[],
  formatMarkLabel?: (primary: Highlight, group: Highlight[]) => string,
): number[] {
  clearHighlights(root);

  // If any legacy highlight falls strictly inside a rewritten `t.co` anchor
  // (e.g. two separate sub-ranges within the same short URL), restore that
  // specific anchor to its original `t.co` text so each sub-range can wrap
  // accurately without claiming the entire rewritten link and orphaning peers.
  if (highlights.length > 0 && root.querySelector("a[data-orig-text]")) {
    const { spans, text } = collectTextSpans(root);
    const view = buildLegacyView(spans);
    if (view.hasRewritten) {
      const anchorsToRevert = new Set<HTMLElement>();
      // Anchors that a current-text highlight anchors into. Their expanded
      // text is still in use, so reverting them would orphan that highlight.
      const protectedAnchors = new Set<HTMLElement>();
      for (const hl of highlights) {
        const anchor: HighlightAnchor = {
          quote: hl.quote,
          prefix: hl.prefix,
          suffix: hl.suffix,
          textOffset: hl.textOffset,
        };
        const currentMatch = findAnchorScored(text, anchor);
        const legacyMatch = findAnchorScored(view.legacyText, anchor);
        if (currentMatch && !preferLegacy(currentMatch, legacyMatch)) {
          for (const seg of view.segments) {
            if (
              seg.anchorEl &&
              currentMatch.start < seg.rEnd &&
              currentMatch.end > seg.rStart
            ) {
              protectedAnchors.add(seg.anchorEl);
            }
          }
        }
        if (!legacyMatch || !preferLegacy(currentMatch, legacyMatch)) continue;
        for (const seg of view.segments) {
          if (
            seg.anchorEl &&
            legacyMatch.start < seg.lEnd &&
            legacyMatch.end > seg.lStart &&
            (legacyMatch.start > seg.lStart || legacyMatch.end < seg.lEnd)
          ) {
            anchorsToRevert.add(seg.anchorEl);
          }
        }
      }
      for (const anchorEl of anchorsToRevert) {
        // A highlight on the expanded destination still needs the rewritten
        // text; keep it and let the legacy match cover the whole anchor.
        if (protectedAnchors.has(anchorEl)) continue;
        const origText = anchorEl.getAttribute("data-orig-text");
        if (origText !== null) {
          anchorEl.setAttribute(
            "data-expanded-text",
            anchorEl.textContent ?? "",
          );
          anchorEl.textContent = origText;
        }
      }
    }
  }

  const anchorOf = (hl: Highlight): HighlightAnchor => ({
    quote: hl.quote,
    prefix: hl.prefix,
    suffix: hl.suffix,
    textOffset: hl.textOffset,
  });
  // Resolve every range once up front and wrap narrower ranges first. Text
  // inside an existing <mark> is skipped, so a wide mark applied first would
  // hide the text a narrower overlapping mark needs — e.g. a legacy short-link
  // highlight expanded to the whole anchor plus a new highlight on part of the
  // expanded URL. Both stay visible when the inner one lands first.
  const initialLen = new Map<number, number>();
  // Highlights whose resolved range is identical — a legacy short-link
  // highlight expanded to the whole anchor plus a new highlight on the whole
  // expanded URL — map to the same characters. Wrapping them separately would
  // leave the later one with no unmarked text and silently orphan it, so group
  // them and wrap each group once with every id recorded on the mark.
  const rangeKeys = new Map<number, string | null>();
  const { spans: initialSpans, text: initialText } = collectTextSpans(root);
  for (const hl of highlights) {
    const range = resolveHighlightRange(
      initialSpans,
      initialText,
      anchorOf(hl),
    );
    initialLen.set(
      hl.id,
      range ? range.end - range.start : Number.POSITIVE_INFINITY,
    );
    rangeKeys.set(hl.id, range ? `${range.start}:${range.end}` : null);
  }
  const groups = new Map<string, Highlight[]>();
  const unresolved: Highlight[] = [];
  for (const hl of highlights) {
    const key = rangeKeys.get(hl.id);
    if (key == null) {
      unresolved.push(hl);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(hl);
    else groups.set(key, [hl]);
  }
  const orderedKeys = [...groups.keys()].sort((x, y) => {
    const gx = groups.get(x)!;
    const gy = groups.get(y)!;
    const dx = initialLen.get(gx[0].id) ?? Number.POSITIVE_INFINITY;
    const dy = initialLen.get(gy[0].id) ?? Number.POSITIVE_INFINITY;
    if (dx !== dy) return dx - dy;
    return (
      Math.min(...gx.map((h) => h.textOffset)) -
      Math.min(...gy.map((h) => h.textOffset))
    );
  });

  const wrapResolvedGroup = (group: Highlight[]): void => {
    const { spans, text } = collectTextSpans(root);
    const resolvedByRange = new Map<
      string,
      { start: number; end: number; members: Highlight[] }
    >();
    // Re-resolve every member rather than dropping the whole group when
    // `group[0]` fails (e.g. a sibling mark claimed part of an expanded URL
    // while a legacy `t.co` member in the same group still re-anchors).
    for (const hl of group) {
      const range = resolveHighlightRange(spans, text, anchorOf(hl));
      if (!range) {
        orphaned.push(hl.id);
        continue;
      }
      const rKey = `${range.start}:${range.end}`;
      const bucket = resolvedByRange.get(rKey);
      if (bucket) bucket.members.push(hl);
      else
        resolvedByRange.set(rKey, {
          start: range.start,
          end: range.end,
          members: [hl],
        });
    }
    if (resolvedByRange.size === 0) return;
    if (resolvedByRange.size === 1) {
      const [only] = resolvedByRange.values();
      wrapRange(spans, only.start, only.end, only.members, formatMarkLabel);
      return;
    }
    const orderedBuckets = [...resolvedByRange.values()].sort((a, b) => {
      const da = a.end - a.start;
      const db = b.end - b.start;
      if (da !== db) return da - db;
      return (
        Math.min(...a.members.map((h) => h.textOffset)) -
        Math.min(...b.members.map((h) => h.textOffset))
      );
    });
    for (const bucket of orderedBuckets) {
      // Recurse per bucket so each wrap always uses freshly collected spans.
      wrapResolvedGroup(bucket.members);
    }
  };

  const orphaned: number[] = unresolved.map((hl) => hl.id);
  // Each wrap mutates the DOM, so re-collect spans per group.
  for (const key of orderedKeys) {
    wrapResolvedGroup(groups.get(key)!);
  }
  return orphaned;
}

/** Remove every highlight <mark>, leaving the body text intact. */
export function clearHighlights(root: HTMLElement): void {
  root.querySelectorAll("mark[data-hl]").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize(); // re-merge the split text nodes
  });
  root.querySelectorAll("a[data-expanded-text]").forEach((el) => {
    const expanded = el.getAttribute("data-expanded-text");
    if (expanded !== null) el.textContent = expanded;
    el.removeAttribute("data-expanded-text");
  });
}

/**
 * Map a DOM point (`container`, `offset`) to an offset within the plain text
 * that `collectTextSpans` produces. `atEnd` decides the fallback when the
 * point lands inside a skipped <mark> or past every span: an unresolved start
 * snaps forward (0 or the next span's start), an unresolved end snaps to the
 * tail of the text — so a range that brackets a <mark> still yields a sane,
 * mark-free slice.
 */
function pointToOffset(
  spans: TextSpan[],
  container: Node,
  offset: number,
  atEnd: boolean,
): number {
  for (const span of spans) {
    if (span.node === container) {
      // Common case: the point sits inside this collected text node.
      return span.start + Math.min(offset, span.node.data.length);
    }
  }
  // The point is not inside a collected node (an element boundary, or inside
  // a skipped <mark>). Use document order to place it relative to the spans.
  for (const span of spans) {
    const pos = container.compareDocumentPosition(span.node);
    // The span follows the point — the point falls at this span's start.
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return span.start;
  }
  const last = spans[spans.length - 1];
  return atEnd && last ? last.start + last.node.data.length : 0;
}

/**
 * Describe the current text selection inside `root` as a highlight anchor:
 * its quoted text and plain-text offset. Returns `null` when the selection is
 * empty or falls outside the article body.
 *
 * Both the offset *and* the quote are taken from the same plain text
 * `plainText` / `applyHighlights` use — i.e. text inside existing <mark>
 * elements is skipped. Using `Range.toString()` for the quote would instead
 * include marked text, so a selection that brackets an existing highlight
 * would store a quote that is not a substring of the anchoring basis and could
 * never be re-anchored on reopen.
 */
export function selectionAnchor(
  root: HTMLElement,
): { quote: string; textOffset: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  // Resolve both ends of the selection against the mark-free plain text, then
  // slice the quote out of that same basis — so the quote, the offset and the
  // text `findAnchor` searches all agree even across an existing highlight.
  const { spans, text } = collectTextSpans(root);
  const textOffset = pointToOffset(
    spans,
    range.startContainer,
    range.startOffset,
    false,
  );
  const endOffset = pointToOffset(
    spans,
    range.endContainer,
    range.endOffset,
    true,
  );
  const quote = text.slice(textOffset, Math.max(textOffset, endOffset));
  if (!quote.trim()) return null;

  return { quote, textOffset };
}
