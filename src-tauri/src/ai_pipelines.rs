//! Shared AI orchestration pipelines for desktop Tauri commands (`commands.rs`),
//! third-party integrations (`integrations.rs`), and the LAN mobile web server
//! (`web_server.rs`).
//!
//! Keeps one source of truth for briefing generation, two-stage AI
//! deduplication/merging, article translation, and non-streaming article
//! summarization while letting each surface supply its own progress sink and
//! budget policy.

use crate::ai::{self, CancelSignal};
use crate::commands::{
    apply_translation_budget_action, blocked_budget_status, build_translate_selection,
    build_translate_selection_for_ui, emit_budget_status, escape_preview_text,
    format_ai_budget_detail, resolve_for_ui, text_for_selector, translate_target_lang,
    translation_budget_action, usage_status, ResolvedAiCall, TranslateEvent, UsageStamp,
};
use crate::db;
use crate::dedup;
use crate::error::{AppError, AppResult};
use crate::models::{
    AiBriefing, AiTaskKind, ArticleQuery, DedupEvent, HighlightWithArticle, TranslatedBlock,
};
use crate::sanitize;
use crate::state::{AppState, DedupWebJob};
use crate::translate;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

// ─────────────────────────── shared helpers ───────────────────────────

/// Releases the single-flight dedup lock on drop — whether the caller returns
/// normally, errors early, is cancelled, or panics mid-run.
pub(crate) struct DedupRunGuard(pub(crate) Arc<AtomicBool>);

impl Drop for DedupRunGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Resolve Stage 1 only once the candidate list has merge work. Kept separate
/// so the ordering is explicit: a hard budget cap must not fail a dedup run
/// that would make no LLM call at all.
pub(crate) async fn resolve_stage1_for_candidates<F, Fut>(
    candidate_count: usize,
    resolve: F,
) -> AppResult<Option<ResolvedAiCall>>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<ResolvedAiCall>>,
{
    if candidate_count < 2 {
        return Ok(None);
    }
    resolve().await.map(Some)
}

/// Map an `ArticleQuery` to the `(scope_kind, scope_id)` columns stored in
/// `dedup_runs`.
pub(crate) fn dedup_scope_kind(query: &ArticleQuery) -> (&'static str, Option<i64>) {
    match query {
        ArticleQuery::All => ("all", None),
        ArticleQuery::Unread => ("unread", None),
        ArticleQuery::Feed(id) => ("feed", Some(*id)),
        ArticleQuery::Folder(id) => ("folder", Some(*id)),
        ArticleQuery::Tag(id) => ("tag", Some(*id)),
        ArticleQuery::Topic(id) => ("topic", Some(*id)),
        ArticleQuery::Starred => ("starred", None),
        ArticleQuery::ReadLater => ("readLater", None),
        ArticleQuery::AiDedup => ("aiDedup", None),
    }
}

/// A system-prompt directive so AI output matches the UI language rather than
/// defaulting to whatever language the source article happens to be in.
pub(crate) fn response_language(conn: &rusqlite::Connection) -> &'static str {
    match db::get_setting(conn, "language").ok().flatten().as_deref() {
        Some("zh") => "\n\nAlways write your response in Simplified Chinese.",
        Some("ja") => "\n\nAlways write your response in Japanese.",
        _ => "\n\nAlways write your response in English.",
    }
}

/// Patch the tracked LAN dedup job if it is still the same run (a superseded
/// run must never overwrite a newer one's progress).
pub(crate) fn dedup_patch_job(state: &AppState, run_id: &str, f: impl FnOnce(&mut DedupWebJob)) {
    let mut guard = state
        .dedup_web_job
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(job) = guard.as_mut() {
        if job.run_id == run_id {
            f(job);
        }
    }
}

/// Truncate to at most `max` characters without splitting a UTF-8 boundary.
fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

// ─────────────────────── non-streaming AI summary ───────────────────────

enum ArticleSummaryPrep {
    Cached(String),
    Ready {
        cfg: ai::AiConfig,
        system: String,
        user: String,
    },
}

fn prepare_article_summary(
    conn: &rusqlite::Connection,
    article_id: i64,
    check_cache: bool,
) -> AppResult<ArticleSummaryPrep> {
    if check_cache {
        let detail = db::get_article(conn, article_id)?;
        if let Some(s) = detail.ai_summary.filter(|s| !s.trim().is_empty()) {
            return Ok(ArticleSummaryPrep::Cached(s));
        }
    }
    let (title, body) = db::article_text(conn, article_id)?;
    let cfg = crate::commands::load_ai_config(conn)?;
    if body.trim().is_empty() {
        return Err(AppError::code("noArticleBody"));
    }
    Ok(ArticleSummaryPrep::Ready {
        cfg,
        system: crate::commands::summary_system_prompt(conn),
        user: crate::commands::summary_user_turn(&title, &body),
    })
}

/// Run the shared non-streaming article AI summary pipeline used by both
/// third-party integrations (`integrations.rs`) and the LAN mobile web server
/// (`web_server.rs`).
///
/// When `check_cache` is `true`, returns any existing non-empty cached
/// `ai_summary` without invoking the LLM. Releases the database read lock
/// before calling the model, enforces `noArticleBody` and `aiEmptyResponse`,
/// and persists the trimmed summary via `db::set_ai_summary`.
pub(crate) async fn run_article_summary(
    state: &AppState,
    article_id: i64,
    check_cache: bool,
) -> AppResult<String> {
    let prep = state
        .db
        .read(move |conn| prepare_article_summary(conn, article_id, check_cache))
        .await?;
    let (cfg, system, user) = match prep {
        ArticleSummaryPrep::Cached(cached) => return Ok(cached),
        ArticleSummaryPrep::Ready { cfg, system, user } => (cfg, system, user),
    };
    let http = state.http();
    let text = ai::complete_chat(&http, &cfg, &system, &user, ai::MAX_TOKENS).await?;
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::code("aiEmptyResponse"));
    }
    let text_for_db = text.clone();
    state
        .db
        .write(move |conn| db::set_ai_summary(conn, article_id, &text_for_db))
        .await?;
    Ok(text)
}

// ─────────────────────────── AI briefing ───────────────────────────

pub(crate) struct BriefingRequest {
    pub days: i64,
    pub folder_id: Option<i64>,
    pub feed_id: Option<i64>,
    pub unread_only: bool,
    pub starred_only: bool,
    pub scope_label: String,
    pub bypass_budget_once: bool,
    pub cancel: Option<Arc<CancelSignal>>,
    /// Optional UTC upper bound (`YYYY-MM-DD HH:MM:SS`) for historical backfill.
    pub as_of_utc: Option<String>,
    /// Schedule that triggered this briefing, if any.
    pub schedule_id: Option<i64>,
    /// Local calendar date (`YYYY-MM-DD`) satisfied by this scheduled/backfill run.
    pub scheduled_date: Option<String>,
}

/// Optional per-run briefing overrides kept separate from [`BriefingRequest`]
/// so existing callers (such as background schedules) stay signature-compatible.
#[derive(Debug, Clone, Default)]
pub(crate) struct BriefingRunOptions {
    pub profile_override: Option<ai::ProcessingProfile>,
    pub focus_instruction: Option<String>,
}

/// Terminal outcome of [`run_briefing`], letting desktop and LAN web map
/// incomplete/empty/stream-error states to their surface-specific contracts.
pub(crate) enum BriefingOutcome {
    Saved(AiBriefing),
    Cancelled,
    Incomplete,
    Empty,
    StreamError(AppError),
}

/// Setting key controlling whether daily briefings include the Old Knowledge
/// Resurface section (defaults to enabled when unset).
pub(crate) const BRIEFING_RESURFACE_SETTING: &str = "briefing_resurface_highlights";

/// Optional JSON setting key carrying [`ai::BriefingEngineConfig`] overrides
/// (quotas, profile bindings, history search, sampling budgets).
pub(crate) const BRIEFING_ENGINE_CONFIG_SETTING: &str = "briefing_engine_config";

/// Optional shorthand setting key overriding the default [`ai::ProcessingProfile`]
/// (e.g. `"news_flash"`, `"tech_deep_dive"`, `"finance_brief"`).
pub(crate) const BRIEFING_PROFILE_SETTING: &str = "briefing_profile";

pub(crate) fn briefing_resurface_enabled(conn: &rusqlite::Connection) -> bool {
    !matches!(
        db::get_setting(conn, BRIEFING_RESURFACE_SETTING)
            .ok()
            .flatten()
            .as_deref()
            .map(str::trim),
        Some("false" | "0")
    )
}

/// Load [`ai::BriefingEngineConfig`] from existing `settings` KV keys without
/// requiring any database schema changes. Missing or partial JSON gracefully
/// falls back to `#[serde(default)]` values.
pub(crate) fn load_briefing_engine_config(conn: &rusqlite::Connection) -> ai::BriefingEngineConfig {
    let mut has_explicit_default_profile = false;
    let mut cfg = match db::get_setting(conn, BRIEFING_ENGINE_CONFIG_SETTING)
        .ok()
        .flatten()
    {
        Some(raw) if !raw.trim().is_empty() => {
            match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(val) => {
                    let explicit = val
                        .as_object()
                        .is_some_and(|obj| obj.contains_key("defaultProfile"));
                    match serde_json::from_value::<ai::BriefingEngineConfig>(val) {
                        Ok(parsed) => {
                            has_explicit_default_profile = explicit;
                            parsed
                        }
                        Err(e) => {
                            log::warn!(
                                "ignoring invalid {BRIEFING_ENGINE_CONFIG_SETTING} JSON: {e}"
                            );
                            ai::BriefingEngineConfig::default()
                        }
                    }
                }
                Err(e) => {
                    log::warn!("ignoring invalid {BRIEFING_ENGINE_CONFIG_SETTING} JSON: {e}");
                    ai::BriefingEngineConfig::default()
                }
            }
        }
        _ => ai::BriefingEngineConfig::default(),
    };

    if !has_explicit_default_profile {
        if let Some(raw_profile) = db::get_setting(conn, BRIEFING_PROFILE_SETTING)
            .ok()
            .flatten()
            .as_deref()
            .and_then(ai::ProcessingProfile::parse_str)
        {
            cfg.default_profile = raw_profile;
        }
    }
    cfg.default_focus_instruction =
        ai::sanitize_focus_instruction(cfg.default_focus_instruction.as_deref());
    for ov in cfg.schedule_overrides.values_mut() {
        ov.focus_instruction = ai::sanitize_focus_instruction(ov.focus_instruction.as_deref());
    }
    cfg
}

