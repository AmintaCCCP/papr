import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { type AudioTrack, usePlayer } from "./player";

const ep1: AudioTrack = {
  kind: "audio",
  articleId: 101,
  title: "Episode 1",
  feedTitle: "Tech Talk",
  src: "https://example.com/ep1.mp3",
  durationSecs: 1800,
};

const ep2: AudioTrack = {
  kind: "audio",
  articleId: 102,
  title: "Episode 2",
  feedTitle: "Tech Talk",
  src: "https://example.com/ep2.mp3",
  durationSecs: 2400,
};

const ep3: AudioTrack = {
  kind: "audio",
  articleId: 103,
  title: "Episode 3",
  feedTitle: "Design Cast",
  src: "https://example.com/ep3.mp3",
};

describe("usePlayer store podcast upgrades", () => {
  beforeEach(() => {
    localStorage.clear();
    usePlayer.setState({
      track: null,
      playing: false,
      currentTime: 0,
      duration: 0,
      seekTarget: null,
      seekRevision: 0,
      queue: [],
      sleepTimer: null,
    });
  });

  it("supports playAndSeek and seekTo clock bridge", () => {
    usePlayer.getState().playAndSeek(ep1, 125);
    let state = usePlayer.getState();
    expect(state.track?.articleId).toBe(101);
    expect(state.playing).toBe(true);
    expect(state.currentTime).toBe(125);
    expect(state.seekTarget).toBe(125);
    expect(state.seekRevision).toBe(1);

    usePlayer.getState().seekTo(300);
    state = usePlayer.getState();
    expect(state.currentTime).toBe(300);
    expect(state.seekTarget).toBe(300);
    expect(state.seekRevision).toBe(2);

    usePlayer.getState().clearSeekTarget();
    expect(usePlayer.getState().seekTarget).toBeNull();
  });

  it("persists per-episode resume positions and clears near end", () => {
    const store = usePlayer.getState();
    store.savePosition(101, 420, 1800);
    expect(store.getSavedPosition(101)).toBe(420);

    // Within 15s of end clears the saved position.
    store.savePosition(101, 1790, 1800);
    expect(store.getSavedPosition(101)).toBeNull();

    store.savePosition(102, 65, 1000);
    expect(store.getSavedPosition(102)).toBe(65);
    store.clearSavedPosition(102);
    expect(store.getSavedPosition(102)).toBeNull();
  });

  it("manages Up Next queue enqueue, reorder, remove, and auto-advance", () => {
    const store = usePlayer.getState();
    store.enqueue(ep1);
    store.enqueue(ep2);
    store.enqueueNext(ep3);
    expect(usePlayer.getState().queue.map((t) => t.articleId)).toEqual([
      103, 101, 102,
    ]);

    // Deduplicates on re-enqueue
    store.enqueue(ep3);
    expect(usePlayer.getState().queue.map((t) => t.articleId)).toEqual([
      101, 102, 103,
    ]);

    store.moveQueueItem(2, 0);
    expect(usePlayer.getState().queue.map((t) => t.articleId)).toEqual([
      103, 101, 102,
    ]);

    store.removeFromQueue(101);
    expect(usePlayer.getState().queue.map((t) => t.articleId)).toEqual([
      103, 102,
    ]);

    const advanced = store.playNextFromQueue();
    expect(advanced).toBe(true);
    expect(usePlayer.getState().track?.articleId).toBe(103);
    expect(usePlayer.getState().playing).toBe(true);
    expect(usePlayer.getState().queue.map((t) => t.articleId)).toEqual([102]);

    store.clearQueue();
    expect(usePlayer.getState().queue).toEqual([]);
    expect(store.playNextFromQueue()).toBe(false);
  });

  it("configures countdown and end-of-episode sleep timers", () => {
    const store = usePlayer.getState();
    store.setSleepTimerMinutes(30);
    const timer = usePlayer.getState().sleepTimer;
    expect(timer?.mode).toBe("countdown");
    if (timer?.mode === "countdown") {
      expect(timer.endsAt).toBeGreaterThan(Date.now());
    }

    store.setSleepTimerEndOfEpisode();
    expect(usePlayer.getState().sleepTimer).toEqual({
      mode: "end_of_episode",
    });

    store.clearSleepTimer();
    expect(usePlayer.getState().sleepTimer).toBeNull();
  });

  it("reconciles SQLite playback positions using latest updatedAt wins", async () => {
    const getSpy = vi.spyOn(api, "getPlaybackPosition").mockResolvedValue({
      articleId: 101,
      positionSecs: 512,
      durationSecs: 1800,
      updatedAt: Date.now() + 60_000,
    });
    const saveSpy = vi
      .spyOn(api, "savePlaybackPosition")
      .mockResolvedValue(null);

    const store = usePlayer.getState();
    store.savePosition(101, 120, 1800, { immediate: true });
    expect(saveSpy).toHaveBeenCalledWith(101, 120, 1800, expect.any(Number));

    // Server has a strictly newer timestamp -> local cache adopts server position.
    const synced = await store.syncSavedPosition(101);
    expect(synced).toBe(512);
    expect(store.getSavedPosition(101)).toBe(512);

    // Server has an older timestamp -> local cache wins and pushes up.
    getSpy.mockResolvedValueOnce({
      articleId: 101,
      positionSecs: 60,
      durationSecs: 1800,
      updatedAt: 1000,
    });
    const kept = await store.syncSavedPosition(101);
    expect(kept).toBe(512);

    getSpy.mockRestore();
    saveSpy.mockRestore();
  });
});
