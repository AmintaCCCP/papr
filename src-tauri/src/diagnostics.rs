//! Tauri backend diagnostic log collector, report assembler, and safe exporter.
//!
//! Hooks into the `log` facade at startup to mirror `WARN`/`ERROR` (and key
//! `INFO` events from Papr crates) into `papr_core::diagnostics::global_buffer`
//! while preserving stderr output, assembles full redacted [`DiagnosticReport`]
//! bundles from [`AppState`] and SQLite, and validates optional disk export
//! paths before writing.

use crate::state::AppState;
use papr_core::diagnostics::{
    self, DiagnosticAppInfo, DiagnosticCategory, DiagnosticExportFormat, DiagnosticExportResult,
    DiagnosticLevel, DiagnosticReport, DiagnosticSummary,
};
use papr_core::error::{AppError, AppResult};
use std::cell::Cell;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Once;

static DIAGNOSTIC_LOGGER: DiagnosticLogger = DiagnosticLogger;
static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

thread_local! {
    static IN_DIAGNOSTIC_LOG: Cell<bool> = const { Cell::new(false) };
}

struct ReentrancyGuard;

impl ReentrancyGuard {
    fn try_enter() -> Option<Self> {
        IN_DIAGNOSTIC_LOG.with(|flag| {
            if flag.get() {
                None
            } else {
                flag.set(true);
                Some(Self)
            }
        })
    }
}

impl Drop for ReentrancyGuard {
    fn drop(&mut self) {
        IN_DIAGNOSTIC_LOG.with(|flag| flag.set(false));
    }
}

/// Lightweight `log::Log` implementation that captures `WARN`/`ERROR` and
/// Papr-scoped `INFO` records into the global diagnostic ring buffer while
/// continuing to emit redacted formatted lines to `stderr`.
struct DiagnosticLogger;

impl DiagnosticLogger {
    fn should_capture(metadata: &log::Metadata<'_>) -> bool {
        match metadata.level() {
            log::Level::Error | log::Level::Warn => true,
            log::Level::Info => {
                let target = metadata.target();
                target.starts_with("papr")
            }
            log::Level::Debug | log::Level::Trace => false,
        }
    }

    fn classify_target(target: &str) -> DiagnosticCategory {
        let lower = target.to_ascii_lowercase();
        let segments: Vec<&str> = lower.split("::").collect();
        if segments.iter().any(|seg| {
            *seg == "ai"
                || seg.starts_with("ai_")
                || seg.ends_with("_ai")
                || seg.contains("translate")
                || seg.contains("triage")
        }) {
            DiagnosticCategory::AiPipeline
        } else if segments.iter().any(|seg| seg.contains("dedup")) {
            DiagnosticCategory::Dedup
        } else if segments
            .iter()
            .any(|seg| seg.contains("extraction") || seg.contains("fulltext"))
        {
            DiagnosticCategory::Fulltext
        } else if segments.contains(&"net_guard") {
            DiagnosticCategory::Ssrf
        } else {
            DiagnosticCategory::Runtime
        }
    }
}

impl log::Log for DiagnosticLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        Self::should_capture(metadata)
    }

    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let Some(_guard) = ReentrancyGuard::try_enter() else {
            return;
        };
        let level = match record.level() {
            log::Level::Error => DiagnosticLevel::Error,
            log::Level::Warn => DiagnosticLevel::Warn,
            _ => DiagnosticLevel::Info,
        };
        let target = record.target();
        let message = format!("{}", record.args());
        let category = Self::classify_target(target);

        let redacted = diagnostics::record_runtime_log(level, category, target, &message);

        // Preserve stderr logging for warnings/errors (and info in debug builds),
        // emitting only the redacted message so secrets never leak to stderr.
        if matches!(record.level(), log::Level::Error | log::Level::Warn) || cfg!(debug_assertions)
        {
            eprintln!("[{}][{}] {}", record.level(), target, redacted);
        }
    }

    fn flush(&self) {}
}

