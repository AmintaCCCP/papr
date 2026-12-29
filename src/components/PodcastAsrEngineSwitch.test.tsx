// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import * as localTtsApi from "../lib/localTtsApi";
import {
  asrStageLabelKey,
  formatAsrEngineSummary,
  isTinyAsrReadyForLanguage,
} from "../lib/podcastAsr";
import * as tinyasrApi from "../lib/tinyasrApi";
import type { PodcastAsrConfig, PodcastAsrLocalEngine } from "../types";
import LocalTtsSettingsPanel from "./LocalTtsSettingsPanel";
import PodcastTranscriptView from "./PodcastTranscriptView";
import TinyAsrSettingsPanel from "./TinyAsrSettingsPanel";

vi.mock("../lib/tinyasrApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tinyasrApi")>();
  return {
    ...actual,
    getTinyAsrConfig: vi.fn(),
    getTinyAsrStatus: vi.fn(),
    saveTinyAsrConfig: vi.fn(),
    downloadTinyAsrPack: vi.fn(),
    deleteTinyAsrPack: vi.fn(),
    cancelTinyAsrRun: vi.fn(),
  };
});

vi.mock("../lib/localTtsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/localTtsApi")>();
  return {
    ...actual,
    getLocalTtsStatus: vi.fn(),
    getLocalTtsConfig: vi.fn(),
    saveLocalTtsConfig: vi.fn(),
    downloadLocalTtsRuntime: vi.fn(),
    downloadLocalTtsModels: vi.fn(),
    downloadLocalTtsJaDict: vi.fn(),
    cancelLocalTtsDownload: vi.fn(),
    deleteLocalTtsAssets: vi.fn(),
    pickLocalTtsModelDir: vi.fn(),
    testLocalTtsVoice: vi.fn(),
  };
});

function makeTinyAsrStatus(installedIds: string[]): tinyasrApi.TinyAsrStatus {
  const set = new Set(installedIds);
  return {
    embedded: true,
    vadInstalled: set.has("vad"),
    modelsDir: "/tmp/models/asr/tinyasr",
    totalSizeBytes: installedIds.length * 1024 * 1024,
    packs: [
      {
        id: "vad",
        kind: "core",
        remoteFile: "silero_vad.onnx.gz",
        localFile: "silero_vad.onnx",
        languages: [],
        expectedSizeMb: 1.9,
        installed: set.has("vad"),
        sizeBytes: set.has("vad") ? 2_000_000 : 0,
      },
      {
        id: "zh",
        kind: "language",
        remoteFile: "zh.tzf.gz",
        localFile: "zh.tzf",
        languages: ["zh"],
        expectedSizeMb: 36,
        installed: set.has("zh"),
        sizeBytes: set.has("zh") ? 36_000_000 : 0,
      },
      {
        id: "en-es-it-pt",
        kind: "language",
        remoteFile: "en-es-it-pt.tzf.gz",
        localFile: "en-es-it-pt.tzf",
        languages: ["en", "es", "it", "pt"],
        expectedSizeMb: 31,
        installed: set.has("en-es-it-pt"),
        sizeBytes: set.has("en-es-it-pt") ? 31_000_000 : 0,
      },
    ],
  };
}

