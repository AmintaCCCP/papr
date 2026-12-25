//! Zero-LLM local trend & candidate topic discovery.
//!
//! Operates 100% locally on SQLite data (`articles`, `article_embeddings`,
//! `article_ai_tags`, `topic_articles`) with **zero external API or LLM calls**
//! and never writes to `ai_usage_logs`.
//!
//! Pipeline:
//! 1. Scan recent unmatched articles (default 14-day window) not in `topic_articles`.
//! 2. Filter broad library-wide tags using the same document-frequency rule as
//!    `topics.rs` (`BROAD_TAG_DF = 0.10`, `BROAD_TAG_MIN_COUNT = 5`).
//! 3. When local embeddings exist for the active model, cluster unmatched
//!    articles by cosine similarity corroborated by non-broad AI tags and compute
//!    a normalized cluster centroid blob. Otherwise fall back to cross-feed
//!    surge detection over non-broad AI tags and normalized title phrases.
//! 4. Require `feed_count >= 2` (at least two distinct feeds).
//! 5. Update `candidate_topics` idempotently per calendar day (`hit_count`,
//!    `consecutive_days`, `last_seen_date`), promote `observing` -> `promotable`
//!    once `hit_count >= upgrade_threshold` (default 3), suppress `dismissed`
//!    clusters, and update deterministic lifecycle states (`emerging`,
//!    `continuing`, `cooling`).

use crate::db;
use crate::embeddings::EmbeddingSettings;
use crate::error::{AppError, AppResult};
use crate::models::{
    CandidateLifecycleState, CandidateSampleArticle, CandidateTopic, CandidateTopicStatus,
    CandidateTopicsResponse, Topic, TopicInput, TrendScanReport,
};
use crate::topics;
use crate::triage;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};

/// Default scan lookback window in days.
pub const DEFAULT_WINDOW_DAYS: i64 = 14;
/// Minimum cumulative daily hits before a candidate becomes `promotable`.
pub const DEFAULT_UPGRADE_THRESHOLD: i64 = 3;
/// Minimum distinct feeds required to form or increment a candidate cluster.
pub const MIN_FEED_COUNT: usize = 2;
/// Cosine similarity threshold for grouping unmatched articles when embeddings exist.
const VECTOR_CLUSTER_COSINE: f32 = 0.86;
/// Same library-wide broad-tag filter constants as `topics.rs`.
const BROAD_TAG_DF: f64 = 0.10;
const BROAD_TAG_MIN_COUNT: i64 = 5;

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "after", "before",
    "about", "what", "when", "where", "which", "while", "your", "their", "have", "has", "are",
    "was", "were", "will", "would", "could", "should", "been", "being", "than", "then", "them",
    "they", "more", "most", "some", "such", "only", "just", "very", "also", "new", "how", "why",
    "who", "all", "not", "but", "out", "our", "its", "can", "may", "one", "two", "using", "via",
    "news", "post", "blog", "update", "daily", "weekly", "report", "guide", "review",
];

#[derive(Debug, Clone)]
struct UnmatchedArticle {
    id: i64,
    feed_id: i64,
    title: String,
    date: String,
    tags: Vec<String>,
    embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone)]
struct DiscoveredCluster {
    label: String,
    normalized_label: String,
    seed_tags: Vec<String>,
    article_ids: Vec<(i64, f64, Option<String>)>,
    feed_count: usize,
    daily_counts: HashMap<String, usize>,
    centroid: Option<Vec<f32>>,
}

/// Deterministic lifecycle classifier based on recent daily article counts.
///
/// - `emerging`: first appearance (`consecutive_days <= 1`) or sharp recent rise
///   (`latest_count >= 2 * baseline_avg` and `latest_count > 0`).
/// - `cooling`: zero articles on `today` (after prior activity) or recent volume
///   drops below 50% of the prior baseline average.
/// - `continuing`: sustained multi-day volume holding near or above baseline.
pub fn classify_lifecycle(
    daily_counts: &HashMap<String, usize>,
    today: &str,
    consecutive_days: i64,
) -> CandidateLifecycleState {
    let today_count = daily_counts.get(today).copied().unwrap_or(0);
    let prior_counts: Vec<usize> = daily_counts
        .iter()
        .filter(|(d, &c)| d.as_str() < today && c > 0)
        .map(|(_, &c)| c)
        .collect();

    if prior_counts.is_empty() {
        return CandidateLifecycleState::Emerging;
    }

    let baseline_avg =
        prior_counts.iter().sum::<usize>() as f64 / (prior_counts.len() as f64).max(1.0);

    if today_count == 0 {
        return CandidateLifecycleState::Cooling;
    }
    if consecutive_days <= 1 || (today_count as f64) >= baseline_avg * 1.75 {
        return CandidateLifecycleState::Emerging;
    }
    if (today_count as f64) < baseline_avg * 0.5 {
        return CandidateLifecycleState::Cooling;
    }
    CandidateLifecycleState::Continuing
}

