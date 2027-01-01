export type RssFeedActivityTier =
  "active" | "steady" | "quiet" | "stale" | "unknown";

export interface RssFeedPreviewItem {
  title: string;
  url: string | null;
  summary: string | null;
  publishedAt: string | null;
}

export interface RssFeedActivitySummary {
  latestPublishedAt: string | null;
  postsLast30Days: number;
  estimatedWeeklyFrequency: number | null;
  activityTier: RssFeedActivityTier;
}

export interface RssFeedPreviewResponse {
  feedUrl: string;
  siteUrl: string | null;
  title: string;
  description: string | null;
  faviconUrl: string | null;
  totalItems: number;
  items: RssFeedPreviewItem[];
  activity: RssFeedActivitySummary;
}
