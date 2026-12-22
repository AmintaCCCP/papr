//! Article integrations — send the open article to a configured "save it
//! somewhere" service (Cubox, Readwise, Instapaper, Outline, Readeck, Zotero,
//! Obsidian) or to a user-defined webhook / URL scheme.
//!
//! The frontend owns the configuration (one JSON blob in the settings table)
//! and posts the resolved spec per invocation; this module loads the article,
//! builds the payload and performs the call from Rust, so the webview never
//! faces cross-origin restrictions and the shared proxy/timeout client applies.
//! Error text never echoes request URLs or header values — both can carry
//! user credentials a webhook config embeds.

use crate::error::{AppError, AppResult};
use crate::models::{ArticleDetail, Highlight};
use crate::state::AppState;
use base64::Engine as _;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::header::{CONTENT_TYPE, LOCATION};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

// ─────────────────────────── configuration ───────────────────────────

/// The fields one invocation needs. Built-ins use disjoint subsets (e.g. Cubox
/// only `api_url`); custom integrations use `method` / `url` / `headers` /
/// `body` or `scheme`. Unused fields are simply absent — the frontend sends
/// the config object of the integration being run.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationConfig {
    /// Cubox: the personal API URL copied from Cubox's extension settings.
    pub api_url: Option<String>,
    /// Readwise / Outline / Readeck / Zotero access token.
    pub token: Option<String>,
    /// Instapaper credentials (HTTP Basic).
    pub username: Option<String>,
    pub password: Option<String>,
    /// Outline / Readeck server root (e.g. `https://wiki.example.com/api`).
    pub endpoint: Option<String>,
    /// Outline collection — a UUID or a collection name resolved on the fly.
    pub collection: Option<String>,
    /// Zotero user id (API URL path segment).
    pub user_id: Option<String>,
    /// Obsidian: absolute path of the target vault directory.
    pub vault_path: Option<String>,
    /// Custom webhook: method, URL template, headers, body template.
    pub method: Option<String>,
    pub url: Option<String>,
    pub headers: Option<std::collections::HashMap<String, String>>,
    pub body: Option<String>,
    /// Custom URL-scheme integration (e.g. `obsidian://new?…`).
    pub scheme: Option<String>,
}

/// What a successful run reports back: a "view it" link when the service
/// returned one (Readwise, Instapaper, Outline, Readeck), else `None` — the
/// frontend surfaces it in the completion toast.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub url: Option<String>,
}

#[tauri::command]
pub async fn run_integration(
    app: AppHandle,
    state: State<'_, AppState>,
    kind: String,
    use_ai_summary: bool,
    config: IntegrationConfig,
    article_id: i64,
) -> AppResult<RunOutcome> {
    run_integration_with_state(&app, &state, kind, use_ai_summary, config, article_id, true).await
}

pub(crate) async fn run_integration_with_state(
    app: &AppHandle,
    state: &AppState,
    kind: String,
    use_ai_summary: bool,
    config: IntegrationConfig,
    article_id: i64,
    open_scheme_locally: bool,
) -> AppResult<RunOutcome> {
    // Load the article (plus its feed's URL and highlights for the Obsidian
    // note) behind a short-lived read; the network work below needs none.
    let is_obsidian = kind == "obsidian";
    let (mut article, feed_url, highlights) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let article = crate::db::get_article(conn, article_id)?;
            let feed_url = match is_obsidian {
                true => crate::db::list_feeds(conn).ok().and_then(|feeds| {
                    feeds
                        .into_iter()
                        .find(|f| f.id == article.feed_id)
                        .map(|f| f.feed_url)
                }),
                false => None,
            };
            let highlights = match is_obsidian {
                true => crate::db::list_highlights(conn, article_id).unwrap_or_default(),
                false => Vec::new(),
            };
            Ok((article, feed_url, highlights))
        })
        .await?;
    // "AI summary as description" (Folo's `generateSummary` on-demand flow):
    // with the preference on, an article that has no summary yet gets one
    // generated right here, before the send — so the description the service
    // receives is a real summary instead of the plain-text excerpt fallback.
    // A failure fails the whole send loudly rather than silently saving a
    // non-summary description.
    // Eagle only sends image URLs; it ignores the description entirely. Skip
    // the on-demand AI summary so "use AI summary as description" cannot make
    // an Eagle image save fail or stall on a needless LLM call.
    if use_ai_summary
        && kind != "eagle"
        && article
            .ai_summary
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        ensure_ai_summary(app, state, &mut article).await?;
    }
    let ctx = ArticleContext::build(article, feed_url, highlights).await?;

    let client = state.http();
    let url = dispatch(
        app,
        &client,
        &kind,
        use_ai_summary,
        &config,
        &ctx,
        open_scheme_locally,
    )
    .await?;
    Ok(RunOutcome { url })
}

/// Bounded concurrency and per-request timeout for rule-triggered and
/// briefing webhooks so slow or unreachable endpoints never stall feed refresh
/// or starve resources.
pub(crate) const RULE_WEBHOOK_CONCURRENCY: usize = 4;
pub(crate) const RULE_WEBHOOK_TIMEOUT_SECS: u64 = 15;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIntegrationsBlob {
    #[serde(default)]
    use_ai_summary: bool,
    #[serde(default)]
    customs: Vec<StoredCustomWebhook>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCustomWebhook {
    id: String,
    #[serde(default)]
    name: String,
    kind: String,
    method: Option<String>,
    url: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
}

/// Dispatch post-commit `notify` and `webhook` rule effects asynchronously
/// without blocking the caller (feed refresh or add-feed command).
pub(crate) fn spawn_post_commit_rule_effects(
    app: &AppHandle,
    effects: Vec<crate::db::PostCommitRuleEffect>,
) {
    if effects.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let notify_titles: Vec<String> = effects
            .iter()
            .filter(|e| e.notify)
            .map(|e| e.article_title.clone())
            .collect();
        if !notify_titles.is_empty() {
            crate::notify::notify_rule_matches(&app, &notify_titles).await;
        }
        dispatch_rule_webhooks(&app, effects).await;
    });
}

/// Run rule-triggered custom webhooks outside any SQLite write transaction,
/// with bounded concurrency and per-request timeouts. Logs redacted warnings
/// only — never echoes webhook URLs or header credentials.
pub(crate) async fn dispatch_rule_webhooks(
    app: &AppHandle,
    effects: Vec<crate::db::PostCommitRuleEffect>,
) {
    let jobs: Vec<(i64, String)> = effects
        .into_iter()
        .flat_map(|e| {
            let article_id = e.article_id;
            e.webhook_ids.into_iter().map(move |wid| (article_id, wid))
        })
        .collect();
    if jobs.is_empty() {
        return;
    }

    let raw_blob = {
        let state = tauri::Manager::state::<AppState>(app);
        state
            .db
            .read(|conn| crate::db::get_setting(conn, "integrations").ok().flatten())
            .await
    };
    let Some(blob_str) = raw_blob else {
        log::warn!("rule webhooks skipped: integrations setting not configured");
        return;
    };
    let parsed: StoredIntegrationsBlob = match serde_json::from_str(&blob_str) {
        Ok(p) => p,
        Err(_) => {
            log::warn!("rule webhooks skipped: integrations setting JSON is malformed");
            return;
        }
    };

    let mut webhooks_by_id: std::collections::HashMap<String, StoredCustomWebhook> =
        std::collections::HashMap::new();
    for item in parsed.customs {
        if item.kind == "webhook" {
            webhooks_by_id.insert(item.id.clone(), item);
        }
    }

    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(RULE_WEBHOOK_CONCURRENCY));
    let mut set = tokio::task::JoinSet::new();
    let use_ai_summary = parsed.use_ai_summary;

    for (article_id, webhook_id) in jobs {
        let Some(wh) = webhooks_by_id.get(&webhook_id) else {
            log::warn!("rule webhook '{webhook_id}' not found; skipping article {article_id}");
            continue;
        };
        let cfg = IntegrationConfig {
            method: wh.method.clone(),
            url: wh.url.clone(),
            headers: wh.headers.clone(),
            body: wh.body.clone(),
            ..Default::default()
        };
        let app = app.clone();
        let sem = std::sync::Arc::clone(&sem);
        set.spawn(async move {
            let Ok(_permit) = sem.acquire().await else {
                return;
            };
            let state = tauri::Manager::state::<AppState>(&app);
            let res = tokio::time::timeout(
                std::time::Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
                run_integration_with_state(
                    &app,
                    state.inner(),
                    "webhook".to_string(),
                    use_ai_summary,
                    cfg,
                    article_id,
                    false,
                ),
            )
            .await;
            match res {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => {
                    // `integrations::webhook` already redacts URLs and headers from AppError.
                    log::warn!(
                        "rule webhook '{webhook_id}' failed for article {article_id}: {e}"
                    );
                }
                Err(_) => {
                    log::warn!(
                        "rule webhook '{webhook_id}' timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s for article {article_id}"
                    );
                }
            }
        });
    }

    while set.join_next().await.is_some() {}
}

/// Briefing-specific placeholder context for outbound webhook templates.
pub(crate) struct BriefingPlaceholderContext<'a> {
    pub title: &'a str,
    pub scope: &'a str,
    pub days: String,
    pub article_count: String,
    pub content_markdown: &'a str,
    pub summary: String,
    pub published_at: &'a str,
}

const BRIEFING_PLACEHOLDER_TOKENS: [&str; 9] = [
    "[title]",
    "[scope]",
    "[days]",
    "[article_count]",
    "[content_markdown]",
    "[summary]",
    "[description]",
    "[published_at]",
    "[url]",
];

fn briefing_token_value<'a>(ctx: &'a BriefingPlaceholderContext<'_>, token: &str) -> &'a str {
    match token {
        "[title]" => ctx.title,
        "[scope]" => ctx.scope,
        "[days]" => ctx.days.as_str(),
        "[article_count]" => ctx.article_count.as_str(),
        "[content_markdown]" => ctx.content_markdown,
        "[summary]" | "[description]" => ctx.summary.as_str(),
        "[published_at]" => ctx.published_at,
        "[url]" => "papr://briefing",
        _ => "",
    }
}

