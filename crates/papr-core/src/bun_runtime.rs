//! Shared Bun + npm runtime management primitives used by local JS/TS engines
//! (currently the local RSSHub engine and the optional `webxtract` fallback
//! extraction engine).
//!
//! Responsibilities shared across engines:
//! - Resolving or bootstrapping the single-file `bun` binary (with optional
//!   sharing across sibling engines so Bun is never downloaded twice)
//! - Downloading official Bun release archives with SHA-256 verification and
//!   optional CN mirror support
//! - Running `bun` subprocesses with an allowlisted environment, proxy mode,
//!   and hard timeout budgets
//! - Querying npm registry `latest` versions, comparing SemVer/CalVer strings,
//!   and atomic file/manifest writes.

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

pub const NPM_REGISTRY_DEFAULT: &str = "https://registry.npmjs.org";
pub const NPM_REGISTRY_CN: &str = "https://registry.npmmirror.com";

const BUN_GITHUB_LATEST_URL: &str = "https://github.com/oven-sh/bun/releases/latest";
pub(crate) const BUN_GITHUB_RELEASE_BASE: &str =
    "https://github.com/oven-sh/bun/releases/latest/download";
pub(crate) const BUN_GITHUB_TAG_DOWNLOAD_BASE: &str =
    "https://github.com/oven-sh/bun/releases/download";
pub(crate) const BUN_CN_MIRROR_PREFIX: &str = "https://gh-proxy.org/";

/// Hard cap on a downloaded Bun release zip archive (official zips are ~40-60 MB).
pub const MAX_BUN_ZIP_BYTES: u64 = 512 * 1024 * 1024;
/// Hard cap on the extracted single `bun` binary (guards against zip bombs).
pub const MAX_BUN_BINARY_BYTES: u64 = 512 * 1024 * 1024;
/// Hard cap on npm registry JSON metadata responses.
pub const MAX_REGISTRY_JSON_BYTES: usize = 4 * 1024 * 1024;
/// Hard cap on Bun `SHASUMS256.txt` responses.
pub const MAX_SHASUMS_BYTES: usize = 256 * 1024;

/// Upper bound for an install subprocess (npm install / Chromium download).
pub const BUN_INSTALL_BUDGET: Duration = Duration::from_secs(15 * 60);
/// Probes (`bun --version`, module import check) only load local files.
pub const BUN_PROBE_BUDGET: Duration = Duration::from_secs(60);

/// Interval between loopback health probes.
pub const PROBE_INTERVAL: Duration = Duration::from_millis(500);
/// Per-request timeout for a loopback health probe.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Per-request timeout for loopback engine calls.
const LOOPBACK_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// How Bun install/update subprocesses should route outbound network requests,
/// matching Papr's persisted `net_proxy` setting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineProxyMode {
    System,
    None,
    Explicit(String),
}

impl EngineProxyMode {
    pub fn from_setting(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("") {
            "" | "system" => Self::System,
            "none" => Self::None,
            custom => Self::Explicit(custom.to_string()),
        }
    }
}

/// Environment variables engine processes may inherit. Everything else is
/// stripped so child processes only receive the minimum needed to run Bun and
/// reach the network.
pub const ENV_ALLOWLIST: &[&str] = &[
    // Unix basics.
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TZ",
    "USER",
    "LOGNAME",
    "SHELL",
    // TLS trust store overrides (custom CAs).
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    // Windows basics Bun/Node/Playwright expect.
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
    "PROGRAMFILES",
    "PROGRAMDATA",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERPROFILE",
    "ALLUSERSPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "WINDIR",
    // Proxy egress.
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "PROXY_URI",
];

pub fn bun_filename() -> &'static str {
    if cfg!(windows) {
        "bun.exe"
    } else {
        "bun"
    }
}

pub fn bun_bin(root: &Path) -> PathBuf {
    root.join("bin").join(bun_filename())
}

pub fn npm_registry_url(use_cn_mirror: bool) -> &'static str {
    if use_cn_mirror {
        NPM_REGISTRY_CN
    } else {
        NPM_REGISTRY_DEFAULT
    }
}

pub fn is_regular_file(path: &Path) -> bool {
    path.symlink_metadata()
        .map(|m| m.is_file())
        .unwrap_or(false)
}

pub fn is_executable_regular_file(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn dir_is_non_empty(path: &Path) -> bool {
    path.is_dir()
        && std::fs::read_dir(path)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false)
}

/// Resolve an already-installed `bun` binary, preferring any valid shared path
/// (such as RSSHub's installed Bun) before falling back to `local_bin`.
/// Returns `(path, is_shared)`.
pub fn resolve_existing_bun(local_bin: &Path, shared_bins: &[PathBuf]) -> Option<(PathBuf, bool)> {
    for candidate in shared_bins {
        if is_executable_regular_file(candidate) {
            return Some((candidate.clone(), true));
        }
    }
    if is_executable_regular_file(local_bin) {
        return Some((local_bin.to_path_buf(), false));
    }
    None
}

pub fn allowlisted_host_env() -> BTreeMap<String, String> {
    ENV_ALLOWLIST
        .iter()
        .filter_map(|key| {
            std::env::var(key)
                .ok()
                .map(|value| ((*key).to_string(), value))
        })
        .collect()
}

