//! Shared AI client (MCP server + SessionStart hook) detection and idempotent
//! configuration installers.
//!
//! Used by both `papr-cli` (`papr setup`) and the desktop app (`src-tauri`) so
//! both surfaces share one source of truth for client paths, JSON snippet
//! generation, and safe config file merges.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Supported AI clients / agent hosts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClientTarget {
    ClaudeDesktop,
    Cursor,
    Windsurf,
    Claude,
    Codex,
    #[serde(rename = "opencode")]
    OpenCode,
}

/// All supported targets in UI display order (MCP servers first, then hooks).
pub const ALL_TARGETS: [ClientTarget; 6] = [
    ClientTarget::ClaudeDesktop,
    ClientTarget::Cursor,
    ClientTarget::Windsurf,
    ClientTarget::Claude,
    ClientTarget::Codex,
    ClientTarget::OpenCode,
];

/// CLI order for `papr setup --app all` (preserves legacy CLI ordering).
pub const CLI_ALL_TARGETS: [ClientTarget; 6] = [
    ClientTarget::Claude,
    ClientTarget::Codex,
    ClientTarget::OpenCode,
    ClientTarget::ClaudeDesktop,
    ClientTarget::Cursor,
    ClientTarget::Windsurf,
];

impl ClientTarget {
    /// Parse a `--app` CLI argument into one or more targets.
    pub fn parse_cli_arg(s: &str) -> Option<Vec<ClientTarget>> {
        match s {
            "all" => Some(CLI_ALL_TARGETS.to_vec()),
            "mcp" => Some(vec![
                ClientTarget::ClaudeDesktop,
                ClientTarget::Cursor,
                ClientTarget::Windsurf,
            ]),
            "claude" => Some(vec![ClientTarget::Claude]),
            "codex" => Some(vec![ClientTarget::Codex]),
            "opencode" => Some(vec![ClientTarget::OpenCode]),
            "claude-desktop" => Some(vec![ClientTarget::ClaudeDesktop]),
            "cursor" => Some(vec![ClientTarget::Cursor]),
            "windsurf" => Some(vec![ClientTarget::Windsurf]),
            _ => None,
        }
    }

    /// Stable kebab-case identifier used in CLI output and IPC payloads.
    pub fn as_str(self) -> &'static str {
        match self {
            ClientTarget::ClaudeDesktop => "claude-desktop",
            ClientTarget::Cursor => "cursor",
            ClientTarget::Windsurf => "windsurf",
            ClientTarget::Claude => "claude",
            ClientTarget::Codex => "codex",
            ClientTarget::OpenCode => "opencode",
        }
    }

    /// Whether this target uses an MCP stdio server config or a SessionStart hook.
    pub fn integration_kind(self) -> IntegrationKind {
        match self {
            ClientTarget::ClaudeDesktop | ClientTarget::Cursor | ClientTarget::Windsurf => {
                IntegrationKind::McpServer
            }
            ClientTarget::Claude | ClientTarget::Codex | ClientTarget::OpenCode => {
                IntegrationKind::SessionStartHook
            }
        }
    }
}

/// How Papr integrates with a client.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntegrationKind {
    McpServer,
    SessionStartHook,
}

/// Permission mode for MCP server clients.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccessMode {
    ReadOnly,
    AllowWrites,
}

/// Transport protocol used by an MCP server client entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpTransport {
    Stdio,
    Http,
}

/// Active or saved local MCP Streamable HTTP server configuration used when
/// validating HTTP client entries and deriving their effective permission mode.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalHttpContext {
    pub running: bool,
    pub url: String,
    pub port: u16,
    pub allow_writes: bool,
}

/// High-level UI status for a single client target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClientState {
    Configured,
    NeedsUpdate,
    NotConfigured,
    NotInstalled,
}

/// Read-only inspection status for one AI client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientStatus {
    pub id: ClientTarget,
    pub kind: IntegrationKind,
    pub config_path: String,
    pub installed: bool,
    pub configured: bool,
    pub binary_valid: bool,
    pub needs_update: bool,
    pub status: ClientState,
    pub access_mode: Option<AccessMode>,
    pub transport: Option<McpTransport>,
    pub configured_command: Option<String>,
    pub configured_url: Option<String>,
    pub config_error: Option<String>,
}

/// Aggregate inspection result returned to the desktop UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetupStatus {
    pub cli_detected: bool,
    pub cli_path: Option<String>,
    pub clients: Vec<McpClientStatus>,
}

/// Outcome of a single client install / repair operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub action: String,
    pub config_path: String,
    pub detail: String,
}

/// Placeholder path used in the manual JSON snippet when the CLI binary is not installed.
pub const PLACEHOLDER_CLI_BIN: &str = "/path/to/papr";

/// Resolve the user's home directory.
pub fn home_dir() -> Result<PathBuf, String> {
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return Ok(PathBuf::from(h));
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(h) = std::env::var("USERPROFILE") {
        if !h.is_empty() {
            return Ok(PathBuf::from(h));
        }
    }
    Err("could not resolve HOME".to_string())
}

/// Collapse a path's leading `$HOME` prefix to `~` for display.
pub fn collapse_home_path(p: &Path) -> String {
    collapse_path_with_home(p, home_dir().ok().as_deref())
}

fn collapse_path_with_home(p: &Path, home: Option<&Path>) -> String {
    let s = p.display().to_string();
    if let Some(h) = home {
        let h_str = h.display().to_string();
        if let Some(rest) = s.strip_prefix(&h_str) {
            if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
                return format!("~{rest}");
            }
        }
    }
    s
}

/// Resolve the config file path for a given client relative to `home`.
pub fn client_config_path_at(target: ClientTarget, home: &Path) -> PathBuf {
    match target {
        ClientTarget::ClaudeDesktop => claude_desktop_config_path_at(home),
        ClientTarget::Cursor => home.join(".cursor/mcp.json"),
        ClientTarget::Windsurf => home.join(".codeium/windsurf/mcp_config.json"),
        ClientTarget::Claude => home.join(".claude/settings.json"),
        ClientTarget::Codex => home.join(".codex/hooks.json"),
        ClientTarget::OpenCode => home.join(".config/opencode/plugin/papr.js"),
    }
}

/// Resolve the config file path for a given client using the current environment.
pub fn client_config_path(target: ClientTarget) -> Result<PathBuf, String> {
    let home = home_dir()?;
    Ok(client_config_path_at(target, &home))
}

fn claude_desktop_config_path_at(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home.join("Library/Application Support/Claude/claude_desktop_config.json")
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var("APPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        appdata.join("Claude/claude_desktop_config.json")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        base.join("Claude/claude_desktop_config.json")
    }
}

/// Build the `mcpServers.papr` JSON entry for a single MCP client.
pub fn mcp_server_entry(bin: &str, allow_writes: bool, db_override: Option<&Path>) -> Value {
    let mut args: Vec<String> = Vec::new();
    if let Some(db) = db_override {
        args.push("--db".to_string());
        args.push(db.display().to_string());
    }
    args.push("mcp".to_string());
    if allow_writes {
        args.push("--allow-writes".to_string());
    } else {
        args.push("--read-only".to_string());
    }
    json!({
        "command": bin,
        "args": args,
    })
}

