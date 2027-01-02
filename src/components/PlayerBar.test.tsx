// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import "../i18n";
import { usePlayer } from "../player";
import type { PodcastTranscriptResult } from "../types";
import PlayerBar from "./PlayerBar";

class MockUtterance {
  text: string;
  rate = 1;
  volume = 1;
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
    usePlayer.getState().setVolume(1);
    usePlayer.getState().setMuted(false);
    usePlayer.getState().setVoiceUri("");
    usePlayer.getState().setAutoScroll(true);
    usePlayer.getState().setCaptionsEnabled(true);
    usePlayer.getState().clearTranscriptCache();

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

    // Change playback speed via speed popover -> immediately re-speaks current sentence at new rate.
    fireEvent.click(screen.getByRole("button", { name: /Playback speed/i }));
    fireEvent.click(screen.getByRole("button", { name: "1.25×" }));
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

  it("syncs podcast <audio> volume and mute state and persists to localStorage", () => {
    usePlayer.getState().play({
      kind: "audio",
      articleId: 42,
      title: "Podcast Episode",
      feedTitle: "Podcast Show",
      src: "https://example.com/ep42.mp3",
    });

    const { container } = render(<PlayerBar />);
    const audioEl = container.querySelector("audio") as HTMLAudioElement;
    expect(audioEl).toBeTruthy();
    expect(audioEl.volume).toBe(1);
    expect(audioEl.muted).toBe(false);

    const slider = screen.getByRole("slider", { name: /Volume|音量/i });
    fireEvent.change(slider, { target: { value: "0.45" } });
    expect(usePlayer.getState().volume).toBeCloseTo(0.45, 2);
    expect(audioEl.volume).toBeCloseTo(0.45, 2);
    expect(localStorage.getItem("player.volume")).toBe("0.45");

    const muteBtn = screen.getByRole("button", { name: /Mute|静音|ミュート/i });
    fireEvent.click(muteBtn);
    expect(usePlayer.getState().muted).toBe(true);
    expect(audioEl.muted).toBe(true);
    expect(localStorage.getItem("player.muted")).toBe("true");

    const unmuteBtn = screen.getByRole("button", {
      name: /Unmute|取消静音|ミュート解除/i,
    });
    fireEvent.click(unmuteBtn);
    expect(usePlayer.getState().muted).toBe(false);
    expect(audioEl.muted).toBe(false);
    expect(localStorage.getItem("player.muted")).toBe("false");
  });

