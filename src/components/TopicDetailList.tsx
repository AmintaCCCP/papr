import { useInfiniteQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { relTime } from "../lib/feedMeta";
import { useUi } from "../store";
import type {
  TopicArticleRow,
  TopicArticleSort,
  TopicBriefingFilter,
  TopicEvidenceFilter,
} from "../types";
import Icon from "./Icon";

const PAGE = 60;

interface Props {
  topicId: number;
}

function Seg<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel?: string;
}) {
  return (
    <div className="s-seg" role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          className={value === o.value ? "on" : ""}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The topic detail list: §9.3 stats bar, two orthogonal filter groups, and a
 *  virtualized evidence list. Uses its own paged query so the filters and the
 *  briefing status come from the backend's real derivation. */
export default function TopicDetailList({ topicId }: Props) {
  const { t } = useTranslation();
  const selectedId = useUi((s) => s.selectedArticleId);
  const openArticle = useUi((s) => s.openArticle);
  const [evidence, setEvidence] = useState<TopicEvidenceFilter>("all");
  const [briefing, setBriefing] = useState<TopicBriefingFilter>("all");
  const [sortBy, setSortBy] = useState<TopicArticleSort>("score");
  const scrollRef = useRef<HTMLDivElement>(null);

  const page = useInfiniteQuery({
    queryKey: ["topic-articles", topicId, evidence, briefing, sortBy],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.topicListArticles(
        topicId,
        evidence,
        briefing,
        sortBy,
        PAGE,
        pageParam as number,
      ),
    getNextPageParam: (last, _all, lastParam) => {
      if (last.items.length === 0) return undefined;
      const next = (lastParam as number) + last.items.length;
      return next < last.totalFiltered ? next : undefined;
    },
  });

  const items: TopicArticleRow[] = page.data?.pages.flatMap((p) => p.items) ?? [];
  const stats = page.data?.pages[0]?.stats;

  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 112,
    overscan: 8,
  });

  const lastItem = virt.getVirtualItems().at(-1);
  useEffect(() => {
    if (!lastItem) return;
    if (
      lastItem.index >= items.length - 5 &&
      page.hasNextPage &&
      !page.isFetchingNextPage
    ) {
      void page.fetchNextPage();
    }
  }, [lastItem?.index, items.length, page.hasNextPage, page.isFetchingNextPage]);

  const pct =
    stats && stats.total > 0
      ? Math.round((stats.inBriefing / stats.total) * 100)
      : 0;

  const strongest = (row: TopicArticleRow) => {
    const score = Math.round(row.matchScore * 100);
    if (row.matchSource === "milestone") return t("topics.matchMilestone");
    if (row.matchSource === "vector" && row.matchScore < 0.65) {
      return t("topics.matchWeak", { pct: score });
    }
    if (row.matchSource === "vector") return t("topics.matchVector", { pct: score });
    return t("topics.matchTag", { pct: score });
  };

  return (
    <div className="topic-detail">
      {stats && (
        <div className="topic-detail-stats">
          <span>{t("topics.statTotal", { count: stats.total })}</span>
          <span>·</span>
          <span>{t("topics.statInBriefing", { count: stats.inBriefing, pct })}</span>
          <span>·</span>
          <span>{t("topics.statNotInBriefing", { count: stats.notInBriefing })}</span>
          <span>·</span>
          <span>{t("topics.statWeak", { count: stats.weak })}</span>
        </div>
      )}
      <div className="topic-filter-bar">
        <Seg
          value={evidence}
          onChange={setEvidence}
          ariaLabel={t("topics.evidenceFilterLabel")}
          options={[
            { value: "all", label: t("topics.evidenceAll") },
            { value: "tag", label: t("topics.evidenceTag") },
            { value: "weak", label: t("topics.evidenceWeak") },
            { value: "unread", label: t("topics.evidenceUnread") },
          ]}
        />
        <Seg
          value={briefing}
          onChange={setBriefing}
          ariaLabel={t("topics.briefingFilterLabel")}
          options={[
            { value: "all", label: t("topics.briefingAll") },
            { value: "in_briefing", label: t("topics.briefingIn") },
            { value: "not_in_briefing", label: t("topics.briefingNotIn") },
          ]}
        />
        <button
          className="topic-sort-toggle"
          onClick={() => setSortBy((s) => (s === "score" ? "newest" : "score"))}
          title={t("topics.sortToggleTitle")}
        >
          <Icon name={sortBy === "score" ? "sparkle" : "clock"} size={12} />
          {sortBy === "score" ? t("topics.sortScore") : t("topics.sortNewest")}
        </button>
      </div>

      <div className="list-scroll" ref={scrollRef}>
        {page.isLoading && (
          <div>
            {Array.from({ length: 6 }).map((_, i) => (
              <div className="sk-art" key={i}>
                <div className="sk-line" style={{ width: "40%" }} />
                <div className="sk-line" style={{ width: "92%", height: 12 }} />
              </div>
            ))}
          </div>
        )}

        {!page.isLoading && page.isError && (
          <div className="empty" style={{ height: 200 }}>
            <div className="glyph">
              <Icon name="alert" size={22} />
            </div>
            <div>{t("articleList.loadError")}</div>
            <button
              className="empty-retry"
              onClick={() => page.refetch()}
              disabled={page.isFetching}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}

        {!page.isLoading && !page.isError && items.length === 0 && (
          <div className="empty" style={{ height: 200 }}>
            <div className="glyph">
              <Icon name="list" size={22} />
            </div>
            <div>{t("topics.detailEmpty")}</div>
          </div>
        )}

        {items.length > 0 && (
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((vi) => {
              const row = items[vi.index];
              const a = row.article;
              const ev = row.evidenceTags;
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={virt.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <div
                    className={`art ${selectedId === a.id ? "active" : ""} ${
                      a.isRead ? "read" : ""
                    }`}
                    role="option"
                    aria-selected={selectedId === a.id}
                    onClick={() => openArticle(a.id)}
                  >
                    <div className="art-head">
                      {!a.isRead && <span className="art-dot" />}
                      <span className="art-feed">{a.feedTitle}</span>
                      <span className="art-sep">·</span>
                      <span className="art-time">{relTime(a.publishedAt)}</span>
                    </div>
                    <div className="art-title-row">
                      <h3 className="art-title">{a.title}</h3>
                    </div>
                    <div className="topic-evidence-row">
                      {ev.slice(0, 3).map((tag) => (
                        <span
                          key={tag.tagNorm}
                          className={`tag ${tag.isSeed ? "seed" : ""}`}
                        >
                          #{tag.tagDisplay}
                        </span>
                      ))}
                      {ev.length > 3 && (
                        <span className="topic-evidence-more">+{ev.length - 3}</span>
                      )}
                      <span
                        className={`topic-strongest ${
                          row.matchSource === "vector" && row.matchScore < 0.65
                            ? "is-weak"
                            : row.matchSource === "vector"
                              ? "is-vector"
                              : row.matchSource === "milestone"
                                ? "is-milestone"
                                : "is-tag"
                        }`}
                      >
                        {strongest(row)}
                      </span>
                      <span
                        className={`topic-briefing-badge ${
                          row.inBriefing ? "in" : ""
                        }`}
                      >
                        {row.inBriefing
                          ? t("topics.badgeInBriefing")
                          : t("topics.badgeNotInBriefing")}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div style={{ height: 40 }} />
      </div>
    </div>
  );
}
