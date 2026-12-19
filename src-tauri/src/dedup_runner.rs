//! Unified hybrid AI deduplication orchestrator shared by the desktop Tauri
//! command (`commands::ai_dedup_articles`) and the LAN mobile web endpoint
//! (`web_server::dedup_run_web`).
//!
//! Pipeline stages:
//! - Stage 0: Load unread standard candidates + settings from SQLite.
//! - Stage 0.5: Load warm vectors via `EmbeddingManager::with_vector_index`,
//!   embed unindexed candidates on demand within a bounded cap & time budget
//!   (persisting + write-through caching), calibrate pairwise cosines against
//!   the window distribution, fuse with lexical/metadata signals, and prune
//!   high-confidence singletons. Falls back cleanly to lexical + time-ordered
//!   batching when embeddings are disabled or unavailable.
//! - Stage 1: Verify bounded neighborhood batches through `AiTaskKind::DedupCluster`
//!   with per-batch budget checks, `CancelSignal` checks, `UsageStamp` tracking,
//!   and strict `parse_and_validate_clusters` ID validation.
//! - Stage 2: Concurrent lossless synthesis through `AiTaskKind::DedupMerge`
//!   with per-cluster atomic commits and live progress reporting.

use crate::commands::{UsageStamp, refresh_unread_surfaces, resolve_for_ui, usage_status};
use crate::state::AppState;
use papr_core::ai::{self, CancelSignal};
use papr_core::db;
use papr_core::dedup::{self, PreclusterConfig};
use papr_core::embeddings::{self, EmbeddingSettings};
use papr_core::error::{AppError, AppResult};
use papr_core::models::{AiTaskKind, ArticleQuery};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Parameters for one unified dedup run.
pub(crate) struct DedupRunRequest {
    pub run_id: String,
    pub query: ArticleQuery,
    pub window_hours: i64,
    pub bypass_budget_once: bool,
    pub cancel: Arc<CancelSignal>,
}

/// Progress sink implemented separately by the desktop IPC channel and the LAN
/// web job state so both surfaces share 100% of the pipeline logic.
pub(crate) trait DedupProgressSink: Send + Sync + 'static {
    fn on_scanning(&self, run_id: &str, candidate_count: usize);
    fn on_clusters_found(&self, run_id: &str, cluster_count: usize, total_sources: usize);
    fn on_cluster_started(&self, run_id: &str, index: usize, total: usize, topic: &str);
    fn on_cluster_merged(
        &self,
        run_id: &str,
        index: usize,
        total: usize,
        merged_article_id: i64,
        title: &str,
        source_article_ids: &[i64],
    );
    fn on_cluster_skipped(&self, run_id: &str);
    fn on_cluster_failed(
        &self,
        run_id: &str,
        index: usize,
        total: usize,
        topic: &str,
        error: &str,
    );
    fn on_stage1_aborted(&self, run_id: &str, candidate_count: usize, cancelled: bool);
    #[allow(clippy::too_many_arguments)]
    fn on_done(
        &self,
        run_id: &str,
        candidate_count: usize,
        merged_count: usize,
        source_count: usize,
        failed_count: usize,
        cancelled: bool,
        first_merged_article_id: Option<i64>,
    );
}

struct MergedClusterOutcome {
    merged_article_id: i64,
    title: String,
    source_article_ids: Vec<i64>,
}

enum ClusterOutcome {
    Merged(MergedClusterOutcome),
    Skipped,
    Failed,
}

fn scope_kind_and_id(query: &ArticleQuery) -> (&'static str, Option<i64>) {
    match query {
        ArticleQuery::All => ("all", None),
        ArticleQuery::Unread => ("unread", None),
        ArticleQuery::Feed(id) => ("feed", Some(*id)),
        ArticleQuery::Folder(id) => ("folder", Some(*id)),
        ArticleQuery::Tag(id) => ("tag", Some(*id)),
        ArticleQuery::Topic(id) => ("topic", Some(*id)),
        ArticleQuery::Starred | ArticleQuery::ReadLater | ArticleQuery::AiDedup => {
            ("starred", None)
        }
    }
}

