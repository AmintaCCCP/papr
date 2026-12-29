//! Podcast audio speech-to-text (ASR) fallback for episodes without official
//! `<podcast:transcript>` tags.
//!
//! Design highlights (inspired by `joeseesun/subcast`):
//! - **Official transcript first**: [`decide_transcript_source`] always prefers
//!   `<podcast:transcript>` when present unless `force_asr` is explicitly set.
//! - **Local on-device default (audio stays local)**: Qwen3-ASR 0.6B GGUF
//!   (`cstr/qwen3-asr-0.6b-GGUF` / `qwen3-asr-0.6b-q8_0.gguf`) executed via the
//!   prebuilt **CrispASR** binary in an isolated subprocess with clean
//!   cancellation and temporary file cleanup.
//! - **Isolated audio decoding**: decodes MP3/M4A/AAC/OGG/WAV/FLAC to 16 kHz
//!   mono 16-bit PCM WAV via `symphonia` inside a `--asr-decode` worker
//!   subprocess (falling back to `ffmpeg` for HE-AAC or unsupported codecs).
//! - **Configurable Cloud ASR**: Doubao (豆包语音极速版), SiliconFlow (硅基流动),
//!   Groq, OpenAI, and Custom OpenAI-compatible endpoints with chunked uploads,
//!   retry backoff, cancellation, and sentence-level timestamp distribution.

use crate::ai::CancelSignal;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::models::PodcastTranscriptCue;
use crate::podcast;
use base64::Engine;
use rand::Rng;
use regex::Regex;
use reqwest::Client;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fmt;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[path = "podcast_asr_tinyasr.rs"]
pub mod tinyasr;

/// Target sample rate for all ASR engines (16 kHz mono 16-bit PCM WAV).
pub const ASR_SAMPLE_RATE: u32 = 16_000;

/// CLI flag handled by the desktop binary's `main()` to run isolated audio
/// decoding (`--asr-decode <input> <output_wav>`).
pub const ASR_DECODE_WORKER_FLAG: &str = "--asr-decode";

/// Default local Qwen3-ASR 0.6B GGUF model metadata.
pub const QWEN3_ASR_MODEL_ID: &str = "qwen3-asr-0.6b";
pub const QWEN3_ASR_REPO: &str = "cstr/qwen3-asr-0.6b-GGUF";
pub const QWEN3_ASR_FILE: &str = "qwen3-asr-0.6b-q8_0.gguf";
pub const QWEN3_ASR_SIZE_MB: u32 = 960;
const QWEN3_MIN_BYTES: u64 = 300 * 1_048_576;
/// Upper bound for the Qwen3-ASR GGUF download (expected size is ~960 MiB).
const QWEN3_MAX_BYTES: u64 = 1280 * 1_048_576;
/// Estimated CrispASR release archive size (~20 MiB) before response headers arrive.
const CRISPASR_ESTIMATED_BYTES: u64 = 20 * 1_048_576;
/// Estimated Qwen3-ASR 0.6B GGUF size (~960 MiB) before response headers arrive.
const QWEN3_ESTIMATED_BYTES: u64 = (QWEN3_ASR_SIZE_MB as u64) * 1_048_576;
/// Connect timeout for large ASR model / binary / audio downloads.
const ASR_DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Per-chunk read timeout in streaming downloads (triggers automatic retry + resume).
const ASR_DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// Timeout for receiving response headers on download GET / HEAD requests.
const ASR_DOWNLOAD_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Request timeout for cloud ASR transcription chunks.
const CLOUD_ASR_TIMEOUT: Duration = Duration::from_secs(180);
/// Maximum consecutive retry attempts per URL without forward progress.
const ASR_DOWNLOAD_MAX_ATTEMPTS: usize = 4;
/// Overall attempt cap per URL even when forward progress is made across disconnects.
const ASR_DOWNLOAD_MAX_TOTAL_ATTEMPTS: usize = ASR_DOWNLOAD_MAX_ATTEMPTS * 8;
/// Base delay for exponential retry backoff (1s -> 2s -> 4s).
const ASR_DOWNLOAD_BASE_BACKOFF: Duration = Duration::from_secs(1);
/// Minimum interval between progress event emissions.
const PROGRESS_THROTTLE_INTERVAL: Duration = Duration::from_millis(150);
/// Minimum byte delta between progress event emissions (256 KiB).
const PROGRESS_THROTTLE_BYTES: u64 = 256 * 1024;
/// Maximum encoded 16 kHz mono WAV chunk uploaded to a cloud ASR provider.
const MAX_CLOUD_CHUNK_BYTES: usize = 20 * 1024 * 1024;

/// Serializes binary/model installs so concurrent downloads cannot race.
static ASR_ASSET_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

/// CrispASR release version used for local Qwen3-ASR inference.
pub const CRISPASR_VERSION: &str = "v0.8.54";

/// Maximum episode audio download size (512 MiB) to guard disk usage.
const MAX_AUDIO_BYTES: u64 = 512 * 1024 * 1024;

// SQLite settings keys for ASR configuration.
pub const SETTING_ASR_MODE: &str = "podcast_asr_mode";
pub const SETTING_ASR_LOCAL_ENGINE: &str = "podcast_asr_local_engine";
pub const SETTING_ASR_LANGUAGE: &str = "podcast_asr_language";
pub const SETTING_ASR_CLOUD_PROVIDER: &str = "podcast_asr_cloud_provider";
pub const SETTING_ASR_CLOUD_BASE_URL: &str = "podcast_asr_cloud_base_url";
pub const SETTING_ASR_CLOUD_MODEL: &str = "podcast_asr_cloud_model";
const SETTING_ASR_KEY_PREFIX: &str = "podcast_asr_api_key_";
const SETTING_ASR_LEGACY_KEY: &str = "podcast_asr_cloud_api_key";

static RE_CRISPASR_PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"progress\s*=\s*(\d+)%").expect("CrispASR progress regex is valid")
});

/// Guard that removes a temporary file or directory when dropped.
pub struct TempPathGuard {
    path: PathBuf,
    is_dir: bool,
}

impl TempPathGuard {
    pub fn file(path: PathBuf) -> Self {
        Self {
            path,
            is_dir: false,
        }
    }

    pub fn dir(path: PathBuf) -> Self {
        Self { path, is_dir: true }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if self.is_dir {
            let _ = std::fs::remove_dir_all(&self.path);
        } else {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

// ─────────────────────────── Presets & Settings ───────────────────────────

/// Static metadata for a built-in Cloud ASR provider preset.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAsrPreset {
    pub id: &'static str,
    pub protocol: &'static str,
    pub base_url: &'static str,
    pub default_model: &'static str,
    pub models: &'static [&'static str],
    pub chunk_secs: f64,
    pub needs_key: bool,
}

pub const CLOUD_ASR_PRESETS: &[CloudAsrPreset] = &[
    CloudAsrPreset {
        id: "doubao",
        protocol: "doubao",
        base_url: "https://openspeech.bytedance.com/api/v3",
        default_model: "bigmodel",
        models: &["bigmodel"],
        chunk_secs: 300.0,
        needs_key: true,
    },
    CloudAsrPreset {
        id: "siliconflow",
        protocol: "openai",
        base_url: "https://api.siliconflow.cn/v1",
        default_model: "Qwen/Qwen3-ASR-1.7B",
        models: &["Qwen/Qwen3-ASR-1.7B", "FunAudioLLM/SenseVoiceSmall"],
        chunk_secs: 20.0,
        needs_key: true,
    },
    CloudAsrPreset {
        id: "groq",
        protocol: "openai",
        base_url: "https://api.groq.com/openai/v1",
        default_model: "whisper-large-v3-turbo",
        models: &["whisper-large-v3-turbo", "whisper-large-v3"],
        chunk_secs: 600.0,
        needs_key: true,
    },
    CloudAsrPreset {
        id: "openai",
        protocol: "openai",
        base_url: "https://api.openai.com/v1",
        default_model: "gpt-4o-mini-transcribe",
        models: &["gpt-4o-mini-transcribe", "whisper-1", "gpt-4o-transcribe"],
        chunk_secs: 600.0,
        needs_key: true,
    },
    CloudAsrPreset {
        id: "custom",
        protocol: "openai",
        base_url: "",
        default_model: "",
        models: &[],
        chunk_secs: 300.0,
        needs_key: false,
    },
];

pub fn cloud_asr_preset(id: &str) -> &'static CloudAsrPreset {
    CLOUD_ASR_PRESETS
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(id))
        .unwrap_or(&CLOUD_ASR_PRESETS[0])
}

/// Maximum number of concurrent cloud ASR chunk uploads for a provider preset.
///
/// SiliconFlow uses 20 s chunks (up to 180 chunks per hour), so allowing 4
/// concurrent uploads materially cuts end-to-end latency without overwhelming
/// rate limits or WAV memory; larger-chunk providers stay capped at 3.
pub fn cloud_asr_max_concurrency(preset: &CloudAsrPreset) -> usize {
    if preset.id.eq_ignore_ascii_case("siliconflow") {
        4
    } else {
        3
    }
}

fn default_local_engine() -> String {
    "qwen3".to_string()
}

/// Persisted ASR configuration read from SQLite `settings`.
///
/// Implements a custom [`fmt::Debug`] that redacts `api_key` so secrets are
/// never accidentally logged.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PodcastAsrConfig {
    /// `"local"` (default) or `"cloud"`.
    pub mode: String,
    /// Local engine: `"qwen3"` (default) or `"tinyasr"`.
    #[serde(default = "default_local_engine")]
    pub local_engine: String,
    /// Language hint: `"auto"`, `"zh"`, `"en"`, `"ja"`, etc.
    pub language: String,
    /// `"doubao"` | `"siliconflow"` | `"groq"` | `"openai"` | `"custom"`.
    pub cloud_provider: String,
    pub cloud_base_url: String,
    pub cloud_model: String,
    /// Write-only secret: never serialized back to the frontend.
    #[serde(skip_serializing, default)]
    pub cloud_api_key: String,
    /// True when the active cloud provider has a non-empty API key saved.
    pub has_cloud_api_key: bool,
}

impl fmt::Debug for PodcastAsrConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PodcastAsrConfig")
            .field("mode", &self.mode)
            .field("local_engine", &self.local_engine)
            .field("language", &self.language)
            .field("cloud_provider", &self.cloud_provider)
            .field("cloud_base_url", &self.cloud_base_url)
            .field("cloud_model", &self.cloud_model)
            .field(
                "cloud_api_key",
                &if self.cloud_api_key.is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .field("has_cloud_api_key", &self.has_cloud_api_key)
            .finish()
    }
}

impl Default for PodcastAsrConfig {
    fn default() -> Self {
        let preset = cloud_asr_preset("doubao");
        Self {
            mode: "local".to_string(),
            local_engine: default_local_engine(),
            language: "auto".to_string(),
            cloud_provider: preset.id.to_string(),
            cloud_base_url: preset.base_url.to_string(),
            cloud_model: preset.default_model.to_string(),
            cloud_api_key: String::new(),
            has_cloud_api_key: false,
        }
    }
}

/// Update payload from Settings UI to persist ASR configuration.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastAsrConfigInput {
    pub mode: String,
    /// Optional local engine override (`"qwen3"` | `"tinyasr"`). When `None`,
    /// preserves the previously saved engine for backwards compatibility.
    #[serde(default)]
    pub local_engine: Option<String>,
    pub language: String,
    pub cloud_provider: String,
    pub cloud_base_url: String,
    pub cloud_model: String,
    /// When `Some`, updates the stored key for `cloud_provider` (empty string
    /// clears it). When `None`, leaves the stored key unchanged.
    #[serde(default)]
    pub cloud_api_key: Option<String>,
}

fn provider_key_setting(provider: &str) -> String {
    let clean: String = provider
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let suffix = if clean.is_empty() {
        "custom".to_string()
    } else {
        clean
    };
    format!("{SETTING_ASR_KEY_PREFIX}{suffix}")
}

/// Load ASR configuration from SQLite `settings`.
pub fn load_asr_config(conn: &Connection) -> PodcastAsrConfig {
    let read = |key: &str| db::get_setting(conn, key).ok().flatten();
    let mode = match read(SETTING_ASR_MODE).as_deref() {
        Some("cloud") => "cloud".to_string(),
        _ => "local".to_string(),
    };
    let local_engine = match read(SETTING_ASR_LOCAL_ENGINE).as_deref() {
        Some(v) if v.trim().eq_ignore_ascii_case("tinyasr") => "tinyasr".to_string(),
        _ => "qwen3".to_string(),
    };
    let language = read(SETTING_ASR_LANGUAGE)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "auto".to_string());
    let raw_provider = read(SETTING_ASR_CLOUD_PROVIDER).unwrap_or_else(|| "doubao".to_string());
    let preset = cloud_asr_preset(&raw_provider);
    let cloud_provider = preset.id.to_string();

    let cloud_base_url = read(SETTING_ASR_CLOUD_BASE_URL)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() || cloud_provider == "custom")
        .unwrap_or_else(|| preset.base_url.to_string());
    let cloud_model = read(SETTING_ASR_CLOUD_MODEL)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() || cloud_provider == "custom")
        .unwrap_or_else(|| preset.default_model.to_string());

    // An explicitly stored empty per-provider key must not resurrect the legacy
    // shared key after the user clears it.
    let cloud_api_key = read(&provider_key_setting(&cloud_provider))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| {
            read(SETTING_ASR_LEGACY_KEY)
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        });
    let has_cloud_api_key = !cloud_api_key.is_empty();

    PodcastAsrConfig {
        mode,
        local_engine,
        language,
        cloud_provider,
        cloud_base_url,
        cloud_model,
        cloud_api_key,
        has_cloud_api_key,
    }
}

/// Persist ASR configuration into SQLite `settings`.
pub fn save_asr_config(
    conn: &Connection,
    input: &PodcastAsrConfigInput,
) -> AppResult<PodcastAsrConfig> {
    let mode = if input.mode.eq_ignore_ascii_case("cloud") {
        "cloud"
    } else {
        "local"
    };
    let language = {
        let trimmed = input.language.trim();
        if trimmed.is_empty() {
            "auto"
        } else {
            trimmed
        }
    };
    let preset = cloud_asr_preset(&input.cloud_provider);
    let base_url = input.cloud_base_url.trim();
    let model = input.cloud_model.trim();

    db::set_setting(conn, SETTING_ASR_MODE, mode)?;
    if let Some(ref engine) = input.local_engine {
        let normalized_engine = if engine.trim().eq_ignore_ascii_case("tinyasr") {
            "tinyasr"
        } else {
            "qwen3"
        };
        db::set_setting(conn, SETTING_ASR_LOCAL_ENGINE, normalized_engine)?;
    }
    db::set_setting(conn, SETTING_ASR_LANGUAGE, language)?;
    db::set_setting(conn, SETTING_ASR_CLOUD_PROVIDER, preset.id)?;
    db::set_setting(
        conn,
        SETTING_ASR_CLOUD_BASE_URL,
        if base_url.is_empty() && preset.id != "custom" {
            preset.base_url
        } else {
            base_url
        },
    )?;
    db::set_setting(
        conn,
        SETTING_ASR_CLOUD_MODEL,
        if model.is_empty() && preset.id != "custom" {
            preset.default_model
        } else {
            model
        },
    )?;
    if let Some(ref key) = input.cloud_api_key {
        let key_setting = provider_key_setting(preset.id);
        db::set_setting(conn, &key_setting, key.trim())?;
    }
    Ok(load_asr_config(conn))
}

/// Status of the local Qwen3-ASR 0.6B model, CrispASR runtime binary, and active local engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastAsrStatus {
    pub model_id: String,
    pub model_file: String,
    pub model_installed: bool,
    pub model_size_bytes: u64,
    pub model_expected_mb: u32,
    pub binary_installed: bool,
    pub platform_supported: bool,
    pub ffmpeg_available: bool,
    /// Active local ASR engine persisted in settings (`"qwen3"` or `"tinyasr"`).
    #[serde(default = "default_local_engine")]
    pub active_local_engine: String,
    /// Whether embedded TinyASR has Silero VAD and a language pack matching the active language.
    #[serde(default)]
    pub tinyasr_ready: bool,
}

/// Live progress event emitted during model/binary downloads and episode ASR.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastAsrProgressEvent {
    pub run_id: String,
    /// `"downloading_binary"` | `"downloading_model"` | `"downloading_audio"`
    /// | `"decoding"` | `"transcribing"` | `"completed"` | `"error"` | `"cancelled"`.
    pub stage: String,
    /// Normalized progress `0.0..=1.0` for the current stage.
    pub progress: f64,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub elapsed_secs: f64,
    pub message: Option<String>,
}

// ─────────────────────── Official Transcript Priority ───────────────────────

/// Decision for how to obtain a podcast episode's transcript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscriptSourceDecision {
    Official {
        url: String,
        mime_type: Option<String>,
    },
    Asr {
        audio_url: String,
    },
}

/// Always prefer an official `<podcast:transcript>` when present unless the
/// caller explicitly sets `force_asr = true`.
pub fn decide_transcript_source(
    transcript_url: Option<&str>,
    transcript_type: Option<&str>,
    audio_url: Option<&str>,
    force_asr: bool,
) -> AppResult<TranscriptSourceDecision> {
    if !force_asr {
        if let Some(url) = transcript_url.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(TranscriptSourceDecision::Official {
                url: url.to_string(),
                mime_type: transcript_type
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            });
        }
    }
    if let Some(url) = audio_url.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(TranscriptSourceDecision::Asr {
            audio_url: url.to_string(),
        });
    }
    Err(AppError::code("podcastNoAudio"))
}

