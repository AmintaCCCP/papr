// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import i18n from "./i18n";
import {
  setPodcastAsrQueryClient,
  subscribePodcastAsrProgress,
  usePodcastAsr,
} from "./podcastAsr";
import { useUi } from "./store";
import { useToasts } from "./toast";
import type { PodcastAsrProgressEvent, PodcastAsrStatus } from "./types";

const tauriEventMocks = vi.hoisted(() => ({
  handler: null as
    | ((event: { payload: PodcastAsrProgressEvent }) => void)
    | null,
  unlisten: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (
      _event: string,
      cb: (event: { payload: PodcastAsrProgressEvent }) => void,
    ) => {
      tauriEventMocks.handler = cb;
      return tauriEventMocks.unlisten;
    },
  ),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    transcribePodcastAudio: vi.fn(),
    downloadPodcastAsrModel: vi.fn(),
    cancelPodcastAsr: vi.fn(async () => undefined),
  };
});

function makeReadyStatus(): PodcastAsrStatus {
  return {
    modelId: "qwen3-asr-0.6b",
    modelFile: "qwen3-asr-0.6b-q8_0.gguf",
    modelInstalled: true,
    modelSizeBytes: 960_000_000,
    modelExpectedMb: 960,
    binaryInstalled: true,
    platformSupported: true,
    ffmpegAvailable: true,
  };
}

