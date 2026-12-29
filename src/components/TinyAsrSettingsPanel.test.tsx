// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TinyAsrExtendedConfig,
  TinyAsrProgressEvent,
  TinyAsrStatus,
} from "../lib/tinyasrApi";
import * as tinyasrApi from "../lib/tinyasrApi";
import TinyAsrSettingsPanel from "./TinyAsrSettingsPanel";

vi.mock("../lib/tinyasrApi", () => ({
  getTinyAsrConfig: vi.fn(),
  saveTinyAsrConfig: vi.fn(),
  getTinyAsrStatus: vi.fn(),
  downloadTinyAsrPack: vi.fn(),
  deleteTinyAsrPack: vi.fn(),
  downloadTinyAsrBinary: vi.fn(),
  cancelTinyAsrRun: vi.fn(),
}));

function makeConfig(
  overrides: Partial<TinyAsrExtendedConfig> = {},
): TinyAsrExtendedConfig {
  return {
    mode: "local",
    localEngine: "qwen3",
    tinyasrBinaryPath: null,
    language: "auto",
    cloudProvider: "doubao",
    cloudBaseUrl: "https://openspeech.bytedance.com/api/v3",
    cloudModel: "bigmodel",
    hasCloudApiKey: false,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<TinyAsrStatus> = {}): TinyAsrStatus {
  return {
    binaryInstalled: false,
    binaryPath: null,
    binarySource: null,
    platformSupported: true,
    modelsDir: "/tmp/models/asr/tinyasr",
    totalSizeBytes: 0,
    packs: [
      {
        id: "vad",
        kind: "core",
        remoteFile: "silero_vad.onnx.gz",
        localFile: "silero_vad.onnx",
        languages: [],
        expectedSizeMb: 1.9,
        installed: false,
        sizeBytes: 0,
      },
      {
        id: "lid",
        kind: "core",
        remoteFile: "tinylid.bin.gz",
        localFile: "tinylid.bin",
        languages: [],
        expectedSizeMb: 3.7,
        installed: false,
        sizeBytes: 0,
      },
      {
        id: "zh",
        kind: "language",
        remoteFile: "zh.tzf.gz",
        localFile: "zh.tzf",
        languages: ["zh"],
        expectedSizeMb: 36,
        installed: true,
        sizeBytes: 36 * 1024 * 1024,
      },
      {
        id: "en-es-it-pt",
        kind: "language",
        remoteFile: "en-es-it-pt.tzf.gz",
        localFile: "en-es-it-pt.tzf",
        languages: ["en", "es", "it", "pt"],
        expectedSizeMb: 31,
        installed: false,
        sizeBytes: 0,
      },
    ],
    ...overrides,
  };
}

describe("TinyAsrSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(makeConfig());
    vi.mocked(tinyasrApi.getTinyAsrStatus).mockResolvedValue(makeStatus());
    vi.mocked(tinyasrApi.cancelTinyAsrRun).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders Qwen3 children by default and switches to TinyASR with GPL-3.0 notice", async () => {
    const savedTinyCfg = makeConfig({ localEngine: "tinyasr" });
    vi.mocked(tinyasrApi.saveTinyAsrConfig).mockResolvedValue(savedTinyCfg);
    const onConfigSaved = vi.fn();

    render(
      <TinyAsrSettingsPanel language="zh" onConfigSaved={onConfigSaved}>
        <div data-testid="qwen3-slot">Qwen3 Card Content</div>
      </TinyAsrSettingsPanel>,
    );

    await waitFor(() => {
      expect(tinyasrApi.getTinyAsrConfig).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("qwen3-slot")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /TinyASR 轻量多语种/i }));

    await waitFor(() => {
      expect(tinyasrApi.saveTinyAsrConfig).toHaveBeenCalledWith(
        expect.objectContaining({ localEngine: "tinyasr" }),
      );
    });
    expect(onConfigSaved).toHaveBeenCalledWith(savedTinyCfg);
    expect(screen.queryByTestId("qwen3-slot")).toBeNull();
    expect(screen.getByTestId("tinyasr-manager-card")).toBeTruthy();
    expect(screen.getByText("GPL-3.0 独立工具")).toBeTruthy();
    expect(screen.getByText(/GPL-3\.0-or-later/)).toBeTruthy();
  });

  it("streams pack download progress and supports cancellation", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );
    let capturedOnEvent: ((ev: TinyAsrProgressEvent) => void) | undefined;
    let capturedRunId = "";
    let rejectDownload!: (err: Error) => void;

    vi.mocked(tinyasrApi.downloadTinyAsrPack).mockImplementation(
      (_packId, runId, onEvent) => {
        capturedRunId = runId;
        capturedOnEvent = onEvent;
        return new Promise((_resolve, reject) => {
          rejectDownload = reject;
        });
      },
    );

    render(<TinyAsrSettingsPanel language="en" />);
    const enPack = await screen.findByTestId("tinyasr-pack-en-es-it-pt");
    fireEvent.click(within(enPack).getByRole("button", { name: "Download" }));

    await waitFor(() => {
      expect(tinyasrApi.downloadTinyAsrPack).toHaveBeenCalledWith(
        "en-es-it-pt",
        expect.any(String),
        expect.any(Function),
        "",
      );
    });

    act(() => {
      capturedOnEvent?.({
        runId: capturedRunId,
        stage: "downloading_model",
        progress: 0.45,
        downloadedBytes: 15 * 1024 * 1024,
        totalBytes: 31 * 1024 * 1024,
        elapsedSecs: 1.5,
      });
    });

    const bar = within(enPack).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("45");

    fireEvent.click(within(enPack).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(tinyasrApi.cancelTinyAsrRun).toHaveBeenCalledWith(capturedRunId);
    });

    act(() => {
      rejectDownload(new Error("asrCancelled"));
    });

    await waitFor(() => {
      expect(within(enPack).queryByRole("progressbar")).toBeNull();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("deletes a single pack and clears all installed packs", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );
    const statusWithZh = makeStatus({ totalSizeBytes: 36 * 1024 * 1024 });
    const statusEmpty = makeStatus({
      totalSizeBytes: 0,
      packs: statusWithZh.packs.map((p) => ({
        ...p,
        installed: false,
        sizeBytes: 0,
      })),
    });
    vi.mocked(tinyasrApi.getTinyAsrStatus).mockResolvedValue(statusWithZh);
    vi.mocked(tinyasrApi.deleteTinyAsrPack)
      .mockResolvedValueOnce(statusWithZh)
      .mockResolvedValueOnce(statusEmpty);

    render(<TinyAsrSettingsPanel language="en" />);
    const zhPack = await screen.findByTestId("tinyasr-pack-zh");

    fireEvent.click(within(zhPack).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(tinyasrApi.deleteTinyAsrPack).toHaveBeenCalledWith("zh");
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear All Packs" }));
    await waitFor(() => {
      expect(tinyasrApi.deleteTinyAsrPack).toHaveBeenCalledWith("all");
    });
    expect(
      screen.queryByRole("button", { name: "Clear All Packs" }),
    ).toBeNull();
  });

  it("saves custom sidecar binary path and refreshes status", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );
    const savedCfg = makeConfig({
      localEngine: "tinyasr",
      tinyasrBinaryPath: "/opt/bin/tinyasr-cli",
    });
    vi.mocked(tinyasrApi.saveTinyAsrConfig).mockResolvedValue(savedCfg);
    vi.mocked(tinyasrApi.getTinyAsrStatus)
      .mockResolvedValueOnce(makeStatus())
      .mockResolvedValueOnce(
        makeStatus({
          binaryInstalled: true,
          binaryPath: "/opt/bin/tinyasr-cli",
          binarySource: "custom",
        }),
      );

    render(<TinyAsrSettingsPanel language="en" />);
    const input = await screen.findByLabelText("Custom tinyasr-cli path");
    fireEvent.change(input, { target: { value: "/opt/bin/tinyasr-cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Path" }));

    await waitFor(() => {
      expect(tinyasrApi.saveTinyAsrConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          tinyasrBinaryPath: "/opt/bin/tinyasr-cli",
        }),
      );
    });
    expect(await screen.findByText("Custom binary path saved")).toBeTruthy();
    expect(screen.getByText("/opt/bin/tinyasr-cli")).toBeTruthy();
    expect(screen.getByText("Custom Path")).toBeTruthy();
  });

  it("renders trilingual copy accurately for zh, en, and ja", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );

    const { rerender } = render(<TinyAsrSettingsPanel language="zh-CN" />);
    expect(await screen.findByText("GPL-3.0 进程隔离说明")).toBeTruthy();
    expect(screen.getByText("按需语种模型包")).toBeTruthy();

    rerender(<TinyAsrSettingsPanel language="en-US" />);
    expect(screen.getByText("GPL-3.0 Process Isolation Notice")).toBeTruthy();
    expect(screen.getByText("On-Demand Language Packs")).toBeTruthy();

    rerender(<TinyAsrSettingsPanel language="ja-JP" />);
    expect(screen.getByText("GPL-3.0 プロセス分離について")).toBeTruthy();
    expect(screen.getByText("オンデマンド言語モデルパック")).toBeTruthy();
  });
});
