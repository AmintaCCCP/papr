//! Tauri backend diagnostic log collector, report assembler, and safe exporter.
//!
//! Hooks into the `log` facade at startup to mirror `WARN`/`ERROR` (and key
//! `INFO` events from Papr crates) into `papr_core::diagnostics::global_buffer`
//! while preserving stderr output, and assembles full redacted
//! [`DiagnosticReport`] bundles from [`AppState`] and SQLite.

use crate::state::AppState;
use papr_core::diagnostics::{
    self, DiagnosticAppInfo, DiagnosticCategory, DiagnosticExportFormat, DiagnosticExportResult,
    DiagnosticLevel, DiagnosticReport, DiagnosticSummary,
};
use papr_core::error::AppResult;
use std::cell::Cell;
use std::sync::Once;

static DIAGNOSTIC_LOGGER: DiagnosticLogger = DiagnosticLogger;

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

    #[tokio::test]
    async fn export_diagnostic_report_returns_redacted_json_and_txt() {
        let (state, _tmp) = make_test_state();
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

        let txt_res = export_diagnostic_report(&state, "txt").await.unwrap();
        assert_eq!(txt_res.format, "txt");
        assert!(txt_res.suggested_filename.ends_with(".txt"));
        assert!(txt_res.written_path.is_none());
        assert!(txt_res.content.contains("Papr Diagnostic Report"));
        assert!(!txt_res.content.contains("sk-ant-very-secret-key-123456"));
        assert!(!txt_res.content.contains("feedkey777"));
    }
}
