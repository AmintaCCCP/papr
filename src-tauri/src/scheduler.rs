//! The desktop refresh scheduler: a Tauri-aware wrapper around the UI-free
//! [`papr_core::ingestion::refresh::refresh_core`].
//!
//! `refresh_all` adds what only the desktop app needs — single-flight locking,
//! a progress channel to the webview, new-article notifications, FreshRSS sync
//! and tray/badge updates — while the actual fetch/parse/ingest pipeline lives
//! in `papr-core` so the agent CLI can drive the same code headlessly.

use crate::embeddings::{self, EmbeddingSettings};
use crate::error::AppResult;
use crate::ingestion::refresh;
use crate::media_cache::{MediaCache, MediaCacheSettings, PruneReport, MEDIA_CACHE_LAST_PRUNE_KEY};
use crate::models::RefreshProgress;
use crate::state::AppState;
use crate::{db, notify, sanitize, sync};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;
use url::Url;

// Re-exported so existing callers (`commands`, `tray`) keep referring to
// `scheduler::RefreshScope` / `scheduler::NEWSLETTER_POLL_TIMEOUT_SECS`.
pub use refresh::{RefreshScope, NEWSLETTER_POLL_TIMEOUT_SECS};

const FEED_EMIT_FLOOR: Duration = Duration::from_secs(3);

/// Coalesced sidebar updates: the first `FeedDone` in a window emits at
/// once; later ones accumulate and a trailing task flushes them when the
/// three-second floor elapses. Relying on the next `FeedDone` alone would
/// drop the last feed's count until the end-of-refresh emit, because the
/// newsletter/parser/RSSHub legs emit no `FeedDone`.
#[derive(Default)]
struct FeedEmitState {
    pending_new: usize,
    last_emit: Option<std::time::Instant>,
    timer_armed: bool,
    finished: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum FeedEmitDecision {
    None,
    EmitNow(usize),
    ArmTimer(Duration),
}

impl FeedEmitState {
    fn on_feed_done(&mut self, new_articles: usize, now: std::time::Instant) -> FeedEmitDecision {
        self.pending_new += new_articles;
        if self.pending_new == 0 {
            FeedEmitDecision::None
        } else if !self.timer_armed
            && self
                .last_emit
                .is_none_or(|t| now.saturating_duration_since(t) >= FEED_EMIT_FLOOR)
        {
            let count = self.pending_new;
            self.pending_new = 0;
            self.last_emit = Some(now);
            FeedEmitDecision::EmitNow(count)
        } else if !self.timer_armed {
            let remaining = FEED_EMIT_FLOOR.saturating_sub(
                self.last_emit
                    .map(|t| now.saturating_duration_since(t))
                    .unwrap_or_default(),
            );
            self.timer_armed = true;
            FeedEmitDecision::ArmTimer(remaining)
        } else {
            // A trailing flush task is already scheduled; accumulate into
            // `pending_new` so it emits once without racing the immediate path.
            FeedEmitDecision::None
        }
    }

    fn on_timer_fired(&mut self, now: std::time::Instant) -> Option<usize> {
        self.timer_armed = false;
        if self.finished || self.pending_new == 0 {
            return None;
        }
        let count = self.pending_new;
        self.pending_new = 0;
        self.last_emit = Some(now);
        Some(count)
    }