/// Build the copyable `{ "mcpServers": { "papr": ... } }` JSON object.
pub fn mcp_config_snippet(bin: &str, allow_writes: bool, db_override: Option<&Path>) -> Value {
    json!({
        "mcpServers": {
            "papr": mcp_server_entry(bin, allow_writes, db_override)
        }
    })
}

/// Format the copyable MCP JSON snippet as pretty-printed JSON.
pub fn mcp_config_snippet_pretty(
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    let snippet = mcp_config_snippet(bin, allow_writes, db_override);
    serde_json::to_string_pretty(&snippet).map_err(|e| format!("serialize mcp config: {e}"))
}

/// Format the canonical local MCP Streamable HTTP endpoint URL.
pub fn mcp_http_url(host: &str, port: u16) -> String {
    crate::mcp::http::format_endpoint_url(host, port)
}

/// Build the `mcpServers.papr` JSON entry for a Streamable HTTP MCP client.
pub fn mcp_http_server_entry(url: &str) -> Value {
    json!({
        "type": "http",
        "url": url,
    })
}

/// Build the copyable `{ "mcpServers": { "papr": { "type": "http", "url": ... } } }`
/// JSON object for connecting MCP clients over Streamable HTTP.
pub fn mcp_http_config_snippet(url: &str) -> Value {
    json!({
        "mcpServers": {
            "papr": mcp_http_server_entry(url)
        }
    })
}

/// Format the copyable Streamable HTTP MCP JSON snippet as pretty-printed JSON.
pub fn mcp_http_config_snippet_pretty(url: &str) -> Result<String, String> {
    let snippet = mcp_http_config_snippet(url);
    serde_json::to_string_pretty(&snippet).map_err(|e| format!("serialize mcp http config: {e}"))
}

// ─────────────────────────── Binary Detection ───────────────────────────

fn cli_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "papr.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "papr"
    }
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            return meta.permissions().mode() & 0o111 != 0;
        }
        false
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_binary_in_path(name: &str, path_env: Option<&OsStr>) -> Option<PathBuf> {
    let path_env = path_env?;
    for dir in std::env::split_paths(path_env) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        if !name.ends_with(".exe") {
            let exe = dir.join(format!("{name}.exe"));
            if is_executable_file(&exe) {
                return Some(exe);
            }
        }
    }
    None
}

/// Detect the installed `papr` CLI binary on this machine (for use by the
/// desktop app, where `current_exe()` is the desktop app, not the CLI).
pub fn detect_cli_binary() -> Option<PathBuf> {
    let current_canonical = std::env::current_exe()
        .ok()
        .and_then(|p| p.canonicalize().ok());
    let path_env = std::env::var_os("PATH");
    let home = home_dir().ok();
    detect_cli_binary_with(
        path_env.as_deref(),
        home.as_deref(),
        current_canonical.as_deref(),
    )
}

fn detect_cli_binary_with(
    path_env: Option<&OsStr>,
    home: Option<&Path>,
    exclude_canonical: Option<&Path>,
) -> Option<PathBuf> {
    let bin_name = cli_binary_name();
    let is_valid = |candidate: &Path| -> bool {
        if !is_executable_file(candidate) {
            return false;
        }
        if let (Some(excl), Ok(canon)) = (exclude_canonical, candidate.canonicalize()) {
            if canon == excl {
                return false;
            }
        }
        true
    };

    // 1. Search PATH first.
    if let Some(path_val) = path_env {
        for dir in std::env::split_paths(path_val) {
            let candidate = dir.join(bin_name);
            if is_valid(&candidate) {
                return Some(candidate);
            }
        }
    }

    // 2. Check common user/system installation locations (macOS/Linux GUI apps
    //    often launch with a minimal PATH that omits Homebrew or ~/.cargo/bin).
    let mut fallback_dirs: Vec<PathBuf> = Vec::new();
    #[cfg(unix)]
    {
        fallback_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        fallback_dirs.push(PathBuf::from("/usr/local/bin"));
    }
    if let Some(h) = home {
        fallback_dirs.push(h.join(".cargo/bin"));
        fallback_dirs.push(h.join(".local/bin"));
    }
    if let Some(cur_dir) = exclude_canonical.and_then(|p| p.parent()) {
        fallback_dirs.push(cur_dir.to_path_buf());
    }

    for dir in fallback_dirs {
        let candidate = dir.join(bin_name);
        if is_valid(&candidate) {
            return Some(candidate);
        }
    }

    None
}

fn is_papr_command(cmd: &str) -> bool {
    cmd == "papr"
        || cmd == "papr.exe"
        || cmd.ends_with("/papr")
        || cmd.ends_with("\\papr")
        || cmd.ends_with("/papr.exe")
        || cmd.ends_with("\\papr.exe")
}

fn is_configured_command_valid(
    cmd: &str,
    path_env: Option<&OsStr>,
    _cli_bin: Option<&str>,
) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "papr" || trimmed == "papr.exe" {
        // A bare command is resolved by the *client's* PATH, not by our
        // detected CLI path (GUI clients often start with a minimal PATH).
        // Only treat it as valid when the name is actually resolvable there.
        return find_binary_in_path(trimmed, path_env).is_some();
    }
    is_executable_file(Path::new(trimmed))
}

// ────────────────────────── Read-Only Detection ──────────────────────────

/// Inspect all six supported AI clients without mutating any files.
pub fn inspect_clients() -> Result<McpSetupStatus, String> {
    inspect_clients_for_http(None)
}

/// Inspect all six supported AI clients using optional local HTTP server context
/// so HTTP entries are validated against the active or saved port and reflect
/// the server's `allow_writes` permission mode.
pub fn inspect_clients_for_http(http: Option<&LocalHttpContext>) -> Result<McpSetupStatus, String> {
    let home = home_dir()?;
    let cli_path = detect_cli_binary().map(|p| p.display().to_string());
    let path_env = std::env::var_os("PATH");
    Ok(inspect_clients_with_http(
        &home,
        cli_path.as_deref(),
        path_env.as_deref(),
        true,
        http,
    ))
}

/// Testable read-only client inspector parameterized by home dir, detected CLI,
/// `PATH`, and whether to probe OS application bundles (e.g. `/Applications`).
pub fn inspect_clients_with(
    home: &Path,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
    check_system_apps: bool,
) -> McpSetupStatus {
    inspect_clients_with_http(home, cli_path, path_env, check_system_apps, None)
}

/// Testable read-only client inspector with optional local HTTP server context.
pub fn inspect_clients_with_http(
    home: &Path,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
    check_system_apps: bool,
    http: Option<&LocalHttpContext>,
) -> McpSetupStatus {
    let clients = ALL_TARGETS
        .iter()
        .map(|&target| {
            inspect_one_client(target, home, cli_path, path_env, check_system_apps, http)
        })
        .collect();
    McpSetupStatus {
        cli_detected: cli_path.is_some(),
        cli_path: cli_path.map(|s| s.to_string()),
        clients,
    }
}

