// The Anti-FOMO safety net: a collapsible bottom drawer listing every article
// the model scored low. Nothing in it is hidden or deleted; reading it is
// optional, and the only destructive action (mark read) is user-confirmed and
// wrapped in the global 6-second undo window.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useToasts, withUndo } from "../toast";
import type { ArticleQuery, ArticleSummary, TriageCounts } from "../types";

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

  const lowQuery = useQuery({
    queryKey: ["triage-low", query, unreadOnly],
    queryFn: () => api.triageListLowReview(query, unreadOnly, 100),
    enabled: expanded,
  });

  if (lowCount <= 0) return null;
  const rows = lowQuery.data ?? [];

  const dismiss = () => {
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) return;
    const key = ["triage-low", query, unreadOnly];
    withUndo({
      text: t("triage.drawerDismissedUndo", { count: ids.length }),
      apply: () => {
        qc.setQueryData<ArticleSummary[]>(key, []);
        qc.setQueryData<TriageCounts>(["triage-counts", query, unreadOnly], (old) =>
          old ? { ...old, lowReview: Math.max(0, old.lowReview - ids.length) } : old,
        );
      },
      commit: () => {
        void api.triageDismissLowBatch(ids).then(() => {
          void qc.invalidateQueries({ queryKey: key });
          void qc.invalidateQueries({ queryKey: ["triage-counts"] });
          void qc.invalidateQueries({ queryKey: ["articles"] });
        });
      },
      revert: () => {
        void qc.invalidateQueries({ queryKey: key });
        void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      },
    });
  };

  const rescue = async (article: ArticleSummary) => {
    try {
      const tags = await api.triageRescueArticle(article.id);
      void qc.invalidateQueries({ queryKey: ["triage-low", query, unreadOnly] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      onRescued(tags);
      const top = tags[0];
      useToasts.getState().push({
        text: t("triage.rescuedToast"),
        tone: "default",
        duration: 6000,
        action: top
          ? {
              label: t("triage.trackAsTopicCta", { tag: top }),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("papr:create-topic-from-tag", { detail: { tag: top } }),
                );
              },
            }
          : undefined,
      });
    } catch (e) {
      useToasts.getState().push({
        text: String(e),
        tone: "error",
        duration: 7000,
      });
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
          {t("triage.drawerTitle", { count: lowCount })}
          <span className="triage-drawer-subtitle">{t("triage.drawerSubtitle")}</span>
        </button>
        <span className="triage-drawer-actions">
          {expanded && (
            <button
              type="button"
              className="triage-dismiss-btn"
              onClick={dismiss}
              disabled={rows.length === 0}
            >
              {t("triage.drawerDismissAll", { count: rows.length })}
            </button>
          )}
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
          {!lowQuery.isLoading && rows.length === 0 && (
            <div className="triage-drawer-empty">{t("triage.drawerEmpty")}</div>
          )}
          {rows.map((a) => (
            <div className="triage-drawer-row" key={a.id}>
              <span className="triage-drawer-score">
                {a.triage?.finalScore != null ? a.triage.finalScore.toFixed(1) : "—"}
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
                  <span className="triage-drawer-reason"> · {a.triage.reason}</span>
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
              >
                {t("triage.rescueShort")}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}