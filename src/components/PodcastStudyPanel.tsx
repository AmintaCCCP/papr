import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { errorText } from "../lib/errors";
import {
  buildStudyPrintDocument,
  exportDocumentAsPdf,
} from "../lib/exportDocument";
import { renderMarkdown } from "../lib/markdown";
import {
  linkifyTimestampsInHtml,
  stripInlineTimestampsInHtml,
} from "../lib/podcast";
import { saveTextFile } from "../lib/save";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { type AudioTrack, usePlayer } from "../player";
import { useUi } from "../store";
import { reportError, toast } from "../toast";
import type { ArticleDetail } from "../types";
import Icon from "./Icon";
import PodcastSelectionBar from "./PodcastSelectionBar";

interface Props {
  kind: "guide" | "deepread";
  article: ArticleDetail;
  audioTrack: AudioTrack | null;
  showInlineTimestamps: boolean;
}

function isAiUnconfiguredError(err: unknown): boolean {
  const msg = errorText(err).toLowerCase();
  const raw = String(err ?? "").toLowerCase();
  return (
    raw.includes("aiconfig") ||
    raw.includes("ainoprovider") ||
    raw.includes("ainotconfigured") ||
    raw.includes("noapikey") ||
    raw.includes("missing_api_key") ||
    msg.includes("api key") ||
    msg.includes("configure ai") ||
    msg.includes("no ai provider") ||
    msg.includes("未配置")
  );
}

/**
 * Editorial panel for AI-generated Podcast Episode Guide (导读) and
 * Intensive / Deep Read (精读). Uses SQLite-cached Markdown on `ArticleDetail`,
 * streams on-demand generation via Papr's configured AI provider, renders
 * clickable `[mm:ss]` / `[hh:mm:ss]` timestamp badges synced to `usePlayer`,
 * and supports Copy / Export Markdown, Regenerate, and selection study actions.
 */
