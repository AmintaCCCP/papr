// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type {
  LocalTtsConfig,
  LocalTtsProgressEvent,
  LocalTtsStatus,
} from "../lib/localTtsApi";
import { usePlayer } from "../player";
import type { AiRoutingConfig } from "../types";
import AiSettingsSection from "./AiSettingsSection";
import LocalTtsSettingsPanel from "./LocalTtsSettingsPanel";
import PlayerBar from "./PlayerBar";

const h = vi.hoisted(() => {
  const openUrl = vi.fn(async (_url: string) => {});
  const defaultStatus: LocalTtsStatus = {
    ready: false,
    runtimeInstalled: false,
    modelsInstalled: false,
    jaDictInstalled: false,
    diskUsageBytes: 0,
    runtimeDir: "/tmp/models/tts/neutts/runtime",
    modelsDir: "/tmp/models/tts/neutts/models",
    usingCustomModelDir: false,
    voiceCount: 0,
    activeVoice: "wei",
    activeVoiceNeedsJaDict: false,
    missingItems: ["runtime", "models"],
    hfRepo: "neuphonic/neutts-mini-1",
    hfCommit: "0d00c58515ae2063ef41a9781a64005a0bab6ed0",
  };
  const defaultConfig: LocalTtsConfig = {
    voice: "wei",
    hasHfToken: false,
    hfEndpoint: "",
    customModelDir: "",
  };
  const aiConfig: AiRoutingConfig = {
    strong: {
      provider: "anthropic",
      apiKey: "sk-test",
      model: "",
      baseUrl: "",
    },
    fastEnabled: false,
    fast: {
      provider: "ollama",
      apiKey: "",
      model: "qwen2.5:7b",
      baseUrl: "http://127.0.0.1:11434/v1",
    },
    taskRoutes: {},
    monthlyLimitUsd: 8,
    warnPct: 80,
    exceededPolicy: "block",
  };

  return {
    openUrl,
    defaultStatus,
    defaultConfig,
    aiConfig,
    getLocalTtsStatus: vi.fn(
      async (): Promise<LocalTtsStatus> => ({
        ...defaultStatus,
      }),
    ),
    getLocalTtsConfig: vi.fn(
      async (): Promise<LocalTtsConfig> => ({
        ...defaultConfig,
      }),
    ),
    saveLocalTtsConfig: vi.fn(
      async (input: {
        voice?: string;
        hfToken?: string;
        hfEndpoint?: string;
        customModelDir?: string;
      }): Promise<LocalTtsConfig> => ({
        voice: input.voice ?? defaultConfig.voice,
        hasHfToken:
          input.hfToken !== undefined
            ? input.hfToken.trim().length > 0
            : defaultConfig.hasHfToken,
        hfEndpoint: input.hfEndpoint ?? defaultConfig.hfEndpoint,
        customModelDir: input.customModelDir ?? defaultConfig.customModelDir,
      }),
    ),
    pickLocalTtsModelDir: vi.fn(
      async (): Promise<string | null> => "/offline/neutts-models",
    ),
    downloadLocalTtsRuntime: vi.fn(
      async (
        _runId: string,
        _onEvent: (ev: LocalTtsProgressEvent) => void,
      ): Promise<LocalTtsStatus> => ({
        ...defaultStatus,
        runtimeInstalled: true,
        diskUsageBytes: 12_000_000,
      }),
    ),
    downloadLocalTtsModels: vi.fn(
      async (
        _runId: string,
        _onEvent: (ev: LocalTtsProgressEvent) => void,
      ): Promise<LocalTtsStatus> => ({
        ...defaultStatus,
        runtimeInstalled: true,
        modelsInstalled: true,
        ready: true,
        diskUsageBytes: 420_000_000,
      }),
    ),
    downloadLocalTtsJaDict: vi.fn(
      async (
        _runId: string,
        _onEvent: (ev: LocalTtsProgressEvent) => void,
      ): Promise<LocalTtsStatus> => ({
        ...defaultStatus,
        runtimeInstalled: true,
        modelsInstalled: true,
        jaDictInstalled: true,
        ready: true,
        diskUsageBytes: 530_000_000,
      }),
    ),
    cancelLocalTtsDownload: vi.fn(async (_runId: string) => {}),
    deleteLocalTtsAssets: vi.fn(
      async (_scope?: string): Promise<LocalTtsStatus> => ({
        ...defaultStatus,
        diskUsageBytes: 0,
      }),
    ),
    testLocalTtsVoice: vi.fn(async (_voiceId?: string, _text?: string) => ({
      audioBase64: "UklGRg==",
      mimeType: "audio/wav",
    })),
    // ../api mocks for AiSettingsSection & PlayerBar integration tests
    getAiRoutingConfig: vi.fn(async () => aiConfig),
    saveAiRoutingConfig: vi.fn(async () => {}),
    getAiUsageSummary: vi.fn(async () => ({
      periodLabel: "2026-12",
      totalRequests: 0,
      localRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cloudEstimatedUsd: 0,
      monthlyLimitUsd: 8,
      warnPct: 80,
      exceededPolicy: "block" as const,
      byTask: [],
    })),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    defaultSummaryPrompt: vi.fn(async () => "default"),
    getTtsEngineStatus: vi.fn(async () => ({
      mode: "local",
      useCloud: false,
      useLocal: true,
      missingCloudKey: false,
      missingLocalAssets: false,
      model: null,
      voice: "wei",
    })),
    synthesizeTtsSpeech: vi.fn(async (_text: string) => ({
      mimeType: "audio/wav",
      audioBase64: "UklGRg==",
    })),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: h.openUrl,
}));

