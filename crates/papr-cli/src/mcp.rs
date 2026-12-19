//! `papr mcp` — Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio.
//!
//! Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout so external AI clients
//! (Claude Desktop, Cursor, Windsurf, etc.) can query and optionally manage the
//! local Papr SQLite library without a background daemon or TCP port.
//!
//! Guardrails:
//! - Stdout carries **only** valid JSON-RPC 2.0 frames (one JSON object per line).
//! - All diagnostics and refresh progress go strictly to stderr.
//! - Read-only mode omits write tools from `tools/list`, rejects write tool calls
//!   with JSON-RPC error `-32001`, and only ever opens `PRAGMA query_only = true`
//!   SQLite connections.
//! - Short-lived per-call SQLite connections with WAL + `busy_timeout = 5000`
//!   coexist cleanly with a running Papr desktop app.

use crate::{
    clamp_limit, clamp_offset, count_articles, db_err, detail_flags, http_client, models_dir,
    open_ro, open_rw, table_exists, truncate, AxiError, BATCH_TRUNCATE, LIST_LIMIT, READ_TRUNCATE,
    SEARCH_LIMIT,
};
use papr_core::db;
use papr_core::embeddings::{EmbeddingManager, EmbeddingSettings};
use papr_core::ingestion::refresh;
use papr_core::models::{AiBriefing, ArticleQuery, TriageFilter};
use papr_core::search::{self, SearchMode};
use papr_core::topics;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

const PROTOCOL_VERSION: &str = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18"];

const JSONRPC_PARSE_ERROR: i64 = -32700;
const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const JSONRPC_INVALID_PARAMS: i64 = -32602;
const JSONRPC_READ_ONLY_DENIED: i64 = -32001;
const JSONRPC_RESOURCE_NOT_FOUND: i64 = -32002;

/// Server runtime configuration for `papr mcp`.
#[derive(Clone, Debug)]
pub struct McpConfig {
    pub db_path: PathBuf,
    pub read_only: bool,
}

/// Run the MCP server on standard input/output until stdin reaches EOF.
pub async fn run_stdio(config: McpConfig) -> Result<(), String> {
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    serve_io(config, stdin, stdout).await
}

/// Core transport loop parameterized over async streams for testability.
pub async fn serve_io<R, W>(config: McpConfig, mut reader: R, mut writer: W) -> Result<(), String>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("stdin read error: {e}"))?;
        if bytes == 0 {
            break; // EOF
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(response) = handle_raw_message(&config, trimmed).await {
            let serialized = serde_json::to_string(&response)
                .map_err(|e| format!("serialize response error: {e}"))?;
            writer
                .write_all(serialized.as_bytes())
                .await
                .map_err(|e| format!("stdout write error: {e}"))?;
            writer
                .write_all(b"\n")
                .await
                .map_err(|e| format!("stdout write newline error: {e}"))?;
            writer
                .flush()
                .await
                .map_err(|e| format!("stdout flush error: {e}"))?;
        }
    }
    Ok(())
}

/// Parse and dispatch one JSON-RPC 2.0 message. Returns `None` for notifications.
async fn handle_raw_message(config: &McpConfig, raw: &str) -> Option<Value> {
    let msg: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => {
            return Some(jsonrpc_error(
                Value::Null,
                JSONRPC_PARSE_ERROR,
                format!("Invalid JSON: {e}"),
            ));
        }
    };

    let Some(obj) = msg.as_object() else {
        return Some(jsonrpc_error(
            Value::Null,
            JSONRPC_INVALID_REQUEST,
            "JSON-RPC request must be a JSON object",
        ));
    };

    let id = obj.get("id").cloned();
    let is_notification = id.is_none();

    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        if is_notification {
            return None;
        }
        return Some(jsonrpc_error(
            id.unwrap_or(Value::Null),
            JSONRPC_INVALID_REQUEST,
            "Missing or unsupported jsonrpc version (expected \"2.0\")",
        ));
    }

    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        if is_notification {
            return None;
        }
        return Some(jsonrpc_error(
            id.unwrap_or(Value::Null),
            JSONRPC_INVALID_REQUEST,
            "Missing JSON-RPC method",
        ));
    };

    let params = obj.get("params").cloned().unwrap_or(Value::Null);

    // Notifications produce no response.
    if is_notification {
        match method {
            "notifications/initialized" | "notifications/cancelled" => {}
            other => {
                eprintln!("papr mcp: ignoring notification `{other}`");
            }
        }
        return None;
    }

    let req_id = id.unwrap_or(Value::Null);
    let response = match method {
        "initialize" => handle_initialize(config, &params),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(handle_tools_list(config.read_only)),
        "tools/call" => handle_tools_call(config, &params).await,
        "resources/list" => Ok(handle_resources_list()),
        "resources/templates/list" => Ok(handle_resource_templates_list()),
        "resources/read" => handle_resources_read(config, &params),
        other => Err((
            JSONRPC_METHOD_NOT_FOUND,
            format!("Method not found: {other}"),
        )),
    };

    Some(match response {
        Ok(result) => jsonrpc_ok(req_id, result),
        Err((code, message)) => jsonrpc_error(req_id, code, message),
    })
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        },
    })
}

// ───────────────────────────── lifecycle ─────────────────────────────

fn handle_initialize(config: &McpConfig, params: &Value) -> Result<Value, (i64, String)> {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let negotiated = match requested {
        Some(v) if SUPPORTED_PROTOCOL_VERSIONS.contains(&v) => v,
        _ => PROTOCOL_VERSION,
    };

    let mode_note = if config.read_only {
        "Running in read-only mode: read tools and resources are enabled; write tools are disabled."
    } else {
        "Running with writes enabled: read tools, resources, and write tools (mark_articles, create_highlight, attach_tag, refresh_feeds) are available."
    };

    Ok(json!({
        "protocolVersion": negotiated,
        "capabilities": {
            "tools": {
                "listChanged": false
            },
            "resources": {
                "subscribe": false,
                "listChanged": false
            }
        },
        "serverInfo": {
            "name": "papr",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": format!(
            "Papr local RSS & reading library MCP server. {mode_note} Long article bodies are truncated by default; pass full=true to read_article for complete text."
        )
    }))
}

