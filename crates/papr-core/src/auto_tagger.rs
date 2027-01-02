//! Low-cost, local-first article auto-tagging engine.
//!
//! Implements a two-stage zero-API-cost tagging funnel with explicit config
//! hooks for an optional L3 LLM fallback:
//!
//! * **L1 (Rules & Metadata, 0ms, $0)**: matches article title, feed title,
//!   folder name, optional RSS categories, and body excerpt against existing
//!   user tags and an optional curated bilingual topic lexicon using
//!   word-boundary-safe ASCII matching and CJK substring matching.
//! * **L2 (Local Embedding Semantic Matching, ms-level, $0)**: reuses Papr's
//!   offline `multilingual-e5-small` ONNX or local Ollama embedding vectors in
//!   `article_embeddings`, scoring cosine similarity against tag prototype
//!   vectors with configurable threshold and per-article tag cap.
//! * **L3 (Optional LLM Fallback, disabled by default)**: reserved policy
//!   fields (`mode = "hybrid"`, `llm_fallback_enabled`, `llm_daily_limit`) so
//!   future batched fallback remains strictly opt-in and budget-bounded.
//!
//! Collaboration invariants:
//! * Never deletes or overwrites user-added tags (`INSERT ... ON CONFLICT DO NOTHING`).
//! * Strictly idempotent across repeated runs and backfill passes.

use crate::db::{self, AutoTagArticleInput};
use crate::embeddings::{self, EmbeddingManager, EmbeddingSettings};
use crate::error::AppResult;
use crate::models::Tag;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Persisted JSON key in the SQLite `settings` table.
pub const SETTING_AUTO_TAG: &str = "auto_tag_settings";

/// Default maximum number of tags attached automatically to a single article.
pub const DEFAULT_MAX_TAGS_PER_ARTICLE: usize = 3;
/// Default cosine similarity threshold for L2 local embedding matching.
pub const DEFAULT_SIMILARITY_THRESHOLD: f32 = 0.78;
/// Default batch size for a single backfill invocation.
pub const DEFAULT_BACKFILL_LIMIT: usize = 200;
/// Maximum characters of body text inspected during L1 keyword matching.
const L1_BODY_EXCERPT_CHARS: usize = 1500;

/// Operating mode of the auto-tagging funnel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutoTagMode {
    /// Disabled: no automatic tags are proposed or written.
    Off,
    /// L1 only: deterministic rules, metadata, and lexicon matching ($0, <1ms).
    RulesOnly,
    /// L1 + L2 local embeddings ($0 API cost, recommended).
    #[default]
    LocalEmbedding,
    /// L1 + L2 + reserved optional L3 LLM fallback for unmatched articles.
    Hybrid,
}

/// Which candidate tag vocabulary the auto-tagger may draw from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutoTagSourceScope {
    /// Only match against tags the user has already created.
    ExistingOnly,
    /// Match against both user tags and the curated bilingual built-in lexicon.
    #[default]
    ExistingAndBuiltin,
}

/// User-configurable settings for low-cost article auto-tagging.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoTagSettings {
    pub enabled: bool,
    pub mode: AutoTagMode,
    pub source_scope: AutoTagSourceScope,
    pub max_tags_per_article: usize,
    pub similarity_threshold: f32,
    pub auto_on_ingest: bool,
    /// Reserved L3 policy toggle (disabled by default; explicit opt-in).
    pub llm_fallback_enabled: bool,
    /// Reserved L3 daily article cap to bound token spend.
    pub llm_daily_limit: u32,
}

impl Default for AutoTagSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: AutoTagMode::LocalEmbedding,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: DEFAULT_MAX_TAGS_PER_ARTICLE,
            similarity_threshold: DEFAULT_SIMILARITY_THRESHOLD,
            auto_on_ingest: true,
            llm_fallback_enabled: false,
            llm_daily_limit: 20,
        }
    }
}

impl AutoTagSettings {
    /// Clamp numeric fields to safe runtime bounds.
    pub fn sanitized(mut self) -> Self {
        self.max_tags_per_article = self.max_tags_per_article.clamp(1, 8);
        if !self.similarity_threshold.is_finite() {
            self.similarity_threshold = DEFAULT_SIMILARITY_THRESHOLD;
        }
        self.similarity_threshold = self.similarity_threshold.clamp(0.50, 0.95);
        self.llm_daily_limit = self.llm_daily_limit.clamp(1, 200);
        self
    }

