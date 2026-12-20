//! End-to-end integration tests for `papr mcp` (stdio JSON-RPC 2.0 server)
//! and `papr setup` (MCP client config generation and repair).

use papr_core::db::{self, NewArticle, NewHighlight, TopicWrite};
use papr_core::models::SourceType;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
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
            "papr-mcp-itest-{prefix}-{}-{seq}",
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

struct SeededDb {
    _dir: TempDir,
    db_path: PathBuf,
    feed_id: i64,
    article1_id: i64,
    article2_id: i64,
    briefing_id: i64,
    topic_id: i64,
    highlight_id: i64,
}

fn seed_db(prefix: &str) -> SeededDb {
    let dir = TempDir::new(prefix);
    let db_path = dir.join("papr.db");
    let conn = db::open(&db_path).expect("open & migrate test db");

    let folder_id = db::create_folder(&conn, "Engineering").unwrap();
    let feed_id = db::insert_feed(
        &conn,
        "https://example.com/feed.xml",
        Some("https://example.com"),
        "Rust Weekly",
        Some("Systems news"),
        SourceType::Rss,
        Some(folder_id),
    )
    .unwrap();

    // Long body (> 1500 chars) to test truncation & full=true escape hatch.
    let long_body = format!(
        "Rust MCP stdio servers enable local AI clients without daemons. {}",
        "Detailed architecture notes on SQLite WAL concurrency and JSON-RPC framing. ".repeat(40)
    );
    assert!(long_body.chars().count() > 2000);

    db::upsert_article(
        &conn,
        feed_id,
        &NewArticle {
            guid: "guid-1".into(),
            url: Some("https://example.com/rust-mcp".into()),
            title: "Building a Local MCP Server in Rust".into(),
            author: Some("Alice".into()),
            summary: Some("Local MCP over stdio".into()),
            content_html: Some(format!("<p>{long_body}</p>")),
            body_text: long_body,
            image_url: None,
            published_at: Some("2026-06-20T10:00:00Z".into()),
            enclosures: vec![],
            ..Default::default()
        },
        false,
        &[],
    )
    .unwrap();

    db::upsert_article(
        &conn,
        feed_id,
        &NewArticle {
            guid: "guid-2".into(),
            url: Some("https://example.com/sqlite-wal".into()),
            title: "SQLite WAL Mode Deep Dive".into(),
            author: Some("Bob".into()),
            summary: Some("WAL mode and busy_timeout".into()),
            content_html: Some("<p>SQLite WAL allows concurrent readers and writers.</p>".into()),
            body_text: "SQLite WAL allows concurrent readers and writers.".into(),
            image_url: None,
            published_at: Some("2026-06-19T09:00:00Z".into()),
            enclosures: vec![],
            ..Default::default()
        },
        false,
        &[],
    )
    .unwrap();

    let article1_id: i64 = conn
        .query_row("SELECT id FROM articles WHERE guid = 'guid-1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let article2_id: i64 = conn
        .query_row("SELECT id FROM articles WHERE guid = 'guid-2'", [], |r| {
            r.get(0)
        })
        .unwrap();

    let highlight_id = db::insert_highlight(
        &conn,
        &NewHighlight {
            article_id: article1_id,
            quote: "Rust MCP stdio servers enable local AI clients without daemons.",
            prefix: "",
            suffix: "",
            text_offset: 0,
            color: "yellow",
            note: "Key design insight",
        },
    )
    .unwrap();

    let briefing = db::save_ai_briefing(
        &conn,
        "Daily Engineering Briefing",
        "All Feeds",
        1,
        2,
        "## Highlights\n- Local MCP servers over stdio remove port conflicts.",
    )
    .unwrap();

    let topic_id = db::create_topic(
        &conn,
        &TopicWrite {
            name: "MCP & Agents",
            description: "Model Context Protocol news",
            color: "clay",
            seed_tags: &["mcp".to_string(), "rust".to_string()],
            muted_tags: &[],
            threshold: 0.60,
            pinned: true,
        },
    )
    .unwrap();

    SeededDb {
        _dir: dir,
        db_path,
        feed_id,
        article1_id,
        article2_id,
        briefing_id: briefing.id,
        topic_id,
        highlight_id,
    }
}

struct McpClient {
    child: Child,
    reader: BufReader<std::process::ChildStdout>,
}

impl McpClient {
    fn spawn(db_path: &Path, extra_args: &[&str]) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_papr"));
        cmd.arg("--db").arg(db_path).arg("mcp").args(extra_args);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn papr mcp");
        let stdout = child.stdout.take().unwrap();
        Self {
            child,
            reader: BufReader::new(stdout),
        }
    }

    fn send_raw(&mut self, line: &str) {
        let stdin = self.child.stdin.as_mut().unwrap();
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    fn request(&mut self, id: i64, method: &str, params: Value) -> Value {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.send_raw(&serde_json::to_string(&msg).unwrap());
        self.read_response()
    }

    fn notify(&mut self, method: &str, params: Value) {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_raw(&serde_json::to_string(&msg).unwrap());
    }

    fn read_response(&mut self) -> Value {
        let mut line = String::new();
        let n = self.reader.read_line(&mut line).unwrap();
        assert!(n > 0, "unexpected EOF waiting for JSON-RPC response");
        serde_json::from_str(line.trim()).unwrap_or_else(|e| {
            panic!("stdout line was not valid JSON-RPC: {e}\nline: {line:?}")
        })
    }

    fn close(mut self) -> (std::process::ExitStatus, String) {
        drop(self.child.stdin.take());
        let status = self.child.wait().unwrap();
        let mut stderr = String::new();
        if let Some(mut err) = self.child.stderr.take() {
            use std::io::Read;
            let _ = err.read_to_string(&mut stderr);
        }
        (status, stderr)
    }
}

fn parse_tool_json(resp: &Value) -> Value {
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

#[test]
fn stdio_handshake_tool_listing_and_read_only_enforcement() {
    let seeded = seed_db("ro");
    let mut client = McpClient::spawn(&seeded.db_path, &["--read-only"]);

    // 1. Initialize handshake
    let init = client.request(
        1,
        "initialize",
        json!({
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "1.0.0" }
        }),
    );
    assert_eq!(init["jsonrpc"], "2.0");
    assert_eq!(init["id"], 1);
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "papr");
    assert!(init["result"]["capabilities"]["tools"].is_object());
    assert!(init["result"]["capabilities"]["resources"].is_object());

    // 2. Notification produces no response; ping immediately follows and matches id 2.
    client.notify("notifications/initialized", json!({}));
    let ping = client.request(2, "ping", json!({}));
    assert_eq!(ping["id"], 2);
    assert_eq!(ping["result"], json!({}));

    // 3. tools/list in read-only mode omits all write tools and provides strict JSON schemas.
    let tools_resp = client.request(3, "tools/list", json!({}));
    let tools = tools_resp["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for expected in [
        "list_feeds",
        "list_articles",
        "read_article",
        "search_articles",
        "related_articles",
        "list_topics",
        "get_topic_health",
        "get_topic_timeline",
        "list_briefings",
        "get_briefing",
        "list_highlights",
        "list_tags",
        "get_stats",
    ] {
        assert!(names.contains(&expected), "missing read tool {expected}");
    }
    for forbidden in [
        "mark_articles",
        "create_highlight",
        "attach_tag",
        "refresh_feeds",
    ] {
        assert!(
            !names.contains(&forbidden),
            "write tool {forbidden} must be omitted in read-only mode"
        );
    }
    for t in tools {
        assert_eq!(t["inputSchema"]["type"], "object");
        assert_eq!(t["inputSchema"]["additionalProperties"], false);
        assert_eq!(t["annotations"]["readOnlyHint"], true);
    }

    // 4. Calling a write tool in read-only mode returns a JSON-RPC error and does NOT mutate DB.
    let denied = client.request(
        4,
        "tools/call",
        json!({
            "name": "mark_articles",
            "arguments": { "state": "read", "ids": [seeded.article1_id] }
        }),
    );
    assert_eq!(denied["id"], 4);
    assert_eq!(denied["error"]["code"], -32001);
    assert!(denied["error"]["message"]
        .as_str()
        .unwrap()
        .contains("read-only"));

    // Verify DB was untouched.
    let conn = db::open_reader(&seeded.db_path).unwrap();
    assert!(!db::get_article(&conn, seeded.article1_id).unwrap().is_read);

    // 5. Malformed JSON returns parse error (-32700) without crashing the loop.
    client.send_raw("{not-valid-json");
    let parse_err = client.read_response();
    assert_eq!(parse_err["error"]["code"], -32700);

    // 6. Unknown method returns -32601.
    let unknown = client.request(5, "nonexistent/method", json!({}));
    assert_eq!(unknown["error"]["code"], -32601);

    let (status, _stderr) = client.close();
    assert!(status.success(), "papr mcp should exit 0 on EOF");
}