// ─────────────────────── Paths, URLs & Validation ───────────────────────

/// Root directory for ASR assets inside Papr's models directory (`<models_dir>/asr`).
pub fn asr_root_dir(models_dir: &Path) -> PathBuf {
    models_dir.join("asr")
}

/// Path to the Qwen3-ASR 0.6B GGUF file.
pub fn local_model_path(models_dir: &Path) -> PathBuf {
    asr_root_dir(models_dir).join(QWEN3_ASR_FILE)
}

/// Directory containing the extracted CrispASR binary for [`CRISPASR_VERSION`].
pub fn crispasr_install_dir(models_dir: &Path) -> PathBuf {
    asr_root_dir(models_dir)
        .join("bin")
        .join(format!("crispasr-{CRISPASR_VERSION}"))
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Return the GitHub release archive name for CrispASR on a given OS/arch pair.
pub fn crispasr_asset_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("crispasr-macos-arm64.tar.gz"),
        ("macos", "x86_64") => Some("crispasr-macos-x86_64.tar.gz"),
        ("windows", "x86_64") => Some("crispasr-windows-x86_64-cpu.zip"),
        ("linux", "aarch64") => Some("crispasr-linux-arm64.tar.gz"),
        ("linux", "x86_64") => Some("crispasr-linux-x86_64.tar.gz"),
        _ => None,
    }
}

/// Release archive name for the current build target.
pub fn crispasr_asset() -> Option<&'static str> {
    crispasr_asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// GitHub Release download URL for the CrispASR archive.
pub fn crispasr_download_url(asset: &str) -> String {
    format!("https://github.com/CrispStrobe/CrispASR/releases/download/{CRISPASR_VERSION}/{asset}")
}

/// Build the ordered Qwen3-ASR 0.6B GGUF download URLs (`hf-mirror.com` first
/// by default, falling back to `huggingface.co`).
pub fn model_download_urls(mirror_first: bool) -> [String; 2] {
    let hosts = if mirror_first {
        ["hf-mirror.com", "huggingface.co"]
    } else {
        ["huggingface.co", "hf-mirror.com"]
    };
    [
        format!(
            "https://{}/{QWEN3_ASR_REPO}/resolve/main/{QWEN3_ASR_FILE}",
            hosts[0]
        ),
        format!(
            "https://{}/{QWEN3_ASR_REPO}/resolve/main/{QWEN3_ASR_FILE}",
            hosts[1]
        ),
    ]
}

/// Validate a GGUF file by checking its `GGUF` magic header, supported format
/// version (1–3), and minimum byte size.
pub fn is_valid_gguf_file(path: &Path, min_bytes: u64) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() < min_bytes || meta.len() < 8 {
        return false;
    }
    let mut header = [0u8; 8];
    if std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_err()
        || &header[0..4] != b"GGUF"
    {
        return false;
    }
    let version = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    matches!(version, 1..=3)
}

fn find_file_recursive(dir: &Path, target_name: &str) -> Option<PathBuf> {
    let rd = std::fs::read_dir(dir).ok()?;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Some(found) = find_file_recursive(&p, target_name) {
                return Some(found);
            }
        } else if p.file_name().is_some_and(|n| n == target_name) {
            return Some(p);
        }
    }
    None
}

/// Locate the installed CrispASR executable if present and non-empty.
pub fn find_crispasr(models_dir: &Path) -> Option<PathBuf> {
    let dir = crispasr_install_dir(models_dir);
    let bin = find_file_recursive(&dir, &exe_name("crispasr"))?;
    let meta = std::fs::metadata(&bin).ok()?;
    (meta.is_file() && meta.len() > 0).then_some(bin)
}

/// Locate `ffmpeg` on `PATH` (or common macOS/Linux package manager locations).
pub fn find_ffmpeg() -> Option<PathBuf> {
    let name = exe_name("ffmpeg");
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(&name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        let cand = Path::new(extra).join(&name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// Inspect local Qwen3-ASR 0.6B model & CrispASR binary install status.
pub fn inspect_asr_status(models_dir: &Path) -> PodcastAsrStatus {
    inspect_asr_status_for_config(models_dir, &PodcastAsrConfig::default())
}

/// Inspect local ASR install status taking the persisted [`PodcastAsrConfig`]
/// into account (reporting `active_local_engine` and `tinyasr_ready`).
pub fn inspect_asr_status_for_config(
    models_dir: &Path,
    cfg: &PodcastAsrConfig,
) -> PodcastAsrStatus {
    let model_path = local_model_path(models_dir);
    let model_installed = is_valid_gguf_file(&model_path, QWEN3_MIN_BYTES);
    let model_size_bytes = if model_installed {
        std::fs::metadata(&model_path).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    let binary_installed = find_crispasr(models_dir).is_some();
    let active_local_engine = if cfg.local_engine.trim().eq_ignore_ascii_case("tinyasr") {
        "tinyasr".to_string()
    } else {
        "qwen3".to_string()
    };
    let tinyasr_ready = tinyasr::has_vad_model(models_dir)
        && tinyasr::has_language_model_for(models_dir, &cfg.language);
    PodcastAsrStatus {
        model_id: QWEN3_ASR_MODEL_ID.to_string(),
        model_file: QWEN3_ASR_FILE.to_string(),
        model_installed,
        model_size_bytes,
        model_expected_mb: QWEN3_ASR_SIZE_MB,
        binary_installed,
        platform_supported: crispasr_asset().is_some(),
        ffmpeg_available: find_ffmpeg().is_some(),
        active_local_engine,
        tinyasr_ready,
    }
}

/// Delete cached local Qwen3-ASR model and CrispASR binary files.
pub fn delete_local_asr_assets(models_dir: &Path) -> AppResult<PodcastAsrStatus> {
    let model_path = local_model_path(models_dir);
    if model_path.exists() {
        std::fs::remove_file(&model_path)
            .map_err(|e| AppError::other(format!("delete ASR model: {e}")))?;
    }
    let part_path = part_path_for(&model_path);
    if part_path.exists() {
        let _ = std::fs::remove_file(&part_path);
    }
    let bin_dir = asr_root_dir(models_dir).join("bin");
    if bin_dir.exists() {
        let _ = std::fs::remove_dir_all(&bin_dir);
    }
    Ok(inspect_asr_status(models_dir))
}

// ─────────────────────── Streaming Downloads ───────────────────────

/// Build a dedicated HTTP client for large binary/model/audio downloads and ASR calls:
/// - Disables transparent gzip/brotli decompression so `Content-Length` and
///   HTTP `Range` byte offsets are exact and binary streams never fail
///   decompression mid-transfer.
/// - Uses a connect timeout without a short client-wide read/total timeout;
///   download requests enforce their own per-request and per-chunk timeouts so
///   slow cloud ASR calls keep their full 180s request timeout.
/// - Honours Papr's `net_proxy` setting (`"system"`, `"none"`, or proxy URL).
pub fn build_asr_download_client(proxy: &str) -> Client {
    let mut builder = Client::builder()
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::none())
        .no_gzip()
        .no_brotli()
        .connect_timeout(ASR_DOWNLOAD_CONNECT_TIMEOUT);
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
        .expect("failed to build ASR download client")
}

/// Build the dedicated ASR download client using the persisted `net_proxy` setting.
pub fn build_asr_download_client_from_settings(conn: &Connection) -> Client {
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_asr_download_client(&proxy)
}

/// Return the temporary `.part` path alongside `dest` (e.g. `model.gguf.part`).
pub fn part_path_for(dest: &Path) -> PathBuf {
    let mut os = dest.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

/// Parse an HTTP `Content-Range` header (`bytes <start>-<end>/<total>` or
/// `bytes <start>-<end>/*`). Returns `(start, end, total)`.
fn parse_content_range(value: &str) -> Option<(u64, u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = if total_part.trim() == "*" {
        None
    } else {
        Some(total_part.trim().parse::<u64>().ok()?)
    };
    Some((start, end, total))
}

/// Parse the total length from an HTTP 416 `Content-Range: bytes */<total>` header.
fn parse_unsatisfiable_content_range(value: &str) -> Option<u64> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    if range_part.trim() != "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

/// Maximum number of manual HTTP redirects followed per ASR download/probe.
const ASR_DOWNLOAD_MAX_REDIRECTS: usize = 10;

/// Tunable download options (defaults used in production; fast values in tests).
#[derive(Debug, Clone, Copy)]
struct DownloadOptions {
    max_bytes: Option<u64>,
    max_attempts: usize,
    max_total_attempts: usize,
    base_backoff: Duration,
    request_timeout: Duration,
    chunk_read_timeout: Duration,
    #[cfg(test)]
    allow_loopback: bool,
}

impl Default for DownloadOptions {
    fn default() -> Self {
        Self {
            max_bytes: None,
            max_attempts: ASR_DOWNLOAD_MAX_ATTEMPTS,
            max_total_attempts: ASR_DOWNLOAD_MAX_TOTAL_ATTEMPTS,
            base_backoff: ASR_DOWNLOAD_BASE_BACKOFF,
            request_timeout: ASR_DOWNLOAD_REQUEST_TIMEOUT,
            chunk_read_timeout: ASR_DOWNLOAD_READ_TIMEOUT,
            #[cfg(test)]
            allow_loopback: false,
        }
    }
}

fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    status.is_server_error()
        || status == reqwest::StatusCode::REQUEST_TIMEOUT
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// Send an HTTP GET or HEAD request while manually following up to
/// [`ASR_DOWNLOAD_MAX_REDIRECTS`] redirects. In production (and by default in
/// tests), every hop is validated and DNS-pinned via
/// [`crate::net_guard::validate_and_resolve_public_url`] with `.no_proxy()`
/// and `Policy::none()`.
async fn send_asr_validated_request(
    client: &Client,
    method: reqwest::Method,
    url: &str,
    range_header: Option<&str>,
    allow_loopback: bool,
) -> Result<reqwest::Response, String> {
    if !allow_loopback {
        crate::net_guard::validate_public_url(url).map_err(|e| e.to_string())?;
    }
    let mut current_url = url.to_string();
    for _hop in 0..=ASR_DOWNLOAD_MAX_REDIRECTS {
        let (parsed, resp) = if allow_loopback {
            let parsed = url::Url::parse(&current_url).map_err(|e| format!("invalid url: {e}"))?;
            let mut req = client
                .request(method.clone(), parsed.as_str())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = range_header {
                req = req.header(reqwest::header::RANGE, range);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("download request: {e}"))?;
            (parsed, resp)
        } else {
            let (parsed, host, addrs) =
                crate::net_guard::validate_and_resolve_public_url(&current_url)
                    .await
                    .map_err(|e| e.to_string())?;
            let hop_client = Client::builder()
                .use_rustls_tls()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .no_gzip()
                .no_brotli()
                .connect_timeout(ASR_DOWNLOAD_CONNECT_TIMEOUT)
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|e| format!("asr pinned client: {e}"))?;
            let mut req = hop_client
                .request(method.clone(), parsed.as_str())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = range_header {
                req = req.header(reqwest::header::RANGE, range);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("download request: {e}"))?;
            (parsed, resp)
        };

        if crate::ingestion::fetch::is_redirect_status(resp.status()) {
            let loc = crate::ingestion::fetch::extract_redirect_location(resp.headers())
                .ok_or_else(|| "redirect missing Location header".to_string())?;
            let next = parsed
                .join(loc)
                .map_err(|_| "invalid redirect URL".to_string())?;
            if !allow_loopback {
                crate::net_guard::validate_public_url(next.as_str()).map_err(|e| e.to_string())?;
            }
            current_url = next.to_string();
            continue;
        }
        return Ok(resp);
    }
    Err("download request: too many redirects".to_string())
}

async fn probe_remote_content_length(
    client: &Client,
    url: &str,
    request_timeout: Duration,
    allow_loopback: bool,
    cancel: &CancelSignal,
) -> Option<u64> {
    let resp = tokio::select! {
        r = tokio::time::timeout(
            request_timeout,
            send_asr_validated_request(client, reqwest::Method::HEAD, url, None, allow_loopback),
        ) => r.ok()?.ok()?,
        _ = cancel.cancelled() => return None,
    };
    if !resp.status().is_success() {
        return None;
    }
    resp.content_length().filter(|&n| n > 0)
}

async fn download_file_resumable(
    client: &Client,
    url: &str,
    dest: &Path,
    opts: DownloadOptions,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<()> {
    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }
    #[cfg(test)]
    let allow_loopback = opts.allow_loopback;
    #[cfg(not(test))]
    let allow_loopback = false;

    if !allow_loopback {
        crate::net_guard::validate_public_url(url)?;
    }

    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| AppError::other(format!("create download dir: {e}")))?;
    }
    let part = part_path_for(dest);
    let max_consecutive_failures = opts.max_attempts.max(1);
    let max_total_attempts = opts.max_total_attempts.max(max_consecutive_failures);
    let mut consecutive_failures = 0usize;
    let mut total_attempts = 0usize;
    let mut clean_resets_used = 0usize;

    loop {
        if cancel.is_cancelled() {
            return Err(AppError::code("asrCancelled"));
        }

        let mut existing_len = tokio::fs::metadata(&part)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        if let Some(limit) = opts.max_bytes {
            if existing_len > limit {
                let _ = tokio::fs::remove_file(&part).await;
                existing_len = 0;
            }
        }

        let range_val = (existing_len > 0).then(|| format!("bytes={existing_len}-"));

        let resp_res = tokio::select! {
            r = tokio::time::timeout(
                opts.request_timeout,
                send_asr_validated_request(
                    client,
                    reqwest::Method::GET,
                    url,
                    range_val.as_deref(),
                    allow_loopback,
                ),
            ) => match r {
                Ok(Ok(resp)) => Ok(resp),
                Ok(Err(e)) => Err(e),
                Err(_) => Err("download request: response timed out".to_string()),
            },
            _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
        };

        let mut resp = match resp_res {
            Ok(r) => r,
            Err(last_err) => {
                // SSRF / URL policy rejections are non-retryable — fail fast.
                if last_err.contains("blocked")
                    || last_err.contains("Unsupported URL scheme")
                    || last_err.contains("Invalid URL")
                {
                    return Err(AppError::other(last_err));
                }
                consecutive_failures += 1;
                total_attempts += 1;
                if consecutive_failures >= max_consecutive_failures
                    || total_attempts >= max_total_attempts
                {
                    return Err(AppError::other(last_err));
                }
                let backoff = opts
                    .base_backoff
                    .saturating_mul(1u32 << (consecutive_failures - 1).min(4));
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => continue,
                    _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
                }
            }
        };

        let status = resp.status();
        let mut expected_range_end: Option<u64> = None;
        let (mut file, mut downloaded, expected_total) =
            if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && existing_len > 0 {
                let header_total = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_unsatisfiable_content_range);
                let remote_total = match header_total {
                    Some(total) => Some(total),
                    None => {
                        probe_remote_content_length(
                            client,
                            url,
                            opts.request_timeout,
                            allow_loopback,
                            cancel,
                        )
                        .await
                    }
                };
                if cancel.is_cancelled() {
                    return Err(AppError::code("asrCancelled"));
                }
                if remote_total == Some(existing_len)
                    && opts.max_bytes.is_none_or(|limit| existing_len <= limit)
                {
                    on_progress(existing_len, Some(existing_len));
                    tokio::fs::rename(&part, dest)
                        .await
                        .map_err(|e| AppError::other(format!("commit download: {e}")))?;
                    return Ok(());
                }
                // Local .part does not match remote size: truncate and restart cleanly from 0.
                let _ = tokio::fs::remove_file(&part).await;
                clean_resets_used += 1;
                if clean_resets_used <= 2 {
                    continue;
                }
                return Err(AppError::other(format!("download failed: HTTP {status}")));
            } else if status == reqwest::StatusCode::PARTIAL_CONTENT && existing_len > 0 {
                let parsed = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range);
                let Some((start, end, range_total)) = parsed else {
                    // Missing/invalid Content-Range on 206: truncate and restart from 0.
                    let _ = tokio::fs::remove_file(&part).await;
                    clean_resets_used += 1;
                    if clean_resets_used <= 2 {
                        continue;
                    }
                    return Err(AppError::other(
                        "download failed: 206 response missing valid Content-Range",
                    ));
                };
                if start != existing_len {
                    let _ = tokio::fs::remove_file(&part).await;
                    clean_resets_used += 1;
                    if clean_resets_used <= 2 {
                        continue;
                    }
                    return Err(AppError::other(format!(
                        "download failed: Content-Range offset {start} != {existing_len}"
                    )));
                }
                let total = range_total.or_else(|| {
                    resp.content_length()
                        .map(|cl| existing_len.saturating_add(cl))
                });
                if let (Some(limit), Some(len)) = (opts.max_bytes, total) {
                    if len > limit {
                        return Err(AppError::other(format!(
                            "file exceeds maximum allowed size ({len} > {limit} bytes)"
                        )));
                    }
                }
                expected_range_end = Some(end);
                let file = tokio::fs::OpenOptions::new()
                    .write(true)
                    .append(true)
                    .open(&part)
                    .await
                    .map_err(|e| AppError::other(format!("open partial file: {e}")))?;
                on_progress(existing_len, total);
                (file, existing_len, total)
            } else if status == reqwest::StatusCode::OK {
                let total = resp.content_length();
                if let (Some(limit), Some(len)) = (opts.max_bytes, total) {
                    if len > limit {
                        return Err(AppError::other(format!(
                            "file exceeds maximum allowed size ({len} > {limit} bytes)"
                        )));
                    }
                }
                // Server ignored Range (or fresh download): truncate .part to avoid corruption.
                let file = tokio::fs::File::create(&part)
                    .await
                    .map_err(|e| AppError::other(format!("create temp file: {e}")))?;
                on_progress(0, total);
                (file, 0u64, total)
            } else if is_retryable_status(status) {
                let last_err = format!("download failed: HTTP {status}");
                consecutive_failures += 1;
                total_attempts += 1;
                if consecutive_failures >= max_consecutive_failures
                    || total_attempts >= max_total_attempts
                {
                    return Err(AppError::other(last_err));
                }
                let backoff = opts
                    .base_backoff
                    .saturating_mul(1u32 << (consecutive_failures - 1).min(4));
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => continue,
                    _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
                }
            } else {
                return Err(AppError::other(format!("download failed: HTTP {status}")));
            };

        let mut stream_err: Option<String> = None;
        loop {
            if cancel.is_cancelled() {
                let _ = file.flush().await;
                return Err(AppError::code("asrCancelled"));
            }
            let next = tokio::select! {
                c = tokio::time::timeout(opts.chunk_read_timeout, resp.chunk()) => match c {
                    Ok(Ok(chunk)) => chunk,
                    Ok(Err(e)) => {
                        stream_err = Some(format!("download stream: {e}"));
                        break;
                    }
                    Err(_) => {
                        stream_err = Some("download stream: chunk read timed out".to_string());
                        break;
                    }
                },
                _ = cancel.cancelled() => {
                    let _ = file.flush().await;
                    return Err(AppError::code("asrCancelled"));
                }
            };
            let Some(chunk) = next else { break };
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if let Some(limit) = opts.max_bytes {
                if downloaded > limit {
                    let _ = file.flush().await;
                    drop(file);
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(AppError::other("download exceeded size limit"));
                }
            }
            file.write_all(&chunk)
                .await
                .map_err(|e| AppError::other(format!("write download: {e}")))?;
            on_progress(downloaded, expected_total);
        }

        file.flush()
            .await
            .map_err(|e| AppError::other(format!("flush download: {e}")))?;
        drop(file);

        let made_progress = downloaded > existing_len;

        if let Some(err_msg) = stream_err {
            total_attempts += 1;
            if made_progress {
                consecutive_failures = 0;
            } else {
                consecutive_failures += 1;
            }
            if consecutive_failures >= max_consecutive_failures
                || total_attempts >= max_total_attempts
            {
                return Err(AppError::other(err_msg));
            }
            let backoff = opts
                .base_backoff
                .saturating_mul(1u32 << consecutive_failures.saturating_sub(1).min(4));
            tokio::select! {
                _ = tokio::time::sleep(backoff) => continue,
                _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
            }
        }

        let required_total = expected_total.or(expected_range_end.map(|e| e.saturating_add(1)));
        if let Some(expected) = required_total {
            if downloaded < expected {
                // Premature EOF: preserve .part and retry from `downloaded`.
                let last_err =
                    format!("download stream ended early ({downloaded} / {expected} bytes)");
                total_attempts += 1;
                if made_progress {
                    consecutive_failures = 0;
                } else {
                    consecutive_failures += 1;
                }
                if consecutive_failures >= max_consecutive_failures
                    || total_attempts >= max_total_attempts
                {
                    return Err(AppError::other(last_err));
                }
                let backoff = opts
                    .base_backoff
                    .saturating_mul(1u32 << consecutive_failures.saturating_sub(1).min(4));
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => continue,
                    _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
                }
            }
            if downloaded > expected {
                let _ = tokio::fs::remove_file(&part).await;
                let last_err = format!("download size mismatch ({downloaded} > {expected} bytes)");
                consecutive_failures += 1;
                total_attempts += 1;
                if consecutive_failures >= max_consecutive_failures
                    || total_attempts >= max_total_attempts
                {
                    return Err(AppError::other(last_err));
                }
                continue;
            }
        }

        on_progress(downloaded, expected_total.or(Some(downloaded)));
        tokio::fs::rename(&part, dest)
            .await
            .map_err(|e| AppError::other(format!("commit download: {e}")))?;
        return Ok(());
    }
}

