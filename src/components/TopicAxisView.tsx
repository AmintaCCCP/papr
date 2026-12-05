import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { TAG_PALETTE } from "../lib/tagColors";
import Icon from "./Icon";
import type { TopicOverview } from "../types";

interface Props {
  rows: TopicOverview[];
  onEnter: (topic: TopicOverview) => void;
  /** The board fetch's own timestamp (ms). The counts are a `[today-13..today]`
   *  UTC window computed when that query ran, so the axis must be anchored to
   *  the same day — `Date.now()` would drift a column across UTC midnight. */
  asOf?: number;
}

interface Selection {
  topicId: number;
  topicName: string;
  date: string;
}

/** P0-4 second tab: one cross-topic axis, 14 shared day columns per lane.
 *  Heat cells come from the board's dailyCounts14d (already fetched); a click
 *  opens that lane's day clues underneath and an article opens in the Reader. */
export default function TopicAxisView({ rows, onEnter, asOf }: Props) {
  const { t } = useTranslation();
  const openArticle = useUi((s) => s.openArticle);
  const [sel, setSel] = useState<Selection | null>(null);

  // Same UTC day ladder as the board's heat strip, so a cell means one date.
  const dates = useMemo(() => {
    const now = asOf ?? Date.now();
    return Array.from({ length: 14 }, (_, i) =>
      new Date(now - (13 - i) * 86_400_000).toISOString().slice(0, 10),
    );
  }, [asOf]);

  // Reuses the single-topic timeline cache key: pinning a milestone there
  // invalidates this panel too.
  const clues = useQuery({
    queryKey: ["topic-timeline", sel?.topicId, 14],
    queryFn: () => api.topicListTimeline(sel!.topicId, 14),
    enabled: sel != null,
  });
  const dayItems =
    clues.data?.find((d) => d.date === sel?.date)?.items ?? [];

  return (
    <div className="topic-axis">
      <div className="topic-axis-scroll">
        <div className="topic-axis-head" aria-hidden="true">
          <span />
          <div className="topic-axis-dates">
            {dates.map((d) => (
              <span key={d}>{d.slice(5)}</span>
            ))}
          </div>
        </div>
        {rows.map((row) => (
          <div className="topic-axis-row" key={row.id}>
            <button
              type="button"
              className="topic-axis-name"
              title={row.name}
              onClick={() => onEnter(row)}
            >
              <span className="topic-dot" style={{ background: TAG_PALETTE[row.color] }} />
              <span>{row.name}</span>
              {row.milestones14d.length > 0 && (
                <em title={t("topics.matchMilestone")}>
                  <Icon name="pin" size={10} /> {row.milestones14d.length}
                </em>
              )}
            </button>
            <div className="topic-axis-cells" role="group" aria-label={row.name}>
              {dates.map((date, i) => {
                const count = row.dailyCounts14d[i] ?? 0;
                const level = count === 0 ? "" : count <= 2 ? "l1" : count <= 5 ? "l2" : "l3";
                const milestones = row.milestones14d.filter((m) => m.date === date);
                const selected = sel?.topicId === row.id && sel.date === date;
                // The cell has no text content, so this is its accessible name.
                const label = `${date} · ${count}${
                  milestones.length > 0 ? ` · ${t("topics.matchMilestone")}` : ""
                }`;
                return (
                  <button
                    key={date}
                    type="button"
                    className={`topic-axis-cell ${level} ${selected ? "on" : ""}`}
                    aria-pressed={selected}
                    aria-label={label}
                    title={label}
                    onClick={() =>
                      setSel((s) =>
                        s?.topicId === row.id && s.date === date
                          ? null
                          : { topicId: row.id, topicName: row.name, date },
                      )
                    }
                  >
                    {milestones.length > 0 && (
                      <span
                        className={`topic-axis-dot ${selected ? "solid" : ""}`}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {sel && (
        <div className="topic-axis-clues">
          <div className="topic-axis-clues-head">
            <span>
              <strong>{sel.topicName}</strong> ·{" "}
              {t("topics.daySelectedBanner", { date: sel.date, count: dayItems.length })}
            </span>
            <button type="button" onClick={() => setSel(null)}>
              {t("topics.clearDayFilter")}
            </button>
          </div>
          {clues.isLoading && <div className="topic-preview-muted">{t("common.loading")}</div>}
          {!clues.isLoading && !clues.isError && dayItems.length === 0 && (
            <div className="topic-preview-muted">{t("topics.axisDayEmpty")}</div>
          )}
          {!clues.isLoading && clues.isError && (
            <div className="topic-preview-muted">
              {t("articleList.loadError")}{" "}
              <button
                type="button"
                className="empty-retry"
                onClick={() => void clues.refetch()}
                disabled={clues.isFetching}
              >
                {t("common.retry")}
              </button>
            </div>
          )}
          {dayItems.map((item) => (
            <button
              key={item.article.id}
              type="button"
              className="topic-axis-article"
              onClick={() => openArticle(item.article.id)}
            >
              <span>{item.article.title}</span>
              <span>{item.article.feedTitle}</span>
              {item.milestone && (
                <span className="is-milestone">
                  <Icon name="pin" size={10} /> {item.milestone.note || t("topics.matchMilestone")}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
