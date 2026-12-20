//! Built-in X (Twitter) parser: turns a user profile URL into feed data by
//! talking to x.com's GraphQL API directly — the site offers no RSS.
//!
//! Requires the user's own session cookies (`auth_token` + `ct0`, configured
//! in Settings → Parsers): the public web Bearer plus those cookies drive the
//! same `UserByScreenName` / `UserTweets` GraphQL operations the x.com web
//! client calls. There is deliberately no unauthenticated fallback — the
//! logged-out profile HTML exposes only a handful of tweets and no reliable
//! media attribution, so the parser refuses to run without cookies.
//!
//! Engineering notes ported from battle-tested usage of the same API:
//! - `queryId`s rotate with every x.com release. Resolution order: cached
//!   values → re-extract from the `main.<hash>.js` bundle referenced by the
//!   logged-in home page → built-in fallbacks (a stale id fails with a 404
//!   that triggers re-extraction and one retry).
//! - x.com's edge WAF fingerprints TLS stacks. Rust's `reqwest` passes today
//!   (verified 2026-11: `GET x.com` 200, guest activation 200), but an API
//!   403 is reported as a distinct "blocked" error so users can route
//!   through the app's network proxy setting.
//! - The `rest_id` (numeric user id) is stable per handle and cached; the
//!   handle itself is *not* (renames happen), so the cache is a best-effort
//!   accelerator only.
//!
//! Phase 1 always fetches page 1 (the latest ~20 tweets). The timeline's
//! pagination cursor is parsed but discarded: the periodic-refresh model
//! re-pulls the newest page each cycle and dedupes by tweet id, which needs
//! no cursor.

use crate::db;
use crate::error::AppError;
use chrono::{DateTime, Utc};
use reqwest::{Client, StatusCode};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

/// Public web-client Bearer token. Public by design: it ships with the x.com
/// frontend to every visitor and carries no privileges; authenticating users
/// are identified by their cookies.
pub const X_BEARER_TOKEN: &str = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

/// Browser-like UA. x.com's API is pickier about this than most sites: the
/// generic papr feed UA works for HTML, but the GraphQL endpoint expects a
/// recognisable browser string.
pub const X_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

/// Tweets requested per UserTweets call (the web client's own page size).
pub const USER_TWEETS_PAGE_SIZE: i64 = 20;

/// Pause between per-handle fetches so a wall of X feeds never trips x.com's
/// per-account rate limits. Mirrors the throttle the reference implementation
/// settled on empirically.
pub const HANDLE_THROTTLE_MS: u64 = 500;

/// Coded errors the frontend localises under `error.<code>`. Coded errors
/// carry no detail payload, so each message must be self-contained.
pub const CODE_AUTH_REQUIRED: &str = "xAuthRequired";
pub const CODE_AUTH_INVALID: &str = "xAuthInvalid";
pub const CODE_ACCOUNT_UNAVAILABLE: &str = "xAccountUnavailable";
pub const CODE_BLOCKED: &str = "xBlocked";
pub const CODE_HANDLE_INVALID: &str = "xHandleInvalid";

/// Fallback GraphQL queryIds (verified 2026-09 / TweetDetail 2026-11). Only
/// used when the live bundle extraction fails; stale ids surface as a 404
/// that re-extracts.
const FALLBACK_USER_TWEETS_ID: &str = "OeFjWKHutsuyWXZGmLr02A";
const FALLBACK_USER_BY_SCREEN_NAME_ID: &str = "KybxDj9RrADIITXlGG8kpw";
const FALLBACK_TWEET_DETAIL_ID: &str = "R9IzzyzQBV87-DOWpcvDmw";

/// The `features` blob the web client sends with every UserTweets call. Its
/// exact contents must match what the frontend sends or the API rejects the
/// request, so it is kept as a verbatim object, serialised once.
static X_GRAPHQL_FEATURES: LazyLock<String> = LazyLock::new(|| {
    serde_json::json!({
        "rweb_tipjar_consumption_enabled": true,
        "responsive_web_graphql_exclude_directive_enabled": true,
        "verified_phone_label_enabled": false,
        "creator_subscriptions_tweet_preview_api_enabled": true,
        "responsive_web_graphql_timeline_navigation_enabled": true,
        "responsive_web_graphql_skip_user_profile_metadata_extensions_enabled": true,
        "communities_web_enable_tweet_community_results_fetch": true,
        "c9s_tweet_anatomy_moderator_badge_enabled": true,
        "articles_preview_enabled": true,
        "tweetypie_unmention_optimization_enabled": true,
        "responsive_web_edit_tweet_api_enabled": true,
        "graphql_is_translatable_rweb_tweet_is_translatable_enabled": true,
        "view_counts_everywhere_api_enabled": true,
        "longform_notetweets_consumption_enabled": true,
        "responsive_web_twitter_article_tweet_consumption_enabled": true,
        "tweet_awards_web_tipping_enabled": false,
        "creator_subscriptions_quote_tweet_preview_enabled": false,
        "freedom_of_speech_not_reach_fetch_enabled": true,
        "standardized_nudges_misinfo": true,
        "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
        "rweb_video_timestamps_enabled": true,
        "longform_notetweets_rich_text_read_enabled": true,
        "longform_notetweets_inline_media_enabled": true,
    })
    .to_string()
});

/// The `features` blob for `TweetDetail` calls (the rweb tweet-detail feature
/// set the web client sends — a superset of the timeline features including
/// `articles_preview_enabled`). Serialized once, like `X_GRAPHQL_FEATURES`.
static X_TWEET_DETAIL_FEATURES: LazyLock<String> = LazyLock::new(|| {
    serde_json::json!({
        "rweb_video_screen_enabled": true,
        "profile_label_improvements_pcf_label_in_post_enabled": true,
        "responsive_web_profile_redirect_enabled": true,
        "rweb_tipjar_consumption_enabled": true,
        "verified_phone_label_enabled": false,
        "creator_subscriptions_tweet_preview_api_enabled": true,
        "responsive_web_graphql_timeline_navigation_enabled": true,
        "responsive_web_graphql_skip_user_profile_image_extensions_enabled": true,
        "premium_content_api_read_enabled": true,
        "communities_web_enable_tweet_community_results_fetch": true,
        "c9s_tweet_anatomy_moderator_badge_enabled": true,
        "responsive_web_grok_analyze_button_fetch_trends_enabled": true,
        "responsive_web_grok_analyze_post_followups_enabled": true,
        "responsive_web_jetfuel_frame": true,
        "responsive_web_grok_share_attachment_enabled": true,
        "responsive_web_grok_annotations_enabled": true,
        "articles_preview_enabled": true,
        "responsive_web_edit_tweet_api_enabled": true,
        "graphql_is_translatable_rweb_tweet_is_translatable_enabled": true,
        "view_counts_everywhere_api_enabled": true,
        "longform_notetweets_consumption_enabled": true,
        "responsive_web_twitter_article_tweet_consumption_enabled": true,
        "content_disclosure_indicator_enabled": true,
        "content_disclosure_ai_generated_indicator_enabled": true,
        "responsive_web_grok_show_grok_translated_post": true,
        "responsive_web_grok_analysis_button_from_backend": true,
        "post_ctas_fetch_enabled": true,
        "freedom_of_speech_not_reach_fetch_enabled": true,
        "standardized_nudges_misinfo": true,
        "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
        "longform_notetweets_rich_text_read_enabled": true,
        "longform_notetweets_inline_media_enabled": true,
        "responsive_web_grok_image_annotation_enabled": true,
        "responsive_web_grok_imagine_annotation_enabled": true,
        "responsive_web_grok_community_note_auto_translation_is_enabled": true,
        "responsive_web_enhance_cards_enabled": true,
        "tweet_awards_web_tipping_enabled": false,
    })
    .to_string()
});

/* ── errors ──────────────────────────────────────────────────────────── */

/// Everything that can go wrong while fetching one X timeline. The variants
/// that map to a stable, localisable code expose it; everything else is
/// rendered verbatim by the caller.
#[derive(Debug, thiserror::Error)]
pub enum XError {
    /// GraphQL error codes 32/239/89/326 or an HTTP 401 — the cookies are
    /// wrong or expired.
    #[error("auth invalid")]
    Auth,
    /// The account is gone, restricted or unavailable (`UserUnavailable`).
    #[error("account unavailable: {0}")]
    Unavailable(String),
    /// HTTP 403 — edge WAF challenge, IP reputation or account restriction.
    #[error("blocked")]
    Blocked,
    /// Any other non-2xx upstream status.
    #[error("upstream status {0}")]
    Upstream(u16),
    /// Network-layer failure (including a redirect off the allow-list).
    #[error("transport: {0}")]
    Transport(String),
    /// A response whose shape we could not walk.
    #[error("parse: {0}")]
    Parse(String),
}

impl XError {
    /// The frontend i18n key for this failure, when one exists.
    pub fn code(&self) -> Option<&'static str> {
        match self {
            XError::Auth => Some(CODE_AUTH_INVALID),
            XError::Unavailable(_) => Some(CODE_ACCOUNT_UNAVAILABLE),
            XError::Blocked => Some(CODE_BLOCKED),
            XError::Upstream(_) | XError::Transport(_) | XError::Parse(_) => None,
        }
    }

    /// Convert into the shared `AppError`: coded errors keep their code (the
    /// frontend localises the whole sentence), the rest surface verbatim.
    pub fn into_app_error(self) -> AppError {
        match self.code() {
            Some(code) => AppError::code(code),
            None => AppError::other(self.to_string()),
        }
    }
}

impl From<reqwest::Error> for XError {
    fn from(e: reqwest::Error) -> Self {
        XError::Transport(e.to_string())
    }
}

impl From<XError> for AppError {
    fn from(e: XError) -> Self {
        e.into_app_error()
    }
}

pub type XResult<T> = Result<T, XError>;

/* ── URL / handle normalisation (pure) ───────────────────────────────── */

/// Path segments that are X pages, not user profiles — `x.com/home`,
/// `x.com/i/...`, `x.com/intent/...` and friends must never normalize to a
/// feed, however well-formed their names look.
const RESERVED_PATHS: &[&str] = &[
    "home",
    "explore",
    "notifications",
    "messages",
    "settings",
    "search",
    "i",
    "intent",
    "compose",
    "hashtag",
    "privacy",
    "tos",
    "login",
    "signup",
    "register",
    "welcome",
    "404",
];

/// True for a syntactically valid X handle: 1–15 ASCII letters, digits or
/// underscores (x.com's own rule).
pub fn is_valid_handle(handle: &str) -> bool {
    let len = handle.len();
    (1..=15).contains(&len)
        && handle
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Normalize the host of an X-related URL down to `x.com` / `twitter.com`,
/// tolerating the `www.` / `mobile.` prefixes (pure helper).
fn is_x_host(host: &str) -> bool {
    let host = host
        .strip_prefix("www.")
        .or_else(|| host.strip_prefix("mobile."))
        .unwrap_or(host);
    host == "x.com" || host == "twitter.com"
}

/// Recognize a pasted X profile URL and rewrite it to the canonical feed URL
/// `https://x.com/<handle>` (handle lowercased — x.com handles are
/// case-insensitive, and one account must yield exactly one feed row).
/// Returns `None` for anything that is not a single-segment profile path.
///
/// Pure and unit-tested; the caller decides what to do with the result.
pub fn normalize_x_url(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_lowercase();
    if !is_x_host(&host) {
        return None;
    }
    let segments: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() != 1 {
        return None;
    }
    let handle = segments[0].to_lowercase();
    if RESERVED_PATHS.contains(&handle.as_str()) || !is_valid_handle(&handle) {
        return None;
    }
    Some(format!("https://x.com/{handle}"))
}

/// Recover the handle from a stored X feed URL (`https://x.com/<handle>`).
/// The inverse of [`normalize_x_url`] restricted to canonical URLs — used by
/// the refresh leg, which only ever sees what the add flow persisted.
pub fn handle_from_feed_url(feed_url: &str) -> Option<String> {
    let url = Url::parse(feed_url).ok()?;
    let host = url.host_str()?.to_lowercase();
    if host != "x.com" {
        return None;
    }
    let segments: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    // Exactly one segment: `/jack/status/1` is a permalink, not a profile.
    if segments.len() != 1 {
        return None;
    }
    let handle = segments[0];
    (is_valid_handle(handle) && !RESERVED_PATHS.contains(&handle)).then(|| handle.to_lowercase())
}

/// Accept free-form handle input from the settings test field: a bare handle,
/// an `@handle`, or a full profile URL. Returns the lowercased handle.
pub fn sanitize_handle_input(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if let Some(stripped) = trimmed.strip_prefix('@') {
        let handle = stripped.trim().to_lowercase();
        return is_valid_handle(&handle).then_some(handle);
    }
    if trimmed.contains('.') || trimmed.contains('/') {
        // Looks like a URL — let the normalizer find the handle in it.
        let with_scheme = crate::ingestion::discovery::normalize_query_url(trimmed);
        if let Ok(url) = Url::parse(&with_scheme) {
            return normalize_x_url(&url).and_then(|u| handle_from_feed_url(&u));
        }
    }
    let handle = trimmed.to_lowercase();
    is_valid_handle(&handle).then_some(handle)
}

/* ── GraphQL request builders (pure) ─────────────────────────────────── */

/// Cached GraphQL queryIds, persisted in the `parser.x.state` setting.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QueryIds {
    pub user_tweets: Option<String>,
    pub user_by_screen_name: Option<String>,
    /// `TweetDetail` — the per-tweet round-trip that carries X Articles'
    /// rich content state (the timeline payload ships only the title).
    pub tweet_detail: Option<String>,
}

/// Per followed handle: which article tweets already carry their full body,
/// and where the next enrichment pass starts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HandleEnrichment {
    /// Tweet ids whose timeline card was upgraded with the full article body
    /// (`TweetDetail`).
    pub done: BTreeSet<String>,
    /// The rotation offset for the next enrichment pass. Persistently failing
    /// article tweets stay candidates forever (transport failures are never
    /// marked); without rotation they would consume the per-page budget every
    /// cycle and starve the articles behind them. The offset walks forward by
    /// the number of candidates examined each pass, so the tail gets its turn.
    pub next_start: u32,
}

/// Parser runtime state persisted across refreshes under `parser.x.state`:
/// queryIds (rotated per x.com release), the handle → rest_id map (the
/// UserByScreenName round-trip is one request per new subscription only),
/// and the per-handle article enrichment state.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct XState {
    pub query_ids: QueryIds,
    pub user_ids: BTreeMap<String, String>,
    /// Per followed handle: tweet ids whose timeline card was upgraded with
    /// the full article body (`TweetDetail`), plus the rotation offset.
    /// Scoped per handle because one `XState` is shared across every X feed
    /// in a refresh run — a flat set pruned to "the current page" would have
    /// each feed's fetch erase the other feeds' marks. Each handle's entry is
    /// pruned to the ids of its own current timeline page on each fetch, so
    /// the blob stays tiny. A state blob from an older shape fails to
    /// deserialize and degrades to a fresh state (the marks are accelerators;
    /// the stored bodies survive in the article rows).
    pub enriched_articles: BTreeMap<String, HandleEnrichment>,
}

impl XState {
    /// The set of article tweet ids already enriched for `handle` (empty when
    /// the handle has none yet).
    pub fn enriched_for(&self, handle: &str) -> BTreeSet<String> {
        self.enriched_articles
            .get(handle)
            .map(|e| e.done.clone())
            .unwrap_or_default()
    }

    /// Mark `tweet_id` as enriched for `handle`.
    pub fn mark_enriched(&mut self, handle: &str, tweet_id: &str) {
        self.enriched_articles
            .entry(handle.to_string())
            .or_default()
            .done
            .insert(tweet_id.to_string());
    }

    /// Clear any previous enrichment marks and rotation for `handle`
    /// (e.g. when subscribing to a handle anew, so stale marks from a
    /// previously deleted subscription cannot cause newly ingested articles
    /// to skip full-text enrichment).
    pub fn clear_enrichment(&mut self, handle: &str) {
        self.enriched_articles.remove(handle);
    }

    /// Remove the enriched mark for `tweet_id` under `handle` (e.g. if the
    /// article write/refresh failed so the next cycle can retry).
    pub fn unmark_enriched(&mut self, handle: &str, tweet_id: &str) {
        if let Some(entry) = self.enriched_articles.get_mut(handle) {
            entry.done.remove(tweet_id);
        }
    }

    /// Prune `handle`'s enriched set down to `page_ids`: a tweet no longer on
    /// the page never re-renders (the refresh leg only rewrites rows it just
    /// re-fetched), so keeping its id would only grow the blob. The rotation
    /// offset survives while the page still carries pending article
    /// candidates (`pending_candidates`) — dropping the entry together with
    /// the offset would reset the rotation and re-starve the articles behind
    /// persistently failing ones.
    pub fn prune_enriched_to_page(
        &mut self,
        handle: &str,
        page_ids: &[&str],
        pending_candidates: bool,
    ) {
        if let Some(entry) = self.enriched_articles.get_mut(handle) {
            entry.done.retain(|id| page_ids.contains(&id.as_str()));
            if entry.done.is_empty() && !pending_candidates {
                // Nothing left to remember — no article candidates on the
                // page means no rotation to preserve.
                self.enriched_articles.remove(handle);
            }
        }
    }

    /// The rotation offset the next enrichment pass starts at; the caller
    /// wraps it into the candidate list length.
    pub fn next_enrich_start(&self, handle: &str) -> u32 {
        self.enriched_articles
            .get(handle)
            .map(|e| e.next_start)
            .unwrap_or(0)
    }

    /// Advance the rotation offset by the number of candidates examined this
    /// pass.
    pub fn advance_enrich_start(&mut self, handle: &str, examined: u32) {
        let current = self.enriched_articles.get(handle).map(|e| e.next_start);
        self.enriched_articles
            .entry(handle.to_string())
            .or_default()
            .next_start = current.unwrap_or(0).saturating_add(examined);
    }
}

impl XState {
    const SETTING_KEY: &'static str = "parser.x.state";

    /// Load persisted state. A missing or malformed blob degrades to a fresh
    /// state — the caches are accelerators, never correctness-critical.
    pub fn load(conn: &Connection) -> XState {
        db::get_setting(conn, Self::SETTING_KEY)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    /// Persist the state back. Failures are swallowed: a lost cache costs one
    /// extra request on the next refresh, never data.
    pub fn save(&self, conn: &Connection) {
        if let Ok(json) = serde_json::to_string(self) {
            let _ = db::set_setting(conn, Self::SETTING_KEY, &json);
        }
    }
}

/// `UserByScreenName` request URL (handle → rest_id resolution).
pub fn build_user_by_screen_name_url(handle: &str, query_id: &str) -> String {
    let variables = serde_json::json!({ "screen_name": handle, "withGrokTranslatedBio": false });
    format!(
        "https://x.com/i/api/graphql/{query_id}/UserByScreenName?variables={}",
        encode_query_value(&variables.to_string())
    )
}

/// `UserTweets` request URL — always page 1 (latest page, no cursor).
pub fn build_user_tweets_url(user_id: &str, query_id: &str) -> String {
    let variables = serde_json::json!({
        "userId": user_id,
        "count": USER_TWEETS_PAGE_SIZE,
        "includePromotedContent": false,
        "withQuickPromoteEligibilityTweetFields": false,
        "withVoice": false,
    });
    format!(
        "https://x.com/i/api/graphql/{query_id}/UserTweets?variables={}&features={}",
        encode_query_value(&variables.to_string()),
        encode_query_value(&X_GRAPHQL_FEATURES),
    )
}

/// `TweetDetail` request URL for one tweet. The `withArticleRichContentState`
/// field toggle is what makes the response carry the article's rich content
/// state (DraftJS blocks) — without it only the title ships.
pub fn build_tweet_detail_url(tweet_id: &str, query_id: &str) -> String {
    let variables = serde_json::json!({
        "focalTweetId": tweet_id,
        "with_rux_injections": false,
        "rankingMode": "Relevance",
        "includePromotedContent": false,
        "withCommunity": false,
        "withQuickPromoteEligibilityTweetFields": false,
        "withBirdwatchNotes": true,
        "withVoice": false,
    });
    let field_toggles = serde_json::json!({
        "withArticleRichContentState": true,
        "withArticlePlainText": false,
        "withGrokAnalyze": false,
        "withDisallowedReplyControls": false,
    });
    format!(
        "https://x.com/i/api/graphql/{query_id}/TweetDetail?variables={}&features={}&fieldToggles={}",
        encode_query_value(&variables.to_string()),
        encode_query_value(&X_TWEET_DETAIL_FEATURES),
        encode_query_value(&field_toggles.to_string()),
    )
}

/// Percent-encode a query-string value (RFC 3986 unreserved set passes).
fn encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/* ── parsed shapes ───────────────────────────────────────────────────── */

/// The user resolved via `UserByScreenName`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XUserProfile {
    pub rest_id: String,
    /// Display name from the user profile (empty when the payload omitted it).
    pub display_name: String,
    pub bio: Option<String>,
    /// Avatar URL (the ~48px `_normal` variant — plenty for a favicon).
    pub avatar: Option<String>,
}