vi.mock("../lib/localTtsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/localTtsApi")>();
  return {
    ...actual,
    getLocalTtsStatus: h.getLocalTtsStatus,
    getLocalTtsConfig: h.getLocalTtsConfig,
    saveLocalTtsConfig: h.saveLocalTtsConfig,
    pickLocalTtsModelDir: h.pickLocalTtsModelDir,
    downloadLocalTtsRuntime: h.downloadLocalTtsRuntime,
    downloadLocalTtsModels: h.downloadLocalTtsModels,
    downloadLocalTtsJaDict: h.downloadLocalTtsJaDict,
    cancelLocalTtsDownload: h.cancelLocalTtsDownload,
    deleteLocalTtsAssets: h.deleteLocalTtsAssets,
    testLocalTtsVoice: h.testLocalTtsVoice,
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getAiRoutingConfig: h.getAiRoutingConfig,
    saveAiRoutingConfig: h.saveAiRoutingConfig,
    getAiUsageSummary: h.getAiUsageSummary,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    defaultSummaryPrompt: h.defaultSummaryPrompt,
    getTtsEngineStatus: h.getTtsEngineStatus,
    synthesizeTtsSpeech: h.synthesizeTtsSpeech,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.openUrl.mockReset().mockResolvedValue(undefined);
  h.getLocalTtsStatus.mockReset().mockResolvedValue({ ...h.defaultStatus });
  h.getLocalTtsConfig.mockReset().mockResolvedValue({ ...h.defaultConfig });
  h.saveLocalTtsConfig.mockClear();
  h.pickLocalTtsModelDir
    .mockReset()
    .mockResolvedValue("/offline/neutts-models");
  h.downloadLocalTtsRuntime.mockReset().mockResolvedValue({
    ...h.defaultStatus,
    runtimeInstalled: true,
    diskUsageBytes: 12_000_000,
  });
  h.downloadLocalTtsModels.mockReset().mockResolvedValue({
    ...h.defaultStatus,
    runtimeInstalled: true,
    modelsInstalled: true,
    ready: true,
    diskUsageBytes: 420_000_000,
  });
  h.downloadLocalTtsJaDict.mockReset().mockResolvedValue({
    ...h.defaultStatus,
    runtimeInstalled: true,
    modelsInstalled: true,
    jaDictInstalled: true,
    ready: true,
    diskUsageBytes: 530_000_000,
  });
  h.cancelLocalTtsDownload.mockClear();
  h.deleteLocalTtsAssets.mockReset().mockResolvedValue({
    ...h.defaultStatus,
    diskUsageBytes: 0,
  });
  h.testLocalTtsVoice.mockReset().mockResolvedValue({
    audioBase64: "UklGRg==",
    mimeType: "audio/wav",
  });
  h.setSetting.mockClear();
  h.getSetting.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  usePlayer.getState().close();
  vi.restoreAllMocks();
});

