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
});
