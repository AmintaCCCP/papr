//! Local neural TTS engine powered by `neuphonic/neutts` (NeuTTS Mini 1).
//!
//! Design & safety invariants:
//! - **Zero telemetry**: every `neutts` CLI subprocess sets
//!   `NEUTTS_TELEMETRY=0` and `DO_NOT_TRACK=1` and never passes
//!   `--show-telemetry`.
//! - **Write-only Gated HF Token**: `neuphonic/neutts-mini-1` (pinned at
//!   commit `0d00c58515ae2063ef41a9781a64005a0bab6ed0`) is a gated Hugging Face
//!   repository. The user's HF token is never serialized back to the frontend,
//!   never hardcoded, and redacted in `Debug` and error messages.
//! - **No SSRF restrictions**: custom `HF_ENDPOINT` mirrors (including LAN or
//!   loopback mirrors) are allowed verbatim.
//! - **On-demand assets**: sidecar runtime, CPU GGUF weights, and optional
//!   Japanese dictionary (~107 MB) are downloaded on demand into
//!   `<models_dir>/tts/neutts/` (or loaded offline from a user-selected custom
//!   model directory without requiring an HF token).

use crate::ai::CancelSignal;
use crate::briefing_audio::{
    decode_audio_to_mono_pcm, encode_wav_with_metadata, SynthesizedAudio, EXPORT_SAMPLE_RATE,
};
use crate::db;
use crate::error::{AppError, AppResult};
use flate2::read::GzDecoder;
use reqwest::Client;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tar::Archive;
use tokio::io::AsyncWriteExt;

/// Hugging Face repository for NeuTTS Mini 1 CPU GGUF weights (gated).
pub const NEUTTS_HF_REPO: &str = "neuphonic/neutts-mini-1";
/// Pinned commit SHA for `neuphonic/neutts-mini-1` to ensure reproducible downloads.
pub const NEUTTS_HF_COMMIT: &str = "0d00c58515ae2063ef41a9781a64005a0bab6ed0";
/// Default Hugging Face Hub endpoint (overridable via `local_tts_hf_endpoint`).
pub const NEUTTS_DEFAULT_HF_ENDPOINT: &str = "https://huggingface.co";
/// GitHub repository hosting prebuilt zero-telemetry NeuTTS sidecar archives.
pub const NEUTTS_SIDECAR_REPO: &str = "AmintaCCCP/papr";
/// Release tag for prebuilt zero-telemetry NeuTTS sidecar archives.
pub const NEUTTS_SIDECAR_TAG: &str = "neutts-v1";
/// Native output sample rate of NeuTTS Mini 1 (24 kHz mono PCM WAV).
pub const NEUTTS_SAMPLE_RATE: u32 = 24_000;
/// Maximum weighted character budget per `neutts` CLI call to stay safely under
/// NeuTTS's 30-second single-pass synthesis ceiling (CJK chars weight 2, Latin 1).
pub const NEUTTS_MAX_WEIGHTED_CHARS: usize = 220;

/// Expected CPU GGUF filenames inside `neuphonic/neutts-mini-1`.
pub const NEUTTS_BACKBONE_FILE: &str = "neutts-backbone-q8_0.gguf";
pub const NEUTTS_DECODER_FILE: &str = "neutts-decoder-q8_0.gguf";
pub const NEUTTS_SHA256SUMS_FILE: &str = "SHA256SUMS";

// SQLite settings keys.
pub const SETTING_LOCAL_TTS_VOICE: &str = "local_tts_voice";
pub const SETTING_LOCAL_TTS_HF_TOKEN: &str = "local_tts_hf_token";
pub const SETTING_LOCAL_TTS_HF_ENDPOINT: &str = "local_tts_hf_endpoint";
pub const SETTING_LOCAL_TTS_CUSTOM_MODEL_DIR: &str = "local_tts_custom_model_dir";

const PROGRESS_THROTTLE_INTERVAL: Duration = Duration::from_millis(120);
const PROGRESS_THROTTLE_BYTES: u64 = 128 * 1024;
const CHUNK_PAUSE_MS: u32 = 120;

/// Serializes sidecar/model downloads and deletions so concurrent operations cannot race.
static LOCAL_TTS_ASSET_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Metadata for one of the 22 built-in NeuTTS preset voices.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsVoicePreset {
    pub id: &'static str,
    pub name: &'static str,
    pub lang: &'static str,
    pub ref_text: &'static str,
    pub requires_ja_dict: bool,
}

/// All 22 built-in NeuTTS Mini 1 preset voices grouped across 9 languages.
/// Each `ref_text` matches the exact official spoken transcript from
/// `neuphonic/neutts` (`voices/voices.json`) for the corresponding `.mtv` file.
pub const LOCAL_TTS_VOICES: &[LocalTtsVoicePreset] = &[
    // Chinese (zh) — 3 voices
    LocalTtsVoicePreset {
        id: "wei",
        name: "Wei",
        lang: "zh",
        ref_text: "原子如此微小,以至于这句话末尾的句号处可以",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "mei",
        name: "Mei",
        lang: "zh",
        ref_text: "薄墙不可能长时间抵抗得住一次坚决的",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "hao",
        name: "Hao",
        lang: "zh",
        ref_text: "土耳其三面环海：西面是爱琴海，北面是黑海",
        requires_ja_dict: false,
    },
    // English (en) — 2 voices
    LocalTtsVoicePreset {
        id: "amelia",
        name: "Amelia",
        lang: "en",
        ref_text: "It is part of the National Underground Railroad Network",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "oscar",
        name: "Oscar",
        lang: "en",
        ref_text: "Bitcoin mining can be done with graphics cards",
        requires_ja_dict: false,
    },
    // Japanese (ja) — 2 voices
    LocalTtsVoicePreset {
        id: "haruka",
        name: "Haruka",
        lang: "ja",
        ref_text: "この共鳴では、磁場と電波の作用で",
        requires_ja_dict: true,
    },
    LocalTtsVoicePreset {
        id: "kenji",
        name: "Kenji",
        lang: "ja",
        ref_text: "昆虫という呼称を正式な意味で使用しています。",
        requires_ja_dict: true,
    },
    // Korean (ko) — 2 voices
    LocalTtsVoicePreset {
        id: "minji",
        name: "Minji",
        lang: "ko",
        ref_text: "잠수함은 물밑에서 움직이도록 설계된 배이며,",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "junho",
        name: "Junho",
        lang: "ko",
        ref_text: "이십 세기의 연구에 따르면 숨겨지거나 나타나는 두 가지 유전적",
        requires_ja_dict: false,
    },
    // French (fr) — 3 voices
    LocalTtsVoicePreset {
        id: "camille",
        name: "Camille",
        lang: "fr",
        ref_text: "Il peut être tiré en fil fin, qui peut être tordu",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "chloe",
        name: "Chloe",
        lang: "fr",
        ref_text: "Il peut être tiré en fil fin, qui peut être tordu et tressé.",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "louis",
        name: "Louis",
        lang: "fr",
        ref_text: "très vivante des penchants spirituels de Muhammad.",
        requires_ja_dict: false,
    },
    // German (de) — 3 voices
    LocalTtsVoicePreset {
        id: "jonas",
        name: "Jonas",
        lang: "de",
        ref_text: "jeden, vom König bis zum einfachen Bürger.",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "lena",
        name: "Lena",
        lang: "de",
        ref_text: "Partikeln – Neutronen und Protonen.",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "felix",
        name: "Felix",
        lang: "de",
        ref_text: "Man darf gespannt sein, was aus der Tastatur werden wird, wenn etwas",
        requires_ja_dict: false,
    },
    // Spanish (es) — 3 voices
    LocalTtsVoicePreset {
        id: "lucia",
        name: "Lucia",
        lang: "es",
        ref_text: "en las aves que todavía las asemejan a los dinosaurios.",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "carmen",
        name: "Carmen",
        lang: "es",
        ref_text: "Un ejemplo es visitar, tomar fotografías",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "diego",
        name: "Diego",
        lang: "es",
        ref_text: "Sus adeptos se proponen adoptar ciertas formas de vida",
        requires_ja_dict: false,
    },
    // Italian (it) — 2 voices
    LocalTtsVoicePreset {
        id: "giulia",
        name: "Giulia",
        lang: "it",
        ref_text: "Il termine acaro è usato formalmente dagli entomologi",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "marco",
        name: "Marco",
        lang: "it",
        ref_text: "gli studenti possono accedere alle informazioni in qualsiasi momento.",
        requires_ja_dict: false,
    },
    // Portuguese (pt) — 2 voices
    LocalTtsVoicePreset {
        id: "rafael",
        name: "Rafael",
        lang: "pt",
        ref_text: "quilômetros de espessura no lado visível",
        requires_ja_dict: false,
    },
    LocalTtsVoicePreset {
        id: "beatriz",
        name: "Beatriz",
        lang: "pt",
        ref_text: "pode decidir que criar um bebê não é do interesse deles,",
        requires_ja_dict: false,
    },
];

/// Return the default built-in preset voice ID.
pub fn default_voice_id() -> &'static str {
    "wei"
}

/// Look up a preset voice by ID (case-insensitive), falling back to the default voice.
pub fn find_voice_preset(id: &str) -> &'static LocalTtsVoicePreset {
    let trimmed = id.trim();
    LOCAL_TTS_VOICES
        .iter()
        .find(|v| v.id.eq_ignore_ascii_case(trimmed))
        .unwrap_or(&LOCAL_TTS_VOICES[0])
}

