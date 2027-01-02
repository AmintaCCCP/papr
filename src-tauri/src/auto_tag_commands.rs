//! Tauri IPC commands and background orchestration for low-cost article
//! auto-tagging and controlled canonical tag management (`papr_core::auto_tagger`).

use crate::db;
use crate::embeddings::EmbeddingSettings;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use papr_core::auto_tagger::{
    self, AutoTagArticleResult, AutoTagBackfillReport, AutoTagMode, AutoTagSettings,
    AutoTagSourceScope, ManagedTagItem, MergeTagsResult, TagConflict, TagDuplicateCluster,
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

/// Snapshot returned by [`list_managed_tags`] combining all user tags, their
/// synonym aliases, and any detected synonym/semantic duplicate clusters.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedTagsSnapshot {
    pub tags: Vec<ManagedTagItem>,
    pub duplicate_clusters: Vec<TagDuplicateCluster>,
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
    let (article, existing_tags, aliases_map, saved_settings, emb_settings) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let article = db::load_auto_tag_article_input(conn, article_id)?
                .ok_or_else(|| AppError::code("articleNotFound"))?;
            let tags = db::list_tags(conn)?;
            let aliases = auto_tagger::load_tag_aliases(conn);
            let settings = AutoTagSettings::from_conn(conn);
            let emb = EmbeddingSettings::from_conn(conn);
            Ok((article, tags, aliases, settings, emb))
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
                &aliases_map,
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
        &aliases_map,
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

/// Clear previously attached automatic tags (or all existing tags on the target
/// batch when `clear_legacy_tags = Some(true)`) and immediately re-run
/// auto-tagging over the most recent articles so users can test calibrated
/// settings without losing manual tags.
#[tauri::command]
pub async fn retag_existing_articles(
    state: State<'_, AppState>,
    limit: Option<usize>,
    clear_legacy_tags: Option<bool>,
) -> AppResult<AutoTagBackfillReport> {
    let batch_limit = limit.unwrap_or(500).clamp(1, 2000);
    let clear_all = clear_legacy_tags.unwrap_or(false);

    let (settings, emb_settings, existing_tags, aliases_map, article_ids) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let settings = AutoTagSettings::from_conn(conn);
            let emb_settings = EmbeddingSettings::from_conn(conn);
            if settings.mode == AutoTagMode::Off {
                return Ok((
                    settings,
                    emb_settings,
                    Vec::new(),
                    Default::default(),
                    Vec::new(),
                ));
            }
            let tags = db::list_tags(conn)?;
            let aliases = auto_tagger::load_tag_aliases(conn);
            let ids = db::list_recent_article_ids_for_auto_tag(conn, batch_limit)?;
            Ok((settings, emb_settings, tags, aliases, ids))
        })
        .await?;

    if article_ids.is_empty() || settings.mode == AutoTagMode::Off {
        return Ok(AutoTagBackfillReport::default());
    }

    let (article_vectors, prototypes) = if settings.uses_embeddings() {
        let ids_for_load = article_ids.clone();
        let model_id = emb_settings.model_id();
        let loaded = state
            .db
            .read(move |conn| db::load_embeddings_for_articles(conn, &model_id, &ids_for_load))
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

    state
        .db
        .write(move |conn| {
            auto_tagger::retag_articles_on_inputs(
                conn,
                &article_ids,
                &settings,
                &article_vectors,
                &prototypes,
                clear_all,
            )
        })
        .await
}

/// List all canonical user tags with their synonym aliases and detected
/// synonym/semantic duplicate clusters.
#[tauri::command]
pub async fn list_managed_tags(state: State<'_, AppState>) -> AppResult<ManagedTagsSnapshot> {
    let (managed_tags, raw_tags, aliases_map, emb_settings) = state
        .db
        .read(|conn| -> AppResult<_> {
            let managed = auto_tagger::list_managed_tags(conn)?;
            let raw = db::list_tags(conn)?;
            let aliases = auto_tagger::load_tag_aliases(conn);
            let emb = EmbeddingSettings::from_conn(conn);
            Ok((managed, raw, aliases, emb))
        })
        .await?;

    // If local embeddings are ready, also include tag prototype vectors so
    // semantic near-duplicates are surfaced alongside alias/lexicon clusters.
    let tag_vectors: Option<HashMap<i64, Vec<f32>>> = if raw_tags.len() >= 2 {
        let protos = auto_tagger::build_tag_prototypes(
            &state.embeddings,
            &emb_settings,
            &raw_tags,
            &aliases_map,
            AutoTagSourceScope::ExistingOnly,
        )
        .await;
        if protos.is_empty() {
            None
        } else {
            Some(
                protos
                    .into_iter()
                    .filter_map(|p| p.existing_tag_id.map(|id| (id, p.vector)))
                    .collect(),
            )
        }
    } else {
        None
    };

    let duplicate_clusters =
        auto_tagger::find_duplicate_tag_clusters(&raw_tags, &aliases_map, tag_vectors.as_ref());

    Ok(ManagedTagsSnapshot {
        tags: managed_tags,
        duplicate_clusters,
    })
}

