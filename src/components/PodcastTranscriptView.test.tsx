// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { type AudioTrack, usePlayer } from "../player";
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

  afterEach(() => {
    cleanup();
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

  it("seeks player on cue click and supports in-transcript search", () => {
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
    expect(screen.getByText("1/1")).toBeTruthy();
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
});