pub fn bun_command(
    bun_bin: &Path,
    cwd: Option<&Path>,
    proxy: &EngineProxyMode,
) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(bun_bin);
    cmd.env_clear().kill_on_drop(true);
    // Every bun subprocess may talk TLS (registry, downloads); trust the OS
    // store so enterprise MITM roots work, with verification intact.
    cmd.env("NODE_USE_SYSTEM_CA", "1");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    for (k, v) in allowlisted_host_env() {
        cmd.env(k, v);
    }
    match proxy {
        EngineProxyMode::System => {}
        EngineProxyMode::None => {
            for k in [
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
                "PROXY_URI",
            ] {
                cmd.env_remove(k);
            }
        }
        EngineProxyMode::Explicit(url) => {
            cmd.env_remove("PROXY_URI");
            // The Rust client's `Proxy::all` ignores NO_PROXY, so bun must too.
            cmd.env_remove("NO_PROXY");
            cmd.env_remove("no_proxy");
            for k in [
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            ] {
                cmd.env(k, url);
            }
        }
    }
    cmd
}

pub async fn run_bun(
    mut cmd: tokio::process::Command,
    label: &str,
    action: &str,
    budget: Duration,
) -> AppResult<std::process::Output> {
    tokio::time::timeout(budget, cmd.output())
        .await
        .map_err(|_| AppError::other(format!("{label}: {action} timed out")))?
        .map_err(|e| AppError::other(format!("{label}: {action}: {e}")))
}

pub fn format_cmd_failure(label: &str, action: &str, output: &std::process::Output) -> AppError {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = match (stderr.is_empty(), stdout.is_empty()) {
        (false, true) => stderr,
        (true, false) => stdout,
        (false, false) => format!("{stderr}\n{stdout}"),
        (true, true) => "no output".to_string(),
    };
    let clipped: String = detail.chars().take(1000).collect();
    AppError::other(format!(
        "{label}: {action} failed ({}): {clipped}",
        output.status
    ))
}

/// Validate that `version` is a plain npm version string (rejects aliases like
/// `npm:...`, git/file URLs, and shell metacharacters).
pub fn validate_npm_version(label: &str, pkg: &str, version: &str) -> AppResult<()> {
    let valid = version.len() <= 64
        && version.starts_with(|c: char| c.is_ascii_digit())
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    if !valid {
        return Err(AppError::other(format!(
            "{label}: invalid {pkg} version {version:?}"
        )));
    }
    Ok(())
}