async fn download_file_streaming(
    client: &Client,
    url: &str,
    dest: &Path,
    max_bytes: Option<u64>,
    cancel: &CancelSignal,
    on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<()> {
    download_file_resumable(
        client,
        url,
        dest,
        DownloadOptions {
            max_bytes,
            ..DownloadOptions::default()
        },
        cancel,
        on_progress,
    )
    .await
}

/// Tracks aggregate, monotonic, throttled progress across one or more
/// sequential file downloads (e.g., CrispASR binary + Qwen3-ASR model).
pub struct DownloadProgressTracker {
    file_sizes: Vec<u64>,
    completed_bytes: u64,
    current_index: usize,
    high_water_ratio: f64,
    high_water_bytes: u64,
    last_emit_at: Option<Instant>,
    last_emit_bytes: u64,
    last_stage: String,
    throttle_interval: Duration,
    throttle_bytes: u64,
}

impl DownloadProgressTracker {
    pub fn new(estimated_file_sizes: Vec<u64>) -> Self {
        Self {
            file_sizes: estimated_file_sizes,
            completed_bytes: 0,
            current_index: 0,
            high_water_ratio: 0.0,
            high_water_bytes: 0,
            last_emit_at: None,
            last_emit_bytes: 0,
            last_stage: String::new(),
            throttle_interval: PROGRESS_THROTTLE_INTERVAL,
            throttle_bytes: PROGRESS_THROTTLE_BYTES,
        }
    }

    pub fn total_bytes(&self) -> u64 {
        self.file_sizes.iter().copied().sum()
    }

    /// Seed already-downloaded bytes from existing `.part` files before network
    /// requests start so the UI immediately reflects resumed progress.
    pub fn seed_resumed_bytes(&mut self, resumed_bytes: u64) {
        let total = self.total_bytes();
        if total == 0 || resumed_bytes == 0 {
            return;
        }
        let clamped = resumed_bytes.min(total);
        self.high_water_bytes = self.high_water_bytes.max(clamped);
        self.high_water_ratio = self
            .high_water_ratio
            .max((clamped as f64 / total as f64).clamp(0.0, 1.0));
    }

    /// Mark the current file as completed and advance to the next file slot.
    pub fn finish_current_file(&mut self, actual_size: u64) {
        if let Some(slot) = self.file_sizes.get_mut(self.current_index) {
            if actual_size > 0 {
                *slot = actual_size;
            }
            self.completed_bytes = self.completed_bytes.saturating_add(*slot);
        }
        self.current_index = self.current_index.saturating_add(1);
    }

    /// Record progress for the current file. Returns `Some((ratio, downloaded, total))`
    /// when an emission should be sent (monotonic + throttled).
    pub fn record(
        &mut self,
        stage: &str,
        current_file_downloaded: u64,
        current_file_total: Option<u64>,
        force: bool,
    ) -> Option<(f64, u64, u64)> {
        if let Some(t) = current_file_total.filter(|&t| t > 0) {
            if let Some(slot) = self.file_sizes.get_mut(self.current_index) {
                *slot = t;
            }
        }
        let known_total = self.total_bytes();
        let (ratio, bytes, total, is_complete) = if known_total == 0 {
            let raw_bytes = self.completed_bytes.saturating_add(current_file_downloaded);
            let bytes = raw_bytes.max(self.high_water_bytes);
            self.high_water_bytes = bytes;
            (0.0, bytes, 0, false)
        } else {
            let raw_bytes = self
                .completed_bytes
                .saturating_add(current_file_downloaded)
                .min(known_total);
            let raw_ratio = (raw_bytes as f64 / known_total as f64).clamp(0.0, 1.0);

            // Enforce monotonic progress within the session.
            let bytes = raw_bytes.max(self.high_water_bytes).min(known_total);
            let ratio = raw_ratio.max(self.high_water_ratio).clamp(0.0, 1.0);
            self.high_water_bytes = bytes;
            self.high_water_ratio = ratio;
            (ratio, bytes, known_total, ratio >= 1.0)
        };

        let now = Instant::now();
        let stage_changed = self.last_stage != stage;
        let is_first = self.last_emit_at.is_none();
        let time_elapsed = self
            .last_emit_at
            .is_none_or(|t| now.duration_since(t) >= self.throttle_interval);
        let bytes_delta = bytes.saturating_sub(self.last_emit_bytes) >= self.throttle_bytes;

        if force || is_first || stage_changed || is_complete || time_elapsed || bytes_delta {
            self.last_emit_at = Some(now);
            self.last_emit_bytes = bytes;
            self.last_stage = stage.to_string();
            Some((ratio, bytes, total))
        } else {
            None
        }
    }
}

fn is_safe_archive_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

fn write_extracted_file(mut reader: impl Read, out: &Path, mode: Option<u32>) -> AppResult<()> {
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::other(format!("create extract dir: {e}")))?;
    }
    let mut file = std::fs::File::create(out)
        .map_err(|e| AppError::other(format!("create extracted file: {e}")))?;
    std::io::copy(&mut reader, &mut file)
        .map_err(|e| AppError::other(format!("extract file: {e}")))?;
    file.flush()
        .map_err(|e| AppError::other(format!("flush extracted file: {e}")))?;
    #[cfg(not(unix))]
    let _ = mode;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(out, std::fs::Permissions::from_mode(mode & 0o777))
            .map_err(|e| AppError::other(format!("set extracted permissions: {e}")))?;
    }
    Ok(())
}

fn extract_zip_safely(file: std::fs::File, dest: &Path) -> AppResult<()> {
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::other(format!("open crispasr zip: {e}")))?;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| AppError::other(format!("read crispasr zip entry: {e}")))?;
        let rel = entry
            .enclosed_name()
            .map(|p| p.to_path_buf())
            .filter(|p| is_safe_archive_path(p))
            .ok_or_else(|| AppError::other("crispasr zip contains an unsafe path"))?;
        let mode = entry.unix_mode();
        if mode.is_some_and(|m| m & 0o170000 == 0o120000) {
            return Err(AppError::other("crispasr zip contains a symbolic link"));
        }
        let out = dest.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out)
                .map_err(|e| AppError::other(format!("create zip dir: {e}")))?;
        } else {
            write_extracted_file(&mut entry, &out, mode)?;
        }
    }
    Ok(())
}

fn extract_tar_gz_safely(file: std::fs::File, dest: &Path) -> AppResult<()> {
    let gz = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    let entries = archive
        .entries()
        .map_err(|e| AppError::other(format!("read crispasr tar.gz: {e}")))?;
    for entry in entries {
        let mut entry =
            entry.map_err(|e| AppError::other(format!("read crispasr tar.gz entry: {e}")))?;
        let entry_type = entry.header().entry_type();
        if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(AppError::other(
                "crispasr tar.gz contains a link or special file",
            ));
        }
        let rel = entry
            .path()
            .map_err(|e| AppError::other(format!("read crispasr tar.gz path: {e}")))?
            .into_owned();
        if !is_safe_archive_path(&rel) {
            return Err(AppError::other("crispasr tar.gz contains an unsafe path"));
        }
        let out = dest.join(rel);
        if entry_type.is_dir() {
            std::fs::create_dir_all(&out)
                .map_err(|e| AppError::other(format!("create tar dir: {e}")))?;
        } else {
            let mode = entry.header().mode().ok();
            write_extracted_file(&mut entry, &out, mode)?;
        }
    }
    Ok(())
}

/// Acquire the ASR asset lock while remaining responsive to cancellation.
async fn acquire_asset_lock(
    cancel: &CancelSignal,
) -> AppResult<tokio::sync::MutexGuard<'static, ()>> {
    let lock: &'static tokio::sync::Mutex<()> = &ASR_ASSET_LOCK;
    tokio::select! {
        guard = lock.lock() => Ok(guard),
        _ = cancel.cancelled() => Err(AppError::code("asrCancelled")),
    }
}

