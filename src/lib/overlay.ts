// Shared DOM contract and LIFO Escape stack for interactive overlays.
//
// Every modal, popover, context menu, and lightbox renders with
// `data-papr-overlay="<scope>"`. Global shortcut guards in `App.tsx` query
// these helpers instead of maintaining duplicate CSS selector lists, and
// overlays register their Escape dismissal here so the topmost overlay handles
// Escape in the capture phase before `App.tsx` can exit Focus Mode or close
// the AI Summary card.

import { useEffect, useState } from "react";
import { isComposingKey } from "./ime";

export const OVERLAY_ATTR = "data-papr-overlay";
export const OVERLAY_ID_ATTR = "data-papr-overlay-id";

export type OverlayScope = "modal" | "popover" | "menu" | "lightbox";

const OVERLAY_SELECTOR = `[${OVERLAY_ATTR}]`;

/** True when any interactive overlay surface is currently mounted in `root`. */
export function hasActiveOverlay(root: ParentNode = document): boolean {
  return root.querySelector(OVERLAY_SELECTOR) !== null;
}

/** True when the specific named overlay (e.g. "command-palette", "settings") is open. */
export function isOverlayOpen(
  id: string,
  root: ParentNode = document,
): boolean {
  return root.querySelector(`[${OVERLAY_ID_ATTR}="${id}"]`) !== null;
}

const escapeStack: Array<() => void> = [];
let listening = false;

function onWindowKeyDown(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e)) return;
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top();
}

function syncListener() {
  if (typeof window === "undefined") return;
  if (escapeStack.length > 0 && !listening) {
    window.addEventListener("keydown", onWindowKeyDown, true);
    listening = true;
  } else if (escapeStack.length === 0 && listening) {
    window.removeEventListener("keydown", onWindowKeyDown, true);
    listening = false;
  }
}

/**
 * Register an overlay's Escape dismissal handler on a LIFO stack.
 *
 * The topmost active overlay receives Escape first in the capture phase,
 * skips IME composition keys, and calls `e.preventDefault()` so global
 * bubble-phase handlers (e.g. Focus Mode / AI Summary in `App.tsx`) do not
 * also react to the same keypress.
 */
export function registerOverlayEscape(onEscape: () => void): () => void {
  escapeStack.push(onEscape);
  syncListener();
  return () => {
    const idx = escapeStack.lastIndexOf(onEscape);
    if (idx !== -1) {
      escapeStack.splice(idx, 1);
    }
    syncListener();
  };
}

/**
 * Subscribe to whether any `[data-papr-overlay]` element is mounted under
 * `document.body`. Unrelated DOM mutations and nested overlay changes that do
 * not flip the boolean state are deduplicated so callers do not re-render.
 */
export function useAnyOverlayOpen(): boolean {
  const [open, setOpen] = useState<boolean>(() =>
    typeof document !== "undefined" ? hasActiveOverlay() : false,
  );

  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;

    let current = hasActiveOverlay();
    setOpen((prev) => (prev === current ? prev : current));

    if (typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(() => {
      const next = hasActiveOverlay();
      if (next === current) return;
      current = next;
      setOpen(next);
    });
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [OVERLAY_ATTR],
    });

    return () => {
      mo.disconnect();
    };
  }, []);

  return open;
}
