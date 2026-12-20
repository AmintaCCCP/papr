use papr_core::db::{self, DbPool, NewArticle, READ_POOL_SIZE};
use papr_core::embeddings;
use papr_core::models::{ArticleQuery, TriageFilter};
use rusqlite::Connection;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::sync::Notify;

fn make_article(idx: usize) -> NewArticle {
    NewArticle {
        guid: format!("guid-{idx}"),
        url: Some(format!("https://example.com/articles/{idx}")),
        title: format!("Article #{idx}: Async SQLite Pool Concurrency"),
        author: Some("Bench Author".to_string()),
        summary: Some(format!(
            "Summary for article {idx} discussing Rust and SQLite WAL."
        )),
        content_html: Some(format!("<p>Body content for article {idx}</p>")),
        body_text: format!(
            "Body content for article {idx}. {}",
            "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(8)
        ),
        image_url: None,
        published_at: Some(format!(
            "2026-04-{:02}T{:02}:00:00+00:00",
            (idx % 28) + 1,
            idx % 24
        )),
        enclosures: Vec::new(),
        ..Default::default()
    }
}

fn seed_articles(conn: &Connection, count: usize) -> (i64, Vec<i64>) {
    conn.execute(
        "INSERT INTO feeds (feed_url, title, source_type) VALUES ('https://example.com/feed.xml', 'Pool Feed', 'rss')",
        [],
    )
    .unwrap();
    let feed_id = conn.last_insert_rowid();
    let tx = conn.unchecked_transaction().unwrap();
    let mut ids = Vec::with_capacity(count);
    for i in 0..count {
        let art = make_article(i);
        db::upsert_article(conn, feed_id, &art, false, &[]).unwrap();
        let id: i64 = conn
            .query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = ?2",
                rusqlite::params![feed_id, art.guid],
                |r| r.get(0),
            )
            .unwrap();
        ids.push(id);
    }
    tx.commit().unwrap();
    (feed_id, ids)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_first_reader_bypasses_slow_reader() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("idle_first.db");
    let pool = DbPool::open(&db_path).unwrap();
    assert_eq!(pool.reader_count(), READ_POOL_SIZE);
    assert_eq!(pool.available_readers(), READ_POOL_SIZE);

    pool.write(|conn| {
        seed_articles(conn, 50);
    })
    .await;

    let entered = Arc::new(Notify::new());
    let release = Arc::new(AtomicBool::new(false));
    let entered_clone = Arc::clone(&entered);
    let release_clone = Arc::clone(&release);
    let slow_pool = pool.clone();

    let slow_task = tokio::spawn(async move {
        slow_pool
            .read(move |conn| {
                entered_clone.notify_one();
                // Hold this reader for 300ms (or until released).
                let start = Instant::now();
                while !release_clone.load(Ordering::Relaxed)
                    && start.elapsed() < Duration::from_millis(300)
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                db::list_feeds(conn).unwrap().len()
            })
            .await
    });

    entered.notified().await;
    assert_eq!(pool.available_readers(), READ_POOL_SIZE - 1);

    // Fire 3 concurrent fast reads while 1 reader is blocked.
    // All 3 must land on the 3 remaining idle readers and complete immediately.
    let fast_start = Instant::now();
    let (r1, r2, r3) = tokio::join!(
        pool.read(|conn| {
            db::list_articles_with_triage(
                conn,
                &ArticleQuery::All,
                false,
                None,
                false,
                20,
                0,
                TriageFilter::All,
            )
            .unwrap()
            .len()
        }),
        pool.read(|conn| db::list_feeds(conn).unwrap().len()),
        pool.read(|conn| db::smart_counts(conn).unwrap().0),
    );
    let fast_elapsed = fast_start.elapsed();

    assert_eq!(r1, 20);
    assert_eq!(r2, 1);
    assert_eq!(r3, 50);
    assert!(
        fast_elapsed < Duration::from_millis(150),
        "3 concurrent fast reads took {fast_elapsed:?}, expected < 150ms (should not wait for 300ms slow reader)"
    );

    release.store(true, Ordering::Relaxed);
    let feed_count = slow_task.await.unwrap();
    assert_eq!(feed_count, 1);
    assert_eq!(pool.available_readers(), pool.reader_count());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn raii_guards_return_connections_on_error_panic_and_cancellation() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("raii.db");
    let pool = DbPool::open(&db_path).unwrap();

    // 1. Error path (reader + writer)
    let read_err = pool
        .read(|conn| {
            conn.query_row("SELECT * FROM nonexistent_table", [], |r| {
                r.get::<_, i64>(0)
            })
        })
        .await;
    assert!(read_err.is_err());
    assert_eq!(pool.available_readers(), pool.reader_count());

    let write_err = pool
        .write(|conn| conn.execute("INSERT INTO nonexistent_table VALUES (1)", []))
        .await;
    assert!(write_err.is_err());
    let ok_write = pool
        .write(|conn| db::set_setting(conn, "after_err", "ok"))
        .await;
    assert!(ok_write.is_ok());

    // 2. Panic path (reader)
    let panic_read_pool = pool.clone();
    let read_panic = tokio::spawn(async move {
        panic_read_pool
            .read(|_conn| -> i64 {
                panic!("simulated reader panic");
            })
            .await
    })
    .await;
    assert!(read_panic.is_err() && read_panic.unwrap_err().is_panic());
    assert_eq!(pool.available_readers(), pool.reader_count());

    // 3. Panic path (writer with uncommitted transaction — must roll back)
    let panic_write_pool = pool.clone();
    let write_panic = tokio::spawn(async move {
        panic_write_pool
            .write(|conn| {
                conn.execute_batch(
                    "BEGIN IMMEDIATE;
                     INSERT INTO settings (key, value) VALUES ('uncommitted_panic_key', 'should_rollback');",
                )
                .unwrap();
                panic!("simulated writer panic mid-transaction");
            })
            .await
    })
    .await;
    assert!(write_panic.is_err() && write_panic.unwrap_err().is_panic());

    // Subsequent write must succeed and the uncommitted row must have been rolled back.
    pool.write(|conn| db::set_setting(conn, "after_writer_panic", "ok"))
        .await
        .unwrap();
    let rolled_back = pool
        .read(|conn| db::get_setting(conn, "uncommitted_panic_key"))
        .await
        .unwrap();
    assert_eq!(rolled_back, None);
    let persisted = pool
        .read(|conn| db::get_setting(conn, "after_writer_panic"))
        .await
        .unwrap();
    assert_eq!(persisted.as_deref(), Some("ok"));

    // 4. Reader transactions must also be rolled back before pooling the
    // connection, both when the closure panics and when it returns normally.
    let panic_reader_tx_pool = pool.clone();
    let reader_tx_panic = tokio::spawn(async move {
        panic_reader_tx_pool
            .read(|conn| -> i64 {
                conn.execute_batch("BEGIN").unwrap();
                let _: i64 = conn
                    .query_row("SELECT COUNT(*) FROM settings", [], |r| r.get(0))
                    .unwrap();
                panic!("simulated reader panic mid-transaction");
            })
            .await
    })
    .await;
    assert!(reader_tx_panic.is_err() && reader_tx_panic.unwrap_err().is_panic());
    assert_eq!(pool.available_readers(), pool.reader_count());

    // Normal return with an uncommitted read transaction is cleaned up too.
    pool.read(|conn| -> i64 {
        conn.execute_batch("BEGIN").unwrap();
        let _: i64 = conn
            .query_row("SELECT COUNT(*) FROM settings", [], |r| r.get(0))
            .unwrap();
        0
    })
    .await;

    // Commit a new setting, then check out every pooled reader concurrently
    // via a barrier so every distinct connection in the LIFO stack is verified
    // (a sequential loop would only pop/push the top connection repeatedly).
    pool.write(|conn| db::set_setting(conn, "after_reader_tx", "visible"))
        .await
        .unwrap();
    let tx_barrier = Arc::new(std::sync::Barrier::new(pool.reader_count()));
    let mut tx_handles = Vec::new();
    for _ in 0..pool.reader_count() {
        let p = pool.clone();
        let b = Arc::clone(&tx_barrier);
        tx_handles.push(tokio::spawn(async move {
            p.read(move |conn| {
                b.wait();
                let seen = db::get_setting(conn, "after_reader_tx").unwrap();
                assert_eq!(seen.as_deref(), Some("visible"));
            })
            .await
        }));
    }
    for h in tx_handles {
        h.await.unwrap();
    }

    // 5. `write_mut` with `conn.transaction()`: error rollback, panic rollback,
    // and successful commit must all return the writer cleanly.
    let write_mut_err: Result<(), rusqlite::Error> = pool
        .write_mut(|conn| {
            let tx = conn.transaction()?;
            db::set_setting(&tx, "write_mut_err_key", "should_rollback").unwrap();
            Err(rusqlite::Error::InvalidQuery)
        })
        .await;
    assert!(write_mut_err.is_err());
    assert_eq!(
        pool.read(|conn| db::get_setting(conn, "write_mut_err_key"))
            .await
            .unwrap(),
        None
    );

    let write_mut_panic_pool = pool.clone();
    let write_mut_panic = tokio::spawn(async move {
        write_mut_panic_pool
            .write_mut(|conn| {
                let tx = conn.transaction().unwrap();
                db::set_setting(&tx, "write_mut_panic_key", "should_rollback").unwrap();
                panic!("simulated write_mut panic mid-transaction");
            })
            .await
    })
    .await;
    assert!(write_mut_panic.is_err() && write_mut_panic.unwrap_err().is_panic());
    assert_eq!(
        pool.read(|conn| db::get_setting(conn, "write_mut_panic_key"))
            .await
            .unwrap(),
        None
    );

    pool.write_mut(|conn| -> papr_core::error::AppResult<()> {
        let tx = conn.transaction()?;
        db::set_setting(&tx, "write_mut_commit_key", "committed")?;
        tx.commit()?;
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(
        pool.read(|conn| db::get_setting(conn, "write_mut_commit_key"))
            .await
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // 6. Task cancellation (abort) while a blocking read is in flight
    let entered = Arc::new(Notify::new());
    let done = Arc::new(Notify::new());
    let entered_clone = Arc::clone(&entered);
    let done_clone = Arc::clone(&done);
    let cancel_pool = pool.clone();

    let cancelled_task = tokio::spawn(async move {
        cancel_pool
            .read(move |_conn| {
                entered_clone.notify_one();
                std::thread::sleep(Duration::from_millis(60));
                done_clone.notify_one();
                42i64
            })
            .await
    });

    entered.notified().await;
    cancelled_task.abort();
    let join_res = cancelled_task.await;
    assert!(join_res.is_err() && join_res.unwrap_err().is_cancelled());

    // Wait for the blocking thread closure to finish and drop ReaderGuard.
    done.notified().await;
    // Give the blocking thread a tiny moment to run ReaderGuard::drop after notify_one.
    let deadline = Instant::now() + Duration::from_secs(1);
    while pool.available_readers() < pool.reader_count() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(pool.available_readers(), pool.reader_count());

    // Verify all READ_POOL_SIZE readers can still be checked out concurrently.
    let barrier = Arc::new(std::sync::Barrier::new(READ_POOL_SIZE));
    let mut handles = Vec::new();
    for _ in 0..READ_POOL_SIZE {
        let p = pool.clone();
        let b = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            p.read(move |conn| {
                b.wait();
                db::smart_counts(conn).unwrap().0
            })
            .await
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert_eq!(pool.available_readers(), pool.reader_count());

    // 7. Task cancellation (abort) while a blocking write is in flight
    let w_entered = Arc::new(Notify::new());
    let w_done = Arc::new(Notify::new());
    let w_entered_clone = Arc::clone(&w_entered);
    let w_done_clone = Arc::clone(&w_done);
    let cancel_write_pool = pool.clone();

    let cancelled_write = tokio::spawn(async move {
        cancel_write_pool
            .write(move |_conn| {
                w_entered_clone.notify_one();
                std::thread::sleep(Duration::from_millis(60));
                w_done_clone.notify_one();
                42i64
            })
            .await
    });

    w_entered.notified().await;
    cancelled_write.abort();
    let w_join_res = cancelled_write.await;
    assert!(w_join_res.is_err() && w_join_res.unwrap_err().is_cancelled());

    w_done.notified().await;
    pool.write(|conn| db::set_setting(conn, "after_write_cancel", "ok"))
        .await
        .unwrap();
    assert_eq!(
        pool.read(|conn| db::get_setting(conn, "after_write_cancel"))
            .await
            .unwrap()
            .as_deref(),
        Some("ok")
    );
}

#[test]
fn tokio_runtime_stays_responsive_during_vacuum_and_embedding_counts() {
    // Use a small 2-worker runtime to make any Tokio worker thread blocking obvious.
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    rt.block_on(async {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("responsive.db");
        let pool = DbPool::open(&db_path).unwrap();

        // Populate enough rows + embeddings and delete half so VACUUM does real I/O.
        pool.write(|conn| {
            let (_feed_id, ids) = seed_articles(conn, 800);
            let vec = vec![0.25f32; 64];
            let blob = embeddings::encode_f32_le(&vec);
            let tx = conn.unchecked_transaction().unwrap();
            for &id in &ids {
                db::upsert_article_embedding(conn, id, "bench-model", 64, "hash", &blob).unwrap();
            }
            // Delete half the articles so VACUUM compacts real pages.
            conn.execute("DELETE FROM articles WHERE id % 2 = 0", [])
                .unwrap();
            tx.commit().unwrap();
        })
        .await;

        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let ticker = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(10));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await; // consume immediate first tick
            let mut last = Instant::now();
            let mut max_jitter = Duration::ZERO;
            let mut ticks = 0usize;
            while !stop_clone.load(Ordering::Relaxed) {
                interval.tick().await;
                let now = Instant::now();
                let elapsed = now.saturating_duration_since(last);
                let jitter = elapsed.saturating_sub(Duration::from_millis(10));
                if jitter > max_jitter {
                    max_jitter = jitter;
                }
                last = now;
                ticks += 1;
            }
            (ticks, max_jitter)
        });

        // Run vacuum + multiple concurrent embedding_counts calls via DbPool.
        let (vac_res, c1, c2, c3) = tokio::join!(
            pool.write(db::vacuum),
            pool.read(|conn| db::embedding_counts(conn, "bench-model", 0)),
            pool.read(|conn| db::embedding_counts(conn, "bench-model", 0)),
            pool.read(|conn| db::embedding_counts(conn, "bench-model", 0)),
        );
        vac_res.unwrap();
        assert_eq!(c1.unwrap().1, 400);
        assert_eq!(c2.unwrap().1, 400);
        assert_eq!(c3.unwrap().1, 400);

        // Let the ticker collect a few more ticks if vacuum finished super fast.
        tokio::time::sleep(Duration::from_millis(50)).await;
        stop.store(true, Ordering::Relaxed);
        let (ticks, max_jitter) = ticker.await.unwrap();

        assert!(
            ticks >= 3,
            "expected ticker to run during DB work, got {ticks} ticks"
        );
        assert!(
            max_jitter < Duration::from_millis(100),
            "Tokio runtime timer jitter was {max_jitter:?} (expected < 100ms)"
        );
    });
}

