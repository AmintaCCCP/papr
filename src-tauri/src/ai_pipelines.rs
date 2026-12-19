//! Shared AI orchestration pipelines for desktop Tauri commands (`commands.rs`)
//! and the LAN mobile web server (`web_server.rs`).
//!
//! Keeps one source of truth for briefing generation, two-stage AI
//! deduplication/merging, and article translation while letting each surface
//! supply its own progress sink and budget policy.

use crate::ai::{self, CancelSignal};
use crate::commands::{
    apply_translation_budget_action, blocked_budget_status, build_translate_selection,
    build_translate_selection_for_ui, emit_budget_status, escape_preview_text, resolve_for_ui,
    text_for_selector, translate_target_lang, translation_budget_action, usage_status,
    ResolvedAiCall, TranslateEvent, UsageStamp,
};
use crate::db;
use crate::dedup::{self, PreclusterConfig};
use crate::embeddings::{self, EmbeddingSettings};
use crate::error::{AppError, AppResult};
use crate::models::{AiBriefing, AiTaskKind, ArticleQuery, DedupEvent, TranslatedBlock};
use crate::sanitize;
use crate::state::{AppState, DedupWebJob, DedupWebPhase};
use crate::translate;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};

// ─────────────────────────── shared helpers ───────────────────────────

/// Releases the single-flight dedup lock on drop — whether the caller returns
/// normally, errors early, is cancelled, or panics mid-run.
pub(crate) struct DedupRunGuard(pub(crate) Arc<AtomicBool>);

impl Drop for DedupRunGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Resolve Stage 1 only once the candidate list has merge work. Kept separate
/// so the ordering is explicit: a hard budget cap must not fail a dedup run
/// that would make no LLM call at all.
pub(crate) async fn resolve_stage1_for_candidates<F, Fut>(
    candidate_count: usize,
    resolve: F,
) -> AppResult<Option<ResolvedAiCall>>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<ResolvedAiCall>>,
{
    if candidate_count < 2 {
        return Ok(None);
    }
    resolve().await.map(Some)
}

/// Map an `ArticleQuery` to the `(scope_kind, scope_id)` columns stored in
/// `dedup_runs`.
pub(crate) fn dedup_scope_kind(query: &ArticleQuery) -> (&'static str, Option<i64>) {
    match query {
        ArticleQuery::All => ("all", None),
        ArticleQuery::Unread => ("unread", None),
        ArticleQuery::Feed(id) => ("feed", Some(*id)),
        ArticleQuery::Folder(id) => ("folder", Some(*id)),
        ArticleQuery::Tag(id) => ("tag", Some(*id)),
        ArticleQuery::Topic(id) => ("topic", Some(*id)),
        ArticleQuery::Starred => ("starred", None),
        ArticleQuery::ReadLater => ("readLater", None),
        ArticleQuery::AiDedup => ("aiDedup", None),
    }
}

/// A system-prompt directive so AI output matches the UI language rather than
/// defaulting to whatever language the source article happens to be in.
pub(crate) fn response_language(conn: &rusqlite::Connection) -> &'static str {
    match db::get_setting(conn, "language").ok().flatten().as_deref() {
        Some("zh") => "\n\nAlways write your response in Simplified Chinese.",
        Some("ja") => "\n\nAlways write your response in Japanese.",
        _ => "\n\nAlways write your response in English.",
    }
}

/// Patch the tracked LAN dedup job if it is still the same run (a superseded
/// run must never overwrite a newer one's progress).
pub(crate) fn dedup_patch_job(state: &AppState, run_id: &str, f: impl FnOnce(&mut DedupWebJob)) {
    let mut guard = state.dedup_web_job.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(job) = guard.as_mut() {
        if job.run_id == run_id {
            f(job);
        }
    }
}

/// Truncate to at most `max` characters without splitting a UTF-8 boundary.
fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

// ─────────────────────────── AI briefing ───────────────────────────

pub(crate) struct BriefingRequest {
    pub days: i64,
    pub folder_id: Option<i64>,
    pub feed_id: Option<i64>,
    pub unread_only: bool,
    pub starred_only: bool,
    pub scope_label: String,
    pub bypass_budget_once: bool,
    pub cancel: Option<Arc<CancelSignal>>,
}

/// Terminal outcome of [`run_briefing`], letting desktop and LAN web map
/// incomplete/empty/stream-error states to their surface-specific contracts.
pub(crate) enum BriefingOutcome {
    Saved(AiBriefing),
    Cancelled,
    Incomplete,
    Empty,
    StreamError(AppError),
}

