use papr_core::db::{self, DbPool, NewArticle, AUTO_PAUSE_FAILURE_THRESHOLD, REFRESH_OFF_MINUTES};
use papr_core::error::AppError;
use papr_core::ingestion::fetch::{self, classify_app_error, classify_status};
use papr_core::ingestion::refresh::{refresh_core, RefreshScope};
use papr_core::models::{FeedErrorClass, SourceType};
use reqwest::StatusCode;
use rusqlite::params;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const SAMPLE_RSS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Feed</title>
    <link>https://example.com</link>
    <description>Sample RSS</description>
    <item>
      <guid>item-1</guid>
      <title>Hello World</title>
      <link>https://example.com/1</link>
      <description>Body 1</description>
    </item>
  </channel>
</rss>"#;

type MockRouteResponse = (u16, Vec<(String, String)>, String);

async fn spawn_mock_http_server(routes: HashMap<String, MockRouteResponse>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let _loopback_guard = papr_core::ingestion::fetch::allow_test_loopback_addr(addr);
    let routes = Arc::new(routes);
    tokio::spawn(async move {
        let _guard = _loopback_guard;
        while let Ok((mut socket, _)) = listener.accept().await {
            let routes = Arc::clone(&routes);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let (status, headers, body) = routes
                    .get(path)
                    .cloned()
                    .unwrap_or_else(|| (404, Vec::new(), "not found".to_string()));
                let reason = StatusCode::from_u16(status)
                    .ok()
                    .and_then(|s| s.canonical_reason())
                    .unwrap_or("OK");
                let mut resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str("\r\n");
                resp.push_str(&body);
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });
    format!("http://{addr}")
}

fn open_temp_conn() -> (tempfile::TempDir, rusqlite::Connection) {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("papr.db")).unwrap();
    (dir, conn)
}

fn open_temp_pool() -> (tempfile::TempDir, DbPool) {
    let dir = tempfile::tempdir().unwrap();
    let pool = DbPool::open(&dir.path().join("papr.db")).unwrap();
    (dir, pool)
}

#[test]
fn error_classification_maps_http_and_transport_errors() {
    assert_eq!(
        classify_status(StatusCode::NOT_FOUND),
        Some(FeedErrorClass::NotFound)
    );
    assert_eq!(
        classify_status(StatusCode::GONE),
        Some(FeedErrorClass::Gone)
    );
    assert_eq!(
        classify_status(StatusCode::TOO_MANY_REQUESTS),
        Some(FeedErrorClass::RateLimited)
    );
    assert_eq!(
        classify_status(StatusCode::INTERNAL_SERVER_ERROR),
        Some(FeedErrorClass::ServerError)
    );
    assert_eq!(
        classify_status(StatusCode::BAD_GATEWAY),
        Some(FeedErrorClass::ServerError)
    );
    assert_eq!(
        classify_status(StatusCode::REQUEST_TIMEOUT),
        Some(FeedErrorClass::Timeout)
    );
    assert_eq!(classify_status(StatusCode::OK), None);

    assert_eq!(
        classify_app_error(&AppError::other(
            "TLS handshake failed: invalid peer certificate"
        )),
        FeedErrorClass::TlsError
    );
    assert_eq!(
        classify_app_error(&AppError::other("request timed out after 30s")),
        FeedErrorClass::Timeout
    );
    assert_eq!(
        classify_app_error(&AppError::other("connection reset by peer")),
        FeedErrorClass::NetworkError
    );
    assert_eq!(
        classify_app_error(&AppError::code("htmlNoItemsMatched")),
        FeedErrorClass::ParseError
    );
}

