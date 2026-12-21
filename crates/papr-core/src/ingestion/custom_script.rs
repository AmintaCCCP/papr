//! Sandboxed local custom script feed runner.
//!
//! Executes user-supplied scripts confined to Papr's app data `scripts`
//! directory, parses RSS / Atom / JSON Feed bytes emitted on `stdout` via
//! [`super::parse::parse_feed_raw`], and sanitizes all HTML through
//! [`crate::sanitize::FeedSanitizer`].
//!
//! Security & resource guardrails:
//! - All execution is gated behind the `custom_scripts_enabled` setting
//!   (default `false`).
//! - Script paths are canonicalized and must stay strictly inside `scripts_dir`
//!   (`..`, absolute paths, and escaping symlinks are rejected).
//! - Execution is bounded by a configurable timeout (default 30s, max 60s),
//!   terminating the entire child process group on timeout.
//! - `stdout` is capped at 5 MiB; `stderr` is truncated to 4 KiB.
//! - Scripts are invoked directly via host interpreters on `PATH` (no shell).

use crate::db;
use crate::error::{AppError, AppResult};
use crate::ingestion::parse;
use crate::models::{
    CustomScriptConfig, CustomScriptEntry, CustomScriptPreviewItem, CustomScriptPreviewResponse,
};
use rusqlite::Connection;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

/// Database setting key that gates all local custom script execution.
pub const SETTING_CUSTOM_SCRIPTS_ENABLED: &str = "custom_scripts_enabled";

/// Default execution timeout in seconds.
pub const DEFAULT_TIMEOUT_SECS: u32 = 30;
/// Minimum allowed execution timeout in seconds.
pub const MIN_TIMEOUT_SECS: u32 = 1;
/// Maximum allowed execution timeout in seconds.
pub const MAX_TIMEOUT_SECS: u32 = 60;

/// Maximum bytes accepted from a script's `stdout` (5 MiB).
pub const MAX_STDOUT_BYTES: usize = 5 * 1024 * 1024;
/// Maximum bytes retained from a script's `stderr` for error reporting (4 KiB).
pub const MAX_STDERR_BYTES: usize = 4 * 1024;

/// Maximum sample articles returned by [`preview_script`].
pub const MAX_PREVIEW_SAMPLES: usize = 5;

const SUPPORTED_EXTENSIONS: &[&str] = &["py", "sh", "ps1", "js", "rb"];

/// Whether the user has explicitly opted in to local custom script execution.
pub fn is_enabled(conn: &Connection) -> bool {
    db::setting_flag(conn, SETTING_CUSTOM_SCRIPTS_ENABLED, false)
}

/// Build the synthetic `feed_url` stored in `feeds.feed_url` for a custom
/// script subscription. Never embeds host filesystem paths.
pub fn feed_url_for_config(config: &CustomScriptConfig) -> String {
    let encoded_name = percent_encode_component(&config.script_name);
    match config
        .args
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(args) => format!(
            "custom-script://{encoded_name}?args={}",
            percent_encode_component(args)
        ),
        None => format!("custom-script://{encoded_name}"),
    }
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/');
        if safe {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Validate and normalize a [`CustomScriptConfig`] before persistence or
/// execution.
pub fn validate_config(config: &CustomScriptConfig) -> AppResult<CustomScriptConfig> {
    let script_name = config.script_name.trim();
    validate_relative_script_name(script_name)?;

    let timeout_secs = if config.timeout_secs == 0 {
        DEFAULT_TIMEOUT_SECS
    } else if config.timeout_secs < MIN_TIMEOUT_SECS || config.timeout_secs > MAX_TIMEOUT_SECS {
        return Err(AppError::coded_detail(
            "customScriptInvalidTimeout",
            format!("timeout must be between {MIN_TIMEOUT_SECS} and {MAX_TIMEOUT_SECS} seconds"),
        ));
    } else {
        config.timeout_secs
    };

    let args = config
        .args
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref raw_args) = args {
        if raw_args.contains('\0') {
            return Err(AppError::code("customScriptInvalidArgs"));
        }
        // Validate quote balancing early.
        split_args(raw_args)?;
    }

    Ok(CustomScriptConfig {
        script_name: script_name.to_string(),
        args,
        timeout_secs,
    })
}

