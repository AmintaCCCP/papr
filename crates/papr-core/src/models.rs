//! Domain types shared between the database layer, ingestion, and the frontend.
//! All structs use camelCase when serialized so the React side stays idiomatic.

use serde::{Deserialize, Serialize};

/// The kind of source a feed represents. Drives differentiated rendering in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceType {
    Rss,
    Youtube,
    Podcast,
    Mastodon,
    Bluesky,
    /// A subreddit consumed via Reddit's `.rss` endpoint.
    Reddit,
    /// An email newsletter polled from an IMAP mailbox (see ingestion::newsletter).
    Newsletter,
    /// An X (Twitter) user timeline fetched by the built-in X parser (see
    /// `ingestion::parsers::x`) instead of a feed document. The feed's URL is
    /// the profile URL itself; authentication lives in the `parsers` setting.
    X,
    /// A Xiaohongshu (RED) blogger profile fetched by the built-in parser (see
    /// `ingestion::parsers::xiaohongshu`). Works anonymously from the SSR
    /// profile page; an optional session cookie upgrades articles to full
    /// note detail. The feed's URL is the profile URL itself.
    Xiaohongshu,
    /// A Kuaishou creator profile fetched by the built-in parser (see
    /// `ingestion::parsers::kuaishou`). The web API is captcha-gated for
    /// anonymous traffic, so a pasted login cookie is effectively required.
    Kuaishou,
    /// An RSSHub route executed by the bundled local engine (see
    /// `ingestion::rsshub`). The feed's URL is the `rsshub://<route path>`
    /// short link the user subscribed with; which routes are installed and
    /// their environment variables live in the `rsshub_routes` table.
    Rsshub,
    /// A web page scraped via user-configured or auto-suggested CSS selectors
    /// (see `ingestion::html_selector`). The feed's URL is the target web page
    /// URL; the CSS selector recipe lives in `html_selector_recipes`.
    #[serde(rename = "html_selector")]
    HtmlSelector,
    /// A local user-supplied script executed from Papr's `scripts` directory
    /// (see `ingestion::custom_script`). The script writes an RSS, Atom, or
    /// JSON Feed document to `stdout`; its configuration lives in
    /// `custom_script_sources`.
    #[serde(rename = "custom_script")]
    CustomScript,
    /// A hidden per-folder / global virtual source holding AI-merged articles
    /// produced by the deduplication pipeline (`papr-internal://ai-dedup/…`).
    /// Never listed in the sidebar, never refreshed, never exported (see
    /// `db::NON_HTTP_SOURCE_TYPES` and `db::list_feeds`).
    #[serde(rename = "ai_dedup")]
    AiDedup,
    /// Local user-imported documents (Markdown, plain text, EPUB, PDF) stored
    /// under the `Local Library` virtual source (`papr-internal://local-library`).
    /// Visible in the sidebar, never HTTP-refreshed, excluded from OPML export.
    #[serde(rename = "local_document")]
    LocalDocument,
    /// Hidden virtual source holding standalone clipped web pages saved to
    /// Read Later (`papr-internal://web-clip/saved-pages`). Never listed in
    /// the sidebar, never HTTP-refreshed, never exported.
    #[serde(rename = "web_clip")]
    WebClip,
}

impl SourceType {
    pub fn as_str(&self) -> &'static str {
        match self {
            SourceType::Rss => "rss",
            SourceType::Youtube => "youtube",
            SourceType::Podcast => "podcast",
            SourceType::Mastodon => "mastodon",
            SourceType::Bluesky => "bluesky",
            SourceType::Reddit => "reddit",
            SourceType::Newsletter => "newsletter",
            SourceType::X => "x",
            SourceType::Xiaohongshu => "xiaohongshu",
            SourceType::Kuaishou => "kuaishou",
            SourceType::Rsshub => "rsshub",
            SourceType::HtmlSelector => "html_selector",
            SourceType::CustomScript => "custom_script",
            SourceType::AiDedup => "ai_dedup",
            SourceType::LocalDocument => "local_document",
            SourceType::WebClip => "web_clip",
        }
    }
}

/// Persisted configuration for a `custom_script` feed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomScriptConfig {
    /// Relative script path inside Papr's `scripts` directory (e.g. `portal.py`).
    pub script_name: String,
    /// Optional whitespace-delimited arguments passed to the script (no shell).
    pub args: Option<String>,
    /// Execution timeout in seconds (1..=60, default 30).
    pub timeout_secs: u32,
}

/// One discovered script file inside Papr's `scripts` directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomScriptEntry {
    pub name: String,
    pub extension: Option<String>,
}

/// Response for `list_custom_scripts`: opt-in status, resolved `scripts`
/// directory path, and available script files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomScriptListResponse {
    pub enabled: bool,
    pub scripts_dir: String,
    pub scripts: Vec<CustomScriptEntry>,
}

/// One sample article shown in the custom script preview pane (at most 5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomScriptPreviewItem {
    pub title: String,
    pub url: Option<String>,
    pub summary: Option<String>,
    pub published_at: Option<String>,
}

/// Result of running and parsing a custom script during preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomScriptPreviewResponse {
    pub feed_title: Option<String>,
    pub site_url: Option<String>,
    pub total_items: usize,
    pub samples: Vec<CustomScriptPreviewItem>,
}

/// Persisted CSS selector recipe for an `html_selector` feed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlSelectorRecipe {
    pub target_url: String,
    pub item_selector: String,
    pub title_selector: String,
    pub link_selector: Option<String>,
    pub summary_selector: Option<String>,
    pub date_selector: Option<String>,
    pub image_selector: Option<String>,
    pub link_attr: Option<String>,
}

/// One auto-suggested repeating container candidate for an HTML page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlSelectorSuggestion {
    pub label: String,
    pub item_selector: String,
    pub title_selector: String,
    pub link_selector: Option<String>,
    pub summary_selector: Option<String>,
    pub date_selector: Option<String>,
    pub image_selector: Option<String>,
    pub match_count: usize,
}

/// One sample article shown in the HTML selector preview pane (at most 5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlPreviewItem {
    pub title: String,
    pub url: Option<String>,
    pub summary: Option<String>,
    pub published_at: Option<String>,
    pub image_url: Option<String>,
}

/// Result of previewing an HTML page with auto-suggested or user-supplied CSS
/// selectors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlPreviewResponse {
    pub doc_url: String,
    pub page_title: String,
    pub recipe: Option<HtmlSelectorRecipe>,
    pub suggestions: Vec<HtmlSelectorSuggestion>,
    pub total_items: usize,
    pub samples: Vec<HtmlPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: i64,
    pub name: String,
    pub position: i64,
    /// Optional parent folder ID for nested folder hierarchies (`None` = top-level).
    #[serde(default)]
    pub parent_id: Option<i64>,
    /// Unread articles across every feed in this folder and its descendants —
    /// including the hidden `ai_dedup` virtual source — computed directly in
    /// `db::list_folders` so the sidebar keeps counting merged digests that
    /// live in a source `list_feeds` never shows.
    #[serde(default)]
    pub unread_count: i64,
}

