//! Score calibration, bilingual multi-prototype averaging, and per-model-family
//! threshold profiles.
//!
//! * **Multi-prototype averaging**: Each canonical tag is represented by the
//!   L2-normalized centroid of multiple bilingual prototype embeddings (English
//!   name/description, Chinese name/description, aliases).
//! * **Row-Z / Col-Z calibration**: Removes both per-article baseline drift
//!   (Row-Z across tags for one article) and hub-tag bias (Col-Z across a batch
//!   of articles for one tag), plus margin & negative-sample filtering.

use crate::embeddings::{dot_product, l2_normalize};
use crate::semantic::presets::{BALANCED_MODEL_ID, LEGACY_E5_MODEL_ID, SPEED_MODEL_ID};

/// Compute the L2-normalized centroid of one or more prototype vectors.
/// Ignores empty vectors or vectors whose dimension differs from the first
/// non-empty vector.
pub fn average_normalized_prototypes(vectors: &[Vec<f32>]) -> Option<Vec<f32>> {
    let dim = vectors.iter().find(|v| !v.is_empty())?.len();
    let mut sum = vec![0.0f32; dim];
    let mut count = 0usize;
    for v in vectors {
        if v.len() != dim {
            continue;
        }
        let mut unit = v.clone();
        l2_normalize(&mut unit);
        for (dst, src) in sum.iter_mut().zip(&unit) {
            *dst += src;
        }
        count += 1;
    }
    if count == 0 {
        return None;
    }
    let inv = 1.0 / (count as f32);
    for val in &mut sum {
        *val *= inv;
    }
    l2_normalize(&mut sum);
    Some(sum)
}

/// Minimum batch size before Col-Z (cross-article hub suppression) is applied.
/// Small single-feed batches (e.g. 4–5 articles on the same topic) otherwise
/// have artificially high column means that suppress legitimate matches.
const COL_Z_MIN_BATCH: usize = 8;

/// Configuration for Row-Z / Col-Z auto-tagging calibration.
#[derive(Debug, Clone, Copy)]
pub struct CalibrationConfig {
    /// Minimum raw cosine similarity floor.
    pub raw_min: f32,
    /// Minimum Row-Z (how far above this article's mean across all tags).
    pub row_z_min: f32,
    /// Minimum Col-Z (when batch >= 8, how far above this tag's mean across articles).
    pub col_z_min: f32,
    /// Minimum margin above the article's median tag similarity.
    pub min_margin: f32,
    /// If negative/generic prototypes are supplied, candidate must beat max negative
    /// similarity by at least this margin.
    pub negative_margin: f32,
}

impl Default for CalibrationConfig {
    fn default() -> Self {
        Self {
            raw_min: 0.42,
            row_z_min: 0.90,
            col_z_min: 0.65,
            min_margin: 0.04,
            negative_margin: 0.03,
        }
    }
}

/// Calibrated score for one `(article, tag)` pair.
#[derive(Debug, Clone, PartialEq)]
pub struct CalibratedTagScore {
    pub tag_index: usize,
    pub raw_cosine: f32,
    pub row_z: f32,
    pub col_z: Option<f32>,
    pub margin: f32,
    pub calibrated_score: f32,
    pub passed: bool,
}

fn mean_and_std(values: &[f32]) -> (f32, f32) {
    if values.is_empty() {
        return (0.0, 0.0);
    }
    let n = values.len() as f32;
    let mean = values.iter().copied().sum::<f32>() / n;
    let var = values
        .iter()
        .map(|&v| {
            let d = v - mean;
            d * d
        })
        .sum::<f32>()
        / n;
    (mean, var.sqrt())
}

fn median(values: &[f32]) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        (sorted[mid - 1] + sorted[mid]) * 0.5
    }
}

