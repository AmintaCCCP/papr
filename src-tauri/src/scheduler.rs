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
use crate::models::RefreshProgress;
use crate::state::AppState;
use crate::{db, notify, sync};
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};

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

    let client = state.http();
    let emit_state = std::sync::Arc::new(std::sync::Mutex::new(FeedEmitState::default()));
    let summary = refresh::refresh_core(
        &state.db,
        &client,
        Some(state.engine.as_ref()),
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
    if !summary.ran {
        return Ok(0);
    }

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

    state.flush_unread_surfaces(app).await;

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
                    crate::models::ArticleQuery::All,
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
            tokio::time::sleep(SCHEDULER_TICK).await;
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
    let (batch, needs_false_stale_clear) = state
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
            (batch, needs_clear)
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
    let passages: Vec<String> = batch
        .iter()
        .map(|(_, title, feed_title, body)| {
            embeddings::build_passage_input(title, feed_title, body, settings.uses_e5_prefix())
        })
        .collect();
    let vectors = match state.embeddings.embed_passages(&settings, &passages).await {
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
}
