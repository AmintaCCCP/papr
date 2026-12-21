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
/// Minimum interval between progress callbacks / DB progress updates.
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(200);
/// Allowed audio file extensions when naming cached episodes.
const ALLOWED_AUDIO_EXTS: &[&str] = &["mp3", "m4a", "ogg", "opus", "wav", "aac", "flac", "mp4"];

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
/// emitting throttled progress updates, checking `cancel`, cleaning up partial
/// files on failure/cancellation, and atomically renaming on completion.
pub async fn download_episode_to_cache<F>(
    client: &Client,
    cache_dir: &Path,
    article_id: i64,
    url: &str,
    mime_type: Option<&str>,
    cancel: &CancelSignal,
    mut on_progress: F,
) -> AppResult<(PathBuf, Option<String>, u64)>
where
    F: FnMut(PodcastDownloadProgressEvent),
{
    tokio::fs::create_dir_all(cache_dir)
        .await
        .map_err(|e| AppError::other(format!("create podcast cache dir: {e}")))?;

    let filename = episode_cache_filename(article_id, url, mime_type);
    let final_path = resolve_safe_cache_path(cache_dir, &filename)?;
    let part_filename = format!("{filename}.part");
    let part_path = resolve_safe_cache_path(cache_dir, &part_filename)?;

    // Ensure no stale `.part` file remains before starting.
    let _ = tokio::fs::remove_file(&part_path).await;

    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| AppError::other(format!("podcast download request failed: {e}")))?;

    if !resp.status().is_success() {
        return Err(AppError::other(format!(
            "podcast download HTTP {}",
            resp.status()
        )));
    }

    let resolved_mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| mime_type.map(str::to_string));

    let total_bytes = resp.content_length();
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

        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(AppError::other(format!(
                    "podcast download stream error: {e}"
                )));
            }
        };

        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(AppError::other(format!("write podcast cache file: {e}")));
        }

        downloaded = downloaded.saturating_add(chunk.len() as u64);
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
}
