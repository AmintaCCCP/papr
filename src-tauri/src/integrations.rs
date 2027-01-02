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

/// Optional Notion database property names mapped from Papr article fields.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionFieldMapping {
    pub title: Option<String>,
    pub url: Option<String>,
    pub author: Option<String>,
    pub published_at: Option<String>,
    pub summary: Option<String>,
    pub feed_title: Option<String>,
    pub tags: Option<String>,
}

/// One property exposed by a Notion database schema.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionDatabaseProperty {
    pub name: String,
    pub prop_type: String,
}

/// Summary of a Notion database returned by `list_notion_databases`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionDatabaseInfo {
    pub id: String,
    pub title: String,
    pub properties: Vec<NotionDatabaseProperty>,
}

/// Summary of a SiYuan notebook returned by `list_siyuan_notebooks`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SiYuanNotebook {
    pub id: String,
    pub name: String,
    pub closed: bool,
}

/// The fields one invocation needs. Built-ins use disjoint subsets (e.g. Cubox
/// only `api_url`); custom integrations use `method` / `url` / `headers` /
/// `body` or `scheme`. Unused fields are simply absent — the frontend sends
/// the config object of the integration being run.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationConfig {
    /// Cubox: the personal API URL copied from Cubox's extension settings.
    pub api_url: Option<String>,
    /// Readwise / Outline / Readeck / Zotero / Notion / SiYuan access token.
    pub token: Option<String>,
    /// Instapaper credentials (HTTP Basic).
    pub username: Option<String>,
    pub password: Option<String>,
    /// Outline / Readeck / Eagle / SiYuan server root (e.g. `https://wiki.example.com/api`).
    pub endpoint: Option<String>,
    /// Outline collection — a UUID or a collection name resolved on the fly.
    pub collection: Option<String>,
    /// Zotero user id (API URL path segment).
    pub user_id: Option<String>,
    /// Obsidian: absolute path of the target vault directory.
    pub vault_path: Option<String>,
    /// Notion: target database ID.
    pub database_id: Option<String>,
    /// Notion: article-field to database-property name mapping.
    pub field_mapping: Option<NotionFieldMapping>,
    /// SiYuan: target notebook ID.
    pub notebook_id: Option<String>,
    /// SiYuan: optional document folder path inside the notebook (e.g. `/Papr`).
    pub folder_path: Option<String>,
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
    // Load the article (plus its feed's URL and highlights for note-taking
    // connectors: Obsidian, Notion, and SiYuan) behind a short-lived read;
    // the network work below needs none.
    let load_note_context = matches!(kind.as_str(), "obsidian" | "notion" | "siyuan");
    let (mut article, feed_url, highlights) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let article = crate::db::get_article(conn, article_id)?;
            let feed_url = match load_note_context {
                true => crate::db::list_feeds(conn).ok().and_then(|feeds| {
                    feeds
                        .into_iter()
                        .find(|f| f.id == article.feed_id)
                        .map(|f| f.feed_url)
                }),
                false => None,
            };
            let highlights = match load_note_context {
                true => crate::db::list_highlights(conn, article_id).unwrap_or_default(),
                false => Vec::new(),
            };
            Ok((article, feed_url, highlights))
        })
        .await?;
    // "AI summary as description" on-demand flow: with the preference on, an
    // article that has no summary yet gets one generated right here, before
    // the send — but only when the target integration actually consumes the
    // summary. Custom URL schemes / webhooks that never reference `[summary]`,
    // Notion configs without a mapped summary column, and built-ins that ignore
    // descriptions skip the LLM call to avoid unnecessary API costs and latency.
    // A failure when a summary is actually needed fails the send loudly rather
    // than silently saving a non-summary fallback.
    if use_ai_summary
        && integration_needs_ai_summary(&kind, &config)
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

/// Load stored custom webhooks from the `integrations` setting JSON blob.
async fn load_stored_webhooks(
    app: &AppHandle,
) -> Result<(bool, std::collections::HashMap<String, StoredCustomWebhook>), &'static str> {
    let raw_blob = {
        let state = tauri::Manager::state::<AppState>(app);
        state
            .db
            .read(|conn| crate::db::get_setting(conn, "integrations").ok().flatten())
            .await
    };
    let Some(blob_str) = raw_blob else {
        return Err("integrations setting not configured");
    };
    let parsed: StoredIntegrationsBlob =
        serde_json::from_str(&blob_str).map_err(|_| "integrations setting JSON is malformed")?;
    let mut webhooks_by_id: std::collections::HashMap<String, StoredCustomWebhook> =
        std::collections::HashMap::new();
    for item in parsed.customs {
        if item.kind == "webhook" {
            webhooks_by_id.insert(item.id.clone(), item);
        }
    }
    Ok((parsed.use_ai_summary, webhooks_by_id))
}

enum BoundedTaskOutcome<T> {
    Completed(T),
    TimedOut,
    Cancelled,
}

/// Execute outbound webhook futures with bounded concurrency
/// (`RULE_WEBHOOK_CONCURRENCY`) and per-request timeout
/// (`RULE_WEBHOOK_TIMEOUT_SECS`), mapping each finished task via `on_done`.
async fn run_bounded_webhook_batch<M, T, R, Fut, Map>(items: Vec<(M, Fut)>, on_done: Map) -> Vec<R>
where
    M: Send + 'static,
    T: Send + 'static,
    R: Send + 'static,
    Fut: std::future::Future<Output = T> + Send + 'static,
    Map: Fn(M, BoundedTaskOutcome<T>) -> R + Send + Sync + 'static,
{
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(RULE_WEBHOOK_CONCURRENCY));
    let on_done = std::sync::Arc::new(on_done);
    let mut set = tokio::task::JoinSet::new();

    for (meta, fut) in items {
        let sem = std::sync::Arc::clone(&sem);
        let on_done = std::sync::Arc::clone(&on_done);
        set.spawn(async move {
            let Ok(_permit) = sem.acquire().await else {
                return on_done(meta, BoundedTaskOutcome::Cancelled);
            };
            let outcome = match tokio::time::timeout(
                std::time::Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
                fut,
            )
            .await
            {
                Ok(val) => BoundedTaskOutcome::Completed(val),
                Err(_) => BoundedTaskOutcome::TimedOut,
            };
            on_done(meta, outcome)
        });
    }

    let mut results = Vec::with_capacity(set.len());
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            results.push(item);
        }
    }
    results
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

    let (use_ai_summary, webhooks_by_id) = match load_stored_webhooks(app).await {
        Ok(loaded) => loaded,
        Err(reason) => {
            log::warn!("rule webhooks skipped: {reason}");
            return;
        }
    };

    let mut tasks = Vec::new();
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
        tasks.push(((article_id, webhook_id), async move {
            let state = tauri::Manager::state::<AppState>(&app);
            run_integration_with_state(
                &app,
                state.inner(),
                "webhook".to_string(),
                use_ai_summary,
                cfg,
                article_id,
                false,
            )
            .await
        }));
    }

    let _ = run_bounded_webhook_batch(tasks, |(article_id, webhook_id), outcome| match outcome {
        BoundedTaskOutcome::Completed(Ok(_)) | BoundedTaskOutcome::Cancelled => {}
        BoundedTaskOutcome::Completed(Err(e)) => {
            // `integrations::webhook` already redacts URLs and headers from AppError.
            log::warn!("rule webhook '{webhook_id}' failed for article {article_id}: {e}");
        }
        BoundedTaskOutcome::TimedOut => {
            log::warn!(
                "rule webhook '{webhook_id}' timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s for article {article_id}"
            );
        }
    })
    .await;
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
    replace_tokens(template, &BRIEFING_PLACEHOLDER_TOKENS, mode, |token| {
        briefing_token_value(ctx, token)
    })
}

