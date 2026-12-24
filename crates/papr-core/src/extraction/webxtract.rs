//! Optional, manually updatable `webxtract` fallback extraction engine
//! (Option 1 — Bun + npm `webxtract`).
//!
//! Architecture mirrors `crates/papr-core/src/ingestion/rsshub/engine.rs` and
//! shares the Bun runtime via [`crate::bun_runtime`]:
//! - **Shared `bun` binary**: if RSSHub has already installed Bun under
//!   `<app_data_dir>/rsshub-engine/bin/bun(.exe)`, this engine reuses that
//!   exact binary without downloading Bun again.
//! - **CN mirror & proxy support**: honors npmmirror (`use_cn_mirror`) and
//!   Papr's `net_proxy` setting.
//! - **Staging verification + atomic publish**: installs `webxtract` into an
//!   isolated `.app-staging-*` directory, verifies the installed package and
//!   entrypoint can be imported by Bun, rejects downgrades, and atomically
//!   swaps `app/` + `engine.json`.
//! - **Loopback worker + idle shutdown**: runs a lightweight Bun HTTP server on
//!   `127.0.0.1:<random_port>` (`GET /healthz`, `POST /extract`) and shuts it
//!   down automatically after 10 idle minutes.
//! - **Mandatory sanitization**: [`WebxtractEngineManager::extract_sanitized`]
//!   always passes `webxtract`'s HTML through [`crate::sanitize::sanitize`].

use crate::bun_runtime::{
    self, EngineProxyMode, BUN_INSTALL_BUDGET, BUN_PROBE_BUDGET, NPM_REGISTRY_CN,
    NPM_REGISTRY_DEFAULT,
};
use crate::error::{AppError, AppResult};
use crate::sanitize;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::process::Child;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

pub const CODE_WEBXTRACT_MISSING: &str = "webxtractEngineMissing";
pub const CODE_WEBXTRACT_START: &str = "webxtractEngineStart";

const ENGINE_FORMAT_VERSION: &str = "1";
const LABEL: &str = "webxtract engine";
const PACKAGE_NAME: &str = "webxtract";

const START_BUDGET: Duration = Duration::from_secs(30);
const PING_BUDGET: Duration = Duration::from_secs(3);
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(60);
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const EXTRACT_TIMEOUT: Duration = Duration::from_secs(45);

const APP_PACKAGE_JSON: &str = "{\"name\":\"papr-webxtract-engine\",\"private\":true}\n";

const STAGING_PROBE_JS: &str = "import('webxtract').then((m) => { const ok = typeof m.extract === 'function' || typeof m.default === 'function' || typeof m.default?.extract === 'function'; if (!ok) { console.error('webxtract package does not export a callable extract function'); process.exit(1); } process.exit(0); }).catch((e) => { console.error(e); process.exit(1); });";

/// Lightweight loopback HTTP server executed by Bun.
/// Exposes:
/// - `GET /healthz` -> 200 OK
/// - `POST /extract` with JSON `{ html, url }` -> JSON `{ html, title, author, description }`
///
/// Exits cleanly when stdin closes (matching RSSHub's magpie host convention).
const APP_SERVER_MJS: &str = r#"import * as mod from "webxtract";

const extractFn =
  (typeof mod.extract === "function" && mod.extract) ||
  (typeof mod.extractFromHtml === "function" && mod.extractFromHtml) ||
  (typeof mod.extractArticle === "function" && mod.extractArticle) ||
  (typeof mod.default === "function" && mod.default) ||
  (typeof mod.default?.extract === "function" && mod.default.extract) ||
  null;

if (!extractFn) {
  throw new Error("webxtract package does not export a supported extract function");
}

