import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import {
  computeExpiresAt,
  RULE_DURATION_PRESETS,
  type RuleDurationPreset,
} from "../lib/ruleExpiry";
import { clampAxis } from "../lib/viewport";
import { reportError } from "../toast";
import type { RuleCondition } from "../types";
import Icon from "./Icon";

export interface MutePhraseResult {
  phrase: string;
  ruleId: number;
  affectedArticleIds: number[];
  backfilled: boolean;
}

interface Props {
  phrase: string;
  x: number;
  y: number;
  feedId: number | null;
  feedTitle: string;
  onClose: () => void;
  onMuted: (result: MutePhraseResult) => void;
}

/** Compact Editorial Quiet popover for 2-click timed phrase muting from the
 *  reader selection toolbar or context menu. */
export default function MutePhrasePopover({
  phrase,
  x,
  y,
  feedId,
  feedTitle,
  onClose,
  onMuted,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: x, top: y });
  const [onlyThisFeed, setOnlyThisFeed] = useState(false);
  const [backfillUnread, setBackfillUnread] = useState(true);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = clampAxis(x - r.width / 2, r.width, window.innerWidth, 10);
    const top = clampAxis(y + 10, r.height, window.innerHeight, 10);
    setPlace({ left, top });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [onClose]);

  const applyPreset = async (preset: RuleDurationPreset) => {
    if (busy) return;
    const trimmed = phrase.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      const scopeFeedId = onlyThisFeed && feedId != null ? feedId : null;
      const conditions: RuleCondition[][] = [
        [{ field: "any", operator: "contains", value: trimmed }],
      ];
      const ruleId = await api.createRule(
        trimmed.slice(0, 60),
        scopeFeedId,
        conditions,
        "skip",
        [],
        computeExpiresAt(preset),
        null,
      );
      qc.invalidateQueries({ queryKey: ["rules"] });
      qc.invalidateQueries({ queryKey: ["ruleActions"] });

      let affectedArticleIds: number[] = [];
      if (backfillUnread) {
        try {
          affectedArticleIds = await api.markRuleMatchesRead(
            scopeFeedId,
            conditions,
          );
          qc.invalidateQueries({ queryKey: ["articles"] });
          qc.invalidateQueries({ queryKey: ["counts"] });
          qc.invalidateQueries({ queryKey: ["feeds"] });
        } catch (e) {
          // The skip rule was created but the immediate backfill failed.
          // Hand the created rule to the Undo toast anyway (it can remove it)
          // and surface the error — leaving the popover open would make a
          // retry create a duplicate rule.
          reportError(e);
          onMuted({
            phrase: trimmed,
            ruleId,
            affectedArticleIds: [],
            backfilled: false,
          });
          onClose();
          return;
        }
      }
      onMuted({
        phrase: trimmed,
        ruleId,
        affectedArticleIds,
        backfilled: backfillUnread,
      });
      onClose();
    } catch (e) {
      reportError(e);
      setBusy(false);
    }
  };

  return (
    <div
      ref={ref}
      className="mute-popover"
      role="dialog"
      aria-label={t("reader.mutePopoverTitle")}
      style={{ left: place.left, top: place.top }}
    >
      <div className="mute-popover-head">
        <span className="mute-popover-title">
          <Icon name="mute" size={13} />
          <span>{t("reader.mutePopoverTitle")}</span>
        </span>
        <button
          type="button"
          className="mute-popover-close"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
      <div className="mute-popover-phrase" title={phrase}>
        “{phrase}”
      </div>
      {feedId != null && (
        <div className="mute-popover-scope">
          <button
            type="button"
            className={`mute-scope-btn ${!onlyThisFeed ? "active" : ""}`}
            aria-pressed={!onlyThisFeed}
            disabled={busy}
            onClick={() => setOnlyThisFeed(false)}
          >
            {t("reader.muteScopeAll")}
          </button>
          <button
            type="button"
            className={`mute-scope-btn ${onlyThisFeed ? "active" : ""}`}
            aria-pressed={onlyThisFeed}
            title={feedTitle}
            disabled={busy}
            onClick={() => setOnlyThisFeed(true)}
          >
            {t("reader.muteScopeFeed")}
          </button>
        </div>
      )}
      <label className="mute-popover-backfill">
        <input
          type="checkbox"
          checked={backfillUnread}
          disabled={busy}
          onChange={(e) => setBackfillUnread(e.target.checked)}
        />
        <span>{t("reader.muteBackfillUnread")}</span>
      </label>
      <div className="mute-popover-presets">
        {RULE_DURATION_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            className="mute-preset-btn"
            disabled={busy}
            onClick={() => applyPreset(preset)}
          >
            {t(`settings.filters.duration.${preset}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
