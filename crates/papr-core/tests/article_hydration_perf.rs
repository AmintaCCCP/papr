use papr_core::{db, search, topics};
use rusqlite::{params, Connection};
use std::cell::RefCell;
use std::collections::HashSet;
use tempfile::tempdir;

#[derive(Default, Debug, Clone)]
struct HydrationSqlStats {
    total_sql: usize,
    summary_batch_queries: usize,
    summary_single_queries: usize,
    tag_batch_queries: usize,
    tag_single_queries: usize,
}

thread_local! {
    static HYDRATION_STATS: RefCell<HydrationSqlStats> = RefCell::new(HydrationSqlStats::default());
}

fn trace_hydration_sql(sql: &str) {
    HYDRATION_STATS.with(|cell| {
        let mut s = cell.borrow_mut();
        s.total_sql += 1;
        let trimmed = sql.trim();
        if trimmed.contains("FROM articles a JOIN feeds f") {
            if trimmed.contains("WHERE a.id IN (") {
                s.summary_batch_queries += 1;
            } else if trimmed.contains("WHERE a.id =") {
                s.summary_single_queries += 1;
            }
        }
        if trimmed.contains("FROM article_ai_tags") {
            if trimmed.contains("WHERE article_id IN (") {
                s.tag_batch_queries += 1;
            } else if trimmed.contains("WHERE article_id =") {
                s.tag_single_queries += 1;
            }
        }
    });
}

fn reset_stats() {
    HYDRATION_STATS.with(|cell| {
        *cell.borrow_mut() = HydrationSqlStats::default();
    });
}

fn read_stats() -> HydrationSqlStats {
    HYDRATION_STATS.with(|cell| cell.borrow().clone())
}

fn seed_articles(conn: &Connection, count: usize) -> Vec<i64> {
    let tx = conn.unchecked_transaction().unwrap();
    tx.execute(
        "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/feed.xml', 'Example Feed', 'rss')",
        [],
    )
    .unwrap();
    let feed_id = tx.last_insert_rowid();

    let mut ids = Vec::with_capacity(count);
    for i in 0..count {
        let body = format!("Article body text number {i} {}", "x".repeat(400));
        tx.execute(
            "INSERT INTO articles (feed_id, guid, title, url, author, body_text, published_at, fetched_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                feed_id,
                format!("guid-{i}"),
                format!("Article Title {i}"),
                format!("https://example.com/articles/{i}"),
                format!("Author {i}"),
                body,
                format!("2026-01-{:02}T10:{:02}:00Z", (i % 28) + 1, i % 60),
            ],
        )
        .unwrap();
        ids.push(tx.last_insert_rowid());
    }
    tx.commit().unwrap();
    ids
}

#[test]
fn search_build_hits_uses_single_batched_summary_query() {
    let dir = tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("search_hydration.db")).unwrap();
    let ids = seed_articles(&conn, 60);

    // Attach 3 merged sources to the first article to verify merged_source_count.
    let merged_article_id = ids[0];
    conn.execute(
        "INSERT INTO dedup_merges (merged_article_id, cluster_title, reason)
         VALUES (?1, 'Merged Cluster', 'same story')",
        params![merged_article_id],
    )
    .unwrap();
    let merge_id = conn.last_insert_rowid();
    for pos in 0..3 {
        conn.execute(
            "INSERT INTO dedup_merge_sources (merge_id, source_article_id, position, source_title, source_feed_title)
             VALUES (?1, ?2, ?3, ?4, 'Example Feed')",
            params![merge_id, ids[pos + 1], pos as i64, format!("Source {pos}")],
        )
        .unwrap();
    }

    let lexical_ranks: Vec<(i64, usize)> = ids
        .iter()
        .take(50)
        .enumerate()
        .map(|(rank, &id)| (id, rank + 1))
        .collect();
    let vector_ranks: Vec<(i64, usize, f32)> = ids
        .iter()
        .take(50)
        .enumerate()
        .map(|(rank, &id)| (id, rank + 1, 0.95 - (rank as f32) * 0.005))
        .collect();
    let exact_title_ids: HashSet<i64> = [merged_article_id].into_iter().collect();

    conn.trace(Some(trace_hydration_sql));
    reset_stats();
    let hits = search::build_hits(
        &conn,
        &lexical_ranks,
        &vector_ranks,
        &exact_title_ids,
        true,
        50,
    )
    .unwrap();
    let stats = read_stats();
    conn.trace(None);

    assert_eq!(hits.len(), 50);
    assert_eq!(
        stats.summary_batch_queries, 1,
        "expected exactly 1 batched summary query for 50 search hits, got {:?}",
        stats
    );
    assert_eq!(
        stats.summary_single_queries, 0,
        "expected 0 per-article summary queries, got {:?}",
        stats
    );
    assert_eq!(hits[0].article.id, merged_article_id);
    assert_eq!(hits[0].article.merged_source_count, 3);
    assert!(hits[0].article.triage.is_none());
    assert_eq!(hits[1].article.merged_source_count, 0);
}

