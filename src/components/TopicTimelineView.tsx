import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type Key,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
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

const FILTER_POPOVER_WIDTH = 316;
const FILTER_POPOVER_HEIGHT = 340;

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
  const [summarizing, setSummarizing] = useState(false);
  const [focusDate, setFocusDate] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<TimelineStatusFilter>("all");
  const [relevanceFilter, setRelevanceFilter] =
    useState<TimelineRelevanceFilter>("all");
  const [selectedSource, setSelectedSource] =
    useState<TimelineSourceFilter>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [markingRead, setMarkingRead] = useState(false);
  const [confirmBulkRead, setConfirmBulkRead] = useState(false);

  const filterPopoverId = useId();
  const filterPopoverTitleId = useId();
  const filterAnchorRef = useRef<HTMLButtonElement>(null);
  const filterPopRef = useRef<HTMLDivElement>(null);
  const closeFilterPopover = useCallback(() => {
    setFilterOpen(false);
  }, []);
  const closeFilterPopoverAndRestoreFocus = useCallback(() => {
    setFilterOpen(false);
    filterAnchorRef.current?.focus({ preventScroll: true });
  }, []);
  const filterPopPos = useAnchoredPopover({
    open: filterOpen,
    anchorRef: filterAnchorRef,
    popoverRef: filterPopRef,
    onClose: closeFilterPopover,
    fallbackWidth: FILTER_POPOVER_WIDTH,
    fallbackHeight: FILTER_POPOVER_HEIGHT,
  });

  useEffect(() => {
    if (filterOpen) {
      filterPopRef.current?.focus({ preventScroll: true });
    }
  }, [filterOpen]);

  // Reset per-topic filter selections when switching topics.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset on topic change
  useEffect(() => {
    setFocusDate(null);
    setStatusFilter("all");
    setRelevanceFilter("all");
    setSelectedSource(null);
    setFilterOpen(false);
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

  // Clear a stale source filter (e.g. after switching 30d -> 14d or refresh)
  // when that source no longer exists in the current window's segments.
  useEffect(() => {
    if (!timeline.data || selectedSource === null) return;
    const exists = filtered.sourceSegments.some(
      (s) => s.filterValue === selectedSource,
    );
    if (!exists) {
      setSelectedSource(null);
    }
  }, [timeline.data, selectedSource, filtered.sourceSegments]);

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

  const popoverFilterCount =
    (focusDate !== null ? 1 : 0) +
    (relevanceFilter === "high" ? 1 : 0) +
    (selectedSource !== null ? 1 : 0);

  // Show the slim active-filter strip only when secondary popover filters are
  // active, or when a status filter is active with visible unread items to clear.
  const showActiveStrip =
    popoverFilterCount > 0 ||
    (statusFilter !== "all" && filtered.visibleUnreadIds.length > 0);

  const toggleSourceFilter = (target: number | "other") => {
    setSelectedSource((prev) => (prev === target ? null : target));
  };

  const clearPopoverFilters = () => {
    setFocusDate(null);
    setRelevanceFilter("all");
    setSelectedSource(null);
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

  const selectedSourceName = useMemo(() => {
    if (selectedSource === null) return null;
    if (selectedSource === "other") return copy.sourceOther;
    return (
      filtered.sourceSegments.find((s) => s.feedId === selectedSource)
        ?.feedTitle ?? null
    );
  }, [selectedSource, filtered.sourceSegments, copy.sourceOther]);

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
    if (selectedSourceName) parts.push(selectedSourceName);
    parts.push(copy.activeCount(filtered.visibleCount));
    return `${copy.activeFilterPrefix}${parts.join(" · ")}`;
  }, [
    onlyDayFilterActive,
    focusDate,
    statusFilter,
    relevanceFilter,
    selectedSourceName,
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
      <div className="ttf-topbar-wrap">
        <div className="topic-timeline-bar">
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
                <span className="ttf-seg-label">{opt.label}</span>
                <span className="ttf-seg-count">{opt.count}</span>
              </button>
            ))}
          </div>

          <div className="topic-timeline-actions">
            {/* biome-ignore lint/a11y/useSemanticElements: compact period toggle */}
            <div
              className="ttf-days-seg"
              role="group"
              aria-label={copy.periodGroupAria}
            >
              <button
                type="button"
                className={`ttf-days-btn ${days === 14 ? "is-active" : ""}`}
                aria-pressed={days === 14}
                title={t("topics.days14")}
                aria-label={`${copy.daysShort14} — ${t("topics.days14")}`}
                onClick={() => onDaysChange(14)}
              >
                {copy.daysShort14}
              </button>
              <button
                type="button"
                className={`ttf-days-btn ${days === 30 ? "is-active" : ""}`}
                aria-pressed={days === 30}
                title={t("topics.days30")}
                aria-label={`${copy.daysShort30} — ${t("topics.days30")}`}
                onClick={() => onDaysChange(30)}
              >
                {copy.daysShort30}
              </button>
            </div>

            <button
              ref={filterAnchorRef}
              type="button"
              className={`ttf-icon-action ttf-filter-trigger ${filterOpen ? "is-open" : ""} ${
                popoverFilterCount > 0 ? "has-active" : ""
              }`}
              aria-haspopup="dialog"
              aria-expanded={filterOpen}
              aria-controls={filterOpen ? filterPopoverId : undefined}
              aria-label={
                popoverFilterCount > 0
                  ? copy.filterTriggerActiveAria(popoverFilterCount)
                  : copy.filterTriggerLabel
              }
              title={
                popoverFilterCount > 0
                  ? copy.filterTriggerActiveAria(popoverFilterCount)
                  : copy.filterTriggerLabel
              }
              disabled={
                !filterOpen &&
                popoverFilterCount === 0 &&
                (timeline.isLoading || timeline.isError || total === 0)
              }
              onClick={() => setFilterOpen((v) => !v)}
            >
              <svg
                aria-hidden="true"
                width={13}
                height={13}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 6h18M6 12h12M10 18h4" />
              </svg>
              <span className="ttf-action-label">
                {copy.filterTriggerLabel}
              </span>
              {popoverFilterCount > 0 && (
                <span className="ttf-filter-badge" aria-hidden="true">
                  {popoverFilterCount}
                </span>
              )}
            </button>

            <button
              type="button"
              className="ttf-icon-action ttf-summarize-btn"
              disabled={summarizing || total === 0}
              title={t("topics.summarize14d")}
              aria-label={t("topics.summarize14d")}
              onClick={summarize}
            >
              <Icon name="sparkle" size={13} />
              <span className="ttf-action-label ttf-summarize-label">
                {t("topics.summarize14d")}
              </span>
            </button>

            <TopicFeedExportPopover topicId={topicId} topicName={topicName} />
          </div>
        </div>
      </div>

      {filterOpen && (
        <div
          id={filterPopoverId}
          ref={filterPopRef}
          className="ttf-filter-popover"
          data-papr-overlay="popover"
          data-papr-overlay-id="topic-timeline-filter"
          role="dialog"
          aria-labelledby={filterPopoverTitleId}
          tabIndex={-1}
          style={{ left: filterPopPos.left, top: filterPopPos.top }}
        >
          <div className="ttf-pop-head">
            <span id={filterPopoverTitleId} className="ttf-pop-title">
              {copy.filterPopoverTitle}
            </span>
            <div className="ttf-pop-head-actions">
              {popoverFilterCount > 0 && (
                <button
                  type="button"
                  className="ttf-reset-link"
                  onClick={clearPopoverFilters}
                >
                  {copy.resetPopoverFilters}
                </button>
              )}
              <button
                type="button"
                className="ttf-pop-close"
                aria-label={t("common.close")}
                title={t("common.close")}
                onClick={closeFilterPopoverAndRestoreFocus}
              >
                <Icon name="x" size={13} />
              </button>
            </div>
          </div>

          <div className="ttf-pop-switch-row">
            <div className="ttf-pop-switch-copy">
              <span className="ttf-pop-section-label">
                {copy.highRelevanceLabel}
              </span>
              <span className="ttf-pop-count">
                {filtered.counts.highRelevance}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={relevanceFilter === "high"}
              aria-label={`${copy.highRelevanceLabel} — ${copy.highRelevanceTitle}`}
              title={copy.highRelevanceTitle}
              className="ttf-switch"
              onClick={() =>
                setRelevanceFilter((prev) => (prev === "high" ? "all" : "high"))
              }
            >
              <span className="ttf-switch-thumb" aria-hidden="true" />
            </button>
          </div>

          <div className="ttf-pop-section">
            <div className="ttf-pop-section-head">
              <span className="ttf-pop-section-label">
                {copy.dateSectionLabel}
              </span>
              {focusDate && (
                <button
                  type="button"
                  className="ttf-reset-link"
                  onClick={() => setFocusDate(null)}
                >
                  {focusDate} ×
                </button>
              )}
            </div>
            {/* biome-ignore lint/a11y/useSemanticElements: compact 14-day quick-select grid */}
            <div
              className="ttf-mini-daygrid"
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
                    aria-label={`${cell.date} · ${copy.activeCount(cell.count)}`}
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
                      <span
                        className="topic-daystrip-milestone"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {filtered.sourceSegments.length > 0 && (
            <div className="ttf-pop-section">
              <div className="ttf-pop-section-head">
                <span className="ttf-pop-section-label">
                  {copy.sourceDistToggle}
                </span>
                {selectedSource !== null && (
                  <button
                    type="button"
                    className="ttf-reset-link"
                    onClick={() => setSelectedSource(null)}
                  >
                    {copy.resetFilters}
                  </button>
                )}
              </div>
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
                      style={{
                        flexGrow: Math.max(seg.ratio, 1),
                        flexBasis: 0,
                      }}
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
        </div>
      )}

      {showActiveStrip && (
        <div
          className={`ttf-status-strip ${focusDate ? "topic-day-focus" : ""}`}
        >
          <div className="ttf-active-pills">
            {focusDate && (
              <button
                type="button"
                className="ttf-active-pill"
                aria-label={copy.removeFilterAria(focusDate)}
                onClick={() => setFocusDate(null)}
              >
                <span>{focusDate}</span>
                <span aria-hidden="true">×</span>
              </button>
            )}
            {relevanceFilter === "high" && (
              <button
                type="button"
                className="ttf-active-pill"
                aria-label={copy.removeFilterAria(copy.highRelevanceLabel)}
                onClick={() => setRelevanceFilter("all")}
              >
                <span>{copy.highRelevanceLabel}</span>
                <span aria-hidden="true">×</span>
              </button>
            )}
            {selectedSourceName && (
              <button
                type="button"
                className="ttf-active-pill"
                aria-label={copy.removeFilterAria(selectedSourceName)}
                onClick={() => setSelectedSource(null)}
              >
                <span className="ttf-active-pill-text">
                  {selectedSourceName}
                </span>
                <span aria-hidden="true">×</span>
              </button>
            )}
            <span
              className={
                popoverFilterCount === 0 ? "ttf-status-summary" : "sr-only"
              }
              title={popoverFilterCount === 0 ? activeFilterSummary : undefined}
              role="status"
            >
              {activeFilterSummary}
            </span>
            {filtersActive && (
              <button
                type="button"
                className="ttf-reset-link"
                onClick={clearAllFilters}
              >
                {copy.resetFilters}
              </button>
            )}
          </div>

          {filtered.visibleUnreadIds.length > 0 && (
            <div className="ttf-status-actions">
              {confirmBulkRead ? (
                <span className="ttf-bulk-confirm" role="alert">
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
                    size={12}
                    className="ttf-bulk-read-icon"
                  />
                  <span>
                    {markingRead
                      ? copy.markingFilteredRead
                      : copy.markFilteredRead(filtered.visibleUnreadIds.length)}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <EmergingTrendsSection onOpenArticle={openArticle} />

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
              {statusFilter === "milestone" && !hasMilestones
                ? t("topics.milestoneHintBanner")
                : focusDate &&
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
