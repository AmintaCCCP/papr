//! Unified Stage 0 / Stage 0.5 / Stage 1 (batched) / Stage 2 AI deduplication
//! orchestrator shared by the desktop Tauri command (`commands::ai_dedup_articles`)
//! and the LAN mobile web endpoint (`web_server::dedup_run_web`).
//!
//! Both entry points execute the exact same hybrid pipeline:
//! 1. Stage 0: load settings, language labels, and unread standard candidates.
//! 2. Stage 0.5: read warm in-memory vectors via `EmbeddingManager::with_vector_index`,
//!    compute bounded on-demand embeddings for unindexed unread candidates, and
//!    build calibrated candidate neighborhoods + bounded Stage 1 batches
//!    (`dedup::plan_stage1_batches`). High-confidence singletons are pruned
//!    locally when embeddings are ready; disabled/unavailable embeddings fall
//!    back cleanly to lexical blocking + batched Stage 1.
//! 3. Stage 1 (batched): resolve each batch through `commands::resolve_for_ui`
//!    (`AiTaskKind::DedupCluster`), record `UsageStamp`, size output tokens per
//!    batch (`dedup::stage1_batch_max_tokens`), validate IDs, and merge clusters
//!    across batches with global ID uniqueness.
//! 4. Stage 2 (concurrent): synthesize each cluster through `AiTaskKind::DedupMerge`,
//!    record `UsageStamp`, commit atomically via `db::commit_dedup_cluster`, and
//!    refresh unread surfaces live.

use crate::ai_pipelines::{dedup_scope_kind, resolve_stage1_for_candidates};
use crate::commands::{resolve_for_ui, usage_status, UsageStamp};
use crate::state::{AppState, DedupWebJob, DedupWebPhase};
use papr_core::ai::{self, CancelSignal};
use papr_core::db;
use papr_core::dedup;
use papr_core::embeddings::{self, EmbeddingSettings};
use papr_core::error::{AppError, AppResult};
use papr_core::models::{AiTaskKind, ArticleQuery, DedupEvent};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};

/// Progress reporting target for a unified dedup run.
#[derive(Clone)]
pub(crate) enum DedupProgressSink {
    /// Desktop Tauri IPC channel streaming `DedupEvent` frames to the webview.
    Desktop(Channel<DedupEvent>),
    /// LAN mobile web job status stored in `AppState.dedup_web_job`.
    Web,
}

struct ClusterMergeNotification<'a> {
    run_id: &'a str,
    index: usize,
    total: usize,
    merged_article_id: i64,
    title: &'a str,
    source_article_ids: &'a [i64],
}

impl DedupProgressSink {
    fn patch_web(state: &AppState, run_id: &str, f: impl FnOnce(&mut DedupWebJob)) {
        let mut guard = state
            .dedup_web_job
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(job) = guard.as_mut() {
            if job.run_id == run_id {
                f(job);
            }
        }
    }

