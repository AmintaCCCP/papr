import { type RefObject, useEffect, useRef } from "react";
import { registerOverlayEscape } from "../lib/overlay";
import { useFocusTrap } from "./useFocusTrap";

export interface UseOverlaySurfaceOptions {
  /** Ref to the overlay surface container. */
  ref: RefObject<HTMLElement | null>;
  /** Whether the overlay is currently open/active (default true). */
  open?: boolean;
  /** Called when dismissed via Escape or outside click (unless `onOutsideClick` is provided). */
  onClose: () => void;
  /** Optional separate handler for outside clicks (defaults to `onClose`). */
  onOutsideClick?: () => void;
  /** Optional trigger/anchor ref that should be ignored by outside-click dismissal. */
  ignoreRef?: RefObject<HTMLElement | null>;
  /** Register outside-pointer dismissal (default false; true for popovers). */
  dismissOnOutsideClick?: boolean;
  /** Use capture phase for outside-click listener (default false). */
  outsideCapture?: boolean;
  /** Defer outside-click listener registration by one tick (default true). */
  deferOutside?: boolean;
  /** Trap Tab / Shift+Tab focus inside `ref` and restore focus on close (default true). */
  trapFocus?: boolean;
  /** Optional key to re-arm the focus trap when swapping between popover nodes while open. */
  trapKey?: string | number | null;
}

/**
 * Unified overlay surface lifecycle hook built on `useFocusTrap` and
 * `registerOverlayEscape`.
 *
 * Coordinates:
 * - LIFO capture-phase Escape dismissal (IME-safe via `overlay.ts`)
 * - Initial focus entry + Tab/Shift+Tab cycling inside the surface
 * - Focus restoration to the triggering control across ALL close paths
 *   (Escape, outside click, close button, action completion)
 * - Optional outside-click dismissal for floating popovers/menus
 */
export function useOverlaySurface({
  ref,
  open = true,
  onClose,
  onOutsideClick,
  ignoreRef,
  dismissOnOutsideClick = false,
  outsideCapture = false,
  deferOutside = true,
  trapFocus = true,
  trapKey,
}: UseOverlaySurfaceOptions): void {
  const onCloseRef = useRef(onClose);
  const onOutsideClickRef = useRef(onOutsideClick);
  onCloseRef.current = onClose;
  onOutsideClickRef.current = onOutsideClick;

  useFocusTrap(ref, open && trapFocus, { trapKey });

  // Ensure the container can receive fallback focus when dynamic content
  // empties (e.g. PlayerBar queue cleared while open) without becoming a
  // normal Tab stop.
  useEffect(() => {
    void trapKey;
    if (!open || !trapFocus) return;
    const el = ref.current;
    if (el && !el.hasAttribute("tabindex")) {
      el.setAttribute("tabindex", "-1");
    }
  }, [ref, open, trapFocus, trapKey]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayEscape(() => onCloseRef.current());
  }, [open]);

  useEffect(() => {
    if (!open || !dismissOnOutsideClick) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (ignoreRef?.current?.contains(target)) return;
      if (onOutsideClickRef.current) onOutsideClickRef.current();
      else onCloseRef.current();
    };
    if (!deferOutside) {
      document.addEventListener("mousedown", onPointerDown, outsideCapture);
      return () => {
        document.removeEventListener(
          "mousedown",
          onPointerDown,
          outsideCapture,
        );
      };
    }
    const id = window.setTimeout(() => {
      document.addEventListener("mousedown", onPointerDown, outsideCapture);
    }, 0);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("mousedown", onPointerDown, outsideCapture);
    };
  }, [
    open,
    dismissOnOutsideClick,
    ref,
    ignoreRef,
    outsideCapture,
    deferOutside,
  ]);
}