pub(crate) fn replace_briefing_placeholders(
    template: &str,
    ctx: &BriefingPlaceholderContext<'_>,
    mode: TokenMode,
) -> String {
    let escape = |value: &str| match mode {
        TokenMode::Url => url_encode(value),
        TokenMode::Raw => value.to_string(),
        TokenMode::Json { json_body } => {
            if json_body {
                json_escape(value)
            } else {
                value.to_string()
            }
        }
    };
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    'scan: while !rest.is_empty() {
        for token in BRIEFING_PLACEHOLDER_TOKENS {
            if let Some(after) = rest.strip_prefix(token) {
                out.push_str(&escape(briefing_token_value(ctx, token)));
                rest = after;
                continue 'scan;
            }
        }
        let ch = rest.chars().next().expect("non-empty checked above");
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

fn briefing_effective_headers(
    method: &str,
    headers: &std::collections::HashMap<String, String>,
    ctx: &BriefingPlaceholderContext<'_>,
    has_body: bool,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut has_content_type = false;
    for (key, value) in headers {
        let key = key.trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        let value = replace_briefing_placeholders(value, ctx, TokenMode::Raw);
        if key == "content-type" && !value.trim().is_empty() {
            has_content_type = true;
        }
        out.push((key, value));
    }
    let body_method = matches!(method, "POST" | "PUT" | "PATCH");
    if has_body && body_method && !has_content_type {
        out.push(("content-type".to_string(), "application/json".to_string()));
    }
    out
}

/// Send one briefing payload to a custom webhook with redacted errors.
async fn send_briefing_webhook(
    client: &Client,
    wh: &StoredCustomWebhook,
    briefing: &crate::models::AiBriefing,
) -> AppResult<()> {
    let raw_method = require(&wh.method, "webhook method")?.to_ascii_uppercase();
    if !WEBHOOK_METHODS.contains(&raw_method.as_str()) {
        return Err(AppError::code("integrationMethodInvalid"));
    }
    let method = Method::from_bytes(raw_method.as_bytes())
        .map_err(|_| AppError::code("integrationMethodInvalid"))?;
    let raw_url = require(&wh.url, "webhook URL")?;

    let summary: String = briefing
        .content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(320)
        .collect();
    let tmpl_ctx = BriefingPlaceholderContext {
        title: briefing.title.as_str(),
        scope: briefing.scope_label.as_str(),
        days: briefing.days.to_string(),
        article_count: briefing.article_count.to_string(),
        content_markdown: briefing.content.as_str(),
        summary,
        published_at: briefing.created_at.as_str(),
    };
    let url = replace_briefing_placeholders(raw_url, &tmpl_ctx, TokenMode::Url);
    let headers = wh.headers.clone().unwrap_or_default();
    let has_body = wh.body.as_deref().is_some_and(|b| !b.trim().is_empty())
        || matches!(raw_method.as_str(), "POST" | "PUT" | "PATCH");
    let resolved_headers = briefing_effective_headers(&raw_method, &headers, &tmpl_ctx, has_body);
    let json_body = resolved_headers
        .iter()
        .any(|(k, v)| k == "content-type" && v.to_lowercase().contains("application/json"));

    let body = match wh.body.as_deref().filter(|b| !b.trim().is_empty()) {
        Some(template) => Some(replace_briefing_placeholders(
            template,
            &tmpl_ctx,
            TokenMode::Json { json_body },
        )),
        None if matches!(raw_method.as_str(), "POST" | "PUT" | "PATCH") => Some(
            serde_json::to_string(&json!({
                "title": briefing.title,
                "scope": briefing.scope_label,
                "days": briefing.days,
                "article_count": briefing.article_count,
                "content_markdown": briefing.content,
                "created_at": briefing.created_at,
            }))
            .unwrap_or_default(),
        ),
        None => None,
    };

    let mut req = client.request(method, &url);
    for (name, value) in &resolved_headers {
        req = match (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            (Ok(n), Ok(v)) => req.header(n, v),
            _ => {
                return Err(AppError::other(format!(
                    "invalid header name or value: {name}"
                )))
            }
        };
    }
    match body {
        Some(b) => finish(req.body(b)).await?,
        None => finish(req).await?,
    };
    Ok(())
}

/// Dispatch a generated briefing to all configured custom webhooks outside any
/// SQLite write transaction, with bounded concurrency and `RULE_WEBHOOK_TIMEOUT_SECS`
/// timeout. Returns per-target delivery logs with redacted error messages.
pub(crate) async fn dispatch_briefing_webhooks(
    app: &AppHandle,
    briefing: &crate::models::AiBriefing,
    webhook_ids: &[String],
) -> Vec<crate::models::BriefingDeliveryLog> {
    if webhook_ids.is_empty() {
        return Vec::new();
    }
    let state = tauri::Manager::state::<AppState>(app);
    let raw_blob = state
        .db
        .read(|conn| crate::db::get_setting(conn, "integrations").ok().flatten())
        .await;
    let parsed: Option<StoredIntegrationsBlob> = raw_blob
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let mut webhooks_by_id: std::collections::HashMap<String, StoredCustomWebhook> =
        std::collections::HashMap::new();
    if let Some(p) = parsed {
        for item in p.customs {
            if item.kind == "webhook" {
                webhooks_by_id.insert(item.id.clone(), item);
            }
        }
    }

    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(RULE_WEBHOOK_CONCURRENCY));
    let mut set = tokio::task::JoinSet::new();
    let client = state.http();

    for wid in webhook_ids {
        let now_str = chrono::Utc::now().to_rfc3339();
        let Some(wh) = webhooks_by_id.remove(wid) else {
            let missing_id = wid.clone();
            set.spawn(async move {
                crate::models::BriefingDeliveryLog {
                    channel: "webhook".to_string(),
                    target_id: missing_id.clone(),
                    target_label: missing_id,
                    status: "error".to_string(),
                    error: Some("webhook not found in integrations".to_string()),
                    delivered_at: now_str,
                }
            });
            continue;
        };
        let label = if wh.name.trim().is_empty() {
            wh.id.clone()
        } else {
            wh.name.clone()
        };
        let target_id = wh.id.clone();
        let client = client.clone();
        let briefing = briefing.clone();
        let sem = std::sync::Arc::clone(&sem);
        set.spawn(async move {
            let Ok(_permit) = sem.acquire().await else {
                return crate::models::BriefingDeliveryLog {
                    channel: "webhook".to_string(),
                    target_id,
                    target_label: label,
                    status: "error".to_string(),
                    error: Some("delivery cancelled".to_string()),
                    delivered_at: chrono::Utc::now().to_rfc3339(),
                };
            };
            let res = tokio::time::timeout(
                std::time::Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
                send_briefing_webhook(&client, &wh, &briefing),
            )
            .await;
            let delivered_at = chrono::Utc::now().to_rfc3339();
            match res {
                Ok(Ok(())) => crate::models::BriefingDeliveryLog {
                    channel: "webhook".to_string(),
                    target_id,
                    target_label: label,
                    status: "ok".to_string(),
                    error: None,
                    delivered_at,
                },
                Ok(Err(e)) => {
                    log::warn!("briefing webhook '{target_id}' failed: {e}");
                    crate::models::BriefingDeliveryLog {
                        channel: "webhook".to_string(),
                        target_id,
                        target_label: label,
                        status: "error".to_string(),
                        error: Some(e.to_string()),
                        delivered_at,
                    }
                }
                Err(_) => {
                    let msg = format!("timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s");
                    log::warn!("briefing webhook '{target_id}' {msg}");
                    crate::models::BriefingDeliveryLog {
                        channel: "webhook".to_string(),
                        target_id,
                        target_label: label,
                        status: "error".to_string(),
                        error: Some(msg),
                        delivered_at,
                    }
                }
            }
        });
    }

    let mut logs = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(log_entry) = res {
            logs.push(log_entry);
        }
    }
    logs
}

/// Generate, persist, and store on `article` the AI summary used as the
/// description when the "AI summary as description" preference is on and the
/// article has none yet. Shares the reader's summary prompt
/// (`commands::summary_system_prompt`), so a custom prompt set in Settings
/// shapes both paths identically, and the persisted result is cached the same
/// way — the next reader open (or send) shows it without spending another
/// API call. Runs off the connection lock: the completion is network work.
async fn ensure_ai_summary(
    app: &AppHandle,
    state: &AppState,
    article: &mut ArticleDetail,
) -> AppResult<()> {
    let article_id = article.id;
    let (cfg, system, user) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let (title, body) = crate::db::article_text(conn, article_id)?;
            let cfg = crate::commands::load_ai_config(conn)?;
            // A title-only item gives the model nothing to summarize and the
            // reader's summarize bails with the same error — mirror it so the
            // failure is explicit instead of a fabricated summary from the title.
            if body.trim().is_empty() {
                return Err(AppError::code("noArticleBody"));
            }
            Ok((
                cfg,
                crate::commands::summary_system_prompt(conn),
                crate::commands::summary_user_turn(&title, &body),
            ))
        })
        .await?;
    let http = state.http();
    let text = crate::ai::complete_chat(&http, &cfg, &system, &user, crate::ai::MAX_TOKENS).await?;
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::code("aiEmptyResponse"));
    }
    let text_for_db = text.clone();
    state
        .db
        .write(move |conn| crate::db::set_ai_summary(conn, article_id, &text_for_db))
        .await?;
    let _ = app.emit("mobile-sync", ());
    article.ai_summary = Some(text);
    Ok(())
}

/// Send the article through the integration `kind` names. Returns a
/// "view it" link when the target service reported one.
async fn dispatch(
    app: &AppHandle,
    client: &Client,
    kind: &str,
    use_ai_summary: bool,
    config: &IntegrationConfig,
    ctx: &ArticleContext,
    open_scheme_locally: bool,
) -> AppResult<Option<String>> {
    match kind {
        "cubox" => cubox(client, config, use_ai_summary, ctx).await,
        "readwise" => readwise(client, config, use_ai_summary, ctx).await,
        "instapaper" => instapaper(client, config, ctx).await,
        "outline" => outline(client, config, ctx).await,
        "readeck" => readeck(client, config, ctx).await,
        "zotero" => zotero(client, config, use_ai_summary, ctx).await,
        "obsidian" => obsidian(config, use_ai_summary, ctx).await,
        "eagle" => eagle(client, config, ctx).await,
        "webhook" => webhook(client, config, use_ai_summary, ctx).await,
        "urlScheme" => url_scheme(app, config, use_ai_summary, ctx, open_scheme_locally),
        _ => Err(AppError::code("integrationUnknown")),
    }
}

