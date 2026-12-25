//! Shared SSRF-safe image fetcher used by both desktop image commands
//! (`fetch_image`, `copy_image`, `save_image`, background image prefetch) and
//! the LAN mobile web proxy (`/api/image`).

use crate::db;
use crate::error::{AppError, AppResult};
use crate::ingestion::fetch::parse_validated_proxy;
use crate::net_guard::{
    validate_public_url, PublicDnsResolver, SsrfBlockedError, UserEndpointDnsResolver,
};
use rusqlite::Connection;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// A mainstream browser User-Agent. Some image hosts gate on it in addition to
/// the `Referer`; sending a browser UA mirrors what the webview itself does
/// when rendering images.
pub const IMAGE_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

/// Upper bound on a fetched image (25 MiB), preventing hostile or mistyped
/// URLs from exhausting memory.
pub const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

/// Maximum number of manual HTTP redirect hops allowed when fetching an image.
pub const MAX_IMAGE_REDIRECTS: usize = 10;

/// Maximum number of `Referer` candidates attempted for a single image fetch,
/// including any redirected CDN origin discovered along a redirect chain.
const MAX_REFERER_CANDIDATES: usize = 6;

/// The `Referer` values to try, in order, when fetching an image. Hotlink
/// protection cuts both ways: blacklist hosts (`*.sinaimg.cn`) 403 a foreign
/// Referer but serve a bare request, while others (`cdnfile.sspai.com`) 403 a
/// bare request and demand a Referer be present; strict whitelist CDNs accept
/// only their own site — which the article URL satisfies.
pub fn referer_candidates(image_url: &str, page_url: Option<&str>) -> Vec<Option<String>> {
    let mut out = vec![None];
    if let Ok(u) = url::Url::parse(image_url) {
        let origin = u.origin().ascii_serialization();
        if origin != "null" {
            out.push(Some(format!("{origin}/")));
        }
    }
    if let Some(p) = page_url {
        if (p.starts_with("http://") || p.starts_with("https://")) && url::Url::parse(p).is_ok() {
            let candidate = Some(p.to_string());
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

/// Build an SSRF-hardened `reqwest::Client` for image fetching that honours
/// Papr's `net_proxy` setting (`"system"`, `"none"`, or an explicit proxy URL).
///
/// Always disables automatic redirects and cookies so every hop is validated
/// against [`validate_public_url`] before connecting and no feed cookies leak
/// to image CDNs:
/// - `"none"`: bypasses all proxies and pins DNS via [`PublicDnsResolver`].
/// - `"system"` / `""`: honours OS / environment proxies and uses
///   [`UserEndpointDnsResolver`] so a local system proxy on `localhost` can be
///   reached while direct connections to untrusted image hosts still reject
///   all non-global IPs (with `localhost` already blocked by
///   [`validate_public_url`]).
/// - Explicit proxy URL: routes through the user-configured proxy when it
///   uses a validated scheme (`http`, `https`, `socks5`, `socks5h`), falling
///   back to direct + [`PublicDnsResolver`] (with `.no_proxy()`) if the proxy
///   URL is malformed or uses an unsupported scheme.
pub fn build_image_client(proxy: &str) -> reqwest::Client {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .use_rustls_tls()
        .cookie_store(false);

    match proxy.trim() {
        "system" | "" => {
            builder = builder.dns_resolver(Arc::new(UserEndpointDnsResolver));
        }
        "none" => {
            builder = builder.no_proxy().dns_resolver(Arc::new(PublicDnsResolver));
        }
        custom => {
            if let Some(p) = parse_validated_proxy(custom) {
                builder = builder.proxy(p);
            } else {
                builder = builder.no_proxy().dns_resolver(Arc::new(PublicDnsResolver));
            }
        }
    }
    builder
        .build()
        .expect("failed to build image reqwest client")
}

/// Build the image HTTP client from the persisted `net_proxy` setting.
pub fn build_image_client_from_settings(conn: &Connection) -> reqwest::Client {
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_image_client(&proxy)
}

/// Shared direct `reqwest::Client` for standalone callers that do not pass a
/// settings-configured client: disables automatic redirects, cookies, and
/// environment proxies, and pins DNS through [`PublicDnsResolver`] while
/// preserving TCP connection pooling.
pub fn shared_image_client() -> AppResult<&'static reqwest::Client> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let res = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(10))
            .use_rustls_tls()
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(PublicDnsResolver))
            .build()
            .map_err(|e| format!("image client: {e}"))
    });
    match res {
        Ok(client) => Ok(client),
        Err(msg) => Err(AppError::other(msg.clone())),
    }
}

