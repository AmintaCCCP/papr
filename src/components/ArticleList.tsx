import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useDedupJob } from "../dedup";
import { useArticleActions } from "../hooks/articleActions";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
import { useHoverPopover } from "../hooks/useHoverPopover";
import { useReleaseRevealOnInteract } from "../hooks/useRevealSelected";
import { pushTriageDrawerEmptyToast } from "../hooks/useTriageDrawerShortcut";
import { useViewportAnchor } from "../hooks/useViewportAnchor";
import {
  buildArticleListRows,
  collectOlderUnreadIds,
  countOlderUnreadByThreshold,
  DATE_GROUP_HEADER_HEIGHT,
  findStickyGroupHeader,
  OLDER_THRESHOLD_DAYS,
  type OlderThresholdDays,
  type OlderUnreadCounts,
} from "../lib/articleListAgeGroup";
import { getArticleListAgeGroupCopy } from "../lib/articleListAgeGroupI18n";
import { pushMarkReadUndoToast } from "../lib/bulkUndo";
import {
  applyIdOrder,
  countNewRows,
  currentListKey,
  dedupeById,
  nextBrowseOffset,
  scrollCompensation,
} from "../lib/currentList";
import { relTime } from "../lib/feedMeta";
import { imageDataUrl } from "../lib/imageBytes";
import { isComposingKey } from "../lib/ime";
import { hasActiveOverlay } from "../lib/overlay";
import { isMac, modCombo } from "../lib/platform";
import { getReaderListPolishCopy } from "../lib/readerListPolishI18n";
import {
  countReadingTimeBuckets,
  filterArticlesByReadingTime,
  READING_TIME_BUCKETS,
  type ReadingTimeBucket,
  shouldShowArticleReadingTime,
} from "../lib/readingTimeFilter";
import { getReadingTimeCopy } from "../lib/readingTimeI18n";
import { resolveRowTranslation } from "../lib/rowTranslation";
import { isSafeWebUrl } from "../lib/safeUrl";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { isEditableTarget, matchesShortcut } from "../lib/shortcuts";
import { normalizeTitle } from "../lib/titleNormalize";
import {
  computeGalleryColumns,
  resolveEffectiveViewMode,
} from "../lib/viewMode";
import "./ArticleGallery.css";
import "./ReadingTimeFilter.css";
import { clampToViewport } from "../lib/viewport";
import { listTranslationKey, useListTranslation } from "../listTranslation";
import { useUi } from "../store";
import { reportError, toast, useToasts } from "../toast";
import type {
  ArticleSummary,
  Feed,
  MarkDirection,
  Topic,
  TriageFilter,
} from "../types";
import ConfirmDialog from "./ConfirmDialog";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import Icon from "./Icon";
import { Segmented } from "./SettingsControls";
import { ListSkeleton, PaginationFooter, StateView } from "./StateView";
import TriageBadge from "./TriageBadge";

const TopicDetailList = lazy(() => import("./TopicDetailList"));
const TopicEditorDialog = lazy(() => import("./TopicEditorDialog"));
const TopicHealthDialog = lazy(() => import("./TopicHealthDialog"));
const TopicTimelineView = lazy(() => import("./TopicTimelineView"));
const TriageDrawer = lazy(() => import("./TriageDrawer"));

const PAGE = 60;
/** Trailing debounce (ms) before flushing articles scrolled past the top of the list. */
export const SCROLL_MARK_READ_DEBOUNCE_MS = 300;
/** Dwell delay (ms) before marking an unread article as read on hover. */
export const HOVER_MARK_READ_DELAY_MS = 450;

interface Props {
  onToast: (msg: string) => void;
}

interface Hover {
  article: ArticleSummary;
  top: number;
  left: number;
}

