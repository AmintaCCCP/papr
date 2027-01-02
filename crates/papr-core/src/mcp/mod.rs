//! Model Context Protocol (MCP) JSON-RPC 2.0 server shared by `papr-cli` and
//! the Papr desktop app.
//!
//! Supports both:
//! - **stdio** transport (newline-delimited JSON-RPC 2.0 on stdin/stdout), and
//! - **Streamable HTTP** transport (`http` submodule, `/mcp` endpoint with
//!   optional SSE streaming and localhost DNS-rebinding protection).
//!
//! Guardrails:
//! - In stdio mode, stdout carries **only** valid JSON-RPC 2.0 frames (one JSON
//!   object per line); all diagnostics and refresh progress go strictly to stderr.
//! - Read-only mode omits write tools from `tools/list`, rejects write tool calls
//!   with JSON-RPC error `-32001`, and only ever opens `PRAGMA query_only = true`
//!   SQLite connections.
//! - Pooled SQLite connections (`DbPool`) offload all synchronous SQLite and
//!   vector-scan work to `tokio::task::spawn_blocking` while sharing the
//!   desktop app's `DbPool` when embedded.

pub mod http;

use crate::agent_helpers::{
    self, clamp_limit, clamp_offset, count_articles, detail_flags, table_exists, truncate,
};
use crate::db;
use crate::embeddings::{EmbeddingManager, EmbeddingSettings};
use crate::error::AppError;
use crate::ingestion::refresh;
use crate::models::{AiBriefing, ArticleQuery, TriageFilter};
use crate::search::{self, SearchMode};
use crate::topics;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::OnceCell;

const READ_TRUNCATE: usize = 1500;
const BATCH_TRUNCATE: usize = 600;
/// Upper bound for a single `papr://feed/{id}` MCP resource read so clients
/// that inline full resource bodies into prompts do not receive 100KB+ payloads
/// when the user raises `timeline_summary_max_articles` up to 200.
const FEED_RESOURCE_MAX_LIMIT: i64 = 50;
const SEARCH_LIMIT: i64 = 20;

const PROTOCOL_VERSION: &str = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18"];

pub(crate) const JSONRPC_PARSE_ERROR: i64 = -32700;
pub(crate) const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const JSONRPC_INVALID_PARAMS: i64 = -32602;
const JSONRPC_READ_ONLY_DENIED: i64 = -32001;
const JSONRPC_RESOURCE_NOT_FOUND: i64 = -32002;

/// Server runtime configuration for Papr's MCP server.
#[derive(Clone, Debug)]
pub struct McpConfig {
    pub db_path: PathBuf,
    pub models_dir: PathBuf,
    pub read_only: bool,
}

/// Session-scoped runtime state shared across all JSON-RPC requests in one
/// MCP server instance.
///
/// `EmbeddingManager` is initialized lazily on the first semantic search or
/// related-articles call that actually needs embeddings, so sessions that only
/// run lexical search or metadata tools never touch ONNX files, build an HTTP
/// client, or open a vector loader connection.
pub(crate) struct McpState {
    pub(crate) config: McpConfig,
    embeddings: Mutex<Option<Arc<EmbeddingManager>>>,
    db_pool: OnceCell<db::DbPool>,
}

impl McpState {
    pub(crate) fn new(config: McpConfig) -> Self {
        Self::with_shared(config, None, None)
    }

    pub(crate) fn with_shared(
        config: McpConfig,
        embeddings: Option<Arc<EmbeddingManager>>,
        db_pool: Option<db::DbPool>,
    ) -> Self {
        // Read-only mode must keep SQLite's own guard, not just the
        // `is_write_tool` name list. The desktop app hands in its read/write
        // `DbPool` (`DbPool::open`, `read_only == false`), so `try_write`
        // succeeds on it and no connection carries `PRAGMA query_only`; the
        // name list would be the single point of enforcement, losing the
        // connection-level backstop the stdio server gets from
        // `agent_helpers::open_ro`. Dropping the shared pool here makes
        // `db_pool()` lazily open `DbPool::open_read_only` instead, whose every
        // connection is opened by `open_reader` with `query_only = ON` — so a
        // write that slips past the name list still fails in SQLite.
        let db_pool = if config.read_only { None } else { db_pool };
        Self {
            config,
            embeddings: Mutex::new(embeddings),
            db_pool: match db_pool {
                Some(pool) => OnceCell::from(pool),
                None => OnceCell::new(),
            },
        }
    }

    async fn db_pool(&self) -> Result<&db::DbPool, ToolErr> {
        self.db_pool
            .get_or_try_init(|| async {
                let path = self.config.db_path.clone();
                let read_only = self.config.read_only;
                tokio::task::spawn_blocking(move || {
                    agent_helpers::ensure_db(&path)?;
                    if read_only {
                        db::DbPool::open_read_only(&path)
                    } else {
                        db::DbPool::open(&path)
                    }
                })
                .await
                .map_err(|e| ToolErr::Runtime(format!("db pool init task failed: {e}")))?
                .map_err(db_err)
            })
            .await
    }

    async fn read_db<F, R>(&self, f: F) -> Result<R, ToolErr>
    where
        F: FnOnce(&Connection) -> Result<R, ToolErr> + Send + 'static,
        R: Send + 'static,
    {
        let pool = self.db_pool().await?;
        pool.read(f).await
    }

    async fn write_db<F, R>(&self, f: F) -> Result<R, ToolErr>
    where
        F: FnOnce(&Connection) -> Result<R, ToolErr> + Send + 'static,
        R: Send + 'static,
    {
        let pool = self.db_pool().await?;
        pool.try_write(f).await.map_err(db_err)?
    }

    fn embeddings(&self) -> Result<Arc<EmbeddingManager>, ToolErr> {
        let mut slot = self
            .embeddings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(ref mgr) = *slot {
            return Ok(Arc::clone(mgr));
        }
        let mgr = Arc::new(EmbeddingManager::new(
            self.config.models_dir.clone(),
            http_client()?,
        ));
        *slot = Some(Arc::clone(&mgr));
        Ok(mgr)
    }

    #[cfg(test)]
    fn embeddings_if_initialized(&self) -> Option<Arc<EmbeddingManager>> {
        self.embeddings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(Arc::clone)
    }
}

/// Run the MCP server on standard input/output until stdin reaches EOF.
pub async fn run_stdio(config: McpConfig) -> Result<(), String> {
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    serve_io(config, stdin, stdout).await
}

/// Core transport loop parameterized over async streams for testability.
pub async fn serve_io<R, W>(config: McpConfig, reader: R, writer: W) -> Result<(), String>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let state = McpState::new(config);
    serve_io_with_state(&state, reader, writer).await
}

