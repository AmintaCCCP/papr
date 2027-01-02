//! Hybrid retrieval: Porter FTS5 + CJK trigram lexical search, in-memory
//! cosine vector search, Reciprocal Rank Fusion, and related-article
//! recommendations. Pure `rusqlite` + Rust — no native SQLite extension.

use crate::db;
use crate::embeddings::{dot_product, FlatVectorIndex};
use crate::error::AppResult;
use crate::models::ArticleSummary;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};

/// Related articles below this cosine similarity are not close enough to show
/// when vectors are isotropic (non-anisotropic fallback path).
pub const RELATED_MIN_SIMILARITY: f32 = 0.62;
/// Related articles below this mean-centered cosine similarity are dropped when
/// narrow-cone anisotropy is detected (calibrated for multilingual-e5-small).
pub const RELATED_CENTERED_MIN_SIMILARITY: f32 = 0.42;
/// Minimum candidate vectors required before corpus-level anisotropy detection
/// and mean-centering engage for related articles.
const ANISOTROPY_MIN_VECTORS: usize = 16;
/// Minimum embedding dimension required for narrow-cone anisotropy calibration
/// (preserves exact raw-cosine behavior on 2D/4D synthetic test fixtures).
const ANISOTROPY_MIN_DIM: usize = 8;
/// Corpus centroid L2 norm at or above which embeddings are treated as
/// narrow-cone anisotropic.
const ANISOTROPY_CENTROID_NORM_THRESHOLD: f32 = 0.50;
/// Minimum indexed vectors required before query-level robust Z-score filtering
/// engages for semantic/hybrid vector search.
const SEARCH_Z_MIN_VECTORS: usize = 20;
/// Median query-to-corpus cosine at or above which high-baseline anisotropy is
/// detected for a search query.
const SEARCH_ANISOTROPY_MEDIAN_FLOOR: f32 = 0.65;
/// Robust upper-tail Z-score threshold for hybrid vector search leg.
const SEARCH_ROBUST_Z_HYBRID: f32 = 1.5;
/// Robust upper-tail Z-score threshold for pure semantic search mode.
const SEARCH_ROBUST_Z_SEMANTIC: f32 = 1.75;
/// Floor on robust upper-tail scale `(p84.13 - median)` to avoid division noise.
const SEARCH_ROBUST_SCALE_FLOOR: f32 = 0.008;
/// Maximum sampled vectors when estimating query-level robust distribution.
const SEARCH_Z_SAMPLE_CAP: usize = 2048;
/// At most this many recommendations from any single feed, so one prolific
/// source cannot fill the whole strip.
pub const RELATED_MAX_PER_FEED: usize = 2;
/// Vector candidates below this cosine score are not worth fusing in hybrid
/// mode (`⌘K` still has lexical hits to fall back on).
pub const HYBRID_VECTOR_MIN_SIMILARITY: f32 = 0.45;
/// Pure semantic mode has no lexical safety net, so it is stricter.
pub const SEMANTIC_VECTOR_MIN_SIMILARITY: f32 = 0.52;
/// Reciprocal Rank Fusion constant (the standard 60 from the RRF paper).
const RRF_K: f64 = 60.0;
/// RRF leg weights from the PRD: lexical 0.55, semantic 0.45.
const RRF_LEXICAL_WEIGHT: f64 = 0.55;
const RRF_VECTOR_WEIGHT: f64 = 0.45;
/// Deterministic nudge for an exact title match.
const EXACT_TITLE_BOOST: f64 = 0.015;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMode {
    Hybrid,
    Exact,
    Semantic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridSearchHit {
    pub article: ArticleSummary,
    /// `"both"` | `"lexical"` | `"semantic"`.
    pub match_source: String,
    /// Cosine similarity 0..=100 when the vector leg surfaced this row.
    pub similarity_pct: Option<u8>,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedArticle {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub title: String,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub similarity_pct: u8,
}

/// Whether `c` is a CJK / Japanese kana / Hangul character.
pub(crate) fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF      // CJK Extension A
        | 0x4E00..=0x9FFF    // CJK Unified Ideographs
        | 0xF900..=0xFAFF    // CJK Compatibility Ideographs
        | 0x3040..=0x30FF    // Hiragana + Katakana
        | 0xAC00..=0xD7AF    // Hangul syllables
    )
}

/// Any CJK / Japanese kana / Hangul character means the porter tokenizer will
/// treat a whole sentence as one useless token, so route to trigram FTS.
pub fn contains_cjk(s: &str) -> bool {
    s.chars().any(is_cjk_char)
}

fn is_porter_indexable(term: &str) -> bool {
    !contains_cjk(term)
        && term
            .chars()
            .any(|c| c.is_alphabetic() || c.is_ascii_digit())
}

fn fts_phrase(input: &str) -> String {
    format!("\"{}\"", input.replace('"', "\"\""))
}

/// Trigram MATCH takes literal phrases, not Porter prefix terms.
fn trigram_query_terms(terms: &[&str]) -> String {
    if terms.is_empty() {
        "\"\"".into()
    } else {
        terms
            .iter()
            .map(|t| fts_phrase(t))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

pub(crate) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[derive(Debug, PartialEq, Eq)]
enum LexicalRoute<'a> {
    Fts {
        table: &'static str,
        match_expr: String,
        like_terms: Vec<&'a str>,
    },
    Like {
        terms: Vec<&'a str>,
    },
}

fn plan_lexical_route<'a>(conn: &Connection, query: &'a str) -> Option<LexicalRoute<'a>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Split like `porter_query_terms` does (on non-alphanumerics, not just
    // spaces), so "AI, Go" classifies "AI"/"Go" cleanly.
    let terms: Vec<&str> = trimmed
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    if terms.is_empty() {
        return None;
    }

    let mut non_cjk_terms: Vec<&str> = Vec::new();
    let mut long_cjk_terms: Vec<&str> = Vec::new();
    let mut short_or_other_terms: Vec<&str> = Vec::new();

    for &term in &terms {
        if contains_cjk(term) {
            if term.chars().count() >= 3 {
                long_cjk_terms.push(term);
            } else {
                short_or_other_terms.push(term);
            }
        } else if is_porter_indexable(term) {
            non_cjk_terms.push(term);
        } else {
            short_or_other_terms.push(term);
        }
    }

    // Pure non-CJK queries always route through Porter `articles_fts` regardless
    // of term length (`porter unicode61` natively indexes 1- and 2-char tokens).
    if long_cjk_terms.is_empty() && short_or_other_terms.is_empty() {
        return Some(LexicalRoute::Fts {
            table: "articles_fts",
            match_expr: porter_query_terms(&non_cjk_terms),
            like_terms: Vec::new(),
        });
    }

    // A read-only handle may point at a pre-v28 database (the CLI opens the
    // reader without migrating). Without the trigram table, CJK-only queries
    // fall back to the Porter index's substring scan rather than erroring.
    let has_trigram = db::has_trigram_fts(conn);

    // Queries with >=3-char CJK terms, no short CJK terms, and all non-CJK terms
    // >=3 chars run directly on `articles_fts_trigram`.
    if has_trigram
        && !long_cjk_terms.is_empty()
        && short_or_other_terms.is_empty()
        && non_cjk_terms.iter().all(|t| t.chars().count() >= 3)
    {
        return Some(LexicalRoute::Fts {
            table: "articles_fts_trigram",
            match_expr: trigram_query_terms(&terms),
            like_terms: Vec::new(),
        });
    }

    // Mixed queries that include indexable non-CJK terms: narrow candidates via
    // `articles_fts` first, then filter only those candidate rowids with `LIKE`
    // for the remaining CJK terms (also works on pre-v28 databases).
    if !non_cjk_terms.is_empty() {
        let mut remaining = Vec::with_capacity(long_cjk_terms.len() + short_or_other_terms.len());
        remaining.extend_from_slice(&long_cjk_terms);
        remaining.extend_from_slice(&short_or_other_terms);
        return Some(LexicalRoute::Fts {
            table: "articles_fts",
            match_expr: porter_query_terms(&non_cjk_terms),
            like_terms: remaining,
        });
    }

    // Mixed CJK queries combining >=3-char CJK terms with 1–2 char CJK terms:
    // narrow candidates via `articles_fts_trigram` first, then filter only those
    // candidate rowids with `LIKE`.
    if has_trigram && !long_cjk_terms.is_empty() {
        return Some(LexicalRoute::Fts {
            table: "articles_fts_trigram",
            match_expr: trigram_query_terms(&long_cjk_terms),
            like_terms: short_or_other_terms,
        });
    }

    // Fallback: no FTS5-indexable terms exist (pure 1–2 char CJK queries or
    // CJK-only queries on pre-v28 databases lacking `articles_fts_trigram`).
    Some(LexicalRoute::Like { terms })
}

struct LexicalQueryPlan {
    sql: String,
    params: Vec<rusqlite::types::Value>,
}

