import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDismiss } from "../hooks/useDismiss";
import { useMenuKeyboard } from "../hooks/useMenuKeyboard";
import { clampToViewport } from "../lib/viewport";
import { useUi } from "../store";
import Icon, { type IconName } from "./Icon";

export type MenuEntry =
  | {
      icon?: IconName;
      label: string;
      shortcut?: string;
      danger?: boolean;
      onClick: () => void;
    }
  | { separator: true }
  | {
      /** A row of colour swatches — for picking a tag colour. */
      swatches: { value: string; color: string }[];
      current: string;
      onPick: (value: string) => void;
    };

interface Props {
  x: number;
  y: number;
  items: MenuEntry[];
  onClose: () => void;
  preserveSelection?: boolean;
}

function hasActiveSelection(): boolean {
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed);
}

/** Floating context menu, clamped inside the viewport — design `.ctx-menu`. */
export default function ContextMenu({
  x,
  y,
  items,
  onClose,
  preserveSelection,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [keepSelection] = useState(
    () => preserveSelection ?? hasActiveSelection(),
  );

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // The menu is anchored at the mouse cursor, so it can open anywhere. The
    // shared clamp pulls it back from the right/bottom edges and floors it at
    // the 8px margin, so a menu taller/wider than the window stays reachable.
    setPos(
      clampToViewport({ x, y, width: r.width, height: r.height, margin: 8 }),
    );
  }, [x, y]);

  useDismiss(ref, onClose);

  // Flag a menu as open for the whole app. The reader's native original-page
  // webview floats above the DOM, so it must suspend while a menu is up or it
  // covers the menu's right edge (issue #74). One signal here covers every
  // context menu, since they all render through this component.
  useEffect(() => {
    const setMenuOpen = useUi.getState().setMenuOpen;
    setMenuOpen(true);
    return () => setMenuOpen(false);
  }, []);

  // Focus management on open/close plus Arrow/Home/End/Enter navigation,
  // shared with the other role="menu" popovers.
  const onKeyDown = useMenuKeyboard(ref, true, {
    preserveSelection: keepSelection,
  });

  return (
    <div
      className="ctx-menu"
      data-papr-overlay="menu"
      ref={ref}
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {items.map((it, i) =>
        "separator" in it ? (
          // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
          // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
          <div key={i} className="ctx-sep" role="separator" />
        ) : "swatches" in it ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
          <div key={i} className="ctx-swatches">
            {it.swatches.map((sw) => (
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: pre-existing accessibility pattern preserved during Biome adoption
              <button
                type="button"
                key={sw.value}
                className={`ctx-swatch ${sw.value === it.current ? "on" : ""}`}
                role="menuitem"
                tabIndex={-1}
                style={{ background: sw.color }}
                aria-label={sw.value}
                aria-pressed={sw.value === it.current}
                onClick={() => {
                  it.onPick(sw.value);
                  onClose();
                }}
              />
            ))}
          </div>
        ) : (
          // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
            key={i}
            className="ctx-item"
            role="menuitem"
            tabIndex={-1}
            style={it.danger ? { color: "oklch(0.55 0.17 28)" } : undefined}
            onClick={() => {
              it.onClick();
              onClose();
            }}
          >
            <span className="ctx-ico">
              {it.icon && <Icon name={it.icon} size={13} />}
            </span>
            {it.label}
            {it.shortcut && <span className="ctx-shortcut">{it.shortcut}</span>}
          </div>
        ),
      )}
    </div>
  );
}
