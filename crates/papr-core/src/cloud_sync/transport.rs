//! Pluggable storage transports for serverless delta sync:
//! - [`LocalFolderTransport`] for iCloud Drive, Dropbox, OneDrive, Google Drive,
//!   Syncthing, or any local directory.
//! - [`WebDavTransport`] for RFC 4918 WebDAV servers (Nextcloud, Nutstore,
//!   Koofr, etc.) over HTTPS with HTTP Basic Auth.

use crate::error::{AppError, AppResult};
use async_trait::async_trait;
use base64::Engine as _;
use reqwest::{Client, Method, StatusCode};
use sha2::{Digest, Sha256};
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use url::Url;

/// Result of fetching a remote/local sync object.
#[derive(Debug, Clone)]
pub struct FetchedObject {
    pub bytes: Vec<u8>,
    pub etag: Option<String>,
}

/// Pluggable object-level transport used by the serverless delta sync engine.
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait SyncTransport: Send + Sync {
    /// Ensure a directory (or WebDAV collection) exists at `rel_dir` (e.g. `"v1"`).
    async fn ensure_dir(&self, rel_dir: &str) -> AppResult<()>;

    /// Probe the current ETag for `rel_path` without transferring the body.
    /// Returns `Ok(None)` when the object does not exist.
    async fn head_etag(&self, rel_path: &str) -> AppResult<Option<String>>;

    /// Fetch the full object bytes and optional ETag at `rel_path`.
    /// Returns `Ok(None)` when the object does not exist.
    async fn get(&self, rel_path: &str) -> AppResult<Option<FetchedObject>>;

    /// Atomically write `bytes` to `rel_path` and return the new ETag if known.
    async fn put(&self, rel_path: &str, bytes: &[u8]) -> AppResult<Option<String>>;

    /// Verify connectivity and write/read access to the sync root.
    async fn test_connection(&self) -> AppResult<()>;
}

/// Validate a relative sync path (`v1/manifest.json`, etc.) so it can never
/// escape the sync root.
fn validate_rel_path(rel_path: &str) -> AppResult<PathBuf> {
    let trimmed = rel_path.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "empty sync path",
        ));
    }
    let p = Path::new(trimmed);
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(AppError::coded_detail(
                    "cloudSyncInvalidConfig",
                    format!("unsafe sync path: {rel_path}"),
                ));
            }
        }
    }
    Ok(p.to_path_buf())
}

/// Normalize an HTTP ETag header value (strip surrounding quotes and `W/` weak prefix).
pub fn normalize_etag(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_weak = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed);
    without_weak.trim_matches('"').to_string()
}

/// Compute lowercase hex SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

// ─────────────────────────── LocalFolderTransport ───────────────────────────

/// Sync transport backed by a local filesystem directory (including cloud-synced
/// folders like iCloud Drive, Dropbox, OneDrive, Google Drive, or Syncthing).
///
/// Writes are atomic: bytes are written to a hidden sibling temporary file,
/// flushed, and renamed into place so cloud-drive daemons never observe a
/// partially-written JSONL file.
#[derive(Debug, Clone)]
pub struct LocalFolderTransport {
    root: PathBuf,
}

