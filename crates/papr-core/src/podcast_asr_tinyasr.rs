//! TinyASR (GPL-3.0-or-later) external CLI sidecar integration for Papr.
//!
//! Strictly isolated from `papr-core` (MIT): this module never links against
//! `dkaraush/tinyasr` or any GPL crate. Instead it manages on-demand downloads
//! of the standalone `tinyasr-cli` binary and per-language `.tzf` / VAD / LID
//! model packs into `<models_dir>/asr/tinyasr/`, invokes `tinyasr-cli` as an
//! external subprocess via `tokio::process::Command`, and aggregates its
//! word-level JSON output into sentence-level [`PodcastTranscriptCue`]s.

use crate::ai::CancelSignal;
use crate::error::{AppError, AppResult};
use crate::models::PodcastTranscriptCue;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// Default Hugging Face base URL for official `TelegramMessenger/TinyASR` model packs.
pub const DEFAULT_MODELS_BASE_URL: &str =
    "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models";

/// Default release tag and GitHub Release base URL for standalone `tinyasr-cli` sidecar archives.
pub const DEFAULT_SIDECAR_VERSION: &str = "tinyasr-v0.1.0";
pub const DEFAULT_SIDECAR_RELEASE_BASE_URL: &str =
    "https://github.com/AmintaCCCP/papr/releases/download";

/// Connect and chunk timeouts for TinyASR downloads.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound for a single TinyASR pack download (200 MiB).
const MAX_PACK_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
/// Upper bound for a sidecar binary/archive download (150 MiB).
const MAX_BINARY_DOWNLOAD_BYTES: u64 = 150 * 1024 * 1024;

static RE_TINYASR_PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"progress\s*=\s*(\d+)%").expect("TinyASR progress regex is valid")
});

/// Serializes TinyASR pack/binary installs so concurrent downloads cannot race.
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

/// Overall status of the TinyASR sidecar binary and language packs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TinyAsrStatus {
    pub binary_installed: bool,
    pub binary_path: Option<String>,
    /// `"custom"` | `"managed"` | `"path"` when installed.
    pub binary_source: Option<String>,
    pub platform_supported: bool,
    pub models_dir: String,
    pub total_size_bytes: u64,
    pub packs: Vec<TinyAsrPackStatus>,
}

/// Where the active `tinyasr-cli` binary was discovered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TinyAsrBinarySource {
    Custom,
    Managed,
    Path,
}

impl TinyAsrBinarySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Custom => "custom",
            Self::Managed => "managed",
            Self::Path => "path",
        }
    }
}

/// Root directory for TinyASR models and managed sidecar binary (`<models_dir>/asr/tinyasr`).
pub fn tinyasr_models_dir(models_dir: &Path) -> PathBuf {
    super::asr_root_dir(models_dir).join("tinyasr")
}

/// Managed path for the `tinyasr-cli` binary inside `<models_dir>/asr/tinyasr/`.
pub fn managed_binary_path(models_dir: &Path) -> PathBuf {
    tinyasr_models_dir(models_dir).join(super::exe_name("tinyasr-cli"))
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

/// Return the sidecar release archive filename for a given OS / architecture pair.
pub fn sidecar_asset_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("linux", "x86_64") => Some("tinyasr-cli-linux-x86_64.tar.gz"),
        ("macos", "aarch64") => Some("tinyasr-cli-macos-aarch64.tar.gz"),
        ("windows", "x86_64") => Some("tinyasr-cli-windows-x86_64.zip"),
        _ => None,
    }
}

/// Sidecar release archive filename for the current build target.
pub fn sidecar_asset() -> Option<&'static str> {
    sidecar_asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// Build the download URL for the `tinyasr-cli` sidecar archive, honoring an
