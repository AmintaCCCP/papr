//! Shared AI orchestration pipelines for desktop Tauri commands (`commands.rs`)
//! and the LAN mobile web server (`web_server.rs`).
//!
//! Keeps one source of truth for briefing generation, two-stage AI
//! deduplication/merging, and article translation while letting each surface
//! supply its own progress sink and budget policy.

use crate::ai::{self, CancelSignal};
use crate::commands::{
    apply_translation_budget_action, blocked_budget_status, build_translate_selection,
    build_translate_selection_for_ui, emit_budget_status, escape_preview_text, resolve_for_ui,
    text_for_selector, translate_target_lang, translation_budget_action, usage_status,
    ResolvedAiCall, TranslateEvent, UsageStamp,
};
use crate::db;
use crate::dedup;
use crate::error::{AppError, AppResult};
use crate::models::{AiBriefing, AiTaskKind, ArticleQuery, DedupEvent, TranslatedBlock};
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

/// Terminal outcome of [`run_briefing`], letting desktop and LAN web map
/// incomplete/empty/stream-error states to their surface-specific contracts.
pub(crate) enum BriefingOutcome {
    Saved(AiBriefing),
    Cancelled,
    Incomplete,
    Empty,
    StreamError(AppError),
}

pub(crate) async fn run_briefing(
    app: &AppHandle,
    req: BriefingRequest,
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

    let (resolved, articles, lang) = state
        .db
        .read(move |conn| {
            let articles = match as_of_utc.as_deref() {
                Some(until) => db::tool_list_articles_window(
                    conn,
                    feed_id,
                    folder_id,
                    unread_only,
                    starred_only,
                    days,
                    until,
                    40,
                )?,
                None => db::tool_list_recent_articles(
                    conn,
                    feed_id,
                    folder_id,
                    None,
                    unread_only,
                    starred_only,
                    false,
                    Some(days),
                    40,
                )?,
            };
            Ok::<_, AppError>((
                resolve_for_ui(&app_db, conn, AiTaskKind::Briefing, bypass)?,
                articles,
                response_language(conn),
            ))
        })
        .await?;
    if articles.is_empty() {
        return Err(AppError::code("noArticles"));
    }

    let article_count = articles.len() as i64;
    let mut corpus = String::new();
    for a in &articles {
        corpus.push_str(&format!(
            "- [id={}] [{}] {} ({}): {}\n",
            a.id,
            a.feed_title,
            a.title,
            a.published_at.as_deref().unwrap_or(""),
            truncate_chars(&a.snippet, 300)
        ));
    }

    let system = format!(
        "You are Papr's personal news briefer. Synthesize the provided recent articles into \
         a crisp, skimmable briefing:\n\
         - Group related stories into 2–5 themed sections with `##` headers.\n\
         - Lead with the most important takeaways and notable trends.\n\
         - Cite every mentioned article as a clickable markdown link `[Article Title](papr://article/<id>)`.\n\
         - Keep it concise, factual, and free of filler preamble.{lang}"
    );
    let user = format!(
        "Scope: {} (last {days} day(s), {article_count} articles)\n\n{corpus}",
        req.scope_label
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

    let title = match req.scheduled_date.as_deref() {
        Some(date) => format!("{} · {days}d · {date}", req.scope_label),
        None => format!("{} · {days}d", req.scope_label),
    };
    let scope_label_db = req.scope_label;
    let text_db = outcome.text.trim().to_string();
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
        return Err(AppError::code("aiBudgetExceeded"));
    }
    Ok(())
}

pub(crate) async fn run_translation(
    app: &AppHandle,
    req: TranslateRequest,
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
    check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
    let translated_title = if is_card || article_title.trim().is_empty() {
        None
    } else {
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

    if is_card {
        for (i, batch) in card_batches.iter().enumerate() {
            let key = format!("t{i}");
            let clean = if let Some(cached) = cached_blocks.get(&key) {
                cached.clone()
            } else {
                check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
                let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
                let (raw, usage) = match backend
                    .translate_batch_usage(&http, &system, batch, &target)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        if let Some(s) = &batch_stamp {
                            s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                                .await;
                        }
                        return Err(e);
                    }
                };
                if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
                let sanitized = sanitize::sanitize_parser(raw.trim(), None);
                if use_indexed_blocks {
                    let checkpoint = vec![TranslatedBlock {
                        key: key.clone(),
                        html: sanitized.clone(),
                    }];
                    let target_cp = target.clone();
                    let hash_cp = source_hash.clone();
                    state
                        .db
                        .write(move |conn| {
                            db::upsert_translation_blocks(
                                conn,
                                article_id,
                                &target_cp,
                                &hash_cp,
                                &checkpoint,
                            )
                        })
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
                check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
                let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
                let (result, usage) = match backend
                    .translate_block_batch_usage(&http, &block_system, batch, &target)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        if let Some(s) = &batch_stamp {
                            s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                                .await;
                        }
                        return Err(e);
                    }
                };
                if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                    s.record_pool(&state.db, u, "ok").await;
                }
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
                let pairs_cp = pairs.clone();
                let target_cp = target.clone();
                let hash_cp = source_hash.clone();
                state
                    .db
                    .write(move |conn| {
                        db::upsert_translation_blocks(
                            conn, article_id, &target_cp, &hash_cp, &pairs_cp,
                        )
                    })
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
            check_translation_budget(app, &state, budget, &mut backend, &mut stamp).await?;
            let batch_stamp = stamp.as_ref().map(UsageStamp::restart);
            let (raw, usage) = match backend
                .translate_batch_usage(&http, &system, batch, &target)
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    if let Some(s) = &batch_stamp {
                        s.record_pool(&state.db, ai::TokenUsage::default(), "error")
                            .await;
                    }
                    return Err(e);
                }
            };
            if let (Some(s), Some(u)) = (&batch_stamp, usage) {
                s.record_pool(&state.db, u, "ok").await;
            }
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
}
