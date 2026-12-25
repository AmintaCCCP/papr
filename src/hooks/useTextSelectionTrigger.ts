import { type RefObject, useEffect, useRef } from "react";

export interface UseTextSelectionTriggerOptions {
  /** Container element where text selections are observed. */
  containerRef: RefObject<HTMLElement | null>;
  /** Called after mouseup or keyboard selection keyup to inspect the selection. */
  onSelect: () => void;
  /** Called when the document selection collapses or becomes empty. */
  onClear: () => void;
  /** Optional dependency key to re-attach listeners when the container remounts. */
  mountKey?: string | number;
  /** Whether listeners are active (default true). */
  enabled?: boolean;
}

/**
 * Shared text-selection trigger for both pointer (`mouseup`) and keyboard
 * (`keyup` with Shift or caret-browsing selection) workflows.
 *
 * Used by `PodcastSelectionBar` and `HighlightLayer` so keyboard users can
 * summon floating selection toolbars without a pointing device (WCAG 2.1.1).
 */
export function useTextSelectionTrigger({
  containerRef,
  onSelect,
  onClear,
  mountKey,
  enabled = true,
}: UseTextSelectionTriggerOptions): void {
  const onSelectRef = useRef(onSelect);
  const onClearRef = useRef(onClear);
  onSelectRef.current = onSelect;
  onClearRef.current = onClear;

  useEffect(() => {
    void mountKey;
    if (!enabled) return;
    const container = containerRef.current;
    if (!container) return;

    let timer: number | null = null;
    let active = false;
    let selectAllPending = false;

    const hasSelection = () => {
      const sel = window.getSelection();
      return Boolean(sel && !sel.isCollapsed && sel.toString().trim());
    };

    const scheduleSelect = () => {
      if (timer !== null) window.clearTimeout(timer);
      // Defer a tick so the browser finalizes the selection range.
      timer = window.setTimeout(() => {
        timer = null;
        active = hasSelection();
        onSelectRef.current();
      }, 0);
    };

    const onMouseUp = (e: MouseEvent) => {
      // Ignore non-primary clicks and macOS Ctrl+Click context-menu gestures.
      if (e.button !== 0 || e.ctrlKey) return;
      scheduleSelect();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        selectAllPending = true;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const isSelectAll =
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") ||
        (selectAllPending && e.key.toLowerCase() === "a");
      if (isSelectAll) selectAllPending = false;
      if (
        e.shiftKey ||
        e.key === "Shift" ||
        e.key === "ContextMenu" ||
        isSelectAll
      ) {
        active = hasSelection();
        onSelectRef.current();
      }
    };

    const onSelectionChange = () => {
      if (!active) return;
      if (!hasSelection()) {
        active = false;
        onClearRef.current();
      }
    };

    container.addEventListener("mouseup", onMouseUp);
    container.addEventListener("keydown", onKeyDown);
    container.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("keydown", onKeyDown);
      container.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [containerRef, enabled, mountKey]);
}
