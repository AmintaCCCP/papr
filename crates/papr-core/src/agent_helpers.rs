//! Shared database, query, HTTP, and formatting helpers used by both the
//! headless agent CLI (`papr-cli`) and the MCP server (`papr_core::mcp`).

use std::path::Path;
use std::time::Duration;

use rusqlite::{params, Connection};

use crate::db;
use crate::error::{AppError, AppResult};
use crate::ingestion::fetch;
use crate::models::{ArticleDetail, ArticleQuery, ArticleSummary, Highlight, TriageFilter};

/// A SQLite `LIMIT` of a negative value means "no limit" and zero returns
/// nothing — both footguns for an agent that mistyped a flag. Clamp to `>= 1`.
pub fn clamp_limit(n: i64) -> i64 {
    n.max(1)
}

/// Pagination offsets below zero are meaningless; clamp to `>= 0`.
pub fn clamp_offset(n: i64) -> i64 {
    n.max(0)
}

/// Compact dot-separated state flags (`read`/`unread`, `star`, `later`) for an
/// article detail record.
pub fn detail_flags(a: &ArticleDetail) -> String {
    let mut v = vec![if a.is_read { "read" } else { "unread" }];
    if a.is_starred {
        v.push("star");
    }
    if a.read_later {
        v.push("later");
    }
    v.join(".")
}

/// Truncate on a char boundary, returning `(shown, total_chars, was_truncated)`.
pub fn truncate(text: &str, budget: usize) -> (String, usize, bool) {
    let total = text.chars().count();
    if total <= budget {
        return (text.to_string(), total, false);
    }
    let shown: String = text.chars().take(budget).collect();
    (shown, total, true)
}

/// Verify that a Papr SQLite database file already exists at `path`.
pub fn ensure_db(path: &Path) -> AppResult<()> {
    if path.exists() {
        return Ok(());
    }
    Err(AppError::other(format!(
        "no Papr database at {}",
        path.display()
    )))
}

/// Open an existing Papr database in read-only mode (no migrations).
pub fn open_ro(path: &Path) -> AppResult<Connection> {
    ensure_db(path)?;
    db::open_reader(path)
}

/// Open an existing Papr database in read-write mode (applying migrations).
pub fn open_rw(path: &Path) -> AppResult<Connection> {
    ensure_db(path)?;
    db::open(path)
}

/// Whether a table exists in `sqlite_master`. `open_ro` never migrates, so a
/// reader may be pointed at a database written by an older release.
pub fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n != 0)
    .unwrap_or(false)
}

/// Build the shared HTTP client used by CLI and MCP operations (same browser UA
/// and rustls TLS stack as the desktop feed fetcher, with bounded timeouts).
pub fn http_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(fetch::USER_AGENT)
        .use_rustls_tls()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| AppError::other(format!("http client: {e}")))
}

/// A `count(*)` mirroring a list query + unread filter, used when a pre-triage
/// database lacks the `article_triage` table.
pub fn count_articles(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
) -> AppResult<i64> {
    let unread = if unread_only { " AND is_read = 0" } else { "" };
    let (sql, param): (String, Option<i64>) = match query {
        ArticleQuery::All | ArticleQuery::Unread => (
            format!("SELECT count(*) FROM articles WHERE 1=1{unread}"),
            None,
        ),
        ArticleQuery::Starred => (
            format!("SELECT count(*) FROM articles WHERE is_starred = 1{unread}"),
            None,
        ),
        ArticleQuery::ReadLater => (
            format!("SELECT count(*) FROM articles WHERE read_later = 1{unread}"),
            None,
        ),
        ArticleQuery::Feed(id) => (
            format!("SELECT count(*) FROM articles WHERE feed_id = ?1{unread}"),
            Some(*id),
        ),
        ArticleQuery::Folder(id) => {
            let cte = db::folder_subtree_cte_sql("?1");
            (
                format!(
                    "SELECT count(*) FROM articles WHERE feed_id IN \
                     (SELECT id FROM feeds WHERE folder_id IN ({cte})){unread}"
                ),
                Some(*id),
            )
        }
        ArticleQuery::Tag(id) => (
            format!(
                "SELECT count(*) FROM articles WHERE id IN \
                 (SELECT article_id FROM article_tags WHERE tag_id = ?1){unread}"
            ),
            Some(*id),
        ),
        ArticleQuery::Topic(id) => (
            format!(
                "SELECT count(*) FROM articles WHERE id IN \
                 (SELECT article_id FROM topic_articles WHERE topic_id = ?1){unread}"
            ),
            Some(*id),
        ),
        ArticleQuery::AiDedup => (
            format!("SELECT count(*) FROM articles WHERE article_kind = 'ai_merged'{unread}"),
            None,
        ),
        ArticleQuery::SavedView(id) => {
            let Some(view) = db::get_saved_view(conn, *id)? else {
                return Ok(0);
            };
            let compiled = crate::saved_views::compile_to_sql(conn, &view.query_text)?;
            let (total, unread_cnt) = crate::saved_views::count_compiled(conn, &compiled)?;
            return Ok(if unread_only { unread_cnt } else { total });
        }
    };
    let count = match param {
        Some(p) => conn.query_row(&sql, [p], |r| r.get::<_, i64>(0))?,
        None => conn.query_row(&sql, [], |r| r.get::<_, i64>(0))?,
    };
    Ok(count)
}

