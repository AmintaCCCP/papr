//! Dedicated Tauri IPC commands for Papr's 3-tier local semantic presets,
//! on-demand model downloads & cache cleanup, Stage-2 zero-shot reranker toggle,
//! and source-isolated re-tagging.

use crate::db;
use crate::embeddings::{
    EmbeddingSettings, SemanticOverviewStatus, SETTING_PRESET, SETTING_RERANKER_ENABLED,
};
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use papr_core::auto_tagger::{
    self, AutoTagBackfillReport, AutoTagMode, AutoTagSettings, DEFAULT_BACKFILL_LIMIT,
};
use papr_core::semantic::presets::{SemanticModelSlot, SemanticPreset};
use serde::Serialize;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SemanticDownloadProgressEvent {
    slot: SemanticModelSlot,
    pct: f32,
}

async fn load_overview(state: &AppState) -> AppResult<SemanticOverviewStatus> {
    let (settings, indexed, total, inventory) = state
        .db
        .read(|conn| {
            let settings = EmbeddingSettings::from_conn(conn);
            let (indexed, total) =
                db::embedding_counts(conn, &settings.model_id(), settings.scope_days)?;
            let inventory = db::embedding_model_inventory(conn)?;
            Ok::<_, AppError>((settings, indexed, total, inventory))
        })
        .await?;
    Ok(state
        .embeddings
        .overview(&settings, indexed, total, &inventory))
}

/// Return the full linked semantic overview (active preset, engine, model slots,
/// disk usage, reranker readiness, and whether a vector index rebuild is needed).
#[tauri::command]
pub async fn semantic_get_overview(
    state: State<'_, AppState>,
) -> AppResult<SemanticOverviewStatus> {
    load_overview(state.inner()).await
}

/// Switch the active local semantic preset (`speed` | `balanced` | `quality`).
///
/// Switching between `balanced` and `quality` reuses the exact same 768d
/// EmbeddingGemma base vector index and does **not** require rebuilding vectors.
/// Switching across dimensions (`speed` 384d <-> `balanced`/`quality` 768d)
/// invalidates the in-memory vector cache and surfaces `needsRebuild = true`.
#[tauri::command]
pub async fn semantic_set_preset(
    app: AppHandle,
    state: State<'_, AppState>,
    preset: SemanticPreset,
) -> AppResult<SemanticOverviewStatus> {
    let prev_model_id = state
        .db
        .write(move |conn| {
            let prev = EmbeddingSettings::from_conn(conn);
            db::set_setting(conn, SETTING_PRESET, preset.as_str())?;
            Ok::<_, AppError>(prev.model_id())
        })
        .await?;

    let overview = load_overview(state.inner()).await?;
    if prev_model_id != overview.model_id {
        state.embeddings.invalidate();
    }
    let _ = app.emit("semantic:overview-updated", &overview);
    Ok(overview)
}

/// Enable or disable the Stage-2 zero-shot reranker in `quality` mode.
#[tauri::command]
pub async fn semantic_set_reranker_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> AppResult<SemanticOverviewStatus> {
    state
        .db
        .write(move |conn| {
            db::set_setting(
                conn,
                SETTING_RERANKER_ENABLED,
                if enabled { "1" } else { "0" },
            )
        })
        .await?;
    let overview = load_overview(state.inner()).await?;
    let _ = app.emit("semantic:overview-updated", &overview);
    Ok(overview)
}