/// optional custom URL or mirror override.
pub fn sidecar_download_url(asset: &str, url_override: Option<&str>) -> String {
    if let Some(custom) = url_override.map(str::trim).filter(|s| !s.is_empty()) {
        if custom.ends_with(".tar.gz") || custom.ends_with(".zip") || custom.ends_with(asset) {
            return custom.to_string();
        }
        return format!("{}/{asset}", custom.trim_end_matches('/'));
    }
    format!("{DEFAULT_SIDECAR_RELEASE_BASE_URL}/{DEFAULT_SIDECAR_VERSION}/{asset}")
}

/// Locate `tinyasr-cli` on `PATH`.
fn find_binary_in_path() -> Option<PathBuf> {
    let name = super::exe_name("tinyasr-cli");
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(&name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// Resolve the `tinyasr-cli` sidecar binary in precedence order:
/// 1. Explicit custom path configured by the user.
/// 2. Managed binary under `<models_dir>/asr/tinyasr/tinyasr-cli[.exe]`.
/// 3. `tinyasr-cli[.exe]` on `PATH`.
pub fn resolve_tinyasr_binary(
    models_dir: &Path,
    custom_binary_path: Option<&str>,
) -> Option<(PathBuf, TinyAsrBinarySource)> {
    if let Some(raw) = custom_binary_path.map(str::trim).filter(|s| !s.is_empty()) {
        let custom = PathBuf::from(raw);
        if custom.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
            return Some((custom, TinyAsrBinarySource::Custom));
        }
    }
    let managed = managed_binary_path(models_dir);
    if managed.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
        return Some((managed, TinyAsrBinarySource::Managed));
    }
    if let Some(from_path) = find_binary_in_path() {
        return Some((from_path, TinyAsrBinarySource::Path));
    }
    None
}

/// Inspect installed status for the TinyASR sidecar binary and all catalog packs.
pub fn inspect_tinyasr_status(
    models_dir: &Path,
    custom_binary_path: Option<&str>,
) -> TinyAsrStatus {
    let root = tinyasr_models_dir(models_dir);
    let resolved_bin = resolve_tinyasr_binary(models_dir, custom_binary_path);
    let mut total_size_bytes = 0u64;

    let managed_bin = managed_binary_path(models_dir);
    if let Ok(meta) = std::fs::metadata(&managed_bin) {
        if meta.is_file() {
            total_size_bytes = total_size_bytes.saturating_add(meta.len());
        }
    }

    let mut packs = Vec::with_capacity(TINYASR_PACKS.len());
    for pack in TINYASR_PACKS {
        let path = root.join(pack.local_file);
        let size_bytes = std::fs::metadata(&path)
            .ok()
            .filter(|m| m.is_file() && m.len() > 0)
            .map(|m| m.len())
            .unwrap_or(0);
        let installed = size_bytes > 0;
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
        binary_installed: resolved_bin.is_some(),
        binary_path: resolved_bin
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().into_owned()),
        binary_source: resolved_bin.map(|(_, s)| s.as_str().to_string()),
        platform_supported: sidecar_asset().is_some(),
        models_dir: root.to_string_lossy().into_owned(),
        total_size_bytes,
        packs,
    }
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

