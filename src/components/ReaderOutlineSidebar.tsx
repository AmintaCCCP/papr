import { type RefObject, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFocusTrap } from "../hooks/useFocusTrap";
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
  returnFocusTo?: RefObject<HTMLElement | null>;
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
  returnFocusTo,
  onSelectHeading,
  onToggleAlwaysVisible,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const copy = getReaderListPolishCopy(i18n.language);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  // Trap focus inside the narrow-viewport drawer and restore focus on close.
  useFocusTrap(drawerRef, narrowMode);

  // If the drawer was opened without focus on the toolbar trigger (e.g. via
  // command palette), ensure focus still returns to the toolbar button on close.
  useEffect(() => {
    if (!narrowMode) return;
    return () => {
      const trigger = returnFocusTo?.current;
      if (
        trigger?.isConnected &&
        (!document.activeElement || document.activeElement === document.body)
      ) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [narrowMode, returnFocusTo]);

  // Keep the active heading visible inside long outline lists as the user scrolls.
  useEffect(() => {
    if (activeIndex < 0) return;
    const el = activeItemRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeIndex]);

  const minLevel =
    headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 2;

  const content = (
    <>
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
    </>
  );

  if (narrowMode) {
    return (
      <>
        <button
          type="button"
          className="reader-outline-backdrop"
          data-testid="reader-outline-backdrop"
          tabIndex={-1}
          aria-label={copy.outline.closeDrawer}
          onClick={onClose}
        />
        <div
          ref={drawerRef}
          id="reader-outline-sidebar"
          className="reader-outline-sidebar is-drawer"
          data-testid="reader-outline-sidebar"
          data-outline-mode="drawer"
          role="dialog"
          aria-modal="true"
          aria-label={t("reader.outlineLabel")}
          tabIndex={-1}
        >
          <nav
            className="reader-outline-drawer-nav"
            aria-label={t("reader.outlineLabel")}
          >
            {content}
          </nav>
        </div>
      </>
    );
  }

  return (
    <nav
      id="reader-outline-sidebar"
      className="reader-outline-sidebar is-docked"
      data-testid="reader-outline-sidebar"
      data-outline-mode="docked"
      aria-label={t("reader.outlineLabel")}
    >
      {content}
    </nav>
  );
}
