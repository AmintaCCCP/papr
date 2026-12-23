import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  buildTranscriptPrintDocument,
  exportDocumentAsPdf,
  formatTranscriptMarkdown,
  safeFileStem,
} from "../lib/exportDocument";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import {
  extractTranslatedCueText,
  findActiveCueIndex,
  formatTimestamp,
} from "../lib/podcast";
import {
  asrStageLabelKey,
  formatBytesCompact,
  formatElapsed,
} from "../lib/podcastAsr";
import { saveTextFile } from "../lib/save";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { type AudioTrack, usePlayer } from "../player";
import type { ReaderTranslationMode } from "../store";
import { reportError, toast } from "../toast";
import type { PodcastAsrProgressEvent, PodcastTranscriptCue } from "../types";
import Icon from "./Icon";
import PodcastSelectionBar from "./PodcastSelectionBar";

interface Props {
  articleId: number;
  articleTitle?: string;
  cues: PodcastTranscriptCue[];
  audioTrack: AudioTrack | null;
  translationMode: ReaderTranslationMode;
  translatedBlocks: Record<string, string>;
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
  /** Active ASR engine label shown in the fallback state (e.g. Local · Qwen3-ASR 0.6B). */
  asrEngineLabel?: string;
  /** True when Cloud ASR is active and missing a required API key / base URL. */
  asrNeedsConfig?: boolean;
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

/**
 * Interactive Listen-and-Read transcript view for podcast episodes.
 * Syncs active cue highlighting with `usePlayer.currentTime`, supports
 * click-to-seek without breaking text selection, auto-scrolls with manual
 * scroll pause + "Back to playing" pill, speaker turn badges, in-transcript
 * search across original and translated text, inline Original / Bilingual /
 * Translation-only subtitle toggle, and selection-based AI study actions.
 */
export default function PodcastTranscriptView({
  articleId,
  articleTitle = "",
  cues,
  audioTrack,
  translationMode,
  translatedBlocks,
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
  asrNeedsConfig = false,
  asrRunning = false,
  asrProgress = null,
  asrError = null,
  onStartAsr,
  onCancelAsr,
}: Props) {
  const { t } = useTranslation();
  const playerTrack = usePlayer((s) => s.track);
  const playing = usePlayer((s) => s.playing);
  const currentTime = usePlayer((s) => s.currentTime);
  const playAndSeek = usePlayer((s) => s.playAndSeek);
  const seekTo = usePlayer((s) => s.seekTo);

  const isThisEpisode =
    playerTrack?.kind === "audio" && playerTrack.articleId === articleId;
  const activeIndex = useMemo(
    () => (isThisEpisode ? findActiveCueIndex(cues, currentTime) : -1),
    [isThisEpisode, cues, currentTime],
  );

  const [followPlaying, setFollowPlaying] = useState(autoFollowDefault);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);

  const shellRef = useRef<HTMLDivElement>(null);
  const cueRefs = useRef<Array<HTMLDivElement | null>>([]);
  const lastAutoScrollRef = useRef(0);