/// One tweet mapped for ingestion. `content_html` is already escaped and
/// entity-resolved (t.co short links → real anchors, media appended);
/// `text` is its plain-text form for summaries and full-text search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XTweet {
    /// Tweet snowflake id — the stable dedup key (`articles.guid`).
    pub id: String,
    /// The followed account whose timeline this came from.
    pub handle: String,
    /// Display name of the account that *posted* this entry (the retweeter for
    /// a retweet). `None` when the payload omitted it — the card then falls
    /// back to the handle.
    pub author_name: Option<String>,
    /// The ready-to-render card (head + body + any nested quote).
    pub content_html: String,
    /// Plain text of the *content*: the original's text for a retweet, so
    /// list snippets read as the tweet rather than "RT @…".
    pub text: String,
    /// Permalink `https://x.com/<handle>/status/<id>`.
    pub url: String,
    pub published_at: Option<String>,
    /// First photo's CDN URL — the article-list thumbnail.
    pub image_url: Option<String>,
    /// Best-quality mp4 variant, when the tweet carries a video/GIF.
    pub video_url: Option<String>,
    /// Set when this entry is a retweet: the original tweet it forwards.
    pub retweeted: Option<XNestedTweet>,
    /// Set when this tweet quotes another: that quoted tweet.
    pub quoted: Option<XNestedTweet>,
    /// Set when this tweet publishes an X Article — either the payload ships
    /// the `article` object (older shape, title inline) or its only content is
    /// a link to `x.com/i/article/<id>` (newer shape, no article object at
    /// all). Flagging drives the `TweetDetail` enrichment pass that fetches
    /// the full article body.
    pub is_article: bool,
}

/// A tweet embedded inside another one — the retweet target or the quoted
/// tweet. Carries its own author so a card can say exactly whose tweet it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XNestedTweet {
    pub id: String,
    /// Original author's screen name; `None` when the payload omitted it (the
    /// permalink then falls back to the `/i/status/<id>` form, which resolves
    /// without one).
    pub handle: Option<String>,
    pub author_name: Option<String>,
    pub content_html: String,
    pub text: String,
    pub url: String,
    pub published_at: Option<String>,
    pub image_url: Option<String>,
    pub video_url: Option<String>,
}

/// One user's timeline page: profile metadata plus the newest tweets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XUserPage {
    pub profile: XUserProfile,
    pub tweets: Vec<XTweet>,
}

/* ── dates ───────────────────────────────────────────────────────────── */

/// Twitter epoch: tweet snowflakes encode milliseconds since 2010-11-04.
const TWITTER_EPOCH_MS: i64 = 1_288_834_974_657;

/// Snowflake tweet id → RFC 3339 timestamp (the fallback when a tweet ships
/// no `created_at`, e.g. inside some promoted/reference shapes).
pub fn tweet_snowflake_to_rfc3339(tweet_id: &str) -> Option<String> {
    let id: i64 = tweet_id.parse().ok()?;
    if id <= 0 {
        return None;
    }
    let ms = (id >> 22) + TWITTER_EPOCH_MS;
    DateTime::from_timestamp_millis(ms).map(|t| t.to_rfc3339())
}

/// X's `created_at` format (`Sun Sep 13 06:17:25 +0000 2026`) → RFC 3339.
pub fn tweet_created_at_to_rfc3339(value: &str) -> Option<String> {
    DateTime::parse_from_str(value, "%a %b %d %H:%M:%S %z %Y")
        .ok()
        .map(|t| t.to_rfc3339())
}

/* ── tweet text / HTML rendering (pure) ──────────────────────────────── */

fn escape_html_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// A text-range entity in `full_text`. `href: Some(..)` renders an anchor
/// over the range; `None` drops the range (media t.co placeholders vanish
/// from the text — the media itself renders below).
struct TextEntity {
    start: usize,
    end: usize,
    href: Option<String>,
}

/// Convert Unicode code-point (char) offsets (X's `entities[].indices`
/// contract) to byte offsets. An offset at/past the text's end maps to the
/// text end (the terminal entry).
fn char_boundaries(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::with_capacity(text.len() + 1);
    for (chars, (byte_idx, _)) in text.char_indices().enumerate() {
        out.push((chars, byte_idx));
    }
    out.push((text.chars().count(), text.len()));
    out
}

fn char_to_byte(boundaries: &[(usize, usize)], offset: usize) -> Option<usize> {
    boundaries
        .iter()
        .rev()
        .find(|(c, _)| *c <= offset)
        .map(|(_, b)| *b)
}

fn byte_to_char(boundaries: &[(usize, usize)], byte: usize) -> Option<usize> {
    boundaries
        .iter()
        .find(|(_, b)| *b == byte)
        .map(|(c, _)| *c)
}

/// Convert UTF-16 code-unit offsets (DraftJS `content_state` `entityRanges` /
/// `inlineStyleRanges` contract) to byte offsets.
fn utf16_boundaries(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::with_capacity(text.len() + 1);
    let mut utf16 = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        out.push((utf16, byte_idx));
        utf16 += ch.len_utf16();
    }
    out.push((utf16, text.len()));
    out
}

fn utf16_to_byte(boundaries: &[(usize, usize)], offset: usize) -> Option<usize> {
    boundaries
        .iter()
        .rev()
        .find(|(u, _)| *u <= offset)
        .map(|(_, b)| *b)
}

/// Split `full_text` on `entities` (sorted by start, Unicode code-point indices)
/// into segments. `render` turns each entity into its replacement fragment.
fn split_on_entities(
    full_text: &str,
    entities: &[TextEntity],
    render: impl Fn(&TextEntity, &str) -> String,
) -> String {
    let boundaries = char_boundaries(full_text);
    let mut sorted: Vec<&TextEntity> = entities.iter().collect();
    sorted.sort_by_key(|e| e.start);

    let mut parts: Vec<String> = Vec::new();
    let mut pos = 0usize; // byte offset
    for entity in sorted {
        let (Some(start), Some(end)) = (
            char_to_byte(&boundaries, entity.start),
            char_to_byte(&boundaries, entity.end),
        ) else {
            continue;
        };
        if start < pos || start >= end || end > full_text.len() {
            continue;
        }
        parts.push(escape_html_text(&full_text[pos..start]));
        parts.push(render(entity, &full_text[start..end]));
        pos = end;
    }
    parts.push(escape_html_text(&full_text[pos..]));
    parts.join("")
}

/// Build tweet HTML: `full_text` with t.co links resolved to their
/// `expanded_url` (used for both `href` and visible text), media rendered below
/// the text, newlines → `<br/>`.
/// Output still passes through `sanitize` at ingestion — this only escapes.
fn render_tweet_html(full_text: &str, entities: &[TextEntity], media: &[XMedia]) -> String {
    let mut html = split_on_entities(full_text, entities, |entity, segment| match &entity.href {
        Some(href) => {
            let target = escape_html_text(href);
            let orig = escape_html_text(segment);
            if target == orig || !is_tco_url(segment) {
                format!("<a href=\"{target}\">{target}</a>")
            } else {
                // Keep the original `t.co` text on the expanded anchor so
                // highlights saved against the short link still resolve
                // after a refresh rewrites the body (Reader.tsx uses the same
                // attribute for the render-time rewrite).
                format!("<a href=\"{target}\" data-orig-text=\"{orig}\">{target}</a>")
            }
        }
        None => String::new(),
    })
    .replace('\n', "<br/>");

    for m in media {
        html.push_str("<br/>");
        let img = |url: &str| {
            format!(
                "<img src=\"{}\" loading=\"lazy\" alt=\"\">",
                escape_html_text(url)
            )
        };
        if m.kind == "photo" {
            if let Some(url) = &m.image_url {
                html.push_str(&img(url));
                continue;
            }
        }
        if let Some(url) = &m.video_url {
            html.push_str(&format!(
                "<video src=\"{}\" playsinline loop muted preload=\"none\"></video>",
                escape_html_text(url)
            ));
        } else if let Some(url) = &m.image_url {
            html.push_str(&img(url));
        }
    }
    html
}

/// The plain-text form of a tweet: expanded URLs in place of t.co, media
/// placeholders dropped. Feeds summaries and the full-text index. Trailing
/// whitespace collapses away — a media placeholder always trails a space in
/// `full_text`, and the summary should not end with one.
fn tweet_plain_text(full_text: &str, entities: &[TextEntity]) -> String {
    split_on_entities(full_text, entities, |entity, _segment| {
        entity.href.clone().unwrap_or_default()
    })
    .trim_end()
    .to_string()
}

/* ── response parsing (pure) ─────────────────────────────────────────── */

/// One resolved media attachment from `extended_entities.media`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct XMedia {
    kind: String,
    /// Photo CDN URL (`media_url_https`) — also the thumbnail candidate.
    image_url: Option<String>,
    /// Best mp4 variant for videos / animated GIFs.
    video_url: Option<String>,
}

/// Map GraphQL `errors` entries onto the error taxonomy. Codes 32/239/89/326
/// all mean "the session is no longer valid"; anything else is verbatim.
fn error_from_graphql(errors: &[serde_json::Value]) -> Option<XError> {
    let first = errors.first()?;
    match first.get("code").and_then(|c| c.as_i64()) {
        Some(32) | Some(239) | Some(89) | Some(326) => Some(XError::Auth),
        // 50 = "User not found" — the most common user error (a typo'd
        // handle); it must read as "account unavailable", not raw English.
        Some(50) => Some(XError::Unavailable("user not found".into())),
        _ => Some(XError::Parse(format!(
            "graphql: {}",
            first
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("unknown error")
        ))),
    }
}

/// Reject a GraphQL envelope that carries errors without any data.
fn check_graphql_errors(data: &serde_json::Value, operation: &str) -> XResult<()> {
    let errors = data
        .get("errors")
        .and_then(|e| e.as_array())
        .filter(|a| !a.is_empty());
    let no_data = data.get("data").map(|d| d.is_null()).unwrap_or(true);
    if let (Some(errors), true) = (errors, no_data) {
        return Err(error_from_graphql(errors)
            .unwrap_or_else(|| XError::Parse(format!("graphql: unknown {operation} error"))));
    }
    Ok(())
}