/// Send one briefing payload to a custom webhook with redacted errors.
async fn send_briefing_webhook(
    client: &Client,
    wh: &StoredCustomWebhook,
    briefing: &crate::models::AiBriefing,
) -> AppResult<()> {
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
    send_custom_webhook(
        client,
        WebhookRequestSpec {
            method: &wh.method,
            url: &wh.url,
            headers: &wh.headers,
            body_template: wh.body.as_deref().filter(|b| !b.trim().is_empty()),
            has_body_override: false,
        },
        |template, mode| replace_briefing_placeholders(template, &tmpl_ctx, mode),
        |raw_method| {
            matches!(raw_method, "POST" | "PUT" | "PATCH").then(|| {
                serde_json::to_string(&json!({
                    "title": briefing.title,
                    "scope": briefing.scope_label,
                    "days": briefing.days,
                    "article_count": briefing.article_count,
                    "content_markdown": briefing.content,
                    "created_at": briefing.created_at,
                }))
                .unwrap_or_default()
            })
        },
    )
    .await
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
    let mut webhooks_by_id = load_stored_webhooks(app)
        .await
        .map(|(_, map)| map)
        .unwrap_or_default();
    let client = tauri::Manager::state::<AppState>(app).http();

    let mut logs = Vec::new();
    let mut tasks = Vec::new();
    for wid in webhook_ids {
        let Some(wh) = webhooks_by_id.remove(wid) else {
            logs.push(crate::models::BriefingDeliveryLog {
                channel: "webhook".to_string(),
                target_id: wid.clone(),
                target_label: wid.clone(),
                status: "error".to_string(),
                error: Some("webhook not found in integrations".to_string()),
                delivered_at: chrono::Utc::now().to_rfc3339(),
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
        tasks.push(((target_id, label), async move {
            send_briefing_webhook(&client, &wh, &briefing).await
        }));
    }

    let dispatched = run_bounded_webhook_batch(tasks, |(target_id, label), outcome| {
        let delivered_at = chrono::Utc::now().to_rfc3339();
        match outcome {
            BoundedTaskOutcome::Completed(Ok(())) => crate::models::BriefingDeliveryLog {
                channel: "webhook".to_string(),
                target_id,
                target_label: label,
                status: "ok".to_string(),
                error: None,
                delivered_at,
            },
            BoundedTaskOutcome::Completed(Err(e)) => {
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
            BoundedTaskOutcome::TimedOut => {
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
            BoundedTaskOutcome::Cancelled => crate::models::BriefingDeliveryLog {
                channel: "webhook".to_string(),
                target_id,
                target_label: label,
                status: "error".to_string(),
                error: Some("delivery cancelled".to_string()),
                delivered_at,
            },
        }
    })
    .await;
    logs.extend(dispatched);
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
    let text = crate::ai_pipelines::run_article_summary(state, article.id, false).await?;
    let _ = app.emit("mobile-sync", ());
    article.ai_summary = Some(text);
    Ok(())
}

/// Whether a custom integration template references the `[summary]` placeholder.
fn template_uses_summary_placeholder(template: &str) -> bool {
    template.contains("[summary]")
}

/// Whether running `kind` with `config` will actually consume the article's AI
/// summary when `use_ai_summary` is enabled.
fn integration_needs_ai_summary(kind: &str, config: &IntegrationConfig) -> bool {
    match kind {
        "urlScheme" => config
            .scheme
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(template_uses_summary_placeholder),
        "webhook" => {
            config
                .url
                .as_deref()
                .is_some_and(template_uses_summary_placeholder)
                || config.headers.as_ref().is_some_and(|headers| {
                    headers
                        .values()
                        .any(|v| template_uses_summary_placeholder(v))
                })
                || config
                    .body
                    .as_deref()
                    .is_some_and(template_uses_summary_placeholder)
        }
        "cubox" | "readwise" | "zotero" | "obsidian" | "siyuan" => true,
        "notion" => config
            .field_mapping
            .as_ref()
            .and_then(|m| m.summary.as_deref())
            .map(str::trim)
            .is_some_and(|s| !s.is_empty()),
        "eagle" | "instapaper" | "outline" | "readeck" => false,
        _ => false,
    }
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
        "notion" => notion(client, config, use_ai_summary, ctx).await,
        "siyuan" => siyuan(client, config, use_ai_summary, ctx).await,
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
    /// Tag names attached to the article (used by Notion tags mapping).
    tags: Vec<String>,
    /// Saved highlights for this article in reading order (Obsidian / Notion / SiYuan).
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
                .map_err(|e| AppError::coded_detail("integrationTaskFailed", e.to_string()))?;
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
            tags: article.tags.into_iter().map(|t| t.name).collect(),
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

/// Append a `\n\n## Highlights\n` Markdown section when `highlights` is non-empty.
fn append_highlights_markdown(out: &mut String, highlights: &[Highlight]) {
    if highlights.is_empty() {
        return;
    }
    out.push_str("\n\n## Highlights\n");
    for hl in highlights {
        out.push('\n');
        for line in hl.quote.lines() {
            out.push_str("> ");
            out.push_str(line);
            out.push('\n');
        }
        let trimmed_note = hl.note.trim();
        if !trimmed_note.is_empty() {
            out.push('\n');
            out.push_str(trimmed_note);
            out.push('\n');
        }
    }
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

fn replace_tokens<'a>(
    template: &str,
    tokens: &[&str],
    mode: TokenMode,
    resolve: impl Fn(&str) -> &'a str,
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
    // value is appended without being rescanned, so substituted content that
    // itself contains a literal token (a title like "use [summary] here")
    // can never be re-expanded into another field's slot.
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    'scan: while !rest.is_empty() {
        for &token in tokens {
            if let Some(after) = rest.strip_prefix(token) {
                out.push_str(&escape(resolve(token)));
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

pub(crate) fn replace_placeholders(
    template: &str,
    ctx: &PlaceholderContext<'_>,
    mode: TokenMode,
) -> String {
    replace_tokens(template, &PLACEHOLDER_TOKENS, mode, |token| {
        token_value(ctx, token)
    })
}

fn resolve_effective_headers(
    method: &str,
    headers: &std::collections::HashMap<String, String>,
    has_body: bool,
    substitute: impl Fn(&str) -> String,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut has_content_type = false;
    for (key, value) in headers {
        let key = key.trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        let value = substitute(value);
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

/// Normalize a webhook's headers: trim + lowercase keys, substitute tokens
/// verbatim, drop empty keys, and default `Content-Type` to
/// `application/json` for the body-carrying methods that ship a body without
/// declaring one (mirrors what every JSON API the webhook form targets
/// expects).
#[cfg(test)]
pub(crate) fn effective_headers(
    method: &str,
    headers: &std::collections::HashMap<String, String>,
    ctx: &PlaceholderContext<'_>,
    has_body: bool,
) -> Vec<(String, String)> {
    resolve_effective_headers(method, headers, has_body, |value| {
        replace_placeholders(value, ctx, TokenMode::Raw)
    })
}

// ─────────────────────────── HTTP plumbing ───────────────────────────

/// API responses are small JSON — 1 MiB stops a misbehaving endpoint from
/// buffering unbounded output while leaving real responses untouched.
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

/// Read a response body, aborting past `MAX_RESPONSE_BYTES`.
async fn read_body_capped(mut resp: reqwest::Response) -> AppResult<String> {
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        AppError::coded_detail("integrationRequestFailed", describe_reqwest_error(&e))
    })? {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(AppError::code("integrationResponseTooLarge"));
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
    let resp = req.send().await.map_err(|e| {
        AppError::coded_detail("integrationRequestFailed", describe_reqwest_error(&e))
    })?;
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        let snippet = response_snippet(&body);
        let detail = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err(AppError::coded_detail("integrationHttpFailed", detail));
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

enum EndpointUrlError {
    InvalidUrl,
    InvalidScheme,
}

/// Trim an optional endpoint string, fall back to `default_endpoint`, parse it
/// with `url::Url::parse`, and require an `http://` or `https://` scheme with a
/// host. Returns `(trimmed_raw, parsed)` so callers can format the URL and map
/// errors to their own connector-specific error codes.
fn parse_http_endpoint<'a>(
    endpoint: Option<&'a str>,
    default_endpoint: &'a str,
) -> Result<(&'a str, url::Url), EndpointUrlError> {
    let raw = endpoint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_endpoint);
    let parsed = url::Url::parse(raw).map_err(|_| EndpointUrlError::InvalidUrl)?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err(EndpointUrlError::InvalidScheme);
    }
    Ok((raw, parsed))
}

/// Build a proxy-bypassing `reqwest::Client` with `timeout_secs` when `url`
/// targets a loopback interface, falling back to `fallback` otherwise (or if
/// client construction fails).
fn loopback_or_shared_client(fallback: &Client, url: &str, timeout_secs: u64) -> Client {
    if is_loopback_url(url) {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(timeout_secs))
            .build()
            .unwrap_or_else(|_| fallback.clone())
    } else {
        fallback.clone()
    }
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
                .ok_or_else(|| AppError::code("outlineCollectionNotFound"))?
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
        .map_err(|e| {
            AppError::coded_detail("integrationRequestFailed", describe_reqwest_error(&e))
        })?;
    let location = resp
        .headers()
        .get(LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        let snippet = response_snippet(&body);
        let detail = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err(AppError::coded_detail("integrationHttpFailed", detail));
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
    let value = parse_json(&body).ok_or_else(|| AppError::code("zoteroInvalidResponse"))?;
    if let Some(message) = zotero_failure(&value) {
        return Err(AppError::coded_detail("zoteroRejected", message));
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
                _ => AppError::coded_detail("obsidianNoteWriteFailed", e.to_string()),
            })
    })
    .await
    .map_err(|e| AppError::coded_detail("integrationTaskFailed", e.to_string()))??;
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
    append_highlights_markdown(&mut note, &ctx.highlights);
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
    .map_err(|e| AppError::coded_detail("integrationTaskFailed", e.to_string()))?
}

fn write_obsidian_highlights_file(
    vault: &std::path::Path,
    filename: &str,
    content: &str,
) -> AppResult<String> {
    if vault.as_os_str().is_empty() || !vault.is_dir() {
        return Err(AppError::code("obsidianInvalidVault"));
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
        Err(e) => {
            return Err(AppError::coded_detail(
                "obsidianNoteWriteFailed",
                e.to_string(),
            ))
        }
    }

    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let stamped_name = format!("{base}-{stamp}.md");
    match try_create(&stamped_name) {
        Ok(()) => return Ok(stamped_name),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(AppError::coded_detail(
                "obsidianNoteWriteFailed",
                e.to_string(),
            ))
        }
    }

    for n in 2..=100 {
        let candidate = format!("{base}-{stamp}-{n}.md");
        match try_create(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(AppError::coded_detail(
                    "obsidianNoteWriteFailed",
                    e.to_string(),
                ))
            }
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

/// Result returned by probing a local AnkiConnect instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiProbeResult {
    pub version: i64,
    pub decks: Vec<String>,
    pub note_types: Vec<String>,
}

fn validate_ankiconnect_endpoint(endpoint: Option<&str>) -> AppResult<String> {
    let (_, parsed) = parse_http_endpoint(endpoint, ANKICONNECT_DEFAULT_ENDPOINT)
        .map_err(|_| AppError::code("ankiInvalidEndpoint"))?;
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

fn build_ankiconnect_notes(
    deck_name: &str,
    note_type: &str,
    items: &[AnkiHighlightInput],
) -> Vec<Value> {
    items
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
        .collect()
}

#[cfg(test)]
fn build_ankiconnect_add_notes_payload(
    deck_name: &str,
    note_type: &str,
    items: &[AnkiHighlightInput],
) -> Value {
    let notes = build_ankiconnect_notes(deck_name, note_type, items);
    json!({
        "action": "addNotes",
        "version": 6,
        "params": {
            "notes": notes,
        }
    })
}

fn classify_ankiconnect_error(err: &str) -> AppError {
    let lower = err.to_ascii_lowercase();
    if lower.contains("model was not found") || lower.contains("note type") {
        AppError::code("ankiModelNotFound")
    } else if lower.contains("deck was not found") {
        AppError::code("ankiDeckNotFound")
    } else if lower.contains("empty") || lower.contains("field") {
        AppError::code("ankiMissingFields")
    } else {
        AppError::code("ankiFailed")
    }
}

fn is_ankiconnect_duplicate_reason(err: &str) -> bool {
    err.to_ascii_lowercase().contains("duplicate")
}

/// Parse AnkiConnect's `canAddNotesWithErrorDetail` result array.
/// Returns `(addable_indices, genuine_duplicate_count)` or a localized error if
/// any note was rejected for a non-duplicate reason (e.g. missing model or
/// incompatible fields).
fn parse_ankiconnect_can_add_detail(
    result: &Value,
    total: usize,
) -> AppResult<(Vec<usize>, usize)> {
    let entries = result
        .as_array()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?;
    if entries.len() != total {
        return Err(AppError::code("ankiInvalidResponse"));
    }
    let mut addable = Vec::new();
    let mut duplicates = 0usize;
    for (idx, entry) in entries.iter().enumerate() {
        let can_add = entry
            .get("canAdd")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if can_add {
            addable.push(idx);
            continue;
        }
        let reason = entry
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if is_ankiconnect_duplicate_reason(reason) {
            duplicates += 1;
        } else {
            return Err(classify_ankiconnect_error(reason));
        }
    }
    Ok((addable, duplicates))
}

fn parse_ankiconnect_envelope(body: &str) -> AppResult<Value> {
    let parsed: Value =
        serde_json::from_str(body).map_err(|_| AppError::code("ankiInvalidResponse"))?;
    if let Some(err) = parsed.get("error").and_then(Value::as_str) {
        if !err.trim().is_empty() {
            return Err(classify_ankiconnect_error(err));
        }
    }
    Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
}

#[cfg(test)]
fn parse_ankiconnect_add_notes_response(body: &str, total: usize) -> AppResult<AnkiExportResult> {
    let result = parse_ankiconnect_envelope(body)?;
    let results = result
        .as_array()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?;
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

async fn ankiconnect_post(
    client: &Client,
    url: &str,
    action: &str,
    params: Option<Value>,
) -> AppResult<Value> {
    let mut payload = serde_json::Map::new();
    payload.insert("action".to_string(), json!(action));
    payload.insert("version".to_string(), json!(6));
    if let Some(p) = params {
        payload.insert("params".to_string(), p);
    }

    let resp = client
        .post(url)
        .timeout(std::time::Duration::from_secs(ANKICONNECT_TIMEOUT_SECS))
        .header(CONTENT_TYPE, "application/json")
        .json(&Value::Object(payload))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                AppError::code("ankiTimeout")
            } else {
                AppError::code("ankiUnreachable")
            }
        })?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|_| AppError::code("ankiInvalidResponse"))?;
    if !status.is_success() {
        return Err(AppError::code("ankiFailed"));
    }
    parse_ankiconnect_envelope(&body)
}

/// Probe a local AnkiConnect instance to verify connectivity and discover
/// available decks and note types.
#[tauri::command]
pub async fn probe_ankiconnect(
    state: State<'_, AppState>,
    endpoint: Option<String>,
) -> AppResult<AnkiProbeResult> {
    let url = validate_ankiconnect_endpoint(endpoint.as_deref())?;
    let shared_client = state.http();
    let client = loopback_or_shared_client(&shared_client, &url, ANKICONNECT_TIMEOUT_SECS);

    let version_val = ankiconnect_post(&client, &url, "version", None).await?;
    let version = version_val
        .as_i64()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?;

    let decks_val = ankiconnect_post(&client, &url, "deckNames", None).await?;
    let mut decks: Vec<String> = decks_val
        .as_array()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    decks.sort();

    let models_val = ankiconnect_post(&client, &url, "modelNames", None).await?;
    let mut note_types: Vec<String> = models_val
        .as_array()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    note_types.sort();

    Ok(AnkiProbeResult {
        version,
        decks,
        note_types,
    })
}

/// Export selected or filtered highlights to a local Anki desktop collection
/// via the AnkiConnect HTTP API (`createDeck` -> `canAddNotesWithErrorDetail` -> `addNotes`, version 6).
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

    let shared_client = state.http();
    let client = loopback_or_shared_client(&shared_client, &url, ANKICONNECT_TIMEOUT_SECS);

    // Ensure the target deck exists on fresh Anki profiles before adding notes.
    ankiconnect_post(&client, &url, "createDeck", Some(json!({ "deck": deck }))).await?;

    let all_notes = build_ankiconnect_notes(deck, model, &highlights);
    let total = all_notes.len();

    // Pre-flight each note with `canAddNotesWithErrorDetail` so model/field
    // mismatches surface real errors instead of being miscounted as duplicates.
    let can_add_val = ankiconnect_post(
        &client,
        &url,
        "canAddNotesWithErrorDetail",
        Some(json!({ "notes": all_notes })),
    )
    .await?;
    let (addable_indices, duplicates) = parse_ankiconnect_can_add_detail(&can_add_val, total)?;

    if addable_indices.is_empty() {
        return Ok(AnkiExportResult {
            added: 0,
            duplicates,
            total,
        });
    }

    let notes_to_add: Vec<Value> = addable_indices
        .iter()
        .map(|&idx| all_notes[idx].clone())
        .collect();
    let add_val = ankiconnect_post(
        &client,
        &url,
        "addNotes",
        Some(json!({ "notes": notes_to_add })),
    )
    .await?;
    let results = add_val
        .as_array()
        .ok_or_else(|| AppError::code("ankiInvalidResponse"))?;
    let added = results.iter().filter(|entry| !entry.is_null()).count();
    let failed_after_preflight = results.len().saturating_sub(added);
    if failed_after_preflight > 0 && added == 0 {
        return Err(AppError::code("ankiFailed"));
    }

    Ok(AnkiExportResult {
        added,
        duplicates,
        total,
    })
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
    let (raw, _) =
        parse_http_endpoint(endpoint, EAGLE_DEFAULT_ENDPOINT).map_err(|err| match err {
            EndpointUrlError::InvalidUrl => {
                AppError::coded_detail("eagleFailed", "invalid Eagle endpoint URL")
            }
            EndpointUrlError::InvalidScheme => {
                AppError::coded_detail("eagleFailed", "Eagle endpoint must use http:// or https://")
            }
        })?;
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
    let http = loopback_or_shared_client(client, &url, EAGLE_TIMEOUT_SECS);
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

// ─────────────────────────── Notion ───────────────────────────

const NOTION_API_BASE: &str = "https://api.notion.com/v1";
const NOTION_API_VERSION: &str = "2022-06-28";
const NOTION_TIMEOUT_SECS: u64 = 20;
/// Notion enforces a 2000-character limit per rich_text text object; chunk at
/// 1900 Unicode scalar values to keep UTF-16 length safely within bounds.
const NOTION_MAX_RICH_TEXT_CHARS: usize = 1900;
/// Notion enforces at most 100 children blocks per page creation or block append call.
const NOTION_MAX_CHILDREN_PER_REQUEST: usize = 100;
/// Notion enforces at most 100 rich_text segments per block.
const NOTION_MAX_RICH_TEXT_SEGMENTS: usize = 100;
/// Maximum number of retries on HTTP 429 rate-limit responses.
const NOTION_MAX_RATE_LIMIT_RETRIES: usize = 2;

/// Split text into chunks of at most `max_chars` Unicode scalar values,
/// preferring whitespace boundaries when splitting long paragraphs.
fn notion_chunk_text(text: &str, max_chars: usize) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let max_chars = max_chars.max(1);
    let mut chunks = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let mut split_byte = rest.len();
        let mut last_ws_byte = None;
        for (char_count, (idx, ch)) in rest.char_indices().enumerate() {
            if char_count == max_chars {
                split_byte = idx;
                break;
            }
            if ch.is_whitespace() && char_count >= max_chars / 2 {
                last_ws_byte = Some(idx + ch.len_utf8());
            }
        }
        if split_byte < rest.len() {
            let cut = last_ws_byte.unwrap_or(split_byte);
            let (head, tail) = rest.split_at(cut);
            chunks.push(head.to_string());
            rest = tail;
        } else {
            chunks.push(rest.to_string());
            break;
        }
    }
    chunks
}

/// Convert plain text into a Notion `rich_text` array, respecting the 2000-char
/// text object limit.
fn notion_rich_text(text: &str) -> Vec<Value> {
    notion_chunk_text(text, NOTION_MAX_RICH_TEXT_CHARS)
        .into_iter()
        .map(|chunk| json!({ "type": "text", "text": { "content": chunk } }))
        .collect()
}

/// Build one or more Notion blocks of `block_type` for `text`, splitting into
/// multiple blocks if `rich_text` would exceed Notion's 100-segment limit.
fn push_notion_text_blocks(out: &mut Vec<Value>, block_type: &str, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let segments = notion_rich_text(trimmed);
    for group in segments.chunks(NOTION_MAX_RICH_TEXT_SEGMENTS) {
        out.push(json!({
            "object": "block",
            "type": block_type,
            block_type: {
                "rich_text": group
            }
        }));
    }
}

/// Strip leading YAML frontmatter (`---\n...\n---\n`) if present so highlight
/// exports don't dump raw frontmatter lines into Notion page bodies.
fn strip_yaml_frontmatter(md: &str) -> &str {
    let normalized = md.strip_prefix("\u{feff}").unwrap_or(md);
    if !normalized.starts_with("---\n") && !normalized.starts_with("---\r\n") {
        return md;
    }
    let after_open = if let Some(s) = normalized.strip_prefix("---\r\n") {
        s
    } else if let Some(s) = normalized.strip_prefix("---\n") {
        s
    } else {
        return md;
    };
    if let Some(end) = after_open.find("\n---") {
        let rest = &after_open[end + 4..];
        if let Some(after) = rest.strip_prefix("\r\n") {
            return after;
        }
        if let Some(after) = rest.strip_prefix('\n') {
            return after;
        }
        if rest.is_empty() {
            return "";
        }
    }
    md
}

/// Convert Markdown into Notion API block objects, splitting long paragraphs
/// and code blocks to obey Notion's rich_text limits.
fn markdown_to_notion_blocks(markdown: &str) -> Vec<Value> {
    let body = strip_yaml_frontmatter(markdown);
    let mut blocks = Vec::new();
    let mut para_buf: Vec<String> = Vec::new();
    let mut in_code = false;
    let mut code_lines: Vec<String> = Vec::new();

    let flush_para = |buf: &mut Vec<String>, out: &mut Vec<Value>| {
        if !buf.is_empty() {
            let joined = buf.join("\n");
            push_notion_text_blocks(out, "paragraph", &joined);
            buf.clear();
        }
    };

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();

        if trimmed.starts_with("```") {
            flush_para(&mut para_buf, &mut blocks);
            if in_code {
                let code_text = code_lines.join("\n");
                let segments = notion_rich_text(&code_text);
                if segments.is_empty() {
                    blocks.push(json!({
                        "object": "block",
                        "type": "code",
                        "code": { "rich_text": [], "language": "plain text" }
                    }));
                } else {
                    for group in segments.chunks(NOTION_MAX_RICH_TEXT_SEGMENTS) {
                        blocks.push(json!({
                            "object": "block",
                            "type": "code",
                            "code": { "rich_text": group, "language": "plain text" }
                        }));
                    }
                }
                code_lines.clear();
                in_code = false;
            } else {
                in_code = true;
            }
            continue;
        }

        if in_code {
            code_lines.push(line.to_string());
            continue;
        }

        if trimmed.is_empty() {
            flush_para(&mut para_buf, &mut blocks);
            continue;
        }

        if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            flush_para(&mut para_buf, &mut blocks);
            blocks.push(json!({
                "object": "block",
                "type": "divider",
                "divider": {}
            }));
            continue;
        }

        if let Some(h3) = trimmed.strip_prefix("### ") {
            flush_para(&mut para_buf, &mut blocks);
            push_notion_text_blocks(&mut blocks, "heading_3", h3);
            continue;
        }
        if let Some(h2) = trimmed.strip_prefix("## ") {
            flush_para(&mut para_buf, &mut blocks);
            push_notion_text_blocks(&mut blocks, "heading_2", h2);
            continue;
        }
        if let Some(h1) = trimmed.strip_prefix("# ") {
            flush_para(&mut para_buf, &mut blocks);
            push_notion_text_blocks(&mut blocks, "heading_1", h1);
            continue;
        }
        if let Some(quote) = trimmed.strip_prefix("> ") {
            flush_para(&mut para_buf, &mut blocks);
            push_notion_text_blocks(&mut blocks, "quote", quote);
            continue;
        }
        if trimmed == ">" {
            flush_para(&mut para_buf, &mut blocks);
            continue;
        }
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            flush_para(&mut para_buf, &mut blocks);
            push_notion_text_blocks(&mut blocks, "bulleted_list_item", item);
            continue;
        }
        // Numbered list item: `1. text`
        if let Some(dot_idx) = trimmed.find(". ") {
            let prefix = &trimmed[..dot_idx];
            if !prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_digit()) {
                flush_para(&mut para_buf, &mut blocks);
                push_notion_text_blocks(&mut blocks, "numbered_list_item", &trimmed[dot_idx + 2..]);
                continue;
            }
        }

        para_buf.push(line.to_string());
    }

    if in_code && !code_lines.is_empty() {
        let code_text = code_lines.join("\n");
        for group in notion_rich_text(&code_text).chunks(NOTION_MAX_RICH_TEXT_SEGMENTS) {
            blocks.push(json!({
                "object": "block",
                "type": "code",
                "code": { "rich_text": group, "language": "plain text" }
            }));
        }
    }
    flush_para(&mut para_buf, &mut blocks);
    blocks
}

