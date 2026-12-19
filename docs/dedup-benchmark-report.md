# Hybrid AI Deduplication & Multilingual ONNX Model Benchmark Report

## 1. Executive Summary

Papr's AI deduplication pipeline previously sent all unread candidates (up to 120–1000 articles) in a single Stage 1 LLM call with 240-character leads and a fixed `DEDUP_CLUSTER_MAX_TOKENS = 2048` output cap. That single-pass design suffered from three structural bottlenecks:

1. **Cross-lingual recall loss**: Short leads and large unsorted payloads caused Stage 1 to miss cross-lingual same-event duplicates (EN–ZH–JA).
2. **Token waste on singletons**: Unrelated unread articles consumed Stage 1 prompt budget even when they had no plausible duplicate in the window.
3. **Output truncation at scale**: At `N = 1000`, a single Stage 1 response exceeded the 2048-token output cap, truncating JSON and causing parse failures (`0.000` F1).

Introducing **Stage 0.5 Hybrid Pre-Clustering** (warm vector reuse via `EmbeddingManager::with_vector_index` + bounded on-demand embedding + per-window Z-score & mutual top-K calibration + lexical/metadata fusion + singleton pruning + bounded `<= 24`-candidate Stage 1 batches with 480-char leads) resolves all three issues:

- **Curated Multilingual Dataset (`N = 62`, real `multilingual-e5-small` Q8 ONNX vectors)**:
  - Pairwise F1 improves from **0.769 → 0.957** (+18.8 pp)
  - Cross-lingual recall improves from **0.400 → 0.867** (+46.7 pp)
  - B-cubed F1 improves from **0.940 → 0.989** (+4.9 pp)
  - Distractor false positives remain **0** (1.000 pairwise precision & cluster purity)
  - Stage 1 input tokens drop from **6,472 → 5,128 (-20.8%)** via 21 pruned singletons
- **1,000-Article Scale Stress Test (`N = 1000`)**:
  - Baseline single-pass: **1 truncated batch / 1 parse error / 0.000 F1** (61,102 input tokens)
  - Hybrid pre-clustering: **0 truncations / 0 parse errors / 0.942 Pairwise F1 / 0.990 B-cubed F1 / 1.000 Precision**, pruning **592 singletons** and cutting Stage 1 input tokens to **32,785 (-46.3%)** in **179 ms** local Stage 0.5 latency (1.5 MB vector working set).
- **Disabled Embeddings Fallback (`N = 62` and `N = 1000`)**:
  - Falls back cleanly to lexical/metadata blocking + bounded time-ordered batches (`PreclusterMode::LexicalFallback`) with **0 truncations**, **0.857 F1** at `N = 62` (vs 0.769 baseline) and **0.954 F1** at `N = 1000` (vs 0.000 baseline).

---

## 2. Evaluation Dataset & Methodology

- **Fixture**: `crates/papr-core/fixtures/dedup_eval_dataset.json` (62 curated articles across English, Simplified Chinese, and Japanese):
  - **12 true event clusters** (24 ground-truth positive pairs): same-language EN, ZH, and JA duplicates plus cross-lingual EN–ZH, EN–JA, and EN–ZH–JA same-event reports.
  - **12 hard same-entity near-topic distractors**: distinct events about the same companies/projects (e.g., earnings vs product launches, security patches vs hardware announcements) that must never be merged.
  - **20 diverse singletons**: unrelated news items across distinct domains to measure singleton pruning and hubness resistance.
- **Scale Test (`N = 1000`)**: Deterministic expansion (`scale_eval_dataset`) combining replicated event clusters across time offsets with diversified singletons and distractors.
- **Metrics**: Exact pairwise Precision / Recall / F1, Cross-lingual Recall, Distractor False Positives, Cluster Purity, B-cubed Precision / Recall / F1, Stage 1 input/output token estimates, truncation/parse error counts, local latency, and peak RSS.
- **Reproducibility**:
  - Offline Rust benchmark:
    ```bash
    cargo run --release -p papr-core --example dedup_benchmark
    ```
  - Real ONNX model benchmark (downloads quantized ONNX weights to `/tmp/papr-bench-models/`, encodes in isolated subprocesses for clean peak RSS, and feeds exported vectors into `dedup_benchmark`):
    ```bash
    python3 scripts/benchmark_onnx_models.py
    ```

