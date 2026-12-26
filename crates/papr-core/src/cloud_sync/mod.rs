//! Serverless delta sync engine over local cloud-synced folders and WebDAV.
//!
//! Stores 5 versioned JSONL domains under `v1/` plus a top-level
//! `v1/manifest.json` with per-domain SHA-256 digests so idle syncs exit early
//! via HTTP ETag / manifest checks without downloading unchanged domains or
//! rewriting SQLite rows.
//!
//! All configuration lives in dedicated `cloud_sync_*` setting keys so existing
//! FreshRSS / Miniflux (`freshrss_*`) sync remains completely independent.

pub mod merge;
pub mod model;
pub mod transport;

use crate::cloud_sync::merge::{
    merge_article_states, merge_highlights, merge_rules, merge_subscriptions, merge_tags,
};
use crate::cloud_sync::model::{
    article_tag_sync_key, canonical_article_key, decode_jsonl, domain_rel_path, encode_jsonl,
    highlight_sync_key, ArticleStateRecord, ArticleTagSyncRecord, DomainDigest, FeedSyncRecord,
    FolderSyncRecord, HighlightSyncRecord, RuleConditionSync, RuleSyncRecord, SubscriptionRecord,
    SyncManifest, TagDomainRecord, TagSyncRecord, ALL_DOMAINS, DOMAIN_ARTICLE_STATE, DOMAIN_DIR,
    DOMAIN_HIGHLIGHTS, DOMAIN_RULES, DOMAIN_SUBSCRIPTIONS, DOMAIN_TAGS, KEY_SEP, MANIFEST_REL_PATH,
    SCHEMA_VERSION,
};
use crate::cloud_sync::transport::{
    sha256_hex, validate_webdav_url, LocalFolderTransport, SyncTransport, WebDavTransport,
};
use crate::db::{self, DbPool};
use crate::error::{AppError, AppResult};
use crate::models::{RuleActionConfig, RuleCondition, RuleRewrite};
use reqwest::Client;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

// ─────────────────────────── Setting Keys ───────────────────────────

const KEY_PROVIDER: &str = "cloud_sync_provider";
const KEY_FOLDER_PATH: &str = "cloud_sync_folder_path";
const KEY_WEBDAV_URL: &str = "cloud_sync_webdav_url";
const KEY_WEBDAV_USER: &str = "cloud_sync_webdav_username";
const KEY_WEBDAV_PASS: &str = "cloud_sync_webdav_password";
const KEY_WEBDAV_INSECURE: &str = "cloud_sync_webdav_allow_insecure_http";
const KEY_DEVICE_ID: &str = "cloud_sync_device_id";
const KEY_LAST_SYNC_AT: &str = "cloud_sync_last_sync_at";
const KEY_LAST_ERROR: &str = "cloud_sync_last_error";
const KEY_LAST_MANIFEST_ETAG: &str = "cloud_sync_last_manifest_etag";
const KEY_DOMAIN_HASHES: &str = "cloud_sync_domain_hashes";
const KEY_DOMAIN_ETAGS: &str = "cloud_sync_domain_etags";

/// Source types that are strictly local or virtual and must never cross the
/// cloud sync boundary in any domain (subscriptions, article_state, highlights,
/// tags, rules, or tombstones).
fn is_excluded_cloud_sync_source_type(source_type: &str) -> bool {
    matches!(
        source_type,
        "newsletter" | "ai_dedup" | "web_clip" | "local_document"
    )
}

/// Feed URLs belonging to local-only or internal virtual sources that must
/// never be exported, tombstoned, or applied via cloud sync.
fn is_excluded_cloud_sync_feed_url(feed_url: &str) -> bool {
    let trimmed = feed_url.trim();
    trimmed == db::LOCAL_LIBRARY_FEED_URL
        || trimmed == db::WEB_CLIP_FEED_URL
        || trimmed.starts_with("papr-internal://")
        || trimmed.starts_with("file://")
}

/// Article keys belonging to local-only documents (`file://` URLs or
/// `local-doc:` GUIDs) that must never leak into cloud sync payloads.
fn is_excluded_cloud_sync_article_key(article_key: &str) -> bool {
    let trimmed = article_key.trim();
    trimmed.starts_with("file://") || trimmed.starts_with("local-doc:")
}

// ─────────────────────────── Public Types ───────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloudSyncProvider {
    None,
    Folder,
    Webdav,
}

impl CloudSyncProvider {
    pub fn from_setting(s: Option<&str>) -> Self {
        match s.unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "folder" => Self::Folder,
            "webdav" => Self::Webdav,
            _ => Self::None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Folder => "folder",
            Self::Webdav => "webdav",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncConfigInput {
    pub provider: CloudSyncProvider,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub webdav_url: Option<String>,
    #[serde(default)]
    pub webdav_username: Option<String>,
    /// When `None` or empty on an update, preserves an already-saved password.
    #[serde(default)]
    pub webdav_password: Option<String>,
    #[serde(default)]
    pub allow_insecure_http: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncStatus {
    pub provider: CloudSyncProvider,
    pub configured: bool,
    pub folder_path: Option<String>,
    pub webdav_url: Option<String>,
    pub webdav_username: Option<String>,
    pub has_password: bool,
    pub allow_insecure_http: bool,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncTestResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncReport {
    pub synced_at: String,
    pub skipped_unchanged: bool,
    pub domains_downloaded: usize,
    pub domains_uploaded: usize,
    pub changes_applied: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCloudFolder {
    pub provider: String,
    pub label: String,
    pub path: String,
}

#[derive(Debug, Clone)]
struct StoredConfig {
    provider: CloudSyncProvider,
    folder_path: Option<String>,
    webdav_url: Option<String>,
    webdav_username: Option<String>,
    webdav_password: Option<String>,
    allow_insecure_http: bool,
    device_id: String,
    last_sync_at: Option<String>,
    last_error: Option<String>,
    last_manifest_etag: Option<String>,
    domain_hashes: BTreeMap<String, String>,
    domain_etags: BTreeMap<String, String>,
}

fn now_rfc3339_millis() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// The one storage format for `highlights.created_at`: SQLite's
/// `datetime('now')` shape (space separated, second precision, UTC).
const HIGHLIGHT_CREATED_AT_FMT: &str = "%Y-%m-%d %H:%M:%S";

/// Normalise a synced highlight's timestamp to [`HIGHLIGHT_CREATED_AT_FMT`].
///
/// Highlight listing orders on the *raw* `created_at` column so the v46
/// `idx_highlights_created(created_at DESC, id DESC)` index can serve the sort
/// (a `datetime()`-wrapped ORDER BY cannot use that index). Local writes
/// already use `datetime('now')`, but cloud records travel as RFC 3339 with a
/// `T` and milliseconds — `now_rfc3339_millis` for `updated_at`, and
/// `updated_at` is what this import used to store whenever the incoming
/// `created_at` was empty. Byte comparison puts `T` (0x54) after a space
/// (0x20), so a mixed-format table sorted a `T`-form row *after* every local
/// row of the same instant — the same trap v12 documented for `articles`.
/// Parsing to one canonical space-separated UTC string keeps every row
/// comparable without giving up the index.
///
/// A value that is neither RFC 3339 nor already in the space-separated shape is
/// replaced with the current instant so no other format can be written.
fn normalise_highlight_created_at(rec: &HighlightSyncRecord) -> String {
    let raw = if rec.created_at.trim().is_empty() {
        rec.updated_at.as_str()
    } else {
        rec.created_at.as_str()
    }
    .trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw) {
        return dt
            .with_timezone(&chrono::Utc)
            .format(HIGHLIGHT_CREATED_AT_FMT)
            .to_string();
    }
    if chrono::NaiveDateTime::parse_from_str(raw, HIGHLIGHT_CREATED_AT_FMT).is_ok() {
        return raw.to_string();
    }
    chrono::Utc::now()
        .format(HIGHLIGHT_CREATED_AT_FMT)
        .to_string()
}

fn generate_device_id() -> String {
    let a: u64 = rand::random();
    let b: u64 = rand::random();
    format!("papr-{a:016x}{b:016x}")
}

// ─────────────────────────── Cloud Folder Auto-Detection ───────────────────────────

/// Auto-detect common local cloud-drive folders on macOS, Windows, and Linux.
/// Each returned path points to a dedicated `PaprSync` subdirectory inside the
/// detected cloud drive root so Papr never clutters the top level of the drive.
pub fn detect_cloud_folders() -> Vec<DetectedCloudFolder> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let Some(home) = home else {
        return Vec::new();
    };
    detect_cloud_folders_in_home(&home)
}

pub(crate) fn detect_cloud_folders_in_home(home: &std::path::Path) -> Vec<DetectedCloudFolder> {
    let mut candidates: Vec<(&str, &str, PathBuf)> = vec![
        (
            "icloud",
            "iCloud Drive",
            home.join("Library/Mobile Documents/com~apple~CloudDocs"),
        ),
        ("dropbox", "Dropbox", home.join("Dropbox")),
        ("onedrive", "OneDrive", home.join("OneDrive")),
        ("gdrive", "Google Drive", home.join("Google Drive")),
        (
            "gdrive",
            "Google Drive",
            home.join("Library/CloudStorage/GoogleDrive-My Drive"),
        ),
        ("syncthing", "Syncthing", home.join("Sync")),
    ];

    // Check macOS ~/Library/CloudStorage/* (OneDrive-*, Dropbox, GoogleDrive-*, etc.)
    let cloud_storage = home.join("Library/CloudStorage");
    if let Ok(entries) = std::fs::read_dir(&cloud_storage) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("OneDrive") {
                candidates.push(("onedrive", "OneDrive", p));
            } else if name.starts_with("Dropbox") {
                candidates.push(("dropbox", "Dropbox", p));
            } else if name.starts_with("GoogleDrive") {
                candidates.push(("gdrive", "Google Drive", p));
            }
        }
    }

    let mut seen_paths = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (provider, label, base) in candidates {
        if base.is_dir() {
            let sync_dir = base.join("PaprSync");
            let path_str = sync_dir.to_string_lossy().to_string();
            if seen_paths.insert(path_str.clone()) {
                out.push(DetectedCloudFolder {
                    provider: provider.to_string(),
                    label: label.to_string(),
                    path: path_str,
                });
            }
        }
    }
    out
}

// ─────────────────────────── Config Persistence ───────────────────────────

fn load_config_sync(conn: &Connection) -> AppResult<StoredConfig> {
    let get = |k: &str| -> AppResult<Option<String>> {
        Ok(db::get_setting(conn, k)?.filter(|s| !s.trim().is_empty()))
    };
    let provider = CloudSyncProvider::from_setting(get(KEY_PROVIDER)?.as_deref());
    let folder_path = get(KEY_FOLDER_PATH)?;
    let webdav_url = get(KEY_WEBDAV_URL)?;
    let webdav_username = get(KEY_WEBDAV_USER)?;
    let webdav_password = get(KEY_WEBDAV_PASS)?;
    let allow_insecure_http = db::setting_flag(conn, KEY_WEBDAV_INSECURE, false);
    let device_id = get(KEY_DEVICE_ID)?.unwrap_or_else(generate_device_id);
    let last_sync_at = get(KEY_LAST_SYNC_AT)?;
    let last_error = get(KEY_LAST_ERROR)?;
    let last_manifest_etag = get(KEY_LAST_MANIFEST_ETAG)?;
    let domain_hashes = get(KEY_DOMAIN_HASHES)?
        .and_then(|s| serde_json::from_str::<BTreeMap<String, String>>(&s).ok())
        .unwrap_or_default();
    let domain_etags = get(KEY_DOMAIN_ETAGS)?
        .and_then(|s| serde_json::from_str::<BTreeMap<String, String>>(&s).ok())
        .unwrap_or_default();

    Ok(StoredConfig {
        provider,
        folder_path,
        webdav_url,
        webdav_username,
        webdav_password,
        allow_insecure_http,
        device_id,
        last_sync_at,
        last_error,
        last_manifest_etag,
        domain_hashes,
        domain_etags,
    })
}

fn is_configured(cfg: &StoredConfig) -> bool {
    match cfg.provider {
        CloudSyncProvider::None => false,
        CloudSyncProvider::Folder => cfg.folder_path.is_some(),
        CloudSyncProvider::Webdav => {
            cfg.webdav_url.is_some()
                && cfg.webdav_username.is_some()
                && cfg.webdav_password.is_some()
        }
    }
}

pub async fn get_status(db: &DbPool) -> AppResult<CloudSyncStatus> {
    db.read(|conn| {
        let cfg = load_config_sync(conn)?;
        Ok(CloudSyncStatus {
            configured: is_configured(&cfg),
            provider: cfg.provider,
            folder_path: cfg.folder_path,
            webdav_url: cfg.webdav_url,
            webdav_username: cfg.webdav_username,
            has_password: cfg.webdav_password.is_some(),
            allow_insecure_http: cfg.allow_insecure_http,
            last_sync_at: cfg.last_sync_at,
            last_error: cfg.last_error,
        })
    })
    .await
}

enum ValidatedProviderConfig<'a> {
    None,
    Folder { path: &'a str },
    Webdav { url: &'a str, username: &'a str },
}

fn require_trimmed_field<'a>(value: Option<&'a str>, detail: &'static str) -> AppResult<&'a str> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::coded_detail("cloudSyncInvalidConfig", detail))
}

fn validate_provider_config(
    input: &CloudSyncConfigInput,
) -> AppResult<ValidatedProviderConfig<'_>> {
    match input.provider {
        CloudSyncProvider::None => Ok(ValidatedProviderConfig::None),
        CloudSyncProvider::Folder => {
            let path =
                require_trimmed_field(input.folder_path.as_deref(), "folder path is required")?;
            Ok(ValidatedProviderConfig::Folder { path })
        }
        CloudSyncProvider::Webdav => {
            let url = require_trimmed_field(input.webdav_url.as_deref(), "WebDAV URL is required")?;
            let username = require_trimmed_field(
                input.webdav_username.as_deref(),
                "WebDAV username is required",
            )?;
            Ok(ValidatedProviderConfig::Webdav { url, username })
        }
    }
}

fn build_transport_from_input(
    input: &CloudSyncConfigInput,
    existing_password: Option<&str>,
    http: &Client,
) -> AppResult<Box<dyn SyncTransport>> {
    match validate_provider_config(input)? {
        ValidatedProviderConfig::None => Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "no sync provider selected",
        )),
        ValidatedProviderConfig::Folder { path } => {
            Ok(Box::new(LocalFolderTransport::new(PathBuf::from(path))?))
        }
        ValidatedProviderConfig::Webdav { url, username } => {
            let pass = input
                .webdav_password
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(existing_password)
                .ok_or_else(|| {
                    AppError::coded_detail("cloudSyncInvalidConfig", "WebDAV password is required")
                })?;
            Ok(Box::new(WebDavTransport::new(
                http.clone(),
                url,
                username,
                pass,
                input.allow_insecure_http,
            )?))
        }
    }
}