/// Check whether a proposed tag name or alias list collides with or is
/// synonymous with any existing canonical tag.
#[tauri::command]
pub async fn check_tag_conflicts(
    state: State<'_, AppState>,
    name: String,
    aliases: Vec<String>,
    exclude_tag_id: Option<i64>,
) -> AppResult<Vec<TagConflict>> {
    state
        .db
        .read(move |conn| -> AppResult<_> {
            let tags = db::list_tags(conn)?;
            let aliases_map = auto_tagger::load_tag_aliases(conn);
            Ok(auto_tagger::detect_tag_conflicts(
                &tags,
                &aliases_map,
                &name,
                &aliases,
                exclude_tag_id,
            ))
        })
        .await
}

/// Create a new canonical tag with color and synonym aliases.
#[tauri::command]
pub async fn create_managed_tag(
    state: State<'_, AppState>,
    name: String,
    color: Option<String>,
    aliases: Vec<String>,
) -> AppResult<ManagedTagItem> {
    state
        .db
        .write(move |conn| auto_tagger::create_managed_tag(conn, &name, color.as_deref(), &aliases))
        .await
}

/// Update an existing canonical tag's name, color, and synonym aliases.
#[tauri::command]
pub async fn update_managed_tag(
    state: State<'_, AppState>,
    id: i64,
    name: String,
    color: Option<String>,
    aliases: Vec<String>,
) -> AppResult<ManagedTagItem> {
    state
        .db
        .write(move |conn| {
            auto_tagger::update_managed_tag(conn, id, &name, color.as_deref(), &aliases)
        })
        .await
}

/// Delete a canonical tag and clean up its article associations & aliases.
#[tauri::command]
pub async fn delete_managed_tag(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    state
        .db
        .write(move |conn| auto_tagger::delete_managed_tag(conn, id))
        .await
}

/// Merge one or more duplicate/synonym source tags into a target canonical tag,
/// migrating article associations and preserving merged names as aliases.
#[tauri::command]
pub async fn merge_managed_tags(
    state: State<'_, AppState>,
    target_id: i64,
    source_ids: Vec<i64>,
) -> AppResult<MergeTagsResult> {
    state
        .db
        .write(move |conn| auto_tagger::merge_managed_tags(conn, target_id, &source_ids))
        .await
}

/// Shared batch runner used by both manual backfill and detached background
/// post-refresh / post-embedding hooks.
pub(crate) async fn run_auto_tag_batch_inner(
    state: &AppState,
    article_ids: Option<Vec<i64>>,
    limit: usize,
    force_when_disabled: bool,
) -> AppResult<AutoTagBackfillReport> {
    let (settings, emb_settings, existing_tags, aliases_map, articles) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let settings = AutoTagSettings::from_conn(conn);
            let emb_settings = EmbeddingSettings::from_conn(conn);
            if !force_when_disabled
                && (!settings.enabled
                    || !settings.auto_on_ingest
                    || settings.mode == AutoTagMode::Off)
            {
                return Ok((
                    settings,
                    emb_settings,
                    Vec::new(),
                    Default::default(),
                    Vec::new(),
                ));
            }
            if settings.mode == AutoTagMode::Off {
                return Ok((
                    settings,
                    emb_settings,
                    Vec::new(),
                    Default::default(),
                    Vec::new(),
                ));
            }
            let tags = db::list_tags(conn)?;
            let aliases = auto_tagger::load_tag_aliases(conn);
            let articles = match article_ids {
                Some(ids) => db::list_articles_for_auto_tag_by_ids(conn, &ids)?,
                None => db::list_untagged_articles_for_auto_tag(conn, limit)?,
            };
            Ok((settings, emb_settings, tags, aliases, articles))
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