function nonEmpty(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const port = Number(process.env.PORT || "0");
if (!Number.isInteger(port) || port <= 0) {
  throw new Error("PORT env var is required");
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const u = new URL(req.url);
    if (req.method === "GET" && u.pathname === "/healthz") {
      return new Response("ok", { status: 200 });
    }
    if (req.method === "POST" && u.pathname === "/extract") {
      try {
        const body = await req.json();
        const html = typeof body?.html === "string" ? body.html : "";
        const url = typeof body?.url === "string" ? body.url : "";
        if (!html) {
          return Response.json({ error: "empty html" }, { status: 400 });
        }
        const opts = url ? { url, formats: ["html"] } : { formats: ["html"] };
        const res = await extractFn(html, opts);
        const extractedHtml =
          (typeof res === "string" && res) ||
          (typeof res?.html === "string" && res.html) ||
          (typeof res?.content === "string" && res.content) ||
          (typeof res?.contentHtml === "string" && res.contentHtml) ||
          "";
        const authorsFallback = Array.isArray(res?.authors)
          ? res.authors
              .filter((a) => typeof a === "string" && a.trim())
              .map((a) => a.trim())
              .join(", ")
          : "";
        return Response.json({
          html: typeof extractedHtml === "string" ? extractedHtml : "",
          title: nonEmpty(res?.title),
          author: nonEmpty(res?.author) ?? nonEmpty(authorsFallback),
          description: nonEmpty(res?.description) ?? nonEmpty(res?.excerpt),
        });
      } catch (err) {
        return Response.json(
          { error: String(err?.message || err) },
          { status: 500 },
        );
      }
    }
    return new Response("not found", { status: 404 });
  },
});

if (process.stdin && typeof process.stdin.on === "function") {
  process.stdin.resume();
  process.stdin.on("end", () => {
    server.stop(true);
    process.exit(0);
  });
}
"#;

/// Persisted `engine.json` manifest for the `webxtract` engine.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebxtractEngineInfo {
    pub version: String,
    pub webxtract_version: String,
    pub bun_version: String,
    pub installed_at: String,
    #[serde(default)]
    pub shared_bun: bool,
}

/// Status reported to the desktop Settings UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebxtractEngineStatus {
    pub installed: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub shared_bun: bool,
    pub info: Option<WebxtractEngineInfo>,
}

/// Update check result reported to the desktop Settings UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebxtractUpdateInfo {
    pub current_version: Option<String>,
    pub latest_version: String,
    pub update_available: bool,
}

/// Raw extraction payload returned by the `webxtract` loopback worker.
/// Callers MUST sanitize `html` via [`crate::sanitize::sanitize`] before
/// storing or rendering it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebxtractOutput {
    pub html: String,
    pub title: Option<String>,
    pub author: Option<String>,
    pub description: Option<String>,
}

struct Running {
    child: Child,
    port: u16,
    last_used: Instant,
    watcher: JoinHandle<()>,
}

/// Manages the optional local Bun + `webxtract` extraction engine.
pub struct WebxtractEngineManager {
    root: PathBuf,
    shared_bun_bins: Vec<PathBuf>,
    running: std::sync::Arc<Mutex<Option<Running>>>,
    spawn_lock: std::sync::Arc<Mutex<()>>,
    install_lock: std::sync::Arc<Mutex<()>>,
}

