import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { registerOverlayEscape } from "../lib/overlay";
import type { ExtractedFootnote } from "../lib/readerFootnote";
import { getReaderFootnoteCopy } from "../lib/readerFootnoteI18n";
import { isSafeExternalUrl } from "../lib/safeUrl";
import Icon from "./Icon";
import "./ReaderFootnotePopover.css";

export interface ActiveFootnoteState {
  data: ExtractedFootnote;
  anchorEl: HTMLAnchorElement;
  anchorRect: DOMRect;
}

interface PopoverProps {
  footnote: ActiveFootnoteState;
  language: string;
  onClose: () => void;
  onJumpToEnd: () => void;
}

interface PopoverCoords {
  top: number;
  left: number;
  placement: "below" | "above";
}

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;
const DEFAULT_WIDTH = 380;
const DEFAULT_HEIGHT = 160;

function computePopoverCoords(
  anchorRect: DOMRect,
  popoverWidth: number,
  popoverHeight: number,
): PopoverCoords {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const width = Math.min(
    popoverWidth || DEFAULT_WIDTH,
    vw - VIEWPORT_MARGIN * 2,
  );
  const height = popoverHeight || DEFAULT_HEIGHT;

  const spaceBelow = vh - anchorRect.bottom - VIEWPORT_MARGIN;
  const spaceAbove = anchorRect.top - VIEWPORT_MARGIN;
  const placement: "below" | "above" =
    spaceBelow < height + ANCHOR_GAP && spaceAbove > spaceBelow
      ? "above"
      : "below";

  let top =
    placement === "below"
      ? anchorRect.bottom + ANCHOR_GAP
      : anchorRect.top - height - ANCHOR_GAP;
  top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - height - VIEWPORT_MARGIN));

  let left = anchorRect.left + anchorRect.width / 2 - width / 2;
  left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(left, vw - width - VIEWPORT_MARGIN),
  );

  return { top, left, placement };
}

export function ReaderFootnotePopover({
  footnote,
  language,
  onClose,
  onJumpToEnd,
}: PopoverProps) {
  const copy = getReaderFootnoteCopy(language);
  const popoverRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [coords, setCoords] = useState<PopoverCoords>(() =>
    computePopoverCoords(footnote.anchorRect, DEFAULT_WIDTH, DEFAULT_HEIGHT),
  );

  // Measure and clamp position inside the viewport.
  useLayoutEffect(() => {
    const updatePosition = () => {
      const rect = footnote.anchorEl.isConnected
        ? footnote.anchorEl.getBoundingClientRect()
        : footnote.anchorRect;
      const el = popoverRef.current;
      const width = el?.offsetWidth || DEFAULT_WIDTH;
      const height = el?.offsetHeight || DEFAULT_HEIGHT;
      setCoords(computePopoverCoords(rect, width, height));
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
    };
  }, [footnote]);

  // Register on the shared LIFO overlay Escape stack and close on outside click.
  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(() => {
      onCloseRef.current();
      if (footnote.anchorEl.isConnected) {
        footnote.anchorEl.focus();
      }
    });
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        popoverRef.current?.contains(target) ||
        footnote.anchorEl.contains(target)
      ) {
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      unregisterEscape();
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [footnote.anchorEl]);

  const handleCloseButton = () => {
    onClose();
    if (footnote.anchorEl.isConnected) {
      footnote.anchorEl.focus();
    }
  };

  return (
    <div
      ref={popoverRef}
      className="reader-footnote-popover"
      data-papr-overlay="popover"
      data-placement={coords.placement}
      role="dialog"
      aria-label={copy.footnotePreviewAria(footnote.data.label)}
      style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
    >
      <div className="reader-footnote-head">
        <span className="reader-footnote-label">
          {copy.footnoteTitle(footnote.data.label)}
        </span>
        <button
          type="button"
          className="reader-footnote-close"
          aria-label={copy.close}
          title={copy.close}
          onClick={handleCloseButton}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="reader-footnote-body">
        {footnote.data.segments.map((seg, idx) => {
          const key = `${footnote.data.id}-${idx}`;
          switch (seg.kind) {
            case "break":
              return <br key={key} />;
            case "code":
              return (
                <code className="reader-footnote-code" key={key}>
                  {seg.text}
                </code>
              );
            case "em":
              return <em key={key}>{seg.text}</em>;
            case "strong":
              return <strong key={key}>{seg.text}</strong>;
            case "link":
              return (
                <a
                  key={key}
                  href={seg.href}
                  className="reader-footnote-link"
                  onClick={(e) => {
                    e.preventDefault();
                    if (isSafeExternalUrl(seg.href)) {
                      openUrl(seg.href).catch(() => {});
                    }
                  }}
                >
                  {seg.text}
                </a>
              );
            default:
              return <span key={key}>{seg.text}</span>;
          }
        })}
      </div>
      <div className="reader-footnote-foot">
        <button
          type="button"
          className="reader-footnote-jump"
          onClick={onJumpToEnd}
        >
          {copy.jumpToEnd}
        </button>
      </div>
    </div>
  );
}

interface ReturnBarProps {
  language: string;
  hasBackToTop: boolean;
  onReturn: () => void;
  onDismiss: () => void;
}

export function ReaderFootnoteReturnBar({
  language,
  hasBackToTop,
  onReturn,
  onDismiss,
}: ReturnBarProps) {
  const copy = getReaderFootnoteCopy(language);
  return (
    <div
      className={`reader-footnote-return${hasBackToTop ? " above-back-to-top" : ""}`}
      role="status"
      aria-live="polite"
    >
      <button
        type="button"
        className="reader-footnote-return-btn"
        onClick={onReturn}
      >
        <Icon name="arrow-up" size={13} />
        <span>{copy.returnToReading}</span>
      </button>
      <button
        type="button"
        className="reader-footnote-return-dismiss"
        aria-label={copy.dismissReturn}
        title={copy.dismissReturn}
        onClick={onDismiss}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}