/// List articles using the triage join when `article_triage` exists, falling
/// back to the plain `articles` query on pre-triage (v28) databases.
pub fn list_articles_compat(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    limit: i64,
    offset: i64,
    triage_filter: TriageFilter,
) -> AppResult<Vec<ArticleSummary>> {
    if table_exists(conn, "article_triage") {
        db::list_articles_with_triage(
            conn,
            query,
            unread_only,
            None,
            false,
            limit,
            offset,
            triage_filter,
        )
    } else {
        db::list_articles(conn, query, unread_only, None, false, limit, offset)
    }
}

/// List articles and their total count, using the triage join when
/// `article_triage` exists and falling back to plain listing + `count_articles`
/// on pre-triage (v28) databases.
///
/// Returns `Ok(None)` when the database lacks `article_triage` and the caller
/// requested a non-`All` triage slice, allowing callers to format their own
/// user-facing error message.
pub fn list_articles_with_total_compat(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    limit: i64,
    offset: i64,
    triage_filter: TriageFilter,
) -> AppResult<Option<(Vec<ArticleSummary>, i64)>> {
    let has_triage = table_exists(conn, "article_triage");
    if !has_triage && triage_filter != TriageFilter::All {
        return Ok(None);
    }
    if has_triage {
        let rows = db::list_articles_with_triage(
            conn,
            query,
            unread_only,
            None,
            false,
            limit,
            offset,
            triage_filter,
        )?;
        let total = db::count_articles_with_triage(conn, query, unread_only, triage_filter)?;
        Ok(Some((rows, total)))
    } else {
        let rows = db::list_articles(conn, query, unread_only, None, false, limit, offset)?;
        let total = count_articles(conn, query, unread_only)?;
        Ok(Some((rows, total)))
    }
}