#[test]
fn topics_list_articles_uses_two_batched_hydration_queries_and_preserves_tag_order() {
    let dir = tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("topic_hydration.db")).unwrap();
    let ids = seed_articles(&conn, 60);

    let tx = conn.unchecked_transaction().unwrap();
    tx.execute(
        "INSERT INTO topics (name, description, color, seed_tags_json, muted_tags_json, threshold, pinned, position)
         VALUES ('Systems', 'Systems engineering', 'clay', '[\"rust\",\"sqlite\"]', '[]', 0.6, 0, 0)",
        [],
    )
    .unwrap();
    let topic_id = tx.last_insert_rowid();

    for (idx, &article_id) in ids.iter().enumerate() {
        tx.execute(
            "INSERT INTO topic_articles (topic_id, article_id, match_score, match_source, matched_tag)
             VALUES (?1, ?2, ?3, 'tag', 'rust')",
            params![topic_id, article_id, 1.0 - (idx as f64) * 0.001],
        )
        .unwrap();

        // Insert tags in a non-alphabetical order where seed tags appear after non-seed tags.
        let tag_rows = [
            ("zeta", "Zeta Display"),
            ("sqlite", "SQLite 3"),
            ("alpha", "Alpha Display"),
            ("rust", "Rust Lang"),
        ];
        for (tag_norm, tag_display) in tag_rows {
            tx.execute(
                "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display)
                 VALUES (?1, ?2, ?3)",
                params![article_id, tag_norm, tag_display],
            )
            .unwrap();
        }
    }
    tx.commit().unwrap();

    conn.trace(Some(trace_hydration_sql));
    reset_stats();
    let page = topics::list_articles(&conn, topic_id, "all", "all", "score", 60, 0).unwrap();
    let stats = read_stats();
    conn.trace(None);

    assert_eq!(page.items.len(), 60);
    assert_eq!(
        stats.summary_batch_queries, 1,
        "expected 1 batched summary query for topic page, got {:?}",
        stats
    );
    assert_eq!(
        stats.summary_single_queries, 0,
        "expected 0 per-article summary queries, got {:?}",
        stats
    );
    assert_eq!(
        stats.tag_batch_queries, 1,
        "expected 1 batched AI tag query for topic page, got {:?}",
        stats
    );
    assert_eq!(
        stats.tag_single_queries, 0,
        "expected 0 per-article AI tag queries, got {:?}",
        stats
    );

    // Seed tags must come first in rowid order ("sqlite", "rust"), followed by non-seed tags in rowid order ("zeta", "alpha").
    let expected_tags = vec![
        ("sqlite".to_string(), "SQLite 3".to_string(), true),
        ("rust".to_string(), "Rust Lang".to_string(), true),
        ("zeta".to_string(), "Zeta Display".to_string(), false),
        ("alpha".to_string(), "Alpha Display".to_string(), false),
    ];
    for row in &page.items {
        let actual: Vec<(String, String, bool)> = row
            .evidence_tags
            .iter()
            .map(|t| (t.tag_norm.clone(), t.tag_display.clone(), t.is_seed))
            .collect();
        assert_eq!(actual, expected_tags);
    }
}

