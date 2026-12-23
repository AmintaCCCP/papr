//! Shared lifecycle, port validation, and shutdown helpers for Tauri-managed
//! background HTTP servers (`web_server` and `mcp_server`).

use crate::db;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::sync::watch;

/// Minimum allowed non-privileged TCP port for user-configured local servers.
pub const MIN_USER_PORT: u16 = 1024;

static NEXT_SERVER_ID: AtomicU64 = AtomicU64::new(1);

/// Allocate a globally unique, monotonically increasing server instance ID.
pub fn next_server_id() -> u64 {
    NEXT_SERVER_ID.fetch_add(1, Ordering::Relaxed)
}

/// Shared lifecycle state for a managed Tauri background HTTP server.
pub struct ManagedServerHandle {
    pub id: u64,
    pub port: u16,
    shutdown: watch::Sender<bool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl ManagedServerHandle {
    /// Wrap a spawned server task and its shutdown channel into a managed handle.
    pub fn new(
        id: u64,
        port: u16,
        shutdown: watch::Sender<bool>,
        join: tauri::async_runtime::JoinHandle<()>,
    ) -> Self {
        Self {
            id,
            port,
            shutdown,
            join: Some(join),
        }
    }

    /// Signal the server task to shut down without awaiting completion.
    pub fn signal_shutdown(&self) {
        let _ = self.shutdown.send(true);
    }

    /// Signal the server task to shut down and await its completion.
    pub async fn stop_await(mut self) {
        let _ = self.shutdown.send(true);
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

/// Trait implemented by server handle wrappers that compose a
/// [`ManagedServerHandle`].
pub trait HasManagedServerHandle {
    fn managed(&self) -> &ManagedServerHandle;
    fn into_managed(self) -> ManagedServerHandle;
}

impl HasManagedServerHandle for ManagedServerHandle {
    fn managed(&self) -> &ManagedServerHandle {
        self
    }

    fn into_managed(self) -> ManagedServerHandle {
        self
    }
}

/// Validate an optional user-supplied port, falling back to `default_port` if
/// missing or below [`MIN_USER_PORT`] (`1024`).
pub fn resolve_port(port: Option<u16>, default_port: u16) -> u16 {
    port.filter(|&p| p >= MIN_USER_PORT).unwrap_or(default_port)
}

/// Read a saved TCP port setting from SQLite, validating `>= 1024` and falling
/// back to `default_port` if missing, unparseable, or privileged.
pub fn read_saved_port_setting(
    conn: &rusqlite::Connection,
    setting_key: &str,
    default_port: u16,
) -> u16 {
    db::get_setting(conn, setting_key)
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p >= MIN_USER_PORT)
        .unwrap_or(default_port)
}

/// Clear the stored server handle slot only if its instance ID matches
/// `expected_id`, preventing a stopping task from clobbering a newer server.
pub fn clear_if_matching_id<T: HasManagedServerHandle>(
    slot: &Mutex<Option<T>>,
    expected_id: u64,
) -> bool {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if guard
        .as_ref()
        .is_some_and(|h| h.managed().id == expected_id)
    {
        guard.take();
        true
    } else {
        false
    }
}

/// Take the server handle out of `slot`, signal shutdown, and await its task.
pub async fn stop_handle_await<T: HasManagedServerHandle>(slot: &Mutex<Option<T>>) {
    let handle = {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(h) = handle {
        h.into_managed().stop_await().await;
    }
}

/// Take the server handle out of `slot` and synchronously signal shutdown
/// without awaiting task completion (used during synchronous app exit).
pub fn stop_handle_sync<T: HasManagedServerHandle>(slot: &Mutex<Option<T>>) {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(h) = guard.take() {
        h.managed().signal_shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    fn open_test_conn() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().expect("open in-memory db");
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .expect("create settings table");
        conn
    }

    #[test]
    fn next_server_id_is_strictly_increasing() {
        let a = next_server_id();
        let b = next_server_id();
        let c = next_server_id();
        assert!(a < b && b < c);
    }

    #[test]
    fn resolve_port_validates_min_port_and_falls_back() {
        assert_eq!(resolve_port(None, 14320), 14320);
        assert_eq!(resolve_port(Some(0), 14320), 14320);
        assert_eq!(resolve_port(Some(80), 14320), 14320);
        assert_eq!(resolve_port(Some(1023), 14320), 14320);
        assert_eq!(resolve_port(Some(1024), 14320), 1024);
        assert_eq!(resolve_port(Some(14321), 14320), 14321);
    }

    #[test]
    fn read_saved_port_setting_validates_and_falls_back() {
        let conn = open_test_conn();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            14320
        );

        db::set_setting(&conn, "web_server_port", "not-a-port").unwrap();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            14320
        );

        db::set_setting(&conn, "web_server_port", "80").unwrap();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            14320
        );

        db::set_setting(&conn, "web_server_port", "1023").unwrap();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            14320
        );

        db::set_setting(&conn, "web_server_port", "1024").unwrap();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            1024
        );

        db::set_setting(&conn, "web_server_port", "15000").unwrap();
        assert_eq!(
            read_saved_port_setting(&conn, "web_server_port", 14320),
            15000
        );
    }

    #[tokio::test]
    async fn clear_if_matching_id_guards_against_stale_cleanup() {
        let id1 = next_server_id();
        let id2 = next_server_id();
        let (tx, _rx) = watch::channel(false);
        let join = tauri::async_runtime::spawn(async {});
        let slot = Mutex::new(Some(ManagedServerHandle::new(id2, 14320, tx, join)));

        // Stale task with id1 must not clear the newer id2 handle.
        assert!(!clear_if_matching_id(&slot, id1));
        assert!(slot.lock().unwrap().is_some());

        // Matching id2 clears the slot.
        assert!(clear_if_matching_id(&slot, id2));
        assert!(slot.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn stop_handle_await_signals_shutdown_and_awaits_task() {
        let (tx, mut rx) = watch::channel(false);
        let completed = Arc::new(AtomicBool::new(false));
        let completed_task = Arc::clone(&completed);

        let join = tauri::async_runtime::spawn(async move {
            let _ = rx.wait_for(|v| *v).await;
            completed_task.store(true, Ordering::SeqCst);
        });

        let slot = Mutex::new(Some(ManagedServerHandle::new(
            next_server_id(),
            14321,
            tx,
            join,
        )));

        stop_handle_await(&slot).await;
        assert!(slot.lock().unwrap().is_none());
        assert!(completed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn stop_handle_sync_signals_shutdown_and_clears_slot() {
        let (tx, rx) = watch::channel(false);
        let join = tauri::async_runtime::spawn(async {});
        let slot = Mutex::new(Some(ManagedServerHandle::new(
            next_server_id(),
            14320,
            tx,
            join,
        )));

        stop_handle_sync(&slot);
        assert!(slot.lock().unwrap().is_none());
        assert!(*rx.borrow());
    }
}