/// Fetch the latest published version string of an npm package from a registry
/// `.../latest` endpoint.
pub async fn fetch_npm_latest_version(
    client: &reqwest::Client,
    url: &str,
    label: &str,
    package_name: &str,
) -> AppResult<String> {
    let mut resp = client.get(url).send().await?.error_for_status()?;
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_REGISTRY_JSON_BYTES {
            return Err(AppError::other(format!(
                "{label}: registry response exceeded size limit"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    #[derive(Deserialize)]
    struct NpmLatest {
        version: String,
    }
    let parsed: NpmLatest = serde_json::from_slice(&buf)
        .map_err(|e| AppError::other(format!("{label}: parse registry metadata: {e}")))?;
    let latest_version = parsed.version.trim().to_string();
    if latest_version.is_empty() {
        return Err(AppError::other(format!(
            "{label}: registry returned empty {package_name} version"
        )));
    }
    Ok(latest_version)
}

/// Read the `version` field from `<app_dir>/node_modules/<package_name>/package.json`.
pub fn read_installed_npm_version(
    app_dir: &Path,
    package_name: &str,
    label: &str,
) -> AppResult<String> {
    let pkg_path = app_dir
        .join("node_modules")
        .join(package_name)
        .join("package.json");
    let raw = std::fs::read_to_string(&pkg_path).map_err(|e| {
        AppError::other(format!(
            "{label}: read {package_name} package.json at {}: {e}",
            pkg_path.display()
        ))
    })?;
    #[derive(Deserialize)]
    struct PkgJson {
        version: String,
    }
    let pkg: PkgJson = serde_json::from_str(&raw)
        .map_err(|e| AppError::other(format!("{label}: parse {package_name} package.json: {e}")))?;
    let ver = pkg.version.trim().to_string();
    if ver.is_empty() {
        return Err(AppError::other(format!(
            "{label}: {package_name} package.json has empty version"
        )));
    }
    Ok(ver)
}

/// Compare two npm/SemVer strings (`a` vs `b`), supporting CalVer prerelease
/// tags (e.g. `YYYY.MM.DD-build.g<sha>`) as well as standard SemVer.
pub fn compare_npm_versions(a: &str, b: &str) -> Ordering {
    fn strip_prefix_and_build(s: &str) -> &str {
        let s = s.trim();
        let s = s.strip_prefix('v').unwrap_or(s);
        s.split('+').next().unwrap_or(s)
    }
    fn parse_parts(s: &str) -> (&str, Option<&str>) {
        match s.split_once('-') {
            Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
            _ => (s, None),
        }
    }
    fn compare_core(a: &str, b: &str) -> Ordering {
        let a_parts: Vec<&str> = a.split('.').collect();
        let b_parts: Vec<&str> = b.split('.').collect();
        let max_len = a_parts.len().max(b_parts.len());
        let a_nums: Option<Vec<u64>> = a_parts.iter().map(|p| p.parse::<u64>().ok()).collect();
        let b_nums: Option<Vec<u64>> = b_parts.iter().map(|p| p.parse::<u64>().ok()).collect();
        if let (Some(an), Some(bn)) = (a_nums, b_nums) {
            for i in 0..max_len {
                let x = an.get(i).copied().unwrap_or(0);
                let y = bn.get(i).copied().unwrap_or(0);
                match x.cmp(&y) {
                    Ordering::Equal => {}
                    ord => return ord,
                }
            }
            return Ordering::Equal;
        }
        a_parts.cmp(&b_parts)
    }
    fn compare_prerelease(a: &str, b: &str) -> Ordering {
        let a_ids: Vec<&str> = a.split('.').collect();
        let b_ids: Vec<&str> = b.split('.').collect();
        for (x, y) in a_ids.iter().zip(b_ids.iter()) {
            let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
                (Ok(nx), Ok(ny)) => nx.cmp(&ny),
                (Ok(_), Err(_)) => Ordering::Less,
                (Err(_), Ok(_)) => Ordering::Greater,
                (Err(_), Err(_)) => x.cmp(y),
            };
            if ord != Ordering::Equal {
                return ord;
            }
        }
        a_ids.len().cmp(&b_ids.len())
    }

    let (ca, pa) = parse_parts(strip_prefix_and_build(a));
    let (cb, pb) = parse_parts(strip_prefix_and_build(b));
    match compare_core(ca, cb) {
        Ordering::Equal => match (pa, pb) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(x), Some(y)) => compare_prerelease(x, y),
        },
        ord => ord,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BunDownloadSource {
    pub url: String,
    pub expected_sha256: Option<String>,
}

pub fn bun_release_asset(os: &str, arch: &str, label: &str) -> AppResult<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Ok("bun-darwin-aarch64.zip"),
        ("macos", "x86_64") => Ok("bun-darwin-x64.zip"),
        ("linux", "x86_64") => Ok("bun-linux-x64.zip"),
        ("linux", "aarch64") => Ok("bun-linux-aarch64.zip"),
        ("windows", "x86_64") => Ok("bun-windows-x64.zip"),
        _ => Err(AppError::other(format!(
            "{label}: unsupported platform for Bun bootstrap: {os}/{arch}"
        ))),
    }
}

pub fn extract_bun_tag_from_url(url: &reqwest::Url) -> Option<String> {
    let mut segs = url.path_segments()?;
    while let Some(seg) = segs.next() {
        if seg == "releases" && segs.next() == Some("tag") {
            let tag = segs.next()?.trim();
            if !tag.is_empty() {
                return Some(tag.to_string());
            }
        }
    }
    None
}

pub fn parse_shasums256(content: &str, asset: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        let name = name_raw.trim_start_matches('*');
        if name == asset && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn build_bun_download_sources(
    asset: &str,
    use_cn_mirror: bool,
    official_release: Option<(&str, &str)>,
) -> Vec<BunDownloadSource> {
    if let Some((tag, sha256)) = official_release {
        let direct = format!("{BUN_GITHUB_TAG_DOWNLOAD_BASE}/{tag}/{asset}");
        if use_cn_mirror {
            vec![
                BunDownloadSource {
                    url: format!("{BUN_CN_MIRROR_PREFIX}{direct}"),
                    expected_sha256: Some(sha256.to_string()),
                },
                BunDownloadSource {
                    url: direct,
                    expected_sha256: Some(sha256.to_string()),
                },
            ]
        } else {
            vec![BunDownloadSource {
                url: direct,
                expected_sha256: Some(sha256.to_string()),
            }]
        }
    } else {
        // Without an official SHA-256 digest from GitHub, refuse third-party
        // mirrors so an unverified mirror archive is never extracted/executed.
        vec![BunDownloadSource {
            url: format!("{BUN_GITHUB_RELEASE_BASE}/{asset}"),
            expected_sha256: None,
        }]
    }
}

pub async fn fetch_official_bun_release_digest(
    client: &reqwest::Client,
    asset: &str,
) -> Option<(String, String)> {
    let head_resp = client.head(BUN_GITHUB_LATEST_URL).send().await;
    let tag = match head_resp {
        Ok(r) if r.status().is_success() => extract_bun_tag_from_url(r.url()),
        _ => None,
    };
    let tag = match tag {
        Some(t) => t,
        None => {
            let get_resp = client
                .get(BUN_GITHUB_LATEST_URL)
                .send()
                .await
                .ok()?
                .error_for_status()
                .ok()?;
            extract_bun_tag_from_url(get_resp.url())?
        }
    };

    let shasums_url = format!("{BUN_GITHUB_TAG_DOWNLOAD_BASE}/{tag}/SHASUMS256.txt");
    let mut resp = client
        .get(&shasums_url)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if buf.len() + chunk.len() > MAX_SHASUMS_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(buf).ok()?;
    let sha = parse_shasums256(&text, asset)?;
    Some((tag, sha))
}

pub async fn read_bun_version(bun_bin: &Path, label: &str) -> AppResult<String> {
    let mut cmd = bun_command(bun_bin, None, &EngineProxyMode::None);
    cmd.arg("--version");
    let output = run_bun(cmd, label, "run bun --version", BUN_PROBE_BUDGET).await?;
    if !output.status.success() {
        return Err(format_cmd_failure(label, "bun --version", &output));
    }
    let ver = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if ver.is_empty() {
        return Err(AppError::other(format!(
            "{label}: bun --version returned empty"
        )));
    }
    Ok(ver)
}

/// Result of resolving or bootstrapping Bun.
#[derive(Debug, Clone)]
pub struct ResolvedBun {
    pub path: PathBuf,
    pub version: String,
    pub shared: bool,
}

/// Ensure a working `bun` binary is available: first checks any `shared_bins`
/// (e.g., RSSHub's installed `bin/bun`), then `<root>/bin/bun(.exe)`, and only
/// downloads Bun into `<root>/bin/bun(.exe)` if none are usable.
pub async fn ensure_bun(
    root: &Path,
    shared_bins: &[PathBuf],
    client: &reqwest::Client,
    use_cn_mirror: bool,
    label: &str,
) -> AppResult<ResolvedBun> {
    for candidate in shared_bins {
        if is_executable_regular_file(candidate) {
            if let Ok(version) = read_bun_version(candidate, label).await {
                return Ok(ResolvedBun {
                    path: candidate.clone(),
                    version,
                    shared: true,
                });
            }
        }
    }

    let local_bin = bun_bin(root);
    if is_executable_regular_file(&local_bin) {
        if let Ok(version) = read_bun_version(&local_bin, label).await {
            return Ok(ResolvedBun {
                path: local_bin,
                version,
                shared: false,
            });
        }
    }

    let asset = bun_release_asset(std::env::consts::OS, std::env::consts::ARCH, label)?;
    let official = fetch_official_bun_release_digest(client, asset).await;
    if use_cn_mirror && official.is_none() {
        log::warn!(
            "{label}: could not fetch official Bun SHASUMS256.txt; skipping mirror and downloading directly from GitHub"
        );
    }
    let sources = build_bun_download_sources(
        asset,
        use_cn_mirror,
        official.as_ref().map(|(t, s)| (t.as_str(), s.as_str())),
    );
    let version = ensure_bun_with_sources(root, client, &sources, label).await?;
    Ok(ResolvedBun {
        path: local_bin,
        version,
        shared: false,
    })
}

pub async fn ensure_bun_with_sources(
    root: &Path,
    client: &reqwest::Client,
    sources: &[BunDownloadSource],
    label: &str,
) -> AppResult<String> {
    let bun_path = bun_bin(root);
    if is_executable_regular_file(&bun_path) {
        if let Ok(ver) = read_bun_version(&bun_path, label).await {
            return Ok(ver);
        }
    }

    std::fs::create_dir_all(root.join("bin"))
        .map_err(|e| AppError::other(format!("{label}: create bin dir: {e}")))?;

    let expected_name = bun_filename();
    let mut last_err: Option<AppError> = None;

    for (idx, source) in sources.iter().enumerate() {
        let tmp_zip = root.join(format!(
            ".bun-download-{}-{}-{idx}.zip",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        let attempt = async {
            download_bun_zip(
                client,
                &source.url,
                &tmp_zip,
                source.expected_sha256.as_deref(),
                label,
            )
            .await?;
            let zip_for_extract = tmp_zip.clone();
            let bin_dest = bun_path.clone();
            let label_owned = label.to_string();
            tokio::task::spawn_blocking(move || {
                extract_bun_from_zip(&zip_for_extract, &bin_dest, expected_name, &label_owned)
            })
            .await
            .map_err(|e| AppError::other(format!("{label}: extract bun task: {e}")))??;
            if !is_executable_regular_file(&bun_path) {
                return Err(AppError::other(format!(
                    "{label}: extracted bun binary is not a regular executable"
                )));
            }
            read_bun_version(&bun_path, label).await
        }
        .await;

        let _ = std::fs::remove_file(&tmp_zip);
        match attempt {
            Ok(ver) => return Ok(ver),
            Err(err) => {
                log::warn!("{label}: bun bootstrap from {} failed: {err}", source.url);
                last_err = Some(err);
            }
        }
    }

    Err(last_err
        .unwrap_or_else(|| AppError::other(format!("{label}: failed to bootstrap Bun runtime"))))
}

pub async fn download_bun_zip(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_sha256: Option<&str>,
    label: &str,
) -> AppResult<()> {
    let mut resp = client.get(url).send().await?.error_for_status()?;
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_BUN_ZIP_BYTES)
    {
        return Err(AppError::other(format!(
            "{label}: bun release archive exceeds size cap"
        )));
    }
    let mut file = std::fs::File::create(dest)
        .map_err(|e| AppError::other(format!("{label}: create temp zip: {e}")))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    while let Some(chunk) = resp.chunk().await? {
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_BUN_ZIP_BYTES {
            return Err(AppError::other(format!(
                "{label}: bun release archive exceeds size cap"
            )));
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .map_err(|e| AppError::other(format!("{label}: write temp zip: {e}")))?;
    }
    file.flush()
        .map_err(|e| AppError::other(format!("{label}: flush temp zip: {e}")))?;
    if let Some(expected) = expected_sha256 {
        let actual = format!("{:x}", hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected.trim()) {
            let _ = std::fs::remove_file(dest);
            return Err(AppError::other(format!(
                "{label}: bun zip checksum mismatch (expected {expected}, got {actual})"
            )));
        }
    }
    Ok(())
}

/// Extract ONLY the `bun(.exe)` regular file from a Bun release zip into
/// `dest_bin`, enforcing zip-slip/traversal guards, rejecting symlinks, and
/// capping extracted byte count.
pub fn extract_bun_from_zip(
    zip_path: &Path,
    dest_bin: &Path,
    expected_name: &str,
    label: &str,
) -> AppResult<()> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| AppError::other(format!("{label}: open bun zip: {e}")))?;
    let mut zip = zip::ZipArchive::new(std::io::BufReader::new(file))
        .map_err(|e| AppError::other(format!("{label}: invalid bun zip: {e}")))?;

    let bin_dir = dest_bin
        .parent()
        .ok_or_else(|| AppError::other(format!("{label}: invalid bin destination")))?;
    std::fs::create_dir_all(bin_dir)
        .map_err(|e| AppError::other(format!("{label}: create bin dir: {e}")))?;

    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| AppError::other(format!("{label}: read zip entry: {e}")))?;
        let Some(rel) = entry.enclosed_name() else {
            return Err(AppError::other(format!(
                "{label}: unsafe path in bun zip: {:?}",
                entry.name()
            )));
        };
        if entry.is_dir() {
            continue;
        }
        let is_symlink = entry.is_symlink()
            || entry
                .unix_mode()
                .is_some_and(|m| (m & 0o170000) == 0o120000);
        if is_symlink {
            continue;
        }
        if rel.file_name().and_then(|n| n.to_str()) != Some(expected_name) {
            continue;
        }
        if entry.size() > MAX_BUN_BINARY_BYTES {
            return Err(AppError::other(format!(
                "{label}: bun binary in zip exceeds size cap"
            )));
        }

        let tmp_bin = bin_dir.join(format!(".bun-tmp-{}", std::process::id()));
        let write_result = (|| -> AppResult<()> {
            let mut out = std::fs::File::create(&tmp_bin)
                .map_err(|e| AppError::other(format!("{label}: create bun binary: {e}")))?;
            let mut buf = [0u8; 64 * 1024];
            let mut total: u64 = 0;
            loop {
                let n = entry
                    .read(&mut buf)
                    .map_err(|e| AppError::other(format!("{label}: read bun binary: {e}")))?;
                if n == 0 {
                    break;
                }
                total = total.saturating_add(n as u64);
                if total > MAX_BUN_BINARY_BYTES {
                    return Err(AppError::other(format!(
                        "{label}: extracted bun binary exceeds size cap"
                    )));
                }
                out.write_all(&buf[..n])
                    .map_err(|e| AppError::other(format!("{label}: write bun binary: {e}")))?;
            }
            out.flush()
                .map_err(|e| AppError::other(format!("{label}: flush bun binary: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| AppError::other(format!("{label}: chmod bun binary: {e}")))?;
            }
            if dest_bin.symlink_metadata().is_ok() {
                let _ = std::fs::remove_file(dest_bin);
            }
            std::fs::rename(&tmp_bin, dest_bin)
                .map_err(|e| AppError::other(format!("{label}: place bun binary: {e}")))?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = std::fs::remove_file(&tmp_bin);
        }
        return write_result;
    }

    Err(AppError::other(format!(
        "{label}: {expected_name} not found in downloaded zip"
    )))
}

/// Rename with short retries to tolerate transient Windows directory locks.
pub fn rename_with_retry(from: &Path, to: &Path, label: &str, action: &str) -> AppResult<()> {
    let mut last = None;
    for attempt in 0..5 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
    }
    Err(AppError::other(format!(
        "{label}: {action}: {}",
        last.expect("at least one attempt")
    )))
}

/// Atomically serialize `value` as pretty JSON to `dest`.
pub fn write_json_atomic<T: Serialize>(dest: &Path, value: &T, label: &str) -> AppResult<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| AppError::other(format!("{label}: serialize manifest: {e}")))?;
    let parent = dest
        .parent()
        .ok_or_else(|| AppError::other(format!("{label}: invalid manifest path")))?;
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("engine.json");
    let tmp = parent.join(format!(".{name}.tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes)
        .map_err(|e| AppError::other(format!("{label}: write manifest: {e}")))?;
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::other(format!("{label}: finalize manifest: {e}")));
    }
    Ok(())
}

