use papr_core::ingestion::refresh::upsert_articles_chunk;
use papr_core::{db, embeddings, models, topics, triage};
use rusqlite::{params, Connection};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tempfile::tempdir;

#[derive(Default, Debug, Clone)]
struct SqlTraceStats {
    total_sql: usize,
    outer_commits: usize,
    tag_df_scans: usize,
    tag_df_queries: usize,
    topic_queries: usize,
    topic_centroid_queries: usize,
    in_outer_tx: bool,
    savepoint_depth: usize,
}

thread_local! {
    static TRACE_STATS: RefCell<SqlTraceStats> = RefCell::new(SqlTraceStats::default());
}

fn trace_callback(sql: &str) {
    TRACE_STATS.with(|cell| {
        let mut s = cell.borrow_mut();
        s.total_sql += 1;
        let trimmed = sql.trim();
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("BEGIN") {
            s.in_outer_tx = true;
        } else if upper.starts_with("COMMIT") || upper.starts_with("END") {
            if s.in_outer_tx {
                s.in_outer_tx = false;
                s.outer_commits += 1;
            }
        } else if upper.starts_with("ROLLBACK") && !upper.starts_with("ROLLBACK TO") {
            s.in_outer_tx = false;
        } else if upper.starts_with("SAVEPOINT") {
            s.savepoint_depth += 1;
        } else if upper.starts_with("RELEASE") {
            if s.savepoint_depth > 0 {
                s.savepoint_depth -= 1;
                if !s.in_outer_tx && s.savepoint_depth == 0 {
                    s.outer_commits += 1;
                }
            }
        }
        if trimmed.contains("FROM article_ai_tags GROUP BY tag_norm") {
            s.tag_df_scans += 1;
            s.tag_df_queries += 1;
        } else if trimmed.contains("COUNT(DISTINCT article_id) FROM article_ai_tags") {
            s.tag_df_queries += 1;
        }
        if trimmed.contains("SELECT centroid_blob, centroid_model, centroid_dim FROM topics") {
            s.topic_centroid_queries += 1;
        } else if trimmed.contains("FROM topics") && upper.starts_with("SELECT") {
            s.topic_queries += 1;
        }
    });
}

fn reset_stats() {
    TRACE_STATS.with(|cell| {
        *cell.borrow_mut() = SqlTraceStats::default();
    });
}

fn read_stats() -> SqlTraceStats {
    TRACE_STATS.with(|cell| cell.borrow().clone())
}

fn make_article(guid: &str, title: &str, published_at: &str) -> db::NewArticle {
    db::NewArticle {
        guid: guid.to_string(),
        url: Some(format!("https://example.com/{guid}")),
        title: title.to_string(),
        author: Some("Author".to_string()),
        summary: Some("Summary text".to_string()),
        content_html: Some("<p>Body content</p>".to_string()),
        body_text: format!("Body content for {title}"),
        image_url: None,
        published_at: Some(published_at.to_string()),
        enclosures: Vec::new(),
            ..Default::default()
    }
}