/// Calibrate a matrix of `(article_idx, tag_idx)` cosine similarities using
/// Row-Z (per-article), Col-Z (per-tag across the batch when `num_articles >= 4`),
/// median margin, and optional negative-sample ceiling per article.
///
/// Returns one `Vec<CalibratedTagScore>` per article, sorted descending by
/// `calibrated_score`.
pub fn calibrate_tag_scores(
    article_vectors: &[&[f32]],
    tag_vectors: &[&[f32]],
    negative_vectors: &[&[f32]],
    cfg: &CalibrationConfig,
) -> Vec<Vec<CalibratedTagScore>> {
    let n_articles = article_vectors.len();
    let n_tags = tag_vectors.len();
    if n_articles == 0 || n_tags == 0 {
        return vec![Vec::new(); n_articles];
    }

    // Raw similarity matrix: raw[a][t]
    let mut raw: Vec<Vec<f32>> = vec![vec![0.0; n_tags]; n_articles];
    for (a, av) in article_vectors.iter().enumerate() {
        for (t, tv) in tag_vectors.iter().enumerate() {
            raw[a][t] = dot_product(av, tv);
        }
    }

    // Per-article max negative similarity (if negative prototypes provided)
    let neg_ceilings: Vec<Option<f32>> = article_vectors
        .iter()
        .map(|av| {
            if negative_vectors.is_empty() {
                None
            } else {
                negative_vectors
                    .iter()
                    .map(|nv| dot_product(av, nv))
                    .reduce(f32::max)
            }
        })
        .collect();

    // Column statistics across articles (enabled only when batch is large enough
    // that a single homogeneous feed fetch won't collapse the column variance).
    let col_stats: Option<Vec<(f32, f32)>> = if n_articles >= COL_Z_MIN_BATCH {
        let stats: Vec<(f32, f32)> = (0..n_tags)
            .map(|t| {
                let col: Vec<f32> = raw.iter().map(|row| row[t]).collect();
                mean_and_std(&col)
            })
            .collect();
        Some(stats)
    } else {
        None
    };

    let mut result = Vec::with_capacity(n_articles);
    for a in 0..n_articles {
        let row = &raw[a];
        let (row_mean, row_std) = mean_and_std(row);
        let row_med = median(row);
        let neg_floor = neg_ceilings[a].map(|neg| neg + cfg.negative_margin);

        let mut scored = Vec::with_capacity(n_tags);
        for (t, &sim) in row.iter().enumerate() {
            let row_z = if row_std > 1e-5 {
                (sim - row_mean) / row_std
            } else {
                0.0
            };
            let col_z = col_stats.as_ref().map(|cs| {
                let (cm, cstd) = cs[t];
                if cstd > 1e-5 {
                    (sim - cm) / cstd
                } else {
                    0.0
                }
            });
            let margin = sim - row_med;

            // Combine raw cosine with normalized Z-score lift into [0, 1]
            let z_combined = match col_z {
                Some(cz) => 0.55 * row_z + 0.45 * cz,
                None => row_z,
            };
            let z_prob = 1.0 / (1.0 + (-0.8 * (z_combined - 0.8)).exp());
            let calibrated_score = (0.60 * sim.clamp(0.0, 1.0) + 0.40 * z_prob).clamp(0.0, 1.0);

            let passes_raw = sim >= cfg.raw_min;
            let passes_row = n_tags < 3 || (row_z >= cfg.row_z_min && margin >= cfg.min_margin);
            // High-confidence safety exemption: if an article has both strong raw
            // similarity and strong Row-Z separation, don't let Col-Z suppress it
            // in homogeneous batches where many articles genuinely share the topic.
            let strong_row_exempt =
                sim >= (cfg.raw_min + 0.15).min(0.85) && row_z >= cfg.row_z_min + 0.50;
            let passes_col = col_z.is_none_or(|cz| cz >= cfg.col_z_min || strong_row_exempt);
            let passes_neg = neg_floor.is_none_or(|nf| sim >= nf);

            scored.push(CalibratedTagScore {
                tag_index: t,
                raw_cosine: sim,
                row_z,
                col_z,
                margin,
                calibrated_score,
                passed: passes_raw && passes_row && passes_col && passes_neg,
            });
        }

        scored.sort_by(|x, y| {
            y.calibrated_score
                .total_cmp(&x.calibrated_score)
                .then_with(|| y.raw_cosine.total_cmp(&x.raw_cosine))
        });
        result.push(scored);
    }

    result
}

/// Model-family calibrated thresholds across search, related articles, and AI dedup.
#[derive(Debug, Clone, Copy)]
pub struct ModelThresholdProfile {
    pub hybrid_vector_min: f32,
    pub semantic_vector_min: f32,
    pub related_raw_min: f32,
    pub related_centered_min: f32,
    pub dedup_vector_z: f32,
    pub dedup_corroborated_z: f32,
    pub dedup_min_centered_cosine: f32,
    pub dedup_raw_safety_net: f32,
    pub auto_tag_raw_min: f32,
}

