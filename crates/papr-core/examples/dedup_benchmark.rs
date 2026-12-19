//! Reproducible CLI benchmark for Papr's AI deduplication pipeline.
//!
//! Run offline (with narrow-cone simulated vectors + 1000-article scale test):
//!   cargo run -p papr-core --example dedup_benchmark
//!
//! Run with external ONNX model vectors exported as JSON (`{ "<id>": [f32...] }`):
//!   cargo run -p papr-core --example dedup_benchmark -- --vectors label=/path/to/vecs.json

use papr_core::dedup::PreclusterConfig;
use papr_core::dedup_bench::{
    benchmark_baseline_single_pass, benchmark_hybrid_pipeline, format_benchmark_table,
    load_default_eval_dataset, load_external_vectors, scale_eval_dataset,
    simulate_e5_narrow_cone_vectors,
};
use std::collections::HashMap;
use std::env;
use std::fs;

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut external_vectors: Vec<(String, String)> = Vec::new();
    let mut emit_json = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--vectors" if i + 1 < args.len() => {
                if let Some((label, path)) = args[i + 1].split_once('=') {
                    external_vectors.push((label.to_string(), path.to_string()));
                }
                i += 2;
            }
            "--json" => {
                emit_json = true;
                i += 1;
            }
            _ => i += 1,
        }
    }

    let dataset = load_default_eval_dataset();
    let cfg = PreclusterConfig::default();
    let mut reports = Vec::new();

    // 1. Curated multilingual dataset (~62 articles).
    reports.push(benchmark_baseline_single_pass(&dataset));
    let sim_vecs = simulate_e5_narrow_cone_vectors(&dataset, 384);
    reports.push(benchmark_hybrid_pipeline(
        "hybrid_e5_narrow_cone_sim",
        &dataset,
        &sim_vecs,
        &cfg,
    ));
    reports.push(benchmark_hybrid_pipeline(
        "lexical_fallback_disabled_emb",
        &dataset,
        &HashMap::new(),
        &cfg,
    ));

    // Optional external ONNX model vectors supplied via `--vectors label=path.json`.
    for (label, path) in &external_vectors {
        let raw = fs::read_to_string(path).unwrap_or_else(|e| panic!("failed reading {path}: {e}"));
        let vecs =
            load_external_vectors(&raw).unwrap_or_else(|e| panic!("invalid JSON in {path}: {e}"));
        reports.push(benchmark_hybrid_pipeline(
            format!("hybrid_{label}"),
            &dataset,
            &vecs,
            &cfg,
        ));
    }

    // 2. 1000-article scale stress test (MAX_CANDIDATES_LIMIT).
    let scaled_1000 = scale_eval_dataset(&dataset, 1000);
    let scaled_vecs = simulate_e5_narrow_cone_vectors(&scaled_1000, 384);
    reports.push(benchmark_baseline_single_pass(&scaled_1000));
    reports.push(benchmark_hybrid_pipeline(
        "hybrid_scale_1000",
        &scaled_1000,
        &scaled_vecs,
        &cfg,
    ));
    reports.push(benchmark_hybrid_pipeline(
        "lexical_fallback_1000",
        &scaled_1000,
        &HashMap::new(),
        &cfg,
    ));

    if emit_json {
        println!("{}", serde_json::to_string_pretty(&reports).unwrap());
    } else {
        println!("# Papr AI Dedup Evaluation Benchmark\n");
        println!("{}", format_benchmark_table(&reports));
    }
}
