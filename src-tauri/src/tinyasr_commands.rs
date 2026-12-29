//! Tauri commands for managing built-in TinyASR per-language model packs.

use crate::state::AppState;
use papr_core::error::{AppError, AppResult};
use papr_core::podcast_asr::{tinyasr, PodcastAsrProgressEvent};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};

/// Inspect installed status of built-in TinyASR support files and language packs.
#[tauri::command]
pub async fn get_tinyasr_status(state: State<'_, AppState>) -> AppResult<tinyasr::TinyAsrStatus> {
    let models_dir = state.models_dir.clone();
    tokio::task::spawn_blocking(move || tinyasr::inspect_tinyasr_status(&models_dir))
        .await
        .map_err(|e| AppError::other(format!("tinyasr status task: {e}")))
}

/// Download a TinyASR language or support pack (`.gz` -> `.tzf`/`.onnx`/`.bin`)
/// with live progress updates via `on_event` and cancellation via `cancel_podcast_asr(run_id)`.
#[tauri::command]
pub async fn download_tinyasr_pack(
    app: AppHandle,
    state: State<'_, AppState>,
    pack_id: String,
    run_id: String,
    mirror_base_url: Option<String>,
    on_event: Channel<PodcastAsrProgressEvent>,
) -> AppResult<tinyasr::TinyAsrStatus> {
    let cancel = state.register_asr_run(&run_id);
    let proxy = state
        .db
        .read(|conn| {
            papr_core::db::get_setting(conn, "net_proxy")
                .ok()
                .flatten()
                .unwrap_or_else(|| "system".to_string())
        })
        .await;
    let http = tinyasr::build_tinyasr_download_client(&proxy);
    let models_dir = state.models_dir.clone();
    let started = std::time::Instant::now();

    let emit =
        |stage: &str, progress: f64, done: Option<u64>, total: Option<u64>, msg: Option<String>| {
            let ev = PodcastAsrProgressEvent {
                run_id: run_id.clone(),
                stage: stage.to_string(),
                progress: progress.clamp(0.0, 1.0),
                downloaded_bytes: done,
                total_bytes: total,
                elapsed_secs: started.elapsed().as_secs_f64(),
                message: msg,
            };
            let _ = on_event.send(ev.clone());
            let _ = app.emit("podcast-asr-progress", ev);
        };

    let estimated_total = tinyasr::find_pack(&pack_id).map(|p| p.estimated_bytes);
    let res = tinyasr::download_tinyasr_pack(
        &http,
        &models_dir,
        &pack_id,
        mirror_base_url.as_deref(),
        &cancel,
        |done, total| {
            let denom = total.or(estimated_total).filter(|&t| t > 0);
            let ratio = denom
                .map(|t| (done as f64 / t as f64).clamp(0.0, 1.0))
                .unwrap_or(0.0);
            emit("downloading_model", ratio, Some(done), denom, None);
        },
    )
    .await;

    state.finish_asr_run(&run_id, &cancel);

    match res {
        Ok(_) => {
            emit("completed", 1.0, None, None, None);
            let dir = state.models_dir.clone();
            tokio::task::spawn_blocking(move || tinyasr::inspect_tinyasr_status(&dir))
                .await
                .map_err(|e| AppError::other(format!("tinyasr status task: {e}")))
        }
        Err(AppError::Coded("asrCancelled")) => {
            emit("cancelled", 0.0, None, None, None);
            Err(AppError::code("asrCancelled"))
        }
        Err(err) => {
            emit("error", 0.0, None, None, Some(err.to_string()));
            Err(err)
        }
    }
}

/// Delete a single TinyASR pack (`pack_id`) or `"all"` cached packs.
#[tauri::command]
pub async fn delete_tinyasr_pack(
    state: State<'_, AppState>,
    pack_id: String,
) -> AppResult<tinyasr::TinyAsrStatus> {
    let models_dir = state.models_dir.clone();
    tokio::task::spawn_blocking(move || tinyasr::delete_tinyasr_pack(&models_dir, &pack_id))
        .await
        .map_err(|e| AppError::other(format!("delete tinyasr pack task: {e}")))?
}
