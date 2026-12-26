// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useToasts } from "../toast";
import type { DiagnosticExportResult, DiagnosticSummary } from "../types";

const h = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  getDiagnosticSummary: vi.fn<() => Promise<DiagnosticSummary>>(),
  exportDiagnosticReport:
    vi.fn<(format: "json" | "txt") => Promise<DiagnosticExportResult>>(),
  saveTextFile:
    vi.fn<
      (
        content: string,
        defaultName: string,
        filterName: string,
        extensions: string[],
      ) => Promise<boolean>
    >(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    isTauriRuntime: h.isTauriRuntime,
    getDiagnosticSummary: h.getDiagnosticSummary,
    exportDiagnosticReport: h.exportDiagnosticReport,
  };
});

vi.mock("../lib/save", () => ({
  saveTextFile: h.saveTextFile,
}));

import DiagnosticExportSection, {
  DiagnosticQuickExportButton,
} from "./DiagnosticExportSection";

function makeSummary(over: Partial<DiagnosticSummary> = {}): DiagnosticSummary {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-25T16:00:00Z",
    app: {
      name: "Papr",
      version: "0.21.0",
      os: "macos",
      arch: "aarch64",
      target_family: "unix",
      build_mode: "release",
    },
    totalFeeds: 42,
    failingFeeds: 3,
    autoPausedFeeds: 1,
    errorClassCounts: { timeout: 2, gone: 1 },
    recentFetchFailures: 7,
    recentPipelineErrors: 2,
    recentRuntimeWarnings: 5,
    recentRuntimeErrors: 1,
    bufferedEvents: 128,
    droppedEvents: 4,
    ...over,
  };
}

function makeExportResult(
  over: Partial<DiagnosticExportResult> = {},
): DiagnosticExportResult {
  const content = '{"schema_version":1,"redacted":true}';
  return {
    format: "json",
    suggestedFilename: "papr-diagnostics-20261225-160000.json",
    content,
    byteLen: content.length,
    writtenPath: null,
    ...over,
  };
}

function renderSection(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={qc}>
      <DiagnosticExportSection onToast={onToast} />
    </QueryClientProvider>,
  );
  return { ...utils, qc, onToast };
}