pub(crate) async fn run_briefing(
    app: &AppHandle,
    req: BriefingRequest,
    mut on_token: impl FnMut(&str) -> bool + Send,
) -> AppResult<BriefingOutcome> {
    let state = app.state::<AppState>();
    let days = req.days.clamp(1, 30);
    let app_db = app.clone();
    let bypass = req.bypass_budget_once;
    let folder_id = req.folder_id;
    let feed_id = req.feed_id;
    let unread_only = req.unread_only;
    let starred_only = req.starred_only;

    let (resolved, articles, lang) = state
        .db
        .read(move |conn| {
            Ok::<_, AppError>((
                resolve_for_ui(&app_db, conn, AiTaskKind::Briefing, bypass)?,
                db::tool_list_recent_articles(
                    conn,
                    feed_id,
                    folder_id,
                    None,
                    unread_only,
                    starred_only,
                    false,
                    Some(days),
                    40,
                )?,
                response_language(conn),
            ))
        })
        .await?;
    if articles.is_empty() {
        return Err(AppError::code("noArticles"));
    }

    let article_count = articles.len() as i64;
    let mut corpus = String::new();
    for a in &articles {
        corpus.push_str(&format!(
            "- [id={}] [{}] {} ({}): {}\n",
            a.id,
            a.feed_title,
            a.title,
            a.published_at.as_deref().unwrap_or(""),
            truncate_chars(&a.snippet, 300)
        ));
    }

    let system = format!(
        "You are Papr's personal news briefer. Synthesize the provided recent articles into \
         a crisp, skimmable briefing:\n\
         - Group related stories into 2–5 themed sections with `##` headers.\n\
         - Lead with the most important takeaways and notable trends.\n\
         - Cite every mentioned article as a clickable markdown link `[Article Title](papr://article/<id>)`.\n\
         - Keep it concise, factual, and free of filler preamble.{lang}"
    );
    let user = format!(
        "Scope: {} (last {days} day(s), {article_count} articles)\n\n{corpus}",
        req.scope_label
    );

    let http = state.http();
    let stamp = UsageStamp::new(&resolved);
    let cancel = req.cancel;
    let outcome = match ai::stream_chat_cancellable(
        &http,
        &resolved.cfg,
        &system,
        &user,
        &mut on_token,
        ai::CHAT_MAX_TOKENS,
        cancel.as_deref(),
    )
    .await
    {
        Ok(o) => {
            let cancelled = cancel.as_ref().is_some_and(|c| c.is_cancelled());
            let status = usage_status(o.completed, cancelled);
            stamp.record_pool(&state.db, o.usage, status).await;
            o
        }
        Err(e) => {
            stamp
                .record_pool(&state.db, ai::TokenUsage::default(), "error")
                .await;
            return Ok(BriefingOutcome::StreamError(e));
        }
    };

    if cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
        return Ok(BriefingOutcome::Cancelled);
    }
    if !outcome.completed {
        return Ok(BriefingOutcome::Incomplete);
    }
    if outcome.text.trim().is_empty() {
        return Ok(BriefingOutcome::Empty);
    }

    let title = format!("{} · {days}d", req.scope_label);
    let scope_label_db = req.scope_label;
    let text_db = outcome.text.trim().to_string();
    let cancel_db = cancel.clone();
    let saved = state
        .db
        .write(move |conn| {
            if cancel_db.as_ref().is_some_and(|c| c.is_cancelled()) {
                Ok(None)
            } else {
                Ok::<_, AppError>(Some(db::save_ai_briefing(
                    conn,
                    &title,
                    &scope_label_db,
                    days,
                    article_count,
                    &text_db,
                )?))
            }
        })
        .await?;
    Ok(match saved {
        Some(briefing) => BriefingOutcome::Saved(briefing),
        None => BriefingOutcome::Cancelled,
    })
}

// ─────────────────────────── AI dedup & merge ───────────────────────────

/// Progress sink for [`run_dedup`].
#[derive(Clone)]
pub(crate) enum DedupSink {
    Desktop(Channel<DedupEvent>),
    Web,
}

pub(crate) struct DedupRequest {
    pub run_id: String,
    pub query: ArticleQuery,
    pub window_hours: Option<i64>,
    pub bypass_budget_once: bool,
    pub cancel: Arc<CancelSignal>,
    pub sink: DedupSink,
}

/// What one Stage 2 task reports back on success, folded into the run totals.
struct MergedClusterOutcome {
    merged_article_id: i64,
    title: String,
    source_article_ids: Vec<i64>,
}

/// How a Stage 2 task ended. `Skipped` covers cancellation and the commit
/// guards (run undone / sources changed) — nothing merged, nothing failed;
/// `Failed` is a real synthesis/commit error that must show up in the run's
/// `failedCount` instead of silently undercounting it.
enum ClusterOutcome {
    Merged(MergedClusterOutcome),
    Skipped,
    Failed,
}

