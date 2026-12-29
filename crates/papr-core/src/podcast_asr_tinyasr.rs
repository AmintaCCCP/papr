//! Built-in TinyASR (`dkaraush/tinyasr`) in-process local transcription engine.
//!
//! Manages on-demand downloads of per-language `.tzf` acoustic models,
//! `silero_vad.onnx`, and optional `tinylid.bin` into `<models_dir>/asr/tinyasr/`,
//! runs `tinyasr::Models` / `tinyasr::Transcription` / `tinyasr::lid::Model`
//! directly in-process on a blocking worker thread, and aggregates word-level
//! output into sentence-level [`PodcastTranscriptCue`]s.

use crate::ai::CancelSignal;
use crate::error::{AppError, AppResult};
use crate::models::PodcastTranscriptCue;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// Default Hugging Face base URL for official `TelegramMessenger/TinyASR` model packs.
pub const DEFAULT_MODELS_BASE_URL: &str =
    "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models";

/// Connect and chunk timeouts for TinyASR downloads.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound for a single TinyASR pack download (200 MiB).
const MAX_PACK_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
const TARGET_SAMPLE_RATE: u32 = 16_000;

/// Serializes TinyASR pack installs so concurrent downloads cannot race.
static TINYASR_ASSET_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Static metadata for a built-in TinyASR model or runtime support pack.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TinyAsrPackMeta {
    pub id: &'static str,
    /// `"core"` (VAD / LID) or `"language"` (`.tzf` acoustic model).
    pub kind: &'static str,
    pub remote_file: &'static str,
    pub local_file: &'static str,
    pub languages: &'static [&'static str],
    pub expected_size_mb: f64,
    pub estimated_bytes: u64,
}

/// Built-in catalog of TinyASR support files and language packs.
pub const TINYASR_PACKS: &[TinyAsrPackMeta] = &[
    TinyAsrPackMeta {
        id: "vad",
        kind: "core",
        remote_file: "silero_vad.onnx.gz",
        local_file: "silero_vad.onnx",
        languages: &[],
        expected_size_mb: 1.9,
        estimated_bytes: 2_000_000,
    },
    TinyAsrPackMeta {
        id: "lid",
        kind: "core",
        remote_file: "tinylid.bin.gz",
        local_file: "tinylid.bin",
        languages: &[],
        expected_size_mb: 3.7,
        estimated_bytes: 3_900_000,
    },
    TinyAsrPackMeta {
        id: "zh",
        kind: "language",
        remote_file: "zh.tzf.gz",
        local_file: "zh.tzf",
        languages: &["zh"],
        expected_size_mb: 36.0,
        estimated_bytes: 37_748_736,
    },
    TinyAsrPackMeta {
        id: "en-es-it-pt",
        kind: "language",
        remote_file: "en-es-it-pt.tzf.gz",
        local_file: "en-es-it-pt.tzf",
        languages: &["en", "es", "it", "pt"],
        expected_size_mb: 31.0,
        estimated_bytes: 32_505_856,
    },
    TinyAsrPackMeta {
        id: "ja",
        kind: "language",
        remote_file: "ja.tzf.gz",
        local_file: "ja.tzf",
        languages: &["ja"],
        expected_size_mb: 37.0,
        estimated_bytes: 38_797_312,
    },
    TinyAsrPackMeta {
        id: "ko",
        kind: "language",
        remote_file: "ko.tzf.gz",
        local_file: "ko.tzf",
        languages: &["ko"],
        expected_size_mb: 37.0,
        estimated_bytes: 38_797_312,
    },
    TinyAsrPackMeta {
        id: "fr-de",
        kind: "language",
        remote_file: "fr-de.tzf.gz",
        local_file: "fr-de.tzf",
        languages: &["fr", "de"],
        expected_size_mb: 31.0,
        estimated_bytes: 32_505_856,
    },
    TinyAsrPackMeta {
        id: "ru-be-uk-bg-mk-sr",
        kind: "language",
        remote_file: "ru-be-uk-bg-mk-sr.tzf.gz",
        local_file: "ru-be-uk-bg-mk-sr.tzf",
        languages: &["ru", "be", "uk", "bg", "mk", "sr"],
        expected_size_mb: 34.0,
        estimated_bytes: 35_651_584,
    },
];

/// Installed status of a single TinyASR pack.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TinyAsrPackStatus {
    pub id: String,
    pub kind: String,
    pub remote_file: String,
    pub local_file: String,
    pub languages: Vec<String>,
    pub expected_size_mb: f64,
    pub installed: bool,
    pub size_bytes: u64,
}

/// Overall status of built-in TinyASR model packs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TinyAsrStatus {
    pub embedded: bool,
    pub vad_installed: bool,
    pub models_dir: String,
    pub total_size_bytes: u64,
    pub packs: Vec<TinyAsrPackStatus>,
}

/// Root directory for TinyASR models (`<models_dir>/asr/tinyasr`).
pub fn tinyasr_models_dir(models_dir: &Path) -> PathBuf {
    super::asr_root_dir(models_dir).join("tinyasr")
}

/// Look up a built-in pack by its id (e.g. `"zh"`, `"en-es-it-pt"`, `"vad"`, `"lid"`).
pub fn find_pack(pack_id: &str) -> Option<&'static TinyAsrPackMeta> {
    let trimmed = pack_id.trim();
    TINYASR_PACKS
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(trimmed))
}

/// Look up the language pack that covers a given language code (e.g. `"en"` -> `"en-es-it-pt"`).
pub fn find_pack_for_language(language: &str) -> Option<&'static TinyAsrPackMeta> {
    let norm = language
        .trim()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if norm.is_empty() || norm == "auto" {
        return None;
    }
    TINYASR_PACKS.iter().find(|p| {
        p.kind == "language"
            && p.languages
                .iter()
                .any(|lang| lang.eq_ignore_ascii_case(&norm))
    })
}

