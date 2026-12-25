//! Offline podcast episode download manager with streaming progress,
//! path-traversal protection, partial-file cleanup, and quota-based LRU eviction.

use crate::ai::CancelSignal;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::models::{PodcastDownload, PodcastDownloadProgressEvent};
use reqwest::Client;
use rusqlite::Connection;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

/// Default offline podcast cache quota (2 GiB).
pub const DEFAULT_PODCAST_CACHE_QUOTA_MB: u64 = 2048;
/// Hard per-episode download size cap (1 GiB) to prevent disk exhaustion from
/// hostile or misconfigured podcast enclosures.
pub const MAX_PODCAST_EPISODE_BYTES: u64 = 1024 * 1024 * 1024;
/// Maximum number of manual HTTP redirect hops when downloading a podcast episode.
const MAX_PODCAST_REDIRECTS: usize = 10;
/// Maximum wait for response headers on one HTTP hop.
const PODCAST_RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
/// Maximum wait for the next body chunk; prevents a stalled/hostile server from
/// holding an in-flight download open forever after headers arrive.
const PODCAST_CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
/// Safe fallback MIME type for cached podcast audio responses.
pub const DEFAULT_AUDIO_MIME: &str = "audio/mpeg";
/// Minimum interval between progress callbacks / DB progress updates.
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(200);
/// Allowed audio file extensions when naming cached episodes.
const ALLOWED_AUDIO_EXTS: &[&str] = &["mp3", "m4a", "ogg", "opus", "wav", "aac", "flac", "mp4"];

/// Normalize a candidate audio MIME type against a strict static `audio/*`
/// allowlist. Strips `;...` parameters, ignores case/whitespace, and returns
/// `None` for any non-allowlisted or malformed value (including header
/// injection attempts with CR/LF).
pub fn sanitize_audio_mime(candidate: Option<&str>) -> Option<&'static str> {
    let raw = candidate?.split(';').next()?.trim();
    if raw.is_empty() || raw.bytes().any(|b| b.is_ascii_control()) {
        return None;
    }
    match raw.to_ascii_lowercase().as_str() {
        "audio/mpeg" | "audio/mp3" => Some("audio/mpeg"),
        "audio/mp4" | "audio/m4a" => Some("audio/mp4"),
        "audio/x-m4a" => Some("audio/x-m4a"),
        "audio/aac" => Some("audio/aac"),
        "audio/ogg" | "application/ogg" => Some("audio/ogg"),
        "audio/opus" => Some("audio/opus"),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some("audio/wav"),
        "audio/flac" | "audio/x-flac" => Some("audio/flac"),
        "audio/webm" => Some("audio/webm"),
        _ => None,
    }
}

/// Returns `true` when a `Content-Type` header identifies an active web
/// document (HTML, XHTML, SVG, XML, JS) that must never be cached as audio.
pub fn is_active_document_mime(raw: &str) -> bool {
    let base = raw.split(';').next().unwrap_or("").trim();
    matches!(
        base.to_ascii_lowercase().as_str(),
        "text/html"
            | "application/xhtml+xml"
            | "image/svg+xml"
            | "text/xml"
            | "application/xml"
            | "text/javascript"
            | "application/javascript"
    )
}

/// Map a URL's audio file extension to a static allowlisted `audio/*` MIME type.
pub fn audio_mime_from_ext(url: &str) -> Option<&'static str> {
    match ext_from_url(url)? {
        "mp3" => Some("audio/mpeg"),
        "m4a" | "mp4" => Some("audio/mp4"),
        "ogg" => Some("audio/ogg"),
        "opus" => Some("audio/opus"),
        "wav" => Some("audio/wav"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        _ => None,
    }
}

