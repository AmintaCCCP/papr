// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import i18n from "../i18n";
import { usePodcastAsr } from "../podcastAsr";
import { useUi } from "../store";
import { useToasts } from "../toast";
import SettingsDialog from "./SettingsDialog";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.19.0"),
}));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: vi.fn(async () => []),
    listRules: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    getPodcastAsrStatus: vi.fn(async () => ({
      binaryInstalled: false,
      modelInstalled: false,
      modelSizeBytes: null,
      modelDir: "/tmp/papr/asr/models",
      expectedModelSizeBytes: 960_000_000,
      modelId: "cstr/qwen3-asr-0.6b-GGUF",
      modelFile: "qwen3-asr-0.6b-q8_0.gguf",
    })),
    getPodcastAsrConfig: vi.fn(async () => ({
      mode: "local" as const,
      language: "auto",
      cloudProvider: "doubao" as const,
      cloudBaseUrl:
        "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash",
      cloudModel: "bigmodel",
      hasCloudApiKey: false,
    })),
    savePodcastAsrConfig: vi.fn(async (input) => ({
      mode: input.mode,
      language: input.language,
      cloudProvider: input.cloudProvider,
      cloudBaseUrl: input.cloudBaseUrl,
      cloudModel: input.cloudModel,
      hasCloudApiKey: input.cloudApiKey !== undefined,
    })),
    downloadPodcastAsrModel: vi.fn(async () => ({
      binaryInstalled: true,
      modelInstalled: true,
      modelSizeBytes: 960_000_000,
      modelDir: "/tmp/papr/asr/models",
      expectedModelSizeBytes: 960_000_000,
      modelId: "cstr/qwen3-asr-0.6b-GGUF",
      modelFile: "qwen3-asr-0.6b-q8_0.gguf",
    })),
    deletePodcastAsrModel: vi.fn(async () => undefined),
    cancelPodcastAsr: vi.fn(async () => false),
    listPodcastDownloads: vi.fn(async () => []),
    deletePodcastDownload: vi.fn(async () => true),
  };
});

function renderPodcastSettings() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection="podcast"
        onClose={() => {}}
        onToast={() => {}}
        onAddFeed={() => {}}
        onOpenMarketplace={() => {}}
      />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  usePodcastAsr.getState().reset();
  useToasts.getState().clear();
  useUi.getState().setPref({
    podcastSubtitleMode: "original",
    podcastAutoTranslate: false,
    podcastAutoFollow: true,
    podcastShowInlineTimestamps: true,
    podcastAutoPlayNext: true,
    podcastDefaultTab: "transcript",
    podcastStudyTabsEnabled: true,
    podcastAsrMode: "local",
    podcastAsrLanguage: "auto",
    podcastAsrCloudProvider: "doubao",
  });
});

afterEach(() => {
  cleanup();
});