// ───────────────────────────── tool catalog ─────────────────────────────

const WRITE_TOOLS: &[&str] = &[
    "mark_articles",
    "create_highlight",
    "attach_tag",
    "refresh_feeds",
];

fn is_write_tool(name: &str) -> bool {
    WRITE_TOOLS.contains(&name)
}

fn handle_tools_list(read_only: bool) -> Value {
    let mut tools = vec![
        tool_def(
            "list_feeds",
            "List all subscribed RSS feeds grouped by folder, including per-feed unread counts.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "list_articles",
            "List articles from the local Papr library. Defaults to unread articles; filter by feed, folder, tag, topic, starred, read_later, or triage slice.",
            json!({
                "type": "object",
                "properties": {
                    "feed_id": { "type": "integer", "description": "Filter by feed ID." },
                    "folder_id": { "type": "integer", "description": "Filter by folder ID." },
                    "tag_id": { "type": "integer", "description": "Filter by tag ID." },
                    "topic_id": { "type": "integer", "description": "Filter by followed topic ID." },
                    "starred": { "type": "boolean", "description": "Only return starred articles." },
                    "read_later": { "type": "boolean", "description": "Only return read-later articles." },
                    "include_read": { "type": "boolean", "description": "Include already-read articles (default false)." },
                    "triage": {
                        "type": "string",
                        "enum": ["all", "pick", "untriaged", "low"],
                        "description": "AI triage slice (default 'all')."
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum number of articles to return (default 30)." },
                    "offset": { "type": "integer", "minimum": 0, "description": "Pagination offset (default 0)." }
                },
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "read_article",
            "Read one or more articles as plain text with metadata and tags. Long bodies are truncated by default; pass full=true for complete text.",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "Single article ID to read." },
                    "ids": {
                        "type": "array",
                        "items": { "type": "integer" },
                        "minItems": 1,
                        "description": "Multiple article IDs to read in a batch."
                    },
                    "full": { "type": "boolean", "description": "Return the complete untruncated article body (default false)." }
                },
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "search_articles",
            "Search across all articles using hybrid (FTS5 + CJK trigram + semantic vectors), exact keyword, or semantic-only retrieval.",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "minLength": 1, "description": "Search query string." },
                    "mode": {
                        "type": "string",
                        "enum": ["hybrid", "exact", "semantic"],
                        "description": "Retrieval mode (default 'hybrid')."
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum matches to return (default 20)." }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "related_articles",
            "Find related articles in the local library using cached article embeddings.",
            json!({
                "type": "object",
                "properties": {
                    "article_id": { "type": "integer", "description": "Source article ID." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Maximum related articles to return (default 5)." }
                },
                "required": ["article_id"],
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "list_topics",
            "List followed topic swimlanes with article counts, unread counts, milestones, and seed tags.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "get_topic_health",
            "Inspect a topic swimlane's match distribution and top contributing tags over recent days.",
            json!({
                "type": "object",
                "properties": {
                    "topic_id": { "type": "integer", "description": "Topic ID." },
                    "days": { "type": "integer", "minimum": 1, "maximum": 365, "description": "Lookback window in days (default 30)." }
                },
                "required": ["topic_id"],
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "get_topic_timeline",
            "Get a topic swimlane's matched articles grouped by day, including pinned milestones.",
            json!({
                "type": "object",
                "properties": {
                    "topic_id": { "type": "integer", "description": "Topic ID." },
                    "days": { "type": "integer", "minimum": 1, "maximum": 365, "description": "Lookback window in days (default 14)." }
                },
                "required": ["topic_id"],
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "list_briefings",
            "List saved AI daily/periodic briefings with metadata and a short preview.",
            json!({
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum briefings to return (default 20)." }
                },
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "get_briefing",
            "Read a saved AI briefing by ID (or the latest briefing when id is omitted).",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "Briefing ID (omit to fetch the most recent briefing)." },
                    "full": { "type": "boolean", "description": "Return the full briefing content without truncation (default true)." }
                },
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "list_highlights",
            "List saved article highlights and notes, optionally filtered to a single article.",
            json!({
                "type": "object",
                "properties": {
                    "article_id": { "type": "integer", "description": "Optional article ID to filter highlights." }
                },
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "list_tags",
            "List all tags in the library with their article counts.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
            false,
        ),
        tool_def(
            "get_stats",
            "Get overview counts for the local Papr library (unread, starred, read_later, feeds, articles).",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
            false,
        ),
    ];

    if !read_only {
        tools.extend([
            tool_def(
                "mark_articles",
                "Change state on one or more articles: read, unread, star, unstar, later, or unlater (idempotent).",
                json!({
                    "type": "object",
                    "properties": {
                        "state": {
                            "type": "string",
                            "enum": ["read", "unread", "star", "unstar", "later", "unlater"],
                            "description": "State transition to apply."
                        },
                        "ids": {
                            "type": "array",
                            "items": { "type": "integer" },
                            "minItems": 1,
                            "description": "Article IDs to update."
                        }
                    },
                    "required": ["state", "ids"],
                    "additionalProperties": false
                }),
                false,
                true,
            ),
            tool_def(
                "create_highlight",
                "Create a highlight (quote + optional note and color) on an article.",
                json!({
                    "type": "object",
                    "properties": {
                        "article_id": { "type": "integer", "description": "Target article ID." },
                        "quote": { "type": "string", "minLength": 1, "description": "Quoted text to highlight." },
                        "note": { "type": "string", "description": "Optional annotation note." },
                        "color": {
                            "type": "string",
                            "enum": ["yellow", "green", "blue", "pink"],
                            "description": "Highlight color (default 'yellow')."
                        }
                    },
                    "required": ["article_id", "quote"],
                    "additionalProperties": false
                }),
                false,
                false,
            ),
            tool_def(
                "attach_tag",
                "Attach (or detach) a tag on an article. Provide tag_id, or provide tag_name to find or create the tag by name.",
                json!({
                    "type": "object",
                    "properties": {
                        "article_id": { "type": "integer", "description": "Target article ID." },
                        "tag_id": { "type": "integer", "description": "Existing tag ID." },
                        "tag_name": { "type": "string", "minLength": 1, "description": "Tag name (looked up or created if tag_id is omitted)." },
                        "detach": { "type": "boolean", "description": "Set true to detach the tag instead of attaching (default false)." }
                    },
                    "required": ["article_id"],
                    "additionalProperties": false
                }),
                false,
                true,
            ),
            tool_def(
                "refresh_feeds",
                "Fetch new articles over the network for all feeds, a single feed, or a folder.",
                json!({
                    "type": "object",
                    "properties": {
                        "feed_id": { "type": "integer", "description": "Only refresh this feed ID." },
                        "folder_id": { "type": "integer", "description": "Only refresh feeds in this folder ID." }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
            ),
        ]);
    }

    json!({ "tools": tools })
}

fn tool_def(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only_hint: bool,
    idempotent_hint: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "readOnlyHint": read_only_hint,
            "destructiveHint": false,
            "idempotentHint": idempotent_hint,
            "openWorldHint": name == "refresh_feeds"
        }
    })
}

// ───────────────────────────── tool dispatch ─────────────────────────────

async fn handle_tools_call(config: &McpConfig, params: &Value) -> Result<Value, (i64, String)> {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Missing required string parameter `name`".into(),
        ));
    };

    let args = match params.get("arguments") {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "`arguments` must be a JSON object".into(),
            ));
        }
    };

    if is_write_tool(name) && config.read_only {
        return Err((
            JSONRPC_READ_ONLY_DENIED,
            format!(
                "Tool `{name}` is disabled in read-only mode. Restart `papr mcp` with `--allow-writes` to permit database mutations."
            ),
        ));
    }

    let path = &config.db_path;
    let outcome = match name {
        "list_feeds" => tool_list_feeds(path),
        "list_articles" => tool_list_articles(path, &args),
        "read_article" => tool_read_article(path, &args),
        "search_articles" => tool_search_articles(path, &args).await,
        "related_articles" => tool_related_articles(path, &args),
        "list_topics" => tool_list_topics(path),
        "get_topic_health" => tool_get_topic_health(path, &args),
        "get_topic_timeline" => tool_get_topic_timeline(path, &args),
        "list_briefings" => tool_list_briefings(path, &args),
        "get_briefing" => tool_get_briefing(path, &args),
        "list_highlights" => tool_list_highlights(path, &args),
        "list_tags" => tool_list_tags(path),
        "get_stats" => tool_get_stats(path),
        "mark_articles" => tool_mark_articles(path, &args),
        "create_highlight" => tool_create_highlight(path, &args),
        "attach_tag" => tool_attach_tag(path, &args),
        "refresh_feeds" => tool_refresh_feeds(path, &args).await,
        other => {
            return Err((JSONRPC_INVALID_PARAMS, format!("Unknown tool: `{other}`")));
        }
    };

    match outcome {
        Ok(payload) => Ok(tool_ok(payload)),
        Err(ToolErr::InvalidParams(msg)) => Err((JSONRPC_INVALID_PARAMS, msg)),
        Err(ToolErr::Runtime(msg)) => Ok(tool_err(msg)),
    }
}

enum ToolErr {
    InvalidParams(String),
    Runtime(String),
}

impl From<AxiError> for ToolErr {
    fn from(e: AxiError) -> Self {
        if e.help.is_empty() {
            Self::Runtime(e.message)
        } else {
            Self::Runtime(format!("{} ({})", e.message, e.help.join("; ")))
        }
    }
}

fn tool_ok(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
    json!({
        "content": [
            {
                "type": "text",
                "text": text
            }
        ],
        "isError": false
    })
}

fn tool_err(message: impl Into<String>) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": message.into()
            }
        ],
        "isError": true
    })
}