fn validate_relative_script_name(script_name: &str) -> AppResult<()> {
    if script_name.is_empty()
        || script_name.contains('\0')
        || script_name.starts_with('/')
        || script_name.starts_with('\\')
    {
        return Err(AppError::code("customScriptPathInvalid"));
    }

    let path = Path::new(script_name);
    if path.is_absolute() {
        return Err(AppError::code("customScriptPathInvalid"));
    }

    let mut has_normal = false;
    for comp in path.components() {
        match comp {
            Component::Normal(_) => has_normal = true,
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::code("customScriptPathInvalid"));
            }
        }
    }

    if !has_normal {
        return Err(AppError::code("customScriptPathInvalid"));
    }
    Ok(())
}

/// Resolve and canonicalize `script_name` inside `scripts_dir`, rejecting path
/// traversal (`..`), absolute paths, missing files, and symlinks that escape
/// `scripts_dir`.
pub fn resolve_script_path(scripts_dir: &Path, script_name: &str) -> AppResult<PathBuf> {
    let trimmed = script_name.trim();
    validate_relative_script_name(trimmed)?;

    let canonical_root =
        std::fs::canonicalize(scripts_dir).map_err(|_| AppError::code("customScriptNotFound"))?;

    let candidate = canonical_root.join(trimmed);
    let canonical_target =
        std::fs::canonicalize(&candidate).map_err(|_| AppError::code("customScriptNotFound"))?;

    if !canonical_target.starts_with(&canonical_root) || canonical_target == canonical_root {
        return Err(AppError::code("customScriptPathInvalid"));
    }

    if !canonical_target.is_file() {
        return Err(AppError::code("customScriptPathInvalid"));
    }

    Ok(canonical_target)
}

/// List available scripts inside `scripts_dir`.
///
/// Returns an empty list if `scripts_dir` does not exist yet. Symlinks
/// resolving outside `scripts_dir`, hidden files, and directories are skipped.
pub fn list_scripts(scripts_dir: &Path) -> AppResult<Vec<CustomScriptEntry>> {
    if !scripts_dir.exists() {
        return Ok(Vec::new());
    }
    let canonical_root =
        std::fs::canonicalize(scripts_dir).map_err(|e| AppError::other(e.to_string()))?;
    let mut entries = Vec::new();

    for entry in std::fs::read_dir(&canonical_root).map_err(|e| AppError::other(e.to_string()))? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Ok(canonical_target) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        if !canonical_target.starts_with(&canonical_root) || !canonical_target.is_file() {
            continue;
        }

        let ext = canonical_target
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());

        let is_supported = ext
            .as_deref()
            .is_some_and(|e| SUPPORTED_EXTENSIONS.contains(&e))
            || is_executable_file(&canonical_target);

        if !is_supported {
            continue;
        }

        entries.push(CustomScriptEntry {
            name: name.to_string(),
            extension: ext,
        });
    }

    entries.sort_by_key(|a| a.name.to_lowercase());
    Ok(entries)
}

fn is_executable_file(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| matches!(e.to_ascii_lowercase().as_str(), "exe" | "bat" | "cmd"))
            .unwrap_or(false)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        false
    }
}

/// Split an optional argument string into argv tokens using simple single/double
/// quoting rules (never invokes a shell).
pub fn split_args(raw: &str) -> AppResult<Vec<String>> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut has_token = false;

    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            has_token = true;
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        if in_double {
            match ch {
                '"' => in_double = false,
                '\\' => escaped = true,
                _ => current.push(ch),
            }
            continue;
        }
        match ch {
            '\\' => {
                escaped = true;
                has_token = true;
            }
            '\'' => {
                in_single = true;
                has_token = true;
            }
            '"' => {
                in_double = true;
                has_token = true;
            }
            c if c.is_whitespace() => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            _ => {
                current.push(ch);
                has_token = true;
            }
        }
    }

    if in_single || in_double || escaped {
        return Err(AppError::code("customScriptInvalidArgs"));
    }
    if has_token {
        args.push(current);
    }
    Ok(args)
}

