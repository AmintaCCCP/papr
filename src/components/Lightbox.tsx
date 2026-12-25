import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOverlaySurface } from "../hooks/useOverlaySurface";
import { isComposingKey } from "../lib/ime";
import Icon from "./Icon";

export interface LightboxItem {
  src: string;
  alt: string;
}

interface Props {
  /** The working (already-loaded, possibly proxied) src and alt text of every
   *  image in the article, in reading order. */
  items: LightboxItem[];
  /** Index of the image the user clicked. */
  index: number;
  onClose: () => void;
  /** Optional Copy image handler. */
  onCopyImage?: (index: number) => void;
  /** Whether an image copy is currently in flight. */
  copyingImage?: boolean;
  /** Optional Save to local handler. */
  onSaveImage?: (index: number) => void;
  /** Whether a local image save is currently in flight. */
  savingImage?: boolean;
  /** Optional one-click Save to Eagle handler when Eagle integration is enabled. */
  onSaveToEagle?: (index: number) => void;
  /** Whether an Eagle save is currently in flight. */
  savingEagle?: boolean;
}

// Zoom bounds. Min < 1 lets the user zoom out below the fit-to-viewport size;
// max caps how far in before the pixels blur into mush.
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const ZOOM_STEP = 1.25;
const PAN_STEP_PX = 80;

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n));

/** Full-screen image viewer (issue #87). Opens from a click or keyboard
 *  activation on an article-body image and cycles through every image in the
 *  article via the on-screen arrows or the ← / → keys. Supports wheel/pinch
 *  zoom, drag-to-pan, and single-pointer + keyboard zoom/pan/reset controls
 *  (WCAG 2.5.7). Videos are intentionally excluded — sanitize forces `controls`
 *  on every `<video>`, so they already have native fullscreen. */