/// Persisted local TTS configuration. `hf_token` is write-only: never serialized
/// to the frontend and always redacted in `Debug`.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsConfig {
    pub voice: String,
    /// Write-only Hugging Face token; never serialized back to the frontend.
    #[serde(skip_serializing, default)]
    pub hf_token: String,
    /// Safe boolean indicator showing whether a Hugging Face token is saved.
    pub has_hf_token: bool,
    /// Optional custom Hugging Face endpoint (e.g. mirror URL).
    pub hf_endpoint: String,
    /// Optional user-selected local directory containing pre-downloaded GGUF weights.
    pub custom_model_dir: String,
}

impl Default for LocalTtsConfig {
    fn default() -> Self {
        Self {
            voice: default_voice_id().to_string(),
            hf_token: String::new(),
            has_hf_token: false,
            hf_endpoint: String::new(),
            custom_model_dir: String::new(),
        }
    }
}

impl fmt::Debug for LocalTtsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalTtsConfig")
            .field("voice", &self.voice)
            .field(
                "hf_token",
                &if self.hf_token.is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .field("has_hf_token", &self.has_hf_token)
            .field("hf_endpoint", &self.hf_endpoint)
            .field("custom_model_dir", &self.custom_model_dir)
            .finish()
    }
}

/// Frontend payload for updating local TTS configuration.
#[derive(Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsConfigInput {
    pub voice: Option<String>,
    /// `None` keeps the existing token; `Some("")` clears it; `Some(tok)` saves a new token.
    pub hf_token: Option<String>,
    pub hf_endpoint: Option<String>,
    pub custom_model_dir: Option<String>,
}

impl fmt::Debug for LocalTtsConfigInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalTtsConfigInput")
            .field("voice", &self.voice)
            .field(
                "hf_token",
                &match self.hf_token.as_deref() {
                    None => "<unchanged>",
                    Some("") => "<clear>",
                    Some(_) => "<redacted>",
                },
            )
            .field("hf_endpoint", &self.hf_endpoint)
            .field("custom_model_dir", &self.custom_model_dir)
            .finish()
    }
}

/// Runtime-only local TTS parameters passed into `BriefingTtsConfig`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTtsRuntimeConfig {
    pub models_dir: PathBuf,
    pub voice: String,
    pub custom_model_dir: Option<PathBuf>,
}

/// Scope for deleting downloaded local TTS assets.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum LocalTtsDeleteScope {
    #[default]
    All,
    Runtime,
    Models,
    JaDict,
}

/// Current installation & readiness status of local NeuTTS assets.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsStatus {
    pub ready: bool,
    pub runtime_installed: bool,
    pub models_installed: bool,
    pub ja_dict_installed: bool,
    pub disk_usage_bytes: u64,
    pub runtime_dir: String,
    pub models_dir: String,
    pub using_custom_model_dir: bool,
    pub voice_count: usize,
    pub active_voice: String,
    pub active_voice_needs_ja_dict: bool,
    pub missing_items: Vec<String>,
    pub hf_repo: String,
    pub hf_commit: String,
}

/// Progress event streamed to the frontend during asset downloads.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsProgressEvent {
    pub run_id: String,
    pub stage: String,
    pub progress: f64,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub elapsed_secs: f64,
    pub message: Option<String>,
}

/// Load local TTS configuration from SQLite `settings`.
pub fn load_local_tts_config(conn: &Connection) -> LocalTtsConfig {
    let voice = db::get_setting(conn, SETTING_LOCAL_TTS_VOICE)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|s| find_voice_preset(&s).id.to_string())
        .unwrap_or_else(|| default_voice_id().to_string());
    let hf_token = db::get_setting(conn, SETTING_LOCAL_TTS_HF_TOKEN)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let has_hf_token = !hf_token.is_empty();
    let hf_endpoint = db::get_setting(conn, SETTING_LOCAL_TTS_HF_ENDPOINT)
        .ok()
        .flatten()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .unwrap_or_default();
    let custom_model_dir = db::get_setting(conn, SETTING_LOCAL_TTS_CUSTOM_MODEL_DIR)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    LocalTtsConfig {
        voice,
        hf_token,
        has_hf_token,
        hf_endpoint,
        custom_model_dir,
    }
}

/// Persist updated local TTS configuration into SQLite `settings`.
pub fn save_local_tts_config(
    conn: &Connection,
    input: &LocalTtsConfigInput,
) -> AppResult<LocalTtsConfig> {
    if let Some(voice) = input.voice.as_deref() {
        let preset = find_voice_preset(voice);
        db::set_setting(conn, SETTING_LOCAL_TTS_VOICE, preset.id)?;
    }
    if let Some(token) = input.hf_token.as_deref() {
        let trimmed = token.trim();
        db::set_setting(conn, SETTING_LOCAL_TTS_HF_TOKEN, trimmed)?;
    }
    if let Some(endpoint) = input.hf_endpoint.as_deref() {
        let trimmed = endpoint.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            let parsed = reqwest::Url::parse(trimmed)
                .map_err(|e| AppError::other(format!("invalid HF endpoint URL: {e}")))?;
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return Err(AppError::other(
                    "HF endpoint URL must use http:// or https://",
                ));
            }
        }
        db::set_setting(conn, SETTING_LOCAL_TTS_HF_ENDPOINT, trimmed)?;
    }
    if let Some(custom_dir) = input.custom_model_dir.as_deref() {
        db::set_setting(conn, SETTING_LOCAL_TTS_CUSTOM_MODEL_DIR, custom_dir.trim())?;
    }
    Ok(load_local_tts_config(conn))
}

/// Build [`LocalTtsRuntimeConfig`] from SQLite settings and the app's `models_dir`.
pub fn load_local_tts_runtime_config(
    conn: &Connection,
    models_dir: &Path,
) -> LocalTtsRuntimeConfig {
    let cfg = load_local_tts_config(conn);
    let custom_model_dir = (!cfg.custom_model_dir.trim().is_empty())
        .then(|| PathBuf::from(cfg.custom_model_dir.trim()));
    LocalTtsRuntimeConfig {
        models_dir: models_dir.to_path_buf(),
        voice: cfg.voice,
        custom_model_dir,
    }
}

// ─────────────────────────── Directory Layout ───────────────────────────

/// Root directory for NeuTTS managed assets: `<models_dir>/tts/neutts/`.
pub fn neutts_root_dir(models_dir: &Path) -> PathBuf {
    models_dir.join("tts").join("neutts")
}

pub fn neutts_runtime_dir(models_dir: &Path) -> PathBuf {
    neutts_root_dir(models_dir).join("runtime")
}

pub fn neutts_default_models_dir(models_dir: &Path) -> PathBuf {
    neutts_root_dir(models_dir).join("models")
}

pub fn neutts_data_dir(models_dir: &Path) -> PathBuf {
    neutts_runtime_dir(models_dir).join("neutts-data")
}

pub fn neutts_voices_dir(models_dir: &Path) -> PathBuf {
    neutts_runtime_dir(models_dir).join("voices")
}

pub fn neutts_ja_dict_dir(models_dir: &Path) -> PathBuf {
    neutts_data_dir(models_dir).join("japanese")
}

fn neutts_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "neutts.exe"
    } else {
        "neutts"
    }
}

/// Locate the installed `neutts` CLI binary under `<models_dir>/tts/neutts/runtime/`.
pub fn find_neutts_binary(models_dir: &Path) -> Option<PathBuf> {
    find_neutts_binary_in(models_dir, None)
}

/// Locate the `neutts` CLI binary across:
/// 1. Managed runtime directory (`<models_dir>/tts/neutts/runtime/{neutts,bin/neutts}`)
/// 2. Optional user-selected offline model directory (`<custom_dir>/{neutts,bin/neutts,runtime/neutts}`)
/// 3. System `PATH`
pub fn find_neutts_binary_in(
    models_dir: &Path,
    custom_model_dir: Option<&Path>,
) -> Option<PathBuf> {
    let bin_name = neutts_binary_name();
    let runtime_dir = neutts_runtime_dir(models_dir);
    for candidate in [
        runtime_dir.join(bin_name),
        runtime_dir.join("bin").join(bin_name),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    if let Some(custom) = custom_model_dir.filter(|p| !p.as_os_str().is_empty()) {
        for candidate in [
            custom.join(bin_name),
            custom.join("bin").join(bin_name),
            custom.join("runtime").join(bin_name),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

/// Resolve `(backbone_gguf, decoder_gguf)` from either a user-selected custom
/// directory or the default managed `<models_dir>/tts/neutts/models/` folder.
pub fn resolve_model_paths(
    models_dir: &Path,
    custom_model_dir: Option<&Path>,
) -> Option<(PathBuf, PathBuf)> {
    let search_dir = custom_model_dir
        .filter(|p| !p.as_os_str().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| neutts_default_models_dir(models_dir));

    if !search_dir.is_dir() {
        return None;
    }

    let exact_backbone = search_dir.join(NEUTTS_BACKBONE_FILE);
    let exact_decoder = search_dir.join(NEUTTS_DECODER_FILE);
    if exact_backbone.is_file() && exact_decoder.is_file() {
        return Some((exact_backbone, exact_decoder));
    }

    // Flexible detection for user-imported offline directories with alternate quantizations.
    let mut backbone: Option<PathBuf> = None;
    let mut decoder: Option<PathBuf> = None;
    if let Ok(entries) = std::fs::read_dir(&search_dir) {
        let mut ggufs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("gguf"))
            })
            .collect();
        ggufs.sort();

        for path in ggufs {
            let lower = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if decoder.is_none() && (lower.contains("decoder") || lower.contains("neucodec")) {
                decoder = Some(path);
            } else if backbone.is_none() && (lower.contains("backbone") || lower.contains("neutts"))
            {
                backbone = Some(path);
            }
        }
    }

    match (backbone, decoder) {
        (Some(b), Some(d)) => Some((b, d)),
        _ => None,
    }
}

fn is_ja_dict_installed(models_dir: &Path) -> bool {
    neutts_ja_dict_dir(models_dir).join("sys.dic").is_file()
}

fn count_installed_voices(models_dir: &Path) -> usize {
    let dir = neutts_voices_dir(models_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.path().is_file()
                && e.path()
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("mtv"))
        })
        .count()
}

