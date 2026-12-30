// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { findCaptionWindow } from "../lib/playerCaption";
import type { PodcastTranscriptCue } from "../types";
import PlayerCaptionStrip from "./PlayerCaptionStrip";

const CUES: PodcastTranscriptCue[] = [
  {
    startSec: 5,
    endSec: 12,
    speaker: "Host",
    text: "Welcome back to the engineering podcast.",
  },
  {
    startSec: 15,
    endSec: null,
    speaker: "Guest",
    text: "Local-first software keeps data on your device.",
  },
  {
    startSec: 25,
    endSec: 32,
    speaker: null,
    text: "Thanks for listening to today's episode.",
  },
];

describe("findCaptionWindow", () => {
  it("handles empty arrays and non-finite times", () => {
    expect(findCaptionWindow([], 10)).toEqual({
      currentIndex: -1,
      nextIndex: -1,
      currentCue: null,
      nextCue: null,
    });
    expect(findCaptionWindow(CUES, Number.NaN)).toEqual({
      currentIndex: -1,
      nextIndex: -1,
      currentCue: null,
      nextCue: null,
    });
  });

  it("returns upcoming first cue before startSec of cue 0", () => {
    const win = findCaptionWindow(CUES, 2);
    expect(win.currentIndex).toBe(-1);
    expect(win.nextIndex).toBe(0);
    expect(win.currentCue).toBeNull();
    expect(win.nextCue?.text).toBe(CUES[0].text);
  });

  it("locates active cue and next cue via binary search", () => {
    const win = findCaptionWindow(CUES, 8);
    expect(win.currentIndex).toBe(0);
    expect(win.nextIndex).toBe(1);
    expect(win.currentCue).toBe(CUES[0]);
    expect(win.nextCue).toBe(CUES[1]);
  });

  it("handles silent gap between explicit endSec and next startSec", () => {
    const win = findCaptionWindow(CUES, 13.5);
    expect(win.currentIndex).toBe(-1);
    expect(win.nextIndex).toBe(1);
    expect(win.currentCue).toBeNull();
    expect(win.nextCue).toBe(CUES[1]);
  });

  it("keeps cue active until next startSec when endSec is null", () => {
    const win = findCaptionWindow(CUES, 24.9);
    expect(win.currentIndex).toBe(1);
    expect(win.nextIndex).toBe(2);
    expect(win.currentCue).toBe(CUES[1]);
    expect(win.nextCue).toBe(CUES[2]);
  });

  it("returns no cues after the final cue ends", () => {
    const win = findCaptionWindow(CUES, 40);
    expect(win.currentIndex).toBe(-1);
    expect(win.nextIndex).toBe(-1);
    expect(win.currentCue).toBeNull();
    expect(win.nextCue).toBeNull();
  });
});

describe("PlayerCaptionStrip", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders current cue with speaker and next cue preview, and triggers seek on click", () => {
    const onJumpToCue = vi.fn();
    render(
      <PlayerCaptionStrip
        cues={CUES}
        currentTime={8}
        visible={true}
        onJumpToCue={onJumpToCue}
      />,
    );

    const currentBtn = screen.getByRole("button", {
      name: /Replay current line: Welcome back/,
    });
    const nextBtn = screen.getByRole("button", {
      name: /Jump to next line: Local-first software/,
    });
    expect(screen.getByText("Host")).toBeTruthy();
    expect(screen.getByText("Guest")).toBeTruthy();

    fireEvent.click(currentBtn);
    expect(onJumpToCue).toHaveBeenCalledWith(5);

    fireEvent.click(nextBtn);
    expect(onJumpToCue).toHaveBeenCalledWith(15);
  });

  it("shows upcoming cue cleanly during a silent gap and hides when visible is false", () => {
    const onJumpToCue = vi.fn();
    const { rerender } = render(
      <PlayerCaptionStrip
        cues={CUES}
        currentTime={13.5}
        visible={true}
        onJumpToCue={onJumpToCue}
      />,
    );

    const upcomingBtn = screen.getByRole("button", {
      name: /Jump to next line: Local-first software/,
    });
    fireEvent.click(upcomingBtn);
    expect(onJumpToCue).toHaveBeenCalledWith(15);

    rerender(
      <PlayerCaptionStrip
        cues={CUES}
        currentTime={8}
        visible={false}
        onJumpToCue={onJumpToCue}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