fn seed_benchmark_db(conn: &Connection) -> (i64, Vec<i64>, Vec<models::TriageArticleInput>) {
    conn.execute(
        "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/feed.xml', 'Bench Feed', 'rss')",
        [],
    )
    .unwrap();
    let feed_id = conn.last_insert_rowid();

    // Seed 24 topics (6 pinned, with broad + specific seeds and stored centroids)
    for i in 0..24 {
        let seed_tags = vec![
            "ai".to_string(),
            format!("topic-seed-{i}"),
            format!("domain-{i}"),
        ];
        let muted_tags = vec![format!("muted-{i}")];
        let id = db::create_topic(
            conn,
            &db::TopicWrite {
                name: &format!("Topic Lane {i}"),
                description: "Benchmark topic",
                color: "#3b82f6",
                seed_tags: &seed_tags,
                muted_tags: &muted_tags,
                threshold: topics::DEFAULT_THRESHOLD,
                pinned: i < 6,
            },
        )
        .unwrap();
        let vec = vec![0.5f32; 8];
        let blob = embeddings::encode_f32_le(&vec);
        db::set_topic_centroid(conn, id, Some(&blob), Some("bench-model"), Some(8)).unwrap();
    }

    // Seed 400 background articles with 3 tags each = 1,200 article_ai_tags rows
    let tx = conn.unchecked_transaction().unwrap();
    for i in 0..400 {
        tx.execute(
            "INSERT INTO articles (feed_id, guid, url, title, body_text, published_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '2026-12-15T10:00:00Z')",
            params![
                feed_id,
                format!("bg-{i}"),
                format!("https://example.com/bg-{i}"),
                format!("Background article {i} about tech"),
                format!("Background body {i}"),
            ],
        )
        .unwrap();
        let aid = tx.last_insert_rowid();
        let tags = [
            ("ai", "AI"),
            (if i % 2 == 0 { "news" } else { "tech" }, "General"),
            (&format!("tag-{}", i % 40), "Specific"),
        ];
        for (norm, disp) in tags {
            tx.execute(
                "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display)
                 VALUES (?1, ?2, ?3)",
                params![aid, norm, disp],
            )
            .unwrap();
        }
    }

    // Seed 16 articles to be embedded
    let mut embed_ids = Vec::with_capacity(16);
    for i in 0..16 {
        tx.execute(
            "INSERT INTO articles (feed_id, guid, url, title, body_text, published_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '2026-12-15T11:00:00Z')",
            params![
                feed_id,
                format!("emb-{i}"),
                format!("https://example.com/emb-{i}"),
                format!("Topic Lane {} embedding story {i}", i % 24),
                format!("Embedding body {i}"),
            ],
        )
        .unwrap();
        embed_ids.push(tx.last_insert_rowid());
    }

    // Seed 12 articles to be triaged
    let mut triage_inputs = Vec::with_capacity(12);
    for i in 0..12 {
        let title = format!("Triage story {i} covering topic-seed-{}", i % 24);
        tx.execute(
            "INSERT INTO articles (feed_id, guid, url, title, body_text, published_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '2026-12-15T11:30:00Z')",
            params![
                feed_id,
                format!("tri-{i}"),
                format!("https://example.com/tri-{i}"),
                &title,
                format!("Triage body {i}"),
            ],
        )
        .unwrap();
        let aid = tx.last_insert_rowid();
        triage_inputs.push(models::TriageArticleInput {
            id: aid,
            title,
            feed_title: "Bench Feed".to_string(),
            snippet: format!("Triage body {i}"),
        });
    }
    tx.commit().unwrap();

    (feed_id, embed_ids, triage_inputs)
}

#[derive(Debug, PartialEq)]
struct TopicMatchSnapshot {
    topic_id: i64,
    article_id: i64,
    match_score_bits: u64,
    match_source: String,
    matched_tag: Option<String>,
}

fn snapshot_topic_articles(conn: &Connection) -> Vec<TopicMatchSnapshot> {
    let mut stmt = conn
        .prepare(
            "SELECT topic_id, article_id, match_score, match_source, matched_tag
             FROM topic_articles
             ORDER BY topic_id ASC, article_id ASC",
        )
        .unwrap();
    stmt.query_map([], |r| {
        Ok(TopicMatchSnapshot {
            topic_id: r.get(0)?,
            article_id: r.get(1)?,
            match_score_bits: r.get::<_, f64>(2)?.to_bits(),
            match_source: r.get(3)?,
            matched_tag: r.get(4)?,
        })
    })
    .unwrap()
    .collect::<Result<Vec<_>, _>>()
    .unwrap()
}

#[derive(Debug, PartialEq)]
struct TriageSnapshot {
    article_id: i64,
    status: String,
    final_score_bits: Option<u64>,
    interest_delta_bits: u64,
    user_rescued: bool,
}

fn snapshot_triage(conn: &Connection) -> Vec<TriageSnapshot> {
    let mut stmt = conn
        .prepare(
            "SELECT article_id, status, final_score, interest_delta, user_rescued
             FROM article_triage
             ORDER BY article_id ASC",
        )
        .unwrap();
    stmt.query_map([], |r| {
        Ok(TriageSnapshot {
            article_id: r.get(0)?,
            status: r.get(1)?,
            final_score_bits: r.get::<_, Option<f64>>(2)?.map(f64::to_bits),
            interest_delta_bits: r.get::<_, f64>(3)?.to_bits(),
            user_rescued: r.get::<_, i64>(4)? != 0,
        })
    })
    .unwrap()
    .collect::<Result<Vec<_>, _>>()
    .unwrap()
}