/// Sanitize a Notion select / multi_select option name (Notion forbids commas).
fn sanitize_notion_select_option(raw: &str) -> Option<String> {
    let cleaned = raw.replace(',', " ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(truncate_chars(trimmed, 100))
    }
}

/// Encode a single Notion property value matching the column's declared type
/// (or a sensible default when the schema type is unknown).
fn encode_notion_property(
    prop_type: &str,
    value: &str,
    multi_values: Option<&[String]>,
) -> Option<Value> {
    match prop_type {
        "title" => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return None;
            }
            Some(json!({ "title": notion_rich_text(trimmed) }))
        }
        "url" => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return None;
            }
            Some(json!({ "url": trimmed }))
        }
        "date" => {
            let iso = naive_iso(value).or_else(|| {
                let t = value.trim();
                if t.len() >= 10 && t.as_bytes()[4] == b'-' && t.as_bytes()[7] == b'-' {
                    Some(t[..10].to_string())
                } else {
                    None
                }
            })?;
            Some(json!({ "date": { "start": iso } }))
        }
        "select" => {
            let opt = sanitize_notion_select_option(value)?;
            Some(json!({ "select": { "name": opt } }))
        }
        "multi_select" => {
            let items: Vec<Value> = if let Some(list) = multi_values {
                list.iter()
                    .filter_map(|v| sanitize_notion_select_option(v))
                    .map(|name| json!({ "name": name }))
                    .collect()
            } else {
                sanitize_notion_select_option(value)
                    .into_iter()
                    .map(|name| json!({ "name": name }))
                    .collect()
            };
            if items.is_empty() {
                return None;
            }
            Some(json!({ "multi_select": items }))
        }
        // Default to rich_text for `rich_text` and any other text-like property.
        _ => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return None;
            }
            let mut segs = notion_rich_text(trimmed);
            segs.truncate(NOTION_MAX_RICH_TEXT_SEGMENTS);
            Some(json!({ "rich_text": segs }))
        }
    }
}

