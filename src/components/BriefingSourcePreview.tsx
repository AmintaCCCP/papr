import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import {
  type BriefingCitationRef,
  resolvePreviewSummary,
} from "../lib/briefingSourcePreview";
import { getBriefingSourcePreviewCopy } from "../lib/briefingSourcePreviewI18n";
import { relTime } from "../lib/feedMeta";
import { hasActiveOverlay } from "../lib/overlay";
import { reportError } from "../toast";
import type { ArticleDetail } from "../types";
import Icon from "./Icon";
import "./BriefingSourcePreview.css";

export interface BriefingSourcePreviewProps {
  citation: BriefingCitationRef;
  citations: readonly BriefingCitationRef[];
  onSelectCitation: (next: BriefingCitationRef) => void;
  onClose: () => void;
  onOpenFull: (citation: BriefingCitationRef) => void;
}

export default function BriefingSourcePreview({
  citation,
  citations,
  onSelectCitation,
  onClose,
  onOpenFull,
}: BriefingSourcePreviewProps) {
  const { i18n } = useTranslation();
  const copy = getBriefingSourcePreviewCopy(i18n.language);
  const qc = useQueryClient();

  const [mutating, setMutating] = useState<
    "star" | "readLater" | "read" | null
  >(null);

  const articleQuery = useQuery({
    queryKey: ["article", citation.articleId],
    queryFn: () => api.getArticle(citation.articleId),
    staleTime: 60_000,
    retry: false,
  });

  const currentIdx = citations.findIndex(
    (c) => c.articleId === citation.articleId,
  );
  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < citations.length - 1;

  // Close drawer on Escape key when no modal overlay is active.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasActiveOverlay()) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const article = articleQuery.data ?? null;

  const invalidateRelated = (articleId: number) => {
    void qc.invalidateQueries({ queryKey: ["articles"] });
    void qc.invalidateQueries({ queryKey: ["smart-counts"] });
    void qc.invalidateQueries({ queryKey: ["feeds"] });
    void qc.invalidateQueries({ queryKey: ["saved-view-counts"] });
    void qc.invalidateQueries({ queryKey: ["article", articleId] });
  };

  const toggleStar = async () => {
    if (!article || mutating) return;
    const nextVal = !article.isStarred;
    const prev = article;
    setMutating("star");
    qc.setQueryData<ArticleDetail>(["article", article.id], {
      ...article,
      isStarred: nextVal,
    });
    try {
      await api.markStarred(article.id, nextVal);
      invalidateRelated(article.id);
    } catch (e) {
      qc.setQueryData<ArticleDetail>(["article", article.id], prev);
      reportError(e);
    } finally {
      setMutating(null);
    }
  };

  const toggleReadLater = async () => {
    if (!article || mutating) return;
    const nextVal = !article.readLater;
    const prev = article;
    setMutating("readLater");
    qc.setQueryData<ArticleDetail>(["article", article.id], {
      ...article,
      readLater: nextVal,
    });
    try {
      await api.markReadLater(article.id, nextVal);
      invalidateRelated(article.id);
    } catch (e) {
      qc.setQueryData<ArticleDetail>(["article", article.id], prev);
      reportError(e);
    } finally {
      setMutating(null);
    }
  };

  const toggleRead = async () => {
    if (!article || mutating) return;
    const nextVal = !article.isRead;
    const prev = article;
    setMutating("read");
    qc.setQueryData<ArticleDetail>(["article", article.id], {
      ...article,
      isRead: nextVal,
    });
    try {
      await api.markRead(article.id, nextVal);
      invalidateRelated(article.id);
    } catch (e) {
      qc.setQueryData<ArticleDetail>(["article", article.id], prev);
      reportError(e);
    } finally {
      setMutating(null);
    }
  };

  const summary = article ? resolvePreviewSummary(article) : null;
  const isDeletedError =
    articleQuery.isError &&
    /not found|no rows|deleted|404/i.test(String(articleQuery.error ?? ""));

  return (
    <aside
      className="briefing-preview-drawer"
      aria-label={copy.drawerLabel}
      data-article-id={citation.articleId}
    >
      <div className="briefing-preview-head">
        <div className="briefing-preview-head-title">
          <span>{copy.drawerTitle}</span>
          {citations.length > 0 && currentIdx >= 0 && (
            <span className="briefing-preview-counter">
              · {currentIdx + 1} / {citations.length}
            </span>
          )}
        </div>
        <div className="briefing-preview-head-actions">
          <button
            type="button"
            className="briefing-preview-icon-btn"
            disabled={!hasPrev}
            aria-label={copy.prevSource}
            title={copy.prevSource}
            onClick={() => {
              if (hasPrev) onSelectCitation(citations[currentIdx - 1]);
            }}
          >
            <Icon name="arrow-left" size={13} />
          </button>
          <button
            type="button"
            className="briefing-preview-icon-btn"
            disabled={!hasNext}
            aria-label={copy.nextSource}
            title={copy.nextSource}
            onClick={() => {
              if (hasNext) onSelectCitation(citations[currentIdx + 1]);
            }}
          >
            <Icon name="arrow-right" size={13} />
          </button>
          <button
            type="button"
            className="briefing-preview-icon-btn"
            aria-label={copy.closeDrawer}
            title={copy.closeDrawer}
            onClick={onClose}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      </div>

      <div className="briefing-preview-body">
        {articleQuery.isLoading ? (
          <div className="briefing-preview-state" role="status">
            <span>{copy.loading}</span>
          </div>
        ) : articleQuery.isError || !article ? (
          <div className="briefing-preview-state" role="alert">
            <Icon name="alert" size={18} />
            <p className="briefing-preview-state-title">{copy.loadError}</p>
            {isDeletedError && <span>{copy.articleDeleted}</span>}
            <button
              type="button"
              className="s-btn"
              onClick={() => void articleQuery.refetch()}
            >
              <Icon name="refresh" size={12} />
              <span>{copy.retry}</span>
            </button>
          </div>
        ) : (
          <>
            <div className="briefing-preview-feed-row">
              {article.feedTitle && (
                <span className="briefing-preview-feed-badge">
                  <Icon name="rss" size={11} />
                  <span>{article.feedTitle}</span>
                </span>
              )}
            </div>

            <h2 className="briefing-preview-title">{article.title}</h2>

            <div className="briefing-preview-meta">
              {article.author && <span>{article.author}</span>}
              {article.author && article.publishedAt && (
                <span aria-hidden="true">·</span>
              )}
              {article.publishedAt && (
                <span>{relTime(article.publishedAt)}</span>
              )}
            </div>

            <div className="briefing-preview-status-pills">
              <span
                className={`briefing-preview-pill${article.isRead ? "" : " is-unread"}`}
              >
                {article.isRead ? copy.statusRead : copy.statusUnread}
              </span>
              {article.isStarred && (
                <span className="briefing-preview-pill is-active">
                  {copy.statusStarred}
                </span>
              )}
              {article.readLater && (
                <span className="briefing-preview-pill is-active">
                  {copy.statusReadLater}
                </span>
              )}
            </div>

            <div className="briefing-preview-summary-box">
              {summary && summary.kind !== "empty" ? (
                <>
                  <span className="briefing-preview-summary-label">
                    <Icon
                      name={summary.kind === "aiSummary" ? "sparkle" : "doc"}
                      size={12}
                    />
                    <span>
                      {summary.kind === "aiSummary"
                        ? copy.aiSummaryLabel
                        : copy.excerptLabel}
                    </span>
                  </span>
                  <p className="briefing-preview-summary-text">
                    {summary.text}
                  </p>
                </>
              ) : (
                <p className="briefing-preview-summary-empty">
                  {copy.noSummary}
                </p>
              )}
            </div>
          </>
        )}
      </div>

      <div className="briefing-preview-footer">
        {article && (
          <div className="briefing-preview-triage-row">
            <button
              type="button"
              className={`briefing-preview-action-btn${article.isStarred ? " on" : ""}`}
              aria-pressed={article.isStarred}
              disabled={mutating !== null}
              onClick={() => void toggleStar()}
            >
              <Icon name={article.isStarred ? "star-fill" : "star"} size={12} />
              <span>{article.isStarred ? copy.unstar : copy.star}</span>
            </button>
            <button
              type="button"
              className={`briefing-preview-action-btn${article.readLater ? " on" : ""}`}
              aria-pressed={article.readLater}
              disabled={mutating !== null}
              onClick={() => void toggleReadLater()}
            >
              <Icon
                name={article.readLater ? "bookmark-fill" : "bookmark"}
                size={12}
              />
              <span>
                {article.readLater ? copy.removeReadLater : copy.readLater}
              </span>
            </button>
            <button
              type="button"
              className={`briefing-preview-action-btn${article.isRead ? " on" : ""}`}
              aria-pressed={article.isRead}
              disabled={mutating !== null}
              onClick={() => void toggleRead()}
            >
              <Icon name="check" size={12} />
              <span>{article.isRead ? copy.markUnread : copy.markRead}</span>
            </button>
          </div>
        )}
        <button
          type="button"
          className="briefing-preview-open-btn"
          onClick={() => onOpenFull(citation)}
        >
          <Icon name="book-open" size={13} />
          <span>
            {citation.highlightId != null
              ? copy.openHighlight
              : copy.openFullArticle}
          </span>
        </button>
      </div>
    </aside>
  );
}
