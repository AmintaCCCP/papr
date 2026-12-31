import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type Key,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  buildTranscriptPrintDocument,
  exportDocumentAsPdf,
  formatTranscriptMarkdown,
  safeFileStem,
} from "../lib/exportDocument";
import { formatBytesCompact } from "../lib/formatBytes";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { normalizeBcp47Lang } from "../lib/lang";
import {
  extractTranslatedCueText,
  findActiveCueIndex,
  formatTimestamp,
} from "../lib/podcast";
import { asrStageLabelKey, formatElapsed } from "../lib/podcastAsr";
import { saveTextFile } from "../lib/save";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { type AudioTrack, usePlayer } from "../player";
import type { ReaderTranslationMode } from "../store";
import { reportError, toast } from "../toast";
import type {
  PodcastAsrLocalEngine,
  PodcastAsrProgressEvent,
  PodcastTranscriptCue,
} from "../types";
import Icon from "./Icon";
import PodcastSelectionBar from "./PodcastSelectionBar";

const SEARCH_DEBOUNCE_MS = 150;
const FALLBACK_PAGE_SIZE = 24;
const ROW_GAP_PX = 4;

interface Props {
  articleId: number;
  articleTitle?: string;
  cues: PodcastTranscriptCue[];
  audioTrack: AudioTrack | null;
  translationMode: ReaderTranslationMode;
  translatedBlocks: Record<string, string>;
  /** Target language code for translated/bilingual cues (normalized to BCP 47). */
  translatedLang?: string | null;
  translating?: boolean;
  translationProgress?: { done: number; total: number } | null;
  onSelectTranslationMode?: (mode: ReaderTranslationMode) => void;
  onTranslateTranscript?: () => void;
  autoFollowDefault?: boolean;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  /** True when the episode has an official `<podcast:transcript>` URL in RSS. */
  hasOfficialTranscript?: boolean;
  /** Load official `<podcast:transcript>` when present. */
  onLoadOfficialTranscript?: () => void;
  loadingOfficialTranscript?: boolean;
  /** Error message from the most recent failed official transcript fetch. */
  officialTranscriptError?: string | null;
  /** Active ASR engine label shown in the fallback state (e.g. Local · TinyASR or Local · Qwen3-ASR 0.6B). */
  asrEngineLabel?: string;
  /** Active local ASR engine (`qwen3` | `tinyasr`) for stage labels and fallback copy. */
  asrLocalEngine?: PodcastAsrLocalEngine;
  /** True when the active ASR engine is missing required config or model packs. */
  asrNeedsConfig?: boolean;
  /** Optional custom warning message when `asrNeedsConfig` is true. */
  asrMissingConfigMessage?: string;
  /** True while audio transcription is currently running. */
  asrRunning?: boolean;
  /** Live stage/progress event emitted by the Rust ASR pipeline. */
  asrProgress?: PodcastAsrProgressEvent | null;
  /** Error message from the most recent failed ASR attempt. */
  asrError?: string | null;
  /** Start speech-to-text transcription for this episode. */
  onStartAsr?: () => void;
  /** Cancel the active speech-to-text run. */
  onCancelAsr?: () => void;
}