/// Test connectivity for a candidate configuration without persisting it.
pub async fn test_connection(
    db: &DbPool,
    http: &Client,
    input: &CloudSyncConfigInput,
) -> AppResult<CloudSyncTestResult> {
    let existing_pass = db
        .read(|conn| -> AppResult<Option<String>> {
            Ok(db::get_setting(conn, KEY_WEBDAV_PASS)?.filter(|s| !s.is_empty()))
        })
        .await?;
    let transport = build_transport_from_input(input, existing_pass.as_deref(), http)?;
    transport.test_connection().await?;
    Ok(CloudSyncTestResult {
        ok: true,
        message: "ok".to_string(),
    })
}

/// Validate and persist cloud-sync configuration into dedicated `cloud_sync_*` keys.
pub async fn save_config(db: &DbPool, input: CloudSyncConfigInput) -> AppResult<CloudSyncStatus> {
    // Pre-validate URL/path before writing settings.
    if matches!(input.provider, CloudSyncProvider::Webdav) {
        let url = require_trimmed_field(input.webdav_url.as_deref(), "WebDAV URL is required")?;
        let _ = validate_webdav_url(url, input.allow_insecure_http)?;
    }
    match validate_provider_config(&input)? {
        ValidatedProviderConfig::None => {}
        ValidatedProviderConfig::Folder { path } => {
            let _ = LocalFolderTransport::new(PathBuf::from(path))?;
        }
        ValidatedProviderConfig::Webdav { .. } => {}
    }

    db.write_mut(move |conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        let existing_device = db::get_setting(&tx, KEY_DEVICE_ID)?.filter(|s| !s.is_empty());
        if existing_device.is_none() {
            db::set_setting(&tx, KEY_DEVICE_ID, &generate_device_id())?;
        }
        db::set_setting(&tx, KEY_PROVIDER, input.provider.as_str())?;
        if let Some(ref p) = input.folder_path {
            db::set_setting(&tx, KEY_FOLDER_PATH, p.trim())?;
        }
        if let Some(ref u) = input.webdav_url {
            db::set_setting(&tx, KEY_WEBDAV_URL, u.trim())?;
        }
        if let Some(ref user) = input.webdav_username {
            db::set_setting(&tx, KEY_WEBDAV_USER, user.trim())?;
        }
        if let Some(ref pass) = input.webdav_password {
            if !pass.is_empty() {
                db::set_setting(&tx, KEY_WEBDAV_PASS, pass)?;
            }
        }
        db::set_setting(
            &tx,
            KEY_WEBDAV_INSECURE,
            if input.allow_insecure_http {
                "true"
            } else {
                "false"
            },
        )?;
        // Reset cached remote ETags/hashes on config change so next sync does a clean check.
        db::set_setting(&tx, KEY_LAST_MANIFEST_ETAG, "")?;
        db::set_setting(&tx, KEY_DOMAIN_HASHES, "{}")?;
        db::set_setting(&tx, KEY_DOMAIN_ETAGS, "{}")?;
        db::set_setting(&tx, KEY_LAST_ERROR, "")?;
        tx.commit()?;
        Ok(())
    })
    .await?;

    get_status(db).await
}

/// Disconnect cloud-folder / WebDAV sync without touching GReader (`freshrss_*`) settings.
pub async fn disconnect(db: &DbPool) -> AppResult<()> {
    db.write_mut(|conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        for key in [
            KEY_PROVIDER,
            KEY_FOLDER_PATH,
            KEY_WEBDAV_URL,
            KEY_WEBDAV_USER,
            KEY_WEBDAV_PASS,
            KEY_WEBDAV_INSECURE,
            KEY_LAST_SYNC_AT,
            KEY_LAST_ERROR,
            KEY_LAST_MANIFEST_ETAG,
            KEY_DOMAIN_HASHES,
            KEY_DOMAIN_ETAGS,
        ] {
            db::set_setting(&tx, key, "")?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

// ─────────────────────────── SQLite Snapshot Export ───────────────────────────

#[derive(Debug, Clone)]
struct LocalSnapshot {
    subscriptions: Vec<SubscriptionRecord>,
    article_state: Vec<ArticleStateRecord>,
    highlights: Vec<HighlightSyncRecord>,
    tags: Vec<TagDomainRecord>,
    rules: Vec<RuleSyncRecord>,
}

fn export_subscriptions(conn: &Connection) -> AppResult<Vec<SubscriptionRecord>> {
    let mut records = Vec::new();
    let folder_paths = db::folder_paths_map(conn)?;

    // Live folders
    {
        let mut stmt = conn.prepare(
            "SELECT f.id, f.name, f.position, COALESCE(m.updated_at, '')
             FROM folders f
             LEFT JOIN cloud_sync_entity_meta m
               ON m.domain = 'folders' AND m.local_id = f.id
             ORDER BY f.id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (id, name, position, updated_at) = row?;
            let path = folder_paths.get(&id).filter(|p| p.len() > 1).cloned();
            records.push(SubscriptionRecord::Folder(FolderSyncRecord {
                name,
                path,
                position,
                updated_at,
                deleted: false,
            }));
        }
    }

    // Folder tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'folders'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let key: String = r.get(0)?;
            let updated_at: String = r.get(1)?;
            let parts: Vec<String> = key.split(db::FOLDER_PATH_SEP).map(str::to_string).collect();
            let name = parts.last().cloned().unwrap_or_else(|| key.clone());
            let path = if parts.len() > 1 { Some(parts) } else { None };
            Ok(FolderSyncRecord {
                name,
                path,
                position: 0,
                updated_at,
                deleted: true,
            })
        })?;
        for row in rows {
            records.push(SubscriptionRecord::Folder(row?));
        }
    }

    // Live feeds (strictly excluding `newsletter` + `newsletter_sources` and `ai_dedup`)
    {
        let mut stmt = conn.prepare(
            "SELECT f.feed_url, f.site_url, f.title, f.custom_title, f.description,
                    f.favicon_url, f.folder_id, fl.name, f.source_type, f.refresh_interval_min,
                    f.auto_translate, f.open_mode, f.view_mode, f.position,
                    COALESCE(m.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', f.created_at), '')
             FROM feeds f
             LEFT JOIN folders fl ON fl.id = f.folder_id
             LEFT JOIN cloud_sync_entity_meta m
               ON m.domain = 'feeds' AND m.local_id = f.id
             WHERE f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
             ORDER BY f.feed_url ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let folder_id: Option<i64> = r.get(6)?;
            let folder_name: Option<String> = r.get(7)?;
            let folder_path = folder_id
                .and_then(|fid| folder_paths.get(&fid))
                .filter(|p| p.len() > 1)
                .cloned();
            Ok(FeedSyncRecord {
                feed_url: r.get(0)?,
                site_url: r.get(1)?,
                title: r.get(2)?,
                custom_title: r.get::<_, i64>(3)? != 0,
                description: r.get(4)?,
                favicon_url: r.get(5)?,
                folder_name,
                folder_path,
                source_type: r.get(8)?,
                refresh_interval_min: r.get(9)?,
                auto_translate: r.get::<_, i64>(10)? != 0,
                open_mode: r.get(11)?,
                view_mode: r.get(12)?,
                position: r.get(13)?,
                updated_at: r.get(14)?,
                deleted: false,
            })
        })?;
        for row in rows {
            records.push(SubscriptionRecord::Feed(row?));
        }
    }

    // Feed tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'feeds'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(FeedSyncRecord {
                feed_url: r.get(0)?,
                site_url: None,
                title: String::new(),
                custom_title: false,
                description: None,
                favicon_url: None,
                folder_name: None,
                folder_path: None,
                source_type: "rss".to_string(),
                refresh_interval_min: None,
                auto_translate: false,
                open_mode: None,
                view_mode: None,
                position: 0,
                updated_at: r.get(1)?,
                deleted: true,
            })
        })?;
        for row in rows {
            let rec = row?;
            if is_excluded_cloud_sync_feed_url(&rec.feed_url) {
                continue;
            }
            records.push(SubscriptionRecord::Feed(rec));
        }
    }

    Ok(merge_subscriptions(records, Vec::new()))
}

fn export_article_state(conn: &Connection) -> AppResult<Vec<ArticleStateRecord>> {
    let mut stmt = conn.prepare(
        "SELECT f.feed_url, a.url, a.guid, a.is_read, a.is_starred, a.read_later,
                COALESCE(t.is_read_at, ''), COALESCE(t.is_starred_at, ''), COALESCE(t.read_later_at, '')
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN cloud_sync_article_timestamps t ON t.article_id = a.id
         WHERE f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
           AND a.article_kind = 'standard'
           AND (
               a.is_read != 0
               OR a.is_starred != 0
               OR a.read_later != 0
               OR t.article_id IS NOT NULL
           )
         ORDER BY f.feed_url ASC, COALESCE(NULLIF(trim(a.url), ''), a.guid) ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let feed_url: String = r.get(0)?;
        let url: Option<String> = r.get(1)?;
        let guid: String = r.get(2)?;
        let article_key = canonical_article_key(url.as_deref(), &guid);
        Ok(ArticleStateRecord {
            feed_url,
            article_key,
            article_url: url.filter(|s| !s.trim().is_empty()),
            guid: Some(guid),
            is_read: r.get::<_, i64>(3)? != 0,
            is_starred: r.get::<_, i64>(4)? != 0,
            read_later: r.get::<_, i64>(5)? != 0,
            is_read_at: r.get(6)?,
            is_starred_at: r.get(7)?,
            read_later_at: r.get(8)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(merge_article_states(out, Vec::new()))
}

fn export_highlights(conn: &Connection) -> AppResult<Vec<HighlightSyncRecord>> {
    let mut records = Vec::new();

    // Live highlights
    {
        let mut stmt = conn.prepare(
            "SELECT f.feed_url, a.url, a.guid, h.quote, h.prefix, h.suffix,
                    h.text_offset, h.color, h.note, h.created_at,
                    COALESCE(m.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', h.created_at), '')
             FROM highlights h
             JOIN articles a ON a.id = h.article_id
             JOIN feeds f ON f.id = a.feed_id
             LEFT JOIN cloud_sync_entity_meta m
               ON m.domain = 'highlights' AND m.local_id = h.id
             WHERE f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
             ORDER BY h.id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let feed_url: String = r.get(0)?;
            let url: Option<String> = r.get(1)?;
            let guid: String = r.get(2)?;
            let quote: String = r.get(3)?;
            let text_offset: i64 = r.get(6)?;
            let article_key = canonical_article_key(url.as_deref(), &guid);
            let sync_key = highlight_sync_key(&feed_url, &article_key, text_offset, &quote);
            Ok(HighlightSyncRecord {
                sync_key,
                feed_url,
                article_key,
                article_url: url.filter(|s| !s.trim().is_empty()),
                guid: Some(guid),
                quote,
                prefix: r.get(4)?,
                suffix: r.get(5)?,
                text_offset,
                color: r.get(7)?,
                note: r.get(8)?,
                created_at: r.get(9)?,
                updated_at: r.get(10)?,
                deleted: false,
            })
        })?;
        for row in rows {
            records.push(row?);
        }
    }

    // Highlight tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'highlights'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let sync_key: String = r.get(0)?;
            let deleted_at: String = r.get(1)?;
            let mut parts = sync_key.splitn(4, KEY_SEP);
            let feed_url = parts.next().unwrap_or("").to_string();
            let article_key = parts.next().unwrap_or("").to_string();
            let text_offset = parts
                .next()
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            let quote = parts.next().unwrap_or("").to_string();
            Ok(HighlightSyncRecord {
                sync_key,
                feed_url,
                article_key,
                article_url: None,
                guid: None,
                quote,
                prefix: String::new(),
                suffix: String::new(),
                text_offset,
                color: "yellow".to_string(),
                note: String::new(),
                created_at: String::new(),
                updated_at: deleted_at,
                deleted: true,
            })
        })?;
        for row in rows {
            let rec = row?;
            if is_excluded_cloud_sync_feed_url(&rec.feed_url)
                || is_excluded_cloud_sync_article_key(&rec.article_key)
            {
                continue;
            }
            records.push(rec);
        }
    }

    Ok(merge_highlights(records, Vec::new()))
}

fn export_tags(conn: &Connection) -> AppResult<Vec<TagDomainRecord>> {
    let mut records = Vec::new();

    // Live tags
    {
        let mut stmt = conn.prepare(
            "SELECT t.name, t.color, t.position, COALESCE(m.updated_at, '')
             FROM tags t
             LEFT JOIN cloud_sync_entity_meta m
               ON m.domain = 'tags' AND m.local_id = t.id
             ORDER BY t.name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(TagSyncRecord {
                name: r.get(0)?,
                color: r.get(1)?,
                position: r.get(2)?,
                updated_at: r.get(3)?,
                deleted: false,
            })
        })?;
        for row in rows {
            records.push(TagDomainRecord::Tag(row?));
        }
    }

    // Tag tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'tags'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(TagSyncRecord {
                name: r.get(0)?,
                color: "clay".to_string(),
                position: 0,
                updated_at: r.get(1)?,
                deleted: true,
            })
        })?;
        for row in rows {
            records.push(TagDomainRecord::Tag(row?));
        }
    }

    // Live article_tags
    {
        let mut stmt = conn.prepare(
            "SELECT f.feed_url, a.url, a.guid, t.name
             FROM article_tags at
             JOIN articles a ON a.id = at.article_id
             JOIN feeds f ON f.id = a.feed_id
             JOIN tags t ON t.id = at.tag_id
             WHERE f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
             ORDER BY f.feed_url ASC, COALESCE(NULLIF(trim(a.url), ''), a.guid) ASC, t.name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let feed_url: String = r.get(0)?;
            let url: Option<String> = r.get(1)?;
            let guid: String = r.get(2)?;
            let tag_name: String = r.get(3)?;
            let article_key = canonical_article_key(url.as_deref(), &guid);
            let sync_key = article_tag_sync_key(&feed_url, &article_key, &tag_name);
            Ok(ArticleTagSyncRecord {
                sync_key,
                feed_url,
                article_key,
                article_url: url.filter(|s| !s.trim().is_empty()),
                guid: Some(guid),
                tag_name,
                updated_at: String::new(),
                deleted: false,
            })
        })?;
        for row in rows {
            records.push(TagDomainRecord::ArticleTag(row?));
        }
    }

    // Article-tag tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'article_tags'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let sync_key: String = r.get(0)?;
            let deleted_at: String = r.get(1)?;
            let mut parts = sync_key.splitn(3, KEY_SEP);
            let feed_url = parts.next().unwrap_or("").to_string();
            let article_key = parts.next().unwrap_or("").to_string();
            let tag_name = parts.next().unwrap_or("").to_string();
            Ok(ArticleTagSyncRecord {
                sync_key,
                feed_url,
                article_key,
                article_url: None,
                guid: None,
                tag_name,
                updated_at: deleted_at,
                deleted: true,
            })
        })?;
        for row in rows {
            let rec = row?;
            if is_excluded_cloud_sync_feed_url(&rec.feed_url)
                || is_excluded_cloud_sync_article_key(&rec.article_key)
            {
                continue;
            }
            records.push(TagDomainRecord::ArticleTag(rec));
        }
    }

    Ok(merge_tags(records, Vec::new()))
}