// ─────────────────────────── article context ───────────────────────────

/// Everything a sender needs about the article, pre-derived once.
struct ArticleContext {
    title: String,
    author: String,
    url: String,
    /// The best body HTML available (full-text extraction, else feed content).
    html: String,
    /// The body as Markdown (Outline document text, Obsidian note body,
    /// the webhook `[content_markdown]` token).
    markdown: String,
    /// Feed-style description: the body's plain text, truncated. The
    /// "AI summary as description" preference overrides this per sender.
    description: String,
    ai_summary: Option<String>,
    published_at: Option<String>,
    feed_title: String,
    /// Only resolved for the Obsidian frontmatter (`run_integration` fills it).
    feed_url: Option<String>,
    /// Lead/hero image URL on the article row, if any (used by Eagle when the
    /// body omits the hero image).
    image_url: Option<String>,
    /// Saved highlights for this article in reading order (Obsidian export).
    highlights: Vec<Highlight>,
}

impl ArticleContext {
    /// Build the context. The Markdown conversion and plain-text derivation
    /// parse the whole body HTML — CPU work done on the blocking pool, the
    /// same treatment `extract_fulltext` gives Readability.
    async fn build(
        article: ArticleDetail,
        feed_url: Option<String>,
        highlights: Vec<Highlight>,
    ) -> AppResult<Self> {
        let url = article
            .url
            .clone()
            .filter(|u| !u.trim().is_empty())
            .ok_or_else(|| AppError::code("noArticleUrl"))?;
        let html = article
            .extracted_html
            .clone()
            .or_else(|| article.content_html.clone())
            .unwrap_or_default();
        let (markdown, description) =
            tauri::async_runtime::spawn_blocking(move || derive_body(&html))
                .await
                .map_err(|e| AppError::other(format!("article context task: {e}")))?;
        Ok(Self {
            title: non_empty(&article.title).unwrap_or_else(|| url.clone()),
            author: article.author.clone().unwrap_or_default(),
            url,
            html: article
                .extracted_html
                .or(article.content_html)
                .unwrap_or_default(),
            markdown,
            description,
            ai_summary: article.ai_summary.filter(|s| !s.trim().is_empty()),
            published_at: article.published_at,
            feed_title: article.feed_title,
            feed_url,
            image_url: article.image_url.filter(|u| !u.trim().is_empty()),
            highlights,
        })
    }

    /// The description a sender should carry: the AI summary when the
    /// "AI summary as description" preference is on and one exists, else the
    /// feed-style description derived from the body.
    fn description_with(&self, use_ai_summary: bool) -> String {
        match use_ai_summary {
            true => self
                .ai_summary
                .clone()
                .unwrap_or_else(|| self.description.clone()),
            false => self.description.clone(),
        }
    }
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Derive the body's Markdown and plain-text description from its HTML —
/// the CPU-heavy part of building an [`ArticleContext`], split out so the
/// command can run it on the blocking pool and tests can exercise it directly.
fn derive_body(html: &str) -> (String, String) {
    let markdown = if html.is_empty() {
        String::new()
    } else {
        htmd::convert(html).unwrap_or_default()
    };
    let description = truncate_chars(plain_text(html).trim(), 300);
    (markdown, description)
}

/// Entity-decoded text of an HTML fragment — text nodes joined with spaces.
/// (Feed HTML arrives sanitized, so script/style nodes never contribute.)
fn plain_text(html: &str) -> String {
    let doc = scraper::Html::parse_fragment(html);
    let mut out = String::new();
    for node in doc.tree.nodes() {
        if let scraper::node::Node::Text(t) = node.value() {
            let s = t.trim();
            if !s.is_empty() {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(s);
            }
        }
    }
    out
}

/// Truncate to at most `max` characters without splitting a UTF-8 boundary.
fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// RFC-3339 timestamp reduced to whole seconds with a `Z` suffix — the shape
/// Zotero's `accessDate` and the Obsidian frontmatter expect.
fn naive_iso(ts: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

// ─────────────────────────── placeholder engine ───────────────────────────

/// Context a custom template interpolates from.
pub(crate) struct PlaceholderContext<'a> {
    pub title: &'a str,
    pub url: &'a str,
    pub content_html: &'a str,
    pub content_markdown: &'a str,
    /// AI summary when that preference is on, else the feed-style description.
    pub summary: &'a str,
    pub description: &'a str,
    pub author: &'a str,
    pub published_at: &'a str,
}

/// How a token's value is escaped when substituted.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum TokenMode {
    /// URL position — fully percent-encoded (`encodeURIComponent`).
    Url,
    /// Header position — verbatim.
    Raw,
    /// Body position — JSON-escaped when the body declares `application/json`.
    Json { json_body: bool },
}

/// The eight tokens a custom template may interpolate, in display order.
pub(crate) const PLACEHOLDER_TOKENS: [&str; 8] = [
    "[title]",
    "[url]",
    "[content_html]",
    "[content_markdown]",
    "[summary]",
    "[description]",
    "[author]",
    "[published_at]",
];

fn token_value<'a>(ctx: &'a PlaceholderContext<'_>, token: &str) -> &'a str {
    match token {
        "[title]" => ctx.title,
        "[url]" => ctx.url,
        "[content_html]" => ctx.content_html,
        "[content_markdown]" => ctx.content_markdown,
        "[summary]" => ctx.summary,
        "[description]" => ctx.description,
        "[author]" => ctx.author,
        "[published_at]" => ctx.published_at,
        _ => "",
    }
}

/// Percent-encode everything outside the unreserved set — a stricter
/// `encodeURIComponent` (safe in both query strings and path segments).
fn url_encode(value: &str) -> String {
    const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    utf8_percent_encode(value, UNRESERVED).to_string()
}

/// JSON-escape a string for splicing inside a JSON body's quoted value
/// (the escaped content `JSON.stringify` would produce, without the quotes).
/// Strips exactly one leading/trailing quote — a `trim_matches` would also
/// eat a trailing *escaped* quote inside the value.
fn json_escape(value: &str) -> String {
    let quoted = serde_json::to_string(value).unwrap_or_default();
    let inner = quoted.strip_prefix('"').unwrap_or(&quoted);
    inner.strip_suffix('"').unwrap_or(inner).to_string()
}

pub(crate) fn replace_placeholders(
    template: &str,
    ctx: &PlaceholderContext<'_>,
    mode: TokenMode,
) -> String {
    let escape = |value: &str| match mode {
        TokenMode::Url => url_encode(value),
        TokenMode::Raw => value.to_string(),
        TokenMode::Json { json_body } => {
            if json_body {
                json_escape(value)
            } else {
                value.to_string()
            }
        }
    };
    // Single left-to-right scan: each token is replaced once and its escaped
    // value is appended without being rescanned, so article content that
    // itself contains a literal token (a title like "use [summary] here")
    // can never be re-expanded into another field's slot.
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    'scan: while !rest.is_empty() {
        for token in PLACEHOLDER_TOKENS {
            if let Some(after) = rest.strip_prefix(token) {
                out.push_str(&escape(token_value(ctx, token)));
                rest = after;
                continue 'scan;
            }
        }
        // No token starts here — copy one character and move on. Tokens are
        // ASCII, so the scan only ever matches at char boundaries.
        let ch = rest.chars().next().expect("non-empty checked above");
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

/// Normalize a webhook's headers: trim + lowercase keys, substitute tokens
/// verbatim, drop empty keys, and default `Content-Type` to
/// `application/json` for the body-carrying methods that ship a body without
/// declaring one (mirrors what every JSON API the webhook form targets
/// expects).
pub(crate) fn effective_headers(
    method: &str,
    headers: &std::collections::HashMap<String, String>,
    ctx: &PlaceholderContext<'_>,
    has_body: bool,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut has_content_type = false;
    for (key, value) in headers {
        let key = key.trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        let value = replace_placeholders(value, ctx, TokenMode::Raw);
        if key == "content-type" && !value.trim().is_empty() {
            has_content_type = true;
        }
        out.push((key, value));
    }
    let body_method = matches!(method, "POST" | "PUT" | "PATCH");
    if has_body && body_method && !has_content_type {
        out.push(("content-type".to_string(), "application/json".to_string()));
    }
    out
}

// ─────────────────────────── HTTP plumbing ───────────────────────────

/// API responses are small JSON — 1 MiB stops a misbehaving endpoint from
/// buffering unbounded output while leaving real responses untouched.
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

/// Read a response body, aborting past `MAX_RESPONSE_BYTES`.
async fn read_body_capped(mut resp: reqwest::Response) -> AppResult<String> {
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| AppError::other(describe_reqwest_error(&e)))?
    {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(AppError::other("response too large"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// A reqwest error message that never quotes the request URL — webhook URLs
/// routinely embed API keys as query parameters.
fn describe_reqwest_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "request timed out".to_string()
    } else if e.is_connect() {
        "connection failed".to_string()
    } else {
        match e.status() {
            Some(s) => format!("HTTP {s}"),
            None => "request failed".to_string(),
        }
    }
}

/// First 200 characters of a response body, for the error toast. Control
/// characters are dropped so the toast stays one line.
fn response_snippet(body: &str) -> String {
    let one_line: String = body.chars().filter(|c| !c.is_control()).take(200).collect();
    truncate_chars(one_line.trim(), 200)
}

/// Send a request, cap the read, and turn a non-2xx into an error carrying
/// the status and a short server-message snippet.
async fn finish(req: reqwest::RequestBuilder) -> AppResult<String> {
    let resp = req
        .send()
        .await
        .map_err(|e| AppError::other(describe_reqwest_error(&e)))?;
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        return Err(AppError::other(format!(
            "HTTP {status}: {}",
            response_snippet(&body)
        )));
    }
    Ok(body)
}

/// Parse a response body as JSON, tolerating non-JSON (some services answer
/// with an empty body on success).
fn parse_json(body: &str) -> Option<Value> {
    serde_json::from_str(body).ok()
}

/// Read `key` from a response, accepting both the bare object and Outline's
/// `{ "data": … }` wrapper.
fn json_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get("data")
        .and_then(|d| d.get(key))
        .or_else(|| v.get(key))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// Pick the Outline collection whose name matches (case-insensitive) from a
/// `collections.list` response — the items live under `data`, but the bare
/// array shape is accepted too.
fn outline_collection_id(v: &Value, name: &str) -> Option<String> {
    let items = v.get("data").unwrap_or(v).as_array()?;
    items
        .iter()
        .filter_map(|c| {
            let id = c.get("id").and_then(Value::as_str)?;
            let cname = c.get("name").and_then(Value::as_str)?;
            Some((cname, id))
        })
        .find(|(cname, _)| cname.eq_ignore_ascii_case(name))
        .map(|(_, id)| id.to_string())
        .filter(|id| !id.is_empty())
}

/// A missing credential — the settings UI marks which fields are required,
/// so a generic localized message is enough here.
fn require<'a>(value: &'a Option<String>, _what: &str) -> AppResult<&'a str> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::code("integrationNotConfigured"))
}