    /// Load settings from SQLite, falling back cleanly to defaults if unset or
    /// malformed.
    pub fn from_conn(conn: &Connection) -> Self {
        db::get_setting(conn, SETTING_AUTO_TAG)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<AutoTagSettings>(&raw).ok())
            .unwrap_or_default()
            .sanitized()
    }

    /// Persist sanitized settings into the SQLite `settings` table.
    pub fn save_to_conn(&self, conn: &Connection) -> AppResult<Self> {
        let clean = self.clone().sanitized();
        let raw = serde_json::to_string(&clean).map_err(anyhow::Error::from)?;
        db::set_setting(conn, SETTING_AUTO_TAG, &raw)?;
        Ok(clean)
    }

    /// Whether L2 local embedding matching is requested by the current mode.
    pub fn uses_embeddings(&self) -> bool {
        matches!(self.mode, AutoTagMode::LocalEmbedding | AutoTagMode::Hybrid)
    }
}

/// Which funnel layer produced a candidate tag match.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TagMatchLayer {
    L1Rules,
    L2Embedding,
}

/// One proposed or applied tag with score and provenance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTagCandidate {
    pub tag_name: String,
    pub existing_tag_id: Option<i64>,
    pub layer: TagMatchLayer,
    pub score: f32,
    pub reason: String,
}

/// Result of evaluating or applying auto-tags to a single article.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTagArticleResult {
    pub article_id: i64,
    pub applied_tags: Vec<AutoTagCandidate>,
    pub existing_tags: Vec<String>,
    pub skipped_already_tagged: bool,
}

/// Aggregate statistics returned by a batched backfill run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTagBackfillReport {
    pub processed: usize,
    pub tagged_articles: usize,
    pub added_tags: usize,
    pub skipped: usize,
    pub l1_hits: usize,
    pub l2_hits: usize,
    pub embedding_used: bool,
}

/// Curated bilingual topic entry for zero-cost cold-start tagging.
#[derive(Debug, Clone, Copy)]
pub struct BuiltinTopicSpec {
    pub name: &'static str,
    pub keywords: &'static [&'static str],
    pub semantic_description: &'static str,
}

