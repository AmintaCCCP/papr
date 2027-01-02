//! Same-feed boilerplate fingerprinting and section-weighted article pooling.
//!
//! * **Boilerplate Fingerprinting**: Identifies high-frequency repeated header,
//!   footer, newsletter disclaimer, or CTA blocks across articles from the same
//!   feed and strips them before embedding so same-feed articles do not falsely
//!   cluster together.
//! * **Section-Weighted Pooling (`Title×3 + Lead×2 + Body×1`)**: Splits each
//!   cleaned article into Title, Lead, and Body segments and pools their vectors
//!   with weights `3.0 : 2.0 : 1.0` (L2-normalized).

use crate::embeddings::l2_normalize;
use std::collections::{HashMap, HashSet};

/// Minimum number of articles in a feed sample before boilerplate detection runs.
const MIN_FEED_SAMPLE: usize = 3;
/// Fraction of sampled articles in a feed that must contain a block for it to
/// be classified as boilerplate (40%).
const BOILERPLATE_DOC_FREQ_RATIO: f32 = 0.40;
/// Minimum normalized character length of a candidate boilerplate block.
const MIN_BLOCK_CHARS: usize = 18;
/// Lead segment length in characters (first paragraph/intro).
const LEAD_CHARS: usize = 320;
/// Body segment length in characters after the lead.
const BODY_CHARS: usize = 900;

/// Segment weights: `Title×3 + Lead×2 + Body×1`.
pub const WEIGHT_TITLE: f32 = 3.0;
pub const WEIGHT_LEAD: f32 = 2.0;
pub const WEIGHT_BODY: f32 = 1.0;

