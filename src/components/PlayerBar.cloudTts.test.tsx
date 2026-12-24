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
import "../i18n";
import {
  consumeSettingsScrollTarget,
  SETTINGS_OPEN_EVENT,
} from "../lib/settingsNav";
import { usePlayer } from "../player";
import PlayerBar from "./PlayerBar";

const h = vi.hoisted(() => ({
  getTtsEngineStatus: vi.fn(async () => ({
    mode: "cloud",
    useCloud: true,
    missingCloudKey: false,
  })),
  synthesizeTtsSpeech: vi.fn(async (_text: string) => ({
    mimeType: "audio/mpeg",
    audioBase64: "SUQzAw==",
  })),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getTtsEngineStatus: h.getTtsEngineStatus,
    synthesizeTtsSpeech: h.synthesizeTtsSpeech,
  };
});

describe("PlayerBar Cloud TTS", () => {
  const originalSynth = window.speechSynthesis;
  const originalUtterance = globalThis.SpeechSynthesisUtterance;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let speakMock: ReturnType<typeof vi.fn>;
  let blobCounter = 0;

  beforeEach(() => {
    localStorage.clear();
    usePlayer.getState().close();
    usePlayer.getState().setRate(1);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    h.getTtsEngineStatus.mockReset().mockResolvedValue({
      mode: "cloud",
      useCloud: true,
      missingCloudKey: false,
    });
    h.synthesizeTtsSpeech.mockReset().mockResolvedValue({
      mimeType: "audio/mpeg",
      audioBase64: "SUQzAw==",
    });

    speakMock = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: {
        speak: speakMock,
        cancel: vi.fn(),
        getVoices: () => [
          {
            voiceURI: "en-alex",
            name: "Alex",
            lang: "en-US",
            default: true,
            localService: true,
          },
        ],
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    (
      globalThis as unknown as {
        SpeechSynthesisUtterance: unknown;
      }
    ).SpeechSynthesisUtterance = class {
      text: string;
      rate = 1;
      lang = "";
      voice: SpeechSynthesisVoice | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    };

    blobCounter = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => `blob:cloud-tts-${++blobCounter}`),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });

    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve(),
    );
  });

  afterEach(() => {
    cleanup();
    usePlayer.getState().close();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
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
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: originalCreateObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: originalRevokeObjectURL,
    });
  });

  it("synthesizes via cloud TTS, prefetches next sentence, hides OS voice selector, and advances on ended", async () => {
    usePlayer.getState().play({
      kind: "tts",
      articleId: 10,
      title: "Cloud Article",
      feedTitle: "Feed",
      sentences: ["First cloud sentence.", "Second cloud sentence."],
      bodyVersion: "v1",
    });

    const { container } = render(<PlayerBar />);

    await waitFor(() =>
      expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith(
        "First cloud sentence.",
      ),
    );
    // Background prefetch of sentence 2
    await waitFor(() =>
      expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith(
        "Second cloud sentence.",
      ),
    );

    // OS-only voice picker is hidden when cloud TTS is active
    expect(container.querySelector(".player-voice")).toBeNull();
    expect(speakMock).not.toHaveBeenCalled();

    // Cloud audio element receives the blob URL and advances on ended
    const audioEls = container.querySelectorAll("audio");
    const cloudAudio = Array.from(audioEls).find((el) =>
      el.src.includes("blob:cloud-tts-"),
    );
    expect(cloudAudio).toBeTruthy();

    act(() => {
      fireEvent.ended(cloudAudio!);
    });
    await waitFor(() => expect(screen.getByText("2 / 2")).toBeTruthy());
  });

  it("surfaces cloud synthesis errors with Retry without falling back to OS speech", async () => {
    h.synthesizeTtsSpeech.mockRejectedValueOnce(new Error("401 Unauthorized"));

    usePlayer.getState().play({
      kind: "tts",
      articleId: 11,
      title: "Cloud Error",
      feedTitle: "Feed",
      sentences: ["Broken sentence."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy(),
    );
    expect(usePlayer.getState().playing).toBe(false);
    expect(speakMock).not.toHaveBeenCalled();
  });

  it("shows missing API key error when cloud mode is configured without a key", async () => {
    h.getTtsEngineStatus.mockResolvedValue({
      mode: "cloud",
      useCloud: false,
      missingCloudKey: true,
    });
    h.synthesizeTtsSpeech.mockRejectedValueOnce({ code: "aiNotConfigured" });

    usePlayer.getState().play({
      kind: "tts",
      articleId: 12,
      title: "Missing Key",
      feedTitle: "Feed",
      sentences: ["Hello world."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);

    await waitFor(() =>
      expect(screen.getByRole("status").textContent?.length).toBeGreaterThan(0),
    );
    expect(usePlayer.getState().playing).toBe(false);
    expect(speakMock).not.toHaveBeenCalled();
  });

  it("refreshes TTS engine status on papr:tts-config-changed event", async () => {
    h.getTtsEngineStatus.mockResolvedValue({
      mode: "system",
      useCloud: false,
      missingCloudKey: false,
    });

    usePlayer.getState().play({
      kind: "tts",
      articleId: 13,
      title: "Live Switch",
      feedTitle: "Feed",
      sentences: ["Switch sentence."],
      bodyVersion: "v1",
    });

    render(<PlayerBar />);
    await waitFor(() => expect(h.getTtsEngineStatus).toHaveBeenCalled());
    const callsBefore = h.getTtsEngineStatus.mock.calls.length;

    h.getTtsEngineStatus.mockResolvedValue({
      mode: "cloud",
      useCloud: true,
      missingCloudKey: false,
    });
    act(() => {
      window.dispatchEvent(new Event("papr:tts-config-changed"));
    });

    await waitFor(() =>
      expect(h.getTtsEngineStatus.mock.calls.length).toBeGreaterThan(
        callsBefore,
      ),
    );
    await waitFor(() =>
      expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith("Switch sentence."),
    );
  });

  it("shows aria-busy loading state while cloud synthesis is pending and clears once playing", async () => {
    let resolveSynth:
      | ((value: { mimeType: string; audioBase64: string }) => void)
      | null = null;
    h.synthesizeTtsSpeech.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSynth = res;
        }),
    );

    usePlayer.getState().play({
      kind: "tts",
      articleId: 14,
      title: "Loading Article",
      feedTitle: "Feed",
      sentences: ["Slow cloud sentence."],
      bodyVersion: "v1",
    });

    const { container } = render(<PlayerBar />);

    await waitFor(() => expect(h.synthesizeTtsSpeech).toHaveBeenCalled());
    const playBtn = container.querySelector<HTMLButtonElement>(
      "button.player-btn.play",
    )!;
    expect(playBtn.getAttribute("aria-busy")).toBe("true");
    expect(playBtn.getAttribute("aria-label")).toBe("Synthesizing speech…");
    expect(container.querySelector(".player-spinner")).not.toBeNull();

    await act(async () => {
      resolveSynth?.({ mimeType: "audio/mpeg", audioBase64: "SUQzAw==" });
    });

    await waitFor(() => {
      expect(playBtn.getAttribute("aria-busy")).toBeNull();
      expect(playBtn.getAttribute("aria-label")).toBe("Pause");
    });
    expect(container.querySelector(".player-spinner")).toBeNull();
  });

  it("renders tooltip, settings shortcut, and clears cloud TTS error on papr:tts-config-changed", async () => {
    const longError =
      "Cloud TTS synthesis failed: HTTP 401 Unauthorized: Incorrect API key provided";
    h.synthesizeTtsSpeech.mockRejectedValueOnce(new Error(longError));

    usePlayer.getState().play({
      kind: "tts",
      articleId: 15,
      title: "Recovery Article",
      feedTitle: "Feed",
      sentences: ["Recoverable sentence.", "Second sentence."],
      bodyVersion: "v1",
    });

    const openListener = vi.fn();
    window.addEventListener(SETTINGS_OPEN_EVENT, openListener);

    const { container } = render(<PlayerBar />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy(),
    );

    const errorTextEl =
      container.querySelector<HTMLSpanElement>(".player-error-text");
    expect(errorTextEl?.getAttribute("title")).toContain(longError);

    const settingsBtn = screen.getByRole("button", { name: "Speech settings" });
    fireEvent.click(settingsBtn);
    expect(openListener).toHaveBeenCalledTimes(1);
    const evt = openListener.mock.calls[0][0] as CustomEvent<string>;
    expect(evt.detail).toBe("ai");
    expect(consumeSettingsScrollTarget("briefing-tts-section")).toBe(true);
    window.removeEventListener(SETTINGS_OPEN_EVENT, openListener);

    // Updating TTS config clears the stale error and restores the sentence scrubber.
    act(() => {
      window.dispatchEvent(new Event("papr:tts-config-changed"));
    });

    await waitFor(() => {
      expect(container.querySelector(".player-error")).toBeNull();
      expect(container.querySelector(".player-scrub")).not.toBeNull();
    });
  });

  it("cancels in-flight cloud synthesis when papr:tts-config-changed fires so stale audio or errors are ignored", async () => {
    let rejectStale: ((err: Error) => void) | null = null;
    h.synthesizeTtsSpeech.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectStale = rej;
        }),
    );

    usePlayer.getState().play({
      kind: "tts",
      articleId: 16,
      title: "Stale Config Article",
      feedTitle: "Feed",
      sentences: ["Sentence using old voice."],
      bodyVersion: "v1",
    });

    const { container } = render(<PlayerBar />);
    await waitFor(() => expect(h.synthesizeTtsSpeech).toHaveBeenCalled());

    const playBtn = container.querySelector<HTMLButtonElement>(
      "button.player-btn.play",
    )!;
    expect(playBtn.getAttribute("aria-busy")).toBe("true");

    act(() => {
      window.dispatchEvent(new Event("papr:tts-config-changed"));
    });

    await waitFor(() => {
      expect(playBtn.getAttribute("aria-busy")).toBeNull();
      expect(usePlayer.getState().playing).toBe(false);
    });

    // Late rejection from the invalidated request must not surface a stale error.
    await act(async () => {
      rejectStale?.(new Error("HTTP 401 Unauthorized: old key"));
    });

    expect(container.querySelector(".player-error")).toBeNull();
  });
});
