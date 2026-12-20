//! End-to-end integration tests for `papr mcp --transport http` (Streamable HTTP).

use papr_core::db::{self, NewArticle};
use papr_core::models::SourceType;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

static TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "papr-mcp-http-itest-{prefix}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn join(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn seed_db(prefix: &str) -> (TempDir, PathBuf, i64) {
    let dir = TempDir::new(prefix);
    let db_path = dir.join("papr.db");
    let conn = db::open(&db_path).expect("open & migrate test db");
    let feed_id = db::insert_feed(
        &conn,
        "https://example.com/feed.xml",
        Some("https://example.com"),
        "Rust Weekly",
        Some("Systems news"),
        SourceType::Rss,
        None,
    )
    .unwrap();
    db::upsert_article(
        &conn,
        feed_id,
        &NewArticle {
            guid: "http-e2e-1".into(),
            url: Some("https://example.com/http-e2e-1".into()),
            title: "Papr MCP Streamable HTTP".into(),
            author: Some("Alice".into()),
            summary: Some("Local HTTP MCP server".into()),
            content_html: Some("<p>Connect AI clients over localhost HTTP.</p>".into()),
            body_text: "Connect AI clients over localhost HTTP.".into(),
            image_url: None,
            published_at: Some("2026-06-20T10:00:00Z".into()),
            enclosures: vec![],
            ..Default::default()
        },
        false,
        &[],
    )
    .unwrap();
    let article_id: i64 = conn
        .query_row(
            "SELECT id FROM articles WHERE guid = 'http-e2e-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    (dir, db_path, article_id)
}

fn spawn_http_mcp(db_path: &Path, extra_args: &[&str]) -> (ChildGuard, String) {
    let bin = env!("CARGO_BIN_EXE_papr");
    let mut cmd = Command::new(bin);
    cmd.arg("--db")
        .arg(db_path)
        .arg("mcp")
        .arg("--transport")
        .arg("http")
        .arg("--port")
        .arg("0");
    for arg in extra_args {
        cmd.arg(arg);
    }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn papr mcp --transport http");

    let stdout = child.stdout.take().expect("child stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .expect("read startup line from papr mcp --transport http");

    // Startup line format: "Papr MCP HTTP server listening on http://127.0.0.1:<port>/mcp (...)"
    let url = line
        .split_whitespace()
        .find(|tok| tok.starts_with("http://"))
        .unwrap_or_else(|| panic!("expected listening URL in startup output, got: {line:?}"))
        .to_string();

    (ChildGuard(child), url)
}

#[tokio::test]
async fn cli_http_transport_initialize_tools_and_origin_protection() {
    let (_dir, db_path, article_id) = seed_db("cli-http-ro");
    let (_child, url) = spawn_http_mcp(&db_path, &[]);
    assert!(url.ends_with("/mcp"));

    let client = reqwest::Client::new();

    // initialize
    let init_resp = client
        .post(&url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26", "capabilities": {} }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(init_resp.status(), reqwest::StatusCode::OK);
    let session_id = init_resp
        .headers()
        .get("mcp-session-id")
        .expect("Mcp-Session-Id header")
        .to_str()
        .unwrap()
        .to_string();
    let init_json: Value = init_resp.json().await.unwrap();
    assert_eq!(init_json["result"]["serverInfo"]["name"], "papr");

    // tools/list
    let tools_resp: Value = client
        .post(&url)
        .header("Mcp-Session-Id", &session_id)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = tools_resp["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"read_article"));
    assert!(!names.contains(&"mark_articles"));

    // tools/call
    let call_resp: Value = client
        .post(&url)
        .header("Mcp-Session-Id", &session_id)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "read_article",
                "arguments": { "id": article_id }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(call_resp["result"]["isError"], json!(false));
    assert!(call_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Papr MCP Streamable HTTP"));

    // Invalid Origin rejected with 403 Forbidden
    let bad_origin = client
        .post(&url)
        .header("Origin", "https://attacker.example")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "ping"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn cli_http_transport_allow_writes_mutates_database() {
    let (_dir, db_path, article_id) = seed_db("cli-http-rw");
    let (_child, url) = spawn_http_mcp(&db_path, &["--allow-writes"]);
    let client = reqwest::Client::new();

    let resp: Value = client
        .post(&url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "mark_articles",
                "arguments": { "state": "star", "ids": [article_id] }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp["result"]["isError"], json!(false));

    let conn = db::open_reader(&db_path).unwrap();
    let detail = db::get_article(&conn, article_id).unwrap();
    assert!(detail.is_starred);
}
