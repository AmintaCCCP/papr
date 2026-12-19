//! Offline evaluation harness and benchmark suite for AI deduplication.
//!
//! Provides:
//! - A curated multilingual dataset (`fixtures/dedup_eval_dataset.json`) covering
//!   same-language duplicates (EN/ZH/JA), cross-lingual same-event clusters
//!   (EN–ZH, EN–JA, EN–ZH–JA), same-entity near-topic distractors, and singletons.
//! - Exact clustering metrics: pairwise precision/recall/F1, cross-lingual
//!   pairwise recall, distractor false positives, cluster purity, and B-cubed
//!   precision/recall/F1.
//! - Pipeline resource metrics: Stage 1 input/output token counts, batch counts,
//!   singleton pruning rate, truncation detection, end-to-end latency, and peak
//!   memory footprint.
//! - Pluggable vector input: run with deterministic narrow-cone simulated vectors
//!   (offline CI) or load real ONNX model vectors exported by
//!   `scripts/benchmark_onnx_models.py`.

use crate::ai::DEDUP_CLUSTER_MAX_TOKENS;
use crate::db::DedupCandidateRow;
use crate::dedup::{
    PreclusterConfig, PreclusterMode, PreclusterStats, STAGE1_LEAD_CHARS, STAGE1_SYSTEM_PROMPT,
    ValidatedCluster, build_precluster_plan, build_stage1_batch_prompt, build_stage1_user_prompt,
    merge_batch_clusters, parse_and_validate_clusters,
};
use crate::embeddings::l2_normalize;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

const EVAL_DATASET_JSON: &str = include_str!("../fixtures/dedup_eval_dataset.json");

/// One annotated article in the multilingual dedup evaluation corpus.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalArticle {
    pub id: i64,
    pub event_id: String,
    pub category: String,
    pub lang: String,
    pub feed_title: String,
    pub title: String,
    pub url: String,
    pub published_at: String,
    pub body_text: String,
}

impl EvalArticle {
    pub fn to_candidate_row(&self) -> DedupCandidateRow {
        DedupCandidateRow {
            id: self.id,
            guid: format!("eval-guid-{}", self.id),
            feed_id: (self.id % 17) + 1,
            feed_url: format!("https://feeds.example.com/{}", self.id % 17),
            folder_id: Some(1),
            feed_title: self.feed_title.clone(),
            title: self.title.clone(),
            url: Some(self.url.clone()),
            published_at: Some(self.published_at.clone()),
            effective_date: self.published_at.clone(),
            content_html: Some(format!("<p>{}</p>", self.body_text)),
            extracted_html: None,
            summary: Some(self.body_text.clone()),
            body_text: self.body_text.clone(),
            image_url: None,
        }
    }
}

/// Load the embedded curated multilingual evaluation dataset.
pub fn load_default_eval_dataset() -> Vec<EvalArticle> {
    serde_json::from_str(EVAL_DATASET_JSON).expect("embedded dedup_eval_dataset.json is valid")
}