/// Install the process-wide diagnostic logger once at desktop startup.
///
/// If another logger is already installed (e.g. in tests), this is a safe no-op.
pub fn init_logger() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        if log::set_logger(&DIAGNOSTIC_LOGGER).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
    });
}

/// Assemble a complete, redacted [`DiagnosticReport`] from [`AppState`],
/// SQLite, the local RSSHub engine status, and the diagnostic event buffer.
pub async fn build_diagnostic_report(state: &AppState) -> AppResult<DiagnosticReport> {
    let engine_status = state.engine.status().await;
    let rsshub_installed = engine_status.installed;
    let rsshub_running = engine_status.running;

    let (config_summary, feed_health) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let cfg = diagnostics::build_config_summary(conn, rsshub_installed, rsshub_running);
            let health = diagnostics::build_feed_health(conn)?;
            Ok((cfg, health))
        })
        .await?;

    let app_info = DiagnosticAppInfo::current(env!("CARGO_PKG_VERSION"));
    Ok(DiagnosticReport::assemble(
        app_info,
        config_summary,
        feed_health,
        diagnostics::global_buffer(),
    ))
}

/// Build a lightweight [`DiagnosticSummary`] preview for the frontend UI.
pub async fn build_diagnostic_summary(state: &AppState) -> AppResult<DiagnosticSummary> {
    let report = build_diagnostic_report(state).await?;
    Ok(report.to_summary())
}

fn is_windows_reserved_name(file_name: &str) -> bool {
    let stem = file_name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn has_invalid_filename_chars(file_name: &str) -> bool {
    file_name.ends_with([' ', '.'])
        || file_name.chars().any(|c| {
            matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\') || c.is_control()
        })
}

fn reject_symlink_or_dir(path: &Path) -> AppResult<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::other(
                    "Diagnostic export path must not be a symlink",
                ));
            }
            if meta.is_dir() {
                return Err(AppError::other(
                    "Diagnostic export path points to a directory",
                ));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppError::other(format!(
            "inspect diagnostic export path {}: {e}",
            path.display()
        ))),
    }
}

/// Validate a trusted Rust-side export path before writing to disk.
///
/// Rejects empty strings, NUL bytes, relative paths, parent traversal (`..`),
/// Windows reserved device names / invalid filename characters, symlinks,
/// directories, missing parent directories, and extensions that do not match
/// the requested [`DiagnosticExportFormat`].
#[allow(dead_code)]
pub fn validate_export_path(raw: &str, format: DiagnosticExportFormat) -> AppResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::other("Diagnostic export path must not be empty"));
    }
    if trimmed.contains('\0') {
        return Err(AppError::other(
            "Diagnostic export path contains invalid NUL byte",
        ));
    }

    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(AppError::other("Diagnostic export path must be absolute"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(AppError::other(
            "Diagnostic export path must not contain parent directory traversal ('..')",
        ));
    }

    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return Err(AppError::other(
            "Diagnostic export path must include a valid UTF-8 filename",
        ));
    };
    if has_invalid_filename_chars(file_name) {
        return Err(AppError::other(
            "Diagnostic export filename contains invalid characters",
        ));
    }
    if is_windows_reserved_name(file_name) {
        return Err(AppError::other(format!(
            "Diagnostic export filename uses a reserved Windows device name: {file_name}"
        )));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let valid_ext = match format {
        DiagnosticExportFormat::Json => ext == "json",
        DiagnosticExportFormat::Txt => ext == "txt" || ext == "log",
    };
    if !valid_ext {
        return Err(AppError::other(format!(
            "Diagnostic export path extension '.{ext}' does not match format '{}'",
            format.as_str()
        )));
    }

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            return Err(AppError::other(format!(
                "Diagnostic export parent directory does not exist: {}",
                parent.display()
            )));
        }
    }

    reject_symlink_or_dir(&path)?;

    Ok(path)
}

