//! Shared Hyper HTTP/1.1 accept loop for embedded local HTTP servers.
//!
//! Used by the MCP Streamable HTTP server (`mcp::http`), the desktop app's LAN
//! mobile web server (`web_server::start_server_locked`), and the loopback
//! offline-podcast media server (`web_server::ensure_local_media_server`).
//!
//! Centralising the accept loop guarantees every embedded server gets:
//! - Bounded concurrent connections via a [`tokio::sync::Semaphore`]
//! - Linear backoff and hard exit on consecutive accept errors
//! - Graceful shutdown via [`tokio::sync::watch::Receiver<bool>`] (both on
//!   explicit `true` signal and when the sender is dropped)
//! - Properly configured [`hyper_util::rt::TokioTimer`] alongside
//!   `header_read_timeout` (Hyper panics on the first connection if a timeout
//!   is set without a timer)
//! - Per-connection shutdown propagation (including into handlers for streaming
//!   responses such as MCP SSE)

use http::{Request, Response};
use hyper::body::{Body, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};

/// Default maximum concurrent HTTP/1 connections per embedded server.
pub const DEFAULT_MAX_CONNECTIONS: usize = 64;
/// Default timeout for reading HTTP/1 request headers.
pub const DEFAULT_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
/// Default maximum consecutive `TcpListener::accept` errors before aborting.
pub const DEFAULT_MAX_CONSECUTIVE_ACCEPT_ERRORS: u32 = 8;

/// Configuration for [`serve_http1`].
#[derive(Clone, Debug)]
pub struct Http1ServerConfig {
    /// Human-readable service name used in log and error messages.
    pub name: &'static str,
    /// Maximum number of concurrent active TCP connections. Excess sockets are
    /// dropped immediately instead of queuing unbounded tasks.
    pub max_connections: usize,
    /// Maximum time allowed to read HTTP/1 request headers on a connection.
    pub header_read_timeout: Duration,
    /// Abort the accept loop with `Err` after this many consecutive accept
    /// errors.
    pub max_consecutive_accept_errors: u32,
}

impl Http1ServerConfig {
    /// Build a configuration with standard defaults (`64` max connections,
    /// `15s` header read timeout, `8` consecutive accept errors).
    pub fn new(name: &'static str) -> Self {
        Self {
            name,
            max_connections: DEFAULT_MAX_CONNECTIONS,
            header_read_timeout: DEFAULT_HEADER_READ_TIMEOUT,
            max_consecutive_accept_errors: DEFAULT_MAX_CONSECUTIVE_ACCEPT_ERRORS,
        }
    }
}

