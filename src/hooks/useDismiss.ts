// Outside-click / Escape dismissal for floating popovers (context menus,
// pickers, share menus). Every popover reimplemented the same effect: a
// `mousedown` listener that closes on a click outside `ref`, an Escape
// `keydown` listener, and a `setTimeout(0)` so the very click/keypress that
// opened the popover does not immediately close it. Centralised here.

import { type RefObject, useEffect, useRef } from "react";
import { registerOverlayEscape } from "../lib/overlay";

interface Options {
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
  { onFocusOut = false }: Options = {},
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const close = () => onCloseRef.current();
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onBlur = (e: FocusEvent) => {
      const next = e.relatedTarget as Node | null;
      if (next && !ref.current?.contains(next)) close();
    };
    let unregisterEscape: (() => void) | null = null;
    const tm = window.setTimeout(() => {
      document.addEventListener("mousedown", onDown);
      unregisterEscape = registerOverlayEscape(close);
      if (onFocusOut) document.addEventListener("focusout", onBlur);
    }, 0);
    return () => {
      window.clearTimeout(tm);
      document.removeEventListener("mousedown", onDown);
      unregisterEscape?.();
      document.removeEventListener("focusout", onBlur);
    };
  }, [ref, onFocusOut]);
}
