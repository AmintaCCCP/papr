//! Shared SSRF protection: globally routable IP validation, public URL syntax
//! checks, DNS resolution pinning, and a `reqwest::dns::Resolve` implementation
//! that blocks non-global addresses before any socket is opened.

use crate::error::{AppError, AppResult};
use std::net::{IpAddr, SocketAddr};

/// Returns `true` if `ip` is a globally routable unicast address.
///
/// Rejects all IANA special-purpose non-global IPv4 and IPv6 ranges:
/// - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`,
///   `169.254.0.0/16` (link-local / cloud metadata), `172.16.0.0/12`,
///   `192.0.0.0/24`, `192.88.99.2/32` (deprecated 6to4 relay),
///   `192.0.2.0/24` (TEST-NET-1), `192.168.0.0/16`,
///   `198.18.0.0/15` (benchmarking / virtual TUN), `198.51.100.0/24` (TEST-NET-2),
///   `203.0.113.0/24` (TEST-NET-3), `224.0.0.0/4` (multicast),
///   `240.0.0.0/4` (reserved & broadcast `255.255.255.255`).
/// - IPv6: loopback (`::1`), unspecified (`::`), multicast (`ff00::/8`),
///   link-local (`fe80::/10`), site-local (`fec0::/10`), ULA (`fc00::/7`),
///   NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), IPv4-compatible (`::/96`),
///   discard-only (`100::/64`), IPv4-translated (`100:0:0:1::/64`),
///   documentation (`3fff::/20`, `2001:db8::/32`),
///   benchmarking (`2001:2::/48`), ORCHID (`2001:10::/28`),
///   ORCHIDv2 (`2001:20::/28`), Teredo (`2001::/32`), 6to4 (`2002::/16`),
///   SRv6 SIDs (`5f00::/16`), and recursively checks IPv4-mapped IPv6
///   addresses (`::ffff:0:0/96`) via `to_ipv4_mapped()`.
pub fn is_global_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, d] = v4.octets();
            if a == 0 // 0.0.0.0/8 (this network / unspecified)
                || a == 10 // 10.0.0.0/8 (RFC 1918)
                || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 (CGNAT)
                || a == 127 // 127.0.0.0/8 (loopback)
                || (a == 169 && b == 254) // 169.254.0.0/16 (link-local / metadata)
                || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12 (RFC 1918)
                || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24 (IETF protocol assignments)
                || (a == 192 && b == 0 && c == 2) // 192.0.2.0/24 (TEST-NET-1)
                || (a == 192 && b == 88 && c == 99 && d == 2) // 192.88.99.2/32 (6to4 relay)
                || (a == 192 && b == 168) // 192.168.0.0/16 (RFC 1918)
                || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15 (benchmarking / TUN)
                || (a == 198 && b == 51 && c == 100) // 198.51.100.0/24 (TEST-NET-2)
                || (a == 203 && b == 0 && c == 113) // 203.0.113.0/24 (TEST-NET-3)
                || a >= 224
            // 224.0.0.0/4 (multicast) + 240.0.0.0/4 (reserved & broadcast)
            {
                return false;
            }
            true
        }
        IpAddr::V6(v6) => {
            // `::ffff:127.0.0.1` and friends are IPv4 addresses in disguise;
            // judge them recursively by the embedded IPv4 address.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_global_ip(IpAddr::V4(v4));
            }
            let [s0, s1, s2, s3, s4, s5, _, _] = v6.segments();
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s0 & 0xfe00) == 0xfc00 // fc00::/7 (ULA)
                || (s0 & 0xffc0) == 0xfe80 // fe80::/10 (link-local)
                || (s0 & 0xffc0) == 0xfec0 // fec0::/10 (deprecated site-local)
                || (s0 == 0x0064 && s1 == 0xff9b && s2 == 0 && s3 == 0 && s4 == 0 && s5 == 0) // 64:ff9b::/96 (NAT64 well-known)
                || (s0 == 0x0064 && s1 == 0xff9b && s2 == 0x0001) // 64:ff9b:1::/48 (NAT64 local-use)
                || (s0 == 0 && s1 == 0 && s2 == 0 && s3 == 0 && s4 == 0 && s5 == 0) // ::/96 (IPv4-compatible)
                || (s0 == 0x0100 && s1 == 0 && s2 == 0 && s3 == 0) // 100::/64 (discard-only)
                || (s0 == 0x0100 && s1 == 0 && s2 == 0 && s3 == 1) // 100:0:0:1::/64 (IPv4-translated)
                || (s0 == 0x2001 && s1 == 0x0db8) // 2001:db8::/32 (documentation)
                || (s0 == 0x2001 && s1 == 0x0000) // 2001::/32 (Teredo)
                || (s0 == 0x2001 && s1 == 0x0002 && s2 == 0) // 2001:2::/48 (benchmarking)
                || (s0 == 0x2001 && (s1 & 0xfff0) == 0x0010) // 2001:10::/28 (ORCHID)
                || (s0 == 0x2001 && (s1 & 0xfff0) == 0x0020) // 2001:20::/28 (ORCHIDv2)
                || (s0 == 0x2002) // 2002::/16 (6to4)
                || (s0 == 0x3fff && (s1 & 0xf000) == 0) // 3fff::/20 (documentation)
                || (s0 == 0x5f00)
            // 5f00::/16 (SRv6 SIDs)
            {
                return false;
            }
            true
        }
    }
}