/// Persist [`ai::BriefingEngineConfig`] into existing `settings` KV keys
/// without requiring any database schema changes.
pub(crate) fn save_briefing_engine_config(
    conn: &rusqlite::Connection,
    cfg: &ai::BriefingEngineConfig,
) -> AppResult<ai::BriefingEngineConfig> {
    let mut sanitized = cfg.clone();
    sanitized.default_focus_instruction =
        ai::sanitize_focus_instruction(sanitized.default_focus_instruction.as_deref());
    sanitized.schedule_overrides.retain(|id, ov| {
        if id.trim().is_empty() {
            return false;
        }
        ov.focus_instruction = ai::sanitize_focus_instruction(ov.focus_instruction.as_deref());
        ov.profile.is_some() || ov.focus_instruction.is_some()
    });
    let payload = serde_json::to_string(&sanitized)
        .map_err(|e| AppError::Other(format!("briefing_engine_config serialize failed: {e}")))?;
    db::set_setting(conn, BRIEFING_ENGINE_CONFIG_SETTING, &payload)?;
    db::set_setting(
        conn,
        BRIEFING_PROFILE_SETTING,
        sanitized.default_profile.as_str(),
    )?;
    Ok(sanitized)
}

/// Resolve the effective [`ai::ProcessingProfile`] and optional custom focus
/// instruction following the precedence:
/// `explicit single-run override -> schedule binding -> engine default / auto-detect`.
pub(crate) fn resolve_effective_briefing_settings(
    scope_label: &str,
    profile_source: &[ai::BriefingArticleInput],
    engine_cfg: &ai::BriefingEngineConfig,
    schedule_id: Option<i64>,
    opts: &BriefingRunOptions,
) -> (ai::ProcessingProfile, Option<String>) {
    let schedule_override =
        schedule_id.and_then(|sid| engine_cfg.schedule_overrides.get(&sid.to_string()));
    let profile = opts
        .profile_override
        .or_else(|| schedule_override.and_then(|ov| ov.profile))
        .unwrap_or_else(|| ai::resolve_processing_profile(scope_label, profile_source, engine_cfg));
    let focus = ai::sanitize_focus_instruction(opts.focus_instruction.as_deref())
        .or_else(|| {
            schedule_override
                .and_then(|ov| ai::sanitize_focus_instruction(ov.focus_instruction.as_deref()))
        })
        .or_else(|| {
            if schedule_id.is_none() {
                ai::sanitize_focus_instruction(engine_cfg.default_focus_instruction.as_deref())
            } else {
                None
            }
        });
    (profile, focus)
}

/// Map the `response_language` prompt directive (or raw language code) to the
/// localized section heading for Old Knowledge Resurface.
fn resurface_heading_for_lang(lang: &str) -> &'static str {
    let lower = lang.to_ascii_lowercase();
    if lower.contains("simplified chinese") || lower.contains("chinese") || lower.trim() == "zh" {
        "## 旧知重现"
    } else if lower.contains("japanese") || lower.trim() == "ja" {
        "## 過去の記憶"
    } else {
        "## Old Knowledge Resurface"
    }
}

/// Map the `response_language` directive to a localized label for the injected
/// historical briefing context block.
fn history_context_heading_for_lang(lang: &str) -> &'static str {
    let lower = lang.to_ascii_lowercase();
    if lower.contains("simplified chinese") || lower.contains("chinese") || lower.trim() == "zh" {
        "前情回顾 / 历史脉络"
    } else if lower.contains("japanese") || lower.trim() == "ja" {
        "過去のブリーフィング文脈"
    } else {
        "Previous Briefing Context"
    }
}

fn tool_hit_to_briefing_input(
    hit: &crate::models::ToolArticleHit,
    folder_name: Option<String>,
) -> ai::BriefingArticleInput {
    ai::BriefingArticleInput {
        id: hit.id,
        feed_id: hit.feed_id,
        feed_title: hit.feed_title.clone(),
        folder_name,
        title: hit.title.clone(),
        published_at: hit.published_at.clone(),
        url: hit.url.clone(),
        snippet: hit.snippet.clone(),
        sampled_body: None,
    }
}

