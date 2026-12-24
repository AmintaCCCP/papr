// The Anti-FOMO safety net: a collapsible bottom drawer listing every article
// the model scored low. Nothing in it is hidden or deleted; reading it is
// optional, and the only destructive action (mark read) runs only on a
// deliberate click and is wrapped in the global 6-second undo window (PRD
// In-Scope 3). There is intentionally no extra confirm dialog.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { isComposingKey } from "../lib/ime";
import { reportError, useToasts, withUndo } from "../toast";
import type { ArticleQuery, ArticleSummary, TriageCounts } from "../types";
import TriageCriteriaDialog from "./TriageCriteriaDialog";

interface Props {
  query: ArticleQuery;
  unreadOnly: boolean;
  lowCount: number;
  onOpenArticle: (id: number) => void;
  onRescued: (tags: string[]) => void;
}

export default function TriageDrawer({
  query,
  unreadOnly,
  lowCount,
  onOpenArticle,
  onRescued,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  // The drawer pages rather than silently truncating at 100 rows.
  const [limit, setLimit] = useState(100);
  // One in-flight dismiss at a time: a second undo toast would replace the
  // first while its committed timeout still fires.
  const [dismissing, setDismissing] = useState(false);
  // Guard double-click rescue: a ref catches same-tick repeats, state disables
  // the row button until the request settles.
  const rescuingRef = useRef<Set<number>>(new Set());
  const [rescuingIds, setRescuingIds] = useState<Set<number>>(new Set());
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const criteriaBtnRef = useRef<HTMLButtonElement>(null);
  const listKey = ["triage-low", query, unreadOnly, limit];

  const lowQuery = useQuery({
    queryKey: listKey,
    queryFn: () => api.triageListLowReview(query, unreadOnly, limit),
    enabled: expanded,
  });

  const rows = lowQuery.data ?? [];

  // `Alt+D` and the command palette both toggle the drawer.
  useEffect(() => {
    const toggle = () => {
      // Registered even with an empty queue so the command palette's toggle is
      // not a silent no-op; say why there is nothing to open.
      if (lowCount <= 0) {
        useToasts.getState().push({
          text: t("triage.drawerEmpty"),
          tone: "default",
          duration: 4000,
        });
        return;
      }
      setExpanded((v) => !v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.code !== "KeyD"
      )
        return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("papr:triage-toggle-drawer", toggle);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("papr:triage-toggle-drawer", toggle);
    };
  }, [lowCount, t]);

  if (lowCount <= 0) return null;

  const runDismiss = (ids: number[]) => {
    if (ids.length === 0) return;
    withUndo({
      text: t("triage.drawerDismissedUndo", { count: ids.length }),
      apply: () => {
        qc.setQueryData<ArticleSummary[]>(listKey, []);
        qc.setQueryData<TriageCounts>(
          ["triage-counts", query, unreadOnly],
          (old) =>
            old
              ? { ...old, lowReview: Math.max(0, old.lowReview - ids.length) }
              : old,
        );
      },
      commit: () => {
        void api
          .triageDismissLowBatch(ids)
          .then(() => {
            void qc.invalidateQueries({ queryKey: ["triage-low"] });
            void qc.invalidateQueries({ queryKey: ["triage-counts"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          })
          .catch((e) => {
            // The optimistic removal is already on screen; restore server
            // truth instead of leaving the drawer empty on a failed commit.
            reportError(e);
            void qc.invalidateQueries({ queryKey: ["triage-low"] });
            void qc.invalidateQueries({ queryKey: ["triage-counts"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          });
      },
      revert: () => {
        void qc.invalidateQueries({ queryKey: ["triage-low"] });
        void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      },
    });
  };

  // Collapsed, the list query has not loaded, so fetch and snapshot the ids
  // now; the undo snapshot must be fixed at click time. The backend caps one
  // dismiss at 500 rows, so the toast reports the ids actually captured.
  const dismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      if (expanded) {
        runDismiss(rows.map((r) => r.id));
        return;
      }
      const list = await api.triageListLowReview(
        query,
        unreadOnly,
        Math.min(lowCount, 500),
      );
      runDismiss(list.map((r) => r.id));
    } catch (e) {
      reportError(e);
    } finally {
      setDismissing(false);
    }
  };

  const rescue = async (article: ArticleSummary) => {
    if (rescuingRef.current.has(article.id)) return;
    rescuingRef.current.add(article.id);
    setRescuingIds(new Set(rescuingRef.current));
    try {
      const tags = await api.triageRescueArticle(article.id);
      void qc.invalidateQueries({
        queryKey: ["triage-low", query, unreadOnly],
      });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      onRescued(tags);
      const top = tags[0];
      useToasts.getState().push({
        text: t("triage.rescuedToast"),
        tone: "default",
        priority: "high",
        duration: 6000,
        action: top
          ? {
              label: t("triage.trackAsTopicCta", { tag: top }),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("papr:create-topic-from-tag", {
                    // Sidebar claims this event with preventDefault(); without
                    // `cancelable` that call is a no-op and App's tag fallback
                    // would also fire.
                    cancelable: true,
                    detail: { tag: top, articleId: article.id },
                  }),
                );
              },
            }
          : undefined,
      });
    } catch (e) {
      reportError(e);
    } finally {
      rescuingRef.current.delete(article.id);
      setRescuingIds(new Set(rescuingRef.current));
    }
  };

  return (
    <div className={`triage-drawer ${expanded ? "expanded" : ""}`}>
      <div className="triage-drawer-head">
        <button
          type="button"
          className="triage-drawer-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span className="triage-drawer-title">
            {t("triage.drawerTitle", { count: lowCount })}
          </span>
          <span className="triage-drawer-subtitle">
            {t("triage.drawerSubtitle")}
          </span>
        </button>
        <span className="triage-drawer-actions">
          <button
            ref={criteriaBtnRef}
            type="button"
            className="triage-dismiss-btn"
            style={{
              background: "var(--accent-soft)",
              color: "var(--accent-ink)",
              borderColor: "var(--control-border)",
            }}
            onClick={() => setCriteriaOpen(true)}
          >
            {t("triage.criteria.openBtn")}
          </button>
          <button
            type="button"
            className="triage-dismiss-btn"
            onClick={() => void dismiss()}
            disabled={
              dismissing || (expanded ? rows.length === 0 : lowCount === 0)
            }
          >
            {t("triage.drawerDismissAll", {
              count: expanded ? rows.length : lowCount,
            })}
          </button>
          <button
            type="button"
            className="triage-drawer-collapse"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? t("triage.drawerCollapse") : t("triage.drawerExpand")}
          </button>
        </span>
      </div>
      {expanded && (
        <div className="triage-drawer-list">
          {lowQuery.isLoading && (
            <div className="triage-drawer-empty">{t("common.loading")}</div>
          )}
          {lowQuery.isError && !lowQuery.isLoading && (
            <div className="triage-drawer-empty">
              {t("common.loadFailed")}{" "}
              <button type="button" onClick={() => void lowQuery.refetch()}>
                {t("common.retry")}
              </button>
            </div>
          )}
          {!lowQuery.isLoading && !lowQuery.isError && rows.length === 0 && (
            <div className="triage-drawer-empty">{t("triage.drawerEmpty")}</div>
          )}
          {rows.map((a) => (
            <div className="triage-drawer-row" key={a.id}>
              <span className="triage-drawer-score">
                {a.triage?.finalScore != null
                  ? a.triage.finalScore.toFixed(1)
                  : "—"}
              </span>
              <button
                type="button"
                className="triage-drawer-title"
                onClick={() => onOpenArticle(a.id)}
              >
                {a.title}
              </button>
              <span className="triage-drawer-meta">
                <span className="triage-drawer-feed">{a.feedTitle}</span>
                {a.triage?.reason && (
                  <span className="triage-drawer-reason">
                    {" "}
                    · {a.triage.reason}
                  </span>
                )}
                {a.triage?.aiTags.map((tag) => (
                  <span className="triage-tag" key={tag}>
                    #{tag}
                  </span>
                ))}
              </span>
              <button
                type="button"
                className="triage-rescue-btn"
                onClick={() => void rescue(a)}
                disabled={rescuingIds.has(a.id)}
              >
                {t("triage.rescueShort")}
              </button>
            </div>
          ))}
          {rows.length >= limit && rows.length < lowCount && limit < 500 && (
            <button
              type="button"
              className="triage-drawer-more"
              onClick={() => setLimit((l) => Math.min(500, l + 100))}
            >
              {t("triage.drawerLoadMore", { count: lowCount - rows.length })}
            </button>
          )}
        </div>
      )}
      {criteriaOpen && (
        <TriageCriteriaDialog
          onClose={() => {
            setCriteriaOpen(false);
            requestAnimationFrame(() => criteriaBtnRef.current?.focus());
          }}
        />
      )}
    </div>
  );
}
