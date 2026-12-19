//! Repeatable before-and-after benchmark comparing legacy eager full-body
//! `db::list_dedup_candidates` against two-phase `db::list_dedup_stage1_candidates`
//! + shortlisted `db::load_dedup_candidates_by_ids` on 1,000 unread articles
//! with realistic HTML bodies.
//!
//! Run with:
//!   cargo run --release -p papr-core --example bench_dedup_stage1

use papr_core::db::{self, DedupCandidateRow, DedupStage1Candidate};
use papr_core::dedup::MAX_CANDIDATES_LIMIT;
use papr_core::models::{ArticleQuery, SourceType};
use rusqlite::params;
use std::hint::black_box;
use std::time::{Duration, Instant};

const ARTICLE_COUNT: usize = 1_000;
const SHORTLIST_COUNT: usize = 20;
const ITERATIONS: usize = 25;

fn legacy_heap_bytes(rows: &Vec<DedupCandidateRow>) -> usize {
    rows.iter()
        .map(|r| {
            r.guid.capacity()
                + r.feed_url.capacity()
                + r.feed_title.capacity()
                + r.title.capacity()
                + r.url.as_ref().map_or(0, String::capacity)
                + r.published_at.as_ref().map_or(0, String::capacity)
                + r.effective_date.capacity()
                + r.content_html.as_ref().map_or(0, String::capacity)
                + r.extracted_html.as_ref().map_or(0, String::capacity)
                + r.summary.as_ref().map_or(0, String::capacity)
                + r.body_text.capacity()
                + r.image_url.as_ref().map_or(0, String::capacity)
        })
        .sum::<usize>()
        + rows.capacity() * std::mem::size_of::<DedupCandidateRow>()
}

fn stage1_heap_bytes(rows: &Vec<DedupStage1Candidate>) -> usize {
    rows.iter()
        .map(|r| {
            r.guid.capacity()
                + r.feed_url.capacity()
                + r.feed_title.capacity()
                + r.title.capacity()
                + r.effective_date.capacity()
                + r.lead.capacity()
        })
        .sum::<usize>()
        + rows.capacity() * std::mem::size_of::<DedupStage1Candidate>()
}

fn median(mut samples: Vec<Duration>) -> Duration {
    samples.sort();
    samples[samples.len() / 2]
}