/** Highlight case-insensitive occurrences of `query` within `text`. */
function renderHighlightedText(
  text: string,
  query: string,
  isCurrentMatch: boolean,
) {
  const q = query.trim();
  if (!q) return text;
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let idx = lowerText.indexOf(lowerQ, cursor);
  let k = 0;
  while (idx !== -1) {
    if (idx > cursor) {
      parts.push(text.slice(cursor, idx));
    }
    parts.push(
      <mark
        key={k++}
        className={`podcast-search-hit${isCurrentMatch ? " current" : ""}`}
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    cursor = idx + q.length;
    idx = lowerText.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

interface PodcastCueRowProps {
  index: number;
  startSec: number;
  formattedTime: string;
  speaker: string | null;
  showSpeaker: boolean;
  text: string;
  translatedText: string;
  translatedLang?: string;
  translationMode: ReaderTranslationMode;
  isActive: boolean;
  isCurrentMatch: boolean;
  highlightQuery: string;
  jumpLabel: string;
  onCueClick: (startSec: number) => void;
  onSeekCue: (startSec: number) => void;
}

const PodcastCueRow = memo(function PodcastCueRow({
  index,
  startSec,
  formattedTime,
  speaker,
  showSpeaker,
  text,
  translatedText,
  translatedLang,
  translationMode,
  isActive,
  isCurrentMatch,
  highlightQuery,
  jumpLabel,
  onCueClick,
  onSeekCue,
}: PodcastCueRowProps) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: inner timestamp button provides keyboard access while paragraph click preserves text selection
    // biome-ignore lint/a11y/noStaticElementInteractions: paragraph click seeks while allowing drag text selection
    <div
      className={`podcast-cue-row${isActive ? " is-active" : ""}${isCurrentMatch ? " is-match" : ""}`}
      data-cue-index={index}
      data-cue-start={Math.floor(startSec)}
      onClick={() => onCueClick(startSec)}
    >
      <button
        type="button"
        className="podcast-cue-ts"
        onClick={(e) => {
          e.stopPropagation();
          onSeekCue(startSec);
        }}
        aria-label={jumpLabel}
      >
        {formattedTime}
      </button>
      <div className="podcast-cue-content">
        {showSpeaker && speaker && (
          <span className="podcast-speaker-badge">
            {renderHighlightedText(speaker, highlightQuery, isCurrentMatch)}
          </span>
        )}
        {translationMode === "translation" && translatedText ? (
          <p className="podcast-cue-text" lang={translatedLang}>
            {renderHighlightedText(
              translatedText,
              highlightQuery,
              isCurrentMatch,
            )}
          </p>
        ) : (
          <>
            <p className="podcast-cue-text">
              {renderHighlightedText(text, highlightQuery, isCurrentMatch)}
            </p>
            {translationMode === "bilingual" && translatedText && (
              <p className="podcast-cue-tr" lang={translatedLang}>
                {renderHighlightedText(
                  translatedText,
                  highlightQuery,
                  isCurrentMatch,
                )}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
});

/**
 * Interactive Listen-and-Read transcript view for podcast episodes.
 * Syncs active cue highlighting with `usePlayer` via a derived `activeIndex`
 * selector, virtualizes cue rows with `@tanstack/react-virtual`, supports
 * click-to-seek without breaking text selection, auto-scrolls with manual
 * scroll pause + "Back to playing" pill, speaker turn badges, debounced
 * in-transcript search across original and translated text, inline Original /
 * Bilingual / Translation-only subtitle toggle, and selection-based AI study
 * actions.
 */
export default function PodcastTranscriptView({
  articleId,
  articleTitle = "",
  cues,
  audioTrack,
  translationMode,
  translatedBlocks,
  translatedLang,
  translating = false,
  translationProgress = null,
  onSelectTranslationMode,
  onTranslateTranscript,
  autoFollowDefault = true,
  scrollContainerRef,
  hasOfficialTranscript = false,
  onLoadOfficialTranscript,
  loadingOfficialTranscript = false,
  officialTranscriptError = null,
  asrEngineLabel,
  asrLocalEngine,
  asrNeedsConfig = false,
  asrMissingConfigMessage,
  asrRunning = false,
  asrProgress = null,
  asrError = null,
  onStartAsr,
  onCancelAsr,
}: Props) {
  const { t } = useTranslation();
  const isThisEpisode = usePlayer(
    (s) => s.track?.kind === "audio" && s.track.articleId === articleId,
  );
  const playing = usePlayer((s) => s.playing);
  const activeIndex = usePlayer((s) =>
    s.track?.kind === "audio" && s.track.articleId === articleId
      ? findActiveCueIndex(cues, s.currentTime)
      : -1,
  );
  const playAndSeek = usePlayer((s) => s.playAndSeek);
  const seekTo = usePlayer((s) => s.seekTo);

  const [followPlaying, setFollowPlaying] = useState(autoFollowDefault);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);

  const shellRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastAutoScrollRef = useRef(0);
  const [scrollMargin, setScrollMargin] = useState(0);

  const normalizedTranslatedLang = useMemo(
    () => normalizeBcp47Lang(translatedLang),
    [translatedLang],
  );
  const showFollowPill = !followPlaying && isThisEpisode && activeIndex >= 0;

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.classList.toggle("has-podcast-follow", showFollowPill);
    return () => {
      el.classList.remove("has-podcast-follow");
    };
  }, [scrollContainerRef, showFollowPill]);

  useEffect(() => {
    setFollowPlaying(autoFollowDefault);
  }, [autoFollowDefault]);

  // Debounce search filtering by 150ms while keeping the input responsive and
  // clearing results immediately when the query becomes empty.
  useEffect(() => {
    if (!searchQuery.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Pre-extract clean translated cue text once per cue so rendering and search
  // both stay fast and never duplicate timestamp/speaker badges.
  const translatedTexts = useMemo(
    () =>
      cues.map((_, idx) =>
        extractTranslatedCueText(translatedBlocks[`b${idx}`]),
      ),
    [cues, translatedBlocks],
  );
  const hasTranslatedCues = useMemo(
    () => translatedTexts.some((txt) => txt.length > 0),
    [translatedTexts],
  );

  // Pre-format timestamps and pre-lowercase searchable fields once per cue list
  // / translation update so rows and search avoid repeated allocations.
  const preparedCues = useMemo(
    () =>
      cues.map((cue, idx) => {
        const prevSpeaker = idx > 0 ? cues[idx - 1].speaker : null;
        const formattedTime = formatTimestamp(cue.startSec);
        const translatedText = translatedTexts[idx] ?? "";
        return {
          formattedTime,
          showSpeaker: Boolean(cue.speaker && cue.speaker !== prevSpeaker),
          translatedText,
          lowerText: cue.text.toLowerCase(),
          lowerSpeaker: cue.speaker ? cue.speaker.toLowerCase() : "",
          lowerTr: translatedText ? translatedText.toLowerCase() : "",
        };
      }),
    [cues, translatedTexts],
  );

  const trimmedSearchInput = searchQuery.trim();
  const trimmedQuery = debouncedQuery.trim().toLowerCase();
  const isSearchSettled =
    trimmedSearchInput.length > 0 &&
    trimmedSearchInput === debouncedQuery.trim();
  const matchingCueIndices = useMemo(() => {
    if (!trimmedQuery) return [];
    const hits: number[] = [];
    for (let i = 0; i < preparedCues.length; i++) {
      const item = preparedCues[i];
      if (
        item.lowerText.includes(trimmedQuery) ||
        (item.lowerSpeaker && item.lowerSpeaker.includes(trimmedQuery)) ||
        (item.lowerTr && item.lowerTr.includes(trimmedQuery))
      ) {
        hits.push(i);
      }
    }
    return hits;
  }, [preparedCues, trimmedQuery]);

  const matchingCueSet = useMemo(
    () => (matchingCueIndices.length > 0 ? new Set(matchingCueIndices) : null),
    [matchingCueIndices],
  );

  const currentMatchCueIndex =
    matchingCueIndices.length > 0
      ? matchingCueIndices[matchCursor % matchingCueIndices.length]
      : -1;

  // Measure the list's offset inside Reader's shared scroll container so
  // `@tanstack/react-virtual` accounts for the episode header + toolbar above it.
  const hasCues = cues.length > 0;
  useLayoutEffect(() => {
    if (!hasCues) return;
    const listEl = listRef.current;
    const scroller = scrollContainerRef.current;
    if (!listEl || !scroller) return;
    const updateMargin = () => {
      const listRect = listEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const next = Math.max(
        0,
        Math.round(listRect.top - scrollerRect.top + scroller.scrollTop),
      );
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    updateMargin();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateMargin);
    const observed = new Set<Element>([scroller, listEl]);
    if (shellRef.current) observed.add(shellRef.current);
    const contentWrapper =
      shellRef.current?.closest(".article") ?? scroller.firstElementChild;
    if (contentWrapper) observed.add(contentWrapper);
    for (const el of observed) {
      ro.observe(el);
    }
    return () => ro.disconnect();
  }, [scrollContainerRef, hasCues]);

  const estimatedRowHeight = translationMode === "bilingual" ? 88 : 56;
  const virtualizer = useVirtualizer({
    count: cues.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => estimatedRowHeight,
    overscan: 8,
    scrollMargin,
    getItemKey: (index) => {
      const cue = cues[index];
      return cue ? `${index}-${cue.startSec}-${cue.endSec ?? ""}` : index;
    },
  });

  // Re-measure variable row heights when subtitle mode or translated blocks
  // change (e.g. toggling between Original and Bilingual mode).
  // biome-ignore lint/correctness/useExhaustiveDependencies: translatedBlocks changes row heights in bilingual/translation modes
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, translationMode, translatedBlocks]);

  // Pause auto-scroll if the user manually scrolls the reader pane.
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const onUserScroll = () => {
      if (Date.now() - lastAutoScrollRef.current < 650) return;
      setFollowPlaying(false);
    };
    scroller.addEventListener("wheel", onUserScroll, { passive: true });
    scroller.addEventListener("touchmove", onUserScroll, { passive: true });
    return () => {
      scroller.removeEventListener("wheel", onUserScroll);
      scroller.removeEventListener("touchmove", onUserScroll);
    };
  }, [scrollContainerRef]);

  const scrollToCueIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= cues.length) return;
      lastAutoScrollRef.current = Date.now();
      virtualizer.scrollToIndex(index, {
        align: "center",
        behavior: "smooth",
      });
    },
    [cues.length, virtualizer],
  );

  // Auto-scroll active cue into view while playing and following.
  useEffect(() => {
    if (!followPlaying || !isThisEpisode || !playing || activeIndex < 0) return;
    scrollToCueIndex(activeIndex);
  }, [followPlaying, isThisEpisode, playing, activeIndex, scrollToCueIndex]);

  // Scroll to active search hit when navigating search results, pausing
  // auto-follow so active playback does not yank the viewport back.
  useEffect(() => {
    if (currentMatchCueIndex < 0) return;
    setFollowPlaying(false);
    scrollToCueIndex(currentMatchCueIndex);
  }, [currentMatchCueIndex, scrollToCueIndex]);

  const seekToCue = useCallback(
    (startSec: number) => {
      if (audioTrack) {
        playAndSeek(audioTrack, startSec);
      } else {
        seekTo(startSec);
      }
    },
    [audioTrack, playAndSeek, seekTo],
  );

  const handleCueClick = useCallback(
    (startSec: number) => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        return;
      }
      seekToCue(startSec);
    },
    [seekToCue],
  );

  const handleResumeFollow = () => {
    setFollowPlaying(true);
    if (activeIndex >= 0) {
      scrollToCueIndex(activeIndex);
    }
  };

  const stepMatch = (delta: number) => {
    if (matchingCueIndices.length === 0) return;
    setFollowPlaying(false);
    setMatchCursor(
      (prev) =>
        (prev + delta + matchingCueIndices.length) % matchingCueIndices.length,
    );
  };

  const exportingRef = useRef(false);

  const handleExportTranscriptMarkdown = () => {
    if (cues.length === 0 || exportingRef.current) return;
    exportingRef.current = true;
    const md = formatTranscriptMarkdown(
      articleTitle,
      cues,
      translatedTexts,
      translationMode,
    );
    const stem = safeFileStem(articleTitle, "transcript");
    void saveTextFile(md, `${stem}-transcript.md`, "Markdown", ["md"])
      .then(
        (saved) => {
          if (saved) toast.show(t("reader.podcastExported"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingRef.current = false;
      });
  };

  const handleExportTranscriptPdf = () => {
    if (cues.length === 0 || exportingRef.current) return;
    exportingRef.current = true;
    const doc = buildTranscriptPrintDocument(
      articleTitle,
      cues,
      translatedTexts,
      translationMode,
      t("reader.podcastTabTranscript"),
    );
    void exportDocumentAsPdf(doc)
      .then(
        (status) => {
          if (status === "saved") toast.show(t("export.pdfSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingRef.current = false;
      });
  };

  if (cues.length === 0) {
    const pct = Math.round(
      Math.max(0, Math.min(1, asrProgress?.progress ?? 0)) * 100,
    );
    const hasBytes =
      typeof asrProgress?.downloadedBytes === "number" &&
      asrProgress.downloadedBytes > 0;
    const bytesSummary = hasBytes
      ? asrProgress?.totalBytes
        ? `${formatBytesCompact(asrProgress.downloadedBytes ?? 0)} / ${formatBytesCompact(asrProgress.totalBytes)}`
        : formatBytesCompact(asrProgress?.downloadedBytes ?? 0)
      : null;

    const showOfficialFallback =
      hasOfficialTranscript && Boolean(officialTranscriptError || asrError);

    return (
      <div className="podcast-transcript-shell" ref={shellRef}>
        <div className="podcast-asr-empty">
          <div className="podcast-asr-empty-head">
            <span className="podcast-asr-badge">
              <Icon name="headphones" size={13} />
              <span>
                {hasOfficialTranscript && !asrRunning
                  ? t("reader.podcastOfficialTranscript")
                  : (asrEngineLabel ??
                    (asrLocalEngine === "tinyasr"
                      ? t("reader.podcastAsrEngineLocalTinyAsr")
                      : t("reader.podcastAsrEngineLocal")))}
              </span>
            </span>
          </div>

          <h3 className="podcast-asr-title">
            {hasOfficialTranscript
              ? t("reader.podcastLoadTranscript")
              : t("reader.podcastAsrFallbackTitle")}
          </h3>
          <p className="podcast-asr-desc">
            {hasOfficialTranscript
              ? t("reader.podcastOfficialTranscriptDesc")
              : t("reader.podcastAsrFallbackDesc")}
          </p>

          {asrRunning ? (
            <div className="podcast-asr-progress-box" aria-live="polite">
              <div className="podcast-asr-progress-meta">
                <span className="podcast-asr-stage">
                  {t(
                    asrStageLabelKey(
                      asrProgress?.stage ?? "transcribing",
                      asrLocalEngine,
                    ),
                  )}
                </span>
                <span className="podcast-asr-stats">
                  {bytesSummary ? `${bytesSummary} · ` : ""}
                  {pct > 0 ? `${pct}% · ` : ""}
                  {formatElapsed(asrProgress?.elapsedSecs ?? 0)}
                </span>
              </div>
              <div
                className="podcast-asr-progress-track"
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="podcast-asr-progress-fill"
                  style={{ width: `${Math.max(pct, 4)}%` }}
                />
              </div>
              <div className="podcast-asr-actions">
                <button
                  type="button"
                  className="podcast-asr-btn secondary"
                  onClick={onCancelAsr}
                >
                  {t("reader.podcastAsrCancel")}
                </button>
              </div>
            </div>
          ) : hasOfficialTranscript &&
            onLoadOfficialTranscript &&
            !showOfficialFallback ? (
            <div className="podcast-asr-actions">
              <button
                type="button"
                className="podcast-asr-btn primary"
                disabled={loadingOfficialTranscript}
                aria-busy={loadingOfficialTranscript || undefined}
                onClick={onLoadOfficialTranscript}
              >
                <Icon name="text" size={14} />
                <span>
                  {loadingOfficialTranscript
                    ? t("reader.podcastLoadingTranscript")
                    : t("reader.podcastLoadTranscript")}
                </span>
              </button>
            </div>
          ) : (
            <>
              {officialTranscriptError && (
                <p className="podcast-asr-error" role="alert">
                  {officialTranscriptError}
                </p>
              )}
              {asrNeedsConfig && (
                <p className="podcast-asr-warn">
                  {asrMissingConfigMessage ??
                    t("reader.podcastAsrMissingConfig")}
                </p>
              )}
              {asrError && (
                <p className="podcast-asr-error" role="alert">
                  {asrError}
                </p>
              )}
              <div className="podcast-asr-actions">
                {onStartAsr && !asrNeedsConfig && (
                  <button
                    type="button"
                    className="podcast-asr-btn primary"
                    onClick={onStartAsr}
                  >
                    <Icon name="sparkle" size={14} />
                    <span>{t("reader.podcastAsrTranscribe")}</span>
                  </button>
                )}
                {showOfficialFallback && onLoadOfficialTranscript && (
                  <button
                    type="button"
                    className="podcast-asr-btn secondary"
                    disabled={loadingOfficialTranscript}
                    aria-busy={loadingOfficialTranscript || undefined}
                    onClick={onLoadOfficialTranscript}
                  >
                    <Icon name="refresh" size={13} />
                    <span>
                      {loadingOfficialTranscript
                        ? t("reader.podcastLoadingTranscript")
                        : t("common.retry")}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={`podcast-asr-btn ${asrNeedsConfig ? "primary" : "secondary"}`}
                  onClick={() => dispatchOpenSettings("podcast")}
                >
                  <Icon name="settings" size={13} />
                  <span>{t("reader.podcastAsrOpenSettings")}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // The window is empty until the scroll container has been measured (the
  // first frame, and any environment without layout such as jsdom). Render a
  // first page at estimated offsets so the transcript is never blank.
  const measured = virtualizer.getVirtualItems();
  let renderItems: { index: number; start: number; key: Key }[];
  if (measured.length > 0) {
    renderItems = measured.map((vi) => ({
      index: vi.index,
      start: vi.start - scrollMargin,
      key: vi.key,
    }));
  } else {
    renderItems = cues.slice(0, FALLBACK_PAGE_SIZE).map((cue, index) => ({
      index,
      start: index * estimatedRowHeight,
      key: `${index}-${cue.startSec}-${cue.endSec ?? ""}`,
    }));
  }
  const totalHeight =
    measured.length > 0
      ? virtualizer.getTotalSize()
      : cues.length * estimatedRowHeight;

  return (
    <div className="podcast-transcript-shell" ref={shellRef}>
      <div className="podcast-transcript-toolbar">
        <div className="podcast-transcript-search">
          <Icon name="search" size={13} />
          <input
            type="search"
            className="podcast-transcript-search-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setMatchCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (isSearchSettled) {
                  stepMatch(e.shiftKey ? -1 : 1);
                }
              }
            }}
            placeholder={t("reader.podcastTranscriptSearch")}
            aria-label={t("reader.podcastTranscriptSearch")}
            {...NO_AUTOCORRECT}
          />
          {searchQuery && (
            <>
              {isSearchSettled && (
                <span className="podcast-transcript-search-count">
                  {matchingCueIndices.length > 0
                    ? `${(matchCursor % matchingCueIndices.length) + 1}/${matchingCueIndices.length}`
                    : "0/0"}
                </span>
              )}
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => stepMatch(-1)}
                disabled={!isSearchSettled || matchingCueIndices.length === 0}
                aria-label={t("reader.podcastSearchPrev")}
                title={t("reader.podcastSearchPrev")}
              >
                <Icon name="arrow-up" size={12} />
              </button>
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => stepMatch(1)}
                disabled={!isSearchSettled || matchingCueIndices.length === 0}
                aria-label={t("reader.podcastSearchNext")}
                title={t("reader.podcastSearchNext")}
              >
                <Icon name="arrow-down" size={12} />
              </button>
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => {
                  setSearchQuery("");
                  setDebouncedQuery("");
                }}
                aria-label={t("common.clear")}
                title={t("common.clear")}
              >
                <Icon name="x" size={12} />
              </button>
            </>
          )}
        </div>

        {(onSelectTranslationMode || onTranslateTranscript) && (
          <div className="podcast-subtitle-controls">
            {onSelectTranslationMode && (
              // biome-ignore lint/a11y/useSemanticElements: segmented toggle group matches existing Reader tr-toggle pattern
              <div
                className="podcast-subtitle-seg"
                role="group"
                aria-label={t("reader.podcastSubtitleMode")}
              >
                {(["original", "bilingual", "translation"] as const).map(
                  (mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={translationMode === mode ? "on" : ""}
                      aria-pressed={translationMode === mode}
                      onClick={() => onSelectTranslationMode(mode)}
                    >
                      {mode === "original"
                        ? t("reader.original")
                        : mode === "bilingual"
                          ? t("reader.bilingual")
                          : t("reader.translation")}
                    </button>
                  ),
                )}
              </div>
            )}
            {!hasTranslatedCues && !translating && (
              <button
                type="button"
                className="podcast-translate-btn"
                onClick={() => {
                  if (onTranslateTranscript) {
                    onTranslateTranscript();
                  } else if (onSelectTranslationMode) {
                    onSelectTranslationMode(
                      translationMode === "translation"
                        ? "translation"
                        : "bilingual",
                    );
                  }
                }}
              >
                <Icon name="globe" size={12} />
                <span>{t("reader.podcastTranslateTranscript")}</span>
              </button>
            )}
            {translating && (
              <span className="podcast-subtitle-progress">
                {t("reader.translating")}
                {translationProgress &&
                  translationProgress.total > 0 &&
                  ` ${translationProgress.done}/${translationProgress.total}`}
              </span>
            )}
          </div>
        )}
        <div className="podcast-transcript-export">
          <button
            type="button"
            className="podcast-study-action-btn"
            onClick={handleExportTranscriptMarkdown}
            title={t("export.exportMarkdown")}
            aria-label={t("export.exportMarkdown")}
          >
            <Icon name="download" size={12} />
            <span>{t("export.exportMarkdown")}</span>
          </button>
          <button
            type="button"
            className="podcast-study-action-btn"
            onClick={handleExportTranscriptPdf}
            title={t("export.exportPdf")}
            aria-label={t("export.exportPdf")}
          >
            <Icon name="printer" size={12} />
            <span>{t("export.exportPdf")}</span>
          </button>
        </div>
      </div>

      <div className="podcast-transcript-list" ref={listRef}>
        <div
          style={{
            height: totalHeight,
            position: "relative",
            width: "100%",
          }}
        >
          {renderItems.map((vi) => {
            const cue = cues[vi.index];
            const prepared = preparedCues[vi.index];
            if (!cue || !prepared) return null;
            const isActive = vi.index === activeIndex;
            const isCurrentMatch = vi.index === currentMatchCueIndex;
            const highlightQuery = matchingCueSet?.has(vi.index)
              ? debouncedQuery
              : "";

            return (
              <div
                key={vi.key}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  paddingBottom: ROW_GAP_PX,
                  transform: `translateY(${vi.start}px)`,
                }}
              >
                <PodcastCueRow
                  index={vi.index}
                  startSec={cue.startSec}
                  formattedTime={prepared.formattedTime}
                  speaker={cue.speaker ?? null}
                  showSpeaker={prepared.showSpeaker}
                  text={cue.text}
                  translatedText={prepared.translatedText}
                  translatedLang={normalizedTranslatedLang}
                  translationMode={translationMode}
                  isActive={isActive}
                  isCurrentMatch={isCurrentMatch}
                  highlightQuery={highlightQuery}
                  jumpLabel={t("reader.podcastJumpTo", {
                    time: prepared.formattedTime,
                  })}
                  onCueClick={handleCueClick}
                  onSeekCue={seekToCue}
                />
              </div>
            );
          })}
        </div>
      </div>

      {!followPlaying && isThisEpisode && activeIndex >= 0 && (
        <button
          type="button"
          className="podcast-follow-pill"
          onClick={handleResumeFollow}
        >
          <Icon name="headphones" size={13} />
          {t("reader.podcastBackToPlaying")}
        </button>
      )}

      <PodcastSelectionBar
        containerRef={shellRef}
        articleId={articleId}
        articleTitle={articleTitle}
        audioTrack={audioTrack}
      />
    </div>
  );
}