/// Curated bilingual built-in topic lexicon covering common reader domains.
pub const BUILTIN_TOPIC_LEXICON: &[BuiltinTopicSpec] = &[
    BuiltinTopicSpec {
        name: "AI",
        keywords: &[
            "ai",
            "llm",
            "gpt",
            "agent",
            "agents",
            "transformer",
            "embedding",
            "embeddings",
            "rag",
            "diffusion",
            "machine learning",
            "deep learning",
            "neural network",
            "人工智能",
            "大模型",
            "大语言模型",
            "机器学习",
            "深度学习",
            "智能体",
            "模型推理",
        ],
        semantic_description: "Artificial intelligence, large language models, machine learning, neural networks, agents, and AI research. 人工智能、大模型、机器学习、深度学习与智能体。",
    },
    BuiltinTopicSpec {
        name: "Engineering",
        keywords: &[
            "rust",
            "typescript",
            "golang",
            "python",
            "compiler",
            "database",
            "sqlite",
            "postgres",
            "distributed",
            "architecture",
            "performance",
            "benchmark",
            "refactoring",
            "software engineering",
            "工程实践",
            "架构设计",
            "性能优化",
            "数据库",
            "编译器",
            "后端开发",
        ],
        semantic_description: "Software engineering, systems architecture, compilers, databases, programming languages, and performance optimization. 软件工程、系统架构、编程语言、数据库与性能优化。",
    },
    BuiltinTopicSpec {
        name: "Security",
        keywords: &[
            "security",
            "vulnerability",
            "cve",
            "zero-day",
            "encryption",
            "cryptography",
            "auth",
            "oauth",
            "malware",
            "ransomware",
            "infosec",
            "cybersecurity",
            "网络安全",
            "漏洞",
            "信息安全",
            "加密",
            "攻防",
            "隐私保护",
        ],
        semantic_description: "Cybersecurity, vulnerabilities, cryptography, privacy protection, authentication, and threat analysis. 网络安全、漏洞分析、密码学、身份认证与隐私保护。",
    },
    BuiltinTopicSpec {
        name: "Open Source",
        keywords: &[
            "open source",
            "open-source",
            "opensource",
            "github",
            "mit license",
            "apache 2.0",
            "linux",
            "foss",
            "开源",
            "开源项目",
            "开源社区",
            "开源协议",
        ],
        semantic_description: "Open source software, community projects, repositories, Linux ecosystem, and open licenses. 开源软件、开源项目、开源社区与自由软件生态。",
    },
    BuiltinTopicSpec {
        name: "Design",
        keywords: &[
            "design",
            "ui",
            "ux",
            "typography",
            "accessibility",
            "a11y",
            "design system",
            "interface",
            "figma",
            "视觉设计",
            "交互设计",
            "界面设计",
            "设计系统",
            "排版",
            "无障碍",
        ],
        semantic_description: "User interface design, user experience, typography, design systems, visual craft, and accessibility. 交互设计、界面设计、字体排版、设计系统与无障碍体验。",
    },
    BuiltinTopicSpec {
        name: "Product",
        keywords: &[
            "product",
            "roadmap",
            "startup",
            "founder",
            "growth",
            "saas",
            "pricing",
            "retention",
            "user research",
            "产品经理",
            "产品设计",
            "创业",
            "商业模式",
            "用户增长",
            "需求分析",
        ],
        semantic_description: "Product management, strategy, startups, SaaS business models, user research, and product growth. 产品管理、产品策略、创业、商业模式与用户增长。",
    },
    BuiltinTopicSpec {
        name: "Finance",
        keywords: &[
            "finance",
            "market",
            "stocks",
            "economy",
            "macro",
            "inflation",
            "fed",
            "earnings",
            "investing",
            "vc",
            "venture capital",
            "金融",
            "财经",
            "宏观经济",
            "投资",
            "股市",
            "财报",
            "利率",
        ],
        semantic_description: "Finance, macroeconomics, investing, earnings reports, capital markets, and economic policy. 金融市场、宏观经济、投资理财、财报分析与资本动态。",
    },
    BuiltinTopicSpec {
        name: "Research",
        keywords: &[
            "arxiv",
            "paper",
            "preprint",
            "research",
            "study",
            "science",
            "physics",
            "biology",
            "mathematics",
            "论文",
            "学术研究",
            "科学研究",
            "前沿研究",
            "实验结果",
        ],
        semantic_description: "Academic research, scientific papers, preprints, experiments, and theoretical breakthroughs. 学术论文、科学研究、前沿实验与学科突破。",
    },
    BuiltinTopicSpec {
        name: "Cloud & DevOps",
        keywords: &[
            "kubernetes",
            "k8s",
            "docker",
            "cloud",
            "aws",
            "gcp",
            "azure",
            "devops",
            "ci/cd",
            "terraform",
            "observability",
            "sre",
            "云原生",
            "容器",
            "运维",
            "可观测性",
            "微服务",
        ],
        semantic_description: "Cloud computing, Kubernetes, containers, DevOps, CI/CD pipelines, infrastructure, and observability. 云计算、云原生、容器编排、运维自动化与可观测性。",
    },
    BuiltinTopicSpec {
        name: "Data",
        keywords: &[
            "analytics",
            "data engineering",
            "warehouse",
            "lakehouse",
            "spark",
            "parquet",
            "duckdb",
            "sql",
            "visualization",
            "数据工程",
            "数据分析",
            "数据仓库",
            "数据可视化",
        ],
        semantic_description: "Data engineering, analytics, SQL, data warehouses, pipelines, and data visualization. 数据工程、数据分析、数据仓库与可视化。",
    },
    BuiltinTopicSpec {
        name: "Hardware",
        keywords: &[
            "hardware",
            "chip",
            "semiconductor",
            "gpu",
            "cpu",
            "arm",
            "risc-v",
            "fpga",
            "silicon",
            "robotics",
            "芯片",
            "半导体",
            "硬件",
            "处理器",
            "机器人",
            "嵌入式",
        ],
        semantic_description: "Computer hardware, semiconductors, chips, GPUs, embedded systems, and robotics. 芯片半导体、计算硬件、嵌入式系统与机器人。",
    },
    BuiltinTopicSpec {
        name: "Web",
        keywords: &[
            "frontend",
            "browser",
            "css",
            "html",
            "javascript",
            "react",
            "wasm",
            "webassembly",
            "http",
            "pwa",
            "前端开发",
            "浏览器",
            "网页性能",
        ],
        semantic_description: "Web development, browsers, frontend frameworks, CSS, JavaScript, WebAssembly, and web standards. 前端开发、浏览器技术、Web 标准与网页性能。",
    },
];

/// Precomputed tag prototype vector used during L2 cosine similarity matching.
#[derive(Debug, Clone)]
pub struct TagPrototype {
    pub tag_name: String,
    pub existing_tag_id: Option<i64>,
    pub vector: Vec<f32>,
}

/// Returns `true` when `needle` appears in `haystack_lower` respecting ASCII
/// word boundaries for pure-ASCII tokens and direct substring matching for
/// CJK/non-ASCII tokens.
pub fn contains_keyword_boundary(haystack_lower: &str, needle: &str) -> bool {
    let needle_trimmed = needle.trim();
    if needle_trimmed.is_empty() {
        return false;
    }
    let needle_lower = needle_trimmed.to_lowercase();
    let is_ascii_only = needle_lower.is_ascii();

    // Avoid noisy 1-character matches in free text.
    if needle_lower.chars().count() < 2 {
        return false;
    }

    if !is_ascii_only {
        return haystack_lower.contains(&needle_lower);
    }

    let h_bytes = haystack_lower.as_bytes();
    let n_len = needle_lower.len();
    let mut start = 0usize;
    while let Some(pos) = haystack_lower[start..].find(&needle_lower) {
        let abs = start + pos;
        let left_ok = abs == 0 || !h_bytes[abs - 1].is_ascii_alphanumeric();
        let end = abs + n_len;
        let right_ok = end == h_bytes.len() || !h_bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
        if start >= haystack_lower.len() {
            break;
        }
    }
    false
}

