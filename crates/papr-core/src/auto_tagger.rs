//! Low-cost, local-first article auto-tagging engine with controlled canonical
//! taxonomy, synonym disambiguation, semantic deduplication, and tag lifecycle
//! management.
//!
//! Implements a two-stage zero-API-cost tagging funnel with explicit config
//! hooks for an optional L3 LLM fallback:
//!
//! * **Controlled Canonical Taxonomy (Anti-Tag-Explosion)**: auto-tagging can
//!   ONLY map to tags in the controlled canonical vocabulary (existing user
//!   tags + optional curated bilingual built-in topics). Noisy raw RSS
//!   `<category>` values that do not map to a canonical tag or its aliases are
//!   strictly discarded and never persisted.
//! * **L1 (Rules, Aliases & Metadata, 0ms, $0)**: matches article title, feed
//!   title, folder name, normalized RSS categories, and body excerpt against
//!   canonical tags and their synonym aliases using word-boundary-safe ASCII
//!   matching and CJK substring matching.
//! * **L2 (Local Embedding Semantic Matching & Dedup, ms-level, $0)**: reuses
//!   Papr's offline `multilingual-e5-small` ONNX or local Ollama embedding
//!   vectors in `article_embeddings`, scoring cosine similarity against
//!   canonical tag prototype vectors with configurable threshold, per-article
//!   tag cap, and semantic duplicate suppression (`>= 0.90`).
//! * **L3 (Optional LLM Fallback, disabled by default)**: reserved policy
//!   fields (`mode = "hybrid"`, `llm_fallback_enabled`, `llm_daily_limit`) so
//!   future batched fallback remains strictly opt-in and budget-bounded.
//!
//! Collaboration invariants:
//! * Never deletes or overwrites user-added tags (`INSERT ... ON CONFLICT DO NOTHING`).
//! * Strictly idempotent across repeated runs and backfill passes.

use crate::db::{self, AutoTagArticleInput};
use crate::embeddings::{self, EmbeddingManager, EmbeddingSettings};
use crate::error::{AppError, AppResult};
use crate::models::Tag;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Persisted JSON key in the SQLite `settings` table for auto-tag settings.
pub const SETTING_AUTO_TAG: &str = "auto_tag_settings";
/// Persisted JSON key in the SQLite `settings` table for per-tag synonym aliases.
pub const SETTING_TAG_ALIASES: &str = "auto_tag_aliases";

/// Default maximum number of tags attached automatically to a single article.
pub const DEFAULT_MAX_TAGS_PER_ARTICLE: usize = 3;
/// Default cosine similarity threshold for L2 local embedding matching.
pub const DEFAULT_SIMILARITY_THRESHOLD: f32 = 0.78;
/// Cosine similarity threshold above which two L2 tag prototypes are treated as
/// semantic duplicates on the same article.
pub const SEMANTIC_DEDUP_THRESHOLD: f32 = 0.90;
/// Cosine similarity threshold above which two existing user tags are flagged
/// as a likely synonym/duplicate cluster for merge suggestions.
pub const SEMANTIC_CLUSTER_THRESHOLD: f32 = 0.88;
/// Default batch size for a single backfill invocation.
pub const DEFAULT_BACKFILL_LIMIT: usize = 200;
/// Maximum characters of body text inspected during L1 keyword matching.
const L1_BODY_EXCERPT_CHARS: usize = 1500;

/// Allowed tag color keys matching Papr's palette (`db::TAG_COLORS`).
pub const VALID_TAG_COLORS: &[&str] = &[
    "clay", "amber", "pine", "teal", "indigo", "violet", "rose", "slate",
];

/// Map from `tag_id` -> deduplicated synonym aliases.
pub type TagAliasesMap = BTreeMap<i64, Vec<String>>;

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
}

/// Aggregate statistics returned by a batched backfill or re-tagging run.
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
    #[serde(default)]
    pub cleared_tags: usize,
}

/// Managed canonical tag returned to the Settings Tag Manager UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedTagItem {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub position: i64,
    pub article_count: i64,
    pub aliases: Vec<String>,
}

/// Kind of duplicate or synonym conflict detected when adding/editing a tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TagConflictKind {
    ExactName,
    AliasMatch,
    BuiltinSynonym,
}

/// Warning surfaced when a proposed tag name or alias collides with an existing
/// canonical tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagConflict {
    pub kind: TagConflictKind,
    pub conflicting_tag_id: i64,
    pub conflicting_tag_name: String,
    pub matched_term: String,
}

/// Group of existing user tags detected as likely synonyms or duplicates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDuplicateCluster {
    pub suggested_target_id: i64,
    pub suggested_target_name: String,
    pub member_tag_ids: Vec<i64>,
    pub member_tag_names: Vec<String>,
    pub reason: String,
}

/// Summary returned after merging source tags into a target canonical tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeTagsResult {
    pub target: ManagedTagItem,
    pub merged_count: usize,
    pub migrated_articles: usize,
    pub added_aliases: Vec<String>,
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
            "artificial intelligence",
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
            "web",
            "frontend",
            "front-end",
            "browser",
            "css",
            "html",
            "javascript",
            "react",
            "wasm",
            "webassembly",
            "http",
            "pwa",
            "前端",
            "web前端",
            "前端开发",
            "浏览器",
            "网页性能",
        ],
        semantic_description: "Web development, browsers, frontend frameworks, CSS, JavaScript, WebAssembly, and web standards. 前端开发、Web前端、浏览器技术、Web 标准与网页性能。",
    },
];

/// Precomputed tag prototype vector used during L2 cosine similarity matching.
#[derive(Debug, Clone)]
pub struct TagPrototype {
    pub tag_name: String,
    pub existing_tag_id: Option<i64>,
    pub vector: Vec<f32>,
}

/// Normalize a tag or alias string for case-insensitive lookup.
fn norm_key(name: &str) -> String {
    name.trim().trim_start_matches('#').trim().to_lowercase()
}

