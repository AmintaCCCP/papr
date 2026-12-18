//! Offline multilingual embeddings for semantic search and related articles.
//!
//! Three engines are supported, all with zero API keys:
//!
//! * `builtin` — `intfloat/multilingual-e5-small` (INT8 ONNX, 384d). The
//!   weights are **not** shipped with the app: they are downloaded on demand
//!   into `app_data_dir/models/` and SHA-256 verified. Inference runs in-process
//!   through ONNX Runtime with a 2-thread cap.
//! * `ollama` — any local Ollama embedding model (`nomic-embed-text`,
//!   `bge-m3`, …) via `/api/embeddings`.
//! * `disabled` — no vectors; lexical search keeps working.
//!
//! Vector storage is plain SQLite BLOBs (see the v28 migration). Search does an
//! in-memory linear scan in [`crate::search`]; there is deliberately no native
//! SQLite extension to package.

use crate::db;
use crate::error::{AppError, AppResult};
use async_trait::async_trait;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
#[cfg(feature = "builtin-embeddings")]
use std::sync::Mutex;
use tokio::io::AsyncWriteExt;

/// Stable id stored in `article_embeddings.model_id` for the built-in engine.
pub const BUILTIN_E5_MODEL_ID: &str = "builtin:multilingual-e5-small-q8";
pub const BUILTIN_E5_DIM: usize = 384;

/// The two files the built-in engine needs, with their published SHA-256
/// digests and the URL each is fetched from (Hugging Face resolve endpoint).
pub const BUILTIN_TOKENIZER_FILE: &str = "tokenizer.json";
pub const BUILTIN_MODEL_FILE: &str = "model_qint8_avx512_vnni.onnx";
const TOKENIZER_URL: &str =
    "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/tokenizer.json";
const MODEL_URL: &str = "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/model_qint8_avx512_vnni.onnx";
const TOKENIZER_SHA256: &str = "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39";
const MODEL_SHA256: &str = "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88";
const MODEL_BYTES: u64 = 118_346_824;
const TOKENIZER_BYTES: u64 = 17_082_730;

/// Settings keys (written by the frontend settings card).
pub const SETTING_ENGINE: &str = "embedding_engine";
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

