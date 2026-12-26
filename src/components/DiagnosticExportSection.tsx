import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import {
  exportAndSaveDiagnosticReport,
  formatDiagnosticBytes,
} from "../lib/diagnostics";
import { errorText } from "../lib/errors";
import { reportError, toast } from "../toast";
import type { DiagnosticExportFormat } from "../types";
import Icon from "./Icon";
import { Row, Segmented } from "./SettingsControls";

interface ExportFeedback {
  kind: "success" | "error";
  message: string;
}

/** Full diagnostic log export section embedded in Settings -> Advanced. */
export default function DiagnosticExportSection({
  onToast,
}: {
  onToast?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const isDesktop = api.isTauriRuntime();
  const [format, setFormat] = useState<DiagnosticExportFormat>("json");
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<ExportFeedback | null>(null);
  const exportingRef = useRef(false);

  const summaryQuery = useQuery({
    queryKey: ["diagnostic-summary"],
    queryFn: api.getDiagnosticSummary,
    enabled: isDesktop,
    retry: false,
  });

  const summary = summaryQuery.data;

  const handleExport = async () => {
    if (!isDesktop || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setFeedback(null);
    try {
      const outcome = await exportAndSaveDiagnosticReport(format);
      if (outcome.status === "cancelled") {
        return;
      }
      const size = formatDiagnosticBytes(outcome.report.byteLen);
      const msg = outcome.report.writtenPath
        ? t("diagnostics.exportSuccess", {
            target: outcome.report.writtenPath,
            size,
          })
        : t("diagnostics.exportSavedSuggested", {
            target: outcome.filename,
            size,
          });
      setFeedback({ kind: "success", message: msg });
      if (onToast) onToast(msg);
      else toast.show(msg);
    } catch (e) {
      const msg = errorText(e);
      setFeedback({
        kind: "error",
        message: t("diagnostics.exportFailed", { error: msg }),
      });
      reportError(e);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };

  return (
    <div className="settings-group" id="settings-diagnostics">
      <h3 className="settings-group-title">{t("diagnostics.title")}</h3>
      <p className="settings-group-desc">{t("diagnostics.desc")}</p>

      <div className="diag-summary-card">
        <div className="diag-summary-header">
          <div className="diag-summary-heading">
            <span className="diag-summary-title">
              {t("diagnostics.summaryTitle")}
            </span>
            {summary && (
              <span className="diag-app-meta">
                {summary.app.name} v{summary.app.version} · {summary.app.os}/
                {summary.app.arch} · {summary.app.target_family} (
                {summary.app.build_mode})
              </span>
            )}
          </div>
          <button
            type="button"
            className="s-btn diag-refresh-btn"
            disabled={!isDesktop || summaryQuery.isFetching}
            aria-busy={summaryQuery.isFetching || undefined}
            title={!isDesktop ? t("diagnostics.desktopOnly") : undefined}
            onClick={() => void summaryQuery.refetch()}
          >
            <Icon name="refresh" size={12} />
            {summaryQuery.isFetching
              ? t("diagnostics.refreshing")
              : t("diagnostics.refreshSummary")}
          </button>
        </div>

        {!isDesktop && (
          <div className="diag-summary-state is-error" role="status">
            <span>{t("diagnostics.summaryUnavailable")}</span>
            <span className="diag-summary-error-detail">
              {t("diagnostics.desktopOnly")}
            </span>
          </div>
        )}

        {isDesktop && summaryQuery.isLoading && (
          <div className="diag-summary-state" role="status">
            {t("diagnostics.summaryLoading")}
          </div>
        )}

        {isDesktop && !summaryQuery.isLoading && summaryQuery.isError && (
          <div className="diag-summary-state is-error" role="alert">
            <span>
              {summary
                ? t("diagnostics.summaryRefreshFailed")
                : t("diagnostics.summaryUnavailable")}
            </span>
            {summaryQuery.error ? (
              <span className="diag-summary-error-detail">
                {errorText(summaryQuery.error)}
              </span>
            ) : null}
          </div>
        )}

        {summary && (
          <div className="diag-metrics-grid">
            <div className="diag-metric">
              <span className="diag-metric-label">
                {t("diagnostics.metrics.feeds")}
              </span>
              <span className="diag-metric-value">{summary.totalFeeds}</span>
              <span className="diag-metric-sub">
                <span
                  className={summary.failingFeeds > 0 ? "diag-tone-warn" : ""}
                >
                  {t("diagnostics.metrics.failingCount", {
                    count: summary.failingFeeds,
                  })}
                </span>
                {" · "}
                <span
                  className={
                    summary.autoPausedFeeds > 0 ? "diag-tone-warn" : ""
                  }
                >
                  {t("diagnostics.metrics.autoPausedCount", {
                    count: summary.autoPausedFeeds,
                  })}
                </span>
              </span>
            </div>

            <div className="diag-metric">
              <span className="diag-metric-label">
                {t("diagnostics.metrics.fetchFailures")}
              </span>
              <span
                className={`diag-metric-value ${summary.recentFetchFailures > 0 ? "diag-tone-warn" : ""}`}
              >
                {summary.recentFetchFailures}
              </span>
              <span className="diag-metric-sub">
                {t("diagnostics.metrics.pipelineErrorsCount", {
                  count: summary.recentPipelineErrors,
                })}
              </span>
            </div>

            <div className="diag-metric">
              <span className="diag-metric-label">
                {t("diagnostics.metrics.runtimeLogs")}
              </span>
              <span
                className={`diag-metric-value ${
                  summary.recentRuntimeErrors > 0
                    ? "diag-tone-danger"
                    : summary.recentRuntimeWarnings > 0
                      ? "diag-tone-warn"
                      : ""
                }`}
              >
                {summary.recentRuntimeWarnings} / {summary.recentRuntimeErrors}
              </span>
              <span className="diag-metric-sub">
                {t("diagnostics.metrics.runtimeWarnErr")}
              </span>
            </div>

            <div className="diag-metric">
              <span className="diag-metric-label">
                {t("diagnostics.metrics.bufferedEvents")}
              </span>
              <span className="diag-metric-value">
                {summary.bufferedEvents}
              </span>
              <span className="diag-metric-sub">
                {summary.droppedEvents > 0
                  ? t("diagnostics.metrics.droppedCount", {
                      count: summary.droppedEvents,
                    })
                  : t("diagnostics.metrics.noDropped")}
              </span>
            </div>
          </div>
        )}
      </div>

      <Row
        label={t("diagnostics.formatLabel")}
        desc={
          format === "json"
            ? t("diagnostics.formatJsonHint")
            : t("diagnostics.formatTxtHint")
        }
      >
        <Segmented<DiagnosticExportFormat>
          value={format}
          onChange={setFormat}
          aria-label={t("diagnostics.formatLabel")}
          options={[
            { value: "json", label: t("diagnostics.formatJson") },
            { value: "txt", label: t("diagnostics.formatTxt") },
          ]}
        />
      </Row>

      <Row
        label={t("diagnostics.exportLabel")}
        desc={
          !isDesktop
            ? t("diagnostics.desktopOnly")
            : t("diagnostics.exportDesc")
        }
      >
        <button
          type="button"
          className="s-btn primary"
          disabled={!isDesktop || exporting}
          aria-busy={exporting || undefined}
          title={!isDesktop ? t("diagnostics.desktopOnly") : undefined}
          onClick={() => void handleExport()}
        >
          <Icon name="download" size={13} />
          {exporting
            ? t("diagnostics.exporting")
            : t("diagnostics.exportButton")}
        </button>
      </Row>

      <div className="diag-privacy-note">
        <Icon name="info" size={13} className="diag-privacy-icon" />
        <span>{t("diagnostics.privacyNotice")}</span>
      </div>

      {feedback && (
        <div
          className={`diag-feedback ${feedback.kind === "error" ? "is-error" : "is-success"}`}
          role={feedback.kind === "error" ? "alert" : "status"}
        >
          <Icon
            name={feedback.kind === "error" ? "alert" : "check"}
            size={13}
            className="diag-feedback-icon"
          />
          <span>{feedback.message}</span>
        </div>
      )}
    </div>
  );
}

/** Compact one-click diagnostic export trigger (used in FeedHealthDialog). */
export function DiagnosticQuickExportButton({
  format = "json",
  className = "",
}: {
  format?: DiagnosticExportFormat;
  className?: string;
}) {
  const { t } = useTranslation();
  const isDesktop = api.isTauriRuntime();
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);

  const handleQuickExport = async () => {
    if (!isDesktop || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const outcome = await exportAndSaveDiagnosticReport(format);
      if (outcome.status === "cancelled") return;
      const size = formatDiagnosticBytes(outcome.report.byteLen);
      toast.show(
        outcome.report.writtenPath
          ? t("diagnostics.exportSuccess", {
              target: outcome.report.writtenPath,
              size,
            })
          : t("diagnostics.exportSavedSuggested", {
              target: outcome.filename,
              size,
            }),
      );
    } catch (e) {
      reportError(e);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };

  return (
    <button
      type="button"
      className={`s-btn diag-quick-btn ${className}`.trim()}
      disabled={!isDesktop || exporting}
      aria-busy={exporting || undefined}
      title={
        isDesktop
          ? t("diagnostics.quickExportTitle")
          : t("diagnostics.desktopOnly")
      }
      onClick={() => void handleQuickExport()}
    >
      <Icon name="download" size={12} />
      {exporting
        ? t("diagnostics.exporting")
        : t("diagnostics.quickExportButton")}
    </button>
  );
}