/// Build the Prompt-Cache-friendly system and user prompts for [`run_briefing`].
///
/// - **Static prefix (system prompt)**: Contains only deterministic instructions,
///   citation format rules, profile guidelines, optional section directives, and
///   language directive — zero dynamic timestamps, article counts, or scope
///   labels — maximizing Prompt Cache prefix hit rates across providers.
/// - **Dynamic suffix (user prompt)**: Contains scope metadata, featured
///   articles (with Stage-2 `head-middle-tail` sampled bodies), compact overflow
///   articles (guaranteeing 100% zero-news-loss), optional BM25 history context,
///   and optional saved highlights to resurface.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_briefing_prompts_with_context(
    scope_label: &str,
    days: i64,
    plan: &ai::BriefingQuotaPlan,
    profile: ai::ProcessingProfile,
    history_matches: &[ai::HistoryMatch],
    resurface_highlights: &[HighlightWithArticle],
    sampling: &ai::SamplingConfig,
    lang: &str,
) -> (String, String) {
    build_briefing_prompts_with_focus(
        scope_label,
        days,
        plan,
        profile,
        history_matches,
        resurface_highlights,
        sampling,
        lang,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_briefing_prompts_with_focus(
    scope_label: &str,
    days: i64,
    plan: &ai::BriefingQuotaPlan,
    profile: ai::ProcessingProfile,
    history_matches: &[ai::HistoryMatch],
    resurface_highlights: &[HighlightWithArticle],
    sampling: &ai::SamplingConfig,
    lang: &str,
    focus_instruction: Option<&str>,
) -> (String, String) {
    let capped_highlights = &resurface_highlights[..resurface_highlights.len().min(3)];
    let resurface_heading = resurface_heading_for_lang(lang);
    let has_overflow = !plan.overflow.is_empty();
    let has_history = !history_matches.is_empty();

    let mut system = String::from(
        "You are Papr's personal news briefer. Synthesize the provided recent articles into \
         a crisp, skimmable briefing:\n\
         - Cite every mentioned article as a clickable markdown link `[Article Title](papr://article/<id>)`.\n\
         - Keep it concise, factual, and free of filler preamble.\n\n",
    );
    system.push_str(profile.prompt_guidelines());

    if has_overflow {
        let overflow_heading = ai::overflow_summary_heading_prefix(lang);
        system.push_str(&format!(
            "\n- Do not omit any article from the Additional / Overflow list: end the news \
             synthesis with a pure Markdown `### {overflow_heading}` section (no raw HTML tags) \
             listing every overflow item as a bullet with its `[Article Title](papr://article/<id>)` link."
        ));
    }
    if has_history {
        system.push_str(
            "\n- When an article continues an ongoing story present in the provided historical \
             briefing context, briefly note the prior context and what changed.",
        );
    }
    if !capped_highlights.is_empty() {
        system.push_str(&format!(
            "\n- Finish with a dedicated `{resurface_heading}` section that reconnects \
             the provided saved highlights with today's reading (or briefly recaps why each matters). \
             Cite every resurfaced highlight as a clickable markdown link \
             `[Article Title](papr://highlight/<article_id>/<highlight_id>)`."
        ));
    }
    system.push_str(lang);

    let total_count = plan.featured.len() + plan.overflow.len();
    let mut user = if has_overflow {
        format!(
            "Scope: {scope_label} (last {days} day(s), {total_count} articles: {} featured, {} additional)\n",
            plan.featured.len(),
            plan.overflow.len()
        )
    } else {
        format!("Scope: {scope_label} (last {days} day(s), {total_count} articles)\n")
    };

    if !plan.featured.is_empty() {
        user.push_str("\n### Featured Articles\n");
        for a in &plan.featured {
            let source = match a.folder_name.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(folder) => format!("{} | {}", a.feed_title, folder),
                None => a.feed_title.clone(),
            };
            let body = match a.sampled_body.as_deref() {
                Some(pre_sampled) => std::borrow::Cow::Borrowed(pre_sampled),
                None => std::borrow::Cow::Owned(ai::sample_head_middle_tail_with_ratios(
                    a.snippet.as_str(),
                    sampling.featured_max_chars,
                    sampling.head_ratio_pct,
                    sampling.middle_ratio_pct,
                    sampling.tail_ratio_pct,
                )),
            };
            user.push_str(&format!(
                "- [id={}] [{}] {} ({}): {}\n",
                a.id,
                source,
                a.title,
                a.published_at.as_deref().unwrap_or(""),
                body
            ));
        }
    }

    if has_overflow {
        user.push_str("\n### Additional / Overflow Articles (include all in compact roundup)\n");
        for a in &plan.overflow {
            let coarse = ai::sample_coarse_snippet(&a.snippet, sampling.coarse_snippet_chars);
            user.push_str(&format!(
                "- [id={}] [{}] {} ({}): {}\n",
                a.id,
                a.feed_title,
                a.title,
                a.published_at.as_deref().unwrap_or(""),
                coarse
            ));
        }
    }

    if has_history {
        let hist_heading = history_context_heading_for_lang(lang);
        user.push_str(&format!(
            "\n### {hist_heading} (for continuity on ongoing stories)\n"
        ));
        for h in history_matches {
            user.push_str(&format!(
                "- [{}] ({}): {}\n",
                h.title, h.created_at, h.excerpt
            ));
        }
    }

    if !capped_highlights.is_empty() {
        user.push_str("\nSaved highlights to resurface (use papr://highlight/<article_id>/<highlight_id> links):\n");
        for item in capped_highlights {
            let hl = &item.highlight;
            let title = if item.article_title.trim().is_empty() {
                "Untitled"
            } else {
                item.article_title.as_str()
            };
            user.push_str(&format!(
                "- [article_id={} highlight_id={}] [{}] {}: \"{}\"",
                hl.article_id,
                hl.id,
                item.feed_title,
                title,
                truncate_chars(&hl.quote, 240)
            ));
            let note = hl.note.trim();
            if !note.is_empty() {
                user.push_str(&format!(" — Note: {}", truncate_chars(note, 180)));
            }
            user.push('\n');
        }
    }

    if let Some(focus) = ai::sanitize_focus_instruction(focus_instruction) {
        user.push_str("\n### Focus Instruction\n");
        user.push_str(
            "Give extra attention to the following reader focus while remaining strictly factual and grounded in the cited articles: ",
        );
        user.push_str(&focus);
        user.push('\n');
    }

    (system, user)
}

pub(crate) async fn run_briefing(
    app: &AppHandle,
    req: BriefingRequest,
    on_token: impl FnMut(&str) -> bool + Send,
) -> AppResult<BriefingOutcome> {
    run_briefing_with_options(app, req, BriefingRunOptions::default(), on_token).await
}

#[allow(clippy::too_many_arguments)]
fn load_briefing_candidate_articles(
    conn: &rusqlite::Connection,
    feed_id: Option<i64>,
    folder_id: Option<i64>,
    unread_only: bool,
    starred_only: bool,
    days: i64,
    as_of_utc: Option<&str>,
) -> AppResult<Vec<papr_core::models::ToolArticleHit>> {
    let max_articles = db::load_timeline_summary_max_articles(conn);
    match as_of_utc {
        Some(until) => db::tool_list_articles_window_capped(
            conn,
            feed_id,
            folder_id,
            unread_only,
            starred_only,
            days,
            until,
            max_articles,
            db::TIMELINE_SUMMARY_MAX_ARTICLES_MAX,
        ),
        None => db::tool_list_recent_articles_capped(
            conn,
            feed_id,
            folder_id,
            None,
            unread_only,
            starred_only,
            false,
            Some(days),
            max_articles,
            db::TIMELINE_SUMMARY_MAX_ARTICLES_MAX,
        ),
    }
}

pub(crate) async fn run_briefing_with_options(
    app: &AppHandle,
    req: BriefingRequest,
    opts: BriefingRunOptions,
    mut on_token: impl FnMut(&str) -> bool + Send,
) -> AppResult<BriefingOutcome> {
    let state = app.state::<AppState>();
    let days = req.days.clamp(1, 30);
    let app_db = app.clone();
    let bypass = req.bypass_budget_once;
    let folder_id = req.folder_id;
    let feed_id = req.feed_id;
    let unread_only = req.unread_only;
    let starred_only = req.starred_only;
    let as_of_utc = req.as_of_utc.clone();
    let scope_label_for_read = req.scope_label.clone();
    let schedule_id_for_read = req.schedule_id;
    let opts_for_read = opts.clone();
    let now_rfc3339 = chrono::Utc::now().to_rfc3339();

    let (
        resolved,
        plan,
        profile,
        focus_instruction,
        history_matches,
        resurface_highlights,
        sampling,
        lang,
    ) = state
        .db
        .read(move |conn| {
            let engine_cfg = load_briefing_engine_config(conn);
            let articles = load_briefing_candidate_articles(
                conn,
                feed_id,
                folder_id,
                unread_only,
                starred_only,
                days,
                as_of_utc.as_deref(),
            )?;

            // Map feed_id -> folder_name via existing read-only DB helpers for
            // folder-balanced quotas and profile resolution.
            let folder_names: HashMap<i64, String> = db::list_folders(conn)
                .unwrap_or_default()
                .into_iter()
                .map(|f| (f.id, f.name))
                .collect();
            let feed_folder_names: HashMap<i64, String> = db::list_feeds(conn)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|feed| {
                    let fid = feed.id;
                    let fname = feed
                        .folder_id
                        .and_then(|id| folder_names.get(&id).cloned())?;
                    Some((fid, fname))
                })
                .collect();

            let inputs: Vec<ai::BriefingArticleInput> = articles
                .iter()
                .map(|a| {
                    let folder = feed_folder_names.get(&a.feed_id).cloned();
                    tool_hit_to_briefing_input(a, folder)
                })
                .collect();
            let mut plan = ai::partition_briefing_articles(inputs, &engine_cfg.quota);

            // Stage-2 read-only enrichment: apply UTF-8 safe head-middle-tail
            // sampling to featured articles' full text without ever mutating
            // stored DB articles. Overflow articles remain coarse/compact.
            for item in &mut plan.featured {
                if let Ok((_, body)) = db::article_text(conn, item.id) {
                    let trimmed = body.trim();
                    if !trimmed.is_empty() {
                        item.sampled_body = Some(ai::sample_head_middle_tail_with_ratios(
                            trimmed,
                            engine_cfg.sampling.featured_max_chars,
                            engine_cfg.sampling.head_ratio_pct,
                            engine_cfg.sampling.middle_ratio_pct,
                            engine_cfg.sampling.tail_ratio_pct,
                        ));
                    }
                }
            }

            let profile_source = if plan.featured.is_empty() {
                plan.overflow.as_slice()
            } else {
                plan.featured.as_slice()
            };
            let (profile, focus_instruction) = resolve_effective_briefing_settings(
                &scope_label_for_read,
                profile_source,
                &engine_cfg,
                schedule_id_for_read,
                &opts_for_read,
            );

            // Local BM25 history_search over recent persisted briefings.
            let history_matches = if engine_cfg.history.enabled
                && engine_cfg.history.max_history_docs > 0
                && !profile_source.is_empty()
            {
                let hist_limit = engine_cfg.history.max_history_docs.clamp(1, 50) as i64;
                let past_briefings = match as_of_utc.as_deref() {
                    Some(until) => db::list_ai_briefings_before(conn, until, hist_limit),
                    None => db::list_ai_briefings(conn, hist_limit),
                }
                .unwrap_or_default();
                let history_docs: Vec<ai::HistoryDocument> = past_briefings
                    .into_iter()
                    .map(|b| ai::HistoryDocument {
                        id: b.id,
                        title: b.title,
                        created_at: b.created_at,
                        content: b.content,
                    })
                    .collect();
                if history_docs.is_empty() {
                    Vec::new()
                } else {
                    let mut query_text = String::new();
                    for item in profile_source.iter().take(12) {
                        query_text.push_str(&item.title);
                        query_text.push(' ');
                        query_text.push_str(&ai::sample_coarse_snippet(
                            &item.snippet,
                            engine_cfg.sampling.coarse_snippet_chars,
                        ));
                        query_text.push('\n');
                    }
                    ai::search_briefing_history(&query_text, &history_docs, &engine_cfg.history)
                }
            } else {
                Vec::new()
            };

            let resurface_highlights = if briefing_resurface_enabled(conn) {
                db::sample_resurface_highlights(conn, &now_rfc3339, 3)?
            } else {
                Vec::new()
            };
            Ok::<_, AppError>((
                resolve_for_ui(&app_db, conn, AiTaskKind::Briefing, bypass)?,
                plan,
                profile,
                focus_instruction,
                history_matches,
                resurface_highlights,
                engine_cfg.sampling,
                response_language(conn),
            ))
        })
        .await?;
    let total_articles = plan.featured.len() + plan.overflow.len();
    if total_articles == 0 {
        return Err(AppError::code("noArticles"));
    }

    let article_count = total_articles as i64;
    let (system, user) = build_briefing_prompts_with_focus(
        &req.scope_label,
        days,
        &plan,
        profile,
        &history_matches,
        &resurface_highlights,
        &sampling,
        lang,
        focus_instruction.as_deref(),
    );

    let http = state.http();
    let stamp = UsageStamp::new(&resolved);
    let cancel = req.cancel;
    let outcome = match ai::stream_chat_cancellable(
        &http,
        &resolved.cfg,
        &system,
        &user,
        &mut on_token,
        ai::CHAT_MAX_TOKENS,
        cancel.as_deref(),
    )
    .await
    {
        Ok(o) => {
            let cancelled = cancel.as_ref().is_some_and(|c| c.is_cancelled());
            let status = usage_status(o.completed, cancelled);
            stamp.record_pool(&state.db, o.usage, status).await;
            o
        }
        Err(e) => {
            stamp
                .record_pool(&state.db, ai::TokenUsage::default(), "error")
                .await;
            return Ok(BriefingOutcome::StreamError(e));
        }
    };

    if cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
        return Ok(BriefingOutcome::Cancelled);
    }
    if !outcome.completed {
        return Ok(BriefingOutcome::Incomplete);
    }
    if outcome.text.trim().is_empty() {
        return Ok(BriefingOutcome::Empty);
    }

    // 100% zero-news-loss post-processing safeguard: if the model omitted any
    // featured or overflow article, append a pure-Markdown roundup and stream
    // the suffix to the UI sink so live output matches persisted DB without
    // duplicated blank lines.
    let base_text = outcome.text.trim().to_string();
    let text_db =
        match ai::build_missing_articles_fallback(&base_text, &plan.featured, &plan.overflow, lang)
        {
            Some(suffix) => {
                let live_suffix = if outcome.text.ends_with("\n\n") {
                    suffix.strip_prefix("\n\n").unwrap_or(&suffix)
                } else if outcome.text.ends_with('\n') {
                    suffix.strip_prefix('\n').unwrap_or(&suffix)
                } else {
                    &suffix
                };
                let _ = on_token(live_suffix);
                format!("{base_text}{suffix}")
            }
            None => base_text,
        };

    let title = match req.scheduled_date.as_deref() {
        Some(date) => format!("{} · {days}d · {date}", req.scope_label),
        None => format!("{} · {days}d", req.scope_label),
    };
    let scope_label_db = req.scope_label;
    let cancel_db = cancel.clone();
    let schedule_id_db = req.schedule_id;
    let scheduled_date_db = req.scheduled_date;
    let saved = state
        .db
        .write(move |conn| {
            if cancel_db.as_ref().is_some_and(|c| c.is_cancelled()) {
                Ok(None)
            } else {
                Ok::<_, AppError>(Some(db::save_ai_briefing_with_schedule(
                    conn,
                    &title,
                    &scope_label_db,
                    days,
                    article_count,
                    &text_db,
                    schedule_id_db,
                    scheduled_date_db.as_deref(),
                )?))
            }
        })
        .await?;
    Ok(match saved {
        Some(briefing) => BriefingOutcome::Saved(briefing),
        None => BriefingOutcome::Cancelled,
    })
}

// ─────────────────────────── AI dedup & merge ───────────────────────────

/// Progress sink for [`run_dedup`].
#[derive(Clone)]
pub(crate) enum DedupSink {
    Desktop(Channel<DedupEvent>),
    Web,
}

