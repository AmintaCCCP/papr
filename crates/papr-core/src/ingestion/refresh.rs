//! Headless feed refresh — the UI-free core of a refresh cycle.
//!
//! Selects the sources to touch, fetches them with bounded concurrency, ingests
//! new articles, polls newsletter mailboxes over IMAP, and runs retention
//! cleanup. Progress is reported through an `on_event` callback so callers can
//! render it however they like.
//!
//! The desktop app wraps [`refresh_core`] with a Tauri progress channel,
//! notifications, FreshRSS sync and tray updates (see `papr_lib::scheduler`);
//! the agent CLI drives it directly, forwarding events to stderr.

use crate::db::{self, DbPool};
use crate::diagnostics::{record_fetch_failure, DiagnosticCategory, DiagnosticLevel};
use crate::error::AppResult;
use crate::ingestion::newsletter;
use crate::ingestion::parsers::transport::jittered_delay_ms;
use crate::ingestion::parsers::{self, kuaishou, x, xiaohongshu};
use crate::ingestion::rsshub::{self, engine::EngineManager};
use crate::ingestion::{adaptive_refresh, custom_script, fetch, html_selector, parse};
use crate::models::{
    CustomScriptConfig, FeedErrorClass, HtmlSelectorRecipe, RefreshProgress, SourceType,
};
use rusqlite::Connection;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

/// Wall-clock cap for polling one newsletter mailbox over IMAP. Generous enough
/// for a slow mailbox with large messages, short enough that a wedged server
/// never stalls the refresh cycle. Shared with the interactive
/// `add_newsletter_source` probe so a hung server can't hang the Add dialog.
pub const NEWSLETTER_POLL_TIMEOUT_SECS: u64 = 90;

/// Settings key storing the Unix timestamp (seconds) of the last desktop
/// maintenance tail run (sync, prefetch, cache pruning). The scheduler uses it
/// to keep running that tail at the global refresh cadence even when adaptive
/// intervals leave every feed idle.
pub const MAINTENANCE_LAST_RUN_KEY: &str = "maintenance_last_run";

/// Result of polling one newsletter mailbox: the feed id paired with either the
/// raw RFC822 message bytes or an error string describing the failure.
type MailboxPoll = (i64, Result<Vec<Vec<u8>>, String>);

/// Outcome of a [`refresh_core`] run.
#[derive(Clone, Debug)]
pub struct RefreshSummary {
    /// Number of newly inserted articles across all sources.
    pub new_articles: usize,
    /// `false` only when a `Due`-scoped run found nothing due and skipped the
    /// pipeline entirely. Lets the desktop scheduler keep idle ticks genuinely
    /// idle (no notifications / sync / tray refresh on an empty cycle).
    pub ran: bool,
    /// `true` when the desktop maintenance tail (sync, prefetch, cache pruning)
    /// is due even though no feed was fetched this cycle. Adaptive intervals
    /// can leave every feed idle for up to 24 hours; the tail must still run at
    /// the global refresh cadence so it is never starved.
    pub maintenance_due: bool,
    /// Post-commit rule side effects (`notify` / `webhook`) for newly inserted
    /// articles, dispatched asynchronously after ingestion commits.
    pub post_commit_effects: Vec<db::PostCommitRuleEffect>,
    /// Whether periodic article retention cleanup ran during this refresh.
    pub retention_ran: bool,
}

/// Which feeds a refresh run should touch.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RefreshScope {
    /// Every feed and newsletter — the manual refresh and OPML import.
    All,
    /// Only sources whose per-feed (or global) interval has elapsed — the
    /// background scheduler. An empty due-set skips the whole pipeline.
    Due,
    /// A single feed by id (and its newsletter mailbox, if any) — the per-feed
    /// manual refresh (`refresh --feed <id>`). Always runs the pipeline.
    Feed(i64),
    /// Every feed in one folder by id — the per-folder manual refresh. Always
    /// runs the pipeline.
    Folder(i64),
}

/// Insert one bounded chunk of articles in a single outer transaction with a
/// preloaded [`crate::topics::TopicBatchMatcher`]. Per-article savepoints
/// isolate failures so one bad article never rolls back valid siblings.
pub fn upsert_articles_chunk(
    conn: &Connection,
    feed_id: i64,
    chunk: &[db::NewArticle],
    dedup: bool,
    rules: &[crate::models::Rule],
    label: &str,
) -> usize {
    upsert_articles_chunk_collecting(conn, feed_id, chunk, dedup, rules, label).0
}

fn upsert_articles_chunk_collecting(
    conn: &Connection,
    feed_id: i64,
    chunk: &[db::NewArticle],
    dedup: bool,
    rules: &[crate::models::Rule],
    label: &str,
) -> (usize, Vec<db::PostCommitRuleEffect>) {
    if chunk.is_empty() {
        return (0, Vec::new());
    }
    let tx = match conn.unchecked_transaction() {
        Ok(tx) => tx,
        Err(e) => {
            log::warn!("{label} chunk transaction start failed (feed {feed_id}): {e}");
            return (0, Vec::new());
        }
    };
    let matcher = match crate::topics::TopicBatchMatcher::load(&tx) {
        Ok(m) => Some(m),
        Err(e) => {
            log::warn!("{label} topic matcher load failed (feed {feed_id}): {e}");
            None
        }
    };
    let mut new_count = 0usize;
    let mut effects = Vec::new();
    for article in chunk {
        let res = match matcher.as_ref() {
            Some(m) => {
                db::upsert_article_with_matcher_collecting(&tx, feed_id, article, dedup, rules, m)
            }
            None => db::upsert_article_collecting(&tx, feed_id, article, dedup, rules),
        };
        match res {
            Ok((is_new, post_effect)) => {
                if is_new {
                    new_count += 1;
                }
                if let Some(effect) = post_effect {
                    effects.push(effect);
                }
            }
            Err(e) => log::warn!("{label} upsert failed (feed {feed_id}): {e}"),
        }
    }
    match tx.commit() {
        Ok(()) => (new_count, effects),
        Err(e) => {
            log::warn!("{label} chunk commit failed (feed {feed_id}): {e}");
            (0, Vec::new())
        }
    }
}

/// Insert a batch of articles for one feed in bounded chunks, releasing the
/// shared DB writer between each so concurrent queries aren't starved while a
/// large feed (hundreds of items) is being ingested. Returns the count newly
/// inserted; `label` only distinguishes the warning text (`rss`/`newsletter`).
async fn upsert_articles(
    db: &DbPool,
    feed_id: i64,
    articles: &[db::NewArticle],
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    label: &'static str,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    let mut new_count = 0usize;
    for chunk in articles.chunks(64) {
        let chunk = chunk.to_vec();
        let rules = Arc::clone(rules);
        let (chunk_new, chunk_effects) = db
            .write(move |conn| {
                upsert_articles_chunk_collecting(conn, feed_id, &chunk, dedup, &rules, label)
            })
            .await;
        new_count += chunk_new;
        post_effects.extend(chunk_effects);
    }
    new_count
}

/// Outcome of fetching one feed.
enum Outcome {
    NotModified {
        permanent_redirect: Option<String>,
    },
    Updated {
        /// Boxed so the outcome stays small while it travels through the
        /// join set: the stage-1 feed holds every raw entry until
        /// `RawParsedFeed::materialize` runs.
        raw_feed: Box<parse::RawParsedFeed>,
        /// Where the document actually came from — the challenge/redirect
        /// chain's final URL, which is the base its relative links resolve
        /// against (not necessarily the `feeds.feed_url` it was requested
        /// with).
        doc_url: String,
        permanent_redirect: Option<String>,
        etag: Option<String>,
        last_modified: Option<String>,
    },
    /// Already-materialized feed from an SSR podcast source (e.g., Xiaoyuzhou).
    UpdatedParsed {
        parsed: Box<parse::ParsedFeed>,
        doc_url: String,
        permanent_redirect: Option<String>,
        etag: Option<String>,
        last_modified: Option<String>,
    },
    Failed {
        class: FeedErrorClass,
        message: String,
    },
}

async fn spawn_blocking_parse<F, R>(f: F) -> Result<R, tokio::task::JoinError>
where
    F: FnOnce() -> R + Send + 'static,
    R: Send + 'static,
{
    #[cfg(test)]
    {
        tokio::task::spawn_blocking(move || {
            let before = crate::sanitize::test_counters::snapshot();
            let out = f();
            let after = crate::sanitize::test_counters::snapshot();
            let delta = crate::sanitize::test_counters::Counts {
                sanitize: after.sanitize.saturating_sub(before.sanitize),
                html_to_text: after.html_to_text.saturating_sub(before.html_to_text),
                first_image: after.first_image.saturating_sub(before.first_image),
            };
            (out, delta)
        })
        .await
        .map(|(out, delta)| {
            crate::sanitize::test_counters::merge(delta);
            out
        })
    }
    #[cfg(not(test))]
    {
        tokio::task::spawn_blocking(f).await
    }
}

async fn fetch_one(
    client: &reqwest::Client,
    url: &str,
    etag: Option<String>,
    last_modified: Option<String>,
    http_options: Option<crate::models::FeedHttpFetchOptions>,
    timeout_secs: u64,
    global_proxy: &str,
) -> Outcome {
    let fetch_result = if let Some(opts) = http_options.filter(|o| !o.is_empty()) {
        if opts.needs_dedicated_client() {
            match fetch::build_client_for_feed_options(timeout_secs, global_proxy, &opts) {
                Ok(dedicated) => {
                    fetch::conditional_get_with_options(
                        &dedicated,
                        url,
                        etag.as_deref(),
                        last_modified.as_deref(),
                        Some(&opts),
                    )
                    .await
                }
                Err(e) => Err(e),
            }
        } else {
            fetch::conditional_get_with_options(
                client,
                url,
                etag.as_deref(),
                last_modified.as_deref(),
                Some(&opts),
            )
            .await
        }
    } else {
        fetch::conditional_get(client, url, etag.as_deref(), last_modified.as_deref()).await
    };
    match fetch_result {
        Ok(fetch::Fetched::NotModified { permanent_redirect }) => {
            Outcome::NotModified { permanent_redirect }
        }
        Ok(fetch::Fetched::Body {
            bytes,
            doc_url,
            permanent_redirect,
            etag,
            last_modified,
        }) => {
            if crate::podcast::is_xiaoyuzhou_podcast_url(url)
                || crate::podcast::is_xiaoyuzhou_podcast_url(&doc_url)
            {
                let parse_doc_url = doc_url.clone();
                match spawn_blocking_parse(move || {
                    let html = fetch::decode_html(&bytes, None);
                    crate::podcast::parse_xiaoyuzhou_html(&html, &parse_doc_url)
                })
                .await
                {
                    Ok(Ok(parsed)) => Outcome::UpdatedParsed {
                        parsed: Box::new(parsed),
                        doc_url,
                        permanent_redirect,
                        etag,
                        last_modified,
                    },
                    Ok(Err(e)) => Outcome::Failed {
                        class: FeedErrorClass::ParseError,
                        message: e.to_string(),
                    },
                    Err(e) => Outcome::Failed {
                        class: FeedErrorClass::ParseError,
                        message: format!("xiaoyuzhou parse task failed: {e}"),
                    },
                }
            } else {
                let parse_doc_url = doc_url.clone();
                match spawn_blocking_parse(move || parse::parse_feed_raw(&bytes, &parse_doc_url))
                    .await
                {
                    Ok(Ok(raw_feed)) => Outcome::Updated {
                        raw_feed: Box::new(raw_feed),
                        doc_url,
                        permanent_redirect,
                        etag,
                        last_modified,
                    },
                    Ok(Err(e)) => Outcome::Failed {
                        class: FeedErrorClass::ParseError,
                        message: e.to_string(),
                    },
                    Err(e) => Outcome::Failed {
                        class: FeedErrorClass::ParseError,
                        message: format!("feed parse task failed: {e}"),
                    },
                }
            }
        }
        Err(e) => Outcome::Failed {
            class: fetch::classify_app_error(&e),
            message: e.to_string(),
        },
    }
}

/// Look up known/tombstoned GUIDs under the DB read lock, release the lock,
/// and materialize only unseen entries from `raw_feed` on a blocking worker.
async fn try_materialize_unseen_feed(
    db: &DbPool,
    feed_id: i64,
    raw_feed: parse::RawParsedFeed,
) -> Result<parse::ParsedFeed, String> {
    let candidates = raw_feed.candidate_guids();
    let comment_guids = raw_feed.guids_with_comments();
    let known = if candidates.is_empty() {
        std::collections::HashSet::new()
    } else {
        db.read(move |conn| {
            let mut known = db::filter_known_or_tombstoned_guids(conn, feed_id, &candidates)
                .unwrap_or_default();
            if !comment_guids.is_empty() && !known.is_empty() {
                if let Ok(missing) =
                    db::filter_guids_missing_comments_url(conn, feed_id, &comment_guids)
                {
                    for g in missing {
                        known.remove(&g);
                    }
                }
            }
            known
        })
        .await
    };
    spawn_blocking_parse(move || raw_feed.materialize(&known))
        .await
        .map_err(|e| format!("feed materialize task failed: {e}"))
}

#[cfg(test)]
async fn materialize_unseen_feed(
    db: &DbPool,
    feed_id: i64,
    raw_feed: parse::RawParsedFeed,
) -> parse::ParsedFeed {
    try_materialize_unseen_feed(db, feed_id, raw_feed)
        .await
        .expect("feed materialize task failed")
}

/// Pre-filter fetched RFC822 newsletter messages by GUID against SQLite, then
/// parse/sanitize only unseen messages outside the DB lock on a blocking worker
/// and upsert them.
async fn ingest_newsletter_messages(
    db: &DbPool,
    feed_id: i64,
    messages: &[Vec<u8>],
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if messages.is_empty() {
        return 0;
    }
    let candidates: Vec<(usize, String)> = messages
        .iter()
        .enumerate()
        .filter_map(|(idx, raw)| newsletter::extract_email_guid(raw).map(|guid| (idx, guid)))
        .collect();
    let candidate_guids: Vec<String> = candidates.iter().map(|(_, g)| g.clone()).collect();
    let known = if candidate_guids.is_empty() {
        std::collections::HashSet::new()
    } else {
        db.read(move |conn| {
            db::filter_known_or_tombstoned_guids(conn, feed_id, &candidate_guids)
                .unwrap_or_default()
        })
        .await
    };
    // Parse only unseen messages *outside* the DB lock and off Tokio async
    // workers — `email_to_article` sanitizes HTML and is CPU-bound.
    let unseen_messages: Vec<Vec<u8>> = candidates
        .into_iter()
        .filter(|(_, guid)| !known.contains(guid))
        .map(|(idx, _)| messages[idx].clone())
        .collect();
    if unseen_messages.is_empty() {
        return 0;
    }
    let articles: Vec<db::NewArticle> = match spawn_blocking_parse(move || {
        unseen_messages
            .iter()
            .filter_map(|raw| newsletter::email_to_article(raw))
            .map(|p| p.article)
            .collect()
    })
    .await
    {
        Ok(articles) => articles,
        Err(e) => {
            log::warn!("newsletter parse task failed (feed {feed_id}): {e}");
            return 0;
        }
    };
    upsert_articles(
        db,
        feed_id,
        &articles,
        dedup,
        rules,
        "newsletter",
        post_effects,
    )
    .await
}

fn is_feed_url_stale(conn: &Connection, feed_id: i64, expected_url: &str) -> bool {
    db::feed_url_by_id(conn, feed_id)
        .ok()
        .flatten()
        .is_none_or(|current| current != expected_url)
}

async fn is_feed_url_stale_read(db: &DbPool, feed_id: i64, expected_url: &str) -> bool {
    let expected_url = expected_url.to_string();
    db.read(move |conn| is_feed_url_stale(conn, feed_id, &expected_url))
        .await
}

enum FreshFeedTx<T> {
    Committed(T),
    Stale,
    TxError,
}

async fn with_fresh_feed_tx<T, F>(
    db: &DbPool,
    feed_id: i64,
    expected_url: &str,
    warn_context: Option<&'static str>,
    f: F,
) -> FreshFeedTx<T>
where
    T: Send + 'static,
    F: FnOnce(&rusqlite::Transaction<'_>) -> T + Send + 'static,
{
    let expected_url = expected_url.to_string();
    db.write_mut(move |conn| {
        let tx = match conn.transaction() {
            Ok(tx) => tx,
            Err(e) => {
                if let Some(ctx) = warn_context {
                    log::warn!("{ctx} transaction start failed (feed {feed_id}): {e}");
                }
                return FreshFeedTx::TxError;
            }
        };
        if is_feed_url_stale(&tx, feed_id, &expected_url) {
            return FreshFeedTx::Stale;
        }
        let value = f(&tx);
        match tx.commit() {
            Ok(()) => FreshFeedTx::Committed(value),
            Err(e) => {
                if let Some(ctx) = warn_context {
                    log::warn!("{ctx} commit failed (feed {feed_id}): {e}");
                }
                FreshFeedTx::TxError
            }
        }
    })
    .await
}

/// Record `err_msg` (classified as `class`) on `feed_id` if its URL has not
/// changed since the fetch started. Returns `true` when the feed is stale and
/// the error was dropped.
async fn record_feed_error_if_fresh(
    db: &DbPool,
    feed_id: i64,
    expected_url: &str,
    err_msg: String,
    class: FeedErrorClass,
) -> bool {
    matches!(
        with_fresh_feed_tx(db, feed_id, expected_url, None, move |tx| {
            let _ = db::record_feed_failure(tx, feed_id, &err_msg, class);
        })
        .await,
        FreshFeedTx::Stale
    )
}

struct ParsedFeedCommit<'a> {
    feed_id: i64,
    expected_url: &'a str,
    permanent_redirect: Option<String>,
    parsed: parse::ParsedFeed,
    etag: Option<String>,
    last_modified: Option<String>,
    refined: SourceType,
    dedup: bool,
    rules: &'a Arc<[crate::models::Rule]>,
    chunk_warn: &'static str,
    final_warn: &'static str,
}

/// Pre-filter parsed podcast episodes under a read-only pool connection before
/// entering the write transaction: drops tombstoned episodes and already-stored
/// episodes whose podcast metadata columns cannot be backfilled, while keeping
/// unseen episodes and existing episodes with at least one backfillable `NULL`
/// metadata column.
async fn filter_podcast_articles_for_commit(
    db: &DbPool,
    feed_id: i64,
    articles: &mut Vec<db::NewArticle>,
) {
    if articles.is_empty() {
        return;
    }
    let candidate_guids: Vec<String> = articles.iter().map(|a| a.guid.clone()).collect();
    let known = match db
        .read(move |conn| db::inspect_known_or_tombstoned_guids(conn, feed_id, &candidate_guids))
        .await
    {
        Ok(map) => map,
        Err(e) => {
            log::warn!(
                "podcast refresh: failed to pre-filter known GUIDs (feed {feed_id}): {e}; falling back to upsert"
            );
            return;
        }
    };
    articles.retain(|article| match known.get(&article.guid) {
        None => true,
        Some(db::KnownGuidStatus::Tombstoned) => false,
        Some(db::KnownGuidStatus::Existing(flags)) => flags.needs_backfill(article),
    });
}