/// Resolve a safe, allowlisted `audio/*` MIME type from a remote HTTP
/// `Content-Type`, an optional RSS enclosure `mime_type`, and the URL
/// extension. Rejects active document responses (`text/html`, `image/svg+xml`,
/// `application/xhtml+xml`, etc.) outright.
pub fn resolve_safe_audio_mime(
    remote_content_type: Option<&str>,
    fallback_mime: Option<&str>,
    url: &str,
) -> AppResult<&'static str> {
    if let Some(ct) = remote_content_type {
        if is_active_document_mime(ct) {
            return Err(AppError::other(format!(
                "podcast download rejected active content type: {ct}"
            )));
        }
    }
    Ok(sanitize_audio_mime(remote_content_type)
        .or_else(|| sanitize_audio_mime(fallback_mime))
        .or_else(|| audio_mime_from_ext(url))
        .unwrap_or(DEFAULT_AUDIO_MIME))
}

/// Derive a safe, deterministic filename for an episode inside `cache_dir`.
pub fn episode_cache_filename(article_id: i64, url: &str, mime_type: Option<&str>) -> String {
    let ext = ext_from_mime(mime_type)
        .or_else(|| ext_from_url(url))
        .unwrap_or("mp3");
    format!("episode-{article_id}.{ext}")
}

fn ext_from_mime(mime: Option<&str>) -> Option<&'static str> {
    let m = mime?.trim().to_ascii_lowercase();
    if m.contains("mpeg") || m.contains("mp3") {
        Some("mp3")
    } else if m.contains("mp4") || m.contains("m4a") || m.contains("aac") {
        Some("m4a")
    } else if m.contains("opus") {
        Some("opus")
    } else if m.contains("ogg") {
        Some("ogg")
    } else if m.contains("wav") {
        Some("wav")
    } else if m.contains("flac") {
        Some("flac")
    } else {
        None
    }
}

fn ext_from_url(url: &str) -> Option<&'static str> {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let ext = path.rsplit('.').next()?.trim().to_ascii_lowercase();
    ALLOWED_AUDIO_EXTS
        .iter()
        .copied()
        .find(|&allowed| allowed == ext)
}

/// Resolve a relative filename inside `cache_dir`, rejecting any path traversal
/// (`..`, root prefixes, or directory separators).
pub fn resolve_safe_cache_path(cache_dir: &Path, file_name: &str) -> AppResult<PathBuf> {
    let rel = Path::new(file_name);
    let mut comps = rel.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) if !name.is_empty() => Ok(cache_dir.join(name)),
        _ => Err(AppError::other(
            "invalid podcast cache filename (path traversal rejected)",
        )),
    }
}

/// Validate that an existing or candidate `file_path` is strictly contained
/// within `cache_dir` (resolving symlinks when both paths exist).
pub fn validate_path_in_cache_dir(cache_dir: &Path, file_path: &Path) -> AppResult<PathBuf> {
    std::fs::create_dir_all(cache_dir)
        .map_err(|e| AppError::other(format!("create podcast cache dir: {e}")))?;
    let canon_dir = std::fs::canonicalize(cache_dir)
        .map_err(|e| AppError::other(format!("canonicalize cache dir: {e}")))?;

    if file_path.exists() {
        let canon_file = std::fs::canonicalize(file_path)
            .map_err(|e| AppError::other(format!("canonicalize cached file: {e}")))?;
        if !canon_file.starts_with(&canon_dir) || canon_file == canon_dir {
            return Err(AppError::other(
                "podcast cache path escapes cache directory",
            ));
        }
        return Ok(canon_file);
    }

    // For a not-yet-existing path, ensure its parent is `cache_dir` and its
    // filename is a single normal component.
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::other("invalid podcast cache file path"))?;
    let parent = file_path
        .parent()
        .ok_or_else(|| AppError::other("podcast cache path missing parent"))?;
    let canon_parent = std::fs::canonicalize(parent)
        .map_err(|e| AppError::other(format!("canonicalize cache parent: {e}")))?;
    if canon_parent != canon_dir {
        return Err(AppError::other(
            "podcast cache path escapes cache directory",
        ));
    }
    resolve_safe_cache_path(&canon_dir, file_name)
}

/// Read the configured podcast cache quota in bytes from SQLite settings.
pub fn read_cache_quota_bytes(conn: &Connection) -> u64 {
    let mb = db::get_setting(conn, "podcast_cache_quota_mb")
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v >= 64)
        .unwrap_or(DEFAULT_PODCAST_CACHE_QUOTA_MB);
    mb.saturating_mul(1024 * 1024)
}

