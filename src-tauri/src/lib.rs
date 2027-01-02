//! Papr — a local-first RSS reader. Tauri application entry point: opens the
//! database, wires shared state, installs the macOS tray, and starts the
//! background refresh scheduler.

// The data layer, ingestion building blocks, sanitization and OPML now live in
// `papr-core` (shared with the agent CLI). Re-export them under their original
// crate paths so the rest of the app keeps referring to `crate::db`,
// `crate::ingestion`, etc. unchanged.
pub use papr_core::{
    ai, cloud_sync, db, dedup, embeddings, error, extraction, folo, ingestion, mcp, mcp_setup,
    media_cache, opml, podcast_asr, sanitize, search, sync, topics, triage,
};

/// Re-exports `papr_core::models` with a dedup-scoped `ArticleQuery` so
/// `ai_pipelines.rs` stays untouched while `commands.rs` uses
/// `papr_core::models::ArticleQuery` (including `SavedView(i64)`).
pub mod models {
    pub use papr_core::models::*;

    #[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase", tag = "kind", content = "value")]
    pub enum ArticleQuery {
        All,
        Unread,
        Starred,
        ReadLater,
        Feed(i64),
        Folder(i64),
        Tag(i64),
        Topic(i64),
        AiDedup,
    }

    impl From<ArticleQuery> for papr_core::models::ArticleQuery {
        fn from(q: ArticleQuery) -> Self {
            match q {
                ArticleQuery::All => Self::All,
                ArticleQuery::Unread => Self::Unread,
                ArticleQuery::Starred => Self::Starred,
                ArticleQuery::ReadLater => Self::ReadLater,
                ArticleQuery::Feed(id) => Self::Feed(id),
                ArticleQuery::Folder(id) => Self::Folder(id),
                ArticleQuery::Tag(id) => Self::Tag(id),
                ArticleQuery::Topic(id) => Self::Topic(id),
                ArticleQuery::AiDedup => Self::AiDedup,
            }
        }
    }

    impl TryFrom<papr_core::models::ArticleQuery> for ArticleQuery {
        type Error = ();

        fn try_from(q: papr_core::models::ArticleQuery) -> Result<Self, Self::Error> {
            match q {
                papr_core::models::ArticleQuery::All => Ok(Self::All),
                papr_core::models::ArticleQuery::Unread => Ok(Self::Unread),
                papr_core::models::ArticleQuery::Starred => Ok(Self::Starred),
                papr_core::models::ArticleQuery::ReadLater => Ok(Self::ReadLater),
                papr_core::models::ArticleQuery::Feed(id) => Ok(Self::Feed(id)),
                papr_core::models::ArticleQuery::Folder(id) => Ok(Self::Folder(id)),
                papr_core::models::ArticleQuery::Tag(id) => Ok(Self::Tag(id)),
                papr_core::models::ArticleQuery::Topic(id) => Ok(Self::Topic(id)),
                papr_core::models::ArticleQuery::AiDedup => Ok(Self::AiDedup),
                papr_core::models::ArticleQuery::SavedView(_) => Err(()),
            }
        }
    }
}

mod ai_pipelines;
mod auto_tag_commands;
mod backing;
mod briefing_channel_commands;
mod briefing_channels;
mod briefing_delivery;
mod briefing_scheduler;
mod commands;
mod dedup_runner;
mod diagnostics;
mod feed_preview_commands;
// Article integrations — Cubox / Readwise / Instapaper / Outline / Readeck /
// Zotero / Obsidian plus custom webhook + URL-scheme senders.
mod integrations;
mod local_tts_commands;
mod mcp_server;
mod notify;
mod page_view;
mod platform_auth;
// The tauri-coupled refresh scheduler (progress channels, AppHandle) — built on
// top of `papr_core::ingestion`. Was `ingestion::scheduler` before the split.
mod scheduler;
mod semantic_commands;
mod server_lifecycle;
mod state;
mod tinyasr_commands;
mod translate;
mod tray;
mod triage_criteria_commands;
mod web_server;
mod wiki_commands;
mod yt_embed;

