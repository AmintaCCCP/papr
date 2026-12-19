//! `papr setup` — register SessionStart hooks (Claude Code, Codex, OpenCode)
//! and MCP stdio server entries (Claude Desktop, Cursor, Windsurf). Installs
//! are idempotent and repair a stale binary path on re-run.

use crate::{AxiError, Doc};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Which agent host(s) or MCP client(s) to wire up.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum App {
    Claude,
    Codex,
    OpenCode,
    ClaudeDesktop,
    Cursor,
    Windsurf,
}

impl App {
    fn parse(s: &str) -> Option<Vec<App>> {
        match s {
            "all" => Some(vec![
                App::Claude,
                App::Codex,
                App::OpenCode,
                App::ClaudeDesktop,
                App::Cursor,
                App::Windsurf,
            ]),
            "mcp" => Some(vec![App::ClaudeDesktop, App::Cursor, App::Windsurf]),
            "claude" => Some(vec![App::Claude]),
            "codex" => Some(vec![App::Codex]),
            "opencode" => Some(vec![App::OpenCode]),
            "claude-desktop" => Some(vec![App::ClaudeDesktop]),
            "cursor" => Some(vec![App::Cursor]),
            "windsurf" => Some(vec![App::Windsurf]),
            _ => None,
        }
    }
}

pub fn run(
    app: &str,
    print_only: bool,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, AxiError> {
    let apps = App::parse(app).ok_or_else(|| {
        AxiError::usage(
            format!("unknown app target `{app}`"),
            vec![
                "Run `papr setup --app all|claude|codex|opencode|mcp|claude-desktop|cursor|windsurf`"
                    .into(),
            ],
        )
    })?;
    let bin = resolve_bin();

    if print_only {
        let snippet = mcp_config_snippet(&bin, allow_writes, db_override);
        return serde_json::to_string_pretty(&snippet)
            .map(|s| format!("{s}\n"))
            .map_err(|e| AxiError::runtime(format!("serialize mcp config: {e}")));
    }

    let mut apps_rows: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for a in apps {
        let (name, result) = match a {
            App::Claude => ("claude", install_claude(&bin)),
            App::Codex => ("codex", install_codex(&bin)),
            App::OpenCode => ("opencode", install_opencode(&bin)),
            App::ClaudeDesktop => (
                "claude-desktop",
                install_claude_desktop(&bin, allow_writes, db_override),
            ),
            App::Cursor => ("cursor", install_cursor(&bin, allow_writes, db_override)),
            App::Windsurf => (
                "windsurf",
                install_windsurf(&bin, allow_writes, db_override),
            ),
        };
        let row = match result {
            Ok(status) => json!({ "app": name, "status": "ok", "detail": status }),
            Err(e) => {
                errors.push(format!("{name}: {e}"));
                json!({ "app": name, "status": "error", "detail": e })
            }
        };
        apps_rows.push(row);
    }

    // A failed install must surface as a non-zero exit, not a clean table — the
    // caller (and the agent) would otherwise read a broken setup as success.
    if !errors.is_empty() {
        return Err(AxiError::runtime_help(
            format!("setup failed for {} target(s)", errors.len()),
            errors,
        ));
    }

    let mut d = Doc::new();
    d.set("setup", json!({ "bin": bin }));
    d.set("apps", Value::Array(apps_rows));
    d.help(vec![
        "Restart Claude Desktop / Cursor / Windsurf to pick up the `papr` MCP server".into(),
        "Run `papr setup --print` to print a copyable MCP JSON snippet".into(),
        "Run `papr` to preview the SessionStart unread dashboard".into(),
    ]);
    Ok(d.into_toon())
}

/// The command an integration should invoke. Prefer the bare name `papr` when it
/// is on PATH and resolves to *this* executable (keeps a global install
/// portable); otherwise fall back to the absolute path.
fn resolve_bin() -> String {
    let current = std::env::current_exe().ok();
    if let (Some(cur), Ok(path)) = (current.as_ref(), std::env::var("PATH")) {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("papr");
            if candidate.is_file() {
                // Compare canonical paths so a symlink to this binary still counts.
                if let (Ok(a), Ok(b)) = (candidate.canonicalize(), cur.canonicalize()) {
                    if a == b {
                        return "papr".to_string();
                    }
                }
            }
        }
    }
    current
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "papr".to_string())
}

