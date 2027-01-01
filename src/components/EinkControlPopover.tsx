import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EINK_BOUNDS, type EinkAmbientPreset, useEinkMode } from "../einkMode";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
import { type ReflectiveLcdPanel, useReflectiveLcd } from "../reflectiveLcd";

const POPOVER_WIDTH = 316;

export function DisplayModeControls({
  compact = false,
}: {
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const brightnessId = useId();
  const warmthId = useId();

  const enabled = useEinkMode((s) => s.enabled);
  const ambient = useEinkMode((s) => s.ambient);
  const brightness = useEinkMode((s) => s.brightness);
  const warmth = useEinkMode((s) => s.warmth);
  const monoImages = useEinkMode((s) => s.monoImages);

  const toggleEnabled = useEinkMode((s) => s.toggleEnabled);
  const setEnabled = useEinkMode((s) => s.setEnabled);
  const setAmbient = useEinkMode((s) => s.setAmbient);
  const setBrightness = useEinkMode((s) => s.setBrightness);
  const setWarmth = useEinkMode((s) => s.setWarmth);
  const setMonoImages = useEinkMode((s) => s.setMonoImages);
  const reset = useEinkMode((s) => s.reset);

  const lcdEnabled = useReflectiveLcd((s) => s.enabled);
  const lcdPanel = useReflectiveLcd((s) => s.panel);
  const toggleLcdEnabled = useReflectiveLcd((s) => s.toggleEnabled);
  const activateLcdPanel = useReflectiveLcd((s) => s.activatePanel);
  const resetLcd = useReflectiveLcd((s) => s.reset);

  const handleReset = () => {
    if (lcdEnabled) {
      resetLcd();
      return;
    }
    if (enabled) {
      reset();
      return;
    }
    reset();
    resetLcd();
  };

  const ambientOptions: Array<{
    value: EinkAmbientPreset;
    label: string;
    hint: string;
  }> = [
    {
      value: "window",
      label: t("eink.ambientWindow"),
      hint: t("eink.ambientWindowHint"),
    },
    {
      value: "sunlight",
      label: t("eink.ambientSunlight"),
      hint: t("eink.ambientSunlightHint"),
    },
    {
      value: "lamp",
      label: t("eink.ambientLamp"),
      hint: t("eink.ambientLampHint"),
    },
  ];

  const lcdPanelOptions: Array<{
    value: ReflectiveLcdPanel;
    label: string;
    code: string;
    hint: string;
  }> = [
    {
      value: "olive-stn",
      label: t("lcd.panelOlive"),
      code: "STN",
      hint: t("lcd.panelOliveHint"),
    },
    {
      value: "silver-fstn",
      label: t("lcd.panelSilver"),
      code: "FSTN",
      hint: t("lcd.panelSilverHint"),
    },
    {
      value: "el-backlit",
      label: t("lcd.panelEl"),
      code: "EL",
      hint: t("lcd.panelElHint"),
    },
  ];

  const handleSelectAmbient = (preset: EinkAmbientPreset) => {
    if (!enabled) setEnabled(true);
    setAmbient(preset);
  };

  const modeTitle = lcdEnabled ? t("lcd.sectionTitle") : t("eink.popoverTitle");
  const modeSubtitle = lcdEnabled
    ? t("lcd.sectionSubtitle")
    : t("eink.popoverSubtitle");

  return (
    <div className={compact ? "reader-typo-display-section" : undefined}>
      {compact ? (
        <div className="reader-typo-label-row">
          <span>{t("reader.displayModeSection")}</span>
          {(enabled || lcdEnabled) && (
            <button
              type="button"
              className="reader-typo-reset"
              onClick={handleReset}
            >
              {t("eink.reset")}
            </button>
          )}
        </div>
      ) : (
        <div className="eink-pop-head">
          <div className="eink-pop-title-wrap">
            <span className="eink-pop-title">{modeTitle}</span>
            <span className="eink-pop-subtitle">{modeSubtitle}</span>
          </div>
          <button
            type="button"
            className="eink-pop-reset"
            onClick={handleReset}
          >
            {t("eink.reset")}
          </button>
        </div>
      )}

      <div className="eink-switch-row">
        <div className="eink-switch-copy">
          <span className="eink-switch-label">{t("eink.enableLabel")}</span>
          <span className="eink-switch-hint">{t("eink.enableHint")}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t("eink.enableLabel")}
          className="eink-switch"
          onClick={toggleEnabled}
        >
          <span className="eink-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      {(!compact || enabled) && (
        <>
          <div className={`eink-section ${enabled ? "" : "is-muted"}`}>
            <div className="eink-label-row">
              <span>{t("eink.ambientLabel")}</span>
            </div>
            <div className="eink-presets">
              {ambientOptions.map((opt) => {
                const active = ambient === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-eink-ambient-btn={opt.value}
                    aria-pressed={active}
                    title={opt.hint}
                    className={`eink-preset-btn ${active ? "on" : ""}`}
                    onClick={() => handleSelectAmbient(opt.value)}
                  >
                    <span
                      className="eink-preset-swatch"
                      data-swatch={opt.value}
                      aria-hidden="true"
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={`eink-section ${enabled ? "" : "is-muted"}`}>
            <label htmlFor={brightnessId} className="eink-label-row">
              <span>{t("eink.frontlightBrightness")}</span>
              <span className="eink-val">{brightness}%</span>
            </label>
            <input
              id={brightnessId}
              type="range"
              className="eink-range"
              aria-label={t("eink.frontlightBrightness")}
              min={EINK_BOUNDS.brightness.min}
              max={EINK_BOUNDS.brightness.max}
              step={1}
              value={brightness}
              onChange={(e) => {
                if (!enabled) setEnabled(true);
                setBrightness(Number(e.target.value));
              }}
            />
          </div>

          <div className={`eink-section ${enabled ? "" : "is-muted"}`}>
            <label htmlFor={warmthId} className="eink-label-row">
              <span>{t("eink.frontlightWarmth")}</span>
              <span className="eink-val">{warmth}%</span>
            </label>
            <input
              id={warmthId}
              type="range"
              className="eink-range"
              aria-label={t("eink.frontlightWarmth")}
              min={EINK_BOUNDS.warmth.min}
              max={EINK_BOUNDS.warmth.max}
              step={1}
              value={warmth}
              onChange={(e) => {
                if (!enabled) setEnabled(true);
                setWarmth(Number(e.target.value));
              }}
            />
            <div className="eink-scale-hints" aria-hidden="true">
              <span>{t("eink.warmthCool")}</span>
              <span>{t("eink.warmthWarm")}</span>
            </div>
          </div>

          <div className={`eink-switch-row ${enabled ? "" : "is-muted"}`}>
            <div className="eink-switch-copy">
              <span className="eink-switch-label">
                {t("eink.monoImagesLabel")}
              </span>
              <span className="eink-switch-hint">
                {t("eink.monoImagesHint")}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={monoImages}
              aria-label={t("eink.monoImagesLabel")}
              className="eink-switch"
              onClick={() => {
                if (!enabled) setEnabled(true);
                setMonoImages(!monoImages);
              }}
            >
              <span className="eink-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </>
      )}

      <div className="eink-pop-divider" aria-hidden="true" />

      <div className="eink-switch-row">
        <div className="eink-switch-copy">
          <span className="eink-switch-label">{t("lcd.enableLabel")}</span>
          <span className="eink-switch-hint">{t("lcd.enableHint")}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={lcdEnabled}
          aria-label={t("lcd.enableLabel")}
          className="eink-switch"
          onClick={toggleLcdEnabled}
        >
          <span className="eink-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      {(!compact || lcdEnabled) && (
        <div className={`eink-section ${lcdEnabled ? "" : "is-muted"}`}>
          <div className="eink-label-row">
            <span>{t("lcd.panelLabel")}</span>
          </div>
          <div className="lcd-panel-grid">
            {lcdPanelOptions.map((opt) => {
              const active = lcdEnabled && lcdPanel === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-lcd-panel-btn={opt.value}
                  aria-pressed={active}
                  title={opt.hint}
                  className={`lcd-panel-btn ${active ? "on" : ""}`}
                  onClick={() => activateLcdPanel(opt.value)}
                >
                  <span
                    className="lcd-panel-swatch"
                    data-lcd-swatch={opt.value}
                    aria-hidden="true"
                  >
                    <span className="lcd-panel-swatch-dot" />
                  </span>
                  <span>{opt.label}</span>
                  <span className="lcd-panel-code">{opt.code}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default function EinkControlPopover() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const enabled = useEinkMode((s) => s.enabled);
  const lcdEnabled = useReflectiveLcd((s) => s.enabled);

  const anyActive = enabled || lcdEnabled;
  const modeTitle = lcdEnabled ? t("lcd.sectionTitle") : t("eink.popoverTitle");
  const triggerLabel = lcdEnabled
    ? t("lcd.sectionTitle")
    : t("eink.toolbarButton");

  const pos = useAnchoredPopover({
    open,
    anchorRef,
    popoverRef: popRef,
    onClose: () => setOpen(false),
    fallbackWidth: POPOVER_WIDTH,
    fallbackHeight: 480,
  });

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`tb-btn tb-eink ${open || anyActive ? "on" : ""} ${anyActive ? "has-mode-badge" : ""}`}
        title={triggerLabel}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-eink-active={enabled ? "true" : "false"}
        data-lcd-active={lcdEnabled ? "true" : "false"}
        onClick={() => setOpen((v) => !v)}
      >
        <svg
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="4" y="3" width="16" height="18" rx="2.5" />
          <line x1="8" y1="8" x2="16" y2="8" />
          <line x1="8" y1="12" x2="16" y2="12" />
          <line x1="8" y1="16" x2="13" y2="16" />
        </svg>
        {enabled && (
          <span className="tb-eink-badge" data-testid="toolbar-eink-badge">
            {t("eink.badgeShort")}
          </span>
        )}
        {!enabled && lcdEnabled && (
          <span className="tb-eink-badge" data-testid="toolbar-lcd-badge">
            {t("lcd.badgeShort")}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={popRef}
          className="eink-pop"
          data-papr-overlay="popover"
          role="dialog"
          aria-label={modeTitle}
          style={{ left: pos.left, top: pos.top }}
        >
          <DisplayModeControls />
        </div>
      )}
    </>
  );
}
