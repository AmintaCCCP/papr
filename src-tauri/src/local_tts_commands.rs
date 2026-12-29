//! Tauri commands for managing the local NeuTTS Mini 1 neural TTS engine.

use crate::commands::SynthesizedTtsAudio;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use base64::Engine as _;
use papr_core::ai::CancelSignal;
use papr_core::briefing_audio::local_tts::{
    self, LocalTtsConfig, LocalTtsConfigInput, LocalTtsDeleteScope, LocalTtsProgressEvent,
    LocalTtsStatus,
};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

/// Module-local registry of in-flight local TTS download cancellation signals.
static LOCAL_TTS_CANCELS: LazyLock<Mutex<HashMap<String, Arc<CancelSignal>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn register_download_run(run_id: &str) -> Arc<CancelSignal> {
    let sig = Arc::new(CancelSignal::new());
    let mut map = LOCAL_TTS_CANCELS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(prev) = map.insert(run_id.to_string(), Arc::clone(&sig)) {
        prev.cancel();
    }
    sig
}

fn finish_download_run(run_id: &str, sig: &Arc<CancelSignal>) {
    let mut map = LOCAL_TTS_CANCELS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cur) = map.get(run_id) {
        if Arc::ptr_eq(cur, sig) {
            map.remove(run_id);
        }
    }
}

/// Inspect the installation status and disk usage of local NeuTTS assets.
#[tauri::command]
pub async fn get_local_tts_status(state: State<'_, AppState>) -> AppResult<LocalTtsStatus> {
    let cfg = state.db.read(local_tts::load_local_tts_config).await;
    let models_dir = state.models_dir.clone();
    tokio::task::spawn_blocking(move || local_tts::inspect_local_tts_status(&models_dir, &cfg))
        .await
        .map_err(|e| AppError::other(format!("local tts status task: {e}")))
}

/// Read persisted local NeuTTS settings (HF token is redacted; only `hasHfToken` is exposed).
#[tauri::command]
pub async fn get_local_tts_config(state: State<'_, AppState>) -> AppResult<LocalTtsConfig> {
    Ok(state.db.read(local_tts::load_local_tts_config).await)
}

/// Persist updated local NeuTTS settings (voice, write-only HF token, custom mirror, custom model dir).
#[tauri::command]
pub async fn save_local_tts_config(
    state: State<'_, AppState>,
    input: LocalTtsConfigInput,
) -> AppResult<LocalTtsConfig> {
    state
        .db
        .write(move |conn| local_tts::save_local_tts_config(conn, &input))
        .await
}