fn home() -> Result<PathBuf, AxiError> {
    std::env::var("HOME")
        .map(PathBuf::from)
        .map_err(|_| AxiError::runtime("could not resolve HOME"))
}

// ───────────────────────────── Claude Code ─────────────────────────────

/// Merge a SessionStart command hook into `~/.claude/settings.json`, preserving
/// every other key. Re-running repairs the binary path; a matching hook is a
/// silent no-op.
fn install_claude(bin: &str) -> Result<String, String> {
    let dir = home().map_err(|e| e.message.clone())?.join(".claude");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir .claude: {e}"))?;
    let file = dir.join("settings.json");

    let mut root: serde_json::Value = if file.exists() {
        let text =
            std::fs::read_to_string(&file).map_err(|e| format!("read settings.json: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("settings.json is not valid JSON: {e}"))?
    } else {
        serde_json::json!({})
    };

    if !root.is_object() {
        return Err("settings.json root is not an object".into());
    }
    let hooks = root
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    let sessions = hooks
        .as_object_mut()
        .ok_or("hooks is not an object")?
        .entry("SessionStart")
        .or_insert_with(|| serde_json::json!([]));
    let arr = sessions
        .as_array_mut()
        .ok_or("SessionStart is not an array")?;

    // Find an existing papr hook (command basename == "papr") to repair in place.
    let is_papr = |cmd: &str| cmd == "papr" || cmd.ends_with("/papr");
    let changed;
    let mut found = false;
    for group in arr.iter_mut() {
        if let Some(inner) = group.get_mut("hooks").and_then(|h| h.as_array_mut()) {
            for h in inner.iter_mut() {
                if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
                    if is_papr(cmd) {
                        found = true;
                        if cmd != bin {
                            h["command"] = serde_json::json!(bin);
                        }
                    }
                }
            }
        }
    }
    if found {
        changed = "updated";
    } else {
        arr.push(serde_json::json!({
            "hooks": [ { "type": "command", "command": bin } ]
        }));
        changed = "installed";
    }

    let pretty =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize settings.json: {e}"))?;
    std::fs::write(&file, pretty + "\n").map_err(|e| format!("write settings.json: {e}"))?;
    Ok(format!("{changed} → {}", collapse(&file)))
}

// ─────────────────────────────── Codex ───────────────────────────────

/// Write a SessionStart entry into `~/.codex/hooks.json` and ensure
/// `[features].hooks = true` in `~/.codex/config.toml`.
fn install_codex(bin: &str) -> Result<String, String> {
    let dir = home().map_err(|e| e.message.clone())?.join(".codex");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir .codex: {e}"))?;
    let file = dir.join("hooks.json");

    let mut root: serde_json::Value = if file.exists() {
        let text = std::fs::read_to_string(&file).map_err(|e| format!("read hooks.json: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("hooks.json is not valid JSON: {e}"))?
    } else {
        serde_json::json!({})
    };
    let sessions = root
        .as_object_mut()
        .ok_or("hooks.json root is not an object")?
        .entry("SessionStart")
        .or_insert_with(|| serde_json::json!([]));
    let arr = sessions
        .as_array_mut()
        .ok_or("SessionStart is not an array")?;
    let is_papr = |cmd: &str| cmd == "papr" || cmd.ends_with("/papr");
    let mut found = false;
    for h in arr.iter_mut() {
        if let Some(cmd) = h.get("command").and_then(|c| c.as_str()) {
            if is_papr(cmd) {
                found = true;
                if cmd != bin {
                    h["command"] = serde_json::json!(bin);
                }
            }
        }
    }
    if !found {
        arr.push(serde_json::json!({ "type": "command", "command": bin }));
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
    Ok(format!(
        "{} → {}",
        if found { "updated" } else { "installed" },
        collapse(&file)
    ))
}

/// Ensure `[features].hooks = true` in a Codex `config.toml`'s text, returning
/// the content to write, or `None` when it is already enabled. A line-level edit
/// (no TOML dependency) that only touches the `[features]` section: it never
/// appends a duplicate section, replaces an existing `hooks = <other>` in place,
/// and ignores commented lines so a `# hooks = true` can't masquerade as set.
fn ensure_codex_hooks(existing: &str) -> Option<String> {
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

// ────────────────────────────── OpenCode ──────────────────────────────

/// Install a managed OpenCode plugin that injects the papr dashboard as ambient
/// system context at session start.
fn install_opencode(bin: &str) -> Result<String, String> {
    let dir = home()
        .map_err(|e| e.message.clone())?
        .join(".config/opencode/plugin");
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
    Ok(format!("installed → {}", collapse(&file)))
}

// ───────────────────────────── MCP Clients ─────────────────────────────

fn mcp_server_entry(bin: &str, allow_writes: bool, db_override: Option<&Path>) -> Value {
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

fn mcp_config_snippet(bin: &str, allow_writes: bool, db_override: Option<&Path>) -> Value {
    json!({
        "mcpServers": {
            "papr": mcp_server_entry(bin, allow_writes, db_override)
        }
    })
}

/// Merge a `mcpServers.papr` entry into a JSON MCP client config file,
/// preserving every other key and server. Re-running repairs a stale binary
/// path or updated args in place.
fn install_mcp_json(
    file: &Path,
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("mkdir {}: {e}", collapse(parent)))?;
    }

    let mut root: Value = if file.exists() {
        let text = std::fs::read_to_string(file)
            .map_err(|e| format!("read {}: {e}", collapse(file)))?;
        if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text)
                .map_err(|e| format!("{} is not valid JSON: {e}", collapse(file)))?
        }
    } else {
        json!({})
    };

    let Some(root_obj) = root.as_object_mut() else {
        return Err(format!("{} root is not a JSON object", collapse(file)));
    };
    let servers = root_obj
        .entry("mcpServers")
        .or_insert_with(|| json!({}));
    let Some(servers_obj) = servers.as_object_mut() else {
        return Err(format!(
            "{}: `mcpServers` is not a JSON object",
            collapse(file)
        ));
    };

    let existed = servers_obj.contains_key("papr");
    servers_obj.insert(
        "papr".to_string(),
        mcp_server_entry(bin, allow_writes, db_override),
    );

    let pretty = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("serialize {}: {e}", collapse(file)))?;
    std::fs::write(file, pretty + "\n")
        .map_err(|e| format!("write {}: {e}", collapse(file)))?;

    let status = if existed { "updated" } else { "installed" };
    Ok(format!("{status} → {}", collapse(file)))
}

fn claude_desktop_config_path() -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let h = home().map_err(|e| e.message.clone())?;
        Ok(h.join("Library/Application Support/Claude/claude_desktop_config.json"))
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var("APPDATA")
            .map(PathBuf::from)
            .or_else(|_| home().map(|h| h.join("AppData/Roaming")))
            .map_err(|_| "could not resolve APPDATA or HOME".to_string())?;
        Ok(appdata.join("Claude/claude_desktop_config.json"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                home()
                    .map(|h| h.join(".config"))
                    .unwrap_or_else(|_| PathBuf::from(".config"))
            });
        Ok(base.join("Claude/claude_desktop_config.json"))
    }
}