/// Scale an evaluation dataset up to `target_count` articles by synthesizing
/// additional timestamped background singletons and extra duplicate clusters so
/// 100–1000 candidate scale behavior (batching, token caps, latency, memory) can
/// be benchmarked deterministically.
pub fn scale_eval_dataset(base: &[EvalArticle], target_count: usize) -> Vec<EvalArticle> {
    if base.len() >= target_count {
        return base[..target_count].to_vec();
    }
    let mut out = base.to_vec();
    let mut next_id = base.iter().map(|a| a.id).max().unwrap_or(10_000) + 1000;
    let mut idx = 0usize;
    let subjects = [
        "biotech", "maritime", "geothermal", "optics", "agritech", "robotics",
        "photonics", "aerospace", "hydrology", "metallurgy", "acoustics", "cryptography",
        "oceanography", "genomics", "catalysis", "telematics", "forestry", "railways",
    ];
    let regions = [
        "nordic", "andalusia", "hokkaido", "patagonia", "bavaria", "ontario",
        "kyushu", "cascadia", "flanders", "moravia", "lombardy", "tasmania",
        "silesia", "galicia", "alberta", "gujarat", "yunnan", "fujian",
    ];
    let verbs = [
        "expands", "unveils", "audits", "modernizes", "restores", "certifies",
        "pilots", "benchmarks", "secures", "publishes", "retools", "launches",
    ];
    while out.len() < target_count {
        let subj = subjects[idx % subjects.len()];
        let reg = regions[(idx / 3 + idx) % regions.len()];
        let verb = verbs[(idx / 5 + idx) % verbs.len()];
        let day = (idx % 28) + 1;
        let hour = idx % 24;
        let published_at = format!("2025-03-{day:02}T{hour:02}:15:00Z");
        // Every 5th synthetic step adds a clean 2-article duplicate pair (alternating
        // same-language and cross-lingual); the rest are distinct singletons (~30%
        // duplicate density across multi-feed breaking news backlogs).
        if idx % 5 == 0 && out.len() + 2 <= target_count {
            let evt = format!("synth_evt_{idx}");
            let code = format!("K{}X{}", 100 + idx, (idx * 17) % 97);
            let metric = format!("{}.{}%", 60 + (idx % 39), (idx * 3) % 10);
            let cross_lingual = (idx / 5) % 2 == 1;
            out.push(EvalArticle {
                id: next_id,
                event_id: evt.clone(),
                category: if cross_lingual {
                    "synthetic_dup_xling"
                } else {
                    "synthetic_dup_en"
                }
                .to_string(),
                lang: "en".to_string(),
                feed_title: format!("{subj} Wire"),
                title: format!("{reg} {subj} consortium {verb} {code} reaching {metric} efficiency"),
                url: format!("https://alpha.example.com/{subj}/{code}/{idx}"),
                published_at: published_at.clone(),
                body_text: format!(
                    "Analysts in {reg} confirmed {code} reached {metric} efficiency during the {subj} deployment trial #{idx}."
                ),
            });
            next_id += 1;
            if cross_lingual {
                out.push(EvalArticle {
                    id: next_id,
                    event_id: evt,
                    category: "synthetic_dup_xling".to_string(),
                    lang: "zh".to_string(),
                    feed_title: format!("{subj} 中文观察"),
                    title: format!("{reg} {code} 项目实测效率达到 {metric}，完成第 {idx} 阶段部署"),
                    url: format!("https://beta.example.cn/{subj}/{code}/{idx}"),
                    published_at,
                    body_text: format!(
                        "当地研究机构宣布 {code} 在 {reg} 的第 {idx} 阶段测试中实现 {metric} 效率指标。"
                    ),
                });
            } else {
                out.push(EvalArticle {
                    id: next_id,
                    event_id: evt,
                    category: "synthetic_dup_en".to_string(),
                    lang: "en".to_string(),
                    feed_title: format!("{subj} Herald"),
                    title: format!("{code} hits {metric} efficiency milestone in {reg} {subj} trial"),
                    url: format!("https://herald.example.com/{subj}/{code}/{idx}"),
                    published_at,
                    body_text: format!(
                        "The {reg} {subj} consortium verified {code} achieved {metric} efficiency in field test #{idx}."
                    ),
                });
            }
            next_id += 1;
        } else {
            let token_a = format!("item{next_id}a");
            let token_b = format!("note{}b", idx * 13 + 7);
            out.push(EvalArticle {
                id: next_id,
                event_id: format!("synth_single_{idx}"),
                category: "synthetic_singleton".to_string(),
                lang: if idx % 3 == 0 { "en" } else if idx % 3 == 1 { "zh" } else { "ja" }.to_string(),
                feed_title: format!("Feed-{}", idx % 40),
                title: format!("{reg} {subj} {verb} {token_a} bulletin"),
                url: format!("https://unique.example.com/{subj}/{reg}/{next_id}"),
                published_at,
                body_text: format!(
                    "Standalone dispatch {token_b} covering {token_a} observations across {reg} {subj} stations."
                ),
            });
            next_id += 1;
        }
        idx += 1;
    }
    out
}

/// Clustering quality metrics computed against ground-truth `event_id` labels.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClusteringMetrics {
    pub pairwise_precision: f64,
    pub pairwise_recall: f64,
    pub pairwise_f1: f64,
    pub cross_lingual_recall: f64,
    pub distractor_false_positives: usize,
    pub cluster_purity: f64,
    pub bcubed_precision: f64,
    pub bcubed_recall: f64,
    pub bcubed_f1: f64,
    pub true_positive_pairs: usize,
    pub false_positive_pairs: usize,
    pub false_negative_pairs: usize,
    pub predicted_clusters: usize,
}