fn dir_size_bytes(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    if path.is_file() {
        return std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                } else if meta.is_dir() {
                    stack.push(p);
                }
            }
        }
    }
    total
}

/// Inspect the on-disk installation and readiness status of local NeuTTS assets.
pub fn inspect_local_tts_status(models_dir: &Path, cfg: &LocalTtsConfig) -> LocalTtsStatus {
    let custom_dir_opt = (!cfg.custom_model_dir.trim().is_empty())
        .then(|| PathBuf::from(cfg.custom_model_dir.trim()));
    let using_custom_model_dir = custom_dir_opt.is_some();
    let effective_models_dir = custom_dir_opt
        .clone()
        .unwrap_or_else(|| neutts_default_models_dir(models_dir));

    let runtime_installed = find_neutts_binary_in(models_dir, custom_dir_opt.as_deref()).is_some();
    let models_installed = resolve_model_paths(models_dir, custom_dir_opt.as_deref()).is_some();
    let ja_dict_installed = is_ja_dict_installed(models_dir);
    let voice_preset = find_voice_preset(&cfg.voice);
    let active_voice_needs_ja_dict = voice_preset.requires_ja_dict;

    let mut missing_items = Vec::new();
    if !runtime_installed {
        missing_items.push("runtime".to_string());
    }
    if !models_installed {
        missing_items.push("models".to_string());
    }
    if active_voice_needs_ja_dict && !ja_dict_installed {
        missing_items.push("ja_dict".to_string());
    }

    let ready =
        runtime_installed && models_installed && (!active_voice_needs_ja_dict || ja_dict_installed);

    let disk_usage_bytes = dir_size_bytes(&neutts_root_dir(models_dir));

    LocalTtsStatus {
        ready,
        runtime_installed,
        models_installed,
        ja_dict_installed,
        disk_usage_bytes,
        runtime_dir: neutts_runtime_dir(models_dir)
            .to_string_lossy()
            .into_owned(),
        models_dir: effective_models_dir.to_string_lossy().into_owned(),
        using_custom_model_dir,
        voice_count: count_installed_voices(models_dir),
        active_voice: voice_preset.id.to_string(),
        active_voice_needs_ja_dict,
        missing_items,
        hf_repo: NEUTTS_HF_REPO.to_string(),
        hf_commit: NEUTTS_HF_COMMIT.to_string(),
    }
}

/// Fast check used by `BriefingTtsMode::Auto` and `get_tts_engine_status`.
pub fn is_local_tts_ready(cfg: &LocalTtsRuntimeConfig) -> bool {
    let runtime_ok =
        find_neutts_binary_in(&cfg.models_dir, cfg.custom_model_dir.as_deref()).is_some();
    let models_ok = resolve_model_paths(&cfg.models_dir, cfg.custom_model_dir.as_deref()).is_some();
    let voice_preset = find_voice_preset(&cfg.voice);
    let ja_ok = !voice_preset.requires_ja_dict || is_ja_dict_installed(&cfg.models_dir);
    runtime_ok && models_ok && ja_ok
}

// ─────────────────────────── SHA256 & URL Helpers ───────────────────────────

/// Parse a standard `SHA256SUMS` file (`<hex>  <filename>` or `<hex> *<filename>`).
pub fn parse_sha256sums(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(rest) = parts.next() else {
            continue;
        };
        let hash_lower = hash.trim().to_ascii_lowercase();
        if hash_lower.len() != 64 || !hash_lower.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let filename = rest.trim().trim_start_matches('*').trim_start_matches("./");
        if !filename.is_empty() {
            map.insert(filename.to_string(), hash_lower.clone());
            if let Some(base) = Path::new(filename).file_name().and_then(|n| n.to_str()) {
                map.entry(base.to_string()).or_insert(hash_lower);
            }
        }
    }
    map
}

/// Compute the lowercase hex SHA-256 digest of a file on disk.
pub fn compute_file_sha256(path: &Path) -> AppResult<String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| AppError::other(format!("open {} for sha256: {e}", path.display())))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AppError::other(format!("read {} for sha256: {e}", path.display())))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Verify that `path`'s SHA-256 digest matches `expected_hex` (case-insensitive).
pub fn verify_file_sha256(path: &Path, expected_hex: &str) -> AppResult<()> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    let actual = compute_file_sha256(path)?;
    if actual != expected {
        return Err(AppError::other(format!(
            "SHA256 mismatch for {}: expected {expected}, got {actual}",
            path.file_name().and_then(|n| n.to_str()).unwrap_or("file")
        )));
    }
    Ok(())
}

/// Build a Hugging Face `resolve/<commit>/<file>` URL honoring custom endpoints
/// (including custom mirrors or loopback URLs; no SSRF blocking).
pub fn build_hf_resolve_url(
    hf_endpoint: &str,
    repo: &str,
    commit: &str,
    file_path: &str,
) -> String {
    let base = if hf_endpoint.trim().is_empty() {
        NEUTTS_DEFAULT_HF_ENDPOINT
    } else {
        hf_endpoint.trim().trim_end_matches('/')
    };
    let clean_file = file_path.trim_start_matches('/');
    format!("{base}/{repo}/resolve/{commit}/{clean_file}")
}

/// Return the platform archive filename produced by `build-neutts-sidecar.yml`.
pub fn platform_sidecar_archive_name() -> AppResult<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Ok("neutts-sidecar-macos-arm64.tar.gz")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Ok("neutts-sidecar-linux-x64.tar.gz")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Ok("neutts-sidecar-windows-x64.zip")
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
    )))]
    {
        Err(AppError::other(
            "prebuilt NeuTTS sidecar is not available for this CPU architecture",
        ))
    }
}

// ─────────────────────────── Streaming Download & Extraction ───────────────────────────

/// Connect timeout for local TTS asset downloads.
const LOCAL_TTS_DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// Build a dedicated HTTP client for NeuTTS runtime, GGUF weight, and Japanese
/// dictionary downloads:
/// - Follows up to 10 HTTP redirects (`Policy::limited(10)`) so Hugging Face
///   `resolve/<commit>/<file>` (`302 Found` -> Xet/LFS CDN) and GitHub Release
///   downloads (`302 Found` -> `objects.githubusercontent.com`) succeed cleanly.
///   `reqwest` automatically strips `Authorization` on cross-origin redirects
///   while preserving it on same-origin redirects.
/// - Disables transparent gzip/brotli decompression so `Content-Length` is exact
///   and binary archives/GGUF streams are written verbatim.
/// - Honors Papr's `net_proxy` setting (`"system"`, `"none"`, or proxy URL) with
///   NO SSRF / loopback / LAN host restrictions so custom mirrors work freely.
pub fn build_local_tts_download_client(proxy: &str) -> Client {
    let mut builder = Client::builder()
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::limited(10))
        .no_gzip()
        .no_brotli()
        .connect_timeout(LOCAL_TTS_DOWNLOAD_CONNECT_TIMEOUT);
    match proxy {
        "system" | "" => {}
        "none" => builder = builder.no_proxy(),
        custom => {
            if let Ok(p) = reqwest::Proxy::all(custom) {
                builder = builder.proxy(p);
            }
        }
    }
    builder
        .build()
        .expect("failed to build local TTS download client")
}

/// Build the dedicated local TTS download client using the persisted `net_proxy` setting.
pub fn build_local_tts_download_client_from_settings(conn: &Connection) -> Client {
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_local_tts_download_client(&proxy)
}

/// Sentinel error text returned when a local TTS download is cancelled.
pub const LOCAL_TTS_CANCELLED_MSG: &str = "Local TTS download cancelled";

/// Returns `true` when `err` represents a user-cancelled local TTS download.
pub fn is_cancelled_error(err: &AppError) -> bool {
    matches!(err, AppError::Other(msg) if msg == LOCAL_TTS_CANCELLED_MSG)
}

