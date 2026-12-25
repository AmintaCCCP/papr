// The single, quiet triage surface: a score badge with a hover bubble on list
// rows, and the reader's low-score rescue banner / high-score meta chip.
//
// Editorial Quiet rules: only high or rescued rows get a badge; mid scores stay
// visually silent. Nothing here writes state — `onRescue` is the only action.

import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useHoverPopover } from "../hooks/useHoverPopover";
import { clampToViewport } from "../lib/viewport";
import type { ArticleTriageMeta } from "../types";

interface Props {
  triage: ArticleTriageMeta | null | undefined;
  variant: "row" | "reader";
  onRescue?: () => void;
}

function fmt(n: number | null): string {
  return n == null ? "—" : n.toFixed(1);
}

export default function TriageBadge({ triage, variant, onRescue }: Props) {
  const { t } = useTranslation();
  const id = useId();
  const anchor = useRef<HTMLSpanElement | null>(null);
  const popover = useHoverPopover<{ left: number; top: number }>({
    openDelayMs: 350,
    closeDelayMs: 150,
  });

  if (!triage) return null;

  if (variant === "reader") {
    if (triage.status === "low") {
      return (
        <div className="triage-low-banner" role="status">
          <div className="triage-low-banner-text">
            <strong>
              {t("triage.lowBannerText", { score: fmt(triage.finalScore) })}
            </strong>
            {triage.reason && (
              <span className="triage-low-reason">{triage.reason}</span>
            )}
            {triage.aiTags.length > 0 && (
              <span className="triage-tag-list">
                {triage.aiTags.map((tag) => (
                  <span className="triage-tag" key={tag}>
                    #{tag}
                  </span>
                ))}
              </span>
            )}
          </div>
          {onRescue && (
            <button
              type="button"
              className="triage-rescue-btn primary"
              onClick={onRescue}
            >
              {t("triage.rescueFull")}
            </button>
          )}
        </div>
      );
    }
    if (triage.status === "high" || triage.status === "rescued") {
      return (
        <div className="triage-reader-chip">
          <span className="triage-score">✦ {fmt(triage.finalScore)}</span>
          {triage.reason && <span>{triage.reason}</span>}
          {triage.aiTags.map((tag) => (
            <span className="triage-tag" key={tag}>
              #{tag}
            </span>
          ))}
        </div>
      );
    }
    return null;
  }

  // Row variant: quiet by design, only the pick-worthy rows surface a badge.
  if (triage.status !== "high" && triage.status !== "rescued") return null;

  const show = () => {
    popover.open(() => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return null;
      const width = 260;
      const height = 120;
      const clamped = clampToViewport({
        x: rect.left,
        y: rect.bottom + 6,
        width,
        height,
        margin: 8,
      });
      return { left: clamped.left, top: clamped.top };
    });
  };
  const hideOnLeave = () => {
    popover.resetDismissLatch();
    popover.scheduleClose();
  };
  const hideOnBlur = () => {
    popover.resetDismissLatch();
    popover.closeNow();
  };
  const pos = popover.data;
  const open = pos !== null;

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption */}
      <span
        ref={anchor}
        className={`triage-badge ${triage.status === "rescued" ? "rescued" : ""}`}
        data-no-hover-preview
        // biome-ignore lint/a11y/noNoninteractiveTabindex: pre-existing accessibility pattern preserved during Biome adoption
        tabIndex={0}
        aria-describedby={open ? id : undefined}
        onMouseEnter={show}
        onMouseLeave={hideOnLeave}
        onFocus={show}
        onBlur={hideOnBlur}
      >
        ✦ {fmt(triage.finalScore)}
      </span>
      {open && pos && (
        // biome-ignore lint/a11y/noStaticElementInteractions: hoverable tooltip surface per WCAG 2.2 SC 1.4.13
        <span
          id={id}
          role="tooltip"
          className="triage-tooltip"
          style={{ left: pos.left, top: pos.top }}
          onMouseEnter={popover.enterPopover}
          onMouseLeave={popover.leavePopover}
        >
          <span className="triage-tooltip-score">
            {t("triage.tooltipScore", {
              score: fmt(triage.finalScore),
              base: fmt(triage.baseScore),
              interest: `${triage.interestDelta >= 0 ? "+" : ""}${triage.interestDelta.toFixed(1)}`,
            })}
          </span>
          {triage.reason && (
            <span className="triage-tooltip-row">
              {t("triage.tooltipReason", { reason: triage.reason })}
            </span>
          )}
          {triage.aiTags.length > 0 && (
            <span className="triage-tooltip-row">
              {t("triage.tooltipTags", {
                tags: triage.aiTags.map((tag) => `#${tag}`).join(" "),
              })}
            </span>
          )}
        </span>
      )}
    </>
  );
}
