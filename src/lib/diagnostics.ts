import * as api from "../api";
import type { DiagnosticExportFormat, DiagnosticExportResult } from "../types";
import { saveTextFile } from "./save";

export interface DiagnosticExportOutcome {
  status: "saved" | "downloaded" | "cancelled";
  filename: string;
  report: DiagnosticExportResult;
}

/** Format a byte length into a compact human-readable label (e.g. `12.4 KB`). */
export function formatDiagnosticBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
}

function fallbackDiagnosticFilename(format: DiagnosticExportFormat): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `papr-diagnostics-${stamp}.${format}`;
}

function resolveFilename(
  suggestedFilename: string | undefined,
  format: DiagnosticExportFormat,
): string {
  const trimmed = suggestedFilename?.trim();
  if (!trimmed) return fallbackDiagnosticFilename(format);
  const lower = trimmed.toLowerCase();
  if (format === "json") {
    return lower.endsWith(".json") ? trimmed : `${trimmed}.json`;
  }
  return lower.endsWith(".txt") || lower.endsWith(".log")
    ? trimmed
    : `${trimmed}.txt`;
}

/** Trigger a browser Blob file download (non-Tauri preview/browser fallback). */
export function triggerBrowserDownload(
  content: string,
  filename: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
}

/** Generate a redacted diagnostic bundle and persist it via the native Tauri
 *  save dialog (or fall back to a browser Blob download outside Tauri). */
export async function exportAndSaveDiagnosticReport(
  format: DiagnosticExportFormat,
): Promise<DiagnosticExportOutcome> {
  const report = await api.exportDiagnosticReport(format);
  const filename = resolveFilename(report.suggestedFilename, format);

  if (api.isTauriRuntime()) {
    const filterName = format === "json" ? "JSON" : "Text";
    const extensions = format === "json" ? ["json"] : ["txt", "log"];
    const saved = await saveTextFile(
      report.content,
      filename,
      filterName,
      extensions,
    );
    return {
      status: saved ? "saved" : "cancelled",
      filename,
      report,
    };
  }

  const mimeType =
    format === "json"
      ? "application/json;charset=utf-8"
      : "text/plain;charset=utf-8";
  triggerBrowserDownload(report.content, filename, mimeType);
  return {
    status: "downloaded",
    filename,
    report,
  };
}