    fn mark_finished(&mut self) {
        self.finished = true;
        self.pending_new = 0;
    }
}

/// Refresh feeds selected by `scope`, streaming per-feed progress over
/// `progress` when provided, then running the desktop-only tail: emit
/// `feeds-updated`, notify, reconcile with FreshRSS, and refresh the tray.
/// Returns the new-article count.
pub async fn refresh_all(
    app: &AppHandle,
    progress: Option<Channel<RefreshProgress>>,
    wait_if_busy: bool,
    scope: RefreshScope,
) -> AppResult<usize> {
    let state = app.state::<AppState>();

    // Only one refresh at a time: the manual command and the periodic scheduler
    // would otherwise duplicate every fetch. `wait_if_busy` callers (OPML
    // import) queue behind an in-flight run so their freshly added feeds still
    // get fetched; everyone else bows out cleanly.
    let _refresh_guard = if wait_if_busy {
        state.refresh_lock.lock().await
    } else {
        match state.refresh_lock.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                log::debug!("refresh already in progress; skipping this run");
                if let Some(p) = &progress {
                    let _ = p.send(RefreshProgress::Started { total: 0 });
                    let _ = p.send(RefreshProgress::Finished { new_articles: 0 });
                }
                return Ok(0);
            }
        }
    };

    let xhs_circuit_before = state
        .db
        .read(|conn| crate::ingestion::parsers::xiaohongshu::XhsState::load(conn).is_circuit_open())
        .await;
    let client = state.http();
    let emit_state = std::sync::Arc::new(std::sync::Mutex::new(FeedEmitState::default()));
    let summary = refresh::refresh_core(
        &state.db,
        &client,
        Some(state.engine.as_ref()),
        Some(state.scripts_dir.as_path()),
        scope,
        |event| {
            // Emit incremental sidebar updates as HTTP RSS feeds land so
            // unread counts refresh promptly instead of waiting for slower
            // newsletter/parser/rsshub legs to finish. Three seconds is the
            // floor: a faster tick made the webview invalidate its sidebar
            // queries (and re-arm the list-refresh flag) over and over for
            // the whole length of a slow refresh.
            if let RefreshProgress::FeedDone { new_articles, .. } = &event {
                let decision = {
                    let mut st = emit_state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    st.on_feed_done(*new_articles, std::time::Instant::now())
                };
                match decision {
                    FeedEmitDecision::None => {}
                    FeedEmitDecision::EmitNow(count) => {
                        let _ = app.emit("feeds-updated", count);
                    }
                    FeedEmitDecision::ArmTimer(remaining) => {
                        let app = app.clone();
                        let emit_state = emit_state.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(remaining).await;
                            let count = {
                                let mut st = emit_state
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                st.on_timer_fired(std::time::Instant::now())
                            };
                            if let Some(count) = count {
                                let _ = app.emit("feeds-updated", count);
                            }
                        });
                    }
                }
            }
            if let Some(p) = &progress {
                let _ = p.send(event);
            }
        },
    )
    .await?;

    // The refresh finished: the total emit below supersedes anything still
    // pending, so a trailing timer that has not run yet must not fire.
    {
        let mut st = emit_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        st.mark_finished();
    }

    // Background scheduler with nothing due this cycle: bow out before the
    // heavier tail (sync, notifications, tray) so an idle tick is genuinely idle.
    // The maintenance tail still runs once per global refresh interval even when
    // adaptive intervals leave every feed idle, so low-frequency feeds cannot
    // starve sync, prefetch, or cache pruning.
    if !summary.ran && !summary.maintenance_due {
        return Ok(0);
    }

    // Stamp the maintenance run so the next idle cycle waits a full global
    // interval before running the tail again.
    let maintenance_now = chrono::Utc::now().timestamp();
    let _ = state
        .db
        .write(move |conn| {
            let _ = db::set_setting(
                conn,
                refresh::MAINTENANCE_LAST_RUN_KEY,
                &maintenance_now.to_string(),
            );
        })
        .await;

    // A cycle that tripped the Xiaohongshu breaker always ran, so reporting
    // it after the idle exit is enough — a truly idle tick never pays for it.
    crate::platform_auth::emit_xhs_status_if_newly_tripped(app, &state, xhs_circuit_before).await;

    let total_new = summary.new_articles;
    let _ = app.emit("feeds-updated", total_new);

    notify::notify_new_articles(app, total_new).await;
    crate::integrations::spawn_post_commit_rule_effects(app, summary.post_commit_effects);

    // Reconcile read/starred state with the sync server, if one is connected.
    // A sync mutates article state and may add feeds, so emit `feeds-updated`
    // again afterwards — the first emit fired before the sync touched the DB.
    match sync::run_if_connected(&state.db, &client).await {
        Ok(true) => {
            let _ = app.emit("feeds-updated", 0);
        }
        Ok(false) => {}
        Err(e) => log::warn!("sync failed: {e}"),
    }

    // Reconcile serverless delta sync (Cloud Folder / WebDAV) independently of
    // GReader sync. Emits `feeds-updated` only when remote changes were applied.
    match crate::cloud_sync::run_if_enabled(&state.db, &client).await {
        Ok(Some(report)) if report.changes_applied > 0 => {
            let _ = app.emit("feeds-updated", 0);
        }
        Ok(_) => {}
        Err(e) => log::warn!("cloud sync failed: {e}"),
    }

    state.flush_unread_surfaces(app).await;

    // Periodic disk media cache pruning: runs whenever article retention ran or
    // once every 24 hours so expired/oversized media files are reclaimed even
    // when article retention is set to "forever".
    prune_media_cache_if_due(state.inner(), summary.retention_ran).await;

    // Detached bounded background prefetch: extracts full text for newly
    // ingested articles from `"extracted"` feeds and starred/read-later items,
    // and caches their lead and body images on disk for offline reading.
    spawn_background_prefetch(app.clone());

    // Opt-in AI triage for freshly ingested articles. It runs detached so a
    // slow local model never delays the refresh result; the run is budget
    // gated and non-blocking exactly like a manual run.
    if total_new > 0 {
        let auto = state
            .db
            .read(|conn| db::setting_flag(conn, "triage_auto_on_refresh", false))
            .await;
        if auto {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                let run_id = format!("auto-{}", chrono::Utc::now().timestamp_millis());
                match crate::commands::run_triage_batch_inner(
                    &app,
                    state.inner(),
                    run_id,
                    papr_core::models::ArticleQuery::All,
                    true,
                    false,
                    crate::triage::REFRESH_TRIAGE_LIMIT,
                    false,
                    None,
                    None,
                )
                .await
                {
                    Ok(()) => {}
                    Err(e) => log::debug!("auto triage after refresh failed: {e}"),
                }
            });
        }

        // Low-cost local auto-tagging for freshly ingested untagged articles.
        // Detached, single-flight, and error-tolerant so feed refresh is never
        // delayed or overlapped with concurrent batches.
        spawn_background_auto_tag(app.clone(), None, 60, "refresh");
    }
    Ok(total_new)
}

