import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { pushMarkReadUndoToast } from "../lib/bulkUndo";
import { copyTextToClipboard } from "../lib/clipboard";
import { fetchErrorText } from "../lib/errors";
import { isComposingKey } from "../lib/ime";
import { isMac, modCombo } from "../lib/platform";
import { TAG_PALETTE, tagColor } from "../lib/tagColors";
import { useUi } from "../store";
import { reportError, withUndo } from "../toast";
import type {
  ArticleQuery,
  Feed,
  Folder,
  SavedView,
  Tag,
  Topic,
} from "../types";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import FeedAvatar from "./FeedAvatar";
import Icon, { type IconName } from "./Icon";
import { isSavedViewIcon } from "./SavedViewDialog";

const PromptDialog = lazy(() => import("./PromptDialog"));
const SavedViewDialog = lazy(() => import("./SavedViewDialog"));
const TopicEditorDialog = lazy(() => import("./TopicEditorDialog"));
const TopicHealthDialog = lazy(() => import("./TopicHealthDialog"));

interface Props {
  onAddFeed: () => void;
  onOpenSettings: (section?: string) => void;
  onSearchClick: () => void;
  /** Opens the feed-edit dialog (URL + per-feed settings) for one feed.
   *  Owned by the App so the dialog joins the modalOpen mirror. */
  onEditFeed: (feed: Feed) => void;
  /** Opens the Feed Health Auditor modal. */
  onOpenFeedHealth?: () => void;
  /** Refresh feeds. With no scope refreshes everything (the toolbar button);
   *  pass `{ feedId }` or `{ folderId }` for the per-source context menus. */
  onRefresh: (scope?: { feedId?: number; folderId?: number }) => void;
  refreshing: boolean;
  onToast: (msg: string) => void;
}

const EMPTY_FEEDS: Feed[] = [];
const EMPTY_FOLDERS: Folder[] = [];

const sameQuery = (a: ArticleQuery, b: ArticleQuery) =>
  a.kind === b.kind &&
  ("value" in a && "value" in b ? a.value === b.value : true);

/** Enter / Space activator for a div that behaves as a button — gives the
 *  sidebar's clickable rows keyboard parity with their onClick. */
const onActivate = (fn: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fn();
  }
};

type Menu =
  | { x: number; y: number; kind: "feed"; feed: Feed }
  | { x: number; y: number; kind: "folder"; folder: Folder }
  | { x: number; y: number; kind: "tag"; tag: Tag }
  | { x: number; y: number; kind: "topic"; topic: Topic }
  | { x: number; y: number; kind: "savedView"; view: SavedView };

type Prompt = {
  title: string;
  initial: string;
  placeholder: string;
  onSubmit: (v: string) => void;
};