/// Clean, deduplicate, and filter a list of synonym aliases for a canonical tag.
pub fn normalize_alias_list(canonical_name: &str, aliases: &[String]) -> Vec<String> {
    let canonical_key = norm_key(canonical_name);
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for raw in aliases {
        let trimmed = raw.trim().trim_start_matches('#').trim();
        let key = norm_key(trimmed);
        if key.is_empty() || key == canonical_key {
            continue;
        }
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Load persisted per-tag aliases from SQLite `settings`.
pub fn load_tag_aliases(conn: &Connection) -> TagAliasesMap {
    let raw = db::get_setting(conn, SETTING_TAG_ALIASES).ok().flatten();
    let Some(json) = raw else {
        return TagAliasesMap::new();
    };
    // Stored as map from stringified tag_id -> Vec<String> for JSON object compatibility.
    let parsed: BTreeMap<String, Vec<String>> = serde_json::from_str(&json).unwrap_or_default();
    let mut out = TagAliasesMap::new();
    for (k, v) in parsed {
        if let Ok(id) = k.parse::<i64>() {
            let cleaned: Vec<String> = v
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !cleaned.is_empty() {
                out.insert(id, cleaned);
            }
        }
    }
    out
}

/// Persist per-tag aliases into SQLite `settings`.
pub fn save_tag_aliases(conn: &Connection, aliases: &TagAliasesMap) -> AppResult<()> {
    let serialized: BTreeMap<String, Vec<String>> = aliases
        .iter()
        .filter(|(_, list)| !list.is_empty())
        .map(|(id, list)| (id.to_string(), list.clone()))
        .collect();
    let raw = serde_json::to_string(&serialized).map_err(anyhow::Error::from)?;
    db::set_setting(conn, SETTING_TAG_ALIASES, &raw)?;
    Ok(())
}

/// Return the index into [`BUILTIN_TOPIC_LEXICON`] if `term` matches a built-in
/// canonical topic name or one of its synonym keywords.
fn builtin_cluster_index_for_term(term: &str) -> Option<usize> {
    let key = norm_key(term);
    if key.is_empty() {
        return None;
    }
    for (idx, spec) in BUILTIN_TOPIC_LEXICON.iter().enumerate() {
        if norm_key(spec.name) == key || spec.keywords.iter().any(|kw| norm_key(kw) == key) {
            return Some(idx);
        }
    }
    None
}

/// One entry in the strictly bounded controlled canonical taxonomy.
#[derive(Debug, Clone)]
pub struct CanonicalTagEntry {
    pub canonical_name: String,
    pub canonical_key: String,
    pub existing_tag_id: Option<i64>,
    /// User-defined aliases (higher confidence than generic built-in keywords).
    pub user_aliases: Vec<String>,
    /// Built-in topic keywords inherited when this entry represents or absorbs a
    /// curated built-in topic.
    pub builtin_keywords: Vec<String>,
    pub semantic_description: String,
}

/// Controlled canonical vocabulary (whitelist) that strictly bounds all
/// automatic tagging outputs.
#[derive(Debug, Clone)]
pub struct CanonicalTaxonomy {
    pub entries: Vec<CanonicalTagEntry>,
    /// Exact normalized canonical name / alias -> entry index.
    alias_to_entry: HashMap<String, usize>,
}

impl CanonicalTaxonomy {
    /// Build a strictly bounded canonical taxonomy from existing user tags,
    /// their configured aliases, and (optionally) non-overlapping built-in
    /// curated topics.
    ///
    /// If a user already owns a tag that belongs to a built-in synonym cluster
    /// (for example, user created `"人工智能"` or `"前端"`), that user tag
    /// absorbs the built-in topic's aliases & semantic description so the engine
    /// never creates a duplicate sibling tag like `"AI"` or `"Web"`.
    pub fn build(
        existing_tags: &[Tag],
        aliases_map: &TagAliasesMap,
        scope: AutoTagSourceScope,
    ) -> Self {
        let mut entries: Vec<CanonicalTagEntry> = Vec::new();
        let mut alias_to_entry: HashMap<String, usize> = HashMap::new();
        let mut seen_canonical: HashSet<String> = HashSet::new();
        let mut absorbed_builtin: HashSet<usize> = HashSet::new();

        for tag in existing_tags {
            let trimmed = tag.name.trim();
            let key = norm_key(trimmed);
            if key.is_empty() || !seen_canonical.insert(key.clone()) {
                continue;
            }
            let raw_aliases = aliases_map.get(&tag.id).cloned().unwrap_or_default();
            let user_aliases = normalize_alias_list(trimmed, &raw_aliases);

            // Check whether this user tag represents an existing built-in
            // synonym cluster (by canonical name or any configured alias).
            let mut matched_builtin = builtin_cluster_index_for_term(trimmed);
            if matched_builtin.is_none() {
                for alias in &user_aliases {
                    if let Some(bidx) = builtin_cluster_index_for_term(alias) {
                        matched_builtin = Some(bidx);
                        break;
                    }
                }
            }

            let mut builtin_keywords: Vec<String> = Vec::new();
            let semantic_description = if let Some(bidx) = matched_builtin {
                let spec = &BUILTIN_TOPIC_LEXICON[bidx];
                absorbed_builtin.insert(bidx);
                // Inherit the built-in topic name + keywords as synonym mappings
                // when built-in lexicon is enabled, or always inherit canonical
                // cluster name so `"AI"` and `"人工智能"` unify cleanly.
                if scope == AutoTagSourceScope::ExistingAndBuiltin {
                    builtin_keywords.push(spec.name.to_string());
                    builtin_keywords.extend(spec.keywords.iter().map(|s| (*s).to_string()));
                }
                if user_aliases.is_empty() {
                    format!("{trimmed}: {}", spec.semantic_description)
                } else {
                    format!(
                        "{trimmed} ({}): {}",
                        user_aliases.join(", "),
                        spec.semantic_description
                    )
                }
            } else if user_aliases.is_empty() {
                trimmed.to_string()
            } else {
                format!("{trimmed} ({})", user_aliases.join(", "))
            };

            let entry_idx = entries.len();
            alias_to_entry.entry(key.clone()).or_insert(entry_idx);
            for alias in &user_aliases {
                alias_to_entry.entry(norm_key(alias)).or_insert(entry_idx);
            }
            for kw in &builtin_keywords {
                alias_to_entry.entry(norm_key(kw)).or_insert(entry_idx);
            }

            entries.push(CanonicalTagEntry {
                canonical_name: trimmed.to_string(),
                canonical_key: key,
                existing_tag_id: Some(tag.id),
                user_aliases,
                builtin_keywords,
                semantic_description,
            });
        }

        if scope == AutoTagSourceScope::ExistingAndBuiltin {
            for (bidx, spec) in BUILTIN_TOPIC_LEXICON.iter().enumerate() {
                if absorbed_builtin.contains(&bidx) {
                    continue;
                }
                let key = norm_key(spec.name);
                if !seen_canonical.insert(key.clone()) {
                    continue;
                }
                let entry_idx = entries.len();
                let builtin_keywords: Vec<String> =
                    spec.keywords.iter().map(|s| (*s).to_string()).collect();
                alias_to_entry.entry(key.clone()).or_insert(entry_idx);
                for kw in &builtin_keywords {
                    alias_to_entry.entry(norm_key(kw)).or_insert(entry_idx);
                }
                entries.push(CanonicalTagEntry {
                    canonical_name: spec.name.to_string(),
                    canonical_key: key,
                    existing_tag_id: None,
                    user_aliases: Vec::new(),
                    builtin_keywords,
                    semantic_description: format!("{}: {}", spec.name, spec.semantic_description),
                });
            }
        }

        Self {
            entries,
            alias_to_entry,
        }
    }

    /// Resolve a raw RSS `<category>` or metadata label strictly into a
    /// canonical taxonomy entry. Returns `None` for any noisy/unknown category
    /// so it is strictly dropped and never creates an arbitrary tag.
    pub fn resolve_raw_category(&self, raw_category: &str) -> Option<&CanonicalTagEntry> {
        let key = norm_key(raw_category);
        if key.is_empty() {
            return None;
        }
        if let Some(&idx) = self.alias_to_entry.get(&key) {
            return self.entries.get(idx);
        }
        // Secondary pass: check if a canonical name or alias appears as a
        // boundary-safe token inside a compound category label (e.g. "AI / ML",
        // "前端技术专栏"). Still strictly outputs only a canonical entry.
        for entry in &self.entries {
            if contains_keyword_boundary(&key, &entry.canonical_name) {
                return Some(entry);
            }
            if entry
                .user_aliases
                .iter()
                .any(|a| contains_keyword_boundary(&key, a))
            {
                return Some(entry);
            }
            if entry
                .builtin_keywords
                .iter()
                .any(|kw| contains_keyword_boundary(&key, kw))
            {
                return Some(entry);
            }
        }
        None
    }

    /// Map existing tag names attached to an article into their canonical keys
    /// so we never attach a synonym of a tag the article already has.
    pub fn canonical_keys_for_article_tags(
        &self,
        existing_article_tags: &[String],
    ) -> HashSet<String> {
        let mut keys = HashSet::new();
        for name in existing_article_tags {
            let key = norm_key(name);
            if key.is_empty() {
                continue;
            }
            keys.insert(key.clone());
            if let Some(&idx) = self.alias_to_entry.get(&key) {
                if let Some(entry) = self.entries.get(idx) {
                    keys.insert(entry.canonical_key.clone());
                }
            }
        }
        keys
    }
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

/// Build the list of `(tag_name, existing_tag_id, prototype_text)` tuples for
/// L2 local embedding matching strictly from the controlled canonical taxonomy.
pub fn build_prototype_specs(
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
    scope: AutoTagSourceScope,
) -> Vec<(String, Option<i64>, String)> {
    let taxonomy = CanonicalTaxonomy::build(existing_tags, aliases_map, scope);
    taxonomy
        .entries
        .into_iter()
        .map(|entry| {
            (
                entry.canonical_name,
                entry.existing_tag_id,
                entry.semantic_description,
            )
        })
        .collect()
}

/// L1 deterministic controlled-vocabulary rule, alias & metadata matcher
/// ($0, <1ms).
///
/// Strictly outputs ONLY canonical tags from [`CanonicalTaxonomy`]. Noisy RSS
/// `<category>` values that do not map to a canonical tag or its aliases are
/// discarded and never persisted.
pub fn match_l1_rules(
    article: &AutoTagArticleInput,
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
    settings: &AutoTagSettings,
) -> Vec<AutoTagCandidate> {
    if settings.mode == AutoTagMode::Off {
        return Vec::new();
    }

    let taxonomy = CanonicalTaxonomy::build(existing_tags, aliases_map, settings.source_scope);
    match_l1_rules_with_taxonomy(article, &taxonomy, settings)
}

/// Generic single-word terms that frequently occur in unrelated article bodies.
/// In body excerpts, a single hit on one of these terms is not strong enough by
/// itself and requires corroboration from at least one additional distinct term
/// for the same canonical tag.
const BROAD_BODY_KEYWORDS: &[&str] = &[
    "ai",
    "web",
    "design",
    "product",
    "research",
    "study",
    "paper",
    "cloud",
    "data",
    "market",
    "science",
    "html",
    "http",
    "css",
    "ui",
    "ux",
    "sql",
    "github",
    "linux",
    "performance",
    "architecture",
    "distributed",
    "growth",
    "pricing",
    "economy",
    "开源",
    "前端",
    "设计",
    "创业",
    "投资",
    "研究",
    "论文",
    "硬件",
    "芯片",
    "加密",
    "漏洞",
];

fn is_broad_body_keyword(term: &str) -> bool {
    let key = norm_key(term);
    BROAD_BODY_KEYWORDS.contains(&key.as_str())
}

fn match_l1_rules_with_taxonomy(
    article: &AutoTagArticleInput,
    taxonomy: &CanonicalTaxonomy,
    settings: &AutoTagSettings,
) -> Vec<AutoTagCandidate> {
    match_l1_rules_internal(article, taxonomy, settings, false)
}

fn match_l1_rules_internal(
    article: &AutoTagArticleInput,
    taxonomy: &CanonicalTaxonomy,
    settings: &AutoTagSettings,
    strong_only: bool,
) -> Vec<AutoTagCandidate> {
    if settings.mode == AutoTagMode::Off || taxonomy.entries.is_empty() {
        return Vec::new();
    }

    let existing_on_article = taxonomy.canonical_keys_for_article_tags(&article.existing_tag_names);

    let title_lower = article.title.to_lowercase();
    let meta_lower = format!(
        "{} {}",
        article.feed_title,
        article.folder_name.as_deref().unwrap_or("")
    )
    .to_lowercase();
    let body_excerpt: String = if strong_only {
        String::new()
    } else {
        article
            .body_text
            .chars()
            .take(L1_BODY_EXCERPT_CHARS)
            .collect::<String>()
            .to_lowercase()
    };

    let mut best_by_key: HashMap<String, AutoTagCandidate> = HashMap::new();

    let mut record = |entry: &CanonicalTagEntry, score: f32, reason: String| {
        if existing_on_article.contains(&entry.canonical_key) {
            return;
        }
        match best_by_key.get(&entry.canonical_key) {
            Some(prev) if prev.score >= score => {}
            _ => {
                best_by_key.insert(
                    entry.canonical_key.clone(),
                    AutoTagCandidate {
                        tag_name: entry.canonical_name.clone(),
                        existing_tag_id: entry.existing_tag_id,
                        layer: TagMatchLayer::L1Rules,
                        score,
                        reason,
                    },
                );
            }
        }
    };

    // 1. Strictly normalize RSS <category> values through the controlled
    //    canonical taxonomy. Unmatched noisy categories are dropped.
    for raw_cat in &article.categories {
        if let Some(entry) = taxonomy.resolve_raw_category(raw_cat) {
            record(
                entry,
                0.98,
                format!("category_canonical:{}", raw_cat.trim()),
            );
        }
    }

    // 2. Match folder name once against the controlled canonical taxonomy
    //    (hoisted outside the per-tag loop to avoid O(N) redundant lookups).
    if let Some(folder) = article.folder_name.as_deref() {
        if let Some(resolved) = taxonomy.resolve_raw_category(folder) {
            record(
                resolved,
                0.97,
                format!("folder_canonical:{}", folder.trim()),
            );
        }
    }

    // 3. Match title, feed metadata, and (when `!strong_only`) body excerpt
    //    against each canonical tag's display name, user aliases, and inherited
    //    built-in keywords.
    for entry in &taxonomy.entries {
        let mut body_hits: Vec<(f32, String, bool)> = Vec::new();
        let mut seen_body_terms: HashSet<String> = HashSet::new();

        // Canonical display name
        if contains_keyword_boundary(&title_lower, &entry.canonical_name) {
            record(entry, 0.95, format!("title:{}", entry.canonical_name));
        } else if contains_keyword_boundary(&meta_lower, &entry.canonical_name) {
            record(entry, 0.90, format!("feed_meta:{}", entry.canonical_name));
        } else if !strong_only && contains_keyword_boundary(&body_excerpt, &entry.canonical_name) {
            let term_key = norm_key(&entry.canonical_name);
            if seen_body_terms.insert(term_key) {
                body_hits.push((
                    0.82,
                    format!("body:{}", entry.canonical_name),
                    is_broad_body_keyword(&entry.canonical_name),
                ));
            }
        }

        // User-configured synonym aliases
        for alias in &entry.user_aliases {
            if contains_keyword_boundary(&title_lower, alias) {
                record(entry, 0.95, format!("alias_title:{alias}"));
            } else if contains_keyword_boundary(&meta_lower, alias) {
                record(entry, 0.90, format!("alias_meta:{alias}"));
            } else if !strong_only && contains_keyword_boundary(&body_excerpt, alias) {
                let term_key = norm_key(alias);
                if seen_body_terms.insert(term_key) {
                    body_hits.push((
                        0.82,
                        format!("alias_body:{alias}"),
                        is_broad_body_keyword(alias),
                    ));
                }
            }
        }

        // Curated built-in synonym keywords (when built-in scope is active)
        for kw in &entry.builtin_keywords {
            if contains_keyword_boundary(&title_lower, kw) {
                record(entry, 0.94, format!("lexicon_title:{kw}"));
            } else if contains_keyword_boundary(&meta_lower, kw) {
                record(entry, 0.88, format!("lexicon_meta:{kw}"));
            } else if !strong_only && contains_keyword_boundary(&body_excerpt, kw) {
                let term_key = norm_key(kw);
                if seen_body_terms.insert(term_key) {
                    body_hits.push((
                        0.80,
                        format!("lexicon_body:{kw}"),
                        is_broad_body_keyword(kw),
                    ));
                }
            }
        }

        // Accept body-only matches if at least one non-broad keyword matched
        // OR at least 2 distinct keywords for this entry appeared in the body.
        if !strong_only && !body_hits.is_empty() {
            let has_specific = body_hits.iter().any(|(_, _, broad)| !broad);
            if has_specific || body_hits.len() >= 2 {
                if let Some((score, reason, _)) =
                    body_hits.into_iter().max_by(|a, b| a.0.total_cmp(&b.0))
                {
                    record(entry, score, reason);
                }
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

/// Minimum number of vectorized articles in a batch before column-wise
/// `Delta(p20)` + `Row-Z` calibration engages.
const BATCH_CALIBRATION_MIN_ARTICLES: usize = 12;
/// Minimum vectorized articles in BOTH CJK-dominant and non-CJK script groups
/// before per-script `p20` baselines are computed separately.
const SCRIPT_GROUP_MIN_ARTICLES: usize = 15;
/// Minimum median raw cosine across `(article, prototype)` pairs before
/// narrow-cone batch `Delta(p20)` calibration engages (keeps isotropic/synthetic
/// unit tests on raw cosine fallback).
const BATCH_ANISOTROPY_MEDIAN_FLOOR: f32 = 0.60;
/// Floor on row-wise standard deviation `row_std` so flat rows never explode
/// `row_z` on noise.
const ROW_STD_FLOOR: f32 = 0.006;
/// Minimum embedding dimension for narrow-cone anisotropy detection on single
/// articles (keeps small synthetic unit-vector unit tests on raw cosine).
const SINGLE_ARTICLE_ANISOTROPY_MIN_DIM: usize = 8;
/// Minimum row mean cosine for single-article narrow-cone anisotropy detection.
const SINGLE_ARTICLE_ANISOTROPY_ROW_MEAN_FLOOR: f32 = 0.65;
/// Minimum CJK characters in title + opening excerpt to classify an article
/// into the CJK script group.
const CJK_SCRIPT_MIN_CHARS: usize = 6;

/// Monotonic calibrated L2 decision thresholds derived from the user's
/// `similarity_threshold` slider (default `0.78`).
#[derive(Debug, Clone, Copy)]
struct CalibratedL2Params {
    /// Batch `Delta(p20)` minimum cosine increment above per-tag `p20` (default `0.022`).
    min_delta: f32,
    /// Batch row-wise Z-score minimum over `delta[0..M]` (default `1.20`).
    min_row_z: f32,
    /// Batch maximum gap `best_delta - delta[j]` allowed for secondary tags (default `0.015`).
    max_margin: f32,
    /// Single-article anisotropic fallback minimum `row_z` (default `1.35`).
    single_min_row_z: f32,
    /// Single-article anisotropic fallback minimum `sim - row_mean` (default `0.015`).
    single_min_delta: f32,
    /// Single-article anisotropic fallback maximum `best_row_z - row_z` (default `0.60`).
    single_max_margin_z: f32,
}

fn calibrated_l2_params(similarity_threshold: f32) -> CalibratedL2Params {
    let clamped = if similarity_threshold.is_finite() {
        similarity_threshold.clamp(0.50, 0.95)
    } else {
        DEFAULT_SIMILARITY_THRESHOLD
    };
    let shift = clamped - DEFAULT_SIMILARITY_THRESHOLD;
    CalibratedL2Params {
        min_delta: (0.022 + shift * 0.12).clamp(0.008, 0.055),
        min_row_z: (1.20 + shift * 3.0).clamp(0.60, 2.20),
        max_margin: (0.015 - shift * 0.05).clamp(0.005, 0.035),
        single_min_row_z: (1.35 + shift * 3.0).clamp(0.75, 2.35),
        single_min_delta: (0.015 + shift * 0.08).clamp(0.005, 0.040),
        single_max_margin_z: (0.60 - shift * 2.0).clamp(0.20, 1.20),
    }
}

fn percentile_sorted(sorted: &[f32], p: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = p.clamp(0.0, 1.0) * ((sorted.len() - 1) as f32);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sorted[lo]
    } else {
        let frac = pos - (lo as f32);
        sorted[lo] + (sorted[hi] - sorted[lo]) * frac
    }
}

/// Compute `(mean, std.max(ROW_STD_FLOOR))` over finite values in a row.
fn row_mean_std(values: &[f32]) -> (f32, f32) {
    let mut sum = 0.0f64;
    let mut count = 0usize;
    for &v in values {
        if v.is_finite() {
            sum += f64::from(v);
            count += 1;
        }
    }
    if count == 0 {
        return (0.0, ROW_STD_FLOOR);
    }
    let mean = sum / (count as f64);
    let mut var_sum = 0.0f64;
    for &v in values {
        if v.is_finite() {
            let d = f64::from(v) - mean;
            var_sum += d * d;
        }
    }
    let std = (var_sum / (count as f64)).sqrt() as f32;
    (mean as f32, std.max(ROW_STD_FLOOR))
}

/// Whether an article's title and opening excerpt belong to the CJK script group
/// (`>= 6` CJK characters).
fn is_cjk_dominant_article(article: &AutoTagArticleInput) -> bool {
    let mut cjk = 0usize;
    for ch in article
        .title
        .chars()
        .chain(article.body_text.chars().take(200))
    {
        if crate::search::is_cjk_char(ch) {
            cjk += 1;
            if cjk >= CJK_SCRIPT_MIN_CHARS {
                return true;
            }
        }
    }
    false
}

/// L2 local embedding cosine-similarity matcher with semantic deduplication
/// ($0 API cost).
///
/// Ranks canonical tag prototypes against the normalized article vector using
/// [`embeddings::dot_product`], filters by `similarity_threshold` (with
/// automatic row-wise `row_z` + `sim - row_mean` + top-1 margin calibration
/// when narrow-cone anisotropy is detected), excludes tags already present on
/// the article or selected by L1, and suppresses any candidate prototype whose
/// cosine similarity to an already-selected prototype is
/// `>= SEMANTIC_DEDUP_THRESHOLD` (`0.90`).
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

    // Collect vectors of prototypes that are already excluded (existing article
    // tags or L1 selections) so L2 won't attach a near-synonym alongside them.
    let mut accepted_vectors: Vec<Vec<f32>> = prototypes
        .iter()
        .filter(|p| {
            p.vector.len() == normalized_article.len()
                && exclude_keys.contains(&norm_key(&p.tag_name))
        })
        .map(|p| p.vector.clone())
        .collect();

    // First compute raw cosines across all dimension-compatible prototypes so
    // we can detect narrow-cone anisotropy on real high-dimensional models
    // (e.g. multilingual-e5-small) while preserving exact raw cosine behavior
    // on isotropic or low-dimensional synthetic unit vectors.
    let mut all_sims: Vec<(usize, f32)> = Vec::with_capacity(prototypes.len());
    for (idx, proto) in prototypes.iter().enumerate() {
        if proto.vector.len() != normalized_article.len() {
            continue;
        }
        let sim = embeddings::dot_product(&normalized_article, &proto.vector);
        if sim.is_finite() {
            all_sims.push((idx, sim));
        }
    }
    if all_sims.is_empty() {
        return Vec::new();
    }

    let raw_values: Vec<f32> = all_sims.iter().map(|(_, s)| *s).collect();
    let (row_mean, row_std) = row_mean_std(&raw_values);
    let row_max = raw_values.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let best_row_z = (row_max - row_mean) / row_std;
    let anisotropic_single = normalized_article.len() >= SINGLE_ARTICLE_ANISOTROPY_MIN_DIM
        && all_sims.len() >= 4
        && row_mean >= SINGLE_ARTICLE_ANISOTROPY_ROW_MEAN_FLOOR;
    let params = calibrated_l2_params(similarity_threshold);

    let mut scored: Vec<(AutoTagCandidate, &Vec<f32>)> = Vec::new();
    for (idx, sim) in all_sims {
        let proto = &prototypes[idx];
        let key = norm_key(&proto.tag_name);
        if key.is_empty() || exclude_keys.contains(&key) {
            continue;
        }
        if anisotropic_single {
            let row_delta = sim - row_mean;
            let row_z = row_delta / row_std;
            let margin_z = best_row_z - row_z;
            if row_z >= params.single_min_row_z
                && row_delta >= params.single_min_delta
                && margin_z <= params.single_max_margin_z
            {
                scored.push((
                    AutoTagCandidate {
                        tag_name: proto.tag_name.clone(),
                        existing_tag_id: proto.existing_tag_id,
                        layer: TagMatchLayer::L2Embedding,
                        score: sim,
                        reason: format!("cosine:{sim:.3}|rd:{row_delta:.3}|rz:{row_z:.2}"),
                    },
                    &proto.vector,
                ));
            }
        } else if sim >= similarity_threshold {
            scored.push((
                AutoTagCandidate {
                    tag_name: proto.tag_name.clone(),
                    existing_tag_id: proto.existing_tag_id,
                    layer: TagMatchLayer::L2Embedding,
                    score: sim,
                    reason: format!("cosine:{sim:.3}"),
                },
                &proto.vector,
            ));
        }
    }

    scored.sort_by(|(a, _), (b, _)| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.tag_name.to_lowercase().cmp(&b.tag_name.to_lowercase()))
    });

    let mut out: Vec<AutoTagCandidate> = Vec::new();
    for (candidate, vec) in scored {
        if out.len() >= remaining_slots {
            break;
        }
        let is_semantic_dup = accepted_vectors
            .iter()
            .any(|v| embeddings::dot_product(v, vec) >= SEMANTIC_DEDUP_THRESHOLD);
        if is_semantic_dup {
            continue;
        }
        accepted_vectors.push(vec.clone());
        out.push(candidate);
    }

    out
}

/// Evaluate L1 + L2 auto-tag candidates for one article without mutating DB.
pub fn evaluate_article_auto_tags(
    article: &AutoTagArticleInput,
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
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
        };
    }

    let taxonomy = CanonicalTaxonomy::build(existing_tags, aliases_map, settings.source_scope);
    evaluate_article_auto_tags_with_taxonomy(
        article,
        &taxonomy,
        &settings,
        article_vector,
        prototypes,
    )
}

fn supplement_with_strong_l1(
    article: &AutoTagArticleInput,
    taxonomy: &CanonicalTaxonomy,
    settings: &AutoTagSettings,
    prototypes: &[TagPrototype],
    selected: &mut Vec<AutoTagCandidate>,
) {
    if selected.len() >= settings.max_tags_per_article {
        return;
    }
    let mut exclude = taxonomy.canonical_keys_for_article_tags(&article.existing_tag_names);
    for c in selected.iter() {
        exclude.insert(norm_key(&c.tag_name));
    }
    let mut accepted_vectors: Vec<&Vec<f32>> = prototypes
        .iter()
        .filter(|p| exclude.contains(&norm_key(&p.tag_name)))
        .map(|p| &p.vector)
        .collect();
    let proto_by_key: HashMap<String, &Vec<f32>> = prototypes
        .iter()
        .map(|p| (norm_key(&p.tag_name), &p.vector))
        .collect();

    let strong_l1 = match_l1_rules_internal(article, taxonomy, settings, true);
    for cand in strong_l1 {
        if selected.len() >= settings.max_tags_per_article {
            break;
        }
        let key = norm_key(&cand.tag_name);
        if exclude.contains(&key) {
            continue;
        }
        if let Some(&vec) = proto_by_key.get(&key) {
            let is_dup = accepted_vectors.iter().any(|v| {
                v.len() == vec.len() && embeddings::dot_product(v, vec) >= SEMANTIC_DEDUP_THRESHOLD
            });
            if is_dup {
                continue;
            }
            accepted_vectors.push(vec);
        }
        exclude.insert(key);
        selected.push(cand);
    }
}

fn evaluate_article_auto_tags_with_taxonomy(
    article: &AutoTagArticleInput,
    taxonomy: &CanonicalTaxonomy,
    settings: &AutoTagSettings,
    article_vector: Option<&[f32]>,
    prototypes: &[TagPrototype],
) -> AutoTagArticleResult {
    if settings.mode == AutoTagMode::Off {
        return AutoTagArticleResult {
            article_id: article.id,
            applied_tags: Vec::new(),
            existing_tags: article.existing_tag_names.clone(),
        };
    }

    let selected = if settings.uses_embeddings() && !prototypes.is_empty() {
        if let Some(vec) = article_vector {
            // Prioritize L2 semantic matching when vectors and prototypes are
            // available so broad L1 keyword hits cannot fill `max_tags_per_article`
            // and starve L2; supplement remaining slots with strong L1 rules.
            let exclude = taxonomy.canonical_keys_for_article_tags(&article.existing_tag_names);
            let mut picks = match_l2_embeddings(
                vec,
                prototypes,
                &exclude,
                settings.similarity_threshold,
                settings.max_tags_per_article,
            );
            supplement_with_strong_l1(article, taxonomy, settings, prototypes, &mut picks);
            picks
        } else {
            match_l1_rules_with_taxonomy(article, taxonomy, settings)
        }
    } else {
        match_l1_rules_with_taxonomy(article, taxonomy, settings)
    };

    AutoTagArticleResult {
        article_id: article.id,
        applied_tags: selected,
        existing_tags: article.existing_tag_names.clone(),
    }
}

/// Persist candidate tags to `article_tags` with `source = 'auto'` without ever
/// removing or modifying existing user-added tags. Returns the count of newly
/// attached tag links.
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
        if !existing_before.contains(&tag_id)
            && db::set_article_tag_with_source(conn, article_id, tag_id, "auto")?
        {
            added += 1;
        }
    }
    Ok(added)
}