/// Build the download URL for a TinyASR pack, honoring an optional custom mirror/base URL.
///
/// Intentionally imposes no SSRF / loopback / LAN host restrictions so users can
/// point to self-hosted or local-network mirrors.
pub fn pack_download_url(pack: &TinyAsrPackMeta, base_url_override: Option<&str>) -> String {
    let base = base_url_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_MODELS_BASE_URL)
        .trim_end_matches('/');
    format!("{base}/{}", pack.remote_file)
}

/// Inspect installed status for all TinyASR catalog packs.
pub fn inspect_tinyasr_status(models_dir: &Path) -> TinyAsrStatus {
    let root = tinyasr_models_dir(models_dir);
    let mut total_size_bytes = 0u64;
    let mut vad_installed = false;

    let mut packs = Vec::with_capacity(TINYASR_PACKS.len());
    for pack in TINYASR_PACKS {
        let path = root.join(pack.local_file);
        let size_bytes = std::fs::metadata(&path)
            .ok()
            .filter(|m| m.is_file() && m.len() > 0)
            .map(|m| m.len())
            .unwrap_or(0);
        let installed = size_bytes > 0;
        if pack.id == "vad" {
            vad_installed = installed;
        }
        if installed {
            total_size_bytes = total_size_bytes.saturating_add(size_bytes);
        }
        packs.push(TinyAsrPackStatus {
            id: pack.id.to_string(),
            kind: pack.kind.to_string(),
            remote_file: pack.remote_file.to_string(),
            local_file: pack.local_file.to_string(),
            languages: pack.languages.iter().map(|s| (*s).to_string()).collect(),
            expected_size_mb: pack.expected_size_mb,
            installed,
            size_bytes,
        });
    }

    TinyAsrStatus {
        embedded: true,
        vad_installed,
        models_dir: root.to_string_lossy().into_owned(),
        total_size_bytes,
        packs,
    }
}

/// Check whether the required Silero VAD model (`silero_vad.onnx`) is installed.
pub fn has_vad_model(models_dir: &Path) -> bool {
    let vad = tinyasr_models_dir(models_dir).join("silero_vad.onnx");
    vad.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
}

/// Check whether at least one matching `.tzf` model is installed for `language`
/// (or any `.tzf` model when `language` is `"auto"`).
pub fn has_language_model_for(models_dir: &Path, language: &str) -> bool {
    let root = tinyasr_models_dir(models_dir);
    let lang = language.trim();
    if !lang.is_empty() && !lang.eq_ignore_ascii_case("auto") {
        if let Some(pack) = find_pack_for_language(lang) {
            let p = root.join(pack.local_file);
            if p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
                return true;
            }
        }
        let direct = root.join(format!("{}.tzf", lang.to_ascii_lowercase()));
        return direct.metadata().is_ok_and(|m| m.is_file() && m.len() > 0);
    }
    std::fs::read_dir(&root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            let p = entry.path();
            p.extension().is_some_and(|e| e == "tzf")
                && p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
        })
}

/// Build an HTTP client for TinyASR downloads that honors `net_proxy`, follows
/// redirects, disables transparent gzip decoding (so `.gz` archives arrive raw
/// with exact byte counts), and imposes NO SSRF/LAN restrictions.
pub fn build_tinyasr_download_client(proxy: &str) -> Client {
    let mut builder = Client::builder()
        .use_rustls_tls()
        .redirect(reqwest::redirect::Policy::limited(10))
        .no_gzip()
        .no_brotli()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT);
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
        .expect("failed to build TinyASR download client")
}

/// Acquire the TinyASR asset lock while remaining responsive to cancellation.
async fn acquire_tinyasr_lock(
    cancel: &CancelSignal,
) -> AppResult<tokio::sync::MutexGuard<'static, ()>> {
    let lock: &'static tokio::sync::Mutex<()> = &TINYASR_ASSET_LOCK;
    tokio::select! {
        guard = lock.lock() => Ok(guard),
        _ = cancel.cancelled() => Err(AppError::code("asrCancelled")),
    }
}

/// Validate that a download URL uses `http` or `https` (no SSRF host blocking).
fn validate_http_url(url: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(url).map_err(|e| AppError::other(format!("invalid url: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(AppError::other(format!(
            "unsupported download URL scheme: {other}"
        ))),
    }
}