// ─────────────────────────── built-in senders ───────────────────────────

/// Cubox — POST to the user's personal API URL.
async fn cubox(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let api_url = require(&config.api_url, "Cubox API URL")?;
    finish(
        client
            .post(api_url)
            .header(CONTENT_TYPE, "application/json")
            .json(&json!({
                "type": "url",
                "content": ctx.url,
                "title": ctx.title,
                "description": ctx.description_with(use_ai_summary),
                "tags": [],
                "folder": "",
            })),
    )
    .await?;
    Ok(None)
}

/// Readwise Reader — Save API v3.
async fn readwise(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let token = require(&config.token, "Readwise token")?;
    let mut body = serde_json::Map::new();
    body.insert("url".into(), json!(ctx.url));
    body.insert("title".into(), json!(ctx.title));
    if !ctx.html.is_empty() {
        body.insert("html".into(), json!(ctx.html));
    }
    if !ctx.author.is_empty() {
        body.insert("author".into(), json!(ctx.author));
    }
    body.insert(
        "summary".into(),
        json!(ctx.description_with(use_ai_summary)),
    );
    if let Some(published) = ctx.published_at.as_deref() {
        body.insert("published_date".into(), json!(published));
    }
    body.insert("saved_using".into(), json!("Papr"));
    let resp = finish(
        client
            .post("https://readwise.io/api/v3/save/")
            .header(CONTENT_TYPE, "application/json")
            .bearer_auth(token)
            .json(&Value::Object(body)),
    )
    .await?;
    Ok(parse_json(&resp)
        .as_ref()
        .and_then(|v| json_field(v, "url"))
        .map(String::from))
}

/// Instapaper — simple add API with HTTP Basic credentials.
async fn instapaper(
    client: &Client,
    config: &IntegrationConfig,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let username = require(&config.username, "Instapaper username")?;
    let password = require(&config.password, "Instapaper password")?;
    let credentials =
        base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    let url = format!(
        "https://www.instapaper.com/api/add?url={}&title={}",
        url_encode(&ctx.url),
        url_encode(&ctx.title)
    );
    let body = finish(
        client
            .post(url)
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header("Authorization", format!("Basic {credentials}")),
    )
    .await?;
    // Success answers `{"bookmark_id": 123, …}`; the link follows the reader
    // URL shape. A non-JSON answer still counts as saved.
    let id = parse_json(&body).and_then(|v| v.get("bookmark_id").and_then(Value::as_i64));
    Ok(id.map(|i| format!("https://www.instapaper.com/read/{i}")))
}

/// Outline — resolve the collection (name → id) then create the document.
async fn outline(
    client: &Client,
    config: &IntegrationConfig,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let endpoint = require(&config.endpoint, "Outline endpoint")?
        .trim_end_matches('/')
        .to_string();
    let token = require(&config.token, "Outline token")?;
    let collection = require(&config.collection, "Outline collection")?;

    let collection_id = match is_uuid_like(collection) {
        true => collection.to_string(),
        false => {
            // `collections.info` only accepts a UUID id, so a collection
            // *name* is resolved through `collections.list`, which filters by
            // a free-form `query`; the exact match (case-insensitive) then
            // happens client-side.
            let body = finish(
                client
                    .post(format!("{endpoint}/collections.list"))
                    .header(CONTENT_TYPE, "application/json")
                    .bearer_auth(token)
                    .json(&json!({ "query": collection })),
            )
            .await?;
            parse_json(&body)
                .and_then(|v| outline_collection_id(&v, collection))
                .ok_or_else(|| AppError::other("could not resolve the Outline collection name"))?
        }
    };

    let body = finish(
        client
            .post(format!("{endpoint}/documents.create"))
            .header(CONTENT_TYPE, "application/json")
            .bearer_auth(token)
            .json(&json!({
                "title": ctx.title,
                "text": ctx.markdown,
                "collectionId": collection_id,
                "publish": true,
            })),
    )
    .await?;
    Ok(parse_json(&body)
        .as_ref()
        .and_then(|v| json_field(v, "url"))
        .map(String::from))
}

/// `36-8-4-4-4-12` hex UUID shape (any version — the check only decides
/// whether an Outline collection id needs a name→id round trip).
fn is_uuid_like(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, b) in bytes.iter().enumerate() {
        let dash = matches!(i, 8 | 13 | 18 | 23);
        match dash {
            true if *b != b'-' => return false,
            false if !b.is_ascii_hexdigit() => return false,
            _ => {}
        }
    }
    true
}

/// Readeck — bookmark API, multipart form, link from `Location`.
async fn readeck(
    client: &Client,
    config: &IntegrationConfig,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let endpoint = require(&config.endpoint, "Readeck endpoint")?
        .trim_end_matches('/')
        .to_string();
    let token = require(&config.token, "Readeck token")?;
    let form = reqwest::multipart::Form::new()
        .text("url", ctx.url.clone())
        .text("title", ctx.title.clone());
    let resp = client
        .post(format!("{endpoint}/api/bookmarks"))
        .bearer_auth(token)
        .multipart(form)
        .send()
        .await
        .map_err(|e| AppError::other(describe_reqwest_error(&e)))?;
    let location = resp
        .headers()
        .get(LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        return Err(AppError::other(format!(
            "HTTP {status}: {}",
            response_snippet(&body)
        )));
    }
    Ok(location)
}

/// Zotero — one `webpage` item posted to the user library.
async fn zotero(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let user_id = require(&config.user_id, "Zotero user id")?;
    let token = require(&config.token, "Zotero API key")?;
    let creators = if ctx.author.is_empty() {
        Vec::new()
    } else {
        vec![json!({
            "creatorType": "author",
            "firstName": ctx.author,
            "lastName": "",
        })]
    };
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let date = ctx
        .published_at
        .as_deref()
        .and_then(naive_iso)
        .unwrap_or_default();
    let body = finish(
        client
            .post(format!("https://api.zotero.org/users/{user_id}/items"))
            .header(CONTENT_TYPE, "application/json")
            .header("Zotero-API-Key", token)
            .json(&json!([{
                "itemType": "webpage",
                "title": ctx.title,
                "creators": creators,
                "abstractNote": ctx.description_with(use_ai_summary),
                "websiteTitle": ctx.title,
                "websiteType": "",
                "date": date,
                "url": ctx.url,
                "accessDate": now,
                "language": "",
                "shortTitle": "",
                "rights": "",
                "extra": "",
                "tags": [],
                "collections": [],
                "relations": {},
            }])),
    )
    .await?;
    // Zotero answers 200 even when individual items fail — the write
    // endpoint reports them in the response's `failed` object. Anything but
    // a parseable response counts as a failed send too.
    let value =
        parse_json(&body).ok_or_else(|| AppError::other("Zotero returned a non-JSON response"))?;
    if let Some(message) = zotero_failure(&value) {
        return Err(AppError::other(format!(
            "Zotero rejected the item: {message}"
        )));
    }
    Ok(None)
}

/// The message of the first per-item failure in a Zotero write response.
fn zotero_failure(v: &Value) -> Option<String> {
    let failed = v.get("failed")?.as_object()?;
    (!failed.is_empty()).then(|| {
        failed
            .values()
            .find_map(|e| {
                e.get("message")
                    .or_else(|| e.get("error"))
                    .and_then(Value::as_str)
                    .map(String::from)
            })
            .unwrap_or_else(|| "unknown error".to_string())
    })
}

/// Obsidian — write the note into the vault directory (desktop-local file
/// write; the vault path is chosen in Settings and validated on save).
async fn obsidian(
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let vault = require(&config.vault_path, "Obsidian vault path")?;
    let base = obsidian_note_stem(&ctx.title, ctx.published_at.as_deref().unwrap_or(""));
    let path = std::path::Path::new(vault).join(format!("{base}.md"));
    let content = obsidian_note(ctx, use_ai_summary);
    tauri::async_runtime::spawn_blocking(move || {
        // Atomic create: `create_new` refuses an existing file outright, so
        // two processes saving the same-named note concurrently can never
        // overwrite each other (an `exists()` pre-check would race).
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut file| std::io::Write::write_all(&mut file, content.as_bytes()))
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => AppError::code("obsidianNoteExists"),
                _ => AppError::other(format!("could not write the note: {e}")),
            })
    })
    .await
    .map_err(|e| AppError::other(format!("note task: {e}")))??;
    Ok(None)
}

