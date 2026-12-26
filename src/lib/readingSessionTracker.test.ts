import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import {
  flushReadingSession,
  isArticlePlayingAudio,
  setActiveAudioPlayback,
  setReadingAnalyticsTrackingPaused,
  subscribeAudioPlayback,
} from "./readingSessionTracker";

describe("readingSessionTracker", () => {
  beforeEach(() => {
    setReadingAnalyticsTrackingPaused(false);
    setActiveAudioPlayback(null, false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveAudioPlayback(null, false);
    setReadingAnalyticsTrackingPaused(false);
  });

  it("tracks active audio playback per article and notifies subscribers", () => {
    const listener = vi.fn();
    const unsub = subscribeAudioPlayback(listener);

    expect(isArticlePlayingAudio(42)).toBe(false);
    setActiveAudioPlayback(42, true);
    expect(isArticlePlayingAudio(42)).toBe(true);
    expect(isArticlePlayingAudio(99)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    setActiveAudioPlayback(42, false);
    expect(isArticlePlayingAudio(42)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
  });

  it("drops sessions shorter than MIN_SESSION_FLUSH_SECS", () => {
    const spy = vi.spyOn(api, "recordReadingSession").mockResolvedValue(true);

    flushReadingSession(10, "reading", 2, new Date(1_700_000_000_000));

    expect(spy).not.toHaveBeenCalled();
  });

  it("skips recording when readingAnalyticsPaused is true", () => {
    const spy = vi.spyOn(api, "recordReadingSession").mockResolvedValue(true);
    setReadingAnalyticsTrackingPaused(true);

    flushReadingSession(10, "reading", 45, new Date(1_700_000_000_000));

    expect(spy).not.toHaveBeenCalled();
  });

  it("forwards valid sessions to api.recordReadingSession", () => {
    const spy = vi.spyOn(api, "recordReadingSession").mockResolvedValue(true);
    const ts = new Date(2026, 4, 10, 14, 30, 0);

    flushReadingSession(10, "audio", 45, ts);

    expect(spy).toHaveBeenCalledWith({
      articleId: 10,
      mediaMode: "audio",
      durationSecs: 45,
      localHour: 14,
    });
  });
});