async fn download_file_streaming<F>(
    client: &Client,
    url: &str,
    dest: &Path,
    bearer_token: Option<&str>,
    cancel: &CancelSignal,
    stage: &str,
    mut on_progress: F,
) -> AppResult<()>
where
    F: FnMut(&str, f64, u64, u64),
{
    if cancel.is_cancelled() {
        return Err(AppError::other(LOCAL_TTS_CANCELLED_MSG));
    }

    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::other(format!("create directory {}: {e}", parent.display())))?;
    }

    let part_path = dest.with_extension(format!(
        "{}.part",
        dest.extension().and_then(|e| e.to_str()).unwrap_or("tmp")
    ));

    let mut req = client.get(url);
    if let Some(tok) = bearer_token.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.bearer_auth(tok);
    }

    let mut resp = req
        .send()
        .await
        .map_err(|e| AppError::other(format!("Local TTS download failed (HTTP error): {e}")))?;

    let status = resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(AppError::other(format!(
            "HTTP {} — accept the NeuTTS Mini 1 license on Hugging Face and provide a valid Read token",
            status.as_u16()
        )));
    }
    if !status.is_success() {
        return Err(AppError::other(format!(
            "Local TTS download failed: HTTP {status}"
        )));
    }

    let total_bytes = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| AppError::other(format!("create temp file: {e}")))?;

    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;
    on_progress(stage, 0.0, 0, total_bytes);

    loop {
        if cancel.is_cancelled() {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            return Err(AppError::other(LOCAL_TTS_CANCELLED_MSG));
        }

        let maybe_chunk = resp.chunk().await.map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            AppError::other(format!("Local TTS download stream read failed: {e}"))
        })?;
        let Some(chunk) = maybe_chunk else {
            break;
        };

        file.write_all(&chunk).await.map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            AppError::other(format!("write temp file: {e}"))
        })?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);

        if downloaded.saturating_sub(last_bytes) >= PROGRESS_THROTTLE_BYTES
            || last_emit.elapsed() >= PROGRESS_THROTTLE_INTERVAL
        {
            let ratio = if total_bytes > 0 {
                (downloaded as f64 / total_bytes as f64).clamp(0.0, 0.99)
            } else {
                0.0
            };
            on_progress(stage, ratio, downloaded, total_bytes);
            last_emit = Instant::now();
            last_bytes = downloaded;
        }
    }

    file.flush()
        .await
        .map_err(|e| AppError::other(format!("flush temp file: {e}")))?;
    drop(file);

    std::fs::rename(&part_path, dest)
        .map_err(|e| AppError::other(format!("commit downloaded file: {e}")))?;
    on_progress(stage, 1.0, downloaded, total_bytes.max(downloaded));
    Ok(())
}

fn sanitize_archive_rel_path(raw: &Path) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn strip_single_top_dir(rel: &Path) -> PathBuf {
    let mut comps = rel.components();
    let first = comps.next();
    let rest: PathBuf = comps.collect();
    if let Some(Component::Normal(top)) = first {
        if top.to_string_lossy().starts_with("neutts-") && !rest.as_os_str().is_empty() {
            return rest;
        }
    }
    rel.to_path_buf()
}

fn extract_tar_gz(archive_path: &Path, dest_dir: &Path) -> AppResult<()> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    let file = std::fs::File::open(archive_path)
        .map_err(|e| AppError::other(format!("open archive: {e}")))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);
    for entry_res in archive
        .entries()
        .map_err(|e| AppError::other(format!("read tar entries: {e}")))?
    {
        let mut entry = entry_res.map_err(|e| AppError::other(format!("read tar entry: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| AppError::other(format!("read tar entry path: {e}")))?;
        let Some(clean) = sanitize_archive_rel_path(&raw_path) else {
            continue;
        };
        let stripped = strip_single_top_dir(&clean);
        let out_path = dest_dir.join(stripped);
        if entry.header().entry_type().is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| AppError::other(format!("mkdir {}: {e}", out_path.display())))?;
        } else if entry.header().entry_type().is_file() {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::other(format!("mkdir {}: {e}", parent.display())))?;
            }
            let mut out_file = std::fs::File::create(&out_path)
                .map_err(|e| AppError::other(format!("create {}: {e}", out_path.display())))?;
            std::io::copy(&mut entry, &mut out_file)
                .map_err(|e| AppError::other(format!("extract {}: {e}", out_path.display())))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(mode) = entry.header().mode() {
                    let _ =
                        std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(mode));
                }
            }
        }
    }
    Ok(())
}

fn extract_zip(archive_path: &Path, dest_dir: &Path) -> AppResult<()> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    let file = std::fs::File::open(archive_path)
        .map_err(|e| AppError::other(format!("open zip archive: {e}")))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::other(format!("parse zip archive: {e}")))?;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| AppError::other(format!("read zip entry: {e}")))?;
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };
        let Some(clean) = sanitize_archive_rel_path(&enclosed) else {
            continue;
        };
        let stripped = strip_single_top_dir(&clean);
        let out_path = dest_dir.join(stripped);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| AppError::other(format!("mkdir {}: {e}", out_path.display())))?;
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::other(format!("mkdir {}: {e}", parent.display())))?;
            }
            let mut out_file = std::fs::File::create(&out_path)
                .map_err(|e| AppError::other(format!("create {}: {e}", out_path.display())))?;
            std::io::copy(&mut entry, &mut out_file)
                .map_err(|e| AppError::other(format!("extract {}: {e}", out_path.display())))?;
        }
    }
    Ok(())
}

/// Download and install the prebuilt zero-telemetry NeuTTS sidecar runtime
/// (`neutts` CLI + `libneutts` + `neutts-data` + 22 `.mtv` voices).
pub async fn download_local_tts_runtime<F>(
    client: &Client,
    models_dir: &Path,
    cancel: &CancelSignal,
    mut on_progress: F,
) -> AppResult<()>
where
    F: FnMut(&str, f64, u64, u64),
{
    let _guard = LOCAL_TTS_ASSET_LOCK.lock().await;
    let archive_name = platform_sidecar_archive_name()?;
    let release_base =
        format!("https://github.com/{NEUTTS_SIDECAR_REPO}/releases/download/{NEUTTS_SIDECAR_TAG}");
    let archive_url = format!("{release_base}/{archive_name}");
    let sums_url = format!("{release_base}/SHA256SUMS.txt");

    let root = neutts_root_dir(models_dir);
    let runtime_dir = neutts_runtime_dir(models_dir);
    std::fs::create_dir_all(&root)
        .map_err(|e| AppError::other(format!("create neutts dir: {e}")))?;

    let archive_path = root.join(archive_name);
    if let Err(err) = download_file_streaming(
        client,
        &archive_url,
        &archive_path,
        None,
        cancel,
        "runtime",
        &mut on_progress,
    )
    .await
    {
        if err.to_string().contains("404") {
            return Err(AppError::other(format!(
                "Prebuilt NeuTTS runtime archive ({archive_name}) was not found at {NEUTTS_SIDECAR_REPO} release '{NEUTTS_SIDECAR_TAG}' (HTTP 404). \
Publish the '{NEUTTS_SIDECAR_TAG}' sidecar release via the 'Build NeuTTS Sidecar' workflow, or build neutts locally with -DNEUTTS_TELEMETRY_DEFAULT=-1 and place the binary in {} or on your PATH.",
                runtime_dir.display()
            )));
        }
        return Err(err);
    }

    // Verify against SHA256SUMS.txt if published alongside the release.
    if let Ok(resp) = client.get(&sums_url).send().await {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                let sums = parse_sha256sums(&text);
                if let Some(expected) = sums.get(archive_name) {
                    if let Err(err) = verify_file_sha256(&archive_path, expected) {
                        let _ = std::fs::remove_file(&archive_path);
                        return Err(err);
                    }
                }
            }
        }
    }

    on_progress("extracting", 0.95, 0, 0);
    let extract_res = if archive_name.ends_with(".zip") {
        extract_zip(&archive_path, &runtime_dir)
    } else {
        extract_tar_gz(&archive_path, &runtime_dir)
    };
    let _ = std::fs::remove_file(&archive_path);
    extract_res?;

    #[cfg(unix)]
    if let Some(bin) = find_neutts_binary(models_dir) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755));
    }

    if find_neutts_binary(models_dir).is_none() {
        return Err(AppError::other(
            "sidecar archive did not contain the neutts binary",
        ));
    }

    Ok(())
}

/// Download NeuTTS Mini 1 CPU GGUF weights (backbone + decoder) from the pinned
/// Hugging Face commit and verify `SHA256SUMS` when available.
pub async fn download_local_tts_models<F>(
    client: &Client,
    models_dir: &Path,
    cfg: &LocalTtsConfig,
    cancel: &CancelSignal,
    mut on_progress: F,
) -> AppResult<()>
where
    F: FnMut(&str, f64, u64, u64),
{
    let _guard = LOCAL_TTS_ASSET_LOCK.lock().await;
    let target_dir = neutts_default_models_dir(models_dir);
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| AppError::other(format!("create models dir: {e}")))?;

    let token = (!cfg.hf_token.trim().is_empty()).then_some(cfg.hf_token.as_str());

    // Fetch SHA256SUMS first (optional if mirror omits it, verified strictly when present).
    let sums_url = build_hf_resolve_url(
        &cfg.hf_endpoint,
        NEUTTS_HF_REPO,
        NEUTTS_HF_COMMIT,
        NEUTTS_SHA256SUMS_FILE,
    );
    let mut sums_req = client.get(&sums_url);
    if let Some(tok) = token {
        sums_req = sums_req.bearer_auth(tok);
    }
    let checksums: HashMap<String, String> = match sums_req.send().await {
        Ok(resp) if resp.status().is_success() => resp
            .text()
            .await
            .map(|t| parse_sha256sums(&t))
            .unwrap_or_default(),
        Ok(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 => {
            return Err(AppError::other(
                "HTTP 401/403 — accept the NeuTTS Mini 1 license on Hugging Face and provide a valid Read token",
            ));
        }
        _ => HashMap::new(),
    };

    let files = [
        ("backbone", NEUTTS_BACKBONE_FILE),
        ("decoder", NEUTTS_DECODER_FILE),
    ];

    for (idx, (stage, filename)) in files.iter().enumerate() {
        let dest = target_dir.join(filename);
        let url =
            build_hf_resolve_url(&cfg.hf_endpoint, NEUTTS_HF_REPO, NEUTTS_HF_COMMIT, filename);
        let base_ratio = idx as f64 / files.len() as f64;
        let span = 1.0 / files.len() as f64;

        download_file_streaming(
            client,
            &url,
            &dest,
            token,
            cancel,
            stage,
            |st, ratio, done, total| {
                on_progress(st, base_ratio + ratio * span, done, total);
            },
        )
        .await?;

        if let Some(expected) = checksums.get(*filename) {
            on_progress("verifying", base_ratio + span, 0, 0);
            if let Err(err) = verify_file_sha256(&dest, expected) {
                let _ = std::fs::remove_file(&dest);
                return Err(err);
            }
        }
    }

    Ok(())
}

