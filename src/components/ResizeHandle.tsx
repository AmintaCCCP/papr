import { useCallback, useEffect, useRef } from "react";

interface Props {
  /** Target CSS custom property updated directly during drag (e.g. `--col-sidebar`). */
  cssVar: string;
  /** Reads the current pixel width of the pane on drag start or keyboard nudge. */
  getWidth: () => number;
  /** `right`: dragging right grows the pane (sidebar / list, handle on the
   *  pane's right edge). `left`: dragging left grows the pane (the AI drawer,
   *  handle on its left edge). */
  side: "left" | "right";
  /** Lower clamp for the resulting width (px). */
  min: number;
  /** Upper clamp for the resulting width (px). */
  max: number;
  /** Called once on drag commit (`pointerup`) or on keyboard resize with the clamped width. */
  onCommit: (width: number) => void;
  /** Accessible label for the separator. */
  label: string;
}

/**
 * A thin draggable separator between two panes. Implemented with native
 * pointer events (no third-party resize library) to stay lightweight and match
 * the project's hand-rolled interaction code.
 *
 * The drag is tracked from the pointer's start X and the pane's start width, so
 * a slow first frame can't desync the handle from the cursor. During `pointermove`
 * we write directly to the target `--col-*` CSS variable inside a single
 * `requestAnimationFrame` callback so React and `localStorage` stay completely
 * idle until `pointerup` commits the final width once. Move/up are bound on
 * `window` so the drag survives the cursor outrunning the 7px hit area, and
 * the body `col-resize` cursor + a no-select guard make the gesture feel native.
 *
 * We deliberately do NOT use `setPointerCapture`: the handle's slot moves every
 * frame (its `left` tracks the live `--col-*` variable), and WebKit (the macOS
 * Tauri webview) releases the capture whenever the captured element changes
 * position — which dropped the drag and flickered the line mid-gesture. The
 * handle draws no line on hover/drag now (the `col-resize` cursor is the
 * affordance); only keyboard focus shows one, where capture loss can't apply.
 */
export default function ResizeHandle({
  cssVar,
  getWidth,
  side,
  min,
  max,
  onCommit,
  label,
}: Props) {
  // Latest props in a ref so the move/up listeners (bound once per drag) always
  // read fresh values without re-binding mid-drag.
  const latest = useRef({ cssVar, getWidth, side, min, max, onCommit });
  latest.current = { cssVar, getWidth, side, min, max, onCommit };

  const rafRef = useRef<number | null>(null);
  const pendingWidthRef = useRef<number | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // Ignore secondary buttons so a right-click context menu can't start a drag.
    if (e.button !== 0) return;
    e.preventDefault();
    cleanupDragRef.current?.();

    const startX = e.clientX;
    const startW = latest.current.getWidth();
    pendingWidthRef.current = null;

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const flushCssVar = () => {
      rafRef.current = null;
      const next = pendingWidthRef.current;
      if (next != null) {
        document.documentElement.style.setProperty(
          latest.current.cssVar,
          `${next}px`,
        );
      }
    };

    const move = (ev: PointerEvent) => {
      const { side, min, max } = latest.current;
      const dx = ev.clientX - startX;
      // `right` panes grow as the cursor moves right; `left` panes (drawer on
      // the right) grow as it moves left.
      const raw = side === "right" ? startW + dx : startW - dx;
      pendingWidthRef.current = Math.min(max, Math.max(min, raw));
      if (rafRef.current == null) {
        rafRef.current = window.requestAnimationFrame(flushCssVar);
      }
    };

    const teardown = () => {
      if (rafRef.current != null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      cleanupDragRef.current = null;
    };

    const up = () => {
      const finalWidth = pendingWidthRef.current;
      pendingWidthRef.current = null;
      teardown();
      if (finalWidth != null) {
        document.documentElement.style.setProperty(
          latest.current.cssVar,
          `${finalWidth}px`,
        );
        latest.current.onCommit(finalWidth);
      }
    };

    cleanupDragRef.current = teardown;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, []);

  // Keyboard a11y: arrow keys nudge the boundary in 16px steps (48px with
  // Shift) and commit immediately.
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const { cssVar, getWidth, side, min, max, onCommit } = latest.current;
    const step = e.shiftKey ? 48 : 16;
    let delta = 0;
    if (e.key === "ArrowLeft") delta = side === "right" ? -step : step;
    else if (e.key === "ArrowRight") delta = side === "right" ? step : -step;
    else return;
    e.preventDefault();
    const next = Math.min(max, Math.max(min, getWidth() + delta));
    document.documentElement.style.setProperty(cssVar, `${next}px`);
    onCommit(next);
  }, []);

  // Belt-and-braces: if this handle unmounts mid-drag (e.g. focus mode hides
  // the panes), cancel any pending frame, detach window listeners, and clear
  // the global cursor/select overrides.
  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
      pendingWidthRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, []);

  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className="resize-handle"
      // biome-ignore lint/a11y/useAriaPropsForRole: pre-existing accessibility pattern preserved during Biome adoption
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}
