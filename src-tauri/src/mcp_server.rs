//! Embedded local MCP Streamable HTTP server managed by the Papr desktop app.
//!
//! Reuses `papr_core::mcp::http` (the exact same MCP JSON-RPC 2.0 handlers,
//! tools, resources, and DNS-rebinding protections as `papr mcp --transport http`)
//! while sharing the desktop app's `EmbeddingManager`, database path, and
//! clean startup/shutdown lifecycle (mirroring `web_server.rs`).

use crate::db;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use papr_core::mcp::http::{
    bind_http, format_endpoint_url, McpHttpConfig, DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT,
};
use papr_core::mcp::McpConfig;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use tokio::sync::watch;

pub const DEFAULT_PORT: u16 = DEFAULT_HTTP_PORT;
pub const DEFAULT_HOST: &str = DEFAULT_HTTP_HOST;

static NEXT_MCP_SERVER_ID: AtomicU64 = AtomicU64::new(1);

pub struct McpHttpServerHandle {
    pub id: u64,
    pub port: u16,
    pub allow_writes: bool,
    shutdown: watch::Sender<bool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpServerStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub allow_writes: bool,
    pub last_error: Option<String>,
}

fn build_status(
    running: bool,
    port: u16,
    allow_writes: bool,
    last_error: Option<String>,
) -> McpHttpServerStatus {
    McpHttpServerStatus {
        running,
        host: DEFAULT_HOST.to_string(),
        port,
        url: format_endpoint_url(DEFAULT_HOST, port),
        allow_writes,
        last_error,
    }
}

pub(crate) fn set_last_error(state: &AppState, err: Option<String>) {
    let mut guard = state
        .mcp_server_last_error
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = err;
}

pub(crate) fn get_last_error(state: &AppState) -> Option<String> {
    let guard = state
        .mcp_server_last_error
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.clone()
}

pub(crate) async fn local_http_context(state: &AppState) -> papr_core::mcp_setup::LocalHttpContext {
    let running = {
        let guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|h| (h.port, h.allow_writes))
    };
    if let Some((port, allow_writes)) = running {
        return papr_core::mcp_setup::LocalHttpContext {
            running: true,
            url: format_endpoint_url(DEFAULT_HOST, port),
            port,
            allow_writes,
        };
    }
    let (_, port, allow_writes) = state.db.read(read_saved_config).await;
    papr_core::mcp_setup::LocalHttpContext {
        running: false,
        url: format_endpoint_url(DEFAULT_HOST, port),
        port,
        allow_writes,
    }
}

pub(crate) fn read_saved_config(conn: &rusqlite::Connection) -> (bool, u16, bool) {
    let enabled = db::get_setting(conn, "mcp_http_enabled")
        .ok()
        .flatten()
        .as_deref()
        == Some("1");
    let port = db::get_setting(conn, "mcp_http_port")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p >= 1024)
        .unwrap_or(DEFAULT_PORT);
    let allow_writes = db::get_setting(conn, "mcp_http_allow_writes")
        .ok()
        .flatten()
        .as_deref()
        == Some("1");
    (enabled, port, allow_writes)
}