fn install_claude_desktop(
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    let file = claude_desktop_config_path()?;
    install_mcp_json(&file, bin, allow_writes, db_override)
}

fn install_cursor(
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    let file = home()
        .map_err(|e| e.message.clone())?
        .join(".cursor/mcp.json");
    install_mcp_json(&file, bin, allow_writes, db_override)
}

fn install_windsurf(
    bin: &str,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, String> {
    let file = home()
        .map_err(|e| e.message.clone())?
        .join(".codeium/windsurf/mcp_config.json");
    install_mcp_json(&file, bin, allow_writes, db_override)
}

fn collapse(p: &std::path::Path) -> String {
    let s = p.display().to_string();
    if let Ok(h) = std::env::var("HOME") {
        if let Some(rest) = s.strip_prefix(&h) {
            return format!("~{rest}");
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::{ensure_codex_hooks, install_mcp_json, mcp_config_snippet};
    use serde_json::{json, Value};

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
        let dir = std::env::temp_dir().join(format!(
            "papr-setup-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("mcp.json");
        std::fs::create_dir_all(&dir).unwrap();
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

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_snippet_includes_optional_db_override() {
        let snippet = mcp_config_snippet(
            "papr",
            false,
            Some(std::path::Path::new("/tmp/custom.db")),
        );
        assert_eq!(snippet["mcpServers"]["papr"]["command"], "papr");
        assert_eq!(
            snippet["mcpServers"]["papr"]["args"],
            json!(["--db", "/tmp/custom.db", "mcp", "--read-only"])
        );
    }
}