// ───────────────────────────── read tools ─────────────────────────────

fn tool_list_feeds(path: &Path) -> Result<Value, ToolErr> {
    let conn = open_ro(path)?;
    let feeds = db::list_feeds(&conn).map_err(db_err)?;
    let folders = db::list_folders(&conn).map_err(db_err)?;
    let total_unread: i64 = feeds.iter().map(|f| f.unread_count).sum();

    let mut by_folder = serde_json::Map::new();
    for folder in &folders {
        let group: Vec<Value> = feeds
            .iter()
            .filter(|f| f.folder_id == Some(folder.id))
            .map(feed_json)
            .collect();
        if !group.is_empty() {
            by_folder.insert(folder.name.clone(), Value::Array(group));
        }
    }
    let loose: Vec<Value> = feeds
        .iter()
        .filter(|f| {
            f.folder_id
                .and_then(|fid| folders.iter().find(|fl| fl.id == fid))
                .is_none()
        })
        .map(feed_json)
        .collect();
    if !loose.is_empty() {
        by_folder.insert("(no folder)".to_string(), Value::Array(loose));
    }

    Ok(json!({
        "feed_count": feeds.len(),
        "total_unread": total_unread,
        "by_folder": Value::Object(by_folder),
    }))
}

fn feed_json(f: &papr_core::models::Feed) -> Value {
    json!({
        "id": f.id,
        "title": f.title,
        "feed_url": f.feed_url,
        "site_url": f.site_url,
        "folder_id": f.folder_id,
        "unread_count": f.unread_count,
        "source_type": f.source_type,
        "fetch_error": f.fetch_error,
    })
}