/// Returns `true` for local, internal-only, cloud-metadata, or single-label
/// hostnames that must never be targeted by public fetches, even when routing
/// through an explicit/system proxy where local DNS resolution is skipped.
///
/// Dotless single-label names (e.g. `redis`, `vault`, `instance-data`) are
/// rejected because proxies and corporate/VPC resolvers can expand them via
/// local search domains.
fn is_internal_or_local_domain(lower: &str) -> bool {
    lower.is_empty()
        || !lower.contains('.')
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower == "localhost6"
        || lower.ends_with(".localhost6")
        || lower == "ip6-localhost"
        || lower == "ip6-loopback"
        || lower == "local"
        || lower.ends_with(".local")
        || lower == "internal"
        || lower.ends_with(".internal")
        || lower == "localdomain"
        || lower.ends_with(".localdomain")
        || lower == "home.arpa"
        || lower.ends_with(".home.arpa")
        || lower == "metadata"
        || lower.ends_with(".metadata")
        || lower == "metadata.goog"
        || lower.ends_with(".metadata.goog")
        || lower == "instance-data"
        || lower.ends_with(".instance-data")
        || lower == "svc"
        || lower.ends_with(".svc")
}

/// Validates that a URL uses `http`/`https`, is not a local, internal,
/// metadata, or dotless single-label hostname (`localhost`, `*.localhost`,
/// `localhost6`, `ip6-localhost`, `ip6-loopback`, `*.local`, `*.internal`,
/// `metadata.google.internal`, `metadata.goog`, `instance-data`, `*.metadata`,
/// `*.svc`, `*.localdomain`, `*.home.arpa`, `metadata`, single-label names,
/// including trailing-dot forms), and (for literal IPv4/IPv6 hosts matched
/// directly via `url::Host`) refers to a globally routable IP address.
pub fn validate_public_url(raw: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw).map_err(|_| AppError::other("Invalid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::other("Unsupported URL scheme"));
    }
    match parsed.host() {
        None => return Err(AppError::other("URL missing host")),
        Some(url::Host::Ipv4(v4)) => {
            if !is_global_ip(IpAddr::V4(v4)) {
                return Err(AppError::other("Private IP URL blocked"));
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if !is_global_ip(IpAddr::V6(v6)) {
                return Err(AppError::other("Private IP URL blocked"));
            }
        }
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if is_internal_or_local_domain(&lower) {
                return Err(AppError::other("Localhost or internal URL blocked"));
            }
        }
    }
    Ok(parsed)
}

