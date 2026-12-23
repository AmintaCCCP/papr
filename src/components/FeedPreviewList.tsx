export interface FeedPreviewItem {
  title: string;
  url: string | null;
  summary?: string | null;
  publishedAt?: string | null;
}

export interface FeedPreviewListProps {
  items: readonly FeedPreviewItem[];
  /** Maximum number of sample items to display (defaults to 5). */
  maxItems?: number;
  /** Compact mode renders only title and URL (omitting date and summary). */
  compact?: boolean;
}

export default function FeedPreviewList({
  items,
  maxItems = 5,
  compact = false,
}: FeedPreviewListProps) {
  return (
    <div className="html-preview-list">
      {items.slice(0, maxItems).map((item, idx) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: preview items may share URLs or lack unique IDs
          key={`${idx}-${item.url ?? item.title}`}
          className="html-preview-item"
        >
          <div className="html-preview-title">{item.title}</div>
          {compact ? (
            item.url && (
              <div className="html-preview-meta">
                <span className="html-preview-url">{item.url}</span>
              </div>
            )
          ) : (
            <>
              {(item.publishedAt || item.url) && (
                <div className="html-preview-meta">
                  {item.publishedAt && (
                    <span className="html-preview-date">
                      {item.publishedAt}
                    </span>
                  )}
                  {item.url && (
                    <span className="html-preview-url">{item.url}</span>
                  )}
                </div>
              )}
              {item.summary && (
                <p className="html-preview-summary">{item.summary}</p>
              )}
            </>
          )}
        </div>
      ))}
    </div>
  );
}