function SettingsAndDetailHarness({
  initialConfig,
  initialTinyAsrStatus,
  onStartAsr,
}: {
  initialConfig: PodcastAsrConfig;
  initialTinyAsrStatus: tinyasrApi.TinyAsrStatus;
  onStartAsr: () => void;
}) {
  const [cfg, setCfg] = useState<PodcastAsrConfig>(initialConfig);
  const [tinyStatus, setTinyStatus] =
    useState<tinyasrApi.TinyAsrStatus>(initialTinyAsrStatus);
  const scrollRef = createRef<HTMLDivElement>();

  useEffect(() => {
    const onChanged = () => {
      void Promise.all([
        tinyasrApi.getTinyAsrConfig(),
        tinyasrApi.getTinyAsrStatus(),
      ]).then(([nextCfg, nextSt]) => {
        setCfg(nextCfg as PodcastAsrConfig);
        setTinyStatus(nextSt);
      });
    };
    window.addEventListener("papr:podcast-asr-changed", onChanged);
    return () => {
      window.removeEventListener("papr:podcast-asr-changed", onChanged);
    };
  }, []);

  const localEngine: PodcastAsrLocalEngine = cfg.localEngine ?? "qwen3";
  const engineLabel = formatAsrEngineSummary(
    cfg.mode,
    cfg.cloudProvider,
    (k) => i18n.t(k),
    localEngine,
  );
  const missingTinyAsr =
    cfg.mode === "local" &&
    localEngine === "tinyasr" &&
    !isTinyAsrReadyForLanguage(tinyStatus, cfg.language);

  return (
    <div>
      <TinyAsrSettingsPanel
        language={i18n.language}
        activeLanguage={cfg.language}
        asrConfig={cfg}
        onConfigSaved={(saved) => setCfg(saved as PodcastAsrConfig)}
      >
        <div data-testid="qwen3-settings-slot">Qwen3 Slot</div>
      </TinyAsrSettingsPanel>
      <div ref={scrollRef} data-testid="podcast-detail-region">
        <PodcastTranscriptView
          articleId={42}
          articleTitle="Test Podcast Episode"
          cues={[]}
          audioTrack={{
            articleId: 42,
            title: "Test Podcast Episode",
            feedTitle: "Test Feed",
            src: "https://example.com/ep.mp3",
            kind: "audio",
          }}
          translationMode="original"
          translatedBlocks={{}}
          scrollContainerRef={scrollRef}
          asrEngineLabel={engineLabel}
          asrLocalEngine={localEngine}
          asrNeedsConfig={missingTinyAsr}
          asrMissingConfigMessage={
            missingTinyAsr
              ? i18n.t("reader.podcastAsrMissingTinyAsr")
              : i18n.t("reader.podcastAsrMissingConfig")
          }
          onStartAsr={onStartAsr}
        />
      </div>
    </div>
  );
}