/// Shared HTTP client for loopback requests to local Bun engines.
/// Deliberately bypasses every configured proxy and never follows redirects:
/// callers validate the initial URL against `http://127.0.0.1:<port>`, and the
/// local engine must not be able to redirect the client to another host.
pub fn loopback_client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(LOOPBACK_REQUEST_TIMEOUT)
            .build()
            .expect("failed to build engine loopback client")
    });
    &CLIENT
}

/// Grab a random free loopback port: bind port 0, read the assignment, drop.
pub fn free_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Poll `http://127.0.0.1:{port}/healthz` until it answers or the budget runs out.
pub async fn wait_healthy(port: u16, budget: Duration) -> bool {
    let client = loopback_client();
    let url = format!("http://127.0.0.1:{port}/healthz");
    let deadline = Instant::now() + budget;
    loop {
        if Instant::now() >= deadline {
            return false;
        }
        if let Ok(_resp) = client.get(&url).timeout(PROBE_TIMEOUT).send().await {
            return true;
        }
        tokio::time::sleep(PROBE_INTERVAL).await;
    }
}

/// Result of querying an npm registry for the latest package version and
/// comparing it against an optionally installed local version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpmUpdateCheck {
    pub current_version: Option<String>,
    pub latest_version: String,
    pub update_available: bool,
}