    fn on_scanning(&self, state: &AppState, run_id: &str, candidate_count: usize) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::Scanning {
                    run_id: run_id.to_string(),
                    candidate_count,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| job.candidate_count = candidate_count);
            }
        }
    }

    fn on_clusters_found(
        &self,
        state: &AppState,
        run_id: &str,
        cluster_count: usize,
        total_sources: usize,
    ) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClustersFound {
                    run_id: run_id.to_string(),
                    cluster_count,
                    total_sources,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    job.cluster_count = cluster_count;
                    job.phase = DedupWebPhase::Merging;
                });
            }
        }
    }

    fn on_cluster_started(&self, run_id: &str, index: usize, total: usize, topic: &str) {
        if let Self::Desktop(ch) = self {
            let _ = ch.send(DedupEvent::ClusterStarted {
                run_id: run_id.to_string(),
                index,
                total,
                topic: topic.to_string(),
            });
        }
    }

    fn on_cluster_merged(&self, state: &AppState, info: ClusterMergeNotification<'_>) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClusterMerged {
                    run_id: info.run_id.to_string(),
                    index: info.index,
                    total: info.total,
                    merged_article_id: info.merged_article_id,
                    title: info.title.to_string(),
                    source_article_ids: info.source_article_ids.to_vec(),
                });
            }
            Self::Web => {
                Self::patch_web(state, info.run_id, |job| {
                    job.done_clusters += 1;
                    job.merged_clusters += 1;
                    job.merged_source_count += info.source_article_ids.len();
                    if job.first_merged_article_id.is_none() {
                        job.first_merged_article_id = Some(info.merged_article_id);
                    }
                });
            }
        }
    }

    fn on_cluster_skipped(&self, state: &AppState, run_id: &str) {
        if let Self::Web = self {
            Self::patch_web(state, run_id, |job| job.done_clusters += 1);
        }
    }

    fn on_cluster_failed(
        &self,
        state: &AppState,
        run_id: &str,
        index: usize,
        total: usize,
        topic: &str,
        error: &str,
    ) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClusterFailed {
                    run_id: run_id.to_string(),
                    index,
                    total,
                    topic: topic.to_string(),
                    error: error.to_string(),
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    job.done_clusters += 1;
                    job.failed_count += 1;
                });
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn on_done(
        &self,
        state: &AppState,
        run_id: &str,
        candidate_count: usize,
        merged_count: usize,
        source_count: usize,
        failed_count: usize,
        cancelled: bool,
        first_merged_article_id: Option<i64>,
        stage1_incomplete: bool,
    ) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::Done {
                    run_id: run_id.to_string(),
                    candidate_count,
                    merged_count,
                    source_count,
                    failed_count,
                    cancelled,
                    first_merged_article_id,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    if cancelled {
                        job.phase = DedupWebPhase::Cancelled;
                    } else if stage1_incomplete {
                        job.phase = DedupWebPhase::Error;
                        job.failed_count = failed_count.max(1);
                    } else {
                        job.phase = DedupWebPhase::Done;
                    }
                });
            }
        }
    }
}

struct MergedClusterOutcome {
    merged_article_id: i64,
    source_count: usize,
}

enum ClusterOutcome {
    Merged(MergedClusterOutcome),
    Skipped,
    Failed,
}

