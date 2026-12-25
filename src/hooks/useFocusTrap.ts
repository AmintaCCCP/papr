// Contain keyboard focus within a modal dialog while it is open, so Tab can't
// walk into the (visually obscured) background behind it.

import { type RefObject, useEffect, useRef } from "react";

const FOCUSABLE =
  "a[href], button:not([disabled]), input:not([disabled]), " +
  "select:not([disabled]), textarea:not([disabled]), " +
  '[tabindex]:not([tabindex="-1"])';

/**
 * True when `el` can actually receive focus right now. The `FOCUSABLE`
 * selector matches by tag/attribute alone, so it also picks up elements that
 * are not visible — e.g. the `display:none` hidden file `<input>` the
 * Settings dialog uses for OPML import. `.focus()` on such an element is a
 * silent no-op, so if it were treated as the trap's first/last item the
 * Tab/Shift+Tab wrap-around would land focus nowhere. `getClientRects()` is
 * empty for any element rendered with `display:none` (and for one inside a
 * collapsed ancestor), which reliably excludes them.
 */
function isVisible(el: HTMLElement): boolean {
  return el.getClientRects().length > 0;
}

export interface UseFocusTrapOptions {
  /** Temporarily suspend Tab trapping without restoring focus or clearing the saved trigger. */
  paused?: boolean;
  /** Optional key to re-attach the trap and re-enter focus when the target node swaps while open. */
  trapKey?: string | number | null;
}

/**
 * Trap Tab / Shift+Tab inside `ref`'s subtree while active.
 *
 * `enabled` lets a component that stays mounted but toggles its modal on and
 * off (rather than mounting fresh each time) re-arm the trap: the effect
 * re-runs when it flips, by which point `ref` points at the now-rendered node.
 *
 * `options.paused` disables Tab handling while keeping the original
 * focus-restore target intact (for example when a nested ConfirmDialog opens
 * on top of a dialog).
 *
 * `options.trapKey` re-attaches the trap and moves focus into `ref` when a
 * persistent surface swaps between popover nodes while remaining open.
 */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  enabled = true,
  options?: UseFocusTrapOptions,
) {
  const paused = options?.paused ?? false;
  const trapKey = options?.trapKey;
  const restoreRef = useRef<HTMLElement | null>(null);
  // Captured during render, i.e. before React's commit applies a descendant's
  // `autoFocus`. Reading it in the effect below would save the dialog's own
  // field instead of the trigger: on close that field is already detached, so
  // focus would go nowhere.
  if (enabled && restoreRef.current === null) {
    restoreRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }

  // Restore focus only when the trap is fully disabled or unmounted — never
  // when temporarily paused or swapping between active `trapKey` nodes.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      const prev = restoreRef.current;
      restoreRef.current = null;
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, [enabled]);

  useEffect(() => {
    void trapKey;
    if (!enabled || paused) return;
    const el = ref.current;
    if (!el) return;
    // Move focus in unless something inside already took it (a dialog's own
    // autofocused field). Without this, a dialog opened from a context menu
    // leaves focus on the (now obscured) trigger and tabs nowhere.
    if (!el.contains(document.activeElement)) {
      const first = Array.from(
        el.querySelectorAll<HTMLElement>(FOCUSABLE),
      ).filter(isVisible)[0];
      (first ?? el).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      // Only visible elements can take focus — a hidden match (the dialog's
      // `display:none` file input) as first/last would break the wrap-around.
      const items = Array.from(
        el.querySelectorAll<HTMLElement>(FOCUSABLE),
      ).filter(isVisible);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("keydown", onKey);
    };
  }, [ref, enabled, paused, trapKey]);
}