fn is_client_installed(
    target: ClientTarget,
    config_file: &Path,
    home: &Path,
    path_env: Option<&OsStr>,
    check_system_apps: bool,
) -> bool {
    if config_file.exists() {
        return true;
    }
    match target {
        ClientTarget::ClaudeDesktop => {
            if config_file.parent().is_some_and(|p| p.is_dir()) {
                return true;
            }
            if check_system_apps {
                #[cfg(target_os = "macos")]
                if Path::new("/Applications/Claude.app").exists()
                    || home.join("Applications/Claude.app").exists()
                {
                    return true;
                }
            }
            false
        }
        ClientTarget::Cursor => {
            if home.join(".cursor").is_dir() {
                return true;
            }
            if check_system_apps {
                #[cfg(target_os = "macos")]
                if Path::new("/Applications/Cursor.app").exists()
                    || home.join("Applications/Cursor.app").exists()
                {
                    return true;
                }
            }
            find_binary_in_path("cursor", path_env).is_some()
        }
        ClientTarget::Windsurf => {
            if home.join(".codeium/windsurf").is_dir() {
                return true;
            }
            if check_system_apps {
                #[cfg(target_os = "macos")]
                if Path::new("/Applications/Windsurf.app").exists()
                    || home.join("Applications/Windsurf.app").exists()
                {
                    return true;
                }
            }
            find_binary_in_path("windsurf", path_env).is_some()
        }
        ClientTarget::Claude => {
            home.join(".claude").is_dir() || find_binary_in_path("claude", path_env).is_some()
        }
        ClientTarget::Codex => {
            home.join(".codex").is_dir() || find_binary_in_path("codex", path_env).is_some()
        }
        ClientTarget::OpenCode => {
            home.join(".config/opencode").is_dir()
                || find_binary_in_path("opencode", path_env).is_some()
        }
    }
}

fn inspect_one_client(
    target: ClientTarget,
    home: &Path,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
    check_system_apps: bool,
    http: Option<&LocalHttpContext>,
) -> McpClientStatus {
    let config_file = client_config_path_at(target, home);
    let collapsed = collapse_path_with_home(&config_file, Some(home));
    let installed = is_client_installed(target, &config_file, home, path_env, check_system_apps);

    match target.integration_kind() {
        IntegrationKind::McpServer => inspect_mcp_json_client(
            target,
            &config_file,
            collapsed,
            installed,
            cli_path,
            path_env,
            http,
        ),
        IntegrationKind::SessionStartHook => match target {
            ClientTarget::Claude => {
                inspect_claude_code_client(&config_file, collapsed, installed, cli_path, path_env)
            }
            ClientTarget::Codex => {
                inspect_codex_client(home, &config_file, collapsed, installed, cli_path, path_env)
            }
            ClientTarget::OpenCode => {
                inspect_opencode_client(&config_file, collapsed, installed, cli_path, path_env)
            }
            _ => unreachable!(),
        },
    }
}

/// Validate that a Streamable HTTP MCP endpoint URL targets a loopback host
/// (`127.0.0.1`, `localhost`, or `::1`), uses `http`, ends with `/mcp`, and
/// matches `expected_port`.
fn is_valid_local_http_url(raw_url: &str, expected_port: u16) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    let is_loopback = match parsed.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    if !is_loopback {
        return false;
    }
    if parsed.path() != crate::mcp::http::MCP_PATH
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    parsed.port() == Some(expected_port)
}

fn inspect_mcp_json_client(
    target: ClientTarget,
    config_file: &Path,
    config_path: String,
    installed: bool,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
    http: Option<&LocalHttpContext>,
) -> McpClientStatus {
    let mut status = McpClientStatus {
        id: target,
        kind: IntegrationKind::McpServer,
        config_path,
        installed,
        configured: false,
        binary_valid: false,
        needs_update: false,
        status: if installed {
            ClientState::NotConfigured
        } else {
            ClientState::NotInstalled
        },
        access_mode: None,
        transport: None,
        configured_command: None,
        configured_url: None,
        config_error: None,
    };

    if !config_file.is_file() {
        return status;
    }

    let text = match std::fs::read_to_string(config_file) {
        Ok(t) => t,
        Err(e) => {
            status.config_error = Some(format!("read failed: {e}"));
            return status;
        }
    };
    if text.trim().is_empty() {
        return status;
    }
    let root: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            status.config_error = Some(format!("invalid JSON: {e}"));
            return status;
        }
    };
    let Some(entry) = root.get("mcpServers").and_then(|s| s.get("papr")) else {
        return status;
    };

    let entry_type = entry.get("type").and_then(|t| t.as_str());
    let entry_url = entry
        .get("url")
        .and_then(|u| u.as_str())
        .map(|s| s.to_string());
    let has_command = entry.get("command").is_some();

    if entry_type == Some("http") || (entry_url.is_some() && !has_command) {
        let expected_port = http
            .map(|ctx| ctx.port)
            .unwrap_or(crate::mcp::http::DEFAULT_HTTP_PORT);
        let type_valid = entry_type == Some("http");
        let url_valid = type_valid
            && entry_url
                .as_deref()
                .is_some_and(|u| is_valid_local_http_url(u, expected_port));
        let access_mode = if http.is_some_and(|ctx| ctx.allow_writes) {
            AccessMode::AllowWrites
        } else {
            AccessMode::ReadOnly
        };

        status.configured = true;
        status.transport = Some(McpTransport::Http);
        status.configured_url = entry_url;
        status.access_mode = Some(access_mode);
        status.binary_valid = url_valid;
        status.needs_update = !url_valid;
        status.status = if status.needs_update {
            ClientState::NeedsUpdate
        } else {
            ClientState::Configured
        };
        return status;
    }

    let cmd = entry
        .get("command")
        .and_then(|c| c.as_str())
        .map(|s| s.to_string());
    let args: Vec<&str> = entry
        .get("args")
        .and_then(|a| a.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();

    let access_mode = if args.contains(&"--allow-writes") {
        AccessMode::AllowWrites
    } else {
        AccessMode::ReadOnly
    };
    let has_mcp_arg = args.contains(&"mcp");
    let binary_valid = cmd
        .as_deref()
        .is_some_and(|c| is_configured_command_valid(c, path_env, cli_path));
    let needs_update = !binary_valid || !has_mcp_arg;

    status.configured = true;
    status.transport = Some(McpTransport::Stdio);
    status.configured_command = cmd;
    status.access_mode = Some(access_mode);
    status.binary_valid = binary_valid;
    status.needs_update = needs_update;
    status.status = if needs_update {
        ClientState::NeedsUpdate
    } else {
        ClientState::Configured
    };
    status
}