// ─────────────────────────── before-and-after benchmark ───────────────────────────

/// Old architecture baseline: round-robin `Vec<tokio::sync::Mutex<Connection>>`
/// executing synchronous `rusqlite` work directly on Tokio worker threads.
struct BaselineRoundRobin {
    writer: Arc<tokio::sync::Mutex<Connection>>,
    readers: Vec<Arc<tokio::sync::Mutex<Connection>>>,
    next_reader: AtomicUsize,
}

impl BaselineRoundRobin {
    fn open(path: &std::path::Path) -> Self {
        let writer = Arc::new(tokio::sync::Mutex::new(db::open(path).unwrap()));
        let readers = (0..READ_POOL_SIZE)
            .map(|_| Arc::new(tokio::sync::Mutex::new(db::open_reader(path).unwrap())))
            .collect();
        Self {
            writer,
            readers,
            next_reader: AtomicUsize::new(0),
        }
    }

    async fn read(&self) -> tokio::sync::MutexGuard<'_, Connection> {
        let i = self.next_reader.fetch_add(1, Ordering::Relaxed) % self.readers.len();
        self.readers[i].lock().await
    }
}

fn percentile_ms(samples: &mut [Duration], pct: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort();
    let idx = (((samples.len() - 1) as f64) * pct).round() as usize;
    samples[idx].as_secs_f64() * 1000.0
}