/// Download and install the standalone `tinyasr-cli` sidecar binary into
/// `<models_dir>/asr/tinyasr/tinyasr-cli[.exe]`.
pub async fn download_tinyasr_binary(
    client: &Client,
    models_dir: &Path,
    url_override: Option<&str>,
    cancel: &CancelSignal,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> AppResult<PathBuf> {
    let _guard = acquire_tinyasr_lock(cancel).await?;
    let asset = match sidecar_asset() {
        Some(a) => a,
        None if url_override.is_some_and(|u| !u.trim().is_empty()) => "tinyasr-cli-custom.tar.gz",
        None => return Err(AppError::code("asrUnsupportedPlatform")),
    };

    let root = tinyasr_models_dir(models_dir);
    let url = sidecar_download_url(asset, url_override);
    let archive_path = root.join(format!("sidecar-{}-{asset}", super::generate_uuid_v4()));
    let _archive_guard = super::TempPathGuard::file(archive_path.clone());

    stream_download_file(
        client,
        &url,
        &archive_path,
        MAX_BINARY_DOWNLOAD_BYTES,
        cancel,
        &mut on_progress,
    )
    .await?;

    if cancel.is_cancelled() {
        return Err(AppError::code("asrCancelled"));
    }

    let dest_bin = managed_binary_path(models_dir);
    let src_archive = archive_path.clone();
    let root_clone = root.clone();
    let dest_clone = dest_bin.clone();
    let url_lower = url.to_ascii_lowercase();

    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let bin_name = super::exe_name("tinyasr-cli");
        let is_zip = url_lower.ends_with(".zip");
        let is_tar_gz = url_lower.ends_with(".tar.gz") || url_lower.ends_with(".tgz");

        if is_zip || is_tar_gz {
            let temp_dir = root_clone.join(format!("extract-{}", super::generate_uuid_v4()));
            std::fs::create_dir_all(&temp_dir)
                .map_err(|e| AppError::other(format!("create sidecar temp dir: {e}")))?;
            let _temp_guard = super::TempPathGuard::dir(temp_dir.clone());
            let file = std::fs::File::open(&src_archive)
                .map_err(|e| AppError::other(format!("open sidecar archive: {e}")))?;
            if is_zip {
                super::extract_zip_safely(file, &temp_dir)?;
            } else {
                super::extract_tar_gz_safely(file, &temp_dir)?;
            }
            let staged = super::find_file_recursive(&temp_dir, &bin_name)
                .filter(|p| p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
                .ok_or_else(|| {
                    AppError::coded_detail(
                        "asrBinaryInstallFailed",
                        "tinyasr-cli binary missing from extracted archive",
                    )
                })?;
            if dest_clone.exists() {
                let _ = std::fs::remove_file(&dest_clone);
            }
            std::fs::rename(&staged, &dest_clone)
                .map_err(|e| AppError::other(format!("install tinyasr-cli binary: {e}")))?;
        } else {
            if dest_clone.exists() {
                let _ = std::fs::remove_file(&dest_clone);
            }
            std::fs::rename(&src_archive, &dest_clone)
                .map_err(|e| AppError::other(format!("install tinyasr-cli binary: {e}")))?;
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dest_clone, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| AppError::other(format!("chmod tinyasr-cli: {e}")))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::other(format!("install sidecar task: {e}")))??;

    Ok(dest_bin)
}

/// Delete a single TinyASR pack by id, `"binary"` for the managed sidecar binary,
/// or `"all"` to remove all cached TinyASR packs and staging files.
pub fn delete_tinyasr_pack(
    models_dir: &Path,
    pack_id: &str,
    custom_binary_path: Option<&str>,
) -> AppResult<TinyAsrStatus> {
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
                    if name.ends_with(".part") || name.contains(".dl-") || name.contains(".tmp-") {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
    } else if trimmed.eq_ignore_ascii_case("binary") {
        let bin = managed_binary_path(models_dir);
        if bin.exists() {
            std::fs::remove_file(&bin)
                .map_err(|e| AppError::other(format!("delete tinyasr-cli binary: {e}")))?;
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

    Ok(inspect_tinyasr_status(models_dir, custom_binary_path))
}

// ─────────────────── JSON Parsing & Cue Aggregation ───────────────────

/// A single word item emitted by `tinyasr-cli`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TinyAsrWord {
    pub text: String,
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub join: bool,
}

/// Structured JSON payload printed to stdout by `tinyasr-cli`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TinyAsrOutput {
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub words: Vec<TinyAsrWord>,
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

/// Parse `tinyasr-cli` stdout JSON into sentence-level [`PodcastTranscriptCue`]s.
pub fn parse_tinyasr_json(raw: &str) -> AppResult<Vec<PodcastTranscriptCue>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::coded_detail(
            "asrLocalFailed",
            "tinyasr-cli produced empty stdout",
        ));
    }
    let parsed: TinyAsrOutput = serde_json::from_str(trimmed).map_err(|e| {
        AppError::coded_detail("asrLocalFailed", format!("parse tinyasr JSON: {e}"))
    })?;
    Ok(aggregate_words_to_cues(&parsed.words))
}