/// Values available for Notion database property mapping.
struct NotionArticleFields<'a> {
    title: &'a str,
    url: Option<&'a str>,
    author: Option<&'a str>,
    published_at: Option<&'a str>,
    summary: Option<&'a str>,
    feed_title: Option<&'a str>,
    tags: &'a [String],
}

/// Build the Notion `properties` object for `POST /v1/pages`, honoring the
/// user's `NotionFieldMapping` and the target database schema when available.
fn build_notion_properties(
    fields: &NotionArticleFields<'_>,
    mapping: Option<&NotionFieldMapping>,
    schema: Option<&std::collections::HashMap<String, String>>,
) -> Value {
    let mut props = serde_json::Map::new();

    // Determine the title property name: mapped title (if valid) → schema's
    // title-typed column → "Name" fallback.
    let schema_title_col = schema.and_then(|s| {
        s.iter()
            .find(|(_, ty)| ty.as_str() == "title")
            .map(|(name, _)| name.clone())
    });
    let title_col = mapping
        .and_then(|m| m.title.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|name| match schema {
            Some(s) => s.get(*name).is_some_and(|ty| ty == "title"),
            None => true,
        })
        .map(String::from)
        .or(schema_title_col)
        .unwrap_or_else(|| "Name".to_string());

    let title_text = non_empty(fields.title).unwrap_or_else(|| "Untitled".to_string());
    if let Some(val) = encode_notion_property("title", &title_text, None) {
        props.insert(title_col.clone(), val);
    }

    let Some(m) = mapping else {
        return Value::Object(props);
    };

    let mut insert_mapped = |mapped_name: Option<&str>,
                             default_type: &str,
                             value: Option<&str>,
                             multi: Option<&[String]>| {
        let Some(col) = mapped_name.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        if col == title_col {
            return;
        }
        let prop_type = match schema {
            Some(s) => match s.get(col) {
                Some(ty) => ty.as_str(),
                // Skip columns that do not exist in the target database.
                None => return,
            },
            None => default_type,
        };
        if prop_type == "title" {
            return;
        }
        let text_val = value.unwrap_or("");
        if let Some(encoded) = encode_notion_property(prop_type, text_val, multi) {
            props.insert(col.to_string(), encoded);
        }
    };

    insert_mapped(m.url.as_deref(), "url", fields.url, None);
    insert_mapped(m.author.as_deref(), "rich_text", fields.author, None);
    insert_mapped(m.published_at.as_deref(), "date", fields.published_at, None);
    insert_mapped(m.summary.as_deref(), "rich_text", fields.summary, None);
    insert_mapped(
        m.feed_title.as_deref(),
        "rich_text",
        fields.feed_title,
        None,
    );
    if !fields.tags.is_empty() {
        let joined = fields.tags.join(", ");
        insert_mapped(
            m.tags.as_deref(),
            "multi_select",
            Some(&joined),
            Some(fields.tags),
        );
    }

    Value::Object(props)
}

