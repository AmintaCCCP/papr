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
import { usePlayer } from "../player";
import PlayerBar from "./PlayerBar";

class MockUtterance {
  text: string;
  rate = 1;
  lang = "";
  voice: SpeechSynthesisVoice | null = null;
  onend: (() => void) | null = null;
  onerror: ((ev: { error: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

function makeVoice(
  voiceURI: string,
  name: string,
  lang: string,
  isDefault = false,
): SpeechSynthesisVoice {
  return {
    voiceURI,
    name,
    lang,
    default: isDefault,
    localService: true,
  } as SpeechSynthesisVoice;
}

describe("PlayerBar Web Speech TTS", () => {
  let spoken: MockUtterance[];
  let cancelMock: ReturnType<typeof vi.fn>;
  let speakMock: ReturnType<typeof vi.fn>;
  let mockVoices: SpeechSynthesisVoice[];
  let voicesChangedListeners: Set<() => void>;
  const originalSynth = window.speechSynthesis;
  const originalUtterance = globalThis.SpeechSynthesisUtterance;

  beforeEach(() => {
    localStorage.clear();
    usePlayer.getState().close();
    usePlayer.getState().setRate(1);
    usePlayer.getState().setVoiceUri("");
    usePlayer.getState().setAutoScroll(true);

    spoken = [];
    voicesChangedListeners = new Set();
    mockVoices = [
      makeVoice("en-alex", "Alex", "en-US", true),
      makeVoice("en-sam", "Samantha", "en-US", false),
    ];
    cancelMock = vi.fn();
    speakMock = vi.fn((utt: MockUtterance) => {
      spoken.push(utt);
    });

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: {
        speak: speakMock,
        cancel: cancelMock,
        getVoices: () => mockVoices,
        addEventListener: vi.fn((ev: string, fn: () => void) => {
          if (ev === "voiceschanged") voicesChangedListeners.add(fn);
        }),
        removeEventListener: vi.fn((ev: string, fn: () => void) => {
          if (ev === "voiceschanged") voicesChangedListeners.delete(fn);
        }),
      },
    });
    (
      globalThis as unknown as {
        SpeechSynthesisUtterance: typeof MockUtterance;
      }
    ).SpeechSynthesisUtterance = MockUtterance;

    // jsdom HTMLMediaElement stubs
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve(),
    );
  });

  afterEach(() => {
    cleanup();
    usePlayer.getState().close();
    vi.restoreAllMocks();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: originalSynth,
    });
    (
      globalThis as unknown as {
        SpeechSynthesisUtterance: typeof SpeechSynthesisUtterance;
      }
    ).SpeechSynthesisUtterance = originalUtterance;
  });