#[test]
fn migration_and_backoff_skip_due_until_retry_or_auto_pause() {
    let (_dir, conn) = open_temp_conn();
    let conn = &conn;
    {
        let feed_id = db::insert_feed(
            conn,
            "https://broken.example/feed.xml",
            None,
            "Broken Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        // Insert an article to verify auto-pause never deletes articles.
        let art = NewArticle {
            guid: "g1".to_string(),
            url: Some("https://broken.example/1".to_string()),
            title: "Keep me".to_string(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".to_string(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            duration_secs: None,
            transcript_url: None,
            transcript_type: None,
            chapters_url: None,
            chapters_json: None,
            comments_url: None,
        };
        db::upsert_article(conn, feed_id, &art, false, &[]).unwrap();

        // Defaults after migration.
        let feed = db::feed_by_id(conn, feed_id).unwrap().unwrap();
        assert_eq!(feed.consecutive_failures, 0);
        assert!(feed.last_success_at.is_none());
        assert!(feed.last_error_class.is_none());
        assert!(feed.next_retry_at.is_none());
        assert!(feed.auto_paused_at.is_none());

        // Exponential backoff increases delay on failures 1..4.
        let mut prev_delay = 0i64;
        for attempt in 1..AUTO_PAUSE_FAILURE_THRESHOLD {
            db::record_feed_failure(conn, feed_id, "HTTP 503", FeedErrorClass::ServerError)
                .unwrap();
            let f = db::feed_by_id(conn, feed_id).unwrap().unwrap();
            assert_eq!(f.consecutive_failures, attempt);
            assert_eq!(f.last_error_class.as_deref(), Some("server_error"));
            assert!(f.next_retry_at.is_some());
            assert!(f.auto_paused_at.is_none());

            let delay_min: i64 = conn
                .query_row(
                    "SELECT CAST(ROUND((julianday(next_retry_at) - julianday('now')) * 1440.0) AS INTEGER)
                     FROM feeds WHERE id = ?1",
                    params![feed_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(
                delay_min > prev_delay,
                "expected increasing delay: {delay_min} > {prev_delay}"
            );
            prev_delay = delay_min;

            // Backed-off feed is skipped in RefreshQueryScope::Due.
            conn.execute(
                "UPDATE feeds SET last_fetched_at = datetime('now', '-120 minutes') WHERE id = ?1",
                params![feed_id],
            )
            .unwrap();
            assert!(db::feeds_due_for_refresh(conn, 30).unwrap().is_empty());
            // Manual per-feed refresh bypasses backoff.
            assert_eq!(
                db::feeds_to_refresh_for_feed(conn, feed_id).unwrap().len(),
                1
            );
        }

        // Failure #5 reaches AUTO_PAUSE_FAILURE_THRESHOLD -> auto-paused.
        db::record_feed_failure(conn, feed_id, "HTTP 503", FeedErrorClass::ServerError).unwrap();
        let paused = db::feed_by_id(conn, feed_id).unwrap().unwrap();
        assert_eq!(paused.consecutive_failures, AUTO_PAUSE_FAILURE_THRESHOLD);
        assert!(paused.auto_paused_at.is_some());
        assert!(paused.next_retry_at.is_none());

        // Auto-paused feed is skipped in Due, still available for manual Feed scope.
        assert!(db::feeds_due_for_refresh(conn, 30).unwrap().is_empty());
        assert_eq!(
            db::feeds_to_refresh_for_feed(conn, feed_id).unwrap().len(),
            1
        );

        // Existing articles are preserved.
        let article_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE feed_id = ?1",
                params![feed_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(article_count, 1);

        // HTTP 410 Gone auto-pauses immediately on failure 1.
        let gone_id = db::insert_feed(
            conn,
            "https://gone.example/feed.xml",
            None,
            "Gone Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        db::record_feed_failure(conn, gone_id, "HTTP 410 Gone", FeedErrorClass::Gone).unwrap();
        let gone = db::feed_by_id(conn, gone_id).unwrap().unwrap();
        assert_eq!(gone.consecutive_failures, 1);
        assert_eq!(gone.last_error_class.as_deref(), Some("gone"));
        assert!(gone.auto_paused_at.is_some());
        assert!(db::feeds_due_for_refresh(conn, 30).unwrap().is_empty());

        // Successful fetch clears failure state and auto-pause.
        db::touch_feed(conn, feed_id).unwrap();
        let recovered = db::feed_by_id(conn, feed_id).unwrap().unwrap();
        assert_eq!(recovered.consecutive_failures, 0);
        assert!(recovered.fetch_error.is_none());
        assert!(recovered.last_error_class.is_none());
        assert!(recovered.next_retry_at.is_none());
        assert!(recovered.auto_paused_at.is_none());
        assert!(recovered.last_success_at.is_some());
    }
}

#[tokio::test]
async fn permanent_301_and_308_redirects_update_feed_url_and_respect_guards() {
    let mut routes = HashMap::new();
    routes.insert(
        "/old-301".to_string(),
        (
            301,
            vec![("Location".to_string(), "/new-301".to_string())],
            String::new(),
        ),
    );
    routes.insert(
        "/new-301".to_string(),
        (
            200,
            vec![(
                "Content-Type".to_string(),
                "application/rss+xml".to_string(),
            )],
            SAMPLE_RSS.to_string(),
        ),
    );
    routes.insert(
        "/old-308".to_string(),
        (
            308,
            vec![("Location".to_string(), "/new-308".to_string())],
            String::new(),
        ),
    );
    routes.insert(
        "/new-308".to_string(),
        (
            200,
            vec![(
                "Content-Type".to_string(),
                "application/rss+xml".to_string(),
            )],
            SAMPLE_RSS.to_string(),
        ),
    );
    routes.insert(
        "/temp-302".to_string(),
        (
            302,
            vec![("Location".to_string(), "/new-301".to_string())],
            String::new(),
        ),
    );
    routes.insert(
        "/gone-410".to_string(),
        (410, Vec::new(), "Gone".to_string()),
    );
    routes.insert(
        "/bad-xml".to_string(),
        (
            200,
            vec![("Content-Type".to_string(), "text/plain".to_string())],
            "not xml at all".to_string(),
        ),
    );

    let base = spawn_mock_http_server(routes).await;
    let (_dir, pool) = open_temp_pool();

    let base_for_seed = base.clone();
    let (id_301, id_308, id_302, id_410, id_bad_xml, id_collide) = pool
        .write(move |conn| {
            let folder_id = db::create_folder(conn, "Tech").unwrap();
            let id_301 = db::insert_feed(
                conn,
                &format!("{base_for_seed}/old-301"),
                None,
                "My Custom 301 Title",
                None,
                SourceType::Rss,
                Some(folder_id),
            )
            .unwrap();
            db::rename_feed(conn, id_301, "My Custom 301 Title").unwrap();

            let id_308 = db::insert_feed(
                conn,
                &format!("{base_for_seed}/old-308"),
                None,
                "Feed 308",
                None,
                SourceType::Rss,
                Some(folder_id),
            )
            .unwrap();

            let id_302 = db::insert_feed(
                conn,
                &format!("{base_for_seed}/temp-302"),
                None,
                "Feed 302",
                None,
                SourceType::Rss,
                None,
            )
            .unwrap();

            let id_410 = db::insert_feed(
                conn,
                &format!("{base_for_seed}/gone-410"),
                None,
                "Feed 410",
                None,
                SourceType::Rss,
                None,
            )
            .unwrap();

            let id_bad_xml = db::insert_feed(
                conn,
                &format!("{base_for_seed}/bad-xml"),
                None,
                "Bad XML",
                None,
                SourceType::Rss,
                None,
            )
            .unwrap();

            let id_collide = db::insert_feed(
                conn,
                "https://already-exists.example/rss",
                None,
                "Existing Target",
                None,
                SourceType::Rss,
                None,
            )
            .unwrap();

            (id_301, id_308, id_302, id_410, id_bad_xml, id_collide)
        })
        .await;

    let client = fetch::build_client(10, "none");
    refresh_core(&pool, &client, None, None, RefreshScope::All, |_| {})
        .await
        .unwrap();

    pool.write(move |conn| {
        let f301 = db::feed_by_id(conn, id_301).unwrap().unwrap();
        assert_eq!(f301.feed_url, format!("{base}/new-301"));
        assert_eq!(f301.title, "My Custom 301 Title");
        assert!(f301.folder_id.is_some());
        assert!(f301.last_success_at.is_some());

        let f308 = db::feed_by_id(conn, id_308).unwrap().unwrap();
        assert_eq!(f308.feed_url, format!("{base}/new-308"));
        assert!(f308.folder_id.is_some());

        // Temporary 302 must NOT rewrite feed_url.
        let f302 = db::feed_by_id(conn, id_302).unwrap().unwrap();
        assert_eq!(f302.feed_url, format!("{base}/temp-302"));

        // 410 Gone is classified as "gone" and auto-paused immediately.
        let f410 = db::feed_by_id(conn, id_410).unwrap().unwrap();
        assert_eq!(f410.last_error_class.as_deref(), Some("gone"));
        assert!(f410.auto_paused_at.is_some());

        // Invalid XML is classified as "parse_error".
        let fbad = db::feed_by_id(conn, id_bad_xml).unwrap().unwrap();
        assert_eq!(fbad.last_error_class.as_deref(), Some("parse_error"));
        assert_eq!(fbad.consecutive_failures, 1);

        // Collision guard: redirecting id_302 onto an already-subscribed URL is rejected.
        let updated = db::update_feed_url_on_permanent_redirect(
            conn,
            id_302,
            &format!("{base}/temp-302"),
            "https://already-exists.example/rss",
        )
        .unwrap();
        assert!(!updated);

        // Stale-edit guard: mismatched expected_old_url does not overwrite.
        let updated_stale = db::update_feed_url_on_permanent_redirect(
            conn,
            id_collide,
            "https://stale-old.example/rss",
            "https://brand-new.example/rss",
        )
        .unwrap();
        assert!(!updated_stale);
    })
    .await;
}

#[test]
fn feed_health_summary_classifies_buckets_and_excludes_ai_dedup() {
    let (_dir, conn) = open_temp_conn();
    let conn = &conn;
    {
        let folder_id = db::create_folder(conn, "News").unwrap();

        // 1. Failing + auto-paused feed
        let failing_id = db::insert_feed(
            conn,
            "https://failing.example/rss",
            None,
            "Failing Feed",
            None,
            SourceType::Rss,
            Some(folder_id),
        )
        .unwrap();
        db::record_feed_failure(conn, failing_id, "HTTP 410 Gone", FeedErrorClass::Gone).unwrap();

        // 2. Lagging feed (last_success_at 3 hours ago, interval 30m -> threshold max(90, 90) = 90m)
        let lagging_id = db::insert_feed(
            conn,
            "https://lagging.example/rss",
            None,
            "Lagging Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        conn.execute(
            "UPDATE feeds SET last_success_at = datetime('now', '-180 minutes'),
                              last_fetched_at = datetime('now', '-180 minutes')
             WHERE id = ?1",
            params![lagging_id],
        )
        .unwrap();

        // 3. Dormant feed (last article 45 days ago)
        let dormant_id = db::insert_feed(
            conn,
            "https://dormant.example/rss",
            None,
            "Dormant Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        db::touch_feed(conn, dormant_id).unwrap();
        conn.execute(
            "INSERT INTO articles (feed_id, guid, title, body_text, published_at, is_read)
             VALUES (?1, 'old-1', 'Old Post', 'body', datetime('now', '-45 days'), 1)",
            params![dormant_id],
        )
        .unwrap();

        // 4. High-noise feed (25 unread articles in last 7 days)
        let noisy_id = db::insert_feed(
            conn,
            "https://noisy.example/rss",
            None,
            "Noisy Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        db::touch_feed(conn, noisy_id).unwrap();
        for i in 0..25 {
            conn.execute(
                "INSERT INTO articles (feed_id, guid, title, body_text, published_at, is_read)
                 VALUES (?1, ?2, 'Post', 'body', datetime('now', '-1 days'), 0)",
                params![noisy_id, format!("n-{i}")],
            )
            .unwrap();
        }

        // 5. Hidden ai_dedup virtual source — must be excluded completely
        let dedup_id = db::insert_feed(
            conn,
            "papr-internal://ai-dedup/global",
            None,
            "AI Dedup",
            None,
            SourceType::AiDedup,
            None,
        )
        .unwrap();
        db::record_feed_failure(conn, dedup_id, "should be ignored", FeedErrorClass::Gone).unwrap();

        let summary_30 = db::get_feed_health_summary(conn, 30, 7, 20).unwrap();
        assert_eq!(summary_30.total_feeds, 4);
        assert_eq!(summary_30.counts.failing, 1);
        assert_eq!(summary_30.counts.auto_paused, 1);
        assert!(summary_30.counts.lagging >= 1);
        assert_eq!(summary_30.counts.dormant, 1);
        assert_eq!(summary_30.counts.high_noise, 1);
        assert!(summary_30.items.iter().all(|i| i.id != dedup_id));

        // Configurable 90-day dormant window excludes the 45-day dormant feed.
        let summary_90 = db::get_feed_health_summary(conn, 90, 7, 20).unwrap();
        assert_eq!(summary_90.counts.dormant, 0);

        // Bulk pause, resume, move, delete.
        assert_eq!(
            db::bulk_set_feeds_paused(conn, &[noisy_id], true).unwrap(),
            1
        );
        assert_eq!(
            db::feed_by_id(conn, noisy_id)
                .unwrap()
                .unwrap()
                .refresh_interval_min,
            Some(REFRESH_OFF_MINUTES)
        );
        assert_eq!(
            db::bulk_set_feeds_paused(conn, &[failing_id, noisy_id], false).unwrap(),
            2
        );
        let resumed_failing = db::feed_by_id(conn, failing_id).unwrap().unwrap();
        assert!(resumed_failing.auto_paused_at.is_none());
        assert_eq!(resumed_failing.consecutive_failures, 0);
        assert_eq!(
            db::feed_by_id(conn, noisy_id)
                .unwrap()
                .unwrap()
                .refresh_interval_min,
            None
        );

        assert_eq!(
            db::bulk_move_feeds(conn, &[lagging_id, dormant_id], Some(folder_id)).unwrap(),
            2
        );
        assert_eq!(
            db::feed_by_id(conn, lagging_id).unwrap().unwrap().folder_id,
            Some(folder_id)
        );

        let deleted = db::bulk_delete_feeds(conn, &[dormant_id, dedup_id]).unwrap();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].id, dormant_id);
        assert!(db::feed_by_id(conn, dormant_id).unwrap().is_none());
        assert!(db::feed_by_id(conn, dedup_id).unwrap().is_some());
    }
}