fn inspect_claude_code_client(
    config_file: &Path,
    config_path: String,
    installed: bool,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
) -> McpClientStatus {
    let mut status = McpClientStatus {
        id: ClientTarget::Claude,
        kind: IntegrationKind::SessionStartHook,
        config_path,
        installed,
        configured: false,
        binary_valid: false,
        needs_update: false,
        status: if installed {
            ClientState::NotConfigured
        } else {
            ClientState::NotInstalled
        },
        access_mode: None,
        transport: None,
        configured_command: None,
        configured_url: None,
        config_error: None,
    };

    if !config_file.is_file() {
        return status;
    }
    let text = match std::fs::read_to_string(config_file) {
        Ok(t) => t,
        Err(e) => {
            status.config_error = Some(format!("read failed: {e}"));
            return status;
        }
    };
    if text.trim().is_empty() {
        return status;
    }
    let root: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            status.config_error = Some(format!("invalid JSON: {e}"));
            return status;
        }
    };

    let Some(sessions) = root
        .get("hooks")
        .and_then(|h| h.get("SessionStart"))
        .and_then(|s| s.as_array())
    else {
        return status;
    };

    for group in sessions {
        if let Some(inner) = group.get("hooks").and_then(|h| h.as_array()) {
            for h in inner {
                if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
                    if is_papr_command(cmd) {
                        let binary_valid = is_configured_command_valid(cmd, path_env, cli_path);
                        status.configured = true;
                        status.configured_command = Some(cmd.to_string());
                        status.binary_valid = binary_valid;
                        status.needs_update = !binary_valid;
                        status.status = if status.needs_update {
                            ClientState::NeedsUpdate
                        } else {
                            ClientState::Configured
                        };
                        return status;
                    }
                }
            }
        }
    }

    status
}

fn inspect_codex_client(
    home: &Path,
    config_file: &Path,
    config_path: String,
    installed: bool,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
) -> McpClientStatus {
    let mut status = McpClientStatus {
        id: ClientTarget::Codex,
        kind: IntegrationKind::SessionStartHook,
        config_path,
        installed,
        configured: false,
        binary_valid: false,
        needs_update: false,
        status: if installed {
            ClientState::NotConfigured
        } else {
            ClientState::NotInstalled
        },
        access_mode: None,
        transport: None,
        configured_command: None,
        configured_url: None,
        config_error: None,
    };

    if !config_file.is_file() {
        return status;
    }
    let text = match std::fs::read_to_string(config_file) {
        Ok(t) => t,
        Err(e) => {
            status.config_error = Some(format!("read failed: {e}"));
            return status;
        }
    };
    if text.trim().is_empty() {
        return status;
    }
    let root: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            status.config_error = Some(format!("invalid JSON: {e}"));
            return status;
        }
    };

    let Some(sessions) = root.get("SessionStart").and_then(|s| s.as_array()) else {
        return status;
    };

    for h in sessions {
        if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
            if is_papr_command(cmd) {
                let binary_valid = is_configured_command_valid(cmd, path_env, cli_path);
                let cfg_text =
                    std::fs::read_to_string(home.join(".codex/config.toml")).unwrap_or_default();
                let hooks_feature_enabled = ensure_codex_hooks(&cfg_text).is_none();
                status.configured = true;
                status.configured_command = Some(cmd.to_string());
                status.binary_valid = binary_valid;
                status.needs_update = !binary_valid || !hooks_feature_enabled;
                status.status = if status.needs_update {
                    ClientState::NeedsUpdate
                } else {
                    ClientState::Configured
                };
                return status;
            }
        }
    }

    status
}

fn extract_opencode_command(plugin_text: &str) -> Option<String> {
    let marker = "await run(";
    let idx = plugin_text.find(marker)?;
    let rest = plugin_text[idx + marker.len()..].trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    // Parse the JSON-compatible double-quoted string literal written via `{bin:?}`.
    let mut escaped = false;
    for (i, ch) in rest.char_indices().skip(1) {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            let literal = &rest[..=i];
            return serde_json::from_str::<String>(literal).ok();
        }
    }
    None
}

fn inspect_opencode_client(
    config_file: &Path,
    config_path: String,
    installed: bool,
    cli_path: Option<&str>,
    path_env: Option<&OsStr>,
) -> McpClientStatus {
    let mut status = McpClientStatus {
        id: ClientTarget::OpenCode,
        kind: IntegrationKind::SessionStartHook,
        config_path,
        installed,
        configured: false,
        binary_valid: false,
        needs_update: false,
        status: if installed {
            ClientState::NotConfigured
        } else {
            ClientState::NotInstalled
        },
        access_mode: None,
        transport: None,
        configured_command: None,
        configured_url: None,
        config_error: None,
    };

    if !config_file.is_file() {
        return status;
    }
    let text = match std::fs::read_to_string(config_file) {
        Ok(t) => t,
        Err(e) => {
            status.config_error = Some(format!("read failed: {e}"));
            return status;
        }
    };
    let cmd = extract_opencode_command(&text);
    let binary_valid = cmd
        .as_deref()
        .is_some_and(|c| is_configured_command_valid(c, path_env, cli_path));
    status.configured = true;
    status.configured_command = cmd;
    status.binary_valid = binary_valid;
    status.needs_update = !binary_valid;
    status.status = if status.needs_update {
        ClientState::NeedsUpdate
    } else {
        ClientState::Configured
    };
    status
}

// ────────────────────────── Idempotent Installers ──────────────────────────

/// Install or repair configuration for a single target using the current `$HOME`.
pub fn install_client(
    target: ClientTarget,
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<InstallResult, String> {
    let home = home_dir()?;
    install_client_at(&home, target, bin, allow_writes, db_override)
}

/// Testable installer parameterized by `home`.
pub fn install_client_at(
    home: &Path,
    target: ClientTarget,
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<InstallResult, String> {
    match target {
        ClientTarget::Claude => install_claude_at(home, bin),
        ClientTarget::Codex => install_codex_at(home, bin),
        ClientTarget::OpenCode => install_opencode_at(home, bin),
        ClientTarget::ClaudeDesktop | ClientTarget::Cursor | ClientTarget::Windsurf => {
            let file = client_config_path_at(target, home);
            install_mcp_json_at(&file, Some(home), bin, allow_writes, db_override)
        }
    }
}

/// Merge a SessionStart command hook into `~/.claude/settings.json`, preserving
/// every other key. Re-running repairs the binary path; a matching hook is a
/// silent no-op.
fn install_claude_at(home: &Path, bin: &str) -> Result<InstallResult, String> {
    let dir = home.join(".claude");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir .claude: {e}"))?;
    let file = dir.join("settings.json");

    let mut root: Value = if file.exists() {
        let text =
            std::fs::read_to_string(&file).map_err(|e| format!("read settings.json: {e}"))?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text)
                .map_err(|e| format!("settings.json is not valid JSON: {e}"))?
        }
    } else {
        json!({})
    };

    if !root.is_object() {
        return Err("settings.json root is not an object".into());
    }
    let hooks = root
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| json!({}));
    let sessions = hooks
        .as_object_mut()
        .ok_or("hooks is not an object")?
        .entry("SessionStart")
        .or_insert_with(|| json!([]));
    let arr = sessions
        .as_array_mut()
        .ok_or("SessionStart is not an array")?;

    let mut found = false;
    for group in arr.iter_mut() {
        if let Some(inner) = group.get_mut("hooks").and_then(|h| h.as_array_mut()) {
            for h in inner.iter_mut() {
                if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
                    if is_papr_command(cmd) {
                        found = true;
                        if cmd != bin {
                            h["command"] = json!(bin);
                        }
                    }
                }
            }
        }
    }
    let action = if found {
        "updated"
    } else {
        arr.push(json!({
            "hooks": [ { "type": "command", "command": bin } ]
        }));
        "installed"
    };

    let pretty =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize settings.json: {e}"))?;
    std::fs::write(&file, pretty + "\n").map_err(|e| format!("write settings.json: {e}"))?;
    let collapsed = collapse_path_with_home(&file, Some(home));
    Ok(InstallResult {
        action: action.to_string(),
        detail: format!("{action} → {collapsed}"),
        config_path: collapsed,
    })
}

