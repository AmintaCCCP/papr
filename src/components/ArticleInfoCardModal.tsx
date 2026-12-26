import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import "../articleInfoCard.css";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import {
  type ArticleInfoCardAspect,
  type ArticleInfoCardData,
  buildArticleInfoCardHtml,
  getArticleInfoCardDimensions,
  normalizeArticleInfoCardData,
  renderArticleInfoCardToCanvas,
  sanitizeHttpUrl,
} from "../lib/articleInfoCard";
import { errorCode, errorText } from "../lib/errors";
import { registerOverlayEscape } from "../lib/overlay";
import { saveBinaryFile, saveTextFile } from "../lib/save";
import { useUi } from "../store";
import { reportError, toast } from "../toast";
import Icon from "./Icon";

export interface ArticleInfoCardModalProps {
  articleId: number;
  articleTitle: string;
  sourceUrl?: string | null;
  onClose: () => void;
}

interface GenerationError {
  code: string | null;
  message: string;
}

const ASPECT_OPTIONS: {
  id: ArticleInfoCardAspect;
  labelKey: string;
  dimsText: string;
}[] = [
  { id: "1:1", labelKey: "articleInfoCard.aspect1x1", dimsText: "2400×2400" },
  { id: "3:4", labelKey: "articleInfoCard.aspect3x4", dimsText: "2400×3200" },
  { id: "5:2", labelKey: "articleInfoCard.aspect5x2", dimsText: "3000×1200" },
];

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function newRunId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `aic-${crypto.randomUUID()}`;
  }
  return `aic-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeFilenameStem(raw: string): string {
  const cleaned = Array.from(
    raw
      .replace(/==/g, "")
      .trim()
      .replace(/[/\\:*?"<>|\p{Cc}]+/gu, "-")
      .replace(/\s+/g, "-"),
  )
    .slice(0, 60)
    .join("")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || "papr-info-card";
}

function defaultCardFilename(
  title: string,
  aspect: ArticleInfoCardAspect,
  ext: "png" | "html",
): string {
  const stem = sanitizeFilenameStem(title);
  const aspectSlug = aspect.replace(":", "x");
  return `${stem}-${aspectSlug}.${ext}`;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Failed to encode Article Info Card PNG blob"));
      }
    }, "image/png");
  });
}

async function canvasToPngBytes(
  canvas: HTMLCanvasElement,
): Promise<Uint8Array> {
  const blob = await canvasToPngBlob(canvas);
  const buf =
    typeof blob.arrayBuffer === "function"
      ? await blob.arrayBuffer()
      : await new Response(blob).arrayBuffer();
  return new Uint8Array(buf);
}

export default function ArticleInfoCardModal({
  articleId,
  articleTitle,
  sourceUrl,
  onClose,
}: ArticleInfoCardModalProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const runRef = useRef(0);
  const activeRunIdRef = useRef<string | null>(null);
  const sourceUrlRef = useRef(sourceUrl);
  sourceUrlRef.current = sourceUrl;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const cancelActiveRun = useCallback(() => {
    const runId = activeRunIdRef.current;
    if (!runId) return;
    activeRunIdRef.current = null;
    void api.aiChatAbort(runId).catch(() => {});
  }, []);

  const handleClose = useCallback(() => {
    runRef.current += 1;
    cancelActiveRun();
    onCloseRef.current();
  }, [cancelActiveRun]);

  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(handleClose);
  useEffect(() => registerOverlayEscape(handleClose), [handleClose]);

  const [cardData, setCardData] = useState<ArticleInfoCardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<GenerationError | null>(null);
  const [aspect, setAspect] = useState<ArticleInfoCardAspect>("1:1");
  const [showBrandFooter, setShowBrandFooter] = useState(true);
  const [editorOpen, setEditorOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"copy" | "save" | "html" | null>(
    null,
  );
  const isBusy = loading || busyAction !== null;

  const brandFooterText = t("articleInfoCard.brandFooterText");
  const brandFooterSubtext = t("articleInfoCard.brandFooterSubtext");

  const generate = useCallback(
    async (forceBypassBudget = false) => {
      cancelActiveRun();
      const run = ++runRef.current;
      const runId = newRunId();
      activeRunIdRef.current = runId;
      setLoading(true);
      setError(null);
      try {
        const bypass = forceBypassBudget || useUi.getState().takeBudgetBypass();
        const raw = await api.generateArticleInfoCard(
          articleId,
          null,
          bypass,
          runId,
        );
        if (runRef.current !== run) return;
        const normalized = normalizeArticleInfoCardData({
          ...raw,
          sourceUrl:
            sanitizeHttpUrl(raw.sourceUrl) ||
            sanitizeHttpUrl(sourceUrlRef.current ?? ""),
        });
        setCardData(normalized);
      } catch (err) {
        if (runRef.current !== run) return;
        setError({
          code: errorCode(err),
          message: errorText(err),
        });
      } finally {
        if (activeRunIdRef.current === runId) {
          activeRunIdRef.current = null;
        }
        if (runRef.current === run) {
          setLoading(false);
        }
      }
    },
    [articleId, cancelActiveRun],
  );

  useEffect(() => {
    setCardData(null);
    void generate(false);
    return () => {
      runRef.current += 1;
      cancelActiveRun();
    };
  }, [generate, cancelActiveRun]);

  const renderPreview = useCallback(
    (canvas: HTMLCanvasElement, data: ArticleInfoCardData) => {
      renderArticleInfoCardToCanvas(
        data,
        {
          aspect,
          scale: 2,
          showBrandFooter,
          brandFooterText,
          brandFooterSubtext,
        },
        canvas,
      );
    },
    [aspect, showBrandFooter, brandFooterText, brandFooterSubtext],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !cardData) return;
    try {
      renderPreview(canvas, cardData);
    } catch (err) {
      setError({
        code: errorCode(err),
        message: errorText(err),
      });
    }
  }, [cardData, renderPreview]);

  const updateCard = useCallback(
    (updater: (prev: ArticleInfoCardData) => ArticleInfoCardData) => {
      setCardData((prev) => (prev ? updater(prev) : prev));
    },
    [],
  );

  const handleCopyPng = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !cardData || busyAction) return;
    setBusyAction("copy");
    try {
      renderPreview(canvas, cardData);
      if (isTauriRuntime()) {
        const dataUrl = canvas.toDataURL("image/png");
        await api.copyImage(dataUrl, null);
        toast.show(t("articleInfoCard.copied"));
        return;
      }
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.write === "function" &&
        typeof ClipboardItem !== "undefined"
      ) {
        const blob = await canvasToPngBlob(canvas);
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blob }),
        ]);
        toast.show(t("articleInfoCard.copied"));
      } else {
        toast.error(t("articleInfoCard.copyUnsupported"));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSavePng = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !cardData || busyAction) return;
    setBusyAction("save");
    try {
      renderPreview(canvas, cardData);
      const bytes = await canvasToPngBytes(canvas);
      const filename = defaultCardFilename(
        cardData.title || articleTitle,
        aspect,
        "png",
      );
      const saved = await saveBinaryFile(bytes, filename, "PNG Image", ["png"]);
      if (saved) {
        toast.show(t("articleInfoCard.savedPng"));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportHtml = async () => {
    if (!cardData || busyAction) return;
    setBusyAction("html");
    try {
      const html = buildArticleInfoCardHtml(cardData, {
        aspect,
        scale: 2,
        showBrandFooter,
        brandFooterText,
        brandFooterSubtext,
      });
      const filename = defaultCardFilename(
        cardData.title || articleTitle,
        aspect,
        "html",
      );
      const saved = await saveTextFile(html, filename, "HTML Document", [
        "html",
      ]);
      if (saved) {
        toast.show(t("articleInfoCard.savedHtml"));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const dims = getArticleInfoCardDimensions(aspect, 2);

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: mirrors QuotePosterModal and FeedHealthDialog modal pattern */}
      <div
        className="aic-modal"
        role="dialog"
        aria-modal="true"
        aria-busy={isBusy}
        aria-label={t("articleInfoCard.title")}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="aic-header">
          <div className="aic-header-copy">
            <h2 className="aic-title">{t("articleInfoCard.title")}</h2>
            <p className="aic-subtitle">
              {t("articleInfoCard.subtitle")} · {dims.pixelWidth}×
              {dims.pixelHeight}
            </p>
          </div>
          <button
            type="button"
            className="aic-close-btn"
            onClick={handleClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>
        </div>

        <div className="aic-toolbar">
          {/* biome-ignore lint/a11y/useSemanticElements: segmented ratio selector matches existing UI pattern */}
          <div
            className="aic-aspect-group"
            role="group"
            aria-label={t("articleInfoCard.aspectLabel")}
          >
            <span className="aic-aspect-label">
              {t("articleInfoCard.aspectLabel")}
            </span>
            {ASPECT_OPTIONS.map((opt) => {
              const selected = aspect === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`aic-aspect-btn${selected ? " active" : ""}`}
                  aria-pressed={selected}
                  onClick={() => setAspect(opt.id)}
                >
                  <span>{t(opt.labelKey)}</span>
                  <span className="aic-aspect-dims">{opt.dimsText}</span>
                </button>
              );
            })}
          </div>

          <div className="aic-toolbar-right">
            <button
              type="button"
              className="s-btn"
              disabled={!cardData || loading}
              aria-expanded={editorOpen}
              onClick={() => setEditorOpen((v) => !v)}
            >
              <span>
                {editorOpen
                  ? t("articleInfoCard.editClose")
                  : t("articleInfoCard.editOpen")}
              </span>
            </button>
            <button
              type="button"
              className="s-btn"
              disabled={isBusy}
              aria-busy={loading}
              onClick={() => void generate(false)}
            >
              <Icon name="refresh" size={13} />
              <span>{t("articleInfoCard.regenerate")}</span>
            </button>
          </div>
        </div>

        {loading && !cardData && (
          <div className="aic-state-box" aria-live="polite" aria-busy="true">
            <Icon name="sparkle" size={20} />
            <p className="aic-state-title">{t("articleInfoCard.loading")}</p>
          </div>
        )}

        {loading && cardData && (
          <div
            className="aic-inline-status"
            aria-live="polite"
            aria-busy="true"
          >
            <Icon name="sparkle" size={14} />
            <span>{t("articleInfoCard.loading")}</span>
          </div>
        )}

        {error && !cardData && !loading && (
          <div className="aic-state-box aic-state-error" role="alert">
            <Icon name="alert" size={20} />
            <p className="aic-state-title">{t("articleInfoCard.errorTitle")}</p>
            <p className="aic-state-message">{error.message}</p>
            <div className="aic-state-actions">
              <button
                type="button"
                className="s-btn"
                onClick={() => void generate(false)}
              >
                <Icon name="refresh" size={13} />
                <span>{t("articleInfoCard.retry")}</span>
              </button>
              {error.code === "aiBudgetExceeded" && (
                <button
                  type="button"
                  className="s-btn primary"
                  onClick={() => void generate(true)}
                >
                  <span>{t("articleInfoCard.allowOnceRetry")}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {error && cardData && !loading && (
          <div className="aic-inline-error" role="alert">
            <span>{error.message}</span>
            <div className="aic-state-actions">
              <button
                type="button"
                className="s-btn"
                onClick={() => void generate(false)}
              >
                {t("articleInfoCard.retry")}
              </button>
              {error.code === "aiBudgetExceeded" && (
                <button
                  type="button"
                  className="s-btn primary"
                  onClick={() => void generate(true)}
                >
                  {t("articleInfoCard.allowOnceRetry")}
                </button>
              )}
            </div>
          </div>
        )}

        {cardData && (
          <>
            <div className="aic-preview-stage">
              <canvas
                ref={canvasRef}
                className="aic-preview-canvas"
                role="img"
                aria-label={t("articleInfoCard.previewLabel")}
              >
                {t("articleInfoCard.previewLabel")}
              </canvas>
            </div>

            {editorOpen && (
              <div className="aic-editor">
                <p className="aic-editor-hint">
                  {t("articleInfoCard.editHint")}
                </p>

                <label className="aic-field">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldTopMeta")}
                  </span>
                  <input
                    type="text"
                    className="aic-input"
                    value={cardData.topMeta}
                    onChange={(e) =>
                      updateCard((prev) => ({
                        ...prev,
                        topMeta: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="aic-field">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldTitle")}
                  </span>
                  <input
                    type="text"
                    className="aic-input"
                    value={cardData.title}
                    onChange={(e) =>
                      updateCard((prev) => ({
                        ...prev,
                        title: e.target.value,
                        titleAccent: null,
                      }))
                    }
                  />
                </label>

                <label className="aic-field">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldLead")}
                  </span>
                  <textarea
                    className="aic-textarea"
                    rows={2}
                    value={cardData.lead}
                    onChange={(e) =>
                      updateCard((prev) => ({
                        ...prev,
                        lead: e.target.value,
                      }))
                    }
                  />
                </label>

                <div className="aic-editor-group">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldColumns")}
                  </span>
                  <div className="aic-editor-grid-3">
                    {cardData.columns.map((col, idx) => (
                      <div key={col.index} className="aic-editor-subcard">
                        <span className="aic-editor-subcard-idx">
                          {col.index}
                        </span>
                        <input
                          type="text"
                          className="aic-input"
                          aria-label={`${t("articleInfoCard.fieldColLabel")} ${col.index}`}
                          value={col.label}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateCard((prev) => ({
                              ...prev,
                              columns: prev.columns.map((c, i) =>
                                i === idx ? { ...c, label: val } : c,
                              ),
                            }));
                          }}
                        />
                        <textarea
                          className="aic-textarea"
                          rows={3}
                          aria-label={`${t("articleInfoCard.fieldColBody")} ${col.index}`}
                          value={col.body}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateCard((prev) => ({
                              ...prev,
                              columns: prev.columns.map((c, i) =>
                                i === idx ? { ...c, body: val } : c,
                              ),
                            }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>

                <div className="aic-editor-group">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldMetrics")}
                  </span>
                  <div className="aic-editor-grid-2">
                    {cardData.metrics.map((metric, idx) => {
                      const num = String(idx + 1).padStart(2, "0");
                      return (
                        <div key={num} className="aic-editor-subcard">
                          <input
                            type="text"
                            className="aic-input"
                            aria-label={`${t("articleInfoCard.fieldMetricLabel")} ${num}`}
                            value={metric.label}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateCard((prev) => ({
                                ...prev,
                                metrics: prev.metrics.map((m, i) =>
                                  i === idx ? { ...m, label: val } : m,
                                ),
                              }));
                            }}
                          />
                          <input
                            type="text"
                            className="aic-input"
                            aria-label={`${t("articleInfoCard.fieldMetricValue")} ${num}`}
                            value={metric.value}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateCard((prev) => ({
                                ...prev,
                                metrics: prev.metrics.map((m, i) =>
                                  i === idx ? { ...m, value: val } : m,
                                ),
                              }));
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="aic-editor-group">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldSpecs")}
                  </span>
                  <div className="aic-editor-grid-2">
                    {cardData.specs.map((spec, idx) => {
                      const num = String(idx + 1).padStart(2, "0");
                      return (
                        <div key={num} className="aic-editor-subcard">
                          <input
                            type="text"
                            className="aic-input"
                            aria-label={`${t("articleInfoCard.fieldSpecLabel")} ${num}`}
                            value={spec.label}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateCard((prev) => ({
                                ...prev,
                                specs: prev.specs.map((s, i) =>
                                  i === idx ? { ...s, label: val } : s,
                                ),
                              }));
                            }}
                          />
                          <input
                            type="text"
                            className="aic-input"
                            aria-label={`${t("articleInfoCard.fieldSpecValue")} ${num}`}
                            value={spec.value}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateCard((prev) => ({
                                ...prev,
                                specs: prev.specs.map((s, i) =>
                                  i === idx ? { ...s, value: val } : s,
                                ),
                              }));
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <label className="aic-field">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldClaim")}
                  </span>
                  <input
                    type="text"
                    className="aic-input"
                    value={cardData.claim}
                    onChange={(e) =>
                      updateCard((prev) => ({
                        ...prev,
                        claim: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="aic-field">
                  <span className="aic-field-label">
                    {t("articleInfoCard.fieldCloser")}
                  </span>
                  <input
                    type="text"
                    className="aic-input"
                    value={cardData.closer}
                    onChange={(e) =>
                      updateCard((prev) => ({
                        ...prev,
                        closer: e.target.value,
                      }))
                    }
                  />
                </label>
              </div>
            )}

            <div className="aic-actions">
              <label className="aic-footer-toggle">
                <input
                  type="checkbox"
                  checked={showBrandFooter}
                  onChange={(e) => setShowBrandFooter(e.target.checked)}
                />
                <span>{t("articleInfoCard.brandFooterToggle")}</span>
              </label>

              <div className="aic-export-btns">
                <button
                  type="button"
                  className="s-btn"
                  disabled={isBusy}
                  aria-busy={busyAction === "copy"}
                  onClick={() => void handleCopyPng()}
                >
                  <Icon name="copy" size={13} />
                  <span>{t("articleInfoCard.copyPng")}</span>
                </button>
                <button
                  type="button"
                  className="s-btn"
                  disabled={isBusy}
                  aria-busy={busyAction === "html"}
                  onClick={() => void handleExportHtml()}
                >
                  <Icon name="doc" size={13} />
                  <span>{t("articleInfoCard.exportHtml")}</span>
                </button>
                <button
                  type="button"
                  className="s-btn primary"
                  disabled={isBusy}
                  aria-busy={busyAction === "save"}
                  onClick={() => void handleSavePng()}
                >
                  <Icon name="download" size={13} />
                  <span>{t("articleInfoCard.savePng")}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
