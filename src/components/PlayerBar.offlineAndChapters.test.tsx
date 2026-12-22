// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { type AudioTrack, usePlayer } from "../player";
import { useUi } from "../store";
import PlayerBar from "./PlayerBar";

const mocks = vi.hoisted(() => ({
  getPodcastAudioUrl: vi.fn<(id: number) => Promise<string | null>>(),
  listArticles: vi.fn(),
  getArticle: vi.fn(),
  fetchPodcastChapters: vi.fn(),
}));

vi.mock("../api", () => ({
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
  getPodcastAudioUrl: mocks.getPodcastAudioUrl,
  listArticles: mocks.listArticles,
  getArticle: mocks.getArticle,
  fetchPodcastChapters: mocks.fetchPodcastChapters,
}));

const epA: AudioTrack = {
  kind: "audio",
  articleId: 301,
  feedId: 10,
  title: "Episode A",
  feedTitle: "Pod",
  src: "https://cdn.example.com/ep-a.mp3",
  durationSecs: 1800,
};

const epB: AudioTrack = {
  kind: "audio",
  articleId: 302,
  feedId: 10,
  title: "Episode B",
  feedTitle: "Pod",
  src: "https://cdn.example.com/ep-b.mp3",
  durationSecs: 2400,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PlayerBar offline local cache resolution, fallback, and autoplay chapters", () => {
  let loadSpy: ReturnType<typeof vi.spyOn>;
  let playSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    useUi.getState().setPref({ podcastAutoPlayNext: true });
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
    loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => {});
    playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("resolves local audio URL before calling load() or play() and never sets failed", async () => {
    const d = deferred<string | null>();
    mocks.getPodcastAudioUrl.mockReturnValueOnce(d.promise);
    usePlayer.getState().play(epA);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;

    // Before local URL resolves, neither load() nor play() should have run.
    expect(mocks.getPodcastAudioUrl).toHaveBeenCalledWith(301);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();

    await act(async () => {
      d.resolve("http://127.0.0.1:41234/podcast/301");
      await d.promise;
    });

    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(playSpy).toHaveBeenCalledTimes(1);
    });
    expect(audio.src).toBe("http://127.0.0.1:41234/podcast/301");
    expect(container.querySelector(".player-error")).toBeNull();
  });

  it("preserves seekTarget on playAndSeek until local metadata loads with a single load()", async () => {
    const d = deferred<string | null>();
    mocks.getPodcastAudioUrl.mockReturnValueOnce(d.promise);
    usePlayer.getState().playAndSeek(epA, 325);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    expect(loadSpy).not.toHaveBeenCalled();

    await act(async () => {
      d.resolve("http://127.0.0.1:41234/podcast/301");
      await d.promise;
    });

    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
    });
    expect(audio.src).toBe("http://127.0.0.1:41234/podcast/301");
    expect(usePlayer.getState().seekTarget).toBe(325);

    Object.defineProperty(audio, "duration", {
      value: 1800,
      configurable: true,
    });
    fireEvent.loadedMetadata(audio);

    expect(audio.currentTime).toBe(325);
    expect(usePlayer.getState().currentTime).toBe(325);
    expect(usePlayer.getState().seekTarget).toBeNull();
  });

  it("falls back once from local cache error to remote URL, defers resume time until loadedmetadata, and fails on second error", async () => {
    mocks.getPodcastAudioUrl.mockResolvedValueOnce(
      "http://127.0.0.1:41234/podcast/301",
    );
    usePlayer.getState().play(epA);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;

    await waitFor(() => {
      expect(audio.src).toBe("http://127.0.0.1:41234/podcast/301");
    });

    Object.defineProperty(audio, "duration", {
      value: 1800,
      configurable: true,
    });
    fireEvent.loadedMetadata(audio);
    audio.currentTime = 145;
    fireEvent.timeUpdate(audio);
    expect(usePlayer.getState().currentTime).toBe(145);

    // First error on local source triggers one-shot remote fallback.
    loadSpy.mockClear();
    playSpy.mockClear();
    fireEvent.error(audio);

    expect(audio.src).toBe(epA.src);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".player-error")).toBeNull();
    expect(usePlayer.getState().playing).toBe(true);

    // Reset currentTime to 0 to verify resume time is applied on loadedmetadata.
    audio.currentTime = 0;
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(145);
    expect(usePlayer.getState().currentTime).toBe(145);

    // Second error after remote fallback sets failed and stops playback without retrying.
    loadSpy.mockClear();
    fireEvent.error(audio);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(usePlayer.getState().playing).toBe(false);
    expect(container.querySelector(".player-error")).toBeTruthy();
  });

  it("cancels stale getPodcastAudioUrl resolution when rapidly switching tracks", async () => {
    const dA = deferred<string | null>();
    const dB = deferred<string | null>();
    mocks.getPodcastAudioUrl
      .mockReturnValueOnce(dA.promise)
      .mockReturnValueOnce(dB.promise);

    usePlayer.getState().play(epA);
    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;

    // Rapidly switch to Episode B before Episode A resolves.
    act(() => {
      usePlayer.getState().play(epB);
    });

    await act(async () => {
      dB.resolve("http://127.0.0.1:41234/podcast/302");
      await dB.promise;
    });

    await waitFor(() => {
      expect(audio.src).toBe("http://127.0.0.1:41234/podcast/302");
    });

    // Late resolution for Episode A must be ignored.
    await act(async () => {
      dA.resolve("http://127.0.0.1:41234/podcast/301");
      await dA.promise;
    });

    expect(audio.src).toBe("http://127.0.0.1:41234/podcast/302");
    expect(usePlayer.getState().track?.articleId).toBe(302);
  });

  it("resolves chapters on autoplay next from show notes and guarded async chaptersUrl fetch", async () => {
    const fetchChaptersDeferred =
      deferred<Array<{ startSec: number; title: string }>>();
    mocks.getPodcastAudioUrl.mockResolvedValue(null);
    mocks.listArticles.mockResolvedValueOnce([
      { id: 301, title: "Episode A" },
      { id: 302, title: "Episode B" },
    ]);
    mocks.getArticle.mockResolvedValueOnce({
      id: 302,
      feedId: 10,
      title: "Episode B",
      feedTitle: "Pod",
      imageUrl: null,
      durationSecs: 2400,
      chaptersJson: null,
      chaptersUrl: "https://cdn.example.com/ep-b-chapters.json",
      contentHtml: "<p>00:00 Intro</p><p>05:00 Show Notes Topic</p>",
      enclosures: [{ url: epB.src, mimeType: "audio/mpeg", length: null }],
    });
    mocks.fetchPodcastChapters.mockReturnValueOnce(
      fetchChaptersDeferred.promise,
    );

    usePlayer.getState().play(epA);
    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;

    await waitFor(() => {
      expect(audio.src).toBe(epA.src);
    });

    fireEvent.ended(audio);

    // Immediately populates show-notes chapters without blocking playback start.
    await waitFor(() => {
      const tr = usePlayer.getState().track;
      expect(tr?.kind).toBe("audio");
      expect(tr?.articleId).toBe(302);
      if (tr?.kind === "audio") {
        expect(tr.chapters?.map((c) => c.title)).toEqual([
          "Intro",
          "Show Notes Topic",
        ]);
      }
    });

    // When async fetchPodcastChapters resolves, chapters upgrade to structured chapters.
    await act(async () => {
      fetchChaptersDeferred.resolve([
        { startSec: 0, title: "Official Intro" },
        { startSec: 180, title: "Official Deep Dive" },
      ]);
      await fetchChaptersDeferred.promise;
    });

    await waitFor(() => {
      const tr = usePlayer.getState().track;
      expect(tr?.kind).toBe("audio");
      if (tr?.kind === "audio") {
        expect(tr.chapters?.map((c) => c.title)).toEqual([
          "Official Intro",
          "Official Deep Dive",
        ]);
      }
    });
  });
});