/// How often the background loop wakes to look for *due* feeds. Each tick is a
/// cheap indexed query (and an early return when nothing is due), so a short,
/// fixed cadence keeps per-feed intervals honoured to within one tick.
const SCHEDULER_TICK: Duration = Duration::from_secs(60);

/// Run one idempotent auto-mark-read pass if `auto_mark_read_days` is enabled.
/// Marks unread articles older than N days as read (excluding starred and
/// read-later items), enqueues FreshRSS sync rows, and refreshes unread
/// surfaces when any articles changed state.
pub async fn run_auto_mark_read(app: &AppHandle) -> usize {
    let state = app.state::<AppState>();
    let days = state
        .db
        .read(|conn| {
            db::get_setting(conn, "auto_mark_read_days")
                .ok()
                .flatten()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|&d| d > 0)
        })
        .await;
    let Some(days) = days else {
        return 0;
    };
    let marked = match state
        .db
        .write(move |conn| {
            db::auto_mark_read_older_than(conn, days, db::is_freshrss_connected(conn))
        })
        .await
    {
        Ok(n) => n,
        Err(e) => {
            log::warn!("auto-mark-read expiry failed: {e}");
            return 0;
        }
    };
    if marked > 0 {
        log::info!("auto-mark-read: marked {marked} unread articles older than {days}d as read");
        let _ = app.emit("feeds-updated", 0);
        state.flush_unread_surfaces(app).await;
    }
    marked
}

/// Settings key storing the Unix timestamp (seconds) of the last automatic
/// AI-merged digest retention pass.
const DEDUP_RETENTION_LAST_RUN_KEY: &str = "dedup_retention_last_run";
/// Minimum interval (seconds) between automatic AI-merged digest retention passes.
const DEDUP_RETENTION_INTERVAL_SECS: i64 = 86_400;

/// Execute one throttled, idempotent AI-merged digest retention pass directly
/// on `conn` at Unix timestamp `now`. Returns `Ok(Some(result))` when the pass
/// ran, or `Ok(None)` when disabled or not yet due.
pub(crate) fn run_dedup_digest_retention_on_conn(
    conn: &rusqlite::Connection,
    now: i64,
) -> AppResult<Option<crate::models::DedupCleanupResult>> {
    // Opt-in: an unset (or disabled) key means automatic pruning stays off.
    let raw_days = db::get_setting(conn, "dedup_retention_days").ok().flatten();
    let Some(days) = crate::dedup::retention_days(raw_days.as_deref()) else {
        return Ok(None);
    };
    let last_run = db::setting_parsed::<i64>(conn, DEDUP_RETENTION_LAST_RUN_KEY, 0);
    if now - last_run < DEDUP_RETENTION_INTERVAL_SECS {
        return Ok(None);
    }
    let read_only = db::setting_flag(conn, "dedup_retention_read_only", false);
    let result = db::cleanup_dedup_digests(
        conn,
        crate::models::DedupCleanupMode::Expired,
        Some(days),
        read_only,
    )?;
    let _ = db::set_setting(conn, DEDUP_RETENTION_LAST_RUN_KEY, &now.to_string());
    Ok(Some(result))
}

/// Run one throttled automatic AI-merged digest retention pass if enabled and
/// due (at most once every 24 hours). Never blocks the UI thread; preserves
/// starred, read-later, highlighted, and topic-milestone digests.
pub async fn run_dedup_digest_retention(app: &AppHandle) -> usize {
    let state = app.state::<AppState>();
    let now = chrono::Utc::now().timestamp();
    let due = state
        .db
        .read(move |conn| {
            let raw_days = db::get_setting(conn, "dedup_retention_days").ok().flatten();
            if crate::dedup::retention_days(raw_days.as_deref()).is_none() {
                return false;
            }
            let last_run = db::setting_parsed::<i64>(conn, DEDUP_RETENTION_LAST_RUN_KEY, 0);
            now - last_run >= DEDUP_RETENTION_INTERVAL_SECS
        })
        .await;
    if !due {
        return 0;
    }

    let outcome = match state
        .db
        .write(move |conn| run_dedup_digest_retention_on_conn(conn, now))
        .await
    {
        Ok(Some(res)) => res,
        Ok(None) => return 0,
        Err(e) => {
            log::warn!("AI dedup digest retention failed: {e}");
            return 0;
        }
    };

    if outcome.removed_count > 0 {
        log::info!(
            "AI dedup digest retention: removed {} expired digest(s)",
            outcome.removed_count
        );
        let _ = app.emit("feeds-updated", 0);
        state.flush_unread_surfaces(app).await;
    }
    outcome.removed_count
}

/// Spawn the background refresh loop. The app must stay resident (tray) for this
/// to run — macOS does not execute the process after the app is quit.
pub fn spawn_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        loop {
            if let Err(e) = refresh_all(&app, None, false, RefreshScope::Due).await {
                log::warn!("scheduled refresh failed: {e}");
            }
            let _ = run_auto_mark_read(&app).await;
            let _ = run_dedup_digest_retention(&app).await;
            crate::briefing_scheduler::spawn_due_briefings(&app);
            tokio::time::sleep(SCHEDULER_TICK).await;
        }
    });
}