export default function Lightbox({
  items,
  index,
  onClose,
  onCopyImage,
  copyingImage,
  onSaveImage,
  savingImage,
  onSaveToEagle,
  savingEagle,
}: Props) {
  const { t } = useTranslation();
  const [i, setI] = useState(index);
  const [zoomPct, setZoomPct] = useState(100);
  const [isPanned, setIsPanned] = useState(false);
  const many = items.length > 1;
  const currentItem = items[i] ?? { src: "", alt: "" };

  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const zoomOutBtnRef = useRef<HTMLButtonElement>(null);
  const zoomResetBtnRef = useRef<HTMLButtonElement>(null);
  const zoomInBtnRef = useRef<HTMLButtonElement>(null);

  // Modal focus trap + LIFO Escape dismissal + focus restoration.
  useOverlaySurface({
    ref: rootRef,
    open: true,
    onClose,
  });

  // The current zoom/pan transform. Kept in a ref and applied straight to the
  // <img> style — wheel events fire far faster than React can re-render, so
  // state would lag the pointer. Only a change of shown image (below) resets it.
  const view = useRef({ scale: 1, tx: 0, ty: 0 });
  const drag = useRef<{
    startX: number;
    startY: number;
    tx0: number;
    ty0: number;
  } | null>(null);
  // Set on a drag's pointerup so the click that immediately follows (retargeted
  // to the image by pointer capture) can't bubble up and close the lightbox.
  const justDragged = useRef(false);

  const syncControlsState = useCallback(
    (next: { scale: number; tx: number; ty: number }) => {
      const pct = Math.round(next.scale * 100);
      setZoomPct((prev) => (prev === pct ? prev : pct));
      const panned = Math.abs(next.tx) > 0.5 || Math.abs(next.ty) > 0.5;
      setIsPanned((prev) => (prev === panned ? prev : panned));
    },
    [],
  );

  // Return to the fit view. Called when the shown image changes, so the next
  // image never renders (even for a frame) at the previous one's zoom level.
  const resetView = useCallback(() => {
    view.current = { scale: 1, tx: 0, ty: 0 };
    drag.current = null;
    const el = imgRef.current;
    if (el) {
      el.style.transform = "";
      el.style.cursor = "";
    }
    syncControlsState(view.current);
  }, [syncControlsState]);

  const applyView = useCallback(
    (next: { scale: number; tx: number; ty: number }) => {
      view.current = next;
      const el = imgRef.current;
      if (el) {
        el.style.transform = `translate3d(${next.tx}px, ${next.ty}px, 0) scale(${next.scale})`;
        el.style.cursor = "grab";
      }
      syncControlsState(next);
    },
    [syncControlsState],
  );

  // Zoom to `s1` while keeping the point under (x, y) stationary. With
  // `transform-origin: 0 0`, an element point at screen offset
  // (x - rect.left, y - rect.top) from the image's box must keep that offset
  // under the cursor, so the translation is moved by (1 - ratio) × it.
  const zoomAt = useCallback(
    (s1: number, x: number, y: number) => {
      const img = imgRef.current;
      if (!img) return;
      const v = view.current;
      const target = clamp(s1, MIN_SCALE, MAX_SCALE);
      const ratio = target / v.scale;
      if (ratio === 1) return;
      const rect = img.getBoundingClientRect();
      applyView({
        scale: target,
        tx: v.tx + (1 - ratio) * (x - rect.left),
        ty: v.ty + (1 - ratio) * (y - rect.top),
      });
    },
    [applyView],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      const img = imgRef.current;
      if (!img) return;
      const rect = img.getBoundingClientRect();
      const cx =
        rect.width > 0 ? rect.left + rect.width / 2 : window.innerWidth / 2;
      const cy =
        rect.height > 0 ? rect.top + rect.height / 2 : window.innerHeight / 2;
      zoomAt(view.current.scale * factor, cx, cy);
    },
    [zoomAt],
  );

  const panBy = useCallback(
    (dx: number, dy: number) => {
      const v = view.current;
      applyView({
        scale: v.scale,
        tx: v.tx + dx,
        ty: v.ty + dy,
      });
    },
    [applyView],
  );

  const prev = useCallback(() => {
    if (items.length <= 1) return;
    resetView();
    setI((v) => (v - 1 + items.length) % items.length);
  }, [items.length, resetView]);

  const next = useCallback(() => {
    if (items.length <= 1) return;
    resetView();
    setI((v) => (v + 1) % items.length);
  }, [items.length, resetView]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomBy(ZOOM_STEP);
        return;
      }
      if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomBy(1 / ZOOM_STEP);
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        resetView();
        return;
      }
      const zoomed = view.current.scale > 1.001;
      if (zoomed || e.shiftKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          panBy(PAN_STEP_PX, 0);
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          panBy(-PAN_STEP_PX, 0);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          panBy(0, PAN_STEP_PX);
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          panBy(0, -PAN_STEP_PX);
          return;
        }
      }
      if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [prev, next, zoomBy, panBy, resetView]);

  // The wheel handler needs `passive: false` so it can stop the reader behind
  // the lightbox scrolling (and ctrl+wheel page-zoom); React attaches wheel
  // listeners passively, so this one is bound natively. It only reads refs, so
  // `zoomAtRef` just keeps the latest instance.
  const zoomAtRef = useRef(zoomAt);
  useEffect(() => {
    zoomAtRef.current = zoomAt;
  });
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Line-mode wheel events carry tiny deltas (e.g. 3); scale them up.
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const v = view.current;
      zoomAtRef.current(v.scale * Math.exp(-dy * 0.0015), e.clientX, e.clientY);
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, []);

  // Reset zoom/pan whenever the shown image changes (arrows, keys).
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset view when active image index changes
  useEffect(() => {
    resetView();
  }, [i, resetView]);

  // Dragging pans the image — freely, to any position, at any zoom level.
  const onPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const v = view.current;
    drag.current = {
      startX: e.clientX,
      startY: e.clientY,
      tx0: v.tx,
      ty0: v.ty,
    };
    e.currentTarget.style.cursor = "grabbing";
    e.stopPropagation();
  };
  const onPointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = drag.current;
    if (!d) return;
    const v = view.current;
    applyView({
      ...v,
      tx: d.tx0 + (e.clientX - d.startX),
      ty: d.ty0 + (e.clientY - d.startY),
    });
    e.currentTarget.style.cursor = "grabbing";
    e.stopPropagation();
  };
  const onPointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d) {
      // Only swallow the click that trails a *real* drag; a plain click's own
      // click event is already stopped by the image handler.
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 4) {
        justDragged.current = true;
      }
      applyView(view.current);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* capture may already be gone */
      }
      e.stopPropagation();
    }
  };

  const stop = (e: React.MouseEvent) => e.stopPropagation();

  // Clicking the image never closes the lightbox; clear the drag flag so the
  // click that follows a drag doesn't bubble up to the backdrop.
  const onImgClick = (e: React.MouseEvent) => {
    justDragged.current = false;
    stop(e);
  };

  const atFit = zoomPct === 100 && !isPanned;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled by useOverlaySurface
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t("reader.lightboxLabel")}
      tabIndex={-1}
      data-papr-overlay="lightbox"
      ref={rootRef}
      onClick={() => {
        // A click trailing a drag (pointer capture retargets it) would land on
        // the backdrop only when capture wasn't honoured — swallow it rather
        // than closing the viewer the moment a pan ends.
        if (justDragged.current) {
          justDragged.current = false;
          return;
        }
        onClose();
      }}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: stops backdrop click propagation on the toolbar container */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: toolbar container only stops backdrop click */}
      <div className="lightbox-toolbar" onClick={stop}>
        {onCopyImage && (
          <button
            type="button"
            className="lightbox-btn lightbox-action"
            aria-label={t("reader.copyImage")}
            title={
              copyingImage ? t("reader.copyingImage") : t("reader.copyImage")
            }
            aria-busy={copyingImage}
            disabled={copyingImage}
            onClick={(e) => {
              stop(e);
              onCopyImage(i);
            }}
          >
            <Icon
              name={copyingImage ? "refresh" : "copy"}
              size={18}
              className={copyingImage ? "spinning" : undefined}
            />
          </button>
        )}

        {onSaveImage && (
          <button
            type="button"
            className="lightbox-btn lightbox-action"
            aria-label={t("reader.saveImageToLocal")}
            title={
              savingImage
                ? t("reader.savingImage")
                : t("reader.saveImageToLocal")
            }
            aria-busy={savingImage}
            disabled={savingImage}
            onClick={(e) => {
              stop(e);
              onSaveImage(i);
            }}
          >
            <Icon
              name={savingImage ? "refresh" : "download"}
              size={18}
              className={savingImage ? "spinning" : undefined}
            />
          </button>
        )}

        {onSaveToEagle && (
          <button
            type="button"
            className="lightbox-btn lightbox-eagle"
            aria-label={t("reader.saveToEagle")}
            title={t("reader.saveToEagle")}
            aria-busy={savingEagle}
            disabled={savingEagle}
            onClick={(e) => {
              stop(e);
              onSaveToEagle(i);
            }}
          >
            <Icon
              name={savingEagle ? "refresh" : "eagle"}
              size={18}
              className={savingEagle ? "spinning" : undefined}
            />
          </button>
        )}

        <button
          type="button"
          className="lightbox-btn lightbox-close"
          aria-label={t("reader.lightboxClose")}
          title={t("reader.lightboxClose")}
          onClick={onClose}
        >
          <Icon name="x" size={20} />
        </button>
      </div>

      {many && (
        <button
          type="button"
          className="lightbox-btn lightbox-prev"
          aria-label={t("reader.lightboxPrev")}
          title={t("reader.lightboxPrev")}
          onClick={(e) => {
            stop(e);
            prev();
          }}
        >
          <Icon name="chevron-right" size={26} />
        </button>
      )}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: image supports pointer drag pan alongside toolbar/keyboard controls */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard zoom/pan/navigation handled via Lightbox toolbar and keydown */}
      <img
        ref={imgRef}
        className="lightbox-img"
        src={currentItem.src}
        alt={currentItem.alt}
        onClick={onImgClick}
        onDoubleClick={(e) => {
          // Already zoomed in → back to fit; otherwise jump to 2×.
          const v = view.current;
          zoomAt(v.scale > 1.001 ? 1 : 2, e.clientX, e.clientY);
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        draggable={false}
      />

      {many && (
        <button
          type="button"
          className="lightbox-btn lightbox-next"
          aria-label={t("reader.lightboxNext")}
          title={t("reader.lightboxNext")}
          onClick={(e) => {
            stop(e);
            next();
          }}
        >
          <Icon name="chevron-right" size={26} />
        </button>
      )}

      {/* biome-ignore lint/a11y/useKeyWithClickEvents: stops backdrop click propagation on the controls container */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: controls container only stops backdrop click */}
      <div className="lightbox-controls" onClick={stop}>
        <button
          ref={zoomOutBtnRef}
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxZoomOut")}
          title={t("reader.lightboxZoomOut")}
          disabled={zoomPct <= Math.round(MIN_SCALE * 100)}
          onClick={() => {
            const nextPct = Math.round(
              clamp(view.current.scale / ZOOM_STEP, MIN_SCALE, MAX_SCALE) * 100,
            );
            zoomBy(1 / ZOOM_STEP);
            if (nextPct <= Math.round(MIN_SCALE * 100)) {
              (zoomInBtnRef.current ?? rootRef.current)?.focus({
                preventScroll: true,
              });
            }
          }}
        >
          <Icon name="minus" size={14} />
        </button>
        <button
          ref={zoomResetBtnRef}
          type="button"
          className="lightbox-ctrl-btn lightbox-ctrl-pct"
          aria-label={t("reader.lightboxZoomReset")}
          title={t("reader.lightboxZoomReset")}
          disabled={atFit}
          onClick={() => {
            resetView();
            (zoomInBtnRef.current ?? rootRef.current)?.focus({
              preventScroll: true,
            });
          }}
        >
          {zoomPct}%
        </button>
        <button
          ref={zoomInBtnRef}
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxZoomIn")}
          title={t("reader.lightboxZoomIn")}
          disabled={zoomPct >= Math.round(MAX_SCALE * 100)}
          onClick={() => {
            const nextPct = Math.round(
              clamp(view.current.scale * ZOOM_STEP, MIN_SCALE, MAX_SCALE) * 100,
            );
            zoomBy(ZOOM_STEP);
            if (nextPct >= Math.round(MAX_SCALE * 100)) {
              (zoomOutBtnRef.current ?? rootRef.current)?.focus({
                preventScroll: true,
              });
            }
          }}
        >
          <Icon name="plus" size={14} />
        </button>
        <span className="lightbox-ctrl-sep" aria-hidden="true" />
        <button
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxPanUp")}
          title={t("reader.lightboxPanUp")}
          onClick={() => panBy(0, PAN_STEP_PX)}
        >
          <Icon name="arrow-up" size={14} />
        </button>
        <button
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxPanLeft")}
          title={t("reader.lightboxPanLeft")}
          onClick={() => panBy(PAN_STEP_PX, 0)}
        >
          <Icon name="arrow-left" size={14} />
        </button>
        <button
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxPanDown")}
          title={t("reader.lightboxPanDown")}
          onClick={() => panBy(0, -PAN_STEP_PX)}
        >
          <Icon name="arrow-down" size={14} />
        </button>
        <button
          type="button"
          className="lightbox-ctrl-btn"
          aria-label={t("reader.lightboxPanRight")}
          title={t("reader.lightboxPanRight")}
          onClick={() => panBy(-PAN_STEP_PX, 0)}
        >
          <Icon name="arrow-right" size={14} />
        </button>
        {many && (
          <>
            <span className="lightbox-ctrl-sep" aria-hidden="true" />
            <span className="lightbox-counter">
              {i + 1} / {items.length}
            </span>
          </>
        )}
      </div>

      <div className="lightbox-hint">{t("reader.lightboxHint")}</div>
    </div>
  );
}
