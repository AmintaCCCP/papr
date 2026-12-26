import type { ViewMode } from "../store";
import type { ArticleQuery, Feed, SourceType } from "../types";

/** Visual-first source types that default to `"gallery"` when no explicit
 *  per-feed `viewMode` override is set. */
export const VISUAL_SOURCE_TYPES: ReadonlySet<SourceType> = new Set<SourceType>(
  ["xiaohongshu", "kuaishou", "x"],
);

/**
 * Resolve the effective article-list layout mode for the current query:
 * 1. Single-feed query with an explicit `feed.viewMode` override -> use it.
 * 2. Single-feed query with `feed.viewMode == null` and a visual `sourceType`
 *    (`xiaohongshu`, `kuaishou`, `x`) -> default to `"gallery"`.
 * 3. Everything else (other feeds, folders, tags, smart views) -> global `viewMode`.
 */
export function resolveEffectiveViewMode(
  query: ArticleQuery,
  activeFeed: Feed | null | undefined,
  globalViewMode: ViewMode,
): ViewMode {
  if (query.kind === "feed" && activeFeed && activeFeed.id === query.value) {
    if (
      activeFeed.viewMode === "list" ||
      activeFeed.viewMode === "card" ||
      activeFeed.viewMode === "gallery"
    ) {
      return activeFeed.viewMode;
    }
    if (VISUAL_SOURCE_TYPES.has(activeFeed.sourceType)) {
      return "gallery";
    }
  }
  return globalViewMode;
}

/**
 * Compute responsive column count for the virtualized gallery grid:
 * - `< 340px`: 1 column
 * - `340px..560px`: 2 columns (matches `PANEL_BOUNDS.list`)
 * - `> 560px`: 3+ columns scaling with pane width
 */
export function computeGalleryColumns(containerWidthPx: number): number {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx < 340) {
    return 1;
  }
  if (containerWidthPx <= 560) {
    return 2;
  }
  return Math.max(3, Math.floor((containerWidthPx + 12) / 200));
}