/// Structured error classification for feed fetch/parse failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeedErrorClass {
    NotFound,
    Gone,
    RateLimited,
    ServerError,
    TlsError,
    Timeout,
    ParseError,
    NetworkError,
}

impl FeedErrorClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            FeedErrorClass::NotFound => "not_found",
            FeedErrorClass::Gone => "gone",
            FeedErrorClass::RateLimited => "rate_limited",
            FeedErrorClass::ServerError => "server_error",
            FeedErrorClass::TlsError => "tls_error",
            FeedErrorClass::Timeout => "timeout",
            FeedErrorClass::ParseError => "parse_error",
            FeedErrorClass::NetworkError => "network_error",
        }
    }
}

/// Per-feed proxy override mode for HTTP fetches.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeedProxyMode {
    /// Inherit the global `net_proxy` network setting.
    #[default]
    FollowGlobal,
    /// Bypass all proxies and connect directly.
    Direct,
    /// Route this feed through `proxy_url` (`http`, `https`, `socks5`, `socks5h`).
    Custom,
}

/// One additional custom HTTP request header for a single feed.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHttpHeader {
    pub name: String,
    pub value: String,
}

impl std::fmt::Debug for FeedHttpHeader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FeedHttpHeader")
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

/// Optional per-feed HTTP fetch overrides (User-Agent, Cookie, custom headers,
/// proxy mode/URL, and HTTP cache bypass).
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHttpFetchOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cookie: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<FeedHttpHeader>,
    #[serde(default)]
    pub proxy_mode: FeedProxyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub ignore_http_cache: bool,
}

impl std::fmt::Debug for FeedHttpFetchOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FeedHttpFetchOptions")
            .field("user_agent", &self.user_agent)
            .field("cookie", &self.cookie.as_ref().map(|_| "[REDACTED]"))
            .field("headers", &self.headers)
            .field("proxy_mode", &self.proxy_mode)
            .field("proxy_url", &self.proxy_url)
            .field("ignore_http_cache", &self.ignore_http_cache)
            .finish()
    }
}

impl FeedHttpFetchOptions {
    /// Trim whitespace, drop blank optional fields, and return `None` when
    /// every option matches the global default.
    pub fn normalized(mut self) -> Option<Self> {
        self.user_agent = self
            .user_agent
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.cookie = self
            .cookie
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self.headers = self
            .headers
            .into_iter()
            .filter_map(|h| {
                let name = h.name.trim().to_string();
                let value = h.value.trim().to_string();
                if name.is_empty() && value.is_empty() {
                    None
                } else {
                    Some(FeedHttpHeader { name, value })
                }
            })
            .collect();
        self.proxy_url = if self.proxy_mode == FeedProxyMode::Custom {
            self.proxy_url
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        if self.is_empty() {
            None
        } else {
            Some(self)
        }
    }

    /// Returns `true` when no per-feed override is configured.
    pub fn is_empty(&self) -> bool {
        self.user_agent.is_none()
            && self.cookie.is_none()
            && self.headers.is_empty()
            && self.proxy_mode == FeedProxyMode::FollowGlobal
            && !self.ignore_http_cache
    }

    /// Returns `true` when this feed sends a custom `Cookie` header (either via
    /// the dedicated `cookie` field or inside `headers`).
    pub fn has_custom_cookie(&self) -> bool {
        self.cookie.as_deref().is_some_and(|c| !c.trim().is_empty())
            || self
                .headers
                .iter()
                .any(|h| h.name.trim().eq_ignore_ascii_case("cookie"))
    }

    /// Returns `true` when this feed must use a dedicated jar-less HTTP client
    /// instead of the shared global client (per-feed proxy override or custom
    /// Cookie header).
    pub fn needs_dedicated_client(&self) -> bool {
        self.proxy_mode != FeedProxyMode::FollowGlobal || self.has_custom_cookie()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub id: i64,
    pub feed_url: String,
    pub site_url: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub favicon_url: Option<String>,
    pub folder_id: Option<i64>,
    pub source_type: String,
    pub last_fetched_at: Option<String>,
    pub fetch_error: Option<String>,
    pub unread_count: i64,
    /// Per-feed refresh interval in minutes. `None` follows the global
    /// `refresh_interval_min` setting; the `525_600` sentinel means "never".
    pub refresh_interval_min: Option<i64>,
    /// When `true`, opening an article from this feed automatically starts a
    /// translation into the configured target language. Off by default, so
    /// existing feeds keep showing the original text.
    pub auto_translate: bool,
    /// How articles from this feed open in the reader pane: `"reader"` (RSS
    /// content), `"extracted"` (auto-run full-text extraction) or `"web"`
    /// (embedded web view of the original page). `None` follows the default
    /// behaviour (reader view, honouring the global auto-extract preference).
    pub open_mode: Option<String>,
    /// Per-feed article list layout override: `"list"`, `"card"`, or `"gallery"`.
    /// `None` follows the default behaviour (visual sources default to `"gallery"`,
    /// other sources follow the global `viewMode` preference).
    #[serde(default)]
    pub view_mode: Option<String>,
    /// Number of consecutive failed fetch/parse attempts since the last success.
    #[serde(default)]
    pub consecutive_failures: i64,
    /// Timestamp (`datetime('now')`) of the last successful fetch (200 or 304).
    #[serde(default)]
    pub last_success_at: Option<String>,
    /// Structured error class (`not_found`, `gone`, `rate_limited`,
    /// `server_error`, `tls_error`, `timeout`, `parse_error`, `network_error`).
    #[serde(default)]
    pub last_error_class: Option<String>,
    /// Earliest timestamp (`datetime`) when the background scheduler may retry
    /// this feed after exponential backoff.
    #[serde(default)]
    pub next_retry_at: Option<String>,
    /// Timestamp when the feed was automatically paused after repeated hard
    /// failures or HTTP 410 Gone.
    #[serde(default)]
    pub auto_paused_at: Option<String>,
    /// Optional per-feed HTTP fetch overrides (User-Agent, Cookie, custom
    /// headers, proxy mode/URL, and HTTP cache bypass).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_fetch_options: Option<FeedHttpFetchOptions>,
}

/// Counts of feeds in each health audit bucket.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHealthCounts {
    pub failing: usize,
    pub auto_paused: usize,
    pub lagging: usize,
    pub dormant: usize,
    pub high_noise: usize,
}

/// One feed's health telemetry and audit classification.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHealthItem {
    pub id: i64,
    pub feed_url: String,
    pub site_url: Option<String>,
    pub title: String,
    pub favicon_url: Option<String>,
    pub folder_id: Option<i64>,
    pub folder_name: Option<String>,
    pub source_type: String,
    pub last_fetched_at: Option<String>,
    pub last_success_at: Option<String>,
    pub fetch_error: Option<String>,
    pub last_error_class: Option<String>,
    pub consecutive_failures: i64,
    pub next_retry_at: Option<String>,
    pub auto_paused_at: Option<String>,
    pub refresh_interval_min: Option<i64>,
    pub effective_interval_min: i64,
    pub is_paused: bool,
    pub unread_count: i64,
    pub total_articles: i64,
    pub recent_article_count: i64,
    pub recent_unread_count: i64,
    pub last_article_at: Option<String>,
    pub lag_minutes: Option<i64>,
    /// One or more of `"failing"`, `"lagging"`, `"dormant"`, `"high_noise"`.
    pub categories: Vec<String>,
}