/// Query the configured npm registry (`use_cn_mirror` toggles npmmirror) for
/// `package_name`'s `latest` version and compute whether an update is available.
pub async fn check_npm_update(
    client: &reqwest::Client,
    use_cn_mirror: bool,
    package_name: &str,
    current_version: Option<String>,
    label: &str,
) -> AppResult<NpmUpdateCheck> {
    let registry = npm_registry_url(use_cn_mirror);
    let url = format!("{registry}/{package_name}/latest");
    check_npm_update_from_url(client, &url, package_name, current_version, label).await
}

/// Query a specific npm registry `.../latest` URL for `package_name` and
/// compare it against `current_version`.
pub async fn check_npm_update_from_url(
    client: &reqwest::Client,
    url: &str,
    package_name: &str,
    current_version: Option<String>,
    label: &str,
) -> AppResult<NpmUpdateCheck> {
    let latest_version = fetch_npm_latest_version(client, url, label, package_name).await?;
    let update_available = match current_version.as_deref() {
        None => true,
        Some(cur) => compare_npm_versions(&latest_version, cur) == Ordering::Greater,
    };
    Ok(NpmUpdateCheck {
        current_version,
        latest_version,
        update_available,
    })
}

/// Static configuration for a locally managed Bun loopback process.
#[derive(Debug, Clone)]
pub struct BunProcessConfig {
    pub root: PathBuf,
    pub label: &'static str,
    pub start_error_code: &'static str,
    pub start_budget: Duration,
    pub ping_budget: Duration,
    pub idle_timeout: Duration,
    pub idle_check_interval: Duration,
}

