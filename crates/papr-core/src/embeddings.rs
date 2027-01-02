//! Offline multilingual embeddings for semantic search and related articles.
//!
//! Three engines are supported, all with zero API keys:
//!
//! * `builtin` — `intfloat/multilingual-e5-small` (INT8 ONNX, 384d). The
//!   weights are **not** shipped with the app: they are downloaded on demand
//!   into `app_data_dir/models/` and SHA-256 verified. Inference runs in-process
//!   through ONNX Runtime with a 2-thread cap.
//! * `ollama` — any local Ollama embedding model (`nomic-embed-text`,
//!   `bge-m3`, …) via batched `/api/embed` (with automatic fallback to legacy
//!   `/api/embeddings`).
//! * `disabled` — no vectors; lexical search keeps working.
//!
//! Vector storage is plain SQLite BLOBs (see the v28 migration). Search does an
//! in-memory linear scan in [`crate::search`]; there is deliberately no native
//! SQLite extension to package.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::semantic::boilerplate::{build_weighted_sections, pool_weighted_vectors};
use crate::semantic::presets::{
    format_passage_for_style, format_query_for_style, requires_index_rebuild, PromptStyle,
    SemanticModelSlot, SemanticPreset,
};
use crate::semantic::reranker::ZeroShotReranker;
use async_trait::async_trait;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
#[cfg(feature = "builtin-embeddings")]
use std::sync::Mutex;
use std::sync::{Arc, RwLock};
use tokio::io::AsyncWriteExt;

/// Stable id stored in `article_embeddings.model_id` for the built-in engine.
pub const BUILTIN_E5_MODEL_ID: &str = "builtin:multilingual-e5-small-q8";
pub const BUILTIN_E5_DIM: usize = 384;

/// Legacy E5 filenames kept for backwards compatibility with pre-preset installs.
pub const BUILTIN_TOKENIZER_FILE: &str = "tokenizer.json";
pub const BUILTIN_MODEL_FILE: &str = "model_qint8_avx512_vnni.onnx";

/// Settings keys (written by the frontend settings card).
pub const SETTING_ENGINE: &str = "embedding_engine";
pub const SETTING_PRESET: &str = "embedding_preset";
pub const SETTING_RERANKER_ENABLED: &str = "embedding_reranker_enabled";
pub const SETTING_OLLAMA_MODEL: &str = "embedding_ollama_model";
pub const SETTING_OLLAMA_URL: &str = "embedding_ollama_url";
pub const SETTING_SCOPE_DAYS: &str = "embedding_scope_days";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingIndexStatus {
    /// `"builtin"` | `"ollama"` | `"disabled"`.
    pub engine: String,
    pub model_id: String,
    /// Whether this build can run the built-in ONNX engine at all.
    pub builtin_supported: bool,
    pub model_ready: bool,
    pub downloading: bool,
    pub download_pct: f32,
    pub indexed_count: i64,
    pub total_eligible: i64,
    pub paused: bool,
    pub last_error: Option<String>,
}

/// Per-model-slot status returned to the Settings UI for model & cache management.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticModelStatus {
    pub slot: SemanticModelSlot,
    pub model_id: String,
    pub display_name: String,
    pub repo_id: String,
    pub dim: usize,
    pub approx_size_mb: u32,
    pub license: String,
    pub requires_gemma_notice: bool,
    pub is_reranker: bool,
    pub ready: bool,
    pub downloading: bool,
    pub disk_bytes: u64,
}

/// Full linked snapshot powering the 3-tier Semantic Settings UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticOverviewStatus {
    pub engine: String,
    pub preset: SemanticPreset,
    pub model_id: String,
    pub dim: usize,
    pub builtin_supported: bool,
    pub model_ready: bool,
    pub downloading: bool,
    pub downloading_slot: Option<SemanticModelSlot>,
    pub download_pct: f32,
    pub indexed_count: i64,
    pub total_eligible: i64,
    pub paused: bool,
    pub last_error: Option<String>,
    pub reranker_enabled: bool,
    pub reranker_ready: bool,
    pub reranker_loaded: bool,
    pub needs_rebuild: bool,
    pub previous_indexed_model_id: Option<String>,
    pub previous_indexed_count: i64,
    pub previous_indexed_dim: Option<usize>,
    pub total_disk_bytes: u64,
    pub models: Vec<SemanticModelStatus>,
}

/// The embedding configuration resolved from the settings table.
#[derive(Debug, Clone)]
pub struct EmbeddingSettings {
    pub engine: String,
    pub preset: SemanticPreset,
    pub reranker_enabled: bool,
    pub ollama_model: String,
    pub ollama_url: String,
    pub scope_days: i64,
}

impl Default for EmbeddingSettings {
    fn default() -> Self {
        Self {
            // Without the ONNX feature (Intel macOS) the built-in engine can
            // never run, so default to off instead of a broken download CTA.
            engine: if cfg!(feature = "builtin-embeddings") {
                "builtin"
            } else {
                "disabled"
            }
            .into(),
            preset: SemanticPreset::Balanced,
            reranker_enabled: true,
            ollama_model: "nomic-embed-text".into(),
            ollama_url: "http://127.0.0.1:11434".into(),
            scope_days: 90,
        }
    }
}

impl EmbeddingSettings {
    pub fn from_conn(conn: &Connection) -> Self {
        let read = |key: &str| db::get_setting(conn, key).ok().flatten();
        let mut settings = Self::default();
        if let Some(engine) = read(SETTING_ENGINE) {
            if matches!(engine.as_str(), "builtin" | "ollama" | "disabled") {
                settings.engine = engine;
            }
        }
        if let Some(preset) = read(SETTING_PRESET).and_then(|v| SemanticPreset::from_setting(&v)) {
            settings.preset = preset;
        }
        if let Some(reranker_raw) = read(SETTING_RERANKER_ENABLED) {
            settings.reranker_enabled = !matches!(
                reranker_raw.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off"
            );
        }
        if let Some(model) = read(SETTING_OLLAMA_MODEL) {
            if !model.trim().is_empty() {
                settings.ollama_model = model;
            }
        }
        if let Some(url) = read(SETTING_OLLAMA_URL) {
            if !url.trim().is_empty() {
                settings.ollama_url = url.trim_end_matches('/').to_string();
            }
        }
        if let Some(days) = read(SETTING_SCOPE_DAYS).and_then(|v| v.parse::<i64>().ok()) {
            settings.scope_days = days.max(0);
        }
        settings
    }

    /// The `model_id` that isolates this engine's vectors in the database.
    pub fn model_id(&self) -> String {
        match self.engine.as_str() {
            // The endpoint is part of the identity: two servers can serve the
            // same model name with different vectors, so their stored vectors
            // and cached clients must never be mixed.
            "ollama" => format!(
                "ollama:{}@{}",
                self.ollama_model,
                self.ollama_url.trim_end_matches('/')
            ),
            "disabled" => "disabled".to_string(),
            _ => self.preset.base_model_id().to_string(),
        }
    }

    pub fn active_base_slot(&self) -> SemanticModelSlot {
        self.preset.base_slot()
    }

    pub fn dim(&self) -> usize {
        match self.engine.as_str() {
            "builtin" => self.preset.base_dim(),
            "ollama" => 768,
            _ => 0,
        }
    }

    pub fn prompt_style(&self) -> PromptStyle {
        match self.engine.as_str() {
            "builtin" => self.preset.base_slot().spec().prompt_style,
            _ => PromptStyle::Raw,
        }
    }

    pub fn uses_e5_prefix(&self) -> bool {
        self.prompt_style() == PromptStyle::E5
    }

    /// Whether Stage-2 zero-shot reranking should run during auto-tagging.
    pub fn stage2_reranker_active(&self) -> bool {
        self.engine == "builtin" && self.preset == SemanticPreset::Quality && self.reranker_enabled
    }
}

// ─────────────────────────── pure helpers ───────────────────────────