/// Note file stem: keep letters (including CJK), digits and a few safe
/// punctuation marks, replace the rest with `_`, cap at 80 chars. A stem
/// without any letter or digit (symbol-only title) falls back to the
/// published date so the note name stays meaningful.
fn obsidian_note_stem(title: &str, fallback: &str) -> String {
    let mapped = |s: &str| {
        let replaced: String = s
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        truncate_chars(replaced.trim(), 80)
    };
    let title_stem = non_empty(title).map(|t| mapped(&t));
    let fallback_stem = non_empty(fallback).map(|f| mapped(&f));
    title_stem
        .filter(|s| s.chars().any(|c| c.is_alphanumeric()))
        .or_else(|| fallback_stem.filter(|s| s.chars().any(|c| c.is_alphanumeric())))
        .unwrap_or_else(|| "note".to_string())
}

/// YAML frontmatter + Markdown body, mirroring the note layout the built-in
/// integrations write: metadata first, then the article as a heading and body.
fn obsidian_note(ctx: &ArticleContext, use_ai_summary: bool) -> String {
    let mut fm = String::from("---\n");
    fm.push_str(&format!("url: {}\n", ctx.url));
    if !ctx.author.is_empty() {
        fm.push_str(&format!("author: {}\n", json_quote(&ctx.author)));
    }
    if let Some(published) = ctx.published_at.as_deref().and_then(naive_iso) {
        fm.push_str(&format!("publishedAt: {published}\n"));
    }
    let description = ctx.description_with(use_ai_summary);
    if !description.is_empty() {
        fm.push_str(&yaml_block("description", &description));
    }
    fm.push_str("tags:\n  - papr\n");
    if !ctx.feed_title.is_empty() {
        fm.push_str(&format!("feedTitle: {}\n", json_quote(&ctx.feed_title)));
    }
    if let Some(feed_url) = ctx.feed_url.as_deref().filter(|u| !u.is_empty()) {
        fm.push_str(&format!("feedUrl: {feed_url}\n"));
    }
    fm.push_str("---\n");
    let mut note = format!("{fm}\n# {}\n\n{}", ctx.title, ctx.markdown);
    if !ctx.highlights.is_empty() {
        note.push_str("\n\n## Highlights\n");
        for hl in &ctx.highlights {
            note.push('\n');
            for line in hl.quote.lines() {
                note.push_str("> ");
                note.push_str(line);
                note.push('\n');
            }
            let trimmed_note = hl.note.trim();
            if !trimmed_note.is_empty() {
                note.push('\n');
                note.push_str(trimmed_note);
                note.push('\n');
            }
        }
    }
    note
}

/// Export highlights Markdown into a configured Obsidian vault directory.
/// Never overwrites an existing file: uses atomic `create_new(true)` writes
/// and appends a UTC timestamp (and numeric disambiguator if needed) on
/// filename collision. Returns the final filename written.
#[tauri::command]
pub async fn export_highlights_obsidian(
    vault_path: String,
    filename: String,
    content: String,
) -> AppResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_obsidian_highlights_file(std::path::Path::new(&vault_path), &filename, &content)
    })
    .await
    .map_err(|e| AppError::other(format!("export highlights task: {e}")))?
}

fn write_obsidian_highlights_file(
    vault: &std::path::Path,
    filename: &str,
    content: &str,
) -> AppResult<String> {
    if vault.as_os_str().is_empty() || !vault.is_dir() {
        return Err(AppError::other(
            "Obsidian vault path is not a valid directory",
        ));
    }
    let raw_stem = filename.strip_suffix(".md").unwrap_or(filename);
    let sanitized = obsidian_note_stem(raw_stem, "Papr Highlights");
    // Strip leading dots so a stem can never resolve to `.` or `..` or hidden files.
    let base = sanitized.trim_start_matches('.');
    let base = if base.is_empty() {
        "Papr Highlights"
    } else {
        base
    };

    let try_create = |name: &str| -> std::io::Result<()> {
        let path = vault.join(name);
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut file| std::io::Write::write_all(&mut file, content.as_bytes()))
    };

    let first_name = format!("{base}.md");
    match try_create(&first_name) {
        Ok(()) => return Ok(first_name),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(AppError::other(format!("could not write the note: {e}"))),
    }

    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let stamped_name = format!("{base}-{stamp}.md");
    match try_create(&stamped_name) {
        Ok(()) => return Ok(stamped_name),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(AppError::other(format!("could not write the note: {e}"))),
    }

    for n in 2..=100 {
        let candidate = format!("{base}-{stamp}-{n}.md");
        match try_create(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::other(format!("could not write the note: {e}"))),
        }
    }

    Err(AppError::code("obsidianNoteExists"))
}

// ─────────────────────────── AnkiConnect ───────────────────────────

/// Default local HTTP API endpoint exposed by the AnkiConnect desktop add-on.
const ANKICONNECT_DEFAULT_ENDPOINT: &str = "http://127.0.0.1:8765";
const ANKICONNECT_DEFAULT_DECK: &str = "Papr";
const ANKICONNECT_DEFAULT_NOTE_TYPE: &str = "Basic";
const ANKICONNECT_TIMEOUT_SECS: u64 = 10;

/// Highlight payload received from the frontend for AnkiConnect export.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiHighlightInput {
    pub id: i64,
    pub quote: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub article_title: String,
    #[serde(default)]
    pub article_url: Option<String>,
    #[serde(default)]
    pub feed_title: String,
}

/// Summary returned to the frontend after posting `addNotes` to AnkiConnect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiExportResult {
    pub added: usize,
    pub duplicates: usize,
    pub total: usize,
}

fn validate_ankiconnect_endpoint(endpoint: Option<&str>) -> AppResult<String> {
    let raw = endpoint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(ANKICONNECT_DEFAULT_ENDPOINT);
    let parsed =
        url::Url::parse(raw).map_err(|_| AppError::other("Invalid AnkiConnect endpoint URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err(AppError::other(
            "AnkiConnect endpoint must use http:// or https://",
        ));
    }
    Ok(parsed.to_string())
}

fn escape_anki_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '\n' => out.push_str("<br>"),
            '\r' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn build_ankiconnect_add_notes_payload(
    deck_name: &str,
    note_type: &str,
    items: &[AnkiHighlightInput],
) -> Value {
    let notes: Vec<Value> = items
        .iter()
        .map(|item| {
            let front = format!(
                "<blockquote>{}</blockquote>",
                escape_anki_html(item.quote.trim())
            );
            let mut back_parts: Vec<String> = Vec::new();
            let note = item.note.trim();
            if !note.is_empty() {
                back_parts.push(format!("<p>{}</p>", escape_anki_html(note)));
            }
            let title = item.article_title.trim();
            let feed = item.feed_title.trim();
            let source_label = if !title.is_empty() && !feed.is_empty() {
                format!("{title} · {feed}")
            } else if !title.is_empty() {
                title.to_string()
            } else if !feed.is_empty() {
                feed.to_string()
            } else {
                "Papr".to_string()
            };
            let source_html = match item
                .article_url
                .as_deref()
                .map(str::trim)
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
            {
                Some(url) => format!(
                    "<p><a href=\"{}\">{}</a></p>",
                    escape_anki_html(url),
                    escape_anki_html(&source_label)
                ),
                None => format!("<p>{}</p>", escape_anki_html(&source_label)),
            };
            back_parts.push(source_html);

            json!({
                "deckName": deck_name,
                "modelName": note_type,
                "fields": {
                    "Front": front,
                    "Back": back_parts.join("\n"),
                },
                "options": {
                    "allowDuplicate": false,
                    "duplicateScope": "deck",
                },
                "tags": ["papr", "papr-highlight", format!("papr-hl-{}", item.id)],
            })
        })
        .collect();

    json!({
        "action": "addNotes",
        "version": 6,
        "params": {
            "notes": notes,
        }
    })
}

fn parse_ankiconnect_add_notes_response(body: &str, total: usize) -> AppResult<AnkiExportResult> {
    let parsed: Value = serde_json::from_str(body)
        .map_err(|_| AppError::other("AnkiConnect returned an unreadable response"))?;
    if let Some(err) = parsed.get("error").and_then(Value::as_str) {
        if !err.trim().is_empty() {
            return Err(AppError::other(format!("AnkiConnect error: {err}")));
        }
    }
    let results = parsed
        .get("result")
        .and_then(Value::as_array)
        .ok_or_else(|| AppError::other("AnkiConnect response missing result list"))?;
    let mut added = 0usize;
    let mut duplicates = 0usize;
    for entry in results {
        if entry.is_null() {
            duplicates += 1;
        } else {
            added += 1;
        }
    }
    Ok(AnkiExportResult {
        added,
        duplicates,
        total,
    })
}

/// Export selected or filtered highlights to a local Anki desktop collection
/// via the AnkiConnect HTTP API (`addNotes`, version 6).
#[tauri::command]
pub async fn export_highlights_ankiconnect(
    state: State<'_, AppState>,
    endpoint: Option<String>,
    deck_name: Option<String>,
    note_type: Option<String>,
    highlights: Vec<AnkiHighlightInput>,
) -> AppResult<AnkiExportResult> {
    if highlights.is_empty() {
        return Ok(AnkiExportResult {
            added: 0,
            duplicates: 0,
            total: 0,
        });
    }
    let url = validate_ankiconnect_endpoint(endpoint.as_deref())?;
    let deck = deck_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(ANKICONNECT_DEFAULT_DECK);
    let model = note_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(ANKICONNECT_DEFAULT_NOTE_TYPE);

    let payload = build_ankiconnect_add_notes_payload(deck, model, &highlights);
    let client = if is_loopback_url(&url) {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(ANKICONNECT_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|_| state.http())
    } else {
        state.http()
    };

    let resp = client
        .post(&url)
        .timeout(std::time::Duration::from_secs(ANKICONNECT_TIMEOUT_SECS))
        .header(CONTENT_TYPE, "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|_| {
            AppError::other(format!(
                "Could not connect to AnkiConnect at {url}. Open Anki desktop with the AnkiConnect add-on enabled and try again."
            ))
        })?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|_| AppError::other("Could not read response from AnkiConnect"))?;
    if !status.is_success() {
        return Err(AppError::other(format!(
            "AnkiConnect returned HTTP {}",
            status.as_u16()
        )));
    }
    parse_ankiconnect_add_notes_response(&body, highlights.len())
}