  it("speaks sentence by sentence, supports prev/next, speed, voice change, and pause/resume", () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 1,
      title: "Test Article",
      feedTitle: "Feed",
      sentences: ["Sentence one.", "Sentence two.", "Sentence three."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);

    expect(spoken.length).toBe(1);
    expect(spoken[0].text).toBe("Sentence one.");
    expect(spoken[0].rate).toBe(1);
    expect(screen.getByText("1 / 3")).toBeTruthy();

    // Advance naturally when utterance ends.
    act(() => {
      spoken[0].onend?.();
    });
    expect(spoken.length).toBe(2);
    expect(spoken[1].text).toBe("Sentence two.");
    expect(screen.getByText("2 / 3")).toBeTruthy();

    // Change playback speed -> immediately re-speaks current sentence at new rate.
    fireEvent.click(screen.getByRole("button", { name: /Playback speed/i }));
    expect(spoken.length).toBe(3);
    expect(spoken[2].text).toBe("Sentence two.");
    expect(spoken[2].rate).toBe(1.25);

    // Switch voice -> immediately re-speaks current sentence with selected voice.
    fireEvent.change(screen.getByRole("combobox", { name: "Voice" }), {
      target: { value: "en-sam" },
    });
    expect(spoken.length).toBe(4);
    expect(spoken[3].voice?.voiceURI).toBe("en-sam");

    // Next sentence button advances to sentence 3.
    fireEvent.click(screen.getByRole("button", { name: "Next sentence" }));
    expect(spoken.length).toBe(5);
    expect(spoken[4].text).toBe("Sentence three.");
    expect(screen.getByText("3 / 3")).toBeTruthy();

    // Previous sentence button steps back to sentence 2.
    fireEvent.click(screen.getByRole("button", { name: "Previous sentence" }));
    expect(spoken.length).toBe(6);
    expect(spoken[5].text).toBe("Sentence two.");

    // Pause cancels speech without losing position; resume speaks sentence 2 again.
    const cancelBeforePause = cancelMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(cancelMock.mock.calls.length).toBeGreaterThan(cancelBeforePause);
    expect(usePlayer.getState().playing).toBe(false);
    expect(usePlayer.getState().sentenceIndex).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(spoken.length).toBe(7);
    expect(spoken[6].text).toBe("Sentence two.");
  });

  it("cancels TTS when switching to a podcast audio track or on unload", () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 1,
      title: "Test Article",
      feedTitle: "Feed",
      sentences: ["Sentence one."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);
    expect(spoken.length).toBe(1);

    const cancelsBeforeSwitch = cancelMock.mock.calls.length;
    act(() => {
      usePlayer.getState().play({
        kind: "audio",
        articleId: 2,
        title: "Podcast Episode",
        feedTitle: "Podcast",
        src: "https://example.com/ep.mp3",
      });
    });

    expect(cancelMock.mock.calls.length).toBeGreaterThan(cancelsBeforeSwitch);
    expect(screen.getByRole("button", { name: "Back 15s" })).toBeTruthy();

    const cancelsBeforeUnload = cancelMock.mock.calls.length;
    window.dispatchEvent(new Event("beforeunload"));
    expect(cancelMock.mock.calls.length).toBeGreaterThan(cancelsBeforeUnload);
  });

  it("shows a clear fallback error when no voices are available", async () => {
    vi.useFakeTimers();
    try {
      mockVoices = [];
      usePlayer.getState().play({
        kind: "tts",
        articleId: 1,
        title: "Test Article",
        feedTitle: "Feed",
        sentences: ["Sentence one."],
        bodyVersion: "v1",
      });

      render(<PlayerBar />);
      await act(async () => {
        vi.advanceTimersByTime(500);
      });

      expect(
        screen.getByText("No system voices are available for read aloud"),
      ).toBeTruthy();
      expect(usePlayer.getState().playing).toBe(false);
      expect(speakMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears ttsNoVoices when voices arrive late and retries speech exactly once without double cancelSpeech", async () => {
    vi.useFakeTimers();
    try {
      mockVoices = [];
      usePlayer.getState().play({
        kind: "tts",
        articleId: 1,
        title: "Test Article",
        feedTitle: "Feed",
        sentences: ["Sentence one."],
        bodyVersion: "v1",
      });

      render(<PlayerBar />);
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(
        screen.getByText("No system voices are available for read aloud"),
      ).toBeTruthy();

      // Voices arrive late -> clears ttsError without speaking.
      mockVoices = [makeVoice("en-alex", "Alex", "en-US", true)];
      act(() => {
        for (const fn of voicesChangedListeners) fn();
      });
      expect(
        screen.queryByText("No system voices are available for read aloud"),
      ).toBeNull();
      expect(speakMock).not.toHaveBeenCalled();

      // Clicking Play speaks Sentence one once with a single cancelSpeech call.
      cancelMock.mockClear();
      speakMock.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
      expect(speakMock).toHaveBeenCalledTimes(1);
      expect(cancelMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a real speech error for voice-unavailable when voices are already loaded", () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 1,
      title: "Test Article",
      feedTitle: "Feed",
      sentences: ["Sentence one."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);
    expect(spoken.length).toBe(1);

    act(() => {
      spoken[0].onerror?.({ error: "voice-unavailable" });
    });
    expect(usePlayer.getState().playing).toBe(false);
    expect(
      screen.queryByText("No system voices are available for read aloud"),
    ).toBeNull();
    expect(screen.getByText("Couldn't read this article aloud")).toBeTruthy();
  });

  it("clears a synthesis error on retry without cancelling and restarting active speech", () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 1,
      title: "Test Article",
      feedTitle: "Feed",
      sentences: ["Sentence one."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);
    expect(spoken.length).toBe(1);

    // Simulate a transient synthesis error.
    act(() => {
      spoken[0].onerror?.({ error: "synthesis-failed" });
    });
    expect(usePlayer.getState().playing).toBe(false);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    // Resume directly so setTtsError(null) runs inside the speech effect:
    // clearing ttsError must not trigger a second cancelSpeech or second speak.
    cancelMock.mockClear();
    speakMock.mockClear();
    act(() => {
      usePlayer.getState().setPlaying(true);
    });
    expect(speakMock).toHaveBeenCalledTimes(1);
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
