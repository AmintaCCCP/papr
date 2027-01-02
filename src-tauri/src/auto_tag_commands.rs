//! Tauri IPC commands and background orchestration for low-cost article
//! auto-tagging (`papr_core::auto_tagger`).

use crate::db;
use crate::embeddings::EmbeddingSettings;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use papr_core::auto_tagger::{
    self, AutoTagArticleResult, AutoTagBackfillReport, AutoTagMode, AutoTagSettings,
    DEFAULT_BACKFILL_LIMIT,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::State;

/// Combined auto-tagging configuration and local embedding readiness snapshot
/// rendered by the Settings panel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTagSettingsSnapshot {
    pub settings: AutoTagSettings,
    pub untagged_count: i64,
    pub embedding_engine: String,
    pub embedding_ready: bool,
    pub embedding_indexed_count: i64,
    pub embedding_total_eligible: i64,
}

async fn load_snapshot(state: &AppState) -> AppResult<AutoTagSettingsSnapshot> {
    let (settings, untagged_count, emb_settings, indexed, total) = state
        .db
        .read(|conn| {
            let settings = AutoTagSettings::from_conn(conn);
            let untagged = db::count_untagged_articles(conn).unwrap_or(0);
            let emb_settings = EmbeddingSettings::from_conn(conn);
            let model_id = emb_settings.model_id();
            let (indexed, total) =
                db::embedding_counts(conn, &model_id, emb_settings.scope_days).unwrap_or((0, 0));
            (settings, untagged, emb_settings, indexed, total)
        })
        .await;

    let emb_status = state.embeddings.status(&emb_settings, indexed, total);
    let embedding_ready = emb_settings.engine != "disabled"
        && (emb_status.model_ready || emb_settings.engine == "ollama");

    Ok(AutoTagSettingsSnapshot {
        settings,
        untagged_count,
        embedding_engine: emb_status.engine,
        embedding_ready,
        embedding_indexed_count: emb_status.indexed_count,
        embedding_total_eligible: emb_status.total_eligible,
    })
}

/// Read current auto-tagging settings along with untagged article count and
/// local embedding engine readiness.
#[tauri::command]
pub async fn get_auto_tag_settings(
    state: State<'_, AppState>,
) -> AppResult<AutoTagSettingsSnapshot> {
    load_snapshot(state.inner()).await
}

/// Validate, sanitize, and persist auto-tagging settings.
#[tauri::command]
pub async fn save_auto_tag_settings(
    state: State<'_, AppState>,
    settings: AutoTagSettings,
) -> AppResult<AutoTagSettingsSnapshot> {
    state
        .db
        .write(move |conn| settings.save_to_conn(conn))
        .await?;
    load_snapshot(state.inner()).await
}

/// Dry-run preview of L1/L2 auto-tag candidates for a single article without
/// modifying `article_tags`.
#[tauri::command]
pub async fn preview_article_auto_tags(
    state: State<'_, AppState>,
    article_id: i64,
    settings_override: Option<AutoTagSettings>,
) -> AppResult<AutoTagArticleResult> {
    let (article, existing_tags, saved_settings, emb_settings) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let article = db::load_auto_tag_article_input(conn, article_id)?
                .ok_or_else(|| AppError::code("articleNotFound"))?;
            let tags = db::list_tags(conn)?;
            let settings = AutoTagSettings::from_conn(conn);
            let emb = EmbeddingSettings::from_conn(conn);
            Ok((article, tags, settings, emb))
        })
        .await?;

    let settings = settings_override.unwrap_or(saved_settings).sanitized();

    let (article_vec, prototypes) = if settings.uses_embeddings() {
        let model_id = emb_settings.model_id();
        let vec = state
            .db
            .read(move |conn| db::load_embeddings_for_articles(conn, &model_id, &[article_id]))
            .await
            .ok()
            .and_then(|mut rows| rows.pop().map(|(_, v)| v));
        let protos = if vec.is_some() {
            auto_tagger::build_tag_prototypes(
                &state.embeddings,
                &emb_settings,
                &existing_tags,
                settings.source_scope,
            )
            .await
        } else {
            Vec::new()
        };
        (vec, protos)
    } else {
        (None, Vec::new())
    };

    Ok(auto_tagger::evaluate_article_auto_tags(
        &article,
        &existing_tags,
        &settings,
        article_vec.as_deref(),
        &prototypes,
    ))
}

/// Execute batched auto-tagging over existing untagged articles (newest first)
/// and return aggregate hit statistics.
#[tauri::command]
pub async fn run_auto_tag_backfill(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> AppResult<AutoTagBackfillReport> {
    let batch_limit = limit.unwrap_or(DEFAULT_BACKFILL_LIMIT).clamp(1, 1000);
    run_auto_tag_batch_inner(state.inner(), None, batch_limit, true).await
}

/// Shared batch runner used by both manual backfill and detached background
/// post-refresh / post-embedding hooks.
pub(crate) async fn run_auto_tag_batch_inner(
    state: &AppState,
    article_ids: Option<Vec<i64>>,
    limit: usize,
    force_when_disabled: bool,
) -> AppResult<AutoTagBackfillReport> {
    let (settings, emb_settings, existing_tags, articles) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let settings = AutoTagSettings::from_conn(conn);
            let emb_settings = EmbeddingSettings::from_conn(conn);
            if !force_when_disabled
                && (!settings.enabled
                    || !settings.auto_on_ingest
                    || settings.mode == AutoTagMode::Off)
            {
                return Ok((settings, emb_settings, Vec::new(), Vec::new()));
            }
            if settings.mode == AutoTagMode::Off {
                return Ok((settings, emb_settings, Vec::new(), Vec::new()));
            }
            let tags = db::list_tags(conn)?;
            let articles = match article_ids {
                Some(ids) => db::list_articles_for_auto_tag_by_ids(conn, &ids)?,
                None => db::list_untagged_articles_for_auto_tag(conn, limit)?,
            };
            Ok((settings, emb_settings, tags, articles))
        })
        .await?;

    if articles.is_empty() || settings.mode == AutoTagMode::Off {
        return Ok(AutoTagBackfillReport::default());
    }

    let (article_vectors, prototypes) = if settings.uses_embeddings() {
        let ids: Vec<i64> = articles.iter().map(|a| a.id).collect();
        let model_id = emb_settings.model_id();
        let loaded = state
            .db
            .read(move |conn| db::load_embeddings_for_articles(conn, &model_id, &ids))
            .await
            .unwrap_or_default();
        let vec_map: HashMap<i64, Vec<f32>> = loaded.into_iter().collect();
        let protos = if !vec_map.is_empty() {
            auto_tagger::build_tag_prototypes(
                &state.embeddings,
                &emb_settings,
                &existing_tags,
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

    state
        .db
        .write(move |conn| {
            auto_tagger::run_backfill_on_inputs(
                conn,
                &articles,
                &settings,
                &article_vectors,
                &prototypes,
                true,
            )
        })
        .await
}