/// A JSON-quoted scalar — YAML accepts JSON string syntax, so this is both a
/// valid YAML quoted string and escapes any embedded quote or newline.
fn json_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// A multi-line scalar as a YAML `|-` block, each line indented two spaces.
fn yaml_block(key: &str, value: &str) -> String {
    let mut out = format!("{key}: |-\n");
    for line in value.lines() {
        out.push_str(&format!("  {line}\n"));
    }
    out
}

// ─────────────────────────── Eagle ───────────────────────────

/// Default local HTTP API origin exposed by the Eagle desktop app.
const EAGLE_DEFAULT_ENDPOINT: &str = "http://localhost:41595";
const EAGLE_TIMEOUT_SECS: u64 = 10;

/// Normalize and validate the Eagle API endpoint, appending `/api/item/addFromURLs`.
fn eagle_add_from_urls_endpoint(endpoint: Option<&str>) -> AppResult<String> {
    let raw = endpoint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(EAGLE_DEFAULT_ENDPOINT);
    let parsed = url::Url::parse(raw)
        .map_err(|_| AppError::coded_detail("eagleFailed", "invalid Eagle endpoint URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err(AppError::coded_detail(
            "eagleFailed",
            "Eagle endpoint must use http:// or https://",
        ));
    }
    let base = raw.trim_end_matches('/');
    Ok(format!("{base}/api/item/addFromURLs"))
}

/// Whether `url` targets a loopback interface (so a configured HTTP proxy
/// shouldn't hijack traffic meant for the local Eagle instance).
fn is_loopback_url(endpoint: &str) -> bool {
    url::Url::parse(endpoint)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|h| matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]"))
}

/// Resolve a possibly-relative image URL against `base_url` and enforce an
/// `http://` or `https://` URL with a host. Rejects `data:`, `blob:`, `file:`,
/// `javascript:`, and malformed inputs.
fn resolve_and_validate_image_url(raw: &str, base_url: Option<&str>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = match url::Url::parse(trimmed) {
        Ok(u) => u,
        Err(_) => {
            let base = base_url.map(str::trim).filter(|s| !s.is_empty())?;
            url::Url::parse(base).ok()?.join(trimmed).ok()?
        }
    };
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return None;
    }
    Some(parsed.to_string())
}

/// Extract unique, validated `http(s)` image URLs from an article's HTML body
/// (plus its hero image when not already present), preserving reading order.
fn extract_article_image_urls(
    html: &str,
    article_url: &str,
    hero_image_url: Option<&str>,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    let mut push_if_valid = |raw: &str| {
        if let Some(resolved) = resolve_and_validate_image_url(raw, Some(article_url)) {
            if seen.insert(resolved.clone()) {
                out.push(resolved);
            }
        }
    };

    if let Some(hero) = hero_image_url {
        push_if_valid(hero);
    }

    if !html.is_empty() {
        let doc = scraper::Html::parse_fragment(html);
        if let Ok(sel) = scraper::Selector::parse("img") {
            for el in doc.select(&sel) {
                let raw = el
                    .value()
                    .attr("data-papr-src")
                    .or_else(|| el.value().attr("src"));
                if let Some(src) = raw {
                    push_if_valid(src);
                }
            }
        }
    }

    out
}

/// Build the JSON body for Eagle's `POST /api/item/addFromURLs` endpoint
/// (mirroring RSSNext/Folo's `saveMediaToEagle` contract).
fn build_eagle_payload(
    urls: &[String],
    website: Option<&str>,
    name: Option<&str>,
    referer: Option<&str>,
) -> Value {
    let website = website.map(str::trim).filter(|s| !s.is_empty());
    let name = name.map(str::trim).filter(|s| !s.is_empty());
    let referer = referer.map(str::trim).filter(|s| !s.is_empty());

    let items: Vec<Value> = urls
        .iter()
        .map(|url| {
            let mut item = serde_json::Map::new();
            item.insert("url".into(), json!(url));
            if let Some(n) = name {
                item.insert("name".into(), json!(n));
            }
            if let Some(w) = website {
                item.insert("website".into(), json!(w));
            }
            if let Some(r) = referer {
                item.insert("headers".into(), json!({ "referer": r }));
            }
            Value::Object(item)
        })
        .collect();

    json!({ "items": items })
}

/// Validate Eagle's JSON response (`{ "status": "success" }`).
fn parse_eagle_response(body: &str) -> AppResult<()> {
    let v = parse_json(body).ok_or_else(|| {
        AppError::coded_detail("eagleFailed", "Eagle returned a non-JSON response")
    })?;
    if v.get("status").and_then(Value::as_str) == Some("success") {
        return Ok(());
    }
    let detail = v
        .get("message")
        .or_else(|| v.get("data"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let snippet = response_snippet(body);
            if snippet.is_empty() {
                "unexpected response from Eagle".to_string()
            } else {
                snippet
            }
        });
    Err(AppError::coded_detail("eagleFailed", detail))
}

/// POST a prepared payload to Eagle's `/api/item/addFromURLs` endpoint.
async fn send_to_eagle(client: &Client, endpoint: Option<&str>, payload: &Value) -> AppResult<()> {
    let url = eagle_add_from_urls_endpoint(endpoint)?;
    let local_client = if is_loopback_url(&url) {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(EAGLE_TIMEOUT_SECS))
            .build()
            .ok()
    } else {
        None
    };
    let http = local_client.as_ref().unwrap_or(client);
    let resp = http
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .timeout(std::time::Duration::from_secs(EAGLE_TIMEOUT_SECS))
        .json(payload)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                AppError::code("eagleTimeout")
            } else if e.is_connect() {
                AppError::code("eagleUnreachable")
            } else {
                AppError::coded_detail("eagleFailed", describe_reqwest_error(&e))
            }
        })?;
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        return Err(AppError::coded_detail(
            "eagleFailed",
            format!("HTTP {status}: {}", response_snippet(&body)),
        ));
    }
    parse_eagle_response(&body)
}

/// Eagle built-in integration — saves all images from the current article to Eagle.
async fn eagle(
    client: &Client,
    config: &IntegrationConfig,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let urls = extract_article_image_urls(&ctx.html, &ctx.url, ctx.image_url.as_deref());
    if urls.is_empty() {
        return Err(AppError::code("eagleNoImages"));
    }
    let payload = build_eagle_payload(&urls, Some(&ctx.url), Some(&ctx.title), Some(&ctx.url));
    send_to_eagle(client, config.endpoint.as_deref(), &payload).await?;
    Ok(None)
}

/// Save one or more specific image URLs (e.g. a user-selected image inside an
/// article) directly to the local Eagle app via `POST /api/item/addFromURLs`.
#[tauri::command]
pub async fn save_images_to_eagle(
    state: State<'_, AppState>,
    urls: Vec<String>,
    website: Option<String>,
    title: Option<String>,
    referer: Option<String>,
    endpoint: Option<String>,
) -> AppResult<usize> {
    let mut seen = std::collections::HashSet::new();
    let mut valid = Vec::new();
    for raw in &urls {
        if let Some(resolved) = resolve_and_validate_image_url(raw, website.as_deref()) {
            if seen.insert(resolved.clone()) {
                valid.push(resolved);
            }
        }
    }
    if valid.is_empty() {
        return Err(AppError::code("eagleInvalidImageUrl"));
    }
    let effective_referer = referer
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| website.as_deref().map(str::trim).filter(|s| !s.is_empty()));
    let payload = build_eagle_payload(
        &valid,
        website.as_deref(),
        title.as_deref(),
        effective_referer,
    );
    let client = state.http();
    send_to_eagle(&client, endpoint.as_deref(), &payload).await?;
    Ok(valid.len())
}

// ─────────────────────────── custom integrations ───────────────────────────

/// The body-carrying methods a webhook may choose.
const WEBHOOK_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// URL schemes a template may never open, whatever the user configured —
/// each can execute content or reach local resources by design.
const BLOCKED_SCHEMES: [&str; 10] = [
    "data",
    "file",
    "blob",
    "javascript",
    "vbscript",
    "jar",
    "view-source",
    "ms-msdt",
    "search-ms",
    "smb",
];

/// Validate a substituted scheme URL: a real scheme, a registered-looking
/// name, and not one of the blocklisted families.
fn validate_scheme_url(url: &str) -> AppResult<()> {
    let Some((scheme, rest)) = url.split_once("://") else {
        return Err(AppError::code("integrationSchemeInvalid"));
    };
    let scheme_ok = !scheme.is_empty()
        && scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !scheme_ok || rest.is_empty() || BLOCKED_SCHEMES.contains(&scheme.to_lowercase().as_str()) {
        return Err(AppError::code("integrationSchemeInvalid"));
    }
    Ok(())
}

async fn webhook(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let raw_method = require(&config.method, "webhook method")?.to_ascii_uppercase();
    if !WEBHOOK_METHODS.contains(&raw_method.as_str()) {
        return Err(AppError::code("integrationMethodInvalid"));
    }
    let method = Method::from_bytes(raw_method.as_bytes())
        .map_err(|_| AppError::code("integrationMethodInvalid"))?;
    let raw_url = require(&config.url, "webhook URL")?;

    let headers = config.headers.clone().unwrap_or_default();
    let summary = ctx.description_with(use_ai_summary);
    let tmpl_ctx = PlaceholderContext {
        title: ctx.title.as_str(),
        url: ctx.url.as_str(),
        content_html: ctx.html.as_str(),
        content_markdown: ctx.markdown.as_str(),
        summary: summary.as_str(),
        description: ctx.description.as_str(),
        author: ctx.author.as_str(),
        published_at: ctx.published_at.as_deref().unwrap_or(""),
    };
    let url = replace_placeholders(raw_url, &tmpl_ctx, TokenMode::Url);
    let resolved_headers =
        effective_headers(&raw_method, &headers, &tmpl_ctx, config.body.is_some());
    let json_body = resolved_headers
        .iter()
        .any(|(k, v)| k == "content-type" && v.to_lowercase().contains("application/json"));

    let body = config
        .body
        .as_deref()
        .filter(|b| !b.is_empty())
        .map(|b| replace_placeholders(b, &tmpl_ctx, TokenMode::Json { json_body }));

    let mut req = client.request(method, &url);
    for (name, value) in &resolved_headers {
        req = match (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            (Ok(n), Ok(v)) => req.header(n, v),
            // Same policy as `header` above: report the header, not its value.
            _ => {
                return Err(AppError::other(format!(
                    "invalid header name or value: {name}"
                )))
            }
        };
    }
    match body {
        Some(b) => finish(req.body(b)).await?,
        None => finish(req).await?,
    };
    Ok(None)
}