/// Summary returned by the feed health auditor query.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHealthSummary {
    pub dormant_days: i64,
    pub high_noise_days: i64,
    pub high_noise_threshold: i64,
    pub total_feeds: usize,
    pub counts: FeedHealthCounts,
    pub items: Vec<FeedHealthItem>,
}

/// Result of retrying a batch of feeds from the health auditor.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkRetryResult {
    pub attempted: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub new_articles: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Enclosure {
    pub url: String,
    pub mime_type: Option<String>,
    pub length: Option<i64>,
}

/// A user-defined label that can be attached to any number of articles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: i64,
    pub name: String,
    /// A palette key (resolved to a colour by the frontend).
    pub color: String,
    pub position: i64,
    /// How many articles currently carry this tag.
    pub article_count: i64,
}

/// One matching condition inside a rule's When-document: `value` tested
/// against one article `field` with one `operator` (see [`RULE_FIELDS`] /
/// [`RULE_OPERATORS`]). Stored as JSON — strings, not enums, so a hand-edited
/// database row with an unknown value degrades to "never matches" instead of
/// failing to load; writes are validated against the constants.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCondition {
    pub field: String,
    pub operator: String,
    pub value: String,
}

/// A literal `from` → `to` replacement applied to an article's text by a rule
/// with the `rewrite` action. Deliberately *literal* (no regex): the Rust
/// ingestion path and the SQL backfill path must replace identically, and
/// SQLite's `REPLACE()` is literal — regex replacement would need two
/// implementations kept in lockstep for no real gain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleRewrite {
    pub from: String,
    pub to: String,
}

/// Optional action-specific configuration stored alongside a [`Rule`].
/// Currently used by `tag` (`tag_name`) and `webhook` (`webhook_id`); other
/// actions leave this `None`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleActionConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_id: Option<String>,
}

/// A user-defined filter rule. Ingestion-time actions apply the moment an
/// article lands; open-time actions take effect when a matching article is
/// opened in the reader (see [`RULE_ACTIONS`]).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    /// `None` applies the rule to every feed; otherwise scoped to one feed.
    pub feed_id: Option<i64>,
    /// The When-document: groups of [`RuleCondition`]s, ANDed within a group,
    /// ORed across groups — the rule fires when *every* condition of *any one*
    /// group matches. Legacy rules (v≤23) had no stored document; `row_to_rule`
    /// synthesises one from their `field`/`query` keyword columns.
    pub conditions: Vec<Vec<RuleCondition>>,
    /// What to do on a match: an ingestion-time action (`skip` | `read` |
    /// `star` | `rewrite` | `tag` | `notify` | `webhook`) or an open-time one
    /// (`translate` | `summarize` | `fulltext` | `open_original`).
    pub action: String,
    /// Literal from→to replacements applied when `action` is `rewrite`.
    pub rewrites: Vec<RuleRewrite>,
    pub position: i64,
    /// Optional UTC RFC3339 expiration timestamp (`None` = permanent).
    #[serde(default)]
    pub expires_at: Option<String>,
    /// Optional action-specific configuration (e.g. `tagName`, `webhookId`).
    #[serde(default)]
    pub action_config: Option<RuleActionConfig>,
}

/// The article fields a [`RuleCondition`] can test.
pub const RULE_FIELDS: &[&str] = &["title", "author", "content", "any", "url"];

/// The operators a [`RuleCondition`] can use. `contains` / `eq` /
/// `not_contains` / `not_eq` fold case (Unicode-aware, like ingestion's
/// `to_lowercase()`); `regex` matches the raw text — case-insensitivity is the
/// pattern's own `(?i)` flag, since lowercasing a pattern would rewrite
/// classes like `\D`.
pub const RULE_OPERATORS: &[&str] = &["contains", "not_contains", "eq", "not_eq", "regex"];

/// What a rule can do when it fires. Two timing classes: the ingestion-time
/// actions (`skip` drops the article, `read` / `star` pre-set its flags,
/// `rewrite` replaces text) apply once, as the article lands; the open-time
/// actions (`translate` / `summarize` / `fulltext` / `open_original`) are
/// reader behaviours that take effect when a matching article is opened —
/// see [`RULE_OPEN_ACTIONS`]. Open-time actions need no backfill: evaluating
/// the stored rules against the row at open time (SQL side:
/// `rule_match_where`) covers existing articles automatically, and nothing is
/// spent (network / LLM calls) until the reader actually opens the article.
pub const RULE_ACTIONS: &[&str] = &[
    "skip",
    "read",
    "star",
    "rewrite",
    "tag",
    "notify",
    "webhook",
    "translate",
    "summarize",
    "fulltext",
    "open_original",
];

/// The open-time subset of [`RULE_ACTIONS`]: the actions
/// `db::rule_actions_for_article` collects when the reader opens an article.
/// Ingestion-time actions are not listed here — by the time a row exists they
/// have already acted (or dropped it), so there is nothing left to re-derive.
pub const RULE_OPEN_ACTIONS: &[&str] = &["translate", "summarize", "fulltext", "open_original"];

impl RuleCondition {
    /// True when the condition is well-formed enough to save: a known field
    /// and operator, a non-empty value (an empty needle would either match
    /// everything — `contains` — or be meaningless), and, for `regex`, a
    /// pattern that compiles.
    pub fn is_valid(&self) -> bool {
        if !RULE_FIELDS.contains(&self.field.as_str())
            || !RULE_OPERATORS.contains(&self.operator.as_str())
            || self.value.trim().is_empty()
        {
            return false;
        }
        if self.operator == "regex" {
            return RuleCondition::compile(&self.value).is_some();
        }
        true
    }

    /// Compile `pattern`, memoised — the same patterns are re-tested for every
    /// incoming article, and the SQL `regexp()` helper shares this cache so
    /// both sides of the match see identical semantics.
    pub fn compile(pattern: &str) -> Option<regex::Regex> {
        use std::collections::HashMap;
        use std::sync::{LazyLock, Mutex};
        static CACHE: LazyLock<Mutex<HashMap<String, Option<regex::Regex>>>> =
            LazyLock::new(|| Mutex::new(HashMap::new()));
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        // The cache is keyed by raw pattern; rules carry a handful at most.
        // Preview typing can flood it with one-off patterns, so the cache is
        // capped — the cap is generous (1024) because a clear costs one
        // recompile per live rule pattern, and entries are tiny.
        if cache.len() > 1024 {
            cache.clear();
        }
        cache
            .entry(pattern.to_string())
            .or_insert_with(|| regex::Regex::new(pattern).ok())
            .clone()
    }
}

impl RuleRewrite {
    /// True when the replacement is saveable: a non-empty `from` (an empty
    /// needle would rewrite every character boundary).
    pub fn is_valid(&self) -> bool {
        !self.from.trim().is_empty()
    }
}

