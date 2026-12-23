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

enum Stage1BatchOutcome {
    Clusters(Vec<dedup::ValidatedCluster>),
    Cancelled,
    BudgetExceeded,
    ParseOrIncomplete(AppError),
}

/// Run synchronous Stage 0.5 feature extraction + `O(M^2 * D)` pairwise vector
/// calibration on Tokio's blocking thread pool with zero-clone ownership
/// transfer, dropping `vectors` once the plan is built.
async fn plan_stage1_batches_blocking(
    candidates: Vec<db::DedupCandidateRow>,
    vectors: HashMap<i64, Vec<f32>>,
    cfg: dedup::PreclusterConfig,
) -> AppResult<(dedup::PreclusterPlan, Vec<db::DedupCandidateRow>)> {
    tokio::task::spawn_blocking(move || {
        let plan = dedup::plan_stage1_batches(&candidates, &vectors, &cfg);
        drop(vectors);
        (plan, candidates)
    })
    .await
    .map_err(|e| AppError::other(format!("dedup precluster task failed: {e}")))
}

#[allow(clippy::too_many_arguments)]
async fn resolve_stage1_config(
    app: &AppHandle,
    state: &AppState,
    bypass_budget_once: bool,
    first_resolved: &mut Option<crate::commands::ResolvedAiCall>,
) -> AppResult<Result<crate::commands::ResolvedAiCall, ()>> {
    if let Some(r) = first_resolved.take() {
        return Ok(Ok(r));
    }
    let app_db = app.clone();
    match state
        .db
        .read(move |conn| {
            resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
        })
        .await
    {
        Ok(r) => Ok(Ok(r)),
        Err(e) if e.code_str() == "aiBudgetExceeded" => Ok(Err(())),
        Err(e) => Err(e),
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_stage1_call(
    http: &reqwest::Client,
    state: &AppState,
    resolved: &crate::commands::ResolvedAiCall,
    user_prompt: &str,
    max_tokens: u32,
    valid_ids: &HashSet<i64>,
    cancel: &CancelSignal,
) -> AppResult<Stage1BatchOutcome> {
    let stamp = UsageStamp::new(resolved);
    let outcome = match ai::complete_chat_cancellable(
        http,
        &resolved.cfg,
        dedup::STAGE1_SYSTEM_PROMPT,
        user_prompt,
        max_tokens,
        Some(cancel),
    )
    .await
    {
        Ok(outcome) => {
            let status = usage_status(outcome.completed, cancel.is_cancelled());
            stamp.record_pool(&state.db, outcome.usage, status).await;
            outcome
        }
        Err(e) => {
            stamp
                .record_pool(&state.db, ai::TokenUsage::default(), "error")
                .await;
            return Err(e);
        }
    };

    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }
    if !outcome.completed {
        return Ok(Stage1BatchOutcome::ParseOrIncomplete(AppError::code(
            "aiDedupIncomplete",
        )));
    }
    match dedup::parse_and_validate_clusters(&outcome.text, valid_ids) {
        Ok(clusters) => Ok(Stage1BatchOutcome::Clusters(clusters)),
        Err(e) => Ok(Stage1BatchOutcome::ParseOrIncomplete(e)),
    }
}

/// Execute one Stage 1 batch with structured reliability recovery:
/// 1. Initial call with standard batch prompt.
/// 2. On truncation or unparseable JSON, 1 automatic retry with an explicit
///    corrective JSON hint and boosted token cap.
/// 3. If retry still fails and the batch has >= 4 articles, split the batch
///    in half and verify each half independently.
#[allow(clippy::too_many_arguments)]
async fn verify_stage1_batch_with_recovery(
    app: &AppHandle,
    state: &AppState,
    http: &reqwest::Client,
    batch_sources: &[db::DedupStage1Candidate],
    lead_chars: usize,
    bypass_budget_once: bool,
    cancel: &CancelSignal,
    first_resolved: &mut Option<crate::commands::ResolvedAiCall>,
) -> AppResult<Stage1BatchOutcome> {
    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }
    let resolved =
        match resolve_stage1_config(app, state, bypass_budget_once, first_resolved).await? {
            Ok(r) => r,
            Err(()) => return Ok(Stage1BatchOutcome::BudgetExceeded),
        };

    let valid_ids: HashSet<i64> = batch_sources.iter().map(|c| c.id).collect();
    let base_tokens = dedup::stage1_batch_max_tokens(batch_sources.len());
    let prompt = dedup::build_stage1_batch_prompt(batch_sources, lead_chars);

    let first = execute_stage1_call(
        http,
        state,
        &resolved,
        &prompt,
        base_tokens,
        &valid_ids,
        cancel,
    )
    .await?;
    let first_err = match first {
        Stage1BatchOutcome::ParseOrIncomplete(e) => e,
        other => return Ok(other),
    };

    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }

    // Automatic corrective retry (1 attempt) with boosted token budget.
    let retry_resolved =
        match resolve_stage1_config(app, state, bypass_budget_once, &mut None).await? {
            Ok(r) => r,
            Err(()) => return Ok(Stage1BatchOutcome::BudgetExceeded),
        };
    let retry_tokens = base_tokens
        .saturating_mul(2)
        .min(ai::DEDUP_CLUSTER_MAX_TOKENS);
    let retry_prompt = dedup::build_stage1_retry_prompt(batch_sources, lead_chars);
    let retry_res = execute_stage1_call(
        http,
        state,
        &retry_resolved,
        &retry_prompt,
        retry_tokens,
        &valid_ids,
        cancel,
    )
    .await?;
    let retry_err = match retry_res {
        Stage1BatchOutcome::ParseOrIncomplete(e) => e,
        other => return Ok(other),
    };

    // If the batch is large enough, sub-split into two halves to recover from
    // context/formatting overload on weaker models.
    if batch_sources.len() >= 4 && !cancel.is_cancelled() {
        let mid = batch_sources.len() / 2;
        let mut combined = Vec::new();
        let mut any_half_ok = false;
        for half in [&batch_sources[..mid], &batch_sources[mid..]] {
            if cancel.is_cancelled() {
                return Ok(Stage1BatchOutcome::Cancelled);
            }
            if half.len() < 2 {
                continue;
            }
            let half_resolved =
                match resolve_stage1_config(app, state, bypass_budget_once, &mut None).await? {
                    Ok(r) => r,
                    Err(()) => break,
                };
            let half_ids: HashSet<i64> = half.iter().map(|c| c.id).collect();
            let half_prompt = dedup::build_stage1_batch_prompt(half, lead_chars);
            let half_tokens = dedup::stage1_batch_max_tokens(half.len());
            match execute_stage1_call(
                http,
                state,
                &half_resolved,
                &half_prompt,
                half_tokens,
                &half_ids,
                cancel,
            )
            .await?
            {
                Stage1BatchOutcome::Clusters(c) => {
                    any_half_ok = true;
                    combined.extend(c);
                }
                Stage1BatchOutcome::Cancelled => return Ok(Stage1BatchOutcome::Cancelled),
                Stage1BatchOutcome::BudgetExceeded => break,
                Stage1BatchOutcome::ParseOrIncomplete(_) => {}
            }
        }
        if any_half_ok {
            return Ok(Stage1BatchOutcome::Clusters(combined));
        }
    }

    let _ = first_err;
    Ok(Stage1BatchOutcome::ParseOrIncomplete(retry_err))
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

    let precluster_cfg = dedup::PreclusterConfig::default();
    let (plan, candidates) =
        plan_stage1_batches_blocking(candidates, vectors, precluster_cfg.clone()).await?;
    if cancel.is_cancelled() {
        sink.on_done(&state, &run_id, candidate_count, 0, 0, 0, true, None, false);
        return Ok(());
    }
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
    let mut succeeded_batches = 0usize;
    let mut last_parse_err: Option<AppError> = None;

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

        match verify_stage1_batch_with_recovery(
            &app,
            &state,
            &http,
            &batch_sources,
            batch.lead_chars,
            bypass_budget_once,
            cancel.as_ref(),
            &mut first_resolved,
        )
        .await
        {
            Ok(Stage1BatchOutcome::Clusters(parsed)) => {
                succeeded_batches += 1;
                batch_clusters.push(parsed);
            }
            Ok(Stage1BatchOutcome::Cancelled) => {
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
            Ok(Stage1BatchOutcome::BudgetExceeded) => {
                if batch_idx > 0 {
                    break;
                }
                let run_id_w = run_id.clone();
                state
                    .db
                    .write(move |conn| {
                        let _ = db::finish_dedup_run(conn, &run_id_w, "failed", 0, 0);
                    })
                    .await;
                return Err(AppError::code("aiBudgetExceeded"));
            }
            Ok(Stage1BatchOutcome::ParseOrIncomplete(e)) => {
                last_parse_err = Some(e);
            }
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
    }

    if succeeded_batches == 0 {
        let err = last_parse_err.unwrap_or_else(|| AppError::code("aiDedupParseError"));
        let run_id_w = run_id.clone();
        state
            .db
            .write(move |conn| {
                let _ = db::finish_dedup_run(conn, &run_id_w, "failed", 0, 0);
            })
            .await;
        return Err(err);
    }

    let initial_clusters = dedup::merge_validated_clusters(batch_clusters);

    // ── Stage 1.5: cross-batch reconciliation for multi-batch runs ───────────
    let clusters = if plan.batches.len() > 1 && !cancel.is_cancelled() {
        let recon_plan = dedup::plan_cross_batch_reconciliation_batches(
            &plan.batches,
            &stage1_by_id,
            &initial_clusters,
            &precluster_cfg,
        );
        let mut recon_clusters: Vec<dedup::ValidatedCluster> = Vec::new();
        for batch in &recon_plan.batches {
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
                .filter_map(|id| recon_plan.candidates.get(id).cloned())
                .collect();
            if batch_sources.len() < 2 {
                continue;
            }
            match verify_stage1_batch_with_recovery(
                &app,
                &state,
                &http,
                &batch_sources,
                batch.lead_chars,
                bypass_budget_once,
                cancel.as_ref(),
                &mut None,
            )
            .await
            {
                Ok(Stage1BatchOutcome::Clusters(c)) => recon_clusters.extend(c),
                Ok(Stage1BatchOutcome::Cancelled) => {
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
                Ok(Stage1BatchOutcome::BudgetExceeded) => break,
                Ok(Stage1BatchOutcome::ParseOrIncomplete(_)) | Err(_) => {
                    // Best-effort reconciliation: keep all Stage 1 clusters intact.
                }
            }
        }
        dedup::apply_cross_batch_reconciliation(initial_clusters, recon_clusters)
    } else {
        initial_clusters
    };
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

    #[tokio::test(flavor = "current_thread")]
    async fn plan_stage1_batches_blocking_matches_sync_plan_without_blocking_runtime() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::Duration;

        // Build 260 synthetic candidates with 384-dim narrow-cone vectors so
        // `plan_stage1_batches` performs ~33k pairwise 384-dim dot products.
        let n = 260i64;
        let dim = 384usize;
        let mut candidates = Vec::with_capacity(n as usize);
        let mut vectors = HashMap::with_capacity(n as usize);
        for id in 1..=n {
            let (title, body) = if id == 1 || id == 2 {
                (
                    "OpenAI launches GPT-5 with 256k context".to_string(),
                    "Unified reasoning model released today.".to_string(),
                )
            } else {
                (
                    format!("Synthetic dispatch item zx{id:04} m{}", id * 17),
                    format!("Independent news story body k{id} q{}.", id * 23),
                )
            };
            candidates.push(db::DedupCandidateRow {
                id,
                guid: format!("guid-{id}"),
                feed_id: id,
                feed_url: format!("https://example.com/feed-{id}.xml"),
                folder_id: None,
                feed_title: format!("Feed {id}"),
                title,
                url: Some(format!("https://example.com/post/{id}")),
                published_at: Some("2026-11-28T09:00:00+00:00".to_string()),
                effective_date: "2026-11-28 09:00:00".to_string(),
                content_html: Some(format!("<p>{body}</p>")),
                extracted_html: None,
                summary: None,
                body_text: body,
                image_url: None,
            });
            let mut v = vec![0.0f32; dim];
            v[0] = 0.92;
            if id == 1 || id == 2 {
                v[1] = 0.36;
                v[2] = if id == 1 { 0.08 } else { 0.05 };
            } else {
                let slot = 3 + ((id as usize) % (dim - 3));
                v[slot] = 0.39;
            }
            embeddings::l2_normalize(&mut v);
            vectors.insert(id, v);
        }

        let cfg = dedup::PreclusterConfig::default();
        let expected = dedup::plan_stage1_batches(&candidates, &vectors, &cfg);

        // Run a concurrent 1ms timer on this single-threaded runtime while
        // `plan_stage1_batches_blocking` executes on the blocking pool.
        let done = Arc::new(AtomicBool::new(false));
        let ticks = Arc::new(AtomicUsize::new(0));
        let done_t = Arc::clone(&done);
        let ticks_t = Arc::clone(&ticks);
        let ticker = tokio::spawn(async move {
            while !done_t.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(1)).await;
                ticks_t.fetch_add(1, Ordering::Relaxed);
            }
        });
        // Yield once so the ticker task starts before pre-clustering runs.
        tokio::task::yield_now().await;

        let (plan, returned_candidates) = plan_stage1_batches_blocking(candidates, vectors, cfg)
            .await
            .expect("blocking precluster succeeds");
        done.store(true, Ordering::Relaxed);
        let _ = ticker.await;

        assert_eq!(returned_candidates.len(), n as usize);
        assert_eq!(plan.used_vector_pruning, expected.used_vector_pruning);
        assert_eq!(plan.embedded_count, expected.embedded_count);
        assert_eq!(plan.edge_count, expected.edge_count);
        assert_eq!(plan.pruned_singleton_ids, expected.pruned_singleton_ids);
        assert_eq!(plan.batches.len(), expected.batches.len());
        for (actual, exp) in plan.batches.iter().zip(expected.batches.iter()) {
            assert_eq!(actual.article_ids, exp.article_ids);
            assert_eq!(actual.lead_chars, exp.lead_chars);
            assert_eq!(actual.has_cross_lingual, exp.has_cross_lingual);
            assert_eq!(actual.from_fallback, exp.from_fallback);
        }
        assert!(
            ticks.load(Ordering::Relaxed) > 0,
            "concurrent timer on current_thread runtime must keep ticking while pre-clustering runs"
        );
    }
}
