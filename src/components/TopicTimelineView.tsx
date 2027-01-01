import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type Key,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useRevealSelected } from "../hooks/useRevealSelected";
import {
  BULK_READ_CONFIRM_THRESHOLD,
  filterTopicTimeline,
  hasActiveTimelineFilters,
  type TimelineRelevanceFilter,
  type TimelineSourceFilter,
  type TimelineStatusFilter,
} from "../lib/topicTimelineFilter";
import { getTopicTimelineFilterCopy } from "../lib/topicTimelineFilterI18n";
import { useUi } from "../store";
import { reportError, toast } from "../toast";
import type { TopicTimelineItem } from "../types";
import EmergingTrendsSection from "./EmergingTrendsSection";
import Icon from "./Icon";
import { Segmented } from "./SettingsControls";
import TopicFeedExportPopover from "./TopicFeedExportPopover";
import "./TopicTimelineFilterBar.css";

interface Props {
  topicId: number;
  topicName: string;
  days: 14 | 30;
  onDaysChange: (days: 14 | 30) => void;
  onOpenArticle: (id: number) => void;
  /** Row to render as selected; the reader can already be open on a hit. */
  selectedArticleId?: number | null;
}

const HINT_KEY = "topicTimelineHintDismissed";
const SOURCE_DIST_EXPANDED_KEY = "papr.topicTimeline.sourceDistExpanded";

function readStoredBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/** A lane can match thousands of articles over the window, so the view is one
 *  flat virtualized list: day headers and rows in a single indexed array. */
type Row =
  | { kind: "day"; key: string; date: string; unreadCount: number }
  | { kind: "item"; key: string; item: TopicTimelineItem };

const DAY_ROW_HEIGHT = 36;
const ITEM_ROW_HEIGHT = 64;

interface RowProps {
  item: TopicTimelineItem;
  active: boolean;
  editing: boolean;
  milestoneBadgeLabel: string;
  /** Empty for every row but the one whose pin editor is open, so the draft
   *  text cannot invalidate the memo on the other rows. */
  noteDraft: string;
  onOpen: (id: number) => void;
  onStartPin: (item: TopicTimelineItem) => void;
  onUnpin: (item: TopicTimelineItem) => void;
  onSavePin: (item: TopicTimelineItem) => void;
  onCancelPin: () => void;
  onNoteChange: (value: string) => void;
  /** Focus bookkeeping: which row's open button holds focus, so the list can
   *  put focus on a neighbour when this row is unmounted. */
  onFocusArticle: (id: number | null) => void;
  onBlurOpen: () => void;
}

const TimelineRow = memo(function TimelineRow({
  item,
  active,
  editing,
  milestoneBadgeLabel,
  noteDraft,
  onOpen,
  onStartPin,
  onUnpin,
  onSavePin,
  onCancelPin,
  onNoteChange,
  onFocusArticle,
  onBlurOpen,
}: RowProps) {
  const { t } = useTranslation();
  const article = item.article;
  const pinned = item.milestone != null;
  const scorePct = Math.round(item.matchScore * 100);
  return (
    <div
      className={`topic-timeline-item ${pinned ? "is-milestone" : ""} ${
        article.isRead ? "is-read" : ""
      } ${active ? "active" : ""}`}
    >
      <div className="topic-timeline-head">
        <button
          type="button"
          className="topic-timeline-row"
          title={article.title}
          onClick={() => onOpen(article.id)}
          onFocus={() => onFocusArticle(article.id)}
          onBlur={onBlurOpen}
        >
          {pinned && (
            <span className="ttf-milestone-banner">
              <span className="ttf-milestone-label">
                {!article.isRead && (
                  <span className="ttf-unread-dot" aria-hidden="true" />
                )}
                <Icon name="pin" size={11} />
                <span>{milestoneBadgeLabel}</span>
              </span>
              <span className="ttf-milestone-score">{scorePct}%</span>
            </span>
          )}
          <span className="ttf-title-line">
            {!pinned && !article.isRead && (
              <span className="ttf-unread-dot" aria-hidden="true" />
            )}
            <span className="topic-timeline-title">{article.title}</span>
          </span>
          <span className="topic-timeline-meta">
            <span className="ttf-meta-feed">{article.feedTitle}</span>
            <span className="ttf-meta-sep" aria-hidden="true">
              ·
            </span>
            <span className={`topic-match-source source-${item.matchSource}`}>
              {scorePct}%{item.matchedTag ? ` · #${item.matchedTag}` : ""}
            </span>
          </span>
        </button>
        <button
          type="button"
          className={`topic-pin-btn icon-btn-sm ${pinned ? "is-pinned" : ""}`}
          aria-pressed={pinned}
          title={pinned ? t("topics.unpinMilestone") : t("topics.pinMilestone")}
          aria-label={
            pinned ? t("topics.unpinMilestone") : t("topics.pinMilestone")
          }
          onClick={() => (pinned ? onUnpin(item) : onStartPin(item))}
        >
          <Icon name="pin" size={12} />
        </button>
      </div>
      {pinned && item.milestone?.note && (
        <p className="topic-milestone-note">{item.milestone.note}</p>
      )}

      {editing && (
        <div className="topic-milestone-editor">
          <input
            // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
            autoFocus
            aria-label={t("topics.milestoneNotePlaceholder")}
            value={noteDraft}
            maxLength={100}
            placeholder={t("topics.milestoneNotePlaceholder")}
            onChange={(e) => onNoteChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSavePin(item);
              }
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                onCancelPin();
              }
            }}
          />
          <button
            type="button"
            className="s-btn"
            onClick={() => onSavePin(item)}
          >
            {t("common.save")}
          </button>
        </div>
      )}
    </div>
  );
});