/// Run the full hybrid AI deduplication pipeline for either desktop or web.
///
/// The caller owns the single-flight `dedup_running` guard and `register_ai_run`
/// / `finish_ai_run` lifecycle.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_dedup_job(
    app: AppHandle,
    run_id: String,
    query: ArticleQuery,
    window_hours: i64,
    bypass_budget_once: bool,
    cancel: Arc<CancelSignal>,
    sink: DedupProgressSink,
) -> AppResult<()> {
    let state = app.state::<AppState>();
    let window_hours = window_hours.clamp(12, 168);

    // ── Stage 0: load settings, language labels, candidates, and warm vectors ─
    let query_db = query.clone();
    let embeddings_for_read = Arc::clone(&state.embeddings);
    let (
        target_lang,
        references_heading,
        virtual_feed_title,
        candidates,
        embedding_settings,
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
            let embedding_settings = EmbeddingSettings::from_conn(conn);
            let model_id = embedding_settings.model_id();
            let vectors = if candidates.len() >= 2 && embedding_settings.engine != "disabled" {
                dedup::collect_indexed_vectors(&embeddings_for_read, conn, &model_id, &candidates)
                    .unwrap_or_default()
            } else {
                HashMap::new()
            };
            Ok::<_, AppError>((
                target_lang,
                references_heading,
                virtual_feed_title,
                candidates,
                embedding_settings,
                vectors,
            ))
        })
        .await?;

    let candidate_count = candidates.len();
    sink.on_scanning(&state, &run_id, candidate_count);
    if candidate_count < 2 {
        // Nothing to compare — zero tokens spent, zero writes, never triggers
        // budget caps.
        sink.on_done(
            &state,
            &run_id,
            candidate_count,
            0,
            0,
            0,
            false,
            None,
            false,
        );
        return Ok(());
    }

    // ── Stage 0.5: on-demand embeddings + calibrated local pre-clustering ────
    if embedding_settings.engine != "disabled" && !cancel.is_cancelled() {
        let computed = dedup::embed_missing_candidates(
            &state.embeddings,
            &embedding_settings,
            &candidates,
            &mut vectors,
            &dedup::OnDemandEmbedConfig::default(),
            Some(cancel.as_ref()),
        )
        .await;
        if !computed.is_empty() {
            let model_id = embedding_settings.model_id();
            let rows_to_write: Vec<(i64, usize, String, Vec<u8>)> = computed
                .into_iter()
                .map(|c| {
                    let dim = c.vector.len();
                    let blob = embeddings::encode_f32_le(&c.vector);
                    (c.article_id, dim, c.content_hash, blob)
                })
                .collect();
            let _ = state
                .db
                .write(move |conn| {
                    let _ =
                        db::upsert_article_embeddings_batch_ids(conn, &model_id, &rows_to_write);
                })
                .await;
        }
    }

    if cancel.is_cancelled() {
        sink.on_done(&state, &run_id, candidate_count, 0, 0, 0, true, None, false);
        return Ok(());
    }

    let plan =
        dedup::plan_stage1_batches(&candidates, &vectors, &dedup::PreclusterConfig::default());
    if plan.batches.is_empty() {
        // Every candidate was pruned locally as a high-confidence singleton —
        // zero Stage 1 LLM tokens spent, zero merges needed.
        sink.on_clusters_found(&state, &run_id, 0, 0);
        sink.on_done(
            &state,
            &run_id,
            candidate_count,
            0,
            0,
            0,
            false,
            None,
            false,
        );
        return Ok(());
    }

    // Resolve Stage 1 for the first batch BEFORE creating the `dedup_runs` row
    // so an immediate hard budget block fails cleanly without leaving a stray
    // `running` row.
    let first_stage1_resolved = resolve_stage1_for_candidates(
        plan.batches
            .first()
            .map(|b| b.article_ids.len())
            .unwrap_or(0),
        || {
            let app_db = app.clone();
            let db = state.db.clone();
            async move {
                db.read(move |conn| {
                    resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
                })
                .await
            }
        },
    )
    .await?;
    let Some(first_stage1_resolved) = first_stage1_resolved else {
        sink.on_clusters_found(&state, &run_id, 0, 0);
        sink.on_done(
            &state,
            &run_id,
            candidate_count,
            0,
            0,
            0,
            false,
            None,
            false,
        );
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

    // ── Stage 1: batched cross-lingual LLM verification ──────────────────────
    let http = state.http();
    // PR #95 two-phase split, adapted onto the Stage 0.5 architecture:
    // Stage 0.5 planning needs full candidate features (body-text tokens,
    // URLs, timestamps — see `plan_stage1_batches`), so the full rows are
    // required up to that point. For Stage 1 we keep only the lightweight
    // `DedupStage1Candidate` projection (bounded 512-char lead, scan-time
    // identity) and drop the full rows; Stage 2 re-hydrates just the
    // shortlisted cluster ids afterwards.
    let stage1_by_id: HashMap<i64, db::DedupStage1Candidate> = candidates
        .iter()
        .map(|c| {
            let projected = db::DedupStage1Candidate::from(c);
            (projected.id, projected)
        })
        .collect();
    drop(candidates);
    let mut batch_clusters: Vec<Vec<dedup::ValidatedCluster>> =
        Vec::with_capacity(plan.batches.len());
    let mut first_resolved = Some(first_stage1_resolved);

    for (batch_idx, batch) in plan.batches.iter().enumerate() {
        if cancel.is_cancelled() {
            let run_id_w = run_id.clone();
            state
                .db
                .write(move |conn| {
                    let _ = db::finish_dedup_run(conn, &run_id_w, "cancelled", 0, 0);
                })
                .await;
            sink.on_done(&state, &run_id, candidate_count, 0, 0, 0, true, None, false);
            return Ok(());
        }

        let batch_sources: Vec<db::DedupStage1Candidate> = batch
            .article_ids
            .iter()
            .filter_map(|id| stage1_by_id.get(id).cloned())
            .collect();
        if batch_sources.len() < 2 {
            continue;
        }

        // Re-resolve per batch so monthly budget caps are enforced across all
        // Stage 1 batches (a mid-run budget cap stops further Stage 1 batches
        // without discarding clusters already verified in earlier batches).
        let stage1_resolved = if let Some(r) = first_resolved.take() {
            r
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
                Err(e) if e.code_str() == "aiBudgetExceeded" && batch_idx > 0 => break,
                Err(e) => {
                    let run_id_w = run_id.clone();
                    state
                        .db
                        .write(move |conn| {
                            let _ = db::finish_dedup_run(conn, &run_id_w, "failed", 0, 0);
                        })
                        .await;
                    return Err(e);
                }
            }
        };

        let stage1_stamp = UsageStamp::new(&stage1_resolved);
        let stage1_outcome = match ai::complete_chat_cancellable(
            &http,
            &stage1_resolved.cfg,
            dedup::STAGE1_SYSTEM_PROMPT,
            &dedup::build_stage1_batch_prompt(&batch_sources, batch.lead_chars),
            dedup::stage1_batch_max_tokens(batch_sources.len()),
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
                let run_id_w = run_id.clone();
                state
                    .db
                    .write(move |conn| {
                        stage1_stamp.record(conn, ai::TokenUsage::default(), "error");
                        let _ = db::finish_dedup_run(conn, &run_id_w, "failed", 0, 0);
                    })
                    .await;
                return Err(e);
            }
        };

        let stage1_cancelled = cancel.is_cancelled();
        if stage1_cancelled || !stage1_outcome.completed {
            let status = if stage1_cancelled {
                "cancelled"
            } else {
                "failed"
            };
            let run_id_w = run_id.clone();
            state
                .db
                .write(move |conn| {
                    let _ = db::finish_dedup_run(conn, &run_id_w, status, 0, 0);
                })
                .await;
            sink.on_done(
                &state,
                &run_id,
                candidate_count,
                0,
                0,
                if stage1_cancelled { 0 } else { 1 },
                stage1_cancelled,
                None,
                !stage1_cancelled,
            );
            return Ok(());
        }

        let batch_valid_ids: HashSet<i64> = batch_sources.iter().map(|c| c.id).collect();
        let parsed =
            match dedup::parse_and_validate_clusters(&stage1_outcome.text, &batch_valid_ids) {
                Ok(c) => c,
                Err(e) => {
                    let run_id_w = run_id.clone();
                    state
                        .db
                        .write(move |conn| {
                            let _ = db::finish_dedup_run(conn, &run_id_w, "failed", 0, 0);
                        })
                        .await;
                    return Err(e);
                }
            };
        batch_clusters.push(parsed);
    }

    let clusters = dedup::merge_validated_clusters(batch_clusters);
    // Stage 1 is over: retain only the shortlisted scan-time identities and
    // drop the lightweight projection before Stage 2 hydration.
    let (shortlisted_ids, stage1_identities) =
        dedup::collect_shortlisted_identities(stage1_by_id.into_values().collect(), &clusters);
    let total = clusters.len();
    let total_sources: usize = clusters.iter().map(|c| c.article_ids.len()).sum();
    sink.on_clusters_found(&state, &run_id, total, total_sources);

    if total == 0 {
        let run_id_done = run_id.clone();
        state
            .db
            .write(move |conn| db::finish_dedup_run(conn, &run_id_done, "completed", 0, 0))
            .await?;
        sink.on_done(
            &state,
            &run_id,
            candidate_count,
            0,
            0,
            0,
            false,
            None,
            false,
        );
        return Ok(());
    }

    // ── Stage 2 hydration ────────────────────────────────────────────────────
    // The full Stage 0 rows were dropped after the Stage 1 projection; load
    // only the shortlisted cluster ids in one batched query. Each hydrated row
    // is revalidated against its Stage 1 scan-time identity in
    // `resolve_cluster_sources` before Stage 2 synthesis.
    let hydrated = match state
        .db
        .read(move |conn| db::load_dedup_candidates_by_ids(conn, &shortlisted_ids))
        .await
    {
        Ok(rows) => rows,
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
    };

    // ── Stage 2: concurrent per-cluster synthesis + atomic commits ───────────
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
        // Stage 2 only ever sees hydrated rows for the shortlisted ids. Every
        // row must still match its Stage 1 scan-time identity
        // `(id, guid, feed_id, feed_url)`; a missing or drifted row (deleted,
        // marked read, or id recycled mid-run) skips the whole cluster.
        let Some(sources_task) =
            dedup::resolve_cluster_sources(&cluster, &hydrated, &stage1_identities)
        else {
            sink.on_cluster_skipped(&state, &run_id);
            continue;
        };
        let topic = dedup::cluster_topic(&cluster, &sources_task);
        tasks.spawn(async move {
            let result: AppResult<Option<(i64, String, Vec<i64>)>> = async {
                let _permit = sem_task
                    .acquire_owned()
                    .await
                    .map_err(|e| AppError::other(e.to_string()))?;
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }
                let resolved = {
                    let state_task = app_task.state::<AppState>();
                    let app_db = app_task.clone();
                    match state_task
                        .db
                        .read(move |conn| {
                            resolve_for_ui(&app_db, conn, AiTaskKind::DedupMerge, bypass_task)
                        })
                        .await
                    {
                        Ok(r) => r,
                        Err(e) if e.code_str() == "aiBudgetExceeded" => return Ok(None),
                        Err(e) => return Err(e),
                    }
                };
                let stamp_task = UsageStamp::new(&resolved);
                sink_task.on_cluster_started(&run_id_task, index, total_task, &topic);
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
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }
                if !outcome.completed {
                    return Err(AppError::code("aiDedupIncomplete"));
                }
                let Some(merged) = dedup::assemble_merged_html(
                    &outcome.text,
                    &cluster,
                    &sources_task,
                    &images,
                    heading_task,
                ) else {
                    return Ok(None);
                };
                let state_task = app_task.state::<AppState>();
                let run_id_commit = run_id_task.clone();
                let cancel_commit = Arc::clone(&cancel_task);
                let reason_commit = cluster.reason.clone();
                let article_ids_commit = cluster.article_ids.clone();
                let merged_title = merged.title.clone();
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
                        Ok(Some((merged_article_id, merged_title, article_ids_commit)))
                    })
                    .await
            }
            .await;

            let state_task = app_task.state::<AppState>();
            match result {
                Ok(Some((merged_article_id, title, source_article_ids))) => {
                    let _ = app_task.emit("feeds-updated", 0);
                    state_task.flush_unread_surfaces(&app_task).await;
                    sink_task.on_cluster_merged(
                        &state_task,
                        ClusterMergeNotification {
                            run_id: &run_id_task,
                            index,
                            total: total_task,
                            merged_article_id,
                            title: &title,
                            source_article_ids: &source_article_ids,
                        },
                    );
                    ClusterOutcome::Merged(MergedClusterOutcome {
                        merged_article_id,
                        source_count: source_article_ids.len(),
                    })
                }
                Ok(None) => {
                    sink_task.on_cluster_skipped(&state_task, &run_id_task);
                    ClusterOutcome::Skipped
                }
                Err(e) => {
                    if cancel_task.is_cancelled()
                        || matches!(
                            e,
                            AppError::Coded("dedupRunNotRunning" | "dedupSourceNotUnread")
                        )
                    {
                        sink_task.on_cluster_skipped(&state_task, &run_id_task);
                        ClusterOutcome::Skipped
                    } else {
                        sink_task.on_cluster_failed(
                            &state_task,
                            &run_id_task,
                            index,
                            total_task,
                            &topic,
                            &e.to_string(),
                        );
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
                source_count += merged.source_count;
                if first_merged_article_id.is_none() {
                    first_merged_article_id = Some(merged.merged_article_id);
                }
            }
            Ok(ClusterOutcome::Skipped) => {}
            Ok(ClusterOutcome::Failed) => failed_count += 1,
            Err(_) => {
                failed_count += 1;
                if let DedupProgressSink::Web = sink {
                    DedupProgressSink::patch_web(&state, &run_id, |job| {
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
            let _ = db::finish_dedup_run(conn, &run_id_finish, status, merged_count, source_count);
        })
        .await;
    sink.on_done(
        &state,
        &run_id,
        candidate_count,
        merged_count,
        source_count,
        failed_count,
        cancelled,
        first_merged_article_id,
        false,
    );
    if let DedupProgressSink::Web = sink {
        let _ = app.emit("mobile-sync", ());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_scope_kind_maps_all_article_queries() {
        assert_eq!(dedup_scope_kind(&ArticleQuery::All), ("all", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Unread), ("unread", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Feed(7)), ("feed", Some(7)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Folder(3)),
            ("folder", Some(3))
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::Tag(9)), ("tag", Some(9)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Topic(11)),
            ("topic", Some(11))
        );
    }

    #[tokio::test]
    async fn zero_batch_plan_never_resolves_stage1_budget() {
        // Mirrors the singleton-pruned short-circuit in `run_dedup_job`:
        // when `plan.batches` is empty (first batch len == 0),
        // `resolve_stage1_for_candidates` returns Ok(None) without invoking the
        // budget-gated resolver.
        let called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called_c = Arc::clone(&called);
        let res = resolve_stage1_for_candidates(0, move || {
            called_c.store(true, std::sync::atomic::Ordering::SeqCst);
            async { Err(AppError::code("aiBudgetExceeded")) }
        })
        .await;
        assert!(res.unwrap().is_none());
        assert!(!called.load(std::sync::atomic::Ordering::SeqCst));
    }
}
