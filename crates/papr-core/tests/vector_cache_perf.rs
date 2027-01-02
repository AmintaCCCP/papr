//! Exact-ranking parity between the cached bounded top-K paths and the
//! uncached full-sort reference they replaced, at a scale where the heap is
//! much smaller than the candidate set. The small run is a regression test;
//! the 15k/30k runs are a timing harness and are ignored by default.

use papr_core::embeddings::{self, EmbeddingManager};
use papr_core::semantic::calibration::ModelThresholdProfile;
use papr_core::semantic::related::{
    center_single, center_vectors, rank_related_mmr, RelatedCandidate, RelatedMmrConfig,
    RELATED_MMR_LAMBDA,
};
use papr_core::{db, search};
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;
use tempfile::tempdir;

const DIM: usize = 384;
const MODEL_ID: &str = "bench:e5-384";

/// Full-table `article_embeddings` reads seen by the **caller's** connection.
/// A cached lookup streams the rows through the manager's own loader
/// connection, so this must stay at 0 from the warm-up on. (SQLite hands the
/// trace hook the statement with its bound parameters expanded, so the
/// patterns stop before the bound model id.)
static CALLER_TABLE_READS: AtomicUsize = AtomicUsize::new(0);

fn attach_sql_counter(conn: &mut Connection) {
    conn.trace(Some(|sql| {
        let streams_table = sql.starts_with("SELECT article_id, vector FROM article_embeddings")
            || sql.starts_with("SELECT article_id, dim, vector FROM article_embeddings");
        if streams_table {
            CALLER_TABLE_READS.fetch_add(1, Ordering::SeqCst);
        }
    }));
}

fn reset_counters() {
    CALLER_TABLE_READS.store(0, Ordering::SeqCst);
}

/// Deterministic pseudo-random unit vector of length `DIM` with controllable
/// alignment along axis 0 so a predictable fraction of candidates exceed the
/// search/related similarity thresholds.
fn synth_unit_vec(seed: usize, axis0_bias: f32) -> Vec<f32> {
    let mut v = vec![0.0f32; DIM];
    let mut state = (seed as u64)
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407);
    for slot in v.iter_mut() {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let bits = ((state >> 33) as u32) as f32 / (u32::MAX as f32);
        *slot = bits * 2.0 - 1.0;
    }
    v[0] = axis0_bias;
    embeddings::l2_normalize(&mut v);
    v
}

/// Local full-BLOB loader for uncached benchmark baselines.
fn load_all_embeddings_for_model(conn: &Connection, model_id: &str) -> Vec<(i64, Vec<f32>)> {
    let mut stmt = conn
        .prepare("SELECT article_id, vector FROM article_embeddings WHERE model_id = ?1")
        .unwrap();
    let rows = stmt
        .query_map(params![model_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
        })
        .unwrap();
    let mut out = Vec::new();
    for row in rows {
        let (id, blob) = row.unwrap();
        if let Some(vec) = embeddings::decode_f32_le(&blob) {
            out.push((id, vec));
        }
    }
    out
}

/// Reference uncached baseline matching the pre-optimization implementation:
/// loads every BLOB with `load_all_embeddings_for_model` and runs a full `O(M log M)` sort.
fn baseline_vector_ranks(
    conn: &Connection,
    model_id: &str,
    query_vec: &[f32],
    limit: usize,
    min_similarity: f32,
) -> Vec<(i64, usize, f32)> {
    let all_vecs = load_all_embeddings_for_model(conn, model_id);
    let mut scored: Vec<(i64, f32)> = all_vecs
        .iter()
        .filter(|(_, v)| v.len() == query_vec.len())
        .map(|(id, v)| (*id, embeddings::dot_product(query_vec, v)))
        .filter(|(_, sim)| *sim >= min_similarity)
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let ids: Vec<i64> = scored.iter().map(|(id, _)| *id).collect();
    let mut checked_through = 0usize;
    let mut current: HashSet<i64> = HashSet::new();
    let mut kept = Vec::new();
    for (idx, (id, sim)) in scored.into_iter().enumerate() {
        if kept.len() == limit {
            break;
        }
        if idx >= checked_through {
            let end = (idx + limit.max(1)).min(ids.len());
            current = db::fresh_embedding_ids(conn, model_id, &ids[idx..end]).unwrap();
            checked_through = end;
        }
        if current.contains(&id) {
            kept.push((id, sim));
        }
    }
    kept.into_iter()
        .enumerate()
        .map(|(i, (id, sim))| (id, i + 1, sim))
        .collect()
}