/// Validate a draft rule's When-document. Returns the first problem found as a
/// stable error code the frontend localises.
pub fn validate_conditions(conditions: &[Vec<RuleCondition>]) -> Result<(), &'static str> {
    // At least one condition somewhere, and no group left empty: an empty
    // group is vacuously true to `all()`, so `[[valid], []]` would otherwise
    // match *everything* at ingestion while the SQL side (which skips empty
    // groups) previews a far smaller set.
    if conditions.iter().any(|g| g.is_empty()) || conditions.is_empty() {
        return Err("emptyRuleCondition");
    }
    if conditions.len() > 32 || conditions.iter().any(|g| g.len() > 32) {
        return Err("tooManyRuleConditions");
    }
    for group in conditions {
        for c in group {
            if !c.is_valid() {
                return Err("badRuleCondition");
            }
        }
    }
    Ok(())
}

/// Validate a draft rule's full Then-parts (action, rewrites, action config,
/// and optional expiration timestamp) on top of its When-document. Open-time
/// actions carry no Then-extras — their effect lives in the action name
/// itself, resolved against the reader at open time.
pub fn validate_rule_parts(
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
    action_config: Option<&RuleActionConfig>,
    expires_at: Option<&str>,
) -> Result<(), &'static str> {
    validate_conditions(conditions)?;
    if !RULE_ACTIONS.contains(&action) {
        return Err("badRuleAction");
    }
    if action == "rewrite" && rewrites.is_empty() {
        return Err("needRuleRewrite");
    }
    if rewrites.len() > 32 {
        return Err("tooManyRuleRewrites");
    }
    if rewrites.iter().any(|r| !r.is_valid()) {
        return Err("emptyRuleRewrite");
    }
    if action == "tag" {
        let has_tag = action_config
            .and_then(|c| c.tag_name.as_deref())
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_tag {
            return Err("needRuleTag");
        }
    }
    if action == "webhook" {
        let has_webhook = action_config
            .and_then(|c| c.webhook_id.as_deref())
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_webhook {
            return Err("needRuleWebhook");
        }
    }
    if let Some(ts) = expires_at {
        if chrono::DateTime::parse_from_rfc3339(ts).is_err() {
            return Err("badRuleExpiration");
        }
    }
    Ok(())
}

/// Normalize optional action configuration so only the fields relevant to
/// `action` are stored (trimmed); irrelevant actions clear it to `None`.
pub fn normalize_rule_action_config(
    action: &str,
    action_config: Option<RuleActionConfig>,
) -> Option<RuleActionConfig> {
    let cfg = action_config?;
    match action {
        "tag" => cfg
            .tag_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|tag_name| RuleActionConfig {
                tag_name: Some(tag_name),
                webhook_id: None,
            }),
        "webhook" => cfg
            .webhook_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|webhook_id| RuleActionConfig {
                tag_name: None,
                webhook_id: Some(webhook_id),
            }),
        _ => None,
    }
}

/// A row in the article list pane. Keeps the payload small (no full HTML body).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleSummary {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub source_type: String,
    pub title: String,
    pub author: Option<String>,
    pub snippet: Option<String>,
    pub image_url: Option<String>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub read_later: bool,
    /// `"standard"` or `"ai_merged"`.
    pub article_kind: String,
    /// Number of source articles merged into this item (0 for standard articles).
    pub merged_source_count: i64,
    /// AI triage metadata, or `None` when the article has not been triaged.
    #[serde(default)]
    pub triage: Option<ArticleTriageMeta>,
    /// Optional podcast episode duration in seconds (`<itunes:duration>`).
    #[serde(default)]
    pub duration_secs: Option<i64>,
    /// Native RSS `<comments>` or Atom `<link rel="replies">` discussion URL.
    #[serde(default)]
    pub comments_url: Option<String>,
    /// Estimated reading time in minutes (mixed CJK/Latin plain-text estimate).
    #[serde(default)]
    pub reading_time_mins: Option<i64>,
}

/// One original article folded into an AI-merged digest, in list order.
/// `article_id` is `None` when the original was later deleted or
/// unsubscribed — the snapshot fields below then degrade the reader's
/// citation link to an external `url` open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedSourceRef {
    pub position: i64,
    /// `None` if the original article was later deleted or unsubscribed.
    pub article_id: Option<i64>,
    pub title: String,
    pub feed_title: String,
    pub url: Option<String>,
    pub published_at: Option<String>,
}

/// The full article shown in the reading pane.
/// One translated content block aligned to a deterministic source block key
/// (`b0`, `b1`, … for standard articles; `t0`, `t1`, … for tweet card bodies).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatedBlock {
    pub key: String,
    pub html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleDetail {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub source_type: String,
    pub title: String,
    pub author: Option<String>,
    pub url: Option<String>,
    /// Sanitized HTML from the feed itself.
    pub content_html: Option<String>,
    /// Sanitized HTML from full-text extraction (dom_smoothie), if performed.
    pub extracted_html: Option<String>,
    pub image_url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub read_later: bool,
    pub ai_summary: Option<String>,
    /// Cached translated body HTML, if a translation has been generated.
    pub translated_html: Option<String>,
    /// The target language code the cached translation was produced for.
    pub translated_lang: Option<String>,
    /// Cached translated title, produced by the same translation run as
    /// `translated_html`. `None` on rows cached before title translation —
    /// the reader then keeps the original title.
    pub translated_title: Option<String>,
    /// Cached block-keyed translation pairs for `translated_lang`, enabling
    /// block-aligned bilingual display. Empty on legacy rows cached before
    /// block alignment.
    #[serde(default)]
    pub translated_blocks: Vec<TranslatedBlock>,
    pub enclosures: Vec<Enclosure>,
    /// Tags currently attached to this article.
    pub tags: Vec<Tag>,
    /// `"standard"` or `"ai_merged"`.
    pub article_kind: String,
    /// Non-empty when `article_kind == "ai_merged"`.
    pub merged_sources: Vec<MergedSourceRef>,
    /// AI triage metadata, or `None` when the article has not been triaged.
    #[serde(default)]
    pub triage: Option<ArticleTriageMeta>,
    /// Optional podcast episode duration in seconds (`<itunes:duration>`).
    #[serde(default)]
    pub duration_secs: Option<i64>,
    /// Optional Podcasting 2.0 `<podcast:transcript>` URL.
    #[serde(default)]
    pub transcript_url: Option<String>,
    /// Optional MIME type declared on `<podcast:transcript>`.
    #[serde(default)]
    pub transcript_type: Option<String>,
    /// Cached AI-generated Episode Guide (导读) Markdown for podcast episodes.
    #[serde(default)]
    pub podcast_guide: Option<String>,
    /// Cached AI-generated Intensive / Deep Read (精读) Markdown for podcast episodes.
    #[serde(default)]
    pub podcast_deep_read: Option<String>,
    /// Optional Podcasting 2.0 `<podcast:chapters>` external JSON URL.
    #[serde(default)]
    pub chapters_url: Option<String>,
    /// Cached canonical JSON array of `PodcastChapter` (from `<psc:chapters>` or fetched `<podcast:chapters>`).
    #[serde(default)]
    pub chapters_json: Option<String>,
    /// Native RSS `<comments>` or Atom `<link rel="replies">` discussion URL.
    #[serde(default)]
    pub comments_url: Option<String>,
}