pub(crate) async fn run_dedup(app: &AppHandle, req: DedupRequest) -> AppResult<()> {
    let state = app.state::<AppState>();
    let DedupRequest {
        run_id,
        query,
        window_hours,
        bypass_budget_once,
        cancel,
        sink,
    } = req;

    let window_hours = window_hours
        .unwrap_or(dedup::DEFAULT_WINDOW_HOURS)
        .clamp(12, 168);

    // Stage 0: one read-lock block for language labels, embedding settings,
    // unread candidates, and any warm vectors already in `FlatVectorIndex`.
    let query_db = query.clone();
    let embeddings_for_read = Arc::clone(&state.embeddings);
    let (
        target_lang,
        references_heading,
        virtual_feed_title,
        emb_settings,
        candidates,
        mut vectors,
    ) = state
        .db
        .read(move |conn| {
            let ui_language = db::get_setting(conn, "language")
                .ok()
                .flatten()
                .filter(|s| !s.trim().is_empty());
            let target_lang = dedup::resolve_target_language(
                db::get_setting(conn, "list_translate_mode")
                    .ok()
                    .flatten()
                    .as_deref(),
                db::get_setting(conn, "translate_target_lang")
                    .ok()
                    .flatten()
                    .as_deref(),
                ui_language.as_deref(),
            );
            let (references_heading, virtual_feed_title) = match ui_language.as_deref() {
                Some("zh") => ("引用原文", "AI 合并"),
                Some("ja") => ("引用元の記事", "AI 統合"),
                _ => ("Sources", "AI Merged"),
            };
            let candidates = db::list_dedup_candidates(
                conn,
                &query_db,
                window_hours,
                dedup::candidate_cap(
                    db::get_setting(conn, "dedup_max_candidates")
                        .ok()
                        .flatten()
                        .as_deref(),
                ),
            )?;
            let emb_settings = EmbeddingSettings::from_conn(conn);
            let model_id = emb_settings.model_id();
            let vectors = if emb_settings.engine != "disabled" && candidates.len() >= 2 {
                dedup::load_cached_candidate_vectors(
                    &embeddings_for_read,
                    conn,
                    &model_id,
                    &candidates,
                )
                .unwrap_or_default()
            } else {
                HashMap::new()
            };
            Ok::<_, AppError>((
                target_lang,
                references_heading,
                virtual_feed_title,
                emb_settings,
                candidates,
                vectors,
            ))
        })
        .await?;

    let candidate_count = candidates.len();
    match &sink {
        DedupSink::Desktop(ch) => {
            let _ = ch.send(DedupEvent::Scanning {
                run_id: run_id.clone(),
                candidate_count,
            });
        }
        DedupSink::Web => {
            dedup_patch_job(&state, &run_id, |job| job.candidate_count = candidate_count);
        }
    }

    if candidate_count < 2 {
        // Nothing to compare — zero tokens spent, zero writes.
        emit_dedup_empty_done(&sink, &state, &run_id, candidate_count, false);
        return Ok(());
    }

    // Stage 0.5: on-demand embedding for unindexed candidates (bounded cap +
    // wall-clock budget), then local calibrated candidate-graph pre-clustering.
    let precluster_cfg = PreclusterConfig::default();
    if emb_settings.engine != "disabled" && !cancel.is_cancelled() {
        let model_id = emb_settings.model_id();
        let computed = dedup::embed_missing_candidates_on_demand(
            &state.embeddings,
            &emb_settings,
            &candidates,
            &vectors,
            precluster_cfg.on_demand_embed_cap,
            Duration::from_secs(precluster_cfg.on_demand_timeout_secs),
            Some(cancel.as_ref()),
        )
        .await;
        if !computed.is_empty() {
            let mut prepared: Vec<(i64, usize, String, Vec<u8>)> =
                Vec::with_capacity(computed.len());
            let mut write_through: Vec<(i64, Vec<f32>)> = Vec::with_capacity(computed.len());
            for (article_id, hash, vec) in computed {
                let blob = embeddings::encode_f32_le(&vec);
                prepared.push((article_id, vec.len(), hash, blob));
                vectors.insert(article_id, vec.clone());
                write_through.push((article_id, vec));
            }
            let embeddings_for_write = Arc::clone(&state.embeddings);
            let model_id_write = model_id.clone();
            state
                .db
                .write(move |conn| {
                    if let Ok(write) = db::upsert_article_embeddings_batch_ids(
                        conn,
                        &model_id_write,
                        &prepared,
                    ) {
                        let committed: HashSet<i64> = write.ids.iter().copied().collect();
                        let committed_vectors: Vec<(i64, Vec<f32>)> = write_through
                            .into_iter()
                            .filter(|(id, _)| committed.contains(id))
                            .collect();
                        embeddings_for_write.upsert_cached_vectors(
                            &model_id_write,
                            &committed_vectors,
                            &write.before,
                            &write.after,
                        );
                    }
                })
                .await;
        }
    }

    if cancel.is_cancelled() {
        emit_dedup_empty_done(&sink, &state, &run_id, candidate_count, true);
        return Ok(());
    }

    let plan = dedup::build_precluster_plan(&candidates, &vectors, &precluster_cfg);
    if plan.batches.is_empty() {
        // Every candidate was pruned as a high-confidence singleton — zero LLM
        // calls, zero budget spend, zero DB writes.
        emit_dedup_empty_done(&sink, &state, &run_id, candidate_count, false);
        return Ok(());
    }

    // Resolve Stage 1 only once Stage 0.5 confirms there is at least one
    // verification batch to send.
    let first_stage1_resolved = resolve_stage1_for_candidates(candidate_count, || {
        let app_db = app.clone();
        let db = state.db.clone();
        async move {
            db.read(move |conn| {
                resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
            })
            .await
        }
    })
    .await?;
    let Some(first_stage1_resolved) = first_stage1_resolved else {
        emit_dedup_empty_done(&sink, &state, &run_id, candidate_count, false);
        return Ok(());
    };

    let (scope_kind, scope_id) = dedup_scope_kind(&query);
    {
        let run_id_create = run_id.clone();
        state
            .db
            .write(move |conn| {
                db::create_dedup_run(
                    conn,
                    &run_id_create,
                    scope_kind,
                    scope_id,
                    window_hours,
                    candidate_count,
                )
            })
            .await?;
    }

    // Stage 1: bounded cross-lingual verification batches. Budget and
    // cancellation are checked before every batch; a request failure leaves a
    // terminal run status (`failed`) behind so the row never sticks in `running`.
    let http = state.http();
    let mut batch_clusters: Vec<Vec<dedup::ValidatedCluster>> =
        Vec::with_capacity(plan.batches.len());
    let mut first_resolved_slot = Some(first_stage1_resolved);

    for (batch_idx, batch) in plan.batches.iter().enumerate() {
        if cancel.is_cancelled() {
            let run_id_cancel = run_id.clone();
            state
                .db
                .write(move |conn| {
                    let _ = db::finish_dedup_run(conn, &run_id_cancel, "cancelled", 0, 0);
                })
                .await;
            emit_dedup_stage1_aborted(&sink, &state, &run_id, candidate_count, true);
            return Ok(());
        }

        let resolved = if let Some(first) = first_resolved_slot.take() {
            first
        } else {
            let app_db = app.clone();
            match state
                .db
                .read(move |conn| {
                    resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
                })
                .await
            {
                Ok(r) => r,
                Err(e) if e.code_str() == "aiBudgetExceeded" => {
                    // Cap reached mid-Stage 1: stop issuing further batches and
                    // proceed with any clusters already verified.
                    break;
                }
                Err(e) => {
                    let run_id_fail = run_id.clone();
                    state
                        .db
                        .write(move |conn| {
                            let _ = db::finish_dedup_run(conn, &run_id_fail, "failed", 0, 0);
                        })
                        .await;
                    return Err(e);
                }
            }
        };

        let batch_sources: Vec<db::DedupCandidateRow> = batch
            .candidate_indices
            .iter()
            .map(|&idx| candidates[idx].clone())
            .collect();
        let batch_valid_ids: HashSet<i64> = batch_sources.iter().map(|c| c.id).collect();
        let stage1_stamp = UsageStamp::new(&resolved);

        let stage1_outcome = match ai::complete_chat_cancellable(
            &http,
            &resolved.cfg,
            dedup::STAGE1_SYSTEM_PROMPT,
            &dedup::build_stage1_batch_prompt(&batch_sources, batch.lead_chars),
            batch.max_tokens,
            Some(cancel.as_ref()),
        )
        .await
        {
            Ok(outcome) => {
                let status = usage_status(outcome.completed, cancel.is_cancelled());
                stage1_stamp
                    .record_pool(&state.db, outcome.usage, status)
                    .await;
                outcome
            }
            Err(e) => {
                let run_id_fail = run_id.clone();
                state
                    .db
                    .write(move |conn| {
                        stage1_stamp.record(conn, ai::TokenUsage::default(), "error");
                        let _ = db::finish_dedup_run(conn, &run_id_fail, "failed", 0, 0);
                    })
                    .await;
                return Err(e);
            }
        };

        // A cancelled or truncated stream must never reach the strict parser —
        // otherwise the user sees a bogus parse error for their own cancel.
        let stage1_cancelled = cancel.is_cancelled();
        if stage1_cancelled || !stage1_outcome.completed {
            let status = if stage1_cancelled { "cancelled" } else { "failed" };
            let run_id_fail = run_id.clone();
            state
                .db
                .write(move |conn| {
                    let _ = db::finish_dedup_run(conn, &run_id_fail, status, 0, 0);
                })
                .await;
            emit_dedup_stage1_aborted(&sink, &state, &run_id, candidate_count, stage1_cancelled);
            return Ok(());
        }

        match dedup::parse_and_validate_clusters(&stage1_outcome.text, &batch_valid_ids) {
            Ok(clusters) => batch_clusters.push(clusters),
            Err(e) => {
                log::warn!("dedup stage 1 batch {batch_idx} parse failed: {e}");
                let run_id_fail = run_id.clone();
                state
                    .db
                    .write(move |conn| {
                        let _ = db::finish_dedup_run(conn, &run_id_fail, "failed", 0, 0);
                    })
                    .await;
                return Err(e);
            }
        }
    }

    let clusters = dedup::merge_batch_clusters(batch_clusters);
    let total = clusters.len();
    let total_sources: usize = clusters.iter().map(|c| c.article_ids.len()).sum();
    match &sink {
        DedupSink::Desktop(ch) => {
            let _ = ch.send(DedupEvent::ClustersFound {
                run_id: run_id.clone(),
                cluster_count: total,
                total_sources,
            });
        }
        DedupSink::Web => {
            dedup_patch_job(&state, &run_id, |job| {
                job.cluster_count = total;
                job.phase = DedupWebPhase::Merging;
            });
        }
    }

    if total == 0 {
        let run_id_done = run_id.clone();
        state
            .db
            .write(move |conn| db::finish_dedup_run(conn, &run_id_done, "completed", 0, 0))
            .await?;
        emit_dedup_empty_done(&sink, &state, &run_id, candidate_count, false);
        return Ok(());
    }

    // Stage 2: concurrent per-cluster synthesis + atomic commits. `State` is
    // not `'static` and must never enter `JoinSet::spawn` — tasks reach the
    // pool through `app_task.state::<AppState>()` instead.
    let sem = Arc::new(tokio::sync::Semaphore::new(dedup::STAGE2_CONCURRENCY));
    let mut tasks = tokio::task::JoinSet::new();
    for (idx, cluster) in clusters.into_iter().enumerate() {
        let index = idx + 1; // 1-based: `{{current}}/{{total}}` in the UI.
        let app_task = app.clone();
        let sink_task = sink.clone();
        let http_task = http.clone();
        let cancel_task = Arc::clone(&cancel);
        let sem_task = Arc::clone(&sem);
        let bypass_task = bypass_budget_once;
        let run_id_task = run_id.clone();
        let query_task = query.clone();
        let total_task = total;
        let heading_task = references_heading;
        let lang_task = target_lang;
        let feed_title_task = virtual_feed_title;
        let sources_task: Vec<db::DedupCandidateRow> = cluster
            .article_ids
            .iter()
            .filter_map(|id| candidates.iter().find(|c| c.id == *id))
            .cloned()
            .collect();
        let topic = dedup::cluster_topic(&cluster, &sources_task);
        tasks.spawn(async move {
            let result: AppResult<Option<MergedClusterOutcome>> = async {
                let _permit = sem_task
                    .acquire_owned()
                    .await
                    .map_err(|e| AppError::other(e.to_string()))?;
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }

                // Re-resolve for every merge: a long run must not spend past
                // the monthly cap just because Stage 2 resolved once at start.
                let resolved = {
                    let state_task = app_task.state::<AppState>();
                    let app_db = app_task.clone();
                    match state_task
                        .db
                        .read(move |conn| {
                            resolve_for_ui(
                                &app_db,
                                conn,
                                AiTaskKind::DedupMerge,
                                bypass_task,
                            )
                        })
                        .await
                    {
                        Ok(r) => r,
                        Err(e) if e.code_str() == "aiBudgetExceeded" => return Ok(None),
                        Err(e) => return Err(e),
                    }
                };
                let stamp_task = UsageStamp::new(&resolved);

                if let DedupSink::Desktop(ch) = &sink_task {
                    let _ = ch.send(DedupEvent::ClusterStarted {
                        run_id: run_id_task.clone(),
                        index,
                        total: total_task,
                        topic: topic.clone(),
                    });
                }

                let images = dedup::extract_cluster_images(&sources_task);
                let outcome = ai::complete_chat_cancellable(
                    &http_task,
                    &resolved.cfg,
                    &dedup::build_stage2_system_prompt(lang_task),
                    &dedup::build_stage2_user_prompt(&cluster, &sources_task, &images),
                    ai::DEDUP_MERGE_MAX_TOKENS,
                    Some(cancel_task.as_ref()),
                )
                .await;

                {
                    let state_task = app_task.state::<AppState>();
                    match &outcome {
                        Ok(o) => {
                            let status = usage_status(o.completed, cancel_task.is_cancelled());
                            stamp_task
                                .record_pool(&state_task.db, o.usage, status)
                                .await;
                        }
                        Err(_) => {
                            stamp_task
                                .record_pool(&state_task.db, ai::TokenUsage::default(), "error")
                                .await;
                        }
                    }
                }

                let outcome = outcome?;
                // Cancellation skips the cluster outright; an un-cancelled but
                // truncated stream is a failed cluster, never a silent skip.
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }
                if !outcome.completed {
                    return Err(AppError::code("aiDedupIncomplete"));
                }
                // A reply with no body (title-only) is skipped, not committed
                // as a references-section-only article.
                let Some(merged) = dedup::assemble_merged_html(
                    &outcome.text,
                    &cluster,
                    &sources_task,
                    &images,
                    heading_task,
                ) else {
                    return Ok(None);
                };

                // Commit atomically; the writer is held only for this. Re-check
                // cancellation inside the write closure so a cancel pressed
                // while waiting for the lock never lands a digest.
                let state_task = app_task.state::<AppState>();
                let run_id_commit = run_id_task.clone();
                let cancel_commit = Arc::clone(&cancel_task);
                let reason_commit = cluster.reason.clone();
                let article_ids_commit = cluster.article_ids.clone();
                state_task
                    .db
                    .write(move |conn| {
                        if cancel_commit.is_cancelled() {
                            return Ok(None);
                        }
                        let merged_article_id = db::commit_dedup_cluster(
                            conn,
                            &db::CommitDedupCluster {
                                run_id: run_id_commit,
                                cluster_index: index,
                                query: query_task,
                                title: merged.title.clone(),
                                reason: reason_commit,
                                published_at: merged.published_at.clone(),
                                content_html: merged.html.clone(),
                                summary: None,
                                body_text: merged.body_text.clone(),
                                image_url: merged.cover_image_url.clone(),
                                virtual_feed_title: feed_title_task.to_string(),
                                sources: sources_task,
                            },
                        )?;
                        Ok(Some(MergedClusterOutcome {
                            merged_article_id,
                            title: merged.title,
                            source_article_ids: article_ids_commit,
                        }))
                    })
                    .await
            }
            .await;

            match result {
                Ok(Some(merged)) => {
                    // The new digest exists: refresh list queries and the
                    // unread surfaces immediately so it streams into view.
                    let _ = app_task.emit("feeds-updated", 0);
                    let state_task = app_task.state::<AppState>();
                    state_task.flush_unread_surfaces(&app_task).await;
                    match &sink_task {
                        DedupSink::Desktop(ch) => {
                            let _ = ch.send(DedupEvent::ClusterMerged {
                                run_id: run_id_task.clone(),
                                index,
                                total: total_task,
                                merged_article_id: merged.merged_article_id,
                                title: merged.title.clone(),
                                source_article_ids: merged.source_article_ids.clone(),
                            });
                        }
                        DedupSink::Web => {
                            dedup_patch_job(&state_task, &run_id_task, |job| {
                                job.done_clusters += 1;
                                job.merged_clusters += 1;
                                job.merged_source_count += merged.source_article_ids.len();
                                if job.first_merged_article_id.is_none() {
                                    job.first_merged_article_id = Some(merged.merged_article_id);
                                }
                            });
                        }
                    }
                    ClusterOutcome::Merged(merged)
                }
                Ok(None) => {
                    if matches!(sink_task, DedupSink::Web) {
                        let state_task = app_task.state::<AppState>();
                        dedup_patch_job(&state_task, &run_id_task, |job| job.done_clusters += 1);
                    }
                    ClusterOutcome::Skipped
                }
                Err(e) => {
                    // A cancellation that landed mid-error, or a commit-time
                    // guard (run undone / source read), is a skip — nothing
                    // merged, originals stay unread. Everything else is a
                    // reported failure; one bad cluster never stops the rest.
                    let skipped = cancel_task.is_cancelled()
                        || matches!(
                            e,
                            AppError::Coded("dedupRunNotRunning" | "dedupSourceNotUnread")
                        );
                    match &sink_task {
                        DedupSink::Desktop(ch) => {
                            if !skipped {
                                let _ = ch.send(DedupEvent::ClusterFailed {
                                    run_id: run_id_task.clone(),
                                    index,
                                    total: total_task,
                                    topic,
                                    error: e.to_string(),
                                });
                            }
                        }
                        DedupSink::Web => {
                            let state_task = app_task.state::<AppState>();
                            dedup_patch_job(&state_task, &run_id_task, |job| {
                                job.done_clusters += 1;
                                if !skipped {
                                    job.failed_count += 1;
                                }
                            });
                        }
                    }
                    if skipped {
                        ClusterOutcome::Skipped
                    } else {
                        ClusterOutcome::Failed
                    }
                }
            }
        });
    }

    let mut merged_count = 0usize;
    let mut source_count = 0usize;
    let mut failed_count = 0usize;
    let mut first_merged_article_id: Option<i64> = None;
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok(ClusterOutcome::Merged(merged)) => {
                merged_count += 1;
                source_count += merged.source_article_ids.len();
                if first_merged_article_id.is_none() {
                    first_merged_article_id = Some(merged.merged_article_id);
                }
            }
            Ok(ClusterOutcome::Skipped) => {}
            Ok(ClusterOutcome::Failed) => failed_count += 1,
            // A panicked task is a failed cluster like any other.
            Err(_) => {
                failed_count += 1;
                if matches!(sink, DedupSink::Web) {
                    dedup_patch_job(&state, &run_id, |job| {
                        job.done_clusters += 1;
                        job.failed_count += 1;
                    });
                }
            }
        }
    }

    let cancelled = cancel.is_cancelled();
    let status = if cancelled { "cancelled" } else { "completed" };
    let run_id_finish = run_id.clone();
    state
        .db
        .write(move |conn| {
            // Best-effort: if this terminal write fails, the Done event / job
            // phase below must still go out, and an undo still works on a run
            // stuck in `running`.
            let _ = db::finish_dedup_run(conn, &run_id_finish, status, merged_count, source_count);
        })
        .await;

    match &sink {
        DedupSink::Desktop(ch) => {
            let _ = ch.send(DedupEvent::Done {
                run_id,
                candidate_count,
                merged_count,
                source_count,
                failed_count,
                cancelled,
                first_merged_article_id,
            });
        }
        DedupSink::Web => {
            dedup_patch_job(&state, &run_id, |job| {
                job.phase = if cancelled {
                    DedupWebPhase::Cancelled
                } else {
                    DedupWebPhase::Done
                };
            });
            // Let an open desktop webview re-read the list too.
            let _ = app.emit("mobile-sync", ());
        }
    }
    Ok(())
}

