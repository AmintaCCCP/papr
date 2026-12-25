// Quiet editorial keyboard-shortcut cheat sheet opened with `?` (or its
// effective binding).
//
// Renders the exact same declarative registry (`SHORTCUT_GROUPS`) as Settings,
// resolved through `getEffectiveShortcutKeys` so user overrides and WCAG 2.1.4
// character-shortcut modes are always reflected accurately. Escape or the
// active `keyboard-shortcuts` binding closes the overlay and `useFocusTrap`
// restores focus to whatever was active before it opened.

import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isComposingKey } from "../lib/ime";
import { registerOverlayEscape } from "../lib/overlay";
import { isMac } from "../lib/platform";
import {
  type CharacterShortcutsMode,
  formatShortcutKey,
  formatShortcutKeys,
  getEffectiveShortcutKeys,
  isEditableTarget,
  matchesShortcut,
  SHORTCUT_GROUPS,
} from "../lib/shortcuts";
import { useUi } from "../store";
import Icon from "./Icon";
import { Select } from "./SettingsControls";

interface Props {
  onClose: () => void;
}

export default function ShortcutsOverlay({ onClose }: Props) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const modeSelectId = useId();
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const shortcutOverrides = useUi((s) => s.shortcutOverrides);
  const characterShortcutsMode = useUi((s) => s.prefs.characterShortcutsMode);
  const setPref = useUi((s) => s.setPref);

  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(onClose);
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e) || e.defaultPrevented) return;
      if (isEditableTarget(e.target)) return;
      const st = useUi.getState();
      if (
        matchesShortcut(e, "keyboard-shortcuts", {
          overrides: st.shortcutOverrides,
          characterShortcutsMode: st.prefs.characterShortcutsMode,
        })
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

  const shortcutOpts = {
    overrides: shortcutOverrides,
    characterShortcutsMode,
  };

  const helpKeys = getEffectiveShortcutKeys("keyboard-shortcuts", shortcutOpts);
  const footerHint = !helpKeys
    ? t("settings.shortcuts.overlayHintEscOnly")
    : helpKeys.length === 1 && helpKeys[0] === "?"
      ? t("settings.shortcuts.overlayHint")
      : t("settings.shortcuts.overlayHintCustom", {
          key: formatShortcutKeys(helpKeys),
        });

  const modeOptions: readonly {
    value: CharacterShortcutsMode;
    label: string;
  }[] = [
    { value: "single", label: t("settings.shortcuts.charModeSingle") },
    {
      value: "alt",
      label: isMac
        ? t("settings.shortcuts.charModeOption")
        : t("settings.shortcuts.charModeAlt"),
    },
    { value: "off", label: t("settings.shortcuts.charModeOff") },
  ];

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
                  {group.items.map((item) => {
                    const effective = getEffectiveShortcutKeys(
                      item.id,
                      shortcutOpts,
                    );
                    return (
                      <div className="s-shortcut" key={item.id}>
                        <span className="desc">{t(item.labelKey)}</span>
                        <span className="keys">
                          {effective ? (
                            effective.map((token, idx) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: ordered key tokens
                              <kbd className="s-key" key={idx}>
                                {formatShortcutKey(token)}
                              </kbd>
                            ))
                          ) : (
                            <span className="s-shortcut-off">
                              {t("settings.shortcuts.disabledBadge")}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </div>

        <div className="shortcuts-footer">
          <span className="shortcuts-footer-hint">{footerHint}</span>
          <div className="shortcuts-footer-mode">
            <label htmlFor={modeSelectId} className="shortcuts-footer-label">
              {t("settings.shortcuts.charModeLabel")}
            </label>
            <Select
              id={modeSelectId}
              value={characterShortcutsMode}
              options={modeOptions}
              onChange={(v) => setPref({ characterShortcutsMode: v })}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