impl LocalFolderTransport {
    pub fn new(root: PathBuf) -> AppResult<Self> {
        if root.as_os_str().is_empty() {
            return Err(AppError::coded_detail(
                "cloudSyncInvalidConfig",
                "folder path is empty",
            ));
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn resolve(&self, rel_path: &str) -> AppResult<PathBuf> {
        let rel = validate_rel_path(rel_path)?;
        Ok(self.root.join(rel))
    }
}

#[async_trait]
impl SyncTransport for LocalFolderTransport {
    async fn ensure_dir(&self, rel_dir: &str) -> AppResult<()> {
        let target = if rel_dir.trim().is_empty() {
            self.root.clone()
        } else {
            self.resolve(rel_dir)?
        };
        tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&target)
                .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))
        })
        .await
        .map_err(|e| AppError::other(format!("blocking task failed: {e}")))?
    }

    async fn head_etag(&self, rel_path: &str) -> AppResult<Option<String>> {
        let path = self.resolve(rel_path)?;
        tokio::task::spawn_blocking(move || match std::fs::read(&path) {
            Ok(bytes) => Ok(Some(sha256_hex(&bytes))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(AppError::coded_detail("cloudSyncIoError", e.to_string())),
        })
        .await
        .map_err(|e| AppError::other(format!("blocking task failed: {e}")))?
    }

    async fn get(&self, rel_path: &str) -> AppResult<Option<FetchedObject>> {
        let path = self.resolve(rel_path)?;
        tokio::task::spawn_blocking(move || match std::fs::read(&path) {
            Ok(bytes) => {
                let etag = Some(sha256_hex(&bytes));
                Ok(Some(FetchedObject { bytes, etag }))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(AppError::coded_detail("cloudSyncIoError", e.to_string())),
        })
        .await
        .map_err(|e| AppError::other(format!("blocking task failed: {e}")))?
    }

    async fn put(&self, rel_path: &str, bytes: &[u8]) -> AppResult<Option<String>> {
        let path = self.resolve(rel_path)?;
        let data = bytes.to_vec();
        let etag = sha256_hex(&data);
        tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
            }
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("sync.dat");
            let nonce: u64 = rand::random();
            let tmp_name = format!(".{file_name}.tmp.{}.{nonce:016x}", std::process::id());
            let tmp_path = path.with_file_name(tmp_name);

            {
                use std::io::Write;
                let mut f = std::fs::File::create(&tmp_path)
                    .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
                f.write_all(&data)
                    .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
                f.sync_all()
                    .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
            }

            if let Err(e) = std::fs::rename(&tmp_path, &path) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(AppError::coded_detail("cloudSyncIoError", e.to_string()));
            }
            Ok(Some(etag))
        })
        .await
        .map_err(|e| AppError::other(format!("blocking task failed: {e}")))?
    }

    async fn test_connection(&self) -> AppResult<()> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || -> AppResult<()> {
            std::fs::create_dir_all(&root)
                .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
            let probe = root.join(format!(".papr-probe-{:016x}.tmp", rand::random::<u64>()));
            std::fs::write(&probe, b"ok")
                .map_err(|e| AppError::coded_detail("cloudSyncIoError", e.to_string()))?;
            let _ = std::fs::remove_file(&probe);
            Ok(())
        })
        .await
        .map_err(|e| AppError::other(format!("blocking task failed: {e}")))?
    }
}

// ─────────────────────────── WebDavTransport ───────────────────────────

/// Returns `true` when `host` is a loopback, RFC1918/ULA/link-local LAN IP, or
/// local hostname (`.local`, `.lan`, `.home`, or single-label hostname).
pub fn is_local_or_lan_host(host: &str) -> bool {
    let lower = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".lan")
        || lower.ends_with(".home")
        || lower.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (seg0 & 0xfe00) == 0xfc00 // fc00::/7 ULA
                    || (seg0 & 0xffc0) == 0xfe80 // fe80::/10 link-local
            }
        };
    }
    // Single-label intranet hostnames like `nas` or `nextcloud-lan`.
    !lower.contains('.')
}

/// Validate and normalize a WebDAV base URL.
///
/// Rejects plaintext `http://` unless `allow_insecure_http` is `true` AND the
/// target host is a local or LAN host.
pub fn validate_webdav_url(raw_url: &str, allow_insecure_http: bool) -> AppResult<Url> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "WebDAV URL is empty",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        AppError::coded_detail("cloudSyncInvalidConfig", format!("invalid URL: {e}"))
    })?;

    // Credentials belong in the dedicated username/password fields so they never
    // end up embedded in stored URLs or surfaced in connection error messages.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "WebDAV URL must not contain embedded credentials",
        ));
    }

    match parsed.scheme() {
        "https" => {}
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if !allow_insecure_http {
                return Err(AppError::code("cloudSyncInsecureHttp"));
            }
            if !is_local_or_lan_host(host) {
                return Err(AppError::code("cloudSyncInsecureHttpPublicHost"));
            }
        }
        other => {
            return Err(AppError::coded_detail(
                "cloudSyncInvalidConfig",
                format!("unsupported URL scheme: {other}"),
            ));
        }
    }

    if parsed.host_str().is_none() {
        return Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "WebDAV URL has no host",
        ));
    }

    Ok(parsed)
}

