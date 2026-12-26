// Shared article mutations. Both the reading pane and keyboard shortcuts go
// through this so optimistic cache patching stays consistent everywhere.

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import * as api from "../api";
import { errorText } from "../lib/errors";
import type {
  ArticleDetail,
  ArticleSummary,
  Feed,
  Folder,
  SmartCounts,
} from "../types";

type Patch = Partial<
  Pick<ArticleSummary, "isRead" | "isStarred" | "readLater">
>;

type CachedArticleState = Pick<
  ArticleSummary,
  "feedId" | "isRead" | "isStarred" | "readLater"
>;

/** Trailing idle delay (ms) before reconciling topic / fallback folder caches
 *  after a burst of read mutations. Matches `scheduleRefresh` in `App.tsx`. */
export const TOPIC_RECONCILE_DELAY_MS = 500;

interface TrailingInvalidator {
  timer: ReturnType<typeof setTimeout> | null;
  includeTopics: boolean;
  includeFolders: boolean;
}

const trailingInvalidators = new WeakMap<QueryClient, TrailingInvalidator>();

function getTrailingInvalidator(qc: QueryClient): TrailingInvalidator {
  let entry = trailingInvalidators.get(qc);
  if (!entry) {
    entry = { timer: null, includeTopics: false, includeFolders: false };
    trailingInvalidators.set(qc, entry);
  }
  return entry;
}

function cancelTrailingInvalidation(qc: QueryClient) {
  const entry = trailingInvalidators.get(qc);
  if (!entry) return;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.includeTopics = false;
  entry.includeFolders = false;
}

function scheduleTrailingInvalidation(
  qc: QueryClient,
  opts: { includeTopics?: boolean; includeFolders?: boolean } = {},
) {
  const entry = getTrailingInvalidator(qc);
  if (opts.includeTopics) {
    entry.includeTopics = true;
  }
  if (opts.includeFolders) {
    entry.includeFolders = true;
  }
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    const includeTopics = entry.includeTopics;
    const includeFolders = entry.includeFolders;
    entry.timer = null;
    entry.includeTopics = false;
    entry.includeFolders = false;
    // Pinned saved-view counts can depend on read/starred/read_later flags.
    void qc.invalidateQueries({ queryKey: ["saved-view-counts"] });
    if (includeTopics) {
      // Topic lanes and the 14-day timeline carry read-derived counts; coalesce
      // them to one reconciliation pass after a triage burst settles.
      void qc.invalidateQueries({ queryKey: ["topics"] });
      void qc.invalidateQueries({ queryKey: ["topic-timeline"] });
    }
    if (includeFolders) {
      void qc.invalidateQueries({ queryKey: ["folders"] });
    }
  }, TOPIC_RECONCILE_DELAY_MS);
}

/** Locate an article's current cached flags and feedId across all article caches. */
function findCachedArticle(
  qc: QueryClient,
  id: number,
): CachedArticleState | null {
  const detail = qc.getQueryData<ArticleDetail>(["article", id]);
  if (detail) {
    return {
      feedId: detail.feedId,
      isRead: detail.isRead,
      isStarred: detail.isStarred,
      readLater: detail.readLater,
    };
  }

  for (const [, data] of qc.getQueriesData<{ pages?: ArticleSummary[][] }>({
    queryKey: ["articles"],
  })) {
    if (!data?.pages) continue;
    for (const page of data.pages) {
      const hit = page.find((x) => x.id === id);
      if (hit) {
        return {
          feedId: hit.feedId,
          isRead: hit.isRead,
          isStarred: hit.isStarred,
          readLater: hit.readLater,
        };
      }
    }
  }

  for (const key of [["search"], ["cp-search"]] as const) {
    for (const [, data] of qc.getQueriesData<ArticleSummary[]>({
      queryKey: key,
    })) {
      if (!Array.isArray(data)) continue;
      const hit = data.find((x) => x.id === id);
      if (hit) {
        return {
          feedId: hit.feedId,
          isRead: hit.isRead,
          isStarred: hit.isStarred,
          readLater: hit.readLater,
        };
      }
    }
  }

  for (const [, data] of qc.getQueriesData<{
    pages?: Array<{ items?: Array<{ article?: ArticleSummary }> }>;
  }>({ queryKey: ["topic-articles"] })) {
    if (!data?.pages) continue;
    for (const page of data.pages) {
      for (const row of page.items ?? []) {
        if (row.article?.id === id) {
          return {
            feedId: row.article.feedId,
            isRead: row.article.isRead,
            isStarred: row.article.isStarred,
            readLater: row.article.readLater,
          };
        }
      }
    }
  }

  return null;
}

/** Apply a clamped delta to a single numeric field in `["counts"]`, returning
 *  the actual applied delta (`next - prev`) so rollback can invert it cleanly. */
