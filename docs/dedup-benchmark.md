# AI Deduplication Benchmark & Multilingual Embedding Evaluation

This document records the reproducible benchmark methodology, measured results, and embedding-model evaluation for Papr's hybrid cross-lingual AI deduplication pipeline (**Stage 0.5 local pre-clustering + batched Stage 1 LLM verification**).

## 1. Benchmark Architecture & Dataset

The evaluation harness lives in `crates/papr-core/src/dedup_eval.rs` with a runnable CLI example at `crates/papr-core/examples/dedup_benchmark.rs`.

### Curated Multilingual Dataset (64 Articles: EN / ZH / JA)

| Category | Articles | Details |
|---|---:|---|
| Cross-lingual duplicate clusters | 22 | 8 real-world-style events spanning EN+ZH+JA and EN+ZH pairs (central bank policy, AI model release, semiconductor launch, security CVE, trade/tariffs, climate summit, space mission, M&A) |
| Same-language duplicate clusters | 8 | 4 duplicate pairs (EN, ZH, JA) |
| Same-entity near-topic distractors | 10 | Articles sharing high-salience entities (e.g., OpenAI, Nvidia, ECB, Apple, TSMC) on *different* events — must **never** be merged |
| Unrelated singletons | 24 | Distinct EN/ZH/JA news items across science, sports, culture, infrastructure, and finance |
| **Total** | **64** | 12 gold duplicate clusters (24 gold duplicate pairs, 18 cross-lingual pairs) + 34 singletons |

A 1,000-article scale benchmark (`--scale 1000`, matching `MAX_CANDIDATES_LIMIT = 1000`) replicates events across distinct time-spaced domains with lexically unique singletons to stress-test batching, output-token truncation, latency, and memory.

### Reproducing Locally

```bash
# Run the built-in 64-article + 1,000-article benchmark
cargo run --release -p papr-core --example dedup_benchmark -- --scale 1000

# Machine-readable JSON output
cargo run --release -p papr-core --example dedup_benchmark -- --scale 1000 --json

# Export the 64-article dataset to evaluate any external embedding model
cargo run --release -p papr-core --example dedup_benchmark -- --export-dataset /tmp/dedup_eval_dataset.json

# Score externally generated vectors ({ "<article_id>": [f32, ...] })
cargo run --release -p papr-core --example dedup_benchmark -- \
  --vectors /tmp/vecs_model.json --label my-model
```

---

## 2. Pipeline Comparison: Baseline vs. Hybrid vs. Disabled-Embedding Fallback