/// Open a `scheme://…` integration through the OS handler.
fn url_scheme(
    app: &AppHandle,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
    open_locally: bool,
) -> AppResult<Option<String>> {
    let raw = require(&config.scheme, "URL scheme")?;
    let summary = ctx.description_with(use_ai_summary);
    let ctx = PlaceholderContext {
        title: ctx.title.as_str(),
        url: ctx.url.as_str(),
        content_html: ctx.html.as_str(),
        content_markdown: ctx.markdown.as_str(),
        summary: summary.as_str(),
        description: ctx.description.as_str(),
        author: ctx.author.as_str(),
        published_at: ctx.published_at.as_deref().unwrap_or(""),
    };
    let url = replace_placeholders(raw, &ctx, TokenMode::Url);
    validate_scheme_url(&url)?;
    if !open_locally {
        return Ok(Some(url));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::other(format!("could not open the URL: {e}")))?;
    Ok(None)
}

// ─────────────────────────── tests ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> PlaceholderContext<'static> {
        PlaceholderContext {
            title: "Hello \"world\"",
            url: "https://example.com/a b?x=1",
            content_html: "<p>hi</p>",
            content_markdown: "hi",
            summary: "sum",
            description: "desc",
            author: "Ada",
            published_at: "2026-01-02T03:04:05Z",
        }
    }

    #[test]
    fn placeholders_url_mode_encodes() {
        let out = replace_placeholders(
            "https://hook.test/?u=[url]&t=[title]",
            &ctx(),
            TokenMode::Url,
        );
        assert_eq!(
            out,
            "https://hook.test/?u=https%3A%2F%2Fexample.com%2Fa%20b%3Fx%3D1&t=Hello%20%22world%22"
        );
    }

    #[test]
    fn placeholders_raw_mode_keeps_values() {
        let out = replace_placeholders("[author] — [summary]", &ctx(), TokenMode::Raw);
        assert_eq!(out, "Ada — sum");
    }

    #[test]
    fn placeholders_json_mode_escapes_body_values() {
        let out = replace_placeholders(
            "{\"title\":\"[title]\"}",
            &ctx(),
            TokenMode::Json { json_body: true },
        );
        assert_eq!(out, "{\"title\":\"Hello \\\"world\\\"\"}");
    }

    #[test]
    fn placeholders_json_mode_verbatim_without_json_content_type() {
        let out = replace_placeholders(
            "title=[title]",
            &ctx(),
            TokenMode::Json { json_body: false },
        );
        assert_eq!(out, "title=Hello \"world\"");
    }

    #[test]
    fn placeholders_not_reexpanded_from_values() {
        // A title that itself contains a literal token must survive verbatim
        // — the single-pass scan never rescans substituted content.
        let title = String::from("Read [summary] and [url] now");
        let c = PlaceholderContext {
            title: &title,
            ..ctx()
        };
        assert_eq!(replace_placeholders("[title]", &c, TokenMode::Raw), title);
        // Inside a JSON body the inserted brackets must not open another
        // field's slot either.
        let out = replace_placeholders(
            "{\"t\":\"[title]\"}",
            &c,
            TokenMode::Json { json_body: true },
        );
        assert_eq!(out, "{\"t\":\"Read [summary] and [url] now\"}");
    }

    #[test]
    fn webhook_headers_normalized_and_defaulted() {
        let mut headers = std::collections::HashMap::new();
        headers.insert(" X-Auth ".to_string(), " v-[author] ".to_string());
        let out = effective_headers("POST", &headers, &ctx(), true);
        assert!(out.contains(&("x-auth".to_string(), " v-Ada ".to_string())));
        assert!(out.contains(&("content-type".to_string(), "application/json".to_string())));
    }

    #[test]
    fn webhook_headers_declared_content_type_wins() {
        let mut headers = std::collections::HashMap::new();
        headers.insert("Content-Type".to_string(), "text/plain".to_string());
        let out = effective_headers("POST", &headers, &ctx(), true);
        assert!(out.contains(&("content-type".to_string(), "text/plain".to_string())));
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn webhook_headers_get_without_body_has_no_content_type() {
        let out = effective_headers("GET", &std::collections::HashMap::new(), &ctx(), true);
        assert!(!out.iter().any(|(k, _)| k == "content-type"));
    }

    #[test]
    fn uuid_detection() {
        assert!(is_uuid_like("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"));
        assert!(!is_uuid_like("knowledge-base"));
        assert!(!is_uuid_like("a1b2c3d4e5f6-4a7b-8c9d-0e1f2a3b4c5d"));
        assert!(!is_uuid_like("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5"));
    }

    #[test]
    fn scheme_validation() {
        assert!(validate_scheme_url("obsidian://new?vault=V").is_ok());
        assert!(validate_scheme_url("bear://x-callback-url/create").is_ok());
        assert!(validate_scheme_url("no-scheme").is_err());
        assert!(validate_scheme_url("javascript://alert(1)").is_err());
        assert!(validate_scheme_url("file:///etc/passwd").is_err());
        assert!(validate_scheme_url("data://text/html,x").is_err());
        assert!(validate_scheme_url("1bad://x").is_err());
        assert!(validate_scheme_url("obsidian://").is_err());
    }

    #[test]
    fn obsidian_stem_sanitized_and_capped() {
        assert_eq!(
            obsidian_note_stem("Hello/World: *bad*", ""),
            "Hello_World_ _bad_"
        );
        let long = obsidian_note_stem(&"x".repeat(200), "");
        assert_eq!(long.chars().count(), 80);
        assert_eq!(
            obsidian_note_stem("  ", "2026-01-02T03:04:05Z"),
            "2026-01-02T03_04_05Z"
        );
        // A symbol-only title falls back to the published date.
        assert_eq!(
            obsidian_note_stem("///", "2026-01-02T03:04:05Z"),
            "2026-01-02T03_04_05Z"
        );
        assert_eq!(obsidian_note_stem("///", ""), "note");
    }

    #[test]
    fn derive_body_extracts_markdown_and_description() {
        let (md, desc) = derive_body("<h1>Head</h1><p>body <b>text</b></p>");
        assert!(md.contains("# Head"));
        assert!(md.contains("**text**") || md.contains("__text__"));
        assert_eq!(desc, "Head body text");
        assert_eq!(derive_body("").0, "");
    }

    #[test]
    fn obsidian_note_frontmatter() {
        let ctx = ArticleContext {
            title: "A note".into(),
            author: "Ada".into(),
            url: "https://example.com/a".into(),
            html: "<p>body text</p>".into(),
            markdown: "body text".into(),
            description: "body text".into(),
            ai_summary: Some("AI summary line".into()),
            published_at: Some("2026-01-02T03:04:05.123Z".into()),
            feed_title: "My Feed \"Q\"".into(),
            feed_url: Some("https://example.com/feed.xml".into()),
            image_url: None,
            highlights: Vec::new(),
        };
        let note = obsidian_note(&ctx, true);
        assert!(note.starts_with("---\nurl: https://example.com/a\n"));
        assert!(note.contains("author: \"Ada\"\n"));
        assert!(note.contains("publishedAt: 2026-01-02T03:04:05Z\n"));
        // AI summary wins as the description when the preference is on.
        assert!(note.contains("description: |-\n  AI summary line\n"));
        assert!(note.contains("tags:\n  - papr\n"));
        assert!(note.contains("feedTitle: \"My Feed \\\"Q\\\"\"\n"));
        assert!(note.contains("feedUrl: https://example.com/feed.xml\n"));
        assert!(note.contains("\n# A note\n\n"));
        assert!(!note.contains("## Highlights"));
        // Without the preference the body-derived description is used.
        let note2 = obsidian_note(&ctx, false);
        assert!(note2.contains("description: |-\n  body text\n"));
    }

    #[test]
    fn obsidian_note_appends_highlights_and_notes() {
        let ctx = ArticleContext {
            title: "Annotated".into(),
            author: "".into(),
            url: "https://example.com/b".into(),
            html: "<p>body</p>".into(),
            markdown: "body".into(),
            description: "body".into(),
            ai_summary: None,
            published_at: None,
            feed_title: "Feed".into(),
            feed_url: None,
            image_url: None,
            highlights: vec![
                Highlight {
                    id: 1,
                    article_id: 10,
                    quote: "First line\nSecond line".into(),
                    prefix: "".into(),
                    suffix: "".into(),
                    text_offset: 0,
                    color: "yellow".into(),
                    note: "My reflection".into(),
                    created_at: "2026-12-19T00:00:00Z".into(),
                    stability: None,
                    difficulty: None,
                    reps: None,
                    lapses: None,
                    state: None,
                    last_reviewed_at: None,
                    due_at: None,
                    review_suspended: None,
                },
                Highlight {
                    id: 2,
                    article_id: 10,
                    quote: "Just a quote".into(),
                    prefix: "".into(),
                    suffix: "".into(),
                    text_offset: 20,
                    color: "blue".into(),
                    note: "   ".into(),
                    created_at: "2026-12-19T00:01:00Z".into(),
                    stability: None,
                    difficulty: None,
                    reps: None,
                    lapses: None,
                    state: None,
                    last_reviewed_at: None,
                    due_at: None,
                    review_suspended: None,
                },
            ],
        };
        let note = obsidian_note(&ctx, false);
        assert!(
            note.contains("\n\n## Highlights\n\n> First line\n> Second line\n\nMy reflection\n")
        );
        assert!(note.contains("\n> Just a quote\n"));
    }

    #[test]
    fn write_obsidian_highlights_file_never_overwrites_existing() {
        let dir =
            std::env::temp_dir().join(format!("papr-hl-obsidian-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let first = write_obsidian_highlights_file(&dir, "Papr Highlights.md", "first").unwrap();
        assert_eq!(first, "Papr Highlights.md");
        assert_eq!(std::fs::read_to_string(dir.join(&first)).unwrap(), "first");

        let second = write_obsidian_highlights_file(&dir, "Papr Highlights.md", "second").unwrap();
        assert_ne!(second, first);
        assert!(second.starts_with("Papr Highlights-"));
        assert!(second.ends_with(".md"));
        // Original file must remain intact.
        assert_eq!(std::fs::read_to_string(dir.join(&first)).unwrap(), "first");
        assert_eq!(
            std::fs::read_to_string(dir.join(&second)).unwrap(),
            "second"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn naive_iso_strips_fraction() {
        assert_eq!(
            naive_iso("2026-01-02T03:04:05.123Z").as_deref(),
            Some("2026-01-02T03:04:05Z")
        );
        assert_eq!(naive_iso("not a date"), None);
    }

    #[test]
    fn response_snippet_one_line_and_capped() {
        let s = response_snippet(&format!("{}err", "x".repeat(300)));
        assert_eq!(s.chars().count(), 200);
        assert_eq!(response_snippet("line1\nline2\ttab"), "line1line2tab");
    }

    #[test]
    fn eagle_endpoint_defaults_and_validates() {
        assert_eq!(
            eagle_add_from_urls_endpoint(None).unwrap(),
            "http://localhost:41595/api/item/addFromURLs"
        );
        assert_eq!(
            eagle_add_from_urls_endpoint(Some("  ")).unwrap(),
            "http://localhost:41595/api/item/addFromURLs"
        );
        assert_eq!(
            eagle_add_from_urls_endpoint(Some("http://127.0.0.1:41595/")).unwrap(),
            "http://127.0.0.1:41595/api/item/addFromURLs"
        );
        assert!(eagle_add_from_urls_endpoint(Some("ftp://localhost:41595")).is_err());
        assert!(eagle_add_from_urls_endpoint(Some("not-a-url")).is_err());
        assert!(is_loopback_url(
            "http://localhost:41595/api/item/addFromURLs"
        ));
        assert!(is_loopback_url(
            "http://127.0.0.1:41595/api/item/addFromURLs"
        ));
        assert!(!is_loopback_url(
            "https://eagle.example.com/api/item/addFromURLs"
        ));
    }

    #[test]
    fn eagle_image_url_validation_and_resolution() {
        assert_eq!(
            resolve_and_validate_image_url("https://cdn.example.com/a.png", None).as_deref(),
            Some("https://cdn.example.com/a.png")
        );
        assert_eq!(
            resolve_and_validate_image_url(
                "/img/pic.webp",
                Some("https://blog.example.com/posts/1")
            )
            .as_deref(),
            Some("https://blog.example.com/img/pic.webp")
        );
        assert_eq!(
            resolve_and_validate_image_url(
                "assets/photo.jpg",
                Some("https://blog.example.com/posts/1/")
            )
            .as_deref(),
            Some("https://blog.example.com/posts/1/assets/photo.jpg")
        );
        // Reject non-http(s) and unresolvable relative URLs.
        assert_eq!(
            resolve_and_validate_image_url("data:image/png;base64,AAAA", None),
            None
        );
        assert_eq!(
            resolve_and_validate_image_url("javascript:alert(1)", None),
            None
        );
        assert_eq!(
            resolve_and_validate_image_url("file:///etc/passwd", None),
            None
        );
        assert_eq!(resolve_and_validate_image_url("/relative.png", None), None);
        assert_eq!(resolve_and_validate_image_url("   ", None), None);
    }

    #[test]
    fn eagle_extract_article_image_urls_dedupes_and_resolves() {
        let html = r#"
            <p><img src="/img/one.png" /></p>
            <p><img src="data:image/png;base64,AAA" data-papr-src="https://cdn.example.com/two.jpg" /></p>
            <p><img src="https://example.com/img/one.png" /></p>
            <p><img src="data:image/gif;base64,BBB" /></p>
        "#;
        let urls = extract_article_image_urls(
            html,
            "https://example.com/post/hello",
            Some("https://example.com/hero.png"),
        );
        assert_eq!(
            urls,
            vec![
                "https://example.com/hero.png",
                "https://example.com/img/one.png",
                "https://cdn.example.com/two.jpg",
            ]
        );
    }

    #[test]
    fn eagle_payload_formatting() {
        let urls = vec![
            "https://cdn.example.com/1.png".to_string(),
            "https://cdn.example.com/2.jpg".to_string(),
        ];
        let payload = build_eagle_payload(
            &urls,
            Some("https://example.com/article"),
            Some("Design Notes"),
            Some("https://example.com/article"),
        );
        assert_eq!(
            payload,
            json!({
                "items": [
                    {
                        "url": "https://cdn.example.com/1.png",
                        "name": "Design Notes",
                        "website": "https://example.com/article",
                        "headers": { "referer": "https://example.com/article" }
                    },
                    {
                        "url": "https://cdn.example.com/2.jpg",
                        "name": "Design Notes",
                        "website": "https://example.com/article",
                        "headers": { "referer": "https://example.com/article" }
                    }
                ]
            })
        );

        // Blank optional metadata is omitted cleanly.
        let minimal = build_eagle_payload(&urls[..1], Some(" "), None, Some(""));
        assert_eq!(
            minimal,
            json!({
                "items": [
                    { "url": "https://cdn.example.com/1.png" }
                ]
            })
        );
    }

    #[test]
    fn eagle_response_parsing() {
        assert!(parse_eagle_response(r#"{"status":"success"}"#).is_ok());
        assert!(parse_eagle_response(r#"{"status":"success","data":["id1"]}"#).is_ok());

        let err =
            parse_eagle_response(r#"{"status":"error","message":"Library not open"}"#).unwrap_err();
        assert_eq!(err.code_str(), "eagleFailed");
        assert!(err.to_string().contains("Library not open"));

        let bad_json = parse_eagle_response("not json").unwrap_err();
        assert_eq!(bad_json.code_str(), "eagleFailed");
    }

    #[test]
    fn briefing_placeholders_substitute_and_escape_properly() {
        let ctx = BriefingPlaceholderContext {
            title: "Morning \"Unread\" · 1d",
            scope: "Unread",
            days: "1".to_string(),
            article_count: "12".to_string(),
            content_markdown: "## Highlights\n- Line with \"quotes\" & [title]",
            summary: "Line with \"quotes\"".to_string(),
            published_at: "2026-05-10 07:30:00",
        };
        let tpl = r#"{"title":"[title]","scope":"[scope]","days":[days],"count":[article_count],"md":"[content_markdown]"}"#;
        let rendered =
            replace_briefing_placeholders(tpl, &ctx, TokenMode::Json { json_body: true });
        let parsed: serde_json::Value =
            serde_json::from_str(&rendered).expect("rendered JSON should be valid");
        assert_eq!(parsed["title"], "Morning \"Unread\" · 1d");
        assert_eq!(parsed["scope"], "Unread");
        assert_eq!(parsed["days"], 1);
        assert_eq!(parsed["count"], 12);
        // Literal `[title]` inside content_markdown must not be re-expanded.
        assert_eq!(
            parsed["md"],
            "## Highlights\n- Line with \"quotes\" & [title]"
        );

        let url = replace_briefing_placeholders(
            "https://hooks.example.com/briefing?t=[title]&s=[scope]",
            &ctx,
            TokenMode::Url,
        );
        assert!(url.contains("s=Unread"));
        assert!(!url.contains(' '));
    }

    #[test]
    fn ankiconnect_endpoint_validation_defaults_and_rejects_bad_schemes() {
        assert_eq!(
            validate_ankiconnect_endpoint(None).unwrap(),
            "http://127.0.0.1:8765/"
        );
        assert_eq!(
            validate_ankiconnect_endpoint(Some("  http://localhost:8765  ")).unwrap(),
            "http://localhost:8765/"
        );
        assert!(validate_ankiconnect_endpoint(Some("file:///etc/passwd")).is_err());
        assert!(validate_ankiconnect_endpoint(Some("not a url")).is_err());
    }

    #[test]
    fn ankiconnect_add_notes_payload_escapes_html_and_sets_dedup_options() {
        let items = vec![AnkiHighlightInput {
            id: 7,
            quote: "A < B & \"C\"\nNext line".into(),
            note: "Remember <this>".into(),
            article_title: "Systems Design".into(),
            article_url: Some("https://example.com/post?a=1&b=2".into()),
            feed_title: "Eng Blog".into(),
        }];
        let payload = build_ankiconnect_add_notes_payload("Reading", "Basic", &items);
        assert_eq!(payload["action"], "addNotes");
        assert_eq!(payload["version"], 6);
        let note = &payload["params"]["notes"][0];
        assert_eq!(note["deckName"], "Reading");
        assert_eq!(note["modelName"], "Basic");
        assert_eq!(note["options"]["allowDuplicate"], false);
        assert_eq!(note["options"]["duplicateScope"], "deck");
        assert_eq!(
            note["fields"]["Front"],
            "<blockquote>A &lt; B &amp; &quot;C&quot;<br>Next line</blockquote>"
        );
        let back = note["fields"]["Back"].as_str().unwrap();
        assert!(back.contains("Remember &lt;this&gt;"));
        assert!(back.contains("Systems Design · Eng Blog"));
        assert!(back.contains("https://example.com/post?a=1&amp;b=2"));
    }

    #[test]
    fn ankiconnect_response_parsing_counts_added_and_duplicates() {
        let res = parse_ankiconnect_add_notes_response(
            r#"{"result":[1700000001, null, 1700000002],"error":null}"#,
            3,
        )
        .unwrap();
        assert_eq!(
            res,
            AnkiExportResult {
                added: 2,
                duplicates: 1,
                total: 3,
            }
        );

        let err = parse_ankiconnect_add_notes_response(
            r#"{"result":null,"error":"deck was not found: Missing"}"#,
            1,
        )
        .unwrap_err();
        assert!(err.to_string().contains("deck was not found"));
    }
}
