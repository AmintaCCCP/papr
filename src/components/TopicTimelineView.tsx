import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { reportError } from "../toast";
import type { TopicTimelineItem } from "../types";

interface Props {
  topicId: number;
  topicName: string;
  days: 14 | 30;
  onDaysChange: (days: 14 | 30) => void;
  onOpenArticle: (id: number) => void;
}

const HINT_KEY = "topicTimelineHintDismissed";

/** Day-grouped timeline of a topic's matched articles, with user-pinned
 *  milestone cards and a one-click "summarize the last 14 days" handoff. */
export default function TopicTimelineView({
  topicId,
  topicName,
  days,
  onDaysChange,
  onOpenArticle,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const setAiPendingPrompt = useUi((s) => s.setAiPendingPrompt);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const [pinningArticleId, setPinningArticleId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  // Which open of the editor a save belongs to. An article id reused by a
  // reopened editor would let an old save clear the new session's draft.
  const editSessionRef = useRef(0);
  const [hintDismissed, setHintDismissed] = useState(
    () => localStorage.getItem(HINT_KEY) === "1",
  );
  const [summarizing, setSummarizing] = useState(false);

  const timeline = useQuery({
    queryKey: ["topic-timeline", topicId, days],
    queryFn: () => api.topicListTimeline(topicId, days),
  });

  const total = useMemo(
    () => (timeline.data ?? []).reduce((n, day) => n + day.items.length, 0),
    [timeline.data],
  );
  const hasMilestones = useMemo(
    () => (timeline.data ?? []).some((day) => day.items.some((i) => i.milestone)),
    [timeline.data],
  );

  const startPin = (item: TopicTimelineItem) => {
    editSessionRef.current += 1;
    setPinningArticleId(item.article.id);
    setNoteDraft(item.milestone?.note ?? "");
  };

  const savePin = async (item: TopicTimelineItem) => {
    const target = item.article.id;
    const session = editSessionRef.current;
    try {
      await api.topicPinMilestone(topicId, target, noteDraft.trim());
      // Only the editor session that started this save may be cleared; if the
      // user reopened the editor while the request ran, its draft stays.
      if (editSessionRef.current === session) {
        editSessionRef.current = 0;
        setPinningArticleId(null);
        setNoteDraft("");
      }
      void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
      void qc.invalidateQueries({ queryKey: ["topics"] });
    } catch (e) {
      reportError(e);
    }
  };

  const unpin = async (item: TopicTimelineItem) => {
    try {
      await api.topicUnpinMilestone(topicId, item.article.id);
      void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
      void qc.invalidateQueries({ queryKey: ["topics"] });
    } catch (e) {
      reportError(e);
    }
  };

  const summarize = async () => {
    if (summarizing) return;
    setSummarizing(true);
    try {
      const text = await api.topicBuildTimelinePrompt(topicId, 14);
      setAiPendingPrompt({
        text,
        contexts: [{ kind: "topic", topicId, name: topicName }],
      });
      setAiChatOpen(true);
    } catch (e) {
      reportError(e);
    } finally {
      setSummarizing(false);
    }
  };

  const dismissHint = () => {
    localStorage.setItem(HINT_KEY, "1");
    setHintDismissed(true);
  };

  return (
    <div className="topic-timeline" role="region" aria-label={t("topics.viewTimeline")}>
      <div className="topic-timeline-bar">
        <div className="topic-days-toggle" role="group">
          <button
            type="button"
            className={`triage-pill ${days === 14 ? "on" : ""}`}
            aria-pressed={days === 14}
            onClick={() => onDaysChange(14)}
          >
            {t("topics.days14")}
          </button>
          <button
            type="button"
            className={`triage-pill ${days === 30 ? "on" : ""}`}
            aria-pressed={days === 30}
            onClick={() => onDaysChange(30)}
          >
            {t("topics.days30")}
          </button>
        </div>
        <button
          type="button"
          className="btn primary topic-summarize-btn"
          disabled={summarizing || total === 0}
          onClick={summarize}
        >
          ✦ {t("topics.summarize14d")}
        </button>
      </div>

      {!hintDismissed && !hasMilestones && total > 0 && (
        <div className="topic-timeline-hint" role="status">
          <span>{t("topics.milestoneHintBanner")}</span>
          <button type="button" onClick={dismissHint} aria-label={t("common.close")}>
            ×
          </button>
        </div>
      )}

      {timeline.isLoading && <div className="topic-preview-muted">{t("common.loading")}</div>}
      {!timeline.isLoading && timeline.isError && (
        <div className="empty-state topic-timeline-empty">
          <p>{t("articleList.loadError")}</p>
          <button
            type="button"
            className="empty-retry"
            onClick={() => void timeline.refetch()}
            disabled={timeline.isFetching}
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      {!timeline.isLoading && !timeline.isError && total === 0 && (
        <div className="empty-state topic-timeline-empty">
          <p>{t("topics.emptyArticles")}</p>
        </div>
      )}

      {(timeline.data ?? []).map((day) => (
        <section key={day.date} className="topic-timeline-day">
          <h3 className="topic-timeline-date">{day.date}</h3>
          <ul>
            {day.items.map((item) => {
              const pinned = item.milestone != null;
              return (
                <li
                  key={item.article.id}
                  className={`topic-timeline-item ${pinned ? "is-milestone" : ""} ${
                    item.article.isRead ? "is-read" : ""
                  }`}
                >
                  <div className="topic-timeline-item-head">
                    <button
                      type="button"
                      className="topic-timeline-title"
                      onClick={() => onOpenArticle(item.article.id)}
                    >
                      {item.article.title}
                    </button>
                    {pinned && <span className="topic-milestone-badge">📌 {t("topics.milestoneBadge")}</span>}
                  </div>
                  <div className="topic-timeline-meta">
                    <span>{item.article.feedTitle}</span>
                    <span className={`topic-match-source source-${item.matchSource}`}>
                      {Math.round(item.matchScore * 100)}%
                      {item.matchedTag ? ` · #${item.matchedTag}` : ""}
                    </span>
                  </div>
                  {pinned && item.milestone?.note && (
                    <p className="topic-milestone-note">{item.milestone.note}</p>
                  )}

                  {pinningArticleId === item.article.id ? (
                    <div className="topic-milestone-editor">
                      <input
                        autoFocus
                        value={noteDraft}
                        maxLength={100}
                        placeholder={t("topics.milestoneNotePlaceholder")}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void savePin(item);
                          }
                          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                            // Cancel invalidates the session too: a save still
                            // in flight must not clear the next draft.
                            editSessionRef.current += 1;
                            setPinningArticleId(null);
                          }
                        }}
                      />
                      <button type="button" onClick={() => void savePin(item)}>
                        {t("common.save")}
                      </button>
                    </div>
                  ) : (
                    <div className="topic-timeline-actions">
                      {pinned ? (
                        <button type="button" onClick={() => void unpin(item)}>
                          {t("topics.unpinMilestone")}
                        </button>
                      ) : (
                        <button type="button" onClick={() => startPin(item)}>
                          📌 {t("topics.pinMilestone")}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