/// Evict cached podcast episodes (finished/read episodes first, then LRU by
/// `last_accessed_at`) until total cached size is within `quota_bytes`.
/// Returns the list of evicted `article_id`s.
pub fn evict_podcast_cache_if_needed(
    conn: &Connection,
    cache_dir: &Path,
    quota_bytes: u64,
    exclude_article_id: Option<i64>,
) -> AppResult<Vec<i64>> {
    let mut total = db::total_completed_podcast_download_bytes(conn)?.max(0) as u64;
    if total <= quota_bytes {
        return Ok(Vec::new());
    }

    let candidates = db::list_evictable_podcast_downloads(conn, exclude_article_id)?;
    let mut evicted = Vec::new();
    for item in candidates {
        if total <= quota_bytes {
            break;
        }
        let path = PathBuf::from(&item.file_path);
        if let Ok(valid) = validate_path_in_cache_dir(cache_dir, &path) {
            let _ = std::fs::remove_file(&valid);
        }
        let _ = db::delete_podcast_download(conn, item.article_id)?;
        let size = item.total_bytes.unwrap_or(item.downloaded_bytes).max(0) as u64;
        total = total.saturating_sub(size);
        evicted.push(item.article_id);
    }
    Ok(evicted)
}

/// Remove a cached podcast episode file (and any `.part` file) after validating
/// containment inside `cache_dir`, then delete its SQLite record.
pub fn delete_cached_episode(
    conn: &Connection,
    cache_dir: &Path,
    article_id: i64,
) -> AppResult<()> {
    if let Some(path_str) = db::delete_podcast_download(conn, article_id)? {
        let path = PathBuf::from(&path_str);
        if let Ok(valid) = validate_path_in_cache_dir(cache_dir, &path) {
            let _ = std::fs::remove_file(&valid);
        }
        let part_path = PathBuf::from(format!("{path_str}.part"));
        if let Ok(valid_part) = validate_path_in_cache_dir(cache_dir, &part_path) {
            let _ = std::fs::remove_file(&valid_part);
        }
    }
    Ok(())
}