/// Ensure the CrispASR binary for this platform is installed under `models_dir/asr/bin`.
pub async fn ensure_crispasr_binary(
    client: &Client,
    models_dir: &Path,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<PathBuf> {
    if let Some(bin) = find_crispasr(models_dir) {
        return Ok(bin);
    }
    let _guard = acquire_asset_lock(cancel).await?;
    if let Some(bin) = find_crispasr(models_dir) {
        return Ok(bin);
    }
    let asset = crispasr_asset().ok_or_else(|| AppError::code("asrUnsupportedPlatform"))?;
    let archive_path = asr_root_dir(models_dir).join("bin").join(asset);
    let _archive_guard = TempPathGuard::file(archive_path.clone());
    let url = crispasr_download_url(asset);

    download_file_streaming(
        client,
        &url,
        &archive_path,
        Some(150 * 1024 * 1024),
        cancel,
        &mut on_progress,
    )
    .await?;

    let dest = crispasr_install_dir(models_dir);
    let bin_root = asr_root_dir(models_dir).join("bin");
    let archive_clone = archive_path.clone();
    let dest_clone = dest.clone();
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        std::fs::create_dir_all(&bin_root)
            .map_err(|e| AppError::other(format!("create crispasr bin root: {e}")))?;
        let temp_dir = bin_root.join(format!("extract-{}", generate_uuid_v4()));
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| AppError::other(format!("create crispasr temp dir: {e}")))?;
        let _temp_guard = TempPathGuard::dir(temp_dir.clone());
        let file = std::fs::File::open(&archive_clone)
            .map_err(|e| AppError::other(format!("open crispasr archive: {e}")))?;
        if archive_clone.extension().is_some_and(|e| e == "zip") {
            extract_zip_safely(file, &temp_dir)?;
        } else {
            extract_tar_gz_safely(file, &temp_dir)?;
        }
        let _staged = find_file_recursive(&temp_dir, &exe_name("crispasr"))
            .filter(|p| p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
            .ok_or_else(|| {
                AppError::coded_detail(
                    "asrBinaryInstallFailed",
                    "crispasr binary missing from extracted archive",
                )
            })?;
        if dest_clone.exists() {
            std::fs::remove_dir_all(&dest_clone)
                .map_err(|e| AppError::other(format!("clean crispasr dir: {e}")))?;
        }
        std::fs::rename(&temp_dir, &dest_clone)
            .map_err(|e| AppError::other(format!("install crispasr dir: {e}")))?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::other(format!("extract task: {e}")))??;

    let bin = find_crispasr(models_dir).ok_or_else(|| {
        AppError::coded_detail(
            "asrBinaryInstallFailed",
            "crispasr binary not found after extraction",
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| AppError::other(format!("chmod crispasr: {e}")))?;
    }
    Ok(bin)
}

/// Ensure the Qwen3-ASR 0.6B GGUF model is downloaded (trying `hf-mirror.com`
/// first, then falling back to `huggingface.co`) and validated.
pub async fn ensure_qwen3_model(
    client: &Client,
    models_dir: &Path,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<PathBuf> {
    let dest = local_model_path(models_dir);
    if is_valid_gguf_file(&dest, QWEN3_MIN_BYTES) {
        return Ok(dest);
    }
    let _guard = acquire_asset_lock(cancel).await?;
    if is_valid_gguf_file(&dest, QWEN3_MIN_BYTES) {
        return Ok(dest);
    }
    let urls = model_download_urls(true);
    let mut last_err = String::new();
    for url in &urls {
        if cancel.is_cancelled() {
            return Err(AppError::code("asrCancelled"));
        }
        match download_file_streaming(
            client,
            url,
            &dest,
            Some(QWEN3_MAX_BYTES),
            cancel,
            &mut on_progress,
        )
        .await
        {
            Ok(()) => {
                if is_valid_gguf_file(&dest, QWEN3_MIN_BYTES) {
                    return Ok(dest);
                }
                // Completed file failed GGUF validation: remove corrupt file and part.
                let _ = tokio::fs::remove_file(&dest).await;
                let _ = tokio::fs::remove_file(part_path_for(&dest)).await;
                last_err = "downloaded file failed GGUF validation".to_string();
            }
            Err(AppError::Coded("asrCancelled")) => return Err(AppError::code("asrCancelled")),
            Err(e) => {
                // Keep `.part` on disk so the fallback mirror or a future retry
                // can resume via HTTP `Range`.
                last_err = e.to_string();
            }
        }
    }
    Err(AppError::coded_detail("asrModelDownloadFailed", last_err))
}

/// Ensure both the CrispASR binary and Qwen3-ASR 0.6B GGUF model are installed,
/// emitting unified, aggregate, monotonic, and throttled progress updates
/// (`stage`, `ratio 0.0..=1.0`, `downloaded_bytes`, `total_bytes`).
pub async fn ensure_local_asr_assets(
    client: &Client,
    models_dir: &Path,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(&str, f64, u64, u64),
) -> AppResult<(PathBuf, PathBuf)> {
    let need_bin = find_crispasr(models_dir).is_none();
    let model_dest = local_model_path(models_dir);
    let need_model = !is_valid_gguf_file(&model_dest, QWEN3_MIN_BYTES);

    let mut file_sizes = Vec::new();
    let mut initial_resumed: u64 = 0;

    if need_bin {
        file_sizes.push(CRISPASR_ESTIMATED_BYTES);
        if let Some(asset) = crispasr_asset() {
            let archive_part = part_path_for(&asr_root_dir(models_dir).join("bin").join(asset));
            if let Ok(meta) = tokio::fs::metadata(&archive_part).await {
                initial_resumed = initial_resumed.saturating_add(meta.len());
            }
        }
    }
    if need_model {
        file_sizes.push(QWEN3_ESTIMATED_BYTES);
        let model_part = part_path_for(&model_dest);
        if let Ok(meta) = tokio::fs::metadata(&model_part).await {
            initial_resumed = initial_resumed.saturating_add(meta.len());
        }
    }

    let mut tracker = DownloadProgressTracker::new(file_sizes);
    if initial_resumed > 0 {
        tracker.seed_resumed_bytes(initial_resumed);
        let initial_stage = if need_bin {
            "downloading_binary"
        } else {
            "downloading_model"
        };
        if let Some((ratio, done, total)) = tracker.record(initial_stage, 0, None, true) {
            on_progress(initial_stage, ratio, done, total);
        }
    }

    let bin = if need_bin {
        let mut last_bin_size: u64 = 0;
        let path = ensure_crispasr_binary(client, models_dir, cancel, |done, total| {
            last_bin_size = total.unwrap_or(done).max(last_bin_size);
            if let Some((ratio, agg_done, agg_total)) =
                tracker.record("downloading_binary", done, total, false)
            {
                on_progress("downloading_binary", ratio, agg_done, agg_total);
            }
        })
        .await?;
        tracker.finish_current_file(last_bin_size);
        path
    } else {
        find_crispasr(models_dir).ok_or_else(|| {
            AppError::coded_detail("asrBinaryInstallFailed", "crispasr binary not found")
        })?
    };

    let model = if need_model {
        let mut last_model_size: u64 = 0;
        let path = ensure_qwen3_model(client, models_dir, cancel, |done, total| {
            last_model_size = total.unwrap_or(done).max(last_model_size);
            if let Some((ratio, agg_done, agg_total)) =
                tracker.record("downloading_model", done, total, false)
            {
                on_progress("downloading_model", ratio, agg_done, agg_total);
            }
        })
        .await?;
        let final_size = tokio::fs::metadata(&path)
            .await
            .map(|m| m.len())
            .unwrap_or(last_model_size);
        if let Some((ratio, agg_done, agg_total)) =
            tracker.record("downloading_model", final_size, Some(final_size), true)
        {
            on_progress("downloading_model", ratio, agg_done, agg_total);
        }
        tracker.finish_current_file(final_size);
        path
    } else {
        model_dest
    };

    Ok((bin, model))
}

// ─────────────────────── WAV & Audio Decoding ───────────────────────

/// Convert a normalized `f32` audio sample (`-1.0..=1.0`) to signed 16-bit PCM.
pub(crate) fn f32_to_pcm_i16(s: f32) -> i16 {
    (s.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16
}

/// Append a RIFF chunk (`id`, 32-bit little-endian byte length, `payload`, and
/// optional pad byte for odd-length payloads).
pub(crate) fn write_riff_chunk(buf: &mut Vec<u8>, id: [u8; 4], payload: &[u8]) {
    buf.extend_from_slice(&id);
    buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    buf.extend_from_slice(payload);
    if payload.len() % 2 == 1 {
        buf.push(0);
    }
}

/// Begin a mono 16-bit PCM RIFF WAVE buffer with `RIFF`, `WAVE`, `fmt `, and
/// the `data` chunk header written. Callers append `pcm_samples` little-endian
/// `i16` values (plus any trailing RIFF chunks) and finalize with
/// [`finish_riff_wav`].
pub(crate) fn start_mono_pcm16_wav(
    sample_rate: u32,
    pcm_samples: usize,
    extra_capacity: usize,
) -> Vec<u8> {
    let channels: u16 = 1;
    let bits_per_sample: u16 = 16;
    let block_align: u16 = channels * (bits_per_sample / 8);
    let byte_rate: u32 = sample_rate.saturating_mul(u32::from(block_align));
    let data_len = (pcm_samples.saturating_mul(2)) as u32;

    let mut wav = Vec::with_capacity(44 + data_len as usize + extra_capacity);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&0u32.to_le_bytes()); // patched by `finish_riff_wav`
    wav.extend_from_slice(b"WAVE");

    let mut fmt_payload = [0u8; 16];
    fmt_payload[0..2].copy_from_slice(&1u16.to_le_bytes()); // PCM
    fmt_payload[2..4].copy_from_slice(&channels.to_le_bytes());
    fmt_payload[4..8].copy_from_slice(&sample_rate.to_le_bytes());
    fmt_payload[8..12].copy_from_slice(&byte_rate.to_le_bytes());
    fmt_payload[12..14].copy_from_slice(&block_align.to_le_bytes());
    fmt_payload[14..16].copy_from_slice(&bits_per_sample.to_le_bytes());
    write_riff_chunk(&mut wav, *b"fmt ", &fmt_payload);

    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav
}

/// Patch the RIFF payload size field (`wav[4..8]`) after all chunks have been
/// appended to a buffer started with [`start_mono_pcm16_wav`].
pub(crate) fn finish_riff_wav(wav: &mut [u8]) {
    let body_len = wav.len().saturating_sub(8) as u32;
    wav[4..8].copy_from_slice(&body_len.to_le_bytes());
}

/// Encode 16 kHz mono `f32` samples (`-1.0..=1.0`) as a 16-bit PCM WAV byte
/// vector (44-byte RIFF/WAVE header).
pub fn encode_wav_16k_bytes(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let mut out = start_mono_pcm16_wav(sample_rate, samples.len(), 0);
    for &s in samples {
        out.extend_from_slice(&f32_to_pcm_i16(s).to_le_bytes());
    }
    finish_riff_wav(&mut out);
    out
}

/// Write 16 kHz mono `f32` samples as a 16-bit PCM WAV file.
pub fn write_wav_16k(path: &Path, samples: &[f32]) -> AppResult<()> {
    let mut f = std::io::BufWriter::new(
        std::fs::File::create(path).map_err(|e| AppError::other(format!("create wav: {e}")))?,
    );
    let bytes = encode_wav_16k_bytes(samples, ASR_SAMPLE_RATE);
    f.write_all(&bytes)
        .map_err(|e| AppError::other(format!("write wav: {e}")))?;
    f.flush()
        .map_err(|e| AppError::other(format!("flush wav: {e}")))?;
    Ok(())
}

/// Read a 16-bit PCM WAV file (written by [`write_wav_16k`] or `ffmpeg`) back
/// into normalized `f32` samples.
pub fn read_wav_16k(path: &Path) -> AppResult<Vec<f32>> {
    let bytes = std::fs::read(path).map_err(|e| AppError::other(format!("read wav: {e}")))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(AppError::coded_detail(
            "asrDecodeFailed",
            "invalid WAV header",
        ));
    }
    // Locate the `data` chunk (ffmpeg can emit optional LIST/INFO chunks before `data`).
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        pos += 8;
        if chunk_id == b"data" {
            let end = pos.saturating_add(chunk_len).min(bytes.len());
            let pcm = &bytes[pos..end];
            return Ok(pcm
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&b| i16::from_le_bytes(b) as f32 / 32768.0)
                .collect());
        }
        pos = pos.saturating_add(chunk_len + (chunk_len % 2));
    }
    Err(AppError::coded_detail(
        "asrDecodeFailed",
        "missing WAV data chunk",
    ))
}

/// Streaming box-filtered linear resampler so long podcast episodes never sit
/// in memory at their original 44.1/48 kHz sample rate.
pub struct Resampler {
    ratio: f64,
    width: usize,
    hist: VecDeque<f32>,
    acc: f32,
    count: usize,
    prev: Option<f32>,
    next: usize,
    out: Vec<f32>,
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        let ratio = (from.max(1) as f64) / (to.max(1) as f64);
        let width = ratio.ceil().max(1.0) as usize;
        Self {
            ratio,
            width,
            hist: VecDeque::with_capacity(width + 1),
            acc: 0.0,
            count: 0,
            prev: None,
            next: 0,
            out: Vec::new(),
        }
    }

    pub fn push(&mut self, x: f32) {
        let filtered = if self.width > 1 {
            self.acc += x;
            self.hist.push_back(x);
            if self.hist.len() > self.width {
                self.acc -= self.hist.pop_front().unwrap_or(0.0);
            }
            self.acc / (self.hist.len() as f32)
        } else {
            x
        };
        let i = self.count;
        self.count += 1;
        if let Some(p) = self.prev {
            loop {
                let pos = (self.next as f64) * self.ratio;
                if pos > i as f64 {
                    break;
                }
                let frac = (pos - (i - 1) as f64).clamp(0.0, 1.0) as f32;
                self.out.push(p + (filtered - p) * frac);
                self.next += 1;
            }
        } else {
            self.out.push(filtered);
            self.next = 1;
        }
        self.prev = Some(filtered);
    }

    pub fn finish(self) -> Vec<f32> {
        self.out
    }
}

/// Resample a mono `f32` slice from `src_rate` to `dst_rate` using the shared
/// box-filtered linear [`Resampler`].
pub(crate) fn resample_mono_f32(samples: &[f32], src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if src_rate == dst_rate || src_rate == 0 || dst_rate == 0 || samples.len() < 2 {
        return samples.to_vec();
    }
    let mut resampler = Resampler::new(src_rate, dst_rate);
    for &s in samples {
        resampler.push(s);
    }
    resampler.finish()
}

/// Detect HE-AAC (SBR/PS) which `symphonia` only decodes as half-bandwidth
/// AAC-LC core, so those streams should fall back to `ffmpeg`.
fn is_he_aac(p: &symphonia::core::codecs::CodecParameters) -> bool {
    if p.codec != symphonia::core::codecs::CODEC_TYPE_AAC {
        return false;
    }
    let object_type = p
        .extra_data
        .as_deref()
        .and_then(|d| d.first())
        .map(|b| b >> 3);
    matches!(object_type, Some(5 | 29)) || p.sample_rate.is_some_and(|r| r <= 24_000)
}

/// Check whether `symphonia` can cleanly probe and decode `path` (excluding
/// HE-AAC which routes to `ffmpeg`).
pub fn can_decode_with_symphonia(path: &Path) -> bool {
    use symphonia::core::{
        codecs::DecoderOptions, formats::FormatOptions, io::MediaSourceStream,
        meta::MetadataOptions, probe::Hint,
    };
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let Ok(probed) = symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions::default(),
        &MetadataOptions::default(),
    ) else {
        return false;
    };
    let Some(track) = probed.format.tracks().iter().find(|t| {
        t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL
            && t.codec_params.sample_rate.is_some()
    }) else {
        return false;
    };
    if is_he_aac(&track.codec_params) {
        return false;
    }
    symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .is_ok()
}

/// Shared Symphonia container decode, mono downmix, and streaming box-filtered
/// resampling to `target_rate` Hz.
///
/// When `strict_errors` is `true` (podcast ASR), tracks must declare a sample
/// rate and non-EOF packet/decode errors fail immediately. When `false`
/// (briefing audio synthesis), `ResetRequired` resets the decoder and trailing
/// container errors terminate decoding cleanly.
pub(crate) fn decode_media_source_to_mono_f32(
    source: Box<dyn symphonia::core::io::MediaSource>,
    ext_hint: Option<&str>,
    target_rate: u32,
    strict_errors: bool,
) -> Result<Vec<f32>, String> {
    use symphonia::core::{
        audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions,
        io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
    };

    let mss = MediaSourceStream::new(source, Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = ext_hint {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("probe audio: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| {
            t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL
                && (!strict_errors || t.codec_params.sample_rate.is_some())
        })
        .ok_or_else(|| "no audio track found".to_string())?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("unsupported codec: {e}"))?;

    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut resampler: Option<Resampler> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => {
                if strict_errors {
                    break;
                }
                decoder.reset();
                continue;
            }
            Err(e) => {
                if strict_errors {
                    return Err(format!("read packet: {e}"));
                }
                break;
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(Error::DecodeError(_)) => continue,
            Err(e) => {
                if strict_errors {
                    return Err(format!("decode packet: {e}"));
                }
                break;
            }
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        if sample_buf
            .as_ref()
            .is_none_or(|b| b.capacity() < decoded.capacity() * channels)
        {
            sample_buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let buf = sample_buf.as_mut().expect("sample buffer initialized");
        buf.copy_interleaved_ref(decoded);
        let src_rate = if spec.rate > 0 {
            spec.rate
        } else {
            target_rate
        };
        let r = resampler.get_or_insert_with(|| Resampler::new(src_rate, target_rate));
        for frame in buf.samples().chunks(channels) {
            let mono = (frame.iter().copied().sum::<f32>() / (frame.len() as f32)).clamp(-1.0, 1.0);
            r.push(mono);
        }
    }

    let samples = resampler.map(Resampler::finish).unwrap_or_default();
    if samples.is_empty() {
        return Err("decoded audio is empty".to_string());
    }
    Ok(samples)
}

/// Decode an audio file (MP3/M4A/AAC/OGG/WAV/FLAC) to 16 kHz mono `f32` via
/// `symphonia`.
pub fn decode_16k_mono_symphonia(path: &Path) -> AppResult<Vec<f32>> {
    let file = std::fs::File::open(path)
        .map_err(|e| AppError::coded_detail("asrDecodeFailed", format!("open audio: {e}")))?;
    let ext_hint = path.extension().and_then(|e| e.to_str());
    decode_media_source_to_mono_f32(Box::new(file), ext_hint, ASR_SAMPLE_RATE, true)
        .map_err(|msg| AppError::coded_detail("asrDecodeFailed", msg))
}

/// Entry point for the isolated `--asr-decode <input> <output_wav>` worker
/// subprocess.
pub fn run_decode_worker(input: &Path, output_wav: &Path) -> AppResult<()> {
    let samples = decode_16k_mono_symphonia(input)?;
    write_wav_16k(output_wav, &samples)
}

/// Transcode any audio container to 16 kHz mono 16-bit PCM WAV via `ffmpeg`.
async fn transcode_with_ffmpeg(
    ffmpeg: &Path,
    src: &Path,
    dest_wav: &Path,
    cancel: &CancelSignal,
) -> AppResult<()> {
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args(["-y", "-v", "error", "-i"])
        .arg(src)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-acodec",
            "pcm_s16le",
            "-f",
            "wav",
        ])
        .arg(dest_wav)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::coded_detail("asrDecodeFailed", format!("spawn ffmpeg: {e}")))?;
    let mut stderr_lines = BufReader::new(child.stderr.take().expect("piped stderr")).lines();
    let mut last_err = String::new();
    let status = loop {
        if cancel.is_cancelled() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(AppError::code("asrCancelled"));
        }
        tokio::select! {
            line = stderr_lines.next_line() => {
                match line {
                    Ok(Some(l)) => last_err = l,
                    _ => break child.wait().await.map_err(|e| AppError::other(format!("wait ffmpeg: {e}")))?,
                }
            }
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(AppError::code("asrCancelled"));
            }
        }
    };
    if !status.success() {
        let detail: String = last_err.chars().take(200).collect();
        return Err(AppError::coded_detail(
            "asrDecodeFailed",
            if detail.is_empty() {
                format!("ffmpeg exited with {status}")
            } else {
                detail
            },
        ));
    }
    Ok(())
}

/// Decode `audio_path` to a 16 kHz mono 16-bit PCM WAV at `dest_wav`, running
/// `symphonia` inside an isolated `--asr-decode` worker subprocess and falling
/// back to `ffmpeg` for HE-AAC or codecs `symphonia` cannot decode.
pub async fn decode_audio_to_16k_wav(
    audio_path: &Path,
    dest_wav: &Path,
    cancel: &CancelSignal,
) -> AppResult<()> {
    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }
    let probe_path = audio_path.to_path_buf();
    let symphonia_ok = tokio::task::spawn_blocking(move || can_decode_with_symphonia(&probe_path))
        .await
        .unwrap_or(false);

    if symphonia_ok {
        // Attempt isolated worker subprocess via `current_exe() --asr-decode`.
        let worker_attempted = if let Ok(me) = std::env::current_exe() {
            let mut cmd = tokio::process::Command::new(me);
            cmd.arg(ASR_DECODE_WORKER_FLAG)
                .arg(audio_path)
                .arg(dest_wav)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            match cmd.spawn() {
                Ok(mut child) => {
                    let mut stderr_lines =
                        BufReader::new(child.stderr.take().expect("piped stderr")).lines();
                    let mut last_err = String::new();
                    let status = loop {
                        if cancel.is_cancelled() {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            return Err(AppError::code("asrCancelled"));
                        }
                        tokio::select! {
                            line = stderr_lines.next_line() => {
                                match line {
                                    Ok(Some(l)) => last_err = l,
                                    _ => break child.wait().await.map_err(|e| AppError::other(format!("wait decode worker: {e}")))?,
                                }
                            }
                            _ = cancel.cancelled() => {
                                let _ = child.kill().await;
                                let _ = child.wait().await;
                                return Err(AppError::code("asrCancelled"));
                            }
                        }
                    };
                    if status.success() && dest_wav.is_file() {
                        return Ok(());
                    }
                    log::warn!("isolated symphonia decode worker failed ({status}): {last_err}");
                    true
                }
                Err(_) => false,
            }
        } else {
            false
        };

        // If the worker could not be spawned (e.g. odd install or test binary),
        // fall back to in-process blocking symphonia before trying ffmpeg.
        if !worker_attempted {
            let src = audio_path.to_path_buf();
            let dst = dest_wav.to_path_buf();
            if tokio::task::spawn_blocking(move || run_decode_worker(&src, &dst))
                .await
                .is_ok_and(|r| r.is_ok())
            {
                return Ok(());
            }
        }
    }

    // Automatic ffmpeg fallback for HE-AAC or unsupported codecs.
    if let Some(ffmpeg) = find_ffmpeg() {
        return transcode_with_ffmpeg(&ffmpeg, audio_path, dest_wav, cancel).await;
    }

    Err(AppError::coded_detail(
        "asrDecodeFailed",
        "unsupported audio codec and ffmpeg was not found on PATH",
    ))
}