fn emit_dedup_stage1_aborted(
    sink: &DedupSink,
    state: &AppState,
    run_id: &str,
    candidate_count: usize,
    cancelled: bool,
) {
    match sink {
        DedupSink::Desktop(ch) => {
            let _ = ch.send(DedupEvent::Done {
                run_id: run_id.to_string(),
                candidate_count,
                merged_count: 0,
                source_count: 0,
                failed_count: usize::from(!cancelled),
                cancelled,
                first_merged_article_id: None,
            });
        }
        DedupSink::Web => {
            dedup_patch_job(state, run_id, |job| {
                job.phase = if cancelled {
                    DedupWebPhase::Cancelled
                } else {
                    DedupWebPhase::Error
                };
                if !cancelled {
                    job.failed_count = 1;
                }
            });
        }
    }
}

fn emit_dedup_empty_done(
    sink: &DedupSink,
    state: &AppState,
    run_id: &str,
    candidate_count: usize,
    cancelled: bool,
) {
    match sink {
        DedupSink::Desktop(ch) => {
            let _ = ch.send(DedupEvent::Done {
                run_id: run_id.to_string(),
                candidate_count,
                merged_count: 0,
                source_count: 0,
                failed_count: 0,
                cancelled,
                first_merged_article_id: None,
            });
        }
        DedupSink::Web => {
            dedup_patch_job(state, run_id, |job| {
                job.phase = if cancelled {
                    DedupWebPhase::Cancelled
                } else {
                    DedupWebPhase::Done
                };
            });
        }
    }
}