async fn serve_io_with_state<R, W>(
    state: &McpState,
    mut reader: R,
    mut writer: W,
) -> Result<(), String>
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
        if let Some(response) = handle_raw_message(state, trimmed).await {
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
async fn handle_raw_message(state: &McpState, raw: &str) -> Option<Value> {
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
    handle_value_message(state, &msg).await
}

/// Dispatch one parsed JSON-RPC 2.0 message value. Returns `None` for notifications.
pub(crate) async fn handle_value_message(state: &McpState, msg: &Value) -> Option<Value> {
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
        "initialize" => handle_initialize(&state.config, &params),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(handle_tools_list(state.config.read_only)),
        "tools/call" => handle_tools_call(state, &params).await,
        "resources/list" => Ok(handle_resources_list()),
        "resources/templates/list" => Ok(handle_resource_templates_list()),
        "resources/read" => handle_resources_read(state, &params).await,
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

pub(crate) fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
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
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum number of articles to return (defaults to the configured timeline summary article limit, default 50; max 200)." },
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

async fn handle_tools_call(state: &McpState, params: &Value) -> Result<Value, (i64, String)> {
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

    if is_write_tool(name) && state.config.read_only {
        return Err((
            JSONRPC_READ_ONLY_DENIED,
            format!(
                "Tool `{name}` is disabled in read-only mode. Restart `papr mcp` with `--allow-writes` to permit database mutations."
            ),
        ));
    }

    let outcome = match name {
        "list_feeds" => tool_list_feeds(state).await,
        "list_articles" => tool_list_articles(state, &args).await,
        "read_article" => tool_read_article(state, &args).await,
        "search_articles" => tool_search_articles(state, &args).await,
        "related_articles" => tool_related_articles(state, &args).await,
        "list_topics" => tool_list_topics(state).await,
        "get_topic_health" => tool_get_topic_health(state, &args).await,
        "get_topic_timeline" => tool_get_topic_timeline(state, &args).await,
        "list_briefings" => tool_list_briefings(state, &args).await,
        "get_briefing" => tool_get_briefing(state, &args).await,
        "list_highlights" => tool_list_highlights(state, &args).await,
        "list_tags" => tool_list_tags(state).await,
        "get_stats" => tool_get_stats(state).await,
        "mark_articles" => tool_mark_articles(state, &args).await,
        "create_highlight" => tool_create_highlight(state, &args).await,
        "attach_tag" => tool_attach_tag(state, &args).await,
        "refresh_feeds" => tool_refresh_feeds(state, &args).await,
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

#[derive(Debug)]
enum ToolErr {
    InvalidParams(String),
    Runtime(String),
}

fn db_err(e: AppError) -> ToolErr {
    ToolErr::Runtime(e.to_string())
}

fn http_client() -> Result<reqwest::Client, ToolErr> {
    agent_helpers::http_client().map_err(db_err)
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

async fn tool_list_feeds(state: &McpState) -> Result<Value, ToolErr> {
    state.read_db(list_feeds_from_conn).await
}

fn list_feeds_from_conn(conn: &Connection) -> Result<Value, ToolErr> {
    let feeds = db::list_feeds(conn).map_err(db_err)?;
    let folders = db::list_folders(conn).map_err(db_err)?;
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

fn feed_json(f: &crate::models::Feed) -> Value {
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

async fn tool_list_articles(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let feed_id = opt_i64(args, "feed_id")?;
    let folder_id = opt_i64(args, "folder_id")?;
    let tag_id = opt_i64(args, "tag_id")?;
    let topic_id = opt_i64(args, "topic_id")?;
    let starred = opt_bool(args, "starred")?.unwrap_or(false);
    let read_later = opt_bool(args, "read_later")?.unwrap_or(false);
    let include_read = opt_bool(args, "include_read")?.unwrap_or(false);
    let triage_str = opt_str(args, "triage")?.unwrap_or("all");
    let requested_limit = opt_i64(args, "limit")?;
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

    state
        .read_db(move |conn| {
            let limit = match requested_limit {
                Some(n) => clamp_limit(n).min(db::TIMELINE_SUMMARY_MAX_ARTICLES_MAX),
                None => db::load_timeline_summary_max_articles(conn),
            };
            list_articles_from_conn(conn, &query, unread_only, limit, offset, triage_filter)
        })
        .await
}

fn list_articles_from_conn(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    limit: i64,
    offset: i64,
    triage_filter: TriageFilter,
) -> Result<Value, ToolErr> {
    let (rows, total) = agent_helpers::list_articles_with_total_compat(
        conn,
        query,
        unread_only,
        limit,
        offset,
        triage_filter,
    )
    .map_err(db_err)?
    .ok_or_else(|| {
        ToolErr::Runtime(
            "Database has not been migrated for AI triage (no article_triage table)".into(),
        )
    })?;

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

async fn tool_read_article(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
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

    state
        .read_db(move |conn| {
            let budget = if ids.len() > 1 {
                BATCH_TRUNCATE
            } else {
                READ_TRUNCATE
            };

            let mut articles = Vec::with_capacity(ids.len());
            for id in ids {
                let detail = match db::get_article(conn, id) {
                    Ok(d) => d,
                    Err(_) => {
                        articles.push(json!({ "id": id, "error": "not found" }));
                        continue;
                    }
                };
                let (_title, text) = db::article_text(conn, id).map_err(db_err)?;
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
        })
        .await
}

async fn tool_search_articles(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let query = req_str(args, "query")?.to_string();
    if query.trim().is_empty() {
        return Err(ToolErr::InvalidParams("`query` must not be empty".into()));
    }
    let mode_str = opt_str(args, "mode")?.unwrap_or("hybrid").to_string();
    let mode = match mode_str.as_str() {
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

    // Read embedding settings and release the pooled reader before awaiting
    // query inference so no SQLite connection or pool permit is held across `.await`.
    let (settings, query_vec, embeddings) = if mode == SearchMode::Exact {
        (None, None, None)
    } else {
        let (settings, want_vector) = state
            .read_db(|conn| {
                let settings = EmbeddingSettings::from_conn(conn);
                let want_vector =
                    settings.engine != "disabled" && table_exists(conn, "article_embeddings");
                Ok((settings, want_vector))
            })
            .await?;
        if want_vector {
            let embeddings = state.embeddings()?;
            let query_vec = embeddings.embed_query(&settings, &query).await;
            (Some(settings), query_vec, Some(embeddings))
        } else {
            (Some(settings), None, None)
        }
    };

    let query_for_db = query.clone();
    let hits = state
        .read_db(move |conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| ToolErr::Runtime(format!("db: {e}")))?;
            let lexical = if mode != SearchMode::Semantic {
                search::lexical_search_ranked(&tx, &query_for_db, limit * 2).map_err(db_err)?
            } else {
                Vec::new()
            };
            let vector_ranks = match (query_vec, settings.as_ref(), embeddings.as_ref()) {
                (Some(qv), Some(settings), Some(embeddings)) => {
                    let min_sim = if mode == SearchMode::Semantic {
                        search::SEMANTIC_VECTOR_MIN_SIMILARITY
                    } else {
                        search::HYBRID_VECTOR_MIN_SIMILARITY
                    };
                    let model_id = settings.model_id();
                    embeddings
                        .with_vector_index(&tx, &model_id, |index| {
                            search::vector_ranks_from_flat_index(
                                &tx,
                                &model_id,
                                index,
                                &qv,
                                limit * 2,
                                min_sim,
                            )
                        })
                        .map_err(db_err)?
                }
                _ => Vec::new(),
            };
            let exact = if mode != SearchMode::Semantic {
                db::exact_title_article_ids(&tx, &query_for_db).map_err(db_err)?
            } else {
                std::collections::HashSet::new()
            };
            search::build_hits(
                &tx,
                &lexical,
                &vector_ranks,
                &exact,
                mode != SearchMode::Semantic,
                limit,
            )
            .map_err(db_err)
        })
        .await?;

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

async fn tool_related_articles(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(5)).min(50) as usize;
    let model_id = state
        .read_db(|conn| {
            let settings = EmbeddingSettings::from_conn(conn);
            if settings.engine == "disabled" || !table_exists(conn, "article_embeddings") {
                Ok(None)
            } else {
                Ok(Some(settings.model_id()))
            }
        })
        .await?;

    let related = match model_id {
        None => Vec::new(),
        Some(model_id) => {
            let embeddings = state.embeddings()?;
            state
                .read_db(move |conn| {
                    let tx = conn
                        .unchecked_transaction()
                        .map_err(|e| ToolErr::Runtime(format!("db: {e}")))?;
                    embeddings
                        .with_vector_index(&tx, &model_id, |index| {
                            search::related_articles_with_index(
                                &tx, &model_id, article_id, index, limit,
                            )
                        })
                        .map_err(db_err)
                })
                .await?
        }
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

async fn tool_list_topics(state: &McpState) -> Result<Value, ToolErr> {
    state
        .read_db(|conn| {
            if !table_exists(conn, "topics") {
                return Ok(json!({ "count": 0, "topics": [] }));
            }
            let list = db::list_topics(conn).map_err(db_err)?;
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
        })
        .await
}

async fn tool_get_topic_health(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let topic_id = req_i64(args, "topic_id")?;
    let days = opt_i64(args, "days")?.unwrap_or(30).clamp(1, 365);
    state
        .read_db(move |conn| {
            let report = topics::compute_health(conn, topic_id, days).map_err(db_err)?;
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
        })
        .await
}

async fn tool_get_topic_timeline(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let topic_id = req_i64(args, "topic_id")?;
    let days = opt_i64(args, "days")?.unwrap_or(14).clamp(1, 365);
    state
        .read_db(move |conn| {
            let timeline = topics::timeline(conn, topic_id, days).map_err(db_err)?;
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
        })
        .await
}

async fn tool_list_briefings(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let limit = clamp_limit(opt_i64(args, "limit")?.unwrap_or(20)).min(100);
    state
        .read_db(move |conn| {
            if !table_exists(conn, "ai_briefings") {
                return Ok(json!({ "count": 0, "briefings": [] }));
            }
            let briefings = db::list_ai_briefings(conn, limit).map_err(db_err)?;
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
        })
        .await
}

async fn tool_get_briefing(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let id = opt_i64(args, "id")?;
    let full = opt_bool(args, "full")?.unwrap_or(true);
    state
        .read_db(move |conn| {
            if !table_exists(conn, "ai_briefings") {
                return Err(ToolErr::Runtime(
                    "No briefings table in this database".into(),
                ));
            }
            let found = match id {
                Some(target) => conn
                    .query_row(
                        "SELECT id, title, scope_label, days, article_count, content, created_at,
                                schedule_id, scheduled_date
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
                                schedule_id: r.get(7)?,
                                scheduled_date: r.get(8)?,
                            })
                        },
                    )
                    .optional()
                    .map_err(|e| ToolErr::Runtime(format!("db: {e}")))?,
                None => db::list_ai_briefings(conn, 1)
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
        })
        .await
}

async fn tool_list_highlights(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let article_id = opt_i64(args, "article_id")?;
    state
        .read_db(move |conn| {
            let items = agent_helpers::list_highlights_opt(conn, article_id).map_err(db_err)?;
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
        })
        .await
}

async fn tool_list_tags(state: &McpState) -> Result<Value, ToolErr> {
    state
        .read_db(|conn| {
            let tags = db::list_tags(conn).map_err(db_err)?;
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
        })
        .await
}

async fn tool_get_stats(state: &McpState) -> Result<Value, ToolErr> {
    state.read_db(get_stats_from_conn).await
}

fn get_stats_from_conn(conn: &Connection) -> Result<Value, ToolErr> {
    let feeds = db::list_feeds(conn).map_err(db_err)?;
    let unread: i64 = feeds.iter().map(|f| f.unread_count).sum();
    let starred = count_articles(conn, &ArticleQuery::Starred, false).map_err(db_err)?;
    let read_later = count_articles(conn, &ArticleQuery::ReadLater, false).map_err(db_err)?;
    let total_articles = count_articles(conn, &ArticleQuery::All, false).map_err(db_err)?;
    let highlights_count = db::list_all_highlights(conn).map(|h| h.len()).unwrap_or(0);
    let briefings_count: i64 = if table_exists(conn, "ai_briefings") {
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

async fn tool_mark_articles(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    const MARK_CHUNK_SIZE: usize = 500;

    let target_state = req_str(args, "state")?.to_string();
    let (col_name, target_val): (&'static str, bool) = match target_state.as_str() {
        "read" => ("is_read", true),
        "unread" => ("is_read", false),
        "star" => ("is_starred", true),
        "unstar" => ("is_starred", false),
        "later" => ("read_later", true),
        "unlater" => ("read_later", false),
        _ => {
            return Err(ToolErr::InvalidParams(format!(
                "Invalid state `{target_state}` (expected read|unread|star|unstar|later|unlater)"
            )));
        }
    };
    let ids = opt_i64_array(args, "ids")?
        .ok_or_else(|| ToolErr::InvalidParams("Missing required array parameter `ids`".into()))?;
    if ids.is_empty() {
        return Err(ToolErr::InvalidParams("`ids` must not be empty".into()));
    }

    state
        .write_db(move |conn| {
            let sql_err = |e: rusqlite::Error| db_err(AppError::from(e));
            let tx = rusqlite::Transaction::new_unchecked(
                conn,
                rusqlite::TransactionBehavior::Immediate,
            )
            .map_err(sql_err)?;

            let mut seen = HashSet::with_capacity(ids.len());
            let unique_ids: Vec<i64> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();

            let mut current_state: HashMap<i64, bool> = HashMap::with_capacity(unique_ids.len());
            for chunk in unique_ids.chunks(MARK_CHUNK_SIZE) {
                let placeholders = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql =
                    format!("SELECT id, {col_name} FROM articles WHERE id IN ({placeholders})");
                let mut stmt = tx.prepare(&sql).map_err(sql_err)?;
                let mut rows = stmt
                    .query(params_from_iter(chunk.iter()))
                    .map_err(sql_err)?;
                while let Some(row) = rows.next().map_err(sql_err)? {
                    let id: i64 = row.get(0).map_err(sql_err)?;
                    let val: i64 = row.get(1).map_err(sql_err)?;
                    current_state.insert(id, val != 0);
                }
            }

            let mut results = Vec::with_capacity(ids.len());
            let mut to_update: Vec<i64> = Vec::new();
            for id in ids {
                match current_state.get_mut(&id) {
                    None => {
                        results.push(json!({ "id": id, "status": "not_found" }));
                    }
                    Some(cur) if *cur == target_val => {
                        results.push(json!({ "id": id, "status": "unchanged" }));
                    }
                    Some(cur) => {
                        *cur = target_val;
                        to_update.push(id);
                        results.push(json!({ "id": id, "status": target_state.as_str() }));
                    }
                }
            }

            if !to_update.is_empty() {
                let target_int: i64 = i64::from(target_val);
                for chunk in to_update.chunks(MARK_CHUNK_SIZE) {
                    let placeholders = std::iter::repeat_n("?", chunk.len())
                        .collect::<Vec<_>>()
                        .join(",");
                    let sql =
                        format!("UPDATE articles SET {col_name} = ?1 WHERE id IN ({placeholders})");
                    let mut binds: Vec<rusqlite::types::Value> =
                        Vec::with_capacity(chunk.len() + 1);
                    binds.push(rusqlite::types::Value::Integer(target_int));
                    binds.extend(chunk.iter().copied().map(rusqlite::types::Value::Integer));
                    tx.execute(&sql, params_from_iter(binds)).map_err(sql_err)?;
                }
            }

            tx.commit().map_err(sql_err)?;

            Ok(json!({
                "state": target_state,
                "results": results,
            }))
        })
        .await
}

async fn tool_create_highlight(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let quote = req_str(args, "quote")?.to_string();
    if quote.trim().is_empty() {
        return Err(ToolErr::InvalidParams("`quote` must not be empty".into()));
    }
    let note = opt_str(args, "note")?.unwrap_or("").to_string();
    let color = opt_str(args, "color")?.unwrap_or("yellow").to_string();
    if !matches!(color.as_str(), "yellow" | "green" | "blue" | "pink") {
        return Err(ToolErr::InvalidParams(format!(
            "Invalid color `{color}` (expected yellow|green|blue|pink)"
        )));
    }

    state
        .write_db(move |conn| {
            // Verify the target article exists so we return a clear error rather than a FK violation.
            if db::get_article(conn, article_id).is_err() {
                return Err(ToolErr::Runtime(format!("Article #{article_id} not found")));
            }
            let new_h = db::NewHighlight {
                article_id,
                quote: &quote,
                prefix: "",
                suffix: "",
                text_offset: 0,
                color: &color,
                note: &note,
            };
            let id = db::insert_highlight(conn, &new_h).map_err(db_err)?;
            Ok(json!({
                "id": id,
                "article_id": article_id,
                "quote": quote,
                "note": note,
                "color": color,
            }))
        })
        .await
}

async fn tool_attach_tag(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let article_id = req_i64(args, "article_id")?;
    let tag_id = opt_i64(args, "tag_id")?;
    let tag_name = opt_str(args, "tag_name")?.map(ToOwned::to_owned);
    let detach = opt_bool(args, "detach")?.unwrap_or(false);

    if tag_id.is_none() && tag_name.is_none() {
        return Err(ToolErr::InvalidParams(
            "Provide either `tag_id` or `tag_name`".into(),
        ));
    }

    state
        .write_db(move |conn| {
            if db::get_article(conn, article_id).is_err() {
                return Err(ToolErr::Runtime(format!("Article #{article_id} not found")));
            }

            let resolved_tag_id = match (tag_id, tag_name.as_deref()) {
                (Some(id), _) => id,
                (None, Some(name)) => {
                    let trimmed = name.trim();
                    if trimmed.is_empty() {
                        return Err(ToolErr::InvalidParams(
                            "`tag_name` must not be empty".into(),
                        ));
                    }
                    let existing = db::list_tags(conn)
                        .map_err(db_err)?
                        .into_iter()
                        .find(|t| t.name.eq_ignore_ascii_case(trimmed));
                    match existing {
                        Some(t) => t.id,
                        None if detach => {
                            return Err(ToolErr::Runtime(format!("Tag `{trimmed}` not found")));
                        }
                        None => db::create_tag(conn, trimmed).map_err(db_err)?,
                    }
                }
                (None, None) => unreachable!(),
            };

            db::set_article_tag(conn, article_id, resolved_tag_id, !detach).map_err(db_err)?;
            Ok(json!({
                "article_id": article_id,
                "tag_id": resolved_tag_id,
                "attached": !detach,
            }))
        })
        .await
}

async fn tool_refresh_feeds(state: &McpState, args: &Value) -> Result<Value, ToolErr> {
    let feed_id = opt_i64(args, "feed_id")?;
    let folder_id = opt_i64(args, "folder_id")?;
    if feed_id.is_some() && folder_id.is_some() {
        return Err(ToolErr::InvalidParams(
            "Pass at most one of `feed_id` or `folder_id`".into(),
        ));
    }

    let pool = state.db_pool().await?;
    let client = http_client()?;
    let (scope, label) = match (feed_id, folder_id) {
        (Some(id), _) => (refresh::RefreshScope::Feed(id), format!("feed {id}")),
        (_, Some(id)) => (refresh::RefreshScope::Folder(id), format!("folder {id}")),
        _ => (refresh::RefreshScope::All, "all".to_string()),
    };

    let scripts_dir = state.config.db_path.parent().map(|p| p.join("scripts"));
    let summary = refresh::refresh_core(
        pool,
        &client,
        None,
        scripts_dir.as_deref(),
        scope,
        |event| {
            use crate::models::RefreshProgress::*;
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
        },
    )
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

async fn handle_resources_read(state: &McpState, params: &Value) -> Result<Value, (i64, String)> {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
        return Err((
            JSONRPC_INVALID_PARAMS,
            "Missing required string parameter `uri`".into(),
        ));
    };

    let payload: Result<Value, ToolErr> = match uri {
        "papr://overview" => resource_overview(state).await,
        "papr://feeds" => tool_list_feeds(state).await,
        "papr://topics" => tool_list_topics(state).await,
        "papr://briefings/latest" => tool_get_briefing(state, &json!({ "full": true })).await,
        "papr://highlights" => tool_list_highlights(state, &json!({})).await,
        _ if uri.starts_with("papr://article/") => {
            let id = parse_uri_id(uri, "papr://article/")?;
            tool_read_article(state, &json!({ "id": id, "full": false })).await
        }
        _ if uri.starts_with("papr://briefing/") => {
            let id = parse_uri_id(uri, "papr://briefing/")?;
            tool_get_briefing(state, &json!({ "id": id, "full": true })).await
        }
        _ if uri.starts_with("papr://feed/") => {
            let id = parse_uri_id(uri, "papr://feed/")?;
            let resource_limit = state
                .read_db(|conn| {
                    Ok(db::load_timeline_summary_max_articles(conn).min(FEED_RESOURCE_MAX_LIMIT))
                })
                .await
                .unwrap_or(FEED_RESOURCE_MAX_LIMIT);
            tool_list_articles(state, &json!({ "feed_id": id, "limit": resource_limit })).await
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

async fn resource_overview(state: &McpState) -> Result<Value, ToolErr> {
    state
        .read_db(|conn| {
            let stats = get_stats_from_conn(conn)?;
            let recent = list_articles_from_conn(
                conn,
                &ArticleQuery::Unread,
                true,
                10,
                0,
                TriageFilter::All,
            )?;
            Ok(json!({
                "stats": stats,
                "recent_unread": recent.get("articles").cloned().unwrap_or_else(|| json!([])),
            }))
        })
        .await
}

fn parse_uri_id(uri: &str, prefix: &str) -> Result<i64, (i64, String)> {
    uri.strip_prefix(prefix)
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| {
            (
                JSONRPC_INVALID_PARAMS,
                format!("Invalid resource URI: {uri}"),
            )
        })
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embeddings;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    const DIM: usize = 384;
    static TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "papr-mcp-unit-{prefix}-{}-{seq}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn synth_unit_vec(seed: usize, axis0_bias: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; DIM];
        let mut state = (seed as u64)
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        for slot in v.iter_mut() {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let bits = ((state >> 33) as u32) as f32 / (u32::MAX as f32);
            *slot = bits * 2.0 - 1.0;
        }
        v[0] = axis0_bias;
        embeddings::l2_normalize(&mut v);
        v
    }

    async fn spawn_mock_ollama(embedding: Vec<f32>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = serde_json::to_string(&json!({ "embedding": embedding })).unwrap();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let resp = response.clone();
                tokio::spawn(async move {
                    use tokio::io::AsyncReadExt;
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    fn seed_embedded_db(
        db_path: &Path,
        ollama_url: &str,
        ollama_model: &str,
        count: usize,
    ) -> (i64, String) {
        let conn = db::open(db_path).unwrap();
        db::set_setting(&conn, embeddings::SETTING_ENGINE, "ollama").unwrap();
        db::set_setting(&conn, embeddings::SETTING_OLLAMA_URL, ollama_url).unwrap();
        db::set_setting(&conn, embeddings::SETTING_OLLAMA_MODEL, ollama_model).unwrap();
        let settings = EmbeddingSettings::from_conn(&conn);
        let model_id = settings.model_id();

        let tx = conn.unchecked_transaction().unwrap();
        let mut feed_ids = Vec::new();
        for f in 0..20 {
            tx.execute(
                "INSERT INTO feeds(feed_url, title) VALUES (?1, ?2)",
                params![format!("https://feed-{f}.example/rss"), format!("Feed {f}")],
            )
            .unwrap();
            feed_ids.push(tx.last_insert_rowid());
        }

        let mut art_stmt = tx
            .prepare(
                "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
                 VALUES (?1, ?2, ?3, ?4, '', datetime('now'), 0, 0)",
            )
            .unwrap();
        let mut emb_stmt = tx
            .prepare(
                "INSERT INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .unwrap();

        let mut target_id = 0i64;
        for i in 0..count {
            let feed_idx = i % feed_ids.len();
            let feed_id = feed_ids[feed_idx];
            let title = format!("Article {i}");
            let body = format!("Synthetic body {i}");
            art_stmt
                .execute(params![feed_id, format!("guid-{i}"), title, body])
                .unwrap();
            let article_id = tx.last_insert_rowid();

            let bias = if i % 4 == 0 {
                10.0 + (i % 100) as f32 * 0.05
            } else {
                0.5
            };
            let vec = synth_unit_vec(i + 1, bias);
            let hash =
                embeddings::content_hash_for_embedding(&title, &format!("Feed {feed_idx}"), &body);
            let blob = embeddings::encode_f32_le(&vec);
            emb_stmt
                .execute(params![article_id, &model_id, DIM as i64, hash, blob])
                .unwrap();
            if i == 0 {
                target_id = article_id;
            }
        }
        drop(art_stmt);
        drop(emb_stmt);
        tx.execute(
            "INSERT INTO articles_fts(articles_fts) VALUES('rebuild')",
            [],
        )
        .unwrap();
        tx.commit().unwrap();
        (target_id, model_id)
    }

    fn parse_tool_payload(resp: &Value) -> Value {
        assert!(
            resp.get("error").is_none(),
            "expected tool success, got error: {resp}"
        );
        assert_eq!(resp["result"]["isError"], json!(false));
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("tool content[0].text");
        serde_json::from_str(text).expect("tool text should be valid JSON")
    }

    async fn run_requests(state: &McpState, requests: &[Value]) -> Vec<Value> {
        let mut input = String::new();
        for req in requests {
            input.push_str(&serde_json::to_string(req).unwrap());
            input.push('\n');
        }
        let mut out = Vec::new();
        serve_io_with_state(state, input.as_bytes(), &mut out)
            .await
            .unwrap();
        std::str::from_utf8(&out)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[tokio::test]
    async fn lazy_initialization_skips_embedding_manager_for_non_semantic_calls() {
        let dir = TempDir::new("lazy-init");
        let db_path = dir.path.join("papr.db");
        {
            let conn = db::open(&db_path).unwrap();
            db::set_setting(&conn, embeddings::SETTING_ENGINE, "ollama").unwrap();
            db::set_setting(&conn, embeddings::SETTING_OLLAMA_URL, "http://127.0.0.1:1").unwrap();
            db::set_setting(&conn, embeddings::SETTING_OLLAMA_MODEL, "unused-384").unwrap();
            let feed_id = db::insert_feed(
                &conn,
                "https://example.com/feed.xml",
                Some("https://example.com"),
                "Rust Weekly",
                None,
                crate::models::SourceType::Rss,
                None,
            )
            .unwrap();
            db::upsert_article(
                &conn,
                feed_id,
                &db::NewArticle {
                    guid: "lazy-1".into(),
                    url: Some("https://example.com/lazy-1".into()),
                    title: "SQLite WAL Mode Deep Dive".into(),
                    author: None,
                    summary: None,
                    content_html: Some("<p>Concurrent readers in WAL mode.</p>".into()),
                    body_text: "Concurrent readers in WAL mode.".into(),
                    image_url: None,
                    published_at: Some("2026-06-20T10:00:00Z".into()),
                    enclosures: vec![],
                    ..Default::default()
                },
                false,
                &[],
            )
            .unwrap();
        }

        let state = McpState::new(McpConfig {
            db_path,
            models_dir: dir.path.join("models"),
            read_only: true,
        });
        assert!(state.embeddings_if_initialized().is_none());

        let responses = run_requests(
            &state,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "protocolVersion": "2025-03-26", "capabilities": {} }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": { "limit": 5 } }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "search_articles",
                        "arguments": { "query": "Deep Dive", "mode": "exact", "limit": 5 }
                    }
                }),
            ],
        )
        .await;

        assert_eq!(responses.len(), 3);
        let list_payload = parse_tool_payload(&responses[1]);
        assert_eq!(list_payload["returned"], 1);
        let search_payload = parse_tool_payload(&responses[2]);
        assert_eq!(search_payload["count"], 1);

        assert!(
            state.embeddings_if_initialized().is_none(),
            "EmbeddingManager must not be initialized for initialize, list_articles, or exact search"
        );
    }

    #[tokio::test]
    async fn warm_cache_hit_and_ranking_parity_across_search_and_related() {
        let dir = TempDir::new("warm-cache");
        let db_path = dir.path.join("papr.db");
        let query_vec = synth_unit_vec(999_999, 12.0);
        let (ollama_url, server_handle) = spawn_mock_ollama(query_vec.clone()).await;
        let (target_id, model_id) = seed_embedded_db(&db_path, &ollama_url, "parity-384", 120);

        let state = McpState::new(McpConfig {
            db_path: db_path.clone(),
            models_dir: dir.path.join("models"),
            read_only: true,
        });

        let responses = run_requests(
            &state,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "search_articles",
                        "arguments": { "query": "Article 4", "mode": "semantic", "limit": 10 }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "search_articles",
                        "arguments": { "query": "Article 4", "mode": "hybrid", "limit": 10 }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "search_articles",
                        "arguments": { "query": "Article 4", "mode": "semantic", "limit": 10 }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "related_articles",
                        "arguments": { "article_id": target_id, "limit": 5 }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "related_articles",
                        "arguments": { "article_id": target_id, "limit": 5 }
                    }
                }),
            ],
        )
        .await;

        server_handle.abort();

        let mgr = state
            .embeddings_if_initialized()
            .expect("EmbeddingManager should be initialized after semantic/related calls");
        assert_eq!(
            mgr.vector_cache_loads(),
            1,
            "repeated search_articles and related_articles calls must share one vector index load"
        );

        let semantic1 = parse_tool_payload(&responses[0]);
        let hybrid = parse_tool_payload(&responses[1]);
        let semantic2 = parse_tool_payload(&responses[2]);
        assert_eq!(semantic1, semantic2);

        let related1 = parse_tool_payload(&responses[3]);
        let related2 = parse_tool_payload(&responses[4]);
        assert_eq!(related1, related2);

        // Compare against uncached baseline paths for exact ranking parity.
        let conn = db::open_reader(&db_path).unwrap();
        let baseline_related = search::related_articles(&conn, &model_id, target_id, 5).unwrap();
        let baseline_related_ids: Vec<i64> = baseline_related.iter().map(|r| r.id).collect();
        let mcp_related_ids: Vec<i64> = related1["related"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_i64().unwrap())
            .collect();
        assert!(!mcp_related_ids.is_empty());
        assert_eq!(
            mcp_related_ids, baseline_related_ids,
            "warm MCP related_articles must match uncached baseline ranking"
        );

        let tx = conn.unchecked_transaction().unwrap();
        let base_sem_ranks = search::vector_ranks_from_index(
            &tx,
            &model_id,
            &query_vec,
            20,
            search::SEMANTIC_VECTOR_MIN_SIMILARITY,
        )
        .unwrap();
        let base_sem_hits = search::build_hits(
            &tx,
            &[],
            &base_sem_ranks,
            &std::collections::HashSet::new(),
            false,
            10,
        )
        .unwrap();
        let base_sem_ids: Vec<i64> = base_sem_hits.iter().map(|h| h.article.id).collect();
        let mcp_sem_ids: Vec<i64> = semantic1["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect();
        assert!(!mcp_sem_ids.is_empty());
        assert_eq!(
            mcp_sem_ids, base_sem_ids,
            "warm MCP semantic search_articles must match uncached baseline ranking"
        );

        let base_lex = search::lexical_search_ranked(&tx, "Article 4", 20).unwrap();
        let base_hyb_ranks = search::vector_ranks_from_index(
            &tx,
            &model_id,
            &query_vec,
            20,
            search::HYBRID_VECTOR_MIN_SIMILARITY,
        )
        .unwrap();
        let base_exact = db::exact_title_article_ids(&tx, "Article 4").unwrap();
        let base_hyb_hits =
            search::build_hits(&tx, &base_lex, &base_hyb_ranks, &base_exact, true, 10).unwrap();
        let base_hyb_ids: Vec<i64> = base_hyb_hits.iter().map(|h| h.article.id).collect();
        let mcp_hyb_ids: Vec<i64> = hybrid["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect();
        assert_eq!(
            mcp_hyb_ids, base_hyb_ids,
            "warm MCP hybrid search_articles must match uncached baseline ranking"
        );
    }

    #[tokio::test]
    async fn external_embedding_commit_invalidates_cached_vector_index() {
        let dir = TempDir::new("ext-invalidation");
        let db_path = dir.path.join("papr.db");
        let (target_id, model_id) =
            seed_embedded_db(&db_path, "http://127.0.0.1:1", "inval-384", 40);

        let state = McpState::new(McpConfig {
            db_path: db_path.clone(),
            models_dir: dir.path.join("models"),
            read_only: true,
        });

        // First MCP call warms the cache.
        let first_resp = run_requests(
            &state,
            &[json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "related_articles",
                    "arguments": { "article_id": target_id, "limit": 5 }
                }
            })],
        )
        .await;
        let first_payload = parse_tool_payload(&first_resp[0]);
        assert!(!first_payload["related"].as_array().unwrap().is_empty());

        let mgr = state
            .embeddings_if_initialized()
            .expect("EmbeddingManager should be initialized");
        assert_eq!(mgr.vector_cache_loads(), 1);

        // Simulate the desktop app committing a new embedded article on a
        // separate SQLite connection whose vector is identical to `target_id`
        // (cosine similarity = 1.0, guaranteed #1 related article).
        let new_article_id = {
            let writer = db::open(&db_path).unwrap();
            let feed_id: i64 = writer
                .query_row("SELECT id FROM feeds LIMIT 1", [], |r| r.get(0))
                .unwrap();
            let feed_title: String = writer
                .query_row(
                    "SELECT title FROM feeds WHERE id = ?1",
                    params![feed_id],
                    |r| r.get(0),
                )
                .unwrap();
            let target_blob: Vec<u8> = writer
                .query_row(
                    "SELECT vector FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                    params![target_id, &model_id],
                    |r| r.get(0),
                )
                .unwrap();
            let title = "Freshly Indexed Twin Article";
            let body = "Committed by desktop app while MCP server is running.";
            writer
                .execute(
                    "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
                     VALUES (?1, 'guid-fresh-twin', ?2, ?3, '', datetime('now'), 0, 0)",
                    params![feed_id, title, body],
                )
                .unwrap();
            let new_id = writer.last_insert_rowid();
            let hash = embeddings::content_hash_for_embedding(title, &feed_title, body);
            writer
                .execute(
                    "INSERT INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![new_id, &model_id, DIM as i64, hash, target_blob],
                )
                .unwrap();
            new_id
        };

        // Next MCP request must detect the external commit via PRAGMA data_version
        // + EmbeddingTableToken, reload the vector index, and return the new article.
        let second_resp = run_requests(
            &state,
            &[json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "related_articles",
                    "arguments": { "article_id": target_id, "limit": 5 }
                }
            })],
        )
        .await;
        let second_payload = parse_tool_payload(&second_resp[0]);
        assert_eq!(
            mgr.vector_cache_loads(),
            2,
            "external article_embeddings commit must invalidate and reload the vector cache"
        );
        let top_related_id = second_payload["related"][0]["id"].as_i64().unwrap();
        assert_eq!(
            top_related_id, new_article_id,
            "reloaded index must surface the newly embedded article at rank 1"
        );
    }

    #[tokio::test]
    async fn benchmark_mcp_serve_io_warm_2000_articles() {
        let dir = TempDir::new("bench-warm");
        let db_path = dir.path.join("papr.db");
        let query_vec = synth_unit_vec(999_999, 12.0);
        let (ollama_url, server_handle) = spawn_mock_ollama(query_vec).await;
        let (target_id, _model_id) = seed_embedded_db(&db_path, &ollama_url, "bench-384", 2_000);

        let config = McpConfig {
            db_path,
            models_dir: dir.path.join("models"),
            read_only: true,
        };

        let related_state = McpState::new(config.clone());
        let related_reqs: Vec<Value> = (0..10)
            .map(|i| {
                json!({
                    "jsonrpc": "2.0",
                    "id": i + 1,
                    "method": "tools/call",
                    "params": {
                        "name": "related_articles",
                        "arguments": { "article_id": target_id, "limit": 5 }
                    }
                })
            })
            .collect();
        let t0 = Instant::now();
        let related_resps = run_requests(&related_state, &related_reqs).await;
        let related_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let related_loads = related_state
            .embeddings_if_initialized()
            .unwrap()
            .vector_cache_loads();
        assert_eq!(related_resps.len(), 10);
        assert_eq!(related_loads, 1);

        let search_state = McpState::new(config);
        let search_reqs: Vec<Value> = (0..10)
            .map(|i| {
                json!({
                    "jsonrpc": "2.0",
                    "id": i + 1,
                    "method": "tools/call",
                    "params": {
                        "name": "search_articles",
                        "arguments": { "query": "synthetic", "mode": "semantic", "limit": 20 }
                    }
                })
            })
            .collect();
        let t1 = Instant::now();
        let search_resps = run_requests(&search_state, &search_reqs).await;
        let search_ms = t1.elapsed().as_secs_f64() * 1000.0;
        let search_loads = search_state
            .embeddings_if_initialized()
            .unwrap()
            .vector_cache_loads();
        assert_eq!(search_resps.len(), 10);
        assert_eq!(search_loads, 1);

        server_handle.abort();

        eprintln!(
            "\n[MCP WARM N=2000 dim=384]\n  10x related_articles: {related_ms:.2}ms ({:.2}ms/call) | loads={related_loads}\n  10x search_articles:  {search_ms:.2}ms ({:.2}ms/call) | loads={search_loads}",
            related_ms / 10.0,
            search_ms / 10.0
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn concurrent_mcp_calls_offload_off_tokio_worker_without_starving_timers() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = TempDir::new("mcp-concurrency");
        let db_path = dir.path.join("papr.db");
        {
            let conn = db::open(&db_path).unwrap();
            let feed_id = db::insert_feed(
                &conn,
                "https://example.com/conc.xml",
                None,
                "Concurrency Feed",
                None,
                crate::models::SourceType::Rss,
                None,
            )
            .unwrap();
            let articles: Vec<db::NewArticle> = (0..200)
                .map(|i| db::NewArticle {
                    guid: format!("conc-{i}"),
                    url: Some(format!("https://example.com/conc/{i}")),
                    title: format!("Concurrency Article {i}"),
                    body_text: format!("Body text for concurrency search item {i}"),
                    ..Default::default()
                })
                .collect();
            db::upsert_articles_batch(
                &conn,
                feed_id,
                &articles,
                false,
                &[],
                db::BatchErrorMode::FailFast,
            )
            .unwrap();
        }

        let state = Arc::new(McpState::new(McpConfig {
            db_path,
            models_dir: dir.path.join("models"),
            read_only: true,
        }));

        // Warm up the pool once, then run concurrent MCP reads and searches
        // alongside a periodic timer on a single-threaded Tokio runtime.
        let ticks = Arc::new(AtomicUsize::new(0));
        let ticks_clone = Arc::clone(&ticks);
        let timer_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(2));
            for _ in 0..10 {
                interval.tick().await;
                ticks_clone.fetch_add(1, Ordering::Relaxed);
            }
        });

        let mut handles = Vec::new();
        for i in 0..16 {
            let st = Arc::clone(&state);
            handles.push(tokio::spawn(async move {
                let req = if i % 2 == 0 {
                    json!({
                        "jsonrpc": "2.0",
                        "id": i + 1,
                        "method": "tools/call",
                        "params": { "name": "list_articles", "arguments": { "limit": 20 } }
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": i + 1,
                        "method": "tools/call",
                        "params": {
                            "name": "search_articles",
                            "arguments": { "query": "concurrency", "mode": "exact", "limit": 10 }
                        }
                    })
                };
                let resp = handle_value_message(&st, &req).await.unwrap();
                assert_eq!(resp["result"]["isError"], false);
            }));
        }

        for h in handles {
            h.await.unwrap();
        }
        timer_task.await.unwrap();
        assert_eq!(ticks.load(Ordering::Relaxed), 10);
    }

    #[tokio::test]
    async fn read_only_mcp_state_uses_query_only_pool_rejects_writes_and_reports_missing_db() {
        let dir = TempDir::new("mcp-ro-isolation");
        let missing_path = dir.path.join("does-not-exist.db");
        let missing_state = McpState::new(McpConfig {
            db_path: missing_path.clone(),
            models_dir: dir.path.join("models"),
            read_only: true,
        });

        // Missing DB returns the exact runtime error message and does not create a file.
        let resp = handle_value_message(
            &missing_state,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "list_feeds", "arguments": {} }
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp["result"]["isError"], true);
        let err_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(
            err_text.contains(&format!("no Papr database at {}", missing_path.display())),
            "unexpected missing-db error: {err_text}"
        );
        assert!(!missing_path.exists());

        // Write tools are rejected with -32001 before touching the DB.
        let write_resp = handle_value_message(
            &missing_state,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "mark_articles",
                    "arguments": { "state": "read", "ids": [1] }
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(write_resp["error"]["code"], JSONRPC_READ_ONLY_DENIED);

        // Once the DB exists, a read-only McpState lazily opens a read-only DbPool
        // with PRAGMA query_only = 1.
        let db_path = dir.path.join("existing.db");
        {
            let _ = db::open(&db_path).unwrap();
        }
        let ro_state = McpState::new(McpConfig {
            db_path,
            models_dir: dir.path.join("models"),
            read_only: true,
        });
        let list_resp = handle_value_message(
            &ro_state,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "list_feeds", "arguments": {} }
            }),
        )
        .await
        .unwrap();
        assert_eq!(list_resp["result"]["isError"], false);

        let pool = ro_state.db_pool().await.unwrap();
        assert!(pool.is_read_only());
        let query_only: i64 = pool
            .read(|conn| {
                conn.pragma_query_value(None, "query_only", |r| r.get(0))
                    .unwrap()
            })
            .await;
        assert_eq!(query_only, 1);
    }

    #[tokio::test]
    async fn mark_articles_handles_all_six_states_duplicates_missing_unchanged_and_large_chunks() {
        let dir = TempDir::new("mcp-mark-batch");
        let db_path = dir.path.join("batch.db");
        let mut inserted_ids = Vec::with_capacity(605);
        {
            let conn = db::open(&db_path).unwrap();
            let feed_id = db::insert_feed(
                &conn,
                "https://example.com/feed.xml",
                Some("https://example.com"),
                "Batch Feed",
                None,
                crate::models::SourceType::Rss,
                None,
            )
            .unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..605 {
                let art = db::NewArticle {
                    guid: format!("guid-{i}"),
                    title: format!("Article {i}"),
                    url: Some(format!("https://example.com/{i}")),
                    author: None,
                    published_at: Some("2026-04-10T10:00:00Z".into()),
                    summary: Some("summary".into()),
                    content_html: Some("<p>body</p>".into()),
                    body_text: "body".into(),
                    image_url: None,
                    enclosures: Vec::new(),
                    ..Default::default()
                };
                db::upsert_article(&tx, feed_id, &art, false, &[]).unwrap();
                let id: i64 = tx
                    .query_row(
                        "SELECT id FROM articles WHERE guid = ?1",
                        params![format!("guid-{i}")],
                        |r| r.get(0),
                    )
                    .unwrap();
                inserted_ids.push(id);
            }
            tx.commit().unwrap();
        }

        let state = McpState::new(McpConfig {
            db_path: db_path.clone(),
            models_dir: dir.path.join("models"),
            read_only: false,
        });

        let a0 = inserted_ids[0];
        let a1 = inserted_ids[1];
        let missing = 999_999_999i64;

        // 1. All 6 states + duplicate + missing + unchanged semantics on small set.
        for (st, expected_first, expected_second) in [
            ("read", "read", "unchanged"),
            ("unread", "unread", "unchanged"),
            ("star", "star", "unchanged"),
            ("unstar", "unstar", "unchanged"),
            ("later", "later", "unchanged"),
            ("unlater", "unlater", "unchanged"),
        ] {
            let out = tool_mark_articles(
                &state,
                &json!({ "state": st, "ids": [a0, missing, a0, a1] }),
            )
            .await
            .unwrap();
            let results = out["results"].as_array().unwrap();
            assert_eq!(results.len(), 4);
            assert_eq!(results[0], json!({ "id": a0, "status": expected_first }));
            assert_eq!(results[1], json!({ "id": missing, "status": "not_found" }));
            assert_eq!(results[2], json!({ "id": a0, "status": expected_second }));
            assert_eq!(results[3], json!({ "id": a1, "status": expected_first }));
        }

        // 2. Chunked batch exceeding 500 IDs (605 existing + missing + duplicate).
        let mut large_ids = inserted_ids.clone();
        large_ids.push(missing);
        large_ids.push(a0);
        let out = tool_mark_articles(&state, &json!({ "state": "read", "ids": large_ids }))
            .await
            .unwrap();
        let results = out["results"].as_array().unwrap();
        assert_eq!(results.len(), 607);
        assert_eq!(results[0], json!({ "id": a0, "status": "read" }));
        assert_eq!(
            results[604],
            json!({ "id": inserted_ids[604], "status": "read" })
        );
        assert_eq!(
            results[605],
            json!({ "id": missing, "status": "not_found" })
        );
        assert_eq!(results[606], json!({ "id": a0, "status": "unchanged" }));

        // 3. Re-marking all as read returns unchanged for every existing ID (no-op update path).
        let out_again =
            tool_mark_articles(&state, &json!({ "state": "read", "ids": inserted_ids }))
                .await
                .unwrap();
        assert!(out_again["results"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "unchanged"));

        // Verify DB state directly.
        let conn = db::open(&db_path).unwrap();
        let read_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles WHERE is_read = 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(read_count, 605);
    }

    #[tokio::test]
    async fn list_articles_and_feed_resource_respect_timeline_summary_max_articles() {
        let dir = TempDir::new("timeline-limit");
        let db_path = dir.path.join("papr.db");
        let feed_id = {
            let conn = db::open(&db_path).unwrap();
            let feed_id = db::insert_feed(
                &conn,
                "https://example.com/synthetic-feed.xml",
                Some("https://example.com"),
                "Synthetic Feed",
                None,
                crate::models::SourceType::Rss,
                None,
            )
            .unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..140 {
                tx.execute(
                    "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read, is_starred)
                     VALUES (?1, ?2, ?3, ?4, '', datetime('now', ?5), 0, 0)",
                    params![
                        feed_id,
                        format!("mcp-synth-{i}"),
                        format!("Synthetic Article {i}"),
                        format!("Synthetic body {i}"),
                        format!("-{i} minutes"),
                    ],
                )
                .unwrap();
            }
            tx.commit().unwrap();
            feed_id
        };

        let state = McpState::new(McpConfig {
            db_path: db_path.clone(),
            models_dir: dir.path.join("models"),
            read_only: true,
        });

        // 1. Unset setting falls back to default (50) for both list_articles and papr://feed/{id}.
        let responses = run_requests(
            &state,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": {} }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "resources/read",
                    "params": { "uri": format!("papr://feed/{feed_id}") }
                }),
            ],
        )
        .await;
        let default_list = parse_tool_payload(&responses[0]);
        assert_eq!(default_list["limit"], 50);
        assert_eq!(default_list["returned"], 50);

        let default_resource: Value = serde_json::from_str(
            responses[1]["result"]["contents"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(default_resource["limit"], 50);
        assert_eq!(default_resource["returned"], 50);

        // 2. Setting 20 applies to both list_articles and papr://feed/{id}.
        {
            let conn = db::open(&db_path).unwrap();
            db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, "20").unwrap();
        }
        let responses = run_requests(
            &state,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 21,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": {} }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 22,
                    "method": "resources/read",
                    "params": { "uri": format!("papr://feed/{feed_id}") }
                }),
            ],
        )
        .await;
        let list20 = parse_tool_payload(&responses[0]);
        assert_eq!(list20["limit"], 20);
        assert_eq!(list20["returned"], 20);

        let res20: Value = serde_json::from_str(
            responses[1]["result"]["contents"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(res20["limit"], 20);
        assert_eq!(res20["returned"], 20);

        // 3. Setting 80 applies to list_articles, while papr://feed/{id} is capped at
        // FEED_RESOURCE_MAX_LIMIT (50); explicit limit still overrides list_articles.
        {
            let conn = db::open(&db_path).unwrap();
            db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, "80").unwrap();
        }
        let responses = run_requests(
            &state,
            &[
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": {} }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "resources/read",
                    "params": { "uri": format!("papr://feed/{feed_id}") }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": { "limit": 12 } }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": { "limit": 999 } }
                }),
            ],
        )
        .await;
        let list80 = parse_tool_payload(&responses[0]);
        assert_eq!(list80["limit"], 80);
        assert_eq!(list80["returned"], 80);

        let res80: Value = serde_json::from_str(
            responses[1]["result"]["contents"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(res80["limit"], FEED_RESOURCE_MAX_LIMIT);
        assert_eq!(res80["returned"], FEED_RESOURCE_MAX_LIMIT);

        let explicit12 = parse_tool_payload(&responses[2]);
        assert_eq!(explicit12["limit"], 12);
        assert_eq!(explicit12["returned"], 12);

        let explicit_clamped = parse_tool_payload(&responses[3]);
        assert_eq!(explicit_clamped["limit"], 200);
        assert_eq!(explicit_clamped["returned"], 140);

        // 4. Setting 120 works beyond the previous 30 cap.
        {
            let conn = db::open(&db_path).unwrap();
            db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, "120").unwrap();
        }
        let responses = run_requests(
            &state,
            &[json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": { "name": "list_articles", "arguments": {} }
            })],
        )
        .await;
        let list120 = parse_tool_payload(&responses[0]);
        assert_eq!(list120["limit"], 120);
        assert_eq!(list120["returned"], 120);

        // 5. Out-of-range / invalid settings are safely clamped or fall back to default.
        for (raw, expected_limit) in [("0", 10), ("999", 200), ("abc", 50)] {
            {
                let conn = db::open(&db_path).unwrap();
                db::set_setting(&conn, db::SETTING_TIMELINE_SUMMARY_MAX_ARTICLES, raw).unwrap();
            }
            let responses = run_requests(
                &state,
                &[json!({
                    "jsonrpc": "2.0",
                    "id": 8,
                    "method": "tools/call",
                    "params": { "name": "list_articles", "arguments": {} }
                })],
            )
            .await;
            let payload = parse_tool_payload(&responses[0]);
            assert_eq!(payload["limit"], expected_limit, "raw setting={raw}");
        }
    }
}