/// Map a Notion HTTP failure status to a localized `AppError::code` without
/// echoing raw HTTP status text, credentials, or upstream English strings.
fn classify_notion_http_error(status: reqwest::StatusCode) -> AppError {
    match status.as_u16() {
        401 => AppError::code("notionUnauthorized"),
        403 => AppError::code("notionForbidden"),
        404 => AppError::code("notionNotFound"),
        429 => AppError::code("notionRateLimited"),
        400 | 422 => AppError::code("notionInvalidRequest"),
        500..=599 => AppError::code("notionServerError"),
        _ => AppError::coded_detail("notionFailed", format!("HTTP {}", status.as_u16())),
    }
}

/// Execute a Notion API JSON request with bounded retry on HTTP 429 rate limits.
async fn notion_api_request(
    client: &Client,
    method: Method,
    path: &str,
    token: &str,
    payload: Option<&Value>,
) -> AppResult<Value> {
    let url = format!("{NOTION_API_BASE}{path}");
    for attempt in 0..=NOTION_MAX_RATE_LIMIT_RETRIES {
        let mut req = client
            .request(method.clone(), &url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Notion-Version", NOTION_API_VERSION)
            .timeout(std::time::Duration::from_secs(NOTION_TIMEOUT_SECS));
        if let Some(body) = payload {
            req = req.header(CONTENT_TYPE, "application/json").json(body);
        }
        let resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                AppError::code("notionTimeout")
            } else if e.is_connect() {
                AppError::code("notionUnreachable")
            } else {
                AppError::coded_detail("notionFailed", describe_reqwest_error(&e))
            }
        })?;
        let status = resp.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let retry_after_secs = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(1)
                .clamp(1, 5);
            if attempt < NOTION_MAX_RATE_LIMIT_RETRIES {
                tokio::time::sleep(std::time::Duration::from_secs(retry_after_secs)).await;
                continue;
            }
            return Err(AppError::code("notionRateLimited"));
        }
        let body = read_body_capped(resp).await?;
        if !status.is_success() {
            return Err(classify_notion_http_error(status));
        }
        return parse_json(&body).ok_or_else(|| AppError::code("notionInvalidResponse"));
    }
    Err(AppError::code("notionRateLimited"))
}

/// Extract plain title text from a Notion `title` rich-text array.
fn notion_extract_title(title_arr: Option<&Value>) -> String {
    title_arr
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("plain_text").and_then(Value::as_str))
                .collect::<String>()
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Untitled database".to_string())
}

/// Parse a Notion database object into `(name -> property_type)` map.
fn parse_notion_database_schema(db: &Value) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    if let Some(props) = db.get("properties").and_then(Value::as_object) {
        for (name, def) in props {
            if let Some(ty) = def.get("type").and_then(Value::as_str) {
                map.insert(name.clone(), ty.to_string());
            }
        }
    }
    map
}

/// Fetch and parse a Notion database's `(name -> property_type)` schema,
/// returning `None` if the lookup fails.
async fn fetch_notion_database_schema(
    client: &Client,
    token: &str,
    database_id: &str,
) -> Option<std::collections::HashMap<String, String>> {
    let encoded_db: String = utf8_percent_encode(database_id, NON_ALPHANUMERIC).to_string();
    notion_api_request(
        client,
        Method::GET,
        &format!("/databases/{encoded_db}"),
        token,
        None,
    )
    .await
    .ok()
    .map(|db| parse_notion_database_schema(&db))
}

/// Create a Notion page in `database_id` with `properties` and chunked `blocks`.
/// Returns the created page URL when present.
async fn create_notion_page(
    client: &Client,
    token: &str,
    database_id: &str,
    properties: Value,
    blocks: Vec<Value>,
) -> AppResult<Option<String>> {
    let mut iter = blocks.chunks(NOTION_MAX_CHILDREN_PER_REQUEST);
    let first_batch = iter.next().unwrap_or(&[]);

    let payload = json!({
        "parent": { "database_id": database_id },
        "properties": properties,
        "children": first_batch,
    });
    let created = notion_api_request(client, Method::POST, "/pages", token, Some(&payload)).await?;
    let page_url = created
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(page_id) = created.get("id").and_then(Value::as_str) {
        let encoded_id: String = utf8_percent_encode(page_id, NON_ALPHANUMERIC).to_string();
        let append_path = format!("/blocks/{encoded_id}/children");
        for batch in iter {
            let append_payload = json!({ "children": batch });
            notion_api_request(
                client,
                Method::PATCH,
                &append_path,
                token,
                Some(&append_payload),
            )
            .await?;
        }
    }

    Ok(page_url)
}

/// Notion built-in integration — creates a page in the configured database with
/// mapped properties, chunked article body blocks, and saved highlights.
async fn notion(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let token = config
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::code("noNotionToken"))?;
    let database_id = config
        .database_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::code("noNotionPage"))?;

    let db_schema = fetch_notion_database_schema(client, token, database_id).await;

    let description = ctx.description_with(use_ai_summary);
    let author_val = non_empty(&ctx.author);
    let summary_val = non_empty(&description);
    let feed_title_val = non_empty(&ctx.feed_title);
    let fields = NotionArticleFields {
        title: &ctx.title,
        url: Some(&ctx.url),
        author: author_val.as_deref(),
        published_at: ctx.published_at.as_deref(),
        summary: summary_val.as_deref(),
        feed_title: feed_title_val.as_deref(),
        tags: &ctx.tags,
    };
    let properties =
        build_notion_properties(&fields, config.field_mapping.as_ref(), db_schema.as_ref());

    let mut body_md = ctx.markdown.clone();
    append_highlights_markdown(&mut body_md, &ctx.highlights);

    let blocks = markdown_to_notion_blocks(&body_md);
    create_notion_page(client, token, database_id, properties, blocks).await
}

/// Discover Notion databases accessible to the user's integration token.
#[tauri::command]
pub async fn list_notion_databases(
    state: State<'_, AppState>,
    token: String,
) -> AppResult<Vec<NotionDatabaseInfo>> {
    let token = token.trim();
    if token.is_empty() {
        return Err(AppError::code("noNotionToken"));
    }
    let client = state.http();
    let payload = json!({
        "filter": { "value": "database", "property": "object" },
        "page_size": 50
    });
    let resp = notion_api_request(&client, Method::POST, "/search", token, Some(&payload)).await?;
    let mut out = Vec::new();
    if let Some(results) = resp.get("results").and_then(Value::as_array) {
        for item in results {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                continue;
            };
            let title = notion_extract_title(item.get("title"));
            let mut properties: Vec<NotionDatabaseProperty> = parse_notion_database_schema(item)
                .into_iter()
                .map(|(name, prop_type)| NotionDatabaseProperty { name, prop_type })
                .collect();
            properties.sort_by(|a, b| a.name.cmp(&b.name));
            out.push(NotionDatabaseInfo {
                id: id.to_string(),
                title,
                properties,
            });
        }
    }
    Ok(out)
}

