// Anchored toolbar popover positioning & dismissal lifecycle.
//
// Shared by toolbar popovers that align their right edge to an anchor button
// below it, clamp within the viewport on window resize / content resize,
// dismiss on Escape while restoring focus to the anchor, and dismiss on
// capture-phase outside clicks while exempting clicks on the anchor button.

import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { registerOverlayEscape } from "../lib/overlay";
import { clampAxis } from "../lib/viewport";

export interface UseAnchoredPopoverOptions {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  fallbackWidth: number;
  fallbackHeight: number;
  viewportMargin?: number;
  offsetY?: number;
}

export interface AnchoredPopoverPosition {
  left: number;
  top: number;
}

export function useAnchoredPopover({
  open,
  anchorRef,
  popoverRef,
  onClose,
  fallbackWidth,
  fallbackHeight,
  viewportMargin = 10,
  offsetY = 8,
}: UseAnchoredPopoverOptions): AnchoredPopoverPosition {
  const [pos, setPos] = useState<AnchoredPopoverPosition>(() => ({
    left: viewportMargin,
    top: 52,
  }));

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const pop = popoverRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = pop?.offsetWidth || fallbackWidth;
      const height = pop?.offsetHeight || fallbackHeight;
      const left = clampAxis(
        rect.right - width,
        width,
        window.innerWidth,
        viewportMargin,
      );
      const top = clampAxis(
        rect.bottom + offsetY,
        height,
        window.innerHeight,
        viewportMargin,
      );
      setPos({ left, top });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    const pop = popoverRef.current;
    const ro =
      typeof ResizeObserver !== "undefined" && pop
        ? new ResizeObserver(updatePosition)
        : null;
    if (ro && pop) ro.observe(pop);
    return () => {
      window.removeEventListener("resize", updatePosition);
      ro?.disconnect();
    };
  }, [
    open,
    anchorRef,
    popoverRef,
    fallbackWidth,
    fallbackHeight,
    viewportMargin,
    offsetY,
  ]);

  useEffect(() => {
    if (!open) return;
    const unregisterEscape = registerOverlayEscape(() => {
      onCloseRef.current();
      anchorRef.current?.focus();
    });
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      unregisterEscape();
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [open, anchorRef, popoverRef]);

  return pos;
}