---

## 3. Pipeline Benchmark Results (`N = 62` and `N = 1000`)

| Variant | N | Mode | Pair P | Pair R | Pair F1 | X-Ling R | Dist FP | Purity | B³ F1 | Pruned | S1 Calls | S1 In Tok | Trunc | Latency (ms) |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `baseline_single_pass (lead=240)` | 62 | — | 1.000 | 0.625 | 0.769 | 0.400 | 0 | 1.000 | 0.940 | 0 | 1 | 6,472 | 0 | 0.7 |
| `lexical_fallback_disabled_emb` | 62 | `lexical_fallback` | 1.000 | 0.750 | 0.857 | 0.600 | 0 | 1.000 | 0.967 | 0 | 3 | 7,460 | 0 | 5.4 |
| `hybrid_e5-small-q8` (real ONNX) | 62 | `hybrid_vector_lexical` | 1.000 | 0.917 | 0.957 | 0.867 | 0 | 1.000 | 0.989 | 21 | 2 | 5,128 | 0 | 5.9 |
| `hybrid_paraphrase-minilm-l12-q8` (real ONNX) | 62 | `hybrid_vector_lexical` | 1.000 | 1.000 | 1.000 | 1.000 | 0 | 1.000 | 1.000 | 13 | 3 | 6,292 | 0 | 5.4 |
| `hybrid_paraphrase-mpnet-base-q8` (real ONNX) | 62 | `hybrid_vector_lexical` | 1.000 | 1.000 | 1.000 | 1.000 | 0 | 1.000 | 1.000 | 15 | 2 | 5,686 | 0 | 5.7 |
| `hybrid_e5-base-q8` (real ONNX) | 62 | `hybrid_vector_lexical` | 1.000 | 0.875 | 0.933 | 0.800 | 0 | 1.000 | 0.981 | 26 | 2 | 4,639 | 0 | 5.8 |
| `baseline_single_pass (lead=240)` | 1000 | — | 0.000 | 0.000 | 0.000 | 0.000 | 0 | 1.000 | 0.904 | 0 | 1 | 61,102 | 1 | 7.0 |
| `lexical_fallback_1000` | 1000 | `lexical_fallback` | 1.000 | 0.912 | 0.954 | 0.828 | 0 | 1.000 | 0.993 | 0 | 42 | 77,580 | 0 | 66.1 |
| `hybrid_scale_1000` | 1000 | `hybrid_vector_lexical` | 1.000 | 0.890 | 0.942 | 0.785 | 0 | 1.000 | 0.990 | 592 | 17 | 32,785 | 0 | 179.2 |

---

## 4. Real ONNX Multilingual Model Comparison (`N = 62`)

All four quantized INT8 ONNX models were downloaded from Hugging Face and executed via `onnxruntime` CPUExecutionProvider (4 intra-op threads, batch size 16, max sequence length 256, mean pooling + L2 normalization) in isolated subprocesses on the same machine.

| Model (INT8 Quantized ONNX) | Dim | Download (MB) | Load (ms) | Embed (ms/art) | Peak RSS (MB) | Cosine Mean ± Std | Pair F1 | X-Ling R | B³ F1 | Pruned Singletons | S1 Input Tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`multilingual-e5-small` (current built-in)** | 384 | **129.1** | **1,482** | **18.39** | 610.4 | `0.771 ± 0.043` | 0.957 | 0.867 | 0.989 | 21 | **5,128** |
| `paraphrase-multilingual-MiniLM-L12-v2` | 384 | **129.1** | 1,569 | 18.75 | **594.0** | `0.154 ± 0.146` | **1.000** | **1.000** | **1.000** | 13 | 6,292 |
| `paraphrase-multilingual-mpnet-base-v2` | 768 | 282.0 | 1,886 | 58.75 | 812.1 | `0.203 ± 0.137` | **1.000** | **1.000** | **1.000** | 15 | 5,686 |
| `multilingual-e5-base` | 768 | 282.0 | 1,937 | 58.02 | 816.2 | `0.738 ± 0.046` | 0.933 | 0.800 | 0.981 | **26** | 4,639 |