/// Run a local trend discovery scan using the current UTC date (`YYYY-MM-DD`).
pub fn discover_candidate_topics(conn: &Connection) -> AppResult<TrendScanReport> {
    let today: String = conn.query_row("SELECT strftime('%Y-%m-%d', 'now')", [], |r| r.get(0))?;
    discover_candidate_topics_on_date(conn, &today, DEFAULT_WINDOW_DAYS, DEFAULT_UPGRADE_THRESHOLD)
}

/// Run a deterministic local trend discovery scan for a specific `today` date
/// (`YYYY-MM-DD`). Purely local — zero LLM or network calls.
pub fn discover_candidate_topics_on_date(
    conn: &Connection,
    today: &str,
    window_days: i64,
    upgrade_threshold: i64,
) -> AppResult<TrendScanReport> {
    let settings = EmbeddingSettings::from_conn(conn);
    let active_model = (settings.engine != "disabled").then(|| settings.model_id());

    let (broad_tags, articles) =
        load_unmatched_articles(conn, today, window_days, active_model.as_deref())?;
    let scanned_articles = articles.len();

    let embeddings_used = articles.iter().any(|a| a.embedding.is_some());
    let clusters = if embeddings_used {
        let mut vec_clusters = cluster_by_embeddings(&articles, &broad_tags);
        // Also run tag/phrase surge on articles lacking embeddings so partial
        // embedding coverage still surfaces surges.
        let unembedded: Vec<UnmatchedArticle> = articles
            .iter()
            .filter(|a| a.embedding.is_none())
            .cloned()
            .collect();
        if unembedded.len() >= MIN_FEED_COUNT {
            let existing_keys: HashSet<String> = vec_clusters
                .iter()
                .map(|c| c.normalized_label.clone())
                .collect();
            for c in cluster_by_tags_and_phrases(&unembedded, &broad_tags) {
                if !existing_keys.contains(&c.normalized_label) {
                    vec_clusters.push(c);
                }
            }
        }
        vec_clusters
    } else {
        cluster_by_tags_and_phrases(&articles, &broad_tags)
    };

    let clusters_found = clusters.len();
    let tx = conn.unchecked_transaction()?;
    for cluster in &clusters {
        upsert_candidate_cluster(
            &tx,
            cluster,
            today,
            upgrade_threshold,
            active_model.as_deref(),
        )?;
    }

    // Cool down any active/observing/promotable candidate not seen today.
    tx.execute(
        "UPDATE candidate_topics
            SET state = 'cooling',
                updated_at = datetime('now')
          WHERE status IN ('observing', 'promotable')
            AND last_seen_date < ?1",
        [today],
    )?;

    let promotable_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM candidate_topics WHERE status = 'promotable'",
        [],
        |r| r.get(0),
    )?;
    tx.commit()?;

    Ok(TrendScanReport {
        scanned_articles,
        clusters_found,
        promotable_count: promotable_count as usize,
        embeddings_used,
    })
}