// ─────────────────────── Sentence Splitting & Timing ───────────────────────

/// Split a chunk of transcribed text into sentence-level cues with timestamps
/// proportionally distributed across `[start_sec, end_sec]` by character weight.
pub fn split_timed_sentences(
    text: &str,
    start_sec: f64,
    end_sec: f64,
) -> Vec<PodcastTranscriptCue> {
    let cleaned = normalize_asr_text(text);
    if cleaned.is_empty() {
        return Vec::new();
    }
    let start = start_sec.max(0.0);
    let end = end_sec.max(start + 0.1);
    let sentences = split_sentences(&cleaned);
    if sentences.is_empty() {
        return Vec::new();
    }
    if sentences.len() == 1 {
        return vec![PodcastTranscriptCue {
            start_sec: start,
            end_sec: end,
            speaker: None,
            text: sentences[0].clone(),
        }];
    }

    let weights: Vec<usize> = sentences
        .iter()
        .map(|s| s.chars().filter(|c| !c.is_whitespace()).count().max(1))
        .collect();
    let total_weight: usize = weights.iter().sum::<usize>().max(1);
    let span = end - start;

    let mut cues = Vec::with_capacity(sentences.len());
    let mut acc = 0usize;
    for (idx, (sentence, weight)) in sentences.into_iter().zip(weights).enumerate() {
        let seg_start = start + span * (acc as f64 / total_weight as f64);
        acc += weight;
        let seg_end = if idx + 1 == cues.capacity() {
            end
        } else {
            start + span * (acc as f64 / total_weight as f64)
        };
        cues.push(PodcastTranscriptCue {
            start_sec: seg_start,
            end_sec: seg_end.max(seg_start + 0.05),
            speaker: None,
            text: sentence,
        });
    }
    cues
}

fn normalize_asr_text(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Split text into clean sentences on `.`, `!`, `?`, `。`, `！`, `？` while
/// avoiding splits inside decimals (`3.14`) or common abbreviations (`e.g.`).
pub fn split_sentences(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        current.push(ch);

        let is_cjk_end = matches!(ch, '。' | '！' | '？');
        let is_ascii_end = matches!(ch, '.' | '!' | '?');

        let should_break = if is_cjk_end {
            true
        } else if is_ascii_end {
            let prev = i.checked_sub(1).and_then(|idx| chars.get(idx)).copied();
            let next = chars.get(i + 1).copied();
            let is_decimal = ch == '.'
                && prev.is_some_and(|c| c.is_ascii_digit())
                && next.is_some_and(|c| c.is_ascii_digit());
            let is_ellipsis = ch == '.' && next == Some('.');
            let boundary_after = next.is_none()
                || next.is_some_and(|c| {
                    c.is_whitespace() || matches!(c, '"' | '\'' | '”' | '’' | ')' | ']')
                });
            !is_decimal && !is_ellipsis && boundary_after
        } else {
            false
        };

        if should_break {
            // Attach trailing closing quotes/brackets to the sentence.
            while let Some(&next_ch) = chars.get(i + 1) {
                if matches!(next_ch, '"' | '\'' | '”' | '’' | ')' | ']' | '」' | '』') {
                    current.push(next_ch);
                    i += 1;
                } else {
                    break;
                }
            }
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
            current.clear();
        }
        i += 1;
    }

    let tail = current.trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

/// Convert raw ASR cues into Papr's grouped cues and sanitized
/// `<section class="podcast-transcript">` HTML.
pub fn cues_to_transcript_html(
    raw_cues: &[PodcastTranscriptCue],
) -> AppResult<(String, Vec<PodcastTranscriptCue>)> {
    let grouped = podcast::group_transcript_cues(raw_cues);
    if grouped.is_empty() {
        return Err(AppError::code("asrEmptyTranscript"));
    }
    let html = podcast::render_transcript_html(&grouped);
    Ok((html, grouped))
}

// ─────────────────────── Local CrispASR Subprocess ───────────────────────

/// Parse CrispASR's `-oj` JSON output (`{ "transcription": [{ "offsets": { "from": ms, "to": ms }, "text": "..." }] }`)
/// into sentence-level [`PodcastTranscriptCue`]s.
pub fn parse_crispasr_json(json_str: &str) -> AppResult<Vec<PodcastTranscriptCue>> {
    let root: Value = serde_json::from_str(json_str)
        .map_err(|e| AppError::other(format!("parse CrispASR JSON: {e}")))?;
    let items = root
        .get("transcription")
        .and_then(Value::as_array)
        .ok_or_else(|| AppError::other("CrispASR output missing transcription array"))?;
    let mut cues = Vec::new();
    for item in items {
        let start_sec = item["offsets"]["from"].as_f64().unwrap_or(0.0) / 1000.0;
        let end_sec = item["offsets"]["to"].as_f64().unwrap_or(start_sec * 1000.0) / 1000.0;
        let text = item["text"].as_str().unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        cues.extend(split_timed_sentences(text, start_sec, end_sec));
    }
    Ok(cues)
}

/// Execute CrispASR in an isolated subprocess on a 16 kHz mono WAV file.
pub async fn run_crispasr_local(
    bin: &Path,
    model: &Path,
    wav_path: &Path,
    language: &str,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(f64),
) -> AppResult<Vec<PodcastTranscriptCue>> {
    let out_prefix = wav_path.with_extension("");
    let json_path = out_prefix.with_extension("json");
    let _json_guard = TempPathGuard::file(json_path.clone());

    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);

    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("-m")
        .arg(model)
        .arg("-f")
        .arg(wav_path)
        .args(["-oj", "-np", "-pp"])
        .arg("-of")
        .arg(&out_prefix)
        .args(["-t", &threads.to_string()]);

    let lang = language.trim();
    if lang.is_empty() || lang.eq_ignore_ascii_case("auto") {
        cmd.args(["-l", "auto", "--lid-backend", "off"]);
    } else {
        cmd.args(["-l", lang]);
    }
    cmd.kill_on_drop(true)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::coded_detail("asrLocalFailed", format!("spawn crispasr: {e}")))?;
    let mut stderr_lines = BufReader::new(child.stderr.take().expect("piped stderr")).lines();
    let mut err_tail: Vec<String> = Vec::new();

    loop {
        if cancel.is_cancelled() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(AppError::code("asrCancelled"));
        }
        tokio::select! {
            line = stderr_lines.next_line() => {
                match line {
                    Ok(Some(l)) => {
                        if let Some(cap) = RE_CRISPASR_PROGRESS.captures(&l) {
                            if let Ok(pct) = cap[1].parse::<f64>() {
                                on_progress((pct / 100.0).clamp(0.0, 1.0));
                            }
                        } else if !l.starts_with("ggml_") && !l.trim().is_empty() {
                            err_tail.push(l);
                            if err_tail.len() > 6 {
                                err_tail.remove(0);
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        return Err(AppError::coded_detail("asrLocalFailed", format!("read crispasr stderr: {e}")));
                    }
                }
            }
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(AppError::code("asrCancelled"));
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| AppError::other(format!("wait crispasr: {e}")))?;
    if !status.success() || !json_path.is_file() {
        let detail = err_tail
            .last()
            .cloned()
            .unwrap_or_else(|| format!("exit status {status}"));
        return Err(AppError::coded_detail("asrLocalFailed", detail));
    }

    let body = tokio::fs::read_to_string(&json_path)
        .await
        .map_err(|e| AppError::other(format!("read crispasr json: {e}")))?;
    parse_crispasr_json(&body)
}

// ─────────────────────── Cloud ASR Providers ───────────────────────

fn generate_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

fn chunk_pcm_samples_bounded(
    samples: &[f32],
    sample_rate: u32,
    chunk_secs: f64,
    max_wav_bytes: usize,
) -> Vec<(f64, f64, usize, usize)> {
    if samples.is_empty() {
        return Vec::new();
    }
    let sr = sample_rate.max(1) as usize;
    let duration_len = ((chunk_secs.max(4.0)) * (sr as f64)).round() as usize;
    // 44-byte WAV header + 2 bytes per mono 16-bit sample.
    let byte_bounded_len = (max_wav_bytes.saturating_sub(44) / 2).max(1);
    let chunk_len = duration_len.min(byte_bounded_len).max(1);
    let mut chunks = Vec::new();
    let mut start = 0usize;
    while start < samples.len() {
        let end = (start + chunk_len).min(samples.len());
        let offset = start as f64 / sr as f64;
        let dur = (end - start) as f64 / sr as f64;
        chunks.push((offset, dur.max(0.05), start, end));
        start = end;
    }
    chunks
}

/// Build the Doubao Flash ASR endpoint URL from a configured base URL.
pub fn doubao_endpoint_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/auc/bigmodel/recognize/flash") {
        trimmed.to_string()
    } else if trimmed.is_empty() {
        "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash".to_string()
    } else {
        format!("{trimmed}/auc/bigmodel/recognize/flash")
    }
}

/// Build the OpenAI-compatible `/audio/transcriptions` URL from a base URL.
pub fn openai_transcriptions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/audio/transcriptions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/audio/transcriptions")
    }
}

/// Parse a Doubao v3 Flash ASR JSON response into timestamped cues with `offset_sec`.
pub fn parse_doubao_response(
    body: &str,
    status_code_header: &str,
    offset_sec: f64,
    chunk_len_sec: f64,
) -> AppResult<Vec<PodcastTranscriptCue>> {
    // 20000003 = silence / no speech detected in this chunk.
    if status_code_header == "20000003" {
        return Ok(Vec::new());
    }
    let root: Value = serde_json::from_str(body)
        .map_err(|e| AppError::other(format!("parse Doubao response: {e}")))?;
    if let Some(utts) = root["result"]["utterances"].as_array() {
        let mut cues = Vec::new();
        for u in utts {
            let text = u["text"].as_str().unwrap_or("").trim();
            if text.is_empty() {
                continue;
            }
            let start = offset_sec + u["start_time"].as_f64().unwrap_or(0.0) / 1000.0;
            let end = offset_sec
                + u["end_time"]
                    .as_f64()
                    .unwrap_or((start - offset_sec) * 1000.0)
                    / 1000.0;
            cues.push(PodcastTranscriptCue {
                start_sec: start.max(0.0),
                end_sec: end.max(start + 0.05),
                speaker: None,
                text: text.to_string(),
            });
        }
        return Ok(cues);
    }
    let fallback_text = root["result"]["text"].as_str().unwrap_or("").trim();
    if fallback_text.is_empty() {
        return Ok(Vec::new());
    }
    Ok(split_timed_sentences(
        fallback_text,
        offset_sec,
        offset_sec + chunk_len_sec,
    ))
}

/// Parse an OpenAI-compatible (`/audio/transcriptions`) JSON response into
/// timestamped cues. Uses `segments[]` when present, otherwise distributes
/// sentence timestamps across `[offset_sec, offset_sec + chunk_len_sec]`.
pub fn parse_openai_asr_response(
    body: &str,
    offset_sec: f64,
    chunk_len_sec: f64,
) -> AppResult<Vec<PodcastTranscriptCue>> {
    let root: Value = serde_json::from_str(body)
        .map_err(|e| AppError::other(format!("parse ASR response: {e}")))?;
    if let Some(segs) = root["segments"].as_array() {
        if !segs.is_empty() {
            let mut cues = Vec::new();
            for s in segs {
                let text = s["text"].as_str().unwrap_or("").trim();
                if text.is_empty() {
                    continue;
                }
                let start = offset_sec + s["start"].as_f64().unwrap_or(0.0);
                let end = offset_sec + s["end"].as_f64().unwrap_or(start - offset_sec);
                cues.push(PodcastTranscriptCue {
                    start_sec: start.max(0.0),
                    end_sec: end.max(start + 0.05),
                    speaker: None,
                    text: text.to_string(),
                });
            }
            return Ok(cues);
        }
    }
    let text = root
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AppError::coded_detail(
                "asrCloudFailed",
                "ASR response is missing text and segments",
            )
        })?
        .trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    Ok(split_timed_sentences(
        text,
        offset_sec,
        offset_sec + chunk_len_sec,
    ))
}

/// Send a single 16 kHz mono WAV chunk to the configured Cloud ASR provider
/// with retry backoff and graceful OpenAI `verbose_json` -> `json` fallback.
pub async fn recognize_cloud_chunk(
    client: &Client,
    cfg: &PodcastAsrConfig,
    wav_bytes: Vec<u8>,
    offset_sec: f64,
    chunk_len_sec: f64,
    cancel: &CancelSignal,
) -> AppResult<Vec<PodcastTranscriptCue>> {
    if wav_bytes.len() > MAX_CLOUD_CHUNK_BYTES {
        return Err(AppError::coded_detail(
            "asrCloudFailed",
            format!(
                "audio chunk exceeds the {} byte upload limit",
                MAX_CLOUD_CHUNK_BYTES
            ),
        ));
    }
    let preset = cloud_asr_preset(&cfg.cloud_provider);
    let key = cfg.cloud_api_key.trim();
    let base_url = cfg.cloud_base_url.trim();
    if base_url.is_empty() {
        return Err(AppError::code("asrCloudNotConfigured"));
    }
    if preset.needs_key && key.is_empty() {
        return Err(AppError::code("asrMissingApiKey"));
    }

    let mut last_err = String::new();
    for attempt in 0u64..3 {
        if cancel.is_cancelled() {
            return Err(AppError::code("asrCancelled"));
        }
        let mut retry_after: Option<Duration> = None;
        let resp_res = if preset.protocol == "doubao" {
            let audio_b64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);
            let model_name = if cfg.cloud_model.trim().is_empty() {
                "bigmodel"
            } else {
                cfg.cloud_model.trim()
            };
            let endpoint = doubao_endpoint_url(base_url);
            let req = client
                .post(&endpoint)
                .header("X-Api-Key", key)
                .header("X-Api-Resource-Id", "volc.bigasr.auc_turbo")
                .header("X-Api-Request-Id", generate_uuid_v4())
                .header("X-Api-Sequence", "-1")
                .json(&json!({
                    "user": { "uid": "papr" },
                    "audio": {
                        "data": audio_b64,
                        "format": "wav",
                        "rate": ASR_SAMPLE_RATE,
                        "bits": 16,
                        "channel": 1
                    },
                    "request": {
                        "model_name": model_name,
                        "enable_itn": true,
                        "enable_punc": true,
                        "show_utterances": true
                    }
                }))
                .timeout(CLOUD_ASR_TIMEOUT);
            tokio::select! {
                r = req.send() => r,
                _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
            }
        } else {
            let endpoint = openai_transcriptions_url(base_url);
            let is_siliconflow = cfg.cloud_provider.eq_ignore_ascii_case("siliconflow");
            let is_gpt4o = cfg.cloud_model.to_ascii_lowercase().contains("gpt-4o");
            let mut use_json_only = is_gpt4o;
            loop {
                let part = reqwest::multipart::Part::bytes(wav_bytes.clone())
                    .file_name("chunk.wav")
                    .mime_str("audio/wav")
                    .map_err(|e| AppError::other(format!("multipart wav: {e}")))?;
                let mut form = reqwest::multipart::Form::new()
                    .text("model", cfg.cloud_model.trim().to_string());
                if !is_siliconflow {
                    if use_json_only {
                        form = form.text("response_format", "json");
                    } else {
                        form = form
                            .text("response_format", "verbose_json")
                            .text("timestamp_granularities[]", "segment");
                    }
                    let lang = cfg.language.trim();
                    if !lang.is_empty() && !lang.eq_ignore_ascii_case("auto") {
                        form = form.text("language", lang.to_string());
                    }
                }
                let req = client
                    .post(&endpoint)
                    .multipart(form.part("file", part))
                    .timeout(CLOUD_ASR_TIMEOUT);
                let req = if key.is_empty() {
                    req
                } else {
                    req.bearer_auth(key)
                };
                let sent = tokio::select! {
                    r = req.send() => r,
                    _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
                };
                match sent {
                    Ok(resp)
                        if !is_siliconflow && !use_json_only && resp.status().as_u16() == 400 =>
                    {
                        let status = resp.status();
                        let body = resp.text().await.unwrap_or_default();
                        if body.contains("verbose_json")
                            || body.contains("timestamp_granularities")
                            || body.contains("response_format")
                        {
                            use_json_only = true;
                            continue;
                        }
                        let detail: String = body.chars().take(200).collect();
                        return Err(AppError::coded_detail(
                            "asrCloudFailed",
                            format!("HTTP {status}: {detail}"),
                        ));
                    }
                    other => break other,
                }
            }
        };

        match resp_res {
            Err(err) => {
                last_err = err.to_string();
            }
            Ok(resp) => {
                let status = resp.status();
                let api_code = resp
                    .headers()
                    .get("X-Api-Status-Code")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let api_msg = resp
                    .headers()
                    .get("X-Api-Message")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                retry_after = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|secs| Duration::from_secs(secs.clamp(1, 30)));
                let body = resp.text().await.unwrap_or_default();

                if !status.is_success() {
                    let detail: String = body.chars().take(200).collect();
                    if status.as_u16() == 401 || status.as_u16() == 403 {
                        let detail = if detail.trim().is_empty() {
                            api_msg
                        } else {
                            detail
                        };
                        return Err(AppError::coded_detail(
                            "asrAuthFailed",
                            format!("HTTP {status}: {detail}"),
                        ));
                    }
                    if status.is_client_error() && status.as_u16() != 429 {
                        return Err(AppError::coded_detail(
                            "asrCloudFailed",
                            format!("HTTP {status}: {detail}"),
                        ));
                    }
                    last_err = format!("HTTP {status}: {detail}");
                } else if preset.protocol == "doubao" {
                    if api_code == "20000003" {
                        return Ok(Vec::new());
                    }
                    if !api_code.is_empty() && api_code != "20000000" {
                        if api_code.starts_with("55") {
                            last_err = format!("{api_code}: {api_msg}");
                        } else {
                            return Err(AppError::coded_detail(
                                "asrCloudFailed",
                                format!("Doubao {api_code}: {api_msg}"),
                            ));
                        }
                    } else {
                        return parse_doubao_response(&body, &api_code, offset_sec, chunk_len_sec);
                    }
                } else {
                    return parse_openai_asr_response(&body, offset_sec, chunk_len_sec);
                }
            }
        }

        if attempt < 2 {
            let backoff = retry_after.unwrap_or_else(|| Duration::from_millis(800 * (attempt + 1)));
            tokio::select! {
                _ = tokio::time::sleep(backoff) => {}
                _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
            }
        }
    }

    Err(AppError::coded_detail("asrCloudFailed", last_err))
}