/// Stream a URL directly to `dest` (using a `.part` staging file) with
/// cancellation and progress callbacks. Intentionally permits LAN, loopback,
/// and custom mirror URLs without SSRF filtering.
async fn stream_download_file(
    client: &Client,
    url: &str,
    dest: &Path,
    max_bytes: u64,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<u64> {
    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }
    let parsed = validate_http_url(url)?;

    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| AppError::other(format!("create tinyasr dir: {e}")))?;
    }

    let part = super::part_path_for(dest);
    let req = client
        .get(parsed.as_str())
        .header(reqwest::header::ACCEPT_ENCODING, "identity");

    let mut resp = tokio::select! {
        r = tokio::time::timeout(DOWNLOAD_REQUEST_TIMEOUT, req.send()) => match r {
            Ok(Ok(resp)) => resp,
            Ok(Err(e)) => return Err(AppError::other(format!("download request: {e}"))),
            Err(_) => return Err(AppError::other("download request timed out")),
        },
        _ = cancel.cancelled() => return Err(AppError::code("asrCancelled")),
    };

    if !resp.status().is_success() {
        return Err(AppError::other(format!(
            "download failed: HTTP {}",
            resp.status()
        )));
    }

    let total = resp.content_length().filter(|&n| n > 0);
    if let Some(len) = total {
        if len > max_bytes {
            return Err(AppError::other(format!(
                "download exceeds maximum allowed size ({len} > {max_bytes} bytes)"
            )));
        }
    }

    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|e| AppError::other(format!("create partial file: {e}")))?;
    let mut downloaded = 0u64;
    on_progress(0, total);

    loop {
        if cancel.is_cancelled() {
            drop(file);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(AppError::code("asrCancelled"));
        }
        let next = tokio::select! {
            c = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, resp.chunk()) => match c {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(e)) => {
                    drop(file);
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(AppError::other(format!("download stream: {e}")));
                }
                Err(_) => {
                    drop(file);
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(AppError::other("download stream timed out"));
                }
            },
            _ = cancel.cancelled() => {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(AppError::code("asrCancelled"));
            }
        };
        let Some(chunk) = next else { break };
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > max_bytes {
            drop(file);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(AppError::other("download exceeded size limit"));
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| AppError::other(format!("write download: {e}")))?;
        on_progress(downloaded, total);
    }

    file.flush()
        .await
        .map_err(|e| AppError::other(format!("flush download: {e}")))?;
    drop(file);

    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(AppError::other("downloaded file is empty"));
    }

    tokio::fs::rename(&part, dest)
        .await
        .map_err(|e| AppError::other(format!("commit download: {e}")))?;
    on_progress(downloaded, total.or(Some(downloaded)));
    Ok(downloaded)
}

/// Decompress a `.gz` file to `dest` via a temporary sibling file and atomic rename.
fn decompress_gzip_file(gz_path: &Path, dest: &Path) -> AppResult<u64> {
    let input = std::fs::File::open(gz_path)
        .map_err(|e| AppError::other(format!("open gzip archive: {e}")))?;
    let mut decoder = flate2::read::GzDecoder::new(input);
    let tmp = dest.with_extension(format!("tmp-{}", super::generate_uuid_v4()));
    let _tmp_guard = super::TempPathGuard::file(tmp.clone());

    let mut out = std::fs::File::create(&tmp)
        .map_err(|e| AppError::other(format!("create decompressed file: {e}")))?;
    let written = std::io::copy(&mut decoder, &mut out)
        .map_err(|e| AppError::other(format!("decompress gzip: {e}")))?;
    std::io::Write::flush(&mut out)
        .map_err(|e| AppError::other(format!("flush decompressed file: {e}")))?;
    drop(out);

    if written == 0 {
        return Err(AppError::other("decompressed model file is empty"));
    }
    if dest.exists() {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::rename(&tmp, dest)
        .map_err(|e| AppError::other(format!("install decompressed file: {e}")))?;
    Ok(written)
}

/// Check if a file starts with the gzip magic header (`0x1f 0x8b`).
fn is_gzip_file(path: &Path) -> bool {
    let mut magic = [0u8; 2];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut magic))
        .is_ok()
        && magic == [0x1f, 0x8b]
}

/// Download a TinyASR pack (e.g. `"zh"`, `"en-es-it-pt"`, `"vad"`, `"lid"`),
/// automatically gunzipping `.gz` files into `<models_dir>/asr/tinyasr/<local_file>`.
pub async fn download_tinyasr_pack(
    client: &Client,
    models_dir: &Path,
    pack_id: &str,
    base_url_override: Option<&str>,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<PathBuf> {
    let pack = find_pack(pack_id).ok_or_else(|| {
        AppError::coded_detail("asrModelDownloadFailed", format!("unknown pack: {pack_id}"))
    })?;
    let _guard = acquire_tinyasr_lock(cancel).await?;

    let root = tinyasr_models_dir(models_dir);
    let dest = root.join(pack.local_file);
    let downloaded_archive = root.join(format!(
        "{}.dl-{}",
        pack.remote_file,
        super::generate_uuid_v4()
    ));
    let _archive_guard = super::TempPathGuard::file(downloaded_archive.clone());

    let url = pack_download_url(pack, base_url_override);
    stream_download_file(
        client,
        &url,
        &downloaded_archive,
        MAX_PACK_DOWNLOAD_BYTES,
        cancel,
        &mut on_progress,
    )
    .await?;

    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }

    let src = downloaded_archive.clone();
    let dst = dest.clone();
    let expect_gz = pack.remote_file.ends_with(".gz");
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        if expect_gz || is_gzip_file(&src) {
            decompress_gzip_file(&src, &dst)?;
        } else {
            if dst.exists() {
                let _ = std::fs::remove_file(&dst);
            }
            std::fs::rename(&src, &dst)
                .map_err(|e| AppError::other(format!("install model file: {e}")))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::other(format!("decompress task: {e}")))??;

    Ok(dest)
}

/// Delete a single TinyASR pack by id or `"all"` to remove all cached TinyASR packs and staging files.
pub fn delete_tinyasr_pack(models_dir: &Path, pack_id: &str) -> AppResult<TinyAsrStatus> {
    let root = tinyasr_models_dir(models_dir);
    let trimmed = pack_id.trim();

    if trimmed.eq_ignore_ascii_case("all") || trimmed == "*" {
        for pack in TINYASR_PACKS {
            let p = root.join(pack.local_file);
            if p.exists() {
                std::fs::remove_file(&p).map_err(|e| {
                    AppError::other(format!("delete tinyasr pack {}: {e}", pack.id))
                })?;
            }
            let part = super::part_path_for(&p);
            if part.exists() {
                let _ = std::fs::remove_file(&part);
            }
        }
        // Clean up any stray `.part` or `.dl-*` staging files in the tinyasr dir.
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".part")
                        || name.contains(".dl-")
                        || name.contains(".tmp-")
                        || name.starts_with("tinyasr-cli")
                    {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
    } else if let Some(pack) = find_pack(trimmed) {
        let p = root.join(pack.local_file);
        if p.exists() {
            std::fs::remove_file(&p)
                .map_err(|e| AppError::other(format!("delete tinyasr pack {}: {e}", pack.id)))?;
        }
        let part = super::part_path_for(&p);
        if part.exists() {
            let _ = std::fs::remove_file(&part);
        }
    } else {
        return Err(AppError::other(format!("unknown tinyasr pack: {pack_id}")));
    }

    Ok(inspect_tinyasr_status(models_dir))
}

