import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useEinkMode } from "../einkMode";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import {
  createCustomTypographyPreset,
  findActivePresetId,
  getBuiltinTypographyPresets,
  getTypographyPresetCopy,
  loadCustomTypographyPresets,
  MAX_CUSTOM_TYPOGRAPHY_PRESETS,
  type ReaderTypographyPreset,
  type ReaderTypographyValues,
  saveCustomTypographyPresets,
} from "../lib/readerTypographyPresets";
import { useReflectiveLcd } from "../reflectiveLcd";
import {
  type Mode,
  READER_BOUNDS,
  type ReaderAlign,
  type ReaderFont,
  resolveMode,
  useUi,
} from "../store";
import { THEME_PRESETS } from "../themes";
import CustomFontPicker from "./CustomFontPicker";
import { DisplayModeControls } from "./EinkControlPopover";
import Icon, { type IconName } from "./Icon";
import "./ReaderTypographyPresets.css";

interface Props {
  anchorRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

const POPOVER_WIDTH = 348;

function pickLocaleCopy(
  lang: string,
  copy: { en: string; zh: string; ja: string },
): string {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return copy.zh;
  if (normalized.startsWith("ja")) return copy.ja;
  return copy.en;
}

export default function ReaderTypographyPopover({ anchorRef, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const popRef = useRef<HTMLDivElement>(null);

  const einkEnabled = useEinkMode((s) => s.enabled);
  const setEinkEnabled = useEinkMode((s) => s.setEnabled);
  const lcdEnabled = useReflectiveLcd((s) => s.enabled);
  const setLcdEnabled = useReflectiveLcd((s) => s.setEnabled);

  const palette = useUi((s) => s.palette);
  const mode = useUi((s) => s.mode);
  const readerFont = useUi((s) => s.readerFont);
  const readerCustomFont = useUi((s) => s.readerCustomFont);
  const readerSize = useUi((s) => s.readerSize);
  const readerLeading = useUi((s) => s.readerLeading);
  const readerWidth = useUi((s) => s.readerWidth);
  const readerParagraphGap = useUi((s) => s.readerParagraphGap);
  const readerLetterSpacing = useUi((s) => s.readerLetterSpacing);
  const readerAlign = useUi((s) => s.readerAlign);

  const setPalette = useUi((s) => s.setPalette);
  const setMode = useUi((s) => s.setMode);
  const setReaderFont = useUi((s) => s.setReaderFont);
  const setReaderCustomFont = useUi((s) => s.setReaderCustomFont);
  const setReaderAlign = useUi((s) => s.setReaderAlign);
  const setReader = useUi((s) => s.setReader);
  const resetReaderTypography = useUi((s) => s.resetReaderTypography);
  const resolvedMode = resolveMode(mode);

  const [customPresets, setCustomPresets] = useState<ReaderTypographyPreset[]>(
    () => loadCustomTypographyPresets(),
  );
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const presetInputRef = useRef<HTMLInputElement>(null);
  const saveTriggerRef = useRef<HTMLButtonElement>(null);
  const wasSavingPresetRef = useRef(false);

  useEffect(() => {
    if (savingPreset) {
      wasSavingPresetRef.current = true;
      presetInputRef.current?.focus();
      return;
    }
    if (wasSavingPresetRef.current) {
      wasSavingPresetRef.current = false;
      saveTriggerRef.current?.focus();
    }
  }, [savingPreset]);

  useEffect(() => {
    if (!savingPreset) return;
    return registerOverlayEscape(() => {
      setSavingPreset(false);
      setPresetNameDraft("");
    });
  }, [savingPreset]);

  const presetCopy = useMemo(
    () => getTypographyPresetCopy(i18n.language),
    [i18n.language],
  );
  const builtinPresets = useMemo(
    () => getBuiltinTypographyPresets(i18n.language),
    [i18n.language],
  );
  const allPresets = useMemo(
    () => [...builtinPresets, ...customPresets],
    [builtinPresets, customPresets],
  );

  const currentValues: ReaderTypographyValues = useMemo(
    () => ({
      readerFont,
      readerCustomFont,
      readerSize,
      readerLeading,
      readerWidth,
      readerParagraphGap,
      readerLetterSpacing,
      readerAlign,
    }),
    [
      readerFont,
      readerCustomFont,
      readerSize,
      readerLeading,
      readerWidth,
      readerParagraphGap,
      readerLetterSpacing,
      readerAlign,
    ],
  );

  const activePresetId = useMemo(
    () => findActivePresetId(currentValues, allPresets),
    [currentValues, allPresets],
  );

  const applyPreset = (preset: ReaderTypographyPreset) => {
    const v = preset.values;
    setReaderFont(v.readerFont);
    setReaderCustomFont(v.readerCustomFont);
    setReaderAlign(v.readerAlign);
    setReader({
      readerSize: v.readerSize,
      readerLeading: v.readerLeading,
      readerWidth: v.readerWidth,
      readerParagraphGap: v.readerParagraphGap,
      readerLetterSpacing: v.readerLetterSpacing,
    });
  };

  const commitSavePreset = () => {
    const clean = presetNameDraft.trim();
    if (!clean || customPresets.length >= MAX_CUSTOM_TYPOGRAPHY_PRESETS) return;
    const created = createCustomTypographyPreset(clean, currentValues);
    const next = [...customPresets, created];
    setCustomPresets(next);
    saveCustomTypographyPresets(next);
    setPresetNameDraft("");
    setSavingPreset(false);
  };

  const deleteCustomPreset = (id: string) => {
    const next = customPresets.filter((p) => p.id !== id);
    setCustomPresets(next);
    saveCustomTypographyPresets(next);
  };

  const handlePresetNameKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commitSavePreset();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setSavingPreset(false);
      setPresetNameDraft("");
    }
  };