/// Open a native folder picker for importing a local directory containing pre-downloaded GGUF weights.
#[tauri::command]
pub async fn pick_local_tts_model_dir(app: AppHandle) -> AppResult<Option<String>> {
    let picked = app.dialog().file().blocking_pick_folder();
    let Some(folder) = picked else {
        return Ok(None);
    };
    let path = folder
        .into_path()
        .map_err(|_| AppError::other("folder dialog returned a non-path value"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Download and install the zero-telemetry NeuTTS sidecar runtime (`neutts` CLI + `libneutts` + voices).
#[tauri::command]
pub async fn download_local_tts_runtime(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    on_event: Channel<LocalTtsProgressEvent>,
) -> AppResult<LocalTtsStatus> {
    let cancel = register_download_run(&run_id);
    let http = state
        .db
        .read(local_tts::build_local_tts_download_client_from_settings)
        .await;
    let models_dir = state.models_dir.clone();
    let started = std::time::Instant::now();

    let emit =
        |stage: &str, progress: f64, done: Option<u64>, total: Option<u64>, msg: Option<String>| {
            let ev = LocalTtsProgressEvent {
                run_id: run_id.clone(),
                stage: stage.to_string(),
                progress: progress.clamp(0.0, 1.0),
                downloaded_bytes: done,
                total_bytes: total,
                elapsed_secs: started.elapsed().as_secs_f64(),
                message: msg,
            };
            let _ = on_event.send(ev.clone());
            let _ = app.emit("local-tts-progress", ev);
        };

    let res = local_tts::download_local_tts_runtime(
        &http,
        &models_dir,
        &cancel,
        |stage, ratio, done, total| {
            emit(stage, ratio, Some(done), Some(total), None);
        },
    )
    .await;

    finish_download_run(&run_id, &cancel);

    match res {
        Ok(()) => {
            emit("completed", 1.0, None, None, None);
            get_local_tts_status(state).await
        }
        Err(err) if local_tts::is_cancelled_error(&err) => {
            emit("cancelled", 0.0, None, None, None);
            Err(err)
        }
        Err(err) => {
            emit("error", 0.0, None, None, Some(err.to_string()));
            Err(err)
        }
    }
}

/// Download NeuTTS Mini 1 CPU GGUF weights (backbone + decoder) with optional HF token and SHA256 verification.
#[tauri::command]
pub async fn download_local_tts_models(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    on_event: Channel<LocalTtsProgressEvent>,
) -> AppResult<LocalTtsStatus> {
    let cancel = register_download_run(&run_id);
    let cfg = state.db.read(local_tts::load_local_tts_config).await;
    let http = state
        .db
        .read(local_tts::build_local_tts_download_client_from_settings)
        .await;
    let models_dir = state.models_dir.clone();
    let started = std::time::Instant::now();

    let emit =
        |stage: &str, progress: f64, done: Option<u64>, total: Option<u64>, msg: Option<String>| {
            let ev = LocalTtsProgressEvent {
                run_id: run_id.clone(),
                stage: stage.to_string(),
                progress: progress.clamp(0.0, 1.0),
                downloaded_bytes: done,
                total_bytes: total,
                elapsed_secs: started.elapsed().as_secs_f64(),
                message: msg,
            };
            let _ = on_event.send(ev.clone());
            let _ = app.emit("local-tts-progress", ev);
        };

    let res = local_tts::download_local_tts_models(
        &http,
        &models_dir,
        &cfg,
        &cancel,
        |stage, ratio, done, total| {
            emit(stage, ratio, Some(done), Some(total), None);
        },
    )
    .await;

    finish_download_run(&run_id, &cancel);

    match res {
        Ok(()) => {
            emit("completed", 1.0, None, None, None);
            get_local_tts_status(state).await
        }
        Err(err) if local_tts::is_cancelled_error(&err) => {
            emit("cancelled", 0.0, None, None, None);
            Err(err)
        }
        Err(err) => {
            emit("error", 0.0, None, None, Some(err.to_string()));
            Err(err)
        }
    }
}

/// Download the optional Japanese phonemizer dictionary (~107 MB) on demand.
#[tauri::command]
pub async fn download_local_tts_ja_dict(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    on_event: Channel<LocalTtsProgressEvent>,
) -> AppResult<LocalTtsStatus> {
    let cancel = register_download_run(&run_id);
    let cfg = state.db.read(local_tts::load_local_tts_config).await;
    let http = state
        .db
        .read(local_tts::build_local_tts_download_client_from_settings)
        .await;
    let models_dir = state.models_dir.clone();
    let started = std::time::Instant::now();

    let emit =
        |stage: &str, progress: f64, done: Option<u64>, total: Option<u64>, msg: Option<String>| {
            let ev = LocalTtsProgressEvent {
                run_id: run_id.clone(),
                stage: stage.to_string(),
                progress: progress.clamp(0.0, 1.0),
                downloaded_bytes: done,
                total_bytes: total,
                elapsed_secs: started.elapsed().as_secs_f64(),
                message: msg,
            };
            let _ = on_event.send(ev.clone());
            let _ = app.emit("local-tts-progress", ev);
        };

    let res = local_tts::download_local_tts_ja_dict(
        &http,
        &models_dir,
        &cfg,
        &cancel,
        |stage, ratio, done, total| {
            emit(stage, ratio, Some(done), Some(total), None);
        },
    )
    .await;

    finish_download_run(&run_id, &cancel);

    match res {
        Ok(()) => {
            emit("completed", 1.0, None, None, None);
            get_local_tts_status(state).await
        }
        Err(err) if local_tts::is_cancelled_error(&err) => {
            emit("cancelled", 0.0, None, None, None);
            Err(err)
        }
        Err(err) => {
            emit("error", 0.0, None, None, Some(err.to_string()));
            Err(err)
        }
    }
}

/// Cancel an in-flight local TTS asset download by `run_id`.
#[tauri::command]
pub async fn cancel_local_tts_download(run_id: String) -> AppResult<()> {
    let map = LOCAL_TTS_CANCELS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sig) = map.get(&run_id) {
        sig.cancel();
    }
    Ok(())
}

/// Delete downloaded local NeuTTS assets (`all`, `runtime`, `models`, or `ja_dict`).
#[tauri::command]
pub async fn delete_local_tts_assets(
    state: State<'_, AppState>,
    scope: Option<LocalTtsDeleteScope>,
) -> AppResult<LocalTtsStatus> {
    let cfg = state.db.read(local_tts::load_local_tts_config).await;
    let models_dir = state.models_dir.clone();
    let scope = scope.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        local_tts::delete_local_tts_assets(&models_dir, &cfg, scope)
    })
    .await
    .map_err(|e| AppError::other(format!("delete local tts assets task: {e}")))?
}

/// Synthesize a short voice preview sample using the local NeuTTS engine.
#[tauri::command]
pub async fn test_local_tts_voice(
    state: State<'_, AppState>,
    voice_id: Option<String>,
    text: Option<String>,
) -> AppResult<SynthesizedTtsAudio> {
    let models_dir = state.models_dir.clone();
    let runtime_cfg = state
        .db
        .read(move |conn| local_tts::load_local_tts_runtime_config(conn, &models_dir))
        .await;
    let effective_voice = voice_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&runtime_cfg.voice);
    let preset = local_tts::find_voice_preset(effective_voice);
    let sample = text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(preset.ref_text);

    let audio = local_tts::synthesize_local_tts_wav(&runtime_cfg, sample, Some(preset.id)).await?;
    let audio_base64 = base64::engine::general_purpose::STANDARD.encode(&audio.bytes);
    Ok(SynthesizedTtsAudio {
        audio_base64,
        mime_type: audio.mime_type,
    })
}