/// Persisted cross-device podcast playback position for an episode.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackPosition {
    pub article_id: i64,
    pub position_secs: f64,
    pub duration_secs: Option<f64>,
    /// Unix epoch milliseconds of the last position update (latest wins).
    pub updated_at: i64,
}

/// One podcast returned by the iTunes Search API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastSearchResult {
    pub title: String,
    pub author: Option<String>,
    pub artwork_url: Option<String>,
    pub feed_url: String,
    pub genre: Option<String>,
    pub description: Option<String>,
    pub track_count: Option<i64>,
}

/// A single structured podcast chapter (Podcasting 2.0 JSON or Podlove Simple Chapters).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastChapter {
    pub start_sec: f64,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub img: Option<String>,
}

/// A cached offline podcast episode download record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastDownload {
    pub article_id: i64,
    pub url: String,
    pub file_path: String,
    pub mime_type: Option<String>,
    pub total_bytes: Option<i64>,
    pub downloaded_bytes: i64,
    /// `"downloading"` | `"completed"` | `"failed"` | `"cancelled"`
    pub status: String,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_accessed_at: String,
    pub completed_at: Option<String>,
}

/// Streaming progress event emitted during an offline podcast episode download.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastDownloadProgressEvent {
    pub article_id: i64,
    pub status: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub progress: f64,
    pub error: Option<String>,
}

/// A single timestamped cue in a podcast transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastTranscriptCue {
    pub start_sec: f64,
    pub end_sec: f64,
    pub speaker: Option<String>,
    pub text: String,
}

/// Result of fetching or loading a cached podcast transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastTranscriptResult {
    pub html: String,
    pub cues: Vec<PodcastTranscriptCue>,
}

/// A user highlight / annotation pinned to a span of an article's rendered
/// plain text (feature F7). `text_offset` plus `prefix` / `suffix` form a
/// resilient anchor: the offset is tried first, the context window second.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: i64,
    pub article_id: i64,
    /// The highlighted text itself.
    pub quote: String,
    /// A short window of text immediately before the quote (for re-anchoring).
    pub prefix: String,
    /// A short window of text immediately after the quote (for re-anchoring).
    pub suffix: String,
    /// Character offset of the quote within the article's plain-text render.
    pub text_offset: i64,
    /// Palette key resolved to a colour by the frontend.
    pub color: String,
    /// Optional user note; an empty string means no note.
    pub note: String,
    pub created_at: String,
    /// FSRS memory stability in days (None for unreviewed highlights).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stability: Option<f64>,
    /// FSRS item difficulty on [1.0, 10.0] (None for unreviewed highlights).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub difficulty: Option<f64>,
    /// Total number of completed FSRS reviews.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reps: Option<i64>,
    /// Number of times a reviewed highlight lapsed (`Again`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lapses: Option<i64>,
    /// FSRS lifecycle state (`new`, `learning`, `review`, `relearning`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// RFC 3339 timestamp of the most recent review.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reviewed_at: Option<String>,
    /// RFC 3339 timestamp when the highlight is next due for review (`None` = immediately eligible).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<String>,
    /// When true, excluded from the daily FSRS review queue and resurfacing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_suspended: Option<bool>,
}

/// A highlight joined with its parent article and feed metadata for the
/// global Highlights library view.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightWithArticle {
    #[serde(flatten)]
    pub highlight: Highlight,
    pub article_title: String,
    pub article_url: Option<String>,
    pub feed_id: i64,
    pub feed_title: String,
    pub published_at: Option<String>,
}

/// Filters for the article list. Mirrors the sidebar selection in the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum ArticleQuery {
    All,
    Unread,
    Starred,
    ReadLater,
    Feed(i64),
    Folder(i64),
    Tag(i64),
    /// One topic swimlane's matched articles (materialized in `topic_articles`).
    Topic(i64),
    /// Every AI-merged digest, wherever it lives (the sidebar's "AI Dedup"
    /// view). Read/unread state comes from the rows themselves, so the list's
    /// unread filter and the read dots work unchanged.
    AiDedup,
    /// A user-defined composable query DSL smart view (`saved_views.id`).
    SavedView(i64),
}

/// A persisted composable-query smart view in the sidebar.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedView {
    pub id: i64,
    pub name: String,
    pub icon: String,
    pub query_text: String,
    pub search_mode: String,
    pub sort_order: i64,
    pub pinned: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Payload for creating or updating a saved view.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedViewInput {
    pub name: String,
    pub icon: Option<String>,
    pub query_text: String,
    pub search_mode: Option<String>,
    pub pinned: Option<bool>,
}

/// Result of validating a saved view query DSL string.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedViewValidation {
    pub valid: bool,
    pub error: Option<String>,
    pub suggestion: Option<String>,
    pub invalid_token: Option<String>,
    pub operator_count: usize,
    pub free_text_terms: usize,
}

/// Live preview counts and validation for a draft DSL query.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedViewPreview {
    pub validation: SavedViewValidation,
    pub total_count: i64,
    pub unread_count: i64,
}

/// Live match count for a single pinned saved view.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedViewCount {
    pub id: i64,
    pub total_count: i64,
    pub unread_count: i64,
}

/// Lifecycle state for an emerging candidate topic.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CandidateLifecycleState {
    Emerging,
    Continuing,
    Cooling,
}

impl CandidateLifecycleState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Emerging => "emerging",
            Self::Continuing => "continuing",
            Self::Cooling => "cooling",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "continuing" => Self::Continuing,
            "cooling" => Self::Cooling,
            _ => Self::Emerging,
        }
    }
}

/// Workflow status for a candidate topic.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CandidateTopicStatus {
    Observing,
    Promotable,
    Promoted,
    Dismissed,
}

impl CandidateTopicStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Observing => "observing",
            Self::Promotable => "promotable",
            Self::Promoted => "promoted",
            Self::Dismissed => "dismissed",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "promotable" => Self::Promotable,
            "promoted" => Self::Promoted,
            "dismissed" => Self::Dismissed,
            _ => Self::Observing,
        }
    }
}

/// Sample article headline attached to a candidate topic.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateSampleArticle {
    pub article_id: i64,
    pub title: String,
    pub feed_title: String,
    pub published_at: Option<String>,
}

/// A locally discovered candidate topic ready for inspection or promotion.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateTopic {
    pub id: i64,
    pub label: String,
    pub normalized_label: String,
    pub seed_tags: Vec<String>,
    pub hit_count: i64,
    pub consecutive_days: i64,
    pub feed_count: i64,
    pub state: CandidateLifecycleState,
    pub status: CandidateTopicStatus,
    pub first_seen_date: String,
    pub last_seen_date: String,
    pub sample_articles: Vec<CandidateSampleArticle>,
}

/// Response returned when listing candidate topics, including whether local
/// embeddings are active so the UI can show a quiet fallback hint when off.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateTopicsResponse {
    pub candidates: Vec<CandidateTopic>,
    pub embeddings_enabled: bool,
}

/// Summary returned after running a local trend discovery scan.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrendScanReport {
    pub scanned_articles: usize,
    pub clusters_found: usize,
    pub promotable_count: usize,
    pub embeddings_used: bool,
}

/// Direction relative to an anchor row in the current article list order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarkDirection {
    Above,
    Below,
}

