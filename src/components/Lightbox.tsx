import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOverlaySurface } from "../hooks/useOverlaySurface";
import { isComposingKey } from "../lib/ime";
import { getReaderListPolishCopy } from "../lib/readerListPolishI18n";
import { useUi } from "../store";
import Icon from "./Icon";
import "./Lightbox.css";

export interface LightboxItem {
  src: string;
  originalSrc?: string;
  alt: string;
}

interface LightboxCopy {
  showFilmstrip: string;
  hideFilmstrip: string;
  filmstripToggleLabel: string;
  filmstripLabel: string;
  selectImage: (index: number, total: number) => string;
  enterFullscreen: string;
  exitFullscreen: string;
  fullscreenLabel: string;
}

function getLightboxCopy(language: string | undefined): LightboxCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return {
      showFilmstrip: "展开缩略图胶片带",
      hideFilmstrip: "收起缩略图胶片带",
      filmstripToggleLabel: "缩略图胶片带",
      filmstripLabel: "图片缩略图胶片带",
      selectImage: (index, total) => `查看第 ${index} 张图片（共 ${total} 张）`,
      enterFullscreen: "进入全屏 (F)",
      exitFullscreen: "退出全屏 (F)",
      fullscreenLabel: "全屏",
    };
  }
  if (lang.startsWith("ja")) {
    return {
      showFilmstrip: "サムネイル一覧を表示",
      hideFilmstrip: "サムネイル一覧を隠す",
      filmstripToggleLabel: "サムネイル一覧",
      filmstripLabel: "サムネイルフィルムストリップ",
      selectImage: (index, total) => `${total}枚中${index}枚目の画像を表示`,
      enterFullscreen: "全画面表示 (F)",
      exitFullscreen: "全画面を終了 (F)",
      fullscreenLabel: "全画面表示",
    };
  }
  return {
    showFilmstrip: "Show thumbnail strip",
    hideFilmstrip: "Hide thumbnail strip",
    filmstripToggleLabel: "Thumbnail strip",
    filmstripLabel: "Image thumbnail strip",
    selectImage: (index, total) => `View image ${index} of ${total}`,
    enterFullscreen: "Enter fullscreen (F)",
    exitFullscreen: "Exit fullscreen (F)",
    fullscreenLabel: "Fullscreen",
  };
}