// ─────────────────── Word Aggregation ───────────────────

/// A single word item produced by TinyASR.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TinyAsrWord {
    pub text: String,
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub join: bool,
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF // Hiragana / Katakana
            | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0xFF00..=0xFFEF // Fullwidth forms
    )
}

fn is_closing_or_attached_punct(c: char) -> bool {
    matches!(
        c,
        ',' | '.'
            | '!'
            | '?'
            | ';'
            | ':'
            | '。'
            | '，'
            | '！'
            | '？'
            | '、'
            | '；'
            | '：'
            | ')'
            | ']'
            | '}'
            | '”'
            | '’'
            | '」'
            | '』'
            | '》'
    )
}

fn ends_sentence(text: &str) -> bool {
    let trimmed = text.trim_end_matches(|c: char| {
        matches!(c, '"' | '\'' | '”' | '’' | ')' | ']' | '」' | '』' | '》')
    });
    trimmed
        .chars()
        .last()
        .is_some_and(|c| matches!(c, '.' | '!' | '?' | '。' | '！' | '？'))
}

/// Aggregate word-level TinyASR tokens into sentence-level [`PodcastTranscriptCue`]s.
///
/// Handles:
/// - `join: true` subwords (concatenated without whitespace)
/// - CJK character adjacency (no spurious spaces between CJK tokens)
/// - Sentence-ending punctuation (`.`, `!`, `?`, `。`, `！`, `？`)
/// - Long silence pauses (`>= 1.2s` gap) and maximum cue duration/length caps
pub fn aggregate_words_to_cues(words: &[TinyAsrWord]) -> Vec<PodcastTranscriptCue> {
    const MAX_PAUSE_SEC: f64 = 1.2;
    const MAX_CUE_DURATION_SEC: f64 = 12.0;
    const MAX_CUE_CHARS: usize = 120;

    let mut cues: Vec<PodcastTranscriptCue> = Vec::new();
    let mut buf = String::new();
    let mut cue_start: Option<f64> = None;
    let mut cue_end: f64 = 0.0;

    let flush = |cues: &mut Vec<PodcastTranscriptCue>,
                 buf: &mut String,
                 cue_start: &mut Option<f64>,
                 cue_end: f64| {
        let text = buf.trim().to_string();
        if let Some(start) = cue_start.take() {
            if !text.is_empty() {
                cues.push(PodcastTranscriptCue {
                    start_sec: start.max(0.0),
                    end_sec: cue_end.max(start.max(0.0) + 0.05),
                    speaker: None,
                    text,
                });
            }
        }
        buf.clear();
    };

    for word in words {
        let token = word.text.trim();
        if token.is_empty() {
            continue;
        }
        let w_start = word.start.max(0.0);
        let w_end = word.end.max(w_start);

        if let Some(cur_start) = cue_start {
            let gap = w_start - cue_end;
            let cur_dur = cue_end - cur_start;
            let cur_chars = buf.chars().count();
            if gap >= MAX_PAUSE_SEC || cur_dur >= MAX_CUE_DURATION_SEC || cur_chars >= MAX_CUE_CHARS
            {
                flush(&mut cues, &mut buf, &mut cue_start, cue_end);
            }
        }

        if cue_start.is_none() {
            cue_start = Some(w_start);
            cue_end = w_end;
            buf.push_str(token);
        } else {
            let prev_char = buf.chars().last();
            let next_char = token.chars().next();
            let needs_space = !word.join
                && !next_char.is_some_and(is_closing_or_attached_punct)
                && !prev_char.is_some_and(is_cjk_char)
                && !next_char.is_some_and(is_cjk_char);
            if needs_space {
                buf.push(' ');
            }
            buf.push_str(token);
            cue_end = cue_end.max(w_end);
        }

        if ends_sentence(&buf) {
            flush(&mut cues, &mut buf, &mut cue_start, cue_end);
        }
    }

    flush(&mut cues, &mut buf, &mut cue_start, cue_end);
    cues
}

// ─────────────────── In-Process TinyASR Inference ───────────────────