### Key Observations

1. **Empirical Confirmation of `e5-small`'s Narrow Cone**: Unrelated articles in `multilingual-e5-small` have a mean pairwise cosine of `0.771` (`std = 0.043`), compared to `0.154` (`std = 0.146`) for `paraphrase-multilingual-MiniLM-L12-v2`. This validates why naive fixed cosine thresholds fail on E5 models and why per-window Z-score + mutual top-K calibration is essential.
2. **Calibration Unlocks `e5-small`**: With Z-score calibration and lexical/metadata fusion, Papr's existing `multilingual-e5-small` Q8 model achieves **0.957 Pairwise F1 / 0.989 B-cubed F1 / 0.867 Cross-Lingual Recall** with **zero false positives**, while pruning the most singletons among 384d models (21 vs 13) and achieving the lowest Stage 1 token cost among 384d models (5,128 vs 6,292).
3. **768d Models Are Not Worth the Desktop Cost**: Both `multilingual-e5-base` and `paraphrase-multilingual-mpnet-base-v2` require **2.2× download size (282 MB)**, **3.1–3.2× inference latency (~58 ms/article)**, **+200 MB peak RAM**, and **2× SQLite vector storage** without justified net benefit (`e5-base` actually scored slightly lower recall than `e5-small`).
4. **`paraphrase-multilingual-MiniLM-L12-v2` Is the Strongest Same-Footprint Alternative**: At identical download size (129.1 MB), vector dimension (384d), and latency (18.75 ms/article), its isotropic embedding space reaches **1.000 Pairwise F1 and 1.000 Cross-Lingual Recall**, at the cost of +22.7% more Stage 1 input tokens (fewer pruned singletons: 13 vs 21).

---

## 5. Go / No-Go Recommendation on Replacing the Default Built-In Model

### Decision: **NO-GO on changing the default built-in model right now; KEEP `intfloat/multilingual-e5-small` (Q8).**

**Data-backed rationale**:
1. **Calibration already captures the majority of the quality win at zero migration cost**: Moving from single-pass Stage 1 to calibrated Stage 0.5 + bounded Stage 1 with the existing `multilingual-e5-small` model delivers **+18.8 pp Pairwise F1**, **+46.7 pp Cross-Lingual Recall**, **-20.8% Stage 1 tokens at `N = 62`**, and **-46.3% Stage 1 tokens + zero truncations at `N = 1000`**.
2. **Shared index compatibility across features**: Papr stores one `article_embeddings` vector per article shared across **Semantic Search**, **Topic Radar**, and **AI Deduplication**. `multilingual-e5-small` is asymmetrically trained (`query:` vs `passage:`) for short-query retrieval, whereas `paraphrase-multilingual-MiniLM-L12-v2` is a symmetric paraphrase model that degrades short-query retrieval precision.
3. **No breaking re-index**: Replacing the default model would invalidate existing users' SQLite `article_embeddings` and force a 129 MB re-download + full library re-embedding.

### Recommended Future Follow-Up (**Conditional Go — Opt-In Preset**):
- If we later expose selectable built-in embedding presets in Settings with explicit user-initiated re-indexing, **`Xenova/paraphrase-multilingual-MiniLM-L12-v2` (Q8)** is the recommended symmetric/dedup-focused 384d option (129.1 MB, 18.75 ms/article, 594 MB peak RSS, 1.000 F1 / 1.000 cross-lingual recall on the dedup benchmark).
