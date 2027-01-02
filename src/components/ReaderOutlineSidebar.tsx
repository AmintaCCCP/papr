import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { getReaderListPolishCopy } from "../lib/readerListPolishI18n";
import Icon from "./Icon";
import "./ReaderOutlineSidebar.css";

export interface ReaderOutlineHeading {
  index: number;
  level: number;
  text: string;
  el: HTMLHeadingElement;
}

interface Props {
  headings: readonly ReaderOutlineHeading[];
  activeIndex: number;
  alwaysVisible: boolean;
  narrowMode: boolean;
  onSelectHeading: (heading: ReaderOutlineHeading) => void;
  onToggleAlwaysVisible: () => void;
  onClose: () => void;
}

/** Side-by-side (or narrow-viewport drawer) article outline panel.
 *  Never covers article prose on desktop widths and supports a persisted
 *  "Always show" mode that keeps the outline open across article switches. */
export default function ReaderOutlineSidebar({
  headings,
  activeIndex,
  alwaysVisible,
  narrowMode,
  onSelectHeading,
  onToggleAlwaysVisible,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const copy = getReaderListPolishCopy(i18n.language);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  // Keep the active heading visible inside long outline lists as the user scrolls.
  useEffect(() => {
    if (activeIndex < 0) return;
    const el = activeItemRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeIndex]);

  const minLevel =
    headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 2;

  return (
    <>
      {narrowMode && (
        // biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses narrow outline drawer on click
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape dismissal handled in Reader
        <div
          className="reader-outline-backdrop"
          data-testid="reader-outline-backdrop"
          onClick={onClose}
        />
      )}
      <nav
        id="reader-outline-sidebar"
        className={`reader-outline-sidebar${narrowMode ? " is-drawer" : " is-docked"}`}
        data-testid="reader-outline-sidebar"
        data-outline-mode={narrowMode ? "drawer" : "docked"}
        aria-label={t("reader.outlineLabel")}
      >
        <div className="reader-outline-sidebar-header">
          <span className="reader-outline-sidebar-title">
            {t("reader.outlineLabel")}
          </span>
          <div className="reader-outline-sidebar-actions">
            <button
              type="button"
              className={`reader-outline-pin-btn${alwaysVisible ? " is-active" : ""}`}
              data-testid="reader-outline-always-show"
              aria-pressed={alwaysVisible}
              aria-label={copy.outline.alwaysShow}
              title={
                alwaysVisible
                  ? copy.outline.alwaysShowTooltipOn
                  : copy.outline.alwaysShowTooltipOff
              }
              onClick={onToggleAlwaysVisible}
            >
              <Icon name="pin" size={12} />
              <span>{copy.outline.alwaysShow}</span>
            </button>
            <button
              type="button"
              className="reader-outline-close-btn"
              data-testid="reader-outline-close"
              aria-label={copy.outline.closeDrawer}
              title={copy.outline.hideOutline}
              onClick={onClose}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        </div>
        <ul className="reader-outline-list">
          {headings.map((heading) => {
            const depth = Math.min(4, Math.max(0, heading.level - minLevel));
            const isActive = heading.index === activeIndex;
            return (
              <li key={`${heading.index}-${heading.text}`}>
                <button
                  ref={isActive ? activeItemRef : undefined}
                  type="button"
                  className={`reader-outline-item${isActive ? " active" : ""}`}
                  data-depth={depth}
                  aria-current={isActive ? "location" : undefined}
                  title={heading.text}
                  onClick={() => onSelectHeading(heading)}
                >
                  {heading.text}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </>
  );
}
