//! `papr setup` — register SessionStart hooks (Claude Code, Codex, OpenCode)
//! and MCP stdio server entries (Claude Desktop, Cursor, Windsurf). Installs
//! are idempotent and repair a stale binary path on re-run.

use crate::{AxiError, Doc};
use papr_core::mcp_setup::{self, ClientTarget};
use serde_json::{json, Value};
use std::path::Path;

pub fn run(
    app: &str,
    print_only: bool,
    allow_writes: bool,
    db_override: Option<&Path>,
) -> Result<String, AxiError> {
    let apps = ClientTarget::parse_cli_arg(app).ok_or_else(|| {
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
        return mcp_setup::mcp_config_snippet_pretty(&bin, allow_writes, db_override)
            .map(|s| format!("{s}\n"))
            .map_err(AxiError::runtime);
    }

    let mut apps_rows: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for target in apps {
        let name = target.as_str();
        let row = match mcp_setup::install_client(target, &bin, allow_writes, db_override) {
            Ok(res) => json!({ "app": name, "status": "ok", "detail": res.detail }),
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