fn tool_list_articles(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let feed_id = opt_i64(args, "feed_id")?;
    let folder_id = opt_i64(args, "folder_id")?;
    let tag_id = opt_i64(args, "tag_id")?;
    let topic_id = opt_i64(args, "topic_id")?;
    let starred = opt_bool(args, "starred")?.unwrap_or(false);
    let read_later = opt_bool(args, "read_later")?.unwrap_or(false);
    let include_read = opt_bool(args, "include_read")?.unwrap_or(false);
    let triage_str = opt_str(args, "triage")?.unwrap_or("all");
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(LIST_LIMIT)).min(200);
    let offset = clamp_offset(opt_i64(args, "offset")?.unwrap_or(0));

    let active_filters: Vec<&str> = [
        ("feed_id", feed_id.is_some()),
        ("folder_id", folder_id.is_some()),
        ("tag_id", tag_id.is_some()),
        ("topic_id", topic_id.is_some()),
        ("starred", starred),
        ("read_later", read_later),
    ]
    .into_iter()
    .filter(|(_, on)| *on)
    .map(|(n, _)| n)
    .collect();
    if active_filters.len() > 1 {
        return Err(ToolErr::InvalidParams(format!(
            "Combine at most one filter among feed_id, folder_id, tag_id, topic_id, starred, read_later (got: {})",
            active_filters.join(", ")
        )));
    }

    let triage_filter = match triage_str {
        "all" => TriageFilter::All,
        "pick" => TriageFilter::Pick,
        "untriaged" => TriageFilter::Untriaged,
        "low" => TriageFilter::Low,
        other => {
            return Err(ToolErr::InvalidParams(format!(
                "Invalid triage value `{other}` (expected all|pick|untriaged|low)"
            )));
        }
    };

    let (query, unread_only) = if let Some(id) = feed_id {
        (ArticleQuery::Feed(id), !include_read)
    } else if let Some(id) = folder_id {
        (ArticleQuery::Folder(id), !include_read)
    } else if let Some(id) = tag_id {
        (ArticleQuery::Tag(id), !include_read)
    } else if let Some(id) = topic_id {
        (ArticleQuery::Topic(id), !include_read)
    } else if starred {
        (ArticleQuery::Starred, false)
    } else if read_later {
        (ArticleQuery::ReadLater, false)
    } else if include_read {
        (ArticleQuery::All, false)
    } else {
        (ArticleQuery::Unread, true)
    };

    let conn = open_ro(path)?;
    let has_triage = table_exists(&conn, "article_triage");
    if !has_triage && triage_filter != TriageFilter::All {
        return Err(ToolErr::Runtime(
            "Database has not been migrated for AI triage (no article_triage table)".into(),
        ));
    }

    let (rows, total) = if has_triage {
        let rows = db::list_articles_with_triage(
            &conn,
            &query,
            unread_only,
            None,
            false,
            limit,
            offset,
            triage_filter,
        )
        .map_err(db_err)?;
        let total = db::count_articles_with_triage(&conn, &query, unread_only, triage_filter)
            .map_err(db_err)?;
        (rows, total)
    } else {
        let rows = db::list_articles(&conn, &query, unread_only, None, false, limit, offset)
            .map_err(db_err)?;
        let total = count_articles(&conn, &query, unread_only).map_err(db_err)?;
        (rows, total)
    };

    let articles: Vec<Value> = rows
        .iter()
        .map(|a| {
            json!({
                "id": a.id,
                "feed_id": a.feed_id,
                "feed": a.feed_title,
                "title": a.title,
                "author": a.author,
                "url": a.url,
                "published_at": a.published_at,
                "is_read": a.is_read,
                "is_starred": a.is_starred,
                "read_later": a.read_later,
                "snippet": a.snippet,
            })
        })
        .collect();

    Ok(json!({
        "returned": articles.len(),
        "total": total,
        "offset": offset,
        "limit": limit,
        "articles": articles,
    }))
}