function FullscreenIcon({ active }: { active: boolean }) {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {active ? (
        <>
          <path d="M8 3v3a2 2 0 0 1-2 2H3" />
          <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
          <path d="M3 16h3a2 2 0 0 1 2 2v3" />
          <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
        </>
      ) : (
        <>
          <path d="M8 3H5a2 2 0 0 0-2 2v3" />
          <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
          <path d="M3 16v3a2 2 0 0 0 2 2h3" />
          <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
        </>
      )}
    </svg>
  );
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
  const { t, i18n } = useTranslation();
  const characterShortcutsMode = useUi((s) => s.prefs.characterShortcutsMode);
  const copy = getLightboxCopy(i18n.language);
  const polishCopy = getReaderListPolishCopy(i18n.language);
  const [i, setI] = useState(index);
  const [zoomPct, setZoomPct] = useState(100);
  const [isPanned, setIsPanned] = useState(false);
  const [filmstripOpen, setFilmstripOpen] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const many = items.length > 1;
  const showFilmstrip = many && filmstripOpen;
  const currentItem = items[i] ?? { src: "", alt: "" };
  const loadedOriginalsRef = useRef<Set<string>>(new Set());
  const [resolvedOriginal, setResolvedOriginal] = useState<{
    index: number;
    src: string;
  } | null>(null);
  const [loadingOriginal, setLoadingOriginal] = useState(false);

  useEffect(() => {
    const targetOriginal = currentItem.originalSrc?.trim() || "";
    if (!targetOriginal || targetOriginal === currentItem.src) {
      setResolvedOriginal(null);
      setLoadingOriginal(false);
      return;
    }
    if (loadedOriginalsRef.current.has(targetOriginal)) {
      setResolvedOriginal({ index: i, src: targetOriginal });
      setLoadingOriginal(false);
      return;
    }
    let cancelled = false;
    setResolvedOriginal(null);
    setLoadingOriginal(true);
    const preloader = new window.Image();
    preloader.decoding = "async";
    preloader.referrerPolicy = "no-referrer";
    preloader.onload = () => {
      if (cancelled) return;
      loadedOriginalsRef.current.add(targetOriginal);
      setResolvedOriginal({ index: i, src: targetOriginal });
      setLoadingOriginal(false);
    };
    preloader.onerror = () => {
      if (cancelled) return;
      setLoadingOriginal(false);
    };
    preloader.src = targetOriginal;
    return () => {
      cancelled = true;
      preloader.onload = null;
      preloader.onerror = null;
    };
  }, [i, currentItem.src, currentItem.originalSrc]);

  const activeImgSrc =
    resolvedOriginal && resolvedOriginal.index === i
      ? resolvedOriginal.src
      : currentItem.src;
  const usingOriginalSrc =
    Boolean(currentItem.originalSrc) &&
    activeImgSrc === currentItem.originalSrc;

  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const filmstripRef = useRef<HTMLElement>(null);
  const thumbRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const zoomOutBtnRef = useRef<HTMLButtonElement>(null);
  const zoomResetBtnRef = useRef<HTMLButtonElement>(null);
  const zoomInBtnRef = useRef<HTMLButtonElement>(null);
  const isFullscreenRef = useRef(false);
  isFullscreenRef.current = isFullscreen;
  const canFullscreenRef = useRef(false);
  canFullscreenRef.current = canFullscreen;

  const exitFullscreenSafe = useCallback(() => {
    if (typeof document.exitFullscreen !== "function") return;
    try {
      Promise.resolve(document.exitFullscreen()).catch(() => {});
    } catch {
      /* ignore fullscreen exit errors in restricted WebViews */
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const active =
      document.fullscreenElement === root || isFullscreenRef.current;
    if (active) {
      exitFullscreenSafe();
      return;
    }
    if (typeof root.requestFullscreen !== "function") return;
    try {
      Promise.resolve(root.requestFullscreen()).catch(() => {});
    } catch {
      /* ignore fullscreen request errors in restricted WebViews */
    }
  }, [exitFullscreenSafe]);

  // Layered Escape: exit fullscreen first; second Escape closes the lightbox.
  const handleOverlayEscape = useCallback(() => {
    const root = rootRef.current;
    const active =
      (root !== null && document.fullscreenElement === root) ||
      isFullscreenRef.current;
    if (active) {
      exitFullscreenSafe();
      return;
    }
    onClose();
  }, [exitFullscreenSafe, onClose]);

  // Modal focus trap + LIFO Escape dismissal + focus restoration.
  useOverlaySurface({
    ref: rootRef,
    open: true,
    onClose: handleOverlayEscape,
  });

  // Detect Fullscreen API support, sync fullscreenchange, and exit on unmount.
  useEffect(() => {
    const root = rootRef.current;
    const supported =
      root !== null &&
      typeof root.requestFullscreen === "function" &&
      document.fullscreenEnabled !== false;
    setCanFullscreen(supported);
    setIsFullscreen(root !== null && document.fullscreenElement === root);

    const onFullscreenChange = () => {
      const active =
        rootRef.current !== null &&
        document.fullscreenElement === rootRef.current;
      isFullscreenRef.current = active;
      setIsFullscreen(active);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      if (root !== null && document.fullscreenElement === root) {
        exitFullscreenSafe();
      }
    };
  }, [exitFullscreenSafe]);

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

  const selectImage = useCallback(
    (nextIndex: number) => {
      if (items.length === 0) return;
      const clamped = clamp(nextIndex, 0, items.length - 1);
      resetView();
      setI(clamped);
    },
    [items.length, resetView],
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
    const matchesCharacterShortcut = (e: KeyboardEvent) => {
      if (characterShortcutsMode === "off") return false;
      if (e.ctrlKey || e.metaKey) return false;
      if (characterShortcutsMode === "alt") return e.altKey;
      return !e.altKey;
    };

    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if ((e.key === "f" || e.key === "F") && matchesCharacterShortcut(e)) {
        if (canFullscreenRef.current) {
          e.preventDefault();
          toggleFullscreen();
        }
        return;
      }
      if ((e.key === "+" || e.key === "=") && matchesCharacterShortcut(e)) {
        e.preventDefault();
        zoomBy(ZOOM_STEP);
        return;
      }
      if ((e.key === "-" || e.key === "_") && matchesCharacterShortcut(e)) {
        e.preventDefault();
        zoomBy(1 / ZOOM_STEP);
        return;
      }
      if (e.key === "0" && matchesCharacterShortcut(e)) {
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
  }, [
    characterShortcutsMode,
    prev,
    next,
    zoomBy,
    panBy,
    resetView,
    toggleFullscreen,
  ]);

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
      const filmstrip = filmstripRef.current;
      if (
        filmstrip &&
        e.target instanceof Node &&
        filmstrip.contains(e.target)
      ) {
        e.preventDefault();
        const rawDelta =
          Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const delta = e.deltaMode === 1 ? rawDelta * 16 : rawDelta;
        filmstrip.scrollLeft += delta;
        return;
      }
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

  // Keep the active thumbnail centered in the filmstrip when index or visibility changes.
  useEffect(() => {
    if (!showFilmstrip) return;
    const activeThumb = thumbRefs.current[i];
    if (!activeThumb || typeof activeThumb.scrollIntoView !== "function") {
      return;
    }
    const reduceMotion =
      document.documentElement.getAttribute("data-reduce-motion") === "true";
    activeThumb.scrollIntoView({
      inline: "center",
      block: "nearest",
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [i, showFilmstrip]);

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
      className={`lightbox${showFilmstrip ? " lightbox--with-filmstrip" : ""}`}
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

        {canFullscreen && (
          <button
            type="button"
            className={`lightbox-btn lightbox-fullscreen${isFullscreen ? " is-active" : ""}`}
            aria-label={copy.fullscreenLabel}
            title={isFullscreen ? copy.exitFullscreen : copy.enterFullscreen}
            aria-pressed={isFullscreen}
            onClick={(e) => {
              stop(e);
              toggleFullscreen();
            }}
          >
            <FullscreenIcon active={isFullscreen} />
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

      {loadingOriginal && (
        <div
          className="lightbox-original-status"
          data-testid="lightbox-original-loading"
          role="status"
          aria-live="polite"
        >
          <Icon name="refresh" size={13} className="spinning" />
          <span>{polishCopy.lightbox.loadingOriginal}</span>
        </div>
      )}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: image supports pointer drag pan alongside toolbar/keyboard controls */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard zoom/pan/navigation handled via Lightbox toolbar and keydown */}
      <img
        ref={imgRef}
        className={`lightbox-img${loadingOriginal ? " is-upgrading" : ""}`}
        src={activeImgSrc}
        alt={currentItem.alt}
        data-original-loaded={usingOriginalSrc ? "true" : "false"}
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
            <span
              className="lightbox-counter"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {i + 1} / {items.length}
            </span>
            <button
              type="button"
              className={`lightbox-ctrl-btn lightbox-filmstrip-toggle${filmstripOpen ? " is-active" : ""}`}
              aria-label={copy.filmstripToggleLabel}
              title={filmstripOpen ? copy.hideFilmstrip : copy.showFilmstrip}
              aria-pressed={filmstripOpen}
              onClick={() => setFilmstripOpen((v) => !v)}
            >
              <Icon name="grid" size={14} />
            </button>
          </>
        )}
      </div>

      {showFilmstrip && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: stops backdrop click propagation on the filmstrip container
        // biome-ignore lint/a11y/noStaticElementInteractions: filmstrip container only stops backdrop click
        <nav
          ref={filmstripRef}
          className="lightbox-filmstrip"
          aria-label={copy.filmstripLabel}
          onClick={stop}
        >
          {items.map((item, idx) => {
            const label = copy.selectImage(idx + 1, items.length);
            return (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: ordered article images may share identical src URLs
                key={`${idx}-${item.src}`}
                ref={(el) => {
                  thumbRefs.current[idx] = el;
                }}
                type="button"
                className="lightbox-thumb"
                aria-current={idx === i ? "true" : undefined}
                aria-label={label}
                title={item.alt || label}
                onClick={(e) => {
                  stop(e);
                  selectImage(idx);
                }}
              >
                <img
                  src={item.src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              </button>
            );
          })}
        </nav>
      )}

      <div className="lightbox-hint">{t("reader.lightboxHint")}</div>
    </div>
  );
}
