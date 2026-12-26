//! Versioned JSONL domain records and top-level manifest for serverless sync.
//!
//! Only portable user state is serialized here:
//! - `subscriptions` (`folders`, `feeds` — never `newsletter_sources` or `ai_dedup`)
//! - `article_state` (`is_read`, `is_starred`, `read_later` with LWW timestamps — never HTML bodies, FTS5, or embeddings)
//! - `highlights`
//! - `tags` (`tags`, `article_tags`)
//! - `rules` (`rules` including `conditions`, `rewrites`, `expires_at`, `action_config`)

use crate::cloud_sync::transport::sha256_hex;
use crate::error::{AppError, AppResult};
use crate::models::{RuleActionConfig, RuleCondition, RuleRewrite};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: u32 = 1;
pub const MANIFEST_REL_PATH: &str = "v1/manifest.json";
pub const DOMAIN_DIR: &str = "v1";

pub const DOMAIN_SUBSCRIPTIONS: &str = "subscriptions";
pub const DOMAIN_ARTICLE_STATE: &str = "article_state";
pub const DOMAIN_HIGHLIGHTS: &str = "highlights";
pub const DOMAIN_TAGS: &str = "tags";
pub const DOMAIN_RULES: &str = "rules";

pub const ALL_DOMAINS: &[&str] = &[
    DOMAIN_SUBSCRIPTIONS,
    DOMAIN_ARTICLE_STATE,
    DOMAIN_HIGHLIGHTS,
    DOMAIN_TAGS,
    DOMAIN_RULES,
];

pub fn domain_rel_path(domain: &str) -> String {
    format!("{DOMAIN_DIR}/{domain}.jsonl")
}

/// Top-level manifest stored at `v1/manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncManifest {
    pub version: u32,
    pub device_id: String,
    pub updated_at: String,
    pub domains: BTreeMap<String, DomainDigest>,
}

/// Per-domain integrity & freshness metadata in [`SyncManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainDigest {
    pub sha256: String,
    pub updated_at: String,
    pub record_count: usize,
}

