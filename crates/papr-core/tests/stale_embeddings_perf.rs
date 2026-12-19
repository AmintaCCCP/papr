use papr_core::{db, embeddings};
use rusqlite::functions::FunctionFlags;
use rusqlite::{params, Connection};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

fn install_counting_hash_udf(conn: &Connection) -> Arc<AtomicUsize> {
    let counter = Arc::new(AtomicUsize::new(0));
    let counter_clone = Arc::clone(&counter);
    conn.create_scalar_function(
        "papr_content_hash",
        3,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        move |ctx| {
            counter_clone.fetch_add(1, Ordering::Relaxed);
            let title: Option<String> = ctx.get(0)?;
            let feed_title: Option<String> = ctx.get(1)?;
            let body: Option<String> = ctx.get(2)?;
            Ok(embeddings::content_hash_for_embedding(
                &title.unwrap_or_default(),
                &feed_title.unwrap_or_default(),
                &body.unwrap_or_default(),
            ))
        },
    )
    .expect("install counting papr_content_hash UDF");
    counter
}

fn seed_corpus(conn: &Connection, n: usize) {
    conn.execute(
        "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/bench', 'Bench Feed')",
        [],
    )
    .unwrap();
    let feed_id = conn.last_insert_rowid();
    // 4 KB body per article.
    let body_padding = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(75);
    let tx = conn.unchecked_transaction().unwrap();
    for i in 0..n {
        let guid = format!("bench-{i}");
        let title = format!("Benchmark Article {i}");
        let body = format!("Article {i} intro. {body_padding}");
        tx.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text, fetched_at)
             VALUES (?1, ?2, ?3, ?4, datetime('now', ?5))",
            params![feed_id, guid, title, body, format!("-{} seconds", n - i)],
        )
        .unwrap();
        let id = tx.last_insert_rowid();
        db::sync_article_fts(&tx, id, &title, &body).unwrap();
    }
    tx.commit().unwrap();
}

fn run_bench_for_size(n: usize) -> (usize, u128, usize, u128, usize, u128) {
    let conn = db::open(Path::new(":memory:")).unwrap();
    seed_corpus(&conn, n);
    let counter = install_counting_hash_udf(&conn);
    let model = "bench-model";
    let blob = embeddings::encode_f32_le(&[1.0, 0.0, 0.0, 0.0]);

    // 1. Full backfill selection + upsert in 16-article batches.
    counter.store(0, Ordering::Relaxed);
    let t_backfill = Instant::now();
    let mut total_embedded = 0usize;
    loop {
        let batch = db::list_articles_needing_embedding(&conn, model, 0, 16).unwrap();
        if batch.is_empty() {
            break;
        }
        let items: Vec<(i64, usize, String, Vec<u8>)> = batch
            .iter()
            .map(|(id, title, feed_title, body)| {
                let hash = embeddings::content_hash_for_embedding(title, feed_title, body);
                (*id, 4, hash, blob.clone())
            })
            .collect();
        let written = db::upsert_article_embeddings_batch_ids(&conn, model, &items)
            .unwrap()
            .ids
            .len();
        assert_eq!(written, batch.len());
        total_embedded += written;
    }
    let backfill_ms = t_backfill.elapsed().as_millis();
    let backfill_hashes = counter.load(Ordering::Relaxed);
    assert_eq!(total_embedded, n);

    // 2. 20 idle ticks (list_articles_needing_embedding).
    counter.store(0, Ordering::Relaxed);
    let t_idle = Instant::now();
    for _ in 0..20 {
        let batch = db::list_articles_needing_embedding(&conn, model, 0, 16).unwrap();
        assert!(batch.is_empty());
    }
    let idle_ms = t_idle.elapsed().as_millis();
    let idle_hashes = counter.load(Ordering::Relaxed);

    // 3. 20 embedding_counts polls.
    counter.store(0, Ordering::Relaxed);
    let t_counts = Instant::now();
    for _ in 0..20 {
        let (indexed, total) = db::embedding_counts(&conn, model, 0).unwrap();
        assert_eq!((indexed as usize, total as usize), (n, n));
    }
    let counts_ms = t_counts.elapsed().as_millis();
    let counts_hashes = counter.load(Ordering::Relaxed);

    println!(
        "[bench N={n}] backfill: {backfill_hashes} hashes ({backfill_ms} ms) | 20 idle ticks: {idle_hashes} hashes ({idle_ms} ms) | 20 counts polls: {counts_hashes} hashes ({counts_ms} ms)"
    );
    (
        backfill_hashes,
        backfill_ms,
        idle_hashes,
        idle_ms,
        counts_hashes,
        counts_ms,
    )
}

#[test]
#[ignore = "benchmark harness; run explicitly with --release --ignored --nocapture"]
fn benchmark_stale_embeddings_1000_and_5000() {
    for n in [1_000usize, 5_000usize] {
        let (backfill_hashes, _, idle_hashes, _, counts_hashes, _) = run_bench_for_size(n);
        assert_eq!(
            backfill_hashes, n,
            "backfill should invoke papr_content_hash once per article at write time (O(N))"
        );
        assert_eq!(
            idle_hashes, 0,
            "idle ticks must invoke papr_content_hash 0 times"
        );
        assert_eq!(
            counts_hashes, 0,
            "idle embedding_counts polls must invoke papr_content_hash 0 times"
        );
    }
}
