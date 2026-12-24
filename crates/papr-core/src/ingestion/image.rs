//! Shared SSRF-safe image fetcher used by both desktop image commands
//! (`fetch_image`, `copy_image`, `save_image`, background image prefetch) and
//! the LAN mobile web proxy (`/api/image`).

use crate::error::{AppError, AppResult};
use crate::net_guard::{validate_public_url, PublicDnsResolver};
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
pub const MAX_IMAGE_REDIRECTS: usize = 5;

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

/// Shared `reqwest::Client` for public image fetching: disables automatic
/// redirects, cookies, and environment proxies, and pins DNS through
/// [`PublicDnsResolver`] while preserving TCP connection pooling.
pub fn shared_image_client() -> AppResult<&'static reqwest::Client> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let res = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(10))
            .use_rustls_tls()
            // `PublicDnsResolver` only validates DNS answers resolved inside
            // this process; an HTTP proxy from the environment would re-resolve
            // the host elsewhere, so proxied images must connect directly.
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

/// SSRF-safe image fetch: disables automatic redirects, validates each hop URL
/// before sending through [`shared_image_client`] whose DNS resolver pins to
/// globally routable IPs, walks [`referer_candidates`], and streams chunks up
/// to [`MAX_IMAGE_BYTES`].
pub async fn fetch_public_image_bytes(raw_url: &str, page_url: Option<&str>) -> AppResult<Vec<u8>> {
    let client = shared_image_client()?;
    fetch_public_image_bytes_with_client(client, raw_url, page_url).await
}

/// Same as [`fetch_public_image_bytes`] using a caller-supplied client
/// (primarily for tests using a custom DNS resolver).
pub async fn fetch_public_image_bytes_with_client(
    client: &reqwest::Client,
    raw_url: &str,
    page_url: Option<&str>,
) -> AppResult<Vec<u8>> {
    let mut current_url = raw_url.to_string();
    for _hop in 0..=MAX_IMAGE_REDIRECTS {
        let parsed = validate_public_url(&current_url).map_err(|e| {
            // Preserve the existing `badImageUrl` error code for non-http(s)
            // schemes so desktop callers handle it consistently, while keeping
            // descriptive errors for blocked private/loopback targets.
            let msg = e.to_string();
            if msg.contains("Unsupported URL scheme") || msg.contains("Invalid URL") {
                AppError::code("badImageUrl")
            } else {
                e
            }
        })?;

        let mut redirected_to: Option<String> = None;
        let mut last_err = AppError::code("badImageUrl");
        for referer in referer_candidates(parsed.as_str(), page_url) {
            let mut req = client.get(parsed.as_str()).header("User-Agent", IMAGE_UA);
            if let Some(r) = &referer {
                req = req.header("Referer", r.as_str());
            }
            let mut resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = e.into();
                    break;
                }
            };
            if resp.status().is_redirection() {
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| AppError::other("Redirect missing Location"))?;
                let next = parsed
                    .join(loc)
                    .map_err(|_| AppError::other("Invalid redirect URL"))?;
                redirected_to = Some(next.to_string());
                break;
            }
            if !resp.status().is_success() {
                last_err = AppError::other(format!("HTTP {}", resp.status()));
                continue;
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

        if let Some(next_url) = redirected_to {
            current_url = next_url;
            continue;
        }
        return Err(last_err);
    }
    Err(AppError::other("Too many image redirects"))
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
            assert!(
                fetch_public_image_bytes(bad, None).await.is_err(),
                "expected {bad} to be blocked"
            );
        }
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
}