/// Read a 16 kHz mono 16-bit PCM WAV file into normalized `f32` samples in `[-1.0, 1.0]`.
fn read_wav_16k_mono(path: &Path) -> AppResult<Vec<f32>> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| AppError::coded_detail("asrLocalFailed", format!("open WAV: {e}")))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| AppError::coded_detail("asrLocalFailed", format!("read WAV: {e}")))?;

    if buf.len() < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        return Err(AppError::coded_detail(
            "asrLocalFailed",
            "input is not a valid RIFF/WAVE file",
        ));
    }

    let mut pos = 12usize;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= buf.len() {
        let id = &buf[pos..pos + 4];
        let size =
            u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
        pos += 8;
        if pos + size > buf.len() {
            break;
        }
        if id == b"fmt " && size >= 16 {
            let audio_format = u16::from_le_bytes([buf[pos], buf[pos + 1]]);
            if audio_format != 1 {
                return Err(AppError::coded_detail(
                    "asrLocalFailed",
                    format!("unsupported WAV audio format {audio_format} (expected PCM = 1)"),
                ));
            }
            channels = u16::from_le_bytes([buf[pos + 2], buf[pos + 3]]);
            sample_rate =
                u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
            bits_per_sample = u16::from_le_bytes([buf[pos + 14], buf[pos + 15]]);
        } else if id == b"data" {
            data_slice = Some(&buf[pos..pos + size]);
            break;
        }
        pos += size + (size % 2);
    }

    if channels != 1 || sample_rate != TARGET_SAMPLE_RATE || bits_per_sample != 16 {
        return Err(AppError::coded_detail(
            "asrLocalFailed",
            format!(
                "expected 16 kHz mono 16-bit PCM WAV, got {} Hz / {} ch / {}-bit",
                sample_rate, channels, bits_per_sample
            ),
        ));
    }

    let data = data_slice
        .ok_or_else(|| AppError::coded_detail("asrLocalFailed", "WAV file missing data chunk"))?;
    let mut samples = Vec::with_capacity(data.len() / 2);
    for &[lo, hi] in data.as_chunks::<2>().0 {
        let s = i16::from_le_bytes([lo, hi]);
        samples.push(f32::from(s) / 32768.0);
    }
    Ok(samples)
}

/// Map a language code (e.g. `en`, `zh`, `ja`) to the matching `.tzf` model file in `models_dir`.
fn resolve_model_for_language(models_dir: &Path, lang: &str) -> AppResult<PathBuf> {
    let normalized = lang
        .split(['-', '_'])
        .next()
        .unwrap_or(lang)
        .to_ascii_lowercase();

    let candidates: &[&str] = match normalized.as_str() {
        "zh" => &["zh.tzf"],
        "en" | "es" | "it" | "pt" => &["en-es-it-pt.tzf", "en.tzf"],
        "ja" => &["ja.tzf"],
        "ko" => &["ko.tzf"],
        "fr" | "de" => &["fr-de.tzf"],
        "ru" | "be" | "uk" | "bg" | "mk" | "sr" => &["ru-be-uk-bg-mk-sr.tzf"],
        _ => &[],
    };

    for file in candidates {
        let p = models_dir.join(file);
        if p.is_file() {
            return Ok(p);
        }
    }

    let direct = models_dir.join(format!("{normalized}.tzf"));
    if direct.is_file() {
        return Ok(direct);
    }

    if let Ok(entries) = std::fs::read_dir(models_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().is_some_and(|e| e == "tzf") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    if stem
                        .split('-')
                        .any(|tok| tok.eq_ignore_ascii_case(&normalized))
                    {
                        return Ok(p);
                    }
                }
            }
        }
    }

    Err(AppError::coded_detail(
        "asrLocalFailed",
        format!(
            "no TinyASR .tzf model found for language '{}' in {}",
            normalized,
            models_dir.display()
        ),
    ))
}

fn collect_installed_languages(models_dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(models_dir) else {
        return Vec::new();
    };
    let mut langs = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.extension().is_some_and(|e| e == "tzf") {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                for tok in stem.split('-') {
                    let code = tok.trim().to_ascii_lowercase();
                    if !code.is_empty() && !langs.contains(&code) {
                        langs.push(code);
                    }
                }
            }
        }
    }
    langs.sort();
    langs
}

fn find_first_installed_tzf(models_dir: &Path) -> Option<(String, PathBuf)> {
    let entries = std::fs::read_dir(models_dir).ok()?;
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().is_some_and(|e| e == "tzf"))
        .collect();
    found.sort();
    let first = found.into_iter().next()?;
    let lang = first
        .file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| s.split('-').next())
        .unwrap_or("en")
        .to_string();
    Some((lang, first))
}

