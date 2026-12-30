import type { PodcastTranscriptCue } from "../types";

export interface CaptionWindow {
  /** Index of the actively spoken cue at `currentTime`, or -1 during silence/pre-roll. */
  currentIndex: number;
  /** Index of the upcoming cue, or -1 if none remains. */
  nextIndex: number;
  currentCue: PodcastTranscriptCue | null;
  nextCue: PodcastTranscriptCue | null;
}

/**
 * Locate the current and next caption cues at `currentTime` in an ordered
 * `PodcastTranscriptCue[]` array using O(log n) binary search.
 *
 * Handles:
 * - `endSec === null` (cue remains active until the next cue's `startSec`, or
 *   until episode end for the final cue)
 * - Silent gaps between cues (`endSec < currentTime < next.startSec`):
 *   `currentIndex` is `-1` while `nextIndex` points to the upcoming cue
 * - Times before the first cue (`currentIndex: -1`, `nextIndex: 0`)
 * - Times past the final cue's `endSec` (`currentIndex: -1`, `nextIndex: -1`)
 */
export function findCaptionWindow(
  cues: readonly PodcastTranscriptCue[],
  currentTime: number,
): CaptionWindow {
  const len = cues.length;
  if (len === 0 || !Number.isFinite(currentTime)) {
    return { currentIndex: -1, nextIndex: -1, currentCue: null, nextCue: null };
  }

  const t = Math.max(0, currentTime);

  // Before the first cue starts
  if (t < cues[0].startSec) {
    return {
      currentIndex: -1,
      nextIndex: 0,
      currentCue: null,
      nextCue: cues[0],
    };
  }

  // Binary search for the rightmost cue with `startSec <= t`
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cues[mid].startSec <= t) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const candidate = cues[lo];
  const nextIndex = lo + 1 < len ? lo + 1 : -1;
  const nextCue = nextIndex >= 0 ? cues[nextIndex] : null;

  // Determine effective end of candidate cue:
  // If `endSec` is explicit and >= startSec, respect it (allowing silent gaps).
  // If `endSec === null`, the cue stays active until the next cue begins (or forever for last cue).
  const explicitEnd =
    candidate.endSec !== null &&
    Number.isFinite(candidate.endSec) &&
    candidate.endSec >= candidate.startSec
      ? candidate.endSec
      : null;

  const isInSilentGap = explicitEnd !== null && t > explicitEnd;

  if (isInSilentGap) {
    return {
      currentIndex: -1,
      nextIndex,
      currentCue: null,
      nextCue,
    };
  }

  return {
    currentIndex: lo,
    nextIndex,
    currentCue: candidate,
    nextCue,
  };
}
