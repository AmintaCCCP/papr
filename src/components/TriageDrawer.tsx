// The Anti-FOMO safety net: a collapsible bottom drawer listing every article
// the model scored low. Nothing in it is hidden or deleted; reading it is
// optional, and the only destructive action (mark read) runs only on a
// deliberate click and is wrapped in the global 6-second undo window (PRD
// In-Scope 3). There is intentionally no extra confirm dialog.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { pushTriageDrawerEmptyToast } from "../hooks/useTriageDrawerShortcut";
import { isComposingKey } from "../lib/ime";
import { hasActiveOverlay } from "../lib/overlay";
import { isEditableTarget, matchesShortcut } from "../lib/shortcuts";
import {
  computeTriageFacets,
  EMPTY_TRIAGE_FILTER,
  filterTriageRows,
  hasActiveTriageFilter,
  runWithConcurrency,
  type TriageDrawerFilterState,
} from "../lib/triageDrawerFilter";
import { getTriageDrawerFilterCopy } from "../lib/triageDrawerFilterI18n";
import { useUi } from "../store";
import { reportError, useToasts, withUndo } from "../toast";
import type { ArticleQuery, ArticleSummary, TriageCounts } from "../types";
import "./TriageDrawerFilter.css";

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
  const { t, i18n } = useTranslation();
  const ft = getTriageDrawerFilterCopy(i18n.language);
  const qc = useQueryClient();
  const drawerListId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  // The drawer pages rather than silently truncating at 100 rows.
  const [limit, setLimit] = useState(100);
  const [filter, setFilter] =
    useState<TriageDrawerFilterState>(EMPTY_TRIAGE_FILTER);
  // One in-flight dismiss at a time: a second undo toast would replace the
  // first while its committed timeout still fires.
  const [dismissing, setDismissing] = useState(false);
  const batchRescuingRef = useRef(false);
  const [batchRescuing, setBatchRescuing] = useState(false);
  // Guard double-click rescue: a ref catches same-tick repeats, state disables
  // the row button until the request settles.
  const rescuingRef = useRef<Set<number>>(new Set());
  const [rescuingIds, setRescuingIds] = useState<Set<number>>(new Set());
  const listKey = ["triage-low", query, unreadOnly, limit];

  const lowQuery = useQuery({
    queryKey: listKey,
    queryFn: () => api.triageListLowReview(query, unreadOnly, limit),
    enabled: expanded,
  });

  const rows = lowQuery.data ?? [];
  const filterActive = hasActiveTriageFilter(filter);
  const facets = useMemo(() => computeTriageFacets(rows), [rows]);
  const filteredRows = useMemo(
    () => filterTriageRows(rows, filter),
    [rows, filter],
  );

  // Reset client-side filters when the backing list scope changes.
  const queryScopeKey = JSON.stringify(query);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset filter only when scope changes
  useEffect(() => {
    setFilter(EMPTY_TRIAGE_FILTER);
  }, [queryScopeKey, unreadOnly]);

  // `Alt+D` (or user override) and the command palette both toggle the drawer.
  useEffect(() => {
    const handleToggle = () => {
      // Registered even with an empty queue so the command palette's toggle is
      // not a silent no-op; say why there is nothing to open.
      if (lowCount <= 0) {
        pushTriageDrawerEmptyToast(t("triage.drawerEmpty"));
        return;
      }
      setExpanded((v) => !v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const st = useUi.getState();
      if (st.recordingShortcut) return;
      if (isEditableTarget(e.target) || hasActiveOverlay()) return;
      if (
        matchesShortcut(e, "triage-drawer", {
          overrides: st.shortcutOverrides,
          characterShortcutsMode: st.prefs.characterShortcutsMode,
        })
      ) {
        e.preventDefault();
        handleToggle();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("papr:triage-toggle-drawer", handleToggle);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("papr:triage-toggle-drawer", handleToggle);
    };
  }, [lowCount, t]);

  if (lowCount <= 0) return null;

  const runDismiss = (ids: number[]) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const previousRows = qc.getQueryData<ArticleSummary[]>(listKey);
    const previousCounts = qc.getQueryData<TriageCounts>([
      "triage-counts",
      query,
      unreadOnly,
    ]);
    withUndo({
      text: t("triage.drawerDismissedUndo", { count: ids.length }),
      apply: () => {
        qc.setQueryData<ArticleSummary[]>(listKey, (old) =>
          old ? old.filter((item) => !idSet.has(item.id)) : [],
        );
        qc.setQueryData<TriageCounts>(
          ["triage-counts", query, unreadOnly],
          (old) =>
            old
              ? { ...old, lowReview: Math.max(0, old.lowReview - ids.length) }
              : old,
        );
      },
      commit: () => {
        void api
          .triageDismissLowBatch(ids)
          .then(() => {
            void qc.invalidateQueries({ queryKey: ["triage-low"] });
            void qc.invalidateQueries({ queryKey: ["triage-counts"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          })
          .catch((e) => {
            // The optimistic removal is already on screen; restore server
            // truth instead of leaving the drawer empty on a failed commit.
            reportError(e);
            void qc.invalidateQueries({ queryKey: ["triage-low"] });
            void qc.invalidateQueries({ queryKey: ["triage-counts"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          });
      },
      revert: () => {
        if (previousRows) {
          qc.setQueryData<ArticleSummary[]>(listKey, previousRows);
        }
        if (previousCounts) {
          qc.setQueryData<TriageCounts>(
            ["triage-counts", query, unreadOnly],
            previousCounts,
          );
        }
        void qc.invalidateQueries({ queryKey: ["triage-low"] });
        void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      },
    });
  };

  // Collapsed, the list query has not loaded, so fetch and snapshot the ids
  // now; the undo snapshot must be fixed at click time. The backend caps one
  // dismiss at 500 rows, so the toast reports the ids actually captured.
  const dismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      if (expanded) {
        const targetRows = filterActive ? filteredRows : rows;
        runDismiss(targetRows.map((r) => r.id));
        return;
      }
      const list = await api.triageListLowReview(
        query,
        unreadOnly,
        Math.min(lowCount, 500),
      );
      runDismiss(list.map((r) => r.id));
    } catch (e) {
      reportError(e);
    } finally {
      setDismissing(false);
    }
  };

  const rescue = async (article: ArticleSummary) => {
    if (rescuingRef.current.has(article.id) || batchRescuingRef.current) return;
    rescuingRef.current.add(article.id);
    setRescuingIds(new Set(rescuingRef.current));
    try {
      const tags = await api.triageRescueArticle(article.id);
      void qc.invalidateQueries({
        queryKey: ["triage-low", query, unreadOnly],
      });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      onRescued(tags);
      const top = tags[0];
      useToasts.getState().push({
        text: t("triage.rescuedToast"),
        tone: "default",
        priority: "high",
        duration: 6000,
        action: top
          ? {
              label: t("triage.trackAsTopicCta", { tag: top }),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("papr:create-topic-from-tag", {
                    // Sidebar claims this event with preventDefault(); without
                    // `cancelable` that call is a no-op and App's tag fallback
                    // would also fire.
                    cancelable: true,
                    detail: { tag: top, articleId: article.id },
                  }),
                );
              },
            }
          : undefined,
      });
    } catch (e) {
      reportError(e);
    } finally {
      rescuingRef.current.delete(article.id);
      setRescuingIds(new Set(rescuingRef.current));
    }
  };

  const rescueFiltered = async () => {
    if (
      batchRescuingRef.current ||
      !filterActive ||
      filteredRows.length === 0
    ) {
      return;
    }
    const targets = filteredRows.filter((a) => !rescuingRef.current.has(a.id));
    if (targets.length === 0) return;

    batchRescuingRef.current = true;
    setBatchRescuing(true);
    for (const a of targets) rescuingRef.current.add(a.id);
    setRescuingIds(new Set(rescuingRef.current));

    try {
      const settled = await runWithConcurrency(targets, 3, (article) =>
        api.triageRescueArticle(article.id),
      );
      const succeededIds = new Set<number>();
      const collectedTags = new Set<string>();
      let firstError: unknown = null;
      let failedCount = 0;

      settled.forEach((res, idx) => {
        if (res.status === "fulfilled") {
          succeededIds.add(targets[idx].id);
          for (const tag of res.value) {
            if (tag) collectedTags.add(tag);
          }
        } else {
          failedCount += 1;
          if (firstError === null) firstError = res.reason;
        }
      });

      if (succeededIds.size > 0) {
        qc.setQueryData<ArticleSummary[]>(listKey, (old) =>
          old ? old.filter((item) => !succeededIds.has(item.id)) : old,
        );
        void qc.invalidateQueries({ queryKey: ["triage-low"] });
        void qc.invalidateQueries({ queryKey: ["triage-counts"] });
        void qc.invalidateQueries({ queryKey: ["articles"] });
        onRescued(Array.from(collectedTags));
      }

      if (failedCount === 0) {
        useToasts.getState().push({
          text: ft.batchRescuedToast(succeededIds.size),
          tone: "default",
          priority: "high",
          duration: 4500,
        });
      } else if (succeededIds.size > 0) {
        useToasts.getState().push({
          text: ft.batchRescuePartialError(succeededIds.size, failedCount),
          tone: "error",
          priority: "high",
          duration: 6000,
        });
      } else if (firstError !== null) {
        reportError(firstError);
      }
    } finally {
      for (const a of targets) rescuingRef.current.delete(a.id);
      setRescuingIds(new Set(rescuingRef.current));
      batchRescuingRef.current = false;
      setBatchRescuing(false);
    }
  };

  const toggleFeedFilter = (feedId: number) => {
    setFilter((prev) => ({
      ...prev,
      feedId: prev.feedId === feedId ? null : feedId,
    }));
  };

  const toggleTagFilter = (tag: string) => {
    setFilter((prev) => ({
      ...prev,
      tag: prev.tag === tag ? null : tag,
    }));
  };

  const resetFilter = () => setFilter(EMPTY_TRIAGE_FILTER);

  const dismissCount = expanded
    ? filterActive
      ? filteredRows.length
      : rows.length
    : lowCount;
  const dismissLabel =
    expanded && filterActive
      ? ft.dismissFiltered(filteredRows.length)
      : t("triage.drawerDismissAll", { count: dismissCount });
  const visibleRows = filterActive ? filteredRows : rows;

  return (
    <div className={`triage-drawer ${expanded ? "expanded" : ""}`}>
      <div className="triage-drawer-head">
        <button
          type="button"
          className="triage-drawer-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-controls={expanded ? drawerListId : undefined}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span className="triage-drawer-title">
            {t("triage.drawerTitle", { count: lowCount })}
          </span>
          <span className="triage-drawer-subtitle">
            {t("triage.drawerSubtitle")}
          </span>
        </button>
        <span className="triage-drawer-actions">
          <button
            type="button"
            className="triage-dismiss-btn triage-drawer-criteria-btn"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("papr:open-triage-criteria"))
            }
          >
            {t("triage.criteria.openBtn")}
          </button>
          <button
            type="button"
            className="triage-dismiss-btn"
            onClick={() => void dismiss()}
            disabled={dismissing || batchRescuing || dismissCount === 0}
          >
            {dismissLabel}
          </button>
          <button
            type="button"
            className="triage-drawer-collapse"
            aria-expanded={expanded}
            aria-controls={expanded ? drawerListId : undefined}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? t("triage.drawerCollapse") : t("triage.drawerExpand")}
          </button>
        </span>
      </div>
      {expanded && (
        <div className="triage-drawer-list" id={drawerListId}>
          {!lowQuery.isLoading && !lowQuery.isError && rows.length > 0 && (
            <div className="triage-filter-bar">
              <div className="triage-filter-top">
                <div className="triage-filter-search">
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="triage-filter-input"
                    value={filter.query}
                    aria-label={ft.searchAriaLabel}
                    placeholder={ft.searchPlaceholder}
                    onChange={(e) =>
                      setFilter((prev) => ({ ...prev, query: e.target.value }))
                    }
                  />
                  {filter.query.length > 0 && (
                    <button
                      type="button"
                      className="triage-filter-clear"
                      aria-label={ft.clearSearch}
                      title={ft.clearSearch}
                      onClick={() => {
                        setFilter((prev) => ({ ...prev, query: "" }));
                        searchInputRef.current?.focus();
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
                <div className="triage-filter-meta">
                  {filterActive && (
                    <span
                      className="triage-filter-count"
                      role="status"
                      aria-live="polite"
                      aria-atomic="true"
                    >
                      {ft.matchCount(filteredRows.length, rows.length)}
                    </span>
                  )}
                  {lowCount > rows.length && (
                    <span className="triage-filter-loaded-hint">
                      {ft.loadedOnlyHint(rows.length, lowCount)}
                    </span>
                  )}
                  {filterActive && (
                    <button
                      type="button"
                      className="triage-filter-reset-btn"
                      onClick={resetFilter}
                    >
                      {ft.resetFilter}
                    </button>
                  )}
                  {filterActive && filteredRows.length > 0 && (
                    <button
                      type="button"
                      className="triage-filter-batch-rescue"
                      disabled={batchRescuing || dismissing}
                      onClick={() => void rescueFiltered()}
                    >
                      {batchRescuing
                        ? ft.batchRescuing
                        : ft.batchRescue(filteredRows.length)}
                    </button>
                  )}
                </div>
              </div>
              {facets.feeds.length > 0 && (
                <div className="triage-filter-chips-row">
                  <span className="triage-filter-group-label">
                    {ft.feedsLabel}
                  </span>
                  {facets.feeds.slice(0, 8).map((feed) => {
                    const active = filter.feedId === feed.key;
                    return (
                      <button
                        type="button"
                        key={feed.key}
                        className={`triage-filter-chip${active ? " active" : ""}`}
                        aria-pressed={active}
                        onClick={() => toggleFeedFilter(feed.key)}
                      >
                        <span className="triage-filter-chip-label">
                          {feed.label}
                        </span>
                        <span className="triage-filter-chip-count">
                          {feed.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {facets.tags.length > 0 && (
                <div className="triage-filter-chips-row">
                  <span className="triage-filter-group-label">
                    {ft.tagsLabel}
                  </span>
                  {facets.tags.slice(0, 10).map((tag) => {
                    const active = filter.tag === tag.key;
                    return (
                      <button
                        type="button"
                        key={tag.key}
                        className={`triage-filter-chip${active ? " active" : ""}`}
                        aria-pressed={active}
                        onClick={() => toggleTagFilter(tag.key)}
                      >
                        <span className="triage-filter-chip-label">
                          #{tag.label}
                        </span>
                        <span className="triage-filter-chip-count">
                          {tag.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {lowQuery.isLoading && (
            <div
              className="triage-drawer-empty"
              role="status"
              aria-live="polite"
            >
              {t("common.loading")}
            </div>
          )}
          {lowQuery.isError && !lowQuery.isLoading && (
            <div className="triage-drawer-empty" role="alert">
              {t("common.loadFailed")}{" "}
              <button type="button" onClick={() => void lowQuery.refetch()}>
                {t("common.retry")}
              </button>
            </div>
          )}
          {!lowQuery.isLoading && !lowQuery.isError && rows.length === 0 && (
            <div className="triage-drawer-empty">{t("triage.drawerEmpty")}</div>
          )}
          {!lowQuery.isLoading &&
            !lowQuery.isError &&
            rows.length > 0 &&
            filterActive &&
            filteredRows.length === 0 && (
              <div
                className="triage-filter-empty"
                role="status"
                aria-live="polite"
              >
                <span>{ft.noMatches}</span>
                <button
                  type="button"
                  className="triage-filter-reset-btn"
                  onClick={resetFilter}
                >
                  {ft.clearFilters}
                </button>
              </div>
            )}
          {visibleRows.map((a) => (
            <div className="triage-drawer-row" key={a.id}>
              <span className="triage-drawer-score">
                {a.triage?.finalScore != null
                  ? a.triage.finalScore.toFixed(1)
                  : "—"}
              </span>
              <button
                type="button"
                className="triage-drawer-title"
                onClick={() => onOpenArticle(a.id)}
              >
                {a.title}
              </button>
              <span className="triage-drawer-meta">
                <button
                  type="button"
                  className="triage-drawer-feed triage-row-filter-btn"
                  title={ft.filterByFeed(a.feedTitle)}
                  onClick={() => toggleFeedFilter(a.feedId)}
                >
                  {a.feedTitle}
                </button>
                {a.triage?.reason && (
                  <span className="triage-drawer-reason">
                    {" "}
                    · {a.triage.reason}
                  </span>
                )}
                {a.triage?.aiTags.map((tag) => (
                  <button
                    type="button"
                    className="triage-tag triage-row-filter-btn"
                    key={tag}
                    title={ft.filterByTag(tag)}
                    onClick={() => toggleTagFilter(tag)}
                  >
                    #{tag}
                  </button>
                ))}
              </span>
              <button
                type="button"
                className="triage-rescue-btn"
                onClick={() => void rescue(a)}
                disabled={rescuingIds.has(a.id) || batchRescuing}
              >
                {t("triage.rescueShort")}
              </button>
            </div>
          ))}
          {rows.length >= limit && rows.length < lowCount && limit < 500 && (
            <button
              type="button"
              className="triage-drawer-more"
              onClick={() => setLimit((l) => Math.min(500, l + 100))}
            >
              {t("triage.drawerLoadMore", { count: lowCount - rows.length })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