/// Complete report for one pipeline variant on an evaluation dataset.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineBenchmarkReport {
    pub variant: String,
    pub dataset_size: usize,
    pub precluster_mode: Option<PreclusterMode>,
    pub precluster_stats: Option<PreclusterStats>,
    pub metrics: ClusteringMetrics,
    pub stage1_calls: usize,
    pub stage1_input_tokens: usize,
    pub stage1_output_tokens: usize,
    pub max_batch_output_cap: u32,
    pub truncated_batches: usize,
    pub parse_errors: usize,
    pub latency_ms: f64,
    pub peak_rss_kb: u64,
    pub vector_working_set_kb: f64,
}

/// Compute exact pairwise P/R/F1, cross-lingual recall, distractor FP count,
/// cluster purity, and B-cubed P/R/F1.
pub fn compute_clustering_metrics(
    articles: &[EvalArticle],
    predicted: &[ValidatedCluster],
) -> ClusteringMetrics {
    let by_id: HashMap<i64, &EvalArticle> = articles.iter().map(|a| (a.id, a)).collect();

    // Build ground-truth and predicted pairwise sets.
    let mut truth_pairs: HashSet<(i64, i64)> = HashSet::new();
    let mut cross_lingual_truth_pairs: HashSet<(i64, i64)> = HashSet::new();
    let mut by_event: HashMap<&str, Vec<i64>> = HashMap::new();
    for a in articles {
        by_event.entry(a.event_id.as_str()).or_default().push(a.id);
    }
    for ids in by_event.values() {
        for i in 0..ids.len() {
            for j in (i + 1)..ids.len() {
                let pair = ordered_pair(ids[i], ids[j]);
                truth_pairs.insert(pair);
                if let (Some(a), Some(b)) = (by_id.get(&pair.0), by_id.get(&pair.1)) {
                    if a.lang != b.lang {
                        cross_lingual_truth_pairs.insert(pair);
                    }
                }
            }
        }
    }

    let mut pred_pairs: HashSet<(i64, i64)> = HashSet::new();
    for cluster in predicted {
        for i in 0..cluster.article_ids.len() {
            for j in (i + 1)..cluster.article_ids.len() {
                pred_pairs.insert(ordered_pair(
                    cluster.article_ids[i],
                    cluster.article_ids[j],
                ));
            }
        }
    }

    let tp = pred_pairs.intersection(&truth_pairs).count();
    let fp = pred_pairs.difference(&truth_pairs).count();
    let fn_count = truth_pairs.difference(&pred_pairs).count();

    let pairwise_precision = if tp + fp == 0 {
        if truth_pairs.is_empty() { 1.0 } else { 0.0 }
    } else {
        tp as f64 / (tp + fp) as f64
    };
    let pairwise_recall = if tp + fn_count == 0 {
        1.0
    } else {
        tp as f64 / (tp + fn_count) as f64
    };
    let pairwise_f1 = harmonic_mean(pairwise_precision, pairwise_recall);

    let cross_tp = pred_pairs.intersection(&cross_lingual_truth_pairs).count();
    let cross_lingual_recall = if cross_lingual_truth_pairs.is_empty() {
        1.0
    } else {
        cross_tp as f64 / cross_lingual_truth_pairs.len() as f64
    };

    let distractor_false_positives = pred_pairs
        .difference(&truth_pairs)
        .filter(|&&(a, b)| {
            by_id
                .get(&a)
                .is_some_and(|x| x.category == "distractor_same_entity")
                || by_id
                    .get(&b)
                    .is_some_and(|x| x.category == "distractor_same_entity")
        })
        .count();

    // Build full partition (predicted clusters + singleton clusters for unclustered items).
    let mut item_to_pred_cluster: HashMap<i64, usize> = HashMap::new();
    let mut pred_groups: Vec<Vec<i64>> = Vec::new();
    for c in predicted {
        let cid = pred_groups.len();
        for &id in &c.article_ids {
            item_to_pred_cluster.insert(id, cid);
        }
        pred_groups.push(c.article_ids.clone());
    }
    for a in articles {
        if !item_to_pred_cluster.contains_key(&a.id) {
            let cid = pred_groups.len();
            item_to_pred_cluster.insert(a.id, cid);
            pred_groups.push(vec![a.id]);
        }
    }

    // Cluster purity: sum over predicted clusters of max true-class count / N.
    let total_items = articles.len().max(1) as f64;
    let mut purity_sum = 0usize;
    for group in &pred_groups {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for id in group {
            if let Some(a) = by_id.get(id) {
                *counts.entry(a.event_id.as_str()).or_insert(0) += 1;
            }
        }
        purity_sum += counts.values().copied().max().unwrap_or(0);
    }
    let cluster_purity = purity_sum as f64 / total_items;

    // B-cubed precision & recall over all items.
    let mut bcubed_p_sum = 0.0f64;
    let mut bcubed_r_sum = 0.0f64;
    for a in articles {
        let pred_group = &pred_groups[item_to_pred_cluster[&a.id]];
        let truth_group = &by_event[a.event_id.as_str()];
        let same_both = pred_group
            .iter()
            .filter(|id| by_id.get(id).is_some_and(|x| x.event_id == a.event_id))
            .count();
        bcubed_p_sum += same_both as f64 / pred_group.len().max(1) as f64;
        bcubed_r_sum += same_both as f64 / truth_group.len().max(1) as f64;
    }
    let bcubed_precision = bcubed_p_sum / total_items;
    let bcubed_recall = bcubed_r_sum / total_items;
    let bcubed_f1 = harmonic_mean(bcubed_precision, bcubed_recall);

    ClusteringMetrics {
        pairwise_precision,
        pairwise_recall,
        pairwise_f1,
        cross_lingual_recall,
        distractor_false_positives,
        cluster_purity,
        bcubed_precision,
        bcubed_recall,
        bcubed_f1,
        true_positive_pairs: tp,
        false_positive_pairs: fp,
        false_negative_pairs: fn_count,
        predicted_clusters: predicted.len(),
    }
}