fn main() {
    let tmp_dir = std::env::temp_dir().join(format!(
        "papr-bench-dedup-stage1-{}",
        std::process::id()
    ));
    let _ = std::fs::create_dir_all(&tmp_dir);
    let db_path = tmp_dir.join("bench.db");
    let _ = std::fs::remove_file(&db_path);
    let conn = db::open(&db_path).expect("open benchmark sqlite db");

    let feed_id = db::insert_feed(
        &conn,
        "https://example.com/bench-feed.xml",
        None,
        "Benchmark Tech Feed",
        None,
        SourceType::Rss,
        None,
    )
    .expect("insert feed");

    // Realistic RSS + reader-extracted article payload (~30 KB per article across columns).
    let content_html = format!(
        "<article><h1>Release Notes</h1><p>{}</p><img src=\"https://cdn.example.com/hero.jpg\"></article>",
        "The engineering team announced a major platform update covering storage efficiency, latency reductions, and developer ergonomics. "
            .repeat(90)
    );
    let extracted_html = format!(
        "<main><p>{}</p></main>",
        "Full reader-extracted article body with detailed benchmarks, methodology, and quotes from maintainers. "
            .repeat(120)
    );
    let summary = "Concise RSS feed summary describing the announcement and key takeaways. ".repeat(12);
    let body_text = format!(
        "   \n  {}",
        "Plain-text body extracted for full-text search and Stage 1 lead generation with realistic paragraph prose. "
            .repeat(60)
    );

    let tx = conn.unchecked_transaction().expect("begin seed tx");
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO articles
                    (feed_id, guid, title, url, published_at, fetched_at,
                     content_html, extracted_html, summary, body_text, image_url, is_read)
                 VALUES (?1, ?2, ?3, ?4, datetime('now', ?5), datetime('now', ?5),
                         ?6, ?7, ?8, ?9, ?10, 0)",
            )
            .expect("prepare insert");
        for i in 0..ARTICLE_COUNT {
            let offset = format!("-{} minutes", i % 3600);
            stmt.execute(params![
                feed_id,
                format!("bench-guid-{i}"),
                format!("Benchmark Headline #{i}: Platform Update and Architecture Notes"),
                format!("https://example.com/posts/{i}"),
                offset,
                content_html,
                extracted_html,
                summary,
                body_text,
                format!("https://cdn.example.com/thumb-{i}.jpg"),
            ])
            .expect("insert article");
        }
    }
    tx.commit().expect("commit seed tx");

    let query = ArticleQuery::All;

    // Warm up SQLite page cache.
    let legacy_sample =
        db::list_dedup_candidates(&conn, &query, 72, MAX_CANDIDATES_LIMIT).expect("legacy query");
    let stage1_sample = db::list_dedup_stage1_candidates(&conn, &query, 72, MAX_CANDIDATES_LIMIT)
        .expect("stage1 query");
    assert_eq!(legacy_sample.len(), ARTICLE_COUNT);
    assert_eq!(stage1_sample.len(), ARTICLE_COUNT);

    let shortlist_ids: Vec<i64> = stage1_sample
        .iter()
        .take(SHORTLIST_COUNT)
        .map(|c| c.id)
        .collect();
    let hydrated_sample =
        db::load_dedup_candidates_by_ids(&conn, &shortlist_ids).expect("hydrate shortlist");
    assert_eq!(hydrated_sample.len(), SHORTLIST_COUNT);

    let legacy_bytes = legacy_heap_bytes(&legacy_sample);
    let stage1_bytes = stage1_heap_bytes(&stage1_sample);
    let hydrated_vec: Vec<DedupCandidateRow> = hydrated_sample.into_values().collect();
    let hydrated_bytes = legacy_heap_bytes(&hydrated_vec);

    let mut legacy_times = Vec::with_capacity(ITERATIONS);
    for _ in 0..ITERATIONS {
        let t0 = Instant::now();
        let rows = db::list_dedup_candidates(&conn, &query, 72, MAX_CANDIDATES_LIMIT)
            .expect("legacy query");
        black_box(&rows);
        legacy_times.push(t0.elapsed());
    }

    let mut stage1_times = Vec::with_capacity(ITERATIONS);
    for _ in 0..ITERATIONS {
        let t0 = Instant::now();
        let rows = db::list_dedup_stage1_candidates(&conn, &query, 72, MAX_CANDIDATES_LIMIT)
            .expect("stage1 query");
        black_box(&rows);
        stage1_times.push(t0.elapsed());
    }

    let mut hydrate_times = Vec::with_capacity(ITERATIONS);
    for _ in 0..ITERATIONS {
        let t0 = Instant::now();
        let rows = db::load_dedup_candidates_by_ids(&conn, &shortlist_ids).expect("hydrate");
        black_box(&rows);
        hydrate_times.push(t0.elapsed());
    }

    let legacy_med = median(legacy_times);
    let stage1_med = median(stage1_times);
    let hydrate_med = median(hydrate_times);

    let mem_reduction_pct = (1.0 - (stage1_bytes as f64 / legacy_bytes as f64)) * 100.0;
    let speedup = legacy_med.as_secs_f64() / stage1_med.as_secs_f64();

    println!("=== AI Dedup Stage 1 Projection Benchmark ({ARTICLE_COUNT} unread articles, {ITERATIONS} runs) ===");
    println!(
        "Legacy list_dedup_candidates        : median {:>7.2} ms | allocated {:>8.2} MiB ({} bytes)",
        legacy_med.as_secs_f64() * 1_000.0,
        legacy_bytes as f64 / (1024.0 * 1024.0),
        legacy_bytes,
    );
    println!(
        "New    list_dedup_stage1_candidates : median {:>7.2} ms | allocated {:>8.2} MiB ({} bytes)",
        stage1_med.as_secs_f64() * 1_000.0,
        stage1_bytes as f64 / (1024.0 * 1024.0),
        stage1_bytes,
    );
    println!(
        "Stage 2 hydrate ({SHORTLIST_COUNT:>2} shortlisted)    : median {:>7.2} ms | allocated {:>8.2} MiB ({} bytes)",
        hydrate_med.as_secs_f64() * 1_000.0,
        hydrated_bytes as f64 / (1024.0 * 1024.0),
        hydrated_bytes,
    );
    println!(
        "Stage 1 improvement                 : {speedup:.2}x faster | {mem_reduction_pct:.1}% less allocated memory"
    );

    assert!(
        stage1_bytes * 10 < legacy_bytes,
        "expected >90% Stage 1 memory reduction"
    );
    assert!(
        stage1_med < legacy_med,
        "expected Stage 1 projection to be faster than legacy full-body query"
    );

    drop(conn);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
