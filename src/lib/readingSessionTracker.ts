import * as api from "../api";
import type { ReadingMediaMode } from "../types";

/** Minimum active duration (seconds) before a session is flushed to SQLite. */
export const MIN_SESSION_FLUSH_SECS = 3;

/** Inactivity window (ms) after which foreground reading pauses until the user interacts again. */
export const READING_IDLE_TIMEOUT_MS = 90_000;

const PAUSED_STORAGE_KEY = "readingAnalyticsPaused";
let trackingPausedOverride: boolean | null = null;

/** Keep tracker pause state in sync without importing store.ts (which pulls in DOM i18n). */
export function setReadingAnalyticsTrackingPaused(paused: boolean): void {
  trackingPausedOverride = paused;
}

function isTrackingPaused(): boolean {
  if (trackingPausedOverride !== null) return trackingPausedOverride;
  try {
    if (typeof localStorage === "undefined") return false;
    const raw = localStorage.getItem(PAUSED_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** Active audio/TTS playback state for Listen-and-Read deduplication. */
let activeAudioArticleId: number | null = null;
let activeAudioPlaying = false;
const audioListeners = new Set<() => void>();

/**
 * Report current audio/TTS playback state from `player.ts` / `PlayerBar.tsx`.
 * When `playing` is true for `articleId`, `Reader.tsx` pauses its foreground
 * `"reading"` timer for that same article so Listen-and-Read is never double-counted.
 */
export function setActiveAudioPlayback(
  articleId: number | null,
  playing: boolean,
): void {
  const nextId = playing ? articleId : null;
  if (activeAudioArticleId === nextId && activeAudioPlaying === playing) {
    return;
  }
  activeAudioArticleId = nextId;
  activeAudioPlaying = playing;
  for (const fn of audioListeners) {
    fn();
  }
}

export function isArticlePlayingAudio(articleId: number | null): boolean {
  return (
    activeAudioPlaying &&
    articleId != null &&
    activeAudioArticleId === articleId
  );
}

export function subscribeAudioPlayback(listener: () => void): () => void {
  audioListeners.add(listener);
  return () => {
    audioListeners.delete(listener);
  };
}

/**
 * Flush one reading / audio / tts session interval to SQLite if local tracking
 * is enabled and duration meets the minimum threshold.
 */
export function flushReadingSession(
  articleId: number | null | undefined,
  mediaMode: ReadingMediaMode,
  durationSecs: number,
  startedAtDate?: Date,
): void {
  if (articleId == null || !Number.isFinite(durationSecs)) return;
  if (isTrackingPaused()) return;
  const rounded = Math.round(durationSecs);
  if (rounded < MIN_SESSION_FLUSH_SECS) return;
  const now = startedAtDate ?? new Date();
  const localHour = Math.max(0, Math.min(23, now.getHours()));
  void api
    .recordReadingSession({
      articleId,
      mediaMode,
      durationSecs: rounded,
      localHour,
    })
    .catch(() => {
      // Background analytics persistence is best-effort and never blocks reading.
    });
}