use ingestion::discovery::{self, DeepLink};
use state::AppState;
use std::fs;
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// Handle every URL delivered through the `papr://` deep-link scheme. A
/// `papr://subscribe?url=…` link focuses the main window and emits a
/// `deep-link-subscribe` event the frontend listens for to open the
/// Add-feed dialog prefilled with the feed URL. Unrecognised links are
/// ignored. Pure parsing lives in [`discovery::parse_deep_link`].
///
/// A cold-start link is delivered to this handler from inside `setup()` —
/// *before* the webview has loaded and registered its `deep-link-subscribe`
/// listener — so a bare `emit` would be dropped on the floor and the Add-feed
/// dialog would never open. The URL is therefore also buffered in `AppState`;
/// the frontend drains that buffer once on mount, which catches the cold-start
/// case. A live link, arriving after the listener exists, is delivered by the
/// `emit`; its buffered copy is simply never drained (the mount has long
/// passed) and is discarded with the process.
fn handle_deep_links(app: &tauri::AppHandle, urls: &[String]) {
    for raw in urls {
        match discovery::parse_deep_link(raw) {
            Some(DeepLink::Subscribe { url }) => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                app.state::<AppState>().set_pending_deep_link(url.clone());
                let _ = app.emit("deep-link-subscribe", url);
            }
            Some(DeepLink::Clip { url }) => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                app.state::<AppState>().set_pending_clip_link(url.clone());
                let _ = app.emit("deep-link-clip", url);
            }
            Some(DeepLink::Briefing { briefing_id }) => {
                notify::focus_briefing_view(app, briefing_id);
            }
            None => {}
        }
    }
}