struct RunningProcess {
    child: tokio::process::Child,
    port: u16,
    last_used: Instant,
    watcher: tokio::task::JoinHandle<()>,
}

/// Composable lifecycle controller for a local Bun loopback engine process.
///
/// Coordinates `running`, `spawn_lock`, and `install_lock` so:
/// - `probe_running` never blocks on cold starts or long downloads;
/// - `ensure_with` performs double-checked locking, health probing with zombie
///   reaping, dual-handle `engine.log` redirection, concurrent cold-start
///   winner reuse, and idle watchdog supervision;
/// - `install_lock` serializes installs/updates without blocking `ensure_with`,
///   taking `spawn_lock` only during the brief stop-and-publish step;
/// - `uninstall_preserving_log` acquires `install_lock` then `spawn_lock`,
///   stops the running process, and removes everything under `root` except
///   `engine.log`.
pub struct BunProcessController {
    config: BunProcessConfig,
    running: std::sync::Arc<tokio::sync::Mutex<Option<RunningProcess>>>,
    spawn_lock: std::sync::Arc<tokio::sync::Mutex<()>>,
    install_lock: std::sync::Arc<tokio::sync::Mutex<()>>,
}

impl BunProcessController {
    pub fn new(config: BunProcessConfig) -> Self {
        Self {
            config,
            running: std::sync::Arc::new(tokio::sync::Mutex::new(None)),
            spawn_lock: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            install_lock: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn root(&self) -> &Path {
        &self.config.root
    }

    pub async fn lock_install(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.install_lock.lock().await
    }

    pub async fn lock_spawn(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.spawn_lock.lock().await
    }

    /// Non-blocking liveness probe of the tracked child process and its port.
    pub async fn probe_running(&self) -> (bool, Option<u16>) {
        let mut guard = self.running.lock().await;
        match guard.as_mut() {
            Some(r) => (
                r.child.try_wait().map(|s| s.is_none()).unwrap_or(false),
                Some(r.port),
            ),
            None => (false, None),
        }
    }

    /// Ensure a healthy process is running and return its loopback port.
    pub async fn ensure_with<F, M>(&self, build_cmd: F, map_spawn_err: M) -> AppResult<u16>
    where
        F: FnOnce(u16) -> AppResult<tokio::process::Command>,
        M: FnOnce(&std::io::Error) -> AppError,
    {
        if let Some(port) = self.try_running().await {
            return Ok(port);
        }
        let _spawn = self.spawn_lock.lock().await;
        if let Some(port) = self.try_running().await {
            return Ok(port);
        }
        self.cold_start_with(self.config.start_budget, build_cmd, map_spawn_err)
            .await
    }

    async fn try_running(&self) -> Option<u16> {
        let mut guard = self.running.lock().await;
        let r = guard.as_mut()?;
        let alive = r.child.try_wait().map(|s| s.is_none()).unwrap_or(false);
        if alive && wait_healthy(r.port, self.config.ping_budget).await {
            r.last_used = Instant::now();
            return Some(r.port);
        }
        log::info!("{}: not healthy; restarting", self.config.label);
        if let Some(mut dead) = guard.take() {
            dead.watcher.abort();
            let _ = dead.child.kill().await;
            // Reap so the killed process cannot linger as a zombie.
            let _ = dead.child.wait().await;
        }
        None
    }

    /// Cold-start a new process using a custom startup health-check `budget`.
    pub async fn cold_start_with<F, M>(
        &self,
        budget: Duration,
        build_cmd: F,
        map_spawn_err: M,
    ) -> AppResult<u16>
    where
        F: FnOnce(u16) -> AppResult<tokio::process::Command>,
        M: FnOnce(&std::io::Error) -> AppError,
    {
        let label = self.config.label;
        let port =
            free_port().map_err(|e| AppError::other(format!("{label}: no free port: {e}")))?;
        let mut cmd = build_cmd(port)?;

        let log_path = self.config.root.join("engine.log");
        // The log file is opened twice (stdout + stderr share it in append
        // mode), so a run's output interleaves into one chronological tail.
        let log_out = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| AppError::other(format!("{label}: open log: {e}")))?;
        let log_err = log_out
            .try_clone()
            .map_err(|e| AppError::other(format!("{label}: open log: {e}")))?;

        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::from(log_out))
            .stderr(std::process::Stdio::from(log_err))
            .kill_on_drop(true);

        log::info!(
            "{label}: starting {} on 127.0.0.1:{port}",
            cmd.as_std().get_program().to_string_lossy()
        );
        let mut child = cmd.spawn().map_err(|e| map_spawn_err(&e))?;

        if wait_healthy(port, budget).await {
            let mut guard = self.running.lock().await;
            if let Some(existing) = guard.as_mut() {
                if existing
                    .child
                    .try_wait()
                    .map(|s| s.is_none())
                    .unwrap_or(false)
                {
                    log::info!("{label}: another ensure() already started it");
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    existing.last_used = Instant::now();
                    return Ok(existing.port);
                }
            }
            let watcher = spawn_idle_watcher(
                self.running.clone(),
                label,
                self.config.idle_check_interval,
                self.config.idle_timeout,
            );
            *guard = Some(RunningProcess {
                child,
                port,
                last_used: Instant::now(),
                watcher,
            });
            return Ok(port);
        }

        let _ = child.kill().await;
        let _ = child.wait().await;
        log::error!("{label}: did not become healthy within budget; see engine.log");
        Err(AppError::code(self.config.start_error_code))
    }

