import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { reportError, toast } from "../toast";
import type { CandidateLifecycleState, CandidateTopic } from "../types";
import Icon from "./Icon";

interface Props {
  onOpenArticle: (articleId: number) => void;
}

function lifecycleLabelKey(state: CandidateLifecycleState): string {
  switch (state) {
    case "emerging":
      return "trends.stateEmerging";
    case "continuing":
      return "trends.stateContinuing";
    case "cooling":
      return "trends.stateCooling";
  }
}

export default function EmergingTrendsSection({ onOpenArticle }: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);

  const candidatesQuery = useQuery({
    queryKey: ["candidate-topics"],
    queryFn: api.listCandidateTopics,
    staleTime: 30_000,
  });

  const scanMutation = useMutation({
    mutationFn: api.scanCandidateTopics,
    onSuccess: (report) => {
      void qc.invalidateQueries({ queryKey: ["candidate-topics"] });
      toast.show(
        t("trends.scanCompleteToast", {
          count: report.promotableCount,
        }),
      );
    },
    onError: (err) => reportError(err),
  });

  const promoteMutation = useMutation({
    mutationFn: (candidate: CandidateTopic) =>
      api.promoteCandidateTopic(candidate.id),
    onMutate: (candidate) => setBusyId(candidate.id),
    onSuccess: (topic) => {
      void qc.invalidateQueries({ queryKey: ["candidate-topics"] });
      void qc.invalidateQueries({ queryKey: ["topics"] });
      void qc.invalidateQueries({ queryKey: ["topic-articles"] });
      toast.show(t("trends.promotedToast", { name: topic.name }));
    },
    onError: (err) => reportError(err),
    onSettled: () => setBusyId(null),
  });

  const dismissMutation = useMutation({
    mutationFn: (candidate: CandidateTopic) =>
      api.dismissCandidateTopic(candidate.id),
    onMutate: (candidate) => setBusyId(candidate.id),
    onSuccess: (_data, candidate) => {
      void qc.invalidateQueries({ queryKey: ["candidate-topics"] });
      toast.show(t("trends.dismissedToast", { name: candidate.label }));
    },
    onError: (err) => reportError(err),
    onSettled: () => setBusyId(null),
  });

  const candidates = candidatesQuery.data?.candidates ?? [];
  const embeddingsEnabled = candidatesQuery.data?.embeddingsEnabled ?? true;

  return (
    <section className="trends-section" aria-label={t("trends.sectionTitle")}>
      <div className="trends-header">
        <h3
          style={{
            margin: 0,
            fontSize: "inherit",
            fontWeight: "inherit",
            lineHeight: "inherit",
          }}
        >
          <button
            type="button"
            className="trends-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <Icon
              name={expanded ? "chevron-down" : "chevron-right"}
              size={12}
            />
            <span className="trends-title">{t("trends.sectionTitle")}</span>
            {candidates.length > 0 && (
              <span className="trends-count">{candidates.length}</span>
            )}
            <span className="trends-zero-llm-badge">
              {t("trends.zeroLlmBadge")}
            </span>
          </button>
        </h3>

        <button
          type="button"
          className="s-btn trends-scan-btn"
          disabled={scanMutation.isPending}
          onClick={() => scanMutation.mutate()}
        >
          <Icon name="refresh" size={12} />
          <span>
            {scanMutation.isPending
              ? t("trends.scanning")
              : t("trends.scanNow")}
          </span>
        </button>
      </div>

      {expanded && (
        <div className="trends-body">
          {!embeddingsEnabled && (
            <p className="trends-fallback-hint" role="note">
              {t("trends.embeddingsDisabledHint")}
            </p>
          )}

          {candidatesQuery.isLoading ? (
            <p className="trends-empty" role="status">
              {t("common.loading")}
            </p>
          ) : candidatesQuery.isError ? (
            <p className="trends-empty" role="alert">
              {t("common.loadFailed")}
            </p>
          ) : candidates.length === 0 ? (
            <p className="trends-empty">{t("trends.emptyHint")}</p>
          ) : (
            <div className="trends-list">
              {candidates.map((candidate) => {
                const isBusy = busyId === candidate.id;
                return (
                  <article key={candidate.id} className="trend-card">
                    <div className="trend-card-top">
                      <div className="trend-card-heading">
                        <h4 className="trend-card-label" style={{ margin: 0 }}>
                          {candidate.label}
                        </h4>
                        <span
                          className={`trend-state-badge is-${candidate.state}`}
                        >
                          {t(lifecycleLabelKey(candidate.state))}
                        </span>
                      </div>
                      <span className="trend-card-stats">
                        {t("trends.cardStats", {
                          feeds: candidate.feedCount,
                          days: candidate.hitCount,
                        })}
                      </span>
                    </div>

                    {candidate.seedTags.length > 0 && (
                      <div className="trend-tags">
                        {candidate.seedTags.slice(0, 4).map((tag) => (
                          <span key={tag} className="trend-tag">
                            #{tag}
                          </span>
                        ))}
                      </div>
                    )}

                    {candidate.sampleArticles.length > 0 && (
                      <ul className="trend-samples">
                        {candidate.sampleArticles.slice(0, 3).map((sample) => (
                          <li key={sample.articleId}>
                            <button
                              type="button"
                              className="trend-sample-btn"
                              onClick={() => onOpenArticle(sample.articleId)}
                              title={sample.title}
                            >
                              <span className="trend-sample-title">
                                {sample.title}
                              </span>
                              <span className="trend-sample-feed">
                                {sample.feedTitle}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="trend-actions">
                      <button
                        type="button"
                        className="s-btn primary trend-action-btn"
                        disabled={isBusy}
                        onClick={() => promoteMutation.mutate(candidate)}
                      >
                        <Icon name="plus" size={12} />
                        <span>{t("trends.promote")}</span>
                      </button>
                      <button
                        type="button"
                        className="s-btn trend-action-btn"
                        disabled={isBusy}
                        onClick={() => dismissMutation.mutate(candidate)}
                      >
                        <Icon name="x" size={12} />
                        <span>{t("trends.dismiss")}</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