/// Parse a `UserByScreenName` response into the profile.
pub fn parse_user_by_screen_name(body: &str) -> XResult<XUserProfile> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| XError::Parse(e.to_string()))?;
    check_graphql_errors(&data, "UserByScreenName")?;
    // A missing user (typo'd handle, suspended account) is the "account
    // unavailable" case, not a shape failure — the reference implementation
    // maps both onto the same user-facing error.
    let result = data
        .pointer("/data/user/result")
        .ok_or_else(|| XError::Unavailable("data.user.result missing".into()))?;
    if result.get("__typename").and_then(|t| t.as_str()) == Some("UserUnavailable") {
        return Err(XError::Unavailable("user unavailable".into()));
    }
    let rest_id = result
        .get("rest_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| XError::Parse("UserByScreenName: missing rest_id".into()))?;
    let display_name = result
        .pointer("/core/name")
        .or_else(|| result.pointer("/legacy/name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string();
    let bio = result
        .pointer("/profile_bio/description")
        .or_else(|| result.pointer("/legacy/description"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let avatar = result
        .pointer("/avatar/image_url")
        .or_else(|| result.pointer("/legacy/profile_image_url_https"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Ok(XUserProfile {
        rest_id: rest_id.to_string(),
        display_name,
        bio,
        avatar,
    })
}

/// Pick the highest-bitrate mp4 variant from a `video_info.variants` array.
fn best_video_variant(variants: &serde_json::Value) -> Option<String> {
    let mut best: Option<(i64, String)> = None;
    for v in variants.as_array()?.iter() {
        let content_type = v.get("content_type").and_then(|c| c.as_str()).unwrap_or("");
        if content_type != "video/mp4" {
            continue;
        }
        let url = v.get("url").and_then(|u| u.as_str())?;
        let bitrate = v.get("bitrate").and_then(|b| b.as_i64()).unwrap_or(0);
        if best.as_ref().is_none_or(|(b, _)| bitrate > *b) {
            best = Some((bitrate, url.to_string()));
        }
    }
    best.map(|(_, url)| url)
}

/// Extract media attachments from one tweet's payload: the
/// `extended_entities.media` array (videos live only there), falling back to
/// `entities.media`. Reads the same field names off any media-entry array, so
/// the note-tweet `entity_set.media` list feeds it too.
fn extract_media_from_list(entries: Option<&Vec<serde_json::Value>>) -> Vec<XMedia> {
    let mut out = Vec::new();
    for media in entries.into_iter().flatten() {
        let kind = media
            .get("type")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();
        let image_url = media
            .get("media_url_https")
            .and_then(|u| u.as_str())
            .map(str::to_string);
        let video_url = media
            .get("video_info")
            .and_then(|v| v.get("variants"))
            .and_then(best_video_variant);
        if image_url.is_some() || video_url.is_some() {
            out.push(XMedia {
                kind,
                image_url,
                video_url,
            });
        }
    }
    out
}

fn extract_media(legacy: &serde_json::Value) -> Vec<XMedia> {
    extract_media_from_list(
        legacy
            .pointer("/extended_entities/media")
            .or_else(|| legacy.pointer("/entities/media"))
            .and_then(|m| m.as_array()),
    )
}

fn resolved_entity_href(url: &serde_json::Value) -> Option<String> {
    url.get("expanded_url")
        .and_then(|u| u.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            url.get("url")
                .and_then(|u| u.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_string)
}

/// Build the text-range entities for one tweet: `urls` become anchors to
/// their `expanded_url`, media t.co placeholders become dropped ranges.
fn tweet_text_entities(legacy: &serde_json::Value) -> Vec<TextEntity> {
    let mut entities = Vec::new();
    if let Some(urls) = legacy.pointer("/entities/urls").and_then(|u| u.as_array()) {
        for url in urls {
            let Some(indices) = url.get("indices").and_then(|i| i.as_array()) else {
                continue;
            };
            let (Some(start), Some(end)) = (
                indices.first().and_then(|v| v.as_u64()),
                indices.get(1).and_then(|v| v.as_u64()),
            ) else {
                continue;
            };
            entities.push(TextEntity {
                start: start.min(u64::from(u32::MAX)) as usize,
                end: end.min(u64::from(u32::MAX)) as usize,
                href: resolved_entity_href(url),
            });
        }
    }
    // Media placeholders: the t.co link that stands for the attachment in
    // `full_text`. Dropped from the text; the media renders below instead.
    if let Some(media) = legacy
        .pointer("/extended_entities/media")
        .or_else(|| legacy.pointer("/entities/media"))
        .and_then(|m| m.as_array())
    {
        for m in media {
            let Some(indices) = m.get("indices").and_then(|i| i.as_array()) else {
                continue;
            };
            let (Some(start), Some(end)) = (
                indices.first().and_then(|v| v.as_u64()),
                indices.get(1).and_then(|v| v.as_u64()),
            ) else {
                continue;
            };
            entities.push(TextEntity {
                start: start.min(u64::from(u32::MAX)) as usize,
                end: end.min(u64::from(u32::MAX)) as usize,
                href: None,
            });
        }
    }
    entities
}

/// The long-form note body when the tweet is a note tweet
/// (`…/note_tweet/note_tweet_results/result`). `legacy.full_text` truncates
/// notes at the "Show more" boundary; the full body ships inline alongside it
/// — the web client expands from this payload without a network round-trip,
/// and with `longform_notetweets_consumption_enabled` it arrives on every
/// UserTweets page.
fn note_body(result: &serde_json::Value) -> Option<(&str, Option<&serde_json::Value>)> {
    let note = result.pointer("/note_tweet/note_tweet_results/result")?;
    let text = note.get("text")?.as_str()?;
    Some((text, note.get("entity_set")))
}

/// The `(start, end)` UTF-16 indices of an entity entry, clamped like the
/// rest of the entity walkers.
fn entity_indices(entry: &serde_json::Value) -> Option<(usize, usize)> {
    let indices = entry.get("indices")?.as_array()?;
    let start = indices.first()?.as_u64()?;
    let end = indices.get(1)?.as_u64()?;
    Some((
        start.min(u64::from(u32::MAX)) as usize,
        end.min(u64::from(u32::MAX)) as usize,
    ))
}

/// The text source for one tweet result: the full note body when the payload
/// carries a long-form note, otherwise the legacy `full_text`. Returns
/// `(text, entities, media)` — the entities are indices into `text`, and the
/// media list drives the render below the body.
fn text_source(
    result: &serde_json::Value,
    legacy: &serde_json::Value,
) -> (String, Vec<TextEntity>, Vec<XMedia>) {
    if let Some((note_text, entity_set)) = note_body(result) {
        let mut entities = Vec::new();
        let u16_b = utf16_boundaries(note_text);
        let char_b = char_boundaries(note_text);
        let u16_range_to_char = |s16: usize, e16: usize| -> Option<(usize, usize)> {
            let bs = utf16_to_byte(&u16_b, s16)?;
            let be = utf16_to_byte(&u16_b, e16)?;
            Some((byte_to_char(&char_b, bs)?, byte_to_char(&char_b, be)?))
        };
        // Anchors: `entity_set.urls` entries carry UTF-16 indices into the
        // *full* text; normalize them to Unicode code-point indices so the
        // entire `entities` vec shares one unit with `split_on_entities`.
        if let Some(urls) = entity_set
            .and_then(|es| es.get("urls"))
            .and_then(|u| u.as_array())
        {
            for url in urls {
                let Some((s16, e16)) = entity_indices(url) else {
                    continue;
                };
                let Some((start, end)) = u16_range_to_char(s16, e16) else {
                    continue;
                };
                entities.push(TextEntity {
                    start,
                    end,
                    href: resolved_entity_href(url),
                });
            }
        }
        // Media placeholders: the note text embeds the same t.co links, but
        // the indices must be the note's own. Prefer `entity_set.media`;
        // without it, locate the legacy t.co placeholders by string search.
        let note_media = entity_set
            .and_then(|es| es.get("media"))
            .and_then(|m| m.as_array());
        if let Some(list) = note_media {
            for m in list {
                if let Some((s16, e16)) = entity_indices(m) {
                    if let Some((start, end)) = u16_range_to_char(s16, e16) {
                        entities.push(TextEntity {
                            start,
                            end,
                            href: None,
                        });
                    }
                }
            }
        } else {
            // No note-side media list: locate the legacy t.co placeholders by
            // string search. Videos live only in extended_entities, photos in
            // both — scan the same sources extract_media reads, most specific
            // first.
            let legacy_media = legacy
                .pointer("/extended_entities/media")
                .or_else(|| legacy.pointer("/entities/media"))
                .and_then(|m| m.as_array());
            if let Some(legacy_media) = legacy_media {
                let boundaries = char_boundaries(note_text);
                for m in legacy_media {
                    // An empty `url` would make `find("")` match forever without
                    // advancing — skip it.
                    let Some(tco) = m
                        .get("url")
                        .and_then(|u| u.as_str())
                        .filter(|u| !u.is_empty())
                    else {
                        continue;
                    };
                    let mut from = 0;
                    while let Some(rel) = note_text[from..].find(tco) {
                        let at = from + rel;
                        if let (Some(start), Some(end)) = (
                            byte_to_char(&boundaries, at),
                            byte_to_char(&boundaries, at + tco.len()),
                        ) {
                            entities.push(TextEntity {
                                start,
                                end,
                                href: None,
                            });
                        }
                        from = at + tco.len();
                    }
                }
            }
        }
        // The render list: legacy `extended_entities` stays complete for note
        // tweets; fall back to the note's own media entries when absent.
        let mut media = extract_media(legacy);
        if media.is_empty() {
            media = extract_media_from_list(note_media);
        }
        return (note_text.to_string(), entities, media);
    }
    (
        legacy
            .get("full_text")
            .and_then(|t| t.as_str())
            .unwrap_or_default()
            .to_string(),
        tweet_text_entities(legacy),
        extract_media(legacy),
    )
}

/// `true` when `text` says nothing beyond its URL entities — the URL anchors
/// cover every word, so whatever remains is blank. Article tweets ship
/// exactly this shape (a bare permalink); prose attached to the link
/// (`"https://t.co/x，推荐阅读"`) does not, and must keep its commentary.
fn is_link_only_text(text: &str, entities: &[TextEntity]) -> bool {
    let mut links: Vec<(usize, usize)> = entities
        .iter()
        .filter(|e| e.href.is_some())
        .map(|e| (e.start, e.end))
        .collect();
    if links.is_empty() {
        return false;
    }
    links.sort_by_key(|&(s, _)| s);
    let boundaries = utf16_boundaries(text);
    let mut utf16_pos = 0usize;
    let mut byte_pos = 0usize;
    for (s, e) in links {
        if s < utf16_pos {
            return false; // overlapping entities — not a bare link chain
        }
        let (Some(bs), Some(be)) = (utf16_to_byte(&boundaries, s), utf16_to_byte(&boundaries, e))
        else {
            return false;
        };
        if !text[byte_pos..bs].trim().is_empty() {
            return false; // prose between links — commentary, not a bare link
        }
        utf16_pos = e;
        byte_pos = be;
    }
    text[byte_pos..].trim().is_empty()
}

/// The X "Article" title when the tweet is a bare article payload: no words
/// of its own (an empty text, or nothing beyond its URL entities). Prose
/// attached to the link is commentary and keeps the text; the full title
/// card would need a per-tweet detail round-trip and stays out of scope.
fn article_title_of<'a>(
    tweet_obj: &'a serde_json::Value,
    full_text: &str,
    entities: &[TextEntity],
) -> Option<&'a str> {
    tweet_obj
        .pointer("/article/article_results/result/title")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|_| full_text.trim().is_empty() || is_link_only_text(full_text, entities))
}

/// `true` when the tweet's only content is a link to an X Article permalink
/// (`x.com/i/article/<id>`). The newer timeline payload ships article tweets
/// in exactly this shape — a bare permalink with **no** `article` object — so
/// this, not `article_title_of`, is what flags them for enrichment.
fn article_permalink_only(full_text: &str, entities: &[TextEntity]) -> bool {
    is_link_only_text(full_text, entities)
        && entities
            .iter()
            .any(|e| e.href.as_deref().is_some_and(|h| h.contains("/i/article/")))
}

/// UTC date (`2026-09-13`) for a card's permalink label. UTC on purpose: the
/// card is stored at ingest time, so a locally-rendered date would freeze one
/// machine's time zone into the article forever (and make tests depend on the
/// host's zone). The reader header still shows the localized full timestamp.
fn card_date_label(published_at: Option<&str>) -> String {
    published_at
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.with_timezone(&Utc).format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// The card's head line: who posted (display name + `@handle`), an optional
/// chip (the `RT` marker on retweets), and the date as a link to that exact
/// tweet. Only the posting account appears here — the payload's own text is
/// rendered below, so the head never repeats content.
fn card_head(
    author_name: Option<&str>,
    handle: Option<&str>,
    url: &str,
    published_at: Option<&str>,
    chip: Option<&str>,
) -> String {
    let handle = handle.unwrap_or_default();
    let name = escape_html_text(
        author_name
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(handle),
    );
    let chip_html = chip
        .map(|c| format!(r#"<span class="x-chip">{}</span>"#, escape_html_text(c)))
        .unwrap_or_default();
    let handle_html = if handle.is_empty() {
        String::new()
    } else {
        format!(
            r#"<span class="x-handle">@{}</span>"#,
            escape_html_text(handle)
        )
    };
    let date = card_date_label(published_at);
    let link = if date.is_empty() {
        String::new()
    } else {
        format!(
            r#"<a class="x-permalink" href="{}">{}</a>"#,
            escape_html_text(url),
            escape_html_text(&date)
        )
    };
    format!(
        r#"<div class="x-tweet-head">{chip_html}<span class="x-author"><strong>{name}</strong>{handle_html}</span>{link}</div>"#
    )
}

/// A nested tweet (retweet target or quote) as an indented block: the original
/// author's head, then the original content. `blockquote` is in ammonia's
/// default allow-list, so this needs no extra permission.
fn nested_block(tweet: &XNestedTweet) -> String {
    format!(
        r#"<blockquote class="x-quote">{}{}</blockquote>"#,
        card_head(
            tweet.author_name.as_deref(),
            tweet.handle.as_deref(),
            &tweet.url,
            tweet.published_at.as_deref(),
            None,
        ),
        format!(r#"<div class="x-tweet-body">{}</div>"#, tweet.content_html)
    )
}

fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Read `(display name, screen name)` off a tweet result, modern `core` shape
/// first, then the legacy one. Screen names are lowercased to match the feed
/// URL convention; an invalid one is dropped rather than rendered.
fn result_author(result: &serde_json::Value) -> (Option<String>, Option<String>) {
    let user = result.pointer("/core/user_results/result");
    let name = user
        .and_then(|u| u.pointer("/core/name"))
        .or_else(|| user.and_then(|u| u.pointer("/legacy/name")))
        .or_else(|| result.pointer("/user/core/name"))
        .or_else(|| result.pointer("/user/legacy/name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let handle = user
        .and_then(|u| u.pointer("/legacy/screen_name"))
        .or_else(|| user.and_then(|u| u.pointer("/core/screen_name")))
        .or_else(|| result.pointer("/user/legacy/screen_name"))
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_handle(s))
        .map(|s| s.to_lowercase());
    (name, handle)
}

/// Map a nested tweet result (`retweeted_status_result.result` /
/// `quoted_status_result.result`) into an [`XNestedTweet`]. Tombstones and
/// payloads without text yield `None` — the outer card then simply omits the
/// nested block.
fn nested_tweet(result: &serde_json::Value) -> Option<XNestedTweet> {
    if result.get("__typename").and_then(|t| t.as_str()) == Some("TweetTombstone") {
        return None;
    }
    // Some payloads wrap the real tweet in a `tweet` object — resolve to the
    // actual tweet once, so note/author lookups see the inner shape.
    let tweet_obj = result.get("tweet").unwrap_or(result);
    let legacy = tweet_obj.get("legacy")?;
    let id = tweet_obj.get("rest_id").and_then(|v| v.as_str())?;
    let (full_text, entities, media) = text_source(tweet_obj, legacy);
    let article_title = article_title_of(tweet_obj, &full_text, &entities);
    if full_text.is_empty() && article_title.is_none() {
        return None;
    }
    let (author_name, handle) = result_author(tweet_obj);
    let published_at = legacy
        .get("created_at")
        .and_then(|c| c.as_str())
        .and_then(tweet_created_at_to_rfc3339)
        .or_else(|| tweet_snowflake_to_rfc3339(id));
    let url = match &handle {
        Some(h) => format!("https://x.com/{h}/status/{id}"),
        // `/i/status/<id>` resolves without a screen name, so a payload that
        // omits the author still links to the right tweet.
        None => format!("https://x.com/i/status/{id}"),
    };
    // The nested card follows the same rendering rules as a top-level tweet:
    // a bare article payload renders its linked title, prose attached to the
    // link stays prose, everything else renders the text source's content.
    let mut text = tweet_plain_text(&full_text, &entities);
    if let Some(title) = article_title {
        text = title.to_string();
    }
    let content_html = if let Some(title) = article_title {
        format!(
            r#"<a href="{}">{}</a>"#,
            escape_html_text(&url),
            escape_html_text(title)
        )
    } else {
        render_tweet_html(&full_text, &entities, &media)
    };
    Some(XNestedTweet {
        id: id.to_string(),
        handle,
        author_name,
        content_html,
        text,
        url,
        published_at,
        image_url: media.iter().find_map(|m| m.image_url.clone()),
        video_url: media.iter().find_map(|m| m.video_url.clone()),
    })
}

/// Map one timeline entry's tweet (`result` value) to an [`XTweet`], or
/// `None` when the entry is a tombstone / reference without full text.
fn tweet_from_result(
    result: &serde_json::Value,
    handle: &str,
    entry_id: &str,
    profile_display_name: Option<&str>,
) -> Option<XTweet> {
    if result.get("__typename").and_then(|t| t.as_str()) == Some("TweetTombstone") {
        return None;
    }
    // Quoted/retweeted shapes nest the real tweet under `tweet` — resolve to
    // the actual tweet once, so every lookup below sees the inner shape
    // (note_tweet bodies, article titles and authors all live there).
    let tweet_obj = result.get("tweet").unwrap_or(result);
    let legacy = tweet_obj.get("legacy")?;
    let tweet_id = tweet_obj
        .get("rest_id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| entry_id.trim_start_matches("tweet-").to_string());

    let (full_text, text_entities, media) = text_source(tweet_obj, legacy);
    // An empty text with no article behind it is a stub the card cannot
    // render (promoted shells and the like) — drop it as the tombstones
    // above; a bare article payload is kept for its title card.
    let article_title = article_title_of(tweet_obj, &full_text, &text_entities);
    if full_text.is_empty() && article_title.is_none() {
        return None;
    }

    // The two ways another account's tweet rides along: a retweet forwards one
    // verbatim, a quote adds the author's own commentary above it. The quoted
    // tweet moved between payload generations — current responses carry it at
    // the tweet-result level, older ones under `legacy` — so both are read,
    // newest first.
    let retweeted = legacy
        .pointer("/retweeted_status_result/result")
        .and_then(nested_tweet);
    let quoted = tweet_obj
        .pointer("/quoted_status_result/result")
        // Limited-visibility tweets wrap the real tweet one level down in a
        // `TweetWithVisibilityResults`; the quote can sit on that outer
        // wrapper object next to `tweet`.
        .or_else(|| result.pointer("/quoted_status_result/result"))
        .or_else(|| legacy.pointer("/quoted_status_result/result"))
        .and_then(nested_tweet);

    // The list snippet reads as the content, not as an "RT @…" notice.
    let mut text = match &retweeted {
        Some(r) => r.text.clone(),
        None => tweet_plain_text(&full_text, &text_entities),
    };

    if let Some(title) = article_title {
        text = title.to_string();
    }

    let published_at = legacy
        .get("created_at")
        .and_then(|c| c.as_str())
        .and_then(tweet_created_at_to_rfc3339)
        .or_else(|| tweet_snowflake_to_rfc3339(&tweet_id));
    let (tweet_author_name, author_handle) = result_author(tweet_obj);
    let author_name = tweet_author_name
        .or_else(|| result_author(result).0)
        .or_else(|| non_empty_trimmed(profile_display_name));
    let url = format!(
        "https://x.com/{}/status/{tweet_id}",
        author_handle.as_deref().unwrap_or(handle)
    );

    // A retweet's own `full_text` is just "RT @orig: …" — the nested block
    // carries that exact text, so the card renders no body above it (both
    // would be the same sentence twice). Otherwise the body is the text
    // source's own content — or, for a link-only payload with an article, the
    // linked title card.
    let body = if retweeted.is_some() {
        None
    } else if let Some(title) = article_title {
        Some(format!(
            r#"<a href="{}">{}</a>"#,
            escape_html_text(&url),
            escape_html_text(title)
        ))
    } else if text.is_empty() && media.is_empty() {
        None
    } else {
        Some(render_tweet_html(&full_text, &text_entities, &media))
    };

    // Thumbnail / player source follow the visible content: for a retweet that
    // is the original's media, otherwise this tweet's own.
    let (image_url, video_url) = match &retweeted {
        Some(r) => (r.image_url.clone(), r.video_url.clone()),
        None => (
            media.iter().find_map(|m| m.image_url.clone()),
            media.iter().find_map(|m| m.video_url.clone()),
        ),
    };

    let mut content_html = String::from(r#"<div class="x-tweet">"#);
    content_html.push_str(&card_head(
        author_name.as_deref(),
        author_handle.as_deref().or(Some(handle)),
        &url,
        published_at.as_deref(),
        retweeted.as_ref().map(|_| "RT"),
    ));
    if let Some(body) = &body {
        content_html.push_str(&format!(r#"<div class="x-tweet-body">{body}</div>"#));
    }
    if let Some(r) = &retweeted {
        content_html.push_str(&nested_block(r));
    }
    if let Some(q) = &quoted {
        content_html.push_str(&nested_block(q));
    }
    content_html.push_str("</div>");

    Some(XTweet {
        id: tweet_id,
        handle: handle.to_string(),
        author_name,
        content_html,
        text,
        url,
        published_at,
        image_url,
        video_url,
        retweeted,
        quoted,
        is_article: article_title.is_some() || article_permalink_only(&full_text, &text_entities),
    })
}

/// Parse a `UserTweets` response body into the mapped tweet list. Retweets
/// are included and attributed to the followed author (their `full_text`
/// starts with `RT @…`); tombstoned and malformed entries are skipped rather
/// than failing the page. Top-level timeline entries *and* the pinned entry
/// are consumed — nested reference tweets belong to other authors. Long-form
/// note tweets render from the inline `note_tweet` body (the full text ships
/// with the timeline payload); X "Article" tweets render as their linked
/// title until the enrichment pass swaps in the full article body.
pub fn parse_user_tweets_json(body: &str, handle: &str) -> XResult<Vec<XTweet>> {
    parse_user_tweets_json_with_profile(body, handle, None)
}

fn parse_user_tweets_json_with_profile(
    body: &str,
    handle: &str,
    profile_display_name: Option<&str>,
) -> XResult<Vec<XTweet>> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| XError::Parse(e.to_string()))?;
    check_graphql_errors(&data, "UserTweets")?;
    let result = data
        .pointer("/data/user/result")
        .ok_or_else(|| XError::Unavailable("data.user.result missing".into()))?;
    if result.get("__typename").and_then(|t| t.as_str()) == Some("UserUnavailable") {
        return Err(XError::Unavailable("user unavailable".into()));
    }
    let fallback_display_name = non_empty_trimmed(
        result
            .pointer("/core/name")
            .or_else(|| result.pointer("/legacy/name"))
            .and_then(|v| v.as_str()),
    )
    .or_else(|| non_empty_trimmed(profile_display_name));
    let instructions = result
        .pointer("/timeline_v2/timeline/instructions")
        .or_else(|| result.pointer("/timeline/timeline/instructions"))
        .and_then(|i| i.as_array())
        .ok_or_else(|| XError::Parse("UserTweets: missing timeline instructions".into()))?;

    let mut tweets = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for instruction in instructions {
        match instruction.get("type").and_then(|t| t.as_str()) {
            Some("TimelineAddEntries") => {
                for entry in instruction
                    .get("entries")
                    .and_then(|e| e.as_array())
                    .into_iter()
                    .flatten()
                {
                    if let Some(tweet) =
                        tweet_from_entry(entry, handle, fallback_display_name.as_deref())
                    {
                        // The same tweet can surface twice (pinned +
                        // timeline); the DB dedupes, keep the page honest.
                        if seen.insert(tweet.id.clone()) {
                            tweets.push(tweet);
                        }
                    }
                }
            }
            // Pinned tweets ride in their own `TimelinePinEntry` instruction,
            // not in the entries list — and a pinned tweet is often the
            // author's flagship post (frequently an X Article). Ingest it
            // like any other, deduped by tweet id against the regular page.
            Some("TimelinePinEntry") => {
                if let Some(entry) = instruction.get("entry") {
                    if let Some(tweet) =
                        tweet_from_entry(entry, handle, fallback_display_name.as_deref())
                    {
                        if seen.insert(tweet.id.clone()) {
                            tweets.push(tweet);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(tweets)
}

/// Map one timeline (or pin) entry to an [`XTweet`]; cursor entries, promoted
/// content and tombstones yield `None`.
fn tweet_from_entry(
    entry: &serde_json::Value,
    handle: &str,
    profile_display_name: Option<&str>,
) -> Option<XTweet> {
    let entry_id = entry.get("entryId").and_then(|e| e.as_str()).unwrap_or("");
    if !entry_id.starts_with("tweet-") {
        return None;
    }
    entry
        .pointer("/content/itemContent/tweet_results/result")
        .and_then(|r| tweet_from_result(r, handle, entry_id, profile_display_name))
}

/// Map one fetched tweet to an article row — the single definition shared by
/// the add flow, the refresh leg (and any future consumer). guid is the tweet
/// id (stable across fetches, so the (feed_id, guid) dedup makes refreshes
/// idempotent); the title is the author's display name (falling back to the
/// handle when missing), and the body is the rendered tweet card (author head,
/// content, any nested retweet/quote) with the first photo promoted to the
/// thumbnail and the best mp4 exposed as a video enclosure.
pub fn tweet_to_article(t: &XTweet) -> crate::db::NewArticle {
    // The HTML is built from escaped fragments above and re-sanitized here
    // with the permalink as base, so the ammonia allow-list has the final say
    // on every tag and URL before storage.
    let content_html = crate::sanitize::sanitize_parser(&t.content_html, Some(&t.url));
    let title = t
        .author_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(&t.handle)
        .to_string();
    crate::db::NewArticle {
        guid: t.id.clone(),
        url: Some(t.url.clone()),
        title,
        author: None,
        summary: Some(t.text.clone()),
        content_html: Some(content_html),
        body_text: t.text.clone(),
        image_url: t.image_url.clone(),
        published_at: t.published_at.clone(),
        enclosures: t
            .video_url
            .as_ref()
            .map(|url| {
                vec![crate::models::Enclosure {
                    url: url.clone(),
                    mime_type: Some("video/mp4".into()),
                    length: None,
                }]
            })
            .unwrap_or_default(),
        ..Default::default()
    }
}

/* ── X Articles: the TweetDetail round-trip ──────────────────────────── */

/// The full body of an X Article, fetched per-tweet via `TweetDetail` with the
/// `withArticleRichContentState` field toggle (the timeline payload ships only
/// the title). `html` is already escaped; it re-sanitizes at ingestion like
/// every other parser card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XArticleBody {
    pub title: String,
    /// Cover image (poster frame for a GIF cover) — the list thumbnail.
    pub cover_image_url: Option<String>,
    /// Playable mp4 when the cover is an animated media item.
    pub cover_video_url: Option<String>,
    /// First inline image of the body — the thumbnail fallback when the
    /// article ships no cover.
    pub first_body_image: Option<String>,
    /// The rendered article blocks (paragraphs, headings, quotes, media).
    pub html: String,
    /// Plain text of the article (links expanded, media dropped) — feeds the
    /// list snippet and the full-text index.
    pub text: String,
}

/// One resolved media attachment from an article's `media_entities` list.
struct ArticleMedia {
    image_url: Option<String>,
    video_url: Option<String>,
}

/// Resolve one article `media_info` object (the `ApiImage` / `ApiGif` /
/// `ApiVideo` shapes) into `(image_url, video_url)`. `ApiImage` ships the
/// image at the top of `media_info`; animated media nest a preview image plus
/// playable mp4 variants under `preview_image`.
fn article_media_urls(info: &serde_json::Value) -> (Option<String>, Option<String>) {
    let image = |v: &serde_json::Value| {
        v.get("original_img_url")
            .and_then(|u| u.as_str())
            .map(str::to_string)
    };
    if let Some(preview) = info.get("preview_image") {
        let video = preview
            .get("variants")
            .and_then(best_video_variant)
            .or_else(|| info.get("variants").and_then(best_video_variant));
        (image(preview), video)
    } else {
        (image(info), None)
    }
}

/// `media_entities` (a list of `{media_id, media_info}`) keyed by `media_id`.
fn article_media_map(article: &serde_json::Value) -> BTreeMap<String, ArticleMedia> {
    let mut out = BTreeMap::new();
    let Some(list) = article.get("media_entities").and_then(|m| m.as_array()) else {
        return out;
    };
    for m in list {
        let Some(id) = m.get("media_id").and_then(|v| v.as_str()) else {
            continue;
        };
        let (image_url, video_url) = m
            .get("media_info")
            .map(article_media_urls)
            .unwrap_or((None, None));
        if image_url.is_some() || video_url.is_some() {
            out.insert(
                id.to_string(),
                ArticleMedia {
                    image_url,
                    video_url,
                },
            );
        }
    }
    out
}

/// The article's cover media (`cover_media.media_info`), resolved like any
/// other article media item.
fn article_cover_urls(article: &serde_json::Value) -> (Option<String>, Option<String>) {
    article
        .pointer("/cover_media/media_info")
        .map(article_media_urls)
        .unwrap_or((None, None))
}

/// The first media item in the article's `media_entities` list that resolves
/// to an image — the list-thumbnail fallback for articles without a cover.
/// Payload order, not document order: a thumbnail candidate, not a layout
/// guarantee.
fn first_article_image(article: &serde_json::Value) -> Option<String> {
    let list = article.get("media_entities")?.as_array()?;
    list.iter().find_map(|m| {
        let (image, _) = m
            .get("media_info")
            .map(article_media_urls)
            .unwrap_or((None, None));
        image
    })
}

/// One text/inline-style range inside a DraftJS block's `text` (UTF-16
/// offsets, like every other X entity contract).
#[derive(Debug, Clone)]
enum BlockRange {
    /// A `LINK` entity — render the covered span as an anchor.
    Link(String),
    /// A `MEDIA` entity — the covered span is a placeholder; drop it (the
    /// media renders from the block itself).
    Drop,
    /// An `inlineStyleRange` — bold/italic emphasis.
    Bold,
    Italic,
}

/// The `(start, end)` UTF-16 span of a DraftJS range entry — `entityRanges`
/// and `inlineStyleRanges` both use the `{offset, length}` contract (not the
/// `indices` arrays of tweet entities).
fn draft_range(entry: &serde_json::Value) -> Option<(usize, usize)> {
    let offset = entry.get("offset")?.as_u64()?;
    let length = entry.get("length")?.as_u64()?;
    let start = offset.min(u64::from(u32::MAX)) as usize;
    Some((
        start,
        offset.saturating_add(length).min(u64::from(u32::MAX)) as usize,
    ))
}

/// Extract the block's entity + style ranges into [`BlockRange`]s. Malformed
/// entries (missing spans, unknown entity types) are skipped.
fn block_ranges(
    block: &serde_json::Value,
    entity_map: &BTreeMap<usize, &serde_json::Value>,
) -> Vec<(usize, usize, BlockRange)> {
    let mut out = Vec::new();
    if let Some(list) = block.get("entityRanges").and_then(|e| e.as_array()) {
        for r in list {
            let Some((start, end)) = draft_range(r) else {
                continue;
            };
            // A missing or negative key is a malformed range — skip it rather
            // than clamp it onto entity 0, which is a real entity whose LINK
            // URL would then render over an arbitrary span.
            let Some(key) = r.get("key").and_then(|k| k.as_i64()).filter(|k| *k >= 0) else {
                continue;
            };
            let kind = entity_map
                .get(&(key as usize))
                .and_then(|v| v.get("type"))
                .and_then(|t| t.as_str());
            match kind {
                Some("LINK") => {
                    if let Some(url) = v_url(entity_map, key) {
                        out.push((start, end, BlockRange::Link(url)));
                    }
                }
                Some("MEDIA") | Some("DIVIDER") => out.push((start, end, BlockRange::Drop)),
                _ => {}
            }
        }
    }
    if let Some(list) = block.get("inlineStyleRanges").and_then(|e| e.as_array()) {
        for r in list {
            let Some((start, end)) = draft_range(r) else {
                continue;
            };
            let style = r.get("style").and_then(|s| s.as_str()).unwrap_or("");
            match style.to_ascii_lowercase().as_str() {
                "bold" => out.push((start, end, BlockRange::Bold)),
                "italic" => out.push((start, end, BlockRange::Italic)),
                _ => {}
            }
        }
    }
    out
}

fn is_tco_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let Some(path) = lower
        .strip_prefix("https://t.co/")
        .or_else(|| lower.strip_prefix("http://t.co/"))
    else {
        return false;
    };
    !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'/' | b'?' | b'=' | b'&' | b'%' | b'.'))
}

/// The `data.expanded_url` (or `data.url`) of the LINK entity registered under `key`.
fn v_url(entity_map: &BTreeMap<usize, &serde_json::Value>, key: i64) -> Option<String> {
    let entry = entity_map.get(&(key.max(0) as usize))?;
    entry.get("data").and_then(resolved_entity_href)
}

/// Render one block's text with its entity + style ranges. `plain` produces
/// the text form instead (links expand to their URL, media placeholders drop).
///
/// Walks the text boundary-by-boundary, closing and re-opening active ranges
/// so the output always nests correctly — even where ranges merely overlap
/// (a bold span crossing a link), which DraftJS allows and HTML cannot
/// express directly: the split anchors simply render as two anchors.
///
/// In non-code-block HTML (`!plain && !is_code`), explicit newlines (`\n`)
/// are converted to `<br/>` tags so multi-line text blocks, list items and
/// quotes preserve line breaks in the reader without relying on pre-wrap styles.
fn render_block_text(
    text: &str,
    ranges: Vec<(usize, usize, BlockRange)>,
    plain: bool,
    is_code: bool,
) -> String {
    // Clamp every range into the text; sort so longer ranges open first and
    // open order is stable.
    let total16 = text.chars().map(char::len_utf16).sum::<usize>();
    let mut ranges: Vec<(usize, usize, &BlockRange)> = ranges
        .iter()
        .filter(|(s, e, _)| e > s)
        .map(|(s, e, k)| ((*s).min(total16), (*e).min(total16), k))
        .filter(|(s, e, _)| e > s)
        .collect();
    if ranges.is_empty() {
        // The plain form is a summary/full-text payload — raw characters, no
        // HTML entities (`A & B` must not become `A &amp; B` there).
        return if plain {
            text.to_string()
        } else if is_code {
            escape_html_text(text)
        } else {
            escape_html_text(text).replace("\r\n", "<br/>").replace('\n', "<br/>")
        };
    }
    ranges.sort_by_key(|(s, e, _)| (*s, std::cmp::Reverse(*e)));

    let boundaries = utf16_boundaries(text);
    let to_byte = |off: usize| {
        utf16_to_byte(&boundaries, off)
            .unwrap_or_else(|| utf16_to_byte(&boundaries, total16).unwrap_or(text.len()))
    };

    let mut out = String::new();
    let mut active: Vec<(usize, usize, &BlockRange)> = Vec::new();
    let mut byte_pos = 0usize;
    // UTF-16 start of the segment being emitted (0 before the first mark).
    let mut seg_start = 0usize;
    let mut marks: Vec<usize> = ranges.iter().flat_map(|(s, e, _)| [*s, *e]).collect();
    marks.sort_unstable();
    marks.dedup();
    if marks.last() != Some(&total16) {
        marks.push(total16);
    }
    for &mark in &marks {
        let mark_byte = to_byte(mark);
        let segment = &text[byte_pos..mark_byte];
        // Any active Drop range suppresses the covered text (media
        // placeholders); links expand to their URL in the plain form.
        let suppressed = active.iter().any(|(_, _, k)| matches!(k, BlockRange::Drop));
        if !segment.is_empty() {
            if plain {
                if !suppressed {
                    // A link range expands to its URL exactly once — at its own
                    // first segment. Every later segment inside the same range
                    // (split by another boundary) is swallowed by the expansion.
                    let first = active.iter().rev().find_map(|(s, _, k)| match k {
                        BlockRange::Link(url) if *s == seg_start => Some(url.clone()),
                        _ => None,
                    });
                    match first {
                        Some(url) => out.push_str(&url),
                        None => {
                            let covered = active
                                .iter()
                                .any(|(_, _, k)| matches!(k, BlockRange::Link(_)));
                            if !covered {
                                // Plain text keeps its raw characters — the
                                // HTML branch below is where escaping lives.
                                out.push_str(segment);
                            }
                        }
                    }
                }
            } else if !suppressed {
                // Check whether any active LINK range covers a full `t.co` URL
                // that expands to a non-t.co destination; if so, emit the
                // expanded URL once on the link's first segment and swallow
                // any split continuation segments (e.g. overlapping Bold).
                let link_expansion = active.iter().rev().find_map(|(s, e, k)| match k {
                    BlockRange::Link(url) => {
                        let full_slice = text[to_byte(*s)..to_byte(*e)].trim();
                        if is_tco_url(full_slice) && !is_tco_url(url) {
                            Some((*s, full_slice.to_string(), url.as_str()))
                        } else {
                            None
                        }
                    }
                    _ => None,
                });
                let swallow_continuation =
                    matches!(link_expansion.as_ref(), Some((s, _, _)) if *s < seg_start);
                if !swallow_continuation {
                    for (_, _, k) in &active {
                        match k {
                            BlockRange::Bold => out.push_str("<strong>"),
                            BlockRange::Italic => out.push_str("<em>"),
                            BlockRange::Link(url) => {
                                let orig = link_expansion
                                    .as_ref()
                                    .filter(|entry| entry.0 == seg_start)
                                    .map(|entry| entry.1.as_str());
                                match orig {
                                    Some(orig) => out.push_str(&format!(
                                        "<a href=\"{}\" data-orig-text=\"{}\">",
                                        escape_html_text(url),
                                        escape_html_text(orig)
                                    )),
                                    None => out.push_str(&format!(
                                        "<a href=\"{}\">",
                                        escape_html_text(url)
                                    )),
                                }
                            }
                            BlockRange::Drop => {}
                        }
                    }
                    let display_text = link_expansion
                        .as_ref()
                        .filter(|entry| entry.0 == seg_start)
                        .map(|entry| entry.2)
                        .unwrap_or(segment);
                    let escaped = escape_html_text(display_text);
                    if is_code {
                        out.push_str(&escaped);
                    } else {
                        out.push_str(&escaped.replace("\r\n", "<br/>").replace('\n', "<br/>"));
                    }
                    for (_, _, k) in active.iter().rev() {
                        match k {
                            BlockRange::Bold => out.push_str("</strong>"),
                            BlockRange::Italic => out.push_str("</em>"),
                            BlockRange::Link(_) => out.push_str("</a>"),
                            BlockRange::Drop => {}
                        }
                    }
                }
            }
        }
        byte_pos = mark_byte;
        seg_start = mark;
        // Rebuild the active set at this boundary: keep ranges still running
        // (re-opened, so tags always nest), add the ones starting here.
        let still: Vec<(usize, usize, &BlockRange)> = active
            .drain(..)
            .filter(|(s, e, _)| *e > mark && *s <= mark)
            .collect();
        if !still.is_empty() {
            active.extend(still);
        }
        for (s, e, k) in &ranges {
            if *s == mark
                && !active
                    .iter()
                    .any(|(as_, ae, ak)| std::ptr::eq(*ak, *k) && *as_ == *s && *ae == *e)
            {
                active.push((*s, *e, *k));
            }
        }
    }
    out
}

/// The `(open, close)` tag pair for a block type, demoting headings one level
/// (the article title renders above the body as the top heading).
fn block_tags(block_type: &str) -> (&'static str, &'static str) {
    match block_type {
        "header-one" => ("<h2>", "</h2>"),
        "header-two" => ("<h3>", "</h3>"),
        "header-three" => ("<h4>", "</h4>"),
        "blockquote" => ("<blockquote>", "</blockquote>"),
        "code-block" => ("<pre><code>", "</code></pre>"),
        _ => ("<p>", "</p>"),
    }
}

/// The `entityMap` of a content state, keyed by its numeric entity key. Ships
/// as a list of `{key, value}` entries.
fn content_entity_map(content_state: &serde_json::Value) -> BTreeMap<usize, &serde_json::Value> {
    content_state
        .get("entityMap")
        .and_then(|e| e.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|e| {
                    // X ships the key as a string; tolerate a bare number in
                    // case a payload drift puts it there.
                    let key = e.get("key").and_then(|k| {
                        k.as_str()
                            .and_then(|s| s.parse().ok())
                            .or_else(|| k.as_u64().map(|n| n.min(u64::from(u32::MAX)) as usize))
                    })?;
                    Some((key, e.get("value")?))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Render one `atomic` block: a media entity (image / animated mp4) or a
/// divider. Unresolvable entities render as nothing — an article never
/// degrades to raw links here.
fn atomic_block_html(
    block: &serde_json::Value,
    entity_map: &BTreeMap<usize, &serde_json::Value>,
    media: &BTreeMap<String, ArticleMedia>,
) -> String {
    let Some(range) = block
        .get("entityRanges")
        .and_then(|e| e.as_array())
        .and_then(|e| e.first())
    else {
        return String::new();
    };
    // A missing or negative key is malformed — render nothing rather than
    // clamp onto entity 0.
    let Some(key) = range
        .get("key")
        .and_then(|k| k.as_i64())
        .filter(|k| *k >= 0)
    else {
        return String::new();
    };
    let Some(value) = entity_map.get(&(key as usize)) else {
        return String::new();
    };
    match value.get("type").and_then(|t| t.as_str()) {
        Some("DIVIDER") => "<hr/>".to_string(),
        Some("MEDIA") => {
            let items = value
                .pointer("/data/mediaItems")
                .and_then(|m| m.as_array())
                .cloned()
                .unwrap_or_default();
            let mut out = String::new();
            for item in items {
                let Some(media_id) = item.get("mediaId").and_then(|m| m.as_str()) else {
                    continue;
                };
                let Some(m) = media.get(media_id) else {
                    continue;
                };
                if let Some(url) = &m.video_url {
                    let poster = m
                        .image_url
                        .as_deref()
                        .map(|p| format!(" poster=\"{}\"", escape_html_text(p)))
                        .unwrap_or_default();
                    out.push_str(&format!(
                        "<video src=\"{}\"{poster} playsinline loop muted preload=\"none\"></video>",
                        escape_html_text(url)
                    ));
                } else if let Some(url) = &m.image_url {
                    out.push_str(&format!(
                        "<img src=\"{}\" loading=\"lazy\" alt=\"\">",
                        escape_html_text(url)
                    ));
                }
            }
            out
        }
        _ => String::new(),
    }
}

/// Render an article's DraftJS `content_state` into (html, plain text).
/// Consecutive list blocks group into `<ul>` / `<ol>`; every block type this
/// renderer does not know falls back to a paragraph, so new X block types
/// degrade instead of vanishing.
fn render_content_state(article: &serde_json::Value) -> Option<(String, String)> {
    let content_state = article.get("content_state")?;
    let blocks = content_state.get("blocks")?.as_array()?;
    let entity_map = content_entity_map(content_state);
    let media = article_media_map(article);

    let mut html = String::new();
    let mut text = String::new();
    // Buffered run of list items: `Some((ordered, items_html))`.
    let mut list_run: Option<(bool, Vec<String>)> = None;
    let flush_list =
        |list: &mut Option<(bool, Vec<String>)>, html: &mut String, text: &mut String| {
            if let Some((ordered, items)) = list.take() {
                if items.is_empty() {
                    return;
                }
                let tag = if ordered { "ol" } else { "ul" };
                html.push_str(&format!("<{tag}>{}</{tag}>", items.join("")));
                text.push('\n');
            }
        };
    for block in blocks {
        let block_type = block
            .get("type")
            .and_then(|t| t.as_str())
            .unwrap_or("unstyled");
        if block_type == "atomic" {
            flush_list(&mut list_run, &mut html, &mut text);
            let piece = atomic_block_html(block, &entity_map, &media);
            if !piece.is_empty() {
                html.push_str(&piece);
            }
            continue;
        }
        let raw = block.get("text").and_then(|t| t.as_str()).unwrap_or("");
        let ranges = block_ranges(block, &entity_map);
        if raw.trim().is_empty() && ranges.is_empty() {
            continue;
        }
        let is_code = block_type == "code-block";
        let inner = render_block_text(raw, ranges.clone(), false, is_code);
        let plain = render_block_text(raw, ranges, true, is_code);
        // List items buffer; every other block type flushes the run first.
        if block_type == "unordered-list-item" || block_type == "ordered-list-item" {
            let ordered = block_type == "ordered-list-item";
            match &mut list_run {
                Some((run_ordered, items)) if *run_ordered == ordered => {
                    items.push(format!("<li>{inner}</li>"));
                }
                _ => {
                    flush_list(&mut list_run, &mut html, &mut text);
                    list_run = Some((ordered, vec![format!("<li>{inner}</li>")]));
                }
            }
        } else {
            flush_list(&mut list_run, &mut html, &mut text);
            let (open, close) = block_tags(block_type);
            html.push_str(open);
            html.push_str(&inner);
            html.push_str(close);
        }
        text.push_str(&plain);
        text.push('\n');
    }
    flush_list(&mut list_run, &mut html, &mut text);
    let text = text.trim().to_string();
    (!html.is_empty()).then_some((html, text))
}

/// Parse a `TweetDetail` response and extract the article body of `tweet_id`.
///
/// Three outcomes, which the enrichment pass treats differently:
/// - `Ok(Some(..))` — the article parsed in full.
/// - `Ok(None)` — the tweet resolved and carries **no** article object (a
///   false-positive flag, a deleted article…) — confirmed nothing to fetch;
///   the caller marks it settled and keeps the timeline card.
/// - `Err(..)` — the tweet looks like an article but the body did not arrive:
///   no focal tweet in the response, or an article object without a usable
///   content state. These are *retryable* — marking them settled would pin a
///   body-less card forever — so the caller leaves them unmarked for the next
///   cycle.
pub fn parse_tweet_detail_json(body: &str, tweet_id: &str) -> XResult<Option<XArticleBody>> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| XError::Parse(e.to_string()))?;
    check_graphql_errors(&data, "TweetDetail")?;
    let instructions = data
        .pointer("/data/threaded_conversation_with_injections_v2/instructions")
        .and_then(|i| i.as_array())
        .ok_or_else(|| XError::Parse("TweetDetail: missing instructions".into()))?;
    let mut focal: Option<&serde_json::Value> = None;
    for instruction in instructions {
        if instruction.get("type").and_then(|t| t.as_str()) != Some("TimelineAddEntries") {
            continue;
        }
        for entry in instruction
            .get("entries")
            .and_then(|e| e.as_array())
            .into_iter()
            .flatten()
        {
            let result = entry.pointer("/content/itemContent/tweet_results/result");
            let Some(result) = result else {
                continue;
            };
            // Quoted/visibility-wrapped shapes nest the tweet one level down.
            let tweet_obj = result.get("tweet").unwrap_or(result);
            if tweet_obj.get("rest_id").and_then(|v| v.as_str()) == Some(tweet_id) {
                focal = Some(tweet_obj);
                break;
            }
        }
    }
    // No focal tweet is an anomaly (the response should center on it), not
    // evidence that there is no article — retryable.
    let Some(tweet_obj) = focal else {
        return Err(XError::Parse(format!(
            "TweetDetail: focal tweet {tweet_id} missing"
        )));
    };
    // No article object at all: the flag was wrong or the article was
    // deleted — confirmed, settled.
    let Some(article) = tweet_obj.pointer("/article/article_results/result") else {
        return Ok(None);
    };
    let title = article
        .get("title")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string();
    // An article object without a usable content state: the body may arrive
    // on a later fetch (a truncated/tiered response, a transient shape) —
    // retryable, never "settled without a body".
    let Some((html, text)) = render_content_state(article) else {
        return Err(XError::Parse(format!(
            "article {tweet_id}: content state missing"
        )));
    };
    let (cover_image_url, cover_video_url) = article_cover_urls(article);
    let first_body_image = first_article_image(article);
    Ok(Some(XArticleBody {
        title,
        cover_image_url,
        cover_video_url,
        first_body_image,
        html,
        text,
    }))
}

/// Swap an article tweet's timeline card (title link only) for the full
/// article body: the card head stays, the body becomes the linked title, the
/// cover media and the rendered blocks. The plain text becomes
/// `title + article text` for the snippet and the full-text index.
fn apply_article_body(tweet: &mut XTweet, article: XArticleBody) {
    let head = card_head(
        tweet.author_name.as_deref(),
        Some(&tweet.handle),
        &tweet.url,
        tweet.published_at.as_deref(),
        None,
    );
    let title = if article.title.is_empty() {
        // A title-less article (rare) falls back to the linked date label the
        // card head already carries; the body still renders in full.
        String::new()
    } else {
        format!(
            r#"<a class="x-article-title" href="{}">{}</a>"#,
            escape_html_text(&tweet.url),
            escape_html_text(&article.title)
        )
    };
    let cover = match (&article.cover_video_url, &article.cover_image_url) {
        (Some(url), poster) => format!(
            "<video src=\"{}\" poster=\"{}\" playsinline loop muted preload=\"none\"></video>",
            escape_html_text(url),
            escape_html_text(poster.as_deref().unwrap_or_default())
        ),
        (None, Some(url)) => format!(
            "<img class=\"x-article-cover\" src=\"{}\" loading=\"lazy\" alt=\"\">",
            escape_html_text(url)
        ),
        (None, None) => String::new(),
    };
    let mut content_html = String::from(r#"<div class="x-tweet">"#);
    content_html.push_str(&head);
    content_html.push_str(&format!(
        r#"<div class="x-tweet-body">{title}{cover}<div class="x-article-body">{}</div></div>"#,
        article.html
    ));
    // An article tweet can still quote another tweet — keep that block.
    if let Some(q) = &tweet.quoted {
        content_html.push_str(&nested_block(q));
    }
    content_html.push_str("</div>");

    tweet.content_html = content_html;
    tweet.text = if article.title.is_empty() {
        article.text
    } else {
        format!("{}\n\n{}", article.title, article.text)
    };
    // The list thumbnail follows the visible content: the cover, else the
    // first image the article's media list carries.
    if tweet.image_url.is_none() {
        tweet.image_url = article.cover_image_url.or(article.first_body_image);
    }
}

/* ── network transport ───────────────────────────────────────────────── */

/// Hosts the parser is allowed to talk to. Every response's final URL is
/// checked against this set so a redirect can never carry the session
/// cookies somewhere else (reqwest already strips sensitive headers on
/// cross-host redirects; this is the belt under those braces).
fn is_allowed_final_url(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("x.com") | Some("twitter.com") | Some("abs.twimg.com") | Some("api.x.com")
    )
}

/// GET a URL with explicit headers and the WAF-friendly browser UA, mapping
/// the upstream status onto the error taxonomy. Cookies travel only inside
/// these explicit headers — never via a cookie jar — so they cannot leak to
/// an unexpected host even if x.com redirected.
async fn get_text(client: &Client, url: &str, headers: &[(String, String)]) -> XResult<String> {
    let mut req = client.get(url);
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let resp = req.send().await?;
    if !is_allowed_final_url(resp.url()) {
        return Err(XError::Transport(format!(
            "redirect to non-X host blocked: {}",
            resp.url()
        )));
    }
    match resp.status() {
        StatusCode::UNAUTHORIZED => return Err(XError::Auth),
        StatusCode::FORBIDDEN => return Err(XError::Blocked),
        s if !s.is_success() => return Err(XError::Upstream(s.as_u16())),
        _ => {}
    }
    // Cap the body like every other fetch in the repo (16 MiB): the main.js
    // bundle is multi-MB and read whole, and an unbounded response is an OOM
    // vector.
    let bytes = crate::ingestion::fetch::read_capped(resp)
        .await
        .map_err(|e| XError::Transport(e.to_string()))?;
    String::from_utf8(bytes).map_err(|_| XError::Parse("response is not UTF-8".into()))
}

/// Headers for the GraphQL API: Bearer + CSRF + session cookies.
fn api_headers(auth_token: &str, ct0: &str) -> Vec<(String, String)> {
    vec![
        ("User-Agent".into(), X_USER_AGENT.into()),
        ("Accept".into(), "*/*".into()),
        ("Authorization".into(), format!("Bearer {X_BEARER_TOKEN}")),
        ("X-CSRF-Token".into(), ct0.to_string()),
        ("X-Twitter-Auth-Type".into(), "OAuth2Session".into()),
        ("X-Twitter-Active-User".into(), "yes".into()),
        (
            "Cookie".into(),
            format!("auth_token={auth_token}; ct0={ct0}"),
        ),
    ]
}

/// Headers for the logged-in HTML home page: UA + cookies only — the API
/// headers (Bearer et al.) on an HTML URL earn a 401 from x.com.
fn html_headers(auth_token: &str, ct0: &str) -> Vec<(String, String)> {
    vec![
        ("User-Agent".into(), X_USER_AGENT.into()),
        ("Accept".into(), "text/html,application/xhtml+xml".into()),
        (
            "Cookie".into(),
            format!("auth_token={auth_token}; ct0={ct0}"),
        ),
    ]
}

/// True for URL-safe id characters (bundle hashes share the handle charset
/// but not its length limit, so they get their own predicate).
fn is_url_safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Locate the `main.<hash>.js` bundle URL inside the home-page HTML (pure).
pub fn find_main_bundle_url(home_html: &str) -> Option<String> {
    const MARKER: &str = "https://abs.twimg.com/responsive-web/client-web/main.";
    let start = home_html.find(MARKER)?;
    let rest = &home_html[start..];
    // The hash cannot contain '.', so the first ".js" ends the URL.
    let end = rest.find(".js")? + 3;
    let url = &rest[..end];
    let hash = &url[MARKER.len()..url.len() - 3];
    is_url_safe_id(hash).then(|| url.to_string())
}

/// Extract the three operation queryIds from a main-bundle body (pure).
pub fn extract_query_ids_from_bundle(bundle: &str) -> Option<QueryIds> {
    let mut ids = QueryIds {
        user_tweets: find_query_id_in_bundle(bundle, "UserTweets"),
        user_by_screen_name: find_query_id_in_bundle(bundle, "UserByScreenName"),
        tweet_detail: find_query_id_in_bundle(bundle, "TweetDetail"),
    };
    if ids.user_tweets.is_none() {
        ids.user_tweets = Some(FALLBACK_USER_TWEETS_ID.to_string());
    }
    if ids.user_by_screen_name.is_none() {
        ids.user_by_screen_name = Some(FALLBACK_USER_BY_SCREEN_NAME_ID.to_string());
    }
    if ids.tweet_detail.is_none() {
        ids.tweet_detail = Some(FALLBACK_TWEET_DETAIL_ID.to_string());
    }
    Some(ids)
}

/// Find the queryId registered for `operation` in the minified bundle. The
/// bundle uses either `queryId:"…",operationName:"X"` or the reverse order;
/// both argument shapes are searched.
fn find_query_id_in_bundle(bundle: &str, operation: &str) -> Option<String> {
    let forward_suffix = format!("\",operationName:\"{operation}\"");
    for (op_pos, _) in bundle.match_indices(&forward_suffix) {
        let prefix = &bundle[..op_pos];
        let mut win_start = op_pos.saturating_sub(400);
        while !bundle.is_char_boundary(win_start) {
            win_start += 1;
        }
        let local = &prefix[win_start..];
        let obj_start = local.rfind(['{', '}']).map_or(0, |i| i + 1);
        let obj = &local[obj_start..];
        if let Some(qid_pos) = obj.rfind("queryId:\"") {
            let captured = &obj[qid_pos + "queryId:\"".len()..];
            if !captured.is_empty()
                && captured
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                return Some(captured.to_string());
            }
        }
    }
    // Reversed order: anchor at the operation name, then look ahead only
    // within the same registration object — crossing a brace would read the
    // next operation's queryId, and a deterministic wrong id fails forever
    // (404 → re-extract → same wrong id), so the brace guard matters.
    let anchor = format!("operationName:\"{operation}\"");
    for (anchor_start, _) in bundle.match_indices(&anchor) {
        let rest = &bundle[anchor_start..];
        let mut win_end = 400.min(rest.len());
        while !rest.is_char_boundary(win_end) {
            win_end -= 1;
        }
        let window = &rest[..win_end];
        let window = match window.find(['{', '}']) {
            Some(brace) => &window[..brace],
            None => window,
        };
        if let Some(id) = find_between(window, "queryId:\"", "\"") {
            return Some(id);
        }
    }
    None
}

/// First `prefix<capture>suffix` occurrence where the capture is limited to
/// URL-safe id characters (pure helper).
fn find_between(haystack: &str, prefix: &str, suffix: &str) -> Option<String> {
    let start = haystack.find(prefix)? + prefix.len();
    let rest = &haystack[start..];
    let end = rest.find(suffix)?;
    let captured = &rest[..end];
    captured
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        .then(|| captured.to_string())
}

/// Re-fetch the queryId bundle: the logged-in home page references
/// `main.<hash>.js`, which embeds `queryId:"…",operationName:"…"` pairs.
pub async fn extract_query_ids(client: &Client, auth_token: &str, ct0: &str) -> XResult<QueryIds> {
    let home = get_text(client, "https://x.com/home", &html_headers(auth_token, ct0)).await?;
    let main_js_url = find_main_bundle_url(&home)
        .ok_or_else(|| XError::Parse("queryId: home page has no main bundle".into()))?;
    // The bundle lives on abs.twimg.com — never sent cookies.
    let main_js = get_text(
        client,
        &main_js_url,
        &[("User-Agent".into(), X_USER_AGENT.into())],
    )
    .await?;
    Ok(extract_query_ids_from_bundle(&main_js)
        .ok_or_else(|| XError::Parse("queryId: bundle carries no operations".into()))?)
}

/// Resolve queryIds: cache → live extraction (writes the cache) → fallback.
async fn resolve_query_ids(
    client: &Client,
    auth_token: &str,
    ct0: &str,
    state: &mut XState,
) -> QueryIds {
    if state.query_ids.user_tweets.is_some()
        && state.query_ids.user_by_screen_name.is_some()
        && state.query_ids.tweet_detail.is_some()
    {
        return state.query_ids.clone();
    }
    match extract_query_ids(client, auth_token, ct0).await {
        Ok(ids) => {
            state.query_ids = ids.clone();
            ids
        }
        Err(e) => {
            log::warn!("x parser: queryId extraction failed, using fallbacks: {e}");
            // Cache the fallbacks too — they are constants, and without this
            // a flaky extraction re-fetches home + bundle for every feed and
            // for both operations of the same run.
            let fallback = QueryIds {
                user_tweets: Some(FALLBACK_USER_TWEETS_ID.to_string()),
                user_by_screen_name: Some(FALLBACK_USER_BY_SCREEN_NAME_ID.to_string()),
                tweet_detail: Some(FALLBACK_TWEET_DETAIL_ID.to_string()),
            };
            state.query_ids = fallback.clone();
            fallback
        }
    }
}

/// Resolve the profile for `handle`. The rest_id comes from the state cache
/// when present; the bio / avatar come fresh from `UserByScreenName` on every
/// call (one request — they ride along at no extra cost). A 404 means the
/// queryId went stale — invalidate and re-extract once before giving up.
async fn resolve_user_profile(
    client: &Client,
    auth_token: &str,
    ct0: &str,
    handle: &str,
    state: &mut XState,
) -> XResult<XUserProfile> {
    let ids = resolve_query_ids(client, auth_token, ct0, state).await;
    let query_id = ids
        .user_by_screen_name
        .clone()
        .ok_or_else(|| XError::Parse("queryId: no UserByScreenName id".into()))?;

    let mut body = get_text(
        client,
        &build_user_by_screen_name_url(handle, &query_id),
        &api_headers(auth_token, ct0),
    )
    .await;
    if matches!(&body, Err(XError::Upstream(404))) {
        state.query_ids.user_by_screen_name = None;
        let fresh = resolve_query_ids(client, auth_token, ct0, state).await;
        let fresh_id = fresh
            .user_by_screen_name
            .clone()
            .ok_or_else(|| XError::Parse("queryId: re-extraction found nothing".into()))?;
        body = get_text(
            client,
            &build_user_by_screen_name_url(handle, &fresh_id),
            &api_headers(auth_token, ct0),
        )
        .await;
    }
    let mut profile = parse_user_by_screen_name(&body?)?;
    match state.user_ids.get(handle) {
        // The cached id wins: handle→id is immutable, while a *response* id
        // could in principle be shadowed by a renamed handle's stale cache.
        Some(cached) => profile.rest_id = cached.clone(),
        None => {
            state
                .user_ids
                .insert(handle.to_string(), profile.rest_id.clone());
        }
    }
    Ok(profile)
}

/// Pause between per-article `TweetDetail` fetches within one timeline page.
pub const ARTICLE_DETAIL_THROTTLE_MS: u64 = 250;
/// Most article tweets a single timeline fetch enriches — a page of 20
/// routinely carries at most a few; the cap bounds worst-case latency when an
/// author publishes a run of articles. The rest enrich on the next cycle.
pub const ARTICLE_DETAILS_PER_PAGE: usize = 8;

/// Fetch one user's latest timeline page: profile + mapped tweets. This is
/// the parser's single entry point — the add flow, the refresh leg and the
/// settings "test connection" all funnel through it. Article tweets found on
/// the page are enriched with their full body afterwards (one `TweetDetail`
/// round-trip per new article, throttled and capped); a failed enrichment
/// keeps the title card and retries on a later cycle.
pub async fn fetch_user_tweets(
    client: &Client,
    auth_token: &str,
    ct0: &str,
    handle: &str,
    state: &mut XState,
) -> XResult<XUserPage> {
    let profile = resolve_user_profile(client, auth_token, ct0, handle, state).await?;
    let ids = resolve_query_ids(client, auth_token, ct0, state).await;
    let query_id = ids
        .user_tweets
        .clone()
        .ok_or_else(|| XError::Parse("queryId: no UserTweets id".into()))?;

    let mut body = get_text(
        client,
        &build_user_tweets_url(&profile.rest_id, &query_id),
        &api_headers(auth_token, ct0),
    )
    .await;
    if matches!(&body, Err(XError::Upstream(404))) {
        state.query_ids.user_tweets = None;
        let fresh = resolve_query_ids(client, auth_token, ct0, state).await;
        let fresh_id = fresh
            .user_tweets
            .clone()
            .ok_or_else(|| XError::Parse("queryId: re-extraction found nothing".into()))?;
        body = get_text(
            client,
            &build_user_tweets_url(&profile.rest_id, &fresh_id),
            &api_headers(auth_token, ct0),
        )
        .await;
    }
    let mut tweets =
        parse_user_tweets_json_with_profile(&body?, handle, Some(&profile.display_name))?;
    enrich_article_tweets(client, auth_token, ct0, handle, &mut tweets, state).await;
    Ok(XUserPage { profile, tweets })
}

/// Upgrade the page's article tweets with their full bodies (`TweetDetail`).
///
/// `handle`'s persisted enriched set is pruned to the ids of this page first
/// (per handle — one [`XState`] is shared across every X feed in a run, so a
/// flat set pruned per fetch would have each feed erase the others' marks).
/// Ids whose detail fetch resolved — with a body or with the answer "no
/// article here" — are marked enriched so a periodic refresh never
/// re-round-trips them; transport failures are not marked, so the next cycle
/// retries.
/// Pick this pass's article candidates for `handle` in rotation order, and
/// report how many the pass will examine. Pure — the network pass consumes
/// the selection and, whether or not the fetches succeed, advances the
/// persisted offset by `examined` (failures are never marked, so the rotation
/// is what keeps the articles behind persistent failures reachable).
/// Returns an empty selection when there is nothing pending.
fn select_enrichment_candidates(
    state: &XState,
    handle: &str,
    tweets: &[XTweet],
) -> (Vec<usize>, u32) {
    let enriched = state.enriched_for(handle);
    let candidates: Vec<usize> = tweets
        .iter()
        .enumerate()
        .filter(|(_, t)| t.is_article && !enriched.contains(&t.id))
        .map(|(i, _)| i)
        .collect();
    if candidates.is_empty() {
        return (Vec::new(), 0);
    }
    // Rotate the pass start: the first `start` candidates were examined last
    // pass (their failures re-queued at the front every cycle would starve
    // the tail). Walking from the persisted offset gives the articles behind
    // the failures their turn while the per-page cap still bounds the pass.
    let start = (state.next_enrich_start(handle) as usize) % candidates.len();
    let mut rotated: Vec<usize> = candidates[start..]
        .iter()
        .chain(candidates[..start].iter())
        .copied()
        .collect();
    rotated.truncate(ARTICLE_DETAILS_PER_PAGE);
    let examined = rotated.len() as u32;
    (rotated, examined)
}

async fn enrich_article_tweets(
    client: &Client,
    auth_token: &str,
    ct0: &str,
    handle: &str,
    tweets: &mut [XTweet],
    state: &mut XState,
) {
    // Pending candidates decide whether the rotation offset survives the
    // prune: with article candidates still on the page (this pass's selection
    // is computed below), the offset must outlive an all-failing pass.
    let page_ids: Vec<&str> = tweets.iter().map(|t| t.id.as_str()).collect();
    let pending_before_prune = {
        let done_before = state.enriched_for(handle);
        tweets
            .iter()
            .any(|t| t.is_article && !done_before.contains(&t.id))
    };
    state.prune_enriched_to_page(handle, &page_ids, pending_before_prune);

    let (rotated, examined) = select_enrichment_candidates(state, handle, tweets);

    for (fetched, index) in rotated.into_iter().enumerate() {
        if fetched >= ARTICLE_DETAILS_PER_PAGE {
            break;
        }
        if fetched > 0 {
            tokio::time::sleep(Duration::from_millis(ARTICLE_DETAIL_THROTTLE_MS)).await;
        }
        let tweet = &mut tweets[index];
        if enrich_one_article(client, auth_token, ct0, handle, tweet, state).await {
            state.mark_enriched(handle, &tweet.id);
        }
    }
    state.advance_enrich_start(handle, examined);
}

/// One `TweetDetail` round-trip for one article tweet. `true` when the tweet
/// was settled (enriched, or confirmed to carry no article) — either way it
/// must not be retried; `false` on a transport/shape failure that a later
/// cycle may recover from. A stale queryId (404) re-extracts and retries once,
/// the same pattern the timeline fetches use.
async fn enrich_one_article(
    client: &Client,
    auth_token: &str,
    ct0: &str,
    handle: &str,
    tweet: &mut XTweet,
    state: &mut XState,
) -> bool {
    let ids = resolve_query_ids(client, auth_token, ct0, state).await;
    let Some(query_id) = ids.tweet_detail.clone() else {
        return false;
    };
    let mut body = get_text(
        client,
        &build_tweet_detail_url(&tweet.id, &query_id),
        &api_headers(auth_token, ct0),
    )
    .await;
    if matches!(&body, Err(XError::Upstream(404))) {
        state.query_ids.tweet_detail = None;
        let fresh = resolve_query_ids(client, auth_token, ct0, state).await;
        let Some(fresh_id) = fresh.tweet_detail.clone() else {
            return false;
        };
        body = get_text(
            client,
            &build_tweet_detail_url(&tweet.id, &fresh_id),
            &api_headers(auth_token, ct0),
        )
        .await;
    }
    let Ok(body) = body else {
        log::warn!(
            "x parser: article fetch failed for @{handle} tweet {}",
            tweet.id
        );
        return false;
    };
    match parse_tweet_detail_json(&body, &tweet.id) {
        Ok(Some(article)) => {
            apply_article_body(tweet, article);
            true
        }
        Ok(None) => {
            // No article behind this tweet (a bare permalink share whose
            // target has none, a deleted article…) — settled, keep the card.
            true
        }
        Err(e) => {
            log::warn!(
                "x parser: article parse failed for @{handle} tweet {}: {e}",
                tweet.id
            );
            false
        }
    }
}

/* ── tests ───────────────────────────────────────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_html_from(url: &str) -> Option<String> {
        // Mirror production: the scheme-less case is prepended by the caller
        // (`normalize_source` → `discovery::normalize_query_url`).
        let with_scheme = crate::ingestion::discovery::normalize_query_url(url);
        Url::parse(&with_scheme)
            .ok()
            .and_then(|u| normalize_x_url(&u))
    }

    #[test]
    fn profile_urls_normalize_to_canonical_feed_url() {
        assert_eq!(
            parse_html_from("https://x.com/jack").as_deref(),
            Some("https://x.com/jack")
        );
        // Case-insensitive: one account, one feed row.
        assert_eq!(
            parse_html_from("https://x.com/JACK").as_deref(),
            Some("https://x.com/jack")
        );
        // twitter.com and the www/mobile prefixes all map onto x.com.
        assert_eq!(
            parse_html_from("https://twitter.com/jack").as_deref(),
            Some("https://x.com/jack")
        );
        assert_eq!(
            parse_html_from("https://www.x.com/jack").as_deref(),
            Some("https://x.com/jack")
        );
        assert_eq!(
            parse_html_from("https://mobile.twitter.com/jack").as_deref(),
            Some("https://x.com/jack")
        );
        // Scheme-less and trailing-slash forms still normalize.
        assert_eq!(
            parse_html_from("x.com/jack").as_deref(),
            Some("https://x.com/jack")
        );
        assert_eq!(
            parse_html_from("https://x.com/jack/").as_deref(),
            Some("https://x.com/jack")
        );
    }

    #[test]
    fn non_profile_urls_do_not_normalize() {
        assert_eq!(parse_html_from("https://x.com/jack/status/123"), None);
        assert_eq!(parse_html_from("https://x.com/i/lists/1"), None);
        assert_eq!(
            parse_html_from("https://x.com/intent/follow?screen_name=x"),
            None
        );
        assert_eq!(parse_html_from("https://x.com/home"), None);
        assert_eq!(parse_html_from("https://x.com/explore"), None);
        assert_eq!(parse_html_from("https://x.com/"), None);
        assert_eq!(parse_html_from("https://example.com/jack"), None);
        assert_eq!(parse_html_from("https://x.com/jack/art"), None);
        // Not a syntactically valid handle.
        assert_eq!(parse_html_from("https://x.com/has%20space"), None);
        assert_eq!(
            parse_html_from("https://x.com/thishandleiswaytoolongforx"),
            None
        );
    }

    #[test]
    fn feed_urls_round_trip_to_handles() {
        assert_eq!(
            handle_from_feed_url("https://x.com/jack"),
            Some("jack".into())
        );
        assert_eq!(handle_from_feed_url("https://x.com/jack/status/1"), None);
        assert_eq!(handle_from_feed_url("https://twitter.com/jack"), None);
        assert_eq!(handle_from_feed_url("not a url"), None);
    }

    #[test]
    fn handle_input_accepts_bare_at_and_url_forms() {
        assert_eq!(sanitize_handle_input(" jack "), Some("jack".into()));
        assert_eq!(sanitize_handle_input("@Jack"), Some("jack".into()));
        assert_eq!(
            sanitize_handle_input("https://x.com/Jack/").as_deref(),
            Some("jack")
        );
        assert_eq!(sanitize_handle_input("x.com/jack"), Some("jack".into()));
        assert_eq!(
            sanitize_handle_input("https://x.com/jack?foo=bar"),
            Some("jack".into())
        );
        assert_eq!(sanitize_handle_input(""), None);
        assert_eq!(sanitize_handle_input("@has space"), None);
    }

    #[test]
    fn graphql_urls_embed_encoded_variables_and_features() {
        let url = build_user_tweets_url("44196397", "QID");
        assert!(url.starts_with("https://x.com/i/api/graphql/QID/UserTweets?"));
        assert!(url.contains("userId%22%3A%2244196397%22"));
        assert!(url.contains("count%22%3A20"));
        assert!(url.contains("&features="));
        assert!(url.contains("longform_notetweets_inline_media_enabled"));

        let url = build_user_by_screen_name_url("jack", "QID");
        assert!(url.starts_with("https://x.com/i/api/graphql/QID/UserByScreenName?"));
        assert!(url.contains("screen_name%22%3A%22jack%22"));
    }

    #[test]
    fn detect_source_type_classifies_profile_urls_as_parser_served() {
        use crate::ingestion::parse::detect_source_type;
        use crate::models::SourceType;
        assert_eq!(detect_source_type("https://x.com/jack"), SourceType::X);
        assert_eq!(
            detect_source_type("https://twitter.com/jack"),
            SourceType::X
        );
        // Permalinks are not profiles — they stay generic.
        assert_eq!(
            detect_source_type("https://x.com/jack/status/1"),
            SourceType::Rss
        );
    }

    #[test]
    fn main_bundle_url_is_extracted_from_home_html() {
        let html = r#"<script src="https://abs.twimg.com/responsive-web/client-web/main.aBc_-123.js" defer></script>"#;
        let url = find_main_bundle_url(html).unwrap();
        assert_eq!(
            url,
            "https://abs.twimg.com/responsive-web/client-web/main.aBc_-123.js"
        );
        assert_eq!(find_main_bundle_url("<script src=\"/no/bundle.js\">"), None);
    }

    #[test]
    fn query_ids_are_extracted_from_both_bundle_argument_orders() {
        let bundle = r#"x=queryId:"AAAA1111",operationName:"UserTweets",a=1;register({operationName:"UserByScreenName",queryId:"BBBB2222"})"#;
        let ids = extract_query_ids_from_bundle(bundle).unwrap();
        assert_eq!(ids.user_tweets.as_deref(), Some("AAAA1111"));
        assert_eq!(ids.user_by_screen_name.as_deref(), Some("BBBB2222"));
        // Missing operations fall back to the pinned ids.
        let ids = extract_query_ids_from_bundle("nothing here").unwrap();
        assert_eq!(ids.user_tweets.as_deref(), Some(FALLBACK_USER_TWEETS_ID));
        assert_eq!(
            ids.user_by_screen_name.as_deref(),
            Some(FALLBACK_USER_BY_SCREEN_NAME_ID)
        );
        // Target operation is NOT the first registration in forward order, and
        // multi-byte UTF-8 characters near the 400-byte window boundary do not panic.
        let pad = "中".repeat(150);
        let later_bundle = format!(
            r#"register({{queryId:"OTHER000",operationName:"OtherOp"}});register({{queryId:"TARGET111",operationName:"UserTweets"}});register({{operationName:"TweetDetail",queryId:"TARGET222",extra:"{pad}"}})"#
        );
        let ids2 = extract_query_ids_from_bundle(&later_bundle).unwrap();
        assert_eq!(ids2.user_tweets.as_deref(), Some("TARGET111"));
        assert_eq!(ids2.tweet_detail.as_deref(), Some("TARGET222"));
    }

    #[test]
    fn user_by_screen_name_parses_profile_metadata() {
        let body = r#"{"data":{"user":{"result":{"__typename":"User","rest_id":"44196397","core":{"name":"Elon Musk"},"profile_bio":{"description":"bio here"},"avatar":{"image_url":"https://pbs.twimg.com/profile_images/x_normal.jpg"}}}}}"#;
        let profile = parse_user_by_screen_name(body).unwrap();
        assert_eq!(profile.rest_id, "44196397");
        assert_eq!(profile.display_name, "Elon Musk");
        assert_eq!(profile.bio.as_deref(), Some("bio here"));
        assert_eq!(
            profile.avatar.as_deref(),
            Some("https://pbs.twimg.com/profile_images/x_normal.jpg")
        );
    }

    #[test]
    fn user_by_screen_name_maps_auth_and_availability_errors() {
        let auth = r#"{"errors":[{"code":32,"message":"Could not authenticate you."}]}"#;
        assert!(matches!(parse_user_by_screen_name(auth), Err(XError::Auth)));
        let gone = r#"{"data":{"user":{"result":{"__typename":"UserUnavailable"}}}}"#;
        assert!(matches!(
            parse_user_by_screen_name(gone),
            Err(XError::Unavailable(_))
        ));
    }

    #[test]
    fn dates_round_trip_from_both_sources() {
        assert_eq!(
            tweet_created_at_to_rfc3339("Sun Sep 13 06:17:25 +0000 2026").as_deref(),
            Some("2026-09-13T06:17:25+00:00")
        );
        assert_eq!(tweet_created_at_to_rfc3339("nonsense"), None);
        // 1758132000000000000 >> 22 + epoch — a known tweet id's timestamp.
        assert!(tweet_snowflake_to_rfc3339("1758132000000000000").is_some());
        assert_eq!(tweet_snowflake_to_rfc3339("not-a-number"), None);
        assert_eq!(tweet_snowflake_to_rfc3339("-5"), None);
    }

    /// One timeline with: a text+link tweet, a photo tweet, a video tweet
    /// (two mp4 variants — the high-bitrate one must win), a tombstone and
    /// a cursor entry. Generated as compact JSON to keep the braces honest.
    const USER_TWEETS_FIXTURE: &str = r#"{"data": {"user": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "timeline_v2": {"timeline": {"instructions": [{"type": "TimelineAddEntries", "entries": [{"entryId": "tweet-111", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "111", "legacy": {"full_text": "hello https://t.co/abc world", "created_at": "Sun Sep 13 06:17:25 +0000 2026", "entities": {"urls": [{"url": "https://t.co/abc", "expanded_url": "https://example.com/page", "indices": [6, 22]}]}}}}}}}, {"entryId": "tweet-222", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "222", "legacy": {"full_text": "pic https://t.co/pic", "created_at": "Sun Sep 13 06:17:26 +0000 2026", "entities": {}, "extended_entities": {"media": [{"type": "photo", "media_url_https": "https://pbs.twimg.com/media/abc.jpg", "url": "https://t.co/pic", "indices": [4, 20]}]}}}}}}}, {"entryId": "tweet-333", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "333", "legacy": {"full_text": "watch https://t.co/vid", "created_at": "Sun Sep 13 06:17:27 +0000 2026", "entities": {}, "extended_entities": {"media": [{"type": "video", "media_url_https": "https://pbs.twimg.com/media/vid.jpg", "url": "https://t.co/vid", "indices": [6, 22], "video_info": {"variants": [{"content_type": "video/mp4", "bitrate": 632000, "url": "https://video.twimg.com/low.mp4"}, {"content_type": "video/mp4", "bitrate": 2176000, "url": "https://video.twimg.com/high.mp4"}, {"content_type": "application/x-mpegURL", "url": "https://video.twimg.com/playlist.m3u8"}]}}]}}}}}}}, {"entryId": "tweet-444", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "TweetTombstone", "tombstone": {}}}}}}, {"entryId": "cursor-bottom-0", "content": {"entryType": "TimelineTimelineCursor", "value": "the-cursor"}}]}]}}}}}}"#;

    #[test]
    fn user_tweets_parse_into_mapped_articles() {
        let tweets = parse_user_tweets_json(USER_TWEETS_FIXTURE, "jack").unwrap();
        assert_eq!(tweets.len(), 3);

        // Text tweet: a card whose head names the author and links the exact
        // tweet, and whose body resolves the t.co link to its expanded_url.
        let t = &tweets[0];
        assert_eq!(t.id, "111");
        assert_eq!(t.handle, "jack");
        assert_eq!(t.url, "https://x.com/jack/status/111");
        assert!(t.content_html.starts_with(r#"<div class="x-tweet">"#));
        assert!(
            t.content_html
                .contains(r#"<span class="x-handle">@jack</span>"#)
        );
        assert!(t.content_html.contains(
            r#"<a class="x-permalink" href="https://x.com/jack/status/111">2026-09-13</a>"#
        ));
        assert!(t.content_html.contains(
            r#"<div class="x-tweet-body">hello <a href="https://example.com/page" data-orig-text="https://t.co/abc">https://example.com/page</a> world</div>"#
        ));
        // The short link survives only as the re-anchoring mapping, never as
        // visible body text.
        assert!(t
            .content_html
            .contains(r#"data-orig-text="https://t.co/abc""#));
        assert!(!t.content_html.contains(">https://t.co/abc<"));
        // Only who-posted-what: no duplicated title/handle line inside the body.
        assert!(!t.content_html.contains("x-chip"));
        assert!(t.content_html.ends_with("</div>"));
        assert_eq!(t.text, "hello https://example.com/page world");
        assert_eq!(t.published_at.as_deref(), Some("2026-09-13T06:17:25+00:00"));
        assert!(t.image_url.is_none());

        // Photo tweet: media placeholder dropped from text, <img> appended.
        let t = &tweets[1];
        assert!(!t.content_html.contains("t.co/pic"));
        assert!(
            t.content_html
                .contains(r#"<img src="https://pbs.twimg.com/media/abc.jpg""#)
        );
        assert_eq!(t.text, "pic");
        assert_eq!(
            t.image_url.as_deref(),
            Some("https://pbs.twimg.com/media/abc.jpg")
        );

        // Video tweet: highest-bitrate mp4 wins; m3u8 ignored.
        let t = &tweets[2];
        assert!(
            t.content_html
                .contains(r#"<video src="https://video.twimg.com/high.mp4""#)
        );
        assert_eq!(
            t.video_url.as_deref(),
            Some("https://video.twimg.com/high.mp4")
        );
    }

    #[test]
    fn user_tweets_map_graphql_auth_errors() {
        let body = r#"{"errors":[{"code":239,"message":"Bad guest token."}]}"#;
        assert!(matches!(
            parse_user_tweets_json(body, "jack"),
            Err(XError::Auth)
        ));
        let gone = r#"{"data":{"user":{"result":{"__typename":"UserUnavailable"}}}}"#;
        assert!(matches!(
            parse_user_tweets_json(gone, "jack"),
            Err(XError::Unavailable(_))
        ));
    }

    #[test]
    fn quoted_tweets_read_the_nested_shape() {
        let body = r#"{"data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [{"type": "TimelineAddEntries", "entries": [{"entryId": "tweet-555", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "tweet": {"rest_id": "555", "legacy": {"full_text": "nested text", "created_at": "Sun Sep 13 06:17:28 +0000 2026", "entities": {}}}}}}}}]}]}}}}}}"#;
        let tweets = parse_user_tweets_json(body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        assert_eq!(tweets[0].id, "555");
        assert!(
            tweets[0]
                .content_html
                .contains(r#"<div class="x-tweet-body">nested text</div>"#)
        );
    }

    /// A retweet entry: the timeline entry belongs to the retweeter, the
    /// forwarded tweet rides under `retweeted_status_result`.
    fn retweet_fixture() -> String {
        // Generated as compact JSON so the payload is valid by construction.
        r#"{"data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [{"type": "TimelineAddEntries", "entries": [{"entryId": "tweet-800", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "800", "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "jack"}}}}, "legacy": {"full_text": "RT @OrigAuthor: original words https://t.co/orig", "created_at": "Sun Sep 13 06:20:00 +0000 2026", "entities": {}, "retweeted_status_result": {"result": {"rest_id": "900", "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "OrigAuthor"}}}}, "legacy": {"full_text": "original words https://t.co/orig", "created_at": "Sat Sep 12 10:00:00 +0000 2026", "entities": {"urls": [{"url": "https://t.co/orig", "expanded_url": "https://example.com/orig", "indices": [15, 32]}]}, "extended_entities": {"media": [{"type": "photo", "media_url_https": "https://pbs.twimg.com/media/orig.jpg", "url": "https://t.co/orig", "indices": [15, 32]}]}}}}}}}}}}]}]}}}}}}"#.to_string()
    }

    #[test]
    fn retweets_attribute_the_original_tweet_instead_of_rt_text() {
        let tweets = parse_user_tweets_json(&retweet_fixture(), "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];

        // The retweeter owns the entry, marked with the RT chip...
        assert!(t.content_html.contains(r#"<span class="x-chip">RT</span>"#));
        assert!(
            t.content_html
                .contains(r#"<span class="x-handle">@jack</span>"#)
        );
        assert!(t.retweeted.is_some());
        // ...and the redundant "RT @...: " body is gone: exactly one body
        // renders, and it is the nested one.
        assert_eq!(t.content_html.matches("x-tweet-body").count(), 1);
        assert!(!t.content_html.contains("RT @OrigAuthor:"));

        // The nested block says whose tweet it is, links that exact tweet, and
        // carries the original content.
        let nested = t.retweeted.as_ref().unwrap();
        assert_eq!(nested.id, "900");
        assert_eq!(nested.handle.as_deref(), Some("origauthor"));
        assert_eq!(nested.author_name.as_deref(), Some("Display Name"));
        assert_eq!(nested.url, "https://x.com/origauthor/status/900");
        assert!(t.content_html.contains(r#"<blockquote class="x-quote">"#));
        assert!(
            t.content_html
                .contains(r#"href="https://x.com/origauthor/status/900">2026-09-12</a>"#)
        );
        assert!(
            t.content_html
                .contains(r#"original words <a href="https://example.com/orig" data-orig-text="https://t.co/orig">"#)
        );

        // The list snippet and thumbnail follow the visible content.
        assert_eq!(t.text, "original words https://example.com/orig");
        assert_eq!(
            t.image_url.as_deref(),
            Some("https://pbs.twimg.com/media/orig.jpg")
        );
    }

    #[test]
    fn quotes_render_the_commentary_above_the_quoted_tweet() {
        let body = r#"{"data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [{"type": "TimelineAddEntries", "entries": [{"entryId": "tweet-778", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "778", "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "jack"}}}}, "legacy": {"full_text": "my commentary", "created_at": "Sun Sep 13 06:30:00 +0000 2026", "entities": {}, "quoted_status_result": {"result": {"rest_id": "777", "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Quoted Person"}, "legacy": {"screen_name": "quotedperson"}}}}, "legacy": {"full_text": "quoted words", "created_at": "Fri Sep 11 08:00:00 +0000 2026", "entities": {}}}}}}}}}}]}]}}}}}}"#;
        let tweets = parse_user_tweets_json(body, "jack").unwrap();
        let t = &tweets[0];
        assert!(t.retweeted.is_none());
        assert_eq!(
            t.quoted.as_ref().unwrap().handle.as_deref(),
            Some("quotedperson")
        );
        // The author's own words stay visible above the quoted block.
        assert_eq!(t.content_html.matches("x-tweet-body").count(), 2);
        assert!(t.content_html.contains("my commentary"));
        assert!(
            t.content_html
                .contains(r#"href="https://x.com/quotedperson/status/777">2026-09-11</a>"#)
        );
        // A quote is not a retweet: no RT chip, and the snippet keeps the
        // author's commentary.
        assert!(!t.content_html.contains("x-chip"));
        assert_eq!(t.text, "my commentary");
    }

    #[test]
    fn note_tweets_render_the_full_inline_body() {
        // A long-form note: `legacy.full_text` is the "Show more" truncation,
        // while the full body rides inline in `note_tweet`. Entities are
        // UTF-16-indexed into the FULL text, so the fixture computes them
        // instead of hand-counting astral offsets.
        let u16len = |s: &str| s.chars().map(char::len_utf16).sum::<usize>() as u64;
        let head = "前二百八十字，此处开始截断 ";
        let tail = "——第 281 字之后的完整正文，emoji 😀 在其中 ";
        let link = json!({
            "url": "https://t.co/long",
            "expanded_url": "https://example.com/long",
            "indices": [u16len(head), u16len(head) + 17]
        });
        let pic_start = u16len(head) + 17 + 1 + u16len(tail);
        let pic = json!({
            "url": "https://t.co/pic",
            "media_url_https": "https://pbs.twimg.com/media/note.jpg",
            "type": "photo",
            "indices": [pic_start, pic_start + 16]
        });
        let full = format!("{head}https://t.co/long\n{tail}https://t.co/pic");
        let truncated = format!("{head}https://t.co/long");
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-900", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "900",
                        "legacy": {
                            "full_text": truncated,
                            "created_at": "Sun Sep 13 07:00:00 +0000 2026",
                            "entities": {"urls": [link.clone()]},
                            "extended_entities": {"media": [pic.clone()]}
                        },
                        "note_tweet": {"note_tweet_results": {"result": {
                            "id": "NOTE",
                            "text": full,
                            "entity_set": {"urls": [link], "media": [pic]}
                        }}}
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];
        // The body is the full note text — the truncation never leaks in.
        assert!(t.content_html.contains("第 281 字之后的完整正文"));
        assert!(t.content_html.contains("😀"));
        assert!(t.content_html.contains(
            r#"<a href="https://example.com/long" data-orig-text="https://t.co/long">https://example.com/long</a>"#
        ));
        assert!(!t.content_html.contains(">https://t.co/long<"));
        // The trailing t.co media placeholder is dropped from the text and
        // the photo renders below instead — once, with no leftover leading char.
        assert!(!t.content_html.contains("t.co/pic"));
        assert!(!t.content_html.contains("在其中 h"));
        assert!(!t.text.contains("在其中 h"));
        assert_eq!(
            t.content_html
                .matches(r#"<img src="https://pbs.twimg.com/media/note.jpg""#)
                .count(),
            1
        );
        assert_eq!(
            t.image_url.as_deref(),
            Some("https://pbs.twimg.com/media/note.jpg")
        );
        // The snippet reads the full note, links expanded.
        assert!(t.text.contains("第 281 字之后的完整正文"));
        assert!(t.text.contains("https://example.com/long"));
        assert!(!t.text.contains("t.co/pic"));
    }

    #[test]
    fn note_tweets_without_entity_media_find_legacy_placeholders_by_search() {
        // A note payload whose entity_set carries no `media` list: the t.co
        // placeholder still drops, located in the note text by string search.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-901", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "901",
                        "legacy": {
                            "full_text": "note truncated https://t.co/pic",
                            "created_at": "Sun Sep 13 07:10:00 +0000 2026",
                            "entities": {"media": [{"url": "https://t.co/pic", "indices": [14, 30]}]},
                            "extended_entities": {"media": [
                                {"url": "https://t.co/pic", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/fallback.jpg"}
                            ]}
                        },
                        "note_tweet": {"note_tweet_results": {"result": {
                            "id": "NOTE2",
                            "text": "note full text with the same https://t.co/pic inside",
                            "entity_set": {"urls": []}
                        }}}
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let t = &tweets[0];
        assert!(t.content_html.contains("note full text"));
        assert!(!t.content_html.contains("t.co/pic"));
        assert!(
            t.content_html
                .contains(r#"<img src="https://pbs.twimg.com/media/fallback.jpg""#)
        );
        assert_eq!(
            t.image_url.as_deref(),
            Some("https://pbs.twimg.com/media/fallback.jpg")
        );
    }

    #[test]
    fn article_tweets_render_as_the_linked_title() {
        // An X "Article": no inline text (just the permalink t.co), the card
        // is the article title.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-902", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "902",
                        "article": {"article_results": {"result": {
                            "__typename": "TweetArticle",
                            "title": "深度长文：一篇真正读得完的文章"
                        }}},
                        "legacy": {
                            "full_text": "https://t.co/article",
                            "created_at": "Sun Sep 13 07:20:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/article", "expanded_url": "https://x.com/i/article/123", "indices": [0, 20]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let t = &tweets[0];
        // The title is the card and the snippet — the bare link never reads
        // as content.
        assert!(t.content_html.contains(
            r#"<a href="https://x.com/jack/status/902">深度长文：一篇真正读得完的文章</a>"#
        ));
        assert_eq!(t.text, "深度长文：一篇真正读得完的文章");
    }

    #[test]
    fn real_commentary_is_never_replaced_by_an_article_title() {
        // An article quote WITH the author's own words keeps the words as the
        // body and the snippet — the title path is for link-only payloads.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-903", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "903",
                        "article": {"article_results": {"result": {"__typename": "TweetArticle", "title": "标题"}}},
                        "legacy": {
                            "full_text": "我自己的推荐语",
                            "created_at": "Sun Sep 13 07:30:00 +0000 2026",
                            "entities": {}
                        }
                    }}}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let t = &tweets[0];
        assert!(t.content_html.contains("我自己的推荐语"));
        assert!(
            !t.content_html
                .contains("<a href=\"https://x.com/jack/status/903\">标题</a>")
        );
        assert_eq!(t.text, "我自己的推荐语");
    }

    #[test]
    fn prose_attached_to_the_article_link_is_not_link_only() {
        // `https://t.co/article，推荐阅读` has no whitespace after the
        // link, but the URL entity only covers the link — the trailing prose
        // is the author's commentary and must survive (no title swap).
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-904", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "904",
                        "article": {"article_results": {"result": {"__typename": "TweetArticle", "title": "标题"}}},
                        "legacy": {
                            "full_text": "https://t.co/article，推荐阅读",
                            "created_at": "Sun Sep 13 07:40:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/article", "expanded_url": "https://x.com/i/article/123", "indices": [0, 20]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let t = &tweets[0];
        assert!(t.text.contains("推荐阅读"));
        assert!(
            !t.content_html
                .contains("<a href=\"https://x.com/jack/status/904\">标题</a>")
        );
    }

    #[test]
    fn wrapped_tweets_resolve_note_and_author_from_the_inner_object() {
        // The `result.tweet` wrapper: note body, rest_id and author all live
        // on the inner object — reading them off the outer one silently
        // degrades to the truncated legacy text.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-905", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "tweet": {
                            "__typename": "Tweet",
                            "rest_id": "905",
                            "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "jack"}}}},
                            "legacy": {"full_text": "截断的开头", "created_at": "Sun Sep 13 07:50:00 +0000 2026", "entities": {}},
                            "note_tweet": {"note_tweet_results": {"result": {
                                "id": "NOTE3",
                                "text": "wrapped 的完整长文正文，远超截断长度",
                                "entity_set": {"urls": []}
                            }}}
                    }}}}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];
        assert_eq!(t.id, "905");
        assert!(t.content_html.contains("wrapped 的完整长文正文"));
        assert!(!t.content_html.contains("截断的开头"));
        assert!(
            t.content_html
                .contains(r#"<span class="x-handle">@jack</span>"#)
        );
        assert_eq!(t.url, "https://x.com/jack/status/905");
    }

    #[test]
    fn empty_media_urls_do_not_hang_the_placeholder_search() {
        // A legacy media entity with an empty `url`: the string-search
        // fallback must skip it (`find("")` would match forever).
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-906", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "906",
                        "legacy": {
                            "full_text": "note body",
                            "created_at": "Sun Sep 13 08:00:00 +0000 2026",
                            "entities": {"media": [{"url": "", "indices": [0, 1]}]},
                            "extended_entities": {"media": [{"url": "", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/x.jpg"}]}
                        },
                        "note_tweet": {"note_tweet_results": {"result": {
                            "id": "NOTE4",
                            "text": "note body with an empty placeholder source",
                            "entity_set": {"urls": []}
                        }}}
                    }}}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        assert!(tweets[0].text.contains("note body"));
    }

    #[test]
    fn retweeting_an_article_renders_the_linked_title_in_the_nested_card() {
        // The nested article tweet follows the top-level rules: bare
        // permalink + article title renders the linked title card, and the
        // retweet snippet reads the title instead of a bare t.co link.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-907", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "907",
                        "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "jack"}}}},
                        "legacy": {
                            "full_text": "RT @orig: https://t.co/art",
                            "created_at": "Sun Sep 13 08:10:00 +0000 2026",
                            "entities": {},
                            "retweeted_status_result": {"result": {
                                "rest_id": "900",
                                "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Orig Name"}, "legacy": {"screen_name": "origauthor"}}}},
                                "article": {"article_results": {"result": {"__typename": "TweetArticle", "title": "原文标题"}}},
                                "legacy": {
                                    "full_text": "https://t.co/art",
                                    "created_at": "Sat Sep 12 10:00:00 +0000 2026",
                                    "entities": {"urls": [{"url": "https://t.co/art", "expanded_url": "https://x.com/origauthor/status/900", "indices": [0, 16]}]}
                                }
                            }}}
                        },
                    }}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];
        let nested = t.retweeted.as_ref().unwrap();
        assert_eq!(nested.id, "900");
        assert!(
            nested
                .content_html
                .contains("<a href=\"https://x.com/origauthor/status/900\">原文标题</a>")
        );
        assert!(!nested.content_html.contains("t.co/art"));
        assert_eq!(t.text, "原文标题");
    }

    #[test]
    fn article_with_empty_text_still_renders_the_title_card() {
        // An article payload with no text at all: the entry is kept (the
        // article is the content) and the title card renders — the empty
        // text must not blank the card down to author and date.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-908", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "908",
                        "article": {"article_results": {"result": {"__typename": "TweetArticle", "title": "空正文标题"}}},
                        "legacy": {
                            "full_text": "",
                            "created_at": "Sun Sep 13 08:20:00 +0000 2026",
                            "entities": {}
                        }
                    }}}}
                    }
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        println!("DEBUG empty-article tweets: {:?}", tweets.len());
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];
        assert_eq!(t.text, "空正文标题");
        assert!(
            t.content_html
                .contains("<a href=\"https://x.com/jack/status/908\">空正文标题</a>")
        );
    }

    #[test]
    fn extended_entities_placeholders_are_dropped_from_note_text() {
        // A note without an entity_set.media list whose attachment lives
        // only in legacy extended_entities: the string-search fallback must
        // find the t.co placeholder there too, or the card renders both the
        // image and the raw link.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-909", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "909",
                        "legacy": {
                            "full_text": "note body https://t.co/pic",
                            "created_at": "Sun Sep 13 08:30:00 +0000 2026",
                            "entities": {},
                            "extended_entities": {"media": [{"url": "https://t.co/pic", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/only-ext.jpg"}]}
                        },
                        "note_tweet": {"note_tweet_results": {"result": {
                            "id": "NOTE5",
                            "text": "note body with the picture https://t.co/pic inline",
                            "entity_set": {"urls": []}
                        }}}
                    }}}}}
                ]}
            ]}}}}}}
        )
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert_eq!(tweets.len(), 1);
        let t = &tweets[0];
        assert!(!t.content_html.contains("t.co/pic"));
        assert!(!t.text.contains("t.co/pic"));
        assert!(
            t.content_html
                .contains(r#"<img src="https://pbs.twimg.com/media/only-ext.jpg""#)
        );
    }

    #[test]
    fn tweet_to_article_keeps_the_card_markup_after_sanitizing() {
        let tweets = parse_user_tweets_json(&retweet_fixture(), "jack").unwrap();
        let article = tweet_to_article(&tweets[0]);
        let html = article.content_html.as_deref().unwrap();
        // The parser sanitizer keeps the x-* classes (that is what makes the
        // card stylable) while the generic feed sanitizer would drop them.
        assert!(html.contains(r#"class="x-tweet""#));
        assert!(html.contains(r#"class="x-quote""#));
        assert!(!html.contains("<script"));
        // Title uses the author's display name; the card carries the full authorship.
        assert_eq!(article.title, "Display Name");
        assert_eq!(article.guid, "800");
        assert!(article.enclosures.is_empty());
    }

    #[test]
    fn char_indices_survive_emoji() {
        // X's `entities.urls[].indices` are Unicode code-point (char) offsets:
        // 😀 is 1 code point (4 UTF-8 bytes, 2 UTF-16 units).
        // Code-point map of "😀 hi there": 😀=0, ' '=1, h=2, i=3, ' '=4, …
        let full_text = "😀 hi there";
        let entities = vec![TextEntity {
            start: 2,
            end: 3,
            href: Some("https://example.com".into()),
        }];
        let html = render_tweet_html(full_text, &entities, &[]);
        assert!(html.starts_with("😀 <a href=\"https://example.com\">https://example.com</a>i there"));
        let text = tweet_plain_text(full_text, &entities);
        assert_eq!(text, "😀 https://example.comi there");

        // Regression from live payload: multiple astral emojis before a t.co
        // link must slice the exact t.co range rather than shifting left by the
        // extra UTF-16 surrogate units.
        let live_text = "感谢 @quanruzhuoxiu   ，我们持续发货🚢\n\n关注我们 👉 https://t.co/WtckFYQ20q";
        let live_entities = vec![TextEntity {
            start: 37,
            end: 60,
            href: Some("https://github.com/nexu-io/openmotion".into()),
        }];
        let live_html = render_tweet_html(live_text, &live_entities, &[]);
        assert!(live_html.contains(
            r#"关注我们 👉 <a href="https://github.com/nexu-io/openmotion" data-orig-text="https://t.co/WtckFYQ20q">https://github.com/nexu-io/openmotion</a>"#
        ));
        assert!(!live_html.contains(">https://t.co/WtckFYQ20q<"));
    }

    #[test]
    fn html_and_text_escape_untrusted_content() {
        let full_text = "<script>alert(1)</script> & \"quotes\"\nnext line";
        let html = render_tweet_html(full_text, &[], &[]);
        assert!(!html.contains("<script>"));
        assert!(html.contains("&lt;script&gt;"));
        assert!(html.contains("<br/>"));
    }

    #[test]
    fn best_video_variant_prefers_highest_bitrate_mp4() {
        let variants = serde_json::json!([
            {"content_type":"video/mp4","bitrate":632000,"url":"low.mp4"},
            {"content_type":"video/mp4","bitrate":2176000,"url":"high.mp4"},
            {"content_type":"application/x-mpegURL","url":"hls.m3u8"}
        ]);
        assert_eq!(best_video_variant(&variants).as_deref(), Some("high.mp4"));
        assert_eq!(best_video_variant(&serde_json::json!([])), None);
    }

    /// Minimal article-flagged tweet for the selection tests.
    fn article_tweet(id: &str) -> XTweet {
        XTweet {
            id: id.to_string(),
            handle: "jack".into(),
            author_name: None,
            content_html: String::new(),
            text: String::new(),
            url: format!("https://x.com/jack/status/{id}"),
            published_at: None,
            image_url: None,
            video_url: None,
            retweeted: None,
            quoted: None,
            is_article: true,
        }
    }

    #[test]
    fn enrichment_rotation_reaches_the_tail_across_passes() {
        // Nine article tweets, cap of eight: pass 1 examines 0..8 and every
        // fetch fails (nothing marked). The offset still advances by the
        // examined count, so pass 2 leads with the ninth article — the
        // persistent failures must not starve it.
        let mut state = XState::default();
        let tweets: Vec<XTweet> = (0..9).map(|i| article_tweet(&i.to_string())).collect();
        let page_ids: Vec<&str> = tweets.iter().map(|t| t.id.as_str()).collect();

        // Pass 1: nothing marked, offset advances past the examined window.
        let (rotated, examined) = select_enrichment_candidates(&state, "jack", &tweets);
        assert_eq!(rotated, vec![0, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(examined, 8);
        state.advance_enrich_start("jack", examined);
        // The all-failing pass left the set empty, but pending candidates
        // keep the entry — and with it the rotation offset — alive.
        state.prune_enriched_to_page("jack", &page_ids, true);
        assert_eq!(state.next_enrich_start("jack"), 8);

        // Pass 2: the ninth article is first in line, then the failed eight.
        let (rotated, examined) = select_enrichment_candidates(&state, "jack", &tweets);
        assert_eq!(rotated[0], 8);
        assert_eq!(rotated[1..], [0, 1, 2, 3, 4, 5, 6]);
        assert_eq!(examined, 8);

        // A pass under the cap advances by what it examined.
        let mut state = XState::default();
        let tweets: Vec<XTweet> = (0..3).map(|i| article_tweet(&i.to_string())).collect();
        let (rotated, examined) = select_enrichment_candidates(&state, "jack", &tweets);
        assert_eq!(rotated, vec![0, 1, 2]);
        assert_eq!(examined, 3);
        state.advance_enrich_start("jack", examined);
        // All settled: the selection is empty.
        for t in &tweets {
            state.mark_enriched("jack", &t.id);
        }
        let (rotated, examined) = select_enrichment_candidates(&state, "jack", &tweets);
        assert!(rotated.is_empty());
        assert_eq!(examined, 0);
    }

    #[test]
    fn state_round_trips_through_the_settings_table() {
        let conn = crate::db::test_conn();

        let mut state = XState::default();
        assert_eq!(state.query_ids.user_tweets, None);
        state.query_ids = QueryIds {
            user_tweets: Some("UT".into()),
            user_by_screen_name: Some("UB".into()),
            tweet_detail: Some("TD".into()),
        };
        state.user_ids.insert("jack".into(), "123".into());
        state.mark_enriched("jack", "902");
        state.mark_enriched("dick", "903");
        state.save(&conn);

        let loaded = XState::load(&conn);
        assert_eq!(loaded, state);
    }

    #[test]
    fn enriched_marks_are_scoped_and_pruned_per_handle() {
        let mut state = XState::default();
        state.mark_enriched("jack", "902");
        state.mark_enriched("dick", "903");

        // One handle's set is untouched by the other's presence…
        assert_eq!(
            state.enriched_for("jack"),
            std::collections::BTreeSet::from(["902".to_string()])
        );
        assert_eq!(
            state.enriched_for("dick"),
            std::collections::BTreeSet::from(["903".to_string()])
        );
        // …and an unknown handle has none.
        assert!(state.enriched_for("nope").is_empty());

        // Pruning one handle's set down to its current page leaves the other
        // handle's marks alone — a flat set pruned per fetch would have each
        // feed erase the others' marks.
        state.prune_enriched_to_page("jack", &["902"], false);
        state.prune_enriched_to_page("dick", &[], false);
        assert_eq!(
            state.enriched_for("jack"),
            std::collections::BTreeSet::from(["902".to_string()])
        );
        assert!(state.enriched_for("dick").is_empty());
        // The emptied entry disappears from the blob (no pending candidates).
        assert!(state.enriched_articles.get("dick").is_none());
        // Pruning an unknown handle is a no-op.
        state.prune_enriched_to_page("nope", &["x"], false);
        assert!(state.enriched_for("nope").is_empty());

        // With pending candidates on the page, an emptied set survives WITH
        // its rotation offset — dropping it would reset the rotation and
        // re-starve the articles behind persistently failing fetches.
        let mut state = XState::default();
        state.mark_enriched("jack", "gone");
        state.advance_enrich_start("jack", 8);
        assert_eq!(state.next_enrich_start("jack"), 8);
        state.prune_enriched_to_page("jack", &["902"], true);
        assert!(state.enriched_for("jack").is_empty());
        assert_eq!(state.next_enrich_start("jack"), 8);
        // Without pending candidates the entry is dropped together with it.
        state.prune_enriched_to_page("jack", &["902"], false);
        assert_eq!(state.next_enrich_start("jack"), 0);
    }

    #[test]
    fn query_ids_cover_tweet_detail() {
        // The bundle registers each pair adjacently — both argument orders
        // appear (the forward one first, the reverse one on UserByScreenName).
        let bundle = r#"x=queryId:"AAAA1111",operationName:"UserTweets",a=1;register({operationName:"UserByScreenName",queryId:"BBBB2222"},{operationName:"TweetDetail",queryId:"CCCC3333"})"#;
        let ids = extract_query_ids_from_bundle(bundle).unwrap();
        assert_eq!(ids.user_tweets.as_deref(), Some("AAAA1111"));
        assert_eq!(ids.user_by_screen_name.as_deref(), Some("BBBB2222"));
        assert_eq!(ids.tweet_detail.as_deref(), Some("CCCC3333"));
        // Missing operations fall back to the pinned ids — including TweetDetail.
        let ids = extract_query_ids_from_bundle("nothing here").unwrap();
        assert_eq!(ids.tweet_detail.as_deref(), Some(FALLBACK_TWEET_DETAIL_ID));
    }

    #[test]
    fn tweet_detail_url_carries_the_rich_content_state_toggle() {
        let url = build_tweet_detail_url("1000", "QID");
        assert!(url.starts_with("https://x.com/i/api/graphql/QID/TweetDetail?"));
        assert!(url.contains("focalTweetId%22%3A%221000%22"));
        assert!(url.contains("&features="));
        assert!(url.contains("articles_preview_enabled"));
        assert!(url.contains("&fieldToggles="));
        assert!(url.contains("withArticleRichContentState%22%3Atrue"));
    }

    /// A quote tweet in the *current* payload shape: `quoted_status_result`
    /// sits at the tweet-result level (verified live 2026-11), not under
    /// `legacy` where older generations carried it.
    #[test]
    fn quoted_tweets_read_the_result_level_shape() {
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-780", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "780",
                        "quoted_status_result": {"result": {
                            "rest_id": "779",
                            "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Quoted Person"}, "legacy": {"screen_name": "quotedperson"}}}},
                            "legacy": {
                                "full_text": "quoted words https://t.co/pic",
                                "created_at": "Fri Sep 11 08:00:00 +0000 2026",
                                "entities": {},
                                "extended_entities": {"media": [{"type": "photo", "media_url_https": "https://pbs.twimg.com/media/q.jpg", "url": "https://t.co/pic", "indices": [14, 30]}]}
                            }
                        }},
                        "legacy": {"full_text": "my commentary", "created_at": "Sun Sep 13 06:30:00 +0000 2026", "entities": {}}
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let t = &tweets[0];
        let quoted = t.quoted.as_ref().expect("result-level quote block");
        assert_eq!(quoted.id, "779");
        assert_eq!(quoted.handle.as_deref(), Some("quotedperson"));
        assert!(quoted.content_html.contains("quoted words"));
        // The quoted media renders inside the nested block, and the outer
        // commentary stays visible above it.
        assert!(
            t.content_html
                .contains(r#"<img src="https://pbs.twimg.com/media/q.jpg""#)
        );
        assert!(t.content_html.contains("my commentary"));
    }

    /// The pinned entry (`TimelinePinEntry`) carries its tweet one level
    /// deeper than timeline entries — and pinned tweets are often the
    /// author's flagship article.
    #[test]
    fn pinned_entry_is_ingested_like_a_timeline_entry() {
        let body = r#"{"data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
            {"type": "TimelinePinEntry", "entry": {"entryId": "tweet-960", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "960", "legacy": {"full_text": "pinned words", "created_at": "Sun Sep 13 09:00:00 +0000 2026", "entities": {}}}}}}}},
            {"type": "TimelineAddEntries", "entries": [
                {"entryId": "tweet-961", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {"__typename": "Tweet", "rest_id": "961", "legacy": {"full_text": "regular words", "created_at": "Sun Sep 13 09:10:00 +0000 2026", "entities": {}}}}}}}
            ]}
        ]}}}}}}"#;
        let tweets = parse_user_tweets_json(body, "jack").unwrap();
        assert_eq!(tweets.len(), 2);
        assert_eq!(tweets[0].id, "960");
        assert!(tweets[0].content_html.contains("pinned words"));
    }

    #[test]
    fn article_permalink_payload_flags_enrichment() {
        // The current article shape (verified live 2026-11): no `article`
        // object on the tweet at all, the body is a bare permalink to
        // `x.com/i/article/<id>` — flagged for the TweetDetail pass.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-962", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "962",
                        "legacy": {
                            "full_text": "https://t.co/art",
                            "created_at": "Sun Sep 13 09:20:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/art", "expanded_url": "https://x.com/i/article/2122257453870116864", "indices": [0, 23]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&body, "jack").unwrap();
        assert!(tweets[0].is_article, "bare article permalink is flagged");

        // A bare link to a normal page is not.
        let plain_link = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-963", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "963",
                        "legacy": {
                            "full_text": "https://t.co/page",
                            "created_at": "Sun Sep 13 09:25:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/page", "expanded_url": "https://example.com/page", "indices": [0, 25]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let tweets = parse_user_tweets_json(&plain_link, "jack").unwrap();
        assert!(!tweets[0].is_article);
    }

    /// A `TweetDetail` response for an article tweet (the shape the web
    /// client receives with `withArticleRichContentState`): title, cover and
    /// a DraftJS content state with every block type this renderer handles.
    fn tweet_detail_fixture() -> String {
        json!({
            "data": {"threaded_conversation_with_injections_v2": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-1000", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet",
                        "rest_id": "1000",
                        "article": {"article_results": {"result": {
                            "__typename": "TweetArticle",
                            "title": "深度长文标题",
                            "cover_media": {"media_id": "C1", "media_info": {"__typename": "ApiImage", "original_img_url": "https://pbs.twimg.com/media/cover.jpg"}},
                            "content_state": {"blocks": [
                                {"key": "a", "type": "unstyled", "text": "开头一段", "entityRanges": [], "inlineStyleRanges": [{"offset": 2, "length": 2, "style": "Bold"}]},
                                {"key": "b", "type": "header-two", "text": "小节标题", "entityRanges": [], "inlineStyleRanges": []},
                                {"key": "c", "type": "blockquote", "text": "点这里", "entityRanges": [{"key": 0, "offset": 0, "length": 3}], "inlineStyleRanges": []},
                                {"key": "d", "type": "atomic", "text": " ", "entityRanges": [{"key": 1, "offset": 0, "length": 1}], "inlineStyleRanges": []},
                                {"key": "e", "type": "unstyled", "text": "中间", "entityRanges": [], "inlineStyleRanges": []},
                                {"key": "f", "type": "unordered-list-item", "text": "列表甲", "entityRanges": [], "inlineStyleRanges": []},
                                {"key": "g", "type": "unordered-list-item", "text": "列表乙", "entityRanges": [], "inlineStyleRanges": []},
                                {"key": "h", "type": "atomic", "text": " ", "entityRanges": [{"key": 3, "offset": 0, "length": 1}], "inlineStyleRanges": []},
                                {"key": "i", "type": "atomic", "text": " ", "entityRanges": [{"key": 2, "offset": 0, "length": 1}], "inlineStyleRanges": []}
                            ], "entityMap": [
                                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com/x"}}},
                                {"key": "1", "value": {"type": "MEDIA", "data": {"mediaItems": [{"mediaId": "M1"}]}}},
                                {"key": "2", "value": {"type": "MEDIA", "data": {"mediaItems": [{"mediaId": "G1"}]}}},
                                {"key": "3", "value": {"type": "DIVIDER", "data": {}}}
                            ]},
                            "media_entities": [
                                {"media_id": "C1", "media_info": {"__typename": "ApiImage", "original_img_url": "https://pbs.twimg.com/media/cover.jpg"}},
                                {"media_id": "M1", "media_info": {"__typename": "ApiImage", "original_img_url": "https://pbs.twimg.com/media/inline.jpg"}},
                                {"media_id": "G1", "media_info": {"__typename": "ApiGif", "preview_image": {"original_img_url": "https://pbs.twimg.com/tweet_video_thumb/g.jpg", "variants": [{"content_type": "video/mp4", "bitrate": 0, "url": "https://video.twimg.com/tweet_video/g.mp4"}]}}}
                            ]
                        }}}
                    }}}}
                    }
                ]}
            ]}}
        })
        .to_string()
    }

    #[test]
    fn tweet_detail_yields_the_full_article_body() {
        let article = parse_tweet_detail_json(&tweet_detail_fixture(), "1000")
            .unwrap()
            .expect("article body");
        assert_eq!(article.title, "深度长文标题");
        assert_eq!(
            article.cover_image_url.as_deref(),
            Some("https://pbs.twimg.com/media/cover.jpg")
        );

        // Paragraph with an inline bold span; the heading demotes to <h3>.
        assert!(article.html.contains("<p>开头<strong>一段</strong></p>"));
        assert!(article.html.contains("<h3>小节标题</h3>"));
        // The blockquote's LINK entity renders as an anchor.
        assert!(
            article
                .html
                .contains(r#"<blockquote><a href="https://example.com/x">点这里</a></blockquote>"#)
        );
        // Atomic MEDIA resolves through mediaItems → media_entities.
        assert!(
            article
                .html
                .contains(r#"<img src="https://pbs.twimg.com/media/inline.jpg""#)
        );
        // The GIF ships as a muted looping mp4 with its poster frame.
        assert!(article.html.contains(
            r#"<video src="https://video.twimg.com/tweet_video/g.mp4" poster="https://pbs.twimg.com/tweet_video_thumb/g.jpg" playsinline loop muted preload="none"></video>"#
        ));
        // Consecutive list items group into one <ul>, and the divider renders.
        assert!(
            article
                .html
                .contains("<ul><li>列表甲</li><li>列表乙</li></ul>")
        );
        assert!(article.html.contains("<hr/>"));

        // The plain text: paragraphs in order, the link expanded, no
        // placeholders.
        assert!(article.text.contains("开头一段"));
        assert!(article.text.contains("https://example.com/x"));
        assert!(!article.text.contains("t.co/"));
    }

    #[test]
    fn tweet_detail_without_an_article_resolves_to_none() {
        // A regular tweet fetched by mistake (false-positive flag): no
        // article object, no body — the timeline card stands.
        let body = json!({
            "data": {"threaded_conversation_with_injections_v2": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-1001", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "1001",
                        "legacy": {"full_text": "just words", "created_at": "Sun Sep 13 10:00:00 +0000 2026", "entities": {}}
                    }}}}}
                ]}
            ]}}
        })
        .to_string();
        assert_eq!(parse_tweet_detail_json(&body, "1001").unwrap(), None);
        // A foreign focal tweet id is an anomaly — retryable, NOT "no article
        // here" (settling it would pin a body-less card forever).
        assert!(parse_tweet_detail_json(&tweet_detail_fixture(), "9999").is_err());
    }

    #[test]
    fn entity_map_keys_tolerate_numbers_and_reject_bad_ranges() {
        // entityMap keys ship as strings; a bare JSON number (payload drift)
        // must still resolve the LINK entity.
        let numeric = json!({
            "content_state": {"blocks": [
                {"key": "a", "type": "unstyled", "text": "link text",
                 "entityRanges": [{"key": 0, "offset": 0, "length": 4}],
                 "inlineStyleRanges": []}
            ], "entityMap": [
                {"key": 0, "value": {"type": "LINK", "data": {"url": "https://example.com/a"}}}
            ], "media_entities": []}
        });
        let (html, _) = render_content_state(&numeric).unwrap();
        assert!(html.contains(r#"<a href="https://example.com/a">link</a> text"#));

        // A malformed negative entity key is skipped, not clamped onto
        // entity 0 (whose LINK URL would then render over an arbitrary span).
        let negative = json!({
            "content_state": {"blocks": [
                {"key": "b", "type": "unstyled", "text": "bad range",
                 "entityRanges": [{"key": -3, "offset": 0, "length": 3}],
                 "inlineStyleRanges": []}
            ], "entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com/evil"}}}
            ], "media_entities": []}
        });
        let (html, _) = render_content_state(&negative).unwrap();
        assert_eq!(html, "<p>bad range</p>");
    }

    #[test]
    fn article_body_replaces_the_title_card() {
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-962", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "962",
                        "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Display Name"}, "legacy": {"screen_name": "jack"}}}},
                        "legacy": {
                            "full_text": "https://t.co/art",
                            "created_at": "Sun Sep 13 09:20:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/art", "expanded_url": "https://x.com/i/article/42", "indices": [0, 23]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let mut tweets = parse_user_tweets_json(&body, "jack").unwrap();
        let article = parse_tweet_detail_json(&tweet_detail_fixture(), "1000")
            .unwrap()
            .unwrap();
        apply_article_body(&mut tweets[0], article);

        let t = &tweets[0];
        // Card head stays; the body carries the linked title, the cover and
        // the rendered blocks.
        assert!(t.content_html.starts_with(r#"<div class="x-tweet">"#));
        assert!(
            t.content_html
                .contains(r#"<span class="x-handle">@jack</span>"#)
        );
        assert!(t.content_html.contains(
            r#"<a class="x-article-title" href="https://x.com/jack/status/962">深度长文标题</a>"#
        ));
        assert!(t.content_html.contains(
            r#"<img class="x-article-cover" src="https://pbs.twimg.com/media/cover.jpg""#
        ));
        assert!(
            t.content_html
                .contains(r#"<div class="x-article-body"><p>开头"#)
        );

        // The snippet reads title + article text; the thumbnail is the cover.
        assert!(t.text.starts_with("深度长文标题\n\n开头一段"));
        assert_eq!(
            t.image_url.as_deref(),
            Some("https://pbs.twimg.com/media/cover.jpg")
        );
    }

    #[test]
    fn block_ranges_overlap_nest_correctly() {
        // bold [0,10] and a link [5,15] cross each other — the walker must
        // produce valid nesting (the anchor splits, never interleaves).
        let text = "0123456789abcdefghij";
        let ranges = vec![
            (0, 10, BlockRange::Bold),
            (5, 15, BlockRange::Link("https://example.com".to_string())),
        ];
        let html = render_block_text(text, ranges, false, false);
        assert!(html.contains("<strong>01234</strong>"));
        assert!(html.contains("<strong><a href=\"https://example.com\">56789</a></strong>"));
        assert!(html.contains("<a href=\"https://example.com\">abcde</a>fghij"));
        // Valid nesting sanity: no tag opened twice in a row, none orphaned.
        assert_eq!(
            html.matches("<strong>").count(),
            html.matches("</strong>").count()
        );
        assert_eq!(html.matches("<a ").count(), html.matches("</a>").count());

        // The plain form expands the link and keeps the words.
        let plain = render_block_text(
            text,
            vec![
                (0, 10, BlockRange::Bold),
                (5, 15, BlockRange::Link("https://example.com".to_string())),
            ],
            true,
            false,
        );
        assert_eq!(plain, "01234https://example.comfghij");
    }

    #[test]
    fn render_block_text_converts_newlines_in_html_except_code() {
        let text = "第一行\n第二行\r\n第三行";
        // Plain text retains raw newlines.
        let plain = render_block_text(text, vec![], true, false);
        assert_eq!(plain, text);

        // Standard HTML converts explicit newlines to <br/>.
        let html_normal = render_block_text(text, vec![], false, false);
        assert_eq!(html_normal, "第一行<br/>第二行<br/>第三行");

        // Code block HTML keeps literal newlines for <pre><code>.
        let html_code = render_block_text(text, vec![], false, true);
        assert_eq!(html_code, "第一行\n第二行\r\n第三行");

        // With styling ranges:
        let styled = "第一行\n第二行";
        let html_styled = render_block_text(
            styled,
            vec![(0, styled.chars().map(char::len_utf16).sum(), BlockRange::Bold)],
            false,
            false,
        );
        assert_eq!(html_styled, "<strong>第一行<br/>第二行</strong>");
    }

    #[test]
    fn tweet_to_article_prefers_trimmed_display_name_and_falls_back_to_handle() {
        let mut t = article_tweet("101");
        t.author_name = Some("  Jack Dorsey  ".into());
        assert_eq!(tweet_to_article(&t).title, "Jack Dorsey");

        t.author_name = Some("   ".into());
        assert_eq!(tweet_to_article(&t).title, "jack");

        t.author_name = None;
        assert_eq!(tweet_to_article(&t).title, "jack");
    }

    #[test]
    fn author_name_falls_back_to_profile_display_name_across_tweet_shapes() {
        // Normal tweet, quote tweet, retweet, and X article all without
        // per-tweet `core.user_results` — profile display name fills them in.
        let body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-1", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "1",
                        "legacy": {"full_text": "normal post", "created_at": "Sun Sep 13 06:00:00 +0000 2026", "entities": {}}
                    }}}}},
                    {"entryId": "tweet-2", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "2",
                        "quoted_status_result": {"result": {
                            "rest_id": "20",
                            "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Quoted Author"}, "legacy": {"screen_name": "quoted"}}}},
                            "legacy": {"full_text": "quoted", "created_at": "Sun Sep 13 05:00:00 +0000 2026", "entities": {}}
                        }},
                        "legacy": {"full_text": "quoting this", "created_at": "Sun Sep 13 06:10:00 +0000 2026", "entities": {}}
                    }}}}},
                    {"entryId": "tweet-3", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "3",
                        "legacy": {
                            "full_text": "RT @orig: hello",
                            "created_at": "Sun Sep 13 06:20:00 +0000 2026",
                            "entities": {},
                            "retweeted_status_result": {"result": {
                                "rest_id": "30",
                                "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Orig Author"}, "legacy": {"screen_name": "orig"}}}},
                                "legacy": {"full_text": "hello", "created_at": "Sun Sep 13 04:00:00 +0000 2026", "entities": {}}
                            }}
                        }
                    }}}}},
                    {"entryId": "tweet-4", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "4",
                        "article": {"article_results": {"result": {"__typename": "TweetArticle", "title": "Long Read"}}},
                        "legacy": {
                            "full_text": "https://t.co/art",
                            "created_at": "Sun Sep 13 06:30:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/art", "expanded_url": "https://x.com/i/article/4", "indices": [0, 16]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();

        let tweets = parse_user_tweets_json_with_profile(&body, "jack", Some("  Jack Dorsey  "))
            .unwrap();
        assert_eq!(tweets.len(), 4);
        for t in &tweets {
            assert_eq!(t.author_name.as_deref(), Some("Jack Dorsey"));
            assert!(t.content_html.contains("<strong>Jack Dorsey</strong>"));
            assert_eq!(tweet_to_article(t).title, "Jack Dorsey");
        }

        // Without any display name anywhere, `tweet_to_article` falls back to handle.
        let fallback_tweets = parse_user_tweets_json(&body, "jack").unwrap();
        for t in &fallback_tweets {
            assert_eq!(t.author_name, None);
            assert_eq!(tweet_to_article(t).title, "jack");
        }
    }

    #[test]
    fn expanded_urls_replace_tco_display_text_in_quotes_retweets_and_articles() {
        // Quote tweet with t.co links in both commentary and quoted tweet.
        let quote_body = json!({
            "data": {"user": {"result": {"__typename": "User", "timeline_v2": {"timeline": {"instructions": [
                {"type": "TimelineAddEntries", "entries": [
                    {"entryId": "tweet-500", "content": {"entryType": "TimelineTimelineItem", "itemContent": {"tweet_results": {"result": {
                        "__typename": "Tweet", "rest_id": "500",
                        "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Jack"}, "legacy": {"screen_name": "jack"}}}},
                        "quoted_status_result": {"result": {
                            "rest_id": "499",
                            "core": {"user_results": {"result": {"__typename": "User", "core": {"name": "Quoted"}, "legacy": {"screen_name": "quoted"}}}},
                            "legacy": {
                                "full_text": "source https://t.co/q1",
                                "created_at": "Fri Sep 11 08:00:00 +0000 2026",
                                "entities": {"urls": [{"url": "https://t.co/q1", "expanded_url": "https://example.com/quoted", "indices": [7, 22]}]}
                            }
                        }},
                        "legacy": {
                            "full_text": "commentary https://t.co/c1",
                            "created_at": "Sun Sep 13 06:30:00 +0000 2026",
                            "entities": {"urls": [{"url": "https://t.co/c1", "expanded_url": "https://example.com/comment", "indices": [11, 26]}]}
                        }
                    }}}}}
                ]}
            ]}}}}}
        })
        .to_string();
        let quote_tweets = parse_user_tweets_json(&quote_body, "jack").unwrap();
        let qt = &quote_tweets[0];
        assert!(qt.content_html.contains(
            r#"<a href="https://example.com/comment" data-orig-text="https://t.co/c1">https://example.com/comment</a>"#
        ));
        assert!(qt.content_html.contains(
            r#"<a href="https://example.com/quoted" data-orig-text="https://t.co/q1">https://example.com/quoted</a>"#
        ));
        assert!(!qt.content_html.contains(">https://t.co/c1<"));
        assert!(!qt.content_html.contains(">https://t.co/q1<"));

        // Retweet with t.co link in original tweet.
        let rt_tweets = parse_user_tweets_json(&retweet_fixture(), "jack").unwrap();
        let rt = &rt_tweets[0];
        assert!(rt.content_html.contains(
            r#"<a href="https://example.com/orig" data-orig-text="https://t.co/orig">https://example.com/orig</a>"#
        ));
        assert!(!rt.content_html.contains(">https://t.co/orig<"));

        // X Article DraftJS block with raw t.co link text vs custom label.
        let article_state = json!({
            "content_state": {"blocks": [
                {"key": "a", "type": "unstyled", "text": "raw https://t.co/art1 and custom",
                 "entityRanges": [
                     {"key": 0, "offset": 4, "length": 17},
                     {"key": 1, "offset": 26, "length": 6}
                 ],
                 "inlineStyleRanges": []}
            ], "entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com/raw"}}},
                {"key": "1", "value": {"type": "LINK", "data": {"url": "https://example.com/custom"}}}
            ], "media_entities": []}
        });
        let (html, _) = render_content_state(&article_state).unwrap();
        assert!(html.contains(
            r#"<a href="https://example.com/raw" data-orig-text="https://t.co/art1">https://example.com/raw</a>"#
        ));
        assert!(html.contains(r#"<a href="https://example.com/custom">custom</a>"#));
        assert!(!html.contains(">https://t.co/art1<"));
    }

    #[test]
    fn user_by_screen_name_omits_missing_display_name() {
        let body = r#"{"data":{"user":{"result":{"__typename":"User","rest_id":"42","core":{"name":"   "}}}}}"#;
        let profile = parse_user_by_screen_name(body).unwrap();
        assert_eq!(profile.display_name, "");
    }

    #[test]
    fn draftjs_links_fallback_when_expanded_url_blank_and_expand_across_overlapping_styles() {
        // Blank/null expanded_url must fall back to valid `url`.
        let fallback_state = json!({
            "content_state": {"blocks": [
                {"key": "a", "type": "unstyled", "text": "one and two",
                 "entityRanges": [
                     {"key": 0, "offset": 0, "length": 3},
                     {"key": 1, "offset": 8, "length": 3}
                 ],
                 "inlineStyleRanges": []}
            ], "entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"expanded_url": "   ", "url": "https://example.com/one"}}},
                {"key": "1", "value": {"type": "LINK", "data": {"expanded_url": null, "url": "https://example.com/two"}}}
            ], "media_entities": []}
        });
        let (fallback_html, fallback_plain) = render_content_state(&fallback_state).unwrap();
        assert!(fallback_html.contains(r#"<a href="https://example.com/one">one</a>"#));
        assert!(fallback_html.contains(r#"<a href="https://example.com/two">two</a>"#));
        assert!(fallback_plain.contains("https://example.com/one"));
        assert!(fallback_plain.contains("https://example.com/two"));

        // Overlapping Bold at the tail ([13, 16)) or head ([0, 5)) of a t.co LINK ([0, 16))
        // must still expand to the destination URL once without trailing `abc` fragments.
        let overlap_state = json!({
            "content_state": {"blocks": [
                {"key": "b1", "type": "unstyled", "text": "https://t.co/abc",
                 "entityRanges": [{"key": 0, "offset": 0, "length": 16}],
                 "inlineStyleRanges": [{"offset": 13, "length": 3, "style": "Bold"}]},
                {"key": "b2", "type": "unstyled", "text": "https://t.co/xyz",
                 "entityRanges": [{"key": 1, "offset": 0, "length": 16}],
                 "inlineStyleRanges": [{"offset": 0, "length": 5, "style": "Bold"}]}
            ], "entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com"}}},
                {"key": "1", "value": {"type": "LINK", "data": {"url": "https://example.org"}}}
            ], "media_entities": []}
        });
        let (overlap_html, overlap_plain) = render_content_state(&overlap_state).unwrap();
        assert_eq!(
            overlap_html
                .matches(r#"<a href="https://example.com" data-orig-text="https://t.co/abc">https://example.com</a>"#)
                .count(),
            1
        );
        assert!(!overlap_html.contains("https://example.comabc"));
        assert!(overlap_html.contains(r#"<a href="https://example.org" data-orig-text="https://t.co/xyz">"#));
        let visible_overlap = crate::sanitize::html_to_text(&overlap_html);
        assert!(!visible_overlap.contains("t.co"));
        assert!(!overlap_plain.contains("t.co"));
        assert!(visible_overlap.contains("https://example.com"));
        assert!(visible_overlap.contains("https://example.org"));
        assert_eq!(overlap_html.matches("https://example.org").count(), 2); // href + text
        assert!(!overlap_html.contains("https://example.orgxyz"));

        // A LINK range whose visible text combines a t.co URL with extra custom
        // prose (e.g. "https://t.co/abc (备用入口)") must keep the custom label
        // instead of overwriting the whole range with the expanded URL, while a
        // bare t.co URL still expands.
        let labeled = "https://t.co/abc (备用入口) and https://t.co/def";
        let custom_len = "https://t.co/abc (备用入口)".encode_utf16().count();
        let bare_off = "https://t.co/abc (备用入口) and ".encode_utf16().count();
        let bare_len = "https://t.co/def".encode_utf16().count();
        let labeled_state = json!({
            "content_state": {"blocks": [
                {"key": "c1", "type": "unstyled", "text": labeled,
                 "entityRanges": [
                     {"key": 0, "offset": 0, "length": custom_len},
                     {"key": 1, "offset": bare_off, "length": bare_len}
                 ],
                 "inlineStyleRanges": []}
            ], "entityMap": [
                {"key": "0", "value": {"type": "LINK", "data": {"url": "https://example.com"}}},
                {"key": "1", "value": {"type": "LINK", "data": {"url": "https://example.net"}}}
            ], "media_entities": []}
        });
        let (labeled_html, _) = render_content_state(&labeled_state).unwrap();
        assert!(labeled_html.contains(r#"<a href="https://example.com">https://t.co/abc (备用入口)</a>"#));
        assert!(labeled_html.contains(r#"<a href="https://example.net" data-orig-text="https://t.co/def">https://example.net</a>"#));
    }
}