/// Write a diagnostic report atomically to `path` with owner-only `0o600`
/// permissions on Unix and symlink rejection.
#[allow(dead_code)]
pub(crate) async fn write_report_file(path: PathBuf, bytes: Vec<u8>) -> AppResult<String> {
    let display = path.display().to_string();
    let display_err = display.clone();
    tokio::task::spawn_blocking(move || write_report_file_sync(&path, &bytes))
        .await
        .map_err(|e| AppError::other(format!("write diagnostic report {display_err}: {e}")))??;
    Ok(display)
}

fn write_report_file_sync(path: &Path, bytes: &[u8]) -> AppResult<()> {
    reject_symlink_or_dir(path)?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| AppError::other("Diagnostic export path must have a parent directory"))?;
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".papr-diag-{}-{seq}.tmp", std::process::id(),);
    let tmp_path = parent.join(tmp_name);

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    let mut file = opts.open(&tmp_path).map_err(|e| {
        AppError::other(format!(
            "create temp diagnostic report {}: {e}",
            tmp_path.display()
        ))
    })?;

    let write_res = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    drop(file);

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(AppError::other(format!(
            "write temp diagnostic report {}: {e}",
            tmp_path.display()
        )));
    }

    if let Err(e) = reject_symlink_or_dir(path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(AppError::other(format!(
            "rename diagnostic report to {}: {e}",
            path.display()
        )));
    }

    Ok(())
}

/// Render a redacted diagnostic report in `"json"` or `"txt"` format,
/// returning the redacted content and a suggested filename.
///
/// Never accepts an arbitrary filesystem path from the webview; callers that
/// persist the report to disk pass `content` and `suggested_filename` through
/// the trusted native save dialog command (`save_text_file`).
pub async fn export_diagnostic_report(
    state: &AppState,
    format: &str,
) -> AppResult<DiagnosticExportResult> {
    let fmt = DiagnosticExportFormat::parse(format)?;
    let report = build_diagnostic_report(state).await?;
    let content = report.render(fmt)?;
    let byte_len = content.len();
    let suggested_filename = diagnostics::suggested_export_filename(fmt);

    Ok(DiagnosticExportResult {
        format: fmt.as_str().to_string(),
        suggested_filename,
        content,
        byte_len,
        written_path: None,
    })
}

/// Helper to check whether `path` has a valid extension for `format` (used in tests).
#[cfg(test)]
fn has_file_content(path: &std::path::Path) -> String {
    std::fs::read_to_string(path).expect("read exported diagnostic file")
}

#[cfg(test)]
mod tests {
    use super::*;
    use papr_core::db::{self, DbPool};
    use papr_core::embeddings::EmbeddingManager;
    use papr_core::extraction::WebxtractEngineManager;
    use papr_core::ingestion::rsshub::engine::EngineManager;
    use papr_core::media_cache::MediaCache;
    use std::sync::Arc;

    fn make_test_state() -> (AppState, tempfile::TempDir) {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let dir = tmp.path();
        let db_path = dir.join("papr.db");
        let pool = DbPool::open_with_readers(&db_path, 2).unwrap();
        let http = papr_core::ingestion::fetch::build_client(10, "none");
        let image_http = papr_core::ingestion::fetch::build_client_no_cookies(10, "none");
        let engine = Arc::new(EngineManager::new(dir.join("rsshub-engine")));
        let webxtract = Arc::new(WebxtractEngineManager::new(
            dir.join("webxtract-engine"),
            Vec::new(),
        ));
        let embeddings = Arc::new(EmbeddingManager::new(dir.join("models"), http.clone()));
        let media_cache = Arc::new(MediaCache::new(dir.join("media-cache")));
        let state = AppState::new(
            pool,
            db_path,
            dir.join("models"),
            dir.join("podcast-cache"),
            dir.join("scripts"),
            http,
            image_http,
            engine,
            webxtract,
            embeddings,
            media_cache,
        );
        (state, tmp)
    }