/// Write a SessionStart entry into `~/.codex/hooks.json` and ensure
/// `[features].hooks = true` in `~/.codex/config.toml`.
fn install_codex_at(home: &Path, bin: &str) -> Result<InstallResult, String> {
    let dir = home.join(".codex");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir .codex: {e}"))?;
    let file = dir.join("hooks.json");

    let mut root: Value = if file.exists() {
        let text = std::fs::read_to_string(&file).map_err(|e| format!("read hooks.json: {e}"))?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text).map_err(|e| format!("hooks.json is not valid JSON: {e}"))?
        }
    } else {
        json!({})
    };
    let sessions = root
        .as_object_mut()
        .ok_or("hooks.json root is not an object")?
        .entry("SessionStart")
        .or_insert_with(|| json!([]));
    let arr = sessions
        .as_array_mut()
        .ok_or("SessionStart is not an array")?;
    let mut found = false;
    for h in arr.iter_mut() {
        if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
            if is_papr_command(cmd) {
                found = true;
                if cmd != bin {
                    h["command"] = json!(bin);
                }
            }
        }
    }
    if !found {
        arr.push(json!({ "type": "command", "command": bin }));
    }
    let pretty =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize hooks.json: {e}"))?;
    std::fs::write(&file, pretty + "\n").map_err(|e| format!("write hooks.json: {e}"))?;

    // Enable the hooks feature in config.toml (text-level, to avoid a TOML dep).
    let cfg = dir.join("config.toml");
    let existing = std::fs::read_to_string(&cfg).unwrap_or_default();
    if let Some(next) = ensure_codex_hooks(&existing) {
        std::fs::write(&cfg, next).map_err(|e| format!("write config.toml: {e}"))?;
    }
    let action = if found { "updated" } else { "installed" };
    let collapsed = collapse_path_with_home(&file, Some(home));
    Ok(InstallResult {
        action: action.to_string(),
        detail: format!("{action} → {collapsed}"),
        config_path: collapsed,
    })
}

/// Ensure `[features].hooks = true` in a Codex `config.toml`'s text, returning
/// the content to write, or `None` when it is already enabled. A line-level edit
/// (no TOML dependency) that only touches the `[features]` section: it never
/// appends a duplicate section, replaces an existing `hooks = <other>` in place,
/// and ignores commented lines so a `# hooks = true` can't masquerade as set.
pub fn ensure_codex_hooks(existing: &str) -> Option<String> {
    if existing.trim().is_empty() {
        return Some("[features]\nhooks = true\n".to_string());
    }
    let active = |l: &str| !l.trim_start().starts_with('#');
    let is_header = |l: &str| active(l) && l.trim_start().starts_with('[');
    let is_features = |l: &str| active(l) && l.trim() == "[features]";
    // A `hooks` assignment, whitespace-insensitive: `hooks=true`, `hooks = true`.
    let hooks_kv = |l: &str| active(l) && l.trim_start().replace(' ', "").starts_with("hooks=");

    let lines: Vec<&str> = existing.lines().collect();
    let Some(start) = lines.iter().position(|l| is_features(l)) else {
        // No [features] section — append one.
        let mut next = existing.to_string();
        if !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str("\n[features]\nhooks = true\n");
        return Some(next);
    };

    // Scan the section body (until the next header) for an existing hooks key.
    let end = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find(|(_, l)| is_header(l))
        .map(|(i, _)| i)
        .unwrap_or(lines.len());

    let mut out: Vec<String> = lines.iter().map(|s| s.to_string()).collect();
    if let Some(rel) = lines[start + 1..end].iter().position(|l| hooks_kv(l)) {
        let idx = start + 1 + rel;
        if lines[idx].replace(' ', "").trim_end() == "hooks=true" {
            return None; // already enabled
        }
        out[idx] = "hooks = true".to_string();
    } else {
        out.insert(start + 1, "hooks = true".to_string());
    }
    Some(out.join("\n") + "\n")
}

/// Install a managed OpenCode plugin that injects the papr dashboard as ambient
/// system context at session start.
fn install_opencode_at(home: &Path, bin: &str) -> Result<InstallResult, String> {
    let dir = home.join(".config/opencode/plugin");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir opencode/plugin: {e}"))?;
    let file = dir.join("papr.js");
    let plugin = format!(
        r#"// Managed by `papr setup` — injects the Papr unread dashboard at session
// start so the agent can act on your feeds immediately. Safe to delete.
import {{ execFile }} from "node:child_process"
import {{ promisify }} from "node:util"
const run = promisify(execFile)

export const papr = async () => ({{
  "experimental.systemPrompt": async ({{ parts }}) => {{
    try {{
      const {{ stdout }} = await run({bin:?}, [], {{ timeout: 5000 }})
      if (stdout.trim()) parts.push(stdout.trim())
    }} catch (_) {{ /* papr unavailable — skip silently */ }}
  }},
}})
"#,
        bin = bin
    );
    std::fs::write(&file, plugin).map_err(|e| format!("write papr.js: {e}"))?;
    let collapsed = collapse_path_with_home(&file, Some(home));
    Ok(InstallResult {
        // Keep the pre-extraction `papr setup` output stable: the CLI always
        // reported the OpenCode plugin as installed, even on a re-install.
        action: "installed".to_string(),
        detail: format!("installed → {collapsed}"),
        config_path: collapsed,
    })
}

/// Install or repair a Streamable HTTP MCP client entry using the current `$HOME`.
pub fn install_mcp_http_client(target: ClientTarget, url: &str) -> Result<InstallResult, String> {
    let home = home_dir()?;
    install_mcp_http_client_at(&home, target, url)
}

/// Testable Streamable HTTP MCP client installer parameterized by `home`.
pub fn install_mcp_http_client_at(
    home: &Path,
    target: ClientTarget,
    url: &str,
) -> Result<InstallResult, String> {
    match target {
        ClientTarget::ClaudeDesktop | ClientTarget::Cursor | ClientTarget::Windsurf => {
            let file = client_config_path_at(target, home);
            install_mcp_http_json_at(&file, Some(home), url)
        }
        ClientTarget::Claude | ClientTarget::Codex | ClientTarget::OpenCode => Err(
            "SessionStart hook clients require the papr CLI and do not support HTTP transport"
                .to_string(),
        ),
    }
}