/// RFC 4918 WebDAV transport using `reqwest` (`MKCOL`, `PROPFIND`, `HEAD`,
/// `GET`, `PUT`, and atomic staging `MOVE` with fallback).
#[derive(Clone)]
pub struct WebDavTransport {
    http: Client,
    base_url: String,
    auth_header: String,
}

impl WebDavTransport {
    pub fn new(
        http: Client,
        url: &str,
        username: &str,
        password: &str,
        allow_insecure_http: bool,
    ) -> AppResult<Self> {
        let parsed = validate_webdav_url(url, allow_insecure_http)?;
        let base_url = parsed.as_str().trim_end_matches('/').to_string();
        let token = base64::engine::general_purpose::STANDARD.encode(format!(
            "{}:{}",
            username.trim(),
            password
        ));
        Ok(Self {
            http,
            base_url,
            auth_header: format!("Basic {token}"),
        })
    }

    fn object_url(&self, rel_path: &str) -> AppResult<String> {
        let rel = validate_rel_path(rel_path)?;
        let joined = rel
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/");
        Ok(format!("{}/{joined}", self.base_url))
    }

    fn dir_url(&self, rel_dir: &str) -> AppResult<String> {
        let trimmed = rel_dir.trim().trim_matches('/');
        if trimmed.is_empty() {
            Ok(format!("{}/", self.base_url))
        } else {
            let rel = validate_rel_path(trimmed)?;
            let joined = rel
                .components()
                .filter_map(|c| c.as_os_str().to_str())
                .collect::<Vec<_>>()
                .join("/");
            Ok(format!("{}/{joined}/", self.base_url))
        }
    }

    fn map_http_status(status: StatusCode, op: &str) -> AppError {
        match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                AppError::code("cloudSyncAuthFailed")
            }
            StatusCode::NOT_FOUND => AppError::code("cloudSyncNotFound"),
            _ => AppError::coded_detail("cloudSyncWebDavError", format!("{op} HTTP {status}")),
        }
    }

    async fn mkcol_url(&self, url: &str) -> AppResult<()> {
        let method = Method::from_bytes(b"MKCOL").expect("MKCOL is a valid HTTP method");
        let resp = self
            .http
            .request(method, url)
            .header("Authorization", &self.auth_header)
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        match resp.status() {
            // 201 Created, 405 Method Not Allowed (already exists per RFC 4918),
            // 200/204/301/302 (some servers return these when collection exists).
            StatusCode::CREATED
            | StatusCode::OK
            | StatusCode::NO_CONTENT
            | StatusCode::METHOD_NOT_ALLOWED => Ok(()),
            status => Err(Self::map_http_status(status, "MKCOL")),
        }
    }
}

#[async_trait]
impl SyncTransport for WebDavTransport {
    async fn ensure_dir(&self, rel_dir: &str) -> AppResult<()> {
        // Ensure base directory exists first.
        let base_dir = self.dir_url("")?;
        self.mkcol_url(&base_dir).await?;

        let trimmed = rel_dir.trim().trim_matches('/');
        if trimmed.is_empty() {
            return Ok(());
        }
        let rel = validate_rel_path(trimmed)?;
        let mut accum = String::new();
        for comp in rel.components() {
            if let Some(seg) = comp.as_os_str().to_str() {
                if !accum.is_empty() {
                    accum.push('/');
                }
                accum.push_str(seg);
                let url = format!("{}/{accum}/", self.base_url);
                self.mkcol_url(&url).await?;
            }
        }
        Ok(())
    }