describe("Podcast ASR engine switch (Qwen3 <-> TinyASR <-> Cloud)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("formats engine summary and stage labels accurately without leaking Qwen3 when TinyASR is active", () => {
    const t = (k: string) => i18n.t(k);
    expect(formatAsrEngineSummary("local", "doubao", t, "qwen3")).toBe(
      "Local · Qwen3-ASR 0.6B",
    );
    expect(formatAsrEngineSummary("local", "doubao", t, "tinyasr")).toBe(
      "Local · TinyASR",
    );
    expect(
      formatAsrEngineSummary("local", "doubao", t, "tinyasr"),
    ).not.toContain("Qwen3");
    expect(formatAsrEngineSummary("cloud", "openai", t, "tinyasr")).toContain(
      "OpenAI",
    );
    expect(asrStageLabelKey("downloading_model", "qwen3")).toBe(
      "reader.podcastAsrStageModel",
    );
    expect(asrStageLabelKey("downloading_model", "tinyasr")).toBe(
      "reader.podcastAsrStageModelTinyAsr",
    );
  });

  it("transitions Settings -> Podcast Detail cleanly from qwen3 to tinyasr (missing packs -> ready) without leaking Qwen3-ASR 0.6B", async () => {
    let persistedConfig: tinyasrApi.TinyAsrExtendedConfig = {
      mode: "local",
      localEngine: "qwen3",
      language: "zh",
      cloudProvider: "doubao",
      cloudBaseUrl: "",
      cloudModel: "",
      hasCloudApiKey: false,
    };
    let persistedTinyStatus = makeTinyAsrStatus([]);

    vi.mocked(tinyasrApi.getTinyAsrConfig).mockImplementation(
      async () => persistedConfig,
    );
    vi.mocked(tinyasrApi.getTinyAsrStatus).mockImplementation(
      async () => persistedTinyStatus,
    );
    vi.mocked(tinyasrApi.saveTinyAsrConfig).mockImplementation(
      async (input) => {
        persistedConfig = {
          ...persistedConfig,
          ...input,
          localEngine: input.localEngine ?? persistedConfig.localEngine,
        };
        return persistedConfig;
      },
    );

    const onStartAsr = vi.fn();
    render(
      <SettingsAndDetailHarness
        initialConfig={persistedConfig as PodcastAsrConfig}
        initialTinyAsrStatus={persistedTinyStatus}
        onStartAsr={onStartAsr}
      />,
    );

    const detail = screen.getByTestId("podcast-detail-region");
    expect(detail.textContent).toContain("Local · Qwen3-ASR 0.6B");

    // Switch local engine to TinyASR in Settings.
    const tinyBtn = await screen.findByRole("tab", { name: /TinyASR/i });
    fireEvent.click(tinyBtn);

    await waitFor(() => {
      expect(detail.textContent).toContain("Local · TinyASR");
    });
    expect(detail.textContent).not.toContain("Qwen3-ASR 0.6B");
    // Missing VAD + zh pack -> shows TinyASR setup guidance, hides Transcribe button.
    expect(detail.textContent).toContain(
      "TinyASR needs Silero VAD and a matching language pack",
    );

    // Simulate VAD + zh pack installed and notify open Podcast Detail view.
    persistedTinyStatus = makeTinyAsrStatus(["vad", "zh"]);
    window.dispatchEvent(new CustomEvent("papr:podcast-asr-changed"));

    await waitFor(() => {
      expect(detail.textContent).not.toContain("TinyASR needs Silero VAD");
    });
    expect(detail.textContent).toContain("Local · TinyASR");
    expect(detail.textContent).not.toContain("Qwen3-ASR 0.6B");

    const transcribeBtn = screen.getByRole("button", {
      name: /Transcribe Audio/i,
    });
    fireEvent.click(transcribeBtn);
    expect(onStartAsr).toHaveBeenCalledTimes(1);
  });

  it("displays localized Chinese actionable guidance when NeuTTS runtime download returns HTTP 404", async () => {
    await i18n.changeLanguage("zh");
    vi.mocked(localTtsApi.getLocalTtsStatus).mockResolvedValue({
      ready: false,
      runtimeInstalled: false,
      modelsInstalled: false,
      jaDictInstalled: false,
      diskUsageBytes: 0,
      runtimeDir: "/home/user/.local/share/papr/models/tts/neutts/runtime",
      modelsDir: "/home/user/.local/share/papr/models/tts/neutts/models",
      usingCustomModelDir: false,
      voiceCount: 0,
      activeVoice: "wei",
      activeVoiceNeedsJaDict: false,
      missingItems: ["runtime", "models"],
      hfRepo: "neuphonic/neutts-mini-1",
      hfCommit: "0d00c58515ae2063ef41a9781a64005a0bab6ed0",
    });
    vi.mocked(localTtsApi.getLocalTtsConfig).mockResolvedValue({
      voice: "wei",
      hasHfToken: false,
      hfEndpoint: "",
      customModelDir: "",
    });
    vi.mocked(localTtsApi.downloadLocalTtsRuntime).mockRejectedValue(
      new Error("Prebuilt NeuTTS runtime archive was not found (HTTP 404)"),
    );

    render(<LocalTtsSettingsPanel />);
    const runtimeBtn = await waitFor(() => {
      const btn = document.getElementById("local-tts-download-runtime");
      expect(btn).toBeTruthy();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(runtimeBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("neutts-v1");
    expect(alert.textContent).toContain(
      "Build NeuTTS Sidecar (Zero Telemetry)",
    );
    expect(alert.textContent).toContain("-DNEUTTS_TELEMETRY_DEFAULT=-1");
  });
});
