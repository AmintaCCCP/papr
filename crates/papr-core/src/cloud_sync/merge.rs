//! Deterministic CRDT/LWW + tombstone merge functions for every sync domain.
//!
//! - Scalar flags (`is_read`, `is_starred`, `read_later`, feed titles/metadata)
//!   resolve by Last-Write-Wins (RFC 3339 millisecond timestamps, with a
//!   deterministic tie-breaker so identical timestamps converge identically on
//!   every device).
//! - Collection items (`folders`, `feeds`, `tags`, `article_tags`, `highlights`,
//!   `rules`) resolve by set-union keyed by stable identifier, with `deleted`
//!   tombstones overriding older live entries so deletions propagate instead of
//!   resurrecting.

use crate::cloud_sync::model::{
    ArticleStateRecord, ArticleTagSyncRecord, FeedSyncRecord, FolderSyncRecord,
    HighlightSyncRecord, RuleSyncRecord, SubscriptionRecord, TagDomainRecord, TagSyncRecord,
};
use std::cmp::Ordering;
use std::collections::BTreeMap;

/// Compare two RFC 3339 / SQLite timestamps. Empty timestamps sort oldest.
fn cmp_ts(a: &str, b: &str) -> Ordering {
    a.cmp(b)
}

/// Merge a single LWW boolean flag with deterministic tie-breaking (`true` wins
/// on exact timestamp tie so neither device silently drops a read/star action).
fn merge_lww_bool(a_val: bool, a_ts: &str, b_val: bool, b_ts: &str) -> (bool, String) {
    match cmp_ts(a_ts, b_ts) {
        Ordering::Greater => (a_val, a_ts.to_string()),
        Ordering::Less => (b_val, b_ts.to_string()),
        Ordering::Equal => (a_val || b_val, a_ts.to_string()),
    }
}

/// Pick the newer of two tombstoned records (`updated_at` wins; on exact
/// timestamp tie, `deleted == true` wins deterministically, and otherwise the
/// canonical JSON ordering decides so both devices converge to the same record
/// regardless of which side is local).
fn pick_newer<T>(a: T, b: T, ts: impl Fn(&T) -> &str, deleted: impl Fn(&T) -> bool) -> T
where
    T: serde::Serialize,
{
    match cmp_ts(ts(&a), ts(&b)) {
        Ordering::Greater => a,
        Ordering::Less => b,
        Ordering::Equal => {
            if deleted(&b) != deleted(&a) {
                if deleted(&b) {
                    b
                } else {
                    a
                }
            } else {
                let a_json = serde_json::to_string(&a).unwrap_or_default();
                let b_json = serde_json::to_string(&b).unwrap_or_default();
                if a_json < b_json {
                    b
                } else {
                    a
                }
            }
        }
    }
}

/// Merge `subscriptions` domain (`folders` + `feeds`) in deterministic sorted order.
pub fn merge_subscriptions(
    local: Vec<SubscriptionRecord>,
    remote: Vec<SubscriptionRecord>,
) -> Vec<SubscriptionRecord> {
    let mut folders: BTreeMap<String, FolderSyncRecord> = BTreeMap::new();
    let mut feeds: BTreeMap<String, FeedSyncRecord> = BTreeMap::new();

    for rec in local.into_iter().chain(remote) {
        match rec {
            SubscriptionRecord::Folder(f) => {
                let key = f.name.clone();
                if let Some(existing) = folders.remove(&key) {
                    folders.insert(
                        key,
                        pick_newer(existing, f, |r| &r.updated_at, |r| r.deleted),
                    );
                } else {
                    folders.insert(key, f);
                }
            }
            SubscriptionRecord::Feed(f) => {
                let key = f.feed_url.clone();
                if let Some(existing) = feeds.remove(&key) {
                    feeds.insert(
                        key,
                        pick_newer(existing, f, |r| &r.updated_at, |r| r.deleted),
                    );
                } else {
                    feeds.insert(key, f);
                }
            }
        }
    }

    let mut out = Vec::with_capacity(folders.len() + feeds.len());
    for (_, f) in folders {
        out.push(SubscriptionRecord::Folder(f));
    }
    for (_, f) in feeds {
        out.push(SubscriptionRecord::Feed(f));
    }
    out
}