/// Stream a podcast audio enclosure to `cache_dir` via a `.part` temp file,
/// enforcing per-hop SSRF validation with DNS pinning, an `audio/*` MIME
/// allowlist, and a hard streaming byte limit ([`MAX_PODCAST_EPISODE_BYTES`]).
pub async fn download_episode_to_cache<F>(
    client: &Client,
    cache_dir: &Path,
    article_id: i64,
    url: &str,
    mime_type: Option<&str>,
    cancel: &CancelSignal,
    on_progress: F,
) -> AppResult<(PathBuf, Option<String>, u64)>
where
    F: FnMut(PodcastDownloadProgressEvent),
{
    let _ = client; // Per-hop DNS-pinned client is built after validating each hop.
    download_episode_to_cache_inner(
        cache_dir,
        article_id,
        url,
        mime_type,
        MAX_PODCAST_EPISODE_BYTES,
        None,
        cancel,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn download_episode_to_cache_inner<F>(
    cache_dir: &Path,
    article_id: i64,
    url: &str,
    mime_type: Option<&str>,
    max_bytes: u64,
    test_client: Option<&Client>,
    cancel: &CancelSignal,
    mut on_progress: F,
) -> AppResult<(PathBuf, Option<String>, u64)>
where
    F: FnMut(PodcastDownloadProgressEvent),
{
    // Validate initial URL before touching the filesystem.
    let mut current_url = crate::net_guard::validate_public_url(url)?.to_string();

    tokio::fs::create_dir_all(cache_dir)
        .await
        .map_err(|e| AppError::other(format!("create podcast cache dir: {e}")))?;

    let filename = episode_cache_filename(article_id, url, mime_type);
    let final_path = resolve_safe_cache_path(cache_dir, &filename)?;
    let part_filename = format!("{filename}.part");
    let part_path = resolve_safe_cache_path(cache_dir, &part_filename)?;

    // Ensure no stale `.part` file remains before starting.
    let _ = tokio::fs::remove_file(&part_path).await;

    let mut resp_opt: Option<(reqwest::Response, String)> = None;
    for _hop in 0..=MAX_PODCAST_REDIRECTS {
        if cancel.is_cancelled() {
            return Err(AppError::code("podcastDownloadCancelled"));
        }
        let (parsed, resp) = if let Some(tc) = test_client {
            let parsed = crate::net_guard::validate_public_url(&current_url)?;
            let resp =
                tc.get(parsed.as_str()).send().await.map_err(|e| {
                    AppError::other(format!("podcast download request failed: {e}"))
                })?;
            (parsed, resp)
        } else {
            let (parsed, host, addrs) =
                crate::net_guard::validate_and_resolve_public_url(&current_url).await?;
            let hop_client = Client::builder()
                .user_agent(crate::ingestion::fetch::USER_AGENT)
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .cookie_store(false)
                .use_rustls_tls()
                .connect_timeout(Duration::from_secs(15))
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|e| AppError::other(format!("podcast download client: {e}")))?;
            let resp = tokio::time::timeout(
                PODCAST_RESPONSE_TIMEOUT,
                hop_client.get(parsed.as_str()).send(),
            )
            .await
            .map_err(|_| AppError::other("podcast download request timed out"))?
            .map_err(|e| AppError::other(format!("podcast download request failed: {e}")))?;
            (parsed, resp)
        };

        if crate::ingestion::fetch::is_redirect_status(resp.status()) {
            let loc = crate::ingestion::fetch::extract_redirect_location(resp.headers())
                .ok_or_else(|| AppError::other("podcast download redirect missing Location"))?;
            let next = parsed
                .join(loc)
                .map_err(|_| AppError::other("podcast download invalid redirect URL"))?;
            current_url = crate::net_guard::validate_public_url(next.as_str())?.to_string();
            continue;
        }

        resp_opt = Some((resp, parsed.to_string()));
        break;
    }

    let (mut resp, final_url) =
        resp_opt.ok_or_else(|| AppError::other("podcast download exceeded redirect limit"))?;

    if !resp.status().is_success() {
        return Err(AppError::other(format!(
            "podcast download HTTP {}",
            resp.status()
        )));
    }

    let remote_ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    let resolved_mime =
        Some(resolve_safe_audio_mime(remote_ct, mime_type, &final_url)?.to_string());

    let total_bytes = resp.content_length();
    if let Some(len) = total_bytes {
        if len > max_bytes {
            return Err(AppError::other(format!(
                "podcast episode exceeds maximum allowed size ({len} > {max_bytes} bytes)"
            )));
        }
    }

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| AppError::other(format!("create partial podcast file: {e}")))?;

    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - PROGRESS_EMIT_INTERVAL;

    loop {
        if cancel.is_cancelled() {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(AppError::code("podcastDownloadCancelled"));
        }

        let chunk = match tokio::time::timeout(PODCAST_CHUNK_TIMEOUT, resp.chunk()).await {
            Ok(Ok(Some(c))) => c,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(AppError::other(format!(
                    "podcast download stream error: {e}"
                )));
            }
            Err(_) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(AppError::other("podcast download stream timed out"));
            }
        };

        let next_downloaded = downloaded.saturating_add(chunk.len() as u64);
        if next_downloaded > max_bytes {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(AppError::other(format!(
                "podcast episode exceeds maximum allowed size ({next_downloaded} > {max_bytes} bytes)"
            )));
        }

        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(AppError::other(format!("write podcast cache file: {e}")));
        }

        downloaded = next_downloaded;
        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_emit = Instant::now();
            let progress = total_bytes
                .filter(|&t| t > 0)
                .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 1.0))
                .unwrap_or(0.0);
            on_progress(PodcastDownloadProgressEvent {
                article_id,
                status: "downloading".to_string(),
                downloaded_bytes: downloaded,
                total_bytes,
                progress,
                error: None,
            });
        }
    }

    if let Err(e) = file.flush().await {
        drop(file);
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(AppError::other(format!("flush podcast cache file: {e}")));
    }
    drop(file);

    if cancel.is_cancelled() {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(AppError::code("podcastDownloadCancelled"));
    }
    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(AppError::other("podcast download returned an empty body"));
    }

    tokio::fs::rename(&part_path, &final_path)
        .await
        .map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            AppError::other(format!("finalize podcast cache file: {e}"))
        })?;

    Ok((final_path, resolved_mime, downloaded))
}

