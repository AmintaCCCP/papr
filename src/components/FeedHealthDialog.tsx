import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText, fetchErrorText } from "../lib/errors";
import {
  classifyFeedError,
  countErrorCategories,
  FEED_ERROR_CATEGORY_ORDER,
  type FeedErrorCategory,
  getFeedErrorDiagnostic,
  getFeedHealthDiagnosticsCopy,
} from "../lib/feedHealthDiagnostics";
import { feedHost } from "../lib/feedMeta";
import { flattenFoldersWithPath } from "../lib/folderTree";
import { registerOverlayEscape } from "../lib/overlay";
import { useUi } from "../store";
import { reportError, toast, withUndo } from "../toast";
import type {
  Feed,
  FeedHealthCategory,
  FeedHealthItem,
  FeedHealthSummary,
  Folder,
} from "../types";
import { DiagnosticQuickExportButton } from "./DiagnosticExportSection";
import FeedAvatar from "./FeedAvatar";
import Icon from "./Icon";
import { ListSkeleton } from "./StateView";
import "./FeedHealthDiagnostics.css";

interface Props {
  onClose: () => void;
  onEditFeed?: (feedId: number) => void;
  onOpenFeed?: (feedId: number) => void;
}

const TABS: FeedHealthCategory[] = [
  "failing",
  "lagging",
  "dormant",
  "high_noise",
];

const DORMANT_WINDOWS = [30, 60, 90] as const;

