//! Tauri commands for local Vault Wiki compilation, `.drafts/` interruption
//! recovery, merge preview, directory picking, and atomic approval writes.

use crate::commands::{resolve_for_ui, UsageStamp};
use crate::error::{AppError, AppResult};
use crate::models::AiTaskKind;
use crate::state::AppState;
use papr_core::ai;
use papr_core::wiki_compile::{
    self, WikiDraftBatch, WikiDraftPage, WikiExistingPage, WikiMergePreview, WikiSourceHighlight,
    WikiWriteResult,
};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

/// Open a native OS directory picker so the user can choose (or temporarily
/// override) the target local Vault directory.
#[tauri::command]
pub async fn wiki_pick_vault_folder(app: AppHandle) -> AppResult<Option<String>> {
    let picked = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| AppError::other(format!("选择目录失败：{e}")))?;
    let Some(path) = picked else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::other(format!("无效的目录路径：{e}")))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

/// Scan `<vault>/wiki/**/*.md` for existing pages to support merge detection
/// and domain suggestions.
#[tauri::command]
pub async fn wiki_scan_vault(vault_path: String) -> AppResult<Vec<WikiExistingPage>> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::scan_vault_pages(&root)
    })
    .await
    .map_err(|e| AppError::other(format!("扫描 Vault 失败：{e}")))?
}

/// Load all persisted unapproved draft batches from `<vault>/.drafts/*.json`.
#[tauri::command]
pub async fn wiki_list_drafts(vault_path: String) -> AppResult<Vec<WikiDraftBatch>> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::list_draft_batches(&root)
    })
    .await
    .map_err(|e| AppError::other(format!("加载草稿列表失败：{e}")))?
}

/// Save (or update) a draft batch to `<vault>/.drafts/<batch_id>.json` for
/// interruption recovery.
#[tauri::command]
pub async fn wiki_save_draft(
    vault_path: String,
    batch: WikiDraftBatch,
) -> AppResult<WikiDraftBatch> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::save_draft_batch(&root, &batch)?;
        Ok(batch)
    })
    .await
    .map_err(|e| AppError::other(format!("保存草稿失败：{e}")))?
}

/// Delete a persisted draft batch from `<vault>/.drafts/<batch_id>.json`.
#[tauri::command]
pub async fn wiki_delete_draft(vault_path: String, batch_id: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::delete_draft_batch(&root, &batch_id)
    })
    .await
    .map_err(|e| AppError::other(format!("删除草稿失败：{e}")))?
}

/// Compile selected highlights & notes into structured Wiki drafts, run the
/// programmatic verbatim citation verification guard, detect existing merge
/// candidates, and persist to `<vault>/.drafts/`.
#[tauri::command]
pub async fn wiki_compile_highlights(
    app: AppHandle,
    state: State<'_, AppState>,
    vault_path: String,
    highlights: Vec<WikiSourceHighlight>,
    bypass_budget_once: Option<bool>,
) -> AppResult<WikiDraftBatch> {
    if highlights.is_empty() {
        return Err(AppError::other("请至少选择一条高亮后再编译到 Wiki"));
    }
    let root = tokio::task::spawn_blocking(move || wiki_compile::resolve_vault_root(&vault_path))
        .await
        .map_err(|e| AppError::other(format!("解析 Vault 目录失败：{e}")))??;
    let app_db = app.clone();
    let bypass = bypass_budget_once.unwrap_or(false);
    let resolved = state
        .db
        .read(move |conn| resolve_for_ui(&app_db, conn, AiTaskKind::CompileNote, bypass))
        .await?;

    let stamp = UsageStamp::new(&resolved);
    let http = state.http();

    match wiki_compile::compile_highlights_to_drafts(&http, &resolved.cfg, &root, &highlights, None)
        .await
    {
        Ok((batch, usage)) => {
            stamp.record_pool(&state.db, usage, "ok").await;
            Ok(batch)
        }
        Err(e) => {
            stamp
                .record_pool(&state.db, ai::TokenUsage::default(), "error")
                .await;
            Err(e)
        }
    }
}

/// Preview the rendered Markdown and overwrite/merge diff summary for a draft.
#[tauri::command]
pub async fn wiki_preview_merge(
    vault_path: String,
    draft: WikiDraftPage,
) -> AppResult<WikiMergePreview> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::preview_draft_merge(&root, &draft)
    })
    .await
    .map_err(|e| AppError::other(format!("生成合并预览失败：{e}")))?
}

/// Approve and atomically write all kept drafts in `batch` into the Vault,
/// creating pre-overwrite backups in `.drafts/.backups/` and updating
/// `index.md` and `meta/sources.json`.
#[tauri::command]
pub async fn wiki_approve_batch(
    vault_path: String,
    batch: WikiDraftBatch,
) -> AppResult<WikiWriteResult> {
    tokio::task::spawn_blocking(move || {
        let root = wiki_compile::resolve_vault_root(&vault_path)?;
        wiki_compile::approve_and_write_batch(&root, &batch)
    })
    .await
    .map_err(|e| AppError::other(format!("审批写入 Vault 失败：{e}")))?
}
