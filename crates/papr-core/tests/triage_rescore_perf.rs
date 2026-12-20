use papr_core::{db, topics, triage};
use rusqlite::{params, Connection};
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Instant;
use tempfile::tempdir;

#[derive(Default, Debug, Clone)]
struct RescoreSqlStats {
    total_sql: usize,
    selects: usize,
    per_article_tag_queries: usize,
    batch_tag_queries: usize,
    feed_star_queries: usize,
    triage_updates: usize,
    savepoints: usize,
    releases: usize,
}

thread_local! {
    static RESCORE_STATS: RefCell<RescoreSqlStats> = RefCell::new(RescoreSqlStats::default());
}

fn trace_rescore_sql(sql: &str) {
    RESCORE_STATS.with(|cell| {
        let mut s = cell.borrow_mut();
        s.total_sql += 1;
        let trimmed = sql.trim();
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("SELECT") {
            s.selects += 1;
        }
        if trimmed.contains("FROM article_ai_tags") && trimmed.contains("WHERE article_id =") {
            s.per_article_tag_queries += 1;
        } else if trimmed.contains("FROM article_ai_tags") {
            s.batch_tag_queries += 1;
        }
        if trimmed.contains("SUM(is_starred)") || trimmed.contains("SUM(a.is_starred)") {
            s.feed_star_queries += 1;
        }
        if upper.starts_with("UPDATE ARTICLE_TRIAGE") {
            s.triage_updates += 1;
        }
        if upper.starts_with("SAVEPOINT") {
            s.savepoints += 1;
        }
        if upper.starts_with("RELEASE") {
            s.releases += 1;
        }
    });
}

fn reset_stats() {
    RESCORE_STATS.with(|cell| {
        *cell.borrow_mut() = RescoreSqlStats::default();
    });
}

fn read_stats() -> RescoreSqlStats {
    RESCORE_STATS.with(|cell| cell.borrow().clone())
}

#[derive(Debug, PartialEq)]
struct TriageRowSnapshot {
    article_id: i64,
    status: String,
    interest_delta_bits: u64,
    final_score_bits: Option<u64>,
    user_rescued: bool,
}

fn snapshot_triage(conn: &Connection) -> Vec<TriageRowSnapshot> {
    let mut stmt = conn
        .prepare(
            "SELECT article_id, status, interest_delta, final_score, user_rescued
             FROM article_triage
             ORDER BY article_id ASC",
        )
        .unwrap();
    stmt.query_map([], |r| {
        Ok(TriageRowSnapshot {
            article_id: r.get(0)?,
            status: r.get(1)?,
            interest_delta_bits: r.get::<_, f64>(2)?.to_bits(),
            final_score_bits: r.get::<_, Option<f64>>(3)?.map(f64::to_bits),
            user_rescued: r.get::<_, i64>(4)? != 0,
        })
    })
    .unwrap()
    .collect::<Result<Vec<_>, _>>()
    .unwrap()
}