/// List promotable candidate topics ordered by hit count and recency, with up to
/// 3 sample headlines per candidate.
pub fn list_promotable_candidates(conn: &Connection) -> AppResult<CandidateTopicsResponse> {
    let settings = EmbeddingSettings::from_conn(conn);
    let embeddings_enabled = settings.engine != "disabled";

    let mut stmt = conn.prepare(
        "SELECT id, label, normalized_label, seed_tags_json, hit_count,
                consecutive_days, feed_count, state, status,
                first_seen_date, last_seen_date
           FROM candidate_topics
          WHERE status = 'promotable'
          ORDER BY hit_count DESC, feed_count DESC, last_seen_date DESC, id DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let seed_json: String = r.get(3)?;
        let seed_tags: Vec<String> = serde_json::from_str(&seed_json).unwrap_or_default();
        let state_str: String = r.get(7)?;
        let status_str: String = r.get(8)?;
        Ok(CandidateTopic {
            id: r.get(0)?,
            label: r.get(1)?,
            normalized_label: r.get(2)?,
            seed_tags,
            hit_count: r.get(4)?,
            consecutive_days: r.get(5)?,
            feed_count: r.get(6)?,
            state: CandidateLifecycleState::from_db(&state_str),
            status: CandidateTopicStatus::from_db(&status_str),
            first_seen_date: r.get(9)?,
            last_seen_date: r.get(10)?,
            sample_articles: Vec::new(),
        })
    })?;
    let mut candidates = rows.collect::<rusqlite::Result<Vec<_>>>()?;

    let mut sample_stmt = conn.prepare(
        "SELECT a.id, a.title, f.title, COALESCE(a.published_at, a.fetched_at)
           FROM candidate_topic_articles cta
           JOIN articles a ON a.id = cta.article_id
           JOIN feeds f ON f.id = a.feed_id
          WHERE cta.candidate_id = ?1
          ORDER BY cta.score DESC, datetime(COALESCE(a.published_at, a.fetched_at)) DESC
          LIMIT 3",
    )?;
    for cand in &mut candidates {
        let samples = sample_stmt
            .query_map([cand.id], |r| {
                Ok(CandidateSampleArticle {
                    article_id: r.get(0)?,
                    title: r.get(1)?,
                    feed_title: r.get(2)?,
                    published_at: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        cand.sample_articles = samples;
    }

    Ok(CandidateTopicsResponse {
        candidates,
        embeddings_enabled,
    })
}

/// Dismiss a candidate topic so future scans suppress the same cluster.
pub fn dismiss_candidate_topic(conn: &Connection, candidate_id: i64) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE candidate_topics
            SET status = 'dismissed', updated_at = datetime('now')
          WHERE id = ?1",
        [candidate_id],
    )?;
    if changed == 0 {
        return Err(AppError::code("candidateTopicNotFound"));
    }
    Ok(())
}

/// Promote a candidate topic into a standard active `topics` record, backfill
/// matches via `topics::rematch_topic`, recompute unread triage scores, and
/// mark the candidate as `promoted`.
pub fn promote_candidate_topic(conn: &Connection, candidate_id: i64) -> AppResult<Topic> {
    type CandidatePromoteRow = (
        String,
        String,
        Option<Vec<u8>>,
        Option<String>,
        Option<i64>,
        String,
    );
    let row: Option<CandidatePromoteRow> = conn
        .query_row(
            "SELECT label, seed_tags_json, centroid, centroid_model, centroid_dim, status
               FROM candidate_topics
              WHERE id = ?1",
            [candidate_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()?;

    let Some((label, seed_tags_json, centroid, centroid_model, centroid_dim, status)) = row else {
        return Err(AppError::code("candidateTopicNotFound"));
    };
    if status == "dismissed" {
        return Err(AppError::other("Candidate topic was dismissed"));
    }

    let seed_tags: Vec<String> = serde_json::from_str(&seed_tags_json).unwrap_or_default();
    let input = TopicInput {
        name: label,
        description: String::new(),
        color: String::new(),
        seed_tags,
        muted_tags: Vec::new(),
        threshold: topics::DEFAULT_THRESHOLD,
        pinned: true,
    };
    let normalized = topics::normalize_input(&input)?;
    let write = db::TopicWrite {
        name: &normalized.name,
        description: &normalized.description,
        color: &normalized.color,
        seed_tags: &normalized.seed_tags,
        muted_tags: &normalized.muted_tags,
        threshold: normalized.threshold,
        pinned: normalized.pinned,
    };

    let tx = conn.unchecked_transaction()?;
    let topic_id = db::create_topic(&tx, &write)?;

    if let (Some(blob), Some(model), Some(dim)) =
        (centroid.as_deref(), centroid_model.as_deref(), centroid_dim)
    {
        let settings = EmbeddingSettings::from_conn(&tx);
        let live_model = (settings.engine != "disabled").then(|| settings.model_id());
        if live_model.as_deref() == Some(model) {
            db::set_topic_centroid(&tx, topic_id, Some(blob), Some(model), Some(dim))?;
        }
    }

    topics::rematch_topic(&tx, topic_id, topics::REMATCH_WINDOW_DAYS)?;
    triage::recompute_unread_triage_scores(&tx)?;
    tx.execute(
        "UPDATE candidate_topics
            SET status = 'promoted',
                promoted_topic_id = ?2,
                updated_at = datetime('now')
          WHERE id = ?1",
        params![candidate_id, topic_id],
    )?;

    let topic = db::get_topic(&tx, topic_id)?.ok_or_else(|| AppError::code("topicNotFound"))?;
    tx.commit()?;
    Ok(topic)
}

fn load_unmatched_articles(
    conn: &Connection,
    today: &str,
    window_days: i64,
    active_model: Option<&str>,
) -> AppResult<(HashSet<String>, Vec<UnmatchedArticle>)> {
    // Compute library-wide broad tags (same rule as `topics::broad_seeds`).
    let tagged_articles: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT article_id) FROM article_ai_tags",
        [],
        |r| r.get(0),
    )?;
    let mut broad_tags = HashSet::new();
    if tagged_articles > 0 {
        let mut stmt = conn.prepare(
            "SELECT tag_norm, COUNT(DISTINCT article_id)
               FROM article_ai_tags
              GROUP BY tag_norm",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for row in rows {
            let (tag, count) = row?;
            if count >= BROAD_TAG_MIN_COUNT
                && (count as f64) / (tagged_articles as f64) >= BROAD_TAG_DF
            {
                broad_tags.insert(tag);
            }
        }
    }

    let modifier = format!("-{} days", window_days.max(1));
    let mut art_stmt = conn.prepare(
        "SELECT a.id, a.feed_id, a.title,
                strftime('%Y-%m-%d', COALESCE(a.published_at, a.fetched_at))
           FROM articles a
          WHERE a.article_kind <> 'ai_merged'
            AND a.id NOT IN (SELECT article_id FROM topic_articles)
            AND date(COALESCE(a.published_at, a.fetched_at)) >= date(?1, ?2)
            AND date(COALESCE(a.published_at, a.fetched_at)) <= date(?1)
          ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC
          LIMIT 1500",
    )?;
    let raw_articles = art_stmt
        .query_map(params![today, modifier], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    if raw_articles.is_empty() {
        return Ok((broad_tags, Vec::new()));
    }

    let id_set: HashSet<i64> = raw_articles.iter().map(|(id, _, _, _)| *id).collect();
    let mut tag_map: HashMap<i64, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT article_id, tag_norm
               FROM article_ai_tags",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (aid, tag) = row?;
            if id_set.contains(&aid) && !tag.trim().is_empty() {
                tag_map.entry(aid).or_default().push(tag);
            }
        }
    }

    let mut emb_map: HashMap<i64, Vec<f32>> = HashMap::new();
    if let Some(model) = active_model {
        let mut stmt = conn.prepare(
            "SELECT article_id, vector
               FROM article_embeddings
              WHERE model_id = ?1",
        )?;
        let rows = stmt.query_map([model], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
        })?;
        for row in rows {
            let (aid, blob) = row?;
            if id_set.contains(&aid) {
                let vec = decode_f32_blob(&blob);
                if !vec.is_empty() {
                    emb_map.insert(aid, normalize_vec(vec));
                }
            }
        }
    }

    let mut articles = Vec::with_capacity(raw_articles.len());
    for (id, feed_id, title, date_opt) in raw_articles {
        let Some(date) = date_opt else {
            continue;
        };
        articles.push(UnmatchedArticle {
            id,
            feed_id,
            title,
            date,
            tags: tag_map.remove(&id).unwrap_or_default(),
            embedding: emb_map.remove(&id),
        });
    }
    Ok((broad_tags, articles))
}

