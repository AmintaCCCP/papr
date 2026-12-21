import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { registerOverlayEscape } from "../lib/overlay";
import { formatTimestamp } from "../lib/podcast";
import { clampAxis } from "../lib/viewport";
import { type AudioTrack, usePlayer } from "../player";
import { useUi } from "../store";
import Icon from "./Icon";

interface Props {
  containerRef: React.RefObject<HTMLElement | null>;
  articleId: number;
  articleTitle: string;
  audioTrack: AudioTrack | null;
  /** Optional resolver mapping a DOM node inside the container to a timestamp in seconds. */
  resolveTimestamp?: (node: Node) => number | null;
}

interface SelectionState {
  text: string;
  top: number;
  anchorX: number;
  timestampSec: number | null;
}

/**
 * Default timestamp resolver: checks enclosing `[data-cue-start]` or nearest
 * preceding `button[data-podcast-start]` inside the container.
 */
function defaultResolveTimestamp(
  node: Node,
  container: HTMLElement,
): number | null {
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  if (!el) return null;

  const cueHost = el.closest("[data-cue-start]");
  if (cueHost && container.contains(cueHost)) {
    const raw = cueHost.getAttribute("data-cue-start");
    const parsed = raw !== null ? Number(raw) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }

  // Look inside the same paragraph/block for an inline timestamp button.
  const block = el.closest("p, li, blockquote, div");
  if (block && container.contains(block)) {
    const tsBtn = block.querySelector("button[data-podcast-start]");
    const raw = tsBtn?.getAttribute("data-podcast-start");
    const parsed = raw != null ? Number(raw) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }

  // Fallback: last timestamp button preceding the selection in document order.
  const allBtns = Array.from(
    container.querySelectorAll("button[data-podcast-start]"),
  );
  let best: number | null = null;
  for (const btn of allBtns) {
    const pos = btn.compareDocumentPosition(node);
    if (
      pos & Node.DOCUMENT_POSITION_FOLLOWING ||
      pos & Node.DOCUMENT_POSITION_CONTAINED_BY
    ) {
      const raw = btn.getAttribute("data-podcast-start");
      const parsed = raw != null ? Number(raw) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0) best = parsed;
    }
  }
  return best;
}

/**
 * Floating Editorial Quiet study toolbar shown when the user selects text
 * inside the Podcast Transcript or Deep Read view. Offers AI Explain,
 * AI Translate, and Replay Audio Cue actions without interfering with copy.
 */
export default function PodcastSelectionBar({
  containerRef,
  articleId,
  articleTitle,
  audioTrack,
  resolveTimestamp,
}: Props) {
  const { t } = useTranslation();
  const playAndSeek = usePlayer((s) => s.playAndSeek);
  const seekTo = usePlayer((s) => s.seekTo);
  const askAiWithSelectionPrompt = useUi((s) => s.askAiWithSelectionPrompt);
  const [sel, setSel] = useState<SelectionState | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [clampedLeft, setClampedLeft] = useState(8);

  const updateSelection = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      setSel(null);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setSel(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setSel(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (
      !container.contains(range.commonAncestorContainer) &&
      !container.contains(range.startContainer)
    ) {
      setSel(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const top = Math.max(8, rect.top - containerRect.top - 42);
    const anchorX = rect.left - containerRect.left + rect.width / 2;
    const timestampSec = resolveTimestamp
      ? resolveTimestamp(range.startContainer)
      : defaultResolveTimestamp(range.startContainer, container);

    setSel({ text, top, anchorX, timestampSec });
  }, [containerRef, resolveTimestamp]);

  useLayoutEffect(() => {
    if (!sel) return;
    const bar = barRef.current;
    const container = containerRef.current;
    if (!bar || !container) return;
    const barWidth = bar.getBoundingClientRect().width || bar.offsetWidth;
    const containerWidth =
      container.clientWidth || container.getBoundingClientRect().width;
    setClampedLeft(
      clampAxis(sel.anchorX - barWidth / 2, barWidth, containerWidth, 8),
    );
  }, [sel, containerRef]);

  const isOpen = sel !== null;
  useEffect(() => {
    if (!isOpen) return;
    return registerOverlayEscape(() => setSel(null));
  }, [isOpen]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let timer: number | null = null;
    const onMouseUp = () => {
      if (timer !== null) window.clearTimeout(timer);
      // Defer a tick so the browser finalizes selection range.
      timer = window.setTimeout(() => {
        timer = null;
        updateSelection();
      }, 0);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey) updateSelection();
    };
    const onSelectionChange = () => {
      const s = window.getSelection();
      if (!s || s.isCollapsed || !s.toString().trim()) {
        setSel(null);
      }
    };
    container.addEventListener("mouseup", onMouseUp);
    container.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [containerRef, updateSelection]);

  if (!sel) return null;

  const clearSelection = () => {
    window.getSelection()?.removeAllRanges();
    setSel(null);
  };

  const handleExplain = () => {
    askAiWithSelectionPrompt(
      articleId,
      articleTitle,
      sel.text,
      t("reader.podcastExplainPrompt"),
    );
    clearSelection();
  };

  const handleTranslate = () => {
    askAiWithSelectionPrompt(
      articleId,
      articleTitle,
      sel.text,
      t("reader.podcastTranslatePrompt"),
    );
    clearSelection();
  };

  const handleReplay = () => {
    if (sel.timestampSec === null) return;
    if (audioTrack) {
      playAndSeek(audioTrack, sel.timestampSec);
    } else {
      seekTo(sel.timestampSec);
    }
    clearSelection();
  };

  return (
    <div
      ref={barRef}
      className="podcast-selection-bar"
      data-papr-overlay="popover"
      role="toolbar"
      aria-label={t("reader.podcastSelectionActions")}
      style={{ top: sel.top, left: clampedLeft }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="podcast-selection-btn"
        onClick={handleExplain}
      >
        <Icon name="sparkle" size={12} />
        <span>{t("reader.podcastExplainSelection")}</span>
      </button>
      <button
        type="button"
        className="podcast-selection-btn"
        onClick={handleTranslate}
      >
        <Icon name="globe" size={12} />
        <span>{t("reader.podcastTranslateSelection")}</span>
      </button>
      {sel.timestampSec !== null && (
        <button
          type="button"
          className="podcast-selection-btn"
          onClick={handleReplay}
        >
          <Icon name="play" size={12} />
          <span>
            {t("reader.podcastReplayCue", {
              time: formatTimestamp(sel.timestampSec),
            })}
          </span>
        </button>
      )}
    </div>
  );
}
