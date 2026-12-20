import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSystemFonts } from "../hooks/useSystemFonts";

interface Props {
  value: string;
  onChange: (value: string) => void;
  variant: "popover" | "settings";
}

/** Desktop custom reading font control combining manual input (including
 *  comma-separated fallback chains) with a searchable picker of locally
 *  installed system fonts. Gracefully degrades to manual input when font
 *  enumeration is unavailable. */
export default function CustomFontPicker({ value, onChange, variant }: Props) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const listboxId = useId();
  const { fonts, available, isLoading } = useSystemFonts(true);

  const normalizedValue = value.trim().toLowerCase();

  const filteredFonts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return fonts;
    return fonts.filter((f) => f.toLowerCase().includes(q));
  }, [fonts, search]);
  const activeOption =
    activeIndex >= 0 && activeIndex < filteredFonts.length ? activeIndex : -1;

  const inputClassName =
    variant === "popover"
      ? "reader-typo-custom-input"
      : "s-input custom-font-manual-input";

  return (
    <div className={`custom-font-picker custom-font-picker--${variant}`}>
      <input
        type="text"
        className={inputClassName}
        aria-label={t("settings.reading.customFontLabel")}
        placeholder={t("settings.reading.customFontPlaceholder")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />

      {isLoading ? (
        <div className="custom-font-status" role="status">
          {t("settings.reading.customFontLoading")}
        </div>
      ) : available && fonts.length > 0 ? (
        <div className="custom-font-browser">
          <div className="custom-font-search-row">
            <input
              type="search"
              className="custom-font-search"
              aria-label={t("settings.reading.customFontSearchPlaceholder")}
              aria-controls={listboxId}
              placeholder={t("settings.reading.customFontSearchPlaceholder")}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setActiveIndex(-1);
              }}
              onKeyDown={(e) => {
                if (filteredFonts.length === 0) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setActiveIndex((i) => {
                    const base =
                      i >= 0 && i < filteredFonts.length
                        ? i
                        : delta > 0
                          ? -1
                          : filteredFonts.length;
                    return (
                      (base + delta + filteredFonts.length) %
                      filteredFonts.length
                    );
                  });
                } else if (e.key === "Enter" && activeOption >= 0) {
                  e.preventDefault();
                  onChange(filteredFonts[activeOption]);
                }
              }}
              aria-activedescendant={
                activeOption >= 0
                  ? `${listboxId}-option-${activeOption}`
                  : undefined
              }
            />
            <span className="custom-font-count">
              {t("settings.reading.customFontCount", {
                count: filteredFonts.length,
              })}
            </span>
          </div>
          {filteredFonts.length === 0 ? (
            <div className="custom-font-status">
              {t("settings.reading.customFontEmpty")}
            </div>
          ) : (
            <div
              id={listboxId}
              className="custom-font-list"
              role="listbox"
              aria-label={t("settings.reading.customFontLabel")}
            >
              {filteredFonts.map((font, index) => {
                const selected = font.toLowerCase() === normalizedValue;
                return (
                  <button
                    key={font}
                    id={`${listboxId}-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    tabIndex={
                      activeOption >= 0
                        ? activeOption === index
                          ? 0
                          : -1
                        : index === 0
                          ? 0
                          : -1
                    }
                    onFocus={() => setActiveIndex(index)}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={`custom-font-option ${selected ? "on" : ""}`}
                    style={{ fontFamily: `"${font}", var(--ui)` }}
                    onClick={() => onChange(font)}
                  >
                    <span className="custom-font-option-name">{font}</span>
                    {selected && (
                      <span
                        className="custom-font-option-check"
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="custom-font-status">
          {t("settings.reading.customFontUnavailable")}
        </div>
      )}
    </div>
  );
}