fn cluster_by_embeddings(
    articles: &[UnmatchedArticle],
    broad_tags: &HashSet<String>,
) -> Vec<DiscoveredCluster> {
    let embedded: Vec<&UnmatchedArticle> =
        articles.iter().filter(|a| a.embedding.is_some()).collect();
    if embedded.len() < MIN_FEED_COUNT {
        return Vec::new();
    }

    struct Acc {
        members: Vec<usize>,
        centroid: Vec<f32>,
    }

    let mut groups: Vec<Acc> = Vec::new();
    for (idx, art) in embedded.iter().enumerate() {
        let vec = art.embedding.as_ref().unwrap();
        let mut best: Option<(usize, f32)> = None;
        for (g_idx, g) in groups.iter().enumerate() {
            let sim = dot(&g.centroid, vec);
            if sim >= VECTOR_CLUSTER_COSINE && best.is_none_or(|(_, s)| sim > s) {
                best = Some((g_idx, sim));
            }
        }
        if let Some((g_idx, _)) = best {
            let g = &mut groups[g_idx];
            g.members.push(idx);
            let n = g.members.len() as f32;
            for (c, v) in g.centroid.iter_mut().zip(vec.iter()) {
                *c = (*c * (n - 1.0) + *v) / n;
            }
            g.centroid = normalize_vec(std::mem::take(&mut g.centroid));
        } else {
            groups.push(Acc {
                members: vec![idx],
                centroid: vec.clone(),
            });
        }
    }

    let mut clusters = Vec::new();
    for g in groups {
        let feeds: HashSet<i64> = g.members.iter().map(|&i| embedded[i].feed_id).collect();
        if feeds.len() < MIN_FEED_COUNT {
            continue;
        }
        let mut tag_counts: HashMap<String, usize> = HashMap::new();
        for &i in &g.members {
            let unique_tags: HashSet<&str> = embedded[i].tags.iter().map(|s| s.as_str()).collect();
            for tag in unique_tags {
                if !broad_tags.contains(tag) {
                    *tag_counts.entry(tag.to_string()).or_default() += 1;
                }
            }
        }
        let mut ranked_tags: Vec<(String, usize)> = tag_counts.into_iter().collect();
        ranked_tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let seed_tags: Vec<String> = ranked_tags.iter().take(4).map(|(t, _)| t.clone()).collect();

        let label = if let Some((top_tag, _)) = ranked_tags.first() {
            display_label(top_tag)
        } else if let Some(phrase) = top_shared_phrase(&g.members, &embedded) {
            display_label(&phrase)
        } else {
            continue;
        };

        let normalized_label = normalize_label(&label);
        let mut daily_counts: HashMap<String, usize> = HashMap::new();
        let mut article_ids = Vec::with_capacity(g.members.len());
        let primary_tag = seed_tags.first().cloned();
        for &i in &g.members {
            let art = embedded[i];
            *daily_counts.entry(art.date.clone()).or_default() += 1;
            let score = dot(&g.centroid, art.embedding.as_ref().unwrap()) as f64;
            article_ids.push((art.id, score, primary_tag.clone()));
        }

        clusters.push(DiscoveredCluster {
            label,
            normalized_label,
            seed_tags,
            article_ids,
            feed_count: feeds.len(),
            daily_counts,
            centroid: Some(g.centroid),
        });
    }
    clusters
}

