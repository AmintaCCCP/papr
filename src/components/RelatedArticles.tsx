import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { relTime } from "../lib/feedMeta";
import { useUi } from "../store";
import type { RelatedArticle } from "../types";
import Icon from "./Icon";

interface Props {
  articleId: number;
  onSelectArticle: (article: RelatedArticle) => void;
}

/** Collapsible "Related in your library" strip at the end of the reader.
 *  Renders nothing until vectors exist for this article — a cold/disabled
 *  index must leave the reading view untouched. */
export default function RelatedArticles({ articleId, onSelectArticle }: Props) {
  const { t } = useTranslation();
  const collapsed = useUi((s) => s.prefs.relatedCollapsed);
  const setPref = useUi((s) => s.setPref);
  const related = useQuery({
    queryKey: ["related", articleId],
    queryFn: () => api.getRelatedArticles(articleId, 5),
    staleTime: 60_000,
    enabled: Number.isFinite(articleId),
  });
  const qc = useQueryClient();

  // The background indexer may finish this article AFTER it was opened. When a
  // batch lands, refresh every mounted related strip so a row that was empty
  // (not yet embedded) appears without reopening the article.
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))
      return;
    const unlisten = listen("embedding:index-progress", () => {
      void qc.invalidateQueries({ queryKey: ["related"] });
    });
    return () => {
      void unlisten.then((off) => off()).catch(() => {});
    };
  }, [qc]);

  useEffect(() => {
    if (related.isError) {
      // Rendering nothing on error is intentional (a cold index is normal),
      // but a real query failure should not vanish silently.
      console.warn("related articles query failed", related.error);
    }
  }, [related.isError, related.error]);

  if (!related.data || related.data.length === 0) return null;

  return (
    <section className="reader-related" aria-labelledby="reader-related-title">
      <button
        type="button"
        className="reader-related-head"
        aria-expanded={!collapsed}
        onClick={() => setPref({ relatedCollapsed: !collapsed })}
      >
        <Icon name="sparkle" size={14} />
        <span id="reader-related-title" className="reader-related-title">
          {t("reader.relatedTitle")} ({related.data.length})
        </span>
        <span className="reader-related-toggle">
          {t("reader.relatedRefresh")}
          <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={13} />
        </span>
      </button>
      {!collapsed && (
        <div className="reader-related-grid">
          {related.data.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`reader-related-card ${item.isRead ? "is-read" : ""}`}
              onClick={() => onSelectArticle(item)}
            >
              <span className="reader-related-feed">
                <Icon name="rss" size={11} />
                {item.feedTitle}
              </span>
              <span className="reader-related-card-title">{item.title}</span>
              <span className="reader-related-meta">
                <span className="reader-related-similarity">
                  {t("reader.relatedSimilarity", { pct: item.similarityPct })}
                </span>
                {item.publishedAt && <span>{relTime(item.publishedAt)}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