/// Regression test verifying SQLite query tracing and single-commit batching
/// across ingestion (64), embedding (16), and triage (12) on a seeded WAL DB
/// with 1,200 `article_ai_tags` rows and 24 topics.
#[test]
fn query_trace_regression_and_benchmark() {
    let dir = tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("bench.db")).unwrap();
    let (feed_id, embed_ids, triage_inputs) = seed_benchmark_db(&conn);

    conn.trace(Some(trace_callback));

    // 1. Ingest 64 articles in one chunk
    let ingest_batch: Vec<db::NewArticle> = (0..64)
        .map(|i| {
            make_article(
                &format!("ing-{i}"),
                &format!("Topic Lane {} launch notes {i}", i % 24),
                "2026-12-15T12:00:00Z",
            )
        })
        .collect();
    reset_stats();
    let t0 = Instant::now();
    let inserted = upsert_articles_chunk(&conn, feed_id, &ingest_batch, false, &[], "rss");
    let ingest_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let ingest_stats = read_stats();
    assert_eq!(inserted, 64);

    // 2. Embed 16 articles in one batch
    let vec = vec![0.5f32; 8];
    let blob = embeddings::encode_f32_le(&vec);
    let embed_items: Vec<(i64, usize, String, Vec<u8>)> = embed_ids
        .iter()
        .enumerate()
        .map(|(i, &id)| {
            let title = format!("Topic Lane {} embedding story {i}", i % 24);
            let body = format!("Embedding body {i}");
            let hash = embeddings::content_hash_for_embedding(&title, "Bench Feed", &body);
            (id, 8, hash, blob.clone())
        })
        .collect();
    reset_stats();
    let t0 = Instant::now();
    let embedded = db::upsert_article_embeddings_batch_ids(&conn, "bench-model", &embed_items)
        .unwrap()
        .ids
        .len();
    let embed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let embed_stats = read_stats();
    assert_eq!(embedded, 16);

    // 3. Triage 12 articles in one batch
    let mut parsed = HashMap::new();
    for (i, inp) in triage_inputs.iter().enumerate() {
        parsed.insert(
            inp.id,
            triage::ParsedTriageItem {
                base_score: 6.5,
                tags: vec!["AI".to_string(), format!("topic-seed-{}", i % 24)],
                reason: "Relevant story".to_string(),
            },
        );
    }
    reset_stats();
    let t0 = Instant::now();
    let tstats =
        triage::apply_triage_results(&conn, &triage_inputs, &parsed, "test-model", 7.5, 4.0)
            .unwrap();
    let triage_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let triage_stats = read_stats();
    assert_eq!(tstats.done, 12);

    eprintln!("=== AFTER BENCHMARK ===");
    eprintln!("INGEST (64): {ingest_ms:.2} ms | {ingest_stats:?}");
    eprintln!("EMBED  (16): {embed_ms:.2} ms | {embed_stats:?}");
    eprintln!("TRIAGE (12): {triage_ms:.2} ms | {triage_stats:?}");

    // Strict regression assertions: 1 outer commit, 1 tag_df scan, 1 topic query, 0 per-topic centroid queries
    for (name, st) in [
        ("ingest", &ingest_stats),
        ("embed", &embed_stats),
        ("triage", &triage_stats),
    ] {
        assert_eq!(
            st.outer_commits, 1,
            "{name} batch must execute exactly 1 outer commit, got {}",
            st.outer_commits
        );
        assert_eq!(
            st.tag_df_scans, 1,
            "{name} batch must run tag_document_frequencies once, got {}",
            st.tag_df_scans
        );
        assert_eq!(
            st.topic_queries, 1,
            "{name} batch must query topics once, got {}",
            st.topic_queries
        );
        assert_eq!(
            st.topic_centroid_queries, 0,
            "{name} batch must not run per-topic centroid queries, got {}",
            st.topic_centroid_queries
        );
    }
}