/// Extract and sanitize all `japanese/*` dictionary entries from `SHA256SUMS`.
/// Returns sorted `(raw_rel_path, sanitized_rel_path, expected_sha256_hex)` tuples,
/// rejecting any path traversal attempts.
pub fn extract_ja_dict_sha256_entries(sums_content: &str) -> Vec<(String, PathBuf, String)> {
    let mut entries: Vec<(String, PathBuf, String)> = parse_sha256sums(sums_content)
        .into_iter()
        .filter(|(rel, _)| rel.starts_with("japanese/"))
        .filter_map(|(rel, hash)| {
            let clean = sanitize_archive_rel_path(Path::new(&rel))?;
            if clean.starts_with("japanese") && clean.components().count() >= 2 {
                Some((rel, clean, hash))
            } else {
                None
            }
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

/// Download the optional Japanese phonemizer dictionary (`japanese/*`, ~107 MB)
/// listed in `SHA256SUMS` on demand into `<models_dir>/tts/neutts/runtime/neutts-data/japanese/`,
/// verifying each downloaded file's SHA-256 digest.
pub async fn download_local_tts_ja_dict<F>(
    client: &Client,
    models_dir: &Path,
    cfg: &LocalTtsConfig,
    cancel: &CancelSignal,
    mut on_progress: F,
) -> AppResult<()>
where
    F: FnMut(&str, f64, u64, u64),
{
    let _guard = LOCAL_TTS_ASSET_LOCK.lock().await;
    if cancel.is_cancelled() {
        return Err(AppError::other(LOCAL_TTS_CANCELLED_MSG));
    }

    let data_dir = neutts_data_dir(models_dir);
    let ja_dir = neutts_ja_dict_dir(models_dir);
    std::fs::create_dir_all(&ja_dir)
        .map_err(|e| AppError::other(format!("create ja dict dir: {e}")))?;

    let token = (!cfg.hf_token.trim().is_empty()).then_some(cfg.hf_token.as_str());
    let sums_url = build_hf_resolve_url(
        &cfg.hf_endpoint,
        NEUTTS_HF_REPO,
        NEUTTS_HF_COMMIT,
        NEUTTS_SHA256SUMS_FILE,
    );
    let mut sums_req = client.get(&sums_url);
    if let Some(tok) = token {
        sums_req = sums_req.bearer_auth(tok);
    }

    let sums_resp = sums_req.send().await.map_err(|e| {
        AppError::other(format!(
            "Local TTS Japanese dictionary download failed (HTTP error fetching SHA256SUMS): {e}"
        ))
    })?;
    let status = sums_resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(AppError::other(format!(
            "HTTP {} — accept the NeuTTS Mini 1 license on Hugging Face and provide a valid Read token",
            status.as_u16()
        )));
    }
    if !status.is_success() {
        return Err(AppError::other(format!(
            "Failed to fetch SHA256SUMS for Japanese dictionary: HTTP {status}"
        )));
    }

    let sums_text = sums_resp.text().await.map_err(|e| {
        AppError::other(format!(
            "Failed to read SHA256SUMS for Japanese dictionary: {e}"
        ))
    })?;
    let entries = extract_ja_dict_sha256_entries(&sums_text);
    if entries.is_empty() {
        return Err(AppError::other(
            "No Japanese dictionary files (japanese/*) found in SHA256SUMS",
        ));
    }

    let total_files = entries.len() as f64;
    for (idx, (rel_path, clean_rel, expected_sha256)) in entries.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(AppError::other(LOCAL_TTS_CANCELLED_MSG));
        }

        let dest = data_dir.join(clean_rel);
        let url =
            build_hf_resolve_url(&cfg.hf_endpoint, NEUTTS_HF_REPO, NEUTTS_HF_COMMIT, rel_path);
        let base_ratio = idx as f64 / total_files;
        let span = 1.0 / total_files;

        download_file_streaming(
            client,
            &url,
            &dest,
            token,
            cancel,
            "ja_dict",
            |st, ratio, done, total| {
                on_progress(st, base_ratio + ratio * span, done, total);
            },
        )
        .await?;

        on_progress("verifying", base_ratio + span, 0, 0);
        if let Err(err) = verify_file_sha256(&dest, expected_sha256) {
            let _ = std::fs::remove_file(&dest);
            return Err(err);
        }
    }

    if !is_ja_dict_installed(models_dir) {
        return Err(AppError::other(
            "Japanese dictionary download incomplete: missing japanese/sys.dic",
        ));
    }

    Ok(())
}

/// Delete managed local NeuTTS assets according to `scope` and return the updated status.
pub fn delete_local_tts_assets(
    models_dir: &Path,
    cfg: &LocalTtsConfig,
    scope: LocalTtsDeleteScope,
) -> AppResult<LocalTtsStatus> {
    let target = match scope {
        LocalTtsDeleteScope::All => neutts_root_dir(models_dir),
        LocalTtsDeleteScope::Runtime => neutts_runtime_dir(models_dir),
        LocalTtsDeleteScope::Models => neutts_default_models_dir(models_dir),
        LocalTtsDeleteScope::JaDict => neutts_ja_dict_dir(models_dir),
    };
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::other(format!("delete {}: {e}", target.display())))?;
    }
    Ok(inspect_local_tts_status(models_dir, cfg))
}

// ─────────────────────────── 30-Second Safe Chunking ───────────────────────────

fn char_speech_weight(c: char) -> usize {
    // CJK ideographs & kana carry roughly 2x spoken duration per character compared to Latin.
    if matches!(
        c as u32,
        0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
    ) {
        2
    } else {
        1
    }
}

fn weighted_len(s: &str) -> usize {
    s.chars().map(char_speech_weight).sum()
}

fn is_sentence_terminator(c: char) -> bool {
    matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | ';' | '；' | '\n')
}

fn is_clause_separator(c: char) -> bool {
    matches!(c, ',' | '，' | '、' | ':' | '：' | '—' | '–')
}

/// Split long prose into ordered chunks that each fit safely within NeuTTS's
/// 30-second single-pass synthesis limit (`max_weighted_chars`, typically 220).
pub fn split_text_for_neutts(text: &str, max_weighted_chars: usize) -> Vec<String> {
    let limit = max_weighted_chars.max(20);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if weighted_len(trimmed) <= limit {
        return vec![trimmed.to_string()];
    }

    // 1. Split into sentence-like segments keeping terminators attached.
    let mut sentences: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in trimmed.chars() {
        cur.push(c);
        if is_sentence_terminator(c) {
            let s = cur.trim();
            if !s.is_empty() {
                sentences.push(s.to_string());
            }
            cur.clear();
        }
    }
    let tail = cur.trim();
    if !tail.is_empty() {
        sentences.push(tail.to_string());
    }

    // 2. Pack sentences greedily into chunks under `limit`, subdividing oversized
    //    sentences on clause punctuation or whitespace when needed.
    let mut chunks: Vec<String> = Vec::new();
    let mut buf = String::new();

    let flush = |buf: &mut String, chunks: &mut Vec<String>| {
        let s = buf.trim();
        if !s.is_empty() {
            chunks.push(s.to_string());
        }
        buf.clear();
    };

    for sent in sentences {
        let sent_w = weighted_len(&sent);
        if sent_w > limit {
            flush(&mut buf, &mut chunks);
            chunks.extend(split_oversized_sentence(&sent, limit));
            continue;
        }
        let sep_w = if buf.is_empty() { 0 } else { 1 };
        if weighted_len(&buf) + sep_w + sent_w > limit {
            flush(&mut buf, &mut chunks);
        }
        if !buf.is_empty() {
            buf.push(' ');
        }
        buf.push_str(&sent);
    }
    flush(&mut buf, &mut chunks);
    chunks
}

fn split_oversized_sentence(sentence: &str, limit: usize) -> Vec<String> {
    // First try splitting on clause punctuation.
    let mut clauses: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in sentence.chars() {
        cur.push(c);
        if is_clause_separator(c) {
            let s = cur.trim();
            if !s.is_empty() {
                clauses.push(s.to_string());
            }
            cur.clear();
        }
    }
    if !cur.trim().is_empty() {
        clauses.push(cur.trim().to_string());
    }

    let mut out = Vec::new();
    let mut buf = String::new();
    for clause in clauses {
        if weighted_len(&clause) > limit {
            if !buf.trim().is_empty() {
                out.push(buf.trim().to_string());
                buf.clear();
            }
            out.extend(hard_split_by_weight(&clause, limit));
            continue;
        }
        let sep = if buf.is_empty() { 0 } else { 1 };
        if weighted_len(&buf) + sep + weighted_len(&clause) > limit && !buf.trim().is_empty() {
            out.push(buf.trim().to_string());
            buf.clear();
        }
        if !buf.is_empty() {
            buf.push(' ');
        }
        buf.push_str(&clause);
    }
    if !buf.trim().is_empty() {
        out.push(buf.trim().to_string());
    }
    out
}

fn hard_split_by_weight(text: &str, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut cur_w = 0usize;
    for c in text.chars() {
        let w = char_speech_weight(c);
        if cur_w + w > limit && !cur.trim().is_empty() {
            out.push(cur.trim().to_string());
            cur.clear();
            cur_w = 0;
        }
        cur.push(c);
        cur_w += w;
    }
    if !cur.trim().is_empty() {
        out.push(cur.trim().to_string());
    }
    out
}