/// Export formatted highlights Markdown to a Notion database as a new page.
#[tauri::command]
pub async fn export_highlights_notion(
    state: State<'_, AppState>,
    token: String,
    database_id: String,
    title: String,
    content: String,
    url: Option<String>,
    field_mapping: Option<NotionFieldMapping>,
) -> AppResult<RunOutcome> {
    let token = token.trim();
    if token.is_empty() {
        return Err(AppError::code("noNotionToken"));
    }
    let database_id = database_id.trim();
    if database_id.is_empty() {
        return Err(AppError::code("noNotionPage"));
    }
    let client = state.http();
    let db_schema = fetch_notion_database_schema(&client, token, database_id).await;

    let tags = vec!["papr".to_string(), "highlights".to_string()];
    let title_val = non_empty(&title);
    let fields = NotionArticleFields {
        title: title_val.as_deref().unwrap_or("Papr Highlights"),
        url: url.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        author: None,
        published_at: None,
        summary: None,
        feed_title: None,
        tags: &tags,
    };
    let properties = build_notion_properties(&fields, field_mapping.as_ref(), db_schema.as_ref());
    let blocks = markdown_to_notion_blocks(&content);
    let page_url = create_notion_page(&client, token, database_id, properties, blocks).await?;
    Ok(RunOutcome { url: page_url })
}

// ─────────────────────────── SiYuan Note ───────────────────────────

/// Default local HTTP API origin exposed by SiYuan Note.
const SIYUAN_DEFAULT_ENDPOINT: &str = "http://127.0.0.1:6806";
const SIYUAN_TIMEOUT_SECS: u64 = 15;

/// Normalize and validate the SiYuan API endpoint, allowing only `http://` and
/// `https://` schemes with a host. Never echoes the raw URL in error messages.
fn siyuan_api_url(endpoint: Option<&str>, path: &str) -> AppResult<String> {
    let (raw, _) = parse_http_endpoint(endpoint, SIYUAN_DEFAULT_ENDPOINT)
        .map_err(|_| AppError::code("siyuanInvalidEndpoint"))?;
    let base = raw.trim_end_matches('/');
    let suffix = path.trim_start_matches('/');
    Ok(format!("{base}/{suffix}"))
}

/// Build a normalized SiYuan document path inside a notebook (e.g. `/Papr/My Article`).
fn siyuan_doc_path(folder_path: Option<&str>, title: &str, fallback: &str) -> String {
    let stem = obsidian_note_stem(title, fallback);
    let clean_folder = folder_path
        .map(|raw| {
            raw.split('/')
                .map(str::trim)
                .filter(|seg| !seg.is_empty() && *seg != "." && *seg != "..")
                .collect::<Vec<_>>()
                .join("/")
        })
        .filter(|s| !s.is_empty());
    match clean_folder {
        Some(folder) => format!("/{folder}/{stem}"),
        None => format!("/{stem}"),
    }
}

/// Validate a SiYuan JSON response: requires `code == 0` so API-level errors
/// never report false success.
fn parse_siyuan_response(body: &str) -> AppResult<Value> {
    let v = parse_json(body).ok_or_else(|| AppError::code("siyuanInvalidResponse"))?;
    if v.get("code").and_then(Value::as_i64) == Some(0) {
        return Ok(v);
    }
    if let Some(msg) = v
        .get("msg")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lower = msg.to_ascii_lowercase();
        if lower.contains("auth") || lower.contains("token") || lower.contains("unauthorized") {
            return Err(AppError::code("siyuanUnauthorized"));
        }
        return Err(AppError::coded_detail(
            "siyuanFailed",
            truncate_chars(msg, 200),
        ));
    }
    Err(AppError::code("siyuanFailed"))
}

/// POST a JSON request to SiYuan with `Authorization: Token <token>`, bypassing
/// system HTTP proxies when targeting a loopback address.
async fn siyuan_post(
    client: &Client,
    endpoint: Option<&str>,
    token: &str,
    path: &str,
    payload: &Value,
) -> AppResult<Value> {
    let url = siyuan_api_url(endpoint, path)?;
    let http = loopback_or_shared_client(client, &url, SIYUAN_TIMEOUT_SECS);
    let resp = http
        .post(&url)
        .header("Authorization", format!("Token {token}"))
        .header(CONTENT_TYPE, "application/json")
        .timeout(std::time::Duration::from_secs(SIYUAN_TIMEOUT_SECS))
        .json(payload)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                AppError::code("siyuanTimeout")
            } else if e.is_connect() {
                AppError::code("siyuanUnreachable")
            } else {
                AppError::code("siyuanFailed")
            }
        })?;
    let status = resp.status();
    let body = read_body_capped(resp).await?;
    if !status.is_success() {
        return Err(match status.as_u16() {
            401 | 403 => AppError::code("siyuanUnauthorized"),
            _ => AppError::code("siyuanFailed"),
        });
    }
    parse_siyuan_response(&body)
}

/// Format an article and its highlights as clean Markdown for SiYuan Note.
fn siyuan_note(ctx: &ArticleContext, use_ai_summary: bool) -> String {
    let mut out = format!("# {}\n\n", ctx.title);
    let mut meta = Vec::new();
    if !ctx.author.is_empty() {
        meta.push(format!("**Author:** {}", ctx.author));
    }
    if !ctx.feed_title.is_empty() {
        meta.push(format!("**Source:** {}", ctx.feed_title));
    }
    if let Some(published) = ctx.published_at.as_deref().and_then(naive_iso) {
        meta.push(format!("**Published:** {published}"));
    }
    meta.push(format!("**URL:** [{}]({})", ctx.url, ctx.url));
    out.push_str(&meta.join("  \n"));
    out.push_str("\n\n");

    let description = ctx.description_with(use_ai_summary);
    if !description.is_empty() && use_ai_summary {
        out.push_str("> ");
        out.push_str(&description.replace('\n', "\n> "));
        out.push_str("\n\n");
    }

    if !ctx.markdown.is_empty() {
        out.push_str("---\n\n");
        out.push_str(&ctx.markdown);
    }

    append_highlights_markdown(&mut out, &ctx.highlights);
    out
}

/// SiYuan Note built-in integration — creates a Markdown document in the
/// configured notebook and optional folder path via `POST /api/filetree/createDocWithMd`.
async fn siyuan(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
    let token = require(&config.token, "SiYuan API token")?;
    let notebook = require(&config.notebook_id, "SiYuan notebook")?;
    let doc_path = siyuan_doc_path(
        config.folder_path.as_deref(),
        &ctx.title,
        ctx.published_at.as_deref().unwrap_or(""),
    );
    let markdown = siyuan_note(ctx, use_ai_summary);
    let payload = json!({
        "notebook": notebook,
        "path": doc_path,
        "markdown": markdown,
    });
    siyuan_post(
        client,
        config.endpoint.as_deref(),
        token,
        "/api/filetree/createDocWithMd",
        &payload,
    )
    .await?;
    Ok(None)
}

/// List SiYuan notebooks using `POST /api/notebook/lsNotebooks`.
#[tauri::command]
pub async fn list_siyuan_notebooks(
    state: State<'_, AppState>,
    endpoint: Option<String>,
    token: String,
) -> AppResult<Vec<SiYuanNotebook>> {
    let token = token.trim();
    if token.is_empty() {
        return Err(AppError::code("integrationNotConfigured"));
    }
    let client = state.http();
    let resp = siyuan_post(
        &client,
        endpoint.as_deref(),
        token,
        "/api/notebook/lsNotebooks",
        &json!({}),
    )
    .await?;
    let mut out = Vec::new();
    if let Some(notebooks) = resp
        .get("data")
        .and_then(|d| d.get("notebooks"))
        .and_then(Value::as_array)
    {
        for nb in notebooks {
            let Some(id) = nb.get("id").and_then(Value::as_str) else {
                continue;
            };
            let name = nb
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string();
            let closed = nb.get("closed").and_then(Value::as_bool).unwrap_or(false);
            out.push(SiYuanNotebook {
                id: id.to_string(),
                name,
                closed,
            });
        }
    }
    Ok(out)
}