fn build_command(scripts_dir: &Path, script_path: &Path, user_args: &[String]) -> Command {
    let ext = script_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());

    let mut cmd = match ext.as_deref() {
        Some("py") => {
            #[cfg(windows)]
            let mut c = Command::new("python");
            #[cfg(not(windows))]
            let mut c = Command::new("python3");
            c.arg(script_path);
            c
        }
        Some("sh") => {
            let mut c = Command::new("sh");
            c.arg(script_path);
            c
        }
        Some("ps1") => {
            #[cfg(windows)]
            let mut c = Command::new("powershell");
            #[cfg(not(windows))]
            let mut c = Command::new("pwsh");
            c.args(["-NoProfile", "-NonInteractive", "-File"])
                .arg(script_path);
            c
        }
        Some("js") => {
            let mut c = Command::new("node");
            c.arg(script_path);
            c
        }
        Some("rb") => {
            let mut c = Command::new("ruby");
            c.arg(script_path);
            c
        }
        _ => Command::new(script_path),
    };

    cmd.args(user_args)
        .current_dir(scripts_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(unix)]
    {
        // Place the child in its own process group so timeouts or output-limit
        // kills terminate any grandchild processes too.
        cmd.process_group(0);
    }

    cmd
}

/// Read up to `limit` bytes from `reader`, returning `Ok((bytes, exceeded))`.
/// Stops immediately once `limit + 1` bytes have been read so an abusive script
/// cannot exhaust memory.
async fn read_bounded<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok((buf, false));
        }
        if buf.len() + n > limit {
            let remaining = limit.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..remaining]);
            return Ok((buf, true));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// Read up to `limit` bytes from `stderr`, draining any remaining output without
/// storing it so the child never blocks on a full stderr pipe.
async fn read_truncated_drain<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok(buf);
        }
        if buf.len() < limit {
            let take = (limit - buf.len()).min(n);
            buf.extend_from_slice(&chunk[..take]);
        }
    }
}

/// Truncate raw stderr bytes into a valid UTF-8 string of at most `max_bytes`
/// bytes.
pub fn truncate_stderr(bytes: &[u8], max_bytes: usize) -> String {
    let slice = if bytes.len() > max_bytes {
        &bytes[..max_bytes]
    } else {
        bytes
    };
    let lossy = String::from_utf8_lossy(slice);
    let trimmed = lossy.trim();
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    trimmed[..end].to_string()
}

async fn kill_process_group(child: &mut tokio::process::Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        // SAFETY: `pid` was created with `process_group(0)` so `-pid` targets
        // exclusively the child's process group.
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    let _ = pid;

    let _ = child.kill().await;
    let _ = child.wait().await;
}