/// Hash of everything that feeds an article vector, matching
/// [`build_passage_input`]: title, feed title, and the body slice. If
/// full-text extraction later rewrites the body, or the feed is renamed, the
/// hash changes and the indexer re-embeds it. Only the first 1200 characters
/// are embedded, so only those are hashed — a style-only edit past the cut
/// must not trigger a pointless re-embed.
pub fn content_hash_for_embedding(title: &str, feed_title: &str, body_text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.as_bytes());
    hasher.update(b"\0");
    hasher.update(feed_title.as_bytes());
    hasher.update(b"\0");
    hasher.update(truncate_chars(body_text.trim(), 1200).as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// The text handed to the model for one article: title + source + the first
/// 1200 characters of body. One article = one vector (no chunking). The
/// `passage:` prefix is E5-specific; Ollama models must get the raw text.
pub fn build_passage_input(title: &str, feed_title: &str, body_text: &str, is_e5: bool) -> String {
    let body = truncate_chars(body_text.trim(), 1200);
    if is_e5 {
        format!("passage: {title} — {feed_title}\n{body}")
    } else {
        format!("{title} — {feed_title}\n{body}")
    }
}

pub fn build_query_input(query: &str, is_e5: bool) -> String {
    if is_e5 {
        format!("query: {}", query.trim())
    } else {
        query.trim().to_string()
    }
}

/// Format an article passage using the active preset/engine's prompt template.
pub fn build_passage_input_for_settings(
    title: &str,
    feed_title: &str,
    body_text: &str,
    settings: &EmbeddingSettings,
) -> String {
    format_passage_for_style(title, feed_title, body_text, settings.prompt_style())
}

/// Format a query or tag prototype using the active preset/engine's prompt template.
pub fn build_query_input_for_settings(query: &str, settings: &EmbeddingSettings) -> String {
    format_query_for_style(query, settings.prompt_style())
}

pub fn l2_normalize(vec: &mut [f32]) {
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > f32::EPSILON {
        for value in vec.iter_mut() {
            *value /= norm;
        }
    }
}

/// Cosine similarity for unit-length vectors; dimension mismatch yields 0 so a
/// model switch can never mix incompatible vectors into a bogus dot product.
pub fn dot_product(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let mut acc = [0.0f32; 8];
    let (chunks_a, rem_a) = a.as_chunks::<8>();
    let (chunks_b, rem_b) = b.as_chunks::<8>();
    for (ca, cb) in chunks_a.iter().zip(chunks_b.iter()) {
        acc[0] += ca[0] * cb[0];
        acc[1] += ca[1] * cb[1];
        acc[2] += ca[2] * cb[2];
        acc[3] += ca[3] * cb[3];
        acc[4] += ca[4] * cb[4];
        acc[5] += ca[5] * cb[5];
        acc[6] += ca[6] * cb[6];
        acc[7] += ca[7] * cb[7];
    }
    let mut sum = (acc[0] + acc[1]) + (acc[2] + acc[3]) + (acc[4] + acc[5]) + (acc[6] + acc[7]);
    for (x, y) in rem_a.iter().zip(rem_b.iter()) {
        sum += x * y;
    }
    sum
}

pub fn encode_f32_le(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 4);
    for value in vec {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

pub fn decode_f32_le(blob: &[u8]) -> Option<Vec<f32>> {
    let (chunks, remainder) = blob.as_chunks::<4>();
    if !remainder.is_empty() {
        return None;
    }
    Some(chunks.iter().copied().map(f32::from_le_bytes).collect())
}

/// Contiguous in-memory store of unit-length article vectors for one `model_id`.
///
/// Storing all vectors back-to-back in a single `Vec<f32>` eliminates `N`
/// separate heap allocations and improves CPU cache locality during cosine
/// scans. Every slot `i` corresponds to `article_ids[i]` and occupies
/// `data[i * dim .. (i + 1) * dim]`.
#[derive(Debug, Clone)]
pub struct FlatVectorIndex {
    model_id: String,
    dim: usize,
    data: Vec<f32>,
    article_ids: Vec<i64>,
    id_to_slot: HashMap<i64, usize>,
}

impl FlatVectorIndex {
    pub fn new(model_id: impl Into<String>, dim: usize) -> Self {
        Self {
            model_id: model_id.into(),
            dim,
            data: Vec::new(),
            article_ids: Vec::new(),
            id_to_slot: HashMap::new(),
        }
    }

    /// Index sized up front for `capacity` rows. With `dim == 0` the contiguous
    /// buffer is allocated the moment the first row fixes the dimension, so a
    /// bulk load never grows (and copies) the buffer while it streams rows in.
    pub fn with_capacity(model_id: impl Into<String>, dim: usize, capacity: usize) -> Self {
        Self {
            model_id: model_id.into(),
            dim,
            data: Vec::with_capacity(capacity.saturating_mul(dim)),
            article_ids: Vec::with_capacity(capacity),
            id_to_slot: HashMap::with_capacity(capacity),
        }
    }

    /// Call when the first row has just set `dim` on an index that was created
    /// with `dim == 0`: reserve the buffer the row count was sized for.
    fn reserve_sized_buffer(&mut self) {
        let wanted = self.article_ids.capacity().saturating_mul(self.dim);
        if self.data.capacity() < wanted {
            self.data = Vec::with_capacity(wanted);
        }
    }

    pub fn model_id(&self) -> &str {
        &self.model_id
    }

    pub fn dim(&self) -> usize {
        self.dim
    }

    pub fn len(&self) -> usize {
        self.article_ids.len()
    }

    pub fn is_empty(&self) -> bool {
        self.article_ids.is_empty()
    }

    pub fn data(&self) -> &[f32] {
        &self.data
    }

    pub fn article_ids(&self) -> &[i64] {
        &self.article_ids
    }

    pub fn vector_for(&self, article_id: i64) -> Option<&[f32]> {
        if self.dim == 0 {
            return None;
        }
        let &slot = self.id_to_slot.get(&article_id)?;
        let start = slot * self.dim;
        self.data.get(start..start + self.dim)
    }

    pub fn iter(&self) -> impl Iterator<Item = (i64, &[f32])> {
        let dim = self.dim;
        let data = &self.data;
        self.article_ids
            .iter()
            .enumerate()
            .filter_map(move |(slot, &id)| {
                if dim == 0 {
                    return None;
                }
                let start = slot * dim;
                data.get(start..start + dim).map(|slice| (id, slice))
            })
    }

    /// Insert a new article vector or overwrite an existing slot in place in
    /// `O(dim)` time.
    ///
    /// Returns `false` if `vec` is empty or its length disagrees with the
    /// index's non-zero dimension.
    pub fn upsert(&mut self, article_id: i64, vec: &[f32]) -> bool {
        if vec.is_empty() {
            return false;
        }
        if self.dim == 0 {
            self.dim = vec.len();
            self.reserve_sized_buffer();
        } else if vec.len() != self.dim {
            return false;
        }
        if let Some(&slot) = self.id_to_slot.get(&article_id) {
            let start = slot * self.dim;
            self.data[start..start + self.dim].copy_from_slice(vec);
        } else {
            let slot = self.article_ids.len();
            self.article_ids.push(article_id);
            self.data.extend_from_slice(vec);
            self.id_to_slot.insert(article_id, slot);
        }
        true
    }

    /// Decode a raw little-endian `f32` BLOB directly into the contiguous
    /// buffer without allocating an intermediate `Vec<f32>`.
    ///
    /// Skips rows whose byte length is not a multiple of 4, does not match
    /// `row_dim * 4`, or disagrees with the index's established dimension.
    pub fn push_raw_blob(&mut self, article_id: i64, row_dim: usize, blob: &[u8]) -> bool {
        let (chunks, remainder) = blob.as_chunks::<4>();
        if row_dim == 0 || !remainder.is_empty() || chunks.len() != row_dim {
            return false;
        }
        if self.dim == 0 {
            self.dim = row_dim;
            self.reserve_sized_buffer();
        } else if row_dim != self.dim {
            return false;
        }
        if let Some(&slot) = self.id_to_slot.get(&article_id) {
            let start = slot * self.dim;
            for (dst, &chunk) in self.data[start..start + self.dim]
                .iter_mut()
                .zip(chunks.iter())
            {
                *dst = f32::from_le_bytes(chunk);
            }
        } else {
            let slot = self.article_ids.len();
            self.article_ids.push(article_id);
            self.data.reserve(self.dim);
            self.data
                .extend(chunks.iter().copied().map(f32::from_le_bytes));
            self.id_to_slot.insert(article_id, slot);
        }
        true
    }
}

pub fn builtin_model_files_ready(dir: &Path) -> bool {
    dir.join(BUILTIN_TOKENIZER_FILE).is_file() && dir.join(BUILTIN_MODEL_FILE).is_file()
}

// ─────────────────────────── providers ───────────────────────────

/// A vector backend. Tests inject a deterministic mock; production code uses
/// the built-in ONNX engine, Ollama, or nothing at all.
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait Embedder: Send + Sync {
    fn model_id(&self) -> &str;
    fn dim(&self) -> usize;
    fn uses_e5_prefix(&self) -> bool;
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>>;
}

#[cfg(feature = "builtin-embeddings")]
pub(crate) fn shared_ort_environment() -> AppResult<ort::environment::Environment> {
    environment()
}

#[cfg(feature = "builtin-embeddings")]
fn environment() -> AppResult<ort::environment::Environment> {
    // Serialise first-time init: ORT registers a process-global environment
    // inside `build()`, so a second racing build would fail. The mutex makes
    // concurrent callers wait for the first result; on a real failure the slot
    // stays empty, so the next call retries.
    static ENV: Mutex<Option<ort::environment::Environment>> = Mutex::new(None);
    let mut slot = ENV
        .lock()
        .map_err(|_| AppError::code("embeddingRuntimeInitFailed"))?;
    if let Some(env) = slot.as_ref() {
        return Ok(env.clone());
    }
    let env = ort::init()
        .with_name("papr-embeddings")
        .build()
        .map_err(|e| AppError::coded_detail("embeddingRuntimeInitFailed", e.to_string()))?;
    *slot = Some(env.clone());
    Ok(env)
}

/// The in-process ONNX embedding engine supporting Speed (MiniLM 384d),
/// Balanced/Quality base (EmbeddingGemma 768d), and legacy E5 (384d).
#[cfg(feature = "builtin-embeddings")]
pub struct BuiltinE5Embedder {
    model_id: String,
    dim: usize,
    prompt_style: PromptStyle,
    max_seq_len: usize,
    inner: Arc<BuiltinInner>,
}

#[cfg(feature = "builtin-embeddings")]
struct BuiltinInner {
    tokenizer: tokenizers::Tokenizer,
    session: std::sync::Mutex<ort::session::Session>,
    accepts_token_type_ids: bool,
}

#[cfg(feature = "builtin-embeddings")]
impl BuiltinE5Embedder {
    pub fn load(model_dir: &Path) -> AppResult<Self> {
        Self::load_slot(model_dir, SemanticModelSlot::LegacyE5)
    }

    pub fn load_slot(models_root: &Path, slot: SemanticModelSlot) -> AppResult<Self> {
        let spec = slot.spec();
        let dir = slot.resolve_dir(models_root);
        let tokenizer = tokenizers::Tokenizer::from_file(dir.join(spec.tokenizer_file))
            .map_err(|e| AppError::coded_detail("embeddingTokenizerLoadFailed", e.to_string()))?;
        let env = environment()?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?
            .with_intra_threads(2)
            .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?
            .commit_from_file(dir.join(spec.onnx_file))
            .map_err(|e| AppError::coded_detail("embeddingModelLoadFailed", e.to_string()))?;
        let accepts_token_type_ids = session
            .inputs()
            .iter()
            .any(|input| input.name() == "token_type_ids");
        Ok(Self {
            model_id: spec.model_id.to_string(),
            dim: spec.dim,
            prompt_style: spec.prompt_style,
            max_seq_len: spec.max_seq_len,
            inner: Arc::new(BuiltinInner {
                tokenizer,
                session: std::sync::Mutex::new(session),
                accepts_token_type_ids,
            }),
        })
    }

    fn embed_sync(&self, text: &str) -> AppResult<Vec<f32>> {
        let encoding = self
            .inner
            .tokenizer
            .encode(text, true)
            .map_err(|e| AppError::coded_detail("embeddingTokenizeFailed", e.to_string()))?;
        let mut ids: Vec<i64> = encoding.get_ids().iter().map(|&id| id as i64).collect();
        let mut mask: Vec<i64> = encoding
            .get_attention_mask()
            .iter()
            .map(|&m| m as i64)
            .collect();
        let mut types: Vec<i64> = encoding.get_type_ids().iter().map(|&t| t as i64).collect();
        let max_len = self.max_seq_len.max(64);
        if ids.len() > max_len {
            ids.truncate(max_len);
            mask.truncate(max_len);
            types.truncate(max_len);
        }
        let seq = ids.len();
        let ids_tensor = ort::value::Tensor::from_array(([1usize, seq], ids))
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
        let mask_tensor = ort::value::Tensor::from_array(([1usize, seq], mask.clone()))
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;

        let mut session = self
            .inner
            .session
            .lock()
            .map_err(|_| AppError::code("embeddingSessionPoisoned"))?;
        let outputs = if self.inner.accepts_token_type_ids {
            let types_tensor = ort::value::Tensor::from_array(([1usize, seq], types))
                .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
            session
                .run(ort::inputs![
                    "input_ids" => ids_tensor,
                    "attention_mask" => mask_tensor,
                    "token_type_ids" => types_tensor
                ])
                .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?
        } else {
            session
                .run(ort::inputs![
                    "input_ids" => ids_tensor,
                    "attention_mask" => mask_tensor
                ])
                .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?
        };

        // Prefer pre-pooled `sentence_embedding` when exported (EmbeddingGemma ONNX),
        // otherwise attention-masked mean pool over `last_hidden_state`.
        if let Some(pooled_val) = outputs.get("sentence_embedding") {
            let (shape, data) = pooled_val
                .try_extract_tensor::<f32>()
                .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
            if shape.len() == 2 && shape[1] as usize == self.dim && data.len() >= self.dim {
                let mut vec = data[..self.dim].to_vec();
                l2_normalize(&mut vec);
                return Ok(vec);
            }
        }

        if outputs.len() == 0 {
            return Err(AppError::code("embeddingOutputInvalid"));
        }
        let hidden_val = outputs.get("last_hidden_state").unwrap_or(&outputs[0]);
        let (shape, data) = hidden_val
            .try_extract_tensor::<f32>()
            .map_err(|e| AppError::coded_detail("embeddingInferenceFailed", e.to_string()))?;
        if shape.len() != 3 {
            return Err(AppError::code("embeddingOutputInvalid"));
        }
        let hidden = shape[2] as usize;
        if hidden != self.dim || data.len() < seq * hidden {
            return Err(AppError::code("embeddingOutputInvalid"));
        }
        // Attention-masked mean pooling over the sequence axis.
        let mut pooled = vec![0f32; hidden];
        let mut count = 0f32;
        for (pos, &m) in mask.iter().enumerate() {
            if m == 0 {
                continue;
            }
            count += 1.0;
            let row = &data[pos * hidden..(pos + 1) * hidden];
            for (dst, src) in pooled.iter_mut().zip(row) {
                *dst += src;
            }
        }
        if count > 0.0 {
            for value in pooled.iter_mut() {
                *value /= count;
            }
        }
        l2_normalize(&mut pooled);
        Ok(pooled)
    }
}

#[cfg(feature = "builtin-embeddings")]
#[async_trait]
impl Embedder for BuiltinE5Embedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }
    fn dim(&self) -> usize {
        self.dim
    }
    fn uses_e5_prefix(&self) -> bool {
        self.prompt_style == PromptStyle::E5
    }
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        let inner = Arc::clone(&self.inner);
        let model_id = self.model_id.clone();
        let dim = self.dim;
        let prompt_style = self.prompt_style;
        let max_seq_len = self.max_seq_len;
        let texts = texts.to_vec();
        tokio::task::spawn_blocking(move || {
            let embedder = BuiltinE5Embedder {
                model_id,
                dim,
                prompt_style,
                max_seq_len,
                inner,
            };
            texts.iter().map(|text| embedder.embed_sync(text)).collect()
        })
        .await
        .map_err(|e| AppError::coded_detail("embeddingTaskFailed", e.to_string()))?
    }
}

/// Items per `/api/embed` request. Ollama rejects oversized batches, and one
/// rejected request used to fan out into a long chain of serial single-item
/// calls, so batches are split into fixed small chunks instead.
const OLLAMA_EMBED_CHUNK_SIZE: usize = 16;

/// An Ollama-hosted embedding model. No model download is managed here — the
/// user pulls it with `ollama pull`.
pub struct OllamaEmbedder {
    model: String,
    url: String,
    http: reqwest::Client,
    model_id: String,
    /// Latched to `true` only after `/api/embed` returns HTTP 404 AND the
    /// legacy `/api/embeddings` endpoint succeeds, so a missing-model 404 does
    /// not permanently disable batched `/api/embed`.
    use_legacy_endpoint: AtomicBool,
}

impl OllamaEmbedder {
    pub fn new(url: &str, model: &str, http: reqwest::Client) -> Self {
        Self {
            model: model.to_string(),
            url: url.trim_end_matches('/').to_string(),
            http,
            model_id: format!("ollama:{model}"),
            use_legacy_endpoint: AtomicBool::new(false),
        }
    }

    async fn embed_batch_legacy(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        let endpoint = format!("{}/api/embeddings", self.url);
        let mut out = Vec::with_capacity(texts.len());
        for text in texts {
            let response = self
                .http
                .post(&endpoint)
                .json(&serde_json::json!({ "model": self.model, "prompt": text }))
                .send()
                .await?;
            if !response.status().is_success() {
                return Err(AppError::coded_detail(
                    "embeddingOllamaHttpFailed",
                    format!("HTTP {}", response.status()),
                ));
            }
            let body: serde_json::Value = response.json().await?;
            let mut vec: Vec<f32> = body["embedding"]
                .as_array()
                .ok_or_else(|| AppError::code("embeddingOllamaInvalidResponse"))?
                .iter()
                .filter_map(|v| v.as_f64().map(|n| n as f32))
                .collect();
            if vec.is_empty() {
                return Err(AppError::code("embeddingOllamaInvalidResponse"));
            }
            l2_normalize(&mut vec);
            out.push(vec);
        }
        Ok(out)
    }
}

#[async_trait]
impl Embedder for OllamaEmbedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }
    fn dim(&self) -> usize {
        768
    }
    fn uses_e5_prefix(&self) -> bool {
        false
    }
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        if self.use_legacy_endpoint.load(Ordering::Relaxed) {
            return self.embed_batch_legacy(texts).await;
        }

        let endpoint = format!("{}/api/embed", self.url);
        // Stage 0.5 can hand in a full batch of long article bodies, and Ollama
        // rejects oversized `/api/embed` requests. Sending one giant POST made
        // the whole batch degrade into a long serial chain of single-item
        // retries, so requests are split into fixed small chunks instead.
        // Chunks are sent and appended in order, keeping the result positionally
        // aligned with `texts`; a chunk that answers with the wrong count is an
        // error, never a silently shortened result.
        let mut out: Vec<Vec<f32>> = Vec::with_capacity(texts.len());
        for chunk in texts.chunks(OLLAMA_EMBED_CHUNK_SIZE) {
            let response = self
                .http
                .post(&endpoint)
                .json(&serde_json::json!({ "model": self.model, "input": chunk }))
                .send()
                .await?;

            if response.status() == reqwest::StatusCode::NOT_FOUND {
                // `/api/embed` is missing (older Ollama): fall back for the whole
                // batch so every input still gets exactly one vector.
                let legacy = self.embed_batch_legacy(texts).await?;
                self.use_legacy_endpoint.store(true, Ordering::Relaxed);
                return Ok(legacy);
            }
            if !response.status().is_success() {
                return Err(AppError::coded_detail(
                    "embeddingOllamaHttpFailed",
                    format!("HTTP {}", response.status()),
                ));
            }

            let body: serde_json::Value = response.json().await?;
            let raw_embeddings: &[serde_json::Value] = match body["embeddings"].as_array() {
                Some(arr) => arr.as_slice(),
                None if chunk.len() == 1 && body["embedding"].is_array() => {
                    std::slice::from_ref(&body["embedding"])
                }
                None => return Err(AppError::code("embeddingOllamaInvalidResponse")),
            };
            if raw_embeddings.len() != chunk.len() {
                return Err(AppError::coded_detail(
                    "embeddingOllamaCountMismatch",
                    format!("{}/{}", raw_embeddings.len(), chunk.len()),
                ));
            }

            for item in raw_embeddings {
                let mut vec: Vec<f32> = item
                    .as_array()
                    .ok_or_else(|| AppError::code("embeddingOllamaInvalidResponse"))?
                    .iter()
                    .filter_map(|v| v.as_f64().map(|n| n as f32))
                    .collect();
                if vec.is_empty() {
                    return Err(AppError::code("embeddingOllamaInvalidResponse"));
                }
                l2_normalize(&mut vec);
                out.push(vec);
            }
        }
        Ok(out)
    }
}