/// Download a specific on-demand model slot (`base_speed`, `base_balanced`,
/// `reranker_quality`) or `"active_base"` for the currently selected preset.
#[tauri::command]
pub async fn semantic_download_model(
    app: AppHandle,
    state: State<'_, AppState>,
    slot: String,
) -> AppResult<()> {
    let target_slot = if slot == "active_base" || slot == "base" {
        let settings = state.db.read(EmbeddingSettings::from_conn).await;
        settings.active_base_slot()
    } else {
        SemanticModelSlot::from_str_id(&slot)
            .ok_or_else(|| AppError::coded_detail("embeddingUnknownModelSlot", slot))?
    };

    let manager = state.embeddings.clone();
    tauri::async_runtime::spawn(async move {
        let emitter = app.clone();
        let result = manager
            .download_slot_with_progress(target_slot, move |pct| {
                let _ = emitter.emit("embedding:download-progress", pct);
                let _ = emitter.emit(
                    "semantic:download-progress",
                    SemanticDownloadProgressEvent {
                        slot: target_slot,
                        pct,
                    },
                );
            })
            .await;
        if let Err(e) = &result {
            log::warn!("semantic model download ({:?}) failed: {e}", target_slot);
        }
        if let Some(st) = app.try_state::<AppState>() {
            if let Ok(overview) = load_overview(st.inner()).await {
                let _ = app.emit("semantic:overview-updated", &overview);
            }
            let counts = st
                .db
                .read(|conn| {
                    let settings = EmbeddingSettings::from_conn(conn);
                    let counts =
                        db::embedding_counts(conn, &settings.model_id(), settings.scope_days).ok();
                    (settings, counts)
                })
                .await;
            if let (settings, Some((indexed, total))) = counts {
                let status = st.embeddings.status(&settings, indexed, total);
                let _ = app.emit("embedding:index-progress", status);
            }
        }
    });
    Ok(())
}

/// Delete local cached model files for a specific slot (or `"all"` / `"legacy"`)
/// to free disk space.
#[tauri::command]
pub async fn semantic_delete_model(
    app: AppHandle,
    state: State<'_, AppState>,
    slot: String,
) -> AppResult<SemanticOverviewStatus> {
    if slot == "all" {
        for s in SemanticModelSlot::ALL {
            state.embeddings.delete_slot(s)?;
        }
    } else if slot == "active_base" || slot == "base" {
        let settings = state.db.read(EmbeddingSettings::from_conn).await;
        state.embeddings.delete_slot(settings.active_base_slot())?;
    } else {
        let target = SemanticModelSlot::from_str_id(&slot)
            .ok_or_else(|| AppError::coded_detail("embeddingUnknownModelSlot", slot))?;
        state.embeddings.delete_slot(target)?;
    }
    let overview = load_overview(state.inner()).await?;
    let _ = app.emit("semantic:overview-updated", &overview);
    Ok(overview)
}

/// Rebuild the article vector index for the active model/preset, optionally
/// pruning orphaned vectors from previous models/dimensions.
#[tauri::command]
pub async fn semantic_rebuild_index(
    app: AppHandle,
    state: State<'_, AppState>,
    prune_other_models: Option<bool>,
) -> AppResult<SemanticOverviewStatus> {
    let prune = prune_other_models.unwrap_or(true);
    let model_id = state
        .db
        .write(move |conn| {
            let settings = EmbeddingSettings::from_conn(conn);
            let mid = settings.model_id();
            db::delete_embeddings_for_model(conn, &mid)?;
            if prune {
                db::delete_other_model_embeddings(conn, &mid)?;
            }
            Ok::<_, AppError>(mid)
        })
        .await?;
    state.embeddings.invalidate();
    state.embeddings.set_paused(false);
    state.embeddings.wake.notify_waiters();
    log::info!("rebuilding semantic vector index for {model_id} (prune_other={prune})");
    let overview = load_overview(state.inner()).await?;
    let _ = app.emit("semantic:overview-updated", &overview);
    Ok(overview)
}