/// Bounded substring scan requiring every term. Used strictly when FTS
/// tokenizers cannot serve any term in the query (pure 1–2 character CJK
/// queries, or CJK-only queries on a pre-v28 database lacking
/// `articles_fts_trigram`). It reads the Porter index, which holds the
/// effective body (extracted full text where present), and is available on
/// every schema version.
fn build_like_terms_plan(terms: &[&str], limit: i64) -> LexicalQueryPlan {
    let mut sql = String::from(
        "SELECT fts.rowid
         FROM articles_fts fts
         JOIN articles a ON a.id = fts.rowid
         WHERE ",
    );
    for (index, _) in terms.iter().enumerate() {
        if index > 0 {
            sql.push_str(" AND ");
        }
        let p = index + 1;
        sql.push_str(&format!(
            "(fts.title LIKE ?{p} ESCAPE '\\' OR fts.body LIKE ?{p} ESCAPE '\\')"
        ));
    }
    sql.push_str(&format!(
        " ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC LIMIT ?{}",
        terms.len() + 1
    ));
    let mut params: Vec<rusqlite::types::Value> = terms
        .iter()
        .map(|term| rusqlite::types::Value::Text(format!("%{}%", escape_like(term))))
        .collect();
    params.push(rusqlite::types::Value::Integer(limit));
    LexicalQueryPlan { sql, params }
}

/// FTS5 inverted-index lookup with optional `LIKE` post-filters applied only to
/// the matched candidate `rowid`s (used for mixed queries combining FTS5-indexable
/// terms with short CJK terms).
fn build_fts_with_like_plan(
    fts_table: &str,
    match_expr: String,
    like_terms: &[&str],
    limit: i64,
) -> LexicalQueryPlan {
    let mut sql = format!(
        "SELECT fts.rowid
         FROM {fts_table} fts
         WHERE {fts_table} MATCH ?1"
    );
    let mut params = vec![rusqlite::types::Value::Text(match_expr)];
    for (index, term) in like_terms.iter().enumerate() {
        let p = index + 2;
        sql.push_str(&format!(
            " AND (fts.title LIKE ?{p} ESCAPE '\\' OR fts.body LIKE ?{p} ESCAPE '\\')"
        ));
        params.push(rusqlite::types::Value::Text(format!(
            "%{}%",
            escape_like(term)
        )));
    }
    let limit_p = like_terms.len() + 2;
    sql.push_str(&format!(" ORDER BY fts.rank LIMIT ?{limit_p}"));
    params.push(rusqlite::types::Value::Integer(limit));
    LexicalQueryPlan { sql, params }
}

fn build_lexical_query_plan(
    conn: &Connection,
    query: &str,
    limit: i64,
) -> Option<LexicalQueryPlan> {
    if limit <= 0 {
        return None;
    }
    match plan_lexical_route(conn, query)? {
        LexicalRoute::Fts {
            table,
            match_expr,
            like_terms,
        } => Some(build_fts_with_like_plan(
            table,
            match_expr,
            &like_terms,
            limit,
        )),
        LexicalRoute::Like { terms } => Some(build_like_terms_plan(&terms, limit)),
    }
}

/// Build an anonymous-placeholder (`?`) `WHERE` clause fragment matching
/// `articles a` against free-text terms using the same FTS5 / trigram / LIKE
/// planner as [`lexical_search_ranked`], without `ORDER BY` or `LIMIT`.
///
/// Used by `saved_views` so free-text terms compose safely inside parameterized
/// SQL `WHERE` clauses alongside structured DSL predicates.
pub(crate) fn build_lexical_where_clause(
    conn: &Connection,
    query: &str,
) -> Option<(String, Vec<rusqlite::types::Value>)> {
    match plan_lexical_route(conn, query)? {
        LexicalRoute::Fts {
            table,
            match_expr,
            like_terms,
        } => {
            let mut sql =
                format!("a.id IN (SELECT fts.rowid FROM {table} fts WHERE {table} MATCH ?");
            let mut params = vec![rusqlite::types::Value::Text(match_expr)];
            for term in like_terms {
                sql.push_str(" AND (fts.title LIKE ? ESCAPE '\\' OR fts.body LIKE ? ESCAPE '\\')");
                let pat = format!("%{}%", escape_like(term));
                params.push(rusqlite::types::Value::Text(pat.clone()));
                params.push(rusqlite::types::Value::Text(pat));
            }
            sql.push(')');
            Some((sql, params))
        }
        LexicalRoute::Like { terms } => {
            let mut clauses = Vec::with_capacity(terms.len());
            let mut params = Vec::with_capacity(terms.len() * 2);
            for term in terms {
                clauses.push(
                    "(a.title LIKE ? ESCAPE '\\' OR COALESCE(a.body_text, '') LIKE ? ESCAPE '\\')",
                );
                let pat = format!("%{}%", escape_like(term));
                params.push(rusqlite::types::Value::Text(pat.clone()));
                params.push(rusqlite::types::Value::Text(pat));
            }
            Some((format!("({})", clauses.join(" AND ")), params))
        }
    }
}

/// Lexical search over both indexes, ranked 1-based.
///
/// * Pure non-CJK queries always use Porter `articles_fts` (stemming + prefix),
///   including 1–2 character Latin/numeric terms such as `"AI"` or `"Go"`.
/// * CJK queries made only of ≥3-character terms use `articles_fts_trigram`
///   (substring semantics) when available.
/// * Mixed queries that combine indexable non-CJK or ≥3-character CJK terms
///   with short CJK terms pre-filter via FTS5 and apply `LIKE` only to matched
///   candidate `rowid`s.
/// * Full-corpus `LIKE` fallback is restricted to queries with no FTS5-indexable
///   terms (pure 1–2 character CJK queries or pre-v28 read-only databases).
pub fn lexical_search_ranked(
    conn: &Connection,
    query: &str,
    limit: usize,
) -> AppResult<Vec<(i64, usize)>> {
    let Some(plan) = build_lexical_query_plan(conn, query, limit as i64) else {
        return Ok(Vec::new());
    };
    let mut stmt = conn.prepare(&plan.sql)?;
    let ids = stmt
        .query_map(rusqlite::params_from_iter(plan.params), |r| {
            r.get::<_, i64>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids
        .into_iter()
        .enumerate()
        .map(|(index, id)| (id, index + 1))
        .collect())
}

/// The same AND-join prefix query `db::list_articles` uses, kept local so this
/// module has no private-helper dependency.
fn porter_query_terms(terms: &[&str]) -> String {
    if terms.is_empty() {
        "\"\"".into()
    } else {
        terms
            .iter()
            .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

thread_local! {
    static LAST_SORTED_CANDIDATES: Cell<usize> = const { Cell::new(0) };
}

/// Diagnostic hook for tests to assert that bounded top-K selection did not
/// fall back to sorting more than `K_cap` candidates on clean data.
#[doc(hidden)]
pub fn last_sorted_candidates() -> usize {
    LAST_SORTED_CANDIDATES.with(Cell::get)
}

/// Candidate ordered so `BinaryHeap` (a max-heap) keeps the **worst** element
/// at the root for `O(log K)` eviction, while ascending `sort_unstable()`
/// produces the exact best-first order:
/// `b.similarity.total_cmp(&a.similarity).then_with(|| a.id.cmp(&b.id))`.
#[derive(Debug, Clone, Copy)]
struct HeapCandidate {
    id: i64,
    similarity: f32,
}

impl PartialEq for HeapCandidate {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id && self.similarity.total_cmp(&other.similarity).is_eq()
    }
}

impl Eq for HeapCandidate {}

impl Ord for HeapCandidate {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .similarity
            .total_cmp(&self.similarity)
            .then_with(|| self.id.cmp(&other.id))
    }
}

impl PartialOrd for HeapCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn percentile_sorted_f32(sorted: &[f32], p: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = p.clamp(0.0, 1.0) * ((sorted.len() - 1) as f32);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sorted[lo]
    } else {
        let frac = pos - (lo as f32);
        sorted[lo] + (sorted[hi] - sorted[lo]) * frac
    }
}

/// Estimate an effective minimum similarity threshold for `query_vec` over
/// `index`. When the index is sufficiently large, high-dimensional, and
/// exhibits high-baseline anisotropy (`median >= 0.65`), raises the floor to
/// `median + z_cut * upper_scale` so unrelated queries do not pass 100% noise.
fn calibrated_query_min_similarity(
    index: &FlatVectorIndex,
    query_vec: &[f32],
    base_min_similarity: f32,
) -> f32 {
    let n = index.len();
    let dim = index.dim();
    if n < SEARCH_Z_MIN_VECTORS || dim < ANISOTROPY_MIN_DIM || dim != query_vec.len() {
        return base_min_similarity;
    }
    let stride = (n / SEARCH_Z_SAMPLE_CAP).max(1);
    let mut sims: Vec<f32> = Vec::with_capacity(n.min(SEARCH_Z_SAMPLE_CAP));
    for (_, vec) in index.iter().step_by(stride).take(SEARCH_Z_SAMPLE_CAP) {
        if vec.len() == dim {
            let s = dot_product(query_vec, vec);
            if s.is_finite() {
                sims.push(s);
            }
        }
    }
    if sims.len() < SEARCH_Z_MIN_VECTORS {
        return base_min_similarity;
    }
    sims.sort_by(|a, b| a.total_cmp(b));
    let median = percentile_sorted_f32(&sims, 0.50);
    if median < SEARCH_ANISOTROPY_MEDIAN_FLOOR {
        return base_min_similarity;
    }
    let p84 = percentile_sorted_f32(&sims, 0.8413);
    let upper_scale = (p84 - median).max(SEARCH_ROBUST_SCALE_FLOOR);
    let z_cut = if base_min_similarity >= SEMANTIC_VECTOR_MIN_SIMILARITY {
        SEARCH_ROBUST_Z_SEMANTIC
    } else {
        SEARCH_ROBUST_Z_HYBRID
    };
    base_min_similarity.max(median + z_cut * upper_scale)
}

