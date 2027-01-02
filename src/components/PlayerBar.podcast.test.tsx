// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { type AudioTrack, usePlayer } from "../player";
import { useUi } from "../store";
import PlayerBar from "./PlayerBar";

vi.mock("../api", () => ({
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
}));

const ep1: AudioTrack = {
  kind: "audio",
  articleId: 201,
  title: "Designing Calm Readers",
  feedTitle: "Editorial Pod",
  src: "https://example.com/calm.mp3",
  durationSecs: 1800,
};

const ep2: AudioTrack = {
  kind: "audio",
  articleId: 202,
  title: "Audio Transcripts at Scale",
  feedTitle: "Editorial Pod",
  src: "https://example.com/transcripts.mp3",
  durationSecs: 2400,
};

describe("PlayerBar podcast features", () => {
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
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("restores saved position on metadata load and auto-advances Up Next queue on ended", () => {
    usePlayer.getState().savePosition(201, 240, 1800);
    usePlayer.getState().enqueue(ep2);
    usePlayer.getState().play(ep1);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    expect(audio).toBeTruthy();

    Object.defineProperty(audio, "duration", {
      value: 1800,
      configurable: true,
    });
    fireEvent.loadedMetadata(audio);

    expect(audio.currentTime).toBe(240);
    expect(usePlayer.getState().currentTime).toBe(240);

    // Finishing ep1 clears its saved position and auto-advances to ep2.
    fireEvent.ended(audio);
    expect(usePlayer.getState().getSavedPosition(201)).toBeNull();
    expect(usePlayer.getState().track?.articleId).toBe(202);
    expect(usePlayer.getState().queue).toHaveLength(0);
  });

  it("pauses on episode end when sleep timer is set to end of episode", () => {
    usePlayer.getState().enqueue(ep2);
    usePlayer.getState().play(ep1);

    const { container } = render(<PlayerBar />);
    const sleepBtn = screen.getByRole("button", { name: /sleep timer/i });
    fireEvent.click(sleepBtn);
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /end of episode/i }),
    );

    expect(usePlayer.getState().sleepTimer).toEqual({
      mode: "end_of_episode",
    });

    const audio = container.querySelector("audio") as HTMLAudioElement;
    fireEvent.ended(audio);

    // Must pause instead of advancing queue.
    expect(usePlayer.getState().playing).toBe(false);
    expect(usePlayer.getState().sleepTimer).toBeNull();
    expect(usePlayer.getState().track?.articleId).toBe(201);
    expect(usePlayer.getState().queue).toHaveLength(1);
  });

  it("renders a chapter selector popover, shows active chapter title, and starts playback when a chapter is clicked", () => {
    usePlayer.getState().play({
      ...ep1,
      chapters: [
        { startSec: 60, title: "Welcome" },
        { startSec: 420, title: "Structured Chapters" },
      ],
    });
    // Pause before clicking a chapter to verify clicking resumes playback.
    usePlayer.getState().setPlaying(false);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    const chaptersBtn = screen.getByRole("button", { name: /chapters/i });

    // Before the first chapter starts (time = 0 < 60), trigger falls back to count.
    expect(chaptersBtn.textContent).toContain("2");

    fireEvent.click(chaptersBtn);

    const chapterItem = screen.getByRole("menuitemradio", {
      name: /Structured Chapters/i,
    });
    fireEvent.click(chapterItem);

    expect(audio.currentTime).toBe(420);
    expect(usePlayer.getState().currentTime).toBe(420);
    expect(usePlayer.getState().playing).toBe(true);
    // Active chapter title is now shown on the trigger pill.
    expect(chaptersBtn.textContent).toContain("Structured Chapters");
  });

  it("routes PlayerBar title clicks back to AIBriefingView for spoken briefings", () => {
    useUi.setState({ briefingOpen: false, selectedBriefingId: null });
    usePlayer.getState().play({
      kind: "tts",
      briefingId: 88,
      title: "Morning Digest",
      feedTitle: "AI Briefing",
      sentences: ["Hello world."],
      bodyVersion: "briefing:88:12",
    });

    render(<PlayerBar />);
    const titleBtn = screen.getByRole("button", { name: /Morning Digest/i });
    fireEvent.click(titleBtn);

    expect(useUi.getState().briefingOpen).toBe(true);
    expect(useUi.getState().selectedBriefingId).toBe(88);
  });

  it("renders Up Next queue popover with reorder and remove controls", () => {
    usePlayer.getState().play(ep1);
    usePlayer.getState().enqueue(ep2);

    render(<PlayerBar />);
    const queueBtn = screen.getByRole("button", { name: /up next/i });
    fireEvent.click(queueBtn);

    expect(screen.getByText("Audio Transcripts at Scale")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /remove from queue/i }));
    expect(usePlayer.getState().queue).toHaveLength(0);
  });

  it("stops on episode end when podcastAutoPlayNext preference is disabled", () => {
    useUi.getState().setPref({ podcastAutoPlayNext: false });
    usePlayer.getState().enqueue(ep2);
    usePlayer.getState().play(ep1);

    const { container } = render(<PlayerBar />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    fireEvent.ended(audio);

    expect(usePlayer.getState().playing).toBe(false);
    expect(usePlayer.getState().track?.articleId).toBe(201);
    expect(usePlayer.getState().queue).toHaveLength(1);
    // Restore default for subsequent tests.
    useUi.getState().setPref({ podcastAutoPlayNext: true });
  });

  it.each([
    ["chapters", /chapters/i, ".player-chapters-popover"],
    ["sleep timer", /sleep timer/i, ".player-sleep-popover"],
    ["queue", /up next/i, ".player-queue-popover"],
  ] as const)(
    "marks %s popover with data-papr-overlay, ignores IME Escape, and dismisses via capture-phase Escape",
    (_label, buttonName, selector) => {
      usePlayer.getState().play({
        ...ep1,
        chapters: [
          { startSec: 0, title: "Intro" },
          { startSec: 120, title: "Main" },
        ],
      });
      usePlayer.getState().enqueue(ep2);

      const bubbleEscape = vi.fn();
      const onBubble = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          bubbleEscape();
        }
      };
      window.addEventListener("keydown", onBubble);

      const { container } = render(<PlayerBar />);
      fireEvent.click(screen.getByRole("button", { name: buttonName }));

      const popover = container.querySelector(selector);
      expect(popover).toBeTruthy();
      expect(popover?.getAttribute("data-papr-overlay")).toBe("popover");

      // IME-composing Escape must not dismiss the popover.
      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      expect(container.querySelector(selector)).toBeTruthy();

      const keyCode229Ev = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      });
      Object.defineProperty(keyCode229Ev, "keyCode", { value: 229 });
      window.dispatchEvent(keyCode229Ev);
      expect(container.querySelector(selector)).toBeTruthy();

      // Normal Escape dismisses the popover and calls preventDefault().
      bubbleEscape.mockClear();
      const escEv = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      });
      act(() => {
        window.dispatchEvent(escEv);
      });

      expect(escEv.defaultPrevented).toBe(true);
      expect(bubbleEscape).not.toHaveBeenCalled();
      expect(container.querySelector(selector)).toBeNull();

      window.removeEventListener("keydown", onBubble);
    },
  );

  it("exposes compliant menuitemradio semantics, role=none list items, and arrow/Home/End navigation for chapters and sleep menus", () => {
    usePlayer.getState().play({
      ...ep1,
      chapters: [
        { startSec: 0, title: "Intro" },
        { startSec: 120, title: "Main" },
        { startSec: 300, title: "Outro" },
      ],
    });

    const { container } = render(<PlayerBar />);
    fireEvent.click(screen.getByRole("button", { name: /chapters/i }));

    const chaptersMenu = screen.getByRole("menu", { name: /chapters/i });
    expect(chaptersMenu.querySelector("ul")?.getAttribute("role")).toBe("none");
    expect(chaptersMenu.querySelector(".player-popover-header")).toBeNull();
    const listItems = Array.from(chaptersMenu.querySelectorAll("li"));
    expect(listItems.every((li) => li.getAttribute("role") === "none")).toBe(
      true,
    );

    const chapterRadios = screen.getAllByRole("menuitemradio");
    expect(chapterRadios[0].getAttribute("aria-checked")).toBe("true");
    expect(chapterRadios[1].getAttribute("aria-checked")).toBe("false");

    chapterRadios[0].focus();
    fireEvent.keyDown(chaptersMenu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(chapterRadios[1]);
    fireEvent.keyDown(chaptersMenu, { key: "End" });
    expect(document.activeElement).toBe(chapterRadios[2]);
    fireEvent.keyDown(chaptersMenu, { key: "Home" });
    expect(document.activeElement).toBe(chapterRadios[0]);

    // Sleep timer menu
    fireEvent.click(screen.getByRole("button", { name: /sleep timer/i }));
    const sleepMenu = screen.getByRole("menu", { name: /sleep timer/i });
    expect(sleepMenu.querySelector(".player-popover-header")).toBeNull();
    const endOfEp = screen.getByRole("menuitemradio", {
      name: /end of episode/i,
    });
    fireEvent.click(endOfEp);

    fireEvent.click(screen.getByRole("button", { name: /sleep timer/i }));
    expect(
      screen
        .getByRole("menuitemradio", { name: /end of episode/i })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(container.querySelector(".player-sleep-popover")).toBeTruthy();
  });
});