/// Execute a custom script inside `scripts_dir` with timeout, process-group
/// cleanup, and bounded stdout/stderr reading. Returns raw `stdout` bytes.
pub async fn execute_script(scripts_dir: &Path, config: &CustomScriptConfig) -> AppResult<Vec<u8>> {
    let normalized = validate_config(config)?;
    let canonical_root =
        std::fs::canonicalize(scripts_dir).map_err(|_| AppError::code("customScriptNotFound"))?;
    let script_path = resolve_script_path(&canonical_root, &normalized.script_name)?;
    let user_args = match normalized.args.as_deref() {
        Some(raw) => split_args(raw)?,
        None => Vec::new(),
    };

    let mut cmd = build_command(&canonical_root, &script_path, &user_args);
    let mut child = cmd.spawn().map_err(|e| {
        AppError::coded_detail(
            "customScriptSpawnFailed",
            format!("failed to start script '{}': {e}", normalized.script_name),
        )
    })?;
    let pid = child.id();

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| AppError::code("customScriptSpawnFailed"))?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| AppError::code("customScriptSpawnFailed"))?;

    let timeout = Duration::from_secs(u64::from(normalized.timeout_secs));
    let stdout_task = tokio::spawn(read_bounded(stdout_pipe, MAX_STDOUT_BYTES));
    let stderr_task = tokio::spawn(read_truncated_drain(stderr_pipe, MAX_STDERR_BYTES));

    let run = async {
        // Wait for stdout first so an oversized stdout kills the child
        // immediately rather than waiting for exit.
        let stdout_res = stdout_task.await;
        match stdout_res {
            Ok(Ok((_bytes, true))) => {
                kill_process_group(&mut child, pid).await;
                stderr_task.abort();
                Err(AppError::coded_detail(
                    "customScriptOutputTooLarge",
                    format!(
                        "script output exceeded {} MiB limit",
                        MAX_STDOUT_BYTES / (1024 * 1024)
                    ),
                ))
            }
            Ok(Ok((stdout_bytes, false))) => {
                let status = child.wait().await.map_err(|e| {
                    AppError::coded_detail("customScriptFailed", format!("wait failed: {e}"))
                })?;
                let stderr_bytes = stderr_task
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();
                if !status.success() {
                    let stderr_text = truncate_stderr(&stderr_bytes, MAX_STDERR_BYTES);
                    let code_label = status
                        .code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| "terminated by signal".to_string());
                    let detail = if stderr_text.is_empty() {
                        code_label
                    } else {
                        format!("{code_label}: {stderr_text}")
                    };
                    return Err(AppError::coded_detail("customScriptFailed", detail));
                }
                Ok(stdout_bytes)
            }
            Ok(Err(e)) => {
                kill_process_group(&mut child, pid).await;
                stderr_task.abort();
                Err(AppError::coded_detail(
                    "customScriptFailed",
                    format!("failed reading stdout: {e}"),
                ))
            }
            Err(e) => {
                kill_process_group(&mut child, pid).await;
                stderr_task.abort();
                Err(AppError::coded_detail(
                    "customScriptFailed",
                    format!("stdout reader task failed: {e}"),
                ))
            }
        }
    };

    match tokio::time::timeout(timeout, run).await {
        Ok(res) => res,
        Err(_) => {
            kill_process_group(&mut child, pid).await;
            Err(AppError::coded_detail(
                "customScriptTimeout",
                format!(
                    "script '{}' timed out after {}s",
                    normalized.script_name, normalized.timeout_secs
                ),
            ))
        }
    }
}