/// Maintain a bounded top-K heap over an iterator of pre-scored `(id, similarity)`
/// pairs, dropping NaNs and candidates below `min_similarity`.
fn top_k_from_scored_iter(
    iter: impl Iterator<Item = (i64, f32)>,
    min_similarity: f32,
    k_cap: usize,
    after: Option<HeapCandidate>,
) -> (Vec<HeapCandidate>, usize) {
    if k_cap == 0 {
        return (Vec::new(), 0);
    }
    let mut heap: BinaryHeap<HeapCandidate> = BinaryHeap::with_capacity(k_cap.min(1024));
    let mut qualifying = 0usize;
    for (id, similarity) in iter {
        // Not plain `<`: a NaN (a corrupt vector) compares false against the
        // threshold and `total_cmp` then orders it above every real score, so
        // it would head the ranking instead of being dropped as the full sort
        // dropped it.
        if similarity.is_nan() || similarity < min_similarity {
            continue;
        }
        let candidate = HeapCandidate { id, similarity };
        if let Some(cursor) = after {
            if candidate <= cursor {
                continue;
            }
        }
        qualifying += 1;
        if heap.len() < k_cap {
            heap.push(candidate);
        } else if let Some(mut worst) = heap.peek_mut() {
            if candidate < *worst {
                *worst = candidate;
            }
        }
    }
    let mut sorted = heap.into_vec();
    sorted.sort_unstable();
    (sorted, qualifying)
}

/// Maintain a bounded top-K heap over an iterator of `(id, vec)` pairs,
/// skipping dimension mismatches and candidates below `min_similarity`.
///
/// When `after` is `Some(cursor)`, only candidates strictly worse than `cursor`
/// are considered, allowing callers to widen past an exhausted initial `k_cap`
/// batch without re-evaluating earlier candidates.
///
/// Returns `(sorted_best_first, total_qualifying_seen_in_pass)`.
fn top_k_from_iter<'a>(
    query_vec: &[f32],
    iter: impl Iterator<Item = (i64, &'a [f32])>,
    min_similarity: f32,
    k_cap: usize,
    after: Option<HeapCandidate>,
) -> (Vec<HeapCandidate>, usize) {
    if k_cap == 0 || query_vec.is_empty() {
        return (Vec::new(), 0);
    }
    let dim = query_vec.len();
    top_k_from_scored_iter(
        iter.filter(|(_, vec)| vec.len() == dim)
            .map(|(id, vec)| (id, dot_product(query_vec, vec))),
        min_similarity,
        k_cap,
        after,
    )
}

fn to_ranks(scored: Vec<(i64, f32)>) -> Vec<(i64, usize, f32)> {
    scored
        .into_iter()
        .enumerate()
        .map(|(index, (id, similarity))| (id, index + 1, similarity))
        .collect()
}

/// Rank vectors in an in-memory [`FlatVectorIndex`] against a query vector,
/// trusting only rows that still describe their article in `conn`.
///
/// Uses a bounded min-heap of size `K_cap` (`O(N log K_cap)`). If stale rows
/// exhaust the initial heap before reaching `limit`, `K_cap` widens
/// automatically over the remaining lower-ranked candidates so results match a
/// full sort exactly.
pub fn vector_ranks_from_flat_index(
    conn: &Connection,
    model_id: &str,
    index: &FlatVectorIndex,
    query_vec: &[f32],
    limit: usize,
    min_similarity: f32,
) -> AppResult<Vec<(i64, usize, f32)>> {
    LAST_SORTED_CANDIDATES.with(|c| c.set(0));
    if limit == 0 || query_vec.is_empty() || index.dim() != query_vec.len() || index.is_empty() {
        return Ok(Vec::new());
    }
    let effective_min_similarity =
        calibrated_query_min_similarity(index, query_vec, min_similarity);
    let mut kept = Vec::with_capacity(limit);
    let mut k_cap = limit.saturating_mul(2).max(16);
    let mut cursor: Option<HeapCandidate> = None;
    let mut total_sorted = 0usize;

    loop {
        let (batch, qualifying) = top_k_from_iter(
            query_vec,
            index.iter(),
            effective_min_similarity,
            k_cap,
            cursor,
        );
        total_sorted += batch.len();
        if batch.is_empty() {
            break;
        }
        let last_in_batch = *batch.last().unwrap();
        let ids: Vec<i64> = batch.iter().map(|c| c.id).collect();
        let mut current = CurrentVectors::new(conn, model_id);
        for (idx, candidate) in batch.into_iter().enumerate() {
            if kept.len() == limit {
                break;
            }
            if current.is_current(&ids, idx, limit.max(1))? {
                kept.push((candidate.id, candidate.similarity));
            }
        }
        if kept.len() == limit || qualifying <= k_cap {
            break;
        }
        cursor = Some(last_in_batch);
        k_cap = k_cap.saturating_mul(2);
    }

    LAST_SORTED_CANDIDATES.with(|c| c.set(total_sorted));
    Ok(to_ranks(kept))
}

/// Rank vectors over the whole index for `model_id` against a query vector,
/// trusting only rows that still describe their article. Loads vectors into one
/// contiguous [`FlatVectorIndex`] buffer and runs bounded top-K selection.
pub fn vector_ranks_from_index(
    conn: &Connection,
    model_id: &str,
    query_vec: &[f32],
    limit: usize,
    min_similarity: f32,
) -> AppResult<Vec<(i64, usize, f32)>> {
    let index = db::load_flat_embeddings_for_model(conn, model_id)?;
    vector_ranks_from_flat_index(conn, model_id, &index, query_vec, limit, min_similarity)
}

/// Tells which rows of a rank-ordered candidate list still hold a vector for
/// their article's current content. A stale row must not score, but the check
/// hashes an article, so it runs one chunk at a time and only as far as the
/// caller walks.
struct CurrentVectors<'a> {
    conn: &'a Connection,
    model_id: String,
    current: HashSet<i64>,
    checked_through: usize,
}

impl<'a> CurrentVectors<'a> {
    fn new(conn: &'a Connection, model_id: &str) -> Self {
        Self {
            conn,
            model_id: model_id.to_string(),
            current: HashSet::new(),
            checked_through: 0,
        }
    }

    /// Whether `ids[index]` is current. The `chunk` candidates from `index`
    /// on are looked up together the first time the walk reaches them.
    fn is_current(&mut self, ids: &[i64], index: usize, chunk: usize) -> AppResult<bool> {
        if index >= self.checked_through {
            let end = (index + chunk).min(ids.len());
            self.current = db::fresh_embedding_ids(self.conn, &self.model_id, &ids[index..end])?;
            self.checked_through = end;
        }
        Ok(self.current.contains(&ids[index]))
    }
}