/// List highlights for a single article when `article_id` is `Some`, or all
/// highlights across the library when `None`.
pub fn list_highlights_opt(
    conn: &Connection,
    article_id: Option<i64>,
) -> AppResult<Vec<Highlight>> {
    match article_id {
        Some(id) => db::list_highlights(conn, id),
        None => Ok(db::list_all_highlights(conn)?
            .into_iter()
            .map(|h| h.highlight)
            .collect()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::NewArticle;
    use crate::models::SourceType;
    use tempfile::NamedTempFile;

    #[test]
    fn clamps_limit_and_offset() {
        assert_eq!(clamp_limit(-5), 1);
        assert_eq!(clamp_limit(0), 1);
        assert_eq!(clamp_limit(25), 25);
        assert_eq!(clamp_offset(-10), 0);
        assert_eq!(clamp_offset(0), 0);
        assert_eq!(clamp_offset(12), 12);
    }

    #[test]
    fn truncates_on_char_boundary() {
        let (shown, total, cut) = truncate("hello", 10);
        assert_eq!((shown.as_str(), total, cut), ("hello", 5, false));

        let (shown, total, cut) = truncate("你好世界!", 3);
        assert_eq!((shown.as_str(), total, cut), ("你好世", 5, true));
    }

    #[test]
    fn ensure_db_checks_existence() {
        let missing = Path::new("/nonexistent/papr-agent-helpers-test.db");
        assert!(ensure_db(missing).is_err());

        let tmp = NamedTempFile::new().unwrap();
        assert!(ensure_db(tmp.path()).is_ok());
    }

    #[test]
    fn count_triage_compat_and_highlights_work_end_to_end() {
        let tmp = NamedTempFile::new().unwrap();
        let conn = open_rw(tmp.path()).unwrap();
        assert!(table_exists(&conn, "articles"));
        assert!(table_exists(&conn, "article_triage"));
        assert!(!table_exists(&conn, "no_such_table_xyz"));

        let feed_id = db::insert_feed(
            &conn,
            "https://example.com/feed.xml",
            None,
            "Example",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let a1 = NewArticle {
            guid: "g1".into(),
            title: "First".into(),
            url: Some("https://example.com/1".into()),
            ..Default::default()
        };
        db::upsert_article(&conn, feed_id, &a1, false, &[]).unwrap();

        assert_eq!(count_articles(&conn, &ArticleQuery::All, true).unwrap(), 1);
        assert_eq!(
            count_articles(&conn, &ArticleQuery::Feed(feed_id), false).unwrap(),
            1
        );

        let (rows, total) = list_articles_with_total_compat(
            &conn,
            &ArticleQuery::All,
            true,
            10,
            0,
            TriageFilter::All,
        )
        .unwrap()
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(total, 1);

        let article_id = rows[0].id;
        db::insert_highlight(
            &conn,
            &db::NewHighlight {
                article_id,
                quote: "quoted text",
                note: "a note",
                color: "yellow",
                prefix: "",
                suffix: "",
                text_offset: 0,
            },
        )
        .unwrap();

        assert_eq!(
            list_highlights_opt(&conn, Some(article_id)).unwrap().len(),
            1
        );
        assert_eq!(list_highlights_opt(&conn, None).unwrap().len(), 1);

        // Test list_articles_compat while article_triage is present.
        assert_eq!(
            list_articles_compat(&conn, &ArticleQuery::All, true, 10, 0, TriageFilter::All)
                .unwrap()
                .len(),
            1
        );

        // Simulate a pre-triage database by dropping article_triage:
        // non-All triage slices return Ok(None) and count_articles still works.
        conn.execute("DROP TABLE article_triage", []).unwrap();
        assert!(!table_exists(&conn, "article_triage"));
        assert!(list_articles_with_total_compat(
            &conn,
            &ArticleQuery::All,
            true,
            10,
            0,
            TriageFilter::Pick,
        )
        .unwrap()
        .is_none());
        assert_eq!(count_articles(&conn, &ArticleQuery::All, true).unwrap(), 1);
    }

    #[test]
    fn count_articles_for_folder_includes_descendants() {
        let tmp = NamedTempFile::new().unwrap();
        let conn = db::open(tmp.path()).unwrap();
        let root = db::create_folder_with_parent(&conn, "Tech", None).unwrap();
        let child = db::create_folder_with_parent(&conn, "Rust", Some(root)).unwrap();
        let other = db::create_folder_with_parent(&conn, "Other", None).unwrap();

        let f_root = db::insert_feed(
            &conn,
            "https://root.example/rss",
            None,
            "Root",
            None,
            SourceType::Rss,
            Some(root),
        )
        .unwrap();
        let f_child = db::insert_feed(
            &conn,
            "https://child.example/rss",
            None,
            "Child",
            None,
            SourceType::Rss,
            Some(child),
        )
        .unwrap();
        let f_other = db::insert_feed(
            &conn,
            "https://other.example/rss",
            None,
            "Other",
            None,
            SourceType::Rss,
            Some(other),
        )
        .unwrap();

        for (fid, guid, is_read) in [
            (f_root, "r1", 0),
            (f_child, "c1", 0),
            (f_child, "c2", 1),
            (f_other, "o1", 0),
        ] {
            db::upsert_article(
                &conn,
                fid,
                &NewArticle {
                    guid: guid.into(),
                    title: guid.into(),
                    ..Default::default()
                },
                false,
                &[],
            )
            .unwrap();
            if is_read == 1 {
                conn.execute(
                    "UPDATE articles SET is_read = 1 WHERE feed_id = ?1 AND guid = ?2",
                    params![fid, guid],
                )
                .unwrap();
            }
        }

        assert_eq!(
            count_articles(&conn, &ArticleQuery::Folder(root), false).unwrap(),
            3
        );
        assert_eq!(
            count_articles(&conn, &ArticleQuery::Folder(root), true).unwrap(),
            2
        );
        assert_eq!(
            count_articles(&conn, &ArticleQuery::Folder(child), false).unwrap(),
            2
        );
    }
}