  it("applies volume and mute state to OS Web Speech utterances", () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 7,
      title: "TTS Article",
      feedTitle: "Blog",
      sentences: ["First sentence.", "Second sentence."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);
    expect(spoken.length).toBe(1);
    expect(spoken[0].volume).toBe(1);

    // Muting applies immediately (volume = 0)
    fireEvent.click(
      screen.getByRole("button", { name: /Mute|静音|ミュート/i }),
    );
    expect(spoken.length).toBe(2);
    expect(spoken[1].volume).toBe(0);

    // Unmuting restores volume immediately
    fireEvent.click(
      screen.getByRole("button", { name: /Unmute|取消静音|ミュート解除/i }),
    );
    expect(spoken.length).toBe(3);
    expect(spoken[2].volume).toBe(1);

    // Adjusting slider + pointerUp commits new volume immediately
    const slider = screen.getByRole("slider", { name: /Volume|音量/i });
    fireEvent.change(slider, { target: { value: "0.35" } });
    fireEvent.mouseUp(slider);
    expect(spoken[spoken.length - 1].volume).toBeCloseTo(0.35, 2);
  });

  it("supports speed popover presets, 0.05x steppers, 1x reset, and Escape close", () => {
    usePlayer.getState().play({
      kind: "audio",
      articleId: 55,
      title: "Speed Test Episode",
      feedTitle: "Podcast",
      src: "https://example.com/speed.mp3",
    });

    render(<PlayerBar />);
    const trigger = screen.getByRole("button", { name: /Playback speed/i });
    fireEvent.click(trigger);

    expect(
      screen.getByRole("dialog", { name: /Playback speed|播放倍速|再生速度/i }),
    ).toBeTruthy();

    // Select 2.5x preset
    fireEvent.click(screen.getByRole("button", { name: "2.5×" }));
    expect(usePlayer.getState().rate).toBe(2.5);

    // Step down by 0.05x -> 2.45x
    fireEvent.click(
      screen.getByRole("button", {
        name: /Decrease speed by 0\.05x|降低 0\.05 倍速|0\.05倍速下げる/i,
      }),
    );
    expect(usePlayer.getState().rate).toBe(2.45);

    // Step up by 0.05x -> 2.5x
    fireEvent.click(
      screen.getByRole("button", {
        name: /Increase speed by 0\.05x|提高 0\.05 倍速|0\.05倍速上げる/i,
      }),
    );
    expect(usePlayer.getState().rate).toBe(2.5);

    // Reset to 1x
    fireEvent.click(
      screen.getByRole("button", { name: /Reset 1×|重置 1×|1×にリセット/i }),
    );
    expect(usePlayer.getState().rate).toBe(1);

    // Close via Escape
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", {
        name: /Playback speed|播放倍速|再生速度/i,
      }),
    ).toBeNull();
  });

  it("enables countdown sleep timer in article and briefing TTS modes without End of episode", async () => {
    vi.useFakeTimers();
    try {
      usePlayer.getState().play({
        kind: "tts",
        briefingId: 9,
        title: "Daily AI Briefing",
        feedTitle: "Briefing",
        sentences: ["Morning summary line one."],
        bodyVersion: "b9",
      });

      render(<PlayerBar />);
      const sleepBtn = screen.getByRole("button", { name: /Sleep timer/i });
      expect(sleepBtn).toBeTruthy();

      fireEvent.click(sleepBtn);
      expect(
        screen.getByRole("menuitemradio", { name: /15 min/i }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("menuitemradio", { name: /End of episode/i }),
      ).toBeNull();

      fireEvent.click(screen.getByRole("menuitemradio", { name: /15 min/i }));
      expect(usePlayer.getState().sleepTimer?.mode).toBe("countdown");
      expect(usePlayer.getState().playing).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(15 * 60 * 1000 + 1500);
      });
      expect(usePlayer.getState().playing).toBe(false);
      expect(usePlayer.getState().sleepTimer).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("debounces OS Web Speech speed slider drags by 150ms, flushes on release, and applies presets/reset/steppers immediately", async () => {
    vi.useFakeTimers();
    try {
      usePlayer.getState().play({
        kind: "tts",
        articleId: 10,
        title: "Speed Debounce Article",
        feedTitle: "Feed",
        sentences: ["Sentence alpha.", "Sentence beta."],
        bodyVersion: "v1",
      });

      render(<PlayerBar />);
      expect(spoken.length).toBe(1);
      expect(spoken[0].rate).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: /Playback speed/i }));
      const slider = screen.getByRole("slider", {
        name: /Fine-tune playback speed|精细调节播放倍速|再生速度を微調整/i,
      });

      // Rapid slider changes must NOT restart speech on every 0.05x tick
      fireEvent.change(slider, { target: { value: "1.05" } });
      fireEvent.change(slider, { target: { value: "1.1" } });
      fireEvent.change(slider, { target: { value: "1.15" } });
      expect(usePlayer.getState().rate).toBe(1.15);
      expect(spoken.length).toBe(1);

      // Advancing 150ms commits the final rate once
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(spoken.length).toBe(2);
      expect(spoken[1].rate).toBe(1.15);

      // Releasing pointer commits immediately without waiting 150ms
      fireEvent.change(slider, { target: { value: "1.45" } });
      expect(spoken.length).toBe(2);
      fireEvent.pointerUp(slider);
      expect(spoken.length).toBe(3);
      expect(spoken[2].rate).toBe(1.45);

      // Preset button applies immediately without waiting 150ms
      fireEvent.click(screen.getByRole("button", { name: "1.5×" }));
      expect(spoken.length).toBe(4);
      expect(spoken[3].rate).toBe(1.5);

      // Stepper button applies immediately
      fireEvent.click(
        screen.getByRole("button", {
          name: /Increase speed by 0\.05x|提高 0\.05 倍速|0\.05倍速上げる/i,
        }),
      );
      expect(spoken.length).toBe(5);
      expect(spoken[4].rate).toBe(1.55);

      // Reset 1x button applies immediately
      fireEvent.click(
        screen.getByRole("button", { name: /Reset 1×|重置 1×|1×にリセット/i }),
      );
      expect(spoken.length).toBe(6);
      expect(spoken[5].rate).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders attached podcast caption strip for audio tracks, persists toggle, caches transcripts, and hides for TTS", async () => {
    const ep1Transcript: PodcastTranscriptResult = {
      cues: [
        { startSec: 0, endSec: 10, speaker: "Alice", text: "Intro line." },
        { startSec: 10, endSec: 20, speaker: "Bob", text: "Second line." },
      ],
      html: "",
      format: "vtt",
    };
    const fetchSpy = vi
      .spyOn(api, "fetchPodcastTranscript")
      .mockResolvedValue(ep1Transcript);

    // TTS track must NOT render captions toggle or caption strip
    usePlayer.getState().play({
      kind: "tts",
      articleId: 100,
      title: "TTS Only",
      feedTitle: "Blog",
      sentences: ["Hello world."],
      bodyVersion: "v1",
    });
    const { rerender } = render(<PlayerBar />);
    expect(
      screen.queryByRole("button", { name: /Podcast captions|播客字幕/i }),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Switch to audio track -> fetches transcript and renders current + next cue
    act(() => {
      usePlayer.getState().play({
        kind: "audio",
        articleId: 201,
        title: "Episode 201",
        feedTitle: "Tech Talk",
        src: "https://example.com/ep201.mp3",
      });
    });

    expect(await screen.findByText("Intro line.")).toBeTruthy();
    expect(screen.getByText("Second line.")).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(201);

    // Clicking next cue seeks to its startSec and ensures playing = true
    act(() => {
      usePlayer.getState().setPlaying(false);
    });
    fireEvent.click(screen.getByRole("button", { name: /Second line\./ }));
    expect(usePlayer.getState().seekTarget).toBe(10);
    expect(usePlayer.getState().playing).toBe(true);

    // Toggling captions off hides strip and persists to localStorage
    const toggleBtn = screen.getByRole("button", {
      name: /Podcast captions|播客字幕/i,
    });
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggleBtn);
    expect(localStorage.getItem("player.captionsEnabled")).toBe("false");
    expect(screen.queryByText("Intro line.")).toBeNull();

    // Toggling back on reuses cached transcript without re-fetching
    fireEvent.click(toggleBtn);
    expect(localStorage.getItem("player.captionsEnabled")).toBe("true");
    expect(screen.getByText("Intro line.")).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    rerender(<PlayerBar />);
  });

  it("prevents stale transcript response from overwriting a newer episode on fast switch and disables toggle when no transcript exists", async () => {
    let resolveSlow!: (v: PodcastTranscriptResult) => void;
    const slowPromise = new Promise<PodcastTranscriptResult>((r) => {
      resolveSlow = r;
    });

    vi.spyOn(api, "fetchPodcastTranscript").mockImplementation(
      async (articleId: number) => {
        if (articleId === 301) return slowPromise;
        if (articleId === 302) {
          return {
            cues: [
              {
                startSec: 0,
                endSec: 15,
                speaker: null,
                text: "Episode 302 cue.",
              },
            ],
            html: "",
            format: "vtt",
          };
        }
        return { cues: [], html: "", format: "none" };
      },
    );

    usePlayer.getState().play({
      kind: "audio",
      articleId: 301,
      title: "Episode 301",
      feedTitle: "Podcast",
      src: "https://example.com/301.mp3",
    });
    render(<PlayerBar />);

    // Quickly switch to episode 302 before 301 resolves
    act(() => {
      usePlayer.getState().play({
        kind: "audio",
        articleId: 302,
        title: "Episode 302",
        feedTitle: "Podcast",
        src: "https://example.com/302.mp3",
      });
    });

    expect(await screen.findByText("Episode 302 cue.")).toBeTruthy();

    // Now episode 301's slow request resolves -> must NOT overwrite 302
    await act(async () => {
      resolveSlow({
        cues: [
          { startSec: 0, endSec: 10, speaker: null, text: "Stale 301 cue." },
        ],
        html: "",
        format: "vtt",
      });
      await slowPromise;
    });

    expect(screen.getByText("Episode 302 cue.")).toBeTruthy();
    expect(screen.queryByText("Stale 301 cue.")).toBeNull();

    // Switch to episode 303 with empty transcript -> strip hidden, toggle disabled
    act(() => {
      usePlayer.getState().play({
        kind: "audio",
        articleId: 303,
        title: "Episode 303",
        feedTitle: "Podcast",
        src: "https://example.com/303.mp3",
      });
    });

    await waitFor(() => {
      const btn = screen.getByRole("button", {
        name: /Podcast captions|播客字幕/i,
      }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
    expect(screen.queryByText("Episode 302 cue.")).toBeNull();
  });
});
