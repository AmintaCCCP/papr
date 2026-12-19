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
use crate::error::AppResult;
use crate::ingestion::newsletter;
use crate::ingestion::parsers::transport::jittered_delay_ms;
use crate::ingestion::parsers::{self, kuaishou, x, xiaohongshu};
use crate::ingestion::rsshub::{self, engine::EngineManager};
use crate::ingestion::{fetch, html_selector, parse};
use crate::models::{HtmlSelectorRecipe, RefreshProgress, SourceType};
use rusqlite::Connection;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

/// Wall-clock cap for polling one newsletter mailbox over IMAP. Generous enough
/// for a slow mailbox with large messages, short enough that a wedged server
/// never stalls the refresh cycle. Shared with the interactive
/// `add_newsletter_source` probe so a hung server can't hang the Add dialog.
pub const NEWSLETTER_POLL_TIMEOUT_SECS: u64 = 90;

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
    /// Post-commit rule side effects (`notify` / `webhook`) for newly inserted
    /// articles, dispatched asynchronously after ingestion commits.
    pub post_commit_effects: Vec<db::PostCommitRuleEffect>,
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
    NotModified,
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
        etag: Option<String>,
        last_modified: Option<String>,
    },
    Failed(String),
}

async fn fetch_one(
    client: &reqwest::Client,
    url: &str,
    etag: Option<String>,
    last_modified: Option<String>,
) -> Outcome {
    match fetch::conditional_get(client, url, etag.as_deref(), last_modified.as_deref()).await {
        Ok(fetch::Fetched::NotModified) => Outcome::NotModified,
        Ok(fetch::Fetched::Body {
            bytes,
            doc_url,
            etag,
            last_modified,
        }) => match parse::parse_feed_raw(&bytes, &doc_url) {
            Ok(raw_feed) => Outcome::Updated {
                raw_feed: Box::new(raw_feed),
                doc_url,
                etag,
                last_modified,
            },
            Err(e) => Outcome::Failed(e.to_string()),
        },
        Err(e) => Outcome::Failed(e.to_string()),
    }
}

/// Look up known/tombstoned GUIDs under the DB read lock, release the lock,
/// and materialize only unseen entries from `raw_feed`.
async fn materialize_unseen_feed(
    db: &DbPool,
    feed_id: i64,
    raw_feed: parse::RawParsedFeed,
) -> parse::ParsedFeed {
    let candidates = raw_feed.candidate_guids();
    let known = if candidates.is_empty() {
        std::collections::HashSet::new()
    } else {
        db.read(move |conn| {
            db::filter_known_or_tombstoned_guids(conn, feed_id, &candidates).unwrap_or_default()
        })
        .await
    };
    raw_feed.materialize(&known)
}