/// SSRF-safe image fetch using [`shared_image_client`]. Desktop and LAN
/// handlers should prefer [`fetch_public_image_bytes_with_client`] with a
/// proxy-aware client from [`build_image_client_from_settings`].
pub async fn fetch_public_image_bytes(raw_url: &str, page_url: Option<&str>) -> AppResult<Vec<u8>> {
    let client = shared_image_client()?;
    fetch_public_image_bytes_with_client(client, raw_url, page_url).await
}

/// Validate an image URL or redirect hop against SSRF rules.
///
/// Maps all rejections to the non-fallbackable `badImageUrl` error code so
/// desktop callers never retry blocked targets through the WebView fallback.
pub fn validate_image_hop(raw: &str) -> AppResult<url::Url> {
    validate_public_url(raw).map_err(|e| {
        let msg = e.to_string();
        if msg.contains("Unsupported URL scheme") || msg.contains("Invalid URL") {
            AppError::code("badImageUrl")
        } else {
            AppError::coded_detail("badImageUrl", msg)
        }
    })
}

fn map_image_send_err(err: reqwest::Error) -> AppError {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(&err);
    while let Some(e) = current {
        if let Some(blocked) = e.downcast_ref::<SsrfBlockedError>() {
            return AppError::coded_detail("badImageUrl", blocked.0);
        }
        current = e.source();
    }
    AppError::Http(err)
}