    async fn head_etag(&self, rel_path: &str) -> AppResult<Option<String>> {
        let url = self.object_url(rel_path)?;
        let resp = self
            .http
            .head(&url)
            .header("Authorization", &self.auth_header)
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        match resp.status() {
            StatusCode::NOT_FOUND => Ok(None),
            s if s.is_success() => {
                let etag = resp
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(normalize_etag)
                    .filter(|s| !s.is_empty());
                Ok(etag)
            }
            status => Err(Self::map_http_status(status, "HEAD")),
        }
    }

    async fn get(&self, rel_path: &str) -> AppResult<Option<FetchedObject>> {
        let url = self.object_url(rel_path)?;
        let resp = self
            .http
            .get(&url)
            .header("Authorization", &self.auth_header)
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        match resp.status() {
            StatusCode::NOT_FOUND => Ok(None),
            s if s.is_success() => {
                let etag = resp
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(normalize_etag)
                    .filter(|s| !s.is_empty());
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?
                    .to_vec();
                Ok(Some(FetchedObject { bytes, etag }))
            }
            status => Err(Self::map_http_status(status, "GET")),
        }
    }

    async fn put(&self, rel_path: &str, bytes: &[u8]) -> AppResult<Option<String>> {
        let target_url = self.object_url(rel_path)?;
        let staging_rel = format!("{rel_path}.tmp-{:016x}", rand::random::<u64>());
        let staging_url = self.object_url(&staging_rel)?;

        // Step 1: PUT payload to a staging path so concurrent readers never see
        // a half-written JSONL file.
        let put_resp = self
            .http
            .put(&staging_url)
            .header("Authorization", &self.auth_header)
            .header("Content-Type", "application/octet-stream")
            .body(bytes.to_vec())
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        if !put_resp.status().is_success() {
            return Err(Self::map_http_status(put_resp.status(), "PUT"));
        }

        // Step 2: Atomically MOVE staging path to target with Overwrite: T.
        let move_method = Method::from_bytes(b"MOVE").expect("MOVE is a valid HTTP method");
        let move_resp = self
            .http
            .request(move_method, &staging_url)
            .header("Authorization", &self.auth_header)
            .header("Destination", &target_url)
            .header("Overwrite", "T")
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        if move_resp.status().is_success() {
            let etag = move_resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(normalize_etag)
                .filter(|s| !s.is_empty());
            if etag.is_some() {
                return Ok(etag);
            }
            return self.head_etag(rel_path).await;
        }

        // Best-effort cleanup of the staging file on MOVE failure/unsupported.
        let _ = self
            .http
            .delete(&staging_url)
            .header("Authorization", &self.auth_header)
            .send()
            .await;

        // Fallback for minimal WebDAV servers that reject MOVE (405/501):
        // direct PUT to the target path.
        if matches!(
            move_resp.status(),
            StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED
        ) {
            let direct = self
                .http
                .put(&target_url)
                .header("Authorization", &self.auth_header)
                .header("Content-Type", "application/octet-stream")
                .body(bytes.to_vec())
                .send()
                .await
                .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;
            if !direct.status().is_success() {
                return Err(Self::map_http_status(direct.status(), "PUT"));
            }
            let etag = direct
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(normalize_etag)
                .filter(|s| !s.is_empty());
            return Ok(etag);
        }

        Err(Self::map_http_status(move_resp.status(), "MOVE"))
    }

    async fn test_connection(&self) -> AppResult<()> {
        let dir_url = self.dir_url("")?;
        let propfind = Method::from_bytes(b"PROPFIND").expect("PROPFIND is a valid HTTP method");
        let resp = self
            .http
            .request(propfind, &dir_url)
            .header("Authorization", &self.auth_header)
            .header("Depth", "0")
            .send()
            .await
            .map_err(|e| AppError::coded_detail("cloudSyncNetworkError", e.to_string()))?;

        match resp.status() {
            StatusCode::MULTI_STATUS | StatusCode::OK | StatusCode::NO_CONTENT => Ok(()),
            StatusCode::NOT_FOUND => {
                // Collection does not exist yet — create it to verify write permissions.
                self.mkcol_url(&dir_url).await
            }
            status => Err(Self::map_http_status(status, "PROPFIND")),
        }
    }
}