// ─────────────────────── media cache pruning & prefetch ───────────────────────

const PREFETCH_BATCH_LIMIT: usize = 20;
const PREFETCH_CONCURRENCY: usize = 3;
const MAX_PREFETCH_IMAGES_PER_ARTICLE: usize = 20;
const PREFETCH_HOST_GAP: Duration = Duration::from_millis(400);

/// Per-host request pacer so background prefetching never hammers a single
/// publisher or triggers upstream rate limits.
pub(crate) struct HostPacer {
    min_gap: Duration,
    last_seen: Mutex<HashMap<String, tokio::time::Instant>>,
}

impl HostPacer {
    pub(crate) fn new(min_gap: Duration) -> Self {
        Self {
            min_gap,
            last_seen: Mutex::new(HashMap::new()),
        }
    }

    /// Wait until at least `min_gap` has elapsed since the previous request to
    /// `url`'s host.
    pub(crate) async fn pace(&self, url: &str) {
        let Some(host) = Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        else {
            return;
        };
        let sleep_for = {
            let mut map = self.last_seen.lock().await;
            let now = tokio::time::Instant::now();
            match map.get(&host).copied() {
                Some(prev) => {
                    let next_allowed = prev + self.min_gap;
                    if next_allowed > now {
                        map.insert(host, next_allowed);
                        Some(next_allowed - now)
                    } else {
                        map.insert(host, now);
                        None
                    }
                }
                None => {
                    map.insert(host, now);
                    None
                }
            }
        };
        if let Some(delay) = sleep_for {
            tokio::time::sleep(delay).await;
        }
    }
}

struct PrefetchRunningGuard(Arc<AtomicBool>);
impl Drop for PrefetchRunningGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

static AUTO_TAG_RUNNING: AtomicBool = AtomicBool::new(false);

struct AutoTagRunningGuard;
impl Drop for AutoTagRunningGuard {
    fn drop(&mut self) {
        AUTO_TAG_RUNNING.store(false, Ordering::Release);
    }
}

/// Spawn a detached, single-flight background auto-tagging pass so overlapping
/// `refresh_all` and `run_embedding_batch` completions cannot process the same
/// untagged articles concurrently or contend on SQLite writes.
fn spawn_background_auto_tag(
    app: AppHandle,
    article_ids: Option<Vec<i64>>,
    limit: usize,
    trigger: &'static str,
) {
    if AUTO_TAG_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        log::debug!("auto tagging after {trigger} skipped: another batch is already running");
        return;
    }

    tauri::async_runtime::spawn(async move {
        let _guard = AutoTagRunningGuard;
        let state = app.state::<AppState>();
        if let Err(e) = crate::auto_tag_commands::run_auto_tag_batch_inner(
            state.inner(),
            article_ids,
            limit,
            false,
        )
        .await
        {
            log::warn!("auto tagging after {trigger} failed: {e}");
        }
    });
}

/// Prune the disk media cache using current settings while protecting all
/// images referenced by starred or read-later articles from age eviction.
pub(crate) async fn prune_media_cache_with_state(state: &AppState) -> PruneReport {
    let (settings, saved_urls) = state
        .db
        .read(|conn| {
            let settings = MediaCacheSettings::from_conn(conn);
            let saved = db::saved_article_image_urls(conn).unwrap_or_default();
            (settings, saved)
        })
        .await;

    let cache = state.media_cache.clone();
    let report = tokio::task::spawn_blocking(move || {
        let protected = MediaCache::keys_for_urls(saved_urls.iter().map(String::as_str));
        cache.prune(settings.max_age_days, settings.max_bytes(), &protected)
    })
    .await
    .unwrap_or_default();

    let now = chrono::Utc::now().timestamp();
    state
        .db
        .write(move |conn| {
            let _ = db::set_setting(conn, MEDIA_CACHE_LAST_PRUNE_KEY, &now.to_string());
        })
        .await;

    if report.removed_files > 0 {
        log::info!(
            "media cache prune: removed {} files ({} bytes)",
            report.removed_files,
            report.freed_bytes
        );
    }
    report
}

/// Run periodic media cache pruning if `force` is set (e.g. article retention
/// just ran) or at least 24 hours have passed since the last prune.
pub(crate) async fn prune_media_cache_if_due(state: &AppState, force: bool) {
    let due = if force {
        true
    } else {
        state
            .db
            .read(|conn| {
                let now = chrono::Utc::now().timestamp();
                let last = db::setting_parsed::<i64>(conn, MEDIA_CACHE_LAST_PRUNE_KEY, 0);
                now - last >= 86_400
            })
            .await
    };
    if due {
        prune_media_cache_with_state(state).await;
    }
}

