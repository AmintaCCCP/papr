//! Shared application state, registered via `Builder::manage` and injected into
//! commands as `tauri::State<AppState>`.

use papr_core::ai::CancelSignal;
use papr_core::db::{self, DbPool};
use papr_core::embeddings::EmbeddingManager;
use papr_core::extraction::WebxtractEngineManager;
use papr_core::ingestion::rsshub::engine::EngineManager;
use papr_core::media_cache::MediaCache;
use reqwest::Client;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

/// SQLite setting key controlling whether closing the main window hides it to
/// the system tray instead of quitting the process.
pub const SETTING_CLOSE_TO_TRAY: &str = "close_to_tray";

/// Default value for [`SETTING_CLOSE_TO_TRAY`] when unset in SQLite.
pub const DEFAULT_CLOSE_TO_TRAY: bool = true;

/// Parse a persisted `close_to_tray` setting value using the same boolean
/// semantics as `db::setting_flag`.
pub fn parse_close_to_tray_value(raw: Option<&str>) -> bool {
    raw.map(|v| v == "1" || v == "true")
        .unwrap_or(DEFAULT_CLOSE_TO_TRAY)
}

/// Pure decision helper for `WindowEvent::CloseRequested`: hide to tray only
/// when `close_to_tray` is enabled and the app is not in an explicit quit flow.
pub fn should_hide_on_close_request(close_to_tray: bool, quitting: bool) -> bool {
    close_to_tray && !quitting
}

/// Trailing idle delay before refreshing the Dock badge and menu-bar tray after
/// a burst of read mutations.
pub const UNREAD_SURFACE_DEBOUNCE: Duration = Duration::from_millis(250);

/// Combined unread-surface state fetched in a single `DbPool::read` call so
/// Dock badge and menu-bar tray updates share one `db::count_unread` query.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnreadSurfaceSnapshot {
    pub unread: i64,
    pub notify_badge: bool,
    pub lang: String,
    pub latest_fetch: Option<String>,
}

/// Subset of [`UnreadSurfaceSnapshot`] rendered by the native tray menu/title.
/// Used to skip main-thread AppKit/GTK tray rebuilds when nothing visible changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TraySnapshot {
    pub unread: i64,
    pub lang: String,
    pub latest_fetch: Option<String>,
}

impl UnreadSurfaceSnapshot {
    pub fn tray_snapshot(&self) -> TraySnapshot {
        TraySnapshot {
            unread: self.unread,
            lang: self.lang.clone(),
            latest_fetch: self.latest_fetch.clone(),
        }
    }
}

/// Read `unread`, `notify_badge`, `language`, and `latest_fetch` in one
/// `DbPool::read` checkout.
pub async fn read_unread_surface_snapshot(db: &DbPool) -> UnreadSurfaceSnapshot {
    db.read(|conn| UnreadSurfaceSnapshot {
        unread: db::count_unread(conn).unwrap_or(0),
        notify_badge: db::setting_flag(conn, "notify_badge", true),
        lang: db::get_setting(conn, "language")
            .ok()
            .flatten()
            .unwrap_or_default(),
        latest_fetch: db::latest_fetch(conn).ok().flatten(),
    })
    .await
}

struct UnreadSurfaceInner {
    generation: u64,
    pending_task: Option<JoinHandle<()>>,
    last_tray: Option<TraySnapshot>,
}

/// Coalesces Dock badge and menu-bar tray refreshes behind a trailing idle
/// timer for bursts of single-article read mutations while supporting immediate
/// flushes for bulk actions (`mark_all_read`, language changes, feed refreshes).
pub struct UnreadSurfaceCoordinator {
    debounce_delay: Duration,
    inner: std::sync::Mutex<UnreadSurfaceInner>,
    /// Serializes actual DB reads and surface applications so concurrent
    /// flushes and settling timers never race out of order.
    refresh_lock: Mutex<()>,
}

impl Default for UnreadSurfaceCoordinator {
    fn default() -> Self {
        Self::new(UNREAD_SURFACE_DEBOUNCE)
    }
}

impl UnreadSurfaceCoordinator {
    pub fn new(debounce_delay: Duration) -> Self {
        Self {
            debounce_delay,
            inner: std::sync::Mutex::new(UnreadSurfaceInner {
                generation: 0,
                pending_task: None,
                last_tray: None,
            }),
            refresh_lock: Mutex::new(()),
        }
    }

