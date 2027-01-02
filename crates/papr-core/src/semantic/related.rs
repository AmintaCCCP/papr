//! Related-articles ranking upgrade:
//!
//! 1. **Vector Centering (Anisotropy Removal)**: Subtracts the corpus mean
//!    vector and re-L2-normalizes to eliminate narrow-cone bias.
//! 2. **Hard Quality Gate ("Better None Than Bad")**: Drops candidates below
//!    calibrated raw and centered cosine thresholds.
//! 3. **MMR (`λ = 0.80`) Diversity Re-ranking**: Iteratively selects the
//!    candidate maximizing `λ * sim(target, c) - (1 - λ) * max_{s in S} sim(c, s)`
//!    while respecting the per-feed cap.

use crate::embeddings::{dot_product, l2_normalize};
use std::collections::HashMap;

/// Default MMR trade-off parameter (0.80 relevance, 0.20 diversity).
pub const RELATED_MMR_LAMBDA: f32 = 0.80;

/// Configuration for centered-cosine + MMR related-articles selection.
#[derive(Debug, Clone, Copy)]
pub struct RelatedMmrConfig {
    /// MMR relevance/diversity trade-off (`0.0..=1.0`, default `0.80`).
    pub lambda: f32,
    /// Hard raw cosine floor ("better none than bad").
    pub min_raw_cosine: f32,
    /// Hard centered cosine floor (active when corpus >= 6 vectors).
    pub min_centered_cosine: f32,
    /// Maximum recommendations from any single feed.
    pub max_per_feed: usize,
}

impl Default for RelatedMmrConfig {
    fn default() -> Self {
        Self {
            lambda: RELATED_MMR_LAMBDA,
            min_raw_cosine: 0.48,
            min_centered_cosine: 0.30,
            max_per_feed: 2,
        }
    }
}

/// Candidate item passed into [`rank_related_mmr`].
#[derive(Debug, Clone)]
pub struct RelatedCandidate {
    pub id: i64,
    pub feed_id: i64,
    pub raw_similarity: f32,
    pub centered_vector: Vec<f32>,
}

/// Compute the mean vector of a non-empty slice of equal-dimension vectors and
/// return mean-centered, L2-normalized copies.
pub fn center_vectors(vectors: &[&[f32]]) -> (Vec<f32>, Vec<Vec<f32>>) {
    let Some(first) = vectors.first() else {
        return (Vec::new(), Vec::new());
    };
    let dim = first.len();
    if dim == 0 {
        return (Vec::new(), Vec::new());
    }
    let mut mean = vec![0.0f32; dim];
    let mut count = 0usize;
    for v in vectors {
        if v.len() != dim {
            continue;
        }
        for (m, &x) in mean.iter_mut().zip(*v) {
            *m += x;
        }
        count += 1;
    }
    if count > 0 {
        let inv = 1.0 / (count as f32);
        for m in &mut mean {
            *m *= inv;
        }
    }

    let centered = vectors
        .iter()
        .map(|v| center_single(v, &mean))
        .collect::<Vec<_>>();
    (mean, centered)
}

/// Subtract `mean` from `vec` and L2-normalize. Falls back to normalized `vec`
/// if subtraction collapses to near-zero.
pub fn center_single(vec: &[f32], mean: &[f32]) -> Vec<f32> {
    if vec.len() != mean.len() || vec.is_empty() {
        let mut out = vec.to_vec();
        l2_normalize(&mut out);
        return out;
    }
    let mut out: Vec<f32> = vec.iter().zip(mean).map(|(x, m)| x - m).collect();
    let norm_sq: f32 = out.iter().map(|x| x * x).sum();
    if norm_sq <= 1e-10 {
        out = vec.to_vec();
    }
    l2_normalize(&mut out);
    out
}