fn cluster_by_tags_and_phrases(
    articles: &[UnmatchedArticle],
    broad_tags: &HashSet<String>,
) -> Vec<DiscoveredCluster> {
    // 1. Group by non-broad AI tags across >= 2 distinct feeds.
    let mut by_key: HashMap<String, Vec<usize>> = HashMap::new();
    let mut key_is_tag: HashSet<String> = HashSet::new();

    for (idx, art) in articles.iter().enumerate() {
        let mut seen_tags: HashSet<String> = HashSet::new();
        for tag in &art.tags {
            let norm = normalize_label(tag);
            if norm.len() >= 2 && !broad_tags.contains(&norm) && seen_tags.insert(norm.clone()) {
                by_key.entry(norm.clone()).or_default().push(idx);
                key_is_tag.insert(norm);
            }
        }
        // Fallback title phrases (bigrams & specific tokens) when tags are absent or sparse.
        if seen_tags.is_empty() {
            for phrase in extract_title_phrases(&art.title) {
                if !broad_tags.contains(&phrase) {
                    by_key.entry(phrase).or_default().push(idx);
                }
            }
        }
    }

    let mut clusters = Vec::new();
    let mut sorted_keys: Vec<(String, Vec<usize>)> = by_key.into_iter().collect();
    sorted_keys.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    for (norm_key, members) in sorted_keys {
        let feeds: HashSet<i64> = members.iter().map(|&i| articles[i].feed_id).collect();
        if feeds.len() < MIN_FEED_COUNT {
            continue;
        }
        let mut co_tags: HashMap<String, usize> = HashMap::new();
        for &i in &members {
            for tag in &articles[i].tags {
                let n = normalize_label(tag);
                if !broad_tags.contains(&n) {
                    *co_tags.entry(n).or_default() += 1;
                }
            }
        }
        let mut ranked: Vec<(String, usize)> = co_tags.into_iter().collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let mut seed_tags: Vec<String> = ranked.into_iter().take(4).map(|(t, _)| t).collect();
        if !seed_tags.contains(&norm_key) {
            seed_tags.insert(0, norm_key.clone());
            seed_tags.truncate(4);
        }

        let mut daily_counts: HashMap<String, usize> = HashMap::new();
        let mut article_ids = Vec::with_capacity(members.len());
        let score = if key_is_tag.contains(&norm_key) {
            0.85
        } else {
            0.72
        };
        for &i in &members {
            let art = &articles[i];
            *daily_counts.entry(art.date.clone()).or_default() += 1;
            article_ids.push((art.id, score, Some(norm_key.clone())));
        }

        clusters.push(DiscoveredCluster {
            label: display_label(&norm_key),
            normalized_label: norm_key,
            seed_tags,
            article_ids,
            feed_count: feeds.len(),
            daily_counts,
            centroid: None,
        });
    }
    clusters
}