/// Same as [`fetch_public_image_bytes`] using a caller-supplied client
/// (typically built via [`build_image_client_from_settings`], or a test client
/// with a custom DNS resolver).
pub async fn fetch_public_image_bytes_with_client(
    client: &reqwest::Client,
    raw_url: &str,
    page_url: Option<&str>,
) -> AppResult<Vec<u8>> {
    let initial_parsed = validate_image_hop(raw_url.trim())?;
    let mut candidates = referer_candidates(initial_parsed.as_str(), page_url);
    let mut last_err = AppError::code("badImageUrl");
    let mut idx = 0;

    while idx < candidates.len() {
        let referer = candidates[idx].clone();
        idx += 1;

        let mut current = initial_parsed.clone();
        let mut hop_exhausted = true;
        for _hop in 0..=MAX_IMAGE_REDIRECTS {
            let mut req = client.get(current.as_str()).header("User-Agent", IMAGE_UA);
            if let Some(r) = &referer {
                req = req.header("Referer", r.as_str());
            }
            let mut resp = req.send().await.map_err(map_image_send_err)?;

            if super::fetch::is_redirect_status(resp.status()) {
                let loc = super::fetch::extract_redirect_location(resp.headers())
                    .ok_or_else(|| AppError::other("Redirect missing Location"))?;
                let next_raw = current
                    .join(loc)
                    .map_err(|_| AppError::other("Invalid redirect URL"))?;
                // Validate every redirect hop immediately; SSRF rejections
                // abort the fetch without retrying other Referer values.
                current = validate_image_hop(next_raw.as_str())?;
                continue;
            }

            hop_exhausted = false;
            if !resp.status().is_success() {
                last_err = AppError::other(format!("HTTP {}", resp.status()));
                // If a redirect landed on a different CDN origin that requires
                // its own origin as Referer, queue that origin once.
                if candidates.len() < MAX_REFERER_CANDIDATES {
                    let origin = current.origin().ascii_serialization();
                    if origin != "null" {
                        let candidate = Some(format!("{origin}/"));
                        if !candidates.contains(&candidate) {
                            candidates.push(candidate);
                        }
                    }
                }
                break;
            }

            if resp.content_length().is_some_and(|n| n > MAX_IMAGE_BYTES) {
                return Err(AppError::code("imageTooLarge"));
            }
            let mut buf = Vec::new();
            while let Some(chunk) = resp.chunk().await? {
                if buf.len() as u64 + chunk.len() as u64 > MAX_IMAGE_BYTES {
                    return Err(AppError::code("imageTooLarge"));
                }
                buf.extend_from_slice(&chunk);
            }
            return Ok(buf);
        }

        if hop_exhausted {
            last_err = AppError::other("Too many image redirects");
        }
    }

    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use http_body_util::Full;
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{header, Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use std::net::SocketAddr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    struct LoopbackTestResolver {
        addr: SocketAddr,
    }

    impl reqwest::dns::Resolve for LoopbackTestResolver {
        fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let addr = self.addr;
            Box::pin(async move {
                let iter: reqwest::dns::Addrs = Box::new(std::iter::once(addr));
                Ok(iter)
            })
        }
    }

    #[test]
    fn referer_candidates_walks_none_origin_and_page() {
        let got = referer_candidates(
            "https://cdnfile.sspai.com/2026/photo.jpg",
            Some("https://sspai.com/post/123"),
        );
        assert_eq!(
            got,
            vec![
                None,
                Some("https://cdnfile.sspai.com/".to_string()),
                Some("https://sspai.com/post/123".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_blocks_ssrf_targets() {
        for bad in [
            "http://127.0.0.1/img.png",
            "http://[::1]/img.png",
            "http://[::ffff:127.0.0.1]/img.png",
            "http://localhost/img.png",
            "http://localhost./img.png",
            "http://10.0.0.1/img.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/img.png",
            "http://198.18.0.1/img.png",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            let err = fetch_public_image_bytes(bad, None)
                .await
                .expect_err("expected target to be blocked");
            assert_eq!(
                err.code_str(),
                "badImageUrl",
                "expected {bad} to return badImageUrl, got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_maps_dns_pinning_ssrf_block_to_bad_image_url() {
        struct BlockingResolver;
        impl reqwest::dns::Resolve for BlockingResolver {
            fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
                Box::pin(async move {
                    Err(Box::new(SsrfBlockedError("Resolved private IP blocked"))
                        as Box<dyn std::error::Error + Send + Sync>)
                })
            }
        }

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(BlockingResolver))
            .build()
            .unwrap();

        let err = fetch_public_image_bytes_with_client(
            &client,
            "https://rebind.example.test/image.png",
            None,
        )
        .await
        .expect_err("DNS SSRF block must fail");
        assert_eq!(err.code_str(), "badImageUrl", "got: {err:?}");
        assert!(err.to_string().contains("Resolved private IP blocked"));
    }

    #[test]
    fn build_image_client_shares_proxy_scheme_allowlist() {
        assert!(parse_validated_proxy("http://127.0.0.1:7890").is_some());
        assert!(parse_validated_proxy("https://127.0.0.1:7890").is_some());
        assert!(parse_validated_proxy("socks5://127.0.0.1:7890").is_some());
        assert!(parse_validated_proxy("socks5h://127.0.0.1:7890").is_some());
        assert!(parse_validated_proxy("ftp://127.0.0.1:7890").is_none());
        assert!(parse_validated_proxy("socks4://127.0.0.1:7890").is_none());
        // Building with an unsupported scheme must not panic and falls back safely.
        let _ = build_image_client("ftp://127.0.0.1:7890");
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_blocks_redirect_to_loopback_and_supports_referer_fallback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let secret_hits_srv = Arc::clone(&secret_hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let hits = Arc::clone(&secret_hits_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let hits = Arc::clone(&hits);
                        async move {
                            match req.uri().path() {
                                "/secret" => {
                                    hits.fetch_add(1, Ordering::SeqCst);
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .body(Full::new(Bytes::from_static(b"secret")))
                                            .unwrap(),
                                    )
                                }
                                "/redirect" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, format!("http://{addr}/secret"))
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/hotlink.png" => {
                                    if req.headers().get(header::REFERER).is_some() {
                                        Ok::<_, hyper::Error>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .header(header::CONTENT_TYPE, "image/png")
                                                .body(Full::new(Bytes::from_static(
                                                    b"\x89PNG\r\n\x1a\nok",
                                                )))
                                                .unwrap(),
                                        )
                                    } else {
                                        Ok::<_, hyper::Error>(
                                            Response::builder()
                                                .status(StatusCode::FORBIDDEN)
                                                .body(Full::new(Bytes::new()))
                                                .unwrap(),
                                        )
                                    }
                                }
                                _ => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_FOUND)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        let redirect_url = format!("http://img.example.test:{}/redirect", addr.port());
        let err = fetch_public_image_bytes_with_client(&client, &redirect_url, None)
            .await
            .expect_err("redirect to loopback must be blocked");
        assert_eq!(err.code_str(), "badImageUrl", "got: {err:?}");
        assert!(err.to_string().contains("Private IP"), "got: {err}");
        assert_eq!(secret_hits.load(Ordering::SeqCst), 0);

        let hotlink_url = format!("http://img.example.test:{}/hotlink.png", addr.port());
        let bytes = fetch_public_image_bytes_with_client(
            &client,
            &hotlink_url,
            Some("https://article.example/post"),
        )
        .await
        .expect("referer fallback should succeed");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\nok");

        server.abort();
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_recovers_from_hotlink_redirect_and_handles_utf8_location() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        let path = req.uri().path();
                        let has_article_ref = req
                            .headers()
                            .get(header::REFERER)
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|r| r == "https://article.example/post");
                        match path {
                            // Simulates a CDN that 302-redirects bare requests to a 403 error
                            // endpoint, but serves the image when the article Referer is sent.
                            "/hotlink-redir.png" => {
                                if has_article_ref {
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .header(header::CONTENT_TYPE, "image/png")
                                            .body(Full::new(Bytes::from_static(b"HOTLINK_OK")))
                                            .unwrap(),
                                    )
                                } else {
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::FOUND)
                                            .header(header::LOCATION, "/denied")
                                            .body(Full::new(Bytes::new()))
                                            .unwrap(),
                                    )
                                }
                            }
                            "/denied" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FORBIDDEN)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            // Simulates a CDN returning a raw UTF-8 Location header.
                            "/utf8-redir" => {
                                let loc = header::HeaderValue::from_bytes(
                                    "/img/\u{56fe}\u{7247}.png".as_bytes(),
                                )
                                .unwrap();
                                Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, loc)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                )
                            }
                            "/img/%E5%9B%BE%E7%89%87.png" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(header::CONTENT_TYPE, "image/png")
                                    .body(Full::new(Bytes::from_static(b"UTF8_OK")))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        let hotlink_redir_url =
            format!("http://img.example.test:{}/hotlink-redir.png", addr.port());
        let bytes = fetch_public_image_bytes_with_client(
            &client,
            &hotlink_redir_url,
            Some("https://article.example/post"),
        )
        .await
        .expect("should retry original URL with article referer after 302->403");
        assert_eq!(bytes, b"HOTLINK_OK");

        let utf8_url = format!("http://img.example.test:{}/utf8-redir", addr.port());
        let bytes = fetch_public_image_bytes_with_client(&client, &utf8_url, None)
            .await
            .expect("UTF-8 Location header should resolve and succeed");
        assert_eq!(bytes, b"UTF8_OK");

        server.abort();
    }

    #[tokio::test]
    async fn build_image_client_honours_explicit_proxy_while_still_blocking_ssrf() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let proxy_hits = Arc::new(AtomicUsize::new(0));
        let proxy_hits_srv = Arc::clone(&proxy_hits);

        // Minimal HTTP forward proxy stub: serves requests for public URLs and
        // records every hit so we verify the client actually routed through it.
        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let hits = Arc::clone(&proxy_hits_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let hits = Arc::clone(&hits);
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            if req.uri().path() == "/via-proxy.png" {
                                Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "image/png")
                                        .body(Full::new(Bytes::from_static(b"PROXIED_IMG")))
                                        .unwrap(),
                                )
                            } else {
                                Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, "http://127.0.0.1/secret")
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                )
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let proxy_url = format!("http://{proxy_addr}");
        let client = build_image_client(&proxy_url);

        // Public URL must succeed via the configured proxy (no real DNS needed
        // because the proxy handles target resolution).
        let bytes = fetch_public_image_bytes_with_client(
            &client,
            "http://nonexistent.invalid/via-proxy.png",
            None,
        )
        .await
        .expect("image fetch must route through configured proxy");
        assert_eq!(bytes, b"PROXIED_IMG");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);

        // Private / loopback / metadata URLs must still be blocked before
        // touching the proxy.
        for bad in [
            "http://127.0.0.1/secret.png",
            "http://localhost/secret.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/secret.png",
            "http://198.18.0.1/secret.png",
            "http://[fc00::1]/secret.png",
            "http://metadata.google.internal/computeMetadata/v1/",
        ] {
            assert!(
                fetch_public_image_bytes_with_client(&client, bad, None)
                    .await
                    .is_err(),
                "proxied image client must still block {bad}"
            );
        }
        assert_eq!(
            proxy_hits.load(Ordering::SeqCst),
            1,
            "blocked URLs must never reach the proxy"
        );

        // Redirects returned by the proxy to loopback must also be blocked.
        let err = fetch_public_image_bytes_with_client(
            &client,
            "http://nonexistent.invalid/redir-loopback",
            None,
        )
        .await
        .expect_err("redirect to loopback via proxy must be blocked");
        assert_eq!(err.code_str(), "badImageUrl", "got: {err:?}");
        assert!(err.to_string().contains("Private IP"), "got: {err}");

        server.abort();
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_handles_non_redirect_3xx_and_location_edge_cases() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        match req.uri().path() {
                            "/r304" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_MODIFIED)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r300" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MULTIPLE_CHOICES)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r305" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::USE_PROXY)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-missing" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-tab" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(
                                        header::LOCATION,
                                        header::HeaderValue::from_bytes(b"/img/\tbad.png").unwrap(),
                                    )
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-trimmed-utf8" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(
                                        header::HeaderName::from_static("location"),
                                        header::HeaderValue::from_bytes(
                                            "  /img/图片.png  ".as_bytes(),
                                        )
                                        .unwrap(),
                                    )
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/img/%E5%9B%BE%E7%89%87.png" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(header::CONTENT_TYPE, "image/png")
                                    .body(Full::new(Bytes::from_static(b"TRIM_UTF8_OK")))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();
        let base = format!("http://img.example.test:{}", addr.port());

        // Non-redirect 3xx / 304 report HTTP status instead of "Redirect missing Location".
        for (path, expected_substr) in [
            ("/r304", "HTTP 304"),
            ("/r300", "HTTP 300"),
            ("/r305", "HTTP 305"),
        ] {
            let err = fetch_public_image_bytes_with_client(&client, &format!("{base}{path}"), None)
                .await
                .expect_err(&format!("{path} must fail as non-2xx"))
                .to_string();
            assert!(
                err.contains(expected_substr),
                "expected {expected_substr} for {path}, got: {err}"
            );
            assert!(
                !err.contains("missing Location"),
                "{path} must not fail as missing Location: {err}"
            );
        }

        // 302 missing Location or containing control char rejects cleanly.
        for path in ["/r302-missing", "/r302-tab"] {
            let err = fetch_public_image_bytes_with_client(&client, &format!("{base}{path}"), None)
                .await
                .expect_err(&format!("{path} must fail"))
                .to_string();
            assert!(
                err.contains("Redirect missing Location"),
                "unexpected error for {path}: {err}"
            );
        }

        // Lowercase, padded UTF-8 Location header succeeds.
        let bytes = fetch_public_image_bytes_with_client(
            &client,
            &format!("{base}/r302-trimmed-utf8"),
            None,
        )
        .await
        .expect("trimmed lowercase UTF-8 Location should succeed");
        assert_eq!(bytes, b"TRIM_UTF8_OK");

        server.abort();
    }
}