fn tool_read_article(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let single_id = opt_i64(args, "id")?;
    let multi_ids = opt_i64_array(args, "ids")?;
    let full = opt_bool(args, "full")?.unwrap_or(false);

    let mut ids = Vec::new();
    if let Some(id) = single_id {
        ids.push(id);
    }
    if let Some(list) = multi_ids {
        for id in list {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() {
        return Err(ToolErr::InvalidParams(
            "Provide `id` (integer) or `ids` (non-empty array of integers)".into(),
        ));
    }

    let conn = open_ro(path)?;
    let budget = if ids.len() > 1 {
        BATCH_TRUNCATE
    } else {
        READ_TRUNCATE
    };

    let mut articles = Vec::with_capacity(ids.len());
    for id in ids {
        let detail = match db::get_article(&conn, id) {
            Ok(d) => d,
            Err(_) => {
                articles.push(json!({ "id": id, "error": "not found" }));
                continue;
            }
        };
        let (_title, text) = db::article_text(&conn, id).map_err(db_err)?;
        let (shown, total_chars, truncated) =
            truncate(&text, if full { usize::MAX } else { budget });
        let tags: Vec<String> = detail.tags.iter().map(|t| t.name.clone()).collect();
        articles.push(json!({
            "id": detail.id,
            "feed_id": detail.feed_id,
            "feed": detail.feed_title,
            "title": detail.title,
            "author": detail.author,
            "url": detail.url,
            "published_at": detail.published_at,
            "state": detail_flags(&detail),
            "tags": tags,
            "ai_summary": detail.ai_summary,
            "truncated": truncated,
            "total_chars": total_chars,
            "text": shown,
        }));
    }

    if articles.len() == 1 {
        Ok(articles.into_iter().next().unwrap())
    } else {
        Ok(json!({
            "count": articles.len(),
            "articles": articles,
        }))
    }
}

async fn tool_search_articles(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let query = req_str(args, "query")?;
    if query.trim().is_empty() {
        return Err(ToolErr::InvalidParams("`query` must not be empty".into()));
    }
    let mode_str = opt_str(args, "mode")?.unwrap_or("hybrid");
    let mode = match mode_str {
        "hybrid" => SearchMode::Hybrid,
        "exact" => SearchMode::Exact,
        "semantic" => SearchMode::Semantic,
        other => {
            return Err(ToolErr::InvalidParams(format!(
                "Invalid mode `{other}` (expected hybrid|exact|semantic)"
            )));
        }
    };
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(SEARCH_LIMIT)).min(100) as usize;

    let conn = open_ro(path)?;
    let settings = EmbeddingSettings::from_conn(&conn);
    let want_vector = mode != SearchMode::Exact && table_exists(&conn, "article_embeddings");
    let query_vec = if want_vector {
        let manager = EmbeddingManager::new(models_dir(), http_client()?);
        manager.embed_query(&settings, query).await
    } else {
        None
    };

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| ToolErr::Runtime(format!("db: {e}")))?;
    let lexical = if mode != SearchMode::Semantic {
        search::lexical_search_ranked(&tx, query, limit * 2).map_err(db_err)?
    } else {
        Vec::new()
    };
    let vector_ranks = match query_vec {
        Some(qv) => {
            let min_sim = if mode == SearchMode::Semantic {
                search::SEMANTIC_VECTOR_MIN_SIMILARITY
            } else {
                search::HYBRID_VECTOR_MIN_SIMILARITY
            };
            search::vector_ranks_from_index(&tx, &settings.model_id(), &qv, limit * 2, min_sim)
                .map_err(db_err)?
        }
        None => Vec::new(),
    };
    let exact = if mode != SearchMode::Semantic {
        db::exact_title_article_ids(&tx, query).map_err(db_err)?
    } else {
        std::collections::HashSet::new()
    };
    let hits = search::build_hits(
        &tx,
        &lexical,
        &vector_ranks,
        &exact,
        mode != SearchMode::Semantic,
        limit,
    )
    .map_err(db_err)?;

    let matches: Vec<Value> = hits
        .iter()
        .map(|h| {
            json!({
                "id": h.article.id,
                "feed_id": h.article.feed_id,
                "feed": h.article.feed_title,
                "title": h.article.title,
                "url": h.article.url,
                "published_at": h.article.published_at,
                "is_read": h.article.is_read,
                "snippet": h.article.snippet,
                "match_source": h.match_source,
                "similarity_pct": h.similarity_pct,
            })
        })
        .collect();

    Ok(json!({
        "query": query,
        "mode": mode_str,
        "count": matches.len(),
        "matches": matches,
    }))
}

fn tool_related_articles(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(5)).min(50) as usize;
    let conn = open_ro(path)?;
    let settings = EmbeddingSettings::from_conn(&conn);
    let related = if settings.engine == "disabled" || !table_exists(&conn, "article_embeddings") {
        Vec::new()
    } else {
        search::related_articles(&conn, &settings.model_id(), article_id, limit).map_err(db_err)?
    };
    let rows: Vec<Value> = related
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "feed": r.feed_title,
                "title": r.title,
                "similarity_pct": r.similarity_pct,
                "is_read": r.is_read,
            })
        })
        .collect();

    Ok(json!({
        "article_id": article_id,
        "count": rows.len(),
        "related": rows,
    }))
}

fn tool_list_topics(path: &Path) -> Result<Value, ToolErr> {
    let conn = open_ro(path)?;
    if !table_exists(&conn, "topics") {
        return Ok(json!({ "count": 0, "topics": [] }));
    }
    let list = db::list_topics(&conn).map_err(db_err)?;
    let rows: Vec<Value> = list
        .iter()
        .map(|t| {
            json!({
                "id": t.id,
                "name": t.name,
                "description": t.description,
                "article_count": t.article_count,
                "unread_count": t.unread_count,
                "milestone_count": t.milestone_count,
                "seed_tags": t.seed_tags,
                "muted_tags": t.muted_tags,
                "pinned": t.pinned,
            })
        })
        .collect();

    Ok(json!({
        "count": rows.len(),
        "topics": rows,
    }))
}

fn tool_get_topic_health(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let topic_id = req_i64(args, "topic_id")?;
    let days = opt_i64(args, "days")?.unwrap_or(30).clamp(1, 365);
    let conn = open_ro(path)?;
    let report = topics::compute_health(&conn, topic_id, days).map_err(db_err)?;
    let top_tags: Vec<Value> = report
        .top_tags
        .iter()
        .map(|t| {
            json!({
                "tag": t.tag_norm,
                "hit_count": t.hit_count,
                "vector_only_count": t.vector_only_count,
                "avg_score": (t.avg_score * 100.0).round() / 100.0,
                "role": t.role,
            })
        })
        .collect();

    Ok(json!({
        "topic_id": report.topic_id,
        "days": days,
        "total_matches": report.total_matches,
        "tag_matches": report.tag_matches,
        "vector_only_matches": report.vector_only_matches,
        "milestone_count": report.milestone_count,
        "top_tags": top_tags,
    }))
}