function SbItem({
  icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: IconName;
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className={`sb-item ${active ? "active" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={active || undefined}
      onClick={onClick}
      onKeyDown={onActivate(onClick)}
    >
      <span className="sb-ico">
        <Icon name={icon} size={15} />
      </span>
      <span className="sb-label">{label}</span>
      {count != null && count > 0 && <span className="sb-count">{count}</span>}
    </div>
  );
}

function Sidebar({
  onAddFeed,
  onOpenSettings,
  onSearchClick,
  onEditFeed,
  onOpenFeedHealth,
  onRefresh,
  refreshing,
  onToast,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const query = useUi((s) => s.query);
  const selectStore = useUi((s) => s.select);
  const briefingOpen = useUi((s) => s.briefingOpen);
  const highlightsOpen = useUi((s) => s.highlightsOpen);
  const select = (nextQuery: ArticleQuery, label: string) => {
    const sameView =
      !briefingOpen && !highlightsOpen && sameQuery(nextQuery, query);
    selectStore(nextQuery, label);
    if (sameView) {
      useUi.getState().consumePendingListRefresh();
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      if (nextQuery.kind === "topic") {
        void qc.invalidateQueries({
          queryKey: ["topic-articles", nextQuery.value],
        });
        void qc.invalidateQueries({
          queryKey: ["topic-timeline", nextQuery.value],
        });
      }
    }
  };
  const setBriefingOpen = useUi((s) => s.setBriefingOpen);
  const setHighlightsOpen = useUi((s) => s.setHighlightsOpen);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const showCounts = useUi((s) => s.prefs.showSidebarCounts);
  const unreadOnly = useUi((s) => s.prefs.sidebarUnreadOnly);
  const setPref = useUi((s) => s.setPref);

  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const counts = useQuery({ queryKey: ["counts"], queryFn: api.smartCounts });
  const tags = useQuery({ queryKey: ["tags"], queryFn: api.listTags });
  const topicsQuery = useQuery({
    queryKey: ["topics"],
    queryFn: api.listTopics,
  });
  const savedViewsQuery = useQuery({
    queryKey: ["saved-views"],
    queryFn: api.listSavedViews,
  });
  const savedViewCountsQuery = useQuery({
    queryKey: ["saved-view-counts"],
    queryFn: api.listPinnedSavedViewCounts,
    staleTime: 15_000,
  });
  const [savedViewEditor, setSavedViewEditor] = useState<{
    view?: SavedView | null;
    initialQuery?: string;
  } | null>(null);
  const [showUnpinnedViews, setShowUnpinnedViews] = useState(false);
  const savedViewReorderSeqRef = useRef(0);
  const [topicEditor, setTopicEditor] = useState<{
    topic?: Topic | null;
    seedTag?: string;
  } | null>(null);
  const [topicHealth, setTopicHealth] = useState<Topic | null>(null);
  const [topicDragId, setTopicDragId] = useState<number | null>(null);
  const topicReorderSeqRef = useRef(0);

  const [collapsed, setCollapsed] = useState<Record<number, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("collapsedFolders") || "{}");
    } catch {
      return {};
    }
  });
  useEffect(() => {
    localStorage.setItem("collapsedFolders", JSON.stringify(collapsed));
  }, [collapsed]);

  const [menu, setMenu] = useState<Menu | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const [dropFolder, setDropFolder] = useState<number | "none" | null>(null);
  const [tagDragId, setTagDragId] = useState<number | null>(null);
  const [tagOverId, setTagOverId] = useState<number | null>(null);

  // Feed/folder/tag mutations only touch the article-bearing caches — a bare
  // invalidateQueries() would also refetch AI summaries, settings and storage
  // stats. refreshAfterBulk() invalidates just the relevant keys.
  const guard = (p: Promise<unknown>, ok: string) =>
    p
      .then(() => {
        actions.refreshAfterBulk();
        onToast(ok);
      })
      .catch((e) => reportError(e));

  // Destructive feed/folder/tag deletes run behind an Undo window: the row
  // disappears at once, but the irreversible backend call is deferred ~6s so
  // a misclick can be taken back. `makeDelete` is a thunk — the backend call
  // must not start until the window actually closes.
  //
  // The optimistic removal also resets a now-dangling selection: the active
  // view, or the open article, may point at the entity that just vanished.
  // Deleting a feed cascade-deletes its articles, so a still-open article
  // from it is closed too (the reader would otherwise show a load error).
  const guardDelete = (
    makeDelete: () => Promise<unknown>,
    toastText: string,
    kind: "feed" | "folder" | "tag",
    id: number,
  ) => {
    const cacheKey =
      kind === "feed" ? "feeds" : kind === "folder" ? "folders" : "tags";
    // Snapshots taken before the optimistic edit, restored verbatim on undo
    // (or if the eventual delete fails).
    const prevList = qc.getQueryData<{ id: number }[]>([cacheKey]);
    const prevFeeds =
      kind === "folder" ? qc.getQueryData<Feed[]>(["feeds"]) : undefined;
    const restore = () => {
      if (prevList) qc.setQueryData([cacheKey], prevList);
      if (prevFeeds) qc.setQueryData(["feeds"], prevFeeds);
    };

    withUndo({
      text: toastText,
      apply: () => {
        qc.setQueryData<{ id: number }[]>([cacheKey], (old) =>
          old?.filter((x) => x.id !== id),
        );
        // Deleting a folder orphans its feeds to "uncategorized" (the DB FK
        // is ON DELETE SET NULL) — mirror that so they don't briefly vanish
        // from the tree during the undo window.
        if (kind === "folder") {
          qc.setQueryData<Feed[]>(["feeds"], (old) =>
            old?.map((f) => (f.folderId === id ? { ...f, folderId: null } : f)),
          );
        }
        const st = useUi.getState();
        if (st.query.kind === kind && st.query.value === id) {
          st.select({ kind: "all" }, t("smart.all"));
        } else if (kind === "feed" && st.selectedArticleId != null) {
          const open = qc.getQueryData<{ feedId: number }>([
            "article",
            st.selectedArticleId,
          ]);
          if (open?.feedId === id) st.openArticle(null);
        }
      },
      commit: () => {
        makeDelete()
          .then(() => actions.refreshAfterBulk())
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const allFeeds = feeds.data ?? EMPTY_FEEDS;
  const allFolders = folders.data ?? EMPTY_FOLDERS;
  const allTags = tags.data ?? [];
  const isActive = (q: ArticleQuery) =>
    !briefingOpen && !highlightsOpen && sameQuery(q, query);

  // Keep the selected feed in view. Opening an article from search jumps the
  // selection to a feed that may be scrolled out of sight — or hidden inside a
  // collapsed folder — so reveal it whenever the selection changes (issue #75).
  // `block: "nearest"` is a no-op when the row is already visible, so a plain
  // in-sidebar click never jolts the list.
  const activeFeedRef = useRef<HTMLDivElement>(null);
  // Remember which selection we last scrolled to, so a background feeds refetch
  // or an unrelated folder toggle (both re-run this effect) doesn't yank the
  // list back to the active feed.
  const lastScrolledRef = useRef("");
  useEffect(() => {
    const key = JSON.stringify(query);
    if (key === lastScrolledRef.current) return;
    if (query.kind === "feed") {
      const feed = allFeeds.find((f) => f.id === query.value);
      // A collapsed folder doesn't render its feed rows, so there's nothing to
      // scroll to yet — expand it and let this effect re-run (collapsed dep)
      // once the row is mounted.
      if (feed?.folderId != null && collapsed[feed.folderId]) {
        setCollapsed((s) => ({ ...s, [feed.folderId!]: false }));
        return;
      }
    }
    lastScrolledRef.current = key;
    activeFeedRef.current?.scrollIntoView({ block: "nearest" });
  }, [query, allFeeds, collapsed]);

  // "Unread only" hides feeds with nothing unread, decluttering large
  // sidebars. The currently-selected feed is always kept so it doesn't vanish
  // from under the user the moment its last article is marked read, and the
  // filter is suspended mid-drag so a drag target never disappears.
  const activeFeedId =
    !briefingOpen && !highlightsOpen && query.kind === "feed"
      ? query.value
      : null;
  const visibleFeeds = useMemo(() => {
    if (!unreadOnly || dragId != null) return allFeeds;
    return allFeeds.filter((f) => f.unreadCount > 0 || f.id === activeFeedId);
  }, [allFeeds, unreadOnly, dragId, activeFeedId]);
  const { ungrouped, feedsByFolder } = useMemo(() => {
    const ungroupedList: Feed[] = [];
    const byFolder = new Map<number, Feed[]>();
    for (const f of visibleFeeds) {
      if (f.folderId == null) {
        ungroupedList.push(f);
      } else {
        let list = byFolder.get(f.folderId);
        if (!list) {
          list = [];
          byFolder.set(f.folderId, list);
        }
        list.push(f);
      }
    }
    return { ungrouped: ungroupedList, feedsByFolder: byFolder };
  }, [visibleFeeds]);

  // ── drag to move a feed between folders ──
  const handleDrop = (target: number | null) => {
    const feed = allFeeds.find((f) => f.id === dragId);
    setDragId(null);
    setDropFolder(null);
    if (!feed || feed.folderId === target) return;
    const folderName =
      target == null
        ? t("sidebar.uncategorized")
        : (allFolders.find((f) => f.id === target)?.name ?? "");
    guard(
      api.moveFeed(feed.id, target),
      t("sidebar.toastMoved", { feed: feed.title, folder: folderName }),
    );
  };

  // ── feed / folder context menus ──
  const markScopeAllRead = (scopeQuery: ArticleQuery) => {
    void api
      .markAllRead(scopeQuery)
      .then((changedIds) => {
        actions.refreshAfterBulk();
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
      })
      .catch(reportError);
  };

  const feedMenu = (f: Feed): MenuEntry[] => {
    const moves: MenuEntry[] = allFolders
      .filter((fo) => fo.id !== f.folderId)
      .map((fo) => ({
        icon: "folder" as const,
        label: t("sidebar.moveToFolder", { folder: fo.name }),
        onClick: () =>
          guard(
            api.moveFeed(f.id, fo.id),
            t("sidebar.toastMovedTo", { folder: fo.name }),
          ),
      }));
    if (f.folderId != null)
      moves.push({
        icon: "folder",
        label: t("sidebar.moveOutOfFolder"),
        onClick: () =>
          guard(api.moveFeed(f.id, null), t("sidebar.toastMovedOut")),
      });
    return [
      {
        icon: "check-all",
        label: t("sidebar.markAllRead"),
        onClick: () => markScopeAllRead({ kind: "feed", value: f.id }),
      },
      {
        icon: "refresh",
        label: t("sidebar.refreshFeed"),
        onClick: () => onRefresh({ feedId: f.id }),
      },
      { separator: true },
      {
        icon: "settings",
        label: t("sidebar.renameMenu"),
        onClick: () =>
          setPrompt({
            title: t("sidebar.renameFeedTitle"),
            initial: f.title,
            placeholder: t("sidebar.feedNamePlaceholder"),
            onSubmit: (v) =>
              guard(api.renameFeed(f.id, v), t("sidebar.toastRenamed")),
          }),
      },
      {
        icon: "link",
        label: t("sidebar.editMenu"),
        onClick: () => onEditFeed(f),
      },
      {
        icon: "copy",
        label: t("sidebar.copyFeedUrl"),
        onClick: () => {
          void copyTextToClipboard(f.feedUrl).then((ok) => {
            onToast(
              ok
                ? t("sidebar.toastFeedUrlCopied")
                : t("sidebar.toastFeedUrlCopyFailed"),
            );
          });
        },
      },
      ...(moves.length ? [{ separator: true } as MenuEntry, ...moves] : []),
      { separator: true },
      {
        icon: "trash",
        label: t("sidebar.unsubscribe"),
        danger: true,
        onClick: () =>
          guardDelete(
            () => api.deleteFeed(f.id),
            t("sidebar.toastUnsubscribed", { feed: f.title }),
            "feed",
            f.id,
          ),
      },
    ];
  };

  const folderMenu = (folder: Folder): MenuEntry[] => [
    {
      icon: "check-all",
      label: t("sidebar.markAllRead"),
      onClick: () => markScopeAllRead({ kind: "folder", value: folder.id }),
    },
    {
      icon: "refresh",
      label: t("sidebar.refreshFolder"),
      onClick: () => onRefresh({ folderId: folder.id }),
    },
    { separator: true },
    {
      icon: "settings",
      label: t("sidebar.renameMenu"),
      onClick: () =>
        setPrompt({
          title: t("sidebar.renameFolderTitle"),
          initial: folder.name,
          placeholder: t("sidebar.folderNamePlaceholder"),
          onSubmit: (v) =>
            guard(api.renameFolder(folder.id, v), t("sidebar.toastRenamed")),
        }),
    },
    { separator: true },
    {
      icon: "trash",
      label: t("sidebar.deleteFolder"),
      danger: true,
      onClick: () =>
        guardDelete(
          () => api.deleteFolder(folder.id),
          t("sidebar.toastFolderDeleted"),
          "folder",
          folder.id,
        ),
    },
  ];

  const tagMenu = (tag: Tag): MenuEntry[] => {
    const idx = allTags.findIndex((tg) => tg.id === tag.id);
    return [
      // Drag-reorder isn't reachable by keyboard — these give it parity.
      ...(idx > 0
        ? ([
            {
              icon: "arrow-up",
              label: t("sidebar.moveTagUp"),
              onClick: () => moveTag(tag.id, -1),
            },
          ] as MenuEntry[])
        : []),
      ...(idx >= 0 && idx < allTags.length - 1
        ? ([
            {
              icon: "arrow-down",
              label: t("sidebar.moveTagDown"),
              onClick: () => moveTag(tag.id, 1),
            },
          ] as MenuEntry[])
        : []),
      ...(allTags.length > 1 ? [{ separator: true } as MenuEntry] : []),
      {
        icon: "settings",
        label: t("sidebar.renameMenu"),
        onClick: () =>
          setPrompt({
            title: t("sidebar.renameTagTitle"),
            initial: tag.name,
            placeholder: t("sidebar.tagNamePlaceholder"),
            onSubmit: (v) =>
              guard(api.renameTag(tag.id, v), t("sidebar.toastRenamed")),
          }),
      },
      {
        swatches: Object.entries(TAG_PALETTE).map(([value, color]) => ({
          value,
          color,
        })),
        current: tag.color,
        // The recolour is instantly visible on the dot, so no toast — just
        // refresh the caches that embed the tag colour.
        onPick: (color) =>
          api
            .setTagColor(tag.id, color)
            .then(() => actions.refreshAfterBulk())
            .catch((e) => reportError(e)),
      },
      { separator: true },
      {
        icon: "trash",
        label: t("sidebar.deleteTag"),
        danger: true,
        onClick: () =>
          guardDelete(
            () => api.deleteTag(tag.id),
            t("sidebar.toastTagDeleted"),
            "tag",
            tag.id,
          ),
      },
    ];
  };

  const createTag = () =>
    setPrompt({
      title: t("sidebar.newTagTitle"),
      initial: "",
      placeholder: t("sidebar.tagNamePlaceholder"),
      onSubmit: (v) => guard(api.createTag(v), t("sidebar.toastTagCreated")),
    });

  // Creating a folder only touches the folders list, which `refreshAfterBulk`
  // (and thus `guard`) doesn't cover — invalidate it explicitly.
  const createFolder = () =>
    setPrompt({
      title: t("app.newFolderTitle"),
      initial: "",
      placeholder: t("app.folderNamePlaceholder"),
      onSubmit: (v) =>
        api
          .createFolder(v)
          .then(() => {
            qc.invalidateQueries({ queryKey: ["folders"] });
            onToast(t("app.folderCreated"));
          })
          .catch((e) => reportError(e)),
    });

  // Optimistically apply a new tag order, then persist; reconcile on either
  // outcome. Shared by the drag-reorder and the menu's move up/down.
  const persistTagOrder = (next: Tag[]) => {
    qc.setQueryData(["tags"], next);
    api
      .reorderTags(next.map((tg) => tg.id))
      .catch((e) => reportError(e))
      .finally(() => qc.invalidateQueries({ queryKey: ["tags"] }));
  };

  // ── drag to reorder tags ──
  const dropTag = (targetId: number) => {
    const from = allTags.findIndex((tg) => tg.id === tagDragId);
    const to = allTags.findIndex((tg) => tg.id === targetId);
    setTagDragId(null);
    setTagOverId(null);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...allTags];
    const [moved] = next.splice(from, 1);
    // The `drop-above` indicator marks an insertion point *before* the target
    // tag. After removing the dragged item, every index past `from` shifts
    // down by one — so a downward drag must insert at `to - 1` to land the
    // tag above the target, not below it.
    const insertAt = from < to ? to - 1 : to;
    next.splice(insertAt, 0, moved);
    persistTagOrder(next);
  };

  // Keyboard-reachable counterpart to the drag-reorder: swap a tag with its
  // neighbour. `dir` is -1 (up) or 1 (down).
  const moveTag = (tagId: number, dir: -1 | 1) => {
    const i = allTags.findIndex((tg) => tg.id === tagId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= allTags.length) return;
    const next = [...allTags];
    [next[i], next[j]] = [next[j], next[i]];
    persistTagOrder(next);
  };

  // PR-03's rescue toast CTA asks for a topic. Claim the event first (App's
  // plain-tag fallback bails on `defaultPrevented`) and open the editor
  // pre-seeded with the rescued tag.
  useEffect(() => {
    const onTopicFromTag = (e: Event) => {
      e.preventDefault();
      const detail = (e as CustomEvent<{ tag?: string; name?: string }>).detail;
      const seedTag = detail?.tag?.trim();
      setTopicEditor({ seedTag: seedTag || undefined });
    };
    window.addEventListener("papr:create-topic-from-tag", onTopicFromTag);
    const onOpenSavedView = (event: Event) => {
      const detail = (event as CustomEvent<{ queryText?: string }>).detail;
      setSavedViewEditor({
        view: null,
        initialQuery: detail?.queryText?.trim() ?? "",
      });
    };
    window.addEventListener("papr:open-saved-view-dialog", onOpenSavedView);
    return () => {
      window.removeEventListener("papr:create-topic-from-tag", onTopicFromTag);
      window.removeEventListener(
        "papr:open-saved-view-dialog",
        onOpenSavedView,
      );
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))
      return;
    // These come from the Rust scheduler / commands over Tauri's event bus; a
    // DOM window listener would never receive them.
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ["topics"] });
      // Topic edits re-run the matcher: membership and the derived timeline
      // go stale with the lane list.
      void qc.invalidateQueries({ queryKey: ["topic-articles"] });
      void qc.invalidateQueries({ queryKey: ["article-topics"] });
    };
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const subs = ["topics-updated", "feeds-updated", "triage-updated"].map(
      (name) =>
        listen(name, refresh).then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        }),
    );
    void Promise.all(subs);
    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [qc]);

  const refreshTopics = () => {
    void qc.invalidateQueries({ queryKey: ["topics"] });
    // A mounted TopicDetailList owns its own query — a seed/tag/threshold edit
    // changes its membership and stats, and only this key carries them.
    void qc.invalidateQueries({ queryKey: ["topic-articles"] });
    void qc.invalidateQueries({ queryKey: ["article-topics"] });
    actions.refreshAfterBulk();
  };

  const refreshSavedViews = () => {
    void qc.invalidateQueries({ queryKey: ["saved-views"] });
    void qc.invalidateQueries({ queryKey: ["saved-view-counts"] });
    actions.refreshAfterBulk();
  };

  const pinnedSavedViews = useMemo(
    () => (savedViewsQuery.data ?? []).filter((v) => v.pinned),
    [savedViewsQuery.data],
  );
  const unpinnedSavedViews = useMemo(
    () => (savedViewsQuery.data ?? []).filter((v) => !v.pinned),
    [savedViewsQuery.data],
  );
  const savedViewCountById = useMemo(() => {
    const map = new Map<number, number>();
    for (const c of savedViewCountsQuery.data ?? []) {
      map.set(c.id, c.unreadCount);
    }
    return map;
  }, [savedViewCountsQuery.data]);

  const moveSavedView = (viewId: number, dir: -1 | 1) => {
    const list = savedViewsQuery.data ?? [];
    const idx = list.findIndex((x) => x.id === viewId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= list.length) return;
    const next = [...list];
    [next[idx], next[target]] = [next[target], next[idx]];
    const seq = ++savedViewReorderSeqRef.current;
    qc.setQueryData(["saved-views"], next);
    api.reorderSavedViews(next.map((x) => x.id)).catch((e) => {
      if (savedViewReorderSeqRef.current === seq) {
        qc.setQueryData(["saved-views"], list);
      }
      reportError(e);
    });
  };

  const toggleSavedViewPinned = (view: SavedView) => {
    api
      .updateSavedView(view.id, {
        name: view.name,
        icon: view.icon,
        queryText: view.queryText,
        searchMode: view.searchMode,
        pinned: !view.pinned,
      })
      .then(() => {
        refreshSavedViews();
        onToast(
          view.pinned
            ? t("savedViews.unpinnedToast", { name: view.name })
            : t("savedViews.pinnedToast", { name: view.name }),
        );
      })
      .catch(reportError);
  };

  const deleteSavedViewWithUndo = (view: SavedView) => {
    const restore = () => {
      qc.setQueryData<SavedView[]>(["saved-views"], (list) => {
        if (!list || list.some((x) => x.id === view.id)) return list;
        return [...list, view].sort((a, b) => a.sortOrder - b.sortOrder);
      });
    };
    withUndo({
      text: t("savedViews.deletedToast", { name: view.name }),
      apply: () => {
        qc.setQueryData<SavedView[]>(["saved-views"], (list) =>
          list ? list.filter((x) => x.id !== view.id) : list,
        );
        if (query.kind === "savedView" && query.value === view.id) {
          select({ kind: "all" }, t("smart.all"));
        }
      },
      commit: () => {
        api
          .deleteSavedView(view.id)
          .then(refreshSavedViews)
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const savedViewMenu = (view: SavedView): MenuEntry[] => {
    const list = savedViewsQuery.data ?? [];
    const idx = list.findIndex((x) => x.id === view.id);
    return [
      {
        icon: "settings",
        label: t("savedViews.editAction"),
        onClick: () => setSavedViewEditor({ view }),
      },
      {
        icon: "pin",
        label: view.pinned
          ? t("savedViews.unpinAction")
          : t("savedViews.pinAction"),
        onClick: () => toggleSavedViewPinned(view),
      },
      ...(idx > 0
        ? ([
            {
              icon: "arrow-up",
              label: t("savedViews.moveUp"),
              onClick: () => moveSavedView(view.id, -1),
            },
          ] as MenuEntry[])
        : []),
      ...(idx >= 0 && idx < list.length - 1
        ? ([
            {
              icon: "arrow-down",
              label: t("savedViews.moveDown"),
              onClick: () => moveSavedView(view.id, 1),
            },
          ] as MenuEntry[])
        : []),
      {
        icon: "check-all",
        label: t("sidebar.markAllRead"),
        onClick: () => markScopeAllRead({ kind: "savedView", value: view.id }),
      },
      { separator: true },
      {
        icon: "trash",
        label: t("savedViews.deleteAction"),
        danger: true,
        onClick: () => deleteSavedViewWithUndo(view),
      },
    ];
  };

  const deleteTopicWithUndo = (topic: Topic) => {
    // Merge the deleted lane back into whatever the list holds *now*: another
    // lane may have been renamed or dragged while the undo window ran, and
    // restoring the pre-delete snapshot would overwrite that with stale rows.
    const restore = () => {
      qc.setQueryData<Topic[]>(["topics"], (list) => {
        if (!list || list.some((x) => x.id === topic.id)) return list;
        return [...list, topic].sort((a, b) => a.position - b.position);
      });
    };
    withUndo({
      text: t("topics.deletedToast", { name: topic.name }),
      apply: () => {
        qc.setQueryData<Topic[]>(["topics"], (list) =>
          list ? list.filter((x) => x.id !== topic.id) : list,
        );
        if (query.kind === "topic" && query.value === topic.id) {
          select({ kind: "all" }, t("smart.all"));
        }
      },
      commit: () => {
        api
          .deleteTopic(topic.id)
          .then(refreshTopics)
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const toggleTopicPinned = (topic: Topic) => {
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
      .then(refreshTopics)
      .catch((e) => reportError(e));
  };

  const reorderTopics = (sourceId: number, targetId: number) => {
    const list = topicsQuery.data ?? [];
    const from = list.findIndex((x) => x.id === sourceId);
    const to = list.findIndex((x) => x.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...list];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const seq = ++topicReorderSeqRef.current;
    qc.setQueryData(["topics"], next);
    api.reorderTopics(next.map((x) => x.id)).catch((e) => {
      if (topicReorderSeqRef.current === seq) {
        qc.setQueryData(["topics"], list);
      }
      reportError(e);
    });
  };

  const moveTopic = (topicId: number, dir: -1 | 1) => {
    const list = topicsQuery.data ?? [];
    const idx = list.findIndex((x) => x.id === topicId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= list.length) return;
    const next = [...list];
    [next[idx], next[target]] = [next[target], next[idx]];
    const seq = ++topicReorderSeqRef.current;
    qc.setQueryData(["topics"], next);
    api.reorderTopics(next.map((x) => x.id)).catch((e) => {
      if (topicReorderSeqRef.current === seq) {
        qc.setQueryData(["topics"], list);
      }
      reportError(e);
    });
  };

  const topicMenu = (topic: Topic): MenuEntry[] => {
    const list = topicsQuery.data ?? [];
    const idx = list.findIndex((x) => x.id === topic.id);
    return [
      { label: t("topics.healthBtn"), onClick: () => setTopicHealth(topic) },
      { label: t("topics.editBtn"), onClick: () => setTopicEditor({ topic }) },
      ...(idx > 0
        ? ([
            {
              icon: "arrow-up",
              label: t("sidebar.moveTagUp"),
              onClick: () => moveTopic(topic.id, -1),
            },
          ] as MenuEntry[])
        : []),
      ...(idx >= 0 && idx < list.length - 1
        ? ([
            {
              icon: "arrow-down",
              label: t("sidebar.moveTagDown"),
              onClick: () => moveTopic(topic.id, 1),
            },
          ] as MenuEntry[])
        : []),
      {
        label: topic.pinned
          ? t("topics.unpinBriefing")
          : t("topics.pinBriefing"),
        onClick: () => toggleTopicPinned(topic),
      },
      {
        label: t("topics.markAllRead"),
        onClick: () => markScopeAllRead({ kind: "topic", value: topic.id }),
      },
      {
        label: t("topics.deleteTopic"),
        danger: true,
        onClick: () => deleteTopicWithUndo(topic),
      },
    ];
  };

  const topicRow = (topic: Topic) => {
    const active = isActive({ kind: "topic", value: topic.id });
    return (
      // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
      <div
        key={topic.id}
        className={`sb-item topic-row ${active ? "active" : ""} ${
          topicDragId === topic.id ? "dragging" : ""
        }`}
        role="button"
        tabIndex={0}
        aria-current={active || undefined}
        draggable
        onDragStart={() => setTopicDragId(topic.id)}
        onDragEnd={() => setTopicDragId(null)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={() => {
          if (topicDragId != null) reorderTopics(topicDragId, topic.id);
          setTopicDragId(null);
        }}
        onClick={() => select({ kind: "topic", value: topic.id }, topic.name)}
        onKeyDown={(e) => {
          if (isComposingKey(e.nativeEvent)) return;
          if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            moveTopic(topic.id, e.key === "ArrowUp" ? -1 : 1);
            return;
          }
          onActivate(() =>
            select({ kind: "topic", value: topic.id }, topic.name),
          )(e);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, kind: "topic", topic });
        }}
        title={topic.name}
      >
        <span
          className="topic-dot"
          style={{ background: tagColor(topic.color) }}
          aria-hidden
        />
        <span className="sb-label">{topic.name}</span>
        {showCounts && topic.unreadCount > 0 && (
          <span className="sb-count">{topic.unreadCount}</span>
        )}
      </div>
    );
  };

  // ── feed row ──
  const feedRow = (f: Feed) => {
    const active = isActive({ kind: "feed", value: f.id });
    return (
      // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
      <div
        key={f.id}
        ref={active ? activeFeedRef : undefined}
        className={`sb-item ${active ? "active" : ""} ${
          dragId === f.id ? "dragging" : ""
        }`}
        role="button"
        tabIndex={0}
        aria-current={active || undefined}
        draggable
        onDragStart={() => setDragId(f.id)}
        onDragEnd={() => {
          setDragId(null);
          setDropFolder(null);
        }}
        onClick={() => select({ kind: "feed", value: f.id }, f.title)}
        onKeyDown={onActivate(() =>
          select({ kind: "feed", value: f.id }, f.title),
        )}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, kind: "feed", feed: f });
        }}
        title={
          f.fetchError
            ? fetchErrorText(f.fetchError, t)
            : f.autoPausedAt
              ? t("feedHealth.autoPaused")
              : f.title
        }
      >
        <FeedAvatar title={f.title} faviconUrl={f.faviconUrl} seed={f.id} />
        <span className="sb-label">{f.title}</span>
        {(f.fetchError ||
          f.autoPausedAt ||
          (f.consecutiveFailures ?? 0) > 0) && (
          <span
            className="sb-warn"
            role="img"
            aria-label={t("sidebar.feedError")}
          >
            !
          </span>
        )}
        {showCounts && f.unreadCount > 0 && (
          <span className="sb-count">{f.unreadCount}</span>
        )}
      </div>
    );
  };

  return (
    <nav className="sidebar" aria-label={t("sidebar.navigation")}>
      {isMac && <div className="titlebar" data-tauri-drag-region />}

      {isMac && (
        <div className="sb-brand">
          <img className="sb-brand-mark" src="/papr.svg" alt="" />
          <span className="sb-brand-name">Papr</span>
        </div>
      )}

      {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="sidebar-search"
        role="button"
        tabIndex={0}
        onClick={onSearchClick}
        onKeyDown={onActivate(onSearchClick)}
      >
        <Icon name="search" size={13} />
        <span>{t("sidebar.searchArticles")}</span>
        <kbd>{modCombo("K")}</kbd>
      </div>

      <div className="sidebar-scroll">
        {!(feeds.isSuccess && allFeeds.length === 0) && (
          <>
            <div className="sb-section-title">
              <span>{t("sidebar.library")}</span>
            </div>
            <SbItem
              icon="inbox"
              label={t("smart.all")}
              active={isActive({ kind: "all" })}
              onClick={() => select({ kind: "all" }, t("smart.all"))}
            />
            <SbItem
              icon="unread"
              label={t("smart.unread")}
              count={showCounts ? counts.data?.unread : undefined}
              active={isActive({ kind: "unread" })}
              onClick={() => select({ kind: "unread" }, t("smart.unread"))}
            />
            <SbItem
              icon="star"
              label={t("smart.starred")}
              count={showCounts ? counts.data?.starred : undefined}
              active={isActive({ kind: "starred" })}
              onClick={() => select({ kind: "starred" }, t("smart.starred"))}
            />
            <SbItem
              icon="bookmark"
              label={t("smart.readLater")}
              count={showCounts ? counts.data?.readLater : undefined}
              active={isActive({ kind: "readLater" })}
              onClick={() =>
                select({ kind: "readLater" }, t("smart.readLater"))
              }
            />
            <SbItem
              icon="highlighter"
              label={t("smart.highlights")}
              count={showCounts ? counts.data?.highlights : undefined}
              active={highlightsOpen}
              onClick={() => setHighlightsOpen(true)}
            />
            <SbItem
              icon="layers"
              label={t("smart.aiDedup")}
              count={showCounts ? counts.data?.aiDedup : undefined}
              active={isActive({ kind: "aiDedup" })}
              onClick={() => select({ kind: "aiDedup" }, t("smart.aiDedup"))}
            />
            <SbItem
              icon="sparkle"
              label={t("briefing.title")}
              active={briefingOpen}
              onClick={() => setBriefingOpen(true)}
            />

            <div className="sb-section-title">
              <span>{t("savedViews.sectionTitle")}</span>
              <span className="sb-section-actions">
                <button
                  type="button"
                  className="icon-btn-sm"
                  onClick={() => setSavedViewEditor({ view: null })}
                  title={t("savedViews.newTitle")}
                  aria-label={t("savedViews.newTitle")}
                >
                  <Icon name="plus" size={12} />
                </button>
              </span>
            </div>
            {(() => {
              const savedViewRow = (sv: SavedView) => {
                const active = isActive({ kind: "savedView", value: sv.id });
                const unread = savedViewCountById.get(sv.id) ?? 0;
                const iconName: IconName = isSavedViewIcon(sv.icon)
                  ? sv.icon
                  : "sparkle";
                return (
                  // biome-ignore lint/a11y/useSemanticElements: matches sidebar row accessibility pattern
                  <div
                    key={sv.id}
                    className={`sb-item ${active ? "active" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-current={active || undefined}
                    title={sv.queryText}
                    onClick={() =>
                      select(
                        { kind: "savedView", value: sv.id },
                        sv.name || t("smart.savedView"),
                      )
                    }
                    onKeyDown={onActivate(() =>
                      select(
                        { kind: "savedView", value: sv.id },
                        sv.name || t("smart.savedView"),
                      ),
                    )}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        kind: "savedView",
                        view: sv,
                      });
                    }}
                  >
                    <span className="sb-ico">
                      <Icon name={iconName} size={15} />
                    </span>
                    <span className="sb-label">{sv.name}</span>
                    {showCounts && sv.pinned && unread > 0 && (
                      <span className="sb-count">{unread}</span>
                    )}
                  </div>
                );
              };
              if (
                pinnedSavedViews.length === 0 &&
                unpinnedSavedViews.length === 0
              ) {
                return (
                  !savedViewsQuery.isLoading &&
                  !savedViewsQuery.isError && (
                    <button
                      type="button"
                      className="sb-topic-empty"
                      onClick={() => setSavedViewEditor({ view: null })}
                    >
                      + {t("savedViews.emptyHint")}
                    </button>
                  )
                );
              }
              return (
                <>
                  {pinnedSavedViews.map(savedViewRow)}
                  {unpinnedSavedViews.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="sb-item"
                        aria-expanded={showUnpinnedViews}
                        onClick={() => setShowUnpinnedViews((v) => !v)}
                      >
                        <span className="sb-ico">
                          <Icon
                            name={
                              showUnpinnedViews
                                ? "chevron-down"
                                : "chevron-right"
                            }
                            size={13}
                          />
                        </span>
                        <span className="sb-label">
                          {showUnpinnedViews
                            ? t("savedViews.hideUnpinned", {
                                count: unpinnedSavedViews.length,
                              })
                            : t("savedViews.showUnpinned", {
                                count: unpinnedSavedViews.length,
                              })}
                        </span>
                      </button>
                      {showUnpinnedViews &&
                        unpinnedSavedViews.map(savedViewRow)}
                    </>
                  )}
                </>
              );
            })()}

            <div className="sb-section-title">
              <span>{t("topics.sectionTitle")}</span>
              <span className="sb-section-actions">
                <button
                  type="button"
                  className="icon-btn-sm"
                  onClick={() => setTopicEditor({})}
                  title={t("topics.createNew")}
                  aria-label={t("topics.createNew")}
                >
                  <Icon name="tag" size={12} />
                </button>
              </span>
            </div>
            {topicsQuery.data && topicsQuery.data.length > 0
              ? topicsQuery.data.map(topicRow)
              : !topicsQuery.isLoading &&
                !topicsQuery.isError && (
                  <button
                    type="button"
                    className="sb-topic-empty"
                    title={t("topics.emptyCollectHint")}
                    onClick={() => setTopicEditor({})}
                  >
                    + {t("topics.emptyHint")}
                  </button>
                )}
          </>
        )}

        <div className="sb-section-title">
          <span>{t("sidebar.feeds")}</span>
          {!(feeds.isSuccess && allFeeds.length === 0) && (
            <span className="sb-section-actions">
              {(() => {
                const unhealthyCount = allFeeds.filter(
                  (f) =>
                    f.autoPausedAt != null ||
                    (f.consecutiveFailures ?? 0) > 0 ||
                    f.fetchError != null,
                ).length;
                if (unhealthyCount === 0 || !onOpenFeedHealth) return null;
                return (
                  <button
                    type="button"
                    className="sb-health-badge"
                    onClick={onOpenFeedHealth}
                    title={t("feedHealth.sidebarBadgeTitle", {
                      count: unhealthyCount,
                    })}
                    aria-label={t("feedHealth.sidebarBadgeTitle", {
                      count: unhealthyCount,
                    })}
                  >
                    <Icon name="alert" size={11} />
                    <span>{unhealthyCount}</span>
                  </button>
                );
              })()}
              <button
                type="button"
                className={unreadOnly ? "icon-btn-sm active" : "icon-btn-sm"}
                onClick={() => setPref({ sidebarUnreadOnly: !unreadOnly })}
                title={t("sidebar.unreadOnly")}
                aria-label={t("sidebar.unreadOnly")}
                aria-pressed={unreadOnly}
              >
                <Icon name={unreadOnly ? "eye-off" : "eye"} size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={createFolder}
                title={t("app.newFolderTitle")}
                aria-label={t("app.newFolderTitle")}
              >
                <Icon name="folder" size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={onAddFeed}
                title={t("sidebar.addFeed")}
                aria-label={t("sidebar.addFeed")}
              >
                <Icon name="plus" size={12} />
              </button>
            </span>
          )}
        </div>

        {feeds.isError && (
          <div>
            <div className="sb-empty-caption" role="alert">
              {t("common.loadFailed")}
            </div>
            <button
              type="button"
              className="sb-topic-empty"
              disabled={feeds.isFetching}
              onClick={() => void feeds.refetch()}
            >
              {feeds.isFetching ? t("common.loading") : t("common.retry")}
            </button>
          </div>
        )}

        {feeds.isSuccess && allFeeds.length === 0 && (
          <>
            <button
              type="button"
              className="sb-item sb-add-feed-btn"
              onClick={onAddFeed}
            >
              <span className="sb-ico">
                <Icon name="plus" size={15} />
              </span>
              <span className="sb-label">{t("sidebar.addFeed")}</span>
            </button>
            <div className="sb-empty-caption">{t("sidebar.emptyCaption")}</div>
          </>
        )}

        {/* The "all read" hint is only true when *nothing* is unread: folders
            must count too — a folder holding only unread merged articles stays
            visible below (its `unreadCount` sees the hidden ai_dedup sources)
            even when every visible feed is read. */}
        {allFeeds.length > 0 &&
          unreadOnly &&
          visibleFeeds.length === 0 &&
          allFolders.every((f) => (f.unreadCount ?? 0) === 0) && (
            <div>
              <div
                style={{
                  padding: "10px 12px 6px",
                  fontSize: 12,
                  color: "var(--muted)",
                  lineHeight: 1.5,
                }}
              >
                {t("sidebar.allReadHint")}
              </div>
              <button
                type="button"
                className="sb-topic-empty"
                onClick={() => setPref({ sidebarUnreadOnly: false })}
              >
                {t("topics.clearDayFilter")}
              </button>
            </div>
          )}

        {/* Ungrouped feeds — also the drop zone for "move out of folder".
            Rendered whenever there are ungrouped feeds, OR while a feed drag
            is in progress: without the latter, a drag-to-ungroup would have
            no target to land on once every feed lives inside a folder. */}
        {(ungrouped.length > 0 ||
          (dragId != null &&
            allFeeds.find((f) => f.id === dragId)?.folderId != null)) && (
          // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
          <div
            onDragOver={(e) => {
              if (dragId != null) {
                e.preventDefault();
                setDropFolder("none");
              }
            }}
            onDrop={() => handleDrop(null)}
            style={
              dropFolder === "none"
                ? { outline: "2px solid var(--accent)", borderRadius: 8 }
                : undefined
            }
          >
            {ungrouped.length > 0 ? (
              ungrouped.map(feedRow)
            ) : (
              <div className="sb-drop-hint">{t("sidebar.dropUngroup")}</div>
            )}
          </div>
        )}

        {allFolders.map((folder) => {
          const inFolder = feedsByFolder.get(folder.id) ?? EMPTY_FEEDS;
          // In "unread only" mode an empty folder is hidden — unless a drag is
          // active, when it must stay as a drop target. `unreadCount` counts
          // every feed in the folder *including* the hidden `ai_dedup` virtual
          // sources, so a folder holding only unread merged articles survives.
          if (
            unreadOnly &&
            dragId == null &&
            inFolder.length === 0 &&
            (folder.unreadCount ?? 0) === 0
          )
            return null;
          const isCollapsed = collapsed[folder.id];
          const folderActive = isActive({ kind: "folder", value: folder.id });
          // Aggregate unread for the folder. Shown while collapsed or when the
          // folder is the active view — expanded *and* not selected, the
          // per-feed badges already carry the same signal and a header total
          // would just duplicate them. The backend-computed total (which sees
          // the hidden ai_dedup sources) wins; the feed-sum is the fallback
          // for backends older than the field.
          const folderUnread =
            folder.unreadCount ??
            inFolder.reduce((n, f) => n + f.unreadCount, 0);
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
            <div
              key={folder.id}
              onDragOver={(e) => {
                if (dragId != null) {
                  e.preventDefault();
                  setDropFolder(folder.id);
                }
              }}
              onDrop={() => handleDrop(folder.id)}
              style={
                dropFolder === folder.id
                  ? { outline: "2px solid var(--accent)", borderRadius: 8 }
                  : undefined
              }
            >
              {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
              <div
                className={`sb-folder ${isCollapsed ? "collapsed" : ""} ${
                  folderActive ? "active" : ""
                }`}
                role="button"
                tabIndex={0}
                aria-current={folderActive || undefined}
                onClick={() =>
                  select({ kind: "folder", value: folder.id }, folder.name)
                }
                onKeyDown={onActivate(() =>
                  select({ kind: "folder", value: folder.id }, folder.name),
                )}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({
                    x: e.clientX,
                    y: e.clientY,
                    kind: "folder",
                    folder,
                  });
                }}
              >
                {/* The chevron is the expand/collapse affordance; clicking the
                    folder name selects the folder's combined article view. */}
                <button
                  type="button"
                  className="sb-folder-toggle"
                  aria-label={t(
                    isCollapsed
                      ? "sidebar.expandFolder"
                      : "sidebar.collapseFolder",
                  )}
                  aria-expanded={!isCollapsed}
                  onClick={(e) => {
                    e.stopPropagation();
                    setCollapsed((s) => ({ ...s, [folder.id]: !isCollapsed }));
                  }}
                >
                  <Icon name="chevron-down" size={11} />
                </button>
                <span className="sb-folder-name">{folder.name}</span>
                {showCounts &&
                  (isCollapsed || folderActive) &&
                  folderUnread > 0 && (
                    <span className="sb-count">{folderUnread}</span>
                  )}
              </div>
              {!isCollapsed && inFolder.map(feedRow)}
            </div>
          );
        })}

        {!(
          feeds.isSuccess &&
          allFeeds.length === 0 &&
          allTags.length === 0
        ) && (
          <>
            <div className="sb-section-title">
              <span>{t("sidebar.tags")}</span>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={createTag}
                title={t("sidebar.newTagTitle")}
                aria-label={t("sidebar.newTagTitle")}
              >
                <Icon name="plus" size={12} />
              </button>
            </div>
            {!tags.isLoading && !tags.isError && allTags.length === 0 && (
              <div
                style={{
                  padding: "4px 12px 2px",
                  fontSize: 11.5,
                  color: "var(--muted)",
                  lineHeight: 1.5,
                }}
              >
                {t("sidebar.tagsEmptyHint")}
              </div>
            )}
          </>
        )}
        {allTags.map((tag) => (
          // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
          <div
            key={tag.id}
            className={`sb-item ${
              isActive({ kind: "tag", value: tag.id }) ? "active" : ""
            } ${tagDragId === tag.id ? "dragging" : ""} ${
              tagOverId === tag.id ? "drop-above" : ""
            }`}
            role="button"
            tabIndex={0}
            aria-current={isActive({ kind: "tag", value: tag.id }) || undefined}
            draggable
            onDragStart={() => setTagDragId(tag.id)}
            onDragEnd={() => {
              setTagDragId(null);
              setTagOverId(null);
            }}
            onDragOver={(e) => {
              if (tagDragId != null && tagDragId !== tag.id) {
                e.preventDefault();
                setTagOverId(tag.id);
              }
            }}
            onDrop={() => dropTag(tag.id)}
            onClick={() => select({ kind: "tag", value: tag.id }, tag.name)}
            onKeyDown={onActivate(() =>
              select({ kind: "tag", value: tag.id }, tag.name),
            )}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, kind: "tag", tag });
            }}
          >
            <span className="sb-ico">
              <span
                className="tag-dot"
                style={{ background: tagColor(tag.color) }}
              />
            </span>
            <span className="sb-label">{tag.name}</span>
            {showCounts && tag.articleCount > 0 && (
              <span className="sb-count">{tag.articleCount}</span>
            )}
          </div>
        ))}

        <div style={{ height: 30 }} />
      </div>

      <div className="sb-ai-bar">
        <button
          type="button"
          className={`sb-ai-toggle ${aiChatOpen ? "active" : ""}`}
          aria-pressed={aiChatOpen}
          onClick={() => setAiChatOpen(!aiChatOpen)}
          title={`${t("ai.title")} (${modCombo("J")})`}
        >
          <span className="sb-ai-icon">
            <Icon name="chat" size={14} />
          </span>
          <span className="sb-ai-label">{t("ai.title")}</span>
          <kbd className="sb-ai-kbd">{modCombo("J")}</kbd>
        </button>
      </div>

      <div className="sb-footer">
        <button
          type="button"
          title={t("sidebar.refreshAll")}
          aria-label={t("sidebar.refreshAll")}
          onClick={() => onRefresh()}
          disabled={refreshing}
          className={refreshing ? "spinning" : ""}
        >
          <Icon name="refresh" size={14} />
        </button>
        <div className="spacer" />
        <button
          type="button"
          title={t("sidebar.settings")}
          aria-label={t("sidebar.settings")}
          onClick={() => onOpenSettings()}
        >
          <Icon name="settings" size={14} />
        </button>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === "feed"
              ? feedMenu(menu.feed)
              : menu.kind === "folder"
                ? folderMenu(menu.folder)
                : menu.kind === "topic"
                  ? topicMenu(menu.topic)
                  : menu.kind === "savedView"
                    ? savedViewMenu(menu.view)
                    : tagMenu(menu.tag)
          }
          onClose={() => setMenu(null)}
        />
      )}
      <Suspense fallback={null}>
        {savedViewEditor && (
          <SavedViewDialog
            view={savedViewEditor.view ?? null}
            initialQuery={savedViewEditor.initialQuery}
            onSaved={(saved) => {
              refreshSavedViews();
              select({ kind: "savedView", value: saved.id }, saved.name);
              onToast(t("savedViews.savedToast", { name: saved.name }));
            }}
            onClose={() => setSavedViewEditor(null)}
          />
        )}
        {topicEditor && (
          <TopicEditorDialog
            topic={topicEditor.topic ?? null}
            initialSeedTag={topicEditor.seedTag}
            onSaved={() => refreshTopics()}
            onClose={() => setTopicEditor(null)}
          />
        )}
        {topicHealth && (
          <TopicHealthDialog
            topicId={topicHealth.id}
            topicName={topicHealth.name}
            onClose={() => setTopicHealth(null)}
          />
        )}
        {prompt && (
          <PromptDialog
            title={prompt.title}
            initialValue={prompt.initial}
            placeholder={prompt.placeholder}
            onSubmit={prompt.onSubmit}
            onClose={() => setPrompt(null)}
          />
        )}
      </Suspense>
    </nav>
  );
}

export default memo(Sidebar);