    /// Refresh the idle timer after a successful request.
    pub async fn touch(&self) {
        if let Some(r) = self.running.lock().await.as_mut() {
            r.last_used = Instant::now();
        }
    }

    /// Stop and reap the running process, if any.
    pub async fn shutdown(&self) {
        let running = self.running.lock().await.take();
        if let Some(mut r) = running {
            log::info!("{}: shutting down", self.config.label);
            r.watcher.abort();
            let _ = r.child.kill().await;
            let _ = r.child.wait().await;
        }
    }

    /// Stop any running process and remove everything under `root` except
    /// `engine.log`. Acquires `install_lock` then `spawn_lock` before shutdown.
    pub async fn uninstall_preserving_log(&self) -> AppResult<()> {
        let _install = self.install_lock.lock().await;
        let _spawn = self.spawn_lock.lock().await;
        self.shutdown().await;
        let root = self.config.root.clone();
        let label = self.config.label;
        tokio::task::spawn_blocking(move || -> AppResult<()> {
            std::fs::create_dir_all(&root)
                .map_err(|e| AppError::other(format!("{label}: create root: {e}")))?;
            for entry in std::fs::read_dir(&root)
                .map_err(|e| AppError::other(format!("{label}: read root: {e}")))?
            {
                let path = entry
                    .map_err(|e| AppError::other(format!("{label}: read root: {e}")))?
                    .path();
                if matches!(
                    path.file_name().and_then(|n| n.to_str()),
                    Some("engine.log")
                ) {
                    continue;
                }
                let _ = if path.is_dir() {
                    std::fs::remove_dir_all(&path)
                } else {
                    std::fs::remove_file(&path)
                };
            }
            Ok(())
        })
        .await
        .map_err(|e| AppError::other(format!("{label}: uninstall task: {e}")))?
    }

    #[cfg(test)]
    pub(crate) async fn inject_running_for_test(&self, child: tokio::process::Child, port: u16) {
        let mut guard = self.running.lock().await;
        if let Some(mut prev) = guard.take() {
            prev.watcher.abort();
            let _ = prev.child.kill().await;
            let _ = prev.child.wait().await;
        }
        *guard = Some(RunningProcess {
            child,
            port,
            last_used: Instant::now(),
            watcher: tokio::spawn(async {}),
        });
    }
}

