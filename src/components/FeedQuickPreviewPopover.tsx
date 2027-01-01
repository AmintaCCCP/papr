import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import type {
  RssFeedActivitySummary,
  RssFeedActivityTier,
  RssFeedPreviewItem,
} from "../lib/feedPreviewTypes";
import { registerOverlayEscape } from "../lib/overlay";
import FeedAvatar from "./FeedAvatar";
import FeedPreviewList, { type FeedPreviewItem } from "./FeedPreviewList";
import Icon from "./Icon";
import { ListSkeleton, StateView } from "./StateView";
import "./FeedQuickPreviewPopover.css";

const PREVIEW_STALE_TIME_MS = 5 * 60 * 1000;

export interface FeedQuickPreviewPopoverProps {
  /** Feed URL or website URL to preview (read-only). */
  url: string;
  /** Optional initial title shown before the preview response arrives. */
  initialTitle?: string | null;
  /** Optional initial site URL used for domain/favicon fallback while loading. */
  initialSiteUrl?: string | null;
  /** Optional initial favicon URL used while loading. */
  initialFaviconUrl?: string | null;
  /** Maximum number of sample articles to fetch and display (defaults to 5). */
  maxItems?: number;
  /** Whether the user is already subscribed to this feed. */
  isSubscribed: boolean;
  /** Current subscribed feed URLs, checked against the resolved feed URL. */
  subscribedUrls?: ReadonlySet<string>;
  /** Whether a subscribe mutation is currently running for this feed. */
  isSubscribing?: boolean;
  /** Whether another subscribe mutation is already running. */
  subscribeDisabled?: boolean;
  /** Called when the user clicks "Subscribe" in the footer. */
  onSubscribe: (feedUrl: string) => void;
  /** Called when the popover is dismissed via close button, backdrop, or Escape. */
  onClose: () => void;
}