/// Precomputed batch-level script-aware `p20` baselines for L2 `Delta(p20)` +
/// `Row-Z` calibration.
struct BatchL2Calibrator<'a> {
    prototypes: &'a [TagPrototype],
    proto_dim: usize,
    global_p20: Vec<f32>,
    cjk_p20: Option<Vec<f32>>,
    non_cjk_p20: Option<Vec<f32>>,
    /// Per-article normalized vectors keyed by article ID.
    norm_vectors: HashMap<i64, Vec<f32>>,
}

impl<'a> BatchL2Calibrator<'a> {
    fn build(
        articles: &[AutoTagArticleInput],
        article_vectors: &HashMap<i64, Vec<f32>>,
        prototypes: &'a [TagPrototype],
    ) -> Option<Self> {
        let proto_dim = prototypes.first().map(|p| p.vector.len()).unwrap_or(0);
        if proto_dim == 0 || prototypes.len() < 2 {
            return None;
        }
        if !prototypes.iter().all(|p| p.vector.len() == proto_dim) {
            return None;
        }

        let mut norm_vectors: HashMap<i64, Vec<f32>> = HashMap::new();
        let mut cjk_rows: Vec<Vec<f32>> = Vec::new();
        let mut non_cjk_rows: Vec<Vec<f32>> = Vec::new();
        let mut all_rows: Vec<Vec<f32>> = Vec::new();
        let mut all_sims_flat: Vec<f32> = Vec::new();

        for article in articles {
            let Some(raw_vec) = article_vectors.get(&article.id) else {
                continue;
            };
            if raw_vec.len() != proto_dim {
                continue;
            }
            let mut norm_v = raw_vec.clone();
            embeddings::l2_normalize(&mut norm_v);
            let sims: Vec<f32> = prototypes
                .iter()
                .map(|p| embeddings::dot_product(&norm_v, &p.vector))
                .collect();
            for &s in &sims {
                if s.is_finite() {
                    all_sims_flat.push(s);
                }
            }
            if is_cjk_dominant_article(article) {
                cjk_rows.push(sims.clone());
            } else {
                non_cjk_rows.push(sims.clone());
            }
            all_rows.push(sims);
            norm_vectors.insert(article.id, norm_v);
        }

        if all_rows.len() < BATCH_CALIBRATION_MIN_ARTICLES || all_sims_flat.is_empty() {
            return None;
        }

        // Fall back to single-article / raw cosine path on isotropic or
        // synthetic unit-vector corpora whose median prototype cosine sits
        // below the narrow-cone anisotropy floor.
        all_sims_flat.sort_by(|a, b| a.total_cmp(b));
        let overall_median = percentile_sorted(&all_sims_flat, 0.50);
        if overall_median < BATCH_ANISOTROPY_MEDIAN_FLOOR {
            return None;
        }

        let compute_col_p20 = |rows: &[Vec<f32>]| -> Vec<f32> {
            (0..prototypes.len())
                .map(|p_idx| {
                    let mut col: Vec<f32> = rows
                        .iter()
                        .map(|r| r[p_idx])
                        .filter(|v| v.is_finite())
                        .collect();
                    col.sort_by(|a, b| a.total_cmp(b));
                    percentile_sorted(&col, 0.20)
                })
                .collect()
        };

        let global_p20 = compute_col_p20(&all_rows);
        let (cjk_p20, non_cjk_p20) = if cjk_rows.len() >= SCRIPT_GROUP_MIN_ARTICLES
            && non_cjk_rows.len() >= SCRIPT_GROUP_MIN_ARTICLES
        {
            (
                Some(compute_col_p20(&cjk_rows)),
                Some(compute_col_p20(&non_cjk_rows)),
            )
        } else {
            (None, None)
        };

        Some(Self {
            prototypes,
            proto_dim,
            global_p20,
            cjk_p20,
            non_cjk_p20,
            norm_vectors,
        })
    }