/// Number of read-only connections in the UI query pool.
const READ_POOL_SIZE: usize = db::READ_POOL_SIZE;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    diagnostics::init_logger();

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));

    // Desktop-only in-app update: the updater plugin pulls signed bundles from
    // the GitHub release feed; the process plugin performs the relaunch.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    builder
        .setup(|app| {
            // ── Database ──────────────────────────────────────────────
            let opened = (|| -> Result<_, Box<dyn std::error::Error>> {
                let data_dir = app.path().app_data_dir()?;
                fs::create_dir_all(&data_dir)?;
                let db_path = data_dir.join("papr.db");
                let conn = db::open(&db_path)?;
                let readers = (0..READ_POOL_SIZE)
                    .map(|_| db::open_reader(&db_path))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((conn, readers, db_path))
            })();
            let (conn, readers, db_path) = match opened {
                Ok(connections) => connections,
                Err(error) => {
                    let handle = app.handle().clone();
                    let mut dialog = app.dialog()
                        .message(format!("Papr could not open its database. Your data has not been reset. If you used a newer build, install a compatible version.\n\n{error}"))
                        .title("Papr — Unable to start")
                        .kind(MessageDialogKind::Error);
                    #[cfg(desktop)]
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        dialog = dialog.parent(&window);
                    }
                    dialog.show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            // The HTTP client honours the persisted proxy / timeout settings.
            let http = ingestion::fetch::build_client_from_settings(&conn);
            let image_http = ingestion::image::build_image_client_from_settings(&conn);
            // The local RSSHub engine root lives next to the database; the
            // route marketplace installs engine archives into it and the
            // refresh scheduler spawns the engine from here.
            let rsshub_root = app.path().app_data_dir()?.join("rsshub-engine");
            let engine = std::sync::Arc::new(ingestion::rsshub::engine::EngineManager::new(
                rsshub_root.clone(),
            ));
            let webxtract = std::sync::Arc::new(extraction::WebxtractEngineManager::new(
                app.path().app_data_dir()?.join("webxtract-engine"),
                vec![papr_core::bun_runtime::bun_bin(&rsshub_root)],
            ));
            // Snapshot the state the tray menu needs (read before the
            // connection moves behind the async mutex).
            let lang = db::get_setting(&conn, "language")
                .ok()
                .flatten()
                .unwrap_or_default();
            let unread = db::count_unread(&conn).unwrap_or(0);
            let latest_fetch = db::latest_fetch(&conn).ok().flatten();
            // The persisted appearance (palette + mode), mirrored from the
            // frontend store. Used just below to paint the native window in the
            // matching colour before the webview's first frame. `theme` is the
            // legacy pre-6-theme key, kept for installs that predate the split.
            let palette = db::get_setting(&conn, "palette").ok().flatten();
            let mode = db::get_setting(&conn, "mode").ok().flatten();
            let theme = db::get_setting(&conn, "theme").ok().flatten();
            let dark_shade = db::get_setting(&conn, "dark_shade").ok().flatten();
            let close_to_tray = db::setting_flag(
                &conn,
                state::SETTING_CLOSE_TO_TRAY,
                state::DEFAULT_CLOSE_TO_TRAY,
            );

            // Offline embedding engine: model files live next to the database.
            let models_dir = app.path().app_data_dir()?.join("models");
            let podcast_cache_dir = app
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| db_path.parent().unwrap_or(std::path::Path::new(".")).to_path_buf())
                .join("podcast-cache");
            let scripts_dir = app.path().app_data_dir()?.join("scripts");
            let embeddings = std::sync::Arc::new(embeddings::EmbeddingManager::new(
                models_dir.clone(),
                http.clone(),
            ));

            // Bounded on-disk image cache under the app data directory.
            let media_cache_dir = app.path().app_data_dir()?.join("media-cache");
            let media_cache = std::sync::Arc::new(media_cache::MediaCache::new(media_cache_dir));

            let pool = db::DbPool::from_connections(conn, readers);
            let app_state = AppState::new(
                pool,
                db_path.clone(),
                models_dir,
                podcast_cache_dir,
                scripts_dir,
                http,
                image_http,
                engine,
                webxtract,
                embeddings,
                media_cache,
            );
            app_state.set_close_to_tray(close_to_tray);
            app.manage(app_state);

            // ── Close-to-tray interception on the main window ─────────
            // When `close_to_tray` is enabled and no explicit quit is in
            // progress (e.g. tray "Quit" or Cmd+Q), hide the main window
            // instead of terminating the app so background refreshes stay alive.
            #[cfg(desktop)]
            if let Some(main_win) = app.get_webview_window("main") {
                // On Windows/Linux, keep native OS window decorations and
                // minimize/maximize/close buttons enabled so persisted window
                // state can never leave the main window frameless.
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = main_win.set_decorations(true);
                    let _ = main_win.set_minimizable(true);
                    let _ = main_win.set_maximizable(true);
                    let _ = main_win.set_closable(true);
                }

                let close_handle = app.handle().clone();
                let win_ref = main_win.clone();
                main_win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        let should_hide = close_handle
                            .try_state::<AppState>()
                            .map(|s| s.should_hide_on_close_request())
                            .unwrap_or(false);
                        if should_hide {
                            api.prevent_close();
                            // Exit native macOS fullscreen before hiding so
                            // closing to tray does not strand an empty Space.
                            #[cfg(target_os = "macos")]
                            if win_ref.is_fullscreen().unwrap_or(false) {
                                let _ = win_ref.set_fullscreen(false);
                            }
                            let _ = win_ref.hide();
                        }
                    }
                });
            }

            // ── papr:// deep links (feature F6) ───────────────────────
            // Registered after `app.manage` so the handler can always reach
            // `AppState` to buffer a cold-start link. Links opened while the
            // app is already running arrive here directly; a cold-start link
            // is delivered the same way once the event loop starts.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    let urls: Vec<String> =
                        event.urls().iter().map(|u| u.to_string()).collect();
                    handle_deep_links(&handle, &urls);
                });
                // On Linux/Windows dev builds, register the scheme at runtime
                // so `papr://` resolves without a full bundle install.
                #[cfg(any(windows, target_os = "linux"))]
                {
                    let _ = app.deep_link().register("papr");
                }
            }

            // ── Themed native backing (kills the macOS resize flash) ──
            // `tauri.conf.json` hardcodes a light window background and wry
            // leaves the WKWebView painting an opaque white backing (it only
            // disables that under its `transparent` feature, which we don't
            // build). So between window creation and the webview's first paint —
            // and in the strip a live resize exposes — a dark-theme user sees a
            // white flash. `backing::apply` repaints every native surface that
            // can show through (drawsBackground / underPageBackgroundColor /
            // NSWindow). Done here before the first frame; the frontend
            // re-asserts it on every theme change. See backing.rs / tauri#14288.
            {
                // Effective mode: explicit `mode`, else the legacy `theme` key
                // ("dark" → dark) for installs that predate the palette/mode
                // split, else — for a fresh install that hasn't mirrored any
                // preference yet — follow the OS scheme, so a dark-OS first
                // launch (default "system" mode) doesn't flash a light window.
                let is_dark = match mode.as_deref() {
                    Some("dark") => true,
                    Some("light") => false,
                    _ => match theme.as_deref() {
                        Some("dark") => true,
                        Some("light") => false,
                        _ => app
                            .get_webview_window("main")
                            .map(|w| matches!(w.theme(), Ok(tauri::Theme::Dark)))
                            .unwrap_or(false),
                    },
                };
                let pal = palette.as_deref().unwrap_or("paper");
                // Each colour matches that theme's `--reader` in styles.css and
                // the frontend's BACKING map (App.tsx). Keep them in sync so the
                // cold-start frame matches before the frontend re-asserts
                // `set_native_backing`.
                let (r, g, b) = match (pal, is_dark) {
                    ("frost", false) => (0xFF, 0xFF, 0xFF),
                    ("frost", true) => (0x1D, 0x1F, 0x23),
                    ("contrast", false) => (0xFF, 0xFF, 0xFF),
                    ("contrast", true) => (0x00, 0x00, 0x00),
                    ("ink-workbench", false) => (0xF7, 0xF7, 0xF6),
                    ("ink-workbench", true) => (0x16, 0x16, 0x15),
                    ("frosted-bento", false) => (0xEA, 0xEF, 0xF6),
                    ("frosted-bento", true) => (0x10, 0x15, 0x1F),
                    ("broadsheet-print", false) => (0xFA, 0xF6, 0xEE),
                    ("broadsheet-print", true) => (0x21, 0x1C, 0x17),
                    ("botanical-study", false) => (0xFC, 0xFD, 0xFB),
                    ("botanical-study", true) => (0x19, 0x23, 0x1E),
                    ("obsidian-nocturne", false) => (0xF6, 0xF2, 0xEA),
                    ("obsidian-nocturne", true) => (0x1C, 0x20, 0x26),
                    // Paper — dark honours the legacy dark-shade key.
                    (_, true) => match dark_shade.as_deref() {
                        Some("dimmer") => (0x1C, 0x17, 0x15),
                        Some("black") => (0x15, 0x10, 0x0F),
                        _ => (0x1D, 0x1E, 0x1F),
                    },
                    (_, false) => (0xFB, 0xF9, 0xF3),
                };
                if let Some(win) = app.get_webview_window("main") {
                    backing::apply(&win, r, g, b);
                }
            }

            // ── Menu-bar tray (keeps the app resident for refreshes) ──
            tray::build(app.handle(), &lang, unread, latest_fetch.as_deref())?;

            // ── Background refresh scheduler ──────────────────────────
            scheduler::spawn_scheduler(app.handle().clone());
            scheduler::spawn_embedding_indexer(app.handle().clone());

            // Reflect the current unread count on the Dock badge at launch.
            let badge_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                notify::update_badge(&badge_handle).await;
            });

            // ── Mobile web server (if previously enabled in Settings) ──
            let web_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = web_handle.state::<AppState>();
                let _op = state.web_server_lock.lock().await;
                let (enabled, port) = state
                    .db
                    .read(|conn| {
                        let enabled = db::get_setting(conn, "web_server_enabled")
                            .ok()
                            .flatten()
                            .as_deref()
                            == Some("1");
                        let port = web_server::read_saved_port(conn);
                        (enabled, port)
                    })
                    .await;
                if enabled {
                    if let Err(e) = web_server::start_server_locked(&web_handle, port).await {
                        log::warn!("auto-start mobile web server failed: {e}");
                    }
                }
            });

            // ── Local MCP HTTP server (if previously enabled in Settings) ──
            let mcp_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = mcp_handle.state::<AppState>();
                let _op = state.mcp_server_lock.lock().await;
                let (enabled, port, allow_writes) =
                    state.db.read(mcp_server::read_saved_config).await;
                if enabled {
                    if let Err(e) =
                        mcp_server::start_server_locked(&mcp_handle, port, allow_writes).await
                    {
                        log::warn!("auto-start MCP HTTP server failed: {e}");
                        mcp_server::set_last_error(&state, Some(e.to_string()));
                    }
                }
            });

            // ── One-time card-thumbnail backfill ──────────────────────
            // Articles ingested before the body-image fallback have no
            // thumbnail even when their HTML embeds one. Adopt that first
            // image once, for existing rows. The HTML parse is heavy, so it
            // runs on a blocking thread against a throwaway reader; only the
            // quick UPDATE batch takes the writer lock.
            let bf_handle = app.handle().clone();
            let bf_db_path = db_path.clone();
            tauri::async_runtime::spawn(async move {
                let updates = tauri::async_runtime::spawn_blocking(move || {
                    let conn = db::open_reader(&bf_db_path).ok()?;
                    if db::get_setting(&conn, "card_image_backfill_v2")
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return None;
                    }
                    Some(db::card_image_backfill_scan(&conn).unwrap_or_default())
                })
                .await
                .ok()
                .flatten();
                let Some(updates) = updates else { return };
                let state = bf_handle.state::<AppState>();
                state
                    .db
                    .write(move |conn| {
                        let _ = db::apply_card_images(conn, &updates);
                        let _ = db::set_setting(conn, "card_image_backfill_v2", "1");
                    })
                    .await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_system_fonts,
            commands::list_folders,
            commands::create_folder,
            commands::move_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::list_feeds,
            commands::add_feed,
            feed_preview_commands::preview_rss_feed,
            commands::preview_html_selector_feed,
            commands::add_html_selector_feed,
            commands::get_html_selector_recipe,
            commands::update_html_selector_recipe,
            commands::list_custom_scripts,
            commands::preview_custom_script_feed,
            commands::add_custom_script_feed,
            commands::get_custom_script_config,
            commands::update_custom_script_config,
            commands::search_feed_directory,
            commands::search_podcasts,
            commands::delete_feed,
            commands::move_feed,
            commands::get_feed_health_summary,
            commands::get_diagnostic_summary,
            commands::export_diagnostic_report,
            commands::bulk_retry_feeds,
            commands::bulk_set_feeds_paused,
            commands::bulk_move_feeds,
            commands::bulk_delete_feeds,
            commands::set_feed_refresh_interval,
            commands::set_feed_auto_translate,
            commands::set_feed_open_mode,
            commands::set_feed_view_mode,
            commands::record_reading_session,
            commands::get_reading_analytics,
            commands::clear_reading_sessions,
            commands::pick_local_documents,
            commands::import_local_documents,
            commands::reimport_local_document,
            commands::open_local_document_file,
            commands::clip_url,
            commands::rename_feed,
            commands::edit_feed_url,
            commands::refresh_feeds,
            commands::list_articles,
            commands::article_index,
            commands::get_article,
            commands::mark_read,
            commands::mark_articles_read_ids,
            commands::mark_articles_starred,
            commands::mark_articles_read_later,
            commands::mark_starred,
            commands::mark_read_later,
            commands::mark_all_read,
            commands::mark_direction_read,
            commands::smart_counts,
            commands::extract_fulltext,
            commands::get_playback_position,
            commands::save_playback_position,
            commands::fetch_podcast_transcript,
            commands::fetch_podcast_chapters,
            commands::download_podcast_episode,
            commands::cancel_podcast_download,
            commands::delete_podcast_download,
            commands::get_podcast_download,
            commands::list_podcast_downloads,
            commands::get_podcast_audio_url,
            commands::get_podcast_asr_status,
            commands::download_podcast_asr_model,
            commands::delete_podcast_asr_model,
            commands::get_podcast_asr_config,
            commands::save_podcast_asr_config,
            commands::transcribe_podcast_audio,
            commands::cancel_podcast_asr,
            tinyasr_commands::get_tinyasr_status,
            tinyasr_commands::download_tinyasr_pack,
            tinyasr_commands::delete_tinyasr_pack,
            commands::fetch_image,
            commands::copy_image,
            commands::save_image,
            commands::import_opml,
            commands::export_opml,
            commands::preview_opml,
            commands::import_opml_selected,
            commands::export_opml_selected,
            commands::preview_folo_list,
            commands::import_folo_list,
            commands::save_text_file,
            commands::save_binary_file,
            commands::export_article_markdown,
            commands::export_a4_pdf,
            commands::get_setting,
            commands::set_setting,
            commands::ai_test,
            commands::ai_detect_ollama_models,
            commands::ai_get_routing_config,
            commands::ai_save_routing_config,
            commands::ai_get_usage_summary,
            commands::ai_clear_usage_logs,
            commands::ai_export_usage_csv,
            commands::ai_summarize,
            commands::generate_article_info_card,
            commands::ai_podcast_guide,
            commands::ai_podcast_deep_read,
            commands::default_summary_prompt,
            commands::ai_global_chat,
            commands::ai_chat_abort,
            commands::ai_chat_list_sessions,
            commands::ai_chat_delete_session,
            commands::ai_chat_get_messages,
            commands::ai_rate_articles,
            commands::triage_run_batch,
            commands::triage_cancel_run,
            commands::triage_get_counts,
            commands::triage_list_low_review,
            commands::triage_rescue_article,
            commands::triage_dismiss_low_batch,
            commands::triage_list_interest_signals,
            commands::triage_upsert_interest_signal,
            commands::triage_delete_interest_signal,
            commands::triage_clear_interest_signals,
            triage_criteria_commands::triage_criteria_get_config,
            triage_criteria_commands::triage_criteria_save_config,
            triage_criteria_commands::triage_criteria_preview_prompt,
            triage_criteria_commands::triage_criteria_generate_profile_draft,
            commands::ai_list_briefings,
            commands::ai_delete_briefing,
            commands::ai_generate_briefing,
            commands::briefing_get_engine_config,
            commands::briefing_save_engine_config,
            commands::briefing_list_schedules,
            commands::briefing_create_schedule,
            commands::briefing_update_schedule,
            commands::briefing_toggle_schedule,
            commands::briefing_delete_schedule,
            commands::briefing_list_runs,
            commands::briefing_list_gaps,
            commands::briefing_backfill_gaps,
            commands::briefing_retry_run,
            commands::briefing_get_smtp_config,
            commands::briefing_save_smtp_config,
            commands::briefing_test_smtp,
            briefing_channel_commands::briefing_list_im_channels,
            briefing_channel_commands::briefing_save_im_channels,
            briefing_channel_commands::briefing_test_im_channel,
            commands::get_tts_engine_status,
            commands::synthesize_tts_speech,
            commands::fetch_cloud_tts_models,
            commands::export_briefing_audio,
            local_tts_commands::get_local_tts_status,
            local_tts_commands::get_local_tts_config,
            local_tts_commands::save_local_tts_config,
            local_tts_commands::pick_local_tts_model_dir,
            local_tts_commands::download_local_tts_runtime,
            local_tts_commands::download_local_tts_models,
            local_tts_commands::download_local_tts_ja_dict,
            local_tts_commands::cancel_local_tts_download,
            local_tts_commands::delete_local_tts_assets,
            local_tts_commands::test_local_tts_voice,
            commands::ai_dedup_articles,
            commands::dedup_undo_merge,
            commands::dedup_undo_run,
            commands::dedup_delete_digest,
            commands::dedup_cleanup_digests,
            commands::dedup_digest_stats,
            commands::ai_translate,
            commands::ai_cancel_translation,
            commands::translate_article_preview,
            commands::storage_stats,
            commands::clear_media_cache,
            commands::prune_media_cache,
            commands::search_articles_hybrid,
            commands::get_related_articles,
            commands::embedding_get_status,
            commands::embedding_download_model,
            commands::embedding_delete_model,
            commands::embedding_set_paused,
            commands::embedding_rebuild_index,
            commands::cleanup_articles,
            commands::vacuum_db,
            commands::reset_settings,
            commands::test_parser,
            commands::clear_all_data,
            commands::apply_network_settings,
            commands::freshrss_connect,
            commands::freshrss_disconnect,
            commands::freshrss_status,
            commands::freshrss_sync,
            commands::cloud_sync_status,
            commands::cloud_sync_detect_folders,
            commands::cloud_sync_pick_folder,
            commands::cloud_sync_test,
            commands::cloud_sync_save,
            commands::cloud_sync_disconnect,
            commands::cloud_sync_now,
            commands::refresh_tray,
            commands::set_native_backing,
            commands::take_pending_deep_link,
            commands::take_pending_clip_link,
            commands::list_topics,
            commands::create_topic,
            commands::update_topic,
            commands::delete_topic,
            commands::reorder_topics,
            commands::topic_preview_matches,
            commands::topic_suggest_tags,
            commands::topic_get_health,
            commands::topic_toggle_tag_rule,
            commands::topic_list_timeline,
            commands::topic_list_articles,
            commands::topic_list_for_article,
            commands::topic_pin_milestone,
            commands::topic_unpin_milestone,
            commands::topic_build_timeline_prompt,
            commands::list_saved_views,
            commands::create_saved_view,
            commands::update_saved_view,
            commands::delete_saved_view,
            commands::reorder_saved_views,
            commands::validate_saved_view_query,
            commands::preview_saved_view,
            commands::list_pinned_saved_view_counts,
            commands::search_articles_dsl,
            commands::list_candidate_topics,
            commands::scan_candidate_topics,
            commands::promote_candidate_topic,
            commands::dismiss_candidate_topic,
            commands::list_starter_packs,
            commands::subscribe_starter_pack,
            commands::list_tags,
            commands::create_tag,
            commands::rename_tag,
            commands::set_tag_color,
            commands::delete_tag,
            commands::set_article_tag,
            commands::reorder_tags,
            commands::list_rules,
            commands::create_rule,
            commands::update_rule,
            commands::delete_rule,
            commands::preview_rule,
            commands::apply_rule_to_existing,
            commands::mark_rule_matches_read,
            commands::mark_articles_read,
            commands::rule_actions_for_article,
            commands::add_newsletter_source,
            commands::create_highlight,
            commands::list_highlights,
            commands::list_all_highlights,
            commands::update_highlight_note,
            commands::set_highlight_color,
            commands::delete_highlight,
            commands::list_due_highlights,
            commands::review_highlight,
            commands::preview_highlight_review,
            commands::restore_highlight_review,
            commands::set_highlight_review_suspended,
            commands::rsshub_marketplace_catalog,
            commands::rsshub_routes_installed,
            commands::rsshub_route_install,
            commands::rsshub_route_uninstall,
            commands::rsshub_route_set_enabled,
            commands::rsshub_route_set_env,
            commands::rsshub_test_route,
            commands::engine_status,
            commands::engine_check_update,
            commands::engine_install_or_update,
            commands::engine_install_browser,
            commands::engine_uninstall_browser,
            commands::engine_uninstall,
            commands::webxtract_engine_status,
            commands::webxtract_engine_check_update,
            commands::webxtract_engine_install_or_update,
            commands::webxtract_engine_uninstall,
            commands::extract_fulltext_deep,
            commands::mcp_get_status,
            commands::mcp_connect_client,
            commands::mcp_get_config_snippet,
            mcp_server::mcp_http_status,
            mcp_server::mcp_http_start,
            mcp_server::mcp_http_stop,
            integrations::run_integration,
            integrations::export_highlights_obsidian,
            integrations::list_notion_databases,
            integrations::export_highlights_notion,
            integrations::list_siyuan_notebooks,
            integrations::export_highlights_siyuan,
            integrations::probe_ankiconnect,
            integrations::export_highlights_ankiconnect,
            integrations::save_images_to_eagle,
            page_view::open_page_view,
            page_view::set_page_view_bounds,
            page_view::set_page_view_visible,
            page_view::close_page_view,
            web_server::web_server_status,
            web_server::web_server_start,
            web_server::web_server_stop,
            web_server::web_server_refresh_pair_code,
            yt_embed::get_youtube_embed_origin,
            yt_embed::open_youtube_view,
            yt_embed::set_youtube_view_bounds,
            yt_embed::seek_youtube_view,
            yt_embed::close_youtube_view,
            yt_embed::reload_youtube_view,
            yt_embed::open_youtube_signin,
            yt_embed::get_youtube_auth_status,
            platform_auth::open_xiaohongshu_signin,
            platform_auth::get_platform_auth_status,
            platform_auth::list_platform_auth_statuses,
            platform_auth::clear_platform_auth,
            platform_auth::reset_platform_circuit_breaker,
            platform_auth::sync_platform_cookies,
            // Local Vault Wiki compile & approval workflow
            wiki_commands::wiki_pick_vault_folder,
            wiki_commands::wiki_scan_vault,
            wiki_commands::wiki_list_drafts,
            wiki_commands::wiki_save_draft,
            wiki_commands::wiki_compile_highlights,
            wiki_commands::wiki_preview_merge,
            wiki_commands::wiki_approve_batch,
            // Low-cost local auto-tagging & canonical tag management
            auto_tag_commands::get_auto_tag_settings,
            auto_tag_commands::save_auto_tag_settings,
            auto_tag_commands::preview_article_auto_tags,
            auto_tag_commands::run_auto_tag_backfill,
            auto_tag_commands::list_managed_tags,
            auto_tag_commands::check_tag_conflicts,
            auto_tag_commands::create_managed_tag,
            auto_tag_commands::update_managed_tag,
            auto_tag_commands::delete_managed_tag,
            auto_tag_commands::merge_managed_tags,
            // 3-tier local semantic presets & model/index lifecycle
            semantic_commands::semantic_get_overview,
            semantic_commands::semantic_set_preset,
            semantic_commands::semantic_set_reranker_enabled,
            semantic_commands::semantic_download_model,
            semantic_commands::semantic_delete_model,
            semantic_commands::semantic_rebuild_index,
            semantic_commands::semantic_retag_articles,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Papr")
        .run(|app_handle, event| match event {
            // Explicit quit (Cmd+Q, tray Quit, OS shutdown): mark quitting so
            // any trailing CloseRequested event never intercepts termination.
            tauri::RunEvent::ExitRequested { .. } => {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.mark_quitting();
                }
            }
            // Clicking the macOS Dock icon while hidden restores the main window.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                tray::show_window(app_handle);
            }
            // The local RSSHub engine is a child process — on quit it must be
            // killed, or it would outlive the app holding its port and memory.
            tauri::RunEvent::Exit => {
                web_server::stop_server_sync(app_handle);
                mcp_server::stop_server_sync(app_handle);
                yt_embed::stop_server_sync(app_handle);
                let engine = app_handle.state::<AppState>().engine.clone();
                let webxtract = app_handle.state::<AppState>().webxtract.clone();
                tauri::async_runtime::block_on(async move {
                    engine.shutdown().await;
                    webxtract.shutdown().await;
                });
            }
            _ => {}
        });
}