/// Execute the unified Stage 0 → 0.5 → 1 → 2 hybrid dedup pipeline.
pub(crate) async fn run_dedup<S: DedupProgressSink>(
    app: AppHandle,
    req: DedupRunRequest,
    sink: Arc<S>,
) -> AppResult<()> {
    let state = app.state::<AppState>();
    let run_id = req.run_id;
    let query = req.query;
    let window_hours = req.window_hours.clamp(12, 168);
    let bypass = req.bypass_budget_once;
    let cancel = req.cancel;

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
    sink.on_scanning(&run_id, candidate_count);
    if candidate_count < 2 {
        // Nothing to compare — zero tokens spent, zero writes.
        sink.on_done(&run_id, candidate_count, 0, 0, 0, false, None);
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
        sink.on_done(&run_id, candidate_count, 0, 0, 0, true, None);
        return Ok(());
    }

    let plan = dedup::build_precluster_plan(&candidates, &vectors, &precluster_cfg);
    if plan.batches.is_empty() {
        // Every candidate was pruned as a high-confidence singleton — zero LLM
        // calls, zero budget spend, zero DB writes.
        sink.on_done(&run_id, candidate_count, 0, 0, 0, false, None);
        return Ok(());
    }

    // Resolve Stage 1 only once Stage 0.5 confirms there is at least one
    // verification batch to send.
    let first_stage1_resolved = {
        let app_db = app.clone();
        state
            .db
            .read(move |conn| resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass))
            .await?
    };

    let (scope_kind, scope_id) = scope_kind_and_id(&query);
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
    // cancellation are checked before every batch.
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
            sink.on_stage1_aborted(&run_id, candidate_count, true);
            return Ok(());
        }

        let resolved = if let Some(first) = first_resolved_slot.take() {
            first
        } else {
            let app_db = app.clone();
            match state
                .db
                .read(move |conn| resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass))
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
            sink.on_stage1_aborted(&run_id, candidate_count, stage1_cancelled);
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
    sink.on_clusters_found(&run_id, total, total_sources);

    if total == 0 {
        let run_id_done = run_id.clone();
        state
            .db
            .write(move |conn| db::finish_dedup_run(conn, &run_id_done, "completed", 0, 0))
            .await?;
        sink.on_done(&run_id, candidate_count, 0, 0, 0, false, None);
        return Ok(());
    }

    // Stage 2: concurrent per-cluster synthesis + atomic commits.
    let sem = Arc::new(tokio::sync::Semaphore::new(dedup::STAGE2_CONCURRENCY));
    let mut tasks = tokio::task::JoinSet::new();
    for (idx, cluster) in clusters.into_iter().enumerate() {
        let index = idx + 1; // 1-based for `{{current}}/{{total}}` UI display.
        let app_task = app.clone();
        let sink_task = Arc::clone(&sink);
        let http_task = http.clone();
        let cancel_task = Arc::clone(&cancel);
        let sem_task = Arc::clone(&sem);
        let bypass_task = bypass;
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
                    let _ = app_task.emit("feeds-updated", 0);
                    refresh_unread_surfaces(&app_task).await;
                    sink_task.on_cluster_merged(
                        &run_id_task,
                        index,
                        total_task,
                        merged.merged_article_id,
                        &merged.title,
                        &merged.source_article_ids,
                    );
                    ClusterOutcome::Merged(merged)
                }
                Ok(None) => {
                    sink_task.on_cluster_skipped(&run_id_task);
                    ClusterOutcome::Skipped
                }
                Err(e) => {
                    if cancel_task.is_cancelled()
                        || matches!(
                            e,
                            AppError::Coded("dedupRunNotRunning" | "dedupSourceNotUnread")
                        )
                    {
                        sink_task.on_cluster_skipped(&run_id_task);
                        ClusterOutcome::Skipped
                    } else {
                        sink_task.on_cluster_failed(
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
                source_count += merged.source_article_ids.len();
                if first_merged_article_id.is_none() {
                    first_merged_article_id = Some(merged.merged_article_id);
                }
            }
            Ok(ClusterOutcome::Skipped) => {}
            Ok(ClusterOutcome::Failed) => failed_count += 1,
            Err(_) => {
                sink.on_cluster_failed(&run_id, 0, total, "", "dedup task panicked");
                failed_count += 1;
            }
        }
    }

    let finished = cancel.is_cancelled();
    let status = if finished { "cancelled" } else { "completed" };
    let run_id_finish = run_id.clone();
    state
        .db
        .write(move |conn| {
            let _ = db::finish_dedup_run(conn, &run_id_finish, status, merged_count, source_count);
        })
        .await;
    sink.on_done(
        &run_id,
        candidate_count,
        merged_count,
        source_count,
        failed_count,
        finished,
        first_merged_article_id,
    );
    Ok(())
}