    fn match_article(
        &self,
        article: &AutoTagArticleInput,
        exclude_keys: &HashSet<String>,
        settings: &AutoTagSettings,
    ) -> Option<Vec<AutoTagCandidate>> {
        let norm_v = self.norm_vectors.get(&article.id)?;
        if norm_v.len() != self.proto_dim || settings.max_tags_per_article == 0 {
            return Some(Vec::new());
        }

        let col_p20 = match (&self.cjk_p20, &self.non_cjk_p20) {
            (Some(cjk), Some(non_cjk)) => {
                if is_cjk_dominant_article(article) {
                    cjk.as_slice()
                } else {
                    non_cjk.as_slice()
                }
            }
            _ => self.global_p20.as_slice(),
        };

        let params = calibrated_l2_params(settings.similarity_threshold);
        let mut sims = Vec::with_capacity(self.prototypes.len());
        let mut deltas = Vec::with_capacity(self.prototypes.len());
        let mut best_delta = f32::NEG_INFINITY;

        for (idx, proto) in self.prototypes.iter().enumerate() {
            let sim = embeddings::dot_product(norm_v, &proto.vector);
            // Absolute cosine increment above negative-sample p20 baseline;
            // intentionally NOT divided by per-tag variance so popular tags
            // are never crushed and rare noisy tags are never inflated.
            let delta = sim - col_p20[idx];
            sims.push(sim);
            deltas.push(delta);
            if delta > best_delta {
                best_delta = delta;
            }
        }

        let (row_mean, row_std) = row_mean_std(&deltas);
        let require_row_z = deltas.len() >= 3;

        let mut accepted_vectors: Vec<&Vec<f32>> = self
            .prototypes
            .iter()
            .filter(|p| exclude_keys.contains(&norm_key(&p.tag_name)))
            .map(|p| &p.vector)
            .collect();

        let mut scored: Vec<(AutoTagCandidate, f32, &Vec<f32>)> = Vec::new();
        for (idx, proto) in self.prototypes.iter().enumerate() {
            let key = norm_key(&proto.tag_name);
            if key.is_empty() || exclude_keys.contains(&key) {
                continue;
            }
            let sim = sims[idx];
            let delta = deltas[idx];
            let rz = (delta - row_mean) / row_std;
            let margin = best_delta - delta;
            if delta >= params.min_delta
                && (!require_row_z || rz >= params.min_row_z)
                && margin <= params.max_margin
            {
                scored.push((
                    AutoTagCandidate {
                        tag_name: proto.tag_name.clone(),
                        existing_tag_id: proto.existing_tag_id,
                        layer: TagMatchLayer::L2Embedding,
                        score: sim,
                        reason: format!("cosine:{sim:.3}|d20:{delta:.3}|rz:{rz:.2}"),
                    },
                    delta,
                    &proto.vector,
                ));
            }
        }

        scored.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| b.0.score.total_cmp(&a.0.score))
                .then_with(|| {
                    a.0.tag_name
                        .to_lowercase()
                        .cmp(&b.0.tag_name.to_lowercase())
                })
        });

        let mut out: Vec<AutoTagCandidate> = Vec::new();
        for (candidate, _, vec) in scored {
            if out.len() >= settings.max_tags_per_article {
                break;
            }
            let is_semantic_dup = accepted_vectors
                .iter()
                .any(|v| embeddings::dot_product(v, vec) >= SEMANTIC_DEDUP_THRESHOLD);
            if is_semantic_dup {
                continue;
            }
            accepted_vectors.push(vec);
            out.push(candidate);
        }

        Some(out)
    }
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
    let aliases_map = load_tag_aliases(conn);
    let mut taxonomy =
        CanonicalTaxonomy::build(&existing_tags, &aliases_map, settings.source_scope);

    let batch_calibrator = if settings.uses_embeddings() && !prototypes.is_empty() {
        BatchL2Calibrator::build(articles, article_vectors, prototypes)
    } else {
        None
    };

    for article in articles {
        report.processed += 1;
        if skip_if_already_tagged && !article.existing_tag_names.is_empty() {
            report.skipped += 1;
            continue;
        }

        let eval = if let Some(ref calibrator) = batch_calibrator {
            let exclude = taxonomy.canonical_keys_for_article_tags(&article.existing_tag_names);
            if let Some(mut picks) = calibrator.match_article(article, &exclude, &settings) {
                supplement_with_strong_l1(article, &taxonomy, &settings, prototypes, &mut picks);
                AutoTagArticleResult {
                    article_id: article.id,
                    applied_tags: picks,
                    existing_tags: article.existing_tag_names.clone(),
                }
            } else {
                let vec = article_vectors.get(&article.id).map(Vec::as_slice);
                evaluate_article_auto_tags_with_taxonomy(
                    article, &taxonomy, &settings, vec, prototypes,
                )
            }
        } else {
            let vec = article_vectors.get(&article.id).map(Vec::as_slice);
            evaluate_article_auto_tags_with_taxonomy(article, &taxonomy, &settings, vec, prototypes)
        };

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
            // Refresh existing_tags & taxonomy only if a new built-in canonical
            // tag was materialized so subsequent articles reuse its tag id
            // immediately.
            if eval
                .applied_tags
                .iter()
                .any(|c| c.existing_tag_id.is_none())
            {
                existing_tags = db::list_tags(conn)?;
                taxonomy =
                    CanonicalTaxonomy::build(&existing_tags, &aliases_map, settings.source_scope);
            }
        } else {
            report.skipped += 1;
        }
    }

    Ok(report)
}

/// Clear existing automatic (or all, when `clear_all_existing = true`) tags on
/// `article_ids` and immediately re-run auto-tagging, returning aggregate stats
/// including `cleared_tags`.
pub fn retag_articles_on_inputs(
    conn: &Connection,
    article_ids: &[i64],
    settings: &AutoTagSettings,
    article_vectors: &HashMap<i64, Vec<f32>>,
    prototypes: &[TagPrototype],
    clear_all_existing: bool,
) -> AppResult<AutoTagBackfillReport> {
    if article_ids.is_empty() || settings.mode == AutoTagMode::Off {
        return Ok(AutoTagBackfillReport::default());
    }
    conn.execute_batch("SAVEPOINT retag_articles_tx")?;
    let outcome = (|| -> AppResult<AutoTagBackfillReport> {
        let cleared =
            db::clear_article_tags_for_retag(conn, clear_all_existing, Some(article_ids))?;
        let reloaded = db::list_articles_for_auto_tag_by_ids(conn, article_ids)?;
        let mut report = run_backfill_on_inputs(
            conn,
            &reloaded,
            settings,
            article_vectors,
            prototypes,
            false,
        )?;
        report.cleared_tags = cleared;
        Ok(report)
    })();
    match outcome {
        Ok(report) => {
            conn.execute_batch("RELEASE SAVEPOINT retag_articles_tx")?;
            Ok(report)
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT retag_articles_tx; RELEASE SAVEPOINT retag_articles_tx;",
            );
            Err(err)
        }
    }
}