/// AI routing & budget policy for [`run_dedup`].
#[derive(Clone, Copy)]
pub(crate) enum DedupAiPolicy {
    UiBudgeted { bypass_budget_once: bool },
}

pub(crate) struct DedupRequest {
    pub run_id: String,
    pub query: ArticleQuery,
    pub window_hours: Option<i64>,
    pub cancel: Arc<CancelSignal>,
    pub policy: DedupAiPolicy,
    pub sink: DedupSink,
}

/// Delegate desktop and LAN web deduplication to the shared hybrid pipeline in
/// [`crate::dedup_runner::run_dedup_job`] (Stage 0.5 calibrated vector +
/// lexical pre-clustering, batched cross-lingual Stage 1, and concurrent
/// Stage 2 synthesis).
pub(crate) async fn run_dedup(app: &AppHandle, req: DedupRequest) -> AppResult<()> {
    let DedupRequest {
        run_id,
        query,
        window_hours,
        cancel,
        policy,
        sink,
    } = req;
    let DedupAiPolicy::UiBudgeted { bypass_budget_once } = policy;
    let progress_sink = match sink {
        DedupSink::Desktop(ch) => crate::dedup_runner::DedupProgressSink::Desktop(ch),
        DedupSink::Web => crate::dedup_runner::DedupProgressSink::Web,
    };
    crate::dedup_runner::run_dedup_job(
        app.clone(),
        run_id,
        query,
        window_hours.unwrap_or(dedup::DEFAULT_WINDOW_HOURS),
        bypass_budget_once,
        cancel,
        progress_sink,
    )
    .await
}

// ─────────────────────────── AI translation ───────────────────────────

/// Budget & usage logging policy for [`run_translation`].
#[derive(Clone, Copy)]
pub(crate) enum TranslateBudgetPolicy {
    UiBudgeted { bypass_budget_once: bool },
    Bypassed,
}

pub(crate) struct TranslateRequest {
    pub article_id: i64,
    pub lang: Option<String>,
    pub engine: Option<String>,
    pub force: bool,
    /// When true (LAN web), return an existing cached full-article translation
    /// for the same target language without re-running the engine.
    pub use_cached_article: bool,
    /// When true (desktop), split standard articles into indexed blocks with
    /// per-batch SQLite checkpoints for bilingual rendering and resume.
    pub use_indexed_blocks: bool,
    pub budget: TranslateBudgetPolicy,
    pub on_event: Option<Channel<TranslateEvent>>,
}

pub(crate) enum TranslateOutcome {
    Cached {
        translated_html: String,
        translated_title: Option<String>,
        translated_lang: String,
        translated_blocks: Vec<TranslatedBlock>,
    },
    Completed {
        translated_html: String,
        translated_title: Option<String>,
        translated_lang: String,
        translated_blocks: Vec<TranslatedBlock>,
        /// `false` only when the article body or title changed while
        /// translation was in flight so the result was discarded.
        saved: bool,
    },
}

async fn check_translation_budget(
    app: &AppHandle,
    state: &AppState,
    policy: TranslateBudgetPolicy,
    backend: &mut translate::Backend,
    stamp: &mut Option<UsageStamp>,
) -> AppResult<()> {
    let TranslateBudgetPolicy::UiBudgeted { bypass_budget_once } = policy else {
        return Ok(());
    };
    let stamp_check = stamp.clone();
    let action = state
        .db
        .read(move |conn| translation_budget_action(conn, stamp_check.as_ref(), bypass_budget_once))
        .await;
    if let Some((used, limit)) = apply_translation_budget_action(action, backend, stamp, Some(app))
    {
        emit_budget_status(app, &blocked_budget_status(used, limit));
        return Err(AppError::coded_detail(
            "aiBudgetExceeded",
            format_ai_budget_detail(used, limit),
        ));
    }
    Ok(())
}

struct TranslationCallContext<'a> {
    app: &'a AppHandle,
    state: &'a AppState,
    http: &'a reqwest::Client,
    budget: TranslateBudgetPolicy,
    target: &'a str,
}

async fn record_translation_batch_outcome<T>(
    db: &db::DbPool,
    batch_stamp: Option<UsageStamp>,
    res: AppResult<(T, Option<ai::TokenUsage>)>,
) -> AppResult<T> {
    let (value, usage) = match res {
        Ok(v) => v,
        Err(e) => {
            if let Some(s) = &batch_stamp {
                s.record_pool(db, ai::TokenUsage::default(), "error").await;
            }
            return Err(e);
        }
    };
    if let (Some(s), Some(u)) = (&batch_stamp, usage) {
        s.record_pool(db, u, "ok").await;
    }
    Ok(value)
}

async fn translate_html_batch_budgeted(
    ctx: &TranslationCallContext<'_>,
    backend: &mut translate::Backend,
    stamp: &mut Option<UsageStamp>,
    system: &str,
    batch: &str,
) -> AppResult<String> {
    check_translation_budget(ctx.app, ctx.state, ctx.budget, backend, stamp).await?;
    let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
    let res = backend
        .translate_batch_usage(ctx.http, system, batch, ctx.target)
        .await;
    record_translation_batch_outcome(&ctx.state.db, batch_stamp, res).await
}

async fn translate_block_batch_budgeted(
    ctx: &TranslationCallContext<'_>,
    backend: &mut translate::Backend,
    stamp: &mut Option<UsageStamp>,
    system: &str,
    batch: &translate::BlockBatch,
) -> AppResult<translate::BlockBatchTranslation> {
    check_translation_budget(ctx.app, ctx.state, ctx.budget, backend, stamp).await?;
    let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
    let res = backend
        .translate_block_batch_usage(ctx.http, system, batch, ctx.target)
        .await;
    record_translation_batch_outcome(&ctx.state.db, batch_stamp, res).await
}

async fn persist_translation_blocks_checkpoint(
    state: &AppState,
    article_id: i64,
    target: &str,
    source_hash: &str,
    blocks: &[TranslatedBlock],
) -> AppResult<()> {
    let target_cp = target.to_string();
    let hash_cp = source_hash.to_string();
    let blocks_cp = blocks.to_vec();
    state
        .db
        .write(move |conn| {
            db::upsert_translation_blocks(conn, article_id, &target_cp, &hash_cp, &blocks_cp)
        })
        .await
}

fn is_translation_cancelled(cancel: &Option<Arc<CancelSignal>>) -> bool {
    cancel.as_ref().is_some_and(|sig| sig.is_cancelled())
}

fn emit_translation_cancelled(
    on_event: &Option<Channel<TranslateEvent>>,
    done: usize,
    total: usize,
) {
    if let Some(ch) = on_event {
        let _ = ch.send(TranslateEvent::Cancelled { done, total });
    }
}

// A run can start holding an already-cancelled signal: `register_translation_run`
// cancels the previous same-article run, and a Resume reuses that signal. So a
// cancel seen before the first batch is stale — run the first batch so the next
// per-batch check is a real stop point instead of a dead-end Resume.
fn cancelled_between_batches(cancel: &Option<Arc<CancelSignal>>, batch_index: usize) -> bool {
    batch_index > 0 && is_translation_cancelled(cancel)
}

pub(crate) async fn run_translation(
    app: &AppHandle,
    req: TranslateRequest,
) -> AppResult<TranslateOutcome> {
    run_translation_with_cancel(app, req, None).await
}

