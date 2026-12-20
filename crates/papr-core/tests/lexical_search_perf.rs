use papr_core::{db, search};
use rusqlite::params;
use std::path::Path;
use std::time::{Duration, Instant};

fn median_duration(mut samples: Vec<Duration>) -> Duration {
    samples.sort();
    samples[samples.len() / 2]
}

fn measure_median<F: FnMut()>(runs: usize, mut f: F) -> Duration {
    // Warm up query cache / FTS pages.
    f();
    let mut samples = Vec::with_capacity(runs);
    for _ in 0..runs {
        let start = Instant::now();
        f();
        samples.push(start.elapsed());
    }
    median_duration(samples)
}

#[test]
fn lexical_and_exact_title_20k_benchmark() {
    let conn = db::open(Path::new(":memory:")).unwrap();
    conn.execute(
        "INSERT INTO feeds(feed_url, title) VALUES ('https://bench.example/feed', 'Bench')",
        [],
    )
    .unwrap();
    let feed_id = conn.last_insert_rowid();

    // ~2 KiB filler per article (~40 MiB total across 20,000 articles).
    let filler = "Distributed systems storage engines query planners indexing pipelines telemetry observability benchmarking latency throughput reliability. ".repeat(16);

    let target_title = "Exact Target Title for AI Agents";
    let mut target_id = 0i64;
    let mut chip_ai_id = 0i64;

    {
        let tx = conn.unchecked_transaction().unwrap();
        let mut insert_article = tx
            .prepare(
                "INSERT INTO articles(feed_id, guid, title, body_text, published_at)
                 VALUES (?1, ?2, ?3, ?4, datetime('now'))",
            )
            .unwrap();
        let mut insert_fts = tx
            .prepare("INSERT INTO articles_fts(rowid, title, body) VALUES (?1, ?2, ?3)")
            .unwrap();
        let mut insert_trigram = tx
            .prepare("INSERT INTO articles_fts_trigram(rowid, title, body) VALUES (?1, ?2, ?3)")
            .unwrap();

        for i in 0..20_000usize {
            let (title, body) = if i == 12_345 {
                (
                    target_title.to_string(),
                    format!("Autonomous AI agents architecture and Go runtime. {filler}"),
                )
            } else if i == 15_000 {
                (
                    "芯片 AI 的未来架构".to_string(),
                    format!("on-device AI accelerator design. {filler}"),
                )
            } else if i % 400 == 0 {
                (
                    format!("Engineering note #{i} on AI systems"),
                    format!("Practical AI agents and Go services in production #{i}. {filler}"),
                )
            } else {
                (
                    format!("Weekly systems digest #{i}"),
                    format!("Article #{i} body: {filler}"),
                )
            };

            insert_article
                .execute(params![feed_id, format!("guid-{i}"), &title, &body])
                .unwrap();
            let id = tx.last_insert_rowid();
            insert_fts.execute(params![id, &title, &body]).unwrap();
            insert_trigram.execute(params![id, &title, &body]).unwrap();

            if i == 12_345 {
                target_id = id;
            } else if i == 15_000 {
                chip_ai_id = id;
            }
        }
        drop(insert_article);
        drop(insert_fts);
        drop(insert_trigram);
        tx.commit().unwrap();
    }

    let runs = 21;

    let exact_med = measure_median(runs, || {
        let ids = db::exact_title_article_ids(&conn, target_title).unwrap();
        assert!(ids.contains(&target_id));
    });

    let ai_med = measure_median(runs, || {
        let hits = search::lexical_search_ranked(&conn, "AI", 20).unwrap();
        assert!(!hits.is_empty());
    });

    let go_med = measure_median(runs, || {
        let hits = search::lexical_search_ranked(&conn, "Go", 20).unwrap();
        assert!(!hits.is_empty());
    });

    let ai_agents_med = measure_median(runs, || {
        let hits = search::lexical_search_ranked(&conn, "AI agents", 20).unwrap();
        assert!(!hits.is_empty());
    });

    let mixed_med = measure_median(runs, || {
        let hits = search::lexical_search_ranked(&conn, "芯片 AI", 20).unwrap();
        assert_eq!(
            hits.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            vec![chip_ai_id]
        );
    });

    eprintln!(
        "20k benchmark medians: exact_title={:.3}ms, AI={:.3}ms, Go={:.3}ms, AI_agents={:.3}ms, chip_AI={:.3}ms",
        exact_med.as_secs_f64() * 1000.0,
        ai_med.as_secs_f64() * 1000.0,
        go_med.as_secs_f64() * 1000.0,
        ai_agents_med.as_secs_f64() * 1000.0,
        mixed_med.as_secs_f64() * 1000.0,
    );

    // Guardrail: every FTS5-routed query must stay far below the old 25-90ms
    // full-scan latency (target < 2ms in memory; allow generous headroom in
    // unoptimized debug builds on shared CI runners).
    let threshold = if cfg!(debug_assertions) {
        Duration::from_millis(10)
    } else {
        Duration::from_millis(2)
    };
    assert!(
        exact_med < threshold,
        "exact_title_article_ids median {:?} exceeded {:?}",
        exact_med,
        threshold
    );
    assert!(
        ai_med < threshold,
        "lexical_search_ranked(\"AI\") median {:?} exceeded {:?}",
        ai_med,
        threshold
    );
    assert!(
        go_med < threshold,
        "lexical_search_ranked(\"Go\") median {:?} exceeded {:?}",
        go_med,
        threshold
    );
    assert!(
        ai_agents_med < threshold,
        "lexical_search_ranked(\"AI agents\") median {:?} exceeded {:?}",
        ai_agents_med,
        threshold
    );
}
