import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import {
  applyReaderFindHighlights,
  clearReaderFindHighlights,
  findTextMatchesInContainer,
  scrollReaderFindMatchIntoView,
  setActiveDomFindMark,
} from "../lib/readerFind";
import { getReaderFindCopy } from "../lib/readerFindI18n";
import Icon from "./Icon";
import "./ReaderFindBar.css";

const DEBOUNCE_MS = 120;

export interface ReaderFindBarProps {
  query: string;
  onQueryChange: (next: string) => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: () => void;
  focusTrigger: number;
  bodyRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Changes whenever article content/view/translation/extraction changes so
   *  highlights re-scan automatically. */
  contentRevision: string;
  language?: string;
  onClose: () => void;
}

export default function ReaderFindBar({
  query,
  onQueryChange,
  caseSensitive,
  onToggleCaseSensitive,
  focusTrigger,
  bodyRef,
  scrollRef,
  contentRevision,
  language,
  onClose,
}: ReaderFindBarProps) {
  const copy = getReaderFindCopy(language);
  const inputRef = useRef<HTMLInputElement>(null);
  const matchesRef = useRef<Range[]>([]);
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);

  // Debounce live typing by 120ms; clear immediately when emptied.
  useEffect(() => {
    if (!query) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  // Focus & select input whenever opened or re-invoked via Mod+F.
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusTrigger intentionally re-triggers focus/select
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusTrigger]);

  // Scan visible text nodes & apply highlights whenever query, case mode, or
  // rendered article content changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: contentRevision triggers rescan when article HTML/translation changes
  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) {
      matchesRef.current = [];
      setMatchCount(0);
      setActiveIndex(0);
      return;
    }
    clearReaderFindHighlights(bodyEl);
    if (!debouncedQuery) {
      matchesRef.current = [];
      setMatchCount(0);
      setActiveIndex(0);
      return;
    }
    const found = findTextMatchesInContainer(
      bodyEl,
      debouncedQuery,
      caseSensitive,
    );
    matchesRef.current = found;
    setMatchCount(found.length);
    if (found.length === 0) {
      setActiveIndex(0);
      return;
    }
    const nextIdx = 0;
    setActiveIndex(nextIdx);
    const applied = applyReaderFindHighlights(bodyEl, found, nextIdx);
    scrollReaderFindMatchIntoView(
      scrollRef.current,
      applied.activeElement ?? found[nextIdx],
    );
  }, [debouncedQuery, caseSensitive, contentRevision, bodyRef, scrollRef]);

  // Ensure highlights are cleanly removed on unmount.
  useEffect(() => {
    const bodyEl = bodyRef.current;
    return () => {
      clearReaderFindHighlights(bodyEl);
    };
  }, [bodyRef]);

  const jumpTo = useCallback(
    (delta: 1 | -1) => {
      const bodyEl = bodyRef.current;
      if (!bodyEl) return;
      // If a query was just typed before debounce settled, scan immediately.
      let ranges = matchesRef.current;
      if (query && query !== debouncedQuery) {
        clearReaderFindHighlights(bodyEl);
        ranges = findTextMatchesInContainer(bodyEl, query, caseSensitive);
        matchesRef.current = ranges;
        setMatchCount(ranges.length);
        setDebouncedQuery(query);
      }
      if (ranges.length === 0) return;

      // In DOM-mark fallback mode, update the active mark in place without
      // unwrapping/rewrapping text nodes.
      const nextIdx = (activeIndex + delta + ranges.length) % ranges.length;
      setActiveIndex(nextIdx);
      if (bodyEl.querySelector('mark[data-reader-find="1"]')) {
        const activeEl = setActiveDomFindMark(bodyEl, nextIdx);
        scrollReaderFindMatchIntoView(scrollRef.current, activeEl);
        return;
      }

      const applied = applyReaderFindHighlights(bodyEl, ranges, nextIdx);
      scrollReaderFindMatchIntoView(
        scrollRef.current,
        applied.activeElement ?? ranges[nextIdx],
      );
    },
    [activeIndex, bodyRef, caseSensitive, debouncedQuery, query, scrollRef],
  );

  const handleClose = useCallback(() => {
    clearReaderFindHighlights(bodyRef.current);
    onClose();
  }, [bodyRef, onClose]);

  const handleBarKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handleClose();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      jumpTo(e.shiftKey ? -1 : 1);
      return;
    }
    // Keep single-key reader/app shortcuts (J, K, F, S, B, etc.) from firing
    // while focus is on any control inside the find bar.
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      e.stopPropagation();
    }
  };

  const displayCurrent = matchCount > 0 ? activeIndex + 1 : 0;

  return (
    <div className="reader-find-anchor">
      <section
        className="reader-find-bar"
        aria-label={copy.barAriaLabel}
        data-testid="reader-find-bar"
        onKeyDown={handleBarKeyDown}
      >
        <span className="reader-find-icon" aria-hidden="true">
          <Icon name="search" size={14} />
        </span>
        <input
          ref={inputRef}
          type="text"
          className="reader-find-input"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={copy.inputPlaceholder}
          aria-label={copy.inputAriaLabel}
          data-testid="reader-find-input"
          {...NO_AUTOCORRECT}
        />
        <output
          className={`reader-find-count${matchCount === 0 ? " is-empty" : ""}`}
          aria-live="polite"
          aria-label={copy.matchStatus(displayCurrent, matchCount)}
          data-testid="reader-find-count"
        >
          {displayCurrent}/{matchCount}
        </output>
        <span className="reader-find-sep" aria-hidden="true" />
        <button
          type="button"
          className={`reader-find-btn${caseSensitive ? " is-active" : ""}`}
          aria-pressed={caseSensitive}
          aria-label={copy.caseSensitiveLabel}
          title={copy.caseSensitiveLabel}
          data-testid="reader-find-case"
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>
        <button
          type="button"
          className="reader-find-btn"
          disabled={matchCount === 0}
          aria-label={copy.prevMatch}
          title={copy.prevMatch}
          data-testid="reader-find-prev"
          onClick={() => jumpTo(-1)}
        >
          <Icon name="arrow-up" size={13} />
        </button>
        <button
          type="button"
          className="reader-find-btn"
          disabled={matchCount === 0}
          aria-label={copy.nextMatch}
          title={copy.nextMatch}
          data-testid="reader-find-next"
          onClick={() => jumpTo(1)}
        >
          <Icon name="arrow-down" size={13} />
        </button>
        <button
          type="button"
          className="reader-find-btn"
          aria-label={copy.closeFind}
          title={copy.closeFind}
          data-testid="reader-find-close"
          onClick={handleClose}
        >
          <Icon name="x" size={13} />
        </button>
      </section>
    </div>
  );
}