fn export_rules(conn: &Connection) -> AppResult<Vec<RuleSyncRecord>> {
    let mut records = Vec::new();

    // Live rules
    {
        let mut stmt = conn.prepare(
            "SELECT r.id, r.name, r.enabled, f.feed_url, r.field, r.query, r.action,
                    r.position, r.conditions, r.rewrite_rules, r.expires_at, r.action_config,
                    COALESCE(m.sync_key, 'rule-' || r.id),
                    COALESCE(m.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at), '')
             FROM rules r
             LEFT JOIN feeds f ON f.id = r.feed_id
             LEFT JOIN cloud_sync_entity_meta m
               ON m.domain = 'rules' AND m.local_id = r.id
             WHERE r.feed_id IS NULL
                OR f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
             ORDER BY r.id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let _id: i64 = r.get(0)?;
            let name: String = r.get(1)?;
            let enabled: bool = r.get::<_, i64>(2)? != 0;
            let feed_url: Option<String> = r.get(3)?;
            let legacy_field: String = r.get(4)?;
            let legacy_query: String = r.get(5)?;
            let action: String = r.get(6)?;
            let position: i64 = r.get(7)?;
            let conditions_json: Option<String> = r.get(8)?;
            let rewrites_json: Option<String> = r.get(9)?;
            let expires_at: Option<String> = r.get(10)?;
            let action_config_json: Option<String> = r.get(11)?;
            let sync_key: String = r.get(12)?;
            let updated_at: String = r.get(13)?;

            let conditions: Vec<Vec<RuleConditionSync>> = conditions_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Vec<Vec<RuleCondition>>>(s).ok())
                .map(|groups| {
                    groups
                        .iter()
                        .map(|g| g.iter().map(RuleConditionSync::from).collect())
                        .collect()
                })
                .unwrap_or_else(|| {
                    vec![vec![RuleConditionSync {
                        field: legacy_field,
                        operator: "contains".to_string(),
                        value: legacy_query,
                    }]]
                });

            let rewrites: Vec<RuleRewrite> = rewrites_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default();

            let action_config: Option<RuleActionConfig> = action_config_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok());

            Ok(RuleSyncRecord {
                sync_key,
                name,
                enabled,
                feed_url,
                conditions,
                action,
                rewrites,
                position,
                expires_at,
                action_config,
                updated_at,
                deleted: false,
            })
        })?;
        for row in rows {
            records.push(row?);
        }
    }

    // Rule tombstones
    {
        let mut stmt = conn.prepare(
            "SELECT record_key, deleted_at
             FROM cloud_sync_tombstones
             WHERE domain = 'rules'
             ORDER BY record_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(RuleSyncRecord {
                sync_key: r.get(0)?,
                name: String::new(),
                enabled: false,
                feed_url: None,
                conditions: Vec::new(),
                action: "skip".to_string(),
                rewrites: Vec::new(),
                position: 0,
                expires_at: None,
                action_config: None,
                updated_at: r.get(1)?,
                deleted: true,
            })
        })?;
        for row in rows {
            records.push(row?);
        }
    }

    Ok(merge_rules(records, Vec::new()))
}

fn export_local_snapshot(conn: &Connection) -> AppResult<LocalSnapshot> {
    Ok(LocalSnapshot {
        subscriptions: export_subscriptions(conn)?,
        article_state: export_article_state(conn)?,
        highlights: export_highlights(conn)?,
        tags: export_tags(conn)?,
        rules: export_rules(conn)?,
    })
}

// ─────────────────────────── SQLite Apply ───────────────────────────

fn find_article_id(
    conn: &Connection,
    feed_url: &str,
    article_key: &str,
    article_url: Option<&str>,
    guid: Option<&str>,
) -> AppResult<Option<i64>> {
    // Prefer matching by canonical URL / article_key first, then fall back to GUID.
    let mut stmt = conn.prepare(
        "SELECT a.id
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE f.feed_url = ?1
           AND f.source_type NOT IN ('newsletter', 'ai_dedup', 'web_clip', 'local_document')
           AND (
               trim(COALESCE(a.url, '')) = ?2
               OR (?3 IS NOT NULL AND trim(COALESCE(a.url, '')) = ?3)
               OR a.guid = ?2
               OR (?4 IS NOT NULL AND a.guid = ?4)
           )
         LIMIT 1",
    )?;
    let url_trimmed = article_url.map(str::trim).filter(|s| !s.is_empty());
    let id = stmt
        .query_row(params![feed_url, article_key, url_trimmed, guid], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?;
    Ok(id)
}

fn find_folder_by_exact_path(
    tx: &Connection,
    path: &[String],
) -> AppResult<Option<(i64, Option<i64>)>> {
    if path.is_empty() {
        return Ok(None);
    }
    let mut parent_id: Option<i64> = None;
    let mut found_id: Option<i64> = None;
    let mut found_parent: Option<i64> = None;
    for seg in path {
        let row: Option<(i64, Option<i64>)> = tx
            .query_row(
                "SELECT id, parent_id FROM folders WHERE name = ?1 AND parent_id IS ?2 LIMIT 1",
                params![seg, parent_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((id, pid)) = row else {
            return Ok(None);
        };
        found_id = Some(id);
        found_parent = pid;
        parent_id = Some(id);
    }
    Ok(found_id.map(|id| (id, found_parent)))
}

fn ensure_folder_parent_for_sync(
    tx: &Connection,
    ancestors: &[String],
    changes: &mut usize,
) -> AppResult<Option<i64>> {
    let mut parent_id: Option<i64> = None;
    for seg in ancestors
        .iter()
        .take(db::MAX_FOLDER_DEPTH.saturating_sub(1))
    {
        let trimmed = seg.trim();
        if trimmed.is_empty() {
            continue;
        }
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM folders WHERE name = ?1 COLLATE NOCASE AND parent_id IS ?2 LIMIT 1",
                params![trimmed, parent_id],
                |r| r.get(0),
            )
            .optional()?;
        let id = match existing {
            Some(id) => id,
            None => {
                tx.execute(
                    "INSERT INTO folders(name, position, parent_id) VALUES (?1, 0, ?2)",
                    params![trimmed, parent_id],
                )?;
                *changes += 1;
                tx.last_insert_rowid()
            }
        };
        parent_id = Some(id);
    }
    Ok(parent_id)
}

fn apply_subscriptions(
    tx: &Connection,
    local: &[SubscriptionRecord],
    merged: &[SubscriptionRecord],
) -> AppResult<usize> {
    if local == merged {
        return Ok(0);
    }
    let mut changes = 0usize;

    let mut live_folders: Vec<(&FolderSyncRecord, Vec<String>, String)> = Vec::new();
    let mut deleted_folders: Vec<(&FolderSyncRecord, Vec<String>, String)> = Vec::new();
    for rec in merged {
        let SubscriptionRecord::Folder(f) = rec else {
            continue;
        };
        let path: Vec<String> = f
            .effective_path()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(db::MAX_FOLDER_DEPTH)
            .collect();
        if path.is_empty() {
            continue;
        }
        let key = db::folder_path_key(&path);
        if f.deleted {
            deleted_folders.push((f, path, key));
        } else {
            live_folders.push((f, path, key));
        }
    }

    // 1a. Apply live folders top-down (parents before children).
    live_folders.sort_by(|a, b| a.1.len().cmp(&b.1.len()).then_with(|| a.2.cmp(&b.2)));
    for (f, path, key) in &live_folders {
        let (ancestors, leaf) = path.split_at(path.len() - 1);
        let leaf_name = &leaf[0];
        let parent_id = ensure_folder_parent_for_sync(tx, ancestors, &mut changes)?;

        let existing: Option<(i64, String, i64)> = tx
            .query_row(
                "SELECT id, name, position FROM folders WHERE name = ?1 AND parent_id IS ?2 LIMIT 1",
                params![leaf_name, parent_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .or_else(|| {
                tx.query_row(
                    "SELECT id, name, position FROM folders WHERE name = ?1 COLLATE NOCASE AND parent_id IS ?2 LIMIT 1",
                    params![leaf_name, parent_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .ok()
                .flatten()
            });

        let folder_id = if let Some((id, curr_name, pos)) = existing {
            if curr_name != *leaf_name || pos != f.position {
                tx.execute(
                    "UPDATE folders SET name = ?1, position = ?2 WHERE id = ?3",
                    params![leaf_name, f.position, id],
                )?;
                changes += 1;
            }
            id
        } else {
            tx.execute(
                "INSERT INTO folders(name, position, parent_id) VALUES (?1, ?2, ?3)",
                params![leaf_name, f.position, parent_id],
            )?;
            changes += 1;
            tx.last_insert_rowid()
        };
        tx.execute(
            "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
             VALUES ('folders', ?1, ?2, ?3)
             ON CONFLICT(domain, local_id) DO UPDATE
               SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
            params![folder_id, key, f.updated_at],
        )?;
        tx.execute(
            "DELETE FROM cloud_sync_tombstones WHERE domain = 'folders' AND record_key = ?1",
            params![key],
        )?;
    }

    // 1b. Apply folder tombstones bottom-up (deepest first), promoting any
    //     direct child folders to the deleted folder's parent instead of
    //     orphaning them to root. Case-sensitive matching ensures a rename
    //     from "news" -> "News" never deletes the renamed folder.
    deleted_folders.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.2.cmp(&b.2)));
    for (f, path, key) in &deleted_folders {
        if let Some((id, parent_id)) = find_folder_by_exact_path(tx, path)? {
            tx.execute(
                "UPDATE folders SET parent_id = ?2 WHERE parent_id = ?1",
                params![id, parent_id],
            )?;
            tx.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
            changes += 1;
        }
        tx.execute(
            "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
             VALUES ('folders', ?1, ?2)
             ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
            params![key, f.updated_at],
        )?;
    }

    // Build canonical folder path key -> id lookup (disambiguating duplicate sibling names).
    let folder_ids: HashMap<String, i64> = db::folder_paths_map(tx)?
        .into_iter()
        .map(|(id, path)| (db::folder_path_key(&path), id))
        .collect();

    // 2. Apply feeds.
    for rec in merged {
        let SubscriptionRecord::Feed(f) = rec else {
            continue;
        };
        // Never allow synced payloads to touch newsletter, ai_dedup, web_clip, or local_document feeds.
        if is_excluded_cloud_sync_source_type(&f.source_type)
            || is_excluded_cloud_sync_feed_url(&f.feed_url)
        {
            continue;
        }
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM feeds WHERE feed_url = ?1 LIMIT 1",
                params![f.feed_url],
                |r| r.get(0),
            )
            .optional()?;

        if f.deleted {
            if let Some(id) = existing {
                tx.execute("DELETE FROM feeds WHERE id = ?1", params![id])?;
                changes += 1;
            }
            tx.execute(
                "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                 VALUES ('feeds', ?1, ?2)
                 ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                params![f.feed_url, f.updated_at],
            )?;
        } else {
            let folder_id = f
                .effective_folder_path()
                .and_then(|path| folder_ids.get(&db::folder_path_key(&path)).copied());
            let feed_id = if let Some(id) = existing {
                tx.execute(
                    "UPDATE feeds
                     SET site_url = ?1, title = ?2, custom_title = ?3, description = ?4,
                         favicon_url = ?5, folder_id = ?6, source_type = ?7,
                         refresh_interval_min = ?8, auto_translate = ?9, open_mode = ?10,
                         view_mode = ?11, position = ?12
                     WHERE id = ?13",
                    params![
                        f.site_url,
                        f.title,
                        i64::from(f.custom_title),
                        f.description,
                        f.favicon_url,
                        folder_id,
                        f.source_type,
                        f.refresh_interval_min,
                        i64::from(f.auto_translate),
                        f.open_mode,
                        f.view_mode,
                        f.position,
                        id,
                    ],
                )?;
                changes += 1;
                id
            } else {
                tx.execute(
                    "INSERT INTO feeds(
                        feed_url, site_url, title, custom_title, description, favicon_url,
                        folder_id, source_type, refresh_interval_min, auto_translate,
                        open_mode, view_mode, position
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        f.feed_url,
                        f.site_url,
                        f.title,
                        i64::from(f.custom_title),
                        f.description,
                        f.favicon_url,
                        folder_id,
                        f.source_type,
                        f.refresh_interval_min,
                        i64::from(f.auto_translate),
                        f.open_mode,
                        f.view_mode,
                        f.position,
                    ],
                )?;
                changes += 1;
                tx.last_insert_rowid()
            };
            tx.execute(
                "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                 VALUES ('feeds', ?1, ?2, ?3)
                 ON CONFLICT(domain, local_id) DO UPDATE
                   SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
                params![feed_id, f.feed_url, f.updated_at],
            )?;
            tx.execute(
                "DELETE FROM cloud_sync_tombstones WHERE domain = 'feeds' AND record_key = ?1",
                params![f.feed_url],
            )?;
        }
    }

    Ok(changes)
}

fn apply_article_state(
    tx: &Connection,
    local: &[ArticleStateRecord],
    merged: &[ArticleStateRecord],
) -> AppResult<usize> {
    if local == merged {
        return Ok(0);
    }
    let local_map: HashMap<(String, String), &ArticleStateRecord> =
        local.iter().map(|r| (r.composite_key(), r)).collect();

    let mut changes = 0usize;
    for rec in merged {
        if is_excluded_cloud_sync_feed_url(&rec.feed_url)
            || is_excluded_cloud_sync_article_key(&rec.article_key)
        {
            continue;
        }
        if local_map
            .get(&rec.composite_key())
            .is_some_and(|l| *l == rec)
        {
            continue;
        }
        let Some(article_id) = find_article_id(
            tx,
            &rec.feed_url,
            &rec.article_key,
            rec.article_url.as_deref(),
            rec.guid.as_deref(),
        )?
        else {
            continue;
        };

        tx.execute(
            "UPDATE articles
             SET is_read = ?1, is_starred = ?2, read_later = ?3
             WHERE id = ?4",
            params![
                i64::from(rec.is_read),
                i64::from(rec.is_starred),
                i64::from(rec.read_later),
                article_id,
            ],
        )?;
        // Restore exact merged LWW timestamps (overriding trigger's `now`).
        tx.execute(
            "INSERT INTO cloud_sync_article_timestamps(article_id, is_read_at, is_starred_at, read_later_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(article_id) DO UPDATE SET
               is_read_at = excluded.is_read_at,
               is_starred_at = excluded.is_starred_at,
               read_later_at = excluded.read_later_at",
            params![
                article_id,
                rec.is_read_at,
                rec.is_starred_at,
                rec.read_later_at,
            ],
        )?;
        changes += 1;
    }
    Ok(changes)
}

fn apply_highlights(
    tx: &Connection,
    local: &[HighlightSyncRecord],
    merged: &[HighlightSyncRecord],
) -> AppResult<usize> {
    if local == merged {
        return Ok(0);
    }
    let local_map: HashMap<&str, &HighlightSyncRecord> =
        local.iter().map(|r| (r.sync_key.as_str(), r)).collect();
    let mut changes = 0usize;

    for rec in merged {
        if is_excluded_cloud_sync_feed_url(&rec.feed_url)
            || is_excluded_cloud_sync_article_key(&rec.article_key)
        {
            continue;
        }
        if local_map
            .get(rec.sync_key.as_str())
            .is_some_and(|l| *l == rec)
        {
            continue;
        }
        if rec.deleted {
            // Find matching local highlight by sync_key in entity_meta or by fields.
            let existing_id: Option<i64> = tx
                .query_row(
                    "SELECT local_id FROM cloud_sync_entity_meta
                     WHERE domain = 'highlights' AND sync_key = ?1 LIMIT 1",
                    params![rec.sync_key],
                    |r| r.get(0),
                )
                .optional()?;
            let target_id = if existing_id.is_some() {
                existing_id
            } else if let Some(article_id) = find_article_id(
                tx,
                &rec.feed_url,
                &rec.article_key,
                rec.article_url.as_deref(),
                rec.guid.as_deref(),
            )? {
                tx.query_row(
                    "SELECT id FROM highlights
                     WHERE article_id = ?1 AND text_offset = ?2 AND quote = ?3 LIMIT 1",
                    params![article_id, rec.text_offset, rec.quote],
                    |r| r.get(0),
                )
                .optional()?
            } else {
                None
            };
            if let Some(id) = target_id {
                tx.execute("DELETE FROM highlights WHERE id = ?1", params![id])?;
                changes += 1;
            }
            tx.execute(
                "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                 VALUES ('highlights', ?1, ?2)
                 ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                params![rec.sync_key, rec.updated_at],
            )?;
        } else {
            let Some(article_id) = find_article_id(
                tx,
                &rec.feed_url,
                &rec.article_key,
                rec.article_url.as_deref(),
                rec.guid.as_deref(),
            )?
            else {
                continue;
            };
            let existing_id: Option<i64> = tx
                .query_row(
                    "SELECT id FROM highlights
                     WHERE article_id = ?1 AND text_offset = ?2 AND quote = ?3 LIMIT 1",
                    params![article_id, rec.text_offset, rec.quote],
                    |r| r.get(0),
                )
                .optional()?;
            let hl_id = if let Some(id) = existing_id {
                tx.execute(
                    "UPDATE highlights
                     SET prefix = ?1, suffix = ?2, color = ?3, note = ?4
                     WHERE id = ?5",
                    params![rec.prefix, rec.suffix, rec.color, rec.note, id],
                )?;
                changes += 1;
                id
            } else {
                let created_at = normalise_highlight_created_at(rec);
                tx.execute(
                    "INSERT INTO highlights(
                        article_id, quote, prefix, suffix, text_offset, color, note, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        article_id,
                        rec.quote,
                        rec.prefix,
                        rec.suffix,
                        rec.text_offset,
                        rec.color,
                        rec.note,
                        created_at,
                    ],
                )?;
                changes += 1;
                tx.last_insert_rowid()
            };
            tx.execute(
                "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                 VALUES ('highlights', ?1, ?2, ?3)
                 ON CONFLICT(domain, local_id) DO UPDATE
                   SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
                params![hl_id, rec.sync_key, rec.updated_at],
            )?;
            tx.execute(
                "DELETE FROM cloud_sync_tombstones WHERE domain = 'highlights' AND record_key = ?1",
                params![rec.sync_key],
            )?;
        }
    }

    Ok(changes)
}

fn apply_tags(
    tx: &Connection,
    local: &[TagDomainRecord],
    merged: &[TagDomainRecord],
) -> AppResult<usize> {
    if local == merged {
        return Ok(0);
    }
    let mut changes = 0usize;

    // 1. Apply tags first.
    for rec in merged {
        let TagDomainRecord::Tag(t) = rec else {
            continue;
        };
        let existing: Option<(i64, String, i64)> = tx
            .query_row(
                "SELECT id, color, position FROM tags WHERE name = ?1 LIMIT 1",
                params![t.name],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if t.deleted {
            if let Some((id, _, _)) = existing {
                tx.execute("DELETE FROM tags WHERE id = ?1", params![id])?;
                changes += 1;
            }
            tx.execute(
                "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                 VALUES ('tags', ?1, ?2)
                 ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                params![t.name, t.updated_at],
            )?;
        } else {
            let tag_id = if let Some((id, color, pos)) = existing {
                if color != t.color || pos != t.position {
                    tx.execute(
                        "UPDATE tags SET color = ?1, position = ?2 WHERE id = ?3",
                        params![t.color, t.position, id],
                    )?;
                    changes += 1;
                }
                id
            } else {
                tx.execute(
                    "INSERT INTO tags(name, color, position) VALUES (?1, ?2, ?3)",
                    params![t.name, t.color, t.position],
                )?;
                changes += 1;
                tx.last_insert_rowid()
            };
            tx.execute(
                "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                 VALUES ('tags', ?1, ?2, ?3)
                 ON CONFLICT(domain, local_id) DO UPDATE
                   SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
                params![tag_id, t.name, t.updated_at],
            )?;
            tx.execute(
                "DELETE FROM cloud_sync_tombstones WHERE domain = 'tags' AND record_key = ?1",
                params![t.name],
            )?;
        }
    }

    // Build tag name -> id map.
    let mut tag_ids: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT id, name FROM tags")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, name) = row?;
            tag_ids.insert(name, id);
        }
    }

    // 2. Apply article_tags.
    for rec in merged {
        let TagDomainRecord::ArticleTag(at) = rec else {
            continue;
        };
        if is_excluded_cloud_sync_feed_url(&at.feed_url)
            || is_excluded_cloud_sync_article_key(&at.article_key)
        {
            continue;
        }
        if at.deleted {
            if let (Some(tag_id), Some(article_id)) = (
                tag_ids.get(&at.tag_name).copied(),
                find_article_id(
                    tx,
                    &at.feed_url,
                    &at.article_key,
                    at.article_url.as_deref(),
                    at.guid.as_deref(),
                )?,
            ) {
                let n = tx.execute(
                    "DELETE FROM article_tags WHERE article_id = ?1 AND tag_id = ?2",
                    params![article_id, tag_id],
                )?;
                changes += n;
            }
            tx.execute(
                "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                 VALUES ('article_tags', ?1, ?2)
                 ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                params![at.sync_key, at.updated_at],
            )?;
        } else {
            let Some(tag_id) = tag_ids.get(&at.tag_name).copied() else {
                continue;
            };
            let Some(article_id) = find_article_id(
                tx,
                &at.feed_url,
                &at.article_key,
                at.article_url.as_deref(),
                at.guid.as_deref(),
            )?
            else {
                continue;
            };
            let n = tx.execute(
                "INSERT OR IGNORE INTO article_tags(article_id, tag_id) VALUES (?1, ?2)",
                params![article_id, tag_id],
            )?;
            changes += n;
            tx.execute(
                "DELETE FROM cloud_sync_tombstones WHERE domain = 'article_tags' AND record_key = ?1",
                params![at.sync_key],
            )?;
        }
    }

    Ok(changes)
}

