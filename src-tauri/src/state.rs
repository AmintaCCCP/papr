//! Shared application state, registered via `Builder::manage` and injected into
//! commands as `tauri::State<AppState>`.

use papr_core::ai::CancelSignal;
use papr_core::embeddings::EmbeddingManager;
use papr_core::ingestion::rsshub::engine::EngineManager;
use reqwest::Client;
use rusqlite::Connection;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::Mutex;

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
}

pub struct AppState {
    /// The writer SQLite connection, guarded by an async mutex. All mutations
    /// and the background scheduler hold this exclusively; access is short and
    /// synchronous, so the lock is never held across `.await`.
    pub db: Mutex<Connection>,
    /// A small pool of read-only connections for UI queries. Under WAL these
    /// run concurrently with the writer (and each other), so the interface
    /// stays responsive while a background refresh is writing.
    readers: Vec<Mutex<Connection>>,
    /// Round-robin cursor into `readers`, so concurrent reads spread across
    /// the pool instead of contending on one connection.
    next_reader: AtomicUsize,
    /// Shared HTTP client (connection pooling) for all feed fetching. Held
    /// behind an `RwLock` so the network settings (proxy, timeout) can rebuild
    /// it without an app restart. The lock is only ever held to clone the
    /// (cheap, `Arc`-backed) client out — never across an `.await`.
    pub http: RwLock<Client>,
    /// Held for the duration of a `refresh_all` run. The manual refresh
    /// command and the periodic scheduler can otherwise fire concurrently —
    /// `try_lock` lets a second run bow out instead of duplicating the work.
    pub refresh_lock: Mutex<()>,
    /// The local RSSHub engine manager (route marketplace). The root lives in
    /// the app data dir next to the database. Shared with the refresh
    /// scheduler so rsshub feeds poll through the same engine instance.
    pub engine: Arc<EngineManager>,
    /// A `papr://subscribe` URL delivered before the webview registered its
    /// `deep-link-subscribe` listener — typically a cold-start launch where the
    /// link arrives during `setup()`. The frontend drains this once on mount
    /// (`take_pending_deep_link`); a live link, arriving after the listener
    /// exists, is emitted directly and never lands here.
    pending_deep_link: std::sync::Mutex<Option<String>>,
    /// Active AI streaming runs, keyed by frontend run_id, storing the
    /// wakeable cancel signal and optional session_id so deleting a session
    /// cancels any in-flight run for it and duplicate run_ids never clobber
    /// each other on cleanup.
    ai_cancels: std::sync::Mutex<HashMap<String, (Arc<CancelSignal>, Option<String>)>>,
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
    /// Offline embedding engine + model download/status. Shared with the
    /// background indexer and every search/related command.
    pub embeddings: Arc<EmbeddingManager>,
}

impl AppState {
    /// Build the shared state. `readers` must be non-empty.
    pub fn new(
        db: Connection,
        readers: Vec<Connection>,
        http: Client,
        engine: Arc<EngineManager>,
        embeddings: Arc<EmbeddingManager>,
    ) -> Self {
        assert!(
            !readers.is_empty(),
            "read pool must have at least one connection"
        );
        Self {
            db: Mutex::new(db),
            readers: readers.into_iter().map(Mutex::new).collect(),
            next_reader: AtomicUsize::new(0),
            http: RwLock::new(http),
            refresh_lock: Mutex::new(()),
            engine,
            pending_deep_link: std::sync::Mutex::new(None),
            ai_cancels: std::sync::Mutex::new(HashMap::new()),
            dedup_running: Arc::new(AtomicBool::new(false)),
            dedup_web_job: std::sync::Mutex::new(None),
            web_server: std::sync::Mutex::new(None),
            web_server_lock: Mutex::new(()),
            embeddings,
        }
    }

    pub fn register_ai_run(&self, run_id: &str, session_id: Option<&str>) -> Arc<CancelSignal> {
        let sig = Arc::new(CancelSignal::new());
        let mut map = self
            .ai_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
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
        let map = self
            .ai_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (sig, sid) in map.values() {
            if sid.as_deref() == Some(session_id) {
                sig.cancel();
            }
        }
    }

    pub fn finish_ai_run(&self, run_id: &str, sig: &Arc<CancelSignal>) {
        let mut map = self
            .ai_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some((current, _)) = map.get(run_id) {
            if Arc::ptr_eq(current, sig) {
                map.remove(run_id);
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

    /// Acquire a read-only connection from the pool (round-robin). Use this for
    /// every UI query; reserve `db` for writes so reads never block on the
    /// background refresh.
    pub async fn read(&self) -> tokio::sync::MutexGuard<'_, Connection> {
        let i = self.next_reader.fetch_add(1, Ordering::Relaxed) % self.readers.len();
        self.readers[i].lock().await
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
}