// ─────────────────────────── manager ───────────────────────────

struct ManagerInner {
    key: String,
    embedder: Option<Arc<dyn Embedder>>,
    last_error: Option<String>,
}

struct VectorCacheState {
    index: Option<FlatVectorIndex>,
    /// `PRAGMA data_version` of the loader connection, read in the same
    /// snapshot as `index` and `token`. Unchanged means nothing at all was
    /// committed since; a change alone does not invalidate the index, because
    /// the commit may have touched any table — `token` decides that.
    data_version: Option<i64>,
    /// The `article_embeddings` rows `index` was built from. Equal tokens mean
    /// the table still holds exactly those rows.
    token: Option<db::EmbeddingTableToken>,
}

impl VectorCacheState {
    fn clear(&mut self) {
        self.index = None;
        self.data_version = None;
        self.token = None;
    }

    /// Whether the index is the one described by `token` for `model_id`.
    fn holds(&self, model_id: &str, token: &db::EmbeddingTableToken) -> bool {
        self.index
            .as_ref()
            .is_some_and(|index| index.model_id() == model_id)
            && self.token.as_ref() == Some(token)
    }
}

/// Read-only connection the vector cache loads through. It belongs to the
/// manager, not to any caller, so every load reads the latest committed state
/// and the connection's `PRAGMA data_version` is one clock shared by all
/// callers. Validating per caller connection cannot work: a caller that is in a
/// transaction opened before a commit may reload its older snapshot and
/// overwrite an index a newer caller just installed, while the newer caller's
/// own counter still says "unchanged".
struct VectorLoader {
    path: PathBuf,
    conn: Connection,
}

/// Releases the `downloading` flag and `downloading_slot` on drop, so a
/// cancelled download future cannot leave the manager stuck claiming a download
/// that no longer runs.
struct DownloadFlagGuard<'a> {
    flag: &'a AtomicBool,
    slot: &'a std::sync::RwLock<Option<SemanticModelSlot>>,
}

impl Drop for DownloadFlagGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut ds) = self.slot.write() {
            *ds = None;
        }
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// Removes an unfinished download's `.part` file unless disarmed. A drop guard
/// (rather than an `is_err()` check) also cleans up when the download future is
/// cancelled mid-flight, e.g. when the app quits.
struct PartCleanup {
    path: PathBuf,
    armed: bool,
}

impl Drop for PartCleanup {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Owns the active embedder, the on-demand model download, the warm in-memory
/// flat vector cache, and the pause flag the background indexer observes.
pub struct EmbeddingManager {
    model_dir: PathBuf,
    http: reqwest::Client,
    paused: AtomicBool,
    downloading: AtomicBool,
    downloading_slot: RwLock<Option<SemanticModelSlot>>,
    /// f32 bits, stored as u32 for an atomic.
    download_pct: AtomicU32,
    reranker: ZeroShotReranker,
    inner: RwLock<ManagerInner>,
    vector_cache: RwLock<VectorCacheState>,
    /// Serializes cache (re)loads and owns the connection they read from.
    vector_loader: std::sync::Mutex<Option<VectorLoader>>,
    /// Diagnostic counter of full index loads (test hook, see
    /// [`Self::vector_cache_loads`]).
    cache_loads: AtomicUsize,
    /// Serializes concurrent cold-start loads so only one blocking ONNX load
    /// runs at a time (single-flight).
    load_lock: tokio::sync::Mutex<()>,
    /// Monotonically incremented on every [`Self::invalidate`] so an in-flight
    /// load never caches a stale embedder after a concurrent invalidation.
    generation: AtomicU64,
    /// Wakes the background indexer after a rebuild / pause toggle.
    pub wake: tokio::sync::Notify,
}

#[cfg_attr(not(feature = "builtin-embeddings"), allow(dead_code))]
enum BuiltinLoadOutcome {
    MissingFiles,
    Loaded(Arc<dyn Embedder>),
    Failed(String),
}

impl EmbeddingManager {
    pub fn new(model_dir: PathBuf, http: reqwest::Client) -> Self {
        let reranker = ZeroShotReranker::new(&model_dir);
        Self {
            model_dir,
            http,
            paused: AtomicBool::new(false),
            downloading: AtomicBool::new(false),
            downloading_slot: RwLock::new(None),
            download_pct: AtomicU32::new(0),
            reranker,
            inner: RwLock::new(ManagerInner {
                key: String::new(),
                embedder: None,
                last_error: None,
            }),
            vector_cache: RwLock::new(VectorCacheState {
                index: None,
                data_version: None,
                token: None,
            }),
            vector_loader: std::sync::Mutex::new(None),
            cache_loads: AtomicUsize::new(0),
            load_lock: tokio::sync::Mutex::new(()),
            generation: AtomicU64::new(0),
            wake: tokio::sync::Notify::new(),
        }
    }

    pub fn model_dir(&self) -> &Path {
        &self.model_dir
    }

    pub fn reranker(&self) -> &ZeroShotReranker {
        &self.reranker
    }

    pub fn downloading_slot(&self) -> Option<SemanticModelSlot> {
        self.downloading_slot.read().ok().and_then(|s| *s)
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
        self.wake.notify_waiters();
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn download_pct(&self) -> f32 {
        f32::from_bits(self.download_pct.load(Ordering::SeqCst))
    }

    pub fn is_downloading(&self) -> bool {
        self.downloading.load(Ordering::SeqCst)
    }

    fn set_error(&self, error: Option<String>) {
        if let Ok(mut inner) = self.inner.write() {
            inner.last_error = error;
        }
    }

    /// Record an error only while `model_id` is still the resolved engine, so a
    /// late failure from a swapped-out endpoint/model cannot paint the current
    /// one red.
    fn set_error_for(&self, model_id: &str, error: Option<String>) {
        if let Ok(mut inner) = self.inner.write() {
            if inner.key == model_id {
                inner.last_error = error;
            }
        }
    }

    /// Resolve (and cache) the embedder for these settings. Loading the model
    /// is expensive; a switch of engine/model rebuilds exactly once, offloaded
    /// onto a blocking worker thread with single-flight coordination.
    pub async fn embedder(&self, settings: &EmbeddingSettings) -> Option<Arc<dyn Embedder>> {
        #[cfg(feature = "builtin-embeddings")]
        let slot = settings.active_base_slot();
        #[cfg(feature = "builtin-embeddings")]
        let loader = Some(move |model_dir: PathBuf| {
            if !slot.is_ready(&model_dir) {
                BuiltinLoadOutcome::MissingFiles
            } else {
                match BuiltinE5Embedder::load_slot(&model_dir, slot) {
                    Ok(embedder) => {
                        BuiltinLoadOutcome::Loaded(Arc::new(embedder) as Arc<dyn Embedder>)
                    }
                    Err(e) => BuiltinLoadOutcome::Failed(e.to_string()),
                }
            }
        });
        #[cfg(not(feature = "builtin-embeddings"))]
        let loader: Option<fn(PathBuf) -> BuiltinLoadOutcome> = None;

        self.embedder_with_builtin_loader(settings, loader).await
    }

    async fn embedder_with_builtin_loader<F>(
        &self,
        settings: &EmbeddingSettings,
        builtin_loader: Option<F>,
    ) -> Option<Arc<dyn Embedder>>
    where
        F: FnOnce(PathBuf) -> BuiltinLoadOutcome + Send + 'static,
    {
        let key = settings.model_id();
        if let Ok(inner) = self.inner.read() {
            if inner.key == key {
                return inner.embedder.clone();
            }
        }

        let _load_guard = self.load_lock.lock().await;

        // Re-check under the single-flight lock and snapshot `generation`
        // before releasing the read guard so any subsequent `invalidate()`
        // is guaranteed to bump `generation` above our snapshot.
        let generation = match self.inner.read() {
            Ok(inner) => {
                if inner.key == key {
                    return inner.embedder.clone();
                }
                self.generation.load(Ordering::SeqCst)
            }
            Err(_) => self.generation.load(Ordering::SeqCst),
        };

        let built = match settings.engine.as_str() {
            "builtin" => match builtin_loader {
                Some(loader) => {
                    let model_dir = self.model_dir.clone();
                    match tokio::task::spawn_blocking(move || loader(model_dir)).await {
                        Ok(BuiltinLoadOutcome::MissingFiles) => {
                            // Not an error: the model is downloaded on demand. Do
                            // NOT cache this `None` — a concurrent download may
                            // finish right after the check, and a cached miss would
                            // keep the engine unusable for the rest of the session.
                            self.invalidate();
                            return None;
                        }
                        Ok(BuiltinLoadOutcome::Loaded(embedder)) => Some(embedder),
                        Ok(BuiltinLoadOutcome::Failed(err)) => {
                            if let Ok(mut inner) = self.inner.write() {
                                if self.generation.load(Ordering::SeqCst) == generation {
                                    inner.key = key;
                                    inner.embedder = None;
                                    inner.last_error = Some(err);
                                }
                            }
                            return None;
                        }
                        Err(join_err) => {
                            // Same atomic check-and-write as the `Failed` arm:
                            // an `invalidate()` that lands between the check
                            // and the write must not leave this error on the
                            // freshly reset manager.
                            if let Ok(mut inner) = self.inner.write() {
                                if self.generation.load(Ordering::SeqCst) == generation {
                                    inner.last_error = Some(
                                        AppError::coded_detail(
                                            "embeddingModelLoadFailed",
                                            join_err.to_string(),
                                        )
                                        .to_string(),
                                    );
                                }
                            }
                            return None;
                        }
                    }
                }
                None => {
                    let _ = &self.model_dir;
                    None
                }
            },
            "ollama" => Some(Arc::new(OllamaEmbedder::new(
                &settings.ollama_url,
                &settings.ollama_model,
                self.http.clone(),
            )) as Arc<dyn Embedder>),
            _ => None,
        };
        // Published only if no `invalidate()` landed while the model loaded;
        // a stale load must neither replace the embedder nor clear the vector
        // cache that a newer resolution may already have warmed.
        let mut switched = false;
        if let Ok(mut inner) = self.inner.write() {
            if self.generation.load(Ordering::SeqCst) == generation {
                if inner.key != key {
                    switched = true;
                }
                inner.key = key;
                inner.embedder = built.clone();
                if built.is_some() {
                    inner.last_error = None;
                }
            }
        }
        if switched {
            self.clear_vector_cache();
        }
        built
    }

    pub fn invalidate(&self) {
        if let Ok(mut inner) = self.inner.write() {
            self.generation.fetch_add(1, Ordering::SeqCst);
            inner.key.clear();
            inner.embedder = None;
        } else {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
        self.clear_vector_cache();
    }

    /// Clear the cached [`FlatVectorIndex`] together with the stamps that
    /// vouched for it, so the next lookup reloads from SQLite.
    pub fn clear_vector_cache(&self) {
        self.cache_write().clear();
    }

    /// How often this manager streamed `article_embeddings` rows into an index.
    #[doc(hidden)]
    pub fn vector_cache_loads(&self) -> usize {
        self.cache_loads.load(Ordering::SeqCst)
    }

    /// Write-through for a batch of article vectors that was just committed.
    ///
    /// `before` and `after` are [`db::EmbeddingTableToken`]s read in the batch's
    /// own transaction, just before and just after it wrote. A warm index that
    /// still describes exactly the pre-batch rows (`before`) is extended in
    /// place and re-stamped as describing `after`, so the next lookup needs no
    /// reload although the commit moved the loader's `data_version`. Anything
    /// else leaves the cache as it is, with stale stamps that force a reload:
    /// a cold cache, a warm index that is already behind, another writer that
    /// touched the table after this batch committed, or a vector the index
    /// cannot hold (a different dimension). The cache never ends up claiming
    /// rows it does not hold.
    pub fn upsert_cached_vectors(
        &self,
        model_id: &str,
        items: &[(i64, Vec<f32>)],
        before: &db::EmbeddingTableToken,
        after: &db::EmbeddingTableToken,
    ) {
        if items.is_empty() {
            return;
        }
        // No lookup has opened a loader yet, so no index can be warm.
        let mut slot = self.loader_slot();
        let stamps = slot.as_mut().and_then(|loader| {
            db::embedding_stamps(&loader.conn, model_id)
                .ok()
                .filter(|(_, token)| token == after)
        });
        drop(slot);
        let Some((data_version, _)) = stamps else {
            return;
        };
        let mut cache = self.cache_write();
        if !cache.holds(model_id, before) {
            return;
        }
        let Some(index) = cache.index.as_mut() else {
            return;
        };
        if items
            .iter()
            .all(|(article_id, vector)| index.upsert(*article_id, vector))
        {
            cache.data_version = Some(data_version);
            cache.token = Some(after.clone());
        }
    }

    /// Run `f` against the cached [`FlatVectorIndex`] for `model_id`, loading it
    /// from SQLite on the first call and reloading whenever the stored rows may
    /// have changed: `model_id` switched, another connection or process
    /// committed, or [`Self::invalidate`] ran.
    ///
    /// The index always comes from a committed state at least as new as the
    /// caller's own snapshot, and it can be newer. Rows the caller cannot see
    /// are harmless: every candidate is validated against the caller's
    /// transaction by the search code before it reaches a result.
    ///
    /// Locks: the loader is held for the version check and for a reload (which
    /// makes cold loads single-flight), never while `f` runs; the cache's read
    /// guard is held across `f` so a concurrent write-through cannot move the
    /// buffer under it. Order is always loader, then cache.
    pub fn with_vector_index<R>(
        &self,
        conn: &Connection,
        model_id: &str,
        f: impl FnOnce(&FlatVectorIndex) -> AppResult<R>,
    ) -> AppResult<R> {
        let mut slot = self.loader_for(conn);
        let Some(loader) = slot.as_mut().map(|loader| &loader.conn) else {
            drop(slot);
            return self.uncached_vector_index(conn, model_id, f);
        };

        // Fast path. `data_version` goes first: it costs a pragma, and when
        // nothing was committed since the index was stamped that settles it.
        // Only a change is worth the covering-index scan behind the token.
        let mut data_version = db::data_version(loader)?;
        if Some(data_version) != self.cache_read().data_version {
            let (stamped, token) = db::embedding_stamps(loader, model_id)?;
            data_version = stamped;
            let mut cache = self.cache_write();
            if cache.holds(model_id, &token) {
                // Something was committed, but not in these rows.
                cache.data_version = Some(data_version);
            }
        }
        {
            // Checked and used under one guard: the index cannot be swapped
            // for another model's between the two.
            let cache = self.cache_read();
            let warm = cache.index.as_ref().filter(|index| {
                index.model_id() == model_id && cache.data_version == Some(data_version)
            });
            if let Some(index) = warm {
                drop(slot);
                return f(index);
            }
        }

        // Slow path. Version, token and rows come from one read snapshot of
        // the loader, so the stamps can never describe a state other than the
        // one that was loaded.
        let snapshot = db::load_embedding_index_snapshot(loader, model_id)?;
        drop(slot);
        self.cache_loads.fetch_add(1, Ordering::SeqCst);
        {
            let mut cache = self.cache_write();
            cache.index = Some(snapshot.index);
            cache.data_version = Some(snapshot.data_version);
            cache.token = Some(snapshot.token);
        }
        {
            let cache = self.cache_read();
            if let Some(index) = cache
                .index
                .as_ref()
                .filter(|index| index.model_id() == model_id)
            {
                return f(index);
            }
        }
        // A concurrent `invalidate()` or model switch cleared or replaced the
        // index between installing and scoring: load once more, unshared, so
        // this call still answers.
        self.uncached_vector_index(conn, model_id, f)
    }

    /// Serve `f` from a private, one-off load on `conn`'s own snapshot.
    fn uncached_vector_index<R>(
        &self,
        conn: &Connection,
        model_id: &str,
        f: impl FnOnce(&FlatVectorIndex) -> AppResult<R>,
    ) -> AppResult<R> {
        let index = db::load_flat_embeddings_for_model(conn, model_id)?;
        self.cache_loads.fetch_add(1, Ordering::SeqCst);
        f(&index)
    }

    fn loader_slot(&self) -> std::sync::MutexGuard<'_, Option<VectorLoader>> {
        self.vector_loader
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The loader for `conn`'s database file: opened on first use, reopened
    /// when a later call names a different file. `None` when `conn` has no
    /// database file to share (an in-memory or URI database) or it cannot be
    /// opened; such callers are served by uncached loads.
    fn loader_for(&self, conn: &Connection) -> std::sync::MutexGuard<'_, Option<VectorLoader>> {
        let mut slot = self.loader_slot();
        let path = conn.path().map(Path::new).filter(|path| path.is_file());
        if slot.as_ref().map(|loader| loader.path.as_path()) != path {
            *slot = path.and_then(|path| {
                db::open_reader(path).ok().map(|conn| VectorLoader {
                    path: path.to_path_buf(),
                    conn,
                })
            });
        }
        slot
    }

    fn cache_read(&self) -> std::sync::RwLockReadGuard<'_, VectorCacheState> {
        match self.vector_cache.read() {
            Ok(guard) => guard,
            Err(poisoned) => {
                // A panic left the lock poisoned and the state half-updated.
                // The cache is only an optimisation: drop what it holds, lift
                // the poison and continue cold rather than fail every search.
                drop(poisoned);
                self.cache_write().clear();
                self.vector_cache
                    .read()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
            }
        }
    }

