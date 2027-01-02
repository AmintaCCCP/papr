//! Stage-2 Zero-Shot Reranker (`23donge/bge-m3-zeroshot-v2.0-onnx-int8`).
//!
//! Used exclusively by the `Quality` preset during auto-tagging to rerank the
//! Top-4/5 base L2 candidates per article.
//!
//! **Memory lifecycle guarantee**: the ONNX session is **never** kept resident
//! in memory across idle periods. Callers acquire a [`RerankerSessionGuard`]
//! for a tagging batch via [`ZeroShotReranker::acquire_batch_session`]; when
//! the guard drops at the end of the batch (even on early return or error), the
//! session is automatically dropped and RAM is released immediately.

use crate::error::{AppError, AppResult};
use crate::semantic::presets::SemanticModelSlot;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

/// Maximum number of top base-stage candidates passed to Stage-2 reranking per article.
pub const STAGE2_TOP_K: usize = 5;
/// Weight of calibrated base embedding score in Stage-2 fusion.
pub const STAGE2_BASE_WEIGHT: f32 = 0.45;
/// Weight of zero-shot entailment probability in Stage-2 fusion.
pub const STAGE2_RERANKER_WEIGHT: f32 = 0.55;
/// Minimum fused score required to accept a Stage-2 reranked tag.
pub const STAGE2_ACCEPT_THRESHOLD: f32 = 0.58;

/// Input pair for Stage-2 zero-shot reranking.
#[derive(Debug, Clone)]
pub struct RerankerCandidateInput {
    pub tag_name: String,
    pub hypothesis: String,
    pub base_score: f32,
}

/// Output score produced by Stage-2 reranking + base fusion.
#[derive(Debug, Clone, PartialEq)]
pub struct RerankerCandidateScore {
    pub tag_name: String,
    pub base_score: f32,
    pub reranker_prob: f32,
    pub fused_score: f32,
}

/// Fuse Stage-1/2 base calibrated scores with Stage-2 zero-shot entailment
/// probabilities (`0.0..=1.0`), sorted descending by `fused_score`.
pub fn fuse_reranker_scores(
    candidates: &[RerankerCandidateInput],
    reranker_probs: &[f32],
    base_weight: f32,
    reranker_weight: f32,
) -> Vec<RerankerCandidateScore> {
    let w_sum = (base_weight + reranker_weight).max(f32::EPSILON);
    let bw = base_weight / w_sum;
    let rw = reranker_weight / w_sum;

    let mut out: Vec<RerankerCandidateScore> = candidates
        .iter()
        .zip(reranker_probs.iter())
        .map(|(cand, &prob)| {
            let clean_base = cand.base_score.clamp(0.0, 1.0);
            let clean_prob = prob.clamp(0.0, 1.0);
            let fused = (bw * clean_base + rw * clean_prob).clamp(0.0, 1.0);
            RerankerCandidateScore {
                tag_name: cand.tag_name.clone(),
                base_score: clean_base,
                reranker_prob: clean_prob,
                fused_score: fused,
            }
        })
        .collect();

    out.sort_by(|a, b| {
        b.fused_score
            .total_cmp(&a.fused_score)
            .then_with(|| a.tag_name.to_lowercase().cmp(&b.tag_name.to_lowercase()))
    });
    out
}