describe("Podcast Settings", () => {
  it("exposes expected defaults and persists updates via SettingsDialog", () => {
    const initial = useUi.getState().prefs;
    expect(initial.podcastSubtitleMode).toBe("original");
    expect(initial.podcastAutoTranslate).toBe(false);
    expect(initial.podcastAutoFollow).toBe(true);
    expect(initial.podcastShowInlineTimestamps).toBe(true);
    expect(initial.podcastAutoPlayNext).toBe(true);
    expect(initial.podcastDefaultTab).toBe("transcript");
    expect(initial.podcastStudyTabsEnabled).toBe(true);
    expect(initial.podcastAsrMode).toBe("local");
    expect(initial.podcastAsrLanguage).toBe("auto");
    expect(initial.podcastAsrCloudProvider).toBe("doubao");

    renderPodcastSettings();

    expect(screen.getByText("Subtitles & Transcript")).toBeTruthy();
    expect(screen.getByText("Guided Reading & Deep Read")).toBeTruthy();
    expect(screen.getByText("Playback")).toBeTruthy();
    expect(screen.getByText("Audio Transcription (ASR)")).toBeTruthy();

    // Toggle Auto-translate podcast transcripts ON
    const switches = screen.getAllByRole("checkbox");
    expect(switches).toHaveLength(5);
    fireEvent.click(switches[0]); // podcastAutoTranslate
    expect(useUi.getState().prefs.podcastAutoTranslate).toBe(true);
    expect(localStorage.getItem("pref.podcastAutoTranslate")).toBe("1");

    // Toggle Auto-follow OFF
    fireEvent.click(switches[1]); // podcastAutoFollow
    expect(useUi.getState().prefs.podcastAutoFollow).toBe(false);
    expect(localStorage.getItem("pref.podcastAutoFollow")).toBe("0");

    // Change default subtitle display mode to Bilingual
    const selects = screen.getAllByRole("combobox");
    expect(selects).toHaveLength(3);
    fireEvent.change(selects[0], { target: { value: "bilingual" } });
    expect(useUi.getState().prefs.podcastSubtitleMode).toBe("bilingual");
    expect(localStorage.getItem("pref.podcastSubtitleMode")).toBe("bilingual");

    // Change default podcast reading tab to Guide (selects[1] is ASR language)
    fireEvent.change(selects[2], { target: { value: "guide" } });
    expect(useUi.getState().prefs.podcastDefaultTab).toBe("guide");
    expect(localStorage.getItem("pref.podcastDefaultTab")).toBe("guide");
  });

  it("switches between Local and Cloud ASR presets and persists provider config", async () => {
    renderPodcastSettings();

    await waitFor(() => {
      expect(api.getPodcastAsrConfig).toHaveBeenCalled();
    });
    expect(screen.getByText("Qwen3-ASR 0.6B (GGUF · Q8_0)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download Model" })).toBeTruthy();

    const tablist = screen.getByRole("tablist", {
      name: "Transcription engine",
    });
    expect(tablist).toBeTruthy();
    const localTab = screen.getByRole("tab", { name: "Local (On-Device)" });
    const cloudTab = screen.getByRole("tab", { name: "Cloud API" });
    expect(localTab.getAttribute("aria-selected")).toBe("true");
    expect(localTab.classList.contains("active")).toBe(true);
    expect(cloudTab.getAttribute("aria-selected")).toBe("false");
    expect(cloudTab.classList.contains("active")).toBe(false);

    // Switch to Cloud API mode
    fireEvent.click(cloudTab);
    await waitFor(() => {
      expect(useUi.getState().prefs.podcastAsrMode).toBe("cloud");
      expect(screen.getByText("Cloud ASR provider")).toBeTruthy();
      expect(cloudTab.getAttribute("aria-selected")).toBe("true");
      expect(cloudTab.classList.contains("active")).toBe(true);
      expect(localTab.getAttribute("aria-selected")).toBe("false");
      expect(localTab.classList.contains("active")).toBe(false);
    });

    // Select Groq preset (selects[2] is cloud ASR provider)
    const selects = screen.getAllByRole("combobox");
    expect(selects.length).toBeGreaterThanOrEqual(4);
    fireEvent.change(selects[2], { target: { value: "groq" } });

    await waitFor(() => {
      expect(api.savePodcastAsrConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "cloud",
          cloudProvider: "groq",
          cloudBaseUrl: "https://api.groq.com/openai/v1",
          cloudModel: "whisper-large-v3-turbo",
        }),
      );
    });

    // API key input starts masked and can be revealed
    const keyInput = screen.getByPlaceholderText(
      "Paste your API key…",
    ) as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(keyInput.type).toBe("text");
    fireEvent.change(keyInput, { target: { value: "gsk_test_123" } });
    fireEvent.blur(keyInput);

    await waitFor(() => {
      expect(api.savePodcastAsrConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          cloudProvider: "groq",
          cloudApiKey: "gsk_test_123",
        }),
      );
    });
    // Once saved, the write-only key is cleared from the input and only the
    // saved marker is shown.
    await waitFor(() => {
      expect(keyInput.value).toBe("");
      expect(keyInput.placeholder).toBe("Saved — paste a new key to replace…");
    });
  });

  it("keeps model download progress monotonic across progress events", async () => {
    let emitProgress:
      | ((ev: {
          runId: string;
          stage: "downloading_binary" | "downloading_model";
          progress: number;
          downloadedBytes?: number;
          totalBytes?: number;
          elapsedSecs: number;
        }) => void)
      | undefined;
    let resolveDownload!: (
      status: Awaited<ReturnType<typeof api.downloadPodcastAsrModel>>,
    ) => void;
    vi.mocked(api.downloadPodcastAsrModel).mockImplementationOnce(
      (_runId, onEvent) => {
        emitProgress = onEvent as typeof emitProgress;
        return new Promise((resolve) => {
          resolveDownload = resolve;
        });
      },
    );

    renderPodcastSettings();
    await waitFor(() => {
      expect(api.getPodcastAsrConfig).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Download Model" }));
    await waitFor(() => {
      expect(screen.getByRole("progressbar")).toBeTruthy();
    });

    emitProgress?.({
      runId: "r1",
      stage: "downloading_model",
      progress: 0.42,
      downloadedBytes: 420_000_000,
      totalBytes: 1_000_000_000,
      elapsedSecs: 2,
    });
    await waitFor(() => {
      expect(
        screen.getByRole("progressbar").getAttribute("aria-valuenow"),
      ).toBe("42");
    });

    // A lower progress event (e.g. retry hiccup) must never move the bar backwards.
    emitProgress?.({
      runId: "r1",
      stage: "downloading_model",
      progress: 0.15,
      downloadedBytes: 150_000_000,
      totalBytes: 1_000_000_000,
      elapsedSecs: 3,
    });
    await waitFor(() => {
      expect(
        screen.getByRole("progressbar").getAttribute("aria-valuenow"),
      ).toBe("42");
    });

    // When real Content-Length is smaller than an earlier estimate, done must be clamped to total.
    emitProgress?.({
      runId: "r1",
      stage: "downloading_model",
      progress: 1.0,
      downloadedBytes: 300 * 1024 * 1024,
      totalBytes: 300 * 1024 * 1024,
      elapsedSecs: 4,
    });
    await waitFor(() => {
      expect(
        screen.getByRole("progressbar").getAttribute("aria-valuenow"),
      ).toBe("100");
      expect(screen.getByText("300 MB / 300 MB · 100%")).toBeTruthy();
    });

    resolveDownload({
      binaryInstalled: true,
      modelInstalled: true,
      modelSizeBytes: 960_000_000,
      modelExpectedMb: 960,
      modelId: "qwen3-asr-0.6b",
      modelFile: "qwen3-asr-0.6b-q8_0.gguf",
      platformSupported: true,
      ffmpegAvailable: true,
    });
    await waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
  });

  it("localizes Audio Transcription settings in Chinese and Japanese", async () => {
    await i18n.changeLanguage("zh");
    const { unmount } = renderPodcastSettings();
    expect(screen.getByText("音频转录 (ASR)")).toBeTruthy();
    const zhLocal = screen.getByRole("tab", { name: "本地（离线）" });
    expect(zhLocal.getAttribute("aria-selected")).toBe("true");
    expect(zhLocal.classList.contains("active")).toBe(true);
    unmount();

    await i18n.changeLanguage("ja");
    renderPodcastSettings();
    expect(screen.getByText("音声文字起こし (ASR)")).toBeTruthy();
    const jaLocal = screen.getByRole("tab", {
      name: "ローカル（オンデバイス）",
    });
    expect(jaLocal.getAttribute("aria-selected")).toBe("true");
    expect(jaLocal.classList.contains("active")).toBe(true);
  });

  it("persists local model download progress across dialog close/reopen and cancels the original runId", async () => {
    let emitProgress:
      | ((ev: {
          runId: string;
          stage: "downloading_binary" | "downloading_model";
          progress: number;
          downloadedBytes?: number;
          totalBytes?: number;
          elapsedSecs: number;
        }) => void)
      | undefined;
    let rejectDownload!: (err: unknown) => void;
    let capturedRunId = "";

    vi.mocked(api.downloadPodcastAsrModel).mockImplementationOnce(
      (runId, onEvent) => {
        capturedRunId = runId;
        emitProgress = onEvent as typeof emitProgress;
        return new Promise((_resolve, reject) => {
          rejectDownload = reject;
        });
      },
    );

    const first = renderPodcastSettings();
    await waitFor(() => {
      expect(api.getPodcastAsrConfig).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Download Model" }));
    await waitFor(() => {
      expect(screen.getByRole("progressbar")).toBeTruthy();
    });

    emitProgress?.({
      runId: capturedRunId,
      stage: "downloading_model",
      progress: 0.35,
      downloadedBytes: 350 * 1024 * 1024,
      totalBytes: 1000 * 1024 * 1024,
      elapsedSecs: 4,
    });
    await waitFor(() => {
      expect(
        screen.getByRole("progressbar").getAttribute("aria-valuenow"),
      ).toBe("35");
      expect(screen.getByText("350 MB / 1000 MB · 35%")).toBeTruthy();
    });

    // Close SettingsDialog (unmounts PodcastSection) while download keeps running.
    first.unmount();

    // Progress continues updating in the background store while unmounted.
    emitProgress?.({
      runId: capturedRunId,
      stage: "downloading_model",
      progress: 0.62,
      downloadedBytes: 620 * 1024 * 1024,
      totalBytes: 1000 * 1024 * 1024,
      elapsedSecs: 8,
    });

    // Reopen Settings on the Podcast tab — progress bar, bytes, and Cancel are restored.
    renderPodcastSettings();
    await waitFor(() => {
      expect(
        screen.getByRole("progressbar").getAttribute("aria-valuenow"),
      ).toBe("62");
      expect(screen.getByText("620 MB / 1000 MB · 62%")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });

    // Clicking Cancel targets the original runId and restores Download Model cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.cancelPodcastAsr).toHaveBeenCalledWith(capturedRunId);

    rejectDownload({ code: "asrCancelled" });
    await waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Download Model" }),
      ).toBeTruthy();
    });
  });

  it("displays Offline Downloads storage usage, validates and saves podcast_cache_quota_mb, deletes episodes, and confirms Clear all", async () => {
    let cachedItems = [
      {
        articleId: 501,
        url: "https://cdn.example.com/ep-501.mp3",
        filePath: "/cache/episode-501.mp3",
        mimeType: "audio/mpeg",
        totalBytes: 10 * 1024 * 1024,
        downloadedBytes: 10 * 1024 * 1024,
        status: "completed",
        error: null,
        createdAt: "2026-12-20T00:00:00Z",
        lastAccessedAt: "2026-12-20T00:00:00Z",
      },
      {
        articleId: 502,
        url: "https://cdn.example.com/ep-502.mp3",
        filePath: "/cache/episode-502.mp3",
        mimeType: "audio/mpeg",
        totalBytes: 20 * 1024 * 1024,
        downloadedBytes: 20 * 1024 * 1024,
        status: "completed",
        error: null,
        createdAt: "2026-12-21T00:00:00Z",
        lastAccessedAt: "2026-12-21T00:00:00Z",
      },
    ];

    vi.mocked(api.getSetting).mockImplementation(async (key: string) =>
      key === "podcast_cache_quota_mb" ? "1024" : null,
    );
    vi.mocked(api.listPodcastDownloads).mockImplementation(async () => [
      ...cachedItems,
    ]);
    vi.mocked(api.deletePodcastDownload).mockImplementation(
      async (articleId: number) => {
        cachedItems = cachedItems.filter((it) => it.articleId !== articleId);
        return true;
      },
    );

    renderPodcastSettings();

    expect(screen.getByText("Offline Downloads")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("Episode #501")).toBeTruthy();
      expect(screen.getByText("Episode #502")).toBeTruthy();
      expect(
        screen.getByText("30.0 MB used of 1.00 GB quota (2 episodes)"),
      ).toBeTruthy();
    });

    // Reject quota below 64 MiB minimum without calling setSetting.
    const quotaInput = screen.getByRole("spinbutton", {
      name: "Cache quota (MB)",
    }) as HTMLInputElement;
    expect(quotaInput.value).toBe("1024");

    fireEvent.change(quotaInput, { target: { value: "32" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      screen.getByText("Enter a whole number of at least 64 MB."),
    ).toBeTruthy();
    expect(api.setSetting).not.toHaveBeenCalledWith(
      "podcast_cache_quota_mb",
      expect.anything(),
    );

    // Save a valid quota.
    fireEvent.change(quotaInput, { target: { value: "4096" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(api.setSetting).toHaveBeenCalledWith(
        "podcast_cache_quota_mb",
        "4096",
      );
    });

    // Delete a single cached episode.
    const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
    expect(deleteButtons).toHaveLength(2);
    fireEvent.click(deleteButtons[0]);
    await waitFor(() => {
      expect(api.deletePodcastDownload).toHaveBeenCalledWith(501);
      expect(screen.queryByText("Episode #501")).toBeNull();
      expect(screen.getByText("Episode #502")).toBeTruthy();
    });

    // Confirmed Clear all opens ConfirmDialog with Cancel focused first.
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("20.0 MB");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );

    // Confirming clears remaining cached episodes.
    const confirmClearBtns = screen.getAllByRole("button", {
      name: "Clear all",
    });
    fireEvent.click(confirmClearBtns[confirmClearBtns.length - 1]);

    await waitFor(() => {
      expect(api.deletePodcastDownload).toHaveBeenCalledWith(502);
      expect(
        screen.getByText("No episodes downloaded for offline playback."),
      ).toBeTruthy();
    });
  });
});