/// Returns `true` for TUN Fake-IP pools universally used by desktop proxy
/// tools (Clash, Mihomo, Surge, Sing-box) when intercepting DNS for public
/// domains:
/// - IPv4 `198.18.0.0/15` (RFC 2544 benchmarking range)
/// - IPv6 `fc00::/18` (`fc00:0000::` – `fc00:3fff:ffff:ffff:ffff:ffff:ffff:ffff`,
///   the default `fake-ip-range6` pool; narrower than `fc00::/7` ULA so private
///   LAN `fd00::/8` and `fc00:4000::`+ addresses stay blocked)
///
/// Literal IP URLs (`http://198.18.0.1/...`, `http://[fc00::1]/...`) are still
/// blocked by [`validate_public_url`] because [`is_global_ip`] returns `false`
/// for both ranges; only DNS-resolved addresses for already-validated public
/// hostnames accept Fake-IPs via [`validate_resolved_addrs`].
///
/// # Trust boundary
/// Transparent TUN proxies operate at the OS network layer even when
/// `HTTP_PROXY` is unset or an app-level setting is `"none"`, so
/// [`validate_resolved_addrs`] permits these two Fake-IP pools unconditionally
/// (matching PR #240 for IPv4 `198.18.0.0/15`). Non-Fake-IP ULA (`fd00::/8`,
/// `fc00:4000::`+) and IPv4-mapped forms (`::ffff:198.18.0.1`) remain blocked.
/// Callers routing through an explicit/system proxy rely on the proxy for
/// DNS resolution (see `fetch::get_public_with_proxy`) while still enforcing
/// [`validate_public_url`] on every hop.
pub fn is_tun_fake_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 198 && matches!(b, 18 | 19)
        }
        IpAddr::V6(v6) => {
            let [s0, s1, ..] = v6.segments();
            s0 == 0xfc00 && (s1 & 0xc000) == 0
        }
    }
}

/// Validates a slice of resolved `SocketAddr`s, rejecting empty answers and
/// any answer containing even a single non-global IP (e.g. dual-stack DNS
/// responses mixing a public IP with a private/loopback IP), while permitting
/// IPv4 (`198.18.0.0/15`) and IPv6 (`fc00::/18`) TUN Fake-IPs returned by
/// local proxy TUN resolvers for validated public domain names.
pub fn validate_resolved_addrs(addrs: &[SocketAddr]) -> Result<(), std::io::Error> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "No addresses resolved for host",
        ));
    }
    for addr in addrs {
        if !is_global_ip(addr.ip()) && !is_tun_fake_ip(addr.ip()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Resolved private IP blocked",
            ));
        }
    }
    Ok(())
}

/// Validates `raw` as a public `http`/`https` URL and resolves its host via
/// `tokio::net::lookup_host`, ensuring every returned IP address passes
/// [`is_global_ip`]. Returns `(parsed_url, canonical_host, resolved_addrs)`
/// suitable for pinning via `reqwest::ClientBuilder::resolve_to_addrs`.
pub async fn validate_and_resolve_public_url(
    raw: &str,
) -> AppResult<(url::Url, String, Vec<SocketAddr>)> {
    let parsed = validate_public_url(raw)?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) => Ok((
            parsed.clone(),
            v4.to_string(),
            vec![SocketAddr::new(IpAddr::V4(v4), port)],
        )),
        Some(url::Host::Ipv6(v6)) => Ok((
            parsed.clone(),
            v6.to_string(),
            vec![SocketAddr::new(IpAddr::V6(v6), port)],
        )),
        Some(url::Host::Domain(domain)) => {
            let host = domain.to_string();
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
                .await
                .map_err(|e| AppError::other(format!("DNS resolution failed for {host}: {e}")))?
                .collect();
            validate_resolved_addrs(&addrs)
                .map_err(|e| AppError::other(format!("Blocked host {host}: {e}")))?;
            Ok((parsed, host, addrs))
        }
        None => Err(AppError::other("URL missing host")),
    }
}

/// Returns `true` when two URLs share the exact same web origin
/// (scheme + host + port).
pub fn is_same_origin(a: &url::Url, b: &url::Url) -> bool {
    a.origin() == b.origin()
}

/// Typed error returned by [`PublicDnsResolver`] and
/// [`UserEndpointDnsResolver`] when DNS validation blocks a local, internal, or
/// non-global target address. Callers can walk `std::error::Error::source()`
/// and downcast to distinguish SSRF rejections from transient network errors.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SsrfBlockedError(pub &'static str);

