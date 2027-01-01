//! Read-only RSS/Atom feed preview command.
//!
//! Fetches a candidate feed (or discovers one from an HTML page's
//! `<link rel="alternate">`) using the shared `AppState` HTTP client and
//! `papr_core::ingestion::{fetch, parse}`, then computes an in-memory activity
//! summary and returns up to `max_items` sample entries without touching
//! SQLite or triggering any background ingestion.

use crate::error::{AppError, AppResult};
use crate::ingestion::{fetch, parse};
use crate::state::AppState;
use chrono::{DateTime, Duration, Utc};
use serde::Serialize;
use tauri::State;
use url::Url;

const DEFAULT_PREVIEW_ITEMS: usize = 5;
const MAX_PREVIEW_ITEMS: usize = 10;
const MAX_SUMMARY_CHARS: usize = 180;

/// One sample article returned by [`preview_rss_feed`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssFeedPreviewItem {
    pub title: String,
    pub url: Option<String>,
    pub summary: Option<String>,
    pub published_at: Option<String>,
}

/// Coarse publishing-cadence classification derived from sample timestamps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RssFeedActivityTier {
    Active,
    Steady,
    Quiet,
    Stale,
    Unknown,
}

/// In-memory publishing activity summary computed from parsed feed entries.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssFeedActivitySummary {
    pub latest_published_at: Option<String>,
    pub posts_last_30_days: usize,
    pub estimated_weekly_frequency: Option<f64>,
    pub activity_tier: RssFeedActivityTier,
}

/// Read-only preview payload for an RSS/Atom/JSON feed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssFeedPreviewResponse {
    pub feed_url: String,
    pub site_url: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub favicon_url: Option<String>,
    pub total_items: usize,
    pub items: Vec<RssFeedPreviewItem>,
    pub activity: RssFeedActivitySummary,
}

/// Normalize a user-supplied URL for previewing without imposing any host,
/// private-IP, or LAN restrictions.
pub fn normalize_preview_url(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::code("htmlInvalidUrl"));
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if let Some(colon) = trimmed.split('/').next().unwrap_or(trimmed).find(':') {
        let host = &trimmed[..colon];
        let after = &trimmed[colon + 1..];
        let port = after.split('/').next().unwrap_or(after);
        let is_host_port =
            !host.contains(':') && !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
        if is_host_port {
            format!("https://{trimmed}")
        } else {
            // Explicit non-http scheme such as `mailto:` or `file:` — let the
            // URL parser reject it below instead of turning it into a host.
            trimmed.to_string()
        }
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&candidate).map_err(|_| AppError::code("htmlInvalidUrl"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        _ => Err(AppError::code("htmlInvalidUrl")),
    }
}

fn parse_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .or_else(|_| DateTime::parse_from_rfc2822(trimmed))
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn round_one_decimal(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Compute a feed's publishing activity summary strictly in memory from its
/// entries' `published_at` strings relative to `now`.
pub fn compute_activity_summary(
    published_dates: &[Option<&str>],
    now: DateTime<Utc>,
) -> RssFeedActivitySummary {
    let mut timestamps: Vec<DateTime<Utc>> = published_dates
        .iter()
        .filter_map(|raw| raw.and_then(parse_timestamp))
        .collect();

    if timestamps.is_empty() {
        return RssFeedActivitySummary {
            latest_published_at: None,
            posts_last_30_days: 0,
            estimated_weekly_frequency: None,
            activity_tier: RssFeedActivityTier::Unknown,
        };
    }

    timestamps.sort_unstable_by(|a, b| b.cmp(a));
    let latest = timestamps[0];
    let oldest = *timestamps.last().expect("timestamps is non-empty");

    let window_start = now - Duration::days(30);
    let posts_last_30_days = timestamps.iter().filter(|ts| **ts >= window_start).count();

    let span_secs = (latest - oldest).num_seconds();
    let raw_weekly = if timestamps.len() >= 2 && span_secs >= 7 * 86_400 {
        let span_weeks = span_secs as f64 / (7.0 * 86_400.0);
        timestamps.len() as f64 / span_weeks
    } else {
        posts_last_30_days as f64 / (30.0 / 7.0)
    };
    let freq = round_one_decimal(raw_weekly);
    let estimated_weekly_frequency = Some(freq);

    let days_since_latest = (now - latest).num_days().max(0);
    let activity_tier = if days_since_latest > 90 {
        RssFeedActivityTier::Stale
    } else if days_since_latest <= 14 && (posts_last_30_days >= 4 || freq >= 1.0) {
        RssFeedActivityTier::Active
    } else if days_since_latest <= 45 && (posts_last_30_days >= 1 || freq >= 0.2) {
        RssFeedActivityTier::Steady
    } else {
        RssFeedActivityTier::Quiet
    };

    RssFeedActivitySummary {
        latest_published_at: Some(latest.to_rfc3339()),
        posts_last_30_days,
        estimated_weekly_frequency,
        activity_tier,
    }
}

fn compact_summary(summary: Option<&str>, body_text: &str) -> Option<String> {
    let source = summary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let body = body_text.trim();
            (!body.is_empty()).then_some(body)
        })?;

    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }

    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(MAX_SUMMARY_CHARS).collect();
    if chars.next().is_some() {
        Some(format!("{}…", truncated.trim_end()))
    } else {
        Some(truncated)
    }
}