    #[test]
    fn classify_target_matches_module_segments_only() {
        for non_ai in [
            "papr_core::ingestion::email",
            "papr_core::mail",
            "papr_lib::main",
            "papr_core::domain",
            "papr_core::daily",
            "papr_core::media::thumbnail",
            "papr_core::detail",
            "papr_core::chain",
            "papr_core::container",
        ] {
            assert_eq!(
                DiagnosticLogger::classify_target(non_ai),
                DiagnosticCategory::Runtime,
                "expected `{non_ai}` to classify as Runtime"
            );
        }

        assert_eq!(
            DiagnosticLogger::classify_target("papr_core::ai"),
            DiagnosticCategory::AiPipeline
        );
        assert_eq!(
            DiagnosticLogger::classify_target("papr_lib::ai_pipelines"),
            DiagnosticCategory::AiPipeline
        );
        assert_eq!(
            DiagnosticLogger::classify_target("papr_core::ai::translate"),
            DiagnosticCategory::AiPipeline
        );
        assert_eq!(
            DiagnosticLogger::classify_target("papr_core::dedup"),
            DiagnosticCategory::Dedup
        );
        assert_eq!(
            DiagnosticLogger::classify_target("papr_core::extraction"),
            DiagnosticCategory::Fulltext
        );
        assert_eq!(
            DiagnosticLogger::classify_target("papr_core::net_guard"),
            DiagnosticCategory::Ssrf
        );
    }

    #[test]
    fn reentrancy_guard_blocks_nested_entry_and_resets_on_drop() {
        let g1 = ReentrancyGuard::try_enter().expect("first entry succeeds");
        assert!(ReentrancyGuard::try_enter().is_none());
        drop(g1);
        assert!(ReentrancyGuard::try_enter().is_some());
    }

    #[test]
    fn validate_export_path_enforces_security_rules() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let dir = tmp.path();
        let ok_json = dir.join("papr-diag.json");
        assert!(
            validate_export_path(ok_json.to_str().unwrap(), DiagnosticExportFormat::Json).is_ok()
        );

        let ok_txt = dir.join("papr-diag.txt");
        assert!(
            validate_export_path(ok_txt.to_str().unwrap(), DiagnosticExportFormat::Txt).is_ok()
        );

        let ok_log = dir.join("papr-diag.log");
        assert!(
            validate_export_path(ok_log.to_str().unwrap(), DiagnosticExportFormat::Txt).is_ok()
        );

        // Empty & NUL
        assert!(validate_export_path("   ", DiagnosticExportFormat::Json).is_err());
        assert!(validate_export_path("/tmp/a\0b.json", DiagnosticExportFormat::Json).is_err());
        // Relative paths rejected
        assert!(validate_export_path("report.json", DiagnosticExportFormat::Json).is_err());
        assert!(validate_export_path("./report.json", DiagnosticExportFormat::Json).is_err());
        // Parent traversal rejected
        assert!(validate_export_path("/tmp/../evil.json", DiagnosticExportFormat::Json).is_err());
        // Windows reserved device names rejected
        for reserved in [
            "CON.json",
            "NUL.json",
            "PRN.json",
            "AUX.json",
            "COM1.json",
            "LPT9.json",
        ] {
            let p = dir.join(reserved);
            assert!(
                validate_export_path(p.to_str().unwrap(), DiagnosticExportFormat::Json).is_err(),
                "expected reserved name `{reserved}` to be rejected"
            );
        }
        // Invalid filename chars rejected
        for bad in [
            "a<b.json", "a>b.json", "a:b.json", "a*b.json", "a?b.json", "a|b.json",
        ] {
            let p = dir.join(bad);
            assert!(
                validate_export_path(p.to_str().unwrap(), DiagnosticExportFormat::Json).is_err(),
                "expected invalid name `{bad}` to be rejected"
            );
        }
        // Mismatched extension
        assert!(
            validate_export_path(ok_txt.to_str().unwrap(), DiagnosticExportFormat::Json).is_err()
        );
        assert!(
            validate_export_path(ok_json.to_str().unwrap(), DiagnosticExportFormat::Txt).is_err()
        );
        // Non-existent parent directory
        assert!(validate_export_path(
            "/nonexistent-papr-dir-xyz/out.json",
            DiagnosticExportFormat::Json
        )
        .is_err());

