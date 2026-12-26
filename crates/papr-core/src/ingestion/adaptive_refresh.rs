//! Adaptive refresh interval calculation and deterministic per-feed staggering.
//!
//! Used by the background `RefreshScope::Due` scheduler path so healthy feeds
//! without a manual `refresh_interval_min` override automatically adapt their
//! polling cadence to their observed publishing frequency (`[5m, 24h]`) and
//! spread out across a deterministic 5-minute stagger window keyed by `feed_id`.

use crate::db;
use crate::error::AppResult;
use chrono::{DateTime, NaiveDateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

/// Minimum adaptive refresh interval (minutes). Also used as the SQL candidate
/// pre-filter threshold in `refresh_core` when `global_min < REFRESH_OFF_MINUTES`.
pub const MIN_ADAPTIVE_INTERVAL_MIN: i64 = 5;

/// Maximum adaptive refresh interval (minutes = 24 hours).
pub const MAX_ADAPTIVE_INTERVAL_MIN: i64 = 1_440;

/// Upper bound (exclusive) of the deterministic stagger offset in seconds (5 minutes).
pub const MAX_STAGGER_SECS: i64 = 300;

/// Number of most-recent articles inspected per candidate feed.
const RECENT_ARTICLE_SAMPLE_SIZE: i64 = 10;

/// Age threshold (24 hours) after which a previously active feed begins
/// smoothly decaying its adaptive interval toward [`MAX_ADAPTIVE_INTERVAL_MIN`].
const STALE_FEED_THRESHOLD_SECS: i64 = 24 * 3_600;

/// Knuth's 32-bit multiplicative hash constant for spreading sequential feed IDs.
const STAGGER_HASH_MULTIPLIER: u64 = 2_654_435_761;

/// Deterministic stagger offset in seconds (`0..300`) derived from `feed_id`.
pub fn stagger_offset_secs(feed_id: i64) -> i64 {
    (feed_id.unsigned_abs().wrapping_mul(STAGGER_HASH_MULTIPLIER) % (MAX_STAGGER_SECS as u64))
        as i64
}

/// Compute the adaptive refresh interval in minutes for a healthy feed based on
/// its recent article timestamps.
///
/// - When fewer than 2 timestamps are available (or no positive interval exists
///   between adjacent timestamps), falls back to `global_min`.
/// - Otherwise takes half of the mean positive adjacent publishing interval,
///   clamped to `[MIN_ADAPTIVE_INTERVAL_MIN, MAX_ADAPTIVE_INTERVAL_MIN]`.
/// - If the latest article is older than 24 hours relative to `now`, smoothly
///   decays the interval with `max(adaptive_min, min(age_since_latest / 2, 1440))`
///   so dormant feeds that used to publish frequently do not stay pinned at 5m.
pub fn compute_adaptive_interval_min(
    timestamps: &[DateTime<Utc>],
    global_min: i64,
    now: DateTime<Utc>,
) -> i64 {
    if timestamps.len() < 2 {
        return global_min;
    }

    let mut sorted = timestamps.to_vec();
    sorted.sort_unstable_by(|a, b| b.cmp(a));

    let mut total_interval_min = 0.0_f64;
    let mut positive_intervals = 0_usize;
    for pair in sorted.windows(2) {
        let diff_secs = (pair[0] - pair[1]).num_seconds();
        if diff_secs > 0 {
            total_interval_min += diff_secs as f64 / 60.0;
            positive_intervals += 1;
        }
    }

    if positive_intervals == 0 {
        return global_min;
    }

    let avg_interval_min = total_interval_min / positive_intervals as f64;
    let mut adaptive_min = (avg_interval_min / 2.0).round().clamp(
        MIN_ADAPTIVE_INTERVAL_MIN as f64,
        MAX_ADAPTIVE_INTERVAL_MIN as f64,
    ) as i64;

    let age_since_latest_secs = (now - sorted[0]).num_seconds();
    if age_since_latest_secs > STALE_FEED_THRESHOLD_SECS {
        let half_age_min = (age_since_latest_secs as f64 / 120.0).round() as i64;
        let stale_min = half_age_min.min(MAX_ADAPTIVE_INTERVAL_MIN);
        adaptive_min = adaptive_min.max(stale_min);
    }

    adaptive_min
}

/// Filter candidate due feeds using publishing-frequency adaptive intervals and
/// deterministic per-feed staggering.
///
/// Candidates with a manual `refresh_interval_min`, a missing `last_fetched_at`
/// (first fetch), or `consecutive_failures > 0` (existing backoff) pass through
/// untouched because `db::feeds_due_for_refresh` has already enforced their
/// scheduling, retry, and auto-pause rules.
pub fn filter_due_feeds(
    conn: &Connection,
    candidates: Vec<db::FeedToRefresh>,
    global_min: i64,
) -> AppResult<Vec<db::FeedToRefresh>> {
    filter_due_feeds_at(conn, candidates, global_min, Utc::now())
}

fn filter_due_feeds_at(
    conn: &Connection,
    candidates: Vec<db::FeedToRefresh>,
    global_min: i64,
    now: DateTime<Utc>,
) -> AppResult<Vec<db::FeedToRefresh>> {
    if candidates.is_empty() {
        return Ok(candidates);
    }

    let mut feed_stmt = conn.prepare(
        "SELECT refresh_interval_min, last_fetched_at, consecutive_failures
         FROM feeds
         WHERE id = ?1",
    )?;
    let mut articles_stmt = conn.prepare(
        "SELECT COALESCE(published_at, fetched_at)
         FROM articles
         WHERE feed_id = ?1
         ORDER BY datetime(COALESCE(published_at, fetched_at)) DESC, id DESC
         LIMIT ?2",
    )?;

    let mut due = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let feed_id = candidate.0;
        let meta: Option<(Option<i64>, Option<String>, i64)> = feed_stmt
            .query_row(params![feed_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;

        let Some((refresh_interval_min, last_fetched_at, consecutive_failures)) = meta else {
            continue;
        };

        // Respect manual per-feed intervals, never-fetched feeds, and existing
        // failure backoff without adding adaptive delay or stagger. A failing
        // feed retries on its exponential backoff schedule (`next_retry_at`,
        // 15m → 24h) rather than waiting for the global/adaptive interval: the
        // 5m pre-filter lets it through as soon as `next_retry_at` elapses, so
        // a transient failure recovers sooner than the old
        // `max(global_min, next_retry_at)` rule. Auto-pause after repeated
        // failures is still enforced by the SQL pre-filter.
        if refresh_interval_min.is_some() || last_fetched_at.is_none() || consecutive_failures > 0 {
            due.push(candidate);
            continue;
        }

        let Some(last_fetched_dt) = last_fetched_at.as_deref().and_then(parse_timestamp) else {
            // Unparseable timestamp: fail open so the feed is never starved.
            due.push(candidate);
            continue;
        };

        let timestamps: Vec<DateTime<Utc>> = articles_stmt
            .query_map(params![feed_id, RECENT_ARTICLE_SAMPLE_SIZE], |r| {
                r.get::<_, Option<String>>(0)
            })?
            .filter_map(|row| row.ok().flatten())
            .filter_map(|raw| parse_timestamp(&raw))
            .collect();

        let adaptive_min = compute_adaptive_interval_min(&timestamps, global_min, now);
        let stagger_secs = stagger_offset_secs(feed_id);
        let required_secs = adaptive_min.saturating_mul(60).saturating_add(stagger_secs);
        let elapsed_secs = (now - last_fetched_dt).num_seconds();

        if elapsed_secs >= required_secs {
            due.push(candidate);
        }
    }

    Ok(due)
}

fn parse_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f") {
        return Some(ndt.and_utc());
    }
    if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(ndt.and_utc());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeDelta;
    use std::collections::HashSet;

    fn setup_memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(
            r#"
            CREATE TABLE feeds (
                id                   INTEGER PRIMARY KEY,
                feed_url             TEXT NOT NULL UNIQUE,
                title                TEXT NOT NULL,
                source_type          TEXT NOT NULL DEFAULT 'rss',
                etag                 TEXT,
                last_modified        TEXT,
                last_fetched_at      TEXT,
                refresh_interval_min INTEGER,
                consecutive_failures INTEGER NOT NULL DEFAULT 0,
                next_retry_at        TEXT,
                auto_paused_at       TEXT
            );

            CREATE TABLE articles (
                id           INTEGER PRIMARY KEY,
                feed_id      INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
                guid         TEXT NOT NULL,
                title        TEXT NOT NULL,
                published_at TEXT,
                fetched_at   TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(feed_id, guid)
            );

            CREATE INDEX idx_articles_feed ON articles(feed_id);
            "#,
        )
        .expect("create schema");
        conn
    }

    fn fmt_sqlite_utc(dt: DateTime<Utc>) -> String {
        dt.format("%Y-%m-%d %H:%M:%S").to_string()
    }

    fn insert_feed(
        conn: &Connection,
        id: i64,
        last_fetched_at: Option<DateTime<Utc>>,
        refresh_interval_min: Option<i64>,
        consecutive_failures: i64,
        next_retry_at: Option<DateTime<Utc>>,
        auto_paused_at: Option<DateTime<Utc>>,
    ) -> db::FeedToRefresh {
        let url = format!("https://example.com/feed-{id}.xml");
        conn.execute(
            "INSERT INTO feeds (
                 id, feed_url, title, last_fetched_at, refresh_interval_min,
                 consecutive_failures, next_retry_at, auto_paused_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                url,
                format!("Feed {id}"),
                last_fetched_at.map(fmt_sqlite_utc),
                refresh_interval_min,
                consecutive_failures,
                next_retry_at.map(fmt_sqlite_utc),
                auto_paused_at.map(fmt_sqlite_utc),
            ],
        )
        .expect("insert feed");
        (id, url, None, None)
    }

    fn insert_articles(
        conn: &Connection,
        feed_id: i64,
        published_times: &[Option<DateTime<Utc>>],
        fetched_times: &[DateTime<Utc>],
    ) {
        for (idx, (pub_dt, fetch_dt)) in
            published_times.iter().zip(fetched_times.iter()).enumerate()
        {
            conn.execute(
                "INSERT INTO articles (feed_id, guid, title, published_at, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    feed_id,
                    format!("guid-{feed_id}-{idx}"),
                    format!("Article {idx}"),
                    pub_dt.map(|dt| dt.to_rfc3339()),
                    fmt_sqlite_utc(*fetch_dt),
                ],
            )
            .expect("insert article");
        }
    }

    #[test]
    fn high_frequency_feed_speeds_up_to_min_interval_plus_stagger() {
        let conn = setup_memory_db();
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let feed_id = 42;
        let stagger = stagger_offset_secs(feed_id);
        let required_secs = 5 * 60 + stagger;

        // Articles every 10 minutes -> avg = 10m -> adaptive = 5m (even though global_min = 30).
        let times: Vec<DateTime<Utc>> = (1..=6).map(|i| now - TimeDelta::minutes(i * 10)).collect();
        let pub_opts: Vec<Option<DateTime<Utc>>> = times.iter().copied().map(Some).collect();

        // 1 second short of due: must be filtered out.
        let cand = insert_feed(
            &conn,
            feed_id,
            Some(now - TimeDelta::seconds(required_secs - 1)),
            None,
            0,
            None,
            None,
        );
        insert_articles(&conn, feed_id, &pub_opts, &times);

        let result = filter_due_feeds_at(&conn, vec![cand.clone()], 30, now).unwrap();
        assert!(
            result.is_empty(),
            "1s before adaptive + stagger must not be due"
        );

        // Exact boundary: must be due.
        conn.execute(
            "UPDATE feeds SET last_fetched_at = ?2 WHERE id = ?1",
            params![
                feed_id,
                fmt_sqlite_utc(now - TimeDelta::seconds(required_secs))
            ],
        )
        .unwrap();
        let result = filter_due_feeds_at(&conn, vec![cand], 30, now).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].0, feed_id);
    }

    #[test]
    fn low_frequency_feed_clamps_to_24_hours() {
        let conn = setup_memory_db();
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let feed_id = 7;
        let stagger = stagger_offset_secs(feed_id);
        let required_secs = MAX_ADAPTIVE_INTERVAL_MIN * 60 + stagger;

        // Weekly blog (7 days apart) -> half is 3.5 days -> clamped to 1440 min (24h).
        let times: Vec<DateTime<Utc>> = (0..5).map(|i| now - TimeDelta::days(i * 7 + 1)).collect();
        let pub_opts: Vec<Option<DateTime<Utc>>> = times.iter().copied().map(Some).collect();

        // Fetched 20 hours ago -> not due yet despite global_min = 30.
        let cand = insert_feed(
            &conn,
            feed_id,
            Some(now - TimeDelta::hours(20)),
            None,
            0,
            None,
            None,
        );
        insert_articles(&conn, feed_id, &pub_opts, &times);

        let not_due = filter_due_feeds_at(&conn, vec![cand.clone()], 30, now).unwrap();
        assert!(not_due.is_empty());

        // Fetched exactly 24h + stagger ago -> due.
        conn.execute(
            "UPDATE feeds SET last_fetched_at = ?2 WHERE id = ?1",
            params![
                feed_id,
                fmt_sqlite_utc(now - TimeDelta::seconds(required_secs))
            ],
        )
        .unwrap();
        let due = filter_due_feeds_at(&conn, vec![cand], 30, now).unwrap();
        assert_eq!(due.len(), 1);
    }

    #[test]
    fn stale_previously_high_frequency_feed_decays_smoothly() {
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        // Used to post every 10 minutes, but latest post was 30 hours ago (1800m).
        // Base adaptive = 5m, stale decay = min(1800 / 2, 1440) = 900m.
        let latest = now - TimeDelta::hours(30);
        let timestamps: Vec<DateTime<Utc>> = (0..5)
            .map(|i| latest - TimeDelta::minutes(i * 10))
            .collect();
        assert_eq!(compute_adaptive_interval_min(&timestamps, 30, now), 900);

        // Latest post 5 days ago -> capped at 1440m.
        let old_latest = now - TimeDelta::days(5);
        let old_timestamps: Vec<DateTime<Utc>> = (0..5)
            .map(|i| old_latest - TimeDelta::minutes(i * 10))
            .collect();
        assert_eq!(
            compute_adaptive_interval_min(&old_timestamps, 30, now),
            MAX_ADAPTIVE_INTERVAL_MIN
        );

        // Latest post exactly 24 hours ago -> stale protection does not trigger yet.
        let boundary_latest = now - TimeDelta::hours(24);
        let boundary_timestamps: Vec<DateTime<Utc>> = (0..5)
            .map(|i| boundary_latest - TimeDelta::minutes(i * 10))
            .collect();
        assert_eq!(
            compute_adaptive_interval_min(&boundary_timestamps, 30, now),
            MIN_ADAPTIVE_INTERVAL_MIN
        );
    }

    #[test]
    fn insufficient_or_zero_interval_samples_fallback_to_global_min() {
        let conn = setup_memory_db();
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        // Feed with 0 articles -> fallback to global_min (45m) + stagger.
        let id_zero = 11;
        let req_zero = 45 * 60 + stagger_offset_secs(id_zero);
        let cand_zero = insert_feed(
            &conn,
            id_zero,
            Some(now - TimeDelta::seconds(req_zero - 1)),
            None,
            0,
            None,
            None,
        );
        assert!(filter_due_feeds_at(&conn, vec![cand_zero.clone()], 45, now)
            .unwrap()
            .is_empty());
        conn.execute(
            "UPDATE feeds SET last_fetched_at = ?2 WHERE id = ?1",
            params![id_zero, fmt_sqlite_utc(now - TimeDelta::seconds(req_zero))],
        )
        .unwrap();
        assert_eq!(
            filter_due_feeds_at(&conn, vec![cand_zero], 45, now)
                .unwrap()
                .len(),
            1
        );

        // Feed with 1 article (only fetched_at, no published_at) -> fallback to global_min.
        let id_one = 12;
        let req_one = 45 * 60 + stagger_offset_secs(id_one);
        let cand_one = insert_feed(
            &conn,
            id_one,
            Some(now - TimeDelta::seconds(req_one)),
            None,
            0,
            None,
            None,
        );
        insert_articles(&conn, id_one, &[None], &[now - TimeDelta::minutes(10)]);
        assert_eq!(
            filter_due_feeds_at(&conn, vec![cand_one], 45, now)
                .unwrap()
                .len(),
            1
        );

        // Identical timestamps (zero adjacent intervals) -> fallback to global_min.
        let same_ts = vec![now - TimeDelta::hours(1); 4];
        assert_eq!(compute_adaptive_interval_min(&same_ts, 60, now), 60);
    }

    #[test]
    fn uses_fetched_at_when_published_at_is_null() {
        let conn = setup_memory_db();
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let feed_id = 19;
        let stagger = stagger_offset_secs(feed_id);

        // Articles with NULL published_at, fetched every 12 minutes -> adaptive = 6m.
        let fetched: Vec<DateTime<Utc>> =
            (1..=5).map(|i| now - TimeDelta::minutes(i * 12)).collect();
        let published = vec![None; fetched.len()];

        let cand = insert_feed(
            &conn,
            feed_id,
            Some(now - TimeDelta::seconds(6 * 60 + stagger)),
            None,
            0,
            None,
            None,
        );
        insert_articles(&conn, feed_id, &published, &fetched);

        let due = filter_due_feeds_at(&conn, vec![cand], 30, now).unwrap();
        assert_eq!(due.len(), 1);
    }

    #[test]
    fn manual_interval_first_fetch_and_failure_backoff_pass_through() {
        let conn = setup_memory_db();
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        // 1. Manual refresh_interval_min set: passes through even if last_fetched_at is very recent
        //    and article history is very slow (SQL already checked its manual interval).
        let manual = insert_feed(
            &conn,
            101,
            Some(now - TimeDelta::minutes(10)),
            Some(10),
            0,
            None,
            None,
        );
        let slow_times = vec![
            now - TimeDelta::days(1),
            now - TimeDelta::days(31),
            now - TimeDelta::days(61),
        ];
        let slow_pubs: Vec<Option<DateTime<Utc>>> = slow_times.iter().copied().map(Some).collect();
        insert_articles(&conn, 101, &slow_pubs, &slow_times);

        // 2. First fetch (last_fetched_at IS NULL): always passes through.
        let first_fetch = insert_feed(&conn, 102, None, None, 0, None, None);

        // 3. Failure backoff (consecutive_failures > 0): passes through directly.
        let failing = insert_feed(
            &conn,
            103,
            Some(now - TimeDelta::minutes(15)),
            None,
            2,
            None,
            None,
        );
        insert_articles(&conn, 103, &slow_pubs, &slow_times);

        let due = filter_due_feeds_at(&conn, vec![manual, first_fetch, failing], 30, now).unwrap();
        let ids: Vec<i64> = due.into_iter().map(|f| f.0).collect();
        assert_eq!(ids, vec![101, 102, 103]);
    }

    #[test]
    fn end_to_end_with_feeds_due_for_refresh_respects_pause_and_retry() {
        let conn = setup_memory_db();
        let now = Utc::now();

        // Auto-paused feed: excluded by SQL before reaching filter_due_feeds.
        insert_feed(
            &conn,
            201,
            Some(now - TimeDelta::days(2)),
            None,
            5,
            None,
            Some(now - TimeDelta::hours(1)),
        );
        // Backoff with future next_retry_at: excluded by SQL.
        insert_feed(
            &conn,
            202,
            Some(now - TimeDelta::hours(1)),
            None,
            2,
            Some(now + TimeDelta::minutes(20)),
            None,
        );
        // Backoff with elapsed next_retry_at: returned by SQL and passed through.
        insert_feed(
            &conn,
            203,
            Some(now - TimeDelta::hours(1)),
            None,
            2,
            Some(now - TimeDelta::minutes(1)),
            None,
        );
        // High-frequency healthy feed fetched 11 minutes ago (exceeds 5m + max 5m stagger).
        insert_feed(
            &conn,
            204,
            Some(now - TimeDelta::minutes(11)),
            None,
            0,
            None,
            None,
        );
        let fast_times: Vec<DateTime<Utc>> =
            (1..=6).map(|i| now - TimeDelta::minutes(i * 10)).collect();
        let fast_pubs: Vec<Option<DateTime<Utc>>> = fast_times.iter().copied().map(Some).collect();
        insert_articles(&conn, 204, &fast_pubs, &fast_times);

        // Low-frequency healthy feed fetched 2 hours ago: excluded by adaptive filter.
        insert_feed(
            &conn,
            205,
            Some(now - TimeDelta::hours(2)),
            None,
            0,
            None,
            None,
        );
        let slow_times: Vec<DateTime<Utc>> =
            (1..=4).map(|i| now - TimeDelta::days(i * 7)).collect();
        let slow_pubs: Vec<Option<DateTime<Utc>>> = slow_times.iter().copied().map(Some).collect();
        insert_articles(&conn, 205, &slow_pubs, &slow_times);

        let candidates = db::feeds_due_for_refresh(&conn, MIN_ADAPTIVE_INTERVAL_MIN).unwrap();
        let due = filter_due_feeds(&conn, candidates, 30).unwrap();
        let ids: Vec<i64> = due.into_iter().map(|f| f.0).collect();
        assert_eq!(ids, vec![203, 204]);
    }

    #[test]
    fn stagger_is_deterministic_bounded_and_well_distributed() {
        let mut seen = HashSet::new();
        for id in 1..=100 {
            let offset = stagger_offset_secs(id);
            assert!(
                (0..MAX_STAGGER_SECS).contains(&offset),
                "offset {offset} out of 0..300 for feed {id}"
            );
            assert_eq!(
                offset,
                stagger_offset_secs(id),
                "stagger must be deterministic for feed {id}"
            );
            seen.insert(offset);
        }
        // 100 distinct sequential IDs should spread across many distinct buckets in 0..300.
        assert!(
            seen.len() >= 80,
            "expected well-distributed stagger offsets, got only {} distinct values",
            seen.len()
        );

        // Boundary / extreme feed IDs must never panic and stay within 0..300.
        for extreme in [0, -1, i64::MIN, i64::MAX] {
            let offset = stagger_offset_secs(extreme);
            assert!((0..MAX_STAGGER_SECS).contains(&offset));
        }
    }

    #[test]
    fn failing_feed_retries_on_backoff_schedule_before_global_interval() {
        let conn = setup_memory_db();
        let now = Utc::now();

        // Global interval 60m, first failure 15m ago with next_retry_at
        // elapsed. The old max(global_min, next_retry_at) rule would have
        // waited 60m; adaptive refresh intentionally honors the exponential
        // backoff schedule instead.
        insert_feed(
            &conn,
            301,
            Some(now - TimeDelta::minutes(15)),
            None,
            1,
            Some(now - TimeDelta::seconds(1)),
            None,
        );

        let candidates = db::feeds_due_for_refresh(&conn, MIN_ADAPTIVE_INTERVAL_MIN).unwrap();
        let due = filter_due_feeds(&conn, candidates, 60).unwrap();
        let ids: Vec<i64> = due.into_iter().map(|f| f.0).collect();
        assert_eq!(ids, vec![301]);
    }

    #[test]
    fn recent_articles_query_uses_covering_feed_index_without_temp_btree() {
        // Use the real migrated schema (including idx_articles_feed_sort) so
        // the plan matches production rather than a hand-written subset.
        let conn = db::test_conn();
        let mut stmt = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT COALESCE(published_at, fetched_at)
                 FROM articles
                 WHERE feed_id = ?1
                 ORDER BY datetime(COALESCE(published_at, fetched_at)) DESC, id DESC
                 LIMIT ?2",
            )
            .unwrap();
        let details: Vec<String> = stmt
            .query_map(params![1_i64, RECENT_ARTICLE_SAMPLE_SIZE], |r| {
                r.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let plan = details.join(" | ");
        assert!(
            plan.contains("idx_articles_feed_sort"),
            "expected query plan to use idx_articles_feed_sort, got: {plan}"
        );
        assert!(
            !plan.contains("SCAN articles"),
            "query must not full-scan articles table, got: {plan}"
        );
        assert!(
            !plan.contains("TEMP B-TREE"),
            "query must not sort in a temp B-tree, got: {plan}"
        );
    }
}