fn collect_article_image_urls(
    lead_image: Option<&str>,
    html: Option<&str>,
    max_images: usize,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(lead) = lead_image.map(str::trim) {
        if (lead.starts_with("http://") || lead.starts_with("https://"))
            && seen.insert(lead.to_string())
        {
            out.push(lead.to_string());
        }
    }
    if let Some(body) = html {
        for url in sanitize::extract_image_urls(body, max_images) {
            if out.len() >= max_images {
                break;
            }
            if seen.insert(url.clone()) {
                out.push(url);
            }
        }
    }
    out
}

async fn prefetch_candidate(
    state: &AppState,
    candidate: db::PrefetchCandidate,
    pacer: &HostPacer,
) -> bool {
    let mut extracted_now = false;
    let mut body_html = candidate.extracted_html.or(candidate.content_html);
    let mut lead_image = candidate.image_url;

    if candidate.needs_extraction {
        if let Some(url) = candidate.url.as_deref() {
            pacer.pace(url).await;
        }
        match crate::commands::extract_fulltext_with_state(state, candidate.id).await {
            Ok(extracted) => {
                extracted_now = true;
                if lead_image.as_deref().is_none_or(|s| s.trim().is_empty()) {
                    lead_image = sanitize::first_image(&extracted);
                }
                body_html = Some(extracted);
            }
            Err(e) => {
                log::debug!(
                    "background prefetch extraction skipped/failed for article {}: {e}",
                    candidate.id
                );
            }
        }
    }

    let image_urls = collect_article_image_urls(
        lead_image.as_deref(),
        body_html.as_deref(),
        MAX_PREFETCH_IMAGES_PER_ARTICLE,
    );
    for img_url in image_urls {
        if state.media_cache.has(&img_url) {
            continue;
        }
        pacer.pace(&img_url).await;
        if let Err(e) =
            crate::commands::fetch_image_bytes_cached(state, &img_url, candidate.url.as_deref())
                .await
        {
            log::debug!("background image cache failed for {img_url}: {e}");
        }
    }

    extracted_now
}

/// Spawn a detached, single-flight background prefetch pass for eligible
/// articles (newly synced `"extracted"` feeds and starred / read-later items).
pub fn spawn_background_prefetch(app: AppHandle) {
    let state = app.state::<AppState>();
    let flag = state.prefetch_running.clone();
    if flag
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    tauri::async_runtime::spawn(async move {
        let _guard = PrefetchRunningGuard(flag);
        let state = app.state::<AppState>();

        let enabled = state
            .db
            .read(|conn| MediaCacheSettings::from_conn(conn).prefetch_enabled)
            .await;
        if !enabled {
            return;
        }

        let candidates = state
            .db
            .read(|conn| db::list_prefetch_candidates(conn, PREFETCH_BATCH_LIMIT))
            .await
            .unwrap_or_default();
        if candidates.is_empty() {
            return;
        }

        let sem = Arc::new(Semaphore::new(PREFETCH_CONCURRENCY));
        let pacer = Arc::new(HostPacer::new(PREFETCH_HOST_GAP));
        let mut set = JoinSet::new();

        for candidate in candidates {
            let sem = sem.clone();
            let pacer = pacer.clone();
            let app_handle = app.clone();
            set.spawn(async move {
                let Ok(_permit) = sem.acquire_owned().await else {
                    return false;
                };
                let state = app_handle.state::<AppState>();
                prefetch_candidate(state.inner(), candidate, &pacer).await
            });
        }

        let mut any_extracted = false;
        while let Some(res) = set.join_next().await {
            if matches!(res, Ok(true)) {
                any_extracted = true;
            }
        }
        if any_extracted {
            let _ = app.emit("feeds-updated", 0);
        }
    });
}

/// Spawn a lightweight background prefetch for a single article (called when
/// the user stars an article or marks it as read-later).
pub fn spawn_prefetch_article(app: AppHandle, article_id: i64) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let (enabled, candidate) = state
            .db
            .read(move |conn| {
                let enabled = MediaCacheSettings::from_conn(conn).prefetch_enabled;
                let candidate = if enabled {
                    db::get_prefetch_candidate(conn, article_id).ok().flatten()
                } else {
                    None
                };
                (enabled, candidate)
            })
            .await;
        if !enabled {
            return;
        }
        let Some(candidate) = candidate else {
            return;
        };
        let pacer = HostPacer::new(PREFETCH_HOST_GAP);
        if prefetch_candidate(state.inner(), candidate, &pacer).await {
            let _ = app.emit("feeds-updated", 0);
        }
    });
}

/// How often the embedding indexer looks for pending articles. Low priority:
/// one small batch per tick, never on the startup critical path.
///
/// ponytail: 20s, not the PRD's 150ms, because the pending query hashes every
/// in-scope body to detect edits; a sub-second tick would burn a core on a
/// large library. Drop the tick only after the hash check gets its own cheap
/// change marker.
const EMBEDDING_TICK: Duration = Duration::from_secs(20);
const EMBEDDING_BATCH: i64 = 16;

