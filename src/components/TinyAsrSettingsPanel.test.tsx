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
  cancelTinyAsrRun: vi.fn(),
}));

function makeConfig(
  overrides: Partial<TinyAsrExtendedConfig> = {},
): TinyAsrExtendedConfig {
  return {
    mode: "local",
    localEngine: "qwen3",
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
    embedded: true,
    vadInstalled: false,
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
      {
        id: "ja",
        kind: "language",
        remoteFile: "ja.tzf.gz",
        localFile: "ja.tzf",
        languages: ["ja"],
        expectedSizeMb: 38,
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

  it("renders Qwen3 children by default and switches to built-in TinyASR without any CLI binary UI", async () => {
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

    fireEvent.click(screen.getByRole("tab", { name: /TinyASR/i }));

    await waitFor(() => {
      expect(tinyasrApi.saveTinyAsrConfig).toHaveBeenCalledWith(
        expect.objectContaining({ localEngine: "tinyasr" }),
      );
    });
    expect(onConfigSaved).toHaveBeenCalledWith(savedTinyCfg);
    expect(screen.queryByTestId("qwen3-slot")).toBeNull();
    expect(screen.getByTestId("tinyasr-manager-card")).toBeTruthy();
    expect(screen.getByText("内置引擎 · 零外部依赖")).toBeTruthy();
    // External CLI download / custom path controls are completely gone
    expect(screen.queryByText(/tinyasr-cli/i)).toBeNull();
    expect(screen.queryByText(/GPL-3\.0/i)).toBeNull();
  });

  it("streams pack download progress and supports cancellation", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );
    let capturedOnEvent: ((ev: TinyAsrProgressEvent) => void) | undefined;
    let capturedRunId = "";
    let rejectDownload!: (err: unknown) => void;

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
      rejectDownload({ code: "asrCancelled" });
    });

    await waitFor(() => {
      expect(within(enPack).queryByRole("progressbar")).toBeNull();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("formats structured Tauri AppError objects cleanly without [object Object]", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );
    vi.mocked(tinyasrApi.downloadTinyAsrPack).mockImplementationOnce(
      async (_packId, _runId, _onEvent, baseUrl) => {
        throw {
          code: "asrLocalFailed",
          detail: `HTTP 404 Not Found from ${baseUrl}`,
        };
      },
    );

    render(<TinyAsrSettingsPanel language="en" />);
    const enPack = await screen.findByTestId("tinyasr-pack-en-es-it-pt");
    fireEvent.click(within(enPack).getByRole("button", { name: "Download" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toContain("[object Object]");
    expect(alert.textContent).toContain("HTTP 404 Not Found");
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

  it("collapses custom mirror and non-active languages in Advanced details by default", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr", language: "auto" }),
    );

    render(<TinyAsrSettingsPanel language="en" activeLanguage="auto" />);
    const details = (await screen.findByTestId(
      "tinyasr-advanced-details",
    )) as HTMLDetailsElement;
    expect(details.open).toBe(false);
    // ja is inside the collapsed details while vad/lid/zh/en-es-it-pt are primary
    expect(within(details).getByTestId("tinyasr-pack-ja")).toBeTruthy();
    expect(
      within(details).getByLabelText("Custom Mirror Base URL (Optional)"),
    ).toBeTruthy();
  });

  it("renders trilingual copy accurately for zh, en, and ja", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "tinyasr" }),
    );

    const { rerender } = render(<TinyAsrSettingsPanel language="zh-CN" />);
    expect(await screen.findByText("内置引擎 · 零外部依赖")).toBeTruthy();
    expect(screen.getByText("按需语种模型包")).toBeTruthy();

    rerender(<TinyAsrSettingsPanel language="en-US" />);
    expect(screen.getByText("Built-in · No External Binary")).toBeTruthy();
    expect(screen.getByText("On-Demand Model Packs")).toBeTruthy();

    rerender(<TinyAsrSettingsPanel language="ja-JP" />);
    expect(screen.getByText("内蔵エンジン・外部ツール不要")).toBeTruthy();
    expect(screen.getByText("オンデマンド言語モデルパック")).toBeTruthy();
  });

  it("supports roving tabIndex, Arrow/Home/End keyboard navigation, and tabpanel linkage", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "qwen3" }),
    );
    vi.mocked(tinyasrApi.saveTinyAsrConfig).mockImplementation(async (cfg) => ({
      ...makeConfig(),
      ...cfg,
    }));

    render(
      <TinyAsrSettingsPanel language="en">
        <div data-testid="qwen3-panel-content">Qwen3 Content</div>
      </TinyAsrSettingsPanel>,
    );

    const tablist = await screen.findByRole("tablist");
    const qwenTab = screen.getByRole("tab", { name: /Qwen3/i });
    const tinyTab = screen.getByRole("tab", { name: /TinyASR/i });

    expect(qwenTab.getAttribute("tabindex")).toBe("0");
    expect(tinyTab.getAttribute("tabindex")).toBe("-1");
    const initialPanel = screen.getByRole("tabpanel");
    expect(initialPanel.id).toBe(qwenTab.getAttribute("aria-controls"));
    expect(tinyTab.getAttribute("aria-controls")).toBeNull();
    expect(initialPanel.getAttribute("aria-labelledby")).toBe(qwenTab.id);

    qwenTab.focus();
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    await waitFor(() => {
      expect(tinyTab.getAttribute("aria-selected")).toBe("true");
      expect(tinyTab.getAttribute("tabindex")).toBe("0");
      expect(qwenTab.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(tinyTab);
    });

    const tinyPanel = screen.getByRole("tabpanel");
    expect(tinyPanel.id).toBe(tinyTab.getAttribute("aria-controls"));
    expect(qwenTab.getAttribute("aria-controls")).toBeNull();
    expect(tinyPanel.getAttribute("aria-labelledby")).toBe(tinyTab.id);

    fireEvent.keyDown(tablist, { key: "Home" });
    await waitFor(() => {
      expect(qwenTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(qwenTab);
    });
  });

  it("uses aria-disabled instead of native disabled during engine switch so focused tab does not lose focus", async () => {
    vi.mocked(tinyasrApi.getTinyAsrConfig).mockResolvedValue(
      makeConfig({ localEngine: "qwen3" }),
    );
    let resolveSave!: (cfg: TinyAsrExtendedConfig) => void;
    vi.mocked(tinyasrApi.saveTinyAsrConfig).mockImplementation(
      () =>
        new Promise<TinyAsrExtendedConfig>((resolve) => {
          resolveSave = resolve;
        }),
    );

    render(
      <TinyAsrSettingsPanel language="en">
        <div data-testid="qwen3-panel-content">Qwen3 Content</div>
      </TinyAsrSettingsPanel>,
    );

    const tablist = await screen.findByRole("tablist");
    const qwenTab = screen.getByRole("tab", {
      name: /Qwen3/i,
    }) as HTMLButtonElement;
    const tinyTab = screen.getByRole("tab", {
      name: /TinyASR/i,
    }) as HTMLButtonElement;

    qwenTab.focus();
    fireEvent.keyDown(tablist, { key: "ArrowRight" });

    // While saving is in-flight, tabs remain focusable (not natively disabled) with aria-disabled="true".
    expect(document.activeElement).toBe(tinyTab);
    expect(tinyTab.disabled).toBe(false);
    expect(qwenTab.disabled).toBe(false);
    expect(tinyTab.getAttribute("aria-disabled")).toBe("true");
    expect(qwenTab.getAttribute("aria-disabled")).toBe("true");

    // Duplicate click / keyboard switch while saving is ignored.
    fireEvent.click(qwenTab);
    fireEvent.keyDown(tablist, { key: "ArrowLeft" });
    expect(tinyasrApi.saveTinyAsrConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave(makeConfig({ localEngine: "tinyasr" }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(tinyTab.getAttribute("aria-selected")).toBe("true");
      expect(tinyTab.getAttribute("aria-disabled")).toBeNull();
      expect(qwenTab.getAttribute("aria-disabled")).toBeNull();
    });
    expect(document.activeElement).toBe(tinyTab);
  });
});
