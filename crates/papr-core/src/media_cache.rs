//! Bounded, SHA-256-keyed on-disk cache for article images.
//!
//! Stores fetched image bytes under `<app_data_dir>/media-cache/<sha256>` so
//! offline reading and hotlink-protected hosts render reliably without
//! repeating upstream HTTP requests.
//!
//! Eviction has two legs:
//! - **Age pruning** removes files older than `media_cache_max_age_days`
//!   (default 7 days), **never** deleting images referenced by starred or
//!   read-later articles.
//! - **Size pruning** evicts least-recently-used files (tracked via file
//!   modification time, refreshed on cache hits) whenever total cache bytes
//!   exceed `media_cache_max_size_mb` (default 200 MB), evicting unprotected
//!   files before any protected ones.

use crate::db;
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

/// SQLite setting key for maximum disk media cache size in MiB.
pub const MEDIA_CACHE_MAX_SIZE_MB_KEY: &str = "media_cache_max_size_mb";
/// SQLite setting key for maximum disk media cache file age in days.
pub const MEDIA_CACHE_MAX_AGE_DAYS_KEY: &str = "media_cache_max_age_days";
/// SQLite setting key for enabling background full-text & media prefetch.
pub const PREFETCH_FULLTEXT_ENABLED_KEY: &str = "prefetch_fulltext_enabled";
/// SQLite setting key recording the Unix timestamp of the last periodic prune.
pub const MEDIA_CACHE_LAST_PRUNE_KEY: &str = "media_cache_last_prune";

/// Conservative defaults matching MrRSS (`settings_schema.json`).
pub const DEFAULT_MAX_SIZE_MB: u64 = 200;
pub const MIN_MAX_SIZE_MB: u64 = 50;
pub const MAX_MAX_SIZE_MB: u64 = 2048;

pub const DEFAULT_MAX_AGE_DAYS: u64 = 7;
pub const MIN_MAX_AGE_DAYS: u64 = 1;
pub const MAX_MAX_AGE_DAYS: u64 = 90;

const BYTES_PER_MB: u64 = 1024 * 1024;
const SECS_PER_DAY: u64 = 86_400;

/// User-configurable media cache and background prefetch settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MediaCacheSettings {
    pub max_size_mb: u64,
    pub max_age_days: u64,
    pub prefetch_enabled: bool,
}

impl Default for MediaCacheSettings {
    fn default() -> Self {
        Self {
            max_size_mb: DEFAULT_MAX_SIZE_MB,
            max_age_days: DEFAULT_MAX_AGE_DAYS,
            prefetch_enabled: true,
        }
    }
}

impl MediaCacheSettings {
    /// Load media cache settings from SQLite, falling back to conservative defaults.
    pub fn from_conn(conn: &Connection) -> Self {
        let max_size_mb =
            db::setting_parsed::<u64>(conn, MEDIA_CACHE_MAX_SIZE_MB_KEY, DEFAULT_MAX_SIZE_MB)
                .clamp(MIN_MAX_SIZE_MB, MAX_MAX_SIZE_MB);
        let max_age_days =
            db::setting_parsed::<u64>(conn, MEDIA_CACHE_MAX_AGE_DAYS_KEY, DEFAULT_MAX_AGE_DAYS)
                .clamp(MIN_MAX_AGE_DAYS, MAX_MAX_AGE_DAYS);
        let prefetch_enabled = db::setting_flag(conn, PREFETCH_FULLTEXT_ENABLED_KEY, true);
        Self {
            max_size_mb,
            max_age_days,
            prefetch_enabled,
        }
    }

    pub fn max_bytes(self) -> u64 {
        self.max_size_mb.saturating_mul(BYTES_PER_MB)
    }
}

/// Snapshot of on-disk media cache usage.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MediaCacheStats {
    pub total_bytes: u64,
    pub file_count: u64,
}

/// Summary of a cache pruning pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PruneReport {
    pub removed_files: u64,
    pub freed_bytes: u64,
}