    fn cache_write(&self) -> std::sync::RwLockWriteGuard<'_, VectorCacheState> {
        match self.vector_cache.write() {
            Ok(guard) => guard,
            Err(poisoned) => {
                self.vector_cache.clear_poison();
                let mut guard = poisoned.into_inner();
                guard.clear();
                guard
            }
        }
    }

    pub fn status(
        &self,
        settings: &EmbeddingSettings,
        indexed_count: i64,
        total_eligible: i64,
    ) -> EmbeddingIndexStatus {
        let last_error = self
            .inner
            .read()
            .ok()
            .and_then(|inner| inner.last_error.clone());
        EmbeddingIndexStatus {
            engine: settings.engine.clone(),
            model_id: settings.model_id(),
            builtin_supported: cfg!(feature = "builtin-embeddings"),
            model_ready: match settings.engine.as_str() {
                "builtin" => {
                    cfg!(feature = "builtin-embeddings")
                        && settings.active_base_slot().is_ready(&self.model_dir)
                }
                "ollama" => true,
                _ => false,
            },
            downloading: self.is_downloading(),
            download_pct: self.download_pct(),
            indexed_count,
            total_eligible,
            paused: self.is_paused(),
            last_error,
        }
    }

    /// Build the full linked overview snapshot for the 3-tier Semantic Settings UI.
    pub fn overview(
        &self,
        settings: &EmbeddingSettings,
        indexed_count: i64,
        total_eligible: i64,
        inventory: &[(String, i64, usize)],
    ) -> SemanticOverviewStatus {
        let active_model_id = settings.model_id();
        let active_downloading_slot = self.downloading_slot();
        let last_error = self
            .inner
            .read()
            .ok()
            .and_then(|inner| inner.last_error.clone());

        let mut total_disk_bytes = 0u64;
        let models: Vec<SemanticModelStatus> = SemanticModelSlot::ALL
            .iter()
            .map(|&slot| {
                let spec = slot.spec();
                let disk_bytes = slot.disk_bytes(&self.model_dir);
                total_disk_bytes = total_disk_bytes.saturating_add(disk_bytes);
                SemanticModelStatus {
                    slot,
                    model_id: spec.model_id.to_string(),
                    display_name: spec.display_name.to_string(),
                    repo_id: spec.repo_id.to_string(),
                    dim: spec.dim,
                    approx_size_mb: spec.approx_size_mb,
                    license: spec.license.to_string(),
                    requires_gemma_notice: spec.requires_gemma_notice,
                    is_reranker: spec.is_reranker,
                    ready: slot.is_ready(&self.model_dir),
                    downloading: self.is_downloading() && active_downloading_slot == Some(slot),
                    disk_bytes,
                }
            })
            .collect();

        // Detect vectors indexed by a *different* base model/dimension (e.g.
        // switching Speed 384d <-> Balanced 768d, or upgrading from legacy E5).
        let previous_other = inventory
            .iter()
            .find(|(mid, count, _)| *count > 0 && requires_index_rebuild(mid, &active_model_id));
        let (previous_indexed_model_id, previous_indexed_count, previous_indexed_dim) =
            match previous_other {
                Some((mid, count, dim)) => (Some(mid.clone()), *count, Some(*dim)),
                None => (None, 0, None),
            };
        let needs_rebuild = settings.engine != "disabled"
            && previous_indexed_count > 0
            && indexed_count < total_eligible;

        let model_ready = match settings.engine.as_str() {
            "builtin" => {
                cfg!(feature = "builtin-embeddings")
                    && settings.active_base_slot().is_ready(&self.model_dir)
            }
            "ollama" => true,
            _ => false,
        };
        let reranker_ready = cfg!(feature = "builtin-embeddings")
            && SemanticModelSlot::RerankerQuality.is_ready(&self.model_dir);

        SemanticOverviewStatus {
            engine: settings.engine.clone(),
            preset: settings.preset,
            model_id: active_model_id,
            dim: settings.dim(),
            builtin_supported: cfg!(feature = "builtin-embeddings"),
            model_ready,
            downloading: self.is_downloading(),
            downloading_slot: active_downloading_slot,
            download_pct: self.download_pct(),
            indexed_count,
            total_eligible,
            paused: self.is_paused(),
            last_error,
            reranker_enabled: settings.reranker_enabled,
            reranker_ready,
            reranker_loaded: self.reranker.is_loaded(),
            needs_rebuild,
            previous_indexed_model_id,
            previous_indexed_count,
            previous_indexed_dim,
            total_disk_bytes,
            models,
        }
    }

    /// Stream one model slot's files into its subdirectory under `model_dir`,
    /// verifying SHA-256 when pinned and reporting progress `0..=100`.
    pub async fn download_slot_with_progress<F: Fn(f32)>(
        &self,
        slot: SemanticModelSlot,
        on_progress: F,
    ) -> AppResult<()> {
        if self.downloading.swap(true, Ordering::SeqCst) {
            return Err(AppError::code("embeddingDownloadInProgress"));
        }
        let _guard = DownloadFlagGuard {
            flag: &self.downloading,
            slot: &self.downloading_slot,
        };
        if let Ok(mut ds) = self.downloading_slot.write() {
            *ds = Some(slot);
        }
        self.download_pct.store(0f32.to_bits(), Ordering::SeqCst);
        self.set_error(None);
        on_progress(0.0);

        let result = self.download_slot_inner(slot, &on_progress).await;
        match &result {
            Ok(()) => {
                self.download_pct.store(100f32.to_bits(), Ordering::SeqCst);
                on_progress(100.0);
                self.invalidate();
                self.wake.notify_waiters();
            }
            Err(e) => self.set_error(Some(e.to_string())),
        }
        result
    }