fn apply_rules(
    tx: &Connection,
    local: &[RuleSyncRecord],
    merged: &[RuleSyncRecord],
) -> AppResult<usize> {
    if local == merged {
        return Ok(0);
    }
    let local_map: HashMap<&str, &RuleSyncRecord> =
        local.iter().map(|r| (r.sync_key.as_str(), r)).collect();
    let mut changes = 0usize;

    for rec in merged {
        if rec
            .feed_url
            .as_deref()
            .is_some_and(is_excluded_cloud_sync_feed_url)
        {
            continue;
        }
        if local_map
            .get(rec.sync_key.as_str())
            .is_some_and(|l| *l == rec)
        {
            continue;
        }
        let existing_id: Option<i64> = tx
            .query_row(
                "SELECT local_id FROM cloud_sync_entity_meta
                 WHERE domain = 'rules' AND sync_key = ?1 LIMIT 1",
                params![rec.sync_key],
                |r| r.get(0),
            )
            .optional()?;

        if rec.deleted {
            if let Some(id) = existing_id {
                tx.execute("DELETE FROM rules WHERE id = ?1", params![id])?;
                changes += 1;
            }
            tx.execute(
                "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                 VALUES ('rules', ?1, ?2)
                 ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                params![rec.sync_key, rec.updated_at],
            )?;
        } else {
            let feed_id: Option<i64> = if let Some(ref url) = rec.feed_url {
                tx.query_row(
                    "SELECT id FROM feeds WHERE feed_url = ?1 LIMIT 1",
                    params![url],
                    |r| r.get(0),
                )
                .optional()?
            } else {
                None
            };
            let conditions: Vec<Vec<RuleCondition>> = rec
                .conditions
                .iter()
                .map(|g| g.iter().map(RuleCondition::from).collect())
                .collect();
            let conditions_json = serde_json::to_string(&conditions)
                .map_err(|e| AppError::other(format!("rule conditions encode: {e}")))?;
            let rewrites_json = if rec.rewrites.is_empty() {
                None
            } else {
                Some(
                    serde_json::to_string(&rec.rewrites)
                        .map_err(|e| AppError::other(format!("rule rewrites encode: {e}")))?,
                )
            };
            let action_config_json = rec
                .action_config
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(|e| AppError::other(format!("rule action_config encode: {e}")))?;

            let legacy_field = conditions
                .first()
                .and_then(|g| g.first())
                .map(|c| c.field.as_str())
                .unwrap_or("title");
            let legacy_query = conditions
                .iter()
                .flat_map(|g| g.iter().map(|c| c.value.as_str()))
                .collect::<Vec<_>>()
                .join(", ");

            let rule_id = if let Some(id) = existing_id {
                tx.execute(
                    "UPDATE rules
                     SET name = ?1, enabled = ?2, feed_id = ?3, field = ?4, query = ?5,
                         action = ?6, position = ?7, conditions = ?8, rewrite_rules = ?9,
                         expires_at = ?10, action_config = ?11
                     WHERE id = ?12",
                    params![
                        rec.name,
                        i64::from(rec.enabled),
                        feed_id,
                        legacy_field,
                        legacy_query,
                        rec.action,
                        rec.position,
                        conditions_json,
                        rewrites_json,
                        rec.expires_at,
                        action_config_json,
                        id,
                    ],
                )?;
                changes += 1;
                id
            } else {
                tx.execute(
                    "INSERT INTO rules(
                        name, enabled, feed_id, field, query, action, position,
                        conditions, rewrite_rules, expires_at, action_config
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        rec.name,
                        i64::from(rec.enabled),
                        feed_id,
                        legacy_field,
                        legacy_query,
                        rec.action,
                        rec.position,
                        conditions_json,
                        rewrites_json,
                        rec.expires_at,
                        action_config_json,
                    ],
                )?;
                changes += 1;
                tx.last_insert_rowid()
            };
            tx.execute(
                "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                 VALUES ('rules', ?1, ?2, ?3)
                 ON CONFLICT(domain, local_id) DO UPDATE
                   SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
                params![rule_id, rec.sync_key, rec.updated_at],
            )?;
            tx.execute(
                "DELETE FROM cloud_sync_tombstones WHERE domain = 'rules' AND record_key = ?1",
                params![rec.sync_key],
            )?;
        }
    }

    Ok(changes)
}

// ─────────────────────────── Sync Engine ───────────────────────────

async fn download_and_merge_domain<T>(
    transport: &dyn SyncTransport,
    domain: &str,
    should_download: bool,
    local_records: &[T],
    domains_downloaded: &mut usize,
    new_domain_etags: &mut BTreeMap<String, String>,
    merge_fn: fn(Vec<T>, Vec<T>) -> Vec<T>,
) -> AppResult<Vec<T>>
where
    T: Clone + for<'de> Deserialize<'de>,
{
    if !should_download {
        return Ok(local_records.to_vec());
    }
    if let Some(obj) = transport.get(&domain_rel_path(domain)).await? {
        *domains_downloaded += 1;
        if let Some(etag) = obj.etag {
            new_domain_etags.insert(domain.into(), etag);
        }
        let remote_recs: Vec<T> = decode_jsonl(&obj.bytes)?;
        Ok(merge_fn(local_records.to_vec(), remote_recs))
    } else {
        Ok(local_records.to_vec())
    }
}

fn encode_if_changed<T: PartialEq + Serialize>(
    merged: &[T],
    local: &[T],
    local_encoded: (Vec<u8>, String),
) -> AppResult<(Vec<u8>, String)> {
    if merged == local {
        Ok(local_encoded)
    } else {
        encode_jsonl(merged)
    }
}