async fn resolve_host_for_client(
    host: String,
    allow_localhost: bool,
) -> Result<reqwest::dns::Addrs, Box<dyn std::error::Error + Send + Sync>> {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    let is_localhost = lower == "localhost";
    if is_internal_or_local_domain(&lower) && !(allow_localhost && is_localhost) {
        return Err(Box::new(SsrfBlockedError("Localhost resolution blocked"))
            as Box<dyn std::error::Error + Send + Sync>);
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
        .await
        .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
        .collect();
    if allow_localhost && is_localhost {
        if addrs.is_empty() {
            return Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "DNS resolution returned no addresses",
            )) as Box<dyn std::error::Error + Send + Sync>);
        }
    } else {
        validate_resolved_addrs(&addrs).map_err(|e| {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                Box::new(SsrfBlockedError("Resolved private IP blocked"))
                    as Box<dyn std::error::Error + Send + Sync>
            } else {
                Box::new(e) as Box<dyn std::error::Error + Send + Sync>
            }
        })?;
    }
    let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
    Ok(iter)
}

/// Custom `reqwest` DNS resolver that rejects empty answers and any non-global
/// IP before hyper opens a socket, eliminating DNS-rebinding TOCTOU windows.
pub struct PublicDnsResolver;

impl reqwest::dns::Resolve for PublicDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move { resolve_host_for_client(host, false).await })
    }
}

/// Resolver for the shared application HTTP client, which also serves
/// user-configured endpoints (local Ollama/LM Studio servers, self-hosted
/// integrations, WebDAV/FreshRSS). It blocks non-global answers like
/// [`PublicDnsResolver`] but permits the exact `localhost` hostname, which
/// `ai.rs` and the integrations UI accept as a loopback endpoint. Untrusted
/// fetch paths validate their URLs with [`validate_public_url`] (or pin
/// resolved addresses themselves) before a request can reach this resolver.
pub struct UserEndpointDnsResolver;