function ArticleList({ onToast }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions(toast.error);
  const query = useUi((s) => s.query);
  const queryLabel = useUi((s) => s.queryLabel);
  const unreadOnly = useUi((s) => s.unreadOnly);
  const toggleUnreadOnly = useUi((s) => s.toggleUnreadOnly);
  const sortOldest = useUi((s) => s.sortOldest);
  const toggleSort = useUi((s) => s.toggleSort);
  const listAnchor = useUi((s) => s.listAnchor);
  const viewMode = useUi((s) => s.viewMode);
  const setViewMode = useUi((s) => s.setViewMode);
  const density = useUi((s) => s.density);
  const setDensity = useUi((s) => s.setDensity);
  const showCardThumbs = useUi((s) => s.prefs.showCardThumbs);
  const hideListSummary = useUi((s) => s.prefs.hideListSummary);
  const markReadOnListScroll = useUi((s) => s.prefs.markReadOnListScroll);
  const markReadOnHover = useUi((s) => s.prefs.markReadOnHover);
  const setPref = useUi((s) => s.setPref);
  const triageFilter = useUi((s) => s.triageFilter);
  const setTriageFilter = useUi((s) => s.setTriageFilter);
  const topicViewMode = useUi((s) => s.topicViewMode);
  const setTopicViewMode = useUi((s) => s.setTopicViewMode);
  const multiSelectMode = useUi((s) => s.multiSelectMode);
  const selectedArticleIds = useUi((s) => s.selectedArticleIds);
  const toggleMultiSelectMode = useUi((s) => s.toggleMultiSelectMode);
  const toggleArticleSelection = useUi((s) => s.toggleArticleSelection);
  const selectArticleRange = useUi((s) => s.selectArticleRange);
  const selectAllLoadedArticles = useUi((s) => s.selectAllLoadedArticles);
  const clearArticleSelection = useUi((s) => s.clearArticleSelection);
  const topicsQuery = useQuery({
    queryKey: ["topics"],
    queryFn: api.listTopics,
  });
  const [topicHealthId, setTopicHealthId] = useState<number | null>(null);
  const [topicEditId, setTopicEditId] = useState<number | null>(null);
  const [topicDays, setTopicDays] = useState<14 | 30>(14);
  const topicId = query.kind === "topic" ? query.value : null;
  const currentTopic: Topic | undefined =
    topicId != null
      ? topicsQuery.data?.find((tp) => tp.id === topicId)
      : undefined;
  const timelineMode = topicId != null && topicViewMode === "timeline";
  // The topic detail list owns its own query, stats and filters, so the
  // generic browse list and its sort/unread/triage controls step aside.
  const topicDetailMode = topicId != null && !timelineMode;
  const editTopic =
    topicEditId != null
      ? topicsQuery.data?.find((tp) => tp.id === topicEditId)
      : undefined;

  // A topic edit / rematch changes this list's membership; refetch the rows
  // and the article chips without disturbing unrelated caches. The backend
  // emits this through Tauri's event bus, so a DOM window listener never fires.
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))
      return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("topics-updated", () => {
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["article-topics"] });
      void qc.invalidateQueries({ queryKey: ["topic-articles"] });
      void qc.invalidateQueries({ queryKey: ["topic-timeline"] });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [qc]);
  const selectedId = useUi((s) => s.selectedArticleId);
  const openArticle = useUi((s) => s.openArticle);
  // A non-empty citation back stack means the reader is parked on an article
  // jumped to from inside a merged digest — the list must not touch its
  // filters or scroll (see the locate effect below).
  const readerBackStackLen = useUi((s) => s.readerBackStack.length);
  const pendingListRefresh = useUi((s) => s.pendingListRefresh);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshSpinTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (refreshSpinTimerRef.current !== null) {
        window.clearTimeout(refreshSpinTimerRef.current);
      }
    };
  }, []);
  const polishCopy = getReaderListPolishCopy(i18n.language);

  const translateSetting = useQuery({
    queryKey: ["setting", "translate_target_lang"],
    queryFn: () => api.getSetting("translate_target_lang"),
  });
  const translateEngineSetting = useQuery({
    queryKey: ["setting", "translate_engine"],
    queryFn: () => api.getSetting("translate_engine"),
  });
  const listTranslateModeSetting = useQuery({
    queryKey: ["setting", "list_translate_mode"],
    queryFn: () => api.getSetting("list_translate_mode"),
  });
  const targetLang = translateSetting.data || i18n.language;
  const translateEngine = translateEngineSetting.data || "llm";
  const translationSettingsReady =
    translateSetting.isFetched && translateEngineSetting.isFetched;
  const listTranslateMode =
    listTranslateModeSetting.data === "auto" ? "auto" : "off";
  const enqueueListTranslation = useListTranslation((s) => s.enqueue);

  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const feedById = useMemo(() => {
    const m: Record<number, Feed> = {};
    for (const f of feeds.data ?? []) m[f.id] = f;
    return m;
  }, [feeds.data]);

  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    article: ArticleSummary;
  } | null>(null);
  const {
    data: hover,
    open: openHover,
    scheduleClose: scheduleHoverClose,
    enterPopover: onHoverPopoverEnter,
    leavePopover: onHoverPopoverLeave,
    closeNow: closeHoverNow,
    resetDismissLatch: resetHoverDismissLatch,
  } = useHoverPopover<Hover>({ openDelayMs: 650, closeDelayMs: 150 });
  const [savingTranslateMode, setSavingTranslateMode] = useState(false);
  const savingTranslateModeRef = useRef(false);

  // Offset-anchored, *bidirectional* paging. `pageParam` is the row offset of a
  // page, so any page can be the starting one (`initialPageParam: listAnchor`).
  // Opening a deep article from search anchors here so the list loads only that
  // article's page; the user can then page newer (up) or older (down) from it.
  const browse = useInfiniteQuery({
    queryKey: [
      "articles",
      query,
      unreadOnly,
      sortOldest,
      listAnchor,
      triageFilter,
    ],
    initialPageParam: listAnchor,
    queryFn: ({ pageParam }) =>
      api.listArticles(
        query,
        unreadOnly,
        null,
        sortOldest,
        PAGE,
        pageParam as number,
        triageFilter,
      ),
    getNextPageParam: (last, allPages, lastParam, allPageParams) =>
      nextBrowseOffset(
        last,
        allPages,
        lastParam as number,
        (allPageParams[0] as number | undefined) ?? listAnchor,
        PAGE,
        query,
        unreadOnly,
      ),
    getPreviousPageParam: (_first, _all, firstParam) =>
      (firstParam as number) > 0
        ? Math.max(0, (firstParam as number) - PAGE)
        : undefined,
  });

  // The displayed window. When the AI importance ordering is active for this
  // exact list context (set from the reader's empty-state quick action), the
  // scored rows are shown score-descending ahead of the rest — a client-side
  // reorder of the loaded pages only; paging and the cache stay untouched.
  // `readCurrentItems` applies the same order, so J/K agrees with the view.
  // AI triage: a protected view (saved / read-later / dedup) never folds low
  // rows, and its pills are not rendered at all.
  const triageProtected =
    query.kind === "starred" ||
    query.kind === "readLater" ||
    query.kind === "aiDedup";
  const triageCounts = useQuery({
    queryKey: ["triage-counts", query, unreadOnly],
    queryFn: () => api.triageGetCounts(query, unreadOnly),
    enabled: !triageProtected,
  });
  const [triageRun, setTriageRun] = useState<{
    running: boolean;
    done: number;
    total: number;
    runId: string | null;
  }>({ running: false, done: 0, total: 0, runId: null });
  // A dismissible inline notice under the pills: partial parse failures (with a
  // retry) or a hard budget stop. Closed automatically on the next run.
  const [triageNotice, setTriageNotice] = useState<"partial" | "budget" | null>(
    null,
  );

  const startTriage = (includeFailed = false) => {
    if (triageRun.running) {
      if (triageRun.runId) void api.triageCancelRun(triageRun.runId);
      return;
    }
    const runId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `triage-${Date.now()}`;
    setTriageNotice(null);
    setTriageRun({ running: true, done: 0, total: 0, runId });
    void api
      .triageRunBatch(runId, query, unreadOnly, includeFailed, 48, (e) => {
        if (e.type === "started") {
          setTriageRun((s) => ({ ...s, total: e.data.total }));
        } else if (e.type === "batchDone") {
          setTriageRun((s) => ({
            ...s,
            done: e.data.done,
            total: e.data.total,
          }));
          void qc.invalidateQueries({ queryKey: ["triage-counts"] });
          void qc.invalidateQueries({ queryKey: ["articles"] });
          // A triage run re-tags articles, so a lane's members and stats move.
          void qc.invalidateQueries({ queryKey: ["topic-articles"] });
          void qc.invalidateQueries({ queryKey: ["topic-timeline"] });
        } else if (e.type === "budgetPaused") {
          setTriageNotice("budget");
        } else if (e.type === "done") {
          setTriageRun((s) => ({
            running: false,
            done: e.data.done,
            total: s.total,
            runId: null,
          }));
          void qc.invalidateQueries({ queryKey: ["triage-counts"] });
          void qc.invalidateQueries({ queryKey: ["articles"] });
          void qc.invalidateQueries({ queryKey: ["triage-low"] });
          void qc.invalidateQueries({ queryKey: ["topic-articles"] });
          void qc.invalidateQueries({ queryKey: ["topic-timeline"] });
          if (e.data.cancelled) {
            onToast(t("triage.cancelledToast"));
          } else if (e.data.done === 0) {
            onToast(t("triage.nothingToTriage"));
          } else {
            onToast(
              t("triage.doneToast", { count: e.data.done, high: e.data.high }),
            );
            if (e.data.failed > 0) setTriageNotice("partial");
          }
        }
      })
      .catch((err) => {
        setTriageRun({ running: false, done: 0, total: 0, runId: null });
        if ((err as { code?: string })?.code === "noAiKey") {
          useToasts.getState().push({
            text: t("triage.noAiConfigured"),
            tone: "default",
            priority: "high",
            duration: 8000,
            action: {
              label: t("triage.openAiSettings"),
              run: () => dispatchOpenSettings("ai"),
            },
          });
        } else {
          reportError(err);
        }
      });
  };

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))
      return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<string>("triage-updated", (e) => {
      // Counts and the drawer queue are safe to refresh immediately. The main
      // list is not: a silent post-refresh triage run can fold rows away under
      // a user who is mid-read, so queue it behind `pendingListRefresh` (the
      // same protection App.tsx uses for feeds-updated).
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["triage-low"] });
      if (e.payload === "background") {
        useUi.getState().markListRefreshPending();
      } else {
        void qc.invalidateQueries({ queryKey: ["articles"] });
      }
    }).then((fn) => {
      // The component may unmount before `listen` resolves; in that case
      // unregister immediately instead of leaking the listener.
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [qc]);

  const importanceOrder = useUi((s) => s.importanceOrder);
  const isImportanceReordered = Boolean(
    importanceOrder &&
      importanceOrder.key ===
        currentListKey(query, unreadOnly, sortOldest, triageFilter),
  );
  const [readingTimeBucket, setReadingTimeBucket] =
    useState<ReadingTimeBucket>("all");
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset local reading-time filter when switching list scope
  useEffect(() => {
    setReadingTimeBucket("all");
  }, [query.kind, "value" in query ? query.value : undefined]);
  const allLoadedItems: ArticleSummary[] = useMemo(() => {
    // Offset paging can return a row the cache already holds when a
    // background refresh is parked and a later page is read against the live
    // database (see dedupeById) — the view must show each article once, and
    // J/K follows the same deduped order via readCurrentItems.
    const flat = dedupeById(browse.data?.pages.flat() ?? []);
    if (isImportanceReordered && importanceOrder) {
      return applyIdOrder(flat, importanceOrder.ids);
    }
    return flat;
  }, [browse.data, importanceOrder, isImportanceReordered]);
  const readingTimeCounts = useMemo(
    () => countReadingTimeBuckets(allLoadedItems),
    [allLoadedItems],
  );
  const items: ArticleSummary[] = useMemo(
    () => filterArticlesByReadingTime(allLoadedItems, readingTimeBucket),
    [allLoadedItems, readingTimeBucket],
  );
  const readingTimeCopy = getReadingTimeCopy(i18n.language);
  const isListRefreshing =
    manualRefreshing || (browse.isRefetching && !browse.isFetchingNextPage);
  const handleRefreshList = useCallback(() => {
    useUi.getState().consumePendingListRefresh();
    if (useUi.getState().listAnchor !== 0) useUi.getState().setListAnchor(0);
    setManualRefreshing(true);
    virtRef.current?.scrollToOffset(0);
    if (refreshSpinTimerRef.current !== null) {
      clearTimeout(refreshSpinTimerRef.current);
      refreshSpinTimerRef.current = null;
    }
    void Promise.all([
      qc.invalidateQueries({ queryKey: ["articles"] }),
      qc.invalidateQueries({ queryKey: ["triage-counts"] }),
    ]).finally(() => {
      refreshSpinTimerRef.current = window.setTimeout(() => {
        refreshSpinTimerRef.current = null;
        setManualRefreshing(false);
      }, 320);
    });
  }, [qc]);
  const hasActiveReadingTimeFilter =
    !timelineMode && !topicDetailMode && readingTimeBucket !== "all";
  // Global row offset of `items[0]` — the param of the earliest loaded page
  // (which can sit below the anchor once the user pages upward). Global index
  // of `items[k]` is `baseOffset + k`, the bridge between the virtual list's
  // local indices and the backend's absolute positions (`article_index`).
  const baseOffset =
    (browse.data?.pageParams?.[0] as number | undefined) ?? listAnchor;

  // Triage shortcuts: Alt+1–4 pick a pill, Shift+R rescues the selected low
  // article. Physical `e.code` matters — a remapped layout still maps Digit1
  // to the same concept — and IME composition keys are never ours.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const rescueSelectedLow = () => {
      const art = items.find((a) => a.id === selectedId);
      if (art?.triage?.status !== "low") {
        // Command palette and Shift+R share this handler; never fail silently.
        toast.show(t("triage.selectLowFirst"));
        return;
      }
      void api
        .triageRescueArticle(art.id)
        .then(() => {
          toast.show(t("triage.rescuedToast"));
          void qc.invalidateQueries({ queryKey: ["articles"] });
          void qc.invalidateQueries({ queryKey: ["article", art.id] });
          void qc.invalidateQueries({ queryKey: ["triage-counts"] });
          void qc.invalidateQueries({ queryKey: ["triage-low"] });
        })
        .catch(reportError);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const st = useUi.getState();
      if (st.recordingShortcut) return;
      if (isEditableTarget(e.target)) return;
      if (hasActiveOverlay()) return;
      const shortcutOpts = {
        overrides: st.shortcutOverrides,
        characterShortcutsMode: st.prefs.characterShortcutsMode,
      };
      const map: Record<string, TriageFilter> = {
        Digit1: "all",
        Digit2: "pick",
        Digit3: "untriaged",
        Digit4: "low",
      };
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && map[e.code]) {
        if (triageProtected) return;
        e.preventDefault();
        setTriageFilter(map[e.code]);
        return;
      }
      if (
        query.kind === "topic" &&
        // A topic modal is a surface of its own: a T meant for it (or a stray
        // one on its buttons) must not flip the view behind it.
        st.topicModalCount === 0 &&
        matchesShortcut(e, "topic-view-mode", shortcutOpts)
      ) {
        e.preventDefault();
        setTopicViewMode(topicViewMode === "list" ? "timeline" : "list");
        return;
      }
      if (matchesShortcut(e, "triage-rescue", shortcutOpts)) {
        if (items.find((a) => a.id === selectedId)?.triage?.status !== "low")
          return;
        e.preventDefault();
        rescueSelectedLow();
      }
    };
    const onRun = () => {
      if (!triageProtected) startTriage();
      else toast.show(t("triage.runUnavailable"));
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("papr:triage-run", onRun);
    window.addEventListener("papr:triage-rescue", rescueSelectedLow);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("papr:triage-run", onRun);
      window.removeEventListener("papr:triage-rescue", rescueSelectedLow);
    };
  }, [
    items,
    selectedId,
    triageProtected,
    setTriageFilter,
    qc,
    t,
    triageRun.running,
    query,
    topicViewMode,
    setTopicViewMode,
  ]);

  const lowCount = triageCounts.data?.lowReview ?? 0;

  // The palette and `Alt+D` can toggle the drawer from any view. When the
  // drawer is not rendered (protected view, triage pill, or empty low-priority
  // queue where TriageDrawer is intentionally not mounted/loaded), answer here
  // instead of silently dropping the command.
  useEffect(() => {
    if (!triageProtected && triageFilter === "all") return;
    const onToggle = () => toast.show(t("triage.drawerUnavailable"));
    window.addEventListener("papr:triage-toggle-drawer", onToggle);
    return () =>
      window.removeEventListener("papr:triage-toggle-drawer", onToggle);
  }, [triageProtected, triageFilter, t]);

  const emptyDrawerEnabled =
    !triageProtected &&
    triageFilter === "all" &&
    !timelineMode &&
    lowCount <= 0;

  useEffect(() => {
    if (!emptyDrawerEnabled) return;
    const handleToggle = () => {
      pushTriageDrawerEmptyToast(t("triage.drawerEmpty"));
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
  }, [emptyDrawerEnabled, t]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const [galleryColumnsState, setGalleryColumnsState] = useState(1);

  const activeFeed = query.kind === "feed" ? feedById[query.value] : undefined;
  const effectiveViewMode = resolveEffectiveViewMode(
    query,
    activeFeed,
    viewMode,
  );
  const isGallery = effectiveViewMode === "gallery";

  useEffect(() => {
    if (!isGallery) {
      setGalleryColumnsState(1);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) {
        const nextCols = computeGalleryColumns(w);
        if (galleryColumnsRef.current !== nextCols) {
          setGalleryColumnsState(nextCols);
        }
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isGallery]);

  const galleryColumns = isGallery ? galleryColumnsState : 1;
  const galleryColumnsRef = useRef(galleryColumns);
  galleryColumnsRef.current = galleryColumns;

  const useDateGroups =
    !isGallery && !isImportanceReordered && items.length > 0;
  const grouped = useMemo(
    () =>
      useDateGroups
        ? buildArticleListRows(items)
        : { rows: [], articleIdToRowIndex: new Map<number, number>() },
    [useDateGroups, items],
  );
  const { transitionHeaderByArticleIdx, groupHeaderByArticleIdx } =
    useMemo(() => {
      const transitionMap = new Map<
        number,
        Extract<(typeof grouped.rows)[number], { kind: "header" }>
      >();
      const sectionMap = new Map<
        number,
        Extract<(typeof grouped.rows)[number], { kind: "header" }>
      >();
      let currentHeader: Extract<
        (typeof grouped.rows)[number],
        { kind: "header" }
      > | null = null;
      let seenFirstHeader = false;
      for (const row of grouped.rows) {
        if (row.kind === "header") {
          currentHeader = row;
          if (!seenFirstHeader) {
            seenFirstHeader = true;
          }
        } else if (currentHeader) {
          sectionMap.set(row.articleIndex, currentHeader);
          if (
            row.articleIndex > 0 &&
            currentHeader.firstArticleId === row.article.id
          ) {
            transitionMap.set(row.articleIndex, currentHeader);
          }
        }
      }
      return {
        transitionHeaderByArticleIdx: transitionMap,
        groupHeaderByArticleIdx: sectionMap,
      };
    }, [grouped.rows]);
  const ageGroupCopy = getArticleListAgeGroupCopy(i18n.language);

  const virtualRowCount = isGallery
    ? Math.ceil(items.length / galleryColumns)
    : items.length;

  const bulkBarVisible =
    !timelineMode &&
    !topicDetailMode &&
    (multiSelectMode || selectedArticleIds.size > 0);
  const rowEstimate =
    effectiveViewMode === "gallery"
      ? 236
      : effectiveViewMode === "card"
        ? hideListSummary
          ? 276
          : 320
        : hideListSummary
          ? density === "compact"
            ? 54
            : density === "spacious"
              ? 80
              : 66
          : density === "compact"
            ? 78
            : density === "spacious"
              ? 122
              : 98;
  const virt = useVirtualizer({
    count: virtualRowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      useDateGroups && transitionHeaderByArticleIdx.has(index)
        ? rowEstimate + DATE_GROUP_HEADER_HEIGHT
        : rowEstimate,
    overscan: 8,
    scrollPaddingEnd: bulkBarVisible ? 116 : 0,
  });
  const vItems = virt.getVirtualItems();
  const lastVirtualIndex = vItems.at(-1)?.index ?? -1;
  const stickyGroupHeader = useMemo(() => {
    if (!useDateGroups || grouped.rows.length === 0) return null;
    const scrollTop = virt.scrollOffset ?? 0;
    const topItem =
      vItems.find((vi) => vi.end > scrollTop) ?? vItems[0] ?? null;
    let topArticleIdx = topItem ? topItem.index : 0;
    if (
      topItem &&
      topArticleIdx > 0 &&
      transitionHeaderByArticleIdx.has(topArticleIdx) &&
      scrollTop < topItem.start + DATE_GROUP_HEADER_HEIGHT
    ) {
      topArticleIdx -= 1;
    }
    return (
      groupHeaderByArticleIdx.get(topArticleIdx) ??
      findStickyGroupHeader(grouped.rows, 0)
    );
  }, [
    useDateGroups,
    grouped.rows,
    groupHeaderByArticleIdx,
    transitionHeaderByArticleIdx,
    vItems,
    virt.scrollOffset,
  ]);

  // Load the next page as the end approaches. Keyed on the last visible index
  // (a primitive) rather than `getVirtualItems()` — which returns a fresh
  // array every render and would re-run this effect unconditionally.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (
      lastVirtualIndex >= 0 &&
      lastVirtualIndex >= virtualRowCount - 6 &&
      browse.hasNextPage &&
      !browse.isFetchingNextPage &&
      !browse.isFetchNextPageError
    ) {
      browse.fetchNextPage();
    }
  }, [
    lastVirtualIndex,
    virtualRowCount,
    browse.hasNextPage,
    browse.isFetchingNextPage,
    browse.isFetchNextPageError,
  ]);

  // Load the previous (newer) page as the top approaches — only ever non-empty
  // when the list is anchored mid-feed (an article opened from search), so a
  // normal newest-first browse never triggers it.
  // Ids the list holds *before* the fetch (see the scroll compensation below).
  const prevPageIdsRef = useRef<readonly number[] | null>(null);
  // The row under the viewport's top edge: captured at trigger time and
  // re-captured on every scroll while the fetch is in flight (the user keeps
  // scrolling before the page lands, so the trigger-time row may be far above
  // the viewport by then). After the page lands, the compensation is this
  // anchor's index shift in the recomputed order — not the raw count of new
  // rows, which over-scrolls once the importance ordering is active (new
  // unscored rows sort behind already-scored ones, leaving a scored top row
  // exactly where it was).
  const {
    anchorRef: prevAnchorRef,
    captureAnchor: capturePrevAnchor,
    beginTracking: beginPrevTracking,
  } = useViewportAnchor({
    scrollRef,
    virtualizer: virt,
    items,
    columnsPerRow: galleryColumns,
    tracking: browse.isFetchingPreviousPage,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const first = virt.getVirtualItems()[0];
    if (
      first &&
      first.index <= 5 &&
      browse.hasPreviousPage &&
      !browse.isFetchingPreviousPage
    ) {
      // The page that comes back can overlap these rows (OFFSET paging under
      // a parked refresh — see dedupeById); the overlap is exactly what the
      // compensation must not count as newly prepended rows.
      prevPageIdsRef.current = (browse.data?.pages.flat() ?? []).map(
        (a) => a.id,
      );
      // The row actually at the viewport's top edge — `first` can sit up to
      // `overscan` rows above it. Left unset when unresolvable; the
      // compensation then falls back to the overlap-aware row count. While
      // the fetch is out, useViewportAnchor keeps re-capturing on scroll, so
      // the compensation below uses the last row the user looked at.
      capturePrevAnchor();
      // Start the re-capture tracking synchronously, in this same tick —
      // before the request — rather than waiting for the
      // `isFetchingPreviousPage` flip's effect, which React commits only
      // after the repaint. A scroll dispatched in that window would otherwise
      // go uncaptured, and if it was the user's last one before the page
      // landed, the compensation would compute from the stale trigger-time
      // anchor instead of the row they ended up on.
      beginPrevTracking();
      browse.fetchPreviousPage();
    }
  }, [
    virt.range?.startIndex,
    browse.hasPreviousPage,
    browse.isFetchingPreviousPage,
  ]);

  // Prepending a newer page shifts loaded rows down, so the viewport would
  // jump. Before paint, compute the anchor row's new offset from the
  // virtualizer and adjust scrollTop so the row stays at the exact same
  // `offsetInViewport` it held before the prepend. Because newly prepended
  // variable-height cards / bilingual rows initially report `rowEstimate` and
  // settle to their measured heights on the next frame(s), keep a short-lived
  // reconciliation handle that re-pins the anchor row whenever `totalSize`
  // shifts until measurements settle or the user scrolls.
  const prevBaseRef = useRef(baseOffset);
  const listSigRef = useRef("");
  const pendingPrependAnchorRef = useRef<{
    id: number;
    index: number;
    offsetInViewport: number;
    lastAppliedScrollTop: number;
  } | null>(null);
  const prependSettleTimerRef = useRef<number | null>(null);
  const clearPendingPrependAnchor = useCallback(() => {
    pendingPrependAnchorRef.current = null;
    if (prependSettleTimerRef.current != null) {
      window.clearTimeout(prependSettleTimerRef.current);
      prependSettleTimerRef.current = null;
    }
  }, []);
  const schedulePrependSettle = useCallback(() => {
    if (prependSettleTimerRef.current != null) {
      window.clearTimeout(prependSettleTimerRef.current);
    }
    prependSettleTimerRef.current = window.setTimeout(() => {
      prependSettleTimerRef.current = null;
      pendingPrependAnchorRef.current = null;
    }, 250);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useLayoutEffect(() => {
    const sig = `${JSON.stringify(query)}|${unreadOnly}|${sortOldest}|${listAnchor}`;
    const prev = prevBaseRef.current;
    prevBaseRef.current = baseOffset;
    if (sig !== listSigRef.current) {
      listSigRef.current = sig;
      // A new list context invalidates whatever was captured for the old one —
      // drop the anchor and the id snapshot so a later prepend in this list
      // can't consume stale capture.
      prevAnchorRef.current = null;
      prevPageIdsRef.current = null;
      clearPendingPrependAnchor();
      return; // new list context — not a prepend, don't touch the scroll
    }
    if (baseOffset < prev) {
      const el = scrollRef.current;
      if (el) {
        const known = prevPageIdsRef.current;
        const fallback = known
          ? countNewRows(known, browse.data?.pages[0] ?? [])
          : prev - baseOffset;
        const anchor = prevAnchorRef.current;
        prevPageIdsRef.current = null;
        prevAnchorRef.current = null;

        const anchorAfter =
          anchor != null ? items.findIndex((row) => row.id === anchor.id) : -1;
        const cols = Math.max(1, galleryColumns);
        if (anchor != null && anchorAfter >= 0) {
          // Map article index to virtual row index (1:1 in list/card, row-grouped in gallery).
          const anchorRowAfter = Math.floor(anchorAfter / cols);
          // Ensure measurementsCache covers the newly prepended range before
          // reading the anchor row's start offset.
          virt.getTotalSize();
          const measuredStart =
            virt.measurementsCache[anchorRowAfter]?.start ??
            virt.getOffsetForIndex(anchorRowAfter, "start")?.[0];
          if (measuredStart != null) {
            const targetScrollTop = Math.max(
              0,
              measuredStart - anchor.offsetInViewport,
            );
            pendingPrependAnchorRef.current = {
              id: anchor.id,
              index: anchorAfter,
              offsetInViewport: anchor.offsetInViewport,
              lastAppliedScrollTop: targetScrollTop,
            };
            el.scrollTop = targetScrollTop;
            pendingPrependAnchorRef.current.lastAppliedScrollTop = el.scrollTop;
            lastScrollTopRef.current = el.scrollTop;
            schedulePrependSettle();
          } else {
            const addedRows = Math.max(
              0,
              anchorRowAfter - Math.floor(anchor.index / cols),
            );
            el.scrollTop += addedRows * rowEstimate;
            lastScrollTopRef.current = el.scrollTop;
          }
        } else {
          const addedArticles = scrollCompensation(
            anchor ? anchor.index : null,
            anchor ? anchor.id : null,
            items,
            fallback,
          );
          const addedRows = Math.ceil(addedArticles / cols);
          el.scrollTop += addedRows * rowEstimate;
          lastScrollTopRef.current = el.scrollTop;
        }
      }
    }
    // `items` is read for the anchor lookup; it changes whenever `browse.data`
    // does, so a landing prepend always sees the freshly recomputed order.
  }, [
    baseOffset,
    items,
    query,
    unreadOnly,
    sortOldest,
    listAnchor,
    rowEstimate,
    galleryColumns,
  ]);

  // The article we're keeping in view. A one-shot scroll lands on *estimated*
  // row heights when the list hasn't measured yet — fatal for long rows (an
  // article-as-a-site page), which settle far from their estimate, leaving the
  // target off-screen. So instead of scrolling once and locking, we keep the
  // article in view, re-checking every time the total size shifts (rows
  // measuring, images loading) until it stops moving. `align: "auto"` only
  // scrolls when the row isn't already fully visible, so *clicking* a visible
  // row never jolts the list — it just opens.
  const [reveal, setReveal] = useState<number | null>(null);
  const totalSize = virt.getTotalSize();

  // Reconcile prepend anchor position as newly prepended rows (cards,
  // multi-line bilingual titles) report their real measured heights.
  // biome-ignore lint/correctness/useExhaustiveDependencies: totalSize drives reconciliation when virtualizer measurements settle
  useLayoutEffect(() => {
    const pending = pendingPrependAnchorRef.current;
    const el = scrollRef.current;
    if (!pending || !el) return;
    // If the user scrolled away from the compensated position, stop fighting
    // their scroll input immediately.
    if (Math.abs(el.scrollTop - pending.lastAppliedScrollTop) > 1.5) {
      clearPendingPrependAnchor();
      return;
    }
    const idx =
      items[pending.index]?.id === pending.id
        ? pending.index
        : items.findIndex((row) => row.id === pending.id);
    if (idx < 0) {
      clearPendingPrependAnchor();
      return;
    }
    const rowIdx = Math.floor(idx / Math.max(1, galleryColumns));
    const measuredStart =
      virt.measurementsCache[rowIdx]?.start ??
      virt.getOffsetForIndex(rowIdx, "start")?.[0];
    if (measuredStart == null) return;
    const targetScrollTop = Math.max(
      0,
      measuredStart - pending.offsetInViewport,
    );
    if (Math.abs(el.scrollTop - targetScrollTop) > 0.5) {
      el.scrollTop = targetScrollTop;
      pending.index = idx;
      pending.lastAppliedScrollTop = el.scrollTop;
      schedulePrependSettle();
    }
  }, [
    totalSize,
    items,
    galleryColumns,
    clearPendingPrependAnchor,
    schedulePrependSettle,
  ]);

  // Cancel any pending prepend reconciliation on user interaction or unmount.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return () => clearPendingPrependAnchor();
    const cancel = () => {
      if (pendingPrependAnchorRef.current) clearPendingPrependAnchor();
    };
    el.addEventListener("wheel", cancel, { passive: true });
    el.addEventListener("pointerdown", cancel, { passive: true });
    el.addEventListener("touchstart", cancel, { passive: true });
    return () => {
      el.removeEventListener("wheel", cancel);
      el.removeEventListener("pointerdown", cancel);
      el.removeEventListener("touchstart", cancel);
      clearPendingPrependAnchor();
    };
  }, [clearPendingPrependAnchor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (reveal == null) return;
    // Citation navigation owns the viewport while the back stack is open —
    // a reveal booked just before the hop (e.g. the digest we jumped away
    // from) must not scroll the list back mid-navigation.
    if (useUi.getState().readerBackStack.length > 0) return;
    const i = items.findIndex((a) => a.id === reveal);
    if (i < 0) return; // not loaded into the window yet — wait
    const targetVirtualIndex = isGallery ? Math.floor(i / galleryColumns) : i;
    virt.scrollToIndex(targetVirtualIndex, { align: "auto" });
  }, [reveal, items, totalSize, isGallery, galleryColumns]);

  // Entering citation navigation retires any pending reveal outright, so a
  // later items/totalSize change can't resurrect the stale scroll either.
  useEffect(() => {
    if (readerBackStackLen > 0) setReveal(null);
  }, [readerBackStackLen]);

  // Hand control back the instant the user drives the list themselves, so we
  // never fight their scroll while a long page is still settling. A safety
  // deadline releases too, in case the size never stops changing.
  useReleaseRevealOnInteract(scrollRef, reveal, () => setReveal(null));

  // Reveal the selected article. The common case (keyboard nav, clicking a row)
  // finds it already loaded and just scrolls. The hard case is an article
  // opened from search: selecting it also switches feed, and it may live far
  // below the first loaded page — or be hidden by the "unread only" filter. We
  // ask the backend for its position under the current filters and page the
  // virtual list down to it (see the locate effect below); if it's filtered out
  // (null), drop the unread filter so it rejoins the list and locate again.
  const revealedForRef = useRef<number | null>(null);
  const lookupRef = useRef<string | null>(null);
  const [locate, setLocate] = useState<{ id: number; rank: number } | null>(
    null,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (readerBackStackLen > 0) return;
    if (selectedId == null) return;
    if (revealedForRef.current === selectedId) return;
    // In a topic sub-view the generic list is hidden (its rows and filters
    // belong to TopicDetailList / the timeline), so locating against its cache
    // would scroll invisible rows and could drop the unread filter on the list
    // behind. Neither view needs the generic locate: their own rows are keyed
    // by the same selection.
    if (topicId != null) return;
    const i = items.findIndex((a) => a.id === selectedId);
    if (i >= 0) {
      revealedForRef.current = selectedId;
      setLocate(null);
      setReveal(selectedId);
      return;
    }
    // Not in the loaded window. Locate read-agnostically: an "unread only" view
    // can't reliably hold the article we're opening (it may already be read, or
    // get marked read on open, and then the page query filters it right back
    // out), so switch to "all" first, then page to it. Only reached for an
    // article below the loaded window — a recent one is already in view.
    // Bind the lookup cache to the full list context, not just the article id:
    // switching `all` → `low` must retry a lookup that previously returned null.
    const lookupKey = `${selectedId}|${JSON.stringify(query)}|${unreadOnly}|${sortOldest}|${triageFilter}`;
    if (lookupRef.current === lookupKey) return;
    if (unreadOnly) {
      toggleUnreadOnly();
      return;
    }
    lookupRef.current = lookupKey;
    const target = selectedId;
    api
      .articleIndex(query, false, sortOldest, target, triageFilter)
      .then((rank) => {
        if (useUi.getState().selectedArticleId !== target) return;
        if (rank != null) setLocate({ id: target, rank });
      })
      .catch(() => {});
  }, [
    selectedId,
    items,
    readerBackStackLen,
    query,
    unreadOnly,
    sortOldest,
    triageFilter,
    topicId,
  ]);

  // Drive the located article into view. If it's outside the loaded window,
  // jump the paging anchor to its page so the list reloads *only* there (rather
  // than every page above it); once that page is in, Effect above scrolls to it.
  useEffect(() => {
    if (!locate) return;
    if (locate.id !== selectedId) {
      setLocate(null);
      return;
    }
    const local = locate.rank - baseOffset;
    if (local >= 0 && local < items.length) {
      revealedForRef.current = locate.id;
      setReveal(locate.id);
      setLocate(null);
      return;
    }
    const targetAnchor = Math.floor(locate.rank / PAGE) * PAGE;
    if (listAnchor !== targetAnchor)
      useUi.getState().setListAnchor(targetAnchor);
    // else: anchor already at the target page, still loading — wait for `items`.
  }, [locate, selectedId, items, baseOffset, listAnchor]);

  // A new query or filter rebuilds the list, so any in-flight locate is stale —
  // clear it and allow a fresh lookup under the new filters.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    lookupRef.current = null;
    setLocate(null);
  }, [query, unreadOnly, sortOldest]);

  // Drain a background-refresh backlog (see `pendingListRefresh` in the store
  // and the listeners in App.tsx). While the user stays parked on one list the
  // backlog is ignored — refetching mid-read would yank the rows they're
  // looking at. The moment the list context changes (feed / folder / tag /
  // filter / sort / anchor) — or the pane remounts — they have left the list
  // that was being protected, so the queued invalidate fires and the fresh
  // data is there for the new list. The signature ref (not state) guards
  // against StrictMode's double effect run consuming it twice.
  const listKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const sig = `${JSON.stringify(query)}|${unreadOnly}|${sortOldest}|${listAnchor}`;
    if (listKeyRef.current === sig) return;
    listKeyRef.current = sig;
    if (useUi.getState().consumePendingListRefresh()) {
      qc.invalidateQueries({ queryKey: ["articles"] });
    }
  }, [query, unreadOnly, sortOldest, listAnchor, qc]);

  // Refs for auto-mark-read on list scroll & hover so timers and scroll
  // listeners stay stable across renders and never fire duplicate requests.
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const virtRef = useRef(virt);
  virtRef.current = virt;
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const multiSelectModeRef = useRef(multiSelectMode);
  multiSelectModeRef.current = multiSelectMode;
  const browseBusyRef = useRef(
    browse.isLoading || browse.isFetchingPreviousPage,
  );
  browseBusyRef.current = browse.isLoading || browse.isFetchingPreviousPage;

  const autoReadInFlightRef = useRef<Set<number>>(new Set());
  const scrollMarkQueueRef = useRef<Set<number>>(new Set());
  const scrollMarkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverMarkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollTopRef = useRef(0);

  const cancelHoverMarkRead = useCallback(() => {
    if (hoverMarkTimerRef.current !== null) {
      clearTimeout(hoverMarkTimerRef.current);
      hoverMarkTimerRef.current = null;
    }
  }, []);

  const clearScrollMarkQueue = useCallback(() => {
    if (scrollMarkTimerRef.current !== null) {
      clearTimeout(scrollMarkTimerRef.current);
      scrollMarkTimerRef.current = null;
    }
    scrollMarkQueueRef.current.clear();
  }, []);

  const flushScrollMarkQueue = useCallback(() => {
    scrollMarkTimerRef.current = null;
    const queued = Array.from(scrollMarkQueueRef.current);
    scrollMarkQueueRef.current.clear();
    if (queued.length === 0) return;

    const currentById = new Map<number, ArticleSummary>();
    for (const item of itemsRef.current) {
      currentById.set(item.id, item);
    }
    const idsToMark = queued.filter((id) => {
      if (autoReadInFlightRef.current.has(id)) return false;
      const item = currentById.get(id);
      return item != null && !item.isRead;
    });
    if (idsToMark.length === 0) return;

    for (const id of idsToMark) {
      autoReadInFlightRef.current.add(id);
    }
    void actionsRef.current.setManyRead(idsToMark, true).finally(() => {
      for (const id of idsToMark) {
        autoReadInFlightRef.current.delete(id);
      }
    });
  }, []);

  // Reset scroll-tracking baseline and cancel pending auto-read timers whenever
  // the list context changes (switching feed/folder/tag/filter/sort/anchor) or
  // when toggling the setting so switching views can never misfire.
  const listContextSig = `${currentListKey(query, unreadOnly, sortOldest, triageFilter)}::${listAnchor}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset baseline explicitly on list context & mode changes
  useEffect(() => {
    lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    clearScrollMarkQueue();
    cancelHoverMarkRead();
  }, [
    listContextSig,
    markReadOnListScroll,
    markReadOnHover,
    multiSelectMode,
    clearScrollMarkQueue,
    cancelHoverMarkRead,
  ]);

  useEffect(() => {
    return () => {
      clearScrollMarkQueue();
      cancelHoverMarkRead();
    };
  }, [clearScrollMarkQueue, cancelHoverMarkRead]);

  // Dismiss any hover preview when the list scrolls so a detached or shifted
  // row never leaves a stale preview floating over unrelated rows. Also drive
  // opt-in "mark as read on list scroll" when scrolling downward past unread rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reattach listener when .list-scroll remounts after exiting timeline/topic view
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    lastScrollTopRef.current = el.scrollTop;
    const onScroll = () => {
      closeHoverNow();
      cancelHoverMarkRead();

      const currentTop = el.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = currentTop;

      if (
        !markReadOnListScroll ||
        multiSelectModeRef.current ||
        browseBusyRef.current ||
        revealRef.current != null ||
        pendingPrependAnchorRef.current != null ||
        currentTop <= prevTop
      ) {
        return;
      }

      const currentItems = itemsRef.current;
      const virtualItems = virtRef.current.getVirtualItems();
      const cols = Math.max(1, galleryColumnsRef.current);
      let added = false;
      for (const vi of virtualItems) {
        // Only mark rows that completely crossed above the top edge during this
        // downward scroll step (`end <= currentTop` and `end > prevTop`).
        if (vi.end <= currentTop && vi.end > prevTop) {
          const startIdx = vi.index * cols;
          const endIdx = Math.min(startIdx + cols, currentItems.length);
          for (let idx = startIdx; idx < endIdx; idx++) {
            const article = currentItems[idx];
            if (
              article &&
              !article.isRead &&
              !autoReadInFlightRef.current.has(article.id)
            ) {
              scrollMarkQueueRef.current.add(article.id);
              added = true;
            }
          }
        }
      }
      if (added) {
        if (scrollMarkTimerRef.current !== null) {
          clearTimeout(scrollMarkTimerRef.current);
        }
        scrollMarkTimerRef.current = setTimeout(
          flushScrollMarkQueue,
          SCROLL_MARK_READ_DEBOUNCE_MS,
        );
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [
    closeHoverNow,
    cancelHoverMarkRead,
    markReadOnListScroll,
    flushScrollMarkQueue,
    timelineMode,
    topicDetailMode,
  ]);

  // Dismiss any hover preview (shown or still pending) when the list contents
  // change — switching feed/folder/tag, or toggling the unread / sort filters.
  // The hovered row is unmounted by the re-render without firing `mouseleave`,
  // so without this the preview lingers over the new list (or a pending timer
  // fires later and measures a now-detached row, placing the preview at 0,0).
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    closeHoverNow();
  }, [query, unreadOnly, sortOldest, closeHoverNow]);

  // Jump back to the top of the list whenever the sidebar selection changes.
  // The scroll container stays mounted across the query swap, so without this
  // a new feed/folder/tag opens scrolled to wherever the *previous* list was
  // left — burying its newest articles below the fold. `scrollToOffset(0)`
  // also resets the virtualizer's internal offset, keeping its rendered window
  // in sync with the DOM scroll position. Skipped when the query change came
  // from opening a specific article (search → feed + article in one step), so
  // the selected-article scroll above isn't overridden back to the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (selectedId == null) virt.scrollToOffset(0);
  }, [query]);

  const [markingAll, setMarkingAll] = useState(false);
  const [confirmMarkAll, setConfirmMarkAll] = useState(false);
  const [confirmDeleteDigestId, setConfirmDeleteDigestId] = useState<
    number | null
  >(null);
  const [confirmCleanReadDigests, setConfirmCleanReadDigests] = useState(false);
  const [cleaningDigests, setCleaningDigests] = useState(false);
  const markingAllRef = useRef(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkBusyRef = useRef(false);

  const markAll = async () => {
    if (markingAllRef.current) return;
    markingAllRef.current = true;
    setMarkingAll(true);
    try {
      const changedIds = await api.markAllRead(query);
      actions.refreshAfterBulk();
      if (changedIds.length > 0) {
        pushMarkReadUndoToast({
          text: t("articleList.markedReadToast", { count: changedIds.length }),
          changedIds,
          onAfterRestore: actions.refreshAfterBulk,
        });
      } else {
        onToast(t("articleList.nothingToMark"));
      }
    } catch (e) {
      reportError(e);
    } finally {
      markingAllRef.current = false;
      setMarkingAll(false);
    }
  };

  const markDirection = async (
    anchorArticleId: number,
    direction: MarkDirection,
  ) => {
    if (markingAllRef.current) return;
    markingAllRef.current = true;
    setMarkingAll(true);
    try {
      const changedIds = await api.markDirectionRead(
        query,
        unreadOnly,
        sortOldest,
        triageFilter,
        anchorArticleId,
        direction,
      );
      actions.refreshAfterBulk();
      if (changedIds.length > 0) {
        pushMarkReadUndoToast({
          text: t("articleList.markedReadToast", { count: changedIds.length }),
          changedIds,
          onAfterRestore: actions.refreshAfterBulk,
        });
      } else {
        onToast(t("articleList.nothingToMark"));
      }
    } catch (e) {
      reportError(e);
    } finally {
      markingAllRef.current = false;
      setMarkingAll(false);
    }
  };

  const selectedIdsArray = useMemo(
    () => Array.from(selectedArticleIds),
    [selectedArticleIds],
  );
  const selectedLoadedItems = useMemo(
    () => items.filter((item) => selectedArticleIds.has(item.id)),
    [items, selectedArticleIds],
  );
  const allSelectedStarred =
    selectedLoadedItems.length > 0 &&
    selectedLoadedItems.every((item) => item.isStarred);
  const allSelectedReadLater =
    selectedLoadedItems.length > 0 &&
    selectedLoadedItems.every((item) => item.readLater);

  const runBulkAction = async (
    kind: "read" | "unread" | "star" | "unstar" | "readLater" | "unReadLater",
  ) => {
    if (bulkBusyRef.current || selectedIdsArray.length === 0) return;
    bulkBusyRef.current = true;
    setBulkBusy(true);
    const ids = [...selectedIdsArray];
    try {
      if (kind === "read") {
        const changedIds = await api.markArticlesReadIds(ids, true);
        actions.refreshAfterBulk();
        clearArticleSelection();
        if (changedIds.length > 0) {
          pushMarkReadUndoToast({
            text: t("articleList.markedReadToast", {
              count: changedIds.length,
            }),
            changedIds,
            onAfterRestore: actions.refreshAfterBulk,
          });
        } else {
          onToast(t("articleList.nothingToMark"));
        }
      } else if (kind === "unread") {
        const changed = await api.markArticlesRead(ids, false);
        actions.refreshAfterBulk();
        clearArticleSelection();
        onToast(
          changed > 0
            ? t("articleList.bulkUpdatedToast", { count: changed })
            : t("articleList.nothingToMark"),
        );
      } else if (kind === "star" || kind === "unstar") {
        const changed = await api.markArticlesStarred(ids, kind === "star");
        actions.refreshAfterBulk();
        clearArticleSelection();
        onToast(
          changed > 0
            ? t("articleList.bulkUpdatedToast", { count: changed })
            : t("articleList.nothingToMark"),
        );
      } else {
        const changed = await api.markArticlesReadLater(
          ids,
          kind === "readLater",
        );
        actions.refreshAfterBulk();
        clearArticleSelection();
        onToast(
          changed > 0
            ? t("articleList.bulkUpdatedToast", { count: changed })
            : t("articleList.nothingToMark"),
        );
      }
    } catch (e) {
      reportError(e);
    } finally {
      bulkBusyRef.current = false;
      setBulkBusy(false);
    }
  };

  const onRowClick = useCallback(
    (a: ArticleSummary, e: React.MouseEvent) => {
      if (e.shiftKey) {
        e.preventDefault();
        selectArticleRange(
          a.id,
          items.map((x) => x.id),
        );
        return;
      }
      if (e.metaKey || e.ctrlKey || multiSelectMode) {
        e.preventDefault();
        toggleArticleSelection(a.id);
        return;
      }
      openArticle(a.id);
    },
    [
      items,
      multiSelectMode,
      openArticle,
      selectArticleRange,
      toggleArticleSelection,
    ],
  );

  const leaveHover = useCallback(() => {
    cancelHoverMarkRead();
    resetHoverDismissLatch();
    scheduleHoverClose();
  }, [cancelHoverMarkRead, resetHoverDismissLatch, scheduleHoverClose]);
  const onHover = useCallback(
    (a: ArticleSummary, e: React.MouseEvent) => {
      cancelHoverMarkRead();
      if (
        markReadOnHover &&
        !multiSelectModeRef.current &&
        !a.isRead &&
        !autoReadInFlightRef.current.has(a.id)
      ) {
        const targetId = a.id;
        hoverMarkTimerRef.current = setTimeout(() => {
          hoverMarkTimerRef.current = null;
          if (multiSelectModeRef.current) return;
          if (autoReadInFlightRef.current.has(targetId)) return;
          const latest = itemsRef.current.find((item) => item.id === targetId);
          if (!latest || latest.isRead) return;
          autoReadInFlightRef.current.add(targetId);
          void actionsRef.current.setRead(targetId, true).finally(() => {
            autoReadInFlightRef.current.delete(targetId);
          });
        }, HOVER_MARK_READ_DELAY_MS);
      }
      if (
        e.target instanceof Element &&
        e.target.closest("[data-no-hover-preview]")
      ) {
        closeHoverNow();
        return;
      }
      // Hold the row element, not a rect snapshot: the preview only appears
      // 650ms later, and the list is scrollable — measuring at hover time would
      // anchor the preview to where the row *was*, so a scroll during the delay
      // (a common "scroll, then pause on a row" gesture) leaves it floating over
      // unrelated rows or off-screen. Re-measure inside the timer instead, when
      // the preview actually opens, so it tracks the row's live position.
      const row = e.currentTarget;
      openHover(() => {
        if (!row.isConnected) return null;
        const rect = row.getBoundingClientRect();
        return { article: a, top: rect.top + 4, left: rect.right + 12 };
      }, a.id);
    },
    [cancelHoverMarkRead, closeHoverNow, markReadOnHover, openHover],
  );
  const onRowContextMenu = useCallback(
    (a: ArticleSummary, e: React.MouseEvent) => {
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, article: a });
    },
    [],
  );

  const articleMenu = (a: ArticleSummary): MenuEntry[] => [
    ...(a.articleKind === "ai_merged"
      ? ([
          {
            icon: "arrow-left",
            label: t("dedup.undoMerge"),
            onClick: async () => {
              try {
                const res = await api.dedupUndoMerge(a.id);
                actions.refreshAfterBulk();
                // Keep the dedup bar and the reader back stack consistent:
                // the digest no longer exists, so no "open first" target,
                // id-list entry, or back entry may point at it.
                useDedupJob.getState().mergedDigestRemoved(a.id);
                useUi.getState().removeBackStackEntries([a.id]);
                if (useUi.getState().selectedArticleId === a.id) {
                  openArticle(res.restoredArticleIds[0] ?? null);
                }
                onToast(
                  t("dedup.undoneToast", {
                    count: res.restoredArticleIds.length,
                  }),
                );
              } catch (e) {
                reportError(e);
              }
            },
          },
          {
            icon: "trash",
            label: t("dedup.deleteDigest"),
            danger: true,
            onClick: () => setConfirmDeleteDigestId(a.id),
          },
          { separator: true },
        ] as MenuEntry[])
      : []),
    {
      icon: "open",
      label: t("articleList.menuOpen"),
      shortcut: "⏎",
      onClick: () => openArticle(a.id),
    },
    ...(isSafeWebUrl(a.url)
      ? ([
          {
            icon: "globe",
            label: t("articleList.menuOpenInBrowser"),
            shortcut: modCombo("O"),
            onClick: () => {
              if (isSafeWebUrl(a.url)) {
                openUrl(a.url).catch(() => {});
              }
            },
          },
        ] as MenuEntry[])
      : []),
    { separator: true },
    {
      icon: a.isStarred ? "star-fill" : "star",
      label: a.isStarred
        ? t("articleList.menuUnstar")
        : t("articleList.menuStar"),
      shortcut: "S",
      onClick: () => actions.setStarred(a.id, !a.isStarred),
    },
    {
      icon: a.readLater ? "bookmark-fill" : "bookmark",
      label: a.readLater
        ? t("articleList.menuRemoveReadLater")
        : t("articleList.menuAddReadLater"),
      shortcut: "B",
      onClick: () => actions.setReadLater(a.id, !a.readLater),
    },
    {
      icon: a.isRead ? "circle" : "check",
      label: a.isRead
        ? t("articleList.menuMarkUnread")
        : t("articleList.menuMarkRead"),
      shortcut: "U",
      onClick: () => actions.setRead(a.id, !a.isRead),
    },
    { separator: true },
    {
      icon: "arrow-up",
      label: t("articleList.menuMarkAboveRead"),
      onClick: () => void markDirection(a.id, "above"),
    },
    {
      icon: "arrow-down",
      label: t("articleList.menuMarkBelowRead"),
      onClick: () => void markDirection(a.id, "below"),
    },
    ...(a.url
      ? ([
          { separator: true },
          {
            icon: "copy",
            label: t("articleList.menuCopyLink"),
            onClick: () =>
              navigator.clipboard.writeText(a.url!).then(
                () => onToast(t("articleList.linkCopied")),
                () => {},
              ),
          },
        ] as MenuEntry[])
      : []),
  ];

  // List translation only covers the article currently open in the reader.
  // Enqueuing every visible row on each scroll fired one request per row at the
  // translation engine — rate-limited engines such as Google answer 429 long
  // before a feed finishes — so unopened articles keep their original titles.
  useEffect(() => {
    if (listTranslateMode !== "auto") return;
    if (!translationSettingsReady) return;
    const opened = items.find((x) => x.id === selectedId);
    // A merged digest was already written in the user's target language —
    // re-translating the preview would spend a request to translate it back.
    if (opened?.articleKind === "ai_merged") return;
    if (opened) enqueueListTranslation([opened], targetLang, translateEngine);
  }, [
    enqueueListTranslation,
    items,
    listTranslateMode,
    translationSettingsReady,
    selectedId,
    targetLang,
    translateEngine,
  ]);
  const showCount = t("articleList.countArticles", {
    count: items.length,
    suffix: browse.hasNextPage ? "+" : "",
  });

  // Arrow-key navigation and keyboard multi-select for the listbox (in addition
  // to the global j/k) and Escape to exit multi-select mode when the listbox
  // holds focus.
  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingKey(e.nativeEvent)) return;
    if (
      e.key === "Escape" &&
      (multiSelectMode || selectedArticleIds.size > 0)
    ) {
      e.preventDefault();
      clearArticleSelection();
      return;
    }
    if (
      (e.metaKey || e.ctrlKey) &&
      e.key.toLowerCase() === "a" &&
      multiSelectMode &&
      items.length > 0
    ) {
      e.preventDefault();
      selectAllLoadedArticles(items.map((x) => x.id));
      return;
    }
    if (
      (e.key === " " || e.key === "Enter") &&
      multiSelectMode &&
      items.length > 0
    ) {
      e.preventDefault();
      const targetId = selectedId ?? items[0].id;
      toggleArticleSelection(targetId);
      return;
    }
    const navKeys = isGallery
      ? ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"]
      : ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!navKeys.includes(e.key)) return;
    if (items.length === 0) return;
    e.preventDefault();
    const cur = items.findIndex((x) => x.id === selectedId);
    const step = isGallery ? galleryColumns : 1;
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : e.key === "ArrowRight"
            ? Math.min(items.length - 1, cur < 0 ? 0 : cur + 1)
            : e.key === "ArrowLeft"
              ? Math.max(0, cur < 0 ? 0 : cur - 1)
              : e.key === "ArrowDown"
                ? Math.min(items.length - 1, cur < 0 ? 0 : cur + step)
                : Math.max(0, cur < 0 ? 0 : cur - step);
    if (
      e.shiftKey &&
      (e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        (isGallery && (e.key === "ArrowLeft" || e.key === "ArrowRight")))
    ) {
      selectArticleRange(
        items[next].id,
        items.map((x) => x.id),
      );
      openArticle(items[next].id);
      return;
    }
    openArticle(items[next].id);
  };

  const setListTranslateMode = (mode: "off" | "auto") => {
    if (savingTranslateModeRef.current) return;
    savingTranslateModeRef.current = true;
    setSavingTranslateMode(true);
    api
      .setSetting("list_translate_mode", mode)
      .then(() => {
        qc.setQueryData(["setting", "list_translate_mode"], mode);
      })
      .catch((e) => reportError(e))
      .finally(() => {
        savingTranslateModeRef.current = false;
        setSavingTranslateMode(false);
      });
  };

  // AI dedup is a read-and-merge over unread articles — it has nothing to do
  // in the curated "starred" / "read later" views (merging there would eat
  // the user's saved items), so the button hides entirely.
  const canDedup =
    query.kind !== "starred" &&
    query.kind !== "readLater" &&
    query.kind !== "aiDedup";

  const [listMenuOpen, setListMenuOpen] = useState(false);
  const listMenuDialogId = useId();
  const readingTimeLabelId = useId();
  const readingTimeRadioRefs = useRef<
    Partial<Record<ReadingTimeBucket, HTMLButtonElement | null>>
  >({});
  const listMenuBtnRef = useRef<HTMLButtonElement>(null);
  const listMenuPopRef = useRef<HTMLDivElement>(null);
  const closeListMenu = useCallback(() => setListMenuOpen(false), []);
  const listMenuPos = useAnchoredPopover({
    open: listMenuOpen,
    anchorRef: listMenuBtnRef,
    popoverRef: listMenuPopRef,
    onClose: closeListMenu,
    fallbackWidth: 256,
    fallbackHeight: 360,
    offsetY: 12,
  });

  useEffect(() => {
    if (!listMenuOpen) return;
    const pop = listMenuPopRef.current;
    if (!pop) return;
    const firstFocusable = pop.querySelector<HTMLElement>(
      'button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (firstFocusable ?? pop).focus();
  }, [listMenuOpen]);

  const olderCopy = getArticleListAgeGroupCopy(i18n.language);
  const [olderCounts, setOlderCounts] = useState<OlderUnreadCounts | null>(
    null,
  );
  const [loadingOlderCounts, setLoadingOlderCounts] = useState(false);
  const [markingOlderBusy, setMarkingOlderBusy] = useState(false);
  const olderSeqRef = useRef(0);
  const olderAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!listMenuOpen || timelineMode) return;
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    const seq = ++olderSeqRef.current;

    setLoadingOlderCounts(true);
    setOlderCounts(null);

    void countOlderUnreadByThreshold(
      (limit, offset) =>
        api.listArticles(query, true, null, false, limit, offset, triageFilter),
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted || olderSeqRef.current !== seq) return;
        setOlderCounts(res);
      })
      .catch(() => {
        if (controller.signal.aborted || olderSeqRef.current !== seq) return;
        setOlderCounts(null);
      })
      .finally(() => {
        if (controller.signal.aborted || olderSeqRef.current !== seq) return;
        setLoadingOlderCounts(false);
      });

    return () => {
      controller.abort();
    };
  }, [listMenuOpen, timelineMode, query, triageFilter]);

  const handleMarkOlder = async (days: OlderThresholdDays) => {
    if (markingOlderBusy || markingAll) return;
    setListMenuOpen(false);
    setMarkingOlderBusy(true);
    try {
      const ids = await collectOlderUnreadIds(
        (limit, offset) =>
          api.listArticles(
            query,
            true,
            null,
            false,
            limit,
            offset,
            triageFilter,
          ),
        days,
      );
      if (ids.length === 0) {
        onToast(olderCopy.nothingOlderToast);
        return;
      }
      const changedIds = await api.markArticlesReadIds(ids, true);
      actions.refreshAfterBulk();
      if (changedIds.length > 0) {
        pushMarkReadUndoToast({
          text: olderCopy.markedOlderToast(changedIds.length),
          changedIds,
          onAfterRestore: actions.refreshAfterBulk,
        });
      } else {
        onToast(olderCopy.nothingOlderToast);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setMarkingOlderBusy(false);
    }
  };

  const formatOlderCount = (n: number | undefined): string => {
    if (loadingOlderCounts) return "…";
    if (n == null) return "";
    return olderCounts?.truncated ? `${n}+` : String(n);
  };

  const handleViewModeChange = (nextMode: "list" | "card" | "gallery") => {
    if (activeFeed) {
      api
        .setFeedViewMode(activeFeed.id, nextMode)
        .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
        .catch(reportError);
    } else {
      setViewMode(nextMode);
    }
  };

  const showTriageFilter =
    !triageProtected &&
    !timelineMode &&
    !topicDetailMode &&
    Boolean(triageCounts.data) &&
    ((triageCounts.data?.pick ?? 0) > 0 ||
      (triageCounts.data?.lowReview ?? 0) > 0 ||
      triageFilter !== "all");

  return (
    <section className="list" aria-labelledby="article-list-title">
      <div
        className="list-header"
        {...(isMac && { "data-tauri-drag-region": true })}
      >
        <h2 className="list-title" id="article-list-title">
          {/* Smart views re-translate live; feed/folder/tag keep their own title. */}
          <span className="list-title-text">
            {query.kind === "feed" ||
            query.kind === "folder" ||
            query.kind === "tag" ||
            query.kind === "topic"
              ? queryLabel
              : t(`smart.${query.kind}`)}
          </span>
          <span className="count">
            {topicDetailMode
              ? null
              : browse.isLoading
                ? t("common.loading")
                : showCount}
          </span>
        </h2>

        <div className="list-toolbar-actions">
          {canDedup && (
            <DedupToolbarButton
              query={query}
              queryLabel={queryLabel}
              onRefreshAfterBulk={actions.refreshAfterBulk}
            />
          )}
          {!timelineMode && !topicDetailMode && (
            <button
              type="button"
              className={`tb-btn list-refresh-btn${isListRefreshing ? " is-refreshing" : ""}${pendingListRefresh ? " has-new-articles" : ""}`}
              data-testid="list-refresh-btn"
              aria-busy={isListRefreshing || undefined}
              title={
                isListRefreshing
                  ? polishCopy.listRefresh.refreshing
                  : pendingListRefresh
                    ? `${t("articleList.pendingRefreshBanner")} · ${t("articleList.pendingRefreshAction")}`
                    : polishCopy.listRefresh.refresh
              }
              aria-label={
                pendingListRefresh
                  ? `${t("articleList.pendingRefreshBanner")} · ${t("articleList.pendingRefreshAction")}`
                  : polishCopy.listRefresh.refresh
              }
              onClick={handleRefreshList}
            >
              <Icon
                name="refresh"
                size={14}
                className={isListRefreshing ? "spinning" : undefined}
              />
              {pendingListRefresh && (
                <span
                  className="list-refresh-dot"
                  data-testid="list-refresh-dot"
                  aria-hidden="true"
                />
              )}
            </button>
          )}
          {query.kind === "aiDedup" && (
            <button
              type="button"
              className="tb-btn"
              disabled={cleaningDigests}
              title={t("dedup.cleanReadConfirmTitle")}
              aria-label={t("dedup.cleanReadBtn")}
              onClick={() => setConfirmCleanReadDigests(true)}
            >
              <Icon name="trash" size={14} />
            </button>
          )}
          {!timelineMode && !topicDetailMode && (
            <button
              type="button"
              className={`tb-btn${unreadOnly ? " on" : ""}`}
              onClick={toggleUnreadOnly}
              aria-pressed={unreadOnly}
              title={`${t("articleList.hideRead")} · ${
                unreadOnly ? t("articleList.unreadOnly") : t("smart.all")
              }`}
              aria-label={t("articleList.hideRead")}
            >
              <Icon name={unreadOnly ? "eye-off" : "eye"} size={14} />
            </button>
          )}
          {!timelineMode && (
            <button
              type="button"
              className="tb-btn"
              disabled={markingAll}
              onClick={() => {
                if (!markingAllRef.current) setConfirmMarkAll(true);
              }}
              title={`${t("articleList.markAllRead")} · ${t("articleList.markRead")}`}
              aria-label={t("articleList.markAllRead")}
            >
              <Icon name="check-all" size={14} />
            </button>
          )}
          <button
            ref={listMenuBtnRef}
            type="button"
            className={`tb-btn${listMenuOpen ? " on" : ""}${hasActiveReadingTimeFilter ? " has-active-filter" : ""}`}
            data-testid="list-more-menu-btn"
            data-active-filter={
              hasActiveReadingTimeFilter ? readingTimeBucket : undefined
            }
            aria-label={
              hasActiveReadingTimeFilter
                ? polishCopy.listFilter.moreWithFilter(
                    readingTimeCopy.buckets[readingTimeBucket],
                  )
                : t("articleList.moreOptions")
            }
            title={
              hasActiveReadingTimeFilter
                ? polishCopy.listFilter.moreWithFilter(
                    readingTimeCopy.buckets[readingTimeBucket],
                  )
                : t("articleList.moreOptions")
            }
            aria-haspopup="dialog"
            aria-expanded={listMenuOpen}
            aria-controls={listMenuOpen ? listMenuDialogId : undefined}
            onClick={() => setListMenuOpen((v) => !v)}
          >
            <Icon name="more" size={14} />
            {hasActiveReadingTimeFilter && (
              <span
                className="tb-btn-filter-dot"
                data-testid="list-more-filter-dot"
                aria-hidden="true"
              />
            )}
          </button>
        </div>

        {listMenuOpen &&
          createPortal(
            <div
              id={listMenuDialogId}
              ref={listMenuPopRef}
              className="toolbar-menu-pop list-more-menu"
              role="dialog"
              aria-modal="false"
              aria-label={t("articleList.moreOptions")}
              tabIndex={-1}
              data-papr-overlay="menu"
              style={{ left: listMenuPos.left, top: listMenuPos.top }}
            >
              {topicId != null && (
                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("topics.viewList")}
                  </div>
                  <div className="toolbar-menu-control-row">
                    <Segmented
                      value={topicViewMode}
                      aria-label={t("topics.viewList")}
                      options={[
                        { value: "list", label: t("topics.viewList") },
                        { value: "timeline", label: t("topics.viewTimeline") },
                      ]}
                      onChange={(v) => {
                        setTopicViewMode(v);
                        setListMenuOpen(false);
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="toolbar-menu-item"
                    onClick={() => {
                      setListMenuOpen(false);
                      setTopicHealthId(topicId);
                    }}
                  >
                    <Icon name="flask" size={13} />
                    <span className="toolbar-menu-label">
                      {t("topics.healthBtn")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="toolbar-menu-item"
                    disabled={!currentTopic}
                    onClick={() => {
                      setListMenuOpen(false);
                      setTopicEditId(topicId);
                    }}
                  >
                    <Icon name="settings" size={13} />
                    <span className="toolbar-menu-label">
                      {t("topics.editBtn")}
                    </span>
                  </button>
                </div>
              )}

              {!timelineMode && !topicDetailMode && (
                <div
                  className="toolbar-menu-group"
                  data-testid="reading-time-menu-group"
                >
                  <div className="toolbar-menu-group-header">
                    <div
                      id={readingTimeLabelId}
                      className="toolbar-menu-group-label"
                    >
                      {polishCopy.listFilter.readingTimeGroup}
                    </div>
                    {readingTimeBucket !== "all" && (
                      <button
                        type="button"
                        className="toolbar-menu-clear-btn"
                        data-testid="reading-time-clear-btn"
                        onClick={() => setReadingTimeBucket("all")}
                      >
                        {polishCopy.listFilter.clearFilter}
                      </button>
                    )}
                  </div>
                  <div
                    role="radiogroup"
                    aria-labelledby={readingTimeLabelId}
                    onKeyDown={(e) => {
                      const idx =
                        READING_TIME_BUCKETS.indexOf(readingTimeBucket);
                      const len = READING_TIME_BUCKETS.length;
                      let next: ReadingTimeBucket | null = null;
                      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                        next = READING_TIME_BUCKETS[(idx + 1) % len];
                      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                        next = READING_TIME_BUCKETS[(idx - 1 + len) % len];
                      } else if (e.key === "Home") {
                        next = READING_TIME_BUCKETS[0];
                      } else if (e.key === "End") {
                        next = READING_TIME_BUCKETS[len - 1];
                      }
                      if (!next) return;
                      e.preventDefault();
                      setReadingTimeBucket(next);
                      readingTimeRadioRefs.current[next]?.focus();
                    }}
                  >
                    {READING_TIME_BUCKETS.map((bucket) => {
                      const active = readingTimeBucket === bucket;
                      const bucketCount = readingTimeCounts[bucket];
                      return (
                        // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radio button inside reading-time radiogroup
                        <button
                          key={bucket}
                          ref={(el) => {
                            readingTimeRadioRefs.current[bucket] = el;
                          }}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          tabIndex={active ? 0 : -1}
                          className={`toolbar-menu-item reading-time-menu-item${active ? " on" : ""}`}
                          data-reading-time-bucket={bucket}
                          onClick={() =>
                            setReadingTimeBucket((prev) =>
                              prev === bucket && bucket !== "all"
                                ? "all"
                                : bucket,
                            )
                          }
                        >
                          <Icon name="clock" size={13} />
                          <span className="toolbar-menu-label">
                            {readingTimeCopy.buckets[bucket]}
                          </span>
                          <span className="toolbar-menu-meta">
                            {bucket !== "all" && bucketCount > 0 && (
                              <span className="reading-time-pill-count">
                                {bucketCount}
                              </span>
                            )}
                            {active ? <Icon name="check" size={12} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {!timelineMode && !topicDetailMode && (
                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("articleList.groupDisplay")}
                  </div>
                  {listTranslateModeSetting.isError &&
                  listTranslateModeSetting.data === undefined ? (
                    // biome-ignore lint/a11y/useSemanticElements: grouped fallback buttons for translate setting recovery
                    <div
                      className="toolbar-menu-control-row list-translate-error-actions"
                      role="group"
                      aria-label={t("articleList.translateMode")}
                    >
                      <button
                        type="button"
                        className="list-action-btn"
                        disabled={savingTranslateMode}
                        title={t("articleList.translateOff")}
                        onClick={() => setListTranslateMode("off")}
                      >
                        {t("articleList.translateOffShort")}
                      </button>
                      <button
                        type="button"
                        className="list-action-btn"
                        disabled={savingTranslateMode}
                        title={t("articleList.translateAuto")}
                        onClick={() => setListTranslateMode("auto")}
                      >
                        {t("articleList.translateAutoShort")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={listTranslateMode === "auto"}
                      className={`toolbar-menu-item list-toggle-btn${listTranslateMode === "auto" ? " on" : ""}`}
                      disabled={
                        savingTranslateMode ||
                        !listTranslateModeSetting.isFetched
                      }
                      title={t(
                        listTranslateMode === "auto"
                          ? "articleList.translateToggleOn"
                          : "articleList.translateToggleOff",
                      )}
                      onClick={() =>
                        setListTranslateMode(
                          listTranslateMode === "auto" ? "off" : "auto",
                        )
                      }
                    >
                      <Icon name="globe" size={13} />
                      <span className="toolbar-menu-label">
                        {t("articleList.translateAutoShort")}
                      </span>
                      <span className="toolbar-menu-meta">
                        {listTranslateMode === "auto" ? (
                          <Icon name="check" size={12} />
                        ) : null}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="toolbar-menu-item"
                    onClick={() => {
                      toggleSort();
                    }}
                  >
                    <Icon
                      name={sortOldest ? "arrow-up" : "arrow-down"}
                      size={13}
                    />
                    <span className="toolbar-menu-label">
                      {t("articleList.sort")}
                    </span>
                    <span className="toolbar-menu-meta">
                      {sortOldest
                        ? t("articleList.oldestFirst")
                        : t("articleList.newestFirst")}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={hideListSummary}
                    className={`toolbar-menu-item${hideListSummary ? " on" : ""}`}
                    onClick={() =>
                      setPref({ hideListSummary: !hideListSummary })
                    }
                  >
                    <Icon name="list" size={13} />
                    <span className="toolbar-menu-label">
                      {hideListSummary
                        ? t("articleList.showSummary")
                        : t("articleList.hideSummary")}
                    </span>
                    <span className="toolbar-menu-meta">
                      {hideListSummary ? <Icon name="check" size={12} /> : null}
                    </span>
                  </button>

                  <div className="toolbar-menu-control-row">
                    <span className="toolbar-menu-control-label">
                      {t("settings.appearance.listStyle")}
                    </span>
                    <Segmented
                      value={effectiveViewMode}
                      aria-label={t("settings.appearance.listStyle")}
                      options={[
                        {
                          value: "list",
                          label: t("settings.appearance.listStyleList"),
                        },
                        {
                          value: "card",
                          label: t("settings.appearance.listStyleCard"),
                        },
                        {
                          value: "gallery",
                          label: t("settings.appearance.listStyleGallery"),
                        },
                      ]}
                      onChange={handleViewModeChange}
                    />
                  </div>

                  <div className="toolbar-menu-control-row">
                    <span className="toolbar-menu-control-label">
                      {t("articleList.densityLabel")}
                    </span>
                    <Segmented
                      value={density}
                      aria-label={t("articleList.densityLabel")}
                      options={[
                        {
                          value: "compact",
                          label: t("settings.appearance.densityCompact"),
                        },
                        {
                          value: "cozy",
                          label: t("settings.appearance.densityCozy"),
                        },
                        {
                          value: "spacious",
                          label: t("settings.appearance.densitySpacious"),
                        },
                      ]}
                      onChange={setDensity}
                    />
                  </div>
                </div>
              )}

              {!timelineMode && (
                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("articleList.groupBatchAi")}
                  </div>
                  {!topicDetailMode && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={multiSelectMode}
                      className={`toolbar-menu-item${multiSelectMode ? " on" : ""}`}
                      onClick={() => {
                        toggleMultiSelectMode();
                        setListMenuOpen(false);
                      }}
                    >
                      <Icon name="check-square" size={13} />
                      <span className="toolbar-menu-label">
                        {multiSelectMode
                          ? t("articleList.selectModeExit")
                          : t("articleList.selectMode")}
                      </span>
                      <span className="toolbar-menu-meta">
                        {multiSelectMode ? (
                          <Icon name="check" size={12} />
                        ) : null}
                      </span>
                    </button>
                  )}
                  {!triageProtected && (
                    <>
                      <button
                        type="button"
                        className="toolbar-menu-item"
                        onClick={() => {
                          setListMenuOpen(false);
                          startTriage();
                        }}
                      >
                        <Icon
                          name="sparkle"
                          size={13}
                          className={triageRun.running ? "spinning" : undefined}
                        />
                        <span className="toolbar-menu-label">
                          {triageRun.running
                            ? t("triage.running", {
                                done: triageRun.done,
                                total: triageRun.total,
                              })
                            : t("triage.runBtn")}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="toolbar-menu-item"
                        onClick={() => {
                          setListMenuOpen(false);
                          window.dispatchEvent(
                            new CustomEvent("papr:open-triage-criteria"),
                          );
                        }}
                      >
                        <Icon name="settings" size={13} />
                        <span className="toolbar-menu-label">
                          {t("triage.criteria.openBtn")}
                        </span>
                      </button>
                    </>
                  )}
                  {showTriageFilter && triageCounts.data && (
                    <div className="toolbar-menu-control-row">
                      <span className="toolbar-menu-control-label">
                        {t("triage.runBtn")}
                      </span>
                      <select
                        className="s-select triage-filter-select"
                        aria-label={t("triage.runBtn")}
                        value={triageFilter}
                        onChange={(e) =>
                          setTriageFilter(e.target.value as TriageFilter)
                        }
                      >
                        {(
                          [
                            [
                              "all",
                              t("triage.filterAll"),
                              triageCounts.data.allVisible,
                            ],
                            [
                              "pick",
                              t("triage.filterPick"),
                              triageCounts.data.pick,
                            ],
                            [
                              "untriaged",
                              t("triage.filterUntriaged"),
                              triageCounts.data.untriaged,
                            ],
                            [
                              "low",
                              t("triage.filterLow"),
                              triageCounts.data.lowReview,
                            ],
                          ] as [TriageFilter, string, number][]
                        ).map(([key, label, count]) => (
                          <option key={key} value={key}>
                            {key === "pick" ? "✦ " : ""}
                            {label} {count}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}

              {!timelineMode && (
                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("articleList.groupCleanup")}
                  </div>
                  {OLDER_THRESHOLD_DAYS.map((days) => {
                    const count = olderCounts?.[days];
                    const isZero =
                      !loadingOlderCounts && olderCounts != null && count === 0;
                    return (
                      <button
                        key={days}
                        type="button"
                        className="toolbar-menu-item"
                        disabled={markingOlderBusy || markingAll || isZero}
                        onClick={() => void handleMarkOlder(days)}
                      >
                        <span className="toolbar-menu-label">
                          {olderCopy.olderOption(days)}
                        </span>
                        <span className="toolbar-menu-meta">
                          {formatOlderCount(count)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>,
            document.body,
          )}
      </div>

      {/* Unified sleek status strip below the 48px topbar so transient banners
          never inflate the topbar height or stack into heavy multi-row chrome. */}
      <div className="list-status-strip">
        {triageRun.running && (
          <div className="triage-progress-bar" role="status">
            <span>
              {t("triage.running", {
                done: triageRun.done,
                total: triageRun.total,
              })}
            </span>
            <button type="button" onClick={() => startTriage()}>
              {t("triage.cancel")}
            </button>
          </div>
        )}

        {triageNotice && (
          <div
            className={`triage-notice ${triageNotice === "budget" ? "is-budget" : "is-warn"}`}
            role="status"
          >
            <span>
              {triageNotice === "budget"
                ? t("triage.budgetPaused")
                : t("triage.partialFailed", {
                    count: triageCounts.data?.failed ?? 0,
                  })}
            </span>
            {triageNotice === "partial" && (
              <button type="button" onClick={() => startTriage(true)}>
                {t("triage.retryFailed")}
              </button>
            )}
            <button
              type="button"
              className="triage-notice-close"
              aria-label={t("common.close")}
              title={t("common.close")}
              onClick={() => setTriageNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        <DedupStatusBar
          onRefreshAfterBulk={actions.refreshAfterBulk}
          onToast={onToast}
        />
      </div>

      {timelineMode && topicId != null && (
        <Suspense fallback={null}>
          <TopicTimelineView
            key={topicId}
            topicId={topicId}
            topicName={currentTopic?.name ?? queryLabel}
            days={topicDays}
            onDaysChange={setTopicDays}
            onOpenArticle={(id) => openArticle(id)}
            selectedArticleId={selectedId}
          />
        </Suspense>
      )}
      {topicDetailMode && topicId != null && (
        <Suspense fallback={null}>
          <TopicDetailList
            topicId={topicId}
            onOpenHealth={() => setTopicHealthId(topicId)}
            onRunTriage={() => startTriage()}
          />
        </Suspense>
      )}
      {!timelineMode && !topicDetailMode && (
        <div
          className={`list-scroll${bulkBarVisible ? " has-bulk-bar" : ""}`}
          ref={scrollRef}
        >
          {browse.isLoading && <ListSkeleton rows={7} />}

          {/* A failed fetch must not masquerade as "all caught up". */}
          {!browse.isLoading && browse.isError && items.length === 0 && (
            <StateView
              variant="error"
              compact
              title={t("articleList.loadError")}
              action={{
                label: t("common.retry"),
                icon: "refresh",
                onClick: () => void browse.refetch(),
                disabled: browse.isFetching,
              }}
            />
          )}

          {!browse.isLoading &&
            !browse.isError &&
            items.length === 0 &&
            (() => {
              const hasActiveFilters =
                topicId == null &&
                (unreadOnly || (!triageProtected && triageFilter !== "all"));
              const emptyTitle =
                topicId != null
                  ? t("topics.emptyArticles")
                  : !triageProtected && triageFilter === "low"
                    ? t("triage.emptyLow")
                    : !triageProtected && triageFilter === "pick"
                      ? t("triage.emptyPick")
                      : !triageProtected && triageFilter === "untriaged"
                        ? t("triage.emptyUntriaged")
                        : t("articleList.emptyState");
              return (
                <StateView
                  variant="empty"
                  compact
                  icon="check"
                  title={emptyTitle}
                  description={
                    hasActiveFilters
                      ? t("articleList.filteredEmptyDesc")
                      : undefined
                  }
                  action={
                    hasActiveFilters
                      ? {
                          label: t("common.resetFilters"),
                          onClick: () => {
                            if (unreadOnly) toggleUnreadOnly();
                            if (!triageProtected && triageFilter !== "all") {
                              setTriageFilter("all");
                            }
                          },
                        }
                      : undefined
                  }
                >
                  {topicId != null && (
                    <div className="topic-empty-actions">
                      <button
                        type="button"
                        onClick={() => setTopicHealthId(topicId)}
                      >
                        🩺 {t("topics.emptyTryHealth")}
                      </button>
                      <button type="button" onClick={() => startTriage()}>
                        ⚡ {t("topics.emptyRunTriage")}
                      </button>
                    </div>
                  )}
                </StateView>
              );
            })()}

          {!browse.isLoading && items.length > 0 && stickyGroupHeader && (
            <div
              className="list-date-group-sticky"
              aria-hidden="true"
              data-date-group={stickyGroupHeader.group}
            >
              <span className="list-date-group-label">
                {ageGroupCopy.groups[stickyGroupHeader.group]}
              </span>
              {stickyGroupHeader.unreadCount > 0 && (
                <span className="list-date-group-unread">
                  {ageGroupCopy.unreadInGroup(stickyGroupHeader.unreadCount)}
                </span>
              )}
            </div>
          )}

          {!browse.isLoading && items.length > 0 && (
            <div
              ref={listboxRef}
              role="listbox"
              tabIndex={0}
              aria-labelledby="article-list-title"
              aria-multiselectable={multiSelectMode || undefined}
              aria-activedescendant={
                selectedId != null ? `option-article-${selectedId}` : undefined
              }
              onKeyDown={onListKeyDown}
              style={{
                height: virt.getTotalSize(),
                position: "relative",
                width: "100%",
              }}
            >
              {vItems.map((vi) => {
                if (isGallery) {
                  const startIdx = vi.index * galleryColumns;
                  const rowSlice = items.slice(
                    startIdx,
                    startIdx + galleryColumns,
                  );
                  return (
                    <div
                      key={vi.key}
                      data-index={vi.index}
                      ref={virt.measureElement}
                      className="art-gallery-row"
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vi.start}px)`,
                        gridTemplateColumns: `repeat(${galleryColumns}, minmax(0, 1fr))`,
                      }}
                    >
                      {rowSlice.map((a) => (
                        <ArticleGalleryCard
                          key={a.id}
                          article={a}
                          feed={feedById[a.feedId]}
                          selected={selectedId === a.id}
                          bulkSelected={selectedArticleIds.has(a.id)}
                          multiSelectMode={multiSelectMode}
                          targetLang={targetLang}
                          translateEngine={translateEngine}
                          listTranslateMode={listTranslateMode}
                          onRowClick={onRowClick}
                          onContextMenu={onRowContextMenu}
                          onHover={onHover}
                          onLeaveHover={leaveHover}
                        />
                      ))}
                    </div>
                  );
                }

                const a = items[vi.index];
                if (!a) return null;
                const feed = feedById[a.feedId];
                const transitionHeader = useDateGroups
                  ? transitionHeaderByArticleIdx.get(vi.index)
                  : undefined;
                return (
                  // Key by the virtual slot, not the article id. The window of
                  // rendered rows is a fixed band that slides as you scroll, so
                  // keying by index lets React keep the same ~dozen DOM nodes
                  // mounted and just swap their content + transform. Keying by
                  // `a.id` instead remounts a node every time the window slides,
                  // restarting `measureElement` from its estimate each time — a
                  // freshly mounted row briefly reports the 98px estimate before
                  // the real ~130px is measured, so the row below it renders too
                  // high and overlaps. (It also collides when offset pagination
                  // returns the same article on two pages.)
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
                    {transitionHeader && (
                      <div
                        role="presentation"
                        className="list-date-group-row"
                        data-date-group={transitionHeader.group}
                      >
                        <span className="list-date-group-label">
                          {ageGroupCopy.groups[transitionHeader.group]}
                        </span>
                        {transitionHeader.unreadCount > 0 && (
                          <span className="list-date-group-unread">
                            {ageGroupCopy.unreadInGroup(
                              transitionHeader.unreadCount,
                            )}
                          </span>
                        )}
                      </div>
                    )}
                    <ArticleListRow
                      article={a}
                      feed={feed}
                      selected={selectedId === a.id}
                      hoverPreviewOpen={hover?.article.id === a.id}
                      multiSelectMode={multiSelectMode}
                      bulkSelected={selectedArticleIds.has(a.id)}
                      viewMode={effectiveViewMode}
                      showCardThumbs={showCardThumbs}
                      hideSummary={hideListSummary}
                      targetLang={targetLang}
                      translateEngine={translateEngine}
                      listTranslateMode={listTranslateMode}
                      onRowClick={onRowClick}
                      onContextMenu={onRowContextMenu}
                      onHover={onHover}
                      onLeaveHover={leaveHover}
                    />
                  </div>
                );
              })}
            </div>
          )}
          <PaginationFooter
            isFetchingNextPage={browse.isFetchingNextPage}
            isFetchNextPageError={browse.isFetchNextPageError}
            onRetry={() => void browse.fetchNextPage()}
          />
          <div style={{ height: 60 }} />
        </div>
      )}

      <div
        className="sr-only"
        role={bulkBarVisible ? "status" : undefined}
        aria-live="polite"
        aria-atomic="true"
      >
        {bulkBarVisible
          ? t("articleList.bulkSelectedCount", {
              count: selectedArticleIds.size,
            })
          : ""}
      </div>

      {bulkBarVisible && (
        <div
          className="bulk-action-bar"
          role="toolbar"
          aria-label={t("articleList.bulkSelectedCount", {
            count: selectedArticleIds.size,
          })}
        >
          <div className="bulk-action-bar-head">
            <span className="bulk-action-count">
              {t("articleList.bulkSelectedCount", {
                count: selectedArticleIds.size,
              })}
            </span>
            <div className="bulk-action-meta">
              <button
                type="button"
                className="bulk-action-link"
                disabled={bulkBusy || items.length === 0}
                onClick={() => selectAllLoadedArticles(items.map((x) => x.id))}
              >
                {t("articleList.bulkSelectAllLoaded")}
              </button>
              <button
                type="button"
                className="bulk-action-link"
                disabled={bulkBusy}
                onClick={() => {
                  clearArticleSelection();
                  listboxRef.current?.focus();
                }}
              >
                {t("articleList.bulkClearSelection")}
              </button>
            </div>
          </div>
          <div className="bulk-action-buttons">
            <button
              type="button"
              className="bulk-action-btn"
              disabled={bulkBusy || selectedArticleIds.size === 0}
              onClick={() => void runBulkAction("read")}
            >
              <Icon name="check" size={12} />
              <span>{t("articleList.bulkMarkRead")}</span>
            </button>
            <button
              type="button"
              className="bulk-action-btn"
              disabled={bulkBusy || selectedArticleIds.size === 0}
              onClick={() => void runBulkAction("unread")}
            >
              <Icon name="circle" size={12} />
              <span>{t("articleList.bulkMarkUnread")}</span>
            </button>
            <button
              type="button"
              className="bulk-action-btn"
              disabled={bulkBusy || selectedArticleIds.size === 0}
              onClick={() =>
                void runBulkAction(allSelectedStarred ? "unstar" : "star")
              }
            >
              <Icon
                name={allSelectedStarred ? "star-fill" : "star"}
                size={12}
              />
              <span>
                {allSelectedStarred
                  ? t("articleList.bulkUnstar")
                  : t("articleList.bulkStar")}
              </span>
            </button>
            <button
              type="button"
              className="bulk-action-btn"
              disabled={bulkBusy || selectedArticleIds.size === 0}
              onClick={() =>
                void runBulkAction(
                  allSelectedReadLater ? "unReadLater" : "readLater",
                )
              }
            >
              <Icon
                name={allSelectedReadLater ? "bookmark-fill" : "bookmark"}
                size={12}
              />
              <span>
                {allSelectedReadLater
                  ? t("articleList.bulkRemoveReadLater")
                  : t("articleList.bulkReadLater")}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* The drawer is a second full list; in timeline mode or when there are
          no low-priority items, keep it unmounted so its chunk is not loaded
          on startup and it does not burn layout. */}
      {!triageProtected &&
        triageFilter === "all" &&
        !timelineMode &&
        lowCount > 0 && (
          <Suspense fallback={null}>
            <TriageDrawer
              query={query}
              unreadOnly={unreadOnly}
              lowCount={lowCount}
              onOpenArticle={(id) => {
                // Switch to the Low pill so the opened row exists in the visible
                // list (and `article_index` can locate it); `All` folds it away.
                setTriageFilter("low");
                openArticle(id);
              }}
              onRescued={() => {
                void qc.invalidateQueries({ queryKey: ["triage-counts"] });
                void qc.invalidateQueries({ queryKey: ["articles"] });
              }}
            />
          </Suspense>
        )}

      {hover && (
        <HoverPreview
          {...hover}
          feedTitle={hover.article.feedTitle}
          onMouseEnter={onHoverPopoverEnter}
          onMouseLeave={onHoverPopoverLeave}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={articleMenu(menu.article)}
          onClose={() => setMenu(null)}
        />
      )}

      {confirmMarkAll && (
        <ConfirmDialog
          title={t("articleList.markAllConfirmTitle")}
          message={t("articleList.markAllConfirmMessage")}
          confirmLabel={t("articleList.markAllConfirmBtn")}
          danger={false}
          onConfirm={() => void markAll()}
          onClose={() => setConfirmMarkAll(false)}
        />
      )}

      {confirmDeleteDigestId != null && (
        <ConfirmDialog
          title={t("dedup.deleteConfirmTitle")}
          message={t("dedup.deleteConfirmMessage")}
          confirmLabel={t("dedup.deleteDigest")}
          onConfirm={() => {
            const targetId = confirmDeleteDigestId;
            void (async () => {
              try {
                const removed = await api.dedupDeleteDigest(targetId);
                if (removed > 0) {
                  actions.refreshAfterBulk();
                  void qc.invalidateQueries({
                    queryKey: ["dedup-digest-stats"],
                  });
                  useDedupJob.getState().mergedDigestRemoved(targetId);
                  useUi.getState().removeBackStackEntries([targetId]);
                  if (useUi.getState().selectedArticleId === targetId) {
                    openArticle(null);
                  }
                  onToast(t("dedup.deletedToast"));
                }
              } catch (e) {
                reportError(e);
              }
            })();
          }}
          onClose={() => setConfirmDeleteDigestId(null)}
        />
      )}

      {confirmCleanReadDigests && (
        <ConfirmDialog
          title={t("dedup.cleanReadConfirmTitle")}
          message={t("dedup.cleanReadConfirmMessage")}
          confirmLabel={t("dedup.cleanReadBtn")}
          onConfirm={() => {
            void (async () => {
              setCleaningDigests(true);
              try {
                const res = await api.dedupCleanupDigests("read");
                if (res.removedCount > 0) {
                  actions.refreshAfterBulk();
                  void qc.invalidateQueries({
                    queryKey: ["dedup-digest-stats"],
                  });
                  useDedupJob
                    .getState()
                    .mergedDigestsRemoved(res.removedArticleIds);
                  useUi
                    .getState()
                    .removeBackStackEntries(res.removedArticleIds);
                  const selectedId = useUi.getState().selectedArticleId;
                  if (
                    selectedId != null &&
                    res.removedArticleIds.includes(selectedId)
                  ) {
                    openArticle(null);
                  }
                  onToast(
                    t("dedup.cleanupDoneToast", { count: res.removedCount }),
                  );
                } else {
                  onToast(t("dedup.cleanupNoneToast"));
                }
              } catch (e) {
                reportError(e);
              } finally {
                setCleaningDigests(false);
              }
            })();
          }}
          onClose={() => setConfirmCleanReadDigests(false)}
        />
      )}

      <Suspense fallback={null}>
        {topicHealthId != null && (
          <TopicHealthDialog
            topicId={topicHealthId}
            topicName={
              topicsQuery.data?.find((tp) => tp.id === topicHealthId)?.name ??
              queryLabel
            }
            onClose={() => setTopicHealthId(null)}
          />
        )}
        {/* Mount only once the target topic has loaded: mounting with `null` would
            turn "edit" into "create" and never re-initialise the blank fields. */}
        {editTopic && (
          <TopicEditorDialog
            topic={editTopic}
            onSaved={() => {
              void qc.invalidateQueries({ queryKey: ["topics"] });
              void qc.invalidateQueries({ queryKey: ["articles"] });
              void qc.invalidateQueries({
                queryKey: ["topic-timeline", editTopic.id],
              });
              void qc.invalidateQueries({
                queryKey: ["topic-articles", editTopic.id],
              });
            }}
            onClose={() => setTopicEditId(null)}
          />
        )}
      </Suspense>
    </section>
  );
}

