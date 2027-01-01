import { useId } from "react";
import { useTranslation } from "react-i18next";
import { EINK_BOUNDS, type EinkAmbientPreset, useEinkMode } from "../einkMode";
import { type ReflectiveLcdPanel, useReflectiveLcd } from "../reflectiveLcd";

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