fn transcribe_in_process_blocking(
    models_dir: &Path,
    wav_path: &Path,
    language: &str,
    threads: usize,
    cancelled: &std::sync::atomic::AtomicBool,
    progress_tx: &tokio::sync::mpsc::UnboundedSender<f64>,
) -> AppResult<Vec<PodcastTranscriptCue>> {
    if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(AppError::code("asrCancelled"));
    }
    let _ = progress_tx.send(0.05);
    let samples = read_wav_16k_mono(wav_path)?;
    if samples.is_empty() {
        let _ = progress_tx.send(1.0);
        return Ok(Vec::new());
    }

    let vad_path = models_dir.join("silero_vad.onnx");
    if !vad_path.is_file() {
        return Err(AppError::coded_detail(
            "asrLocalFailed",
            format!(
                "missing required Silero VAD model '{}' in {}; please download the 'vad' pack first",
                vad_path.display(),
                models_dir.display()
            ),
        ));
    }
    let lid_path = models_dir.join("tinylid.bin");

    let requested_lang = {
        let trimmed = language.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            "auto".to_string()
        } else {
            trimmed
        }
    };

    let (detected_lang, model_path) = if requested_lang == "auto" {
        // The VAD / LID support packs carry no language. Reject a truly empty
        // install before the LID branch falls back to the first `.tzf`.
        if find_first_installed_tzf(models_dir).is_none() {
            return Err(AppError::coded_detail(
                "asrLocalFailed",
                format!(
                    "no TinyASR .tzf language pack installed in {}",
                    models_dir.display()
                ),
            ));
        }
        let candidate_langs = collect_installed_languages(models_dir);

        let detected: Option<(String, f32)> = if lid_path.is_file() {
            let lid_bytes = std::fs::read(&lid_path).map_err(|e| {
                AppError::coded_detail(
                    "asrLocalFailed",
                    format!("read tinylid from {}: {e}", lid_path.display()),
                )
            })?;
            let vad_bytes = std::fs::read(&vad_path).map_err(|e| {
                AppError::coded_detail(
                    "asrLocalFailed",
                    format!("read Silero VAD from {}: {e}", vad_path.display()),
                )
            })?;
            let mut lid = ::tinyasr::lid::Model::from_bytes(&lid_bytes).map_err(|e| {
                AppError::coded_detail(
                    "asrLocalFailed",
                    format!("load tinylid from {}: {e}", lid_path.display()),
                )
            })?;
            lid.set_vad(&vad_bytes).map_err(|e| {
                AppError::coded_detail(
                    "asrLocalFailed",
                    format!(
                        "configure Silero VAD on tinylid from {}: {e}",
                        vad_path.display()
                    ),
                )
            })?;
            let candidate_lang_refs: Vec<&str> =
                candidate_langs.iter().map(String::as_str).collect();
            lid.detect(&samples, &candidate_lang_refs)
        } else {
            None
        };

        if let Some((lang, _score)) = detected {
            match resolve_model_for_language(models_dir, &lang) {
                Ok(model) => (lang, model),
                Err(_) => find_first_installed_tzf(models_dir).ok_or_else(|| {
                    AppError::coded_detail(
                        "asrLocalFailed",
                        format!(
                            "no TinyASR .tzf language pack installed in {}",
                            models_dir.display()
                        ),
                    )
                })?,
            }
        } else if let Some((fallback_lang, fallback_model)) = find_first_installed_tzf(models_dir) {
            (fallback_lang, fallback_model)
        } else {
            return Err(AppError::coded_detail(
                "asrLocalFailed",
                format!(
                    "no TinyASR .tzf language pack installed in {}",
                    models_dir.display()
                ),
            ));
        }
    } else {
        let model = resolve_model_for_language(models_dir, &requested_lang)?;
        (requested_lang, model)
    };

    if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(AppError::code("asrCancelled"));
    }
    let _ = progress_tx.send(0.20);

    let mut models = ::tinyasr::Models::load_file(&model_path, &vad_path).map_err(|e| {
        AppError::coded_detail(
            "asrLocalFailed",
            format!(
                "load TinyASR model {} with VAD {}: {e}",
                model_path.display(),
                vad_path.display()
            ),
        )
    })?;
    models.set_threads(threads);

    let target_lang = if models
        .langs()
        .iter()
        .any(|l| l.eq_ignore_ascii_case(&detected_lang))
    {
        detected_lang.as_str()
    } else {
        models.langs().first().copied().unwrap_or("en")
    };

    let mut tr = ::tinyasr::Transcription::new(&models, target_lang, 0).map_err(|e| {
        AppError::coded_detail(
            "asrLocalFailed",
            format!("start TinyASR transcription for language '{target_lang}': {e}"),
        )
    })?;

    let chunk_len = TARGET_SAMPLE_RATE as usize * 30;
    let total_chunks = samples.len().div_ceil(chunk_len).max(1);
    let mut words = Vec::new();
    for (idx, chunk) in samples.chunks(chunk_len).enumerate() {
        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(AppError::code("asrCancelled"));
        }
        tr.push(chunk);
        for word_chunk in tr.by_ref() {
            for w in word_chunk {
                words.push(TinyAsrWord {
                    text: w.text,
                    start: f64::from(w.start),
                    end: f64::from(w.end),
                    join: w.join,
                });
            }
        }
        let pct = 20 + ((idx + 1) * 75) / total_chunks;
        let _ = progress_tx.send((pct.min(95) as f64) / 100.0);
    }

    if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(AppError::code("asrCancelled"));
    }
    tr.finish();
    for word_chunk in tr {
        for w in word_chunk {
            words.push(TinyAsrWord {
                text: w.text,
                start: f64::from(w.start),
                end: f64::from(w.end),
                join: w.join,
            });
        }
    }

    let _ = progress_tx.send(1.0);
    Ok(aggregate_words_to_cues(&words))
}

