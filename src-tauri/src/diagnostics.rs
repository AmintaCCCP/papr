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
use std::path::{Component, PathBuf};
use std::sync::Once;

static DIAGNOSTIC_LOGGER: DiagnosticLogger = DiagnosticLogger;

/// Lightweight `log::Log` implementation that captures `WARN`/`ERROR` and
/// Papr-scoped `INFO` records into the global diagnostic ring buffer while
/// continuing to emit formatted lines to `stderr`.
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
        if lower.contains("ai") || lower.contains("translate") || lower.contains("triage") {
            DiagnosticCategory::AiPipeline
        } else if lower.contains("dedup") {
            DiagnosticCategory::Dedup
        } else if lower.contains("extraction") || lower.contains("fulltext") {
            DiagnosticCategory::Fulltext
        } else if lower.contains("net_guard") {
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
        let level = match record.level() {
            log::Level::Error => DiagnosticLevel::Error,
            log::Level::Warn => DiagnosticLevel::Warn,
            _ => DiagnosticLevel::Info,
        };
        let target = record.target();
        let message = format!("{}", record.args());
        let category = Self::classify_target(target);

        diagnostics::record_runtime_log(level, category, target, &message);

        // Preserve stderr logging for warnings/errors (and info in debug builds).
        if matches!(record.level(), log::Level::Error | log::Level::Warn) || cfg!(debug_assertions)
        {
            eprintln!("[{}][{}] {}", record.level(), target, message);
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

/// Validate an optional user-selected export path before writing to disk.
///
/// Rejects empty strings, NUL bytes, parent traversal (`..`), directories, and
/// extensions that do not match the requested [`DiagnosticExportFormat`].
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
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(AppError::other(
            "Diagnostic export path must not contain parent directory traversal ('..')",
        ));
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

    if path.exists() && path.is_dir() {
        return Err(AppError::other(
            "Diagnostic export path points to a directory",
        ));
    }

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            return Err(AppError::other(format!(
                "Diagnostic export parent directory does not exist: {}",
                parent.display()
            )));
        }
    }

    Ok(path)
}

async fn write_report_file(path: PathBuf, bytes: Vec<u8>) -> AppResult<String> {
    let display = path.display().to_string();
    tokio::task::spawn_blocking(move || std::fs::write(&path, &bytes))
        .await
        .map_err(|e| AppError::other(format!("write diagnostic report {display}: {e}")))?
        .map_err(|e| AppError::other(format!("write diagnostic report {display}: {e}")))?;
    Ok(display)
}

/// Render a redacted diagnostic report in `"json"` or `"txt"` format,
/// optionally writing it safely to `path` on disk.
pub async fn export_diagnostic_report(
    state: &AppState,
    format: &str,
    path: Option<String>,
) -> AppResult<DiagnosticExportResult> {
    let fmt = DiagnosticExportFormat::parse(format)?;
    let validated_path = match path {
        Some(raw) => Some(validate_export_path(&raw, fmt)?),
        None => None,
    };

    let report = build_diagnostic_report(state).await?;
    let content = report.render(fmt)?;
    let byte_len = content.len();
    let suggested_filename = diagnostics::suggested_export_filename(fmt);

    let written_path = match validated_path {
        Some(target) => Some(write_report_file(target, content.as_bytes().to_vec()).await?),
        None => None,
    };

    Ok(DiagnosticExportResult {
        format: fmt.as_str().to_string(),
        suggested_filename,
        content,
        byte_len,
        written_path,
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

    fn make_test_state(name: &str) -> (AppState, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "papr-diag-test-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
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
        (state, dir)
    }

    #[test]
    fn validate_export_path_enforces_extension_and_rejects_traversal() {
        let dir = std::env::temp_dir();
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

        // Empty
        assert!(validate_export_path("   ", DiagnosticExportFormat::Json).is_err());
        // Mismatched extension
        assert!(
            validate_export_path(ok_txt.to_str().unwrap(), DiagnosticExportFormat::Json).is_err()
        );
        assert!(
            validate_export_path(ok_json.to_str().unwrap(), DiagnosticExportFormat::Txt).is_err()
        );
        // Parent traversal
        assert!(validate_export_path("../evil.json", DiagnosticExportFormat::Json).is_err());
        // Non-existent parent directory
        assert!(validate_export_path(
            "/nonexistent-papr-dir-xyz/out.json",
            DiagnosticExportFormat::Json
        )
        .is_err());
    }

    #[tokio::test]
    async fn export_diagnostic_report_writes_redacted_json_and_txt() {
        let (state, dir) = make_test_state("export");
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

        let json_path = dir.join("report.json");
        let json_res = export_diagnostic_report(
            &state,
            "json",
            Some(json_path.to_str().unwrap().to_string()),
        )
        .await
        .unwrap();
        assert_eq!(json_res.format, "json");
        assert!(json_res.suggested_filename.ends_with(".json"));
        assert_eq!(
            json_res.written_path.as_deref(),
            Some(json_path.to_str().unwrap())
        );
        assert_eq!(json_res.byte_len, json_res.content.len());
        let on_disk_json = has_file_content(&json_path);
        assert_eq!(on_disk_json, json_res.content);
        assert!(!on_disk_json.contains("sk-ant-very-secret-key-123456"));
        assert!(!on_disk_json.contains("pass99"));
        assert!(!on_disk_json.contains("feedkey777"));
        assert!(!on_disk_json.contains("secretjwt456"));

        // Export TXT without writing to disk (returns content + suggested filename)
        let txt_res = export_diagnostic_report(&state, "txt", None).await.unwrap();
        assert_eq!(txt_res.format, "txt");
        assert!(txt_res.suggested_filename.ends_with(".txt"));
        assert!(txt_res.written_path.is_none());
        assert!(txt_res.content.contains("Papr Diagnostic Report"));
        assert!(!txt_res.content.contains("sk-ant-very-secret-key-123456"));
        assert!(!txt_res.content.contains("feedkey777"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