/// Normalize a tag name key for case-insensitive deduplication.
fn norm_key(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Build the list of `(tag_name, existing_tag_id, prototype_text)` tuples for
/// L2 local embedding matching based on `source_scope`.
pub fn build_prototype_specs(
    existing_tags: &[Tag],
    scope: AutoTagSourceScope,
) -> Vec<(String, Option<i64>, String)> {
    let mut specs: Vec<(String, Option<i64>, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // Map built-in descriptions by normalized name so user tags that match a
    // curated topic inherit its richer bilingual semantic description.
    let builtin_by_key: HashMap<String, &BuiltinTopicSpec> = BUILTIN_TOPIC_LEXICON
        .iter()
        .map(|b| (norm_key(b.name), b))
        .collect();

    for tag in existing_tags {
        let key = norm_key(&tag.name);
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        let desc = if let Some(spec) = builtin_by_key.get(&key) {
            format!("{}: {}", tag.name.trim(), spec.semantic_description)
        } else {
            format!("Topic tag: {}", tag.name.trim())
        };
        specs.push((tag.name.trim().to_string(), Some(tag.id), desc));
    }

    if scope == AutoTagSourceScope::ExistingAndBuiltin {
        for spec in BUILTIN_TOPIC_LEXICON {
            let key = norm_key(spec.name);
            if seen.insert(key) {
                specs.push((
                    spec.name.to_string(),
                    None,
                    format!("{}: {}", spec.name, spec.semantic_description),
                ));
            }
        }
    }

    specs
}

/// L1 deterministic rule & metadata matcher ($0, <1ms).
///
/// Scores matches across title, feed/folder metadata, optional RSS categories,
/// and a bounded body excerpt. Never proposes tags already attached to the
/// article.
pub fn match_l1_rules(
    article: &AutoTagArticleInput,
    existing_tags: &[Tag],
    settings: &AutoTagSettings,
) -> Vec<AutoTagCandidate> {
    if settings.mode == AutoTagMode::Off {
        return Vec::new();
    }

    let existing_on_article: HashSet<String> = article
        .existing_tag_names
        .iter()
        .map(|s| norm_key(s))
        .collect();

    let title_lower = article.title.to_lowercase();
    let meta_lower = format!(
        "{} {} {}",
        article.feed_title,
        article.folder_name.as_deref().unwrap_or(""),
        article.categories.join(" ")
    )
    .to_lowercase();
    let body_excerpt: String = article
        .body_text
        .chars()
        .take(L1_BODY_EXCERPT_CHARS)
        .collect::<String>()
        .to_lowercase();

    let mut best_by_key: HashMap<String, AutoTagCandidate> = HashMap::new();

    // Helper to record a candidate keeping the highest score per normalized tag.
    let mut record = |name: String, existing_id: Option<i64>, score: f32, reason: String| {
        let key = norm_key(&name);
        if key.is_empty() || existing_on_article.contains(&key) {
            return;
        }
        match best_by_key.get(&key) {
            Some(prev) if prev.score >= score => {}
            _ => {
                best_by_key.insert(
                    key,
                    AutoTagCandidate {
                        tag_name: name,
                        existing_tag_id: existing_id,
                        layer: TagMatchLayer::L1Rules,
                        score,
                        reason,
                    },
                );
            }
        }
    };

    // 1. Match user's existing tags first (preserves personal vocabulary).
    let mut existing_id_by_key: HashMap<String, (i64, String)> = HashMap::new();
    for tag in existing_tags {
        let trimmed = tag.name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = norm_key(trimmed);
        existing_id_by_key.insert(key.clone(), (tag.id, trimmed.to_string()));

        // Exact RSS category or folder name match is the highest-confidence L1 signal.
        let exact_category_or_folder = article.categories.iter().any(|c| norm_key(c) == key)
            || article
                .folder_name
                .as_deref()
                .is_some_and(|f| norm_key(f) == key);
        if exact_category_or_folder {
            record(
                trimmed.to_string(),
                Some(tag.id),
                0.98,
                "metadata:category_or_folder".to_string(),
            );
            continue;
        }

        if contains_keyword_boundary(&title_lower, trimmed) {
            record(
                trimmed.to_string(),
                Some(tag.id),
                0.95,
                format!("title:{trimmed}"),
            );
        } else if contains_keyword_boundary(&meta_lower, trimmed) {
            record(
                trimmed.to_string(),
                Some(tag.id),
                0.90,
                format!("feed_meta:{trimmed}"),
            );
        } else if contains_keyword_boundary(&body_excerpt, trimmed) {
            record(
                trimmed.to_string(),
                Some(tag.id),
                0.82,
                format!("body:{trimmed}"),
            );
        }
    }

    // 2. Match curated bilingual built-in topic lexicon when enabled.
    if settings.source_scope == AutoTagSourceScope::ExistingAndBuiltin {
        for spec in BUILTIN_TOPIC_LEXICON {
            let key = norm_key(spec.name);
            let (tag_id, canonical_name) = existing_id_by_key
                .get(&key)
                .map(|(id, name)| (Some(*id), name.clone()))
                .unwrap_or_else(|| (None, spec.name.to_string()));

            let mut best_hit: Option<(f32, String)> = None;
            for kw in spec.keywords {
                let hit = if contains_keyword_boundary(&title_lower, kw) {
                    Some((0.94_f32, format!("lexicon_title:{kw}")))
                } else if contains_keyword_boundary(&meta_lower, kw) {
                    Some((0.88_f32, format!("lexicon_meta:{kw}")))
                } else if contains_keyword_boundary(&body_excerpt, kw) {
                    Some((0.80_f32, format!("lexicon_body:{kw}")))
                } else {
                    None
                };
                if let Some((score, reason)) = hit {
                    if best_hit.as_ref().is_none_or(|(prev, _)| score > *prev) {
                        best_hit = Some((score, reason));
                    }
                }
            }

            if let Some((score, reason)) = best_hit {
                record(canonical_name, tag_id, score, reason);
            }
        }
    }

    let mut candidates: Vec<AutoTagCandidate> = best_by_key.into_values().collect();
    candidates.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.tag_name.to_lowercase().cmp(&b.tag_name.to_lowercase()))
    });
    candidates.truncate(settings.max_tags_per_article);
    candidates
}