export default function PodcastStudyPanel({
  kind,
  article,
  audioTrack,
  showInlineTimestamps,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const playAndSeek = usePlayer((s) => s.playAndSeek);
  const seekTo = usePlayer((s) => s.seekTo);

  const cachedText =
    kind === "guide"
      ? (article.podcastGuide ?? "")
      : (article.podcastDeepRead ?? "");

  const [text, setText] = useState(cachedText);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [needsAiConfig, setNeedsAiConfig] = useState(false);
  const textRef = useRef(cachedText);
  textRef.current = text;
  const runRef = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);

  // Sync local state when switching article or switching between Guide & Deep Read.
  useEffect(() => {
    runRef.current += 1;
    setBusy(false);
    setFailed(false);
    setNeedsAiConfig(false);
    setText(cachedText);
  }, [cachedText]);

  const startGeneration = useCallback(() => {
    const run = ++runRef.current;
    const snapshot = textRef.current;
    let receivedDelta = false;
    let sawErrorEvent = false;
    setBusy(true);
    setFailed(false);
    setNeedsAiConfig(false);

    const fn = kind === "guide" ? api.aiPodcastGuide : api.aiPodcastDeepRead;
    fn(
      article.id,
      (ev) => {
        if (runRef.current !== run) return;
        if (ev.type === "delta") {
          if (!ev.data) return;
          if (!receivedDelta) {
            if (!ev.data.trim()) return;
            receivedDelta = true;
            setText(ev.data);
          } else {
            setText((prev) => prev + ev.data);
          }
        } else if (ev.type === "error") {
          sawErrorEvent = true;
          if (snapshot) {
            setText(snapshot);
          }
          setFailed(true);
          if (isAiUnconfiguredError(ev.data)) {
            setNeedsAiConfig(true);
          }
          toast.error(ev.data);
        }
      },
      useUi.getState().takeBudgetBypass(),
    )
      .then(() => {
        qc.invalidateQueries({ queryKey: ["article", article.id] });
      })
      .catch((err) => {
        if (runRef.current !== run || sawErrorEvent) return;
        if (snapshot) {
          setText(snapshot);
        }
        setFailed(true);
        if (isAiUnconfiguredError(err)) {
          setNeedsAiConfig(true);
        } else {
          reportError(err);
        }
      })
      .finally(() => {
        if (runRef.current === run) setBusy(false);
      });
  }, [article.id, kind, qc]);

  const renderedHtml = useMemo(() => {
    if (!text) return "";
    const mdHtml = renderMarkdown(text);
    return showInlineTimestamps
      ? linkifyTimestampsInHtml(mdHtml)
      : stripInlineTimestampsInHtml(mdHtml);
  }, [text, showInlineTimestamps]);
  const proseHtml = useMemo(() => ({ __html: renderedHtml }), [renderedHtml]);

  const handleCopy = () => {
    if (!text) return;
    navigator.clipboard.writeText(text).then(
      () => toast.show(t("reader.aiCopied")),
      () => {},
    );
  };

  const exportingRef = useRef(false);

  const handleExport = () => {
    if (!text || exportingRef.current) return;
    exportingRef.current = true;
    const safeTitle = (article.title || "episode")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .trim()
      .slice(0, 60);
    const suffix = kind === "guide" ? "guide" : "deep-read";
    void saveTextFile(text, `${safeTitle}-${suffix}.md`, "Markdown", ["md"])
      .then(
        (saved) => {
          if (saved) toast.show(t("reader.podcastExported"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingRef.current = false;
      });
  };

  const handleExportPdf = () => {
    if (!text || exportingRef.current) return;
    exportingRef.current = true;
    const doc = buildStudyPrintDocument(kind, article, text, titleLabel);
    void exportDocumentAsPdf(doc)
      .then(
        (status) => {
          if (status === "saved") toast.show(t("export.pdfSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingRef.current = false;
      });
  };

  const handleContentClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return;
    }
    const target = e.target as HTMLElement | null;
    const tsBtn = target?.closest<HTMLButtonElement>(
      "button[data-podcast-start]",
    );
    if (!tsBtn) return;
    const raw = tsBtn.dataset.podcastStart ?? "";
    const secs = Number(raw);
    if (!Number.isFinite(secs) || secs < 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (audioTrack) {
      playAndSeek(audioTrack, secs);
    } else {
      seekTo(secs);
    }
  };

  const titleLabel =
    kind === "guide"
      ? t("reader.podcastGuideTitle")
      : t("reader.podcastDeepReadTitle");
  const generateLabel =
    kind === "guide"
      ? t("reader.podcastGenerateGuide")
      : t("reader.podcastGenerateDeepRead");
  const emptyDesc =
    kind === "guide"
      ? t("reader.podcastGuideEmptyDesc")
      : t("reader.podcastDeepReadEmptyDesc");

  return (
    <section
      ref={panelRef}
      className={`podcast-study-panel podcast-study-${kind}`}
      aria-label={titleLabel}
    >
      <div className="podcast-study-head">
        <div className="podcast-study-title-wrap">
          <span className="accent-ico">
            <Icon
              name={kind === "guide" ? "sparkle-fill" : "book-open"}
              size={14}
            />
          </span>
          <span className="podcast-study-title">{titleLabel}</span>
          {busy && (
            <span className="podcast-study-status">
              {t("reader.podcastGenerating")}
            </span>
          )}
        </div>
        {text && (
          <div className="podcast-study-actions">
            <button
              type="button"
              className="podcast-study-action-btn"
              onClick={handleCopy}
              disabled={busy}
              title={t("reader.podcastCopyMarkdown")}
            >
              <Icon name="copy" size={12} />
              <span>{t("reader.podcastCopyMarkdown")}</span>
            </button>
            <button
              type="button"
              className="podcast-study-action-btn"
              onClick={handleExport}
              disabled={busy}
              title={t("reader.podcastExportMarkdown")}
            >
              <Icon name="download" size={12} />
              <span>{t("reader.podcastExportMarkdown")}</span>
            </button>
            <button
              type="button"
              className="podcast-study-action-btn"
              onClick={handleExportPdf}
              disabled={busy}
              title={t("export.exportPdf")}
            >
              <Icon name="printer" size={12} />
              <span>{t("export.exportPdf")}</span>
            </button>
            <button
              type="button"
              className="podcast-study-action-btn"
              onClick={startGeneration}
              disabled={busy}
              title={t("reader.aiRegenerate")}
            >
              <Icon name="refresh" size={12} />
              <span>{t("reader.aiRegenerate")}</span>
            </button>
          </div>
        )}
      </div>

      <div className="podcast-study-body" aria-live="polite" aria-busy={busy}>
        {busy && !text && (
          <div className="ai-loading">
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span className="podcast-study-loading-label">
              {t("reader.podcastGenerating")}
            </span>
          </div>
        )}

        {!busy && !text && needsAiConfig && (
          <div className="podcast-study-empty">
            <Icon name="sparkle" size={18} />
            <p className="podcast-study-empty-text">
              {t("reader.podcastAiNotConfigured")}
            </p>
            <button
              type="button"
              className="podcast-study-cta"
              onClick={() => dispatchOpenSettings("ai")}
            >
              <Icon name="settings" size={13} />
              <span>{t("reader.podcastConfigureAi")}</span>
            </button>
          </div>
        )}

        {!busy && !text && failed && !needsAiConfig && (
          <div className="podcast-study-empty">
            <Icon name="alert" size={18} />
            <p className="podcast-study-empty-text">{t("reader.aiError")}</p>
            <div className="podcast-study-empty-actions">
              <button
                type="button"
                className="podcast-study-cta"
                onClick={startGeneration}
              >
                <Icon name="refresh" size={13} />
                <span>{t("common.retry")}</span>
              </button>
              <button
                type="button"
                className="podcast-study-action-btn"
                onClick={() => dispatchOpenSettings("ai")}
              >
                <Icon name="settings" size={12} />
                <span>{t("reader.podcastConfigureAi")}</span>
              </button>
            </div>
          </div>
        )}

        {!busy && !text && !failed && !needsAiConfig && (
          <div className="podcast-study-empty">
            <Icon name={kind === "guide" ? "sparkle" : "book-open"} size={18} />
            <p className="podcast-study-empty-text">{emptyDesc}</p>
            <div className="podcast-study-empty-actions">
              <button
                type="button"
                className="podcast-study-cta"
                onClick={startGeneration}
              >
                <Icon name="sparkle" size={13} />
                <span>{generateLabel}</span>
              </button>
              <button
                type="button"
                className="podcast-study-action-btn"
                onClick={() => dispatchOpenSettings("ai")}
              >
                <Icon name="settings" size={12} />
                <span>{t("reader.podcastConfigureAi")}</span>
              </button>
            </div>
          </div>
        )}

        {!busy && Boolean(text) && (failed || needsAiConfig) && (
          <div className="podcast-asr-error" role="alert">
            <p className="podcast-study-empty-text">
              {needsAiConfig
                ? t("reader.podcastAiNotConfigured")
                : t("reader.aiError")}
            </p>
            <div className="podcast-study-empty-actions">
              {!needsAiConfig && (
                <button
                  type="button"
                  className="podcast-study-cta"
                  onClick={startGeneration}
                >
                  <Icon name="refresh" size={13} />
                  <span>{t("common.retry")}</span>
                </button>
              )}
              <button
                type="button"
                className={
                  needsAiConfig
                    ? "podcast-study-cta"
                    : "podcast-study-action-btn"
                }
                onClick={() => dispatchOpenSettings("ai")}
              >
                <Icon name="settings" size={12} />
                <span>{t("reader.podcastConfigureAi")}</span>
              </button>
            </div>
          </div>
        )}

        {text && (
          // biome-ignore lint/a11y/useKeyWithClickEvents: inner timestamp buttons are keyboard-accessible while container delegates click-to-seek
          // biome-ignore lint/a11y/noStaticElementInteractions: click delegation for inline timestamp buttons preserves text selection
          <div
            className={`ai-prose podcast-study-prose${kind === "deepread" ? " is-deepread" : ""}`}
            onClick={handleContentClick}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized Markdown + linkified timestamp buttons
            dangerouslySetInnerHTML={proseHtml}
          />
        )}
      </div>

      {kind === "deepread" && text && (
        <PodcastSelectionBar
          containerRef={panelRef}
          articleId={article.id}
          articleTitle={article.title}
          audioTrack={audioTrack}
        />
      )}
    </section>
  );
}