/// Fuse the two ranked lists. Returns `(id, match_source, similarity_pct, score)`
/// sorted best first. Exact title matches also land in the lexical leg (even
/// if the FTS query itself missed them) and get a deterministic boost.
pub fn rrf_fuse(
    lexical_ranks: &[(i64, usize)],
    vector_ranks: &[(i64, usize, f32)],
    exact_title_ids: &HashSet<i64>,
    lexical_active: bool,
    limit: usize,
) -> Vec<(i64, String, Option<u8>, f64)> {
    #[derive(Default)]
    struct Fused {
        score: f64,
        lexical: bool,
        semantic: Option<f32>,
    }
    let mut fused: HashMap<i64, Fused> = HashMap::new();
    for &(id, rank) in lexical_ranks {
        let entry = fused.entry(id).or_default();
        entry.score += RRF_LEXICAL_WEIGHT / (RRF_K + rank as f64);
        entry.lexical = true;
    }
    for &(id, rank, similarity) in vector_ranks {
        let entry = fused.entry(id).or_default();
        entry.score += RRF_VECTOR_WEIGHT / (RRF_K + rank as f64);
        entry.semantic = Some(similarity);
    }
    for &id in exact_title_ids {
        let entry = fused.entry(id).or_default();
        entry.score += EXACT_TITLE_BOOST;
        // The boost is a tie-breaker, not evidence of a lexical match: in
        // pure-semantic mode no lexical query ran, so a boosted row must stay
        // labelled `semantic` rather than `both`.
        if lexical_active {
            entry.lexical = true;
        }
    }

    let mut ranked: Vec<(i64, String, Option<u8>, f64)> = fused
        .into_iter()
        .map(|(id, entry)| {
            let source = if entry.lexical && entry.semantic.is_some() {
                "both"
            } else if entry.lexical {
                "lexical"
            } else {
                "semantic"
            };
            let pct = entry
                .semantic
                .map(|s| (s.clamp(0.0, 1.0) * 100.0).round() as u8);
            (id, source.to_string(), pct, entry.score)
        })
        .collect();
    ranked.sort_by(|a, b| b.3.total_cmp(&a.3).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(limit);
    ranked
}

/// Hydrate fused ranks into article summaries, preserving the fused order.
pub fn build_hits(
    conn: &Connection,
    lexical_ranks: &[(i64, usize)],
    vector_ranks: &[(i64, usize, f32)],
    exact_title_ids: &HashSet<i64>,
    lexical_active: bool,
    limit: usize,
) -> AppResult<Vec<HybridSearchHit>> {
    let fused = rrf_fuse(
        lexical_ranks,
        vector_ranks,
        exact_title_ids,
        lexical_active,
        limit,
    );
    let ids: Vec<i64> = fused.iter().map(|(id, ..)| *id).collect();
    let mut summaries: HashMap<i64, ArticleSummary> = db::article_summaries_by_ids(conn, &ids)?
        .into_iter()
        .map(|summary| (summary.id, summary))
        .collect();
    Ok(fused
        .into_iter()
        .filter_map(|(id, match_source, similarity_pct, score)| {
            summaries.remove(&id).map(|article| HybridSearchHit {
                article,
                match_source,
                similarity_pct,
                score,
            })
        })
        .collect())
}

/// Compute mean-centered cosine similarity between an already L2-normalized
/// centered target vector and `(vec - centroid)` without heap allocation.
#[inline]
fn centered_cosine(centered_target: &[f32], centroid: &[f32], vec: &[f32]) -> f32 {
    let mut dot = 0.0f32;
    let mut norm_sq = 0.0f32;
    for ((&ct, &mu), &x) in centered_target.iter().zip(centroid).zip(vec) {
        let d = x - mu;
        dot += ct * d;
        norm_sq += d * d;
    }
    let norm = norm_sq.sqrt();
    if norm > 1e-12 {
        dot / norm
    } else {
        0.0
    }
}

/// Detect narrow-cone anisotropy over `make_iter()`. Returns
/// `Some((centroid, centered_target))` when `n >= ANISOTROPY_MIN_VECTORS`,
/// `dim >= ANISOTROPY_MIN_DIM`, and `||centroid||_2 >= ANISOTROPY_CENTROID_NORM_THRESHOLD`.
fn detect_anisotropic_centering<'a, F, I>(
    target_vec: &[f32],
    make_iter: &F,
) -> Option<(Vec<f32>, Vec<f32>)>
where
    F: Fn() -> I,
    I: Iterator<Item = (i64, &'a [f32])>,
{
    let dim = target_vec.len();
    if dim < ANISOTROPY_MIN_DIM {
        return None;
    }
    let mut centroid = vec![0.0f32; dim];
    let mut count = 0usize;
    for (_, vec) in make_iter() {
        if vec.len() != dim {
            continue;
        }
        for (acc, &x) in centroid.iter_mut().zip(vec) {
            *acc += x;
        }
        count += 1;
    }
    if count < ANISOTROPY_MIN_VECTORS {
        return None;
    }
    let inv = 1.0 / (count as f32);
    for c in &mut centroid {
        *c *= inv;
    }
    let centroid_norm = dot_product(&centroid, &centroid).sqrt();
    if !centroid_norm.is_finite() || centroid_norm < ANISOTROPY_CENTROID_NORM_THRESHOLD {
        return None;
    }
    // `dot(target_vec, centroid)` equals the mean raw cosine similarity of
    // `target_vec` to the entire corpus. Only activate mean-centering when
    // that corpus-wide baseline genuinely sits in narrow-cone territory
    // (>= 0.72, well above the raw 0.62 threshold; e.g. ~0.81 on multilingual-e5).
    let target_mean_raw_cos = dot_product(target_vec, &centroid);
    if !target_mean_raw_cos.is_finite() || target_mean_raw_cos < 0.72 {
        return None;
    }
    let mut centered_target: Vec<f32> = target_vec
        .iter()
        .zip(&centroid)
        .map(|(&x, &mu)| x - mu)
        .collect();
    let target_norm = dot_product(&centered_target, &centered_target).sqrt();
    if !target_norm.is_finite() || target_norm <= 1e-12 {
        return None;
    }
    for x in &mut centered_target {
        *x /= target_norm;
    }
    Some((centroid, centered_target))
}

fn find_related_from_source<'a, F, I>(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    target_vec: &[f32],
    limit: usize,
    make_iter: F,
) -> AppResult<Vec<RelatedArticle>>
where
    F: Fn() -> I,
    I: Iterator<Item = (i64, &'a [f32])>,
{
    LAST_SORTED_CANDIDATES.with(|c| c.set(0));
    if limit == 0 || target_vec.is_empty() {
        return Ok(Vec::new());
    }
    let siblings = db::dedup_sibling_article_ids(conn, target_id)?;
    let centering = detect_anisotropic_centering(target_vec, &make_iter);
    let mut per_feed: HashMap<i64, usize> = HashMap::new();
    let mut out = Vec::with_capacity(limit);
    let mut stmt = conn.prepare(
        "SELECT a.feed_id, f.title, a.title, a.published_at, a.is_read, a.is_starred
         FROM articles a JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?1",
    )?;

    let mut k_cap = limit.saturating_mul(4).max(32);
    let mut cursor: Option<HeapCandidate> = None;
    let mut total_sorted = 0usize;
    let dim = target_vec.len();

    loop {
        let (batch, qualifying) = if let Some((ref centroid, ref centered_target)) = centering {
            top_k_from_scored_iter(
                make_iter().filter_map(|(id, vec)| {
                    if id == target_id || siblings.contains(&id) || vec.len() != dim {
                        return None;
                    }
                    Some((id, centered_cosine(centered_target, centroid, vec)))
                }),
                RELATED_CENTERED_MIN_SIMILARITY,
                k_cap,
                cursor,
            )
        } else {
            top_k_from_iter(
                target_vec,
                make_iter().filter(|(id, _)| *id != target_id && !siblings.contains(id)),
                RELATED_MIN_SIMILARITY,
                k_cap,
                cursor,
            )
        };
        total_sorted += batch.len();
        if batch.is_empty() {
            break;
        }
        let last_in_batch = *batch.last().unwrap();
        let ids: Vec<i64> = batch.iter().map(|c| c.id).collect();
        let mut current = CurrentVectors::new(conn, model_id);

        for (index, candidate) in batch.into_iter().enumerate() {
            if out.len() >= limit {
                break;
            }
            let id = candidate.id;
            let similarity = candidate.similarity;
            let row = stmt
                .query_row(params![id], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, bool>(4)?,
                        r.get::<_, bool>(5)?,
                    ))
                })
                .optional()?;
            let Some((feed_id, feed_title, title, published_at, is_read, is_starred)) = row else {
                continue;
            };
            let seen = per_feed.entry(feed_id).or_insert(0);
            if *seen >= RELATED_MAX_PER_FEED {
                continue;
            }
            // Hashing is the expensive check, so it runs last: only a row that is
            // about to be returned is checked, never the rows a feed cap skips.
            if !current.is_current(&ids, index, limit.max(1))? {
                continue;
            }
            *seen += 1;
            let similarity_pct = if centering.is_some() {
                let norm = ((similarity - RELATED_CENTERED_MIN_SIMILARITY)
                    / (1.0 - RELATED_CENTERED_MIN_SIMILARITY))
                    .clamp(0.0, 1.0);
                ((0.62 + norm * 0.38) * 100.0).round() as u8
            } else {
                (similarity.clamp(0.0, 1.0) * 100.0).round() as u8
            };
            out.push(RelatedArticle {
                id,
                feed_id,
                feed_title,
                title,
                published_at,
                is_read,
                is_starred,
                similarity_pct,
            });
        }

        if out.len() >= limit || qualifying <= k_cap {
            break;
        }
        cursor = Some(last_in_batch);
        k_cap = k_cap.saturating_mul(2);
    }

    LAST_SORTED_CANDIDATES.with(|c| c.set(total_sorted));
    Ok(out)
}

/// Score a contiguous [`FlatVectorIndex`] against one target article's vector,
/// filtering self, dedup siblings, weak matches, stale rows and same-feed
/// flooding using a bounded top-K heap with automatic widening.
pub fn find_related_from_flat_index(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    target_vec: &[f32],
    index: &FlatVectorIndex,
    limit: usize,
) -> AppResult<Vec<RelatedArticle>> {
    if index.dim() != target_vec.len() || index.is_empty() {
        LAST_SORTED_CANDIDATES.with(|c| c.set(0));
        return Ok(Vec::new());
    }
    find_related_from_source(conn, model_id, target_id, target_vec, limit, || {
        index.iter()
    })
}

use rusqlite::OptionalExtension;