/// Helper to check whether a completed `PodcastDownload` exists and its file is
/// still present inside `cache_dir`.
pub fn verified_cached_file(download: &PodcastDownload, cache_dir: &Path) -> Option<PathBuf> {
    if download.status != "completed" {
        return None;
    }
    let path = PathBuf::from(&download.file_path);
    if !path.is_file() {
        return None;
    }
    validate_path_in_cache_dir(cache_dir, &path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{complete_podcast_download, insert_feed, upsert_podcast_download};
    use rusqlite::params;

    #[test]
    fn rejects_path_traversal_and_escapes() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(resolve_safe_cache_path(tmp.path(), "../evil.mp3").is_err());
        assert!(resolve_safe_cache_path(tmp.path(), "/etc/passwd").is_err());
        assert!(resolve_safe_cache_path(tmp.path(), "sub/ep.mp3").is_err());

        let ok = resolve_safe_cache_path(tmp.path(), "episode-42.mp3").unwrap();
        assert_eq!(ok, tmp.path().join("episode-42.mp3"));

        let outside = tmp.path().parent().unwrap().join("outside.mp3");
        assert!(validate_path_in_cache_dir(tmp.path(), &outside).is_err());
    }

    #[test]
    fn evicts_finished_lru_episodes_when_over_quota() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("test.db");
        let conn = db::open(&db_path).unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/pod.xml",
            None,
            "Pod",
            None,
            crate::models::SourceType::Podcast,
            None,
        )
        .unwrap();

        for guid in ["e1", "e2", "e3"] {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title) VALUES (?1, ?2, ?2)",
                params![feed_id, guid],
            )
            .unwrap();
        }
        let ids: Vec<i64> = {
            let mut stmt = conn
                .prepare("SELECT id FROM articles ORDER BY id ASC")
                .unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };

        // Mark e1 as read (finished), e2 and e3 as unread.
        conn.execute(
            "UPDATE articles SET is_read = 1 WHERE id = ?1",
            params![ids[0]],
        )
        .unwrap();

        for (i, &id) in ids.iter().enumerate() {
            let p = tmp.path().join(format!("episode-{id}.mp3"));
            std::fs::write(&p, vec![0u8; 600]).unwrap();
            upsert_podcast_download(
                &conn,
                id,
                &format!("https://example.com/{id}.mp3"),
                p.to_str().unwrap(),
                Some("audio/mpeg"),
                Some(600),
            )
            .unwrap();
            complete_podcast_download(&conn, id, p.to_str().unwrap(), Some("audio/mpeg"), 600)
                .unwrap();
            // Make e2 older than e3
            conn.execute(
                "UPDATE podcast_downloads SET last_accessed_at = datetime('now', ?2) WHERE article_id = ?1",
                params![id, format!("-{} minutes", 30 - (i as i64 * 10))],
            )
            .unwrap();
        }

        // Total = 1800 bytes, quota = 1000 bytes, protect ids[2] -> should evict ids[0] (finished) and ids[1] (oldest unread).
        let evicted = evict_podcast_cache_if_needed(&conn, tmp.path(), 1000, Some(ids[2])).unwrap();
        assert_eq!(evicted, vec![ids[0], ids[1]]);
        assert!(!tmp.path().join(format!("episode-{}.mp3", ids[0])).exists());
        assert!(!tmp.path().join(format!("episode-{}.mp3", ids[1])).exists());
        assert!(tmp.path().join(format!("episode-{}.mp3", ids[2])).exists());
    }

    #[test]
    fn sanitize_and_resolve_audio_mime_enforces_allowlist() {
        assert_eq!(
            sanitize_audio_mime(Some("audio/mpeg; charset=binary")),
            Some("audio/mpeg")
        );
        assert_eq!(
            sanitize_audio_mime(Some("audio/x-m4a")),
            Some("audio/x-m4a")
        );
        assert_eq!(sanitize_audio_mime(Some("text/html")), None);
        assert_eq!(sanitize_audio_mime(Some("image/svg+xml")), None);
        assert_eq!(
            sanitize_audio_mime(Some("audio/mpeg\r\nX-Injected: 1")),
            None
        );

        // Active document types are rejected outright.
        assert!(resolve_safe_audio_mime(
            Some("text/html; charset=utf-8"),
            Some("audio/mpeg"),
            "https://cdn.example/ep.mp3"
        )
        .is_err());
        assert!(resolve_safe_audio_mime(
            Some("image/svg+xml"),
            Some("audio/mpeg"),
            "https://cdn.example/ep.mp3"
        )
        .is_err());

        // application/octet-stream falls back safely to RSS enclosure or URL extension.
        assert_eq!(
            resolve_safe_audio_mime(
                Some("application/octet-stream"),
                Some("image/svg+xml"),
                "https://cdn.example/ep.m4a"
            )
            .unwrap(),
            "audio/mp4"
        );
        assert_eq!(
            resolve_safe_audio_mime(None, None, "https://cdn.example/no-ext").unwrap(),
            "audio/mpeg"
        );
    }

    struct LoopbackTestResolver {
        addr: std::net::SocketAddr,
    }

    impl reqwest::dns::Resolve for LoopbackTestResolver {
        fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let addr = self.addr;
            Box::pin(async move {
                let iter: reqwest::dns::Addrs = Box::new(std::iter::once(addr));
                Ok(iter)
            })
        }
    }

    #[tokio::test]
    async fn download_episode_blocks_ssrf_active_mime_and_oversized_streams() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let canary_hits = Arc::new(AtomicUsize::new(0));
        let canary_srv = Arc::clone(&canary_hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let canary = Arc::clone(&canary_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let canary = Arc::clone(&canary);
                        async move {
                            match req.uri().path() {
                                "/ssrf-marker.mp3" => {
                                    canary.fetch_add(1, Ordering::SeqCst);
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .header(header::CONTENT_TYPE, "audio/mpeg")
                                            .body(Full::new(Bytes::from_static(b"ID3canary")))
                                            .unwrap(),
                                    )
                                }
                                "/redirect-loopback.mp3" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(
                                            header::LOCATION,
                                            format!("http://{addr}/ssrf-marker.mp3"),
                                        )
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/xss.mp3" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                                        .body(Full::new(Bytes::from_static(
                                            b"<!doctype html><script>alert(1)</script>",
                                        )))
                                        .unwrap(),
                                ),
                                "/huge.mp3" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "audio/mpeg")
                                        .body(Full::new(Bytes::from(vec![b'A'; 4096])))
                                        .unwrap(),
                                ),
                                "/octet.m4a" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/octet-stream")
                                        .body(Full::new(Bytes::from_static(b"fake-m4a-data")))
                                        .unwrap(),
                                ),
                                _ => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_FOUND)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let client = Client::new();
        let cancel = CancelSignal::new();

        // Direct loopback & non-http schemes rejected before connecting.
        for bad in [
            format!("http://{addr}/ssrf-marker.mp3"),
            "http://[::1]/ep.mp3".to_string(),
            "file:///etc/passwd".to_string(),
        ] {
            let res = download_episode_to_cache(
                &client,
                tmp.path(),
                101,
                &bad,
                Some("audio/mpeg"),
                &cancel,
                |_| {},
            )
            .await;
            assert!(res.is_err(), "expected {bad} to fail");
        }
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        let test_client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        // 302 redirect to loopback is blocked with 0 canary hits.
        let redir_url = format!(
            "http://cdn.example.test:{}/redirect-loopback.mp3",
            addr.port()
        );
        assert!(download_episode_to_cache_inner(
            tmp.path(),
            102,
            &redir_url,
            Some("audio/mpeg"),
            1024 * 1024,
            Some(&test_client),
            &cancel,
            |_| {},
        )
        .await
        .is_err());
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // text/html response is rejected.
        let xss_url = format!("http://cdn.example.test:{}/xss.mp3", addr.port());
        assert!(download_episode_to_cache_inner(
            tmp.path(),
            103,
            &xss_url,
            Some("audio/mpeg"),
            1024 * 1024,
            Some(&test_client),
            &cancel,
            |_| {},
        )
        .await
        .is_err());

        // Oversized response is rejected and leaves no .part file.
        let huge_url = format!("http://cdn.example.test:{}/huge.mp3", addr.port());
        assert!(download_episode_to_cache_inner(
            tmp.path(),
            104,
            &huge_url,
            Some("audio/mpeg"),
            1024,
            Some(&test_client),
            &cancel,
            |_| {},
        )
        .await
        .is_err());
        assert!(!tmp.path().join("episode-104.mp3.part").exists());

        // application/octet-stream with malicious RSS fallback normalizes by extension.
        let octet_url = format!("http://cdn.example.test:{}/octet.m4a", addr.port());
        let (_, mime, len) = download_episode_to_cache_inner(
            tmp.path(),
            105,
            &octet_url,
            Some("image/svg+xml"),
            1024 * 1024,
            Some(&test_client),
            &cancel,
            |_| {},
        )
        .await
        .expect("octet-stream m4a should succeed");
        assert_eq!(mime.as_deref(), Some("audio/mp4"));
        assert_eq!(len, 13);

        server.abort();
    }

    #[tokio::test]
    async fn download_episode_handles_non_redirect_3xx_and_location_edge_cases() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        match req.uri().path() {
                            "/r304" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_MODIFIED)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r300" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MULTIPLE_CHOICES)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-missing" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-tab" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(
                                        header::LOCATION,
                                        header::HeaderValue::from_bytes(b"/audio/\tbad.mp3")
                                            .unwrap(),
                                    )
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-trimmed-utf8" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(
                                        header::HeaderName::from_static("location"),
                                        header::HeaderValue::from_bytes(
                                            "  /audio/播客.mp3  ".as_bytes(),
                                        )
                                        .unwrap(),
                                    )
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/audio/%E6%92%AD%E5%AE%A2.mp3" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(header::CONTENT_TYPE, "audio/mpeg")
                                    .body(Full::new(Bytes::from_static(b"ID3utf8ok")))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let cancel = CancelSignal::new();
        let test_client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();
        let base = format!("http://cdn.example.test:{}", addr.port());

        // 304 and 300 report HTTP 3xx rather than "missing Location".
        for (idx, (path, expected)) in [("/r304", "HTTP 304"), ("/r300", "HTTP 300")]
            .into_iter()
            .enumerate()
        {
            let err = download_episode_to_cache_inner(
                tmp.path(),
                200 + idx as i64,
                &format!("{base}{path}"),
                Some("audio/mpeg"),
                1024 * 1024,
                Some(&test_client),
                &cancel,
                |_| {},
            )
            .await
            .expect_err(&format!("{path} must fail as non-2xx"))
            .to_string();
            assert!(
                err.contains(expected),
                "expected {expected} for {path}, got: {err}"
            );
            assert!(
                !err.contains("missing Location"),
                "{path} must not fail as missing Location: {err}"
            );
        }

        // 302 missing Location or containing control char rejects cleanly.
        for (idx, path) in ["/r302-missing", "/r302-tab"].into_iter().enumerate() {
            let err = download_episode_to_cache_inner(
                tmp.path(),
                210 + idx as i64,
                &format!("{base}{path}"),
                Some("audio/mpeg"),
                1024 * 1024,
                Some(&test_client),
                &cancel,
                |_| {},
            )
            .await
            .expect_err(&format!("{path} must fail"))
            .to_string();
            assert!(
                err.contains("podcast download redirect missing Location"),
                "unexpected error for {path}: {err}"
            );
        }

        // Trimmed lowercase UTF-8 Location header succeeds.
        let (_, mime, len) = download_episode_to_cache_inner(
            tmp.path(),
            220,
            &format!("{base}/r302-trimmed-utf8"),
            Some("audio/mpeg"),
            1024 * 1024,
            Some(&test_client),
            &cancel,
            |_| {},
        )
        .await
        .expect("trimmed UTF-8 Location redirect should succeed");
        assert_eq!(mime.as_deref(), Some("audio/mpeg"));
        assert_eq!(len, 9);

        server.abort();
    }
}