/// Commit a parsed feed in leading 64-article chunks followed by one final
/// coalesced metadata + remaining-articles transaction, aborting cleanly if
/// the feed's URL changes mid-commit. Returns the count of articles committed
/// before completion or stale abort.
async fn commit_parsed_feed_if_fresh(
    db: &DbPool,
    commit: ParsedFeedCommit<'_>,
    post_commit_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    // Keep the 64-article chunk limit for large feeds so one huge feed never
    // starves concurrent SQLite readers/writers. When unseen articles fit in
    // one chunk (<= 64, including 0), all article upserts + feed metadata +
    // fetch state + source-type refinement commit inside a single `write_mut`
    // transaction.
    let mut new_here = 0usize;
    let mut articles = commit.parsed.articles;
    while articles.len() > 64 {
        let tail = articles.split_off(64);
        let chunk = std::mem::replace(&mut articles, tail);
        let rules = Arc::clone(commit.rules);
        let feed_id = commit.feed_id;
        let dedup = commit.dedup;
        match with_fresh_feed_tx(
            db,
            feed_id,
            commit.expected_url,
            Some(commit.chunk_warn),
            move |tx| {
                let summary = db::upsert_articles_in_tx(
                    tx,
                    feed_id,
                    &chunk,
                    dedup,
                    &rules,
                    db::BatchErrorMode::BestEffort,
                )
                .unwrap_or_default();
                (summary.inserted, summary.post_effects)
            },
        )
        .await
        {
            FreshFeedTx::Committed((chunk_new, chunk_effects)) => {
                new_here += chunk_new;
                post_commit_effects.extend(chunk_effects);
            }
            // The chunks before the edit are already committed; report them
            // rather than claiming the feed produced nothing.
            FreshFeedTx::Stale => return new_here,
            FreshFeedTx::TxError => {}
        }
    }

    let rules = Arc::clone(commit.rules);
    let feed_id = commit.feed_id;
    let dedup = commit.dedup;
    let expected_url_for_redirect = commit.expected_url.to_string();
    let permanent_redirect = commit.permanent_redirect;
    let title = commit.parsed.title;
    let site_url = commit.parsed.site_url;
    let description = commit.parsed.description;
    let icon = commit.parsed.icon;
    let etag = commit.etag;
    let last_modified = commit.last_modified;
    let refined = commit.refined;
    if let FreshFeedTx::Committed((final_new, final_effects)) = with_fresh_feed_tx(
        db,
        feed_id,
        commit.expected_url,
        Some(commit.final_warn),
        move |tx| {
            if let Some(ref target) = permanent_redirect {
                let _ = db::update_feed_url_on_permanent_redirect(
                    tx,
                    feed_id,
                    &expected_url_for_redirect,
                    target,
                );
            }
            let summary = if articles.is_empty() {
                db::BatchUpsertSummary::default()
            } else {
                db::upsert_articles_in_tx(
                    tx,
                    feed_id,
                    &articles,
                    dedup,
                    &rules,
                    db::BatchErrorMode::BestEffort,
                )
                .unwrap_or_default()
            };
            let _ = db::update_feed_meta(
                tx,
                feed_id,
                title.as_deref(),
                site_url.as_deref(),
                description.as_deref(),
                icon.as_deref(),
            );
            let _ = db::set_feed_fetch_state(
                tx,
                feed_id,
                etag.as_deref(),
                last_modified.as_deref(),
                None,
            );
            let _ = db::refine_feed_source_type(tx, feed_id, refined);
            (summary.inserted, summary.post_effects)
        },
    )
    .await
    {
        new_here += final_new;
        post_commit_effects.extend(final_effects);
    }

    new_here
}

/// Refresh the sources selected by `scope`: fetch with bounded concurrency,
/// ingest new articles, poll newsletters, and run retention cleanup. Reports
/// progress through `on_event` and returns the new-article count.
///
/// UI-free and side-effect-light: it performs no cross-process locking (callers
/// serialize), no desktop notifications and no FreshRSS sync. `db` is the
/// shared async SQLite pool; `client` is a shared HTTP client (cheap to clone
/// per feed).
pub async fn refresh_core(
    db: &DbPool,
    client: &reqwest::Client,
    engine: Option<&EngineManager>,
    scripts_dir: Option<&Path>,
    scope: RefreshScope,
    mut on_event: impl FnMut(RefreshProgress),
) -> AppResult<RefreshSummary> {
    let (
        feeds,
        newsletters,
        parser_feeds,
        rsshub_feeds,
        html_selector_feeds,
        custom_script_feeds,
        custom_scripts_enabled,
        concurrency,
        dedup,
        rules,
        retention_due,
        maintenance_due,
        mut feed_http_options,
        net_timeout_sec,
        net_proxy,
    ) = db
        .read(move |conn| -> AppResult<_> {
            // One read snapshot for the feed sets, settings and rules: readers
            // run on separate connections, so without a transaction a
            // concurrent write could commit between these SELECTs.
            let tx = conn.unchecked_transaction()?;
            let conn = &tx;
            // The global default interval for feeds without a per-feed override.
            let global_min = db::get_setting(conn, "refresh_interval_min")
                .ok()
                .flatten()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|m| *m >= 5)
                .map(|m| m.min(db::REFRESH_OFF_MINUTES))
                .unwrap_or(30);
            let (
                feeds,
                newsletters,
                parser_feeds,
                rsshub_feeds,
                html_selector_feeds,
                custom_script_feeds,
            ) = match scope {
                RefreshScope::All => (
                    db::feeds_to_refresh(conn)?,
                    db::newsletter_sources_to_poll(conn).unwrap_or_default(),
                    db::parser_feeds_to_refresh(conn).unwrap_or_default(),
                    db::rsshub_feeds_to_refresh(conn).unwrap_or_default(),
                    db::html_selector_feeds_to_refresh(conn).unwrap_or_default(),
                    db::custom_script_feeds_to_refresh(conn).unwrap_or_default(),
                ),
                RefreshScope::Due => (
                    if global_min < db::REFRESH_OFF_MINUTES {
                        let candidates = db::feeds_due_for_refresh(
                            conn,
                            adaptive_refresh::MIN_ADAPTIVE_INTERVAL_MIN,
                        )?;
                        adaptive_refresh::filter_due_feeds(conn, candidates, global_min)?
                    } else {
                        db::feeds_due_for_refresh(conn, global_min)?
                    },
                    db::newsletter_sources_due_to_poll(conn, global_min).unwrap_or_default(),
                    db::parser_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                    db::rsshub_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                    db::html_selector_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                    db::custom_script_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                ),
                // The HTTP fetch set excludes newsletter / parser / rsshub / html_selector /
                // custom_script sources (`NOT IN NON_HTTP_SOURCE_TYPES` in the queries), so each
                // is polled by its own leg below instead.
                RefreshScope::Feed(id) => (
                    db::feeds_to_refresh_for_feed(conn, id)?,
                    db::newsletter_sources_for_feed(conn, id).unwrap_or_default(),
                    db::parser_feeds_for_feed(conn, id).unwrap_or_default(),
                    db::rsshub_feeds_for_feed(conn, id).unwrap_or_default(),
                    db::html_selector_feeds_for_feed(conn, id).unwrap_or_default(),
                    db::custom_script_feeds_for_feed(conn, id).unwrap_or_default(),
                ),
                RefreshScope::Folder(id) => (
                    db::feeds_to_refresh_in_folder(conn, id)?,
                    db::newsletter_sources_in_folder(conn, id).unwrap_or_default(),
                    db::parser_feeds_in_folder(conn, id).unwrap_or_default(),
                    db::rsshub_feeds_in_folder(conn, id).unwrap_or_default(),
                    db::html_selector_feeds_in_folder(conn, id).unwrap_or_default(),
                    db::custom_script_feeds_in_folder(conn, id).unwrap_or_default(),
                ),
            };
            let custom_scripts_enabled = custom_script::is_enabled(conn);
            let concurrency =
                db::setting_parsed::<i64>(conn, "net_concurrency", 6).clamp(1, 16) as usize;
            let dedup = db::setting_flag(conn, "dedup_enabled", false);
            let rules: Arc<[crate::models::Rule]> =
                db::active_rules(conn).unwrap_or_default().into();
            let retention_due = db::get_setting(conn, "retention_days")
                .ok()
                .flatten()
                .and_then(|v| v.parse::<i64>().ok())
                .is_some_and(|_| {
                    let now = chrono::Utc::now().timestamp();
                    let last_run = db::setting_parsed::<i64>(conn, "retention_last_run", 0);
                    now - last_run >= 86_400
                });
            let maintenance_due = global_min < db::REFRESH_OFF_MINUTES && {
                let now = chrono::Utc::now().timestamp();
                let last_run = db::setting_parsed::<i64>(conn, MAINTENANCE_LAST_RUN_KEY, 0);
                now.saturating_sub(last_run) >= global_min.saturating_mul(60)
            };
            let feed_http_options = db::load_feed_http_fetch_options_map(conn).unwrap_or_default();
            let net_timeout_sec = db::setting_parsed::<u64>(conn, "net_timeout_sec", 30);
            let net_proxy = db::get_setting(conn, "net_proxy")
                .ok()
                .flatten()
                .unwrap_or_else(|| "system".to_string());
            Ok((
                feeds,
                newsletters,
                parser_feeds,
                rsshub_feeds,
                html_selector_feeds,
                custom_script_feeds,
                custom_scripts_enabled,
                concurrency,
                dedup,
                rules,
                retention_due,
                maintenance_due,
                feed_http_options,
                net_timeout_sec,
                net_proxy,
            ))
        })
        .await?;

    // Due work outside the Xiaohongshu leg. An open Xiaohongshu circuit
    // breaker skips its whole leg; when that leg was the only thing due the
    // cycle did nothing, and the scheduler must still see an idle tick.
    let non_xhs_work_due = !feeds.is_empty()
        || !newsletters.is_empty()
        || !rsshub_feeds.is_empty()
        || !html_selector_feeds.is_empty()
        || !custom_script_feeds.is_empty()
        || parser_feeds.iter().any(|f| f.1 != parsers::XIAOHONGSHU);

    // Nothing due this cycle: emit a no-op Started/Finished and bow out before
    // the heavier tail. The manual refresh (scope All) always runs the pipeline.
    if scope == RefreshScope::Due
        && feeds.is_empty()
        && newsletters.is_empty()
        && parser_feeds.is_empty()
        && rsshub_feeds.is_empty()
        && html_selector_feeds.is_empty()
        && custom_script_feeds.is_empty()
    {
        on_event(RefreshProgress::Started { total: 0 });
        on_event(RefreshProgress::Finished { new_articles: 0 });
        return Ok(RefreshSummary {
            new_articles: 0,
            ran: false,
            maintenance_due,
            post_commit_effects: Vec::new(),
            retention_ran: false,
        });
    }

    on_event(RefreshProgress::Started { total: feeds.len() });

    let sem = Arc::new(Semaphore::new(concurrency));
    // The feed URL travels back out alongside the outcome — `refine_source_type`
    // needs it for the Mastodon `/@user.rss` pattern check below.
    let mut set: JoinSet<(i64, String, Outcome)> = JoinSet::new();
    let global_proxy: Arc<str> = Arc::from(net_proxy);
    for (id, url, etag, last_modified) in feeds {
        let client = client.clone();
        let sem = sem.clone();
        let http_options = feed_http_options.remove(&id);
        let global_proxy = global_proxy.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            let outcome = fetch_one(
                &client,
                &url,
                etag,
                last_modified,
                http_options,
                net_timeout_sec,
                &global_proxy,
            )
            .await;
            (id, url, outcome)
        });
    }

    let mut post_commit_effects: Vec<db::PostCommitRuleEffect> = Vec::new();
    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, feed_url, outcome)) = joined else {
            continue;
        };
        let mut new_here = 0usize;
        let mut error: Option<String> = None;

        // Edit-guard: a feed re-pointed while this fetch was in flight (the
        // edit-feed dialog) must not receive the old URL's outcome — every
        // write below keys on `feed_id` alone, so a stale result would
        // overwrite the new address's articles, metadata and revalidators
        // with the old document's. Re-verify `feeds.feed_url` atomically
        // inside the outcome's write transaction (with a cheap `db.read`
        // pre-check before materializing `Updated` feeds).
        match outcome {
            Outcome::NotModified { permanent_redirect } => {
                let expected_url = feed_url.clone();
                let _ = with_fresh_feed_tx(db, feed_id, &feed_url, None, move |tx| {
                    if let Some(ref target) = permanent_redirect {
                        let _ = db::update_feed_url_on_permanent_redirect(
                            tx,
                            feed_id,
                            &expected_url,
                            target,
                        );
                    }
                    let _ = db::touch_feed(tx, feed_id);
                })
                .await;
            }
            Outcome::Failed { class, message } => {
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    DiagnosticCategory::FeedFetch,
                    format!("Feed refresh failed: {message}"),
                    Some(&feed_url),
                    None,
                    Some(class.as_str()),
                    Vec::new(),
                    Some(feed_id),
                );
                if !record_feed_error_if_fresh(db, feed_id, &feed_url, message.clone(), class).await
                {
                    error = Some(message);
                }
            }
            Outcome::Updated {
                raw_feed,
                doc_url,
                permanent_redirect,
                etag,
                last_modified,
            } => {
                if !is_feed_url_stale_read(db, feed_id, &feed_url).await {
                    match try_materialize_unseen_feed(db, feed_id, *raw_feed).await {
                        Ok(parsed) => {
                            // Promote a still-generic `'rss'` feed to its real kind now that
                            // the parsed document reveals it (audio enclosures → podcast,
                            // `/@user.rss` → mastodon). Classified against the document's
                            // final address — the URL redirects and challenge hops landed
                            // at — not the address the fetch was launched from. A no-op for
                            // an already classified feed.
                            let refined =
                                parse::refine_source_type(SourceType::Rss, &parsed, &doc_url);
                            new_here = commit_parsed_feed_if_fresh(
                                db,
                                ParsedFeedCommit {
                                    feed_id,
                                    expected_url: &feed_url,
                                    permanent_redirect,
                                    parsed,
                                    etag,
                                    last_modified,
                                    refined,
                                    dedup,
                                    rules: &rules,
                                    chunk_warn: "rss chunk",
                                    final_warn: "rss feed",
                                },
                                &mut post_commit_effects,
                            )
                            .await;
                        }
                        Err(e) => {
                            record_fetch_failure(
                                DiagnosticLevel::Warn,
                                DiagnosticCategory::FeedFetch,
                                format!("Feed materialize failed: {e}"),
                                Some(&feed_url),
                                None,
                                Some(FeedErrorClass::ParseError.as_str()),
                                Vec::new(),
                                Some(feed_id),
                            );
                            if !record_feed_error_if_fresh(
                                db,
                                feed_id,
                                &feed_url,
                                e.clone(),
                                FeedErrorClass::ParseError,
                            )
                            .await
                            {
                                error = Some(e);
                            }
                        }
                    }
                }
            }
            Outcome::UpdatedParsed {
                parsed,
                doc_url,
                permanent_redirect,
                etag,
                last_modified,
            } => {
                if !is_feed_url_stale_read(db, feed_id, &feed_url).await {
                    let mut parsed = *parsed;
                    let refined = parse::refine_source_type(SourceType::Podcast, &parsed, &doc_url);
                    filter_podcast_articles_for_commit(db, feed_id, &mut parsed.articles).await;
                    new_here = commit_parsed_feed_if_fresh(
                        db,
                        ParsedFeedCommit {
                            feed_id,
                            expected_url: &feed_url,
                            permanent_redirect,
                            parsed,
                            etag,
                            last_modified,
                            refined,
                            dedup,
                            rules: &rules,
                            chunk_warn: "podcast chunk",
                            final_warn: "podcast feed",
                        },
                        &mut post_commit_effects,
                    )
                    .await;
                }
            }
        }

        total_new += new_here;
        on_event(RefreshProgress::FeedDone {
            feed_id,
            new_articles: new_here,
            error,
        });
    }

    // Newsletter sources: poll each configured IMAP mailbox and ingest any new
    // messages as articles, alongside the RSS refresh above.
    total_new += poll_newsletters(db, newsletters, dedup, &rules, &mut post_commit_effects).await;

    // Parser feeds: fetch each X / Xiaohongshu / Kuaishou timeline through the
    // built-in parser, same cadence as the RSS refresh above.
    let parser_poll = poll_parsers(
        db,
        client,
        engine,
        parser_feeds,
        dedup,
        &rules,
        &mut post_commit_effects,
    )
    .await;
    total_new += parser_poll.new_articles;
    // Only the Xiaohongshu leg was due and an open circuit breaker skipped it.
    let idle_by_breaker =
        scope == RefreshScope::Due && parser_poll.xhs_skipped_by_breaker && !non_xhs_work_due;

    // rsshub feeds: run each route through the bundled local engine, same
    // cadence as the RSS refresh above.
    total_new += poll_rsshub(
        db,
        engine,
        rsshub_feeds,
        concurrency,
        dedup,
        &rules,
        &mut post_commit_effects,
    )
    .await;

    // HTML selector feeds: fetch each web page with conditional GET, extract
    // items with its stored CSS selector recipe, and ingest new articles.
    total_new += poll_html_selectors(
        db,
        client,
        html_selector_feeds,
        concurrency,
        dedup,
        &rules,
        &mut post_commit_effects,
    )
    .await;

    // Custom script feeds: run each local script inside `scripts_dir` with
    // bounded concurrency and ingest parsed RSS/Atom/JSON Feed items.
    total_new += poll_custom_scripts(
        db,
        scripts_dir,
        custom_scripts_enabled,
        custom_script_feeds,
        concurrency,
        dedup,
        &rules,
        &mut post_commit_effects,
    )
    .await;

    // Retention: drop old read articles when a finite window is configured. The
    // DELETE scans the whole table, so throttle it to once per day rather than
    // running on every refresh cycle. Skip acquiring the writer lock altogether
    // when the initial read snapshot showed retention is unset or not yet due.
    let mut retention_ran = false;
    if retention_due {
        retention_ran = db
            .write(|conn| {
                let retention = db::get_setting(conn, "retention_days").ok().flatten();
                if let Some(days) = retention.and_then(|v| v.parse::<i64>().ok()) {
                    let now = chrono::Utc::now().timestamp();
                    let last_run = db::setting_parsed::<i64>(conn, "retention_last_run", 0);
                    if now - last_run >= 86_400 {
                        match db::cleanup_old_articles(conn, days) {
                            Ok(removed) => {
                                if removed > 0 {
                                    log::info!("retention: removed {removed} old articles");
                                }
                                let _ =
                                    db::set_setting(conn, "retention_last_run", &now.to_string());
                                return true;
                            }
                            Err(e) => log::warn!("retention cleanup failed: {e}"),
                        }
                    }
                }
                false
            })
            .await;
    }

    on_event(RefreshProgress::Finished {
        new_articles: total_new,
    });
    Ok(RefreshSummary {
        new_articles: total_new,
        ran: !idle_by_breaker,
        maintenance_due,
        post_commit_effects,
        retention_ran,
    })
}