/// Equivalence test comparing batched vs single-article runs across ingestion,
/// embedding updates, and triage (including pinned topics, broad seed tags
/// crossing the DF threshold mid-batch, re-triaging existing tags, out-of-window
/// articles, and user_rescued stickiness).
#[test]
fn batched_and_single_article_pipelines_are_exact_equivalents() {
    let dir = tempdir().unwrap();
    let conn_single = db::open(&dir.path().join("single.db")).unwrap();
    let conn_batch = db::open(&dir.path().join("batch.db")).unwrap();

    // Seed both DBs identically
    let setup = |conn: &Connection| -> i64 {
        conn.execute(
            "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/feed.xml', 'Eq Feed', 'rss')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();

        // Topic 1: pinned, with a seed ("rising-tag") that starts below BROAD_TAG_MIN_COUNT (4/10)
        // and crosses >= 5 mid-batch during triage!
        db::create_topic(
            conn,
            &db::TopicWrite {
                name: "Pinned Rising",
                description: "Tests mid-batch broad_seeds transition",
                color: "#ef4444",
                seed_tags: &["rising-tag".to_string()],
                muted_tags: &["muted-tag".to_string()],
                threshold: topics::DEFAULT_THRESHOLD,
                pinned: true,
            },
        )
        .unwrap();

        // Topic 2: pinned, specific seed
        db::create_topic(
            conn,
            &db::TopicWrite {
                name: "Rust Systems",
                description: "Specific pinned topic",
                color: "#3b82f6",
                seed_tags: &["rust".to_string(), "systems".to_string()],
                muted_tags: &["crypto".to_string()],
                threshold: topics::DEFAULT_THRESHOLD,
                pinned: true,
            },
        )
        .unwrap();

        // Topic 3: unpinned, broad seed ("ai") + specific seed ("compiler")
        db::create_topic(
            conn,
            &db::TopicWrite {
                name: "Compilers",
                description: "Unpinned topic",
                color: "#10b981",
                seed_tags: &["ai".to_string(), "compiler".to_string()],
                muted_tags: &[],
                threshold: topics::DEFAULT_THRESHOLD,
                pinned: false,
            },
        )
        .unwrap();

        // Seed 10 background tagged articles: 6 have "ai" (already broad: 6/10 >= 0.10 & >= 5),
        // 4 have "rising-tag" (not yet broad: 4 < 5; the 5th article in the triage batch pushes it to 5/11 >= 0.10!)
        for i in 0..10 {
            conn.execute(
                "INSERT INTO articles (feed_id, guid, url, title, body_text, published_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, '2026-12-15T09:00:00Z')",
                params![
                    feed_id,
                    format!("seed-bg-{i}"),
                    format!("https://example.com/seed-bg-{i}"),
                    format!("Seed background {i}"),
                    "body",
                ],
            )
            .unwrap();
            let aid = conn.last_insert_rowid();
            if i < 6 {
                conn.execute(
                    "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, 'ai', 'AI')",
                    params![aid],
                )
                .unwrap();
            }
            if i < 4 {
                conn.execute(
                    "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, 'rising-tag', 'Rising Tag')",
                    params![aid],
                )
                .unwrap();
            }
            if i >= 6 {
                conn.execute(
                    "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, 'other', 'Other')",
                    params![aid],
                )
                .unwrap();
            }
        }
        feed_id
    };

    let feed_single = setup(&conn_single);
    let feed_batch = setup(&conn_batch);
    assert_eq!(feed_single, feed_batch);

    // --- 1. Ingestion equivalence (including in-window, out-of-window, title match) ---
    let ingest_articles = vec![
        make_article("eq-1", "Rust Systems deep dive", "2026-12-15T12:00:00Z"),
        make_article("eq-2", "Compilers optimization guide", "2026-12-15T12:00:00Z"),
        make_article("eq-3", "Old Rust Systems article", "2025-01-01T12:00:00Z"), // out-of-window
        make_article("eq-4", "Neutral headline", "2026-12-15T12:00:00Z"),
        make_article("eq-5", "Another neutral headline", "2026-12-15T12:00:00Z"),
        make_article("eq-6", "Third neutral headline", "2026-12-15T12:00:00Z"),
        make_article("eq-7", "Fourth neutral headline", "2026-12-15T12:00:00Z"),
    ];
    let mut single_new = 0usize;
    for a in &ingest_articles {
        if db::upsert_article(&conn_single, feed_single, a, true, &[]).unwrap() {
            single_new += 1;
        }
    }
    let batch_new = upsert_articles_chunk(&conn_batch, feed_batch, &ingest_articles, true, &[], "rss");
    assert_eq!(single_new, batch_new);
    assert_eq!(
        snapshot_topic_articles(&conn_single),
        snapshot_topic_articles(&conn_batch)
    );

    // --- 2. Embedding equivalence ---
    let get_eq_ids = |conn: &Connection| -> Vec<(i64, String, String)> {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, body_text FROM articles WHERE guid LIKE 'eq-%' ORDER BY id ASC",
            )
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    let rows_single = get_eq_ids(&conn_single);
    let rows_batch = get_eq_ids(&conn_batch);
    assert_eq!(rows_single, rows_batch);

    let vec = vec![0.25f32; 8];
    let blob = embeddings::encode_f32_le(&vec);
    let mut embed_items = Vec::new();
    for (id, title, body) in &rows_single {
        let hash = embeddings::content_hash_for_embedding(title, "Eq Feed", body);
        db::upsert_article_embedding(&conn_single, *id, "eq-model", 8, &hash, &blob).unwrap();
        embed_items.push((*id, 8, hash, blob.clone()));
    }
    let batch_emb = db::upsert_article_embeddings_batch_ids(&conn_batch, "eq-model", &embed_items)
        .unwrap()
        .ids
        .len();
    assert_eq!(batch_emb, rows_batch.len());
    assert_eq!(
        snapshot_topic_articles(&conn_single),
        snapshot_topic_articles(&conn_batch)
    );

    // --- 3. Triage equivalence (including mid-batch broad_seeds transition & re-triage) ---
    // Pre-mark eq-6 as user_rescued and give eq-7 an existing tag ("rising-tag") to test tag replacement
    let eq6_id = rows_single[5].0;
    let eq7_id = rows_single[6].0;
    for conn in [&conn_single, &conn_batch] {
        conn.execute(
            "INSERT INTO article_triage (article_id, status, base_score, interest_delta, final_score, ai_tags_json, reason, model_used, user_rescued)
             VALUES (?1, 'high', 2.0, 0.0, 7.5, '[]', 'rescued', 'm', 1)",
            params![eq6_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, 'old-tag', 'Old Tag')",
            params![eq7_id],
        )
        .unwrap();
    }

    let triage_inputs: Vec<models::TriageArticleInput> = rows_single
        .iter()
        .map(|(id, title, body)| models::TriageArticleInput {
            id: *id,
            title: title.clone(),
            feed_title: "Eq Feed".to_string(),
            snippet: body.clone(),
        })
        .collect();

    let mut parsed: HashMap<i64, triage::ParsedTriageItem> = HashMap::new();
    // eq-1: matches pinned Rust Systems via specific tag
    parsed.insert(
        rows_single[0].0,
        triage::ParsedTriageItem {
            base_score: 6.5,
            tags: vec!["rust".into(), "ai".into()],
            reason: "Rust systems".into(),
        },
    );
    // eq-2: out-of-band muted tag on Pinned Rising + specific tag on Compilers
    parsed.insert(
        rows_single[1].0,
        triage::ParsedTriageItem {
            base_score: 6.0,
            tags: vec!["compiler".into(), "muted-tag".into()],
            reason: "Compiler story".into(),
        },
    );
    // eq-3: out-of-window article with pinned tag (must NOT get +1.0 bonus or topic membership)
    parsed.insert(
        rows_single[2].0,
        triage::ParsedTriageItem {
            base_score: 6.5,
            tags: vec!["rust".into()],
            reason: "Old rust story".into(),
        },
    );
    // eq-4: adds 5th "rising-tag" -> before write it has count=4 (NOT broad, gets +1.0 bonus!);
    // after write count becomes 5 (NOW broad: 5/14 >= 0.10 & >= 5, so eq-4 match and eq-5 bonus both see it as broad!)
    parsed.insert(
        rows_single[3].0,
        triage::ParsedTriageItem {
            base_score: 6.5,
            tags: vec!["rising-tag".into()],
            reason: "Pushes rising-tag over broad threshold".into(),
        },
    );
    // eq-5: sees "rising-tag" as BROAD now (no +1.0 bonus, no topic match)
    parsed.insert(
        rows_single[4].0,
        triage::ParsedTriageItem {
            base_score: 6.5,
            tags: vec!["rising-tag".into()],
            reason: "After broad threshold".into(),
        },
    );
    // eq-6: low score, but user_rescued = 1 must stay 'high'
    parsed.insert(
        rows_single[5].0,
        triage::ParsedTriageItem {
            base_score: 2.0,
            tags: vec!["misc".into()],
            reason: "Low score rescued".into(),
        },
    );
    // eq-7: replaces old-tag with rust
    parsed.insert(
        rows_single[6].0,
        triage::ParsedTriageItem {
            base_score: 6.6,
            tags: vec!["rust".into()],
            reason: "Replaces old tag".into(),
        },
    );

    // Run single-article reference path on conn_single (calling single-article helpers one by one)
    let signals = db::interest_signal_map(&conn_single).unwrap();
    for article in &triage_inputs {
        let item = parsed.get(&article.id).unwrap();
        let feed_bonus = db::feed_star_bonus_for_article(&conn_single, article.id).unwrap_or(0.0);
        let topic_tag_norms: HashSet<String> = item
            .tags
            .iter()
            .filter_map(|t| triage::normalize_tag(t).map(|(n, _)| n))
            .collect();
        let topic_bonus =
            topics::pinned_topic_bonus_for_tags(&conn_single, article.id, &topic_tag_norms);
        let (interest_delta, final_score) = triage::compute_final_score(
            item.base_score,
            &item.tags,
            &signals,
            feed_bonus,
            topic_bonus,
        );
        let rescued = db::article_triage_meta(&conn_single, article.id)
            .unwrap()
            .map(|m| m.user_rescued)
            .unwrap_or(false);
        let status = triage::resolve_triage_status(final_score, rescued, 7.5, 4.0);
        let mut seen = HashSet::new();
        let tags: Vec<(String, String)> = item
            .tags
            .iter()
            .filter_map(|t| triage::normalize_tag(t))
            .filter(|(n, _)| seen.insert(n.clone()))
            .collect();
        let mut matcher = topics::TopicBatchMatcher::load(&conn_single).unwrap();
        db::upsert_article_triage_with_matcher(
            &conn_single,
            article.id,
            &db::NewArticleTriage {
                status,
                base_score: Some(item.base_score),
                interest_delta,
                final_score: Some(final_score),
                ai_tags: item.tags.clone(),
                reason: &item.reason,
                model_used: "eq-model",
            },
            &tags,
            &mut matcher,
        )
        .unwrap();
    }

    // Run batched apply_triage_results on conn_batch
    triage::apply_triage_results(&conn_batch, &triage_inputs, &parsed, "eq-model", 7.5, 4.0)
        .unwrap();

    assert_eq!(
        snapshot_triage(&conn_single),
        snapshot_triage(&conn_batch),
        "triage scores/status must match identically between single-article and batched runs"
    );
    assert_eq!(
        snapshot_topic_articles(&conn_single),
        snapshot_topic_articles(&conn_batch),
        "topic_articles memberships/scores must match identically between single-article and batched runs"
    );
}

/// Verify per-article error isolation via nested savepoints across ingestion
/// and embedding batches, and best-effort topic matching during ingest.
#[test]
fn per_article_savepoint_error_isolation() {
    let dir = tempdir().unwrap();
    let conn = db::open(&dir.path().join("iso.db")).unwrap();
    conn.execute(
        "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/feed.xml', 'Iso Feed', 'rss')",
        [],
    )
    .unwrap();
    let feed_id = conn.last_insert_rowid();
    db::create_topic(
        &conn,
        &db::TopicWrite {
            name: "Rust",
            description: "Rust topic",
            color: "#3b82f6",
            seed_tags: &["rust".to_string()],
            muted_tags: &[],
            threshold: topics::DEFAULT_THRESHOLD,
            pinned: false,
        },
    )
    .unwrap();

    // 1. Trigger a failure on one article insert in upsert_articles_chunk; siblings must survive.
    conn.execute_batch(
        "CREATE TRIGGER fail_bad_guid BEFORE INSERT ON articles
         WHEN NEW.guid = 'bad-guid'
         BEGIN
             SELECT RAISE(ABORT, 'simulated insert failure');
         END;",
    )
    .unwrap();

    let chunk = vec![
        make_article("ok-1", "Rust article 1", "2026-12-15T12:00:00Z"),
        make_article("bad-guid", "Rust article bad", "2026-12-15T12:00:00Z"),
        make_article("ok-2", "Rust article 2", "2026-12-15T12:00:00Z"),
    ];
    let inserted = upsert_articles_chunk(&conn, feed_id, &chunk, false, &[], "rss");
    assert_eq!(inserted, 2);
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2);

    // 2. Trigger a failure during topic_articles write for a new article; the inserted article must survive.
    conn.execute_batch(
        "CREATE TRIGGER fail_topic_match BEFORE INSERT ON topic_articles
         WHEN NEW.article_id IN (SELECT id FROM articles WHERE guid = 'match-fail')
         BEGIN
             SELECT RAISE(ABORT, 'simulated topic match failure');
         END;",
    )
    .unwrap();
    let chunk2 = vec![make_article(
        "match-fail",
        "Rust article whose match fails",
        "2026-12-15T12:00:00Z",
    )];
    let inserted2 = upsert_articles_chunk(&conn, feed_id, &chunk2, false, &[], "rss");
    assert_eq!(inserted2, 1);
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM articles WHERE guid = 'match-fail')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(exists, "article must persist even if topic matching fails");

    // 3. In upsert_article_embeddings_batch_ids, a topic_articles failure on 'match-fail'
    // rolls back ONLY that article's embedding while valid siblings commit.
    let mut stmt = conn
        .prepare("SELECT id, guid, title, body_text FROM articles ORDER BY id ASC")
        .unwrap();
    let articles: Vec<(i64, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let blob = embeddings::encode_f32_le(&[0.5f32; 8]);
    let items: Vec<(i64, usize, String, Vec<u8>)> = articles
        .iter()
        .map(|(id, _, title, body)| {
            let hash = embeddings::content_hash_for_embedding(title, "Iso Feed", body);
            (*id, 8, hash, blob.clone())
        })
        .collect();
    let written = db::upsert_article_embeddings_batch_ids(&conn, "iso-model", &items)
        .unwrap()
        .ids
        .len();
    assert_eq!(written, 2, "only the 2 valid siblings should commit");
    let emb_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM article_embeddings", [], |r| r.get(0))
        .unwrap();
    assert_eq!(emb_count, 2);
}