/// Accept HTTP/1.1 connections on `listener` until `shutdown` transitions to
/// `true` (or its sender is dropped), dispatching each request to `handler`.
///
/// Each request invocation also receives a cloned `watch::Receiver<bool>` so
/// streaming handlers (such as MCP SSE) can observe server shutdown.
pub async fn serve_http1<F, Fut, B, E>(
    listener: TcpListener,
    mut shutdown: watch::Receiver<bool>,
    config: Http1ServerConfig,
    handler: F,
) -> Result<(), String>
where
    F: Fn(Request<Incoming>, watch::Receiver<bool>) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Response<B>, E>> + Send + 'static,
    B: Body + Send + 'static,
    B::Data: Send,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    E: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let conn_slots = Arc::new(Semaphore::new(config.max_connections));
    let mut consecutive_errs: u32 = 0;

    loop {
        if *shutdown.borrow() {
            break;
        }
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, _peer)) => {
                        consecutive_errs = 0;
                        let permit = match conn_slots.clone().try_acquire_owned() {
                            Ok(permit) => permit,
                            Err(_) => {
                                log::debug!(
                                    "{} connection limit reached; dropping socket",
                                    config.name
                                );
                                drop(stream);
                                continue;
                            }
                        };
                        let io = TokioIo::new(stream);
                        let handler = handler.clone();
                        let mut conn_shutdown = shutdown.clone();
                        let header_read_timeout = config.header_read_timeout;
                        let server_name = config.name;
                        tokio::spawn(async move {
                            let _permit = permit; // released when the connection ends
                            let svc_shutdown = conn_shutdown.clone();
                            let svc = service_fn(move |req| {
                                handler(req, svc_shutdown.clone())
                            });
                            let conn = http1::Builder::new()
                                // hyper requires a timer before it accepts any
                                // timeout; without one, setting a timeout panics
                                // on the first connection.
                                .timer(TokioTimer::new())
                                .header_read_timeout(header_read_timeout)
                                .serve_connection(io, svc);
                            tokio::select! {
                                res = conn => {
                                    if let Err(err) = res {
                                        log::debug!("{server_name} connection closed: {err}");
                                    }
                                }
                                _ = conn_shutdown.wait_for(|shutting_down| *shutting_down) => {}
                            }
                        });
                    }
                    Err(err) => {
                        consecutive_errs += 1;
                        log::warn!("{} accept error ({consecutive_errs}): {err}", config.name);
                        if consecutive_errs >= config.max_consecutive_accept_errors {
                            return Err(format!("{} accept loop failed: {err}", config.name));
                        }
                        tokio::time::sleep(Duration::from_millis(
                            50 * u64::from(consecutive_errs),
                        ))
                        .await;
                    }
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use http::StatusCode;
    use http_body_util::Full;
    use std::convert::Infallible;
    use std::net::SocketAddr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio::sync::{oneshot, Notify};

    async fn bind_loopback() -> (TcpListener, SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        (listener, addr)
    }

    async fn send_raw_get(addr: SocketAddr, path: &str) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(addr).await?;
        let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).await?;
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }

    #[tokio::test]
    async fn serve_http1_handles_request_with_timer_and_shuts_down_cleanly() {
        let (listener, addr) = bind_loopback().await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let server = tokio::spawn(serve_http1(
            listener,
            shutdown_rx,
            Http1ServerConfig::new("test server"),
            |req, _shutdown| async move {
                let body = format!("hello {}", req.uri().path());
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Full::new(Bytes::from(body)))
                        .unwrap(),
                )
            },
        ));

        let resp = send_raw_get(addr, "/media/42")
            .await
            .expect("http request should succeed without timer panic");
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");
        assert!(resp.ends_with("hello /media/42"), "got: {resp}");

        let _ = shutdown_tx.send(true);
        let result = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit promptly on shutdown")
            .expect("server task should not panic");
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn serve_http1_enforces_header_read_timeout_without_panicking() {
        let (listener, addr) = bind_loopback().await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let mut cfg = Http1ServerConfig::new("timeout test");
        cfg.header_read_timeout = Duration::from_millis(100);

        let server = tokio::spawn(serve_http1(
            listener,
            shutdown_rx,
            cfg,
            |_req, _shutdown| async move {
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Full::new(Bytes::from_static(b"ok")))
                        .unwrap(),
                )
            },
        ));

        // Open a connection that sends an incomplete header and stalls.
        let mut slow = TcpStream::connect(addr).await.expect("connect slow");
        slow.write_all(b"GET /slow HTTP/1.1\r\n").await.unwrap();

        let mut buf = Vec::new();
        let read_res =
            tokio::time::timeout(Duration::from_secs(2), slow.read_to_end(&mut buf)).await;
        assert!(
            read_res.is_ok(),
            "slow connection should be closed by header_read_timeout"
        );

        // Server must still be alive and serving subsequent normal requests.
        let resp = send_raw_get(addr, "/after-timeout")
            .await
            .expect("subsequent request should succeed");
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");

        let _ = shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit");
    }

    #[tokio::test]
    async fn serve_http1_enforces_max_connections_limit() {
        let (listener, addr) = bind_loopback().await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let mut cfg = Http1ServerConfig::new("limit test");
        cfg.max_connections = 2;

        let active = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Notify::new());
        let entered = Arc::new(Notify::new());

        let active_h = Arc::clone(&active);
        let release_h = Arc::clone(&release);
        let entered_h = Arc::clone(&entered);

        let server = tokio::spawn(serve_http1(
            listener,
            shutdown_rx,
            cfg,
            move |_req, _shutdown| {
                let active = Arc::clone(&active_h);
                let release = Arc::clone(&release_h);
                let entered = Arc::clone(&entered_h);
                async move {
                    active.fetch_add(1, Ordering::SeqCst);
                    entered.notify_waiters();
                    release.notified().await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .body(Full::new(Bytes::from_static(b"done")))
                            .unwrap(),
                    )
                }
            },
        ));

        // Occupy both connection slots.
        let c1 = tokio::spawn(send_raw_get(addr, "/1"));
        let c2 = tokio::spawn(send_raw_get(addr, "/2"));

        tokio::time::timeout(Duration::from_secs(2), async {
            while active.load(Ordering::SeqCst) < 2 {
                entered.notified().await;
            }
        })
        .await
        .expect("both connections should enter handler");

        // A 3rd concurrent connection must be dropped immediately without
        // returning an HTTP response.
        let c3_res = tokio::time::timeout(Duration::from_secs(2), send_raw_get(addr, "/3"))
            .await
            .expect("3rd connection should not hang");
        // Connection reset by peer (Err) or EOF with empty response (Ok(""))
        // are both expected when the server drops an excess socket.
        if let Ok(resp) = c3_res {
            assert!(
                resp.is_empty(),
                "dropped socket should yield empty response, got: {resp}"
            );
        }

        // Release the 2 held connections and verify both succeed.
        release.notify_waiters();
        let r1 = c1.await.unwrap().expect("c1 should succeed");
        let r2 = c2.await.unwrap().expect("c2 should succeed");
        assert!(r1.starts_with("HTTP/1.1 200 OK"));
        assert!(r2.starts_with("HTTP/1.1 200 OK"));

        let _ = shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit");
    }

    #[tokio::test]
    async fn serve_http1_exits_when_shutdown_sender_is_dropped() {
        let (listener, _addr) = bind_loopback().await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let server = tokio::spawn(serve_http1(
            listener,
            shutdown_rx,
            Http1ServerConfig::new("drop shutdown test"),
            |_req, _shutdown| async move {
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Full::new(Bytes::new()))
                        .unwrap(),
                )
            },
        ));

        drop(shutdown_tx);
        let result = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit when sender is dropped")
            .expect("server task should not panic");
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn serve_http1_propagates_shutdown_signal_to_handler() {
        let (listener, addr) = bind_loopback().await;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (observed_tx, observed_rx) = oneshot::channel();
        let observed_tx = Arc::new(std::sync::Mutex::new(Some(observed_tx)));

        let server = tokio::spawn(serve_http1(
            listener,
            shutdown_rx,
            Http1ServerConfig::new("handler shutdown test"),
            move |_req, mut svc_shutdown| {
                let observed_tx = Arc::clone(&observed_tx);
                async move {
                    // Mirror MCP SSE: spawn a streaming task holding `svc_shutdown`
                    // so it observes the shutdown transition independently.
                    tokio::spawn(async move {
                        let _ = svc_shutdown.wait_for(|v| *v).await;
                        if let Some(tx) = observed_tx.lock().unwrap().take() {
                            let _ = tx.send(*svc_shutdown.borrow());
                        }
                    });
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .body(Full::new(Bytes::from_static(b"streaming")))
                            .unwrap(),
                    )
                }
            },
        ));

        let resp = send_raw_get(addr, "/sse")
            .await
            .expect("sse setup request should succeed");
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");

        let _ = shutdown_tx.send(true);

        let observed = tokio::time::timeout(Duration::from_secs(2), observed_rx)
            .await
            .expect("handler task should observe shutdown")
            .expect("oneshot should resolve");
        assert!(observed);

        let server_res = tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit on shutdown")
            .expect("server should not panic");
        assert!(server_res.is_ok());
    }
}