    async fn download_slot_inner<F: Fn(f32)>(
        &self,
        slot: SemanticModelSlot,
        on_progress: &F,
    ) -> AppResult<()> {
        let spec = slot.spec();
        let target_dir = slot.resolve_dir(&self.model_dir);
        tokio::fs::create_dir_all(&target_dir)
            .await
            .map_err(|e| AppError::coded_detail("embeddingModelIoFailed", e.to_string()))?;

        let total: u64 = spec
            .files
            .iter()
            .map(|f| f.expected_bytes)
            .sum::<u64>()
            .max(1);
        let mut already = 0u64;
        for file in spec.files {
            let written = self
                .download_file_to_dir(
                    &target_dir,
                    file.url,
                    file.local_name,
                    file.sha256,
                    total,
                    already,
                    on_progress,
                )
                .await?;
            already = already.saturating_add(written);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_file_to_dir<F: Fn(f32)>(
        &self,
        target_dir: &Path,
        url: &str,
        file_name: &str,
        expected_sha: Option<&str>,
        total: u64,
        already: u64,
        on_progress: &F,
    ) -> AppResult<u64> {
        let target = target_dir.join(file_name);
        let part = target_dir.join(format!("{file_name}.part"));
        let mut cleanup = PartCleanup {
            path: part.clone(),
            armed: true,
        };
        let result: AppResult<u64> = async {
            let mut response = self.http.get(url).send().await?;
            if !response.status().is_success() {
                return Err(AppError::coded_detail(
                    "embeddingDownloadHttpFailed",
                    format!("HTTP {} ({file_name})", response.status()),
                ));
            }
            let mut file = tokio::fs::File::create(&part)
                .await
                .map_err(|e| AppError::coded_detail("embeddingModelIoFailed", e.to_string()))?;
            let mut hasher = Sha256::new();
            let mut written = 0u64;
            while let Some(chunk) = response.chunk().await? {
                hasher.update(&chunk);
                file.write_all(&chunk)
                    .await
                    .map_err(|e| AppError::coded_detail("embeddingModelIoFailed", e.to_string()))?;
                written += chunk.len() as u64;
                let pct = ((already + written) as f32 / total as f32 * 100.0).clamp(0.0, 100.0);
                self.download_pct.store(pct.to_bits(), Ordering::SeqCst);
                on_progress(pct);
            }
            file.flush()
                .await
                .map_err(|e| AppError::coded_detail("embeddingModelIoFailed", e.to_string()))?;
            drop(file);
            if written == 0 {
                return Err(AppError::coded_detail(
                    "embeddingChecksumMismatch",
                    file_name,
                ));
            }
            if let Some(expected) = expected_sha {
                let digest = hasher
                    .finalize()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                if digest != expected {
                    return Err(AppError::coded_detail(
                        "embeddingChecksumMismatch",
                        file_name,
                    ));
                }
            }
            tokio::fs::rename(&part, &target)
                .await
                .map_err(|e| AppError::coded_detail("embeddingModelIoFailed", e.to_string()))?;
            Ok(written)
        }
        .await;
        if result.is_ok() {
            cleanup.armed = false;
        }
        result
    }

    /// Delete one model slot's local files from disk to reclaim storage.
    pub fn delete_slot(&self, slot: SemanticModelSlot) -> AppResult<()> {
        let spec = slot.spec();
        let dir = slot.resolve_dir(&self.model_dir);
        if spec.subdir.is_empty() {
            for f in spec.files {
                let path = dir.join(f.local_name);
                if path.exists() {
                    std::fs::remove_file(&path).map_err(|e| {
                        AppError::coded_detail("embeddingModelDeleteFailed", e.to_string())
                    })?;
                }
            }
        } else if dir.exists() {
            std::fs::remove_dir_all(&dir)
                .map_err(|e| AppError::coded_detail("embeddingModelDeleteFailed", e.to_string()))?;
        }
        self.invalidate();
        Ok(())
    }

    /// Stream the default built-in model files into `model_dir`, verifying SHA-256.
    pub async fn download_builtin(&self) -> AppResult<()> {
        self.download_builtin_with_progress(&EmbeddingSettings::default(), |_| {})
            .await
    }

    /// Same as [`Self::download_builtin`], downloading the active preset's base
    /// model slot and reporting total progress 0..=100 to the caller (the
    /// desktop app forwards it to the webview).
    pub async fn download_builtin_with_progress<F: Fn(f32)>(
        &self,
        settings: &EmbeddingSettings,
        on_progress: F,
    ) -> AppResult<()> {
        self.download_slot_with_progress(settings.active_base_slot(), on_progress)
            .await
    }

    pub fn delete_builtin(&self) -> AppResult<()> {
        for slot in [
            SemanticModelSlot::BaseSpeed,
            SemanticModelSlot::BaseBalanced,
            SemanticModelSlot::LegacyE5,
        ] {
            self.delete_slot(slot)?;
        }
        Ok(())
    }

    /// Embed one query using the active engine/preset's prompt template.
    pub async fn embed_query(&self, settings: &EmbeddingSettings, query: &str) -> Option<Vec<f32>> {
        let key = settings.model_id();
        let embedder = self.embedder(settings).await?;
        let input = build_query_input_for_settings(query, settings);
        match embedder.embed_batch(&[input]).await {
            Ok(mut vectors) => vectors.pop(),
            Err(e) => {
                self.set_error_for(&key, Some(e.to_string()));
                None
            }
        }
    }

    /// Embed one article using section-weighted pooling (`Title×3 + Lead×2 + Body×1`)
    /// on boilerplate-stripped text, returning a single L2-normalized vector.
    pub async fn embed_weighted_article(
        &self,
        settings: &EmbeddingSettings,
        title: &str,
        feed_title: &str,
        cleaned_body: &str,
    ) -> AppResult<Vec<f32>> {
        let mut results = self
            .embed_weighted_articles(settings, &[(title, feed_title, cleaned_body)])
            .await?;
        Ok(results.pop().unwrap_or_default())
    }

    /// Embed a batch of articles using section-weighted pooling
    /// (`Title×3 + Lead×2 + Body×1`) on boilerplate-stripped text in a single
    /// batched `embed_passages` call, returning one L2-normalized vector per
    /// input article (or an empty vector if an article could not be embedded).
    pub async fn embed_weighted_articles(
        &self,
        settings: &EmbeddingSettings,
        articles: &[(&str, &str, &str)],
    ) -> AppResult<Vec<Vec<f32>>> {
        if articles.is_empty() {
            return Ok(Vec::new());
        }
        let style = settings.prompt_style();
        let mut flat_inputs: Vec<String> = Vec::with_capacity(articles.len() * 3);
        // Per article: (start_idx, Vec<segment_kind>) where 0=title, 1=lead, 2=body, 3=fallback
        let mut spans: Vec<(usize, Vec<u8>)> = Vec::with_capacity(articles.len());

        for &(title, feed_title, cleaned_body) in articles {
            let start = flat_inputs.len();
            let sections = build_weighted_sections(title, cleaned_body);
            let mut tags = Vec::with_capacity(3);
            if !sections.title.is_empty() {
                flat_inputs.push(format_passage_for_style(
                    &sections.title,
                    feed_title,
                    "",
                    style,
                ));
                tags.push(0u8);
            }
            if !sections.lead.is_empty() {
                flat_inputs.push(format_passage_for_style(
                    "",
                    feed_title,
                    &sections.lead,
                    style,
                ));
                tags.push(1u8);
            }
            if !sections.body.is_empty() {
                flat_inputs.push(format_passage_for_style(
                    "",
                    feed_title,
                    &sections.body,
                    style,
                ));
                tags.push(2u8);
            }
            if tags.is_empty() {
                flat_inputs.push(build_passage_input_for_settings(
                    title,
                    feed_title,
                    cleaned_body,
                    settings,
                ));
                tags.push(3u8);
            }
            spans.push((start, tags));
        }

        let flat_vecs = self.embed_passages(settings, &flat_inputs).await?;
        let mut out = Vec::with_capacity(articles.len());
        for (start, tags) in spans {
            let mut title_v: Option<&[f32]> = None;
            let mut lead_v: Option<&[f32]> = None;
            let mut body_v: Option<&[f32]> = None;
            let mut fallback_v: Option<&[f32]> = None;
            for (offset, tag) in tags.into_iter().enumerate() {
                let Some(v) = flat_vecs.get(start + offset) else {
                    continue;
                };
                if v.is_empty() {
                    continue;
                }
                match tag {
                    0 => title_v = Some(v.as_slice()),
                    1 => lead_v = Some(v.as_slice()),
                    2 => body_v = Some(v.as_slice()),
                    _ => fallback_v = Some(v.as_slice()),
                }
            }
            let pooled = if let Some(fb) = fallback_v {
                fb.to_vec()
            } else {
                pool_weighted_vectors(title_v, lead_v, body_v).unwrap_or_default()
            };
            out.push(pooled);
        }
        Ok(out)
    }

    /// Embed a batch of passages for indexing. The result is aligned with
    /// `passages`: an empty vector marks one passage that could not be embedded
    /// while the rest of the batch succeeded (Ollama rejects a whole request for
    /// one bad input, so a failed batch is retried item by item).
    pub async fn embed_passages(
        &self,
        settings: &EmbeddingSettings,
        passages: &[String],
    ) -> AppResult<Vec<Vec<f32>>> {
        let key = settings.model_id();
        let embedder = self
            .embedder(settings)
            .await
            .ok_or_else(|| AppError::code("embeddingModelNotReady"))?;
        match embedder.embed_batch(passages).await {
            Ok(vectors) => {
                self.set_error_for(&key, None);
                Ok(vectors)
            }
            Err(batch_err) => {
                // One poison passage must not stall the whole index: retry one
                // at a time and keep the survivors. Two consecutive failures
                // mean the engine itself is down, so stop instead of hammering
                // it once per article.
                let mut vectors = Vec::with_capacity(passages.len());
                let mut streak = 0usize;
                let mut succeeded = 0usize;
                for passage in passages {
                    match embedder.embed_batch(std::slice::from_ref(passage)).await {
                        Ok(mut one) if one.len() == 1 => {
                            vectors.push(one.pop().unwrap_or_default());
                            streak = 0;
                            succeeded += 1;
                        }
                        Ok(_) | Err(_) => {
                            vectors.push(Vec::new());
                            streak += 1;
                            if streak >= 2 {
                                self.set_error_for(&key, Some(batch_err.to_string()));
                                return Err(batch_err);
                            }
                        }
                    }
                }
                if succeeded == 0 {
                    // A one-item batch never reaches the two-failure cutoff, but
                    // a total miss is still an engine failure, not "nothing to do".
                    self.set_error_for(&key, Some(batch_err.to_string()));
                    return Err(batch_err);
                }
                self.set_error_for(&key, None);
                Ok(vectors)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    #[test]
    fn embedding_blob_roundtrip_and_l2_normalize() {
        let mut vec = vec![3.0f32, 4.0];
        l2_normalize(&mut vec);
        assert!((dot_product(&vec, &vec) - 1.0).abs() < 1e-6);

        let encoded = encode_f32_le(&vec);
        let decoded = decode_f32_le(&encoded).expect("valid blob");
        assert_eq!(vec, decoded);
        assert!(decode_f32_le(&[1, 2, 3]).is_none());
        // Different dimensions never produce a bogus dot product.
        assert_eq!(dot_product(&[1.0, 0.0], &[1.0]), 0.0);
    }

    #[test]
    fn dot_product_unrolled_matches_scalar_reference() {
        for len in [0usize, 1, 7, 8, 9, 15, 16, 17, BUILTIN_E5_DIM] {
            let a: Vec<f32> = (0..len).map(|i| ((i as f32) * 0.13).sin()).collect();
            let b: Vec<f32> = (0..len).map(|i| ((i as f32) * 0.29).cos()).collect();
            let expected: f32 = a.iter().zip(&b).map(|(x, y)| x * y).sum();
            let actual = dot_product(&a, &b);
            assert!(
                (actual - expected).abs() < 1e-4,
                "len={len}: actual={actual} expected={expected}"
            );
        }
    }

    #[test]
    fn content_hash_changes_when_body_changes() {
        let first = content_hash_for_embedding("Title", "Feed", "old body");
        let second = content_hash_for_embedding("Title", "Feed", "new body");
        assert_ne!(first, second);
        assert_eq!(
            first,
            content_hash_for_embedding("Title", "Feed", "old body")
        );
        // A feed rename changes the passage input, so the hash must change too.
        assert_ne!(
            first,
            content_hash_for_embedding("Title", "Renamed Feed", "old body")
        );
        // Only the first 1200 chars are embedded, so later edits don't count.
        let prefix = "x".repeat(1200);
        assert_eq!(
            content_hash_for_embedding("Title", "Feed", &format!("{prefix}old")),
            content_hash_for_embedding("Title", "Feed", &format!("{prefix}new"))
        );
    }

    #[test]
    fn e5_prefixes_are_applied() {
        assert_eq!(build_query_input("  端侧推理 ", true), "query: 端侧推理");
        assert_eq!(build_query_input("redis", false), "redis");
        assert!(build_passage_input("T", "Feed", "body", true).starts_with("passage: "));
        assert_eq!(
            build_passage_input("T", "Feed", "body", false),
            "T — Feed\nbody"
        );
    }

    #[test]
    fn flat_vector_index_upsert_overwrite_and_dim_guard() {
        let mut idx = FlatVectorIndex::new("test-model", 0);
        assert!(idx.is_empty());
        assert_eq!(idx.dim(), 0);
        assert!(!idx.upsert(1, &[]));

        assert!(idx.upsert(10, &[1.0, 0.0, 0.0]));
        assert_eq!(idx.dim(), 3);
        assert_eq!(idx.len(), 1);
        assert_eq!(idx.vector_for(10), Some(&[1.0, 0.0, 0.0][..]));

        assert!(idx.upsert(20, &[0.0, 1.0, 0.0]));
        assert_eq!(idx.len(), 2);
        assert_eq!(idx.data().len(), 6);

        // Overwrite existing slot in place without growing buffer.
        assert!(idx.upsert(10, &[0.0, 0.0, 1.0]));
        assert_eq!(idx.len(), 2);
        assert_eq!(idx.data().len(), 6);
        assert_eq!(idx.vector_for(10), Some(&[0.0, 0.0, 1.0][..]));
        assert_eq!(idx.vector_for(20), Some(&[0.0, 1.0, 0.0][..]));

        // Dimension mismatch is rejected without mutating index.
        assert!(!idx.upsert(30, &[1.0, 0.0]));
        assert_eq!(idx.len(), 2);
        assert!(idx.vector_for(30).is_none());

        // An index sized for `capacity` rows allocates its contiguous buffer
        // once, when the first row fixes the dimension, and keeps it while
        // rows arrive: nothing is reallocated or copied during a bulk load.
        let mut sized = FlatVectorIndex::with_capacity("sized", 0, 100);
        assert!(sized.upsert(1, &[1.0, 2.0, 3.0, 4.0]));
        let buffer = sized.data().as_ptr();
        for id in 2..=100 {
            assert!(sized.push_raw_blob(id, 4, &encode_f32_le(&[0.0, 0.0, 0.0, 1.0])));
        }
        assert_eq!(sized.dim(), 4);
        assert_eq!(sized.len(), 100);
        assert_eq!(sized.data().len(), 400);
        assert_eq!(
            sized.data().as_ptr(),
            buffer,
            "buffer moved while loading within capacity"
        );
        assert_eq!(sized.vector_for(100), Some(&[0.0, 0.0, 0.0, 1.0][..]));
        // Beyond the first row, a blob of another dimension is still refused.
        assert!(!sized.push_raw_blob(101, 3, &encode_f32_le(&[1.0, 0.0, 0.0])));
        assert_eq!(sized.len(), 100);
    }

    #[test]
    fn load_flat_embeddings_skips_corrupt_and_mismatched_rows() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("flat-load.db");
        let conn = db::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://a.example/feed', 'a')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let add = |guid: &str| -> i64 {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
                 VALUES (?1, ?2, ?2, 'body', '<p>body</p>', datetime('now'), 0, 0)",
                rusqlite::params![feed_id, guid],
            )
            .unwrap();
            conn.last_insert_rowid()
        };
        let a1 = add("a1");
        let a2 = add("a2");
        let a3 = add("a3");
        let a4 = add("a4");
        let a5 = add("a5");

        let model = "m1";
        let insert_raw = |id: i64, dim: i64, blob: &[u8]| {
            conn.execute(
                "INSERT INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                 VALUES (?1, ?2, ?3, 'h', ?4)",
                rusqlite::params![id, model, dim, blob],
            )
            .unwrap();
        };
        // Valid 2d row establishes index dim = 2.
        insert_raw(a1, 2, &encode_f32_le(&[1.0, 0.0]));
        // Non-multiple-of-4 blob -> skipped.
        insert_raw(a2, 2, &[1, 2, 3, 4, 5]);
        // Multiple of 4, but byte len != dim * 4 -> skipped.
        insert_raw(a3, 2, &encode_f32_le(&[1.0, 0.0, 0.0]));
        // Different dim from established index dim -> skipped.
        insert_raw(a4, 3, &encode_f32_le(&[1.0, 0.0, 0.0]));
        // Second valid 2d row -> kept.
        insert_raw(a5, 2, &encode_f32_le(&[0.0, 1.0]));

        let flat = db::load_flat_embeddings_for_model(&conn, model).unwrap();
        assert_eq!(flat.dim(), 2);
        assert_eq!(flat.len(), 2);
        assert_eq!(flat.data().len(), 4);
        assert_eq!(flat.vector_for(a1), Some(&[1.0, 0.0][..]));
        assert_eq!(flat.vector_for(a5), Some(&[0.0, 1.0][..]));
        assert!(flat.vector_for(a2).is_none());
        assert!(flat.vector_for(a3).is_none());
        assert!(flat.vector_for(a4).is_none());
    }

    /// A file-backed, migrated database with one feed (id 1, title `a`).
    struct CacheDb {
        dir: tempfile::TempDir,
        path: PathBuf,
    }

    impl CacheDb {
        fn new(tag: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(format!("{tag}.db"));
            let conn = db::open(&path).unwrap();
            conn.execute(
                "INSERT INTO feeds(feed_url, title) VALUES ('https://a.example/feed', 'a')",
                [],
            )
            .unwrap();
            Self { dir, path }
        }

        fn writer(&self) -> Connection {
            db::open(&self.path).unwrap()
        }

        fn reader(&self) -> Connection {
            db::open_reader(&self.path).unwrap()
        }

        fn manager(&self) -> EmbeddingManager {
            EmbeddingManager::new(self.dir.path().join("models"), reqwest::Client::new())
        }
    }

    /// Article `guid` (also its title) with body `body`, and the content hash
    /// an embedding row must carry to count as current.
    fn add_article(conn: &Connection, guid: &str) -> (i64, String) {
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
             VALUES (1, ?1, ?1, 'body', '<p>body</p>', datetime('now'), 0, 0)",
            params![guid],
        )
        .unwrap();
        (
            conn.last_insert_rowid(),
            content_hash_for_embedding(guid, "a", "body"),
        )
    }

    fn seed_vector(conn: &Connection, id: i64, model: &str, vec: &[f32]) {
        conn.execute(
            "INSERT OR REPLACE INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
             VALUES (?1, ?2, ?3, 'seed', ?4)",
            params![id, model, vec.len() as i64, encode_f32_le(vec)],
        )
        .unwrap();
    }

    fn cache_rows(mgr: &EmbeddingManager, conn: &Connection, model: &str) -> usize {
        mgr.with_vector_index(conn, model, |index| Ok(index.len()))
            .unwrap()
    }

    #[test]
    fn vector_cache_reloads_on_vector_changes_and_survives_unrelated_commits() {
        let cache_db = CacheDb::new("vector-cache");
        let writer = cache_db.writer();
        let (a1, _) = add_article(&writer, "a1");
        let (a2, _) = add_article(&writer, "a2");
        seed_vector(&writer, a1, "m1", &[1.0, 0.0]);
        seed_vector(&writer, a1, "m2", &[0.0, 1.0, 0.0]);
        seed_vector(&writer, a2, "m1", &[0.0, 1.0]);
        let reader = cache_db.reader();
        let mgr = cache_db.manager();

        // Cold call loads once.
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 1);
        // A different reader connection shares it: still one load.
        assert_eq!(cache_rows(&mgr, &cache_db.reader(), "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 1);

        // A commit that does not touch this model's rows (here: marking an
        // article read) moves `PRAGMA data_version`, but the index still
        // describes the table exactly, so it is kept rather than reloaded.
        writer
            .execute("UPDATE articles SET is_read = 1 WHERE id = ?1", params![a1])
            .unwrap();
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 1);

        // A row inserted by another connection (the CLI, say) is picked up.
        let (a3, _) = add_article(&writer, "a3");
        seed_vector(&writer, a3, "m1", &[0.6, 0.8]);
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 3);
        assert_eq!(mgr.vector_cache_loads(), 2);

        // Re-embedding an existing row (same row count) is picked up too.
        seed_vector(&writer, a1, "m1", &[0.8, 0.6]);
        let refreshed = mgr
            .with_vector_index(&reader, "m1", |index| {
                Ok(index.vector_for(a1).map(<[f32]>::to_vec))
            })
            .unwrap();
        assert_eq!(refreshed, Some(vec![0.8, 0.6]));
        assert_eq!(mgr.vector_cache_loads(), 3);

        // Rows removed by a cascade (article deleted) leave the index.
        writer
            .execute("DELETE FROM articles WHERE id = ?1", params![a3])
            .unwrap();
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 4);