/// L2 local embedding cosine-similarity matcher ($0 API cost).
///
/// Ranks tag prototypes against the normalized article vector using
/// [`embeddings::dot_product`], filters by `settings.similarity_threshold`,
/// excludes tags already present on the article or already selected by L1, and
/// returns up to `remaining_slots` candidates.
pub fn match_l2_embeddings(
    article_vector: &[f32],
    prototypes: &[TagPrototype],
    exclude_keys: &HashSet<String>,
    similarity_threshold: f32,
    remaining_slots: usize,
) -> Vec<AutoTagCandidate> {
    if remaining_slots == 0 || article_vector.is_empty() || prototypes.is_empty() {
        return Vec::new();
    }

    // Ensure unit length even if a caller passes an unnormalized test vector.
    let mut normalized_article = article_vector.to_vec();
    embeddings::l2_normalize(&mut normalized_article);

    let mut scored: Vec<AutoTagCandidate> = Vec::new();
    for proto in prototypes {
        if proto.vector.len() != normalized_article.len() {
            continue;
        }
        let key = norm_key(&proto.tag_name);
        if key.is_empty() || exclude_keys.contains(&key) {
            continue;
        }
        let sim = embeddings::dot_product(&normalized_article, &proto.vector);
        if sim >= similarity_threshold {
            scored.push(AutoTagCandidate {
                tag_name: proto.tag_name.clone(),
                existing_tag_id: proto.existing_tag_id,
                layer: TagMatchLayer::L2Embedding,
                score: sim,
                reason: format!("cosine:{sim:.3}"),
            });
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.tag_name.to_lowercase().cmp(&b.tag_name.to_lowercase()))
    });
    scored.truncate(remaining_slots);
    scored
}

/// Evaluate L1 + L2 auto-tag candidates for one article without mutating DB.
pub fn evaluate_article_auto_tags(
    article: &AutoTagArticleInput,
    existing_tags: &[Tag],
    settings: &AutoTagSettings,
    article_vector: Option<&[f32]>,
    prototypes: &[TagPrototype],
) -> AutoTagArticleResult {
    let settings = settings.clone().sanitized();
    if settings.mode == AutoTagMode::Off {
        return AutoTagArticleResult {
            article_id: article.id,
            applied_tags: Vec::new(),
            existing_tags: article.existing_tag_names.clone(),
            skipped_already_tagged: false,
        };
    }

    let mut selected = match_l1_rules(article, existing_tags, &settings);

    if settings.uses_embeddings() && selected.len() < settings.max_tags_per_article {
        if let Some(vec) = article_vector {
            let mut exclude: HashSet<String> = article
                .existing_tag_names
                .iter()
                .map(|s| norm_key(s))
                .collect();
            for c in &selected {
                exclude.insert(norm_key(&c.tag_name));
            }
            let remaining = settings.max_tags_per_article.saturating_sub(selected.len());
            let l2 = match_l2_embeddings(
                vec,
                prototypes,
                &exclude,
                settings.similarity_threshold,
                remaining,
            );
            selected.extend(l2);
        }
    }

    AutoTagArticleResult {
        article_id: article.id,
        applied_tags: selected,
        existing_tags: article.existing_tag_names.clone(),
        skipped_already_tagged: false,
    }
}