/// Pre-filter fetched RFC822 newsletter messages by GUID against SQLite, then
/// parse/sanitize only unseen messages outside the DB lock and upsert them.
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
    // Parse only unseen messages *outside* the DB lock — `email_to_article`
    // sanitizes HTML and is CPU-bound, so running it under the lock would
    // starve concurrent queries.
    let articles: Vec<_> = candidates
        .into_iter()
        .filter(|(_, guid)| !known.contains(guid))
        .filter_map(|(idx, _)| newsletter::email_to_article(&messages[idx]))
        .map(|p| p.article)
        .collect();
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
    scope: RefreshScope,
    mut on_event: impl FnMut(RefreshProgress),
) -> AppResult<RefreshSummary> {
    let (
        feeds,
        newsletters,
        parser_feeds,
        rsshub_feeds,
        html_selector_feeds,
        concurrency,
        dedup,
        rules,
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
            let (feeds, newsletters, parser_feeds, rsshub_feeds, html_selector_feeds) = match scope {
                RefreshScope::All => (
                    db::feeds_to_refresh(conn)?,
                    db::newsletter_sources_to_poll(conn).unwrap_or_default(),
                    db::parser_feeds_to_refresh(conn).unwrap_or_default(),
                    db::rsshub_feeds_to_refresh(conn).unwrap_or_default(),
                    db::html_selector_feeds_to_refresh(conn).unwrap_or_default(),
                ),
                RefreshScope::Due => (
                    db::feeds_due_for_refresh(conn, global_min)?,
                    db::newsletter_sources_due_to_poll(conn, global_min).unwrap_or_default(),
                    db::parser_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                    db::rsshub_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                    db::html_selector_feeds_due_for_refresh(conn, global_min).unwrap_or_default(),
                ),
                // The HTTP fetch set excludes newsletter / parser / rsshub / html_selector
                // sources (`NOT IN NON_HTTP_SOURCE_TYPES` in the queries), so each is
                // polled by its own leg below instead.
                RefreshScope::Feed(id) => (
                    db::feeds_to_refresh_for_feed(conn, id)?,
                    db::newsletter_sources_for_feed(conn, id).unwrap_or_default(),
                    db::parser_feeds_for_feed(conn, id).unwrap_or_default(),
                    db::rsshub_feeds_for_feed(conn, id).unwrap_or_default(),
                    db::html_selector_feeds_for_feed(conn, id).unwrap_or_default(),
                ),
                RefreshScope::Folder(id) => (
                    db::feeds_to_refresh_in_folder(conn, id)?,
                    db::newsletter_sources_in_folder(conn, id).unwrap_or_default(),
                    db::parser_feeds_in_folder(conn, id).unwrap_or_default(),
                    db::rsshub_feeds_in_folder(conn, id).unwrap_or_default(),
                    db::html_selector_feeds_in_folder(conn, id).unwrap_or_default(),
                ),
            };
            let concurrency =
                db::setting_parsed::<i64>(conn, "net_concurrency", 6).clamp(1, 16) as usize;
            let dedup = db::setting_flag(conn, "dedup_enabled", false);
            let rules: Arc<[crate::models::Rule]> = db::active_rules(conn).unwrap_or_default().into();
            Ok((
                feeds,
                newsletters,
                parser_feeds,
                rsshub_feeds,
                html_selector_feeds,
                concurrency,
                dedup,
                rules,
            ))
        })
        .await?;

    // Nothing due this cycle: emit a no-op Started/Finished and bow out before
    // the heavier tail. The manual refresh (scope All) always runs the pipeline.
    if scope == RefreshScope::Due
        && feeds.is_empty()
        && newsletters.is_empty()
        && parser_feeds.is_empty()
        && rsshub_feeds.is_empty()
        && html_selector_feeds.is_empty()
    {
        on_event(RefreshProgress::Started { total: 0 });
        on_event(RefreshProgress::Finished { new_articles: 0 });
        return Ok(RefreshSummary {
            new_articles: 0,
            ran: false,
            post_commit_effects: Vec::new(),
        });
    }

    on_event(RefreshProgress::Started { total: feeds.len() });

    let sem = Arc::new(Semaphore::new(concurrency));
    // The feed URL travels back out alongside the outcome — `refine_source_type`
    // needs it for the Mastodon `/@user.rss` pattern check below.
    let mut set: JoinSet<(i64, String, Outcome)> = JoinSet::new();
    for (id, url, etag, last_modified) in feeds {
        let client = client.clone();
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await;
            let outcome = fetch_one(&client, &url, etag, last_modified).await;
            (id, url, outcome)
        });
    }

    let mut post_commit_effects: Vec<db::PostCommitRuleEffect> = Vec::new();
    let mut total_new = 0usize;
    while let Some(joined) = set.join_next().await {
        let Ok((feed_id, feed_url, outcome)) = joined else {
            continue;
        };
        // Edit-guard: a feed re-pointed while this fetch was in flight (the
        // edit-feed dialog) must not receive the old URL's outcome — every
        // write below keys on `feed_id` alone, so a stale result would
        // overwrite the new address's articles, metadata and revalidators
        // with the old document's. Re-read the address under the same write
        // lock the outcome is applied through; a mismatch (or a row that has
        // since been deleted) drops the result as if the feed never answered.
        let stale = db
            .write(move |conn| {
                db::feed_url_by_id(conn, feed_id)
                    .ok()
                    .flatten()
                    .is_none_or(|current| current != feed_url)
            })
            .await;
        if stale {
            on_event(RefreshProgress::FeedDone {
                feed_id,
                new_articles: 0,
                error: None,
            });
            continue;
        }
        let mut new_here = 0usize;
        let mut error: Option<String> = None;

        match outcome {
            Outcome::NotModified => {
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            Outcome::Failed(e) => {
                let err_msg = e.clone();
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &err_msg);
                })
                .await;
                error = Some(e);
            }
            Outcome::Updated {
                raw_feed,
                doc_url,
                etag,
                last_modified,
            } => {
                let parsed = materialize_unseen_feed(db, feed_id, *raw_feed).await;
                new_here += upsert_articles(
                    db,
                    feed_id,
                    &parsed.articles,
                    dedup,
                    &rules,
                    "rss",
                    &mut post_commit_effects,
                )
                .await;
                // Promote a still-generic `'rss'` feed to its real kind now that
                // the parsed document reveals it (audio enclosures → podcast,
                // `/@user.rss` → mastodon). Classified against the document's
                // final address — the URL redirects and challenge hops landed
                // at — not the address the fetch was launched from. A no-op for
                // an already classified feed.
                let refined = parse::refine_source_type(SourceType::Rss, &parsed, &doc_url);
                db.write(move |conn| {
                    let _ = db::update_feed_meta(
                        conn,
                        feed_id,
                        parsed.title.as_deref(),
                        parsed.site_url.as_deref(),
                        parsed.description.as_deref(),
                        parsed.icon.as_deref(),
                    );
                    let _ = db::set_feed_fetch_state(
                        conn,
                        feed_id,
                        etag.as_deref(),
                        last_modified.as_deref(),
                        None,
                    );
                    let _ = db::refine_feed_source_type(conn, feed_id, refined);
                })
                .await;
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

    // Parser feeds: fetch each X timeline through the built-in X parser, same
    // cadence as the RSS refresh above.
    total_new +=
        poll_parsers(db, client, parser_feeds, dedup, &rules, &mut post_commit_effects).await;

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

    // Retention: drop old read articles when a finite window is configured. The
    // DELETE scans the whole table, so throttle it to once per day rather than
    // running on every refresh cycle.
    db.write(|conn| {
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
                        let _ = db::set_setting(conn, "retention_last_run", &now.to_string());
                    }
                    Err(e) => log::warn!("retention cleanup failed: {e}"),
                }
            }
        }
    })
    .await;

    on_event(RefreshProgress::Finished {
        new_articles: total_new,
    });
    Ok(RefreshSummary {
        new_articles: total_new,
        ran: true,
        post_commit_effects,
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
                Ok(fetch::Fetched::NotModified) => HtmlOutcome::NotModified,
                Ok(fetch::Fetched::Body {
                    bytes,
                    doc_url,
                    etag,
                    last_modified,
                }) => {
                    let html = fetch::decode_html(&bytes, None);
                    match html_selector::extract_articles(&html, &doc_url, &recipe) {
                        Ok(extracted) if extracted.articles.is_empty() => {
                            HtmlOutcome::Failed("htmlNoItemsMatched".to_string())
                        }
                        Ok(extracted) => HtmlOutcome::Updated {
                            articles: extracted.articles,
                            etag,
                            last_modified,
                        },
                        Err(e) => HtmlOutcome::Failed(e.to_string()),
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
                log::warn!("html_selector poll failed (feed {feed_id}): {err_msg}");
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
                total_new += ingest_newsletter_messages(
                    db,
                    feed_id,
                    &messages,
                    dedup,
                    rules,
                    post_effects,
                )
                .await;
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            Err(e) => {
                log::warn!("newsletter poll failed (feed {feed_id}): {e}");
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
async fn poll_parsers(
    db: &DbPool,
    client: &reqwest::Client,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    if feeds.is_empty() {
        return 0;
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

    let mut total_new = 0usize;
    if !by_x.is_empty() {
        total_new += poll_x_feeds(db, client, by_x, dedup, rules, post_effects).await;
    }
    // The xiaohongshu / kuaishou legs need the dedicated parser client: the
    // shared feed client runs a cookie jar that would overwrite their
    // explicitly-built Cookie headers, and follows redirects their flows must
    // inspect instead.
    if !by_xiaohongshu.is_empty() || !by_kuaishou.is_empty() {
        let parser_client = db.read(fetch::build_parser_client).await;
        if !by_xiaohongshu.is_empty() {
            total_new += poll_xiaohongshu_feeds(
                db,
                &parser_client,
                by_xiaohongshu,
                dedup,
                rules,
                post_effects,
            )
            .await;
        }
        if !by_kuaishou.is_empty() {
            total_new += poll_kuaishou_feeds(
                db,
                &parser_client,
                by_kuaishou,
                dedup,
                rules,
                post_effects,
            )
            .await;
        }
    }
    total_new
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
                let handle_for_tx = handle.clone();
                let rules_for_tx = Arc::clone(rules);
                let (feed_new, to_unmark, feed_effects) = db
                    .write(move |conn| -> (usize, Vec<String>, Vec<db::PostCommitRuleEffect>) {
                        match conn.unchecked_transaction() {
                            Ok(tx) => {
                                migrate_x_feed_title_if_needed(
                                    &tx,
                                    feed_id,
                                    &handle_for_tx,
                                    &page.profile.display_name,
                                );
                                let matcher = match crate::topics::TopicBatchMatcher::load(&tx) {
                                    Ok(m) => Some(m),
                                    Err(e) => {
                                        log::warn!(
                                            "x parser: topic matcher load failed (feed {feed_id}): {e}"
                                        );
                                        None
                                    }
                                };
                                let mut feed_new = 0usize;
                                let mut feed_effects: Vec<db::PostCommitRuleEffect> = Vec::new();
                                let mut failed_enriched: Vec<String> = Vec::new();
                                for tweet in &page.tweets {
                                    let article = x::tweet_to_article(tweet);
                                    let mut write_ok = false;
                                    let upsert_res = match matcher.as_ref() {
                                        Some(m) => db::upsert_article_with_matcher_collecting(
                                            &tx,
                                            feed_id,
                                            &article,
                                            dedup,
                                            &rules_for_tx,
                                            m,
                                        ),
                                        None => db::upsert_article_collecting(
                                            &tx,
                                            feed_id,
                                            &article,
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
                                            // Re-render rows that already existed: without this a
                                            // tweet stored before a renderer change or before its
                                            // full article was fetched keeps the old markup.
                                            let refresh_res = match matcher.as_ref() {
                                                Some(m) => {
                                                    db::refresh_parser_article_with_status_and_matcher(
                                                        &tx,
                                                        feed_id,
                                                        &article,
                                                        &rules_for_tx,
                                                        m,
                                                    )
                                                }
                                                None => db::refresh_parser_article_with_status(
                                                    &tx,
                                                    feed_id,
                                                    &article,
                                                    &rules_for_tx,
                                                ),
                                            };
                                            match refresh_res {
                                                Ok(
                                                    db::ParserRefreshOutcome::Updated
                                                    | db::ParserRefreshOutcome::Unchanged,
                                                ) => write_ok = true,
                                                Ok(db::ParserRefreshOutcome::NotFound) => {}
                                                Err(e) => {
                                                    log::warn!(
                                                        "x parser: refresh_parser_article failed (feed {feed_id}, guid {}): {e}",
                                                        article.guid
                                                    );
                                                }
                                            }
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
                                    if !write_ok && tweet.is_article {
                                        failed_enriched.push(tweet.id.clone());
                                    }
                                }
                                let _ = db::touch_feed(&tx, feed_id);
                                match tx.commit() {
                                    Ok(()) => (feed_new, failed_enriched, feed_effects),
                                    Err(e) => {
                                        log::warn!(
                                            "x parser: batch commit failed (feed {feed_id}): {e}"
                                        );
                                        let all_enriched = page
                                            .tweets
                                            .iter()
                                            .filter(|t| t.is_article)
                                            .map(|t| t.id.clone())
                                            .collect();
                                        (0, all_enriched, Vec::new())
                                    }
                                }
                            }
                            Err(e) => {
                                log::warn!(
                                    "x parser: batch transaction start failed (feed {feed_id}): {e}"
                                );
                                let all_enriched = page
                                    .tweets
                                    .iter()
                                    .filter(|t| t.is_article)
                                    .map(|t| t.id.clone())
                                    .collect();
                                (0, all_enriched, Vec::new())
                            }
                        }
                    })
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
    client: &reqwest::Client,
    feeds: Vec<db::ParserFeed>,
    dedup: bool,
    rules: &Arc<[crate::models::Rule]>,
    post_effects: &mut Vec<db::PostCommitRuleEffect>,
) -> usize {
    let Some((cookie, mut state)) = db
        .read(|conn| {
            let tx = conn.unchecked_transaction().ok();
            let conn = tx.as_deref().unwrap_or(conn);
            if !parsers::parser_enabled(conn, parsers::XIAOHONGSHU) {
                return None;
            }
            Some((
                parsers::cookie_credentials(conn, parsers::XIAOHONGSHU),
                xiaohongshu::XhsState::load(conn),
            ))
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

        // ── pending retry phase (earlier cycles' backlog, cookie mode) ──
        // The backlog belongs to cookie mode only: without a cookie the
        // entries stay queued untouched (no detail traffic — the anonymous
        // contract reads profile cards alone), and the queue keeps its
        // entries for when a cookie arrives.
        //
        // The guid is the one the original card row stored: the detail page's
        // title/time may differ from the card's, so the retry article pins it
        // instead of recomputing.
        let mut retried: Vec<db::NewArticle> = Vec::new();
        let mut detail_attempts = 0usize;
        if cookie.is_some() {
            for pending in state.take(feed_id, xiaohongshu::MAX_DETAILS_PER_REFRESH) {
                let Some(token) = pending.xsec_token.as_deref() else {
                    continue;
                };
                // The budget counts *attempts*, not successes: ten upstream
                // failures must leave nothing left for this cycle, not open
                // a second window.
                detail_attempts += 1;
                xiaohongshu::pace_details().await;
                match xiaohongshu::fetch_note_detail(
                    client,
                    &pending.note_id,
                    token,
                    cookie.as_deref().unwrap_or_default(),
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
                        // Re-queue for the next cycle.
                        state.enqueue(
                            feed_id,
                            xiaohongshu::XhsPendingNote {
                                note_id: pending.note_id.clone(),
                                xsec_token: pending.xsec_token.clone(),
                                guid: pending.guid.clone(),
                            },
                        );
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
            // Upgraded rows carry the full text the card row lacked — push
            // the refreshed markup (and enclosures) into them.
            let rules_for_tx = Arc::clone(rules);
            db.write(move |conn| {
                if let Err(e) = db::refresh_parser_articles_batch(
                    conn,
                    feed_id,
                    &retried,
                    &rules_for_tx,
                    false,
                ) {
                    log::warn!(
                        "xiaohongshu parser: retry batch refresh failed (feed {feed_id}): {e}"
                    );
                }
            })
            .await;
        }

        // ── fresh profile page phase ─────────────────────────────────────
        match xiaohongshu::fetch_user_notes(client, &profile_id, cookie.as_deref()).await {
            Ok(page) => {
                let profile_url = feed_url.clone();
                let known = existing_guids(db, feed_id, &profile_id, &page.notes).await;
                let mut articles: Vec<db::NewArticle> = Vec::with_capacity(page.notes.len());
                // Rows ingested as genuinely new this cycle — the only ones
                // whose markup `refresh_parser_article` may rewrite. Re-running
                // it over existing rows would replace a stored full-text body
                // with the card the profile page ships.
                let mut fresh: Vec<db::NewArticle> = Vec::new();
                // The per-cycle budget counts *detail attempts*, not cards,
                // and is shared with the retry phase above: a page of existing
                // cards must not eat it before the first genuinely new note
                // gets its full text.
                let mut details_used = detail_attempts;
                for note in &page.notes {
                    let guid = xiaohongshu::note_guid(&profile_id, note);
                    let is_new = !known.contains(&guid);
                    let detail = if xiaohongshu::detail_fetchable(note, cookie.as_deref())
                        && is_new
                        && details_used < xiaohongshu::MAX_DETAILS_PER_REFRESH
                    {
                        details_used += 1;
                        xiaohongshu::pace_details().await;
                        match xiaohongshu::fetch_note_detail(
                            client,
                            note.note_id.as_deref().unwrap_or_default(),
                            note.xsec_token.as_deref().unwrap_or_default(),
                            cookie.as_deref().unwrap_or_default(),
                        )
                        .await
                        {
                            Ok(parsed) => Some(parsed),
                            Err(e) => {
                                log::warn!(
                                    "xiaohongshu parser: note detail failed ({}): {e}",
                                    note.note_id.as_deref().unwrap_or("?")
                                );
                                None
                            }
                        }
                    } else {
                        None
                    };
                    // A new note whose detail was capped or failed joins the
                    // pending queue so a later refresh retries the full text.
                    // Re-enqueues are deduped by note id in `enqueue`.
                    if detail.is_none()
                        && xiaohongshu::detail_fetchable(note, cookie.as_deref())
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
                db.write(move |conn| {
                    if let Err(e) = db::refresh_parser_articles_batch(
                        conn,
                        feed_id,
                        &fresh,
                        &rules_for_tx,
                        true,
                    ) {
                        log::warn!(
                            "xiaohongshu parser: fresh batch refresh failed (feed {feed_id}): {e}"
                        );
                    }
                })
                .await;
            }
            Err(e) => {
                log::warn!("xiaohongshu parser: profile fetch failed for {profile_id}: {e}");
                let message = e.code().map(String::from).unwrap_or_else(|| e.to_string());
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &message);
                })
                .await;
            }
        }
    }
    // Merge-save: this leg held the state across many network waits, during
    // which `add_xiaohongshu_feed` may have persisted entries for other
    // feeds. Overwrite only the queues this leg actually processed and keep
    // the rest of the latest blob.
    db.write(move |conn| {
        let mut latest = xiaohongshu::XhsState::load(conn);
        for (feed_id, queue) in &state.pending {
            latest.pending.insert(*feed_id, queue.clone());
        }
        latest.save(conn);
    })
    .await;
    total_new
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
                        log::warn!(
                            "kuaishou parser: batch refresh failed (feed {feed_id}): {e}"
                        );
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
            let outcome = match fetch::conditional_get(
                &client,
                &target,
                etag.as_deref(),
                last_modified.as_deref(),
            )
            .await
            {
                Ok(fetch::Fetched::NotModified) => Outcome::NotModified,
                Ok(fetch::Fetched::Body {
                    bytes,
                    doc_url,
                    etag,
                    last_modified,
                }) => match parse::parse_feed_raw(&bytes, &doc_url) {
                    Ok(raw_feed) => Outcome::Updated {
                        raw_feed: Box::new(raw_feed),
                        doc_url,
                        etag,
                        last_modified,
                    },
                    // The document came back but is not a feed: a login page,
                    // a rate-limit notice, an HTML error from the route.
                    Err(_) => Outcome::Failed(rsshub::engine::CODE_ROUTE_FETCH.to_string()),
                },
                Err(_) => Outcome::Failed(rsshub::engine::CODE_ROUTE_FETCH.to_string()),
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
            Outcome::NotModified => {
                db.write(move |conn| {
                    let _ = db::touch_feed(conn, feed_id);
                })
                .await;
            }
            Outcome::Failed(e) => {
                db.write(move |conn| {
                    let _ = db::set_feed_error(conn, feed_id, &e);
                })
                .await;
            }
            Outcome::Updated {
                raw_feed,
                doc_url: _,
                etag,
                last_modified,
            } => {
                let parsed = materialize_unseen_feed(db, feed_id, *raw_feed).await;
                total_new += upsert_articles(
                    db,
                    feed_id,
                    &parsed.articles,
                    dedup,
                    rules,
                    "rsshub",
                    post_effects,
                )
                .await;
                db.write(move |conn| {
                    let _ = db::update_feed_meta(
                        conn,
                        feed_id,
                        parsed.title.as_deref(),
                        parsed.site_url.as_deref(),
                        parsed.description.as_deref(),
                        parsed.icon.as_deref(),
                    );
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
        assert_eq!(db::feed_by_id(&conn, feed_handle).unwrap().unwrap().title, "jack");

        // Non-empty display name migrates handle and @handle (case-insensitive).
        migrate_x_feed_title_if_needed(&conn, feed_handle, "jack", "  Jack Dorsey  ");
        assert_eq!(
            db::feed_by_id(&conn, feed_handle).unwrap().unwrap().title,
            "Jack Dorsey"
        );

        migrate_x_feed_title_if_needed(&conn, feed_at_handle, "elonmusk", "Elon Musk");
        assert_eq!(
            db::feed_by_id(&conn, feed_at_handle).unwrap().unwrap().title,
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
            db::feed_by_id(&conn, feed_custom_existing).unwrap().unwrap().title,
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
        let summary = refresh_core(&db, &client, None, RefreshScope::Feed(feed_id), |_| {})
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
                    let has_etag = req
                        .lines()
                        .any(|l| l.to_ascii_lowercase().starts_with("if-none-match:") && l.contains("\"v1\""));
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
        let summary1 = refresh_core(&db, &client, None, RefreshScope::All, |_| {})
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
        let summary2 = refresh_core(&db, &client, None, RefreshScope::Feed(ok_feed_id), |_| {})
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

        let summary3 = refresh_core(&db, &client, None, RefreshScope::Feed(ok_feed_id), |_| {})
            .await
            .unwrap();
        assert_eq!(summary3.new_articles, 1);

        // Cascade delete: deleting the feed removes its stored recipe.
        db.write(move |conn| {
            db::delete_feed(conn, ok_feed_id).unwrap();
            assert!(db::get_html_selector_recipe(conn, ok_feed_id).unwrap().is_none());
        })
        .await;

        assert!(hits.load(Ordering::SeqCst) >= 3);
        server.abort();
    }
}