function formatTimestamp(ts: string | null): string {
  if (!ts) return "—";
  const normalized = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatLagDuration(minutes: number | null): string {
  if (minutes == null || minutes < 0) return "—";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export default function FeedHealthDialog({
  onClose,
  onEditFeed,
  onOpenFeed,
}: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const tabsIdPrefix = useId();
  const dormantWindowLabelId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [tab, setTab] = useState<FeedHealthCategory>("failing");
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [dormantDays, setDormantDays] = useState<number>(30);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState<string>("");
  const [errorCategoryFilter, setErrorCategoryFilter] = useState<
    FeedErrorCategory | "all"
  >("all");
  const [expandedRawErrors, setExpandedRawErrors] = useState<Set<number>>(
    () => new Set(),
  );

  const summaryQuery = useQuery({
    queryKey: ["feed-health", dormantDays],
    queryFn: () => api.getFeedHealthSummary({ dormantDays }),
  });

  const foldersQuery = useQuery({
    queryKey: ["folders"],
    queryFn: api.listFolders,
  });

  const data = summaryQuery.data;
  const folders: Folder[] = foldersQuery.data ?? [];

  // Default to the first non-empty bucket on initial load so users opening
  // the auditor from Settings land directly on actionable feeds.
  useEffect(() => {
    if (!data || userPickedTab) return;
    const countFor = (c: FeedHealthCategory) => {
      switch (c) {
        case "failing":
          return data.counts.failing;
        case "lagging":
          return data.counts.lagging;
        case "dormant":
          return data.counts.dormant;
        case "high_noise":
          return data.counts.highNoise;
      }
    };
    if (countFor(tab) === 0) {
      const firstNonEmpty = TABS.find((c) => countFor(c) > 0);
      if (firstNonEmpty && firstNonEmpty !== tab) {
        setTab(firstNonEmpty);
      }
    }
  }, [data, tab, userPickedTab]);

  // Escape closes the dialog wherever focus sits inside it;
  // `registerOverlayEscape` skips IME composition cancels in capture phase.
  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const tabItems: FeedHealthItem[] = useMemo(() => {
    if (!data) return [];
    return data.items.filter((item) => item.categories.includes(tab));
  }, [data, tab]);

  const diagCopy = useMemo(
    () => getFeedHealthDiagnosticsCopy(i18n.language),
    [i18n.language],
  );

  const failingCategoryCounts = useMemo(
    () =>
      tab === "failing"
        ? countErrorCategories(tabItems)
        : countErrorCategories([]),
    [tab, tabItems],
  );

  useEffect(() => {
    if (
      tab === "failing" &&
      errorCategoryFilter !== "all" &&
      failingCategoryCounts[errorCategoryFilter] === 0
    ) {
      setErrorCategoryFilter("all");
    }
  }, [tab, errorCategoryFilter, failingCategoryCounts]);

  const visibleItems: FeedHealthItem[] = useMemo(() => {
    if (tab !== "failing" || errorCategoryFilter === "all") return tabItems;
    return tabItems.filter(
      (item) =>
        classifyFeedError(item.fetchError, item.lastErrorClass) ===
        errorCategoryFilter,
    );
  }, [tab, tabItems, errorCategoryFilter]);

  const toggleRawError = (id: number) => {
    setExpandedRawErrors((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Prune selection when switching tabs or after items change.
  const visibleIdSet = useMemo(
    () => new Set(visibleItems.map((i) => i.id)),
    [visibleItems],
  );
  const activeSelectedIds = useMemo(
    () => Array.from(selectedIds).filter((id) => visibleIdSet.has(id)),
    [selectedIds, visibleIdSet],
  );
  const allVisibleSelected =
    visibleItems.length > 0 && activeSelectedIds.length === visibleItems.length;

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleItems.map((i) => i.id)));
    }
  };

  const invalidateAll = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["feed-health"] }),
      qc.invalidateQueries({ queryKey: ["feeds"] }),
      qc.invalidateQueries({ queryKey: ["folders"] }),
      qc.invalidateQueries({ queryKey: ["counts"] }),
      qc.invalidateQueries({ queryKey: ["articles"] }),
    ]);
  };

  const handleBulkRetry = async () => {
    if (busyAction || activeSelectedIds.length === 0) return;
    setBusyAction("retry");
    try {
      const res = await api.bulkRetryFeeds(activeSelectedIds);
      toast.show(
        t("feedHealth.retryDone", {
          succeeded: res.succeeded,
          attempted: res.attempted,
        }),
      );
      setSelectedIds(new Set());
      await invalidateAll();
    } catch (e) {
      reportError(e);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkPause = async (paused: boolean) => {
    if (busyAction || activeSelectedIds.length === 0) return;
    setBusyAction(paused ? "pause" : "resume");
    try {
      const count = await api.bulkSetFeedsPaused(activeSelectedIds, paused);
      toast.show(
        paused
          ? t("feedHealth.pausedToast", { count })
          : t("feedHealth.resumedToast", { count }),
      );
      setSelectedIds(new Set());
      await invalidateAll();
    } catch (e) {
      reportError(e);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkMove = async (value: string) => {
    if (busyAction || activeSelectedIds.length === 0 || !value) return;
    const folderId = value === "__none__" ? null : Number(value);
    setBusyAction("move");
    try {
      const count = await api.bulkMoveFeeds(activeSelectedIds, folderId);
      const folderName =
        folderId == null
          ? t("feedHealth.uncategorized")
          : (folders.find((f) => f.id === folderId)?.name ?? "");
      toast.show(t("feedHealth.movedToast", { count, folder: folderName }));
      setSelectedIds(new Set());
      setMoveTarget("");
      await invalidateAll();
    } catch (e) {
      reportError(e);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkUnsubscribe = () => {
    if (busyAction || activeSelectedIds.length === 0) return;
    const ids = [...activeSelectedIds];
    const idSet = new Set(ids);

    const prevFeeds = qc.getQueryData<Feed[]>(["feeds"]);
    const prevSummary = qc.getQueryData<FeedHealthSummary>([
      "feed-health",
      dormantDays,
    ]);

    const restore = () => {
      if (prevFeeds) qc.setQueryData(["feeds"], prevFeeds);
      if (prevSummary) {
        qc.setQueryData(["feed-health", dormantDays], prevSummary);
      }
      void qc.invalidateQueries({ queryKey: ["feed-health"] });
    };

    withUndo({
      text: t("feedHealth.unsubscribedToast", { count: ids.length }),
      apply: () => {
        setSelectedIds(new Set());
        qc.setQueryData<Feed[]>(["feeds"], (old) =>
          old?.filter((f) => !idSet.has(f.id)),
        );
        qc.setQueryData<FeedHealthSummary>(
          ["feed-health", dormantDays],
          (old) => {
            if (!old) return old;
            const remaining = old.items.filter((i) => !idSet.has(i.id));
            return {
              ...old,
              totalFeeds: Math.max(0, old.totalFeeds - ids.length),
              counts: {
                failing: remaining.filter((i) =>
                  i.categories.includes("failing"),
                ).length,
                autoPaused: remaining.filter((i) => i.autoPausedAt != null)
                  .length,
                lagging: remaining.filter((i) =>
                  i.categories.includes("lagging"),
                ).length,
                dormant: remaining.filter((i) =>
                  i.categories.includes("dormant"),
                ).length,
                highNoise: remaining.filter((i) =>
                  i.categories.includes("high_noise"),
                ).length,
              },
              items: remaining,
            };
          },
        );
        const st = useUi.getState();
        if (
          st.query.kind === "feed" &&
          typeof st.query.value === "number" &&
          idSet.has(st.query.value)
        ) {
          st.select({ kind: "all" }, t("smart.all"));
        }
      },
      commit: () => {
        api
          .bulkDeleteFeeds(ids)
          .then(() => {
            actions.refreshAfterBulk();
            void qc.invalidateQueries({ queryKey: ["feed-health"] });
          })
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const tabCount = (c: FeedHealthCategory): number => {
    if (!data) return 0;
    switch (c) {
      case "failing":
        return data.counts.failing;
      case "lagging":
        return data.counts.lagging;
      case "dormant":
        return data.counts.dormant;
      case "high_noise":
        return data.counts.highNoise;
    }
  };

  const tabLabel = (c: FeedHealthCategory): string => {
    switch (c) {
      case "failing":
        return t("feedHealth.tabs.failing");
      case "lagging":
        return t("feedHealth.tabs.lagging");
      case "dormant":
        return t("feedHealth.tabs.dormant");
      case "high_noise":
        return t("feedHealth.tabs.highNoise");
    }
  };

  const emptyLabel = (c: FeedHealthCategory): string => {
    switch (c) {
      case "failing":
        return t("feedHealth.empty.failing");
      case "lagging":
        return t("feedHealth.empty.lagging");
      case "dormant":
        return t("feedHealth.empty.dormant");
      case "high_noise":
        return t("feedHealth.empty.high_noise");
    }
  };

  const errorClassLabel = (cls: string | null): string | null => {
    switch (cls) {
      case "not_found":
        return t("feedHealth.errorClass.not_found");
      case "gone":
        return t("feedHealth.errorClass.gone");
      case "rate_limited":
        return t("feedHealth.errorClass.rate_limited");
      case "server_error":
        return t("feedHealth.errorClass.server_error");
      case "tls_error":
        return t("feedHealth.errorClass.tls_error");
      case "timeout":
        return t("feedHealth.errorClass.timeout");
      case "parse_error":
        return t("feedHealth.errorClass.parse_error");
      case "network_error":
        return t("feedHealth.errorClass.network_error");
      case null:
        return null;
      default:
        return cls;
    }
  };

  const selectedItems = visibleItems.filter((i) =>
    activeSelectedIds.includes(i.id),
  );
  const anySelectedPaused = selectedItems.some((i) => i.isPaused);
  const anySelectedActive = selectedItems.some((i) => !i.isPaused);

  const tabId = (c: FeedHealthCategory) => `${tabsIdPrefix}-tab-${c}`;
  const panelId = `${tabsIdPrefix}-panel`;

  const selectTab = (next: FeedHealthCategory) => {
    setUserPickedTab(true);
    setTab(next);
    setErrorCategoryFilter("all");
    setSelectedIds(new Set());
  };

  const handleTabKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    switch (e.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % TABS.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + TABS.length) % TABS.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = TABS.length - 1;
        break;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    selectTab(TABS[nextIndex]);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: mirrors TopicHealthDialog modal pattern */}
      <div
        className="settings-window feed-health-window"
        role="dialog"
        aria-modal="true"
        aria-label={t("feedHealth.title")}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-content">
          <div className="settings-header">
            <h2>{t("feedHealth.title")}</h2>
          </div>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>

          <div className="settings-scroll feed-health-body">
            <div className="feed-health-subbar">
              <p className="topic-health-subtitle">
                {t("feedHealth.subtitle")}
              </p>
              <DiagnosticQuickExportButton />
            </div>

            <div
              className="feed-health-tabs"
              role="tablist"
              aria-label={t("feedHealth.title")}
            >
              {TABS.map((c, index) => {
                const active = tab === c;
                const count = tabCount(c);
                return (
                  <button
                    key={c}
                    ref={(el) => {
                      tabRefs.current[index] = el;
                    }}
                    id={tabId(c)}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls={panelId}
                    tabIndex={active ? 0 : -1}
                    className={`feed-health-tab ${active ? "active" : ""}`}
                    onClick={() => selectTab(c)}
                    onKeyDown={(e) => handleTabKeyDown(e, index)}
                  >
                    <span>{tabLabel(c)}</span>
                    <span className="feed-health-tab-count">{count}</span>
                  </button>
                );
              })}
            </div>

            <div
              id={panelId}
              role="tabpanel"
              aria-labelledby={tabId(tab)}
              className="feed-health-panel-body"
            >
              {tab === "dormant" && (
                <div className="feed-health-window-row">
                  <span
                    id={dormantWindowLabelId}
                    className="feed-health-meta-label"
                  >
                    {t("feedHealth.dormantWindow")}
                  </span>
                  {/* biome-ignore lint/a11y/useSemanticElements: segmented dormant window selector matches existing UI pattern */}
                  <div
                    className="feed-health-window-pills"
                    role="group"
                    aria-labelledby={dormantWindowLabelId}
                  >
                    {DORMANT_WINDOWS.map((days) => (
                      <button
                        key={days}
                        type="button"
                        aria-pressed={dormantDays === days}
                        className={`feed-health-pill-btn ${dormantDays === days ? "active" : ""}`}
                        onClick={() => {
                          setDormantDays(days);
                          setSelectedIds(new Set());
                        }}
                      >
                        {t("feedHealth.daysCount", { count: days })}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {summaryQuery.isLoading && (
                <ListSkeleton rows={5} variant="compact" />
              )}

              {!summaryQuery.isLoading && summaryQuery.isError && (
                <div className="empty-state topic-health-empty" role="alert">
                  <p>{t("common.loadFailed")}</p>
                  {summaryQuery.error ? (
                    <p className="topic-preview-muted">
                      {errorText(summaryQuery.error)}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    className="empty-retry"
                    onClick={() => void summaryQuery.refetch()}
                    disabled={summaryQuery.isFetching}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}

              {data && !summaryQuery.isError && (
                <>
                  {tab === "failing" && tabItems.length > 0 && (
                    // biome-ignore lint/a11y/useSemanticElements: compact error category filter chip bar matches dialog segmented controls
                    <div
                      className="feed-health-filter-chips"
                      role="group"
                      aria-label={diagCopy.filterGroupAria}
                    >
                      <button
                        type="button"
                        data-error-filter="all"
                        aria-pressed={errorCategoryFilter === "all"}
                        className={`feed-health-filter-chip ${errorCategoryFilter === "all" ? "active" : ""}`}
                        onClick={() => {
                          setErrorCategoryFilter("all");
                          setSelectedIds(new Set());
                        }}
                      >
                        <span>{diagCopy.allLabel}</span>
                        <span className="feed-health-filter-chip-count">
                          ({tabItems.length})
                        </span>
                      </button>
                      {FEED_ERROR_CATEGORY_ORDER.map((cat) => {
                        const count = failingCategoryCounts[cat];
                        if (count === 0) return null;
                        const diag = getFeedErrorDiagnostic(cat, i18n.language);
                        const active = errorCategoryFilter === cat;
                        return (
                          <button
                            key={cat}
                            type="button"
                            data-error-filter={cat}
                            aria-pressed={active}
                            className={`feed-health-filter-chip ${active ? "active" : ""}`}
                            onClick={() => {
                              setErrorCategoryFilter(cat);
                              setSelectedIds(new Set());
                            }}
                          >
                            <span>{diag.chipLabel}</span>
                            <span className="feed-health-filter-chip-count">
                              ({count})
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {visibleItems.length > 0 && (
                    <div className="feed-health-toolbar">
                      <label className="feed-health-select-all">
                        <input
                          type="checkbox"
                          checked={allVisibleSelected}
                          onChange={toggleSelectAll}
                        />
                        <span>
                          {activeSelectedIds.length > 0
                            ? t("feedHealth.selectedCount", {
                                count: activeSelectedIds.length,
                              })
                            : t("feedHealth.selectAll")}
                        </span>
                      </label>

                      <div className="feed-health-bulk-actions">
                        <button
                          type="button"
                          className="s-btn"
                          aria-busy={busyAction === "retry" || undefined}
                          disabled={
                            busyAction != null || activeSelectedIds.length === 0
                          }
                          onClick={() => void handleBulkRetry()}
                        >
                          <Icon name="refresh" size={12} />{" "}
                          {busyAction === "retry"
                            ? t("feedHealth.retrying")
                            : t("feedHealth.retrySelected")}
                        </button>

                        {anySelectedPaused && (
                          <button
                            type="button"
                            className="s-btn"
                            aria-busy={busyAction === "resume" || undefined}
                            disabled={
                              busyAction != null ||
                              activeSelectedIds.length === 0
                            }
                            onClick={() => void handleBulkPause(false)}
                          >
                            <Icon name="play" size={12} />{" "}
                            {busyAction === "resume"
                              ? t("common.loading")
                              : t("feedHealth.resumeSelected")}
                          </button>
                        )}

                        {(anySelectedActive ||
                          activeSelectedIds.length === 0) && (
                          <button
                            type="button"
                            className="s-btn"
                            aria-busy={busyAction === "pause" || undefined}
                            disabled={
                              busyAction != null ||
                              activeSelectedIds.length === 0
                            }
                            onClick={() => void handleBulkPause(true)}
                          >
                            <Icon name="pause" size={12} />{" "}
                            {busyAction === "pause"
                              ? t("common.loading")
                              : t("feedHealth.pauseSelected")}
                          </button>
                        )}

                        <select
                          className="feed-health-move-select"
                          aria-label={t("feedHealth.moveToFolder")}
                          aria-busy={busyAction === "move" || undefined}
                          value={
                            busyAction === "move" ? "__moving__" : moveTarget
                          }
                          disabled={
                            busyAction != null || activeSelectedIds.length === 0
                          }
                          onChange={(e) => {
                            const v = e.target.value;
                            setMoveTarget(v);
                            void handleBulkMove(v);
                          }}
                        >
                          {busyAction === "move" && (
                            <option value="__moving__">
                              {t("common.loading")}
                            </option>
                          )}
                          <option value="">
                            {t("feedHealth.moveToFolder")}
                          </option>
                          <option value="__none__">
                            {t("feedHealth.uncategorized")}
                          </option>
                          {flattenFoldersWithPath(folders).map(
                            ({ folder, pathLabel }) => (
                              <option key={folder.id} value={String(folder.id)}>
                                {pathLabel}
                              </option>
                            ),
                          )}
                        </select>

                        <button
                          type="button"
                          className="s-btn danger"
                          disabled={
                            busyAction != null || activeSelectedIds.length === 0
                          }
                          onClick={handleBulkUnsubscribe}
                        >
                          <Icon name="trash" size={12} />{" "}
                          {t("feedHealth.unsubscribeSelected")}
                        </button>
                      </div>
                    </div>
                  )}

                  {visibleItems.length === 0 ? (
                    <div className="empty-state feed-health-empty">
                      <Icon name="check" size={18} color="var(--muted)" />
                      <p>{emptyLabel(tab)}</p>
                    </div>
                  ) : (
                    <ul className="feed-health-list">
                      {visibleItems.map((item) => {
                        const checked = selectedIds.has(item.id);
                        const errClassText = errorClassLabel(
                          item.lastErrorClass,
                        );
                        const errorCategory =
                          tab === "failing"
                            ? classifyFeedError(
                                item.fetchError,
                                item.lastErrorClass,
                              )
                            : null;
                        const diagnostic = errorCategory
                          ? getFeedErrorDiagnostic(errorCategory, i18n.language)
                          : null;
                        const rawExpanded = expandedRawErrors.has(item.id);
                        return (
                          <li
                            key={item.id}
                            className={`feed-health-row ${checked ? "selected" : ""} ${item.autoPausedAt ? "auto-paused" : ""}`}
                          >
                            <input
                              type="checkbox"
                              className="feed-health-checkbox"
                              checked={checked}
                              aria-label={item.title}
                              onChange={() => toggleSelect(item.id)}
                            />
                            <FeedAvatar
                              title={item.title}
                              faviconUrl={item.faviconUrl}
                              seed={item.id}
                              className="feed-avatar--sm"
                            />
                            <div className="feed-health-row-main">
                              <div className="feed-health-row-head">
                                <span className="feed-health-row-title">
                                  {item.title}
                                </span>
                                <span className="feed-health-row-host">
                                  {feedHost({
                                    feedUrl: item.feedUrl,
                                    siteUrl: item.siteUrl,
                                  })}
                                </span>
                                {item.folderName && (
                                  <span className="feed-health-chip">
                                    {item.folderName}
                                  </span>
                                )}
                              </div>

                              <div className="feed-health-row-badges">
                                {item.autoPausedAt && (
                                  <span className="feed-health-chip warn">
                                    {t("feedHealth.autoPaused")}
                                  </span>
                                )}
                                {!item.autoPausedAt && item.isPaused && (
                                  <span className="feed-health-chip">
                                    {t("feedHealth.paused")}
                                  </span>
                                )}
                                {diagnostic && (
                                  <span
                                    className={`feed-health-diag-badge is-${diagnostic.severity}`}
                                    data-error-category={diagnostic.category}
                                  >
                                    {diagnostic.label}
                                  </span>
                                )}
                                {errClassText && (
                                  <span className="feed-health-chip warn">
                                    {errClassText}
                                  </span>
                                )}
                                {item.consecutiveFailures > 0 && (
                                  <span className="feed-health-meta">
                                    {t("feedHealth.failuresCount", {
                                      count: item.consecutiveFailures,
                                    })}
                                  </span>
                                )}
                                {tab === "lagging" &&
                                  item.lagMinutes != null && (
                                    <span className="feed-health-meta">
                                      {t("feedHealth.laggingFor", {
                                        duration: formatLagDuration(
                                          item.lagMinutes,
                                        ),
                                      })}
                                    </span>
                                  )}
                                {tab === "dormant" && (
                                  <span className="feed-health-meta">
                                    {item.lastArticleAt
                                      ? t("feedHealth.lastArticle", {
                                          time: formatTimestamp(
                                            item.lastArticleAt,
                                          ),
                                        })
                                      : t("feedHealth.noArticles")}
                                  </span>
                                )}
                                {tab === "high_noise" && (
                                  <span className="feed-health-meta">
                                    {t("feedHealth.recentUnread", {
                                      count: item.recentUnreadCount,
                                      days: data.highNoiseDays,
                                    })}
                                  </span>
                                )}
                                <span className="feed-health-meta">
                                  {t("feedHealth.lastSuccess", {
                                    time: formatTimestamp(item.lastSuccessAt),
                                  })}
                                </span>
                                {item.nextRetryAt && !item.autoPausedAt && (
                                  <span className="feed-health-meta">
                                    {t("feedHealth.nextRetry", {
                                      time: formatTimestamp(item.nextRetryAt),
                                    })}
                                  </span>
                                )}
                              </div>

                              {diagnostic && (
                                <div className="feed-health-advice">
                                  <span className="feed-health-advice-prefix">
                                    {diagCopy.advicePrefix}
                                  </span>
                                  <span>{diagnostic.advice}</span>
                                </div>
                              )}

                              {item.fetchError &&
                                (tab === "failing" ? (
                                  <div className="feed-health-raw-wrap">
                                    <button
                                      type="button"
                                      className="feed-health-raw-toggle"
                                      aria-expanded={rawExpanded}
                                      onClick={() => toggleRawError(item.id)}
                                    >
                                      {rawExpanded
                                        ? diagCopy.hideRawError
                                        : diagCopy.showRawError}
                                    </button>
                                    {rawExpanded && (
                                      <div className="feed-health-raw-detail">
                                        {fetchErrorText(item.fetchError, t)}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div className="feed-health-error-detail">
                                    {fetchErrorText(item.fetchError, t)}
                                  </div>
                                ))}
                            </div>
                            {(onOpenFeed || onEditFeed) && (
                              <div className="feed-health-row-actions">
                                {onOpenFeed && (
                                  <button
                                    type="button"
                                    className="s-btn feed-health-row-action"
                                    title={t("feedHealth.openFeed")}
                                    aria-label={t("feedHealth.openFeedAria", {
                                      title: item.title,
                                    })}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenFeed(item.id);
                                    }}
                                  >
                                    <Icon name="open" size={12} />
                                  </button>
                                )}
                                {onEditFeed && (
                                  <button
                                    type="button"
                                    className="s-btn feed-health-row-action"
                                    title={t("feedHealth.editFeed")}
                                    aria-label={t("feedHealth.editFeedAria", {
                                      title: item.title,
                                    })}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onEditFeed(item.id);
                                    }}
                                  >
                                    <Icon name="settings" size={12} />
                                  </button>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