/// Merge a Streamable HTTP `mcpServers.papr` entry into a JSON MCP client config
/// file, preserving every other key, other servers, and any existing `headers`
/// object on `mcpServers.papr`.
pub fn install_mcp_http_json(file: &Path, url: &str) -> Result<String, String> {
    let home = home_dir().ok();
    install_mcp_http_json_at(file, home.as_deref(), url).map(|r| r.detail)
}

fn install_mcp_http_json_at(
    file: &Path,
    home: Option<&Path>,
    url: &str,
) -> Result<InstallResult, String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("mkdir {}: {e}", collapse_path_with_home(parent, home)))?;
    }

    let collapsed = collapse_path_with_home(file, home);

    let mut root: Value = if file.exists() {
        let text = std::fs::read_to_string(file).map_err(|e| format!("read {collapsed}: {e}"))?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text)
                .map_err(|e| format!("{collapsed} is not valid JSON: {e}"))?
        }
    } else {
        json!({})
    };

    let Some(root_obj) = root.as_object_mut() else {
        return Err(format!("{collapsed} root is not a JSON object"));
    };
    let servers = root_obj.entry("mcpServers").or_insert_with(|| json!({}));
    let Some(servers_obj) = servers.as_object_mut() else {
        return Err(format!("{collapsed}: `mcpServers` is not a JSON object"));
    };

    let existed = servers_obj.contains_key("papr");
    let existing_headers = servers_obj
        .get("papr")
        .and_then(|v| v.get("headers"))
        .filter(|h| h.is_object())
        .cloned();

    let mut entry = mcp_http_server_entry(url);
    if let Some(headers) = existing_headers {
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("headers".to_string(), headers);
        }
    }
    servers_obj.insert("papr".to_string(), entry);

    let pretty =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize {collapsed}: {e}"))?;
    std::fs::write(file, pretty + "\n").map_err(|e| format!("write {collapsed}: {e}"))?;

    let action = if existed { "updated" } else { "installed" };
    Ok(InstallResult {
        action: action.to_string(),
        detail: format!("{action} → {collapsed}"),
        config_path: collapsed,
    })
}

/// Merge a `mcpServers.papr` entry into a JSON MCP client config file,
/// preserving every other key and server. Re-running repairs a stale binary
/// path or updated args in place.
pub fn install_mcp_json(
    file: &Path,
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    let home = home_dir().ok();
    install_mcp_json_at(file, home.as_deref(), bin, allow_writes, db_override).map(|r| r.detail)
}

