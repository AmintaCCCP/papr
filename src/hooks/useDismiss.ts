// Outside-click / Escape dismissal for floating popovers (context menus,
// pickers, share menus). Every popover reimplemented the same effect: a
// `mousedown` listener that closes on a click outside `ref`, an Escape
// `keydown` listener, and an optional `setTimeout(0)` so the very click that
// opened the popover does not immediately close it. Centralised here.

import { type RefObject, useEffect, useRef } from "react";
import { registerOverlayEscape } from "../lib/overlay";

export interface UseDismissOptions {
  /** Whether the dismissal listeners are active (default `true`). */
  enabled?: boolean;
  /** Defer attaching `mousedown` (and optional `focusout`) via `setTimeout(0)`
   *  so the opening click does not immediately dismiss the popover (default `true`).
   *  Escape is always registered synchronously when `enabled` is true so LIFO
   *  overlay stacking order is preserved. */
  defer?: boolean;
  /** Listen to `mousedown` in the capture phase so descendant `stopPropagation`
   *  cannot block outside-click dismissal (default `false`). */
  capture?: boolean;
  /** Custom callback invoked on outside clicks; falls back to `onClose`. */
  onOutsideClick?: () => void;
  /** Also dismiss when focus leaves the popover subtree (Tab past the last
   *  control). A null relatedTarget is ignored — left to the click/Escape
   *  paths — since focus falling to <body> is not a deliberate move out. */
  onFocusOut?: boolean;
}

/** Dismiss `ref`'s popover on an outside click, Escape, or (optionally) a
 *  Tab out of its subtree. */
export function useDismiss(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
  {
    enabled = true,
    defer = true,
    capture = false,
    onOutsideClick,
    onFocusOut = false,
  }: UseDismissOptions = {},
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOutsideClickRef = useRef(onOutsideClick);
  onOutsideClickRef.current = onOutsideClick;

  useEffect(() => {
    if (!enabled) return;

    const close = () => onCloseRef.current();
    const handleOutsideClick = () =>
      (onOutsideClickRef.current ?? onCloseRef.current)();
    const onDown = (e: MouseEvent) => {
      const el = ref.current;
      if (!el || !el.contains(e.target as Node)) handleOutsideClick();
    };
    const onBlur = (e: FocusEvent) => {
      const el = ref.current;
      const next = e.relatedTarget as Node | null;
      if (next && (!el || !el.contains(next))) close();
    };

    const unregisterEscape = registerOverlayEscape(close);
    const bind = () => {
      document.addEventListener("mousedown", onDown, capture);
      if (onFocusOut) document.addEventListener("focusout", onBlur);
    };

    let tm: number | null = null;
    if (defer) {
      tm = window.setTimeout(bind, 0);
    } else {
      bind();
    }

    return () => {
      if (tm !== null) window.clearTimeout(tm);
      document.removeEventListener("mousedown", onDown, capture);
      document.removeEventListener("focusout", onBlur);
      unregisterEscape();
    };
  }, [ref, enabled, defer, capture, onFocusOut]);
}