  const pos = useAnchoredPopover({
    open: true,
    anchorRef,
    popoverRef: popRef,
    onClose,
    fallbackWidth: POPOVER_WIDTH,
    fallbackHeight: 420,
    offsetY: 12,
  });
  useFocusTrap(popRef, true);

  const modeOptions: Array<{ value: Mode; label: string; icon: IconName }> = [
    { value: "light", label: t("settings.appearance.light"), icon: "sun" },
    { value: "dark", label: t("settings.appearance.dark"), icon: "moon" },
    {
      value: "system",
      label: t("settings.appearance.system"),
      icon: "monitor",
    },
  ];

  const fontOptions: Array<{ value: ReaderFont; label: string }> = [
    { value: "serif", label: t("settings.reading.serif") },
    { value: "sans", label: t("settings.reading.sans") },
    { value: "hyperlegible", label: t("settings.reading.hyperlegible") },
    { value: "mono", label: t("settings.reading.mono") },
    { value: "system-serif", label: t("settings.reading.systemSerif") },
    { value: "system-sans", label: t("settings.reading.systemSans") },
    { value: "custom", label: t("settings.reading.customFont") },
  ];

  const alignOptions: Array<{ value: ReaderAlign; label: string }> = [
    { value: "left", label: t("settings.reading.alignLeft") },
    { value: "justify", label: t("settings.reading.alignJustify") },
  ];

  const letterSpacingLabel = `${readerLetterSpacing >= 0 ? "+" : ""}${(readerLetterSpacing / 1000).toFixed(3)}em`;

