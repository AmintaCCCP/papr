import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import {
  canvasToPngBlob,
  canvasToPngBytes,
  defaultPosterFilename,
  ensurePosterFontsLoaded,
  getPosterAspectPreset,
  POSTER_ASPECT_PRESETS,
  POSTER_STYLE_GROUPS,
  POSTER_TEMPLATES,
  type PosterAspectRatio,
  type PosterStyleGroup,
  type QuotePosterInput,
  renderQuotePoster,
} from "../lib/quotePosterCanvas";
import { saveBinaryFile } from "../lib/save";
import { reportError, toast } from "../toast";
import Icon from "./Icon";

export interface QuotePosterModalProps {
  input: QuotePosterInput;
  onClose: () => void;
}

const GROUP_LABEL_KEYS: Record<PosterStyleGroup, string> = {
  paper: "quotePoster.group.paper",
  ink: "quotePoster.group.ink",
  botanical: "quotePoster.group.botanical",
  mono: "quotePoster.group.mono",
};

export default function QuotePosterModal({
  input,
  onClose,
}: QuotePosterModalProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [styleGroup, setStyleGroup] = useState<PosterStyleGroup>("paper");
  const [templateId, setTemplateId] = useState<string>(POSTER_TEMPLATES[0].id);
  const [aspectRatio, setAspectRatio] = useState<PosterAspectRatio>("3:4");
  const hasNote = Boolean(input.note?.trim());
  const [showNote, setShowNote] = useState<boolean>(hasNote);
  const [busy, setBusy] = useState<"copy" | "save" | null>(null);

  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const groupTemplates = useMemo(
    () => POSTER_TEMPLATES.filter((tpl) => tpl.group === styleGroup),
    [styleGroup],
  );

  // Re-render the 2x offline canvas whenever inputs or controls change.
  // Draw synchronously first for immediate canvas sizing, then redraw once template fonts finish loading.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderOptions = {
      templateId,
      aspectRatio,
      showNote: hasNote && showNote,
      scale: 2,
    };
    renderQuotePoster(canvas, input, renderOptions);

    let cancelled = false;
    void ensurePosterFontsLoaded(templateId).then(() => {
      if (cancelled) return;
      const currentCanvas = canvasRef.current;
      if (!currentCanvas) return;
      renderQuotePoster(currentCanvas, input, renderOptions);
    });

    return () => {
      cancelled = true;
    };
  }, [input, templateId, aspectRatio, hasNote, showNote]);

  const preset = getPosterAspectPreset(aspectRatio);

  const handleGroupSelect = (group: PosterStyleGroup) => {
    setStyleGroup(group);
    const first = POSTER_TEMPLATES.find((tpl) => tpl.group === group);
    if (first) setTemplateId(first.id);
  };

  const handleCopyPng = async () => {
    const canvas = canvasRef.current;
    if (!canvas || busy) return;
    setBusy("copy");
    try {
      await ensurePosterFontsLoaded(templateId);
      const currentCanvas = canvasRef.current;
      if (!currentCanvas) return;
      renderQuotePoster(currentCanvas, input, {
        templateId,
        aspectRatio,
        showNote: hasNote && showNote,
        scale: 2,
      });
      if (api.isTauriRuntime()) {
        await api.copyImage(currentCanvas.toDataURL("image/png"), null);
        toast.show(t("quotePoster.copied"));
        return;
      }
      const blob = await canvasToPngBlob(currentCanvas);
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.write === "function" &&
        typeof ClipboardItem !== "undefined"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blob }),
        ]);
        toast.show(t("quotePoster.copied"));
      } else {
        toast.error(t("quotePoster.copyUnsupported"));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  const handleSavePng = async () => {
    const canvas = canvasRef.current;
    if (!canvas || busy) return;
    setBusy("save");
    try {
      await ensurePosterFontsLoaded(templateId);
      const currentCanvas = canvasRef.current;
      if (!currentCanvas) return;
      renderQuotePoster(currentCanvas, input, {
        templateId,
        aspectRatio,
        showNote: hasNote && showNote,
        scale: 2,
      });
      const bytes = await canvasToPngBytes(currentCanvas);
      const filename = defaultPosterFilename(input.articleTitle, templateId);
      const saved = await saveBinaryFile(bytes, filename, "PNG Image", ["png"]);
      if (saved) {
        toast.show(t("quotePoster.saved"));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: mirrors FeedHealthDialog modal pattern */}
      <div
        className="settings-window quote-poster-window"
        role="dialog"
        aria-modal="true"
        aria-label={t("quotePoster.title")}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-content">
          <div className="settings-header">
            <h2>{t("quotePoster.title")}</h2>
          </div>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>

          <div className="settings-scroll quote-poster-body">
            <div className="quote-poster-stage">
              <div
                className="quote-poster-frame"
                style={{
                  aspectRatio: `${preset.width} / ${preset.height}`,
                }}
              >
                <canvas
                  ref={canvasRef}
                  className="quote-poster-canvas"
                  role="img"
                  aria-label={t("quotePoster.previewLabel")}
                >
                  {t("quotePoster.previewLabel")}
                </canvas>
              </div>
            </div>

            <div className="quote-poster-controls">
              <div className="quote-poster-section">
                <div className="quote-poster-section-head">
                  <span className="quote-poster-label">
                    {t("quotePoster.styleLabel")}
                  </span>
                  {/* biome-ignore lint/a11y/useSemanticElements: segmented style selector matches existing UI pattern */}
                  <div
                    className="quote-poster-group-tabs"
                    role="group"
                    aria-label={t("quotePoster.styleLabel")}
                  >
                    {POSTER_STYLE_GROUPS.map((group) => (
                      <button
                        key={group}
                        type="button"
                        aria-pressed={styleGroup === group}
                        className={`quote-poster-tab${styleGroup === group ? " active" : ""}`}
                        onClick={() => handleGroupSelect(group)}
                      >
                        {t(GROUP_LABEL_KEYS[group])}
                      </button>
                    ))}
                  </div>
                </div>

                {/* biome-ignore lint/a11y/useSemanticElements: segmented template picker matches existing UI pattern */}
                <div
                  className="quote-poster-templates"
                  role="group"
                  aria-label={t("quotePoster.templateLabel")}
                >
                  {groupTemplates.map((tpl) => {
                    const selected = tpl.id === templateId;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        aria-pressed={selected}
                        className={`quote-poster-tpl${selected ? " active" : ""}`}
                        onClick={() => setTemplateId(tpl.id)}
                      >
                        <span
                          className="quote-poster-tpl-swatch"
                          style={{
                            background: tpl.bg,
                            borderColor: tpl.rule,
                          }}
                          aria-hidden="true"
                        >
                          <span
                            className="quote-poster-tpl-dot"
                            style={{ background: tpl.accent }}
                          />
                        </span>
                        <span className="quote-poster-tpl-name">
                          {tpl.name}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="quote-poster-row">
                <div className="quote-poster-ratio-wrap">
                  <span className="quote-poster-label">
                    {t("quotePoster.ratioLabel")}
                  </span>
                  {/* biome-ignore lint/a11y/useSemanticElements: segmented ratio selector matches existing UI pattern */}
                  <div
                    className="quote-poster-ratios"
                    role="group"
                    aria-label={t("quotePoster.ratioLabel")}
                  >
                    {POSTER_ASPECT_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`quote-poster-ratio-btn${aspectRatio === p.id ? " active" : ""}`}
                        aria-pressed={aspectRatio === p.id}
                        onClick={() => setAspectRatio(p.id)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>

                {hasNote && (
                  <label className="quote-poster-note-toggle">
                    <input
                      type="checkbox"
                      checked={showNote}
                      onChange={(e) => setShowNote(e.target.checked)}
                    />
                    <span>{t("quotePoster.includeNote")}</span>
                  </label>
                )}
              </div>

              <div className="quote-poster-actions">
                <button
                  type="button"
                  className="s-btn"
                  disabled={busy !== null}
                  onClick={() => void handleCopyPng()}
                >
                  <Icon name="copy" size={13} />
                  <span>{t("quotePoster.copyPng")}</span>
                </button>
                <button
                  type="button"
                  className="s-btn primary"
                  disabled={busy !== null}
                  onClick={() => void handleSavePng()}
                >
                  <Icon name="download" size={13} />
                  <span>{t("quotePoster.savePng")}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