/// Regression test and before/after benchmark verifying that
/// `db::upsert_articles_batch` and `db::refresh_parser_articles_batch` each
/// execute exactly 1 outer commit and 2 `article_ai_tags` DF queries total
/// across a multi-article batch while remaining functionally identical to
/// unbatched loops.
#[test]
fn batch_upsert_and_parser_refresh_sql_trace_regression_and_benchmark() {
    let dir = tempdir().unwrap();
    let mut conn_before = db::open(&dir.path().join("before.db")).unwrap();
    let mut conn_after = db::open(&dir.path().join("after.db")).unwrap();
    let (feed_before, _, _) = seed_benchmark_db(&conn_before);
    let (feed_after, _, _) = seed_benchmark_db(&conn_after);
    assert_eq!(feed_before, feed_after);

    conn_before.trace(Some(trace_callback));
    conn_after.trace(Some(trace_callback));

    let batch_size = 40usize;
    let initial_articles: Vec<db::NewArticle> = (0..batch_size)
        .map(|i| {
            make_article(
                &format!("bu-{i}"),
                &format!("Topic Lane {} initial post {i}", i % 24),
                "2026-12-15T12:00:00Z",
            )
        })
        .collect();

    // 1a. Unbatched upsert loop (before)
    reset_stats();
    let t0 = Instant::now();
    let mut before_inserted = 0usize;
    for a in &initial_articles {
        if db::upsert_article(&conn_before, feed_before, a, false, &[]).unwrap() {
            before_inserted += 1;
        }
    }
    let upsert_before_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let upsert_before_stats = read_stats();
    assert_eq!(before_inserted, batch_size);

    // 1b. Shared batch upsert helper (after)
    reset_stats();
    let t0 = Instant::now();
    let upsert_summary = db::upsert_articles_batch(
        &conn_after,
        feed_after,
        &initial_articles,
        false,
        &[],
        db::BatchErrorMode::FailFast,
    )
    .unwrap();
    let upsert_after_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let upsert_after_stats = read_stats();
    assert_eq!(upsert_summary.inserted, batch_size);
    assert_eq!(upsert_summary.failed, 0);
    assert_eq!(
        snapshot_topic_articles(&conn_before),
        snapshot_topic_articles(&conn_after),
        "batched upsert must match unbatched topic attribution identically"
    );

    // 2. Updated parser articles (changed titles + bodies so every row updates and rematches)
    let refreshed_articles: Vec<db::NewArticle> = (0..batch_size)
        .map(|i| {
            let mut a = make_article(
                &format!("bu-{i}"),
                &format!("Topic Lane {} upgraded detail {i}", (i + 1) % 24),
                "2026-12-15T12:00:00Z",
            );
            a.content_html = Some(format!("<p>Full upgraded body content {i}</p>"));
            a.body_text = format!("Full upgraded body content {i}");
            a
        })
        .collect();

    // 2a. Unbatched parser refresh loop (before)
    reset_stats();
    let t0 = Instant::now();
    let mut before_updated = 0usize;
    for a in &refreshed_articles {
        if matches!(
            db::refresh_parser_article_with_status(&conn_before, feed_before, a, &[]).unwrap(),
            db::ParserRefreshOutcome::Updated
        ) {
            before_updated += 1;
        }
    }
    let _ = db::touch_feed(&conn_before, feed_before);
    let refresh_before_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let refresh_before_stats = read_stats();
    assert_eq!(before_updated, batch_size);

    // 2b. Shared batch parser refresh helper with touch_feed in same transaction (after)
    reset_stats();
    let t0 = Instant::now();
    let refresh_summary = db::refresh_parser_articles_batch(
        &conn_after,
        feed_after,
        &refreshed_articles,
        &[],
        true,
    )
    .unwrap();
    let refresh_after_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let refresh_after_stats = read_stats();
    assert_eq!(refresh_summary.updated, batch_size);
    assert_eq!(refresh_summary.failed, 0);
    assert!(
        db::feed_last_fetched(&conn_after, feed_after)
            .unwrap()
            .is_some(),
        "refresh_parser_articles_batch with touch_feed_after=true must set last_fetched_at"
    );
    assert_eq!(
        snapshot_topic_articles(&conn_before),
        snapshot_topic_articles(&conn_after),
        "batched parser refresh must match unbatched topic attribution identically"
    );

    eprintln!("=== BEFORE vs AFTER (BATCH HELPERS, N={batch_size}) ===");
    eprintln!("UPSERT  BEFORE: {upsert_before_ms:.2} ms | {upsert_before_stats:?}");
    eprintln!("UPSERT  AFTER : {upsert_after_ms:.2} ms | {upsert_after_stats:?}");
    eprintln!("REFRESH BEFORE: {refresh_before_ms:.2} ms | {refresh_before_stats:?}");
    eprintln!("REFRESH AFTER : {refresh_after_ms:.2} ms | {refresh_after_stats:?}");

    // Unbatched paths scale O(M) in commits and O(2*M) in article_ai_tags DF queries
    assert!(upsert_before_stats.outer_commits >= batch_size);
    assert_eq!(upsert_before_stats.tag_df_queries, batch_size * 2);
    assert!(refresh_before_stats.outer_commits >= batch_size);
    assert_eq!(refresh_before_stats.tag_df_queries, batch_size * 2);

    // Strict regression assertions: 1 outer commit, 2 article_ai_tags DF queries, 1 topic query
    for (name, st) in [
        ("upsert_articles_batch", &upsert_after_stats),
        ("refresh_parser_articles_batch", &refresh_after_stats),
    ] {
        assert_eq!(
            st.outer_commits, 1,
            "{name} must execute exactly 1 outer commit, got {}",
            st.outer_commits
        );
        assert_eq!(
            st.tag_df_queries, 2,
            "{name} must execute exactly 2 article_ai_tags DF queries total, got {}",
            st.tag_df_queries
        );
        assert_eq!(
            st.tag_df_scans, 1,
            "{name} must run tag_document_frequencies once, got {}",
            st.tag_df_scans
        );
        assert_eq!(
            st.topic_queries, 1,
            "{name} must query topics once, got {}",
            st.topic_queries
        );
        assert_eq!(
            st.topic_centroid_queries, 0,
            "{name} must not run per-topic centroid queries, got {}",
            st.topic_centroid_queries
        );
    }
}

