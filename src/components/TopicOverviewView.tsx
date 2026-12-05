import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { useArticleActions } from "../hooks/articleActions";
import { reportError, withUndo } from "../toast";
import { TAG_PALETTE } from "../lib/tagColors";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import Icon from "./Icon";
import TopicEditorDialog from "./TopicEditorDialog";
import TopicHealthDialog from "./TopicHealthDialog";
import TopicHeatStrip from "./TopicHeatStrip";
import TopicAxisView from "./TopicAxisView";
import type { Topic, TopicOverview } from "../types";

/** Full-width management board for every lane: real 14-day activity, the
 *  deterministic attention score and the 3-day trend, with the same actions
 *  the sidebar's topic menu offers. */
export default function TopicOverviewView() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const select = useUi((s) => s.select);
  const overviews = useQuery({
    queryKey: ["topic-overviews"],
    queryFn: api.listTopicOverviews,
  });
  const [editing, setEditing] = useState<Topic | null>(null);
  const [creating, setCreating] = useState(false);
  const [health, setHealth] = useState<Topic | null>(null);
  const [rematching, setRematching] = useState(false);
  const [tab, setTab] = useState<"grid" | "axis">("grid");
  const [menu, setMenu] = useState<{ x: number; y: number; topic: Topic } | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["topic-overviews"] });
    void qc.invalidateQueries({ queryKey: ["topics"] });
  };

  // Any board action that changes membership re-runs the matcher, so the lane
  // lists, the timeline and the article lists go stale too — the shared bulk
  // path covers exactly those.
  const refreshMembership = () => {
    actions.refreshAfterBulk();
    refresh();
  };

  const enter = (topic: Topic) => select({ kind: "topic", value: topic.id }, topic.name);

  const togglePinned = (topic: Topic) => {
    api
      .updateTopic(topic.id, {
        name: topic.name,
        description: topic.description,
        color: topic.color,
        seedTags: topic.seedTags,
        mutedTags: topic.mutedTags,
        threshold: topic.threshold,
        pinned: !topic.pinned,
      })
      .then(refresh)
      .catch(reportError);
  };

  const rematchAll = () => {
    if (rematching) return;
    setRematching(true);
    api
      .topicRematchAll()
      .then(refreshMembership)
      .catch(reportError)
      .finally(() => setRematching(false));
  };

  const markAllRead = (topic: Topic) => {
    api
      .markAllRead({ kind: "topic", value: topic.id })
      .then(refreshMembership)
      .catch(reportError);
  };

  const remove = (topic: Topic) => {
    const removed = overviews.data?.find((x) => x.id === topic.id);
    withUndo({
      text: t("topics.deletedToast", { name: topic.name }),
      apply: () => {
        qc.setQueryData<TopicOverview[]>(["topic-overviews"], (list) =>
          list ? list.filter((x) => x.id !== topic.id) : list,
        );
      },
      commit: () => {
        api
          .deleteTopic(topic.id)
          .then(refresh)
          .catch((e) => {
            revertRemoved(removed);
            reportError(e);
          });
      },
      revert: () => revertRemoved(removed),
    });
  };

  // Undo/rollback restores *only* the removed lane, merged back into whatever
  // the board holds now — another lane pinned or re-edited during the wait must
  // keep its fresher values.
  const revertRemoved = (removed: TopicOverview | undefined) => {
    if (!removed) return;
    qc.setQueryData<TopicOverview[]>(["topic-overviews"], (list) => {
      if (!list || list.some((x) => x.id === removed.id)) return list;
      return [...list, removed].sort((a, b) => a.position - b.position);
    });
  };

  const menuItems = (topic: Topic): MenuEntry[] => [
    { label: t("topics.healthBtn"), onClick: () => setHealth(topic) },
    { label: t("topics.editBtn"), onClick: () => setEditing(topic) },
    { label: t("topics.markAllRead"), onClick: () => markAllRead(topic) },
    { label: t("topics.deleteTopic"), danger: true, onClick: () => remove(topic) },
  ];

  const rows = overviews.data ?? [];

  return (
    <div className="topic-overview">
      <div className="topic-overview-head">
        <div>
          <h2 className="topic-overview-title">{t("topics.overviewTitle")}</h2>
          <div className="topic-overview-subtitle">
            {t("topics.overviewSubtitle", { count: rows.length })}
          </div>
        </div>
        <div className="topic-overview-head-actions">
          <div className="s-seg" role="group" aria-label={t("topics.overviewTitle")}>
            <button
              type="button"
              className={tab === "grid" ? "on" : ""}
              aria-pressed={tab === "grid"}
              onClick={() => setTab("grid")}
            >
              {t("topics.overviewTabGrid")}
            </button>
            <button
              type="button"
              className={tab === "axis" ? "on" : ""}
              aria-pressed={tab === "axis"}
              onClick={() => setTab("axis")}
            >
              {t("topics.overviewTabTimeline")}
            </button>
          </div>
          <button type="button" className="s-btn" disabled={rematching} onClick={rematchAll}>
            <Icon name="refresh" size={13} /> {t("topics.rematchAllBtn")}
          </button>
          <button type="button" className="s-btn primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={13} /> {t("topics.createNew")}
          </button>
        </div>
      </div>

      {/* A failed background refetch keeps the last rows (React Query v5), so
          the error must not live inside the container that is hidden when the
          board has rows — or the user sees stale data with no way to retry. */}
      {!overviews.isLoading && overviews.isError && tab === "axis" && (
        <div className="topic-overview-error" role="alert">
          <span>{t("articleList.loadError")}</span>
          <button
            type="button"
            className="empty-retry"
            onClick={() => void overviews.refetch()}
            disabled={overviews.isFetching}
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      {/* Loading / error / empty states live in the board's scroll area, so
          only a populated board is hidden behind the axis tab. */}
      <div className="topic-overview-scroll" hidden={tab === "axis" && rows.length > 0}>
        {overviews.isLoading && (
          <div className="topic-overview-skeleton">
            {[0, 1, 2, 3, 4].map((i) => (
              <div className="sk-art" key={i}>
                <div className="sk-line" style={{ width: "32%" }} />
                <div className="sk-line" style={{ width: "72%", height: 12 }} />
              </div>
            ))}
          </div>
        )}

        {!overviews.isLoading && overviews.isError && tab !== "axis" && (
          <div className="empty-state">
            <p>{t("articleList.loadError")}</p>
            <button
              type="button"
              className="empty-retry"
              onClick={() => void overviews.refetch()}
              disabled={overviews.isFetching}
            >
              {t("common.retry")}
            </button>
          </div>
        )}

        {!overviews.isLoading && !overviews.isError && rows.length === 0 && (
          <div className="empty-state">
            <p>{t("topics.overviewEmpty")}</p>
            <button type="button" className="s-btn primary" onClick={() => setCreating(true)}>
              {t("topics.createNew")}
            </button>
          </div>
        )}

        {rows.length > 0 && (
          <>
            <div className="topic-overview-cols" aria-hidden="true">
              <span>#</span>
              <span>{t("topics.sectionTitle")}</span>
              <span>{t("topics.colHeat14d")}</span>
              <span>{t("topics.colAttention")}</span>
              <span>{t("topics.colDelta")}</span>
              <span />
            </div>
            {rows.map((row, index) => (
              <div className="topic-overview-row" key={row.id}>
                <span className="topic-overview-index">
                  {String(index + 1).padStart(2, "0")}
                </span>

                <div className="topic-overview-main">
                  <div className="topic-overview-name">
                    <span
                      className="topic-dot"
                      style={{ background: TAG_PALETTE[row.color] }}
                    />
                    <span className="topic-overview-name-text">{row.name}</span>
                  </div>
                  {row.description && <p className="topic-overview-desc">{row.description}</p>}
                  <div className="topic-overview-stats">
                    {t("topics.overviewStats", {
                      total: row.articleCount,
                      unread: row.unreadCount,
                      milestones: row.milestoneCount,
                    })}
                  </div>
                </div>

                <TopicHeatStrip counts={row.dailyCounts14d} />

                <span className="topic-overview-attention">
                  {row.attentionScore.toFixed(1)}
                </span>

                <div className="topic-overview-delta">
                  {row.deltaPct == null ? (
                    <span className={row.recent3dCount > 0 ? "is-new" : "is-flat"}>
                      {row.recent3dCount > 0 ? t("topics.deltaRecent") : "—"}
                    </span>
                  ) : (
                    <span
                      className={
                        row.deltaPct > 0 ? "is-up" : row.deltaPct < 0 ? "is-down" : "is-flat"
                      }
                    >
                      {row.deltaPct > 0 ? "+" : ""}
                      {Math.round(row.deltaPct)}%
                    </span>
                  )}
                  <span className="topic-overview-delta-detail">
                    {t("topics.deltaDetail", {
                      today: row.todayCount,
                      recent: row.recent3dCount,
                      prev: row.prev3dCount,
                    })}
                  </span>
                </div>

                <div className="topic-overview-actions">
                  <button type="button" className="s-btn" onClick={() => enter(row)}>
                    {t("topics.enterTopic")} <Icon name="open" size={12} />
                  </button>
                  <button type="button" className="s-btn" onClick={() => togglePinned(row)}>
                    {row.pinned ? t("topics.unpinBriefing") : t("topics.pinBriefing")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("common.more")}
                    aria-label={t("common.more")}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setMenu({ x: rect.right - 168, y: rect.bottom + 4, topic: row });
                    }}
                  >
                    <Icon name="more" size={14} />
                  </button>
                </div>
              </div>
            ))}
          </>
        )}
      </div>

      {tab === "axis" && rows.length > 0 && (
        <TopicAxisView rows={rows} onEnter={enter} asOf={overviews.dataUpdatedAt || undefined} />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.topic)}
          onClose={() => setMenu(null)}
        />
      )}

      {(creating || editing) && (
        <TopicEditorDialog
          topic={editing}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            refresh();
          }}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {health && (
        <TopicHealthDialog
          topicId={health.id}
          topicName={health.name}
          onClose={() => setHealth(null)}
        />
      )}
    </div>
  );
}