const MAX_RECOVERED_THUMBS = 200;
const recoveredThumbCache = new Map<string, string>();

function rememberRecoveredThumb(url: string, dataUrl: string) {
  if (recoveredThumbCache.has(url)) {
    recoveredThumbCache.delete(url);
  } else if (recoveredThumbCache.size >= MAX_RECOVERED_THUMBS) {
    const oldest = recoveredThumbCache.keys().next().value;
    if (oldest !== undefined) recoveredThumbCache.delete(oldest);
  }
  recoveredThumbCache.set(url, dataUrl);
}

/** Reset the in-memory recovered thumbnail cache (used in tests). */
export function resetRecoveredThumbCache() {
  recoveredThumbCache.clear();
}

/** Shared thumbnail loader with `recoveredThumbCache` + `api.fetchImage`
 *  hotlink/disk-cache fallback used by both `CardThumb` and `ArticleGalleryCard`. */
function useRecoveredThumb(
  imageUrl: string | null,
  articleUrl: string | null,
): { src: string | null; onError: () => void } {
  const [recovered, setRecovered] = useState<{
    url: string;
    src: string;
  } | null>(() => {
    const cached = imageUrl ? recoveredThumbCache.get(imageUrl) : undefined;
    return imageUrl && cached ? { url: imageUrl, src: cached } : null;
  });
  const [broken, setBroken] = useState(false);
  const retriedUrlRef = useRef<string | null>(null);
  const activeUrlRef = useRef<string | null>(imageUrl);
  activeUrlRef.current = imageUrl;

  // The virtualizer recycles this instance across rows — reset error/recovery
  // state whenever the image URL changes.
  useEffect(() => {
    setBroken(false);
    retriedUrlRef.current = null;
    const cached = imageUrl ? recoveredThumbCache.get(imageUrl) : undefined;
    setRecovered(imageUrl && cached ? { url: imageUrl, src: cached } : null);
  }, [imageUrl]);

  if (!imageUrl || broken) {
    return { src: null, onError: () => {} };
  }

  // Ignore a recovered image belonging to the previous recycled row.
  const recoveredSrc = recovered?.url === imageUrl ? recovered.src : null;
  const src = recoveredSrc ?? imageUrl;

  const onError = () => {
    // If a recovered data: URL itself failed to decode, or we already tried
    // backend recovery for this URL, give up cleanly.
    if (
      recoveredSrc ||
      retriedUrlRef.current === imageUrl ||
      !/^https?:\/\//.test(imageUrl)
    ) {
      setBroken(true);
      return;
    }
    retriedUrlRef.current = imageUrl;
    const targetUrl = imageUrl;
    api
      .fetchImage(targetUrl, articleUrl)
      .then((buf) => {
        const dataUrl = imageDataUrl(targetUrl, buf);
        rememberRecoveredThumb(targetUrl, dataUrl);
        if (activeUrlRef.current === targetUrl) {
          setRecovered({ url: targetUrl, src: dataUrl });
        }
      })
      .catch(() => {
        if (activeUrlRef.current === targetUrl) {
          setBroken(true);
        }
      });
  };

  return { src, onError };
}