pub(crate) async fn run_translation_with_cancel(
    app: &AppHandle,
    req: TranslateRequest,
    cancel: Option<Arc<CancelSignal>>,
) -> AppResult<TranslateOutcome> {
    let state = app.state::<AppState>();
    let TranslateRequest {
        article_id,
        lang,
        engine,
        force,
        use_cached_article,
        use_indexed_blocks,
        budget,
        on_event,
    } = req;

    enum PrepResult {
        Cached {
            translated_html: String,
            translated_title: Option<String>,
            translated_lang: String,
            translated_blocks: Vec<TranslatedBlock>,
        },
        Ready {
            source_html: String,
            article_title: String,
            sel: translate::Selection,
            stamp: Option<UsageStamp>,
            target: String,
            engine_name: String,
        },
    }

    let app_db = app.clone();
    let prep = state
        .db
        .read(move |conn| -> AppResult<PrepResult> {
            let detail = db::get_article(conn, article_id)?;
            let target = lang
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| translate_target_lang(conn));
            if use_cached_article {
                if let (Some(th), Some(tl)) = (
                    detail
                        .translated_html
                        .as_ref()
                        .filter(|s| !s.trim().is_empty()),
                    detail.translated_lang.as_deref(),
                ) {
                    if tl == target {
                        return Ok(PrepResult::Cached {
                            translated_html: th.clone(),
                            translated_title: detail.translated_title,
                            translated_lang: tl.to_string(),
                            translated_blocks: detail.translated_blocks,
                        });
                    }
                }
            }
            // Translate the richest body available: the extracted full text
            // when the user has run extraction, otherwise the feed's own HTML.
            let source_html = detail
                .extracted_html
                .filter(|s| !s.trim().is_empty())
                .or(detail.content_html)
                .unwrap_or_default();
            let engine_str = engine
                .filter(|s| !s.trim().is_empty())
                .or_else(|| db::get_setting(conn, "translate_engine").ok().flatten())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "llm".to_string());
            let (sel, stamp) = match budget {
                TranslateBudgetPolicy::UiBudgeted { bypass_budget_once } => {
                    build_translate_selection_for_ui(
                        &app_db,
                        conn,
                        &engine_str,
                        bypass_budget_once,
                    )?
                }
                TranslateBudgetPolicy::Bypassed => {
                    (build_translate_selection(conn, &engine_str)?, None)
                }
            };
            Ok(PrepResult::Ready {
                source_html,
                article_title: detail.title,
                sel,
                stamp,
                target,
                engine_name: engine_str,
            })
        })
        .await?;

    let (source_html, article_title, sel, mut stamp, target, engine_name) = match prep {
        PrepResult::Cached {
            translated_html,
            translated_title,
            translated_lang,
            translated_blocks,
        } => {
            return Ok(TranslateOutcome::Cached {
                translated_html,
                translated_title,
                translated_lang,
                translated_blocks,
            });
        }
        PrepResult::Ready {
            source_html,
            article_title,
            sel,
            stamp,
            target,
            engine_name,
        } => (source_html, article_title, sel, stamp, target, engine_name),
    };

    if source_html.trim().is_empty() {
        return Err(AppError::code("noArticleBody"));
    }

    let source_hash = translate::source_content_hash(&source_html);
    if use_indexed_blocks && force {
        let target_clear = target.clone();
        state
            .db
            .write(move |conn| db::clear_translation_blocks(conn, article_id, &target_clear))
            .await?;
    }
    let cached_blocks: HashMap<String, String> = if !use_indexed_blocks || force {
        HashMap::new()
    } else {
        let target_load = target.clone();
        let hash_load = source_hash.clone();
        state
            .db
            .read(move |conn| {
                db::get_translation_blocks(conn, article_id, &target_load, Some(&hash_load))
            })
            .await?
            .into_iter()
            .map(|b| (b.key, b.html))
            .collect()
    };

    let http = state.http();
    // Resolve the chosen engine into its backend before the loop, so a bad
    // engine choice surfaces before any progress is reported.
    let mut backend = translate::ready(sel)?;

    let is_card = translate::is_tweet_card(&source_html);
    let card_batches = if is_card {
        translate::tweet_body_batches(&source_html)
    } else {
        Vec::new()
    };
    let indexed_batches = if is_card || !use_indexed_blocks {
        Vec::new()
    } else {
        translate::chunk_indexed_blocks(&source_html, translate::chunk_budget(&engine_name))
    };
    let legacy_batches = if !is_card && indexed_batches.is_empty() {
        translate::chunk_blocks(&source_html, translate::chunk_budget(&engine_name))
    } else {
        Vec::new()
    };
    let total = if is_card {
        card_batches.len()
    } else if !indexed_batches.is_empty() {
        indexed_batches.len()
    } else {
        legacy_batches.len()
    };
    if let Some(ch) = &on_event {
        let _ = ch.send(TranslateEvent::Start { total });
    }

    let target_name = translate::language_name(&target);
    let system = translate::translate_system_prompt(target_name);
    let block_system = translate::translate_blocks_system_prompt(target_name);

    // Translate the title alongside the body via a one-line `<h1>` fragment.
    // Skipped for tweet cards; a failed title request never sinks the body.
    // A run cancelled before it starts skips the title so no budget is spent.
    let pre_title_cancel = is_translation_cancelled(&cancel);
    let translated_title = if is_card || article_title.trim().is_empty() || pre_title_cancel {
        None
    } else {
        check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
        let title_source = format!("<h1>{}</h1>", escape_preview_text(article_title.trim()));
        let title_stamp = stamp.as_ref().map(UsageStamp::restart);
        match backend
            .translate_batch_usage(&http, &system, &title_source, &target)
            .await
        {
            Ok((raw, usage)) => {
                if let (Some(s), Some(u)) = (&title_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
                let clean = sanitize::sanitize(raw.trim(), None);
                let text = text_for_selector(&clean, "h1");
                (!text.trim().is_empty()).then_some(text)
            }
            Err(e) => {
                if let Some(s) = &title_stamp {
                    s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                        .await;
                }
                log::warn!("article title translation skipped: {e}");
                None
            }
        }
    };
    if let (Some(ch), Some(title)) = (&on_event, &translated_title) {
        let _ = ch.send(TranslateEvent::Title {
            title: title.clone(),
        });
    }

    let mut all_blocks: Vec<TranslatedBlock> = Vec::new();
    let mut block_map: HashMap<String, String> = HashMap::new();
    let mut full = String::new();
    let mut bodies: Vec<String> = Vec::new();

    let call_ctx = TranslationCallContext {
        app,
        state: &state,
        http: &http,
        budget,
        target: &target,
    };

    if is_card {
        for (i, batch) in card_batches.iter().enumerate() {
            if cancelled_between_batches(&cancel, i) {
                emit_translation_cancelled(&on_event, i, total);
                return Ok(TranslateOutcome::Completed {
                    translated_html: String::new(),
                    translated_title,
                    translated_lang: target,
                    translated_blocks: all_blocks,
                    saved: false,
                });
            }
            let key = format!("t{i}");
            let clean = if let Some(cached) = cached_blocks.get(&key) {
                cached.clone()
            } else {
                let raw = translate_html_batch_budgeted(
                    &call_ctx,
                    &mut backend,
                    &mut stamp,
                    &system,
                    batch,
                )
                .await?;
                let sanitized = sanitize::sanitize_parser(raw.trim(), None);
                if use_indexed_blocks {
                    let checkpoint = [TranslatedBlock {
                        key: key.clone(),
                        html: sanitized.clone(),
                    }];
                    persist_translation_blocks_checkpoint(
                        &state,
                        article_id,
                        &target,
                        &source_hash,
                        &checkpoint,
                    )
                    .await?;
                }
                sanitized
            };
            bodies.push(clean.clone());
            let pair = TranslatedBlock {
                key: key.clone(),
                html: clean,
            };
            block_map.insert(key, pair.html.clone());
            all_blocks.push(pair.clone());
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: String::new(),
                    done: i + 1,
                    blocks: vec![pair],
                });
            }
        }
    } else if !indexed_batches.is_empty() {
        for (i, batch) in indexed_batches.iter().enumerate() {
            if cancelled_between_batches(&cancel, i) {
                emit_translation_cancelled(&on_event, i, total);
                return Ok(TranslateOutcome::Completed {
                    translated_html: String::new(),
                    translated_title,
                    translated_lang: target,
                    translated_blocks: all_blocks,
                    saved: false,
                });
            }
            let all_cached = batch
                .blocks
                .iter()
                .all(|b| cached_blocks.contains_key(&b.key));
            let batch_pairs: Vec<TranslatedBlock> = if all_cached {
                batch
                    .blocks
                    .iter()
                    .map(|b| TranslatedBlock {
                        key: b.key.clone(),
                        html: cached_blocks.get(&b.key).cloned().unwrap_or_default(),
                    })
                    .collect()
            } else {
                let result = translate_block_batch_budgeted(
                    &call_ctx,
                    &mut backend,
                    &mut stamp,
                    &block_system,
                    batch,
                )
                .await?;
                let pairs: Vec<TranslatedBlock> = match result {
                    translate::BlockBatchTranslation::Aligned(raw_pairs) => raw_pairs
                        .into_iter()
                        .map(|(key, raw_html)| TranslatedBlock {
                            key,
                            html: sanitize::sanitize(raw_html.trim(), None),
                        })
                        .collect(),
                    translate::BlockBatchTranslation::Fallback(raw_batch) => {
                        log::warn!(
                            "ai_translate: block marker mismatch on article {article_id} batch {i}; falling back to batch-level rendering"
                        );
                        let clean_batch = sanitize::sanitize(raw_batch.trim(), None);
                        let last_idx = batch.blocks.len().saturating_sub(1);
                        batch
                            .blocks
                            .iter()
                            .enumerate()
                            .map(|(idx, b)| TranslatedBlock {
                                key: b.key.clone(),
                                html: if idx == last_idx {
                                    clean_batch.clone()
                                } else {
                                    String::new()
                                },
                            })
                            .collect()
                    }
                };
                persist_translation_blocks_checkpoint(
                    &state,
                    article_id,
                    &target,
                    &source_hash,
                    &pairs,
                )
                .await?;
                pairs
            };

            let mut batch_html = String::new();
            for pair in &batch_pairs {
                if !pair.html.is_empty() {
                    batch_html.push_str(&pair.html);
                    batch_html.push('\n');
                }
                block_map.insert(pair.key.clone(), pair.html.clone());
                all_blocks.push(pair.clone());
            }
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: batch_html,
                    done: i + 1,
                    blocks: batch_pairs,
                });
            }
        }
    } else {
        for (i, batch) in legacy_batches.iter().enumerate() {
            if cancelled_between_batches(&cancel, i) {
                emit_translation_cancelled(&on_event, i, total);
                return Ok(TranslateOutcome::Completed {
                    translated_html: String::new(),
                    translated_title,
                    translated_lang: target,
                    translated_blocks: all_blocks,
                    saved: false,
                });
            }
            let raw =
                translate_html_batch_budgeted(&call_ctx, &mut backend, &mut stamp, &system, batch)
                    .await?;
            let clean = sanitize::sanitize(raw.trim(), None);
            full.push_str(&clean);
            full.push('\n');
            if let Some(ch) = &on_event {
                let _ = ch.send(TranslateEvent::Batch {
                    html: clean,
                    done: i + 1,
                    blocks: Vec::new(),
                });
            }
        }
    }

    let final_html = if is_card {
        translate::splice_tweet_bodies(&source_html, &bodies)
    } else if !indexed_batches.is_empty() {
        translate::splice_translated_blocks(&source_html, &block_map)
    } else {
        full.trim().to_string()
    };

    let saved = if !final_html.is_empty() {
        let final_html_db = final_html.clone();
        let target_db = target.clone();
        let translated_title_db = translated_title.clone();
        let saved = state
            .db
            .write(move |conn| {
                // Verify neither the original source text nor the title changed
                // while translation was in flight.
                let (current_source, current_title) = match db::get_article(conn, article_id) {
                    Ok(d) => (
                        d.extracted_html
                            .filter(|s| !s.trim().is_empty())
                            .or(d.content_html)
                            .unwrap_or_default(),
                        d.title,
                    ),
                    Err(_) => (String::new(), String::new()),
                };
                if current_source == source_html && current_title == article_title {
                    db::set_translation(
                        conn,
                        article_id,
                        &final_html_db,
                        &target_db,
                        translated_title_db.as_deref(),
                    )?;
                    Ok::<bool, AppError>(true)
                } else {
                    Ok(false)
                }
            })
            .await?;
        if let Some(ch) = &on_event {
            if saved {
                let _ = ch.send(TranslateEvent::Done {
                    html: final_html.clone(),
                    blocks: all_blocks.clone(),
                });
            } else {
                log::info!(
                    "ai_translate: original text or title for article {article_id} changed in background; discarding stale translation"
                );
                let _ = ch.send(TranslateEvent::Discarded);
            }
        }
        saved
    } else {
        if let Some(ch) = &on_event {
            let _ = ch.send(TranslateEvent::Done {
                html: final_html.clone(),
                blocks: all_blocks.clone(),
            });
        }
        true
    };

    Ok(TranslateOutcome::Completed {
        translated_html: final_html,
        translated_title,
        translated_lang: target,
        translated_blocks: all_blocks,
        saved,
    })
}

// ─────────────────────────── article AI info card ───────────────────────────

