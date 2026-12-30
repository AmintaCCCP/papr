import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { findCaptionWindow } from "../lib/playerCaption";
import { getPlayerCaptionCopy } from "../lib/playerCaptionI18n";
import { formatTimestamp } from "../lib/podcast";
import type { PodcastTranscriptCue } from "../types";
import "./PlayerCaptionStrip.css";

export interface PlayerCaptionStripProps {
  cues: readonly PodcastTranscriptCue[];
  currentTime: number;
  visible: boolean;
  onJumpToCue: (startSec: number) => void;
}

/**
 * Compact two-line live caption strip mounted directly above the global
 * `PlayerBar` while playing a podcast audio episode with transcript cues.
 *
 * - Upper row: active cue (click to replay from `currentCue.startSec`).
 * - Lower row: next cue preview (click to jump to `nextCue.startSec`); hidden
 *   on narrow viewports to preserve reading area.
 */
export default function PlayerCaptionStrip({
  cues,
  currentTime,
  visible,
  onJumpToCue,
}: PlayerCaptionStripProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getPlayerCaptionCopy(i18n.language),
    [i18n.language],
  );

  const window = useMemo(
    () => findCaptionWindow(cues, currentTime),
    [cues, currentTime],
  );

  if (!visible || cues.length === 0) return null;
  if (!window.currentCue && !window.nextCue) return null;

  const primaryCue = window.currentCue;
  const secondaryCue = window.nextCue;

  return (
    <section
      className="player-caption-strip"
      aria-label={copy.stripAriaLabel}
      aria-live="off"
    >
      {primaryCue ? (
        <button
          type="button"
          className="player-caption-line current"
          onClick={() => onJumpToCue(primaryCue.startSec)}
          aria-label={copy.replayCurrentAria(primaryCue.text)}
          title={copy.replayCurrentAria(primaryCue.text)}
        >
          <span className="player-caption-bar" aria-hidden="true" />
          {primaryCue.speaker && (
            <span className="player-caption-speaker">{primaryCue.speaker}</span>
          )}
          <span className="player-caption-ts">
            {formatTimestamp(primaryCue.startSec)}
          </span>
          <span className="player-caption-text">{primaryCue.text}</span>
        </button>
      ) : (
        secondaryCue && (
          <button
            type="button"
            className="player-caption-line current is-upcoming"
            onClick={() => onJumpToCue(secondaryCue.startSec)}
            aria-label={copy.jumpNextAria(secondaryCue.text)}
            title={copy.jumpNextAria(secondaryCue.text)}
          >
            <span className="player-caption-bar" aria-hidden="true" />
            <span className="player-caption-speaker">
              {copy.upcomingPrefix}
            </span>
            <span className="player-caption-ts">
              {formatTimestamp(secondaryCue.startSec)}
            </span>
            <span className="player-caption-text">{secondaryCue.text}</span>
          </button>
        )
      )}

      {primaryCue && secondaryCue && (
        <button
          type="button"
          className="player-caption-line next"
          onClick={() => onJumpToCue(secondaryCue.startSec)}
          aria-label={copy.jumpNextAria(secondaryCue.text)}
          title={copy.jumpNextAria(secondaryCue.text)}
        >
          <span className="player-caption-next-pad" aria-hidden="true" />
          {secondaryCue.speaker && (
            <span className="player-caption-speaker subtle">
              {secondaryCue.speaker}
            </span>
          )}
          <span className="player-caption-ts">
            {formatTimestamp(secondaryCue.startSec)}
          </span>
          <span className="player-caption-text">{secondaryCue.text}</span>
        </button>
      )}
    </section>
  );
}