fn install_mcp_json_at(
    file: &Path,
    home: Option<&Path>,
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<InstallResult, String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("mkdir {}: {e}", collapse_path_with_home(parent, home)))?;
    }

    let collapsed = collapse_path_with_home(file, home);

    let mut root: Value = if file.exists() {
        let text = std::fs::read_to_string(file).map_err(|e| format!("read {collapsed}: {e}"))?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text)
                .map_err(|e| format!("{collapsed} is not valid JSON: {e}"))?
        }
    } else {
        json!({})
    };

    let Some(root_obj) = root.as_object_mut() else {
        return Err(format!("{collapsed} root is not a JSON object"));
    };
    let servers = root_obj.entry("mcpServers").or_insert_with(|| json!({}));
    let Some(servers_obj) = servers.as_object_mut() else {
        return Err(format!("{collapsed}: `mcpServers` is not a JSON object"));
    };

    let existed = servers_obj.contains_key("papr");
    servers_obj.insert(
        "papr".to_string(),
        mcp_server_entry(bin, allow_writes, db_override),
    );

    let pretty =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize {collapsed}: {e}"))?;
    std::fs::write(file, pretty + "\n").map_err(|e| format!("write {collapsed}: {e}"))?;

    let action = if existed { "updated" } else { "installed" };
    Ok(InstallResult {
        action: action.to_string(),
        detail: format!("{action} → {collapsed}"),
        config_path: collapsed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn make_fake_cli(dir: &Path) -> PathBuf {
        let bin = dir.join(cli_binary_name());
        std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
        }
        bin
    }

    #[test]
    fn empty_config_gets_a_clean_features_section() {
        assert_eq!(
            ensure_codex_hooks(""),
            Some("[features]\nhooks = true\n".to_string())
        );
        assert_eq!(
            ensure_codex_hooks("   \n"),
            Some("[features]\nhooks = true\n".to_string())
        );
    }

    #[test]
    fn appends_section_when_absent_without_clobbering() {
        let cfg = "model = \"gpt-5\"\n[ui]\ntheme = \"dark\"\n";
        let out = ensure_codex_hooks(cfg).unwrap();
        assert!(out.starts_with(cfg));
        assert!(out.contains("[features]\nhooks = true\n"));
        // Exactly one [features] section — never a duplicate.
        assert_eq!(out.matches("[features]").count(), 1);
    }

    #[test]
    fn inserts_hooks_into_existing_features_section() {
        let cfg = "[features]\nweb_search = true\n";
        let out = ensure_codex_hooks(cfg).unwrap();
        assert_eq!(out.matches("[features]").count(), 1);
        assert!(out.contains("hooks = true"));
        assert!(out.contains("web_search = true"));
    }

    #[test]
    fn already_enabled_is_a_noop() {
        assert_eq!(ensure_codex_hooks("[features]\nhooks = true\n"), None);
        assert_eq!(ensure_codex_hooks("[features]\nhooks=true\n"), None);
    }

    #[test]
    fn flips_an_explicitly_disabled_hooks_value() {
        let out = ensure_codex_hooks("[features]\nhooks = false\n").unwrap();
        assert!(out.contains("hooks = true"));
        assert!(!out.contains("hooks = false"));
    }

    #[test]
    fn commented_hooks_does_not_count_as_enabled() {
        // A `# hooks = true` comment must not suppress the real write.
        let out = ensure_codex_hooks("[features]\n# hooks = true\n").unwrap();
        assert!(out.matches("hooks = true").count() >= 1);
        // The active (non-comment) line is present.
        assert!(out.lines().any(|l| l.trim() == "hooks = true"));
    }

    #[test]
    fn mcp_json_install_preserves_siblings_and_repairs_stale_bin() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("mcp.json");
        std::fs::write(
            &file,
            serde_json::to_string_pretty(&json!({
                "theme": "dark",
                "mcpServers": {
                    "other": { "command": "other-mcp", "args": [] }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // First install inserts `papr` without clobbering `other` or `theme`.
        let status1 = install_mcp_json(&file, "/old/path/papr", false, None).unwrap();
        assert!(status1.starts_with("installed → "));
        let parsed1: Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(parsed1["theme"], "dark");
        assert_eq!(parsed1["mcpServers"]["other"]["command"], "other-mcp");
        assert_eq!(parsed1["mcpServers"]["papr"]["command"], "/old/path/papr");
        assert_eq!(
            parsed1["mcpServers"]["papr"]["args"],
            json!(["mcp", "--read-only"])
        );

        // Second run repairs the stale binary path and updates args.
        let status2 = install_mcp_json(&file, "/new/bin/papr", true, None).unwrap();
        assert!(status2.starts_with("updated → "));
        let parsed2: Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(parsed2["mcpServers"]["other"]["command"], "other-mcp");
        assert_eq!(parsed2["mcpServers"]["papr"]["command"], "/new/bin/papr");
        assert_eq!(
            parsed2["mcpServers"]["papr"]["args"],
            json!(["mcp", "--allow-writes"])
        );
    }

    #[test]
    fn mcp_snippet_includes_optional_db_override() {
        let snippet =
            mcp_config_snippet("papr", false, Some(std::path::Path::new("/tmp/custom.db")));
        assert_eq!(snippet["mcpServers"]["papr"]["command"], "papr");
        assert_eq!(
            snippet["mcpServers"]["papr"]["args"],
            json!(["--db", "/tmp/custom.db", "mcp", "--read-only"])
        );
    }

    #[test]
    fn inspect_clients_reports_uninstalled_unconfigured_configured_and_stale_states() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fake_cli = make_fake_cli(&bin_dir);
        let cli_str = fake_cli.display().to_string();

        // Cursor: installed & configured (read-only) with valid binary.
        install_client_at(home, ClientTarget::Cursor, &cli_str, false, None).unwrap();
        // Windsurf: installed & configured with stale binary path -> NeedsUpdate.
        install_client_at(
            home,
            ClientTarget::Windsurf,
            "/nonexistent/papr",
            true,
            None,
        )
        .unwrap();
        // Claude Code: installed & configured with valid binary.
        install_client_at(home, ClientTarget::Claude, &cli_str, false, None).unwrap();
        // Codex: installed directory only, not configured yet.
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        // OpenCode: not installed at all.

        let report = inspect_clients_with(home, Some(&cli_str), None, false);
        assert!(report.cli_detected);
        assert_eq!(report.cli_path.as_deref(), Some(cli_str.as_str()));
        assert_eq!(report.clients.len(), 6);

        let by_id = |id: ClientTarget| report.clients.iter().find(|c| c.id == id).unwrap().clone();

        let cursor = by_id(ClientTarget::Cursor);
        assert!(cursor.installed);
        assert!(cursor.configured);
        assert!(cursor.binary_valid);
        assert!(!cursor.needs_update);
        assert_eq!(cursor.status, ClientState::Configured);
        assert_eq!(cursor.access_mode, Some(AccessMode::ReadOnly));
        assert_eq!(cursor.config_path, "~/.cursor/mcp.json");

        let windsurf = by_id(ClientTarget::Windsurf);
        assert!(windsurf.installed);
        assert!(windsurf.configured);
        assert!(!windsurf.binary_valid);
        assert!(windsurf.needs_update);
        assert_eq!(windsurf.status, ClientState::NeedsUpdate);
        assert_eq!(windsurf.access_mode, Some(AccessMode::AllowWrites));

        let claude = by_id(ClientTarget::Claude);
        assert!(claude.installed);
        assert!(claude.configured);
        assert!(claude.binary_valid);
        assert_eq!(claude.status, ClientState::Configured);
        assert_eq!(claude.access_mode, None);

        let codex = by_id(ClientTarget::Codex);
        assert!(codex.installed);
        assert!(!codex.configured);
        assert_eq!(codex.status, ClientState::NotConfigured);

        let opencode = by_id(ClientTarget::OpenCode);
        assert!(!opencode.installed);
        assert!(!opencode.configured);
        assert_eq!(opencode.status, ClientState::NotInstalled);
    }

    #[test]
    fn inspect_codex_marks_needs_update_when_hooks_feature_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fake_cli = make_fake_cli(&bin_dir);
        let cli_str = fake_cli.display().to_string();

        install_client_at(home, ClientTarget::Codex, &cli_str, false, None).unwrap();
        let report1 = inspect_clients_with(home, Some(&cli_str), None, false);
        let codex1 = report1
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Codex)
            .unwrap();
        assert_eq!(codex1.status, ClientState::Configured);

        // Disabling [features].hooks in config.toml should trigger NeedsUpdate.
        std::fs::write(
            home.join(".codex/config.toml"),
            "[features]\nhooks = false\n",
        )
        .unwrap();
        let report2 = inspect_clients_with(home, Some(&cli_str), None, false);
        let codex2 = report2
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Codex)
            .unwrap();
        assert_eq!(codex2.status, ClientState::NeedsUpdate);
        assert!(codex2.needs_update);
    }

    #[test]
    fn inspect_opencode_detects_installed_plugin_and_stale_binary() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fake_cli = make_fake_cli(&bin_dir);
        let cli_str = fake_cli.display().to_string();

        install_client_at(home, ClientTarget::OpenCode, &cli_str, false, None).unwrap();
        let report1 = inspect_clients_with(home, Some(&cli_str), None, false);
        let oc1 = report1
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::OpenCode)
            .unwrap();
        assert_eq!(oc1.status, ClientState::Configured);
        assert_eq!(oc1.configured_command.as_deref(), Some(cli_str.as_str()));

        install_client_at(home, ClientTarget::OpenCode, "/stale/papr", false, None).unwrap();
        let report2 = inspect_clients_with(home, Some(&cli_str), None, false);
        let oc2 = report2
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::OpenCode)
            .unwrap();
        assert_eq!(oc2.status, ClientState::NeedsUpdate);
        assert!(!oc2.binary_valid);
    }

    #[test]
    fn invalid_json_config_returns_error_without_overwriting() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let cursor_dir = home.join(".cursor");
        std::fs::create_dir_all(&cursor_dir).unwrap();
        let file = cursor_dir.join("mcp.json");
        let broken = "{ not valid json";
        std::fs::write(&file, broken).unwrap();

        let err = install_client_at(
            home,
            ClientTarget::Cursor,
            "/usr/local/bin/papr",
            false,
            None,
        )
        .unwrap_err();
        assert!(err.contains("not valid JSON"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);

        let report = inspect_clients_with(home, Some("/usr/local/bin/papr"), None, false);
        let cursor = report
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Cursor)
            .unwrap();
        assert!(cursor.config_error.is_some());
        assert!(!cursor.configured);
    }

    #[test]
    fn bare_papr_command_requires_the_binary_on_client_path() {
        let tmp = tempfile::tempdir().unwrap();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fake_cli = make_fake_cli(&bin_dir);
        let cli = fake_cli.to_string_lossy().to_string();

        // A detected absolute CLI path must not make a bare `papr` command
        // look valid: GUI clients resolve it via their own PATH.
        assert!(!is_configured_command_valid(
            "papr",
            Some(OsStr::new("")),
            Some(&cli)
        ));
        assert!(is_configured_command_valid(
            "papr",
            Some(bin_dir.as_os_str()),
            Some(&cli)
        ));
    }

    #[test]
    fn http_snippet_and_url_generation() {
        let url = mcp_http_url("127.0.0.1", 14321);
        assert_eq!(url, "http://127.0.0.1:14321/mcp");
        assert_eq!(mcp_http_url("::1", 14321), "http://[::1]:14321/mcp");

        let snippet = mcp_http_config_snippet(&url);
        assert_eq!(
            snippet,
            json!({
                "mcpServers": {
                    "papr": {
                        "type": "http",
                        "url": "http://127.0.0.1:14321/mcp"
                    }
                }
            })
        );

        let pretty = mcp_http_config_snippet_pretty(&url).unwrap();
        assert!(pretty.contains("\"type\": \"http\""));
        assert!(pretty.contains("\"url\": \"http://127.0.0.1:14321/mcp\""));
    }

    #[test]
    fn inspect_http_client_validates_loopback_port_and_derives_access_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();

        // Cursor: valid 127.0.0.1 HTTP entry matching active port.
        install_mcp_http_client_at(home, ClientTarget::Cursor, "http://127.0.0.1:14321/mcp")
            .unwrap();
        // Windsurf: valid localhost HTTP entry matching active port.
        install_mcp_http_client_at(home, ClientTarget::Windsurf, "http://localhost:14321/mcp")
            .unwrap();

        let http_ro = LocalHttpContext {
            running: true,
            url: "http://127.0.0.1:14321/mcp".to_string(),
            port: 14321,
            allow_writes: false,
        };
        let report_ro = inspect_clients_with_http(home, None, None, false, Some(&http_ro));
        let cursor_ro = report_ro
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Cursor)
            .unwrap();
        assert_eq!(cursor_ro.status, ClientState::Configured);
        assert_eq!(cursor_ro.transport, Some(McpTransport::Http));
        assert_eq!(cursor_ro.access_mode, Some(AccessMode::ReadOnly));
        assert_eq!(
            cursor_ro.configured_url.as_deref(),
            Some("http://127.0.0.1:14321/mcp")
        );
        assert!(cursor_ro.binary_valid);
        assert!(!cursor_ro.needs_update);

        let windsurf_ro = report_ro
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Windsurf)
            .unwrap();
        assert_eq!(windsurf_ro.status, ClientState::Configured);
        assert_eq!(windsurf_ro.transport, Some(McpTransport::Http));

        // Switching the local HTTP server to allow_writes updates the derived permission mode.
        let http_rw = LocalHttpContext {
            running: true,
            url: "http://127.0.0.1:14321/mcp".to_string(),
            port: 14321,
            allow_writes: true,
        };
        let report_rw = inspect_clients_with_http(home, None, None, false, Some(&http_rw));
        let cursor_rw = report_rw
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Cursor)
            .unwrap();
        assert_eq!(cursor_rw.status, ClientState::Configured);
        assert_eq!(cursor_rw.access_mode, Some(AccessMode::AllowWrites));
    }

    #[test]
    fn inspect_http_client_flags_stale_port_and_invalid_urls_as_needs_update() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();

        // Cursor: stale port (14321 vs active 14325).
        install_mcp_http_client_at(home, ClientTarget::Cursor, "http://127.0.0.1:14321/mcp")
            .unwrap();
        // Windsurf: non-loopback host must be rejected.
        install_mcp_http_client_at(
            home,
            ClientTarget::Windsurf,
            "http://192.168.1.10:14325/mcp",
        )
        .unwrap();
        // Claude Desktop: wrong path (does not end with /mcp).
        install_mcp_http_client_at(
            home,
            ClientTarget::ClaudeDesktop,
            "http://127.0.0.1:14325/sse",
        )
        .unwrap();

        let http = LocalHttpContext {
            running: true,
            url: "http://127.0.0.1:14325/mcp".to_string(),
            port: 14325,
            allow_writes: false,
        };
        let report = inspect_clients_with_http(home, None, None, false, Some(&http));
        let by_id = |id: ClientTarget| report.clients.iter().find(|c| c.id == id).unwrap().clone();

        for target in [
            ClientTarget::Cursor,
            ClientTarget::Windsurf,
            ClientTarget::ClaudeDesktop,
        ] {
            let client = by_id(target);
            assert_eq!(client.transport, Some(McpTransport::Http));
            assert_eq!(client.status, ClientState::NeedsUpdate);
            assert!(client.needs_update);
            assert!(!client.binary_valid);
        }
    }

    #[test]
    fn install_mcp_http_preserves_siblings_and_custom_headers_on_repair() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let cursor_dir = home.join(".cursor");
        std::fs::create_dir_all(&cursor_dir).unwrap();
        let file = cursor_dir.join("mcp.json");

        std::fs::write(
            &file,
            serde_json::to_string_pretty(&json!({
                "theme": "dark",
                "mcpServers": {
                    "other": { "command": "other-mcp", "args": [] },
                    "papr": {
                        "type": "http",
                        "url": "http://127.0.0.1:14321/mcp",
                        "headers": {
                            "X-Custom-Header": "keep-me"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let res =
            install_mcp_http_client_at(home, ClientTarget::Cursor, "http://127.0.0.1:14325/mcp")
                .unwrap();
        assert_eq!(res.action, "updated");

        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(parsed["theme"], "dark");
        assert_eq!(parsed["mcpServers"]["other"]["command"], "other-mcp");
        assert_eq!(parsed["mcpServers"]["papr"]["type"], "http");
        assert_eq!(
            parsed["mcpServers"]["papr"]["url"],
            "http://127.0.0.1:14325/mcp"
        );
        assert_eq!(
            parsed["mcpServers"]["papr"]["headers"]["X-Custom-Header"],
            "keep-me"
        );
        assert!(parsed["mcpServers"]["papr"].get("command").is_none());

        // SessionStart hook targets must reject HTTP installation.
        assert!(install_mcp_http_client_at(
            home,
            ClientTarget::Claude,
            "http://127.0.0.1:14325/mcp"
        )
        .is_err());
    }

    #[test]
    fn stdio_and_http_clients_coexist_during_inspection() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fake_cli = make_fake_cli(&bin_dir);
        let cli_str = fake_cli.display().to_string();

        // Cursor uses stdio with allow_writes = true.
        install_client_at(home, ClientTarget::Cursor, &cli_str, true, None).unwrap();
        // Windsurf uses HTTP while local HTTP server is read-only.
        install_mcp_http_client_at(home, ClientTarget::Windsurf, "http://127.0.0.1:14321/mcp")
            .unwrap();

        let http = LocalHttpContext {
            running: true,
            url: "http://127.0.0.1:14321/mcp".to_string(),
            port: 14321,
            allow_writes: false,
        };
        let report = inspect_clients_with_http(home, Some(&cli_str), None, false, Some(&http));
        let cursor = report
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Cursor)
            .unwrap();
        let windsurf = report
            .clients
            .iter()
            .find(|c| c.id == ClientTarget::Windsurf)
            .unwrap();

        assert_eq!(cursor.status, ClientState::Configured);
        assert_eq!(cursor.transport, Some(McpTransport::Stdio));
        assert_eq!(cursor.access_mode, Some(AccessMode::AllowWrites));

        assert_eq!(windsurf.status, ClientState::Configured);
        assert_eq!(windsurf.transport, Some(McpTransport::Http));
        assert_eq!(windsurf.access_mode, Some(AccessMode::ReadOnly));
    }
}