    /// Seed the last rendered tray snapshot (e.g. after startup `tray::build`)
    /// so a subsequent redundant refresh with identical state skips a rebuild.
    pub fn record_tray_snapshot(&self, tray: TraySnapshot) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.last_tray = Some(tray);
    }

    /// Schedule one trailing background refresh after `debounce_delay`. Any
    /// previously scheduled timer is aborted and replaced, so a rapid burst of
    /// read mutations executes a single combined read and tray update once the
    /// burst settles. Returns immediately without awaiting I/O.
    pub fn schedule_with<R, RFut, B, T>(
        self: &Arc<Self>,
        read_snapshot: R,
        apply_badge: B,
        apply_tray: T,
    ) where
        R: FnOnce() -> RFut + Send + 'static,
        RFut: Future<Output = UnreadSurfaceSnapshot> + Send + 'static,
        B: FnOnce(i64, bool) + Send + 'static,
        T: FnOnce(&str, i64, Option<&str>) + Send + 'static,
    {
        let delay = self.debounce_delay;
        let coord = Arc::clone(self);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.generation = inner.generation.wrapping_add(1);
        let target_gen = inner.generation;
        if let Some(prev) = inner.pending_task.take() {
            prev.abort();
        }
        inner.pending_task = Some(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let still_current = {
                let guard = coord.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.generation == target_gen
            };
            if !still_current {
                return;
            }
            coord
                .execute_refresh(read_snapshot, apply_badge, apply_tray)
                .await;
        }));
    }

    /// Cancel any pending trailing timer and immediately refresh both unread
    /// surfaces (used for bulk actions like `mark_all_read` and language changes).
    pub async fn flush_with<R, RFut, B, T>(&self, read_snapshot: R, apply_badge: B, apply_tray: T)
    where
        R: FnOnce() -> RFut,
        RFut: Future<Output = UnreadSurfaceSnapshot>,
        B: FnOnce(i64, bool),
        T: FnOnce(&str, i64, Option<&str>),
    {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.generation = inner.generation.wrapping_add(1);
            if let Some(prev) = inner.pending_task.take() {
                prev.abort();
            }
        }
        self.execute_refresh(read_snapshot, apply_badge, apply_tray)
            .await;
    }

    async fn execute_refresh<R, RFut, B, T>(&self, read_snapshot: R, apply_badge: B, apply_tray: T)
    where
        R: FnOnce() -> RFut,
        RFut: Future<Output = UnreadSurfaceSnapshot>,
        B: FnOnce(i64, bool),
        T: FnOnce(&str, i64, Option<&str>),
    {
        let _guard = self.refresh_lock.lock().await;
        let snapshot = read_snapshot().await;
        apply_badge(snapshot.unread, snapshot.notify_badge);
        let next_tray = snapshot.tray_snapshot();
        let should_rebuild_tray = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.last_tray.as_ref() == Some(&next_tray) {
                false
            } else {
                inner.last_tray = Some(next_tray);
                true
            }
        };
        if should_rebuild_tray {
            apply_tray(
                &snapshot.lang,
                snapshot.unread,
                snapshot.latest_fetch.as_deref(),
            );
        }
    }
}

/// Stage of a LAN-triggered AI dedup run, as the mobile client sees it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DedupWebPhase {
    Scanning,
    Merging,
    Done,
    Error,
    Cancelled,
}

impl DedupWebPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            DedupWebPhase::Scanning => "scanning",
            DedupWebPhase::Merging => "merging",
            DedupWebPhase::Done => "done",
            DedupWebPhase::Error => "error",
            DedupWebPhase::Cancelled => "cancelled",
        }
    }
}

/// The one dedup run the LAN API is currently tracking. Counters are patched
/// by the spawned run task; the HTTP handlers only read it.
pub struct DedupWebJob {
    pub run_id: String,
    /// Cancels the run — the same `CancelSignal` the desktop pipeline takes.
    pub cancel: Arc<CancelSignal>,
    pub phase: DedupWebPhase,
    pub candidate_count: usize,
    pub cluster_count: usize,
    pub done_clusters: usize,
    /// Digests landed so far (clusters that merged successfully).
    pub merged_clusters: usize,
    /// Original articles folded into those digests.
    pub merged_source_count: usize,
    pub failed_count: usize,
    pub first_merged_article_id: Option<i64>,
    /// Stable error code (frontend i18n key), not prose — set on failure.
    pub error_code: Option<String>,
    /// Most recent sanitized/truncated Stage 2 cluster error message.
    pub last_error: Option<String>,
}

type AiCancelMap = HashMap<String, (Arc<CancelSignal>, Option<String>)>;