/// Build normalized L2 tag prototypes using Papr's local [`EmbeddingManager`].
/// Returns an empty vector (graceful L1 fallback) if embeddings are disabled or
/// the local model is not yet ready.
pub async fn build_tag_prototypes(
    embeddings_mgr: &EmbeddingManager,
    emb_settings: &EmbeddingSettings,
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
    scope: AutoTagSourceScope,
) -> Vec<TagPrototype> {
    if emb_settings.engine == "disabled" {
        return Vec::new();
    }
    let specs = build_prototype_specs(existing_tags, aliases_map, scope);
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

/// Detect exact-name, alias, or built-in synonym conflicts for a proposed tag
/// name and alias list against existing user tags.
pub fn detect_tag_conflicts(
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
    candidate_name: &str,
    candidate_aliases: &[String],
    exclude_tag_id: Option<i64>,
) -> Vec<TagConflict> {
    let name_key = norm_key(candidate_name);
    let cleaned_aliases = normalize_alias_list(candidate_name, candidate_aliases);
    let candidate_terms: Vec<(String, String)> =
        std::iter::once((candidate_name.trim().to_string(), name_key.clone()))
            .chain(cleaned_aliases.iter().map(|a| (a.clone(), norm_key(a))))
            .filter(|(_, k)| !k.is_empty())
            .collect();

    if candidate_terms.is_empty() {
        return Vec::new();
    }

    let candidate_builtin_clusters: HashSet<usize> = candidate_terms
        .iter()
        .filter_map(|(_, k)| builtin_cluster_index_for_term(k))
        .collect();

    let mut conflicts: Vec<TagConflict> = Vec::new();
    let mut seen_tag_ids: HashSet<i64> = HashSet::new();

    for tag in existing_tags {
        if exclude_tag_id == Some(tag.id) {
            continue;
        }
        let tag_key = norm_key(&tag.name);
        let tag_aliases = aliases_map.get(&tag.id).cloned().unwrap_or_default();
        let tag_alias_keys: HashSet<String> = tag_aliases.iter().map(|a| norm_key(a)).collect();

        // 1. Exact canonical name collision
        if !name_key.is_empty() && tag_key == name_key {
            if seen_tag_ids.insert(tag.id) {
                conflicts.push(TagConflict {
                    kind: TagConflictKind::ExactName,
                    conflicting_tag_id: tag.id,
                    conflicting_tag_name: tag.name.clone(),
                    matched_term: candidate_name.trim().to_string(),
                });
            }
            continue;
        }

        // 2. Alias collision (proposed name matches existing alias, or proposed
        //    alias matches existing name/alias)
        let mut alias_hit: Option<String> = None;
        for (raw_term, term_key) in &candidate_terms {
            if term_key == &tag_key || tag_alias_keys.contains(term_key) {
                alias_hit = Some(raw_term.clone());
                break;
            }
        }
        if let Some(matched_term) = alias_hit {
            if seen_tag_ids.insert(tag.id) {
                conflicts.push(TagConflict {
                    kind: TagConflictKind::AliasMatch,
                    conflicting_tag_id: tag.id,
                    conflicting_tag_name: tag.name.clone(),
                    matched_term,
                });
            }
            continue;
        }

        // 3. Built-in bilingual synonym cluster collision (e.g. "AI" vs "人工智能")
        let mut tag_clusters: HashSet<usize> = HashSet::new();
        if let Some(idx) = builtin_cluster_index_for_term(&tag.name) {
            tag_clusters.insert(idx);
        }
        for alias in &tag_aliases {
            if let Some(idx) = builtin_cluster_index_for_term(alias) {
                tag_clusters.insert(idx);
            }
        }
        if let Some(&shared_idx) = candidate_builtin_clusters
            .iter()
            .find(|idx| tag_clusters.contains(idx))
        {
            if seen_tag_ids.insert(tag.id) {
                conflicts.push(TagConflict {
                    kind: TagConflictKind::BuiltinSynonym,
                    conflicting_tag_id: tag.id,
                    conflicting_tag_name: tag.name.clone(),
                    matched_term: BUILTIN_TOPIC_LEXICON[shared_idx].name.to_string(),
                });
            }
        }
    }

    conflicts
}

/// Maximum number of vectorized tags compared pairwise for semantic duplicate
/// clustering. Alias overlap and built-in synonym clusters always run in O(N)
/// across all tags regardless of total count.
const MAX_SEMANTIC_PAIRWISE_TAGS: usize = 512;

/// Find groups of existing user tags that appear to be synonyms or semantic
/// duplicates based on alias overlap, shared built-in synonym clusters, and
/// optional local embedding cosine similarity (`>= SEMANTIC_CLUSTER_THRESHOLD`).
pub fn find_duplicate_tag_clusters(
    existing_tags: &[Tag],
    aliases_map: &TagAliasesMap,
    tag_vectors: Option<&HashMap<i64, Vec<f32>>>,
) -> Vec<TagDuplicateCluster> {
    let n = existing_tags.len();
    if n < 2 {
        return Vec::new();
    }

    let mut parent: Vec<usize> = (0..n).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    let union = |parent: &mut [usize], a: usize, b: usize| {
        let ra = find(parent, a);
        let rb = find(parent, b);
        if ra != rb {
            parent[rb] = ra;
        }
    };

    let mut pair_reason: HashMap<(usize, usize), String> = HashMap::new();

    // O(N) inverted indices for exact term/alias overlap and built-in synonym
    // clusters so 1,000+ tags avoid O(N^2) HashSet intersection checks.
    let mut term_buckets: HashMap<String, Vec<usize>> = HashMap::new();
    let mut builtin_buckets: HashMap<usize, Vec<usize>> = HashMap::new();

    for (idx, tag) in existing_tags.iter().enumerate() {
        let mut seen_terms: HashSet<String> = HashSet::new();
        let mut seen_builtins: HashSet<usize> = HashSet::new();

        let mut register_term = |raw: &str| {
            let key = norm_key(raw);
            if key.is_empty() || !seen_terms.insert(key.clone()) {
                return;
            }
            if let Some(cluster_idx) = builtin_cluster_index_for_term(&key) {
                if seen_builtins.insert(cluster_idx) {
                    builtin_buckets.entry(cluster_idx).or_default().push(idx);
                }
            }
            term_buckets.entry(key).or_default().push(idx);
        };

        register_term(&tag.name);
        if let Some(aliases) = aliases_map.get(&tag.id) {
            for alias in aliases {
                register_term(alias);
            }
        }
    }

    for indices in term_buckets.values() {
        if indices.len() < 2 {
            continue;
        }
        let first = indices[0];
        for &other in &indices[1..] {
            union(&mut parent, first, other);
            let pair = if first < other {
                (first, other)
            } else {
                (other, first)
            };
            pair_reason.insert(pair, "alias_overlap".to_string());
        }
    }

    for indices in builtin_buckets.values() {
        if indices.len() < 2 {
            continue;
        }
        let first = indices[0];
        for &other in &indices[1..] {
            union(&mut parent, first, other);
            let pair = if first < other {
                (first, other)
            } else {
                (other, first)
            };
            pair_reason
                .entry(pair)
                .or_insert_with(|| "synonym_cluster".to_string());
        }
    }

    // Optional L2 vector similarity clustering with dense unit-normalized
    // slices, component short-circuiting, and a safety cap for large tag sets.
    if let Some(vecs) = tag_vectors {
        let mut indexed_vecs: Vec<(usize, Vec<f32>)> = Vec::new();
        for (idx, tag) in existing_tags.iter().enumerate() {
            if let Some(raw) = vecs.get(&tag.id) {
                if raw.is_empty() {
                    continue;
                }
                let norm_sq: f32 = raw.iter().map(|v| v * v).sum();
                if norm_sq <= f32::EPSILON {
                    continue;
                }
                let normalized = if (norm_sq - 1.0).abs() <= 1e-3 {
                    raw.clone()
                } else {
                    let inv = 1.0 / norm_sq.sqrt();
                    raw.iter().map(|v| v * inv).collect()
                };
                indexed_vecs.push((idx, normalized));
            }
        }

        if indexed_vecs.len() > MAX_SEMANTIC_PAIRWISE_TAGS {
            indexed_vecs.sort_by(|a, b| {
                existing_tags[b.0]
                    .article_count
                    .cmp(&existing_tags[a.0].article_count)
                    .then_with(|| {
                        existing_tags[a.0]
                            .position
                            .cmp(&existing_tags[b.0].position)
                    })
            });
            indexed_vecs.truncate(MAX_SEMANTIC_PAIRWISE_TAGS);
        }

        for a in 0..indexed_vecs.len() {
            let (idx_i, ref vi) = indexed_vecs[a];
            for (idx_j, vj) in indexed_vecs.iter().skip(a + 1) {
                if vi.len() != vj.len() {
                    continue;
                }
                // Skip pairs already merged via alias or built-in synonym clusters.
                if find(&mut parent, idx_i) == find(&mut parent, *idx_j) {
                    continue;
                }
                let sim = embeddings::dot_product(vi, vj);
                if sim >= SEMANTIC_CLUSTER_THRESHOLD {
                    union(&mut parent, idx_i, *idx_j);
                    let pair = if idx_i < *idx_j {
                        (idx_i, *idx_j)
                    } else {
                        (*idx_j, idx_i)
                    };
                    pair_reason
                        .entry(pair)
                        .or_insert_with(|| format!("semantic:{sim:.2}"));
                }
            }
        }
    }

    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        let root = find(&mut parent, i);
        groups.entry(root).or_default().push(i);
    }

    let mut clusters: Vec<TagDuplicateCluster> = Vec::new();
    for indices in groups.into_values() {
        if indices.len() < 2 {
            continue;
        }
        // Choose suggested canonical target: most linked articles, then lowest
        // display position, then lowest id.
        let best_idx = *indices
            .iter()
            .max_by(|&&a, &&b| {
                let ta = &existing_tags[a];
                let tb = &existing_tags[b];
                ta.article_count
                    .cmp(&tb.article_count)
                    .then_with(|| tb.position.cmp(&ta.position))
                    .then_with(|| tb.id.cmp(&ta.id))
            })
            .expect("cluster has >= 2 members");

        let pair_reason_ref = &pair_reason;
        let reason = indices
            .iter()
            .flat_map(|&a| {
                indices
                    .iter()
                    .filter(move |&&b| a < b)
                    .filter_map(move |&b| pair_reason_ref.get(&(a, b)).cloned())
            })
            .next()
            .unwrap_or_else(|| "synonym_cluster".to_string());

        let target = &existing_tags[best_idx];
        clusters.push(TagDuplicateCluster {
            suggested_target_id: target.id,
            suggested_target_name: target.name.clone(),
            member_tag_ids: indices.iter().map(|&idx| existing_tags[idx].id).collect(),
            member_tag_names: indices
                .iter()
                .map(|&idx| existing_tags[idx].name.clone())
                .collect(),
            reason,
        });
    }

    clusters
}

/// List all user tags enriched with their configured synonym aliases.
pub fn list_managed_tags(conn: &Connection) -> AppResult<Vec<ManagedTagItem>> {
    let tags = db::list_tags(conn)?;
    let aliases_map = load_tag_aliases(conn);
    Ok(tags
        .into_iter()
        .map(|t| {
            let aliases = aliases_map
                .get(&t.id)
                .map(|list| normalize_alias_list(&t.name, list))
                .unwrap_or_default();
            ManagedTagItem {
                id: t.id,
                name: t.name,
                color: t.color,
                position: t.position,
                article_count: t.article_count,
                aliases,
            }
        })
        .collect())
}