/// Start (or reuse) the embedded MCP HTTP server. Caller MUST hold `state.mcp_server_lock`.
pub(crate) async fn start_server_locked(
    app: &AppHandle,
    port: u16,
    allow_writes: bool,
) -> AppResult<McpHttpServerStatus> {
    let state = app.state::<AppState>();

    {
        let guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            if existing.port == port && existing.allow_writes == allow_writes {
                set_last_error(&state, None);
                return Ok(build_status(
                    true,
                    existing.port,
                    existing.allow_writes,
                    None,
                ));
            }
        }
    }

    let mcp_cfg = McpConfig {
        db_path: state.db_path.clone(),
        models_dir: state.models_dir.clone(),
        read_only: !allow_writes,
    };
    let http_cfg = McpHttpConfig {
        host: DEFAULT_HOST.to_string(),
        port,
    };

    // Reconfiguring the access mode on the same port must stop the existing
    // listener first: binding the replacement while it is still open would
    // fail with EADDRINUSE and leave the old mode running.
    let same_port_reconfigure = {
        let guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .is_some_and(|h| h.port == port && h.allow_writes != allow_writes)
    };
    if same_port_reconfigure {
        stop_server_await(app).await;
    }

    // Bind the new listener BEFORE tearing down any existing server so a bind
    // failure (e.g. port already in use) keeps the old server running.
    let bound = match bind_http(mcp_cfg, &http_cfg, Some(Arc::clone(&state.embeddings))).await {
        Ok(b) => b,
        Err(err) => {
            set_last_error(&state, Some(err.clone()));
            return Err(AppError::other(err));
        }
    };

    // Persist the desired state BEFORE switching listeners so runtime and saved
    // state remain consistent across restarts.
    let allow_writes_str = if allow_writes { "1" } else { "0" };
    state
        .db
        .write_mut(move |conn| -> AppResult<()> {
            let tx = conn.transaction()?;
            db::set_setting(&tx, "mcp_http_enabled", "1")?;
            db::set_setting(&tx, "mcp_http_port", &port.to_string())?;
            db::set_setting(&tx, "mcp_http_allow_writes", allow_writes_str)?;
            tx.commit()?;
            Ok(())
        })
        .await
        .inspect_err(|err| {
            set_last_error(&state, Some(err.to_string()));
        })?;

    stop_server_await(app).await;

    let server_id = NEXT_MCP_SERVER_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = watch::channel(false);
    let app_clone = app.clone();

    let join = tauri::async_runtime::spawn(async move {
        let serve_err = bound.serve(rx).await.err();
        let st = app_clone.state::<AppState>();
        if let Some(err) = serve_err {
            log::warn!("MCP HTTP server on port {port} exited with error: {err}");
            set_last_error(&st, Some(err));
        }
        let mut guard = st.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|h| h.id == server_id) {
            guard.take();
        }
        log::info!("MCP HTTP server on port {port} stopped");
    });

    {
        let mut guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(McpHttpServerHandle {
            id: server_id,
            port,
            allow_writes,
            shutdown: tx,
            join: Some(join),
        });
    }

    set_last_error(&state, None);
    Ok(build_status(true, port, allow_writes, None))
}

async fn stop_server_await(app: &AppHandle) {
    let handle = {
        let state = app.state::<AppState>();
        let mut guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(mut h) = handle {
        let _ = h.shutdown.send(true);
        if let Some(join) = h.join.take() {
            let _ = join.await;
        }
    }
}

pub fn stop_server_sync(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(h) = guard.take() {
        let _ = h.shutdown.send(true);
    }
}

#[tauri::command]
pub async fn mcp_http_status(state: State<'_, AppState>) -> AppResult<McpHttpServerStatus> {
    let running = {
        let guard = state.mcp_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|h| (h.port, h.allow_writes))
    };
    let last_error = get_last_error(&state);
    if let Some((port, allow_writes)) = running {
        return Ok(build_status(true, port, allow_writes, last_error));
    }
    let (_, port, allow_writes) = state.db.read(read_saved_config).await;
    Ok(build_status(false, port, allow_writes, last_error))
}

#[tauri::command]
pub async fn mcp_http_start(
    app: AppHandle,
    state: State<'_, AppState>,
    port: Option<u16>,
    allow_writes: bool,
) -> AppResult<McpHttpServerStatus> {
    let port = port.filter(|&p| p >= 1024).unwrap_or(DEFAULT_PORT);
    let _op = state.mcp_server_lock.lock().await;
    start_server_locked(&app, port, allow_writes).await
}

#[tauri::command]
pub async fn mcp_http_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<McpHttpServerStatus> {
    let _op = state.mcp_server_lock.lock().await;
    state
        .db
        .write(|conn| db::set_setting(conn, "mcp_http_enabled", "0"))
        .await?;
    stop_server_await(&app).await;
    set_last_error(&state, None);
    let (_, port, allow_writes) = state.db.read(read_saved_config).await;
    Ok(build_status(false, port, allow_writes, None))
}
