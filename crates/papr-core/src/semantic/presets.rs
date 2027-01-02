//! Three-tier local semantic preset definitions and on-demand model catalog.
//!
//! Models are **never** bundled into the application installer. Each model slot
//! is downloaded on demand into its own subdirectory under `app_data_dir/models/`
//! and isolated by `model_id` and vector dimension in `article_embeddings`.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Stable `model_id` for the Speed preset (`paraphrase-multilingual-MiniLM-L12-v2` INT8, 384d).
pub const SPEED_MODEL_ID: &str = "builtin:paraphrase-multilingual-minilm-l12-v2-q8";
pub const SPEED_MODEL_DIM: usize = 384;

/// Stable `model_id` for the Balanced & Quality base (`EmbeddingGemma-300M` Q4, 768d).
pub const BALANCED_MODEL_ID: &str = "builtin:embeddinggemma-300m-q4";
pub const BALANCED_MODEL_DIM: usize = 768;

/// Stable identifier for the Quality preset's Stage-2 zero-shot reranker.
/// Never stored in `article_embeddings` — loaded lazily per auto-tag batch and
/// unloaded immediately afterwards.
pub const QUALITY_RERANKER_ID: &str = "reranker:bge-m3-zeroshot-v2-int8";

/// Legacy `multilingual-e5-small` INT8 identifier kept for clean migration and
/// cache cleanup.
pub const LEGACY_E5_MODEL_ID: &str = "builtin:multilingual-e5-small-q8";

/// Three user-facing local semantic presets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SemanticPreset {
    /// `paraphrase-multilingual-MiniLM-L12-v2` INT8 (~113 MB, Apache-2.0, 384d).
    Speed,
    /// `EmbeddingGemma-300M` Q4 (~189 MB, Gemma Terms of Use, 768d). Default.
    #[default]
    Balanced,
    /// Base `EmbeddingGemma-300M` Q4 (189 MB, 768d) + lazy-loaded Stage-2
    /// `23donge/bge-m3-zeroshot-v2.0-onnx-int8` (~545 MB, MIT).
    Quality,
}

impl SemanticPreset {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Speed => "speed",
            Self::Balanced => "balanced",
            Self::Quality => "quality",
        }
    }

    pub fn from_setting(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "speed" => Some(Self::Speed),
            "balanced" => Some(Self::Balanced),
            "quality" => Some(Self::Quality),
            _ => None,
        }
    }

    /// Base embedding model slot used to index articles for this preset.
    pub fn base_slot(self) -> SemanticModelSlot {
        match self {
            Self::Speed => SemanticModelSlot::BaseSpeed,
            Self::Balanced | Self::Quality => SemanticModelSlot::BaseBalanced,
        }
    }

    /// Optional Stage-2 reranker slot used only in `Quality` mode.
    pub fn reranker_slot(self) -> Option<SemanticModelSlot> {
        match self {
            Self::Quality => Some(SemanticModelSlot::RerankerQuality),
            Self::Speed | Self::Balanced => None,
        }
    }

    /// Base `model_id` stored in `article_embeddings`.
    /// Note that `Balanced` and `Quality` return the **exact same** `model_id`,
    /// so switching between them requires zero vector re-indexing.
    pub fn base_model_id(self) -> &'static str {
        self.base_slot().spec().model_id
    }

    /// Output vector dimension of the base embedding model.
    pub fn base_dim(self) -> usize {
        self.base_slot().spec().dim
    }

    /// Whether switching from `self` to `other` changes the base model / vector
    /// dimension and therefore requires rebuilding the article vector index.
    pub fn switch_requires_rebuild(self, other: Self) -> bool {
        requires_index_rebuild(self.base_model_id(), other.base_model_id())
    }
}

/// Identifies one downloadable/deletable local model slot on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SemanticModelSlot {
    BaseSpeed,
    BaseBalanced,
    RerankerQuality,
    LegacyE5,
}