  useEffect(() => {
    setFollowPlaying(autoFollowDefault);
  }, [autoFollowDefault]);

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

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const matchingCueIndices = useMemo(() => {
    if (!trimmedQuery) return [];
    const hits: number[] = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const trText = translatedTexts[i];
      if (
        cue.text.toLowerCase().includes(trimmedQuery) ||
        (cue.speaker?.toLowerCase().includes(trimmedQuery) ?? false) ||
        (trText ? trText.toLowerCase().includes(trimmedQuery) : false)
      ) {
        hits.push(i);
      }
    }
    return hits;
  }, [cues, translatedTexts, trimmedQuery]);

  const currentMatchCueIndex =
    matchingCueIndices.length > 0
      ? matchingCueIndices[matchCursor % matchingCueIndices.length]
      : -1;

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

  // Auto-scroll active cue into view while playing and following.
  useEffect(() => {
    if (!followPlaying || !isThisEpisode || !playing || activeIndex < 0) return;
    const el = cueRefs.current[activeIndex];
    if (!el || typeof el.scrollIntoView !== "function") return;
    lastAutoScrollRef.current = Date.now();
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [followPlaying, isThisEpisode, playing, activeIndex]);

  // Scroll to active search hit when navigating search results.
  useEffect(() => {
    if (currentMatchCueIndex < 0) return;
    const el = cueRefs.current[currentMatchCueIndex];
    if (!el || typeof el.scrollIntoView !== "function") return;
    lastAutoScrollRef.current = Date.now();
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [currentMatchCueIndex]);

  const seekToCue = (startSec: number) => {
    if (audioTrack) {
      playAndSeek(audioTrack, startSec);
    } else {
      seekTo(startSec);
    }
  };

  const handleCueClick = (startSec: number) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return;
    }
    seekToCue(startSec);
  };

  const handleResumeFollow = () => {
    setFollowPlaying(true);
    if (activeIndex >= 0) {
      const el = cueRefs.current[activeIndex];
      if (el && typeof el.scrollIntoView === "function") {
        lastAutoScrollRef.current = Date.now();
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  };

  const stepMatch = (delta: number) => {
    if (matchingCueIndices.length === 0) return;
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
                  : (asrEngineLabel ?? t("reader.podcastAsrEngineLocal"))}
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
                  {t(asrStageLabelKey(asrProgress?.stage ?? "transcribing"))}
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
                  {t("reader.podcastAsrMissingConfig")}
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
                stepMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder={t("reader.podcastTranscriptSearch")}
            aria-label={t("reader.podcastTranscriptSearch")}
            {...NO_AUTOCORRECT}
          />
          {searchQuery && (
            <>
              <span className="podcast-transcript-search-count">
                {matchingCueIndices.length > 0
                  ? `${(matchCursor % matchingCueIndices.length) + 1}/${matchingCueIndices.length}`
                  : "0/0"}
              </span>
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => stepMatch(-1)}
                disabled={matchingCueIndices.length === 0}
                aria-label={t("reader.podcastSearchPrev")}
                title={t("reader.podcastSearchPrev")}
              >
                <Icon name="arrow-up" size={12} />
              </button>
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => stepMatch(1)}
                disabled={matchingCueIndices.length === 0}
                aria-label={t("reader.podcastSearchNext")}
                title={t("reader.podcastSearchNext")}
              >
                <Icon name="arrow-down" size={12} />
              </button>
              <button
                type="button"
                className="podcast-transcript-nav-btn"
                onClick={() => setSearchQuery("")}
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

      <div className="podcast-transcript-list">
        {cues.map((cue, idx) => {
          const isActive = idx === activeIndex;
          const isCurrentMatch = idx === currentMatchCueIndex;
          const prevSpeaker = idx > 0 ? cues[idx - 1].speaker : null;
          const showSpeaker = Boolean(
            cue.speaker && cue.speaker !== prevSpeaker,
          );
          const translatedText = translatedTexts[idx];

          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: inner timestamp button provides keyboard access while paragraph click preserves text selection
            // biome-ignore lint/a11y/noStaticElementInteractions: paragraph click seeks while allowing drag text selection
            <div
              key={`${cue.startSec}-${cue.endSec ?? ""}-${cue.text.slice(0, 24)}`}
              ref={(el) => {
                cueRefs.current[idx] = el;
              }}
              className={`podcast-cue-row${isActive ? " is-active" : ""}${isCurrentMatch ? " is-match" : ""}`}
              data-cue-index={idx}
              data-cue-start={Math.floor(cue.startSec)}
              onClick={() => handleCueClick(cue.startSec)}
            >
              <button
                type="button"
                className="podcast-cue-ts"
                onClick={(e) => {
                  e.stopPropagation();
                  seekToCue(cue.startSec);
                }}
                aria-label={t("reader.podcastJumpTo", {
                  time: formatTimestamp(cue.startSec),
                })}
              >
                {formatTimestamp(cue.startSec)}
              </button>
              <div className="podcast-cue-content">
                {showSpeaker && cue.speaker && (
                  <span className="podcast-speaker-badge">
                    {renderHighlightedText(
                      cue.speaker,
                      searchQuery,
                      isCurrentMatch,
                    )}
                  </span>
                )}
                {translationMode === "translation" && translatedText ? (
                  <p className="podcast-cue-text">
                    {renderHighlightedText(
                      translatedText,
                      searchQuery,
                      isCurrentMatch,
                    )}
                  </p>
                ) : (
                  <>
                    <p className="podcast-cue-text">
                      {renderHighlightedText(
                        cue.text,
                        searchQuery,
                        isCurrentMatch,
                      )}
                    </p>
                    {translationMode === "bilingual" && translatedText && (
                      <p className="podcast-cue-tr">
                        {renderHighlightedText(
                          translatedText,
                          searchQuery,
                          isCurrentMatch,
                        )}
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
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