impl WebxtractEngineManager {
    /// Create a manager rooted at `root`. `shared_bun_bins` lists existing
    /// sibling Bun binaries (such as `<app_data_dir>/rsshub-engine/bin/bun`)
    /// to reuse before downloading Bun locally.
    pub fn new(root: PathBuf, shared_bun_bins: Vec<PathBuf>) -> Self {
        Self {
            root,
            shared_bun_bins,
            running: std::sync::Arc::new(Mutex::new(None)),
            spawn_lock: std::sync::Arc::new(Mutex::new(())),
            install_lock: std::sync::Arc::new(Mutex::new(())),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn app_dir(root: &Path) -> PathBuf {
        root.join("app")
    }

    pub fn server_mjs(root: &Path) -> PathBuf {
        Self::app_dir(root).join("server.mjs")
    }

    pub fn package_dir(root: &Path) -> PathBuf {
        Self::app_dir(root).join("node_modules").join(PACKAGE_NAME)
    }

    /// Resolve a usable Bun binary on disk (shared RSSHub Bun first, then
    /// `<root>/bin/bun`). Returns `(path, is_shared)`.
    pub fn resolve_bun_bin(&self) -> Option<(PathBuf, bool)> {
        let local = bun_runtime::bun_bin(&self.root);
        bun_runtime::resolve_existing_bun(&local, &self.shared_bun_bins)
    }

    /// Return the installed manifest if the engine layout and a usable Bun
    /// binary are present on disk.
    pub fn info(&self) -> Option<WebxtractEngineInfo> {
        let raw = std::fs::read_to_string(self.root.join("engine.json")).ok()?;
        let mut info: WebxtractEngineInfo = serde_json::from_str(&raw).ok()?;
        if info.version != ENGINE_FORMAT_VERSION {
            return None;
        }
        let (_, is_shared) = self.resolve_bun_bin()?;
        if !bun_runtime::is_regular_file(&Self::server_mjs(&self.root))
            || !Self::package_dir(&self.root).is_dir()
        {
            return None;
        }
        info.shared_bun = is_shared;
        Some(info)
    }

    pub fn installed(&self) -> bool {
        self.info().is_some()
    }

    pub async fn status(&self) -> WebxtractEngineStatus {
        let info = self.info();
        let shared_bun = info
            .as_ref()
            .map(|i| i.shared_bun)
            .or_else(|| self.resolve_bun_bin().map(|(_, shared)| shared))
            .unwrap_or(false);
        let (running, port) = {
            let mut guard = self.running.lock().await;
            match guard.as_mut() {
                Some(r) => (
                    r.child.try_wait().map(|s| s.is_none()).unwrap_or(false),
                    Some(r.port),
                ),
                None => (false, None),
            }
        };
        WebxtractEngineStatus {
            installed: info.is_some(),
            running,
            port,
            shared_bun,
            info,
        }
    }

    /// Check npm for the latest `webxtract` package version.
    pub async fn check_update(
        &self,
        client: &reqwest::Client,
        use_cn_mirror: bool,
    ) -> AppResult<WebxtractUpdateInfo> {
        let registry = if use_cn_mirror {
            NPM_REGISTRY_CN
        } else {
            NPM_REGISTRY_DEFAULT
        };
        let url = format!("{registry}/{PACKAGE_NAME}/latest");
        self.check_update_from_url(client, &url).await
    }

    pub(crate) async fn check_update_from_url(
        &self,
        client: &reqwest::Client,
        url: &str,
    ) -> AppResult<WebxtractUpdateInfo> {
        let latest_version =
            bun_runtime::fetch_npm_latest_version(client, url, LABEL, PACKAGE_NAME).await?;
        let current_version = self.info().map(|i| i.webxtract_version);
        let update_available = match current_version.as_deref() {
            None => true,
            Some(cur) => {
                bun_runtime::compare_npm_versions(&latest_version, cur) == Ordering::Greater
            }
        };
        Ok(WebxtractUpdateInfo {
            current_version,
            latest_version,
            update_available,
        })
    }

    /// Install or update the `webxtract` npm package into an isolated staging
    /// directory, verify it can be imported by Bun, and atomically publish it.
    pub async fn install_or_update(
        &self,
        client: &reqwest::Client,
        use_cn_mirror: bool,
        proxy: &EngineProxyMode,
        target_version: Option<&str>,
    ) -> AppResult<WebxtractEngineInfo> {
        let _install = self.install_lock.lock().await;

        std::fs::create_dir_all(&self.root)
            .map_err(|e| AppError::other(format!("{LABEL}: create root: {e}")))?;

        let target_version = target_version.map(str::trim).filter(|v| !v.is_empty());
        if let Some(v) = target_version {
            bun_runtime::validate_npm_version(LABEL, PACKAGE_NAME, v)?;
        }
        let spec = match target_version {
            Some(v) => format!("{PACKAGE_NAME}@{v}"),
            None => format!("{PACKAGE_NAME}@latest"),
        };

        let prev_info = self.info();
        let resolved_bun = bun_runtime::ensure_bun(
            &self.root,
            &self.shared_bun_bins,
            client,
            use_cn_mirror,
            LABEL,
        )
        .await?;

        let stamp = format!(
            "{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        );
        let staging_app = self.root.join(format!(".app-staging-{stamp}"));
        let _ = std::fs::remove_dir_all(&staging_app);

        let stage_result = async {
            std::fs::create_dir_all(&staging_app)
                .map_err(|e| AppError::other(format!("{LABEL}: create staging app: {e}")))?;
            std::fs::write(staging_app.join("package.json"), APP_PACKAGE_JSON)
                .map_err(|e| AppError::other(format!("{LABEL}: write package.json: {e}")))?;

            let registry_arg = format!("--registry={}", bun_runtime::npm_registry_url(use_cn_mirror));
            let mut cmd = bun_runtime::bun_command(&resolved_bun.path, Some(&staging_app), proxy);
            cmd.args(["add", &spec, "--exact", &registry_arg]);

            log::info!(
                "{LABEL}: installing {spec} in staging via {} ({registry_arg}, shared_bun={})",
                resolved_bun.path.display(),
                resolved_bun.shared
            );
            let output =
                bun_runtime::run_bun(cmd, LABEL, "run bun add", BUN_INSTALL_BUDGET).await?;
            if !output.status.success() {
                return Err(bun_runtime::format_cmd_failure(
                    LABEL,
                    &format!("bun add {spec}"),
                    &output,
                ));
            }

            let staged_server = staging_app.join("server.mjs");
            std::fs::write(&staged_server, APP_SERVER_MJS)
                .map_err(|e| AppError::other(format!("{LABEL}: write server.mjs: {e}")))?;

            let installed_version =
                bun_runtime::read_installed_npm_version(&staging_app, PACKAGE_NAME, LABEL)?;

            // Staging verification: probe that Bun can import `webxtract` and it
            // exports a callable extract function.
            let mut probe = bun_runtime::bun_command(
                &resolved_bun.path,
                Some(&staging_app),
                &EngineProxyMode::None,
            );
            probe.args(["-e", STAGING_PROBE_JS]);
            let probe_out =
                bun_runtime::run_bun(probe, LABEL, "verify webxtract import", BUN_PROBE_BUDGET)
                    .await?;
            if !probe_out.status.success() {
                return Err(bun_runtime::format_cmd_failure(
                    LABEL,
                    "verify webxtract import",
                    &probe_out,
                ));
            }

            if let Some(want) = target_version {
                if bun_runtime::compare_npm_versions(&installed_version, want) != Ordering::Equal {
                    return Err(AppError::other(format!(
                        "{LABEL}: registry installed {PACKAGE_NAME} {installed_version}, expected {want}"
                    )));
                }
            }
            if let Some(cur) = prev_info.as_ref().map(|i| i.webxtract_version.as_str()) {
                if bun_runtime::compare_npm_versions(&installed_version, cur) == Ordering::Less {
                    return Err(AppError::other(format!(
                        "{LABEL}: refusing to downgrade {PACKAGE_NAME} {cur} -> {installed_version}"
                    )));
                }
            }

            let info = WebxtractEngineInfo {
                version: ENGINE_FORMAT_VERSION.to_string(),
                webxtract_version: installed_version,
                bun_version: resolved_bun.version,
                installed_at: chrono::Utc::now().to_rfc3339(),
                shared_bun: resolved_bun.shared,
            };

            let _spawn = self.spawn_lock.lock().await;
            self.shutdown().await;
            publish_staged_install(&self.root, &staging_app, &info, &stamp)?;
            Ok(info)
        }
        .await;

        if stage_result.is_err() {
            let _ = std::fs::remove_dir_all(&staging_app);
        }
        stage_result
    }

    /// Ensure the loopback `webxtract` worker is running and return its port.
    pub async fn ensure(&self) -> AppResult<u16> {
        if let Some(port) = self.try_running().await {
            return Ok(port);
        }
        let _spawn = self.spawn_lock.lock().await;
        if let Some(port) = self.try_running().await {
            return Ok(port);
        }
        self.cold_start(START_BUDGET).await
    }

    async fn try_running(&self) -> Option<u16> {
        let mut guard = self.running.lock().await;
        let r = guard.as_mut()?;
        let alive = r.child.try_wait().map(|s| s.is_none()).unwrap_or(false);
        if alive && bun_runtime::wait_healthy(r.port, PING_BUDGET).await {
            r.last_used = Instant::now();
            return Some(r.port);
        }
        log::info!("{LABEL}: worker not healthy; restarting");
        if let Some(mut dead) = guard.take() {
            dead.watcher.abort();
            let _ = dead.child.kill().await;
            let _ = dead.child.wait().await;
        }
        None
    }

    async fn cold_start(&self, budget: Duration) -> AppResult<u16> {
        let _info = self
            .info()
            .ok_or_else(|| AppError::code(CODE_WEBXTRACT_MISSING))?;
        let (bun_bin, _) = self
            .resolve_bun_bin()
            .ok_or_else(|| AppError::code(CODE_WEBXTRACT_MISSING))?;
        let server_mjs = Self::server_mjs(&self.root);
        let app_dir = Self::app_dir(&self.root);
        if !bun_runtime::is_regular_file(&server_mjs) {
            return Err(AppError::code(CODE_WEBXTRACT_MISSING));
        }

        let port = bun_runtime::free_port()
            .map_err(|e| AppError::other(format!("{LABEL}: no free port: {e}")))?;
        let log_path = self.root.join("engine.log");
        let log_out = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| AppError::other(format!("{LABEL}: open log: {e}")))?;
        let log_err = log_out
            .try_clone()
            .map_err(|e| AppError::other(format!("{LABEL}: open log: {e}")))?;

        let mut cmd = bun_runtime::bun_command(&bun_bin, Some(&app_dir), &EngineProxyMode::None);
        cmd.arg("run")
            .arg(&server_mjs)
            .env("PORT", port.to_string())
            .env("NODE_ENV", "production")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::from(log_out))
            .stderr(std::process::Stdio::from(log_err));

        log::info!(
            "{LABEL}: starting {} on 127.0.0.1:{port}",
            bun_bin.display()
        );
        let child = cmd
            .spawn()
            .map_err(|e| AppError::other(format!("{LABEL}: spawn: {e}")))?;

        if bun_runtime::wait_healthy(port, budget).await {
            let mut guard = self.running.lock().await;
            if let Some(existing) = guard.as_mut() {
                if existing
                    .child
                    .try_wait()
                    .map(|s| s.is_none())
                    .unwrap_or(false)
                {
                    let mut loser = child;
                    let _ = loser.kill().await;
                    existing.last_used = Instant::now();
                    return Ok(existing.port);
                }
            }
            let watcher = spawn_idle_watcher(self.running.clone());
            *guard = Some(Running {
                child,
                port,
                last_used: Instant::now(),
                watcher,
            });
            return Ok(port);
        }

        let mut child = child;
        let _ = child.kill().await;
        let _ = child.wait().await;
        log::error!("{LABEL}: did not become healthy within budget; see engine.log");
        Err(AppError::code(CODE_WEBXTRACT_START))
    }

    /// Run `webxtract` on `(html, url)` and return its raw output.
    /// Prefer [`Self::extract_sanitized`] for any HTML stored in SQLite or
    /// rendered in the reader.
    pub async fn extract_raw(&self, html: &str, url: &str) -> AppResult<WebxtractOutput> {
        let port = self.ensure().await?;
        let endpoint = format!("http://127.0.0.1:{port}/extract");
        let resp = bun_runtime::loopback_client()
            .post(&endpoint)
            .timeout(EXTRACT_TIMEOUT)
            .json(&serde_json::json!({ "html": html, "url": url }))
            .send()
            .await
            .map_err(|e| AppError::other(format!("{LABEL}: extract request failed: {e}")))?;

        self.touch().await;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(AppError::other(format!(
                "{LABEL}: extract returned {status}: {body}"
            )));
        }

        let parsed: WebxtractOutput = resp
            .json()
            .await
            .map_err(|e| AppError::other(format!("{LABEL}: invalid extract response: {e}")))?;
        if parsed.html.trim().is_empty() {
            return Err(AppError::code("noExtractableContent"));
        }
        Ok(parsed)
    }