// ─────────────────────────── Zero-Telemetry Subprocess Synthesis ───────────────────────────

/// Construct a `neutts` CLI [`Command`] with strict zero-telemetry environment
/// variables (`NEUTTS_TELEMETRY=0`, `DO_NOT_TRACK=1`) and without `--show-telemetry`.
#[allow(clippy::too_many_arguments)]
pub fn build_neutts_command(
    bin: &Path,
    runtime_dir: &Path,
    data_dir: &Path,
    backbone: &Path,
    decoder: &Path,
    voice_mtv: Option<&Path>,
    ref_text: &str,
    lang: &str,
    text: &str,
    out_wav: &Path,
) -> Command {
    let mut cmd = Command::new(bin);
    // Mandatory zero-telemetry runtime guardrails.
    cmd.env("NEUTTS_TELEMETRY", "0")
        .env("DO_NOT_TRACK", "1")
        .arg("--backbone")
        .arg(backbone)
        .arg("--decoder")
        .arg(decoder)
        .arg("--text")
        .arg(text)
        .arg("--lang")
        .arg(lang)
        .arg("--out")
        .arg(out_wav);

    if data_dir.is_dir() {
        cmd.arg("--data").arg(data_dir);
    }
    if let Some(mtv) = voice_mtv {
        cmd.arg("--voice")
            .arg(mtv)
            .arg("--voice-text")
            .arg(ref_text)
            .arg("--voice-lang")
            .arg(lang);
    }

    // Ensure the dynamic linker locates companion `libneutts` inside `runtime_dir`.
    #[cfg(target_os = "linux")]
    {
        let existing = std::env::var_os("LD_LIBRARY_PATH").unwrap_or_default();
        let mut paths = vec![runtime_dir.to_path_buf()];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("LD_LIBRARY_PATH", joined);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let existing = std::env::var_os("DYLD_LIBRARY_PATH").unwrap_or_default();
        let mut paths = vec![runtime_dir.to_path_buf()];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("DYLD_LIBRARY_PATH", joined);
        }
    }
    #[cfg(target_os = "windows")]
    {
        let existing = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = vec![runtime_dir.to_path_buf()];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("PATH", joined);
        }
    }

    cmd
}

/// Synthesize a single text chunk via the local `neutts` CLI subprocess into
/// mono `i16` PCM at `target_rate` Hz.
fn run_neutts_chunk_blocking(
    cfg: &LocalTtsRuntimeConfig,
    voice_preset: &LocalTtsVoicePreset,
    chunk_text: &str,
    target_rate: u32,
) -> AppResult<Vec<i16>> {
    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

    let bin = find_neutts_binary_in(&cfg.models_dir, cfg.custom_model_dir.as_deref()).ok_or_else(
        || AppError::other("Local NeuTTS runtime is missing. Download it in Settings → AI."),
    )?;
    let (backbone, decoder) = resolve_model_paths(&cfg.models_dir, cfg.custom_model_dir.as_deref())
        .ok_or_else(|| {
            AppError::other(
                "Local NeuTTS model weights are missing. Download them in Settings → AI.",
            )
        })?;
    if voice_preset.requires_ja_dict && !is_ja_dict_installed(&cfg.models_dir) {
        return Err(AppError::other(
            "Japanese voice requires the optional Japanese dictionary (~107 MB). Download it in Settings → AI.",
        ));
    }

    let managed_runtime = neutts_runtime_dir(&cfg.models_dir);
    let runtime_dir = if managed_runtime.is_dir() {
        managed_runtime
    } else {
        bin.parent().unwrap_or(&managed_runtime).to_path_buf()
    };
    let data_dir = if neutts_data_dir(&cfg.models_dir).is_dir() {
        neutts_data_dir(&cfg.models_dir)
    } else {
        runtime_dir.join("neutts-data")
    };
    let voice_path = {
        let managed_voice =
            neutts_voices_dir(&cfg.models_dir).join(format!("{}.mtv", voice_preset.id));
        if managed_voice.is_file() {
            managed_voice
        } else {
            runtime_dir
                .join("voices")
                .join(format!("{}.mtv", voice_preset.id))
        }
    };
    let voice_opt = voice_path.is_file().then_some(voice_path.as_path());

    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let out_wav =
        std::env::temp_dir().join(format!("papr-neutts-{}-{seq}.wav", std::process::id()));

    let mut cmd = build_neutts_command(
        &bin,
        &runtime_dir,
        &data_dir,
        &backbone,
        &decoder,
        voice_opt,
        voice_preset.ref_text,
        voice_preset.lang,
        chunk_text,
        &out_wav,
    );

    let output = cmd.output().map_err(|e| {
        let _ = std::fs::remove_file(&out_wav);
        AppError::other(format!("Local NeuTTS failed to launch neutts: {e}"))
    })?;

    if !output.status.success() {
        let _ = std::fs::remove_file(&out_wav);
        let stderr = String::from_utf8_lossy(&output.stderr)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let detail = if stderr.is_empty() {
            format!("neutts exited with {}", output.status)
        } else {
            stderr.chars().take(240).collect()
        };
        return Err(AppError::other(format!(
            "Local NeuTTS synthesis failed: {detail}"
        )));
    }

    let wav_bytes = std::fs::read(&out_wav).map_err(|e| {
        let _ = std::fs::remove_file(&out_wav);
        AppError::other(format!("Local NeuTTS failed to read synthesized wav: {e}"))
    })?;
    let _ = std::fs::remove_file(&out_wav);

    decode_audio_to_mono_pcm(wav_bytes, Some("wav"), target_rate)
        .map_err(|e| AppError::other(format!("Local NeuTTS audio decode failed: {e}")))
}

/// Synthesize arbitrary-length text via local NeuTTS Mini 1, automatically
/// splitting long text to respect the 30-second limit and returning a 24 kHz
/// mono 16-bit PCM WAV buffer (`audio/wav`) suitable for `PlayerBar` playback.
pub async fn synthesize_local_tts_wav(
    cfg: &LocalTtsRuntimeConfig,
    text: &str,
    voice_override: Option<&str>,
) -> AppResult<SynthesizedAudio> {
    let chunks = split_text_for_neutts(text, NEUTTS_MAX_WEIGHTED_CHARS);
    if chunks.is_empty() {
        return Err(AppError::other("Local NeuTTS synthesis failed: empty text"));
    }

    let voice_id = voice_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&cfg.voice);
    let preset = find_voice_preset(voice_id);
    let cfg_owned = cfg.clone();

    let pcm = tokio::task::spawn_blocking(move || -> AppResult<Vec<i16>> {
        let pause_samples = ((NEUTTS_SAMPLE_RATE as u64 * CHUNK_PAUSE_MS as u64) / 1000) as usize;
        let mut combined = Vec::new();
        for (idx, chunk) in chunks.iter().enumerate() {
            if idx > 0 && pause_samples > 0 {
                combined.resize(combined.len() + pause_samples, 0);
            }
            let seg = run_neutts_chunk_blocking(&cfg_owned, preset, chunk, NEUTTS_SAMPLE_RATE)?;
            combined.extend(seg);
        }
        Ok(combined)
    })
    .await
    .map_err(|e| AppError::other(format!("Local NeuTTS worker failed: {e}")))??;

    let wav = encode_wav_with_metadata("Papr Local TTS", &pcm, NEUTTS_SAMPLE_RATE, &[]);
    Ok(SynthesizedAudio {
        bytes: wav,
        mime_type: "audio/wav".to_string(),
    })
}