/// Live progress for a refresh run, streamed to the frontend over an ipc::Channel.
//
// `rename_all_fields` is required in addition to `rename_all`: the latter only
// camelCases the variant names, not the fields inside struct variants — so
// without it `feed_id` / `new_articles` would reach the frontend snake-cased,
// mismatching the camelCase RefreshProgress type in src/types.ts.
#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "event",
    content = "data"
)]
pub enum RefreshProgress {
    Started {
        total: usize,
    },
    FeedDone {
        feed_id: i64,
        new_articles: usize,
        error: Option<String>,
    },
    Finished {
        new_articles: usize,
    },
}

/// A persisted global AI chat session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatSession {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
}

/// One persisted message in a global AI chat session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessageRow {
    pub id: i64,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub contexts_json: Option<String>,
    pub tools_json: Option<String>,
    pub created_at: String,
}

/// Compact article hit returned to the AI assistant's read-only retrieval tools.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolArticleHit {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub title: String,
    pub author: Option<String>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub snippet: String,
}

/// Highlight + parent article info returned to the AI assistant's highlight search tool.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolHighlightHit {
    pub id: i64,
    pub article_id: i64,
    pub article_title: String,
    pub feed_title: String,
    pub quote: String,
    pub note: String,
    pub created_at: String,
}

/// A persisted AI daily/periodic briefing generated from recent articles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiBriefing {
    pub id: i64,
    pub title: String,
    pub scope_label: String,
    pub days: i64,
    pub article_count: i64,
    pub content: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_date: Option<String>,
}

/// A recurring daily or weekly AI briefing schedule with backfill and outbound
/// delivery configuration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefingSchedule {
    pub id: i64,
    pub name: String,
    /// `"daily"` or `"weekly"`.
    pub cadence: String,
    /// Local time of day in `"HH:MM"` 24-hour format (e.g. `"07:30"`).
    pub time_of_day: String,
    /// `0` = Sunday .. `6` = Saturday (used when `cadence == "weekly"`).
    pub day_of_week: Option<i64>,
    /// `"all"`, `"unread"`, `"starred"`, `"folder"`, or `"feed"`.
    pub scope_kind: String,
    pub folder_id: Option<i64>,
    pub feed_id: Option<i64>,
    pub scope_label: String,
    /// Lookback window in days (`1`, `3`, `7`, clamped `1..=30`).
    pub days: i64,
    pub enabled: bool,
    /// Missed-day backfill window in days (`0..=7`).
    pub backfill_days: i64,
    /// Whether missed slots within `backfill_days` catch up automatically on wake.
    pub auto_backfill: bool,
    /// Custom webhook IDs from the `integrations` setting to deliver to after save.
    pub webhook_ids: Vec<String>,
    /// Comma-separated recipient email addresses (uses configured SMTP settings).
    pub email_to: String,
    pub last_run_at: Option<String>,
    pub last_run_date: Option<String>,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Payload for creating or updating a [`BriefingSchedule`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingScheduleInput {
    pub name: String,
    pub cadence: String,
    pub time_of_day: String,
    pub day_of_week: Option<i64>,
    pub scope_kind: String,
    pub folder_id: Option<i64>,
    pub feed_id: Option<i64>,
    pub scope_label: String,
    pub days: i64,
    pub enabled: bool,
    pub backfill_days: i64,
    pub auto_backfill: bool,
    #[serde(default)]
    pub webhook_ids: Vec<String>,
    #[serde(default)]
    pub email_to: String,
}

/// Outcome of delivering one generated briefing to a single webhook or email target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefingDeliveryLog {
    /// `"webhook"` or `"email"`.
    pub channel: String,
    pub target_id: String,
    pub target_label: String,
    /// `"ok"` or `"error"`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub delivered_at: String,
}

/// Per-date execution record for a scheduled or backfill briefing run.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefingRun {
    pub id: i64,
    pub schedule_id: i64,
    pub schedule_name: String,
    /// Local calendar date `"YYYY-MM-DD"` that this run satisfies.
    pub scheduled_date: String,
    /// `"scheduled"`, `"backfill"`, or `"manual_retry"`.
    pub trigger_kind: String,
    /// `"running"`, `"succeeded"`, `"failed"`, or `"skipped_empty"`.
    pub status: String,
    pub briefing_id: Option<i64>,
    pub error_message: Option<String>,
    pub delivery_logs: Vec<BriefingDeliveryLog>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

/// A missed scheduled briefing date within a schedule's backfill window.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefingGap {
    pub schedule_id: i64,
    pub schedule_name: String,
    pub scheduled_date: String,
    pub scope_label: String,
    pub days: i64,
}

/// User-configured SMTP relay settings for outbound briefing email delivery.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BriefingSmtpConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_smtp_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub from: String,
    /// Implicit TLS (e.g. port 465).
    #[serde(default)]
    pub use_tls: bool,
    /// Upgrade plain TCP via STARTTLS (e.g. port 587).
    #[serde(default = "default_smtp_starttls")]
    pub starttls: bool,
}

fn default_smtp_port() -> u16 {
    587
}

fn default_smtp_starttls() -> bool {
    true
}

/// Live progress events streamed to the frontend over an `ipc::Channel`
/// during an AI deduplication run.
//
// `rename_all_fields` is required in addition to `rename_all`: the latter only
// camelCases the variant names, not the fields inside struct variants (see
// `RefreshProgress` above for the same trap). `index` in `ClusterStarted` /
// `ClusterMerged` / `ClusterFailed` is strictly **1-based (`1..=total`)** so
// UI strings (`{{current}}/{{total}}`) match directly without off-by-one
// conversion.
#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type",
    content = "data"
)]
pub enum DedupEvent {
    Scanning {
        run_id: String,
        candidate_count: usize,
    },
    ClustersFound {
        run_id: String,
        cluster_count: usize,
        total_sources: usize,
    },
    ClusterStarted {
        run_id: String,
        index: usize,
        total: usize,
        topic: String,
    },
    ClusterMerged {
        run_id: String,
        index: usize,
        total: usize,
        merged_article_id: i64,
        title: String,
        source_article_ids: Vec<i64>,
    },
    ClusterFailed {
        run_id: String,
        index: usize,
        total: usize,
        topic: String,
        error: String,
    },
    Done {
        run_id: String,
        candidate_count: usize,
        merged_count: usize,
        source_count: usize,
        failed_count: usize,
        cancelled: bool,
        first_merged_article_id: Option<i64>,
    },
}

/// What an undo (single merge or a whole dedup run) restored, so the caller
/// can reselect a restored original and toast the count.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoDedupResult {
    pub removed_merged_count: usize,
    pub restored_article_ids: Vec<i64>,
}

/// Bulk cleanup mode for AI-deduped digest articles (`article_kind = 'ai_merged'`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DedupCleanupMode {
    /// Delete read AI-merged digests (starred, read-later, highlighted, and pinned
    /// topic-milestone digests are preserved).
    Read,
    /// Delete AI-merged digests older than the configured retention window
    /// (starred, read-later, highlighted, and pinned topic-milestone digests are
    /// preserved).
    Expired,
    /// Delete all unprotected AI-merged digests (starred, read-later, highlighted,
    /// and pinned topic-milestone digests are preserved).
    All,
}