fn related_articles_with_index_in_tx(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    index: &FlatVectorIndex,
    limit: usize,
) -> AppResult<Vec<RelatedArticle>> {
    let Some(target_vec) = index.vector_for(target_id) else {
        LAST_SORTED_CANDIDATES.with(|c| c.set(0));
        return Ok(Vec::new());
    };
    // A vector computed from an older title/body/feed is not a description of
    // the article the reader is looking at: comparing against it would surface
    // neighbours of the previous text. Report none until the indexer catches up.
    if !db::fresh_embedding_ids(conn, model_id, &[target_id])?.contains(&target_id) {
        LAST_SORTED_CANDIDATES.with(|c| c.set(0));
        return Ok(Vec::new());
    }
    find_related_from_flat_index(conn, model_id, target_id, target_vec, index, limit)
}

/// Related articles for one article using a warm [`FlatVectorIndex`], avoiding
/// full-table SQLite BLOB reads while keeping staleness validation and article
/// hydration inside the same read transaction.
pub fn related_articles_with_index(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    index: &FlatVectorIndex,
    limit: usize,
) -> AppResult<Vec<RelatedArticle>> {
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        related_articles_with_index_in_tx(&tx, model_id, target_id, index, limit)
    } else {
        related_articles_with_index_in_tx(conn, model_id, target_id, index, limit)
    }
}