/** Card-view thumbnail: the article image, or nothing. When a card has no
 *  usable image — none supplied and none extractable from the body, or both
 *  the direct load and the backend disk-cache/Referer fallback fail — the card
 *  renders without a thumbnail rather than showing a generic placeholder. */
export function CardThumb({ article }: { article: ArticleSummary }) {
  const { src, onError } = useRecoveredThumb(article.imageUrl, article.url);
  if (!src) return null;

  return (
    <div className="art-thumb">
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={onError}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
        }}
      />
    </div>
  );
}

function HoverPreview({
  article,
  top,
  left,
  feedTitle,
  onMouseEnter,
  onMouseLeave,
}: Hover & {
  feedTitle: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  // Clamp the preview inside the viewport. The card is a fixed 340px wide;
  // the 192px height below pairs with the 8px margin to keep the historical
  // `innerHeight - 200` bottom pull-back. The shared helper bounds both edges
  // so a narrow/short window can't shove the preview off the top-left corner.
  const { left: adjLeft, top: adjTop } = clampToViewport({
    x: left,
    y: top,
    width: 340,
    height: 192,
    margin: 8,
  });
  return (
    <div
      id={`hover-preview-${article.id}`}
      role="tooltip"
      className="hover-preview"
      style={{ top: adjTop, left: adjLeft }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="hp-feed">{feedTitle}</div>
      <div className="hp-title">{normalizeTitle(article.title)}</div>
      {article.snippet && <div className="hp-body">{article.snippet}</div>}
      <div className="hp-meta">
        {[article.author, relTime(article.publishedAt)]
          .filter(Boolean)
          .join(" · ")}
      </div>
    </div>
  );
}

/** Isolated dedup trigger button so dedup phase transitions never re-render
 *  the virtualized ArticleList body. */
const DedupToolbarButton = memo(function DedupToolbarButton({
  query,
  queryLabel,
  onRefreshAfterBulk,
}: {
  query: ReturnType<typeof useUi.getState>["query"];
  queryLabel: string;
  onRefreshAfterBulk: () => void;
}) {
  const { t, i18n } = useTranslation();
  const polishCopy = getReaderListPolishCopy(i18n.language);
  const dedupPhase = useDedupJob((s) => s.phase);
  const dedupRunning = dedupPhase === "scanning" || dedupPhase === "merging";
  const [dedupJustDone, setDedupJustDone] = useState(false);
  const prevRunningRef = useRef(dedupRunning);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = dedupRunning;
    if (wasRunning && !dedupRunning && dedupPhase === "done") {
      setDedupJustDone(true);
      const timer = window.setTimeout(() => setDedupJustDone(false), 1800);
      return () => window.clearTimeout(timer);
    }
    if (dedupRunning) {
      setDedupJustDone(false);
    }
  }, [dedupRunning, dedupPhase]);

  return (
    <button
      type="button"
      className={`tb-btn list-action-btn${dedupRunning ? " on is-running spinning" : ""}${!dedupRunning && dedupJustDone ? " is-done" : ""}`}
      data-testid="list-dedup-btn"
      data-dedup-phase={dedupPhase}
      aria-busy={dedupRunning || undefined}
      disabled={dedupRunning}
      title={
        dedupRunning
          ? t("dedup.runningShort")
          : dedupJustDone
            ? polishCopy.dedup.doneShort
            : t("dedup.buttonTooltip")
      }
      aria-label={
        dedupRunning
          ? t("dedup.runningShort")
          : dedupJustDone
            ? polishCopy.dedup.doneShort
            : t("dedup.buttonTooltip")
      }
      onClick={() => {
        const scopeTitle =
          query.kind === "feed" ||
          query.kind === "folder" ||
          query.kind === "tag" ||
          query.kind === "topic"
            ? queryLabel
            : t(`smart.${query.kind}`);
        void useDedupJob.getState().start(query, scopeTitle, () => {
          onRefreshAfterBulk();
        });
      }}
    >
      <span className="dedup-btn-icon-wrap" aria-hidden="true">
        <Icon
          name={dedupRunning ? "refresh" : dedupJustDone ? "check" : "layers"}
          size={14}
          className={dedupRunning ? "spinning" : undefined}
        />
      </span>
    </button>
  );
});

