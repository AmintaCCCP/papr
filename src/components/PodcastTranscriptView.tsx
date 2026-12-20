import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { findActiveCueIndex, formatTimestamp } from "../lib/podcast";
import { type AudioTrack, usePlayer } from "../player";
import type { PodcastTranscriptCue } from "../types";
import Icon from "./Icon";

interface Props {
  articleId: number;
  cues: PodcastTranscriptCue[];
  audioTrack: AudioTrack | null;
  translationMode: "original" | "bilingual" | "translation";
  translatedBlocks: Record<string, string>;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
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
 * search, and block-aligned bilingual translation display.
 */
export default function PodcastTranscriptView({
  articleId,
  cues,
  audioTrack,
  translationMode,
  translatedBlocks,
  scrollContainerRef,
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

  const [followPlaying, setFollowPlaying] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);

  const cueRefs = useRef<Array<HTMLDivElement | null>>([]);
  const lastAutoScrollRef = useRef(0);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const matchingCueIndices = useMemo(() => {
    if (!trimmedQuery) return [];
    const hits: number[] = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (
        cue.text.toLowerCase().includes(trimmedQuery) ||
        (cue.speaker?.toLowerCase().includes(trimmedQuery) ?? false)
      ) {
        hits.push(i);
      }
    }
    return hits;
  }, [cues, trimmedQuery]);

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

  return (
    <div className="podcast-transcript-shell">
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
      </div>

      <div className="podcast-transcript-list">
        {cues.map((cue, idx) => {
          const isActive = idx === activeIndex;
          const isCurrentMatch = idx === currentMatchCueIndex;
          const prevSpeaker = idx > 0 ? cues[idx - 1].speaker : null;
          const showSpeaker = Boolean(
            cue.speaker && cue.speaker !== prevSpeaker,
          );
          const translatedHtml = translatedBlocks[`b${idx}`];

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
                {translationMode === "translation" && translatedHtml ? (
                  <div
                    className="podcast-cue-text"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized cached translation HTML
                    dangerouslySetInnerHTML={{ __html: translatedHtml }}
                  />
                ) : (
                  <>
                    <p className="podcast-cue-text">
                      {renderHighlightedText(
                        cue.text,
                        searchQuery,
                        isCurrentMatch,
                      )}
                    </p>
                    {translationMode === "bilingual" && translatedHtml && (
                      <div
                        className="podcast-cue-tr"
                        // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized cached translation HTML
                        dangerouslySetInnerHTML={{ __html: translatedHtml }}
                      />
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
    </div>
  );
}