#[test]
#[ignore = "before/after concurrency & latency benchmark; run with --ignored --nocapture"]
fn bench_baseline_vs_db_pool() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    rt.block_on(async {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("bench.db");
        {
            let conn = db::open(&db_path).unwrap();
            let (_feed_id, ids) = seed_articles(&conn, 1500);
            let vec = vec![0.1f32; 64];
            let blob = embeddings::encode_f32_le(&vec);
            let tx = conn.unchecked_transaction().unwrap();
            for &id in ids.iter().take(1000) {
                db::upsert_article_embedding(&conn, id, "bench-model", 64, "h", &blob).unwrap();
            }
            tx.commit().unwrap();
        }

        let baseline = Arc::new(BaselineRoundRobin::open(&db_path));
        let pool = DbPool::open(&db_path).unwrap();

        // ── Workload 1: Slow reader (150ms) + 12 concurrent list_articles_with_triage / web_server reads ──
        async fn run_workload_1_baseline(base: Arc<BaselineRoundRobin>) -> (f64, f64, f64, f64) {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let ticker = tokio::spawn(async move {
                let mut iv = tokio::time::interval(Duration::from_millis(5));
                iv.tick().await;
                let mut last = Instant::now();
                let mut max_jitter = Duration::ZERO;
                while !stop_c.load(Ordering::Relaxed) {
                    iv.tick().await;
                    let now = Instant::now();
                    let j = now.saturating_duration_since(last).saturating_sub(Duration::from_millis(5));
                    if j > max_jitter {
                        max_jitter = j;
                    }
                    last = now;
                }
                max_jitter
            });

            let entered = Arc::new(Notify::new());
            let entered_c = Arc::clone(&entered);
            let b_slow = Arc::clone(&base);
            let slow = tokio::spawn(async move {
                let conn = b_slow.read().await;
                entered_c.notify_one();
                std::thread::sleep(Duration::from_millis(150));
                let _ = db::list_feeds(&conn).unwrap();
            });
            entered.notified().await;

            let mut handles = Vec::new();
            for i in 0..12 {
                let b = Arc::clone(&base);
                handles.push(tokio::spawn(async move {
                    let t0 = Instant::now();
                    let conn = b.read().await;
                    if i % 2 == 0 {
                        let _ = db::list_articles_with_triage(
                            &conn,
                            &ArticleQuery::All,
                            false,
                            None,
                            false,
                            50,
                            0,
                            TriageFilter::All,
                        )
                        .unwrap();
                    } else {
                        let _ = db::smart_counts(&conn).unwrap();
                    }
                    t0.elapsed()
                }));
            }
            let mut latencies = Vec::new();
            for h in handles {
                latencies.push(h.await.unwrap());
            }
            slow.await.unwrap();
            stop.store(true, Ordering::Relaxed);
            let max_jitter = ticker.await.unwrap();
            (
                percentile_ms(&mut latencies, 0.50),
                percentile_ms(&mut latencies, 0.95),
                percentile_ms(&mut latencies, 1.00),
                max_jitter.as_secs_f64() * 1000.0,
            )
        }

        async fn run_workload_1_pool(pool: DbPool) -> (f64, f64, f64, f64) {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let ticker = tokio::spawn(async move {
                let mut iv = tokio::time::interval(Duration::from_millis(5));
                iv.tick().await;
                let mut last = Instant::now();
                let mut max_jitter = Duration::ZERO;
                while !stop_c.load(Ordering::Relaxed) {
                    iv.tick().await;
                    let now = Instant::now();
                    let j = now.saturating_duration_since(last).saturating_sub(Duration::from_millis(5));
                    if j > max_jitter {
                        max_jitter = j;
                    }
                    last = now;
                }
                max_jitter
            });

            let entered = Arc::new(Notify::new());
            let entered_c = Arc::clone(&entered);
            let p_slow = pool.clone();
            let slow = tokio::spawn(async move {
                p_slow
                    .read(move |conn| {
                        entered_c.notify_one();
                        std::thread::sleep(Duration::from_millis(150));
                        let _ = db::list_feeds(conn).unwrap();
                    })
                    .await;
            });
            entered.notified().await;

            let mut handles = Vec::new();
            for i in 0..12 {
                let p = pool.clone();
                handles.push(tokio::spawn(async move {
                    let t0 = Instant::now();
                    if i % 2 == 0 {
                        p.read(|conn| {
                            let _ = db::list_articles_with_triage(
                                conn,
                                &ArticleQuery::All,
                                false,
                                None,
                                false,
                                50,
                                0,
                                TriageFilter::All,
                            )
                            .unwrap();
                        })
                        .await;
                    } else {
                        p.read(|conn| {
                            let _ = db::smart_counts(conn).unwrap();
                        })
                        .await;
                    }
                    t0.elapsed()
                }));
            }
            let mut latencies = Vec::new();
            for h in handles {
                latencies.push(h.await.unwrap());
            }
            slow.await.unwrap();
            stop.store(true, Ordering::Relaxed);
            let max_jitter = ticker.await.unwrap();
            (
                percentile_ms(&mut latencies, 0.50),
                percentile_ms(&mut latencies, 0.95),
                percentile_ms(&mut latencies, 1.00),
                max_jitter.as_secs_f64() * 1000.0,
            )
        }

        let (b_p50, b_p95, b_max, b_jit) = run_workload_1_baseline(Arc::clone(&baseline)).await;
        let (p_p50, p_p95, p_max, p_jit) = run_workload_1_pool(pool.clone()).await;

        println!("\n=== Workload 1: 150ms slow reader + 12 concurrent list_articles_with_triage/web reads ===");
        println!("Baseline (round-robin inline): p50={b_p50:.2}ms  p95={b_p95:.2}ms  max={b_max:.2}ms  tokio_jitter={b_jit:.2}ms");
        println!("DbPool   (idle-first offload): p50={p_p50:.2}ms  p95={p_p95:.2}ms  max={p_max:.2}ms  tokio_jitter={p_jit:.2}ms");

        // ── Workload 2: run_embedding_batch-style writes + concurrent UI reads ──
        let blob = embeddings::encode_f32_le(&vec![0.42f32; 64]);

        let t0 = Instant::now();
        {
            let b_w = Arc::clone(&baseline);
            let blob_w = blob.clone();
            let writer_task = tokio::spawn(async move {
                for id in 1..=60i64 {
                    let conn = b_w.writer.lock().await;
                    db::upsert_article_embedding(&conn, id, "bench-model", 64, "h2", &blob_w)
                        .unwrap();
                }
            });
            let mut reader_tasks = Vec::new();
            for _ in 0..8 {
                let b_r = Arc::clone(&baseline);
                reader_tasks.push(tokio::spawn(async move {
                    let mut times = Vec::new();
                    for _ in 0..5 {
                        let r0 = Instant::now();
                        let conn = b_r.read().await;
                        let _ = db::embedding_counts(&conn, "bench-model", 0).unwrap();
                        let _ = db::list_articles_with_triage(
                            &conn,
                            &ArticleQuery::All,
                            false,
                            None,
                            false,
                            50,
                            0,
                            TriageFilter::All,
                        )
                        .unwrap();
                        times.push(r0.elapsed());
                    }
                    times
                }));
            }
            writer_task.await.unwrap();
            let mut all_r = Vec::new();
            for h in reader_tasks {
                all_r.extend(h.await.unwrap());
            }
            let wall = t0.elapsed().as_secs_f64() * 1000.0;
            let r_p95 = percentile_ms(&mut all_r, 0.95);
            println!("\n=== Workload 2: run_embedding_batch-style writes + 40 concurrent UI reads ===");
            println!("Baseline (round-robin inline): wall={wall:.2}ms  read_p95={r_p95:.2}ms");
        }

        let t0 = Instant::now();
        {
            let p_w = pool.clone();
            let blob_w = blob.clone();
            let writer_task = tokio::spawn(async move {
                for id in 1..=60i64 {
                    let blob_c = blob_w.clone();
                    p_w.write(move |conn| {
                        db::upsert_article_embedding(conn, id, "bench-model", 64, "h3", &blob_c)
                            .unwrap();
                    })
                    .await;
                }
            });
            let mut reader_tasks = Vec::new();
            for _ in 0..8 {
                let p_r = pool.clone();
                reader_tasks.push(tokio::spawn(async move {
                    let mut times = Vec::new();
                    for _ in 0..5 {
                        let r0 = Instant::now();
                        p_r.read(|conn| {
                            let _ = db::embedding_counts(conn, "bench-model", 0).unwrap();
                            let _ = db::list_articles_with_triage(
                                conn,
                                &ArticleQuery::All,
                                false,
                                None,
                                false,
                                50,
                                0,
                                TriageFilter::All,
                            )
                            .unwrap();
                        })
                        .await;
                        times.push(r0.elapsed());
                    }
                    times
                }));
            }
            writer_task.await.unwrap();
            let mut all_r = Vec::new();
            for h in reader_tasks {
                all_r.extend(h.await.unwrap());
            }
            let wall = t0.elapsed().as_secs_f64() * 1000.0;
            let r_p95 = percentile_ms(&mut all_r, 0.95);
            println!("DbPool   (idle-first offload): wall={wall:.2}ms  read_p95={r_p95:.2}ms");
        }

        // ── Workload 3: Single-query sequential latency (200 iterations) ──
        let mut base_single = Vec::with_capacity(200);
        for _ in 0..200 {
            let s0 = Instant::now();
            let conn = baseline.read().await;
            let _ = db::list_articles_with_triage(
                &conn,
                &ArticleQuery::All,
                false,
                None,
                false,
                50,
                0,
                TriageFilter::All,
            )
            .unwrap();
            base_single.push(s0.elapsed());
        }
        let mut pool_single = Vec::with_capacity(200);
        for _ in 0..200 {
            let s0 = Instant::now();
            pool.read(|conn| {
                let _ = db::list_articles_with_triage(
                    conn,
                    &ArticleQuery::All,
                    false,
                    None,
                    false,
                    50,
                    0,
                    TriageFilter::All,
                )
                .unwrap();
            })
            .await;
            pool_single.push(s0.elapsed());
        }
        let base_mean_us = base_single.iter().map(|d| d.as_secs_f64() * 1e6).sum::<f64>() / 200.0;
        let pool_mean_us = pool_single.iter().map(|d| d.as_secs_f64() * 1e6).sum::<f64>() / 200.0;
        let base_p95_ms = percentile_ms(&mut base_single, 0.95);
        let pool_p95_ms = percentile_ms(&mut pool_single, 0.95);
        println!("\n=== Workload 3: Single-query latency (200x list_articles_with_triage) ===");
        println!("Baseline (inline): mean={base_mean_us:.1}us  p95={base_p95_ms:.3}ms");
        println!("DbPool (offload):  mean={pool_mean_us:.1}us  p95={pool_p95_ms:.3}ms");
    });
}