// ─────────────────────────── AI translation ───────────────────────────

/// Budget & usage logging policy for [`run_translation`].
#[derive(Clone, Copy)]
pub(crate) enum TranslateBudgetPolicy {
    UiBudgeted { bypass_budget_once: bool },
    Bypassed,
}

pub(crate) struct TranslateRequest {
    pub article_id: i64,
    pub lang: Option<String>,
    pub engine: Option<String>,
    pub force: bool,
    /// When true (LAN web), return an existing cached full-article translation
    /// for the same target language without re-running the engine.
    pub use_cached_article: bool,
    /// When true (desktop), split standard articles into indexed blocks with
    /// per-batch SQLite checkpoints for bilingual rendering and resume.
    pub use_indexed_blocks: bool,
    pub budget: TranslateBudgetPolicy,
    pub on_event: Option<Channel<TranslateEvent>>,
}

pub(crate) enum TranslateOutcome {
    Cached {
        translated_html: String,
        translated_title: Option<String>,
        translated_lang: String,
    },
    Completed {
        translated_html: String,
        translated_title: Option<String>,
        translated_lang: String,
        /// `false` only when the article body or title changed while
        /// translation was in flight so the result was discarded.
        saved: bool,
    },
}

async fn check_translation_budget(
    app: &AppHandle,
    state: &AppState,
    policy: TranslateBudgetPolicy,
    backend: &mut translate::Backend,
    stamp: &mut Option<UsageStamp>,
) -> AppResult<()> {
    let TranslateBudgetPolicy::UiBudgeted { bypass_budget_once } = policy else {
        return Ok(());
    };
    let stamp_check = stamp.clone();
    let action = state
        .db
        .read(move |conn| {
            translation_budget_action(conn, stamp_check.as_ref(), bypass_budget_once)
        })
        .await;
    if let Some((used, limit)) = apply_translation_budget_action(action, backend, stamp, Some(app))
    {
        emit_budget_status(app, &blocked_budget_status(used, limit));
        return Err(AppError::code("aiBudgetExceeded"));
    }
    Ok(())
}