/// Poll `html_selector` feeds concurrently using conditional GET (`ETag` and
/// `Last-Modified`), extracting articles with each feed's stored CSS selector
/// recipe. Per-feed network or selector failures are recorded in `fetch_error`
/// without aborting sibling feeds.
async fn poll_html_selectors(
    db: &DbPool,
    client: &reqwest::Client,
    feeds: Vec<db::HtmlSelectorFeedToRefresh>,
    concurrency: usize,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if feeds.is_empty() {
        return 0;
    }

    enum HtmlOutcome {
        NotModified,
        Updated {
            articles: Vec<db::NewArticle>,
            etag: Option<String>,
            last_modified: Option<String>,
        },
        Failed(String),
    }

    let sem = Arc::new(Semaphore::new(concurrency.max(1)));
    let mut set: JoinSet<(i64, HtmlSelectorRecipe, HtmlOutcome)> = JoinSet::new();

    for (feed_id, etag, last_modified, recipe) in feeds {
        let client = client.clone();
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            let outcome = match fetch::conditional_get(
                &client,
                &recipe.target_url,
                etag.as_deref(),
                last_modified.as_deref(),
            )
            .await
            {
                Ok(fetch::Fetched::NotModified { .. }) => HtmlOutcome::NotModified,
                Ok(fetch::Fetched::Body {
                    bytes,
                    doc_url,
                    etag,
                    last_modified,
                    ..
                }) => {
                    let recipe_for_parse = recipe.clone();
                    match spawn_blocking_parse(move || {
                        let html = fetch::decode_html(&bytes, None);
                        html_selector::extract_articles(&html, &doc_url, &recipe_for_parse)
                    })
                    .await
                    {
                        Ok(Ok(extracted)) if extracted.articles.is_empty() => {
                            HtmlOutcome::Failed("htmlNoItemsMatched".to_string())
                        }
                        Ok(Ok(extracted)) => HtmlOutcome::Updated {
                            articles: extracted.articles,
                            etag,
                            last_modified,
                        },
                        Ok(Err(e)) => HtmlOutcome::Failed(e.to_string()),
                        Err(e) => {
                            HtmlOutcome::Failed(format!("html_selector parse task failed: {e}"))
                        }
                    }
                }
                Err(e) => HtmlOutcome::Failed(e.to_string()),
            };
            (feed_id, recipe, outcome)
        });
    }

    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, recipe, outcome)) = joined else {
            continue;
        };

        // Guard against a recipe edited or feed deleted while this fetch was in flight.
        let recipe_for_check = recipe.clone();
        let stale = db
            .read(move |conn| {
                db::get_html_selector_recipe(conn, feed_id)
                    .ok()
                    .flatten()
                    .is_none_or(|current| current != recipe_for_check)
            })
            .await;
        if stale {
            continue;
        }

        match outcome {
            HtmlOutcome::NotModified => {
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            HtmlOutcome::Failed(err_msg) => {
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    DiagnosticCategory::FeedFetch,
                    format!("html_selector poll failed: {err_msg}"),
                    Some(&recipe.target_url),
                    None,
                    Some(FeedErrorClass::ParseError.as_str()),
                    Vec::new(),
                    Some(feed_id),
                );
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &err_msg);
                })
                .await;
            }
            HtmlOutcome::Updated {
                articles,
                etag,
                last_modified,
            } => {
                let candidate_guids: Vec<String> =
                    articles.iter().map(|a| a.guid.clone()).collect();
                let known = if candidate_guids.is_empty() {
                    std::collections::HashSet::new()
                } else {
                    db.read(move |conn| {
                        db::filter_known_or_tombstoned_guids(conn, feed_id, &candidate_guids)
                            .unwrap_or_default()
                    })
                    .await
                };
                let unseen: Vec<db::NewArticle> = articles
                    .into_iter()
                    .filter(|a| !known.contains(&a.guid))
                    .collect();
                total_new += upsert_articles(
                    db,
                    feed_id,
                    &unseen,
                    dedup,
                    rules,
                    "html_selector",
                    post_effects,
                )
                .await;
                db.write(move |conn| {
                    let _ = db::set_feed_fetch_state(
                        conn,
                        feed_id,
                        etag.as_deref(),
                        last_modified.as_deref(),
                        None,
                    );
                })
                .await;
            }
        }
    }
    total_new
}

/// Poll `custom_script` feeds concurrently inside `scripts_dir`.
///
/// Never executes any script when `custom_scripts_enabled` is `false`. Per-feed
/// execution, timeout, or feed-parsing failures are recorded in `fetch_error`
/// without aborting sibling feeds.
#[allow(clippy::too_many_arguments)]
async fn poll_custom_scripts(
    db: &DbPool,
    scripts_dir: Option<&Path>,
    custom_scripts_enabled: bool,
    feeds: Vec<db::CustomScriptFeedToRefresh>,
    concurrency: usize,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if feeds.is_empty() {
        return 0;
    }

    if !custom_scripts_enabled {
        for (feed_id, _) in feeds {
            db.write(move |conn| {
                let _ = db::set_feed_error(conn, feed_id, "customScriptsDisabled");
            })
            .await;
        }
        return 0;
    }

    let Some(scripts_dir) = scripts_dir else {
        for (feed_id, _) in feeds {
            db.write(move |conn| {
                let _ = db::set_feed_error(conn, feed_id, "customScriptNotFound");
            })
            .await;
        }
        return 0;
    };

    enum ScriptOutcome {
        Parsed(Box<parse::RawParsedFeed>),
        Failed(String),
    }

    let sem = Arc::new(Semaphore::new(concurrency.max(1)));
    let scripts_dir = scripts_dir.to_path_buf();
    let mut set: JoinSet<(i64, CustomScriptConfig, ScriptOutcome)> = JoinSet::new();

    for (feed_id, config) in feeds {
        let sem = sem.clone();
        let dir = scripts_dir.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            let feed_url = custom_script::feed_url_for_config(&config);
            let outcome = match custom_script::execute_script(&dir, &config).await {
                Ok(stdout) => {
                    match spawn_blocking_parse(move || parse::parse_feed_raw(&stdout, &feed_url))
                        .await
                    {
                        Ok(Ok(raw)) => ScriptOutcome::Parsed(Box::new(raw)),
                        Ok(Err(e)) => ScriptOutcome::Failed(e.to_string()),
                        Err(e) => {
                            ScriptOutcome::Failed(format!("custom_script parse task failed: {e}"))
                        }
                    }
                }
                Err(e) => ScriptOutcome::Failed(e.to_string()),
            };
            (feed_id, config, outcome)
        });
    }

    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, config, outcome)) = joined else {
            continue;
        };

        // Guard against a config edited or feed deleted while this script was running.
        let config_for_check = config.clone();
        let stale = db
            .read(move |conn| {
                db::get_custom_script_config(conn, feed_id)
                    .ok()
                    .flatten()
                    .is_none_or(|current| current != config_for_check)
            })
            .await;
        if stale {
            continue;
        }

        match outcome {
            ScriptOutcome::Failed(err_msg) => {
                let truncated = custom_script::truncate_stderr(
                    err_msg.as_bytes(),
                    custom_script::MAX_STDERR_BYTES,
                );
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    DiagnosticCategory::FeedFetch,
                    format!("custom_script poll failed: {truncated}"),
                    None,
                    None,
                    Some(FeedErrorClass::ParseError.as_str()),
                    Vec::new(),
                    Some(feed_id),
                );
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &truncated);
                })
                .await;
            }
            ScriptOutcome::Parsed(raw) => {
                let candidate_guids = raw.candidate_guids();
                let known = if candidate_guids.is_empty() {
                    std::collections::HashSet::new()
                } else {
                    db.read(move |conn| {
                        db::filter_known_or_tombstoned_guids(conn, feed_id, &candidate_guids)
                            .unwrap_or_default()
                    })
                    .await
                };
                let parsed = match spawn_blocking_parse(move || (*raw).materialize(&known)).await {
                    Ok(parsed) => parsed,
                    Err(e) => {
                        let msg = format!("custom_script materialize task failed: {e}");
                        db.write(move |conn| {
                            let _ = db::set_feed_error(conn, feed_id, &msg);
                        })
                        .await;
                        continue;
                    }
                };
                total_new += upsert_articles(
                    db,
                    feed_id,
                    &parsed.articles,
                    dedup,
                    rules,
                    "custom_script",
                    post_effects,
                )
                .await;
                db.write(move |conn| {
                    let _ = db::set_feed_fetch_state(conn, feed_id, None, None, None);
                })
                .await;
            }
        }
    }
    total_new
}

/// Poll every configured email-newsletter source over IMAP and ingest any new
/// messages as articles. Runs as part of [`refresh_core`] so newsletters
/// refresh on the same cadence as RSS feeds. Returns the new-article count.
///
/// A failure for one mailbox (bad credentials, server down) is recorded as the
/// feed's `fetch_error` and does not abort the others.
async fn poll_newsletters(
    db: &DbPool,
    sources: Vec<(i64, newsletter::NewsletterConfig)>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if sources.is_empty() {
        return 0;
    }

    // Poll the mailboxes concurrently — each IMAP fetch is slow and fully
    // independent. Bounded by a semaphore so a user with many newsletters does
    // not open dozens of TLS connections at once.
    let sem = Arc::new(Semaphore::new(4));
    let mut set: JoinSet<MailboxPoll> = JoinSet::new();
    for (feed_id, cfg) in sources {
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            // `imap` is a blocking crate with no per-operation timeout: a server
            // that completes the handshake but stalls mid-command would block
            // forever. Bound the whole fetch with a wall-clock timeout so a hung
            // mailbox degrades to a per-feed error instead of wedging the run.
            //
            // Caveat: `timeout` only abandons the `JoinHandle`; the
            // `spawn_blocking` thread keeps running until its socket read
            // unblocks. A truly cancellable poll needs a socket read-timeout,
            // but the pinned `imap` alpha exposes no public accessor for the
            // session's stream (its `SetReadTimeout` is crate-internal), so that
            // would mean hand-rolling the rustls handshake. Tracked as a
            // follow-up; acceptable here because a permanently-stalling mailbox
            // is a rare, user-fixable misconfiguration.
            let fetched = match tokio::time::timeout(
                Duration::from_secs(NEWSLETTER_POLL_TIMEOUT_SECS),
                tokio::task::spawn_blocking(move || newsletter::fetch_recent(&cfg, 50)),
            )
            .await
            {
                Ok(joined) => joined
                    .map_err(|e| e.to_string())
                    .and_then(|r| r.map_err(|e| e.to_string())),
                Err(_) => Err(format!(
                    "IMAP poll timed out after {NEWSLETTER_POLL_TIMEOUT_SECS}s"
                )),
            };
            (feed_id, fetched)
        });
    }

    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, fetched)) = joined else {
            continue;
        };
        match fetched {
            Ok(messages) => {
                total_new +=
                    ingest_newsletter_messages(db, feed_id, &messages, dedup, rules, post_effects)
                        .await;
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            Err(e) => {
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    DiagnosticCategory::FeedFetch,
                    format!("newsletter poll failed: {e}"),
                    None,
                    None,
                    Some(FeedErrorClass::NetworkError.as_str()),
                    Vec::new(),
                    Some(feed_id),
                );
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &e);
                })
                .await;
            }
        }
    }
    total_new
}

/// Fetch every parser feed through its built-in parser and ingest the
/// results as articles. Runs as part of [`refresh_core`] so parser timelines
/// refresh on the same cadence as RSS feeds. Returns the new-article count.
///
/// Feeds are grouped by `source_type` and handed to their parser's poll
/// function, each gated by its own enabled toggle and credential model. All
/// parsers poll strictly serially with a jittered pace between feeds — the
/// upstream sites rate-limit and fingerprint traffic, so concurrency would
/// trade a little speed for captchas and bans. One feed's failure (expired
/// cookie, one account gone) is recorded as that feed's `fetch_error` and
/// does not abort the others.
/// Outcome of one pass over every parser's feeds.
#[derive(Debug, Clone, Copy, Default)]
struct ParserPollOutcome {
    new_articles: usize,
    /// The Xiaohongshu circuit breaker skipped its whole leg without polling
    /// anything (see [`XhsPollOutcome::skipped_by_breaker`]).
    xhs_skipped_by_breaker: bool,
}

async fn poll_parsers(
    db: &DbPool,
    client: &reqwest::Client,
    engine: Option<&EngineManager>,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> ParserPollOutcome {
    if feeds.is_empty() {
        return ParserPollOutcome::default();
    }

    // Group by owning parser. The feeds table is the single source of truth:
    // whatever `source_type` says decides the parser, so a parser can be
    // disabled while other parsers keep refreshing.
    let mut by_x: Vec<db::ParserFeed> = Vec::new();
    let mut by_xiaohongshu: Vec<db::ParserFeed> = Vec::new();
    let mut by_kuaishou: Vec<db::ParserFeed> = Vec::new();
    for feed in feeds {
        match feed.1.as_str() {
            parsers::X => by_x.push(feed),
            parsers::XIAOHONGSHU => by_xiaohongshu.push(feed),
            parsers::KUAISHOU => by_kuaishou.push(feed),
            other => {
                log::warn!("poll_parsers: unknown parser source_type '{other}'");
            }
        }
    }

    let mut outcome = ParserPollOutcome::default();
    if !by_x.is_empty() {
        outcome.new_articles += poll_x_feeds(db, client, by_x, dedup, rules, post_effects).await;
    }
    if !by_xiaohongshu.is_empty() {
        let xhs =
            poll_xiaohongshu_feeds(db, engine, by_xiaohongshu, dedup, rules, post_effects).await;
        outcome.new_articles += xhs.new_articles;
        outcome.xhs_skipped_by_breaker = xhs.skipped_by_breaker;
    }
    // The kuaishou leg needs the dedicated parser client: the shared feed
    // client runs a cookie jar that would overwrite its explicitly-built
    // Cookie headers, and follows redirects its flows must inspect instead.
    if !by_kuaishou.is_empty() {
        let parser_client = db.read(fetch::build_parser_client).await;
        outcome.new_articles +=
            poll_kuaishou_feeds(db, &parser_client, by_kuaishou, dedup, rules, post_effects).await;
    }
    outcome
}

fn should_migrate_x_feed_title(stored_title: &str, handle: &str) -> bool {
    let trimmed = stored_title.trim();
    let stripped = trimmed.strip_prefix('@').unwrap_or(trimmed);
    stripped.eq_ignore_ascii_case(handle)
}

/// Migrate an existing X feed whose title is still its handle (or `@handle`)
/// to the author's non-empty display name, respecting manual renames.
fn migrate_x_feed_title_if_needed(
    conn: &Connection,
    feed_id: i64,
    handle: &str,
    display_name: &str,
) {
    let display_name = display_name.trim();
    if display_name.is_empty() {
        return;
    }
    if let Ok(Some(feed)) = db::feed_by_id(conn, feed_id) {
        if should_migrate_x_feed_title(&feed.title, handle) {
            let _ = db::update_feed_meta(conn, feed_id, Some(display_name), None, None, None);
        }
    }
}

/// Commit a page of fetched X tweets for `feed_id`.
///
/// Pre-queries existing and tombstoned GUIDs under `db.read` before entering
/// the write transaction so already-stored tweets skip `upsert_article_*` and
/// go straight to `refresh_parser_article_*`, tombstoned tweets are skipped
/// completely, and only unseen tweets run `upsert_article_*`.
///
/// Known GUIDs are **not** filtered out here. `refresh_parser_article_*` is a
/// real content refresh of an existing row: its `UPDATE articles SET title,
/// summary, content_html, body_text, image_url, published_at, url …` in
/// `refresh_parser_article_with_status_inner` rewrites a timeline stub into the
/// full article once the detail fetch lands and backfills a missing permalink.
/// So every stored tweet still goes through that refresh path, exactly like
/// `origin/main`'s per-article upsert-then-refresh loop. The podcast
/// `ArticlePodcastNullFlags::needs_backfill` gate that drops unchanged episodes
/// must not be applied here: X tweets leave every podcast column `NULL`, so it
/// would report "nothing to backfill" and stop refreshing tweets forever.
async fn commit_x_parser_tweets(
    db: &DbPool,
    feed_id: i64,
    handle: &str,
    display_name: &str,
    tweet_articles: Vec<(db::NewArticle, bool, String)>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
) -> (usize, Vec<String>, Vec<db::PostCommitRuleEffect>) {
    let candidate_guids: Vec<String> = tweet_articles
        .iter()
        .map(|(article, _, _)| article.guid.clone())
        .collect();
    let known = if candidate_guids.is_empty() {
        std::collections::HashMap::new()
    } else {
        match db
            .read(move |conn| {
                db::inspect_known_or_tombstoned_guids(conn, feed_id, &candidate_guids)
            })
            .await
        {
            Ok(map) => map,
            Err(e) => {
                log::warn!(
                    "x parser: failed to pre-filter known GUIDs (feed {feed_id}): {e}; falling back to upsert"
                );
                std::collections::HashMap::new()
            }
        }
    };

    let handle_for_tx = handle.to_string();
    let display_name_for_tx = display_name.to_string();
    let rules_for_tx = Arc::clone(rules);
    db.write(
        move |conn| -> (usize, Vec<String>, Vec<db::PostCommitRuleEffect>) {
            let all_enriched = || -> Vec<String> {
                tweet_articles
                    .iter()
                    .filter(|(_, is_article, _)| *is_article)
                    .map(|(_, _, tweet_id)| tweet_id.clone())
                    .collect()
            };

            let refresh_existing = |tx: &Connection,
                                    matcher: Option<&crate::topics::TopicBatchMatcher>,
                                    article: &db::NewArticle|
             -> bool {
                let refresh_res = match matcher {
                    Some(m) => db::refresh_parser_article_with_status_and_matcher(
                        tx,
                        feed_id,
                        article,
                        &rules_for_tx,
                        m,
                    ),
                    None => {
                        db::refresh_parser_article_with_status(tx, feed_id, article, &rules_for_tx)
                    }
                };
                match refresh_res {
                    Ok(db::ParserRefreshOutcome::Updated | db::ParserRefreshOutcome::Unchanged) => {
                        true
                    }
                    Ok(db::ParserRefreshOutcome::NotFound) => false,
                    Err(e) => {
                        log::warn!(
                        "x parser: refresh_parser_article failed (feed {feed_id}, guid {}): {e}",
                        article.guid
                    );
                        false
                    }
                }
            };

            match conn.unchecked_transaction() {
                Ok(tx) => {
                    migrate_x_feed_title_if_needed(
                        &tx,
                        feed_id,
                        &handle_for_tx,
                        &display_name_for_tx,
                    );
                    let matcher = match crate::topics::TopicBatchMatcher::load(&tx) {
                        Ok(m) => Some(m),
                        Err(e) => {
                            log::warn!("x parser: topic matcher load failed (feed {feed_id}): {e}");
                            None
                        }
                    };
                    let mut feed_new = 0usize;
                    let mut feed_effects: Vec<db::PostCommitRuleEffect> = Vec::new();
                    let mut failed_enriched: Vec<String> = Vec::new();
                    for (article, is_article, tweet_id) in &tweet_articles {
                        match known.get(&article.guid) {
                            Some(db::KnownGuidStatus::Tombstoned) => {
                                // Tombstoned tweets stay deleted; skip both upsert and refresh.
                                continue;
                            }
                            Some(db::KnownGuidStatus::Existing(_)) => {
                                // Re-render rows that already existed without hitting the
                                // duplicate upsert path.
                                let write_ok = refresh_existing(&tx, matcher.as_ref(), article);
                                if !write_ok && *is_article {
                                    failed_enriched.push(tweet_id.clone());
                                }
                                continue;
                            }
                            None => {}
                        }

                        let mut write_ok = false;
                        let upsert_res = match matcher.as_ref() {
                            Some(m) => db::upsert_article_with_matcher_collecting(
                                &tx,
                                feed_id,
                                article,
                                dedup,
                                &rules_for_tx,
                                m,
                            ),
                            None => db::upsert_article_collecting(
                                &tx,
                                feed_id,
                                article,
                                dedup,
                                &rules_for_tx,
                            ),
                        };
                        match upsert_res {
                            Ok((true, post_effect)) => {
                                feed_new += 1;
                                write_ok = true;
                                if let Some(effect) = post_effect {
                                    feed_effects.push(effect);
                                }
                            }
                            Ok((false, post_effect)) => {
                                if let Some(effect) = post_effect {
                                    feed_effects.push(effect);
                                }
                                write_ok = refresh_existing(&tx, matcher.as_ref(), article);
                            }
                            Err(e) => {
                                log::warn!(
                                    "x parser: upsert failed (feed {feed_id}, guid {}): {e}",
                                    article.guid
                                );
                            }
                        }
                        // If inserting or updating an enriched article failed, drop
                        // its mark before `state.save` so the next cycle can retry.
                        if !write_ok && *is_article {
                            failed_enriched.push(tweet_id.clone());
                        }
                    }
                    let _ = db::touch_feed(&tx, feed_id);
                    match tx.commit() {
                        Ok(()) => (feed_new, failed_enriched, feed_effects),
                        Err(e) => {
                            log::warn!("x parser: batch commit failed (feed {feed_id}): {e}");
                            (0, all_enriched(), Vec::new())
                        }
                    }
                }
                Err(e) => {
                    log::warn!("x parser: batch transaction start failed (feed {feed_id}): {e}");
                    (0, all_enriched(), Vec::new())
                }
            }
        },
    )
    .await
}

/// The X (Twitter) leg: fetch each feed's timeline page through the X parser
/// and ingest the tweets. Credentials are per-login-session and shared
/// across feeds; the enabled toggle gates the whole leg.
async fn poll_x_feeds(
    db: &DbPool,
    client: &reqwest::Client,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    // The enabled toggle gates the whole leg: disabling the parser stops new
    // subscriptions AND puts existing feeds to sleep (no more x.com traffic)
    // until it is re-enabled. Checked here rather than filtered in the query
    // so the toggle is one settings read, not a join per scope.
    //
    // Read enabled, credentials, and state under one snapshot so a concurrent
    // settings save cannot expose `enabled == true` with cleared credentials.
    let Some((credentials, state)) = db
        .read(|conn| {
            let tx = conn.unchecked_transaction().ok();
            let conn = tx.as_deref().unwrap_or(conn);
            if !parsers::parser_enabled(conn, parsers::X) {
                return None;
            }
            let credentials = parsers::x_credentials(conn);
            let state = credentials.as_ref().map(|_| x::XState::load(conn));
            Some((credentials, state))
        })
        .await
    else {
        return 0;
    };

    // Credentials and the caches are per-login-session, shared across feeds:
    // read them once, save once.
    let (Some((auth_token, ct0)), Some(mut state)) = (credentials, state) else {
        // Enabled parser feeds without cookies can only error — say so per
        // feed so the sidebar tooltip shows the actionable reason.
        let feed_ids: Vec<i64> = feeds.iter().map(|(id, _, _)| *id).collect();
        db.write(move |conn| {
            for feed_id in feed_ids {
                let _ = db::set_feed_error(conn, feed_id, parsers::x::CODE_AUTH_REQUIRED);
            }
        })
        .await;
        return 0;
    };

    let mut total_new = 0usize;
    for (index, (feed_id, _, feed_url)) in feeds.iter().enumerate() {
        let feed_id = *feed_id;
        if index > 0 {
            tokio::time::sleep(Duration::from_millis(x::HANDLE_THROTTLE_MS)).await;
        }
        let handle = match x::handle_from_feed_url(feed_url) {
            Some(h) => h,
            None => {
                log::warn!("x parser: feed {feed_id} has a malformed URL: {feed_url}");
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, "malformed X feed URL");
                })
                .await;
                continue;
            }
        };
        match x::fetch_user_tweets(client, &auth_token, &ct0, &handle, &mut state).await {
            Ok(page) => {
                let tweet_articles: Vec<(db::NewArticle, bool, String)> = page
                    .tweets
                    .iter()
                    .map(|tweet| {
                        (
                            x::tweet_to_article(tweet),
                            tweet.is_article,
                            tweet.id.clone(),
                        )
                    })
                    .collect();
                let (feed_new, to_unmark, feed_effects) = commit_x_parser_tweets(
                    db,
                    feed_id,
                    &handle,
                    &page.profile.display_name,
                    tweet_articles,
                    dedup,
                    rules,
                )
                .await;
                total_new += feed_new;
                post_effects.extend(feed_effects);
                for tweet_id in to_unmark {
                    state.unmark_enriched(&handle, &tweet_id);
                }
            }
            Err(e) => {
                log::warn!("x parser: timeline fetch failed for @{handle}: {e}");
                // Store the coded key when the failure has one so the sidebar
                // tooltip can localize; fall back to the raw text otherwise.
                let message = e.code().map(String::from).unwrap_or_else(|| e.to_string());
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &message);
                })
                .await;
            }
        }
    }
    db.write(move |conn| {
        state.save(conn);
    })
    .await;
    total_new
}

