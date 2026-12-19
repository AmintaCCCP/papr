import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import Icon, { type IconName } from "./Icon";

export interface StateViewAction {
  label: string;
  onClick: () => void;
  icon?: IconName;
  disabled?: boolean;
  primary?: boolean;
}

export interface StateViewProps {
  variant?: "empty" | "error";
  compact?: boolean;
  framed?: boolean;
  icon?: IconName;
  title: string;
  titleAs?: "h1" | "h2" | "h3" | "div";
  description?: string;
  action?: StateViewAction;
  secondaryAction?: StateViewAction;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

/**
 * Shared empty and error state primitive styled in Papr's Editorial Quiet
 * language: warm paper surfaces, restrained hairlines, Newsreader headings on
 * full/framed surfaces, and a single terracotta primary action when needed.
 */
export function StateView({
  variant = "empty",
  compact = false,
  framed = false,
  icon,
  title,
  titleAs,
  description,
  action,
  secondaryAction,
  children,
  className,
  style,
}: StateViewProps) {
  const resolvedIcon: IconName =
    icon ?? (variant === "error" ? "alert" : "list");
  const iconSize = compact ? 20 : 26;
  const classes = [
    "state-view",
    variant === "error" ? "state-view--error" : "state-view--empty",
    compact ? "state-view--compact" : "",
    framed ? "state-view--framed" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const TitleTag = titleAs ?? (compact ? "div" : "h3");

  return (
    <div
      className={classes}
      role={variant === "error" ? "alert" : undefined}
      style={style}
    >
      <div className="state-view-icon">
        <Icon name={resolvedIcon} size={iconSize} />
      </div>
      <TitleTag className="state-view-title">{title}</TitleTag>
      {description && <p className="state-view-desc">{description}</p>}
      {(action || secondaryAction) && (
        <div className="state-view-actions">
          {action && (
            <button
              type="button"
              className={
                action.primary
                  ? "s-btn primary"
                  : compact
                    ? "empty-retry"
                    : "s-btn"
              }
              onClick={action.onClick}
              disabled={action.disabled}
            >
              {action.icon && <Icon name={action.icon} size={13} />}
              {action.label}
            </button>
          )}
          {secondaryAction && (
            <button
              type="button"
              className="state-view-secondary"
              onClick={secondaryAction.onClick}
              disabled={secondaryAction.disabled}
            >
              {secondaryAction.icon && (
                <Icon name={secondaryAction.icon} size={13} />
              )}
              {secondaryAction.label}
            </button>
          )}
        </div>
      )}
      {children}
    </div>
  );
}

export interface ListSkeletonProps {
  rows?: number;
  variant?: "list" | "compact" | "article";
  ariaLabel?: string;
  className?: string;
}

/**
 * Warm paper skeleton placeholders for loading lists, side rails, and reading
 * panes. Reuses the subtle `.sk-line` shimmer without loud spinners.
 */
export function ListSkeleton({
  rows = 6,
  variant = "list",
  ariaLabel,
  className,
}: ListSkeletonProps) {
  const { t } = useTranslation();
  const label = ariaLabel ?? t("common.loading");

  if (variant === "article") {
    return (
      <div
        className={`sk-article${className ? ` ${className}` : ""}`}
        role="status"
        aria-busy="true"
        aria-label={label}
      >
        <div className="sk-line sk-article-title" />
        <div className="sk-line sk-article-meta" />
        <div className="sk-article-body">
          <div className="sk-line" style={{ width: "96%" }} />
          <div className="sk-line" style={{ width: "90%" }} />
          <div className="sk-line" style={{ width: "78%" }} />
          <div className="sk-line" style={{ width: "94%", marginTop: 18 }} />
          <div className="sk-line" style={{ width: "86%" }} />
          <div className="sk-line" style={{ width: "62%" }} />
        </div>
      </div>
    );
  }

  return (
    <div
      className={className}
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      {Array.from({ length: rows }).map((_, i) =>
        variant === "compact" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder skeleton rows
          <div className="sk-compact" key={i}>
            <div
              className="sk-line"
              style={{ width: i % 2 === 0 ? "78%" : "64%", height: 11 }}
            />
            <div
              className="sk-line"
              style={{ width: "44%", height: 8, marginBottom: 0 }}
            />
          </div>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder skeleton rows
          <div className="sk-art" key={i}>
            <div className="sk-line" style={{ width: "40%" }} />
            <div className="sk-line" style={{ width: "92%", height: 12 }} />
            <div
              className="sk-line"
              style={{ width: "70%", marginBottom: 0 }}
            />
          </div>
        ),
      )}
    </div>
  );
}

export interface PaginationFooterProps {
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  onRetry: () => void;
  loadingLabel?: string;
  errorLabel?: string;
  retryLabel?: string;
}

/**
 * Bottom pagination status bar rendered outside virtualized list containers so
 * row measurements remain stable.
 */
export function PaginationFooter({
  isFetchingNextPage,
  isFetchNextPageError,
  onRetry,
  loadingLabel,
  errorLabel,
  retryLabel,
}: PaginationFooterProps) {
  const { t } = useTranslation();

  if (isFetchingNextPage) {
    return (
      <div
        className="pagination-footer pagination-footer-loading"
        role="status"
      >
        <span className="pagination-footer-dots" aria-hidden="true">
          <span className="ai-dot" />
          <span className="ai-dot" />
          <span className="ai-dot" />
        </span>
        <span>{loadingLabel ?? t("common.loadingMore")}</span>
      </div>
    );
  }

  if (isFetchNextPageError) {
    return (
      <div className="pagination-footer pagination-footer-error" role="alert">
        <span className="pagination-footer-msg">
          {errorLabel ?? t("common.loadMoreError")}
        </span>
        <button type="button" className="empty-retry" onClick={onRetry}>
          <Icon name="refresh" size={12} />
          {retryLabel ?? t("common.retry")}
        </button>
      </div>
    );
  }

  return null;
}