fn tool_get_topic_timeline(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let topic_id = req_i64(args, "topic_id")?;
    let days = opt_i64(args, "days")?.unwrap_or(14).clamp(1, 365);
    let conn = open_ro(path)?;
    let timeline = topics::timeline(&conn, topic_id, days).map_err(db_err)?;
    let grouped: Vec<Value> = timeline
        .iter()
        .map(|day| {
            let items: Vec<Value> = day
                .items
                .iter()
                .map(|i| {
                    json!({
                        "article_id": i.article.id,
                        "title": i.article.title,
                        "feed": i.article.feed_title,
                        "score": (i.match_score * 100.0).round() / 100.0,
                        "source": i.match_source,
                        "milestone": i.milestone.as_ref().map(|m| m.note.clone()),
                    })
                })
                .collect();
            json!({
                "date": day.date,
                "articles": items,
            })
        })
        .collect();

    Ok(json!({
        "topic_id": topic_id,
        "days": days,
        "timeline": grouped,
    }))
}

fn tool_list_briefings(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(20)).min(100);
    let conn = open_ro(path)?;
    if !table_exists(&conn, "ai_briefings") {
        return Ok(json!({ "count": 0, "briefings": [] }));
    }
    let briefings = db::list_ai_briefings(&conn, limit).map_err(db_err)?;
    let rows: Vec<Value> = briefings
        .iter()
        .map(|b| {
            let (preview, total_chars, truncated) = truncate(&b.content, 300);
            json!({
                "id": b.id,
                "title": b.title,
                "scope_label": b.scope_label,
                "days": b.days,
                "article_count": b.article_count,
                "created_at": b.created_at,
                "preview": preview,
                "truncated": truncated,
                "total_chars": total_chars,
            })
        })
        .collect();

    Ok(json!({
        "count": rows.len(),
        "briefings": rows,
    }))
}

fn tool_get_briefing(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let id = opt_i64(args, "id")?;
    let full = opt_bool(args, "full")?.unwrap_or(true);
    let conn = open_ro(path)?;
    if !table_exists(&conn, "ai_briefings") {
        return Err(ToolErr::Runtime("No briefings table in this database".into()));
    }
    let found = match id {
        Some(target) => conn
            .query_row(
                "SELECT id, title, scope_label, days, article_count, content, created_at
                 FROM ai_briefings WHERE id = ?1",
                params![target],
                |r| {
                    Ok(AiBriefing {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        scope_label: r.get(2)?,
                        days: r.get(3)?,
                        article_count: r.get(4)?,
                        content: r.get(5)?,
                        created_at: r.get(6)?,
                    })
                },
            )
            .optional()
            .map_err(|e| ToolErr::Runtime(format!("db: {e}")))?,
        None => db::list_ai_briefings(&conn, 1)
            .map_err(db_err)?
            .into_iter()
            .next(),
    };
    let Some(b) = found else {
        return Err(ToolErr::Runtime(match id {
            Some(target) => format!("Briefing #{target} not found"),
            None => "No saved briefings found".into(),
        }));
    };
    let (content, total_chars, truncated) =
        truncate(&b.content, if full { usize::MAX } else { READ_TRUNCATE });

    Ok(json!({
        "id": b.id,
        "title": b.title,
        "scope_label": b.scope_label,
        "days": b.days,
        "article_count": b.article_count,
        "created_at": b.created_at,
        "truncated": truncated,
        "total_chars": total_chars,
        "content": content,
    }))
}

fn tool_list_highlights(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let article_id = opt_i64(args, "article_id")?;
    let conn = open_ro(path)?;
    let items: Vec<papr_core::models::Highlight> = match article_id {
        Some(id) => db::list_highlights(&conn, id).map_err(db_err)?,
        None => db::list_all_highlights(&conn)
            .map_err(db_err)?
            .into_iter()
            .map(|h| h.highlight)
            .collect(),
    };
    let rows: Vec<Value> = items
        .iter()
        .map(|h| {
            json!({
                "id": h.id,
                "article_id": h.article_id,
                "quote": h.quote,
                "note": h.note,
                "color": h.color,
                "created_at": h.created_at,
            })
        })
        .collect();

    Ok(json!({
        "count": rows.len(),
        "highlights": rows,
    }))
}

fn tool_list_tags(path: &Path) -> Result<Value, ToolErr> {
    let conn = open_ro(path)?;
    let tags = db::list_tags(&conn).map_err(db_err)?;
    let rows: Vec<Value> = tags
        .iter()
        .map(|t| {
            json!({
                "id": t.id,
                "name": t.name,
                "color": t.color,
                "article_count": t.article_count,
            })
        })
        .collect();

    Ok(json!({
        "count": rows.len(),
        "tags": rows,
    }))
}

fn tool_get_stats(path: &Path) -> Result<Value, ToolErr> {
    let conn = open_ro(path)?;
    let feeds = db::list_feeds(&conn).map_err(db_err)?;
    let unread: i64 = feeds.iter().map(|f| f.unread_count).sum();
    let starred = count_articles(&conn, &ArticleQuery::Starred, false).map_err(db_err)?;
    let read_later = count_articles(&conn, &ArticleQuery::ReadLater, false).map_err(db_err)?;
    let total_articles = count_articles(&conn, &ArticleQuery::All, false).map_err(db_err)?;
    let highlights_count = db::list_all_highlights(&conn)
        .map(|h| h.len())
        .unwrap_or(0);
    let briefings_count: i64 = if table_exists(&conn, "ai_briefings") {
        conn.query_row("SELECT COUNT(*) FROM ai_briefings", [], |r| r.get(0))
            .unwrap_or(0)
    } else {
        0
    };

    Ok(json!({
        "feeds": feeds.len(),
        "total_articles": total_articles,
        "unread": unread,
        "starred": starred,
        "read_later": read_later,
        "highlights": highlights_count,
        "briefings": briefings_count,
    }))
}