/// Load the article metadata and extracted/plain text needed for Article AI
/// Info Card generation.
pub(crate) fn load_article_info_card_input(
    conn: &rusqlite::Connection,
    article_id: i64,
) -> AppResult<ai::ArticleInfoCardInput> {
    let detail = db::get_article(conn, article_id)?;
    let (_, body) = db::article_text(conn, article_id)?;
    Ok(ai::ArticleInfoCardInput {
        title: detail.title,
        body,
        source_url: detail.url.unwrap_or_default(),
        feed_title: Some(detail.feed_title).filter(|s| !s.trim().is_empty()),
        author: detail.author.filter(|s| !s.trim().is_empty()),
        source_type: Some(detail.source_type).filter(|s| !s.trim().is_empty()),
        published_at: detail.published_at.filter(|s| !s.trim().is_empty()),
    })
}

/// Resolve the target language for an Article AI Info Card: explicit override
/// first, then the user's persisted UI `language` setting.
pub(crate) fn resolve_info_card_language(
    conn: &rusqlite::Connection,
    target_lang: Option<&str>,
) -> Option<String> {
    if let Some(explicit) = target_lang.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(explicit.to_string());
    }
    db::get_setting(conn, "language")
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn ensure_info_card_input_non_empty(input: &ai::ArticleInfoCardInput) -> AppResult<()> {
    if input.title.trim().is_empty() && input.body.trim().is_empty() {
        return Err(AppError::code("noArticleBody"));
    }
    Ok(())
}