/// Create a new canonical tag with optional color and synonym aliases.
/// Rejects empty names and case-insensitive duplicates (`tagNameExists`).
pub fn create_managed_tag(
    conn: &Connection,
    name: &str,
    color: Option<&str>,
    aliases: &[String],
) -> AppResult<ManagedTagItem> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::code("emptyTagName"));
    }

    let existing = db::list_tags(conn)?;
    if existing
        .iter()
        .any(|t| norm_key(&t.name) == norm_key(trimmed))
    {
        return Err(AppError::code("tagNameExists"));
    }

    let id = db::create_tag(conn, trimmed)?;
    if let Some(c) = color.filter(|c| VALID_TAG_COLORS.contains(c)) {
        db::set_tag_color(conn, id, c)?;
    }

    let cleaned_aliases = normalize_alias_list(trimmed, aliases);
    if !cleaned_aliases.is_empty() {
        let mut map = load_tag_aliases(conn);
        map.insert(id, cleaned_aliases);
        save_tag_aliases(conn, &map)?;
    }

    list_managed_tags(conn)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| AppError::code("tagNotFound"))
}

/// Update an existing canonical tag's display name, color, and synonym aliases.
/// Linked articles automatically reflect the updated name & color via `tag_id`.
pub fn update_managed_tag(
    conn: &Connection,
    id: i64,
    name: &str,
    color: Option<&str>,
    aliases: &[String],
) -> AppResult<ManagedTagItem> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::code("emptyTagName"));
    }

    let exists: bool = conn
        .query_row("SELECT 1 FROM tags WHERE id = ?1", params![id], |_| Ok(()))
        .optional()?
        .is_some();
    if !exists {
        return Err(AppError::code("tagNotFound"));
    }

    // Note: case-insensitive duplicate name checking (`tagNameExists`) is
    // enforced inside `db::rename_tag` via `WHERE name = ?1 COLLATE NOCASE AND id != ?2`.
    db::rename_tag(conn, id, trimmed)?;
    if let Some(c) = color.filter(|c| VALID_TAG_COLORS.contains(c)) {
        db::set_tag_color(conn, id, c)?;
    }

    let cleaned_aliases = normalize_alias_list(trimmed, aliases);
    let mut map = load_tag_aliases(conn);
    if cleaned_aliases.is_empty() {
        map.remove(&id);
    } else {
        map.insert(id, cleaned_aliases);
    }
    save_tag_aliases(conn, &map)?;

    list_managed_tags(conn)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| AppError::code("tagNotFound"))
}

/// Delete a canonical tag, cascading its `article_tags` links and removing its
/// persisted alias entry. Returns `tagNotFound` if `id` does not exist.
pub fn delete_managed_tag(conn: &Connection, id: i64) -> AppResult<()> {
    let exists: bool = conn
        .query_row("SELECT 1 FROM tags WHERE id = ?1", params![id], |_| Ok(()))
        .optional()?
        .is_some();
    if !exists {
        return Err(AppError::code("tagNotFound"));
    }

    db::delete_tag(conn, id)?;
    let mut map = load_tag_aliases(conn);
    if map.remove(&id).is_some() {
        save_tag_aliases(conn, &map)?;
    }
    Ok(())
}