/// Persist candidate tags to `article_tags` without ever removing or modifying
/// existing user-added tags. Returns the count of newly attached tag links.
pub fn apply_candidates_to_article(
    conn: &Connection,
    article_id: i64,
    candidates: &[AutoTagCandidate],
) -> AppResult<usize> {
    if candidates.is_empty() {
        return Ok(0);
    }
    let existing_before: HashSet<i64> = db::tags_for_article(conn, article_id)?
        .into_iter()
        .map(|t| t.id)
        .collect();

    let mut added = 0usize;
    for candidate in candidates {
        let tag_id = match candidate.existing_tag_id {
            Some(id) => id,
            None => db::create_tag(conn, &candidate.tag_name)?,
        };
        if !existing_before.contains(&tag_id) {
            db::set_article_tag(conn, article_id, tag_id, true)?;
            added += 1;
        }
    }
    Ok(added)
}

/// Synchronous batched backfill helper (usable in unit tests and offline CLI
/// without an async runtime). Accepts optional precomputed article vectors and
/// tag prototypes.
pub fn run_backfill_on_inputs(
    conn: &Connection,
    articles: &[AutoTagArticleInput],
    settings: &AutoTagSettings,
    article_vectors: &HashMap<i64, Vec<f32>>,
    prototypes: &[TagPrototype],
    skip_if_already_tagged: bool,
) -> AppResult<AutoTagBackfillReport> {
    let settings = settings.clone().sanitized();
    let mut report = AutoTagBackfillReport {
        embedding_used: settings.uses_embeddings() && !prototypes.is_empty(),
        ..Default::default()
    };

    if settings.mode == AutoTagMode::Off {
        return Ok(report);
    }

    let mut existing_tags = db::list_tags(conn)?;

    for article in articles {
        report.processed += 1;
        if skip_if_already_tagged && !article.existing_tag_names.is_empty() {
            report.skipped += 1;
            continue;
        }

        let vec = article_vectors.get(&article.id).map(Vec::as_slice);
        let eval = evaluate_article_auto_tags(article, &existing_tags, &settings, vec, prototypes);
        if eval.applied_tags.is_empty() {
            report.skipped += 1;
            continue;
        }

        let added = apply_candidates_to_article(conn, article.id, &eval.applied_tags)?;
        if added > 0 {
            report.tagged_articles += 1;
            report.added_tags += added;
            for cand in &eval.applied_tags {
                match cand.layer {
                    TagMatchLayer::L1Rules => report.l1_hits += 1,
                    TagMatchLayer::L2Embedding => report.l2_hits += 1,
                }
            }
            // Refresh existing_tags if a new built-in tag was materialized so
            // subsequent articles reuse its tag id immediately.
            if eval
                .applied_tags
                .iter()
                .any(|c| c.existing_tag_id.is_none())
            {
                existing_tags = db::list_tags(conn)?;
            }
        } else {
            report.skipped += 1;
        }
    }

    Ok(report)
}