#[test]
fn empty_missing_duplicate_and_chunked_hydration_edge_cases() {
    let dir = tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("hydration_edges.db")).unwrap();
    let ids = seed_articles(&conn, 505);

    // Seed 2 tags per article in distinct rowid order.
    {
        let tx = conn.unchecked_transaction().unwrap();
        for (idx, &article_id) in ids.iter().enumerate() {
            tx.execute(
                "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display)
                 VALUES (?1, ?2, ?3)",
                params![article_id, format!("z-first-{idx}"), format!("First {idx}")],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display)
                 VALUES (?1, ?2, ?3)",
                params![
                    article_id,
                    format!("a-second-{idx}"),
                    format!("Second {idx}")
                ],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    conn.trace(Some(trace_hydration_sql));

    // 1. Empty inputs execute 0 SQL queries.
    reset_stats();
    assert!(db::article_summaries_by_ids(&conn, &[]).unwrap().is_empty());
    assert!(db::article_ai_tags_by_ids(&conn, &[]).unwrap().is_empty());
    let empty_stats = read_stats();
    assert_eq!(empty_stats.total_sql, 0, "empty inputs must run 0 queries");

    // 2. Missing and duplicate IDs preserve order and duplicate output behavior.
    reset_stats();
    let probe_ids = [ids[10], 999_999, ids[3], ids[10]];
    let summaries = db::article_summaries_by_ids(&conn, &probe_ids).unwrap();
    let dup_stats = read_stats();
    assert_eq!(dup_stats.summary_batch_queries, 1);
    assert_eq!(dup_stats.summary_single_queries, 0);
    let returned_ids: Vec<i64> = summaries.iter().map(|s| s.id).collect();
    assert_eq!(returned_ids, vec![ids[10], ids[3], ids[10]]);

    // 3. Inputs over ID_CHUNK (500) split into 2 chunks cleanly, including a cross-chunk duplicate ID.
    let mut over_chunk_ids = ids.clone();
    over_chunk_ids.push(ids[0]); // duplicate of first ID after chunk boundary

    reset_stats();
    let chunked_summaries = db::article_summaries_by_ids(&conn, &over_chunk_ids).unwrap();
    let summary_chunk_stats = read_stats();
    assert_eq!(
        summary_chunk_stats.summary_batch_queries, 2,
        "505 unique IDs must split into 2 ID_CHUNK=500 summary queries, got {:?}",
        summary_chunk_stats
    );
    assert_eq!(summary_chunk_stats.summary_single_queries, 0);
    assert_eq!(chunked_summaries.len(), 506);
    assert_eq!(chunked_summaries[0].id, ids[0]);
    assert_eq!(chunked_summaries[504].id, ids[504]);
    assert_eq!(chunked_summaries[505].id, ids[0]);

    reset_stats();
    let chunked_tags = db::article_ai_tags_by_ids(&conn, &over_chunk_ids).unwrap();
    let tag_chunk_stats = read_stats();
    conn.trace(None);

    assert_eq!(
        tag_chunk_stats.tag_batch_queries, 2,
        "505 unique IDs must split into 2 ID_CHUNK=500 AI tag queries, got {:?}",
        tag_chunk_stats
    );
    assert_eq!(tag_chunk_stats.tag_single_queries, 0);
    assert_eq!(chunked_tags.len(), 505);

    // Spot-check first (also duplicated across chunks), boundary, and last articles against single-article query.
    for &idx in &[0usize, 499, 500, 504] {
        let article_id = ids[idx];
        let expected = db::article_ai_tags(&conn, article_id).unwrap();
        let actual = chunked_tags.get(&article_id).unwrap();
        assert_eq!(
            actual, &expected,
            "batched tags must match single-article rowid order for idx={idx}"
        );
        assert_eq!(actual.len(), 2);
    }
}