/// Reference uncached baseline for `related_articles`: reloads every BLOB via
/// `load_all_embeddings_for_model`, runs a full `O(M log M)` sort to gather
/// the same candidate pool, then applies the same corpus-mean centering and
/// MMR re-ranking as `find_related_from_flat_index`.
fn baseline_related_articles(
    conn: &Connection,
    model_id: &str,
    target_id: i64,
    limit: usize,
) -> Vec<i64> {
    if limit == 0 {
        return Vec::new();
    }
    let tx = conn.unchecked_transaction().unwrap();
    let target_blob: Vec<u8> = tx
        .query_row(
            "SELECT vector FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
            params![target_id, model_id],
            |r| r.get(0),
        )
        .unwrap();
    let target_vec = embeddings::decode_f32_le(&target_blob).unwrap();
    let all_vecs = load_all_embeddings_for_model(&tx, model_id);
    let profile = ModelThresholdProfile::for_model_id(model_id);
    let min_raw_similarity = search::RELATED_MIN_SIMILARITY.min(profile.related_raw_min);
    let mut candidates: Vec<(i64, f32)> = all_vecs
        .iter()
        .filter(|(id, _)| *id != target_id)
        .filter(|(_, v)| v.len() == target_vec.len())
        .map(|(id, v)| (*id, embeddings::dot_product(&target_vec, v)))
        .filter(|(_, sim)| *sim >= min_raw_similarity)
        .collect();
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let pool_limit = limit.saturating_add(3).min(limit.saturating_mul(2));
    let ids: Vec<i64> = candidates.iter().map(|(id, _)| *id).collect();
    let mut checked_through = 0usize;
    let mut current: HashSet<i64> = HashSet::new();
    let mut per_feed: HashMap<i64, usize> = HashMap::new();
    let mut raw_pool: Vec<(i64, i64, f32)> = Vec::new();
    let mut stmt = tx
        .prepare("SELECT feed_id FROM articles WHERE id = ?1")
        .unwrap();
    for (idx, (id, sim)) in candidates.into_iter().enumerate() {
        if raw_pool.len() >= pool_limit {
            break;
        }
        let feed_id: i64 = stmt.query_row(params![id], |r| r.get(0)).unwrap();
        let seen = per_feed.entry(feed_id).or_insert(0);
        if *seen >= search::RELATED_MAX_PER_FEED {
            continue;
        }
        if idx >= checked_through {
            let end = (idx + pool_limit.max(1)).min(ids.len());
            current = db::fresh_embedding_ids(&tx, model_id, &ids[idx..end]).unwrap();
            checked_through = end;
        }
        if !current.contains(&id) {
            continue;
        }
        *seen += 1;
        raw_pool.push((id, feed_id, sim));
    }
    if raw_pool.len() <= 1 {
        return raw_pool
            .into_iter()
            .take(limit)
            .map(|(id, _, _)| id)
            .collect();
    }

    let use_centered_gate = target_vec.len() >= 32 && all_vecs.len() >= 32;
    let mean = if use_centered_gate {
        let stride = (all_vecs.len() / 256).max(1);
        let sample_refs: Vec<&[f32]> = all_vecs
            .iter()
            .step_by(stride)
            .take(256)
            .map(|(_, v)| v.as_slice())
            .collect();
        let (corpus_mean, _) = center_vectors(&sample_refs);
        corpus_mean
    } else {
        vec![0.0f32; target_vec.len()]
    };
    let target_centered = center_single(&target_vec, &mean);

    let vec_by_id: HashMap<i64, &[f32]> =
        all_vecs.iter().map(|(id, v)| (*id, v.as_slice())).collect();
    let mmr_candidates: Vec<RelatedCandidate> = raw_pool
        .into_iter()
        .filter_map(|(id, feed_id, raw_similarity)| {
            let raw_v = vec_by_id.get(&id)?;
            Some(RelatedCandidate {
                id,
                feed_id,
                raw_similarity,
                centered_vector: center_single(raw_v, &mean),
            })
        })
        .collect();

    let profile = ModelThresholdProfile::for_model_id(model_id);
    let cfg = RelatedMmrConfig {
        lambda: RELATED_MMR_LAMBDA,
        min_raw_cosine: search::RELATED_MIN_SIMILARITY.min(profile.related_raw_min),
        min_centered_cosine: profile.related_centered_min,
        max_per_feed: search::RELATED_MAX_PER_FEED,
    };
    rank_related_mmr(
        &target_centered,
        &mmr_candidates,
        limit,
        &cfg,
        use_centered_gate,
    )
    .into_iter()
    .map(|(id, _)| id)
    .collect()
}