/// Split text into normalized paragraph/sentence blocks for boilerplate matching.
fn split_blocks(text: &str) -> Vec<&str> {
    text.split(['\n', '\r'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

/// Normalize a block for frequency fingerprinting (lowercase, collapse whitespace).
fn normalize_block(block: &str) -> String {
    block
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Per-feed set of normalized boilerplate block fingerprints.
#[derive(Debug, Clone, Default)]
pub struct FeedBoilerplateFilter {
    fingerprints: HashSet<String>,
}

impl FeedBoilerplateFilter {
    pub fn from_feed_bodies<S: AsRef<str>>(bodies: &[S]) -> Self {
        Self {
            fingerprints: extract_boilerplate_fingerprints(bodies),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.fingerprints.is_empty()
    }

    pub fn len(&self) -> usize {
        self.fingerprints.len()
    }

    pub fn strip(&self, body: &str) -> String {
        strip_boilerplate(body, &self.fingerprints)
    }
}

/// Extract normalized blocks that repeat in `>= 40%` (and at least 3) of a
/// feed's articles.
pub fn extract_boilerplate_fingerprints<S: AsRef<str>>(bodies: &[S]) -> HashSet<String> {
    let total = bodies.len();
    if total < MIN_FEED_SAMPLE {
        return HashSet::new();
    }
    let min_docs = ((total as f32 * BOILERPLATE_DOC_FREQ_RATIO).ceil() as usize).max(3);
    let mut doc_freq: HashMap<String, usize> = HashMap::new();

    for body in bodies {
        let mut seen_in_doc: HashSet<String> = HashSet::new();
        for block in split_blocks(body.as_ref()) {
            let norm = normalize_block(block);
            if norm.chars().count() < MIN_BLOCK_CHARS {
                continue;
            }
            if seen_in_doc.insert(norm.clone()) {
                *doc_freq.entry(norm).or_insert(0) += 1;
            }
        }
    }

    doc_freq
        .into_iter()
        .filter_map(|(fp, count)| (count >= min_docs).then_some(fp))
        .collect()
}

/// Strip any block matching `fingerprints` from `body`.
pub fn strip_boilerplate(body: &str, fingerprints: &HashSet<String>) -> String {
    if fingerprints.is_empty() {
        return body.trim().to_string();
    }
    let kept: Vec<&str> = split_blocks(body)
        .into_iter()
        .filter(|block| {
            let norm = normalize_block(block);
            !fingerprints.contains(&norm)
        })
        .collect();
    kept.join("\n")
}

/// Structured sections extracted from an article for weighted pooling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WeightedArticleSections {
    pub title: String,
    pub lead: String,
    pub body: String,
}

/// Build cleaned Title / Lead / Body sections from an article.
pub fn build_weighted_sections(title: &str, cleaned_body: &str) -> WeightedArticleSections {
    let clean_title = title.trim().to_string();
    let trimmed_body = cleaned_body.trim();
    let chars: Vec<char> = trimmed_body.chars().collect();
    let lead_end = chars.len().min(LEAD_CHARS);
    let body_end = chars.len().min(LEAD_CHARS + BODY_CHARS);
    let lead: String = chars[..lead_end].iter().collect();
    let body: String = if body_end > lead_end {
        chars[lead_end..body_end].iter().collect()
    } else {
        String::new()
    };
    WeightedArticleSections {
        title: clean_title,
        lead: lead.trim().to_string(),
        body: body.trim().to_string(),
    }
}

/// Pool Title, Lead, and Body embeddings using `Title×3 + Lead×2 + Body×1`
/// weighting and L2-normalize the result.
///
/// Missing/empty segments are omitted gracefully so title-only or short-summary
/// articles still produce a valid unit vector.
pub fn pool_weighted_vectors(
    title_vec: Option<&[f32]>,
    lead_vec: Option<&[f32]>,
    body_vec: Option<&[f32]>,
) -> Option<Vec<f32>> {
    let segments: [(Option<&[f32]>, f32); 3] = [
        (title_vec, WEIGHT_TITLE),
        (lead_vec, WEIGHT_LEAD),
        (body_vec, WEIGHT_BODY),
    ];
    let dim = segments
        .iter()
        .filter_map(|(v, _)| *v)
        .find(|v| !v.is_empty())?
        .len();

    let mut acc = vec![0.0f32; dim];
    let mut weight_sum = 0.0f32;
    for (vec_opt, weight) in segments {
        let Some(v) = vec_opt else { continue };
        if v.len() != dim {
            continue;
        }
        let mut unit = v.to_vec();
        l2_normalize(&mut unit);
        for (dst, src) in acc.iter_mut().zip(&unit) {
            *dst += src * weight;
        }
        weight_sum += weight;
    }
    if weight_sum <= f32::EPSILON {
        return None;
    }
    for val in &mut acc {
        *val /= weight_sum;
    }
    l2_normalize(&mut acc);
    Some(acc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boilerplate_fingerprinting_strips_repeated_feed_footer() {
        let footer =
            "Subscribe to our weekly newsletter for more updates and sponsorship inquiries.";
        let bodies = vec![
            format!("Rust 1.90 ships faster compilation.\n{footer}"),
            format!("SQLite WAL tuning guide for desktop apps.\n{footer}"),
            format!("WebAssembly component model milestone.\n{footer}"),
            format!("Linux kernel scheduler improvements.\n{footer}"),
        ];
        let filter = FeedBoilerplateFilter::from_feed_bodies(&bodies);
        assert_eq!(filter.len(), 1);
        let cleaned = filter.strip(&bodies[0]);
        assert!(cleaned.contains("Rust 1.90"));
        assert!(!cleaned.contains("sponsorship inquiries"));
    }

    #[test]
    fn weighted_pooling_prioritizes_title_over_lead_and_body() {
        let title_v = vec![1.0, 0.0, 0.0];
        let lead_v = vec![0.0, 1.0, 0.0];
        let body_v = vec![0.0, 0.0, 1.0];
        let pooled = pool_weighted_vectors(Some(&title_v), Some(&lead_v), Some(&body_v)).unwrap();
        assert!(pooled[0] > pooled[1]);
        assert!(pooled[1] > pooled[2]);
        let norm: f32 = pooled.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
    }
}