/// Bounded on-disk image cache stored under a dedicated directory.
pub struct MediaCache {
    dir: PathBuf,
    /// Serializes eviction and clear operations so concurrent writes/prunes
    /// never race on directory scans.
    op_lock: Mutex<()>,
    /// Monotonic counter for unique temporary filenames during atomic writes.
    tmp_seq: AtomicU64,
}

#[derive(Debug)]
struct CacheEntry {
    key: String,
    path: PathBuf,
    size: u64,
    modified: SystemTime,
}

impl MediaCache {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            op_lock: Mutex::new(()),
            tmp_seq: AtomicU64::new(0),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Deterministic lowercase hex SHA-256 cache key for an image URL.
    pub fn key_for_url(url: &str) -> String {
        let digest = Sha256::digest(url.as_bytes());
        let mut hex = String::with_capacity(64);
        for byte in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        hex
    }

    /// Build a set of protected cache keys from a slice of image URLs
    /// (for example, images belonging to starred or read-later articles).
    pub fn keys_for_urls<'a>(urls: impl IntoIterator<Item = &'a str>) -> HashSet<String> {
        urls.into_iter().map(Self::key_for_url).collect()
    }

    fn path_for_key(&self, key: &str) -> PathBuf {
        self.dir.join(key)
    }

    /// Fast check for whether an image URL is currently cached on disk.
    pub fn has(&self, url: &str) -> bool {
        let key = Self::key_for_url(url);
        self.path_for_key(&key).is_file()
    }

    /// Read cached bytes for `url`, refreshing the file's mtime for LRU tracking.
    pub fn get(&self, url: &str) -> Option<Vec<u8>> {
        let key = Self::key_for_url(url);
        let path = self.path_for_key(&key);
        let bytes = fs::read(&path).ok()?;
        if bytes.is_empty() {
            return None;
        }
        // Touch mtime so LRU eviction prefers keeping recently read images.
        touch_mtime(&path);
        Some(bytes)
    }

    /// Persist `bytes` for `url` atomically, then enforce `max_bytes` via LRU
    /// eviction if the cache now exceeds the configured size budget.
    pub fn put(
        &self,
        url: &str,
        bytes: &[u8],
        max_bytes: u64,
        protected_keys: &HashSet<String>,
    ) -> io::Result<()> {
        if bytes.is_empty() || max_bytes == 0 || (bytes.len() as u64) > max_bytes {
            return Ok(());
        }
        fs::create_dir_all(&self.dir)?;

        let key = Self::key_for_url(url);
        let final_path = self.path_for_key(&key);
        let seq = self.tmp_seq.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .dir
            .join(format!("{key}.{}.{seq}.tmp", std::process::id()));

        if let Err(e) = fs::write(&tmp_path, bytes) {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
        if let Err(e) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }

        // Enforce the byte cap immediately if the cache grew past `max_bytes`.
        let _guard = self.op_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.prune_by_size_locked(max_bytes, protected_keys);
        Ok(())
    }

    /// Current total bytes and file count in the cache directory.
    pub fn stats(&self) -> MediaCacheStats {
        let entries = self.scan_entries();
        let total_bytes = entries.iter().map(|e| e.size).sum();
        MediaCacheStats {
            total_bytes,
            file_count: entries.len() as u64,
        }
    }

    /// Prune expired files older than `max_age_days` (skipping `protected_keys`),
    /// then evict least-recently-used files until total size is `<= max_bytes`.
    pub fn prune(
        &self,
        max_age_days: u64,
        max_bytes: u64,
        protected_keys: &HashSet<String>,
    ) -> PruneReport {
        self.prune_at(SystemTime::now(), max_age_days, max_bytes, protected_keys)
    }

    /// Deterministic variant of [`prune`] accepting an explicit `now` timestamp
    /// (useful for tests).
    pub fn prune_at(
        &self,
        now: SystemTime,
        max_age_days: u64,
        max_bytes: u64,
        protected_keys: &HashSet<String>,
    ) -> PruneReport {
        let _guard = self.op_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut report = PruneReport::default();

        let cutoff = now.checked_sub(Duration::from_secs(
            max_age_days.saturating_mul(SECS_PER_DAY),
        ));
        let mut remaining = Vec::new();

        for entry in self.scan_entries() {
            let is_expired = cutoff.is_some_and(|c| entry.modified < c);
            if is_expired && !protected_keys.contains(&entry.key) {
                if fs::remove_file(&entry.path).is_ok() {
                    report.removed_files += 1;
                    report.freed_bytes += entry.size;
                }
            } else {
                remaining.push(entry);
            }
        }

        let size_report = Self::evict_to_size(remaining, max_bytes, protected_keys);
        report.removed_files += size_report.removed_files;
        report.freed_bytes += size_report.freed_bytes;
        report
    }

    /// Remove all cached media files (including protected ones) and return
    /// total bytes freed.
    pub fn clear(&self) -> io::Result<u64> {
        let _guard = self.op_lock.lock().unwrap_or_else(|e| e.into_inner());
        if !self.dir.exists() {
            return Ok(0);
        }
        let mut freed = 0u64;
        for entry in fs::read_dir(&self.dir)? {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&path).is_ok() {
                freed += size;
            }
        }
        Ok(freed)
    }

    fn prune_by_size_locked(
        &self,
        max_bytes: u64,
        protected_keys: &HashSet<String>,
    ) -> PruneReport {
        let entries = self.scan_entries();
        let total: u64 = entries.iter().map(|e| e.size).sum();
        if total <= max_bytes {
            return PruneReport::default();
        }
        Self::evict_to_size(entries, max_bytes, protected_keys)
    }

    fn evict_to_size(
        mut entries: Vec<CacheEntry>,
        max_bytes: u64,
        protected_keys: &HashSet<String>,
    ) -> PruneReport {
        let mut total: u64 = entries.iter().map(|e| e.size).sum();
        if total <= max_bytes {
            return PruneReport::default();
        }
        // Sort oldest / least-recently-used first. Evict unprotected files
        // before touching any protected (starred / read-later) file.
        entries.sort_by(|a, b| {
            let a_prot = protected_keys.contains(&a.key);
            let b_prot = protected_keys.contains(&b.key);
            a_prot
                .cmp(&b_prot)
                .then_with(|| a.modified.cmp(&b.modified))
        });

        let mut report = PruneReport::default();
        for entry in entries {
            if total <= max_bytes {
                break;
            }
            if fs::remove_file(&entry.path).is_ok() {
                total = total.saturating_sub(entry.size);
                report.removed_files += 1;
                report.freed_bytes += entry.size;
            }
        }
        report
    }

    fn scan_entries(&self) -> Vec<CacheEntry> {
        let Ok(read_dir) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut entries = Vec::new();
        for dir_entry in read_dir.flatten() {
            let path = dir_entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            // Skip in-progress atomic write temp files.
            if name.ends_with(".tmp") {
                continue;
            }
            let Ok(meta) = dir_entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            entries.push(CacheEntry {
                key: name.to_string(),
                path,
                size: meta.len(),
                modified,
            });
        }
        entries
    }
}