        // Symlink target rejected
        #[cfg(unix)]
        {
            let real_target = dir.join("real.json");
            std::fs::write(&real_target, b"{}").unwrap();
            let link = dir.join("link.json");
            std::os::unix::fs::symlink(&real_target, &link).unwrap();
            assert!(
                validate_export_path(link.to_str().unwrap(), DiagnosticExportFormat::Json).is_err()
            );
        }
    }

    #[tokio::test]
    async fn write_report_file_is_atomic_rejects_symlinks_and_uses_owner_only_mode() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let dir = tmp.path();
        let target = dir.join("diag.json");

        let written = write_report_file(target.clone(), b"{\"ok\":true}".to_vec())
            .await
            .unwrap();
        assert_eq!(written, target.to_str().unwrap());
        assert_eq!(has_file_content(&target), "{\"ok\":true}");

        // No leftover temp files in directory
        let entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["diag.json".to_string()]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "expected mode 0o600, got {mode:#o}");

            let link = dir.join("symlink-diag.json");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(write_report_file(link, b"evil".to_vec()).await.is_err());
            assert_eq!(has_file_content(&target), "{\"ok\":true}");
        }
    }

    #[tokio::test]
    async fn export_diagnostic_report_returns_redacted_json_and_txt() {
        let (state, tmp) = make_test_state();
        state
            .db
            .write(|conn| {
                db::set_setting(conn, "ai_provider", "anthropic").unwrap();
                db::set_setting(conn, "ai_api_key", "sk-ant-very-secret-key-123456").unwrap();
                db::set_setting(conn, "net_proxy", "http://alice:pass99@proxy.corp:8080").unwrap();
                conn.execute(
                    "INSERT INTO feeds (feed_url, title, fetch_error, last_error_class, consecutive_failures)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![
                        "https://example.com/feed.xml?api_key=feedkey777",
                        "Test Failing Feed",
                        "HTTP 500 with Authorization: Bearer secretjwt456",
                        "server_error",
                        2
                    ],
                )
                .unwrap();
            })
            .await;

        let summary = build_diagnostic_summary(&state).await.unwrap();
        assert_eq!(summary.total_feeds, 1);
        assert_eq!(summary.failing_feeds, 1);

        let json_res = export_diagnostic_report(&state, "json").await.unwrap();
        assert_eq!(json_res.format, "json");
        assert!(json_res.suggested_filename.ends_with(".json"));
        assert!(json_res.written_path.is_none());
        assert_eq!(json_res.byte_len, json_res.content.len());
        assert!(!json_res.content.contains("sk-ant-very-secret-key-123456"));
        assert!(!json_res.content.contains("pass99"));
        assert!(!json_res.content.contains("feedkey777"));
        assert!(!json_res.content.contains("secretjwt456"));

        let json_path = tmp.path().join("report.json");
        write_report_file(json_path.clone(), json_res.content.as_bytes().to_vec())
            .await
            .unwrap();
        assert_eq!(has_file_content(&json_path), json_res.content);

        let txt_res = export_diagnostic_report(&state, "txt").await.unwrap();
        assert_eq!(txt_res.format, "txt");
        assert!(txt_res.suggested_filename.ends_with(".txt"));
        assert!(txt_res.written_path.is_none());
        assert!(txt_res.content.contains("Papr Diagnostic Report"));
        assert!(!txt_res.content.contains("sk-ant-very-secret-key-123456"));
        assert!(!txt_res.content.contains("feedkey777"));
    }
}