pub struct AppState {
    /// Shared async SQLite pool owning 1 writer connection and `READ_POOL_SIZE`
    /// read-only connections. All queries run on `tokio::task::spawn_blocking`
    /// with idle-first reader checkout so Tokio workers never block on SQLite
    /// and fast UI/LAN reads never stall behind slow scans.
    pub db: DbPool,
    /// On-disk path to `papr.db`, used by the embedded MCP HTTP server.
    pub db_path: PathBuf,
    /// On-disk directory for offline embedding model files.
    pub models_dir: PathBuf,
    /// On-disk directory for cached offline podcast episodes.
    pub podcast_cache_dir: PathBuf,
    /// On-disk directory confining user-supplied custom feed scripts.
    pub scripts_dir: PathBuf,
    /// Shared HTTP client (connection pooling) for all feed fetching. Held
    /// behind an `RwLock` so the network settings (proxy, timeout) can rebuild
    /// it without an app restart. The lock is only ever held to clone the
    /// (cheap, `Arc`-backed) client out — never across an `.await`.
    pub http: RwLock<Client>,
    /// Dedicated SSRF-hardened, cookie-less HTTP client for article image
    /// fetching (desktop `fetch_image`/`copy_image`/`save_image`, background
    /// media prefetch, and LAN `/api/image`). Honours the persisted `net_proxy`
    /// setting and is rebuilt alongside `http` in `apply_network_settings`.
    pub image_http: RwLock<Client>,
    /// Held for the duration of a `refresh_all` run. The manual refresh
    /// command and the periodic scheduler can otherwise fire concurrently —
    /// `try_lock` lets a second run bow out instead of duplicating the work.
    pub refresh_lock: Mutex<()>,
    /// Single-flight lock for background scheduled & backfill briefing runs so
    /// overlapping 60-second scheduler ticks or manual backfills never run
    /// concurrent background briefings.
    pub briefing_scheduler_lock: Mutex<()>,
    /// The local RSSHub engine manager (route marketplace). The root lives in
    /// the app data dir next to the database. Shared with the refresh
    /// scheduler so rsshub feeds poll through the same engine instance.
    pub engine: Arc<EngineManager>,
    /// Optional local `webxtract` fallback extraction engine (Bun + npm).
    /// Reuses RSSHub's Bun binary when installed; idle-shuts-down automatically.
    pub webxtract: Arc<WebxtractEngineManager>,
    /// A `papr://subscribe` URL delivered before the webview registered its
    /// `deep-link-subscribe` listener — typically a cold-start launch where the
    /// link arrives during `setup()`. The frontend drains this once on mount
    /// (`take_pending_deep_link`); a live link, arriving after the listener
    /// exists, is emitted directly and never lands here.
    pending_deep_link: std::sync::Mutex<Option<String>>,
    /// A `papr://clip?url=…` URL delivered before the webview registered its
    /// `deep-link-clip` listener (cold-start launch). Drained once on mount via
    /// `take_pending_clip_link`.
    pending_clip_link: std::sync::Mutex<Option<String>>,
    /// Active AI streaming runs, keyed by frontend run_id, storing the
    /// wakeable cancel signal and optional session_id so deleting a session
    /// cancels any in-flight run for it and duplicate run_ids never clobber
    /// each other on cleanup.
    ai_cancels: std::sync::Mutex<AiCancelMap>,
    /// Active podcast ASR transcription and model download runs, keyed by run_id.
    asr_cancels: std::sync::Mutex<HashMap<String, Arc<CancelSignal>>>,
    /// Active offline podcast episode downloads, keyed by article_id.
    podcast_download_cancels: std::sync::Mutex<HashMap<i64, Arc<CancelSignal>>>,
    /// Active article translation runs, keyed by article_id.
    translation_cancels: std::sync::Mutex<HashMap<i64, Arc<CancelSignal>>>,
    /// Single-flight lock for AI deduplication runs: `compare_exchange(false,
    /// true)` admits exactly one run at a time; the command releases it through
    /// a RAII guard, so early errors, cancellation and panics can never strand
    /// it in the `true` state.
    pub dedup_running: Arc<AtomicBool>,
    /// The LAN API's view of the current/last dedup run, if any. Separate from
    /// `dedup_running` (the single-flight lock): this is only progress data.
    pub dedup_web_job: std::sync::Mutex<Option<DedupWebJob>>,
    /// Running LAN mobile web server handle, if started.
    pub web_server: std::sync::Mutex<Option<crate::web_server::WebServerHandle>>,
    /// Serializes web server start/stop operations so rapid restarts never race.
    pub web_server_lock: Mutex<()>,
    /// Running loopback-only media server handle for offline cached podcast playback.
    pub local_media_server: std::sync::Mutex<Option<crate::web_server::LocalMediaServerHandle>>,
    /// Serializes lazy startup of the loopback media server.
    pub local_media_lock: Mutex<()>,
    /// Running local MCP Streamable HTTP server handle, if started.
    pub mcp_server: std::sync::Mutex<Option<crate::mcp_server::McpHttpServerHandle>>,
    /// Most recent bind or startup error for the local MCP HTTP server.
    pub mcp_server_last_error: std::sync::Mutex<Option<String>>,
    /// Serializes MCP HTTP server start/stop operations.
    pub mcp_server_lock: Mutex<()>,
    /// Running loopback HTTP bridge for embedded YouTube players, if started.
    pub yt_embed: std::sync::Mutex<Option<crate::yt_embed::YoutubeEmbedHandle>>,
    /// Serializes lazy startup of the loopback YouTube embed bridge.
    pub yt_embed_lock: Mutex<()>,
    /// Offline embedding engine + model download/status. Shared with the
    /// background indexer and every search/related command.
    pub embeddings: Arc<EmbeddingManager>,
    /// Bounded SHA-256-keyed on-disk cache for fetched article images.
    pub media_cache: Arc<MediaCache>,
    /// Single-flight guard for background full-text and media prefetch passes.
    pub prefetch_running: Arc<AtomicBool>,
    /// Coalesces Dock badge and menu-bar tray refreshes behind a trailing idle
    /// timer for single-article read bursts, with immediate flush for bulk ops.
    pub unread_surfaces: Arc<UnreadSurfaceCoordinator>,
    /// Cached `close_to_tray` preference read synchronously in
    /// `WindowEvent::CloseRequested` so the OS main thread never blocks on SQLite.
    pub close_to_tray: AtomicBool,
    /// Set to `true` by explicit quit actions (tray "Quit", `RunEvent::ExitRequested`)
    /// so `CloseRequested` never traps the process in a hide-on-close loop.
    pub quitting: AtomicBool,
}