/// The embedding configuration resolved from the settings table.
#[derive(Debug, Clone)]
pub struct EmbeddingSettings {
    pub engine: String,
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
            _ => BUILTIN_E5_MODEL_ID.to_string(),
        }
    }

    pub fn uses_e5_prefix(&self) -> bool {
        self.engine == "builtin"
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
pub fn build_passage_input(
    title: &str,
    feed_title: &str,
    body_text: &str,
    is_e5: bool,
) -> String {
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
    let mut chunks_a = a.chunks_exact(8);
    let mut chunks_b = b.chunks_exact(8);
    for (ca, cb) in chunks_a.by_ref().zip(chunks_b.by_ref()) {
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
    for (x, y) in chunks_a.remainder().iter().zip(chunks_b.remainder()) {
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

#[allow(clippy::chunks_exact_to_as_chunks)]
pub fn decode_f32_le(blob: &[u8]) -> Option<Vec<f32>> {
    if !blob.len().is_multiple_of(4) {
        return None;
    }
    Some(
        blob.chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect(),
    )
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

    pub fn with_capacity(model_id: impl Into<String>, dim: usize, capacity: usize) -> Self {
        Self {
            model_id: model_id.into(),
            dim,
            data: Vec::with_capacity(capacity.saturating_mul(dim)),
            article_ids: Vec::with_capacity(capacity),
            id_to_slot: HashMap::with_capacity(capacity),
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
    #[allow(clippy::chunks_exact_to_as_chunks)]
    pub fn push_raw_blob(&mut self, article_id: i64, row_dim: usize, blob: &[u8]) -> bool {
        if row_dim == 0 || !blob.len().is_multiple_of(4) || blob.len() != row_dim.saturating_mul(4) {
            return false;
        }
        if self.dim == 0 {
            self.dim = row_dim;
        } else if row_dim != self.dim {
            return false;
        }
        if let Some(&slot) = self.id_to_slot.get(&article_id) {
            let start = slot * self.dim;
            for (dst, chunk) in self.data[start..start + self.dim]
                .iter_mut()
                .zip(blob.chunks_exact(4))
            {
                *dst = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            }
        } else {
            let slot = self.article_ids.len();
            self.article_ids.push(article_id);
            self.data.reserve(self.dim);
            for chunk in blob.chunks_exact(4) {
                self.data
                    .push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
            }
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
fn environment() -> AppResult<ort::environment::Environment> {
    // Serialise first-time init: ORT registers a process-global environment
    // inside `build()`, so a second racing build would fail. The mutex makes
    // concurrent callers wait for the first result; on a real failure the slot
    // stays empty, so the next call retries.
    static ENV: Mutex<Option<ort::environment::Environment>> = Mutex::new(None);
    let mut slot = ENV.lock().map_err(|_| {
        AppError::other("ONNX Runtime init lock poisoned")
    })?;
    if let Some(env) = slot.as_ref() {
        return Ok(env.clone());
    }
    let env = ort::init()
        .with_name("papr-embeddings")
        .build()
        .map_err(|e| AppError::other(format!("ONNX Runtime init failed: {e}")))?;
    *slot = Some(env.clone());
    Ok(env)
}

/// The in-process multilingual E5 engine.
#[cfg(feature = "builtin-embeddings")]
pub struct BuiltinE5Embedder {
    model_id: String,
    inner: Arc<BuiltinInner>,
}

#[cfg(feature = "builtin-embeddings")]
struct BuiltinInner {
    tokenizer: tokenizers::Tokenizer,
    session: std::sync::Mutex<ort::session::Session>,
}

#[cfg(feature = "builtin-embeddings")]
impl BuiltinE5Embedder {
    pub fn load(model_dir: &Path) -> AppResult<Self> {
        let tokenizer = tokenizers::Tokenizer::from_file(model_dir.join(BUILTIN_TOKENIZER_FILE))
            .map_err(|e| AppError::other(format!("embedding tokenizer load failed: {e}")))?;
        let env = environment()?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| AppError::other(format!("ONNX session builder failed: {e}")))?
            .with_intra_threads(2)
            .map_err(|e| AppError::other(format!("ONNX thread config failed: {e}")))?
            .commit_from_file(model_dir.join(BUILTIN_MODEL_FILE))
            .map_err(|e| AppError::other(format!("embedding model load failed: {e}")))?;
        Ok(Self {
            model_id: BUILTIN_E5_MODEL_ID.to_string(),
            inner: Arc::new(BuiltinInner {
                tokenizer,
                session: std::sync::Mutex::new(session),
            }),
        })
    }

    fn embed_sync(&self, text: &str) -> AppResult<Vec<f32>> {
        let encoding = self
            .inner
            .tokenizer
            .encode(text, true)
            .map_err(|e| AppError::other(format!("tokenize failed: {e}")))?;
        let mut ids: Vec<i64> = encoding.get_ids().iter().map(|&id| id as i64).collect();
        let mut mask: Vec<i64> = encoding
            .get_attention_mask()
            .iter()
            .map(|&m| m as i64)
            .collect();
        let mut types: Vec<i64> = encoding.get_type_ids().iter().map(|&t| t as i64).collect();
        if ids.len() > 512 {
            ids.truncate(512);
            mask.truncate(512);
            types.truncate(512);
        }
        let seq = ids.len();
        let ids_tensor = ort::value::Tensor::from_array(([1usize, seq], ids))
            .map_err(|e| AppError::other(format!("input tensor failed: {e}")))?;
        let mask_tensor = ort::value::Tensor::from_array(([1usize, seq], mask.clone()))
            .map_err(|e| AppError::other(format!("mask tensor failed: {e}")))?;
        let types_tensor = ort::value::Tensor::from_array(([1usize, seq], types))
            .map_err(|e| AppError::other(format!("type tensor failed: {e}")))?;

        let mut session = self
            .inner
            .session
            .lock()
            .map_err(|_| AppError::other("embedding session poisoned"))?;
        let outputs = session
            .run(ort::inputs![
                "input_ids" => ids_tensor,
                "attention_mask" => mask_tensor,
                "token_type_ids" => types_tensor
            ])
            .map_err(|e| AppError::other(format!("ONNX inference failed: {e}")))?;
        let (shape, data) = outputs["last_hidden_state"]
            .try_extract_tensor::<f32>()
            .map_err(|e| AppError::other(format!("ONNX output failed: {e}")))?;
        if shape.len() != 3 {
            return Err(AppError::other("unexpected embedding output shape"));
        }
        let hidden = shape[2] as usize;
        if hidden != BUILTIN_E5_DIM || data.len() < seq * hidden {
            return Err(AppError::other("embedding dimension mismatch"));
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
        BUILTIN_E5_DIM
    }
    fn uses_e5_prefix(&self) -> bool {
        true
    }
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        let inner = Arc::clone(&self.inner);
        let texts = texts.to_vec();
        tokio::task::spawn_blocking(move || {
            let embedder = BuiltinE5Embedder {
                model_id: BUILTIN_E5_MODEL_ID.to_string(),
                inner,
            };
            texts.iter().map(|text| embedder.embed_sync(text)).collect()
        })
        .await
        .map_err(|e| AppError::other(format!("embedding task failed: {e}")))?
    }
}

/// An Ollama-hosted embedding model. No model download is managed here — the
/// user pulls it with `ollama pull`.
pub struct OllamaEmbedder {
    model: String,
    url: String,
    http: reqwest::Client,
    model_id: String,
}

impl OllamaEmbedder {
    pub fn new(url: &str, model: &str, http: reqwest::Client) -> Self {
        Self {
            model: model.to_string(),
            url: url.trim_end_matches('/').to_string(),
            http,
            model_id: format!("ollama:{model}"),
        }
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
                return Err(AppError::other(format!(
                    "Ollama embedding request failed: HTTP {}",
                    response.status()
                )));
            }
            let body: serde_json::Value = response.json().await?;
            let mut vec: Vec<f32> = body["embedding"]
                .as_array()
                .ok_or_else(|| AppError::other("Ollama returned no embedding"))?
                .iter()
                .filter_map(|v| v.as_f64().map(|n| n as f32))
                .collect();
            if vec.is_empty() {
                return Err(AppError::other("Ollama returned an empty embedding"));
            }
            l2_normalize(&mut vec);
            out.push(vec);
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
    /// Last observed SQLite `PRAGMA data_version` per `sqlite3*` connection handle.
    /// Keying by connection prevents `DbPool` reader connections with differing
    /// local `data_version` counters from ping-ponging cache reloads.
    seen_versions: HashMap<usize, i64>,
}

/// Releases the `downloading` flag on drop, so a cancelled download future
/// cannot leave the manager stuck claiming a download that no longer runs.
struct DownloadFlagGuard<'a>(&'a AtomicBool);

impl Drop for DownloadFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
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
    /// f32 bits, stored as u32 for an atomic.
    download_pct: AtomicU32,
    inner: RwLock<ManagerInner>,
    vector_cache: RwLock<VectorCacheState>,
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
        Self {
            model_dir,
            http,
            paused: AtomicBool::new(false),
            downloading: AtomicBool::new(false),
            download_pct: AtomicU32::new(0),
            inner: RwLock::new(ManagerInner {
                key: String::new(),
                embedder: None,
                last_error: None,
            }),
            vector_cache: RwLock::new(VectorCacheState {
                index: None,
                seen_versions: HashMap::new(),
            }),
            load_lock: tokio::sync::Mutex::new(()),
            generation: AtomicU64::new(0),
            wake: tokio::sync::Notify::new(),
        }
    }

    pub fn model_dir(&self) -> &Path {
        &self.model_dir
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
        let loader = Some(|model_dir: PathBuf| {
            if !builtin_model_files_ready(&model_dir) {
                BuiltinLoadOutcome::MissingFiles
            } else {
                match BuiltinE5Embedder::load(&model_dir) {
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
                                    inner.last_error = Some(format!(
                                        "embedding model load task failed: {join_err}"
                                    ));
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

    /// Clear the cached [`FlatVectorIndex`] and its observed SQLite
    /// `PRAGMA data_version` entries.
    pub fn clear_vector_cache(&self) {
        if let Ok(mut cache) = self.vector_cache.write() {
            cache.index = None;
            cache.seen_versions.clear();
        }
    }

    /// Write-through update for newly committed article vectors.
    ///
    /// If the cache is currently warm for `model_id`, each vector overwrites
    /// its existing slot in place or appends a new slot in `O(dim)` time. A
    /// cold cache stays lazy until the first search or related-articles query.
    pub fn upsert_cached_vectors(&self, model_id: &str, items: &[(i64, Vec<f32>)]) {
        if items.is_empty() {
            return;
        }
        if let Ok(mut cache) = self.vector_cache.write() {
            if let Some(index) = cache.index.as_mut() {
                if index.model_id() == model_id {
                    for (article_id, vec) in items {
                        index.upsert(*article_id, vec);
                    }
                }
            }
        }
    }

    /// Run `f` against the cached [`FlatVectorIndex`] for `model_id`, lazily
    /// loading from SQLite on the first call and reloading automatically when
    /// `model_id` switches or `PRAGMA data_version` changes on `conn`.
    ///
    /// The write guard is held only while swapping the in-memory `Option` and
    /// never across SQLite queries or `.await` points.
    pub fn with_vector_index<R>(
        &self,
        conn: &Connection,
        model_id: &str,
        f: impl FnOnce(&FlatVectorIndex) -> AppResult<R>,
    ) -> AppResult<R> {
        let dv = db::data_version(conn)?;
        // SAFETY: `Connection::handle()` returns the underlying `sqlite3*` pointer
        // for the live borrowed `conn`; we only use its address as an opaque key.
        let conn_id = unsafe { conn.handle() as usize };

        // Fast path: warm cache matching both `model_id` and `conn`'s `data_version`.
        {
            let cache = self
                .vector_cache
                .read()
                .map_err(|_| AppError::other("vector cache lock poisoned"))?;
            if let Some(index) = cache.index.as_ref() {
                if index.model_id() == model_id && cache.seen_versions.get(&conn_id) == Some(&dv) {
                    return f(index);
                }
            }
        }

        // Slow path: load from SQLite without holding any cache lock.
        let loaded = db::load_flat_embeddings_for_model(conn, model_id)?;
        {
            let mut cache = self
                .vector_cache
                .write()
                .map_err(|_| AppError::other("vector cache lock poisoned"))?;
            let model_changed = cache
                .index
                .as_ref()
                .is_none_or(|existing| existing.model_id() != model_id);
            if model_changed {
                cache.seen_versions.clear();
            }
            cache.index = Some(loaded);
            cache.seen_versions.insert(conn_id, dv);
        }

        // Score against the newly installed cache under a read guard. If a
        // concurrent `invalidate()` cleared it in between, fall back to a
        // local load so this call still succeeds cleanly.
        let cache = self
            .vector_cache
            .read()
            .map_err(|_| AppError::other("vector cache lock poisoned"))?;
        if let Some(index) = cache.index.as_ref() {
            if index.model_id() == model_id {
                return f(index);
            }
        }
        drop(cache);
        let fallback = db::load_flat_embeddings_for_model(conn, model_id)?;
        f(&fallback)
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
                        && builtin_model_files_ready(&self.model_dir)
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

    /// Stream both built-in model files into `model_dir`, verifying SHA-256.
    pub async fn download_builtin(&self) -> AppResult<()> {
        self.download_builtin_with_progress(|_| {}).await
    }

    /// Same as [`Self::download_builtin`], reporting total progress 0..=100 to
    /// the caller (the desktop app forwards it to the webview).
    pub async fn download_builtin_with_progress<F: Fn(f32)>(
        &self,
        on_progress: F,
    ) -> AppResult<()> {
        if self.downloading.swap(true, Ordering::SeqCst) {
            // A download is already running. This method returns the outcome of
            // a download, not "accepted", so a second caller must not be told
            // it succeeded when the first may still fail verification.
            return Err(AppError::other("model download already in progress"));
        }
        let _guard = DownloadFlagGuard(&self.downloading);
        self.download_pct.store(0f32.to_bits(), Ordering::SeqCst);
        self.set_error(None);
        on_progress(0.0);
        let result = self.download_builtin_inner(&on_progress).await;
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

    async fn download_builtin_inner<F: Fn(f32)>(&self, on_progress: &F) -> AppResult<()> {
        tokio::fs::create_dir_all(&self.model_dir)
            .await
            .map_err(|e| AppError::other(format!("failed to create model dir: {e}")))?;
        let total = MODEL_BYTES + TOKENIZER_BYTES;
        let done = self
            .download_file(
                TOKENIZER_URL,
                BUILTIN_TOKENIZER_FILE,
                TOKENIZER_SHA256,
                total,
                0,
                on_progress,
            )
            .await?;
        self.download_file(
            MODEL_URL,
            BUILTIN_MODEL_FILE,
            MODEL_SHA256,
            total,
            done,
            on_progress,
        )
        .await?;
        Ok(())
    }

    async fn download_file<F: Fn(f32)>(
        &self,
        url: &str,
        file_name: &str,
        expected_sha: &str,
        total: u64,
        already: u64,
        on_progress: &F,
    ) -> AppResult<u64> {
        let target = self.model_dir.join(file_name);
        let part = self.model_dir.join(format!("{file_name}.part"));
        // Any failure mid-download (network drop, short write, failed rename)
        // leaves a partial file behind; remove exactly this attempt's `.part`,
        // never an already-verified published file (rename moves it away). The
        // guard also fires when this future is dropped mid-download.
        let mut cleanup = PartCleanup {
            path: part.clone(),
            armed: true,
        };
        let result: AppResult<u64> = async {
            let mut response = self.http.get(url).send().await?;
            if !response.status().is_success() {
                return Err(AppError::other(format!(
                    "model download failed: HTTP {} for {file_name}",
                    response.status()
                )));
            }
            let mut file = tokio::fs::File::create(&part)
                .await
                .map_err(|e| AppError::other(format!("failed to create model file: {e}")))?;
            let mut hasher = Sha256::new();
            let mut written = 0u64;
            while let Some(chunk) = response.chunk().await? {
                hasher.update(&chunk);
                file.write_all(&chunk)
                    .await
                    .map_err(|e| AppError::other(format!("model write failed: {e}")))?;
                written += chunk.len() as u64;
                let pct = ((already + written) as f32 / total as f32 * 100.0).clamp(0.0, 100.0);
                self.download_pct.store(pct.to_bits(), Ordering::SeqCst);
                on_progress(pct);
            }
            file.flush()
                .await
                .map_err(|e| AppError::other(format!("model flush failed: {e}")))?;
            drop(file);
            let digest = hasher
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            if digest != expected_sha {
                return Err(AppError::other(format!(
                    "checksum mismatch for {file_name}"
                )));
            }
            tokio::fs::rename(&part, &target)
                .await
                .map_err(|e| AppError::other(format!("failed to finalise model file: {e}")))?;
            Ok(written)
        }
        .await;
        if result.is_ok() {
            cleanup.armed = false;
        }
        result
    }

    pub fn delete_builtin(&self) -> AppResult<()> {
        for name in [BUILTIN_TOKENIZER_FILE, BUILTIN_MODEL_FILE] {
            let path = self.model_dir.join(name);
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| AppError::other(format!("failed to delete model: {e}")))?;
            }
        }
        self.invalidate();
        Ok(())
    }

    /// Embed one query with the E5 query prefix, if the engine needs one.
    pub async fn embed_query(&self, settings: &EmbeddingSettings, query: &str) -> Option<Vec<f32>> {
        let key = settings.model_id();
        let embedder = self.embedder(settings).await?;
        let input = build_query_input(query, embedder.uses_e5_prefix());
        match embedder.embed_batch(&[input]).await {
            Ok(mut vectors) => vectors.pop(),
            Err(e) => {
                self.set_error_for(&key, Some(e.to_string()));
                None
            }
        }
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
        assert_eq!(first, content_hash_for_embedding("Title", "Feed", "old body"));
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

    #[test]
    fn embedding_manager_cache_upsert_invalidate_and_data_version_reload() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("mgr-cache.db");
        let mut conn = db::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://a.example/feed', 'a')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let add = |c: &Connection, guid: &str| -> i64 {
            c.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
                 VALUES (?1, ?2, ?2, 'body', '<p>body</p>', datetime('now'), 0, 0)",
                rusqlite::params![feed_id, guid],
            )
            .unwrap();
            c.last_insert_rowid()
        };
        let a1 = add(&conn, "a1");
        let a2 = add(&conn, "a2");
        let a3 = add(&conn, "a3");

        let seed = |c: &Connection, id: i64, model: &str, vec: &[f32]| {
            let hash = content_hash_for_embedding(&format!("a{id}"), "a", "body");
            c.execute(
                "INSERT OR REPLACE INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![id, model, vec.len() as i64, hash, encode_f32_le(vec)],
            )
            .unwrap();
        };
        seed(&conn, a1, "m1", &[1.0, 0.0]);
        seed(&conn, a1, "m2", &[0.0, 1.0, 0.0]);

        let mgr = EmbeddingManager::new(dir.path().join("models"), reqwest::Client::new());

        static FULL_LOADS: AtomicUsize = AtomicUsize::new(0);
        FULL_LOADS.store(0, AtomicOrdering::SeqCst);
        conn.trace(Some(|sql| {
            if sql.contains("SELECT article_id, dim, vector FROM article_embeddings") {
                FULL_LOADS.fetch_add(1, AtomicOrdering::SeqCst);
            }
        }));

        // 1. Cold call loads from SQLite once.
        mgr.with_vector_index(&conn, "m1", |idx| {
            assert_eq!(idx.len(), 1);
            assert_eq!(idx.vector_for(a1), Some(&[1.0, 0.0][..]));
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 1);

        // 2. Warm call hits cache with zero SQLite BLOB reads.
        mgr.with_vector_index(&conn, "m1", |idx| {
            assert_eq!(idx.len(), 1);
            assert_eq!(idx.vector_for(a1), Some(&[1.0, 0.0][..]));
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 1);

        // 3. Write-through appends a2 and overwrites a1 in place without reloading.
        seed(&conn, a1, "m1", &[0.6, 0.8]);
        seed(&conn, a2, "m1", &[0.0, 1.0]);
        mgr.upsert_cached_vectors("m1", &[(a1, vec![0.6, 0.8]), (a2, vec![0.0, 1.0])]);
        mgr.with_vector_index(&conn, "m1", |idx| {
            assert_eq!(idx.len(), 2);
            assert_eq!(idx.vector_for(a1), Some(&[0.6, 0.8][..]));
            assert_eq!(idx.vector_for(a2), Some(&[0.0, 1.0][..]));
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 1);

        // 4. External connection (e.g. papr-cli) writes a3 -> PRAGMA data_version bumps -> auto reload.
        let ext_conn = db::open(&db_path).unwrap();
        seed(&ext_conn, a3, "m1", &[0.8, 0.6]);
        drop(ext_conn);
        mgr.with_vector_index(&conn, "m1", |idx| {
            assert_eq!(idx.len(), 3);
            assert_eq!(idx.vector_for(a3), Some(&[0.8, 0.6][..]));
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 2);

        // 5. Invalidate clears cache and forces reload on next call.
        mgr.invalidate();
        mgr.with_vector_index(&conn, "m1", |idx| {
            assert_eq!(idx.len(), 3);
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 3);

        // 6. Model switch reloads for the new model.
        mgr.with_vector_index(&conn, "m2", |idx| {
            assert_eq!(idx.dim(), 3);
            assert_eq!(idx.len(), 1);
            assert_eq!(idx.vector_for(a1), Some(&[0.0, 1.0, 0.0][..]));
            Ok(())
        })
        .unwrap();
        assert_eq!(FULL_LOADS.load(AtomicOrdering::SeqCst), 4);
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
        assert!(err.contains("embedding model load task failed"));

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
        };
        let emb = manager.embedder(&ollama).await.expect("ollama embedder");
        assert_eq!(emb.model_id(), "ollama:nomic-embed-text");

        let builtin = builtin_settings();
        let unsupported = manager
            .embedder_with_builtin_loader::<fn(PathBuf) -> BuiltinLoadOutcome>(&builtin, None)
            .await;
        assert!(unsupported.is_none());
    }
}