function extractDomain(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    const normalized = rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`;
    return new URL(normalized).hostname.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

function formatCompactDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  const now = new Date();
  const month = String(dt.getMonth() + 1).padStart(2, "0");
  const day = String(dt.getDate()).padStart(2, "0");
  if (dt.getFullYear() === now.getFullYear()) {
    return `${month}-${day}`;
  }
  return `${dt.getFullYear()}-${month}-${day}`;
}

function formatRelativeDays(
  latestIso: string | null | undefined,
  isZh: boolean,
): string | null {
  if (!latestIso) return null;
  const dt = new Date(latestIso);
  if (Number.isNaN(dt.getTime())) return null;
  const diffMs = Date.now() - dt.getTime();
  const diffDays = Math.max(0, Math.floor(diffMs / 86_400_000));
  if (diffDays === 0) return isZh ? "今天更新" : "Updated today";
  if (diffDays === 1) return isZh ? "昨天更新" : "Updated yesterday";
  return isZh ? `${diffDays} 天前更新` : `Updated ${diffDays}d ago`;
}

function tierLabel(tier: RssFeedActivityTier, isZh: boolean): string {
  switch (tier) {
    case "active":
      return isZh ? "近期活跃" : "Active";
    case "steady":
      return isZh ? "定期更新" : "Steady";
    case "quiet":
      return isZh ? "较少更新" : "Quiet";
    case "stale":
      return isZh ? "长期未更" : "Stale";
    case "unknown":
      return isZh ? "暂无时间" : "Unknown";
  }
}

function formatWeeklyFreq(freq: number): string {
  return Number.isInteger(freq) ? String(freq) : freq.toFixed(1);
}

function formatActivityMetrics(
  activity: RssFeedActivitySummary,
  isZh: boolean,
): string {
  const parts: string[] = [];
  const relative = formatRelativeDays(activity.latestPublishedAt, isZh);
  if (relative) parts.push(relative);

  if (activity.activityTier !== "unknown") {
    parts.push(
      isZh
        ? `近 30 天 ${activity.postsLast30Days} 篇`
        : `${activity.postsLast30Days} posts / 30d`,
    );
    if (
      activity.estimatedWeeklyFrequency !== null &&
      activity.estimatedWeeklyFrequency > 0
    ) {
      const freqStr = formatWeeklyFreq(activity.estimatedWeeklyFrequency);
      parts.push(isZh ? `约 ${freqStr} 篇/周` : `~${freqStr}/wk`);
    }
  }

  if (parts.length === 0) {
    return isZh ? "暂无发布时间信息" : "No publish timestamps available";
  }
  return parts.join(" · ");
}

function toPreviewListItems(items: RssFeedPreviewItem[]): FeedPreviewItem[] {
  return items.map((item) => ({
    title: item.title,
    url: item.url,
    summary: item.summary,
    publishedAt: formatCompactDate(item.publishedAt),
  }));
}

export default function FeedQuickPreviewPopover({
  url,
  initialTitle,
  initialSiteUrl,
  initialFaviconUrl,
  maxItems = 5,
  isSubscribed,
  subscribedUrls,
  isSubscribing = false,
  subscribeDisabled = false,
  onSubscribe,
  onClose,
}: FeedQuickPreviewPopoverProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const popoverRef = useRef<HTMLDivElement>(null);
  useFocusTrap(popoverRef);
  const backdropProps = useBackdropClose(onClose);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Register on the LIFO overlay Escape stack so pressing Escape closes ONLY
  // this preview popover and never tears down the outer AddFeedDialog.
  useEffect(() => registerOverlayEscape(() => onCloseRef.current()), []);

  const previewQuery = useQuery({
    queryKey: ["rss-feed-preview", url, maxItems],
    queryFn: () => api.previewRssFeed(url, maxItems),
    staleTime: PREVIEW_STALE_TIME_MS,
    retry: false,
  });

  const data = previewQuery.data;
  const resolvedFeedUrl = data?.feedUrl || url;
  const displayTitle =
    data?.title || initialTitle || extractDomain(resolvedFeedUrl) || url;
  const displayDomain = extractDomain(
    data?.siteUrl || data?.feedUrl || initialSiteUrl || url,
  );
  const displayFavicon = data?.faviconUrl ?? initialFaviconUrl ?? null;

  const previewItems = useMemo(
    () => (data ? toPreviewListItems(data.items) : []),
    [data],
  );

  const effectiveSubscribed =
    isSubscribed || (subscribedUrls?.has(resolvedFeedUrl) ?? false);

  const subscribeLabel = effectiveSubscribed
    ? t("explore.subscribed")
    : isSubscribing
      ? t("explore.adding")
      : isZh
        ? "直接订阅"
        : "Subscribe";

  const closeAriaLabel = isZh ? "关闭预览" : "Close preview";

  return (
    <div
      className="modal-backdrop feed-quick-preview-backdrop"
      data-papr-overlay="popover"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: inner dialog stops propagation to backdrop */}
      <div
        ref={popoverRef}
        className="feed-quick-preview-popover"
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="feed-quick-preview-header">
          <div className="feed-quick-preview-identity">
            <FeedAvatar
              title={displayTitle}
              faviconUrl={displayFavicon}
              seed={resolvedFeedUrl}
              className="feed-quick-preview-avatar"
            />
            <div className="feed-quick-preview-heading">
              <h3 className="feed-quick-preview-title">{displayTitle}</h3>
              {displayDomain && (
                <span className="feed-quick-preview-domain">
                  {displayDomain}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="explore-close feed-quick-preview-close"
            onClick={onClose}
            aria-label={closeAriaLabel}
          >
            <Icon name="x" size={15} />
          </button>
        </div>

        {data && (
          <div className="feed-quick-preview-activity">
            <span
              className={`feed-quick-preview-tier feed-quick-preview-tier--${data.activity.activityTier}`}
            >
              {tierLabel(data.activity.activityTier, isZh)}
            </span>
            <span className="feed-quick-preview-metrics">
              {formatActivityMetrics(data.activity, isZh)}
            </span>
          </div>
        )}

        <div className="feed-quick-preview-body">
          {previewQuery.isLoading && (
            <ListSkeleton
              rows={5}
              variant="compact"
              className="feed-quick-preview-state"
              ariaLabel={isZh ? "正在加载订阅源预览" : "Loading feed preview"}
            />
          )}

          {previewQuery.isError && (
            <StateView
              variant="error"
              compact
              className="feed-quick-preview-state"
              title={isZh ? "无法预览此订阅源" : "Unable to preview this feed"}
              description={errorText(previewQuery.error)}
              action={{
                label: t("common.retry"),
                icon: "refresh",
                onClick: () => void previewQuery.refetch(),
                disabled: previewQuery.isFetching,
              }}
            />
          )}

          {previewQuery.isSuccess && data && data.items.length === 0 && (
            <StateView
              variant="empty"
              compact
              icon="rss"
              className="feed-quick-preview-state"
              title={
                isZh
                  ? "该订阅源暂无可展示的文章"
                  : "No recent articles found in this feed"
              }
              description={
                isZh
                  ? "订阅源可正常解析，但当前列表为空。"
                  : "The feed parsed successfully, but it currently has no entries."
              }
            />
          )}

          {previewQuery.isSuccess && data && data.items.length > 0 && (
            <>
              <div className="feed-quick-preview-section-label">
                {isZh ? "最近文章样本" : "Recent articles"}
              </div>
              <FeedPreviewList items={previewItems} maxItems={maxItems} />
            </>
          )}
        </div>

        <div className="feed-quick-preview-footer">
          <button type="button" className="s-btn" onClick={onClose}>
            {t("common.close")}
          </button>
          <button
            type="button"
            className={`s-btn${effectiveSubscribed ? "" : " primary"}`}
            disabled={effectiveSubscribed || isSubscribing || subscribeDisabled}
            onClick={() => {
              if (!effectiveSubscribed) onSubscribe(resolvedFeedUrl);
            }}
          >
            <Icon name={effectiveSubscribed ? "check" : "plus"} size={12} />
            {subscribeLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