impl SemanticModelSlot {
    pub const ALL: [Self; 4] = [
        Self::BaseSpeed,
        Self::BaseBalanced,
        Self::RerankerQuality,
        Self::LegacyE5,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::BaseSpeed => "base_speed",
            Self::BaseBalanced => "base_balanced",
            Self::RerankerQuality => "reranker_quality",
            Self::LegacyE5 => "legacy_e5",
        }
    }

    pub fn from_str_id(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "base_speed" | "speed" => Some(Self::BaseSpeed),
            "base_balanced" | "balanced" | "gemma" => Some(Self::BaseBalanced),
            "reranker_quality" | "reranker" | "quality" => Some(Self::RerankerQuality),
            "legacy_e5" | "legacy" | "e5" => Some(Self::LegacyE5),
            _ => None,
        }
    }

    pub fn spec(self) -> &'static SemanticModelSpec {
        match self {
            Self::BaseSpeed => &SPEED_SPEC,
            Self::BaseBalanced => &BALANCED_SPEC,
            Self::RerankerQuality => &RERANKER_SPEC,
            Self::LegacyE5 => &LEGACY_E5_SPEC,
        }
    }

    /// Directory where this model slot's files reside under `models_root`.
    /// Legacy E5 files live directly in `models_root` for backwards compatibility.
    pub fn resolve_dir(self, models_root: &Path) -> PathBuf {
        let sub = self.spec().subdir;
        if sub.is_empty() {
            models_root.to_path_buf()
        } else {
            models_root.join(sub)
        }
    }

    /// Whether all required files for this slot are present on disk.
    pub fn is_ready(self, models_root: &Path) -> bool {
        let dir = self.resolve_dir(models_root);
        self.spec()
            .files
            .iter()
            .all(|f| dir.join(f.local_name).is_file())
    }

    /// Actual bytes currently occupied on disk by this slot's files.
    pub fn disk_bytes(self, models_root: &Path) -> u64 {
        let dir = self.resolve_dir(models_root);
        if self.spec().subdir.is_empty() {
            // Legacy E5 shares root with subdirectories: count only its files.
            self.spec()
                .files
                .iter()
                .filter_map(|f| std::fs::metadata(dir.join(f.local_name)).ok())
                .map(|m| m.len())
                .sum()
        } else {
            dir_size_bytes(&dir)
        }
    }
}

/// One downloadable artifact belonging to a model slot.
#[derive(Debug, Clone, Copy)]
pub struct SemanticModelFile {
    pub local_name: &'static str,
    pub url: &'static str,
    pub expected_bytes: u64,
    /// Optional SHA-256 hex digest. When `Some`, download verification fails on
    /// mismatch; when `None`, non-empty file integrity & HTTP 200 are enforced.
    pub sha256: Option<&'static str>,
}

/// How an embedding model expects query/document text to be formatted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptStyle {
    /// Raw text (MiniLM / Ollama).
    Raw,
    /// EmbeddingGemma task prompts (`task: search result | query: ...` /
    /// `title: ... | text: ...`).
    EmbeddingGemma,
    /// Legacy multilingual-E5 (`query: ...` / `passage: ...`).
    E5,
}

/// Static specification for one local semantic model.
#[derive(Debug, Clone, Copy)]
pub struct SemanticModelSpec {
    pub slot: SemanticModelSlot,
    pub model_id: &'static str,
    pub display_name: &'static str,
    pub repo_id: &'static str,
    pub subdir: &'static str,
    pub dim: usize,
    pub approx_size_mb: u32,
    pub license: &'static str,
    pub requires_gemma_notice: bool,
    pub is_reranker: bool,
    pub max_seq_len: usize,
    pub prompt_style: PromptStyle,
    pub tokenizer_file: &'static str,
    pub onnx_file: &'static str,
    pub files: &'static [SemanticModelFile],
}

const SPEED_FILES: &[SemanticModelFile] = &[
    SemanticModelFile {
        local_name: "tokenizer.json",
        url: "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/main/tokenizer.json",
        expected_bytes: 17_100_000,
        sha256: None,
    },
    SemanticModelFile {
        local_name: "model_quantized.onnx",
        url: "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/main/onnx/model_quantized.onnx",
        expected_bytes: 118_500_000,
        sha256: None,
    },
];

const BALANCED_FILES: &[SemanticModelFile] = &[
    SemanticModelFile {
        local_name: "tokenizer.json",
        url: "https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main/tokenizer.json",
        expected_bytes: 20_323_312,
        sha256: None,
    },
    SemanticModelFile {
        local_name: "model_q4.onnx",
        url: "https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main/onnx/model_q4.onnx",
        expected_bytes: 519_322,
        sha256: None,
    },
    SemanticModelFile {
        local_name: "model_q4.onnx_data",
        url: "https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main/onnx/model_q4.onnx_data",
        expected_bytes: 196_725_760,
        sha256: None,
    },
];