/** Day-grouped timeline of a topic's matched articles, with user-pinned
 *  milestone cards, multi-dimensional focus filters, source distribution bar,
 *  filtered batch mark-as-read, and a one-click 14-day AI summary handoff. */
export default function TopicTimelineView({
  topicId,
  topicName,
  days,
  onDaysChange,
  onOpenArticle,
  selectedArticleId,
}: Props) {
  const { t, i18n } = useTranslation();
  const copy = useMemo(
    () => getTopicTimelineFilterCopy(i18n.language),
    [i18n.language],
  );
  const qc = useQueryClient();
  const setAiPendingPrompt = useUi((s) => s.setAiPendingPrompt);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const setTopicDetailItems = useUi((s) => s.setTopicDetailItems);
  const [pinningArticleId, setPinningArticleId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  // Which open of the editor a save belongs to. An article id reused by a
  // reopened editor would let an old save clear the new session's draft.
  const editSessionRef = useRef(0);
  // Bumped on every keystroke: a save only clears the draft it still matches.
  const draftVersionRef = useRef(0);
  const [hintDismissed, setHintDismissed] = useState(() =>
    readStoredBool(HINT_KEY),
  );
  const [summarizing, setSummarizing] = useState(false);
  const [focusDate, setFocusDate] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<TimelineStatusFilter>("all");
  const [relevanceFilter, setRelevanceFilter] =
    useState<TimelineRelevanceFilter>("all");
  const [selectedSource, setSelectedSource] =
    useState<TimelineSourceFilter>(null);
  const [distExpanded, setDistExpanded] = useState(() =>
    readStoredBool(SOURCE_DIST_EXPANDED_KEY),
  );
  const [markingRead, setMarkingRead] = useState(false);
  const [confirmBulkRead, setConfirmBulkRead] = useState(false);

  // Reset per-topic filter selections when switching topics.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset on topic change
  useEffect(() => {
    setFocusDate(null);
    setStatusFilter("all");
    setRelevanceFilter("all");
    setSelectedSource(null);
    setConfirmBulkRead(false);
  }, [topicId]);

  const timeline = useQuery({
    queryKey: ["topic-timeline", topicId, days],
    queryFn: () => api.topicListTimeline(topicId, days),
  });

  // The strip is always the last 14 calendar days, even in the 30-day list
  // window: it is the focus control, not the list itself.
  const strip = useMemo(() => {
    const byDate = new Map<string, { count: number; milestone: boolean }>();
    for (const day of timeline.data ?? []) {
      const entry = byDate.get(day.date) ?? { count: 0, milestone: false };
      entry.count += day.items.length;
      entry.milestone ||= day.items.some((i) => i.milestone != null);
      byDate.set(day.date, entry);
    }
    const now = Date.now();
    return Array.from({ length: 14 }, (_, i) => {
      const date = new Date(now - (13 - i) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const entry = byDate.get(date);
      return {
        date,
        count: entry?.count ?? 0,
        milestone: entry?.milestone ?? false,
      };
    });
  }, [timeline.data]);
  const todayDate = new Date().toISOString().slice(0, 10);

  const filterState = useMemo(
    () => ({ focusDate, statusFilter, relevanceFilter, selectedSource }),
    [focusDate, statusFilter, relevanceFilter, selectedSource],
  );
  const filtersActive = hasActiveTimelineFilters(filterState);

  const filtered = useMemo(
    () => filterTopicTimeline(timeline.data ?? [], filterState),
    [timeline.data, filterState],
  );

  // Cancel any pending bulk-read confirmation when the visible target set changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset confirmation when filter criteria or target count change
  useEffect(() => {
    setConfirmBulkRead(false);
  }, [
    focusDate,
    statusFilter,
    relevanceFilter,
    selectedSource,
    filtered.visibleUnreadIds.length,
  ]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const day of filtered.days) {
      out.push({
        kind: "day",
        key: `day-${day.date}`,
        date: day.date,
        unreadCount: day.unreadCount,
      });
      for (const item of day.items) {
        out.push({ kind: "item", key: `item-${item.article.id}`, item });
      }
    }
    return out;
  }, [filtered.days]);

  const total = filtered.counts.total;
  const hasMilestones = filtered.counts.milestone > 0;

  const toggleDistExpanded = () => {
    setDistExpanded((prev) => {
      const next = !prev;
      writeStoredBool(SOURCE_DIST_EXPANDED_KEY, next);
      return next;
    });
  };

  const toggleSourceFilter = (target: number | "other") => {
    setSelectedSource((prev) => (prev === target ? null : target));
  };

  const clearAllFilters = () => {
    setFocusDate(null);
    setStatusFilter("all");
    setRelevanceFilter("all");
    setSelectedSource(null);
    setConfirmBulkRead(false);
  };

  const runBulkMarkRead = async () => {
    const ids = filtered.visibleUnreadIds;
    if (markingRead || ids.length === 0) return;
    setMarkingRead(true);
    try {
      await api.markArticlesRead(ids, true);
      setConfirmBulkRead(false);
      toast.show(copy.markedReadToast(ids.length));
      void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
      void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
      void qc.invalidateQueries({ queryKey: ["topics"] });
      void qc.invalidateQueries({ queryKey: ["smart-counts"] });
    } catch (e) {
      reportError(e);
    } finally {
      setMarkingRead(false);
    }
  };

  const handleBulkReadClick = () => {
    const count = filtered.visibleUnreadIds.length;
    if (markingRead || count === 0) return;
    if (count >= BULK_READ_CONFIRM_THRESHOLD && !confirmBulkRead) {
      setConfirmBulkRead(true);
      return;
    }
    void runBulkMarkRead();
  };

  const onlyDayFilterActive =
    focusDate !== null &&
    statusFilter === "all" &&
    relevanceFilter === "all" &&
    selectedSource === null;

  const activeFilterSummary = useMemo(() => {
    if (onlyDayFilterActive && focusDate) {
      return t("topics.daySelectedBanner", {
        date: focusDate,
        count: filtered.visibleCount,
      });
    }
    const parts: string[] = [];
    if (focusDate) parts.push(focusDate);
    if (statusFilter === "unread") parts.push(copy.statusUnread);
    if (statusFilter === "milestone") parts.push(copy.statusMilestone);
    if (relevanceFilter === "high") parts.push(copy.highRelevanceLabel);
    if (selectedSource !== null) {
      if (selectedSource === "other") {
        parts.push(copy.sourceOther);
      } else {
        const seg = filtered.sourceSegments.find(
          (s) => s.feedId === selectedSource,
        );
        if (seg) parts.push(seg.feedTitle);
      }
    }
    parts.push(copy.activeCount(filtered.visibleCount));
    return `${copy.activeFilterPrefix}${parts.join(" · ")}`;
  }, [
    onlyDayFilterActive,
    focusDate,
    statusFilter,
    relevanceFilter,
    selectedSource,
    filtered.sourceSegments,
    filtered.visibleCount,
    copy,
    t,
  ]);

  // Callbacks handed to memoized rows must not change identity when this
  // component re-renders (a keystroke in the note editor, a pin, a hint
  // dismissal) or every mounted row re-renders with it.
  const openRef = useRef(onOpenArticle);
  openRef.current = onOpenArticle;
  const openArticle = useCallback((id: number) => openRef.current(id), []);

  const draftRef = useRef(noteDraft);
  draftRef.current = noteDraft;

  const onFocusArticle = useCallback((id: number | null) => {
    focusedArticleRef.current = id;
  }, []);

  // The row button loses focus on every unmount, including the virtualizer's
  // own scroll-driven unmount. Forgetting it here would defeat the restore
  // below, so only clear when focus moved to something still in the document.
  const onBlurOpen = useCallback(() => {
    const next = document.activeElement;
    if (next && next !== document.body) focusedArticleRef.current = null;
  }, []);

  // Scrolling the focused row out of the window unmounts the focused button,
  // and focus would silently fall to <body> — Tab then restarts from the top
  // of the document. After each window change, if focus was lost, put it on the
  // mounted row nearest the one it came from.
  useEffect(() => {
    const lost = focusedArticleRef.current;
    if (lost == null) return;
    const root = scrollRef.current;
    if (!root) return;
    if (root.contains(document.activeElement)) return;
    // Focus left the list for a real target elsewhere (a dialog, the reader):
    // only step in when it fell to nowhere.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const lostIdx = rows.findIndex(
      (r) => r.kind === "item" && r.item.article.id === lost,
    );
    if (lostIdx < 0) return;
    let best: HTMLElement | null = null;
    let bestDist = Infinity;
    root.querySelectorAll<HTMLElement>(".topic-timeline-row").forEach((b) => {
      const wrap = b.closest<HTMLElement>("[data-index]");
      const idx = Number(wrap?.dataset.index ?? -1);
      if (idx < 0) return;
      const dist = Math.abs(idx - lostIdx);
      if (dist < bestDist) {
        bestDist = dist;
        best = b;
      }
    });
    (best as HTMLElement | null)?.focus?.({ preventScroll: true });
  });

  const startPin = useCallback((item: TopicTimelineItem) => {
    editSessionRef.current += 1;
    draftVersionRef.current += 1;
    setPinningArticleId(item.article.id);
    setNoteDraft(item.milestone?.note ?? "");
  }, []);

  const cancelPin = useCallback(() => {
    // Cancel invalidates the session too: a save still in flight must not
    // clear the next draft.
    editSessionRef.current += 1;
    setPinningArticleId(null);
  }, []);

  const onNoteChange = useCallback((value: string) => {
    draftVersionRef.current += 1;
    setNoteDraft(value);
  }, []);

  const savePin = useCallback(
    async (item: TopicTimelineItem) => {
      const target = item.article.id;
      const session = editSessionRef.current;
      const version = draftVersionRef.current;
      try {
        await api.topicPinMilestone(topicId, target, draftRef.current.trim());
        // Only the editor session that started this save may be cleared, and
        // only while its draft still holds the saved text; a keystroke typed
        // while the request ran stays.
        if (
          editSessionRef.current === session &&
          draftVersionRef.current === version
        ) {
          editSessionRef.current = 0;
          setPinningArticleId(null);
          setNoteDraft("");
        }
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      } catch (e) {
        reportError(e);
      }
    },
    [topicId, qc],
  );

  const unpin = useCallback(
    async (item: TopicTimelineItem) => {
      try {
        await api.topicUnpinMilestone(topicId, item.article.id);
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      } catch (e) {
        reportError(e);
      }
    },
    [topicId, qc],
  );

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
    writeStoredBool(HINT_KEY, true);
    setHintDismissed(true);
  };

  // The row whose button currently holds focus, so unmounting it (scroll,
  // focus mode) can hand focus to its nearest mounted neighbour instead of
  // dropping it to <body>.
  const focusedArticleRef = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    // Only the window in view is mounted; rows are measured once so two-line
    // titles keep the scrollbar honest.
    estimateSize: (i) =>
      rows[i]?.kind === "day" ? DAY_ROW_HEIGHT : ITEM_ROW_HEIGHT,
    overscan: 10,
    getItemKey: (i) => rows[i]?.key ?? i,
  });

  // Switching window, lane, or filters starts a fresh list; reset scroll offset.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scroll reset on view/filter change
  useEffect(() => {
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [topicId, days, focusDate, statusFilter, relevanceFilter, selectedSource]);

  const selectedIndex = useMemo(
    () =>
      rows.findIndex(
        (r) => r.kind === "item" && r.item.article.id === selectedArticleId,
      ),
    [rows, selectedArticleId],
  );
  useRevealSelected(
    scrollRef,
    selectedArticleId,
    selectedIndex,
    virt.getTotalSize(),
    virt.scrollToIndex,
  );

  // The visible articles in display order, published so J/K walks the timeline
  // instead of the hidden generic list (currentList.ts falls back to it when
  // this is null). Cleared on unmount like TopicDetailList does.
  useEffect(() => {
    setTopicDetailItems(
      rows.flatMap((r) => (r.kind === "item" ? [r.item.article] : [])),
    );
  }, [rows, setTopicDetailItems]);
  useEffect(() => () => setTopicDetailItems(null), [setTopicDetailItems]);

  // The window is empty until the scroll container has been measured (the
  // first frame, and any environment without layout such as jsdom). Render a
  // first page at the estimated offsets so the list is never blank.
  const measured = virt.getVirtualItems();
  let renderItems: { index: number; start: number; key: Key }[];
  if (measured.length > 0) {
    renderItems = measured.map((vi) => ({
      index: vi.index,
      start: vi.start,
      key: vi.key,
    }));
  } else {
    let offset = 0;
    renderItems = rows.slice(0, 24).map((row, index) => {
      const start = offset;
      offset += row.kind === "day" ? DAY_ROW_HEIGHT : ITEM_ROW_HEIGHT;
      return { index, start, key: row.key };
    });
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className="topic-timeline"
      role="region"
      aria-label={t("topics.viewTimeline")}
    >
      <div className="topic-timeline-bar">
        <Segmented<14 | 30>
          value={days}
          aria-label={t("topics.dayStripLabel")}
          options={[
            { value: 14, label: t("topics.days14") },
            { value: 30, label: t("topics.days30") },
          ]}
          onChange={onDaysChange}
        />
        <div className="topic-timeline-actions">
          <TopicFeedExportPopover topicId={topicId} topicName={topicName} />
          <button
            type="button"
            className="s-btn primary topic-summarize-btn"
            disabled={summarizing || total === 0}
            onClick={summarize}
          >
            ✦ {t("topics.summarize14d")}
          </button>
        </div>
      </div>

      <EmergingTrendsSection onOpenArticle={openArticle} />

      {!timeline.isLoading && !timeline.isError && (
        // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
        <div
          className="topic-daystrip"
          role="group"
          aria-label={t("topics.dayStripLabel")}
        >
          {strip.map((cell, i) => {
            const level =
              cell.count === 0
                ? ""
                : cell.count <= 2
                  ? "l1"
                  : cell.count <= 5
                    ? "l2"
                    : "l3";
            // Fourteen `MM-DD` labels cannot fit a 388px column, so the month
            // is spelled out only on the first cell and when it changes.
            const newMonth =
              i === 0 ||
              cell.date.slice(5, 7) !== strip[i - 1].date.slice(5, 7);
            const isToday = cell.date === todayDate;
            return (
              <button
                key={cell.date}
                type="button"
                className={`topic-daystrip-cell ${level === "" ? "is-empty" : level} ${
                  focusDate === cell.date ? "on" : ""
                } ${isToday ? "is-today" : ""}`}
                aria-pressed={focusDate === cell.date}
                title={`${cell.date} · ${cell.count}`}
                onClick={() =>
                  setFocusDate((d) => (d === cell.date ? null : cell.date))
                }
              >
                <span className="topic-daystrip-date">
                  {newMonth ? cell.date.slice(5) : cell.date.slice(8)}
                </span>
                <span className="topic-daystrip-count">{cell.count}</span>
                {cell.milestone && (
                  <span className="topic-daystrip-milestone" />
                )}
              </button>
            );
          })}
        </div>
      )}

      {!timeline.isLoading && !timeline.isError && total > 0 && (
        <section className="ttf-bar" aria-label={copy.filterBarAria}>
          <div className="ttf-row">
            {/* biome-ignore lint/a11y/useSemanticElements: compact segmented button group */}
            <div
              className="ttf-seg"
              role="group"
              aria-label={copy.statusGroupAria}
            >
              {(
                [
                  {
                    value: "all" as const,
                    label: copy.statusAll,
                    count: filtered.counts.total,
                  },
                  {
                    value: "unread" as const,
                    label: copy.statusUnread,
                    count: filtered.counts.unread,
                  },
                  {
                    value: "milestone" as const,
                    label: copy.statusMilestone,
                    count: filtered.counts.milestone,
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`ttf-seg-btn ${statusFilter === opt.value ? "is-active" : ""}`}
                  aria-pressed={statusFilter === opt.value}
                  onClick={() => setStatusFilter(opt.value)}
                >
                  <span>{opt.label}</span>
                  <span className="ttf-seg-count">{opt.count}</span>
                </button>
              ))}
            </div>

            <div className="ttf-controls">
              <button
                type="button"
                className={`ttf-toggle-btn ${relevanceFilter === "high" ? "is-active" : ""}`}
                aria-pressed={relevanceFilter === "high"}
                title={copy.highRelevanceTitle}
                onClick={() =>
                  setRelevanceFilter((prev) =>
                    prev === "high" ? "all" : "high",
                  )
                }
              >
                {copy.highRelevanceLabel}
              </button>
              {filtered.sourceSegments.length > 0 && (
                <button
                  type="button"
                  className={`ttf-dist-toggle ${distExpanded ? "is-open" : ""}`}
                  aria-expanded={distExpanded}
                  onClick={toggleDistExpanded}
                >
                  <span>{copy.sourceDistToggle}</span>
                  <span className="ttf-dist-caret" aria-hidden="true">
                    ▾
                  </span>
                </button>
              )}
            </div>
          </div>

          {distExpanded && filtered.sourceSegments.length > 0 && (
            <div className="ttf-dist-panel">
              {/* biome-ignore lint/a11y/useSemanticElements: segmented source distribution bar */}
              <div
                className="ttf-dist-track"
                role="group"
                aria-label={copy.sourceDistBarAria}
              >
                {filtered.sourceSegments.map((seg) => {
                  const name = seg.isOther ? copy.sourceOther : seg.feedTitle;
                  const isSelected = selectedSource === seg.filterValue;
                  const isDimmed = selectedSource !== null && !isSelected;
                  const tip = copy.sourceTooltip(name, seg.count, seg.ratio);
                  return (
                    <button
                      key={seg.key}
                      type="button"
                      className={`ttf-dist-seg ttf-seg-slot-${seg.colorSlot} ${
                        isSelected ? "is-selected" : ""
                      } ${isDimmed ? "is-dimmed" : ""}`}
                      style={{ flexGrow: Math.max(seg.ratio, 1), flexBasis: 0 }}
                      title={tip}
                      aria-label={tip}
                      aria-pressed={isSelected}
                      onClick={() => toggleSourceFilter(seg.filterValue)}
                    />
                  );
                })}
              </div>

              <div className="ttf-source-pills">
                {filtered.sourceSegments.map((seg) => {
                  const name = seg.isOther ? copy.sourceOther : seg.feedTitle;
                  const isSelected = selectedSource === seg.filterValue;
                  return (
                    <button
                      key={seg.key}
                      type="button"
                      className={`ttf-source-pill ${isSelected ? "is-active" : ""}`}
                      aria-pressed={isSelected}
                      title={copy.sourceTooltip(name, seg.count, seg.ratio)}
                      onClick={() => toggleSourceFilter(seg.filterValue)}
                    >
                      <span
                        className={`ttf-source-dot ttf-seg-slot-${seg.colorSlot}`}
                        aria-hidden="true"
                      />
                      <span className="ttf-source-name">{name}</span>
                      <span className="ttf-source-meta">
                        {seg.ratio}% ({seg.count})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {filtersActive && (
        <div
          className={`ttf-status-strip ${focusDate ? "topic-day-focus" : ""}`}
        >
          <span
            className="ttf-status-summary"
            title={activeFilterSummary}
            role="status"
          >
            {activeFilterSummary}
          </span>
          <div className="ttf-status-actions">
            <button
              type="button"
              className="ttf-reset-link"
              onClick={clearAllFilters}
            >
              {copy.resetFilters}
            </button>
            {filtered.visibleUnreadIds.length > 0 &&
              (confirmBulkRead ? (
                <span className="ttf-bulk-confirm">
                  <span>
                    {copy.confirmMarkReadPrompt(
                      filtered.visibleUnreadIds.length,
                    )}
                  </span>
                  <button
                    type="button"
                    className="ttf-bulk-confirm-yes"
                    disabled={markingRead}
                    onClick={() => void runBulkMarkRead()}
                  >
                    {markingRead
                      ? copy.markingFilteredRead
                      : copy.confirmMarkReadYes}
                  </button>
                  <button
                    type="button"
                    className="ttf-reset-link"
                    disabled={markingRead}
                    onClick={() => setConfirmBulkRead(false)}
                  >
                    {copy.confirmMarkReadCancel}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="ttf-bulk-read-btn"
                  disabled={markingRead}
                  onClick={handleBulkReadClick}
                >
                  <Icon
                    name="check-all"
                    size={13}
                    className="ttf-bulk-read-icon"
                  />
                  <span>
                    {markingRead
                      ? copy.markingFilteredRead
                      : copy.markFilteredRead(filtered.visibleUnreadIds.length)}
                  </span>
                </button>
              ))}
          </div>
        </div>
      )}

      {!hintDismissed && !hasMilestones && total > 0 && (
        <div className="topic-timeline-hint" role="status">
          <span>{t("topics.milestoneHintBanner")}</span>
          <button
            type="button"
            onClick={dismissHint}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            ×
          </button>
        </div>
      )}

      {timeline.isLoading && (
        <div className="topic-preview-muted">{t("common.loading")}</div>
      )}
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
      {!timeline.isLoading &&
        !timeline.isError &&
        total > 0 &&
        rows.length === 0 && (
          <div className="empty-state topic-timeline-empty">
            <p>
              {focusDate &&
              statusFilter === "all" &&
              relevanceFilter === "all" &&
              selectedSource === null
                ? t("topics.dayFocusEmpty")
                : copy.filteredEmptyTitle}
            </p>
            {filtersActive && (
              <button
                type="button"
                className="s-btn ttf-empty-clear-btn"
                onClick={clearAllFilters}
              >
                {copy.clearFiltersBtn}
              </button>
            )}
          </div>
        )}

      {rows.length > 0 && (
        <div className="topic-timeline-scroll" ref={scrollRef}>
          <div
            style={{
              height: virt.getTotalSize(),
              position: "relative",
              width: "100%",
            }}
          >
            {renderItems.map((vi) => {
              const row = rows[vi.index];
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
                  {row.kind === "day" ? (
                    <h3 className="topic-timeline-date">
                      <span>{row.date}</span>
                      <span className="ttf-day-unread">
                        {row.unreadCount > 0
                          ? copy.dayUnreadCount(row.unreadCount)
                          : copy.dayAllRead}
                      </span>
                    </h3>
                  ) : (
                    <TimelineRow
                      item={row.item}
                      active={selectedArticleId === row.item.article.id}
                      editing={pinningArticleId === row.item.article.id}
                      milestoneBadgeLabel={copy.milestoneBadge}
                      noteDraft={
                        pinningArticleId === row.item.article.id
                          ? noteDraft
                          : ""
                      }
                      onOpen={openArticle}
                      onStartPin={startPin}
                      onUnpin={unpin}
                      onSavePin={savePin}
                      onCancelPin={cancelPin}
                      onNoteChange={onNoteChange}
                      onFocusArticle={onFocusArticle}
                      onBlurOpen={onBlurOpen}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
