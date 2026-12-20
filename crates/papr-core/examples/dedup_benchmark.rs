//! Reproducible multilingual AI deduplication benchmark runner.
//!
//! Stage 1 clustering-quality metrics printed here come from the deterministic
//! **oracle simulator** in `papr_core::dedup_eval`: it assigns articles to
//! clusters by their gold `truth_cluster` labels and makes no LLM call. Only
//! blocking recall, batch composition, singleton pruning, input-token
//! estimates, latency and RSS are measured from the actual pipeline code.
//!
//! Usage:
//!   cargo run -p papr-core --example dedup_benchmark
//!   cargo run -p papr-core --example dedup_benchmark -- --scale 1000
//!   cargo run -p papr-core --example dedup_benchmark -- --vectors /path/to/vectors.json --label e5-small-q8
//!   cargo run -p papr-core --example dedup_benchmark -- --export-dataset /tmp/dedup_eval_dataset.json
//!   cargo run -p papr-core --example dedup_benchmark -- --json

use papr_core::dedup::PreclusterConfig;
use papr_core::dedup_eval::{
    build_scaled_dataset, curated_multilingual_dataset, evaluate_baseline, evaluate_hybrid,
    generate_narrow_cone_vectors, load_vectors_json, pairwise_cosine_stats, EvalReport,
};
use std::collections::HashMap;
use std::env;
use std::fs;

fn print_table(reports: &[EvalReport]) {
    println!(
        "{:<30} {:>5} {:>6} {:>7} {:>7} {:>7} {:>6} {:>6} {:>6} {:>6} {:>6} {:>6} {:>7} {:>8}",
        "Variant",
        "N",
        "Pruned",
        "Batch",
        "InTok",
        "OutTok",
        "Trunc",
        "BlkR",
        "PairP",
        "PairR",
        "PairF1",
        "XL-R",
        "B3-F1",
        "Lat(ms)"
    );
    println!("{}", "-".repeat(126));
    for r in reports {
        println!(
            "{:<30} {:>5} {:>6} {:>7} {:>7} {:>7} {:>6} {:>6.3} {:>6.3} {:>6.3} {:>6.3} {:>6.3} {:>7.3} {:>8.2}",
            r.variant,
            r.candidate_count,
            r.pruned_singletons,
            r.stage1_batches,
            r.stage1_input_tokens,
            r.stage1_output_tokens,
            if r.would_truncate_2048 { "YES" } else { "no" },
            r.blocking_pair_recall,
            r.pairwise_precision,
            r.pairwise_recall,
            r.pairwise_f1,
            r.cross_lingual_recall,
            r.bcubed_f1,
            r.latency_ms,
        );
    }
    println!();
    for r in reports {
        println!(
            "  [{}] purity={:.3} | distractor_false_merges={} | singleton_prune_rate={:.1}% | max_batch={} | max_batch_out_tok={} | peak_rss={} KiB",
            r.variant,
            r.cluster_purity,
            r.distractor_false_merges,
            r.singleton_pruning_rate * 100.0,
            r.max_batch_size,
            r.max_batch_output_tokens,
            r.peak_rss_kb
        );
    }
    println!();
    println!("NOTE: PairP/PairR/PairF1/XL-R/B3-F1 and OutTok/Trunc are ORACLE-SIMULATED Stage 1 results (gold labels; no LLM call).");
    println!("      Measured columns: BlkR, Pruned, Batch, InTok, peak RSS and latency (offline harness only).");
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut scale: Option<usize> = None;
    let mut vectors_path: Option<String> = None;
    let mut label = "hybrid_external_vectors".to_string();
    let mut export_dataset_path: Option<String> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--scale" => {
                if let Some(val) = args.get(i + 1) {
                    scale = val.parse::<usize>().ok();
                    i += 1;
                }
            }
            "--vectors" => {
                if let Some(val) = args.get(i + 1) {
                    vectors_path = Some(val.clone());
                    i += 1;
                }
            }
            "--label" => {
                if let Some(val) = args.get(i + 1) {
                    label = val.clone();
                    i += 1;
                }
            }
            "--export-dataset" => {
                if let Some(val) = args.get(i + 1) {
                    export_dataset_path = Some(val.clone());
                    i += 1;
                }
            }
            "--json" => json_output = true,
            _ => {}
        }
        i += 1;
    }

    let dataset = curated_multilingual_dataset();

    if let Some(path) = export_dataset_path {
        let exported: Vec<serde_json::Value> = dataset
            .iter()
            .map(|a| {
                serde_json::json!({
                    "id": a.row.id,
                    "feed_title": a.row.feed_title,
                    "title": a.row.title,
                    "body_text": a.row.body_text,
                    "language": a.language,
                    "truth_cluster": a.truth_cluster,
                    "category": a.category,
                })
            })
            .collect();
        fs::write(
            &path,
            serde_json::to_string_pretty(&exported).expect("serialize dataset"),
        )
        .expect("write exported dataset");
        println!("Exported {} articles to {path}", exported.len());
        return;
    }

    let cfg = PreclusterConfig::default();
    let mut reports = Vec::new();

    if let Some(vpath) = vectors_path {
        let raw = fs::read_to_string(&vpath).expect("read vectors json");
        let vecs = load_vectors_json(&raw).expect("parse vectors json");
        let (mean, sd) = pairwise_cosine_stats(&vecs);
        if !json_output {
            println!(
                "Loaded {} external vectors from {} (raw pairwise cosine mean={:.4}, sd={:.4})\n",
                vecs.len(),
                vpath,
                mean,
                sd
            );
        }
        reports.push(evaluate_baseline(&dataset));
        reports.push(evaluate_hybrid(&label, &dataset, &vecs, &cfg));
        reports.push(evaluate_hybrid(
            "disabled_embeddings_fallback",
            &dataset,
            &HashMap::new(),
            &cfg,
        ));
    } else {
        let vecs = generate_narrow_cone_vectors(&dataset, 42);
        let (mean, sd) = pairwise_cosine_stats(&vecs);
        if !json_output {
            println!(
                "=== Curated Multilingual Dedup Benchmark (64 articles: EN/ZH/JA, narrow-cone mean={:.4}, sd={:.4}) ===\n",
                mean, sd
            );
        }
        reports.push(evaluate_baseline(&dataset));
        reports.push(evaluate_hybrid("hybrid_calibrated", &dataset, &vecs, &cfg));
        reports.push(evaluate_hybrid(
            "disabled_embeddings_fallback",
            &dataset,
            &HashMap::new(),
            &cfg,
        ));

        let scale_n = scale.unwrap_or(1000);
        let scaled = build_scaled_dataset(scale_n);
        let scaled_vecs = generate_narrow_cone_vectors(&scaled, 7);
        reports.push(evaluate_baseline(&scaled));
        reports.push(evaluate_hybrid(
            &format!("hybrid_calibrated_{scale_n}"),
            &scaled,
            &scaled_vecs,
            &cfg,
        ));
    }

    if json_output {
        println!(
            "{}",
            serde_json::to_string_pretty(&reports).expect("serialize reports")
        );
    } else {
        print_table(&reports);
    }
}