/// Transcribe 16 kHz mono PCM samples using the configured Cloud ASR provider,
/// emitting per-chunk progress `0.0..=1.0`.
pub async fn transcribe_cloud_samples(
    client: &Client,
    cfg: &PodcastAsrConfig,
    samples: &[f32],
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(f64),
) -> AppResult<Vec<PodcastTranscriptCue>> {
    let preset = cloud_asr_preset(&cfg.cloud_provider);
    let chunks = chunk_pcm_samples_bounded(
        samples,
        ASR_SAMPLE_RATE,
        preset.chunk_secs,
        MAX_CLOUD_CHUNK_BYTES,
    );
    if chunks.is_empty() {
        return Ok(Vec::new());
    }
    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }

    let total = chunks.len();
    let max_concurrency = cloud_asr_max_concurrency(preset).max(1);
    let semaphore = Arc::new(tokio::sync::Semaphore::new(max_concurrency));
    let local_cancel = Arc::new(CancelSignal::new());
    let mut set: tokio::task::JoinSet<(usize, AppResult<Vec<PodcastTranscriptCue>>)> =
        tokio::task::JoinSet::new();
    let mut pending = chunks.into_iter().enumerate().peekable();
    let mut chunk_results: Vec<Option<Vec<PodcastTranscriptCue>>> = vec![None; total];
    let mut completed = 0usize;

    while pending.peek().is_some() || !set.is_empty() {
        while pending.peek().is_some() {
            if cancel.is_cancelled() {
                local_cancel.cancel();
                set.abort_all();
                return Err(AppError::code("asrCancelled"));
            }
            let Ok(permit) = Arc::clone(&semaphore).try_acquire_owned() else {
                break;
            };
            let Some((idx, (offset, dur, s_idx, e_idx))) = pending.next() else {
                drop(permit);
                break;
            };
            // Encode after acquiring the semaphore permit so peak WAV memory
            // stays bounded to `max_concurrency` buffers while `samples`
            // remains borrowed in this task.
            let wav = encode_wav_16k_bytes(&samples[s_idx..e_idx], ASR_SAMPLE_RATE);
            let client_c = client.clone();
            let cfg_c = cfg.clone();
            let local_cancel_c = Arc::clone(&local_cancel);
            set.spawn(async move {
                let _permit = permit;
                let res =
                    recognize_cloud_chunk(&client_c, &cfg_c, wav, offset, dur, &local_cancel_c)
                        .await;
                (idx, res)
            });
        }

        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                local_cancel.cancel();
                set.abort_all();
                return Err(AppError::code("asrCancelled"));
            }
            joined = set.join_next(), if !set.is_empty() => {
                match joined {
                    Some(Ok((idx, Ok(cues)))) => {
                        chunk_results[idx] = Some(cues);
                        completed += 1;
                        on_progress(completed as f64 / total as f64);
                    }
                    Some(Ok((_, Err(e)))) => {
                        local_cancel.cancel();
                        set.abort_all();
                        return Err(e);
                    }
                    Some(Err(e)) => {
                        local_cancel.cancel();
                        set.abort_all();
                        return Err(AppError::coded_detail(
                            "asrCloudFailed",
                            format!("cloud asr chunk task failed: {e}"),
                        ));
                    }
                    None => {}
                }
            }
        }
    }

    let mut all_cues = Vec::new();
    for cues in chunk_results.into_iter().flatten() {
        all_cues.extend(cues);
    }
    all_cues.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(all_cues)
}

// ─────────────────────── End-to-End Orchestration ───────────────────────