/// Eat one chunk of the pending vector backlog. Returns how many rows were
/// written. Callers check `paused` between batches so a user toggle is honoured
/// promptly even on a large backfill.
pub async fn run_embedding_batch(app: &AppHandle) -> usize {
    let state = app.state::<AppState>();
    if state.embeddings.is_paused() {
        return 0;
    }
    let settings: EmbeddingSettings = state.db.read(EmbeddingSettings::from_conn).await;
    if settings.engine == "disabled" || state.embeddings.embedder(&settings).await.is_none() {
        return 0;
    }
    let model_id = settings.model_id();
    let scope_days = settings.scope_days;
    let model_id_for_read = model_id.clone();
    let (batch, needs_false_stale_clear, article_feed_ids, feed_filters) = state
        .db
        .read(move |conn| {
            let batch = db::list_articles_needing_embedding(
                conn,
                &model_id_for_read,
                scope_days,
                EMBEDDING_BATCH,
            )
            .unwrap_or_default();
            // Reader connections are `query_only`, so `list_articles_needing_embedding`
            // cannot clear false-dirty rows (edits past 1200 chars) itself. Probe the
            // partial index cheaply and let the writer clear them only if an unreturned
            // dirty row remains.
            let needs_clear = if batch.len() < EMBEDDING_BATCH as usize {
                let returned_ids: Vec<i64> = batch.iter().map(|(id, _, _, _)| *id).collect();
                db::has_unreturned_stale_embeddings(conn, &model_id_for_read, &returned_ids)
                    .unwrap_or(false)
            } else {
                false
            };
            // Sample recent bodies per feed so repeated headers/footers/CTAs
            // are stripped before section-weighted pooling.
            let batch_ids: Vec<i64> = batch.iter().map(|(id, _, _, _)| *id).collect();
            let feed_ids = db::feed_ids_for_articles(conn, &batch_ids).unwrap_or_default();
            let mut filters: HashMap<i64, papr_core::semantic::boilerplate::FeedBoilerplateFilter> =
                HashMap::new();
            for &feed_id in feed_ids.values() {
                if filters.contains_key(&feed_id) {
                    continue;
                }
                let recent = db::list_recent_feed_bodies(conn, feed_id, 20).unwrap_or_default();
                filters.insert(
                    feed_id,
                    papr_core::semantic::boilerplate::FeedBoilerplateFilter::from_feed_bodies(
                        &recent,
                    ),
                );
            }
            (batch, needs_clear, feed_ids, filters)
        })
        .await;
    if needs_false_stale_clear {
        let model_id_for_clear = model_id.clone();
        let _ = state
            .db
            .write(move |conn| db::clear_false_stale_embeddings(conn, &model_id_for_clear))
            .await;
    }
    if batch.is_empty() {
        return 0;
    }
    let cleaned_bodies: Vec<String> = batch
        .iter()
        .map(|(id, _, _, body)| {
            if let Some(filter) = article_feed_ids
                .get(id)
                .and_then(|fid| feed_filters.get(fid))
            {
                if !filter.is_empty() {
                    return filter.strip(body);
                }
            }
            body.clone()
        })
        .collect();
    let weighted_inputs: Vec<(&str, &str, &str)> = batch
        .iter()
        .zip(cleaned_bodies.iter())
        .map(|((_, title, feed_title, _), cleaned_body)| {
            (title.as_str(), feed_title.as_str(), cleaned_body.as_str())
        })
        .collect();
    let vectors = match state
        .embeddings
        .embed_weighted_articles(&settings, &weighted_inputs)
        .await
    {
        Ok(vectors) => vectors,
        Err(e) => {
            log::warn!("embedding batch failed: {e}");
            // Push the recorded `last_error` to the settings card so a failing
            // engine is visible without waiting for another refresh trigger.
            let model_id_for_count = model_id.clone();
            let (indexed, total) = state
                .db
                .read(move |conn| {
                    db::embedding_counts(conn, &model_id_for_count, scope_days).unwrap_or((0, 0))
                })
                .await;
            let status = state.embeddings.status(&settings, indexed, total);
            let _ = app.emit("embedding:index-progress", status);
            return 0;
        }
    };
    let mut prepared: Vec<(i64, usize, String, Vec<u8>)> = Vec::with_capacity(batch.len());
    let mut write_through: Vec<(i64, Vec<f32>)> = Vec::with_capacity(batch.len());
    for ((id, title, feed_title, body), vector) in batch.iter().zip(vectors) {
        if vector.is_empty() {
            continue;
        }
        let hash = embeddings::content_hash_for_embedding(title, feed_title, body);
        let blob = embeddings::encode_f32_le(&vector);
        prepared.push((*id, vector.len(), hash, blob));
        write_through.push((*id, vector));
    }
    let committed_ids = if prepared.is_empty() {
        Vec::new()
    } else {
        let embeddings = state.embeddings.clone();
        let model_id_for_write = model_id.clone();
        state
            .db
            .write(move |conn| {
                match db::upsert_article_embeddings_batch_ids(conn, &model_id_for_write, &prepared)
                {
                    Ok(write) => {
                        // Keep a warm vector index warm across this commit:
                        // extend it in place when it still describes the rows
                        // the batch started from (see `upsert_cached_vectors`).
                        let committed: std::collections::HashSet<i64> =
                            write.ids.iter().copied().collect();
                        let committed_vectors: Vec<(i64, Vec<f32>)> = write_through
                            .into_iter()
                            .filter(|(id, _)| committed.contains(id))
                            .collect();
                        embeddings.upsert_cached_vectors(
                            &model_id_for_write,
                            &committed_vectors,
                            &write.before,
                            &write.after,
                        );
                        write.ids
                    }
                    Err(e) => {
                        log::warn!("embedding batch commit failed: {e}");
                        Vec::new()
                    }
                }
            })
            .await
    };
    let written = committed_ids.len();
    if written > 0 {
        let model_id_for_count = model_id.clone();
        let (indexed, total) = state
            .db
            .read(move |conn| {
                db::embedding_counts(conn, &model_id_for_count, scope_days).unwrap_or((0, 0))
            })
            .await;
        let status = state.embeddings.status(&settings, indexed, total);
        let _ = app.emit("embedding:index-progress", status);

        // Once new article vectors land in SQLite, opportunistically run
        // L1+L2 local auto-tagging on those untagged articles without blocking
        // the indexer loop.
        spawn_background_auto_tag(app.clone(), Some(committed_ids), 64, "embedding batch");
    }
    written
}