/// Result of a bulk AI-merged digest cleanup pass, including the deleted article
/// IDs so the frontend can prune selection, back-stack, and active banner state.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedupCleanupResult {
    pub removed_count: usize,
    pub removed_article_ids: Vec<i64>,
}

/// Summary counts of AI-merged digest articles currently stored in the library.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedupDigestStats {
    pub total: i64,
    pub unread: i64,
    pub read: i64,
    pub protected: i64,
}

// ─────────────────────────── AI routing / budget ───────────────────────────

/// Which of the two configured model slots a task is routed to. `Fast` is the
/// optional cheap slot (summaries, translation, triage, dedup clustering);
/// `Strong` is the main slot that also backs every task when `Fast` is off or
/// incomplete.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTier {
    Fast,
    Strong,
}

impl AiTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Strong => "strong",
        }
    }

    /// Parse a stored tier string; anything unrecognised reads as `Strong` so a
    /// corrupted setting degrades to the safe main model rather than erroring.
    pub fn parse(s: &str) -> Self {
        match s {
            "fast" => Self::Fast,
            _ => Self::Strong,
        }
    }
}

/// Every AI capability, so routing and the usage ledger speak one vocabulary.
/// The variants beyond this PR's own features are reserved so later PRs reuse
/// the same identifiers without a schema change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTaskKind {
    Summary,
    Translate,
    Triage,
    DedupCluster,
    DedupMerge,
    Chat,
    Briefing,
    TopicSynthesize,
    CompileNote,
}

impl AiTaskKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Translate => "translate",
            Self::Triage => "triage",
            Self::DedupCluster => "dedup_cluster",
            Self::DedupMerge => "dedup_merge",
            Self::Chat => "chat",
            Self::Briefing => "briefing",
            Self::TopicSynthesize => "topic_synthesize",
            Self::CompileNote => "compile_note",
        }
    }

    /// The built-in routing table: cheap, high-volume work on `Fast`; the
    /// deep-reasoning, long-form work on `Strong`.
    pub fn default_tier(self) -> AiTier {
        match self {
            Self::Summary | Self::Translate | Self::Triage | Self::DedupCluster => AiTier::Fast,
            Self::DedupMerge
            | Self::Chat
            | Self::Briefing
            | Self::TopicSynthesize
            | Self::CompileNote => AiTier::Strong,
        }
    }
}

/// One locally installed Ollama model, as `/api/tags` reports it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelInfo {
    pub name: String,
    pub size_bytes: u64,
    pub parameter_size: Option<String>,
    pub family: Option<String>,
}

/// Per-task slice of the usage ledger (the AI settings panel's breakdown bars).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageByTask {
    pub task_kind: String,
    pub request_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub estimated_usd: f64,
    pub local_count: i64,
}

/// The month-to-date usage summary the ledger card renders.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageSummary {
    pub period_label: String,
    pub total_requests: i64,
    pub local_requests: i64,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub cloud_estimated_usd: f64,
    pub monthly_limit_usd: f64,
    pub warn_pct: u32,
    pub exceeded_policy: String,
    pub by_task: Vec<AiUsageByTask>,
}

/// The budget gate's verdict for one AI call, mirrored to the frontend over the
/// `ai:budget-status` event and rendered by `BudgetGuardBanner`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetStatus {
    /// `"ok" | "warning" | "exceeded_fallback" | "exceeded_blocked"`.
    pub state: String,
    pub used_usd: f64,
    pub limit_usd: f64,
    pub pct: f64,
    pub fallback_model: Option<String>,
}

impl BudgetStatus {
    /// A neutral "nothing to report" status for calls that never consulted the
    /// gate (local-only, or no limit configured).
    pub fn ok(used_usd: f64, limit_usd: f64) -> Self {
        let pct = if limit_usd > 0.0 {
            (used_usd / limit_usd * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        Self {
            state: "ok".to_string(),
            used_usd,
            limit_usd,
            pct,
            fallback_model: None,
        }
    }
}

/// One model slot as the settings panel exchanges it with the backend.
/// Deliberately NOT `Debug` — it carries the API key.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSlotConfig {
    pub provider: String,
    pub api_key: String,
    pub model: String,
    pub base_url: String,
}

/// The full routing/budget configuration exchanged by
/// `ai_get_routing_config` / `ai_save_routing_config`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRoutingConfigDto {
    pub strong: AiSlotConfig,
    pub fast_enabled: bool,
    pub fast: AiSlotConfig,
    /// Only the user's overrides; unlisted tasks use the default table.
    pub task_routes: std::collections::BTreeMap<String, String>,
    pub monthly_limit_usd: f64,
    pub warn_pct: u32,
    pub exceeded_policy: String,
}

// ─────────────────────────── AI triage (PR-03) ───────────────────────────

/// Which slice of the article list a view is showing, mirroring the frontend
/// filter pills. `All` folds `low` rows into the bottom review drawer; the
/// other three are explicit filters. Every starred / read-later / AI-dedup
/// view ignores the fold so it can never hide a saved article.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum TriageFilter {
    #[default]
    All,
    Pick,
    Untriaged,
    Low,
}

/// Per-article triage metadata, shared by the list and reader panes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleTriageMeta {
    /// "high" | "normal" | "low" | "rescued" | "failed"
    pub status: String,
    pub base_score: Option<f64>,
    pub interest_delta: f64,
    pub final_score: Option<f64>,
    pub ai_tags: Vec<String>,
    pub reason: String,
    pub user_rescued: bool,
}

/// One learned or manually edited interest tag and its weight.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterestSignal {
    pub tag_norm: String,
    pub tag_display: String,
    pub weight: f64,
    /// "learned" | "manual"
    pub source: String,
    pub hit_count: i64,
    pub updated_at: String,
}

/// Counts for the four filter pills, computed with the same visibility rules
/// the list query uses.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageCounts {
    pub all_visible: i64,
    pub pick: i64,
    pub untriaged: i64,
    pub low_review: i64,
    pub failed: i64,
}

/// Progress streamed over an ipc::Channel while a triage run is in flight.
#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type",
    content = "data"
)]
pub enum TriageProgressEvent {
    Started {
        run_id: String,
        total: usize,
    },
    BatchDone {
        run_id: String,
        done: usize,
        total: usize,
        high: usize,
        low: usize,
        failed: usize,
    },
    BudgetPaused {
        run_id: String,
        done: usize,
        remaining: usize,
    },
    Done {
        run_id: String,
        done: usize,
        high: usize,
        low: usize,
        failed: usize,
        cancelled: bool,
    },
}

/// One article's prompt-sized text, as the triage batch hands it to the model.
#[derive(Debug, Clone)]
pub struct TriageArticleInput {
    pub id: i64,
    pub feed_title: String,
    pub title: String,
    pub snippet: String,
}

// ────────────────────── topic swimlanes (PR-04) ──────────────────────