/// Run one full delta sync cycle against `transport`.
///
/// Fast-path guarantees:
/// - If remote `v1/manifest.json` ETag matches `last_manifest_etag` AND every
///   local domain SHA-256 matches `last_domain_hashes`, returns immediately
///   with `skipped_unchanged: true`, 0 domain downloads, 0 uploads, and 0
///   SQLite writes.
/// - Otherwise, only domains whose remote hash differs from our last synced
///   hash are downloaded, and only domains whose merged hash differs from the
///   remote manifest are uploaded.
pub async fn sync_with_transport(
    db: &DbPool,
    transport: &dyn SyncTransport,
) -> AppResult<CloudSyncReport> {
    let synced_at = now_rfc3339_millis();

    // Step 1: Read-only snapshot of config + all 5 local domains.
    let (cfg, local) = db
        .read(|conn| -> AppResult<(StoredConfig, LocalSnapshot)> {
            let cfg = load_config_sync(conn)?;
            let snap = export_local_snapshot(conn)?;
            Ok((cfg, snap))
        })
        .await?;

    let (local_sub_bytes, local_sub_hash) = encode_jsonl(&local.subscriptions)?;
    let (local_art_bytes, local_art_hash) = encode_jsonl(&local.article_state)?;
    let (local_hl_bytes, local_hl_hash) = encode_jsonl(&local.highlights)?;
    let (local_tag_bytes, local_tag_hash) = encode_jsonl(&local.tags)?;
    let (local_rule_bytes, local_rule_hash) = encode_jsonl(&local.rules)?;

    let mut local_hashes: BTreeMap<String, String> = BTreeMap::new();
    local_hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), local_sub_hash.clone());
    local_hashes.insert(DOMAIN_ARTICLE_STATE.into(), local_art_hash.clone());
    local_hashes.insert(DOMAIN_HIGHLIGHTS.into(), local_hl_hash.clone());
    local_hashes.insert(DOMAIN_TAGS.into(), local_tag_hash.clone());
    local_hashes.insert(DOMAIN_RULES.into(), local_rule_hash.clone());

    let local_unchanged = ALL_DOMAINS.iter().all(|d| {
        cfg.domain_hashes
            .get(*d)
            .is_some_and(|h| local_hashes.get(*d) == Some(h))
    });

    // Step 2: ETag fast-path check on `v1/manifest.json`.
    let remote_manifest_etag = transport.head_etag(MANIFEST_REL_PATH).await?;
    if local_unchanged
        && remote_manifest_etag.is_some()
        && remote_manifest_etag == cfg.last_manifest_etag
    {
        return Ok(CloudSyncReport {
            synced_at,
            skipped_unchanged: true,
            domains_downloaded: 0,
            domains_uploaded: 0,
            changes_applied: 0,
        });
    }

    // Step 3: Fetch remote manifest (if present).
    let (remote_manifest, fetched_manifest_etag) = match transport.get(MANIFEST_REL_PATH).await? {
        Some(obj) => {
            let manifest: SyncManifest = serde_json::from_slice(&obj.bytes)
                .map_err(|e| AppError::coded_detail("cloudSyncCorruptPayload", e.to_string()))?;
            if manifest.version != SCHEMA_VERSION {
                return Err(AppError::coded_detail(
                    "cloudSyncUnsupportedVersion",
                    format!("manifest version {}", manifest.version),
                ));
            }
            (Some(manifest), obj.etag.or(remote_manifest_etag))
        }
        None => (None, None),
    };

    // Secondary fast-path: if manifest ETag changed (e.g. server rotated ETag)
    // but every remote domain hash matches our last synced hash AND local is
    // unchanged, skip all domain downloads and SQLite writes.
    if let Some(ref manifest) = remote_manifest {
        let remote_matches_local = ALL_DOMAINS.iter().all(|d| {
            manifest.domains.get(*d).map(|dig| dig.sha256.as_str())
                == local_hashes.get(*d).map(String::as_str)
        });
        if local_unchanged && remote_matches_local {
            return Ok(CloudSyncReport {
                synced_at,
                skipped_unchanged: true,
                domains_downloaded: 0,
                domains_uploaded: 0,
                changes_applied: 0,
            });
        }
    }

    let mut domains_downloaded = 0usize;
    let mut domains_uploaded = 0usize;
    let mut new_domain_etags = cfg.domain_etags.clone();

    // Helper closure logic: decide if a domain needs downloading.
    let should_download = |domain: &str| -> bool {
        let Some(ref manifest) = remote_manifest else {
            return false;
        };
        let Some(remote_dig) = manifest.domains.get(domain) else {
            return false;
        };
        if cfg
            .domain_hashes
            .get(domain)
            .is_some_and(|h| h == &remote_dig.sha256)
        {
            return false;
        }
        if local_hashes
            .get(domain)
            .is_some_and(|h| h == &remote_dig.sha256)
        {
            return false;
        }
        true
    };

    // Step 4: Download changed remote domains and merge.
    let merged_subscriptions = download_and_merge_domain(
        transport,
        DOMAIN_SUBSCRIPTIONS,
        should_download(DOMAIN_SUBSCRIPTIONS),
        &local.subscriptions,
        &mut domains_downloaded,
        &mut new_domain_etags,
        merge_subscriptions,
    )
    .await?;

    let merged_article_state = download_and_merge_domain(
        transport,
        DOMAIN_ARTICLE_STATE,
        should_download(DOMAIN_ARTICLE_STATE),
        &local.article_state,
        &mut domains_downloaded,
        &mut new_domain_etags,
        merge_article_states,
    )
    .await?;

    let merged_highlights = download_and_merge_domain(
        transport,
        DOMAIN_HIGHLIGHTS,
        should_download(DOMAIN_HIGHLIGHTS),
        &local.highlights,
        &mut domains_downloaded,
        &mut new_domain_etags,
        merge_highlights,
    )
    .await?;

    let merged_tags = download_and_merge_domain(
        transport,
        DOMAIN_TAGS,
        should_download(DOMAIN_TAGS),
        &local.tags,
        &mut domains_downloaded,
        &mut new_domain_etags,
        merge_tags,
    )
    .await?;

    let merged_rules = download_and_merge_domain(
        transport,
        DOMAIN_RULES,
        should_download(DOMAIN_RULES),
        &local.rules,
        &mut domains_downloaded,
        &mut new_domain_etags,
        merge_rules,
    )
    .await?;

    // Step 5: Apply merged state to local SQLite in a single transaction (only if changed).
    let local_for_apply = local.clone();
    let sub_for_apply = merged_subscriptions.clone();
    let art_for_apply = merged_article_state.clone();
    let hl_for_apply = merged_highlights.clone();
    let tag_for_apply = merged_tags.clone();
    let rule_for_apply = merged_rules.clone();

    let changes_applied = if local.subscriptions != merged_subscriptions
        || local.article_state != merged_article_state
        || local.highlights != merged_highlights
        || local.tags != merged_tags
        || local.rules != merged_rules
    {
        db.write_mut(move |conn| -> AppResult<usize> {
            let tx = conn.transaction()?;
            let mut total = 0usize;
            total += apply_subscriptions(&tx, &local_for_apply.subscriptions, &sub_for_apply)?;
            total += apply_article_state(&tx, &local_for_apply.article_state, &art_for_apply)?;
            total += apply_highlights(&tx, &local_for_apply.highlights, &hl_for_apply)?;
            total += apply_tags(&tx, &local_for_apply.tags, &tag_for_apply)?;
            total += apply_rules(&tx, &local_for_apply.rules, &rule_for_apply)?;
            tx.commit()?;
            Ok(total)
        })
        .await?
    } else {
        0
    };

    // Step 6: Encode merged domains & upload any domain whose hash differs from remote.
    let (merged_sub_bytes, merged_sub_hash) = encode_if_changed(
        &merged_subscriptions,
        &local.subscriptions,
        (local_sub_bytes, local_sub_hash),
    )?;
    let (merged_art_bytes, merged_art_hash) = encode_if_changed(
        &merged_article_state,
        &local.article_state,
        (local_art_bytes, local_art_hash),
    )?;
    let (merged_hl_bytes, merged_hl_hash) = encode_if_changed(
        &merged_highlights,
        &local.highlights,
        (local_hl_bytes, local_hl_hash),
    )?;
    let (merged_tag_bytes, merged_tag_hash) =
        encode_if_changed(&merged_tags, &local.tags, (local_tag_bytes, local_tag_hash))?;
    let (merged_rule_bytes, merged_rule_hash) = encode_if_changed(
        &merged_rules,
        &local.rules,
        (local_rule_bytes, local_rule_hash),
    )?;

    let domain_payloads: [(&str, &[u8], &str, usize); 5] = [
        (
            DOMAIN_SUBSCRIPTIONS,
            &merged_sub_bytes,
            &merged_sub_hash,
            merged_subscriptions.len(),
        ),
        (
            DOMAIN_ARTICLE_STATE,
            &merged_art_bytes,
            &merged_art_hash,
            merged_article_state.len(),
        ),
        (
            DOMAIN_HIGHLIGHTS,
            &merged_hl_bytes,
            &merged_hl_hash,
            merged_highlights.len(),
        ),
        (
            DOMAIN_TAGS,
            &merged_tag_bytes,
            &merged_tag_hash,
            merged_tags.len(),
        ),
        (
            DOMAIN_RULES,
            &merged_rule_bytes,
            &merged_rule_hash,
            merged_rules.len(),
        ),
    ];

    let mut ensured_dir = false;
    let mut new_manifest_domains = BTreeMap::new();
    for (domain, bytes, hash, count) in domain_payloads {
        let remote_hash = remote_manifest
            .as_ref()
            .and_then(|m| m.domains.get(domain))
            .map(|d| d.sha256.as_str());
        if remote_hash != Some(hash) {
            if !ensured_dir {
                transport.ensure_dir(DOMAIN_DIR).await?;
                ensured_dir = true;
            }
            if let Some(etag) = transport.put(&domain_rel_path(domain), bytes).await? {
                new_domain_etags.insert(domain.to_string(), etag);
            }
            domains_uploaded += 1;
            new_manifest_domains.insert(
                domain.to_string(),
                DomainDigest {
                    sha256: hash.to_string(),
                    updated_at: synced_at.clone(),
                    record_count: count,
                },
            );
        } else if let Some(existing_dig) = remote_manifest
            .as_ref()
            .and_then(|m| m.domains.get(domain))
            .cloned()
        {
            new_manifest_domains.insert(domain.to_string(), existing_dig);
        }
    }

    let final_manifest_etag = if domains_uploaded > 0 || remote_manifest.is_none() {
        if !ensured_dir {
            transport.ensure_dir(DOMAIN_DIR).await?;
        }
        let manifest = SyncManifest {
            version: SCHEMA_VERSION,
            device_id: cfg.device_id.clone(),
            updated_at: synced_at.clone(),
            domains: new_manifest_domains,
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest)
            .map_err(|e| AppError::other(format!("manifest encode failed: {e}")))?;
        let put_etag = transport.put(MANIFEST_REL_PATH, &manifest_bytes).await?;
        put_etag.or_else(|| Some(sha256_hex(&manifest_bytes)))
    } else {
        fetched_manifest_etag
    };

    // Step 7: Persist updated sync checkpoints (re-export local hashes after apply
    // so the next idle run matches 100%).
    let synced_at_clone = synced_at.clone();
    let device_id_clone = cfg.device_id.clone();
    let manifest_etag_str = final_manifest_etag.unwrap_or_default();
    let domain_etags_json =
        serde_json::to_string(&new_domain_etags).unwrap_or_else(|_| "{}".into());

    db.write_mut(move |conn| -> AppResult<()> {
        let post_snap = export_local_snapshot(conn)?;
        let mut post_hashes: BTreeMap<String, String> = BTreeMap::new();
        post_hashes.insert(
            DOMAIN_SUBSCRIPTIONS.into(),
            encode_jsonl(&post_snap.subscriptions)?.1,
        );
        post_hashes.insert(
            DOMAIN_ARTICLE_STATE.into(),
            encode_jsonl(&post_snap.article_state)?.1,
        );
        post_hashes.insert(
            DOMAIN_HIGHLIGHTS.into(),
            encode_jsonl(&post_snap.highlights)?.1,
        );
        post_hashes.insert(DOMAIN_TAGS.into(), encode_jsonl(&post_snap.tags)?.1);
        post_hashes.insert(DOMAIN_RULES.into(), encode_jsonl(&post_snap.rules)?.1);
        let hashes_json = serde_json::to_string(&post_hashes).unwrap_or_else(|_| "{}".into());

        let tx = conn.transaction()?;
        db::set_setting(&tx, KEY_DEVICE_ID, &device_id_clone)?;
        db::set_setting(&tx, KEY_LAST_SYNC_AT, &synced_at_clone)?;
        db::set_setting(&tx, KEY_LAST_ERROR, "")?;
        db::set_setting(&tx, KEY_LAST_MANIFEST_ETAG, &manifest_etag_str)?;
        db::set_setting(&tx, KEY_DOMAIN_HASHES, &hashes_json)?;
        db::set_setting(&tx, KEY_DOMAIN_ETAGS, &domain_etags_json)?;
        tx.commit()?;
        Ok(())
    })
    .await?;

    Ok(CloudSyncReport {
        synced_at,
        skipped_unchanged: false,
        domains_downloaded,
        domains_uploaded,
        changes_applied,
    })
}

/// Run a full cloud-folder or WebDAV sync using the stored configuration.
pub async fn sync_now(db: &DbPool, http: &Client) -> AppResult<CloudSyncReport> {
    let cfg = db.read(load_config_sync).await?;
    if !is_configured(&cfg) {
        return Err(AppError::coded_detail(
            "cloudSyncInvalidConfig",
            "cloud sync is not configured",
        ));
    }
    let input = CloudSyncConfigInput {
        provider: cfg.provider,
        folder_path: cfg.folder_path.clone(),
        webdav_url: cfg.webdav_url.clone(),
        webdav_username: cfg.webdav_username.clone(),
        webdav_password: cfg.webdav_password.clone(),
        allow_insecure_http: cfg.allow_insecure_http,
    };
    let transport = build_transport_from_input(&input, cfg.webdav_password.as_deref(), http)?;
    match sync_with_transport(db, transport.as_ref()).await {
        Ok(report) => Ok(report),
        Err(err) => {
            let msg = err.to_string();
            let _ = db
                .write_mut(move |conn| db::set_setting(conn, KEY_LAST_ERROR, &msg))
                .await;
            Err(err)
        }
    }
}

/// Run serverless sync if a cloud folder or WebDAV server is configured.
/// Returns `Ok(None)` when cloud sync is disabled.
pub async fn run_if_enabled(db: &DbPool, http: &Client) -> AppResult<Option<CloudSyncReport>> {
    let cfg = db.read(load_config_sync).await?;
    if !is_configured(&cfg) {
        return Ok(None);
    }
    sync_now(db, http).await.map(Some)
}