const RERANKER_FILES: &[SemanticModelFile] = &[
    SemanticModelFile {
        local_name: "tokenizer.json",
        url: "https://huggingface.co/23donge/bge-m3-zeroshot-v2.0-onnx-int8/resolve/main/tokenizer.json",
        expected_bytes: 17_100_000,
        sha256: None,
    },
    SemanticModelFile {
        local_name: "model.onnx",
        url: "https://huggingface.co/23donge/bge-m3-zeroshot-v2.0-onnx-int8/resolve/main/model.onnx",
        expected_bytes: 570_866_113,
        sha256: None,
    },
];

const LEGACY_E5_FILES: &[SemanticModelFile] = &[
    SemanticModelFile {
        local_name: "tokenizer.json",
        url: "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/tokenizer.json",
        expected_bytes: 17_082_730,
        sha256: Some("0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"),
    },
    SemanticModelFile {
        local_name: "model_qint8_avx512_vnni.onnx",
        url: "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/model_qint8_avx512_vnni.onnx",
        expected_bytes: 118_346_824,
        sha256: Some("dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88"),
    },
];

pub static SPEED_SPEC: SemanticModelSpec = SemanticModelSpec {
    slot: SemanticModelSlot::BaseSpeed,
    model_id: SPEED_MODEL_ID,
    display_name: "paraphrase-multilingual-MiniLM-L12-v2 (INT8)",
    repo_id: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    subdir: "minilm-l12-v2-int8",
    dim: SPEED_MODEL_DIM,
    approx_size_mb: 113,
    license: "Apache-2.0",
    requires_gemma_notice: false,
    is_reranker: false,
    max_seq_len: 512,
    prompt_style: PromptStyle::Raw,
    tokenizer_file: "tokenizer.json",
    onnx_file: "model_quantized.onnx",
    files: SPEED_FILES,
};

pub static BALANCED_SPEC: SemanticModelSpec = SemanticModelSpec {
    slot: SemanticModelSlot::BaseBalanced,
    model_id: BALANCED_MODEL_ID,
    display_name: "EmbeddingGemma-300M (Q4)",
    repo_id: "onnx-community/embeddinggemma-300m-ONNX",
    subdir: "embeddinggemma-300m-q4",
    dim: BALANCED_MODEL_DIM,
    approx_size_mb: 189,
    license: "Gemma Terms of Use",
    requires_gemma_notice: true,
    is_reranker: false,
    max_seq_len: 512,
    prompt_style: PromptStyle::EmbeddingGemma,
    tokenizer_file: "tokenizer.json",
    onnx_file: "model_q4.onnx",
    files: BALANCED_FILES,
};

pub static RERANKER_SPEC: SemanticModelSpec = SemanticModelSpec {
    slot: SemanticModelSlot::RerankerQuality,
    model_id: QUALITY_RERANKER_ID,
    display_name: "bge-m3-zeroshot-v2.0 (INT8)",
    repo_id: "23donge/bge-m3-zeroshot-v2.0-onnx-int8",
    subdir: "bge-m3-zeroshot-v2-int8",
    dim: 0,
    approx_size_mb: 545,
    license: "MIT",
    requires_gemma_notice: false,
    is_reranker: true,
    max_seq_len: 1024,
    prompt_style: PromptStyle::Raw,
    tokenizer_file: "tokenizer.json",
    onnx_file: "model.onnx",
    files: RERANKER_FILES,
};

pub static LEGACY_E5_SPEC: SemanticModelSpec = SemanticModelSpec {
    slot: SemanticModelSlot::LegacyE5,
    model_id: LEGACY_E5_MODEL_ID,
    display_name: "multilingual-e5-small (INT8, Legacy)",
    repo_id: "intfloat/multilingual-e5-small",
    subdir: "",
    dim: 384,
    approx_size_mb: 118,
    license: "MIT",
    requires_gemma_notice: false,
    is_reranker: false,
    max_seq_len: 512,
    prompt_style: PromptStyle::E5,
    tokenizer_file: "tokenizer.json",
    onnx_file: "model_qint8_avx512_vnni.onnx",
    files: LEGACY_E5_FILES,
};