fn touch_mtime(path: &Path) {
    if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn put_get_roundtrip_and_deterministic_key() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(tmp.path().join("media-cache"));
        let url = "https://example.com/hero.png";

        assert_eq!(MediaCache::key_for_url(url).len(), 64);
        assert_eq!(MediaCache::key_for_url(url), MediaCache::key_for_url(url));
        assert!(!cache.has(url));
        assert!(cache.get(url).is_none());

        let payload = b"\x89PNG\r\n\x1a\nhello-image";
        cache
            .put(url, payload, 1024 * 1024, &HashSet::new())
            .unwrap();

        assert!(cache.has(url));
        assert_eq!(cache.get(url).as_deref(), Some(payload.as_slice()));
        let stats = cache.stats();
        assert_eq!(stats.file_count, 1);
        assert_eq!(stats.total_bytes, payload.len() as u64);
    }

    #[test]
    fn age_pruning_removes_expired_but_preserves_protected_saved_images() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(tmp.path().join("media-cache"));
        let expired_url = "https://example.com/old.jpg";
        let saved_url = "https://example.com/starred.jpg";
        let fresh_url = "https://example.com/fresh.jpg";

        cache
            .put(expired_url, &[1u8; 64], 1024, &HashSet::new())
            .unwrap();
        cache
            .put(saved_url, &[2u8; 64], 1024, &HashSet::new())
            .unwrap();
        cache
            .put(fresh_url, &[3u8; 64], 1024, &HashSet::new())
            .unwrap();

        // Backdate expired_url and saved_url to 10 days ago.
        let now = SystemTime::now();
        let ten_days_ago = now - Duration::from_secs(10 * SECS_PER_DAY);
        for url in [expired_url, saved_url] {
            let path = cache.path_for_key(&MediaCache::key_for_url(url));
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(ten_days_ago)
                .unwrap();
        }

        let protected = MediaCache::keys_for_urls([saved_url]);
        let report = cache.prune_at(now, 7, 1024, &protected);

        assert_eq!(report.removed_files, 1);
        assert_eq!(report.freed_bytes, 64);
        assert!(!cache.has(expired_url));
        assert!(
            cache.has(saved_url),
            "starred/read-later image must survive age pruning"
        );
        assert!(cache.has(fresh_url));
    }

    #[test]
    fn lru_size_pruning_evicts_oldest_accessed_files_within_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(tmp.path().join("media-cache"));
        let u1 = "https://example.com/1.jpg";
        let u2 = "https://example.com/2.jpg";
        let u3 = "https://example.com/3.jpg";

        let now = SystemTime::now();
        cache.put(u1, &[1u8; 100], 1000, &HashSet::new()).unwrap();
        cache.put(u2, &[2u8; 100], 1000, &HashSet::new()).unwrap();
        cache.put(u3, &[3u8; 100], 1000, &HashSet::new()).unwrap();

        // Set explicit mtimes: u1 oldest, u2 middle, u3 newest.
        for (url, secs_ago) in [(u1, 300u64), (u2, 200u64), (u3, 100u64)] {
            let path = cache.path_for_key(&MediaCache::key_for_url(url));
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now - Duration::from_secs(secs_ago))
                .unwrap();
        }

        // Touch u1 via `get` so u2 becomes the least-recently-used file.
        thread::sleep(Duration::from_millis(15));
        assert!(cache.get(u1).is_some());

        // Enforce 200-byte limit: u2 should be evicted, keeping u1 and u3.
        let report = cache.prune(7, 200, &HashSet::new());
        assert_eq!(report.removed_files, 1);
        assert!(cache.has(u1));
        assert!(!cache.has(u2));
        assert!(cache.has(u3));
        assert!(cache.stats().total_bytes <= 200);
    }

    #[test]
    fn put_enforces_max_bytes_automatically_and_clear_removes_everything() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(tmp.path().join("media-cache"));
        let u1 = "https://example.com/a.jpg";
        let u2 = "https://example.com/b.jpg";
        let u3 = "https://example.com/c.jpg";

        let now = SystemTime::now();
        cache.put(u1, &[1u8; 80], 160, &HashSet::new()).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(cache.path_for_key(&MediaCache::key_for_url(u1)))
            .unwrap()
            .set_modified(now - Duration::from_secs(60))
            .unwrap();

        cache.put(u2, &[2u8; 80], 160, &HashSet::new()).unwrap();
        assert_eq!(cache.stats().total_bytes, 160);

        // Writing u3 pushes total to 240 > 160 -> u1 must be evicted immediately.
        cache.put(u3, &[3u8; 80], 160, &HashSet::new()).unwrap();
        assert!(cache.stats().total_bytes <= 160);
        assert!(!cache.has(u1));
        assert!(cache.has(u2));
        assert!(cache.has(u3));

        // Clear removes everything and reports freed bytes.
        let freed = cache.clear().unwrap();
        assert_eq!(freed, 160);
        assert_eq!(cache.stats(), MediaCacheStats::default());
    }
}