#[test]
fn read_tools_and_resources_return_accurate_data() {
    let seeded = seed_db("reads");
    // Default (no flags) must also be read-only.
    let mut client = McpClient::spawn(&seeded.db_path, &[]);

    // list_feeds
    let feeds = parse_tool_json(&client.request(
        1,
        "tools/call",
        json!({ "name": "list_feeds" }),
    ));
    assert_eq!(feeds["feed_count"], 1);
    assert_eq!(feeds["total_unread"], 2);
    assert_eq!(feeds["by_folder"]["Engineering"][0]["id"], seeded.feed_id);

    // list_articles
    let articles = parse_tool_json(&client.request(
        2,
        "tools/call",
        json!({ "name": "list_articles", "arguments": { "feed_id": seeded.feed_id } }),
    ));
    assert_eq!(articles["total"], 2);
    assert_eq!(articles["returned"], 2);

    // read_article (default truncated)
    let trunc = parse_tool_json(&client.request(
        3,
        "tools/call",
        json!({ "name": "read_article", "arguments": { "id": seeded.article1_id } }),
    ));
    assert_eq!(trunc["id"], seeded.article1_id);
    assert_eq!(trunc["truncated"], true);
    assert!(trunc["total_chars"].as_u64().unwrap() > 2000);
    assert!(trunc["text"].as_str().unwrap().chars().count() <= 1500);

    // read_article (full=true)
    let full = parse_tool_json(&client.request(
        4,
        "tools/call",
        json!({ "name": "read_article", "arguments": { "id": seeded.article1_id, "full": true } }),
    ));
    assert_eq!(full["truncated"], false);
    assert!(full["text"].as_str().unwrap().chars().count() > 2000);

    // search_articles (exact)
    let search = parse_tool_json(&client.request(
        5,
        "tools/call",
        json!({ "name": "search_articles", "arguments": { "query": "Deep Dive", "mode": "exact" } }),
    ));
    assert_eq!(search["count"], 1);
    assert_eq!(search["matches"][0]["id"], seeded.article2_id);

    // list_briefings & get_briefing
    let briefings = parse_tool_json(&client.request(
        6,
        "tools/call",
        json!({ "name": "list_briefings" }),
    ));
    assert_eq!(briefings["count"], 1);
    assert_eq!(briefings["briefings"][0]["id"], seeded.briefing_id);

    let briefing = parse_tool_json(&client.request(
        7,
        "tools/call",
        json!({ "name": "get_briefing", "arguments": { "id": seeded.briefing_id } }),
    ));
    assert_eq!(briefing["title"], "Daily Engineering Briefing");
    assert!(briefing["content"]
        .as_str()
        .unwrap()
        .contains("Local MCP servers"));

    // list_highlights
    let highlights = parse_tool_json(&client.request(
        8,
        "tools/call",
        json!({ "name": "list_highlights", "arguments": { "article_id": seeded.article1_id } }),
    ));
    assert_eq!(highlights["count"], 1);
    assert_eq!(highlights["highlights"][0]["id"], seeded.highlight_id);

    // list_topics
    let topics = parse_tool_json(&client.request(
        9,
        "tools/call",
        json!({ "name": "list_topics" }),
    ));
    assert_eq!(topics["count"], 1);
    assert_eq!(topics["topics"][0]["id"], seeded.topic_id);

    // resources/list & resources/read
    let res_list = client.request(10, "resources/list", json!({}));
    let uris: Vec<&str> = res_list["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert!(uris.contains(&"papr://overview"));
    assert!(uris.contains(&"papr://briefings/latest"));

    let overview_resp = client.request(
        11,
        "resources/read",
        json!({ "uri": "papr://overview" }),
    );
    let overview_json: Value =
        serde_json::from_str(overview_resp["result"]["contents"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(overview_json["stats"]["unread"], 2);
    assert_eq!(overview_json["stats"]["briefings"], 1);

    let article_res = client.request(
        12,
        "resources/read",
        json!({ "uri": format!("papr://article/{}", seeded.article2_id) }),
    );
    let article_json: Value =
        serde_json::from_str(article_res["result"]["contents"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(article_json["title"], "SQLite WAL Mode Deep Dive");

    let missing_res = client.request(
        13,
        "resources/read",
        json!({ "uri": "papr://does-not-exist" }),
    );
    assert_eq!(missing_res["error"]["code"], -32002);

    let (status, _) = client.close();
    assert!(status.success());
}

#[test]
fn allow_writes_mode_mutates_library_and_coexists_with_concurrent_writer() {
    let seeded = seed_db("writes");
    let mut client = McpClient::spawn(&seeded.db_path, &["--allow-writes"]);

    // tools/list includes write tools
    let tools_resp = client.request(1, "tools/list", json!({}));
    let names: Vec<&str> = tools_resp["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"mark_articles"));
    assert!(names.contains(&"create_highlight"));
    assert!(names.contains(&"attach_tag"));
    assert!(names.contains(&"refresh_feeds"));

    // Spawn a concurrent writer thread (simulating the open Papr desktop app)
    let concurrent_db = seeded.db_path.clone();
    let concurrent_article = seeded.article2_id;
    let writer_handle = std::thread::spawn(move || {
        let conn = db::open(&concurrent_db).expect("concurrent writer open");
        for i in 0..15 {
            db::set_read_later(&conn, concurrent_article, i % 2 == 0)
                .expect("concurrent write should not fail with SQLITE_BUSY");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    });

    // mark_articles
    let mark = parse_tool_json(&client.request(
        2,
        "tools/call",
        json!({
            "name": "mark_articles",
            "arguments": { "state": "read", "ids": [seeded.article1_id] }
        }),
    ));
    assert_eq!(mark["results"][0]["status"], "read");

    // create_highlight
    let created_hl = parse_tool_json(&client.request(
        3,
        "tools/call",
        json!({
            "name": "create_highlight",
            "arguments": {
                "article_id": seeded.article2_id,
                "quote": "SQLite WAL allows concurrent readers and writers.",
                "note": "Verified under contention",
                "color": "green"
            }
        }),
    ));
    assert!(created_hl["id"].as_i64().unwrap() > 0);

    // attach_tag by tag_name (auto-creates tag)
    let tagged = parse_tool_json(&client.request(
        4,
        "tools/call",
        json!({
            "name": "attach_tag",
            "arguments": {
                "article_id": seeded.article1_id,
                "tag_name": "mcp"
            }
        }),
    ));
    assert_eq!(tagged["attached"], true);

    writer_handle.join().expect("concurrent writer thread panicked");

    // Verify all mutations persisted cleanly.
    let conn = db::open_reader(&seeded.db_path).unwrap();
    let detail = db::get_article(&conn, seeded.article1_id).unwrap();
    assert!(detail.is_read);
    assert!(detail.tags.iter().any(|t| t.name == "mcp"));
    let hls = db::list_highlights(&conn, seeded.article2_id).unwrap();
    assert_eq!(hls.len(), 1);
    assert_eq!(hls[0].note, "Verified under contention");

    let (status, _) = client.close();
    assert!(status.success());
}

#[test]
fn setup_cursor_and_print_snippet() {
    let home = TempDir::new("setup-home");

    // 1. `--print` outputs valid JSON snippet with mcpServers.papr
    let print_out = Command::new(env!("CARGO_BIN_EXE_papr"))
        .env("HOME", &home.path)
        .args(["setup", "--print"])
        .output()
        .expect("run papr setup --print");
    assert!(print_out.status.success());
    let snippet: Value =
        serde_json::from_slice(&print_out.stdout).expect("setup --print should output JSON");
    assert!(snippet["mcpServers"]["papr"]["command"].is_string());
    assert_eq!(
        snippet["mcpServers"]["papr"]["args"],
        json!(["mcp", "--read-only"])
    );

    // 2. Pre-seed ~/.cursor/mcp.json with a stale binary path and a sibling server
    let cursor_dir = home.join(".cursor");
    std::fs::create_dir_all(&cursor_dir).unwrap();
    let cursor_cfg = cursor_dir.join("mcp.json");
    std::fs::write(
        &cursor_cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "existing": { "command": "foo", "args": [] },
                "papr": { "command": "/stale/path/papr", "args": ["mcp"] }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // 3. `papr setup --app cursor` repairs the stale path and preserves `existing`
    let setup_out = Command::new(env!("CARGO_BIN_EXE_papr"))
        .env("HOME", &home.path)
        .args(["setup", "--app", "cursor"])
        .output()
        .expect("run papr setup --app cursor");
    assert!(
        setup_out.status.success(),
        "setup failed: {}",
        String::from_utf8_lossy(&setup_out.stdout)
    );
    let updated: Value =
        serde_json::from_str(&std::fs::read_to_string(&cursor_cfg).unwrap()).unwrap();
    assert_eq!(updated["mcpServers"]["existing"]["command"], "foo");
    assert_ne!(updated["mcpServers"]["papr"]["command"], "/stale/path/papr");
    assert_eq!(
        updated["mcpServers"]["papr"]["args"],
        json!(["mcp", "--read-only"])
    );
}

#[test]
fn briefing_lookup_and_stats_cover_more_than_the_list_window() {
    let dir = TempDir::new("briefings");
    let db_path = dir.join("papr.db");
    let conn = db::open(&db_path).expect("open & migrate test db");
    let mut oldest_id = 0;
    for i in 0..105 {
        let b = db::save_ai_briefing(
            &conn,
            &format!("Briefing {i}"),
            "all",
            1,
            0,
            &format!("content {i}"),
        )
        .unwrap();
        if i == 0 {
            oldest_id = b.id;
        }
    }
    drop(conn);

    let mut client = McpClient::spawn(&db_path, &[]);
    let briefing = parse_tool_json(&client.request(
        1,
        "tools/call",
        json!({ "name": "get_briefing", "arguments": { "id": oldest_id } }),
    ));
    assert_eq!(briefing["id"], oldest_id);
    assert_eq!(briefing["title"], "Briefing 0");

    let stats = parse_tool_json(&client.request(
        2,
        "tools/call",
        json!({ "name": "get_stats" }),
    ));
    assert_eq!(stats["briefings"], 105);

    let (status, _) = client.close();
    assert!(status.success());
}