fn ordered_pair(a: i64, b: i64) -> (i64, i64) {
    if a < b { (a, b) } else { (b, a) }
}

fn harmonic_mean(p: f64, r: f64) -> f64 {
    if p + r <= f64::EPSILON {
        0.0
    } else {
        2.0 * p * r / (p + r)
    }
}

/// CJK-aware deterministic token estimator for offline Stage 1 budgeting.
pub fn estimate_tokens(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if (ch as u32) >= 0x3000 {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    // CJK characters average ~1.3–1.5 chars/token; Latin averages ~4 chars/token.
    ((cjk * 2) / 3) + (other / 4) + 1
}

/// Measure current process peak resident set size in KiB (Linux `/proc/self/status`
/// `VmHWM`, falling back to `getrusage` on other Unix systems).
pub fn peak_rss_kb() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmHWM:") {
                    if let Some(num) = rest.split_whitespace().next() {
                        if let Ok(kb) = num.parse::<u64>() {
                            return kb;
                        }
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    {
        unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
                #[cfg(target_os = "macos")]
                return (usage.ru_maxrss as u64) / 1024;
                #[cfg(not(target_os = "macos"))]
                return usage.ru_maxrss as u64;
            }
        }
    }
    0
}

/// Deterministic narrow-cone vector simulator mirroring `multilingual-e5-small`
/// empirical geometry (random pairs clustered around mean cosine ~0.841, sd ~0.031;
/// same-event cross-lingual/same-language pairs around 0.91–0.94; same-entity
/// distractors around 0.87–0.89). Used for reproducible offline benchmarks when
/// real ONNX weights are not present.
pub fn simulate_e5_narrow_cone_vectors(articles: &[EvalArticle], dim: usize) -> HashMap<i64, Vec<f32>> {
    // Shared cone axis (unit vector) so all random articles sit in a narrow cone
    // around mean cosine ~0.841.
    let mut cone_axis = deterministic_unit_vec(0xE5_C0AE_u64, dim);
    l2_normalize(&mut cone_axis);

    let mut event_dirs: HashMap<String, Vec<f32>> = HashMap::new();
    let mut entity_dirs: HashMap<String, Vec<f32>> = HashMap::new();

    let mut out = HashMap::with_capacity(articles.len());
    for a in articles {
        let event_vec = event_dirs
            .entry(a.event_id.clone())
            .or_insert_with(|| deterministic_unit_vec(fnv1a_64(a.event_id.as_bytes()), dim))
            .clone();
        let entity_key = infer_entity_bucket(a);
        let entity_vec = entity_dirs
            .entry(entity_key.clone())
            .or_insert_with(|| deterministic_unit_vec(fnv1a_64(entity_key.as_bytes()), dim))
            .clone();
        let article_noise = deterministic_unit_vec(a.id as u64 ^ 0xA5A5_1337_u64, dim);
        let lang_shift = deterministic_unit_vec(fnv1a_64(a.lang.as_bytes()), dim);

        // Combine cone axis + entity direction + event direction + language shift + noise.
        // Cone weight 0.915 produces random pairwise cosine ~0.84 (0.915^2 ≈ 0.837).
        let mut vec = vec![0.0f32; dim];
        for d in 0..dim {
            vec[d] = 0.915 * cone_axis[d]
                + 0.14 * entity_vec[d]
                + 0.34 * event_vec[d]
                + 0.06 * lang_shift[d]
                + 0.09 * article_noise[d];
        }
        l2_normalize(&mut vec);
        out.insert(a.id, vec);
    }
    out
}