pub(crate) async fn run_translation(
    app: &AppHandle,
    req: TranslateRequest,
) -> AppResult<TranslateOutcome> {
    let state = app.state::<AppState>();
    let TranslateRequest {
        article_id,
        lang,
        engine,
        force,
        use_cached_article,
        use_indexed_blocks,
        budget,
        on_event,
    } = req;

    enum PrepResult {
        Cached {
            translated_html: String,
            translated_title: Option<String>,
            translated_lang: String,
        },
        Ready {
            source_html: String,
            article_title: String,
            sel: translate::Selection,
            stamp: Option<UsageStamp>,
            target: String,
            engine_name: String,
        },
    }

    let app_db = app.clone();
    let prep = state
        .db
        .read(move |conn| -> AppResult<PrepResult> {
            let detail = db::get_article(conn, article_id)?;
            let target = lang
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| translate_target_lang(conn));
            if use_cached_article {
                if let (Some(th), Some(tl)) = (
                    detail
                        .translated_html
                        .as_ref()
                        .filter(|s| !s.trim().is_empty()),
                    detail.translated_lang.as_deref(),
                ) {
                    if tl == target {
                        return Ok(PrepResult::Cached {
                            translated_html: th.clone(),
                            translated_title: detail.translated_title,
                            translated_lang: tl.to_string(),
                        });
                    }
                }
            }
            // Translate the richest body available: the extracted full text
            // when the user has run extraction, otherwise the feed's own HTML.
            let source_html = detail
                .extracted_html
                .filter(|s| !s.trim().is_empty())
                .or(detail.content_html)
                .unwrap_or_default();
            let engine_str = engine
                .filter(|s| !s.trim().is_empty())
                .or_else(|| db::get_setting(conn, "translate_engine").ok().flatten())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "llm".to_string());
            let (sel, stamp) = match budget {
                TranslateBudgetPolicy::UiBudgeted { bypass_budget_once } => {
                    build_translate_selection_for_ui(&app_db, conn, &engine_str, bypass_budget_once)?
                }
                TranslateBudgetPolicy::Bypassed => (build_translate_selection(conn, &engine_str)?, None),
            };
            Ok(PrepResult::Ready {
                source_html,
                article_title: detail.title,
                sel,
                stamp,
                target,
                engine_name: engine_str,
            })
        })
        .await?;

    let (source_html, article_title, sel, mut stamp, target, engine_name) = match prep {
        PrepResult::Cached {
            translated_html,
            translated_title,
            translated_lang,
        } => {
            return Ok(TranslateOutcome::Cached {
                translated_html,
                translated_title,
                translated_lang,
            });
        }
        PrepResult::Ready {
            source_html,
            article_title,
            sel,
            stamp,
            target,
            engine_name,
        } => (source_html, article_title, sel, stamp, target, engine_name),
    };

    if source_html.trim().is_empty() {
        return Err(AppError::code("noArticleBody"));
    }

    let source_hash = translate::source_content_hash(&source_html);
    if use_indexed_blocks && force {
        let target_clear = target.clone();
        state
            .db
            .write(move |conn| db::clear_translation_blocks(conn, article_id, &target_clear))
            .await?;
    }
    let cached_blocks: HashMap<String, String> = if !use_indexed_blocks || force {
        HashMap::new()
    } else {
        let target_load = target.clone();
        let hash_load = source_hash.clone();
        state
            .db
            .read(move |conn| {
                db::get_translation_blocks(conn, article_id, &target_load, Some(&hash_load))
            })
            .await?
            .into_iter()
            .map(|b| (b.key, b.html))
            .collect()
    };

    let http = state.http();
    // Resolve the chosen engine into its backend before the loop, so a bad
    // engine choice surfaces before any progress is reported.
    let mut backend = translate::ready(sel)?;

    let is_card = translate::is_tweet_card(&source_html);
    let card_batches = if is_card {
        translate::tweet_body_batches(&source_html)
    } else {
        Vec::new()
    };
    let indexed_batches = if is_card || !use_indexed_blocks {
        Vec::new()
    } else {
        translate::chunk_indexed_blocks(&source_html, translate::chunk_budget(&engine_name))
    };
    let legacy_batches = if !is_card && indexed_batches.is_empty() {
        translate::chunk_blocks(&source_html, translate::chunk_budget(&engine_name))
    } else {
        Vec::new()
    };
    let total = if is_card {
        card_batches.len()
    } else if !indexed_batches.is_empty() {
        indexed_batches.len()
    } else {
        legacy_batches.len()
    };
    if let Some(ch) = &on_event {
        let _ = ch.send(TranslateEvent::Start { total });
    }

    let target_name = translate::language_name(&target);
    let system = translate::translate_system_prompt(target_name);
    let block_system = translate::translate_blocks_system_prompt(target_name);

    // Translate the title alongside the body via a one-line `<h1>` fragment.
    // Skipped for tweet cards; a failed title request never sinks the body.
    check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
    let translated_title = if is_card || article_title.trim().is_empty() {
        None
    } else {
        let title_source = format!("<h1>{}</h1>", escape_preview_text(article_title.trim()));
        let title_stamp = stamp.as_ref().map(UsageStamp::restart);
        match backend
            .translate_batch_usage(&http, &system, &title_source, &target)
            .await
        {
            Ok((raw, usage)) => {
                if let (Some(s), Some(u)) = (&title_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
                let clean = sanitize::sanitize(raw.trim(), None);
                let text = text_for_selector(&clean, "h1");
                (!text.trim().is_empty()).then_some(text)
            }
            Err(e) => {
                if let Some(s) = &title_stamp {
                    s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                        .await;
                }
                log::warn!("article title translation skipped: {e}");
                None
            }
        }
    };
    if let (Some(ch), Some(title)) = (&on_event, &translated_title) {
        let _ = ch.send(TranslateEvent::Title {
            title: title.clone(),
        });
    }

    let mut all_blocks: Vec<TranslatedBlock> = Vec::new();
    let mut block_map: HashMap<String, String> = HashMap::new();
    let mut full = String::new();
    let mut bodies: Vec<String> = Vec::new();

    if is_card {
        for (i, batch) in card_batches.iter().enumerate() {
            let key = format!("t{i}");
            let clean = if let Some(cached) = cached_blocks.get(&key) {
                cached.clone()
            } else {
                check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
                let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
                let (raw, usage) = match backend
                    .translate_batch_usage(&http, &system, batch, &target)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        if let Some(s) = &batch_stamp {
                            s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                                .await;
                        }
                        return Err(e);
                    }
                };
                if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
                let sanitized = sanitize::sanitize_parser(raw.trim(), None);
                if use_indexed_blocks {
                    let checkpoint = vec![TranslatedBlock {
                        key: key.clone(),
                        html: sanitized.clone(),
                    }];
                    let target_cp = target.clone();
                    let hash_cp = source_hash.clone();
                    state
                        .db
                        .write(move |conn| {
                            db::upsert_translation_blocks(
                                conn,
                                article_id,
                                &target_cp,
                                &hash_cp,
                                &checkpoint,
                            )
                        })
                        .await?;
                }
                sanitized
            };
            bodies.push(clean.clone());
            let pair = TranslatedBlock {
                key: key.clone(),
                html: clean,
            };
            block_map.insert(key, pair.html.clone());
            all_blocks.push(pair.clone());
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: String::new(),
                    done: i + 1,
                    blocks: vec![pair],
                });
            }
        }
    } else if !indexed_batches.is_empty() {
        for (i, batch) in indexed_batches.iter().enumerate() {
            let all_cached = batch
                .blocks
                .iter()
                .all(|b| cached_blocks.contains_key(&b.key));
            let batch_pairs: Vec<TranslatedBlock> = if all_cached {
                batch
                    .blocks
                    .iter()
                    .map(|b| TranslatedBlock {
                        key: b.key.clone(),
                        html: cached_blocks.get(&b.key).cloned().unwrap_or_default(),
                    })
                    .collect()
            } else {
                check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
                let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
                let (result, usage) = match backend
                    .translate_block_batch_usage(&http, &block_system, batch, &target)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        if let Some(s) = &batch_stamp {
                            s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                                .await;
                        }
                        return Err(e);
                    }
                };
                if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
                let pairs: Vec<TranslatedBlock> = match result {
                    translate::BlockBatchTranslation::Aligned(raw_pairs) => raw_pairs
                        .into_iter()
                        .map(|(key, raw_html)| TranslatedBlock {
                            key,
                            html: sanitize::sanitize(raw_html.trim(), None),
                        })
                        .collect(),
                    translate::BlockBatchTranslation::Fallback(raw_batch) => {
                        log::warn!(
                            "ai_translate: block marker mismatch on article {article_id} batch {i}; falling back to batch-level rendering"
                        );
                        let clean_batch = sanitize::sanitize(raw_batch.trim(), None);
                        let last_idx = batch.blocks.len().saturating_sub(1);
                        batch
                            .blocks
                            .iter()
                            .enumerate()
                            .map(|(idx, b)| TranslatedBlock {
                                key: b.key.clone(),
                                html: if idx == last_idx {
                                    clean_batch.clone()
                                } else {
                                    String::new()
                                },
                            })
                            .collect()
                    }
                };
                let pairs_cp = pairs.clone();
                let target_cp = target.clone();
                let hash_cp = source_hash.clone();
                state
                    .db
                    .write(move |conn| {
                        db::upsert_translation_blocks(
                            conn,
                            article_id,
                            &target_cp,
                            &hash_cp,
                            &pairs_cp,
                        )
                    })
                    .await?;
                pairs
            };

            let mut batch_html = String::new();
            for pair in &batch_pairs {
                if !pair.html.is_empty() {
                    batch_html.push_str(&pair.html);
                    batch_html.push('\n');
                }
                block_map.insert(pair.key.clone(), pair.html.clone());
                all_blocks.push(pair.clone());
            }
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: batch_html,
                    done: i + 1,
                    blocks: batch_pairs,
                });
            }
        }
    } else {
        for (i, batch) in legacy_batches.iter().enumerate() {
            check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
            let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
            let (raw, usage) = match backend
                .translate_batch_usage(&http, &system, batch, &target)
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    if let Some(s) = &batch_stamp {
                        s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                            .await;
                    }
                    return Err(e);
                }
            };
            if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                s.record_pool(&state.db, u, "ok").await;
            }
            let clean = sanitize::sanitize(raw.trim(), None);
            full.push_str(&clean);
            full.push('\n');
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: clean,
                    done: i + 1,
                    blocks: Vec::new(),
                });
            }
        }
    }

    let final_html = if is_card {
        translate::splice_tweet_bodies(&source_html, &bodies)
    } else if !indexed_batches.is_empty() {
        translate::splice_translated_blocks(&source_html, &block_map)
    } else {
        full.trim().to_string()
    };

    let saved = if !final_html.is_empty() {
        let final_html_db = final_html.clone();
        let target_db = target.clone();
        let translated_title_db = translated_title.clone();
        let saved = state
            .db
            .write(move |conn| {
                // Verify neither the original source text nor the title changed
                // while translation was in flight.
                let (current_source, current_title) = match db::get_article(conn, article_id) {
                    Ok(d) => (
                        d.extracted_html
                            .filter(|s| !s.trim().is_empty())
                            .or(d.content_html)
                            .unwrap_or_default(),
                        d.title,
                    ),
                    Err(_) => (String::new(), String::new()),
                };
                if current_source == source_html && current_title == article_title {
                    db::set_translation(
                        conn,
                        article_id,
                        &final_html_db,
                        &target_db,
                        translated_title_db.as_deref(),
                    )?;
                    Ok::<bool, AppError>(true)
                } else {
                    Ok(false)
                }
            })
            .await?;
        if let Some(ch) = &on_event {
            if saved {
                let _ = ch.send(TranslateEvent::Done {
                    html: final_html.clone(),
                    blocks: all_blocks,
                });
            } else {
                log::info!(
                    "ai_translate: original text or title for article {article_id} changed in background; discarding stale translation"
                );
                let _ = ch.send(TranslateEvent::Discarded);
            }
        }
        saved
    } else {
        if let Some(ch) = &on_event {
            let _ = ch.send(TranslateEvent::Done {
                html: final_html.clone(),
                blocks: all_blocks,
            });
        }
        true
    };

    Ok(TranslateOutcome::Completed {
        translated_html: final_html,
        translated_title,
        translated_lang: target,
        saved,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_run_guard_releases_flag_on_drop() {
        let running = Arc::new(AtomicBool::new(true));
        {
            let _guard = DedupRunGuard(Arc::clone(&running));
            assert!(running.load(Ordering::Acquire));
        }
        assert!(!running.load(Ordering::Acquire));
    }

    #[test]
    fn dedup_scope_kind_maps_all_variants() {
        assert_eq!(dedup_scope_kind(&ArticleQuery::All), ("all", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Unread), ("unread", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Feed(3)), ("feed", Some(3)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Folder(7)),
            ("folder", Some(7))
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::Tag(9)), ("tag", Some(9)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Topic(11)),
            ("topic", Some(11))
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::Starred), ("starred", None));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::ReadLater),
            ("readLater", None)
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::AiDedup), ("aiDedup", None));
    }

    #[test]
    fn response_language_matches_ui_setting() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in English."
        );
        db::set_setting(&conn, "language", "zh").unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in Simplified Chinese."
        );
        db::set_setting(&conn, "language", "ja").unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in Japanese."
        );
    }
}