/// Load article context by `article_id` and generate a structured
/// [`ai::ArticleInfoCardData`] payload using Papr's existing AI routing and
/// usage-ledger infrastructure.
pub(crate) async fn generate_article_info_card_for_article(
    app: &AppHandle,
    article_id: i64,
    target_lang: Option<String>,
    bypass_budget_once: bool,
    cancel: Option<Arc<CancelSignal>>,
) -> AppResult<ai::ArticleInfoCardData> {
    let state = app.state::<AppState>();
    let app_db = app.clone();
    let (resolved, input, effective_lang) = state
        .db
        .read(move |conn| {
            let input = load_article_info_card_input(conn, article_id)?;
            ensure_info_card_input_non_empty(&input)?;
            let lang = resolve_info_card_language(conn, target_lang.as_deref());
            let resolved = resolve_for_ui(&app_db, conn, AiTaskKind::Summary, bypass_budget_once)?;
            Ok::<_, AppError>((resolved, input, lang))
        })
        .await?;

    let http = state.http();
    let stamp = UsageStamp::new(&resolved);
    let (system, user) = ai::build_article_info_card_prompt(&input, effective_lang.as_deref());
    let outcome = match ai::complete_chat_cancellable(
        &http,
        &resolved.cfg,
        &system,
        &user,
        ai::ARTICLE_INFO_CARD_MAX_TOKENS,
        cancel.as_deref(),
    )
    .await
    {
        Ok(o) => o,
        Err(e) => {
            let status = if cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
                "cancelled"
            } else {
                "error"
            };
            stamp
                .record_pool(&state.db, ai::TokenUsage::default(), status)
                .await;
            return Err(e);
        }
    };

    let cancelled = cancel.as_ref().is_some_and(|c| c.is_cancelled());
    if cancelled || !outcome.completed {
        let status = usage_status(outcome.completed, cancelled);
        stamp.record_pool(&state.db, outcome.usage, status).await;
        return Err(AppError::other(
            "article info card generation was interrupted",
        ));
    }

    let fallback_meta = input.fallback_top_meta();
    match ai::parse_article_info_card_response(
        &outcome.text,
        &input.title,
        &input.source_url,
        Some(&fallback_meta),
    ) {
        Ok(card) => {
            stamp.record_pool(&state.db, outcome.usage, "ok").await;
            Ok(card)
        }
        Err(e) => {
            stamp.record_pool(&state.db, outcome.usage, "error").await;
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_run_guard_releases_flag_on_drop() {
        let running = Arc::new(AtomicBool::new(true));
        {
            let _guard = DedupRunGuard(Arc::clone(&running));
            assert!(running.load(Ordering::Acquire));
        }
        assert!(!running.load(Ordering::Acquire));
    }

    #[test]
    fn dedup_scope_kind_maps_all_variants() {
        assert_eq!(dedup_scope_kind(&ArticleQuery::All), ("all", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Unread), ("unread", None));
        assert_eq!(dedup_scope_kind(&ArticleQuery::Feed(3)), ("feed", Some(3)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Folder(7)),
            ("folder", Some(7))
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::Tag(9)), ("tag", Some(9)));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::Topic(11)),
            ("topic", Some(11))
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::Starred), ("starred", None));
        assert_eq!(
            dedup_scope_kind(&ArticleQuery::ReadLater),
            ("readLater", None)
        );
        assert_eq!(dedup_scope_kind(&ArticleQuery::AiDedup), ("aiDedup", None));
    }

    #[test]
    fn response_language_matches_ui_setting() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in English."
        );
        db::set_setting(&conn, "language", "zh").unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in Simplified Chinese."
        );
        db::set_setting(&conn, "language", "ja").unwrap();
        assert_eq!(
            response_language(&conn),
            "\n\nAlways write your response in Japanese."
        );
    }

    #[test]
    fn briefing_prompts_skip_resurface_when_no_highlights() {
        let articles = [crate::models::ToolArticleHit {
            id: 42,
            feed_id: 1,
            title: "Rust 2026".into(),
            feed_title: "Systems".into(),
            author: None,
            published_at: Some("2026-12-22T08:00:00Z".into()),
            is_read: false,
            is_starred: false,
            url: Some("https://example.com/rust".into()),
            snippet: "Summary snippet".into(),
        }];
        let cfg = ai::BriefingEngineConfig::default();
        let inputs: Vec<ai::BriefingArticleInput> = articles
            .iter()
            .map(|a| tool_hit_to_briefing_input(a, None))
            .collect();
        let plan = ai::partition_briefing_articles(inputs, &cfg.quota);
        let profile = ai::resolve_processing_profile("All", &plan.featured, &cfg);
        let (system, user) = build_briefing_prompts_with_context(
            "All",
            1,
            &plan,
            profile,
            &[],
            &[],
            &cfg.sampling,
            "",
        );
        assert!(!system.contains("Old Knowledge Resurface"));
        assert!(!user.contains("papr://highlight/"));
    }

    #[test]
    fn briefing_prompts_include_and_cap_resurface_highlights_at_three() {
        let articles = [crate::models::ToolArticleHit {
            id: 42,
            feed_id: 1,
            title: "Rust 2026".into(),
            feed_title: "Systems".into(),
            author: None,
            published_at: Some("2026-12-22T08:00:00Z".into()),
            is_read: false,
            is_starred: false,
            url: Some("https://example.com/rust".into()),
            snippet: "Summary snippet".into(),
        }];
        let make_hl = |id: i64| HighlightWithArticle {
            highlight: crate::models::Highlight {
                id,
                article_id: 100 + id,
                quote: format!("Saved quote #{id}"),
                prefix: String::new(),
                suffix: String::new(),
                text_offset: 0,
                color: "yellow".into(),
                note: format!("Note #{id}"),
                created_at: "2026-12-01T00:00:00Z".into(),
                stability: None,
                difficulty: None,
                reps: Some(0),
                lapses: Some(0),
                state: Some("new".into()),
                last_reviewed_at: None,
                due_at: None,
                review_suspended: Some(false),
            },
            article_title: format!("Article #{id}"),
            article_url: Some(format!("https://example.com/{id}")),
            feed_id: 1,
            feed_title: "Archive".into(),
            published_at: None,
        };
        let highlights = vec![make_hl(1), make_hl(2), make_hl(3), make_hl(4)];
        let cfg = ai::BriefingEngineConfig::default();
        let inputs: Vec<ai::BriefingArticleInput> = articles
            .iter()
            .map(|a| tool_hit_to_briefing_input(a, None))
            .collect();
        let plan = ai::partition_briefing_articles(inputs, &cfg.quota);
        let profile = ai::resolve_processing_profile("All", &plan.featured, &cfg);

        let (system, user) = build_briefing_prompts_with_context(
            "All",
            1,
            &plan,
            profile,
            &[],
            &highlights,
            &cfg.sampling,
            "",
        );
        assert!(system.contains("## Old Knowledge Resurface"));
        assert!(system.contains("papr://highlight/<article_id>/<highlight_id>"));
        assert!(user.contains("[article_id=101 highlight_id=1]"));
        assert!(user.contains("[article_id=102 highlight_id=2]"));
        assert!(user.contains("[article_id=103 highlight_id=3]"));
        assert!(!user.contains("[article_id=104 highlight_id=4]"));

        let (zh_system, _) = build_briefing_prompts_with_context(
            "All",
            1,
            &plan,
            profile,
            &[],
            &highlights,
            &cfg.sampling,
            "\n\nAlways write your response in Simplified Chinese.",
        );
        assert!(zh_system.contains("## 旧知重现"));
        assert!(!zh_system.contains("## Old Knowledge Resurface"));

        let (ja_system, _) = build_briefing_prompts_with_context(
            "All",
            1,
            &plan,
            profile,
            &[],
            &highlights,
            &cfg.sampling,
            "\n\nAlways write your response in Japanese.",
        );
        assert!(ja_system.contains("## 過去の記憶"));
        assert!(!ja_system.contains("## Old Knowledge Resurface"));
    }

    #[test]
    fn briefing_resurface_setting_defaults_true_and_respects_false() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        assert!(briefing_resurface_enabled(&conn));
        db::set_setting(&conn, BRIEFING_RESURFACE_SETTING, "false").unwrap();
        assert!(!briefing_resurface_enabled(&conn));
        db::set_setting(&conn, BRIEFING_RESURFACE_SETTING, "true").unwrap();
        assert!(briefing_resurface_enabled(&conn));
    }

    #[test]
    fn briefing_engine_config_loads_defaults_shorthand_and_partial_json() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let default_cfg = load_briefing_engine_config(&conn);
        assert_eq!(default_cfg.default_profile, ai::ProcessingProfile::Default);

        db::set_setting(&conn, BRIEFING_PROFILE_SETTING, "news_flash").unwrap();
        let shorthand_cfg = load_briefing_engine_config(&conn);
        assert_eq!(
            shorthand_cfg.default_profile,
            ai::ProcessingProfile::NewsFlash
        );

        db::set_setting(
            &conn,
            BRIEFING_ENGINE_CONFIG_SETTING,
            r#"{"defaultProfile":"finance_brief","quota":{"maxFeaturedPerFeed":4}}"#,
        )
        .unwrap();
        let json_cfg = load_briefing_engine_config(&conn);
        assert_eq!(
            json_cfg.default_profile,
            ai::ProcessingProfile::FinanceBrief
        );
        assert_eq!(json_cfg.quota.max_featured_per_feed, 4);
        assert_eq!(json_cfg.quota.max_total_featured, 24);

        // Explicit `{"defaultProfile":"default"}` must NOT be overridden by a
        // stale `briefing_profile` shorthand key.
        db::set_setting(&conn, BRIEFING_PROFILE_SETTING, "finance_brief").unwrap();
        db::set_setting(
            &conn,
            BRIEFING_ENGINE_CONFIG_SETTING,
            r#"{"defaultProfile":"default"}"#,
        )
        .unwrap();
        let explicit_default = load_briefing_engine_config(&conn);
        assert_eq!(
            explicit_default.default_profile,
            ai::ProcessingProfile::Default
        );

        // When `defaultProfile` is omitted from JSON, shorthand still applies.
        db::set_setting(
            &conn,
            BRIEFING_ENGINE_CONFIG_SETTING,
            r#"{"quota":{"maxFeaturedPerFeed":3}}"#,
        )
        .unwrap();
        let shorthand_fallback = load_briefing_engine_config(&conn);
        assert_eq!(
            shorthand_fallback.default_profile,
            ai::ProcessingProfile::FinanceBrief
        );
    }

    #[test]
    fn briefing_prompt_cache_static_prefix_is_identical_across_dynamic_runs() {
        let sampling = ai::SamplingConfig::default();
        let plan_day1 = ai::BriefingQuotaPlan {
            featured: vec![ai::BriefingArticleInput {
                id: 10,
                feed_id: 1,
                feed_title: "Systems".into(),
                folder_name: Some("Tech".into()),
                title: "Rust 2026 Release".into(),
                published_at: Some("2026-12-24T08:00:00Z".into()),
                url: None,
                snippet: "Compiler speedups".into(),
                sampled_body: None,
            }],
            overflow: vec![],
        };
        let plan_day2 = ai::BriefingQuotaPlan {
            featured: vec![ai::BriefingArticleInput {
                id: 99,
                feed_id: 2,
                feed_title: "Kernel".into(),
                folder_name: Some("Systems".into()),
                title: "Linux 7.0 Scheduler".into(),
                published_at: Some("2026-12-25T19:30:00Z".into()),
                url: None,
                snippet: "Scheduler benchmarks".into(),
                sampled_body: None,
            }],
            overflow: vec![],
        };
        let lang = "\n\nAlways write your response in Simplified Chinese.";

        let (sys1, user1) = build_briefing_prompts_with_context(
            "Tech",
            1,
            &plan_day1,
            ai::ProcessingProfile::TechDeepDive,
            &[],
            &[],
            &sampling,
            lang,
        );
        let (sys2, user2) = build_briefing_prompts_with_context(
            "All Unread",
            7,
            &plan_day2,
            ai::ProcessingProfile::TechDeepDive,
            &[],
            &[],
            &sampling,
            lang,
        );

        // System prompt must be byte-for-byte identical for Prompt Cache prefix hits.
        assert_eq!(sys1, sys2);
        assert!(sys1.contains("Profile: Tech Deep Dive"));
        // Dynamic scope, timestamps, and articles live strictly in the user message.
        assert_ne!(user1, user2);
        assert!(user1.contains("Scope: Tech (last 1 day(s), 1 articles)"));
        assert!(user2.contains("Scope: All Unread (last 7 day(s), 1 articles)"));
    }

    #[test]
    fn briefing_prompts_include_overflow_and_history_context_without_dropping() {
        let sampling = ai::SamplingConfig::default();
        let plan = ai::BriefingQuotaPlan {
            featured: vec![ai::BriefingArticleInput {
                id: 1,
                feed_id: 1,
                feed_title: "FeedA".into(),
                folder_name: Some("Finance".into()),
                title: "Central Bank Decision".into(),
                published_at: Some("2026-12-25T08:00:00Z".into()),
                url: None,
                snippet: "Rate held steady".into(),
                sampled_body: Some(
                    "Opening context\n[...]\nCore rate analysis\n[...]\nClosing guidance".into(),
                ),
            }],
            overflow: vec![ai::BriefingArticleInput {
                id: 2,
                feed_id: 1,
                feed_title: "FeedA".into(),
                folder_name: Some("Finance".into()),
                title: "Secondary Market Note".into(),
                published_at: Some("2026-12-25T07:00:00Z".into()),
                url: None,
                snippet: "Compact overflow item".into(),
                sampled_body: None,
            }],
        };
        let history = vec![ai::HistoryMatch {
            id: 50,
            title: "Finance · 2026-12-20".into(),
            created_at: "2026-12-20 08:00:00".into(),
            score: 3.4,
            excerpt: "Prior meeting signaled patience on rates.".into(),
            matched_terms: vec!["rate".into()],
        }];

        let (sys, user) = build_briefing_prompts_with_context(
            "Finance",
            1,
            &plan,
            ai::ProcessingProfile::FinanceBrief,
            &history,
            &[],
            &sampling,
            "\n\nAlways write your response in Simplified Chinese.",
        );

        assert!(sys.contains("Profile: Finance Brief"));
        assert!(sys.contains("### 更多新闻 / 补充速览"));
        assert!(!sys.contains("<details>"));
        assert!(sys.contains("historical briefing context"));
        assert!(user.contains("### Featured Articles"));
        assert!(user.contains("### Additional / Overflow Articles"));
        assert!(user.contains("[id=1]"));
        assert!(user.contains("[id=2]"));
        assert!(user.contains("前情回顾 / 历史脉络"));
        assert!(user.contains("Prior meeting signaled patience on rates."));
    }

    #[test]
    fn briefing_prompts_preserve_pre_sampled_body_without_resampling() {
        let sampling = ai::SamplingConfig {
            featured_max_chars: 40,
            ..ai::SamplingConfig::default()
        };
        let pre_sampled = "PRE-SAMPLED-LONG-BODY-MARKER-KEEP-INTACT-OVER-FORTY-CHARACTERS";
        let plan = ai::BriefingQuotaPlan {
            featured: vec![ai::BriefingArticleInput {
                id: 7,
                feed_id: 1,
                feed_title: "FeedA".into(),
                folder_name: None,
                title: "Pre-sampled".into(),
                published_at: None,
                url: None,
                snippet: "short snippet".into(),
                sampled_body: Some(pre_sampled.into()),
            }],
            overflow: vec![],
        };
        let (_, user) = build_briefing_prompts_with_context(
            "All",
            1,
            &plan,
            ai::ProcessingProfile::Default,
            &[],
            &[],
            &sampling,
            "",
        );
        assert!(user.contains(pre_sampled));
    }

    #[test]
    fn info_card_language_prefers_explicit_override_then_ui_setting() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        assert_eq!(resolve_info_card_language(&conn, None), None);
        assert_eq!(
            resolve_info_card_language(&conn, Some(" ja ")),
            Some("ja".to_string())
        );

        db::set_setting(&conn, "language", "zh").unwrap();
        assert_eq!(
            resolve_info_card_language(&conn, None),
            Some("zh".to_string())
        );
        assert_eq!(
            resolve_info_card_language(&conn, Some("en")),
            Some("en".to_string())
        );
    }

    #[test]
    fn load_article_info_card_input_reads_article_metadata_and_body() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds (id, title, feed_url, site_url, source_type) VALUES (1, 'Systems Log', 'https://example.com/feed.xml', 'https://example.com', 'rss')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles (id, feed_id, guid, title, author, url, body_text, published_at) \
             VALUES (10, 1, 'guid-10', 'Zero-Copy Parsing', 'Ada', 'https://example.com/zero-copy', 'Body paragraph with exact numbers: 42ms.', '2026-12-24T10:00:00Z')",
            [],
        )
        .unwrap();

        let input = load_article_info_card_input(&conn, 10).unwrap();
        assert_eq!(input.title, "Zero-Copy Parsing");
        assert_eq!(input.body, "Body paragraph with exact numbers: 42ms.");
        assert_eq!(input.source_url, "https://example.com/zero-copy");
        assert_eq!(input.feed_title.as_deref(), Some("Systems Log"));
        assert_eq!(input.author.as_deref(), Some("Ada"));
        assert_eq!(input.source_type.as_deref(), Some("rss"));
        assert_eq!(input.published_at.as_deref(), Some("2026-12-24T10:00:00Z"));
    }

    #[test]
    fn ensure_info_card_input_non_empty_returns_no_article_body_code() {
        let empty = ai::ArticleInfoCardInput {
            title: "   ".into(),
            body: "\n\t ".into(),
            source_url: String::new(),
            feed_title: None,
            author: None,
            source_type: None,
            published_at: None,
        };
        let err = ensure_info_card_input_non_empty(&empty).unwrap_err();
        assert_eq!(err.code_str(), "noArticleBody");

        let titled = ai::ArticleInfoCardInput {
            title: "Has Title".into(),
            ..empty
        };
        assert!(ensure_info_card_input_non_empty(&titled).is_ok());
    }

    fn seed_ai_config(conn: &rusqlite::Connection) {
        db::set_setting(conn, "ai_provider", "openai").unwrap();
        db::set_setting(conn, "ai_api_key", "sk-test-key").unwrap();
        db::set_setting(conn, "ai_model", "gpt-4o-mini").unwrap();
    }

    fn seed_summary_article(
        conn: &rusqlite::Connection,
        id: i64,
        title: &str,
        body: &str,
        cached_summary: Option<&str>,
    ) {
        conn.execute(
            "INSERT OR IGNORE INTO feeds (id, title, feed_url, site_url, source_type) \
             VALUES (1, 'Test Feed', 'https://example.com/feed.xml', 'https://example.com', 'rss')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles (id, feed_id, guid, title, body_text, ai_summary) \
             VALUES (?1, 1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, format!("guid-{id}"), title, body, cached_summary],
        )
        .unwrap();
    }

    #[test]
    fn prepare_article_summary_handles_cache_hit_and_bypass() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        seed_ai_config(&conn);
        seed_summary_article(
            &conn,
            1,
            "Cached Article",
            "Full article body.",
            Some("Existing summary"),
        );

        let hit = prepare_article_summary(&conn, 1, true).unwrap();
        match hit {
            ArticleSummaryPrep::Cached(summary) => assert_eq!(summary, "Existing summary"),
            ArticleSummaryPrep::Ready { .. } => {
                panic!("expected Cached when check_cache is true")
            }
        }

        let bypass = prepare_article_summary(&conn, 1, false).unwrap();
        match bypass {
            ArticleSummaryPrep::Ready { user, .. } => {
                assert!(user.contains("Cached Article"));
                assert!(user.contains("Full article body."));
            }
            ArticleSummaryPrep::Cached(_) => panic!("expected Ready when check_cache is false"),
        }
    }

    #[test]
    fn prepare_article_summary_ignores_blank_cached_summary() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        seed_ai_config(&conn);
        seed_summary_article(
            &conn,
            2,
            "Blank Cache",
            "Readable body text.",
            Some("   \n\t "),
        );

        let prep = prepare_article_summary(&conn, 2, true).unwrap();
        match prep {
            ArticleSummaryPrep::Ready { user, .. } => {
                assert!(user.contains("Blank Cache"));
                assert!(user.contains("Readable body text."));
            }
            ArticleSummaryPrep::Cached(_) => panic!("blank cache must not short-circuit"),
        }
    }

    #[test]
    fn prepare_article_summary_returns_no_article_body_when_empty() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        seed_ai_config(&conn);
        seed_summary_article(&conn, 3, "Empty Body", "   \n ", None);

        let err = match prepare_article_summary(&conn, 3, true) {
            Err(err) => err,
            Ok(_) => panic!("expected noArticleBody error when body is empty"),
        };
        assert_eq!(err.code_str(), "noArticleBody");
    }

    #[test]
    fn a_cancel_seen_before_the_first_batch_does_not_stop_it() {
        let cancel = Some(Arc::new(CancelSignal::new()));
        // Already cancelled on entry (stale signal from a replaced Resume run).
        if let Some(sig) = &cancel {
            sig.cancel();
        }
        assert!(!cancelled_between_batches(&cancel, 0));
        assert!(cancelled_between_batches(&cancel, 1));
        assert!(!cancelled_between_batches(&None, 3));
    }

    #[test]
    fn translation_cancel_signal_stops_before_next_batch_and_preserves_checkpoints() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        seed_summary_article(&conn, 10, "Long Article", "Body text", None);
        let source_html = "<p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p>";
        let source_hash = translate::source_content_hash(source_html);
        let sig = Arc::new(CancelSignal::new());
        assert!(!is_translation_cancelled(&Some(Arc::clone(&sig))));

        // Simulate batch 0 completing and persisting its checkpoint before cancel.
        let batch0 = vec![TranslatedBlock {
            key: "b0".to_string(),
            html: "<p>第一段。</p>".to_string(),
        }];
        db::upsert_translation_blocks(&conn, 10, "zh", &source_hash, &batch0).unwrap();

        // User requests cancellation after batch 0.
        sig.cancel();
        assert!(is_translation_cancelled(&Some(Arc::clone(&sig))));

        // Checkpoint blocks remain persisted while full-article translation stays unset.
        let detail = db::get_article(&conn, 10).unwrap();
        assert!(detail.translated_html.is_none());
        let saved_blocks = db::get_translation_blocks(&conn, 10, "zh", Some(&source_hash)).unwrap();
        assert_eq!(saved_blocks, batch0);
    }

    #[test]
    fn resolve_effective_briefing_settings_respects_precedence_and_schedule_isolation() {
        let mut cfg = ai::BriefingEngineConfig {
            default_profile: ai::ProcessingProfile::Default,
            default_focus_instruction: Some("Manual default focus".to_string()),
            auto_detect_profile: false,
            ..Default::default()
        };
        cfg.schedule_overrides.insert(
            "7".to_string(),
            ai::BriefingScheduleOverride {
                profile: Some(ai::ProcessingProfile::FinanceBrief),
                focus_instruction: Some("Earnings and macro".to_string()),
            },
        );

        // 1. Explicit single-run override wins over schedule binding and engine default.
        let (p1, f1) = resolve_effective_briefing_settings(
            "All Articles",
            &[],
            &cfg,
            Some(7),
            &BriefingRunOptions {
                profile_override: Some(ai::ProcessingProfile::TechDeepDive),
                focus_instruction: Some("  Rust\tcompiler  ".to_string()),
            },
        );
        assert_eq!(p1, ai::ProcessingProfile::TechDeepDive);
        assert_eq!(f1.as_deref(), Some("Rust compiler"));

        // 2. Schedule binding wins over engine default when explicit override is absent.
        let (p2, f2) = resolve_effective_briefing_settings(
            "All Articles",
            &[],
            &cfg,
            Some(7),
            &BriefingRunOptions::default(),
        );
        assert_eq!(p2, ai::ProcessingProfile::FinanceBrief);
        assert_eq!(f2.as_deref(), Some("Earnings and macro"));

        // 3. Unbound schedule does not inherit manual default_focus_instruction.
        let (p3, f3) = resolve_effective_briefing_settings(
            "All Articles",
            &[],
            &cfg,
            Some(99),
            &BriefingRunOptions::default(),
        );
        assert_eq!(p3, ai::ProcessingProfile::Default);
        assert_eq!(f3, None);

        // 4. Manual run without explicit focus falls back to engine default_focus_instruction.
        let (_, f4) = resolve_effective_briefing_settings(
            "All Articles",
            &[],
            &cfg,
            None,
            &BriefingRunOptions::default(),
        );
        assert_eq!(f4.as_deref(), Some("Manual default focus"));
    }

    #[test]
    fn build_briefing_prompts_with_focus_appends_to_user_and_preserves_system_prefix() {
        let plan = ai::BriefingQuotaPlan {
            featured: vec![ai::BriefingArticleInput {
                id: 1,
                feed_id: 10,
                feed_title: "Tech Feed".to_string(),
                folder_name: None,
                title: "Compiler update".to_string(),
                published_at: Some("2027-01-01".to_string()),
                url: None,
                snippet: "Faster incremental builds.".to_string(),
                sampled_body: None,
            }],
            overflow: Vec::new(),
        };
        let sampling = ai::SamplingConfig::default();
        let (sys_plain, user_plain) = build_briefing_prompts_with_focus(
            "All",
            1,
            &plan,
            ai::ProcessingProfile::TechDeepDive,
            &[],
            &[],
            &sampling,
            " Respond in English.",
            None,
        );
        let (sys_focus, user_focus) = build_briefing_prompts_with_focus(
            "All",
            1,
            &plan,
            ai::ProcessingProfile::TechDeepDive,
            &[],
            &[],
            &sampling,
            " Respond in English.",
            Some("  Highlight\x07 compiler\nbenchmarks  "),
        );

        assert_eq!(sys_plain, sys_focus);
        assert!(!user_plain.contains("### Focus Instruction"));
        assert!(user_focus.ends_with("Highlight compiler benchmarks\n"));
        assert!(user_focus.contains("### Focus Instruction"));
    }

    #[test]
    fn save_and_load_briefing_engine_config_roundtrip() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let mut cfg = ai::BriefingEngineConfig {
            default_profile: ai::ProcessingProfile::NewsFlash,
            default_focus_instruction: Some("  Breaking\nnews  ".to_string()),
            ..Default::default()
        };
        cfg.schedule_overrides.insert(
            "12".to_string(),
            ai::BriefingScheduleOverride {
                profile: Some(ai::ProcessingProfile::TechDeepDive),
                focus_instruction: Some("Systems engineering".to_string()),
            },
        );
        cfg.schedule_overrides.insert(
            "99".to_string(),
            ai::BriefingScheduleOverride {
                profile: None,
                focus_instruction: Some("   ".to_string()),
            },
        );

        let saved = save_briefing_engine_config(&conn, &cfg).unwrap();
        assert_eq!(
            saved.default_focus_instruction.as_deref(),
            Some("Breaking news")
        );
        assert!(!saved.schedule_overrides.contains_key("99"));

        let loaded = load_briefing_engine_config(&conn);
        assert_eq!(loaded.default_profile, ai::ProcessingProfile::NewsFlash);
        assert_eq!(
            loaded.default_focus_instruction.as_deref(),
            Some("Breaking news")
        );
        assert_eq!(
            loaded.schedule_overrides.get("12").and_then(|v| v.profile),
            Some(ai::ProcessingProfile::TechDeepDive)
        );
    }

    #[test]
    fn briefing_candidate_articles_respect_timeline_summary_max_articles() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title, source_type) VALUES ('https://example.com/briefing.xml', 'Synthetic Briefing Feed', 'rss')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();

        for i in 0..90 {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text, published_at, is_read, is_starred)
                 VALUES (?1, ?2, ?3, 'Synthetic body', datetime('now', ?4), 0, 0)",
                rusqlite::params![
                    feed_id,
                    format!("briefing-synth-{i}"),
                    format!("Synthetic Briefing Article {i}"),
                    format!("-{i} minutes"),
                ],
            )
            .unwrap();
        }

        let until = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();

        // Default (unset) -> 50 for both live and windowed paths.
        let default_live =
            load_briefing_candidate_articles(&conn, None, None, false, false, 7, None).unwrap();
        assert_eq!(default_live.len(), 50);
        let default_win =
            load_briefing_candidate_articles(&conn, None, None, false, false, 7, Some(&until))
                .unwrap();
        assert_eq!(default_win.len(), 50);

        // Custom setting 80 -> exceeds the old hardcoded 40 cap.
        db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, "80").unwrap();
        let live80 =
            load_briefing_candidate_articles(&conn, None, None, false, false, 7, None).unwrap();
        assert_eq!(live80.len(), 80);
        let win80 =
            load_briefing_candidate_articles(&conn, None, None, false, false, 7, Some(&until))
                .unwrap();
        assert_eq!(win80.len(), 80);

        // Lower bound clamp -> 10.
        db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, "1").unwrap();
        let live_min =
            load_briefing_candidate_articles(&conn, None, None, false, false, 7, None).unwrap();
        assert_eq!(live_min.len(), 10);
    }
}