fn spawn_idle_watcher(
    running: std::sync::Arc<tokio::sync::Mutex<Option<RunningProcess>>>,
    label: &'static str,
    check_interval: Duration,
    idle_timeout: Duration,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(check_interval).await;
            let mut guard = running.lock().await;
            match guard.as_mut() {
                Some(r) => {
                    if r.last_used.elapsed() >= idle_timeout {
                        log::info!("{label}: idle for a while — stopping");
                        if let Some(mut r) = guard.take() {
                            let _ = r.child.kill().await;
                            let _ = r.child.wait().await;
                        }
                        break;
                    }
                }
                None => break,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "papr-bun-runtime-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_controller(root: PathBuf) -> BunProcessController {
        BunProcessController::new(BunProcessConfig {
            root,
            label: "test bun engine",
            start_error_code: "testEngineStart",
            start_budget: Duration::from_secs(5),
            ping_budget: Duration::from_secs(2),
            idle_timeout: Duration::from_secs(60),
            idle_check_interval: Duration::from_secs(10),
        })
    }

    #[cfg(unix)]
    fn http_server_command(port: u16) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new("python3");
        cmd.arg("-c").arg(
            "import os,http.server\n\
             class H(http.server.BaseHTTPRequestHandler):\n\
             \x20 def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'ok')\n\
             \x20 def log_message(self, *a): pass\n\
             http.server.HTTPServer(('127.0.0.1', int(os.environ['PORT'])), H).serve_forever()",
        )
        .env("PORT", port.to_string());
        cmd
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_running_tracks_alive_exited_and_shutdown_states() {
        let root = temp_root("probe");
        let ctrl = test_controller(root.clone());

        assert_eq!(ctrl.probe_running().await, (false, None));

        let port = ctrl
            .ensure_with(
                |p| Ok(http_server_command(p)),
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap();
        assert_eq!(ctrl.probe_running().await, (true, Some(port)));

        // Second ensure_with reuses the already-running healthy process.
        let reused = ctrl
            .ensure_with(
                |_p| Err(AppError::other("should not cold start")),
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap();
        assert_eq!(reused, port);

        ctrl.shutdown().await;
        assert_eq!(ctrl.probe_running().await, (false, None));

        // Inject an already-exited child and verify probe_running reports (false, Some(port)).
        let mut exited = tokio::process::Command::new("sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let _ = exited.wait().await;
        ctrl.inject_running_for_test(exited, 45678).await;
        assert_eq!(ctrl.probe_running().await, (false, Some(45678)));

        ctrl.shutdown().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cold_start_race_reuses_existing_winner_and_kills_loser() {
        let root = temp_root("race");
        let ctrl = test_controller(root.clone());

        let winner_port = ctrl
            .ensure_with(
                |p| Ok(http_server_command(p)),
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap();

        // Simulate a concurrent cold start finishing while `winner_port` is already tracked.
        let returned_port = ctrl
            .cold_start_with(
                Duration::from_secs(5),
                |p| Ok(http_server_command(p)),
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap();

        assert_eq!(returned_port, winner_port);
        assert_eq!(ctrl.probe_running().await, (true, Some(winner_port)));

        ctrl.shutdown().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cold_start_timeout_returns_configured_error_code_and_clears_slot() {
        let root = temp_root("timeout");
        let ctrl = test_controller(root.clone());

        let err = ctrl
            .cold_start_with(
                Duration::from_millis(600),
                |_p| {
                    let mut cmd = tokio::process::Command::new("sh");
                    cmd.args(["-c", "exit 1"]);
                    Ok(cmd)
                },
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap_err();

        assert_eq!(err.code_str(), "testEngineStart");
        assert_eq!(ctrl.probe_running().await, (false, None));
        assert!(root.join("engine.log").is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uninstall_preserving_log_stops_process_and_keeps_only_engine_log() {
        let root = temp_root("uninstall");
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app").join("server.mjs"), "// server").unwrap();
        std::fs::write(root.join("engine.json"), "{}").unwrap();
        std::fs::write(root.join("engine.log"), "existing-log\n").unwrap();

        let ctrl = test_controller(root.clone());
        let port = ctrl
            .ensure_with(
                |p| Ok(http_server_command(p)),
                |e| AppError::other(e.to_string()),
            )
            .await
            .unwrap();
        assert_eq!(ctrl.probe_running().await, (true, Some(port)));

        ctrl.uninstall_preserving_log().await.unwrap();
        assert_eq!(ctrl.probe_running().await, (false, None));
        assert!(!root.join("app").exists());
        assert!(!root.join("engine.json").exists());
        assert!(root.join("engine.log").is_file());
        assert!(std::fs::read_to_string(root.join("engine.log"))
            .unwrap()
            .contains("existing-log"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn check_npm_update_from_url_compares_versions() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for _ in 0..4 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let body = r#"{"name":"demo","version":"2.5.0"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/demo/latest");

        let none = check_npm_update_from_url(&client, &url, "demo", None, "test")
            .await
            .unwrap();
        assert!(none.update_available);
        assert_eq!(none.latest_version, "2.5.0");

        let older = check_npm_update_from_url(&client, &url, "demo", Some("2.4.0".into()), "test")
            .await
            .unwrap();
        assert!(older.update_available);

        let same = check_npm_update_from_url(&client, &url, "demo", Some("2.5.0".into()), "test")
            .await
            .unwrap();
        assert!(!same.update_available);

        let newer = check_npm_update_from_url(&client, &url, "demo", Some("2.6.0".into()), "test")
            .await
            .unwrap();
        assert!(!newer.update_available);

        handle.join().unwrap();
    }
}