/// Outcome of one Xiaohongshu poll cycle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct XhsPollOutcome {
    /// Number of newly inserted articles.
    pub new_articles: usize,
    /// The platform circuit breaker skipped the whole cycle without polling
    /// anything: a refresh that had nothing else due was effectively idle.
    pub skipped_by_breaker: bool,
}

/// What a poll cycle may do with respect to the platform circuit breaker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum XhsCyclePlan {
    /// Breaker closed: poll every feed.
    Poll,
    /// Breaker open and its cooldown elapsed: poll exactly one feed as a
    /// half-open probe. A clean probe closes the breaker; a failed one backs
    /// off exponentially.
    Probe,
    /// Breaker open and still cooling down: poll nothing.
    Skip,
}

fn plan_xhs_cycle(
    state: &xiaohongshu::XhsState,
    now: chrono::DateTime<chrono::Utc>,
) -> XhsCyclePlan {
    if !state.is_circuit_open() {
        XhsCyclePlan::Poll
    } else if state.circuit_probe_due(now) {
        XhsCyclePlan::Probe
    } else {
        XhsCyclePlan::Skip
    }
}

/// The Xiaohongshu leg: fetch each feed's SSR profile page and ingest the
/// note cards. Works anonymously; a configured cookie additionally unlocks
/// note-detail fetches for new notes (full text, media), throttled and
/// capped per cycle with a pending queue carrying the rest to the next run.
///
/// Per feed, the pending backlog from earlier cycles is retried *before* the
/// fresh profile page is processed, and both phases share one budget — a
/// detail failed this cycle must not be re-attempted seconds later by the
/// retry phase of the same cycle.
async fn poll_xiaohongshu_feeds(
    db: &DbPool,
    engine: Option<&EngineManager>,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> XhsPollOutcome {
    let Some((cookie, fetch_details, max_details, proxy_mode, mut state)) = db
        .read(|conn| {
            let tx = conn.unchecked_transaction().ok();
            let conn = tx.as_deref().unwrap_or(conn);
            let settings = parsers::load_settings(conn);
            if !settings.xiaohongshu.enabled {
                return None;
            }
            let cookie = settings
                .xiaohongshu
                .cookie
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(String::from);
            let proxy_setting = db::get_setting(conn, "net_proxy").ok().flatten();
            Some((
                cookie,
                settings.xiaohongshu.effective_fetch_details(),
                settings.xiaohongshu.effective_max_details_per_refresh(),
                crate::bun_runtime::EngineProxyMode::from_setting(proxy_setting.as_deref()),
                xiaohongshu::XhsState::load(conn),
            ))
        })
        .await
    else {
        return XhsPollOutcome::default();
    };

    // Platform-level circuit breaker: when tripped by risk control or invalid
    // auth, polling pauses. After a cooldown exactly one feed is polled as a
    // half-open probe — a clean probe closes the breaker, a failed one backs
    // off — so nothing shipped has to remember to reset it.
    let mut plan = plan_xhs_cycle(&state, chrono::Utc::now());
    if plan == XhsCyclePlan::Skip {
        log::info!(
            "xiaohongshu parser: circuit breaker is open; skipping background poll for {} feed(s)",
            feeds.len()
        );
        return XhsPollOutcome {
            new_articles: 0,
            skipped_by_breaker: true,
        };
    }
    // A probe polls one feed; `limit` grows to every feed again the moment
    // the probe closes the breaker.
    let started_as_probe = plan == XhsCyclePlan::Probe;
    let mut limit = feeds.len();
    if started_as_probe {
        state.begin_circuit_probe(chrono::Utc::now());
        limit = 1;
        log::info!("xiaohongshu parser: circuit breaker half-open; probing one feed");
    }

    let browser_runtime = engine.and_then(EngineManager::browser_runtime_paths);
    if browser_runtime.is_none() {
        // Without the browser runtime no request can be made. Say so on every
        // feed right away: no throttle sleep under the refresh lock, and no
        // per-feed backoff toward auto-pause for something waiting cannot fix.
        let feed_ids: Vec<i64> = feeds
            .iter()
            .filter(|(_, _, feed_url)| xiaohongshu::profile_id_from_feed_url(feed_url).is_some())
            .map(|(feed_id, _, _)| *feed_id)
            .collect();
        db.write(move |conn| {
            for feed_id in feed_ids {
                let _ = db::set_feed_error_without_backoff(
                    conn,
                    feed_id,
                    xiaohongshu::CODE_BROWSER_RUNTIME_MISSING,
                    crate::models::FeedErrorClass::ParseError,
                );
            }
        })
        .await;
        return XhsPollOutcome::default();
    }
    let mut tripped_this_run: Option<xiaohongshu::XhsCircuitBreaker> = None;
    let mut total_new = 0usize;

    for (index, (feed_id, _, feed_url)) in feeds.iter().enumerate() {
        if index >= limit {
            break;
        }
        let feed_id = *feed_id;
        if index > 0 {
            tokio::time::sleep(Duration::from_millis(xiaohongshu::xhs_jittered_delay_ms(
                xiaohongshu::FEED_THROTTLE_MS,
            )))
            .await;
        }
        let Some(profile_id) = xiaohongshu::profile_id_from_feed_url(feed_url) else {
            log::warn!("xiaohongshu parser: feed {feed_id} has a malformed URL: {feed_url}");
            db.write(move |conn| {
                let _ = db::set_feed_error(conn, feed_id, "malformed xiaohongshu feed URL");
            })
            .await;
            continue;
        };

        // ── pending retry phase (earlier cycles' backlog, cookie + detail mode) ──
        let mut retried: Vec<db::NewArticle> = Vec::new();
        let mut detail_attempts = 0usize;
        if fetch_details && max_details > 0 && cookie.is_some() {
            let taken = state.take(feed_id, max_details);
            for (pos, pending) in taken.iter().enumerate() {
                let Some(token) = pending.xsec_token.as_deref() else {
                    continue;
                };
                detail_attempts += 1;
                xiaohongshu::pace_details().await;
                match xiaohongshu::fetch_note_detail_with_browser(
                    browser_runtime.as_ref(),
                    &pending.note_id,
                    token,
                    cookie.as_deref().unwrap_or_default(),
                    &proxy_mode,
                )
                .await
                {
                    Ok(parsed) => {
                        let note = xiaohongshu::XhsNote {
                            note_id: Some(pending.note_id.clone()),
                            xsec_token: pending.xsec_token.clone(),
                            title: parsed.title.clone().unwrap_or_default(),
                            kind: parsed.kind.clone(),
                            time_ms: parsed.time_ms,
                            cover: parsed.images.first().cloned(),
                            author: None,
                            liked_count: None,
                        };
                        retried.push(xiaohongshu::note_to_article(
                            &profile_id,
                            feed_url,
                            &note,
                            Some(&parsed),
                            Some(&pending.guid),
                        ));
                    }
                    Err(e) => {
                        log::warn!(
                            "xiaohongshu parser: pending detail retry failed ({}): {e}",
                            pending.note_id
                        );
                        let risk = e.is_risk_control();
                        if risk {
                            let code = e.code().unwrap_or(xiaohongshu::CODE_BLOCKED);
                            state.trip_circuit_breaker(code, e.to_string());
                            tripped_this_run = state.circuit_breaker.clone();
                            let message = code.to_string();
                            db.write(move |conn| {
                                // A trip is the platform breaker's business:
                                // shown on the feed, never counted as
                                // per-feed backoff or toward auto-pause.
                                let _ = db::set_feed_error_without_backoff(
                                    conn,
                                    feed_id,
                                    &message,
                                    crate::models::FeedErrorClass::RateLimited,
                                );
                            })
                            .await;
                        }
                        // The failed entry stays pending — and on a trip so
                        // does every entry taken together with it.
                        let undone: &[xiaohongshu::XhsPendingNote] = if risk {
                            &taken[pos..]
                        } else {
                            std::slice::from_ref(pending)
                        };
                        for note in undone {
                            state.enqueue(feed_id, note.clone());
                        }
                        if risk {
                            break;
                        }
                    }
                }
            }
        }
        if !retried.is_empty() {
            upsert_articles(
                db,
                feed_id,
                &retried,
                dedup,
                rules,
                "xiaohongshu",
                post_effects,
            )
            .await;
            let rules_for_tx = Arc::clone(rules);
            db.write(move |conn| {
                if let Err(e) =
                    db::refresh_parser_articles_batch(conn, feed_id, &retried, &rules_for_tx, false)
                {
                    log::warn!(
                        "xiaohongshu parser: retry batch refresh failed (feed {feed_id}): {e}"
                    );
                }
            })
            .await;
        }
        if tripped_this_run.is_some() {
            break;
        }

        // ── fresh profile page phase ─────────────────────────────────────
        match xiaohongshu::fetch_user_notes_with_browser(
            browser_runtime.as_ref(),
            &profile_id,
            cookie.as_deref(),
            &proxy_mode,
        )
        .await
        {
            Ok(page) => {
                let profile_url = feed_url.clone();
                let known = existing_guids(db, feed_id, &profile_id, &page.notes).await;
                let mut articles: Vec<db::NewArticle> = Vec::with_capacity(page.notes.len());
                let mut fresh: Vec<db::NewArticle> = Vec::new();
                let mut details_used = detail_attempts;
                for note in &page.notes {
                    let guid = xiaohongshu::note_guid(&profile_id, note);
                    let is_new = !known.contains(&guid);
                    let detail = if tripped_this_run.is_none()
                        && xiaohongshu::detail_fetch_allowed(note, cookie.as_deref(), fetch_details)
                        && is_new
                        && details_used < max_details
                    {
                        details_used += 1;
                        xiaohongshu::pace_details().await;
                        match xiaohongshu::fetch_note_detail_with_browser(
                            browser_runtime.as_ref(),
                            note.note_id.as_deref().unwrap_or_default(),
                            note.xsec_token.as_deref().unwrap_or_default(),
                            cookie.as_deref().unwrap_or_default(),
                            &proxy_mode,
                        )
                        .await
                        {
                            Ok(parsed) => Some(parsed),
                            Err(e) => {
                                log::warn!(
                                    "xiaohongshu parser: note detail failed ({}): {e}",
                                    note.note_id.as_deref().unwrap_or("?")
                                );
                                if e.is_risk_control() {
                                    let code = e.code().unwrap_or(xiaohongshu::CODE_BLOCKED);
                                    state.trip_circuit_breaker(code, e.to_string());
                                    tripped_this_run = state.circuit_breaker.clone();
                                }
                                None
                            }
                        }
                    } else {
                        None
                    };
                    if detail.is_none()
                        && xiaohongshu::detail_fetch_allowed(note, cookie.as_deref(), fetch_details)
                        && is_new
                    {
                        state.enqueue(
                            feed_id,
                            xiaohongshu::XhsPendingNote {
                                note_id: note.note_id.clone().unwrap_or_default(),
                                xsec_token: note.xsec_token.clone(),
                                guid: guid.clone(),
                            },
                        );
                    }
                    let article = xiaohongshu::note_to_article(
                        &profile_id,
                        &profile_url,
                        note,
                        detail.as_ref(),
                        None,
                    );
                    if is_new {
                        fresh.push(article.clone());
                    }
                    articles.push(article);
                }
                let inserted = upsert_articles(
                    db,
                    feed_id,
                    &articles,
                    dedup,
                    rules,
                    "xiaohongshu",
                    post_effects,
                )
                .await;
                total_new += inserted;
                let rules_for_tx = Arc::clone(rules);
                // A cycle aborted by a trip must not leave the feed looking
                // freshly fetched.
                let touch_feed = tripped_this_run.is_none();
                db.write(move |conn| {
                    if let Err(e) = db::refresh_parser_articles_batch(
                        conn,
                        feed_id,
                        &fresh,
                        &rules_for_tx,
                        touch_feed,
                    ) {
                        log::warn!(
                            "xiaohongshu parser: fresh batch refresh failed (feed {feed_id}): {e}"
                        );
                    }
                })
                .await;
                if tripped_this_run.is_some() {
                    break;
                }
                if plan == XhsCyclePlan::Probe {
                    // The probe reached the profile cleanly: the risk-control
                    // wall is gone. Close the breaker, put every Xiaohongshu
                    // feed back into rotation, and poll on.
                    plan = XhsCyclePlan::Poll;
                    limit = feeds.len();
                    state.clear_circuit_breaker();
                    let _ = db.write(db::recover_xiaohongshu_feeds).await;
                }
            }
            Err(e) => {
                log::warn!("xiaohongshu parser: profile fetch failed for {profile_id}: {e}");
                let message = e.code().map(String::from).unwrap_or_else(|| e.to_string());
                let is_risk = e.is_risk_control();
                if is_risk {
                    let code = e.code().unwrap_or(xiaohongshu::CODE_BLOCKED);
                    state.trip_circuit_breaker(code, e.to_string());
                    tripped_this_run = state.circuit_breaker.clone();
                }
                let risk = is_risk;
                db.write(move |conn| {
                    if risk {
                        // A trip is the platform breaker's business: shown on
                        // the feed, never counted as per-feed backoff or
                        // toward auto-pause.
                        let _ = db::set_feed_error_without_backoff(
                            conn,
                            feed_id,
                            &message,
                            crate::models::FeedErrorClass::RateLimited,
                        );
                    } else {
                        let _ = db::set_feed_error(conn, feed_id, &message);
                    }
                })
                .await;
                if is_risk {
                    break;
                }
                if plan == XhsCyclePlan::Probe {
                    // Not a trip, but the probe did not get through either
                    // (e.g. a transport error): stay open and back off.
                    state.fail_circuit_probe(chrono::Utc::now());
                    break;
                }
            }
        }
    }
    // Merge-save: preserve queues for other feeds, and apply the circuit
    // breaker outcome of this poll cycle.
    db.write(move |conn| {
        let mut latest = xiaohongshu::XhsState::load(conn);
        for (feed_id, queue) in &state.pending {
            latest.pending.insert(*feed_id, queue.clone());
        }
        if let Some(cb) = tripped_this_run {
            latest.circuit_breaker = Some(cb);
        } else if started_as_probe {
            // Half-open outcome: closed by a clean probe, or still open with
            // a longer backoff.
            latest.circuit_breaker = state.circuit_breaker.clone();
        }
        latest.save(conn);
    })
    .await;
    XhsPollOutcome {
        new_articles: total_new,
        skipped_by_breaker: false,
    }
}

/// The Kuaishou leg: run each feed's GraphQL operations through the parser
/// and ingest the works. Anonymous traffic is captcha-gated upstream, so a
/// configured cookie is the supported path; the captcha surfaces as a coded,
/// localisable per-feed error.
async fn poll_kuaishou_feeds(
    db: &DbPool,
    client: &reqwest::Client,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    let Some(cookie) = db
        .read(|conn| {
            let tx = conn.unchecked_transaction().ok();
            let conn = tx.as_deref().unwrap_or(conn);
            if !parsers::parser_enabled(conn, parsers::KUAISHOU) {
                return None;
            }
            Some(parsers::cookie_credentials(conn, parsers::KUAISHOU))
        })
        .await
    else {
        return 0;
    };

    let mut total_new = 0usize;
    for (index, (feed_id, _, feed_url)) in feeds.iter().enumerate() {
        let feed_id = *feed_id;
        if index > 0 {
            tokio::time::sleep(Duration::from_millis(jittered_delay_ms(
                kuaishou::FEED_THROTTLE_MS,
            )))
            .await;
        }
        let user_id = match kuaishou::profile_id_from_feed_url(feed_url) {
            Some(id) => id,
            None => {
                log::warn!("kuaishou parser: feed {feed_id} has a malformed URL: {feed_url}");
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, "malformed kuaishou feed URL");
                })
                .await;
                continue;
            }
        };
        match kuaishou::fetch_creator_page(client, &user_id, cookie.as_deref()).await {
            Ok(page) => {
                // The page lists newest-first, and the works carry no
                // publish time: writing oldest-first gives the newest work
                // the highest id, so the fetched_at/id ordering keeps it on
                // top within one batch.
                let articles: Vec<db::NewArticle> = page
                    .photos
                    .iter()
                    .rev()
                    .map(|photo| kuaishou::photo_to_article(photo, feed_url))
                    .collect();
                let inserted = upsert_articles(
                    db,
                    feed_id,
                    &articles,
                    dedup,
                    rules,
                    "kuaishou",
                    post_effects,
                )
                .await;
                total_new += inserted;
                let rules_for_tx = Arc::clone(rules);
                db.write(move |conn| {
                    if let Err(e) = db::refresh_parser_articles_batch(
                        conn,
                        feed_id,
                        &articles,
                        &rules_for_tx,
                        true,
                    ) {
                        log::warn!("kuaishou parser: batch refresh failed (feed {feed_id}): {e}");
                    }
                })
                .await;
            }
            Err(e) => {
                log::warn!("kuaishou parser: fetch failed for {user_id}: {e}");
                let message = e.code().map(String::from).unwrap_or_else(|| e.to_string());
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &message);
                })
                .await;
            }
        }
    }
    total_new
}