impl reqwest::dns::Resolve for UserEndpointDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move { resolve_host_for_client(host, true).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn is_global_ip_rejects_all_special_purpose_ipv4_ranges() {
        let blocked = [
            "0.0.0.0",
            "0.0.0.1",
            "0.255.255.255",
            "10.0.0.1",
            "10.255.255.254",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.2",
            "192.168.0.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.254",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "239.255.255.255",
            "240.0.0.1",
            "255.255.255.255",
        ];
        for raw in blocked {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_global_ip(ip), "expected IPv4 {raw} to be non-global");
        }
    }

    #[test]
    fn is_global_ip_rejects_all_special_purpose_ipv6_ranges() {
        let blocked = [
            "::",
            "::1",
            "::127.0.0.1",
            "::1.2.3.4",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "feff::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "64:ff9b::127.0.0.1",
            "64:ff9b::1.1.1.1",
            "64:ff9b:1::1",
            "100::1",
            "100:0:0:1::1",
            "2001::1",
            "2001:db8::1",
            "2001:2::1",
            "2001:10::1",
            "2001:20::1",
            "2002::1",
            "3fff::1",
            "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
            "5f00::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:100.64.0.1",
            "::ffff:169.254.169.254",
            "::ffff:198.18.0.1",
            "::ffff:0.0.0.1",
            "::ffff:240.0.0.1",
        ];
        for raw in blocked {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_global_ip(ip), "expected IPv6 {raw} to be non-global");
        }
    }

    #[test]
    fn is_global_ip_allows_public_ipv4_and_ipv6() {
        let allowed = [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.255.255",
            "172.32.0.1",
            "192.0.1.1",
            "198.17.255.255",
            "198.20.0.1",
            "2606:2800:220:1:248:1893:25c8:1946",
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
            "3fff:1000::1",
            "::ffff:93.184.216.34",
        ];
        for raw in allowed {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_global_ip(ip), "expected {raw} to be global");
        }
    }

    #[test]
    fn validate_public_url_blocks_ssrf_targets_and_allows_public() {
        let blocked = [
            "http://localhost/feed.xml",
            "https://LOCALHOST./feed.xml",
            "http://sub.localhost/feed.xml",
            "http://printer.local/feed.xml",
            "http://printer.local./feed.xml",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://metadata.google.internal./computeMetadata/v1/",
            "http://service.internal/admin",
            "http://host.docker.internal/secret",
            "http://localhost.localdomain/feed.xml",
            "http://router.home.arpa/feed.xml",
            "http://metadata/computeMetadata/v1/",
            "http://metadata.goog/computeMetadata/v1/",
            "http://db.metadata/v1/",
            "http://instance-data/latest/meta-data/",
            "http://db.svc/metrics",
            "http://localhost6/feed.xml",
            "http://ip6-localhost/feed.xml",
            "http://ip6-loopback/feed.xml",
            "http://redis/feed.xml",
            "http://127.0.0.1/feed.xml",
            "http://10.0.0.1/feed.xml",
            "http://172.16.0.1/feed.xml",
            "http://192.168.1.1/feed.xml",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/feed.xml",
            "http://0.0.0.0/feed.xml",
            "http://0.0.0.1/feed.xml",
            "http://198.18.0.1/feed.xml",
            "http://240.0.0.1/feed.xml",
            "http://[::1]/feed.xml",
            "http://[fe80::1]/feed.xml",
            "http://[fec0::1]/feed.xml",
            "http://[fc00::1]/feed.xml",
            "http://[64:ff9b::127.0.0.1]/feed.xml",
            "http://[::ffff:127.0.0.1]/feed.xml",
            "http://[::ffff:10.0.0.1]/feed.xml",
            "http://[::ffff:198.18.0.1]/feed.xml",
            "file:///etc/passwd",
            "ftp://example.com/feed.xml",
            "javascript:alert(1)",
        ];
        for raw in blocked {
            assert!(
                validate_public_url(raw).is_err(),
                "expected URL to be blocked: {raw}"
            );
        }

        let allowed = [
            "https://example.com/feed.xml",
            "https://t.me/s/channel",
            "https://internal.example.com/feed.xml",
            "http://1.1.1.1/feed.xml",
            "https://[2606:4700:4700::1111]/feed.xml",
        ];
        for raw in allowed {
            assert!(
                validate_public_url(raw).is_ok(),
                "expected public URL to be allowed: {raw}"
            );
        }
    }

    #[tokio::test]
    async fn validate_resolved_addrs_and_public_dns_resolver_reject_non_global() {
        assert!(validate_resolved_addrs(&[]).is_err());

        let public = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 80);
        let non_globals = [
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)), 80),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 80),
            SocketAddr::new(IpAddr::V6(Ipv4Addr::LOCALHOST.to_ipv6_mapped()), 80),
            SocketAddr::new(
                IpAddr::V6(Ipv4Addr::new(198, 18, 0, 1).to_ipv6_mapped()),
                80,
            ),
        ];
        for bad in non_globals {
            assert!(
                validate_resolved_addrs(&[public, bad]).is_err(),
                "expected mixed dual-stack answer containing {bad} to fail"
            );
        }
        assert!(validate_resolved_addrs(&[public]).is_ok());

        // TUN Fake-IP answers (IPv4 `198.18.0.0/15` and IPv6 `fc00::/18`)
        // returned by Clash/Mihomo/Surge/Sing-box for public domains are
        // permitted, while non-Fake-IP ULA (`fd00::/8`, `fc00:4000::`) and
        // mixed Fake-IP + loopback/private answers are still rejected.
        let fake_ip_start = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)), 443);
        let fake_ip_end = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 19, 255, 254)), 443);
        let fake_v6_start = SocketAddr::new("fc00::1".parse().unwrap(), 443);
        let fake_v6_boundary = SocketAddr::new("fc00:3fff::1".parse().unwrap(), 443);
        let fake_v6_end = SocketAddr::new(
            "fc00:3fff:ffff:ffff:ffff:ffff:ffff:ffff".parse().unwrap(),
            443,
        );
        let non_fake_v6_fc = SocketAddr::new("fc00:4000::1".parse().unwrap(), 443);
        let non_fake_v6_fc01 = SocketAddr::new("fc01::1".parse().unwrap(), 443);
        let non_fake_v6_fd = SocketAddr::new("fd00::1".parse().unwrap(), 443);
        let non_fake_v6_fd12 = SocketAddr::new("fd12:3456:789a::1".parse().unwrap(), 443);
        let mapped_fake_v4 = SocketAddr::new("::ffff:198.18.0.1".parse().unwrap(), 443);

        assert!(is_tun_fake_ip(fake_ip_start.ip()));
        assert!(is_tun_fake_ip(fake_ip_end.ip()));
        assert!(is_tun_fake_ip(fake_v6_start.ip()));
        assert!(is_tun_fake_ip(fake_v6_boundary.ip()));
        assert!(is_tun_fake_ip(fake_v6_end.ip()));
        assert!(!is_tun_fake_ip(IpAddr::V4(Ipv4Addr::new(198, 20, 0, 1))));
        assert!(!is_tun_fake_ip(non_fake_v6_fc.ip()));
        assert!(!is_tun_fake_ip(non_fake_v6_fc01.ip()));
        assert!(!is_tun_fake_ip(non_fake_v6_fd.ip()));
        assert!(!is_tun_fake_ip(non_fake_v6_fd12.ip()));
        assert!(!is_tun_fake_ip(mapped_fake_v4.ip()));

        assert!(validate_resolved_addrs(&[fake_ip_start]).is_ok());
        assert!(validate_resolved_addrs(&[fake_ip_end]).is_ok());
        assert!(validate_resolved_addrs(&[fake_v6_start]).is_ok());
        assert!(validate_resolved_addrs(&[fake_v6_boundary]).is_ok());
        assert!(validate_resolved_addrs(&[fake_v6_end]).is_ok());
        assert!(validate_resolved_addrs(&[fake_ip_start, fake_v6_start]).is_ok());
        assert!(validate_resolved_addrs(&[non_fake_v6_fc]).is_err());
        assert!(validate_resolved_addrs(&[non_fake_v6_fc01]).is_err());
        assert!(validate_resolved_addrs(&[non_fake_v6_fd]).is_err());
        assert!(validate_resolved_addrs(&[non_fake_v6_fd12]).is_err());
        assert!(validate_resolved_addrs(&[mapped_fake_v4]).is_err());
        assert!(validate_resolved_addrs(&[fake_ip_start, non_fake_v6_fd]).is_err());
        assert!(validate_resolved_addrs(&[
            fake_ip_start,
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 443),
        ])
        .is_err());
        assert!(validate_resolved_addrs(&[
            fake_v6_start,
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 443),
        ])
        .is_err());

        let resolver = PublicDnsResolver;
        for blocked in [
            "localhost",
            "metadata.google.internal",
            "service.internal",
            "printer.local",
        ] {
            let name: reqwest::dns::Name = blocked.parse().unwrap();
            assert!(
                reqwest::dns::Resolve::resolve(&resolver, name)
                    .await
                    .is_err(),
                "PublicDnsResolver must reject {blocked}"
            );
        }

        // The user-endpoint resolver permits exact `localhost` so local AI /
        // self-hosted endpoints work, while still blocking sibling local names,
        // internal domains, and non-loopback answers.
        let endpoint = UserEndpointDnsResolver;
        let localhost: reqwest::dns::Name = "localhost".parse().unwrap();
        let addrs: Vec<SocketAddr> = reqwest::dns::Resolve::resolve(&endpoint, localhost)
            .await
            .expect("localhost must resolve for user-configured endpoints")
            .collect();
        assert!(!addrs.is_empty());
        assert!(addrs.iter().all(|a| a.ip().is_loopback()));
        for blocked in [
            "sub.localhost",
            "printer.local",
            "metadata.google.internal",
            "service.internal",
            "localhost.localdomain",
            "router.home.arpa",
            "metadata",
        ] {
            let name: reqwest::dns::Name = blocked.parse().unwrap();
            assert!(
                reqwest::dns::Resolve::resolve(&endpoint, name)
                    .await
                    .is_err(),
                "user-endpoint resolver must reject {blocked}"
            );
        }
    }
}