impl AppState {
    /// Build the shared state.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        db: DbPool,
        db_path: PathBuf,
        models_dir: PathBuf,
        podcast_cache_dir: PathBuf,
        scripts_dir: PathBuf,
        http: Client,
        image_http: Client,
        engine: Arc<EngineManager>,
        webxtract: Arc<WebxtractEngineManager>,
        embeddings: Arc<EmbeddingManager>,
        media_cache: Arc<MediaCache>,
    ) -> Self {
        Self {
            db,
            db_path,
            models_dir,
            podcast_cache_dir,
            scripts_dir,
            http: RwLock::new(http),
            image_http: RwLock::new(image_http),
            refresh_lock: Mutex::new(()),
            briefing_scheduler_lock: Mutex::new(()),
            engine,
            webxtract,
            pending_deep_link: std::sync::Mutex::new(None),
            pending_clip_link: std::sync::Mutex::new(None),
            ai_cancels: std::sync::Mutex::new(HashMap::new()),
            asr_cancels: std::sync::Mutex::new(HashMap::new()),
            podcast_download_cancels: std::sync::Mutex::new(HashMap::new()),
            translation_cancels: std::sync::Mutex::new(HashMap::new()),
            dedup_running: Arc::new(AtomicBool::new(false)),
            dedup_web_job: std::sync::Mutex::new(None),
            web_server: std::sync::Mutex::new(None),
            web_server_lock: Mutex::new(()),
            local_media_server: std::sync::Mutex::new(None),
            local_media_lock: Mutex::new(()),
            mcp_server: std::sync::Mutex::new(None),
            mcp_server_last_error: std::sync::Mutex::new(None),
            mcp_server_lock: Mutex::new(()),
            yt_embed: std::sync::Mutex::new(None),
            yt_embed_lock: Mutex::new(()),
            embeddings,
            media_cache,
            prefetch_running: Arc::new(AtomicBool::new(false)),
            unread_surfaces: Arc::new(UnreadSurfaceCoordinator::default()),
            close_to_tray: AtomicBool::new(DEFAULT_CLOSE_TO_TRAY),
            quitting: AtomicBool::new(false),
        }
    }

    /// Whether closing the main window should hide it to the system tray.
    pub fn close_to_tray_enabled(&self) -> bool {
        self.close_to_tray.load(Ordering::Acquire)
    }

    /// Update the cached `close_to_tray` preference.
    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::Release);
    }

    /// Whether an explicit application quit has been requested.
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::Acquire)
    }

    /// Mark the application as explicitly quitting so subsequent window close
    /// events are never intercepted.
    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::Release);
    }

    /// Decide whether a `WindowEvent::CloseRequested` on the main window should
    /// be intercepted and hidden to the system tray.
    pub fn should_hide_on_close_request(&self) -> bool {
        should_hide_on_close_request(self.close_to_tray_enabled(), self.is_quitting())
    }

    /// Return `true` while any interactive AI chat, summary, or manual
    /// briefing stream is in flight so background scheduled briefings can
    /// defer without starving interactive sessions.
    pub fn has_active_interactive_ai_run(&self) -> bool {
        let map = self.ai_cancels.lock().unwrap_or_else(|e| e.into_inner());
        !map.is_empty()
    }

    /// Schedule a trailing coalesced refresh of the Dock badge and menu-bar
    /// tray without blocking the caller (used by `mark_read`).
    pub fn schedule_unread_surfaces(&self, app: AppHandle) {
        let db = self.db.clone();
        let app_badge = app.clone();
        let app_tray = app;
        self.unread_surfaces.schedule_with(
            move || async move { read_unread_surface_snapshot(&db).await },
            move |unread, notify_badge| {
                crate::notify::apply_badge(&app_badge, unread, notify_badge)
            },
            move |lang, unread, last| crate::tray::apply(&app_tray, lang, unread, last),
        );
    }

    /// Cancel any pending trailing refresh and immediately update both unread
    /// surfaces from a single `DbPool::read` call (used by bulk actions such as
    /// `mark_all_read`, feed refreshes, and language changes).
    pub async fn flush_unread_surfaces(&self, app: &AppHandle) {
        let db = self.db.clone();
        self.unread_surfaces
            .flush_with(
                move || async move { read_unread_surface_snapshot(&db).await },
                |unread, notify_badge| crate::notify::apply_badge(app, unread, notify_badge),
                |lang, unread, last| crate::tray::apply(app, lang, unread, last),
            )
            .await;
    }

    pub fn register_ai_run(&self, run_id: &str, session_id: Option<&str>) -> Arc<CancelSignal> {
        let sig = Arc::new(CancelSignal::new());
        let mut map = self.ai_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((prev, _)) = map.insert(
            run_id.to_string(),
            (Arc::clone(&sig), session_id.map(String::from)),
        ) {
            prev.cancel();
        }
        sig
    }

    pub fn cancel_ai_run(&self, run_id: &str) {
        if let Some((sig, _)) = self
            .ai_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
        {
            sig.cancel();
        }
    }

    pub fn cancel_ai_session_runs(&self, session_id: &str) {
        let map = self.ai_cancels.lock().unwrap_or_else(|e| e.into_inner());
        for (sig, sid) in map.values() {
            if sid.as_deref() == Some(session_id) {
                sig.cancel();
            }
        }
    }

    pub fn finish_ai_run(&self, run_id: &str, sig: &Arc<CancelSignal>) {
        let mut map = self.ai_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((current, _)) = map.get(run_id) {
            if Arc::ptr_eq(current, sig) {
                map.remove(run_id);
            }
        }
    }

    pub fn register_asr_run(&self, run_id: &str) -> Arc<CancelSignal> {
        let sig = Arc::new(CancelSignal::new());
        let mut map = self.asr_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = map.insert(run_id.to_string(), Arc::clone(&sig)) {
            prev.cancel();
        }
        sig
    }

    pub fn cancel_asr_run(&self, run_id: &str) {
        if let Some(sig) = self
            .asr_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
        {
            sig.cancel();
        }
    }

    pub fn finish_asr_run(&self, run_id: &str, sig: &Arc<CancelSignal>) {
        let mut map = self.asr_cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(current) = map.get(run_id) {
            if Arc::ptr_eq(current, sig) {
                map.remove(run_id);
            }
        }
    }

    pub fn register_podcast_download(&self, article_id: i64) -> Arc<CancelSignal> {
        let sig = Arc::new(CancelSignal::new());
        let mut map = self
            .podcast_download_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = map.insert(article_id, Arc::clone(&sig)) {
            prev.cancel();
        }
        sig
    }

    pub fn cancel_podcast_download(&self, article_id: i64) {
        if let Some(sig) = self
            .podcast_download_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&article_id)
        {
            sig.cancel();
        }
    }

    pub fn finish_podcast_download(&self, article_id: i64, sig: &Arc<CancelSignal>) {
        let mut map = self
            .podcast_download_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(current) = map.get(&article_id) {
            if Arc::ptr_eq(current, sig) {
                map.remove(&article_id);
            }
        }
    }

    pub fn register_translation_run(&self, article_id: i64) -> Arc<CancelSignal> {
        let sig = Arc::new(CancelSignal::new());
        let mut map = self
            .translation_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = map.insert(article_id, Arc::clone(&sig)) {
            prev.cancel();
        }
        sig
    }

    pub fn cancel_translation_run(&self, article_id: i64) -> bool {
        if let Some(sig) = self
            .translation_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&article_id)
        {
            sig.cancel();
            true
        } else {
            false
        }
    }

    pub fn finish_translation_run(&self, article_id: i64, sig: &Arc<CancelSignal>) {
        let mut map = self
            .translation_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(current) = map.get(&article_id) {
            if Arc::ptr_eq(current, sig) {
                map.remove(&article_id);
            }
        }
    }

    /// Stash a deep-link URL that arrived before the webview could receive it,
    /// so the frontend can pick it up once mounted. The most recent link wins —
    /// the user only acts on one Add-feed dialog at a time.
    pub fn set_pending_deep_link(&self, url: String) {
        *self
            .pending_deep_link
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(url);
    }

    /// Take the buffered deep-link URL, if any, clearing it so it is delivered
    /// exactly once.
    pub fn take_pending_deep_link(&self) -> Option<String> {
        self.pending_deep_link
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Stash a `papr://clip` URL that arrived before the webview mounted.
    pub fn set_pending_clip_link(&self, url: String) {
        *self
            .pending_clip_link
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(url);
    }

    /// Take the buffered `papr://clip` URL, clearing it so it runs once.
    pub fn take_pending_clip_link(&self) -> Option<String> {
        self.pending_clip_link
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Clone the current HTTP client out for use.
    ///
    /// The lock is never held across an `.await`, but a panic elsewhere could
    /// still poison it. The guarded `Client` is `Arc`-backed and immutable, so
    /// poisoning carries no torn state — recover the guard rather than
    /// propagating the panic and taking the whole backend down.
    pub fn http(&self) -> Client {
        self.http.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Swap in a freshly built HTTP client (e.g. after a proxy/timeout change).
    pub fn set_http(&self, client: Client) {
        *self.http.write().unwrap_or_else(|e| e.into_inner()) = client;
    }

    /// Clone the current cookie-less, proxy-aware image HTTP client out for use.
    pub fn image_http(&self) -> Client {
        self.image_http
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Swap in a freshly built image HTTP client (e.g. after a proxy change).
    pub fn set_image_http(&self, client: Client) {
        *self.image_http.write().unwrap_or_else(|e| e.into_inner()) = client;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    fn temp_db_pool(name: &str) -> (DbPool, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "papr-state-test-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("papr.db");
        let pool = DbPool::open_with_readers(&path, 2).unwrap();
        (pool, dir)
    }

    async fn seed_unread_articles(pool: &DbPool, count: usize) -> Vec<i64> {
        pool.write(move |conn| {
            conn.execute(
                "INSERT INTO feeds (feed_url, title) VALUES ('https://example.com/rss', 'Test Feed')",
                [],
            )
            .unwrap();
            let feed_id = conn.last_insert_rowid();
            let mut ids = Vec::with_capacity(count);
            for i in 0..count {
                conn.execute(
                    "INSERT INTO articles (feed_id, guid, title, is_read) VALUES (?1, ?2, ?3, 0)",
                    rusqlite::params![feed_id, format!("guid-{i}"), format!("Article {i}")],
                )
                .unwrap();
                ids.push(conn.last_insert_rowid());
            }
            ids
        })
        .await
    }

    #[tokio::test]
    async fn burst_of_20_read_mutations_coalesces_to_one_snapshot_read_and_one_tray_update() {
        let coord = Arc::new(UnreadSurfaceCoordinator::new(Duration::from_millis(40)));
        let read_calls = Arc::new(AtomicUsize::new(0));
        let badge_calls = Arc::new(AtomicUsize::new(0));
        let tray_calls = Arc::new(AtomicUsize::new(0));
        let last_unread = Arc::new(std::sync::Mutex::new(None::<i64>));

        for remaining in (0..20).rev() {
            let rc = Arc::clone(&read_calls);
            let bc = Arc::clone(&badge_calls);
            let tc = Arc::clone(&tray_calls);
            let lu = Arc::clone(&last_unread);
            coord.schedule_with(
                move || async move {
                    rc.fetch_add(1, Ordering::SeqCst);
                    UnreadSurfaceSnapshot {
                        unread: remaining,
                        notify_badge: true,
                        lang: "en".to_string(),
                        latest_fetch: Some("2026-01-01 00:00:00".to_string()),
                    }
                },
                move |unread, _notify| {
                    bc.fetch_add(1, Ordering::SeqCst);
                    *lu.lock().unwrap() = Some(unread);
                },
                move |_lang, _unread, _last| {
                    tc.fetch_add(1, Ordering::SeqCst);
                },
            );
        }

        // Scheduling must return immediately without awaiting the refresh.
        assert_eq!(read_calls.load(Ordering::SeqCst), 0);
        assert_eq!(tray_calls.load(Ordering::SeqCst), 0);

        tokio::time::sleep(Duration::from_millis(90)).await;

        assert_eq!(read_calls.load(Ordering::SeqCst), 1);
        assert_eq!(badge_calls.load(Ordering::SeqCst), 1);
        assert_eq!(tray_calls.load(Ordering::SeqCst), 1);
        assert_eq!(*last_unread.lock().unwrap(), Some(0));
    }

    #[tokio::test]
    async fn immediate_flush_cancels_pending_trailing_refresh() {
        let coord = Arc::new(UnreadSurfaceCoordinator::new(Duration::from_millis(50)));
        let read_calls = Arc::new(AtomicUsize::new(0));
        let tray_calls = Arc::new(AtomicUsize::new(0));

        {
            let rc = Arc::clone(&read_calls);
            let tc = Arc::clone(&tray_calls);
            coord.schedule_with(
                move || async move {
                    rc.fetch_add(1, Ordering::SeqCst);
                    UnreadSurfaceSnapshot {
                        unread: 10,
                        notify_badge: true,
                        lang: "en".to_string(),
                        latest_fetch: None,
                    }
                },
                |_, _| {},
                move |_, _, _| {
                    tc.fetch_add(1, Ordering::SeqCst);
                },
            );
        }

        // Immediate flush (e.g. `mark_all_read`) supersedes the pending timer.
        coord
            .flush_with(
                || {
                    let rc = Arc::clone(&read_calls);
                    async move {
                        rc.fetch_add(1, Ordering::SeqCst);
                        UnreadSurfaceSnapshot {
                            unread: 0,
                            notify_badge: true,
                            lang: "en".to_string(),
                            latest_fetch: None,
                        }
                    }
                },
                |_, _| {},
                |_, _, _| {
                    tray_calls.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await;

        assert_eq!(read_calls.load(Ordering::SeqCst), 1);
        assert_eq!(tray_calls.load(Ordering::SeqCst), 1);

        // Wait past the original debounce delay to ensure the cancelled timer does not fire.
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(read_calls.load(Ordering::SeqCst), 1);
        assert_eq!(tray_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn skips_tray_rebuild_when_count_language_and_timestamp_are_unchanged() {
        let coord = UnreadSurfaceCoordinator::new(Duration::from_millis(20));
        let tray_calls = Arc::new(AtomicUsize::new(0));

        // Seed initial tray state matching startup `tray::build`.
        coord.record_tray_snapshot(TraySnapshot {
            unread: 5,
            lang: "en".to_string(),
            latest_fetch: Some("2026-01-01 00:00:00".to_string()),
        });

        // Identical snapshot skips tray rebuild.
        coord
            .flush_with(
                || async {
                    UnreadSurfaceSnapshot {
                        unread: 5,
                        notify_badge: true,
                        lang: "en".to_string(),
                        latest_fetch: Some("2026-01-01 00:00:00".to_string()),
                    }
                },
                |_, _| {},
                |_, _, _| {
                    tray_calls.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await;
        assert_eq!(tray_calls.load(Ordering::SeqCst), 0);

        // Language change triggers a tray rebuild even with the same unread count.
        coord
            .flush_with(
                || async {
                    UnreadSurfaceSnapshot {
                        unread: 5,
                        notify_badge: true,
                        lang: "ja".to_string(),
                        latest_fetch: Some("2026-01-01 00:00:00".to_string()),
                    }
                },
                |_, _| {},
                |_, _, _| {
                    tray_calls.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await;
        assert_eq!(tray_calls.load(Ordering::SeqCst), 1);

        // Timestamp change triggers a tray rebuild.
        coord
            .flush_with(
                || async {
                    UnreadSurfaceSnapshot {
                        unread: 5,
                        notify_badge: true,
                        lang: "ja".to_string(),
                        latest_fetch: Some("2026-01-01 00:05:00".to_string()),
                    }
                },
                |_, _| {},
                |_, _, _| {
                    tray_calls.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await;
        assert_eq!(tray_calls.load(Ordering::SeqCst), 2);
    }

    /// Integration / benchmark test comparing baseline (per-article synchronous
    /// badge + tray refreshes running two `count_unread` queries and a tray
    /// rebuild on every `mark_read`) vs post-fix (decoupled `mark_read` write +
    /// coalesced `UnreadSurfaceCoordinator` with a single combined read) across
    /// a 20-article triage burst.
    #[tokio::test]
    async fn triage_burst_20_articles_benchmark_reduces_sqlite_reads_tray_rebuilds_and_ipc_latency()
    {
        // Take the best of three rounds so a scheduler pause on a loaded CI
        // runner cannot turn the wall-clock comparison into a flake. The
        // deterministic work counts are asserted on every round.
        let mut best_baseline = Duration::MAX;
        let mut best_optimized = Duration::MAX;
        for _round in 0..3 {
            let (baseline_pool, baseline_dir) = temp_db_pool("baseline");
            let (optimized_pool, optimized_dir) = temp_db_pool("optimized");
            let baseline_ids = seed_unread_articles(&baseline_pool, 20).await;
            let optimized_ids = seed_unread_articles(&optimized_pool, 20).await;

            // ── Baseline: each `mark_read` awaits two separate `DbPool::read`
            //    checkouts (`notify::update_badge` + `tray::refresh`) and a tray rebuild.
            let baseline_count_reads = Arc::new(AtomicUsize::new(0));
            let baseline_tray_rebuilds = Arc::new(AtomicUsize::new(0));
            let baseline_start = Instant::now();
            for id in baseline_ids {
                baseline_pool
                    .write(move |conn| db::set_read(conn, id, true))
                    .await
                    .unwrap();
                // Simulate `notify::update_badge` DB checkout.
                let _badge = baseline_pool
                    .read(|conn| {
                        let enabled = db::setting_flag(conn, "notify_badge", true);
                        if enabled {
                            db::count_unread(conn).unwrap_or(0)
                        } else {
                            0
                        }
                    })
                    .await;
                baseline_count_reads.fetch_add(1, Ordering::SeqCst);
                // Simulate `tray::refresh` second DB checkout + main-thread menu rebuild.
                let _tray = baseline_pool
                    .read(|conn| {
                        (
                            db::get_setting(conn, "language")
                                .ok()
                                .flatten()
                                .unwrap_or_default(),
                            db::count_unread(conn).unwrap_or(0),
                            db::latest_fetch(conn).ok().flatten(),
                        )
                    })
                    .await;
                baseline_count_reads.fetch_add(1, Ordering::SeqCst);
                // Simulate minimal main-thread tray menu rebuild cost.
                tokio::time::sleep(Duration::from_millis(1)).await;
                baseline_tray_rebuilds.fetch_add(1, Ordering::SeqCst);
            }
            let baseline_elapsed = baseline_start.elapsed();

            // ── Post-fix: `mark_read` writes to SQLite and schedules coalesced refresh.
            let coord = Arc::new(UnreadSurfaceCoordinator::new(Duration::from_millis(40)));
            let optimized_count_reads = Arc::new(AtomicUsize::new(0));
            let optimized_tray_rebuilds = Arc::new(AtomicUsize::new(0));
            let final_unread = Arc::new(std::sync::Mutex::new(None::<i64>));
            let optimized_start = Instant::now();
            for id in optimized_ids {
                optimized_pool
                    .write(move |conn| db::set_read(conn, id, true))
                    .await
                    .unwrap();
                let db = optimized_pool.clone();
                let reads = Arc::clone(&optimized_count_reads);
                let trays = Arc::clone(&optimized_tray_rebuilds);
                let fu = Arc::clone(&final_unread);
                coord.schedule_with(
                    move || async move {
                        let snap = read_unread_surface_snapshot(&db).await;
                        reads.fetch_add(1, Ordering::SeqCst);
                        snap
                    },
                    move |unread, _| {
                        *fu.lock().unwrap() = Some(unread);
                    },
                    move |_, _, _| {
                        trays.fetch_add(1, Ordering::SeqCst);
                    },
                );
            }
            let optimized_ipc_elapsed = optimized_start.elapsed();

            // Wait for the trailing background refresh to settle once. A fixed
            // sleep flakes on loaded CI runners when the debounce task is delayed;
            // poll until both callbacks have run (bounded so a real failure still
            // fails the test instead of hanging).
            let settle_deadline = Instant::now() + Duration::from_secs(5);
            while (final_unread.lock().unwrap().is_none()
                || optimized_tray_rebuilds.load(Ordering::SeqCst) == 0)
                && Instant::now() < settle_deadline
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            let baseline_reads = baseline_count_reads.load(Ordering::SeqCst);
            let optimized_reads = optimized_count_reads.load(Ordering::SeqCst);
            let baseline_trays = baseline_tray_rebuilds.load(Ordering::SeqCst);
            let optimized_trays = optimized_tray_rebuilds.load(Ordering::SeqCst);

            assert_eq!(
                baseline_reads, 40,
                "baseline should run 2 unread queries per article"
            );
            assert_eq!(
                optimized_reads, 1,
                "post-fix must run at most 1 combined unread query"
            );
            assert_eq!(
                baseline_trays, 20,
                "baseline should rebuild tray per article"
            );
            assert_eq!(
                optimized_trays, 1,
                "post-fix must trigger at most 1 tray rebuild"
            );
            assert_eq!(*final_unread.lock().unwrap(), Some(0));
            best_baseline = best_baseline.min(baseline_elapsed);
            best_optimized = best_optimized.min(optimized_ipc_elapsed);

            let _ = std::fs::remove_dir_all(&baseline_dir);
            let _ = std::fs::remove_dir_all(&optimized_dir);
        }
        assert!(
            best_optimized < best_baseline,
            "expected best post-fix IPC latency ({best_optimized:?}) < best baseline ({best_baseline:?})"
        );
    }

    #[test]
    fn close_to_tray_decision_respects_preference_and_explicit_quit() {
        assert!(should_hide_on_close_request(true, false));
        assert!(!should_hide_on_close_request(false, false));
        assert!(!should_hide_on_close_request(true, true));
        assert!(!should_hide_on_close_request(false, true));
    }

    #[test]
    fn parse_close_to_tray_value_handles_defaults_and_flags() {
        assert_eq!(parse_close_to_tray_value(None), DEFAULT_CLOSE_TO_TRAY);
        assert!(parse_close_to_tray_value(Some("1")));
        assert!(parse_close_to_tray_value(Some("true")));
        assert!(!parse_close_to_tray_value(Some("0")));
        assert!(!parse_close_to_tray_value(Some("false")));
        assert!(!parse_close_to_tray_value(Some("")));
    }

    #[tokio::test]
    async fn close_to_tray_setting_persists_and_resets_in_db() {
        let (pool, dir) = temp_db_pool("close-to-tray");

        let default_val = pool
            .read(|conn| db::setting_flag(conn, SETTING_CLOSE_TO_TRAY, DEFAULT_CLOSE_TO_TRAY))
            .await;
        assert!(default_val);

        pool.write(|conn| db::set_setting(conn, SETTING_CLOSE_TO_TRAY, "0").unwrap())
            .await;
        let disabled_val = pool
            .read(|conn| db::setting_flag(conn, SETTING_CLOSE_TO_TRAY, DEFAULT_CLOSE_TO_TRAY))
            .await;
        assert!(!disabled_val);

        pool.write(|conn| db::set_setting(conn, SETTING_CLOSE_TO_TRAY, "1").unwrap())
            .await;
        let enabled_val = pool
            .read(|conn| db::setting_flag(conn, SETTING_CLOSE_TO_TRAY, DEFAULT_CLOSE_TO_TRAY))
            .await;
        assert!(enabled_val);

        pool.write(|conn| db::reset_settings(conn).unwrap()).await;
        let after_reset = pool
            .read(|conn| db::setting_flag(conn, SETTING_CLOSE_TO_TRAY, DEFAULT_CLOSE_TO_TRAY))
            .await;
        assert_eq!(after_reset, DEFAULT_CLOSE_TO_TRAY);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn translation_cancel_table_replaces_cancels_and_guards_cleanup() {
        let map: std::sync::Mutex<HashMap<i64, Arc<CancelSignal>>> =
            std::sync::Mutex::new(HashMap::new());

        let register = |article_id: i64| -> Arc<CancelSignal> {
            let sig = Arc::new(CancelSignal::new());
            let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = guard.insert(article_id, Arc::clone(&sig)) {
                prev.cancel();
            }
            sig
        };
        let cancel = |article_id: i64| -> bool {
            if let Some(sig) = map
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&article_id)
            {
                sig.cancel();
                true
            } else {
                false
            }
        };
        let finish = |article_id: i64, sig: &Arc<CancelSignal>| {
            let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(current) = guard.get(&article_id) {
                if Arc::ptr_eq(current, sig) {
                    guard.remove(&article_id);
                }
            }
        };

        assert!(!cancel(99));
        let first = register(42);
        assert!(!first.is_cancelled());

        // Replacing the run for the same article cancels the previous signal.
        let second = register(42);
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());

        // Finishing the stale run must not remove the active replacement.
        finish(42, &first);
        assert!(cancel(42));
        assert!(second.is_cancelled());

        // Finishing the active run removes the entry cleanly.
        finish(42, &second);
        assert!(!cancel(42));
    }
}