/// Export formatted highlights Markdown to a SiYuan Note notebook.
#[tauri::command]
pub async fn export_highlights_siyuan(
    state: State<'_, AppState>,
    endpoint: Option<String>,
    token: String,
    notebook_id: String,
    folder_path: Option<String>,
    title: String,
    content: String,
) -> AppResult<String> {
    let token = token.trim();
    let notebook_id = notebook_id.trim();
    if token.is_empty() || notebook_id.is_empty() {
        return Err(AppError::code("integrationNotConfigured"));
    }
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let doc_title = non_empty(&title).unwrap_or_else(|| format!("Papr Highlights {stamp}"));
    let doc_path = siyuan_doc_path(folder_path.as_deref(), &doc_title, &stamp);
    let markdown = strip_yaml_frontmatter(&content);
    let payload = json!({
        "notebook": notebook_id,
        "path": doc_path,
        "markdown": markdown,
    });
    let client = state.http();
    siyuan_post(
        &client,
        endpoint.as_deref(),
        token,
        "/api/filetree/createDocWithMd",
        &payload,
    )
    .await?;
    Ok(doc_path)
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

struct WebhookRequestSpec<'a> {
    method: &'a Option<String>,
    url: &'a Option<String>,
    headers: &'a Option<std::collections::HashMap<String, String>>,
    body_template: Option<&'a str>,
    has_body_override: bool,
}

async fn send_custom_webhook(
    client: &Client,
    spec: WebhookRequestSpec<'_>,
    substitute: impl Fn(&str, TokenMode) -> String,
    default_body: impl FnOnce(&str) -> Option<String>,
) -> AppResult<()> {
    let raw_method = require(spec.method, "webhook method")?.to_ascii_uppercase();
    if !WEBHOOK_METHODS.contains(&raw_method.as_str()) {
        return Err(AppError::code("integrationMethodInvalid"));
    }
    let method = Method::from_bytes(raw_method.as_bytes())
        .map_err(|_| AppError::code("integrationMethodInvalid"))?;
    let raw_url = require(spec.url, "webhook URL")?;

    let url = substitute(raw_url, TokenMode::Url);
    let headers = spec.headers.clone().unwrap_or_default();
    let fallback_body = if spec.body_template.is_none() {
        default_body(&raw_method)
    } else {
        None
    };
    let has_body =
        spec.has_body_override || spec.body_template.is_some() || fallback_body.is_some();
    let resolved_headers = resolve_effective_headers(&raw_method, &headers, has_body, |value| {
        substitute(value, TokenMode::Raw)
    });
    let json_body = resolved_headers
        .iter()
        .any(|(k, v)| k == "content-type" && v.to_lowercase().contains("application/json"));

    let body = match spec.body_template {
        Some(template) => Some(substitute(template, TokenMode::Json { json_body })),
        None => fallback_body,
    };

    let mut req = client.request(method, &url);
    for (name, value) in &resolved_headers {
        req = match (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            (Ok(n), Ok(v)) => req.header(n, v),
            // Same policy as `header` above: report the header, not its value.
            _ => {
                return Err(AppError::coded_detail(
                    "integrationInvalidHeader",
                    name.as_str(),
                ))
            }
        };
    }
    match body {
        Some(b) => finish(req.body(b)).await?,
        None => finish(req).await?,
    };
    Ok(())
}