/// Synthesize a briefing section chunk via local NeuTTS into mono `i16` PCM at
/// [`EXPORT_SAMPLE_RATE`] for stitching into a briefing WAV export.
pub async fn synthesize_local_tts_pcm(
    cfg: &LocalTtsRuntimeConfig,
    text: &str,
) -> AppResult<Vec<i16>> {
    let chunks = split_text_for_neutts(text, NEUTTS_MAX_WEIGHTED_CHARS);
    if chunks.is_empty() {
        return Ok(Vec::new());
    }

    let preset = find_voice_preset(&cfg.voice);
    let cfg_owned = cfg.clone();

    tokio::task::spawn_blocking(move || -> AppResult<Vec<i16>> {
        let pause_samples = ((EXPORT_SAMPLE_RATE as u64 * CHUNK_PAUSE_MS as u64) / 1000) as usize;
        let mut combined = Vec::new();
        for (idx, chunk) in chunks.iter().enumerate() {
            if idx > 0 && pause_samples > 0 {
                combined.resize(combined.len() + pause_samples, 0);
            }
            let seg = run_neutts_chunk_blocking(&cfg_owned, preset, chunk, EXPORT_SAMPLE_RATE)?;
            combined.extend(seg);
        }
        Ok(combined)
    })
    .await
    .map_err(|e| AppError::other(format!("Local NeuTTS worker failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn preset_voices_cover_all_22_voices_and_9_languages() {
        assert_eq!(LOCAL_TTS_VOICES.len(), 22);
        let ids: HashSet<&str> = LOCAL_TTS_VOICES.iter().map(|v| v.id).collect();
        assert_eq!(ids.len(), 22, "all 22 voice IDs must be unique");

        let langs: HashSet<&str> = LOCAL_TTS_VOICES.iter().map(|v| v.lang).collect();
        assert_eq!(
            langs,
            HashSet::from(["zh", "en", "ja", "ko", "fr", "de", "es", "it", "pt"])
        );

        for expected in [
            "wei", "mei", "hao", "amelia", "oscar", "haruka", "kenji", "minji", "junho", "camille",
            "chloe", "louis", "jonas", "lena", "felix", "lucia", "carmen", "diego", "giulia",
            "marco", "rafael", "beatriz",
        ] {
            let v = find_voice_preset(expected);
            assert_eq!(v.id, expected);
            assert!(!v.ref_text.trim().is_empty());
            assert_eq!(
                v.requires_ja_dict,
                expected == "haruka" || expected == "kenji"
            );
        }
    }

    #[test]
    fn splits_long_text_within_30_second_budget() {
        let long_zh = "这是一段用于测试本地神经语音引擎自动分句能力的长文本。".repeat(20);
        let chunks = split_text_for_neutts(&long_zh, NEUTTS_MAX_WEIGHTED_CHARS);
        assert!(chunks.len() > 1, "long Chinese prose should be split");
        for chunk in &chunks {
            assert!(
                weighted_len(chunk) <= NEUTTS_MAX_WEIGHTED_CHARS,
                "chunk exceeded budget: {} > {NEUTTS_MAX_WEIGHTED_CHARS}",
                weighted_len(chunk)
            );
        }

        let long_en = "Local neural text to speech runs privately on your device without any cloud telemetry. ".repeat(12);
        let en_chunks = split_text_for_neutts(&long_en, NEUTTS_MAX_WEIGHTED_CHARS);
        assert!(en_chunks.len() > 1);
        for chunk in &en_chunks {
            assert!(weighted_len(chunk) <= NEUTTS_MAX_WEIGHTED_CHARS);
        }

        // Unpunctuated huge run-on text still splits cleanly.
        let unpunctuated = "a".repeat(600);
        let hard_chunks = split_text_for_neutts(&unpunctuated, 100);
        assert_eq!(hard_chunks.len(), 6);
        assert_eq!(hard_chunks.concat(), unpunctuated);
    }

    #[test]
    fn parses_and_verifies_sha256sums() {
        let tmp = tempfile::tempdir().unwrap();
        let file_path = tmp.path().join(NEUTTS_BACKBONE_FILE);
        std::fs::write(&file_path, b"hello neutts").unwrap();
        let actual = compute_file_sha256(&file_path).unwrap();

        let sums_txt = format!(
            "# comment\n\
             {actual}  ./{NEUTTS_BACKBONE_FILE}\n\
             0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef *other.gguf\n\
             1111111111111111111111111111111111111111111111111111111111111111  japanese/sys.dic\n\
             2222222222222222222222222222222222222222222222222222222222222222  japanese/char.bin\n\
             3333333333333333333333333333333333333333333333333333333333333333  japanese/../escape.dic\n"
        );
        let parsed = parse_sha256sums(&sums_txt);
        assert_eq!(parsed.get(NEUTTS_BACKBONE_FILE), Some(&actual));
        assert!(verify_file_sha256(&file_path, &actual).is_ok());

        let ja_entries = extract_ja_dict_sha256_entries(&sums_txt);
        assert_eq!(ja_entries.len(), 2);
        assert_eq!(ja_entries[0].0, "japanese/char.bin");
        assert_eq!(ja_entries[0].1, PathBuf::from("japanese/char.bin"));
        assert_eq!(ja_entries[1].0, "japanese/sys.dic");
        assert_eq!(ja_entries[1].1, PathBuf::from("japanese/sys.dic"));

        let bad = "f".repeat(64);
        let err = verify_file_sha256(&file_path, &bad).unwrap_err();
        assert!(err.to_string().contains("SHA256 mismatch"));
    }

    #[test]
    fn inspects_status_for_default_and_custom_model_dir_and_deletes_assets() {
        let tmp = tempfile::tempdir().unwrap();
        let models_dir = tmp.path().join("models");
        let cfg = LocalTtsConfig::default();

        // Initially nothing is installed.
        let status = inspect_local_tts_status(&models_dir, &cfg);
        assert!(!status.ready);
        assert!(!status.runtime_installed);
        assert!(!status.models_installed);
        assert_eq!(status.disk_usage_bytes, 0);

        // Install fake runtime + 2 voice files + managed models.
        let rt_dir = neutts_runtime_dir(&models_dir);
        let voices_dir = neutts_voices_dir(&models_dir);
        let mdl_dir = neutts_default_models_dir(&models_dir);
        std::fs::create_dir_all(&voices_dir).unwrap();
        std::fs::create_dir_all(&mdl_dir).unwrap();
        std::fs::write(rt_dir.join(neutts_binary_name()), b"bin").unwrap();
        std::fs::write(voices_dir.join("wei.mtv"), b"v1").unwrap();
        std::fs::write(voices_dir.join("amelia.mtv"), b"v2").unwrap();
        std::fs::write(mdl_dir.join(NEUTTS_BACKBONE_FILE), b"backbone-bytes").unwrap();
        std::fs::write(mdl_dir.join(NEUTTS_DECODER_FILE), b"decoder-bytes").unwrap();

        let status_ready = inspect_local_tts_status(&models_dir, &cfg);
        assert!(status_ready.ready);
        assert!(status_ready.runtime_installed);
        assert!(status_ready.models_installed);
        assert_eq!(status_ready.voice_count, 2);
        assert!(status_ready.disk_usage_bytes > 0);

        // Japanese voice requires Japanese dictionary.
        let ja_cfg = LocalTtsConfig {
            voice: "haruka".to_string(),
            ..Default::default()
        };
        let ja_status = inspect_local_tts_status(&models_dir, &ja_cfg);
        assert!(!ja_status.ready);
        assert!(ja_status.active_voice_needs_ja_dict);
        assert!(ja_status.missing_items.contains(&"ja_dict".to_string()));

        // Directory without sys.dic is NOT considered installed.
        let ja_dir = neutts_ja_dict_dir(&models_dir);
        std::fs::create_dir_all(&ja_dir).unwrap();
        std::fs::write(ja_dir.join("char.bin"), b"partial").unwrap();
        let ja_partial = inspect_local_tts_status(&models_dir, &ja_cfg);
        assert!(!ja_partial.ja_dict_installed);
        assert!(!ja_partial.ready);

        // Install sys.dic -> Japanese voice becomes ready.
        std::fs::write(ja_dir.join("sys.dic"), b"dic").unwrap();
        let ja_ready = inspect_local_tts_status(&models_dir, &ja_cfg);
        assert!(ja_ready.ready);
        assert!(ja_ready.ja_dict_installed);

        // Delete managed models and verify custom_model_dir enables offline readiness.
        let after_del_models =
            delete_local_tts_assets(&models_dir, &cfg, LocalTtsDeleteScope::Models).unwrap();
        assert!(!after_del_models.models_installed);
        assert!(!after_del_models.ready);

        let custom_dir = tmp.path().join("offline-import");
        std::fs::create_dir_all(&custom_dir).unwrap();
        std::fs::write(custom_dir.join("neutts-backbone-q4.gguf"), b"b").unwrap();
        std::fs::write(custom_dir.join("neucodec-decoder-q8.gguf"), b"d").unwrap();
        let custom_cfg = LocalTtsConfig {
            custom_model_dir: custom_dir.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let custom_status = inspect_local_tts_status(&models_dir, &custom_cfg);
        assert!(custom_status.ready);
        assert!(custom_status.using_custom_model_dir);

        // Delete all managed assets.
        let after_del_all =
            delete_local_tts_assets(&models_dir, &cfg, LocalTtsDeleteScope::All).unwrap();
        assert!(!after_del_all.runtime_installed);
        assert!(!after_del_all.ja_dict_installed);
        assert_eq!(after_del_all.disk_usage_bytes, 0);
    }

    #[test]
    fn redacts_hf_token_in_serialization_and_debug() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = db::open(&tmp.path().join("local_tts.db")).unwrap();
        let saved = save_local_tts_config(
            &conn,
            &LocalTtsConfigInput {
                voice: Some("amelia".to_string()),
                hf_token: Some("hf_super_secret_token_12345".to_string()),
                hf_endpoint: Some("http://127.0.0.1:8080/".to_string()),
                custom_model_dir: Some("/tmp/my-models".to_string()),
            },
        )
        .unwrap();

        assert!(saved.has_hf_token);
        assert_eq!(saved.voice, "amelia");
        assert_eq!(saved.hf_endpoint, "http://127.0.0.1:8080");
        assert_eq!(saved.custom_model_dir, "/tmp/my-models");

        // JSON serialization MUST NOT contain plaintext token.
        let json_str = serde_json::to_string(&saved).unwrap();
        assert!(!json_str.contains("hf_super_secret_token_12345"));
        assert!(json_str.contains("\"hasHfToken\":true"));

        // Debug output MUST NOT contain plaintext token.
        let debug_str = format!("{saved:?}");
        assert!(!debug_str.contains("hf_super_secret_token_12345"));
        assert!(debug_str.contains("<redacted>"));

        // Updating other fields with hf_token: None preserves saved token.
        let updated = save_local_tts_config(
            &conn,
            &LocalTtsConfigInput {
                voice: Some("oscar".to_string()),
                hf_token: None,
                hf_endpoint: None,
                custom_model_dir: None,
            },
        )
        .unwrap();
        assert!(updated.has_hf_token);
        assert_eq!(updated.voice, "oscar");

        // Explicitly passing Some("") clears the token.
        let cleared = save_local_tts_config(
            &conn,
            &LocalTtsConfigInput {
                voice: None,
                hf_token: Some(String::new()),
                hf_endpoint: None,
                custom_model_dir: None,
            },
        )
        .unwrap();
        assert!(!cleared.has_hf_token);
    }

    #[test]
    fn builds_zero_telemetry_neutts_command_and_hf_urls() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("neutts-data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let cmd = build_neutts_command(
            Path::new("/opt/neutts/neutts"),
            Path::new("/opt/neutts"),
            &data_dir,
            Path::new("/opt/models/neutts-backbone-q8_0.gguf"),
            Path::new("/opt/models/neutts-decoder-q8_0.gguf"),
            Some(Path::new("/opt/neutts/voices/wei.mtv")),
            "原子如此微小,以至于这句话末尾的句号处可以",
            "zh",
            "测试文本",
            Path::new("/tmp/out.wav"),
        );

        let envs: HashMap<String, String> = cmd
            .get_envs()
            .filter_map(|(k, v)| {
                Some((
                    k.to_string_lossy().into_owned(),
                    v?.to_string_lossy().into_owned(),
                ))
            })
            .collect();
        assert_eq!(envs.get("NEUTTS_TELEMETRY").map(String::as_str), Some("0"));
        assert_eq!(envs.get("DO_NOT_TRACK").map(String::as_str), Some("1"));

        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(!args.iter().any(|a| a.contains("show-telemetry")));
        assert!(!args.contains(&"--output".to_string()));
        assert!(!args.contains(&"--data-dir".to_string()));
        assert!(!args.contains(&"--ref-text".to_string()));

        assert!(args.contains(&"--backbone".to_string()));
        assert!(args.contains(&"--decoder".to_string()));
        assert!(args.contains(&"--out".to_string()));
        assert!(args.contains(&"--data".to_string()));
        assert!(args.contains(&"--voice".to_string()));
        assert!(args.contains(&"--voice-text".to_string()));
        assert!(args.windows(2).any(|w| w == ["--voice-lang", "zh"]));
        assert!(args.windows(2).any(|w| w == ["--lang", "zh"]));

        // Custom loopback / mirror endpoints are permitted without SSRF blocking.
        let url = build_hf_resolve_url(
            "http://192.168.1.50:8080/",
            NEUTTS_HF_REPO,
            NEUTTS_HF_COMMIT,
            NEUTTS_BACKBONE_FILE,
        );
        assert_eq!(
            url,
            format!(
                "http://192.168.1.50:8080/{NEUTTS_HF_REPO}/resolve/{NEUTTS_HF_COMMIT}/{NEUTTS_BACKBONE_FILE}"
            )
        );
    }

    #[test]
    fn find_neutts_binary_in_checks_custom_dir() {
        let managed = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        let custom_bin = custom.path().join(neutts_binary_name());
        std::fs::write(&custom_bin, b"fake-neutts").unwrap();

        let found = find_neutts_binary_in(managed.path(), Some(custom.path()));
        assert_eq!(found.as_deref(), Some(custom_bin.as_path()));
    }

    async fn read_http_request_head(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 512];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn extract_header(req_head: &str, name: &str) -> Option<String> {
        let target = format!("{}:", name.to_ascii_lowercase());
        for line in req_head.lines().skip(1) {
            let lower = line.to_ascii_lowercase();
            if lower.starts_with(&target) {
                return Some(line[target.len()..].trim().to_string());
            }
        }
        None
    }

    #[tokio::test]
    async fn download_local_tts_models_follows_cross_origin_302_and_strips_auth_on_cdn() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let backbone_bytes = b"FAKE-GGUF-BACKBONE-PAYLOAD-0123456789".to_vec();
        let decoder_bytes = b"FAKE-GGUF-DECODER-PAYLOAD-9876543210".to_vec();

        let tmp = tempfile::tempdir().unwrap();
        let tmp_backbone = tmp.path().join("tmp_backbone");
        let tmp_decoder = tmp.path().join("tmp_decoder");
        std::fs::write(&tmp_backbone, &backbone_bytes).unwrap();
        std::fs::write(&tmp_decoder, &decoder_bytes).unwrap();
        let backbone_sha = compute_file_sha256(&tmp_backbone).unwrap();
        let decoder_sha = compute_file_sha256(&tmp_decoder).unwrap();
        let sums_body = format!(
            "{backbone_sha}  {NEUTTS_BACKBONE_FILE}\n{decoder_sha}  {NEUTTS_DECODER_FILE}\n"
        );

        // Server 2: distinct-origin CDN server (different port) simulating cas-bridge.xethub.hf.co.
        let cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_port = cdn_listener.local_addr().unwrap().port();
        let cdn_auth_headers: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let cdn_auth_clone = Arc::clone(&cdn_auth_headers);
        let b_bytes = backbone_bytes.clone();
        let d_bytes = decoder_bytes.clone();
        let cdn_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = cdn_listener.accept().await.unwrap();
                let head = read_http_request_head(&mut sock).await;
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let auth = extract_header(&head, "authorization");
                cdn_auth_clone.lock().unwrap().push(auth);
                let body = if path.contains("backbone") {
                    &b_bytes
                } else {
                    &d_bytes
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(body).await.unwrap();
            }
        });

        // Server 1: HF hub server returning 200 for SHA256SUMS and 302 Found -> CDN for GGUF files.
        let hf_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hf_port = hf_listener.local_addr().unwrap().port();
        let hf_auth_headers: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let hf_auth_clone = Arc::clone(&hf_auth_headers);
        let hf_task = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut sock, _) = hf_listener.accept().await.unwrap();
                let head = read_http_request_head(&mut sock).await;
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let auth = extract_header(&head, "authorization");
                hf_auth_clone.lock().unwrap().push(auth);
                if path.ends_with(NEUTTS_SHA256SUMS_FILE) {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        sums_body.len(),
                        sums_body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if path.ends_with(NEUTTS_BACKBONE_FILE) {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{cdn_port}/cdn/backbone.gguf?sig=abc\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{cdn_port}/cdn/decoder.gguf?sig=def\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let client = build_local_tts_download_client("none");
        let models_dir = tmp.path().join("models");
        let cfg = LocalTtsConfig {
            hf_token: "hf_test_secret_token_302".to_string(),
            has_hf_token: true,
            hf_endpoint: format!("http://127.0.0.1:{hf_port}"),
            ..Default::default()
        };
        let cancel = CancelSignal::new();

        download_local_tts_models(&client, &models_dir, &cfg, &cancel, |_, _, _, _| {})
            .await
            .expect("302 redirect download should succeed");

        hf_task.await.unwrap();
        cdn_task.await.unwrap();

        // HF hub received Authorization on all 3 requests (SHA256SUMS + backbone + decoder).
        let hf_auths = hf_auth_headers.lock().unwrap();
        assert_eq!(hf_auths.len(), 3);
        for auth in hf_auths.iter() {
            assert_eq!(auth.as_deref(), Some("Bearer hf_test_secret_token_302"));
        }

        // Cross-origin CDN server MUST NOT receive Authorization header.
        let cdn_auths = cdn_auth_headers.lock().unwrap();
        assert_eq!(cdn_auths.len(), 2);
        for auth in cdn_auths.iter() {
            assert_eq!(
                auth.as_deref(),
                None,
                "Authorization must be stripped on cross-origin redirect"
            );
        }

        // Verify downloaded files on disk and SHA-256 match.
        let dest_dir = neutts_default_models_dir(&models_dir);
        assert_eq!(
            std::fs::read(dest_dir.join(NEUTTS_BACKBONE_FILE)).unwrap(),
            backbone_bytes
        );
        assert_eq!(
            std::fs::read(dest_dir.join(NEUTTS_DECODER_FILE)).unwrap(),
            decoder_bytes
        );
    }

    #[tokio::test]
    async fn download_file_streaming_preserves_auth_on_same_origin_redirect() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let auths: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let auths_clone = Arc::clone(&auths);
        let payload = b"SAME-ORIGIN-REDIRECT-OK";

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let head = read_http_request_head(&mut sock).await;
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                auths_clone
                    .lock()
                    .unwrap()
                    .push(extract_header(&head, "authorization"));
                if path == "/first" {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/second\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.write_all(payload).await.unwrap();
                }
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("out.bin");
        let client = build_local_tts_download_client("none");
        let cancel = CancelSignal::new();

        download_file_streaming(
            &client,
            &format!("http://127.0.0.1:{port}/first"),
            &dest,
            Some("hf_same_origin_tok"),
            &cancel,
            "test",
            |_, _, _, _| {},
        )
        .await
        .expect("same-origin redirect should succeed");

        server.await.unwrap();
        let recorded = auths.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].as_deref(), Some("Bearer hf_same_origin_tok"));
        assert_eq!(recorded[1].as_deref(), Some("Bearer hf_same_origin_tok"));
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
    }

    #[tokio::test]
    #[ignore = "live-network test against huggingface.co — run with --ignored --nocapture"]
    async fn live_hf_302_download_via_local_tts_client() {
        let url =
            "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz";
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("silero_vad.onnx.gz");
        let client = build_local_tts_download_client("none");
        let cancel = CancelSignal::new();

        download_file_streaming(
            &client,
            url,
            &dest,
            None,
            &cancel,
            "live-hf-302",
            |_, _, _, _| {},
        )
        .await
        .expect("live HF 302 -> CDN 200 download should succeed");

        let bytes = std::fs::read(&dest).unwrap();
        assert!(
            bytes.len() > 100_000,
            "unexpectedly small download: {}",
            bytes.len()
        );
        assert_eq!(&bytes[..2], &[0x1f, 0x8b], "expected valid gzip header");
        let digest = compute_file_sha256(&dest).unwrap();
        println!(
            "LIVE_HF_302_OK url={url} bytes={} sha256={digest}",
            bytes.len()
        );
    }
}