fn seed_synthetic_db(conn: &Connection, count: usize) -> (i64, Vec<f32>) {
    let tx = conn.unchecked_transaction().unwrap();
    let mut feed_ids = Vec::new();
    for f in 0..20 {
        tx.execute(
            "INSERT INTO feeds(feed_url, title) VALUES (?1, ?2)",
            params![format!("https://feed-{f}.example/rss"), format!("Feed {f}")],
        )
        .unwrap();
        feed_ids.push(tx.last_insert_rowid());
    }

    let mut art_stmt = tx
        .prepare(
            "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
             VALUES (?1, ?2, ?3, ?4, '', datetime('now'), 0, 0)",
        )
        .unwrap();
    let mut emb_stmt = tx
        .prepare(
            "INSERT INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .unwrap();

    let mut target_id = 0i64;
    for i in 0..count {
        let feed_idx = i % feed_ids.len();
        let feed_id = feed_ids[feed_idx];
        let title = format!("Article {i}");
        let body = format!("Synthetic body {i}");
        art_stmt
            .execute(params![feed_id, format!("guid-{i}"), title, body])
            .unwrap();
        let article_id = tx.last_insert_rowid();

        // Give ~25% of articles strong alignment along axis 0 so M is large
        // enough to exercise top-K heap eviction vs full O(M log M) sort.
        let bias = if i.is_multiple_of(4) {
            10.0 + (i % 100) as f32 * 0.05
        } else {
            0.5
        };
        let vec = synth_unit_vec(i + 1, bias);
        let hash =
            embeddings::content_hash_for_embedding(&title, &format!("Feed {feed_idx}"), &body);
        let blob = embeddings::encode_f32_le(&vec);
        emb_stmt
            .execute(params![article_id, MODEL_ID, DIM as i64, hash, blob])
            .unwrap();
        if i == 0 {
            target_id = article_id;
        }
    }
    drop(art_stmt);
    drop(emb_stmt);
    tx.commit().unwrap();

    let query_vec = synth_unit_vec(999_999, 12.0);
    (target_id, query_vec)
}

fn run_scale_benchmark(count: usize) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(format!("bench-{count}.db"));
    let mut conn = db::open(&db_path).unwrap();
    let (target_id, query_vec) = seed_synthetic_db(&conn, count);
    attach_sql_counter(&mut conn);

    // Baseline vector_ranks_from_index (limit = 20)
    reset_counters();
    let t0 = Instant::now();
    let base_ranks = baseline_vector_ranks(
        &conn,
        MODEL_ID,
        &query_vec,
        20,
        search::HYBRID_VECTOR_MIN_SIMILARITY,
    );
    let base_search_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let base_search_reads = CALLER_TABLE_READS.load(Ordering::SeqCst);

    // Baseline related_articles (limit = 5)
    reset_counters();
    let t1 = Instant::now();
    let base_related = baseline_related_articles(&conn, MODEL_ID, target_id, 5);
    let base_related_ms = t1.elapsed().as_secs_f64() * 1000.0;
    let base_related_reads = CALLER_TABLE_READS.load(Ordering::SeqCst);

    // Warm up the EmbeddingManager cache once.
    let mgr = EmbeddingManager::new(dir.path().join("models"), reqwest::Client::new());
    reset_counters();
    mgr.with_vector_index(&conn, MODEL_ID, |idx| {
        assert_eq!(idx.len(), count);
        assert_eq!(idx.dim(), DIM);
        Ok(())
    })
    .unwrap();
    let warm_loads = mgr.vector_cache_loads();
    assert_eq!(warm_loads, 1, "exactly one load for the warm-up");

    // Optimized warm vector_ranks_from_flat_index (limit = 20)
    let t2 = Instant::now();
    let opt_ranks = mgr
        .with_vector_index(&conn, MODEL_ID, |idx| {
            search::vector_ranks_from_flat_index(
                &conn,
                MODEL_ID,
                idx,
                &query_vec,
                20,
                search::HYBRID_VECTOR_MIN_SIMILARITY,
            )
        })
        .unwrap();
    let opt_search_ms = t2.elapsed().as_secs_f64() * 1000.0;
    let opt_search_sorted = search::last_sorted_candidates();

    // Optimized warm related_articles_with_index (limit = 5)
    let t3 = Instant::now();
    let opt_related: Vec<i64> = mgr
        .with_vector_index(&conn, MODEL_ID, |idx| {
            search::related_articles_with_index(&conn, MODEL_ID, target_id, idx, 5)
        })
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    let opt_related_ms = t3.elapsed().as_secs_f64() * 1000.0;
    let opt_related_sorted = search::last_sorted_candidates();
    let opt_reads = CALLER_TABLE_READS.load(Ordering::SeqCst);

    // Each baseline streamed the whole table once on the caller's connection.
    assert_eq!(
        base_search_reads, 1,
        "baseline search must stream the table"
    );
    assert_eq!(
        base_related_reads, 1,
        "baseline related must stream the table"
    );

    eprintln!(
        "\n[vector_cache_perf N={count} dim={DIM}]\n  \
         vector_ranks(20): baseline={base_search_ms:.2}ms | warm={opt_search_ms:.2}ms (sorted={opt_search_sorted}) | speedup={:.2}x\n  \
         related(5):       baseline={base_related_ms:.2}ms | warm={opt_related_ms:.2}ms (sorted={opt_related_sorted}) | speedup={:.2}x",
        base_search_ms / opt_search_ms.max(0.001),
        base_related_ms / opt_related_ms.max(0.001),
    );

    // Exact ranking parity with the uncached full-sort reference.
    assert_eq!(opt_ranks, base_ranks, "vector_ranks mismatch at N={count}");
    assert_eq!(
        opt_related, base_related,
        "related_articles mismatch at N={count}"
    );

    // Warm calls reload nothing, on either connection.
    assert_eq!(
        opt_reads, 0,
        "warm calls must not stream the table on the caller's connection"
    );
    assert_eq!(
        mgr.vector_cache_loads(),
        warm_loads,
        "warm calls must not reload the index"
    );

    // Bounded top-K heap sort size on clean data
    assert!(
        opt_search_sorted <= 40,
        "warm search sorted {opt_search_sorted} > 40"
    );
    assert!(
        opt_related_sorted <= 32,
        "warm related sorted {opt_related_sorted} > 32"
    );
}

/// Regression: the cached bounded top-K paths rank exactly as the uncached
/// full sort did, with a candidate set far larger than the heap.
#[test]
fn flat_vector_cache_matches_uncached_ranking_at_scale() {
    run_scale_benchmark(2_000);
}

#[test]
#[ignore = "benchmark harness; run explicitly with --release --ignored --nocapture"]
fn benchmark_flat_vector_cache_15k_and_30k() {
    run_scale_benchmark(15_000);
    run_scale_benchmark(30_000);
}
