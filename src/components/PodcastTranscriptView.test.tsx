// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createRef, Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { type AudioTrack, usePlayer } from "../player";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import type { PodcastTranscriptCue } from "../types";
import PodcastTranscriptView from "./PodcastTranscriptView";

vi.mock("../api", () => ({
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
}));

const track: AudioTrack = {
  kind: "audio",
  articleId: 501,
  title: "Listen and Read Deep Dive",
  feedTitle: "SubCast Radio",
  src: "https://example.com/deepdive.mp3",
  durationSecs: 1200,
};

const cues: PodcastTranscriptCue[] = [
  {
    startSec: 0,
    endSec: 8,
    speaker: "Alice",
    text: "Welcome back to the podcast.",
  },
  {
    startSec: 8.5,
    endSec: 18,
    speaker: "Bob",
    text: "Today we discuss synchronized transcripts and chapters.",
  },
  {
    startSec: 19,
    endSec: 30,
    speaker: "Bob",
    text: "Click any cue to jump directly to that moment.",
  },
];

describe("PodcastTranscriptView", () => {
  beforeEach(() => {
    localStorage.clear();
    usePlayer.setState({
      track,
      playing: true,
      currentTime: 10,
      duration: 1200,
      seekTarget: null,
      seekRevision: 0,
      queue: [],
      sleepTimer: null,
    });
  });

  afterEach(async () => {
    cleanup();
    await flushVirtualizerTimers();
    vi.restoreAllMocks();
  });

  it("highlights active cue synced to player currentTime and shows speaker badges on turns", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const { container } = render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    const activeRow = container.querySelector(".podcast-cue-row.is-active");
    expect(activeRow?.getAttribute("data-cue-index")).toBe("1");

    // Speaker badges only appear when speaker changes (Alice on cue 0, Bob on cue 1, not repeated on cue 2).
    const badges = container.querySelectorAll(".podcast-speaker-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0].textContent).toBe("Alice");
    expect(badges[1].textContent).toBe("Bob");
  });

  it("seeks player on cue click and supports in-transcript search", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    fireEvent.click(screen.getByText(/Click any cue to jump/));
    expect(usePlayer.getState().seekTarget).toBe(19);
    expect(usePlayer.getState().currentTime).toBe(19);

    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "synchronized" } });
    expect(await screen.findByText("1/1")).toBeTruthy();
  });

  it("renders bilingual translation blocks aligned to cue indices", () => {
    const scrollRef = createRef<HTMLDivElement>();
    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="bilingual"
          translatedBlocks={{
            b0: "欢迎回到播客。",
            b1: "今天我们讨论同步文字稿和章节。",
          }}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    expect(screen.getByText("欢迎回到播客。")).toBeTruthy();
    expect(screen.getByText("今天我们讨论同步文字稿和章节。")).toBeTruthy();
  });

  it("switches subtitle modes via header toggle and searches across translated text", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onSelectMode = vi.fn();
    const translatedBlocks = {
      b0: '<p class="podcast-cue"><button class="podcast-ts">0:00</button><span class="podcast-speaker">Alice</span><span class="podcast-cue-text">欢迎回到播客。</span></p>',
      b1: "<p>今天我们讨论同步双语字幕。</p>",
    };

    const { rerender } = render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="bilingual"
          translatedBlocks={translatedBlocks}
          onSelectTranslationMode={onSelectMode}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    // Header toggle has Original / Bilingual / Translation buttons
    const translationBtn = screen.getByRole("button", {
      name: /^Translation$/i,
    });
    fireEvent.click(translationBtn);
    expect(onSelectMode).toHaveBeenCalledWith("translation");

    // In-transcript search matches translated Chinese text too
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "双语字幕" } });
    expect(await screen.findByText("1/1")).toBeTruthy();

    // Translation-only mode renders translated text cleanly without original text
    rerender(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="translation"
          translatedBlocks={translatedBlocks}
          onSelectTranslationMode={onSelectMode}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );
    expect(screen.getByText("欢迎回到播客。")).toBeTruthy();
    expect(screen.queryByText("Welcome back to the podcast.")).toBeNull();
  });

  it("shows Translate transcript button when translations are not yet loaded and hides it once loaded", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onSelectMode = vi.fn();

    const { rerender } = render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          onSelectTranslationMode={onSelectMode}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    const translateBtn = screen.getByRole("button", {
      name: /Translate transcript/i,
    });
    fireEvent.click(translateBtn);
    expect(onSelectMode).toHaveBeenCalledWith("bilingual");

    rerender(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="bilingual"
          translatedBlocks={{ b0: "欢迎回到播客。" }}
          onSelectTranslationMode={onSelectMode}
          scrollContainerRef={scrollRef}
        />
      </div>,
    );

    expect(
      screen.queryByRole("button", { name: /Translate transcript/i }),
    ).toBeNull();
  });

  it("prioritizes official RSS transcript when present and does not offer ASR", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onLoadOfficial = vi.fn();
    const onStartAsr = vi.fn();

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={true}
          onLoadOfficialTranscript={onLoadOfficial}
          onStartAsr={onStartAsr}
        />
      </div>,
    );

    expect(screen.getByText("Official RSS Transcript")).toBeTruthy();
    const loadBtn = screen.getByRole("button", { name: "Load transcript" });
    fireEvent.click(loadBtn);
    expect(onLoadOfficial).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: "Transcribe Audio" }),
    ).toBeNull();
  });

  it("shows Editorial Quiet ASR fallback when episode has no official transcript", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onStartAsr = vi.fn();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={false}
          asrEngineLabel="Local · Qwen3-ASR 0.6B"
          onStartAsr={onStartAsr}
        />
      </div>,
    );

    expect(screen.getByText("Local · Qwen3-ASR 0.6B")).toBeTruthy();
    expect(
      screen.getByText("No official transcript in this feed"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Transcribe Audio" }));
    expect(onStartAsr).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Transcription Settings" }),
    );
    expect(dispatchSpy).toHaveBeenCalled();
  });

  it("shows live ASR progress bar and cancel control while transcribing", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onCancelAsr = vi.fn();

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={false}
          asrRunning={true}
          asrProgress={{
            runId: "asr-test-1",
            stage: "transcribing",
            progress: 0.42,
            message: "Chunk 2 / 5",
            elapsedSecs: 12,
          }}
          onCancelAsr={onCancelAsr}
        />
      </div>,
    );

    expect(screen.getByText("Transcribing audio…")).toBeTruthy();
    expect(screen.getByText(/42%/)).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelAsr).toHaveBeenCalledTimes(1);
  });

  it("shows missing config warning and settings shortcut when cloud API key is missing", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={false}
          asrEngineLabel="Cloud API · Groq (Whisper)"
          asrNeedsConfig={true}
        />
      </div>,
    );

    expect(
      screen.getByText(/Cloud ASR needs an API key before transcribing/i),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Transcribe Audio" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Transcription Settings" }),
    );
    expect(dispatchSpy).toHaveBeenCalled();
  });

  it("shows inline alert, Retry, and one-click ASR fallback when official transcript fetch fails", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onLoadOfficial = vi.fn();
    const onStartAsr = vi.fn();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={true}
          onLoadOfficialTranscript={onLoadOfficial}
          officialTranscriptError="HTTP 404 Not Found"
          onStartAsr={onStartAsr}
        />
      </div>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("HTTP 404 Not Found");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onLoadOfficial).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Transcribe Audio" }));
    expect(onStartAsr).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Transcription Settings" }),
    );
    expect(dispatchSpy).toHaveBeenCalled();
  });

  it("shows missing config warning and settings button on failed official transcript when cloud ASR needs config", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onLoadOfficial = vi.fn();
    const onStartAsr = vi.fn();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");

    render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={true}
          onLoadOfficialTranscript={onLoadOfficial}
          officialTranscriptError="Could not load an official transcript from this episode's RSS feed"
          asrNeedsConfig={true}
          onStartAsr={onStartAsr}
        />
      </div>,
    );

    expect(screen.getByRole("alert").textContent).toMatch(
      /Could not load an official transcript/i,
    );
    expect(
      screen.getByText(/Cloud ASR needs an API key before transcribing/i),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Transcribe Audio" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Transcription Settings" }),
    );
    expect(dispatchSpy).toHaveBeenCalled();
  });

  it("keeps showing live ASR progress and fallback ASR error when episode also has official transcript", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const onCancelAsr = vi.fn();
    const onLoadOfficial = vi.fn();
    const onStartAsr = vi.fn();

    const { rerender } = render(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={true}
          onLoadOfficialTranscript={onLoadOfficial}
          officialTranscriptError="HTTP 403 Forbidden"
          asrEngineLabel="Local · Qwen3-ASR 0.6B"
          asrRunning={true}
          asrProgress={{
            runId: "asr-fallback-1",
            stage: "transcribing",
            progress: 0.55,
            elapsedSecs: 9,
          }}
          onStartAsr={onStartAsr}
          onCancelAsr={onCancelAsr}
        />
      </div>,
    );

    expect(screen.getByText("Local · Qwen3-ASR 0.6B")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelAsr).toHaveBeenCalledTimes(1);

    rerender(
      <div ref={scrollRef}>
        <PodcastTranscriptView
          articleId={501}
          cues={[]}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          hasOfficialTranscript={true}
          onLoadOfficialTranscript={onLoadOfficial}
          officialTranscriptError="HTTP 403 Forbidden"
          asrRunning={false}
          asrError="Could not decode podcast audio: invalid stream"
          onStartAsr={onStartAsr}
          onCancelAsr={onCancelAsr}
        />
      </div>,
    );

    const alerts = screen.getAllByRole("alert");
    expect(alerts.map((el) => el.textContent)).toContain(
      "Could not decode podcast audio: invalid stream",
    );
    expect(
      screen.getByRole("button", { name: "Transcribe Audio" }),
    ).toBeTruthy();
  });

  it("caps mounted .podcast-cue-row nodes below 60 for 1,500 cues in a standard viewport", () => {
    const manyCues: PodcastTranscriptCue[] = Array.from(
      { length: 1500 },
      (_, i) => ({
        startSec: i * 4,
        endSec: (i + 1) * 4,
        speaker: i % 10 === 0 ? `Speaker ${i / 10}` : null,
        text: `Cue number ${i} discussing virtualized podcast transcripts.`,
      }),
    );

    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(scroller, "offsetHeight", {
      configurable: true,
      value: 600,
    });
    scroller.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 700,
        bottom: 600,
        width: 700,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(scroller);
    const scrollRef = { current: scroller };

    const { container } = render(
      <PodcastTranscriptView
        articleId={501}
        cues={manyCues}
        audioTrack={track}
        translationMode="original"
        translatedBlocks={{}}
        scrollContainerRef={scrollRef}
      />,
      { container: scroller },
    );

    const mountedRows = container.querySelectorAll(".podcast-cue-row");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(60);
    scroller.remove();
  });

  it("skips re-renders on intra-cue currentTime updates and updates active row only on cue boundary crossing", () => {
    const scrollRef = createRef<HTMLDivElement>();
    let commits = 0;

    const { container } = render(
      <div ref={scrollRef}>
        <Profiler
          id="PodcastTranscriptView"
          onRender={() => {
            commits += 1;
          }}
        >
          <PodcastTranscriptView
            articleId={501}
            cues={cues}
            audioTrack={track}
            translationMode="original"
            translatedBlocks={{}}
            scrollContainerRef={scrollRef}
          />
        </Profiler>
      </div>,
    );

    // Cue 1 spans [8.5, 19). 10 updates within cue 1 must cause 0 commits.
    commits = 0;
    for (let i = 0; i < 10; i++) {
      act(() => {
        usePlayer.setState({ currentTime: 9 + i * 0.5 });
      });
    }
    expect(commits).toBe(0);
    expect(
      container
        .querySelector(".podcast-cue-row.is-active")
        ?.getAttribute("data-cue-index"),
    ).toBe("1");

    // Crossing into cue 2 (>= 19s) commits once and moves the active class.
    act(() => {
      usePlayer.setState({ currentTime: 20 });
    });
    expect(commits).toBe(1);
    expect(
      container
        .querySelector(".podcast-cue-row.is-active")
        ?.getAttribute("data-cue-index"),
    ).toBe("2");
  });

  it("debounces search filtering by 150ms without flickering 0/0 and clears results immediately on empty query", () => {
    vi.useFakeTimers();
    try {
      const scrollRef = createRef<HTMLDivElement>();
      render(
        <div ref={scrollRef}>
          <PodcastTranscriptView
            articleId={501}
            cues={cues}
            audioTrack={track}
            translationMode="original"
            translatedBlocks={{}}
            scrollContainerRef={scrollRef}
          />
        </div>,
      );

      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "synchronized" } });
      // Before 150ms debounce elapses, do not flicker "0/0" and keep step buttons disabled.
      expect(screen.queryByText("0/0")).toBeNull();
      expect(
        (
          screen.getByRole("button", {
            name: "Previous match",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(
        (
          screen.getByRole("button", {
            name: "Next match",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.getByText("1/1")).toBeTruthy();

      // Genuine no-match shows "0/0" only after debounce settles.
      fireEvent.change(search, { target: { value: "nonexistent-term" } });
      expect(screen.queryByText("0/0")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.getByText("0/0")).toBeTruthy();

      // Clicking Clear resets query and match count immediately without waiting 150ms.
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
      expect((search as HTMLInputElement).value).toBe("");
      expect(screen.queryByText("0/0")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates scrollMargin when ResizeObserver detects height change on the .article wrapper above transcript", () => {
    const originalRO = globalThis.ResizeObserver;
    const observers: Array<{
      cb: ResizeObserverCallback;
      targets: Element[];
    }> = [];

    class MockResizeObserver {
      entry: { cb: ResizeObserverCallback; targets: Element[] };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }

    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    const scroller = document.createElement("div");
    scroller.className = "reader-scroll";
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(scroller, "offsetHeight", {
      configurable: true,
      value: 600,
    });
    scroller.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 700,
        bottom: 600,
        width: 700,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(scroller);

    let listTop = 120;
    const scrollRef = { current: scroller };

    try {
      const { container } = render(
        <article className="article reader-content">
          <PodcastTranscriptView
            articleId={501}
            cues={cues}
            audioTrack={track}
            translationMode="original"
            translatedBlocks={{}}
            scrollContainerRef={scrollRef}
          />
        </article>,
        { container: scroller },
      );

      const articleEl = container.querySelector(".article")!;
      const marginObserver = observers.find((o) =>
        o.targets.includes(articleEl),
      );
      expect(marginObserver).toBeDefined();

      const listEl = container.querySelector<HTMLDivElement>(
        ".podcast-transcript-list",
      )!;
      const getRectSpy = vi.fn(
        () =>
          ({
            top: listTop,
            left: 0,
            right: 700,
            bottom: listTop + 400,
            width: 700,
            height: 400,
            x: 0,
            y: listTop,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      listEl.getBoundingClientRect = getRectSpy;

      // Simulate AI summary expanding above the transcript (+200px).
      listTop = 320;
      act(() => {
        marginObserver?.cb([], {} as ResizeObserver);
      });

      expect(getRectSpy).toHaveBeenCalled();
      // Virtualized first row should stay aligned at translateY(0px) after scrollMargin updates.
      const firstRowWrap =
        container.querySelector<HTMLDivElement>('[data-index="0"]');
      expect(firstRowWrap?.style.transform).toBe("translateY(0px)");
    } finally {
      scroller.remove();
      globalThis.ResizeObserver = originalRO;
    }
  });

  it("pauses followPlaying on search navigation and lets user resume via Back to playing", () => {
    vi.useFakeTimers();
    const scrollToMock = vi.fn();
    const scroller = document.createElement("div");
    scroller.scrollTo = scrollToMock;
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(scroller, "offsetHeight", {
      configurable: true,
      value: 600,
    });
    document.body.appendChild(scroller);
    const scrollRef = { current: scroller };

    try {
      render(
        <PodcastTranscriptView
          articleId={501}
          cues={cues}
          audioTrack={track}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
        />,
        { container: scroller },
      );

      // Initially following playback — "Back to playing" pill is hidden.
      expect(
        screen.queryByRole("button", { name: /Back to playing/i }),
      ).toBeNull();

      // Search for "Bob" (matches cues 1 & 2) and step to next match.
      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "Bob" } });
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.getByText("1/2")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Next match" }));
      expect(screen.getByText("2/2")).toBeTruthy();

      // followPlaying is now paused, so "Back to playing" pill is visible.
      const followPill = screen.getByRole("button", {
        name: /Back to playing/i,
      });
      expect(followPill).toBeTruthy();

      // Subsequent activeIndex changes must not auto-scroll while paused.
      scrollToMock.mockClear();
      act(() => {
        usePlayer.setState({ currentTime: 25 });
      });
      expect(scrollToMock).not.toHaveBeenCalled();

      // Clicking "Back to playing" resumes followPlaying and hides the pill.
      fireEvent.click(followPill);
      expect(
        screen.queryByRole("button", { name: /Back to playing/i }),
      ).toBeNull();
    } finally {
      scroller.remove();
      vi.useRealTimers();
    }
  });
});