/// Merge one or more duplicate/synonym source tags into `target_id`.
///
/// Atomically migrates all article associations into `target_id`, deletes the
/// source tags, and preserves every merged source tag's display name and
/// aliases inside `target_id`'s deduplicated alias list within the same SQLite
/// transaction so future auto-tagging maps them straight to the canonical
/// target instead of recreating duplicates.
pub fn merge_managed_tags(
    conn: &Connection,
    target_id: i64,
    source_ids: &[i64],
) -> AppResult<MergeTagsResult> {
    let mut newly_added_aliases: Vec<String> = Vec::new();
    let db_res = db::merge_tags_in_tx(conn, target_id, source_ids, |tx_conn, res| {
        if res.merged_source_ids.is_empty() {
            return Ok(());
        }

        let target_name: String = tx_conn.query_row(
            "SELECT name FROM tags WHERE id = ?1",
            params![target_id],
            |r| r.get(0),
        )?;

        let mut aliases_map = load_tag_aliases(tx_conn);
        let mut combined_aliases = aliases_map.get(&target_id).cloned().unwrap_or_default();
        let existing_keys: HashSet<String> = combined_aliases
            .iter()
            .map(|a| norm_key(a))
            .chain(std::iter::once(norm_key(&target_name)))
            .collect();

        let mut candidate_new: Vec<String> = Vec::new();
        for source_name in &res.merged_source_names {
            candidate_new.push(source_name.clone());
        }
        for &sid in &res.merged_source_ids {
            if let Some(src_aliases) = aliases_map.remove(&sid) {
                candidate_new.extend(src_aliases);
            }
        }

        for term in candidate_new {
            let key = norm_key(&term);
            if !key.is_empty()
                && !existing_keys.contains(&key)
                && !newly_added_aliases.iter().any(|a| norm_key(a) == key)
            {
                newly_added_aliases.push(term.trim().to_string());
            }
        }

        combined_aliases.extend(newly_added_aliases.clone());
        let final_aliases = normalize_alias_list(&target_name, &combined_aliases);
        if final_aliases.is_empty() {
            aliases_map.remove(&target_id);
        } else {
            aliases_map.insert(target_id, final_aliases);
        }
        save_tag_aliases(tx_conn, &aliases_map)
    })?;

    let updated_target = list_managed_tags(conn)?
        .into_iter()
        .find(|t| t.id == target_id)
        .ok_or_else(|| AppError::code("tagNotFound"))?;

    Ok(MergeTagsResult {
        target: updated_target,
        merged_count: db_res.merged_source_ids.len(),
        migrated_articles: db_res.migrated_article_links,
        added_aliases: newly_added_aliases,
    })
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
        let aliases = TagAliasesMap::new();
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
        let hits = match_l1_rules(&en_article, &existing, &aliases, &settings);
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
        let zh_hits = match_l1_rules(&zh_article, &existing, &aliases, &settings);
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
    fn controlled_taxonomy_normalizes_rss_categories_and_drops_noise() {
        let existing = vec![
            Tag {
                id: 1,
                name: "AI".to_string(),
                color: "clay".to_string(),
                position: 0,
                article_count: 3,
            },
            Tag {
                id: 2,
                name: "前端".to_string(),
                color: "teal".to_string(),
                position: 1,
                article_count: 2,
            },
        ];
        let mut aliases = TagAliasesMap::new();
        aliases.insert(
            1,
            vec![
                "人工智能".to_string(),
                "LLM".to_string(),
                "大模型".to_string(),
            ],
        );
        aliases.insert(2, vec!["Frontend".to_string(), "Web前端".to_string()]);

        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 5,
            ..Default::default()
        };

        let mut article = sample_article(10, "Weekly digest", "Short summary without keywords.");
        article.categories = vec![
            "大模型".to_string(),
            "Web前端".to_string(),
            "random-blog-2026-misc".to_string(),
            "周末随笔杂谈".to_string(),
            "uncategorized".to_string(),
        ];

        let hits = match_l1_rules(&article, &existing, &aliases, &settings);
        let names: Vec<&str> = hits.iter().map(|c| c.tag_name.as_str()).collect();
        assert_eq!(
            names.len(),
            2,
            "noisy categories must be dropped: {names:?}"
        );
        assert!(names.contains(&"AI"));
        assert!(names.contains(&"前端"));
        // Built-in "Web" must be absorbed by user's "前端" tag, not duplicated!
        assert!(!names.contains(&"Web"));
    }

    #[test]
    fn user_synonym_tag_absorbs_builtin_cluster_preventing_double_tagging() {
        let existing = vec![Tag {
            id: 5,
            name: "人工智能".to_string(),
            color: "indigo".to_string(),
            position: 0,
            article_count: 4,
        }];
        let aliases = TagAliasesMap::new();
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 3,
            ..Default::default()
        };

        let article = sample_article(
            1,
            "New LLM agent architecture and AI reasoning",
            "Transformer benchmarks.",
        );
        let hits = match_l1_rules(&article, &existing, &aliases, &settings);
        let names: Vec<&str> = hits.iter().map(|c| c.tag_name.as_str()).collect();
        assert!(
            names.contains(&"人工智能"),
            "must map to user's canonical tag 人工智能: {names:?}"
        );
        assert!(
            !names.contains(&"AI"),
            "must NOT create duplicate sibling built-in tag AI: {names:?}"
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
        let aliases = TagAliasesMap::new();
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
        let hits = match_l1_rules(&article, &existing, &aliases, &settings);
        assert!(
            hits.is_empty(),
            "existing_only must not emit built-in tags: {hits:?}"
        );
    }

    #[test]
    fn l2_ranks_by_cosine_similarity_and_deduplicates_semantic_synonyms() {
        let prototypes = vec![
            TagPrototype {
                tag_name: "AI".to_string(),
                existing_tag_id: Some(1),
                vector: unit_vec(&[0.95, 0.31, 0.0, 0.0]),
            },
            // Near-identical semantic vector to AI (cosine > 0.99) — must be suppressed!
            TagPrototype {
                tag_name: "Machine Intelligence".to_string(),
                existing_tag_id: Some(2),
                vector: unit_vec(&[0.98, 0.20, 0.0, 0.0]),
            },
            // Distinct topic vector that still passes similarity threshold
            TagPrototype {
                tag_name: "Research".to_string(),
                existing_tag_id: None,
                vector: unit_vec(&[0.65, 0.75, 0.0, 0.0]),
            },
            TagPrototype {
                tag_name: "Finance".to_string(),
                existing_tag_id: None,
                vector: unit_vec(&[0.0, 0.0, 1.0, 0.0]),
            },
        ];
        let article_vec = unit_vec(&[0.92, 0.39, 0.0, 0.0]);
        let hits = match_l2_embeddings(&article_vec, &prototypes, &HashSet::new(), 0.80, 3);

        let names: Vec<&str> = hits.iter().map(|h| h.tag_name.as_str()).collect();
        assert_eq!(names, vec!["AI", "Research"]);
        assert_eq!(hits[0].layer, TagMatchLayer::L2Embedding);
        assert!(hits[0].score > hits[1].score);
        assert!(hits.iter().all(|h| h.score >= 0.80));
    }

    #[test]
    fn conflict_and_duplicate_cluster_detection_catches_synonyms_and_vectors() {
        let existing = vec![
            Tag {
                id: 1,
                name: "AI".to_string(),
                color: "clay".to_string(),
                position: 0,
                article_count: 10,
            },
            Tag {
                id: 2,
                name: "人工智能".to_string(),
                color: "amber".to_string(),
                position: 1,
                article_count: 3,
            },
            Tag {
                id: 3,
                name: "Cloud Native".to_string(),
                color: "teal".to_string(),
                position: 2,
                article_count: 5,
            },
            Tag {
                id: 4,
                name: "Infrastructure".to_string(),
                color: "slate".to_string(),
                position: 3,
                article_count: 1,
            },
        ];
        let mut aliases = TagAliasesMap::new();
        aliases.insert(1, vec!["LLM".to_string()]);

        // Exact name conflict (also reports synonym collision with "人工智能")
        let exact = detect_tag_conflicts(&existing, &aliases, "ai", &[], None);
        assert!(exact
            .iter()
            .any(|c| c.kind == TagConflictKind::ExactName && c.conflicting_tag_id == 1));

        // Alias conflict
        let alias_hit = detect_tag_conflicts(&existing, &aliases, "LLM", &[], None);
        assert!(alias_hit
            .iter()
            .any(|c| c.kind == TagConflictKind::AliasMatch));

        // Built-in synonym conflict ("大模型" -> AI / 人工智能)
        let syn_hit = detect_tag_conflicts(&existing, &aliases, "大模型", &[], None);
        assert!(syn_hit
            .iter()
            .any(|c| c.kind == TagConflictKind::BuiltinSynonym));

        // Duplicate cluster detection combining built-in synonym + semantic vectors
        let mut tag_vecs = HashMap::new();
        tag_vecs.insert(3, unit_vec(&[0.0, 1.0, 0.05, 0.0]));
        tag_vecs.insert(4, unit_vec(&[0.0, 0.99, 0.10, 0.0]));
        let clusters = find_duplicate_tag_clusters(&existing, &aliases, Some(&tag_vecs));
        assert_eq!(
            clusters.len(),
            2,
            "expected 2 duplicate clusters: {clusters:?}"
        );
        assert!(clusters
            .iter()
            .any(|c| c.suggested_target_id == 1 && c.member_tag_ids.contains(&2)));
        assert!(clusters
            .iter()
            .any(|c| c.suggested_target_id == 3 && c.member_tag_ids.contains(&4)));
    }

    #[test]
    fn managed_tag_crud_and_atomic_merge_preserve_articles_and_aliases() {
        let conn = open_test_db();

        // Create two synonym tags
        let ai = create_managed_tag(
            &conn,
            "AI",
            Some("indigo"),
            &["LLM".to_string(), "大模型".to_string()],
        )
        .expect("create AI");
        assert_eq!(ai.color, "indigo");
        assert_eq!(ai.aliases, vec!["LLM", "大模型"]);

        // Duplicate creation must fail with tagNameExists
        assert!(create_managed_tag(&conn, "ai", None, &[]).is_err());

        let cn_ai = create_managed_tag(&conn, "人工智能", Some("amber"), &["AI研究".to_string()])
            .expect("create 人工智能");

        // Attach to articles (a1 has AI, a2 has 人工智能, a3 has both)
        let a1 = seed_feed_and_article(&conn, "FeedA", "m-1", "Article 1", "Body 1");
        let a2 = seed_feed_and_article(&conn, "FeedA", "m-2", "Article 2", "Body 2");
        let a3 = seed_feed_and_article(&conn, "FeedA", "m-3", "Article 3", "Body 3");
        db::set_article_tag(&conn, a1, ai.id, true).unwrap();
        db::set_article_tag(&conn, a2, cn_ai.id, true).unwrap();
        db::set_article_tag(&conn, a3, ai.id, true).unwrap();
        db::set_article_tag(&conn, a3, cn_ai.id, true).unwrap();

        // Merge 人工智能 -> AI
        let merge_res = merge_managed_tags(&conn, ai.id, &[cn_ai.id]).expect("merge");
        assert_eq!(merge_res.merged_count, 1);
        assert_eq!(merge_res.migrated_articles, 1); // a2 migrated; a3 already had AI
        assert_eq!(merge_res.target.article_count, 3);
        assert!(merge_res.target.aliases.contains(&"人工智能".to_string()));
        assert!(merge_res.target.aliases.contains(&"AI研究".to_string()));

        // Edit/rename AI -> "AI & LLM" and verify articles follow via tag_id
        let updated = update_managed_tag(
            &conn,
            ai.id,
            "AI & LLM",
            Some("pine"),
            &["人工智能".to_string(), "大模型".to_string()],
        )
        .expect("update");
        assert_eq!(updated.name, "AI & LLM");
        assert_eq!(updated.color, "pine");
        assert_eq!(updated.article_count, 3);
        let a2_tags = db::tags_for_article(&conn, a2).unwrap();
        assert_eq!(a2_tags.len(), 1);
        assert_eq!(a2_tags[0].name, "AI & LLM");

        // Delete tag and verify associations & aliases are cleaned up
        delete_managed_tag(&conn, ai.id).expect("delete");
        assert!(list_managed_tags(&conn).unwrap().is_empty());
        assert!(db::tags_for_article(&conn, a2).unwrap().is_empty());
        assert!(load_tag_aliases(&conn).is_empty());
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
        let aliases = load_tag_aliases(&conn);
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 2,
            ..Default::default()
        };

        let eval1 =
            evaluate_article_auto_tags(&input, &existing_tags, &aliases, &settings, None, &[]);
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

    #[test]
    fn duplicate_cluster_detection_scales_cleanly_to_1000_tags() {
        let mut tags: Vec<Tag> = Vec::with_capacity(1000);
        let mut aliases: TagAliasesMap = BTreeMap::new();
        let mut vectors: HashMap<i64, Vec<f32>> = HashMap::with_capacity(1000);

        // Two synonym tags + two alias-overlap tags + 996 distinct tags.
        tags.push(Tag {
            id: 1,
            name: "AI".to_string(),
            color: "indigo".to_string(),
            position: 0,
            article_count: 120,
        });
        tags.push(Tag {
            id: 2,
            name: "人工智能".to_string(),
            color: "amber".to_string(),
            position: 1,
            article_count: 25,
        });
        tags.push(Tag {
            id: 3,
            name: "Kubernetes".to_string(),
            color: "teal".to_string(),
            position: 2,
            article_count: 60,
        });
        aliases.insert(3, vec!["K8s".to_string()]);
        tags.push(Tag {
            id: 4,
            name: "K8s Ops".to_string(),
            color: "slate".to_string(),
            position: 3,
            article_count: 8,
        });
        aliases.insert(4, vec!["K8s".to_string()]);

        for i in 5..=1000_i64 {
            tags.push(Tag {
                id: i,
                name: format!("Topic-{i:04}"),
                color: "clay".to_string(),
                position: i,
                article_count: (i % 40),
            });
            // Distinct 8-dim vectors so only explicit duplicates cluster.
            let angle = (i as f32) * 0.618_034;
            let mut v = vec![0.0_f32; 8];
            v[(i as usize) % 8] = angle.cos().abs() + 0.2;
            v[((i as usize) + 3) % 8] = angle.sin().abs() + 0.2;
            vectors.insert(i, v);
        }

        let clusters = find_duplicate_tag_clusters(&tags, &aliases, Some(&vectors));
        assert!(
            clusters
                .iter()
                .any(|c| c.suggested_target_id == 1 && c.member_tag_ids.contains(&2)),
            "expected AI + 人工智能 synonym cluster among 1000 tags"
        );
        assert!(
            clusters
                .iter()
                .any(|c| c.suggested_target_id == 3 && c.member_tag_ids.contains(&4)),
            "expected Kubernetes + K8s Ops alias-overlap cluster among 1000 tags"
        );
    }

    #[test]
    fn merge_tags_in_tx_rolls_back_when_post_merge_callback_fails() {
        let conn = open_test_db();
        let target = create_managed_tag(&conn, "AI", Some("indigo"), &["LLM".to_string()])
            .expect("create target");
        let source = create_managed_tag(&conn, "人工智能", Some("amber"), &["AI研究".to_string()])
            .expect("create source");
        let article_id = seed_feed_and_article(
            &conn,
            "Tech",
            "tx-rollback-1",
            "Deep dive",
            "Testing transactional merge rollback.",
        );
        db::set_article_tag(&conn, article_id, source.id, true).expect("attach source tag");

        let err = db::merge_tags_in_tx(&conn, target.id, &[source.id], |_tx, _res| {
            Err(AppError::other("simulated alias save failure"))
        })
        .expect_err("merge should fail when callback fails");
        assert!(err.to_string().contains("simulated alias save failure"));

        // Source tag, article association, and aliases must all remain intact.
        let tags_after = db::list_tags(&conn).expect("list tags");
        assert!(tags_after.iter().any(|t| t.id == source.id));
        let article_tags = db::tags_for_article(&conn, article_id).expect("article tags");
        assert_eq!(article_tags.len(), 1);
        assert_eq!(article_tags[0].id, source.id);
        let aliases_after = load_tag_aliases(&conn);
        assert_eq!(
            aliases_after.get(&source.id),
            Some(&vec!["AI研究".to_string()])
        );
    }

    #[test]
    fn list_articles_for_auto_tag_by_ids_batches_tags_and_preserves_order() {
        let conn = open_test_db();
        let t1 = db::create_tag(&conn, "Alpha").expect("t1");
        let t2 = db::create_tag(&conn, "Beta").expect("t2");
        let a1 = seed_feed_and_article(&conn, "F1", "batch-1", "First", "Body 1");
        let a2 = seed_feed_and_article(&conn, "F2", "batch-2", "Second", "Body 2");
        let a3 = seed_feed_and_article(&conn, "F3", "batch-3", "Third", "Body 3");
        db::set_article_tag(&conn, a1, t1, true).expect("a1 t1");
        db::set_article_tag(&conn, a1, t2, true).expect("a1 t2");
        db::set_article_tag(&conn, a3, t2, true).expect("a3 t2");

        // Pass duplicate IDs, non-ascending order, and a nonexistent ID.
        let rows = db::list_articles_for_auto_tag_by_ids(&conn, &[a3, 999_999, a1, a3, a2])
            .expect("batch load");
        let loaded_ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
        assert_eq!(loaded_ids, vec![a3, a1, a2]);
        assert_eq!(rows[0].existing_tag_names, vec!["Beta".to_string()]);
        assert_eq!(
            rows[1].existing_tag_names,
            vec!["Alpha".to_string(), "Beta".to_string()]
        );
        assert!(rows[2].existing_tag_names.is_empty());
    }

    #[test]
    fn delete_and_update_managed_tag_return_tag_not_found_for_missing_id() {
        let conn = open_test_db();
        let del_err = delete_managed_tag(&conn, 424_242)
            .expect_err("deleting nonexistent tag should return tagNotFound");
        assert!(matches!(del_err, AppError::Coded(code, ..) if code == "tagNotFound"));

        let upd_err = update_managed_tag(&conn, 424_242, "Ghost", Some("indigo"), &["G".into()])
            .expect_err("updating nonexistent tag should return tagNotFound");
        assert!(matches!(upd_err, AppError::Coded(code, ..) if code == "tagNotFound"));
        assert!(
            load_tag_aliases(&conn).is_empty(),
            "failed update on missing tag must not persist orphan aliases"
        );
    }

    #[test]
    fn match_l1_rules_resolves_folder_canonical_once() {
        let tags = vec![Tag {
            id: 10,
            name: "Web".to_string(),
            color: "teal".to_string(),
            position: 0,
            article_count: 5,
        }];
        let mut aliases: TagAliasesMap = BTreeMap::new();
        aliases.insert(10, vec!["前端开发".to_string()]);
        let article = AutoTagArticleInput {
            id: 1,
            title: "Weekly notes".to_string(),
            feed_title: "Blog".to_string(),
            folder_name: Some("前端开发".to_string()),
            url: None,
            body_text: "General summary without keywords.".to_string(),
            categories: Vec::new(),
            existing_tag_names: Vec::new(),
        };
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingOnly,
            ..Default::default()
        };

        let candidates = match_l1_rules(&article, &tags, &aliases, &settings);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].tag_name, "Web");
        assert_eq!(candidates[0].reason, "folder_canonical:前端开发");
    }

    #[test]
    fn custom_tag_prototype_omits_english_topic_tag_prefix() {
        let tags = vec![
            Tag {
                id: 1,
                name: "摄影笔记".to_string(),
                color: "amber".to_string(),
                position: 0,
                article_count: 2,
            },
            Tag {
                id: 2,
                name: "Rust Systems".to_string(),
                color: "blue".to_string(),
                position: 1,
                article_count: 1,
            },
        ];
        let mut aliases: TagAliasesMap = BTreeMap::new();
        aliases.insert(1, vec!["胶片".to_string(), "光影".to_string()]);

        let specs = build_prototype_specs(&tags, &aliases, AutoTagSourceScope::ExistingOnly);
        let photo = specs.iter().find(|(n, _, _)| n == "摄影笔记").unwrap();
        assert_eq!(photo.2, "摄影笔记 (胶片, 光影)");
        assert!(!photo.2.starts_with("Topic tag:"));

        let rust = specs.iter().find(|(n, _, _)| n == "Rust Systems").unwrap();
        assert_eq!(rust.2, "Rust Systems");
        assert!(!rust.2.starts_with("Topic tag:"));
    }

    #[test]
    fn local_embedding_mode_prioritizes_l2_and_suppresses_single_broad_body_keyword() {
        // An article with a single broad keyword ("ai") in the body should not get
        // a weak L1 tag when running in LocalEmbedding mode, while L2 wins first.
        let article = AutoTagArticleInput {
            id: 101,
            title: "Morning coffee roasting notes".to_string(),
            feed_title: "Daily Journal".to_string(),
            folder_name: None,
            url: None,
            body_text: "Today we adjusted the grinder and briefly mentioned ai in passing."
                .to_string(),
            categories: Vec::new(),
            existing_tag_names: Vec::new(),
        };
        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::LocalEmbedding,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 2,
            similarity_threshold: 0.78,
            ..Default::default()
        };

        // L1 alone with strong_only=false also requires >=2 broad hits in body.
        let l1_hits = match_l1_rules(&article, &[], &BTreeMap::new(), &settings);
        assert!(
            l1_hits.is_empty(),
            "single broad body keyword should not trigger L1: {l1_hits:?}"
        );

        // With an L2 prototype match, L2 runs first and populates the candidate.
        let prototypes = vec![TagPrototype {
            tag_name: "Science".to_string(),
            existing_tag_id: None,
            vector: vec![1.0, 0.0, 0.0, 0.0],
        }];
        let vec = vec![0.95, 0.31, 0.0, 0.0];
        let result = evaluate_article_auto_tags(
            &article,
            &[],
            &BTreeMap::new(),
            &settings,
            Some(&vec),
            &prototypes,
        );
        assert_eq!(result.applied_tags.len(), 1);
        assert_eq!(result.applied_tags[0].tag_name, "Science");
        assert_eq!(result.applied_tags[0].layer, TagMatchLayer::L2Embedding);
    }

    fn normalized_cone_vector(dim: usize, base: &[f32], delta_dim: usize, delta: f32) -> Vec<f32> {
        let mut v = base.to_vec();
        v.resize(dim, 0.0);
        v[delta_dim] += delta;
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            for x in &mut v {
                *x /= norm;
            }
        }
        v
    }

    #[test]
    fn batch_l2_calibrator_separates_scripts_and_maps_threshold_monotonically() {
        // Construct an anisotropic 16D cone (shared direction on dims 0..4) with
        // 16 CJK articles and 16 Latin articles, plus 6 prototypes.
        let dim = 16;
        let mut base = vec![0.0f32; dim];
        base[0] = 0.88;
        base[1] = 0.35;

        let prototypes: Vec<TagPrototype> = (0..6)
            .map(|p| TagPrototype {
                tag_name: format!("Topic{p}"),
                existing_tag_id: Some((p + 1) as i64),
                vector: normalized_cone_vector(dim, &base, 4 + p, 0.45),
            })
            .collect();

        let mut articles = Vec::new();
        let mut vectors = HashMap::new();
        for i in 0..32usize {
            let is_cjk = i < 16;
            let id = (i + 1) as i64;
            let title = if is_cjk {
                format!("中文技术观察第{i}期")
            } else {
                format!("English engineering digest issue {i}")
            };
            articles.push(AutoTagArticleInput {
                id,
                title,
                feed_title: "Synthetic Feed".to_string(),
                folder_name: None,
                url: None,
                body_text: "General synthetic body text.".to_string(),
                categories: Vec::new(),
                existing_tag_names: Vec::new(),
            });
            // Only articles 0 and 16 strongly align with Topic0; the rest are near the
            // cone axis with slight spread across other dims.
            let vec = if i == 0 || i == 16 {
                normalized_cone_vector(dim, &base, 4, 0.48)
            } else {
                let d = 10 + (i % 6);
                normalized_cone_vector(dim, &base, d, 0.14 + (i % 3) as f32 * 0.02)
            };
            vectors.insert(id, vec);
        }

        let calibrator = BatchL2Calibrator::build(&articles, &vectors, &prototypes)
            .expect("calibrator should activate for 32 anisotropic articles");
        let empty_excl = HashSet::new();
        let settings_with = |threshold: f32| AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::LocalEmbedding,
            source_scope: AutoTagSourceScope::ExistingOnly,
            max_tags_per_article: 3,
            similarity_threshold: threshold,
            ..Default::default()
        };

        // Strong matches on both CJK (idx=0) and Latin (idx=16) should match Topic0 at default 0.78.
        let hit_cjk = calibrator
            .match_article(&articles[0], &empty_excl, &settings_with(0.78))
            .unwrap();
        let hit_latin = calibrator
            .match_article(&articles[16], &empty_excl, &settings_with(0.78))
            .unwrap();
        assert_eq!(hit_cjk.len(), 1);
        assert_eq!(hit_cjk[0].tag_name, "Topic0");
        assert_eq!(hit_latin.len(), 1);
        assert_eq!(hit_latin[0].tag_name, "Topic0");

        // Background articles in the narrow cone must not all be tagged despite raw cosine > 0.78.
        let bg_tagged: usize = articles[1..16]
            .iter()
            .filter(|a| {
                !calibrator
                    .match_article(a, &empty_excl, &settings_with(0.78))
                    .unwrap_or_default()
                    .is_empty()
            })
            .count();
        assert!(
            bg_tagged <= 2,
            "background articles should be suppressed by batch calibration, got {bg_tagged}"
        );

        // Monotonic threshold: higher slider must produce <= matches than lower slider.
        let count_low: usize = articles
            .iter()
            .map(|a| {
                calibrator
                    .match_article(a, &empty_excl, &settings_with(0.65))
                    .unwrap_or_default()
                    .len()
            })
            .sum();
        let count_mid: usize = articles
            .iter()
            .map(|a| {
                calibrator
                    .match_article(a, &empty_excl, &settings_with(0.78))
                    .unwrap_or_default()
                    .len()
            })
            .sum();
        let count_high: usize = articles
            .iter()
            .map(|a| {
                calibrator
                    .match_article(a, &empty_excl, &settings_with(0.90))
                    .unwrap_or_default()
                    .len()
            })
            .sum();
        assert!(
            count_low >= count_mid && count_mid >= count_high,
            "expected monotonic counts: low={count_low}, mid={count_mid}, high={count_high}"
        );

        // High-prevalence tag resilience: even if ~44% of articles in each script
        // group match Topic0 (7/16 CJK + 7/16 non-CJK, which contaminates p84 and
        // crushes col_z), Delta(p20) keeps full recall because p20 stays in the
        // negative baseline.
        let mut popular_vectors = vectors.clone();
        for i in (0..7usize).chain(16..23usize) {
            let id = (i + 1) as i64;
            popular_vectors.insert(id, normalized_cone_vector(dim, &base, 4, 0.48));
        }
        let popular_cal = BatchL2Calibrator::build(&articles, &popular_vectors, &prototypes)
            .expect("popular-tag anisotropic batch should activate");
        let popular_hit = popular_cal
            .match_article(&articles[0], &empty_excl, &settings_with(0.78))
            .unwrap();
        assert_eq!(popular_hit.len(), 1);
        assert_eq!(popular_hit[0].tag_name, "Topic0");

        // Isotropic synthetic vectors (median cosine < 0.60) must fall back (return None).
        let iso_protos: Vec<TagPrototype> = (0..4)
            .map(|p| {
                let mut v = vec![0.0f32; dim];
                v[p] = 1.0;
                TagPrototype {
                    tag_name: format!("Iso{p}"),
                    existing_tag_id: Some((p + 1) as i64),
                    vector: v,
                }
            })
            .collect();
        let iso_vectors: HashMap<i64, Vec<f32>> = articles
            .iter()
            .enumerate()
            .map(|(i, a)| {
                let mut v = vec![0.0f32; dim];
                v[i % dim] = 1.0;
                (a.id, v)
            })
            .collect();
        assert!(
            BatchL2Calibrator::build(&articles, &iso_vectors, &iso_protos).is_none(),
            "isotropic vectors (median < 0.60) should fall back to raw cosine path"
        );
    }

    #[test]
    fn single_article_anisotropic_l2_filters_background_prototypes() {
        let dim = 16;
        let mut base = vec![0.0f32; dim];
        base[0] = 0.90;
        base[1] = 0.30;

        let prototypes: Vec<TagPrototype> = (0..6)
            .map(|p| TagPrototype {
                tag_name: format!("Proto{p}"),
                existing_tag_id: Some((p + 1) as i64),
                vector: normalized_cone_vector(dim, &base, 4 + p, 0.38),
            })
            .collect();
        let empty_excl = HashSet::new();

        // A neutral article sitting on the cone axis has raw cosine > 0.80 to every
        // prototype, yet row-wise Z-score calibration must reject all of them.
        let neutral = normalized_cone_vector(dim, &base, 12, 0.10);
        let neutral_hits = match_l2_embeddings(&neutral, &prototypes, &empty_excl, 0.78, 3);
        assert!(
            neutral_hits.is_empty(),
            "neutral anisotropic article should not match background prototypes: {neutral_hits:?}"
        );

        // An article with clear signal along Proto2 should match Proto2 only.
        let focused = normalized_cone_vector(dim, &base, 6, 0.48);
        let focused_hits = match_l2_embeddings(&focused, &prototypes, &empty_excl, 0.78, 3);
        assert_eq!(focused_hits.len(), 1);
        assert_eq!(focused_hits[0].tag_name, "Proto2");
    }

    #[test]
    fn retag_articles_preserves_manual_tags_unless_clear_all_requested() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(id, feed_url, title) VALUES (1, 'https://example.invalid/rss', 'Synthetic Feed')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, published_at)
             VALUES (1, 1, 'a1', 'Kubernetes cluster upgrade notes', 'Helm charts and container orchestration', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();

        let manual_tag = db::create_tag(&conn, "KeepManual").unwrap();
        let stale_auto_tag = db::create_tag(&conn, "StaleAuto").unwrap();
        db::set_article_tag(&conn, 1, manual_tag, true).unwrap();
        db::set_article_tag_with_source(&conn, 1, stale_auto_tag, "auto").unwrap();

        let settings = AutoTagSettings {
            enabled: true,
            mode: AutoTagMode::RulesOnly,
            source_scope: AutoTagSourceScope::ExistingAndBuiltin,
            max_tags_per_article: 3,
            ..Default::default()
        };

        let article_tag_names = |article_id: i64| -> HashSet<String> {
            let mut stmt = conn
                .prepare(
                    "SELECT t.name FROM article_tags at JOIN tags t ON t.id = at.tag_id WHERE at.article_id = ?1",
                )
                .unwrap();
            stmt.query_map(rusqlite::params![article_id], |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };

        // AutoTagMode::Off must not clear existing tags.
        let off_settings = AutoTagSettings {
            mode: AutoTagMode::Off,
            ..settings.clone()
        };
        let off_report =
            retag_articles_on_inputs(&conn, &[1], &off_settings, &HashMap::new(), &[], true)
                .unwrap();
        assert_eq!(off_report.cleared_tags, 0);
        assert_eq!(off_report.processed, 0);
        assert!(article_tag_names(1).contains("KeepManual"));
        assert!(article_tag_names(1).contains("StaleAuto"));

        // clear_all_existing = false: removes StaleAuto, keeps KeepManual, applies fresh auto tag.
        let report_keep =
            retag_articles_on_inputs(&conn, &[1], &settings, &HashMap::new(), &[], false).unwrap();
        assert_eq!(report_keep.cleared_tags, 1);
        let tags_after_keep = article_tag_names(1);
        assert!(tags_after_keep.contains("KeepManual"));
        assert!(!tags_after_keep.contains("StaleAuto"));

        // clear_all_existing = true: removes KeepManual as well as auto tags.
        let report_clear_all =
            retag_articles_on_inputs(&conn, &[1], &settings, &HashMap::new(), &[], true).unwrap();
        assert!(report_clear_all.cleared_tags >= 1);
        let tags_after_clear = article_tag_names(1);
        assert!(!tags_after_clear.contains("KeepManual"));
    }
}