// ───────────────────────────── write tools ─────────────────────────────

fn tool_mark_articles(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let state = req_str(args, "state")?;
    if !matches!(
        state,
        "read" | "unread" | "star" | "unstar" | "later" | "unlater"
    ) {
        return Err(ToolErr::InvalidParams(format!(
            "Invalid state `{state}` (expected read|unread|star|unstar|later|unlater)"
        )));
    }
    let ids = opt_i64_array(args, "ids")?.ok_or_else(|| {
        ToolErr::InvalidParams("Missing required array parameter `ids`".into())
    })?;
    if ids.is_empty() {
        return Err(ToolErr::InvalidParams("`ids` must not be empty".into()));
    }

    let conn = open_rw(path)?;
    let mut results = Vec::with_capacity(ids.len());
    for id in ids {
        let current = match db::get_article(&conn, id) {
            Ok(d) => d,
            Err(_) => {
                results.push(json!({ "id": id, "status": "not_found" }));
                continue;
            }
        };
        let (already, res) = match state {
            "read" => (current.is_read, db::set_read(&conn, id, true)),
            "unread" => (!current.is_read, db::set_read(&conn, id, false)),
            "star" => (current.is_starred, db::set_starred(&conn, id, true)),
            "unstar" => (!current.is_starred, db::set_starred(&conn, id, false)),
            "later" => (current.read_later, db::set_read_later(&conn, id, true)),
            "unlater" => (!current.read_later, db::set_read_later(&conn, id, false)),
            _ => unreachable!(),
        };
        res.map_err(db_err)?;
        results.push(json!({
            "id": id,
            "status": if already { "unchanged" } else { state },
        }));
    }

    Ok(json!({
        "state": state,
        "results": results,
    }))
}

fn tool_create_highlight(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let quote = req_str(args, "quote")?;
    if quote.trim().is_empty() {
        return Err(ToolErr::InvalidParams("`quote` must not be empty".into()));
    }
    let note = opt_str(args, "note")?.unwrap_or("");
    let color = opt_str(args, "color")?.unwrap_or("yellow");
    if !matches!(color, "yellow" | "green" | "blue" | "pink") {
        return Err(ToolErr::InvalidParams(format!(
            "Invalid color `{color}` (expected yellow|green|blue|pink)"
        )));
    }

    let conn = open_rw(path)?;
    // Verify the target article exists so we return a clear error rather than a FK violation.
    if db::get_article(&conn, article_id).is_err() {
        return Err(ToolErr::Runtime(format!("Article #{article_id} not found")));
    }
    let new_h = db::NewHighlight {
        article_id,
        quote,
        prefix: "",
        suffix: "",
        text_offset: 0,
        color,
        note,
    };
    let id = db::insert_highlight(&conn, &new_h).map_err(db_err)?;
    Ok(json!({
        "id": id,
        "article_id": article_id,
        "quote": quote,
        "note": note,
        "color": color,
    }))
}

fn tool_attach_tag(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let tag_id = opt_i64(args, "tag_id")?;
    let tag_name = opt_str(args, "tag_name")?;
    let detach = opt_bool(args, "detach")?.unwrap_or(false);

    if tag_id.is_none() && tag_name.is_none() {
        return Err(ToolErr::InvalidParams(
            "Provide either `tag_id` or `tag_name`".into(),
        ));
    }

    let conn = open_rw(path)?;
    if db::get_article(&conn, article_id).is_err() {
        return Err(ToolErr::Runtime(format!("Article #{article_id} not found")));
    }

    let resolved_tag_id = match (tag_id, tag_name) {
        (Some(id), _) => id,
        (None, Some(name)) => {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(ToolErr::InvalidParams("`tag_name` must not be empty".into()));
            }
            let existing = db::list_tags(&conn)
                .map_err(db_err)?
                .into_iter()
                .find(|t| t.name.eq_ignore_ascii_case(trimmed));
            match existing {
                Some(t) => t.id,
                None if detach => {
                    return Err(ToolErr::Runtime(format!("Tag `{trimmed}` not found")));
                }
                None => db::create_tag(&conn, trimmed).map_err(db_err)?,
            }
        }
        (None, None) => unreachable!(),
    };

    db::set_article_tag(&conn, article_id, resolved_tag_id, !detach).map_err(db_err)?;
    Ok(json!({
        "article_id": article_id,
        "tag_id": resolved_tag_id,
        "attached": !detach,
    }))
}

async fn tool_refresh_feeds(path: &Path, args: &Value) -> Result<Value, ToolErr> {
    let feed_id = opt_i64(args, "feed_id")?;
    let folder_id = opt_i64(args, "folder_id")?;
    if feed_id.is_some() && folder_id.is_some() {
        return Err(ToolErr::InvalidParams(
            "Pass at most one of `feed_id` or `folder_id`".into(),
        ));
    }

    crate::ensure_db(path)?;
    let pool = db::DbPool::open(path).map_err(db_err)?;
    let client = http_client()?;
    let (scope, label) = match (feed_id, folder_id) {
        (Some(id), _) => (refresh::RefreshScope::Feed(id), format!("feed {id}")),
        (_, Some(id)) => (refresh::RefreshScope::Folder(id), format!("folder {id}")),
        _ => (refresh::RefreshScope::All, "all".to_string()),
    };

    let summary = refresh::refresh_core(&pool, &client, None, scope, |event| {
        use papr_core::models::RefreshProgress::*;
        match event {
            Started { total } => eprintln!("papr mcp: refreshing {total} feed(s)..."),
            FeedDone {
                feed_id,
                new_articles,
                error,
            } => {
                if let Some(e) = error {
                    eprintln!("papr mcp: feed {feed_id} error: {e}");
                } else if new_articles > 0 {
                    eprintln!("papr mcp: feed {feed_id}: {new_articles} new");
                }
            }
            Finished { new_articles } => {
                eprintln!("papr mcp: refresh done ({new_articles} new)");
            }
        }
    })
    .await
    .map_err(db_err)?;

    Ok(json!({
        "scope": label,
        "new_articles": summary.new_articles,
    }))
}