function applySmartCountDelta(
  qc: QueryClient,
  field: "unread" | "starred" | "readLater",
  delta: number,
): number {
  if (delta === 0) return 0;
  let applied = 0;
  qc.setQueryData<SmartCounts>(["counts"], (old) => {
    if (!old) return old;
    const prev = old[field] ?? 0;
    const next = Math.max(0, prev + delta);
    applied = next - prev;
    if (applied === 0) return old;
    return { ...old, [field]: next };
  });
  return applied;
}

/** Apply a clamped unread delta to a single feed in `["feeds"]`, returning the
 *  actual applied delta (`next - prev`). */
function applyFeedUnreadDelta(
  qc: QueryClient,
  feedId: number,
  delta: number,
): number {
  if (delta === 0) return 0;
  let applied = 0;
  qc.setQueryData<Feed[]>(["feeds"], (old) => {
    if (!Array.isArray(old)) return old;
    let changed = false;
    const nextList = old.map((feed) => {
      if (feed.id !== feedId) return feed;
      const prev = feed.unreadCount ?? 0;
      const next = Math.max(0, prev + delta);
      applied = next - prev;
      if (applied === 0) return feed;
      changed = true;
      return { ...feed, unreadCount: next };
    });
    return changed ? nextList : old;
  });
  return applied;
}

/** Apply a clamped unread delta to a folder and all of its ancestors in
 *  `["folders"]`, returning a map of `folderId -> actualAppliedDelta` so a
 *  failed mutation can revert every affected ancestor accurately. */