  return createPortal(
    <div
      ref={popRef}
      className="reader-typo-pop"
      data-papr-overlay="popover"
      role="dialog"
      aria-label={t("reader.tbTypography")}
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
    >
      <div className="reader-typo-head">
        <span className="reader-typo-title">{t("reader.tbTypography")}</span>
        <button
          type="button"
          className="reader-typo-reset"
          onClick={resetReaderTypography}
        >
          {t("settings.reading.resetTypography")}
        </button>
      </div>

      <div
        className="reader-typo-presets"
        data-testid="reader-typography-presets"
      >
        <div className="reader-typo-label-row">
          <span>{presetCopy.sectionTitle}</span>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: compact preset card grid matches popover button groups */}
        <div
          className="reader-typo-presets-grid"
          role="group"
          aria-label={presetCopy.presetsGroupAria}
        >
          {builtinPresets.map((preset) => {
            const active = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                data-typography-preset={preset.id}
                aria-pressed={active}
                className={`reader-typo-preset-card ${active ? "on" : ""}`}
                onClick={() => applyPreset(preset)}
              >
                <span className="reader-typo-preset-name">{preset.name}</span>
                {preset.subtitle && (
                  <span className="reader-typo-preset-sub">
                    {preset.subtitle}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* biome-ignore lint/a11y/useSemanticElements: compact custom preset pill strip matches popover layout */}
        <div
          className="reader-typo-custom-row"
          role="group"
          aria-label={presetCopy.customRowAria}
        >
          {customPresets.map((preset) => {
            const active = activePresetId === preset.id;
            return (
              <span
                key={preset.id}
                data-custom-preset={preset.id}
                className={`reader-typo-custom-pill ${active ? "on" : ""}`}
              >
                <button
                  type="button"
                  className="reader-typo-custom-apply"
                  aria-pressed={active}
                  onClick={() => applyPreset(preset)}
                >
                  {preset.name}
                </button>
                <button
                  type="button"
                  className="reader-typo-custom-del"
                  aria-label={presetCopy.deletePresetAria(preset.name)}
                  title={presetCopy.deletePresetAria(preset.name)}
                  onClick={() => deleteCustomPreset(preset.id)}
                >
                  ×
                </button>
              </span>
            );
          })}

          {savingPreset ? (
            <div className="reader-typo-save-form">
              <input
                ref={presetInputRef}
                type="text"
                className="reader-typo-save-input"
                aria-label={presetCopy.nameAriaLabel}
                placeholder={presetCopy.namePlaceholder}
                value={presetNameDraft}
                maxLength={24}
                onChange={(e) => setPresetNameDraft(e.target.value)}
                onKeyDown={handlePresetNameKeyDown}
              />
              <button
                type="button"
                className="reader-typo-save-btn primary"
                disabled={!presetNameDraft.trim()}
                onClick={commitSavePreset}
              >
                {presetCopy.saveConfirm}
              </button>
              <button
                type="button"
                className="reader-typo-save-btn"
                onClick={() => {
                  setSavingPreset(false);
                  setPresetNameDraft("");
                }}
              >
                {presetCopy.cancel}
              </button>
            </div>
          ) : (
            <button
              ref={saveTriggerRef}
              type="button"
              className="reader-typo-save-trigger"
              disabled={customPresets.length >= MAX_CUSTOM_TYPOGRAPHY_PRESETS}
              title={
                customPresets.length >= MAX_CUSTOM_TYPOGRAPHY_PRESETS
                  ? presetCopy.maxReached
                  : presetCopy.saveCurrent
              }
              onClick={() => setSavingPreset(true)}
            >
              {presetCopy.saveCurrent}
            </button>
          )}
        </div>
      </div>

      <div className="reader-typo-section">
        <div className="reader-typo-label-row">
          <span>{t("settings.appearance.theme")}</span>
        </div>
        {einkEnabled && (
          <div
            role="status"
            data-eink-override-banner="true"
            className="eink-override-banner"
          >
            <span>
              {pickLocaleCopy(i18n.language, {
                en: "E-Ink mode is active and overriding theme colors.",
                zh: "墨水屏模式已开启，正在覆盖当前主题配色。",
                ja: "E-Ink モードが有効なため、テーマ配色を上書きしています。",
              })}
            </span>
            <button
              type="button"
              className="s-btn sm"
              onClick={() => setEinkEnabled(false)}
            >
              {pickLocaleCopy(i18n.language, {
                en: "Turn off E-Ink",
                zh: "关闭墨水屏",
                ja: "E-Ink をオフ",
              })}
            </button>
          </div>
        )}
        {!einkEnabled && lcdEnabled && (
          <div
            role="status"
            data-lcd-override-banner="true"
            className="eink-override-banner"
          >
            <span>{t("lcd.overrideBannerShort")}</span>
            <button
              type="button"
              className="s-btn sm"
              onClick={() => setLcdEnabled(false)}
            >
              {t("lcd.turnOff")}
            </button>
          </div>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: compact mode segmented group matches popover button groups */}
        <div
          className="reader-typo-modes"
          role="group"
          aria-label={t("settings.appearance.appearance")}
        >
          {modeOptions.map((opt) => {
            const active = mode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                data-theme-mode={opt.value}
                aria-pressed={active}
                className={`reader-typo-mode-btn ${active ? "on" : ""}`}
                onClick={() => setMode(opt.value)}
              >
                <Icon name={opt.icon} size={13} />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
        <div className="reader-typo-themes">
          {THEME_PRESETS.map((preset) => {
            const swatch =
              preset.preview[preset.darkFirst ? "dark" : resolvedMode];
            const active = palette === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                data-theme-preset={preset.id}
                aria-pressed={active}
                title={t(preset.descKey)}
                className={`reader-typo-theme-btn ${active ? "on" : ""}`}
                onClick={() => setPalette(preset.id)}
              >
                <span
                  className="reader-typo-theme-swatch"
                  style={{
                    background: swatch.reader,
                    borderColor: swatch.hair,
                  }}
                  aria-hidden="true"
                >
                  <span
                    className="reader-typo-theme-dot"
                    style={{ background: swatch.accent }}
                  />
                </span>
                <span className="reader-typo-theme-label">
                  {t(preset.nameKey)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="reader-typo-section">
        <div className="reader-typo-label-row">
          <span>{t("settings.reading.bodyFont")}</span>
        </div>
        <div className="reader-typo-fonts">
          {fontOptions.map((opt) => (
            <button
              key={opt.value}
              type="button"
              data-font={opt.value}
              aria-pressed={readerFont === opt.value}
              className={`reader-typo-font-btn ${readerFont === opt.value ? "on" : ""}`}
              onClick={() => setReaderFont(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {readerFont === "custom" && (
          <CustomFontPicker
            variant="popover"
            value={readerCustomFont}
            onChange={setReaderCustomFont}
          />
        )}
      </div>

      <div className="reader-typo-sliders-grid">
        <label className="reader-typo-section">
          <span className="reader-typo-label-row">
            <span>{t("settings.reading.fontSize")}</span>
            <span className="reader-typo-val">{readerSize}px</span>
          </span>
          <input
            type="range"
            className="reader-typo-range"
            aria-label={t("settings.reading.fontSize")}
            min={READER_BOUNDS.size.min}
            max={READER_BOUNDS.size.max}
            step={1}
            value={readerSize}
            onChange={(e) => setReader({ readerSize: Number(e.target.value) })}
          />
        </label>

        <label className="reader-typo-section">
          <span className="reader-typo-label-row">
            <span>{t("settings.reading.lineHeight")}</span>
            <span className="reader-typo-val">{readerLeading}%</span>
          </span>
          <input
            type="range"
            className="reader-typo-range"
            aria-label={t("settings.reading.lineHeight")}
            min={READER_BOUNDS.leading.min}
            max={READER_BOUNDS.leading.max}
            step={5}
            value={readerLeading}
            onChange={(e) =>
              setReader({ readerLeading: Number(e.target.value) })
            }
          />
        </label>

        <label className="reader-typo-section">
          <span className="reader-typo-label-row">
            <span>{t("settings.reading.maxWidth")}</span>
            <span className="reader-typo-val">{readerWidth}px</span>
          </span>
          <input
            type="range"
            className="reader-typo-range"
            aria-label={t("settings.reading.maxWidth")}
            min={READER_BOUNDS.width.min}
            max={READER_BOUNDS.width.max}
            step={20}
            value={readerWidth}
            onChange={(e) => setReader({ readerWidth: Number(e.target.value) })}
          />
        </label>

        <label className="reader-typo-section">
          <span className="reader-typo-label-row">
            <span>{t("settings.reading.paragraphGap")}</span>
            <span className="reader-typo-val">
              {(readerParagraphGap / 100).toFixed(2)}em
            </span>
          </span>
          <input
            type="range"
            className="reader-typo-range"
            aria-label={t("settings.reading.paragraphGap")}
            min={READER_BOUNDS.paragraphGap.min}
            max={READER_BOUNDS.paragraphGap.max}
            step={5}
            value={readerParagraphGap}
            onChange={(e) =>
              setReader({ readerParagraphGap: Number(e.target.value) })
            }
          />
        </label>

        <label className="reader-typo-section">
          <span className="reader-typo-label-row">
            <span>{t("settings.reading.letterSpacing")}</span>
            <span className="reader-typo-val">{letterSpacingLabel}</span>
          </span>
          <input
            type="range"
            className="reader-typo-range"
            aria-label={t("settings.reading.letterSpacing")}
            min={READER_BOUNDS.letterSpacing.min}
            max={READER_BOUNDS.letterSpacing.max}
            step={1}
            value={readerLetterSpacing}
            onChange={(e) =>
              setReader({ readerLetterSpacing: Number(e.target.value) })
            }
          />
        </label>

        <div className="reader-typo-section">
          <div className="reader-typo-label-row">
            <span>{t("settings.reading.alignment")}</span>
          </div>
          <div className="reader-typo-align">
            {alignOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-align={opt.value}
                aria-pressed={readerAlign === opt.value}
                className={`reader-typo-align-btn ${readerAlign === opt.value ? "on" : ""}`}
                onClick={() => setReaderAlign(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="eink-pop-divider" aria-hidden="true" />
      <DisplayModeControls compact />
    </div>,
    document.body,
  );
}