/// Seed `num_feeds` feeds with `unread_count` unread triaged articles (distributed
/// across feeds) plus historical (>30d) articles per feed to exercise the covering
/// index, pinned topics, manual interest signals, and rescued rows.
fn seed_rescore_fixture(conn: &Connection, num_feeds: usize, unread_count: usize) -> Vec<i64> {
    let tx = conn.unchecked_transaction().unwrap();
    let mut feed_ids = Vec::with_capacity(num_feeds);
    for f in 0..num_feeds {
        tx.execute(
            "INSERT INTO feeds (feed_url, title, source_type) VALUES (?1, ?2, 'rss')",
            params![
                format!("https://example.com/feed-{f}.xml"),
                format!("Feed {f}")
            ],
        )
        .unwrap();
        feed_ids.push(tx.last_insert_rowid());
    }

    // Create 4 pinned topics matching specific tags.
    let mut topic_ids = Vec::new();
    for t in 0..4 {
        tx.execute(
            "INSERT INTO topics (name, description, color, seed_tags_json, muted_tags_json, threshold, pinned, position)
             VALUES (?1, 'desc', 'clay', ?2, '[]', 0.6, 1, ?3)",
            params![
                format!("Pinned Topic {t}"),
                format!(r#"["topic-tag-{t}"]"#),
                t as i64
            ],
        )
        .unwrap();
        topic_ids.push(tx.last_insert_rowid());
    }

    // Insert manual interest signals (no time decay -> deterministic parity).
    for (norm, disp, weight) in [
        ("rust", "Rust", 1.5),
        ("sqlite", "SQLite", 1.2),
        ("noise", "Noise", -1.4),
        ("clickbait", "Clickbait", -2.0),
    ] {
        tx.execute(
            "INSERT INTO user_interest_signals (tag_norm, tag_display, weight, source, hit_count, updated_at)
             VALUES (?1, ?2, ?3, 'manual', 3, '2026-12-01T00:00:00Z')",
            params![norm, disp, weight],
        )
        .unwrap();
    }

    // Seed 20 historical (>60d old) read articles per feed (some starred) to ensure
    // the 30-day filter in feed star-rate queries excludes old rows.
    for (f_idx, &feed_id) in feed_ids.iter().enumerate() {
        for h in 0..20 {
            let starred = i64::from(h < 10);
            tx.execute(
                "INSERT INTO articles (feed_id, guid, title, body_text, published_at, fetched_at, is_read, is_starred)
                 VALUES (?1, ?2, ?3, 'old body', datetime('now', '-60 days'), datetime('now', '-60 days'), 1, ?4)",
                params![feed_id, format!("hist-{f_idx}-{h}"), format!("Hist {f_idx}-{h}"), starred],
            )
            .unwrap();
        }
    }

    // Seed `unread_count` unread triaged articles across `num_feeds` feeds.
    // Every 4th feed has >= 20% recent stars (earning +0.5 feed star bonus).
    let mut article_ids = Vec::with_capacity(unread_count);
    for i in 0..unread_count {
        let f_idx = i % num_feeds;
        let feed_id = feed_ids[f_idx];
        let per_feed_idx = i / num_feeds;
        let is_starred = i64::from(f_idx.is_multiple_of(4) && per_feed_idx.is_multiple_of(3));
        tx.execute(
            "INSERT INTO articles (feed_id, guid, title, body_text, published_at, fetched_at, is_read, is_starred)
             VALUES (?1, ?2, ?3, 'body', datetime('now', '-2 days'), datetime('now', '-2 days'), 0, ?4)",
            params![feed_id, format!("unread-{i}"), format!("Unread {i}"), is_starred],
        )
        .unwrap();
        let aid = tx.last_insert_rowid();
        article_ids.push(aid);

        let base_score = ((i % 90) as f64) / 10.0 + 1.0; // 1.0 .. 9.9
        let rescued = i64::from(i % 97 == 0);
        // Start with stale initial values so first rescore updates them.
        tx.execute(
            "INSERT INTO article_triage (article_id, status, base_score, interest_delta, final_score, ai_tags_json, reason, model_used, user_rescued, updated_at)
             VALUES (?1, 'normal', ?2, 0.0, ?2, '[]', 'reason', 'bench', ?3, '2026-01-01T00:00:00Z')",
            params![aid, base_score, rescued],
        )
        .unwrap();

        let primary_tag = match i % 5 {
            0 => ("rust", "Rust"),
            1 => ("sqlite", "SQLite"),
            2 => ("noise", "Noise"),
            3 => ("clickbait", "Clickbait"),
            _ => ("general", "General"),
        };
        let secondary = format!("domain-{}", i % 25);
        tx.execute(
            "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, ?2, ?3)",
            params![aid, primary_tag.0, primary_tag.1],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO article_ai_tags (article_id, tag_norm, tag_display) VALUES (?1, ?2, ?3)",
            params![aid, secondary, secondary],
        )
        .unwrap();

        if i % 10 == 0 {
            let topic_id = topic_ids[(i / 10) % topic_ids.len()];
            tx.execute(
                "INSERT INTO topic_articles (topic_id, article_id, match_score, match_source, matched_tag)
                 VALUES (?1, ?2, 0.85, 'tag', 'rust')",
                params![topic_id, aid],
            )
            .unwrap();
        }
    }

    tx.commit().unwrap();
    article_ids
}

/// Exact reference implementation of the pre-optimization N+1 rescore logic,
/// used to assert bit-for-bit score parity and before/after latency.
fn legacy_recompute_unread_triage_scores(conn: &Connection) -> usize {
    let mut stmt = conn
        .prepare(
            "SELECT t.article_id, COALESCE(t.base_score, 0.0), t.user_rescued, a.feed_id
             FROM article_triage t
             JOIN articles a ON a.id = t.article_id
             WHERE a.is_read = 0 AND t.status != 'failed'",
        )
        .unwrap();
    let base_rows: Vec<(i64, f64, bool, i64)> = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, i64>(3)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let mut rows = Vec::with_capacity(base_rows.len());
    for (id, base, rescued, feed_id) in base_rows {
        rows.push((
            id,
            base,
            db::article_ai_tags(conn, id).unwrap(),
            rescued,
            feed_id,
        ));
    }

    let (high_th, low_th) = triage::triage_thresholds(conn);
    let signals = db::interest_signal_map(conn).unwrap();
    let pinned_topic_articles =
        db::pinned_topic_article_ids(conn, topics::REMATCH_WINDOW_DAYS).unwrap();
    let mut feed_bonus: HashMap<i64, f64> = HashMap::new();
    let mut updates: Vec<(i64, f64, f64, String)> = Vec::with_capacity(rows.len());
    for (article_id, base_score, tags, rescued, feed_id) in rows {
        let bonus = match feed_bonus.entry(feed_id) {
            std::collections::hash_map::Entry::Occupied(e) => *e.get(),
            std::collections::hash_map::Entry::Vacant(e) => {
                *e.insert(db::feed_star_bonus(conn, feed_id).unwrap())
            }
        };
        let tags_display: Vec<String> = tags.into_iter().map(|(_, d)| d).collect();
        let topic_bonus = if pinned_topic_articles.contains(&article_id) {
            1.0
        } else {
            0.0
        };
        let (interest_delta, final_score) =
            triage::compute_final_score(base_score, &tags_display, &signals, bonus, topic_bonus);
        let final_score = if rescued {
            final_score.max(high_th)
        } else {
            final_score
        };
        let status = triage::resolve_triage_status(final_score, rescued, high_th, low_th);
        updates.push((article_id, interest_delta, final_score, status.to_string()));
    }

    conn.execute_batch("SAVEPOINT triage_rescore").unwrap();
    for (article_id, interest_delta, final_score, status) in &updates {
        conn.execute(
            "UPDATE article_triage
             SET interest_delta = ?2, final_score = ?3, status = ?4,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
             WHERE article_id = ?1",
            params![article_id, interest_delta, final_score, status],
        )
        .unwrap();
    }
    conn.execute_batch("RELEASE triage_rescore").unwrap();
    updates.len()
}

#[test]
fn covering_index_is_used_by_explain_query_plan() {
    let dir = tempdir().unwrap();
    let conn = db::open(&dir.path().join("plan.db")).unwrap();
    seed_rescore_fixture(&conn, 20, 200);

    let explain = |sql: &str| -> Vec<String> {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };

    let single_plan = explain(
        "SELECT COUNT(*), COALESCE(SUM(is_starred), 0) FROM articles
         WHERE feed_id = 1 AND fetched_at >= datetime('now', '-30 days')",
    );
    let single_joined = single_plan.join(" | ");
    assert!(
        single_joined.contains("COVERING INDEX idx_articles_feed_fetched_starred"),
        "single-feed star bonus plan did not use covering index: {single_joined}"
    );
    assert!(
        !single_joined.contains("SCAN articles"),
        "single-feed star bonus plan must not full-scan articles: {single_joined}"
    );

    let grouped_plan = explain(
        "SELECT a.feed_id, COUNT(*), COALESCE(SUM(a.is_starred), 0)
         FROM articles a
         WHERE a.feed_id IN (
             SELECT DISTINCT a2.feed_id
             FROM article_triage t
             JOIN articles a2 ON a2.id = t.article_id
             WHERE a2.is_read = 0 AND t.status != 'failed'
         )
         AND a.fetched_at >= datetime('now', '-30 days')
         GROUP BY a.feed_id",
    );
    let grouped_joined = grouped_plan.join(" | ");
    assert!(
        grouped_joined.contains("COVERING INDEX idx_articles_feed_fetched_starred"),
        "grouped feed star bonus plan did not use covering index: {grouped_joined}"
    );
    assert!(
        !grouped_joined.contains("SCAN a "),
        "grouped feed star bonus plan must not full-scan articles: {grouped_joined}"
    );
}

#[test]
fn bulk_triage_rescore_5000_articles_parity_bounded_queries_and_diff_writes() {
    const NUM_FEEDS: usize = 100;
    const UNREAD_ARTICLES: usize = 5_000;

    let dir = tempdir().unwrap();
    let conn_legacy = db::open(&dir.path().join("legacy.db")).unwrap();
    let mut conn_batched = db::open(&dir.path().join("batched.db")).unwrap();

    seed_rescore_fixture(&conn_legacy, NUM_FEEDS, UNREAD_ARTICLES);
    seed_rescore_fixture(&conn_batched, NUM_FEEDS, UNREAD_ARTICLES);

    // 1. Run legacy reference rescore (all 5,000 rows stale -> all updated) and measure.
    let t_legacy_full = Instant::now();
    let legacy_count = legacy_recompute_unread_triage_scores(&conn_legacy);
    let legacy_full_ms = t_legacy_full.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(legacy_count, UNREAD_ARTICLES);

    // 2. Run batched rescore on identical DB with SQL tracing enabled.
    conn_batched.trace(Some(trace_rescore_sql));
    reset_stats();
    let t_batched_full = Instant::now();
    let batched_written = triage::recompute_unread_triage_scores(&conn_batched).unwrap();
    let batched_full_ms = t_batched_full.elapsed().as_secs_f64() * 1000.0;
    let stats_full = read_stats();

    // Exact bit-for-bit parity between legacy and batched rescore.
    assert_eq!(
        snapshot_triage(&conn_batched),
        snapshot_triage(&conn_legacy),
        "batched rescore must match legacy rescore bit-for-bit across all 5,000 articles"
    );
    assert!(batched_written > 0);
    assert_eq!(
        stats_full.per_article_tag_queries, 0,
        "must execute zero per-article article_ai_tags queries during bulk rescore"
    );
    assert_eq!(
        stats_full.batch_tag_queries, 1,
        "must batch-load unread AI tags in exactly 1 SQL query"
    );
    assert_eq!(
        stats_full.feed_star_queries, 1,
        "must compute feed star bonuses in exactly 1 grouped SQL query"
    );
    assert_eq!(
        stats_full.selects, 7,
        "expected constant 7 read queries (triaged_unread_rows x2 + thresholds x2 + signals + pinned_topics + feed_star_bonuses), got {:?}",
        stats_full
    );
    assert_eq!(stats_full.triage_updates, batched_written);
    assert_eq!(stats_full.savepoints, 1);
    assert_eq!(stats_full.releases, 1);

    // 3. Re-run with NO changes: must write ZERO rows and skip SAVEPOINT/UPDATE entirely.
    conn_batched.trace(None);
    let sentinel = "2025-05-05T05:05:05Z";
    conn_batched
        .execute(
            "UPDATE article_triage SET updated_at = ?1",
            params![sentinel],
        )
        .unwrap();

    let t_legacy_noop = Instant::now();
    legacy_recompute_unread_triage_scores(&conn_legacy);
    let legacy_noop_ms = t_legacy_noop.elapsed().as_secs_f64() * 1000.0;

    conn_batched.trace(Some(trace_rescore_sql));
    reset_stats();
    let t_batched_noop = Instant::now();
    let noop_written = triage::recompute_unread_triage_scores(&conn_batched).unwrap();
    let batched_noop_ms = t_batched_noop.elapsed().as_secs_f64() * 1000.0;
    let stats_noop = read_stats();

    assert_eq!(
        noop_written, 0,
        "no rows should be written when scores are unchanged"
    );
    assert_eq!(
        stats_noop.triage_updates, 0,
        "must execute zero UPDATE statements on no-op rescore"
    );
    assert_eq!(
        stats_noop.savepoints, 0,
        "must skip SAVEPOINT when no rows changed"
    );
    assert_eq!(stats_noop.per_article_tag_queries, 0);
    assert_eq!(stats_noop.feed_star_queries, 1);

    conn_batched.trace(None);
    let modified_timestamps: i64 = conn_batched
        .query_row(
            "SELECT COUNT(*) FROM article_triage WHERE updated_at != ?1",
            params![sentinel],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        modified_timestamps, 0,
        "updated_at must not be modified on unchanged rows"
    );

    // 4. Mutate one tag signal ("rust", present on 1,000 of 5,000 articles) and verify
    //    only affected rows are written and parity still holds.
    db::upsert_manual_interest_signal(&conn_legacy, "rust", "Rust", 2.5).unwrap();
    db::upsert_manual_interest_signal(&conn_batched, "rust", "Rust", 2.5).unwrap();

    let t_legacy_partial = Instant::now();
    legacy_recompute_unread_triage_scores(&conn_legacy);
    let legacy_partial_ms = t_legacy_partial.elapsed().as_secs_f64() * 1000.0;

    conn_batched.trace(Some(trace_rescore_sql));
    reset_stats();
    let t_batched_partial = Instant::now();
    let partial_written = triage::recompute_unread_triage_scores(&conn_batched).unwrap();
    let batched_partial_ms = t_batched_partial.elapsed().as_secs_f64() * 1000.0;
    let stats_partial = read_stats();
    conn_batched.trace(None);

    assert_eq!(
        snapshot_triage(&conn_batched),
        snapshot_triage(&conn_legacy),
        "batched partial rescore must match legacy rescore bit-for-bit"
    );
    assert_eq!(
        partial_written, 1_000,
        "only the 1,000 'rust'-tagged articles should update"
    );
    assert_eq!(stats_partial.triage_updates, 1_000);
    assert_eq!(stats_partial.per_article_tag_queries, 0);
    assert_eq!(stats_partial.feed_star_queries, 1);

    let untouched_timestamps: i64 = conn_batched
        .query_row(
            "SELECT COUNT(*) FROM article_triage WHERE updated_at = ?1",
            params![sentinel],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        untouched_timestamps, 4_000,
        "4,000 unaffected rows must keep their original updated_at"
    );

    eprintln!(
        "\n[triage_rescore_perf 5,000 unread / 100 feeds]\n\
         - full rescore   : legacy={legacy_full_ms:.2}ms vs batched={batched_full_ms:.2}ms (speedup={:.2}x, written={batched_written})\n\
         - no-op rescore  : legacy={legacy_noop_ms:.2}ms vs batched={batched_noop_ms:.2}ms (speedup={:.2}x, written={noop_written})\n\
         - partial (20%)  : legacy={legacy_partial_ms:.2}ms vs batched={batched_partial_ms:.2}ms (speedup={:.2}x, written={partial_written})",
        legacy_full_ms / batched_full_ms.max(0.001),
        legacy_noop_ms / batched_noop_ms.max(0.001),
        legacy_partial_ms / batched_partial_ms.max(0.001),
    );
}
