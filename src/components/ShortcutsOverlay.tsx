// Quiet editorial keyboard-shortcut cheat sheet opened with `?`.
//
// Renders the exact same declarative registry (`SHORTCUT_GROUPS`) as Settings
// so the two references can never drift. Escape or `?` closes the overlay and
// `useFocusTrap` restores focus to whatever was active before it opened.

import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isComposingKey } from "../lib/ime";
import { registerOverlayEscape } from "../lib/overlay";
import { formatShortcutKey, SHORTCUT_GROUPS } from "../lib/shortcuts";
import Icon from "./Icon";

interface Props {
  onClose: () => void;
}

export default function ShortcutsOverlay({ onClose }: Props) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(onClose);
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e) || e.defaultPrevented) return;
      if (
        e.key === "Escape" ||
        (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey)
      ) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unregisterEscape();
    };
  }, [onClose]);

  return (
    <div
      className="modal-backdrop shortcuts-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: modal surface click-stop matching existing dialog pattern */}
      <div
        className="shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-overlay-title"
        tabIndex={-1}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shortcuts-header">
          <h2 id="shortcuts-overlay-title">
            {t("settings.shortcuts.overlayTitle")}
          </h2>
          <button
            type="button"
            className="shortcuts-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>
        </div>

        <div className="shortcuts-body">
          <div className="shortcuts-grid">
            {SHORTCUT_GROUPS.map((group) => (
              <section className="shortcuts-group" key={group.id}>
                <h3 className="shortcuts-group-title">{t(group.titleKey)}</h3>
                <div className="shortcuts-list">
                  {group.items.map((item) => (
                    <div className="s-shortcut" key={item.id}>
                      <span className="desc">{t(item.labelKey)}</span>
                      <span className="keys">
                        {item.keys.map((token, idx) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: static ordered key tokens
                          <kbd className="s-key" key={idx}>
                            {formatShortcutKey(token)}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>

        <div className="shortcuts-footer">
          <span>{t("settings.shortcuts.overlayHint")}</span>
        </div>
      </div>
    </div>
  );
}