/// Verify BestEffort vs FailFast error handling in `upsert_articles_batch` and
/// per-article error isolation + empty-batch `touch_feed` in
/// `refresh_parser_articles_batch`.
#[test]
fn batch_upsert_and_parser_refresh_error_modes_and_isolation() {
    let dir = tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("modes.db")).unwrap();
    let (feed_id, _, _) = seed_benchmark_db(&conn);

    conn.execute_batch(
        "CREATE TRIGGER fail_bad_upsert BEFORE INSERT ON articles
         WHEN NEW.guid = 'bad-upsert'
         BEGIN
             SELECT RAISE(ABORT, 'simulated upsert failure');
         END;
         CREATE TRIGGER fail_bad_refresh BEFORE UPDATE ON articles
         WHEN OLD.guid = 'ok-1' AND NEW.title LIKE 'TriggerFail%'
         BEGIN
             SELECT RAISE(ABORT, 'simulated refresh failure');
         END;",
    )
    .unwrap();

    conn.trace(Some(trace_callback));

    // 1. FailFast rolls back the entire transaction on error
    let fail_fast_batch = vec![
        make_article("ff-1", "Topic Lane 0 ff1", "2026-12-15T12:00:00Z"),
        make_article("bad-upsert", "Topic Lane 0 bad", "2026-12-15T12:00:00Z"),
        make_article("ff-2", "Topic Lane 0 ff2", "2026-12-15T12:00:00Z"),
    ];
    let err = db::upsert_articles_batch(
        &conn,
        feed_id,
        &fail_fast_batch,
        false,
        &[],
        db::BatchErrorMode::FailFast,
    );
    assert!(err.is_err(), "FailFast must propagate the first article error");
    let ff_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM articles WHERE guid LIKE 'ff-%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        ff_count, 0,
        "FailFast must roll back earlier articles in the failed transaction"
    );

    // 2. BestEffort isolates the bad article via savepoint, counts it, and commits siblings in 1 tx
    let best_effort_batch = vec![
        make_article("ok-1", "Topic Lane 1 ok1", "2026-12-15T12:00:00Z"),
        make_article("bad-upsert", "Topic Lane 1 bad", "2026-12-15T12:00:00Z"),
        make_article("ok-2", "Topic Lane 2 ok2", "2026-12-15T12:00:00Z"),
    ];
    reset_stats();
    let summary = db::upsert_articles_batch(
        &conn,
        feed_id,
        &best_effort_batch,
        false,
        &[],
        db::BatchErrorMode::BestEffort,
    )
    .unwrap();
    let stats = read_stats();
    assert_eq!(summary.inserted, 2);
    assert_eq!(summary.failed, 1);
    assert_eq!(stats.outer_commits, 1);
    assert_eq!(stats.tag_df_queries, 2);

    // 3. refresh_parser_articles_batch isolates a failing update and still commits sibling + touch_feed
    let mut bad_refresh = make_article("ok-1", "TriggerFail title", "2026-12-15T12:00:00Z");
    bad_refresh.body_text = "Updated body 1".to_string();
    let mut good_refresh = make_article("ok-2", "Topic Lane 3 updated ok2", "2026-12-15T12:00:00Z");
    good_refresh.body_text = "Updated body 2".to_string();
    reset_stats();
    let refresh_summary = db::refresh_parser_articles_batch(
        &conn,
        feed_id,
        &[bad_refresh, good_refresh],
        &[],
        true,
    )
    .unwrap();
    let refresh_stats = read_stats();
    assert_eq!(refresh_summary.updated, 1);
    assert_eq!(refresh_summary.failed, 1);
    assert_eq!(refresh_stats.outer_commits, 1);
    assert_eq!(refresh_stats.tag_df_queries, 2);
    assert!(db::feed_last_fetched(&conn, feed_id).unwrap().is_some());

    // 4. Empty slice with touch_feed_after=true skips TopicBatchMatcher::load and still touches feed
    reset_stats();
    let empty_summary = db::refresh_parser_articles_batch(&conn, feed_id, &[], &[], true).unwrap();
    let empty_stats = read_stats();
    assert_eq!(empty_summary, db::BatchParserRefreshSummary::default());
    assert_eq!(empty_stats.outer_commits, 1);
    assert_eq!(empty_stats.tag_df_queries, 0);
}