/** Isolated dedup progress/completion bar so streaming IPC events re-render
 *  only this strip rather than the entire `ArticleList`. */
const DedupStatusBar = memo(function DedupStatusBar({
  onRefreshAfterBulk,
  onToast,
}: {
  onRefreshAfterBulk: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const dedup = useDedupJob();
  const selectedId = useUi((s) => s.selectedArticleId);
  const openArticle = useUi((s) => s.openArticle);
  const [undoingRun, setUndoingRun] = useState(false);
  const [detailsRunId, setDetailsRunId] = useState<string | null>(null);

  if (dedup.phase === "idle") return null;

  // Position of the open article within this run's merged digests, so the
  // banner's prev/next step through them in creation order. -1 = the open
  // article (if any) isn't one of them; "next" then starts at the first.
  const mergedIds = dedup.mergedArticleIds;
  const mergedIdx = selectedId == null ? -1 : mergedIds.indexOf(selectedId);
  const hasClusterFailures = dedup.phase === "done" && dedup.failedCount > 0;
  const detailsOpen =
    detailsRunId !== null && detailsRunId === (dedup.runId ?? "__active__");
  const primaryFailureReason =
    dedup.clusterErrors.find((entry) => entry.error.trim().length > 0)?.error ??
    "";
  const showErrorTone =
    dedup.phase === "error" ||
    (hasClusterFailures && dedup.clusterCount === 0 && !dedup.cancelled);

  const statusText =
    dedup.phase === "scanning"
      ? t("dedup.scanning", { count: dedup.candidateCount })
      : dedup.phase === "merging"
        ? t("dedup.merging", {
            // Failed clusters are finished clusters — count them so the
            // index doesn't stall one behind after each failure.
            current: Math.min(
              dedup.doneClusters + dedup.failedCount + 1,
              Math.max(1, dedup.clusterCount),
            ),
            total: dedup.clusterCount,
            topic: dedup.currentTopic,
          })
        : dedup.phase === "done"
          ? dedup.cancelled
            ? t("dedup.doneCancelled", { clusters: dedup.clusterCount })
            : dedup.clusterCount > 0
              ? `${t("dedup.doneSummary", {
                  sources: dedup.mergedSourceCount,
                  clusters: dedup.clusterCount,
                })}${
                  dedup.failedCount > 0
                    ? t("dedup.donePartialFailed", {
                        count: dedup.failedCount,
                      })
                    : ""
                }${primaryFailureReason ? ` — ${primaryFailureReason}` : ""}`
              : dedup.failedCount > 0
                ? `${t("dedup.doneAllFailed", { count: dedup.failedCount })}${
                    primaryFailureReason ? ` — ${primaryFailureReason}` : ""
                  }`
                : t("dedup.noDuplicates")
          : dedup.phase === "error"
            ? dedup.errorMessage || t("error.unknown")
            : "";

  const detailsLabel = detailsOpen
    ? t("dedup.hideDetails")
    : t("dedup.showDetails");

  return (
    <div
      className={`list-dedup-bar${showErrorTone ? " is-error" : ""}`}
      role="status"
    >
      <div className="list-dedup-bar-main">
        <span className="list-dedup-bar-text" title={statusText || undefined}>
          {statusText}
        </span>

        <div className="list-dedup-bar-actions">
          {(dedup.phase === "scanning" || dedup.phase === "merging") && (
            <button
              type="button"
              className="tb-btn list-dedup-bar-action"
              aria-label={t("dedup.cancel")}
              title={t("dedup.cancel")}
              onClick={() => dedup.cancel()}
            >
              <Icon name="x" size={14} />
            </button>
          )}

          {hasClusterFailures && dedup.clusterErrors.length > 0 && (
            <button
              type="button"
              className={`tb-btn list-dedup-bar-action${detailsOpen ? " on" : ""}`}
              aria-expanded={detailsOpen}
              aria-label={detailsLabel}
              title={detailsLabel}
              onClick={() =>
                setDetailsRunId(
                  detailsOpen ? null : (dedup.runId ?? "__active__"),
                )
              }
            >
              <Icon
                name="chevron-down"
                size={14}
                className={
                  detailsOpen ? "list-dedup-bar-chevron-open" : undefined
                }
              />
            </button>
          )}

          {dedup.phase === "done" && dedup.firstMergedArticleId != null && (
            <button
              type="button"
              className="tb-btn list-dedup-bar-action"
              aria-label={t("dedup.openFirst")}
              title={t("dedup.openFirst")}
              onClick={() => openArticle(dedup.firstMergedArticleId!)}
            >
              <Icon name="book-open" size={14} />
            </button>
          )}

          {dedup.phase === "done" && mergedIds.length > 0 && (
            <>
              <button
                type="button"
                className="tb-btn list-dedup-bar-action"
                disabled={mergedIdx <= 0}
                aria-label={t("dedup.prev")}
                title={t("dedup.prev")}
                onClick={() => openArticle(mergedIds[mergedIdx - 1])}
              >
                <Icon name="chevron-left" size={14} />
              </button>
              <button
                type="button"
                className="tb-btn list-dedup-bar-action"
                disabled={mergedIdx >= mergedIds.length - 1}
                aria-label={t("dedup.next")}
                title={t("dedup.next")}
                onClick={() => openArticle(mergedIds[mergedIdx + 1])}
              >
                <Icon name="chevron-right" size={14} />
              </button>
            </>
          )}

          {dedup.phase === "done" && dedup.clusterCount > 0 && dedup.runId && (
            <button
              type="button"
              className="tb-btn list-dedup-bar-action"
              disabled={undoingRun}
              aria-label={t("dedup.undoRun")}
              title={t("dedup.undoRun")}
              onClick={async () => {
                if (undoingRun || !dedup.runId) return;
                setUndoingRun(true);
                // Pin this undo to the run it started from: a newer run may
                // begin while the IPC call is in flight, and only the
                // matching banner may be dismissed afterwards.
                const runIdAtClick = dedup.runId;
                const mergedIdsAtClick = dedup.mergedArticleIds;
                try {
                  const res = await api.dedupUndoRun(runIdAtClick);
                  onRefreshAfterBulk();
                  useUi.getState().removeBackStackEntries(mergedIdsAtClick);
                  const curSelected = useUi.getState().selectedArticleId;
                  if (
                    curSelected != null &&
                    mergedIdsAtClick.includes(curSelected)
                  ) {
                    openArticle(res.restoredArticleIds[0] ?? null);
                  }
                  if (useDedupJob.getState().runId === runIdAtClick) {
                    dedup.dismissBanner();
                  }
                  onToast(
                    t("dedup.undoneToast", {
                      count: res.restoredArticleIds.length,
                    }),
                  );
                } catch (e) {
                  reportError(e);
                } finally {
                  setUndoingRun(false);
                }
              }}
            >
              <Icon name="skip-back" size={14} />
            </button>
          )}

          {(dedup.phase === "done" || dedup.phase === "error") && (
            <button
              type="button"
              className="tb-btn list-dedup-bar-action"
              aria-label={t("common.close")}
              title={t("common.close")}
              onClick={() => dedup.dismissBanner()}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
      </div>

      {hasClusterFailures && detailsOpen && dedup.clusterErrors.length > 0 && (
        <ul className="list-dedup-bar-details">
          {dedup.clusterErrors.map((entry) => (
            <li
              key={
                entry.index != null
                  ? `cluster-${entry.index}`
                  : `${entry.topic}-${entry.error}`
              }
              className="list-dedup-bar-detail-item"
            >
              {entry.topic && (
                <span className="list-dedup-bar-detail-topic">
                  {entry.topic}
                </span>
              )}
              <span className="list-dedup-bar-detail-error">{entry.error}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

/** Per-row article preview subscribing only to its own `listTranslationKey`
 *  so single-article translation updates never re-render `ArticleList` or
 *  sibling rows. */
const ArticleListRow = memo(function ArticleListRow({
  article: a,
  feed,
  selected,
  hoverPreviewOpen = false,
  multiSelectMode,
  bulkSelected,
  viewMode,
  showCardThumbs,
  hideSummary,
  targetLang,
  translateEngine,
  listTranslateMode,
  onRowClick,
  onContextMenu,
  onHover,
  onLeaveHover,
}: {
  article: ArticleSummary;
  feed: Feed | undefined;
  selected: boolean;
  hoverPreviewOpen?: boolean;
  multiSelectMode: boolean;
  bulkSelected: boolean;
  viewMode: "list" | "card";
  showCardThumbs: boolean;
  hideSummary: boolean;
  targetLang: string;
  translateEngine: string;
  listTranslateMode: "auto" | "off";
  onRowClick: (article: ArticleSummary, e: React.MouseEvent) => void;
  onContextMenu: (article: ArticleSummary, e: React.MouseEvent) => void;
  onHover: (article: ArticleSummary, e: React.MouseEvent) => void;
  onLeaveHover: () => void;
}) {
  const { t, i18n } = useTranslation();
  const listBilingualTitles = useUi((s) => s.prefs.listBilingualTitles);
  const readingTimeLabel = shouldShowArticleReadingTime(a)
    ? getReadingTimeCopy(i18n.language).approxMinutes(a.readingTimeMins!)
    : null;
  const translationKey = listTranslationKey(a.id, targetLang, translateEngine);
  const liveTranslation = useListTranslation((s) => s.jobs[translationKey]);
  const rt = resolveRowTranslation(
    a,
    liveTranslation,
    listTranslateMode,
    t("error.unknown"),
    listBilingualTitles,
  );

  return (
    /* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */
    /* biome-ignore lint/a11y/useFocusableInteractive: pre-existing accessibility pattern preserved during Biome adoption */
    <div
      className={`art ${viewMode === "card" ? "card" : ""} ${
        hideSummary ? "no-summary" : ""
      } ${selected ? "active" : ""} ${bulkSelected ? "bulk-selected" : ""} ${
        a.isRead ? "read" : ""
      }`}
      role="option"
      id={`option-article-${a.id}`}
      aria-selected={multiSelectMode ? bulkSelected : selected}
      aria-describedby={hoverPreviewOpen ? `hover-preview-${a.id}` : undefined}
      onClick={(e) => onRowClick(a, e)}
      onContextMenu={(e) => onContextMenu(a, e)}
      onMouseEnter={(e) => onHover(a, e)}
      onMouseLeave={onLeaveHover}
    >
      {viewMode === "card" && showCardThumbs && <CardThumb article={a} />}
      <div className="art-head">
        {multiSelectMode && (
          <span
            className={`art-select-check${bulkSelected ? " checked" : ""}`}
            aria-hidden="true"
          >
            {bulkSelected && <Icon name="check" size={10} />}
          </span>
        )}
        {!a.isRead && <span className="art-dot" />}
        <span className="art-feed">{a.feedTitle}</span>
        {a.articleKind === "ai_merged" ? (
          // A merged digest may live inside a non-RSS feed (the
          // Feed-scope merge hangs it on the merged feed) — the
          // AI badge replaces the platform badge there, never
          // stacks with it. Doesn't depend on `feed` resolving:
          // global/folder virtual sources aren't in listFeeds.
          <span className="src-badge ai-merged-badge">
            <Icon name="layers" size={10} />
            {t("dedup.mergedBadge", {
              count: a.mergedSourceCount,
            })}
          </span>
        ) : (
          feed &&
          feed.sourceType !== "rss" &&
          // An rsshub subscription reads like an ordinary RSS
          // feed (it literally is one — served by the local
          // engine), so it gets no source badge.
          feed.sourceType !== "rsshub" && (
            <span className="src-badge">
              {feed.sourceType === "html_selector"
                ? "web"
                : feed.sourceType === "custom_script"
                  ? "script"
                  : feed.sourceType}
            </span>
          )
        )}
        <span className="art-sep">·</span>
        <span className="art-time">{relTime(a.publishedAt)}</span>
        {readingTimeLabel && (
          <>
            <span className="art-sep">·</span>
            <span className="art-read-time">{readingTimeLabel}</span>
          </>
        )}
        {(rt.isTranslating || rt.error) && (
          // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: pre-existing accessibility pattern preserved during Biome adoption
          <span
            className={`art-translate-status ${rt.error ? "error" : "loading"}`}
            data-no-hover-preview
            title={rt.error || t("articleList.translateStatusLoading")}
            aria-label={rt.error || t("articleList.translateStatusLoading")}
            onMouseEnter={onLeaveHover}
          >
            <Icon
              name={rt.error ? "alert" : "refresh"}
              size={11}
              className={rt.error ? undefined : "spinning"}
            />
          </span>
        )}
        {a.isStarred && (
          <span className="art-star">
            <Icon name="star-fill" size={12} />
          </span>
        )}
        {a.readLater && !a.isStarred && (
          <span className="art-star">
            <Icon name="bookmark-fill" size={12} />
          </span>
        )}
      </div>
      <div className="art-title-row">
        <div className="art-title-stack">
          <h3
            className="art-title"
            lang={rt.titleLang}
            title={
              rt.hasTranslation && !rt.originalTitle
                ? normalizeTitle(a.title)
                : undefined
            }
          >
            {rt.title}
          </h3>
          {rt.originalTitle && (
            <p className="art-title-orig">{rt.originalTitle}</p>
          )}
        </div>
        <TriageBadge triage={a.triage} variant="row" />
      </div>
      {!hideSummary && rt.snippet && (
        <p
          className="art-snippet"
          lang={rt.snippetLang}
          title={rt.hasTranslation ? (a.snippet ?? undefined) : undefined}
        >
          {rt.snippet}
        </p>
      )}
    </div>
  );
});

export const ArticleGalleryCard = memo(function ArticleGalleryCard({
  article: a,
  feed,
  selected,
  bulkSelected,
  multiSelectMode,
  targetLang = "zh-CN",
  translateEngine = "google",
  listTranslateMode = "off",
  onRowClick,
  onContextMenu,
  onHover,
  onLeaveHover,
}: {
  article: ArticleSummary;
  feed: Feed | undefined;
  selected: boolean;
  bulkSelected: boolean;
  multiSelectMode: boolean;
  targetLang?: string;
  translateEngine?: string;
  listTranslateMode?: "auto" | "off";
  onRowClick: (a: ArticleSummary, e: React.MouseEvent) => void;
  onContextMenu: (a: ArticleSummary, e: React.MouseEvent) => void;
  onHover: (a: ArticleSummary, e: React.MouseEvent) => void;
  onLeaveHover: () => void;
}) {
  const { t, i18n } = useTranslation();
  const listBilingualTitles = useUi((s) => s.prefs.listBilingualTitles);
  const readingTimeLabel = shouldShowArticleReadingTime(a)
    ? getReadingTimeCopy(i18n.language).approxMinutes(a.readingTimeMins!)
    : null;
  const translationKey = listTranslationKey(a.id, targetLang, translateEngine);
  const liveTranslation = useListTranslation((s) => s.jobs[translationKey]);
  const rt = resolveRowTranslation(
    a,
    liveTranslation,
    listTranslateMode,
    t("error.unknown"),
    listBilingualTitles,
  );
  const { src, onError } = useRecoveredThumb(a.imageUrl, a.url);
  const sourceLabel =
    feed?.sourceType === "local_document" &&
    (feed.title === "Local Library" ||
      feed.title === "本地文档库" ||
      feed.title === "ローカルライブラリ")
      ? t("analytics.sourceLocalDocument")
      : feed?.sourceType === "web_clip" &&
          (feed.title === "Saved Web Pages" ||
            feed.title === "网页剪藏" ||
            feed.title === "ウェブクリッパー")
        ? t("analytics.sourceWebClip")
        : feed?.title || a.feedTitle || "";

  return (
    // biome-ignore lint/a11y/useFocusableInteractive: listbox manages focus via aria-activedescendant
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard navigation is handled on the parent listbox
    <div
      id={`option-article-${a.id}`}
      role="option"
      aria-selected={multiSelectMode ? bulkSelected : selected}
      className={`art-gallery-card ${selected ? "selected" : ""} ${
        bulkSelected ? "bulk-selected" : ""
      } ${a.isRead ? "read" : ""}`}
      onClick={(e) => onRowClick(a, e)}
      onContextMenu={(e) => onContextMenu(a, e)}
      onMouseEnter={(e) => onHover(a, e)}
      onMouseLeave={onLeaveHover}
    >
      <div className="art-gallery-media">
        {src ? (
          <img
            className="art-gallery-img"
            src={src}
            alt=""
            loading="lazy"
            onError={onError}
          />
        ) : (
          <div className="art-gallery-typo">
            <span className="art-gallery-typo-kicker">{sourceLabel}</span>
            <p
              className="art-gallery-typo-excerpt"
              lang={rt.snippet ? rt.snippetLang : rt.titleLang}
              title={rt.hasTranslation ? (a.snippet ?? a.title) : undefined}
            >
              {rt.snippet || rt.title}
            </p>
          </div>
        )}
        {multiSelectMode && (
          <span
            className={`art-gallery-select-check${bulkSelected ? " checked" : ""}`}
            aria-hidden="true"
          >
            {bulkSelected && <Icon name="check" size={10} />}
          </span>
        )}
        {!a.isRead && <span className="art-gallery-unread-dot" />}
      </div>
      <div className="art-gallery-body">
        <div className="art-gallery-title-stack">
          <h3
            className="art-gallery-title"
            lang={rt.titleLang}
            title={
              rt.hasTranslation && !rt.originalTitle
                ? normalizeTitle(a.title)
                : undefined
            }
          >
            {rt.title}
          </h3>
          {rt.originalTitle && (
            <p className="art-gallery-title-orig">{rt.originalTitle}</p>
          )}
        </div>
        <div className="art-gallery-meta">
          <span className="art-gallery-source">{sourceLabel}</span>
          <span className="art-gallery-meta-end">
            {(rt.isTranslating || rt.error) && (
              // biome-ignore lint/a11y/noStaticElementInteractions: mirrors ArticleListRow translate status pattern
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: mirrors ArticleListRow translate status pattern
              <span
                className={`art-translate-status ${rt.error ? "error" : "loading"}`}
                data-no-hover-preview
                title={rt.error || t("articleList.translateStatusLoading")}
                aria-label={rt.error || t("articleList.translateStatusLoading")}
                onMouseEnter={onLeaveHover}
              >
                <Icon
                  name={rt.error ? "alert" : "refresh"}
                  size={11}
                  className={rt.error ? undefined : "spinning"}
                />
              </span>
            )}
            {a.isStarred && (
              <span className="art-gallery-status-icon">
                <Icon name="star-fill" size={11} />
              </span>
            )}
            {a.readLater && !a.isStarred && (
              <span className="art-gallery-status-icon">
                <Icon name="bookmark-fill" size={11} />
              </span>
            )}
            <span className="art-gallery-time">{relTime(a.publishedAt)}</span>
            {readingTimeLabel && (
              <>
                <span className="art-sep">·</span>
                <span className="art-gallery-read-time">
                  {readingTimeLabel}
                </span>
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
});

export default memo(ArticleList);