// ─────────────────────────── Tests ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_sync::transport::{is_local_or_lan_host, FetchedObject};
    use base64::Engine as _;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tempfile::TempDir;

    fn open_test_pool(dir: &TempDir, name: &str) -> DbPool {
        let path = dir.path().join(name);
        DbPool::open(&path).unwrap()
    }

    async fn seed_basic_article(
        pool: &DbPool,
        feed_url: &str,
        guid: &str,
        url: &str,
    ) -> (i64, i64) {
        let feed_url = feed_url.to_string();
        let guid = guid.to_string();
        let url = url.to_string();
        pool.write_mut(move |conn| -> AppResult<(i64, i64)> {
            conn.execute(
                "INSERT OR IGNORE INTO feeds(feed_url, title) VALUES (?1, 'Example Feed')",
                params![feed_url],
            )?;
            let feed_id: i64 = conn.query_row(
                "SELECT id FROM feeds WHERE feed_url = ?1",
                params![feed_url],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO articles(feed_id, guid, url, title, content_html, body_text)
                 VALUES (?1, ?2, ?3, 'Article Title', '<p>SECRET_HTML_BODY</p>', 'Article body text')",
                params![feed_id, guid, url],
            )?;
            let article_id: i64 = conn.query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, guid],
                |r| r.get(0),
            )?;
            Ok((feed_id, article_id))
        })
        .await
        .unwrap()
    }

    struct CountingTransport {
        inner: LocalFolderTransport,
        heads: AtomicUsize,
        gets: AtomicUsize,
        puts: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl SyncTransport for CountingTransport {
        async fn ensure_dir(&self, rel_dir: &str) -> AppResult<()> {
            self.inner.ensure_dir(rel_dir).await
        }
        async fn head_etag(&self, rel_path: &str) -> AppResult<Option<String>> {
            self.heads.fetch_add(1, Ordering::SeqCst);
            self.inner.head_etag(rel_path).await
        }
        async fn get(&self, rel_path: &str) -> AppResult<Option<FetchedObject>> {
            self.gets.fetch_add(1, Ordering::SeqCst);
            self.inner.get(rel_path).await
        }
        async fn put(&self, rel_path: &str, bytes: &[u8]) -> AppResult<Option<String>> {
            self.puts.fetch_add(1, Ordering::SeqCst);
            self.inner.put(rel_path, bytes).await
        }
        async fn test_connection(&self) -> AppResult<()> {
            self.inner.test_connection().await
        }
    }

    #[test]
    fn webdav_url_security_checks() {
        assert!(validate_webdav_url("https://dav.example.com/papr", false).is_ok());
        // Plaintext HTTP rejected by default even on localhost.
        let err = validate_webdav_url("http://127.0.0.1:8080/dav", false).unwrap_err();
        assert_eq!(err.code_str(), "cloudSyncInsecureHttp");
        // Plaintext HTTP allowed on local/LAN when explicitly opted in.
        assert!(validate_webdav_url("http://127.0.0.1:8080/dav", true).is_ok());
        assert!(validate_webdav_url("http://192.168.1.50:8080/dav", true).is_ok());
        assert!(validate_webdav_url("http://nas.local/dav", true).is_ok());
        // Plaintext HTTP still rejected on public internet hosts even when opted in.
        let err = validate_webdav_url("http://dav.example.com/papr", true).unwrap_err();
        assert_eq!(err.code_str(), "cloudSyncInsecureHttpPublicHost");
        // Embedded URL credentials are rejected so they cannot leak into logs/errors.
        let err = validate_webdav_url("https://user:pass@dav.example.com/papr", false).unwrap_err();
        assert_eq!(err.code_str(), "cloudSyncInvalidConfig");

        assert!(is_local_or_lan_host("localhost"));
        assert!(is_local_or_lan_host("10.0.0.5"));
        assert!(is_local_or_lan_host("172.16.4.2"));
        assert!(is_local_or_lan_host("192.168.0.1"));
        assert!(is_local_or_lan_host("::1"));
        assert!(is_local_or_lan_host("nextcloud.local"));
        assert!(!is_local_or_lan_host("cloud.example.com"));
        assert!(!is_local_or_lan_host("8.8.8.8"));
    }

    #[test]
    fn detect_cloud_folders_finds_existing_drives() {
        let tmp = TempDir::new().unwrap();
        std::fs::create_dir_all(tmp.path().join("Dropbox")).unwrap();
        std::fs::create_dir_all(
            tmp.path()
                .join("Library/Mobile Documents/com~apple~CloudDocs"),
        )
        .unwrap();
        let found = detect_cloud_folders_in_home(tmp.path());
        assert_eq!(found.len(), 2);
        assert!(found
            .iter()
            .any(|f| f.provider == "icloud" && f.path.ends_with("PaprSync")));
        assert!(found
            .iter()
            .any(|f| f.provider == "dropbox" && f.path.ends_with("PaprSync")));
    }

    #[tokio::test]
    async fn two_device_convergence_all_domains() {
        let tmp = TempDir::new().unwrap();
        let sync_dir = tmp.path().join("sync");
        let transport = LocalFolderTransport::new(sync_dir).unwrap();

        let dev_a = open_test_pool(&tmp, "a.db");
        let dev_b = open_test_pool(&tmp, "b.db");

        // Device A and Device B both start with the same feed + article fetched.
        let (feed_a, art_a) = seed_basic_article(
            &dev_a,
            "https://blog.example.com/feed.xml",
            "guid-1",
            "https://blog.example.com/post-1",
        )
        .await;
        let (_, art_b) = seed_basic_article(
            &dev_b,
            "https://blog.example.com/feed.xml",
            "guid-1",
            "https://blog.example.com/post-1",
        )
        .await;

        // Wait briefly so Device A's subsequent rename has a strictly newer timestamp.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;

        // Device A: folder, feed rename, article flags, highlight, tag, article_tag, rule.
        dev_a
            .write_mut(move |conn| -> AppResult<()> {
                let folder_id = db::create_folder(conn, "Tech")?;
                conn.execute(
                    "UPDATE feeds SET folder_id = ?1, title = 'My Blog', custom_title = 1 WHERE id = ?2",
                    params![folder_id, feed_a],
                )?;
                db::set_read(conn, art_a, true)?;
                db::set_starred(conn, art_a, true)?;
                db::set_read_later(conn, art_a, true)?;
                let tag_id = db::create_tag(conn, "rust")?;
                db::set_article_tag(conn, art_a, tag_id, true)?;
                conn.execute(
                    "INSERT INTO highlights(article_id, quote, prefix, suffix, text_offset, color, note)
                     VALUES (?1, 'important quote', 'pre ', ' suf', 12, 'green', 'great point')",
                    params![art_a],
                )?;
                let conds = vec![vec![RuleCondition {
                    field: "title".into(),
                    operator: "contains".into(),
                    value: "sponsored".into(),
                }]];
                db::create_rule_with_options(
                    conn,
                    "Hide Sponsored",
                    Some(feed_a),
                    &conds,
                    "skip",
                    &[],
                    None,
                    None,
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let rep_a = sync_with_transport(&dev_a, &transport).await.unwrap();
        assert!(!rep_a.skipped_unchanged);
        assert_eq!(rep_a.domains_uploaded, 5);

        let rep_b = sync_with_transport(&dev_b, &transport).await.unwrap();
        assert!(!rep_b.skipped_unchanged);
        assert_eq!(rep_b.domains_downloaded, 5);
        assert!(rep_b.changes_applied > 0);

        // Verify Device B converged every domain.
        dev_b
            .read(move |conn| -> AppResult<()> {
                let folders = db::list_folders(conn)?;
                assert_eq!(folders.len(), 1);
                assert_eq!(folders[0].name, "Tech");

                let feeds = db::list_feeds(conn)?;
                assert_eq!(feeds.len(), 1);
                assert_eq!(feeds[0].title, "My Blog");
                assert_eq!(feeds[0].folder_id, Some(folders[0].id));

                let art = db::get_article(conn, art_b)?;
                assert!(art.is_read);
                assert!(art.is_starred);
                assert!(art.read_later);

                let tags = db::list_tags(conn)?;
                assert_eq!(tags.len(), 1);
                assert_eq!(tags[0].name, "rust");
                assert_eq!(tags[0].article_count, 1);

                let hls = db::list_highlights(conn, art_b)?;
                assert_eq!(hls.len(), 1);
                assert_eq!(hls[0].quote, "important quote");
                assert_eq!(hls[0].note, "great point");
                assert_eq!(hls[0].color, "green");

                let rules = db::list_rules(conn)?;
                assert_eq!(rules.len(), 1);
                assert_eq!(rules[0].name, "Hide Sponsored");
                assert_eq!(rules[0].action, "skip");
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn concurrent_offline_edits_preserve_both_devices() {
        let tmp = TempDir::new().unwrap();
        let transport = LocalFolderTransport::new(tmp.path().join("sync")).unwrap();

        let dev_a = open_test_pool(&tmp, "a.db");
        let dev_b = open_test_pool(&tmp, "b.db");

        // Both devices share two articles.
        let (_, a1) =
            seed_basic_article(&dev_a, "https://f.test/rss", "g1", "https://f.test/1").await;
        let (_, a2) =
            seed_basic_article(&dev_a, "https://f.test/rss", "g2", "https://f.test/2").await;
        let (_, b1) =
            seed_basic_article(&dev_b, "https://f.test/rss", "g1", "https://f.test/1").await;
        let (_, b2) =
            seed_basic_article(&dev_b, "https://f.test/rss", "g2", "https://f.test/2").await;

        // Offline on Device A: mark article 1 read + highlight on article 1 + subscribe feed A.
        dev_a
            .write_mut(move |conn| -> AppResult<()> {
                db::set_read(conn, a1, true)?;
                conn.execute(
                    "INSERT INTO highlights(article_id, quote, text_offset) VALUES (?1, 'quote-A', 5)",
                    params![a1],
                )?;
                conn.execute(
                    "INSERT INTO feeds(feed_url, title) VALUES ('https://only-a.test/rss', 'Feed A')",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        // Offline on Device B: star article 2 + highlight on article 2 + subscribe feed B.
        dev_b
            .write_mut(move |conn| -> AppResult<()> {
                db::set_starred(conn, b2, true)?;
                conn.execute(
                    "INSERT INTO highlights(article_id, quote, text_offset) VALUES (?1, 'quote-B', 9)",
                    params![b2],
                )?;
                conn.execute(
                    "INSERT INTO feeds(feed_url, title) VALUES ('https://only-b.test/rss', 'Feed B')",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        // Sync A -> Sync B -> Sync A.
        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();
        sync_with_transport(&dev_a, &transport).await.unwrap();

        // Both devices must have BOTH sets of changes!
        for (pool, id1, id2) in [(&dev_a, a1, a2), (&dev_b, b1, b2)] {
            pool.read(move |conn| -> AppResult<()> {
                let feeds: Vec<String> = db::list_feeds(conn)?
                    .into_iter()
                    .map(|f| f.feed_url)
                    .collect();
                assert!(feeds.contains(&"https://only-a.test/rss".to_string()));
                assert!(feeds.contains(&"https://only-b.test/rss".to_string()));
                assert!(db::get_article(conn, id1)?.is_read);
                assert!(db::get_article(conn, id2)?.is_starred);
                assert_eq!(db::list_highlights(conn, id1)?.len(), 1);
                assert_eq!(db::list_highlights(conn, id2)?.len(), 1);
                Ok(())
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn deletion_tombstones_remove_items_without_resurrection() {
        let tmp = TempDir::new().unwrap();
        let transport = LocalFolderTransport::new(tmp.path().join("sync")).unwrap();

        let dev_a = open_test_pool(&tmp, "a.db");
        let dev_b = open_test_pool(&tmp, "b.db");

        // Seed shared feed, article, highlight, tag, rule on A and sync to B.
        let (feed_a, art_a) =
            seed_basic_article(&dev_a, "https://keep.test/rss", "g1", "https://keep.test/1").await;
        let (_, art_b) =
            seed_basic_article(&dev_b, "https://keep.test/rss", "g1", "https://keep.test/1").await;

        let (del_feed_id, hl_id, tag_id, rule_id) = dev_a
            .write_mut(move |conn| -> AppResult<(i64, i64, i64, i64)> {
                conn.execute(
                    "INSERT INTO feeds(feed_url, title) VALUES ('https://drop.test/rss', 'Drop Me')",
                    [],
                )?;
                let drop_feed_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO highlights(article_id, quote, text_offset) VALUES (?1, 'ephemeral', 3)",
                    params![art_a],
                )?;
                let hl_id = conn.last_insert_rowid();
                let tag_id = db::create_tag(conn, "obsolete")?;
                let conds = vec![vec![RuleCondition {
                    field: "title".into(),
                    operator: "contains".into(),
                    value: "noise".into(),
                }]];
                let rule_id = db::create_rule_with_options(
                    conn,
                    "Old Rule",
                    Some(feed_a),
                    &conds,
                    "skip",
                    &[],
                    None,
                    None,
                )?;
                Ok((drop_feed_id, hl_id, tag_id, rule_id))
            })
            .await
            .unwrap();

        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();

        // Confirm B received all 4 items.
        dev_b
            .read(move |conn| -> AppResult<()> {
                assert_eq!(db::list_feeds(conn)?.len(), 2);
                assert_eq!(db::list_highlights(conn, art_b)?.len(), 1);
                assert_eq!(db::list_tags(conn)?.len(), 1);
                assert_eq!(db::list_rules(conn)?.len(), 1);
                Ok(())
            })
            .await
            .unwrap();

        // Wait 5ms so deletion timestamps are strictly newer than creation timestamps.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;

        // Delete all 4 items on Device A.
        dev_a
            .write_mut(move |conn| -> AppResult<()> {
                db::delete_feed(conn, del_feed_id)?;
                db::delete_highlight(conn, hl_id)?;
                db::delete_tag(conn, tag_id)?;
                db::delete_rule(conn, rule_id)?;
                Ok(())
            })
            .await
            .unwrap();

        // Sync A -> Sync B -> Sync A again to verify zero resurrection.
        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();
        sync_with_transport(&dev_a, &transport).await.unwrap();

        for (pool, art_id) in [(&dev_a, art_a), (&dev_b, art_b)] {
            pool.read(move |conn| -> AppResult<()> {
                let feeds = db::list_feeds(conn)?;
                assert_eq!(feeds.len(), 1);
                assert_eq!(feeds[0].feed_url, "https://keep.test/rss");
                assert!(db::list_highlights(conn, art_id)?.is_empty());
                assert!(db::list_tags(conn)?.is_empty());
                assert!(db::list_rules(conn)?.is_empty());
                Ok(())
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn noop_second_sync_skips_downloads_and_zero_sqlite_writes() {
        let tmp = TempDir::new().unwrap();
        let transport = CountingTransport {
            inner: LocalFolderTransport::new(tmp.path().join("sync")).unwrap(),
            heads: AtomicUsize::new(0),
            gets: AtomicUsize::new(0),
            puts: AtomicUsize::new(0),
        };
        let dev = open_test_pool(&tmp, "dev.db");
        seed_basic_article(&dev, "https://a.test/rss", "g1", "https://a.test/1").await;

        // First sync writes all 5 domains + manifest.
        let r1 = sync_with_transport(&dev, &transport).await.unwrap();
        assert!(!r1.skipped_unchanged);

        // Reset counters and snapshot SQLite total_changes before second sync.
        transport.heads.store(0, Ordering::SeqCst);
        transport.gets.store(0, Ordering::SeqCst);
        transport.puts.store(0, Ordering::SeqCst);
        let changes_before = dev
            .write_mut(|conn| -> AppResult<u64> { Ok(conn.total_changes()) })
            .await
            .unwrap();

        // Second sync with no local or remote changes.
        let r2 = sync_with_transport(&dev, &transport).await.unwrap();
        assert!(r2.skipped_unchanged);
        assert_eq!(r2.domains_downloaded, 0);
        assert_eq!(r2.domains_uploaded, 0);
        assert_eq!(r2.changes_applied, 0);
        assert_eq!(transport.heads.load(Ordering::SeqCst), 1);
        assert_eq!(transport.gets.load(Ordering::SeqCst), 0);
        assert_eq!(transport.puts.load(Ordering::SeqCst), 0);

        let changes_after = dev
            .write_mut(|conn| -> AppResult<u64> { Ok(conn.total_changes()) })
            .await
            .unwrap();
        assert_eq!(
            changes_before, changes_after,
            "idle sync must not rewrite any SQLite rows"
        );
    }

    #[tokio::test]
    async fn never_leaks_credentials_newsletter_or_article_html() {
        let tmp = TempDir::new().unwrap();
        let sync_dir = tmp.path().join("sync");
        let transport = LocalFolderTransport::new(sync_dir.clone()).unwrap();
        let dev = open_test_pool(&tmp, "sec.db");

        seed_basic_article(&dev, "https://ok.test/rss", "g1", "https://ok.test/1").await;
        dev.write_mut(|conn| -> AppResult<()> {
            db::set_setting(conn, "freshrss_auth", "SUPER_SECRET_GREADER_TOKEN")?;
            db::set_setting(conn, "ai_api_key", "sk-SUPER_SECRET_AI_KEY")?;
            conn.execute(
                "INSERT INTO feeds(feed_url, title, source_type) VALUES ('imap://secret', 'My Newsletter', 'newsletter')",
                [],
            )?;
            let nl_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO newsletter_sources(feed_id, host, port, username, password, folder)
                 VALUES (?1, 'imap.example.com', 993, 'me@example.com', 'IMAP_SUPER_SECRET_PASS', 'INBOX')",
                params![nl_id],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        sync_with_transport(&dev, &transport).await.unwrap();

        // Scan every file in sync_dir/v1 and verify zero secrets or HTML bodies leaked.
        for entry in std::fs::read_dir(sync_dir.join("v1")).unwrap() {
            let content = std::fs::read_to_string(entry.unwrap().path()).unwrap();
            assert!(!content.contains("SUPER_SECRET_GREADER_TOKEN"));
            assert!(!content.contains("sk-SUPER_SECRET_AI_KEY"));
            assert!(!content.contains("IMAP_SUPER_SECRET_PASS"));
            assert!(!content.contains("imap.example.com"));
            assert!(!content.contains("SECRET_HTML_BODY"));
        }
    }

    #[tokio::test]
    async fn webdav_transport_full_sync_and_auth_errors() {
        use bytes::Bytes;
        use http_body_util::{BodyExt, Full};
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{Request, Response};
        use hyper_util::rt::TokioIo;
        use std::sync::Mutex;
        use tokio::net::TcpListener;

        let store: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        let expected_auth = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode("alice:app-pass-123")
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let store_srv = store.clone();
        let auth_srv = expected_auth.clone();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let store = store_srv.clone();
                let auth_expected = auth_srv.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                        let store = store.clone();
                        let auth_expected = auth_expected.clone();
                        async move {
                            let auth = req
                                .headers()
                                .get("authorization")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != auth_expected {
                                return Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(401)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                );
                            }
                            let method = req.method().as_str().to_string();
                            let path = req.uri().path().to_string();
                            match method.as_str() {
                                "MKCOL" => Ok(Response::builder()
                                    .status(201)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap()),
                                "PROPFIND" => Ok(Response::builder()
                                    .status(207)
                                    .body(Full::new(Bytes::from_static(b"<multistatus/>")))
                                    .unwrap()),
                                "HEAD" => {
                                    let map = store.lock().unwrap();
                                    if let Some(bytes) = map.get(&path) {
                                        let etag = format!("\"{}\"", sha256_hex(bytes));
                                        Ok(Response::builder()
                                            .status(200)
                                            .header("etag", etag)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap())
                                    } else {
                                        Ok(Response::builder()
                                            .status(404)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap())
                                    }
                                }
                                "GET" => {
                                    let map = store.lock().unwrap();
                                    if let Some(bytes) = map.get(&path) {
                                        let etag = format!("\"{}\"", sha256_hex(bytes));
                                        Ok(Response::builder()
                                            .status(200)
                                            .header("etag", etag)
                                            .body(Full::new(Bytes::from(bytes.clone())))
                                            .unwrap())
                                    } else {
                                        Ok(Response::builder()
                                            .status(404)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap())
                                    }
                                }
                                "PUT" => {
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let etag = format!("\"{}\"", sha256_hex(&body));
                                    store.lock().unwrap().insert(path, body.to_vec());
                                    Ok(Response::builder()
                                        .status(201)
                                        .header("etag", etag)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap())
                                }
                                "MOVE" => {
                                    let dest = req
                                        .headers()
                                        .get("destination")
                                        .and_then(|v| v.to_str().ok())
                                        .and_then(|u| url::Url::parse(u).ok())
                                        .map(|u| u.path().to_string())
                                        .unwrap_or_default();
                                    let mut map = store.lock().unwrap();
                                    if let Some(bytes) = map.remove(&path) {
                                        let etag = format!("\"{}\"", sha256_hex(&bytes));
                                        map.insert(dest, bytes);
                                        Ok(Response::builder()
                                            .status(204)
                                            .header("etag", etag)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap())
                                    } else {
                                        Ok(Response::builder()
                                            .status(404)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap())
                                    }
                                }
                                "DELETE" => {
                                    store.lock().unwrap().remove(&path);
                                    Ok(Response::builder()
                                        .status(204)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap())
                                }
                                _ => Ok(Response::builder()
                                    .status(405)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap()),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let http = Client::new();
        let base_url = format!("http://{addr}/dav/papr");

        // Wrong password returns cloudSyncAuthFailed.
        let bad = WebDavTransport::new(http.clone(), &base_url, "alice", "wrong", true).unwrap();
        let err = bad.test_connection().await.unwrap_err();
        assert_eq!(err.code_str(), "cloudSyncAuthFailed");

        // Valid credentials pass connection test and converge two devices.
        let good =
            WebDavTransport::new(http.clone(), &base_url, "alice", "app-pass-123", true).unwrap();
        good.test_connection().await.unwrap();

        let tmp = TempDir::new().unwrap();
        let dev_a = open_test_pool(&tmp, "wa.db");
        let dev_b = open_test_pool(&tmp, "wb.db");

        let (_, art_a) =
            seed_basic_article(&dev_a, "https://dav.test/rss", "g1", "https://dav.test/1").await;
        let (_, art_b) =
            seed_basic_article(&dev_b, "https://dav.test/rss", "g1", "https://dav.test/1").await;
        dev_a
            .write_mut(move |conn| db::set_starred(conn, art_a, true))
            .await
            .unwrap();

        let r_a = sync_with_transport(&dev_a, &good).await.unwrap();
        assert_eq!(r_a.domains_uploaded, 5);

        // Device B downloads only changed domains (article_state, and subscriptions
        // if seeded in a different millisecond), skipping unchanged empty domains
        // (highlights, tags, rules) via manifest SHA-256.
        let r_b = sync_with_transport(&dev_b, &good).await.unwrap();
        assert!((1..=2).contains(&r_b.domains_downloaded));
        assert!(dev_b
            .read(move |conn| -> AppResult<bool> { Ok(db::get_article(conn, art_b)?.is_starred) })
            .await
            .unwrap());

        // Second sync on Device B hits ETag fast-path!
        let r_b2 = sync_with_transport(&dev_b, &good).await.unwrap();
        assert!(r_b2.skipped_unchanged);
        assert_eq!(r_b2.domains_downloaded, 0);
        assert_eq!(r_b2.domains_uploaded, 0);

        server_task.abort();
    }

    #[tokio::test]
    async fn config_validation_parity_between_transport_and_save_config() {
        let tmp = TempDir::new().unwrap();
        let db = open_test_pool(&tmp, "cfg.db");
        let http = Client::new();

        let cases = [
            (
                CloudSyncConfigInput {
                    provider: CloudSyncProvider::Folder,
                    folder_path: Some("   ".to_string()),
                    webdav_url: None,
                    webdav_username: None,
                    webdav_password: None,
                    allow_insecure_http: false,
                },
                "folder path is required",
            ),
            (
                CloudSyncConfigInput {
                    provider: CloudSyncProvider::Webdav,
                    folder_path: None,
                    webdav_url: Some("  ".to_string()),
                    webdav_username: Some("alice".to_string()),
                    webdav_password: Some("secret".to_string()),
                    allow_insecure_http: false,
                },
                "WebDAV URL is required",
            ),
            (
                CloudSyncConfigInput {
                    provider: CloudSyncProvider::Webdav,
                    folder_path: None,
                    webdav_url: Some("https://dav.example.com/papr".to_string()),
                    webdav_username: Some(" ".to_string()),
                    webdav_password: Some("secret".to_string()),
                    allow_insecure_http: false,
                },
                "WebDAV username is required",
            ),
        ];

        for (input, expected_detail) in cases {
            let transport_err = match build_transport_from_input(&input, None, &http) {
                Ok(_) => panic!("expected build_transport_from_input to fail"),
                Err(err) => err,
            };
            let save_err = save_config(&db, input).await.unwrap_err();
            assert_eq!(transport_err.code_str(), "cloudSyncInvalidConfig");
            assert_eq!(save_err.code_str(), "cloudSyncInvalidConfig");
            assert_eq!(transport_err.to_string(), save_err.to_string());
            assert!(
                transport_err.to_string().contains(expected_detail),
                "unexpected error detail: {}",
                transport_err
            );
        }

        // CloudSyncProvider::None is rejected by build_transport_from_input but accepted by save_config.
        let none_input = CloudSyncConfigInput {
            provider: CloudSyncProvider::None,
            folder_path: None,
            webdav_url: None,
            webdav_username: None,
            webdav_password: None,
            allow_insecure_http: false,
        };
        let none_err = match build_transport_from_input(&none_input, None, &http) {
            Ok(_) => panic!("expected build_transport_from_input to reject None provider"),
            Err(err) => err,
        };
        assert_eq!(none_err.code_str(), "cloudSyncInvalidConfig");
        assert!(none_err.to_string().contains("no sync provider selected"));
        let status = save_config(&db, none_input).await.unwrap();
        assert_eq!(status.provider, CloudSyncProvider::None);

        // WebDAV password falls back to existing_password when omitted or empty.
        let webdav_no_pass = CloudSyncConfigInput {
            provider: CloudSyncProvider::Webdav,
            folder_path: None,
            webdav_url: Some(" https://dav.example.com/papr ".to_string()),
            webdav_username: Some(" alice ".to_string()),
            webdav_password: Some(String::new()),
            allow_insecure_http: false,
        };
        let missing_pass_err = match build_transport_from_input(&webdav_no_pass, None, &http) {
            Ok(_) => panic!("expected missing WebDAV password to fail"),
            Err(err) => err,
        };
        assert_eq!(missing_pass_err.code_str(), "cloudSyncInvalidConfig");
        assert!(missing_pass_err
            .to_string()
            .contains("WebDAV password is required"));
        assert!(build_transport_from_input(&webdav_no_pass, Some("saved-pass"), &http).is_ok());
    }

    fn highlight_record(created_at: &str, updated_at: &str) -> HighlightSyncRecord {
        HighlightSyncRecord {
            sync_key: "k".into(),
            feed_url: "https://example.com/feed".into(),
            article_key: "https://example.com/a".into(),
            article_url: None,
            guid: None,
            quote: "quote".into(),
            prefix: String::new(),
            suffix: String::new(),
            text_offset: 0,
            color: "yellow".into(),
            note: String::new(),
            created_at: created_at.into(),
            updated_at: updated_at.into(),
            deleted: false,
        }
    }

    /// `highlights.created_at` is ordered on its raw column so the v46 index can
    /// serve the sort, which only works when every row stores one format. The
    /// cloud-sync import used to store `updated_at` (RFC 3339 with a `T` and
    /// milliseconds) whenever the incoming `created_at` was empty, and `T`
    /// (0x54) sorts after a space (0x20) under byte comparison.
    #[test]
    fn normalise_highlight_created_at_uses_one_space_separated_format() {
        let rec = highlight_record("2024-01-15T08:30:12.456Z", "2024-01-16T00:00:00.000Z");
        assert_eq!(normalise_highlight_created_at(&rec), "2024-01-15 08:30:12");

        // An empty `created_at` falls back to `updated_at`, which must still be
        // normalised instead of leaking the RFC 3339 shape.
        let rec = highlight_record("", "2024-01-16T09:00:00.000Z");
        assert_eq!(normalise_highlight_created_at(&rec), "2024-01-16 09:00:00");

        // Already-canonical values pass through untouched.
        let rec = highlight_record("2024-01-15 10:30:00", "2024-01-16T00:00:00.000Z");
        assert_eq!(normalise_highlight_created_at(&rec), "2024-01-15 10:30:00");

        // Unparseable values never leak a foreign format into the column.
        let rec = highlight_record("not-a-date", "2024-01-16T00:00:00.000Z");
        let out = normalise_highlight_created_at(&rec);
        assert_eq!(out.len(), 19, "fallback must be canonical: {out}");
        assert_eq!(out.as_bytes()[10], b' ');
    }

    #[tokio::test]
    async fn nested_folders_sync_duplicate_siblings_move_and_tombstone_promotion() {
        let tmp = TempDir::new().unwrap();
        let transport = LocalFolderTransport::new(tmp.path().join("sync")).unwrap();

        let dev_a = open_test_pool(&tmp, "a.db");
        let dev_b = open_test_pool(&tmp, "b.db");

        // Device A creates Work/News/Zebra/Leaf and Personal/News with feeds in each.
        // Using "Zebra" (sorts after "News") plus grandchild "Leaf" ensures
        // delete_folder refreshes both promoted grandchild keys and feed timestamps.
        let (work_id, work_news_id, zebra_id, personal_id, personal_news_id) = dev_a
            .write_mut(|conn| -> AppResult<(i64, i64, i64, i64, i64)> {
                let work = db::create_folder_with_parent(conn, "Work", None)?;
                let work_news = db::create_folder_with_parent(conn, "News", Some(work))?;
                let zebra = db::create_folder_with_parent(conn, "Zebra", Some(work_news))?;
                let leaf = db::create_folder_with_parent(conn, "Leaf", Some(zebra))?;
                let personal = db::create_folder_with_parent(conn, "Personal", None)?;
                let personal_news = db::create_folder_with_parent(conn, "News", Some(personal))?;
                db::insert_feed(
                    conn,
                    "https://work-news.example/rss",
                    None,
                    "Work News",
                    None,
                    crate::models::SourceType::Rss,
                    Some(work_news),
                )?;
                db::insert_feed(
                    conn,
                    "https://personal-news.example/rss",
                    None,
                    "Personal News",
                    None,
                    crate::models::SourceType::Rss,
                    Some(personal_news),
                )?;
                db::insert_feed(
                    conn,
                    "https://zebra.example/rss",
                    None,
                    "Zebra Feed",
                    None,
                    crate::models::SourceType::Rss,
                    Some(zebra),
                )?;
                db::insert_feed(
                    conn,
                    "https://leaf.example/rss",
                    None,
                    "Leaf Feed",
                    None,
                    crate::models::SourceType::Rss,
                    Some(leaf),
                )?;
                Ok((work, work_news, zebra, personal, personal_news))
            })
            .await
            .unwrap();
        assert_ne!(work_news_id, personal_news_id);

        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();

        // Device B must have both distinct "News" folders and feeds in their exact paths.
        dev_b
            .read(|conn| -> AppResult<()> {
                let paths = db::folder_paths_map(conn)?;
                let by_url: HashMap<String, Vec<String>> = db::list_feeds(conn)?
                    .into_iter()
                    .map(|f| {
                        let p = f
                            .folder_id
                            .and_then(|fid| paths.get(&fid).cloned())
                            .unwrap_or_default();
                        (f.feed_url, p)
                    })
                    .collect();
                assert_eq!(
                    by_url.get("https://work-news.example/rss").unwrap(),
                    &vec!["Work", "News"]
                );
                assert_eq!(
                    by_url.get("https://personal-news.example/rss").unwrap(),
                    &vec!["Personal", "News"]
                );
                assert_eq!(
                    by_url.get("https://zebra.example/rss").unwrap(),
                    &vec!["Work", "News", "Zebra"]
                );
                assert_eq!(
                    by_url.get("https://leaf.example/rss").unwrap(),
                    &vec!["Work", "News", "Zebra", "Leaf"]
                );
                Ok(())
            })
            .await
            .unwrap();

        // Wait so subsequent mutations have strictly newer timestamps.
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;

        // Device A deletes Work/News -> promotes Zebra/Leaf to Work/Zebra/Leaf,
        // preserves Personal/News, and updates feeds in both Zebra and Leaf.
        dev_a
            .write_mut(move |conn| -> AppResult<()> {
                db::delete_folder(conn, work_news_id)?;
                Ok(())
            })
            .await
            .unwrap();

        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();

        dev_b
            .read(|conn| -> AppResult<()> {
                let paths = db::folder_paths_map(conn)?;
                let all_paths: Vec<Vec<String>> = paths.values().cloned().collect();
                assert!(all_paths.contains(&vec!["Work".to_string()]));
                assert!(all_paths.contains(&vec!["Work".to_string(), "Zebra".to_string()]));
                assert!(all_paths.contains(&vec![
                    "Work".to_string(),
                    "Zebra".to_string(),
                    "Leaf".to_string()
                ]));
                assert!(all_paths.contains(&vec!["Personal".to_string(), "News".to_string()]));
                assert!(!all_paths.contains(&vec!["Work".to_string(), "News".to_string()]));
                let feeds = db::list_feeds(conn)?;
                let path_of = |url: &str| {
                    feeds
                        .iter()
                        .find(|f| f.feed_url == url)
                        .unwrap()
                        .folder_id
                        .and_then(|fid| paths.get(&fid))
                        .cloned()
                };
                assert_eq!(
                    path_of("https://personal-news.example/rss"),
                    Some(vec!["Personal".to_string(), "News".to_string()])
                );
                assert_eq!(
                    path_of("https://zebra.example/rss"),
                    Some(vec!["Work".to_string(), "Zebra".to_string()])
                );
                assert_eq!(
                    path_of("https://leaf.example/rss"),
                    Some(vec![
                        "Work".to_string(),
                        "Zebra".to_string(),
                        "Leaf".to_string()
                    ])
                );
                Ok(())
            })
            .await
            .unwrap();

        tokio::time::sleep(std::time::Duration::from_millis(10)).await;

        // Device A moves Work/Zebra under Personal -> Personal/Zebra/Leaf.
        dev_a
            .write_mut(move |conn| -> AppResult<()> {
                let _ = work_id;
                db::move_folder(conn, zebra_id, Some(personal_id))?;
                Ok(())
            })
            .await
            .unwrap();

        sync_with_transport(&dev_a, &transport).await.unwrap();
        sync_with_transport(&dev_b, &transport).await.unwrap();

        dev_b
            .read(|conn| -> AppResult<()> {
                let paths = db::folder_paths_map(conn)?;
                let all_paths: Vec<Vec<String>> = paths.values().cloned().collect();
                assert!(all_paths.contains(&vec!["Personal".to_string(), "Zebra".to_string()]));
                assert!(all_paths.contains(&vec![
                    "Personal".to_string(),
                    "Zebra".to_string(),
                    "Leaf".to_string()
                ]));
                assert!(!all_paths.contains(&vec!["Work".to_string(), "Zebra".to_string()]));
                let feeds = db::list_feeds(conn)?;
                let path_of = |url: &str| {
                    feeds
                        .iter()
                        .find(|f| f.feed_url == url)
                        .unwrap()
                        .folder_id
                        .and_then(|fid| paths.get(&fid))
                        .cloned()
                };
                assert_eq!(
                    path_of("https://zebra.example/rss"),
                    Some(vec!["Personal".to_string(), "Zebra".to_string()])
                );
                assert_eq!(
                    path_of("https://leaf.example/rss"),
                    Some(vec![
                        "Personal".to_string(),
                        "Zebra".to_string(),
                        "Leaf".to_string()
                    ])
                );
                Ok(())
            })
            .await
            .unwrap();
    }

    #[test]
    fn legacy_flat_subscription_payload_deserializes_and_resolves_path() {
        let folder_json = r#"{"kind":"folder","name":"Tech","position":1,"updatedAt":"2026-01-01T00:00:00.000Z"}"#;
        let feed_json = r#"{"kind":"feed","feedUrl":"https://legacy.example/rss","title":"Legacy","folderName":"Tech","updatedAt":"2026-01-01T00:00:00.000Z"}"#;
        let SubscriptionRecord::Folder(folder) = serde_json::from_str(folder_json).unwrap() else {
            panic!("expected folder record");
        };
        assert!(folder.path.is_none());
        assert_eq!(folder.effective_path(), vec!["Tech"]);
        assert_eq!(folder.sync_key(), "Tech");

        let SubscriptionRecord::Feed(feed) = serde_json::from_str(feed_json).unwrap() else {
            panic!("expected feed record");
        };
        assert!(feed.folder_path.is_none());
        assert_eq!(feed.effective_folder_path(), Some(vec!["Tech".to_string()]));
    }

    #[tokio::test]
    async fn local_document_and_web_clip_data_never_cross_cloud_sync_boundary() {
        let dir = TempDir::new().unwrap();
        let sync_dir = dir.path().join("sync");
        let db = open_test_pool(&dir, "local_boundary.db");

        // Seed a normal RSS feed + article alongside local_document and web_clip
        // virtual feeds, with read/starred/read_later states, highlights/notes,
        // tags, and deletions (tombstones).
        let (_, rss_art) = seed_basic_article(
            &db,
            "https://public.example/rss",
            "rss-1",
            "https://public.example/posts/1",
        )
        .await;
        db.write_mut(move |conn| -> AppResult<()> {
            conn.execute(
                "UPDATE articles SET is_read = 1, is_starred = 1 WHERE id = ?1",
                params![rss_art],
            )?;

            let local_feed = db::ensure_local_library_feed(conn, None, "Local Library")?;
            let (local_art, _) = db::upsert_local_document_article(
                conn,
                local_feed,
                &crate::ingestion::local_doc::ParsedLocalDoc {
                    guid: "local-doc:/Users/alice/Private/secret.pdf".into(),
                    file_url: "file:///Users/alice/Private/secret.pdf".into(),
                    canonical_path: "/Users/alice/Private/secret.pdf".into(),
                    content_hash: "deadbeef".into(),
                    title: "Private Secret PDF".into(),
                    author: None,
                    content_html: "<p>Top secret local content</p>".into(),
                    body_text: "Top secret local content".into(),
                    is_scanned_pdf: false,
                },
            )?;
            conn.execute(
                "UPDATE articles SET is_read = 1, is_starred = 1, read_later = 1 WHERE id = ?1",
                params![local_art],
            )?;

            let clip_feed = db::ensure_web_clip_feed(conn, "Saved Web Pages")?;
            let (clip_art, _) = db::upsert_web_clip_article(
                conn,
                clip_feed,
                "https://clipped.example/private-note",
                &crate::extraction::ClippedPage {
                    title: "Clipped Page".into(),
                    byline: None,
                    content_html: "<p>Clipped body</p>".into(),
                    body_text: "Clipped body".into(),
                    lead_image: None,
                    is_fallback_bookmark: false,
                },
            )?;
            conn.execute(
                "UPDATE articles SET is_read = 1, is_starred = 1, read_later = 1 WHERE id = ?1",
                params![clip_art],
            )?;

            // Add highlights/notes to RSS, local_document, and web_clip articles.
            conn.execute(
                "INSERT INTO highlights(article_id, quote, prefix, suffix, text_offset, color, note)
                 VALUES (?1, 'public quote', '', '', 0, 'yellow', 'public note'),
                        (?2, 'secret local quote', '', '', 5, 'blue', 'private local note'),
                        (?3, 'secret clip quote', '', '', 2, 'green', 'private clip note')",
                params![rss_art, local_art, clip_art],
            )?;
            // Insert and delete a local highlight to trigger a tombstone row too.
            conn.execute(
                "INSERT INTO highlights(article_id, quote, prefix, suffix, text_offset, color, note)
                 VALUES (?1, 'deleted secret quote', '', '', 9, 'yellow', '')",
                params![local_art],
            )?;
            let deleted_hl_id = conn.last_insert_rowid();
            conn.execute("DELETE FROM highlights WHERE id = ?1", params![deleted_hl_id])?;

            // Add tag associations to all 3 articles + delete one on local_art to trigger tombstone.
            conn.execute(
                "INSERT INTO tags(name, color, position) VALUES ('Research', 'clay', 0), ('Temp', 'clay', 1)",
                [],
            )?;
            let research_tag: i64 = conn.query_row(
                "SELECT id FROM tags WHERE name = 'Research'",
                [],
                |r| r.get(0),
            )?;
            let temp_tag: i64 =
                conn.query_row("SELECT id FROM tags WHERE name = 'Temp'", [], |r| r.get(0))?;
            conn.execute(
                "INSERT INTO article_tags(article_id, tag_id) VALUES (?1, ?4), (?2, ?4), (?3, ?4), (?2, ?5)",
                params![rss_art, local_art, clip_art, research_tag, temp_tag],
            )?;
            conn.execute(
                "DELETE FROM article_tags WHERE article_id = ?1 AND tag_id = ?2",
                params![local_art, temp_tag],
            )?;

            Ok(())
        })
        .await
        .unwrap();

        let transport = LocalFolderTransport::new(sync_dir.clone()).unwrap();
        sync_with_transport(&db, &transport).await.unwrap();

        // Inspect exported snapshot directly and every synced JSONL file on disk.
        let snap = db.read(export_local_snapshot).await.unwrap();

        // Subscriptions: only Public RSS feed, never local_document or web_clip.
        let feed_urls: Vec<&str> = snap
            .subscriptions
            .iter()
            .filter_map(|r| match r {
                SubscriptionRecord::Feed(f) => Some(f.feed_url.as_str()),
                SubscriptionRecord::Folder(_) => None,
            })
            .collect();
        assert_eq!(feed_urls, vec!["https://public.example/rss"]);

        // Article state: only Public RSS article.
        assert_eq!(snap.article_state.len(), 1);
        assert_eq!(snap.article_state[0].feed_url, "https://public.example/rss");

        // Highlights: only Public RSS highlight (no live local/clip highlights or tombstones).
        assert_eq!(snap.highlights.len(), 1);
        assert_eq!(snap.highlights[0].quote, "public quote");

        // Article tags: only Public RSS article tag (no local/clip tags or tombstones).
        let article_tags: Vec<&ArticleTagSyncRecord> = snap
            .tags
            .iter()
            .filter_map(|r| match r {
                TagDomainRecord::ArticleTag(at) => Some(at),
                TagDomainRecord::Tag(_) => None,
            })
            .collect();
        assert_eq!(article_tags.len(), 1);
        assert_eq!(article_tags[0].feed_url, "https://public.example/rss");

        // Verify the v54 triggers never recorded cloud_sync_entity_meta or
        // cloud_sync_tombstones for local_document or web_clip entities.
        let leaked_meta_or_tombstones: i64 = db
            .read(|conn| -> AppResult<i64> {
                let meta: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM cloud_sync_entity_meta
                      WHERE sync_key LIKE 'papr-internal://%' OR sync_key LIKE '%file://%'",
                    [],
                    |r| r.get(0),
                )?;
                let tombs: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM cloud_sync_tombstones
                      WHERE record_key LIKE 'papr-internal://%' OR record_key LIKE '%file://%'",
                    [],
                    |r| r.get(0),
                )?;
                Ok(meta + tombs)
            })
            .await
            .unwrap();
        assert_eq!(
            leaked_meta_or_tombstones, 0,
            "v54 triggers must not write entity_meta or tombstones for local_document/web_clip"
        );

        // Verify none of the written sync files contain file:// paths, internal feed URLs, or secret quotes.
        for domain in ALL_DOMAINS {
            let path = sync_dir.join(domain_rel_path(domain));
            if let Ok(raw) = std::fs::read_to_string(&path) {
                assert!(
                    !raw.contains("file://"),
                    "domain {domain} leaked file:// path: {raw}"
                );
                assert!(
                    !raw.contains(db::LOCAL_LIBRARY_FEED_URL),
                    "domain {domain} leaked local library feed URL: {raw}"
                );
                assert!(
                    !raw.contains(db::WEB_CLIP_FEED_URL),
                    "domain {domain} leaked web clip feed URL: {raw}"
                );
                assert!(
                    !raw.contains("secret local quote")
                        && !raw.contains("deleted secret quote")
                        && !raw.contains("secret clip quote"),
                    "domain {domain} leaked local/clip highlight content: {raw}"
                );
            }
        }
    }

    #[tokio::test]
    async fn cloud_sync_roundtrips_feed_view_mode() {
        let dir = TempDir::new().unwrap();
        let sync_dir = dir.path().join("sync");
        let db_a = open_test_pool(&dir, "view-mode-a.db");
        let db_b = open_test_pool(&dir, "view-mode-b.db");

        let (feed_a, _) = seed_basic_article(
            &db_a,
            "https://visual.example/rss",
            "g1",
            "https://visual.example/1",
        )
        .await;
        db_a.write(move |conn| db::set_feed_view_mode(conn, feed_a, Some("gallery")))
            .await
            .unwrap();

        let transport = LocalFolderTransport::new(sync_dir).unwrap();
        sync_with_transport(&db_a, &transport).await.unwrap();
        sync_with_transport(&db_b, &transport).await.unwrap();

        let synced_mode: Option<String> = db_b
            .read(|conn| -> AppResult<Option<String>> {
                Ok(conn.query_row(
                    "SELECT view_mode FROM feeds WHERE feed_url = 'https://visual.example/rss'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(synced_mode.as_deref(), Some("gallery"));
    }
}