/// Select up to `limit` related articles using Maximal Marginal Relevance (MMR)
/// over centered vectors with hard quality gates and per-feed caps.
///
/// Returns `(article_id, display_similarity)` pairs in selected order.
pub fn rank_related_mmr(
    target_centered: &[f32],
    candidates: &[RelatedCandidate],
    limit: usize,
    cfg: &RelatedMmrConfig,
    use_centered_gate: bool,
) -> Vec<(i64, f32)> {
    if limit == 0 || target_centered.is_empty() || candidates.is_empty() {
        return Vec::new();
    }
    let lambda = cfg.lambda.clamp(0.0, 1.0);

    // Pre-filter with hard quality gates ("better none than bad").
    let mut pool: Vec<(usize, f32)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(idx, c)| {
            if c.raw_similarity.is_nan() || c.raw_similarity < cfg.min_raw_cosine {
                return None;
            }
            let c_sim = dot_product(target_centered, &c.centered_vector);
            if c_sim.is_nan() {
                return None;
            }
            if use_centered_gate && c_sim < cfg.min_centered_cosine {
                return None;
            }
            let rel = if use_centered_gate {
                0.5 * c.raw_similarity + 0.5 * c_sim.max(0.0)
            } else {
                c.raw_similarity
            };
            Some((idx, rel))
        })
        .collect();

    let mut selected: Vec<(i64, f32, &[f32])> = Vec::with_capacity(limit);
    let mut per_feed: HashMap<i64, usize> = HashMap::new();

    while selected.len() < limit && !pool.is_empty() {
        let mut best_pos: Option<usize> = None;
        let mut best_mmr = f32::NEG_INFINITY;

        for (pos, &(cand_idx, rel)) in pool.iter().enumerate() {
            let cand = &candidates[cand_idx];
            let feed_count = per_feed.get(&cand.feed_id).copied().unwrap_or(0);
            if feed_count >= cfg.max_per_feed {
                continue;
            }
            let max_redundancy = selected
                .iter()
                .map(|(_, _, sel_vec)| dot_product(&cand.centered_vector, sel_vec).max(0.0))
                .reduce(f32::max)
                .unwrap_or(0.0);
            let mmr = lambda * rel - (1.0 - lambda) * max_redundancy;
            let better = match best_pos {
                None => true,
                Some(prev_pos) => {
                    let prev_id = candidates[pool[prev_pos].0].id;
                    mmr > best_mmr + 1e-6 || ((mmr - best_mmr).abs() <= 1e-6 && cand.id < prev_id)
                }
            };
            if better {
                best_mmr = mmr;
                best_pos = Some(pos);
            }
        }

        let Some(pos) = best_pos else {
            break;
        };
        let (cand_idx, _) = pool.swap_remove(pos);
        let cand = &candidates[cand_idx];
        *per_feed.entry(cand.feed_id).or_insert(0) += 1;
        selected.push((cand.id, cand.raw_similarity, &cand.centered_vector));
    }

    selected.into_iter().map(|(id, sim, _)| (id, sim)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mmr_prefers_diverse_second_article_over_near_duplicate() {
        let target = vec![1.0, 0.0, 0.0];
        let candidates = vec![
            RelatedCandidate {
                id: 1,
                feed_id: 10,
                raw_similarity: 0.90,
                centered_vector: vec![0.95, 0.31, 0.0],
            },
            // Near-duplicate of id=1
            RelatedCandidate {
                id: 2,
                feed_id: 11,
                raw_similarity: 0.89,
                centered_vector: vec![0.94, 0.34, 0.0],
            },
            // Equally relevant but orthogonal secondary angle
            RelatedCandidate {
                id: 3,
                feed_id: 12,
                raw_similarity: 0.87,
                centered_vector: vec![0.88, 0.0, 0.47],
            },
        ];
        let cfg = RelatedMmrConfig {
            lambda: 0.80,
            min_raw_cosine: 0.48,
            min_centered_cosine: 0.30,
            max_per_feed: 2,
        };
        let ranked = rank_related_mmr(&target, &candidates, 2, &cfg, true);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].0, 1);
        assert_eq!(ranked[1].0, 3);
    }

    #[test]
    fn hard_quality_gate_returns_empty_when_all_candidates_weak() {
        let target = vec![1.0, 0.0];
        let candidates = vec![RelatedCandidate {
            id: 1,
            feed_id: 10,
            raw_similarity: 0.35,
            centered_vector: vec![0.20, 0.98],
        }];
        let ranked = rank_related_mmr(&target, &candidates, 5, &RelatedMmrConfig::default(), true);
        assert!(ranked.is_empty());
    }
}