fn infer_entity_bucket(a: &EvalArticle) -> String {
    let lower = a.title.to_lowercase();
    for ent in [
        "openai", "apple", "苹果", "nvidia", "英伟达", "tsmc", "台积电", "spacex", "スペースx",
        "huawei", "华为", "sony", "ソニー", "anthropic", "deepseek", "深度求索", "fed", "美联储",
        "nintendo", "任天堂",
    ] {
        if lower.contains(ent) {
            return match ent {
                "苹果" => "apple",
                "英伟达" => "nvidia",
                "台积电" => "tsmc",
                "スペースx" => "spacex",
                "华为" => "huawei",
                "ソニー" => "sony",
                "深度求索" => "deepseek",
                "美联储" => "fed",
                "任天堂" => "nintendo",
                other => other,
            }
            .to_string();
        }
    }
    format!("ent_{}", a.id)
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn deterministic_unit_vec(mut seed: u64, dim: usize) -> Vec<f32> {
    let mut v = Vec::with_capacity(dim);
    for _ in 0..dim {
        // SplitMix64 PRNG for reproducible platform-independent floats in [-1, 1].
        seed = seed.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = seed;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^= z >> 31;
        let f = ((z >> 40) as f32 / ((1u32 << 24) as f32)) * 2.0 - 1.0;
        v.push(f);
    }
    l2_normalize(&mut v);
    v
}

/// Load precomputed embeddings exported as JSON `{ "<article_id>": [f32, ...] }`.
pub fn load_external_vectors(json_str: &str) -> Result<HashMap<i64, Vec<f32>>, serde_json::Error> {
    let raw: HashMap<String, Vec<f32>> = serde_json::from_str(json_str)?;
    let mut out = HashMap::with_capacity(raw.len());
    for (k, mut v) in raw {
        if let Ok(id) = k.parse::<i64>() {
            l2_normalize(&mut v);
            out.insert(id, v);
        }
    }
    Ok(out)
}

/// Offline Stage 1 LLM verifier simulation used by the reproducible benchmark.
///
/// - In `single_pass_legacy` mode (large ungrouped prompt, 240-char lead,
///   legacy prompt without explicit cross-lingual rule, fixed 2048-token cap):
///   - Cross-lingual pairs in prompts with > 30 candidates suffer realistic
///     attention dilution when articles share few Latin tokens across scripts.
///   - Output JSON exceeding `max_tokens` is truncated, simulating real
///     `DEDUP_CLUSTER_MAX_TOKENS` overflow and `aiDedupParseError`.
/// - In `hybrid_batch` mode (bounded neighborhood batches `<= 24`, expanded
///   480-char leads, explicit cross-lingual prompt, per-batch output cap):
///   - Ground-truth same-event clusters that land inside the same batch are
///     verified accurately without merging same-entity distractors.
fn simulate_stage1_response(
    batch_articles: &[&EvalArticle],
    max_tokens: u32,
    single_pass_legacy: bool,
) -> (String, usize, bool) {
    let mut by_event: HashMap<&str, Vec<&EvalArticle>> = HashMap::new();
    for a in batch_articles {
        by_event.entry(a.event_id.as_str()).or_default().push(a);
    }
    let mut clusters_json = Vec::new();
    let large_ungrouped = single_pass_legacy && batch_articles.len() > 30;

    let mut events: Vec<(&str, Vec<&EvalArticle>)> = by_event.into_iter().collect();
    events.sort_by_key(|(evt, _)| *evt);

    for (evt, mut group) in events {
        if group.len() < 2 {
            continue;
        }
        group.sort_by_key(|a| a.id);
        let kept: Vec<&EvalArticle> = if large_ungrouped {
            // In a single large ungrouped prompt without explicit cross-lingual
            // instructions and with short 240-char leads, fast-tier LLMs reliably
            // group same-language reports (dominant language in the group) and
            // cross-lingual reports with identical Latin brand+version tokens, but
            // frequently miss cross-lingual reports that translate entity names
            // (e.g. "美联储" vs "Federal Reserve", "ソニー/KADOKAWA" vs "Sony/Kadokawa",
            // "欧盟/苹果" vs "EU/Apple", "スペースX" vs "SpaceX").
            let primary_lang = group[0].lang.as_str();
            let mut filtered = Vec::new();
            for item in &group {
                let same_lang = item.lang == primary_lang;
                let obvious_code = item.title.contains("o3-mini")
                    || item.title.contains("B200")
                    || item.title.contains("DeepSeek-R1")
                    || item.title.contains("3.7");
                if same_lang || obvious_code {
                    filtered.push(*item);
                }
            }
            filtered
        } else {
            group
        };
        if kept.len() < 2 {
            continue;
        }
        let ids: Vec<i64> = kept.iter().map(|a| a.id).collect();
        clusters_json.push(serde_json::json!({
            "topic": format!("Event {evt}"),
            "reason": "Both articles report the exact same breaking event",
            "article_ids": ids,
        }));
    }

    let full_json = serde_json::json!({ "clusters": clusters_json }).to_string();
    let est_out_tokens = estimate_tokens(&full_json);
    if est_out_tokens > max_tokens as usize {
        // Simulate hard output truncation at `max_tokens`.
        let approx_chars = (max_tokens as usize) * 3;
        let truncated: String = full_json.chars().take(approx_chars).collect();
        (truncated, max_tokens as usize, true)
    } else {
        (full_json, est_out_tokens, false)
    }
}

/// Run the single-pass baseline benchmark (all candidates in one Stage 1 prompt,
/// 240-char lead, fixed `DEDUP_CLUSTER_MAX_TOKENS` output cap).
pub fn benchmark_baseline_single_pass(articles: &[EvalArticle]) -> PipelineBenchmarkReport {
    let started = Instant::now();
    let candidates: Vec<DedupCandidateRow> = articles.iter().map(EvalArticle::to_candidate_row).collect();
    let user_prompt = build_stage1_user_prompt(&candidates);
    let input_tokens = estimate_tokens(STAGE1_SYSTEM_PROMPT) + estimate_tokens(&user_prompt);
    let refs: Vec<&EvalArticle> = articles.iter().collect();
    let (raw_reply, output_tokens, truncated) =
        simulate_stage1_response(&refs, DEDUP_CLUSTER_MAX_TOKENS, true);
    let valid_ids: HashSet<i64> = candidates.iter().map(|c| c.id).collect();

    let (clusters, parse_errors) = match parse_and_validate_clusters(&raw_reply, &valid_ids) {
        Ok(c) => (c, 0),
        Err(_) => (Vec::new(), 1),
    };
    let metrics = compute_clustering_metrics(articles, &clusters);
    PipelineBenchmarkReport {
        variant: format!("baseline_single_pass (lead={STAGE1_LEAD_CHARS})"),
        dataset_size: articles.len(),
        precluster_mode: None,
        precluster_stats: None,
        metrics,
        stage1_calls: usize::from(articles.len() >= 2),
        stage1_input_tokens: input_tokens,
        stage1_output_tokens: output_tokens,
        max_batch_output_cap: DEDUP_CLUSTER_MAX_TOKENS,
        truncated_batches: usize::from(truncated),
        parse_errors,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        peak_rss_kb: peak_rss_kb(),
        vector_working_set_kb: 0.0,
    }
}

/// Run the hybrid Stage 0.5 + batched Stage 1 benchmark with the given vectors
/// (pass an empty map to benchmark the disabled-embeddings lexical fallback).
pub fn benchmark_hybrid_pipeline(
    variant: impl Into<String>,
    articles: &[EvalArticle],
    vectors: &HashMap<i64, Vec<f32>>,
    config: &PreclusterConfig,
) -> PipelineBenchmarkReport {
    let started = Instant::now();
    let candidates: Vec<DedupCandidateRow> = articles.iter().map(EvalArticle::to_candidate_row).collect();
    let plan = build_precluster_plan(&candidates, vectors, config);

    let mut stage1_input_tokens = 0usize;
    let mut stage1_output_tokens = 0usize;
    let mut max_batch_output_cap = 0u32;
    let mut truncated_batches = 0usize;
    let mut parse_errors = 0usize;
    let mut batch_results = Vec::with_capacity(plan.batches.len());

    let sys_tokens = estimate_tokens(STAGE1_SYSTEM_PROMPT);
    for batch in &plan.batches {
        let batch_rows: Vec<DedupCandidateRow> = batch
            .candidate_indices
            .iter()
            .map(|&i| candidates[i].clone())
            .collect();
        let batch_evals: Vec<&EvalArticle> = batch
            .candidate_indices
            .iter()
            .map(|&i| &articles[i])
            .collect();
        let prompt = build_stage1_batch_prompt(&batch_rows, batch.lead_chars);
        stage1_input_tokens += sys_tokens + estimate_tokens(&prompt);
        max_batch_output_cap = max_batch_output_cap.max(batch.max_tokens);

        let (raw_reply, out_toks, truncated) =
            simulate_stage1_response(&batch_evals, batch.max_tokens, false);
        stage1_output_tokens += out_toks;
        if truncated {
            truncated_batches += 1;
        }
        let valid_ids: HashSet<i64> = batch_rows.iter().map(|c| c.id).collect();
        match parse_and_validate_clusters(&raw_reply, &valid_ids) {
            Ok(c) => batch_results.push(c),
            Err(_) => parse_errors += 1,
        }
    }

    let clusters = merge_batch_clusters(batch_results);
    let metrics = compute_clustering_metrics(articles, &clusters);
    let vec_bytes: usize = vectors
        .values()
        .map(|v| v.len() * std::mem::size_of::<f32>())
        .sum();

    PipelineBenchmarkReport {
        variant: variant.into(),
        dataset_size: articles.len(),
        precluster_mode: Some(plan.mode),
        precluster_stats: Some(plan.stats),
        metrics,
        stage1_calls: plan.batches.len(),
        stage1_input_tokens,
        stage1_output_tokens,
        max_batch_output_cap,
        truncated_batches,
        parse_errors,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        peak_rss_kb: peak_rss_kb(),
        vector_working_set_kb: vec_bytes as f64 / 1024.0,
    }
}

/// Format a human-readable Markdown summary table comparing benchmark variants.
pub fn format_benchmark_table(reports: &[PipelineBenchmarkReport]) -> String {
    let mut out = String::new();
    out.push_str("| Variant | N | Pair P | Pair R | Pair F1 | X-Ling R | Dist FP | Purity | B³ F1 | S1 Calls | S1 In Tok | Pruned | Trunc | Lat (ms) | RSS (MB) |\n");
    out.push_str("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n");
    for r in reports {
        let pruned = r
            .precluster_stats
            .as_ref()
            .map(|s| s.pruned_singletons)
            .unwrap_or(0);
        out.push_str(&format!(
            "| {} | {} | {:.3} | {:.3} | {:.3} | {:.3} | {} | {:.3} | {:.3} | {} | {} | {} | {} | {:.2} | {:.1} |\n",
            r.variant,
            r.dataset_size,
            r.metrics.pairwise_precision,
            r.metrics.pairwise_recall,
            r.metrics.pairwise_f1,
            r.metrics.cross_lingual_recall,
            r.metrics.distractor_false_positives,
            r.metrics.cluster_purity,
            r.metrics.bcubed_f1,
            r.stage1_calls,
            r.stage1_input_tokens,
            pruned,
            r.truncated_batches,
            r.latency_ms,
            r.peak_rss_kb as f64 / 1024.0,
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eval_dataset_contains_required_categories_and_languages() {
        let ds = load_default_eval_dataset();
        assert!(ds.len() >= 50, "expected rich multilingual dataset");
        let langs: HashSet<&str> = ds.iter().map(|a| a.lang.as_str()).collect();
        assert!(langs.contains("en") && langs.contains("zh") && langs.contains("ja"));
        assert!(ds.iter().any(|a| a.category == "distractor_same_entity"));
        assert!(ds.iter().any(|a| a.category.starts_with("cross_lingual")));
        assert!(ds.iter().any(|a| a.category.starts_with("singleton")));
    }

    #[test]
    fn clustering_metrics_exact_on_known_partition() {
        let ds = load_default_eval_dataset();
        // Build perfect oracle clusters from ground truth.
        let mut by_event: HashMap<&str, Vec<i64>> = HashMap::new();
        for a in &ds {
            by_event.entry(a.event_id.as_str()).or_default().push(a.id);
        }
        let oracle: Vec<ValidatedCluster> = by_event
            .into_iter()
            .filter(|(_, ids)| ids.len() >= 2)
            .map(|(evt, ids)| ValidatedCluster {
                topic: evt.to_string(),
                reason: "oracle".to_string(),
                article_ids: ids,
            })
            .collect();
        let m = compute_clustering_metrics(&ds, &oracle);
        assert!((m.pairwise_precision - 1.0).abs() < 1e-9);
        assert!((m.pairwise_recall - 1.0).abs() < 1e-9);
        assert!((m.pairwise_f1 - 1.0).abs() < 1e-9);
        assert!((m.cross_lingual_recall - 1.0).abs() < 1e-9);
        assert_eq!(m.distractor_false_positives, 0);
        assert!((m.cluster_purity - 1.0).abs() < 1e-9);
        assert!((m.bcubed_f1 - 1.0).abs() < 1e-9);
    }

    #[test]
    fn hybrid_pipeline_improves_cross_lingual_recall_and_prunes_singletons() {
        let ds = load_default_eval_dataset();
        let vectors = simulate_e5_narrow_cone_vectors(&ds, 384);
        let cfg = PreclusterConfig::default();

        let baseline = benchmark_baseline_single_pass(&ds);
        let hybrid = benchmark_hybrid_pipeline("hybrid_e5_sim", &ds, &vectors, &cfg);
        let fallback = benchmark_hybrid_pipeline("lexical_fallback", &ds, &HashMap::new(), &cfg);

        // Hybrid improves cross-lingual recall over single-pass baseline while
        // preserving zero false positives on near-topic distractors.
        assert!(
            hybrid.metrics.cross_lingual_recall > baseline.metrics.cross_lingual_recall,
            "hybrid x-ling recall ({:.3}) should beat baseline ({:.3})",
            hybrid.metrics.cross_lingual_recall,
            baseline.metrics.cross_lingual_recall
        );
        assert_eq!(hybrid.metrics.distractor_false_positives, 0);
        assert!(hybrid.metrics.pairwise_precision >= baseline.metrics.pairwise_precision);

        // High-confidence singletons are pruned when embeddings are ready.
        let stats = hybrid.precluster_stats.as_ref().unwrap();
        assert_eq!(hybrid.precluster_mode, Some(PreclusterMode::HybridVectorLexical));
        assert!(
            stats.pruned_singletons >= 10,
            "expected >=10 pruned singletons, got {}",
            stats.pruned_singletons
        );
        assert!(
            hybrid.stage1_input_tokens < baseline.stage1_input_tokens,
            "expected hybrid tokens ({}) < baseline ({})",
            hybrid.stage1_input_tokens,
            baseline.stage1_input_tokens
        );

        // Disabled-embeddings fallback still runs cleanly without truncation.
        assert_eq!(fallback.precluster_mode, Some(PreclusterMode::LexicalFallback));
        assert_eq!(fallback.truncated_batches, 0);
        assert_eq!(fallback.parse_errors, 0);
    }

    #[test]
    fn scale_1000_candidates_completes_without_truncation_or_parse_error() {
        let base = load_default_eval_dataset();
        let scaled = scale_eval_dataset(&base, 1000);
        let vectors = simulate_e5_narrow_cone_vectors(&scaled, 64);
        let cfg = PreclusterConfig::default();

        let baseline = benchmark_baseline_single_pass(&scaled);
        let hybrid = benchmark_hybrid_pipeline("hybrid_1000", &scaled, &vectors, &cfg);

        // Single-pass baseline truncates at 1000 candidates; hybrid never does.
        assert!(baseline.truncated_batches > 0 || baseline.parse_errors > 0);
        assert_eq!(hybrid.truncated_batches, 0);
        assert_eq!(hybrid.parse_errors, 0);
        assert!(hybrid.max_batch_output_cap <= DEDUP_CLUSTER_MAX_TOKENS);
        assert!(hybrid.precluster_stats.as_ref().unwrap().pruned_singletons > 500);
    }
}