/// Spawn the low-priority incremental vector indexer. Wakes on a fixed tick or
/// immediately after a rebuild / pause toggle.
pub fn spawn_embedding_indexer(app: AppHandle) {
    // Heal topic centroids cached for a previous embedding model on startup.
    // Own task: loading a new model can be slow, and indexing must not wait.
    {
        let refresh_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let state = refresh_app.state::<AppState>();
            // A paused indexer means "no embedding work", and this call can
            // load a model and embed queries when a centroid is missing or
            // stale. The inference-free cleanup for a disabled engine still
            // runs: nothing else would retire its stale centroids.
            let settings = state.db.read(EmbeddingSettings::from_conn).await;
            let (disabled, paused) = (settings.engine == "disabled", state.embeddings.is_paused());
            if paused && !disabled {
                return;
            }
            match crate::commands::refresh_stale_topic_centroids(state.inner()).await {
                // Emit whenever centroids were replaced, even if the rematch
                // found zero matches: the membership may have shrunk, and the
                // UI would otherwise keep stale lane counts.
                Ok((applied, rebuilt)) if applied > 0 || rebuilt > 0 => {
                    log::info!(
                        "startup topic centroid refresh: {applied} centroid(s), {rebuilt} matches"
                    );
                    crate::commands::emit_topics_changed(&refresh_app);
                }
                Ok(_) => {}
                Err(e) => log::warn!("startup topic centroid refresh failed: {e}"),
            }
        });
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        loop {
            let state = app.state::<AppState>();
            tokio::select! {
                _ = tokio::time::sleep(EMBEDDING_TICK) => {}
                _ = state.embeddings.wake.notified() => {}
            }
            // Drain up to a few batches per wake, then yield to the refresh
            // scheduler and UI. A paused indexer stops between batches.
            for _ in 0..4 {
                if state.embeddings.is_paused() {
                    break;
                }
                if run_embedding_batch(&app).await == 0 {
                    break;
                }
            }
            // Vector recall must recover on its own once the engine is usable
            // again (a finished download, a reachable server): topics whose
            // centroid was retired while it was unavailable get one rebuilt
            // and rematched here. The startup pass already rebuilt their
            // tag/title matches, so only retry while the engine is healthy —
            // retrying an unusable engine every tick would just log failures.
            // A paused indexer means "no embedding work", so that includes
            // rebuilding centroids.
            //
            // With embeddings turned off the same call is the inference-free
            // cleanup (retire stale centroids, rematch from tags/titles). Its
            // transaction can fail right after the setting is saved, and
            // nothing else would ever retry it while the engine stays off, so
            // it gets this tick too; it returns as soon as no centroid is left.
            let settings = state.db.read(EmbeddingSettings::from_conn).await;
            let (disabled, ready) = if settings.engine == "disabled" {
                (true, false)
            } else {
                let status = state.embeddings.status(&settings, 0, 0);
                (
                    false,
                    status.model_ready
                        && status.last_error.is_none()
                        && !state.embeddings.is_paused(),
                )
            };
            if ready || disabled {
                match crate::commands::refresh_stale_topic_centroids(state.inner()).await {
                    Ok((applied, rebuilt)) if applied > 0 || rebuilt > 0 => {
                        log::info!(
                            "periodic topic centroid refresh: {applied} centroid(s), {rebuilt} matches"
                        );
                        crate::commands::emit_topics_changed(&app);
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("topic centroid refresh failed: {e}"),
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_feed_done_emits_immediately_and_next_arms_trailing_timer() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(0, t0), FeedEmitDecision::None);
        assert_eq!(st.on_feed_done(2, t0), FeedEmitDecision::EmitNow(2));
        assert_eq!(
            st.on_feed_done(3, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        assert_eq!(
            st.on_feed_done(1, t0 + Duration::from_secs(2)),
            FeedEmitDecision::None
        );
        assert_eq!(st.on_timer_fired(t0 + Duration::from_secs(3)), Some(4));
        // Subsequent window after timer fired can emit immediately again.
        assert_eq!(
            st.on_feed_done(5, t0 + Duration::from_secs(6)),
            FeedEmitDecision::EmitNow(5)
        );
    }

    #[test]
    fn delayed_trailing_timer_blocks_immediate_emit_until_it_flushes() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(1, t0), FeedEmitDecision::EmitNow(1));
        assert_eq!(
            st.on_feed_done(2, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        // Even past the 3s mark, an already-armed trailing timer owns the
        // pending batch so a delayed wake cannot double-emit 200ms later.
        assert_eq!(
            st.on_feed_done(3, t0 + Duration::from_millis(3100)),
            FeedEmitDecision::None
        );
        assert_eq!(
            st.on_feed_done(4, t0 + Duration::from_millis(3200)),
            FeedEmitDecision::None
        );
        assert_eq!(st.on_timer_fired(t0 + Duration::from_millis(3300)), Some(9));
    }

    #[test]
    fn finished_refresh_suppresses_armed_trailing_timer() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(1, t0), FeedEmitDecision::EmitNow(1));
        assert_eq!(
            st.on_feed_done(2, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        st.mark_finished();
        assert_eq!(st.on_timer_fired(t0 + Duration::from_secs(3)), None);
    }

    #[test]
    fn collect_article_image_urls_combines_lead_and_body_without_duplicates() {
        let urls = collect_article_image_urls(
            Some("https://cdn.example/lead.jpg"),
            Some(
                r#"<img src="https://cdn.example/lead.jpg"><img src="https://cdn.example/body1.png"><img src="https://cdn.example/body2.webp">"#,
            ),
            2,
        );
        assert_eq!(
            urls,
            vec![
                "https://cdn.example/lead.jpg".to_string(),
                "https://cdn.example/body1.png".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn host_pacer_spaces_same_host_and_allows_distinct_hosts() {
        let pacer = HostPacer::new(Duration::from_millis(60));
        let start = tokio::time::Instant::now();
        pacer.pace("https://host-a.example/1.png").await;
        // Distinct host should not wait on host-a.
        pacer.pace("https://host-b.example/1.png").await;
        assert!(start.elapsed() < Duration::from_millis(45));
        // Second request to host-a must wait ~60ms.
        pacer.pace("https://host-a.example/2.png").await;
        assert!(start.elapsed() >= Duration::from_millis(50));
    }

    #[test]
    fn dedup_digest_retention_honors_settings_throttle_and_idempotency() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let vfeed = db::ensure_dedup_virtual_feed(&conn, None, "AI Merged").unwrap();
        conn.execute(
            "INSERT INTO articles
                (feed_id, guid, title, body_text, published_at, is_read, article_kind)
             VALUES (?1, 'd-old-unread', 'Old Unread', 'body', datetime('now', '-40 days'), 0, 'ai_merged'),
                    (?1, 'd-old-read', 'Old Read', 'body', datetime('now', '-40 days'), 1, 'ai_merged'),
                    (?1, 'd-fresh', 'Fresh', 'body', datetime('now', '-2 days'), 1, 'ai_merged')",
            rusqlite::params![vfeed],
        )
        .unwrap();

        // An unset key is opt-out: automatic pruning must never run for a
        // profile that never chose a window.
        assert_eq!(
            run_dedup_digest_retention_on_conn(&conn, 100_000).unwrap(),
            None
        );

        // Disabled ("forever") does nothing and does not stamp last_run.
        db::set_setting(&conn, "dedup_retention_days", "forever").unwrap();
        assert_eq!(
            run_dedup_digest_retention_on_conn(&conn, 100_000).unwrap(),
            None
        );

        // Enable 30d with read_only = 1: removes only the old read digest.
        db::set_setting(&conn, "dedup_retention_days", "30").unwrap();
        db::set_setting(&conn, "dedup_retention_read_only", "1").unwrap();
        let first = run_dedup_digest_retention_on_conn(&conn, 100_000)
            .unwrap()
            .expect("retention pass should run");
        assert_eq!(first.removed_count, 1);

        // Calling again within 24h is throttled (no-op).
        assert_eq!(
            run_dedup_digest_retention_on_conn(&conn, 100_000 + 3600).unwrap(),
            None
        );

        // After 24h with read_only = 0: removes the old unread digest, keeps fresh.
        db::set_setting(&conn, "dedup_retention_read_only", "0").unwrap();
        let second = run_dedup_digest_retention_on_conn(&conn, 100_000 + 86_400)
            .unwrap()
            .expect("retention pass should run after 24h");
        assert_eq!(second.removed_count, 1);

        // Subsequent pass after another 24h is idempotent (0 removed).
        let third = run_dedup_digest_retention_on_conn(&conn, 100_000 + 2 * 86_400)
            .unwrap()
            .expect("retention pass should run idempotently");
        assert_eq!(third.removed_count, 0);
        assert_eq!(db::dedup_digest_stats(&conn).unwrap().total, 1);
    }
}