fn upsert_candidate_cluster(
    tx: &Connection,
    cluster: &DiscoveredCluster,
    today: &str,
    upgrade_threshold: i64,
    active_model: Option<&str>,
) -> AppResult<()> {
    let existing: Option<(i64, i64, i64, String, String)> = tx
        .query_row(
            "SELECT id, hit_count, consecutive_days, status, last_seen_date
               FROM candidate_topics
              WHERE normalized_label = ?1",
            [&cluster.normalized_label],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;

    let seed_json = serde_json::to_string(&cluster.seed_tags).unwrap_or_else(|_| "[]".into());
    let (centroid_blob, centroid_model, centroid_dim) = match (&cluster.centroid, active_model) {
        (Some(vec), Some(model)) => (
            Some(encode_f32_blob(vec)),
            Some(model.to_string()),
            Some(vec.len() as i64),
        ),
        _ => (None, None, None),
    };

    let candidate_id = if let Some((id, hit_count, consecutive_days, status, last_seen_date)) =
        existing
    {
        if status == "dismissed" || status == "promoted" {
            // Suppressed or already promoted: do not resurrect.
            return Ok(());
        }
        let (new_hits, new_consec, new_last_seen) = if last_seen_date.as_str() < today {
            let consecutive = if is_next_day(&last_seen_date, today, tx) {
                consecutive_days + 1
            } else {
                1
            };
            (hit_count + 1, consecutive, today.to_string())
        } else {
            (hit_count, consecutive_days, last_seen_date)
        };

        let new_status = if new_hits >= upgrade_threshold && cluster.feed_count >= MIN_FEED_COUNT {
            CandidateTopicStatus::Promotable.as_str()
        } else {
            CandidateTopicStatus::Observing.as_str()
        };
        let new_state = classify_lifecycle(&cluster.daily_counts, today, new_consec).as_str();

        tx.execute(
            "UPDATE candidate_topics
                SET label = ?2,
                    seed_tags_json = ?3,
                    centroid = COALESCE(?4, centroid),
                    centroid_model = COALESCE(?5, centroid_model),
                    centroid_dim = COALESCE(?6, centroid_dim),
                    hit_count = ?7,
                    consecutive_days = ?8,
                    feed_count = ?9,
                    state = ?10,
                    status = ?11,
                    last_seen_date = ?12,
                    updated_at = datetime('now')
              WHERE id = ?1",
            params![
                id,
                cluster.label,
                seed_json,
                centroid_blob,
                centroid_model,
                centroid_dim,
                new_hits,
                new_consec,
                cluster.feed_count as i64,
                new_state,
                new_status,
                new_last_seen,
            ],
        )?;
        id
    } else {
        let initial_hits: i64 = 1;
        let initial_consec: i64 = 1;
        let initial_status =
            if initial_hits >= upgrade_threshold && cluster.feed_count >= MIN_FEED_COUNT {
                CandidateTopicStatus::Promotable.as_str()
            } else {
                CandidateTopicStatus::Observing.as_str()
            };
        let initial_state =
            classify_lifecycle(&cluster.daily_counts, today, initial_consec).as_str();

        tx.execute(
            "INSERT INTO candidate_topics
                (label, normalized_label, seed_tags_json, centroid, centroid_model, centroid_dim,
                 hit_count, consecutive_days, feed_count, state, status,
                 first_seen_date, last_seen_date)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
            params![
                cluster.label,
                cluster.normalized_label,
                seed_json,
                centroid_blob,
                centroid_model,
                centroid_dim,
                initial_hits,
                initial_consec,
                cluster.feed_count as i64,
                initial_state,
                initial_status,
                today,
            ],
        )?;
        tx.last_insert_rowid()
    };

    for (article_id, score, matched_tag) in &cluster.article_ids {
        tx.execute(
            "INSERT INTO candidate_topic_articles(candidate_id, article_id, score, matched_tag)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(candidate_id, article_id) DO UPDATE SET
               score = excluded.score,
               matched_tag = COALESCE(excluded.matched_tag, candidate_topic_articles.matched_tag)",
            params![candidate_id, article_id, score, matched_tag],
        )?;
    }

    Ok(())
}

fn is_next_day(prev: &str, today: &str, conn: &Connection) -> bool {
    conn.query_row(
        "SELECT date(?1, '+1 day') = date(?2)",
        params![prev, today],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        == 1
}

fn top_shared_phrase(members: &[usize], articles: &[&UnmatchedArticle]) -> Option<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for &i in members {
        for phrase in extract_title_phrases(&articles[i].title) {
            *counts.entry(phrase).or_default() += 1;
        }
    }
    counts
        .into_iter()
        .filter(|(_, c)| *c >= 2)
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
        .map(|(p, _)| p)
}

fn extract_title_phrases(title: &str) -> Vec<String> {
    let words: Vec<String> = title
        .split(|c: char| !c.is_alphanumeric())
        .map(|w| w.to_lowercase())
        .filter(|w| w.chars().count() >= 3 && !STOPWORDS.contains(&w.as_str()))
        .collect();
    let mut out = HashSet::new();
    for pair in words.windows(2) {
        out.insert(format!("{} {}", pair[0], pair[1]));
    }
    if out.is_empty() {
        for w in words {
            if w.chars().count() >= 4 {
                out.insert(w);
            }
        }
    }
    out.into_iter().collect()
}

fn normalize_label(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn display_label(norm: &str) -> String {
    norm.split_whitespace()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => {
                    let mut s = first.to_uppercase().collect::<String>();
                    s.push_str(chars.as_str());
                    s
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn encode_f32_blob(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for &x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

fn decode_f32_blob(blob: &[u8]) -> Vec<f32> {
    if !blob.len().is_multiple_of(4) {
        return Vec::new();
    }
    blob.as_chunks::<4>()
        .0
        .iter()
        .map(|c| f32::from_le_bytes(*c))
        .collect()
}

fn normalize_vec(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 1e-6 {
        for x in &mut v {
            *x /= norm;
        }
    }
    v
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::SourceType;

    fn test_conn() -> Connection {
        let path = std::env::temp_dir().join(format!(
            "papr-trends-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = db::open(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        conn
    }

    fn insert_article_with_tag(
        conn: &Connection,
        feed_id: i64,
        guid: &str,
        title: &str,
        date: &str,
        tags: &[&str],
    ) -> i64 {
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, published_at, fetched_at)
             VALUES (?1, ?2, ?3, ?4, ?4)",
            params![feed_id, guid, title, format!("{date} 10:00:00")],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        for tag in tags {
            conn.execute(
                "INSERT INTO article_ai_tags(article_id, tag_norm, tag_display) VALUES (?1, ?2, ?3)",
                params![id, tag.to_lowercase(), tag],
            )
            .unwrap();
        }
        id
    }

    #[test]
    fn multi_day_discovery_promotes_only_after_threshold_and_two_feeds() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://a.example/rss",
            None,
            "Feed A",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://b.example/rss",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        // Single-feed cluster must NOT create a candidate.
        insert_article_with_tag(
            &conn,
            f1,
            "solo1",
            "Solo Story 1",
            "2026-05-01",
            &["solo-topic"],
        );
        insert_article_with_tag(
            &conn,
            f1,
            "solo2",
            "Solo Story 2",
            "2026-05-01",
            &["solo-topic"],
        );

        // Multi-feed cluster across 3 consecutive days.
        insert_article_with_tag(
            &conn,
            f1,
            "m1",
            "Rust Async Traits",
            "2026-05-01",
            &["rust-async"],
        );
        insert_article_with_tag(
            &conn,
            f2,
            "m2",
            "Async Rust Patterns",
            "2026-05-01",
            &["rust-async"],
        );

        let r1 = discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 3).unwrap();
        assert_eq!(r1.promotable_count, 0);
        // Re-running on the same day is idempotent (hit_count stays 1).
        let r1b = discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 3).unwrap();
        assert_eq!(r1b.promotable_count, 0);

        // Day 2 -> hit_count = 2 (still observing)
        insert_article_with_tag(
            &conn,
            f1,
            "m3",
            "Rust Async Update",
            "2026-05-02",
            &["rust-async"],
        );
        let r2 = discover_candidate_topics_on_date(&conn, "2026-05-02", 14, 3).unwrap();
        assert_eq!(r2.promotable_count, 0);

        // Day 3 -> hit_count = 3 -> promotable!
        insert_article_with_tag(
            &conn,
            f2,
            "m4",
            "Rust Async Benchmarks",
            "2026-05-03",
            &["rust-async"],
        );
        let r3 = discover_candidate_topics_on_date(&conn, "2026-05-03", 14, 3).unwrap();
        assert_eq!(r3.promotable_count, 1);

        let listed = list_promotable_candidates(&conn).unwrap();
        assert_eq!(listed.candidates.len(), 1);
        let cand = &listed.candidates[0];
        assert_eq!(cand.normalized_label, "rust-async");
        assert_eq!(cand.hit_count, 3);
        assert_eq!(cand.consecutive_days, 3);
        assert_eq!(cand.feed_count, 2);
        assert_eq!(cand.status, CandidateTopicStatus::Promotable);
        assert!(!cand.sample_articles.is_empty());

        // Zero LLM usage logs written
        let ai_logs: i64 = conn
            .query_row("SELECT COUNT(*) FROM ai_usage_logs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ai_logs, 0);

        // Promote creates an active topic and marks candidate promoted
        let topic = promote_candidate_topic(&conn, cand.id).unwrap();
        assert_eq!(topic.name, cand.label);
        let after = list_promotable_candidates(&conn).unwrap();
        assert!(after.candidates.is_empty());
    }

    #[test]
    fn dismiss_suppresses_cluster_on_subsequent_scans() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://a.example/rss",
            None,
            "Feed A",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://b.example/rss",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        insert_article_with_tag(
            &conn,
            f1,
            "d1",
            "Noisy Launch 1",
            "2026-05-01",
            &["noisy-launch"],
        );
        insert_article_with_tag(
            &conn,
            f2,
            "d2",
            "Noisy Launch 2",
            "2026-05-01",
            &["noisy-launch"],
        );

        discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 1).unwrap();
        let listed = list_promotable_candidates(&conn).unwrap();
        assert_eq!(listed.candidates.len(), 1);
        dismiss_candidate_topic(&conn, listed.candidates[0].id).unwrap();

        // Subsequent scan on next day must NOT resurrect dismissed candidate.
        insert_article_with_tag(
            &conn,
            f1,
            "d3",
            "Noisy Launch 3",
            "2026-05-02",
            &["noisy-launch"],
        );
        discover_candidate_topics_on_date(&conn, "2026-05-02", 14, 1).unwrap();
        let listed2 = list_promotable_candidates(&conn).unwrap();
        assert!(listed2.candidates.is_empty());
    }

    #[test]
    fn lifecycle_transitions_deterministically_between_emerging_continuing_cooling() {
        let mut counts = HashMap::new();
        counts.insert("2026-05-01".to_string(), 2);
        assert_eq!(
            classify_lifecycle(&counts, "2026-05-01", 1),
            CandidateLifecycleState::Emerging
        );

        counts.insert("2026-05-02".to_string(), 2);
        assert_eq!(
            classify_lifecycle(&counts, "2026-05-02", 2),
            CandidateLifecycleState::Continuing
        );

        // Spike on day 3 -> emerging
        counts.insert("2026-05-03".to_string(), 5);
        assert_eq!(
            classify_lifecycle(&counts, "2026-05-03", 3),
            CandidateLifecycleState::Emerging
        );

        // Drop to 0 on day 4 -> cooling
        assert_eq!(
            classify_lifecycle(&counts, "2026-05-04", 3),
            CandidateLifecycleState::Cooling
        );
    }

    #[test]
    fn broad_tags_are_filtered_out() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://a.example/rss",
            None,
            "Feed A",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://b.example/rss",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let titles = [
            "Alpha kernel scheduler benchmark",
            "Beta botanical garden retrospective",
            "Gamma orbital telescope calibration",
            "Delta sourdough fermentation notes",
            "Epsilon ceramic glaze chemistry",
            "Zeta maritime freight logistics",
        ];
        // 6 articles all carry generic tag "ai" (>= BROAD_TAG_MIN_COUNT and 100% DF >= 10%)
        for (i, title) in titles.iter().enumerate() {
            let feed = if i % 2 == 0 { f1 } else { f2 };
            insert_article_with_tag(&conn, feed, &format!("b{i}"), title, "2026-05-01", &["ai"]);
        }
        let report = discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 1).unwrap();
        assert_eq!(report.promotable_count, 0);
    }
}