/// Returns `true` when switching between two base embedding `model_id`s
/// invalidates the stored vector index (different model or vector dimension).
pub fn requires_index_rebuild(from_model_id: &str, to_model_id: &str) -> bool {
    !from_model_id.is_empty()
        && !to_model_id.is_empty()
        && from_model_id != "disabled"
        && to_model_id != "disabled"
        && from_model_id != to_model_id
}

/// Recursively sum file sizes in `dir` (0 if missing).
pub fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            total = total.saturating_add(dir_size_bytes(&path));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

/// Format an article passage according to the model's expected prompt template.
pub fn format_passage_for_style(
    title: &str,
    feed_title: &str,
    body_text: &str,
    style: PromptStyle,
) -> String {
    let body: String = body_text.trim().chars().take(1200).collect();
    match style {
        PromptStyle::E5 => format!("passage: {title} — {feed_title}\n{body}"),
        PromptStyle::EmbeddingGemma => {
            if title.trim().is_empty() {
                format!("title: none | text: {feed_title}\n{body}")
            } else {
                format!("title: {} | text: {feed_title}\n{body}", title.trim())
            }
        }
        PromptStyle::Raw => format!("{title} — {feed_title}\n{body}"),
    }
}

/// Format a search query or tag prototype according to the model's expected prompt template.
pub fn format_query_for_style(query: &str, style: PromptStyle) -> String {
    let trimmed = query.trim();
    match style {
        PromptStyle::E5 => format!("query: {trimmed}"),
        PromptStyle::EmbeddingGemma => format!("task: search result | query: {trimmed}"),
        PromptStyle::Raw => trimmed.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balanced_and_quality_share_base_model_without_rebuild() {
        assert_eq!(SemanticPreset::default(), SemanticPreset::Balanced);
        assert_eq!(
            SemanticPreset::Balanced.base_model_id(),
            SemanticPreset::Quality.base_model_id()
        );
        assert_eq!(SemanticPreset::Balanced.base_dim(), 768);
        assert_eq!(SemanticPreset::Quality.base_dim(), 768);
        assert!(!SemanticPreset::Balanced.switch_requires_rebuild(SemanticPreset::Quality));
        assert!(!SemanticPreset::Quality.switch_requires_rebuild(SemanticPreset::Balanced));
    }

    #[test]
    fn speed_to_balanced_requires_rebuild_due_to_dimension_change() {
        assert_eq!(SemanticPreset::Speed.base_dim(), 384);
        assert!(SemanticPreset::Speed.switch_requires_rebuild(SemanticPreset::Balanced));
        assert!(SemanticPreset::Balanced.switch_requires_rebuild(SemanticPreset::Speed));
        assert!(requires_index_rebuild(
            LEGACY_E5_MODEL_ID,
            BALANCED_MODEL_ID
        ));
        assert!(!requires_index_rebuild(
            BALANCED_MODEL_ID,
            BALANCED_MODEL_ID
        ));
    }

    #[test]
    fn gemma_notice_and_prompt_formatting() {
        assert!(SemanticModelSlot::BaseBalanced.spec().requires_gemma_notice);
        assert!(!SemanticModelSlot::BaseSpeed.spec().requires_gemma_notice);
        assert!(
            !SemanticModelSlot::RerankerQuality
                .spec()
                .requires_gemma_notice
        );
        assert!(format_query_for_style("rust", PromptStyle::EmbeddingGemma)
            .starts_with("task: search result | query:"));
        assert!(
            format_passage_for_style("Title", "Feed", "Body", PromptStyle::EmbeddingGemma)
                .starts_with("title: Title | text:")
        );
    }

    #[test]
    fn balanced_includes_external_data_and_reranker_uses_model_onnx() {
        let balanced_names: Vec<&str> = BALANCED_SPEC.files.iter().map(|f| f.local_name).collect();
        assert_eq!(
            balanced_names,
            vec!["tokenizer.json", "model_q4.onnx", "model_q4.onnx_data"]
        );
        assert_eq!(BALANCED_SPEC.files[0].expected_bytes, 20_323_312);
        assert_eq!(BALANCED_SPEC.files[1].expected_bytes, 519_322);
        assert_eq!(BALANCED_SPEC.files[2].expected_bytes, 196_725_760);

        assert_eq!(RERANKER_SPEC.onnx_file, "model.onnx");
        assert!(RERANKER_SPEC
            .files
            .iter()
            .any(|f| f.local_name == "model.onnx" && f.url.ends_with("/resolve/main/model.onnx")));
    }
}