// ─────────────────────────── Domain 1: Subscriptions ───────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum SubscriptionRecord {
    Folder(FolderSyncRecord),
    Feed(FeedSyncRecord),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncRecord {
    pub name: String,
    /// Optional full hierarchical path from outermost ancestor to this folder
    /// (inclusive). `None` represents a top-level folder or a legacy flat record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<Vec<String>>,
    #[serde(default)]
    pub position: i64,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

impl FolderSyncRecord {
    /// Full hierarchical folder path (falling back to `[name]` for legacy flat records).
    pub fn effective_path(&self) -> Vec<String> {
        match &self.path {
            Some(p) if !p.is_empty() => p.clone(),
            _ => vec![self.name.clone()],
        }
    }

    /// Canonical sync key (`"Tech"` for top-level, `"Work\x1fNews"` for nested).
    pub fn sync_key(&self) -> String {
        crate::db::folder_path_key(&self.effective_path())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedSyncRecord {
    pub feed_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_url: Option<String>,
    pub title: String,
    #[serde(default)]
    pub custom_title: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_name: Option<String>,
    /// Optional full hierarchical folder path for nested folder disambiguation.
    /// `None` represents an ungrouped/top-level feed or a legacy flat record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<Vec<String>>,
    #[serde(default = "default_source_type")]
    pub source_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_interval_min: Option<i64>,
    #[serde(default)]
    pub auto_translate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_mode: Option<String>,
    #[serde(default)]
    pub position: i64,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

impl FeedSyncRecord {
    /// Full hierarchical folder path (falling back to `[folder_name]` for legacy flat records).
    pub fn effective_folder_path(&self) -> Option<Vec<String>> {
        if let Some(p) = &self.folder_path {
            if !p.is_empty() {
                return Some(p.clone());
            }
        }
        self.folder_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|n| vec![n.to_string()])
    }
}

fn default_source_type() -> String {
    "rss".to_string()
}

// ─────────────────────────── Domain 2: Article State ───────────────────────────

/// Portable read/starred/read-later state for an article, keyed by
/// `(feed_url, article_key)` where `article_key` is canonical URL or GUID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleStateRecord {
    pub feed_url: String,
    /// Canonical article URL when available, otherwise article GUID.
    pub article_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub article_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guid: Option<String>,
    pub is_read: bool,
    pub is_read_at: String,
    pub is_starred: bool,
    pub is_starred_at: String,
    pub read_later: bool,
    pub read_later_at: String,
}

impl ArticleStateRecord {
    pub fn composite_key(&self) -> (String, String) {
        (self.feed_url.clone(), self.article_key.clone())
    }
}

// ─────────────────────────── Domain 3: Highlights ───────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightSyncRecord {
    /// Deterministic key: `feed_url \x1f article_key \x1f text_offset \x1f quote`.
    pub sync_key: String,
    pub feed_url: String,
    pub article_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub article_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guid: Option<String>,
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub text_offset: i64,
    #[serde(default = "default_highlight_color")]
    pub color: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

fn default_highlight_color() -> String {
    "yellow".to_string()
}

// ─────────────────────────── Domain 4: Tags ───────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TagDomainRecord {
    Tag(TagSyncRecord),
    ArticleTag(ArticleTagSyncRecord),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSyncRecord {
    pub name: String,
    #[serde(default = "default_tag_color")]
    pub color: String,
    #[serde(default)]
    pub position: i64,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

fn default_tag_color() -> String {
    "clay".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleTagSyncRecord {
    /// Deterministic key: `feed_url \x1f article_key \x1f tag_name`.
    pub sync_key: String,
    pub feed_url: String,
    pub article_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub article_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guid: Option<String>,
    pub tag_name: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

// ─────────────────────────── Domain 5: Rules ───────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSyncRecord {
    pub sync_key: String,
    pub name: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed_url: Option<String>,
    #[serde(default)]
    pub conditions: Vec<Vec<RuleConditionSync>>,
    pub action: String,
    #[serde(default)]
    pub rewrites: Vec<RuleRewrite>,
    #[serde(default)]
    pub position: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_config: Option<RuleActionConfig>,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
}

/// Mirror of [`RuleCondition`] deriving `PartialEq, Eq` for deterministic diffing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleConditionSync {
    pub field: String,
    pub operator: String,
    pub value: String,
}

impl From<&RuleCondition> for RuleConditionSync {
    fn from(c: &RuleCondition) -> Self {
        Self {
            field: c.field.clone(),
            operator: c.operator.clone(),
            value: c.value.clone(),
        }
    }
}

impl From<&RuleConditionSync> for RuleCondition {
    fn from(c: &RuleConditionSync) -> Self {
        Self {
            field: c.field.clone(),
            operator: c.operator.clone(),
            value: c.value.clone(),
        }
    }
}

// ─────────────────────────── JSONL Helpers ───────────────────────────

/// Canonical key separator matching SQLite's `char(31)` (ASCII Unit Separator).
pub const KEY_SEP: char = '\x1f';

pub fn canonical_article_key(url: Option<&str>, guid: &str) -> String {
    match url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => u.to_string(),
        None => guid.to_string(),
    }
}

pub fn highlight_sync_key(
    feed_url: &str,
    article_key: &str,
    text_offset: i64,
    quote: &str,
) -> String {
    format!("{feed_url}{KEY_SEP}{article_key}{KEY_SEP}{text_offset}{KEY_SEP}{quote}")
}

pub fn article_tag_sync_key(feed_url: &str, article_key: &str, tag_name: &str) -> String {
    format!("{feed_url}{KEY_SEP}{article_key}{KEY_SEP}{tag_name}")
}

/// Serialize a sorted slice of records to canonical JSONL bytes and compute its SHA-256.
pub fn encode_jsonl<T: Serialize>(records: &[T]) -> AppResult<(Vec<u8>, String)> {
    let mut out = Vec::new();
    for rec in records {
        let line = serde_json::to_string(rec)
            .map_err(|e| AppError::other(format!("sync jsonl encode failed: {e}")))?;
        out.extend_from_slice(line.as_bytes());
        out.push(b'\n');
    }
    let hash = sha256_hex(&out);
    Ok((out, hash))
}

/// Parse JSONL bytes into records, skipping empty/whitespace-only lines.
pub fn decode_jsonl<T: DeserializeOwned>(bytes: &[u8]) -> AppResult<Vec<T>> {
    let text = std::str::from_utf8(bytes)
        .map_err(|e| AppError::coded_detail("cloudSyncCorruptPayload", e.to_string()))?;
    let mut out = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: T = serde_json::from_str(trimmed).map_err(|e| {
            AppError::coded_detail("cloudSyncCorruptPayload", format!("line {}: {e}", idx + 1))
        })?;
        out.push(rec);
    }
    Ok(out)
}
