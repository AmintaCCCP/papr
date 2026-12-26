// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  exportAndSaveDiagnosticReport,
  formatDiagnosticBytes,
  resolveFilename,
} from "./diagnostics";

const saveTextFileMock = vi.fn();

vi.mock("./save", () => ({
  saveTextFile: (...args: unknown[]) => saveTextFileMock(...args),
}));

describe("formatDiagnosticBytes", () => {
  it("handles zero, negative, NaN, and non-finite inputs", () => {
    expect(formatDiagnosticBytes(0)).toBe("0 B");
    expect(formatDiagnosticBytes(-12)).toBe("0 B");
    expect(formatDiagnosticBytes(Number.NaN)).toBe("0 B");
    expect(formatDiagnosticBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatDiagnosticBytes(Number.NEGATIVE_INFINITY)).toBe("0 B");
  });

  it("formats bytes, KB (<10 and >=10), and MB (<10 and >=10)", () => {
    expect(formatDiagnosticBytes(512)).toBe("512 B");
    expect(formatDiagnosticBytes(1023.4)).toBe("1023 B");
    expect(formatDiagnosticBytes(1024)).toBe("1.0 KB");
    expect(formatDiagnosticBytes(9.5 * 1024)).toBe("9.5 KB");
    expect(formatDiagnosticBytes(10 * 1024)).toBe("10 KB");
    expect(formatDiagnosticBytes(256.6 * 1024)).toBe("257 KB");
    expect(formatDiagnosticBytes(1024 * 1024)).toBe("1.00 MB");
    expect(formatDiagnosticBytes(2.34 * 1024 * 1024)).toBe("2.34 MB");
    expect(formatDiagnosticBytes(12.56 * 1024 * 1024)).toBe("12.6 MB");
  });
});

describe("resolveFilename", () => {
  it("generates a timestamped fallback filename when suggestedFilename is missing or blank", () => {
    expect(resolveFilename(undefined, "json")).toMatch(
      /^papr-diagnostics-\d{8}-\d{6}\.json$/,
    );
    expect(resolveFilename("   ", "txt")).toMatch(
      /^papr-diagnostics-\d{8}-\d{6}\.txt$/,
    );
  });

  it("keeps valid extensions case-insensitively and appends missing extensions", () => {
    expect(resolveFilename("report.json", "json")).toBe("report.json");
    expect(resolveFilename("REPORT.JSON", "json")).toBe("REPORT.JSON");
    expect(resolveFilename("report", "json")).toBe("report.json");
    expect(resolveFilename("report.txt", "txt")).toBe("report.txt");
    expect(resolveFilename("report.log", "txt")).toBe("report.log");
    expect(resolveFilename("REPORT.LOG", "txt")).toBe("REPORT.LOG");
    expect(resolveFilename("report", "txt")).toBe("report.txt");
    expect(resolveFilename("report.json", "txt")).toBe("report.json.txt");
  });
});

describe("exportAndSaveDiagnosticReport (real non-Tauri guard)", () => {
  beforeEach(() => {
    saveTextFileMock.mockReset();
  });

  it("rejects via api.exportDiagnosticReport outside Tauri without calling saveTextFile", async () => {
    await expect(exportAndSaveDiagnosticReport("json")).rejects.toThrow(
      "Diagnostic export is only available in the desktop app.",
    );
    expect(saveTextFileMock).not.toHaveBeenCalled();
  });
});