/// Execute a script, parse its `stdout` as RSS / Atom / JSON Feed via
/// [`parse::parse_feed_raw`], sanitize HTML via [`crate::sanitize::FeedSanitizer`],
/// and return up to 5 preview items.
pub async fn preview_script(
    scripts_dir: &Path,
    config: &CustomScriptConfig,
) -> AppResult<CustomScriptPreviewResponse> {
    let normalized = validate_config(config)?;
    let feed_url = feed_url_for_config(&normalized);
    let stdout = execute_script(scripts_dir, &normalized).await?;

    let raw = parse::parse_feed_raw(&stdout, &feed_url)?;
    let parsed = raw.materialize(&HashSet::new());
    let total_items = parsed.articles.len();
    let samples = parsed
        .articles
        .into_iter()
        .take(MAX_PREVIEW_SAMPLES)
        .map(|a| CustomScriptPreviewItem {
            title: a.title,
            url: a.url,
            summary: a.summary,
            published_at: a.published_at,
        })
        .collect();

    Ok(CustomScriptPreviewResponse {
        feed_title: parsed.title,
        site_url: parsed.site_url.filter(|u| u != &feed_url),
        total_items,
        samples,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn rejects_path_traversal_absolute_paths_and_escaping_symlinks() {
        let root = tempdir().unwrap();
        let scripts_dir = root.path().join("scripts");
        fs::create_dir_all(&scripts_dir).unwrap();

        let outside_file = root.path().join("secret.sh");
        fs::write(&outside_file, "#!/bin/sh\necho hi\n").unwrap();

        let inside_file = scripts_dir.join("ok.sh");
        fs::write(&inside_file, "#!/bin/sh\necho hi\n").unwrap();

        // Valid relative path succeeds.
        let resolved = resolve_script_path(&scripts_dir, "ok.sh").unwrap();
        assert_eq!(resolved, fs::canonicalize(&inside_file).unwrap());

        // Path traversal rejected.
        for bad in [
            "",
            "   ",
            "../secret.sh",
            "sub/../../secret.sh",
            "/etc/passwd",
            "\\windows\\system32\\cmd.exe",
            "ok.sh\0.py",
        ] {
            let err = resolve_script_path(&scripts_dir, bad).unwrap_err();
            assert_eq!(err.code_str(), "customScriptPathInvalid", "input={bad:?}");
        }

        // Symlink resolving outside scripts_dir is rejected.
        #[cfg(unix)]
        {
            let escape_link = scripts_dir.join("escape.sh");
            std::os::unix::fs::symlink(&outside_file, &escape_link).unwrap();
            let err = resolve_script_path(&scripts_dir, "escape.sh").unwrap_err();
            assert_eq!(err.code_str(), "customScriptPathInvalid");

            // list_scripts also omits the escaping symlink.
            let listed = list_scripts(&scripts_dir).unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(listed[0].name, "ok.sh");
        }
    }

    #[test]
    fn split_args_handles_quotes_and_rejects_unclosed() {
        assert_eq!(
            split_args(r#"--board "eng team" --tag 'rust core' plain"#).unwrap(),
            vec!["--board", "eng team", "--tag", "rust core", "plain"]
        );
        assert!(split_args(r#"--unclosed "quote"#).is_err());
    }

    #[test]
    fn truncate_stderr_respects_4kib_utf8_boundary() {
        // Multi-byte UTF-8 chars repeated beyond 4 KiB.
        let text = "中".repeat(2000); // 6000 bytes
        let truncated = truncate_stderr(text.as_bytes(), MAX_STDERR_BYTES);
        assert!(truncated.len() <= MAX_STDERR_BYTES);
        assert!(truncated.len() >= MAX_STDERR_BYTES - 3);
        assert!(truncated.chars().all(|c| c == '中'));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn parses_rss_atom_and_json_feed_and_sanitizes_html() {
        let dir = tempdir().unwrap();

        // 1. RSS 2.0 script with XSS payload in description.
        fs::write(
            dir.path().join("rss.sh"),
            r#"#!/bin/sh
cat <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Script RSS</title>
  <link>https://portal.internal</link>
  <item>
    <guid>rss-1</guid>
    <title>RSS Item</title>
    <link>https://portal.internal/1</link>
    <description><![CDATA[<p>Hello</p><script>alert(1)</script>]]></description>
  </item>
</channel></rss>
EOF
"#,
        )
        .unwrap();

        // 2. Atom 1.0 script.
        fs::write(
            dir.path().join("atom.sh"),
            r#"#!/bin/sh
cat <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Script Atom</title>
  <id>urn:uuid:script-atom</id>
  <updated>2026-01-01T00:00:00Z</updated>
  <entry>
    <id>atom-1</id>
    <title>Atom Entry</title>
    <link href="https://portal.internal/atom/1"/>
    <updated>2026-01-01T00:00:00Z</updated>
    <summary>Atom summary text</summary>
  </entry>
</feed>
EOF
"#,
        )
        .unwrap();

        // 3. JSON Feed 1.1 script.
        fs::write(
            dir.path().join("json.sh"),
            r#"#!/bin/sh
cat <<'EOF'
{
  "version": "https://jsonfeed.org/version/1.1",
  "title": "Script JSON Feed",
  "home_page_url": "https://portal.internal",
  "items": [
    {
      "id": "json-1",
      "url": "https://portal.internal/json/1",
      "title": "JSON Item",
      "content_html": "<p>Safe</p><img src=x onerror=alert(1)>"
    }
  ]
}
EOF
"#,
        )
        .unwrap();

        let rss_cfg = CustomScriptConfig {
            script_name: "rss.sh".into(),
            args: None,
            timeout_secs: 10,
        };
        let rss_bytes = execute_script(dir.path(), &rss_cfg).await.unwrap();
        let rss_parsed = parse::parse_feed_raw(&rss_bytes, &feed_url_for_config(&rss_cfg))
            .unwrap()
            .materialize(&HashSet::new());
        assert_eq!(rss_parsed.title.as_deref(), Some("Script RSS"));
        assert_eq!(rss_parsed.articles.len(), 1);
        assert_eq!(rss_parsed.articles[0].guid, "rss-1");
        let content = rss_parsed.articles[0].content_html.as_deref().unwrap_or("");
        assert!(content.contains("Hello"));
        assert!(!content.contains("<script"), "script tag must be sanitized");

        let atom_preview = preview_script(
            dir.path(),
            &CustomScriptConfig {
                script_name: "atom.sh".into(),
                args: None,
                timeout_secs: 10,
            },
        )
        .await
        .unwrap();
        assert_eq!(atom_preview.feed_title.as_deref(), Some("Script Atom"));
        assert_eq!(atom_preview.total_items, 1);
        assert_eq!(atom_preview.samples[0].title, "Atom Entry");

        let json_cfg = CustomScriptConfig {
            script_name: "json.sh".into(),
            args: None,
            timeout_secs: 10,
        };
        let json_bytes = execute_script(dir.path(), &json_cfg).await.unwrap();
        let json_parsed = parse::parse_feed_raw(&json_bytes, &feed_url_for_config(&json_cfg))
            .unwrap()
            .materialize(&HashSet::new());
        assert_eq!(json_parsed.title.as_deref(), Some("Script JSON Feed"));
        assert_eq!(json_parsed.articles.len(), 1);
        let json_html = json_parsed.articles[0]
            .content_html
            .as_deref()
            .unwrap_or("");
        assert!(
            !json_html.contains("onerror"),
            "event handlers must be stripped"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enforces_timeout_and_terminates_process_group() {
        let dir = tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let script = format!(
            "#!/bin/sh\nsleep 30 &\necho $! > \"{}\"\nwait\n",
            pid_file.display()
        );
        fs::write(dir.path().join("slow.sh"), script).unwrap();

        let cfg = CustomScriptConfig {
            script_name: "slow.sh".into(),
            args: None,
            timeout_secs: 1,
        };
        let err = execute_script(dir.path(), &cfg).await.unwrap_err();
        assert_eq!(err.code_str(), "customScriptTimeout");

        // Give the kernel a brief moment to reap the killed grandchild.
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Ok(raw_pid) = fs::read_to_string(&pid_file) {
            if let Ok(grandchild_pid) = raw_pid.trim().parse::<libc::pid_t>() {
                // kill(pid, 0) returns -1 with ESRCH when the process is gone.
                let alive = unsafe { libc::kill(grandchild_pid, 0) } == 0;
                assert!(
                    !alive,
                    "grandchild process {grandchild_pid} should be terminated"
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn caps_stdout_at_5_mib_and_truncates_stderr_at_4_kib() {
        let dir = tempdir().unwrap();

        // Script outputting 6 MiB to stdout.
        fs::write(
            dir.path().join("huge.sh"),
            "#!/bin/sh\ndd if=/dev/zero bs=1048576 count=6 2>/dev/null\n",
        )
        .unwrap();
        let err = execute_script(
            dir.path(),
            &CustomScriptConfig {
                script_name: "huge.sh".into(),
                args: None,
                timeout_secs: 10,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code_str(), "customScriptOutputTooLarge");

        // Script writing 10 KiB to stderr and exiting 2.
        fs::write(
            dir.path().join("fail.sh"),
            "#!/bin/sh\npython3 -c 'import sys; sys.stderr.write(\"E\" * 10240)'\nexit 2\n",
        )
        .unwrap();
        let err = execute_script(
            dir.path(),
            &CustomScriptConfig {
                script_name: "fail.sh".into(),
                args: None,
                timeout_secs: 10,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code_str(), "customScriptFailed");
        let msg = err.to_string();
        assert!(msg.contains("exit code 2"));
        assert!(msg.len() <= MAX_STDERR_BYTES + 64);
    }
}