describe("DiagnosticExportSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.isTauriRuntime.mockReset().mockReturnValue(true);
    h.getDiagnosticSummary.mockReset().mockResolvedValue(makeSummary());
    h.exportDiagnosticReport.mockReset().mockResolvedValue(makeExportResult());
    h.saveTextFile.mockReset().mockResolvedValue(true);
    useToasts.getState().clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders redacted summary preview including snake_case DiagnosticAppInfo fields and dropped events", async () => {
    const { findByText, getByText } = renderSection();

    await findByText(/Papr v0\.21\.0 · macos\/aarch64 · unix \(release\)/);
    expect(getByText("42")).toBeTruthy();
    expect(getByText("3 failing")).toBeTruthy();
    expect(getByText("1 auto-paused")).toBeTruthy();
    expect(getByText("7")).toBeTruthy();
    expect(getByText("2 pipeline errors")).toBeTruthy();
    expect(getByText("5 / 1")).toBeTruthy();
    expect(getByText("128")).toBeTruthy();
    expect(getByText("4 dropped")).toBeTruthy();
    expect(getByText(/automatically redact API keys/i)).toBeTruthy();
  });

  it("refreshes the diagnostic summary when clicking Refresh summary", async () => {
    h.getDiagnosticSummary
      .mockResolvedValueOnce(
        makeSummary({ bufferedEvents: 10, droppedEvents: 0 }),
      )
      .mockResolvedValueOnce(
        makeSummary({ bufferedEvents: 25, droppedEvents: 2 }),
      );

    const { findByText, getByRole } = renderSection();
    await findByText("No dropped events");
    expect(h.getDiagnosticSummary).toHaveBeenCalledTimes(1);

    fireEvent.click(getByRole("button", { name: /Refresh summary/i }));

    await findByText("25");
    await findByText("2 dropped");
    expect(h.getDiagnosticSummary).toHaveBeenCalledTimes(2);
  });

  it("switches between JSON and TXT formats and exports via native Tauri save dialog", async () => {
    const txtContent = "Papr Diagnostic Report\n======================";
    h.exportDiagnosticReport.mockResolvedValueOnce(
      makeExportResult({
        format: "txt",
        suggestedFilename: "papr-diagnostics-20261225-160000.txt",
        content: txtContent,
        byteLen: 2048,
      }),
    );

    const { findByText, getByRole, getByText, onToast } = renderSection();
    await findByText(/Papr v0\.21\.0/);

    // Switch to TXT format
    fireEvent.click(getByRole("button", { name: "TXT" }));
    expect(getByText(/Plain text report/i)).toBeTruthy();

    fireEvent.click(getByRole("button", { name: /Export diagnostic logs/i }));

    await waitFor(() => {
      expect(h.exportDiagnosticReport).toHaveBeenCalledWith("txt");
    });
    expect(h.saveTextFile).toHaveBeenCalledWith(
      txtContent,
      "papr-diagnostics-20261225-160000.txt",
      "Text",
      ["txt", "log"],
    );

    await findByText(
      /Diagnostic report saved \(suggested name: papr-diagnostics-20261225-160000\.txt, 2\.0 KB\)/,
    );
    expect(onToast).toHaveBeenCalledWith(
      "Diagnostic report saved (suggested name: papr-diagnostics-20261225-160000.txt, 2.0 KB)",
    );
  });

  it("uses exact writtenPath in success message when backend returns one", async () => {
    h.exportDiagnosticReport.mockResolvedValueOnce(
      makeExportResult({
        writtenPath: "/Users/me/Desktop/diag.json",
        byteLen: 512,
      }),
    );

    const { findByText, getByRole, onToast } = renderSection();
    await findByText(/Papr v0\.21\.0/);

    fireEvent.click(getByRole("button", { name: /Export diagnostic logs/i }));

    await findByText(
      /Diagnostic report saved: \/Users\/me\/Desktop\/diag\.json \(512 B\)/,
    );
    expect(onToast).toHaveBeenCalledWith(
      "Diagnostic report saved: /Users/me/Desktop/diag.json (512 B)",
    );
  });

  it("handles user cancellation of the Tauri save dialog silently without error or toast", async () => {
    h.saveTextFile.mockResolvedValueOnce(false);
    const { findByText, getByRole, queryByRole, onToast } = renderSection();
    await findByText(/Papr v0\.21\.0/);

    fireEvent.click(getByRole("button", { name: /Export diagnostic logs/i }));

    await waitFor(() => {
      expect(h.saveTextFile).toHaveBeenCalledWith(
        '{"schema_version":1,"redacted":true}',
        "papr-diagnostics-20261225-160000.json",
        "JSON",
        ["json"],
      );
    });
    expect(onToast).not.toHaveBeenCalled();
    expect(queryByRole("alert")).toBeNull();
    expect(queryByRole("status")).toBeNull();
  });

  it("displays an error alert and reports error when diagnostic export fails", async () => {
    h.exportDiagnosticReport.mockRejectedValueOnce(
      new Error("SQLite read lock timed out"),
    );

    const { findByRole, getByRole, onToast } = renderSection();
    fireEvent.click(getByRole("button", { name: /Export diagnostic logs/i }));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("SQLite read lock timed out");
    expect(onToast).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.length).toBeGreaterThan(0);
  });

  it("displays an error alert and reports error when saveTextFile rejects", async () => {
    h.saveTextFile.mockRejectedValueOnce(new Error("No space left on device"));

    const { findByRole, findByText, getByRole, onToast } = renderSection();
    await findByText(/Papr v0\.21\.0/);

    fireEvent.click(getByRole("button", { name: /Export diagnostic logs/i }));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("No space left on device");
    expect(onToast).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.length).toBeGreaterThan(0);
  });

  it("guards against double-click / concurrent exports while an export is pending", async () => {
    let resolveExport!: (value: DiagnosticExportResult) => void;
    h.exportDiagnosticReport.mockImplementationOnce(
      () =>
        new Promise<DiagnosticExportResult>((resolve) => {
          resolveExport = resolve;
        }),
    );

    const { findByText, getByRole } = renderSection();
    await findByText(/Papr v0\.21\.0/);

    const button = getByRole("button", { name: /Export diagnostic logs/i });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    expect(h.exportDiagnosticReport).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute("disabled")).toBe(true);

    resolveExport(makeExportResult());
    await findByText(/Diagnostic report saved/);
    expect(button.hasAttribute("disabled")).toBe(false);
  });

  it("disables summary refresh and export actions with desktop-only message outside Tauri", async () => {
    h.isTauriRuntime.mockReturnValue(false);

    const { getByRole, getAllByText } = renderSection();

    expect(h.getDiagnosticSummary).not.toHaveBeenCalled();
    expect(
      getAllByText(
        /Diagnostic logs and summary are only available in the desktop app/i,
      ).length,
    ).toBeGreaterThanOrEqual(2);

    const refreshBtn = getByRole("button", { name: /Refresh summary/i });
    const exportBtn = getByRole("button", { name: /Export diagnostic logs/i });
    expect(refreshBtn.hasAttribute("disabled")).toBe(true);
    expect(exportBtn.hasAttribute("disabled")).toBe(true);

    fireEvent.click(exportBtn);
    expect(h.exportDiagnosticReport).not.toHaveBeenCalled();
    expect(h.saveTextFile).not.toHaveBeenCalled();
  });

  it("keeps last loaded header and metrics visible when refetch fails after initial success", async () => {
    h.getDiagnosticSummary
      .mockResolvedValueOnce(
        makeSummary({ bufferedEvents: 128, droppedEvents: 4 }),
      )
      .mockRejectedValueOnce(new Error("Temporary IPC timeout"));

    const { findByRole, findByText, getByRole, getByText } = renderSection();
    await findByText(/Papr v0\.21\.0 · macos\/aarch64 · unix \(release\)/);
    expect(getByText("128")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: /Refresh summary/i }));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain(
      "Failed to refresh diagnostic summary (showing last loaded data)",
    );
    expect(alert.textContent).toContain("Temporary IPC timeout");
    // Both header metadata and metrics stay visible consistently
    expect(
      getByText(/Papr v0\.21\.0 · macos\/aarch64 · unix \(release\)/),
    ).toBeTruthy();
    expect(getByText("128")).toBeTruthy();
    expect(getByText("4 dropped")).toBeTruthy();
  });

  it("renders summary load error gracefully without crashing", async () => {
    h.getDiagnosticSummary.mockRejectedValueOnce(
      new Error("Diagnostic summary is only available in the desktop app."),
    );

    const { findByRole } = renderSection();
    const alert = await findByRole("alert");
    expect(alert.textContent).toContain(
      "Diagnostic summary is unavailable in this environment",
    );
    expect(alert.textContent).toContain(
      "Diagnostic summary is only available in the desktop app.",
    );
  });

  it("DiagnosticQuickExportButton exports JSON bundle and stays silent on cancel", async () => {
    const { getByRole } = render(<DiagnosticQuickExportButton />);

    fireEvent.click(getByRole("button", { name: /Export diagnostics/i }));
    await waitFor(() => {
      expect(h.exportDiagnosticReport).toHaveBeenCalledWith("json");
      expect(h.saveTextFile).toHaveBeenCalledTimes(1);
    });
    expect(useToasts.getState().toasts[0]?.text).toContain(
      "Diagnostic report saved",
    );

    useToasts.getState().clear();
    h.saveTextFile.mockResolvedValueOnce(false);
    fireEvent.click(getByRole("button", { name: /Export diagnostics/i }));
    await waitFor(() => {
      expect(h.saveTextFile).toHaveBeenCalledTimes(2);
    });
    expect(useToasts.getState().toasts).toHaveLength(0);
  });

  it("DiagnosticQuickExportButton reports error and re-enables button on rejection", async () => {
    h.exportDiagnosticReport.mockRejectedValueOnce(
      new Error("Export pipeline crashed"),
    );

    const { getByRole } = render(<DiagnosticQuickExportButton />);
    const btn = getByRole("button", { name: /Export diagnostics/i });

    fireEvent.click(btn);
    await waitFor(() => {
      expect(useToasts.getState().toasts.length).toBeGreaterThan(0);
    });
    expect(useToasts.getState().toasts[0]?.text).toContain(
      "Export pipeline crashed",
    );
    expect(btn.hasAttribute("disabled")).toBe(false);
  });

  it("DiagnosticQuickExportButton is disabled outside Tauri runtime", () => {
    h.isTauriRuntime.mockReturnValue(false);

    const { getByRole } = render(<DiagnosticQuickExportButton />);
    const btn = getByRole("button", { name: /Export diagnostics/i });

    expect(btn.hasAttribute("disabled")).toBe(true);
    expect(btn.getAttribute("title")).toContain(
      "only available in the desktop app",
    );
    fireEvent.click(btn);
    expect(h.exportDiagnosticReport).not.toHaveBeenCalled();
  });
});