/// The guid set already stored for `feed_id`, restricted to the candidates
/// the incoming page carries — the "is this note new" check that decides
/// whether a note detail fetch (cookie mode) is worth a request.
async fn existing_guids(
    db: &DbPool,
    feed_id: i64,
    profile_id: &str,
    notes: &[xiaohongshu::XhsNote],
) -> std::collections::HashSet<String> {
    let guids: Vec<String> = notes
        .iter()
        .map(|n| xiaohongshu::note_guid(profile_id, n))
        .collect();
    db.read(move |conn| {
        db::filter_existing_guids(conn, feed_id, &guids)
            .unwrap_or_default()
            .into_iter()
            .collect()
    })
    .await
}

/// Concurrency cap for engine route fetches. The engine is a local process —
/// each route scrape is CPU/network bound *on this machine* — so even a high
/// global `net_concurrency` should not point every feed at it at once.
const RSSHUB_ENGINE_CONCURRENCY: usize = 4;

/// Run every rsshub feed's route through the bundled local engine and ingest
/// the feed documents it serves. Runs as part of [`refresh_core`] so rsshub
/// subscriptions refresh on the same cadence as RSS feeds. Returns the
/// new-article count.
///
/// Gating: a feed refreshes when at least one installed template it
/// instantiates is enabled in the `rsshub_routes` registry. A feed whose
/// matching templates are all disabled — or that matches none (uninstalled
/// route) — is silently skipped: the marketplace UI's toggle and
/// uninstall-confirmation are the visible controls; the refresh leg just
/// goes quiet. A feed's failure (engine will not start, route error) is
/// recorded as that feed's `fetch_error` — with the coded key where one
/// exists, so the sidebar tooltip localizes — and does not abort the others.
async fn poll_rsshub(
    db: &DbPool,
    engine: Option<&EngineManager>,
    feeds: Vec<db::FeedToRefresh>,
    concurrency: usize,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if feeds.is_empty() {
        return 0;
    }

    // The engine registry gates the leg: nothing installed (or no engine
    // handle — the agent CLI) can only error, with the actionable coded key.
    let Some(engine) = engine else {
        let feed_ids: Vec<i64> = feeds.iter().map(|(id, _, _, _)| *id).collect();
        db.write(move |conn| {
            for feed_id in feed_ids {
                let _ = db::set_feed_error(conn, feed_id, rsshub::engine::CODE_ENGINE_MISSING);
            }
        })
        .await;
        return 0;
    };
    if !engine.installed() {
        let feed_ids: Vec<i64> = feeds.iter().map(|(id, _, _, _)| *id).collect();
        db.write(move |conn| {
            for feed_id in feed_ids {
                let _ = db::set_feed_error(conn, feed_id, rsshub::engine::CODE_ENGINE_MISSING);
            }
        })
        .await;
        return 0;
    }

    // Enabled templates + their merged environment variables, read once in one
    // snapshot so a concurrent toggle/env edit cannot mismatch them.
    let (templates, env) = db
        .read(|conn| {
            let tx = conn.unchecked_transaction().ok();
            let conn = tx.as_deref().unwrap_or(conn);
            (
                db::rsshub_routes_list(conn).unwrap_or_default(),
                db::rsshub_enabled_env(conn),
            )
        })
        .await;
    // A feed with a malformed rsshub:// URL (empty route) can never resolve —
    // mark it once instead of silently skipping.
    let mut runnable: Vec<db::FeedToRefresh> = Vec::new();
    let mut malformed_ids: Vec<i64> = Vec::new();
    for (feed_id, url, etag, last_modified) in feeds {
        let Some(route) = rsshub::route_from_url(&url) else {
            malformed_ids.push(feed_id);
            continue;
        };
        // Gating: the feed refreshes when *any* installed template it
        // instantiates is enabled. Overlapping templates exist (a route
        // and a longer sibling can both match one concrete path), and a
        // disabled sibling must not silence a feed an enabled template
        // serves; "no matching template at all" (uninstalled route) is
        // covered by the same condition — quiet skip either way.
        let gated_on = templates
            .iter()
            .any(|t| rsshub::template_matches(&route, &t.route_path) && t.enabled);
        if !gated_on {
            continue;
        }
        runnable.push((feed_id, url, etag, last_modified));
    }
    if !malformed_ids.is_empty() {
        db.write(move |conn| {
            for feed_id in malformed_ids {
                let _ = db::set_feed_error(conn, feed_id, "malformed rsshub:// feed URL");
            }
        })
        .await;
    }
    if runnable.is_empty() {
        return 0;
    }

    // Ensure the engine once for the whole leg; a start failure errors every
    // feed with the coded key.
    let port = match engine.ensure(&env).await {
        Ok(port) => port,
        Err(e) => {
            // Every AppError carries a stable code the sidebar can localize.
            let message = e.code_str().to_string();
            let feed_ids: Vec<i64> = runnable.iter().map(|(id, _, _, _)| *id).collect();
            db.write(move |conn| {
                for feed_id in feed_ids {
                    let _ = db::set_feed_error(conn, feed_id, &message);
                }
            })
            .await;
            return 0;
        }
    };
    let base = format!("http://127.0.0.1:{port}");
    // The engine is loopback-only; requests to it must never go through a
    // configured proxy (the shared feed client honours the user's `net_proxy`
    // setting for every URL, which would send 127.0.0.1 out to the proxy).
    let client = rsshub::engine::loopback_client().clone();

    let sem = Arc::new(Semaphore::new(concurrency.min(RSSHUB_ENGINE_CONCURRENCY)));
    let mut set: JoinSet<(i64, String, Outcome)> = JoinSet::new();
    for (feed_id, url, etag, last_modified) in runnable {
        let client = client.clone();
        let base = base.clone();
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            let route = rsshub::route_from_url(&url).unwrap_or_default();
            let target = format!("{base}/{}", route.trim_start_matches('/'));
            let outcome = match fetch::conditional_get_loopback(
                &client,
                &target,
                etag.as_deref(),
                last_modified.as_deref(),
            )
            .await
            {
                Ok(fetch::Fetched::NotModified { .. }) => Outcome::NotModified {
                    permanent_redirect: None,
                },
                Ok(fetch::Fetched::Body {
                    bytes,
                    doc_url,
                    etag,
                    last_modified,
                    ..
                }) => {
                    let parse_doc_url = doc_url.clone();
                    match spawn_blocking_parse(move || {
                        parse::parse_feed_raw(&bytes, &parse_doc_url)
                    })
                    .await
                    {
                        Ok(Ok(raw_feed)) => Outcome::Updated {
                            raw_feed: Box::new(raw_feed),
                            doc_url,
                            permanent_redirect: None,
                            etag,
                            last_modified,
                        },
                        // The document came back but is not a feed: a login page,
                        // a rate-limit notice, an HTML error from the route.
                        Ok(Err(_)) => Outcome::Failed {
                            class: FeedErrorClass::ParseError,
                            message: rsshub::engine::CODE_ROUTE_FETCH.to_string(),
                        },
                        Err(e) => {
                            log::warn!("rsshub parse task failed (feed {feed_id}): {e}");
                            Outcome::Failed {
                                class: FeedErrorClass::ParseError,
                                message: rsshub::engine::CODE_ROUTE_FETCH.to_string(),
                            }
                        }
                    }
                }
                Err(e) => Outcome::Failed {
                    class: fetch::classify_app_error(&e),
                    message: rsshub::engine::CODE_ROUTE_FETCH.to_string(),
                },
            };
            (feed_id, url, outcome)
        });
    }
    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, _url, outcome)) = joined else {
            continue;
        };
        engine.touch().await;
        match outcome {
            Outcome::NotModified { .. } => {
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            Outcome::Failed { class, message } => {
                db.write(move |conn| {
                    let _ = db::record_feed_failure(conn, feed_id, &message, class);
                })
                .await;
            }
            Outcome::Updated {
                raw_feed,
                doc_url: _,
                permanent_redirect: _,
                etag,
                last_modified,
            } => {
                let parsed = match try_materialize_unseen_feed(db, feed_id, *raw_feed).await {
                    Ok(parsed) => parsed,
                    Err(e) => {
                        log::warn!("rsshub materialize task failed (feed {feed_id}): {e}");
                        db.write(move |conn| {
                            let _ =
                                db::set_feed_error(conn, feed_id, rsshub::engine::CODE_ROUTE_FETCH);
                        })
                        .await;
                        continue;
                    }
                };
                let mut articles = parsed.articles;
                if articles.len() > 64 {
                    let final_len = ((articles.len() - 1) % 64) + 1;
                    let split_at = articles.len() - final_len;
                    let final_chunk = articles.split_off(split_at);
                    total_new += upsert_articles(
                        db,
                        feed_id,
                        &articles,
                        dedup,
                        rules,
                        "rsshub",
                        post_effects,
                    )
                    .await;
                    articles = final_chunk;
                }
                let rules = Arc::clone(rules);
                let title = parsed.title;
                let site_url = parsed.site_url;
                let description = parsed.description;
                let icon = parsed.icon;
                let (final_new, final_effects) = db
                    .write_mut(move |conn| {
                        let tx = match conn.transaction() {
                            Ok(tx) => tx,
                            Err(e) => {
                                log::warn!(
                                    "rsshub feed commit transaction start failed (feed {feed_id}): {e}"
                                );
                                return (0, Vec::new());
                            }
                        };
                        let summary = if articles.is_empty() {
                            db::BatchUpsertSummary::default()
                        } else {
                            db::upsert_articles_in_tx(
                                &tx,
                                feed_id,
                                &articles,
                                dedup,
                                &rules,
                                db::BatchErrorMode::BestEffort,
                            )
                            .unwrap_or_default()
                        };
                        let _ = db::update_feed_meta(
                            &tx,
                            feed_id,
                            title.as_deref(),
                            site_url.as_deref(),
                            description.as_deref(),
                            icon.as_deref(),
                        );
                        let _ = db::set_feed_fetch_state(
                            &tx,
                            feed_id,
                            etag.as_deref(),
                            last_modified.as_deref(),
                            None,
                        );
                        match tx.commit() {
                            Ok(()) => (summary.inserted, summary.post_effects),
                            Err(e) => {
                                log::warn!("rsshub feed commit failed (feed {feed_id}): {e}");
                                (0, Vec::new())
                            }
                        }
                    })
                    .await;
                total_new += final_new;
                post_effects.extend(final_effects);
            }
            Outcome::UpdatedParsed { .. } => {}
        }
    }
    total_new
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrate_x_feed_title_updates_handle_titles_only() {
        let conn = db::test_conn();
        let feed_handle = db::insert_feed(
            &conn,
            "https://x.com/jack",
            Some("https://x.com/jack"),
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let feed_at_handle = db::insert_feed(
            &conn,
            "https://x.com/elonmusk",
            Some("https://x.com/elonmusk"),
            "@ElonMusk",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let feed_renamed = db::insert_feed(
            &conn,
            "https://x.com/naval",
            Some("https://x.com/naval"),
            "naval",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        // Manual rename sets custom_title = 1 — even if renamed to `@naval`,
        // migration must not overwrite it.
        db::rename_feed(&conn, feed_renamed, "@naval").unwrap();

        let feed_custom_existing = db::insert_feed(
            &conn,
            "https://x.com/paulg",
            Some("https://x.com/paulg"),
            "Paul Graham's Feed",
            None,
            SourceType::X,
            None,
        )
        .unwrap();

        // Empty display name leaves existing title intact.
        migrate_x_feed_title_if_needed(&conn, feed_handle, "jack", "   ");
        assert_eq!(
            db::feed_by_id(&conn, feed_handle).unwrap().unwrap().title,
            "jack"
        );

        // Non-empty display name migrates handle and @handle (case-insensitive).
        migrate_x_feed_title_if_needed(&conn, feed_handle, "jack", "  Jack Dorsey  ");
        assert_eq!(
            db::feed_by_id(&conn, feed_handle).unwrap().unwrap().title,
            "Jack Dorsey"
        );

        migrate_x_feed_title_if_needed(&conn, feed_at_handle, "elonmusk", "Elon Musk");
        assert_eq!(
            db::feed_by_id(&conn, feed_at_handle)
                .unwrap()
                .unwrap()
                .title,
            "Elon Musk"
        );

        // Manual rename and non-handle titles are preserved.
        migrate_x_feed_title_if_needed(&conn, feed_renamed, "naval", "Naval");
        assert_eq!(
            db::feed_by_id(&conn, feed_renamed).unwrap().unwrap().title,
            "@naval"
        );

        migrate_x_feed_title_if_needed(&conn, feed_custom_existing, "paulg", "Paul Graham");
        assert_eq!(
            db::feed_by_id(&conn, feed_custom_existing)
                .unwrap()
                .unwrap()
                .title,
            "Paul Graham's Feed"
        );
    }

    #[test]
    fn refresh_parser_article_migrates_existing_x_tweet_title_and_tco_link() {
        let conn = db::test_conn();
        let feed_id = db::insert_feed(
            &conn,
            "https://x.com/jack",
            Some("https://x.com/jack"),
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let old = db::NewArticle {
            guid: "111".into(),
            url: Some("https://x.com/jack/status/111".into()),
            title: "jack".into(),
            author: None,
            summary: Some("hello https://example.com/page".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body">hello <a href="https://example.com/page">https://t.co/abc</a></div></div>"#.into(),
            ),
            body_text: "hello https://example.com/page".into(),
            image_url: None,
            published_at: Some("2026-09-13T06:17:25+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(db::upsert_article(&conn, feed_id, &old, false, &[]).unwrap());

        let updated = db::NewArticle {
            title: "Jack Dorsey".into(),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body">hello <a href="https://example.com/page">https://example.com/page</a></div></div>"#.into(),
            ),
            ..old
        };
        assert_eq!(
            db::refresh_parser_article_with_status(&conn, feed_id, &updated, &[]).unwrap(),
            db::ParserRefreshOutcome::Updated
        );
        let stored = db::get_article(&conn, 1).unwrap();
        assert_eq!(stored.title, "Jack Dorsey");
        assert!(stored
            .content_html
            .as_deref()
            .unwrap()
            .contains(r#"<a href="https://example.com/page">https://example.com/page</a>"#));
    }

    #[tokio::test]
    async fn steady_state_http_refresh_skips_sanitization_and_promotes_podcast() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let rss_body = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Podcast Show</title>
    <link>https://pod.example.com</link>
    <item>
      <guid>ep-existing</guid>
      <title>Existing Episode</title>
      <link>https://pod.example.com/ep1</link>
      <description><![CDATA[<p>Existing HTML</p><img data-src="https://pod.example.com/1.jpg">]]></description>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1024" />
    </item>
    <item>
      <guid>ep-tombstoned</guid>
      <title>Purged Episode</title>
      <link>https://pod.example.com/ep2</link>
      <description><![CDATA[<p>Purged HTML</p><img src="https://pod.example.com/2.jpg">]]></description>
      <enclosure url="https://cdn.example.com/ep2.mp3" type="audio/mpeg" length="2048" />
    </item>
  </channel>
</rss>"#;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        let body_owned = rss_body.to_string();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_owned.len(),
                body_owned
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("refresh_test.db")).unwrap();
        let feed_url = format!("http://{addr}/feed.xml");
        let feed_id = db
            .write(move |conn| {
                let fid = db::insert_feed(
                    conn,
                    &feed_url,
                    None,
                    "Podcast Show",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let existing = db::NewArticle {
                    guid: "ep-existing".into(),
                    url: Some("https://pod.example.com/ep1".into()),
                    title: "Existing Episode".into(),
                    author: None,
                    summary: Some("Existing HTML".into()),
                    content_html: Some("<p>Existing HTML</p>".into()),
                    body_text: "Existing HTML".into(),
                    image_url: None,
                    published_at: None,
                    enclosures: Vec::new(),
                    ..Default::default()
                };
                db::upsert_article(conn, fid, &existing, false, &[]).unwrap();
                conn.execute(
                    "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, ?2)",
                    rusqlite::params![fid, "ep-tombstoned"],
                )
                .unwrap();
                fid
            })
            .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        crate::sanitize::test_counters::reset();
        let summary = refresh_core(
            &db,
            &client,
            None,
            None,
            RefreshScope::Feed(feed_id),
            |_| {},
        )
        .await
        .unwrap();
        let counts = crate::sanitize::test_counters::snapshot();
        server.await.unwrap();

        assert_eq!(summary.new_articles, 0);
        assert_eq!(
            counts.sanitize, 0,
            "steady-state HTTP refresh must not sanitize existing or tombstoned entries"
        );
        assert_eq!(
            counts.html_to_text, 0,
            "steady-state HTTP refresh must not run html_to_text on existing or tombstoned entries"
        );
        assert_eq!(
            counts.first_image, 0,
            "steady-state HTTP refresh must not run first_image on existing or tombstoned entries"
        );

        // Tombstoned entry must not be re-inserted, and generic RSS feed must promote to Podcast.
        let (article_count, source_type) = db
            .read(move |conn| {
                let count: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let feed = db::feed_by_id(conn, feed_id).unwrap().unwrap();
                (count, feed.source_type)
            })
            .await;
        assert_eq!(article_count, 1, "tombstoned entry must not be re-inserted");
        assert_eq!(
            source_type,
            SourceType::Podcast.as_str(),
            "still-generic podcast feed must promote even when all entries are known"
        );
    }

    #[tokio::test]
    async fn newsletter_refresh_skips_existing_and_tombstoned_messages() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("newsletter_test.db")).unwrap();
        let feed_id = db
            .write(|conn| {
                let fid = db::insert_feed(
                    conn,
                    "imap://me@example.com:993/Newsletters",
                    None,
                    "Newsletters",
                    None,
                    SourceType::Newsletter,
                    None,
                )
                .unwrap();
                let existing = db::NewArticle {
                    guid: "existing@news.test".into(),
                    url: None,
                    title: "Existing".into(),
                    author: Some("News".into()),
                    summary: Some("old".into()),
                    content_html: Some("<p>old</p>".into()),
                    body_text: "old".into(),
                    image_url: None,
                    published_at: None,
                    enclosures: Vec::new(),
                    ..Default::default()
                };
                db::upsert_article(conn, fid, &existing, false, &[]).unwrap();
                conn.execute(
                    "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, ?2)",
                    rusqlite::params![fid, "tombstoned@news.test"],
                )
                .unwrap();
                fid
            })
            .await;

        let mk_html_mail = |id: &str, title: &str| -> Vec<u8> {
            format!(
                "From: News <news@site.com>\r\n\
Subject: {title}\r\n\
Message-ID: <{id}>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body><h1>{title}</h1><p>Body with <img data-src=\"https://ex.com/a.png\"></p></body></html>\r\n"
            )
            .into_bytes()
        };

        let existing_mail = mk_html_mail("existing@news.test", "Existing");
        let tombstoned_mail = mk_html_mail("tombstoned@news.test", "Tombstoned");
        let fresh_mail = mk_html_mail("fresh@news.test", "Fresh Issue");
        let rules: Arc<[crate::models::Rule]> = Arc::from([]);

        // Steady-state: only existing + tombstoned messages -> zero sanitization.
        crate::sanitize::test_counters::reset();
        let mut post_effects = Vec::new();
        let inserted = ingest_newsletter_messages(
            &db,
            feed_id,
            &[existing_mail.clone(), tombstoned_mail.clone()],
            false,
            &rules,
            &mut post_effects,
        )
        .await;
        let counts = crate::sanitize::test_counters::snapshot();
        assert_eq!(inserted, 0);
        assert_eq!(counts.sanitize, 0);
        assert_eq!(counts.html_to_text, 0);
        assert_eq!(counts.first_image, 0);

        // Mixed batch: only the single unseen newsletter is sanitized and inserted.
        crate::sanitize::test_counters::reset();
        let inserted = ingest_newsletter_messages(
            &db,
            feed_id,
            &[existing_mail, tombstoned_mail, fresh_mail],
            false,
            &rules,
            &mut post_effects,
        )
        .await;
        let counts = crate::sanitize::test_counters::snapshot();
        assert_eq!(inserted, 1);
        assert_eq!(counts.sanitize, 1);
        assert_eq!(counts.html_to_text, 1);
    }

    #[tokio::test]
    async fn materialize_unseen_feed_skips_existing_and_tombstoned_entries() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("rsshub_test.db")).unwrap();
        let feed_id = db
            .write(|conn| {
                let fid = db::insert_feed(
                    conn,
                    "rsshub://test/route",
                    None,
                    "Test Route",
                    None,
                    SourceType::Rsshub,
                    None,
                )
                .unwrap();
                let existing = db::NewArticle {
                    guid: "item-1".into(),
                    url: Some("https://example.com/1".into()),
                    title: "Item 1".into(),
                    author: None,
                    summary: None,
                    content_html: Some("<p>one</p>".into()),
                    body_text: "one".into(),
                    image_url: None,
                    published_at: None,
                    enclosures: Vec::new(),
                    ..Default::default()
                };
                db::upsert_article(conn, fid, &existing, false, &[]).unwrap();
                conn.execute(
                    "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, ?2)",
                    rusqlite::params![fid, "item-2"],
                )
                .unwrap();
                fid
            })
            .await;

        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>Route</title>
              <item><guid>item-1</guid><title>One</title><description><![CDATA[<p>1</p>]]></description></item>
              <item><guid>item-2</guid><title>Two</title><description><![CDATA[<p>2</p>]]></description></item>
              <item><guid>item-3</guid><title>Three</title><description><![CDATA[<p>3</p>]]></description></item>
            </channel></rss>"#;

        let raw = parse::parse_feed_raw(rss, "http://127.0.0.1:1200/test/route").unwrap();
        crate::sanitize::test_counters::reset();
        let parsed = materialize_unseen_feed(&db, feed_id, raw).await;
        let counts = crate::sanitize::test_counters::snapshot();
        assert_eq!(parsed.articles.len(), 1);
        assert_eq!(parsed.articles[0].guid, "item-3");
        assert_eq!(counts.sanitize, 1);
        assert_eq!(counts.html_to_text, 1);
    }

    #[tokio::test]
    async fn refresh_core_polls_html_selector_with_conditional_get_and_isolates_errors() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let hits_inner = Arc::clone(&hits_bg);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");

                    if first_line.contains("/broken") {
                        let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        return;
                    }

                    hits_inner.fetch_add(1, Ordering::SeqCst);
                    let has_etag = req.lines().any(|l| {
                        l.to_ascii_lowercase().starts_with("if-none-match:") && l.contains("\"v1\"")
                    });
                    if has_etag {
                        let resp = "HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        return;
                    }

                    let body = r#"<!doctype html><html><head><title>Changelog</title></head><body>
                        <article class="entry"><h2><a href="/post-1">Release One</a></h2><p>First release notes.</p></article>
                        <article class="entry"><h2><a href="/post-2">Release Two</a></h2><p>Second release notes.</p></article>
                        <section class="alt"><h3><a href="/alt-1">Alt Entry One</a></h3></section>
                    </body></html>"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nETag: \"v1\"\r\nLast-Modified: Wed, 21 Oct 2026 07:28:00 GMT\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("html_selector_refresh.db")).unwrap();
        let ok_url = format!("http://{addr}/changelog");
        let broken_url = format!("http://{addr}/broken");

        let (ok_feed_id, broken_feed_id) = db
            .write({
                let ok_url = ok_url.clone();
                let broken_url = broken_url.clone();
                move |conn| {
                    let ok_id = db::insert_feed(
                        conn,
                        &ok_url,
                        Some(&ok_url),
                        "Changelog",
                        None,
                        SourceType::HtmlSelector,
                        None,
                    )
                    .unwrap();
                    db::upsert_html_selector_recipe(
                        conn,
                        ok_id,
                        &HtmlSelectorRecipe {
                            target_url: ok_url,
                            item_selector: "article.entry".into(),
                            title_selector: "h2 a".into(),
                            link_selector: Some("h2 a".into()),
                            summary_selector: Some("p".into()),
                            date_selector: None,
                            image_selector: None,
                            link_attr: None,
                        },
                    )
                    .unwrap();

                    let bad_id = db::insert_feed(
                        conn,
                        &broken_url,
                        Some(&broken_url),
                        "Broken",
                        None,
                        SourceType::HtmlSelector,
                        None,
                    )
                    .unwrap();
                    db::upsert_html_selector_recipe(
                        conn,
                        bad_id,
                        &HtmlSelectorRecipe {
                            target_url: broken_url,
                            item_selector: "article".into(),
                            title_selector: "h2".into(),
                            link_selector: None,
                            summary_selector: None,
                            date_selector: None,
                            image_selector: None,
                            link_attr: None,
                        },
                    )
                    .unwrap();

                    // Ensure NON_HTTP_SOURCE_TYPES keeps html_selector out of plain RSS polling.
                    assert!(db::feeds_to_refresh(conn).unwrap().is_empty());
                    (ok_id, bad_id)
                }
            })
            .await;

        let client = fetch::build_client(10, "none");

        // Cycle 1: ok feed ingests 2 articles & stores ETag; broken feed records fetch_error without aborting.
        let summary1 = refresh_core(&db, &client, None, None, RefreshScope::All, |_| {})
            .await
            .unwrap();
        assert_eq!(summary1.new_articles, 2);
        let (ok_feed, bad_feed) = db
            .read(move |conn| {
                (
                    db::feed_by_id(conn, ok_feed_id).unwrap().unwrap(),
                    db::feed_by_id(conn, broken_feed_id).unwrap().unwrap(),
                )
            })
            .await;
        assert_eq!(ok_feed.fetch_error, None);
        assert!(ok_feed.last_fetched_at.is_some());
        assert_eq!(ok_feed.unread_count, 2);
        assert!(bad_feed.fetch_error.is_some());

        // Cycle 2: conditional GET returns 304 Not Modified -> 0 new articles.
        let summary2 = refresh_core(
            &db,
            &client,
            None,
            None,
            RefreshScope::Feed(ok_feed_id),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary2.new_articles, 0);

        // Edit recipe -> clears etag so next refresh re-runs extraction with the new selectors.
        db.write({
            let ok_url = ok_url.clone();
            move |conn| {
                db::update_html_selector_feed_recipe(
                    conn,
                    ok_feed_id,
                    &HtmlSelectorRecipe {
                        target_url: ok_url,
                        item_selector: "section.alt".into(),
                        title_selector: "h3 a".into(),
                        link_selector: Some("h3 a".into()),
                        summary_selector: None,
                        date_selector: None,
                        image_selector: None,
                        link_attr: None,
                    },
                )
                .unwrap();
            }
        })
        .await;

        let summary3 = refresh_core(
            &db,
            &client,
            None,
            None,
            RefreshScope::Feed(ok_feed_id),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary3.new_articles, 1);

        // Cascade delete: deleting the feed removes its stored recipe.
        db.write(move |conn| {
            db::delete_feed(conn, ok_feed_id).unwrap();
            assert!(db::get_html_selector_recipe(conn, ok_feed_id)
                .unwrap()
                .is_none());
        })
        .await;

        assert!(hits.load(Ordering::SeqCst) >= 3);
        server.abort();
    }

    #[test]
    fn benchmark_refresh_core_100_feeds_writer_locks_wal_commits_and_probe_jitter() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Mutex;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        static TRACE_STATE: Mutex<(bool, bool, usize, usize)> = Mutex::new((false, false, 0, 0));

        fn reset_trace_state() {
            let mut s = TRACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            *s = (false, false, 0, 0);
        }

        fn snapshot_trace_state() -> (usize, usize) {
            let s = TRACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            (s.2, s.3)
        }

        fn trace_writer_sql(sql: &str) {
            let trimmed = sql.trim();
            let upper = trimmed.to_ascii_uppercase();
            let mut s = TRACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            if upper.starts_with("BEGIN") {
                s.0 = true;
                s.1 = false;
            } else if upper.starts_with("COMMIT") || upper.starts_with("END") {
                if s.1 {
                    s.2 += 1;
                }
                s.0 = false;
                s.1 = false;
            } else if upper.starts_with("ROLLBACK") {
                s.0 = false;
                s.1 = false;
            } else if upper.starts_with("UPDATE FEEDS SET")
                && (upper.contains("TITLE")
                    || upper.contains("ETAG")
                    || upper.contains("SOURCE_TYPE"))
            {
                if s.0 {
                    s.1 = true;
                } else {
                    s.2 += 1;
                }
            } else if upper.starts_with("SELECT FEED_URL FROM FEEDS") && !s.0 {
                s.3 += 1;
            }
        }

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap();

        rt.block_on(async {
            // Build a moderately heavy RSS payload (~45 KB HTML across 8 items)
            // so XML parsing + ammonia sanitization + html_to_text exercise CPU.
            let mut items_xml = String::new();
            let para = "<p>Lorem ipsum dolor sit amet, <b>consectetur</b> <a href=\"/rel/path\">adipiscing elit</a>. \
                <img data-src=\"/img/pic.jpg\" alt=\"pic\"/><script>alert(1)</script> \
                Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.</p>";
            let body_html: String = (0..25).map(|_| para).collect();
            for item_idx in 0..8 {
                items_xml.push_str(&format!(
                    "<item><guid>item-{item_idx}</guid><title>Article {item_idx}</title>\
                     <link>https://bench.example.com/p/{item_idx}</link>\
                     <description><![CDATA[{body_html}]]></description></item>\n"
                ));
            }
            let updated_body = Arc::new(format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
                 <rss version=\"2.0\"><channel><title>Bench Feed</title>\
                 <link>https://bench.example.com</link><description>Bench</description>\
                 {items_xml}</channel></rss>"
            ));

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let _loopback_guard = fetch::allow_test_loopback_addr(addr);
            let body_bg = Arc::clone(&updated_body);
            let server = tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let body = Arc::clone(&body_bg);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        if first_line.contains("/notmod/") {
                            let resp = "HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n";
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else if first_line.contains("/fail/") {
                            let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail";
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else {
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nETag: \"v2\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        }
                    });
                }
            });

            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("bench_100.db");
            let mut writer = db::open(&db_path).unwrap();
            let readers = (0..db::READ_POOL_SIZE)
                .map(|_| db::open_reader(&db_path).unwrap())
                .collect::<Vec<_>>();

            // Seed 100 feeds: 50 updated, 40 not modified, 10 failed.
            {
                let tx = writer.transaction().unwrap();
                db::set_setting(&tx, "net_concurrency", "16").unwrap();
                for i in 0..50 {
                    let url = format!("http://{addr}/updated/{i}.xml");
                    db::insert_feed(&tx, &url, None, &format!("Updated {i}"), None, SourceType::Rss, None)
                        .unwrap();
                }
                for i in 0..40 {
                    let url = format!("http://{addr}/notmod/{i}.xml");
                    let fid = db::insert_feed(&tx, &url, None, &format!("NotMod {i}"), None, SourceType::Rss, None)
                        .unwrap();
                    db::set_feed_fetch_state(&tx, fid, Some("\"v1\""), None, None).unwrap();
                }
                for i in 0..10 {
                    let url = format!("http://{addr}/fail/{i}.xml");
                    db::insert_feed(&tx, &url, None, &format!("Fail {i}"), None, SourceType::Rss, None)
                        .unwrap();
                }
                tx.commit().unwrap();
            }

            reset_trace_state();
            writer.trace(Some(trace_writer_sql));
            let db = DbPool::from_connections(writer, readers);
            db.reset_writer_acquisitions();

            let stop_probe = Arc::new(AtomicBool::new(false));
            let stop_probe_bg = Arc::clone(&stop_probe);
            let probe = tokio::spawn(async move {
                let mut jitters_us = Vec::new();
                while !stop_probe_bg.load(Ordering::Relaxed) {
                    let t0 = std::time::Instant::now();
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    let elapsed = t0.elapsed();
                    let jitter = elapsed.saturating_sub(Duration::from_millis(5));
                    jitters_us.push(jitter.as_micros() as u64);
                }
                jitters_us
            });

            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let t_start = std::time::Instant::now();
            let summary = refresh_core(&db, &client, None, None, RefreshScope::All, |_| {})
                .await
                .unwrap();
            let elapsed_ms = t_start.elapsed().as_millis();

            stop_probe.store(true, Ordering::Relaxed);
            let mut jitters_us = probe.await.unwrap();
            jitters_us.sort_unstable();
            let max_jitter_ms = jitters_us.last().copied().unwrap_or(0) as f64 / 1000.0;
            let p95_idx = (jitters_us.len() * 95) / 100;
            let p95_jitter_ms = jitters_us
                .get(p95_idx.min(jitters_us.len().saturating_sub(1)))
                .copied()
                .unwrap_or(0) as f64
                / 1000.0;

            let writer_acqs = db.writer_acquisitions();
            let (meta_wal_commits, standalone_url_reads) = snapshot_trace_state();
            eprintln!(
                "BENCH_100_FEEDS: elapsed_ms={elapsed_ms}, new_articles={}, writer_acquisitions={writer_acqs}, meta_wal_commits={meta_wal_commits}, standalone_url_reads={standalone_url_reads}, probe_samples={}, probe_p95_jitter_ms={p95_jitter_ms:.2}, probe_max_jitter_ms={max_jitter_ms:.2}",
                summary.new_articles,
                jitters_us.len(),
            );

            assert_eq!(summary.new_articles, 50 * 8);
            assert!(
                writer_acqs <= 100,
                "expected at most 100 DbPool writer acquisitions for 100 small feeds, got {writer_acqs}"
            );
            assert_eq!(
                meta_wal_commits, 50,
                "expected exactly 50 metadata WAL commits (1 per updated feed), got {meta_wal_commits}"
            );
            assert_eq!(
                standalone_url_reads, 0,
                "expected 0 standalone read-only feed_url_by_id queries on writer, got {standalone_url_reads}"
            );
            server.abort();
        });
    }

    #[test]
    fn refresh_core_offloads_parsing_and_does_not_block_async_worker() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        // Run on a single-threaded Tokio runtime: if XML parsing, HTML DOM
        // parsing, or ammonia sanitization ran synchronously on the async
        // worker, the concurrent ping task would stall for the full parse
        // duration (~hundreds of ms in debug builds).
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        rt.block_on(async {
            let para = "<p>Rich <b>HTML</b> with <a href=\"/post\">link</a> and \
                <img data-src=\"/img.png\"/><script>bad()</script> content.</p>";
            let large_html: String = (0..60).map(|_| para).collect();

            let mut rss_items = String::new();
            let mut html_entries = String::new();
            for i in 0..30 {
                rss_items.push_str(&format!(
                    "<item><guid>rss-{i}</guid><title>RSS {i}</title>\
                     <link>https://probe.example.com/r/{i}</link>\
                     <description><![CDATA[{large_html}]]></description></item>\n"
                ));
                html_entries.push_str(&format!(
                    "<article class=\"entry\"><h2><a href=\"/h/{i}\">HTML {i}</a></h2>\
                     <div class=\"summary\">{large_html}</div></article>\n"
                ));
            }
            let rss_body = Arc::new(format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
                 <rss version=\"2.0\"><channel><title>Heavy RSS</title>\
                 <link>https://probe.example.com</link>{rss_items}</channel></rss>"
            ));
            let html_body = Arc::new(format!(
                "<!doctype html><html><head><title>Heavy HTML</title></head><body>\
                 {html_entries}</body></html>"
            ));

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let _loopback_guard = fetch::allow_test_loopback_addr(addr);
            let rss_bg = Arc::clone(&rss_body);
            let html_bg = Arc::clone(&html_body);
            let server = tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let rss = Arc::clone(&rss_bg);
                    let html = Arc::clone(&html_bg);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        if first_line.contains("/html") {
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                html.len(),
                                html
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else {
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                rss.len(),
                                rss
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        }
                    });
                }
            });

            let dir = tempfile::tempdir().unwrap();
            let db = DbPool::open(&dir.path().join("nonblock_probe.db")).unwrap();
            let rss_url = format!("http://{addr}/rss.xml");
            let html_url = format!("http://{addr}/html");
            db.write({
                let rss_url = rss_url.clone();
                let html_url = html_url.clone();
                move |conn| {
                    db::insert_feed(
                        conn,
                        &rss_url,
                        None,
                        "Heavy RSS",
                        None,
                        SourceType::Rss,
                        None,
                    )
                    .unwrap();
                    let hid = db::insert_feed(
                        conn,
                        &html_url,
                        Some(&html_url),
                        "Heavy HTML",
                        None,
                        SourceType::HtmlSelector,
                        None,
                    )
                    .unwrap();
                    db::upsert_html_selector_recipe(
                        conn,
                        hid,
                        &HtmlSelectorRecipe {
                            target_url: html_url,
                            item_selector: "article.entry".into(),
                            title_selector: "h2 a".into(),
                            link_selector: Some("h2 a".into()),
                            summary_selector: Some("div.summary".into()),
                            date_selector: None,
                            image_selector: None,
                            link_attr: None,
                        },
                    )
                    .unwrap();
                }
            })
            .await;

            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = Arc::clone(&stop);
            let ping_task = tokio::spawn(async move {
                let mut ticks = 0usize;
                let mut max_tick = Duration::ZERO;
                while !stop_bg.load(Ordering::Relaxed) {
                    let t0 = std::time::Instant::now();
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    let dt = t0.elapsed();
                    if dt > max_tick {
                        max_tick = dt;
                    }
                    ticks += 1;
                }
                (ticks, max_tick)
            });

            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let t_refresh = std::time::Instant::now();
            let summary = refresh_core(&db, &client, None, None, RefreshScope::All, |_| {})
                .await
                .unwrap();
            let refresh_elapsed = t_refresh.elapsed();

            stop.store(true, Ordering::Relaxed);
            let (ticks, max_tick) = ping_task.await.unwrap();

            assert_eq!(summary.new_articles, 60);
            assert!(
                ticks >= 5,
                "concurrent async ping task should tick repeatedly during heavy refresh (got {ticks} ticks in {:?})",
                refresh_elapsed
            );
            assert!(
                max_tick < Duration::from_millis(200),
                "async worker stalled for {:?} during refresh (total {:?}); parsing may be running synchronously on Tokio worker",
                max_tick,
                refresh_elapsed
            );
            server.abort();
        });
    }

    #[tokio::test]
    async fn refresh_core_edit_guard_drops_stale_not_modified_failed_and_updated_outcomes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio::sync::Notify;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);

        let arrived = Arc::new(AtomicUsize::new(0));
        let all_arrived = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());

        let arrived_bg = Arc::clone(&arrived);
        let all_arrived_bg = Arc::clone(&all_arrived);
        let release_bg = Arc::clone(&release);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let arrived = Arc::clone(&arrived_bg);
                let all_arrived = Arc::clone(&all_arrived_bg);
                let release = Arc::clone(&release_bg);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("").to_string();

                    if arrived.fetch_add(1, Ordering::SeqCst) + 1 == 6 {
                        all_arrived.notify_one();
                    }
                    release.notified().await;

                    if first_line.contains("/notmod-") {
                        let resp = "HTTP/1.1 304 Not Modified\r\nETag: \"old\"\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else if first_line.contains("/fail-") {
                        let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Stale Title</title><link>https://stale.example.com</link>
<item><guid>stale-1</guid><title>Stale Article</title><link>https://stale.example.com/1</link><description>Old</description></item>
</channel></rss>"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nETag: \"stale-etag\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("edit_guard.db")).unwrap();

        let (nm_edit, nm_del, fail_edit, fail_del, upd_edit, upd_del) = db
            .write(move |conn| {
                db::set_setting(conn, "net_concurrency", "6").unwrap();
                let nm_edit = db::insert_feed(
                    conn,
                    &format!("http://{addr}/notmod-edit.xml"),
                    None,
                    "NM Edit",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let nm_del = db::insert_feed(
                    conn,
                    &format!("http://{addr}/notmod-del.xml"),
                    None,
                    "NM Del",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let fail_edit = db::insert_feed(
                    conn,
                    &format!("http://{addr}/fail-edit.xml"),
                    None,
                    "Fail Edit",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let fail_del = db::insert_feed(
                    conn,
                    &format!("http://{addr}/fail-del.xml"),
                    None,
                    "Fail Del",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let upd_edit = db::insert_feed(
                    conn,
                    &format!("http://{addr}/upd-edit.xml"),
                    None,
                    "Upd Edit",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                let upd_del = db::insert_feed(
                    conn,
                    &format!("http://{addr}/upd-del.xml"),
                    None,
                    "Upd Del",
                    None,
                    SourceType::Rss,
                    None,
                )
                .unwrap();
                (nm_edit, nm_del, fail_edit, fail_del, upd_edit, upd_del)
            })
            .await;

        let db_bg = db.clone();
        let mutator = tokio::spawn(async move {
            all_arrived.notified().await;
            db_bg
                .write(move |conn| {
                    conn.execute(
                        "UPDATE feeds SET feed_url = 'https://new.example.com/nm.xml' WHERE id = ?1",
                        rusqlite::params![nm_edit],
                    )
                    .unwrap();
                    db::delete_feed(conn, nm_del).unwrap();

                    conn.execute(
                        "UPDATE feeds SET feed_url = 'https://new.example.com/fail.xml' WHERE id = ?1",
                        rusqlite::params![fail_edit],
                    )
                    .unwrap();
                    db::delete_feed(conn, fail_del).unwrap();

                    conn.execute(
                        "UPDATE feeds SET feed_url = 'https://new.example.com/upd.xml' WHERE id = ?1",
                        rusqlite::params![upd_edit],
                    )
                    .unwrap();
                    db::delete_feed(conn, upd_del).unwrap();
                })
                .await;
            release.notify_waiters();
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let mut feed_done_events: Vec<(i64, usize, Option<String>)> = Vec::new();
        let summary = refresh_core(&db, &client, None, None, RefreshScope::All, |ev| {
            if let RefreshProgress::FeedDone {
                feed_id,
                new_articles,
                error,
            } = ev
            {
                feed_done_events.push((feed_id, new_articles, error));
            }
        })
        .await
        .unwrap();
        mutator.await.unwrap();

        assert_eq!(summary.new_articles, 0);
        assert_eq!(feed_done_events.len(), 6);
        for (fid, new_articles, error) in &feed_done_events {
            assert_eq!(
                *new_articles, 0,
                "stale feed {fid} must emit 0 new articles"
            );
            assert_eq!(
                *error, None,
                "stale feed {fid} must emit error: None even for Failed outcomes"
            );
        }

        db.read(move |conn| {
            let f_nm = db::feed_by_id(conn, nm_edit).unwrap().unwrap();
            assert_eq!(f_nm.feed_url, "https://new.example.com/nm.xml");
            assert_eq!(
                f_nm.last_fetched_at, None,
                "stale NotModified must not touch edited feed"
            );
            assert!(db::feed_by_id(conn, nm_del).unwrap().is_none());

            let f_fail = db::feed_by_id(conn, fail_edit).unwrap().unwrap();
            assert_eq!(f_fail.feed_url, "https://new.example.com/fail.xml");
            assert_eq!(
                f_fail.fetch_error, None,
                "stale Failed must not record fetch_error on edited feed"
            );
            assert_eq!(f_fail.last_fetched_at, None);
            assert!(db::feed_by_id(conn, fail_del).unwrap().is_none());

            let f_upd = db::feed_by_id(conn, upd_edit).unwrap().unwrap();
            assert_eq!(f_upd.feed_url, "https://new.example.com/upd.xml");
            assert_eq!(
                f_upd.title, "Upd Edit",
                "stale Updated must not overwrite edited feed title"
            );
            assert_eq!(f_upd.last_fetched_at, None);
            assert_eq!(f_upd.unread_count, 0);
            assert!(db::feed_by_id(conn, upd_del).unwrap().is_none());

            let total_articles: i64 = conn
                .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
                .unwrap();
            assert_eq!(total_articles, 0, "no stale articles may be inserted");
        })
        .await;

        server.abort();
    }

    #[tokio::test]
    async fn refresh_core_chunks_large_feeds_above_64_articles() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let mut items = String::new();
        for i in 0..70 {
            items.push_str(&format!(
                "<item><guid>big-{i}</guid><title>Item {i}</title>\
                 <link>https://big.example.com/{i}</link>\
                 <description>Body {i}</description></item>\n"
            ));
        }
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <rss version=\"2.0\"><channel><title>Big Feed</title>\
             <link>https://big.example.com</link>{items}</channel></rss>"
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nETag: \"big-v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("big_feed.db")).unwrap();
        let url = format!("http://{addr}/big.xml");
        let feed_id = db
            .write(move |conn| {
                db::insert_feed(conn, &url, None, "Init", None, SourceType::Rss, None).unwrap()
            })
            .await;

        db.reset_writer_acquisitions();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let summary = refresh_core(
            &db,
            &client,
            None,
            None,
            RefreshScope::Feed(feed_id),
            |_| {},
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(summary.new_articles, 70);
        // 70 articles = 1 leading chunk of 64 + 1 final chunk of 6 coalesced with metadata = 2 writer acquisitions.
        assert_eq!(db.writer_acquisitions(), 2);
        let feed = db
            .read(move |conn| db::feed_by_id(conn, feed_id).unwrap().unwrap())
            .await;
        assert_eq!(feed.title, "Big Feed");
        assert_eq!(feed.unread_count, 70);
        assert_eq!(feed.fetch_error, None);
    }

    #[tokio::test]
    async fn refresh_core_reports_committed_chunks_when_feed_is_edited_mid_chunking() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let mut items = String::new();
        for i in 0..70 {
            items.push_str(&format!(
                "<item><guid>mid-{i}</guid><title>Item {i}</title>\
                 <link>https://mid.example.com/{i}</link>\
                 <description>Body {i}</description></item>\n"
            ));
        }
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <rss version=\"2.0\"><channel><title>Mid Feed</title>\
             <link>https://mid.example.com</link>{items}</channel></rss>"
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nETag: \"mid-v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("mid_edit.db")).unwrap();
        let url = format!("http://{addr}/mid.xml");
        let feed_id = db
            .write(move |conn| {
                db::insert_feed(conn, &url, None, "Init", None, SourceType::Rss, None).unwrap()
            })
            .await;

        // Simulate an edit-feed dialog repointing the feed right after the
        // first (>64-article) chunk commits: the 64th insert in the leading
        // chunk flips `feeds.feed_url`, so the next chunk's stale check aborts.
        // Those 64 rows are already durable and must still be counted.
        db.write(move |conn| {
            conn.execute_batch(
                "CREATE TRIGGER flip_url_mid_chunk AFTER INSERT ON articles
                 FOR EACH ROW
                 WHEN (SELECT COUNT(*) FROM articles WHERE feed_id = NEW.feed_id) = 64
                 BEGIN
                   UPDATE feeds SET feed_url = 'http://127.0.0.1:1/renamed.xml'
                   WHERE id = NEW.feed_id;
                 END;",
            )
            .unwrap();
        })
        .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let mut feed_done_events: Vec<(i64, usize, Option<String>)> = Vec::new();
        let summary = refresh_core(
            &db,
            &client,
            None,
            None,
            RefreshScope::Feed(feed_id),
            |ev| {
                if let RefreshProgress::FeedDone {
                    feed_id,
                    new_articles,
                    error,
                } = ev
                {
                    feed_done_events.push((feed_id, new_articles, error));
                }
            },
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(summary.new_articles, 64);
        assert_eq!(feed_done_events, vec![(feed_id, 64, None)]);
        let (row_count, feed_title): (i64, Option<String>) = db
            .read(move |conn| {
                let count: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let title: Option<String> = conn
                    .query_row(
                        "SELECT title FROM feeds WHERE id = ?1",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                (count, title)
            })
            .await;
        assert_eq!(row_count, 64);
        // The stale outcome must not overwrite the edited feed's metadata.
        assert_eq!(feed_title.as_deref(), Some("Init"));
    }

    #[tokio::test]
    async fn podcast_stale_edit_guard_drops_stale_parsed_feed_commit() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("podcast_edit_guard.db")).unwrap();
        let old_url = "https://www.xiaoyuzhoufm.com/podcast/aaaaaaaaaaaaaaaaaaaaaaaa";
        let new_url = "https://www.xiaoyuzhoufm.com/podcast/bbbbbbbbbbbbbbbbbbbbbbbb";
        let del_url = "https://www.xiaoyuzhoufm.com/podcast/cccccccccccccccccccccccc";

        let (edited_id, deleted_id) = db
            .write(move |conn| {
                let edited_id = db::insert_feed(
                    conn,
                    old_url,
                    Some(old_url),
                    "Original Podcast",
                    None,
                    SourceType::Podcast,
                    None,
                )
                .unwrap();
                let deleted_id = db::insert_feed(
                    conn,
                    del_url,
                    Some(del_url),
                    "Deleted Podcast",
                    None,
                    SourceType::Podcast,
                    None,
                )
                .unwrap();
                (edited_id, deleted_id)
            })
            .await;

        assert!(!is_feed_url_stale_read(&db, edited_id, old_url).await);
        assert!(!is_feed_url_stale_read(&db, deleted_id, del_url).await);

        // Simulate repointing one podcast feed and deleting the other while a
        // fetch/parse was in flight.
        db.write(move |conn| {
            conn.execute(
                "UPDATE feeds SET feed_url = ?1 WHERE id = ?2",
                rusqlite::params![new_url, edited_id],
            )
            .unwrap();
            db::delete_feed(conn, deleted_id).unwrap();
        })
        .await;

        assert!(is_feed_url_stale_read(&db, edited_id, old_url).await);
        assert!(!is_feed_url_stale_read(&db, edited_id, new_url).await);
        assert!(is_feed_url_stale_read(&db, deleted_id, del_url).await);

        let rules: Arc<[crate::models::Rule]> = Vec::new().into();
        let make_parsed = |guid: &str, title: &str| parse::ParsedFeed {
            title: Some(title.into()),
            site_url: Some(old_url.into()),
            description: Some("Stale description".into()),
            icon: None,
            articles: vec![db::NewArticle {
                guid: guid.into(),
                url: Some(format!("{old_url}/{guid}")),
                title: format!("Episode {guid}"),
                body_text: "Show notes".into(),
                ..Default::default()
            }],
            has_audio_enclosure: true,
        };

        let mut effects = Vec::new();
        let inserted_edited = commit_parsed_feed_if_fresh(
            &db,
            ParsedFeedCommit {
                feed_id: edited_id,
                expected_url: old_url,
                permanent_redirect: None,
                parsed: make_parsed("ep-stale-edit", "Stale Podcast Title"),
                etag: Some("\"stale-etag\"".into()),
                last_modified: None,
                refined: SourceType::Podcast,
                dedup: false,
                rules: &rules,
                chunk_warn: "podcast chunk",
                final_warn: "podcast feed",
            },
            &mut effects,
        )
        .await;
        assert_eq!(inserted_edited, 0);
        assert!(effects.is_empty());

        let inserted_deleted = commit_parsed_feed_if_fresh(
            &db,
            ParsedFeedCommit {
                feed_id: deleted_id,
                expected_url: del_url,
                permanent_redirect: None,
                parsed: make_parsed("ep-stale-del", "Deleted Podcast Title"),
                etag: None,
                last_modified: None,
                refined: SourceType::Podcast,
                dedup: false,
                rules: &rules,
                chunk_warn: "podcast chunk",
                final_warn: "podcast feed",
            },
            &mut effects,
        )
        .await;
        assert_eq!(inserted_deleted, 0);
        assert!(effects.is_empty());

        db.read(move |conn| {
            let feed = db::feed_by_id(conn, edited_id).unwrap().unwrap();
            assert_eq!(feed.feed_url, new_url);
            assert_eq!(feed.title, "Original Podcast");
            assert_eq!(feed.last_fetched_at, None);
            assert_eq!(feed.unread_count, 0);
            assert!(db::feed_by_id(conn, deleted_id).unwrap().is_none());

            let total_articles: i64 = conn
                .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
                .unwrap();
            assert_eq!(total_articles, 0);
        })
        .await;

        // A fresh commit against the updated URL succeeds and updates metadata.
        let inserted_fresh = commit_parsed_feed_if_fresh(
            &db,
            ParsedFeedCommit {
                feed_id: edited_id,
                expected_url: new_url,
                permanent_redirect: None,
                parsed: make_parsed("ep-fresh", "Fresh Podcast Title"),
                etag: Some("\"fresh-etag\"".into()),
                last_modified: None,
                refined: SourceType::Podcast,
                dedup: false,
                rules: &rules,
                chunk_warn: "podcast chunk",
                final_warn: "podcast feed",
            },
            &mut effects,
        )
        .await;
        assert_eq!(inserted_fresh, 1);

        db.read(move |conn| {
            let feed = db::feed_by_id(conn, edited_id).unwrap().unwrap();
            assert_eq!(feed.title, "Fresh Podcast Title");
            assert!(feed.last_fetched_at.is_some());
            assert_eq!(feed.unread_count, 1);
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refresh_core_polls_custom_scripts_with_gate_dedup_rules_and_error_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("papr.db");
        let scripts_dir = dir.path().join("scripts");
        std::fs::create_dir_all(&scripts_dir).unwrap();

        std::fs::write(
            scripts_dir.join("ok.sh"),
            r#"#!/bin/sh
cat <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Local Portal</title>
  <link>https://portal.local</link>
  <item>
    <guid>script-guid-1</guid>
    <title>Important Release</title>
    <link>https://portal.local/1</link>
    <description>Release details</description>
  </item>
  <item>
    <guid>script-guid-2</guid>
    <title>SPAM Promo</title>
    <link>https://portal.local/2</link>
    <description>Muted by rule</description>
  </item>
</channel></rss>
EOF
"#,
        )
        .unwrap();

        std::fs::write(
            scripts_dir.join("bad.sh"),
            "#!/bin/sh\necho 'auth token expired' >&2\nexit 1\n",
        )
        .unwrap();

        let db = DbPool::open(&db_path).unwrap();
        let (ok_feed_id, bad_feed_id) = db
            .write(|conn| {
                let ok_id = db::insert_feed(
                    conn,
                    "custom-script://ok.sh",
                    None,
                    "Local Portal",
                    None,
                    SourceType::CustomScript,
                    None,
                )
                .unwrap();
                db::upsert_custom_script_config(
                    conn,
                    ok_id,
                    &CustomScriptConfig {
                        script_name: "ok.sh".into(),
                        args: None,
                        timeout_secs: 15,
                    },
                )
                .unwrap();

                let bad_id = db::insert_feed(
                    conn,
                    "custom-script://bad.sh",
                    None,
                    "Broken Portal",
                    None,
                    SourceType::CustomScript,
                    None,
                )
                .unwrap();
                db::upsert_custom_script_config(
                    conn,
                    bad_id,
                    &CustomScriptConfig {
                        script_name: "bad.sh".into(),
                        args: None,
                        timeout_secs: 15,
                    },
                )
                .unwrap();

                // Active filter rule that marks titles containing "SPAM" as read.
                db::create_rule(
                    conn,
                    "Mute spam",
                    None,
                    &[vec![crate::models::RuleCondition {
                        field: "title".into(),
                        operator: "contains".into(),
                        value: "SPAM".into(),
                    }]],
                    "read",
                    &[],
                )
                .unwrap();
                (ok_id, bad_id)
            })
            .await;

        let client = fetch::build_client(10, "none");

        // 1. With custom_scripts_enabled unset (default false), nothing executes.
        let disabled_summary = refresh_core(
            &db,
            &client,
            None,
            Some(&scripts_dir),
            RefreshScope::All,
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(disabled_summary.new_articles, 0);
        let ok_err: Option<String> = db
            .read(move |conn| {
                conn.query_row(
                    "SELECT fetch_error FROM feeds WHERE id = ?1",
                    rusqlite::params![ok_feed_id],
                    |r| r.get(0),
                )
                .unwrap()
            })
            .await;
        assert_eq!(ok_err.as_deref(), Some("customScriptsDisabled"));

        // 2. Enable custom scripts and refresh all.
        db.write(|conn| {
            db::set_setting(conn, custom_script::SETTING_CUSTOM_SCRIPTS_ENABLED, "true").unwrap();
        })
        .await;

        let summary = refresh_core(
            &db,
            &client,
            None,
            Some(&scripts_dir),
            RefreshScope::All,
            |_| {},
        )
        .await
        .unwrap();
        // Rule marked SPAM as read on ingest, so 1 unread new article is counted.
        assert_eq!(summary.new_articles, 1);

        let (ok_fetched, ok_error, bad_error, total_count, unread_count) = db
            .read(move |conn| {
                let (ok_fetched, ok_error): (Option<String>, Option<String>) = conn
                    .query_row(
                        "SELECT last_fetched_at, fetch_error FROM feeds WHERE id = ?1",
                        rusqlite::params![ok_feed_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                let bad_error: Option<String> = conn
                    .query_row(
                        "SELECT fetch_error FROM feeds WHERE id = ?1",
                        rusqlite::params![bad_feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let total: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1",
                        rusqlite::params![ok_feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let unread: i64 = db::count_feed_unread(conn, ok_feed_id).unwrap();
                (ok_fetched, ok_error, bad_error, total, unread)
            })
            .await;
        assert!(ok_fetched.is_some(), "last_fetched_at should be updated");
        assert_eq!(ok_error, None);
        assert_eq!(total_count, 2);
        // Active filter rule marked the SPAM article read, leaving 1 unread.
        assert_eq!(unread_count, 1);
        assert!(
            bad_error
                .as_deref()
                .is_some_and(|e| e.contains("auth token expired")),
            "expected stderr in bad_feed fetch_error, got {bad_error:?}"
        );

        // 3. Re-refresh deduplicates by GUID and inserts 0 new articles.
        let summary2 = refresh_core(
            &db,
            &client,
            None,
            Some(&scripts_dir),
            RefreshScope::Feed(ok_feed_id),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary2.new_articles, 0);
    }

    #[tokio::test]
    async fn podcast_prefilter_drops_complete_known_episodes_and_keeps_null_backfill() {
        let dir = std::env::temp_dir().join(format!(
            "papr-podcast-prefilter-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let db = DbPool::open(&db_path).unwrap();

        let feed_url = "https://example.com/podcast.xml";
        let feed_id = db
            .write(move |conn| {
                db::insert_feed(
                    conn,
                    feed_url,
                    None,
                    "Podcast",
                    None,
                    SourceType::Podcast,
                    None,
                )
                .unwrap()
            })
            .await;

        let complete_ep = db::NewArticle {
            guid: "ep-complete".into(),
            url: Some("https://example.com/ep-complete".into()),
            title: "Complete Episode".into(),
            duration_secs: Some(1200),
            transcript_url: Some("https://example.com/ep-complete.vtt".into()),
            transcript_type: Some("text/vtt".into()),
            chapters_url: Some("https://example.com/ep-complete.chapters.json".into()),
            chapters_json: Some("[]".into()),
            enclosures: vec![crate::models::Enclosure {
                url: "https://example.com/ep-complete.mp3".into(),
                mime_type: Some("audio/mpeg".into()),
                length: Some(1000),
            }],
            ..Default::default()
        };
        let partial_ep_initial = db::NewArticle {
            guid: "ep-partial".into(),
            url: Some("https://example.com/ep-partial".into()),
            title: "Partial Episode".into(),
            enclosures: vec![crate::models::Enclosure {
                url: "https://example.com/ep-partial.mp3".into(),
                mime_type: Some("audio/mpeg".into()),
                length: Some(2000),
            }],
            ..Default::default()
        };
        let tomb_ep = db::NewArticle {
            guid: "ep-tomb".into(),
            title: "Tombstoned Episode".into(),
            ..Default::default()
        };

        let seed = vec![complete_ep.clone(), partial_ep_initial];
        db.write_mut(move |conn| {
            let tx = conn.transaction().unwrap();
            db::upsert_articles_in_tx(
                &tx,
                feed_id,
                &seed,
                false,
                &[],
                db::BatchErrorMode::FailFast,
            )
            .unwrap();
            tx.execute(
                "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, 'ep-tomb')",
                rusqlite::params![feed_id],
            )
            .unwrap();
            tx.commit().unwrap();
        })
        .await;

        let partial_ep_backfill = db::NewArticle {
            guid: "ep-partial".into(),
            url: Some("https://example.com/ep-partial".into()),
            title: "Partial Episode".into(),
            duration_secs: Some(900),
            transcript_url: Some("https://example.com/ep-partial.vtt".into()),
            ..Default::default()
        };
        let fresh_ep = db::NewArticle {
            guid: "ep-fresh".into(),
            url: Some("https://example.com/ep-fresh".into()),
            title: "Fresh Episode".into(),
            ..Default::default()
        };

        let mut incoming = vec![complete_ep, partial_ep_backfill, tomb_ep, fresh_ep];
        filter_podcast_articles_for_commit(&db, feed_id, &mut incoming).await;
        let remaining_guids: Vec<&str> = incoming.iter().map(|a| a.guid.as_str()).collect();
        assert_eq!(remaining_guids, vec!["ep-partial", "ep-fresh"]);

        // Commit the filtered set and verify metadata backfill + new insert + feed fetch state.
        let rules: Arc<[crate::models::Rule]> = Arc::from([]);
        let mut effects = Vec::new();
        let inserted = commit_parsed_feed_if_fresh(
            &db,
            ParsedFeedCommit {
                feed_id,
                expected_url: feed_url,
                permanent_redirect: None,
                parsed: parse::ParsedFeed {
                    title: Some("Updated Podcast Title".into()),
                    site_url: None,
                    description: None,
                    icon: None,
                    has_audio_enclosure: true,
                    articles: incoming,
                },
                etag: Some("\"etag-2\"".into()),
                last_modified: None,
                refined: SourceType::Podcast,
                dedup: false,
                rules: &rules,
                chunk_warn: "podcast chunk",
                final_warn: "podcast feed",
            },
            &mut effects,
        )
        .await;
        assert_eq!(inserted, 1);

        let (partial_dur, feed_title, feed_etag): (Option<i64>, String, Option<String>) = db
            .read(move |conn| {
                let dur: Option<i64> = conn
                    .query_row(
                        "SELECT duration_secs FROM articles WHERE feed_id = ?1 AND guid = 'ep-partial'",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let (title, etag): (String, Option<String>) = conn
                    .query_row(
                        "SELECT title, etag FROM feeds WHERE id = ?1",
                        rusqlite::params![feed_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                (dur, title, etag)
            })
            .await;
        assert_eq!(partial_dur, Some(900));
        assert_eq!(feed_title, "Updated Podcast Title");
        assert_eq!(feed_etag.as_deref(), Some("\"etag-2\""));
    }

    #[tokio::test]
    async fn x_parser_prefilter_skips_upsert_for_existing_and_tombstoned_while_refreshing_enriched()
    {
        let dir = std::env::temp_dir().join(format!(
            "papr-x-prefilter-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let db = DbPool::open(&db_path).unwrap();

        let feed_id = db
            .write(|conn| {
                db::insert_feed(
                    conn,
                    "https://x.com/alice",
                    Some("https://x.com/alice"),
                    "@alice",
                    None,
                    SourceType::X,
                    None,
                )
                .unwrap()
            })
            .await;

        let existing_initial = db::NewArticle {
            guid: "tweet-existing".into(),
            url: Some("https://x.com/alice/status/1".into()),
            title: "Short tweet".into(),
            content_html: Some("<p>Short</p>".into()),
            body_text: "Short".into(),
            ..Default::default()
        };
        let rules: Arc<[crate::models::Rule]> = Arc::from([]);
        let seed_existing = existing_initial.clone();
        db.write_mut(move |conn| {
            let tx = conn.transaction().unwrap();
            db::upsert_article_collecting(&tx, feed_id, &seed_existing, false, &[]).unwrap();
            tx.execute(
                "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, 'tweet-tomb')",
                rusqlite::params![feed_id],
            )
            .unwrap();
            tx.commit().unwrap();
        })
        .await;

        let existing_enriched = db::NewArticle {
            guid: "tweet-existing".into(),
            url: Some("https://x.com/alice/status/1".into()),
            title: "Enriched Full Article".into(),
            content_html: Some("<article><p>Full enriched body</p></article>".into()),
            body_text: "Full enriched body".into(),
            ..Default::default()
        };
        let tombstoned_tweet = db::NewArticle {
            guid: "tweet-tomb".into(),
            url: Some("https://x.com/alice/status/2".into()),
            title: "Deleted Tweet".into(),
            ..Default::default()
        };
        let unseen_tweet = db::NewArticle {
            guid: "tweet-new".into(),
            url: Some("https://x.com/alice/status/3".into()),
            title: "Brand New Tweet".into(),
            content_html: Some("<p>New</p>".into()),
            body_text: "New".into(),
            ..Default::default()
        };

        let (inserted, failed_enriched, _effects) = commit_x_parser_tweets(
            &db,
            feed_id,
            "alice",
            "Alice",
            vec![
                (existing_enriched, true, "1".into()),
                (tombstoned_tweet, true, "2".into()),
                (unseen_tweet, false, "3".into()),
            ],
            false,
            &rules,
        )
        .await;

        assert_eq!(inserted, 1, "only the unseen tweet should be inserted");
        assert!(
            failed_enriched.is_empty(),
            "enriched existing tweet refreshed and tombstoned tweet skipped cleanly"
        );

        let (existing_title, tomb_exists, new_exists): (String, bool, bool) = db
            .read(move |conn| {
                let title: String = conn
                    .query_row(
                        "SELECT title FROM articles WHERE feed_id = ?1 AND guid = 'tweet-existing'",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let tomb: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1 AND guid = 'tweet-tomb'",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                let fresh: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1 AND guid = 'tweet-new'",
                        rusqlite::params![feed_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                (title, tomb > 0, fresh > 0)
            })
            .await;

        assert_eq!(existing_title, "Enriched Full Article");
        assert!(!tomb_exists, "tombstoned tweet must not be resurrected");
        assert!(new_exists, "unseen tweet must be inserted");
    }

    #[tokio::test]
    async fn poll_xiaohongshu_feeds_skips_when_circuit_breaker_open() {
        let dir = tempfile::tempdir().unwrap();
        let db = db::DbPool::open(&dir.path().join("xhs-cb.db")).unwrap();

        let feed_url =
            "https://www.xiaohongshu.com/user/profile/5a0000000000000000000001".to_string();
        let feed_url_db = feed_url.clone();
        let feed_id = db
            .write(move |conn| {
                db::set_setting(
                    conn,
                    "parsers",
                    r#"{"xiaohongshu":{"enabled":true,"cookie":"a1=abc; web_session=xyz"}}"#,
                )
                .unwrap();
                let mut xhs_state = parsers::xiaohongshu::XhsState::load(conn);
                xhs_state.trip_circuit_breaker(
                    parsers::xiaohongshu::CODE_BLOCKED,
                    "slider captcha",
                );
                xhs_state.save(conn);

                conn.execute(
                    "INSERT INTO feeds (feed_url, title, source_type) VALUES (?1, 'XHS User', 'xiaohongshu')",
                    rusqlite::params![feed_url_db],
                )
                .unwrap();
                conn.last_insert_rowid()
            })
            .await;

        let rules: Arc<[crate::models::Rule]> = Arc::from(Vec::new());
        let mut post_effects = Vec::new();
        let outcome = poll_xiaohongshu_feeds(
            &db,
            None,
            // `ParserFeed` is `(feed_id, source_type, feed_url)`.
            vec![(feed_id, parsers::XIAOHONGSHU.to_string(), feed_url)],
            false,
            &rules,
            &mut post_effects,
        )
        .await;

        assert_eq!(outcome.new_articles, 0);
        assert!(outcome.skipped_by_breaker);
        assert!(post_effects.is_empty());
        let fetch_error: Option<String> = db
            .read(move |conn| {
                conn.query_row(
                    "SELECT fetch_error FROM feeds WHERE id = ?1",
                    rusqlite::params![feed_id],
                    |r| r.get(0),
                )
                .unwrap()
            })
            .await;
        assert!(
            fetch_error.is_none(),
            "open circuit breaker must skip polling without recording a fetch error"
        );
    }

    /// Temp DB with `n` enabled Xiaohongshu feeds: `(dir, pool, feeds)`.
    async fn setup_xhs(n: usize) -> (tempfile::TempDir, DbPool, Vec<db::ParserFeed>) {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("xhs-tests.db")).unwrap();
        let feeds = db
            .write(move |conn| {
                db::set_setting(conn, "parsers", r#"{"xiaohongshu":{"enabled":true}}"#).unwrap();
                (1..=n)
                    .map(|i| {
                        let url =
                            format!("https://www.xiaohongshu.com/user/profile/{i:024x}");
                        conn.execute(
                            "INSERT INTO feeds (feed_url, title, source_type) VALUES (?1, 'XHS User', 'xiaohongshu')",
                            rusqlite::params![url],
                        )
                        .unwrap();
                        (
                            conn.last_insert_rowid(),
                            parsers::XIAOHONGSHU.to_string(),
                            url.clone(),
                        )
                    })
                    .collect()
            })
            .await;
        (dir, db, feeds)
    }

    #[tokio::test]
    async fn xhs_runtime_missing_records_fast_without_throttle_or_backoff() {
        let (_dir, db, feeds) = setup_xhs(2).await;
        let rules: Arc<[crate::models::Rule]> = Arc::from(Vec::new());
        let started = std::time::Instant::now();
        let outcome =
            poll_xiaohongshu_feeds(&db, None, feeds.clone(), false, &rules, &mut Vec::new()).await;
        let elapsed = started.elapsed();

        assert_eq!(outcome.new_articles, 0);
        assert!(!outcome.skipped_by_breaker);
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "wasted {elapsed:?} of throttle sleep although no request could be made"
        );
        for (feed_id, _, _) in &feeds {
            let feed_id = *feed_id;
            db.write(move |conn| {
                let (fetch_error, failures, next_retry, paused): (
                    Option<String>,
                    i64,
                    Option<String>,
                    Option<String>,
                ) = conn
                    .query_row(
                        "SELECT fetch_error, consecutive_failures, next_retry_at, auto_paused_at FROM feeds WHERE id = ?1",
                        rusqlite::params![feed_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .unwrap();
                assert_eq!(
                    fetch_error.as_deref(),
                    Some(parsers::xiaohongshu::CODE_BROWSER_RUNTIME_MISSING)
                );
                // Nothing waiting can fix: no backoff, never auto-pause.
                assert_eq!(failures, 0);
                assert!(next_retry.is_none() && paused.is_none());
            })
            .await;
        }
    }

    #[test]
    fn xhs_cycle_plan_skips_then_probes_once_per_cooldown_then_polls() {
        let now = chrono::Utc::now();
        let mut st = parsers::xiaohongshu::XhsState::default();
        assert_eq!(plan_xhs_cycle(&st, now), XhsCyclePlan::Poll);

        st.trip_circuit_breaker(parsers::xiaohongshu::CODE_BLOCKED, "captcha");
        assert_eq!(plan_xhs_cycle(&st, now), XhsCyclePlan::Skip);
        let probe_at = now + chrono::TimeDelta::minutes(16);
        assert_eq!(plan_xhs_cycle(&st, probe_at), XhsCyclePlan::Probe);

        // Once started, the window is reserved: never a second probe early.
        st.begin_circuit_probe(probe_at);
        assert_eq!(
            plan_xhs_cycle(&st, probe_at + chrono::TimeDelta::minutes(1)),
            XhsCyclePlan::Skip
        );
        assert_eq!(
            plan_xhs_cycle(&st, probe_at + chrono::TimeDelta::minutes(16)),
            XhsCyclePlan::Probe
        );

        st.clear_circuit_breaker();
        assert_eq!(plan_xhs_cycle(&st, now), XhsCyclePlan::Poll);
    }

    #[tokio::test]
    async fn open_circuit_keeps_an_xhs_only_due_refresh_idle() {
        let (_dir, db, _feeds) = setup_xhs(1).await;
        db.write(move |conn| {
            let mut st = parsers::xiaohongshu::XhsState::load(conn);
            st.trip_circuit_breaker(parsers::xiaohongshu::CODE_BLOCKED, "slider captcha");
            st.save(conn);
        })
        .await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for _ in 0..2 {
            let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
                .await
                .unwrap();
            assert!(
                !summary.ran,
                "a cycle whose only due work was skipped by the breaker did nothing and must read as idle"
            );
        }
    }

    #[tokio::test]
    async fn breaker_recovery_puts_backoff_and_paused_xhs_feeds_back_in_rotation() {
        let (_dir, db, feeds) = setup_xhs(1).await;
        let feed_id = feeds[0].0;
        db.write(move |conn| {
            // Repeated failures left the feed in backoff and auto-paused.
            for _ in 0..db::AUTO_PAUSE_FAILURE_THRESHOLD {
                db::set_feed_error(conn, feed_id, parsers::xiaohongshu::CODE_BLOCKED).unwrap();
            }
            let due = |conn: &Connection| {
                db::parser_feeds_due_for_refresh(conn, 30)
                    .unwrap()
                    .iter()
                    .any(|(id, _, _)| *id == feed_id)
            };
            assert!(!due(conn));

            // Closing the breaker (reset, cookie sync or a clean probe) must
            // make the feed pollable again right away.
            assert_eq!(db::recover_xiaohongshu_feeds(conn).unwrap(), 1);
            assert!(due(conn));
            let paused: Option<String> = conn
                .query_row(
                    "SELECT auto_paused_at FROM feeds WHERE id = ?1",
                    rusqlite::params![feed_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(paused.is_none());
            // Other source types are not touched.
            conn.execute(
                "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/rss', 'RSS', 'rss')",
                [],
            )
            .unwrap();
            let rss = conn.last_insert_rowid();
            db::set_feed_error(conn, rss, "boom").unwrap();
            db::recover_xiaohongshu_feeds(conn).unwrap();
            let rss_error: Option<String> = conn
                .query_row(
                    "SELECT fetch_error FROM feeds WHERE id = ?1",
                    rusqlite::params![rss],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(rss_error.as_deref(), Some("boom"));
        })
        .await;
    }

    fn seed_feed_with_articles(
        conn: &Connection,
        feed_url: &str,
        now: chrono::DateTime<chrono::Utc>,
        article_offsets: &[chrono::TimeDelta],
        fetched_ago: chrono::TimeDelta,
    ) -> i64 {
        let feed_id = db::insert_feed(
            conn,
            feed_url,
            None,
            "Test Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        for (idx, offset) in article_offsets.iter().enumerate() {
            conn.execute(
                "INSERT INTO articles (feed_id, guid, title, published_at, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    feed_id,
                    format!("guid-{idx}"),
                    format!("Article {idx}"),
                    (now - *offset).to_rfc3339(),
                    now.format("%Y-%m-%d %H:%M:%S").to_string(),
                ],
            )
            .unwrap();
        }
        conn.execute(
            "UPDATE feeds SET last_fetched_at = ?2 WHERE id = ?1",
            rusqlite::params![
                feed_id,
                (now - fetched_ago).format("%Y-%m-%d %H:%M:%S").to_string()
            ],
        )
        .unwrap();
        feed_id
    }

    #[tokio::test]
    async fn due_refresh_signals_maintenance_when_all_feeds_are_low_frequency() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("maintenance_due.db")).unwrap();
        let now = chrono::Utc::now();
        db.write(move |conn| {
            db::set_setting(conn, "refresh_interval_min", "30").unwrap();
            // Weekly publishing cadence -> adaptive interval clamps to 1440m.
            let offsets: Vec<chrono::TimeDelta> =
                (1..=5).map(|i| chrono::TimeDelta::days(i * 7)).collect();
            seed_feed_with_articles(
                conn,
                "https://example.com/low-frequency.xml",
                now,
                &offsets,
                chrono::TimeDelta::hours(2),
            );
        })
        .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // No maintenance run recorded yet: the idle cycle must still tell the
        // scheduler to run its maintenance tail (sync / prefetch / cache prune).
        let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
            .await
            .unwrap();
        assert!(!summary.ran, "low-frequency feed must not be fetched");
        assert!(
            summary.maintenance_due,
            "maintenance must still be due on an idle cycle"
        );

        // Once the tail has run and stamped the timestamp, the next idle tick
        // within the global interval stays genuinely idle.
        let now_ts = chrono::Utc::now().timestamp();
        db.write(move |conn| {
            db::set_setting(conn, MAINTENANCE_LAST_RUN_KEY, &now_ts.to_string()).unwrap();
        })
        .await;
        let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
            .await
            .unwrap();
        assert!(!summary.ran);
        assert!(
            !summary.maintenance_due,
            "maintenance must wait a full global interval"
        );

        // After the global interval elapses, maintenance is due again even
        // though the feed is still not due.
        let stale_ts = chrono::Utc::now().timestamp() - 31 * 60;
        db.write(move |conn| {
            db::set_setting(conn, MAINTENANCE_LAST_RUN_KEY, &stale_ts.to_string()).unwrap();
        })
        .await;
        let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
            .await
            .unwrap();
        assert!(!summary.ran);
        assert!(summary.maintenance_due);
    }

    #[tokio::test]
    async fn due_refresh_with_refresh_off_uses_legacy_path_and_stays_idle() {
        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("refresh_off.db")).unwrap();
        let now = chrono::Utc::now();
        db.write(move |conn| {
            db::set_setting(
                conn,
                "refresh_interval_min",
                &db::REFRESH_OFF_MINUTES.to_string(),
            )
            .unwrap();
            seed_feed_with_articles(
                conn,
                "https://example.com/feed.xml",
                now,
                &[],
                chrono::TimeDelta::hours(2),
            );
        })
        .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
            .await
            .unwrap();
        assert!(
            !summary.ran,
            "refresh off must exclude feeds without a manual interval"
        );
        assert!(
            !summary.maintenance_due,
            "refresh off must not trigger maintenance"
        );
    }

    #[tokio::test]
    async fn due_refresh_fetches_high_frequency_feed_before_global_interval() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let rss_body = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Fast Feed</title>
    <link>https://fast.example.com</link>
    <item>
      <guid>fast-1</guid>
      <title>Fast Article</title>
      <link>https://fast.example.com/1</link>
      <description>Fast body</description>
    </item>
  </channel>
</rss>"#;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        let body_owned = rss_body.to_string();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_owned.len(),
                body_owned
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let db = DbPool::open(&dir.path().join("due_fast.db")).unwrap();
        let feed_url = format!("http://{addr}/feed.xml");
        let now = chrono::Utc::now();
        db.write(move |conn| {
            db::set_setting(conn, "refresh_interval_min", "30").unwrap();
            // Articles every 10 minutes -> adaptive interval 5m.
            let offsets: Vec<chrono::TimeDelta> = (1..=5)
                .map(|i| chrono::TimeDelta::minutes(i * 10))
                .collect();
            // Fetched 11 minutes ago: past 5m + <=5m stagger, but well before
            // the 30m global interval.
            seed_feed_with_articles(
                conn,
                &feed_url,
                now,
                &offsets,
                chrono::TimeDelta::minutes(11),
            );
        })
        .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let summary = refresh_core(&db, &client, None, None, RefreshScope::Due, |_| {})
            .await
            .unwrap();
        server.await.unwrap();
        assert!(
            summary.ran,
            "high-frequency feed must be fetched before the global interval"
        );
    }
}