    /// Run `webxtract` on `(html, url)` and **always** pass the returned HTML
    /// through [`crate::sanitize::sanitize`] before returning it.
    pub async fn extract_sanitized(&self, html: &str, url: &str) -> AppResult<WebxtractOutput> {
        let mut out = self.extract_raw(html, url).await?;
        out.html = sanitize::sanitize(&out.html, Some(url));
        if sanitize::html_to_text(&out.html).trim().is_empty() && out.html.trim().is_empty() {
            return Err(AppError::code("noExtractableContent"));
        }
        Ok(out)
    }

    pub async fn touch(&self) {
        if let Some(r) = self.running.lock().await.as_mut() {
            r.last_used = Instant::now();
        }
    }

    pub async fn shutdown(&self) {
        let running = self.running.lock().await.take();
        if let Some(mut r) = running {
            log::info!("{LABEL}: shutting down");
            r.watcher.abort();
            let _ = r.child.kill().await;
            let _ = r.child.wait().await;
        }
    }

    /// Remove the installed `webxtract` engine under `<root>` (keeping
    /// `engine.log`). Never touches any shared Bun binary owned by RSSHub.
    pub async fn uninstall(&self) -> AppResult<()> {
        let _install = self.install_lock.lock().await;
        let _spawn = self.spawn_lock.lock().await;
        self.shutdown().await;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || -> AppResult<()> {
            std::fs::create_dir_all(&root)
                .map_err(|e| AppError::other(format!("{LABEL}: create root: {e}")))?;
            for entry in std::fs::read_dir(&root)
                .map_err(|e| AppError::other(format!("{LABEL}: read root: {e}")))?
            {
                let path = entry
                    .map_err(|e| AppError::other(format!("{LABEL}: read root: {e}")))?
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
        .map_err(|e| AppError::other(format!("{LABEL}: uninstall task: {e}")))?
    }
}

fn publish_staged_install(
    root: &Path,
    staging_app: &Path,
    info: &WebxtractEngineInfo,
    stamp: &str,
) -> AppResult<()> {
    let app_dir = WebxtractEngineManager::app_dir(root);
    let backup_app = root.join(format!(".app-backup-{stamp}"));
    let _ = std::fs::remove_dir_all(&backup_app);

    let had_app = app_dir.exists();
    if had_app {
        bun_runtime::rename_with_retry(&app_dir, &backup_app, LABEL, "backup existing app")?;
    }

    if let Err(e) =
        bun_runtime::rename_with_retry(staging_app, &app_dir, LABEL, "publish staged app")
            .and_then(|()| bun_runtime::write_json_atomic(&root.join("engine.json"), info, LABEL))
    {
        let _ = std::fs::remove_dir_all(&app_dir);
        if had_app {
            let _ = std::fs::rename(&backup_app, &app_dir);
        }
        return Err(e);
    }

    if had_app {
        let _ = std::fs::remove_dir_all(&backup_app);
    }
    Ok(())
}

fn spawn_idle_watcher(running: std::sync::Arc<Mutex<Option<Running>>>) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_CHECK_INTERVAL).await;
            let mut guard = running.lock().await;
            match guard.as_mut() {
                Some(r) => {
                    if r.last_used.elapsed() >= IDLE_TIMEOUT {
                        log::info!("{LABEL}: idle for a while — stopping");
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

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "papr-webxtract-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_executable(path: &Path, content: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reuses_shared_rsshub_bun_binary_and_installs_via_staging() {
        let base = temp_dir("shared-bun");
        let rsshub_bun = base.join("rsshub-engine").join("bin").join("bun");
        let webxtract_root = base.join("webxtract-engine");

        // Fake `bun` executable that supports `--version`, `add webxtract@...`, and `-e` probe.
        let fake_bun = r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.2.10"
  exit 0
fi
if [ "$1" = "add" ]; then
  mkdir -p node_modules/webxtract
  printf '{"name":"webxtract","version":"0.4.2"}\n' > node_modules/webxtract/package.json
  exit 0
fi
if [ "$1" = "-e" ]; then
  exit 0
fi
exit 0
"#;
        write_executable(&rsshub_bun, fake_bun);

        let mgr = WebxtractEngineManager::new(webxtract_root.clone(), vec![rsshub_bun.clone()]);
        assert!(!mgr.installed());

        let client = reqwest::Client::new();
        let info = mgr
            .install_or_update(&client, false, &EngineProxyMode::None, None)
            .await
            .expect("install should succeed");

        assert_eq!(info.webxtract_version, "0.4.2");
        assert_eq!(info.bun_version, "1.2.10");
        assert!(info.shared_bun, "should reuse RSSHub's bun binary");
        assert!(
            !bun_runtime::bun_bin(&webxtract_root).exists(),
            "must not download a duplicate bun into webxtract-engine/bin/"
        );
        assert!(mgr.installed());

        let status = mgr.status().await;
        assert!(status.installed);
        assert!(status.shared_bun);
        assert_eq!(status.info.unwrap().webxtract_version, "0.4.2");

        // Uninstall must remove webxtract files but keep RSSHub's shared bun intact.
        mgr.uninstall().await.unwrap();
        assert!(!mgr.installed());
        assert!(
            rsshub_bun.is_file(),
            "uninstall must never delete RSSHub's shared bun"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn check_update_compares_versions_against_registry() {
        let base = temp_dir("check-update");
        let mgr = WebxtractEngineManager::new(base.clone(), vec![]);

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = r#"{"name":"webxtract","version":"0.5.0"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/webxtract/latest");
        let update = mgr.check_update_from_url(&client, &url).await.unwrap();
        handle.join().unwrap();

        assert_eq!(update.current_version, None);
        assert_eq!(update.latest_version, "0.5.0");
        assert!(update.update_available);

        let _ = std::fs::remove_dir_all(&base);
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let mut header_end: Option<usize> = None;
        let mut content_len: usize = 0;
        loop {
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
            if header_end.is_none() {
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&raw[..end]);
                    for line in headers.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if raw.len() >= end + content_len {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&raw).into_owned()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn extract_sanitized_always_strips_xss_from_webxtract_output() {
        // Spin up a tiny loopback HTTP server simulating the `webxtract` worker
        // returning malicious HTML (`<script>`, `onerror=`, `javascript:` href).
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_http_request(&mut stream);
                let (status, body) = if req.starts_with("GET ") {
                    ("200 OK", "ok".to_string())
                } else {
                    (
                        "200 OK",
                        serde_json::json!({
                            "html": "<article><p onclick=\"steal()\">Recovered body</p><script>alert(1)</script><a href=\"javascript:evil()\">bad</a><img src=\"/pic.png\" onerror=\"x()\"></article>",
                            "title": "Test",
                            "author": "Alice",
                            "description": "Desc"
                        })
                        .to_string(),
                    )
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let base = temp_dir("sanitize-boundary");
        let mgr = WebxtractEngineManager::new(base.clone(), vec![]);

        // Inject a dummy running child pointing at our mock loopback server.
        let child = tokio::process::Command::new("sleep")
            .arg("10")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let watcher = tokio::spawn(async {});
        *mgr.running.lock().await = Some(Running {
            child,
            port,
            last_used: Instant::now(),
            watcher,
        });

        let out = mgr
            .extract_sanitized("<html><body>raw</body></html>", "https://site.test/post")
            .await
            .unwrap();
        mgr.shutdown().await;
        server_thread.join().unwrap();

        assert!(out.html.contains("Recovered body"));
        assert!(
            !out.html.contains("<script"),
            "script must be stripped: {}",
            out.html
        );
        assert!(
            !out.html.contains("onclick"),
            "onclick must be stripped: {}",
            out.html
        );
        assert!(
            !out.html.contains("onerror"),
            "onerror must be stripped: {}",
            out.html
        );
        assert!(
            !out.html.contains("javascript:"),
            "javascript: URL must be stripped: {}",
            out.html
        );
        assert!(
            out.html.contains("https://site.test/pic.png"),
            "relative image URL should be rewritten against base: {}",
            out.html
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fallback_only_triggers_when_enabled_and_sanitizes_output() {
        let base = temp_dir("fallback-e2e");
        let bun = bun_runtime::bun_bin(&base);
        write_executable(&bun, "#!/bin/sh\necho 1.2.10\n");
        std::fs::create_dir_all(WebxtractEngineManager::package_dir(&base)).unwrap();
        std::fs::write(WebxtractEngineManager::server_mjs(&base), "// mock").unwrap();
        bun_runtime::write_json_atomic(
            &base.join("engine.json"),
            &WebxtractEngineInfo {
                version: ENGINE_FORMAT_VERSION.to_string(),
                webxtract_version: "0.4.2".to_string(),
                bun_version: "1.2.10".to_string(),
                installed_at: "2026-06-01T00:00:00Z".to_string(),
                shared_bun: false,
            },
            LABEL,
        )
        .unwrap();

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_http_request(&mut stream);
                let body = if req.starts_with("GET ") {
                    "ok".to_string()
                } else {
                    serde_json::json!({
                        "html": "<article><p>Fallback recovered full text from JS-heavy page with plenty of detail.</p><script>evil()</script></article>",
                        "title": "Fallback Title",
                        "author": "Bob",
                        "description": null
                    })
                    .to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let mgr = WebxtractEngineManager::new(base.clone(), vec![]);
        assert!(mgr.installed());
        let child = tokio::process::Command::new("sleep")
            .arg("10")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        *mgr.running.lock().await = Some(Running {
            child,
            port,
            last_used: Instant::now(),
            watcher: tokio::spawn(async {}),
        });

        // Empty JS shell that fails native Readability.
        let empty_spa = "<html><body><div id=\"root\"></div></body></html>";

        // 1. Disabled -> must NOT invoke webxtract even though it's installed.
        let disabled_res = crate::extraction::extract_article_with_fallback(
            empty_spa.to_string(),
            "https://spa.test/article".to_string(),
            Some(&mgr),
            false,
            false,
        )
        .await;
        assert!(disabled_res.is_err(), "disabled webxtract should not run");

        // 2. Enabled -> invokes webxtract, sets used_fallback = true, and strips <script>.
        let enabled_res = crate::extraction::extract_article_with_fallback(
            empty_spa.to_string(),
            "https://spa.test/article".to_string(),
            Some(&mgr),
            true,
            false,
        )
        .await
        .expect("enabled webxtract should recover empty SPA");
        assert!(enabled_res.used_fallback);
        assert!(enabled_res.html.contains("Fallback recovered full text"));
        assert!(!enabled_res.html.contains("<script"));
        assert_eq!(
            enabled_res.metadata.title.as_deref(),
            Some("Fallback Title")
        );
        assert_eq!(enabled_res.metadata.author.as_deref(), Some("Bob"));

        mgr.shutdown().await;
        server_thread.join().unwrap();
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn app_server_mjs_requests_html_format_and_normalizes_metadata() {
        assert!(
            APP_SERVER_MJS.contains(r#"formats: ["html"]"#),
            "APP_SERVER_MJS must request html format from webxtract"
        );
        assert!(
            APP_SERVER_MJS.contains(
                "const opts = url ? { url, formats: [\"html\"] } : { formats: [\"html\"] };"
            ),
            "APP_SERVER_MJS must pass formats: [\"html\"] with and without url"
        );
        assert!(
            APP_SERVER_MJS.contains("Array.isArray(res?.authors)"),
            "APP_SERVER_MJS must fall back to res.authors when res.author is empty"
        );
        assert!(
            APP_SERVER_MJS.contains("nonEmpty(res?.author) ?? nonEmpty(authorsFallback)"),
            "APP_SERVER_MJS must normalize empty/whitespace author to null and fall back to authors"
        );
        assert!(
            APP_SERVER_MJS.contains("nonEmpty(res?.description) ?? nonEmpty(res?.excerpt)"),
            "APP_SERVER_MJS must normalize empty/whitespace description to null and fall back to excerpt"
        );
        assert!(
            STAGING_PROBE_JS.contains("typeof m.extract === 'function'")
                && STAGING_PROBE_JS.contains("typeof m.default === 'function'")
                && STAGING_PROBE_JS.contains("typeof m.default?.extract === 'function'"),
            "staging probe must verify webxtract exports a callable extract function"
        );
    }
}