function applyFolderUnreadDelta(
  qc: QueryClient,
  folderId: number,
  delta: number,
): Map<number, number> {
  const applied = new Map<number, number>();
  if (delta === 0) return applied;
  qc.setQueryData<Folder[]>(["folders"], (old) => {
    if (!Array.isArray(old)) return old;
    const byId = new Map<number, Folder>();
    for (const f of old) byId.set(f.id, f);
    const targetIds = new Set<number>();
    const visited = new Set<number>();
    let curr: number | null | undefined = folderId;
    while (curr != null && !visited.has(curr)) {
      visited.add(curr);
      targetIds.add(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
    let changed = false;
    const nextList = old.map((folder) => {
      if (!targetIds.has(folder.id) || folder.unreadCount == null)
        return folder;
      const prev = folder.unreadCount;
      const next = Math.max(0, prev + delta);
      const diff = next - prev;
      if (diff === 0) return folder;
      applied.set(folder.id, diff);
      changed = true;
      return { ...folder, unreadCount: next };
    });
    return changed ? nextList : old;
  });
  return applied;
}

/** Revert exact per-folder deltas produced by `applyFolderUnreadDelta`. */
function revertFolderUnreadDeltas(
  qc: QueryClient,
  applied: ReadonlyMap<number, number>,
) {
  if (applied.size === 0) return;
  qc.setQueryData<Folder[]>(["folders"], (old) => {
    if (!Array.isArray(old)) return old;
    let changed = false;
    const nextList = old.map((folder) => {
      const diff = applied.get(folder.id);
      if (diff == null || diff === 0 || folder.unreadCount == null)
        return folder;
      changed = true;
      return { ...folder, unreadCount: Math.max(0, folder.unreadCount - diff) };
    });
    return changed ? nextList : old;
  });
}

/**
 * Shared article mutations. `onError` (when supplied) is called with a
 * localized message if a mutation fails — callers fire these actions without
 * awaiting, so without it a failure would be a silent unhandled rejection.
 */
export function useArticleActions(onError?: (msg: string) => void) {
  const qc = useQueryClient();

  /** Optimistically patch an article across every cache that may hold it. */
  const patch = (id: number, p: Patch) => {
    // Paginated browse lists.
    qc.setQueriesData({ queryKey: ["articles"] }, (old: any) => {
      if (!old?.pages) return old;
      return {
        ...old,
        pages: old.pages.map((page: ArticleSummary[]) =>
          page.map((x) => (x.id === id ? { ...x, ...p } : x)),
        ),
      };
    });
    // Flat result arrays: hybrid search and the command-palette search.
    const patchFlat = (old: any) =>
      Array.isArray(old)
        ? old.map((x: ArticleSummary) => (x.id === id ? { ...x, ...p } : x))
        : old;
    qc.setQueriesData({ queryKey: ["search"] }, patchFlat);
    qc.setQueriesData({ queryKey: ["cp-search"] }, patchFlat);
    // The open article detail.
    qc.setQueryData(["article", id], (old: any) =>
      old ? { ...old, ...p } : old,
    );
    // The topic detail list's own rows (and its whole-topic stats, which only
    // a refetch recounts). Without this an article opened from a lane keeps
    // its unread dot after the reader marks it read.
    qc.setQueriesData({ queryKey: ["topic-articles"] }, (old: any) => {
      if (!old?.pages) return old;
      return {
        ...old,
        pages: old.pages.map((page: any) => ({
          ...page,
          items: page.items.map((row: any) =>
            row.article?.id === id
              ? { ...row, article: { ...row.article, ...p } }
              : row,
          ),
        })),
      };
    });
  };

  /** Mark open article/search/topic lists stale without actively refetching so
   *  rows do not shift out from under the user during triage. */
  const markArticleListsStale = () => {
    void qc.invalidateQueries({ queryKey: ["articles"], refetchType: "none" });
    void qc.invalidateQueries({ queryKey: ["search"], refetchType: "none" });
    void qc.invalidateQueries({ queryKey: ["cp-search"], refetchType: "none" });
    void qc.invalidateQueries({
      queryKey: ["cp-search-dsl"],
      refetchType: "none",
    });
    void qc.invalidateQueries({
      queryKey: ["topic-articles"],
      refetchType: "none",
    });
  };

  // The query keys an article-state change can affect. A bare
  // `invalidateQueries()` would also refetch unrelated caches (AI summaries,
  // settings, FreshRSS status, rules, the feed-discovery search), so callers
  // invalidate only these — plus any `extra` keys.
  const refreshArticleKeys = (extra: string[][] = []) => {
    cancelTrailingInvalidation(qc);
    const keys = [
      ["counts"],
      ["feeds"],
      ["folders"],
      ["tags"],
      ["topics"],
      // The 14-day topic timeline is derived from read state too (a bulk
      // mark-read moves articles between its days), and the backend emits no
      // topic event for plain reads.
      ["topic-timeline"],
      // The lane detail list and its unread counts.
      ["topic-articles"],
      ["saved-view-counts"],
      ["articles"],
      ["article"],
      ["search"],
      ["cp-search"],
      ["cp-search-dsl"],
      ...extra,
    ];
    for (const key of keys) {
      qc.invalidateQueries({ queryKey: key });
    }
  };

  // After a bulk operation (mark-all-read) potentially every article's state
  // changed, so optimistic patching can't cover it.
  const refreshAfterBulk = () => refreshArticleKeys();

  // After a manual feed refresh new articles may have arrived; `storage-stats`
  // is added because the new articles grow the database.
  const refreshAfterFetch = () => refreshArticleKeys([["storage-stats"]]);

  return {
    patch,
    refreshAfterBulk,
    refreshAfterFetch,
    async setRead(id: number, read: boolean) {
      const prev = findCachedArticle(qc, id);
      const changed = prev != null && prev.isRead !== read;
      const delta = changed ? (read ? -1 : 1) : 0;

      // Resolve the article's feed before patching so we know whether we can
      // apply a targeted folder delta or need a debounced folder fallback
      // (e.g. hidden `ai_dedup` virtual feeds absent from `["feeds"]`).
      const cachedFeeds = qc.getQueryData<Feed[]>(["feeds"]);
      const feed =
        prev != null ? cachedFeeds?.find((f) => f.id === prev.feedId) : null;
      const folderId = feed?.folderId ?? null;
      const missingFeedInCache = prev != null && feed == null;

      patch(id, { isRead: read });
      const appliedCountsDelta = applySmartCountDelta(qc, "unread", delta);
      const appliedFeedDelta =
        changed && prev != null && feed != null
          ? applyFeedUnreadDelta(qc, prev.feedId, delta)
          : 0;
      const appliedFolderDeltas =
        changed && folderId != null
          ? applyFolderUnreadDelta(qc, folderId, delta)
          : new Map<number, number>();

      try {
        await api.markRead(id, read);
        markArticleListsStale();
        if (prev == null) {
          void qc.invalidateQueries({ queryKey: ["counts"] });
          void qc.invalidateQueries({ queryKey: ["feeds"] });
          scheduleTrailingInvalidation(qc, {
            includeTopics: true,
            includeFolders: true,
          });
        } else {
          scheduleTrailingInvalidation(qc, {
            includeTopics: true,
            includeFolders: missingFeedInCache && changed,
          });
        }
      } catch (e) {
        if (prev != null) {
          patch(id, { isRead: prev.isRead });
        }
        applySmartCountDelta(qc, "unread", -appliedCountsDelta);
        if (prev != null && appliedFeedDelta !== 0) {
          applyFeedUnreadDelta(qc, prev.feedId, -appliedFeedDelta);
        }
        revertFolderUnreadDeltas(qc, appliedFolderDeltas);
        onError?.(errorText(e));
      }
    },
    async setManyRead(ids: number[], read: boolean) {
      const uniqueIds = Array.from(new Set(ids));
      if (uniqueIds.length === 0) return;

      const cachedFeeds = qc.getQueryData<Feed[]>(["feeds"]);
      const targets: Array<{
        id: number;
        prev: CachedArticleState | null;
        changed: boolean;
        folderId: number | null;
      }> = [];
      let totalDelta = 0;
      const feedDeltas = new Map<number, number>();
      const folderDeltas = new Map<number, number>();
      let hasMissingCachedArticle = false;
      let hasMissingFeedInCache = false;

      for (const id of uniqueIds) {
        const prev = findCachedArticle(qc, id);
        if (prev != null && prev.isRead === read) continue;
        const changed = prev != null && prev.isRead !== read;
        const delta = changed ? (read ? -1 : 1) : 0;
        if (prev == null) {
          hasMissingCachedArticle = true;
        }
        const feed =
          prev != null ? cachedFeeds?.find((f) => f.id === prev.feedId) : null;
        const folderId = feed?.folderId ?? null;
        if (prev != null && feed == null && changed) {
          hasMissingFeedInCache = true;
        }
        targets.push({ id, prev, changed, folderId });
        totalDelta += delta;
        if (changed && prev != null && feed != null) {
          feedDeltas.set(
            prev.feedId,
            (feedDeltas.get(prev.feedId) ?? 0) + delta,
          );
        }
        if (changed && folderId != null) {
          folderDeltas.set(folderId, (folderDeltas.get(folderId) ?? 0) + delta);
        }
      }

      if (targets.length === 0) return;
      const targetIds = targets.map((t) => t.id);

      for (const t of targets) {
        patch(t.id, { isRead: read });
      }
      const appliedCountsDelta = applySmartCountDelta(qc, "unread", totalDelta);
      const appliedFeedDeltas = new Map<number, number>();
      for (const [feedId, delta] of feedDeltas) {
        const applied = applyFeedUnreadDelta(qc, feedId, delta);
        if (applied !== 0) appliedFeedDeltas.set(feedId, applied);
      }
      const appliedFolderDeltas = new Map<number, number>();
      for (const [folderId, delta] of folderDeltas) {
        const applied = applyFolderUnreadDelta(qc, folderId, delta);
        for (const [fid, diff] of applied) {
          appliedFolderDeltas.set(
            fid,
            (appliedFolderDeltas.get(fid) ?? 0) + diff,
          );
        }
      }

      try {
        await api.markArticlesReadIds(targetIds, read);
        markArticleListsStale();
        if (hasMissingCachedArticle) {
          void qc.invalidateQueries({ queryKey: ["counts"] });
          void qc.invalidateQueries({ queryKey: ["feeds"] });
          scheduleTrailingInvalidation(qc, {
            includeTopics: true,
            includeFolders: true,
          });
        } else {
          scheduleTrailingInvalidation(qc, {
            includeTopics: true,
            includeFolders: hasMissingFeedInCache,
          });
        }
      } catch (e) {
        for (const t of targets) {
          if (t.prev != null) {
            patch(t.id, { isRead: t.prev.isRead });
          }
        }
        applySmartCountDelta(qc, "unread", -appliedCountsDelta);
        for (const [feedId, applied] of appliedFeedDeltas) {
          applyFeedUnreadDelta(qc, feedId, -applied);
        }
        revertFolderUnreadDeltas(qc, appliedFolderDeltas);
        onError?.(errorText(e));
      }
    },
    async setStarred(id: number, starred: boolean) {
      const prev = findCachedArticle(qc, id);
      const changed = prev != null && prev.isStarred !== starred;
      const delta = changed ? (starred ? 1 : -1) : 0;

      patch(id, { isStarred: starred });
      const appliedCountsDelta = applySmartCountDelta(qc, "starred", delta);

      try {
        await api.markStarred(id, starred);
        markArticleListsStale();
        scheduleTrailingInvalidation(qc);
        if (prev == null) {
          void qc.invalidateQueries({ queryKey: ["counts"] });
        }
      } catch (e) {
        if (prev != null) {
          patch(id, { isStarred: prev.isStarred });
        }
        applySmartCountDelta(qc, "starred", -appliedCountsDelta);
        onError?.(errorText(e));
      }
    },
    async setReadLater(id: number, value: boolean) {
      const prev = findCachedArticle(qc, id);
      const changed = prev != null && prev.readLater !== value;
      const delta = changed ? (value ? 1 : -1) : 0;

      patch(id, { readLater: value });
      const appliedCountsDelta = applySmartCountDelta(qc, "readLater", delta);

      try {
        await api.markReadLater(id, value);
        markArticleListsStale();
        scheduleTrailingInvalidation(qc);
        if (prev == null) {
          void qc.invalidateQueries({ queryKey: ["counts"] });
        }
      } catch (e) {
        if (prev != null) {
          patch(id, { readLater: prev.readLater });
        }
        applySmartCountDelta(qc, "readLater", -appliedCountsDelta);
        onError?.(errorText(e));
      }
    },
  };
}