/// Execute `tinyasr-cli` as an isolated external subprocess on a 16 kHz mono WAV file.
pub async fn run_tinyasr_local(
    bin: &Path,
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
    let lang = {
        let t = language.trim();
        if t.is_empty() {
            "auto"
        } else {
            t
        }
    };

    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("--input")
        .arg(wav_path)
        .arg("--models-dir")
        .arg(models_dir)
        .args(["--lang", lang])
        .args(["--threads", &threads.to_string()])
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::coded_detail("asrLocalFailed", format!("spawn tinyasr-cli: {e}")))?;

    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        stdout_pipe.read_to_end(&mut buf).await.map(|_| buf)
    });

    let mut stderr_lines = BufReader::new(child.stderr.take().expect("piped stderr")).lines();
    let mut err_tail: Vec<String> = Vec::new();

    loop {
        if cancel.is_cancelled() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout_task.abort();
            return Err(AppError::code("asrCancelled"));
        }
        tokio::select! {
            line = stderr_lines.next_line() => {
                match line {
                    Ok(Some(l)) => {
                        if let Some(cap) = RE_TINYASR_PROGRESS.captures(&l) {
                            if let Ok(pct) = cap[1].parse::<f64>() {
                                on_progress((pct / 100.0).clamp(0.0, 1.0));
                            }
                        } else if !l.trim().is_empty() {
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
                        stdout_task.abort();
                        return Err(AppError::coded_detail(
                            "asrLocalFailed",
                            format!("read tinyasr-cli stderr: {e}"),
                        ));
                    }
                }
            }
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                stdout_task.abort();
                return Err(AppError::code("asrCancelled"));
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| AppError::other(format!("wait tinyasr-cli: {e}")))?;

    let stdout_bytes = stdout_task
        .await
        .map_err(|e| AppError::other(format!("join tinyasr-cli stdout: {e}")))?
        .map_err(|e| {
            AppError::coded_detail("asrLocalFailed", format!("read tinyasr-cli stdout: {e}"))
        })?;

    if !status.success() {
        let detail = err_tail
            .last()
            .cloned()
            .unwrap_or_else(|| format!("tinyasr-cli exited with {status}"));
        return Err(AppError::coded_detail("asrLocalFailed", detail));
    }

    let stdout_str = String::from_utf8(stdout_bytes).map_err(|e| {
        AppError::coded_detail("asrLocalFailed", format!("invalid utf-8 stdout: {e}"))
    })?;
    parse_tinyasr_json(&stdout_str)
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

        assert_eq!(
            sidecar_asset_for("linux", "x86_64"),
            Some("tinyasr-cli-linux-x86_64.tar.gz")
        );
        assert_eq!(
            sidecar_asset_for("macos", "aarch64"),
            Some("tinyasr-cli-macos-aarch64.tar.gz")
        );
        assert_eq!(
            sidecar_asset_for("windows", "x86_64"),
            Some("tinyasr-cli-windows-x86_64.zip")
        );
    }

    #[test]
    fn status_inspection_and_binary_discovery_precedence() {
        let dir = tempfile::tempdir().unwrap();
        let models_dir = dir.path();
        let tiny_dir = tinyasr_models_dir(models_dir);
        std::fs::create_dir_all(&tiny_dir).unwrap();

        // Initially nothing installed.
        let status0 = inspect_tinyasr_status(models_dir, None);
        assert!(!status0.packs.iter().any(|p| p.installed));
        assert_eq!(status0.total_size_bytes, 0);
        assert!(!has_language_model_for(models_dir, "zh"));
        assert!(!has_language_model_for(models_dir, "auto"));

        // Install a language pack and managed binary.
        std::fs::write(tiny_dir.join("zh.tzf"), vec![1u8; 4096]).unwrap();
        let managed = managed_binary_path(models_dir);
        std::fs::write(&managed, b"#!/bin/sh\necho ok\n").unwrap();

        let status1 = inspect_tinyasr_status(models_dir, None);
        assert!(status1.binary_installed);
        assert_eq!(status1.binary_source.as_deref(), Some("managed"));
        assert_eq!(
            status1
                .packs
                .iter()
                .find(|p| p.id == "zh")
                .map(|p| p.installed),
            Some(true)
        );
        assert!(status1.total_size_bytes >= 4096);
        assert!(has_language_model_for(models_dir, "zh"));
        assert!(has_language_model_for(models_dir, "auto"));
        assert!(!has_language_model_for(models_dir, "ja"));

        // Custom binary path takes precedence over managed binary.
        let custom_bin = dir.path().join("custom-tinyasr");
        std::fs::write(&custom_bin, b"custom").unwrap();
        let (resolved, source) = resolve_tinyasr_binary(models_dir, custom_bin.to_str()).unwrap();
        assert_eq!(resolved, custom_bin);
        assert_eq!(source, TinyAsrBinarySource::Custom);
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
    fn parse_tinyasr_json_valid_and_invalid() {
        let json = r#"{
            "language": "en",
            "words": [
                { "text": "Testing", "start": 0.0, "end": 0.5, "join": false },
                { "text": "TinyASR!", "start": 0.5, "end": 1.1, "join": false }
            ]
        }"#;
        let cues = parse_tinyasr_json(json).unwrap();
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "Testing TinyASR!");

        assert!(parse_tinyasr_json("").is_err());
        assert!(parse_tinyasr_json("{not valid json").is_err());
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

        let after_zh = delete_tinyasr_pack(models_dir, "zh", None).unwrap();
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

        let after_all = delete_tinyasr_pack(models_dir, "all", None).unwrap();
        assert!(!after_all.packs.iter().any(|p| p.installed));
        assert!(delete_tinyasr_pack(models_dir, "nonexistent", None).is_err());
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

    #[cfg(unix)]
    #[tokio::test]
    async fn run_tinyasr_local_executes_sidecar_and_handles_errors() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let ok_script = dir.path().join("mock-tinyasr-ok.sh");
        std::fs::write(
            &ok_script,
            "#!/bin/sh\necho 'progress=50%' >&2\necho '{\"language\":\"zh\",\"words\":[{\"text\":\"你好\",\"start\":0.1,\"end\":0.5,\"join\":false},{\"text\":\"世界。\",\"start\":0.5,\"end\":1.0,\"join\":false}]}'\n",
        )
        .unwrap();
        std::fs::set_permissions(&ok_script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let wav = dir.path().join("sample.wav");
        std::fs::write(&wav, b"RIFF").unwrap();
        let cancel = CancelSignal::new();
        let mut seen_progress = Vec::new();

        let cues = run_tinyasr_local(&ok_script, dir.path(), &wav, "zh", &cancel, |p| {
            seen_progress.push(p)
        })
        .await
        .unwrap();
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "你好世界。");
        assert!(seen_progress.iter().any(|&p| (p - 0.5).abs() < 1e-6));

        let err_script = dir.path().join("mock-tinyasr-err.sh");
        std::fs::write(&err_script, "#!/bin/sh\necho 'model missing' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&err_script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let err = run_tinyasr_local(&err_script, dir.path(), &wav, "zh", &cancel, |_| {})
            .await
            .unwrap_err();
        assert!(err.to_string().contains("model missing"));
    }
}