describe("usePodcastAsr store", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tauriEventMocks.handler = null;
    await i18n.changeLanguage("en");
    usePodcastAsr.getState().reset();
    setPodcastAsrQueryClient(null);
    useToasts.getState().clear();
    useUi.setState({ selectedArticleId: null, briefingOpen: false });
  });

  afterEach(() => {
    usePodcastAsr.getState().reset();
    setPodcastAsrQueryClient(null);
  });

  it("tracks transcription progress, invalidates article query, and notifies when completed in background", async () => {
    let onChannelEvent: ((ev: PodcastAsrProgressEvent) => void) | undefined;
    let resolveRun!: () => void;
    let capturedRunId = "";

    vi.mocked(api.transcribePodcastAudio).mockImplementationOnce(
      (_articleId, runId, onEvent) => {
        capturedRunId = runId;
        onChannelEvent = onEvent;
        return new Promise((resolve) => {
          resolveRun = () =>
            resolve({ html: "<section></section>", cues: [], format: "asr" });
        });
      },
    );

    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    useUi.setState({ selectedArticleId: 101 });

    usePodcastAsr.getState().startTranscription(101, {
      queryClient: qc,
      articleTitle: "Episode 101",
    });

    // Duplicate start while running is a no-op.
    usePodcastAsr.getState().startTranscription(101, { queryClient: qc });
    expect(api.transcribePodcastAudio).toHaveBeenCalledTimes(1);

    const started = usePodcastAsr.getState().transcriptions[101];
    expect(started?.status).toBe("running");
    expect(started?.runId).toBe(capturedRunId);

    // Channel progress updates the job.
    onChannelEvent?.({
      runId: capturedRunId,
      stage: "decoding",
      progress: 0.3,
      elapsedSecs: 4,
    });
    expect(usePodcastAsr.getState().transcriptions[101]?.progress?.stage).toBe(
      "decoding",
    );

    // Global Tauri event updates the same job when matched by runId.
    const unsub = subscribePodcastAsrProgress();
    await vi.waitFor(() => {
      expect(tauriEventMocks.handler).not.toBeNull();
    });
    tauriEventMocks.handler?.({
      payload: {
        runId: capturedRunId,
        stage: "transcribing",
        progress: 0.72,
        elapsedSecs: 12,
      },
    });
    expect(usePodcastAsr.getState().transcriptions[101]?.progress?.stage).toBe(
      "transcribing",
    );
    expect(
      usePodcastAsr.getState().transcriptions[101]?.progress?.progress,
    ).toBe(0.72);

    // User switches to another article before transcription completes.
    useUi.setState({ selectedArticleId: 202 });
    resolveRun();

    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().transcriptions[101]).toBeUndefined();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["article", 101],
    });
    expect(useToasts.getState().toasts.at(-1)?.text).toContain("Episode 101");

    unsub();
    expect(tauriEventMocks.unlisten).toHaveBeenCalledTimes(1);
  });

  it("rejects stale channel and global events from canceled or superseded transcription runs", async () => {
    let emitFirst: ((ev: PodcastAsrProgressEvent) => void) | undefined;
    let rejectFirst!: (err: unknown) => void;
    let firstRunId = "";

    let emitSecond: ((ev: PodcastAsrProgressEvent) => void) | undefined;
    let resolveSecond!: () => void;
    let secondRunId = "";

    vi.mocked(api.transcribePodcastAudio)
      .mockImplementationOnce((_articleId, runId, onEvent) => {
        firstRunId = runId;
        emitFirst = onEvent;
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      })
      .mockImplementationOnce((_articleId, runId, onEvent) => {
        secondRunId = runId;
        emitSecond = onEvent;
        return new Promise((resolve) => {
          resolveSecond = () =>
            resolve({ html: "<section></section>", cues: [], format: "asr" });
        });
      });

    usePodcastAsr.getState().startTranscription(55);
    usePodcastAsr.getState().cancelTranscription(55);
    expect(api.cancelPodcastAsr).toHaveBeenCalledWith(firstRunId);

    // Backend acknowledges cancellation -> clears active state.
    rejectFirst({ code: "asrCancelled" });
    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().transcriptions[55]).toBeUndefined();
    });

    // Start a fresh second run for the same episode.
    usePodcastAsr.getState().startTranscription(55);
    expect(usePodcastAsr.getState().transcriptions[55]?.runId).toBe(
      secondRunId,
    );

    emitSecond?.({
      runId: secondRunId,
      stage: "transcribing",
      progress: 0.65,
      elapsedSecs: 10,
    });
    expect(
      usePodcastAsr.getState().transcriptions[55]?.progress?.progress,
    ).toBe(0.65);

    // Late channel event from the first run is rejected.
    emitFirst?.({
      runId: firstRunId,
      stage: "downloading_audio",
      progress: 0.1,
      elapsedSecs: 1,
    });
    // Late global event with the first runId is rejected.
    usePodcastAsr.getState().handleProgressEvent({
      runId: firstRunId,
      stage: "decoding",
      progress: 0.2,
      elapsedSecs: 2,
    });

    expect(usePodcastAsr.getState().transcriptions[55]?.runId).toBe(
      secondRunId,
    );
    expect(usePodcastAsr.getState().transcriptions[55]?.progress?.stage).toBe(
      "transcribing",
    );
    expect(
      usePodcastAsr.getState().transcriptions[55]?.progress?.progress,
    ).toBe(0.65);

    resolveSecond();
    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().transcriptions[55]).toBeUndefined();
    });
  });

  it("deduplicates model downloads, clamps progress monotonically, cancels by runId, and notifies in background", async () => {
    let emitProgress: ((ev: PodcastAsrProgressEvent) => void) | undefined;
    let resolveDownload!: (status: PodcastAsrStatus) => void;
    let capturedRunId = "";

    vi.mocked(api.downloadPodcastAsrModel).mockImplementationOnce(
      (runId, onEvent) => {
        capturedRunId = runId;
        emitProgress = onEvent;
        return new Promise((resolve) => {
          resolveDownload = resolve;
        });
      },
    );

    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    setPodcastAsrQueryClient(qc);

    usePodcastAsr.getState().startModelDownload();
    // Second start while active reuses the in-flight run.
    usePodcastAsr.getState().startModelDownload();
    expect(api.downloadPodcastAsrModel).toHaveBeenCalledTimes(1);
    expect(usePodcastAsr.getState().modelDownload.runId).toBe(capturedRunId);

    emitProgress?.({
      runId: capturedRunId,
      stage: "downloading_model",
      progress: 0.5,
      downloadedBytes: 500_000_000,
      totalBytes: 1_000_000_000,
      elapsedSecs: 5,
    });
    expect(usePodcastAsr.getState().modelDownload.pct).toBe(50);
    expect(usePodcastAsr.getState().modelDownload.bytes).toEqual({
      done: 500_000_000,
      total: 1_000_000_000,
    });

    // Global event with a stale runId is ignored.
    usePodcastAsr.getState().handleProgressEvent({
      runId: "asr-model-stale",
      stage: "downloading_model",
      progress: 0.99,
      downloadedBytes: 990_000_000,
      totalBytes: 1_000_000_000,
      elapsedSecs: 9,
    });
    expect(usePodcastAsr.getState().modelDownload.pct).toBe(50);

    // Lower progress on the active run never moves backwards.
    usePodcastAsr.getState().handleProgressEvent({
      runId: capturedRunId,
      stage: "downloading_model",
      progress: 0.25,
      downloadedBytes: 250_000_000,
      totalBytes: 1_000_000_000,
      elapsedSecs: 6,
    });
    expect(usePodcastAsr.getState().modelDownload.pct).toBe(50);
    expect(usePodcastAsr.getState().modelDownload.bytes?.done).toBe(
      500_000_000,
    );

    // Settings is unmounted (`settingsMounted === false`) when download finishes.
    const status = makeReadyStatus();
    resolveDownload(status);

    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().modelDownload.downloading).toBe(false);
    });
    expect(qc.getQueryData(["podcast-asr-status"])).toEqual(status);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["podcast-asr-status"],
    });
    expect(useToasts.getState().toasts.at(-1)?.text).toBe(
      "Local ASR model downloaded",
    );
  });

  it("surfaces error toast when a background model download fails and allows retry", async () => {
    let rejectFirst!: (err: unknown) => void;
    let resolveSecond!: (status: PodcastAsrStatus) => void;

    vi.mocked(api.downloadPodcastAsrModel)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    usePodcastAsr.getState().setSettingsMounted(false);
    usePodcastAsr.getState().startModelDownload();
    rejectFirst(new Error("network reset"));

    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().modelDownload.downloading).toBe(false);
      expect(usePodcastAsr.getState().modelDownload.error).toContain(
        "network reset",
      );
    });
    expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");

    // Retry clears previous error and starts a fresh run.
    usePodcastAsr.getState().startModelDownload();
    expect(usePodcastAsr.getState().modelDownload.downloading).toBe(true);
    expect(usePodcastAsr.getState().modelDownload.error).toBeNull();

    resolveSecond(makeReadyStatus());
    await vi.waitFor(() => {
      expect(usePodcastAsr.getState().modelDownload.downloading).toBe(false);
    });
  });
});