/// Run built-in TinyASR in-process on a 16 kHz mono WAV file using a blocking worker thread.
pub async fn run_tinyasr_local(
    models_dir: &Path,
    wav_path: &Path,
    language: &str,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(f64),
) -> AppResult<Vec<PodcastTranscriptCue>> {
    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<f64>();
    let models_dir_owned = models_dir.to_path_buf();
    let wav_path_owned = wav_path.to_path_buf();
    let language_owned = language.to_string();
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let worker_cancel_flag = std::sync::Arc::clone(&cancel_flag);

    let mut handle = tokio::task::spawn_blocking(move || {
        transcribe_in_process_blocking(
            &models_dir_owned,
            &wav_path_owned,
            &language_owned,
            threads,
            &worker_cancel_flag,
            &tx,
        )
    });

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                cancel_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                return Err(AppError::code("asrCancelled"));
            }
            maybe_pct = rx.recv() => {
                if let Some(pct) = maybe_pct {
                    on_progress(pct.clamp(0.0, 1.0));
                }
            }
            res = &mut handle => {
                while let Ok(pct) = rx.try_recv() {
                    on_progress(pct.clamp(0.0, 1.0));
                }
                return res
                    .map_err(|e| AppError::other(format!("tinyasr worker task: {e}")))?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn catalog_lookup_and_download_urls() {
        let zh = find_pack("zh").expect("zh pack exists");
        assert_eq!(zh.remote_file, "zh.tzf.gz");
        assert_eq!(zh.local_file, "zh.tzf");
        assert_eq!(
            pack_download_url(zh, None),
            "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/zh.tzf.gz"
        );
        // Custom LAN/loopback mirror URL must be preserved without SSRF rejection.
        assert_eq!(
            pack_download_url(zh, Some("http://127.0.0.1:8080/mirror/")),
            "http://127.0.0.1:8080/mirror/zh.tzf.gz"
        );

        assert_eq!(
            find_pack_for_language("en").map(|p| p.id),
            Some("en-es-it-pt")
        );
        assert_eq!(
            find_pack_for_language("es-MX").map(|p| p.id),
            Some("en-es-it-pt")
        );
        assert_eq!(find_pack_for_language("de").map(|p| p.id), Some("fr-de"));
        assert_eq!(
            find_pack_for_language("uk").map(|p| p.id),
            Some("ru-be-uk-bg-mk-sr")
        );
        assert_eq!(find_pack_for_language("auto"), None);
    }

    #[test]
    fn status_inspection_and_model_detection() {
        let dir = tempfile::tempdir().unwrap();
        let models_dir = dir.path();
        let tiny_dir = tinyasr_models_dir(models_dir);
        std::fs::create_dir_all(&tiny_dir).unwrap();

        // Initially nothing installed, but engine is built-in.
        let status0 = inspect_tinyasr_status(models_dir);
        assert!(status0.embedded);
        assert!(!status0.vad_installed);
        assert!(!status0.packs.iter().any(|p| p.installed));
        assert_eq!(status0.total_size_bytes, 0);
        assert!(!has_vad_model(models_dir));
        assert!(!has_language_model_for(models_dir, "zh"));
        assert!(!has_language_model_for(models_dir, "auto"));

        // Install VAD and a language pack.
        std::fs::write(tiny_dir.join("silero_vad.onnx"), vec![1u8; 1024]).unwrap();
        std::fs::write(tiny_dir.join("zh.tzf"), vec![1u8; 4096]).unwrap();

        let status1 = inspect_tinyasr_status(models_dir);
        assert!(status1.embedded);
        assert!(status1.vad_installed);
        assert!(has_vad_model(models_dir));
        assert_eq!(
            status1
                .packs
                .iter()
                .find(|p| p.id == "zh")
                .map(|p| p.installed),
            Some(true)
        );
        assert!(status1.total_size_bytes >= 5120);
        assert!(has_language_model_for(models_dir, "zh"));
        assert!(has_language_model_for(models_dir, "auto"));
        assert!(!has_language_model_for(models_dir, "ja"));
    }

    #[test]
    fn status_serializes_embedded_and_vad_installed_camel_case() {
        let dir = tempfile::tempdir().unwrap();
        let models_dir = dir.path();
        let tiny_dir = tinyasr_models_dir(models_dir);
        std::fs::create_dir_all(&tiny_dir).unwrap();

        let before = serde_json::to_value(inspect_tinyasr_status(models_dir)).unwrap();
        assert_eq!(before.get("embedded"), Some(&serde_json::json!(true)));
        assert_eq!(before.get("vadInstalled"), Some(&serde_json::json!(false)));
        assert!(before.get("builtin").is_none());

        std::fs::write(tiny_dir.join("silero_vad.onnx"), vec![1u8; 512]).unwrap();

        let after = serde_json::to_value(inspect_tinyasr_status(models_dir)).unwrap();
        assert_eq!(after.get("embedded"), Some(&serde_json::json!(true)));
        assert_eq!(after.get("vadInstalled"), Some(&serde_json::json!(true)));
    }

    #[test]
    fn word_aggregation_handles_english_cjk_join_and_pauses() {
        let words = vec![
            TinyAsrWord {
                text: "Hello".to_string(),
                start: 0.1,
                end: 0.4,
                join: false,
            },
            TinyAsrWord {
                text: "world".to_string(),
                start: 0.45,
                end: 0.8,
                join: false,
            },
            TinyAsrWord {
                text: ".".to_string(),
                start: 0.8,
                end: 0.85,
                join: true,
            },
            TinyAsrWord {
                text: "Sub".to_string(),
                start: 1.0,
                end: 1.2,
                join: false,
            },
            TinyAsrWord {
                text: "word".to_string(),
                start: 1.2,
                end: 1.5,
                join: true,
            },
            // Long pause forces new cue even without sentence punctuation.
            TinyAsrWord {
                text: "Next".to_string(),
                start: 3.5,
                end: 3.9,
                join: false,
            },
        ];
        let cues = aggregate_words_to_cues(&words);
        assert_eq!(cues.len(), 3);
        assert_eq!(cues[0].text, "Hello world.");
        assert!((cues[0].start_sec - 0.1).abs() < 1e-6);
        assert!((cues[0].end_sec - 0.85).abs() < 1e-6);
        assert_eq!(cues[1].text, "Subword");
        assert_eq!(cues[2].text, "Next");

        // CJK tokens should join without spurious ASCII spaces.
        let zh_words = vec![
            TinyAsrWord {
                text: "本地".to_string(),
                start: 0.0,
                end: 0.5,
                join: false,
            },
            TinyAsrWord {
                text: "语音识别".to_string(),
                start: 0.5,
                end: 1.2,
                join: false,
            },
            TinyAsrWord {
                text: "。".to_string(),
                start: 1.2,
                end: 1.25,
                join: false,
            },
        ];
        let zh_cues = aggregate_words_to_cues(&zh_words);
        assert_eq!(zh_cues.len(), 1);
        assert_eq!(zh_cues[0].text, "本地语音识别。");
    }

    #[test]
    fn delete_single_pack_and_clear_all() {
        let dir = tempfile::tempdir().unwrap();
        let models_dir = dir.path();
        let tiny_dir = tinyasr_models_dir(models_dir);
        std::fs::create_dir_all(&tiny_dir).unwrap();
        std::fs::write(tiny_dir.join("zh.tzf"), b"zh-data").unwrap();
        std::fs::write(tiny_dir.join("ja.tzf"), b"ja-data").unwrap();
        std::fs::write(tiny_dir.join("silero_vad.onnx"), b"vad-data").unwrap();
        std::fs::write(tiny_dir.join("tinyasr-cli"), b"legacy-sidecar").unwrap();

        let after_zh = delete_tinyasr_pack(models_dir, "zh").unwrap();
        assert_eq!(
            after_zh
                .packs
                .iter()
                .find(|p| p.id == "zh")
                .map(|p| p.installed),
            Some(false)
        );
        assert_eq!(
            after_zh
                .packs
                .iter()
                .find(|p| p.id == "ja")
                .map(|p| p.installed),
            Some(true)
        );

        let after_all = delete_tinyasr_pack(models_dir, "all").unwrap();
        assert!(!after_all.packs.iter().any(|p| p.installed));
        assert!(!tiny_dir.join("tinyasr-cli").exists());
        assert!(delete_tinyasr_pack(models_dir, "nonexistent").is_err());
    }

    #[tokio::test]
    async fn download_pack_streams_and_gunzips_from_local_mirror() {
        let original = b"fake-tinyasr-tzf-payload-1234567890".to_vec();
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&original).unwrap();
        let gz_bytes = enc.finish().unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gz_srv = gz_bytes.clone();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut req_buf).await;
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                gz_srv.len()
            );
            sock.write_all(hdr.as_bytes()).await.unwrap();
            sock.write_all(&gz_srv).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let client = build_tinyasr_download_client("none");
        let cancel = CancelSignal::new();
        let mut progress_events = Vec::new();
        let installed = download_tinyasr_pack(
            &client,
            dir.path(),
            "zh",
            Some(&format!("http://{addr}/models")),
            &cancel,
            |done, total| progress_events.push((done, total)),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(installed, tinyasr_models_dir(dir.path()).join("zh.tzf"));
        assert_eq!(std::fs::read(&installed).unwrap(), original);
        assert!(!progress_events.is_empty());
    }

    #[test]
    fn auto_language_with_vad_only_reports_missing_tzf_without_loading_models() {
        let dir = tempfile::tempdir().unwrap();
        let tiny_dir = tinyasr_models_dir(dir.path());
        std::fs::create_dir_all(&tiny_dir).unwrap();
        std::fs::write(tiny_dir.join("silero_vad.onnx"), b"vad-data").unwrap();
        let wav = dir.path().join("tone.wav");
        std::fs::write(
            &wav,
            super::super::encode_wav_16k_bytes(&[0.0; 160], TARGET_SAMPLE_RATE),
        )
        .unwrap();

        let cancel = CancelSignal::new();
        let err = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(run_tinyasr_local(&tiny_dir, &wav, "auto", &cancel, |_| {}))
            .unwrap_err();
        assert!(err.to_string().contains("no TinyASR .tzf language pack"));
    }

    #[tokio::test]
    async fn run_tinyasr_local_reports_missing_vad_and_handles_empty_wav() {
        let dir = tempfile::tempdir().unwrap();
        let wav = dir.path().join("empty.wav");
        let empty_wav = super::super::encode_wav_16k_bytes(&[], TARGET_SAMPLE_RATE);
        std::fs::write(&wav, &empty_wav).unwrap();

        let cancel = CancelSignal::new();
        let cues = run_tinyasr_local(dir.path(), &wav, "zh", &cancel, |_| {})
            .await
            .unwrap();
        assert!(cues.is_empty());

        let non_empty_wav = super::super::encode_wav_16k_bytes(&[0.0; 160], TARGET_SAMPLE_RATE);
        std::fs::write(&wav, &non_empty_wav).unwrap();
        let err = run_tinyasr_local(dir.path(), &wav, "zh", &cancel, |_| {})
            .await
            .unwrap_err();
        assert!(err.to_string().contains("silero_vad.onnx"));
    }

    #[tokio::test]
    async fn download_tinyasr_pack_follows_cross_origin_302_redirect_and_gunzips() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let raw_payload = b"TINYASR-VAD-ONNX-REAL-REDIRECT-TEST-BYTES";
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(raw_payload).unwrap();
        let gz_bytes = encoder.finish().unwrap();

        // CDN server (distinct port) serving the gzipped payload.
        let cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_port = cdn_listener.local_addr().unwrap().port();
        let gz_clone = gz_bytes.clone();
        let cdn_task = tokio::spawn(async move {
            let (mut sock, _) = cdn_listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                gz_clone.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.write_all(&gz_clone).await.unwrap();
        });

        // HF hub server returning 302 Found -> CDN.
        let hf_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hf_port = hf_listener.local_addr().unwrap().port();
        let hf_task = tokio::spawn(async move {
            let (mut sock, _) = hf_listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{cdn_port}/cdn/silero_vad.onnx.gz\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let client = build_tinyasr_download_client("none");
        let cancel = CancelSignal::new();
        let base_url = format!("http://127.0.0.1:{hf_port}/models");

        let out_path = download_tinyasr_pack(
            &client,
            tmp.path(),
            "vad",
            Some(&base_url),
            &cancel,
            |_, _| {},
        )
        .await
        .expect("TinyASR pack 302 redirect download should succeed");

        hf_task.await.unwrap();
        cdn_task.await.unwrap();

        assert_eq!(std::fs::read(&out_path).unwrap(), raw_payload);
        assert!(has_vad_model(tmp.path()));
    }
}