/// One progressive topic swimlane. `seed_tags` / `muted_tags` are normalized
/// lowercase strings (`triage::normalize_tag`) so they compare equal to
/// `article_ai_tags.tag_norm`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Topic {
    pub id: i64,
    pub name: String,
    pub description: String,
    pub color: String,
    pub seed_tags: Vec<String>,
    pub muted_tags: Vec<String>,
    pub threshold: f64,
    pub pinned: bool,
    pub position: i64,
    pub article_count: i64,
    pub unread_count: i64,
    pub milestone_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Create / update payload for a topic.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_topic_color")]
    pub color: String,
    #[serde(default)]
    pub seed_tags: Vec<String>,
    #[serde(default)]
    pub muted_tags: Vec<String>,
    #[serde(default = "default_topic_threshold")]
    pub threshold: f64,
    #[serde(default = "default_topic_pinned")]
    pub pinned: bool,
}

fn default_topic_color() -> String {
    "clay".into()
}
fn default_topic_threshold() -> f64 {
    // Keep in step with `topics::DEFAULT_THRESHOLD`; a payload that omits the
    // field must land on the calibrated default, not the old 0.60 floor.
    crate::topics::DEFAULT_THRESHOLD
}
fn default_topic_pinned() -> bool {
    true
}

/// One existing AI tag offered when picking a lane's seed tags, aggregated from
/// `article_ai_tags`. `co_occurring_count` is the number of articles that carry
/// this tag together with at least one already-picked tag.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSuggestion {
    pub tag_norm: String,
    pub tag_display: String,
    pub article_count: i64,
    /// Most recent article carrying the tag, `YYYY-MM-DDTHH:MM:SSZ` (UTC).
    pub last_used_at: String,
    pub co_occurring_count: i64,
}

/// One tag's contribution to a topic's recent matches.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHealthTag {
    pub tag_norm: String,
    pub tag_display: String,
    pub hit_count: i64,
    pub vector_only_count: i64,
    pub avg_score: f64,
    /// "seed" | "organic" | "suspect_noise"
    pub role: String,
    /// Too common in the window's titles/tags to be a reliable seed alone.
    pub broad: bool,
}

/// Top-15 tag health report for the "topic health check" dialog.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHealthReport {
    pub topic_id: i64,
    pub total_matches: i64,
    pub tag_matches: i64,
    pub vector_only_matches: i64,
    pub milestone_count: i64,
    pub has_vector_engine: bool,
    pub top_tags: Vec<TopicHealthTag>,
    pub muted_tags: Vec<String>,
}

/// A user-pinned timeline milestone. Never auto-inserted.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMilestone {
    pub id: i64,
    pub topic_id: i64,
    pub article_id: i64,
    pub note: String,
    pub pinned_at: String,
}

/// One matched article in a topic timeline, with its match explanation and any
/// pinned milestone.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicTimelineItem {
    pub article: ArticleSummary,
    pub match_score: f64,
    pub match_source: String,
    pub matched_tag: Option<String>,
    pub milestone: Option<TopicMilestone>,
}

/// A day bucket in a topic timeline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicTimelineDay {
    pub date: String,
    pub items: Vec<TopicTimelineItem>,
}

/// One AI tag on a matched article, flagged when it is a seed tag of the lane.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicEvidenceTag {
    pub tag_norm: String,
    pub tag_display: String,
    pub is_seed: bool,
}

/// One row of the topic detail list: the article plus why it matched and
/// whether a recent AI briefing already cited it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicArticleRow {
    pub article: ArticleSummary,
    pub match_score: f64,
    pub match_source: String,
    pub matched_tag: Option<String>,
    /// Seed tags first, then the article's other AI tags.
    pub evidence_tags: Vec<TopicEvidenceTag>,
    pub is_milestone: bool,
    pub in_briefing: bool,
}

/// Topic-wide composition shown in the detail header. Counted over every
/// match, independent of the active filters.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetailStats {
    pub total: i64,
    pub tag_matched: i64,
    pub vector_only: i64,
    pub weak: i64,
    pub unread: i64,
    pub milestones: i64,
    pub in_briefing: i64,
    pub not_in_briefing: i64,
}

/// One page of the topic detail list plus the unfiltered stats.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicArticlePage {
    pub items: Vec<TopicArticleRow>,
    pub stats: TopicDetailStats,
    /// Rows matching the active filters, before paging.
    pub total_filtered: i64,
}

/// Zero-write preview of how many recent articles a topic definition would
/// match. `sample_titles` is `(article_id, title, feed_title)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicPreviewResult {
    pub total_matches: usize,
    pub tag_matches: usize,
    pub vector_only_matches: usize,
    pub has_vector_engine: bool,
    pub sample_titles: Vec<(i64, String, String)>,
}

/// A topic an article belongs to, as shown as a chip in the reader.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMatch {
    pub topic_id: i64,
    pub topic_name: String,
    pub color: String,
    pub match_score: f64,
    pub match_source: String,
}

// ── Local Reading Analytics ──────────────────────────────────────────────

/// Input payload for recording one foreground reading or audio/TTS listening session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingSessionInput {
    pub article_id: i64,
    /// `"reading"`, `"audio"`, or `"tts"`.
    pub media_mode: String,
    pub duration_secs: i64,
    /// Optional ISO-8601 / SQLite UTC timestamp (`YYYY-MM-DD HH:MM:SS`).
    /// Defaults to SQLite `datetime('now')` when omitted.
    #[serde(default)]
    pub started_at: Option<String>,
    /// Local hour of day (`0..=23`) recorded by the client.
    pub local_hour: i32,
}

/// Duration breakdown grouped by `SourceType`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingMediaBreakdown {
    pub source_type: String,
    pub duration_secs: i64,
    pub session_count: i64,
}

/// Top feed / source ranked by total immersion duration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingSourceStat {
    pub feed_id: i64,
    pub feed_title: String,
    pub source_type: String,
    pub favicon_url: Option<String>,
    pub duration_secs: i64,
    pub session_count: i64,
}

/// One hour bucket (`0..=23`) of the 24-hour local reading rhythm clock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingHourlyBucket {
    pub hour: i32,
    pub duration_secs: i64,
}

/// Aggregated local reading & listening analytics for a time window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingAnalytics {
    /// Window in days (`7`, `30`, `90`), or `None` for all time.
    pub window_days: Option<i64>,
    pub total_duration_secs: i64,
    pub reading_duration_secs: i64,
    pub audio_duration_secs: i64,
    pub tts_duration_secs: i64,
    pub completed_count: i64,
    pub session_count: i64,
    pub media_breakdown: Vec<ReadingMediaBreakdown>,
    pub top_sources: Vec<ReadingSourceStat>,
    pub hourly_buckets: Vec<ReadingHourlyBucket>,
}

// ── Local Document Import & Web Clipping ─────────────────────────────────

/// Per-file outcome returned by `import_local_documents` and `reimport_local_document`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDocImportItem {
    pub path: String,
    pub title: Option<String>,
    pub article_id: Option<i64>,
    /// `"imported"`, `"updated"`, `"skipped"`, or `"error"`.
    pub status: String,
    pub error: Option<String>,
    pub is_scanned_pdf: bool,
}

/// Outcome returned by `clip_url`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipUrlResult {
    pub article_id: i64,
    pub title: String,
    pub url: String,
    pub already_existed: bool,
    pub is_fallback_bookmark: bool,
}