        // `invalidate()` drops the index unconditionally.
        mgr.invalidate();
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 5);

        // Switching models swaps the index, and switching back reloads: an
        // index for one model is never used for another.
        let dims = |model: &str| {
            mgr.with_vector_index(&reader, model, |index| Ok((index.dim(), index.len())))
                .unwrap()
        };
        assert_eq!(dims("m2"), (3, 1));
        assert_eq!(mgr.vector_cache_loads(), 6);
        assert_eq!(dims("m1"), (2, 2));
        assert_eq!(mgr.vector_cache_loads(), 7);

        // A model with no rows caches its empty index rather than reloading
        // on every call, and `clear_vector_cache()` alone also forces a
        // reload.
        assert_eq!(dims("m3"), (0, 0));
        assert_eq!(dims("m3"), (0, 0));
        assert_eq!(mgr.vector_cache_loads(), 8);
        mgr.clear_vector_cache();
        assert_eq!(dims("m3"), (0, 0));
        assert_eq!(mgr.vector_cache_loads(), 9);
    }

    #[test]
    fn lookup_from_an_older_snapshot_cannot_roll_the_cache_back() {
        let cache_db = CacheDb::new("snapshot-race");
        let writer = cache_db.writer();
        let (a1, _) = add_article(&writer, "a1");
        seed_vector(&writer, a1, "m1", &[1.0, 0.0]);
        // Two pooled readers: `slow` runs a search whose transaction spans two
        // commits, `fast` searches again on a snapshot that includes both.
        let slow = cache_db.reader();
        let fast = cache_db.reader();
        let mgr = cache_db.manager();

        assert_eq!(cache_rows(&mgr, &slow, "m1"), 1);

        // Commit 1 lands, then `slow` opens its read transaction and takes a
        // snapshot that already includes it.
        let (a3, _) = add_article(&writer, "a3");
        seed_vector(&writer, a3, "m1", &[0.0, 1.0]);
        let tx_slow = slow.unchecked_transaction().unwrap();
        tx_slow
            .query_row("SELECT count(*) FROM articles", [], |_| Ok(()))
            .unwrap();

        // Commit 2 lands while `slow` still holds that (now older) snapshot.
        let (a2, _) = add_article(&writer, "a2");
        seed_vector(&writer, a2, "m1", &[0.6, 0.8]);

        // A search on a fresh snapshot loads all three rows (second load:
        // `slow`'s first lookup above was the first).
        assert_eq!(cache_rows(&mgr, &fast, "m1"), 3);
        assert_eq!(mgr.vector_cache_loads(), 2);

        // `slow` reaches its vector phase. Its own snapshot only knows two
        // rows, and whatever it does must not unsee the third for `fast`.
        let seen_by_slow = cache_rows(&mgr, &tx_slow, "m1");
        assert!(
            seen_by_slow >= 2,
            "`slow` must at least see the rows of its own snapshot, saw {seen_by_slow}"
        );
        assert_eq!(mgr.vector_cache_loads(), 2, "no commit: no reload");

        // Regression: `slow` used to overwrite the shared index with its older
        // snapshot while `fast`'s recorded data_version still matched, so this
        // returned 2 until some later commit happened to reload the index.
        assert_eq!(cache_rows(&mgr, &fast, "m1"), 3);
        assert_eq!(mgr.vector_cache_loads(), 2);
        drop(tx_slow);
    }

    #[test]
    fn write_through_extends_only_an_index_that_still_describes_the_table() {
        let cache_db = CacheDb::new("write-through");
        let indexer = cache_db.writer();
        let reader = cache_db.reader();
        let mgr = cache_db.manager();
        let (a1, hash1) = add_article(&indexer, "a1");
        seed_vector(&indexer, a1, "m1", &[1.0, 0.0]);
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 1);
        let _ = hash1;

        // The indexer's batch, written exactly as the scheduler writes it.
        let batch = |conn: &Connection, items: &[(i64, String, Vec<f32>)]| {
            let items: Vec<(i64, usize, String, Vec<u8>)> = items
                .iter()
                .map(|(id, hash, vec)| (*id, vec.len(), hash.clone(), encode_f32_le(vec)))
                .collect();
            db::upsert_article_embeddings_batch_ids(conn, "m1", &items).unwrap()
        };
        let vector = |index: &FlatVectorIndex, id: i64| index.vector_for(id).map(<[f32]>::to_vec);
        let seen = |ids: &[i64]| {
            mgr.with_vector_index(&reader, "m1", |index| {
                Ok((
                    index.dim(),
                    index.len(),
                    ids.iter().map(|id| vector(index, *id)).collect::<Vec<_>>(),
                ))
            })
            .unwrap()
        };

        // 1. Warm index == pre-batch table: extended in place, no reload.
        let (a2, hash2) = add_article(&indexer, "a2");
        let (a3, hash3) = add_article(&indexer, "a3");
        let write = batch(
            &indexer,
            &[(a2, hash2, vec![0.0, 1.0]), (a3, hash3, vec![0.6, 0.8])],
        );
        assert_eq!(write.ids, vec![a2, a3]);
        assert_eq!(write.before.rows(), 1);
        assert_eq!(write.after.rows(), 3);
        mgr.upsert_cached_vectors(
            "m1",
            &[(a2, vec![0.0, 1.0]), (a3, vec![0.6, 0.8])],
            &write.before,
            &write.after,
        );
        assert_eq!(
            seen(&[a2, a3]),
            (2, 3, vec![Some(vec![0.0, 1.0]), Some(vec![0.6, 0.8])])
        );
        assert_eq!(
            mgr.vector_cache_loads(),
            1,
            "write-through must avoid the reload"
        );

        // 2. Warm index already behind (another writer added a row since it
        // was loaded): extending it would miss that row, so it reloads.
        let (a4, _) = add_article(&indexer, "a4");
        seed_vector(&indexer, a4, "m1", &[1.0, 0.0]);
        let (a5, hash5) = add_article(&indexer, "a5");
        let write = batch(&indexer, &[(a5, hash5, vec![0.8, 0.6])]);
        assert_eq!(write.before.rows(), 4);
        assert_eq!(write.after.rows(), 5);
        mgr.upsert_cached_vectors("m1", &[(a5, vec![0.8, 0.6])], &write.before, &write.after);
        assert_eq!(
            seen(&[a4, a5]),
            (2, 5, vec![Some(vec![1.0, 0.0]), Some(vec![0.8, 0.6])])
        );
        assert_eq!(mgr.vector_cache_loads(), 2);

        // 3. Another writer touches the table after this batch committed:
        // the batch's `after` token no longer describes the table.
        let (a6, hash6) = add_article(&indexer, "a6");
        let write = batch(&indexer, &[(a6, hash6, vec![0.0, 1.0])]);
        let other = cache_db.writer();
        let (a7, _) = add_article(&other, "a7");
        seed_vector(&other, a7, "m1", &[1.0, 0.0]);
        mgr.upsert_cached_vectors("m1", &[(a6, vec![0.0, 1.0])], &write.before, &write.after);
        assert_eq!(seen(&[]).1, 7);
        assert_eq!(mgr.vector_cache_loads(), 3);

        // 4. A vector the index cannot hold (another dimension) is never
        // written through: the stamps stay stale and the lookup reloads the
        // row as the database has it.
        let (a8, hash8) = add_article(&indexer, "a8");
        let write = batch(&indexer, &[(a8, hash8, vec![0.6, 0.8])]);
        mgr.upsert_cached_vectors(
            "m1",
            &[(a8, vec![1.0, 0.0, 0.0])],
            &write.before,
            &write.after,
        );
        assert_eq!(seen(&[a8]), (2, 8, vec![Some(vec![0.6, 0.8])]));
        assert_eq!(mgr.vector_cache_loads(), 4);

        // 5. A cold cache is left cold: the next lookup loads, as always.
        let (a9, hash9) = add_article(&indexer, "a9");
        let write = batch(&indexer, &[(a9, hash9, vec![0.0, 1.0])]);
        mgr.clear_vector_cache();
        mgr.upsert_cached_vectors("m1", &[(a9, vec![0.0, 1.0])], &write.before, &write.after);
        assert!(mgr.vector_cache.read().unwrap().index.is_none());
        assert_eq!(seen(&[a9]), (2, 9, vec![Some(vec![0.0, 1.0])]));
        assert_eq!(mgr.vector_cache_loads(), 5);

        // 6. Vectors for rows the batch did not write are filtered out by the
        //    caller; an empty write is a no-op and never touches the cache.
        mgr.upsert_cached_vectors("m1", &[], &write.before, &write.after);
        assert_eq!(seen(&[]).1, 9);
        assert_eq!(mgr.vector_cache_loads(), 5);
    }

    #[test]
    fn in_memory_database_is_served_by_uncached_loads() {
        // No database file to share: every lookup reads the caller's own
        // connection, so even a write on that same connection (which never
        // moves its `PRAGMA data_version`) is visible on the next lookup.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE article_embeddings (
                article_id   INTEGER NOT NULL,
                model_id     TEXT NOT NULL,
                dim          INTEGER NOT NULL,
                content_hash TEXT NOT NULL,
                vector       BLOB NOT NULL,
                updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
            );",
        )
        .unwrap();
        let seed = |conn: &Connection, id: i64, vec: &[f32]| {
            conn.execute(
                "INSERT OR REPLACE INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                 VALUES (?1, 'm1', ?2, 'h', ?3)",
                params![id, vec.len() as i64, encode_f32_le(vec)],
            )
            .unwrap();
        };
        seed(&conn, 1, &[1.0, 0.0]);
        let dir = tempfile::tempdir().unwrap();
        let mgr = EmbeddingManager::new(dir.path().join("models"), reqwest::Client::new());

        assert_eq!(cache_rows(&mgr, &conn, "m1"), 1);
        seed(&conn, 2, &[0.0, 1.0]);
        assert_eq!(cache_rows(&mgr, &conn, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 2);
        assert!(mgr.vector_cache.read().unwrap().index.is_none());
    }

    /// Doubles as the child-process writer: with `PAPR_TEST_CHILD_DB` set it
    /// adds one `m1` row to that database and returns.
    #[test]
    fn another_process_embedding_commit_forces_a_reload() {
        if let Ok(child_db) = std::env::var("PAPR_TEST_CHILD_DB") {
            let conn = db::open(Path::new(&child_db)).unwrap();
            let (id, _) = add_article(&conn, "from-cli");
            conn.execute(
                "INSERT OR REPLACE INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                 VALUES (?1, 'm1', 2, 'cli', ?2)",
                params![id, encode_f32_le(&[0.0, 1.0])],
            )
            .unwrap();
            return;
        }

        let cache_db = CacheDb::new("other-process");
        let writer = cache_db.writer();
        let (a1, _) = add_article(&writer, "a1");
        seed_vector(&writer, a1, "m1", &[1.0, 0.0]);
        let reader = cache_db.reader();
        let mgr = cache_db.manager();
        assert_eq!(cache_rows(&mgr, &reader, "m1"), 1);

        // A second process (stand-in for `papr-cli` embedding while the app
        // runs) commits a row for the same model.
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "--nocapture",
                "embeddings::tests::another_process_embedding_commit_forces_a_reload",
            ])
            .env("PAPR_TEST_CHILD_DB", &cache_db.path)
            .status()
            .expect("spawn child test process");
        assert!(status.success(), "child writer exited with {status}");

        assert_eq!(cache_rows(&mgr, &reader, "m1"), 2);
        assert_eq!(mgr.vector_cache_loads(), 2);
    }

    struct FakeEmbedder {
        id: String,
    }

    #[async_trait]
    impl Embedder for FakeEmbedder {
        fn model_id(&self) -> &str {
            &self.id
        }
        fn dim(&self) -> usize {
            4
        }
        fn uses_e5_prefix(&self) -> bool {
            true
        }
        async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
            Ok(texts.iter().map(|_| vec![1.0, 0.0, 0.0, 0.0]).collect())
        }
    }

    fn test_manager() -> Arc<EmbeddingManager> {
        Arc::new(EmbeddingManager::new(
            std::env::temp_dir().join("papr-embed-test-unused"),
            reqwest::Client::new(),
        ))
    }

    fn builtin_settings() -> EmbeddingSettings {
        EmbeddingSettings {
            engine: "builtin".to_string(),
            ..EmbeddingSettings::default()
        }
    }

    #[tokio::test]
    async fn single_flight_deduplicates_concurrent_builtin_loads() {
        use std::sync::atomic::AtomicUsize;
        use std::time::Duration;

        let manager = test_manager();
        let settings = builtin_settings();
        let load_count = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(8));

        let mut handles = Vec::new();
        for _ in 0..8 {
            let mgr = Arc::clone(&manager);
            let cfg = settings.clone();
            let count = Arc::clone(&load_count);
            let bar = Arc::clone(&barrier);
            handles.push(tokio::spawn(async move {
                bar.wait().await;
                mgr.embedder_with_builtin_loader(
                    &cfg,
                    Some(move |_dir: PathBuf| {
                        count.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(40));
                        BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                            id: BUILTIN_E5_MODEL_ID.to_string(),
                        }))
                    }),
                )
                .await
            }));
        }

        let mut results = Vec::new();
        for handle in handles {
            let embedder = handle.await.expect("task join").expect("embedder loaded");
            assert_eq!(embedder.model_id(), BUILTIN_E5_MODEL_ID);
            results.push(embedder);
        }

        assert_eq!(load_count.load(Ordering::SeqCst), 1);
        for emb in &results[1..] {
            assert!(Arc::ptr_eq(&results[0], emb));
        }

        // Warm cache hit must not invoke the loader at all.
        let cached = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| -> BuiltinLoadOutcome {
                    panic!("warm cache hit must not run loader")
                }),
            )
            .await
            .expect("cached embedder");
        assert!(Arc::ptr_eq(&results[0], &cached));
    }

    /// How long a parked test loader waits to be released before giving up. A
    /// passing test always releases it; the watchdog only fires when a load has
    /// stalled the test's own worker thread, and turns that deadlock into a
    /// failure instead of a hung test run.
    const PARKED_LOAD_WATCHDOG: std::time::Duration = std::time::Duration::from_secs(30);

    /// A built-in loader that reports it has started and then parks until
    /// released, so a test can hold a load open while it drives other callers.
    struct ParkedLoad {
        entered: tokio::sync::oneshot::Receiver<()>,
        release: std::sync::mpsc::Sender<()>,
    }

    impl ParkedLoad {
        /// The handle, plus a loader that resolves to a [`FakeEmbedder`] with
        /// `id` once released.
        fn new(id: &'static str) -> (Self, Box<dyn FnOnce(PathBuf) -> BuiltinLoadOutcome + Send>) {
            let (entered_tx, entered) = tokio::sync::oneshot::channel();
            let (release, release_rx) = std::sync::mpsc::channel();
            let loader = move |_dir: PathBuf| {
                let _ = entered_tx.send(());
                let _ = release_rx.recv_timeout(PARKED_LOAD_WATCHDOG);
                BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder { id: id.to_string() }))
            };
            (Self { entered, release }, Box::new(loader))
        }

        /// Resolves once the loader is running, i.e. parked.
        async fn wait_until_entered(&mut self) {
            (&mut self.entered).await.expect("loader entered");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn builtin_load_does_not_block_single_threaded_tokio_worker() {
        use std::time::Duration;

        let manager = test_manager();
        let settings = builtin_settings();

        let (mut parked, loader) = ParkedLoad::new(BUILTIN_E5_MODEL_ID);
        let mgr = Arc::clone(&manager);
        let cfg = settings.clone();
        let load_task =
            tokio::spawn(async move { mgr.embedder_with_builtin_loader(&cfg, Some(loader)).await });

        // The load has started and is parked. This runtime has a single worker
        // thread, so the steps below can only run while that load is still open
        // if the load itself was moved off the worker.
        parked.wait_until_entered().await;
        assert!(
            !load_task.is_finished(),
            "load finished although it was never released"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;

        // The loader is still parked, so the sibling timer above completed
        // while the load was in flight. Had the load blocked the worker thread,
        // the timer would only have returned after the watchdog ended the load
        // and dropped this receiver.
        parked
            .release
            .send(())
            .expect("sibling timer outlived the load: the worker thread was blocked");

        let loaded = load_task.await.expect("load task join");
        assert!(loaded.is_some());
    }

    #[tokio::test]
    async fn single_flight_waiter_for_another_key_gets_its_own_embedder() {
        let manager = test_manager();
        let builtin = builtin_settings();
        let ollama = EmbeddingSettings {
            engine: "ollama".to_string(),
            ollama_model: "nomic-embed-text".to_string(),
            ollama_url: "http://127.0.0.1:11434".to_string(),
            scope_days: 90,
            ..EmbeddingSettings::default()
        };

        // Hold the built-in load open so the Ollama caller has to queue on
        // `load_lock` behind a load for a different key.
        let (mut parked, loader) = ParkedLoad::new("builtin-parked");
        let mgr = Arc::clone(&manager);
        let cfg = builtin.clone();
        let builtin_load =
            tokio::spawn(async move { mgr.embedder_with_builtin_loader(&cfg, Some(loader)).await });
        parked.wait_until_entered().await;

        let mgr = Arc::clone(&manager);
        let cfg = ollama.clone();
        let ollama_load = tokio::spawn(async move { mgr.embedder(&cfg).await });
        // Give the Ollama caller one poll so it is parked on the lock.
        tokio::task::yield_now().await;
        let _ = parked.release.send(());

        let builtin_embedder = builtin_load.await.expect("join").expect("builtin loaded");
        assert_eq!(builtin_embedder.model_id(), "builtin-parked");
        // The waiter must not be handed the entry the other caller published.
        let ollama_embedder = ollama_load.await.expect("join").expect("ollama built");
        assert_eq!(ollama_embedder.model_id(), "ollama:nomic-embed-text");
    }

    #[tokio::test]
    async fn mid_load_invalidation_prevents_caching_stale_embedder() {
        let manager = test_manager();
        let settings = builtin_settings();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();

        let mgr = Arc::clone(&manager);
        let cfg = settings.clone();
        let first_load = tokio::spawn(async move {
            mgr.embedder_with_builtin_loader(
                &cfg,
                Some(move |_dir: PathBuf| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "stale-v1".to_string(),
                    }))
                }),
            )
            .await
        });

        // Wait until the first load is in-flight inside `spawn_blocking`,
        // then invalidate before it finishes.
        entered_rx.await.expect("loader entered");
        manager.invalidate();
        let _ = release_tx.send(());

        let first = first_load.await.expect("join").expect("first returned");
        assert_eq!(first.model_id(), "stale-v1");

        // Because `invalidate()` ran mid-load, `stale-v1` must NOT be cached.
        let second = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "fresh-v2".to_string(),
                    }))
                }),
            )
            .await
            .expect("second loaded");
        assert_eq!(second.model_id(), "fresh-v2");

        // Subsequent warm call must return `fresh-v2`.
        let third = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| -> BuiltinLoadOutcome { panic!("fresh-v2 should be cached") }),
            )
            .await
            .expect("cached fresh-v2");
        assert_eq!(third.model_id(), "fresh-v2");
        assert!(Arc::ptr_eq(&second, &third));
    }

    #[tokio::test]
    async fn stale_embedder_load_leaves_the_newer_vector_cache_alone() {
        let cache_db = CacheDb::new("stale-load");
        let writer = cache_db.writer();
        let (a1, _) = add_article(&writer, "a1");
        let model = builtin_settings().model_id();
        seed_vector(&writer, a1, &model, &[1.0, 0.0]);
        let reader = cache_db.reader();
        let manager = Arc::new(cache_db.manager());
        let settings = builtin_settings();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let mgr = Arc::clone(&manager);
        let cfg = settings.clone();
        let stale_load = tokio::spawn(async move {
            mgr.embedder_with_builtin_loader(
                &cfg,
                Some(move |_dir: PathBuf| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "stale-v1".to_string(),
                    }))
                }),
            )
            .await
        });
        // The load is in flight when the manager is invalidated (rebuild,
        // model download, ...).
        entered_rx.await.expect("loader entered");
        manager.invalidate();

        // While it is still parked, a search warms the vector cache.
        assert_eq!(cache_rows(&manager, &reader, &model), 1);
        assert_eq!(manager.vector_cache_loads(), 1);

        let _ = release_tx.send(());
        let stale = stale_load
            .await
            .expect("join")
            .expect("stale load returns to its caller");
        assert_eq!(stale.model_id(), "stale-v1");

        // The stale result belongs to its caller only: it was not published,
        // so its model-switch bookkeeping must not clear the warm cache.
        assert_eq!(cache_rows(&manager, &reader, &model), 1);
        assert_eq!(
            manager.vector_cache_loads(),
            1,
            "a stale load must not clear the newer vector cache"
        );

        // The next resolution does publish, and a published switch of model
        // key clears the cache exactly once.
        let fresh = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "fresh-v2".to_string(),
                    }))
                }),
            )
            .await
            .expect("fresh loaded");
        assert_eq!(cache_rows(&manager, &reader, &model), 1);
        assert_eq!(manager.vector_cache_loads(), 2);
        let warm = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| -> BuiltinLoadOutcome { panic!("fresh-v2 should be cached") }),
            )
            .await
            .expect("cached fresh-v2");
        assert!(Arc::ptr_eq(&fresh, &warm));
        assert_eq!(cache_rows(&manager, &reader, &model), 1);
        assert_eq!(manager.vector_cache_loads(), 2);
    }

    #[tokio::test]
    async fn missing_model_files_does_not_cache_none() {
        let manager = test_manager();
        let settings = builtin_settings();

        let first = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| BuiltinLoadOutcome::MissingFiles),
            )
            .await;
        assert!(first.is_none());
        assert!(manager.status(&settings, 0, 0).last_error.is_none());

        // Immediately after files appear, the next call must load without
        // requiring an external `invalidate()`.
        let second = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: BUILTIN_E5_MODEL_ID.to_string(),
                    }))
                }),
            )
            .await;
        assert!(second.is_some());
    }

    #[tokio::test]
    async fn load_error_sets_last_error_and_recovers_after_invalidate() {
        use std::sync::atomic::AtomicUsize;

        let manager = test_manager();
        let settings = builtin_settings();
        let calls = Arc::new(AtomicUsize::new(0));

        let c1 = Arc::clone(&calls);
        let first = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(move |_dir: PathBuf| {
                    c1.fetch_add(1, Ordering::SeqCst);
                    BuiltinLoadOutcome::Failed("corrupt onnx weights".to_string())
                }),
            )
            .await;
        assert!(first.is_none());
        assert_eq!(
            manager.status(&settings, 0, 0).last_error.as_deref(),
            Some("corrupt onnx weights")
        );

        // Cached failure does not re-run loader until invalidated.
        let c2 = Arc::clone(&calls);
        let second = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(move |_dir: PathBuf| {
                    c2.fetch_add(1, Ordering::SeqCst);
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: BUILTIN_E5_MODEL_ID.to_string(),
                    }))
                }),
            )
            .await;
        assert!(second.is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // After invalidation, a healthy load succeeds and clears `last_error`.
        manager.invalidate();
        let third = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: BUILTIN_E5_MODEL_ID.to_string(),
                    }))
                }),
            )
            .await;
        assert!(third.is_some());
        assert!(manager.status(&settings, 0, 0).last_error.is_none());
    }

    #[tokio::test]
    async fn spawn_blocking_join_error_records_error_without_caching_key() {
        let manager = test_manager();
        let settings = builtin_settings();

        let first = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| -> BuiltinLoadOutcome {
                    panic!("simulated blocking loader panic");
                }),
            )
            .await;
        assert!(first.is_none());
        let err = manager
            .status(&settings, 0, 0)
            .last_error
            .expect("join error recorded");
        assert!(err.starts_with("embeddingModelLoadFailed: "));

        // Because `inner.key` was not cached on `JoinError`, the next caller
        // retries immediately without needing `invalidate()`.
        let second = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: BUILTIN_E5_MODEL_ID.to_string(),
                    }))
                }),
            )
            .await;
        assert!(second.is_some());
        assert!(manager.status(&settings, 0, 0).last_error.is_none());
    }

    #[tokio::test]
    async fn cancelled_caller_releases_load_lock_for_next_caller() {
        let manager = test_manager();
        let settings = builtin_settings();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();

        let mgr = Arc::clone(&manager);
        let cfg = settings.clone();
        let cancelled = tokio::spawn(async move {
            mgr.embedder_with_builtin_loader(
                &cfg,
                Some(move |_dir: PathBuf| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "aborted".to_string(),
                    }))
                }),
            )
            .await
        });

        entered_rx.await.expect("loader entered");
        cancelled.abort();
        let _ = cancelled.await;

        // Next caller must acquire `load_lock` without deadlocking even while
        // the detached blocking closure hasn't been released yet.
        let next = manager
            .embedder_with_builtin_loader(
                &settings,
                Some(|_dir: PathBuf| {
                    BuiltinLoadOutcome::Loaded(Arc::new(FakeEmbedder {
                        id: "recovered".to_string(),
                    }))
                }),
            )
            .await
            .expect("next caller succeeded");
        assert_eq!(next.model_id(), "recovered");

        let _ = release_tx.send(());
    }

    #[tokio::test]
    async fn disabled_ollama_and_unsupported_builtin_preserve_behavior() {
        let manager = test_manager();

        let disabled = EmbeddingSettings {
            engine: "disabled".to_string(),
            ..EmbeddingSettings::default()
        };
        assert!(manager.embedder(&disabled).await.is_none());

        let ollama = EmbeddingSettings {
            engine: "ollama".to_string(),
            ollama_model: "nomic-embed-text".to_string(),
            ollama_url: "http://127.0.0.1:11434".to_string(),
            scope_days: 90,
            ..EmbeddingSettings::default()
        };
        let emb = manager.embedder(&ollama).await.expect("ollama embedder");
        assert_eq!(emb.model_id(), "ollama:nomic-embed-text");

        let builtin = builtin_settings();
        let unsupported = manager
            .embedder_with_builtin_loader::<fn(PathBuf) -> BuiltinLoadOutcome>(&builtin, None)
            .await;
        assert!(unsupported.is_none());
    }

    async fn spawn_mock_ollama_server<F>(handler: F) -> (String, tokio::task::JoinHandle<()>)
    where
        F: Fn(String, serde_json::Value) -> (u16, String) + Send + Sync + 'static,
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock ollama listener");
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let head_str = String::from_utf8_lossy(&buf[..header_end]);
                    let path = head_str
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let content_len: usize = head_str
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_len {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let req_json: serde_json::Value =
                        serde_json::from_slice(&buf[header_end..]).unwrap_or_default();
                    let (status, resp_body) = handler(path, req_json);
                    let reason = match status {
                        200 => "OK",
                        400 => "Bad Request",
                        404 => "Not Found",
                        _ => "Error",
                    };
                    let response = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn ollama_embed_batch_uses_single_api_embed_request_for_16_items() {
        let embed_calls = Arc::new(AtomicUsize::new(0));
        let legacy_calls = Arc::new(AtomicUsize::new(0));
        let embed_calls_c = Arc::clone(&embed_calls);
        let legacy_calls_c = Arc::clone(&legacy_calls);

        let (url, server) = spawn_mock_ollama_server(move |path, body| match path.as_str() {
            "/api/embed" => {
                embed_calls_c.fetch_add(1, Ordering::SeqCst);
                assert_eq!(body["model"], "nomic-embed-text");
                let inputs = body["input"].as_array().expect("input array");
                let embeddings: Vec<Vec<f32>> = inputs
                    .iter()
                    .enumerate()
                    .map(|(idx, _)| vec![(idx + 1) as f32, 3.0, 4.0])
                    .collect();
                (
                    200,
                    serde_json::json!({ "embeddings": embeddings }).to_string(),
                )
            }
            "/api/embeddings" => {
                legacy_calls_c.fetch_add(1, Ordering::SeqCst);
                (500, r#"{"error":"unexpected legacy call"}"#.to_string())
            }
            _ => (404, r#"{"error":"not found"}"#.to_string()),
        })
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "nomic-embed-text", http);
        let texts: Vec<String> = (0..16).map(|i| format!("passage {i}")).collect();

        let vecs = embedder.embed_batch(&texts).await.expect("batch embed ok");
        assert_eq!(vecs.len(), 16);
        assert_eq!(embed_calls.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_calls.load(Ordering::SeqCst), 0);

        for (idx, v) in vecs.iter().enumerate() {
            assert_eq!(v.len(), 3);
            let norm = dot_product(v, v).sqrt();
            assert!((norm - 1.0).abs() < 1e-5, "vector {idx} not L2-normalized");
            let expected_x = ((idx + 1) as f32) / (((idx + 1) as f32).hypot(5.0));
            assert!(
                (v[0] - expected_x).abs() < 1e-5,
                "order mismatch at index {idx}"
            );
        }

        // Empty input makes zero HTTP requests.
        let empty = embedder.embed_batch(&[]).await.expect("empty batch ok");
        assert!(empty.is_empty());
        assert_eq!(embed_calls.load(Ordering::SeqCst), 1);

        server.abort();
    }

    #[tokio::test]
    async fn ollama_embed_batch_caches_legacy_fallback_only_after_legacy_succeeds() {
        let embed_calls = Arc::new(AtomicUsize::new(0));
        let legacy_calls = Arc::new(AtomicUsize::new(0));
        let embed_calls_c = Arc::clone(&embed_calls);
        let legacy_calls_c = Arc::clone(&legacy_calls);

        let (url, server) = spawn_mock_ollama_server(move |path, body| match path.as_str() {
            "/api/embed" => {
                embed_calls_c.fetch_add(1, Ordering::SeqCst);
                (404, r#"{"error":"not found"}"#.to_string())
            }
            "/api/embeddings" => {
                legacy_calls_c.fetch_add(1, Ordering::SeqCst);
                let prompt = body["prompt"].as_str().unwrap_or("");
                let x = (prompt.len() as f32).max(1.0);
                (
                    200,
                    serde_json::json!({ "embedding": [x, 4.0] }).to_string(),
                )
            }
            _ => (404, r#"{"error":"not found"}"#.to_string()),
        })
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "nomic-embed-text", http);

        let batch1 = vec!["a".to_string(), "bb".to_string()];
        let out1 = embedder
            .embed_batch(&batch1)
            .await
            .expect("legacy fallback succeeds");
        assert_eq!(out1.len(), 2);
        assert_eq!(embed_calls.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_calls.load(Ordering::SeqCst), 2);
        assert!(embedder.use_legacy_endpoint.load(Ordering::Relaxed));

        // Second batch goes straight to /api/embeddings without probing /api/embed again.
        let batch2 = vec!["ccc".to_string(), "dddd".to_string()];
        let out2 = embedder
            .embed_batch(&batch2)
            .await
            .expect("cached legacy succeeds");
        assert_eq!(out2.len(), 2);
        assert_eq!(embed_calls.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_calls.load(Ordering::SeqCst), 4);

        server.abort();
    }

    #[tokio::test]
    async fn ollama_missing_model_404_does_not_latch_legacy_fallback() {
        let model_pulled = Arc::new(AtomicBool::new(false));
        let embed_calls = Arc::new(AtomicUsize::new(0));
        let legacy_calls = Arc::new(AtomicUsize::new(0));
        let model_pulled_c = Arc::clone(&model_pulled);
        let embed_calls_c = Arc::clone(&embed_calls);
        let legacy_calls_c = Arc::clone(&legacy_calls);

        let (url, server) = spawn_mock_ollama_server(move |path, body| {
            if !model_pulled_c.load(Ordering::SeqCst) {
                if path == "/api/embed" {
                    embed_calls_c.fetch_add(1, Ordering::SeqCst);
                } else if path == "/api/embeddings" {
                    legacy_calls_c.fetch_add(1, Ordering::SeqCst);
                }
                return (404, r#"{"error":"model not found"}"#.to_string());
            }
            if path == "/api/embed" {
                embed_calls_c.fetch_add(1, Ordering::SeqCst);
                let n = body["input"].as_array().map(Vec::len).unwrap_or(0);
                let vecs = vec![vec![3.0f32, 4.0f32]; n];
                (200, serde_json::json!({ "embeddings": vecs }).to_string())
            } else {
                legacy_calls_c.fetch_add(1, Ordering::SeqCst);
                (500, r#"{"error":"should not use legacy"}"#.to_string())
            }
        })
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "missing-model", http);
        let texts = vec!["hello".to_string(), "world".to_string()];

        // Both endpoints return 404 -> error returned, fallback NOT latched.
        let err = embedder.embed_batch(&texts).await.unwrap_err();
        assert!(err.to_string().contains("404"));
        assert!(!embedder.use_legacy_endpoint.load(Ordering::Relaxed));
        assert_eq!(embed_calls.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_calls.load(Ordering::SeqCst), 1);

        // Once the user pulls the model, the next call still uses /api/embed.
        model_pulled.store(true, Ordering::SeqCst);
        let vecs = embedder
            .embed_batch(&texts)
            .await
            .expect("succeeds on /api/embed after pull");
        assert_eq!(vecs.len(), 2);
        assert_eq!(embed_calls.load(Ordering::SeqCst), 2);
        assert_eq!(legacy_calls.load(Ordering::SeqCst), 1);

        server.abort();
    }

    #[tokio::test]
    async fn ollama_embed_batch_propagates_count_mismatch_empty_vector_and_http_400() {
        let mode = Arc::new(AtomicUsize::new(0));
        let mode_c = Arc::clone(&mode);

        let (url, server) =
            spawn_mock_ollama_server(move |_path, _body| match mode_c.load(Ordering::SeqCst) {
                0 => (
                    200,
                    serde_json::json!({ "embeddings": [[1.0, 2.0]] }).to_string(),
                ),
                1 => (
                    200,
                    serde_json::json!({ "embeddings": [[1.0, 2.0], []] }).to_string(),
                ),
                _ => (400, r#"{"error":"input too long"}"#.to_string()),
            })
            .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "nomic-embed-text", http);
        let texts = vec!["one".to_string(), "two".to_string()];

        // Count mismatch (1 returned for 2 inputs).
        let err = embedder.embed_batch(&texts).await.unwrap_err();
        assert_eq!(err.code_str(), "embeddingOllamaCountMismatch");
        assert!(err.to_string().contains("1/2"));

        // Empty vector inside response.
        mode.store(1, Ordering::SeqCst);
        let err = embedder.embed_batch(&texts).await.unwrap_err();
        assert_eq!(err.code_str(), "embeddingOllamaInvalidResponse");

        // HTTP 400 propagates cleanly (allowing EmbeddingManager::embed_passages to retry).
        mode.store(2, Ordering::SeqCst);
        let err = embedder.embed_batch(&texts).await.unwrap_err();
        assert_eq!(err.code_str(), "embeddingOllamaHttpFailed");
        assert!(err.to_string().contains("400"));

        server.abort();
    }

    #[tokio::test]
    async fn ollama_embed_batch_chunks_oversized_batches_preserving_order() {
        let embed_calls = Arc::new(AtomicUsize::new(0));
        let chunk_sizes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let embed_calls_c = Arc::clone(&embed_calls);
        let chunk_sizes_c = Arc::clone(&chunk_sizes);

        // Each request answers one vector per input, encoding the global index
        // parsed out of the `passage <n>` text, so positional drift is visible.
        let (url, server) = spawn_mock_ollama_server(move |path, body| match path.as_str() {
            "/api/embed" => {
                embed_calls_c.fetch_add(1, Ordering::SeqCst);
                let inputs = body["input"].as_array().expect("input array");
                chunk_sizes_c.lock().unwrap().push(inputs.len());
                let embeddings: Vec<Vec<f32>> = inputs
                    .iter()
                    .map(|item| {
                        let text = item.as_str().expect("input string");
                        let idx: f32 = text
                            .trim_start_matches("passage ")
                            .parse()
                            .expect("passage index");
                        vec![idx + 1.0, 1.0]
                    })
                    .collect();
                (
                    200,
                    serde_json::json!({ "embeddings": embeddings }).to_string(),
                )
            }
            _ => (404, r#"{"error":"not found"}"#.to_string()),
        })
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "nomic-embed-text", http);
        let texts: Vec<String> = (0..40).map(|i| format!("passage {i}")).collect();

        let vecs = embedder
            .embed_batch(&texts)
            .await
            .expect("chunked embed ok");
        assert_eq!(vecs.len(), 40);
        assert_eq!(
            embed_calls.load(Ordering::SeqCst),
            3,
            "40 inputs must split into 16 + 16 + 8 requests"
        );
        assert_eq!(
            *chunk_sizes.lock().unwrap(),
            vec![OLLAMA_EMBED_CHUNK_SIZE, OLLAMA_EMBED_CHUNK_SIZE, 8]
        );
        for (idx, v) in vecs.iter().enumerate() {
            // `l2_normalize` keeps the ratio, so this recovers the source index.
            let recovered = v[0] / v[1];
            assert!(
                (recovered - (idx + 1) as f32).abs() < 1e-5,
                "position {idx} holds the vector for index {recovered}"
            );
        }

        server.abort();
    }

    #[tokio::test]
    async fn ollama_embed_batch_chunk_count_mismatch_is_an_error() {
        let (url, server) = spawn_mock_ollama_server(move |path, body| match path.as_str() {
            "/api/embed" => {
                let inputs = body["input"].as_array().expect("input array");
                // Short every chunk by one vector instead of silently accepting it.
                let embeddings = vec![vec![1.0f32, 2.0]; inputs.len().saturating_sub(1)];
                (
                    200,
                    serde_json::json!({ "embeddings": embeddings }).to_string(),
                )
            }
            _ => (404, r#"{"error":"not found"}"#.to_string()),
        })
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let embedder = OllamaEmbedder::new(&url, "nomic-embed-text", http);
        let texts: Vec<String> = (0..20).map(|i| format!("passage {i}")).collect();

        let err = embedder
            .embed_batch(&texts)
            .await
            .expect_err("a short chunk must fail, not drop entries");
        assert_eq!(err.code_str(), "embeddingOllamaCountMismatch");
        assert!(err.to_string().contains("15/16"), "unexpected error: {err}");

        server.abort();
    }
}