/// Deterministically pick one of two optional identity fields so equal-key
/// records merge to the same value regardless of argument order.
fn pick_opt(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(std::cmp::max(x, y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

/// Merge `article_state` domain by `(feed_url, article_key)` with independent
/// per-flag LWW timestamps.
pub fn merge_article_states(
    local: Vec<ArticleStateRecord>,
    remote: Vec<ArticleStateRecord>,
) -> Vec<ArticleStateRecord> {
    let mut map: BTreeMap<(String, String), ArticleStateRecord> = BTreeMap::new();
    for rec in local.into_iter().chain(remote) {
        let key = rec.composite_key();
        if let Some(existing) = map.remove(&key) {
            let (is_read, is_read_at) = merge_lww_bool(
                existing.is_read,
                &existing.is_read_at,
                rec.is_read,
                &rec.is_read_at,
            );
            let (is_starred, is_starred_at) = merge_lww_bool(
                existing.is_starred,
                &existing.is_starred_at,
                rec.is_starred,
                &rec.is_starred_at,
            );
            let (read_later, read_later_at) = merge_lww_bool(
                existing.read_later,
                &existing.read_later_at,
                rec.read_later,
                &rec.read_later_at,
            );
            map.insert(
                key,
                ArticleStateRecord {
                    feed_url: existing.feed_url,
                    article_key: existing.article_key,
                    article_url: pick_opt(existing.article_url, rec.article_url),
                    guid: pick_opt(existing.guid, rec.guid),
                    is_read,
                    is_read_at,
                    is_starred,
                    is_starred_at,
                    read_later,
                    read_later_at,
                },
            );
        } else {
            map.insert(key, rec);
        }
    }
    map.into_values().collect()
}

/// Merge `highlights` domain by `sync_key` (set-union with deletion tombstones).
pub fn merge_highlights(
    local: Vec<HighlightSyncRecord>,
    remote: Vec<HighlightSyncRecord>,
) -> Vec<HighlightSyncRecord> {
    let mut map: BTreeMap<String, HighlightSyncRecord> = BTreeMap::new();
    for rec in local.into_iter().chain(remote) {
        let key = rec.sync_key.clone();
        if let Some(existing) = map.remove(&key) {
            map.insert(
                key,
                pick_newer(existing, rec, |r| &r.updated_at, |r| r.deleted),
            );
        } else {
            map.insert(key, rec);
        }
    }
    map.into_values().collect()
}

/// Merge `tags` domain (`tags` + `article_tags`) by set-union with deletion tombstones.
pub fn merge_tags(
    local: Vec<TagDomainRecord>,
    remote: Vec<TagDomainRecord>,
) -> Vec<TagDomainRecord> {
    let mut tags: BTreeMap<String, TagSyncRecord> = BTreeMap::new();
    let mut article_tags: BTreeMap<String, ArticleTagSyncRecord> = BTreeMap::new();

    for rec in local.into_iter().chain(remote) {
        match rec {
            TagDomainRecord::Tag(t) => {
                let key = t.name.clone();
                if let Some(existing) = tags.remove(&key) {
                    tags.insert(
                        key,
                        pick_newer(existing, t, |r| &r.updated_at, |r| r.deleted),
                    );
                } else {
                    tags.insert(key, t);
                }
            }
            TagDomainRecord::ArticleTag(at) => {
                let key = at.sync_key.clone();
                if let Some(existing) = article_tags.remove(&key) {
                    article_tags.insert(
                        key,
                        pick_newer(existing, at, |r| &r.updated_at, |r| r.deleted),
                    );
                } else {
                    article_tags.insert(key, at);
                }
            }
        }
    }

    let mut out = Vec::with_capacity(tags.len() + article_tags.len());
    for (_, t) in tags {
        out.push(TagDomainRecord::Tag(t));
    }
    for (_, at) in article_tags {
        out.push(TagDomainRecord::ArticleTag(at));
    }
    out
}

/// Merge `rules` domain by `sync_key` (set-union with deletion tombstones).
pub fn merge_rules(local: Vec<RuleSyncRecord>, remote: Vec<RuleSyncRecord>) -> Vec<RuleSyncRecord> {
    let mut map: BTreeMap<String, RuleSyncRecord> = BTreeMap::new();
    for rec in local.into_iter().chain(remote) {
        let key = rec.sync_key.clone();
        if let Some(existing) = map.remove(&key) {
            map.insert(
                key,
                pick_newer(existing, rec, |r| &r.updated_at, |r| r.deleted),
            );
        } else {
            map.insert(key, rec);
        }
    }
    map.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(pos: i64, ts: &str, deleted: bool) -> SubscriptionRecord {
        SubscriptionRecord::Folder(FolderSyncRecord {
            name: "Tech".to_string(),
            position: pos,
            updated_at: ts.to_string(),
            deleted,
        })
    }

    #[test]
    fn equal_timestamp_tie_breaks_are_order_independent() {
        let a = folder(1, "2026-01-01T00:00:00.000Z", false);
        let b = folder(2, "2026-01-01T00:00:00.000Z", false);
        assert_eq!(
            merge_subscriptions(vec![a.clone()], vec![b.clone()]),
            merge_subscriptions(vec![b.clone()], vec![a.clone()])
        );

        let live = folder(1, "2026-01-01T00:00:00.000Z", false);
        let tomb = folder(1, "2026-01-01T00:00:00.000Z", true);
        let lr = merge_subscriptions(vec![live.clone()], vec![tomb.clone()]);
        let rl = merge_subscriptions(vec![tomb], vec![live]);
        assert_eq!(lr, rl);
        assert!(matches!(
            lr.first(),
            Some(SubscriptionRecord::Folder(f)) if f.deleted
        ));
    }

    #[test]
    fn article_state_ties_converge_symmetrically() {
        let base = |read: bool, url: &str| ArticleStateRecord {
            feed_url: "https://feed.example/rss".to_string(),
            article_key: "https://site.example/a".to_string(),
            article_url: Some(url.to_string()),
            guid: Some("guid-1".to_string()),
            is_read: read,
            is_read_at: if read {
                "2026-01-01T00:00:00.000Z".to_string()
            } else {
                String::new()
            },
            is_starred: false,
            is_starred_at: String::new(),
            read_later: false,
            read_later_at: String::new(),
        };
        let a = base(true, "https://site.example/a");
        let b = base(false, "https://site.example/alt");
        assert_eq!(
            merge_article_states(vec![a.clone()], vec![b.clone()]),
            merge_article_states(vec![b], vec![a])
        );
    }
}