// ───────────────────────────── resources ─────────────────────────────

fn handle_resources_list() -> Value {
    json!({
        "resources": [
            {
                "uri": "papr://overview",
                "name": "Library Overview",
                "description": "Unread/starred/read-later counts and recent unread articles.",
                "mimeType": "application/json"
            },
            {
                "uri": "papr://feeds",
                "name": "Subscribed Feeds",
                "description": "All subscribed RSS feeds grouped by folder with unread counts.",
                "mimeType": "application/json"
            },
            {
                "uri": "papr://topics",
                "name": "Followed Topics",
                "description": "Followed topic swimlanes with match and unread counts.",
                "mimeType": "application/json"
            },
            {
                "uri": "papr://briefings/latest",
                "name": "Latest AI Briefing",
                "description": "Most recent saved AI daily/periodic briefing.",
                "mimeType": "application/json"
            },
            {
                "uri": "papr://highlights",
                "name": "Highlights",
                "description": "All saved article highlights and notes.",
                "mimeType": "application/json"
            }
        ]
    })
}

fn handle_resource_templates_list() -> Value {
    json!({
        "resourceTemplates": [
            {
                "uriTemplate": "papr://article/{id}",
                "name": "Article by ID",
                "description": "Plain-text article content and metadata for a specific article ID.",
                "mimeType": "application/json"
            },
            {
                "uriTemplate": "papr://briefing/{id}",
                "name": "AI Briefing by ID",
                "description": "Saved AI briefing content and metadata for a specific briefing ID.",
                "mimeType": "application/json"
            },
            {
                "uriTemplate": "papr://feed/{id}",
                "name": "Feed Unread Articles",
                "description": "Recent unread articles for a specific feed ID.",
                "mimeType": "application/json"
            }
        ]
    })
}

fn handle_resources_read(config: &McpConfig, params: &Value) -> Result<Value, (i64, String)> {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Missing required string parameter `uri`".into(),
        ));
    };

    let path = &config.db_path;
    let payload: Result<Value, ToolErr> = match uri {
        "papr://overview" => resource_overview(path),
        "papr://feeds" => tool_list_feeds(path),
        "papr://topics" => tool_list_topics(path),
        "papr://briefings/latest" => tool_get_briefing(path, &json!({ "full": true })),
        "papr://highlights" => tool_list_highlights(path, &json!({})),
        _ if uri.starts_with("papr://article/") => {
            let id = parse_uri_id(uri, "papr://article/")?;
            tool_read_article(path, &json!({ "id": id, "full": false }))
        }
        _ if uri.starts_with("papr://briefing/") => {
            let id = parse_uri_id(uri, "papr://briefing/")?;
            tool_get_briefing(path, &json!({ "id": id, "full": true }))
        }
        _ if uri.starts_with("papr://feed/") => {
            let id = parse_uri_id(uri, "papr://feed/")?;
            tool_list_articles(path, &json!({ "feed_id": id, "limit": 30 }))
        }
        _ => {
            return Err((
                JSONRPC_RESOURCE_NOT_FOUND,
                format!("Resource not found: {uri}"),
            ));
        }
    };

    match payload {
        Ok(val) => {
            let text = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
            Ok(json!({
                "contents": [
                    {
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": text
                    }
                ]
            }))
        }
        Err(ToolErr::InvalidParams(msg)) => Err((JSONRPC_INVALID_PARAMS, msg)),
        Err(ToolErr::Runtime(msg)) => Err((JSONRPC_RESOURCE_NOT_FOUND, msg)),
    }
}

fn resource_overview(path: &Path) -> Result<Value, ToolErr> {
    let stats = tool_get_stats(path)?;
    let recent = tool_list_articles(path, &json!({ "limit": 10 }))?;
    Ok(json!({
        "stats": stats,
        "recent_unread": recent.get("articles").cloned().unwrap_or_else(|| json!([])),
    }))
}

fn parse_uri_id(uri: &str, prefix: &str) -> Result<i64, (i64, String)> {
    uri.strip_prefix(prefix)
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| (JSONRPC_INVALID_PARAMS, format!("Invalid resource URI: {uri}")))
}

// ───────────────────────────── parameter helpers ─────────────────────────────

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, ToolErr> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ToolErr::InvalidParams(format!("Missing required string `{key}`")))
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| ToolErr::InvalidParams(format!("`{key}` must be a string"))),
    }
}

fn req_i64(args: &Value, key: &str) -> Result<i64, ToolErr> {
    args.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| ToolErr::InvalidParams(format!("Missing required integer `{key}`")))
}

fn opt_i64(args: &Value, key: &str) -> Result<Option<i64>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_i64()
            .map(Some)
            .ok_or_else(|| ToolErr::InvalidParams(format!("`{key}` must be an integer"))),
    }
}

fn opt_bool(args: &Value, key: &str) -> Result<Option<bool>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| ToolErr::InvalidParams(format!("`{key}` must be a boolean"))),
    }
}

fn opt_i64_array(args: &Value, key: &str) -> Result<Option<Vec<i64>>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let n = item.as_i64().ok_or_else(|| {
                    ToolErr::InvalidParams(format!("`{key}` must be an array of integers"))
                })?;
                out.push(n);
            }
            Ok(Some(out))
        }
        Some(_) => Err(ToolErr::InvalidParams(format!(
            "`{key}` must be an array of integers"
        ))),
    }
}
