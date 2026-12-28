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
use crate::search;
use crate::topics;
use crate::triage;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};

/// Default scan lookback window in days.
pub const DEFAULT_WINDOW_DAYS: i64 = 14;
/// Minimum cumulative daily hits before a candidate becomes `promotable`.
pub const DEFAULT_UPGRADE_THRESHOLD: i64 = 3;
/// Minimum distinct feeds required to form or increment a candidate cluster.
pub const MIN_FEED_COUNT: usize = 2;
/// Bounded chunk size for `WHERE article_id IN (...)` lookups (stays well under SQLite variable cap).
const ID_CHUNK_SIZE: usize = 500;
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
    "news", "post", "blog", "update", "daily", "weekly", "report", "guide", "review", "to", "in",
    "on", "of", "at", "by", "is", "it", "an", "as", "be", "do", "go", "if", "no", "or", "so", "up",
    "us", "we",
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
    feed_ids: HashSet<i64>,
    feed_count: usize,
    daily_counts: HashMap<String, usize>,
    centroid: Option<Vec<f32>>,
}

/// Deterministic lifecycle classifier based on recent daily article counts.
///
/// - `emerging`: first appearance (`consecutive_days <= 1`) or sharp recent rise
///   (`latest_count >= 1.75 * baseline_avg` and `latest_count > 0`).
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
        let mut combined = cluster_by_embeddings(&articles, &broad_tags);
        // Also run tag/phrase surge on articles lacking embeddings so partial
        // embedding coverage still surfaces surges.
        let unembedded: Vec<UnmatchedArticle> = articles
            .iter()
            .filter(|a| a.embedding.is_none())
            .cloned()
            .collect();
        if unembedded.len() >= MIN_FEED_COUNT {
            combined.extend(cluster_by_tags_and_phrases(&unembedded, &broad_tags));
        }
        merge_clusters_by_label(combined)
    } else {
        merge_clusters_by_label(cluster_by_tags_and_phrases(&articles, &broad_tags))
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

    if !candidates.is_empty() {
        let candidate_ids: Vec<i64> = candidates.iter().map(|c| c.id).collect();
        let mut samples_by_candidate: HashMap<i64, Vec<CandidateSampleArticle>> =
            HashMap::with_capacity(candidates.len());

        for chunk in candidate_ids.chunks(ID_CHUNK_SIZE) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT candidate_id, article_id, title, feed_title, published_at
                   FROM (
                     SELECT cta.candidate_id,
                            a.id AS article_id,
                            a.title,
                            f.title AS feed_title,
                            COALESCE(a.published_at, a.fetched_at) AS published_at,
                            ROW_NUMBER() OVER (
                              PARTITION BY cta.candidate_id
                              ORDER BY cta.score DESC, datetime(COALESCE(a.published_at, a.fetched_at)) DESC
                            ) AS rn
                       FROM candidate_topic_articles cta
                       JOIN articles a ON a.id = cta.article_id
                       JOIN feeds f ON f.id = a.feed_id
                      WHERE cta.candidate_id IN ({placeholders})
                   )
                  WHERE rn <= 3
                  ORDER BY candidate_id ASC, rn ASC"
            );
            let mut sample_stmt = conn.prepare(&sql)?;
            let mut rows = sample_stmt.query(params_from_iter(chunk.iter()))?;
            while let Some(r) = rows.next()? {
                let candidate_id: i64 = r.get(0)?;
                samples_by_candidate.entry(candidate_id).or_default().push(
                    CandidateSampleArticle {
                        article_id: r.get(1)?,
                        title: r.get(2)?,
                        feed_title: r.get(3)?,
                        published_at: r.get(4)?,
                    },
                );
            }
        }

        for cand in &mut candidates {
            if let Some(samples) = samples_by_candidate.remove(&cand.id) {
                cand.sample_articles = samples;
            }
        }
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
    if status == "promoted" {
        return Err(AppError::other("Candidate topic was already promoted"));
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

const UNMATCHED_ARTICLES_SQL: &str = "SELECT a.id, a.feed_id, a.title,
        strftime('%Y-%m-%d', COALESCE(a.published_at, a.fetched_at))
   FROM articles a
  WHERE a.article_kind <> 'ai_merged'
    AND NOT EXISTS (SELECT 1 FROM topic_articles ta WHERE ta.article_id = a.id)
    AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime(?1, ?2)
    AND datetime(COALESCE(a.published_at, a.fetched_at)) < datetime(?1, '+1 day')
  ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC
  LIMIT 1500";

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
    let mut art_stmt = conn.prepare(UNMATCHED_ARTICLES_SQL)?;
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

    let article_ids: Vec<i64> = raw_articles.iter().map(|(id, _, _, _)| *id).collect();
    let mut tag_map: HashMap<i64, Vec<String>> = HashMap::new();
    for (aid, tags) in db::article_ai_tags_by_ids(conn, &article_ids)? {
        let filtered: Vec<String> = tags
            .into_iter()
            .map(|(norm, _)| norm)
            .filter(|t| !t.trim().is_empty())
            .collect();
        if !filtered.is_empty() {
            tag_map.insert(aid, filtered);
        }
    }

    let mut emb_map: HashMap<i64, Vec<f32>> = HashMap::new();
    if let Some(model) = active_model {
        for chunk in article_ids.chunks(ID_CHUNK_SIZE) {
            let sql = embedding_chunk_sql(chunk.len());
            let mut binds: Vec<Value> = Vec::with_capacity(chunk.len() + 1);
            binds.push(Value::Text(model.to_string()));
            for &id in chunk {
                binds.push(Value::Integer(id));
            }
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(binds.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
            })?;
            for row in rows {
                let (aid, blob) = row?;
                let vec = decode_f32_blob(&blob);
                if !vec.is_empty() {
                    let norm = normalize_vec(vec);
                    if !norm.is_empty() {
                        emb_map.insert(aid, norm);
                    }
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
            let sim = crate::embeddings::dot_product(&g.centroid, vec);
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
            let score =
                crate::embeddings::dot_product(&g.centroid, art.embedding.as_ref().unwrap()) as f64;
            article_ids.push((art.id, score, primary_tag.clone()));
        }

        clusters.push(DiscoveredCluster {
            label,
            normalized_label,
            seed_tags,
            article_ids,
            feed_count: feeds.len(),
            feed_ids: feeds,
            daily_counts,
            centroid: Some(g.centroid),
        });
    }
    merge_clusters_by_label(clusters)
}

fn embedding_chunk_sql(chunk_len: usize) -> String {
    let placeholders = vec!["?"; chunk_len].join(",");
    format!(
        "SELECT article_id, vector
           FROM article_embeddings
          WHERE model_id = ?
            AND article_id IN ({placeholders})"
    )
}

/// Merge discovered clusters that share the same `normalized_label` so a single
/// scan never silently overwrites one cluster's centroid/stats with another.
fn merge_clusters_by_label(clusters: Vec<DiscoveredCluster>) -> Vec<DiscoveredCluster> {
    let mut index_by_label: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<DiscoveredCluster> = Vec::new();
    let mut centroid_sums: Vec<Option<(Vec<f32>, f32)>> = Vec::new();

    for c in clusters {
        if let Some(&idx) = index_by_label.get(&c.normalized_label) {
            let target = &mut out[idx];
            // Union article_ids by id, keeping highest score and non-empty tag.
            let mut art_pos: HashMap<i64, usize> = target
                .article_ids
                .iter()
                .enumerate()
                .map(|(i, (aid, _, _))| (*aid, i))
                .collect();
            for (aid, score, tag) in c.article_ids {
                if let Some(&pos) = art_pos.get(&aid) {
                    if score > target.article_ids[pos].1 {
                        target.article_ids[pos].1 = score;
                    }
                    if target.article_ids[pos].2.is_none() {
                        target.article_ids[pos].2 = tag;
                    }
                } else {
                    art_pos.insert(aid, target.article_ids.len());
                    target.article_ids.push((aid, score, tag));
                }
            }
            target.feed_ids.extend(c.feed_ids);
            target.feed_count = target.feed_ids.len();
            for tag in c.seed_tags {
                if !target.seed_tags.contains(&tag) && target.seed_tags.len() < 4 {
                    target.seed_tags.push(tag);
                }
            }
            for (day, count) in c.daily_counts {
                *target.daily_counts.entry(day).or_default() += count;
            }
            if let Some(vec) = c.centroid {
                match &mut centroid_sums[idx] {
                    Some((sum, weight)) if sum.len() == vec.len() => {
                        for (s, v) in sum.iter_mut().zip(vec.iter()) {
                            *s += *v;
                        }
                        *weight += 1.0;
                    }
                    None => {
                        centroid_sums[idx] = Some((vec, 1.0));
                    }
                    _ => {}
                }
            }
        } else {
            let idx = out.len();
            index_by_label.insert(c.normalized_label.clone(), idx);
            let cent = c.centroid.clone().map(|v| (v, 1.0));
            centroid_sums.push(cent);
            out.push(c);
        }
    }

    for (cluster, sum_opt) in out.iter_mut().zip(centroid_sums) {
        if let Some((mut sum, weight)) = sum_opt {
            if weight > 1.0 {
                for x in &mut sum {
                    *x /= weight;
                }
            }
            let norm = normalize_vec(sum);
            cluster.centroid = (!norm.is_empty()).then_some(norm);
        }
    }
    out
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
            if norm.chars().count() >= 2
                && !broad_tags.contains(&norm)
                && seen_tags.insert(norm.clone())
            {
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
            feed_ids: feeds,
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
            Some(crate::embeddings::encode_f32_le(vec)),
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
    let mut out = HashSet::new();

    if search::contains_cjk(title) {
        let mut cjk_run: Vec<char> = Vec::new();
        let flush_cjk = |run: &mut Vec<char>, out: &mut HashSet<String>| {
            if run.len() >= 2 {
                for w in run.windows(2) {
                    out.insert(w.iter().collect());
                }
                for w in run.windows(3) {
                    out.insert(w.iter().collect());
                }
            }
            run.clear();
        };
        for ch in title.chars() {
            if search::is_cjk_char(ch) {
                cjk_run.push(ch);
            } else {
                flush_cjk(&mut cjk_run, &mut out);
            }
        }
        flush_cjk(&mut cjk_run, &mut out);
    }

    let words: Vec<String> = title
        .split(|c: char| !c.is_alphanumeric() || search::is_cjk_char(c))
        .map(|w| w.to_lowercase())
        .filter(|w| w.chars().count() >= 2 && !STOPWORDS.contains(&w.as_str()))
        .collect();
    for pair in words.windows(2) {
        out.insert(format!("{} {}", pair[0], pair[1]));
    }
    if out.is_empty() {
        for w in words {
            if w.chars().count() >= 2 {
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

fn decode_f32_blob(blob: &[u8]) -> Vec<f32> {
    crate::embeddings::decode_f32_le(blob)
        .filter(|v| v.iter().all(|x| x.is_finite()))
        .unwrap_or_default()
}

fn normalize_vec(mut v: Vec<f32>) -> Vec<f32> {
    if !v.iter().all(|x| x.is_finite()) {
        return Vec::new();
    }
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm.is_finite() && norm > 1e-6 {
        crate::embeddings::l2_normalize(&mut v);
        v
    } else {
        Vec::new()
    }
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

    #[test]
    fn double_promote_returns_error() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://dp1.example/rss",
            None,
            "Feed A",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://dp2.example/rss",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        insert_article_with_tag(&conn, f1, "dp1", "Story 1", "2026-05-01", &["zig-lang"]);
        insert_article_with_tag(&conn, f2, "dp2", "Story 2", "2026-05-01", &["zig-lang"]);

        discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 1).unwrap();
        let cand_id = list_promotable_candidates(&conn).unwrap().candidates[0].id;
        promote_candidate_topic(&conn, cand_id).unwrap();
        let err = promote_candidate_topic(&conn, cand_id).unwrap_err();
        assert!(
            err.to_string().to_lowercase().contains("already promoted"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn merges_duplicate_normalized_label_clusters() {
        let c1 = DiscoveredCluster {
            label: "Edge Ai".into(),
            normalized_label: "edge ai".into(),
            seed_tags: vec!["edge ai".into(), "npu".into()],
            article_ids: vec![(1, 0.9, Some("edge ai".into())), (2, 0.88, None)],
            feed_ids: [10, 20].into_iter().collect(),
            feed_count: 2,
            daily_counts: [("2026-05-01".into(), 2)].into_iter().collect(),
            centroid: Some(vec![1.0, 0.0]),
        };
        let c2 = DiscoveredCluster {
            label: "Edge AI".into(),
            normalized_label: "edge ai".into(),
            seed_tags: vec!["edge ai".into(), "onnx".into()],
            article_ids: vec![(2, 0.92, Some("onnx".into())), (3, 0.87, None)],
            feed_ids: [20, 30].into_iter().collect(),
            feed_count: 2,
            daily_counts: [("2026-05-02".into(), 2)].into_iter().collect(),
            centroid: Some(vec![0.0, 1.0]),
        };

        let merged = merge_clusters_by_label(vec![c1, c2]);
        assert_eq!(merged.len(), 1);
        let m = &merged[0];
        assert_eq!(m.article_ids.len(), 3);
        assert_eq!(m.feed_count, 3);
        let art2 = m.article_ids.iter().find(|(id, _, _)| *id == 2).unwrap();
        assert!((art2.1 - 0.92).abs() < 1e-6);
        assert_eq!(art2.2.as_deref(), Some("onnx"));
        let cent = m.centroid.as_ref().unwrap();
        let expected = std::f32::consts::FRAC_1_SQRT_2;
        assert!((cent[0] - expected).abs() < 1e-5);
        assert!((cent[1] - expected).abs() < 1e-5);
    }

    #[test]
    fn rejects_non_finite_embedding_vectors() {
        assert!(decode_f32_blob(&crate::embeddings::encode_f32_le(&[1.0, f32::NAN])).is_empty());
        assert!(
            decode_f32_blob(&crate::embeddings::encode_f32_le(&[f32::INFINITY, 0.0])).is_empty()
        );
        assert!(
            decode_f32_blob(&crate::embeddings::encode_f32_le(&[0.0, f32::NEG_INFINITY]))
                .is_empty()
        );
        assert!(normalize_vec(vec![1.0, f32::NAN]).is_empty());
        assert!(normalize_vec(vec![f32::INFINITY, 1.0]).is_empty());
        assert!(normalize_vec(vec![0.0, 0.0]).is_empty());
    }

    #[test]
    fn clusters_cjk_title_phrases_across_feeds() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://cjk1.example/rss",
            None,
            "源一",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://cjk2.example/rss",
            None,
            "源二",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        insert_article_with_tag(&conn, f1, "c1", "端侧推理加速新突破", "2026-05-01", &[]);
        insert_article_with_tag(&conn, f2, "c2", "深度解析端侧推理芯片", "2026-05-01", &[]);

        let report = discover_candidate_topics_on_date(&conn, "2026-05-01", 14, 1).unwrap();
        assert!(report.promotable_count >= 1);
        let listed = list_promotable_candidates(&conn).unwrap();
        assert!(
            listed
                .candidates
                .iter()
                .any(|c| c.normalized_label.contains("端侧") || c.normalized_label.contains("推理")),
            "expected CJK cluster, got {:?}",
            listed
                .candidates
                .iter()
                .map(|c| &c.normalized_label)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn trend_lookups_use_primary_key_indexes_not_full_scans() {
        let conn = test_conn();
        let tag_sql = "SELECT article_id, tag_norm, tag_display FROM article_ai_tags WHERE article_id IN (?, ?) ORDER BY article_id, rowid";
        let tag_plan: Vec<String> = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {tag_sql}"))
            .unwrap()
            .query_map(params![1_i64, 2_i64], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            tag_plan.iter().any(|d| d.contains("SEARCH"))
                && !tag_plan.iter().any(|d| d.contains("SCAN article_ai_tags")),
            "unexpected tag query plan: {tag_plan:?}"
        );

        let emb_sql = embedding_chunk_sql(2);
        let emb_plan: Vec<String> = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {emb_sql}"))
            .unwrap()
            .query_map(params!["model", 1_i64, 2_i64], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            emb_plan.iter().any(|d| d.contains("SEARCH"))
                && !emb_plan
                    .iter()
                    .any(|d| d.contains("SCAN article_embeddings")),
            "unexpected embedding query plan: {emb_plan:?}"
        );
    }

    #[test]
    fn load_unmatched_articles_uses_idx_articles_sort_range_search_and_exact_day_boundaries() {
        let conn = test_conn();
        let plan: Vec<String> = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {UNMATCHED_ARTICLES_SQL}"))
            .unwrap()
            .query_map(params!["2026-04-15", "-14 days"], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            plan.iter()
                .any(|d| d.contains("SEARCH a USING INDEX idx_articles_sort")),
            "expected SEARCH on idx_articles_sort, got: {plan:?}"
        );
        assert!(
            !plan.iter().any(|d| d.contains("SCAN a")),
            "must not full-scan articles table, got: {plan:?}"
        );

        let f1 = db::insert_feed(
            &conn,
            "https://bounds.example/rss",
            None,
            "Bounds Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let insert_ts = |guid: &str, title: &str, published_at: Option<&str>, fetched_at: &str| {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, url, body_text, published_at, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, 'body', ?5, ?6)",
                params![f1, guid, title, format!("https://bounds.example/{guid}"), published_at, fetched_at],
            )
            .unwrap();
        };

        // 14-day window ending on 2026-04-15 spans [2026-04-01 00:00:00, 2026-04-16 00:00:00).
        insert_ts(
            "before-1s-rfc",
            "Before 1s RFC",
            Some("2026-03-31T23:59:59Z"),
            "2026-03-31 23:59:59",
        );
        insert_ts(
            "before-1s-sql",
            "Before 1s SQL",
            None,
            "2026-03-31 23:59:59",
        );
        insert_ts(
            "start-exact",
            "Start Exact",
            Some("2026-04-01T00:00:00Z"),
            "2026-04-01 00:00:00",
        );
        insert_ts(
            "today-end-rfc",
            "Today End RFC",
            Some("2026-04-15T23:59:59Z"),
            "2026-04-15 23:59:59",
        );
        insert_ts(
            "today-end-sql",
            "Today End SQL",
            None,
            "2026-04-15 23:59:58",
        );
        insert_ts(
            "next-day",
            "Next Day",
            Some("2026-04-16T00:00:00Z"),
            "2026-04-16 00:00:00",
        );

        let (_, articles) = load_unmatched_articles(&conn, "2026-04-15", 14, None).unwrap();
        let titles: Vec<&str> = articles.iter().map(|a| a.title.as_str()).collect();
        assert_eq!(
            titles,
            vec!["Today End RFC", "Today End SQL", "Start Exact"]
        );
    }

    #[test]
    fn list_promotable_candidates_batches_top_3_samples_per_candidate_in_order() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://cand.example/rss",
            None,
            "Cand Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let mut art_ids = Vec::new();
        for (i, ts) in [
            "2026-04-10T10:00:00Z",
            "2026-04-11T10:00:00Z",
            "2026-04-12T10:00:00Z",
            "2026-04-13T10:00:00Z",
            "2026-04-14T10:00:00Z",
        ]
        .iter()
        .enumerate()
        {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, url, body_text, published_at, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, 'body', ?5, ?5)",
                params![f1, format!("a-{i}"), format!("Art {i}"), format!("https://cand.example/{i}"), ts],
            )
            .unwrap();
            art_ids.push(conn.last_insert_rowid());
        }

        // Create 2 promotable candidates.
        conn.execute(
            "INSERT INTO candidate_topics(label, normalized_label, seed_tags_json, hit_count, consecutive_days, feed_count, state, status, first_seen_date, last_seen_date)
             VALUES ('Cand A', 'cand a', '[]', 5, 3, 2, 'emerging', 'promotable', '2026-04-10', '2026-04-14')",
            [],
        )
        .unwrap();
        let c1 = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO candidate_topics(label, normalized_label, seed_tags_json, hit_count, consecutive_days, feed_count, state, status, first_seen_date, last_seen_date)
             VALUES ('Cand B', 'cand b', '[]', 4, 2, 2, 'emerging', 'promotable', '2026-04-10', '2026-04-14')",
            [],
        )
        .unwrap();
        let c2 = conn.last_insert_rowid();

        // Candidate 1: 5 articles with ties on score broken by published_at DESC.
        for (idx, score) in [(0, 0.5), (1, 0.9), (2, 0.9), (3, 0.7), (4, 0.8)] {
            conn.execute(
                "INSERT INTO candidate_topic_articles(candidate_id, article_id, score) VALUES (?1, ?2, ?3)",
                params![c1, art_ids[idx], score],
            )
            .unwrap();
        }
        // Candidate 2: 4 articles.
        for (idx, score) in [(0, 1.0), (1, 0.4), (2, 0.6), (3, 0.8)] {
            conn.execute(
                "INSERT INTO candidate_topic_articles(candidate_id, article_id, score) VALUES (?1, ?2, ?3)",
                params![c2, art_ids[idx], score],
            )
            .unwrap();
        }

        let resp = list_promotable_candidates(&conn).unwrap();
        assert_eq!(resp.candidates.len(), 2);

        let cand_a = resp.candidates.iter().find(|c| c.id == c1).unwrap();
        let a_titles: Vec<&str> = cand_a
            .sample_articles
            .iter()
            .map(|s| s.title.as_str())
            .collect();
        // Top 3 for c1: Art 2 (0.9, 04-12), Art 1 (0.9, 04-11), Art 4 (0.8, 04-14).
        assert_eq!(a_titles, vec!["Art 2", "Art 1", "Art 4"]);

        let cand_b = resp.candidates.iter().find(|c| c.id == c2).unwrap();
        let b_titles: Vec<&str> = cand_b
            .sample_articles
            .iter()
            .map(|s| s.title.as_str())
            .collect();
        // Top 3 for c2: Art 0 (1.0), Art 3 (0.8), Art 2 (0.6).
        assert_eq!(b_titles, vec!["Art 0", "Art 3", "Art 2"]);
    }
}