describe("LocalTtsSettingsPanel", () => {
  it("renders all 22 preset voices grouped by 9 languages, license notice, and previews voice with Blob URL cleanup", async () => {
    h.getLocalTtsStatus.mockResolvedValue({
      ...h.defaultStatus,
      ready: true,
      runtimeInstalled: true,
      modelsInstalled: true,
      diskUsageBytes: 410_000_000,
    });

    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:local-tts-preview-1"),
    });
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeSpy,
    });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    try {
      const { container, unmount } = render(<LocalTtsSettingsPanel />);
      await waitFor(() =>
        expect(
          container.querySelector<HTMLButtonElement>("#local-tts-preview-btn")
            ?.disabled,
        ).toBe(false),
      );

      const select = container.querySelector<HTMLSelectElement>(
        "#local-tts-voice-select",
      )!;
      expect(select.querySelectorAll("optgroup").length).toBe(9);
      expect(select.querySelectorAll("option").length).toBe(22);
      expect(container.textContent).toContain("NeuTTS Open License v1.1");

      // Change voice to amelia and verify persistence
      fireEvent.change(select, { target: { value: "amelia" } });
      await waitFor(() =>
        expect(h.saveLocalTtsConfig).toHaveBeenCalledWith({ voice: "amelia" }),
      );

      // Click Preview Voice
      fireEvent.click(
        container.querySelector<HTMLButtonElement>("#local-tts-preview-btn")!,
      );
      await waitFor(() =>
        expect(h.testLocalTtsVoice).toHaveBeenCalledWith("amelia"),
      );
      await waitFor(() => expect(playSpy).toHaveBeenCalled());
      expect(
        container.querySelector(".local-tts-test-ok")?.textContent,
      ).toMatch(/Preview ready \(\d+ ms\)/);

      unmount();
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-tts-preview-1");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  it("handles write-only HF token save/clear, custom mirror endpoint, and custom local model directory", async () => {
    const { container } = render(<LocalTtsSettingsPanel />);
    await waitFor(() => expect(h.getLocalTtsConfig).toHaveBeenCalled());

    // Gated HF 2-step links do NOT use target="_blank" and invoke Tauri opener
    const linkEls = [...container.querySelectorAll("a")];
    for (const a of linkEls) {
      expect(a.getAttribute("target")).toBeNull();
    }
    const links = linkEls.map((a) => a.getAttribute("href"));
    expect(links).toContain("https://huggingface.co/neuphonic/neutts-mini-1");
    expect(links).toContain("https://huggingface.co/settings/tokens");

    fireEvent.click(linkEls[0]);
    await waitFor(() =>
      expect(h.openUrl).toHaveBeenCalledWith(
        "https://huggingface.co/neuphonic/neutts-mini-1",
      ),
    );
    fireEvent.click(linkEls[1]);
    await waitFor(() =>
      expect(h.openUrl).toHaveBeenCalledWith(
        "https://huggingface.co/settings/tokens",
      ),
    );

    // Advanced details (mirror, offline dir, JA dict) is collapsed by default
    const details = container.querySelector<HTMLDetailsElement>(
      '[data-testid="local-tts-advanced-details"]',
    )!;
    expect(details.open).toBe(false);

    // Save HF token — input clears after write-only save and badge shows saved
    const tokenInput = container.querySelector<HTMLInputElement>(
      "#local-tts-hf-token",
    )!;
    expect(tokenInput.type).toBe("password");
    fireEvent.change(tokenInput, { target: { value: "  hf_secret_abc  " } });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#local-tts-save-token")!,
    );
    await waitFor(() =>
      expect(h.saveLocalTtsConfig).toHaveBeenCalledWith({
        hfToken: "hf_secret_abc",
      }),
    );
    await waitFor(() => expect(tokenInput.value).toBe(""));
    expect(container.textContent).toContain("Token Saved");

    // Clear HF token
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#local-tts-clear-token")!,
    );
    await waitFor(() =>
      expect(h.saveLocalTtsConfig).toHaveBeenCalledWith({ hfToken: "" }),
    );

    // Custom HF mirror endpoint
    const endpointInput = container.querySelector<HTMLInputElement>(
      "#local-tts-hf-endpoint",
    )!;
    fireEvent.change(endpointInput, {
      target: { value: "https://hf-mirror.com" },
    });
    fireEvent.blur(endpointInput);
    await waitFor(() =>
      expect(h.saveLocalTtsConfig).toHaveBeenCalledWith({
        hfEndpoint: "https://hf-mirror.com",
      }),
    );

    // Pick custom local model directory
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#local-tts-pick-dir")!,
    );
    await waitFor(() => expect(h.pickLocalTtsModelDir).toHaveBeenCalled());
    await waitFor(() =>
      expect(h.saveLocalTtsConfig).toHaveBeenCalledWith({
        customModelDir: "/offline/neutts-models",
      }),
    );
  });

  it("shows download progress, supports cancellation, on-demand Japanese dictionary download, and asset cleanup", async () => {
    let resolveDownload!: (val: LocalTtsStatus) => void;
    h.downloadLocalTtsModels.mockImplementation(
      (runId, onEvent) =>
        new Promise<LocalTtsStatus>((resolve) => {
          resolveDownload = resolve;
          onEvent({
            runId,
            stage: "backbone",
            progress: 0.45,
            downloadedBytes: 90_000_000,
            totalBytes: 200_000_000,
            elapsedSecs: 2.5,
            message: null,
          });
        }),
    );

    const onToast = vi.fn();
    const { container } = render(<LocalTtsSettingsPanel onToast={onToast} />);
    await waitFor(() => expect(h.getLocalTtsStatus).toHaveBeenCalled());

    // Start model download and inspect progress bar
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#local-tts-download-models")!,
    );
    const bar = await waitFor(() => {
      const el = container.querySelector('[role="progressbar"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("45");

    // Cancel in-flight download
    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#local-tts-cancel-download")!,
    );
    await waitFor(() => expect(h.cancelLocalTtsDownload).toHaveBeenCalled());

    // Resolve download so UI settles with disk usage
    await act(async () => {
      resolveDownload({
        ...h.defaultStatus,
        runtimeInstalled: true,
        modelsInstalled: true,
        ready: true,
        diskUsageBytes: 420_000_000,
      });
    });

    // Select Japanese voice -> shows Japanese dictionary prompt -> click download ja_dict
    const select = container.querySelector<HTMLSelectElement>(
      "#local-tts-voice-select",
    )!;
    fireEvent.change(select, { target: { value: "haruka" } });
    await waitFor(() =>
      expect(container.querySelector(".local-tts-ja-alert")).not.toBeNull(),
    );

    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        "#local-tts-download-ja-dict",
      )!,
    );
    await waitFor(() => expect(h.downloadLocalTtsJaDict).toHaveBeenCalled());

    // Delete all assets
    const delBtn = container.querySelector<HTMLButtonElement>(
      "#local-tts-delete-assets",
    )!;
    expect(delBtn.disabled).toBe(false);
    fireEvent.click(delBtn);
    await waitFor(() =>
      expect(h.deleteLocalTtsAssets).toHaveBeenCalledWith("all"),
    );
    expect(onToast).toHaveBeenCalledWith("Local NeuTTS assets removed");
  });

  it("renders complete trilingual copy across zh, en, and ja", async () => {
    await i18n.changeLanguage("zh");
    const { container, rerender } = render(<LocalTtsSettingsPanel />);
    expect(container.textContent).toContain("本地神经语音（NeuTTS Mini 1）");
    expect(container.textContent).toContain("零遥测 · 离线合成");

    await i18n.changeLanguage("ja");
    rerender(<LocalTtsSettingsPanel />);
    expect(container.textContent).toContain(
      "ローカル神経音声（NeuTTS Mini 1）",
    );
    expect(container.textContent).toContain("ゼロテレメトリ・オフライン");

    await i18n.changeLanguage("en");
    rerender(<LocalTtsSettingsPanel />);
    expect(container.textContent).toContain("Local Neural TTS (NeuTTS Mini 1)");
    expect(container.textContent).toContain("Zero Telemetry · Offline");
  });

  it("switches AiSettingsSection tts_mode to local and mounts LocalTtsSettingsPanel", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <AiSettingsSection onToast={() => {}} />
      </QueryClientProvider>,
    );

    const modeSelect = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>("#ai-tts-mode");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(modeSelect, { target: { value: "local" } });
    await waitFor(() =>
      expect(h.setSetting).toHaveBeenCalledWith("tts_mode", "local"),
    );
    expect(container.querySelector("#local-tts-panel")).not.toBeNull();
    // Cloud-only API key input is hidden in explicit local mode
    expect(container.querySelector("#ai-tts-apikey")).toBeNull();
  });

  it("routes PlayerBar read-aloud through synthesizeTtsSpeech and prefetch when status.useLocal is true", async () => {
    const originalSynth = window.speechSynthesis;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const speakMock = vi.fn();

    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: {
        speak: speakMock,
        cancel: vi.fn(),
        getVoices: () => [],
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:local-tts-player-1"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    try {
      h.getTtsEngineStatus.mockResolvedValue({
        mode: "local",
        useCloud: false,
        useLocal: true,
        missingCloudKey: false,
        missingLocalAssets: false,
        model: null,
        voice: "wei",
      });

      usePlayer.getState().play({
        kind: "tts",
        articleId: 77,
        title: "Local Neural Article",
        feedTitle: "Feed",
        sentences: ["First local sentence.", "Second local sentence."],
        bodyVersion: "v1",
      });

      render(<PlayerBar />);

      await waitFor(() =>
        expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith(
          "First local sentence.",
        ),
      );
      await waitFor(() =>
        expect(h.synthesizeTtsSpeech).toHaveBeenCalledWith(
          "Second local sentence.",
        ),
      );
      expect(speakMock).not.toHaveBeenCalled();
      expect(screen.getByText("1 / 2")).toBeTruthy();
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      Object.defineProperty(window, "speechSynthesis", {
        configurable: true,
        writable: true,
        value: originalSynth,
      });
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });
});