/// Related articles for one article, using only vectors already in the DB.
/// Returns an empty list when the article has not been embedded yet.
pub fn related_articles(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    limit: usize,
) -> AppResult<Vec<RelatedArticle>> {
    // One read snapshot for the target vector, the candidate vectors, the
    // current hashes and the result summaries. In WAL a reader's lock does not
    // stop a writer from committing, so separate reads can validate a new
    // vector row while still ranking similarities computed from the old one.
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    if !db::fresh_embedding_ids(conn, model_id, &[target_id])?.contains(&target_id) {
        LAST_SORTED_CANDIDATES.with(|c| c.set(0));
        return Ok(Vec::new());
    }
    let index = db::load_flat_embeddings_for_model(conn, model_id)?;
    let Some(target_vec) = index.vector_for(target_id) else {
        LAST_SORTED_CANDIDATES.with(|c| c.set(0));
        return Ok(Vec::new());
    };
    find_related_from_flat_index(conn, model_id, target_id, target_vec, &index, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::path::PathBuf;

    /// Rank cached vectors against a query vector. Dimension-mismatched rows
    /// are skipped, not scored as zero.
    fn vector_ranks_for_query(
        query_vec: &[f32],
        all_vecs: &[(i64, Vec<f32>)],
        limit: usize,
        min_similarity: f32,
    ) -> Vec<(i64, usize, f32)> {
        let (top, _) = top_k_from_iter(
            query_vec,
            all_vecs.iter().map(|(id, vec)| (*id, vec.as_slice())),
            min_similarity,
            limit,
            None,
        );
        LAST_SORTED_CANDIDATES.with(|c| c.set(top.len()));
        to_ranks(top.into_iter().map(|c| (c.id, c.similarity)).collect())
    }

    struct TempDb {
        path: PathBuf,
    }

    impl TempDb {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "papr-search-{tag}-{}-{nanos}.db",
                std::process::id()
            ));
            Self { path }
        }
        fn open(&self) -> Connection {
            db::open(&self.path).expect("open test db")
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
            let _ = std::fs::remove_file(self.path.with_extension("db-wal"));
            let _ = std::fs::remove_file(self.path.with_extension("db-shm"));
        }
    }

    fn seed(conn: &Connection, feed_title: &str) -> i64 {
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES (?1, ?2)",
            params![format!("https://{feed_title}.example/feed"), feed_title],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn add_article(conn: &Connection, feed_id: i64, title: &str, body: &str) -> i64 {
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text, content_html,
                                  published_at, is_read, is_starred)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), 0, 0)",
            params![
                feed_id,
                format!("{title}-{}", conn.last_insert_rowid()),
                title,
                body,
                format!("<p>{body}</p>")
            ],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        db::sync_article_fts(conn, id, title, body).unwrap();
        id
    }

    /// Store a test vector with the content hash the guarded upsert expects.
    fn seed_vector(conn: &Connection, id: i64, model: &str, vec: &[f32]) {
        let (title, feed_title, body): (String, String, String) = conn
            .query_row(
                "SELECT a.title, f.title, COALESCE(fts.body, a.body_text, '')
                 FROM articles a
                 JOIN feeds f ON f.id = a.feed_id
                 LEFT JOIN articles_fts fts ON fts.rowid = a.id
                 WHERE a.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let hash = crate::embeddings::content_hash_for_embedding(&title, &feed_title, &body);
        db::upsert_article_embedding(
            conn,
            id,
            model,
            vec.len(),
            &hash,
            &crate::embeddings::encode_f32_le(vec),
        )
        .unwrap();
    }

    #[test]
    fn cjk_search_trigram_and_short_query_fallback() {
        let tmp = TempDb::new("cjk");
        let conn = tmp.open();
        let feed = seed(&conn, "tech");
        add_article(
            &conn,
            feed,
            "端侧推理的工程实践",
            "本文讨论手机端模型的部署",
        );
        add_article(&conn, feed, "大模型幻觉", "关于芯片与算力的思考");
        add_article(
            &conn,
            feed,
            "Replacing Redis queues",
            "production queues with SQLite",
        );
        add_article(&conn, feed, "芯片 AI 的未来", "on-device AI");

        // 4-char Chinese query → trigram.
        let hits = lexical_search_ranked(&conn, "端侧推理", 10).unwrap();
        assert_eq!(hits.len(), 1);
        // 2-char Chinese query → LIKE fallback.
        let hits = lexical_search_ranked(&conn, "芯片", 10).unwrap();
        assert_eq!(hits.len(), 2);
        // Mixed CJK/ASCII where each term is < 3 chars: trigram MATCH would
        // return nothing, so the per-term LIKE path must require both.
        let hits = lexical_search_ranked(&conn, "芯片 AI", 10).unwrap();
        assert_eq!(hits.len(), 1);
        let title: String = conn
            .query_row(
                "SELECT title FROM articles WHERE id = ?1",
                params![hits[0].0],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "芯片 AI 的未来");
        // English stemming → porter FTS.
        let hits = lexical_search_ranked(&conn, "queue", 10).unwrap();
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn rrf_fusion_boosts_dual_hits_and_exact_title() {
        let lexical = vec![(1, 1), (2, 2)];
        let vector = vec![(3, 1, 0.9), (2, 2, 0.8)];
        let exact = HashSet::from([2]);
        let fused = rrf_fuse(&lexical, &vector, &exact, true, 10);
        assert_eq!(fused[0].0, 2, "dual hit + exact title ranks first");
        assert_eq!(fused[0].1, "both");
        assert_eq!(fused[0].2, Some(80));
        let semantic_only = fused.iter().find(|row| row.0 == 3).unwrap();
        assert_eq!(semantic_only.1, "semantic");
        let lexical_only = fused.iter().find(|row| row.0 == 1).unwrap();
        assert_eq!(lexical_only.1, "lexical");
        // PRD weights: lexical 0.55, semantic 0.45, exact-title nudge 0.015.
        let dual_expected = 0.55 / 62.0 + 0.45 / 62.0 + 0.015;
        assert!((fused[0].3 - dual_expected).abs() < 1e-9);
        assert!((semantic_only.3 - 0.45 / 61.0).abs() < 1e-9);
        assert!((lexical_only.3 - 0.55 / 61.0).abs() < 1e-9);

        // Pure semantic mode: the exact-title boost still applies, but it must
        // not relabel a semantic hit as `both` (no lexical query ran).
        let semantic_exact = HashSet::from([3]);
        let fused = rrf_fuse(&[], &vector, &semantic_exact, false, 10);
        let boosted = fused.iter().find(|row| row.0 == 3).unwrap();
        assert_eq!(boosted.1, "semantic");
    }

    #[test]
    fn vector_ranks_honour_the_mode_similarity_threshold() {
        let query = [1.0f32, 0.0];
        let vecs = vec![
            (1, vec![1.0f32, 0.0]),        // 1.00
            (2, vec![0.50f32, 0.8660254]), // 0.50
            (3, vec![0.30f32, 0.9539392]), // 0.30
        ];
        let hybrid = vector_ranks_for_query(&query, &vecs, 10, HYBRID_VECTOR_MIN_SIMILARITY);
        assert_eq!(
            hybrid.iter().map(|(id, ..)| *id).collect::<Vec<_>>(),
            vec![1, 2],
            "hybrid keeps >= 0.45 but drops 0.30"
        );
        let semantic = vector_ranks_for_query(&query, &vecs, 10, SEMANTIC_VECTOR_MIN_SIMILARITY);
        assert_eq!(
            semantic.iter().map(|(id, ..)| *id).collect::<Vec<_>>(),
            vec![1],
            "semantic mode drops anything below 0.52"
        );
    }

    #[test]
    fn related_articles_filters_self_dedup_siblings_and_caps_same_feed() {
        let tmp = TempDb::new("related");
        let conn = tmp.open();
        let feed_a = seed(&conn, "a");
        let feed_b = seed(&conn, "b");
        let feed_c = seed(&conn, "c");
        let target = add_article(&conn, feed_a, "target", "target body");

        let mut articles = Vec::new();
        // Four same-feed near-duplicates: only two may survive the cap.
        for i in 0..4 {
            articles.push(add_article(
                &conn,
                feed_a,
                &format!("same feed {i}"),
                &format!("body {i}"),
            ));
        }
        let other_feed = add_article(&conn, feed_b, "other feed", "other body");
        let dedup_sibling = add_article(&conn, feed_c, "dedup sibling", "sibling body");
        let weak = add_article(&conn, feed_c, "weak", "weak body");

        let model = "test-model";
        seed_vector(&conn, target, model, &[1.0f32, 0.0]);
        for (index, id) in articles.iter().enumerate() {
            seed_vector(&conn, *id, model, &[0.99f32, (index as f32) * 0.001]);
        }
        seed_vector(&conn, other_feed, model, &[0.95f32, 0.0]);
        seed_vector(&conn, dedup_sibling, model, &[1.0f32, 0.0]);
        seed_vector(&conn, weak, model, &[0.1f32, 0.0]);

        conn.execute(
            "INSERT INTO dedup_merges(merged_article_id, cluster_title) VALUES (?1, 'cluster')",
            params![target],
        )
        .unwrap();
        let merge_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO dedup_merge_sources(merge_id, source_article_id, position,
                                             source_title, source_feed_title)
             VALUES (?1, ?2, 0, 'sibling', 'c')",
            params![merge_id, dedup_sibling],
        )
        .unwrap();

        let related = related_articles(&conn, model, target, 5).unwrap();
        assert!(related.iter().all(|r| r.id != target));
        assert!(related.iter().all(|r| r.id != dedup_sibling));
        assert!(related.iter().all(|r| r.similarity_pct >= 62));
        assert_eq!(related.iter().filter(|r| r.feed_id == feed_a).count(), 2);
        assert!(related.iter().any(|r| r.id == other_feed));
    }

    #[test]
    fn related_articles_ignore_a_stale_target_vector() {
        let tmp = TempDb::new("related-stale");
        let conn = tmp.open();
        let feed = seed(&conn, "a");
        let target = add_article(&conn, feed, "target", "target body");
        let other = add_article(&conn, feed, "other", "other body");
        let model = "test-model";
        seed_vector(&conn, target, model, &[1.0f32, 0.0]);
        seed_vector(&conn, other, model, &[1.0f32, 0.0]);
        assert!(!related_articles(&conn, model, target, 5)
            .unwrap()
            .is_empty());

        // Extraction rewrites the text the vector was computed from. Until the
        // indexer re-embeds it, the stored vector describes the old article, so
        // its neighbours must not be shown.
        db::set_extracted_html(&conn, target, "<p>a rewritten body</p>", None).unwrap();
        assert!(related_articles(&conn, model, target, 5)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn stale_candidates_are_skipped_in_rank_order() {
        let tmp = TempDb::new("stale-candidates");
        let conn = tmp.open();
        let feed = seed(&conn, "a");
        let model = "test-model";
        // In falling similarity to the query [1, 0]: stale, near, far.
        let stale = add_article(&conn, feed, "stale", "stale body");
        let near = add_article(&conn, feed, "near", "near body");
        let far = add_article(&conn, feed, "far", "far body");
        seed_vector(&conn, stale, model, &[1.0, 0.0]);
        seed_vector(&conn, near, model, &[0.9, 0.435889]);
        seed_vector(&conn, far, model, &[0.8, 0.6]);
        let ranks = |limit| {
            vector_ranks_from_index(
                &conn,
                model,
                &[1.0f32, 0.0],
                limit,
                HYBRID_VECTOR_MIN_SIMILARITY,
            )
            .unwrap()
            .into_iter()
            .map(|(id, _, _)| id)
            .collect::<Vec<_>>()
        };
        let related = |target| {
            related_articles(&conn, model, target, 5)
                .unwrap()
                .into_iter()
                .map(|a| a.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ranks(2), vec![stale, near]);
        assert_eq!(related(near), vec![far, stale]);

        // The top hit's article changed after indexing. It must not score, and
        // the next current row takes its place instead of a short result.
        db::set_extracted_html(&conn, stale, "<p>a rewritten body</p>", None).unwrap();
        assert_eq!(ranks(2), vec![near, far]);
        assert_eq!(related(near), vec![far]);
    }

    #[test]
    fn bounded_top_k_matches_full_sort_across_ties_and_dim_mismatch() {
        let query = [1.0f32, 0.0];
        let mut all_vecs = vec![
            (50, vec![0.9f32, 0.4358899]), // tie at 0.9
            (10, vec![0.9f32, 0.4358899]), // tie at 0.9 (smaller id wins)
            (30, vec![0.9f32, 0.4358899]), // tie at 0.9
            (20, vec![1.0f32, 0.0]),       // best
            (40, vec![0.5f32, 0.8660254]), // 0.5
            (5, vec![0.44f32, 0.8979978]), // below 0.45
            (99, vec![1.0f32, 0.0, 0.0]),  // dimension mismatch -> skipped
            (15, vec![0.8f32, 0.6]),       // 0.8
            (12, vec![0.8f32, 0.6]),       // tie at 0.8 (smaller id wins)
            (7, vec![f32::NAN, 0.0]),      // corrupt vector: never ranks
        ];
        let mut expected: Vec<(i64, f32)> = all_vecs
            .iter()
            .filter(|(_, v)| v.len() == query.len())
            .map(|(id, v)| (*id, dot_product(&query, v)))
            .filter(|(_, s)| *s >= HYBRID_VECTOR_MIN_SIMILARITY)
            .collect();
        expected.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        for limit in [0, 1, 2, 3, 5, 20] {
            let got =
                vector_ranks_for_query(&query, &all_vecs, limit, HYBRID_VECTOR_MIN_SIMILARITY);
            let want: Vec<(i64, usize, f32)> = expected
                .iter()
                .take(limit)
                .enumerate()
                .map(|(i, &(id, sim))| (id, i + 1, sim))
                .collect();
            assert_eq!(got, want, "mismatch for limit={limit}");
        }

        // Dimension mismatch against entire FlatVectorIndex yields empty.
        let mut flat = FlatVectorIndex::new("m", 0);
        for (id, v) in all_vecs.drain(..) {
            if v.len() == 2 {
                flat.upsert(id, &v);
            }
        }
        let tmp = TempDb::new("dim-mismatch");
        let conn = tmp.open();
        let empty = vector_ranks_from_flat_index(
            &conn,
            "m",
            &flat,
            &[1.0f32, 0.0, 0.0],
            10,
            HYBRID_VECTOR_MIN_SIMILARITY,
        )
        .unwrap();
        assert!(empty.is_empty());
    }

    #[test]
    fn bounded_top_k_widens_on_stale_hits_and_feed_caps() {
        let tmp = TempDb::new("widening");
        let conn = tmp.open();
        let feed_a = seed(&conn, "feed-a");
        let feed_b = seed(&conn, "feed-b");
        let feed_c = seed(&conn, "feed-c");
        let model = "widen-model";

        let target = add_article(&conn, feed_c, "target", "target body");
        seed_vector(&conn, target, model, &[1.0, 0.0]);

        // 50 high-similarity articles in feed_a (exceeding initial K_cap=32 for related limit=5).
        // Mark the top 45 as stale for vector_ranks widening as well.
        let mut feed_a_ids = Vec::new();
        for i in 0..50 {
            let id = add_article(&conn, feed_a, &format!("a-{i}"), &format!("body-a-{i}"));
            let x = 0.999 - (i as f32) * 0.002;
            let y = (1.0 - x * x).max(0.0).sqrt();
            seed_vector(&conn, id, model, &[x, y]);
            feed_a_ids.push(id);
        }
        // 6 lower-ranked articles in feed_b and feed_c (ranks 51..56).
        let mut other_ids = Vec::new();
        for i in 0..6 {
            let feed = if i < 3 { feed_b } else { feed_c };
            let id = add_article(&conn, feed, &format!("o-{i}"), &format!("body-o-{i}"));
            let x = 0.80 - (i as f32) * 0.01;
            let y = (1.0 - x * x).max(0.0).sqrt();
            seed_vector(&conn, id, model, &[x, y]);
            other_ids.push(id);
        }

        // First test related_articles widening purely due to RELATED_MAX_PER_FEED (2 from feed_a,
        // then 48 more from feed_a skipped, forcing widening to reach feed_b & feed_c).
        let related = related_articles(&conn, model, target, 5).unwrap();
        assert_eq!(related.len(), 5);
        assert_eq!(related[0].id, feed_a_ids[0]);
        assert_eq!(related[1].id, feed_a_ids[1]);
        assert_eq!(related[2].id, other_ids[0]);
        assert_eq!(related[3].id, other_ids[1]);
        assert_eq!(related[4].id, other_ids[3]); // other_ids[2] capped by feed_b's 2-per-feed limit

        // Now mark the first 45 feed_a articles stale to force vector_ranks_from_index widening
        // past initial K_cap = max(5*2, 16) = 16.
        for &id in &feed_a_ids[..45] {
            db::set_extracted_html(&conn, id, "<p>rewritten</p>", None).unwrap();
        }
        let ranks =
            vector_ranks_from_index(&conn, model, &[1.0, 0.0], 8, HYBRID_VECTOR_MIN_SIMILARITY)
                .unwrap();
        let rank_ids: Vec<i64> = ranks.iter().map(|(id, _, _)| *id).collect();
        // target (1.0), then feed_a_ids[45..50] (5 items), then other_ids[0..2] (2 items) = 8 items.
        let mut expected_ids = vec![target];
        expected_ids.extend_from_slice(&feed_a_ids[45..50]);
        expected_ids.extend_from_slice(&other_ids[..2]);
        assert_eq!(rank_ids, expected_ids);
    }

    #[test]
    fn warm_calls_avoid_full_table_reloads_and_over_sorting() {
        use crate::embeddings::EmbeddingManager;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let tmp = TempDb::new("warm-regression");
        let mut conn = tmp.open();
        let feeds: Vec<i64> = (0..10).map(|i| seed(&conn, &format!("f{i}"))).collect();
        let model = "reg-model";

        let mut target_id = 0;
        for i in 0..400 {
            let feed = feeds[i % feeds.len()];
            let id = add_article(&conn, feed, &format!("art-{i}"), &format!("body-{i}"));
            let x = 0.70 + (i as f32) * 0.0007;
            let y = (1.0 - x * x).max(0.0).sqrt();
            seed_vector(&conn, id, model, &[x, y]);
            if i == 399 {
                target_id = id;
            }
        }

        let mgr = EmbeddingManager::new(
            std::env::temp_dir().join("papr-reg-models"),
            reqwest::Client::new(),
        );

        static FULL_BLOBS_READ: AtomicUsize = AtomicUsize::new(0);
        static LEGACY_LOAD_READ: AtomicUsize = AtomicUsize::new(0);
        FULL_BLOBS_READ.store(0, AtomicOrdering::SeqCst);
        LEGACY_LOAD_READ.store(0, AtomicOrdering::SeqCst);
        conn.trace(Some(|sql| {
            if sql.contains("SELECT article_id, dim, vector FROM article_embeddings") {
                FULL_BLOBS_READ.fetch_add(1, AtomicOrdering::SeqCst);
            }
            if sql.contains("SELECT article_id, vector FROM article_embeddings") {
                LEGACY_LOAD_READ.fetch_add(1, AtomicOrdering::SeqCst);
            }
        }));

        // Cold call warms the cache: one load, through the manager's own
        // loader connection, so the caller's connection streams no BLOBs and
        // makes no legacy loads.
        let _ = mgr
            .with_vector_index(&conn, model, |idx| {
                vector_ranks_from_flat_index(
                    &conn,
                    model,
                    idx,
                    &[1.0, 0.0],
                    20,
                    HYBRID_VECTOR_MIN_SIMILARITY,
                )
            })
            .unwrap();
        assert_eq!(mgr.vector_cache_loads(), 1);
        assert_eq!(FULL_BLOBS_READ.load(AtomicOrdering::SeqCst), 0);
        assert_eq!(LEGACY_LOAD_READ.load(AtomicOrdering::SeqCst), 0);

        // Warm vector search: no reload, sorted count bounded to K_cap (40 << 400).
        let hits = mgr
            .with_vector_index(&conn, model, |idx| {
                vector_ranks_from_flat_index(
                    &conn,
                    model,
                    idx,
                    &[1.0, 0.0],
                    20,
                    HYBRID_VECTOR_MIN_SIMILARITY,
                )
            })
            .unwrap();
        assert_eq!(hits.len(), 20);
        assert_eq!(mgr.vector_cache_loads(), 1);
        assert_eq!(FULL_BLOBS_READ.load(AtomicOrdering::SeqCst), 0);
        assert_eq!(LEGACY_LOAD_READ.load(AtomicOrdering::SeqCst), 0);
        assert!(
            last_sorted_candidates() <= 40,
            "expected bounded heap sort <= 40, got {}",
            last_sorted_candidates()
        );

        // Warm related articles: no reload, sorted count bounded to K_cap (32 << 400).
        let rel = mgr
            .with_vector_index(&conn, model, |idx| {
                related_articles_with_index(&conn, model, target_id, idx, 5)
            })
            .unwrap();
        assert_eq!(rel.len(), 5);
        assert_eq!(mgr.vector_cache_loads(), 1);
        assert_eq!(FULL_BLOBS_READ.load(AtomicOrdering::SeqCst), 0);
        assert_eq!(LEGACY_LOAD_READ.load(AtomicOrdering::SeqCst), 0);
        assert!(
            last_sorted_candidates() <= 32,
            "expected bounded heap sort <= 32, got {}",
            last_sorted_candidates()
        );
    }

    fn explain_lexical_plan(conn: &Connection, query: &str, limit: i64) -> Vec<String> {
        let plan = build_lexical_query_plan(conn, query, limit).expect("expected query plan");
        let explain_sql = format!("EXPLAIN QUERY PLAN {}", plan.sql);
        let mut stmt = conn.prepare(&explain_sql).unwrap();
        stmt.query_map(rusqlite::params_from_iter(plan.params), |r| {
            r.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    }

    fn assert_uses_fts_match_index(plan_lines: &[String], query: &str) {
        assert!(
            plan_lines
                .iter()
                .any(|line| line.contains("VIRTUAL TABLE INDEX ") && line.contains(":M")),
            "expected FTS5 MATCH index for `{query}`, got plan: {plan_lines:?}"
        );
        assert!(
            !plan_lines.iter().any(|line| line.contains("SCAN articles")),
            "unexpected full scan of articles for `{query}`, got plan: {plan_lines:?}"
        );
        assert!(
            !plan_lines
                .iter()
                .any(|line| line.ends_with("SCAN fts VIRTUAL TABLE INDEX 0:")),
            "unexpected full FTS scan for `{query}`, got plan: {plan_lines:?}"
        );
    }

    #[test]
    fn short_non_cjk_queries_route_through_porter_fts() {
        let tmp = TempDb::new("short-non-cjk");
        let conn = tmp.open();
        let feed = seed(&conn, "tech");
        let ai_id = add_article(&conn, feed, "AI agents", "Building autonomous AI agents");
        let go_id = add_article(&conn, feed, "Go concurrency", "Writing Go services");
        let rust_id = add_article(&conn, feed, "How to Rust", "Learning how to write Rust");
        let _noise = add_article(&conn, feed, "Brain research", "Cargo morning everyone");

        for (query, expected_id) in [
            ("AI", ai_id),
            ("Go", go_id),
            ("AI agents", ai_id),
            ("how to rust", rust_id),
        ] {
            let plan = explain_lexical_plan(&conn, query, 20);
            assert_uses_fts_match_index(&plan, query);
            let hits = lexical_search_ranked(&conn, query, 10).unwrap();
            assert_eq!(
                hits.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
                vec![expected_id],
                "unexpected hits for `{query}`"
            );
        }
    }

    #[test]
    fn mixed_cjk_and_indexable_terms_prefilter_with_fts5() {
        let tmp = TempDb::new("mixed-fts5");
        let conn = tmp.open();
        let feed = seed(&conn, "tech");
        let chip_ai = add_article(&conn, feed, "芯片 AI 的未来", "on-device AI");
        let edge_chip = add_article(&conn, feed, "端侧推理的工程实践", "移动端芯片加速部署");
        let edge_ai = add_article(&conn, feed, "端侧推理与 AI", "mobile inference");
        let _only_ai = add_article(&conn, feed, "Cloud AI", "server inference");

        for (query, expected_id) in [
            ("芯片 AI", chip_ai),
            ("端侧推理 芯片", edge_chip),
            ("端侧推理 AI", edge_ai),
        ] {
            let plan = explain_lexical_plan(&conn, query, 20);
            assert_uses_fts_match_index(&plan, query);
            let hits = lexical_search_ranked(&conn, query, 10).unwrap();
            assert_eq!(
                hits.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
                vec![expected_id],
                "unexpected hits for `{query}`"
            );
        }
    }

    #[test]
    fn pre_v28_without_trigram_still_works_for_short_mixed_and_cjk() {
        let tmp = TempDb::new("pre-v28");
        let conn = tmp.open();
        let feed = seed(&conn, "tech");
        let edge_id = add_article(&conn, feed, "端侧推理的工程实践", "本文讨论手机端部署");
        let chip_ai = add_article(&conn, feed, "芯片 AI 的未来", "on-device AI");
        let ai_id = add_article(&conn, feed, "AI agents", "autonomous agents");

        // Simulate a pre-v28 read-only database without `articles_fts_trigram`.
        conn.execute("DROP TABLE articles_fts_trigram", []).unwrap();

        // Non-CJK and mixed CJK+non-CJK still pre-filter through `articles_fts`.
        assert_uses_fts_match_index(&explain_lexical_plan(&conn, "AI agents", 10), "AI agents");
        assert_uses_fts_match_index(&explain_lexical_plan(&conn, "芯片 AI", 10), "芯片 AI");
        assert_eq!(
            lexical_search_ranked(&conn, "AI agents", 10)
                .unwrap()
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            vec![ai_id]
        );
        assert_eq!(
            lexical_search_ranked(&conn, "芯片 AI", 10)
                .unwrap()
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            vec![chip_ai]
        );

        // Pure CJK falls back cleanly to LIKE without erroring.
        assert_eq!(
            lexical_search_ranked(&conn, "端侧推理", 10)
                .unwrap()
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            vec![edge_id]
        );
        assert_eq!(
            lexical_search_ranked(&conn, "芯片", 10)
                .unwrap()
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            vec![chip_ai]
        );
    }

    #[test]
    fn plan_lexical_route_covers_all_five_branches_and_matches_both_renderers() {
        let tmp = TempDb::new("lexical-routes");
        let conn = tmp.open();

        assert_eq!(plan_lexical_route(&conn, "   "), None);
        assert_eq!(plan_lexical_route(&conn, "!!!"), None);
        assert!(build_lexical_query_plan(&conn, "rust", 0).is_none());

        // 1. Pure non-CJK -> articles_fts without LIKE filters.
        assert_eq!(
            plan_lexical_route(&conn, "AI, Go"),
            Some(LexicalRoute::Fts {
                table: "articles_fts",
                match_expr: "\"AI\"* \"Go\"*".into(),
                like_terms: vec![],
            })
        );
        let plan = build_lexical_query_plan(&conn, "AI, Go", 10).unwrap();
        let (where_sql, where_params) = build_lexical_where_clause(&conn, "AI, Go").unwrap();
        assert!(plan.sql.contains("FROM articles_fts fts"));
        assert!(where_sql.contains("FROM articles_fts fts"));
        assert_eq!(where_params.len(), 1);

        // 2. Long CJK (+ >=3-char non-CJK) with trigram -> articles_fts_trigram without LIKE.
        assert_eq!(
            plan_lexical_route(&conn, "端侧推理 rust"),
            Some(LexicalRoute::Fts {
                table: "articles_fts_trigram",
                match_expr: "\"端侧推理\" \"rust\"".into(),
                like_terms: vec![],
            })
        );
        let plan = build_lexical_query_plan(&conn, "端侧推理 rust", 10).unwrap();
        let (where_sql, _) = build_lexical_where_clause(&conn, "端侧推理 rust").unwrap();
        assert!(plan.sql.contains("FROM articles_fts_trigram fts"));
        assert!(where_sql.contains("FROM articles_fts_trigram fts"));

        // 3. Mixed indexable non-CJK + short CJK -> articles_fts + LIKE post-filter.
        assert_eq!(
            plan_lexical_route(&conn, "AI 芯片"),
            Some(LexicalRoute::Fts {
                table: "articles_fts",
                match_expr: "\"AI\"*".into(),
                like_terms: vec!["芯片"],
            })
        );
        let plan = build_lexical_query_plan(&conn, "AI 芯片", 10).unwrap();
        let (where_sql, where_params) = build_lexical_where_clause(&conn, "AI 芯片").unwrap();
        assert!(plan.sql.contains("FROM articles_fts fts"));
        assert!(plan.sql.contains("LIKE ?2"));
        assert!(where_sql.contains("FROM articles_fts fts"));
        assert!(where_sql.contains("fts.title LIKE ?"));
        assert_eq!(where_params.len(), 3);

        // 4. Long CJK + short CJK with trigram -> articles_fts_trigram + LIKE post-filter.
        assert_eq!(
            plan_lexical_route(&conn, "端侧推理 芯片"),
            Some(LexicalRoute::Fts {
                table: "articles_fts_trigram",
                match_expr: "\"端侧推理\"".into(),
                like_terms: vec!["芯片"],
            })
        );
        let plan = build_lexical_query_plan(&conn, "端侧推理 芯片", 10).unwrap();
        let (where_sql, where_params) = build_lexical_where_clause(&conn, "端侧推理 芯片").unwrap();
        assert!(plan.sql.contains("FROM articles_fts_trigram fts"));
        assert!(where_sql.contains("FROM articles_fts_trigram fts"));
        assert_eq!(where_params.len(), 3);

        // 5. Pure short CJK -> LIKE fallback.
        assert_eq!(
            plan_lexical_route(&conn, "芯片"),
            Some(LexicalRoute::Like {
                terms: vec!["芯片"],
            })
        );
        let plan = build_lexical_query_plan(&conn, "芯片", 10).unwrap();
        let (where_sql, where_params) = build_lexical_where_clause(&conn, "芯片").unwrap();
        assert!(plan.sql.contains("JOIN articles a ON a.id = fts.rowid"));
        assert!(where_sql.contains("a.title LIKE ?"));
        assert_eq!(where_params.len(), 2);

        // Pre-v28 without trigram table: pure long CJK falls back to LIKE.
        conn.execute("DROP TABLE articles_fts_trigram", []).unwrap();
        assert_eq!(
            plan_lexical_route(&conn, "端侧推理"),
            Some(LexicalRoute::Like {
                terms: vec!["端侧推理"],
            })
        );
    }

    fn unit_cone_vec(dim: usize, axis: f32, signal_dim: usize, signal: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; dim];
        v[0] = axis;
        v[signal_dim] = signal;
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        for x in &mut v {
            *x /= norm;
        }
        v
    }

    #[test]
    fn related_articles_centers_anisotropic_vectors_to_filter_unrelated_neighbors() {
        let tmp = TempDb::new("related-anisotropic");
        let conn = tmp.open();
        let model = "intfloat/multilingual-e5-small";
        let dim = 16usize;

        // Seed 20 feeds & 20 articles in an anisotropic narrow cone (centroid norm > 0.85).
        // Articles 1 and 2 share signal_dim 4 (true neighbors); articles 3..=20 each lie on
        // distinct orthogonal residual dimensions so raw cosine is > 0.80 while centered cosine is <= 0.
        let mut ids = Vec::new();
        for i in 1..=20usize {
            let feed_id = seed(&conn, &format!("feed-{i}"));
            let art_id = add_article(
                &conn,
                feed_id,
                &format!("Synthetic Article {i}"),
                "Synthetic body",
            );
            ids.push(art_id);
            let vec = if i == 1 || i == 2 {
                unit_cone_vec(dim, 0.90, 4, 0.43)
            } else {
                let d = 5 + (i % (dim - 5));
                unit_cone_vec(dim, 0.90, d, 0.43)
            };
            seed_vector(&conn, art_id, model, &vec);
        }

        let related = related_articles(&conn, model, ids[0], 5).unwrap();
        assert_eq!(
            related.len(),
            1,
            "anisotropic mean-centering should keep only the true neighbor: {related:?}"
        );
        assert_eq!(related[0].id, ids[1]);
        assert!(related[0].similarity_pct >= 90);
    }

    #[test]
    fn vector_search_calibrates_anisotropic_query_threshold() {
        let tmp = TempDb::new("search-anisotropic");
        let conn = tmp.open();
        let model = "intfloat/multilingual-e5-small";
        let dim = 16usize;

        let mut ids = Vec::new();
        let mut index = crate::embeddings::FlatVectorIndex::with_capacity(model, dim, 24);
        for i in 0..24usize {
            let feed_id = seed(&conn, &format!("sfeed-{i}"));
            let art_id = add_article(
                &conn,
                feed_id,
                &format!("Synthetic Search Article {i}"),
                "Synthetic body",
            );
            ids.push(art_id);
            let v = if i == 0 {
                unit_cone_vec(dim, 0.88, 3, 0.47)
            } else {
                let d = 4 + (i % (dim - 4));
                unit_cone_vec(dim, 0.88, d, 0.47)
            };
            seed_vector(&conn, art_id, model, &v);
            index.upsert(art_id, &v);
        }

        // Query aligned with article 0 (dim 3) should return article 0 at rank 1 without
        // returning the entire narrow cone.
        let focused_query = unit_cone_vec(dim, 0.88, 3, 0.47);
        let focused_ranks =
            vector_ranks_from_flat_index(&conn, model, &index, &focused_query, 10, 0.30).unwrap();
        assert_eq!(focused_ranks.first().map(|(id, _, _)| *id), Some(ids[0]));
        assert!(
            focused_ranks.len() <= 3,
            "focused query should not flood results: {focused_ranks:?}"
        );

        // Unrelated query aligned only with the shared cone axis (dim 0) + unused dim 2
        // has raw cosine ~0.78 against all 24 articles, yet calibrated Z-score rejects all.
        let unrelated_query = unit_cone_vec(dim, 0.88, 2, 0.47);
        let unrelated_ranks =
            vector_ranks_from_flat_index(&conn, model, &index, &unrelated_query, 10, 0.30).unwrap();
        assert!(
            unrelated_ranks.is_empty(),
            "unrelated query on narrow-cone index should return empty: {unrelated_ranks:?}"
        );
    }
}