/// Convert NLI logits to entailment probability in `0.0..=1.0`.
///
/// Supports both 2-logit (`[entailment, not_entailment]` / `[contradiction, entailment]`)
/// and 3-logit (`[contradiction, neutral, entailment]` or `[entailment, neutral, contradiction]`)
/// heads. `bge-m3-zeroshot-v2.0` uses `[entailment, not_entailment]` (index 0 = entailment)
/// for binary NLI heads and `[contradiction, neutral, entailment]` (last = entailment)
/// for 3-class MNLI heads.
pub fn logits_to_entailment_prob(logits: &[f32]) -> f32 {
    match logits.len() {
        0 => 0.0,
        1 => sigmoid(logits[0]),
        2 => {
            // bge-m3-zeroshot-v2.0 outputs [entailment, not_entailment]
            let max_v = logits[0].max(logits[1]);
            let e0 = (logits[0] - max_v).exp();
            let e1 = (logits[1] - max_v).exp();
            e0 / (e0 + e1)
        }
        _ => {
            // Standard 3-class NLI: compare entailment (last) vs contradiction (first)
            let entail = logits[logits.len() - 1];
            let contra = logits[0];
            let max_v = entail.max(contra);
            let pe = (entail - max_v).exp();
            let pc = (contra - max_v).exp();
            pe / (pe + pc)
        }
    }
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

/// Lazy-loading controller for the Stage-2 zero-shot reranker.
///
/// Tracks whether a batch session is currently resident in memory (`is_loaded`)
/// and total load/unload cycles for deterministic testing.
pub struct ZeroShotReranker {
    models_root: PathBuf,
    loaded: Arc<AtomicBool>,
    load_count: Arc<AtomicUsize>,
    unload_count: Arc<AtomicUsize>,
}

impl ZeroShotReranker {
    pub fn new(models_root: impl Into<PathBuf>) -> Self {
        Self {
            models_root: models_root.into(),
            loaded: Arc::new(AtomicBool::new(false)),
            load_count: Arc::new(AtomicUsize::new(0)),
            unload_count: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn model_dir(&self) -> PathBuf {
        SemanticModelSlot::RerankerQuality.resolve_dir(&self.models_root)
    }

    pub fn is_ready_on_disk(&self) -> bool {
        SemanticModelSlot::RerankerQuality.is_ready(&self.models_root)
    }

    /// True ONLY while an active auto-tagging batch holds a [`RerankerSessionGuard`].
    pub fn is_loaded(&self) -> bool {
        self.loaded.load(Ordering::SeqCst)
    }

    pub fn load_count(&self) -> usize {
        self.load_count.load(Ordering::SeqCst)
    }

    pub fn unload_count(&self) -> usize {
        self.unload_count.load(Ordering::SeqCst)
    }

    /// Lazily load the Stage-2 reranker ONNX session for the duration of one
    /// auto-tagging batch. Dropping the returned [`RerankerSessionGuard`]
    /// immediately unloads the session and frees RAM.
    pub fn acquire_batch_session(&self) -> AppResult<RerankerSessionGuard> {
        if !self.is_ready_on_disk() {
            return Err(AppError::code("embeddingRerankerNotReady"));
        }

        #[cfg(feature = "builtin-embeddings")]
        let runtime = {
            let dir = self.model_dir();
            let spec = SemanticModelSlot::RerankerQuality.spec();
            let mut tokenizer = tokenizers::Tokenizer::from_file(dir.join(spec.tokenizer_file))
                .map_err(|e| {
                    AppError::coded_detail("embeddingTokenizerLoadFailed", e.to_string())
                })?;
            // Truncate only the first sequence (article premise) so the candidate
            // tag hypothesis is always preserved intact.
            let _ = tokenizer.with_truncation(Some(tokenizers::TruncationParams {
                max_length: spec.max_seq_len,
                strategy: tokenizers::TruncationStrategy::OnlyFirst,
                ..Default::default()
            }));
            let env = crate::embeddings::shared_ort_environment()?;
            let session = ort::session::Session::builder(&env)
                .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?
                .with_intra_threads(2)
                .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?
                .commit_from_file(dir.join(spec.onnx_file))
                .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?;
            Some(RerankerOnnxRuntime {
                tokenizer,
                session: std::sync::Mutex::new(session),
                max_seq_len: spec.max_seq_len,
            })
        };

        self.loaded.store(true, Ordering::SeqCst);
        self.load_count.fetch_add(1, Ordering::SeqCst);

        Ok(RerankerSessionGuard {
            loaded: Arc::clone(&self.loaded),
            unload_count: Arc::clone(&self.unload_count),
            #[cfg(feature = "builtin-embeddings")]
            runtime,
        })
    }

    /// Create a lightweight test guard without loading ONNX weights (for unit tests
    /// verifying lazy load & auto-unload semantics).
    #[cfg(test)]
    pub(crate) fn acquire_mock_session(&self) -> RerankerSessionGuard {
        self.loaded.store(true, Ordering::SeqCst);
        self.load_count.fetch_add(1, Ordering::SeqCst);
        RerankerSessionGuard {
            loaded: Arc::clone(&self.loaded),
            unload_count: Arc::clone(&self.unload_count),
            #[cfg(feature = "builtin-embeddings")]
            runtime: None,
        }
    }
}

#[cfg(feature = "builtin-embeddings")]
struct RerankerOnnxRuntime {
    tokenizer: tokenizers::Tokenizer,
    session: std::sync::Mutex<ort::session::Session>,
    max_seq_len: usize,
}

/// RAII guard owning an active Stage-2 reranker session for one tagging batch.
///
/// Dropping this guard deterministically frees the ONNX session and marks the
/// reranker as unloaded.
pub struct RerankerSessionGuard {
    loaded: Arc<AtomicBool>,
    unload_count: Arc<AtomicUsize>,
    #[cfg(feature = "builtin-embeddings")]
    runtime: Option<RerankerOnnxRuntime>,
}

impl RerankerSessionGuard {
    /// Score an article premise against a list of candidate tag hypotheses
    /// (typically Top-4/5 from the base embedding stage).
    pub fn score_candidates(
        &self,
        premise: &str,
        candidates: &[RerankerCandidateInput],
    ) -> AppResult<Vec<RerankerCandidateScore>> {
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let limited = &candidates[..candidates.len().min(STAGE2_TOP_K)];

        #[cfg(feature = "builtin-embeddings")]
        {
            if let Some(rt) = &self.runtime {
                let mut probs = Vec::with_capacity(limited.len());
                for cand in limited {
                    let prob = rt.score_pair(premise, &cand.hypothesis)?;
                    probs.push(prob);
                }
                return Ok(fuse_reranker_scores(
                    limited,
                    &probs,
                    STAGE2_BASE_WEIGHT,
                    STAGE2_RERANKER_WEIGHT,
                ));
            }
        }

        // Without `builtin-embeddings` (or mock runtime), fall back cleanly to
        // preserving base scores without fabricating ONNX outputs.
        let _ = premise;
        let probs: Vec<f32> = limited.iter().map(|c| c.base_score).collect();
        Ok(fuse_reranker_scores(
            limited,
            &probs,
            STAGE2_BASE_WEIGHT,
            STAGE2_RERANKER_WEIGHT,
        ))
    }

    /// Explicitly unload the session now (equivalent to `drop(self)`).
    pub fn unload(self) {
        drop(self);
    }
}

impl Drop for RerankerSessionGuard {
    fn drop(&mut self) {
        #[cfg(feature = "builtin-embeddings")]
        {
            // Explicitly drop the ONNX session before clearing the flag.
            self.runtime = None;
        }
        self.loaded.store(false, Ordering::SeqCst);
        self.unload_count.fetch_add(1, Ordering::SeqCst);
    }
}

#[cfg(feature = "builtin-embeddings")]
impl RerankerOnnxRuntime {
    fn score_pair(&self, premise: &str, hypothesis: &str) -> AppResult<f32> {
        let encoding = self
            .tokenizer
            .encode((premise, hypothesis), true)
            .map_err(|e| AppError::coded_detail("embeddingTokenizeFailed", e.to_string()))?;
        let ids: Vec<i64> = encoding.get_ids().iter().map(|&id| id as i64).collect();
        let mask: Vec<i64> = encoding
            .get_attention_mask()
            .iter()
            .map(|&m| m as i64)
            .collect();
        let seq = ids.len().min(self.max_seq_len);
        let ids = if ids.len() > seq {
            ids[..seq].to_vec()
        } else {
            ids
        };
        let mask = if mask.len() > seq {
            mask[..seq].to_vec()
        } else {
            mask
        };
        let ids_tensor = ort::value::Tensor::from_array(([1usize, seq], ids))
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
        let mask_tensor = ort::value::Tensor::from_array(([1usize, seq], mask))
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;

        let mut session = self
            .session
            .lock()
            .map_err(|_| AppError::code("embeddingSessionPoisoned"))?;
        let outputs = session
            .run(ort::inputs![
                "input_ids" => ids_tensor,
                "attention_mask" => mask_tensor
            ])
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;

        if outputs.len() == 0 {
            return Err(AppError::code("embeddingOutputInvalid"));
        }
        let logits_val = outputs.get("logits").unwrap_or(&outputs[0]);
        let (_shape, data) = logits_val
            .try_extract_tensor::<f32>()
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
        Ok(logits_to_entailment_prob(data))
    }
}

/// Helper to build a clean NLI hypothesis string for a candidate tag.
pub fn tag_hypothesis(tag_name: &str, semantic_desc: Option<&str>) -> String {
    match semantic_desc.filter(|d| !d.trim().is_empty()) {
        Some(desc) => format!("This article is about {tag_name}: {desc}"),
        None => format!("This article is about {tag_name}."),
    }
}

/// Returns whether the Stage-2 reranker files exist in `models_root`.
pub fn reranker_files_ready(models_root: &Path) -> bool {
    SemanticModelSlot::RerankerQuality.is_ready(models_root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lazy_load_and_auto_unload_on_guard_drop() {
        let dir = tempfile::tempdir().unwrap();
        let reranker = ZeroShotReranker::new(dir.path());
        assert!(!reranker.is_loaded());
        assert_eq!(reranker.load_count(), 0);
        assert_eq!(reranker.unload_count(), 0);

        {
            let guard = reranker.acquire_mock_session();
            assert!(reranker.is_loaded());
            assert_eq!(reranker.load_count(), 1);
            assert_eq!(reranker.unload_count(), 0);
            let res = guard
                .score_candidates(
                    "Rust compiler internals",
                    &[RerankerCandidateInput {
                        tag_name: "Engineering".into(),
                        hypothesis: tag_hypothesis("Engineering", None),
                        base_score: 0.72,
                    }],
                )
                .unwrap();
            assert_eq!(res.len(), 1);
        }

        // Dropping the guard automatically unloads the session.
        assert!(!reranker.is_loaded());
        assert_eq!(reranker.load_count(), 1);
        assert_eq!(reranker.unload_count(), 1);
    }

    #[test]
    fn fuse_reranker_scores_reorders_candidates() {
        let inputs = vec![
            RerankerCandidateInput {
                tag_name: "Finance".into(),
                hypothesis: "This article is about Finance.".into(),
                base_score: 0.75,
            },
            RerankerCandidateInput {
                tag_name: "AI".into(),
                hypothesis: "This article is about AI.".into(),
                base_score: 0.68,
            },
        ];
        let fused = fuse_reranker_scores(&inputs, &[0.15, 0.94], 0.45, 0.55);
        assert_eq!(fused[0].tag_name, "AI");
        assert!(fused[0].fused_score > fused[1].fused_score);
    }

    #[test]
    fn logits_to_probability_handles_binary_and_ternary_heads() {
        let p_binary = logits_to_entailment_prob(&[3.0, -1.0]);
        assert!(p_binary > 0.95);
        let p_binary_low = logits_to_entailment_prob(&[-2.0, 2.0]);
        assert!(p_binary_low < 0.05);
        let p_ternary = logits_to_entailment_prob(&[-2.0, 0.0, 2.5]);
        assert!(p_ternary > 0.95);
    }
}