fn resolve_favicon_url(
    parsed_icon: Option<&str>,
    site_url: Option<&str>,
    feed_url: &str,
) -> Option<String> {
    let base = site_url.or(Some(feed_url)).and_then(|s| Url::parse(s).ok());
    if let Some(icon) = parsed_icon.map(str::trim).filter(|s| !s.is_empty()) {
        let resolved = match Url::parse(icon) {
            Ok(u) => Some(u),
            Err(_) => base.as_ref().and_then(|b| b.join(icon).ok()),
        };
        if let Some(u) = resolved.filter(|u| matches!(u.scheme(), "http" | "https")) {
            return Some(u.to_string());
        }
    }
    base.and_then(|u| u.host_str().map(String::from))
        .map(|h| format!("https://www.google.com/s2/favicons?domain={h}&sz=64"))
}

/// Strictly read-only RSS/Atom feed preview command.
///
/// Reuses `state.http()` and `papr_core::ingestion::{fetch, parse}` directly
/// without persisting anything to SQLite. When the target URL serves an HTML
/// page, discovers the first `<link rel="alternate">` feed candidate and
/// fetches it once.
#[tauri::command]
pub async fn preview_rss_feed(
    state: State<'_, AppState>,
    url: String,
    max_items: Option<usize>,
) -> AppResult<RssFeedPreviewResponse> {
    let target_url = normalize_preview_url(&url)?;
    let limit = max_items
        .unwrap_or(DEFAULT_PREVIEW_ITEMS)
        .clamp(1, MAX_PREVIEW_ITEMS);

    let client = state.http();
    let (bytes, ct, final_url) = fetch::get(&client, &target_url).await?;

    let (feed_url, feed_bytes) = if parse::looks_like_feed(&bytes) {
        (final_url, bytes)
    } else {
        let html = fetch::decode_html(&bytes, ct.as_deref());
        let candidates: Vec<String> = parse::discover_feeds(&html, &final_url)
            .into_iter()
            .filter(|c| {
                Url::parse(c)
                    .map(|u| matches!(u.scheme(), "http" | "https"))
                    .unwrap_or(false)
            })
            .collect();
        if candidates.is_empty() {
            return Err(AppError::code("noFeedFound"));
        }
        let mut discovered: Option<(String, Vec<u8>)> = None;
        let mut last_error: Option<AppError> = None;
        for candidate in candidates {
            match fetch::get(&client, &candidate).await {
                Ok((fb, _, resolved_url)) if parse::looks_like_feed(&fb) => {
                    discovered = Some((resolved_url, fb));
                    break;
                }
                Ok(_) => {}
                Err(err) => last_error = Some(err),
            }
        }
        let (feed_url, feed_bytes) = discovered
            .ok_or_else(|| last_error.unwrap_or_else(|| AppError::code("noFeedFound")))?;
        (feed_url, feed_bytes)
    };

    let parsed = parse::parse_feed(&feed_bytes, &feed_url)?;

    let published_refs: Vec<Option<&str>> = parsed
        .articles
        .iter()
        .map(|a| a.published_at.as_deref())
        .collect();
    let activity = compute_activity_summary(&published_refs, Utc::now());

    let title = parsed
        .title
        .clone()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| feed_url.clone());

    let favicon_url = resolve_favicon_url(
        parsed.icon.as_deref(),
        parsed.site_url.as_deref(),
        &feed_url,
    );

    let total_items = parsed.articles.len();
    let items = parsed
        .articles
        .iter()
        .take(limit)
        .map(|a| RssFeedPreviewItem {
            title: a.title.clone(),
            url: a.url.clone(),
            summary: compact_summary(a.summary.as_deref(), &a.body_text),
            published_at: a.published_at.clone(),
        })
        .collect();

    Ok(RssFeedPreviewResponse {
        feed_url,
        site_url: parsed.site_url,
        title,
        description: parsed.description,
        favicon_url,
        total_items,
        items,
        activity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn fixed_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 3, 16, 12, 0, 0).unwrap()
    }

    #[test]
    fn activity_summary_classifies_active_feed() {
        let now = fixed_now();
        let dates = [
            Some("2026-03-14T10:00:00Z"),
            Some("2026-03-11T10:00:00Z"),
            Some("2026-03-07T10:00:00Z"),
            Some("2026-03-03T10:00:00Z"),
            Some("2026-02-28T10:00:00Z"),
        ];
        let summary = compute_activity_summary(&dates, now);
        assert_eq!(summary.activity_tier, RssFeedActivityTier::Active);
        assert_eq!(summary.posts_last_30_days, 5);
        assert_eq!(
            summary.latest_published_at.as_deref(),
            Some("2026-03-14T10:00:00+00:00")
        );
        assert_eq!(summary.estimated_weekly_frequency, Some(2.5));
    }

    #[test]
    fn activity_summary_classifies_steady_feed() {
        let now = fixed_now();
        let dates = [
            Some("2026-02-24T08:00:00Z"),
            Some("2026-02-01T08:00:00Z"),
            Some("2026-01-10T08:00:00Z"),
        ];
        let summary = compute_activity_summary(&dates, now);
        assert_eq!(summary.activity_tier, RssFeedActivityTier::Steady);
        assert_eq!(summary.posts_last_30_days, 1);
        assert_eq!(summary.estimated_weekly_frequency, Some(0.5));
    }

    #[test]
    fn activity_summary_classifies_quiet_feed() {
        let now = fixed_now();
        let dates = [Some("2026-01-10T08:00:00Z"), Some("2025-11-01T08:00:00Z")];
        let summary = compute_activity_summary(&dates, now);
        assert_eq!(summary.activity_tier, RssFeedActivityTier::Quiet);
        assert_eq!(summary.posts_last_30_days, 0);
        assert_eq!(summary.estimated_weekly_frequency, Some(0.2));
    }

    #[test]
    fn activity_summary_classifies_stale_feed() {
        let now = fixed_now();
        let dates = [Some("2025-10-01T08:00:00Z"), Some("2025-09-01T08:00:00Z")];
        let summary = compute_activity_summary(&dates, now);
        assert_eq!(summary.activity_tier, RssFeedActivityTier::Stale);
        assert_eq!(summary.posts_last_30_days, 0);
        assert_eq!(summary.estimated_weekly_frequency, Some(0.5));
    }

    #[test]
    fn activity_summary_handles_missing_or_invalid_timestamps() {
        let now = fixed_now();
        let dates = [None, Some(""), Some("not-a-date")];
        let summary = compute_activity_summary(&dates, now);
        assert_eq!(summary.activity_tier, RssFeedActivityTier::Unknown);
        assert_eq!(summary.latest_published_at, None);
        assert_eq!(summary.posts_last_30_days, 0);
        assert_eq!(summary.estimated_weekly_frequency, None);
    }

    #[test]
    fn normalize_preview_url_allows_lan_and_adds_https_scheme() {
        assert_eq!(
            normalize_preview_url("ruanyifeng.com/blog/atom.xml").unwrap(),
            "https://ruanyifeng.com/blog/atom.xml"
        );
        assert_eq!(
            normalize_preview_url("http://192.168.1.10:1200/github/trending").unwrap(),
            "http://192.168.1.10:1200/github/trending"
        );
        assert_eq!(
            normalize_preview_url("http://127.0.0.1:8080/feed.xml").unwrap(),
            "http://127.0.0.1:8080/feed.xml"
        );
        assert!(normalize_preview_url("   ").is_err());
        assert!(normalize_preview_url("file:///etc/passwd").is_err());
        assert!(normalize_preview_url("mailto:user@example.com").is_err());
        assert_eq!(
            normalize_preview_url("localhost:8080/feed.xml").unwrap(),
            "https://localhost:8080/feed.xml"
        );
    }

    #[test]
    fn favicon_resolves_relative_urls_and_rejects_non_http_schemes() {
        assert_eq!(
            resolve_favicon_url(
                Some("/favicon.ico"),
                Some("https://example.com/blog/"),
                "https://example.com/feed.xml"
            )
            .as_deref(),
            Some("https://example.com/favicon.ico")
        );
        assert_eq!(
            resolve_favicon_url(
                Some("javascript:alert(1)"),
                Some("https://example.com/blog/"),
                "https://example.com/feed.xml"
            )
            .as_deref(),
            Some("https://www.google.com/s2/favicons?domain=example.com&sz=64")
        );
    }
}