/// Run the full podcast audio ASR pipeline (download audio -> isolated 16 kHz
/// WAV decode -> Local CrispASR or Cloud ASR -> `<section class="podcast-transcript">`
/// HTML) while emitting stage/progress events and cleaning up all temp files.
pub async fn transcribe_audio_url(
    client: &Client,
    models_dir: &Path,
    audio_url: &str,
    cfg: &PodcastAsrConfig,
    run_id: &str,
    cancel: Arc<CancelSignal>,
    mut on_event: impl FnMut(PodcastAsrProgressEvent),
) -> AppResult<(String, Vec<PodcastTranscriptCue>)> {
    let started = Instant::now();
    let emit = |on_event: &mut dyn FnMut(PodcastAsrProgressEvent),
                stage: &str,
                progress: f64,
                downloaded_bytes: Option<u64>,
                total_bytes: Option<u64>,
                message: Option<String>| {
        on_event(PodcastAsrProgressEvent {
            run_id: run_id.to_string(),
            stage: stage.to_string(),
            progress: progress.clamp(0.0, 1.0),
            downloaded_bytes,
            total_bytes,
            elapsed_secs: started.elapsed().as_secs_f64(),
            message,
        });
    };

    // Validate audio URL before ensuring local models or touching the network.
    crate::net_guard::validate_public_url(audio_url)?;

    // Validate cloud config before downloading a large episode audio file.
    if cfg.mode == "cloud" {
        let preset = cloud_asr_preset(&cfg.cloud_provider);
        if cfg.cloud_base_url.trim().is_empty() {
            return Err(AppError::code("asrCloudNotConfigured"));
        }
        if preset.needs_key && cfg.cloud_api_key.trim().is_empty() {
            return Err(AppError::code("asrMissingApiKey"));
        }
    }

    enum LocalAsrBackend {
        Qwen3 { bin: PathBuf, model: PathBuf },
        TinyAsr { models_dir: PathBuf },
    }

    // 1. For local mode, ensure CrispASR + Qwen3-ASR assets or validate embedded TinyASR models.
    let local_assets = if cfg.mode != "cloud" {
        if cfg.local_engine.eq_ignore_ascii_case("tinyasr") {
            if !tinyasr::has_vad_model(models_dir) {
                return Err(AppError::coded_detail(
                    "asrLocalFailed",
                    "TinyASR VAD model (silero_vad.onnx) is not installed; download it in Settings → Podcast",
                ));
            }
            if !tinyasr::has_language_model_for(models_dir, &cfg.language) {
                return Err(AppError::coded_detail(
                    "asrLocalFailed",
                    format!(
                        "TinyASR language model pack is not installed for '{}'",
                        cfg.language
                    ),
                ));
            }
            Some(LocalAsrBackend::TinyAsr {
                models_dir: tinyasr::tinyasr_models_dir(models_dir),
            })
        } else {
            let (bin, model) = ensure_local_asr_assets(
                client,
                models_dir,
                &cancel,
                |stage, ratio, done, total| {
                    emit(&mut on_event, stage, ratio, Some(done), Some(total), None);
                },
            )
            .await?;
            Some(LocalAsrBackend::Qwen3 { bin, model })
        }
    } else {
        None
    };

    // 2. Create isolated temporary workspace directory (RAII-cleaned on drop).
    let work_dir = std::env::temp_dir().join(format!("papr-asr-{}", generate_uuid_v4()));
    tokio::fs::create_dir_all(&work_dir)
        .await
        .map_err(|e| AppError::other(format!("create asr temp dir: {e}")))?;
    let _work_guard = TempPathGuard::dir(work_dir.clone());

    let ext = audio_url
        .split(['?', '#'])
        .next()
        .and_then(|p| Path::new(p).extension())
        .and_then(|e| e.to_str())
        .filter(|e| e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("mp3");
    let raw_audio_path = work_dir.join(format!("episode.{ext}"));
    let wav_path = work_dir.join("episode-16k.wav");

    // 3. Download episode audio.
    emit(&mut on_event, "downloading_audio", 0.0, Some(0), None, None);
    let mut audio_tracker = DownloadProgressTracker::new(vec![0]);
    download_file_streaming(
        client,
        audio_url,
        &raw_audio_path,
        Some(MAX_AUDIO_BYTES),
        &cancel,
        |done, total| {
            if let Some((ratio, agg_done, agg_total)) =
                audio_tracker.record("downloading_audio", done, total, false)
            {
                let reported_total = (agg_total > 0 && total.is_some()).then_some(agg_total);
                let reported_ratio = if reported_total.is_some() { ratio } else { 0.0 };
                emit(
                    &mut on_event,
                    "downloading_audio",
                    reported_ratio,
                    Some(agg_done),
                    reported_total,
                    None,
                );
            }
        },
    )
    .await?;

    // 4. Decode to 16 kHz mono WAV in isolated worker (with ffmpeg fallback).
    emit(&mut on_event, "decoding", 0.0, None, None, None);
    decode_audio_to_16k_wav(&raw_audio_path, &wav_path, &cancel).await?;
    let _ = tokio::fs::remove_file(&raw_audio_path).await;
    emit(&mut on_event, "decoding", 1.0, None, None, None);

    // 5. Transcribe locally via CrispASR / embedded TinyASR or via Cloud ASR.
    emit(&mut on_event, "transcribing", 0.0, None, None, None);
    let raw_cues = match local_assets {
        Some(LocalAsrBackend::Qwen3 { bin, model }) => {
            run_crispasr_local(&bin, &model, &wav_path, &cfg.language, &cancel, |pct| {
                emit(&mut on_event, "transcribing", pct, None, None, None);
            })
            .await?
        }
        Some(LocalAsrBackend::TinyAsr {
            models_dir: tiny_dir,
        }) => {
            tinyasr::run_tinyasr_local(&tiny_dir, &wav_path, &cfg.language, &cancel, |pct| {
                emit(&mut on_event, "transcribing", pct, None, None, None);
            })
            .await?
        }
        None => {
            let wav_clone = wav_path.clone();
            let samples = tokio::task::spawn_blocking(move || read_wav_16k(&wav_clone))
                .await
                .map_err(|e| AppError::other(format!("read wav task: {e}")))??;
            transcribe_cloud_samples(client, cfg, &samples, &cancel, |pct| {
                emit(&mut on_event, "transcribing", pct, None, None, None);
            })
            .await?
        }
    };

    let (html, cues) = cues_to_transcript_html(&raw_cues)?;
    emit(&mut on_event, "completed", 1.0, None, None, None);
    Ok((html, cues))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_encoding_and_roundtrip_decoding() {
        let input: Vec<f32> = (0..1600).map(|i| ((i as f32) * 0.05).sin() * 0.8).collect();
        let bytes = encode_wav_16k_bytes(&input, ASR_SAMPLE_RATE);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(bytes.len(), 44 + input.len() * 2);

        let dir = tempfile::tempdir().unwrap();
        let wav_path = dir.path().join("tone.wav");
        write_wav_16k(&wav_path, &input).unwrap();
        let decoded = read_wav_16k(&wav_path).unwrap();
        assert_eq!(decoded.len(), input.len());
        for (a, b) in input.iter().zip(decoded.iter()) {
            assert!((a - b).abs() < 0.001, "expected {a}, got {b}");
        }
    }

    #[test]
    fn sentence_splitting_and_proportional_timestamps() {
        let cues = split_timed_sentences(
            "Hello world! Version 3.14 is out today. How does it work?",
            10.0,
            25.0,
        );
        assert_eq!(cues.len(), 3);
        assert_eq!(cues[0].text, "Hello world!");
        assert_eq!(cues[1].text, "Version 3.14 is out today.");
        assert_eq!(cues[2].text, "How does it work?");
        assert!((cues[0].start_sec - 10.0).abs() < 1e-6);
        assert!((cues[2].end_sec - 25.0).abs() < 1e-6);
        assert!(cues[0].end_sec <= cues[1].start_sec + 1e-6);
        assert!(cues[1].end_sec <= cues[2].start_sec + 1e-6);
        // Longer middle sentence should receive a proportionally longer duration.
        let d0 = cues[0].end_sec - cues[0].start_sec;
        let d1 = cues[1].end_sec - cues[1].start_sec;
        assert!(d1 > d0);

        let zh = split_timed_sentences("今天我们聊聊播客。本地识别非常快！你觉得呢？", 0.0, 9.0);
        assert_eq!(zh.len(), 3);
        assert_eq!(zh[0].text, "今天我们聊聊播客。");
        assert_eq!(zh[1].text, "本地识别非常快！");
        assert_eq!(zh[2].text, "你觉得呢？");
    }

    #[test]
    fn parse_crispasr_json_splits_chunks_into_sentences() {
        let raw = r#"{
            "transcription": [
                {
                    "offsets": { "from": 0, "to": 10000 },
                    "text": "Welcome to Papr. Let us test local ASR."
                },
                {
                    "offsets": { "from": 10000, "to": 20000 },
                    "text": "Audio stays local."
                }
            ]
        }"#;
        let cues = parse_crispasr_json(raw).unwrap();
        assert_eq!(cues.len(), 3);
        assert_eq!(cues[0].text, "Welcome to Papr.");
        assert_eq!(cues[1].text, "Let us test local ASR.");
        assert_eq!(cues[2].text, "Audio stays local.");
        assert!((cues[2].start_sec - 10.0).abs() < 1e-6);
        assert!((cues[2].end_sec - 20.0).abs() < 1e-6);
    }

    #[test]
    fn parse_doubao_response_utterances_and_silence() {
        let body = r#"{
            "result": {
                "utterances": [
                    { "text": "大家好，欢迎收听。", "start_time": 500, "end_time": 3200 },
                    { "text": "这是豆包极速版识别。", "start_time": 3500, "end_time": 7000 }
                ]
            }
        }"#;
        let cues = parse_doubao_response(body, "20000000", 300.0, 60.0).unwrap();
        assert_eq!(cues.len(), 2);
        assert!((cues[0].start_sec - 300.5).abs() < 1e-6);
        assert!((cues[0].end_sec - 303.2).abs() < 1e-6);
        assert_eq!(cues[0].text, "大家好，欢迎收听。");
        assert!((cues[1].start_sec - 303.5).abs() < 1e-6);

        let silent = parse_doubao_response("{}", "20000003", 60.0, 30.0).unwrap();
        assert!(silent.is_empty());
    }

    #[test]
    fn parse_openai_and_siliconflow_responses() {
        let verbose = r#"{
            "segments": [
                { "start": 0.25, "end": 2.5, "text": "First segment." },
                { "start": 2.75, "end": 5.0, "text": "Second segment." }
            ]
        }"#;
        let cues = parse_openai_asr_response(verbose, 60.0, 20.0).unwrap();
        assert_eq!(cues.len(), 2);
        assert!((cues[0].start_sec - 60.25).abs() < 1e-6);
        assert!((cues[0].end_sec - 62.5).abs() < 1e-6);
        assert_eq!(cues[1].text, "Second segment.");

        // SiliconFlow / json-only OpenAI fallback returns plain text without segments.
        let plain = r#"{"text":"First sentence. Second sentence."}"#;
        let sf_cues = parse_openai_asr_response(plain, 20.0, 20.0).unwrap();
        assert_eq!(sf_cues.len(), 2);
        assert!((sf_cues[0].start_sec - 20.0).abs() < 1e-6);
        assert!((sf_cues[1].end_sec - 40.0).abs() < 1e-6);
        assert_eq!(sf_cues[0].text, "First sentence.");
        assert_eq!(sf_cues[1].text, "Second sentence.");

        let malformed = parse_openai_asr_response(r#"{"error":"unexpected"}"#, 0.0, 20.0);
        assert!(malformed.is_err());
    }

    #[test]
    fn mirror_fallback_urls_order_hf_mirror_first() {
        let urls = model_download_urls(true);
        assert_eq!(
            urls[0],
            "https://hf-mirror.com/cstr/qwen3-asr-0.6b-GGUF/resolve/main/qwen3-asr-0.6b-q8_0.gguf"
        );
        assert_eq!(
            urls[1],
            "https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF/resolve/main/qwen3-asr-0.6b-q8_0.gguf"
        );
    }

    #[test]
    fn official_transcript_priority_prefers_rss_transcript() {
        let official = decide_transcript_source(
            Some("https://example.com/ep1.vtt"),
            Some("text/vtt"),
            Some("https://example.com/ep1.mp3"),
            false,
        )
        .unwrap();
        assert_eq!(
            official,
            TranscriptSourceDecision::Official {
                url: "https://example.com/ep1.vtt".to_string(),
                mime_type: Some("text/vtt".to_string()),
            }
        );

        let fallback =
            decide_transcript_source(None, None, Some("https://example.com/ep1.mp3"), false)
                .unwrap();
        assert_eq!(
            fallback,
            TranscriptSourceDecision::Asr {
                audio_url: "https://example.com/ep1.mp3".to_string(),
            }
        );

        let forced = decide_transcript_source(
            Some("https://example.com/ep1.vtt"),
            Some("text/vtt"),
            Some("https://example.com/ep1.mp3"),
            true,
        )
        .unwrap();
        assert_eq!(
            forced,
            TranscriptSourceDecision::Asr {
                audio_url: "https://example.com/ep1.mp3".to_string(),
            }
        );
    }

    #[test]
    fn asr_cues_render_to_podcast_transcript_html() {
        let cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 4.5,
                speaker: None,
                text: "Welcome to the show.".to_string(),
            },
            PodcastTranscriptCue {
                start_sec: 5.0,
                end_sec: 12.0,
                speaker: None,
                text: "Today we talk about on-device ASR.".to_string(),
            },
        ];
        let (html, grouped) = cues_to_transcript_html(&cues).unwrap();
        assert!(!grouped.is_empty());
        assert!(html.contains(r#"<section class="podcast-transcript">"#));
        assert!(html.contains(r#"class="podcast-cue""#));
        assert!(html.contains("data-start="));
        assert!(html.contains("data-end="));
        assert!(html.contains("Welcome to the show."));
    }

    #[test]
    fn config_persistence_and_api_key_redaction() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("test.db")).unwrap();

        let default_cfg = load_asr_config(&conn);
        assert_eq!(default_cfg.mode, "local");
        assert_eq!(default_cfg.language, "auto");
        assert_eq!(default_cfg.cloud_provider, "doubao");
        assert!(!default_cfg.has_cloud_api_key);

        let saved = save_asr_config(
            &conn,
            &PodcastAsrConfigInput {
                mode: "cloud".to_string(),
                local_engine: Some("tinyasr".to_string()),
                language: "zh".to_string(),
                cloud_provider: "siliconflow".to_string(),
                cloud_base_url: "https://api.siliconflow.cn/v1".to_string(),
                cloud_model: "Qwen/Qwen3-ASR-1.7B".to_string(),
                cloud_api_key: Some("sk-super-secret-key".to_string()),
            },
        )
        .unwrap();
        assert_eq!(saved.mode, "cloud");
        assert_eq!(saved.local_engine, "tinyasr");
        assert_eq!(saved.language, "zh");
        assert_eq!(saved.cloud_provider, "siliconflow");
        assert!(saved.has_cloud_api_key);
        let debug_str = format!("{saved:?}");
        assert!(!debug_str.contains("sk-super-secret-key"));
        assert!(debug_str.contains("<redacted>"));
        let json = serde_json::to_value(&saved).unwrap();
        assert!(json.get("cloudApiKey").is_none());
        assert_eq!(
            json.get("hasCloudApiKey").and_then(Value::as_bool),
            Some(true)
        );

        // Clearing a provider key must not fall back to the legacy shared key,
        // and omitting local_engine preserves existing values.
        db::set_setting(&conn, SETTING_ASR_LEGACY_KEY, "legacy-key").unwrap();
        let cleared = save_asr_config(
            &conn,
            &PodcastAsrConfigInput {
                mode: "cloud".to_string(),
                local_engine: None,
                language: "zh".to_string(),
                cloud_provider: "siliconflow".to_string(),
                cloud_base_url: "https://api.siliconflow.cn/v1".to_string(),
                cloud_model: "Qwen/Qwen3-ASR-1.7B".to_string(),
                cloud_api_key: Some(String::new()),
            },
        )
        .unwrap();
        assert!(!cleared.has_cloud_api_key);
        assert!(cleared.cloud_api_key.is_empty());
        assert_eq!(cleared.local_engine, "tinyasr");
    }

    #[test]
    fn gguf_validation_checks_magic_and_size() {
        let dir = tempfile::tempdir().unwrap();
        let valid = dir.path().join("ok.gguf");
        std::fs::write(&valid, b"GGUF\x03\x00\x00\x00payload").unwrap();
        assert!(is_valid_gguf_file(&valid, 8));
        assert!(!is_valid_gguf_file(&valid, 1024));

        let bad = dir.path().join("bad.gguf");
        std::fs::write(&bad, b"NOT_GGUF_DATA").unwrap();
        assert!(!is_valid_gguf_file(&bad, 4));

        let bad_version = dir.path().join("bad-version.gguf");
        std::fs::write(&bad_version, b"GGUF\x09\x00\x00\x00payload").unwrap();
        assert!(!is_valid_gguf_file(&bad_version, 8));
    }

    #[test]
    fn cloud_chunks_respect_byte_cap() {
        let samples = vec![0.0f32; 5_000];
        let chunks = chunk_pcm_samples_bounded(&samples, 1_000, 600.0, 2_048);
        assert!(chunks.len() > 1);
        for (_, _, start, end) in chunks {
            let wav_len = 44 + (end - start) * 2;
            assert!(wav_len <= 2_048);
        }
    }

    #[test]
    fn parse_content_range_headers() {
        assert_eq!(
            parse_content_range("bytes 100-199/200"),
            Some((100, 199, Some(200)))
        );
        assert_eq!(parse_content_range("bytes 0-9/*"), Some((0, 9, None)));
        assert_eq!(parse_content_range("bytes 50-10/100"), None);
        assert_eq!(parse_content_range("items 0-9/10"), None);
        assert_eq!(
            parse_unsatisfiable_content_range("bytes */1024"),
            Some(1024)
        );
        assert_eq!(parse_unsatisfiable_content_range("bytes 0-9/1024"), None);
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            let n = stream.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn extract_range_start(req: &str) -> Option<u64> {
        for line in req.lines() {
            let lower = line.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("range:") {
                if let Some(bytes_part) = rest.trim().strip_prefix("bytes=") {
                    if let Some((start, _)) = bytes_part.split_once('-') {
                        return start.trim().parse::<u64>().ok();
                    }
                }
            }
        }
        None
    }

    fn test_download_opts() -> DownloadOptions {
        DownloadOptions {
            max_bytes: Some(10 * 1024 * 1024),
            max_attempts: 4,
            max_total_attempts: 32,
            base_backoff: Duration::from_millis(20),
            request_timeout: Duration::from_secs(5),
            chunk_read_timeout: Duration::from_secs(5),
            allow_loopback: true,
        }
    }

    #[tokio::test]
    async fn download_resumes_206_from_existing_part_file() {
        let payload: Vec<u8> = (0..16_384u32).map(|i| (i % 251) as u8).collect();
        let total = payload.len();
        let pre_len = 5_000usize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_identity = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen_range = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let seen_identity_srv = Arc::clone(&seen_identity);
        let seen_range_srv = Arc::clone(&seen_range);
        let payload_srv = payload.clone();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut sock).await;
            if req
                .to_ascii_lowercase()
                .contains("accept-encoding: identity")
            {
                seen_identity_srv.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            let start = extract_range_start(&req).unwrap_or(0) as usize;
            seen_range_srv.store(start as u64, std::sync::atomic::Ordering::SeqCst);
            let slice = &payload_srv[start..];
            let end = total - 1;
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                slice.len()
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.write_all(slice).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        let part = part_path_for(&dest);
        std::fs::write(&part, &payload[..pre_len]).unwrap();

        let client = build_asr_download_client("none");
        let cancel = CancelSignal::new();
        let mut reported = Vec::new();
        download_file_resumable(
            &client,
            &format!("http://{addr}/model.gguf"),
            &dest,
            test_download_opts(),
            &cancel,
            |done, tot| reported.push((done, tot)),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert!(seen_identity.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            seen_range.load(std::sync::atomic::Ordering::SeqCst),
            pre_len as u64
        );
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(!part.exists());
        assert_eq!(
            reported.first(),
            Some(&(pre_len as u64, Some(total as u64)))
        );
        assert_eq!(reported.last(), Some(&(total as u64, Some(total as u64))));
    }

    #[tokio::test]
    async fn download_truncates_part_when_server_ignores_range_with_200() {
        let payload: Vec<u8> = (0..8_192u32).map(|i| ((i * 7) % 251) as u8).collect();
        let total = payload.len();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _req = read_http_request(&mut sock).await;
            let header =
                format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n");
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.write_all(&payload_srv).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        let part = part_path_for(&dest);
        // Pre-populate .part with stale bytes to prove 200 OK truncates instead of appending.
        std::fs::write(&part, vec![0xAAu8; 3_000]).unwrap();

        let client = build_asr_download_client("none");
        let cancel = CancelSignal::new();
        download_file_resumable(
            &client,
            &format!("http://{addr}/model.gguf"),
            &dest,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(!part.exists());
    }

    #[tokio::test]
    async fn download_handles_416_complete_and_oversized_part_files() {
        let payload: Vec<u8> = (0..4_096u32).map(|i| (i % 199) as u8).collect();
        let total = payload.len();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();

        let server = tokio::spawn(async move {
            // Request 1: exact size -> 416 with bytes */total -> finalize without re-downloading.
            let (mut sock, _) = listener.accept().await.unwrap();
            let _req = read_http_request(&mut sock).await;
            let header = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.shutdown().await.unwrap();

            // Request 2: oversized .part -> 416 -> client truncates and retries from 0.
            let (mut sock, _) = listener.accept().await.unwrap();
            let _req = read_http_request(&mut sock).await;
            let header = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.shutdown().await.unwrap();

            // Request 3: clean retry from byte 0 -> 200 OK.
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut sock).await;
            assert!(extract_range_start(&req).is_none());
            let header =
                format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n");
            sock.write_all(header.as_bytes()).await.unwrap();
            sock.write_all(&payload_srv).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let client = build_asr_download_client("none");
        let cancel = CancelSignal::new();

        // Case A: .part already has full payload.
        let dir_a = tempfile::tempdir().unwrap();
        let dest_a = dir_a.path().join("complete.gguf");
        std::fs::write(part_path_for(&dest_a), &payload).unwrap();
        download_file_resumable(
            &client,
            &format!("http://{addr}/complete.gguf"),
            &dest_a,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&dest_a).unwrap(), payload);

        // Case B: .part is larger than remote file.
        let dir_b = tempfile::tempdir().unwrap();
        let dest_b = dir_b.path().join("oversized.gguf");
        std::fs::write(part_path_for(&dest_b), vec![0xFFu8; total + 512]).unwrap();
        download_file_resumable(
            &client,
            &format!("http://{addr}/oversized.gguf"),
            &dest_b,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&dest_b).unwrap(), payload);

        server.await.unwrap();
    }

    #[tokio::test]
    async fn download_retries_after_mid_stream_disconnect_and_resumes_seamlessly() {
        let payload: Vec<u8> = (0..24_576u32).map(|i| ((i * 13) % 251) as u8).collect();
        let total = payload.len();
        let cut1 = 7_000usize;
        let cut2 = 16_000usize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();

        let server = tokio::spawn(async move {
            // Attempt 1: send 200 OK with full Content-Length, write only cut1 bytes, then drop.
            {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                assert!(extract_range_start(&req).is_none());
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(header.as_bytes()).await.unwrap();
                sock.write_all(&payload_srv[..cut1]).await.unwrap();
                sock.flush().await.unwrap();
            }
            // Attempt 2: expect Range from cut1, write cut1..cut2, then drop.
            {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                let start = extract_range_start(&req).expect("expected Range on retry 1") as usize;
                assert_eq!(start, cut1);
                let remaining = total - start;
                let end = total - 1;
                let header = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {remaining}\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(header.as_bytes()).await.unwrap();
                sock.write_all(&payload_srv[start..cut2]).await.unwrap();
                sock.flush().await.unwrap();
            }
            // Attempt 3: expect Range from cut2, send the rest cleanly.
            {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                let start = extract_range_start(&req).expect("expected Range on retry 2") as usize;
                assert_eq!(start, cut2);
                let slice = &payload_srv[start..];
                let end = total - 1;
                let header = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    slice.len()
                );
                sock.write_all(header.as_bytes()).await.unwrap();
                sock.write_all(slice).await.unwrap();
                sock.shutdown().await.unwrap();
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        let client = build_asr_download_client("none");
        let cancel = CancelSignal::new();

        download_file_resumable(
            &client,
            &format!("http://{addr}/model.gguf"),
            &dest,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(!part_path_for(&dest).exists());
    }

    #[tokio::test]
    async fn download_progress_tracker_is_monotonic_across_files_and_retries() {
        let mut tracker = DownloadProgressTracker::new(vec![100_000, 900_000]);
        // Simulate resuming with 50 KB already in .part before network starts.
        tracker.seed_resumed_bytes(50_000);
        let mut emitted: Vec<(String, f64, u64, u64)> = Vec::new();

        let mut push = |stage: &str, res: Option<(f64, u64, u64)>| {
            if let Some((r, d, t)) = res {
                emitted.push((stage.to_string(), r, d, t));
            }
        };

        push(
            "downloading_binary",
            tracker.record("downloading_binary", 0, None, true),
        );
        // Actual binary size is 80 KB; progress must never move backwards from 50 KB.
        push(
            "downloading_binary",
            tracker.record("downloading_binary", 40_000, Some(80_000), true),
        );
        push(
            "downloading_binary",
            tracker.record("downloading_binary", 80_000, Some(80_000), true),
        );
        tracker.finish_current_file(80_000);

        // Transition to model file: must continue smoothly from binary completion, not reset to 0.
        push(
            "downloading_model",
            tracker.record("downloading_model", 0, Some(920_000), true),
        );
        push(
            "downloading_model",
            tracker.record("downloading_model", 400_000, Some(920_000), true),
        );
        // Simulate a retry reporting a lower byte offset transiently: must stay monotonic.
        push(
            "downloading_model",
            tracker.record("downloading_model", 200_000, Some(920_000), true),
        );
        push(
            "downloading_model",
            tracker.record("downloading_model", 920_000, Some(920_000), true),
        );

        assert!(emitted.len() >= 6);
        assert!(
            emitted[0].1 >= 0.05,
            "initial resumed progress should reflect .part bytes"
        );
        for pair in emitted.windows(2) {
            assert!(
                pair[1].1 + 1e-12 >= pair[0].1,
                "progress jumped backwards: {:?} -> {:?}",
                pair[0],
                pair[1]
            );
            assert!(
                pair[1].2 >= pair[0].2,
                "downloaded bytes jumped backwards: {:?} -> {:?}",
                pair[0],
                pair[1]
            );
        }
        assert!((emitted.last().unwrap().1 - 1.0).abs() < 1e-9);
    }

    #[test]
    fn download_progress_tracker_handles_unknown_total_chunked_streams() {
        let mut tracker = DownloadProgressTracker::new(vec![0]);

        // Initial chunked progress without Content-Length must not clamp bytes to 1 or latch ratio to 1.0.
        assert_eq!(
            tracker.record("downloading_audio", 10_000, None, false),
            Some((0.0, 10_000, 0))
        );

        // Small immediate delta below throttle threshold should be throttled (not bypassed by ratio >= 1.0).
        assert_eq!(
            tracker.record("downloading_audio", 20_000, None, false),
            None
        );

        // Forced emission preserves monotonic high_water_bytes and keeps ratio at 0.0 / total at 0.
        assert_eq!(
            tracker.record("downloading_audio", 15_000, None, true),
            Some((0.0, 20_000, 0))
        );

        // Byte delta >= PROGRESS_THROTTLE_BYTES triggers an emission while still reporting ratio 0.0.
        let next_bytes = 20_000 + PROGRESS_THROTTLE_BYTES;
        assert_eq!(
            tracker.record("downloading_audio", next_bytes, None, false),
            Some((0.0, next_bytes, 0))
        );

        // Once total becomes known, ratio must compute normally (proving high_water_ratio was not latched to 1.0).
        let known_total = next_bytes * 2;
        let (ratio, done, total) = tracker
            .record("downloading_audio", next_bytes, Some(known_total), true)
            .expect("forced emission");
        assert_eq!(done, next_bytes);
        assert_eq!(total, known_total);
        assert!(
            (ratio - 0.5).abs() < 1e-9,
            "expected ratio ~0.5 once total is known, got {ratio}"
        );
    }

    #[tokio::test]
    async fn download_416_cancel_during_head_probe_preserves_part_file() {
        let existing_bytes = b"already-downloaded-prefix-bytes".to_vec();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let cancel = Arc::new(CancelSignal::new());
        let cancel_srv = Arc::clone(&cancel);

        let server = tokio::spawn(async move {
            // Request 1: GET with Range -> 416 without Content-Range so client sends HEAD probe.
            let (mut sock1, _) = listener.accept().await.unwrap();
            let req1 = read_http_request(&mut sock1).await;
            assert!(req1.starts_with("GET "));
            let header =
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock1.write_all(header.as_bytes()).await.unwrap();
            sock1.shutdown().await.unwrap();

            // Request 2: HEAD probe -> cancel while HEAD is in flight and hold socket open briefly.
            let (mut sock2, _) = listener.accept().await.unwrap();
            let req2 = read_http_request(&mut sock2).await;
            assert!(req2.starts_with("HEAD "));
            cancel_srv.cancel();
            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model.gguf");
        let part = part_path_for(&dest);
        std::fs::write(&part, &existing_bytes).unwrap();

        let client = build_asr_download_client("none");
        let err = download_file_resumable(
            &client,
            &format!("http://{addr}/model.gguf"),
            &dest,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .expect_err("expected cancellation error");
        server.await.unwrap();

        assert!(
            matches!(err, AppError::Coded("asrCancelled")),
            "expected asrCancelled, got {err:?}"
        );
        assert!(part.exists(), ".part file must be preserved on cancel");
        assert_eq!(std::fs::read(&part).unwrap(), existing_bytes);
        assert!(!dest.exists());
    }

    #[tokio::test]
    async fn download_survives_more_than_four_disconnects_when_making_progress() {
        let payload: Vec<u8> = (0..14_000u32).map(|i| ((i * 17) % 251) as u8).collect();
        let total = payload.len();
        let chunk_step = 2_000usize; // 7 attempts = 6 mid-stream disconnects (> max_attempts=4).

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();
        let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let request_count_srv = Arc::clone(&request_count);

        let server = tokio::spawn(async move {
            loop {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                let attempt_idx =
                    request_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let start = extract_range_start(&req).unwrap_or(0) as usize;
                let send_end = (start + chunk_step).min(total);
                let end = total - 1;
                if start == 0 {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                } else {
                    let remaining = total - start;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {remaining}\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                }
                sock.write_all(&payload_srv[start..send_end]).await.unwrap();
                sock.flush().await.unwrap();
                if send_end >= total || attempt_idx > 16 {
                    let _ = sock.shutdown().await;
                    break;
                }
                // Drop socket early to simulate a mid-stream disconnect after forward progress.
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("large-model.gguf");
        let client = build_asr_download_client("none");
        let cancel = CancelSignal::new();

        download_file_resumable(
            &client,
            &format!("http://{addr}/large-model.gguf"),
            &dest,
            test_download_opts(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 7);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(!part_path_for(&dest).exists());
    }

    async fn drain_http_request(sock: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                return String::from_utf8_lossy(&buf).into_owned();
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if buf.len() > 64 * 1024 {
                return String::from_utf8_lossy(&buf).into_owned();
            }
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let content_len = header_str
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        let mut body_read = buf.len().saturating_sub(header_end);
        while body_read < content_len {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            body_read += n;
        }
        header_str
    }

    fn test_cloud_asr_config(provider: &str, base_url: String) -> PodcastAsrConfig {
        PodcastAsrConfig {
            mode: "cloud".to_string(),
            local_engine: default_local_engine(),
            language: "en".to_string(),
            cloud_provider: provider.to_string(),
            cloud_base_url: base_url,
            cloud_api_key: "test-key".to_string(),
            cloud_model: "whisper-1".to_string(),
            has_cloud_api_key: true,
        }
    }

    #[test]
    fn cloud_asr_max_concurrency_matches_presets() {
        assert_eq!(
            cloud_asr_max_concurrency(cloud_asr_preset("siliconflow")),
            4
        );
        assert_eq!(cloud_asr_max_concurrency(cloud_asr_preset("doubao")), 3);
        assert_eq!(cloud_asr_max_concurrency(cloud_asr_preset("groq")), 3);
        assert_eq!(cloud_asr_max_concurrency(cloud_asr_preset("openai")), 3);
        assert_eq!(cloud_asr_max_concurrency(cloud_asr_preset("custom")), 3);
    }

    #[tokio::test]
    async fn transcribe_cloud_samples_empty_returns_empty_without_progress() {
        let client = Client::builder().no_proxy().build().unwrap();
        let cfg = test_cloud_asr_config("siliconflow", "http://127.0.0.1:1/v1".to_string());
        let cancel = CancelSignal::new();
        let mut progress_calls = 0usize;
        let cues = transcribe_cloud_samples(&client, &cfg, &[], &cancel, |_| {
            progress_calls += 1;
        })
        .await
        .unwrap();
        assert!(cues.is_empty());
        assert_eq!(progress_calls, 0);
    }

    #[tokio::test]
    async fn transcribe_cloud_samples_bounded_concurrency_and_out_of_order_sorting() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let peak_active = Arc::new(AtomicUsize::new(0));
        let req_seq = Arc::new(AtomicUsize::new(0));

        let active_srv = Arc::clone(&active);
        let peak_srv = Arc::clone(&peak_active);
        let seq_srv = Arc::clone(&req_seq);
        let server = tokio::spawn(async move {
            for _ in 0..8 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let active_c = Arc::clone(&active_srv);
                let peak_c = Arc::clone(&peak_srv);
                let seq_c = Arc::clone(&seq_srv);
                tokio::spawn(async move {
                    let _ = drain_http_request(&mut sock).await;
                    let cur = active_c.fetch_add(1, Ordering::SeqCst) + 1;
                    peak_c.fetch_max(cur, Ordering::SeqCst);
                    let id = seq_c.fetch_add(1, Ordering::SeqCst);
                    // Stagger delays so later requests finish out of order while
                    // keeping multiple requests concurrently in flight.
                    let delay_ms = match id % 4 {
                        0 => 110,
                        1 => 85,
                        2 => 65,
                        _ => 45,
                    };
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    let body = format!(
                        r#"{{"segments":[{{"start":1.0,"end":2.0,"text":"chunk-{id}"}}]}}"#
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                    active_c.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });

        // 8 chunks of 20 s at 16 kHz for siliconflow (max_concurrency = 4).
        let samples = vec![0.0f32; (ASR_SAMPLE_RATE as usize) * 20 * 8];
        let client = Client::builder().no_proxy().build().unwrap();
        let cfg = test_cloud_asr_config("siliconflow", format!("http://{addr}/v1"));
        let cancel = CancelSignal::new();
        let mut progress = Vec::new();
        let started = Instant::now();
        let cues = transcribe_cloud_samples(&client, &cfg, &samples, &cancel, |p| {
            progress.push(p);
        })
        .await
        .unwrap();
        let elapsed = started.elapsed();
        server.await.unwrap();

        let peak = peak_active.load(Ordering::SeqCst);
        assert!(
            (2..=4).contains(&peak),
            "expected bounded concurrency in 2..=4, got peak={peak} (elapsed={elapsed:?})"
        );
        assert_eq!(progress.len(), 8);
        for (i, p) in progress.iter().enumerate() {
            let expected = (i + 1) as f64 / 8.0;
            assert!(
                (*p - expected).abs() < 1e-9,
                "expected monotonic progress {expected} at step {i}, got {p}"
            );
        }
        assert_eq!(cues.len(), 8);
        for pair in cues.windows(2) {
            assert!(
                pair[0].start_sec <= pair[1].start_sec,
                "cues must be sorted by start_sec: {} > {}",
                pair[0].start_sec,
                pair[1].start_sec
            );
        }
        assert!((cues[0].start_sec - 1.0).abs() < 1e-6);
        assert!((cues[7].start_sec - 141.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn transcribe_cloud_samples_propagates_cancellation_and_aborts_inflight() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let cancel = Arc::new(CancelSignal::new());
        let cancel_srv = Arc::clone(&cancel);

        let _server = tokio::spawn(async move {
            let mut accepted = 0usize;
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                accepted += 1;
                let cancel_c = Arc::clone(&cancel_srv);
                tokio::spawn(async move {
                    let _ = drain_http_request(&mut sock).await;
                    if accepted == 1 {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        cancel_c.cancel();
                    }
                    // Hold socket open so the test verifies prompt abort on cancel.
                    tokio::time::sleep(Duration::from_secs(5)).await;
                });
            }
        });

        let samples = vec![0.0f32; (ASR_SAMPLE_RATE as usize) * 20 * 6];
        let client = Client::builder().no_proxy().build().unwrap();
        let cfg = test_cloud_asr_config("siliconflow", format!("http://{addr}/v1"));
        let started = Instant::now();
        let err = transcribe_cloud_samples(&client, &cfg, &samples, &cancel, |_| {})
            .await
            .expect_err("expected cancellation error");
        assert!(
            matches!(err, AppError::Coded("asrCancelled")),
            "expected asrCancelled, got {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "cancellation should abort in-flight uploads promptly, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn transcribe_cloud_samples_fail_fast_aborts_remaining_chunks() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(AtomicUsize::new(0));
        let seen_srv = Arc::clone(&seen);

        let _server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let idx = seen_srv.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let _ = drain_http_request(&mut sock).await;
                    if idx == 0 {
                        let body = r#"{"error":"invalid api key"}"#;
                        let resp = format!(
                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    } else {
                        // Other in-flight chunks stall; fail-fast must abort them immediately.
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                });
            }
        });

        let samples = vec![0.0f32; (ASR_SAMPLE_RATE as usize) * 20 * 6];
        let client = Client::builder().no_proxy().build().unwrap();
        let cfg = test_cloud_asr_config("siliconflow", format!("http://{addr}/v1"));
        let cancel = CancelSignal::new();
        let started = Instant::now();
        let err = transcribe_cloud_samples(&client, &cfg, &samples, &cancel, |_| {})
            .await
            .expect_err("expected auth failure");
        assert!(
            matches!(err, AppError::CodedDetail("asrAuthFailed", _)),
            "expected asrAuthFailed, got {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "fail-fast should abort remaining chunks promptly, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn transcribe_and_download_resumable_block_ssrf_targets() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let _ = drain_http_request(&mut sock).await;
                    let resp =
                        "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest";
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let client = build_asr_download_client("none");
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_cloud_asr_config("siliconflow", "https://api.siliconflow.cn/v1".to_string());

        for bad in [
            format!("http://{addr}/asr-ssrf-marker.mp3"),
            format!("http://127.0.0.1:{}/asr-ssrf-redirect", addr.port()),
            "http://[::1]/ep.mp3".to_string(),
            "http://localhost/ep.mp3".to_string(),
            "http://10.0.0.1/ep.mp3".to_string(),
            "http://169.254.169.254/latest/meta-data/".to_string(),
            "file:///etc/passwd".to_string(),
        ] {
            let cancel = Arc::new(CancelSignal::new());
            assert!(
                transcribe_audio_url(&client, tmp.path(), &bad, &cfg, "ssrf-test", cancel, |_| {})
                    .await
                    .is_err(),
                "transcribe_audio_url must block {bad}"
            );

            let cancel2 = CancelSignal::new();
            let dest = tmp.path().join("blocked.mp3");
            assert!(
                download_file_resumable(
                    &client,
                    &bad,
                    &dest,
                    DownloadOptions::default(),
                    &cancel2,
                    |_, _| {},
                )
                .await
                .is_err(),
                "download_file_resumable must block {bad}"
            );
        }

        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "loopback listener must receive 0 hits"
        );
        server.abort();
    }

    #[tokio::test]
    async fn send_asr_validated_request_handles_non_redirect_3xx_and_location_edge_cases() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let req = read_http_request(&mut sock).await;
                    let path = req.split_whitespace().nth(1).unwrap_or_default();
                    let resp = match path {
                        "/r304" => {
                            "HTTP/1.1 304 Not Modified\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                .to_string()
                        }
                        "/r300" => {
                            "HTTP/1.1 300 Multiple Choices\r\nContent-Length: 7\r\nConnection: close\r\n\r\nchoices"
                                .to_string()
                        }
                        "/r302-missing" => {
                            "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                .to_string()
                        }
                        "/r302-tab" => {
                            "HTTP/1.1 302 Found\r\nLocation: /models/\tbad.bin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                .to_string()
                        }
                        "/r302-trimmed-utf8" => {
                            "HTTP/1.1 302 Found\r\nlocation:   /models/模型.bin  \r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                .to_string()
                        }
                        "/models/%E6%A8%A1%E5%9E%8B.bin" => {
                            "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nutf8-ok"
                                .to_string()
                        }
                        _ => {
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                .to_string()
                        }
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let client = build_asr_download_client("none");
        let base = format!("http://{addr}");

        // 304 and 300 without Location return Ok(resp) cleanly instead of missing-Location error.
        let r304 = send_asr_validated_request(
            &client,
            reqwest::Method::GET,
            &format!("{base}/r304"),
            None,
            true,
        )
        .await
        .expect("304 without Location must not fail as redirect");
        assert_eq!(r304.status(), reqwest::StatusCode::NOT_MODIFIED);

        let r300 = send_asr_validated_request(
            &client,
            reqwest::Method::GET,
            &format!("{base}/r300"),
            None,
            true,
        )
        .await
        .expect("300 without Location must not fail as redirect");
        assert_eq!(r300.status(), reqwest::StatusCode::MULTIPLE_CHOICES);

        // 302 missing Location or containing control char fails cleanly.
        for path in ["/r302-missing", "/r302-tab"] {
            let err = send_asr_validated_request(
                &client,
                reqwest::Method::GET,
                &format!("{base}{path}"),
                None,
                true,
            )
            .await
            .expect_err(&format!("{path} must fail"));
            assert!(
                err.contains("redirect missing Location header"),
                "unexpected error for {path}: {err}"
            );
        }

        // Trimmed lowercase UTF-8 Location header succeeds.
        let r_utf8 = send_asr_validated_request(
            &client,
            reqwest::Method::GET,
            &format!("{base}/r302-trimmed-utf8"),
            None,
            true,
        )
        .await
        .expect("trimmed lowercase UTF-8 Location should succeed");
        assert_eq!(r_utf8.status(), reqwest::StatusCode::OK);
        assert_eq!(r_utf8.text().await.unwrap(), "utf8-ok");

        server.abort();
    }

    #[tokio::test]
    async fn save_asr_config_tinyasr_persists_reflects_in_status_and_dispatches_to_tinyasr() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = db::open(&tmp.path().join("asr_tinyasr.db")).unwrap();
        let models_dir = tmp.path().join("models");
        std::fs::create_dir_all(&models_dir).unwrap();

        let saved = save_asr_config(
            &conn,
            &PodcastAsrConfigInput {
                mode: "local".to_string(),
                local_engine: Some("tinyasr".to_string()),
                language: "zh".to_string(),
                cloud_provider: "doubao".to_string(),
                cloud_base_url: String::new(),
                cloud_model: String::new(),
                cloud_api_key: None,
            },
        )
        .expect("save_asr_config should succeed");
        assert_eq!(saved.mode, "local");
        assert_eq!(saved.local_engine, "tinyasr");
        assert_eq!(saved.language, "zh");

        // Reload directly from SQLite to confirm persistence.
        let loaded = load_asr_config(&conn);
        assert_eq!(loaded.local_engine, "tinyasr");
        assert_eq!(loaded.language, "zh");

        // inspect_asr_status_for_config reflects TinyASR as active and not yet ready.
        let status_missing = inspect_asr_status_for_config(&models_dir, &loaded);
        assert_eq!(status_missing.active_local_engine, "tinyasr");
        assert!(!status_missing.tinyasr_ready);

        // transcribe_audio_url must dispatch to TinyASR (failing on missing silero_vad.onnx,
        // NOT attempting Qwen3/CrispASR download or binary lookup).
        let client = build_asr_download_client("none");
        let cancel = Arc::new(CancelSignal::new());
        let err = transcribe_audio_url(
            &client,
            &models_dir,
            "https://example.com/episode.mp3",
            &loaded,
            "run-tinyasr-dispatch-1",
            Arc::clone(&cancel),
            |_| {},
        )
        .await
        .expect_err("should fail with TinyASR missing VAD error");
        let msg = err.to_string();
        assert!(
            msg.contains("TinyASR VAD model (silero_vad.onnx)"),
            "expected TinyASR dispatch error, got: {msg}"
        );

        // Install VAD only -> must fail on missing TinyASR language pack for 'zh'.
        let tiny_dir = tinyasr::tinyasr_models_dir(&models_dir);
        std::fs::create_dir_all(&tiny_dir).unwrap();
        std::fs::write(tiny_dir.join("silero_vad.onnx"), b"vad-stub").unwrap();
        let status_vad_only = inspect_asr_status_for_config(&models_dir, &loaded);
        assert_eq!(status_vad_only.active_local_engine, "tinyasr");
        assert!(!status_vad_only.tinyasr_ready);

        let err_lang = transcribe_audio_url(
            &client,
            &models_dir,
            "https://example.com/episode.mp3",
            &loaded,
            "run-tinyasr-dispatch-2",
            Arc::clone(&cancel),
            |_| {},
        )
        .await
        .expect_err("should fail with TinyASR missing language pack error");
        assert!(
            err_lang
                .to_string()
                .contains("TinyASR language model pack is not installed for 'zh'"),
            "unexpected error: {err_lang}"
        );

        // Install zh.tzf -> inspect_asr_status_for_config reports tinyasr_ready = true.
        std::fs::write(tiny_dir.join("zh.tzf"), b"zh-stub").unwrap();
        let status_ready = inspect_asr_status_for_config(&models_dir, &loaded);
        assert_eq!(status_ready.active_local_engine, "tinyasr");
        assert!(status_ready.tinyasr_ready);
    }
}