Evaluated with the built-in deterministic narrow-cone simulator (`mean=0.8450, sd=0.0172`, matching `multilingual-e5-small`'s empirical anisotropy in `crates/papr-core/src/topics.rs`) and Stage 1 verification simulator:

| Variant | N | Pruned Singletons | Batches (Max Size) | Stage 1 In Tok | Stage 1 Out Tok (Max/Batch) | Truncated? | Block Recall | Pair P | Pair R | Pair F1 | Cross-Lingual R | B-cubed F1 | Distractor False Merges | Peak RSS | Latency |
|---|---:|---:|---:|---:|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `baseline_single_pass` | 64 | 0 (0.0%) | 1 (64) | 7,295 | 216 (216) | no | 1.000 | 1.000 | 0.542 | 0.703 | 0.389 | 0.939 | 0 | 2.0 MiB | 1.2 ms |
| `hybrid_calibrated` | 64 | 30 (88.2%) | 2 (23) | **3,855** (-47.2%) | 292 (195) | no | **1.000** | **1.000** | **1.000** | **1.000** | **1.000** | **1.000** | **0** | 2.4 MiB | 5.0 ms |
| `disabled_embeddings_fallback` | 64 | 0 (0.0%) | 3 (24) | 7,298 | 296 (214) | no | 0.917 | 1.000 | 0.917 | 0.957 | 0.889 | 0.989 | 0 | 2.6 MiB | 3.9 ms |
| `baseline_single_pass` | 1,000 | 0 (0.0%) | 1 (1,000) | 83,401 | 4,775 (4,775) | **YES (>2,048)** | 1.000 | 1.000 | 0.000 | **0.000** | **0.000** | 0.832 | 0 | 57.2 MiB | 222 ms |
| `hybrid_calibrated_1000` | 1,000 | 487 (93.7%) | 22 (24) | **60,011** (-28.0%) | 4,789 (**307**) | **no** | 0.883 | **1.000** | 0.883 | **0.938** | **0.861** | **0.984** | **0** | 57.2 MiB | 418 ms |

### Key Takeaways

1. **Eliminates Stage 1 output truncation at scale**: At `N = 1,000`, the legacy single-pass prompt required ~4,775 output tokens against `DEDUP_CLUSTER_MAX_TOKENS = 2,048`, truncating the JSON payload and collapsing Pairwise F1 to `0.000`. Bounded neighborhood batches (`<= 24` articles/batch) cap per-batch output to `<= 307` tokens with zero truncation.
2. **Major cross-lingual recall lift without false merges**: Expanded lead budgets (`480` chars vs `240` chars) for multi-script/ambiguous neighborhoods plus explicit cross-lingual same-event instructions lift cross-lingual recall from `0.389` to `1.000` (synthetic) and `0.833–1.000` (real ONNX) with **0 distractor false merges**.
3. **Graceful disabled-embedding fallback**: When `embedding_engine == "disabled"` or the model is not downloaded, lexical/metadata blocking (canonical URL, IDF-weighted entities/numbers, CJK bigrams, publish-time proximity) + bounded time-ordered fallback batches still achieve `0.957` Pairwise F1 and `0.889` Cross-Lingual Recall with zero truncation.

---

## 3. Real-Data Multilingual ONNX Embedding Model Evaluation

We ran real CPU ONNX inference (`onnxruntime` CPUExecutionProvider, 4 intra-op threads, identical `title + feed_title + 1200-char body` passage formatting as `crates/papr-core/src/embeddings.rs`) on all 64 curated EN/ZH/JA articles across three lightweight multilingual ONNX models, then fed the resulting vectors into `dedup_benchmark --vectors`.

### Resource & Latency Footprint (CPU, 64 Articles)

| Model | HF Repo & ONNX Artifact | Dim | Prefix | Download Size | Load Time | 64-Article Inference | ms / Article | Process Peak RSS | Raw Cosine (Mean ± SD) |
|---|---|---:|---|---:|---:|---:|---:|---:|---|
| **`multilingual-e5-small` (Q8)** *(current built-in)* | `intfloat/multilingual-e5-small` (`onnx/model_qint8_avx512_vnni.onnx`) | 384 | `passage: ` | **129.2 MB** | 1,488 ms | 964 ms | **15.1 ms** | **572.5 MiB** | `0.761 ± 0.043` *(narrow cone)* |
| **`paraphrase-multilingual-MiniLM-L12-v2` (Q8)** | `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (`onnx/model_quantized.onnx`) | 384 | *(none)* | **129.1 MB** | 1,410 ms | 910 ms | **14.2 ms** | **570.2 MiB** | `0.171 ± 0.138` *(isotropic)* |
| **`multilingual-e5-base` (Q8)** | `Xenova/multilingual-e5-base` (`onnx/model_quantized.onnx`) | 768 | `passage: ` | 282.0 MB | 2,604 ms | 2,739 ms | 42.8 ms | 816.7 MiB | `0.741 ± 0.044` *(narrow cone)* |

### End-to-End Dedup Quality on Real ONNX Vectors (64 Articles)

| Model / Variant | Pruned Singletons | Stage 1 In Tok | Block Recall | Pair P | Pair R | Pair F1 | Cross-Lingual R | B-cubed F1 | Distractor False Merges | Centered Z-Score Margin (Same Med vs. Diff p95) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `baseline_single_pass` *(no vectors)* | 0 (0.0%) | 7,295 | 1.000 | 1.000 | 0.542 | 0.703 | 0.389 | 0.939 | 0 | — |
| `disabled_embeddings_fallback` | 0 (0.0%) | 7,298 | 0.917 | 1.000 | 0.917 | 0.957 | 0.889 | 0.989 | 0 | — |
| **`multilingual-e5-small` (Q8)** *(current)* | 9 (26.5%) | 6,447 (-11.6%) | 0.875 | **1.000** | 0.875 | **0.933** | **0.833** | **0.981** | **0** | `2.40` vs `1.61` (`+0.79σ`) |
| **`paraphrase-multilingual-MiniLM-L12-v2` (Q8)** | 12 (35.3%) | **5,906** (-19.0%) | **1.000** | **1.000** | **1.000** | **1.000** | **1.000** | **1.000** | **0** | `5.17` vs `1.40` (`+3.77σ`) |
| `multilingual-e5-base` (Q8) | 14 (41.2%) | 5,771 (-20.9%) | 0.917 | 1.000 | 0.917 | 0.957 | 0.889 | 0.989 | 0 | `3.13` vs `1.56` (`+1.57σ`) |

*(Note: Testing with real ONNX vectors also uncovered and resolved a subtle calibration issue: treating same-day publish proximity as a standalone Z-score corroborator lowered the threshold for nearly every pair in a daily RSS window, over-linking singletons and forcing component splits. Restricting `corroborated_z_threshold` to genuine lexical/entity corroboration raised `multilingual-e5-small` real-data blocking recall from `0.625` to `0.875` and singleton pruning from `5.9%` to `26.5%`.)*

---

## 4. Go / No-Go Recommendation on Default Built-In Embedding Model

- **Default Built-In Model — Keep `intfloat/multilingual-e5-small` (Q8) for now (No-Go on forced breaking swap)**:
  - **Zero migration cost**: Existing installations already have `builtin:multilingual-e5-small-q8` downloaded and indexed in SQLite (`article_embeddings`), and Papr's topic-matching thresholds (`crates/papr-core/src/topics.rs`) and semantic search are calibrated specifically to `e5-small`'s 512-token context window and query/passage asymmetry.
  - **Strong calibrated dedup performance**: With Stage 0.5's narrow-cone mean-centering + Z-score + mutual top-K calibration, `multilingual-e5-small` Q8 achieves **0.933 Pairwise F1**, **0.833 Cross-Lingual Recall** (+44.4pp over baseline), **0.981 B-cubed F1**, and **0 distractor false merges** while keeping Stage 1 bounded and non-truncating.
- **`Xenova/paraphrase-multilingual-MiniLM-L12-v2` (Q8) — Recommended future opt-in / v2 candidate (Conditional Go)**:
  - At the **exact same download size (129.1 MB)**, **same 384-dim vector footprint**, **same peak RSS (570 MiB)**, and **6% faster CPU inference (14.2 ms/article)**, it delivered **1.000 Pairwise F1, 1.000 Cross-Lingual Recall, and 35.3% singleton pruning** due to its much wider centered Z-score separation (`+3.77σ` vs `+0.79σ`).
  - **Caveat**: Its `max_seq_len = 128` (vs. `512` for `e5-small`) is ideal for headlines + leads in deduplication, but should be benchmarked on Papr's long-form semantic search and topic-matching workloads before ever replacing the shared default model.
- **`multilingual-e5-base` (Q8) — No-Go**:
  - Costs 2.2x download size (282 MB), 2x SQLite vector storage (768 dims), 2.8x CPU latency (42.8 ms/article), and +244 MiB peak RSS while still trailing `paraphrase-multilingual-MiniLM-L12-v2` Q8 on cross-lingual dedup recall.