/// Build normalized L2 tag prototypes using Papr's local [`EmbeddingManager`].
/// Returns an empty vector (graceful L1 fallback) if embeddings are disabled or
/// the local model is not yet ready.
pub async fn build_tag_prototypes(
    embeddings_mgr: &EmbeddingManager,
    emb_settings: &EmbeddingSettings,
    existing_tags: &[Tag],
    scope: AutoTagSourceScope,
) -> Vec<TagPrototype> {
    if emb_settings.engine == "disabled" {
        return Vec::new();
    }
    let specs = build_prototype_specs(existing_tags, scope);
    if specs.is_empty() {
        return Vec::new();
    }
    let is_e5 = emb_settings.uses_e5_prefix();
    let inputs: Vec<String> = specs
        .iter()
        .map(|(_, _, desc)| embeddings::build_query_input(desc, is_e5))
        .collect();

    let Ok(vectors) = embeddings_mgr.embed_passages(emb_settings, &inputs).await else {
        return Vec::new();
    };

    specs
        .into_iter()
        .zip(vectors)
        .filter_map(|((tag_name, existing_tag_id, _), mut vec)| {
            if vec.is_empty() {
                return None;
            }
            embeddings::l2_normalize(&mut vec);
            Some(TagPrototype {
                tag_name,
                existing_tag_id,
                vector: vec,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_vec(values: &[f32]) -> Vec<f32> {
        let mut v = values.to_vec();
        embeddings::l2_normalize(&mut v);
        v
    }

    fn sample_article(id: i64, title: &str, body: &str) -> AutoTagArticleInput {
        AutoTagArticleInput {
            id,
            title: title.to_string(),
            feed_title: "Tech Feed".to_string(),
            folder_name: None,
            url: None,
            body_text: body.to_string(),
            categories: Vec::new(),
            existing_tag_names: Vec::new(),
        }
    }

    fn open_test_db() -> Connection {
        db::open(std::path::Path::new(":memory:")).expect("in-memory sqlite")
    }

    fn seed_feed_and_article(
        conn: &Connection,
        feed_title: &str,
        article_guid: &str,
        title: &str,
        body: &str,
    ) -> i64 {
        conn.execute(
            "INSERT OR IGNORE INTO feeds(feed_url, title) VALUES (?1, ?2)",
            rusqlite::params![format!("https://example.com/{feed_title}.xml"), feed_title],
        )
        .expect("insert feed");
        let feed_id: i64 = conn
            .query_row(
                "SELECT id FROM feeds WHERE title = ?1",
                rusqlite::params![feed_title],
                |r| r.get(0),
            )
            .expect("feed id");
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![feed_id, article_guid, title, body],
        )
        .expect("insert article");
        conn.last_insert_rowid()
    }

    #[test]
    fn ascii_word_boundary_prevents_false_positives() {
        assert!(!contains_keyword_boundary("daily email maintenance", "ai"));
        assert!(!contains_keyword_boundary("again and said", "ai"));
        assert!(contains_keyword_boundary("new ai model release", "ai"));
        assert!(contains_keyword_boundary("building (ai) tools", "ai"));
        assert!(contains_keyword_boundary("大模型推理性能提升", "大模型"));
        assert!(!contains_keyword_boundary("short x tag", "x"));
    }

    #[test]
    fn l1_matches_english_and_chinese_lexicon_and_existing_tags() {
        let existing = vec![Tag {
            id: 10,
            name: "Rust".to_string(),
            color: "clay".to_string(),
            position: 0,
            article_count: 1,
        }];
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 3,
            ..Default::default()
        };

        let en_article = sample_article(
            1,
            "Building a local LLM agent in Rust",
            "An open source engineering deep dive into compiler performance.",
        );
        let hits = match_l1_rules(&en_article, &existing, &settings);
        let names: Vec<&str> = hits.iter().map(|c| c.tag_name.as_str()).collect();
        assert!(
            names.contains(&"Rust"),
            "expected existing tag Rust: {names:?}"
        );
        assert!(names.contains(&"AI"), "expected builtin tag AI: {names:?}");
        assert!(hits.len() <= 3);

        let zh_article = sample_article(
            2,
            "大模型漏洞分析与网络安全防护指南",
            "本文介绍最新的开源安全工具与加密实践。",
        );
        let zh_hits = match_l1_rules(&zh_article, &existing, &settings);
        let zh_names: Vec<&str> = zh_hits.iter().map(|c| c.tag_name.as_str()).collect();
        assert!(
            zh_names.contains(&"AI"),
            "expected ZH AI match: {zh_names:?}"
        );
        assert!(
            zh_names.contains(&"Security"),
            "expected ZH Security match: {zh_names:?}"
        );
    }

    #[test]
    fn l1_respects_existing_only_scope() {
        let existing = vec![Tag {
            id: 1,
            name: "Databases".to_string(),
            color: "clay".to_string(),
            position: 0,
            article_count: 0,
        }];
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingOnly,
            max_tags_per_article: 3,
            ..Default::default()
        };
        let article = sample_article(
            1,
            "Zero-day vulnerability in browser",
            "Cybersecurity advisory with CVE details.",
        );
        let hits = match_l1_rules(&article, &existing, &settings);
        assert!(
            hits.is_empty(),
            "existing_only must not emit built-in tags: {hits:?}"
        );
    }

    #[test]
    fn l2_ranks_by_cosine_similarity_and_filters_by_threshold() {
        let prototypes = vec![
            TagPrototype {
                tag_name: "AI".to_string(),
                existing_tag_id: Some(1),
                vector: unit_vec(&[0.95, 0.30, 0.0, 0.0]),
            },
            TagPrototype {
                tag_name: "Research".to_string(),
                existing_tag_id: None,
                vector: unit_vec(&[0.85, 0.50, 0.0, 0.0]),
            },
            TagPrototype {
                tag_name: "Finance".to_string(),
                existing_tag_id: None,
                vector: unit_vec(&[0.0, 0.0, 1.0, 0.0]),
            },
        ];
        let article_vec = unit_vec(&[1.0, 0.25, 0.0, 0.0]);
        let hits = match_l2_embeddings(&article_vec, &prototypes, &HashSet::new(), 0.80, 2);

        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].tag_name, "AI");
        assert_eq!(hits[0].layer, TagMatchLayer::L2Embedding);
        assert_eq!(hits[1].tag_name, "Research");
        assert!(hits[0].score > hits[1].score);
        assert!(hits.iter().all(|h| h.score >= 0.80));
    }

    #[test]
    fn manual_tags_are_never_overwritten_or_deleted_and_runs_are_idempotent() {
        let conn = open_test_db();
        let manual_tag_id = db::create_tag(&conn, "MustRead").expect("create manual tag");
        let article_id = seed_feed_and_article(
            &conn,
            "Systems",
            "g-1",
            "LLM inference performance in Rust",
            "Deep dive into transformer kernels.",
        );
        db::set_article_tag(&conn, article_id, manual_tag_id, true).expect("attach manual tag");

        let input = db::load_auto_tag_article_input(&conn, article_id)
            .expect("load input")
            .expect("exists");
        let existing_tags = db::list_tags(&conn).expect("list tags");
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 2,
            ..Default::default()
        };

        let eval1 = evaluate_article_auto_tags(&input, &existing_tags, &settings, None, &[]);
        assert!(!eval1.applied_tags.is_empty());
        let added1 = apply_candidates_to_article(&conn, article_id, &eval1.applied_tags)
            .expect("apply first time");
        assert!(added1 >= 1);

        // Re-running with the same candidates must be strictly idempotent.
        let added2 = apply_candidates_to_article(&conn, article_id, &eval1.applied_tags)
            .expect("apply second time");
        assert_eq!(added2, 0);

        let final_tags: Vec<String> = db::tags_for_article(&conn, article_id)
            .expect("tags after")
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(
            final_tags.contains(&"MustRead".to_string()),
            "manual tag must be preserved: {final_tags:?}"
        );
    }

    #[test]
    fn batch_backfill_reports_l1_and_l2_stats_and_skips_tagged_articles() {
        let conn = open_test_db();
        let manual_id = db::create_tag(&conn, "Pinned").expect("create tag");

        let a1 = seed_feed_and_article(
            &conn,
            "AI News",
            "bf-1",
            "Open source LLM benchmark",
            "Comparing inference latency.",
        );
        let a2 = seed_feed_and_article(
            &conn,
            "General",
            "bf-2",
            "Quarterly outlook for global markets",
            "Subtle prose without explicit keywords.",
        );
        let a3 = seed_feed_and_article(
            &conn,
            "Personal",
            "bf-3",
            "Already tagged article about AI",
            "Should be skipped during untagged backfill.",
        );
        db::set_article_tag(&conn, a3, manual_id, true).expect("attach manual tag");

        let inputs = db::list_articles_for_auto_tag_by_ids(&conn, &[a1, a2, a3]).expect("load");
        let prototypes = vec![TagPrototype {
            tag_name: "Finance".to_string(),
            existing_tag_id: None,
            vector: unit_vec(&[0.0, 1.0, 0.0, 0.0]),
        }];
        let mut vectors = HashMap::new();
        vectors.insert(a2, unit_vec(&[0.05, 0.99, 0.0, 0.0]));

        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::LocalEmbedding,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 2,
            similarity_threshold: 0.80,
            ..Default::default()
        };

        let report = run_backfill_on_inputs(&conn, &inputs, &settings, &vectors, &prototypes, true)
            .expect("run backfill");

        assert_eq!(report.processed, 3);
        assert_eq!(report.tagged_articles, 2);
        assert_eq!(report.skipped, 1);
        assert!(report.l1_hits >= 1, "expected L1 hit for a1");
        assert_eq!(report.l2_hits, 1, "expected L2 hit for a2");
        assert!(report.embedding_used);

        // Second backfill pass over untagged articles finds nothing left to tag.
        let remaining_untagged = db::list_untagged_articles_for_auto_tag(&conn, 50).expect("list");
        assert!(remaining_untagged.is_empty());
    }

    #[test]
    fn settings_roundtrip_and_sanitization() {
        let conn = open_test_db();
        let raw = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::Hybrid,
            source_scope: AutoTagSourceScope::ExistingOnly,
            max_tags_per_article: 99,
            similarity_threshold: 1.5,
            auto_on_ingest: false,
            llm_fallback_enabled: true,
            llm_daily_limit: 0,
        };
        let saved = raw.save_to_conn(&conn).expect("save");
        assert_eq!(saved.max_tags_per_article, 8);
        assert!((saved.similarity_threshold - 0.95).abs() < 1e-6);
        assert_eq!(saved.llm_daily_limit, 1);

        let loaded = AutoTagSettings::from_conn(&conn);
        assert_eq!(loaded, saved);
    }
}
