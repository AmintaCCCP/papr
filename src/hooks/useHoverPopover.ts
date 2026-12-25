import { useCallback, useEffect, useRef, useState } from "react";
import { registerOverlayEscape } from "../lib/overlay";

export interface UseHoverPopoverOptions {
  /** Delay before opening the popover in milliseconds. */
  openDelayMs: number;
  /** Grace period after leaving trigger/popover before closing (default 150ms). */
  closeDelayMs?: number;
  /** Optional hook called when dismissed via Escape or close(). */
  onClose?: () => void;
}

export interface HoverPopoverController<T> {
  /** Current open payload, or null when closed. */
  data: T | null;
  /** Schedule opening with a payload (or lazy payload factory evaluated when the timer fires). */
  open: (payloadOrFactory: T | (() => T | null), key?: string | number) => void;
  /** Schedule closing after the grace period (cancelled if pointer/focus enters the popover or trigger). */
  scheduleClose: () => void;
  /** Keep the popover open while the pointer/focus is inside the popover surface. */
  enterPopover: () => void;
  /** Schedule closing when the pointer/focus leaves the popover surface. */
  leavePopover: () => void;
  /** Immediately close and cancel pending timers (e.g. on scroll or unmount). */
  closeNow: () => void;
  /** Clear Escape latch when pointer/focus leaves the trigger so re-entering can open again. */
  resetDismissLatch: () => void;
}

/**
 * Shared WCAG 2.2 SC 1.4.13 (Content on Hover or Focus) controller.
 *
 * Ensures hover/focus popovers are:
 * - Hoverable: a grace delay lets the pointer cross the gap from trigger to
 *   popover without dismissing it, and hovering the popover keeps it open.
 * - Dismissible: registers with `registerOverlayEscape` (LIFO capture phase)
 *   so pressing Escape closes the popover without moving focus or exiting
 *   Focus Mode, and latches dismissed state until the pointer/focus leaves
 *   and re-enters the trigger.
 * - Persistent: stays visible until pointer/focus leaves both surfaces,
 *   Escape is pressed, or the caller invokes `closeNow()` (e.g. on scroll).
 *
 * Passive hover popovers intentionally do NOT set `data-papr-overlay` so
 * single-key list shortcuts (`j`, `k`, `Cmd+K`) continue to work while visible.
 */
export function useHoverPopover<T>({
  openDelayMs,
  closeDelayMs = 150,
  onClose,
}: UseHoverPopoverOptions): HoverPopoverController<T> {
  const [data, setData] = useState<T | null>(null);
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const dismissedKeyRef = useRef<string | number | symbol | null>(null);
  const activeKeyRef = useRef<string | number | symbol | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const DEFAULT_KEY = useRef(Symbol("hover-popover-default")).current;

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = undefined;
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const closeNow = useCallback(() => {
    clearTimers();
    activeKeyRef.current = null;
    setData((prev) => {
      if (prev !== null) onCloseRef.current?.();
      return null;
    });
  }, [clearTimers]);

  const dismissByEscape = useCallback(() => {
    clearTimers();
    dismissedKeyRef.current = activeKeyRef.current ?? DEFAULT_KEY;
    setData((prev) => {
      if (prev !== null) onCloseRef.current?.();
      return null;
    });
  }, [clearTimers, DEFAULT_KEY]);

  const open = useCallback(
    (payloadOrFactory: T | (() => T | null), key?: string | number) => {
      const resolvedKey = key ?? DEFAULT_KEY;
      if (dismissedKeyRef.current === resolvedKey) {
        return;
      }
      if (
        dismissedKeyRef.current !== null &&
        dismissedKeyRef.current !== resolvedKey
      ) {
        dismissedKeyRef.current = null;
      }
      clearTimers();
      activeKeyRef.current = resolvedKey;
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = undefined;
        const next =
          typeof payloadOrFactory === "function"
            ? (payloadOrFactory as () => T | null)()
            : payloadOrFactory;
        if (next === null) return;
        setData(next);
      }, openDelayMs);
    },
    [clearTimers, openDelayMs, DEFAULT_KEY],
  );

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = undefined;
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      activeKeyRef.current = null;
      dismissedKeyRef.current = null;
      setData((prev) => {
        if (prev !== null) onCloseRef.current?.();
        return null;
      });
    }, closeDelayMs);
  }, [closeDelayMs]);

  const enterPopover = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const leavePopover = useCallback(() => {
    scheduleClose();
  }, [scheduleClose]);

  const resetDismissLatch = useCallback(() => {
    dismissedKeyRef.current = null;
  }, []);

  const isOpen = data !== null;
  useEffect(() => {
    if (!isOpen) return;
    return registerOverlayEscape(dismissByEscape);
  }, [isOpen, dismissByEscape]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  return {
    data,
    open,
    scheduleClose,
    enterPopover,
    leavePopover,
    closeNow,
    resetDismissLatch,
  };
}