/// Re-run local auto-tagging over recent articles with optional clearing of
/// previous automatic tags (`source = 'auto'`). Manual tags (`source = 'manual'`)
/// are strictly preserved.
///
/// When the active preset is `quality` and the Stage-2 zero-shot reranker is
/// enabled and downloaded, the reranker session is lazily loaded for this batch
/// and deterministically unloaded immediately when the batch finishes.
#[tauri::command]
pub async fn semantic_retag_articles(
    state: State<'_, AppState>,
    clear_old_auto_tags: bool,
    limit: Option<usize>,
) -> AppResult<AutoTagBackfillReport> {
    let batch_limit = limit.unwrap_or(DEFAULT_BACKFILL_LIMIT).clamp(1, 1000);
    let (settings, emb_settings, existing_tags, aliases_map, articles) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let settings = AutoTagSettings::from_conn(conn);
            let emb_settings = EmbeddingSettings::from_conn(conn);
            let tags = db::list_tags(conn)?;
            let aliases = auto_tagger::load_tag_aliases(conn);
            let articles = db::list_articles_for_retag(conn, batch_limit)?;
            Ok((settings, emb_settings, tags, aliases, articles))
        })
        .await?;

    if articles.is_empty() || settings.mode == AutoTagMode::Off {
        return Ok(AutoTagBackfillReport::default());
    }

    let model_id = emb_settings.model_id();
    let (article_vectors, prototypes) = if settings.uses_embeddings() {
        let ids: Vec<i64> = articles.iter().map(|a| a.id).collect();
        let mid = model_id.clone();
        let loaded = state
            .db
            .read(move |conn| db::load_embeddings_for_articles(conn, &mid, &ids))
            .await
            .unwrap_or_default();
        let vec_map: HashMap<i64, Vec<f32>> = loaded.into_iter().collect();
        let protos = if !vec_map.is_empty() {
            auto_tagger::build_tag_prototypes(
                &state.embeddings,
                &emb_settings,
                &existing_tags,
                &aliases_map,
                settings.source_scope,
            )
            .await
        } else {
            Vec::new()
        };
        (vec_map, protos)
    } else {
        (HashMap::new(), Vec::new())
    };

    // Clear old automatic tags (if requested) in a short write transaction
    // BEFORE running CPU/ONNX scoring, then reload articles so surviving manual
    // tags remain excluded.
    let (cleared_auto_links, refreshed_articles) = if clear_old_auto_tags {
        let ids: Vec<i64> = articles.iter().map(|a| a.id).collect();
        state
            .db
            .write(move |conn| -> AppResult<_> {
                let cleared = db::clear_auto_article_tags(conn, Some(&ids))?;
                let refreshed = db::list_articles_for_auto_tag_by_ids(conn, &ids)?;
                Ok((cleared, refreshed))
            })
            .await?
    } else {
        (0, articles)
    };

    // Lazy-load Stage-2 reranker ONLY for this batch in Quality mode inside
    // `spawn_blocking` (never blocking async executors or SQLite write locks),
    // and auto-unload via RAII guard drop immediately after scoring completes.
    let use_reranker = emb_settings.stage2_reranker_active()
        && state.embeddings.reranker().is_ready_on_disk()
        && !prototypes.is_empty();
    let embeddings_mgr = state.embeddings.clone();

    let computed = tokio::task::spawn_blocking(move || {
        let reranker_guard = if use_reranker {
            match embeddings_mgr.reranker().acquire_batch_session() {
                Ok(guard) => Some(guard),
                Err(e) => {
                    log::warn!("stage-2 reranker lazy load failed; falling back to base L2: {e}");
                    None
                }
            }
        } else {
            None
        };
        let batch = auto_tagger::compute_calibrated_auto_tags(
            &refreshed_articles,
            &existing_tags,
            &aliases_map,
            &settings,
            &article_vectors,
            &prototypes,
            &model_id,
            false,
            reranker_guard.as_ref(),
        );
        // Explicitly drop the RAII guard to release Stage-2 reranker RAM immediately.
        drop(reranker_guard);
        batch
    })
    .await
    .map_err(|e| AppError::other(format!("semantic retag worker failed: {e}")))?;

    let report = state
        .db
        .write(move |conn| {
            auto_tagger::apply_computed_auto_tags(conn, computed, cleared_auto_links)
        })
        .await?;

    Ok(report)
}