async fn webhook(
    client: &Client,
    config: &IntegrationConfig,
    use_ai_summary: bool,
    ctx: &ArticleContext,
) -> AppResult<Option<String>> {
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
    send_custom_webhook(
        client,
        WebhookRequestSpec {
            method: &config.method,
            url: &config.url,
            headers: &config.headers,
            body_template: config.body.as_deref().filter(|b| !b.is_empty()),
            has_body_override: config.body.is_some(),
        },
        |template, mode| replace_placeholders(template, &tmpl_ctx, mode),
        |_| None,
    )
    .await?;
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
        .map_err(|e| AppError::coded_detail("externalUrlOpenFailed", e.to_string()))?;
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
            tags: Vec::new(),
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
            tags: Vec::new(),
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
    fn notion_chunking_obeys_rich_text_limit() {
        let long = "word ".repeat(600); // 3000 chars
        let chunks = notion_chunk_text(&long, NOTION_MAX_RICH_TEXT_CHARS);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(chunk.chars().count() <= NOTION_MAX_RICH_TEXT_CHARS);
        }
        assert_eq!(chunks.concat(), long);
    }

    #[test]
    fn notion_markdown_to_blocks_parses_structure_and_splits_long_paragraphs() {
        let long_para = "a".repeat(4200);
        let md = format!(
            "---\ntitle: \"Ignored\"\n---\n\n# Heading 1\n\n## Highlights\n\n> Quoted passage\n\n- Bullet item\n1. Numbered item\n\n```\nlet x = 1;\n```\n\n---\n\n{long_para}"
        );
        let blocks = markdown_to_notion_blocks(&md);
        assert_eq!(blocks[0]["type"], "heading_1");
        assert_eq!(blocks[1]["type"], "heading_2");
        assert_eq!(blocks[2]["type"], "quote");
        assert_eq!(blocks[3]["type"], "bulleted_list_item");
        assert_eq!(blocks[4]["type"], "numbered_list_item");
        assert_eq!(blocks[5]["type"], "code");
        assert_eq!(blocks[6]["type"], "divider");
        assert_eq!(blocks[7]["type"], "paragraph");
        let rt = blocks[7]["paragraph"]["rich_text"].as_array().unwrap();
        assert_eq!(rt.len(), 3);
        for seg in rt {
            assert!(
                seg["text"]["content"].as_str().unwrap().chars().count()
                    <= NOTION_MAX_RICH_TEXT_CHARS
            );
        }
    }

    #[test]
    fn notion_property_mapping_respects_schema_types() {
        let tags = vec!["rust".to_string(), "rss,reader".to_string()];
        let fields = NotionArticleFields {
            title: "Hello Notion",
            url: Some("https://example.com/post"),
            author: Some("Jane Doe"),
            published_at: Some("2026-12-20T08:00:00Z"),
            summary: Some("Concise summary"),
            feed_title: Some("Tech Blog"),
            tags: &tags,
        };
        let mapping = NotionFieldMapping {
            title: Some("Article".to_string()),
            url: Some("Link".to_string()),
            author: Some("Author".to_string()),
            published_at: Some("Published".to_string()),
            summary: Some("Summary".to_string()),
            feed_title: Some("Feed".to_string()),
            tags: Some("Tags".to_string()),
        };
        let mut schema = std::collections::HashMap::new();
        schema.insert("Article".to_string(), "title".to_string());
        schema.insert("Link".to_string(), "url".to_string());
        schema.insert("Author".to_string(), "rich_text".to_string());
        schema.insert("Published".to_string(), "date".to_string());
        schema.insert("Summary".to_string(), "rich_text".to_string());
        schema.insert("Feed".to_string(), "select".to_string());
        schema.insert("Tags".to_string(), "multi_select".to_string());

        let props = build_notion_properties(&fields, Some(&mapping), Some(&schema));
        assert_eq!(
            props["Article"]["title"][0]["text"]["content"],
            "Hello Notion"
        );
        assert_eq!(props["Link"]["url"], "https://example.com/post");
        assert_eq!(
            props["Author"]["rich_text"][0]["text"]["content"],
            "Jane Doe"
        );
        assert_eq!(props["Published"]["date"]["start"], "2026-12-20T08:00:00Z");
        assert_eq!(
            props["Summary"]["rich_text"][0]["text"]["content"],
            "Concise summary"
        );
        assert_eq!(props["Feed"]["select"]["name"], "Tech Blog");
        assert_eq!(props["Tags"]["multi_select"][0]["name"], "rust");
        // Commas are sanitized out of Notion multi_select option names.
        assert_eq!(props["Tags"]["multi_select"][1]["name"], "rss reader");
    }

    #[test]
    fn siyuan_endpoint_validation_and_loopback_detection() {
        assert_eq!(
            siyuan_api_url(None, "/api/filetree/createDocWithMd").unwrap(),
            "http://127.0.0.1:6806/api/filetree/createDocWithMd"
        );
        assert_eq!(
            siyuan_api_url(Some("  "), "/api/notebook/lsNotebooks").unwrap(),
            "http://127.0.0.1:6806/api/notebook/lsNotebooks"
        );
        assert_eq!(
            siyuan_api_url(
                Some("https://notes.example.com/"),
                "/api/filetree/createDocWithMd"
            )
            .unwrap(),
            "https://notes.example.com/api/filetree/createDocWithMd"
        );
        assert!(siyuan_api_url(
            Some("ftp://127.0.0.1:6806"),
            "/api/filetree/createDocWithMd"
        )
        .is_err());
        assert!(
            siyuan_api_url(Some("file:///tmp/siyuan"), "/api/filetree/createDocWithMd").is_err()
        );
        assert!(siyuan_api_url(Some("not-a-url"), "/api/filetree/createDocWithMd").is_err());

        assert!(is_loopback_url(
            "http://127.0.0.1:6806/api/filetree/createDocWithMd"
        ));
        assert!(is_loopback_url(
            "http://localhost:6806/api/filetree/createDocWithMd"
        ));
        assert!(!is_loopback_url(
            "https://notes.example.com/api/filetree/createDocWithMd"
        ));
    }

    #[test]
    fn siyuan_response_validation_requires_code_zero() {
        assert!(parse_siyuan_response(r#"{"code":0,"msg":"","data":"20261222-docid"}"#).is_ok());

        let auth_err =
            parse_siyuan_response(r#"{"code":-1,"msg":"Auth failed","data":null}"#).unwrap_err();
        assert_eq!(auth_err.code_str(), "siyuanUnauthorized");

        let api_err = parse_siyuan_response(r#"{"code":-1,"msg":"notebook closed","data":null}"#)
            .unwrap_err();
        assert_eq!(api_err.code_str(), "siyuanFailed");

        let bad_json = parse_siyuan_response("not json").unwrap_err();
        assert_eq!(bad_json.code_str(), "siyuanInvalidResponse");
    }

    #[test]
    fn siyuan_doc_path_normalizes_folder_and_stem() {
        assert_eq!(
            siyuan_doc_path(Some("/Papr/Reading/"), "Hello: World?", "2026-12-22"),
            "/Papr/Reading/Hello_ World_"
        );
        assert_eq!(
            siyuan_doc_path(Some("  "), "Clean Title", "2026-12-22"),
            "/Clean Title"
        );
        assert_eq!(
            siyuan_doc_path(Some("../secret/Papr"), "Title", "2026-12-22"),
            "/secret/Papr/Title"
        );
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
        assert_eq!(err.code_str(), "ankiDeckNotFound");
    }

    #[test]
    fn ankiconnect_can_add_detail_distinguishes_duplicates_from_model_and_field_errors() {
        let dup_and_ok = json!([
            { "canAdd": true, "error": null },
            { "canAdd": false, "error": "cannot create note because it is a duplicate" }
        ]);
        let (addable, duplicates) = parse_ankiconnect_can_add_detail(&dup_and_ok, 2).unwrap();
        assert_eq!(addable, vec![0]);
        assert_eq!(duplicates, 1);

        let missing_model = json!([
            { "canAdd": false, "error": "model was not found: MissingType" }
        ]);
        let err = parse_ankiconnect_can_add_detail(&missing_model, 1).unwrap_err();
        assert_eq!(err.code_str(), "ankiModelNotFound");

        let empty_fields = json!([
            { "canAdd": false, "error": "cannot create note because it is empty" }
        ]);
        let err = parse_ankiconnect_can_add_detail(&empty_fields, 1).unwrap_err();
        assert_eq!(err.code_str(), "ankiMissingFields");
    }

    #[test]
    fn append_highlights_markdown_handles_empty_multiline_and_trimmed_notes() {
        let mut empty_out = String::from("body");
        append_highlights_markdown(&mut empty_out, &[]);
        assert_eq!(empty_out, "body");

        let highlights = vec![
            Highlight {
                id: 1,
                article_id: 10,
                quote: "Line one\nLine two".into(),
                prefix: "".into(),
                suffix: "".into(),
                text_offset: 0,
                color: "yellow".into(),
                note: "  trimmed reflection  ".into(),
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
                quote: "Solo quote".into(),
                prefix: "".into(),
                suffix: "".into(),
                text_offset: 12,
                color: "blue".into(),
                note: "   \n\t ".into(),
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
        ];
        let mut out = String::from("body");
        append_highlights_markdown(&mut out, &highlights);
        assert_eq!(
            out,
            "body\n\n## Highlights\n\n> Line one\n> Line two\n\ntrimmed reflection\n\n> Solo quote\n"
        );
    }

    #[test]
    fn endpoint_validators_preserve_connector_specific_errors() {
        let anki_bad_url = validate_ankiconnect_endpoint(Some("not-a-url")).unwrap_err();
        assert_eq!(anki_bad_url.code_str(), "ankiInvalidEndpoint");
        let anki_bad_scheme =
            validate_ankiconnect_endpoint(Some("ftp://127.0.0.1:8765")).unwrap_err();
        assert_eq!(anki_bad_scheme.code_str(), "ankiInvalidEndpoint");

        let eagle_bad_url = eagle_add_from_urls_endpoint(Some("not-a-url")).unwrap_err();
        assert_eq!(eagle_bad_url.code_str(), "eagleFailed");
        assert!(eagle_bad_url
            .to_string()
            .contains("invalid Eagle endpoint URL"));
        let eagle_bad_scheme =
            eagle_add_from_urls_endpoint(Some("ftp://localhost:41595")).unwrap_err();
        assert_eq!(eagle_bad_scheme.code_str(), "eagleFailed");
        assert!(eagle_bad_scheme
            .to_string()
            .contains("Eagle endpoint must use http:// or https://"));

        let siyuan_bad_url =
            siyuan_api_url(Some("not-a-url"), "/api/notebook/lsNotebooks").unwrap_err();
        assert_eq!(siyuan_bad_url.code_str(), "siyuanInvalidEndpoint");
        let siyuan_bad_scheme =
            siyuan_api_url(Some("ftp://127.0.0.1:6806"), "/api/notebook/lsNotebooks").unwrap_err();
        assert_eq!(siyuan_bad_scheme.code_str(), "siyuanInvalidEndpoint");
    }

    #[test]
    fn integration_needs_ai_summary_url_scheme_requires_summary_placeholder() {
        let only_url_and_title = IntegrationConfig {
            scheme: Some("myapp://save?url=[url]&title=[title]".to_string()),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary(
            "urlScheme",
            &only_url_and_title
        ));

        let only_description = IntegrationConfig {
            scheme: Some("myapp://save?desc=[description]&md=[content_markdown]".to_string()),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary(
            "urlScheme",
            &only_description
        ));

        let empty_scheme = IntegrationConfig {
            scheme: Some("   ".to_string()),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary("urlScheme", &empty_scheme));
        assert!(!integration_needs_ai_summary(
            "urlScheme",
            &IntegrationConfig::default()
        ));

        let with_summary = IntegrationConfig {
            scheme: Some("myapp://save?url=[url]&summary=[summary]".to_string()),
            ..Default::default()
        };
        assert!(integration_needs_ai_summary("urlScheme", &with_summary));
    }

    #[test]
    fn integration_needs_ai_summary_webhook_checks_url_header_values_and_body() {
        let in_url = IntegrationConfig {
            url: Some("https://example.com/hook?s=[summary]".to_string()),
            ..Default::default()
        };
        assert!(integration_needs_ai_summary("webhook", &in_url));

        let mut headers_with_summary_val = std::collections::HashMap::new();
        headers_with_summary_val.insert("X-Summary".to_string(), "[summary]".to_string());
        let in_header_value = IntegrationConfig {
            url: Some("https://example.com/hook".to_string()),
            headers: Some(headers_with_summary_val),
            ..Default::default()
        };
        assert!(integration_needs_ai_summary("webhook", &in_header_value));

        let in_body = IntegrationConfig {
            url: Some("https://example.com/hook".to_string()),
            body: Some(r#"{"title":"[title]","summary":"[summary]"}"#.to_string()),
            ..Default::default()
        };
        assert!(integration_needs_ai_summary("webhook", &in_body));

        let mut headers_with_summary_key_only = std::collections::HashMap::new();
        headers_with_summary_key_only.insert("[summary]".to_string(), "static-value".to_string());
        headers_with_summary_key_only.insert("X-Desc".to_string(), "[description]".to_string());
        let without_summary = IntegrationConfig {
            url: Some("https://example.com/hook?u=[url]&t=[title]".to_string()),
            headers: Some(headers_with_summary_key_only),
            body: Some(r#"{"description":"[description]","md":"[content_markdown]"}"#.to_string()),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary("webhook", &without_summary));
        assert!(!integration_needs_ai_summary(
            "webhook",
            &IntegrationConfig::default()
        ));
    }

    #[test]
    fn integration_needs_ai_summary_builtin_and_unknown_kinds() {
        let default_cfg = IntegrationConfig::default();

        for kind in ["cubox", "readwise", "zotero", "obsidian", "siyuan"] {
            assert!(
                integration_needs_ai_summary(kind, &default_cfg),
                "expected {kind} to require AI summary when enabled"
            );
        }

        for kind in ["eagle", "instapaper", "outline", "readeck", "unknown"] {
            assert!(
                !integration_needs_ai_summary(kind, &default_cfg),
                "expected {kind} not to trigger AI summary"
            );
        }

        assert!(!integration_needs_ai_summary("notion", &default_cfg));

        let notion_blank_summary = IntegrationConfig {
            field_mapping: Some(NotionFieldMapping {
                title: Some("Name".to_string()),
                summary: Some("   ".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary(
            "notion",
            &notion_blank_summary
        ));

        let notion_none_summary = IntegrationConfig {
            field_mapping: Some(NotionFieldMapping {
                title: Some("Name".to_string()),
                summary: None,
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(!integration_needs_ai_summary(
            "notion",
            &notion_none_summary
        ));

        let notion_mapped_summary = IntegrationConfig {
            field_mapping: Some(NotionFieldMapping {
                title: Some("Name".to_string()),
                summary: Some("Summary".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(integration_needs_ai_summary(
            "notion",
            &notion_mapped_summary
        ));
    }
}