impl ModelThresholdProfile {
    /// Return calibrated thresholds tuned for the vector geometry of `model_id`.
    ///
    /// * `EmbeddingGemma-300M` (768d) has much stronger isotropy than E5-small
    ///   so unrelated articles sit near 0.20–0.40 while same-event articles sit
    ///   above 0.72–0.86.
    /// * `MiniLM-L12-v2` (384d) has moderate cone spread (same-event ~0.78–0.88).
    /// * Legacy `multilingual-e5-small` (384d) sits in a narrow cone (0.72–0.95).
    pub fn for_model_id(model_id: &str) -> Self {
        if model_id == BALANCED_MODEL_ID || model_id.contains("embeddinggemma") {
            Self {
                hybrid_vector_min: 0.36,
                semantic_vector_min: 0.42,
                related_raw_min: 0.48,
                related_centered_min: 0.32,
                dedup_vector_z: 2.00,
                dedup_corroborated_z: 1.40,
                dedup_min_centered_cosine: 0.30,
                dedup_raw_safety_net: 0.86,
                auto_tag_raw_min: 0.40,
            }
        } else if model_id == SPEED_MODEL_ID || model_id.contains("minilm") {
            Self {
                hybrid_vector_min: 0.38,
                semantic_vector_min: 0.45,
                related_raw_min: 0.52,
                related_centered_min: 0.30,
                dedup_vector_z: 2.05,
                dedup_corroborated_z: 1.45,
                dedup_min_centered_cosine: 0.28,
                dedup_raw_safety_net: 0.88,
                auto_tag_raw_min: 0.42,
            }
        } else if model_id == LEGACY_E5_MODEL_ID || model_id.contains("e5") {
            Self {
                hybrid_vector_min: 0.45,
                semantic_vector_min: 0.52,
                related_raw_min: 0.62,
                related_centered_min: 0.26,
                dedup_vector_z: 2.05,
                dedup_corroborated_z: 1.45,
                dedup_min_centered_cosine: 0.24,
                dedup_raw_safety_net: 0.945,
                auto_tag_raw_min: 0.72,
            }
        } else {
            // Ollama / custom models: balanced defaults
            Self {
                hybrid_vector_min: 0.42,
                semantic_vector_min: 0.48,
                related_raw_min: 0.55,
                related_centered_min: 0.26,
                dedup_vector_z: 2.05,
                dedup_corroborated_z: 1.45,
                dedup_min_centered_cosine: 0.24,
                dedup_raw_safety_net: 0.91,
                auto_tag_raw_min: 0.55,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn average_normalized_prototypes_produces_unit_centroid() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![0.0, 1.0, 0.0];
        let avg = average_normalized_prototypes(&[a, b]).unwrap();
        let norm: f32 = avg.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
        assert!((avg[0] - avg[1]).abs() < 1e-5);
        assert!(avg[2].abs() < 1e-5);
    }

    #[test]
    fn row_col_z_calibration_filters_hub_and_negative_noise() {
        // 4 articles, 3 tags: tag 0 is specific to article 0, tag 1 is a generic hub
        let a0 = vec![0.95, 0.30, 0.0];
        let a1 = vec![0.05, 0.95, 0.30];
        let a2 = vec![0.05, 0.30, 0.95];
        let a3 = vec![0.10, 0.60, 0.79];
        let t0 = vec![1.0, 0.0, 0.0];
        let t1 = vec![0.0, 1.0, 0.0];
        let t2 = vec![0.0, 0.0, 1.0];

        let cfg = CalibrationConfig {
            raw_min: 0.40,
            row_z_min: 0.80,
            col_z_min: 0.50,
            min_margin: 0.05,
            negative_margin: 0.03,
        };
        let res = calibrate_tag_scores(&[&a0, &a1, &a2, &a3], &[&t0, &t1, &t2], &[], &cfg);
        assert_eq!(res[0][0].tag_index, 0);
        assert!(res[0][0].passed);
        assert_eq!(res[1][0].tag_index, 1);
        assert!(res[1][0].passed);
        assert_eq!(res[2][0].tag_index, 2);
        assert!(res[2][0].passed);
    }

    #[test]
    fn small_homogeneous_batch_is_not_overkilled_by_col_z() {
        // 5 articles from a single AI-focused feed: all strongly match tag 0.
        let a = [0.92f32, 0.20, 0.15, 0.10];
        let articles = [&a[..], &a[..], &a[..], &a[..], &a[..]];
        let t0 = [1.0f32, 0.0, 0.0, 0.0];
        let t1 = [0.0f32, 1.0, 0.0, 0.0];
        let t2 = [0.0f32, 0.0, 1.0, 0.0];
        let t3 = [0.0f32, 0.0, 0.0, 1.0];
        let cfg = CalibrationConfig::default();
        let res = calibrate_tag_scores(&articles, &[&t0[..], &t1[..], &t2[..], &t3[..]], &[], &cfg);
        assert_eq!(res.len(), 5);
        for row in &res {
            assert_eq!(row[0].tag_index, 0);
            assert!(
                row[0].passed,
                "homogeneous small batch must not be suppressed by Col-Z"
            );
        }
    }

    #[test]
    fn model_threshold_profiles_differentiate_gemma_minilm_and_e5() {
        let gemma = ModelThresholdProfile::for_model_id(BALANCED_MODEL_ID);
        let minilm = ModelThresholdProfile::for_model_id(SPEED_MODEL_ID);
        let e5 = ModelThresholdProfile::for_model_id(LEGACY_E5_MODEL_ID);
        assert!(gemma.dedup_raw_safety_net < minilm.dedup_raw_safety_net);
        assert!(minilm.dedup_raw_safety_net < e5.dedup_raw_safety_net);
    }
}
