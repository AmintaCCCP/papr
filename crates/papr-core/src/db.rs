//! SQLite data layer. One file holds feeds, articles, FTS5 index and settings.
//! All SQL lives here; commands call typed functions, never raw SQL.

use crate::error::{AppError, AppResult};
use crate::ingestion::rsshub;
use crate::models::*;
use rusqlite::functions::FunctionFlags;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use rusqlite_migration::{Migrations, M};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

/// Append-only schema migrations. Never edit a shipped migration — add a new one.
/// How many leading characters of an article's `body_text` form the list
/// "snippet". This single source of truth is shared by the list query (which
/// derives `ArticleSummary.snippet`) and the preview-translation command (which
/// translates the same slice), so the translated snippet always corresponds to
/// the original the list would otherwise show.
pub const PREVIEW_SNIPPET_CHARS: usize = 280;

static MIGRATIONS: LazyLock<Migrations> = LazyLock::new(|| {
    Migrations::new(vec![
        M::up(
            r#"
        CREATE TABLE folders (
            id        INTEGER PRIMARY KEY,
            name      TEXT NOT NULL,
            position  INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE feeds (
            id              INTEGER PRIMARY KEY,
            feed_url        TEXT NOT NULL UNIQUE,
            site_url        TEXT,
            title           TEXT NOT NULL,
            description     TEXT,
            favicon_url     TEXT,
            folder_id       INTEGER REFERENCES folders(id) ON DELETE SET NULL,
            source_type     TEXT NOT NULL DEFAULT 'rss',
            etag            TEXT,
            last_modified   TEXT,
            last_fetched_at TEXT,
            fetch_error     TEXT,
            created_at      TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE articles (
            id            INTEGER PRIMARY KEY,
            feed_id       INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
            guid          TEXT NOT NULL,
            url           TEXT,
            title         TEXT NOT NULL,
            author        TEXT,
            summary       TEXT,
            content_html  TEXT,
            extracted_html TEXT,
            body_text     TEXT NOT NULL DEFAULT '',
            image_url     TEXT,
            ai_summary    TEXT,
            published_at  TEXT,
            fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
            is_read       INTEGER NOT NULL DEFAULT 0,
            is_starred    INTEGER NOT NULL DEFAULT 0,
            read_later    INTEGER NOT NULL DEFAULT 0,
            UNIQUE(feed_id, guid)
        );

        CREATE INDEX idx_articles_feed      ON articles(feed_id);
        CREATE INDEX idx_articles_published ON articles(published_at DESC);
        CREATE INDEX idx_articles_unread    ON articles(is_read) WHERE is_read = 0;

        CREATE TABLE enclosures (
            id         INTEGER PRIMARY KEY,
            article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            url        TEXT NOT NULL,
            mime_type  TEXT,
            length     INTEGER
        );
        CREATE INDEX idx_enclosures_article ON enclosures(article_id);

        CREATE VIRTUAL TABLE articles_fts USING fts5(
            title, body, tokenize = 'porter unicode61'
        );

        -- Keep the FTS index in sync on delete; inserts are handled in code so
        -- that read-state updates do not trigger needless re-indexing.
        CREATE TRIGGER articles_fts_ad AFTER DELETE ON articles BEGIN
            DELETE FROM articles_fts WHERE rowid = old.id;
        END;

        CREATE TABLE settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
        ),
        // v2 — placeholder. An earlier sqlite-vec semantic-search schema was
        // removed; this keeps the version count aligned for databases that
        // already applied it. Search is keyword-only (FTS5).
        M::up("-- semantic search removed; search is FTS5 keyword-only"),
        // v3 — sync support: a remote item id per article plus a small queue
        // of local read/starred changes still to push to the sync server.
        M::up(
            r#"
            ALTER TABLE articles ADD COLUMN remote_id TEXT;
            CREATE TABLE sync_queue (
                article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                field      TEXT NOT NULL,
                value      INTEGER NOT NULL,
                PRIMARY KEY (article_id, field)
            );
            "#,
        ),
        // v4 — article tags: a flat label set plus an article↔tag join table.
        M::up(
            r#"
            CREATE TABLE tags (
                id        INTEGER PRIMARY KEY,
                name      TEXT NOT NULL UNIQUE,
                color     TEXT NOT NULL DEFAULT 'clay',
                position  INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE article_tags (
                article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                tag_id     INTEGER NOT NULL REFERENCES tags(id)     ON DELETE CASCADE,
                PRIMARY KEY (article_id, tag_id)
            );
            CREATE INDEX idx_article_tags_tag ON article_tags(tag_id);
            "#,
        ),
        // v5 — filter rules: keyword matches applied to incoming articles to
        // auto-skip noise, or auto mark-read / star them, at ingestion time.
        M::up(
            r#"
            CREATE TABLE rules (
                id         INTEGER PRIMARY KEY,
                name       TEXT NOT NULL,
                enabled    INTEGER NOT NULL DEFAULT 1,
                feed_id    INTEGER REFERENCES feeds(id) ON DELETE CASCADE,
                field      TEXT NOT NULL DEFAULT 'title',
                query      TEXT NOT NULL,
                action     TEXT NOT NULL DEFAULT 'skip',
                position   INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        ),
        // v6 — index over the effective article date the list sorts by,
        // COALESCE(published_at, fetched_at), so a dateless entry sorts by
        // when it was fetched instead of sinking below every dated article.
        // (Superseded by v12, which rebuilds this index over a `datetime()`-
        // normalised expression — see that migration for why.)
        M::up(
            "CREATE INDEX idx_articles_sort
             ON articles(COALESCE(published_at, fetched_at) DESC, id DESC);",
        ),
        // v7 — every date ordering now sorts on the effective date and uses
        // idx_articles_sort, so the original published_at-only index is dead
        // weight on each insert. Drop it.
        M::up("DROP INDEX idx_articles_published;"),
        // v8 — partial indexes mirroring idx_articles_unread for the other
        // two smart-view flags, so the Starred / Read-later sidebar counts
        // and list queries use a tiny index instead of a full table scan.
        M::up(
            "CREATE INDEX idx_articles_starred
                 ON articles(is_starred) WHERE is_starred = 1;
             CREATE INDEX idx_articles_readlater
                 ON articles(read_later) WHERE read_later = 1;",
        ),
        // v9 — index the article URL. FreshRSS reconciliation matches remote
        // items to local articles by URL (up to ~1000 lookups per sync) and
        // the dedup check tests URL existence per inserted article; both
        // full-scanned the table without this.
        M::up("CREATE INDEX idx_articles_url ON articles(url);"),
        // v10 — email-newsletter sources (feature F5). A newsletter is a
        // normal `feeds` row (source_type = 'newsletter') so it lists,
        // searches and retains like an RSS feed; this side-table holds the
        // IMAP connection details, keyed 1:1 by feed_id and cascade-deleted
        // with the feed. The app-password is stored in plaintext, the same
        // way FreshRSS sync credentials live in the `settings` table — the
        // database never leaves the user's machine.
        M::up(
            r#"
            CREATE TABLE newsletter_sources (
                feed_id   INTEGER PRIMARY KEY REFERENCES feeds(id) ON DELETE CASCADE,
                host      TEXT NOT NULL,
                port      INTEGER NOT NULL DEFAULT 993,
                username  TEXT NOT NULL,
                password  TEXT NOT NULL,
                folder    TEXT NOT NULL DEFAULT 'INBOX'
            );
            "#,
        ),
        // v11 — highlights / annotations layer (feature F7). Each highlight
        // pins a span of an article's rendered plain text. `text_offset` is
        // the character offset of the quote, and `prefix` / `suffix` carry a
        // short context window for robust re-anchoring when the rendered text
        // shifts (e.g. after full-text extraction replaces a feed snippet).
        // `note` is an optional user annotation; `color` is a palette key.
        M::up(
            r#"
            CREATE TABLE highlights (
                id          INTEGER PRIMARY KEY,
                article_id  INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                quote       TEXT NOT NULL,
                prefix      TEXT NOT NULL DEFAULT '',
                suffix      TEXT NOT NULL DEFAULT '',
                text_offset INTEGER NOT NULL DEFAULT 0,
                color       TEXT NOT NULL DEFAULT 'yellow',
                note        TEXT NOT NULL DEFAULT '',
                created_at  TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_highlights_article ON highlights(article_id);
            "#,
        ),
        // v12 — rebuild the article-sort index over the *normalised* effective
        // date. `published_at` is RFC 3339 (`2024-01-15T10:30:00+00:00`, the
        // `T`-separated form `to_rfc3339` writes) while `fetched_at` uses
        // SQLite's space-separated form (`2024-01-15 10:30:00`). The old index
        // (v6) ordered on the *raw* `COALESCE(published_at, fetched_at)`, so a
        // string `<` compared the two formats byte-for-byte — and the `T`
        // (0x54) sorts after a space (0x20), making a dated article look up to
        // a day newer than a same-instant dateless one. A list mixing both
        // kinds of rows then came out subtly out of chronological order.
        //
        // Wrapping the effective date in `datetime()` parses both formats to
        // one canonical representation. The ORDER BY clauses are wrapped to
        // match (see `list_articles` / `digest_source` / `preview_rule`); an
        // index on the raw column can't serve a `datetime()`-wrapped sort, so
        // the index expression must be wrapped identically for the planner to
        // keep using it (verified with EXPLAIN QUERY PLAN — no temp B-tree).
        M::up(
            "DROP INDEX idx_articles_sort;
             CREATE INDEX idx_articles_sort
                 ON articles(datetime(COALESCE(published_at, fetched_at)) DESC,
                             id DESC);",
        ),
        // v13 — mark feeds whose title the user has set by hand. A refresh
        // pulls the feed document's own `<title>` and `update_feed_meta`
        // `COALESCE`s it over the stored one, which silently reverted a
        // manual rename on the very next poll. This flag lets `update_feed_meta`
        // leave a user-named feed's title alone while still refreshing every
        // other piece of feed metadata.
        M::up("ALTER TABLE feeds ADD COLUMN custom_title INTEGER NOT NULL DEFAULT 0;"),
        // v14 — cache a translated copy of the article body. `translated_lang`
        // records the target language the cache was produced for, so a later
        // change to the translation-target setting is detected as a cache miss.
        M::up(
            "ALTER TABLE articles ADD COLUMN translated_html TEXT;
             ALTER TABLE articles ADD COLUMN translated_lang TEXT;",
        ),
        // v15 — per-feed refresh interval (minutes). NULL follows the global
        // `refresh_interval_min` setting; the 525_600 sentinel means "never".
        M::up("ALTER TABLE feeds ADD COLUMN refresh_interval_min INTEGER;"),
        // v16 — per-feed auto-translate. 0 (the default) shows the original
        // text; 1 translates an article into the configured target language the
        // moment it is opened.
        M::up("ALTER TABLE feeds ADD COLUMN auto_translate INTEGER NOT NULL DEFAULT 0;"),
        // v17 — independent list-pane translation cache. Preview translations
        // are keyed by article, target language and engine so switching language
        // or engine never overwrites another cached preview. A source title/body
        // update invalidates the derived preview text.
        M::up(
            r#"
            CREATE TABLE article_preview_translations (
                article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                lang       TEXT NOT NULL,
                engine     TEXT NOT NULL,
                title      TEXT NOT NULL,
                snippet    TEXT NOT NULL,
                PRIMARY KEY(article_id, lang, engine)
            );
            CREATE TRIGGER article_preview_translations_au
            AFTER UPDATE OF title, body_text ON articles BEGIN
                DELETE FROM article_preview_translations WHERE article_id = new.id;
            END;
            "#,
        ),
        // v18 — retention tombstones. A full-archive feed (Hugo's `index.xml`
        // ships the site's entire history) keeps every past item in the feed
        // document forever, so a read article that retention purges is re-fetched
        // on the very next refresh and re-inserted as brand-new *unread* —
        // resurfacing the whole archive the user just cleared, every day the
        // daily cleanup runs (issue #98). `cleanup_old_articles` records each
        // purged article's (feed_id, guid) here and `upsert_article` drops a
        // matching re-fetch, so a retention-purged read article stays gone.
        // Cascade-deletes with the feed.
        M::up(
            r#"
            CREATE TABLE article_tombstones (
                feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
                guid    TEXT NOT NULL,
                PRIMARY KEY (feed_id, guid)
            );
            "#,
        ),
        // v19 — per-feed open mode (issue #110): 'reader', 'extracted' or
        // 'web'. NULL (the default) keeps today's behaviour — reader view,
        // honouring the global auto-extract preference.
        M::up("ALTER TABLE feeds ADD COLUMN open_mode TEXT;"),
        // v20/v21 were used by development builds sharing the desktop data
        // directory. Keep their additive columns and version slots so those
        // databases remain readable without resetting or discarding data.
        M::up("ALTER TABLE feeds ADD COLUMN custom_favicon INTEGER NOT NULL DEFAULT 0;"),
        M::up("ALTER TABLE feeds ADD COLUMN position INTEGER NOT NULL DEFAULT 0;"),
        // v22 — installed RSSHub route registry (the route marketplace). One
        // row per route the user installed from the bundled catalog, keyed by
        // the route's template path (`/bilibili/user/video/:id`). `enabled`
        // gates refresh of its subscriptions; `env_json` is the route's
        // environment variables (`{"NCM_COOKIES": "..."}`) merged into the
        // local engine's process environment at spawn. Subscriptions are
        // ordinary feeds rows with `source_type = 'rsshub'`.
        M::up(
            r#"
            CREATE TABLE rsshub_routes (
                route_path   TEXT PRIMARY KEY,
                enabled      INTEGER NOT NULL DEFAULT 1,
                env_json     TEXT NOT NULL DEFAULT '{}',
                installed_at TEXT NOT NULL
            );
            "#,
        ),
        // v23 — cached translated article title, produced alongside the body
        // translation (`translated_html` / `translated_lang`). Same language
        // key as the body: one `ai_translate` run fills both, so `NULL` simply
        // means the row predates title translation (the original title shows).
        M::up("ALTER TABLE articles ADD COLUMN translated_title TEXT;"),
        // v24 — advanced rules. Each rule gains a stored When-document
        // (`conditions`: JSON groups of ANDed conditions, ORed across groups)
        // and a `rewrite_rules` list for the `rewrite` action (literal
        // from→to replacements). The legacy keyword columns stay: rows with a
        // NULL document synthesise one from `field` + `query` at read time,
        // and writes keep those columns filled as a flat, human-readable
        // summary for `sqlite3` inspection (values comma-joined, so a value
        // containing a comma is ambiguous there — informational only). The
        // JSON document is the single source of truth for matching.
        M::up(
            "ALTER TABLE rules ADD COLUMN conditions TEXT;
             ALTER TABLE rules ADD COLUMN rewrite_rules TEXT;",
        ),
        // v25 — global AI chat sessions, message history, and AI briefings.
        M::up(
            r#"
            CREATE TABLE ai_chat_sessions (
                id         TEXT PRIMARY KEY,
                title      TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE ai_chat_messages (
                id            INTEGER PRIMARY KEY,
                session_id    TEXT NOT NULL REFERENCES ai_chat_sessions(id) ON DELETE CASCADE,
                role          TEXT NOT NULL,
                content       TEXT NOT NULL DEFAULT '',
                contexts_json TEXT,
                tools_json    TEXT,
                created_at    TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_ai_chat_messages_session ON ai_chat_messages(session_id, id);
            CREATE TABLE ai_briefings (
                id            INTEGER PRIMARY KEY,
                title         TEXT NOT NULL,
                scope_label   TEXT NOT NULL DEFAULT '',
                days          INTEGER NOT NULL DEFAULT 1,
                article_count INTEGER NOT NULL DEFAULT 0,
                content       TEXT NOT NULL,
                created_at    TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_ai_briefings_created ON ai_briefings(created_at DESC, id DESC);
            "#,
        ),
        // v26 — AI deduplication & merge provenance.
        // `articles.article_kind` separates standard ingested items ('standard')
        // from AI-synthesized merged articles ('ai_merged') so future dedup runs
        // never recursively re-merge merged outputs, and the UI can render badges
        // and Undo controls without joining extra tables on every list row.
        M::up(
            r#"
            ALTER TABLE articles ADD COLUMN article_kind TEXT NOT NULL DEFAULT 'standard';

            CREATE INDEX idx_articles_kind_unread
                ON articles(article_kind, is_read) WHERE is_read = 0;

            CREATE TABLE dedup_runs (
                id                  TEXT PRIMARY KEY,
                scope_kind          TEXT NOT NULL,
                scope_id            INTEGER,
                window_hours        INTEGER NOT NULL DEFAULT 72,
                candidate_count     INTEGER NOT NULL DEFAULT 0,
                cluster_count       INTEGER NOT NULL DEFAULT 0,
                merged_source_count INTEGER NOT NULL DEFAULT 0,
                status              TEXT NOT NULL DEFAULT 'running',
                created_at          TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE dedup_merges (
                id                INTEGER PRIMARY KEY,
                run_id            TEXT REFERENCES dedup_runs(id) ON DELETE SET NULL,
                merged_article_id INTEGER NOT NULL UNIQUE REFERENCES articles(id) ON DELETE CASCADE,
                cluster_title     TEXT NOT NULL,
                reason            TEXT NOT NULL DEFAULT '',
                created_at        TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_dedup_merges_run ON dedup_merges(run_id);

            CREATE TABLE dedup_merge_sources (
                merge_id            INTEGER NOT NULL REFERENCES dedup_merges(id) ON DELETE CASCADE,
                source_article_id   INTEGER REFERENCES articles(id) ON DELETE SET NULL,
                position            INTEGER NOT NULL,
                source_title        TEXT NOT NULL,
                source_feed_title   TEXT NOT NULL,
                source_url          TEXT,
                source_published_at TEXT,
                PRIMARY KEY (merge_id, position)
            );
            CREATE INDEX idx_dedup_merge_sources_article
                ON dedup_merge_sources(source_article_id)
                WHERE source_article_id IS NOT NULL;
            "#,
        ),
        // v27 — AI token usage & estimated cost ledger for monthly budget
        // guardrails and Fast/Strong routing observability.
        M::up(
            r#"
            CREATE TABLE ai_usage_logs (
                id            INTEGER PRIMARY KEY,
                task_kind     TEXT NOT NULL,
                tier          TEXT NOT NULL,
                provider      TEXT NOT NULL,
                model         TEXT NOT NULL,
                is_local      INTEGER NOT NULL DEFAULT 0,
                input_tokens  INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                estimated_usd REAL NOT NULL DEFAULT 0.0,
                is_estimated  INTEGER NOT NULL DEFAULT 0,
                latency_ms    INTEGER NOT NULL DEFAULT 0,
                status        TEXT NOT NULL DEFAULT 'ok',
                created_at    TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE INDEX idx_ai_usage_logs_created_task
                ON ai_usage_logs(created_at DESC, task_kind);

            CREATE INDEX idx_ai_usage_logs_month_cloud
                ON ai_usage_logs(is_local, created_at DESC);
            "#,
        ),
        // v28 — CJK trigram FTS5 index + offline multilingual article embeddings.
        // Note: v2 is a historical no-op placeholder from an older removed
        // sqlite-vec experiment; this migration uses pure SQLite BLOB storage
        // + in-process cosine search with zero native SQLite extensions.
        M::up(
            r#"
            CREATE VIRTUAL TABLE articles_fts_trigram USING fts5(
                title,
                body,
                tokenize = 'trigram'
            );

            -- Seed from the Porter index's body when present: for articles
            -- with extracted full text that body IS the effective text, while
            -- `articles.body_text` still holds only the feed summary.
            INSERT INTO articles_fts_trigram(rowid, title, body)
            SELECT a.id, a.title, COALESCE(f.body, a.body_text, '')
            FROM articles a
            LEFT JOIN articles_fts f ON f.rowid = a.id;

            CREATE TRIGGER articles_fts_trigram_ad AFTER DELETE ON articles BEGIN
                DELETE FROM articles_fts_trigram WHERE rowid = old.id;
            END;

            CREATE TABLE article_embeddings (
                article_id   INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                model_id     TEXT NOT NULL,
                dim          INTEGER NOT NULL,
                content_hash TEXT NOT NULL,
                vector       BLOB NOT NULL,
                updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (article_id, model_id)
            );

            CREATE INDEX idx_article_embeddings_model_updated
                ON article_embeddings(model_id, updated_at DESC);
            "#,
        ),
        // v29 — Anti-FOMO AI triage & user interest profile. Article triage
        // results are advisory only: nothing here is ever auto-deleted or
        // auto-marked-read; the frontend folds `low` rows into a review drawer
        // and the user decides what to do with them.
        M::up(
            r#"
            CREATE TABLE IF NOT EXISTS article_triage (
                article_id     INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
                status         TEXT NOT NULL CHECK (status IN ('high', 'normal', 'low', 'rescued', 'failed')),
                base_score     REAL,
                interest_delta REAL NOT NULL DEFAULT 0.0,
                final_score    REAL,
                ai_tags_json   TEXT NOT NULL DEFAULT '[]',
                reason         TEXT NOT NULL DEFAULT '',
                model_used     TEXT NOT NULL DEFAULT '',
                user_rescued   INTEGER NOT NULL DEFAULT 0,
                error_code     TEXT,
                triaged_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            );

            CREATE INDEX IF NOT EXISTS idx_article_triage_status_score
                ON article_triage(status, final_score DESC);

            CREATE TABLE IF NOT EXISTS article_ai_tags (
                article_id     INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                tag_norm       TEXT NOT NULL,
                tag_display    TEXT NOT NULL,
                PRIMARY KEY (article_id, tag_norm)
            );

            CREATE INDEX IF NOT EXISTS idx_article_ai_tags_norm
                ON article_ai_tags(tag_norm, article_id);

            CREATE TABLE IF NOT EXISTS user_interest_signals (
                tag_norm       TEXT PRIMARY KEY,
                tag_display    TEXT NOT NULL,
                weight         REAL NOT NULL DEFAULT 0.0,
                source         TEXT NOT NULL DEFAULT 'learned' CHECK (source IN ('learned', 'manual')),
                hit_count      INTEGER NOT NULL DEFAULT 1,
                updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            );

            CREATE INDEX IF NOT EXISTS idx_user_interest_signals_weight
                ON user_interest_signals(weight DESC);
            "#,
        ),
        // v30: Syntopica-style progressive topic swimlanes, materialized local
        // match cache, and user-pinned timeline milestones. Append-only.
        M::up(
            r#"
            CREATE TABLE IF NOT EXISTS topics (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                name            TEXT NOT NULL,
                description     TEXT NOT NULL DEFAULT '',
                color           TEXT NOT NULL DEFAULT 'clay',
                seed_tags_json  TEXT NOT NULL DEFAULT '[]',
                muted_tags_json TEXT NOT NULL DEFAULT '[]',
                threshold       REAL NOT NULL DEFAULT 0.60,
                centroid_blob   BLOB,
                centroid_model  TEXT,
                centroid_dim    INTEGER,
                pinned          INTEGER NOT NULL DEFAULT 1,
                position        INTEGER NOT NULL DEFAULT 0,
                created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            );

            CREATE INDEX IF NOT EXISTS idx_topics_position
                ON topics(pinned DESC, position ASC, id ASC);

            CREATE TABLE IF NOT EXISTS topic_articles (
                topic_id        INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
                article_id      INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                match_score     REAL NOT NULL,
                match_source    TEXT NOT NULL CHECK (match_source IN ('tag', 'vector', 'both')),
                matched_tag     TEXT,
                matched_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                PRIMARY KEY (topic_id, article_id)
            );

            CREATE INDEX IF NOT EXISTS idx_topic_articles_topic_score
                ON topic_articles(topic_id, match_score DESC, article_id DESC);

            CREATE INDEX IF NOT EXISTS idx_topic_articles_article
                ON topic_articles(article_id);

            CREATE TABLE IF NOT EXISTS topic_milestones (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                topic_id        INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
                article_id      INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                note            TEXT NOT NULL DEFAULT '',
                pinned_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                UNIQUE(topic_id, article_id)
            );

            CREATE INDEX IF NOT EXISTS idx_topic_milestones_topic_time
                ON topic_milestones(topic_id, pinned_at DESC);
            -- Retention and topic overviews look milestones up by article.
            CREATE INDEX IF NOT EXISTS idx_topic_milestones_article
                ON topic_milestones(article_id);
            "#,
        ),
        // v31: preserve pre-rewrite plain body text when a `rewrite` rule mutates
        // `body_text`, so parser downgrade refreshes re-evaluate content-based rules
        // against the original source text instead of the already-rewritten body.
        M::up("ALTER TABLE articles ADD COLUMN raw_body_text TEXT;"),
        // v32: covering partial indexes for sidebar count queries (`list_feeds`,
        // `feed_by_id`, `list_folders`, `count_feed_unread`, `smart_counts`).
        // Replaces `idx_articles_unread` (which omitted `feed_id` and caused
        // quadratic unread scans per feed) with `idx_articles_unread_feed`,
        // adds `idx_articles_ai_merged` so `smart_counts` avoids scanning all
        // `standard` articles, and adds `idx_feeds_folder` so `list_folders`
        // probes only feeds in each folder.
        M::up(
            r#"
            DROP INDEX IF EXISTS idx_articles_unread;
            CREATE INDEX IF NOT EXISTS idx_articles_unread_feed
                ON articles(feed_id) WHERE is_read = 0;
            CREATE INDEX IF NOT EXISTS idx_articles_ai_merged
                ON articles(article_kind) WHERE article_kind = 'ai_merged';
            CREATE INDEX IF NOT EXISTS idx_feeds_folder
                ON feeds(folder_id);
            "#,
        ),
        // v33: covering index for 30-day feed star-rate aggregation in
        // `feed_star_bonus` / `feed_star_bonuses_for_unread`.
        M::up(
            "CREATE INDEX IF NOT EXISTS idx_articles_feed_fetched_starred
                ON articles(feed_id, fetched_at, is_starred);",
        ),
        // v34: track stale embeddings with a partial-indexed dirty flag so
        // selection, idle ticks, and progress counts never hash clean rows.
        // Triggers stay strictly pure SQL (no `papr_content_hash` UDF calls)
        // so external SQLite tools can still write to the database.
        M::up(
            r#"
            ALTER TABLE article_embeddings ADD COLUMN is_stale INTEGER NOT NULL DEFAULT 0;

            CREATE INDEX idx_article_embeddings_stale
                ON article_embeddings(model_id, article_id) WHERE is_stale = 1;

            CREATE INDEX idx_articles_fetched_at
                ON articles(fetched_at DESC, id DESC);

            CREATE TRIGGER article_embeddings_article_au
            AFTER UPDATE OF title, body_text, extracted_html ON articles
            WHEN old.title IS NOT new.title
              OR old.body_text IS NOT new.body_text
              OR old.extracted_html IS NOT new.extracted_html
            BEGIN
                UPDATE article_embeddings
                   SET is_stale = 1
                 WHERE article_id = new.id AND is_stale = 0;
            END;

            CREATE TRIGGER article_embeddings_feed_au
            AFTER UPDATE OF title ON feeds
            WHEN old.title IS NOT new.title
            BEGIN
                UPDATE article_embeddings
                   SET is_stale = 1
                 WHERE article_id IN (SELECT id FROM articles WHERE feed_id = new.id)
                   AND is_stale = 0;
            END;
            "#,
        ),
        // v35: timed mute rules and rule action metadata (`tag`, `notify`, `webhook`).
        // Both columns are nullable so existing permanent rules continue working unchanged.
        M::up(
            "ALTER TABLE rules ADD COLUMN expires_at TEXT;
             ALTER TABLE rules ADD COLUMN action_config TEXT;",
        ),
        // v36: per-feed CSS selector recipes for `html_selector` feeds.
        M::up(
            r#"
            CREATE TABLE html_selector_recipes (
                feed_id          INTEGER PRIMARY KEY REFERENCES feeds(id) ON DELETE CASCADE,
                target_url       TEXT NOT NULL,
                item_selector    TEXT NOT NULL,
                title_selector   TEXT NOT NULL,
                link_selector    TEXT,
                summary_selector TEXT,
                date_selector    TEXT,
                image_selector   TEXT,
                link_attr        TEXT
            );
            "#,
        ),
        // v37: block-level translation checkpoint cache. Stores deterministic
        // source-block-keyed translated HTML fragments (`b0`, `b1`, … for
        // standard articles; `t0`, `t1`, … for tweet cards) so bilingual mode
        // interleaves paragraphs accurately and interrupted multi-batch
        // translations resume from completed blocks.
        M::up(
            r#"
            CREATE TABLE article_translation_blocks (
                article_id      INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                lang            TEXT    NOT NULL,
                block_key       TEXT    NOT NULL,
                source_hash     TEXT    NOT NULL,
                translated_html TEXT    NOT NULL,
                updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (article_id, lang, block_key)
            );
            CREATE INDEX idx_article_translation_blocks_lookup
                ON article_translation_blocks(article_id, lang);
            "#,
        ),
        // v38: Podcasting 2.0 episode metadata (`<itunes:duration>` and
        // `<podcast:transcript url="..." type="...">`) plus cached AI podcast
        // study artifacts (`podcast_guide` / `podcast_deep_read`). Nullable
        // additive columns so existing databases migrate cleanly with zero
        // backfill.
        M::up(
            "ALTER TABLE articles ADD COLUMN duration_secs INTEGER;
             ALTER TABLE articles ADD COLUMN transcript_url TEXT;
             ALTER TABLE articles ADD COLUMN transcript_type TEXT;
             ALTER TABLE articles ADD COLUMN podcast_guide TEXT;
             ALTER TABLE articles ADD COLUMN podcast_deep_read TEXT;",
        ),
        // v39: Cross-device podcast playback position sync store. Uses Unix
        // epoch milliseconds in `updated_at` for latest-timestamp-wins
        // reconciliation across desktop and mobile clients.
        M::up(
            r#"
            CREATE TABLE podcast_playback_positions (
                article_id    INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
                position_secs REAL    NOT NULL,
                duration_secs REAL,
                updated_at    INTEGER NOT NULL
            );
            "#,
        ),
        // v40: per-feed local script runner configuration for `custom_script` feeds.
        M::up(
            r#"
            CREATE TABLE custom_script_sources (
                feed_id      INTEGER PRIMARY KEY REFERENCES feeds(id) ON DELETE CASCADE,
                script_name  TEXT    NOT NULL,
                args         TEXT,
                timeout_secs INTEGER NOT NULL DEFAULT 30
            );
            "#,
        ),
        // v41: Structured feed health telemetry, exponential backoff, and
        // auto-pause columns. Strictly additive so existing databases upgrade
        // without data loss.
        M::up(
            "ALTER TABLE feeds ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE feeds ADD COLUMN last_success_at TEXT;
             ALTER TABLE feeds ADD COLUMN last_error_class TEXT;
             ALTER TABLE feeds ADD COLUMN next_retry_at TEXT;
             ALTER TABLE feeds ADD COLUMN auto_paused_at TEXT;",
        ),
        // v42: Structured RSS chapters (`<podcast:chapters>` / `<psc:chapters>`)
        // on `articles`, plus the `podcast_downloads` table for offline podcast
        // episode caching with LRU eviction. All changes are additive and nullable
        // so existing databases migrate cleanly without backfill.
        M::up(
            r#"
            ALTER TABLE articles ADD COLUMN chapters_url TEXT;
            ALTER TABLE articles ADD COLUMN chapters_json TEXT;
            CREATE TABLE podcast_downloads (
                article_id       INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
                url              TEXT    NOT NULL,
                file_path        TEXT    NOT NULL,
                mime_type        TEXT,
                total_bytes      INTEGER,
                downloaded_bytes INTEGER NOT NULL DEFAULT 0,
                status           TEXT    NOT NULL DEFAULT 'downloading',
                error            TEXT,
                created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
                updated_at       TEXT    NOT NULL DEFAULT (datetime('now')),
                last_accessed_at TEXT    NOT NULL DEFAULT (datetime('now')),
                completed_at     TEXT
            );
            CREATE INDEX idx_podcast_downloads_status
                ON podcast_downloads(status, last_accessed_at);
        "#,
        ),
        // v43: Recurring AI briefing schedules, per-date execution runs
        // (idempotent on `(schedule_id, scheduled_date)`), delivery logs, and
        // nullable schedule provenance on `ai_briefings`.
        M::up(
            r#"
            CREATE TABLE briefing_schedules (
                id            INTEGER PRIMARY KEY,
                name          TEXT NOT NULL DEFAULT '',
                cadence       TEXT NOT NULL DEFAULT 'daily',
                time_of_day   TEXT NOT NULL DEFAULT '07:30',
                day_of_week   INTEGER,
                scope_kind    TEXT NOT NULL DEFAULT 'unread',
                folder_id     INTEGER REFERENCES folders(id) ON DELETE SET NULL,
                feed_id       INTEGER REFERENCES feeds(id) ON DELETE SET NULL,
                scope_label   TEXT NOT NULL DEFAULT '',
                days          INTEGER NOT NULL DEFAULT 1,
                enabled       INTEGER NOT NULL DEFAULT 1,
                backfill_days INTEGER NOT NULL DEFAULT 3,
                auto_backfill INTEGER NOT NULL DEFAULT 1,
                webhook_ids   TEXT NOT NULL DEFAULT '[]',
                email_to      TEXT NOT NULL DEFAULT '',
                last_run_at   TEXT,
                last_run_date TEXT,
                last_status   TEXT,
                last_error    TEXT,
                created_at    TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE briefing_runs (
                id                INTEGER PRIMARY KEY,
                schedule_id       INTEGER NOT NULL REFERENCES briefing_schedules(id) ON DELETE CASCADE,
                scheduled_date    TEXT NOT NULL,
                trigger_kind      TEXT NOT NULL DEFAULT 'scheduled',
                status            TEXT NOT NULL DEFAULT 'running',
                briefing_id       INTEGER REFERENCES ai_briefings(id) ON DELETE SET NULL,
                error_message     TEXT,
                delivery_log_json TEXT NOT NULL DEFAULT '[]',
                started_at        TEXT NOT NULL DEFAULT (datetime('now')),
                finished_at       TEXT,
                UNIQUE(schedule_id, scheduled_date)
            );
            CREATE INDEX idx_briefing_runs_schedule_date
                ON briefing_runs(schedule_id, scheduled_date DESC);

            ALTER TABLE ai_briefings
                ADD COLUMN schedule_id INTEGER REFERENCES briefing_schedules(id) ON DELETE SET NULL;
            ALTER TABLE ai_briefings
                ADD COLUMN scheduled_date TEXT;
            CREATE INDEX idx_ai_briefings_schedule_date
                ON ai_briefings(schedule_id, scheduled_date);
        "#,
        ),
        // v44: Serverless delta sync metadata (WebDAV & local cloud folder).
        // Pure-SQL tables and triggers (no UDFs) that record per-flag LWW
        // timestamps on article state, stable sync keys + update timestamps on
        // mutable entities, and deletion tombstones so concurrent offline edits
        // and deletions converge deterministically across devices.
        M::up(
            r#"
            CREATE TABLE cloud_sync_tombstones (
                domain     TEXT NOT NULL,
                record_key TEXT NOT NULL,
                deleted_at TEXT NOT NULL,
                PRIMARY KEY (domain, record_key)
            );

            CREATE TABLE cloud_sync_article_timestamps (
                article_id    INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
                is_read_at    TEXT NOT NULL DEFAULT '',
                is_starred_at TEXT NOT NULL DEFAULT '',
                read_later_at TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE cloud_sync_entity_meta (
                domain     TEXT NOT NULL,
                local_id   INTEGER NOT NULL,
                sync_key   TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (domain, local_id)
            );
            CREATE INDEX idx_cloud_sync_entity_meta_key
                ON cloud_sync_entity_meta(domain, sync_key);

            INSERT OR IGNORE INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
            SELECT 'rules', id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(created_at, 'now'))
            FROM rules;

            CREATE TRIGGER cloud_sync_articles_read_au
            AFTER UPDATE OF is_read ON articles
            WHEN old.is_read != new.is_read
            BEGIN
                INSERT INTO cloud_sync_article_timestamps(article_id, is_read_at)
                VALUES (new.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(article_id) DO UPDATE SET is_read_at = excluded.is_read_at;
            END;

            CREATE TRIGGER cloud_sync_articles_starred_au
            AFTER UPDATE OF is_starred ON articles
            WHEN old.is_starred != new.is_starred
            BEGIN
                INSERT INTO cloud_sync_article_timestamps(article_id, is_starred_at)
                VALUES (new.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(article_id) DO UPDATE SET is_starred_at = excluded.is_starred_at;
            END;

            CREATE TRIGGER cloud_sync_articles_read_later_au
            AFTER UPDATE OF read_later ON articles
            WHEN old.read_later != new.read_later
            BEGIN
                INSERT INTO cloud_sync_article_timestamps(article_id, read_later_at)
                VALUES (new.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(article_id) DO UPDATE SET read_later_at = excluded.read_later_at;
            END;

            CREATE TRIGGER cloud_sync_folders_ai
            AFTER INSERT ON folders
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('folders', new.id, new.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones WHERE domain = 'folders' AND record_key = new.name;
            END;

            CREATE TRIGGER cloud_sync_folders_au
            AFTER UPDATE OF name, position ON folders
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'folders', old.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE old.name != new.name
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('folders', new.id, new.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones WHERE domain = 'folders' AND record_key = new.name;
            END;

            CREATE TRIGGER cloud_sync_folders_ad
            AFTER DELETE ON folders
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                VALUES ('folders', old.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = old.id;
            END;

            CREATE TRIGGER cloud_sync_feeds_ai
            AFTER INSERT ON feeds
            WHEN new.source_type NOT IN ('newsletter', 'ai_dedup')
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('feeds', new.id, new.feed_url, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones WHERE domain = 'feeds' AND record_key = new.feed_url;
            END;

            CREATE TRIGGER cloud_sync_feeds_au
            AFTER UPDATE OF title, custom_title, site_url, description, favicon_url, folder_id, refresh_interval_min, auto_translate, open_mode, position ON feeds
            WHEN new.source_type NOT IN ('newsletter', 'ai_dedup')
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('feeds', new.id, new.feed_url, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
            END;

            CREATE TRIGGER cloud_sync_feeds_ad
            AFTER DELETE ON feeds
            WHEN old.source_type NOT IN ('newsletter', 'ai_dedup')
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                VALUES ('feeds', old.feed_url, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'feeds' AND local_id = old.id;
            END;

            CREATE TRIGGER cloud_sync_tags_ai
            AFTER INSERT ON tags
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('tags', new.id, new.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones WHERE domain = 'tags' AND record_key = new.name;
            END;

            CREATE TRIGGER cloud_sync_tags_au
            AFTER UPDATE OF name, color, position ON tags
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'tags', old.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE old.name != new.name
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('tags', new.id, new.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones WHERE domain = 'tags' AND record_key = new.name;
            END;

            CREATE TRIGGER cloud_sync_tags_ad
            AFTER DELETE ON tags
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                VALUES ('tags', old.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'tags' AND local_id = old.id;
            END;

            CREATE TRIGGER cloud_sync_article_tags_ai
            AFTER INSERT ON article_tags
            BEGIN
                DELETE FROM cloud_sync_tombstones
                WHERE domain = 'article_tags'
                  AND record_key = (
                      SELECT f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || t.name
                      FROM articles a
                      JOIN feeds f ON f.id = a.feed_id
                      JOIN tags t ON t.id = new.tag_id
                      WHERE a.id = new.article_id
                  );
            END;

            CREATE TRIGGER cloud_sync_article_tags_ad
            AFTER DELETE ON article_tags
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'article_tags',
                       f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || t.name,
                       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                JOIN tags t ON t.id = old.tag_id
                WHERE a.id = old.article_id
                  AND f.source_type NOT IN ('newsletter', 'ai_dedup')
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
            END;

            CREATE TRIGGER cloud_sync_highlights_ai
            AFTER INSERT ON highlights
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                SELECT 'highlights',
                       new.id,
                       f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || new.text_offset || char(31) || new.quote,
                       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = new.article_id
                  AND f.source_type NOT IN ('newsletter', 'ai_dedup')
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;

                DELETE FROM cloud_sync_tombstones
                WHERE domain = 'highlights'
                  AND record_key = (
                      SELECT f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || new.text_offset || char(31) || new.quote
                      FROM articles a
                      JOIN feeds f ON f.id = a.feed_id
                      WHERE a.id = new.article_id
                  );
            END;

            CREATE TRIGGER cloud_sync_highlights_au
            AFTER UPDATE OF quote, prefix, suffix, text_offset, color, note ON highlights
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                SELECT 'highlights',
                       new.id,
                       f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || new.text_offset || char(31) || new.quote,
                       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = new.article_id
                  AND f.source_type NOT IN ('newsletter', 'ai_dedup')
                ON CONFLICT(domain, local_id) DO UPDATE SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
            END;

            CREATE TRIGGER cloud_sync_highlights_ad
            AFTER DELETE ON highlights
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'highlights',
                       f.feed_url || char(31) || COALESCE(NULLIF(trim(a.url), ''), a.guid) || char(31) || old.text_offset || char(31) || old.quote,
                       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = old.article_id
                  AND f.source_type NOT IN ('newsletter', 'ai_dedup')
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'highlights' AND local_id = old.id;
            END;

            CREATE TRIGGER cloud_sync_rules_ai
            AFTER INSERT ON rules
            BEGIN
                INSERT OR IGNORE INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('rules', new.id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
            END;

            CREATE TRIGGER cloud_sync_rules_au
            AFTER UPDATE ON rules
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES (
                    'rules',
                    new.id,
                    COALESCE(
                        (SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'rules' AND local_id = new.id),
                        lower(hex(randomblob(16)))
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
                ON CONFLICT(domain, local_id) DO UPDATE SET updated_at = excluded.updated_at;
            END;

            CREATE TRIGGER cloud_sync_rules_ad
            AFTER DELETE ON rules
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'rules', sync_key, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM cloud_sync_entity_meta
                WHERE domain = 'rules' AND local_id = old.id
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'rules' AND local_id = old.id;
            END;
            "#,
        ),
        // v45: Per-highlight FSRS spaced-repetition review metadata.
        M::up(
            r#"
            ALTER TABLE highlights ADD COLUMN stability REAL;
            ALTER TABLE highlights ADD COLUMN difficulty REAL;
            ALTER TABLE highlights ADD COLUMN reps INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE highlights ADD COLUMN lapses INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE highlights ADD COLUMN state TEXT NOT NULL DEFAULT 'new';
            ALTER TABLE highlights ADD COLUMN last_reviewed_at TEXT;
            ALTER TABLE highlights ADD COLUMN due_at TEXT;
            ALTER TABLE highlights ADD COLUMN review_suspended INTEGER NOT NULL DEFAULT 0;
            CREATE INDEX idx_highlights_review_due
                ON highlights(review_suspended, due_at, created_at);
            "#,
        ),
        // v46: Ordering indexes for highlights and AI chat sessions so paginated
        // listing queries scan in index order without temporary B-tree sorts.
        // `idx_ai_chat_sessions_updated` is ascending on `updated_at` because
        // SQLite implicitly appends `rowid ASC`, allowing a reverse index scan
        // for `ORDER BY updated_at DESC, rowid DESC`.
        M::up(
            r#"
            CREATE INDEX IF NOT EXISTS idx_highlights_created
                ON highlights(created_at DESC, id DESC);
            CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_updated
                ON ai_chat_sessions(updated_at);
            "#,
        ),
        // v47 — normalise cloud-synced highlight `created_at` to the one format
        // the local write path uses. v11 defaults the column to `datetime('now')`
        // (`2024-01-15 10:30:00`, space separated), but the cloud-sync import
        // stored the record's `updated_at` whenever the incoming `created_at`
        // was empty, and `export_highlights` produces that from
        // `strftime('%Y-%m-%dT%H:%M:%fZ', …)` — RFC 3339 with a `T` and
        // milliseconds. Highlight listing orders on the raw column (served by
        // `idx_highlights_created`, v46), so under byte comparison `T` (0x54)
        // sorts after a space (0x20): a `T`-form row looked newer than every
        // local row of the same second. This is the mixed-format trap v12
        // documented for `articles`. Instead of wrapping the sort in
        // `datetime()` — which would stop the index from serving the ORDER BY —
        // keep one stored format: this migration rewrites the historical `T`
        // rows and `apply_highlights` normalises every new one on import.
        M::up(
            r#"
            UPDATE highlights
               SET created_at = strftime('%Y-%m-%d %H:%M:%S', created_at)
             WHERE instr(created_at, 'T') > 0
               AND strftime('%Y-%m-%d %H:%M:%S', created_at) IS NOT NULL;
            "#,
        ),
        // v48: Composable query DSL smart views (`saved_views`) + cloud sync triggers.
        M::up(
            r#"
            CREATE TABLE saved_views (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                icon TEXT NOT NULL DEFAULT 'layers',
                query_text TEXT NOT NULL,
                search_mode TEXT NOT NULL DEFAULT 'exact',
                sort_order INTEGER NOT NULL DEFAULT 0,
                pinned INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_saved_views_pinned_order
                ON saved_views(pinned, sort_order, id);

            CREATE TRIGGER cloud_sync_saved_views_ai
            AFTER INSERT ON saved_views
            BEGIN
                INSERT OR IGNORE INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES ('saved_views', new.id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
            END;

            CREATE TRIGGER cloud_sync_saved_views_au
            AFTER UPDATE ON saved_views
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES (
                    'saved_views',
                    new.id,
                    COALESCE(
                        (SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'saved_views' AND local_id = new.id),
                        lower(hex(randomblob(16)))
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
                ON CONFLICT(domain, local_id) DO UPDATE SET updated_at = excluded.updated_at;
            END;

            CREATE TRIGGER cloud_sync_saved_views_ad
            AFTER DELETE ON saved_views
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT 'saved_views', sync_key, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                FROM cloud_sync_entity_meta
                WHERE domain = 'saved_views' AND local_id = old.id
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'saved_views' AND local_id = old.id;
            END;
            "#,
        ),
        // v49: Local zero-LLM candidate topic discovery tables (`candidate_topics`,
        // `candidate_topic_articles`).
        M::up(
            r#"
            CREATE TABLE candidate_topics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL,
                normalized_label TEXT NOT NULL UNIQUE,
                seed_tags_json TEXT NOT NULL DEFAULT '[]',
                centroid BLOB,
                centroid_model TEXT,
                centroid_dim INTEGER,
                hit_count INTEGER NOT NULL DEFAULT 1,
                consecutive_days INTEGER NOT NULL DEFAULT 1,
                feed_count INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL DEFAULT 'emerging',
                status TEXT NOT NULL DEFAULT 'observing',
                first_seen_date TEXT NOT NULL,
                last_seen_date TEXT NOT NULL,
                promoted_topic_id INTEGER REFERENCES topics(id) ON DELETE SET NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE INDEX idx_candidate_topics_status_hits
                ON candidate_topics(status, hit_count DESC, last_seen_date DESC);

            CREATE TABLE candidate_topic_articles (
                candidate_id INTEGER NOT NULL REFERENCES candidate_topics(id) ON DELETE CASCADE,
                article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
                score REAL NOT NULL DEFAULT 0.0,
                matched_tag TEXT,
                added_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (candidate_id, article_id)
            );
            CREATE INDEX idx_candidate_topic_articles_article
                ON candidate_topic_articles(article_id);
            "#,
        ),
        // v50: Nested folders (`folders.parent_id`) with parent lookup index
        // and hierarchical cloud sync triggers watching `parent_id`.
        M::up(
            r#"
            ALTER TABLE folders
                ADD COLUMN parent_id INTEGER REFERENCES folders(id) ON DELETE SET NULL;
            CREATE INDEX IF NOT EXISTS idx_folders_parent
                ON folders(parent_id);

            DROP TRIGGER IF EXISTS cloud_sync_folders_ai;
            DROP TRIGGER IF EXISTS cloud_sync_folders_au;
            DROP TRIGGER IF EXISTS cloud_sync_folders_ad;

            CREATE TRIGGER cloud_sync_folders_ai
            AFTER INSERT ON folders
            BEGIN
                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES (
                    'folders',
                    new.id,
                    (
                        WITH RECURSIVE anc(id, parent_id, path, depth) AS (
                            SELECT f.id, f.parent_id, f.name, 1
                            FROM folders f
                            WHERE f.id = new.id
                            UNION ALL
                            SELECT p.id, p.parent_id, p.name || char(31) || anc.path, anc.depth + 1
                            FROM folders p
                            JOIN anc ON p.id = anc.parent_id
                            WHERE anc.depth < 16
                        )
                        SELECT path FROM anc ORDER BY depth DESC LIMIT 1
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
                ON CONFLICT(domain, local_id) DO UPDATE
                    SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;
                DELETE FROM cloud_sync_tombstones
                WHERE domain = 'folders'
                  AND record_key = (
                      SELECT sync_key FROM cloud_sync_entity_meta
                      WHERE domain = 'folders' AND local_id = new.id
                  );
            END;

            CREATE TRIGGER cloud_sync_folders_au
            AFTER UPDATE OF name, position, parent_id ON folders
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                SELECT
                    'folders',
                    COALESCE(
                        (SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = old.id),
                        old.name
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE COALESCE(
                    (SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = old.id),
                    old.name
                ) != (
                    WITH RECURSIVE anc(id, parent_id, path, depth) AS (
                        SELECT f.id, f.parent_id, f.name, 1
                        FROM folders f
                        WHERE f.id = new.id
                        UNION ALL
                        SELECT p.id, p.parent_id, p.name || char(31) || anc.path, anc.depth + 1
                        FROM folders p
                        JOIN anc ON p.id = anc.parent_id
                        WHERE anc.depth < 16
                    )
                    SELECT path FROM anc ORDER BY depth DESC LIMIT 1
                )
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;

                INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
                VALUES (
                    'folders',
                    new.id,
                    (
                        WITH RECURSIVE anc(id, parent_id, path, depth) AS (
                            SELECT f.id, f.parent_id, f.name, 1
                            FROM folders f
                            WHERE f.id = new.id
                            UNION ALL
                            SELECT p.id, p.parent_id, p.name || char(31) || anc.path, anc.depth + 1
                            FROM folders p
                            JOIN anc ON p.id = anc.parent_id
                            WHERE anc.depth < 16
                        )
                        SELECT path FROM anc ORDER BY depth DESC LIMIT 1
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
                ON CONFLICT(domain, local_id) DO UPDATE
                    SET sync_key = excluded.sync_key, updated_at = excluded.updated_at;

                DELETE FROM cloud_sync_tombstones
                WHERE domain = 'folders'
                  AND record_key = (
                      SELECT sync_key FROM cloud_sync_entity_meta
                      WHERE domain = 'folders' AND local_id = new.id
                  );
            END;

            CREATE TRIGGER cloud_sync_folders_ad
            AFTER DELETE ON folders
            BEGIN
                INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                VALUES (
                    'folders',
                    COALESCE(
                        (SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = old.id),
                        old.name
                    ),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
                ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at;
                DELETE FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = old.id;
            END;
            "#,
        ),
        // v51: covering index for the adaptive-refresh scheduler's per-feed
        // "latest 10 articles" lookup. Without it SQLite reads every article
        // of the feed and sorts them in a temp B-tree on every scheduler tick;
        // with it the query is an index-only range scan in the requested order.
        M::up(
            "CREATE INDEX IF NOT EXISTS idx_articles_feed_sort
                ON articles(feed_id,
                            datetime(COALESCE(published_at, fetched_at)) DESC,
                            id DESC,
                            published_at,
                            fetched_at);",
        ),
    ])
});

/// Register Papr's custom SQL scalar functions on a freshly opened connection.
///
/// SQLite's built-in `LOWER()` only case-folds ASCII (it has no Unicode
/// awareness without the ICU extension, which the bundled build omits). Rust's
/// `str::to_lowercase()` is fully Unicode-aware. Anywhere a query needs to
/// match the case-folding the Rust code does — notably `preview_rule`, which
/// must agree with `rule_matches`'s `to_lowercase()` so the rule preview counts
/// exactly the articles live ingestion would act on — `unicode_lower` provides
/// it. SQLite scalar functions are per-connection, so this runs for every
/// connection (the writer and each pooled reader).
fn register_functions(conn: &Connection) -> AppResult<()> {
    conn.create_scalar_function(
        "unicode_lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            // A NULL argument folds to NULL; callers `COALESCE` beforehand, but
            // staying total here keeps the function safe to use bare.
            let value: Option<String> = ctx.get(0)?;
            Ok(value.map(|s| s.to_lowercase()))
        },
    )?;
    // `regexp(pattern, text)` backs the rules' `regex` operator on the SQL
    // side (`preview_rule` / `apply_rule_to_existing`). Compilation goes
    // through the same memoised `RuleCondition::compile` the ingestion matcher
    // uses, so a pattern means exactly the same thing in both places; an
    // invalid pattern yields false (never matches) rather than an error — the
    // matcher treats it the same way, and save-time validation rejects it.
    conn.create_scalar_function(
        "regexp",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            // NULL in → false out, both for the pattern and the text: an
            // unusable input "never matches", mirroring how an invalid
            // pattern behaves below.
            let pattern: Option<String> = ctx.get(0)?;
            let text: Option<String> = ctx.get(1)?;
            let (Some(pattern), Some(text)) = (pattern, text) else {
                return Ok(false);
            };
            Ok(RuleCondition::compile(&pattern).is_some_and(|re| re.is_match(&text)))
        },
    )?;
    // The embedding indexer's "needs re-embedding" check compares the stored
    // `content_hash` with a hash of the current title + body. Doing it in SQL
    // keeps the pending query O(rows in scope) instead of pulling every body
    // into Rust just to hash it.
    // Three inputs, mirroring `build_passage_input`: title, feed title, body.
    conn.create_scalar_function(
        "papr_content_hash",
        3,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let title: Option<String> = ctx.get(0)?;
            let feed_title: Option<String> = ctx.get(1)?;
            let body: Option<String> = ctx.get(2)?;
            Ok(crate::embeddings::content_hash_for_embedding(
                &title.unwrap_or_default(),
                &feed_title.unwrap_or_default(),
                &body.unwrap_or_default(),
            ))
        },
    )?;
    Ok(())
}

/// Open the writer connection: run migrations and set the write-side pragmas.
/// WAL mode is persisted in the database header, so reader connections opened
/// afterwards inherit it automatically.
pub fn open(path: &Path) -> AppResult<Connection> {
    let mut conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    MIGRATIONS.to_latest(&mut conn)?;
    register_functions(&conn)?;
    Ok(conn)
}

/// Open a read-only connection for the UI query pool. Under WAL these run
/// concurrently with the writer, so interface reads never block on a
/// background refresh. `query_only` is a safety net against an accidental
/// write on a pooled reader. Must be called after `open` has migrated.
pub fn open_reader(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.pragma_update(None, "query_only", true)?;
    register_functions(&conn)?;
    Ok(conn)
}

/// Default number of read-only SQLite connections in a [`DbPool`].
pub const READ_POOL_SIZE: usize = 4;

struct DbPoolInner {
    read_only: bool,
    writer_sem: std::sync::Arc<tokio::sync::Semaphore>,
    writer: std::sync::Mutex<Option<Connection>>,
    reader_sem: std::sync::Arc<tokio::sync::Semaphore>,
    readers: std::sync::Mutex<Vec<Connection>>,
    reader_count: usize,
    write_revision: AtomicU64,
    db_path: Option<PathBuf>,
    #[cfg(test)]
    writer_acquisitions: std::sync::atomic::AtomicUsize,
}

/// Computes a fast, zero-SQLite-query fingerprint of a file-backed database
/// and its WAL/SHM sidecars so external writers (such as `papr-cli`) also
/// invalidate revision-gated HTTP caches.
///
/// Only the main DB file metadata, `-wal` file metadata, and the 48-byte
/// `WalIndexHdr` (`aHdr[0]`) of `-shm` are hashed. Reader marks live later in
/// `-shm` (offset 96+), so read-only queries leave this fingerprint unchanged.
fn external_file_fingerprint(path: &Path) -> u64 {
    use std::io::Read;

    let mut hash: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    };

    let mix_meta = |p: &Path, mix: &mut dyn FnMut(&[u8])| {
        if let Ok(meta) = std::fs::metadata(p) {
            mix(&meta.len().to_le_bytes());
            if let Ok(mtime) = meta.modified() {
                if let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH) {
                    mix(&dur.as_secs().to_le_bytes());
                    mix(&dur.subsec_nanos().to_le_bytes());
                }
            }
        } else {
            mix(&[0u8]);
        }
    };

    mix_meta(path, &mut mix);

    let mut wal_os = path.as_os_str().to_os_string();
    wal_os.push("-wal");
    mix_meta(Path::new(&wal_os), &mut mix);

    let mut shm_os = path.as_os_str().to_os_string();
    shm_os.push("-shm");
    if let Ok(mut f) = std::fs::File::open(Path::new(&shm_os)) {
        let mut hdr = [0u8; 48];
        if let Ok(n) = f.read(&mut hdr) {
            mix(&hdr[..n]);
        }
    }

    hash
}

struct ReaderGuard {
    inner: std::sync::Arc<DbPoolInner>,
    conn: Option<Connection>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for ReaderGuard {
    fn drop(&mut self) {
        // Push the connection back BEFORE `_permit` is dropped (Rust drops
        // struct fields after `Drop::drop` returns), so any waiter woken by
        // the permit release is guaranteed to find a connection in `readers`.
        if let Some(conn) = self.conn.take() {
            // A read closure can open a deferred transaction (for example
            // `topics::compute_health` or `search::related_articles`). If it
            // unwinds or returns before ending that transaction, roll it back
            // before pooling the connection; otherwise the next read on this
            // connection keeps seeing the old snapshot (or fails to start a
            // transaction).
            if !conn.is_autocommit() {
                if let Err(e) = conn.execute_batch("ROLLBACK") {
                    log::warn!("DbPool: failed to roll back uncommitted read transaction: {e}");
                }
            }
            let mut stack = self.inner.readers.lock().unwrap_or_else(|e| e.into_inner());
            stack.push(conn);
        }
    }
}

struct WriterGuard {
    inner: std::sync::Arc<DbPoolInner>,
    conn: Option<Connection>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for WriterGuard {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            if !conn.is_autocommit() {
                if let Err(e) = conn.execute_batch("ROLLBACK") {
                    log::warn!("DbPool: failed to roll back uncommitted write transaction: {e}");
                }
            }
            let mut slot = self.inner.writer.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(conn);
        }
    }
}

/// Async SQLite connection pool that offloads every query to
/// `tokio::task::spawn_blocking` and checks out readers idle-first.
///
/// Raw [`rusqlite::Connection`] handles stay private inside the pool so async
/// callers cannot run synchronous SQLite work on Tokio worker threads.
#[derive(Clone)]
pub struct DbPool {
    inner: std::sync::Arc<DbPoolInner>,
}

impl DbPool {
    /// Open a pool at `path` with 1 writer connection and [`READ_POOL_SIZE`]
    /// read-only connections.
    pub fn open(path: &Path) -> AppResult<Self> {
        Self::open_with_readers(path, READ_POOL_SIZE)
    }

    /// Open a pool at `path` with 1 writer connection and `reader_count`
    /// read-only connections (clamped to at least 1).
    pub fn open_with_readers(path: &Path, reader_count: usize) -> AppResult<Self> {
        let reader_count = reader_count.max(1);
        let writer = open(path)?;
        let readers = (0..reader_count)
            .map(|_| open_reader(path))
            .collect::<AppResult<Vec<_>>>()?;
        Ok(Self::from_connections_with_path(
            Some(writer),
            readers,
            Some(path.to_path_buf()),
        ))
    }

    /// Open a read-only pool at `path` with [`READ_POOL_SIZE`] `PRAGMA query_only = true`
    /// reader connections, skipping writer creation and schema migrations.
    pub fn open_read_only(path: &Path) -> AppResult<Self> {
        Self::open_read_only_with_readers(path, READ_POOL_SIZE)
    }

    /// Open a read-only pool at `path` with `reader_count` `PRAGMA query_only = true`
    /// reader connections (clamped to at least 1), skipping writer creation and
    /// schema migrations.
    pub fn open_read_only_with_readers(path: &Path, reader_count: usize) -> AppResult<Self> {
        let reader_count = reader_count.max(1);
        let readers = (0..reader_count)
            .map(|_| open_reader(path))
            .collect::<AppResult<Vec<_>>>()?;
        Ok(Self::from_connections_with_path(
            None,
            readers,
            Some(path.to_path_buf()),
        ))
    }

    /// Wrap an already-opened writer and non-empty set of reader connections.
    pub fn from_connections(writer: Connection, readers: Vec<Connection>) -> Self {
        Self::from_connections_with_path(Some(writer), readers, None)
    }

    fn from_connections_with_path(
        writer: Option<Connection>,
        readers: Vec<Connection>,
        db_path: Option<PathBuf>,
    ) -> Self {
        assert!(
            !readers.is_empty(),
            "DbPool requires at least one reader connection"
        );
        let read_only = writer.is_none();
        let reader_count = readers.len();
        Self {
            inner: std::sync::Arc::new(DbPoolInner {
                read_only,
                writer_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(usize::from(
                    !read_only,
                ))),
                writer: std::sync::Mutex::new(writer),
                reader_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(reader_count)),
                readers: std::sync::Mutex::new(readers),
                reader_count,
                write_revision: AtomicU64::new(1),
                db_path,
                #[cfg(test)]
                writer_acquisitions: std::sync::atomic::AtomicUsize::new(0),
            }),
        }
    }

    /// Whether this pool was opened without a writer connection.
    pub fn is_read_only(&self) -> bool {
        self.inner.read_only
    }

    /// Monotonic write revision counter incremented whenever [`Self::write_mut`]
    /// commits a SQLite modification (`conn.total_changes()` increases).
    pub fn revision(&self) -> u64 {
        self.inner.write_revision.load(Ordering::Acquire)
    }

    /// Revision token suitable for HTTP `ETag` generation. Combines the
    /// in-process [`Self::revision`] with a fast file/WAL fingerprint when the
    /// pool is backed by a file on disk, so external SQLite writes (such as CLI
    /// mutations) invalidate caches without executing any SQLite query.
    pub fn revision_token(&self) -> String {
        let rev = self.revision();
        match &self.inner.db_path {
            Some(path) => format!("{rev}-{:016x}", external_file_fingerprint(path)),
            None => rev.to_string(),
        }
    }

    /// Total number of reader connections managed by this pool.
    pub fn reader_count(&self) -> usize {
        self.inner.reader_count
    }

    /// Number of reader connections currently idle and ready for checkout.
    pub fn available_readers(&self) -> usize {
        self.inner.reader_sem.available_permits()
    }

    #[cfg(test)]
    pub(crate) fn writer_acquisitions(&self) -> usize {
        self.inner
            .writer_acquisitions
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn reset_writer_acquisitions(&self) {
        self.inner
            .writer_acquisitions
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    /// Run a read-only closure on an idle reader connection inside
    /// `tokio::task::spawn_blocking`.
    pub async fn read<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        let permit = self
            .inner
            .reader_sem
            .clone()
            .acquire_owned()
            .await
            .expect("DbPool reader semaphore closed");
        let conn = {
            let mut stack = self.inner.readers.lock().unwrap_or_else(|e| e.into_inner());
            stack
                .pop()
                .expect("DbPool reader permit acquired but reader stack empty")
        };
        let guard = ReaderGuard {
            inner: std::sync::Arc::clone(&self.inner),
            conn: Some(conn),
            _permit: permit,
        };
        match tokio::task::spawn_blocking(move || {
            let conn = guard.conn.as_ref().expect("ReaderGuard missing connection");
            f(conn)
        })
        .await
        {
            Ok(result) => result,
            Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
            Err(err) => panic!("DbPool read blocking task failed: {err}"),
        }
    }

    /// Run a read/write closure on the exclusive writer connection inside
    /// `tokio::task::spawn_blocking`.
    ///
    /// On a read-only pool (created via [`Self::open_read_only`]), falls back
    /// to a `PRAGMA query_only = true` reader connection so SQLite rejects any
    /// write cleanly without panicking. Callers that want an immediate error
    /// before running the closure can use [`Self::try_write`].
    pub async fn write<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        self.write_mut(move |conn| f(conn)).await
    }

    /// Fallible variant of [`Self::write`] that immediately returns an error
    /// when called on a read-only pool.
    pub async fn try_write<F, R>(&self, f: F) -> AppResult<R>
    where
        F: FnOnce(&Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        if self.inner.read_only {
            return Err(AppError::other(
                "cannot execute write on a read-only DbPool",
            ));
        }
        Ok(self.write(f).await)
    }

    /// Fallible variant of [`Self::write_mut`] that immediately returns an
    /// error when called on a read-only pool.
    pub async fn try_write_mut<F, R>(&self, f: F) -> AppResult<R>
    where
        F: FnOnce(&mut Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        if self.inner.read_only {
            return Err(AppError::other(
                "cannot execute write on a read-only DbPool",
            ));
        }
        Ok(self.write_mut(f).await)
    }

    /// Execute a synchronous write closure requiring `&mut Connection` (e.g.
    /// `conn.transaction()`) on the exclusive writer connection inside
    /// `tokio::task::spawn_blocking`.
    pub async fn write_mut<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&mut Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        if self.inner.read_only {
            let permit = self
                .inner
                .reader_sem
                .clone()
                .acquire_owned()
                .await
                .expect("DbPool reader semaphore closed");
            let conn = {
                let mut stack = self.inner.readers.lock().unwrap_or_else(|e| e.into_inner());
                stack
                    .pop()
                    .expect("DbPool reader permit acquired but reader stack empty")
            };
            let mut guard = ReaderGuard {
                inner: std::sync::Arc::clone(&self.inner),
                conn: Some(conn),
                _permit: permit,
            };
            return match tokio::task::spawn_blocking(move || {
                let conn = guard.conn.as_mut().expect("ReaderGuard missing connection");
                f(conn)
            })
            .await
            {
                Ok(result) => result,
                Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
                Err(err) => panic!("DbPool read-only write blocking task failed: {err}"),
            };
        }

        #[cfg(test)]
        self.inner
            .writer_acquisitions
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let permit = self
            .inner
            .writer_sem
            .clone()
            .acquire_owned()
            .await
            .expect("DbPool writer semaphore closed");
        let conn = {
            let mut slot = self.inner.writer.lock().unwrap_or_else(|e| e.into_inner());
            slot.take()
                .expect("DbPool writer permit acquired but writer slot empty")
        };
        let mut guard = WriterGuard {
            inner: std::sync::Arc::clone(&self.inner),
            conn: Some(conn),
            _permit: permit,
        };
        match tokio::task::spawn_blocking(move || {
            let conn = guard.conn.as_mut().expect("WriterGuard missing connection");
            let changes_before = conn.total_changes();
            let result = f(conn);
            if conn.is_autocommit() && conn.total_changes() != changes_before {
                guard.inner.write_revision.fetch_add(1, Ordering::Release);
            }
            result
        })
        .await
        {
            Ok(result) => result,
            Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
            Err(err) => panic!("DbPool write blocking task failed: {err}"),
        }
    }
}

// ─────────────────────────── folders ───────────────────────────

/// Maximum allowed folder nesting depth (1-based: root = 1, child = 2, ..., 16).
pub const MAX_FOLDER_DEPTH: usize = 16;

/// Separator used to encode canonical hierarchical folder paths in
/// `cloud_sync_entity_meta.sync_key` and `cloud_sync_tombstones.record_key`.
pub const FOLDER_PATH_SEP: char = '\x1f';

/// Cycle-safe recursive CTE matching `folder_id` and all of its descendants.
pub(crate) fn folder_subtree_cte_sql(param: &str) -> String {
    format!(
        "WITH RECURSIVE subtree(id) AS (\
             SELECT {param} \
             UNION \
             SELECT fl.id FROM folders fl JOIN subtree s ON fl.parent_id = s.id\
         ) SELECT id FROM subtree"
    )
}

/// Encode a folder path slice into its canonical sync key.
/// Single-segment paths equal the plain folder name for backward compatibility
/// with legacy flat cloud sync records.
pub fn folder_path_key(path: &[String]) -> String {
    path.join(&FOLDER_PATH_SEP.to_string())
}

/// Return the 1-based depth of `folder_id` (root = 1), guarded against cycles.
pub fn folder_depth(conn: &Connection, folder_id: i64) -> AppResult<usize> {
    let mut depth = 0usize;
    let mut visited = HashSet::new();
    let mut curr = Some(folder_id);
    while let Some(id) = curr {
        if !visited.insert(id) {
            break;
        }
        let parent: Option<Option<i64>> = conn
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(next_parent) = parent else {
            break;
        };
        depth += 1;
        curr = next_parent;
    }
    Ok(depth)
}

/// Return the height of the subtree rooted at `folder_id` (leaf = 1), guarded
/// against cycles.
fn folder_subtree_height(conn: &Connection, folder_id: i64) -> AppResult<usize> {
    let mut stmt = conn.prepare("SELECT id, parent_id FROM folders")?;
    let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))
    })?;
    for row in rows {
        let (id, parent_id) = row?;
        if let Some(pid) = parent_id {
            children.entry(pid).or_default().push(id);
        }
    }

    let mut max_height = 1usize;
    let mut visited = HashSet::new();
    let mut stack = vec![(folder_id, 1usize)];
    while let Some((curr, height)) = stack.pop() {
        if !visited.insert(curr) {
            continue;
        }
        if height > max_height {
            max_height = height;
        }
        if let Some(kids) = children.get(&curr) {
            for &kid in kids {
                if !visited.contains(&kid) {
                    stack.push((kid, height + 1));
                }
            }
        }
    }
    Ok(max_height)
}

/// Build the full path (root to leaf) for every folder in the database,
/// guarded against cycles and capped at [`MAX_FOLDER_DEPTH`].
pub fn folder_paths_map(conn: &Connection) -> AppResult<HashMap<i64, Vec<String>>> {
    let mut stmt = conn.prepare("SELECT id, name, parent_id FROM folders")?;
    let mut by_id: HashMap<i64, (String, Option<i64>)> = HashMap::new();
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<i64>>(2)?,
        ))
    })?;
    for row in rows {
        let (id, name, parent_id) = row?;
        by_id.insert(id, (name, parent_id));
    }

    let mut out = HashMap::with_capacity(by_id.len());
    for &id in by_id.keys() {
        let mut parts = Vec::new();
        let mut visited = HashSet::new();
        let mut curr = Some(id);
        while let Some(cid) = curr {
            if !visited.insert(cid) || parts.len() >= MAX_FOLDER_DEPTH {
                break;
            }
            if let Some((name, pid)) = by_id.get(&cid) {
                parts.push(name.clone());
                curr = *pid;
            } else {
                break;
            }
        }
        parts.reverse();
        out.insert(id, parts);
    }
    Ok(out)
}

/// Refresh `cloud_sync_entity_meta` and `cloud_sync_tombstones` for every
/// descendant folder (and bump `updated_at` for every feed) inside
/// `root_folder_id`'s subtree after a rename or move of `root_folder_id`.
fn refresh_folder_subtree_sync_meta(tx: &Connection, root_folder_id: i64) -> AppResult<()> {
    let subtree = folder_subtree_ids(tx, root_folder_id)?;
    if subtree.is_empty() {
        return Ok(());
    }
    let paths = folder_paths_map(tx)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", [], |r| {
        r.get(0)
    })?;

    for &fid in &subtree {
        if fid == root_folder_id {
            continue;
        }
        let Some(path) = paths.get(&fid) else {
            continue;
        };
        let new_key = folder_path_key(path);
        let old_key: Option<String> = tx
            .query_row(
                "SELECT sync_key FROM cloud_sync_entity_meta WHERE domain = 'folders' AND local_id = ?1",
                params![fid],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prev) = old_key {
            if prev != new_key {
                tx.execute(
                    "INSERT INTO cloud_sync_tombstones(domain, record_key, deleted_at)
                     VALUES ('folders', ?1, ?2)
                     ON CONFLICT(domain, record_key) DO UPDATE SET deleted_at = excluded.deleted_at",
                    params![prev, now],
                )?;
            }
        }
        tx.execute(
            "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
             VALUES ('folders', ?1, ?2, ?3)
             ON CONFLICT(domain, local_id) DO UPDATE
               SET sync_key = excluded.sync_key, updated_at = excluded.updated_at",
            params![fid, new_key, now],
        )?;
        tx.execute(
            "DELETE FROM cloud_sync_tombstones WHERE domain = 'folders' AND record_key = ?1",
            params![new_key],
        )?;
    }

    // Bump feed sync metadata for feeds inside the moved/renamed subtree so
    // remote devices re-link them to their updated canonical folder path.
    let cte = folder_subtree_cte_sql("?1");
    tx.execute(
        &format!(
            "INSERT INTO cloud_sync_entity_meta(domain, local_id, sync_key, updated_at)
             SELECT 'feeds', f.id, f.feed_url, ?2
             FROM feeds f
             WHERE f.source_type NOT IN ('newsletter', 'ai_dedup')
               AND f.folder_id IN ({cte})
             ON CONFLICT(domain, local_id) DO UPDATE
               SET sync_key = excluded.sync_key, updated_at = excluded.updated_at"
        ),
        params![root_folder_id, now],
    )?;
    Ok(())
}

/// Collect `folder_id` together with all of its descendant folder IDs.
///
/// Uses a `HashSet` visited guard so even a corrupted database containing a
/// cycle terminates cleanly without infinite recursion or duplicate IDs.
pub fn folder_subtree_ids(conn: &Connection, folder_id: i64) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare("SELECT id, parent_id FROM folders")?;
    let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))
    })?;
    for row in rows {
        let (id, parent_id) = row?;
        if let Some(pid) = parent_id {
            children.entry(pid).or_default().push(id);
        }
    }

    let mut result = Vec::new();
    let mut visited = HashSet::new();
    let mut stack = vec![folder_id];
    while let Some(curr) = stack.pop() {
        if !visited.insert(curr) {
            continue;
        }
        result.push(curr);
        if let Some(kids) = children.get(&curr) {
            for &kid in kids {
                if !visited.contains(&kid) {
                    stack.push(kid);
                }
            }
        }
    }
    Ok(result)
}

pub fn list_folders(conn: &Connection) -> AppResult<Vec<Folder>> {
    // Direct `unread_count` is computed here in SQL — over every feed directly
    // in the folder, *including* the hidden `ai_dedup` virtual sources, while
    // keeping the covering-index plan on `idx_feeds_folder` and
    // `idx_articles_unread_feed`. Subtree totals (parent + all descendants,
    // without double-counting) are then aggregated in Rust with cycle guards.
    let mut stmt = conn.prepare(
        "SELECT fl.id, fl.name, fl.position, fl.parent_id,
                (SELECT COUNT(*) FROM articles a
                 JOIN feeds f ON f.id = a.feed_id
                 WHERE f.folder_id = fl.id AND a.is_read = 0) AS unread_count
         FROM folders fl
         ORDER BY fl.position, fl.name",
    )?;
    let mut folders = stmt
        .query_map([], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                position: r.get(2)?,
                parent_id: r.get(3)?,
                unread_count: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    if folders.iter().any(|f| f.parent_id.is_some()) {
        let direct_unread: HashMap<i64, i64> =
            folders.iter().map(|f| (f.id, f.unread_count)).collect();
        let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
        for f in &folders {
            if let Some(pid) = f.parent_id {
                children.entry(pid).or_default().push(f.id);
            }
        }
        for folder in &mut folders {
            let mut total = 0i64;
            let mut visited = HashSet::new();
            let mut stack = vec![folder.id];
            while let Some(curr) = stack.pop() {
                if !visited.insert(curr) {
                    continue;
                }
                total += direct_unread.get(&curr).copied().unwrap_or(0);
                if let Some(kids) = children.get(&curr) {
                    for &kid in kids {
                        if !visited.contains(&kid) {
                            stack.push(kid);
                        }
                    }
                }
            }
            folder.unread_count = total;
        }
    }

    Ok(folders)
}

/// Create a folder under `parent_id` (`None` = top-level), or return the
/// existing sibling when a folder with the same name (case-insensitively)
/// already exists under the same parent.
///
/// Validates that `parent_id` exists when provided. Same-name folders under
/// different parents are allowed (e.g. `Work / News` and `Personal / News`).
pub fn create_folder_with_parent(
    conn: &Connection,
    name: &str,
    parent_id: Option<i64>,
) -> AppResult<i64> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::code("emptyFolderName"));
    }
    if let Some(pid) = parent_id {
        let exists: Option<i64> = conn
            .query_row("SELECT id FROM folders WHERE id = ?1", params![pid], |r| {
                r.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(AppError::code("parentFolderNotFound"));
        }
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM folders WHERE name = ?1 COLLATE NOCASE AND parent_id IS ?2",
            params![name, parent_id],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    if let Some(pid) = parent_id {
        if folder_depth(conn, pid)? >= MAX_FOLDER_DEPTH {
            return Err(AppError::code("folderDepthExceeded"));
        }
    }
    conn.execute(
        "INSERT INTO folders(name, position, parent_id)
         VALUES (?1, (SELECT COALESCE(MAX(position),0)+1 FROM folders), ?2)",
        params![name, parent_id],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Create a top-level folder, or return the existing top-level one when a
/// folder with the same name (case-insensitively) is already present.
pub fn create_folder(conn: &Connection, name: &str) -> AppResult<i64> {
    create_folder_with_parent(conn, name, None)
}

/// Rename a folder, rejecting a missing `id` (`folderNotFound`) or a name that
/// collides with a *different* sibling folder under the same parent.
pub fn rename_folder(conn: &Connection, id: i64, name: &str) -> AppResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::code("emptyFolderName"));
    }
    let tx = conn.unchecked_transaction()?;
    let parent_id: Option<i64> = tx
        .query_row(
            "SELECT parent_id FROM folders WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::code("folderNotFound"))?;
    let clash: Option<i64> = tx
        .query_row(
            "SELECT id FROM folders WHERE name = ?1 COLLATE NOCASE AND id != ?2 AND parent_id IS ?3",
            params![name, id, parent_id],
            |r| r.get(0),
        )
        .optional()?;
    if clash.is_some() {
        return Err(AppError::code("folderNameExists"));
    }
    tx.execute(
        "UPDATE folders SET name = ?2 WHERE id = ?1",
        params![id, name],
    )?;
    refresh_folder_subtree_sync_meta(&tx, id)?;
    tx.commit()?;
    Ok(())
}

/// Move a folder under `parent_id` (`None` = promote to top-level).
///
/// Strictly validates:
/// - `id` exists (`folderNotFound`);
/// - `parent_id` exists when `Some` (`parentFolderNotFound`);
/// - `parent_id` is neither `id` itself nor any descendant of `id` (`folderCycle`);
/// - Resulting subtree depth does not exceed [`MAX_FOLDER_DEPTH`] (`folderDepthExceeded`);
/// - No sibling under `parent_id` already has the same name (`folderNameExists`).
pub fn move_folder(conn: &Connection, id: i64, parent_id: Option<i64>) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    let row: Option<(String, Option<i64>)> = tx
        .query_row(
            "SELECT name, parent_id FROM folders WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((name, current_parent_id)) = row else {
        return Err(AppError::code("folderNotFound"));
    };
    if current_parent_id == parent_id {
        return Ok(());
    }
    if let Some(pid) = parent_id {
        if pid == id {
            return Err(AppError::code("folderCycle"));
        }
        let parent_exists: Option<i64> = tx
            .query_row("SELECT id FROM folders WHERE id = ?1", params![pid], |r| {
                r.get(0)
            })
            .optional()?;
        if parent_exists.is_none() {
            return Err(AppError::code("parentFolderNotFound"));
        }
        let subtree = folder_subtree_ids(&tx, id)?;
        if subtree.contains(&pid) {
            return Err(AppError::code("folderCycle"));
        }
        let target_depth = folder_depth(&tx, pid)?;
        let subtree_height = folder_subtree_height(&tx, id)?;
        if target_depth + subtree_height > MAX_FOLDER_DEPTH {
            return Err(AppError::code("folderDepthExceeded"));
        }
    }
    let clash: Option<i64> = tx
        .query_row(
            "SELECT id FROM folders WHERE name = ?1 COLLATE NOCASE AND id != ?2 AND parent_id IS ?3",
            params![name, id, parent_id],
            |r| r.get(0),
        )
        .optional()?;
    if clash.is_some() {
        return Err(AppError::code("folderNameExists"));
    }
    tx.execute(
        "UPDATE folders SET parent_id = ?2 WHERE id = ?1",
        params![id, parent_id],
    )?;
    refresh_folder_subtree_sync_meta(&tx, id)?;
    tx.commit()?;
    Ok(())
}

/// Delete a folder, promoting any direct child folders to the deleted folder's
/// `parent_id` (or `NULL` when deleting a top-level folder). Direct feeds keep
/// their existing `ON DELETE SET NULL` semantics (moved to ungrouped).
pub fn delete_folder(conn: &Connection, id: i64) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    let parent_id: Option<i64> = tx
        .query_row(
            "SELECT parent_id FROM folders WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let child_ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id FROM folders WHERE parent_id = ?1")?;
        let rows = stmt.query_map(params![id], |r| r.get::<_, i64>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.execute(
        "UPDATE folders SET parent_id = ?2 WHERE parent_id = ?1",
        params![id, parent_id],
    )?;
    tx.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
    // The UPDATE trigger only updates direct children's `sync_key`; refresh
    // each promoted child's subtree so grandchildren get updated keys / old-path
    // tombstones and feeds inside the promoted subtrees receive a fresh
    // `updated_at` for LWW cloud sync merge.
    for child_id in child_ids {
        refresh_folder_subtree_sync_meta(&tx, child_id)?;
    }
    tx.commit()?;
    Ok(())
}

// ─────────────────────────── feeds ───────────────────────────

pub fn find_feed_by_url(conn: &Connection, url: &str) -> AppResult<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT id FROM feeds WHERE feed_url = ?1",
            params![url],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn insert_feed(
    conn: &Connection,
    feed_url: &str,
    site_url: Option<&str>,
    title: &str,
    description: Option<&str>,
    source_type: SourceType,
    folder_id: Option<i64>,
) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO feeds(feed_url, site_url, title, description, source_type, folder_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            feed_url,
            site_url,
            title,
            description,
            source_type.as_str(),
            folder_id
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Promote a feed's `source_type` once its real kind is known from the parsed
/// document — but only when it is still the generic `'rss'`.
///
/// `add_feed` classifies a feed precisely (it has the parsed feed in hand and
/// runs `parse::refine_source_type`), but `import_opml` can only call
/// `parse::detect_source_type`, which inspects the URL alone and so cannot see
/// that a feed is a podcast (audio enclosures) or a Mastodon timeline. An
/// OPML-imported podcast therefore stays mislabelled `'rss'` forever, losing
/// its source badge and podcast-specific UI. The refresh loop calls this on
/// every successful fetch to correct such feeds from their first poll onward.
///
/// The `WHERE source_type = 'rss'` guard makes this strictly a promotion: a
/// feed already classified (youtube / bluesky / podcast / mastodon / reddit /
/// newsletter) is never touched, so a re-poll cannot demote or churn the type.
pub fn refine_feed_source_type(
    conn: &Connection,
    id: i64,
    source_type: SourceType,
) -> AppResult<()> {
    if source_type == SourceType::Rss {
        return Ok(());
    }
    conn.execute(
        "UPDATE feeds SET source_type = ?2
         WHERE id = ?1 AND source_type = 'rss'",
        params![id, source_type.as_str()],
    )?;
    Ok(())
}

/// The feed columns every feed-row query reads, in `map_feed_row` order —
/// shared by the whole-library list and the single-feed lookup so the two can
/// never drift.
const FEED_COLUMNS: &str = "\
    SELECT f.id, f.feed_url, f.site_url, f.title, f.description, f.favicon_url, \
           f.folder_id, f.source_type, f.last_fetched_at, f.fetch_error, \
           (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND a.is_read = 0), \
           f.refresh_interval_min, f.auto_translate, f.open_mode, \
           f.consecutive_failures, f.last_success_at, f.last_error_class, \
           f.next_retry_at, f.auto_paused_at \
    FROM feeds f";

pub fn list_feeds(conn: &Connection) -> AppResult<Vec<Feed>> {
    // The hidden `ai_dedup` virtual sources never appear in the sidebar /
    // feed management / OPML export surfaces: their articles surface through
    // the normal article list instead (see `NON_HTTP_SOURCE_TYPES` for the
    // refresh-side twin of this filter).
    let mut stmt = conn.prepare(&format!(
        "{FEED_COLUMNS} WHERE f.source_type != 'ai_dedup' ORDER BY f.title COLLATE NOCASE"
    ))?;
    let rows = stmt
        .query_map([], map_feed_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// One feed by id, or `None` when the id is unknown (deleted concurrently).
pub fn feed_by_id(conn: &Connection, id: i64) -> AppResult<Option<Feed>> {
    let mut stmt = conn.prepare(&format!("{FEED_COLUMNS} WHERE f.id = ?1"))?;
    stmt.query_row(params![id], map_feed_row)
        .optional()
        .map_err(Into::into)
}

/// A feed's current `feed_url`. The refresh-completion guard reads this under
/// the same write lock it would apply its outcome through: a feed re-pointed
/// mid-refresh (the edit-feed dialog) must not receive the old URL's result.
pub fn feed_url_by_id(conn: &Connection, id: i64) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT feed_url FROM feeds WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?)
}

fn map_feed_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Feed> {
    Ok(Feed {
        id: r.get(0)?,
        feed_url: r.get(1)?,
        site_url: r.get(2)?,
        title: r.get(3)?,
        description: r.get(4)?,
        favicon_url: r.get(5)?,
        folder_id: r.get(6)?,
        source_type: r.get(7)?,
        last_fetched_at: r.get(8)?,
        fetch_error: r.get(9)?,
        unread_count: r.get(10)?,
        refresh_interval_min: r.get(11)?,
        auto_translate: r.get::<_, i64>(12)? != 0,
        open_mode: r.get(13)?,
        consecutive_failures: r.get(14)?,
        last_success_at: r.get(15)?,
        last_error_class: r.get(16)?,
        next_retry_at: r.get(17)?,
        auto_paused_at: r.get(18)?,
    })
}

/// A feed the scheduler should fetch: `(id, feed_url, etag, last_modified)` —
/// the last two are the stored revalidators for a conditional GET.
pub type FeedToRefresh = (i64, String, Option<String>, Option<String>);

/// The `IN (…)` operand list naming every built-in parser's `source_type` —
/// the parser leg's query filter (`refresh::poll_parsers`). Mirrors the
/// registry in `ingestion::parsers`; a cross-check test pins the two
/// together so a new parser cannot be half-registered.
pub const PARSER_SOURCE_TYPES_IN: &str = "('x', 'xiaohongshu', 'kuaishou')";

/// The `NOT IN (…)` operand list every plain-HTTP query filters with:
/// newsletters (IMAP leg), the built-in parser source types (parser leg), the
/// engine-run rsshub sources (engine leg), CSS-selector HTML feeds
/// (`html_selector` leg), local custom script feeds (`custom_script` leg), and
/// the hidden AI-dedup virtual sources (whose `papr-internal://` URLs are not
/// fetchable documents at all).
pub const NON_HTTP_SOURCE_TYPES: &str =
    "('newsletter', 'x', 'xiaohongshu', 'kuaishou', 'rsshub', 'html_selector', 'custom_script', 'ai_dedup')";

#[derive(Clone, Copy)]
enum RefreshQueryScope {
    All,
    Due(i64),
    Feed(i64),
    Folder(i64),
}

fn query_scoped_refresh<T, F>(
    conn: &Connection,
    base_sql: &str,
    has_where: bool,
    feed_prefix: &str,
    scope: RefreshQueryScope,
    map_row: F,
) -> AppResult<Vec<T>>
where
    F: FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
{
    let clause = if has_where { "AND" } else { "WHERE" };
    let rows = match scope {
        RefreshQueryScope::All => {
            let mut stmt = conn.prepare(base_sql)?;
            let rows = stmt
                .query_map([], map_row)?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        }
        RefreshQueryScope::Due(global_min) => {
            let sql = format!(
                "{base_sql} {clause} COALESCE({feed_prefix}refresh_interval_min, ?1) < ?2\n\
                 AND {feed_prefix}auto_paused_at IS NULL\n\
                 AND ({feed_prefix}next_retry_at IS NULL OR datetime({feed_prefix}next_retry_at) <= datetime('now'))\n\
                 AND ( {feed_prefix}last_fetched_at IS NULL\n\
                       OR (julianday('now') - julianday({feed_prefix}last_fetched_at)) * 1440.0\n\
                          >= COALESCE({feed_prefix}refresh_interval_min, ?1) )"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![global_min, REFRESH_OFF_MINUTES], map_row)?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        }
        RefreshQueryScope::Feed(feed_id) => {
            let sql = format!("{base_sql} {clause} {feed_prefix}id = ?1");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![feed_id], map_row)?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        }
        RefreshQueryScope::Folder(folder_id) => {
            let cte = folder_subtree_cte_sql("?1");
            let sql = format!("{base_sql} {clause} {feed_prefix}folder_id IN ({cte})");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![folder_id], map_row)?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        }
    };
    Ok(rows)
}

fn map_feed_to_refresh(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeedToRefresh> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
}

fn query_http_feeds_to_refresh(
    conn: &Connection,
    scope: RefreshQueryScope,
) -> AppResult<Vec<FeedToRefresh>> {
    let base_sql = format!(
        "SELECT id, feed_url, etag, last_modified FROM feeds\n         WHERE source_type NOT IN {NON_HTTP_SOURCE_TYPES}"
    );
    query_scoped_refresh(conn, &base_sql, true, "", scope, map_feed_to_refresh)
}

/// All feeds that need an HTTP fetch. Newsletter, parser and rsshub sources
/// are excluded — newsletters are polled over IMAP, parser feeds are fetched
/// by the parser leg (see `refresh::poll_parsers`) and rsshub routes run
/// through the local engine (see `refresh::poll_rsshub`); none of their
/// feed_urls is a plain feed document a conditional GET could parse.
pub fn feeds_to_refresh(conn: &Connection) -> AppResult<Vec<FeedToRefresh>> {
    query_http_feeds_to_refresh(conn, RefreshQueryScope::All)
}

/// The "never auto-refresh" sentinel (minutes ≈ one year). The Settings panel
/// writes it as the global interval when auto-refresh is switched off, and a
/// per-feed interval can carry it to opt one feed out of automatic refresh.
pub const REFRESH_OFF_MINUTES: i64 = 525_600;

/// Non-parser feeds (newsletters excluded) that are *due* for a fetch: their effective interval —
/// the per-feed `refresh_interval_min`, or `global_min` when unset — has
/// elapsed since `last_fetched_at` (a never-fetched feed is always due). Feeds
/// whose effective interval is the "off" sentinel are excluded entirely. Used
/// by the background scheduler; the manual refresh still fetches every feed via
/// `feeds_to_refresh`.
pub fn feeds_due_for_refresh(conn: &Connection, global_min: i64) -> AppResult<Vec<FeedToRefresh>> {
    query_http_feeds_to_refresh(conn, RefreshQueryScope::Due(global_min))
}

/// Non-parser feeds for a single feed id — the per-feed manual refresh. An
/// empty result means the id is unknown or names a source polled elsewhere
/// (a newsletter over IMAP, an X timeline via the parser leg, or an rsshub
/// route via the engine leg).
pub fn feeds_to_refresh_for_feed(conn: &Connection, feed_id: i64) -> AppResult<Vec<FeedToRefresh>> {
    query_http_feeds_to_refresh(conn, RefreshQueryScope::Feed(feed_id))
}

/// Non-parser feeds in a folder — the per-folder manual refresh.
pub fn feeds_to_refresh_in_folder(
    conn: &Connection,
    folder_id: i64,
) -> AppResult<Vec<FeedToRefresh>> {
    query_http_feeds_to_refresh(conn, RefreshQueryScope::Folder(folder_id))
}

/// Set (or clear) a feed's per-feed refresh interval. `None` reverts the feed
/// to the global interval; `Some(REFRESH_OFF_MINUTES)` opts it out entirely.
pub fn set_feed_refresh_interval(
    conn: &Connection,
    id: i64,
    minutes: Option<i64>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET refresh_interval_min = ?2 WHERE id = ?1",
        params![id, minutes],
    )?;
    Ok(())
}

/// Toggle a feed's per-feed auto-translate flag. When on, opening an article
/// from this feed starts a translation into the configured target language.
pub fn set_feed_auto_translate(conn: &Connection, id: i64, enabled: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET auto_translate = ?2 WHERE id = ?1",
        params![id, enabled as i64],
    )?;
    Ok(())
}

/// Set (or clear) a feed's per-feed open mode: `"reader"`, `"extracted"` or
/// `"web"`. `None` reverts the feed to the default behaviour.
pub fn set_feed_open_mode(conn: &Connection, id: i64, mode: Option<&str>) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET open_mode = ?2 WHERE id = ?1",
        params![id, mode],
    )?;
    Ok(())
}

/// Refresh a feed's metadata from its parsed document. A `None` *or empty*
/// field leaves the stored value untouched. The feed-supplied `title` is
/// applied only when the user has *not* renamed the feed by hand
/// (`custom_title = 0`); otherwise `update_feed_meta` would revert a manual
/// rename on the next poll.
///
/// Empty strings are treated exactly like `None` (`NULLIF(?, '')`): `feed-rs`
/// parses a `<title></title>` element as `Some("")`, and the scheduler's
/// refresh path passes the parsed title straight through. Without the
/// `NULLIF` guard, a feed that momentarily serves an empty `<title>` would
/// overwrite a perfectly good feed name with a blank string in the sidebar —
/// `COALESCE` only skips a SQL `NULL`, not an empty string. `add_feed`
/// already filters empty titles on the subscribe path; this makes the
/// periodic-refresh path just as safe, and applies the same protection to
/// the other metadata columns.
pub fn update_feed_meta(
    conn: &Connection,
    id: i64,
    title: Option<&str>,
    site_url: Option<&str>,
    description: Option<&str>,
    favicon_url: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET
            title       = CASE WHEN custom_title = 1 THEN title
                               ELSE COALESCE(NULLIF(?2, ''), title) END,
            site_url    = COALESCE(NULLIF(?3, ''), site_url),
            description = COALESCE(NULLIF(?4, ''), description),
            favicon_url = COALESCE(NULLIF(?5, ''), favicon_url)
         WHERE id = ?1",
        params![id, title, site_url, description, favicon_url],
    )?;
    Ok(())
}

/// Number of consecutive failures after which a feed is automatically paused
/// in background `Due` scheduling until the user retries or resumes it.
pub const AUTO_PAUSE_FAILURE_THRESHOLD: i64 = 5;

/// Upper bound on exponential backoff delay (24 hours in minutes).
pub const MAX_BACKOFF_MINUTES: i64 = 24 * 60;

/// Compute the exponential backoff delay (in minutes) for a failed fetch.
pub fn backoff_minutes_for_failure(consecutive_failures: i64, error_class: FeedErrorClass) -> i64 {
    let base: i64 = match error_class {
        FeedErrorClass::RateLimited => 30,
        _ => 15,
    };
    let shift = consecutive_failures.saturating_sub(1).clamp(0, 10) as u32;
    base.saturating_mul(1_i64 << shift).min(MAX_BACKOFF_MINUTES)
}

pub fn set_feed_fetch_state(
    conn: &Connection,
    id: i64,
    etag: Option<&str>,
    last_modified: Option<&str>,
    error: Option<&str>,
) -> AppResult<()> {
    if let Some(err) = error {
        conn.execute(
            "UPDATE feeds SET etag = ?2, last_modified = ?3 WHERE id = ?1",
            params![id, etag, last_modified],
        )?;
        record_feed_failure(conn, id, err, FeedErrorClass::NetworkError)?;
    } else {
        conn.execute(
            "UPDATE feeds SET etag = ?2, last_modified = ?3, fetch_error = NULL,
                              last_fetched_at = datetime('now'),
                              last_success_at = datetime('now'),
                              consecutive_failures = 0,
                              last_error_class = NULL,
                              next_retry_at = NULL,
                              auto_paused_at = NULL
             WHERE id = ?1",
            params![id, etag, last_modified],
        )?;
    }
    Ok(())
}

/// Record a successful fetch that produced no changes (304 Not Modified).
pub fn touch_feed(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET last_fetched_at = datetime('now'),
                          last_success_at = datetime('now'),
                          fetch_error = NULL,
                          last_error_class = NULL,
                          consecutive_failures = 0,
                          next_retry_at = NULL,
                          auto_paused_at = NULL
         WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

/// A single feed's `last_fetched_at` timestamp, if it has ever been fetched.
pub fn feed_last_fetched(conn: &Connection, id: i64) -> AppResult<Option<String>> {
    Ok(conn.query_row(
        "SELECT last_fetched_at FROM feeds WHERE id = ?1",
        params![id],
        |r| r.get::<_, Option<String>>(0),
    )?)
}

/// Record a failed fetch with a structured [`FeedErrorClass`], incrementing
/// `consecutive_failures`, applying capped exponential backoff to
/// `next_retry_at`, and setting `auto_paused_at` when HTTP `410 Gone` is
/// observed or the hard-failure threshold is reached.
pub fn record_feed_failure(
    conn: &Connection,
    id: i64,
    error: &str,
    error_class: FeedErrorClass,
) -> AppResult<()> {
    let current_failures: i64 = conn
        .query_row(
            "SELECT consecutive_failures FROM feeds WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let next_failures = current_failures.saturating_add(1);
    let should_auto_pause =
        error_class == FeedErrorClass::Gone || next_failures >= AUTO_PAUSE_FAILURE_THRESHOLD;

    if should_auto_pause {
        conn.execute(
            "UPDATE feeds SET last_fetched_at = datetime('now'),
                              fetch_error = ?2,
                              last_error_class = ?3,
                              consecutive_failures = ?4,
                              next_retry_at = NULL,
                              auto_paused_at = COALESCE(auto_paused_at, datetime('now'))
             WHERE id = ?1",
            params![id, error, error_class.as_str(), next_failures],
        )?;
    } else {
        let delay_minutes = backoff_minutes_for_failure(next_failures, error_class);
        let modifier = format!("+{delay_minutes} minutes");
        conn.execute(
            "UPDATE feeds SET last_fetched_at = datetime('now'),
                              fetch_error = ?2,
                              last_error_class = ?3,
                              consecutive_failures = ?4,
                              next_retry_at = datetime('now', ?5),
                              auto_paused_at = NULL
             WHERE id = ?1",
            params![id, error, error_class.as_str(), next_failures, modifier],
        )?;
    }
    Ok(())
}

/// Record a failed fetch, keeping the previous content untouched.
pub fn set_feed_error(conn: &Connection, id: i64, error: &str) -> AppResult<()> {
    record_feed_failure(conn, id, error, FeedErrorClass::NetworkError)
}

/// Record a feed error that must not back the feed off or count toward
/// auto-pause — for conditions whose retry cadence is governed elsewhere: the
/// Xiaohongshu platform circuit breaker, or a missing browser runtime that no
/// amount of waiting fixes. Only the error shown for the feed changes.
pub fn set_feed_error_without_backoff(
    conn: &Connection,
    id: i64,
    error: &str,
    error_class: FeedErrorClass,
) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET fetch_error = ?2, last_error_class = ?3 WHERE id = ?1",
        params![id, error, error_class.as_str()],
    )?;
    Ok(())
}

/// Put every Xiaohongshu feed back into rotation once its platform-level
/// circuit breaker closed (reset, cookie sync or a clean half-open probe):
/// drop the trip's error along with any backoff or auto-pause it caused, and
/// make the feed due on the very next scheduler tick — the failed attempts
/// must not keep it waiting out a refresh interval it never actually got.
/// Returns the number of feeds recovered.
pub fn recover_xiaohongshu_feeds(conn: &Connection) -> AppResult<usize> {
    Ok(conn.execute(
        "UPDATE feeds SET fetch_error = NULL,
                          last_error_class = NULL,
                          consecutive_failures = 0,
                          next_retry_at = NULL,
                          auto_paused_at = NULL,
                          last_fetched_at = NULL
         WHERE source_type = 'xiaohongshu'",
        [],
    )?)
}

/// Persist a permanent (`301`/`308`) redirect target for `feed_id` while
/// guarding against concurrent user edits (`feed_url = expected_old_url`) and
/// `feeds.feed_url` uniqueness collisions with another subscription.
///
/// Returns `Ok(true)` if the row's `feed_url` was updated, `Ok(false)` when
/// skipped (unchanged, stale, or colliding).
pub fn update_feed_url_on_permanent_redirect(
    conn: &Connection,
    feed_id: i64,
    expected_old_url: &str,
    new_url: &str,
) -> AppResult<bool> {
    let trimmed = new_url.trim();
    if trimmed.is_empty() || trimmed == expected_old_url {
        return Ok(false);
    }
    let collision: bool = conn
        .query_row(
            "SELECT 1 FROM feeds WHERE feed_url = ?1 AND id != ?2 LIMIT 1",
            params![trimmed, feed_id],
            |_| Ok(true),
        )
        .optional()?
        .unwrap_or(false);
    if collision {
        log::warn!(
            "skipping permanent redirect for feed {feed_id} to {trimmed}: URL already subscribed"
        );
        return Ok(false);
    }
    let changed = conn.execute(
        "UPDATE feeds SET feed_url = ?3 WHERE id = ?1 AND feed_url = ?2",
        params![feed_id, expected_old_url, trimmed],
    )?;
    Ok(changed > 0)
}

pub fn delete_feed(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM feeds WHERE id = ?1", params![id])?;
    Ok(())
}

/// Pause or resume a batch of feeds.
///
/// Pausing sets `refresh_interval_min = REFRESH_OFF_MINUTES` (without deleting
/// any rows or articles). Resuming clears `auto_paused_at`, `next_retry_at`,
/// `consecutive_failures`, `fetch_error`, `last_error_class`, and reverts an
/// explicit "never" interval back to the global default (`NULL`).
pub fn bulk_set_feeds_paused(
    conn: &Connection,
    feed_ids: &[i64],
    paused: bool,
) -> AppResult<usize> {
    if feed_ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    let mut updated = 0usize;
    for &id in feed_ids {
        let changed = if paused {
            tx.execute(
                "UPDATE feeds SET refresh_interval_min = ?2
                 WHERE id = ?1 AND source_type != 'ai_dedup'",
                params![id, REFRESH_OFF_MINUTES],
            )?
        } else {
            tx.execute(
                "UPDATE feeds SET auto_paused_at = NULL,
                                  next_retry_at = NULL,
                                  consecutive_failures = 0,
                                  fetch_error = NULL,
                                  last_error_class = NULL,
                                  refresh_interval_min = CASE
                                      WHEN refresh_interval_min >= ?2 THEN NULL
                                      ELSE refresh_interval_min
                                  END
                 WHERE id = ?1 AND source_type != 'ai_dedup'",
                params![id, REFRESH_OFF_MINUTES],
            )?
        };
        updated += changed;
    }
    tx.commit()?;
    Ok(updated)
}

/// Move a batch of feeds into `folder_id` (or ungrouped when `None`).
pub fn bulk_move_feeds(
    conn: &Connection,
    feed_ids: &[i64],
    folder_id: Option<i64>,
) -> AppResult<usize> {
    if feed_ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    let mut updated = 0usize;
    for &id in feed_ids {
        updated += tx.execute(
            "UPDATE feeds SET folder_id = ?2
             WHERE id = ?1 AND source_type != 'ai_dedup'",
            params![id, folder_id],
        )?;
    }
    tx.commit()?;
    Ok(updated)
}

/// Delete a batch of feeds in a single transaction, returning the deleted
/// [`Feed`] snapshots so callers can perform any post-delete cleanup (such as
/// clearing parser state).
pub fn bulk_delete_feeds(conn: &Connection, feed_ids: &[i64]) -> AppResult<Vec<Feed>> {
    if feed_ids.is_empty() {
        return Ok(Vec::new());
    }
    let tx = conn.unchecked_transaction()?;
    let mut deleted = Vec::new();
    for &id in feed_ids {
        if let Some(feed) = feed_by_id(&tx, id)? {
            if feed.source_type == SourceType::AiDedup.as_str() {
                continue;
            }
            tx.execute("DELETE FROM feeds WHERE id = ?1", params![id])?;
            deleted.push(feed);
        }
    }
    tx.commit()?;
    Ok(deleted)
}

/// Audit all user-subscribed feeds (excluding hidden `ai_dedup` sources) and
/// classify them into Failing, Lagging, Dormant, and High-noise buckets.
pub fn get_feed_health_summary(
    conn: &Connection,
    dormant_days: i64,
    high_noise_days: i64,
    high_noise_threshold: i64,
) -> AppResult<FeedHealthSummary> {
    let dormant_days = dormant_days.clamp(1, 3650);
    let high_noise_days = high_noise_days.clamp(1, 365);
    let high_noise_threshold = high_noise_threshold.clamp(1, 10_000);
    let global_interval_min = setting_parsed::<i64>(conn, "refresh_interval_min", 30);
    let recent_modifier = format!("-{high_noise_days} days");

    let mut stmt = conn.prepare(
        "SELECT f.id, f.feed_url, f.site_url, f.title, f.favicon_url,
                f.folder_id, fo.name, f.source_type,
                f.last_fetched_at, f.last_success_at, f.fetch_error,
                f.last_error_class, f.consecutive_failures,
                f.next_retry_at, f.auto_paused_at, f.refresh_interval_min,
                (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND a.is_read = 0) AS unread_count,
                (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id) AS total_articles,
                (SELECT COUNT(*) FROM articles a
                  WHERE a.feed_id = f.id
                    AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', ?1)) AS recent_article_count,
                (SELECT COUNT(*) FROM articles a
                  WHERE a.feed_id = f.id
                    AND a.is_read = 0
                    AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', ?1)) AS recent_unread_count,
                (SELECT MAX(datetime(COALESCE(a.published_at, a.fetched_at)))
                   FROM articles a WHERE a.feed_id = f.id) AS last_article_at,
                CASE
                    WHEN COALESCE(
                             f.last_success_at,
                             CASE WHEN f.fetch_error IS NULL AND f.consecutive_failures = 0 THEN f.last_fetched_at END
                         ) IS NOT NULL
                    THEN CAST((julianday('now') - julianday(COALESCE(
                             f.last_success_at,
                             CASE WHEN f.fetch_error IS NULL AND f.consecutive_failures = 0 THEN f.last_fetched_at END
                         ))) * 1440.0 AS INTEGER)
                    WHEN f.last_fetched_at IS NOT NULL OR f.created_at IS NOT NULL
                    THEN CAST((julianday('now') - julianday(COALESCE(f.last_fetched_at, f.created_at))) * 1440.0 AS INTEGER)
                    ELSE NULL
                END AS lag_minutes,
                CAST((julianday('now') - julianday(COALESCE(
                    (SELECT MAX(datetime(COALESCE(a.published_at, a.fetched_at)))
                       FROM articles a WHERE a.feed_id = f.id),
                    f.created_at
                ))) AS REAL) AS days_since_activity
         FROM feeds f
         LEFT JOIN folders fo ON fo.id = f.folder_id
         WHERE f.source_type != 'ai_dedup'
         ORDER BY f.consecutive_failures DESC, f.title COLLATE NOCASE ASC",
    )?;

    let mut counts = FeedHealthCounts::default();
    let mut items = Vec::new();
    let mut total_feeds = 0usize;

    let rows = stmt.query_map(params![recent_modifier], |r| {
        let refresh_interval_min: Option<i64> = r.get(15)?;
        let effective_interval_min = refresh_interval_min.unwrap_or(global_interval_min);
        let auto_paused_at: Option<String> = r.get(14)?;
        let consecutive_failures: i64 = r.get(12)?;
        let fetch_error: Option<String> = r.get(10)?;
        let recent_unread_count: i64 = r.get(19)?;
        let lag_minutes: Option<i64> = r.get(21)?;
        let days_since_activity: Option<f64> = r.get(22)?;

        let is_auto_paused = auto_paused_at.is_some();
        let is_manually_paused = effective_interval_min >= REFRESH_OFF_MINUTES;
        let is_paused = is_auto_paused || is_manually_paused;

        let mut categories = Vec::new();
        let is_failing = consecutive_failures > 0 || is_auto_paused || fetch_error.is_some();
        if is_failing {
            categories.push("failing".to_string());
        }

        let lag_threshold_min = (effective_interval_min.saturating_mul(3)).max(90);
        let is_lagging = !is_manually_paused && lag_minutes.is_some_and(|m| m > lag_threshold_min);
        if is_lagging {
            categories.push("lagging".to_string());
        }

        let is_dormant = days_since_activity.is_some_and(|d| d >= dormant_days as f64);
        if is_dormant {
            categories.push("dormant".to_string());
        }

        let is_high_noise = recent_unread_count >= high_noise_threshold;
        if is_high_noise {
            categories.push("high_noise".to_string());
        }

        Ok((
            is_failing,
            is_auto_paused,
            is_lagging,
            is_dormant,
            is_high_noise,
            FeedHealthItem {
                id: r.get(0)?,
                feed_url: r.get(1)?,
                site_url: r.get(2)?,
                title: r.get(3)?,
                favicon_url: r.get(4)?,
                folder_id: r.get(5)?,
                folder_name: r.get(6)?,
                source_type: r.get(7)?,
                last_fetched_at: r.get(8)?,
                last_success_at: r.get(9)?,
                fetch_error,
                last_error_class: r.get(11)?,
                consecutive_failures,
                next_retry_at: r.get(13)?,
                auto_paused_at,
                refresh_interval_min,
                effective_interval_min,
                is_paused,
                unread_count: r.get(16)?,
                total_articles: r.get(17)?,
                recent_article_count: r.get(18)?,
                recent_unread_count,
                last_article_at: r.get(20)?,
                lag_minutes,
                categories,
            },
        ))
    })?;

    for row in rows {
        let (is_failing, is_auto_paused, is_lagging, is_dormant, is_high_noise, item) = row?;
        total_feeds += 1;
        if is_failing {
            counts.failing += 1;
        }
        if is_auto_paused {
            counts.auto_paused += 1;
        }
        if is_lagging {
            counts.lagging += 1;
        }
        if is_dormant {
            counts.dormant += 1;
        }
        if is_high_noise {
            counts.high_noise += 1;
        }
        if !item.categories.is_empty() {
            items.push(item);
        }
    }

    Ok(FeedHealthSummary {
        dormant_days,
        high_noise_days,
        high_noise_threshold,
        total_feeds,
        counts,
        items,
    })
}

/// Feeds for OPML export as `(title, feed_url, folder)` tuples. Newsletter,
/// parser and rsshub sources are excluded: OPML is an RSS-subscription
/// interchange format. A newsletter's `feed_url` is a synthetic `imap://…`
/// string, a parser feed's `x.com/<user>` URL is not a feed document, and an
/// `rsshub://` short link only resolves inside papr (the local engine) —
/// exporting any of the three would emit an `<outline>` any reader (Papr's
/// own `import_opml` included) would treat as an RSS feed and then fail to
/// HTTP-fetch forever, with the credentials not even carried.
pub fn feeds_for_export(conn: &Connection) -> AppResult<Vec<(String, String, Option<String>)>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT f.title, f.feed_url, fo.name
         FROM feeds f LEFT JOIN folders fo ON fo.id = f.folder_id
         WHERE f.source_type NOT IN {NON_HTTP_SOURCE_TYPES}
         ORDER BY fo.name, f.title"
    ))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Feeds for nested OPML export: `(title, feed_url, folder_id)`.
/// Applies the same `NON_HTTP_SOURCE_TYPES` exclusion as [`feeds_for_export`].
pub fn feeds_for_nested_export(conn: &Connection) -> AppResult<Vec<(String, String, Option<i64>)>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT f.title, f.feed_url, f.folder_id
         FROM feeds f
         WHERE f.source_type NOT IN {NON_HTTP_SOURCE_TYPES}
         ORDER BY f.title"
    ))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Feed URLs the sync layer should mirror onto the server. Excludes
/// `newsletter`, parser and rsshub sources (those have no upstream feed URL
/// the server could subscribe to), matching the OPML-export filter.
pub fn feed_urls_for_sync(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT feed_url FROM feeds
         WHERE source_type NOT IN {NON_HTTP_SOURCE_TYPES} AND feed_url <> ''"
    ))?;
    let rows = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Resolve a top-level folder name to its id, creating the folder when absent.
/// Used by starter packs, Folo lists, and sync. `create_folder` is itself
/// case-insensitively idempotent.
pub fn folder_id_by_name(conn: &Connection, name: &str) -> AppResult<i64> {
    create_folder(conn, name)
}

/// Resolve a nested folder path (outermost to innermost) to the innermost
/// folder ID, idempotently creating or reusing sibling folders at each level.
/// Returns `Ok(None)` when `path` is empty.
pub fn folder_id_by_path(conn: &Connection, path: &[String]) -> AppResult<Option<i64>> {
    let mut parent_id: Option<i64> = None;
    for segment in path {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let id = create_folder_with_parent(conn, trimmed, parent_id)?;
        parent_id = Some(id);
    }
    Ok(parent_id)
}

pub fn move_feed(conn: &Connection, id: i64, folder_id: Option<i64>) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET folder_id = ?2 WHERE id = ?1",
        params![id, folder_id],
    )?;
    Ok(())
}

/// The folder a feed currently sits in, if any. Used by sync to tell an
/// already-filed feed (leave it) from an unfiled one (adopt the server folder).
pub fn feed_folder_id(conn: &Connection, id: i64) -> AppResult<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT folder_id FROM feeds WHERE id = ?1",
            params![id],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()?
        .flatten())
}

/// Set a feed's display title to a user-chosen value. `custom_title` is also
/// raised so a later refresh's `update_feed_meta` does not revert the rename
/// back to the feed document's own `<title>`.
pub fn rename_feed(conn: &Connection, id: i64, title: &str) -> AppResult<()> {
    // Reject an empty/whitespace-only title at the chokepoint. A rename also
    // sets `custom_title = 1`, which makes `update_feed_meta`
    // never again overwrite the title from the feed document — so an empty
    // title would leave the feed *permanently* blank in the sidebar with no
    // recovery path, not even a refresh. The frontend `PromptDialog` guards
    // against this, but the backend command is the real chokepoint (other IPC
    // callers exist), so enforce it here the way `rename_tag` already does.
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::code("emptyFeedTitle"));
    }
    conn.execute(
        "UPDATE feeds SET title = ?2, custom_title = 1 WHERE id = ?1",
        params![id, title],
    )?;
    Ok(())
}

/// Point an existing subscription at a new feed document. The feed row keeps
/// its id — folders, articles, read state and every per-feed setting survive
/// the move — while the metadata follows the new document: the source type is
/// re-classified from the new URL + parsed feed, and a feed the user has not
/// renamed takes the new document's title. The stored conditional-GET
/// revalidators are dropped: the old ETag belongs to the old URL's content,
/// so the next poll must be a full GET.
pub fn edit_feed_url(
    conn: &Connection,
    id: i64,
    url: &str,
    source_type: crate::models::SourceType,
    title: &str,
) -> AppResult<()> {
    conn.execute(
        "UPDATE feeds SET feed_url = ?2, source_type = ?3,
                          title = CASE WHEN custom_title = 1 THEN title
                                       ELSE COALESCE(NULLIF(?4, ''), title) END,
                          etag = NULL, last_modified = NULL
         WHERE id = ?1",
        params![id, url, source_type.as_str(), title],
    )?;
    Ok(())
}

// ─────────────────────────── newsletter sources ───────────────────────────

/// One configured email-newsletter source: the backing feed plus its IMAP
/// connection details.
pub struct NewsletterSourceRow {
    pub feed_id: i64,
    pub title: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub folder: String,
}

/// Insert a newsletter source: a `feeds` row (source_type = 'newsletter') plus
/// its IMAP credentials in `newsletter_sources`. Both land in one transaction
/// so a failure cannot leave a feed with no credentials. Returns the feed id.
///
/// Joins a transaction the caller already has open instead of opening its own,
/// so callers that must keep the source atomic with its first batch of articles
/// (see `commands::persist_subscription`) commit both together.
pub fn insert_newsletter_source(
    conn: &Connection,
    feed_url: &str,
    title: &str,
    cfg: &crate::ingestion::newsletter::NewsletterConfig,
) -> AppResult<i64> {
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let feed_id = insert_newsletter_source(&tx, feed_url, title, cfg)?;
        tx.commit()?;
        return Ok(feed_id);
    }
    conn.execute(
        "INSERT INTO feeds(feed_url, title, source_type) VALUES (?1, ?2, 'newsletter')",
        params![feed_url, title],
    )?;
    let feed_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO newsletter_sources(feed_id, host, port, username, password, folder)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            feed_id,
            cfg.host,
            cfg.port,
            cfg.username,
            cfg.password,
            cfg.folder
        ],
    )?;
    Ok(feed_id)
}

/// Every configured newsletter source (without the password) for the UI list.
pub fn list_newsletter_sources(conn: &Connection) -> AppResult<Vec<NewsletterSourceRow>> {
    let mut stmt = conn.prepare(
        "SELECT n.feed_id, f.title, n.host, n.port, n.username, n.folder
         FROM newsletter_sources n JOIN feeds f ON f.id = n.feed_id
         ORDER BY f.title COLLATE NOCASE",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(NewsletterSourceRow {
                feed_id: r.get(0)?,
                title: r.get(1)?,
                host: r.get(2)?,
                port: r.get::<_, i64>(3)? as u16,
                username: r.get(4)?,
                folder: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn map_newsletter_source(
    r: &rusqlite::Row<'_>,
) -> rusqlite::Result<(i64, crate::ingestion::newsletter::NewsletterConfig)> {
    use crate::ingestion::newsletter::NewsletterConfig;
    Ok((
        r.get::<_, i64>(0)?,
        NewsletterConfig {
            host: r.get::<_, String>(1)?,
            port: r.get::<_, i64>(2)? as u16,
            username: r.get::<_, String>(3)?,
            password: r.get::<_, String>(4)?,
            folder: r.get::<_, String>(5)?,
        },
    ))
}

fn query_newsletter_sources(
    conn: &Connection,
    scope: RefreshQueryScope,
) -> AppResult<Vec<(i64, crate::ingestion::newsletter::NewsletterConfig)>> {
    const BASE_SQL: &str = "SELECT s.feed_id, s.host, s.port, s.username, s.password, s.folder
         FROM newsletter_sources s JOIN feeds f ON f.id = s.feed_id";
    query_scoped_refresh(conn, BASE_SQL, false, "f.", scope, map_newsletter_source)
}

/// `(feed_id, IMAP config)` for every newsletter source — the work list the
/// refresh scheduler polls each cycle. Returning a `NewsletterConfig` directly
/// spares the caller a field-by-field rebuild.
pub fn newsletter_sources_to_poll(
    conn: &Connection,
) -> AppResult<Vec<(i64, crate::ingestion::newsletter::NewsletterConfig)>> {
    query_newsletter_sources(conn, RefreshQueryScope::All)
}

/// `(feed_id, IMAP config)` for newsletter sources that are *due* to be polled,
/// applying the same per-feed/global interval logic as `feeds_due_for_refresh`.
/// Used by the background scheduler; the manual refresh polls every mailbox.
pub fn newsletter_sources_due_to_poll(
    conn: &Connection,
    global_min: i64,
) -> AppResult<Vec<(i64, crate::ingestion::newsletter::NewsletterConfig)>> {
    query_newsletter_sources(conn, RefreshQueryScope::Due(global_min))
}

/// `(feed_id, IMAP config)` for a single newsletter source — the per-feed
/// manual refresh. Empty when the feed id is not a newsletter source.
pub fn newsletter_sources_for_feed(
    conn: &Connection,
    feed_id: i64,
) -> AppResult<Vec<(i64, crate::ingestion::newsletter::NewsletterConfig)>> {
    query_newsletter_sources(conn, RefreshQueryScope::Feed(feed_id))
}

/// `(feed_id, IMAP config)` for the newsletter sources in a folder — the
/// per-folder manual refresh.
pub fn newsletter_sources_in_folder(
    conn: &Connection,
    folder_id: i64,
) -> AppResult<Vec<(i64, crate::ingestion::newsletter::NewsletterConfig)>> {
    query_newsletter_sources(conn, RefreshQueryScope::Folder(folder_id))
}

/// Remove a newsletter source. Deleting the `feeds` row cascades to both
/// `newsletter_sources` and the source's articles.
pub fn delete_newsletter_source(conn: &Connection, feed_id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM feeds WHERE id = ?1", params![feed_id])?;
    Ok(())
}

/// The `source_type` of the feed an article belongs to, or `None` for an
/// unknown article id. Lets callers treat parser-served content differently —
/// most importantly, refuse to web-extract it (see `extract_fulltext`).
pub fn article_feed_source_type(conn: &Connection, article_id: i64) -> AppResult<Option<String>> {
    let mut stmt = conn.prepare(
        "SELECT f.source_type
         FROM articles a JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?1",
    )?;
    let mut rows = stmt.query(params![article_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(row.get(0)?)),
        None => Ok(None),
    }
}

/// Re-render an existing parser article in place, returning whether anything
/// changed.
///
/// Parser feeds generate their body from papr's own renderer, so the stored
/// markup can go stale when the renderer changes — and a plain re-fetch cannot
/// fix it, because the same `(feed_id, guid)` is skipped as a duplicate. This
/// updates the renderer-owned columns for a row that already exists and clears
/// `extracted_html`: for a parser feed that column can only hold a previous web
/// extraction of the site's SPA shell, which is exactly what must not win over
/// the rendered card. Read state, stars, read-later, tags, highlights and the
/// AI summary are deliberately left alone. A non-empty incoming enclosure
/// list replaces the stored one, so a card-to-fulltext upgrade carries its
/// video media along; an empty list never clears what is stored.
/// Outcome of refreshing an existing parser-owned article row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParserRefreshOutcome {
    /// The row existed and at least one column changed.
    Updated,
    /// The row existed and already matched (or was protected by the downgrade guard).
    Unchanged,
    /// No row matched `(feed_id, guid)` (e.g. skipped by dedup or retention tombstone).
    NotFound,
}

pub fn refresh_parser_article(conn: &Connection, feed_id: i64, a: &NewArticle) -> AppResult<bool> {
    Ok(matches!(
        refresh_parser_article_with_status(conn, feed_id, a, &[])?,
        ParserRefreshOutcome::Updated
    ))
}

pub fn refresh_parser_article_with_status(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    rules: &[Rule],
) -> AppResult<ParserRefreshOutcome> {
    refresh_parser_article_with_status_inner(conn, feed_id, a, rules, None)
}

pub fn refresh_parser_article_with_status_and_matcher(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    rules: &[Rule],
    matcher: &crate::topics::TopicBatchMatcher,
) -> AppResult<ParserRefreshOutcome> {
    refresh_parser_article_with_status_inner(conn, feed_id, a, rules, Some(matcher))
}

/// Counts returned by [`refresh_parser_articles_in_tx`] and
/// [`refresh_parser_articles_batch`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct BatchParserRefreshSummary {
    pub updated: usize,
    pub unchanged: usize,
    pub not_found: usize,
    pub failed: usize,
}

/// Refresh a slice of parser articles inside a caller-owned transaction,
/// loading [`crate::topics::TopicBatchMatcher`] once for the entire batch
/// (falling back to [`refresh_parser_article_with_status`] if matcher load
/// fails). Per-article savepoints isolate failures so one bad item never rolls
/// back valid siblings.
pub fn refresh_parser_articles_in_tx(
    conn: &Connection,
    feed_id: i64,
    articles: &[NewArticle],
    rules: &[Rule],
) -> BatchParserRefreshSummary {
    if articles.is_empty() {
        return BatchParserRefreshSummary::default();
    }
    let matcher = match crate::topics::TopicBatchMatcher::load(conn) {
        Ok(m) => Some(m),
        Err(e) => {
            log::warn!("batch parser refresh: topic matcher load failed (feed {feed_id}): {e}");
            None
        }
    };
    let mut summary = BatchParserRefreshSummary::default();
    for article in articles {
        let res = match matcher.as_ref() {
            Some(m) => {
                refresh_parser_article_with_status_and_matcher(conn, feed_id, article, rules, m)
            }
            None => refresh_parser_article_with_status(conn, feed_id, article, rules),
        };
        match res {
            Ok(ParserRefreshOutcome::Updated) => summary.updated += 1,
            Ok(ParserRefreshOutcome::Unchanged) => summary.unchanged += 1,
            Ok(ParserRefreshOutcome::NotFound) => summary.not_found += 1,
            Err(e) => {
                log::warn!(
                    "batch parser refresh: article failed (feed {feed_id}, guid {}): {e}",
                    article.guid
                );
                summary.failed += 1;
            }
        }
    }
    summary
}

/// Refresh a slice of parser articles inside a single outer SQLite transaction
/// with one preloaded [`crate::topics::TopicBatchMatcher`]. When
/// `touch_feed_after` is `true`, updates the feed's `last_fetched_at` timestamp
/// inside the same transaction (even when `articles` is empty).
pub fn refresh_parser_articles_batch(
    conn: &Connection,
    feed_id: i64,
    articles: &[NewArticle],
    rules: &[Rule],
    touch_feed_after: bool,
) -> AppResult<BatchParserRefreshSummary> {
    if articles.is_empty() && !touch_feed_after {
        return Ok(BatchParserRefreshSummary::default());
    }
    let tx = conn.unchecked_transaction()?;
    let summary = refresh_parser_articles_in_tx(&tx, feed_id, articles, rules);
    if touch_feed_after {
        let _ = touch_feed(&tx, feed_id);
    }
    tx.commit()?;
    Ok(summary)
}

fn refresh_parser_article_with_status_inner(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    rules: &[Rule],
    matcher: Option<&crate::topics::TopicBatchMatcher>,
) -> AppResult<ParserRefreshOutcome> {
    // Re-apply the same literal rewrites the insert path applied. Without this
    // a refresh that re-renders an existing tweet (e.g. a degraded timeline
    // stub after a failed detail fetch) would write the raw title back and
    // silently undo a `rewrite` rule. Keep the un-rewritten input: the
    // downgrade guard below must match rules against the original title, not
    // against a title this function already rewrote, or a non-idempotent rule
    // (`Jack` -> `Jack Dorsey`) would run twice.
    let incoming = a;
    let rewrites = matching_rewrites(feed_id, a, rules);
    let rewritten;
    let a: &NewArticle = if rewrites.is_empty() {
        a
    } else {
        let mut copy = a.clone();
        apply_rewrites_with_policy(&mut copy, &rewrites, RewriteSanitizePolicy::Parser);
        rewritten = copy;
        &rewritten
    };
    /// The stored renderer-owned columns of one parser article row.
    type StoredRow = (
        i64,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
    );
    let existing: Option<StoredRow> = conn
        .query_row(
            "SELECT id, content_html, extracted_html, body_text, url, title, summary, raw_body_text
             FROM articles WHERE feed_id = ?1 AND guid = ?2",
            params![feed_id, a.guid],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()?;
    let Some((
        id,
        content_html,
        extracted_html,
        body_text,
        stored_url,
        stored_title,
        stored_summary,
        stored_raw_body_text,
    )) = existing
    else {
        return Ok(ParserRefreshOutcome::NotFound);
    };
    // Idempotent: a refresh usually re-renders the same tweet to the same HTML,
    // and rewriting identical bytes would churn WAL pages and re-index FTS.
    // An empty incoming body carries no information (the kuaishou live-api
    // ships no captions): keep what is stored rather than blanking it — the
    // same contract as the COALESCE on url/published_at below. The equality
    // check compares the effective body so an always-empty incoming body
    // does not read as a change on every refresh.
    // Downgrade guard, X-article specific: a row whose stored card carries the
    // full article body must never be rewritten by an incoming card that only
    // renders the bare title link — that is exactly what a cycle whose
    // TweetDetail fetch failed produces. The stored body survives until a
    // fetch succeeds again (then the incoming markup carries the body
    // container and the normal diff path applies). Matching the class
    // ATTRIBUTE (not any substring) so prose that merely mentions the marker
    // — an article whose title contains "x-article-body" — cannot impersonate
    // a body container.
    if content_html
        .as_deref()
        .is_some_and(|h| h.contains(r#"class="x-article-body""#))
        && !a
            .content_html
            .as_deref()
            .is_some_and(|h| h.contains(r#"class="x-article-body""#))
    {
        // The incoming card is a timeline stub whose body is only the article
        // title, so `matching_rewrites` above (evaluated against it) can miss
        // `content contains …` rules that matched the full article. Re-evaluate
        // against the stored full body before choosing the title; otherwise a
        // refresh would write the raw handle title back over a rewritten one.
        let stored_body = extracted_html
            .as_deref()
            .filter(|h| !h.trim().is_empty())
            .map(crate::sanitize::html_to_text)
            .filter(|t| !t.trim().is_empty());
        // The title stays the incoming one so title-based conditions see the
        // raw handle/display name they were written against; the body fields
        // come from the stored row (preferring pre-rewrite `raw_body_text`
        // when a `rewrite` rule altered `body_text`) so full-text conditions
        // still match.
        let mut stored_source = incoming.clone();
        stored_source.summary = stored_summary.clone();
        stored_source.content_html = content_html.clone();
        stored_source.body_text = stored_raw_body_text
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| (!body_text.is_empty()).then(|| body_text.clone()))
            .or_else(|| stored_body.clone())
            .unwrap_or_default();
        let stored_rewrites = matching_rewrites(feed_id, &stored_source, rules);
        // With no rule matching the stored article, the incoming display name
        // is the desired title (the handle -> display-name migration).
        // Otherwise the rewrite result wins: it reproduces an already-rewritten
        // stored title, and rewrites a stored raw title that now needs it.
        let target_title = if stored_rewrites.is_empty() {
            a.title.clone()
        } else {
            let mut rewritten_stored = stored_source;
            apply_rewrites_with_policy(
                &mut rewritten_stored,
                &stored_rewrites,
                RewriteSanitizePolicy::Parser,
            );
            rewritten_stored.title
        };
        if stored_title == target_title {
            return Ok(ParserRefreshOutcome::Unchanged);
        }
        // Preserve the stored enriched body while still migrating the article
        // title (e.g. handle -> author display name) when the incoming card
        // is a timeline stub skipped by the enrichment cache.
        savepoint(conn, "refresh_parser_article", || {
            conn.execute(
                "UPDATE articles SET title = ?2, translated_title = NULL WHERE id = ?1",
                params![id, target_title],
            )?;
            let effective_fts_body = stored_body.as_deref().unwrap_or(&body_text);
            sync_article_fts(conn, id, &target_title, effective_fts_body)?;
            Ok(())
        })?;
        let _ = match matcher {
            Some(m) => m.match_article(conn, id),
            None => crate::topics::match_single_article_all_topics(conn, id),
        };
        let _ = crate::triage::recompute_article_triage_score(conn, id);
        return Ok(ParserRefreshOutcome::Updated);
    }
    let effective_body = if a.body_text.is_empty() {
        body_text.clone()
    } else {
        a.body_text.clone()
    };
    let effective_raw_body: Option<String> = if incoming.body_text.is_empty() {
        stored_raw_body_text.clone()
    } else if a.body_text != incoming.body_text {
        Some(incoming.body_text.clone())
    } else {
        None
    };
    let rendered_differs = content_html.as_deref() != a.content_html.as_deref()
        || body_text != effective_body
        // Title and summary are rewritten by the UPDATE below but nothing
        // else forces the early-return path open when only they change —
        // compare them too (e.g. a kuaishou work card whose label follows a
        // payload change while the markup stays identical).
        || stored_title != a.title
        || stored_summary != a.summary;
    let stale_extraction = extracted_html.is_some();
    // A URL the stored row lacks counts as a change too: the permalink
    // backfill must land even when the body is byte-identical (an anonymous
    // card row whose detail upgrade re-renders to the same markup).
    let url_backfill = a.url.is_some() && stored_url.as_deref() != a.url.as_deref();
    let raw_body_backfill = stored_raw_body_text != effective_raw_body;
    if !rendered_differs && !stale_extraction && !url_backfill && !raw_body_backfill {
        return Ok(ParserRefreshOutcome::Unchanged);
    }
    // When the body itself changed — including when clearing `extracted_html`
    // switches the effective body source back to `content_html` — every
    // rendering derived from the OLD body is stale too. A title change clears
    // the title translation specifically; URL-only backfills (with no
    // effective-body change) keep the caches.
    let title_changed = stored_title != a.title;
    let prev_effective_html = extracted_html
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(content_html.as_deref());
    let body_changed = content_html.as_deref() != a.content_html.as_deref()
        || prev_effective_html != a.content_html.as_deref()
        || body_text != effective_body
        || stored_summary != a.summary;

    savepoint(conn, "refresh_parser_article", || {
        // `url` follows when the incoming article carries one: an anonymous card
        // row stored without a permalink gains the real explore URL when its
        // detail is fetched later. `COALESCE` keeps an absent incoming URL from
        // clearing a stored one. The derived caches follow `body_changed` and
        // `title_changed` — `CASE WHEN` on bound flags, so a URL-only backfill
        // keeps them.
        conn.execute(
            "UPDATE articles
                SET title = ?2, summary = ?3, content_html = ?4, body_text = ?5,
                    image_url = COALESCE(?6, image_url),
                    published_at = COALESCE(?7, published_at),
                    url = COALESCE(?8, url),
                    extracted_html = NULL,
                    translated_html = CASE WHEN ?9 THEN NULL ELSE translated_html END,
                    translated_lang = CASE WHEN ?9 THEN NULL ELSE translated_lang END,
                    translated_title = CASE WHEN ?10 THEN NULL ELSE translated_title END,
                    ai_summary = CASE WHEN ?9 THEN NULL ELSE ai_summary END,
                    raw_body_text = ?11
              WHERE id = ?1",
            params![
                id,
                a.title,
                a.summary,
                a.content_html,
                effective_body,
                a.image_url,
                a.published_at,
                a.url,
                body_changed,
                title_changed,
                effective_raw_body
            ],
        )?;
        // Enclosures must follow the markup: the xiaohongshu pending-retry path
        // upgrades a card row (no enclosure) to a full-text video note (mp4), and
        // leaving the old list in place would make `get_article` return media-less
        // content. Only an incoming non-empty list rewrites — an empty one never
        // destroys what is stored.
        if !a.enclosures.is_empty() {
            conn.execute("DELETE FROM enclosures WHERE article_id = ?1", params![id])?;
            for e in &a.enclosures {
                conn.execute(
                    "INSERT INTO enclosures(article_id, url, mime_type, length) VALUES (?1,?2,?3,?4)",
                    params![id, e.url, e.mime_type, e.length],
                )?;
            }
        }
        sync_article_fts(conn, id, &a.title, &effective_body)?;
        Ok(())
    })?;
    // A rewritten title or body invalidates the topic score computed for the
    // text it used to carry (the vector index lazily re-embeds, but tag /
    // literal matches read the new text immediately). Re-run the incremental
    // matcher after the commit so the lane membership follows the article —
    // then rescore from the *final* membership: dropping a pinned-topic match
    // here must also drop the +1.0 triage bonus it was contributing.
    // Best effort, exactly like ingest: a matcher failure must not turn a
    // committed refresh into an error, and a failed rescore leaves the old
    // score to the next unread recompute.
    let _ = match matcher {
        Some(m) => m.match_article(conn, id),
        None => crate::topics::match_single_article_all_topics(conn, id),
    };
    let _ = crate::triage::recompute_article_triage_score(conn, id);
    Ok(ParserRefreshOutcome::Updated)
}

/// One parser feed handed to the refresh leg: the row id, the parser that
/// owns it (`source_type`) and its canonical URL.
pub type ParserFeed = (i64, String, String);

/// The subset of `guids` already stored for `feed_id` — the "is this item
/// new" check the xiaohongshu leg uses to spend note-detail fetches (cookie
/// mode) only on genuinely new notes.
pub fn filter_existing_guids(
    conn: &Connection,
    feed_id: i64,
    guids: &[String],
) -> AppResult<Vec<String>> {
    if guids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare("SELECT guid FROM articles WHERE feed_id = ?1")?;
    let stored: std::collections::HashSet<String> = stmt
        .query_map(params![feed_id], |r| r.get::<_, String>(0))?
        .collect::<Result<_, _>>()?;
    Ok(guids
        .iter()
        .filter(|g| stored.contains(*g))
        .cloned()
        .collect())
}

/// Chunk size for `IN (?2, ?3, ...)` GUID pre-filter queries.
/// SQLite's default `SQLITE_MAX_VARIABLE_NUMBER` is 999 on older builds; 500
/// GUIDs + 1 `feed_id` = 501 bound variables stays safely below the limit even
/// when the same placeholders are referenced in both branches of the `UNION`.
const GUID_LOOKUP_CHUNK_SIZE: usize = 500;

/// The lookup statement for one chunk of `n` GUIDs: `feed_id` binds at `?1`
/// and the GUIDs at `?2..=?{n + 1}`. The placeholders are numbered so each
/// value is bound once and referenced by both halves of the `UNION` — a chunk
/// of `n` GUIDs therefore binds exactly `n + 1` variables, whatever the shape
/// of the statement. Both halves are served by the `(feed_id, guid)` indexes
/// (see `filter_known_or_tombstoned_guids_checks_articles_tombstones_and_chunks`).
fn known_guid_chunk_sql(n: usize) -> String {
    let placeholders = (0..n)
        .map(|i| format!("?{}", i + 2))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT guid FROM articles WHERE feed_id = ?1 AND guid IN ({placeholders})
         UNION
         SELECT guid FROM article_tombstones WHERE feed_id = ?1 AND guid IN ({placeholders})"
    )
}

/// Return the subset of candidate `guids` for `feed_id` that already exist in
/// `articles` (using `UNIQUE(feed_id, guid)`) or `article_tombstones` (using
/// `PRIMARY KEY (feed_id, guid)`).
///
/// Queries SQLite in bounded chunks so refreshes check only incoming candidate
/// GUIDs without scanning every stored article for the feed.
pub fn filter_known_or_tombstoned_guids(
    conn: &Connection,
    feed_id: i64,
    guids: &[String],
) -> AppResult<std::collections::HashSet<String>> {
    let mut known = std::collections::HashSet::new();
    if guids.is_empty() {
        return Ok(known);
    }
    for chunk in guids.chunks(GUID_LOOKUP_CHUNK_SIZE) {
        let sql = known_guid_chunk_sql(chunk.len());
        let mut stmt = conn.prepare(&sql)?;
        let mut bind_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        bind_params.push(&feed_id);
        for g in chunk {
            bind_params.push(g);
        }
        let rows = stmt.query_map(bind_params.as_slice(), |r| r.get::<_, String>(0))?;
        for row in rows {
            known.insert(row?);
        }
    }
    Ok(known)
}

/// Which optional podcast metadata columns are currently `NULL` on an already
/// stored `articles` row, so refresh pre-filtering can skip unchanged episodes
/// while still allowing missing metadata to be backfilled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArticlePodcastNullFlags {
    pub duration_secs_null: bool,
    pub transcript_url_null: bool,
    pub transcript_type_null: bool,
    pub chapters_url_null: bool,
    pub chapters_json_null: bool,
}

impl ArticlePodcastNullFlags {
    /// True when `article` supplies at least one non-`None` podcast metadata
    /// value for a column that is currently `NULL` in SQLite.
    pub fn needs_backfill(&self, article: &NewArticle) -> bool {
        (self.duration_secs_null && article.duration_secs.is_some())
            || (self.transcript_url_null && article.transcript_url.is_some())
            || (self.transcript_type_null && article.transcript_type.is_some())
            || (self.chapters_url_null && article.chapters_url.is_some())
            || (self.chapters_json_null && article.chapters_json.is_some())
    }
}

/// Status of a candidate `(feed_id, guid)` discovered during read-only refresh
/// pre-filtering.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KnownGuidStatus {
    /// Already stored in `articles`, with flags indicating which nullable
    /// podcast metadata columns are still `NULL`.
    Existing(ArticlePodcastNullFlags),
    /// Recorded in `article_tombstones` (deleted/purged and not currently in
    /// `articles`).
    Tombstoned,
}

/// Inspect candidate `guids` for `feed_id` in bounded 500-GUID chunks,
/// returning existing rows' nullable podcast metadata flags and tombstone
/// status using `UNIQUE(feed_id, guid)` and `article_tombstones`' primary key.
pub fn inspect_known_or_tombstoned_guids(
    conn: &Connection,
    feed_id: i64,
    guids: &[String],
) -> AppResult<std::collections::HashMap<String, KnownGuidStatus>> {
    let mut statuses = std::collections::HashMap::new();
    if guids.is_empty() {
        return Ok(statuses);
    }
    for chunk in guids.chunks(GUID_LOOKUP_CHUNK_SIZE) {
        let placeholders = (0..chunk.len())
            .map(|i| format!("?{}", i + 2))
            .collect::<Vec<_>>()
            .join(",");
        let mut bind_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        bind_params.push(&feed_id);
        for g in chunk {
            bind_params.push(g);
        }

        let articles_sql = format!(
            "SELECT guid,
                    duration_secs IS NULL,
                    transcript_url IS NULL,
                    transcript_type IS NULL,
                    chapters_url IS NULL,
                    chapters_json IS NULL
             FROM articles
             WHERE feed_id = ?1 AND guid IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&articles_sql)?;
        let rows = stmt.query_map(bind_params.as_slice(), |r| {
            Ok((
                r.get::<_, String>(0)?,
                ArticlePodcastNullFlags {
                    duration_secs_null: r.get::<_, i64>(1)? != 0,
                    transcript_url_null: r.get::<_, i64>(2)? != 0,
                    transcript_type_null: r.get::<_, i64>(3)? != 0,
                    chapters_url_null: r.get::<_, i64>(4)? != 0,
                    chapters_json_null: r.get::<_, i64>(5)? != 0,
                },
            ))
        })?;
        for row in rows {
            let (guid, flags) = row?;
            statuses.insert(guid, KnownGuidStatus::Existing(flags));
        }

        let tombstones_sql = format!(
            "SELECT guid FROM article_tombstones WHERE feed_id = ?1 AND guid IN ({placeholders})"
        );
        let mut tomb_stmt = conn.prepare(&tombstones_sql)?;
        let tomb_rows = tomb_stmt.query_map(bind_params.as_slice(), |r| r.get::<_, String>(0))?;
        for row in tomb_rows {
            let guid = row?;
            statuses.entry(guid).or_insert(KnownGuidStatus::Tombstoned);
        }
    }
    Ok(statuses)
}

fn map_parser_feed(r: &rusqlite::Row<'_>) -> rusqlite::Result<ParserFeed> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
}

fn query_parser_feeds(conn: &Connection, scope: RefreshQueryScope) -> AppResult<Vec<ParserFeed>> {
    let base_sql = format!(
        "SELECT id, source_type, feed_url FROM feeds WHERE source_type IN {PARSER_SOURCE_TYPES_IN}"
    );
    query_scoped_refresh(conn, &base_sql, true, "", scope, map_parser_feed)
}

/// `(feed_id, source_type, feed_url)` for every parser feed, the shape the
/// parser leg of `refresh_core` needs — `source_type` names the parser that
/// owns the feed and the feed_url carries its handle / profile id. No
/// revalidators exist: the upstream APIs send no conditional-GET headers.
pub fn parser_feeds_to_refresh(conn: &Connection) -> AppResult<Vec<ParserFeed>> {
    query_parser_feeds(conn, RefreshQueryScope::All)
}

/// Parser feeds that are *due*, applying the same per-feed/global interval
/// logic as [`feeds_due_for_refresh`]. Used by the background scheduler; the
/// manual refresh polls every parser feed via [`parser_feeds_to_refresh`].
pub fn parser_feeds_due_for_refresh(
    conn: &Connection,
    global_min: i64,
) -> AppResult<Vec<ParserFeed>> {
    query_parser_feeds(conn, RefreshQueryScope::Due(global_min))
}

/// `(feed_id, source_type, feed_url)` for one parser feed by id — the
/// per-feed manual refresh. Empty when the id is not a parser feed.
pub fn parser_feeds_for_feed(conn: &Connection, feed_id: i64) -> AppResult<Vec<ParserFeed>> {
    query_parser_feeds(conn, RefreshQueryScope::Feed(feed_id))
}

/// `(feed_id, source_type, feed_url)` for the parser feeds in a folder —
/// the per-folder manual refresh.
pub fn parser_feeds_in_folder(conn: &Connection, folder_id: i64) -> AppResult<Vec<ParserFeed>> {
    query_parser_feeds(conn, RefreshQueryScope::Folder(folder_id))
}

// ─────────────────────────── rsshub routes ───────────────────────────

/// One installed RSSHub route (a row of `rsshub_routes`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RsshubRouteRow {
    /// The route's *template* path, e.g. `/bilibili/user/video/:id`.
    pub route_path: String,
    /// When disabled, its subscriptions are skipped by the engine refresh leg.
    pub enabled: bool,
    /// The route's environment variables as a JSON object of strings.
    pub env_json: String,
    pub installed_at: String,
}

/// Install (or re-install) a route template. Enabling state and environment
/// variables survive a re-install — the marketplace's "install" on an
/// already-installed route is a no-op for configuration.
pub fn rsshub_route_upsert(conn: &Connection, route_path: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO rsshub_routes(route_path, enabled, env_json, installed_at)
         VALUES (?1, 1, '{}', datetime('now'))
         ON CONFLICT(route_path) DO UPDATE SET installed_at = excluded.installed_at",
        params![route_path],
    )?;
    Ok(())
}

fn rsshub_route_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RsshubRouteRow> {
    Ok(RsshubRouteRow {
        route_path: r.get(0)?,
        enabled: r.get::<_, i64>(1)? != 0,
        env_json: r.get(2)?,
        installed_at: r.get(3)?,
    })
}

/// Every installed route, oldest install first (the env-merge order and the
/// marketplace's "installed" list both want this).
pub fn rsshub_routes_list(conn: &Connection) -> AppResult<Vec<RsshubRouteRow>> {
    let mut stmt = conn.prepare(
        "SELECT route_path, enabled, env_json, installed_at
         FROM rsshub_routes ORDER BY installed_at, route_path",
    )?;
    let rows = stmt
        .query_map([], rsshub_route_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// One installed route by template path.
pub fn rsshub_route_get(conn: &Connection, route_path: &str) -> AppResult<Option<RsshubRouteRow>> {
    Ok(conn
        .query_row(
            "SELECT route_path, enabled, env_json, installed_at
             FROM rsshub_routes WHERE route_path = ?1",
            params![route_path],
            rsshub_route_row,
        )
        .optional()?)
}

/// Toggle a route. Disabled routes stop refreshing their subscriptions but
/// keep their environment variables.
pub fn rsshub_route_set_enabled(
    conn: &Connection,
    route_path: &str,
    enabled: bool,
) -> AppResult<()> {
    conn.execute(
        "UPDATE rsshub_routes SET enabled = ?2 WHERE route_path = ?1",
        params![route_path, enabled as i64],
    )?;
    Ok(())
}

/// Replace a route's environment variables (`env_json` is a JSON object of
/// strings; the caller validates).
pub fn rsshub_route_set_env(conn: &Connection, route_path: &str, env_json: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE rsshub_routes SET env_json = ?2 WHERE route_path = ?1",
        params![route_path, env_json],
    )?;
    Ok(())
}

/// Uninstall a route. Subscribed feeds (their `rsshub://` URLs) are left
/// alone — the UI warns before calling this.
pub fn rsshub_route_delete(conn: &Connection, route_path: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM rsshub_routes WHERE route_path = ?1",
        params![route_path],
    )?;
    Ok(())
}

/// The merged environment variables of every *enabled* route.
///
/// Each row's `env_json` is an object of string variables; rows merge in
/// install order with later installs winning on name collision (deterministic
/// because `rsshub_routes_list` orders by `installed_at`). Malformed JSON is
/// skipped defensively — one corrupted row must not break engine start for
/// every route; the marketplace UI rewrites `env_json` on the next save.
/// Entries a child process could never carry are dropped for the same
/// reason — `rsshub::valid_env_key` / `valid_env_value` re-apply the save
/// path's limits here, because older rows may predate them (an over-long
/// value past the ~128 KiB `execve` E2BIG threshold would otherwise fail
/// the spawn and stall every RSSHub subscription).
pub fn rsshub_enabled_env(conn: &Connection) -> BTreeMap<String, String> {
    let mut merged = BTreeMap::new();
    // Routes the user enabled whose bundled catalog entry *requires* the
    // unsafe-domain opt-in — the `/rsshub/transform/*` family plus every
    // route that takes a user-supplied URL/community (`/rss/:url{.+}`,
    // `/lemmy/…`, `/discuz/…` — ten catalog routes today). RSSHub refuses to
    // serve any of them unless `ALLOW_USER_SUPPLY_UNSAFE_DOMAIN=true` is set
    // — the flag exists to protect shared instances from SSRF-by-subscription,
    // but papr's engine is loopback-only and the user enabling such a route
    // in the marketplace is the informed consent, so the required value is
    // defaulted here. The variable is engine-wide (one spawn environment):
    // enabling any requiring route opts the whole engine in, and an explicit
    // user configuration always wins.
    let mut needs_unsafe_domain = false;
    for row in rsshub_routes_list(conn).unwrap_or_default() {
        if !row.enabled {
            continue;
        }
        if !needs_unsafe_domain {
            if let Some((_, route)) = rsshub::catalog::route_lookup(&row.route_path) {
                if let rsshub::catalog::RequireConfig::Items(items) = &route.features.require_config
                {
                    needs_unsafe_domain = items
                        .iter()
                        .any(|c| !c.optional && c.name == "ALLOW_USER_SUPPLY_UNSAFE_DOMAIN");
                }
            }
        }
        let Ok(serde_json::Value::Object(map)) =
            serde_json::from_str::<serde_json::Value>(&row.env_json)
        else {
            continue;
        };
        for (k, v) in map {
            if let Some(s) = v.as_str() {
                if !rsshub::valid_env_key(&k) || !rsshub::valid_env_value(s) {
                    continue;
                }
                merged.insert(k, s.to_string());
            }
        }
    }
    if needs_unsafe_domain && !merged.contains_key("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN") {
        merged.insert(
            "ALLOW_USER_SUPPLY_UNSAFE_DOMAIN".to_string(),
            "true".to_string(),
        );
    }
    merged
}

fn query_rsshub_feeds(
    conn: &Connection,
    scope: RefreshQueryScope,
) -> AppResult<Vec<FeedToRefresh>> {
    const BASE_SQL: &str =
        "SELECT id, feed_url, etag, last_modified FROM feeds WHERE source_type = 'rsshub'";
    query_scoped_refresh(conn, BASE_SQL, true, "", scope, map_feed_to_refresh)
}

/// `(feed_id, feed_url, etag, last_modified)` for every rsshub feed —
/// the shape the engine leg of `refresh_core` needs. Unlike parser feeds the
/// engine serves real conditional-GET headers, so the revalidators travel
/// along ([`FeedToRefresh`]).
pub fn rsshub_feeds_to_refresh(conn: &Connection) -> AppResult<Vec<FeedToRefresh>> {
    query_rsshub_feeds(conn, RefreshQueryScope::All)
}

/// rsshub feeds that are *due*, applying the same per-feed/global interval
/// logic as [`feeds_due_for_refresh`]. Used by the background scheduler; the
/// manual refresh polls every rsshub feed via [`rsshub_feeds_to_refresh`].
pub fn rsshub_feeds_due_for_refresh(
    conn: &Connection,
    global_min: i64,
) -> AppResult<Vec<FeedToRefresh>> {
    query_rsshub_feeds(conn, RefreshQueryScope::Due(global_min))
}

/// rsshub feeds for a single feed id — the per-feed manual refresh. Empty
/// when the id is not an rsshub feed.
pub fn rsshub_feeds_for_feed(conn: &Connection, feed_id: i64) -> AppResult<Vec<FeedToRefresh>> {
    query_rsshub_feeds(conn, RefreshQueryScope::Feed(feed_id))
}

/// rsshub feeds in a folder — the per-folder manual refresh.
pub fn rsshub_feeds_in_folder(conn: &Connection, folder_id: i64) -> AppResult<Vec<FeedToRefresh>> {
    query_rsshub_feeds(conn, RefreshQueryScope::Folder(folder_id))
}

// ─────────────────────────── html_selector_recipes ───────────────────────────

/// An `html_selector` feed paired with its conditional-GET revalidators and
/// stored CSS selector recipe: `(feed_id, etag, last_modified, recipe)`.
pub type HtmlSelectorFeedToRefresh = (i64, Option<String>, Option<String>, HtmlSelectorRecipe);

fn row_to_html_selector_recipe(
    r: &rusqlite::Row<'_>,
    offset: usize,
) -> rusqlite::Result<HtmlSelectorRecipe> {
    Ok(HtmlSelectorRecipe {
        target_url: r.get(offset)?,
        item_selector: r.get(offset + 1)?,
        title_selector: r.get(offset + 2)?,
        link_selector: r.get(offset + 3)?,
        summary_selector: r.get(offset + 4)?,
        date_selector: r.get(offset + 5)?,
        image_selector: r.get(offset + 6)?,
        link_attr: r.get(offset + 7)?,
    })
}

/// Insert or replace the CSS selector recipe for an `html_selector` feed.
pub fn upsert_html_selector_recipe(
    conn: &Connection,
    feed_id: i64,
    recipe: &HtmlSelectorRecipe,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO html_selector_recipes
            (feed_id, target_url, item_selector, title_selector, link_selector,
             summary_selector, date_selector, image_selector, link_attr)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(feed_id) DO UPDATE SET
            target_url       = excluded.target_url,
            item_selector    = excluded.item_selector,
            title_selector   = excluded.title_selector,
            link_selector    = excluded.link_selector,
            summary_selector = excluded.summary_selector,
            date_selector    = excluded.date_selector,
            image_selector   = excluded.image_selector,
            link_attr        = excluded.link_attr",
        params![
            feed_id,
            recipe.target_url,
            recipe.item_selector,
            recipe.title_selector,
            recipe.link_selector,
            recipe.summary_selector,
            recipe.date_selector,
            recipe.image_selector,
            recipe.link_attr,
        ],
    )?;
    Ok(())
}

/// Fetch the persisted CSS selector recipe for a single feed, if any.
pub fn get_html_selector_recipe(
    conn: &Connection,
    feed_id: i64,
) -> AppResult<Option<HtmlSelectorRecipe>> {
    Ok(conn
        .query_row(
            "SELECT target_url, item_selector, title_selector, link_selector,
                    summary_selector, date_selector, image_selector, link_attr
             FROM html_selector_recipes
             WHERE feed_id = ?1",
            params![feed_id],
            |r| row_to_html_selector_recipe(r, 0),
        )
        .optional()?)
}

/// Update an existing `html_selector` feed's recipe, keep its `feed_url` /
/// `site_url` in sync with `recipe.target_url`, and clear conditional-GET
/// revalidators + `fetch_error` so the next refresh re-runs extraction.
pub fn update_html_selector_feed_recipe(
    conn: &Connection,
    feed_id: i64,
    recipe: &HtmlSelectorRecipe,
) -> AppResult<()> {
    let feed = feed_by_id(conn, feed_id)?.ok_or_else(|| AppError::code("htmlRecipeNotFound"))?;
    if feed.source_type != SourceType::HtmlSelector.as_str() {
        return Err(AppError::code("htmlNotHtmlFeed"));
    }
    if feed.feed_url != recipe.target_url {
        if let Some(other_id) = find_feed_by_url(conn, &recipe.target_url)? {
            if other_id != feed_id {
                return Err(AppError::code("alreadySubscribed"));
            }
        }
    }
    let tx = conn.unchecked_transaction()?;
    upsert_html_selector_recipe(&tx, feed_id, recipe)?;
    tx.execute(
        "UPDATE feeds
            SET feed_url = ?2,
                site_url = ?2,
                etag = NULL,
                last_modified = NULL,
                fetch_error = NULL
          WHERE id = ?1",
        params![feed_id, recipe.target_url],
    )?;
    tx.commit()?;
    Ok(())
}

fn map_html_selector_feed(r: &rusqlite::Row<'_>) -> rusqlite::Result<HtmlSelectorFeedToRefresh> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        row_to_html_selector_recipe(r, 3)?,
    ))
}

fn query_html_selector_feeds(
    conn: &Connection,
    scope: RefreshQueryScope,
) -> AppResult<Vec<HtmlSelectorFeedToRefresh>> {
    const BASE_SQL: &str = "SELECT f.id, f.etag, f.last_modified,
                r.target_url, r.item_selector, r.title_selector, r.link_selector,
                r.summary_selector, r.date_selector, r.image_selector, r.link_attr
           FROM feeds f
           JOIN html_selector_recipes r ON r.feed_id = f.id
          WHERE f.source_type = 'html_selector'";
    query_scoped_refresh(conn, BASE_SQL, true, "f.", scope, map_html_selector_feed)
}

/// Every `html_selector` feed paired with its recipe — for `RefreshScope::All`.
pub fn html_selector_feeds_to_refresh(
    conn: &Connection,
) -> AppResult<Vec<HtmlSelectorFeedToRefresh>> {
    query_html_selector_feeds(conn, RefreshQueryScope::All)
}

/// `html_selector` feeds due for refresh, using the same per-feed/global
/// interval rules as [`feeds_due_for_refresh`].
pub fn html_selector_feeds_due_for_refresh(
    conn: &Connection,
    global_min: i64,
) -> AppResult<Vec<HtmlSelectorFeedToRefresh>> {
    query_html_selector_feeds(conn, RefreshQueryScope::Due(global_min))
}

/// Single `html_selector` feed by id — for `RefreshScope::Feed`.
pub fn html_selector_feeds_for_feed(
    conn: &Connection,
    feed_id: i64,
) -> AppResult<Vec<HtmlSelectorFeedToRefresh>> {
    query_html_selector_feeds(conn, RefreshQueryScope::Feed(feed_id))
}

/// `html_selector` feeds inside a folder — for `RefreshScope::Folder`.
pub fn html_selector_feeds_in_folder(
    conn: &Connection,
    folder_id: i64,
) -> AppResult<Vec<HtmlSelectorFeedToRefresh>> {
    query_html_selector_feeds(conn, RefreshQueryScope::Folder(folder_id))
}

// ─────────────────────────── custom_script_sources ───────────────────────────

/// A `custom_script` feed paired with its stored script configuration:
/// `(feed_id, config)`.
pub type CustomScriptFeedToRefresh = (i64, CustomScriptConfig);

fn row_to_custom_script_config(
    r: &rusqlite::Row<'_>,
    offset: usize,
) -> rusqlite::Result<CustomScriptConfig> {
    let timeout_raw: i64 = r.get(offset + 2)?;
    Ok(CustomScriptConfig {
        script_name: r.get(offset)?,
        args: r.get(offset + 1)?,
        timeout_secs: u32::try_from(timeout_raw.clamp(1, 60)).unwrap_or(30),
    })
}

/// Insert or replace the local script configuration for a `custom_script` feed.
pub fn upsert_custom_script_config(
    conn: &Connection,
    feed_id: i64,
    config: &CustomScriptConfig,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO custom_script_sources
            (feed_id, script_name, args, timeout_secs)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(feed_id) DO UPDATE SET
            script_name  = excluded.script_name,
            args         = excluded.args,
            timeout_secs = excluded.timeout_secs",
        params![
            feed_id,
            config.script_name,
            config.args,
            i64::from(config.timeout_secs),
        ],
    )?;
    Ok(())
}

/// Fetch the persisted custom script configuration for a single feed, if any.
pub fn get_custom_script_config(
    conn: &Connection,
    feed_id: i64,
) -> AppResult<Option<CustomScriptConfig>> {
    Ok(conn
        .query_row(
            "SELECT script_name, args, timeout_secs
             FROM custom_script_sources
             WHERE feed_id = ?1",
            params![feed_id],
            |r| row_to_custom_script_config(r, 0),
        )
        .optional()?)
}

/// Update an existing `custom_script` feed's configuration, keep its synthetic
/// `feed_url` in sync, and clear `fetch_error` so the next refresh runs cleanly.
pub fn update_custom_script_feed_config(
    conn: &Connection,
    feed_id: i64,
    config: &CustomScriptConfig,
    feed_url: &str,
) -> AppResult<()> {
    let feed = feed_by_id(conn, feed_id)?.ok_or_else(|| AppError::code("customScriptNotFound"))?;
    if feed.source_type != SourceType::CustomScript.as_str() {
        return Err(AppError::code("customScriptNotScriptFeed"));
    }
    if feed.feed_url != feed_url {
        if let Some(other_id) = find_feed_by_url(conn, feed_url)? {
            if other_id != feed_id {
                return Err(AppError::code("alreadySubscribed"));
            }
        }
    }
    let tx = conn.unchecked_transaction()?;
    upsert_custom_script_config(&tx, feed_id, config)?;
    tx.execute(
        "UPDATE feeds
            SET feed_url = ?2,
                fetch_error = NULL
          WHERE id = ?1",
        params![feed_id, feed_url],
    )?;
    tx.commit()?;
    Ok(())
}

fn map_custom_script_feed(r: &rusqlite::Row<'_>) -> rusqlite::Result<CustomScriptFeedToRefresh> {
    Ok((r.get(0)?, row_to_custom_script_config(r, 1)?))
}

fn query_custom_script_feeds(
    conn: &Connection,
    scope: RefreshQueryScope,
) -> AppResult<Vec<CustomScriptFeedToRefresh>> {
    const BASE_SQL: &str = "SELECT f.id, s.script_name, s.args, s.timeout_secs
           FROM feeds f
           JOIN custom_script_sources s ON s.feed_id = f.id
          WHERE f.source_type = 'custom_script'";
    query_scoped_refresh(conn, BASE_SQL, true, "f.", scope, map_custom_script_feed)
}

/// Every `custom_script` feed paired with its config — for `RefreshScope::All`.
pub fn custom_script_feeds_to_refresh(
    conn: &Connection,
) -> AppResult<Vec<CustomScriptFeedToRefresh>> {
    query_custom_script_feeds(conn, RefreshQueryScope::All)
}

/// `custom_script` feeds due for refresh, using the same per-feed/global
/// interval rules as [`feeds_due_for_refresh`].
pub fn custom_script_feeds_due_for_refresh(
    conn: &Connection,
    global_min: i64,
) -> AppResult<Vec<CustomScriptFeedToRefresh>> {
    query_custom_script_feeds(conn, RefreshQueryScope::Due(global_min))
}

/// Single `custom_script` feed by id — for `RefreshScope::Feed`.
pub fn custom_script_feeds_for_feed(
    conn: &Connection,
    feed_id: i64,
) -> AppResult<Vec<CustomScriptFeedToRefresh>> {
    query_custom_script_feeds(conn, RefreshQueryScope::Feed(feed_id))
}

/// `custom_script` feeds inside a folder — for `RefreshScope::Folder`.
pub fn custom_script_feeds_in_folder(
    conn: &Connection,
    folder_id: i64,
) -> AppResult<Vec<CustomScriptFeedToRefresh>> {
    query_custom_script_feeds(conn, RefreshQueryScope::Folder(folder_id))
}

// ─────────────────────────── articles ───────────────────────────

/// A parsed article ready for insertion.
#[derive(Debug, Clone, Default)]
pub struct NewArticle {
    pub guid: String,
    pub url: Option<String>,
    pub title: String,
    pub author: Option<String>,
    pub summary: Option<String>,
    pub content_html: Option<String>,
    pub body_text: String,
    pub image_url: Option<String>,
    pub published_at: Option<String>,
    pub enclosures: Vec<Enclosure>,
    pub duration_secs: Option<i64>,
    pub transcript_url: Option<String>,
    pub transcript_type: Option<String>,
    pub chapters_url: Option<String>,
    pub chapters_json: Option<String>,
}

/// True if `rule` (scoped to `feed_id`) matches the incoming article `a`.
///
/// The When-document is a group list: every condition of **any one** group
/// must match (AND within, OR across). An empty or unparsable document matches
/// nothing — such rows can't be saved through the API, so only hand-edited
/// databases can hold them, and staying inert beats matching everything.
fn rule_matches(rule: &Rule, feed_id: i64, a: &NewArticle) -> bool {
    if rule.feed_id.is_some_and(|fid| fid != feed_id) {
        return false;
    }
    if rule.conditions.is_empty() {
        return false;
    }
    // An empty group doesn't participate — `all()` over no conditions is
    // vacuously true, which would turn a stray empty group (only reachable
    // via a hand-edited row; save-time validation rejects it) into "matches
    // everything". Same policy as `rule_match_where`, which skips empty
    // groups, so preview / backfill counts stay identical to ingestion.
    rule.conditions
        .iter()
        .filter(|group| !group.is_empty())
        .any(|group| group.iter().all(|c| condition_matches(c, a)))
}

/// True if one condition holds for article `a`. Each field checks each of its
/// text sources *independently* — a needle must lie wholly within one of them.
/// Concatenating the sources would let a needle straddle a boundary (a title
/// ending in "machine" + a body starting with "learning" matching "machine
/// learning"), so live ingestion would act on articles the SQL preview never
/// counted. Case handling mirrors `condition_where`: the four substring /
/// equality operators fold case (Unicode-aware `to_lowercase()`, matching the
/// SQL side's `unicode_lower()`), while `regex` sees the raw text.
fn condition_matches(c: &RuleCondition, a: &NewArticle) -> bool {
    // A whitespace-only needle matches nothing, exactly like the SQL side's
    // `condition_where` (which emits a literal `0` for one). Save-time
    // validation rejects such values; this keeps hand-edited rows symmetric.
    if c.value.trim().is_empty() {
        return false;
    }
    let author = a.author.as_deref().unwrap_or("");
    let url = a.url.as_deref().unwrap_or("");
    let sources: &[&str] = match c.field.as_str() {
        "title" => &[a.title.as_str()],
        "author" => &[author],
        "content" => &[a.body_text.as_str()],
        "url" => &[url],
        "any" => &[a.title.as_str(), author, a.body_text.as_str()],
        // Unknown field (hand-edited row): never matches.
        _ => return false,
    };
    match c.operator.as_str() {
        "contains" => {
            let needle = c.value.to_lowercase();
            // A needle with an embedded NUL stays inert: SQLite's LIKE treats
            // its pattern as NUL-terminated, so the SQL twin could silently
            // widen `%x\0y%` into `%` (match everything). Rust's `contains`
            // keeps NULs literal — inert on both sides is the only way they
            // can agree.
            !needle.is_empty()
                && !needle.contains('\0')
                && sources.iter().any(|h| h.to_lowercase().contains(&needle))
        }
        // Negations quantify over *all* sources: "no source contains" /
        // "no source equals", not "some source doesn't".
        "not_contains" => {
            let needle = c.value.to_lowercase();
            !needle.is_empty()
                && !needle.contains('\0')
                && sources.iter().all(|h| !h.to_lowercase().contains(&needle))
        }
        "eq" => {
            let needle = c.value.to_lowercase();
            sources.iter().any(|h| h.to_lowercase() == needle)
        }
        "not_eq" => {
            let needle = c.value.to_lowercase();
            sources.iter().all(|h| h.to_lowercase() != needle)
        }
        // Regex runs on the raw text — lowercasing the haystack would break
        // patterns like `[A-Z]`, and lowercasing the pattern would rewrite
        // classes like `\D`. Case-insensitivity is the pattern's `(?i)` flag.
        "regex" => RuleCondition::compile(&c.value)
            .is_some_and(|re| sources.iter().any(|h| re.is_match(h))),
        // Unknown operator (hand-edited row): never matches.
        _ => false,
    }
}

/// The rule effects [`article_precheck`] collects for one article: the read /
/// starred state the insert should start with, literal replacements (from every
/// matching `rewrite` rule, applied in rule order), local tag names to attach
/// atomically on insert, and post-commit `notify` / `webhook` triggers.
#[derive(Debug, Default, Clone)]
pub struct RuleEffects {
    pub read: bool,
    pub starred: bool,
    pub rewrites: Vec<RuleRewrite>,
    pub tags: Vec<String>,
    pub notify: bool,
    pub webhook_ids: Vec<String>,
}

/// Post-commit side effects for a newly inserted article, dispatched
/// asynchronously after the SQLite transaction commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostCommitRuleEffect {
    pub article_id: i64,
    pub article_title: String,
    pub notify: bool,
    pub webhook_ids: Vec<String>,
}

impl PostCommitRuleEffect {
    pub fn from_effects(
        article_id: i64,
        article_title: &str,
        effects: &RuleEffects,
    ) -> Option<Self> {
        if !effects.notify && effects.webhook_ids.is_empty() {
            return None;
        }
        Some(Self {
            article_id,
            article_title: article_title.to_string(),
            notify: effects.notify,
            webhook_ids: effects.webhook_ids.clone(),
        })
    }
}

/// Insert an article if it is new (by feed_id + guid). Returns `true` only when
/// a genuinely **new and unread** article was inserted — callers tally this as
/// the count of fresh articles surfaced to the user (refresh toast, "new
/// articles" notification, `add_newsletter_source`'s `unread_count`).
///
/// An article inserted but pre-marked read by a `read` rule returns `false`:
/// the row landed, but it never shows up as unread, so counting it would
/// inflate the "N new articles" figure and disagree with the sidebar's unread
/// count (the same overcount `add_feed` guards against).
///
/// When `dedup` is on, an article whose URL already exists (in any feed) is
/// skipped — collapsing the same story pushed by multiple feeds. Enabled
/// `rules` are evaluated first: a `skip` match drops the article entirely,
/// `read` / `star` matches pre-set the article's state on insert, and matching
/// `rewrite` rules replace literal text in the article before it lands (rules
/// match the *original* text — rewrites compose in rule order and never
/// influence which rules fire). Open-time actions (`translate` …) are no-ops
/// here — the reader resolves them per article via [`rule_actions_for_article`].
pub fn upsert_article(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    dedup: bool,
    rules: &[Rule],
) -> AppResult<bool> {
    upsert_article_inner(conn, feed_id, a, dedup, rules, None).map(|(is_new, _)| is_new)
}

/// Variant of [`upsert_article`] that also returns any post-commit rule
/// effects (`notify` / `webhook`) when a new row landed.
pub fn upsert_article_collecting(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    dedup: bool,
    rules: &[Rule],
) -> AppResult<(bool, Option<PostCommitRuleEffect>)> {
    upsert_article_inner(conn, feed_id, a, dedup, rules, None)
}

/// Batch-friendly variant of [`upsert_article_collecting`] reusing a preloaded
/// [`crate::topics::TopicBatchMatcher`].
pub fn upsert_article_with_matcher_collecting(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    dedup: bool,
    rules: &[Rule],
    matcher: &crate::topics::TopicBatchMatcher,
) -> AppResult<(bool, Option<PostCommitRuleEffect>)> {
    upsert_article_inner(conn, feed_id, a, dedup, rules, Some(matcher))
}

/// Error-handling policy for [`upsert_articles_in_tx`] and
/// [`upsert_articles_batch`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchErrorMode {
    /// Abort the batch on the first article error and propagate it.
    FailFast,
    /// Rely on `upsert_article_inner`'s per-article savepoint to roll back
    /// only the failing article, increment `failed`, and continue.
    BestEffort,
}

/// Result summary returned by [`upsert_articles_in_tx`] and
/// [`upsert_articles_batch`].
#[derive(Debug, Default, Clone)]
pub struct BatchUpsertSummary {
    /// Number of genuinely new, unread rows inserted.
    pub inserted: usize,
    /// Number of articles that failed in [`BatchErrorMode::BestEffort`] mode.
    pub failed: usize,
    /// Post-commit rule effects (`notify` / `webhook`) collected from new rows.
    pub post_effects: Vec<PostCommitRuleEffect>,
}

/// Upsert a slice of articles inside a caller-owned transaction, loading
/// [`crate::topics::TopicBatchMatcher`] once for the entire batch (falling back
/// to [`upsert_article_collecting`] if matcher load fails).
pub fn upsert_articles_in_tx(
    conn: &Connection,
    feed_id: i64,
    articles: &[NewArticle],
    dedup: bool,
    rules: &[Rule],
    mode: BatchErrorMode,
) -> AppResult<BatchUpsertSummary> {
    if articles.is_empty() {
        return Ok(BatchUpsertSummary::default());
    }
    let matcher = match crate::topics::TopicBatchMatcher::load(conn) {
        Ok(m) => Some(m),
        Err(e) => {
            log::warn!("batch upsert: topic matcher load failed (feed {feed_id}): {e}");
            None
        }
    };
    let mut summary = BatchUpsertSummary::default();
    for article in articles {
        let res = match matcher.as_ref() {
            Some(m) => {
                upsert_article_with_matcher_collecting(conn, feed_id, article, dedup, rules, m)
            }
            None => upsert_article_collecting(conn, feed_id, article, dedup, rules),
        };
        match res {
            Ok((is_new, post_effect)) => {
                if is_new {
                    summary.inserted += 1;
                }
                if let Some(effect) = post_effect {
                    summary.post_effects.push(effect);
                }
            }
            Err(e) => match mode {
                BatchErrorMode::FailFast => return Err(e),
                BatchErrorMode::BestEffort => {
                    log::warn!(
                        "batch upsert: article failed (feed {feed_id}, guid {}): {e}",
                        article.guid
                    );
                    summary.failed += 1;
                }
            },
        }
    }
    Ok(summary)
}

/// Upsert a slice of articles inside a single outer SQLite transaction with one
/// preloaded [`crate::topics::TopicBatchMatcher`].
pub fn upsert_articles_batch(
    conn: &Connection,
    feed_id: i64,
    articles: &[NewArticle],
    dedup: bool,
    rules: &[Rule],
    mode: BatchErrorMode,
) -> AppResult<BatchUpsertSummary> {
    if articles.is_empty() {
        return Ok(BatchUpsertSummary::default());
    }
    let tx = conn.unchecked_transaction()?;
    let summary = upsert_articles_in_tx(&tx, feed_id, articles, dedup, rules, mode)?;
    tx.commit()?;
    Ok(summary)
}

fn upsert_article_inner(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    dedup: bool,
    rules: &[Rule],
    matcher: Option<&crate::topics::TopicBatchMatcher>,
) -> AppResult<(bool, Option<PostCommitRuleEffect>)> {
    let Some(effects) = article_precheck(conn, feed_id, a, dedup, rules)? else {
        return Ok((false, None));
    };
    // The article row, its FTS index entry, its enclosures, and any rule-applied
    // tags must land together — a partial insert leaves an inconsistent article.
    // Wrap them in a savepoint so a mid-loop failure rolls back only this
    // article while composing cleanly inside a batch transaction.
    let new_id = savepoint(conn, "upsert_article", || {
        insert_article_with_effects(conn, feed_id, a, &effects)
    })?;
    let mut post_effect = None;
    if let Some(article_id) = new_id {
        post_effect = PostCommitRuleEffect::from_effects(article_id, &a.title, &effects);
        // Zero-LLM topic attribution at ingest: a new article has no AI tags
        // yet, so only the seeded-title fallback can place it in a swimlane.
        // A `read` rule pre-marking the row read must not skip this — the row
        // landed and belongs in its lanes even though it is not countably new.
        // Best effort — a matching failure must never lose the article we just
        // inserted.
        let _ = match matcher {
            Some(m) => m.match_article(conn, article_id),
            None => crate::topics::match_single_article_all_topics(conn, article_id),
        };
    }
    // "New" for the user means a landed row that was not pre-marked read.
    Ok((new_id.is_some() && !effects.read, post_effect))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RewriteSanitizePolicy {
    Standard,
    Parser,
    AiMerged,
}

fn is_parser_source_type(source_type: &str) -> bool {
    matches!(source_type, "x" | "xiaohongshu" | "kuaishou")
}

fn rewrite_sanitize_policy(
    source_type: Option<&str>,
    article_kind: Option<&str>,
) -> RewriteSanitizePolicy {
    if article_kind == Some("ai_merged") || source_type == Some("ai_dedup") {
        RewriteSanitizePolicy::AiMerged
    } else if source_type.is_some_and(is_parser_source_type) {
        RewriteSanitizePolicy::Parser
    } else {
        RewriteSanitizePolicy::Standard
    }
}

fn sanitize_rewritten_html(
    html: &str,
    base_url: Option<&str>,
    policy: RewriteSanitizePolicy,
) -> String {
    match policy {
        RewriteSanitizePolicy::Standard => crate::sanitize::sanitize(html, base_url),
        RewriteSanitizePolicy::Parser => crate::sanitize::sanitize_parser(html, base_url),
        RewriteSanitizePolicy::AiMerged => crate::sanitize::sanitize_ai_merged(html),
    }
}

fn apply_rewrites_with_policy(
    a: &mut NewArticle,
    rewrites: &[RuleRewrite],
    policy: RewriteSanitizePolicy,
) {
    let mut html_changed = false;
    for rw in rewrites {
        if rw.from.is_empty() {
            // Rejected at save time; a hand-edited empty `from` must not
            // sprinkle `to` between every character (`str::replace` would).
            continue;
        }
        if rw.from == rw.to {
            // A no-op pair: skipping it here keeps the ingestion path in
            // lockstep with the backfill, where a no-op pair must not count
            // a row as changed or invalidate its derivative caches.
            continue;
        }
        a.title = a.title.replace(&rw.from, &rw.to);
        a.summary = a.summary.take().map(|s| s.replace(&rw.from, &rw.to));
        if let Some(html) = a.content_html.as_mut() {
            if html.contains(&rw.from) {
                *html = html.replace(&rw.from, &rw.to);
                html_changed = true;
            }
        }
        a.body_text = a.body_text.replace(&rw.from, &rw.to);
    }
    if html_changed {
        if let Some(html) = a.content_html.as_mut() {
            *html = sanitize_rewritten_html(html, a.url.as_deref(), policy);
        }
    }
}

/// Apply literal from→to replacements to an article's user-visible text:
/// title, summary, HTML body and plain-text body. Only the text is touched —
/// URLs and guids stay stable so dedup / tombstones keep working. Case-
/// sensitive on purpose: it matches SQLite's `REPLACE()` used by the
/// existing-article backfill, so a rewrite means the same thing in both paths.
/// Whenever `content_html` changes, it is re-sanitized through `ammonia` so
/// rewrites cannot expose disallowed URL schemes or inject disallowed markup.
pub fn apply_rewrites(a: &mut NewArticle, rewrites: &[RuleRewrite]) {
    apply_rewrites_with_policy(a, rewrites, RewriteSanitizePolicy::Standard);
}

/// The literal replacements from every matching `rewrite` rule, without the
/// insert-only `skip` / `read` / `star` effects. Refresh paths re-render rows
/// that already landed, so they need the rewrites but must not re-evaluate
/// whether the article should exist.
pub fn matching_rewrites(feed_id: i64, a: &NewArticle, rules: &[Rule]) -> Vec<RuleRewrite> {
    let mut rewrites = Vec::new();
    for rule in rules {
        if rule.action == "rewrite" && rule_matches(rule, feed_id, a) {
            rewrites.extend(rule.rewrites.iter().cloned());
        }
    }
    rewrites
}

/// The decision half of [`upsert_article`]: dedup, retention tombstones and
/// filter rules, all pure reads. `None` = skip the article outright (a `skip`
/// rule, a tombstoned or deduplicated guid); `Some(RuleEffects)` carries the
/// rule-tinted start state and the rewrites for the insert half. Callers that
/// already hold a transaction run this first, then [`insert_article_row`]
/// inside it.
pub fn article_precheck(
    conn: &Connection,
    feed_id: i64,
    a: &NewArticle,
    dedup: bool,
    rules: &[Rule],
) -> AppResult<Option<RuleEffects>> {
    if dedup {
        if let Some(url) = a.url.as_deref().filter(|u| !u.is_empty()) {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM articles WHERE url = ?1)",
                params![url],
                |r| r.get(0),
            )?;
            if exists {
                return Ok(None);
            }
        }
    }
    // A previously retention-purged article (same feed + guid) must not be
    // re-ingested as fresh unread. A full-archive feed keeps every past item in
    // its document, so without this the daily cleanup and the next refresh would
    // ping-pong the whole read history back as new, every day (issue #98).
    // Checked regardless of the `dedup` flag — the tombstone, not URL dedup, is
    // what closes the loop.
    let tombstoned: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM article_tombstones WHERE feed_id = ?1 AND guid = ?2)",
        params![feed_id, a.guid],
        |r| r.get(0),
    )?;
    if tombstoned {
        return Ok(None);
    }
    // Apply filter rules: skip wins outright; read / star tint the new row;
    // every matching rewrite rule contributes its replacements. Open-time
    // actions (`translate` …) land in the catch-all: they are resolved when
    // the reader opens the article (`rule_actions_for_article`), not here.
    let mut effects = RuleEffects::default();
    for rule in rules {
        if !rule_matches(rule, feed_id, a) {
            continue;
        }
        match rule.action.as_str() {
            "skip" => return Ok(None),
            "read" => effects.read = true,
            "star" => effects.starred = true,
            "rewrite" => effects.rewrites.extend(rule.rewrites.iter().cloned()),
            "tag" => {
                if let Some(tag) = rule
                    .action_config
                    .as_ref()
                    .and_then(|c| c.tag_name.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !effects.tags.iter().any(|t| t.eq_ignore_ascii_case(tag)) {
                        effects.tags.push(tag.to_string());
                    }
                }
            }
            "notify" => effects.notify = true,
            "webhook" => {
                if let Some(wid) = rule
                    .action_config
                    .as_ref()
                    .and_then(|c| c.webhook_id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !effects.webhook_ids.iter().any(|id| id == wid) {
                        effects.webhook_ids.push(wid.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    Ok(Some(effects))
}

/// The write half of [`upsert_article`]: the article row, its FTS index entry
/// and its enclosures. Must run inside a caller-owned transaction (rusqlite
/// has no nested BEGIN, so this never opens one of its own) — `upsert_article`
/// is the standalone, transaction-wrapping entry point. Returns the new row id
/// when the insert landed, or `None` for an existing (feed_id, guid) pair; the
/// caller decides whether a landed row counts as "new" for the user.
pub fn insert_article_row(
    tx: &Connection,
    feed_id: i64,
    a: &NewArticle,
    start_read: bool,
    start_starred: bool,
) -> AppResult<Option<i64>> {
    insert_article_row_with_raw_body(tx, feed_id, a, None, start_read, start_starred)
}

/// Apply [`RuleEffects`] (rewrites, initial read/starred flags, and local
/// tags) and insert the article row inside an existing transaction, preserving
/// `raw_body_text` whenever rewrites mutate `body_text`.
pub fn insert_article_with_effects(
    tx: &Connection,
    feed_id: i64,
    a: &NewArticle,
    effects: &RuleEffects,
) -> AppResult<Option<i64>> {
    let inserted = if effects.rewrites.is_empty() {
        insert_article_row_with_raw_body(tx, feed_id, a, None, effects.read, effects.starred)?
    } else {
        let source_type: Option<String> = tx
            .query_row(
                "SELECT source_type FROM feeds WHERE id = ?1",
                params![feed_id],
                |r| r.get(0),
            )
            .optional()?;
        let policy = rewrite_sanitize_policy(source_type.as_deref(), None);
        let mut rewritten = a.clone();
        apply_rewrites_with_policy(&mut rewritten, &effects.rewrites, policy);
        let raw_body = (rewritten.body_text != a.body_text).then_some(a.body_text.as_str());
        insert_article_row_with_raw_body(
            tx,
            feed_id,
            &rewritten,
            raw_body,
            effects.read,
            effects.starred,
        )?
    };
    if let Some(article_id) = inserted {
        for tag_name in &effects.tags {
            let tag_id = create_tag(tx, tag_name)?;
            set_article_tag(tx, article_id, tag_id, true)?;
        }
    }
    Ok(inserted)
}

fn insert_article_row_with_raw_body(
    tx: &Connection,
    feed_id: i64,
    a: &NewArticle,
    raw_body_text: Option<&str>,
    start_read: bool,
    start_starred: bool,
) -> AppResult<Option<i64>> {
    let n = tx.execute(
        "INSERT INTO articles
            (feed_id, guid, url, title, author, summary, content_html, body_text,
             image_url, published_at, is_read, is_starred, raw_body_text,
             duration_secs, transcript_url, transcript_type, chapters_url, chapters_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(feed_id, guid) DO NOTHING",
        params![
            feed_id,
            a.guid,
            a.url,
            a.title,
            a.author,
            a.summary,
            a.content_html,
            a.body_text,
            a.image_url,
            a.published_at,
            start_read,
            start_starred,
            raw_body_text,
            a.duration_secs,
            a.transcript_url,
            a.transcript_type,
            a.chapters_url,
            a.chapters_json
        ],
    )?;
    if n == 0 {
        // Duplicate (feed_id, guid): backfill podcast metadata that this
        // already-stored row may predate (or that the feed only just added).
        // Keeps read/star state and everything else untouched, and skips the
        // UPDATE completely when no incoming value can fill a NULL column so
        // SQLite does not rewrite full inline-HTML rows and WAL frames.
        if a.duration_secs.is_none()
            && a.transcript_url.is_none()
            && a.transcript_type.is_none()
            && a.chapters_url.is_none()
            && a.chapters_json.is_none()
        {
            return Ok(None);
        }
        tx.execute(
            "UPDATE articles
                SET duration_secs = COALESCE(duration_secs, ?3),
                    transcript_url = COALESCE(transcript_url, ?4),
                    transcript_type = COALESCE(transcript_type, ?5),
                    chapters_url = COALESCE(chapters_url, ?6),
                    chapters_json = COALESCE(chapters_json, ?7)
              WHERE feed_id = ?1 AND guid = ?2
                AND (
                    (duration_secs IS NULL AND ?3 IS NOT NULL)
                    OR (transcript_url IS NULL AND ?4 IS NOT NULL)
                    OR (transcript_type IS NULL AND ?5 IS NOT NULL)
                    OR (chapters_url IS NULL AND ?6 IS NOT NULL)
                    OR (chapters_json IS NULL AND ?7 IS NOT NULL)
                )",
            params![
                feed_id,
                a.guid,
                a.duration_secs,
                a.transcript_url,
                a.transcript_type,
                a.chapters_url,
                a.chapters_json
            ],
        )?;
        return Ok(None);
    }
    let id = tx.last_insert_rowid();
    sync_article_fts(tx, id, &a.title, &a.body_text)?;
    for e in &a.enclosures {
        tx.execute(
            "INSERT INTO enclosures(article_id, url, mime_type, length) VALUES (?1,?2,?3,?4)",
            params![id, e.url, e.mime_type, e.length],
        )?;
    }
    Ok(Some(id))
}

/// Build and run the article-list query for the given sidebar selection.
/// WHERE clauses + bind values selecting the articles for `query` under the
/// unread filter — shared by `list_articles` and `article_index` so the two
/// never drift in *which* rows they consider (a drift would put a located
/// article at an index the list doesn't agree with). The returned clauses
/// assume the `articles a JOIN feeds f` aliases used by both callers.
fn article_filter(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
) -> (Vec<String>, Vec<Value>) {
    let mut where_clauses: Vec<String> = vec!["1=1".into()];
    let mut binds: Vec<Value> = Vec::new();

    match query {
        ArticleQuery::All => {}
        ArticleQuery::Unread => where_clauses.push("a.is_read = 0".into()),
        ArticleQuery::Starred => where_clauses.push("a.is_starred = 1".into()),
        ArticleQuery::ReadLater => where_clauses.push("a.read_later = 1".into()),
        ArticleQuery::Feed(id) => {
            where_clauses.push("a.feed_id = ?".into());
            binds.push(Value::Integer(*id));
        }
        ArticleQuery::Folder(id) => {
            let cte = folder_subtree_cte_sql("?");
            where_clauses.push(format!("f.folder_id IN ({cte})"));
            binds.push(Value::Integer(*id));
        }
        ArticleQuery::Tag(id) => {
            where_clauses
                .push("a.id IN (SELECT article_id FROM article_tags WHERE tag_id = ?)".into());
            binds.push(Value::Integer(*id));
        }
        ArticleQuery::Topic(id) => {
            where_clauses
                .push("a.id IN (SELECT article_id FROM topic_articles WHERE topic_id = ?)".into());
            binds.push(Value::Integer(*id));
        }
        ArticleQuery::AiDedup => where_clauses.push("a.article_kind = 'ai_merged'".into()),
        ArticleQuery::SavedView(id) => {
            let query_text: Option<String> = conn
                .query_row(
                    "SELECT query_text FROM saved_views WHERE id = ?1",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten();
            if let Some(qt) = query_text {
                if let Ok(mut compiled) = crate::saved_views::compile_to_sql(conn, &qt) {
                    where_clauses.append(&mut compiled.clauses);
                    binds.append(&mut compiled.binds);
                } else {
                    where_clauses.push("1=0".into());
                }
            } else {
                where_clauses.push("1=0".into());
            }
        }
    }
    if unread_only && !matches!(query, ArticleQuery::Unread) {
        where_clauses.push("a.is_read = 0".into());
    }
    (where_clauses, binds)
}

const ARTICLE_SORT_EXPR: &str = "datetime(COALESCE(a.published_at, a.fetched_at))";

/// The non-search ORDER BY clause shared by `list_articles` and
/// `article_index`. See `list_articles` for why the effective date is wrapped
/// in `datetime(COALESCE(...))`.
fn article_order(oldest_first: bool) -> &'static str {
    if oldest_first {
        "datetime(COALESCE(a.published_at, a.fetched_at)) ASC, a.id ASC"
    } else {
        "datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC"
    }
}

/// Build a SQL keyset predicate matching rows strictly preceding (`Above`) or
/// strictly following (`Below`) `(sort_key, article_id)` under
/// `article_order(oldest_first)`.
///
/// Uses the explicit `OR` form (`sort > ? OR (sort = ? AND a.id > ?)`) rather
/// than SQLite row-value tuples so the planner turns `ArticleQuery::All` into
/// `MULTI-INDEX OR` range searches on `idx_articles_sort` instead of a full
/// index scan. Also mirrors SQLite `ORDER BY` `NULL` ordering (`NULLS FIRST`
/// in `ASC`, `NULLS LAST` in `DESC`) for unparseable timestamps where
/// `datetime(...)` evaluates to `NULL`.
///
/// Notice the symmetry: `Below` under `oldest_first` is identical to `Above`
/// under `!oldest_first`, so both directions share the same four-branch match.
fn article_keyset_predicate(
    oldest_first: bool,
    direction: MarkDirection,
    sort_key: Option<&str>,
    article_id: i64,
    binds: &mut Vec<Value>,
) -> String {
    let want_smaller = match direction {
        MarkDirection::Above => oldest_first,
        MarkDirection::Below => !oldest_first,
    };
    match (want_smaller, sort_key) {
        (false, Some(key)) => {
            binds.push(Value::Text(key.to_string()));
            binds.push(Value::Text(key.to_string()));
            binds.push(Value::Integer(article_id));
            format!("({ARTICLE_SORT_EXPR} > ? OR ({ARTICLE_SORT_EXPR} = ? AND a.id > ?))")
        }
        (false, None) => {
            binds.push(Value::Integer(article_id));
            format!(
                "({ARTICLE_SORT_EXPR} IS NOT NULL OR ({ARTICLE_SORT_EXPR} IS NULL AND a.id > ?))"
            )
        }
        (true, Some(key)) => {
            binds.push(Value::Text(key.to_string()));
            binds.push(Value::Text(key.to_string()));
            binds.push(Value::Integer(article_id));
            format!(
                "({ARTICLE_SORT_EXPR} IS NULL OR {ARTICLE_SORT_EXPR} < ? OR ({ARTICLE_SORT_EXPR} = ? AND a.id < ?))"
            )
        }
        (true, None) => {
            binds.push(Value::Integer(article_id));
            format!("({ARTICLE_SORT_EXPR} IS NULL AND a.id < ?)")
        }
    }
}

/// Build the step-2 `COUNT(*)` SQL and bind list that counts rows strictly
/// preceding `(sort_key, article_id)` under `article_order(oldest_first)`.
fn article_index_count_query(
    where_clauses: &[String],
    base_binds: &[Value],
    oldest_first: bool,
    sort_key: Option<&str>,
    article_id: i64,
) -> (String, Vec<Value>) {
    let mut binds = base_binds.to_vec();
    let keyset_predicate = article_keyset_predicate(
        oldest_first,
        MarkDirection::Above,
        sort_key,
        article_id,
        &mut binds,
    );
    let sql = format!(
        "SELECT COUNT(*)
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {where_sql} AND {keyset_predicate}",
        where_sql = where_clauses.join(" AND "),
    );
    (sql, binds)
}

/// 0-based position of `article_id` within the list `query` would produce under
/// the same unread filter and sort — or `None` when the article isn't in that
/// list (filtered out, or not in this feed/folder/tag). Lets the frontend page
/// the virtual list up to a specific article (e.g. one opened from search that
/// lives far below the first loaded page) and scroll it into view.
pub fn article_index(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    oldest_first: bool,
    article_id: i64,
    triage_filter: Option<TriageFilter>,
) -> AppResult<Option<i64>> {
    let (mut where_clauses, base_binds) = article_filter(conn, query, unread_only);
    // Must mirror `list_articles_impl` exactly, or paging lands on a different
    // row than the visible window (e.g. folded `low` rows inflate the index).
    if let Some(cond) = triage_condition(query, triage_filter) {
        where_clauses.push(cond.into());
    }

    // Step 1: verify the article belongs to the filtered view and fetch its
    // canonical sort key (`None` inner value when `datetime(...)` is NULL).
    let target_sql = format!(
        "SELECT {ARTICLE_SORT_EXPR}
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {where_sql} AND a.id = ?",
        where_sql = where_clauses.join(" AND "),
    );
    let mut target_binds = base_binds.clone();
    target_binds.push(Value::Integer(article_id));
    let Some(sort_key) = conn
        .prepare(&target_sql)?
        .query_row(params_from_iter(target_binds), |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
    else {
        return Ok(None);
    };

    // Step 2: count strictly preceding rows with a keyset predicate matching
    // `article_order(oldest_first)` (avoiding a full-view ROW_NUMBER() window
    // scan and temp B-tree sorts).
    let (count_sql, count_binds) = article_index_count_query(
        &where_clauses,
        &base_binds,
        oldest_first,
        sort_key.as_deref(),
        article_id,
    );
    let pos: i64 = conn
        .prepare(&count_sql)?
        .query_row(params_from_iter(count_binds), |r| r.get(0))?;
    Ok(Some(pos))
}

/// Build an `ArticleTriageMeta` from the seven columns a triage-aware query
/// appends starting at `base` (`status, base_score, interest_delta,
/// final_score, ai_tags_json, reason, user_rescued`). A NULL status means the
/// article has no triage row.
fn triage_meta_from_row(
    r: &rusqlite::Row<'_>,
    base: usize,
) -> rusqlite::Result<Option<ArticleTriageMeta>> {
    let status: Option<String> = r.get(base)?;
    let Some(status) = status else {
        return Ok(None);
    };
    let tags_json: String = r.get(base + 4)?;
    let ai_tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    Ok(Some(ArticleTriageMeta {
        status,
        base_score: r.get(base + 1)?,
        interest_delta: r.get::<_, Option<f64>>(base + 2)?.unwrap_or(0.0),
        final_score: r.get(base + 3)?,
        ai_tags,
        reason: r.get(base + 5)?,
        user_rescued: r.get::<_, i64>(base + 6)? != 0,
    }))
}

/// Unfiltered list: EVERY article in the view, low scores included. The LAN web
/// client has no review drawer, so it must never lose rows to the triage fold.
pub fn list_articles(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    search: Option<&str>,
    oldest_first: bool,
    limit: i64,
    offset: i64,
) -> AppResult<Vec<ArticleSummary>> {
    list_articles_impl(
        conn,
        query,
        unread_only,
        search,
        oldest_first,
        limit,
        offset,
        None,
    )
}

/// Triage-aware list for the desktop app and CLI: `All` folds `low` rows into
/// the review drawer, the other filters narrow to one pill.
#[allow(clippy::too_many_arguments)]
pub fn list_articles_with_triage(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    search: Option<&str>,
    oldest_first: bool,
    limit: i64,
    offset: i64,
    triage_filter: TriageFilter,
) -> AppResult<Vec<ArticleSummary>> {
    list_articles_impl(
        conn,
        query,
        unread_only,
        search,
        oldest_first,
        limit,
        offset,
        Some(triage_filter),
    )
}

/// The triage WHERE predicate for a filter pill. `None` when there is no
/// triage filter or the view is saved/merged (those ignore the pill entirely).
/// `TriageFilter::All` folds `low` rows into the visible review drawer rather
/// than listing them inline, which is why the count must mirror it exactly.
fn triage_condition(
    query: &ArticleQuery,
    triage_filter: Option<TriageFilter>,
) -> Option<&'static str> {
    if matches!(
        query,
        ArticleQuery::Starred
            | ArticleQuery::ReadLater
            | ArticleQuery::AiDedup
            | ArticleQuery::SavedView(_)
    ) {
        return None;
    }
    match triage_filter? {
        TriageFilter::All => Some("(t.status IS NULL OR t.status != 'low')"),
        TriageFilter::Pick => Some("t.status IN ('high', 'rescued')"),
        TriageFilter::Untriaged => Some("(t.status IS NULL OR t.status = 'failed')"),
        TriageFilter::Low => Some("t.status = 'low'"),
    }
}

/// Count the rows [`list_articles_with_triage`] would page through for the same
/// scope. Mirrors its triage predicate so a slice's total is not the whole view.
pub fn count_articles_with_triage(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    triage_filter: TriageFilter,
) -> AppResult<i64> {
    let (mut where_clauses, binds) = article_filter(conn, query, unread_only);
    if let Some(cond) = triage_condition(query, Some(triage_filter)) {
        where_clauses.push(cond.into());
    }
    let sql = format!(
        "SELECT COUNT(*) FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {}",
        where_clauses.join(" AND ")
    );
    Ok(conn.query_row(&sql, params_from_iter(binds.iter()), |r| r.get(0))?)
}

#[allow(clippy::too_many_arguments)]
fn list_articles_impl(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    search: Option<&str>,
    oldest_first: bool,
    limit: i64,
    offset: i64,
    triage_filter: Option<TriageFilter>,
) -> AppResult<Vec<ArticleSummary>> {
    let (mut where_clauses, mut binds) = article_filter(conn, query, unread_only);

    // Saved / merged views must never fold `low` rows into a drawer: the user
    // explicitly kept these articles, so hiding them would defeat the point.
    // A leftover pill filter must not hide them either, so every filter is
    // ignored for these views.
    if let Some(cond) = triage_condition(query, triage_filter) {
        where_clauses.push(cond.into());
    }

    let searching = search.map(|s| !s.trim().is_empty()).unwrap_or(false);
    let mut sql = format!(
        "SELECT a.id, a.feed_id, f.title, f.source_type, a.title, a.author,
                substr(a.body_text,1,{snippet_len}), a.image_url, a.url, a.published_at,
                a.is_read, a.is_starred, a.read_later,
                a.article_kind,
                (SELECT COUNT(*) FROM dedup_merges dm
                 JOIN dedup_merge_sources dms ON dms.merge_id = dm.id
                 WHERE dm.merged_article_id = a.id),
                t.status, t.base_score, t.interest_delta, t.final_score,
                t.ai_tags_json, t.reason, t.user_rescued, a.duration_secs
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id ",
        snippet_len = PREVIEW_SNIPPET_CHARS,
    );
    if searching {
        sql.push_str("JOIN articles_fts fts ON fts.rowid = a.id ");
        where_clauses.push("articles_fts MATCH ?".into());
        // Explicit search: every typed word must match (AND), so results
        // narrow as the user adds terms.
        binds.push(Value::Text(fts_query(search.unwrap(), false)));
    }
    sql.push_str("WHERE ");
    sql.push_str(&where_clauses.join(" AND "));
    // Sort by the effective date — COALESCE(published_at, fetched_at) — so
    // an article with no feed-supplied date orders by when it arrived rather
    // than sinking to the bottom. The two columns are stored in different
    // textual formats (`published_at` RFC 3339 with a `T`; `fetched_at` the
    // space form), so a raw string compare mis-orders a list mixing both;
    // `datetime()` normalises each side to a single comparable form. Backed
    // by `idx_articles_sort`, an expression index over the same wrapped
    // expression (v12) — the planner uses it for both directions, no sort.
    if searching {
        sql.push_str(" ORDER BY fts.rank ");
    } else {
        sql.push_str(" ORDER BY ");
        sql.push_str(article_order(oldest_first));
        sql.push(' ');
    }
    sql.push_str("LIMIT ? OFFSET ?");
    binds.push(Value::Integer(limit));
    binds.push(Value::Integer(offset));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(binds), |r| {
            Ok(ArticleSummary {
                id: r.get(0)?,
                feed_id: r.get(1)?,
                feed_title: r.get(2)?,
                source_type: r.get(3)?,
                title: r.get(4)?,
                author: r.get(5)?,
                snippet: r.get(6)?,
                image_url: r.get(7)?,
                url: r.get(8)?,
                published_at: r.get(9)?,
                is_read: r.get(10)?,
                is_starred: r.get(11)?,
                read_later: r.get(12)?,
                article_kind: r.get(13)?,
                merged_source_count: r.get(14)?,
                triage: triage_meta_from_row(r, 15)?,
                duration_secs: r.get(22)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Scan stored articles that have no thumbnail but whose feed or extracted
/// body HTML embeds an image, returning the `(id, image_url)` pairs to adopt.
/// Reads only — paired with `apply_card_images` so the caller can run this
/// heavy parse on a reader connection and the quick writes under the writer
/// lock. One-time: feeds ingested after the body-image fallback shipped
/// already store this at parse.
pub fn card_image_backfill_scan(conn: &Connection) -> AppResult<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, content_html, extracted_html FROM articles
         WHERE (image_url IS NULL OR trim(image_url) = '')
           AND (
                (content_html IS NOT NULL AND content_html <> '')
                OR (extracted_html IS NOT NULL AND extracted_html <> '')
           )",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, content_html, extracted_html) = row?;
        let img = content_html
            .as_deref()
            .and_then(crate::sanitize::first_image)
            .or_else(|| {
                extracted_html
                    .as_deref()
                    .and_then(crate::sanitize::first_image)
            });
        if let Some(img) = img {
            out.push((id, img));
        }
    }
    Ok(out)
}

/// Persist the `(id, image_url)` pairs found by `card_image_backfill_scan`,
/// in a single transaction.
pub fn apply_card_images(conn: &Connection, updates: &[(i64, String)]) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for (id, img) in updates {
        tx.execute(
            "UPDATE articles SET image_url = ?2 WHERE id = ?1",
            params![id, img],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Turn raw user text into a safe FTS5 MATCH expression (each term
/// prefix-matched). `or_join` selects how multiple terms combine: `false`
/// joins them with an implicit AND (every term must match — explicit search,
/// where adding words narrows results); `true` joins them with `OR` (any term
/// may match — recall-oriented retrieval, e.g. RAG over a natural-language
/// question, where AND-ing every word would match nothing).
///
/// Punctuation *splits* a word into separate terms rather than being deleted
/// inside it: the `unicode61` tokenizer indexes `rust-lang` / `node.js` as the
/// two tokens `rust`+`lang` and `node`+`js`, so collapsing the query side to
/// `rustlang` / `nodejs` would match nothing the index actually holds.
fn fts_query(input: &str, or_join: bool) -> String {
    let terms: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    if terms.is_empty() {
        "\"\"".into()
    } else if or_join {
        terms.join(" OR ")
    } else {
        terms.join(" ")
    }
}

/// Retrieve up to `limit` articles relevant to a natural-language `question`,
/// for use as RAG context. Uses OR-joined FTS terms so a multi-word question
/// still matches articles that contain *some* of its keywords — an AND join
/// (as explicit search uses) would require every word to appear and so return
/// nothing for a real question. Returns `(id, title, feed_title)` ordered by
/// FTS relevance. An all-stopword / punctuation-only question yields no rows.
pub fn search_articles_for_rag(
    conn: &Connection,
    question: &str,
    limit: i64,
) -> AppResult<Vec<(i64, String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.title, f.title
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         JOIN articles_fts fts ON fts.rowid = a.id
         WHERE articles_fts MATCH ?1
         ORDER BY fts.rank
         LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![fts_query(question, true), limit], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Recent articles as `(title, feed_title, text)` for building an AI digest.
pub fn digest_source(conn: &Connection, limit: i64) -> AppResult<Vec<(String, String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT a.title, f.title, substr(a.body_text, 1, 600)
         FROM articles a JOIN feeds f ON f.id = a.feed_id
         ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![limit], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Rewrite one article's row in both FTS indexes. Every ingestion path that
/// manually maintained `articles_fts` calls this instead, so the CJK trigram
/// table can never drift from the Porter table.
pub fn sync_article_fts(conn: &Connection, id: i64, title: &str, body_text: &str) -> AppResult<()> {
    conn.execute("DELETE FROM articles_fts WHERE rowid = ?1", params![id])?;
    conn.execute(
        "INSERT INTO articles_fts(rowid, title, body) VALUES (?1, ?2, ?3)",
        params![id, title, body_text],
    )?;
    conn.execute(
        "DELETE FROM articles_fts_trigram WHERE rowid = ?1",
        params![id],
    )?;
    conn.execute(
        "INSERT INTO articles_fts_trigram(rowid, title, body) VALUES (?1, ?2, ?3)",
        params![id, title, body_text],
    )?;
    conn.execute(
        "UPDATE article_embeddings SET is_stale = 1 WHERE article_id = ?1 AND is_stale = 0",
        params![id],
    )?;
    Ok(())
}

/// Insert or replace one article vector. Model ids are part of the key so
/// switching engines never mixes dimensions.
/// Store a freshly computed vector. The write is guarded: it only lands if the
/// article still exists AND its current effective passage input hashes to
/// `content_hash`. Between reading a batch and finishing inference the row can
/// be deleted and its id reused by another article; the guard keeps a stale
/// vector from attaching to the new owner. Mismatches are simply skipped and
/// picked up by a later batch.
pub fn upsert_article_embedding(
    conn: &Connection,
    article_id: i64,
    model_id: &str,
    dim: usize,
    content_hash: &str,
    vector_blob: &[u8],
) -> AppResult<usize> {
    upsert_article_embedding_inner(
        conn,
        article_id,
        model_id,
        dim,
        content_hash,
        vector_blob,
        None,
    )
}

/// Batch-friendly variant of [`upsert_article_embedding`] that reuses a
/// preloaded [`crate::topics::TopicBatchMatcher`] while keeping the per-article
/// `embedding_and_score` savepoint for error isolation.
pub fn upsert_article_embedding_with_matcher(
    conn: &Connection,
    article_id: i64,
    model_id: &str,
    dim: usize,
    content_hash: &str,
    vector_blob: &[u8],
    matcher: &crate::topics::TopicBatchMatcher,
) -> AppResult<usize> {
    upsert_article_embedding_inner(
        conn,
        article_id,
        model_id,
        dim,
        content_hash,
        vector_blob,
        Some(matcher),
    )
}

/// What [`upsert_article_embeddings_batch_ids`] wrote, with the
/// [`EmbeddingTableToken`] of the model's rows just before and just after, so
/// the caller can decide whether a warm vector cache can be extended in place
/// instead of reloaded.
#[derive(Debug, Clone)]
pub struct EmbeddingBatchWrite {
    /// Article ids whose row was written (skipped: deleted or modified rows).
    pub ids: Vec<i64>,
    pub before: EmbeddingTableToken,
    pub after: EmbeddingTableToken,
}

/// Persist a batch of freshly computed article embeddings in one outer
/// transaction with a preloaded [`crate::topics::TopicBatchMatcher`], reporting
/// the exact article IDs that were written (skipping deleted or modified rows).
///
/// Each article runs inside its own nested `embedding_and_score` savepoint so a
/// single failing article never rolls back valid sibling rows in the batch.
pub fn upsert_article_embeddings_batch_ids(
    conn: &Connection,
    model_id: &str,
    items: &[(i64, usize, String, Vec<u8>)],
) -> AppResult<EmbeddingBatchWrite> {
    if items.is_empty() {
        let token = embedding_table_token(conn, model_id)?;
        return Ok(EmbeddingBatchWrite {
            ids: Vec::new(),
            before: token.clone(),
            after: token,
        });
    }
    let tx = conn.unchecked_transaction()?;
    let before = embedding_table_token(&tx, model_id)?;
    let matcher = match crate::topics::TopicBatchMatcher::load(&tx) {
        Ok(m) => Some(m),
        Err(e) => {
            log::warn!("embedding batch: topic matcher load failed: {e}");
            None
        }
    };
    let mut written = Vec::with_capacity(items.len());
    for (id, dim, hash, blob) in items {
        // A skipped row (0 rows: article deleted or changed during inference)
        // is not an error; a real database error must be logged rather than
        // silently treated as "nothing to do" or aborting sibling rows.
        let res = match matcher.as_ref() {
            Some(m) => {
                upsert_article_embedding_with_matcher(&tx, *id, model_id, *dim, hash, blob, m)
            }
            None => upsert_article_embedding(&tx, *id, model_id, *dim, hash, blob),
        };
        match res {
            Ok(0) => {}
            Ok(_) => written.push(*id),
            Err(e) => log::warn!("embedding write failed for article {id}: {e}"),
        }
    }
    let after = embedding_table_token(&tx, model_id)?;
    tx.commit()?;
    Ok(EmbeddingBatchWrite {
        ids: written,
        before,
        after,
    })
}

fn upsert_article_embedding_inner(
    conn: &Connection,
    article_id: i64,
    model_id: &str,
    dim: usize,
    content_hash: &str,
    vector_blob: &[u8],
    matcher: Option<&crate::topics::TopicBatchMatcher>,
) -> AppResult<usize> {
    // The vector, the membership it flips and the triage score derived from
    // that membership commit together. Committing the vector first would leave
    // a stale score behind on a later failure: the article then no longer
    // looks pending (its hash matches) and nothing would ever retry the
    // rescore. Rolling the vector back instead keeps it pending, so a later
    // batch retries the whole step.
    savepoint(conn, "embedding_and_score", || {
        let n = conn.execute(
            "INSERT OR REPLACE INTO article_embeddings(article_id, model_id, dim, content_hash, vector, is_stale)
             SELECT a.id, ?2, ?3, ?4, ?5, 0
             FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             LEFT JOIN articles_fts fts ON fts.rowid = a.id
             WHERE a.id = ?1
               AND papr_content_hash(a.title, f.title, COALESCE(fts.body, a.body_text)) = ?4",
            params![article_id, model_id, dim as i64, content_hash, vector_blob],
        )?;
        if n > 0 {
            // A new vector may cross a topic's semantic threshold.
            match matcher {
                Some(m) => {
                    m.match_article(conn, article_id)?;
                }
                None => {
                    crate::topics::match_single_article_all_topics(conn, article_id)?;
                }
            }
            // Membership of a *pinned* topic contributes the +1.0 triage
            // bonus, so a vector that flips it must rescore that one article.
            crate::triage::recompute_article_triage_score(conn, article_id)?;
        }
        Ok(n)
    })
}

/// Current SQLite `PRAGMA data_version` for this connection.
///
/// It moves whenever any *other* connection (including another process such as
/// `papr-cli`) commits, whatever table was written, and never for commits made
/// on this connection itself. Inside a transaction it reports the version of
/// the transaction's snapshot.
pub fn data_version(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row("PRAGMA data_version", [], |r| r.get(0))?)
}

/// Cheap fingerprint of one model's rows in `article_embeddings`, answered from
/// the covering index without reading the table: how many rows there are, and
/// the newest row id and `updated_at` among them.
///
/// Every insert, delete or replace of the model's rows moves it, so equal
/// tokens mean the table holds the same rows, with one blind spot that needs
/// all three parts to stay equal between two reads: the row count, the newest
/// row id and a timestamp of the same second. That takes rows to be deleted and
/// others written in their place within one second — re-embedding the most
/// recently written row within a second of its previous write, for instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddingTableToken {
    rows: i64,
    newest_rowid: i64,
    newest_updated_at: String,
}

impl EmbeddingTableToken {
    /// How many rows the model has.
    pub fn rows(&self) -> i64 {
        self.rows
    }
}

pub fn embedding_table_token(conn: &Connection, model_id: &str) -> AppResult<EmbeddingTableToken> {
    let (rows, newest_rowid, newest_updated_at) = conn.query_row(
        "SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(updated_at), '')
         FROM article_embeddings WHERE model_id = ?1",
        params![model_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(EmbeddingTableToken {
        rows,
        newest_rowid,
        newest_updated_at,
    })
}

/// [`data_version`] and [`embedding_table_token`] as of one read snapshot of
/// `conn`, opening a transaction of its own when the caller has none.
pub fn embedding_stamps(
    conn: &Connection,
    model_id: &str,
) -> AppResult<(i64, EmbeddingTableToken)> {
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let stamps = embedding_stamps(&tx, model_id)?;
        tx.commit()?;
        return Ok(stamps);
    }
    // The pragma is the transaction's first read, so it fixes the snapshot the
    // token is read from.
    Ok((data_version(conn)?, embedding_table_token(conn, model_id)?))
}

/// One model's stored vectors together with the [`data_version`] and
/// [`EmbeddingTableToken`] of exactly those rows, from a single read snapshot.
#[derive(Debug)]
pub struct EmbeddingIndexSnapshot {
    pub index: crate::embeddings::FlatVectorIndex,
    pub data_version: i64,
    pub token: EmbeddingTableToken,
}

/// Free slots a loaded index keeps beyond its rows, so a few indexer batches
/// can be written through without the contiguous buffer having to grow (which
/// would copy every vector).
const EMBEDDING_INDEX_APPEND_HEADROOM: i64 = 64;

pub fn load_embedding_index_snapshot(
    conn: &Connection,
    model_id: &str,
) -> AppResult<EmbeddingIndexSnapshot> {
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let snapshot = load_embedding_index_snapshot(&tx, model_id)?;
        tx.commit()?;
        return Ok(snapshot);
    }
    let (data_version, token) = embedding_stamps(conn, model_id)?;
    let capacity =
        usize::try_from(token.rows.saturating_add(EMBEDDING_INDEX_APPEND_HEADROOM)).unwrap_or(0);
    let index = stream_flat_embeddings(conn, model_id, capacity)?;
    Ok(EmbeddingIndexSnapshot {
        index,
        data_version,
        token,
    })
}

/// Stream all stored vectors for `model_id` directly into one contiguous
/// [`crate::embeddings::FlatVectorIndex`] buffer without allocating a per-row
/// `Vec<f32>` or `Vec<u8>`.
///
/// Rows whose byte length is not a multiple of 4, does not match `dim * 4`, or
/// disagrees with the index dimension are skipped. Version and rows come from
/// one read snapshot.
pub fn load_flat_embeddings_for_model(
    conn: &Connection,
    model_id: &str,
) -> AppResult<crate::embeddings::FlatVectorIndex> {
    Ok(load_embedding_index_snapshot(conn, model_id)?.index)
}

fn stream_flat_embeddings(
    conn: &Connection,
    model_id: &str,
    capacity: usize,
) -> AppResult<crate::embeddings::FlatVectorIndex> {
    let mut stmt =
        conn.prepare("SELECT article_id, dim, vector FROM article_embeddings WHERE model_id = ?1")?;
    let mut rows = stmt.query(params![model_id])?;
    let mut index = crate::embeddings::FlatVectorIndex::with_capacity(model_id, 0, capacity);
    while let Some(row) = rows.next()? {
        let article_id: i64 = row.get(0)?;
        let raw_dim: i64 = row.get(1)?;
        let Ok(row_dim) = usize::try_from(raw_dim) else {
            continue;
        };
        let Ok(blob) = row.get_ref(2)?.as_blob() else {
            continue;
        };
        index.push_raw_blob(article_id, row_dim, blob);
    }
    Ok(index)
}

/// SQLite binds at most 32,766 parameters per statement, so `IN (?,?,…)`
/// lists go out in runs well under that.
const ID_CHUNK: usize = 500;

/// The embedding index's staleness rule: a stored vector only counts while it
/// is clean (`is_stale = 0`) or, if marked dirty, still hashes to its article's
/// content as it is now (e.g. an edit past the 1200-character cut).
/// `{placeholders}` is the id list; `?1` is the model id.
const CURRENT_VECTORS: &str = "FROM article_embeddings e
         WHERE e.model_id = ?1
           AND e.article_id IN ({placeholders})
           AND (e.is_stale = 0
                OR EXISTS (
                    SELECT 1
                      FROM articles a
                      JOIN feeds f ON f.id = a.feed_id
                      LEFT JOIN articles_fts fts ON fts.rowid = a.id
                     WHERE a.id = e.article_id
                       AND e.content_hash = papr_content_hash(
                             a.title, f.title, COALESCE(fts.body, a.body_text))
                ))";

fn current_vectors_sql(chunk_len: usize) -> String {
    CURRENT_VECTORS.replace("{placeholders}", &vec!["?"; chunk_len].join(","))
}

fn id_binds(model_id: &str, chunk: &[i64]) -> Vec<Value> {
    let mut binds: Vec<Value> = Vec::with_capacity(chunk.len() + 1);
    binds.push(Value::Text(model_id.to_string()));
    binds.extend(chunk.iter().map(|id| Value::Integer(*id)));
    binds
}

/// Vectors for `article_ids` only, keeping the ones that still describe the
/// article's current content. Topic matching already knows its window
/// candidates; reading (and hashing the body of) the rest of the library would
/// make a per-topic rematch scale with the whole index instead of the window.
pub fn load_embeddings_for_articles(
    conn: &Connection,
    model_id: &str,
    article_ids: &[i64],
) -> AppResult<Vec<(i64, Vec<f32>)>> {
    let mut out = Vec::new();
    for chunk in article_ids.chunks(ID_CHUNK) {
        let sql = format!(
            "SELECT e.article_id, e.vector {}",
            current_vectors_sql(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(id_binds(model_id, chunk)), |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
        })?;
        for row in rows {
            let (id, blob) = row?;
            if let Some(vec) = crate::embeddings::decode_f32_le(&blob) {
                out.push((id, vec));
            }
        }
    }
    Ok(out)
}

/// The subset of `article_ids` whose `model_id` vector still describes the
/// article's current content: the same rule as
/// [`load_embeddings_for_articles`] for a caller that already holds the
/// vectors and only needs to know which rows are safe to score.
pub fn fresh_embedding_ids(
    conn: &Connection,
    model_id: &str,
    article_ids: &[i64],
) -> AppResult<HashSet<i64>> {
    let mut out = HashSet::new();
    for chunk in article_ids.chunks(ID_CHUNK) {
        let sql = format!("SELECT e.article_id {}", current_vectors_sql(chunk.len()));
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(id_binds(model_id, chunk)), |r| {
            r.get::<_, i64>(0)
        })?;
        for row in rows {
            out.insert(row?);
        }
    }
    Ok(out)
}

/// SQL for [`list_articles_needing_embedding`]: combines stale rows (via the
/// partial index `idx_article_embeddings_stale`, verified against
/// `papr_content_hash` only on dirty rows, regardless of `scope_days`) with
/// in-scope missing rows (via `idx_articles_fetched_at`, never touching
/// `articles_fts` or hashing clean rows), then fetches the payload only for the
/// top `LIMIT ?4` candidates.
const LIST_ARTICLES_NEEDING_EMBEDDING_SQL: &str = "WITH candidates AS (
         SELECT id, fetched_at FROM (
             SELECT a.id AS id, a.fetched_at AS fetched_at
             FROM article_embeddings e
             JOIN articles a ON a.id = e.article_id
             JOIN feeds f ON f.id = a.feed_id
             LEFT JOIN articles_fts fts ON fts.rowid = a.id
             WHERE e.model_id = ?1
               AND e.is_stale = 1
               AND e.content_hash <> papr_content_hash(
                     a.title, f.title, COALESCE(fts.body, a.body_text))
             ORDER BY a.fetched_at DESC, a.id DESC
             LIMIT ?4
         )
         UNION ALL
         SELECT id, fetched_at FROM (
             SELECT a.id AS id, a.fetched_at AS fetched_at
             FROM articles a
             LEFT JOIN article_embeddings e
                    ON e.article_id = a.id AND e.model_id = ?1
             WHERE a.fetched_at >= CASE WHEN ?2 <= 0 THEN '' ELSE datetime('now', ?3) END
               AND e.article_id IS NULL
             ORDER BY a.fetched_at DESC, a.id DESC
             LIMIT ?4
         )
     ),
     top_candidates AS (
         SELECT id, fetched_at
         FROM candidates
         ORDER BY fetched_at DESC, id DESC
         LIMIT ?4
     )
     SELECT a.id, a.title, f.title, COALESCE(fts.body, a.body_text, '')
     FROM top_candidates c
     JOIN articles a ON a.id = c.id
     JOIN feeds f ON f.id = a.feed_id
     LEFT JOIN articles_fts fts ON fts.rowid = a.id
     ORDER BY c.fetched_at DESC, c.id DESC";

/// Fast partial-index probe for whether any embedding for `model_id` is
/// currently marked `is_stale = 1`.
pub fn has_stale_embeddings(conn: &Connection, model_id: &str) -> AppResult<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM article_embeddings WHERE model_id = ?1 AND is_stale = 1 LIMIT 1",
            params![model_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Probe whether any row marked `is_stale = 1` for `model_id` was *not*
/// included in `returned_ids` (which implies it is a false-dirty row whose
/// recomputed hash still matches `content_hash`, e.g. an edit past 1200 chars).
pub fn has_unreturned_stale_embeddings(
    conn: &Connection,
    model_id: &str,
    returned_ids: &[i64],
) -> AppResult<bool> {
    if returned_ids.is_empty() {
        return has_stale_embeddings(conn, model_id);
    }
    let placeholders = vec!["?"; returned_ids.len()].join(",");
    let sql = format!(
        "SELECT 1 FROM article_embeddings
          WHERE model_id = ?1
            AND is_stale = 1
            AND article_id NOT IN ({placeholders})
          LIMIT 1"
    );
    let found: Option<i64> = conn
        .query_row(
            &sql,
            params_from_iter(id_binds(model_id, returned_ids)),
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Clear `is_stale = 0` on dirty rows for `model_id` whose recomputed
/// `papr_content_hash` still matches the stored `content_hash` (for example,
/// edits past the 1200-character embedding truncation limit).
pub fn clear_false_stale_embeddings(conn: &Connection, model_id: &str) -> AppResult<usize> {
    Ok(conn.execute(
        "UPDATE article_embeddings
            SET is_stale = 0
          WHERE model_id = ?1
            AND is_stale = 1
            AND EXISTS (
                SELECT 1
                  FROM articles a
                  JOIN feeds f ON f.id = a.feed_id
                  LEFT JOIN articles_fts fts ON fts.rowid = a.id
                 WHERE a.id = article_embeddings.article_id
                   AND article_embeddings.content_hash = papr_content_hash(
                         a.title, f.title, COALESCE(fts.body, a.body_text))
            )",
        params![model_id],
    )?)
}

/// Articles that still need (or need a refreshed) vector for `model_id`,
/// newest first. `scope_days <= 0` means the whole library. Dirty rows
/// (`is_stale = 1`) are verified against `papr_content_hash` regardless of
/// `scope_days`; clean rows are never hashed.
pub fn list_articles_needing_embedding(
    conn: &Connection,
    model_id: &str,
    scope_days: i64,
    limit: i64,
) -> AppResult<Vec<(i64, String, String, String)>> {
    let cutoff = format!("-{} days", scope_days.max(0));
    let mut stmt = conn.prepare(LIST_ARTICLES_NEEDING_EMBEDDING_SQL)?;
    let rows = stmt
        .query_map(params![model_id, scope_days, cutoff, limit], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    // If fewer than `limit` rows needed embedding yet dirty rows remain that
    // were not returned, their recomputed hashes still match `content_hash`
    // (edits past 1200 chars). Clear `is_stale = 0` when the connection is
    // writable so subsequent ticks skip them completely.
    if limit > 0 && rows.len() < limit as usize {
        let returned_ids: Vec<i64> = rows.iter().map(|(id, _, _, _)| *id).collect();
        if has_unreturned_stale_embeddings(conn, model_id, &returned_ids)? {
            let query_only: bool = conn
                .pragma_query_value(None, "query_only", |r| r.get(0))
                .unwrap_or(false);
            if !query_only {
                clear_false_stale_embeddings(conn, model_id)?;
            }
        }
    }
    Ok(rows)
}

/// `(indexed, eligible)` counts for the settings progress UI.
pub fn embedding_counts(
    conn: &Connection,
    model_id: &str,
    scope_days: i64,
) -> AppResult<(i64, i64)> {
    let cutoff = format!("-{} days", scope_days.max(0));
    // Both counts run in one statement, so they share a snapshot and the same
    // `datetime('now')` evaluation; otherwise an insert between the two queries
    // could make "indexed" exceed "eligible" for a frame. Clean rows
    // (`e.is_stale = 0`) short-circuit without touching `feeds`, `articles_fts`,
    // or `papr_content_hash`; dirty rows verify the hash so edits past 1200
    // characters still count as indexed while true edits do not.
    let (indexed, total) = conn.query_row(
        "WITH scope AS (
             SELECT CASE WHEN ?2 <= 0 THEN '' ELSE datetime('now', ?3) END AS cutoff
         )
         SELECT
           (SELECT COUNT(*)
              FROM article_embeddings e
              JOIN articles a ON a.id = e.article_id
             WHERE e.model_id = ?1
               AND a.fetched_at >= scope.cutoff
               AND (e.is_stale = 0
                    OR EXISTS (
                        SELECT 1
                          FROM feeds f
                          LEFT JOIN articles_fts fts ON fts.rowid = a.id
                         WHERE f.id = a.feed_id
                           AND e.content_hash = papr_content_hash(
                                 a.title, f.title, COALESCE(fts.body, a.body_text))
                    ))),
           (SELECT COUNT(*)
              FROM articles a
             WHERE a.fetched_at >= scope.cutoff)
         FROM scope",
        params![model_id, scope_days, cutoff],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((indexed, total))
}

pub fn delete_embeddings_for_model(conn: &Connection, model_id: &str) -> AppResult<usize> {
    Ok(conn.execute(
        "DELETE FROM article_embeddings WHERE model_id = ?1",
        params![model_id],
    )?)
}

/// Ids folded into the same dedup cluster as `article_id` (including the
/// cluster's digest row), excluding the article itself. Related-article
/// suggestions must not point at copies of the article being read.
pub fn dedup_sibling_article_ids(
    conn: &Connection,
    article_id: i64,
) -> AppResult<std::collections::HashSet<i64>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT member_id FROM (
             SELECT dm.merged_article_id AS member_id
             FROM dedup_merges dm
             WHERE dm.id IN (
                 SELECT id FROM dedup_merges WHERE merged_article_id = ?1
                 UNION
                 SELECT merge_id FROM dedup_merge_sources WHERE source_article_id = ?1
             )
             UNION
             SELECT dms.source_article_id AS member_id
             FROM dedup_merge_sources dms
             WHERE dms.merge_id IN (
                 SELECT id FROM dedup_merges WHERE merged_article_id = ?1
                 UNION
                 SELECT merge_id FROM dedup_merge_sources WHERE source_article_id = ?1
             )
         )
         WHERE member_id IS NOT NULL AND member_id <> ?1",
    )?;
    let ids = stmt
        .query_map(params![article_id], |r| r.get::<_, i64>(0))?
        .collect::<Result<std::collections::HashSet<_>, _>>()?;
    Ok(ids)
}

/// Hydrate search hits into the same summary shape the article list uses.
pub fn article_summaries_by_ids(conn: &Connection, ids: &[i64]) -> AppResult<Vec<ArticleSummary>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut seen = HashSet::with_capacity(ids.len());
    let unique_ids: Vec<i64> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();

    let mut by_id: HashMap<i64, ArticleSummary> = HashMap::with_capacity(unique_ids.len());
    for chunk in unique_ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT a.id, a.feed_id, f.title, f.source_type, a.title, a.author,
                    substr(a.body_text,1,{snippet_len}), a.image_url, a.url,
                    a.published_at, a.is_read, a.is_starred, a.read_later,
                    a.article_kind,
                    (SELECT COUNT(*) FROM dedup_merges dm
                     JOIN dedup_merge_sources dms ON dms.merge_id = dm.id
                     WHERE dm.merged_article_id = a.id),
                    a.duration_secs
             FROM articles a JOIN feeds f ON f.id = a.feed_id
             WHERE a.id IN ({placeholders})",
            snippet_len = PREVIEW_SNIPPET_CHARS,
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params_from_iter(chunk.iter().map(|id| Value::Integer(*id))),
            |r| {
                Ok(ArticleSummary {
                    id: r.get(0)?,
                    feed_id: r.get(1)?,
                    feed_title: r.get(2)?,
                    source_type: r.get(3)?,
                    title: r.get(4)?,
                    author: r.get(5)?,
                    snippet: r.get(6)?,
                    image_url: r.get(7)?,
                    url: r.get(8)?,
                    published_at: r.get(9)?,
                    is_read: r.get(10)?,
                    is_starred: r.get(11)?,
                    read_later: r.get(12)?,
                    article_kind: r.get(13)?,
                    merged_source_count: r.get(14)?,
                    triage: None,
                    duration_secs: r.get(15)?,
                })
            },
        )?;
        for row in rows {
            let summary = row?;
            by_id.insert(summary.id, summary);
        }
    }

    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if let Some(summary) = by_id.get(&id) {
            out.push(summary.clone());
        }
    }
    Ok(out)
}

/// Whether the v28 `articles_fts_trigram` virtual table exists on `conn`.
/// Read-only CLI handles may open pre-v28 databases without migrating.
pub(crate) fn has_trigram_fts(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'articles_fts_trigram')",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n != 0)
    .unwrap_or(false)
}

struct ExactTitleQueryPlan {
    sql: &'static str,
    params: Vec<Value>,
}

/// Extract maximal contiguous runs of CJK or ASCII alphanumeric characters of
/// length >= 3 from a CJK-containing term. Restricting trigram pre-filter runs
/// to CJK + ASCII avoids false negatives from non-ASCII case folding (SQLite's
/// `trigram` tokenizer only case-folds ASCII).
fn exact_title_trigram_runs(term: &str) -> Vec<&str> {
    let mut runs = Vec::new();
    let mut start: Option<usize> = None;
    for (idx, ch) in term.char_indices() {
        if crate::search::is_cjk_char(ch) || ch.is_ascii_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            let run = &term[s..idx];
            if run.chars().count() >= 3 {
                runs.push(run);
            }
        }
    }
    if let Some(s) = start {
        let run = &term[s..];
        if run.chars().count() >= 3 {
            runs.push(run);
        }
    }
    runs
}

fn build_exact_title_query_plan(conn: &Connection, query: &str) -> Option<ExactTitleQueryPlan> {
    let trimmed = query.trim();
    let needle = trimmed.to_lowercase();
    if needle.is_empty() {
        return None;
    }

    let terms: Vec<&str> = trimmed
        .split(|c: char| !c.is_alphanumeric() && !('\u{0300}'..='\u{036F}').contains(&c))
        .filter(|t| !t.is_empty())
        .collect();

    let non_cjk_terms: Vec<&str> = terms
        .iter()
        .copied()
        .filter(|t| {
            !crate::search::contains_cjk(t)
                && t.chars().any(|c| c.is_alphabetic() || c.is_ascii_digit())
        })
        .collect();

    if !non_cjk_terms.is_empty() {
        let match_expr = non_cjk_terms
            .iter()
            .map(|t| format!("title : \"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ");
        return Some(ExactTitleQueryPlan {
            sql: "SELECT a.id
                  FROM articles_fts fts
                  JOIN articles a ON a.id = fts.rowid
                  WHERE articles_fts MATCH ?1
                    AND unicode_lower(trim(a.title, ' ' || char(9) || char(10) || char(13))) = ?2",
            params: vec![Value::Text(match_expr), Value::Text(needle)],
        });
    }

    let trigram_runs: Vec<&str> = terms
        .iter()
        .copied()
        .filter(|t| crate::search::contains_cjk(t))
        .flat_map(exact_title_trigram_runs)
        .collect();

    if !trigram_runs.is_empty() && has_trigram_fts(conn) {
        let match_expr = trigram_runs
            .iter()
            .map(|t| format!("title : \"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ");
        return Some(ExactTitleQueryPlan {
            sql: "SELECT a.id
                  FROM articles_fts_trigram fts
                  JOIN articles a ON a.id = fts.rowid
                  WHERE articles_fts_trigram MATCH ?1
                    AND unicode_lower(trim(a.title, ' ' || char(9) || char(10) || char(13))) = ?2",
            params: vec![Value::Text(match_expr), Value::Text(needle)],
        });
    }

    Some(ExactTitleQueryPlan {
        // Same whitespace set as Rust's `str::trim` for the common cases: a
        // plain `trim()` only strips spaces, so a stored "\tCAFÉ" would never
        // match a query of "café".
        sql: "SELECT id FROM articles
              WHERE unicode_lower(trim(title, ' ' || char(9) || char(10) || char(13))) = ?1",
        params: vec![Value::Text(needle)],
    })
}

/// Candidates whose title exactly equals the query (case-insensitive), used
/// to give an exact title match a deterministic boost in RRF.
/// Articles whose title equals the query exactly. This is looked up over the
/// whole library, not just the already-ranked candidates: an exact-title match
/// must enter fusion even when neither the lexical nor the vector leg returned
/// it (e.g. the FTS query missed it or the similarity gate excluded it).
pub fn exact_title_article_ids(
    conn: &Connection,
    query: &str,
) -> AppResult<std::collections::HashSet<i64>> {
    let Some(plan) = build_exact_title_query_plan(conn, query) else {
        return Ok(std::collections::HashSet::new());
    };
    let mut stmt = conn.prepare(plan.sql)?;
    let rows = stmt
        .query_map(params_from_iter(plan.params), |r| r.get::<_, i64>(0))?
        .collect::<Result<std::collections::HashSet<_>, _>>()?;
    Ok(rows)
}

pub fn get_article(conn: &Connection, id: i64) -> AppResult<ArticleDetail> {
    let mut detail = conn.query_row(
        "SELECT a.id, a.feed_id, f.title, f.source_type, a.title, a.author, a.url,
                a.content_html, a.extracted_html, a.image_url, a.published_at,
                a.is_read, a.is_starred, a.read_later, a.ai_summary,
                a.translated_html, a.translated_lang, a.translated_title,
                a.article_kind, a.duration_secs, a.transcript_url, a.transcript_type,
                a.podcast_guide, a.podcast_deep_read, a.chapters_url, a.chapters_json
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?1",
        params![id],
        |r| {
            Ok(ArticleDetail {
                id: r.get(0)?,
                feed_id: r.get(1)?,
                feed_title: r.get(2)?,
                source_type: r.get(3)?,
                title: r.get(4)?,
                author: r.get(5)?,
                url: r.get(6)?,
                content_html: r.get(7)?,
                extracted_html: r.get(8)?,
                image_url: r.get(9)?,
                published_at: r.get(10)?,
                is_read: r.get(11)?,
                is_starred: r.get(12)?,
                read_later: r.get(13)?,
                ai_summary: r.get(14)?,
                translated_html: r.get(15)?,
                translated_lang: r.get(16)?,
                translated_title: r.get(17)?,
                translated_blocks: Vec::new(),
                enclosures: Vec::new(),
                tags: Vec::new(),
                article_kind: r.get(18)?,
                merged_sources: Vec::new(),
                triage: None,
                duration_secs: r.get(19)?,
                transcript_url: r.get(20)?,
                transcript_type: r.get(21)?,
                podcast_guide: r.get(22)?,
                podcast_deep_read: r.get(23)?,
                chapters_url: r.get(24)?,
                chapters_json: r.get(25)?,
            })
        },
    )?;
    let mut stmt =
        conn.prepare("SELECT url, mime_type, length FROM enclosures WHERE article_id = ?1")?;
    detail.enclosures = stmt
        .query_map(params![id], |r| {
            Ok(Enclosure {
                url: r.get(0)?,
                mime_type: r.get(1)?,
                length: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    detail.tags = tags_for_article(conn, id)?;
    detail.triage = article_triage_meta(conn, id)?;
    if let Some(lang) = detail.translated_lang.as_deref() {
        detail.translated_blocks = get_translation_blocks(conn, id, lang, None)?;
    }
    // AI-merged digests carry their provenance: the ordered list of original
    // articles (snapshot title/feed/url survive the original's deletion via
    // `ON DELETE SET NULL`), driving the reader's in-app citation jumps.
    if detail.article_kind == "ai_merged" {
        let mut src_stmt = conn.prepare(
            "SELECT dms.position, dms.source_article_id, dms.source_title,
                    dms.source_feed_title, dms.source_url, dms.source_published_at
             FROM dedup_merges dm
             JOIN dedup_merge_sources dms ON dms.merge_id = dm.id
             WHERE dm.merged_article_id = ?1
             ORDER BY dms.position ASC",
        )?;
        detail.merged_sources = src_stmt
            .query_map(params![id], |r| {
                Ok(MergedSourceRef {
                    position: r.get(0)?,
                    article_id: r.get(1)?,
                    title: r.get(2)?,
                    feed_title: r.get(3)?,
                    url: r.get(4)?,
                    published_at: r.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
    }
    Ok(detail)
}

/// `(title, plain_text)` for building an AI prompt. Prefers the extracted
/// full text when the user has run extraction, so a summary / answer covers
/// the whole article rather than the (often truncated) feed body.
pub fn article_preview_text(conn: &Connection, id: i64) -> AppResult<(String, String)> {
    conn.query_row(
        "SELECT title, body_text FROM articles WHERE id = ?1",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(Into::into)
}

pub fn article_text(conn: &Connection, id: i64) -> AppResult<(String, String)> {
    let (title, body, extracted): (String, String, Option<String>) = conn.query_row(
        "SELECT title, body_text, extracted_html FROM articles WHERE id = ?1",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let text = match extracted {
        Some(html) if !html.trim().is_empty() => crate::sanitize::html_to_text(&html),
        _ => body,
    };
    Ok((title, text))
}

pub fn set_read(conn: &Connection, id: i64, read: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET is_read = ?2 WHERE id = ?1",
        params![id, read],
    )?;
    Ok(())
}

/// Update `is_read` for an explicit list of article IDs inside a single
/// transaction, optionally queueing sync updates for non-AI-merged articles.
/// Returns the exact IDs whose `is_read` state actually changed.
pub fn set_articles_read_ids(
    conn: &Connection,
    ids: &[i64],
    read: bool,
    enqueue_sync: bool,
) -> AppResult<Vec<i64>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let tx = conn.unchecked_transaction()?;
    let read_int: i64 = if read { 1 } else { 0 };
    let mut changed_ids = Vec::new();
    {
        let mut sync_stmt = if enqueue_sync {
            Some(tx.prepare(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'read', ?2 FROM articles
                 WHERE id = ?1 AND is_read <> ?2 AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = excluded.value",
            )?)
        } else {
            None
        };
        let mut upd_stmt =
            tx.prepare("UPDATE articles SET is_read = ?2 WHERE id = ?1 AND is_read <> ?2")?;
        for &id in ids {
            if let Some(stmt) = sync_stmt.as_mut() {
                stmt.execute(params![id, read_int])?;
            }
            if upd_stmt.execute(params![id, read_int])? > 0 {
                changed_ids.push(id);
            }
        }
    }
    tx.commit()?;
    Ok(changed_ids)
}

/// Update `is_read` for an explicit list of article IDs inside a single
/// transaction, optionally queueing sync updates for non-AI-merged articles.
/// Returns the number of rows actually changed.
pub fn set_articles_read(
    conn: &Connection,
    ids: &[i64],
    read: bool,
    enqueue_sync: bool,
) -> AppResult<usize> {
    Ok(set_articles_read_ids(conn, ids, read, enqueue_sync)?.len())
}

pub fn set_starred(conn: &Connection, id: i64, starred: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET is_starred = ?2 WHERE id = ?1",
        params![id, starred],
    )?;
    Ok(())
}

/// Update `is_starred` for an explicit list of article IDs inside a single
/// transaction, optionally queueing sync updates for non-AI-merged articles.
/// Returns the exact IDs whose `is_starred` state actually changed.
pub fn set_articles_starred(
    conn: &Connection,
    ids: &[i64],
    starred: bool,
    enqueue_sync: bool,
) -> AppResult<Vec<i64>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let tx = conn.unchecked_transaction()?;
    let starred_int: i64 = if starred { 1 } else { 0 };
    let mut changed_ids = Vec::new();
    {
        let mut sync_stmt = if enqueue_sync {
            Some(tx.prepare(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'starred', ?2 FROM articles
                 WHERE id = ?1 AND is_starred <> ?2 AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = excluded.value",
            )?)
        } else {
            None
        };
        let mut upd_stmt =
            tx.prepare("UPDATE articles SET is_starred = ?2 WHERE id = ?1 AND is_starred <> ?2")?;
        for &id in ids {
            if let Some(stmt) = sync_stmt.as_mut() {
                stmt.execute(params![id, starred_int])?;
            }
            if upd_stmt.execute(params![id, starred_int])? > 0 {
                changed_ids.push(id);
            }
        }
    }
    tx.commit()?;
    Ok(changed_ids)
}

pub fn set_read_later(conn: &Connection, id: i64, v: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET read_later = ?2 WHERE id = ?1",
        params![id, v],
    )?;
    Ok(())
}

/// Update `read_later` for an explicit list of article IDs inside a single
/// transaction. Returns the number of rows actually changed.
pub fn set_articles_read_later(conn: &Connection, ids: &[i64], value: bool) -> AppResult<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    let val_int: i64 = if value { 1 } else { 0 };
    let mut changed = 0usize;
    {
        let mut upd_stmt =
            tx.prepare("UPDATE articles SET read_later = ?2 WHERE id = ?1 AND read_later <> ?2")?;
        for &id in ids {
            changed += upd_stmt.execute(params![id, val_int])?;
        }
    }
    tx.commit()?;
    Ok(changed)
}

/// Store the extracted full-text HTML and re-index the article's FTS body
/// with it, so search covers the whole article rather than just the short
/// summary the feed shipped.
pub fn set_extracted_html(
    conn: &Connection,
    id: i64,
    html: &str,
    image_url: Option<&str>,
) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE articles
            SET extracted_html = ?2,
                translated_html = NULL,
                translated_lang = NULL,
                translated_title = NULL,
                image_url = CASE
                    WHEN ?3 IS NOT NULL AND (image_url IS NULL OR trim(image_url) = '')
                    THEN ?3
                    ELSE image_url
                END
         WHERE id = ?1",
        params![id, html, image_url],
    )?;
    // Block translations were aligned against the previous body; keeping them
    // would interleave stale translations into the newly extracted text.
    tx.execute(
        "DELETE FROM article_translation_blocks WHERE article_id = ?1",
        params![id],
    )?;
    let title: String = tx.query_row(
        "SELECT title FROM articles WHERE id = ?1",
        params![id],
        |r| r.get(0),
    )?;
    let body = crate::sanitize::html_to_text(html);
    sync_article_fts(&tx, id, &title, &body)?;
    tx.commit()?;
    Ok(())
}

pub fn set_ai_summary(conn: &Connection, id: i64, summary: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET ai_summary = ?2 WHERE id = ?1",
        params![id, summary],
    )?;
    Ok(())
}

/// Cache the AI-generated Episode Guide (导读) Markdown on an article row.
pub fn set_podcast_guide(conn: &Connection, id: i64, guide: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET podcast_guide = ?2 WHERE id = ?1",
        params![id, guide],
    )?;
    Ok(())
}

/// Cache the AI-generated Deep Read (精读) Markdown on an article row.
pub fn set_podcast_deep_read(conn: &Connection, id: i64, deep_read: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET podcast_deep_read = ?2 WHERE id = ?1",
        params![id, deep_read],
    )?;
    Ok(())
}

/// Cache structured RSS chapters JSON on an article row.
pub fn set_article_chapters(conn: &Connection, id: i64, chapters_json: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET chapters_json = ?2 WHERE id = ?1",
        params![id, chapters_json],
    )?;
    Ok(())
}

// ─────────────────────────── podcast_downloads ───────────────────────────

fn row_to_podcast_download(r: &rusqlite::Row<'_>) -> rusqlite::Result<PodcastDownload> {
    Ok(PodcastDownload {
        article_id: r.get(0)?,
        url: r.get(1)?,
        file_path: r.get(2)?,
        mime_type: r.get(3)?,
        total_bytes: r.get(4)?,
        downloaded_bytes: r.get(5)?,
        status: r.get(6)?,
        error: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        last_accessed_at: r.get(10)?,
        completed_at: r.get(11)?,
    })
}

pub fn upsert_podcast_download(
    conn: &Connection,
    article_id: i64,
    url: &str,
    file_path: &str,
    mime_type: Option<&str>,
    total_bytes: Option<i64>,
) -> AppResult<PodcastDownload> {
    conn.execute(
        "INSERT INTO podcast_downloads
            (article_id, url, file_path, mime_type, total_bytes, downloaded_bytes, status, error, updated_at, last_accessed_at, completed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, 'downloading', NULL, datetime('now'), datetime('now'), NULL)
         ON CONFLICT(article_id) DO UPDATE SET
            url = excluded.url,
            file_path = excluded.file_path,
            mime_type = excluded.mime_type,
            total_bytes = excluded.total_bytes,
            downloaded_bytes = 0,
            status = 'downloading',
            error = NULL,
            updated_at = datetime('now'),
            last_accessed_at = datetime('now'),
            completed_at = NULL",
        params![article_id, url, file_path, mime_type, total_bytes],
    )?;
    get_podcast_download(conn, article_id)?
        .ok_or_else(|| AppError::other("podcast_downloads row missing after upsert"))
}

pub fn update_podcast_download_progress(
    conn: &Connection,
    article_id: i64,
    downloaded_bytes: i64,
    total_bytes: Option<i64>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE podcast_downloads
            SET downloaded_bytes = ?2,
                total_bytes = COALESCE(?3, total_bytes),
                updated_at = datetime('now')
          WHERE article_id = ?1",
        params![article_id, downloaded_bytes, total_bytes],
    )?;
    Ok(())
}

pub fn complete_podcast_download(
    conn: &Connection,
    article_id: i64,
    file_path: &str,
    mime_type: Option<&str>,
    total_bytes: i64,
) -> AppResult<PodcastDownload> {
    conn.execute(
        "UPDATE podcast_downloads
            SET file_path = ?2,
                mime_type = COALESCE(?3, mime_type),
                total_bytes = ?4,
                downloaded_bytes = ?4,
                status = 'completed',
                error = NULL,
                updated_at = datetime('now'),
                last_accessed_at = datetime('now'),
                completed_at = datetime('now')
          WHERE article_id = ?1",
        params![article_id, file_path, mime_type, total_bytes],
    )?;
    get_podcast_download(conn, article_id)?
        .ok_or_else(|| AppError::other("podcast_downloads row missing after complete"))
}

pub fn fail_podcast_download(
    conn: &Connection,
    article_id: i64,
    status: &str,
    error: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE podcast_downloads
            SET status = ?2,
                error = ?3,
                updated_at = datetime('now')
          WHERE article_id = ?1",
        params![article_id, status, error],
    )?;
    Ok(())
}

pub fn get_podcast_download(
    conn: &Connection,
    article_id: i64,
) -> AppResult<Option<PodcastDownload>> {
    conn.query_row(
        "SELECT article_id, url, file_path, mime_type, total_bytes, downloaded_bytes,
                status, error, created_at, updated_at, last_accessed_at, completed_at
           FROM podcast_downloads
          WHERE article_id = ?1",
        params![article_id],
        row_to_podcast_download,
    )
    .optional()
    .map_err(Into::into)
}

pub fn list_podcast_downloads(conn: &Connection) -> AppResult<Vec<PodcastDownload>> {
    let mut stmt = conn.prepare(
        "SELECT article_id, url, file_path, mime_type, total_bytes, downloaded_bytes,
                status, error, created_at, updated_at, last_accessed_at, completed_at
           FROM podcast_downloads
          ORDER BY datetime(updated_at) DESC, article_id DESC",
    )?;
    let rows = stmt
        .query_map([], row_to_podcast_download)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn delete_podcast_download(conn: &Connection, article_id: i64) -> AppResult<Option<String>> {
    let existing = get_podcast_download(conn, article_id)?;
    conn.execute(
        "DELETE FROM podcast_downloads WHERE article_id = ?1",
        params![article_id],
    )?;
    Ok(existing.map(|d| d.file_path))
}

pub fn touch_podcast_download_access(conn: &Connection, article_id: i64) -> AppResult<()> {
    conn.execute(
        "UPDATE podcast_downloads
            SET last_accessed_at = datetime('now')
          WHERE article_id = ?1",
        params![article_id],
    )?;
    Ok(())
}

pub fn total_completed_podcast_download_bytes(conn: &Connection) -> AppResult<i64> {
    let total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(COALESCE(total_bytes, downloaded_bytes)), 0)
           FROM podcast_downloads
          WHERE status = 'completed'",
        [],
        |r| r.get(0),
    )?;
    Ok(total)
}

/// Completed downloads ordered for LRU eviction: finished (read) episodes first,
/// then oldest `last_accessed_at`. Excludes `exclude_article_id` if provided.
pub fn list_evictable_podcast_downloads(
    conn: &Connection,
    exclude_article_id: Option<i64>,
) -> AppResult<Vec<PodcastDownload>> {
    let mut stmt = conn.prepare(
        "SELECT d.article_id, d.url, d.file_path, d.mime_type, d.total_bytes, d.downloaded_bytes,
                d.status, d.error, d.created_at, d.updated_at, d.last_accessed_at, d.completed_at
           FROM podcast_downloads d
           JOIN articles a ON a.id = d.article_id
          WHERE d.status = 'completed'
            AND (?1 IS NULL OR d.article_id != ?1)
          ORDER BY a.is_read DESC, datetime(d.last_accessed_at) ASC, d.article_id ASC",
    )?;
    let rows = stmt
        .query_map(params![exclude_article_id], row_to_podcast_download)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Return a cached list-preview translation for this exact target language and
/// engine, if one exists.
pub fn get_preview_translation(
    conn: &Connection,
    id: i64,
    lang: &str,
    engine: &str,
) -> AppResult<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT title, snippet
               FROM article_preview_translations
              WHERE article_id = ?1 AND lang = ?2 AND engine = ?3",
            params![id, lang, engine],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Cache a list-preview translation independently from full-body translations.
pub fn set_preview_translation(
    conn: &Connection,
    id: i64,
    title: &str,
    snippet: &str,
    lang: &str,
    engine: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO article_preview_translations(article_id, lang, engine, title, snippet)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(article_id, lang, engine) DO UPDATE SET
             title = excluded.title,
             snippet = excluded.snippet",
        params![id, lang, engine, title.trim(), snippet.trim()],
    )?;
    Ok(())
}

/// Cache an article's translated body (and title, when one was produced) for
/// the target language. `title` is `None` when the article had no title to
/// translate or the row predates title translation — the reader then keeps
/// showing the original title instead of a blank one.
pub fn set_translation(
    conn: &Connection,
    id: i64,
    html: &str,
    lang: &str,
    title: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE articles SET translated_html = ?2, translated_lang = ?3,
                              translated_title = ?4 WHERE id = ?1",
        params![id, html, lang, title],
    )?;
    Ok(())
}

/// Load cached block-keyed translations for an article and target language.
/// When `source_hash` is `Some`, only rows matching that source content hash
/// are returned (preventing stale block checkpoints from being reused after
/// full-text extraction or feed refresh alters the source body).
pub fn get_translation_blocks(
    conn: &Connection,
    article_id: i64,
    lang: &str,
    source_hash: Option<&str>,
) -> AppResult<Vec<TranslatedBlock>> {
    let mut rows = Vec::new();
    match source_hash {
        Some(hash) => {
            let mut stmt = conn.prepare(
                "SELECT block_key, translated_html
                 FROM article_translation_blocks
                 WHERE article_id = ?1 AND lang = ?2 AND source_hash = ?3
                 ORDER BY rowid ASC",
            )?;
            let mapped = stmt.query_map(params![article_id, lang, hash], |r| {
                Ok(TranslatedBlock {
                    key: r.get(0)?,
                    html: r.get(1)?,
                })
            })?;
            for item in mapped {
                rows.push(item?);
            }
        }
        None => {
            let mut stmt = conn.prepare(
                "SELECT block_key, translated_html
                 FROM article_translation_blocks
                 WHERE article_id = ?1 AND lang = ?2
                 ORDER BY rowid ASC",
            )?;
            let mapped = stmt.query_map(params![article_id, lang], |r| {
                Ok(TranslatedBlock {
                    key: r.get(0)?,
                    html: r.get(1)?,
                })
            })?;
            for item in mapped {
                rows.push(item?);
            }
        }
    }
    Ok(rows)
}

/// Checkpoint one batch of translated block pairs for `(article_id, lang)` so
/// an interrupted long-article translation can resume from finished blocks.
pub fn upsert_translation_blocks(
    conn: &Connection,
    article_id: i64,
    lang: &str,
    source_hash: &str,
    blocks: &[TranslatedBlock],
) -> AppResult<()> {
    if blocks.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO article_translation_blocks
                (article_id, lang, block_key, source_hash, translated_html, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
             ON CONFLICT(article_id, lang, block_key) DO UPDATE SET
                source_hash = excluded.source_hash,
                translated_html = excluded.translated_html,
                updated_at = datetime('now')",
        )?;
        for block in blocks {
            stmt.execute(params![
                article_id,
                lang,
                block.key,
                source_hash,
                block.html
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Drop cached block-level translations for `(article_id, lang)` (used when
/// forcing a fresh re-translation with a different engine or after legacy
/// cache upgrade).
pub fn clear_translation_blocks(conn: &Connection, article_id: i64, lang: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM article_translation_blocks WHERE article_id = ?1 AND lang = ?2",
        params![article_id, lang],
    )?;
    Ok(())
}

/// Mark every unread article matching the current sidebar selection as read and
/// return the exact list of newly modified article IDs. When `enqueue_sync` is
/// set, the read change is also queued for the sync server in the same
/// transaction (excluding `article_kind = 'ai_merged'` digests).
pub fn mark_all_read_ids(
    conn: &Connection,
    query: &ArticleQuery,
    enqueue_sync: bool,
) -> AppResult<Vec<i64>> {
    if let ArticleQuery::SavedView(_) = query {
        let tx = conn.unchecked_transaction()?;
        let (where_clauses, binds) = article_filter(&tx, query, true);
        let where_sql = where_clauses.join(" AND ");
        let ids: Vec<i64> = {
            let mut sel = tx.prepare(&format!(
                "SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE {where_sql}"
            ))?;
            let rows = sel.query_map(params_from_iter(binds.iter()), |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<i64>>>()?
        };
        if ids.is_empty() {
            tx.commit()?;
            return Ok(ids);
        }
        if enqueue_sync {
            tx.execute(
                &format!(
                    "INSERT INTO sync_queue(article_id, field, value)
                     SELECT a.id, 'read', 1 FROM articles a JOIN feeds f ON f.id = a.feed_id
                     WHERE {where_sql} AND a.article_kind <> 'ai_merged'
                     ON CONFLICT(article_id, field) DO UPDATE SET value = 1"
                ),
                params_from_iter(binds.iter()),
            )?;
        }
        tx.execute(
            &format!(
                "UPDATE articles SET is_read = 1 WHERE id IN (SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE {where_sql})"
            ),
            params_from_iter(binds.iter()),
        )?;
        tx.commit()?;
        return Ok(ids);
    }

    if let ArticleQuery::Folder(folder_id) = query {
        let tx = conn.unchecked_transaction()?;
        let cte = folder_subtree_cte_sql("?1");
        let pred = format!("feed_id IN (SELECT id FROM feeds WHERE folder_id IN ({cte}))");
        let ids: Vec<i64> = {
            let mut sel = tx.prepare(&format!(
                "SELECT id FROM articles WHERE {pred} AND is_read = 0"
            ))?;
            let rows = sel.query_map(params![folder_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<i64>>>()?
        };
        if ids.is_empty() {
            tx.commit()?;
            return Ok(ids);
        }
        if enqueue_sync {
            tx.execute(
                &format!(
                    "INSERT INTO sync_queue(article_id, field, value)
                     SELECT id, 'read', 1 FROM articles
                     WHERE {pred} AND is_read = 0 AND article_kind <> 'ai_merged'
                     ON CONFLICT(article_id, field) DO UPDATE SET value = 1"
                ),
                params![folder_id],
            )?;
        }
        tx.execute(
            &format!("UPDATE articles SET is_read = 1 WHERE {pred} AND is_read = 0"),
            params![folder_id],
        )?;
        tx.commit()?;
        return Ok(ids);
    }

    // WHERE fragment selecting the articles in the current view, plus an
    // optional bound id (feed / tag / topic). `pred` is a fixed literal.
    let (pred, id): (&str, Option<i64>) = match query {
        ArticleQuery::All | ArticleQuery::Unread => ("1", None),
        ArticleQuery::Starred => ("is_starred = 1", None),
        ArticleQuery::ReadLater => ("read_later = 1", None),
        ArticleQuery::Feed(id) => ("feed_id = ?1", Some(*id)),
        ArticleQuery::Tag(id) => (
            "id IN (SELECT article_id FROM article_tags WHERE tag_id = ?1)",
            Some(*id),
        ),
        ArticleQuery::Topic(id) => (
            "id IN (SELECT article_id FROM topic_articles WHERE topic_id = ?1)",
            Some(*id),
        ),
        ArticleQuery::AiDedup => ("article_kind = 'ai_merged'", None),
        ArticleQuery::Folder(_) | ArticleQuery::SavedView(_) => unreachable!(),
    };
    let bind: Vec<&dyn rusqlite::ToSql> = id.iter().map(|v| v as &dyn rusqlite::ToSql).collect();

    // Queue + flip together: the sync-queue rows and the is_read change must
    // commit atomically, or a mid-way failure leaves the queue claiming a
    // read state the articles never reached. Capture the exact unread IDs and
    // queue *before* flipping so the `is_read = 0` filter still matches.
    //
    // AI-merged digests (`article_kind = 'ai_merged'`) are excluded from the
    // queue: they have no URL and no remote id, so no pull can ever match
    // them and their entries would sit deferred forever. They are still
    // marked read locally by the UPDATE below.
    let tx = conn.unchecked_transaction()?;
    let ids: Vec<i64> = {
        let mut sel = tx.prepare(&format!(
            "SELECT id FROM articles WHERE {pred} AND is_read = 0"
        ))?;
        let rows = sel.query_map(bind.as_slice(), |r| r.get(0))?;
        rows.collect::<rusqlite::Result<Vec<i64>>>()?
    };
    if ids.is_empty() {
        tx.commit()?;
        return Ok(ids);
    }
    if enqueue_sync {
        tx.execute(
            &format!(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'read', 1 FROM articles
                 WHERE {pred} AND is_read = 0 AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 1"
            ),
            bind.as_slice(),
        )?;
    }
    tx.execute(
        &format!("UPDATE articles SET is_read = 1 WHERE {pred} AND is_read = 0"),
        bind.as_slice(),
    )?;
    tx.commit()?;
    Ok(ids)
}

/// Mark every article matching the current sidebar selection as read. When
/// `enqueue_sync` is set, the read change is also queued for the sync server
/// — otherwise a bulk mark-all-read never reaches FreshRSS and the next pull
/// silently reverts it.
pub fn mark_all_read(
    conn: &Connection,
    query: &ArticleQuery,
    enqueue_sync: bool,
) -> AppResult<usize> {
    Ok(mark_all_read_ids(conn, query, enqueue_sync)?.len())
}

/// Mark every unread article strictly above or below `anchor_article_id` in the
/// active view/filter/sort order as read, returning the exact list of newly
/// modified article IDs. Reuses `article_keyset_predicate` so unloaded pages
/// match the list order identically.
#[allow(clippy::too_many_arguments)]
pub fn mark_direction_read(
    conn: &Connection,
    query: &ArticleQuery,
    _unread_only: bool,
    oldest_first: bool,
    triage_filter: Option<TriageFilter>,
    anchor_article_id: i64,
    direction: MarkDirection,
    enqueue_sync: bool,
) -> AppResult<Vec<i64>> {
    let tx = conn.unchecked_transaction()?;

    // Look up the anchor article's canonical sort key directly in `articles`
    // (without requiring `is_read = 0`) so right-clicking a row that was just
    // read while `unread_only` is active still resolves its position.
    let Some(sort_key) = tx
        .query_row(
            &format!("SELECT {ARTICLE_SORT_EXPR} FROM articles a WHERE a.id = ?1"),
            params![anchor_article_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
    else {
        tx.commit()?;
        return Ok(Vec::new());
    };

    let (mut where_clauses, mut binds) = article_filter(&tx, query, true);
    if let Some(cond) = triage_condition(query, triage_filter) {
        where_clauses.push(cond.into());
    }
    let keyset_predicate = article_keyset_predicate(
        oldest_first,
        direction,
        sort_key.as_deref(),
        anchor_article_id,
        &mut binds,
    );

    let sel_sql = format!(
        "SELECT a.id
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {where_sql} AND {keyset_predicate}",
        where_sql = where_clauses.join(" AND "),
    );
    let ids: Vec<i64> = {
        let mut sel = tx.prepare(&sel_sql)?;
        let rows = sel.query_map(params_from_iter(binds), |r| r.get(0))?;
        rows.collect::<rusqlite::Result<Vec<i64>>>()?
    };
    if ids.is_empty() {
        tx.commit()?;
        return Ok(ids);
    }

    {
        let mut sync_stmt = if enqueue_sync {
            Some(tx.prepare(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'read', 1 FROM articles
                 WHERE id = ?1 AND is_read = 0 AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 1",
            )?)
        } else {
            None
        };
        let mut upd_stmt =
            tx.prepare("UPDATE articles SET is_read = 1 WHERE id = ?1 AND is_read = 0")?;
        for &id in &ids {
            if let Some(stmt) = sync_stmt.as_mut() {
                stmt.execute(params![id])?;
            }
            upd_stmt.execute(params![id])?;
        }
    }

    tx.commit()?;
    Ok(ids)
}

/// Automatically mark unread articles older than `days` as read while
/// preserving starred and read-later items. Idempotent and transactional;
/// excludes `article_kind = 'ai_merged'` rows from `sync_queue`.
pub fn auto_mark_read_older_than(
    conn: &Connection,
    days: i64,
    enqueue_sync: bool,
) -> AppResult<usize> {
    if days <= 0 {
        return Ok(0);
    }
    let cutoff = format!("-{days} days");
    const EXPIRE_WHERE: &str = "is_read = 0 AND is_starred = 0 AND read_later = 0
        AND datetime(COALESCE(published_at, fetched_at)) < datetime('now', ?1)";
    let tx = conn.unchecked_transaction()?;
    if enqueue_sync {
        tx.execute(
            &format!(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'read', 1 FROM articles
                 WHERE {EXPIRE_WHERE} AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 1"
            ),
            params![cutoff],
        )?;
    }
    let n = tx.execute(
        &format!("UPDATE articles SET is_read = 1 WHERE {EXPIRE_WHERE}"),
        params![cutoff],
    )?;
    tx.commit()?;
    Ok(n)
}

/// Whether a FreshRSS server is currently linked (a non-empty URL is stored).
pub fn is_freshrss_connected(conn: &Connection) -> bool {
    get_setting(conn, "freshrss_url")
        .ok()
        .flatten()
        .map(|u| !u.trim().is_empty())
        .unwrap_or(false)
}

// ─────────────────────────── tags ───────────────────────────

/// Palette keys cycled through as new tags are created.
const TAG_COLORS: &[&str] = &[
    "clay", "amber", "pine", "teal", "indigo", "violet", "rose", "slate",
];

/// Every tag, ordered for the sidebar, with a live article count.
pub fn list_tags(conn: &Connection) -> AppResult<Vec<Tag>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, t.color, t.position,
                (SELECT COUNT(*) FROM article_tags at WHERE at.tag_id = t.id)
         FROM tags t ORDER BY t.position, t.name COLLATE NOCASE",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Tag {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                position: r.get(3)?,
                article_count: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Create a tag, auto-assigning the next palette colour and list position.
///
/// Idempotent on name: `tags.name` is `UNIQUE`, so a plain `INSERT` of an
/// existing name would fail the constraint. Both call sites — the sidebar's
/// "new tag" prompt and the reader's create-and-attach picker — treat a name
/// the user typed, which may already exist (the picker even lists every tag
/// right above the input). Matching is case-insensitive, consistent with how
/// `list_tags` orders names, so "Rust" and "rust" resolve to one tag rather
/// than silently diverging. An existing name returns that tag's id instead of
/// erroring.
pub fn create_tag(conn: &Connection, name: &str) -> AppResult<i64> {
    // Trim before the dedup lookup and the insert: a name with surrounding
    // whitespace is a distinct string from its trimmed twin, so the
    // `COLLATE NOCASE` lookup would miss the existing tag and spawn a
    // near-duplicate. Normalise at this one chokepoint so the invariant holds
    // regardless of caller-side trimming. Mirrors `create_folder`.
    let name = name.trim();
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM tags WHERE name = ?1 COLLATE NOCASE",
            params![name],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    // Position the new tag at the end of the list. `MAX(position)+1` — not
    // `COUNT(*)` — is required: deleting a tag from the middle leaves a gap,
    // so a fresh `COUNT(*)` would collide with an existing tag's position and
    // the new tag would not sort last (only the name tiebreaker would save
    // it). The colour cycles off the same index so the palette stays varied.
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM tags",
        [],
        |r| r.get(0),
    )?;
    let color = TAG_COLORS[(next as usize) % TAG_COLORS.len()];
    conn.execute(
        "INSERT INTO tags(name, color, position) VALUES (?1, ?2, ?3)",
        params![name, color, next],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Rename a tag, rejecting a name that collides with a *different* existing
/// tag.
///
/// `tags.name` is `UNIQUE` (case-sensitively). Without this guard a rename to a
/// name that exactly matches another tag would fail the constraint and surface
/// the raw SQLite message to the user; and a rename to a *case variant* of
/// another tag ("rust" → "Rust") would succeed and create the near-duplicate
/// that `create_tag` deliberately collapses — leaving the two functions
/// inconsistent. Match case-insensitively, the same basis `create_tag` and
/// `list_tags`'s ordering use, and return a localisable `tagNameExists` code.
/// Renaming a tag to its own current name (or a case change of it) is allowed.
pub fn rename_tag(conn: &Connection, id: i64, name: &str) -> AppResult<()> {
    // Trim so the collision check and the stored value match what `create_tag`
    // would produce — otherwise a rename to a whitespace-padded variant slips
    // past the clash test and recreates the near-duplicate.
    let name = name.trim();
    let clash: Option<i64> = conn
        .query_row(
            "SELECT id FROM tags WHERE name = ?1 COLLATE NOCASE AND id != ?2",
            params![name, id],
            |r| r.get(0),
        )
        .optional()?;
    if clash.is_some() {
        return Err(AppError::code("tagNameExists"));
    }
    conn.execute("UPDATE tags SET name = ?2 WHERE id = ?1", params![id, name])?;
    Ok(())
}

pub fn set_tag_color(conn: &Connection, id: i64, color: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE tags SET color = ?2 WHERE id = ?1",
        params![id, color],
    )?;
    Ok(())
}

/// Persist a new tag ordering — `ids` listed in the desired display order.
/// The per-row updates run in one transaction so a mid-loop failure can't
/// leave the tag list in a half-reordered state.
pub fn reorder_tags(conn: &Connection, ids: &[i64]) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for (pos, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE tags SET position = ?2 WHERE id = ?1",
            params![id, pos as i64],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_tag(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM tags WHERE id = ?1", params![id])?;
    Ok(())
}

/// Attach (`on = true`) or detach a tag from one article.
pub fn set_article_tag(conn: &Connection, article_id: i64, tag_id: i64, on: bool) -> AppResult<()> {
    if on {
        conn.execute(
            "INSERT INTO article_tags(article_id, tag_id) VALUES (?1, ?2)
             ON CONFLICT DO NOTHING",
            params![article_id, tag_id],
        )?;
    } else {
        conn.execute(
            "DELETE FROM article_tags WHERE article_id = ?1 AND tag_id = ?2",
            params![article_id, tag_id],
        )?;
    }
    Ok(())
}

/// Tags attached to one article (article_count left at 0 — unused per-article).
pub fn tags_for_article(conn: &Connection, article_id: i64) -> AppResult<Vec<Tag>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, t.color, t.position
         FROM tags t JOIN article_tags at ON at.tag_id = t.id
         WHERE at.article_id = ?1 ORDER BY t.position, t.name COLLATE NOCASE",
    )?;
    let rows = stmt
        .query_map(params![article_id], |r| {
            Ok(Tag {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                position: r.get(3)?,
                article_count: 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ─────────────────────────── filter rules ───────────────────────────

fn row_to_rule(r: &rusqlite::Row) -> rusqlite::Result<Rule> {
    let field: String = r.get(4)?;
    let query: String = r.get(5)?;
    // A SQL NULL document means a pre-v24 keyword rule; a non-NULL value that
    // fails to parse means the document was corrupted (hand-edited, partial
    // write) and must NOT be resurrected from the `field`/`query` summary —
    // those columns are derived from the document, so rebuilding from them
    // would silently change what the rule matches (a corrupted "title
    // contains rust AND author eq bob" whose summary is `any / rust,bob`
    // would start skipping every Rust article again). Corrupt → inert until
    // the rule is re-saved; matching treats an empty document as no-match.
    let conditions = match r.get::<_, Option<String>>(8)? {
        None => query
            .split(',')
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .map(|term| {
                vec![RuleCondition {
                    field: field.clone(),
                    operator: "contains".to_string(),
                    value: term.to_string(),
                }]
            })
            .collect(),
        Some(doc) => serde_json::from_str(&doc).unwrap_or_else(|e| {
            log::warn!(
                "rule {}: conditions JSON is corrupt ({e}); the rule matches nothing until it is re-saved",
                r.get::<_, i64>(0).unwrap_or_default()
            );
            Vec::new()
        }),
    };
    let rewrites = parse_rewrites(r.get(9)?);
    let expires_at: Option<String> = r.get(10)?;
    let action_config = parse_action_config(r.get(11)?);
    Ok(Rule {
        id: r.get(0)?,
        name: r.get(1)?,
        enabled: r.get(2)?,
        feed_id: r.get(3)?,
        conditions,
        action: r.get(6)?,
        rewrites,
        position: r.get(7)?,
        expires_at,
        action_config,
    })
}

/// Parse a stored rewrite list (JSON `Vec<RuleRewrite>`); anything malformed
/// degrades to "no rewrites" like a corrupt conditions document.
fn parse_rewrites(json: Option<String>) -> Vec<RuleRewrite> {
    json.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Parse stored action configuration JSON; malformed values degrade to `None`.
fn parse_action_config(json: Option<String>) -> Option<RuleActionConfig> {
    json.and_then(|s| serde_json::from_str(&s).ok())
}

const RULE_COLS: &str =
    "id, name, enabled, feed_id, field, query, action, position, conditions, rewrite_rules, expires_at, action_config";

/// Flatten a When-document into the legacy `field`/`query` summary columns:
/// the first condition's field (or `any` when fields are mixed) and every
/// condition value comma-joined. Purely informational — matching only reads
/// the JSON document, and a value containing a comma is ambiguous here —
/// but it keeps `sqlite3` inspection of the `rules` table readable.
fn keyword_summary(conditions: &[Vec<RuleCondition>]) -> (String, String) {
    let flat: Vec<&RuleCondition> = conditions.iter().flatten().collect();
    let Some(first) = flat.first() else {
        return ("title".to_string(), String::new());
    };
    let field = if flat.iter().all(|c| c.field == first.field) {
        first.field.clone()
    } else {
        "any".to_string()
    };
    let query = flat
        .iter()
        .map(|c| c.value.as_str())
        .collect::<Vec<_>>()
        .join(",");
    (field, query)
}

/// Every rule, enabled or not, ordered for the settings list.
pub fn list_rules(conn: &Connection) -> AppResult<Vec<Rule>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RULE_COLS} FROM rules ORDER BY position, id"
    ))?;
    let rows = stmt
        .query_map([], row_to_rule)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Only the enabled, unexpired rules — the set evaluated against incoming
/// articles and open-time reader checks.
pub fn active_rules(conn: &Connection) -> AppResult<Vec<Rule>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RULE_COLS} FROM rules
         WHERE enabled = 1
           AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
         ORDER BY position, id"
    ))?;
    let rows = stmt
        .query_map([], row_to_rule)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn create_rule(
    conn: &Connection,
    name: &str,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
) -> AppResult<i64> {
    create_rule_with_options(
        conn, name, feed_id, conditions, action, rewrites, None, None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn create_rule_with_options(
    conn: &Connection,
    name: &str,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
    expires_at: Option<&str>,
    action_config: Option<&RuleActionConfig>,
) -> AppResult<i64> {
    // Position the new rule at the end. `MAX(position)+1` — not `COUNT(*)` —
    // is required: deleting a rule from the middle leaves a gap, so a fresh
    // `COUNT(*)` would collide with an existing rule's position and the new
    // rule would not sort last (`ORDER BY position, id` would then slot it
    // before any later-positioned rule). Rule order is semantically load-
    // bearing — `active_rules` evaluates in this order and a `skip` match
    // short-circuits — so a stale position can change which action fires.
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM rules",
        [],
        |r| r.get(0),
    )?;
    let (field, query) = keyword_summary(conditions);
    let action_config_json = action_config.and_then(|c| serde_json::to_string(c).ok());
    conn.execute(
        "INSERT INTO rules(name, feed_id, field, query, action, position, conditions, rewrite_rules, expires_at, action_config)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            name,
            feed_id,
            field,
            query,
            action,
            next,
            serde_json::to_string(conditions).unwrap_or_default(),
            serde_json::to_string(rewrites).unwrap_or_default(),
            expires_at,
            action_config_json,
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

#[allow(clippy::too_many_arguments)]
pub fn update_rule(
    conn: &Connection,
    id: i64,
    name: &str,
    enabled: bool,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
) -> AppResult<()> {
    update_rule_with_options(
        conn, id, name, enabled, feed_id, conditions, action, rewrites, None, None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn update_rule_with_options(
    conn: &Connection,
    id: i64,
    name: &str,
    enabled: bool,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
    expires_at: Option<&str>,
    action_config: Option<&RuleActionConfig>,
) -> AppResult<()> {
    let (field, query) = keyword_summary(conditions);
    let action_config_json = action_config.and_then(|c| serde_json::to_string(c).ok());
    conn.execute(
        "UPDATE rules SET name = ?2, enabled = ?3, feed_id = ?4,
                          field = ?5, query = ?6, action = ?7,
                          conditions = ?8, rewrite_rules = ?9,
                          expires_at = ?10, action_config = ?11
         WHERE id = ?1",
        params![
            id,
            name,
            enabled,
            feed_id,
            field,
            query,
            action,
            serde_json::to_string(conditions).unwrap_or_default(),
            serde_json::to_string(rewrites).unwrap_or_default(),
            expires_at,
            action_config_json,
        ],
    )?;
    Ok(())
}

pub fn delete_rule(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM rules WHERE id = ?1", params![id])?;
    Ok(())
}

/// Build the `WHERE` fragment (and its bind values) that selects the articles
/// a rule's When-document matches, optionally scoped to one feed. Columns are
/// *unaliased* so the fragment slots straight into a bare `SELECT … FROM
/// articles`, `UPDATE articles` or `DELETE FROM articles`. Returns `None` when
/// the document holds no usable group (a no-op rule), so callers can
/// short-circuit.
///
/// `preview_rule` (count + samples) and `apply_rule_to_existing` (act) share
/// this builder so the number the preview shows is exactly the set the apply
/// touches. Semantics mirror `condition_matches` line for line: `unicode_lower`
/// (not SQLite's ASCII-only `LOWER`) reproduces the Unicode-aware
/// `to_lowercase()` the ingestion matcher folds with — otherwise a needle like
/// `café` would be counted here but its `CAFÉ` articles missed, diverging the
/// preview/apply from live ingestion; `regexp(?, col)` shares the memoised
/// compiler, and negations AND their NOT-tests across all of a field's
/// columns exactly as the matcher quantifies over all sources.
fn rule_match_where(
    conditions: &[Vec<RuleCondition>],
    feed_id: Option<i64>,
) -> Option<(String, Vec<Value>)> {
    let mut binds: Vec<Value> = Vec::new();
    let groups: Vec<String> = conditions
        .iter()
        .filter(|g| !g.is_empty())
        .map(|group| {
            let parts: Vec<String> = group
                .iter()
                .map(|c| condition_where(c, &mut binds))
                .collect();
            format!("({})", parts.join(" AND "))
        })
        .collect();
    if groups.is_empty() {
        return None;
    }
    let mut where_sql = format!("({})", groups.join(" OR "));
    if let Some(fid) = feed_id {
        where_sql.push_str(" AND feed_id = ?");
        binds.push(Value::Integer(fid));
    }
    Some((where_sql, binds))
}

/// The SQL for one condition, pushing its bind values onto `binds`. Unknown
/// fields/operators and empty needles produce a literal `0` — the SQL twin of
/// `condition_matches` returning false, keeping hand-edited rows inert on both
/// sides. Within one condition the field's columns combine by the operator's
/// quantifier: positive operators (`contains`, `eq`, `regex`) OR across them
/// ("some column matches"), negations (`not_contains`, `not_eq`) AND across
/// them ("no column matches").
fn condition_where(c: &RuleCondition, binds: &mut Vec<Value>) -> String {
    if c.value.trim().is_empty() {
        return "0".to_string();
    }
    let cols: &[&str] = match c.field.as_str() {
        "title" => &["title"],
        "author" => &["author"],
        "content" => &["body_text"],
        "url" => &["url"],
        "any" => &["title", "author", "body_text"],
        _ => return "0".to_string(),
    };
    let mut parts: Vec<String> = Vec::new();
    match c.operator.as_str() {
        "contains" | "not_contains" => {
            // SQLite may truncate a LIKE pattern at an embedded NUL, which
            // would silently widen the match; keep such needles inert here
            // exactly as `condition_matches` does (eq / not_eq / regex don't
            // use LIKE and are unaffected).
            if c.value.contains('\0') {
                return "0".to_string();
            }
            let escaped = c.value.to_lowercase();
            let escaped = escaped
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            for col in cols {
                binds.push(Value::Text(format!("%{escaped}%")));
                let neg = if c.operator == "not_contains" {
                    "NOT "
                } else {
                    ""
                };
                parts.push(format!(
                    "unicode_lower(COALESCE({col},'')) {neg}LIKE ? ESCAPE '\\'"
                ));
            }
        }
        "eq" | "not_eq" => {
            for col in cols {
                binds.push(Value::Text(c.value.to_lowercase()));
                let neg = if c.operator == "not_eq" { "!=" } else { "=" };
                parts.push(format!("unicode_lower(COALESCE({col},'')) {neg} ?"));
            }
        }
        "regex" => {
            for col in cols {
                binds.push(Value::Text(c.value.clone()));
                parts.push(format!("regexp(?, COALESCE({col},''))"));
            }
        }
        _ => return "0".to_string(),
    }
    let joiner = if c.operator.starts_with("not_") {
        " AND "
    } else {
        " OR "
    };
    if parts.len() == 1 {
        parts.pop().unwrap()
    } else {
        format!("({})", parts.join(joiner))
    }
}

/// Preview how a draft rule would behave: the number of *already-stored*
/// articles its When-document matches, plus a handful of recent sample titles.
/// Lets the user sanity-check a rule before saving it.
pub fn preview_rule(
    conn: &Connection,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
) -> AppResult<(i64, Vec<String>)> {
    let Some((where_sql, binds)) = rule_match_where(conditions, feed_id) else {
        return Ok((0, Vec::new()));
    };
    let count: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM articles WHERE {where_sql}"),
        params_from_iter(binds.iter().cloned()),
        |r| r.get(0),
    )?;
    let mut stmt = conn.prepare(&format!(
        "SELECT title FROM articles WHERE {where_sql}
         ORDER BY datetime(COALESCE(published_at, fetched_at)) DESC, id DESC
         LIMIT 5"
    ))?;
    let samples = stmt
        .query_map(params_from_iter(binds), |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((count, samples))
}

/// The open-time rule actions (`translate` / `summarize` / `fulltext` /
/// `open_original`) the reader should honour for one article: the union over
/// every *enabled* rule whose When-document matches the stored row, in rule
/// order. This is the read-side twin of [`article_precheck`] — open-time
/// actions never touch ingestion (they would either cost network / LLM calls
/// for every landed article or make no sense at all), so they are resolved
/// here, the moment a matching article is opened. Evaluating the live rules
/// against the row — through the same [`rule_match_where`] builder the
/// preview and the backfill use — means editing a rule takes effect for every
/// matching article, old or new, with no backfill and no per-article state.
///
/// Like the preview and the backfill, matching runs against the *stored* row,
/// i.e. the text after any `rewrite` rules have applied at ingestion — the
/// stored twin of ingestion's match-the-original-text guarantee. A rewrite
/// that added or removed a later rule's needle therefore shifts what the
/// open-time rule sees, exactly as it already shifts what the preview shows.
pub fn rule_actions_for_article(conn: &Connection, article_id: i64) -> AppResult<Vec<String>> {
    let mut actions: Vec<String> = Vec::new();
    for rule in active_rules(conn)? {
        if !RULE_OPEN_ACTIONS.contains(&rule.action.as_str()) {
            // Ingestion-time action: by the time a row exists it has already
            // acted (or dropped the row), so there is nothing to re-derive.
            continue;
        }
        let Some((where_sql, binds)) = rule_match_where(&rule.conditions, rule.feed_id) else {
            continue;
        };
        let hits: bool = conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM articles WHERE ({where_sql}) AND id = ?)"),
            params_from_iter(binds.iter().cloned().chain([Value::Integer(article_id)])),
            |r| r.get(0),
        )?;
        if hits && !actions.contains(&rule.action) {
            actions.push(rule.action);
        }
    }
    Ok(actions)
}

/// Mark matching *unread* articles as read (never deleting them) and return
/// the exact article IDs that transitioned from unread to read so callers can
/// offer a lossless Undo that leaves previously-read articles untouched.
pub fn mark_rule_matches_read(
    conn: &Connection,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    enqueue_sync: bool,
) -> AppResult<Vec<i64>> {
    let Some((where_sql, binds)) = rule_match_where(conditions, feed_id) else {
        return Ok(Vec::new());
    };
    let tx = conn.unchecked_transaction()?;
    let ids = {
        let mut stmt = tx.prepare(&format!(
            "SELECT id FROM articles WHERE ({where_sql}) AND is_read = 0"
        ))?;
        let rows = stmt
            .query_map(params_from_iter(binds.iter().cloned()), |r| {
                r.get::<_, i64>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if ids.is_empty() {
        tx.commit()?;
        return Ok(ids);
    }
    if enqueue_sync {
        tx.execute(
            &format!(
                "INSERT INTO sync_queue(article_id, field, value)
                 SELECT id, 'read', 1 FROM articles
                 WHERE ({where_sql}) AND is_read = 0 AND article_kind <> 'ai_merged'
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 1"
            ),
            params_from_iter(binds.iter().cloned()),
        )?;
    }
    tx.execute(
        &format!("UPDATE articles SET is_read = 1 WHERE ({where_sql}) AND is_read = 0"),
        params_from_iter(binds),
    )?;
    tx.commit()?;
    Ok(ids)
}

/// Apply a saved rule's action to the articles already in the store that it
/// matches — the one-time backfill run when a rule is created or edited so it
/// affects the existing backlog, not only articles fetched afterwards. Returns
/// the number of articles acted on.
///
/// `skip` *deletes* its matches — the stored-article equivalent of dropping the
/// article at ingestion. FK `ON DELETE CASCADE` (enclosures, highlights, tags)
/// and the `articles_fts_ad` trigger keep dependent rows and the FTS index in
/// sync, the same path retention cleanup relies on. `read` / `star` set the
/// matching flag and skip rows that already carry it, so the returned count is
/// the number of rows actually changed — and so does `rewrite`, whose
/// changed-row set is tracked explicitly (`INSTR` containment, the same
/// literal containment `REPLACE()` applies). `rewrite` replaces literal from→to
/// pairs in the matched articles' text (title / summary / HTML body / plain
/// body), the stored twin of [`apply_rewrites`] at ingestion; no UPDATE
/// trigger keeps `articles_fts` fresh, so the matched rows' FTS entries are
/// rebuilt from the updated columns afterwards. The open-time actions
/// (`translate` / `summarize` / `fulltext` / `open_original`) fall to the
/// catch-all and backfill nothing: they are reader behaviours resolved at
/// open time ([`rule_actions_for_article`]), which by design covers the
/// existing backlog the moment the rules change.
pub fn apply_rule_to_existing(
    conn: &Connection,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
) -> AppResult<usize> {
    apply_rule_to_existing_with_config(conn, feed_id, conditions, action, rewrites, None)
}

pub fn apply_rule_to_existing_with_config(
    conn: &Connection,
    feed_id: Option<i64>,
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
    action_config: Option<&RuleActionConfig>,
) -> AppResult<usize> {
    let Some((where_sql, binds)) = rule_match_where(conditions, feed_id) else {
        return Ok(0);
    };
    match action {
        "skip" => {
            let sql = format!("DELETE FROM articles WHERE {where_sql}");
            Ok(conn.execute(&sql, params_from_iter(binds))?)
        }
        "read" | "star" => {
            let flag = if action == "read" {
                "is_read"
            } else {
                "is_starred"
            };
            let sql = format!("UPDATE articles SET {flag} = 1 WHERE ({where_sql}) AND {flag} = 0");
            Ok(conn.execute(&sql, params_from_iter(binds))?)
        }
        "tag" => {
            let Some(tag_name) = action_config
                .and_then(|c| c.tag_name.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Ok(0);
            };
            let tx = conn.unchecked_transaction()?;
            let tag_id = create_tag(&tx, tag_name)?;
            let sql = format!(
                "INSERT INTO article_tags(article_id, tag_id)
                 SELECT id, ? FROM articles WHERE {where_sql}
                 ON CONFLICT DO NOTHING"
            );
            let mut all_binds = Vec::with_capacity(binds.len() + 1);
            all_binds.push(Value::Integer(tag_id));
            all_binds.extend(binds);
            let n = tx.execute(&sql, params_from_iter(all_binds))?;
            tx.commit()?;
            Ok(n)
        }
        "rewrite" => {
            // Snapshot the matching ids first: the UPDATE statements below
            // re-evaluate their WHERE per statement, and an earlier rewrite
            // pair could add or remove a later pair's needle from a row —
            // each pair must act on exactly the set the rule matched (the
            // stored twin of ingestion, which matches once and then applies
            // every rewrite). Temp tables hold the snapshot and the subset
            // actually changed; everything commits or rolls back together.
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(
                "CREATE TEMP TABLE rule_hits (id INTEGER PRIMARY KEY);
                 CREATE TEMP TABLE rule_changed (id INTEGER PRIMARY KEY);
                 CREATE TEMP TABLE rule_html_changed (id INTEGER PRIMARY KEY);",
            )?;
            tx.execute(
                &format!("INSERT INTO rule_hits(id) SELECT id FROM articles WHERE {where_sql}"),
                params_from_iter(binds.iter().cloned()),
            )?;
            // The literal-containment predicate for one rewrite needle,
            // evaluated against an `articles` row bound to the alias `a`.
            let needle_hit = "INSTR(a.title, ?1) > 0 \
                        OR INSTR(COALESCE(a.summary, ''), ?1) > 0 \
                        OR INSTR(COALESCE(a.content_html, ''), ?1) > 0 \
                        OR INSTR(COALESCE(a.body_text, ''), ?1) > 0";
            for rw in rewrites {
                if rw.from.is_empty() {
                    continue;
                }
                if rw.from == rw.to {
                    // A no-op pair: skipping it keeps the backfill in
                    // lockstep with the ingestion path and keeps a
                    // needle-hit on a from==to pair from counting a row as
                    // changed or invalidating its caches.
                    continue;
                }
                // Record which rows this pair will actually change — `INSTR`
                // is the same literal, case-sensitive containment `REPLACE()`
                // applies — so derived caches are only rebuilt where the
                // original text really changed and the returned count means
                // "rows changed", like the read / star branches.
                tx.execute(
                    // Explicitly joined/qualified: bare column names would
                    // resolve against `rule_hits`, which holds only ids.
                    &format!(
                        "INSERT OR IGNORE INTO rule_changed(id)
                         SELECT h.id FROM rule_hits h
                         JOIN articles a ON a.id = h.id
                         WHERE {needle_hit}"
                    ),
                    params![rw.from],
                )?;
                // Snapshot the pre-rewrite `body_text` once before mutating it so
                // future parser downgrade refreshes still evaluate content-based
                // rules against the un-rewritten source text.
                tx.execute(
                    "UPDATE articles
                        SET raw_body_text = body_text
                      WHERE id IN (SELECT id FROM rule_hits)
                        AND raw_body_text IS NULL
                        AND INSTR(body_text, ?1) > 0",
                    params![rw.from],
                )?;
                // Literal replacement on the same four text fields
                // `apply_rewrites` touches at ingestion. SQLite's `REPLACE()`
                // is byte-literal and case-sensitive — never a regex — which
                // is exactly why rewrite pairs are literal by design.
                // `REPLACE(NULL, …)` yields NULL, so nullable text columns
                // keep their NULL when the row is untouched by the needle —
                // the stored twin of `apply_rewrites`, where `None` stays
                // `None`. The containment guard keeps untouched rows from
                // being updated at all — an UPDATE that lists title /
                // body_text fires the v17 preview-translation trigger for
                // every row it touches, changed or not.
                tx.execute(
                    "INSERT OR IGNORE INTO rule_html_changed(id)
                     SELECT h.id FROM rule_hits h
                     JOIN articles a ON a.id = h.id
                     WHERE INSTR(COALESCE(a.content_html, ''), ?1) > 0",
                    params![rw.from],
                )?;
                tx.execute(
                    &format!(
                        "UPDATE articles SET
                            title        = REPLACE(title, ?1, ?2),
                            summary      = REPLACE(summary, ?1, ?2),
                            content_html = REPLACE(content_html, ?1, ?2),
                            body_text    = REPLACE(body_text, ?1, ?2)
                         WHERE id IN (SELECT id FROM rule_hits)
                           AND id IN (SELECT a.id FROM rule_hits h
                                      JOIN articles a ON a.id = h.id
                                      WHERE {needle_hit})"
                    ),
                    params![rw.from, rw.to],
                )?;
            }
            // Re-sanitize every row whose `content_html` was mutated by the
            // SQLite `REPLACE()` pass above so literal rewrites cannot expose
            // disallowed URL schemes or inject disallowed HTML elements.
            struct RewrittenHtmlRow {
                id: i64,
                html: String,
                url: Option<String>,
                source_type: Option<String>,
                article_kind: String,
            }
            let html_rows: Vec<RewrittenHtmlRow> = {
                let mut stmt = tx.prepare(
                    "SELECT a.id, a.content_html, a.url, f.source_type, a.article_kind
                     FROM rule_html_changed c
                     JOIN articles a ON a.id = c.id
                     LEFT JOIN feeds f ON f.id = a.feed_id
                     WHERE a.content_html IS NOT NULL",
                )?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok(RewrittenHtmlRow {
                            id: r.get(0)?,
                            html: r.get(1)?,
                            url: r.get(2)?,
                            source_type: r.get(3)?,
                            article_kind: r.get(4)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            if !html_rows.is_empty() {
                let mut update_html =
                    tx.prepare("UPDATE articles SET content_html = ?2 WHERE id = ?1")?;
                for row in html_rows {
                    let policy = rewrite_sanitize_policy(
                        row.source_type.as_deref(),
                        Some(row.article_kind.as_str()),
                    );
                    let sanitized = sanitize_rewritten_html(&row.html, row.url.as_deref(), policy);
                    if sanitized != row.html {
                        update_html.execute(params![row.id, sanitized])?;
                    }
                }
            }
            // No UPDATE trigger maintains articles_fts, so the changed rows'
            // entries need rebuilding — but the body column only where the
            // indexed body *is* the feed text: rows with `extracted_html`
            // were indexed from the extracted full text (`set_extracted_html`
            // writes `html_to_text(extracted_html)`), which rewrites never
            // touch, so their indexed body must survive the title rewrite.
            tx.execute(
                "UPDATE articles_fts SET
                    title = (SELECT title     FROM articles WHERE id = articles_fts.rowid),
                    body  = (SELECT body_text FROM articles WHERE id = articles_fts.rowid)
                 WHERE rowid IN (SELECT id FROM rule_changed)
                   AND rowid IN (SELECT id FROM articles WHERE extracted_html IS NULL)",
                [],
            )?;
            tx.execute(
                "UPDATE articles_fts SET
                    title = (SELECT title FROM articles WHERE id = articles_fts.rowid)
                 WHERE rowid IN (SELECT id FROM rule_changed)
                   AND rowid IN (SELECT id FROM articles WHERE extracted_html IS NOT NULL)",
                [],
            )?;
            // The CJK trigram twin follows the same rules: rewrite the body
            // only for rows indexed from feed text, otherwise refresh the
            // title alone.
            tx.execute(
                "UPDATE articles_fts_trigram SET
                    title = (SELECT title     FROM articles WHERE id = articles_fts_trigram.rowid),
                    body  = (SELECT body_text FROM articles WHERE id = articles_fts_trigram.rowid)
                 WHERE rowid IN (SELECT id FROM rule_changed)
                   AND rowid IN (SELECT id FROM articles WHERE extracted_html IS NULL)",
                [],
            )?;
            tx.execute(
                "UPDATE articles_fts_trigram SET
                    title = (SELECT title FROM articles WHERE id = articles_fts_trigram.rowid)
                 WHERE rowid IN (SELECT id FROM rule_changed)
                   AND rowid IN (SELECT id FROM articles WHERE extracted_html IS NOT NULL)",
                [],
            )?;
            tx.execute(
                "UPDATE article_embeddings
                    SET is_stale = 1
                  WHERE article_id IN (SELECT id FROM rule_changed)
                    AND is_stale = 0",
                [],
            )?;
            // The cached translation and AI summary are derivatives of the
            // original text: drop them so the reader never shows a rewritten
            // original beside a pre-rewrite rendering. (The v17
            // `article_preview_translations_au` trigger already cleared the
            // list-preview cache when title / body_text were updated above.)
            tx.execute(
                "UPDATE articles SET
                    translated_html = NULL, translated_lang = NULL,
                    translated_title = NULL, ai_summary = NULL
                 WHERE id IN (SELECT id FROM rule_changed)",
                [],
            )?;
            let changed: i64 =
                tx.query_row("SELECT COUNT(*) FROM rule_changed", [], |r| r.get(0))?;
            // The rewritten text is the evidence topic matching was built on:
            // a row that entered a lane by its old title must leave it. Collect
            // the ids while the temp table lives; the matcher runs after the
            // commit (it opens its own savepoint, and a matcher failure must
            // not roll back the rewrite).
            let rewritten: Vec<i64> = {
                let mut stmt = tx.prepare("SELECT id FROM rule_changed")?;
                let ids = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };
            tx.execute_batch(
                "DROP TABLE rule_html_changed; DROP TABLE rule_changed; DROP TABLE rule_hits;",
            )?;
            tx.commit()?;
            for id in rewritten {
                let _ = crate::topics::match_single_article_all_topics(conn, id);
                let _ = crate::triage::recompute_article_triage_score(conn, id);
            }
            Ok(changed as usize)
        }
        _ => Ok(0),
    }
}

/// (total unread, starred, read-later, ai-merged, highlights) counts for the sidebar smart folders.
pub fn smart_counts(conn: &Connection) -> AppResult<(i64, i64, i64, i64, i64)> {
    Ok(conn.query_row(
        "SELECT
            (SELECT COUNT(*) FROM articles WHERE is_read = 0),
            (SELECT COUNT(*) FROM articles WHERE is_starred = 1),
            (SELECT COUNT(*) FROM articles WHERE read_later = 1),
            (SELECT COUNT(*) FROM articles WHERE article_kind = 'ai_merged'),
            (SELECT COUNT(*) FROM highlights)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?)
}

// ─────────────────────────── highlights ───────────────────────────

const HIGHLIGHT_COLS: &str =
    "id, article_id, quote, prefix, suffix, text_offset, color, note, created_at, \
     stability, difficulty, reps, lapses, state, last_reviewed_at, due_at, review_suspended";

const HIGHLIGHT_WITH_ARTICLE_SELECT: &str =
    "SELECT h.id, h.article_id, h.quote, h.prefix, h.suffix, h.text_offset,
            h.color, h.note, h.created_at,
            h.stability, h.difficulty, h.reps, h.lapses, h.state,
            h.last_reviewed_at, h.due_at, h.review_suspended,
            COALESCE(a.title, ''), a.url, COALESCE(a.feed_id, 0),
            COALESCE(f.title, ''), a.published_at
     FROM highlights h
     LEFT JOIN articles a ON a.id = h.article_id
     LEFT JOIN feeds f ON f.id = a.feed_id";

fn row_to_highlight(r: &rusqlite::Row) -> rusqlite::Result<Highlight> {
    let suspended: i64 = r.get(16)?;
    Ok(Highlight {
        id: r.get(0)?,
        article_id: r.get(1)?,
        quote: r.get(2)?,
        prefix: r.get(3)?,
        suffix: r.get(4)?,
        text_offset: r.get(5)?,
        color: r.get(6)?,
        note: r.get(7)?,
        created_at: r.get(8)?,
        stability: r.get(9)?,
        difficulty: r.get(10)?,
        reps: Some(r.get(11)?),
        lapses: Some(r.get(12)?),
        state: Some(r.get(13)?),
        last_reviewed_at: r.get(14)?,
        due_at: r.get(15)?,
        review_suspended: Some(suspended != 0),
    })
}

/// The fields needed to create a highlight — everything in [`Highlight`]
/// except the database-assigned `id` and `created_at`. Grouping the anchor
/// fields (which are all `&str` and otherwise trivially swappable) into one
/// named value keeps `insert_highlight` calls unambiguous.
pub struct NewHighlight<'a> {
    pub article_id: i64,
    pub quote: &'a str,
    pub prefix: &'a str,
    pub suffix: &'a str,
    pub text_offset: i64,
    pub color: &'a str,
    pub note: &'a str,
}

/// Insert a highlight and return its new id.
pub fn insert_highlight(conn: &Connection, h: &NewHighlight) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO highlights(article_id, quote, prefix, suffix, text_offset, color, note)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            h.article_id,
            h.quote,
            h.prefix,
            h.suffix,
            h.text_offset,
            h.color,
            h.note
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// All highlights for one article, oldest first (their reading order).
pub fn list_highlights(conn: &Connection, article_id: i64) -> AppResult<Vec<Highlight>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {HIGHLIGHT_COLS} FROM highlights
         WHERE article_id = ?1 ORDER BY text_offset, id"
    ))?;
    let rows = stmt
        .query_map(params![article_id], row_to_highlight)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Every highlight across all articles joined with article & feed metadata —
/// used by the Highlights browser so it loads in one query.
pub fn list_all_highlights(conn: &Connection) -> AppResult<Vec<HighlightWithArticle>> {
    list_all_highlights_page(conn, -1, 0)
}

/// A bounded page of [`list_all_highlights`]. The LAN web endpoint uses
/// `limit`/`offset` so a huge highlight library cannot serialize the whole
/// table into one multi-MB JSON response on a phone.
pub fn list_all_highlights_page(
    conn: &Connection,
    limit: i64,
    offset: i64,
) -> AppResult<Vec<HighlightWithArticle>> {
    let mut stmt = conn.prepare(&format!(
        "{HIGHLIGHT_WITH_ARTICLE_SELECT}
         ORDER BY h.created_at DESC, h.id DESC
         LIMIT ?1 OFFSET ?2"
    ))?;
    let rows = stmt
        .query_map(params![limit, offset], highlight_with_article_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn highlight_with_article_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HighlightWithArticle> {
    Ok(HighlightWithArticle {
        highlight: row_to_highlight(r)?,
        article_title: r.get(17)?,
        article_url: r.get(18)?,
        feed_id: r.get(19)?,
        feed_title: r.get(20)?,
        published_at: r.get(21)?,
    })
}

/// A page of [`list_all_highlights`] strictly older than a `(created_at, id)`
/// cursor. Cursor pagination keeps working when rows are deleted between
/// requests: the cursor points at the last returned row instead of a mutable
/// OFFSET that would shift and skip rows.
pub fn list_all_highlights_cursor(
    conn: &Connection,
    limit: i64,
    before: Option<(&str, i64)>,
) -> AppResult<Vec<HighlightWithArticle>> {
    let mut out = Vec::new();
    match before {
        Some((created_at, id)) => {
            let mut stmt = conn.prepare(&format!(
                "{HIGHLIGHT_WITH_ARTICLE_SELECT} WHERE (h.created_at, h.id) < (?1, ?2)
                 ORDER BY h.created_at DESC, h.id DESC LIMIT ?3"
            ))?;
            let rows =
                stmt.query_map(params![created_at, id, limit], highlight_with_article_row)?;
            for row in rows {
                out.push(row?);
            }
        }
        None => {
            let mut stmt = conn.prepare(&format!(
                "{HIGHLIGHT_WITH_ARTICLE_SELECT} ORDER BY h.created_at DESC, h.id DESC LIMIT ?1"
            ))?;
            let rows = stmt.query_map(params![limit], highlight_with_article_row)?;
            for row in rows {
                out.push(row?);
            }
        }
    }
    Ok(out)
}

/// True when an article with this id exists (used by the LAN API to return a
/// 404 for missing articles instead of an empty success payload).
pub fn article_exists(conn: &Connection, id: i64) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM articles WHERE id = ?1)",
        params![id],
        |r| r.get::<_, i64>(0),
    )? != 0)
}

/// Replace a highlight's note text (an empty string clears it).
pub fn update_highlight_note(conn: &Connection, id: i64, note: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE highlights SET note = ?2 WHERE id = ?1",
        params![id, note],
    )?;
    Ok(())
}

/// Change a highlight's colour (a palette key).
pub fn set_highlight_color(conn: &Connection, id: i64, color: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE highlights SET color = ?2 WHERE id = ?1",
        params![id, color],
    )?;
    Ok(())
}

pub fn delete_highlight(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM highlights WHERE id = ?1", params![id])?;
    Ok(())
}

/// Fetch a single highlight by id.
pub fn get_highlight(conn: &Connection, id: i64) -> AppResult<Highlight> {
    conn.query_row(
        &format!("SELECT {HIGHLIGHT_COLS} FROM highlights WHERE id = ?1"),
        params![id],
        row_to_highlight,
    )
    .optional()?
    .ok_or_else(|| AppError::other(format!("highlight {id} not found")))
}

/// Non-suspended highlights currently due for FSRS review at `now_rfc3339`.
/// Scheduled due highlights come first (oldest due first), followed by new
/// unreviewed highlights (`due_at IS NULL`).
pub fn list_due_highlights(
    conn: &Connection,
    now_rfc3339: &str,
    limit: i64,
) -> AppResult<Vec<HighlightWithArticle>> {
    let mut stmt = conn.prepare(&format!(
        "{HIGHLIGHT_WITH_ARTICLE_SELECT}
         WHERE h.review_suspended = 0
           AND (h.due_at IS NULL OR datetime(h.due_at) <= datetime(?1))
         ORDER BY CASE WHEN h.due_at IS NULL THEN 1 ELSE 0 END,
                  datetime(h.due_at) ASC,
                  datetime(h.created_at) ASC,
                  h.id ASC
         LIMIT ?2"
    ))?;
    let rows = stmt
        .query_map(params![now_rfc3339, limit], highlight_with_article_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Atomically apply an FSRS review rating to a highlight and persist the new
/// stability, difficulty, reps, lapses, state, `last_reviewed_at`, and `due_at`.
pub fn review_highlight(
    conn: &Connection,
    id: i64,
    rating: crate::fsrs::Rating,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<Highlight> {
    conn.execute_batch("SAVEPOINT fsrs_review;")?;
    let res = (|| -> AppResult<Highlight> {
        let current = get_highlight(conn, id)?;
        let last_reviewed_at = current
            .last_reviewed_at
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&chrono::Utc));
        let fsrs_state = crate::fsrs::FsrsState {
            stability: current.stability,
            difficulty: current.difficulty,
            reps: current.reps.unwrap_or(0),
            lapses: current.lapses.unwrap_or(0),
            state: crate::fsrs::CardState::from_db(current.state.as_deref()),
            last_reviewed_at,
        };
        let outcome = crate::fsrs::schedule(&fsrs_state, rating, now);
        let reviewed_iso = outcome.last_reviewed_at.to_rfc3339();
        let due_iso = outcome.due_at.to_rfc3339();
        conn.execute(
            "UPDATE highlights
             SET stability = ?2,
                 difficulty = ?3,
                 reps = ?4,
                 lapses = ?5,
                 state = ?6,
                 last_reviewed_at = ?7,
                 due_at = ?8
             WHERE id = ?1",
            params![
                id,
                outcome.stability,
                outcome.difficulty,
                outcome.reps,
                outcome.lapses,
                outcome.state.as_str(),
                reviewed_iso,
                due_iso,
            ],
        )?;
        get_highlight(conn, id)
    })();
    match res {
        Ok(updated) => {
            conn.execute_batch("RELEASE SAVEPOINT fsrs_review;")?;
            Ok(updated)
        }
        Err(e) => {
            let _ = conn
                .execute_batch("ROLLBACK TO SAVEPOINT fsrs_review; RELEASE SAVEPOINT fsrs_review;");
            Err(e)
        }
    }
}

/// Snapshot of a highlight's FSRS fields prior to a review, used to atomically
/// undo a rating.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightReviewSnapshot {
    pub stability: Option<f64>,
    pub difficulty: Option<f64>,
    pub reps: Option<i64>,
    pub lapses: Option<i64>,
    pub state: Option<String>,
    pub last_reviewed_at: Option<String>,
    pub due_at: Option<String>,
}

fn highlight_to_fsrs_state(current: &Highlight) -> crate::fsrs::FsrsState {
    let last_reviewed_at = current
        .last_reviewed_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&chrono::Utc));
    crate::fsrs::FsrsState {
        stability: current.stability,
        difficulty: current.difficulty,
        reps: current.reps.unwrap_or(0),
        lapses: current.lapses.unwrap_or(0),
        state: crate::fsrs::CardState::from_db(current.state.as_deref()),
        last_reviewed_at,
    }
}

/// Preview the scheduled FSRS intervals for all four ratings on a highlight.
pub fn preview_highlight_review(
    conn: &Connection,
    id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<crate::fsrs::ReviewIntervalPreview> {
    let current = get_highlight(conn, id)?;
    let fsrs_state = highlight_to_fsrs_state(&current);
    Ok(crate::fsrs::preview_intervals(&fsrs_state, now))
}

/// Atomically restore a highlight's FSRS fields from a pre-review snapshot.
pub fn restore_highlight_review(
    conn: &Connection,
    id: i64,
    snapshot: &HighlightReviewSnapshot,
) -> AppResult<Highlight> {
    conn.execute_batch("SAVEPOINT fsrs_restore;")?;
    let res = (|| -> AppResult<Highlight> {
        let state_str = match snapshot.state.as_deref() {
            Some("new" | "learning" | "review" | "relearning") => snapshot.state.as_deref(),
            Some(_) => Some("new"),
            None => None,
        };
        conn.execute(
            "UPDATE highlights
             SET stability = ?2,
                 difficulty = ?3,
                 reps = ?4,
                 lapses = ?5,
                 state = ?6,
                 last_reviewed_at = ?7,
                 due_at = ?8
             WHERE id = ?1",
            params![
                id,
                snapshot.stability,
                snapshot.difficulty,
                snapshot.reps.unwrap_or(0),
                snapshot.lapses.unwrap_or(0),
                state_str.unwrap_or("new"),
                snapshot.last_reviewed_at,
                snapshot.due_at,
            ],
        )?;
        get_highlight(conn, id)
    })();
    match res {
        Ok(restored) => {
            conn.execute_batch("RELEASE SAVEPOINT fsrs_restore;")?;
            Ok(restored)
        }
        Err(e) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT fsrs_restore; RELEASE SAVEPOINT fsrs_restore;",
            );
            Err(e)
        }
    }
}

/// Suspend or unsuspend a highlight from the FSRS review queue and resurfacing.
pub fn set_highlight_review_suspended(
    conn: &Connection,
    id: i64,
    suspended: bool,
) -> AppResult<()> {
    conn.execute(
        "UPDATE highlights SET review_suspended = ?2 WHERE id = ?1",
        params![id, if suspended { 1i64 } else { 0i64 }],
    )?;
    Ok(())
}

/// Sample up to `limit` (capped at 3) eligible non-suspended highlights for
/// daily briefing resurfacing. Due highlights are prioritized first, and any
/// remaining slots are filled with randomly sampled older highlights.
pub fn sample_resurface_highlights(
    conn: &Connection,
    now_rfc3339: &str,
    limit: i64,
) -> AppResult<Vec<HighlightWithArticle>> {
    let cap = limit.clamp(0, 3);
    if cap == 0 {
        return Ok(Vec::new());
    }
    let mut picked = list_due_highlights(conn, now_rfc3339, cap)?;
    if (picked.len() as i64) >= cap {
        return Ok(picked);
    }
    let remaining = cap - (picked.len() as i64);
    let mut stmt = conn.prepare(&format!(
        "{HIGHLIGHT_WITH_ARTICLE_SELECT}
         WHERE h.review_suspended = 0
           AND h.due_at IS NOT NULL
           AND datetime(h.due_at) > datetime(?1)
         ORDER BY RANDOM()
         LIMIT ?2"
    ))?;
    let extras = stmt
        .query_map(params![now_rfc3339, remaining], highlight_with_article_row)?
        .collect::<Result<Vec<_>, _>>()?;
    picked.extend(extras);
    Ok(picked)
}

// ─────────────────────────── settings ───────────────────────────

pub fn get_setting(conn: &Connection, key: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Read a setting and parse it as `T`, falling back to `default` when the key
/// is missing, unreadable, or fails to parse.
pub fn setting_parsed<T: std::str::FromStr>(conn: &Connection, key: &str, default: T) -> T {
    get_setting(conn, key)
        .ok()
        .flatten()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// Read a setting as a boolean flag — `"1"` and `"true"` are true, anything
/// else (including a missing key) falls back to `default`.
pub fn setting_flag(conn: &Connection, key: &str, default: bool) -> bool {
    get_setting(conn, key)
        .ok()
        .flatten()
        .map(|v| v == "1" || v == "true")
        .unwrap_or(default)
}

// ─────────────────────── AI usage ledger (v27) ───────────────────────

/// SQL predicate selecting the ledger window. Bound `?1` is the day count:
/// positive = trailing N days, `<= 0` = the current calendar month. Shared by
/// the summary, CSV export and row listing so all three agree on the window.
const USAGE_WINDOW_SQL: &str = "created_at >= CASE WHEN ?1 > 0 \
    THEN datetime('now', '-' || ?1 || ' days') \
    ELSE datetime('now', 'start of month') END";

/// One row to append to `ai_usage_logs`. Never carries the API key.
pub struct NewAiUsageLog<'a> {
    pub task_kind: &'a str,
    pub tier: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
    pub is_local: bool,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub estimated_usd: f64,
    pub is_estimated: bool,
    pub latency_ms: i64,
    pub status: &'a str,
}

/// Append one AI-call record to the usage ledger.
pub fn record_ai_usage(conn: &Connection, log: &NewAiUsageLog<'_>) -> AppResult<()> {
    conn.execute(
        "INSERT INTO ai_usage_logs
             (task_kind, tier, provider, model, is_local, input_tokens, output_tokens,
              estimated_usd, is_estimated, latency_ms, status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            log.task_kind,
            log.tier,
            log.provider,
            log.model,
            log.is_local as i64,
            log.input_tokens,
            log.output_tokens,
            log.estimated_usd,
            log.is_estimated as i64,
            log.latency_ms,
            log.status,
        ],
    )?;
    Ok(())
}

/// Cloud spend so far this calendar month (UTC, matching `datetime('now')`).
/// Local-model calls are excluded — they cost nothing and must never trip a
/// dollar cap.
/// Cloud spend carried from before a mid-month ledger clear, or 0 when the
/// carry belongs to a different month.
fn cleared_budget_carry(conn: &Connection) -> AppResult<f64> {
    let month: String = conn.query_row("SELECT strftime('%Y-%m', 'now')", [], |r| r.get(0))?;
    let carry_month = get_setting(conn, "ai_budget_cleared_month")?.unwrap_or_default();
    if carry_month != month {
        return Ok(0.0);
    }
    Ok(setting_parsed::<f64>(conn, "ai_budget_cleared_usd", 0.0))
}

pub fn current_month_cloud_usd(conn: &Connection) -> AppResult<f64> {
    // The ledger sum and the carry are two reads: run them in one transaction
    // so a clear committing in between cannot make spend count twice (once in
    // the ledger, once in the carry).
    let tx = conn.unchecked_transaction()?;
    let spent: f64 = tx.query_row(
        "SELECT COALESCE(SUM(estimated_usd), 0.0) FROM ai_usage_logs
         WHERE is_local = 0
           AND strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')",
        [],
        |r| r.get(0),
    )?;
    // Spend that was already logged this month before the ledger was cleared
    // still counts: clearing is a history operation, not a budget reset.
    Ok(spent + cleared_budget_carry(&tx)?)
}

/// The rolling-window usage summary for the settings ledger card. `days` of 0
/// or less means "this calendar month"; otherwise the last `days` days.
pub fn get_ai_usage_summary(conn: &Connection, days: i64) -> AppResult<AiUsageSummary> {
    // The by-task query and the carry read are two reads; run them in one
    // transaction so a clear committing between them cannot show ledger spend
    // and its carry together (double-counted).
    let tx = conn.unchecked_transaction()?;
    // Budget config is read here (not by the caller) so the summary always
    // reflects the stored settings, never a stale in-flight draft.
    let monthly_limit_usd = setting_parsed(&tx, "ai_budget_monthly_usd", 0.0_f64);
    let warn_pct = setting_parsed(&tx, "ai_budget_warn_pct", 80_u32).clamp(50, 99);
    let exceeded_policy =
        get_setting(&tx, "ai_budget_exceeded_policy")?.unwrap_or_else(|| "block".to_string());

    // One bound parameter (`?1`) selects the window: `> 0` means the trailing
    // N days, otherwise the current calendar month.
    let filter = USAGE_WINDOW_SQL;
    let label = if days > 0 {
        format!("Last {days} days")
    } else {
        "This month".to_string()
    };

    let by_task_sql = format!(
        "SELECT task_kind,
                COUNT(*),
                COALESCE(SUM(input_tokens), 0),
                COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(CASE WHEN is_local = 0 THEN estimated_usd ELSE 0 END), 0.0),
                COALESCE(SUM(CASE WHEN is_local = 1 THEN 1 ELSE 0 END), 0)
         FROM ai_usage_logs WHERE {filter}
         GROUP BY task_kind
         ORDER BY 5 DESC, 2 DESC"
    );
    let mut stmt = tx.prepare(&by_task_sql)?;
    let by_task = stmt
        .query_map(params![days], |r| {
            Ok(AiUsageByTask {
                task_kind: r.get(0)?,
                request_count: r.get(1)?,
                input_tokens: r.get(2)?,
                output_tokens: r.get(3)?,
                estimated_usd: r.get(4)?,
                local_count: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // Fold the totals from the same by-task rows instead of a second query:
    // a concurrent write between two queries could otherwise make the totals
    // disagree with the per-task breakdown.
    let total_requests = by_task.iter().map(|t| t.request_count).sum();
    let local_requests = by_task.iter().map(|t| t.local_count).sum();
    let total_input_tokens = by_task.iter().map(|t| t.input_tokens).sum();
    let total_output_tokens = by_task.iter().map(|t| t.output_tokens).sum();
    let mut cloud_estimated_usd: f64 = by_task.iter().map(|t| t.estimated_usd).sum();
    // The this-month card drives the budget bar: include spend carried from a
    // cleared ledger, or the card shows $0 while the gate still blocks.
    if days <= 0 {
        cloud_estimated_usd += cleared_budget_carry(&tx)?;
    }

    Ok(AiUsageSummary {
        period_label: label,
        total_requests,
        local_requests,
        total_input_tokens,
        total_output_tokens,
        cloud_estimated_usd,
        monthly_limit_usd,
        warn_pct,
        exceeded_policy,
        by_task,
    })
}

/// Delete every usage row; returns how many were removed. This month's cloud
/// spend is carried forward (see [`current_month_cloud_usd`]) so clearing the
/// history cannot hand back an unlimited budget mid-month.
pub fn clear_ai_usage_logs(conn: &Connection) -> AppResult<usize> {
    // The carry write and the delete must commit together: if the delete fails
    // after the carry is saved, the still-present ledger rows and the carry
    // would both count in `current_month_cloud_usd`, and a retry would add the
    // same spend to the carry again.
    let tx = conn.unchecked_transaction()?;
    let month: String = tx.query_row("SELECT strftime('%Y-%m', 'now')", [], |r| r.get(0))?;
    let spent: f64 = tx.query_row(
        "SELECT COALESCE(SUM(estimated_usd), 0.0) FROM ai_usage_logs
         WHERE is_local = 0 AND strftime('%Y-%m', created_at) = ?1",
        [&month],
        |r| r.get(0),
    )?;
    if spent > 0.0 {
        let prior_month = get_setting(&tx, "ai_budget_cleared_month")?.unwrap_or_default();
        let prior = setting_parsed::<f64>(&tx, "ai_budget_cleared_usd", 0.0);
        let carry = if prior_month == month {
            prior + spent
        } else {
            spent
        };
        set_setting(&tx, "ai_budget_cleared_month", &month)?;
        set_setting(&tx, "ai_budget_cleared_usd", &carry.to_string())?;
    }
    let removed = tx.execute("DELETE FROM ai_usage_logs", [])?;
    tx.commit()?;
    Ok(removed)
}

/// The ledger as CSV, for the settings panel's "Export" button and the CLI.
/// Newest first; the same rolling window as [`get_ai_usage_summary`].
pub fn export_ai_usage_csv(conn: &Connection, days: i64) -> AppResult<String> {
    let sql = format!(
        "SELECT id, task_kind, tier, provider, model, is_local, input_tokens, output_tokens,
                estimated_usd, is_estimated, latency_ms, status, created_at
         FROM ai_usage_logs WHERE {USAGE_WINDOW_SQL} ORDER BY id DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![days], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)? != 0,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, f64>(8)?,
                r.get::<_, i64>(9)? != 0,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, String>(12)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // Quote every text field so a model name carrying a comma or quote cannot
    // shift columns; numbers stay bare. A leading =/+/-/@/tab/CR is a
    // spreadsheet formula trigger, so prefix it with an apostrophe.
    let csv_escape = |s: &str| {
        let guarded = if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
            format!("'{s}")
        } else {
            s.to_string()
        };
        format!("\"{}\"", guarded.replace('"', "\"\""))
    };
    let mut out = String::from(
        "id,task_kind,tier,provider,model,is_local,input_tokens,output_tokens,estimated_usd,is_estimated,latency_ms,status,created_at\n",
    );
    for (
        id,
        task_kind,
        tier,
        provider,
        model,
        is_local,
        input_tokens,
        output_tokens,
        estimated_usd,
        is_estimated,
        latency_ms,
        status,
        created_at,
    ) in rows
    {
        out.push_str(&format!(
            "{id},{},{},{},{},{},{input_tokens},{output_tokens},{estimated_usd:.6},{},{latency_ms},{},{}\n",
            csv_escape(&task_kind),
            csv_escape(&tier),
            csv_escape(&provider),
            csv_escape(&model),
            i64::from(is_local),
            i64::from(is_estimated),
            csv_escape(&status),
            csv_escape(&created_at),
        ));
    }
    Ok(out)
}

// ─────────────────────────── storage ───────────────────────────

/// `(database bytes, article count, feed count)` for the storage panel.
pub fn storage_stats(conn: &Connection) -> AppResult<(i64, i64, i64)> {
    let page_count: i64 = conn.query_row("PRAGMA page_count", [], |r| r.get(0))?;
    let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0))?;
    let articles: i64 = conn.query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))?;
    let feeds: i64 = conn.query_row(
        "SELECT COUNT(*) FROM feeds WHERE source_type != 'ai_dedup'",
        [],
        |r| r.get(0),
    )?;
    Ok((page_count * page_size, articles, feeds))
}

/// Collect all lead and body image URLs referenced by starred or read-later
/// articles so normal age pruning of the disk media cache never evicts them.
pub fn saved_article_image_urls(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT image_url, content_html, extracted_html
           FROM articles
          WHERE is_starred = 1 OR read_later = 1",
    )?;
    let mut seen = std::collections::HashSet::new();
    let mut urls = Vec::new();
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, Option<String>>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
        ))
    })?;
    for row in rows {
        let (image_url, content_html, extracted_html) = row?;
        if let Some(u) = image_url.map(|s| s.trim().to_string()) {
            if (u.starts_with("http://") || u.starts_with("https://")) && seen.insert(u.clone()) {
                urls.push(u);
            }
        }
        for html in [extracted_html, content_html].into_iter().flatten() {
            for u in crate::sanitize::extract_image_urls(&html, 50) {
                if seen.insert(u.clone()) {
                    urls.push(u);
                }
            }
        }
    }
    Ok(urls)
}

/// An article eligible for background full-text extraction and/or disk image caching.
#[derive(Clone, Debug)]
pub struct PrefetchCandidate {
    pub id: i64,
    pub url: Option<String>,
    pub image_url: Option<String>,
    pub content_html: Option<String>,
    pub extracted_html: Option<String>,
    pub needs_extraction: bool,
}

fn prefetch_candidate_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PrefetchCandidate> {
    let id: i64 = r.get(0)?;
    let url: Option<String> = r.get(1)?;
    let image_url: Option<String> = r.get(2)?;
    let content_html: Option<String> = r.get(3)?;
    let extracted_html: Option<String> = r.get(4)?;
    let transcript_url: Option<String> = r.get(5)?;
    let article_kind: String = r.get(6)?;
    let feed_source_type: String = r.get(7)?;
    let is_parser = crate::ingestion::parsers::is_parser_source_type(&feed_source_type);
    let is_digest = article_kind == "ai_merged" || feed_source_type == "ai_dedup";
    let has_source = url.is_some() || transcript_url.is_some();
    let needs_extraction = extracted_html.is_none() && has_source && !is_parser && !is_digest;
    Ok(PrefetchCandidate {
        id,
        url,
        image_url,
        content_html,
        extracted_html,
        needs_extraction,
    })
}

/// Return a bounded list of recent articles eligible for background prefetch:
/// - Starred or read-later articles (full text if missing + images)
/// - Articles from feeds with `open_mode = 'extracted'` (full text if missing + images)
///
/// Parser feeds and AI-merged digests are never marked `needs_extraction`.
pub fn list_prefetch_candidates(
    conn: &Connection,
    limit: usize,
) -> AppResult<Vec<PrefetchCandidate>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT a.id, a.url, a.image_url, a.content_html, a.extracted_html,
                a.transcript_url, a.article_kind, f.source_type
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
          WHERE (a.is_starred = 1 OR a.read_later = 1 OR f.open_mode = 'extracted')
            AND a.article_kind != 'ai_merged'
            AND f.source_type != 'ai_dedup'
          ORDER BY
            CASE WHEN a.extracted_html IS NULL THEN 0 ELSE 1 END,
            CASE WHEN a.is_starred = 1 OR a.read_later = 1 THEN 0 ELSE 1 END,
            datetime(COALESCE(a.published_at, a.fetched_at)) DESC,
            a.id DESC
          LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit as i64], prefetch_candidate_from_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Fetch a single article's prefetch metadata (used when starring or saving for later).
pub fn get_prefetch_candidate(
    conn: &Connection,
    article_id: i64,
) -> AppResult<Option<PrefetchCandidate>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.url, a.image_url, a.content_html, a.extracted_html,
                a.transcript_url, a.article_kind, f.source_type
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
          WHERE a.id = ?1",
    )?;
    let mut rows = stmt.query_map(params![article_id], prefetch_candidate_from_row)?;
    match rows.next() {
        Some(row) => Ok(Some(row?)),
        None => Ok(None),
    }
}

/// Delete read articles older than `days`, keeping starred / read-later ones.
/// Returns the number removed. Age is the effective date —
/// COALESCE(published_at, fetched_at) — so a dateless article is retained by
/// fetch age rather than living forever (fetched_at is never NULL).
///
/// The two timestamp columns are stored in different textual formats:
/// `published_at` is RFC 3339 (`2024-01-15T10:30:00+00:00`, written by
/// `to_rfc3339`) while `fetched_at` and `datetime('now', …)` use SQLite's
/// space-separated form (`2024-01-15 10:30:00`). A raw string `<` mis-orders
/// them — the `T` byte sorts *after* a space, so a `published_at` value looks
/// almost a day newer than it is and same-day articles escape the cutoff.
/// Wrapping every side in `datetime()` parses both formats to the canonical
/// representation, so the comparison reflects the real instant.
pub fn cleanup_old_articles(conn: &Connection, days: i64) -> AppResult<usize> {
    // A retention window must be a positive number of days. A non-positive
    // value is meaningless and dangerous: `days = 0` builds the modifier
    // `'-0 days'`, so the cutoff `datetime('now', '-0 days')` collapses to
    // *now* and the DELETE purges **every** read article regardless of age;
    // a negative `days` builds a malformed `'--N days'` modifier that
    // `datetime()` evaluates to NULL, silently deleting nothing. Neither is a
    // real retention policy. The Settings UI only ever offers 30/90/180, but
    // this is the one chokepoint both that command and the background
    // scheduler funnel through — and the scheduler parses `days` from a
    // free-form settings string — so reject a non-positive value here rather
    // than trust every caller. Bail out as a no-op (0 removed).
    if days <= 0 {
        return Ok(0);
    }
    // Retention deletes only articles the user has not signalled they want to
    // keep. Starred and read-later are explicit "keep" flags; an article the
    // user has *highlighted* carries the same intent — the highlights table
    // cascade-deletes with the article (`ON DELETE CASCADE`), so purging a
    // highlighted-but-read article would silently destroy that hand-made
    // annotation layer (feature F7). Exempt any article with highlights.
    // A user-pinned topic milestone is the same kind of hand-made annotation:
    // age-based retention must not delete its parent article (an explicit
    // delete still cascades the milestone away).
    //
    // Also exempt any original cited by a still-live AI-merged digest the user
    // has not read yet (or starred / saved for later): purging it would break
    // the digest's in-app citation link. The `ON DELETE SET NULL` provenance
    // row would degrade gracefully, but the citation is exactly why the user
    // ran the merge — keep the original while the digest still needs it.
    //
    // The purge condition — shared verbatim by the tombstone INSERT and the
    // DELETE so the two select exactly the same rows.
    const PURGE_WHERE: &str = "is_starred = 0 AND read_later = 0 AND is_read = 1
           AND NOT EXISTS (SELECT 1 FROM highlights WHERE article_id = articles.id)
           AND NOT EXISTS (SELECT 1 FROM topic_milestones WHERE article_id = articles.id)
           AND NOT EXISTS (
               SELECT 1 FROM dedup_merge_sources ms
               JOIN dedup_merges dm ON dm.id = ms.merge_id
               JOIN articles ma ON ma.id = dm.merged_article_id
               WHERE ms.source_article_id = articles.id
                 AND (ma.is_read = 0 OR ma.is_starred = 1 OR ma.read_later = 1)
           )
           AND datetime(COALESCE(published_at, fetched_at)) < datetime('now', ?1)";
    let modifier = format!("-{days} days");

    // Tombstone every row about to be purged *before* deleting it, in one
    // transaction, so a full-archive feed can't re-insert it as fresh unread on
    // the next refresh (issue #98). `INSERT OR IGNORE` because a feed that
    // re-purges the same guid across cleanup runs already has its tombstone.
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        &format!(
            "INSERT OR IGNORE INTO article_tombstones(feed_id, guid)
             SELECT feed_id, guid FROM articles WHERE {PURGE_WHERE}"
        ),
        params![modifier],
    )?;
    let removed = tx.execute(
        &format!("DELETE FROM articles WHERE {PURGE_WHERE}"),
        params![modifier],
    )?;
    tx.commit()?;
    Ok(removed)
}

/// Reclaim free pages — must run outside any transaction.
pub fn vacuum(conn: &Connection) -> AppResult<()> {
    conn.execute_batch("VACUUM")?;
    Ok(())
}

/// Wipe all user content (feeds → articles cascade, folders). Settings are
/// kept. Both deletes commit together so a failure can't leave feeds wiped
/// but folders behind.
pub fn clear_all_data(conn: &Connection) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM feeds", [])?;
    tx.execute("DELETE FROM folders", [])?;
    tx.commit()?;
    Ok(())
}

/// Clear every stored setting.
pub fn reset_settings(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM settings", [])?;
    Ok(())
}

pub fn count_unread(conn: &Connection) -> AppResult<i64> {
    Ok(
        conn.query_row("SELECT COUNT(*) FROM articles WHERE is_read = 0", [], |r| {
            r.get(0)
        })?,
    )
}

/// Unread article count for a single feed — the same expression `list_feeds`
/// computes per row, used by `add_feed` so its returned `unread_count` matches
/// what the sidebar will show (rules that pre-mark an article read must not be
/// counted as unread).
pub fn count_feed_unread(conn: &Connection, feed_id: i64) -> AppResult<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM articles WHERE feed_id = ?1 AND is_read = 0",
        params![feed_id],
        |r| r.get(0),
    )?)
}

/// Timestamp of the most recent successful feed fetch, if any.
pub fn latest_fetch(conn: &Connection) -> AppResult<Option<String>> {
    Ok(
        conn.query_row("SELECT MAX(last_fetched_at) FROM feeds", [], |r| {
            r.get::<_, Option<String>>(0)
        })?,
    )
}

// ─────────────────────────── sync ───────────────────────────

/// Assign `remote_id` for each `(url, remote_id)` pair whose URL matches a
/// local article, inside a single transaction using prepared statements.
/// Returns the number of matched articles updated.
pub fn set_remote_ids_by_url<'a, I>(conn: &Connection, items: I) -> AppResult<usize>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    let mut iter = items.into_iter().peekable();
    if iter.peek().is_none() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    let mut updated = 0usize;
    {
        let mut sel = tx.prepare("SELECT id FROM articles WHERE url = ?1 LIMIT 1")?;
        let mut upd = tx.prepare("UPDATE articles SET remote_id = ?2 WHERE id = ?1")?;
        for (url, remote_id) in iter {
            if let Some(aid) = sel
                .query_row(params![url], |r| r.get::<_, i64>(0))
                .optional()?
            {
                upd.execute(params![aid, remote_id])?;
                updated += 1;
            }
        }
    }
    tx.commit()?;
    Ok(updated)
}

/// Resolve a set of feed URLs to the ids of the local feeds that carry them,
/// skipping any URL the local DB doesn't track. Used to scope a sync
/// reconciliation to the feeds the server actually knows about.
pub fn feed_ids_by_urls(
    conn: &Connection,
    urls: &std::collections::HashSet<String>,
) -> AppResult<Vec<i64>> {
    let mut ids = Vec::with_capacity(urls.len());
    for url in urls {
        if let Some(id) = find_feed_by_url(conn, url)? {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// Reconcile local read/starred state against the server's authoritative unread
/// and starred URL sets, for every article under one of `feed_ids`. An article is
/// marked read unless its URL is in `unread_urls`, and starred iff its URL is in
/// `starred_urls` — so the server's read state wins even for the long tail of
/// items a pull of only the recent unread set never enumerates (issue #96).
///
/// Articles carrying an un-pushed local edit (in `sync_queue`) are skipped, so a
/// pull never clobbers a change still waiting to be sent. Only rows whose state
/// actually changes are written. Returns the number of articles changed.
pub fn reconcile_sync_state(
    conn: &Connection,
    feed_ids: &[i64],
    unread_urls: &std::collections::HashSet<String>,
    starred_urls: &std::collections::HashSet<String>,
) -> AppResult<usize> {
    let pending: std::collections::HashSet<i64> =
        pending_sync_article_ids(conn)?.into_iter().collect();
    let tx = conn.unchecked_transaction()?;
    let mut changed: Vec<(i64, bool, bool)> = Vec::new();
    {
        let mut sel = tx.prepare(
            "SELECT id, url, is_read, is_starred FROM articles
             WHERE feed_id = ?1 AND url IS NOT NULL",
        )?;
        for &fid in feed_ids {
            let rows = sel.query_map(params![fid], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })?;
            for row in rows {
                let (id, url, cur_read, cur_starred) = row?;
                if pending.contains(&id) {
                    continue;
                }
                let read = !unread_urls.contains(&url);
                let starred = starred_urls.contains(&url);
                if read != cur_read || starred != cur_starred {
                    changed.push((id, read, starred));
                }
            }
        }
    }
    for (id, read, starred) in &changed {
        tx.execute(
            "UPDATE articles SET is_read = ?2, is_starred = ?3 WHERE id = ?1",
            params![id, read, starred],
        )?;
    }
    tx.commit()?;
    Ok(changed.len())
}

/// Queue a local read/starred change to push on the next sync.
pub fn enqueue_sync(conn: &Connection, article_id: i64, field: &str, value: bool) -> AppResult<()> {
    conn.execute(
        "INSERT INTO sync_queue(article_id, field, value) VALUES (?1, ?2, ?3)
         ON CONFLICT(article_id, field) DO UPDATE SET value = excluded.value",
        params![article_id, field, value],
    )?;
    Ok(())
}

/// Article ids that still carry un-pushed local changes — their state must not
/// be overwritten by a pull until the change has been sent.
pub fn pending_sync_article_ids(conn: &Connection) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare("SELECT DISTINCT article_id FROM sync_queue")?;
    let ids = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

/// One pushable change drained from the sync queue.
pub struct SyncEntry {
    pub article_id: i64,
    pub remote_id: String,
    pub field: String,
    pub value: bool,
}

/// Drain pushable queue entries. Only rows whose article already has a remote
/// id are returned and removed; the rest wait for a pull to assign one. The
/// caller MUST re-queue any entry whose push fails (see `requeue_sync`) so a
/// network blip never silently drops a local change.
pub fn take_sync_queue(conn: &Connection) -> AppResult<Vec<SyncEntry>> {
    let mut stmt = conn.prepare(
        "SELECT q.article_id, a.remote_id, q.field, q.value
         FROM sync_queue q JOIN articles a ON a.id = q.article_id
         WHERE a.remote_id IS NOT NULL",
    )?;
    let rows: Vec<SyncEntry> = stmt
        .query_map([], |r| {
            Ok(SyncEntry {
                article_id: r.get(0)?,
                remote_id: r.get(1)?,
                field: r.get(2)?,
                value: r.get::<_, i64>(3)? != 0,
            })
        })?
        .collect::<Result<_, _>>()?;
    drop(stmt);
    conn.execute(
        "DELETE FROM sync_queue WHERE article_id IN
            (SELECT id FROM articles WHERE remote_id IS NOT NULL)",
        [],
    )?;
    Ok(rows)
}

/// Re-insert a queue entry whose push failed. Unlike `enqueue_sync` this does
/// not clobber a newer edit the user made on the same article during the sync.
pub fn requeue_sync(conn: &Connection, article_id: i64, field: &str, value: bool) -> AppResult<()> {
    conn.execute(
        "INSERT INTO sync_queue(article_id, field, value) VALUES (?1, ?2, ?3)
         ON CONFLICT(article_id, field) DO NOTHING",
        params![article_id, field, value],
    )?;
    Ok(())
}

// ── Global AI chat sessions, briefings & read-only retrieval tools ───────────

pub fn list_ai_sessions(conn: &Connection, limit: i64) -> AppResult<Vec<AiChatSession>> {
    let mut stmt = conn.prepare(
        "SELECT id, title, created_at, updated_at
         FROM ai_chat_sessions
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![limit.clamp(1, 200)], |r| {
            Ok(AiChatSession {
                id: r.get(0)?,
                title: r.get(1)?,
                created_at: r.get(2)?,
                updated_at: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn delete_ai_session(conn: &Connection, id: &str) -> AppResult<()> {
    conn.execute("DELETE FROM ai_chat_sessions WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn list_ai_messages(conn: &Connection, session_id: &str) -> AppResult<Vec<AiChatMessageRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, session_id, role, content, contexts_json, tools_json, created_at
         FROM ai_chat_messages
         WHERE session_id = ?1
         ORDER BY id ASC",
    )?;
    let rows = stmt
        .query_map(params![session_id], |r| {
            Ok(AiChatMessageRow {
                id: r.get(0)?,
                session_id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
                contexts_json: r.get(4)?,
                tools_json: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Atomically ensure the session exists and append both the user turn and the
/// assistant reply inside a single SQLite transaction.
#[allow(clippy::too_many_arguments)]
pub fn save_ai_chat_turn(
    conn: &mut Connection,
    session_id: &str,
    default_title: &str,
    user_content: &str,
    contexts_json: Option<&str>,
    assistant_content: &str,
    tools_json: Option<&str>,
) -> AppResult<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO ai_chat_sessions(id, title) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET
           title = CASE WHEN trim(title) = '' THEN excluded.title ELSE title END,
           updated_at = datetime('now')",
        params![session_id, default_title],
    )?;
    tx.execute(
        "INSERT INTO ai_chat_messages(session_id, role, content, contexts_json, tools_json)
         VALUES (?1, 'user', ?2, ?3, NULL)",
        params![session_id, user_content, contexts_json],
    )?;
    tx.execute(
        "INSERT INTO ai_chat_messages(session_id, role, content, contexts_json, tools_json)
         VALUES (?1, 'assistant', ?2, NULL, ?3)",
        params![session_id, assistant_content, tools_json],
    )?;
    tx.execute(
        "UPDATE ai_chat_sessions SET updated_at = datetime('now') WHERE id = ?1",
        params![session_id],
    )?;
    tx.commit()?;
    Ok(())
}

const AI_BRIEFING_SELECT: &str =
    "SELECT id, title, scope_label, days, article_count, content, created_at,
            schedule_id, scheduled_date
     FROM ai_briefings";

fn row_to_ai_briefing(r: &rusqlite::Row<'_>) -> rusqlite::Result<AiBriefing> {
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
}

pub fn list_ai_briefings(conn: &Connection, limit: i64) -> AppResult<Vec<AiBriefing>> {
    let mut stmt = conn.prepare(&format!(
        "{AI_BRIEFING_SELECT} ORDER BY created_at DESC, id DESC LIMIT ?1"
    ))?;
    let rows = stmt
        .query_map(params![limit.clamp(1, 100)], row_to_ai_briefing)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// List recent briefings created at or before `until_utc` (accepts both SQLite
/// `'YYYY-MM-DD HH:MM:SS'` and RFC3339 timestamps by normalizing via SQLite's
/// `datetime()` before filtering and ordering).
pub fn list_ai_briefings_before(
    conn: &Connection,
    until_utc: &str,
    limit: i64,
) -> AppResult<Vec<AiBriefing>> {
    let mut stmt = conn.prepare(&format!(
        "{AI_BRIEFING_SELECT} WHERE datetime(created_at) <= datetime(?1) \
         ORDER BY datetime(created_at) DESC, id DESC LIMIT ?2"
    ))?;
    let rows = stmt
        .query_map(params![until_utc, limit.clamp(1, 100)], row_to_ai_briefing)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn save_ai_briefing(
    conn: &Connection,
    title: &str,
    scope_label: &str,
    days: i64,
    article_count: i64,
    content: &str,
) -> AppResult<AiBriefing> {
    save_ai_briefing_with_schedule(
        conn,
        title,
        scope_label,
        days,
        article_count,
        content,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn save_ai_briefing_with_schedule(
    conn: &Connection,
    title: &str,
    scope_label: &str,
    days: i64,
    article_count: i64,
    content: &str,
    schedule_id: Option<i64>,
    scheduled_date: Option<&str>,
) -> AppResult<AiBriefing> {
    conn.execute(
        "INSERT INTO ai_briefings(
             title, scope_label, days, article_count, content, schedule_id, scheduled_date
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            title,
            scope_label,
            days,
            article_count,
            content,
            schedule_id,
            scheduled_date
        ],
    )?;
    let id = conn.last_insert_rowid();
    get_ai_briefing(conn, id)
}

pub fn get_ai_briefing(conn: &Connection, id: i64) -> AppResult<AiBriefing> {
    conn.query_row(
        &format!("{AI_BRIEFING_SELECT} WHERE id = ?1"),
        params![id],
        row_to_ai_briefing,
    )
    .map_err(Into::into)
}

pub fn delete_ai_briefing(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM ai_briefings WHERE id = ?1", params![id])?;
    Ok(())
}

// ─────────────────────────── briefing schedules & runs ───────────────────────────

fn validate_briefing_schedule_input(
    input: &BriefingScheduleInput,
) -> AppResult<(String, String, Option<i64>, String, i64, i64)> {
    let cadence = match input.cadence.trim() {
        "daily" => "daily".to_string(),
        "weekly" => "weekly".to_string(),
        _ => {
            return Err(AppError::other(
                "invalid schedule cadence (expected 'daily' or 'weekly')",
            ))
        }
    };
    let time_trimmed = input.time_of_day.trim();
    let mut parts = time_trimmed.split(':');
    let hour: u32 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| AppError::other("invalid time_of_day (expected HH:MM)"))?;
    let minute: u32 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| AppError::other("invalid time_of_day (expected HH:MM)"))?;
    if parts.next().is_some() || hour > 23 || minute > 59 {
        return Err(AppError::other(
            "invalid time_of_day (expected 00:00..23:59)",
        ));
    }
    let time_of_day = format!("{hour:02}:{minute:02}");

    let day_of_week = if cadence == "weekly" {
        let dow = input.day_of_week.unwrap_or(0);
        if !(0..=6).contains(&dow) {
            return Err(AppError::other("invalid day_of_week (expected 0..=6)"));
        }
        Some(dow)
    } else {
        None
    };

    let scope_kind = match input.scope_kind.trim() {
        "all" | "unread" | "starred" | "folder" | "feed" => input.scope_kind.trim().to_string(),
        _ => return Err(AppError::other("invalid scope_kind")),
    };
    let days = input.days.clamp(1, 30);
    let backfill_days = input.backfill_days.clamp(0, 7);
    Ok((
        cadence,
        time_of_day,
        day_of_week,
        scope_kind,
        days,
        backfill_days,
    ))
}

fn row_to_briefing_schedule(r: &rusqlite::Row<'_>) -> rusqlite::Result<BriefingSchedule> {
    let webhooks_raw: String = r.get(13)?;
    let webhook_ids: Vec<String> = serde_json::from_str(&webhooks_raw).unwrap_or_default();
    Ok(BriefingSchedule {
        id: r.get(0)?,
        name: r.get(1)?,
        cadence: r.get(2)?,
        time_of_day: r.get(3)?,
        day_of_week: r.get(4)?,
        scope_kind: r.get(5)?,
        folder_id: r.get(6)?,
        feed_id: r.get(7)?,
        scope_label: r.get(8)?,
        days: r.get(9)?,
        enabled: r.get::<_, i64>(10)? != 0,
        backfill_days: r.get(11)?,
        auto_backfill: r.get::<_, i64>(12)? != 0,
        webhook_ids,
        email_to: r.get(14)?,
        last_run_at: r.get(15)?,
        last_run_date: r.get(16)?,
        last_status: r.get(17)?,
        last_error: r.get(18)?,
        created_at: r.get(19)?,
        updated_at: r.get(20)?,
    })
}

const BRIEFING_SCHEDULE_SELECT: &str =
    "SELECT id, name, cadence, time_of_day, day_of_week, scope_kind, folder_id, feed_id,
            scope_label, days, enabled, backfill_days, auto_backfill, webhook_ids, email_to,
            last_run_at, last_run_date, last_status, last_error, created_at, updated_at
     FROM briefing_schedules";

pub fn list_briefing_schedules(conn: &Connection) -> AppResult<Vec<BriefingSchedule>> {
    let mut stmt = conn.prepare(&format!(
        "{BRIEFING_SCHEDULE_SELECT} ORDER BY enabled DESC, id ASC"
    ))?;
    let rows = stmt
        .query_map([], row_to_briefing_schedule)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_briefing_schedule(conn: &Connection, id: i64) -> AppResult<Option<BriefingSchedule>> {
    let row = conn
        .query_row(
            &format!("{BRIEFING_SCHEDULE_SELECT} WHERE id = ?1"),
            params![id],
            row_to_briefing_schedule,
        )
        .optional()?;
    Ok(row)
}

struct NormalizedBriefingScheduleInput {
    name: String,
    cadence: String,
    time_of_day: String,
    day_of_week: Option<i64>,
    scope_kind: String,
    scope_label: String,
    days: i64,
    backfill_days: i64,
    webhook_ids_json: String,
    email_to: String,
}

fn normalize_briefing_schedule_input(
    input: &BriefingScheduleInput,
) -> AppResult<NormalizedBriefingScheduleInput> {
    let (cadence, time_of_day, day_of_week, scope_kind, days, backfill_days) =
        validate_briefing_schedule_input(input)?;
    let name = if input.name.trim().is_empty() {
        format!("{} · {}d", input.scope_label.trim(), days)
    } else {
        input.name.trim().to_string()
    };
    let scope_label = if input.scope_label.trim().is_empty() {
        scope_kind.clone()
    } else {
        input.scope_label.trim().to_string()
    };
    let webhook_ids_json =
        serde_json::to_string(&input.webhook_ids).unwrap_or_else(|_| "[]".into());
    let email_to = input.email_to.trim().to_string();
    Ok(NormalizedBriefingScheduleInput {
        name,
        cadence,
        time_of_day,
        day_of_week,
        scope_kind,
        scope_label,
        days,
        backfill_days,
        webhook_ids_json,
        email_to,
    })
}

pub fn create_briefing_schedule(
    conn: &Connection,
    input: &BriefingScheduleInput,
) -> AppResult<BriefingSchedule> {
    let normalized = normalize_briefing_schedule_input(input)?;

    conn.execute(
        "INSERT INTO briefing_schedules(
             name, cadence, time_of_day, day_of_week, scope_kind, folder_id, feed_id,
             scope_label, days, enabled, backfill_days, auto_backfill, webhook_ids, email_to
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            normalized.name,
            normalized.cadence,
            normalized.time_of_day,
            normalized.day_of_week,
            normalized.scope_kind,
            input.folder_id,
            input.feed_id,
            normalized.scope_label,
            normalized.days,
            i64::from(input.enabled),
            normalized.backfill_days,
            i64::from(input.auto_backfill),
            normalized.webhook_ids_json,
            normalized.email_to,
        ],
    )?;
    let id = conn.last_insert_rowid();
    get_briefing_schedule(conn, id)?
        .ok_or_else(|| AppError::other("created briefing schedule missing"))
}

pub fn update_briefing_schedule(
    conn: &Connection,
    id: i64,
    input: &BriefingScheduleInput,
) -> AppResult<BriefingSchedule> {
    let normalized = normalize_briefing_schedule_input(input)?;

    let changed = conn.execute(
        "UPDATE briefing_schedules
         SET name = ?1, cadence = ?2, time_of_day = ?3, day_of_week = ?4,
             scope_kind = ?5, folder_id = ?6, feed_id = ?7, scope_label = ?8,
             days = ?9, enabled = ?10, backfill_days = ?11, auto_backfill = ?12,
             webhook_ids = ?13, email_to = ?14, updated_at = datetime('now')
         WHERE id = ?15",
        params![
            normalized.name,
            normalized.cadence,
            normalized.time_of_day,
            normalized.day_of_week,
            normalized.scope_kind,
            input.folder_id,
            input.feed_id,
            normalized.scope_label,
            normalized.days,
            i64::from(input.enabled),
            normalized.backfill_days,
            i64::from(input.auto_backfill),
            normalized.webhook_ids_json,
            normalized.email_to,
            id,
        ],
    )?;
    if changed == 0 {
        return Err(AppError::other("briefing schedule not found"));
    }
    get_briefing_schedule(conn, id)?.ok_or_else(|| AppError::other("briefing schedule not found"))
}

pub fn set_briefing_schedule_enabled(
    conn: &Connection,
    id: i64,
    enabled: bool,
) -> AppResult<BriefingSchedule> {
    let changed = conn.execute(
        "UPDATE briefing_schedules SET enabled = ?1, updated_at = datetime('now') WHERE id = ?2",
        params![i64::from(enabled), id],
    )?;
    if changed == 0 {
        return Err(AppError::other("briefing schedule not found"));
    }
    get_briefing_schedule(conn, id)?.ok_or_else(|| AppError::other("briefing schedule not found"))
}

pub fn delete_briefing_schedule(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM briefing_schedules WHERE id = ?1", params![id])?;
    Ok(())
}

fn row_to_briefing_run(r: &rusqlite::Row<'_>) -> rusqlite::Result<BriefingRun> {
    let logs_raw: String = r.get(7)?;
    let delivery_logs: Vec<BriefingDeliveryLog> =
        serde_json::from_str(&logs_raw).unwrap_or_default();
    Ok(BriefingRun {
        id: r.get(0)?,
        schedule_id: r.get(1)?,
        schedule_name: r.get(2)?,
        scheduled_date: r.get(3)?,
        trigger_kind: r.get(4)?,
        status: r.get(5)?,
        briefing_id: r.get(6)?,
        error_message: r.get(8)?,
        delivery_logs,
        started_at: r.get(9)?,
        finished_at: r.get(10)?,
    })
}

pub fn list_briefing_runs(
    conn: &Connection,
    schedule_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<BriefingRun>> {
    let lim = limit.clamp(1, 200);
    if let Some(sid) = schedule_id {
        let mut stmt = conn.prepare(
            "SELECT r.id, r.schedule_id, COALESCE(s.name, ''), r.scheduled_date, r.trigger_kind,
                    r.status, r.briefing_id, r.delivery_log_json, r.error_message,
                    r.started_at, r.finished_at
             FROM briefing_runs r
             LEFT JOIN briefing_schedules s ON s.id = r.schedule_id
             WHERE r.schedule_id = ?1
             ORDER BY r.scheduled_date DESC, r.id DESC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![sid, lim], row_to_briefing_run)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    } else {
        let mut stmt = conn.prepare(
            "SELECT r.id, r.schedule_id, COALESCE(s.name, ''), r.scheduled_date, r.trigger_kind,
                    r.status, r.briefing_id, r.delivery_log_json, r.error_message,
                    r.started_at, r.finished_at
             FROM briefing_runs r
             LEFT JOIN briefing_schedules s ON s.id = r.schedule_id
             ORDER BY datetime(r.started_at) DESC, r.id DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![lim], row_to_briefing_run)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

/// Return a map of `scheduled_date -> status` for all recorded runs of a schedule,
/// plus any dates that already have a saved `ai_briefings` row for that schedule.
pub fn list_briefing_run_statuses_for_schedule(
    conn: &Connection,
    schedule_id: i64,
) -> AppResult<HashMap<String, String>> {
    let mut out = HashMap::new();
    let mut stmt =
        conn.prepare("SELECT scheduled_date, status FROM briefing_runs WHERE schedule_id = ?1")?;
    let rows = stmt.query_map(params![schedule_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (date, status) = row?;
        out.insert(date, status);
    }
    let mut bstmt = conn.prepare(
        "SELECT DISTINCT scheduled_date FROM ai_briefings
         WHERE schedule_id = ?1 AND scheduled_date IS NOT NULL",
    )?;
    let brows = bstmt.query_map(params![schedule_id], |r| r.get::<_, String>(0))?;
    for date in brows {
        out.entry(date?).or_insert_with(|| "succeeded".to_string());
    }
    Ok(out)
}

/// Idempotently claim a `(schedule_id, scheduled_date)` execution slot.
///
/// - When `allow_retry` is `false`: returns `Ok(None)` if any run row already
///   exists for `(schedule_id, scheduled_date)` or a briefing already exists
///   for that schedule and date.
/// - When `allow_retry` is `true`: allows re-claiming a `'failed'` or
///   `'skipped_empty'` row (resets it to `'running'`), while still refusing to
///   duplicate an already `'succeeded'` or `'running'` slot.
pub fn claim_briefing_run(
    conn: &Connection,
    schedule_id: i64,
    scheduled_date: &str,
    trigger_kind: &str,
    allow_retry: bool,
) -> AppResult<Option<i64>> {
    let existing_briefing: Option<i64> = conn
        .query_row(
            "SELECT id FROM ai_briefings WHERE schedule_id = ?1 AND scheduled_date = ?2 LIMIT 1",
            params![schedule_id, scheduled_date],
            |r| r.get(0),
        )
        .optional()?;
    if existing_briefing.is_some() {
        return Ok(None);
    }

    let existing: Option<(i64, String)> = conn
        .query_row(
            "SELECT id, status FROM briefing_runs WHERE schedule_id = ?1 AND scheduled_date = ?2",
            params![schedule_id, scheduled_date],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    match existing {
        Some((run_id, status)) => {
            if allow_retry && (status == "failed" || status == "skipped_empty") {
                conn.execute(
                    "UPDATE briefing_runs
                     SET trigger_kind = ?1, status = 'running', error_message = NULL,
                         delivery_log_json = '[]', started_at = datetime('now'), finished_at = NULL
                     WHERE id = ?2",
                    params![trigger_kind, run_id],
                )?;
                Ok(Some(run_id))
            } else {
                Ok(None)
            }
        }
        None => {
            conn.execute(
                "INSERT INTO briefing_runs(schedule_id, scheduled_date, trigger_kind, status)
                 VALUES (?1, ?2, ?3, 'running')",
                params![schedule_id, scheduled_date, trigger_kind],
            )?;
            Ok(Some(conn.last_insert_rowid()))
        }
    }
}

pub fn complete_briefing_run_success(
    conn: &Connection,
    run_id: i64,
    schedule_id: i64,
    scheduled_date: &str,
    briefing_id: i64,
) -> AppResult<()> {
    conn.execute(
        "UPDATE briefing_runs
         SET status = 'succeeded', briefing_id = ?1, error_message = NULL,
             finished_at = datetime('now')
         WHERE id = ?2",
        params![briefing_id, run_id],
    )?;
    conn.execute(
        "UPDATE briefing_schedules
         SET last_run_at = datetime('now'), last_run_date = ?1,
             last_status = 'ok', last_error = NULL, updated_at = datetime('now')
         WHERE id = ?2",
        params![scheduled_date, schedule_id],
    )?;
    Ok(())
}

pub fn complete_briefing_run_failure(
    conn: &Connection,
    run_id: i64,
    schedule_id: i64,
    scheduled_date: &str,
    status: &str,
    error_message: &str,
) -> AppResult<()> {
    conn.execute(
        "UPDATE briefing_runs
         SET status = ?1, error_message = ?2, finished_at = datetime('now')
         WHERE id = ?3",
        params![status, error_message, run_id],
    )?;
    let sched_status = if status == "skipped_empty" {
        "skipped"
    } else {
        "error"
    };
    conn.execute(
        "UPDATE briefing_schedules
         SET last_run_at = datetime('now'), last_run_date = ?1,
             last_status = ?2, last_error = ?3, updated_at = datetime('now')
         WHERE id = ?4",
        params![scheduled_date, sched_status, error_message, schedule_id],
    )?;
    Ok(())
}

pub fn update_briefing_run_delivery_logs(
    conn: &Connection,
    run_id: i64,
    logs: &[BriefingDeliveryLog],
) -> AppResult<()> {
    let json = serde_json::to_string(logs).unwrap_or_else(|_| "[]".into());
    conn.execute(
        "UPDATE briefing_runs SET delivery_log_json = ?1 WHERE id = ?2",
        params![json, run_id],
    )?;
    Ok(())
}

pub fn get_briefing_run(conn: &Connection, run_id: i64) -> AppResult<Option<BriefingRun>> {
    let row = conn
        .query_row(
            "SELECT r.id, r.schedule_id, COALESCE(s.name, ''), r.scheduled_date, r.trigger_kind,
                    r.status, r.briefing_id, r.delivery_log_json, r.error_message,
                    r.started_at, r.finished_at
             FROM briefing_runs r
             LEFT JOIN briefing_schedules s ON s.id = r.schedule_id
             WHERE r.id = ?1",
            params![run_id],
            row_to_briefing_run,
        )
        .optional()?;
    Ok(row)
}

const TOOL_ARTICLE_HIT_SELECT: &str = "SELECT a.id, a.feed_id, f.title, a.title, a.author, a.url,
            COALESCE(a.published_at, a.fetched_at), a.is_read, a.is_starred,
            substr(a.body_text, 1, 360)
     FROM articles a
     JOIN feeds f ON f.id = a.feed_id";

fn row_to_tool_article_hit(r: &rusqlite::Row<'_>) -> rusqlite::Result<ToolArticleHit> {
    Ok(ToolArticleHit {
        id: r.get(0)?,
        feed_id: r.get(1)?,
        feed_title: r.get(2)?,
        title: r.get(3)?,
        author: r.get(4)?,
        url: r.get(5)?,
        published_at: r.get(6)?,
        is_read: r.get::<_, i64>(7)? != 0,
        is_starred: r.get::<_, i64>(8)? != 0,
        snippet: r.get(9)?,
    })
}

enum ToolArticleTimeFilter<'a> {
    RelativeDays(Option<i64>),
    Window { days: i64, until_utc: &'a str },
}

struct ToolArticleQuery<'a> {
    fts: Option<String>,
    feed_id: Option<i64>,
    folder_id: Option<i64>,
    tag_id: Option<i64>,
    unread_only: bool,
    starred_only: bool,
    read_later_only: bool,
    time_filter: ToolArticleTimeFilter<'a>,
    limit: i64,
}

fn query_tool_articles(
    conn: &Connection,
    q: ToolArticleQuery<'_>,
) -> AppResult<Vec<ToolArticleHit>> {
    let mut sql = String::from(TOOL_ARTICLE_HIT_SELECT);
    let mut vals: Vec<Value> = Vec::new();
    let is_fts = q.fts.is_some();
    if let Some(fts) = q.fts {
        sql.push_str(" JOIN articles_fts fts ON fts.rowid = a.id WHERE articles_fts MATCH ?");
        vals.push(Value::Text(fts));
    } else {
        sql.push_str(" WHERE 1 = 1");
    }
    if let Some(fid) = q.feed_id {
        sql.push_str(" AND a.feed_id = ?");
        vals.push(Value::Integer(fid));
    }
    if let Some(foid) = q.folder_id {
        let cte = folder_subtree_cte_sql("?");
        sql.push_str(&format!(" AND f.folder_id IN ({cte})"));
        vals.push(Value::Integer(foid));
    }
    if let Some(tid) = q.tag_id {
        sql.push_str(" AND EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.tag_id = ?)");
        vals.push(Value::Integer(tid));
    }
    if q.unread_only {
        sql.push_str(" AND a.is_read = 0");
    }
    if q.starred_only {
        sql.push_str(" AND a.is_starred = 1");
    }
    if q.read_later_only {
        sql.push_str(" AND a.read_later = 1");
    }
    match q.time_filter {
        ToolArticleTimeFilter::RelativeDays(days) => {
            if let Some(d) = days.filter(|&d| d > 0) {
                sql.push_str(
                    " AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', ?)",
                );
                vals.push(Value::Text(format!("-{d} days")));
            }
        }
        ToolArticleTimeFilter::Window { days, until_utc } => {
            let d = days.clamp(1, 30);
            sql.push_str(
                " AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime(?, ?)
                  AND datetime(COALESCE(a.published_at, a.fetched_at)) <= datetime(?)",
            );
            vals.push(Value::Text(until_utc.to_string()));
            vals.push(Value::Text(format!("-{d} days")));
            vals.push(Value::Text(until_utc.to_string()));
        }
    }
    if is_fts {
        sql.push_str(" ORDER BY fts.rank LIMIT ?");
    } else {
        sql.push_str(
            " ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC LIMIT ?",
        );
    }
    vals.push(Value::Integer(q.limit));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(vals), row_to_tool_article_hit)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[allow(clippy::too_many_arguments)]
pub fn tool_search_articles(
    conn: &Connection,
    query: &str,
    feed_id: Option<i64>,
    folder_id: Option<i64>,
    tag_id: Option<i64>,
    unread_only: bool,
    starred_only: bool,
    read_later_only: bool,
    days: Option<i64>,
    limit: i64,
) -> AppResult<Vec<ToolArticleHit>> {
    let fts = fts_query(query, true);
    if query.trim().is_empty() || fts.trim_matches('"').trim().is_empty() {
        return tool_list_recent_articles(
            conn,
            feed_id,
            folder_id,
            tag_id,
            unread_only,
            starred_only,
            read_later_only,
            days,
            limit,
        );
    }
    query_tool_articles(
        conn,
        ToolArticleQuery {
            fts: Some(fts),
            feed_id,
            folder_id,
            tag_id,
            unread_only,
            starred_only,
            read_later_only,
            time_filter: ToolArticleTimeFilter::RelativeDays(days),
            limit: limit.clamp(1, 30),
        },
    )
}

#[allow(clippy::too_many_arguments)]
pub fn tool_list_recent_articles(
    conn: &Connection,
    feed_id: Option<i64>,
    folder_id: Option<i64>,
    tag_id: Option<i64>,
    unread_only: bool,
    starred_only: bool,
    read_later_only: bool,
    days: Option<i64>,
    limit: i64,
) -> AppResult<Vec<ToolArticleHit>> {
    query_tool_articles(
        conn,
        ToolArticleQuery {
            fts: None,
            feed_id,
            folder_id,
            tag_id,
            unread_only,
            starred_only,
            read_later_only,
            time_filter: ToolArticleTimeFilter::RelativeDays(days),
            limit: limit.clamp(1, 40),
        },
    )
}

/// Like [`tool_list_recent_articles`], but anchored to an explicit UTC upper
/// bound `until_utc` (`YYYY-MM-DD HH:MM:SS` or RFC3339) so missed-day backfill
/// queries articles from `[until_utc - days, until_utc]`.
#[allow(clippy::too_many_arguments)]
pub fn tool_list_articles_window(
    conn: &Connection,
    feed_id: Option<i64>,
    folder_id: Option<i64>,
    unread_only: bool,
    starred_only: bool,
    days: i64,
    until_utc: &str,
    limit: i64,
) -> AppResult<Vec<ToolArticleHit>> {
    query_tool_articles(
        conn,
        ToolArticleQuery {
            fts: None,
            feed_id,
            folder_id,
            tag_id: None,
            unread_only,
            starred_only,
            read_later_only: false,
            time_filter: ToolArticleTimeFilter::Window { days, until_utc },
            limit: limit.clamp(1, 40),
        },
    )
}

pub fn tool_search_highlights(
    conn: &Connection,
    query: Option<&str>,
    limit: i64,
) -> AppResult<Vec<ToolHighlightHit>> {
    let q = query.map(str::trim).filter(|s| !s.is_empty());
    let (sql, vals): (&str, Vec<Value>) = if let Some(needle) = q {
        let lower_needle = needle.to_lowercase();
        (
            "SELECT h.id, h.article_id, a.title, f.title, h.quote, h.note, h.created_at
             FROM highlights h
             JOIN articles a ON a.id = h.article_id
             JOIN feeds f ON f.id = a.feed_id
             WHERE instr(unicode_lower(h.quote), ?1) > 0
                OR instr(unicode_lower(h.note), ?1) > 0
                OR instr(unicode_lower(a.title), ?1) > 0
             ORDER BY h.created_at DESC, h.id DESC
             LIMIT ?2",
            vec![
                Value::Text(lower_needle),
                Value::Integer(limit.clamp(1, 30)),
            ],
        )
    } else {
        (
            "SELECT h.id, h.article_id, a.title, f.title, h.quote, h.note, h.created_at
             FROM highlights h
             JOIN articles a ON a.id = h.article_id
             JOIN feeds f ON f.id = a.feed_id
             ORDER BY h.created_at DESC, h.id DESC
             LIMIT ?1",
            vec![Value::Integer(limit.clamp(1, 30))],
        )
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt
        .query_map(params_from_iter(vals), |r| {
            Ok(ToolHighlightHit {
                id: r.get(0)?,
                article_id: r.get(1)?,
                article_title: r.get(2)?,
                feed_title: r.get(3)?,
                quote: r.get(4)?,
                note: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ── AI Deduplication ─────────────────────────────────────────────────────────

/// One unread "standard" article inside the dedup window — a Stage-0
/// candidate. Carries everything the pipeline needs: the identity/snapshot
/// fields the merged digest cites (`feed_title`, `title`, `url`,
/// `published_at`), the raw bodies the Stage-2 prompt and image extraction
/// read, and the `folder_id` used to pick the merged article's home feed.
///
/// Maximum number of characters projected from `articles.body_text` for Stage 1
/// dedup clustering. Larger than both `dedup::STAGE1_LEAD_CHARS` (240) and
/// `dedup::STAGE1_AMBIGUOUS_LEAD_CHARS` (480), so the bounded projection can
/// serve either batch lead budget without truncating it.
pub const DEDUP_STAGE1_LEAD_PREFIX_CHARS: usize = 512;

/// Scan-time identity tuple pinned for a dedup candidate so Stage 2 hydration
/// and [`commit_dedup_cluster`] reject any row whose id, guid, or feed was
/// recycled or replaced mid-run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DedupSourceIdentity {
    pub id: i64,
    pub guid: String,
    pub feed_id: i64,
    pub feed_url: String,
}

/// Lightweight Stage 1 candidate projection: carries only the metadata,
/// scan-time identity, and bounded `body_text` lead needed for Stage 1
/// clustering — never `content_html`, `extracted_html`, `summary`, `image_url`,
/// or unbounded `body_text`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DedupStage1Candidate {
    pub id: i64,
    pub guid: String,
    pub feed_id: i64,
    pub feed_url: String,
    pub feed_title: String,
    pub title: String,
    pub effective_date: String,
    pub lead: String,
}

impl DedupStage1Candidate {
    pub fn identity(&self) -> DedupSourceIdentity {
        DedupSourceIdentity {
            id: self.id,
            guid: self.guid.clone(),
            feed_id: self.feed_id,
            feed_url: self.feed_url.clone(),
        }
    }

    pub fn into_identity(self) -> DedupSourceIdentity {
        DedupSourceIdentity {
            id: self.id,
            guid: self.guid,
            feed_id: self.feed_id,
            feed_url: self.feed_url,
        }
    }
}

impl From<&DedupCandidateRow> for DedupStage1Candidate {
    fn from(row: &DedupCandidateRow) -> Self {
        // Trim *all* leading Unicode whitespace before bounding: the Stage 1
        // prompt also calls `.trim()` on the lead, and an ambiguous batch uses
        // up to 480 chars — leaving whitespace for that later trim would
        // silently shorten the lead below the intended budget.
        let lead = row
            .body_text
            .trim_start()
            .chars()
            .take(DEDUP_STAGE1_LEAD_PREFIX_CHARS)
            .collect();
        Self {
            id: row.id,
            guid: row.guid.clone(),
            feed_id: row.feed_id,
            feed_url: row.feed_url.clone(),
            feed_title: row.feed_title.clone(),
            title: row.title.clone(),
            effective_date: row.effective_date.clone(),
            lead,
        }
    }
}

/// `Clone` so a Stage-2 task can take its cluster's own subset of the run's
/// candidate list without borrowing the whole run's slice.
#[derive(Clone)]
pub struct DedupCandidateRow {
    pub id: i64,
    /// The article's `guid` at scan time. [`commit_dedup_cluster`] pairs row
    /// id + (feed_id, guid) + the feed's URL as the source's identity: SQLite
    /// row ids are not `AUTOINCREMENT` and feed ids are recycled too, so no
    /// single id must ever pass the commit-time check alone.
    pub guid: String,
    pub feed_id: i64,
    /// The feed's `feed_url` at scan time — a recycled `feeds.id` carrying a
    /// different URL means the source feed itself was replaced mid-run.
    pub feed_url: String,
    pub folder_id: Option<i64>,
    pub feed_title: String,
    pub title: String,
    pub url: Option<String>,
    pub published_at: Option<String>,
    /// `datetime(COALESCE(published_at, fetched_at))` — the same normalised
    /// effective date the article list sorts by.
    pub effective_date: String,
    pub content_html: Option<String>,
    pub extracted_html: Option<String>,
    pub summary: Option<String>,
    pub body_text: String,
    pub image_url: Option<String>,
}

impl DedupCandidateRow {
    pub fn matches_identity(&self, expected: &DedupSourceIdentity) -> bool {
        self.id == expected.id
            && self.guid == expected.guid
            && self.feed_id == expected.feed_id
            && self.feed_url == expected.feed_url
    }
}

fn map_dedup_candidate_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DedupCandidateRow> {
    Ok(DedupCandidateRow {
        id: r.get(0)?,
        guid: r.get(1)?,
        feed_id: r.get(2)?,
        feed_url: r.get(3)?,
        folder_id: r.get(4)?,
        feed_title: r.get(5)?,
        title: r.get(6)?,
        url: r.get(7)?,
        published_at: r.get(8)?,
        effective_date: r.get(9)?,
        content_html: r.get(10)?,
        extracted_html: r.get(11)?,
        summary: r.get(12)?,
        body_text: r.get(13)?,
        image_url: r.get(14)?,
    })
}

/// Lightweight Stage 1 candidate query: applies the exact same `article_filter`,
/// `article_kind = 'standard'`, time window, ordering, and `limit` predicates
/// as [`list_dedup_candidates`], but projects only metadata and a bounded prefix
/// of `body_text` (`DEDUP_STAGE1_LEAD_PREFIX_CHARS` chars after leading ASCII
/// whitespace trim) — zero full-body columns.
pub fn list_dedup_stage1_candidates(
    conn: &Connection,
    query: &ArticleQuery,
    window_hours: i64,
    limit: i64,
) -> AppResult<Vec<DedupStage1Candidate>> {
    let (where_clauses, mut binds) = article_filter(conn, query, true);
    let modifier = format!("-{window_hours} hours");
    let sql = format!(
        "SELECT a.id, a.guid, a.feed_id, f.feed_url, f.title, a.title,
                datetime(COALESCE(a.published_at, a.fetched_at)) AS effective_date,
                SUBSTR(LTRIM(a.body_text, ' ' || char(9, 10, 13)), 1, {lead_prefix})
         FROM articles a JOIN feeds f ON f.id = a.feed_id
         WHERE {clauses}
           AND a.article_kind = 'standard'
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', ?)
         ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC
         LIMIT ?",
        lead_prefix = DEDUP_STAGE1_LEAD_PREFIX_CHARS,
        clauses = where_clauses.join(" AND "),
    );
    let mut stmt = conn.prepare(&sql)?;
    binds.push(Value::Text(modifier));
    binds.push(Value::Integer(limit));
    let rows = stmt
        .query_map(params_from_iter(binds), |r| {
            Ok(DedupStage1Candidate {
                id: r.get(0)?,
                guid: r.get(1)?,
                feed_id: r.get(2)?,
                feed_url: r.get(3)?,
                feed_title: r.get(4)?,
                title: r.get(5)?,
                effective_date: r.get(6)?,
                lead: r.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Stage 2 batch hydration: loads full [`DedupCandidateRow`] records for a
/// deduplicated list of shortlisted `article_ids` in a single `WHERE a.id IN (...)`
/// query (chunked by [`ID_CHUNK`] if the list ever exceeds SQLite bind limits).
/// Only still-unread `standard` articles are returned; callers also verify each
/// row against its Stage 1 scan-time [`DedupSourceIdentity`].
pub fn load_dedup_candidates_by_ids(
    conn: &Connection,
    article_ids: &[i64],
) -> AppResult<HashMap<i64, DedupCandidateRow>> {
    if article_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut seen = HashSet::with_capacity(article_ids.len());
    let mut unique_ids = Vec::with_capacity(article_ids.len());
    for &id in article_ids {
        if seen.insert(id) {
            unique_ids.push(id);
        }
    }
    let mut out = HashMap::with_capacity(unique_ids.len());
    for chunk in unique_ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT a.id, a.guid, a.feed_id, f.feed_url, f.folder_id, f.title, a.title, a.url,
                    a.published_at,
                    datetime(COALESCE(a.published_at, a.fetched_at)) AS effective_date,
                    a.content_html, a.extracted_html, a.summary, a.body_text, a.image_url
             FROM articles a JOIN feeds f ON f.id = a.feed_id
             WHERE a.id IN ({placeholders})
               AND a.is_read = 0
               AND a.article_kind = 'standard'"
        );
        let mut stmt = conn.prepare(&sql)?;
        let binds: Vec<Value> = chunk.iter().map(|&id| Value::Integer(id)).collect();
        let rows = stmt.query_map(params_from_iter(binds), map_dedup_candidate_row)?;
        for row in rows {
            let row = row?;
            out.insert(row.id, row);
        }
    }
    Ok(out)
}

/// The unread standard articles `query` selects, newest-first, restricted to
/// the dedup window and capped at `limit`.
///
/// Hard-filters `article_kind = 'standard'` so an AI-merged digest is never a
/// candidate (no recursive re-merging of previous runs' output), and forces
/// the unread filter — dedup only ever folds unread noise.
pub fn list_dedup_candidates(
    conn: &Connection,
    query: &ArticleQuery,
    window_hours: i64,
    limit: i64,
) -> AppResult<Vec<DedupCandidateRow>> {
    let (where_clauses, binds) = article_filter(conn, query, true);
    let modifier = format!("-{window_hours} hours");
    let sql = format!(
        "SELECT a.id, a.guid, a.feed_id, f.feed_url, f.folder_id, f.title, a.title, a.url,
                a.published_at,
                datetime(COALESCE(a.published_at, a.fetched_at)) AS effective_date,
                a.content_html, a.extracted_html, a.summary, a.body_text, a.image_url
         FROM articles a JOIN feeds f ON f.id = a.feed_id
         WHERE {clauses}
           AND a.article_kind = 'standard'
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', ?)
         ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC
         LIMIT ?",
        clauses = where_clauses.join(" AND "),
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut binds = binds;
    binds.push(Value::Text(modifier));
    binds.push(Value::Integer(limit));
    let rows = stmt
        .query_map(params_from_iter(binds), map_dedup_candidate_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Find (or create) the hidden per-folder / global virtual feed that holds
/// AI-merged digests, returning its `feeds.id`.
///
/// `folder_id = Some(fid)` scopes the source to one sidebar folder
/// (`papr-internal://ai-dedup/folder/{fid}`); `None` is the cross-folder /
/// no-folder global source (`papr-internal://ai-dedup/global`). An existing
/// row is re-pointed and retitled first: the folder may have been deleted and
/// its id reused, or the UI language switched, and a stale orphan virtual
/// source would otherwise keep the old (or wrong-folder) identity forever.
pub fn ensure_dedup_virtual_feed(
    conn: &Connection,
    folder_id: Option<i64>,
    title: &str,
) -> AppResult<i64> {
    let feed_url = match folder_id {
        Some(fid) => format!("papr-internal://ai-dedup/folder/{fid}"),
        None => "papr-internal://ai-dedup/global".to_string(),
    };
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM feeds WHERE feed_url = ?1",
            params![feed_url],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        conn.execute(
            "UPDATE feeds SET folder_id = ?2, title = ?3 WHERE id = ?1",
            params![id, folder_id, title],
        )?;
        return Ok(id);
    }
    // `refresh_interval_min = 525600` is the "never auto-refresh" sentinel
    // (`REFRESH_OFF_MINUTES`) — the virtual source has no feed document to poll.
    conn.execute(
        "INSERT INTO feeds(feed_url, title, folder_id, source_type, refresh_interval_min)
         VALUES (?1, ?2, ?3, 'ai_dedup', 525600)",
        params![feed_url, title, folder_id],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Record the start of a dedup run (status `running`) for provenance and undo.
pub fn create_dedup_run(
    conn: &Connection,
    run_id: &str,
    scope_kind: &str,
    scope_id: Option<i64>,
    window_hours: i64,
    candidate_count: usize,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO dedup_runs(id, scope_kind, scope_id, window_hours, candidate_count, status)
         VALUES (?1, ?2, ?3, ?4, ?5, 'running')",
        params![
            run_id,
            scope_kind,
            scope_id,
            window_hours,
            candidate_count as i64
        ],
    )?;
    Ok(())
}

/// Finalise a dedup run: its terminal `status` (`completed` / `cancelled` /
/// `failed`, plus `undone` written by [`undo_dedup_run`]) plus the cluster /
/// source tallies shown by any future audit. Only transitions a run out of
/// `running` — a terminal state (in particular `undone`) is never overwritten,
/// so a late finish cannot resurrect an undone run. Error paths that abort
/// before any cluster lands write `failed` here so no run is stuck in
/// `running` forever.
pub fn finish_dedup_run(
    conn: &Connection,
    run_id: &str,
    status: &str,
    cluster_count: usize,
    merged_source_count: usize,
) -> AppResult<()> {
    conn.execute(
        "UPDATE dedup_runs
         SET status = ?2, cluster_count = ?3, merged_source_count = ?4
         WHERE id = ?1 AND status = 'running'",
        params![
            run_id,
            status,
            cluster_count as i64,
            merged_source_count as i64
        ],
    )?;
    Ok(())
}

/// Everything [`commit_dedup_cluster`] needs to atomically land one merged
/// digest: the article content, its cluster metadata, the scope that decides
/// its home feed, and the ordered original sources.
pub struct CommitDedupCluster {
    pub run_id: String,
    /// 1-based position within the run — part of the deterministic `guid`.
    pub cluster_index: usize,
    /// The scope the run was started from (drives the home-feed decision and
    /// tag inheritance).
    pub query: ArticleQuery,
    /// The merged article's title (also stored as `dedup_merges.cluster_title`).
    pub title: String,
    /// Why these articles were clustered (Stage 1's one-phrase reason).
    pub reason: String,
    /// The newest source's publish time — the digest's effective date.
    pub published_at: Option<String>,
    pub content_html: String,
    pub summary: Option<String>,
    pub body_text: String,
    pub image_url: Option<String>,
    /// Sidebar label of the hidden virtual source when one is needed.
    pub virtual_feed_title: String,
    /// The original articles folded in, in citation order (`SRC_1..SRC_N`).
    pub sources: Vec<DedupCandidateRow>,
}

/// Atomically land one merged cluster: insert the `ai_merged` article (+ FTS),
/// record its provenance, mark exactly this cluster's originals read (with
/// FreshRSS sync queueing aligned with `mark_all_read`), inherit the tag when
/// the scope was a tag view, and return the new article id. Any failure rolls
/// the whole cluster back — a cancelled run leaves untouched clusters unread.
///
/// Guards checked inside the write transaction (coded errors the command maps
/// to a silent skip, not a failure):
/// - `dedupRunNotRunning`: the run was undone (or finished) while this
///   cluster was synthesising — an undo is final, no digest may land after it;
/// - `dedupSourceNotUnread`: a source no longer matches its scan-time
///   identity (row id + guid) or was read by the user during synthesis — the
///   whole cluster is skipped so undo never overrides user read-state.
pub fn commit_dedup_cluster(conn: &Connection, params: &CommitDedupCluster) -> AppResult<i64> {
    let tx = conn.unchecked_transaction()?;

    // 0. Run status: only a still-`running` run accepts new digests. The
    //    guard is what makes `undo_dedup_run` final against clusters still in
    //    flight, and `finish_dedup_run` never overwrites a terminal state.
    let run_status: Option<String> = tx
        .query_row(
            "SELECT status FROM dedup_runs WHERE id = ?1",
            params![params.run_id],
            |r| r.get(0),
        )
        .optional()?;
    if run_status.as_deref() != Some("running") {
        return Err(AppError::code("dedupRunNotRunning"));
    }

    // 0b. Every source must still be the exact article that was clustered —
    //     row id + (feed_id, guid) + the feed's URL, all snapshot at scan
    //     time — and still unread. Row ids are not AUTOINCREMENT, guids are
    //     only unique per feed, and `feeds.id` is recycled as well: a feed
    //     deleted and replaced mid-run can hand its numeric id to an
    //     unrelated source, so the feed URL is pinned too. A drifted row, a
    //     replaced feed, or a manual read during synthesis skips the cluster
    //     instead of folding wrong / user-touched articles into the merge
    //     (which would let undo trample the user's own read state).
    {
        let mut stmt = tx.prepare(
            "SELECT COUNT(*) FROM articles a JOIN feeds f ON f.id = a.feed_id
             WHERE a.id = ?1 AND a.feed_id = ?2 AND a.guid = ?3 AND f.feed_url = ?4
               AND a.is_read = 0 AND a.article_kind = 'standard'",
        )?;
        for src in &params.sources {
            let n: i64 = stmt
                .query_row(params![src.id, src.feed_id, src.guid, src.feed_url], |r| {
                    r.get(0)
                })?;
            if n != 1 {
                return Err(AppError::code("dedupSourceNotUnread"));
            }
        }
    }

    // 1. Decide the digest's home feed. A single-feed scope hangs it on that
    //    feed directly (`url IS NULL` keeps it immune to sync reconciliation
    //    and it unsubscribes cleanly with the feed); anything else lands in
    //    the scope's folder virtual source, or the global one when the
    //    cluster's originals span folders (or none).
    let feed_id = match &params.query {
        ArticleQuery::Feed(fid) => *fid,
        ArticleQuery::Folder(fid) => {
            ensure_dedup_virtual_feed(&tx, Some(*fid), &params.virtual_feed_title)?
        }
        ArticleQuery::All
        | ArticleQuery::Unread
        | ArticleQuery::Tag(_)
        | ArticleQuery::Topic(_) => {
            let first = params.sources.first().and_then(|s| s.folder_id);
            let shared_folder =
                first.is_some() && params.sources.iter().all(|s| s.folder_id == first);
            if shared_folder {
                ensure_dedup_virtual_feed(&tx, first, &params.virtual_feed_title)?
            } else {
                ensure_dedup_virtual_feed(&tx, None, &params.virtual_feed_title)?
            }
        }
        // The command layer refuses these scopes before any work starts.
        ArticleQuery::Starred
        | ArticleQuery::ReadLater
        | ArticleQuery::AiDedup
        | ArticleQuery::SavedView(_) => {
            return Err(AppError::code("dedupUnsupportedScope"));
        }
    };

    // 2. The merged article row itself: `url = NULL` (reader-internal digest,
    //    never re-fetched or extracted), `article_kind = 'ai_merged'`.
    let guid = format!("ai-dedup:{}:{}", params.run_id, params.cluster_index);
    tx.execute(
        "INSERT INTO articles
            (feed_id, guid, url, title, author, summary, content_html, body_text,
             image_url, published_at, is_read, article_kind)
         VALUES (?1, ?2, NULL, ?3, NULL, ?4, ?5, ?6, ?7, ?8, 0, 'ai_merged')",
        params![
            feed_id,
            guid,
            params.title,
            params.summary,
            params.content_html,
            params.body_text,
            params.image_url,
            params.published_at,
        ],
    )?;
    let merged_id = tx.last_insert_rowid();

    // 3. Full-text indexes, so ⌘K search covers the merged body in both the
    //    Porter and the CJK trigram table.
    sync_article_fts(&tx, merged_id, &params.title, &params.body_text)?;

    // 4. Tag-scope inheritance: a digest produced in tag view carries the tag.
    //
    //    Deliberately NOT inherited here: the source articles' `topic_articles`
    //    memberships. A digest is a synthesized document, not its originals —
    //    its tags, title and body are different, so a copied score / source /
    //    matched_tag would describe text the row does not contain. Topic
    //    membership stays the matcher's decision (`topic_candidate_articles`
    //    and `match_single_article_all_topics` both exclude `ai_merged`), and
    //    the digests live in the AI-dedup view instead of the swimlanes. This
    //    is recorded intent, not a missed copy (PR #38 review).
    if let ArticleQuery::Tag(tid) = &params.query {
        tx.execute(
            "INSERT OR IGNORE INTO article_tags(article_id, tag_id) VALUES (?1, ?2)",
            params![merged_id, tid],
        )?;
    }

    // 5-6. Provenance: the merge row and the per-source snapshots (title /
    //      feed / url / date survive the original's later deletion).
    tx.execute(
        "INSERT INTO dedup_merges(run_id, merged_article_id, cluster_title, reason)
         VALUES (?1, ?2, ?3, ?4)",
        params![params.run_id, merged_id, params.title, params.reason],
    )?;
    let merge_id = tx.last_insert_rowid();
    let mut marked_read: Vec<i64> = Vec::new();
    for (idx, src) in params.sources.iter().enumerate() {
        tx.execute(
            "INSERT INTO dedup_merge_sources
                (merge_id, source_article_id, position, source_title, source_feed_title,
                 source_url, source_published_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                merge_id,
                src.id,
                (idx + 1) as i64,
                src.title,
                src.feed_title,
                src.url,
                src.published_at,
            ],
        )?;
        // 7. Mark exactly this cluster's originals read.
        tx.execute(
            "UPDATE articles SET is_read = 1 WHERE id = ?1",
            params![src.id],
        )?;
        marked_read.push(src.id);
    }
    // FreshRSS sync queueing for every newly-read original — unconditionally
    // per id (never `remote_id IS NOT NULL`): a freshly fetched article has no
    // remote id until the next pull matches it, and `take_sync_queue` defers
    // those entries exactly like `mark_all_read` does. Skipping the queue here
    // would let the next sync revert the read state.
    if is_freshrss_connected(&tx) {
        for id in &marked_read {
            tx.execute(
                "INSERT INTO sync_queue(article_id, field, value) VALUES (?1, 'read', 1)
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 1",
                params![id],
            )?;
        }
    }

    tx.commit()?;
    Ok(merged_id)
}

fn restore_articles_and_enqueue_sync(tx: &rusqlite::Transaction<'_>, ids: &[i64]) -> AppResult<()> {
    for id in ids {
        tx.execute("UPDATE articles SET is_read = 0 WHERE id = ?1", params![id])?;
    }
    if is_freshrss_connected(tx) {
        for id in ids {
            tx.execute(
                "INSERT INTO sync_queue(article_id, field, value) VALUES (?1, 'read', 0)
                 ON CONFLICT(article_id, field) DO UPDATE SET value = 0",
                params![id],
            )?;
        }
    }
    Ok(())
}

/// Undo one merge: delete the digest and restore its originals to unread.
/// Restores *before* deleting — the provenance rows cascade away with the
/// merged article, so the source ids must be collected first.
pub fn undo_dedup_merge(conn: &Connection, merged_article_id: i64) -> AppResult<UndoDedupResult> {
    let tx = conn.unchecked_transaction()?;
    let restored: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT ms.source_article_id
             FROM dedup_merges dm
             JOIN dedup_merge_sources ms ON ms.merge_id = dm.id
             WHERE dm.merged_article_id = ?1
               AND ms.source_article_id IS NOT NULL
               AND EXISTS (SELECT 1 FROM articles a WHERE a.id = ms.source_article_id)",
        )?;
        let rows = stmt
            .query_map(params![merged_article_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    restore_articles_and_enqueue_sync(&tx, &restored)?;
    let removed = tx.execute(
        "DELETE FROM articles WHERE id = ?1 AND article_kind = 'ai_merged'",
        params![merged_article_id],
    )?;
    tx.commit()?;
    Ok(UndoDedupResult {
        removed_merged_count: removed,
        restored_article_ids: restored,
    })
}

/// Undo a whole run: delete every digest it produced and restore all of their
/// originals to unread.
///
/// Ordering inside the transaction is load-bearing: the merged ids and the
/// surviving source ids must be queried *before* the deletes, because removing
/// a merged article cascades (`ON DELETE CASCADE`) through `dedup_merges` into
/// `dedup_merge_sources`, erasing the provenance this undo reads.
pub fn undo_dedup_run(conn: &Connection, run_id: &str) -> AppResult<UndoDedupResult> {
    let tx = conn.unchecked_transaction()?;
    // 1. Every digest this run produced (even if its article row vanished).
    let merged_ids: Vec<i64> = {
        let mut stmt =
            tx.prepare("SELECT merged_article_id FROM dedup_merges WHERE run_id = ?1")?;
        let rows = stmt
            .query_map(params![run_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    // 2. Every original still in the library, deduplicated across clusters.
    let restored: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT ms.source_article_id
             FROM dedup_merge_sources ms
             JOIN dedup_merges dm ON dm.id = ms.merge_id
             JOIN articles a ON a.id = ms.source_article_id
             WHERE dm.run_id = ?1 AND ms.source_article_id IS NOT NULL",
        )?;
        let rows = stmt
            .query_map(params![run_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    // 3. Restore unread + queue the sync before the deletes cascade.
    restore_articles_and_enqueue_sync(&tx, &restored)?;
    // 4. Delete the digests — `article_kind` guard makes a wrong id a no-op.
    let mut removed = 0usize;
    for id in &merged_ids {
        removed += tx.execute(
            "DELETE FROM articles WHERE id = ?1 AND article_kind = 'ai_merged'",
            params![id],
        )?;
    }
    // 5. Terminal run status.
    tx.execute(
        "UPDATE dedup_runs SET status = 'undone' WHERE id = ?1",
        params![run_id],
    )?;
    tx.commit()?;
    Ok(UndoDedupResult {
        removed_merged_count: removed,
        restored_article_ids: restored,
    })
}

/// Shared protection predicate for bulk/automatic AI-merged digest cleanup:
/// never auto-delete digests that the user has starred, saved for read-later,
/// highlighted, or pinned as a topic milestone.
const UNPROTECTED_DEDUP_DIGEST_WHERE: &str = "article_kind = 'ai_merged'
       AND is_starred = 0
       AND read_later = 0
       AND NOT EXISTS (SELECT 1 FROM highlights WHERE article_id = articles.id)
       AND NOT EXISTS (SELECT 1 FROM topic_milestones WHERE article_id = articles.id)";

/// Prune finished/non-running `dedup_runs` rows that no longer have any
/// surviving `dedup_merges` referencing them. Active (`status = 'running'`)
/// runs are never touched so in-flight dedup jobs cannot be disrupted.
fn prune_orphaned_dedup_runs(tx: &rusqlite::Transaction<'_>) -> AppResult<usize> {
    Ok(tx.execute(
        "DELETE FROM dedup_runs
         WHERE status <> 'running'
           AND NOT EXISTS (SELECT 1 FROM dedup_merges dm WHERE dm.run_id = dedup_runs.id)",
        [],
    )?)
}

/// Permanently delete a single AI-merged digest article (`article_kind = 'ai_merged'`).
///
/// Unlike [`undo_dedup_merge`], deleting a digest intentionally leaves its
/// original source articles untouched (`is_read = 1`, never deleting originals
/// or their stars/highlights). Because [`list_dedup_candidates`] only selects
/// unread standard articles (`is_read = 0 AND article_kind = 'standard'`),
/// deleting a digest will not cause subsequent AI dedup runs to re-merge the
/// same old originals.
///
/// Deleting the digest cascades (`ON DELETE CASCADE`) through `dedup_merges`,
/// `dedup_merge_sources`, `article_embeddings`, `article_tags`, `highlights`,
/// and fires the FTS delete triggers (`articles_fts_ad`,
/// `articles_fts_trigram_ad`). Orphaned non-running `dedup_runs` rows are also
/// pruned inside the same transaction.
pub fn delete_dedup_digest(conn: &Connection, merged_article_id: i64) -> AppResult<usize> {
    let tx = conn.unchecked_transaction()?;
    let removed = tx.execute(
        "DELETE FROM articles WHERE id = ?1 AND article_kind = 'ai_merged'",
        params![merged_article_id],
    )?;
    if removed > 0 {
        prune_orphaned_dedup_runs(&tx)?;
    }
    tx.commit()?;
    Ok(removed)
}

/// Bulk-clean AI-merged digest articles according to `mode`, always preserving
/// starred, read-later, highlighted, and topic-milestone-pinned digests.
///
/// - [`DedupCleanupMode::Read`]: removes unprotected read digests (`is_read = 1`).
/// - [`DedupCleanupMode::Expired`]: removes unprotected digests older than
///   `days` (if `days` is `None` or `<= 0`, returns an empty no-op). When
///   `read_only` is `true`, only read expired digests are removed.
/// - [`DedupCleanupMode::All`]: removes all unprotected digests regardless of
///   read status or age.
///
/// Like [`delete_dedup_digest`], source articles remain `is_read = 1` and are
/// never deleted or re-queued for deduplication.
pub fn cleanup_dedup_digests(
    conn: &Connection,
    mode: DedupCleanupMode,
    days: Option<i64>,
    read_only: bool,
) -> AppResult<DedupCleanupResult> {
    let (where_sql, modifier) = match mode {
        DedupCleanupMode::Read => (
            format!("{UNPROTECTED_DEDUP_DIGEST_WHERE} AND is_read = 1"),
            None,
        ),
        DedupCleanupMode::Expired => {
            let Some(d) = days.filter(|&d| d > 0) else {
                return Ok(DedupCleanupResult::default());
            };
            let read_clause = if read_only { " AND is_read = 1" } else { "" };
            (
                format!(
                    "{UNPROTECTED_DEDUP_DIGEST_WHERE}{read_clause}
                     AND datetime(COALESCE(published_at, fetched_at)) < datetime('now', ?1)"
                ),
                Some(format!("-{d} days")),
            )
        }
        DedupCleanupMode::All => (UNPROTECTED_DEDUP_DIGEST_WHERE.to_string(), None),
    };

    let tx = conn.unchecked_transaction()?;
    let ids: Vec<i64> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT id FROM articles WHERE {where_sql} ORDER BY id ASC"
        ))?;
        let rows = if let Some(ref m) = modifier {
            stmt.query_map(params![m], |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            stmt.query_map([], |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        rows
    };

    if ids.is_empty() {
        tx.commit()?;
        return Ok(DedupCleanupResult::default());
    }

    let removed = if let Some(ref m) = modifier {
        tx.execute(
            &format!("DELETE FROM articles WHERE {where_sql}"),
            params![m],
        )?
    } else {
        tx.execute(&format!("DELETE FROM articles WHERE {where_sql}"), [])?
    };

    if removed > 0 {
        prune_orphaned_dedup_runs(&tx)?;
    }
    tx.commit()?;

    Ok(DedupCleanupResult {
        removed_count: removed,
        removed_article_ids: ids,
    })
}

/// Summary counts of AI-merged digest articles currently in the library.
pub fn dedup_digest_stats(conn: &Connection) -> AppResult<DedupDigestStats> {
    let stats = conn.query_row(
        "SELECT
             COUNT(*),
             COALESCE(SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN is_read = 1 THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE
                 WHEN is_starred = 1
                   OR read_later = 1
                   OR EXISTS (SELECT 1 FROM highlights WHERE article_id = articles.id)
                   OR EXISTS (SELECT 1 FROM topic_milestones WHERE article_id = articles.id)
                 THEN 1 ELSE 0 END), 0)
         FROM articles
         WHERE article_kind = 'ai_merged'",
        [],
        |r| {
            Ok(DedupDigestStats {
                total: r.get(0)?,
                unread: r.get(1)?,
                read: r.get(2)?,
                protected: r.get(3)?,
            })
        },
    )?;
    Ok(stats)
}

// ─────────────────────────── AI triage (PR-03) ───────────────────────────

/// One article's result ready to persist. `ai_tags` carries display strings;
/// the normalized lookup rows are passed alongside in `upsert_article_triage_with_matcher`.
pub struct NewArticleTriage<'a> {
    pub status: &'a str,
    pub base_score: Option<f64>,
    pub interest_delta: f64,
    pub final_score: Option<f64>,
    pub ai_tags: Vec<String>,
    pub reason: &'a str,
    pub model_used: &'a str,
}

/// Persist one triage result and replace the article's tag rows, atomically,
/// reusing a preloaded [`crate::topics::TopicBatchMatcher`] and updating its
/// in-memory tag document frequencies as `article_ai_tags` is replaced so
/// `broad_seeds` stays identical to per-article database scans. Never touches
/// `articles.is_read` — that is the core Anti-FOMO invariant.
pub fn upsert_article_triage_with_matcher(
    conn: &Connection,
    article_id: i64,
    row: &NewArticleTriage<'_>,
    tags: &[(String, String)],
    matcher: &mut crate::topics::TopicBatchMatcher,
) -> AppResult<()> {
    let tags_json = serde_json::to_string(&row.ai_tags).unwrap_or_else(|_| "[]".into());
    let old_tags: HashSet<String> = article_ai_tags(conn, article_id)?
        .into_iter()
        .map(|(norm, _)| norm)
        .collect();
    let new_tags: HashSet<String> = tags.iter().map(|(norm, _)| norm.clone()).collect();
    let mut matcher_updated = false;
    let result = savepoint(conn, "upsert_article_triage", || {
        conn.execute(
            "INSERT INTO article_triage
                 (article_id, status, base_score, interest_delta, final_score,
                  ai_tags_json, reason, model_used, user_rescued, error_code, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                     COALESCE((SELECT user_rescued FROM article_triage WHERE article_id = ?1), 0),
                     NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
             ON CONFLICT(article_id) DO UPDATE SET
                 status = CASE WHEN article_triage.user_rescued = 1
                               THEN article_triage.status ELSE excluded.status END,
                 base_score = excluded.base_score,
                 interest_delta = excluded.interest_delta,
                 final_score = CASE WHEN article_triage.user_rescued = 1
                                    THEN article_triage.final_score ELSE excluded.final_score END,
                 ai_tags_json = excluded.ai_tags_json,
                 reason = excluded.reason,
                 model_used = excluded.model_used,
                 error_code = NULL,
                 updated_at = excluded.updated_at",
            params![
                article_id,
                row.status,
                row.base_score,
                row.interest_delta,
                row.final_score,
                tags_json,
                row.reason,
                row.model_used,
            ],
        )?;
        conn.execute(
            "DELETE FROM article_ai_tags WHERE article_id = ?1",
            params![article_id],
        )?;
        let mut insert_tag = conn.prepare_cached(
            "INSERT OR REPLACE INTO article_ai_tags(article_id, tag_norm, tag_display)
             VALUES (?1, ?2, ?3)",
        )?;
        for (norm, display) in tags {
            insert_tag.execute(params![article_id, norm, display])?;
        }
        // Zero-LLM incremental topic attribution: the freshly written tags may
        // now pull the article into (or out of) any swimlane. It runs inside
        // the same savepoint because `apply_triage_results` may already have
        // added the pinned-topic +1.0 to this score: the bonus and the
        // membership that justifies it land together or not at all.
        matcher.replace_article_tags(&old_tags, &new_tags);
        matcher_updated = true;
        let _ = matcher.match_article(conn, article_id)?;
        Ok(())
    });
    if result.is_err() && matcher_updated {
        matcher.replace_article_tags(&new_tags, &old_tags);
    }
    result
}

/// Record a Fail-Open parse/model failure. The article stays fully visible in
/// every list view (no triage row would be equivalent); a rescued row is never
/// downgraded to failed.
pub fn mark_article_triage_failed(
    conn: &Connection,
    article_id: i64,
    error_code: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO article_triage
             (article_id, status, interest_delta, ai_tags_json, reason,
              model_used, user_rescued, error_code, updated_at)
         VALUES (?1, 'failed', 0.0, '[]', '', '', 0, ?2,
                 strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
         ON CONFLICT(article_id) DO UPDATE SET
             status = CASE WHEN article_triage.user_rescued = 1
                           THEN article_triage.status ELSE 'failed' END,
             error_code = CASE WHEN article_triage.user_rescued = 1
                               THEN article_triage.error_code ELSE excluded.error_code END,
             updated_at = excluded.updated_at",
        params![article_id, error_code],
    )?;
    Ok(())
}

/// The stored triage row for one article, if any.
pub fn article_triage_meta(
    conn: &Connection,
    article_id: i64,
) -> AppResult<Option<ArticleTriageMeta>> {
    conn.query_row(
        "SELECT status, base_score, interest_delta, final_score, ai_tags_json,
                reason, user_rescued
         FROM article_triage WHERE article_id = ?1",
        params![article_id],
        |r| {
            let tags_json: String = r.get(4)?;
            Ok(ArticleTriageMeta {
                status: r.get(0)?,
                base_score: r.get(1)?,
                interest_delta: r.get(2)?,
                final_score: r.get(3)?,
                ai_tags: serde_json::from_str(&tags_json).unwrap_or_default(),
                reason: r.get(5)?,
                user_rescued: r.get::<_, i64>(6)? != 0,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

/// The `(normalized, display)` tags extracted for one article.
pub fn article_ai_tags(conn: &Connection, article_id: i64) -> AppResult<Vec<(String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT tag_norm, tag_display FROM article_ai_tags
         WHERE article_id = ?1 ORDER BY rowid",
    )?;
    let rows = stmt
        .query_map(params![article_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The `(normalized, display)` tags extracted for a set of articles, keyed by
/// article id and preserving `rowid` extraction order per article.
pub fn article_ai_tags_by_ids(
    conn: &Connection,
    article_ids: &[i64],
) -> AppResult<HashMap<i64, Vec<(String, String)>>> {
    if article_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let mut seen = HashSet::with_capacity(article_ids.len());
    let unique_ids: Vec<i64> = article_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();

    let mut out: HashMap<i64, Vec<(String, String)>> = HashMap::with_capacity(unique_ids.len());
    for chunk in unique_ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT article_id, tag_norm, tag_display FROM article_ai_tags
             WHERE article_id IN ({placeholders})
             ORDER BY article_id, rowid"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params_from_iter(chunk.iter().map(|id| Value::Integer(*id))),
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )?;
        for row in rows {
            let (article_id, tag_norm, tag_display) = row?;
            out.entry(article_id)
                .or_default()
                .push((tag_norm, tag_display));
        }
    }
    Ok(out)
}

/// Add `delta` to one interest tag. New tags start at `delta`; existing
/// weights are clamped to `[lo, hi]`. `source = 'learned'` rows decay later,
/// `manual` rows never do.
pub fn bump_interest_signal(
    conn: &Connection,
    tag_norm: &str,
    tag_display: &str,
    delta: f64,
    source: &str,
    lo: f64,
    hi: f64,
) -> AppResult<()> {
    let existing: Option<(f64, String)> = conn
        .query_row(
            "SELECT weight, source FROM user_interest_signals WHERE tag_norm = ?1",
            params![tag_norm],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    // A tag the user pinned by hand is exempt from every learned bump (both
    // rescue +1.8 and dismiss -0.15): manual weight never drifts.
    if let Some((_, existing_source)) = &existing {
        if existing_source == "manual" && source == "learned" {
            return Ok(());
        }
    }
    let current = existing.map(|(weight, _)| weight).unwrap_or(0.0);
    let next = (current + delta).clamp(lo, hi);
    conn.execute(
        "INSERT INTO user_interest_signals
             (tag_norm, tag_display, weight, source, hit_count, updated_at)
         VALUES (?1, ?2, ?3, ?4, 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
         ON CONFLICT(tag_norm) DO UPDATE SET
             weight = ?3,
             tag_display = ?2,
             source = CASE WHEN user_interest_signals.source = 'manual'
                           THEN 'manual' ELSE ?4 END,
             hit_count = user_interest_signals.hit_count + 1,
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')",
        params![tag_norm, tag_display, next, source],
    )?;
    Ok(())
}

/// Learned tags decay with a 60-day half-life, so the profile tracks drifting
/// interests. Manual tags are pinned. The map value is
/// `(weight, source, age_days)`.
pub fn interest_signal_map(
    conn: &Connection,
) -> AppResult<std::collections::HashMap<String, (f64, String, f64)>> {
    let mut stmt =
        conn.prepare("SELECT tag_norm, weight, source, updated_at FROM user_interest_signals")?;
    let now = chrono::Utc::now();
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut map = std::collections::HashMap::with_capacity(rows.len());
    for (norm, weight, source, updated_at) in rows {
        let age_days = chrono::DateTime::parse_from_rfc3339(&updated_at)
            .map(|t| (now - t.with_timezone(&chrono::Utc)).num_seconds() as f64 / 86_400.0)
            .unwrap_or(0.0)
            .max(0.0);
        map.insert(norm, (weight, source, age_days));
    }
    Ok(map)
}

pub fn list_interest_signals(conn: &Connection, limit: i64) -> AppResult<Vec<InterestSignal>> {
    let mut stmt = conn.prepare(
        "SELECT tag_norm, tag_display, weight, source, hit_count, updated_at
         FROM user_interest_signals ORDER BY weight DESC, hit_count DESC LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![limit], |r| {
            Ok(InterestSignal {
                tag_norm: r.get(0)?,
                tag_display: r.get(1)?,
                weight: r.get(2)?,
                source: r.get(3)?,
                hit_count: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Insert or replace a user-authored signal (`source = 'manual'`, never decays).
pub fn upsert_manual_interest_signal(
    conn: &Connection,
    tag_norm: &str,
    tag_display: &str,
    weight: f64,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO user_interest_signals
             (tag_norm, tag_display, weight, source, hit_count, updated_at)
         VALUES (?1, ?2, ?3, 'manual', 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
         ON CONFLICT(tag_norm) DO UPDATE SET
             tag_display = ?2,
             weight = ?3,
             source = 'manual',
             hit_count = user_interest_signals.hit_count + 1,
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')",
        params![tag_norm, tag_display, weight.clamp(-3.0, 3.0)],
    )?;
    Ok(())
}

pub fn delete_interest_signal(conn: &Connection, tag_norm: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM user_interest_signals WHERE tag_norm = ?1",
        params![tag_norm],
    )?;
    Ok(())
}

pub fn clear_interest_signals(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM user_interest_signals", [])?;
    Ok(())
}

/// +0.5 when this feed's 30-day star rate is at least 20% over at least five
/// articles, else 0.0. A feed-level prior for "things I tend to keep".
pub fn feed_star_bonus(conn: &Connection, feed_id: i64) -> AppResult<f64> {
    let (total, starred): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(is_starred), 0) FROM articles
         WHERE feed_id = ?1 AND fetched_at >= datetime('now', '-30 days')",
        params![feed_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if total >= 5 && (starred as f64) / (total as f64) >= 0.2 {
        Ok(0.5)
    } else {
        Ok(0.0)
    }
}

/// 30-day feed star bonus (+0.5 when star rate >= 20% over >= 5 articles) for
/// every distinct feed that currently has at least one unread non-failed
/// triaged article, computed in one grouped SQL query.
pub fn feed_star_bonuses_for_unread(conn: &Connection) -> AppResult<HashMap<i64, f64>> {
    let mut stmt = conn.prepare(
        "SELECT a.feed_id, COUNT(*), COALESCE(SUM(a.is_starred), 0)
         FROM articles a
         WHERE a.feed_id IN (
             SELECT DISTINCT a2.feed_id
             FROM article_triage t
             JOIN articles a2 ON a2.id = t.article_id
             WHERE a2.is_read = 0 AND t.status != 'failed'
         )
         AND a.fetched_at >= datetime('now', '-30 days')
         GROUP BY a.feed_id",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut map = HashMap::with_capacity(rows.len());
    for (feed_id, total, starred) in rows {
        if total >= 5 && (starred as f64) / (total as f64) >= 0.2 {
            map.insert(feed_id, 0.5);
        }
    }
    Ok(map)
}

/// [`feed_star_bonus`] resolved through an article id.
pub fn feed_star_bonus_for_article(conn: &Connection, article_id: i64) -> AppResult<f64> {
    let feed_id: Option<i64> = conn
        .query_row(
            "SELECT feed_id FROM articles WHERE id = ?1",
            params![article_id],
            |r| r.get(0),
        )
        .optional()?;
    match feed_id {
        Some(feed_id) => feed_star_bonus(conn, feed_id),
        None => Ok(0.0),
    }
}

/// Counts behind the four filter pills. `all_visible` honours the saved-view
/// protection: starred / read-later / AI-dedup views count every row.
pub fn get_triage_counts(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
) -> AppResult<TriageCounts> {
    let protected_view = matches!(
        query,
        ArticleQuery::Starred | ArticleQuery::ReadLater | ArticleQuery::AiDedup
    );
    // One conditional aggregate reads every pill count from the same snapshot,
    // so an article cannot be reported as both `pick` and `low_review` when a
    // concurrent write flips its status between two queries.
    let visible = if protected_view {
        "1=1"
    } else {
        "(t.status IS NULL OR t.status != 'low')"
    };
    let (clauses, binds) = article_filter(conn, query, unread_only);
    let sql = format!(
        "SELECT
             COALESCE(SUM(CASE WHEN {visible} THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN t.status IN ('high', 'rescued') THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN (t.status IS NULL OR t.status = 'failed') THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN t.status = 'low' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END), 0)
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {}",
        clauses.join(" AND ")
    );
    let (all_visible, pick, untriaged, low_review, failed) =
        conn.query_row(&sql, params_from_iter(binds.iter()), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
    Ok(TriageCounts {
        all_visible,
        pick,
        untriaged,
        low_review,
        failed,
    })
}

/// Mark the given *low, unread* articles read after the user explicitly
/// confirms. This is the ONLY triage path that writes `articles.is_read`, and
/// it is never reached without a user action. Returns how many rows changed
/// and applies a gentle -0.15 to the ignored tags (floor -2.0).
pub fn dismiss_low_triage_articles(
    conn: &Connection,
    article_ids: &[i64],
    freshrss_connected: bool,
) -> AppResult<usize> {
    let tx = conn.unchecked_transaction()?;
    let mut changed = 0usize;
    let mut ignored_tags: Vec<(String, String)> = Vec::new();
    for &id in article_ids {
        let row: Option<(String, i64, String)> = tx
            .query_row(
                "SELECT t.status, a.is_read, a.article_kind FROM article_triage t
                 JOIN articles a ON a.id = t.article_id
                 WHERE t.article_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((status, is_read, article_kind)) = row else {
            continue;
        };
        if status != "low" || is_read != 0 {
            continue;
        }
        let n = tx.execute(
            "UPDATE articles SET is_read = 1 WHERE id = ?1 AND is_read = 0",
            params![id],
        )?;
        if n == 0 {
            continue;
        }
        changed += 1;
        // AI-merged digests have no remote row: queueing them would strand an
        // entry that `take_sync_queue` can never push.
        if freshrss_connected && article_kind != "ai_merged" {
            enqueue_sync(&tx, id, "read", true)?;
        }
        let mut stmt =
            tx.prepare("SELECT tag_norm, tag_display FROM article_ai_tags WHERE article_id = ?1")?;
        let tags = stmt
            .query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<(String, String)>, _>>()?;
        ignored_tags.extend(tags);
    }
    let mut applied: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (norm, display) in ignored_tags {
        if !applied.insert(norm.clone()) {
            continue;
        }
        // A learned weight already below the -2.0 floor must not be *raised*
        // to the floor by the clamp: leave such tags untouched.
        let current: Option<f64> = tx
            .query_row(
                "SELECT weight FROM user_interest_signals
                 WHERE tag_norm = ?1 AND source = 'learned'",
                params![norm],
                |r| r.get(0),
            )
            .optional()?;
        if current.map(|w| w < -2.0).unwrap_or(false) {
            continue;
        }
        bump_interest_signal(&tx, &norm, &display, -0.15, "learned", -2.0, 3.0)?;
    }
    tx.commit()?;
    Ok(changed)
}

/// Rescue a low-score article: mark it permanently `rescued`, lift its final
/// score to the high threshold, and boost every extracted tag by +1.8. Returns
/// the display tags for the follow-up "track as topic?" toast.
pub fn rescue_article_triage(
    conn: &Connection,
    article_id: i64,
    high_threshold: f64,
) -> AppResult<Vec<String>> {
    let tx = conn.unchecked_transaction()?;
    // Read tags and the existing row through the same transaction snapshot as
    // the writes below, so a concurrent triage commit cannot leave the rescue
    // scoring with one version of the tags and persisting another.
    let tags = article_ai_tags(&tx, article_id)?;
    let existing = tx
        .query_row(
            "SELECT final_score, user_rescued FROM article_triage WHERE article_id = ?1",
            params![article_id],
            |r| Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?;
    let (base, already_rescued) = existing
        .map(|(score, rescued)| (score.unwrap_or(0.0), rescued != 0))
        .unwrap_or((0.0, false));
    let lifted = base.max(high_threshold);
    // A saved article always has a triage row; create one if the model never
    // reached it so the rescue still sticks.
    tx.execute(
        "INSERT INTO article_triage
             (article_id, status, interest_delta, final_score, ai_tags_json,
              reason, model_used, user_rescued, updated_at)
         VALUES (?1, 'rescued', 0.0, ?2, '[]', '', '', 1,
                 strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
         ON CONFLICT(article_id) DO UPDATE SET
             status = 'rescued',
             final_score = MAX(COALESCE(article_triage.final_score, ?2), ?2),
             user_rescued = 1,
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')",
        params![article_id, lifted],
    )?;
    // A repeated rescue is a no-op: boosting the same tags again would inflate
    // the profile on every duplicate request.
    if !already_rescued {
        for (norm, display) in &tags {
            bump_interest_signal(&tx, norm, display, 1.8, "learned", -3.0, 3.0)?;
        }
    }
    tx.commit()?;
    Ok(tags.into_iter().map(|(_, display)| display).collect())
}

/// Untriaged / failed articles in one view, as prompt-sized inputs. `failed`
/// rows are included only when `include_failed` is set (the retry action).
pub fn pending_triage_articles(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
    include_failed: bool,
    limit: i64,
) -> AppResult<Vec<TriageArticleInput>> {
    // A topic *is* its match rows, so filtering candidates to them means a
    // brand-new (or emptied) topic has nothing to triage and can never get its
    // first match. Widen only the triage candidate scope to untriaged articles
    // (honouring the unread filter); `article_filter` keeps the list query's
    // topic restriction untouched.
    let (mut clauses, mut binds) = match query {
        ArticleQuery::Topic(_) => {
            // Scoped like the matcher itself (`topics::article_in_window` and
            // its standard-kind rule): the matcher would never place an
            // ai_merged row or anything older than the rematch window, so
            // triaging those would spend a model call that cannot match.
            let mut clauses = vec![
                "a.article_kind = 'standard'".to_string(),
                format!(
                    "datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-{} days')",
                    crate::topics::REMATCH_WINDOW_DAYS
                ),
            ];
            if unread_only {
                clauses.push("a.is_read = 0".into());
            }
            (clauses, Vec::<Value>::new())
        }
        _ => article_filter(conn, query, unread_only),
    };
    let status_clause = if include_failed {
        "(t.status IS NULL OR t.status = 'failed')"
    } else {
        "t.status IS NULL"
    };
    clauses.push(status_clause.into());
    // A topic run's model budget goes to articles that already match the topic
    // first: otherwise a batch of newer unrelated articles can fill `limit` and
    // push the topic's own older matches to a later run. Members order first,
    // newest first within each group; the scope is unchanged, so a topic with
    // no matches yet still gets candidates and can earn its first match.
    let (join, order) = match query {
        ArticleQuery::Topic(topic_id) => {
            binds.insert(0, Value::Integer(*topic_id));
            (
                "LEFT JOIN topic_articles ta ON ta.topic_id = ?1 AND ta.article_id = a.id",
                "CASE WHEN ta.article_id IS NOT NULL THEN 0 ELSE 1 END, \
                 datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC"
                    .to_string(),
            )
        }
        _ => (
            "",
            "datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC".to_string(),
        ),
    };
    let sql = format!(
        "SELECT a.id, f.title, a.title, substr(a.body_text, 1, 240)
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         {join}
         WHERE {}
         ORDER BY {order}
         LIMIT ?{}",
        clauses.join(" AND "),
        binds.len() + 1
    );
    let mut stmt = conn.prepare(&sql)?;
    let params_vec: Vec<Value> = binds
        .into_iter()
        .chain(std::iter::once(Value::Integer(limit)))
        .collect();
    let rows = stmt
        .query_map(params_from_iter(params_vec.iter()), |r| {
            Ok(TriageArticleInput {
                id: r.get(0)?,
                feed_title: r.get(1)?,
                title: r.get(2)?,
                snippet: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Stored triage + article metadata read by both bulk and single-article
/// triage rescores, including current `interest_delta`, `final_score`, and
/// `status` so unchanged rows can be skipped during writes.
pub struct TriagedUnreadRow {
    pub article_id: i64,
    pub base_score: f64,
    pub ai_tags: Vec<(String, String)>,
    pub user_rescued: bool,
    pub feed_id: i64,
    pub interest_delta: f64,
    pub final_score: Option<f64>,
    pub status: String,
}

/// Every triaged-unread row's [`TriagedUnreadRow`] for the zero-LLM score
/// recompute. Batch-loads all unread AI tags in a single query instead of
/// running per-article `article_ai_tags` queries.
pub fn triaged_unread_rows(conn: &Connection) -> AppResult<Vec<TriagedUnreadRow>> {
    let mut stmt = conn.prepare(
        "SELECT t.article_id, COALESCE(t.base_score, 0.0), t.user_rescued, a.feed_id,
                t.interest_delta, t.final_score, t.status
         FROM article_triage t
         JOIN articles a ON a.id = t.article_id
         WHERE a.is_read = 0 AND t.status != 'failed'",
    )?;
    let base_rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, i64>(3)?,
                r.get::<_, f64>(4)?,
                r.get::<_, Option<f64>>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if base_rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut tag_stmt = conn.prepare(
        "SELECT tg.article_id, tg.tag_norm, tg.tag_display
         FROM article_ai_tags tg
         JOIN article_triage t ON t.article_id = tg.article_id
         JOIN articles a ON a.id = t.article_id
         WHERE a.is_read = 0 AND t.status != 'failed'
         ORDER BY tg.article_id, tg.rowid",
    )?;
    let mut tags_by_article: HashMap<i64, Vec<(String, String)>> =
        HashMap::with_capacity(base_rows.len());
    let mut tag_rows = tag_stmt.query([])?;
    while let Some(r) = tag_rows.next()? {
        let article_id: i64 = r.get(0)?;
        let tag_norm: String = r.get(1)?;
        let tag_display: String = r.get(2)?;
        tags_by_article
            .entry(article_id)
            .or_default()
            .push((tag_norm, tag_display));
    }
    let mut out = Vec::with_capacity(base_rows.len());
    for (article_id, base_score, user_rescued, feed_id, interest_delta, final_score, status) in
        base_rows
    {
        out.push(TriagedUnreadRow {
            article_id,
            base_score,
            ai_tags: tags_by_article.remove(&article_id).unwrap_or_default(),
            user_rescued,
            feed_id,
            interest_delta,
            final_score,
            status,
        });
    }
    Ok(out)
}

/// The [`triaged_unread_rows`] shape for one article, or `None` when it has no
/// unread triage row.
pub fn triaged_unread_row(
    conn: &Connection,
    article_id: i64,
) -> AppResult<Option<TriagedUnreadRow>> {
    let row = conn
        .query_row(
            "SELECT t.article_id, COALESCE(t.base_score, 0.0), t.user_rescued, a.feed_id,
                    t.interest_delta, t.final_score, t.status
             FROM article_triage t
             JOIN articles a ON a.id = t.article_id
             WHERE t.article_id = ?1 AND a.is_read = 0 AND t.status != 'failed'",
            params![article_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, f64>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)?,
                    r.get::<_, f64>(4)?,
                    r.get::<_, Option<f64>>(5)?,
                    r.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        Some((
            article_id,
            base_score,
            user_rescued,
            feed_id,
            interest_delta,
            final_score,
            status,
        )) => Some(TriagedUnreadRow {
            article_id,
            base_score,
            ai_tags: article_ai_tags(conn, article_id)?,
            user_rescued,
            feed_id,
            interest_delta,
            final_score,
            status,
        }),
        None => None,
    })
}

/// Apply a whole recompute atomically. Rows are
/// `(article_id, interest_delta, final_score, status)`.
///
/// Uses a SAVEPOINT rather than `BEGIN`, so it composes inside a caller's
/// transaction (the settings command writes the threshold and recomputes in one
/// tx); a plain `unchecked_transaction()` there would fail with a nested BEGIN.
pub fn update_triage_scores_batch(
    conn: &Connection,
    rows: &[(i64, f64, f64, String)],
) -> AppResult<usize> {
    if rows.is_empty() {
        return Ok(0);
    }
    conn.execute_batch("SAVEPOINT triage_rescore")?;
    let result = (|| -> AppResult<()> {
        let mut stmt = conn.prepare(
            "UPDATE article_triage
             SET interest_delta = ?2, final_score = ?3, status = ?4,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
             WHERE article_id = ?1",
        )?;
        for (article_id, interest_delta, final_score, status) in rows {
            stmt.execute(params![article_id, interest_delta, final_score, status])?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("RELEASE triage_rescore")?,
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK TO triage_rescore; RELEASE triage_rescore");
            return Err(e);
        }
    }
    Ok(rows.len())
}

// ────────────────────── topics (PR-04) ──────────────────────

/// One topic whose values have already been normalized by `topics::normalize_input`.
pub struct TopicWrite<'a> {
    pub name: &'a str,
    pub description: &'a str,
    pub color: &'a str,
    pub seed_tags: &'a [String],
    pub muted_tags: &'a [String],
    pub threshold: f64,
    pub pinned: bool,
}

fn json_tags(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

fn topic_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Topic> {
    Ok(Topic {
        id: r.get(0)?,
        name: r.get(1)?,
        description: r.get(2)?,
        color: r.get(3)?,
        seed_tags: json_tags(Some(r.get(4)?)),
        muted_tags: json_tags(Some(r.get(5)?)),
        threshold: r.get(6)?,
        pinned: r.get::<_, i64>(7)? != 0,
        position: r.get(8)?,
        article_count: r.get(9)?,
        unread_count: r.get(10)?,
        milestone_count: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

const TOPIC_SELECT: &str = "SELECT t.id, t.name, t.description, t.color,
            t.seed_tags_json, t.muted_tags_json, t.threshold, t.pinned, t.position,
            (SELECT COUNT(*) FROM topic_articles ta WHERE ta.topic_id = t.id),
            (SELECT COUNT(*) FROM topic_articles ta JOIN articles a ON a.id = ta.article_id
                WHERE ta.topic_id = t.id AND a.is_read = 0),
            (SELECT COUNT(*) FROM topic_milestones m WHERE m.topic_id = t.id),
            t.created_at, t.updated_at
       FROM topics t";

/// Every topic for the sidebar, newest-pinned first with a live count of
/// matched / unread articles and pinned milestones.
pub fn list_topics(conn: &Connection) -> AppResult<Vec<Topic>> {
    let mut stmt = conn.prepare(&format!(
        "{TOPIC_SELECT} ORDER BY t.pinned DESC, t.position ASC, t.id ASC"
    ))?;
    let rows = stmt
        .query_map([], topic_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Lightweight topic definition plus stored centroid columns for topic
/// matching, fetched in a single query without sidebar count subqueries.
pub struct TopicMatchConfig {
    pub id: i64,
    pub name: String,
    pub seed_tags: Vec<String>,
    pub muted_tags: Vec<String>,
    pub threshold: f64,
    pub pinned: bool,
    pub centroid_blob: Option<Vec<u8>>,
    pub centroid_model: Option<String>,
    pub centroid_dim: Option<i64>,
}

/// Fetch every topic's matching configuration and stored centroid in one query.
pub fn list_topics_for_matching(conn: &Connection) -> AppResult<Vec<TopicMatchConfig>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, name, seed_tags_json, muted_tags_json, threshold, pinned,
                centroid_blob, centroid_model, centroid_dim
           FROM topics
          ORDER BY pinned DESC, position ASC, id ASC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(TopicMatchConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                seed_tags: json_tags(Some(r.get(2)?)),
                muted_tags: json_tags(Some(r.get(3)?)),
                threshold: r.get(4)?,
                pinned: r.get::<_, i64>(5)? != 0,
                centroid_blob: r.get(6)?,
                centroid_model: r.get(7)?,
                centroid_dim: r.get(8)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_topic(conn: &Connection, id: i64) -> AppResult<Option<Topic>> {
    Ok(conn
        .prepare(&format!("{TOPIC_SELECT} WHERE t.id = ?1"))?
        .query_row(params![id], topic_from_row)
        .optional()?)
}

pub fn create_topic(conn: &Connection, input: &TopicWrite<'_>) -> AppResult<i64> {
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM topics",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO topics
            (name, description, color, seed_tags_json, muted_tags_json,
             threshold, pinned, position)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            input.name,
            input.description,
            input.color,
            serde_json::to_string(input.seed_tags).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(input.muted_tags).unwrap_or_else(|_| "[]".into()),
            input.threshold,
            input.pinned as i64,
            next,
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn update_topic(conn: &Connection, id: i64, input: &TopicWrite<'_>) -> AppResult<()> {
    let n = conn.execute(
        "UPDATE topics SET
            name = ?2, description = ?3, color = ?4,
            seed_tags_json = ?5, muted_tags_json = ?6, threshold = ?7,
            pinned = ?8,
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?1",
        params![
            id,
            input.name,
            input.description,
            input.color,
            serde_json::to_string(input.seed_tags).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(input.muted_tags).unwrap_or_else(|_| "[]".into()),
            input.threshold,
            input.pinned as i64,
        ],
    )?;
    if n == 0 {
        return Err(AppError::code("topicNotFound"));
    }
    Ok(())
}

/// Delete one topic. `topic_articles` and `topic_milestones` cascade; no
/// `articles` row is ever touched.
pub fn delete_topic(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM topics WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn reorder_topics(conn: &Connection, ids: &[i64]) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for (idx, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE topics SET position = ?2 WHERE id = ?1",
            params![id, idx as i64],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn set_topic_centroid(
    conn: &Connection,
    id: i64,
    blob: Option<&[u8]>,
    model: Option<&str>,
    dim: Option<i64>,
) -> AppResult<()> {
    conn.execute(
        "UPDATE topics SET centroid_blob = ?2, centroid_model = ?3, centroid_dim = ?4
         WHERE id = ?1",
        params![id, blob, model, dim],
    )?;
    Ok(())
}

/// `(blob, model, dim)` as stored on the topic row.
pub type TopicCentroidBlob = (Vec<u8>, Option<String>, Option<i64>);

pub fn topic_centroid(conn: &Connection, id: i64) -> AppResult<Option<TopicCentroidBlob>> {
    Ok(conn
        .query_row(
            "SELECT centroid_blob, centroid_model, centroid_dim FROM topics WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, Option<Vec<u8>>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                ))
            },
        )
        .optional()?
        .and_then(|(blob, model, dim)| blob.map(|b| (b, model, dim))))
}

/// Run `body` inside a SAVEPOINT, so the steps either all land or none do,
/// and the wrapper composes inside a caller's transaction (the outer one still
/// owns the commit there). With no enclosing transaction the RELEASE is the
/// commit: if it fails (SQLITE_BUSY) the work is discarded instead of leaving
/// the connection in an open write transaction for the rest of the session.
pub(crate) fn savepoint<T>(
    conn: &Connection,
    name: &str,
    body: impl FnOnce() -> AppResult<T>,
) -> AppResult<T> {
    conn.execute_batch(&format!("SAVEPOINT {name}"))?;
    match body() {
        Ok(value) => match conn.execute_batch(&format!("RELEASE {name}")) {
            Ok(()) => Ok(value),
            Err(e) => {
                let _ = conn.execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"));
                Err(e.into())
            }
        },
        Err(e) => {
            let _ = conn.execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"));
            Err(e)
        }
    }
}

/// Replace one topic's materialized match cache. Runs inside a SAVEPOINT so a
/// mid-way failure never leaves the topic half-populated.
pub fn replace_topic_matches(
    conn: &Connection,
    topic_id: i64,
    rows: &[(i64, f64, &'static str, Option<String>)],
) -> AppResult<()> {
    savepoint(conn, "replace_topic_matches", || {
        conn.execute(
            "DELETE FROM topic_articles WHERE topic_id = ?1",
            params![topic_id],
        )?;
        let mut stmt = conn.prepare(
            "INSERT OR REPLACE INTO topic_articles
                (topic_id, article_id, match_score, match_source, matched_tag, matched_at)
             VALUES (?1, ?2, ?3, ?4, ?5, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))",
        )?;
        for (article_id, score, source, tag) in rows {
            stmt.execute(params![topic_id, article_id, score, source, tag])?;
        }
        Ok(())
    })
}

/// Remove one article from every topic's match cache in a single statement.
pub fn delete_article_topic_matches(conn: &Connection, article_id: i64) -> AppResult<()> {
    let mut stmt = conn.prepare_cached("DELETE FROM topic_articles WHERE article_id = ?1")?;
    stmt.execute(params![article_id])?;
    Ok(())
}

/// Article ids matched by at least one pinned topic — the `+1.0` triage
/// bonus set, loaded once so a full recompute is not N+1. The age window is
/// the matcher's (`REMATCH_WINDOW_DAYS`): a membership the next full rematch
/// would drop must not keep contributing a bonus.
pub fn pinned_topic_article_ids(conn: &Connection, window_days: i64) -> AppResult<HashSet<i64>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT ta.article_id FROM topic_articles ta
         JOIN topics t ON t.id = ta.topic_id
         JOIN articles a ON a.id = ta.article_id
         WHERE t.pinned = 1
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?1 || ' days')",
    )?;
    let ids = stmt
        .query_map(params![window_days], |r| r.get::<_, i64>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(ids)
}

/// Per-article counterpart of [`pinned_topic_article_ids`], with the same age
/// window: a single rescore must not read the whole library to qualify one id.
pub fn article_has_pinned_topic(
    conn: &Connection,
    article_id: i64,
    window_days: i64,
) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM topic_articles ta
             JOIN topics t ON t.id = ta.topic_id
             JOIN articles a ON a.id = ta.article_id
             WHERE ta.article_id = ?1 AND t.pinned = 1
               AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?2 || ' days'))",
        params![article_id, window_days],
        |r| r.get::<_, bool>(0),
    )?)
}

/// Recent standard articles a topic can match, newest first:
/// `(article_id, title)`.
///
/// AI-merged digests are excluded on purpose: a digest is a synthesized
/// document over other articles, so matching it would let one lane list both
/// the digest and the stories inside it, and a later rematch would have to
/// re-decide whether an inherited membership is still true. Digests keep their
/// own AI-dedup view; only their source articles carry topic membership.
pub fn topic_candidate_articles(
    conn: &Connection,
    window_days: i64,
) -> AppResult<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.title FROM articles a
         WHERE a.article_kind = 'standard'
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?1 || ' days')",
    )?;
    let rows = stmt
        .query_map(params![window_days], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Candidate rows for topic scoring: id, title, author. Author is only read to
/// drop the "title is just the channel name" rows that pollute vector matching.
pub fn topic_candidate_rows(
    conn: &Connection,
    window_days: i64,
) -> AppResult<Vec<(i64, String, Option<String>)>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.title, a.author FROM articles a
         WHERE a.article_kind = 'standard'
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?1 || ' days')",
    )?;
    let rows = stmt
        .query_map(params![window_days], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Tags for a set of articles, keyed by article id.
pub fn article_tag_map(
    conn: &Connection,
    article_ids: &[i64],
) -> AppResult<HashMap<i64, HashSet<String>>> {
    let mut out: HashMap<i64, HashSet<String>> = HashMap::new();
    for chunk in article_ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT article_id, tag_norm FROM article_ai_tags
             WHERE article_id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params_from_iter(chunk.iter().map(|id| Value::Integer(*id))),
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )?;
        for row in rows {
            let (article_id, tag_norm) = row?;
            out.entry(article_id).or_default().insert(tag_norm);
        }
    }
    Ok(out)
}

/// How many articles carry each AI tag, plus how many articles carry any tag.
///
/// Topic matching uses this to separate a discriminating seed (`apple`) from a
/// library-wide label (`ai`, `news`): a tag that most tagged articles carry
/// says nothing about which topic an article belongs to, so it may only
/// corroborate other evidence. Computed when matching so no migration is
/// needed; the tag table is small enough for one grouped scan.
pub fn tag_document_frequencies(conn: &Connection) -> AppResult<(HashMap<String, i64>, i64)> {
    let mut stmt =
        conn.prepare("SELECT tag_norm, COUNT(*) FROM article_ai_tags GROUP BY tag_norm")?;
    let counts = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<Result<HashMap<_, _>, _>>()?;
    let total: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT article_id) FROM article_ai_tags",
        [],
        |r| r.get(0),
    )?;
    Ok((counts, total))
}

/// Rank the AI tags already in the library for the lane editor. Tags that
/// co-occur with an already-picked tag (same article) come first, then the
/// most common, then the most recently used. `query` is a case-insensitive
/// substring filter on the normalized tag; the display form comes from the
/// most recent article carrying it.
pub fn suggest_tags(
    conn: &Connection,
    query: Option<&str>,
    selected: &[String],
    limit: usize,
) -> AppResult<Vec<TagSuggestion>> {
    let limit = limit.clamp(1, 200) as i64;
    let selected_json = serde_json::to_string(selected).unwrap_or_else(|_| "[]".into());
    let query = query.map(str::trim).filter(|q| !q.is_empty());
    let mut stmt = conn.prepare(
        "WITH picked(tag_norm) AS (SELECT value FROM json_each(?1)),
         co AS (
             SELECT t.tag_norm, COUNT(DISTINCT t.article_id) AS n
             FROM picked p
             JOIN article_ai_tags s ON s.tag_norm = p.tag_norm
             JOIN article_ai_tags t ON t.article_id = s.article_id
             JOIN articles a ON a.id = t.article_id
             WHERE a.article_kind = 'standard'
             GROUP BY t.tag_norm
         )
         SELECT t.tag_norm,
                (SELECT t2.tag_display
                   FROM article_ai_tags t2
                   JOIN articles a2 ON a2.id = t2.article_id
                  WHERE t2.tag_norm = t.tag_norm AND a2.article_kind = 'standard'
                  ORDER BY datetime(COALESCE(a2.published_at, a2.fetched_at)) DESC,
                           t2.article_id DESC
                  LIMIT 1) AS tag_display,
                COUNT(DISTINCT t.article_id) AS article_count,
                strftime('%Y-%m-%dT%H:%M:%SZ',
                         MAX(datetime(COALESCE(a.published_at, a.fetched_at)))) AS last_used_at,
                COALESCE(co.n, 0) AS co_occurring_count
         FROM article_ai_tags t
         JOIN articles a ON a.id = t.article_id
         LEFT JOIN co ON co.tag_norm = t.tag_norm
         WHERE a.article_kind = 'standard'
           AND (?2 IS NULL OR instr(unicode_lower(t.tag_norm), unicode_lower(?2)) > 0)
         GROUP BY t.tag_norm
         ORDER BY co_occurring_count DESC, article_count DESC, last_used_at DESC,
                  t.tag_norm ASC
         LIMIT ?3",
    )?;
    let rows = stmt
        .query_map(params![selected_json, query, limit], |r| {
            Ok(TagSuggestion {
                tag_norm: r.get(0)?,
                tag_display: r.get(1)?,
                article_count: r.get(2)?,
                last_used_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                co_occurring_count: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The stored vector for one article under one model id, only when it still
/// matches the article's current content hash.
pub fn article_embedding_for_model(
    conn: &Connection,
    article_id: i64,
    model_id: &str,
) -> AppResult<Option<(usize, Vec<u8>)>> {
    Ok(conn
        .query_row(
            "SELECT e.dim, e.vector
             FROM article_embeddings e
             WHERE e.article_id = ?1 AND e.model_id = ?2
               AND (e.is_stale = 0
                    OR EXISTS (
                        SELECT 1
                          FROM articles a
                          JOIN feeds f ON f.id = a.feed_id
                          LEFT JOIN articles_fts fts ON fts.rowid = a.id
                         WHERE a.id = e.article_id
                           AND e.content_hash = papr_content_hash(
                                 a.title, f.title, COALESCE(fts.body, a.body_text))
                    ))",
            params![article_id, model_id],
            |r| Ok((r.get::<_, i64>(0)? as usize, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()?)
}

/// `(tag_norm, tag_display, hits, tag_hits, avg_score)` per contributing tag.
pub type TopicHealthTagRow = (String, String, i64, i64, f64);

/// Aggregated tag statistics behind the topic health check: total/tag/vector
/// matches plus the top `limit` contributing tags inside `window_days`.
pub fn topic_health_rows(
    conn: &Connection,
    topic_id: i64,
    window_days: i64,
    limit: i64,
) -> AppResult<(i64, i64, i64, Vec<TopicHealthTagRow>)> {
    // One fixed lower bound for both queries: otherwise a background match
    // landing in between could report `total = 0` next to a tag hit, and the
    // two time floors would differ by up to a second. The caller owns the
    // snapshot (no nested BEGIN — it may already be in a read transaction).
    let cutoff: String = conn.query_row(
        "SELECT datetime('now', '-' || ?1 || ' days')",
        params![window_days],
        |r| r.get(0),
    )?;
    let (total, tag_matches, vector_only): (i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(CASE WHEN ta.match_source IN ('tag','both') THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN ta.match_source = 'vector' THEN 1 ELSE 0 END), 0)
         FROM topic_articles ta JOIN articles a ON a.id = ta.article_id
         WHERE ta.topic_id = ?1
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= ?2",
        params![topic_id, cutoff],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let tags = {
        let mut stmt = conn.prepare(
            "SELECT t.tag_norm, MAX(t.tag_display), COUNT(*) AS hits,
                    SUM(CASE WHEN ta.match_source = 'vector' THEN 1 ELSE 0 END) AS vec,
                    AVG(ta.match_score)
             FROM topic_articles ta
             JOIN articles a ON a.id = ta.article_id
             JOIN article_ai_tags t ON t.article_id = ta.article_id
             WHERE ta.topic_id = ?1
               AND datetime(COALESCE(a.published_at, a.fetched_at)) >= ?2
             GROUP BY t.tag_norm
             ORDER BY hits DESC, AVG(ta.match_score) DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![topic_id, cutoff, limit], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    Ok((total, tag_matches, vector_only, tags))
}

/// Pinned milestones for one topic, newest first.
pub fn topic_milestones(conn: &Connection, topic_id: i64) -> AppResult<Vec<TopicMilestone>> {
    let mut stmt = conn.prepare(
        "SELECT id, topic_id, article_id, note, pinned_at FROM topic_milestones
         WHERE topic_id = ?1 ORDER BY pinned_at DESC, id DESC",
    )?;
    let rows = stmt
        .query_map(params![topic_id], |r| {
            Ok(TopicMilestone {
                id: r.get(0)?,
                topic_id: r.get(1)?,
                article_id: r.get(2)?,
                note: r.get(3)?,
                pinned_at: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn upsert_topic_milestone(
    conn: &Connection,
    topic_id: i64,
    article_id: i64,
    note: &str,
) -> AppResult<TopicMilestone> {
    conn.execute(
        "INSERT INTO topic_milestones (topic_id, article_id, note)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(topic_id, article_id) DO UPDATE SET note = excluded.note",
        params![topic_id, article_id, note],
    )?;
    Ok(conn.query_row(
        "SELECT id, topic_id, article_id, note, pinned_at FROM topic_milestones
         WHERE topic_id = ?1 AND article_id = ?2",
        params![topic_id, article_id],
        |r| {
            Ok(TopicMilestone {
                id: r.get(0)?,
                topic_id: r.get(1)?,
                article_id: r.get(2)?,
                note: r.get(3)?,
                pinned_at: r.get(4)?,
            })
        },
    )?)
}

pub fn delete_topic_milestone(conn: &Connection, topic_id: i64, article_id: i64) -> AppResult<()> {
    conn.execute(
        "DELETE FROM topic_milestones WHERE topic_id = ?1 AND article_id = ?2",
        params![topic_id, article_id],
    )?;
    Ok(())
}

/// `(article, score, source, matched_tag, day)` for one timeline row.
pub type TopicTimelineRow = (ArticleSummary, f64, String, Option<String>, String);

const TOPIC_TIMELINE_ROWS_SQL: &str = "WITH topic_candidates(article_id) AS (
             SELECT article_id FROM topic_articles WHERE topic_id = ?1
             UNION
             SELECT article_id FROM topic_milestones WHERE topic_id = ?1
         )
         SELECT a.id, a.feed_id, f.title, f.source_type, a.title, a.author,
                substr(a.body_text,1,280), a.image_url, a.url, a.published_at,
                a.is_read, a.is_starred, a.read_later, a.article_kind,
                (SELECT COUNT(*) FROM dedup_merges dm
                 JOIN dedup_merge_sources dms ON dms.merge_id = dm.id
                 WHERE dm.merged_article_id = a.id),
                t.status, t.base_score, t.interest_delta, t.final_score,
                t.ai_tags_json, t.reason, t.user_rescued,
                COALESCE(ta.match_score, 0.0), COALESCE(ta.match_source, 'milestone'),
                ta.matched_tag,
                -- A future-dated article buckets into today instead of a day of
                -- its own. A milestone stays reachable outside the window
                -- through the separate WHERE term, so clamping the day never
                -- hides one.
                CASE WHEN substr(COALESCE(a.published_at, a.fetched_at), 1, 10) > date('now')
                     THEN date('now')
                     ELSE COALESCE(substr(COALESCE(a.published_at, a.fetched_at), 1, 10), '')
                END,
                a.duration_secs
         FROM topic_candidates c
         JOIN articles a ON a.id = c.article_id
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         LEFT JOIN topic_articles ta ON ta.topic_id = ?1 AND ta.article_id = a.id
         LEFT JOIN topic_milestones m ON m.topic_id = ?1 AND m.article_id = a.id
         WHERE m.id IS NOT NULL
            OR (ta.article_id IS NOT NULL
                AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?2 || ' days'))
         ORDER BY datetime(COALESCE(a.published_at, a.fetched_at)) DESC, a.id DESC";

/// One topic timeline's matched articles inside `days`, newest first, with
/// match explanation. The caller attaches milestones and buckets by day.
pub fn topic_timeline_rows(
    conn: &Connection,
    topic_id: i64,
    days: i64,
) -> AppResult<Vec<TopicTimelineRow>> {
    let mut stmt = conn.prepare(TOPIC_TIMELINE_ROWS_SQL)?;
    let rows = stmt
        .query_map(params![topic_id, days], |r| {
            let article = ArticleSummary {
                id: r.get(0)?,
                feed_id: r.get(1)?,
                feed_title: r.get(2)?,
                source_type: r.get(3)?,
                title: r.get(4)?,
                author: r.get(5)?,
                snippet: r.get(6)?,
                image_url: r.get(7)?,
                url: r.get(8)?,
                published_at: r.get(9)?,
                is_read: r.get(10)?,
                is_starred: r.get(11)?,
                read_later: r.get(12)?,
                article_kind: r.get(13)?,
                merged_source_count: r.get(14)?,
                triage: triage_meta_from_row(r, 15)?,
                duration_secs: r.get(26)?,
            };
            Ok((
                article,
                r.get::<_, f64>(22)?,
                r.get::<_, String>(23)?,
                r.get::<_, Option<String>>(24)?,
                r.get::<_, String>(25)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// A citation is a Markdown link whose whole target is the article:
/// `[Title](papr://article/<id>)`.
const CITATION_PREFIX: &str = "papr://article/";
/// `(id, created_at)` pairs per statement in [`briefed_article_ids`]: two
/// binds each, well under SQLite's parameter cap.
const CITATION_PAIR_CHUNK: usize = 400;

/// Article ids cited by recent AI briefings. Briefings persist their citations
/// as `[Title](papr://article/<id>)` Markdown links (v25+), so no relation
/// table is needed. Scans the newest 200 briefings; a stress case of 200 × 40
/// references (662 KB) measured ~2.7 ms in a release build (~7 ms debug), and
/// a typical briefing is far smaller — comfortably inside the interactive
/// budget, and this only runs when the topic detail list is opened.
///
/// Two guards keep the result honest:
///
/// * Only the target of a Markdown link counts, and the whole target must be
///   the article. The URL in plain prose, a literal inside a code span
///   (`` `[A](papr://article/12)` `` is text, not a link), or a link with
///   anything after the id (`…/12/extra`, `…/12x`) is not a citation. Parsing
///   with Markdown rather than substring search is what tells those apart.
/// * A citation only applies to an article that already existed when the
///   briefing was written. Article row ids are not `AUTOINCREMENT` and are
///   reused after a delete, so a citation of a deleted article must not mark
///   the article that later takes over its id.
pub fn briefed_article_ids(conn: &Connection) -> AppResult<HashSet<i64>> {
    let cited: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT content, created_at FROM ai_briefings
             ORDER BY created_at DESC, id DESC LIMIT 200",
        )?;
        let mut rows = stmt.query([])?;
        let mut cited = Vec::new();
        while let Some(row) = rows.next()? {
            let content: String = row.get(0)?;
            let created_at: String = row.get(1)?;
            for ev in pulldown_cmark::Parser::new(&content) {
                let pulldown_cmark::Event::Start(pulldown_cmark::Tag::Link { dest_url, .. }) = ev
                else {
                    continue;
                };
                let Some(target) = dest_url.strip_prefix(CITATION_PREFIX) else {
                    continue;
                };
                if !target.is_empty() && target.bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(id) = target.parse::<i64>() {
                        cited.push((id, created_at.clone()));
                    }
                }
            }
        }
        cited
    };
    let mut out = HashSet::with_capacity(cited.len());
    for chunk in cited.chunks(CITATION_PAIR_CHUNK) {
        let values = vec!["(?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "WITH cited(id, at) AS (VALUES {values})
             SELECT DISTINCT c.id
               FROM cited c
               JOIN articles a ON a.id = c.id
              WHERE datetime(a.fetched_at) <= datetime(c.at)"
        );
        let binds: Vec<Value> = chunk
            .iter()
            .flat_map(|(id, at)| [Value::Integer(*id), Value::Text(at.clone())])
            .collect();
        let ids = conn
            .prepare(&sql)?
            .query_map(params_from_iter(binds), |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        out.extend(ids);
    }
    Ok(out)
}

/// A topic's pinned articles whose article dates fall inside the last
/// `days` days — the same window test as [`topic_summary_rows`] — newest pin
/// first.
pub fn topic_milestones_in_window(
    conn: &Connection,
    topic_id: i64,
    days: i64,
    limit: i64,
) -> AppResult<Vec<TopicMilestone>> {
    let mut stmt = conn.prepare(
        "SELECT m.id, m.topic_id, m.article_id, m.note, m.pinned_at
           FROM topic_milestones m
           JOIN articles a ON a.id = m.article_id
          WHERE m.topic_id = ?1
            AND datetime(COALESCE(a.published_at, a.fetched_at))
                >= datetime('now', '-' || ?2 || ' days')
          ORDER BY m.pinned_at DESC, m.id DESC
          LIMIT ?3",
    )?;
    let rows = stmt
        .query_map(params![topic_id, days, limit], |r| {
            Ok(TopicMilestone {
                id: r.get(0)?,
                topic_id: r.get(1)?,
                article_id: r.get(2)?,
                note: r.get(3)?,
                pinned_at: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// One article's relationship to a topic, before the summary is fetched.
pub struct TopicMatchRow {
    pub article_id: i64,
    pub match_score: f64,
    pub match_source: String,
    pub matched_tag: Option<String>,
    pub is_milestone: bool,
    pub is_read: bool,
    /// `datetime(COALESCE(published_at, fetched_at))` — the list's sort key.
    /// Normalized on purpose: feed dates arrive as `…T…Z` while `fetched_at`
    /// is `… …`, and as raw text `T` sorts after the hour.
    pub sort_time: String,
}

const TOPIC_MATCH_ROWS_SQL: &str = "WITH topic_candidates(article_id) AS (
             SELECT article_id FROM topic_articles WHERE topic_id = ?1
             UNION
             SELECT article_id FROM topic_milestones WHERE topic_id = ?1
         )
         SELECT a.id,
                COALESCE(ta.match_score, 0.0),
                COALESCE(ta.match_source, 'milestone'),
                ta.matched_tag,
                CASE WHEN m.id IS NULL THEN 0 ELSE 1 END,
                a.is_read,
                COALESCE(datetime(COALESCE(a.published_at, a.fetched_at)), '')
         FROM topic_candidates c
         JOIN articles a ON a.id = c.article_id
         LEFT JOIN topic_articles ta ON ta.topic_id = ?1 AND ta.article_id = a.id
         LEFT JOIN topic_milestones m ON m.topic_id = ?1 AND m.article_id = a.id";

/// Every article matched to a topic (seed/vector) or pinned as a milestone.
pub fn topic_match_rows(conn: &Connection, topic_id: i64) -> AppResult<Vec<TopicMatchRow>> {
    let mut stmt = conn.prepare(TOPIC_MATCH_ROWS_SQL)?;
    let rows = stmt
        .query_map(params![topic_id], |r| {
            Ok(TopicMatchRow {
                article_id: r.get(0)?,
                match_score: r.get(1)?,
                match_source: r.get(2)?,
                matched_tag: r.get(3)?,
                is_milestone: r.get::<_, i64>(4)? != 0,
                is_read: r.get(5)?,
                sort_time: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Topics one article currently belongs to, for the reader's chips.
pub fn topics_for_article(conn: &Connection, article_id: i64) -> AppResult<Vec<TopicMatch>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, t.color, ta.match_score, ta.match_source
         FROM topic_articles ta JOIN topics t ON t.id = ta.topic_id
         WHERE ta.article_id = ?1
         ORDER BY t.pinned DESC, ta.match_score DESC, t.id ASC",
    )?;
    let rows = stmt
        .query_map(params![article_id], |r| {
            Ok(TopicMatch {
                topic_id: r.get(0)?,
                topic_name: r.get(1)?,
                color: r.get(2)?,
                match_score: r.get(3)?,
                match_source: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// `(article_id, title, day, snippet, match_score)`.
pub type TopicSummaryRow = (i64, String, String, String, f64);

/// Rows behind the 14-day summary prompt: [`TopicSummaryRow`], strongest
/// matches first.
pub fn topic_summary_rows(
    conn: &Connection,
    topic_id: i64,
    days: i64,
    limit: i64,
) -> AppResult<Vec<TopicSummaryRow>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.title,
                COALESCE(substr(COALESCE(a.published_at, a.fetched_at), 1, 10), ''),
                substr(COALESCE(a.summary, a.body_text), 1, 160), ta.match_score
         FROM topic_articles ta JOIN articles a ON a.id = ta.article_id
         WHERE ta.topic_id = ?1
           AND datetime(COALESCE(a.published_at, a.fetched_at)) >= datetime('now', '-' || ?2 || ' days')
         ORDER BY ta.match_score DESC, datetime(COALESCE(a.published_at, a.fetched_at)) DESC
         LIMIT ?3",
    )?;
    let rows = stmt
        .query_map(params![topic_id, days, limit], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Clear saved playback positions once within this many seconds of episode end,
/// matching desktop `NEAR_END_CLEAR_SECS`.
pub const NEAR_END_CLEAR_SECS: f64 = 15.0;

/// Load the persisted playback position for an article, if any.
pub fn get_playback_position(
    conn: &Connection,
    article_id: i64,
) -> AppResult<Option<PlaybackPosition>> {
    let row = conn
        .query_row(
            "SELECT article_id, position_secs, duration_secs, updated_at
             FROM podcast_playback_positions
             WHERE article_id = ?1",
            params![article_id],
            |r| {
                Ok(PlaybackPosition {
                    article_id: r.get(0)?,
                    position_secs: r.get(1)?,
                    duration_secs: r.get(2)?,
                    updated_at: r.get(3)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Delete any persisted playback position for an article.
pub fn delete_playback_position(conn: &Connection, article_id: i64) -> AppResult<()> {
    conn.execute(
        "DELETE FROM podcast_playback_positions WHERE article_id = ?1",
        params![article_id],
    )?;
    Ok(())
}

/// Persist or clear an episode's playback position using latest-`updated_at`-wins
/// reconciliation.
///
/// - Rejects non-finite or negative `position_secs`.
/// - Returns `AppError::NotFound` if `article_id` does not exist.
/// - If an existing row has a strictly newer `updated_at`, keeps and returns
///   the existing row unchanged so stale tabs cannot rewind newer progress.
/// - If `position_secs < 1.0` or within [`NEAR_END_CLEAR_SECS`] of a positive
///   `duration_secs`, clears the saved position and returns `Ok(None)`.
pub fn upsert_playback_position(
    conn: &Connection,
    article_id: i64,
    position_secs: f64,
    duration_secs: Option<f64>,
    updated_at: i64,
) -> AppResult<Option<PlaybackPosition>> {
    if !position_secs.is_finite() || position_secs < 0.0 {
        return Err(AppError::other("invalid playback position"));
    }
    let clean_duration = duration_secs.filter(|d| d.is_finite() && *d > 0.0);

    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM articles WHERE id = ?1)",
        params![article_id],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(AppError::other("article not found"));
    }

    if let Some(existing) = get_playback_position(conn, article_id)? {
        if existing.updated_at > updated_at {
            return Ok(Some(existing));
        }
    }

    let near_end = clean_duration.is_some_and(|d| position_secs >= d - NEAR_END_CLEAR_SECS);
    if position_secs < 1.0 || near_end {
        delete_playback_position(conn, article_id)?;
        return Ok(None);
    }

    conn.execute(
        "INSERT INTO podcast_playback_positions (article_id, position_secs, duration_secs, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(article_id) DO UPDATE SET
             position_secs = excluded.position_secs,
             duration_secs = excluded.duration_secs,
             updated_at    = excluded.updated_at
         WHERE excluded.updated_at >= podcast_playback_positions.updated_at",
        params![article_id, position_secs, clean_duration, updated_at],
    )?;

    get_playback_position(conn, article_id)
}

// ───────────────────────── Saved Views (Smart Views) ─────────────────────────

fn row_to_saved_view(r: &rusqlite::Row<'_>) -> rusqlite::Result<SavedView> {
    Ok(SavedView {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        query_text: r.get(3)?,
        search_mode: r.get(4)?,
        sort_order: r.get(5)?,
        pinned: r.get::<_, i64>(6)? != 0,
        created_at: r.get(7)?,
        updated_at: r.get(8)?,
    })
}

pub fn list_saved_views(conn: &Connection) -> AppResult<Vec<SavedView>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, icon, query_text, search_mode, sort_order, pinned, created_at, updated_at
           FROM saved_views
          ORDER BY pinned DESC, sort_order ASC, id ASC",
    )?;
    let rows = stmt.query_map([], row_to_saved_view)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn get_saved_view(conn: &Connection, id: i64) -> AppResult<Option<SavedView>> {
    Ok(conn
        .query_row(
            "SELECT id, name, icon, query_text, search_mode, sort_order, pinned, created_at, updated_at
               FROM saved_views
              WHERE id = ?1",
            [id],
            row_to_saved_view,
        )
        .optional()?)
}

pub fn create_saved_view(conn: &Connection, input: &SavedViewInput) -> AppResult<SavedView> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::other("Saved view name cannot be empty"));
    }
    let query_text = input.query_text.trim();
    let validation = crate::saved_views::validate_query(query_text);
    if !validation.valid {
        return Err(AppError::other(
            validation
                .error
                .unwrap_or_else(|| "Invalid saved view query".into()),
        ));
    }
    let icon = input
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("layers");
    let search_mode = input
        .search_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("exact");
    let pinned = input.pinned.unwrap_or(true);
    let next_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM saved_views",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO saved_views(name, icon, query_text, search_mode, sort_order, pinned)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            name,
            icon,
            query_text,
            search_mode,
            next_order,
            i64::from(pinned)
        ],
    )?;
    let id = conn.last_insert_rowid();
    get_saved_view(conn, id)?.ok_or_else(|| AppError::code("savedViewNotFound"))
}

pub fn update_saved_view(
    conn: &Connection,
    id: i64,
    input: &SavedViewInput,
) -> AppResult<SavedView> {
    let existing = get_saved_view(conn, id)?.ok_or_else(|| AppError::code("savedViewNotFound"))?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::other("Saved view name cannot be empty"));
    }
    let query_text = input.query_text.trim();
    let validation = crate::saved_views::validate_query(query_text);
    if !validation.valid {
        return Err(AppError::other(
            validation
                .error
                .unwrap_or_else(|| "Invalid saved view query".into()),
        ));
    }
    let icon = input
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.icon);
    let search_mode = input
        .search_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.search_mode);
    let pinned = input.pinned.unwrap_or(existing.pinned);
    conn.execute(
        "UPDATE saved_views
            SET name = ?2,
                icon = ?3,
                query_text = ?4,
                search_mode = ?5,
                pinned = ?6,
                updated_at = datetime('now')
          WHERE id = ?1",
        params![id, name, icon, query_text, search_mode, i64::from(pinned)],
    )?;
    get_saved_view(conn, id)?.ok_or_else(|| AppError::code("savedViewNotFound"))
}

pub fn delete_saved_view(conn: &Connection, id: i64) -> AppResult<()> {
    conn.execute("DELETE FROM saved_views WHERE id = ?1", [id])?;
    Ok(())
}

pub fn reorder_saved_views(conn: &Connection, ids: &[i64]) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for (idx, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE saved_views SET sort_order = ?2, updated_at = datetime('now') WHERE id = ?1",
            params![id, idx as i64],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn list_pinned_saved_view_counts(conn: &Connection) -> AppResult<Vec<SavedViewCount>> {
    let mut stmt = conn.prepare(
        "SELECT id, query_text
           FROM saved_views
          WHERE pinned = 1
          ORDER BY sort_order ASC, id ASC",
    )?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut out = Vec::with_capacity(rows.len());
    for (id, query_text) in rows {
        let (total_count, unread_count) =
            match crate::saved_views::compile_to_sql(conn, &query_text) {
                Ok(compiled) => crate::saved_views::count_compiled(conn, &compiled)?,
                Err(_) => (0, 0),
            };
        out.push(SavedViewCount {
            id,
            total_count,
            unread_count,
        });
    }
    Ok(out)
}

/// Preview articles matching a raw DSL query string (used by CommandPalette).
pub fn search_articles_dsl(
    conn: &Connection,
    query_text: &str,
    limit: i64,
) -> AppResult<Vec<ArticleSummary>> {
    let compiled = crate::saved_views::compile_to_sql(conn, query_text)?;
    let where_sql = if compiled.clauses.is_empty() {
        "1=1".to_string()
    } else {
        compiled.clauses.join(" AND ")
    };
    let sql = format!(
        "SELECT a.id, a.feed_id, f.title, f.source_type, a.title, a.author,
                substr(a.body_text,1,{snippet_len}), a.image_url, a.url, a.published_at,
                a.is_read, a.is_starred, a.read_later,
                a.article_kind,
                (SELECT COUNT(*) FROM dedup_merges dm
                 JOIN dedup_merge_sources dms ON dms.merge_id = dm.id
                 WHERE dm.merged_article_id = a.id),
                t.status, t.base_score, t.interest_delta, t.final_score,
                t.ai_tags_json, t.reason, t.user_rescued, a.duration_secs
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_triage t ON t.article_id = a.id
         WHERE {where_sql}
         ORDER BY {order}
         LIMIT ?",
        snippet_len = PREVIEW_SNIPPET_CHARS,
        order = article_order(false),
    );
    let mut binds = compiled.binds;
    binds.push(Value::Integer(limit.clamp(1, 50)));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(binds.iter()), |r| {
        Ok(ArticleSummary {
            id: r.get(0)?,
            feed_id: r.get(1)?,
            feed_title: r.get(2)?,
            source_type: r.get(3)?,
            title: r.get(4)?,
            author: r.get(5)?,
            snippet: r.get(6)?,
            image_url: r.get(7)?,
            url: r.get(8)?,
            published_at: r.get(9)?,
            is_read: r.get(10)?,
            is_starred: r.get(11)?,
            read_later: r.get(12)?,
            article_kind: r.get(13)?,
            merged_source_count: r.get(14)?,
            triage: triage_meta_from_row(r, 15)?,
            duration_secs: r.get(22)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Transactional one-click bulk subscribe for a curated starter pack.
///
/// Reuses `folder_id` when provided, otherwise resolves/creates the pack's
/// `folder_name` case-insensitively via [`folder_id_by_name`]. Existing feed
/// URLs are skipped via [`find_feed_by_url`], making repeat calls idempotent.
pub fn subscribe_starter_pack_tx(
    conn: &Connection,
    pack: &crate::ingestion::discovery::ResolvedStarterPack,
    folder_id: Option<i64>,
) -> AppResult<crate::ingestion::discovery::StarterPackSubscribeResult> {
    let tx = conn.unchecked_transaction()?;
    let target_folder_id = match folder_id {
        Some(id) => id,
        None => folder_id_by_name(&tx, &pack.folder_name)?,
    };
    let mut added = 0usize;
    let mut skipped = 0usize;
    for feed in &pack.feeds {
        if find_feed_by_url(&tx, &feed.feed_url)?.is_some() {
            skipped += 1;
            continue;
        }
        let source_type = crate::ingestion::parse::detect_source_type(&feed.feed_url);
        insert_feed(
            &tx,
            &feed.feed_url,
            Some(&feed.site_url),
            &feed.title,
            Some(&feed.description),
            source_type,
            Some(target_folder_id),
        )?;
        added += 1;
    }
    tx.commit()?;
    Ok(crate::ingestion::discovery::StarterPackSubscribeResult {
        pack_id: pack.id.clone(),
        folder_id: target_folder_id,
        added,
        skipped,
    })
}

/// A fully-migrated in-memory connection for tests in other modules that
/// exercise settings-backed behaviour (parsers, sync, …). Test-only: the
/// migrations and function registration here mirror [`open`]'s setup.
#[cfg(test)]
pub(crate) fn test_conn() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
    MIGRATIONS.to_latest(&mut conn).unwrap();
    register_functions(&conn).unwrap();
    conn
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dedup::MAX_CANDIDATES;

    #[test]
    fn migration_v48_and_v49_apply_cleanly_from_v47() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 47).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 49, "expected v49+, got {version}");

        // Verify saved_views table + cloud sync trigger work
        conn.execute(
            "INSERT INTO saved_views(name, icon, query_text) VALUES ('Unread', 'layers', 'state:unread')",
            [],
        )
        .unwrap();
        let sync_meta_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM cloud_sync_entity_meta WHERE domain = 'saved_views'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sync_meta_count, 1);

        // Verify candidate_topics + candidate_topic_articles tables exist
        conn.execute(
            "INSERT INTO candidate_topics(label, normalized_label, first_seen_date, last_seen_date)
             VALUES ('Rust Async', 'rust async', '2026-05-01', '2026-05-01')",
            [],
        )
        .unwrap();
        let cand_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM candidate_topics", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cand_count, 1);
    }

    #[test]
    fn subscribe_starter_pack_reuses_folder_deduplicates_and_is_idempotent() {
        let conn = test_conn();
        let pack = crate::ingestion::discovery::find_starter_pack("en-ai-engineering").unwrap();
        // Pre-create folder with different casing to verify case-insensitive reuse
        let existing_folder = folder_id_by_name(&conn, "ai & engineering").unwrap();
        // Pre-subscribe first feed to verify partial overlap deduplication
        insert_feed(
            &conn,
            &pack.feeds[0].feed_url,
            None,
            &pack.feeds[0].title,
            None,
            SourceType::Rss,
            Some(existing_folder),
        )
        .unwrap();

        let res1 = subscribe_starter_pack_tx(&conn, &pack, None).unwrap();
        assert_eq!(res1.folder_id, existing_folder);
        assert_eq!(res1.skipped, 1);
        assert_eq!(res1.added, pack.feeds.len() - 1);

        // Second subscription is completely idempotent
        let res2 = subscribe_starter_pack_tx(&conn, &pack, None).unwrap();
        assert_eq!(res2.folder_id, existing_folder);
        assert_eq!(res2.added, 0);
        assert_eq!(res2.skipped, pack.feeds.len());
    }

    #[test]
    fn embedding_table_token_moves_with_every_write_and_reads_only_the_index() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/token.xml",
            None,
            "Token Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_article(&conn, feed_id, "t1", "One", "body one");
        add_article(&conn, feed_id, "t2", "Two", "body two");
        let id_of = |guid: &str| -> i64 {
            conn.query_row(
                "SELECT id FROM articles WHERE guid = ?1",
                params![guid],
                |r| r.get(0),
            )
            .unwrap()
        };
        let hash_of = |title: &str, body: &str| {
            crate::embeddings::content_hash_for_embedding(title, "Token Feed", body)
        };
        let (t1, t2) = (id_of("t1"), id_of("t2"));
        let (hash1, hash2) = (hash_of("One", "body one"), hash_of("Two", "body two"));
        let blob = crate::embeddings::encode_f32_le(&[1.0, 0.0]);
        let token = |model: &str| embedding_table_token(&conn, model).unwrap();

        let empty = EmbeddingTableToken {
            rows: 0,
            newest_rowid: 0,
            newest_updated_at: String::new(),
        };
        assert_eq!(token("m"), empty);

        // Another model's rows are not this model's.
        upsert_article_embedding(&conn, t1, "other", 2, &hash1, &blob).unwrap();
        assert_eq!(token("m"), empty);

        upsert_article_embedding(&conn, t1, "m", 2, &hash1, &blob).unwrap();
        upsert_article_embedding(&conn, t2, "m", 2, &hash2, &blob).unwrap();
        let two_rows = token("m");
        assert_eq!(two_rows.rows(), 2);

        // Re-embedding an older row: the count stays, the replace takes a new
        // row id.
        conn.execute(
            "UPDATE article_embeddings SET updated_at = '2000-01-01 00:00:00' WHERE model_id = 'm'",
            [],
        )
        .unwrap();
        let pinned = token("m");
        assert_eq!(pinned.newest_updated_at, "2000-01-01 00:00:00");
        upsert_article_embedding(&conn, t1, "m", 2, &hash1, &blob).unwrap();
        let replaced = token("m");
        assert_eq!(replaced.rows(), 2);
        assert!(replaced.newest_rowid > pinned.newest_rowid);

        // Deleting a row through the article cascade moves it again.
        conn.execute("DELETE FROM articles WHERE id = ?1", params![t2])
            .unwrap();
        let one_left = token("m");
        assert_eq!(one_left.rows(), 1);
        assert_ne!(one_left, replaced);

        // Both reads stay off the table: rows and token come from the
        // `(model_id, updated_at)` index and the primary key alone.
        let token_plan = plan(&conn, "SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(updated_at), '') FROM article_embeddings WHERE model_id = ?1");
        assert!(
            token_plan.contains("USING COVERING INDEX idx_article_embeddings_model_updated"),
            "token read must be a covering-index search: {token_plan}"
        );
        let stream_plan = plan(
            &conn,
            "SELECT article_id, dim, vector FROM article_embeddings WHERE model_id = ?1",
        );
        assert!(
            stream_plan.contains("USING INDEX idx_article_embeddings_model_updated"),
            "vector stream must seek the model's rows through the index: {stream_plan}"
        );
    }

    /// `EXPLAIN QUERY PLAN` detail lines of `sql`, joined for assertions.
    fn plan(conn: &Connection, sql: &str) -> String {
        conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map(params!["m"], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join(" | ")
    }

    #[test]
    fn embedding_batch_reports_written_ids_and_the_tokens_around_the_write() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/batch.xml",
            None,
            "Batch Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_article(&conn, feed_id, "b1", "One", "body one");
        add_article(&conn, feed_id, "b2", "Two", "body two");
        add_article(&conn, feed_id, "b3", "Three", "body three");
        let id_of = |guid: &str| -> i64 {
            conn.query_row(
                "SELECT id FROM articles WHERE guid = ?1",
                params![guid],
                |r| r.get(0),
            )
            .unwrap()
        };
        let hash_of = |title: &str, body: &str| {
            crate::embeddings::content_hash_for_embedding(title, "Batch Feed", body)
        };
        let (b1, b2, b3) = (id_of("b1"), id_of("b2"), id_of("b3"));
        let (hash1, hash2, hash3) = (
            hash_of("One", "body one"),
            hash_of("Two", "body two"),
            hash_of("Three", "body three"),
        );
        let blob = crate::embeddings::encode_f32_le(&[1.0, 0.0]);
        // Deleted before inference finished: its row must be skipped.
        conn.execute("DELETE FROM articles WHERE id = ?1", params![b3])
            .unwrap();

        let write = upsert_article_embeddings_batch_ids(
            &conn,
            "m",
            &[
                (b1, 2, hash1.clone(), blob.clone()),
                (b2, 2, hash2.clone(), blob.clone()),
                (b3, 2, hash3.clone(), blob.clone()),
            ],
        )
        .unwrap();
        assert_eq!(write.ids, vec![b1, b2]);
        assert_eq!(write.before.rows(), 0);
        assert_eq!(write.after.rows(), 2);
        assert_eq!(write.after, embedding_table_token(&conn, "m").unwrap());

        // An empty batch writes nothing and reports a stable token pair.
        let none = upsert_article_embeddings_batch_ids(&conn, "m", &[]).unwrap();
        assert!(none.ids.is_empty());
        assert_eq!(none.before, none.after);
        assert_eq!(none.before, write.after);

        // Written row count reflects only rows that actually wrote.
        let skipped =
            upsert_article_embeddings_batch_ids(&conn, "m", &[(b3, 2, hash3, blob.clone())])
                .unwrap()
                .ids
                .len();
        assert_eq!(skipped, 0);
        let rewritten = upsert_article_embeddings_batch_ids(&conn, "m", &[(b2, 2, hash2, blob)])
            .unwrap()
            .ids
            .len();
        assert_eq!(rewritten, 1);
    }

    #[test]
    fn migration_v29_applies_cleanly_from_v28() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 28).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        // `to_latest` now includes v46 (ordering indexes for highlights and ai_chat_sessions);
        // v29's own tables are asserted below.
        assert!(version >= 46);
        for table in ["article_triage", "article_ai_tags", "user_interest_signals"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v29 creates {table}");
        }
        let index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_article_triage_status_score'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(index, 1, "v29 creates the triage status index");
    }

    #[test]
    fn migration_v30_applies_cleanly_from_v29() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 29).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        for table in ["topics", "topic_articles", "topic_milestones"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v30 creates {table}");
        }
        for index in [
            "idx_topics_position",
            "idx_topic_articles_topic_score",
            "idx_topic_articles_article",
            "idx_topic_milestones_topic_time",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1",
                    params![index],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v30 creates {index}");
        }
        // Cascades: deleting a topic clears its matches and milestones, never
        // the article.
        let feed_id = insert_feed(
            &conn,
            "https://example.com/v30.xml",
            None,
            "V30 Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id,guid,title,body_text,is_read,is_starred)
             VALUES(?1,'g','Title','body',0,1)",
            params![feed_id],
        )
        .unwrap();
        let article_id = conn.last_insert_rowid();
        conn.execute("INSERT INTO topics(name) VALUES('T')", [])
            .unwrap();
        let topic_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO topic_articles(topic_id,article_id,match_score,match_source)
             VALUES(?1,?2,0.9,'tag')",
            params![topic_id, article_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO topic_milestones(topic_id,article_id,note) VALUES(?1,?2,'n')",
            params![topic_id, article_id],
        )
        .unwrap();
        conn.execute("DELETE FROM topics WHERE id=?1", params![topic_id])
            .unwrap();
        let matches: i64 = conn
            .query_row("SELECT COUNT(*) FROM topic_articles", [], |r| r.get(0))
            .unwrap();
        let milestones: i64 = conn
            .query_row("SELECT COUNT(*) FROM topic_milestones", [], |r| r.get(0))
            .unwrap();
        let (read, starred): (i64, i64) = conn
            .query_row(
                "SELECT is_read, is_starred FROM articles WHERE id=?1",
                params![article_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((matches, milestones), (0, 0));
        assert_eq!((read, starred), (0, 1));
    }

    #[test]
    fn migration_v31_applies_cleanly_from_v30() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 30).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        let has_col: bool = conn
            .prepare("SELECT raw_body_text FROM articles LIMIT 0")
            .is_ok();
        assert!(has_col, "v31 adds raw_body_text column to articles");
    }

    #[test]
    fn migration_v32_applies_cleanly_from_v31() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 31).unwrap();
        register_functions(&conn).unwrap();

        // Populate folders (including an empty folder), standard feeds, and a
        // hidden `ai_dedup` virtual feed before upgrading to v32 so we can
        // confirm counts and payloads remain byte-for-byte identical.
        conn.execute(
            "INSERT INTO folders(id, name, position) VALUES(1, 'News', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO folders(id, name, position) VALUES(2, 'Empty', 1)",
            [],
        )
        .unwrap();

        let feed_a = insert_feed(
            &conn,
            "https://example.com/a.xml",
            None,
            "Alpha Feed",
            None,
            SourceType::Rss,
            Some(1),
        )
        .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "Beta Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let dedup_feed = insert_feed(
            &conn,
            "papr-internal://ai-dedup/folder-1",
            None,
            "AI Dedup Folder 1",
            None,
            SourceType::AiDedup,
            Some(1),
        )
        .unwrap();

        // Standard articles: mix of unread, read, starred, read_later.
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, is_read, is_starred, read_later, article_kind)
             VALUES (?1, 'a1', 'A1', 0, 1, 0, 'standard'),
                    (?1, 'a2', 'A2', 1, 0, 1, 'standard'),
                    (?2, 'b1', 'B1', 0, 0, 1, 'standard'),
                    (?3, 'm1', 'Merged 1', 0, 1, 0, 'ai_merged'),
                    (?3, 'm2', 'Merged 2', 1, 0, 0, 'ai_merged')",
            params![feed_a, feed_b, dedup_feed],
        )
        .unwrap();

        let v31_feed_unreads: Vec<(i64, i64)> = conn
            .prepare(
                "SELECT f.id, (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND a.is_read = 0)
                 FROM feeds f WHERE f.source_type != 'ai_dedup' ORDER BY f.title COLLATE NOCASE",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let v31_folders: Vec<(i64, String, i64, i64)> = conn
            .prepare(
                "SELECT fl.id, fl.name, fl.position,
                        (SELECT COUNT(*) FROM articles a
                         JOIN feeds f ON f.id = a.feed_id
                         WHERE f.folder_id = fl.id AND a.is_read = 0) AS unread_count
                 FROM folders fl
                 ORDER BY fl.position, fl.name",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let v31_unread_a = count_feed_unread(&conn, feed_a).unwrap();
        let v31_smart = smart_counts(&conn).unwrap();

        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);

        let old_index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_articles_unread'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_index, 0, "v32 drops idx_articles_unread");

        for index in [
            "idx_articles_unread_feed",
            "idx_articles_ai_merged",
            "idx_feeds_folder",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1",
                    params![index],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v32 creates {index}");
        }

        // Exact parity across all sidebar count queries,
        // including hidden `ai_dedup` feed handling and empty folders.
        let latest_feed_unreads: Vec<(i64, i64)> = list_feeds(&conn)
            .unwrap()
            .into_iter()
            .map(|f| (f.id, f.unread_count))
            .collect();
        assert_eq!(latest_feed_unreads, v31_feed_unreads);
        assert_eq!(
            feed_by_id(&conn, feed_a).unwrap().unwrap().unread_count,
            v31_unread_a
        );
        let latest_folders: Vec<(i64, String, i64, i64)> = list_folders(&conn)
            .unwrap()
            .into_iter()
            .map(|f| (f.id, f.name, f.position, f.unread_count))
            .collect();
        assert_eq!(latest_folders, v31_folders);
        assert_eq!(count_feed_unread(&conn, feed_a).unwrap(), v31_unread_a);
        assert_eq!(smart_counts(&conn).unwrap(), v31_smart);
        // Sanity-check the actual counts (folder 1 includes 1 standard unread +
        // 1 hidden ai_dedup unread = 2; empty folder = 0; smart counts =
        // (3 unread, 2 starred, 2 read_later, 2 ai_merged, 0 highlights)).
        let folders = list_folders(&conn).unwrap();
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].unread_count, 2);
        assert_eq!(folders[1].unread_count, 0);
        assert_eq!(v31_smart, (3, 2, 2, 2, 0));
    }

    #[test]
    fn sidebar_count_queries_use_v32_covering_indexes() {
        // Fresh v32 database without ANALYZE: the new covering partial indexes
        // must produce optimal plans without relying on `sqlite_stat1`.
        let conn = test_conn();

        let explain = |sql: &str| -> Vec<String> {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            stmt.query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };

        let has_articles_table_scan = |plan: &[String]| -> bool {
            plan.iter().any(|line| {
                (line == "SCAN articles" || line.starts_with("SCAN articles "))
                    && !line.contains("USING COVERING INDEX")
            })
        };

        let list_feeds_plan = explain(&format!(
            "{FEED_COLUMNS} WHERE f.source_type != 'ai_dedup' ORDER BY f.title COLLATE NOCASE"
        ));
        assert!(
            list_feeds_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_unread_feed (feed_id=?)")),
            "list_feeds should use covering idx_articles_unread_feed, got: {list_feeds_plan:?}"
        );
        assert!(
            !has_articles_table_scan(&list_feeds_plan),
            "list_feeds must not full-scan articles, got: {list_feeds_plan:?}"
        );

        let feed_by_id_plan = explain(&format!("{FEED_COLUMNS} WHERE f.id = 1"));
        assert!(
            feed_by_id_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_unread_feed (feed_id=?)")),
            "feed_by_id should use covering idx_articles_unread_feed, got: {feed_by_id_plan:?}"
        );

        let count_feed_unread_plan =
            explain("SELECT COUNT(*) FROM articles WHERE feed_id = 1 AND is_read = 0");
        assert!(
            count_feed_unread_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_unread_feed (feed_id=?)")),
            "count_feed_unread should use covering idx_articles_unread_feed, got: {count_feed_unread_plan:?}"
        );

        let list_folders_plan = explain(
            "SELECT fl.id, fl.name, fl.position, fl.parent_id,
                    (SELECT COUNT(*) FROM articles a
                     JOIN feeds f ON f.id = a.feed_id
                     WHERE f.folder_id = fl.id AND a.is_read = 0) AS unread_count
             FROM folders fl
             ORDER BY fl.position, fl.name",
        );
        assert!(
            list_folders_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_feeds_folder (folder_id=?)")),
            "list_folders should use covering idx_feeds_folder, got: {list_folders_plan:?}"
        );
        assert!(
            list_folders_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_unread_feed (feed_id=?)")),
            "list_folders should use covering idx_articles_unread_feed, got: {list_folders_plan:?}"
        );
        assert!(
            !has_articles_table_scan(&list_folders_plan),
            "list_folders must not full-scan articles, got: {list_folders_plan:?}"
        );

        let smart_counts_plan = explain(
            "SELECT
                (SELECT COUNT(*) FROM articles WHERE is_read = 0),
                (SELECT COUNT(*) FROM articles WHERE is_starred = 1),
                (SELECT COUNT(*) FROM articles WHERE read_later = 1),
                (SELECT COUNT(*) FROM articles WHERE article_kind = 'ai_merged')",
        );
        assert!(
            smart_counts_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_unread_feed")),
            "smart_counts should use covering idx_articles_unread_feed, got: {smart_counts_plan:?}"
        );
        assert!(
            smart_counts_plan
                .iter()
                .any(|line| line.contains("COVERING INDEX idx_articles_ai_merged (article_kind=?)")),
            "smart_counts should use covering idx_articles_ai_merged, got: {smart_counts_plan:?}"
        );
        assert!(
            !has_articles_table_scan(&smart_counts_plan),
            "smart_counts must have zero full table scans of articles, got: {smart_counts_plan:?}"
        );
    }

    #[test]
    fn migration_v33_applies_cleanly_from_v32() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 32).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name = 'idx_articles_feed_fetched_starred'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "v33 creates idx_articles_feed_fetched_starred");
    }

    #[test]
    fn migration_v34_applies_cleanly_from_v33() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 33).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare("SELECT is_stale FROM article_embeddings LIMIT 0")
                .is_ok(),
            "v34 adds is_stale column to article_embeddings"
        );
        for index in ["idx_article_embeddings_stale", "idx_articles_fetched_at"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1",
                    params![index],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v34 creates {index}");
        }
        for trigger in [
            "article_embeddings_article_au",
            "article_embeddings_feed_au",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name=?1",
                    params![trigger],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "v34 creates {trigger}");
        }
    }

    #[test]
    fn migration_v35_applies_cleanly_from_v34() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 34).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare("SELECT expires_at, action_config FROM rules LIMIT 0")
                .is_ok(),
            "v35 adds expires_at and action_config columns to rules"
        );
    }

    /// Insert one article and its AI tags; returns the article id.
    fn add_tagged_article(
        conn: &Connection,
        feed_id: i64,
        guid: &str,
        published_at: &str,
        tags: &[(&str, &str)],
    ) -> i64 {
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, published_at)
             VALUES (?1, ?2, ?2, ?3)",
            params![feed_id, guid, published_at],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        for (norm, display) in tags {
            conn.execute(
                "INSERT INTO article_ai_tags(article_id, tag_norm, tag_display)
                 VALUES (?1, ?2, ?3)",
                params![id, norm, display],
            )
            .unwrap();
        }
        id
    }

    fn tag_norms(rows: Vec<TagSuggestion>) -> Vec<String> {
        rows.into_iter().map(|r| r.tag_norm).collect()
    }

    #[test]
    fn suggest_tags_ranks_cooccurrence_then_count_then_recency() {
        let conn = test_conn();
        let feed = insert_feed(
            &conn,
            "https://example.com/tags.xml",
            None,
            "Tags",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_tagged_article(
            &conn,
            feed,
            "a1",
            "2026-01-01T00:00:00Z",
            &[("rust", "Rust"), ("sqlite", "SQLite")],
        );
        add_tagged_article(
            &conn,
            feed,
            "a2",
            "2026-02-01T00:00:00Z",
            &[("rust", "Rust"), ("tauri", "Tauri")],
        );
        add_tagged_article(
            &conn,
            feed,
            "a3",
            "2026-03-01T00:00:00Z",
            &[("sqlite", "SQLite"), ("postgres", "Postgres")],
        );

        // No selection: most common first, ties broken by recency.
        let all = suggest_tags(&conn, None, &[], 40).unwrap();
        assert_eq!(
            tag_norms(all.clone()),
            vec!["sqlite", "rust", "postgres", "tauri"]
        );
        assert_eq!(all[0].last_used_at, "2026-03-01T00:00:00Z");
        assert_eq!(all[0].article_count, 2);
        assert_eq!(all[0].co_occurring_count, 0);

        // A picked tag pulls its co-occurring tags ahead of more common ones.
        let near_tauri = suggest_tags(&conn, None, &["tauri".into()], 40).unwrap();
        assert_eq!(
            tag_norms(near_tauri.clone()),
            vec!["rust", "tauri", "sqlite", "postgres"]
        );
        assert_eq!(near_tauri[0].co_occurring_count, 1);

        // Case-insensitive substring filter, matching `unicode_lower`.
        assert_eq!(
            tag_norms(suggest_tags(&conn, Some("SQL"), &[], 40).unwrap()),
            vec!["sqlite"]
        );
    }

    #[test]
    fn suggest_tags_dedupes_by_norm_and_uses_latest_display() {
        let conn = test_conn();
        let feed = insert_feed(
            &conn,
            "https://example.com/dedupe.xml",
            None,
            "Dedupe",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_tagged_article(
            &conn,
            feed,
            "a1",
            "2026-01-01T00:00:00Z",
            &[("sqlite", "SQLite")],
        );
        add_tagged_article(
            &conn,
            feed,
            "a2",
            "2026-02-01T00:00:00Z",
            &[("sqlite", "sqlite")],
        );

        let rows = suggest_tags(&conn, None, &[], 40).unwrap();
        assert_eq!(rows.len(), 1, "one row per normalized tag");
        assert_eq!(
            rows[0].tag_display, "sqlite",
            "newest article's spelling wins"
        );
        assert_eq!(rows[0].article_count, 2);
    }

    #[test]
    fn suggest_tags_empty_library_and_non_standard_articles() {
        let conn = test_conn();
        assert!(suggest_tags(&conn, None, &[], 40).unwrap().is_empty());

        let feed = insert_feed(
            &conn,
            "https://example.com/kind.xml",
            None,
            "Kind",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_tagged_article(
            &conn,
            feed,
            "a1",
            "2026-01-01T00:00:00Z",
            &[("rust", "Rust")],
        );
        // AI-merged digests are never lane candidates, so their tags must not
        // be suggested either.
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, article_kind)
             VALUES (?1, 'merged', 'Merged', 'ai_merged')",
            params![feed],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO article_ai_tags(article_id, tag_norm, tag_display)
             VALUES (?1, 'digest', 'Digest')",
            params![conn.last_insert_rowid()],
        )
        .unwrap();

        assert_eq!(
            tag_norms(suggest_tags(&conn, None, &[], 40).unwrap()),
            vec!["rust"]
        );
    }

    #[test]
    fn migration_v36_applies_cleanly_from_v35() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 35).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT feed_id, target_url, item_selector, title_selector, link_selector, summary_selector, date_selector, image_selector, link_attr FROM html_selector_recipes LIMIT 0"
            )
            .is_ok(),
            "v36 creates html_selector_recipes table"
        );
    }

    #[test]
    fn migration_v37_applies_cleanly_from_v36() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 36).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT article_id, lang, block_key, source_hash, translated_html
                 FROM article_translation_blocks LIMIT 0"
            )
            .is_ok(),
            "v37 creates article_translation_blocks table"
        );
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name = 'idx_article_translation_blocks_lookup'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 1, "v37 creates idx_article_translation_blocks_lookup");
    }

    #[test]
    fn migration_v38_applies_cleanly_from_v37() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 37).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT duration_secs, transcript_url, transcript_type,
                        podcast_guide, podcast_deep_read, chapters_url, chapters_json
                 FROM articles LIMIT 0"
            )
            .is_ok(),
            "v38/v42 add podcast duration, transcript, study cache, and chapters columns to articles"
        );
        assert!(
            conn.prepare(
                "SELECT article_id, url, file_path, mime_type, total_bytes, downloaded_bytes,
                        status, error, created_at, updated_at, last_accessed_at, completed_at
                 FROM podcast_downloads LIMIT 0"
            )
            .is_ok(),
            "v42 adds podcast_downloads table"
        );
    }

    #[test]
    fn v42_migration_adds_chapters_columns_and_podcast_downloads_table() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 41).unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/pod.xml",
            None,
            "Pod",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title) VALUES (?1, 'g1', 'Existing Episode')",
            params![feed_id],
        )
        .unwrap();
        let article_id = conn.last_insert_rowid();

        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);

        let before = get_article(&conn, article_id).unwrap();
        assert_eq!(before.chapters_url, None);
        assert_eq!(before.chapters_json, None);

        let json = r#"[{"startSec":0,"title":"Intro"},{"startSec":120,"title":"Topic"}]"#;
        set_article_chapters(&conn, article_id, json).unwrap();
        let after = get_article(&conn, article_id).unwrap();
        assert_eq!(after.chapters_json.as_deref(), Some(json));

        let dl = upsert_podcast_download(
            &conn,
            article_id,
            "https://example.com/ep1.mp3",
            "/tmp/ep1.mp3",
            Some("audio/mpeg"),
            Some(1024),
        )
        .unwrap();
        assert_eq!(dl.status, "downloading");
        update_podcast_download_progress(&conn, article_id, 512, Some(1024)).unwrap();
        let done =
            complete_podcast_download(&conn, article_id, "/tmp/ep1.mp3", Some("audio/mpeg"), 1024)
                .unwrap();
        assert_eq!(done.status, "completed");
        assert_eq!(done.downloaded_bytes, 1024);
        assert_eq!(total_completed_podcast_download_bytes(&conn).unwrap(), 1024);
        let removed_path = delete_podcast_download(&conn, article_id).unwrap();
        assert_eq!(removed_path.as_deref(), Some("/tmp/ep1.mp3"));
        assert!(get_podcast_download(&conn, article_id).unwrap().is_none());
    }

    #[test]
    fn migration_v39_applies_cleanly_from_v38() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 38).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT article_id, position_secs, duration_secs, updated_at
                 FROM podcast_playback_positions LIMIT 0"
            )
            .is_ok(),
            "v39 creates podcast_playback_positions table"
        );
    }

    #[test]
    fn migration_v43_applies_cleanly_from_v39() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 39).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT feed_id, script_name, args, timeout_secs
                 FROM custom_script_sources LIMIT 0"
            )
            .is_ok(),
            "v40 creates custom_script_sources table"
        );
        assert!(
            conn.prepare(
                "SELECT id, cadence, time_of_day, backfill_days FROM briefing_schedules LIMIT 0"
            )
            .is_ok(),
            "v43 creates briefing_schedules table"
        );
        assert!(
            conn.prepare("SELECT id, schedule_id, scheduled_date, status, delivery_log_json FROM briefing_runs LIMIT 0")
                .is_ok(),
            "v43 creates briefing_runs table"
        );
        assert!(
            conn.prepare("SELECT schedule_id, scheduled_date FROM ai_briefings LIMIT 0")
                .is_ok(),
            "v43 adds schedule provenance columns to ai_briefings"
        );
    }

    #[test]
    fn migration_v41_applies_cleanly_from_v40() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 40).unwrap();
        conn.execute(
            "INSERT INTO feeds(id, feed_url, title) VALUES(1, 'https://example.com/rss', 'Existing')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title) VALUES(1, 'g1', 'Existing Article')",
            [],
        )
        .unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        let feed = feed_by_id(&conn, 1).unwrap().unwrap();
        assert_eq!(feed.title, "Existing");
        assert_eq!(feed.consecutive_failures, 0);
        assert!(feed.last_success_at.is_none());
        assert!(feed.last_error_class.is_none());
        assert!(feed.next_retry_at.is_none());
        assert!(feed.auto_paused_at.is_none());
    }

    #[test]
    fn migration_v44_applies_cleanly_from_v43() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 43).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        assert!(
            conn.prepare(
                "SELECT domain, record_key, deleted_at FROM cloud_sync_tombstones LIMIT 0"
            )
            .is_ok(),
            "v44 creates cloud_sync_tombstones"
        );
        assert!(
            conn.prepare(
                "SELECT article_id, is_read_at, is_starred_at, read_later_at
                 FROM cloud_sync_article_timestamps LIMIT 0"
            )
            .is_ok(),
            "v44 creates cloud_sync_article_timestamps"
        );
        assert!(
            conn.prepare(
                "SELECT domain, local_id, sync_key, updated_at FROM cloud_sync_entity_meta LIMIT 0"
            )
            .is_ok(),
            "v44 creates cloud_sync_entity_meta"
        );
    }

    #[test]
    fn migration_v45_applies_cleanly_from_v44() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 44).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 45);
        assert!(
            conn.prepare(
                "SELECT stability, difficulty, reps, lapses, state, last_reviewed_at, due_at, review_suspended
                 FROM highlights LIMIT 0"
            )
            .is_ok(),
            "v45 adds FSRS review columns to highlights"
        );
    }

    #[test]
    fn migration_v46_applies_cleanly_from_v45() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 45).unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 46);
        let idx_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index'
                   AND name IN ('idx_highlights_created', 'idx_ai_chat_sessions_updated')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx_count, 2);
    }

    #[test]
    fn migration_v47_normalises_highlight_created_at_to_one_format() {
        // v47 keeps `highlights.created_at` in one format so the v46 raw-column
        // sort (`ORDER BY created_at DESC, id DESC`) stays chronological.
        // Build the pre-v47 state: one cloud-synced row carrying the RFC 3339
        // `T` form that `export_highlights`' `strftime('%Y-%m-%dT%H:%M:%fZ')`
        // produces, and one local row in the `datetime('now')` space form.
        // Under byte comparison `T` (0x54) sorts after a space (0x20), so the
        // earlier `08:00` cloud row would have been listed *above* the later
        // `09:00` local row.
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 46).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/f.xml', 'F')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title) VALUES (1, 'g1', 'A')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO highlights(article_id, quote, created_at)
             VALUES (1, 'cloud', '2024-01-15T08:00:00.000Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO highlights(article_id, quote, created_at)
             VALUES (1, 'local', '2024-01-15 09:00:00')",
            [],
        )
        .unwrap();

        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 47, "v47 must have applied, got {version}");

        let rows: Vec<(String, String)> = conn
            .prepare("SELECT quote, created_at FROM highlights ORDER BY created_at DESC, id DESC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("local".to_string(), "2024-01-15 09:00:00".to_string()),
                ("cloud".to_string(), "2024-01-15 08:00:00".to_string()),
            ],
            "v47 must normalise the T form so raw-column ordering is chronological"
        );
    }

    #[test]
    fn custom_script_sources_crud_and_opml_export_omission() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();

        let rss_id = insert_feed(
            &conn,
            "https://example.com/feed.xml",
            Some("https://example.com"),
            "Example RSS",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let script_id = insert_feed(
            &conn,
            "custom-script://portal.py",
            None,
            "Internal Portal",
            None,
            SourceType::CustomScript,
            None,
        )
        .unwrap();

        let cfg = CustomScriptConfig {
            script_name: "portal.py".into(),
            args: Some("--limit 20".into()),
            timeout_secs: 45,
        };
        upsert_custom_script_config(&conn, script_id, &cfg).unwrap();
        assert_eq!(
            get_custom_script_config(&conn, script_id).unwrap(),
            Some(cfg.clone())
        );

        // Plain HTTP refresh and OPML export both omit custom_script sources.
        let http_feeds = feeds_to_refresh(&conn).unwrap();
        assert_eq!(http_feeds.len(), 1);
        assert_eq!(http_feeds[0].0, rss_id);

        let exported = feeds_for_export(&conn).unwrap();
        assert_eq!(exported.len(), 1);
        assert_eq!(exported[0].1, "https://example.com/feed.xml");
        assert!(exported
            .iter()
            .all(|(_, url, _)| !url.contains("portal.py")));

        // Sync URLs also omit custom_script sources.
        let sync_urls = feed_urls_for_sync(&conn).unwrap();
        assert_eq!(sync_urls, vec!["https://example.com/feed.xml"]);

        // Scoped custom_script refresh queries return only the script feed.
        assert_eq!(custom_script_feeds_to_refresh(&conn).unwrap().len(), 1);
        assert_eq!(
            custom_script_feeds_for_feed(&conn, script_id)
                .unwrap()
                .len(),
            1
        );
        assert!(custom_script_feeds_for_feed(&conn, rss_id)
            .unwrap()
            .is_empty());

        // Cascade delete removes custom_script_sources row.
        delete_feed(&conn, script_id).unwrap();
        assert_eq!(get_custom_script_config(&conn, script_id).unwrap(), None);
    }

    #[test]
    fn podcast_guide_and_deep_read_persist_and_overwrite() {
        let (conn, article_id) = test_db();
        let initial = get_article(&conn, article_id).unwrap();
        assert_eq!(initial.podcast_guide, None);
        assert_eq!(initial.podcast_deep_read, None);

        set_podcast_guide(&conn, article_id, "## Takeaway\nGreat episode [01:20]").unwrap();
        set_podcast_deep_read(&conn, article_id, "# Deep Dive\nFull analysis [03:45]").unwrap();

        let loaded = get_article(&conn, article_id).unwrap();
        assert_eq!(
            loaded.podcast_guide.as_deref(),
            Some("## Takeaway\nGreat episode [01:20]")
        );
        assert_eq!(
            loaded.podcast_deep_read.as_deref(),
            Some("# Deep Dive\nFull analysis [03:45]")
        );

        set_podcast_guide(&conn, article_id, "## Updated Guide").unwrap();
        let updated = get_article(&conn, article_id).unwrap();
        assert_eq!(updated.podcast_guide.as_deref(), Some("## Updated Guide"));
        assert_eq!(
            updated.podcast_deep_read.as_deref(),
            Some("# Deep Dive\nFull analysis [03:45]")
        );
    }

    #[test]
    fn translation_blocks_checkpoint_resume_and_clear() {
        let (conn, article_id) = test_db();
        let b0 = TranslatedBlock {
            key: "b0".into(),
            html: "<p>第一段</p>".into(),
        };
        let b1 = TranslatedBlock {
            key: "b1".into(),
            html: "<p>第二段</p>".into(),
        };
        upsert_translation_blocks(
            &conn,
            article_id,
            "zh",
            "hash-v1",
            std::slice::from_ref(&b0),
        )
        .unwrap();
        // Matching source hash returns checkpointed blocks; mismatched hash returns empty.
        assert_eq!(
            get_translation_blocks(&conn, article_id, "zh", Some("hash-v1")).unwrap(),
            vec![b0.clone()]
        );
        assert!(
            get_translation_blocks(&conn, article_id, "zh", Some("hash-v2"))
                .unwrap()
                .is_empty()
        );
        // Upserting a second batch preserves the first and adds the new block.
        upsert_translation_blocks(
            &conn,
            article_id,
            "zh",
            "hash-v1",
            std::slice::from_ref(&b1),
        )
        .unwrap();
        assert_eq!(
            get_translation_blocks(&conn, article_id, "zh", Some("hash-v1")).unwrap(),
            vec![b0.clone(), b1.clone()]
        );
        // Setting the article translation makes get_article return translated_blocks.
        set_translation(
            &conn,
            article_id,
            "<p>第一段</p><p>第二段</p>",
            "zh",
            Some("标题"),
        )
        .unwrap();
        let detail = get_article(&conn, article_id).unwrap();
        assert_eq!(detail.translated_blocks, vec![b0, b1]);
        // Clearing drops only that language's blocks.
        clear_translation_blocks(&conn, article_id, "zh").unwrap();
        assert!(get_translation_blocks(&conn, article_id, "zh", None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn startup_migrations_preserve_existing_databases() {
        for version in [
            0, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
            40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52,
        ] {
            let path = std::env::temp_dir().join(format!(
                "papr-migrations-{}-{}-{}.db",
                std::process::id(),
                version,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let mut conn = Connection::open(&path).unwrap();
            MIGRATIONS.to_version(&mut conn, version.min(51)).unwrap();
            if version > 0 {
                conn.execute("INSERT INTO feeds(id,feed_url,title) VALUES(1,'https://example.com/rss','Preserved')", []).unwrap();
                conn.execute("INSERT INTO articles(feed_id,guid,title,is_starred) VALUES(1,'one','Article',1)", []).unwrap();
            }
            if version >= 20 {
                conn.execute("UPDATE feeds SET custom_favicon=1", [])
                    .unwrap();
            }
            if version >= 21 {
                conn.execute("UPDATE feeds SET position=42", []).unwrap();
            }
            if version == 52 {
                // A database from a *future* build (higher schema version than
                // this binary knows) must be refused, not silently migrated.
                conn.pragma_update(None, "user_version", 52).unwrap();
            }
            drop(conn);
            let result = open(&path);
            if version == 52 {
                assert!(result.is_err());
                let conn = Connection::open(&path).unwrap();
                assert_eq!(
                    conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                        .unwrap(),
                    52
                );
            } else {
                let conn = result.unwrap();
                assert_eq!(
                    conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                        .unwrap(),
                    51
                );
                if version > 0 {
                    let values: (String, i64, i64) = conn
                        .query_row(
                            "SELECT title,custom_favicon,position FROM feeds WHERE id=1",
                            [],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .unwrap();
                    assert_eq!(
                        values,
                        (
                            "Preserved".into(),
                            i64::from(version >= 20),
                            if version >= 21 { 42 } else { 0 }
                        )
                    );
                    assert_eq!(
                        conn.query_row(
                            "SELECT is_starred FROM articles WHERE guid='one'",
                            [],
                            |r| r.get::<_, i64>(0)
                        )
                        .unwrap(),
                        1
                    );
                }
            }
            std::fs::remove_file(path).unwrap();
        }
    }

    /// An in-memory database with all migrations applied and one feed +
    /// article inserted, so highlight FKs resolve. Returns `(conn, article_id)`.
    fn test_db() -> (Connection, i64) {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_latest(&mut conn).unwrap();
        // The production `open` / `open_reader` register custom SQL functions;
        // the in-memory test connection must too so `preview_rule`'s
        // `unicode_lower` resolves.
        register_functions(&conn).unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/feed.xml",
            None,
            "Example Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let article = NewArticle {
            guid: "g1".into(),
            url: Some("https://example.com/a1".into()),
            title: "An Article".into(),
            author: None,
            summary: None,
            content_html: Some("<p>body</p>".into()),
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(&conn, feed_id, &article, false, &[]).unwrap();
        let article_id: i64 = conn
            .query_row("SELECT id FROM articles", [], |r| r.get(0))
            .unwrap();
        (conn, article_id)
    }

    #[test]
    fn due_logic_respects_per_feed_and_global_intervals() {
        let (conn, _) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let global = 30;

        // Never fetched → always due, whatever the interval.
        assert!(feeds_due_for_refresh(&conn, global)
            .unwrap()
            .iter()
            .any(|(id, ..)| *id == feed_id));

        // Just fetched → not due under the 30-minute global interval.
        set_feed_fetch_state(&conn, feed_id, None, None, None).unwrap();
        assert!(
            feeds_due_for_refresh(&conn, global).unwrap().is_empty(),
            "a just-fetched feed should not be due"
        );

        // Backdate the fetch 20 minutes: still under the 30-minute global…
        conn.execute(
            "UPDATE feeds SET last_fetched_at = datetime('now', '-20 minutes') WHERE id = ?1",
            params![feed_id],
        )
        .unwrap();
        assert!(feeds_due_for_refresh(&conn, global).unwrap().is_empty());

        // …but a 15-minute per-feed override makes it due.
        set_feed_refresh_interval(&conn, feed_id, Some(15)).unwrap();
        assert!(!feeds_due_for_refresh(&conn, global).unwrap().is_empty());

        // The "off" sentinel opts the feed out entirely, even when overdue.
        set_feed_refresh_interval(&conn, feed_id, Some(REFRESH_OFF_MINUTES)).unwrap();
        assert!(feeds_due_for_refresh(&conn, global).unwrap().is_empty());

        // Clearing the override returns the feed to the global interval: with
        // the 20-minute-old fetch and a 5-minute global, it is due again.
        set_feed_refresh_interval(&conn, feed_id, None).unwrap();
        assert!(!feeds_due_for_refresh(&conn, 5).unwrap().is_empty());
    }

    #[test]
    fn open_mode_round_trips_and_clears() {
        let (conn, _) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();

        // Fresh feed follows the default.
        assert_eq!(list_feeds(&conn).unwrap()[0].open_mode, None);

        set_feed_open_mode(&conn, feed_id, Some("web")).unwrap();
        assert_eq!(
            list_feeds(&conn).unwrap()[0].open_mode.as_deref(),
            Some("web")
        );

        // `None` reverts to the default.
        set_feed_open_mode(&conn, feed_id, None).unwrap();
        assert_eq!(list_feeds(&conn).unwrap()[0].open_mode, None);
    }

    #[test]
    fn preview_translation_cache_is_keyed_by_language_and_engine() {
        let (conn, id) = test_db();

        set_preview_translation(&conn, id, "标题", "摘要", "zh", "google").unwrap();
        set_preview_translation(&conn, id, "題名", "要約", "ja", "google").unwrap();
        set_preview_translation(&conn, id, "見出し", "抜粋", "ja", "deepl").unwrap();

        assert_eq!(
            get_preview_translation(&conn, id, "zh", "google").unwrap(),
            Some(("标题".into(), "摘要".into()))
        );
        assert_eq!(
            get_preview_translation(&conn, id, "ja", "google").unwrap(),
            Some(("題名".into(), "要約".into()))
        );
        assert_eq!(
            get_preview_translation(&conn, id, "ja", "deepl").unwrap(),
            Some(("見出し".into(), "抜粋".into()))
        );
        assert_eq!(
            get_preview_translation(&conn, id, "en", "google").unwrap(),
            None
        );
    }

    #[test]
    fn preview_translation_cache_is_cleared_when_source_preview_changes() {
        let (conn, id) = test_db();

        set_preview_translation(&conn, id, "标题", "摘要", "zh", "google").unwrap();
        conn.execute(
            "UPDATE articles SET title = ?2, body_text = ?3 WHERE id = ?1",
            params![id, "New title", "New body"],
        )
        .unwrap();

        assert_eq!(
            get_preview_translation(&conn, id, "zh", "google").unwrap(),
            None
        );
    }

    #[test]
    fn translation_round_trips_through_get_article() {
        let (conn, id) = test_db();
        // No translation cached on a fresh article.
        let before = get_article(&conn, id).unwrap();
        assert_eq!(before.translated_html, None);
        assert_eq!(before.translated_lang, None);
        assert_eq!(before.translated_title, None);

        set_translation(&conn, id, "<p>译文</p>", "zh", Some("译文标题")).unwrap();

        let after = get_article(&conn, id).unwrap();
        assert_eq!(after.translated_html.as_deref(), Some("<p>译文</p>"));
        assert_eq!(after.translated_lang.as_deref(), Some("zh"));
        assert_eq!(after.translated_title.as_deref(), Some("译文标题"));
    }

    #[test]
    fn set_translation_overwrites_a_previous_language() {
        let (conn, id) = test_db();
        set_translation(&conn, id, "<p>译文</p>", "zh", Some("标题")).unwrap();
        // A re-translation into another language carries its own title; a
        // `None` (no title produced) must clear the stale one, never leave a
        // title from the previous language behind.
        set_translation(&conn, id, "<p>translation</p>", "en", None).unwrap();
        let after = get_article(&conn, id).unwrap();
        assert_eq!(after.translated_html.as_deref(), Some("<p>translation</p>"));
        assert_eq!(after.translated_lang.as_deref(), Some("en"));
        assert_eq!(after.translated_title, None);
    }

    #[test]
    fn set_extracted_html_clears_translations_bound_to_the_old_body() {
        let (conn, id) = test_db();
        upsert_translation_blocks(
            &conn,
            id,
            "zh",
            "hash-v1",
            &[TranslatedBlock {
                key: "b0".into(),
                html: "<p>旧译文</p>".into(),
            }],
        )
        .unwrap();
        set_translation(&conn, id, "<p>旧译文</p>", "zh", Some("旧标题")).unwrap();

        set_extracted_html(&conn, id, "<p>new full text</p>", None).unwrap();

        let after = get_article(&conn, id).unwrap();
        assert_eq!(after.translated_html, None);
        assert_eq!(after.translated_lang, None);
        assert_eq!(after.translated_title, None);
        assert!(get_translation_blocks(&conn, id, "zh", None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn set_extracted_html_backfills_missing_image_url() {
        let (conn, id) = test_db();
        set_extracted_html(
            &conn,
            id,
            "<p>full text</p>",
            Some("https://ex.com/lead.jpg"),
        )
        .unwrap();

        let after = get_article(&conn, id).unwrap();
        assert_eq!(after.extracted_html.as_deref(), Some("<p>full text</p>"));
        assert_eq!(after.image_url.as_deref(), Some("https://ex.com/lead.jpg"));
    }

    #[test]
    fn set_extracted_html_keeps_existing_image_url() {
        let (conn, id) = test_db();
        conn.execute(
            "UPDATE articles SET image_url = ?2 WHERE id = ?1",
            params![id, "https://ex.com/feed.jpg"],
        )
        .unwrap();

        set_extracted_html(
            &conn,
            id,
            "<p>full text</p>",
            Some("https://ex.com/lead.jpg"),
        )
        .unwrap();

        let after = get_article(&conn, id).unwrap();
        assert_eq!(after.image_url.as_deref(), Some("https://ex.com/feed.jpg"));
    }

    #[test]
    fn card_image_backfill_scan_reads_extracted_html() {
        let (conn, id) = test_db();
        set_extracted_html(
            &conn,
            id,
            r#"<p>full text</p><img src="https://ex.com/from-extracted.jpg">"#,
            None,
        )
        .unwrap();

        let updates = card_image_backfill_scan(&conn).unwrap();
        assert_eq!(
            updates,
            vec![(id, "https://ex.com/from-extracted.jpg".into())]
        );
    }

    #[test]
    fn card_image_backfill_scan_includes_blank_image_url() {
        // A row whose `image_url` is blank (`''`, not NULL) must still be
        // scanned: `set_extracted_html`/`apply_card_images` treat NULL *or*
        // blank as missing, so a scan that only matched NULL would leave blank
        // rows permanently un-backfilled.
        let (conn, id) = test_db();
        conn.execute(
            "UPDATE articles
                SET image_url = '',
                    content_html = '<p>x</p><img src=\"https://ex.com/blank.jpg\">'
              WHERE id = ?1",
            [id],
        )
        .unwrap();

        let updates = card_image_backfill_scan(&conn).unwrap();
        assert_eq!(updates, vec![(id, "https://ex.com/blank.jpg".into())]);
    }

    /// Compact `NewHighlight` builder for the highlight tests.
    fn hl<'a>(
        article_id: i64,
        quote: &'a str,
        prefix: &'a str,
        suffix: &'a str,
        text_offset: i64,
        color: &'a str,
        note: &'a str,
    ) -> NewHighlight<'a> {
        NewHighlight {
            article_id,
            quote,
            prefix,
            suffix,
            text_offset,
            color,
            note,
        }
    }

    #[test]
    fn parser_article_refresh_updates_markup_clears_junk_and_keeps_user_state() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            Some("https://x.com/jack"),
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let mut article = NewArticle {
            guid: "800".into(),
            url: Some("https://x.com/jack/status/800".into()),
            title: "jack".into(),
            author: None,
            summary: Some("old summary".into()),
            content_html: Some("<div>old bare markup</div>".into()),
            body_text: "old body".into(),
            image_url: None,
            published_at: Some("2026-09-13T06:20:00+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &[]).unwrap());
        let id: i64 = conn
            .query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = '800'",
                params![feed_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            article_feed_source_type(&conn, id).unwrap().as_deref(),
            Some("x")
        );

        // Unchanged markup is a no-op (a refresh re-renders the same tweet
        // thousands of times; it must not churn the WAL or re-index FTS).
        assert!(!refresh_parser_article(&conn, feed_id, &article).unwrap());

        // Simulate an article stored by an older version: a bare body, a web
        // extraction of x.com's SPA shell in `extracted_html`, and user state.
        conn.execute(
            "UPDATE articles SET is_read = 1, is_starred = 1, read_later = 1,
                    extracted_html = '<p>Log in or sign up for X</p>'
              WHERE id = ?1",
            params![id],
        )
        .unwrap();

        article.content_html = Some("<div class=\"x-tweet\">card</div>".into());
        article.body_text = "new body".into();
        article.summary = Some("new summary".into());
        assert!(refresh_parser_article(&conn, feed_id, &article).unwrap());

        let (content, extracted, body, is_read, starred, later, summary): (
            Option<String>,
            Option<String>,
            String,
            i64,
            i64,
            i64,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT content_html, extracted_html, body_text, is_read, is_starred,
                        read_later, summary
                   FROM articles WHERE id = ?1",
                params![id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .unwrap();
        // Renderer-owned columns follow the new render.
        assert_eq!(
            content.as_deref(),
            Some("<div class=\"x-tweet\">card</div>")
        );
        assert_eq!(body, "new body");
        assert_eq!(summary.as_deref(), Some("new summary"));
        // The junk extraction is gone: it can only ever have been the site's
        // logged-out shell, and it must not win over the card.
        assert_eq!(extracted, None);
        // The user's own state survives a re-render.
        assert_eq!((is_read, starred, later), (1, 1, 1));

        // The search index follows the body it indexes.
        let indexed: String = conn
            .query_row(
                "SELECT body FROM articles_fts WHERE rowid = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(indexed, "new body");
    }

    #[test]
    fn refresh_parser_article_backfills_url_without_touching_the_body() {
        // The xiaohongshu pending-retry path can re-render a stored row to
        // byte-identical markup while carrying the permalink the anonymous
        // card was stored without — the URL backfill must land on its own,
        // not only when the body happens to change.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895",
            None,
            "给我开饭",
            None,
            SourceType::Xiaohongshu,
            None,
        )
        .unwrap();
        let article = NewArticle {
            guid: "xhs-5e47b1ed0000000001006895-1794462771000-bd93f046".into(),
            url: None,
            title: "这期偏韩系".into(),
            author: None,
            summary: Some("这期偏韩系".into()),
            content_html: Some("<div class=\"x-xhs-card\">card</div>".into()),
            body_text: "card".into(),
            image_url: None,
            published_at: Some("2026-11-12T05:52:51+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &[]).unwrap());

        // Same body, same markup, but the upgraded article now knows its
        // permalink: the refresh must report a change and store the URL.
        let upgraded = NewArticle {
            url: Some(
                "https://www.xiaohongshu.com/explore/66f00a22000000001e01c0e4?xsec_token=ABz9token="
                    .into(),
            ),
            ..article.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &upgraded).unwrap());
        let (url, content): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT url, content_html FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, article.guid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            url.as_deref(),
            Some(
                "https://www.xiaohongshu.com/explore/66f00a22000000001e01c0e4?xsec_token=ABz9token="
            )
        );
        // The body was genuinely untouched.
        assert_eq!(
            content.as_deref(),
            Some("<div class=\"x-xhs-card\">card</div>")
        );

        // And the next refresh with the same article is a no-op again.
        assert!(!refresh_parser_article(&conn, feed_id, &upgraded).unwrap());
    }

    #[test]
    fn refresh_parser_article_never_downgrades_a_stored_article_body() {
        // A cycle whose X-article TweetDetail fetch failed re-renders the
        // bare title card. Rewriting would replace the stored full body with
        // that stub until a fetch succeeded again — the guard keeps the body.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let full = NewArticle {
            guid: "902".into(),
            url: Some("https://x.com/jack/status/902".into()),
            title: "jack".into(),
            author: None,
            summary: Some("标题\n\n正文".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/902">标题</a><div class="x-article-body"><p>正文</p></div></div></div>"#.into(),
            ),
            body_text: "标题\n\n正文".into(),
            image_url: Some("https://pbs.twimg.com/media/cover.jpg".into()),
            published_at: Some("2026-09-13T07:20:00+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, &[]).unwrap());

        // The degraded card (title link only) is refused.
        let degraded = NewArticle {
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a href="https://x.com/jack/status/902">标题</a></div></div>"#.into(),
            ),
            ..full.clone()
        };
        assert!(!refresh_parser_article(&conn, feed_id, &degraded).unwrap());
        let stored: String = conn
            .query_row(
                "SELECT content_html FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, full.guid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(stored.contains("x-article-body"));

        // A genuinely new render that carries the body still upgrades (the
        // diff path applies, e.g. the article was edited on X).
        let edited = NewArticle {
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/902">标题</a><div class="x-article-body"><p>新正文</p></div></div></div>"#.into(),
            ),
            body_text: "标题\n\n新正文".into(),
            ..full.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &edited).unwrap());
        let stored: String = conn
            .query_row(
                "SELECT content_html FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, full.guid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(stored.contains("新正文"));
    }

    #[test]
    fn refresh_parser_article_updates_title_when_x_article_body_is_preserved() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let full = NewArticle {
            guid: "903".into(),
            url: Some("https://x.com/jack/status/903".into()),
            title: "jack".into(),
            author: None,
            summary: Some("标题\n\n正文".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/903">标题</a><div class="x-article-body"><p>正文</p></div></div></div>"#.into(),
            ),
            body_text: "标题\n\n正文".into(),
            image_url: None,
            published_at: Some("2026-09-13T07:20:00+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, &[]).unwrap());
        conn.execute(
            "UPDATE articles SET translated_title = 'jack译', translated_html = '<p>正文译</p>', ai_summary = '摘要' WHERE feed_id = ?1 AND guid = ?2",
            params![feed_id, full.guid],
        )
        .unwrap();

        let stub_with_new_title = NewArticle {
            title: "Jack Dorsey".into(),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a href="https://x.com/jack/status/903">标题</a></div></div>"#.into(),
            ),
            summary: Some("标题".into()),
            body_text: "标题".into(),
            ..full.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &stub_with_new_title).unwrap());

        let (title, content, body, trans_title, trans_html, ai_summary): (
            String,
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT title, content_html, body_text, translated_title, translated_html, ai_summary
                 FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, full.guid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(title, "Jack Dorsey");
        assert!(content.contains("x-article-body"));
        assert_eq!(body, "标题\n\n正文");
        assert_eq!(trans_title, None);
        assert_eq!(trans_html.as_deref(), Some("<p>正文译</p>"));
        assert_eq!(ai_summary.as_deref(), Some("摘要"));

        // Repeating the same stub refresh is now a no-op.
        assert!(!refresh_parser_article(&conn, feed_id, &stub_with_new_title).unwrap());
    }

    #[test]
    fn refresh_parser_article_reapplies_rewrite_rules_to_a_degraded_title() {
        // The article landed with a rewrite rule's title; a degraded refresh
        // (timeline stub after a failed detail fetch) must not write the raw
        // title back.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let rule = Rule {
            id: 1,
            name: "retitle".into(),
            enabled: true,
            feed_id: Some(feed_id),
            conditions: one("title", "contains", "jack"),
            action: "rewrite".into(),
            rewrites: vec![RuleRewrite {
                from: "jack".into(),
                to: "Jack R.".into(),
            }],
            position: 0,
            expires_at: None,
            action_config: None,
        };
        let full = NewArticle {
            guid: "950".into(),
            url: Some("https://x.com/jack/status/950".into()),
            title: "jack".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-article-body"><p>正文</p></div></div>"#
                    .into(),
            ),
            body_text: "正文".into(),
            image_url: None,
            published_at: Some("2026-09-13T07:20:00+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, std::slice::from_ref(&rule)).unwrap());
        assert_eq!(get_article(&conn, 1).unwrap().title, "Jack R.");

        let stub = NewArticle {
            title: "jack".into(),
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://x.com/jack/status/950">jack</a></div>"#
                    .into(),
            ),
            ..full.clone()
        };
        refresh_parser_article_with_status(&conn, feed_id, &stub, &[rule]).unwrap();
        assert_eq!(
            get_article(&conn, 1).unwrap().title,
            "Jack R.",
            "the refresh must not revert the rewrite rule"
        );
    }

    #[test]
    fn refresh_parser_article_preserves_self_destructive_content_rule_on_downgrade() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let rule = Rule {
            id: 1,
            name: "redact-and-retitle".into(),
            enabled: true,
            feed_id: Some(feed_id),
            conditions: one("content", "contains", "[REDACTED]"),
            action: "rewrite".into(),
            rewrites: vec![
                RuleRewrite {
                    from: "[REDACTED]".into(),
                    to: "redacted".into(),
                },
                RuleRewrite {
                    from: "jack".into(),
                    to: "Jack R.".into(),
                },
            ],
            position: 0,
            expires_at: None,
            action_config: None,
        };
        let full = NewArticle {
            guid: "951".into(),
            url: Some("https://x.com/jack/status/951".into()),
            title: "jack".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-article-body"><p>[REDACTED]正文</p></div></div>"#.into(),
            ),
            body_text: "[REDACTED]正文".into(),
            image_url: None,
            published_at: Some("2026-09-13T07:20:00+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, std::slice::from_ref(&rule)).unwrap());
        let stored = get_article(&conn, 1).unwrap();
        assert_eq!(stored.title, "Jack R.");
        let stored_body_text: String = conn
            .query_row("SELECT body_text FROM articles WHERE id = 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stored_body_text, "redacted正文");

        let stub = NewArticle {
            title: "jack".into(),
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://x.com/jack/status/951">jack</a></div>"#
                    .into(),
            ),
            body_text: "jack".into(),
            ..full.clone()
        };
        let outcome = refresh_parser_article_with_status(&conn, feed_id, &stub, &[rule]).unwrap();
        assert_eq!(outcome, ParserRefreshOutcome::Unchanged);
        assert_eq!(get_article(&conn, 1).unwrap().title, "Jack R.");
    }

    #[test]
    fn refresh_parser_article_downgrade_migrates_display_name_with_and_without_self_destructive_rule(
    ) {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "Jack Dorsey",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let rule = Rule {
            id: 1,
            name: "redact-and-shorten".into(),
            enabled: true,
            feed_id: Some(feed_id),
            conditions: one("content", "contains", "[REDACTED]"),
            action: "rewrite".into(),
            rewrites: vec![
                RuleRewrite {
                    from: "[REDACTED]".into(),
                    to: "redacted".into(),
                },
                RuleRewrite {
                    from: "Jack".into(),
                    to: "J.".into(),
                },
            ],
            position: 0,
            expires_at: None,
            action_config: None,
        };
        let full_with_rule = NewArticle {
            guid: "952".into(),
            url: Some("https://x.com/jack/status/952".into()),
            title: "Jack".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-article-body"><p>[REDACTED]正文</p></div></div>"#.into(),
            ),
            body_text: "[REDACTED]正文".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(
            &conn,
            feed_id,
            &full_with_rule,
            false,
            std::slice::from_ref(&rule)
        )
        .unwrap());
        assert_eq!(get_article(&conn, 1).unwrap().title, "J.");

        // A stub whose incoming title migrated from "Jack" to "Jack Dorsey"
        // re-applies the rule against stored raw_body_text -> "J. Dorsey".
        let stub_migrated = NewArticle {
            title: "Jack Dorsey".into(),
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://x.com/jack/status/952">Jack Dorsey</a></div>"#.into(),
            ),
            body_text: "Jack Dorsey".into(),
            ..full_with_rule.clone()
        };
        assert_eq!(
            refresh_parser_article_with_status(
                &conn,
                feed_id,
                &stub_migrated,
                std::slice::from_ref(&rule)
            )
            .unwrap(),
            ParserRefreshOutcome::Updated
        );
        assert_eq!(get_article(&conn, 1).unwrap().title, "J. Dorsey");

        // An article without matching rules still migrates its handle title.
        let full_no_rule = NewArticle {
            guid: "953".into(),
            url: Some("https://x.com/jack/status/953".into()),
            title: "@jack".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-article-body"><p>普通正文</p></div></div>"#
                    .into(),
            ),
            body_text: "普通正文".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(
            &conn,
            feed_id,
            &full_no_rule,
            false,
            std::slice::from_ref(&rule)
        )
        .unwrap());
        let stub_no_rule = NewArticle {
            title: "Jack Dorsey".into(),
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://x.com/jack/status/953">Jack Dorsey</a></div>"#.into(),
            ),
            body_text: "Jack Dorsey".into(),
            ..full_no_rule
        };
        assert_eq!(
            refresh_parser_article_with_status(&conn, feed_id, &stub_no_rule, &[rule]).unwrap(),
            ParserRefreshOutcome::Updated
        );
        assert_eq!(get_article(&conn, 2).unwrap().title, "Jack Dorsey");
    }

    #[test]
    fn apply_rule_to_existing_preserves_raw_body_text_for_downgrade_refresh() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let full = NewArticle {
            guid: "954".into(),
            url: Some("https://x.com/jack/status/954".into()),
            title: "jack".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-article-body"><p>[REDACTED]正文</p></div></div>"#.into(),
            ),
            body_text: "[REDACTED]正文".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, &[]).unwrap());
        let conditions = one("content", "contains", "[REDACTED]");
        let rewrites = vec![
            RuleRewrite {
                from: "[REDACTED]".into(),
                to: "redacted".into(),
            },
            RuleRewrite {
                from: "jack".into(),
                to: "Jack R.".into(),
            },
        ];
        let changed =
            apply_rule_to_existing(&conn, Some(feed_id), &conditions, "rewrite", &rewrites)
                .unwrap();
        assert_eq!(changed, 1);
        assert_eq!(get_article(&conn, 1).unwrap().title, "Jack R.");

        let rule = Rule {
            id: 1,
            name: "redact-and-retitle".into(),
            enabled: true,
            feed_id: Some(feed_id),
            conditions,
            action: "rewrite".into(),
            rewrites,
            position: 0,
            expires_at: None,
            action_config: None,
        };
        let stub = NewArticle {
            title: "jack".into(),
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://x.com/jack/status/954">jack</a></div>"#
                    .into(),
            ),
            body_text: "jack".into(),
            ..full
        };
        assert_eq!(
            refresh_parser_article_with_status(&conn, feed_id, &stub, &[rule]).unwrap(),
            ParserRefreshOutcome::Unchanged
        );
        assert_eq!(get_article(&conn, 1).unwrap().title, "Jack R.");
    }

    #[test]
    fn refresh_parser_article_downgrade_guard_preserves_extracted_html_fts_on_title_migration() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "Jack Dorsey",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let full = NewArticle {
            guid: "904".into(),
            url: Some("https://x.com/jack/status/904".into()),
            title: "@jack".into(),
            author: None,
            summary: Some("正文".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/904">标题</a><div class="x-article-body"><p>原始正文</p></div></div></div>"#.into(),
            ),
            body_text: "标题\n\n原始正文".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &full, false, &[]).unwrap());
        let id: i64 = conn
            .query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, full.guid],
                |r| r.get(0),
            )
            .unwrap();
        set_extracted_html(&conn, id, "<p>ExtractedOnlyKeyword42</p>", None).unwrap();

        let stub_with_new_title = NewArticle {
            title: "Jack Dorsey".into(),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/904">标题</a></div></div>"#.into(),
            ),
            body_text: "标题".into(),
            summary: Some("标题".into()),
            ..full.clone()
        };
        assert_eq!(
            refresh_parser_article_with_status(&conn, feed_id, &stub_with_new_title, &[]).unwrap(),
            ParserRefreshOutcome::Updated
        );

        let (title, extracted): (String, Option<String>) = conn
            .query_row(
                "SELECT title, extracted_html FROM articles WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "Jack Dorsey");
        assert_eq!(extracted.as_deref(), Some("<p>ExtractedOnlyKeyword42</p>"));

        let keyword_hits = search_articles_for_rag(&conn, "ExtractedOnlyKeyword42", 10).unwrap();
        assert_eq!(keyword_hits.len(), 1);
        assert_eq!(keyword_hits[0].0, id);
        assert_eq!(keyword_hits[0].1, "Jack Dorsey");

        let title_hits = search_articles_for_rag(&conn, "Jack", 10).unwrap();
        assert_eq!(title_hits.len(), 1);
        assert_eq!(title_hits[0].0, id);
    }

    #[test]
    fn refresh_parser_article_keeps_the_stored_body_when_incoming_is_empty() {
        // The kuaishou live-api ships no captions: its refresh results carry
        // an empty body_text, which must never blank the caption a
        // pre-migration row stored. An empty incoming body is "no
        // information", the same contract as the url/published_at COALESCE.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://www.kuaishou.com/profile/3x4kuwfd24jzzf4",
            None,
            "创作者昵称",
            None,
            SourceType::Kuaishou,
            None,
        )
        .unwrap();
        let stored = NewArticle {
            guid: "3xphoto00001".into(),
            url: Some("https://www.kuaishou.com/short-video/3xphoto00001".into()),
            title: "第一条作品".into(),
            author: None,
            summary: Some("第一条作品".into()),
            content_html: Some("<p>旧文案</p>".into()),
            body_text: "旧文案".into(),
            image_url: None,
            published_at: Some("2026-11-12T05:52:51+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &stored, false, &[]).unwrap());

        // The new parse re-renders the row to a media card with no caption.
        let refreshed = NewArticle {
            title: "视频作品".into(),
            summary: Some("视频作品".into()),
            content_html: Some("<p><video controls preload=\"metadata\"></video></p>".into()),
            body_text: String::new(),
            ..stored.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &refreshed).unwrap());
        let (body, fts_body): (String, String) = conn
            .query_row(
                "SELECT a.body_text, f.body FROM articles a
                 JOIN articles_fts f ON f.rowid = a.id
                 WHERE a.feed_id = ?1 AND a.guid = ?2",
                params![feed_id, stored.guid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(body, "旧文案");
        assert_eq!(fts_body, "旧文案");
        // Title/summary follow the new parse as intended.
        let title: String = conn
            .query_row(
                "SELECT title FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, stored.guid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "视频作品");
    }

    #[test]
    fn refresh_parser_article_downgrade_guard_ignores_prose_mentions() {
        // The guard matches the class ATTRIBUTE: prose that merely mentions
        // the marker (an article titled "x-article-body") must not read as a
        // body container, or a title-card refresh could overwrite it.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let stored = NewArticle {
            guid: "910".into(),
            url: Some("https://x.com/jack/status/910".into()),
            title: "jack".into(),
            author: None,
            summary: Some("x-article-body".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a href="https://x.com/jack/status/910">x-article-body</a></div></div>"#.into(),
            ),
            body_text: "x-article-body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &stored, false, &[]).unwrap());
        // Neither card carries a real `class="x-article-body"` container, so
        // the guard is inert: the changed markup rewrites as usual.
        let refresh = NewArticle {
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a href="https://x.com/jack/status/910">新标题</a></div></div>"#.into(),
            ),
            ..stored.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &refresh).unwrap());
        let content: String = conn
            .query_row(
                "SELECT content_html FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, stored.guid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(content.contains("新标题"));
    }

    #[test]
    fn refresh_parser_article_clears_derived_caches_only_when_the_body_changed() {
        // A title-card row the user already summarized: the upgrade to the
        // full article body must drop the summary derived from the old card
        // — new text beside an old-card summary is exactly the staleness the
        // parser article refresh exists to avoid. A URL-only backfill (same
        // body) keeps the caches.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let stored = NewArticle {
            guid: "911".into(),
            url: None,
            title: "jack".into(),
            author: None,
            summary: Some("旧卡片".into()),
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a href="https://x.com/jack/status/911">旧卡片</a></div></div>"#.into(),
            ),
            body_text: "旧卡片".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &stored, false, &[]).unwrap());
        conn.execute(
            "UPDATE articles SET ai_summary = '旧卡片摘要', translated_html = '<p>旧译文</p>',
                    translated_lang = 'zh', translated_title = '旧标题译文' WHERE feed_id = ?1",
            params![feed_id],
        )
        .unwrap();

        // URL-only backfill: the body is byte-identical, the caches stay.
        let backfill = NewArticle {
            url: Some("https://x.com/jack/status/911".into()),
            ..stored.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &backfill).unwrap());
        let caches: (Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT ai_summary, translated_html, translated_title FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, stored.guid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(caches.0.as_deref(), Some("旧卡片摘要"));
        assert_eq!(caches.1.as_deref(), Some("<p>旧译文</p>"));
        assert_eq!(caches.2.as_deref(), Some("旧标题译文"));

        // The body itself changes (detail upgrade to the full article): the
        // derived caches are cleared.
        let upgraded = NewArticle {
            content_html: Some(
                r#"<div class="x-tweet"><div class="x-tweet-body"><a class="x-article-title" href="https://x.com/jack/status/911">标题</a><div class="x-article-body"><p>全文正文</p></div></div></div>"#.into(),
            ),
            body_text: "标题\n\n全文正文".into(),
            summary: Some("标题\n\n全文正文".into()),
            ..stored.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &upgraded).unwrap());
        let caches: (Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT ai_summary, translated_html, translated_lang FROM articles
                 WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, stored.guid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(caches.0, None);
        assert_eq!(caches.1, None);
        assert_eq!(caches.2, None);
    }

    #[test]
    fn refresh_parser_article_updates_the_title_even_when_only_it_changes() {
        // The kuaishou refresh body is empty, so the body comparison uses the
        // stored text — with identical markup and URL a title-only change
        // (e.g. the work-type label following a payload change) must still
        // trigger the update instead of early-returning and pinning the old
        // title forever.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://www.kuaishou.com/profile/3x4kuwfd24jzzf4",
            None,
            "创作者昵称",
            None,
            SourceType::Kuaishou,
            None,
        )
        .unwrap();
        let stored = NewArticle {
            guid: "3xphoto00042".into(),
            url: Some("https://www.kuaishou.com/short-video/3xphoto00042".into()),
            title: "作品".into(),
            author: None,
            summary: Some("作品".into()),
            content_html: Some("<p><video controls preload=\"metadata\"></video></p>".into()),
            body_text: "旧文案".into(),
            image_url: None,
            published_at: Some("2026-11-12T05:52:51+00:00".into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &stored, false, &[]).unwrap());
        conn.execute(
            "UPDATE articles SET translated_title = '作品译文', translated_html = '<p>译文</p>' WHERE feed_id = ?1",
            params![feed_id],
        )
        .unwrap();

        // Same markup, same URL, empty body, but the title moved to the
        // work-type label: the refresh must report a change and store it.
        // A title change invalidates the title translation cache specifically,
        // while the unaffected body translation survives.
        let refreshed = NewArticle {
            title: "视频作品".into(),
            summary: Some("作品".into()),
            body_text: String::new(),
            ..stored.clone()
        };
        assert!(refresh_parser_article(&conn, feed_id, &refreshed).unwrap());
        let (title, summary, body, trans_title, trans_html): (String, Option<String>, String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT title, summary, body_text, translated_title, translated_html FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, stored.guid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(title, "视频作品");
        assert_eq!(summary.as_deref(), Some("作品"));
        // The stored caption survives the body-preservation contract.
        assert_eq!(body, "旧文案");
        assert_eq!(trans_title, None);
        assert_eq!(trans_html.as_deref(), Some("<p>译文</p>"));

        // Idempotent: a second identical refresh reports no change.
        assert!(!refresh_parser_article(&conn, feed_id, &refreshed).unwrap());
    }

    #[test]
    fn refresh_parser_article_ignores_unknown_rows() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let article = NewArticle {
            guid: "not-stored".into(),
            url: None,
            title: "jack".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(!refresh_parser_article(&conn, feed_id, &article).unwrap());
        assert!(article_feed_source_type(&conn, 424242).unwrap().is_none());
    }

    #[test]
    fn refresh_parser_article_rematches_topics_after_a_title_change() {
        // A rewritten title invalidates the literal-seed score the article got
        // at ingest. The refresh must re-run the incremental matcher after its
        // commit, or the swimlane keeps the old (now wrong) membership.
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://x.com/agents",
            None,
            "agents",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let seeds = vec!["agents".to_string()];
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "AI Agents",
                description: "",
                color: "clay",
                seed_tags: &seeds,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        let mut article = NewArticle {
            guid: "t1".into(),
            url: None,
            title: "AI Agents roundup".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &[]).unwrap());
        let id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 't1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        // Untriaged + literal title hit: the ingest matcher placed it.
        let matched: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1 AND article_id = ?2",
                params![topic_id, id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(matched, 1);

        // The title no longer carries the seed: the refresh must drop the row.
        article.title = "Weekly miscellany".into();
        assert!(refresh_parser_article(&conn, feed_id, &article).unwrap());
        let after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1 AND article_id = ?2",
                params![topic_id, id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after, 0, "the stale literal match must be dropped");
    }

    #[test]
    fn parser_feeds_are_excluded_from_http_refresh_and_selected_by_the_parser_queries() {
        let conn = test_conn();
        insert_feed(
            &conn,
            "https://example.com/feed.xml",
            None,
            "Rss Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();

        // The plain-HTTP refresh set never sees the X feed: fetching
        // `x.com/jack` yields profile HTML, not a feed document.
        let http_urls: Vec<String> = feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(_, url, _, _)| url)
            .collect();
        assert_eq!(http_urls, vec!["https://example.com/feed.xml".to_string()]);

        // …and the due query agrees (a fresh feed is always due).
        let due = feeds_due_for_refresh(&conn, 30).unwrap();
        assert!(due.iter().all(|(_, url, _, _)| !url.contains("x.com")));

        // The parser leg selects exactly the X feed, in all four scopes.
        assert_eq!(
            parser_feeds_to_refresh(&conn).unwrap(),
            vec![(2, "x".to_string(), "https://x.com/jack".to_string())]
        );
        assert!(!parser_feeds_due_for_refresh(&conn, 30).unwrap().is_empty());
        assert_eq!(parser_feeds_for_feed(&conn, 2).unwrap().len(), 1);
        assert_eq!(parser_feeds_for_feed(&conn, 1).unwrap().len(), 0);
    }

    #[test]
    fn opml_export_and_sync_omit_parser_feeds_like_newsletters() {
        let conn = test_conn();
        insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "jack",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        // Neither downstream consumer may carry an `x.com/<user>` URL: any
        // other reader (and papr's own import) would treat it as an RSS feed
        // and fail on it forever.
        assert!(feeds_for_export(&conn).unwrap().is_empty());
        assert!(feed_urls_for_sync(&conn).unwrap().is_empty());
    }

    #[test]
    fn fresh_feed_has_no_last_fetched_until_touched() {
        let (conn, _) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        // A just-inserted feed has never been fetched.
        assert_eq!(feed_last_fetched(&conn, feed_id).unwrap(), None);
        // `touch_feed` (the same call `add_feed` makes after its initial
        // fetch) records the fetch time, so the feed no longer reads as
        // "never refreshed".
        touch_feed(&conn, feed_id).unwrap();
        assert!(feed_last_fetched(&conn, feed_id).unwrap().is_some());
    }

    #[test]
    fn refine_source_type_promotes_rss_but_never_demotes() {
        let (conn, _) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let kind = |c: &Connection| -> String {
            c.query_row(
                "SELECT source_type FROM feeds WHERE id = ?1",
                params![feed_id],
                |r| r.get(0),
            )
            .unwrap()
        };
        // The test feed starts generic.
        assert_eq!(kind(&conn), "rss");

        // A no-op when the refined kind is still `Rss`.
        refine_feed_source_type(&conn, feed_id, SourceType::Rss).unwrap();
        assert_eq!(kind(&conn), "rss");

        // A genuine kind promotes the still-generic feed.
        refine_feed_source_type(&conn, feed_id, SourceType::Podcast).unwrap();
        assert_eq!(kind(&conn), "podcast");

        // Once classified, a later call must not churn the type — the
        // `WHERE source_type = 'rss'` guard makes this strictly a promotion.
        refine_feed_source_type(&conn, feed_id, SourceType::Mastodon).unwrap();
        assert_eq!(kind(&conn), "podcast");
    }

    #[test]
    fn opml_export_omits_newsletter_sources() {
        use crate::ingestion::newsletter::NewsletterConfig;
        let (conn, _) = test_db();
        // The RSS feed from `test_db` plus a newsletter source whose feed_url
        // is the synthetic, non-HTTP-fetchable `imap://` form.
        let cfg = NewsletterConfig {
            host: "imap.example.com".into(),
            port: 993,
            username: "me@example.com".into(),
            password: "secret".into(),
            folder: "Newsletters".into(),
        };
        insert_newsletter_source(
            &conn,
            "imap://me@example.com@imap.example.com:993/Newsletters",
            "My Newsletter",
            &cfg,
        )
        .unwrap();

        let exported = feeds_for_export(&conn).unwrap();
        // Only the real RSS feed is exportable — the newsletter is left out so
        // a re-import never resurrects it as a broken `imap://` RSS feed.
        assert_eq!(exported.len(), 1);
        assert_eq!(exported[0].1, "https://example.com/feed.xml");
        assert!(
            !exported
                .iter()
                .any(|(_, url, _)| url.starts_with("imap://")),
            "no synthetic imap:// url should reach the OPML"
        );
    }

    #[test]
    fn insert_and_list_highlight() {
        let (conn, aid) = test_db();
        let id = insert_highlight(
            &conn,
            &hl(aid, "quoted text", "pre", "suf", 12, "yellow", ""),
        )
        .unwrap();
        let all = list_highlights(&conn, aid).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, id);
        assert_eq!(all[0].quote, "quoted text");
        assert_eq!(all[0].prefix, "pre");
        assert_eq!(all[0].suffix, "suf");
        assert_eq!(all[0].text_offset, 12);
        assert_eq!(all[0].color, "yellow");
        assert_eq!(all[0].note, "");
    }

    #[test]
    fn highlights_ordered_by_offset() {
        let (conn, aid) = test_db();
        insert_highlight(&conn, &hl(aid, "third", "", "", 90, "yellow", "")).unwrap();
        insert_highlight(&conn, &hl(aid, "first", "", "", 10, "yellow", "")).unwrap();
        insert_highlight(&conn, &hl(aid, "second", "", "", 50, "yellow", "")).unwrap();
        let quotes: Vec<String> = list_highlights(&conn, aid)
            .unwrap()
            .into_iter()
            .map(|h| h.quote)
            .collect();
        assert_eq!(quotes, ["first", "second", "third"]);
    }

    #[test]
    fn update_note_and_color() {
        let (conn, aid) = test_db();
        let id = insert_highlight(&conn, &hl(aid, "q", "", "", 0, "yellow", "")).unwrap();
        update_highlight_note(&conn, id, "a thought").unwrap();
        set_highlight_color(&conn, id, "green").unwrap();
        let rows = list_highlights(&conn, aid).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].note, "a thought");
        assert_eq!(rows[0].color, "green");
    }

    #[test]
    fn delete_highlight_removes_it() {
        let (conn, aid) = test_db();
        let id = insert_highlight(&conn, &hl(aid, "q", "", "", 0, "yellow", "")).unwrap();
        delete_highlight(&conn, id).unwrap();
        assert!(list_highlights(&conn, aid).unwrap().is_empty());
    }

    #[test]
    fn highlights_cascade_on_article_delete() {
        let (conn, aid) = test_db();
        insert_highlight(&conn, &hl(aid, "q", "", "", 0, "yellow", "")).unwrap();
        conn.execute("DELETE FROM articles WHERE id = ?1", params![aid])
            .unwrap();
        assert!(list_highlights(&conn, aid).unwrap().is_empty());
    }

    #[test]
    fn list_all_highlights_spans_articles() {
        let (conn, aid) = test_db();
        insert_highlight(&conn, &hl(aid, "one", "", "", 0, "yellow", "")).unwrap();
        insert_highlight(&conn, &hl(aid, "two", "", "", 5, "green", "noted")).unwrap();
        let all = list_all_highlights(&conn).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].highlight.quote, "two");
        assert_eq!(all[0].highlight.note, "noted");
        assert!(!all[0].article_title.is_empty());
        assert!(all[0].feed_id > 0);
        assert!(!all[0].feed_title.is_empty());
        let (_, _, _, _, hl_count) = smart_counts(&conn).unwrap();
        assert_eq!(hl_count, 2);
    }

    #[test]
    fn highlight_fsrs_review_updates_state_and_removes_from_due_queue() {
        let (conn, aid) = test_db();
        let h1 = insert_highlight(
            &conn,
            &hl(aid, "quote one", "", "", 0, "yellow", "note one"),
        )
        .unwrap();
        let h2 = insert_highlight(&conn, &hl(aid, "quote two", "", "", 10, "blue", "")).unwrap();

        let now = chrono::Utc::now();
        let now_iso = now.to_rfc3339();

        let due_before = list_due_highlights(&conn, &now_iso, 50).unwrap();
        assert_eq!(due_before.len(), 2);
        assert_eq!(due_before[0].highlight.state.as_deref(), Some("new"));
        assert_eq!(due_before[0].highlight.reps, Some(0));
        assert_eq!(due_before[0].highlight.review_suspended, Some(false));

        let reviewed = review_highlight(&conn, h1, crate::fsrs::Rating::Good, now).unwrap();
        assert_eq!(reviewed.reps, Some(1));
        assert_eq!(reviewed.lapses, Some(0));
        assert_eq!(reviewed.state.as_deref(), Some("review"));
        assert!(reviewed.stability.unwrap() > 0.0);
        assert!(reviewed.difficulty.unwrap() >= 1.0);
        assert!(reviewed.due_at.is_some());
        assert!(reviewed.last_reviewed_at.is_some());

        // h1 is now scheduled in the future, so only h2 remains due right now.
        let due_after = list_due_highlights(&conn, &now_iso, 50).unwrap();
        assert_eq!(due_after.len(), 1);
        assert_eq!(due_after[0].highlight.id, h2);

        // Suspending h2 empties the due queue.
        set_highlight_review_suspended(&conn, h2, true).unwrap();
        let due_none = list_due_highlights(&conn, &now_iso, 50).unwrap();
        assert!(due_none.is_empty());

        // Resurface sampling skips suspended h2 and falls back to non-suspended h1.
        let resurfaced = sample_resurface_highlights(&conn, &now_iso, 3).unwrap();
        assert_eq!(resurfaced.len(), 1);
        assert_eq!(resurfaced[0].highlight.id, h1);

        // Preview returns monotonic intervals without mutating the card, and
        // restore_highlight_review atomically rolls back FSRS fields.
        let before = get_highlight(&conn, h1).unwrap();
        let preview = preview_highlight_review(&conn, h1, now).unwrap();
        assert!(preview.again_days < preview.hard_days);
        assert!(preview.hard_days <= preview.good_days);
        assert!(preview.good_days < preview.easy_days);

        let snap = HighlightReviewSnapshot {
            stability: before.stability,
            difficulty: before.difficulty,
            reps: before.reps,
            lapses: before.lapses,
            state: before.state.clone(),
            last_reviewed_at: before.last_reviewed_at.clone(),
            due_at: before.due_at.clone(),
        };
        let after_again = review_highlight(&conn, h1, crate::fsrs::Rating::Again, now).unwrap();
        assert_eq!(after_again.lapses, Some(1));
        assert_eq!(after_again.state.as_deref(), Some("relearning"));

        let restored = restore_highlight_review(&conn, h1, &snap).unwrap();
        assert_eq!(restored.stability, before.stability);
        assert_eq!(restored.difficulty, before.difficulty);
        assert_eq!(restored.reps, before.reps);
        assert_eq!(restored.lapses, before.lapses);
        assert_eq!(restored.state, before.state);
        assert_eq!(restored.last_reviewed_at, before.last_reviewed_at);
        assert_eq!(restored.due_at, before.due_at);
    }

    // ── FTS query building ───────────────────────────────────────────

    #[test]
    fn fts_query_and_joins_explicit_search_terms() {
        // Explicit search: every word required (implicit FTS5 AND).
        assert_eq!(fts_query("rust async", false), "\"rust\"* \"async\"*");
    }

    #[test]
    fn fts_query_or_joins_for_recall() {
        // RAG retrieval: any word may match.
        assert_eq!(
            fts_query("rust async runtime", true),
            "\"rust\"* OR \"async\"* OR \"runtime\"*"
        );
    }

    #[test]
    fn fts_query_strips_punctuation_and_handles_empty() {
        // Non-alphanumerics are dropped from each term; an all-punctuation
        // input collapses to a match-nothing expression in both modes.
        assert_eq!(fts_query("c++!", false), "\"c\"*");
        assert_eq!(fts_query("!!! ???", true), "\"\"");
        assert_eq!(fts_query("   ", false), "\"\"");
    }

    #[test]
    fn fts_query_splits_punctuation_into_separate_terms() {
        // Punctuation *inside* a word splits it into separate terms, matching
        // how the unicode61 tokenizer indexes the article text — collapsing
        // `rust-lang` to `rustlang` would match nothing the index holds.
        assert_eq!(fts_query("rust-lang", false), "\"rust\"* \"lang\"*");
        assert_eq!(fts_query("node.js", true), "\"node\"* OR \"js\"*");
        assert_eq!(
            fts_query("co-op runtime", false),
            "\"co\"* \"op\"* \"runtime\"*"
        );
    }

    /// Insert a second article with searchable text for the RAG tests.
    fn add_article(conn: &Connection, feed_id: i64, guid: &str, title: &str, body: &str) {
        let article = NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: Some(format!("<p>{body}</p>")),
            body_text: body.into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(conn, feed_id, &article, false, &[]).unwrap();
    }

    #[test]
    fn rag_search_matches_any_keyword_not_all() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        add_article(
            &conn,
            feed_id,
            "rust",
            "Rust news",
            "the borrow checker explained",
        );
        add_article(
            &conn,
            feed_id,
            "privacy",
            "Privacy law",
            "a new data privacy regulation",
        );

        // A natural-language question shares only *some* words with each
        // article. An AND join would require every word to appear and return
        // nothing; the OR-based RAG search still finds both relevant pieces.
        let hits = search_articles_for_rag(
            &conn,
            "what does the new privacy regulation say about the borrow checker",
            6,
        )
        .unwrap();
        let titles: Vec<&str> = hits.iter().map(|(_, t, _)| t.as_str()).collect();
        assert!(titles.contains(&"Rust news"), "got: {titles:?}");
        assert!(titles.contains(&"Privacy law"), "got: {titles:?}");
    }

    #[test]
    fn rag_search_empty_question_returns_no_rows() {
        let (conn, _aid) = test_db();
        // An all-stopword / punctuation-only question must not error and must
        // return nothing (the match-nothing `""` expression).
        assert!(search_articles_for_rag(&conn, "??? !!!", 6)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn create_tag_is_idempotent_on_name() {
        let (conn, _aid) = test_db();
        let first = create_tag(&conn, "Rust").unwrap();
        // Re-creating the same name returns the existing id, not a constraint
        // error, and does not add a second row.
        let again = create_tag(&conn, "Rust").unwrap();
        assert_eq!(first, again);
        // Case-insensitive: "rust" resolves to the same tag as "Rust".
        let cased = create_tag(&conn, "rust").unwrap();
        assert_eq!(first, cased);
        assert_eq!(list_tags(&conn).unwrap().len(), 1);
    }

    #[test]
    fn create_tag_trims_whitespace_and_dedups_padded_names() {
        // A tag name with surrounding whitespace must resolve to the same tag
        // as its trimmed form — otherwise the `COLLATE NOCASE` lookup misses
        // and a visually identical near-duplicate tag is created.
        let (conn, _aid) = test_db();
        let rust = create_tag(&conn, "Rust").unwrap();
        assert_eq!(create_tag(&conn, "  Rust  ").unwrap(), rust);
        assert_eq!(create_tag(&conn, "\tRust\n").unwrap(), rust);
        // The stored name is the trimmed form.
        let go = create_tag(&conn, "  Go ").unwrap();
        let name: String = conn
            .query_row("SELECT name FROM tags WHERE id = ?1", [go], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "Go");
        assert_eq!(list_tags(&conn).unwrap().len(), 2);
    }

    #[test]
    fn rename_tag_rejects_whitespace_padded_collision() {
        // A rename to a whitespace-padded variant of another tag's name must
        // still be rejected — the trim lets the clash check see through it.
        let (conn, _aid) = test_db();
        let _rust = create_tag(&conn, "Rust").unwrap();
        let go = create_tag(&conn, "Go").unwrap();
        let err = rename_tag(&conn, go, "  Rust  ").unwrap_err();
        assert!(matches!(err, AppError::Coded("tagNameExists")));
    }

    #[test]
    fn create_tag_after_middle_delete_sorts_last() {
        // Deleting a tag from the middle of the list leaves a gap in the
        // `position` sequence. A new tag must still land at the end — a
        // `COUNT(*)`-based position would collide with an existing row.
        let (conn, _aid) = test_db();
        let a = create_tag(&conn, "alpha").unwrap();
        let b = create_tag(&conn, "beta").unwrap();
        let _c = create_tag(&conn, "gamma").unwrap();
        delete_tag(&conn, b).unwrap();
        let zoo = create_tag(&conn, "zeta").unwrap();

        let order: Vec<i64> = list_tags(&conn).unwrap().iter().map(|t| t.id).collect();
        assert_eq!(
            order.last(),
            Some(&zoo),
            "a tag created after a middle delete must sort last, got {order:?}",
        );
        // The pre-existing tags keep their relative order.
        assert!(order.iter().position(|&x| x == a) < order.iter().position(|&x| x == zoo),);
    }

    // ── rule test helpers ─────────────────────────────────────────────

    /// One condition.
    fn cond(field: &str, operator: &str, value: &str) -> RuleCondition {
        RuleCondition {
            field: field.into(),
            operator: operator.into(),
            value: value.into(),
        }
    }

    /// A When-document with a single condition — the common shape.
    fn one(field: &str, operator: &str, value: &str) -> Vec<Vec<RuleCondition>> {
        vec![vec![cond(field, operator, value)]]
    }

    /// Legacy keyword semantics as a When-document: each comma-separated
    /// keyword becomes its own single-condition group (any keyword fires).
    fn kw(field: &str, query: &str) -> Vec<Vec<RuleCondition>> {
        query
            .split(',')
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .map(|term| vec![cond(field, "contains", term)])
            .collect()
    }

    #[test]
    fn create_rule_after_middle_delete_sorts_last() {
        // Same `COUNT(*)`-vs-`MAX(position)` hazard as tags: deleting a rule
        // from the middle leaves a `position` gap, so a `COUNT(*)`-based
        // position collides with an existing row and the new rule no longer
        // sorts last. Rule order is load-bearing for ingestion evaluation.
        let (conn, _aid) = test_db();
        // Five rules, positions {0,1,2,3,4}.
        let _a = create_rule(&conn, "alpha", None, &kw("title", "x"), "skip", &[]).unwrap();
        let b = create_rule(&conn, "beta", None, &kw("title", "y"), "skip", &[]).unwrap();
        let c = create_rule(&conn, "gamma", None, &kw("title", "z"), "skip", &[]).unwrap();
        let _d = create_rule(&conn, "delta", None, &kw("title", "w"), "skip", &[]).unwrap();
        let _e = create_rule(&conn, "epsilon", None, &kw("title", "u"), "skip", &[]).unwrap();
        // Delete two from the middle, leaving positions {0,3,4} — wide enough
        // that a `COUNT(*)` value (3) collides with a non-last rule.
        delete_rule(&conn, b).unwrap();
        delete_rule(&conn, c).unwrap();
        let zoo = create_rule(&conn, "zeta", None, &kw("title", "v"), "skip", &[]).unwrap();

        let order: Vec<i64> = list_rules(&conn).unwrap().iter().map(|r| r.id).collect();
        assert_eq!(
            order.last(),
            Some(&zoo),
            "a rule created after a middle delete must sort last, got {order:?}",
        );
    }

    #[test]
    fn validate_rule_parts_accepts_open_time_actions() {
        // The open-time actions are valid Then-parts with no extras — only
        // `rewrite` demands rewrites — and unknown names are still rejected.
        for action in RULE_OPEN_ACTIONS {
            validate_rule_parts(&one("title", "contains", "x"), action, &[], None, None).unwrap();
        }
        assert_eq!(
            validate_rule_parts(&one("title", "contains", "x"), "nope", &[], None, None)
                .unwrap_err(),
            "badRuleAction",
        );
    }

    #[test]
    fn validate_rule_parts_validates_tag_webhook_notify_and_expiration() {
        let cond = one("title", "contains", "rust");
        // notify needs no action_config
        validate_rule_parts(&cond, "notify", &[], None, None).unwrap();
        // tag requires non-empty tag_name
        assert_eq!(
            validate_rule_parts(&cond, "tag", &[], None, None).unwrap_err(),
            "needRuleTag"
        );
        assert_eq!(
            validate_rule_parts(
                &cond,
                "tag",
                &[],
                Some(&RuleActionConfig {
                    tag_name: Some("   ".into()),
                    webhook_id: None,
                }),
                None,
            )
            .unwrap_err(),
            "needRuleTag"
        );
        validate_rule_parts(
            &cond,
            "tag",
            &[],
            Some(&RuleActionConfig {
                tag_name: Some("Rust".into()),
                webhook_id: None,
            }),
            None,
        )
        .unwrap();
        // webhook requires non-empty webhook_id
        assert_eq!(
            validate_rule_parts(&cond, "webhook", &[], None, None).unwrap_err(),
            "needRuleWebhook"
        );
        validate_rule_parts(
            &cond,
            "webhook",
            &[],
            Some(&RuleActionConfig {
                tag_name: None,
                webhook_id: Some("wh-1".into()),
            }),
            Some("2030-01-01T00:00:00Z"),
        )
        .unwrap();
        // invalid expires_at rejected
        assert_eq!(
            validate_rule_parts(&cond, "skip", &[], None, Some("not-a-date")).unwrap_err(),
            "badRuleExpiration"
        );
    }

    #[test]
    fn active_rules_excludes_expired_and_retains_permanent_and_unexpired() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/feed.xml",
            None,
            "Example",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let permanent_id = create_rule_with_options(
            &conn,
            "permanent",
            None,
            &one("title", "contains", "perm"),
            "skip",
            &[],
            None,
            None,
        )
        .unwrap();
        let future_ts = (chrono::Utc::now() + chrono::Duration::days(7)).to_rfc3339();
        let active_timed_id = create_rule_with_options(
            &conn,
            "future",
            None,
            &one("title", "contains", "future"),
            "skip",
            &[],
            Some(&future_ts),
            None,
        )
        .unwrap();
        let past_ts = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        let expired_skip_id = create_rule_with_options(
            &conn,
            "expired-skip",
            None,
            &one("title", "contains", "expired"),
            "skip",
            &[],
            Some(&past_ts),
            None,
        )
        .unwrap();
        let expired_open_id = create_rule_with_options(
            &conn,
            "expired-open",
            None,
            &one("title", "contains", "expired"),
            "translate",
            &[],
            Some(&past_ts),
            None,
        )
        .unwrap();

        let all_ids: Vec<i64> = list_rules(&conn)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(
            all_ids,
            vec![
                permanent_id,
                active_timed_id,
                expired_skip_id,
                expired_open_id
            ]
        );

        let active_ids: Vec<i64> = active_rules(&conn)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(active_ids, vec![permanent_id, active_timed_id]);

        // Expired skip rule must not drop incoming articles, and expired open-time rule must not apply.
        let rules = active_rules(&conn).unwrap();
        let article = NewArticle {
            guid: "g-exp".into(),
            url: Some("https://example.com/exp".into()),
            title: "An expired topic story".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &rules).unwrap());
        let open_actions = rule_actions_for_article(&conn, 1).unwrap();
        assert!(open_actions.is_empty());
    }

    #[test]
    fn rule_effects_attach_tags_collect_notify_webhook_and_skip_wins() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/feed.xml",
            None,
            "Example",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        create_rule_with_options(
            &conn,
            "tag-rust",
            None,
            &one("title", "contains", "rust"),
            "tag",
            &[],
            None,
            Some(&RuleActionConfig {
                tag_name: Some("Rust".into()),
                webhook_id: None,
            }),
        )
        .unwrap();
        create_rule_with_options(
            &conn,
            "notify-rust",
            None,
            &one("title", "contains", "rust"),
            "notify",
            &[],
            None,
            None,
        )
        .unwrap();
        create_rule_with_options(
            &conn,
            "webhook-rust",
            None,
            &one("title", "contains", "rust"),
            "webhook",
            &[],
            None,
            Some(&RuleActionConfig {
                tag_name: None,
                webhook_id: Some("wh-123".into()),
            }),
        )
        .unwrap();
        create_rule_with_options(
            &conn,
            "skip-sponsored",
            None,
            &one("title", "contains", "sponsored"),
            "skip",
            &[],
            None,
            None,
        )
        .unwrap();

        let rules = active_rules(&conn).unwrap();

        // Matching non-skipped article gets tagged atomically and emits notify + webhook effects.
        let rust_article = NewArticle {
            guid: "g-rust".into(),
            url: Some("https://example.com/rust".into()),
            title: "Rust 2.0 Released".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        let (is_new, post) =
            upsert_article_collecting(&conn, feed_id, &rust_article, false, &rules).unwrap();
        assert!(is_new);
        let post = post.expect("expected post-commit effects");
        assert!(post.notify);
        assert_eq!(post.webhook_ids, vec!["wh-123".to_string()]);
        let attached_tags: Vec<String> = tags_for_article(&conn, post.article_id)
            .unwrap()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(attached_tags, vec!["Rust".to_string()]);

        // Re-ingesting the same GUID does not emit duplicate post-commit effects.
        let (is_new_dup, post_dup) =
            upsert_article_collecting(&conn, feed_id, &rust_article, false, &rules).unwrap();
        assert!(!is_new_dup);
        assert!(post_dup.is_none());

        // If a `skip` rule ALSO matches, the article is dropped before tag/notify/webhook fire.
        let skipped_article = NewArticle {
            guid: "g-skip".into(),
            url: Some("https://example.com/skip".into()),
            title: "Sponsored Rust Post".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        let (is_new_skip, post_skip) =
            upsert_article_collecting(&conn, feed_id, &skipped_article, false, &rules).unwrap();
        assert!(!is_new_skip);
        assert!(post_skip.is_none());
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    /// A title-keyword rule with a fixed action — thin enough that the test
    /// bodies stay readable.
    fn rule(
        conn: &Connection,
        name: &str,
        feed_id: Option<i64>,
        needle: &str,
        action: &str,
    ) -> i64 {
        create_rule(conn, name, feed_id, &kw("title", needle), action, &[]).unwrap()
    }

    #[test]
    fn rule_actions_for_article_returns_matching_open_time_actions() {
        let (conn, aid) = test_db();
        // The fixture article's title contains "Article"; a `read` rule (the
        // ingestion-twin action) must never appear in the open-time set.
        rule(&conn, "tr", None, "Article", "translate");
        rule(&conn, "rd", None, "Article", "read");
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["translate".to_string()],
        );

        // A rule whose When-document doesn't match contributes nothing.
        rule(&conn, "no", None, "absent", "summarize");
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["translate".to_string()],
        );
    }

    #[test]
    fn rule_actions_for_article_unions_and_dedupes_matching_rules() {
        let (conn, aid) = test_db();
        rule(&conn, "ft", None, "Article", "fulltext");
        // Same action again (two rules asking for the same behaviour) and a
        // third distinct one — the union is deduped, in rule order.
        rule(&conn, "ft-2", None, "Article", "fulltext");
        rule(&conn, "oo", None, "Article", "open_original");
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["fulltext".to_string(), "open_original".to_string()],
        );
    }

    #[test]
    fn rule_actions_for_article_respects_enabled_and_feed_scope() {
        let (conn, aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // Disabled rules never fire.
        let tr = rule(&conn, "tr", None, "Article", "translate");
        update_rule(
            &conn,
            tr,
            "tr",
            false,
            None,
            &one("title", "contains", "Article"),
            "translate",
            &[],
        )
        .unwrap();
        assert!(rule_actions_for_article(&conn, aid).unwrap().is_empty());

        // A feed-scoped rule matches only its own feed's articles.
        rule(&conn, "sc", Some(feed_id), "Article", "summarize");
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["summarize".to_string()],
        );

        // A rule scoped to a *different* feed must not match.
        let other = insert_feed(
            &conn,
            "https://example.com/other.xml",
            None,
            "Other Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        rule(&conn, "ot", Some(other), "Article", "fulltext");
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["summarize".to_string()],
        );
    }

    #[test]
    fn rule_actions_for_article_fires_for_legacy_keyword_rows() {
        // A pre-v24 keyword row synthesises its When-document at read time;
        // open-time resolution must see it exactly like the preview/backfill
        // paths do.
        let (conn, aid) = test_db();
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position)
             VALUES ('legacy', NULL, 'title', 'Article', 'translate', 0)",
            [],
        )
        .unwrap();
        assert_eq!(
            rule_actions_for_article(&conn, aid).unwrap(),
            vec!["translate".to_string()],
        );
    }

    // ── per-feed unread count ────────────────────────────────────────

    #[test]
    fn count_feed_unread_excludes_articles_pre_marked_read_by_a_rule() {
        // A filter rule with a `read` action inserts a matching article
        // already marked read. `count_feed_unread` must agree with
        // `list_feeds`: it counts only genuinely-unread rows.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // The fixture article is unread.
        assert_eq!(count_feed_unread(&conn, feed_id).unwrap(), 1);

        // A rule that pre-marks anything titled "Sponsored" as read.
        create_rule(&conn, "ads", None, &kw("title", "Sponsored"), "read", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();

        let read_by_rule = NewArticle {
            guid: "g-sponsored".into(),
            url: Some("https://example.com/sponsored".into()),
            title: "Sponsored Post".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "ad copy".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        let plain = NewArticle {
            guid: "g-plain".into(),
            url: Some("https://example.com/plain".into()),
            title: "A Normal Post".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "ordinary copy".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        // Both rows land, but `upsert_article` returns `true` only for the
        // genuinely-unread one — the rule-read article is not "new".
        assert!(
            !upsert_article(&conn, feed_id, &read_by_rule, false, &rules).unwrap(),
            "an article pre-marked read by a rule is not a new unread article"
        );
        assert!(upsert_article(&conn, feed_id, &plain, false, &rules).unwrap());

        // Three articles inserted total, but the rule-read one is not unread.
        assert_eq!(
            count_feed_unread(&conn, feed_id).unwrap(),
            2,
            "the rule-read article must not be counted as unread"
        );
        // And it matches the count `list_feeds` computes for the same feed.
        let from_list = list_feeds(&conn)
            .unwrap()
            .into_iter()
            .find(|f| f.id == feed_id)
            .unwrap()
            .unread_count;
        assert_eq!(from_list, 2);
    }

    #[test]
    fn upsert_article_reports_rule_read_inserts_as_not_new() {
        // The refresh scheduler tallies `upsert_article(..) == Ok(true)` into
        // the "N new articles" count that drives the refresh toast and the OS
        // notification. An article inserted but pre-marked read by a `read`
        // rule never appears as unread, so it must NOT be counted as new —
        // otherwise the toast/notification claims new articles the user can
        // never find.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        create_rule(&conn, "ads", None, &kw("title", "Sponsored"), "read", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();

        let mk = |guid: &str, title: &str| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "copy".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };

        // Pre-marked read by the rule → not new.
        assert!(
            !upsert_article(&conn, feed_id, &mk("g-ad", "Sponsored Item"), false, &rules).unwrap()
        );
        // A plain article → genuinely new.
        assert!(upsert_article(&conn, feed_id, &mk("g-ok", "Real Story"), false, &rules).unwrap());
        // A duplicate guid → not new (no double count).
        assert!(!upsert_article(&conn, feed_id, &mk("g-ok", "Real Story"), false, &rules).unwrap());
    }

    // ── rule matching ────────────────────────────────────────────────

    #[test]
    fn any_field_rule_does_not_match_keyword_across_field_boundary() {
        // An `any`-field rule must check each field independently — the same
        // per-column semantics `preview_rule` uses. A keyword that only exists
        // because the title's tail and the body's head happen to abut must NOT
        // fire the rule; otherwise live ingestion acts on articles the rule
        // preview never counted.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();

        // A `skip` rule keyed on the two-word phrase "rust weekly".
        create_rule(&conn, "rw", None, &kw("any", "rust weekly"), "skip", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();

        // Title ends in "rust", author starts with "weekly": the old code
        // concatenated `title author body` with single spaces, so the phrase
        // appeared only at that join. Per-field matching must not fire here,
        // and the article must still insert.
        let straddle = NewArticle {
            guid: "g-straddle".into(),
            url: Some("https://example.com/straddle".into()),
            title: "All about rust".into(),
            author: Some("Weekly Digest".into()),
            summary: None,
            content_html: None,
            body_text: "body text".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_id, &straddle, false, &rules).unwrap(),
            "a keyword straddling the title/author boundary must not skip the article"
        );

        // The phrase wholly within one field still triggers the skip.
        let within = NewArticle {
            guid: "g-within".into(),
            url: Some("https://example.com/within".into()),
            title: "The Rust Weekly roundup".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "intro text".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            !upsert_article(&conn, feed_id, &within, false, &rules).unwrap(),
            "a keyword wholly within one field must still skip the article"
        );
    }

    #[test]
    fn preview_rule_case_folds_non_ascii_like_live_ingestion() {
        // `rule_matches` folds case with Rust's Unicode-aware `to_lowercase()`,
        // so a `café` rule matches a `CAFÉ` article during ingestion. SQLite's
        // built-in `LOWER()` is ASCII-only and would leave `É` uppercase,
        // making the preview undercount — `preview_rule` must use the
        // Unicode-aware `unicode_lower` so its count agrees with ingestion.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();

        // An article whose title carries an upper-case non-ASCII letter.
        let article = NewArticle {
            guid: "g-cafe".into(),
            url: Some("https://example.com/cafe".into()),
            title: "CAFÉ CULTURE in Zürich".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &[]).unwrap());

        // Lower-case non-ASCII keywords must still count the article.
        for keyword in ["café", "zürich"] {
            let (count, samples) = preview_rule(&conn, None, &kw("title", keyword)).unwrap();
            assert_eq!(
                count, 1,
                "keyword `{keyword}` should match the CAFÉ article"
            );
            assert_eq!(samples.len(), 1);
        }

        // And the rule that the preview describes must agree at ingest time:
        // a `skip` rule on `café` drops a fresh `CAFÉ`-titled article.
        create_rule(&conn, "no-cafe", None, &kw("title", "café"), "skip", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();
        let fresh = NewArticle {
            guid: "g-cafe-2".into(),
            url: Some("https://example.com/cafe2".into()),
            title: "Another CAFÉ Story".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            !upsert_article(&conn, feed_id, &fresh, false, &rules).unwrap(),
            "ingestion must skip the article the `café` preview counted"
        );
    }

    // ── apply_rule_to_existing (retroactive backfill on save) ─────────

    fn seed(conn: &Connection, feed_id: i64, guid: &str, title: &str) {
        let a = NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(conn, feed_id, &a, false, &[]).unwrap();
    }

    #[test]
    fn apply_rule_to_existing_stars_matching_backlog_idempotently() {
        // The bug this guards: saving a `star` rule did nothing to articles
        // already stored — only `upsert_article` ran the rule, and that fires
        // only on freshly fetched articles. `apply_rule_to_existing` backfills
        // the matches when the rule is saved.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "j1", "Learning Java today");
        seed(&conn, feed_id, "j2", "JavaScript tips");
        seed(&conn, feed_id, "p1", "Rust ownership");

        let n = apply_rule_to_existing(&conn, None, &kw("title", "java"), "star", &[]).unwrap();
        assert_eq!(n, 2, "both Java/JavaScript titles get starred");
        let starred: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE is_starred = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(starred, 2);

        // Re-running counts only rows it actually changes — already-starred rows
        // are excluded, so a second save reports 0.
        let again = apply_rule_to_existing(&conn, None, &kw("title", "java"), "star", &[]).unwrap();
        assert_eq!(again, 0);
    }

    #[test]
    fn apply_rule_to_existing_skip_deletes_matches_keeping_fts_in_sync() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "a1", "Sponsored junk");
        seed(&conn, feed_id, "a2", "more Sponsored stuff");
        seed(&conn, feed_id, "a3", "real content");

        // The preview count is exactly the set the skip apply deletes — they
        // share `rule_match_where`, so the user is never surprised.
        let (preview, _) = preview_rule(&conn, None, &kw("title", "sponsored")).unwrap();
        assert_eq!(preview, 2);
        let n =
            apply_rule_to_existing(&conn, None, &kw("title", "sponsored"), "skip", &[]).unwrap();
        assert_eq!(n, 2);

        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE title LIKE '%Sponsored%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0, "matching articles are deleted");

        // The `articles_fts_ad` trigger drops the FTS rows with the articles, so
        // the index never goes stale.
        let arts: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
            .unwrap();
        let fts: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            arts, fts,
            "FTS index stays in sync after a skip-rule delete"
        );
    }

    #[test]
    fn apply_rule_to_existing_scopes_to_one_feed() {
        let (conn, _aid) = test_db();
        let feed_a: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        seed(&conn, feed_a, "x1", "Deals everywhere");
        seed(&conn, feed_b, "x2", "Deals galore");

        // Scoped to feed B only: feed A's match is left untouched.
        let n = apply_rule_to_existing(&conn, Some(feed_b), &kw("title", "deals"), "star", &[])
            .unwrap();
        assert_eq!(n, 1);
        let starred_in_a: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE is_starred = 1 AND feed_id = ?1",
                params![feed_a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            starred_in_a, 0,
            "a feed-scoped rule must not touch other feeds"
        );
    }

    #[test]
    fn mark_rule_matches_read_marks_only_unread_and_restores_losslessly() {
        let (conn, _aid) = test_db();
        let feed_a: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        seed(&conn, feed_a, "m1", "AI hype in 2026");
        seed(&conn, feed_a, "m2", "AI hype retrospective");
        seed(&conn, feed_a, "m3", "Quiet craftsmanship");
        seed(&conn, feed_b, "m4", "AI hype weekly");

        let id_by_guid = |guid: &str| -> i64 {
            conn.query_row(
                "SELECT id FROM articles WHERE guid = ?1",
                params![guid],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        let unread_match_a = id_by_guid("m1");
        let already_read_match = id_by_guid("m2");
        let unread_other = id_by_guid("m3");
        let unread_match_b = id_by_guid("m4");

        set_read(&conn, already_read_match, true).unwrap();

        // Feed-scoped backfill touches only unread matches in feed A.
        let conds = kw("any", "AI hype");
        let affected = mark_rule_matches_read(&conn, Some(feed_a), &conds, false).unwrap();
        assert_eq!(affected, vec![unread_match_a]);

        let is_read = |id: i64| -> bool {
            conn.query_row(
                "SELECT is_read FROM articles WHERE id = ?1",
                params![id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
        };
        assert!(
            is_read(unread_match_a),
            "matching unread article is marked read"
        );
        assert!(
            is_read(already_read_match),
            "already-read article stays read"
        );
        assert!(!is_read(unread_other), "non-matching article stays unread");
        assert!(!is_read(unread_match_b), "other feed article stays unread");

        // Undo restores only the exact affected IDs to unread; already-read stays read.
        let restored = set_articles_read(&conn, &affected, false, false).unwrap();
        assert_eq!(restored, 1);
        assert!(
            !is_read(unread_match_a),
            "affected article restored to unread"
        );
        assert!(
            is_read(already_read_match),
            "previously read article must stay read"
        );
        assert!(!is_read(unread_other));
        assert!(!is_read(unread_match_b));
    }

    // ── advanced rules (conditions document + rewrite) ───────────────

    #[test]
    fn legacy_keyword_row_still_matches_via_synthesised_conditions() {
        // A pre-v24 row has only the `field`/`query` keyword columns. It must
        // keep working: `row_to_rule` synthesises a one-condition-per-keyword
        // document with the original OR semantics.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position)
             VALUES ('legacy', NULL, 'title', 'sponsored, junk', 'skip', 0)",
            [],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();
        assert_eq!(rules.len(), 1);
        // Two keywords → two OR groups, both contains-on-title.
        assert_eq!(rules[0].conditions.len(), 2);
        assert_eq!(rules[0].conditions[0][0].value, "sponsored");
        assert_eq!(rules[0].conditions[1][0].operator, "contains");

        let mk = |guid: &str, title: &str| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            !upsert_article(&conn, feed_id, &mk("l1", "A SPONSORED post"), false, &rules).unwrap(),
            "legacy keyword rule must still skip at ingestion"
        );
        assert!(upsert_article(&conn, feed_id, &mk("l2", "Clean story"), false, &rules).unwrap());
    }

    #[test]
    fn rule_groups_are_and_within_and_or_across() {
        // (title contains rust AND author eq bob) OR (title contains spam)
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let conditions = vec![
            vec![
                cond("title", "contains", "rust"),
                cond("author", "eq", "bob"),
            ],
            vec![cond("title", "contains", "spam")],
        ];
        let mk = |guid: &str, title: &str, author: Option<&str>| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: author.map(Into::into),
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        // Seed the backlog *before* the skip rule exists, so the preview counts
        // rows that are actually stored (a skip rule never stores its hits).
        upsert_article(
            &conn,
            feed_id,
            &mk("c1", "rust news", Some("Bob")),
            false,
            &[],
        )
        .unwrap();
        upsert_article(&conn, feed_id, &mk("c2", "spam alert", None), false, &[]).unwrap();
        upsert_article(
            &conn,
            feed_id,
            &mk("c3", "rust news", Some("Alice")),
            false,
            &[],
        )
        .unwrap();
        // The SQL preview must count exactly the same two shapes ingestion
        // would act on.
        let (n, _) = preview_rule(&conn, None, &conditions).unwrap();
        assert_eq!(n, 2, "preview must agree with ingestion on group semantics");

        create_rule(&conn, "combo", None, &conditions, "skip", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();
        // AND-group hit: rust + Bob → skipped.
        assert!(!upsert_article(
            &conn,
            feed_id,
            &mk("c4", "rust news", Some("Bob")),
            false,
            &rules
        )
        .unwrap());
        // OR-group hit: spam alone → skipped.
        assert!(
            !upsert_article(&conn, feed_id, &mk("c5", "spam alert", None), false, &rules).unwrap()
        );
        // Only half of the AND group → no match, article inserts.
        assert!(
            upsert_article(
                &conn,
                feed_id,
                &mk("c6", "rust news", Some("Alice")),
                false,
                &rules
            )
            .unwrap(),
            "one matching condition of an AND group must not fire the rule"
        );
    }

    #[test]
    fn rule_operators_cover_negations_and_url() {
        // eq is exact (case-folded), not_contains excludes, and the url field
        // is addressable. Matcher and SQL builder must agree throughout.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // Title must be exactly "digest" (folded) and contain no "sponsored".
        let conditions = vec![vec![
            cond("title", "eq", "Digest"),
            cond("title", "not_contains", "sponsored"),
            cond("url", "contains", "digest.example"),
        ]];
        let mk = |guid: &str, title: &str, url: &str| NewArticle {
            guid: guid.into(),
            url: Some(url.into()),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        // Seed the backlog first so the preview sees stored rows.
        upsert_article(
            &conn,
            feed_id,
            &mk("o1", "DIGEST", "https://digest.example/feed"),
            false,
            &[],
        )
        .unwrap();
        upsert_article(
            &conn,
            feed_id,
            &mk("o2", "the digest", "https://digest.example/x"),
            false,
            &[],
        )
        .unwrap();
        upsert_article(
            &conn,
            feed_id,
            &mk("o3", "DIGEST", "https://other.example/feed"),
            false,
            &[],
        )
        .unwrap();
        // SQL side agrees with the matcher: exactly one row holds all three.
        let (n, _) = preview_rule(&conn, None, &conditions).unwrap();
        assert_eq!(n, 1);

        create_rule(&conn, "ops", None, &conditions, "skip", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();
        // All three hold (case folded on title, needle inside the URL).
        assert!(
            !upsert_article(
                &conn,
                feed_id,
                &mk("o4", "DIGEST", "https://digest.example/feed"),
                false,
                &rules
            )
            .unwrap(),
            "eq + not_contains + url-contains must all fire together"
        );
        // Title too long for eq.
        assert!(
            upsert_article(
                &conn,
                feed_id,
                &mk("o5", "the digest", "https://digest.example/x"),
                false,
                &rules
            )
            .unwrap(),
            "eq is exact-match, not substring"
        );
        // URL doesn't carry the needle.
        assert!(
            upsert_article(
                &conn,
                feed_id,
                &mk("o6", "DIGEST", "https://other.example/feed"),
                false,
                &rules
            )
            .unwrap(),
            "the url condition must not match a foreign URL"
        );
    }

    #[test]
    fn regex_operator_uses_pattern_flags_and_invalid_never_matches() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // (?i) makes the pattern case-insensitive; the matcher must NOT
        // lowercase the pattern itself (that would rewrite `\D` into `\d`).
        let ci = one("title", "regex", r"(?i)rust\d");
        create_rule(&conn, "re", None, &ci, "skip", &[]).unwrap();
        let rules = active_rules(&conn).unwrap();

        let mk = |guid: &str, title: &str| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(!upsert_article(&conn, feed_id, &mk("r1", "RUST2024"), false, &rules).unwrap());
        assert!(
            upsert_article(&conn, feed_id, &mk("r2", "rust d"), false, &rules).unwrap(),
            "digits are required by the pattern"
        );

        // An invalid pattern can only arrive in a hand-edited row: it must
        // never match (ingestion) and never error (SQL preview).
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
             VALUES ('badre', NULL, 'title', '', 'skip', 1, ?1)",
            [serde_json::to_string(&one("title", "regex", "([")).unwrap()],
        )
        .unwrap();
        let all = active_rules(&conn).unwrap();
        assert!(
            upsert_article(&conn, feed_id, &mk("r3", "anything ([ at all"), false, &all).unwrap(),
            "an invalid regex row must be inert, not fatal"
        );
        let (n, _) = preview_rule(&conn, None, &one("title", "regex", "([")).unwrap();
        assert_eq!(
            n, 0,
            "the SQL regexp() helper treats an invalid pattern as no-match"
        );
    }

    #[test]
    fn unknown_condition_field_or_operator_is_inert() {
        // Hand-edited rows may carry garbage; both the matcher and the SQL
        // builder must treat unknown values as "never matches", not fall back
        // to a default field.
        let (conn, _aid) = test_db();
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
             VALUES ('garbage', NULL, 'title', '', 'skip', 0, ?1)",
            [serde_json::to_string(&vec![
                vec![cond("bogus_field", "contains", "x")],
                vec![cond("title", "bogus_op", "x")],
            ])
            .unwrap()],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let a = NewArticle {
            guid: "g-garbage".into(),
            url: Some("https://example.com/g".into()),
            title: "x marks the spot".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "x".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_id, &a, false, &rules).unwrap(),
            "unknown field/operator must never match"
        );
        let (n, _) = preview_rule(&conn, None, &rules[0].conditions).unwrap();
        assert_eq!(n, 0, "SQL side must stay inert for the same row");
    }

    #[test]
    fn empty_condition_group_is_inert_on_both_sides() {
        // Regression: `all()` over an empty group is vacuously true, so a
        // hand-edited `[[valid], []]` row would have matched *every* article
        // at ingestion while the SQL side (which skips empty groups) previewed
        // a far smaller set. Both sides must treat the empty group as
        // non-participating; save-time validation rejects it outright.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let doc = vec![vec![cond("title", "contains", "zzz_nomatch")], Vec::new()];
        assert_eq!(
            crate::models::validate_conditions(&doc),
            Err("emptyRuleCondition"),
            "validation must reject an empty group"
        );
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
             VALUES ('empty-group', NULL, 'title', '', 'skip', 0, ?1)",
            [serde_json::to_string(&doc).unwrap()],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();

        let mk = |guid: &str, title: &str| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_id, &mk("e1", "a normal story"), false, &rules).unwrap(),
            "an empty group must not turn the rule into match-everything"
        );
        let (n, _) = preview_rule(&conn, None, &doc).unwrap();
        assert_eq!(n, 0, "SQL side agrees: no article carries the needle");
        // The real group still participates: an article carrying the needle
        // is skipped, exactly as the SQL preview implies.
        assert!(
            !upsert_article(&conn, feed_id, &mk("e2", "zzz_nomatch here"), false, &rules).unwrap(),
            "the non-empty group must keep firing normally"
        );
    }

    #[test]
    fn whitespace_only_needle_is_inert_on_both_sides() {
        // Regression: the matcher used a non-trimmed emptiness check, so a
        // `"  "` needle matched articles containing two spaces while the SQL
        // side (trim check) previewed nothing. Whitespace-only values are
        // never-match everywhere.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let doc = vec![vec![cond("title", "contains", "  ")]];
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
             VALUES ('spaces', NULL, 'title', '', 'skip', 0, ?1)",
            [serde_json::to_string(&doc).unwrap()],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();
        let a = NewArticle {
            guid: "g-sp".into(),
            url: Some("https://example.com/sp".into()),
            title: "two  spaces inside".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_id, &a, false, &rules).unwrap(),
            "a whitespace-only needle must never match at ingestion"
        );
        let (n, _) = preview_rule(&conn, None, &doc).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn corrupt_conditions_document_is_inert_not_resurrected_from_summary() {
        // A corrupt (hand-edited) conditions JSON must not fall back to the
        // `field`/`query` summary: those columns are derived from the
        // document, so rebuilding from them would silently change what the
        // rule matches. The rule goes inert until re-saved instead.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        conn.execute(
            "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
             VALUES ('corrupt', NULL, 'any', 'sponsored', 'skip', 0, '{\"not\": \"a document\"}')",
            [],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();
        assert!(
            rules[0].conditions.is_empty(),
            "a corrupt document must load as inert, not as the keyword summary"
        );
        let a = NewArticle {
            guid: "g-corrupt".into(),
            url: Some("https://example.com/corrupt".into()),
            title: "SPONSORED post".into(),
            author: Some("ads".into()),
            summary: None,
            content_html: None,
            body_text: "sponsored".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_id, &a, false, &rules).unwrap(),
            "the corrupt rule must not skip articles the summary would match"
        );
    }

    #[test]
    fn rewrite_backfill_preserves_extracted_fts_and_invalidates_derivatives() {
        // - A row with `extracted_html` has its FTS body indexed from the
        //   extracted full text (`set_extracted_html`), which rewrites never
        //   touch: the title rewrite must not clobber that index with the
        //   shorter feed body.
        // - Rows whose original text actually changed lose their cached
        //   translation and AI summary; matched-but-unchanged rows keep
        //   theirs. The returned count is rows *changed*, not rows matched.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "x1", "Rust Weekly #1");
        seed(&conn, feed_id, "x2", "A plain story");
        // Rule matches x1 by title OR x2 by author; only x1's text carries
        // the needle, so only x1 changes.
        let doc = vec![
            vec![cond("title", "contains", "Rust Weekly")],
            vec![cond("author", "eq", "bob")],
        ];
        let rewrites = vec![RuleRewrite {
            from: "Rust Weekly".into(),
            to: "Rust Letter".into(),
        }];

        let x1: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'x1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let x2: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'x2'", [], |r| {
                r.get(0)
            })
            .unwrap();
        conn.execute("UPDATE articles SET author = 'bob' WHERE id = ?1", [x2])
            .unwrap();
        // x1: extracted full text (its FTS body is that text) + cached derivatives.
        set_extracted_html(&conn, x1, "<p>quasar deep text</p>", None).unwrap();
        set_translation(&conn, x1, "<p>old body</p>", "zh", Some("old title")).unwrap();
        set_ai_summary(&conn, x1, "old summary").unwrap();
        // x2: matched but unchanged — derivatives stay valid.
        set_translation(&conn, x2, "<p>old body</p>", "zh", Some("old title")).unwrap();
        set_ai_summary(&conn, x2, "old summary").unwrap();

        let changed = apply_rule_to_existing(&conn, None, &doc, "rewrite", &rewrites).unwrap();
        assert_eq!(changed, 1, "only x1's text actually contains the needle");

        // The extracted-derived FTS body survives; both titles are rebuilt.
        let quasar: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'quasar'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(quasar, 1, "the extracted body index must not be clobbered");
        let letter: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'letter'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(letter, 1, "the rewritten title is searchable");
        // x1's derivatives are dropped; x2's stay.
        let (t1, s1): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT translated_html, ai_summary FROM articles WHERE id = ?1",
                [x1],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (t1, s1),
            (None, None),
            "changed rows lose stale derivatives"
        );
        let (t2, s2): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT translated_html, ai_summary FROM articles WHERE id = ?1",
                [x2],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (t2.as_deref(), s2.as_deref()),
            (Some("<p>old body</p>"), Some("old summary")),
            "matched-but-unchanged rows keep their derivatives"
        );
        // The rewritten title landed too.
        let title: String = conn
            .query_row("SELECT title FROM articles WHERE id = ?1", [x1], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(title, "Rust Letter #1");
    }

    #[test]
    fn nul_bearing_needles_are_inert_on_both_sides() {
        // SQLite's LIKE treats its pattern as NUL-terminated: a needle like
        // `x\0y` bound into `LIKE '%x\0y%'` can silently become `%` on the
        // SQL side — matching *everything* — while Rust's `contains` keeps
        // the NUL literal. `contains` / `not_contains` needles with embedded
        // NULs are therefore inert on both sides, the same policy as
        // whitespace-only values.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let contains_doc = vec![vec![cond("title", "contains", "a\0b")]];
        let not_contains_doc = vec![vec![cond("title", "not_contains", "a\0b")]];
        for (name, doc) in [("nul-c", &contains_doc), ("nul-nc", &not_contains_doc)] {
            conn.execute(
                "INSERT INTO rules(name, feed_id, field, query, action, position, conditions)
                 VALUES (?1, NULL, 'title', '', 'skip', 0, ?2)",
                params![name, serde_json::to_string(doc).unwrap()],
            )
            .unwrap();
        }
        let rules = active_rules(&conn).unwrap();

        let mk = |guid: &str, title: &str| NewArticle {
            guid: guid.into(),
            url: Some(format!("https://example.com/{guid}")),
            title: title.into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        // A title that literally carries the needle still inserts — the
        // contains rule is inert, not widened.
        assert!(
            upsert_article(&conn, feed_id, &mk("z1", "a\0b headline"), false, &rules).unwrap(),
            "a NUL-bearing contains needle must never fire"
        );
        // An ordinary title would be matched by a (truncated) SQL pattern —
        // inertness keeps it safe; and the not_contains rule must not turn
        // into match-everything either.
        assert!(
            upsert_article(
                &conn,
                feed_id,
                &mk("z2", "ordinary headline"),
                false,
                &rules
            )
            .unwrap(),
            "a NUL-bearing not_contains needle must never fire"
        );
        // The SQL side agrees on both documents.
        let (n1, _) = preview_rule(&conn, None, &contains_doc).unwrap();
        let (n2, _) = preview_rule(&conn, None, &not_contains_doc).unwrap();
        assert_eq!(n1, 0, "SQL contains stays inert for NUL needles");
        assert_eq!(n2, 0, "SQL not_contains stays inert for NUL needles");
    }

    #[test]
    fn rewrite_backfill_leaves_matched_but_untouched_rows_alone() {
        // A matched row whose text the needle never touches must not be
        // updated at all: SQLite's UPDATE OF trigger (v17,
        // `article_preview_translations_au`) fires for every row an UPDATE
        // touches, changed or not, so a blanket update would drop
        // still-valid preview translations on untouched rows.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "n1", "Weekly roundup");
        seed(&conn, feed_id, "n2", "Weekly recap");
        let rewrites = vec![RuleRewrite {
            from: "roundup".into(),
            to: "meeting".into(),
        }];
        let doc = vec![vec![cond("title", "contains", "Weekly")]];
        let ids: Vec<(i64, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, guid FROM articles WHERE guid IN ('n1','n2')")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        for (id, guid) in &ids {
            set_translation(&conn, *id, "<p>old</p>", "zh", Some("old")).unwrap();
            set_ai_summary(&conn, *id, "old summary").unwrap();
            set_preview_translation(&conn, *id, "old title", "old snippet", "zh", "test").unwrap();
            let _ = guid;
        }
        let changed = apply_rule_to_existing(&conn, None, &doc, "rewrite", &rewrites).unwrap();
        assert_eq!(changed, 1, "only n1 carries the needle");

        for (id, guid) in &ids {
            let (title, th, ai, pt): (String, Option<String>, Option<String>, i64) = conn
                .query_row(
                    "SELECT title, translated_html, ai_summary,
                            (SELECT COUNT(*) FROM article_preview_translations
                              WHERE article_id = articles.id)
                     FROM articles WHERE id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            if guid == "n1" {
                assert_eq!(title, "Weekly meeting");
                assert_eq!(
                    (th, ai, pt),
                    (None, None, 0),
                    "changed row: derivatives dropped"
                );
            } else {
                assert_eq!(title, "Weekly recap");
                assert_eq!(
                    (th.as_deref(), ai.as_deref(), pt),
                    (Some("<p>old</p>"), Some("old summary"), 1),
                    "untouched row: all caches survive"
                );
            }
        }
    }

    #[test]
    fn rewrite_backfill_treats_from_equal_to_pairs_as_noops() {
        // A from==to pair can never change text (REPLACE with an identical
        // replacement is a no-op): a needle hit on one must not count the
        // row as changed or invalidate its derivative caches.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "p1", "Weekly roundup");
        let id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'p1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        set_translation(&conn, id, "<p>old</p>", "zh", Some("old")).unwrap();
        set_ai_summary(&conn, id, "old summary").unwrap();
        set_preview_translation(&conn, id, "old title", "old snippet", "zh", "test").unwrap();

        let doc = vec![vec![cond("title", "contains", "Weekly")]];
        let rewrites = vec![RuleRewrite {
            from: "Weekly".into(),
            to: "Weekly".into(),
        }];
        let changed = apply_rule_to_existing(&conn, None, &doc, "rewrite", &rewrites).unwrap();
        assert_eq!(changed, 0, "a no-op pair changes nothing");

        let (title, th, ai, pt): (String, Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT title, translated_html, ai_summary,
                        (SELECT COUNT(*) FROM article_preview_translations
                          WHERE article_id = articles.id)
                 FROM articles WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(title, "Weekly roundup");
        assert_eq!(
            (th.as_deref(), ai.as_deref(), pt),
            (Some("<p>old</p>"), Some("old summary"), 1),
            "no caches may be invalidated by a no-op pair"
        );
    }

    #[test]
    fn rewrite_rule_rewrites_text_at_ingestion_matching_the_original() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let rewrites = vec![RuleRewrite {
            from: "Sponsored: ".into(),
            to: String::new(),
        }];
        create_rule(
            &conn,
            "fix",
            None,
            &one("title", "contains", "Sponsored"),
            "rewrite",
            &rewrites,
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();

        let a = NewArticle {
            guid: "g-rewrite".into(),
            url: Some("https://example.com/rw".into()),
            title: "Sponsored: A great deal".into(),
            author: Some("Ads Inc".into()),
            summary: Some("Sponsored: summary".into()),
            content_html: Some("<p>Sponsored: hello</p>".into()),
            body_text: "Sponsored: hello".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        // A rewrite insert still counts as new (it is unread — not pre-read).
        assert!(upsert_article(&conn, feed_id, &a, false, &rules).unwrap());
        let (title, summary, html, body): (String, Option<String>, Option<String>, String) = conn
            .query_row(
                "SELECT title, summary, content_html, body_text FROM articles WHERE guid = 'g-rewrite'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(title, "A great deal");
        assert_eq!(summary.as_deref(), Some("summary"));
        assert_eq!(html.as_deref(), Some("<p>hello</p>"));
        assert_eq!(body, "hello");
        // The FTS row was built from the rewritten text (insert path).
        let fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'deal'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts, 1);
    }

    #[test]
    fn rewrite_rules_compose_in_rule_order() {
        // Two matching rewrite rules apply sequentially: the second sees the
        // first's output. Both match the ORIGINAL text (matching happens
        // before any rewrite).
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        create_rule(
            &conn,
            "one",
            None,
            &one("title", "contains", "alpha"),
            "rewrite",
            &[RuleRewrite {
                from: "alpha".into(),
                to: "beta".into(),
            }],
        )
        .unwrap();
        create_rule(
            &conn,
            "two",
            None,
            &one("title", "contains", "alpha"),
            "rewrite",
            &[RuleRewrite {
                from: "beta".into(),
                to: "gamma".into(),
            }],
        )
        .unwrap();
        let rules = active_rules(&conn).unwrap();
        let a = NewArticle {
            guid: "g-compose".into(),
            url: Some("https://example.com/comp".into()),
            title: "alpha".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(&conn, feed_id, &a, false, &rules).unwrap();
        let title: String = conn
            .query_row(
                "SELECT title FROM articles WHERE guid = 'g-compose'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "gamma", "rewrite pairs chain across matching rules");
    }

    #[test]
    fn apply_rule_to_existing_rewrite_updates_text_and_fts() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "w1", "Rust Weekly #1");
        seed(&conn, feed_id, "w2", "Rust Weekly #2");
        seed(&conn, feed_id, "w3", "Go Letter");

        let rewrites = vec![RuleRewrite {
            from: "Rust Weekly".into(),
            to: "Rust Newsletter".into(),
        }];
        let (n, _) = preview_rule(&conn, None, &kw("title", "Rust Weekly")).unwrap();
        assert_eq!(n, 2);
        let changed = apply_rule_to_existing(
            &conn,
            None,
            &kw("title", "Rust Weekly"),
            "rewrite",
            &rewrites,
        )
        .unwrap();
        assert_eq!(changed, 2);

        let titles: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT title FROM articles WHERE guid LIKE 'w%' ORDER BY guid")
                .unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            titles,
            vec!["Rust Newsletter #1", "Rust Newsletter #2", "Go Letter"]
        );

        // No UPDATE trigger keeps FTS fresh, so the backfill rebuilt the
        // matched rows: the new text is searchable, the old text is gone.
        let fts_new: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'newsletter'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let fts_old: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'weekly'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_new, 2, "rewritten titles are searchable");
        assert_eq!(fts_old, 0, "stale FTS entries must be rebuilt");
    }

    #[test]
    fn insert_article_with_effects_resanitizes_rewritten_html_and_preserves_parser_classes() {
        let conn = test_conn();
        let rss_feed = insert_feed(
            &conn,
            "https://example.com/rss.xml",
            None,
            "Standard Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let x_feed = insert_feed(
            &conn,
            "https://x.com/example",
            None,
            "X Parser Feed",
            None,
            SourceType::X,
            None,
        )
        .unwrap();

        let rewrites = vec![
            RuleRewrite {
                from: "https://tracker.example/go?u=".into(),
                to: String::new(),
            },
            RuleRewrite {
                from: "MARKER_FROM".into(),
                to: r#"<iframe data-inert-marker="1"></iframe>"#.into(),
            },
        ];
        let effects = RuleEffects {
            rewrites,
            ..Default::default()
        };

        let rss_article = NewArticle {
            guid: "rss-resanitize".into(),
            url: Some("https://example.com/post-1".into()),
            title: "Standard Post".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<p><a href="https://tracker.example/go?u=data:text/plain,inert-scheme-marker">data</a> <a href="https://tracker.example/go?u=javascript:alert(1)">js</a> MARKER_FROM</p>"#
                    .into(),
            ),
            body_text: "Standard MARKER_FROM".into(),
            image_url: None,
            published_at: None,
            enclosures: vec![],
            duration_secs: None,
            transcript_url: None,
            transcript_type: None,
            chapters_url: None,
            chapters_json: None,
        };
        let rss_id = insert_article_with_effects(&conn, rss_feed, &rss_article, &effects)
            .unwrap()
            .unwrap();
        let rss_html: String = conn
            .query_row(
                "SELECT content_html FROM articles WHERE id = ?1",
                params![rss_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!rss_html.contains("data:text/plain"));
        assert!(!rss_html.contains("javascript:"));
        assert!(!rss_html.contains("<iframe"));
        assert!(!rss_html.contains("data-inert-marker"));

        let parser_article = NewArticle {
            guid: "x-resanitize".into(),
            url: Some("https://x.com/example/status/1".into()),
            title: "Parser Post".into(),
            author: None,
            summary: None,
            content_html: Some(
                r#"<div class="x-tweet"><a href="https://tracker.example/go?u=javascript:alert(1)" data-orig-text="t.co/abc">link</a><p>MARKER_FROM</p></div>"#
                    .into(),
            ),
            body_text: "Parser MARKER_FROM".into(),
            image_url: None,
            published_at: None,
            enclosures: vec![],
            duration_secs: None,
            transcript_url: None,
            transcript_type: None,
            chapters_url: None,
            chapters_json: None,
        };
        let parser_id = insert_article_with_effects(&conn, x_feed, &parser_article, &effects)
            .unwrap()
            .unwrap();
        let parser_html: String = conn
            .query_row(
                "SELECT content_html FROM articles WHERE id = ?1",
                params![parser_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(parser_html.contains(r#"class="x-tweet""#));
        assert!(parser_html.contains(r#"data-orig-text="t.co/abc""#));
        assert!(!parser_html.contains("javascript:"));
        assert!(!parser_html.contains("<iframe"));
        assert!(!parser_html.contains("data-inert-marker"));
    }

    #[test]
    fn apply_rule_to_existing_resanitizes_rewritten_html_for_all_policies_and_keeps_fts() {
        let conn = test_conn();
        let rss_feed = insert_feed(
            &conn,
            "https://example.com/rss.xml",
            None,
            "Standard Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let x_feed = insert_feed(
            &conn,
            "https://x.com/example",
            None,
            "X Parser Feed",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        let ai_feed = insert_feed(
            &conn,
            "papr-internal://ai-dedup/test",
            None,
            "AI Dedup",
            None,
            SourceType::AiDedup,
            None,
        )
        .unwrap();

        let rss_id = insert_article_row(
            &conn,
            rss_feed,
            &NewArticle {
                guid: "backfill-rss".into(),
                url: Some("https://example.com/1".into()),
                title: "TargetAlpha RSS".into(),
                author: None,
                summary: None,
                content_html: Some(
                    r#"<p><a href="https://tracker.example/go?u=data:text/plain,inert-scheme-marker">d</a> <a href="https://tracker.example/go?u=javascript:alert(1)">j</a> MARKER_FROM</p>"#
                        .into(),
                ),
                body_text: "TargetAlpha MARKER_FROM".into(),
                image_url: None,
                published_at: None,
                enclosures: vec![],
                duration_secs: None,
                transcript_url: None,
                transcript_type: None,
                chapters_url: None,
                chapters_json: None,
            },
            false,
            false,
        )
        .unwrap()
        .unwrap();

        let x_id = insert_article_row(
            &conn,
            x_feed,
            &NewArticle {
                guid: "backfill-x".into(),
                url: Some("https://x.com/example/status/2".into()),
                title: "TargetAlpha X".into(),
                author: None,
                summary: None,
                content_html: Some(
                    r#"<div class="x-tweet"><a href="https://tracker.example/go?u=javascript:alert(1)" data-orig-text="t.co/xyz">link</a><p>MARKER_FROM</p></div>"#
                        .into(),
                ),
                body_text: "TargetAlpha MARKER_FROM".into(),
                image_url: None,
                published_at: None,
                enclosures: vec![],
                duration_secs: None,
                transcript_url: None,
                transcript_type: None,
                chapters_url: None,
                chapters_json: None,
            },
            false,
            false,
        )
        .unwrap()
        .unwrap();

        let ai_id = insert_article_row(
            &conn,
            ai_feed,
            &NewArticle {
                guid: "backfill-ai".into(),
                url: None,
                title: "TargetAlpha AI".into(),
                author: None,
                summary: None,
                content_html: Some(
                    r#"<section class="ai-refs"><a href="papr://article/42" data-ai-position="1">ref</a><a href="https://tracker.example/go?u=data:text/plain,bad">bad</a><p>MARKER_FROM</p></section>"#
                        .into(),
                ),
                body_text: "TargetAlpha MARKER_FROM".into(),
                image_url: None,
                published_at: None,
                enclosures: vec![],
                duration_secs: None,
                transcript_url: None,
                transcript_type: None,
                chapters_url: None,
                chapters_json: None,
            },
            false,
            false,
        )
        .unwrap()
        .unwrap();
        conn.execute(
            "UPDATE articles SET article_kind = 'ai_merged' WHERE id = ?1",
            params![ai_id],
        )
        .unwrap();

        let rewrites = vec![
            RuleRewrite {
                from: "https://tracker.example/go?u=".into(),
                to: String::new(),
            },
            RuleRewrite {
                from: "MARKER_FROM".into(),
                to: r#"<iframe data-inert-marker="1"></iframe>"#.into(),
            },
            RuleRewrite {
                from: "TargetAlpha".into(),
                to: "TargetBeta".into(),
            },
        ];

        let changed = apply_rule_to_existing(
            &conn,
            None,
            &kw("title", "TargetAlpha"),
            "rewrite",
            &rewrites,
        )
        .unwrap();
        assert_eq!(changed, 3);

        let fetch_html = |id: i64| -> String {
            conn.query_row(
                "SELECT content_html FROM articles WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
        };

        let rss_html = fetch_html(rss_id);
        assert!(!rss_html.contains("data:text/plain"));
        assert!(!rss_html.contains("javascript:"));
        assert!(!rss_html.contains("<iframe"));
        assert!(!rss_html.contains("data-inert-marker"));

        let x_html = fetch_html(x_id);
        assert!(x_html.contains(r#"class="x-tweet""#));
        assert!(x_html.contains(r#"data-orig-text="t.co/xyz""#));
        assert!(!x_html.contains("javascript:"));
        assert!(!x_html.contains("<iframe"));

        let ai_html = fetch_html(ai_id);
        assert!(ai_html.contains(r#"<section class="ai-refs">"#));
        assert!(ai_html.contains(r#"href="papr://article/42""#));
        assert!(ai_html.contains(r#"data-ai-position="1""#));
        assert!(!ai_html.contains("data:text/plain"));
        assert!(!ai_html.contains("<iframe"));

        let fts_beta: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'targetbeta'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_beta, 3, "FTS stays in sync after rewrite + re-sanitize");
    }

    #[test]
    fn rewrite_backfill_matches_once_even_when_pairs_rewrite_the_needle() {
        // Pair 1 removes the very keyword the rule matched on; pair 2 rewrites
        // what pair 1 produced. The snapshot must be taken once — both pairs
        // act on the same row set — mirroring ingestion, which matches the
        // original article and then applies every rewrite.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        seed(&conn, feed_id, "s1", "advert quiet launch");

        let rewrites = vec![
            RuleRewrite {
                from: "advert".into(),
                to: String::new(),
            },
            RuleRewrite {
                from: "quiet".into(),
                to: "loud".into(),
            },
        ];
        let changed =
            apply_rule_to_existing(&conn, None, &kw("title", "advert"), "rewrite", &rewrites)
                .unwrap();
        assert_eq!(changed, 1);
        let title: String = conn
            .query_row("SELECT title FROM articles WHERE guid = 's1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        // The second pair still applied even though the first already removed
        // "advert" from the title (SQLite would otherwise re-evaluate the
        // WHERE per statement and drop the row from later pairs).
        assert_eq!(title.trim(), "loud launch");
    }

    #[test]
    fn create_rule_writes_flattened_keyword_summary() {
        // The legacy `field`/`query` columns stay as an informational summary:
        // one field when the document uses a single field, `any` when mixed.
        let (conn, _aid) = test_db();
        let conditions = vec![
            vec![
                cond("title", "contains", "rust"),
                cond("author", "eq", "bob"),
            ],
            vec![cond("title", "contains", "spam")],
        ];
        let id = create_rule(&conn, "mix", None, &conditions, "skip", &[]).unwrap();
        let (field, query): (String, String) = conn
            .query_row("SELECT field, query FROM rules WHERE id = ?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(field, "any", "mixed fields summarise to `any`");
        assert_eq!(query, "rust,bob,spam");

        let id2 = create_rule(&conn, "single", None, &one("url", "eq", "x"), "read", &[]).unwrap();
        let (field, query): (String, String) = conn
            .query_row("SELECT field, query FROM rules WHERE id = ?1", [id2], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(field, "url");
        assert_eq!(query, "x");
    }

    // ── mark_all_read sync queueing ──────────────────────────────────

    #[test]
    fn mark_all_read_queues_articles_without_a_remote_id() {
        // Freshly fetched articles carry no `remote_id` until a sync pull
        // matches them by URL. A bulk "mark all read" run right after a
        // refresh must still queue those changes so they reach the sync
        // server once the id is assigned — not silently drop them.
        let (conn, aid) = test_db();
        assert_eq!(
            conn.query_row("SELECT remote_id FROM articles WHERE id = ?1", [aid], |r| r
                .get::<_, Option<String>>(0))
                .unwrap(),
            None,
            "fixture article should start without a remote id"
        );

        let n = mark_all_read(&conn, &ArticleQuery::All, true).unwrap();
        assert_eq!(n, 1, "the one unread article should be flipped to read");

        let queued: i64 = conn
            .query_row(
                "SELECT count(*) FROM sync_queue WHERE article_id = ?1 AND field = 'read'",
                [aid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued, 1, "the read change must be queued for sync");
    }

    #[test]
    fn mark_all_read_skips_sync_queue_when_not_connected() {
        // Without a sync server linked, no rows should land in the queue.
        let (conn, _aid) = test_db();
        mark_all_read(&conn, &ArticleQuery::All, false).unwrap();
        let queued: i64 = conn
            .query_row("SELECT count(*) FROM sync_queue", [], |r| r.get(0))
            .unwrap();
        assert_eq!(queued, 0);
    }

    #[test]
    fn mark_all_read_ids_and_undo_sync_queue_exclude_ai_merged() {
        let (conn, aid1) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles WHERE id = ?1", [aid1], |r| {
                r.get(0)
            })
            .unwrap();
        let aid_read = seed_dedup_article(&conn, feed_id, "already-read", "Read", "-1 hours", true);
        let aid_merged = seed_dedup_article(&conn, feed_id, "merged", "Digest", "-2 hours", false);
        conn.execute(
            "UPDATE articles SET article_kind = 'ai_merged' WHERE id = ?1",
            [aid_merged],
        )
        .unwrap();

        let mut changed = mark_all_read_ids(&conn, &ArticleQuery::All, true).unwrap();
        changed.sort_unstable();
        assert_eq!(changed, vec![aid1, aid_merged]);

        // Only non-ai_merged newly-read rows land in sync_queue with value = 1.
        let sync_rows: Vec<(i64, i64)> = conn
            .prepare(
                "SELECT article_id, value FROM sync_queue WHERE field = 'read' ORDER BY article_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(sync_rows, vec![(aid1, 1)]);

        // Undo reverts only the exact changed IDs and updates sync_queue to 0 (excluding ai_merged).
        let restored = set_articles_read(&conn, &changed, false, true).unwrap();
        assert_eq!(restored, 2);

        let is_read_already: i64 = conn
            .query_row(
                "SELECT is_read FROM articles WHERE id = ?1",
                [aid_read],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(is_read_already, 1, "already-read article must stay read");

        let sync_after: Vec<(i64, i64)> = conn
            .prepare(
                "SELECT article_id, value FROM sync_queue WHERE field = 'read' ORDER BY article_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(sync_after, vec![(aid1, 0)]);
    }

    #[test]
    fn mark_direction_read_respects_sort_order_and_filters() {
        let (conn, _seed) = test_db();
        conn.execute("DELETE FROM articles", []).unwrap();
        let feed1: i64 = conn
            .query_row("SELECT id FROM feeds LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let feed2 = insert_feed(
            &conn,
            "https://other.example/rss",
            None,
            "Other",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        // Newest-first order: a4 (-1h) > a3 (-2h) > a2 (-3h) > a1 (-4h)
        let a1 = seed_dedup_article(&conn, feed1, "g1", "Oldest", "-4 hours", false);
        let a2 = seed_dedup_article(&conn, feed1, "g2", "Mid1", "-3 hours", false);
        let a3 = seed_dedup_article(&conn, feed1, "g3", "Mid2", "-2 hours", false);
        let a4 = seed_dedup_article(&conn, feed1, "g4", "Newest", "-1 hours", false);
        let other = seed_dedup_article(&conn, feed2, "g5", "OtherFeed", "-30 minutes", false);

        // Newest-first: Above a2 in feed1 should mark a3 and a4 (not a2, not a1, not other).
        let mut above_newest = mark_direction_read(
            &conn,
            &ArticleQuery::Feed(feed1),
            false,
            false,
            None,
            a2,
            MarkDirection::Above,
            true,
        )
        .unwrap();
        above_newest.sort_unstable();
        assert_eq!(above_newest, vec![a3, a4]);

        // Undo so all are unread again.
        set_articles_read(&conn, &above_newest, false, false).unwrap();

        // Oldest-first: Below a2 in feed1 should mark a3 and a4 (newer items sit below in oldest-first).
        let mut below_oldest = mark_direction_read(
            &conn,
            &ArticleQuery::Feed(feed1),
            false,
            true,
            None,
            a2,
            MarkDirection::Below,
            false,
        )
        .unwrap();
        below_oldest.sort_unstable();
        assert_eq!(below_oldest, vec![a3, a4]);

        // Oldest-first: Above a2 in feed1 should mark only a1.
        let above_oldest = mark_direction_read(
            &conn,
            &ArticleQuery::Feed(feed1),
            false,
            true,
            None,
            a2,
            MarkDirection::Above,
            false,
        )
        .unwrap();
        assert_eq!(above_oldest, vec![a1]);

        // Other feed remained completely untouched.
        let other_read: i64 = conn
            .query_row("SELECT is_read FROM articles WHERE id = ?1", [other], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(other_read, 0);
    }

    #[test]
    fn batch_star_and_read_later_update_state_and_sync_queue() {
        let (conn, a1) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles WHERE id = ?1", [a1], |r| {
                r.get(0)
            })
            .unwrap();
        let a2 = seed_dedup_article(&conn, feed_id, "b2", "Two", "-1 hours", false);
        let a_merged = seed_dedup_article(&conn, feed_id, "b3", "Merged", "-2 hours", false);
        conn.execute(
            "UPDATE articles SET article_kind = 'ai_merged' WHERE id = ?1",
            [a_merged],
        )
        .unwrap();

        let starred_ids = set_articles_starred(&conn, &[a1, a2, a_merged], true, true).unwrap();
        assert_eq!(starred_ids.len(), 3);
        let queued_star: i64 = conn
            .query_row(
                "SELECT count(*) FROM sync_queue WHERE field = 'starred' AND value = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued_star, 2, "ai_merged must be excluded from sync_queue");

        let rl_changed = set_articles_read_later(&conn, &[a1, a2], true).unwrap();
        assert_eq!(rl_changed, 2);
        let rl_again = set_articles_read_later(&conn, &[a1, a2], true).unwrap();
        assert_eq!(rl_again, 0, "idempotent when already set");
    }

    #[test]
    fn auto_mark_read_older_than_preserves_starred_and_read_later_and_is_idempotent() {
        let (conn, _seed) = test_db();
        conn.execute("DELETE FROM articles", []).unwrap();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds LIMIT 1", [], |r| r.get(0))
            .unwrap();

        let old_plain = seed_dedup_article(&conn, feed_id, "old-plain", "Old", "-10 days", false);
        let old_starred =
            seed_dedup_article(&conn, feed_id, "old-starred", "Starred", "-10 days", false);
        set_starred(&conn, old_starred, true).unwrap();
        let old_later = seed_dedup_article(&conn, feed_id, "old-later", "Later", "-10 days", false);
        set_read_later(&conn, old_later, true).unwrap();
        let old_merged =
            seed_dedup_article(&conn, feed_id, "old-merged", "Merged", "-10 days", false);
        conn.execute(
            "UPDATE articles SET article_kind = 'ai_merged' WHERE id = ?1",
            [old_merged],
        )
        .unwrap();
        let fresh = seed_dedup_article(&conn, feed_id, "fresh", "Fresh", "-2 days", false);

        // Non-positive days is a safe no-op.
        assert_eq!(auto_mark_read_older_than(&conn, 0, true).unwrap(), 0);
        assert_eq!(auto_mark_read_older_than(&conn, -7, true).unwrap(), 0);

        // 7-day expiry marks old_plain and old_merged, keeps starred/read_later/fresh unread.
        let marked = auto_mark_read_older_than(&conn, 7, true).unwrap();
        assert_eq!(marked, 2);

        // Running again is idempotent.
        assert_eq!(auto_mark_read_older_than(&conn, 7, true).unwrap(), 0);

        let is_read = |id: i64| -> i64 {
            conn.query_row("SELECT is_read FROM articles WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .unwrap()
        };
        assert_eq!(is_read(old_plain), 1);
        assert_eq!(is_read(old_merged), 1);
        assert_eq!(is_read(old_starred), 0);
        assert_eq!(is_read(old_later), 0);
        assert_eq!(is_read(fresh), 0);

        // Sync queue gets old_plain only (ai_merged excluded).
        let queued: Vec<i64> = conn
            .prepare("SELECT article_id FROM sync_queue WHERE field = 'read' AND value = 1")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(queued, vec![old_plain]);
    }

    // ── AI dedup: commit / undo / retention protection ────────────────

    /// Seed a feed (optionally inside `folder`) with one article.
    fn seed_dedup_article(
        conn: &Connection,
        feed_id: i64,
        guid: &str,
        title: &str,
        published_modifier: &str,
        read: bool,
    ) -> i64 {
        conn.execute(
            &format!(
                "INSERT INTO articles(feed_id, guid, title, body_text, content_html, published_at, is_read)
                 VALUES (?1, ?2, ?3, 'body text of {guid}', '<p>body of {guid}</p>',
                         datetime('now', ?4), ?5)"
            ),
            params![feed_id, guid, title, published_modifier, read],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn dedup_commit_undo_and_retention_protection() {
        let conn = test_conn();
        let folder = create_folder(&conn, "Tech").unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/tech.xml",
            None,
            "Tech Feed",
            None,
            SourceType::Rss,
            Some(folder),
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed_id, "g1", "Story One", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed_id, "g2", "Story Two", "-2 hours", false);
        // An old read article that no merge will ever cite: retention food.
        let _id3 = seed_dedup_article(&conn, feed_id, "g3", "Old Story", "-400 days", true);
        // Simulate a linked FreshRSS server so sync queueing is exercised.
        set_setting(&conn, "freshrss_url", "https://fresh.example.com").unwrap();

        // Stage 0: exactly the two fresh unread articles; the old read one and
        // (later) any ai_merged digest are never candidates.
        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::Folder(folder), 72, MAX_CANDIDATES)
                .unwrap();
        assert_eq!(candidates.len(), 2);
        assert!(candidates.iter().all(|c| c.folder_id == Some(folder)));

        create_dedup_run(&conn, "run-1", "folder", Some(folder), 72, candidates.len()).unwrap();
        let merged_id = commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-1".into(),
                cluster_index: 1,
                query: ArticleQuery::Folder(folder),
                title: "Merged Story".into(),
                reason: "same announcement".into(),
                // Relative "now": a fixed date would age out of the 72-hour
                // candidate window and later make the no-recursion assertion
                // below pass vacuously via the time filter instead of the
                // article_kind filter it is meant to pin.
                published_at: Some(chrono::Utc::now().to_rfc3339()),
                content_html: "<p>merged body with citations</p>".into(),
                summary: None,
                body_text: "merged body with citations".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates.clone(),
            },
        )
        .unwrap();

        // The digest row: kind + provenance snapshots in citation order.
        let detail = get_article(&conn, merged_id).unwrap();
        assert_eq!(detail.article_kind, "ai_merged");
        assert_eq!(detail.source_type, "ai_dedup");
        assert_eq!(detail.url, None);
        assert_eq!(detail.merged_sources.len(), 2);
        assert_eq!(detail.merged_sources[0].position, 1);
        assert_eq!(detail.merged_sources[0].article_id, Some(id1));
        assert_eq!(detail.merged_sources[0].title, "Story One");
        assert_eq!(detail.merged_sources[1].position, 2);
        assert_eq!(detail.merged_sources[1].article_id, Some(id2));

        // Originals were marked read, with FreshRSS queueing for both (none
        // carries a remote_id yet — the queue must still take them).
        for id in [&id1, &id2] {
            let read: i64 = conn
                .query_row(
                    "SELECT is_read FROM articles WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(read, 1);
        }
        let queued: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_queue WHERE field = 'read' AND value = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued, 2);

        // The merged body is full-text searchable.
        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'merged'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);

        // The list surfaces kind + source count, and the folder's unread count
        // includes the unread digest (its virtual feed is hidden elsewhere).
        let all = list_articles_with_triage(
            &conn,
            &ArticleQuery::All,
            false,
            None,
            false,
            50,
            0,
            TriageFilter::All,
        )
        .unwrap();
        let row = all.iter().find(|a| a.id == merged_id).unwrap();
        assert_eq!(row.article_kind, "ai_merged");
        assert_eq!(row.merged_source_count, 2);
        let unread_in_folder = list_articles_with_triage(
            &conn,
            &ArticleQuery::Folder(folder),
            true,
            None,
            false,
            50,
            0,
            TriageFilter::All,
        )
        .unwrap();
        assert_eq!(unread_in_folder.len(), 1);
        assert_eq!(unread_in_folder[0].id, merged_id);
        let folders = list_folders(&conn).unwrap();
        assert_eq!(folders[0].unread_count, 1);

        // The hidden virtual feed exists, scoped to the folder, and never
        // leaks into the feed list or the storage feed count.
        let (vfid, vfolder, vtitle): (i64, Option<i64>, String) = conn
            .query_row(
                "SELECT id, folder_id, title FROM feeds WHERE source_type = 'ai_dedup'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(vfolder, Some(folder));
        assert_eq!(vtitle, "AI Merged");
        assert_eq!(detail.feed_id, vfid);
        assert_eq!(list_feeds(&conn).unwrap().len(), 1);
        let (_, _, feed_count) = storage_stats(&conn).unwrap();
        assert_eq!(feed_count, 1);

        // No recursive re-merging: the digest is read AND 'ai_merged', so the
        // candidate query finds nothing.
        assert!(
            list_dedup_candidates(&conn, &ArticleQuery::Folder(folder), 72, MAX_CANDIDATES)
                .unwrap()
                .is_empty()
        );

        // Retention: cited originals survive the purge while the digest is
        // unread, but the uncited old article goes.
        for guid in ["g1", "g2"] {
            conn.execute(
                "UPDATE articles SET published_at = datetime('now', '-400 days') WHERE guid = ?1",
                params![guid],
            )
            .unwrap();
        }
        let removed = cleanup_old_articles(&conn, 90).unwrap();
        assert_eq!(removed, 1, "only the uncited old article is purged");
        for id in [&id1, &id2, &merged_id] {
            let alive: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM articles WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(alive, 1);
        }

        // Single-merge undo: digest deleted, originals restored to unread and
        // queued back to FreshRSS as unread. (The restore query has no ORDER
        // BY — compare as a sorted set, not in a hoped-for order.)
        let undo = undo_dedup_merge(&conn, merged_id).unwrap();
        assert_eq!(undo.removed_merged_count, 1);
        let mut restored = undo.restored_article_ids;
        restored.sort_unstable();
        assert_eq!(restored, vec![id1, id2]);
        let merged_gone: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE id = ?1",
                params![merged_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(merged_gone, 0);
        for id in [&id1, &id2] {
            let read: i64 = conn
                .query_row(
                    "SELECT is_read FROM articles WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(read, 0);
        }
        let restored_queue: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_queue WHERE field = 'read' AND value = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(restored_queue, 2);

        // Whole-run undo mirrors it at run granularity. Re-date the restored
        // originals into the window first (retention just backdated them).
        for (guid, modifier) in [("g1", "-1 hour"), ("g2", "-2 hours")] {
            conn.execute(
                "UPDATE articles SET published_at = datetime('now', ?2) WHERE guid = ?1",
                params![guid, modifier],
            )
            .unwrap();
        }
        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::Folder(folder), 72, MAX_CANDIDATES)
                .unwrap();
        assert_eq!(candidates.len(), 2);
        create_dedup_run(&conn, "run-2", "folder", Some(folder), 72, candidates.len()).unwrap();
        let merged2 = commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-2".into(),
                cluster_index: 1,
                query: ArticleQuery::Folder(folder),
                title: "Merged Again".into(),
                reason: "same announcement".into(),
                published_at: None,
                content_html: "<p>merged again</p>".into(),
                summary: None,
                body_text: "merged again".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates,
            },
        )
        .unwrap();
        let undo_run = undo_dedup_run(&conn, "run-2").unwrap();
        assert_eq!(undo_run.removed_merged_count, 1);
        let mut restored_run = undo_run.restored_article_ids;
        restored_run.sort_unstable();
        assert_eq!(restored_run, vec![id1, id2]);
        let status: String = conn
            .query_row(
                "SELECT status FROM dedup_runs WHERE id = 'run-2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "undone");
        let merged2_gone: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE id = ?1",
                params![merged2],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(merged2_gone, 0);

        // With no digest left citing them, the same purge removes both
        // (re-backdate: the run-2 section pulled them back into the window).
        for id in [&id1, &id2] {
            conn.execute(
                "UPDATE articles SET is_read = 1,
                        published_at = datetime('now', '-400 days') WHERE id = ?1",
                params![id],
            )
            .unwrap();
        }
        let removed = cleanup_old_articles(&conn, 90).unwrap();
        assert_eq!(removed, 2);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn dedup_digest_does_not_inherit_topic_membership() {
        // A digest is a synthesized document, not a roll-up of its originals:
        // it must not appear in the swimlanes beside the very stories it was
        // built from, and a later rematch must not have to undo an inherited
        // row. Pin the documented rule from `commit_dedup_cluster` step 4.
        let conn = test_conn();
        let folder = create_folder(&conn, "Tech").unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/tech.xml",
            None,
            "Tech Feed",
            None,
            SourceType::Rss,
            Some(folder),
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed_id, "g1", "Agents One", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed_id, "g2", "Agents Two", "-2 hours", false);
        let seed_tags = vec!["agents".to_string()];
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "AI Agents",
                description: "",
                color: "clay",
                seed_tags: &seed_tags,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        // Both originals carry the seed tag and already belong to the topic.
        for id in [id1, id2] {
            conn.execute(
                "INSERT INTO article_ai_tags(article_id, tag_norm, tag_display)
                 VALUES (?1, 'agents', 'Agents')",
                params![id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO topic_articles(topic_id, article_id, match_score, match_source, matched_tag)
                 VALUES (?1, ?2, 0.9, 'tag', 'agents')",
                params![topic_id, id],
            )
            .unwrap();
        }

        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::Folder(folder), 72, MAX_CANDIDATES)
                .unwrap();
        assert_eq!(candidates.len(), 2);
        create_dedup_run(&conn, "run-t", "folder", Some(folder), 72, candidates.len()).unwrap();
        let merged_id = commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-t".into(),
                cluster_index: 1,
                query: ArticleQuery::Folder(folder),
                title: "Agents Digest".into(),
                reason: "same story".into(),
                published_at: Some(chrono::Utc::now().to_rfc3339()),
                content_html: "<p>digest</p>".into(),
                summary: None,
                body_text: "digest".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates,
            },
        )
        .unwrap();

        let inherited: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE article_id = ?1",
                params![merged_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(inherited, 0, "a digest must not inherit source topic rows");

        // Even a full rematch leaves it out: `topic_candidate_articles` only
        // scans standard articles.
        crate::topics::rematch_topic(&conn, topic_id, crate::topics::REMATCH_WINDOW_DAYS).unwrap();
        let after_rematch: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE article_id = ?1",
                params![merged_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after_rematch, 0);
        // The originals still do (they were marked read, which does not matter).
        let originals: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1",
                params![topic_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(originals, 2);
    }

    #[test]
    fn dedup_commit_skips_when_source_identity_drifted_across_feeds() {
        // Every id in the schema is recycled (articles rows, feeds rows), and
        // guids are unique per (feed, guid) only — so the commit check pins
        // the whole scan-time identity: row id + feed_id + guid + feed_url.
        // Each scenario below invalidates exactly one axis (the rest of the
        // row, its feed, and the other candidate — on its own feed — stay
        // intact), so the condition under test is what rejects the commit.
        let conn = test_conn();
        let feed_a = insert_feed(
            &conn,
            "https://example.com/a.xml",
            None,
            "A",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "B",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let feed_c = insert_feed(
            &conn,
            "https://example.com/c.xml",
            None,
            "C",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed_a, "dup", "Story", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed_b, "other", "Other", "-2 hours", false);
        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::All, 72, MAX_CANDIDATES).unwrap();
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].id, id1);
        assert_eq!(candidates[0].feed_url, "https://example.com/a.xml");
        create_dedup_run(&conn, "run-x", "all", None, 72, 2).unwrap();

        let commit = |conn: &Connection, sources: &[DedupCandidateRow]| {
            commit_dedup_cluster(
                conn,
                &CommitDedupCluster {
                    run_id: "run-x".into(),
                    cluster_index: 1,
                    query: ArticleQuery::All,
                    title: "Merged".into(),
                    reason: "same".into(),
                    published_at: None,
                    content_html: "<p>merged</p>".into(),
                    summary: None,
                    body_text: "merged".into(),
                    image_url: None,
                    virtual_feed_title: "AI Merged".into(),
                    sources: sources.to_vec(),
                },
            )
        };
        let no_digests = |conn: &Connection| {
            conn.query_row(
                "SELECT COUNT(*) FROM articles WHERE article_kind = 'ai_merged'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };

        // Scenario 1 — recycled *feed* id, everything else intact: only the
        // snapshot's feed_id is corrupted (the row still lives on feed_a,
        // whose feed_url still matches the snapshot). `feed_url` cannot be
        // the rejecting condition here (the joined feed is unchanged); the
        // feed_id pin must fire on its own.
        let mut sources = candidates.clone();
        sources[0].feed_id = feed_c;
        let err = commit(&conn, &sources).unwrap_err();
        assert!(
            matches!(err, AppError::Coded("dedupSourceNotUnread")),
            "recycled feed id passed: {err}"
        );
        assert_eq!(no_digests(&conn), 0);

        // Scenario 2 — replaced feed: restore the feed_id pin, then swap the
        // feed's feed_url (the recycled-feeds.id attack). Only id1's feed
        // drifts; id2 lives on the untouched feed_b, so the feed_url
        // condition must reject on its own.
        conn.execute(
            "UPDATE feeds SET feed_url = 'https://example.com/recycled.xml' WHERE id = ?1",
            params![feed_a],
        )
        .unwrap();
        let err = commit(&conn, &candidates).unwrap_err();
        assert!(
            matches!(err, AppError::Coded("dedupSourceNotUnread")),
            "replaced feed passed: {err}"
        );
        assert_eq!(no_digests(&conn), 0);

        // The untouched second candidate never lost its unread state, and no
        // scenario ever wrote a digest.
        let other_read: i64 = conn
            .query_row(
                "SELECT is_read FROM articles WHERE id = ?1",
                params![id2],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(other_read, 0);
        assert_eq!(no_digests(&conn), 0);
    }

    #[test]
    fn dedup_commit_skips_when_a_source_was_read_mid_synthesis() {
        // The user read one source while the model was synthesising: the whole
        // cluster is skipped, so undo can never trample the user's read state.
        let conn = test_conn();
        let feed = insert_feed(
            &conn,
            "https://example.com/mid.xml",
            None,
            "Mid",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed, "g1", "One", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed, "g2", "Two", "-2 hours", false);
        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::Feed(feed), 72, MAX_CANDIDATES).unwrap();
        assert_eq!(candidates.len(), 2);
        create_dedup_run(&conn, "run-y", "feed", Some(feed), 72, 2).unwrap();
        conn.execute(
            "UPDATE articles SET is_read = 1 WHERE id = ?1",
            params![id1],
        )
        .unwrap();

        let err = commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-y".into(),
                cluster_index: 1,
                query: ArticleQuery::Feed(feed),
                title: "Merged".into(),
                reason: "same".into(),
                published_at: None,
                content_html: "<p>merged</p>".into(),
                summary: None,
                body_text: "merged".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates,
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, AppError::Coded("dedupSourceNotUnread")),
            "commit accepted a cluster with a mid-synthesis read: {err}"
        );
        let digests: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE article_kind = 'ai_merged'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(digests, 0);
        let untouched_read: i64 = conn
            .query_row(
                "SELECT is_read FROM articles WHERE id = ?1",
                params![id2],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(untouched_read, 0);
    }

    #[test]
    fn dedup_stage1_projection_bounds_lead_and_hydrates_only_shortlisted_ids() {
        let conn = test_conn();
        let feed = insert_feed(
            &conn,
            "https://example.com/stage1.xml",
            None,
            "Stage1 Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let huge_html = format!("<article><p>{}</p></article>", "H".repeat(25_000));
        let huge_extracted = format!("<main><p>{}</p></main>", "E".repeat(25_000));
        let huge_summary = "S".repeat(8_000);
        let huge_body_ascii_ws = format!("   \t\r\n   {}", "A".repeat(12_000));
        let huge_body_unicode_ws = format!("\u{00A0}\u{3000} \n{}", "新闻报道🚀".repeat(2_000));
        let huge_body_unshortlisted = "U".repeat(12_000);

        let insert_heavy =
            |guid: &str, title: &str, body_text: &str, offset: &str, is_read: bool| {
                conn.execute(
                    "INSERT INTO articles
                    (feed_id, guid, title, url, published_at, fetched_at,
                     content_html, extracted_html, summary, body_text, image_url, is_read)
                 VALUES (?1, ?2, ?3, ?4, datetime('now', ?5), datetime('now', ?5),
                         ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        feed,
                        guid,
                        title,
                        format!("https://example.com/{guid}"),
                        offset,
                        huge_html,
                        huge_extracted,
                        huge_summary,
                        body_text,
                        format!("https://cdn.example.com/{guid}.jpg"),
                        i64::from(is_read),
                    ],
                )
                .unwrap();
                conn.last_insert_rowid()
            };

        let id1 = insert_heavy("g1", "Shortlisted 1", &huge_body_ascii_ws, "-1 hour", false);
        let id2 = insert_heavy(
            "g2",
            "Shortlisted 2",
            &huge_body_unicode_ws,
            "-2 hours",
            false,
        );
        let id3 = insert_heavy(
            "g3",
            "Unshortlisted",
            &huge_body_unshortlisted,
            "-3 hours",
            false,
        );
        let _read = insert_heavy(
            "g4",
            "Already Read",
            &huge_body_unshortlisted,
            "-1 hour",
            true,
        );
        let _old = insert_heavy(
            "g5",
            "Too Old",
            &huge_body_unshortlisted,
            "-200 hours",
            false,
        );

        let stage1 =
            list_dedup_stage1_candidates(&conn, &ArticleQuery::Feed(feed), 72, 100).unwrap();
        let legacy = list_dedup_candidates(&conn, &ArticleQuery::Feed(feed), 72, 100).unwrap();

        let stage1_ids: Vec<i64> = stage1.iter().map(|c| c.id).collect();
        let legacy_ids: Vec<i64> = legacy.iter().map(|c| c.id).collect();
        assert_eq!(stage1_ids, vec![id1, id2, id3]);
        assert_eq!(stage1_ids, legacy_ids);

        // Every projected lead is bounded by DEDUP_STAGE1_LEAD_PREFIX_CHARS
        // (and far smaller than the 12 KB raw body_text).
        for c in &stage1 {
            assert!(
                c.lead.chars().count() <= DEDUP_STAGE1_LEAD_PREFIX_CHARS,
                "lead exceeded bounded prefix: {} chars",
                c.lead.chars().count()
            );
        }
        assert!(stage1[0].lead.starts_with("AAAA"));
        assert!(stage1[1].lead.trim().starts_with("新闻报道🚀"));

        // Stage 1 allocated payload must be >90% smaller than legacy full rows.
        let stage1_bytes: usize = stage1
            .iter()
            .map(|c| {
                c.guid.len()
                    + c.feed_url.len()
                    + c.feed_title.len()
                    + c.title.len()
                    + c.effective_date.len()
                    + c.lead.len()
            })
            .sum();
        let legacy_bytes: usize = legacy
            .iter()
            .map(|c| {
                c.guid.len()
                    + c.feed_url.len()
                    + c.feed_title.len()
                    + c.title.len()
                    + c.effective_date.len()
                    + c.content_html.as_deref().map_or(0, str::len)
                    + c.extracted_html.as_deref().map_or(0, str::len)
                    + c.summary.as_deref().map_or(0, str::len)
                    + c.body_text.len()
                    + c.image_url.as_deref().map_or(0, str::len)
            })
            .sum();
        assert!(
            stage1_bytes * 10 < legacy_bytes,
            "expected >90% payload reduction: stage1={stage1_bytes}, legacy={legacy_bytes}"
        );

        // Empty shortlist returns empty without error.
        assert!(load_dedup_candidates_by_ids(&conn, &[]).unwrap().is_empty());

        // Shortlisted hydration loads ONLY [id1, id2] (deduplicating repeated IDs)
        // and never loads unshortlisted id3.
        let hydrated = load_dedup_candidates_by_ids(&conn, &[id1, id2, id1]).unwrap();
        assert_eq!(hydrated.len(), 2);
        assert!(hydrated.contains_key(&id1));
        assert!(hydrated.contains_key(&id2));
        assert!(!hydrated.contains_key(&id3));
        assert_eq!(
            hydrated[&id1].content_html.as_deref(),
            Some(huge_html.as_str())
        );
        assert_eq!(
            hydrated[&id1].extracted_html.as_deref(),
            Some(huge_extracted.as_str())
        );
        assert_eq!(hydrated[&id2].body_text, huge_body_unicode_ws);
    }

    #[test]
    fn dedup_stage2_hydration_rejects_read_and_drifted_identities_and_chunks() {
        let conn = test_conn();
        let feed1 = insert_feed(
            &conn,
            "https://example.com/feed-one.xml",
            None,
            "Feed One",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed1, "g1", "A1", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed1, "g2", "A2", "-2 hours", false);
        let id3 = seed_dedup_article(&conn, feed1, "g3", "B1", "-3 hours", false);
        let id4 = seed_dedup_article(&conn, feed1, "g4", "B2", "-4 hours", false);
        let id5 = seed_dedup_article(&conn, feed1, "g5", "C1", "-5 hours", false);
        let id6 = seed_dedup_article(&conn, feed1, "g6", "C2", "-6 hours", false);

        let stage1 = list_dedup_stage1_candidates(&conn, &ArticleQuery::All, 72, 100).unwrap();
        let clusters = vec![
            crate::dedup::ValidatedCluster {
                topic: "Valid".into(),
                reason: "same".into(),
                article_ids: vec![id1, id2],
            },
            crate::dedup::ValidatedCluster {
                topic: "Read mid-run".into(),
                reason: "same".into(),
                article_ids: vec![id3, id4],
            },
            crate::dedup::ValidatedCluster {
                topic: "Guid drifted".into(),
                reason: "same".into(),
                article_ids: vec![id5, id6],
            },
        ];
        let (shortlisted_ids, identities) =
            crate::dedup::collect_shortlisted_identities(stage1, &clusters);
        assert_eq!(shortlisted_ids.len(), 6);

        // Simulate mid-run mutations between Stage 1 and Stage 2 hydration:
        // - id3 marked read
        // - id5 deleted and rowid recycled with a different guid
        conn.execute(
            "UPDATE articles SET is_read = 1 WHERE id = ?1",
            params![id3],
        )
        .unwrap();
        conn.execute("DELETE FROM articles WHERE id = ?1", params![id5])
            .unwrap();
        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, published_at, fetched_at, body_text, is_read)
             VALUES (?1, ?2, 'g5-recycled', 'Recycled', datetime('now', '-1 hour'), datetime('now', '-1 hour'), 'new', 0)",
            params![id5, feed1],
        )
        .unwrap();

        let hydrated = load_dedup_candidates_by_ids(&conn, &shortlisted_ids).unwrap();
        // id3 is filtered out by `is_read = 0`; id5 is still unread so hydrated,
        // but fails the scan-time identity check.
        assert!(!hydrated.contains_key(&id3));
        assert!(hydrated.contains_key(&id5));

        let valid = crate::dedup::resolve_cluster_sources(&clusters[0], &hydrated, &identities);
        assert!(valid.is_some());
        let valid_ids: Vec<i64> = valid.unwrap().iter().map(|r| r.id).collect();
        assert_eq!(valid_ids, vec![id1, id2]);

        assert!(
            crate::dedup::resolve_cluster_sources(&clusters[1], &hydrated, &identities).is_none(),
            "cluster with a read source must be skipped"
        );
        assert!(
            crate::dedup::resolve_cluster_sources(&clusters[2], &hydrated, &identities).is_none(),
            "cluster with a recycled/drifted guid must be skipped"
        );

        // Verify chunking when > ID_CHUNK IDs are passed.
        let mut many_ids: Vec<i64> = (10_000..10_000 + (ID_CHUNK as i64) + 25).collect();
        many_ids.push(id1);
        many_ids.push(id2);
        let chunked = load_dedup_candidates_by_ids(&conn, &many_ids).unwrap();
        assert_eq!(chunked.len(), 2);
        assert!(chunked.contains_key(&id1) && chunked.contains_key(&id2));
    }

    // ── sync state reconciliation (issue #96) ────────────────────────

    #[test]
    fn reconcile_marks_tail_read_and_scopes_to_server_feeds() {
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // Fixture article a1 (guid g1) plus two more in the same server feed —
        // all start unread, as a raw RSS poll would leave them.
        seed(&conn, feed_id, "a2", "Two");
        seed(&conn, feed_id, "a3", "Three");
        // A local-only feed the server doesn't know about.
        let local = insert_feed(
            &conn,
            "https://local.example/feed.xml",
            None,
            "Local",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        seed(&conn, local, "b1", "Local one");

        // Server: only a2 is unread, a3 is starred.
        let unread: std::collections::HashSet<String> =
            ["https://example.com/a2".to_string()].into_iter().collect();
        let starred: std::collections::HashSet<String> =
            ["https://example.com/a3".to_string()].into_iter().collect();

        let changed = reconcile_sync_state(&conn, &[feed_id], &unread, &starred).unwrap();
        assert_eq!(
            changed, 2,
            "a1 -> read and a3 -> read+starred; a2 unchanged"
        );

        let read = |g: &str| -> bool {
            conn.query_row("SELECT is_read FROM articles WHERE guid = ?1", [g], |r| {
                r.get(0)
            })
            .unwrap()
        };
        let is_starred = |g: &str| -> bool {
            conn.query_row(
                "SELECT is_starred FROM articles WHERE guid = ?1",
                [g],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert!(read("g1"), "tail item not in unread set is marked read");
        assert!(!read("a2"), "server-unread item stays unread");
        assert!(read("a3") && is_starred("a3"), "a3 is read and starred");
        assert!(!read("b1"), "local-only feed is out of scope and untouched");
    }

    #[test]
    fn reconcile_skips_pending_local_edits() {
        let (conn, aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT feed_id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        // User marked a1 unread locally; the change hasn't been pushed yet.
        enqueue_sync(&conn, aid, "read", false).unwrap();
        // Server considers a1 read (empty unread set) — but the pending local
        // edit must win, so nothing changes.
        let empty = std::collections::HashSet::new();
        let changed = reconcile_sync_state(&conn, &[feed_id], &empty, &empty).unwrap();
        assert_eq!(changed, 0, "pending article is skipped");
        let read: bool = conn
            .query_row("SELECT is_read FROM articles WHERE id = ?1", [aid], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(!read, "a1 keeps its local (unread) state");
    }

    // ── retention cleanup ────────────────────────────────────────────

    /// Insert a read article with an explicit RFC 3339 `published_at`, the
    /// format `to_rfc3339` produces for every feed-dated article.
    fn insert_read_article_published(conn: &Connection, feed_id: i64, guid: &str, rfc3339: &str) {
        let a = NewArticle {
            guid: guid.into(),
            url: None,
            title: "T".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: Some(rfc3339.into()),
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(conn, feed_id, &a, false, &[]).unwrap();
        conn.execute(
            "UPDATE articles SET is_read = 1 WHERE guid = ?1",
            params![guid],
        )
        .unwrap();
    }

    #[test]
    fn cleanup_compares_rfc3339_published_at_by_real_instant() {
        // `published_at` is stored RFC 3339 (`...T...+00:00`) while the
        // retention cutoff uses SQLite's space-separated form. A raw string
        // `<` mis-orders the two: the `T` byte sorts *after* a space, so for
        // an article whose `published_at` falls on the same calendar day as
        // the cutoff but earlier in the day, the string compare wrongly
        // reports it as newer and it escapes deletion. The fix normalises
        // both sides with `datetime()`.
        //
        // This test pins exactly that same-day boundary: an article dated to
        // the cutoff's own calendar day but earlier in that day — genuinely
        // outside a 30-day window, yet a string compare wrongly keeps it.
        let (conn, fixture) = test_db();
        let feed_id: i64 = conn
            .query_row(
                "SELECT feed_id FROM articles WHERE id = ?1",
                [fixture],
                |r| r.get(0),
            )
            .unwrap();

        // The cutoff is "now" minus 30 days, kept at the current wall-clock
        // time. Date this article to that very same calendar day but at one
        // second past midnight — genuinely older than the cutoff instant,
        // yet on a string `<` the RFC 3339 `T` makes it look newer.
        let now = chrono::Utc::now();
        let cutoff_day = (now - chrono::Duration::days(30)).date_naive();
        let old = cutoff_day.and_hms_opt(0, 0, 1).unwrap().and_utc();
        // Skip the rare case where the test runs within a second of midnight
        // and the article is not actually before the cutoff.
        assert!(old < now - chrono::Duration::days(30));
        insert_read_article_published(&conn, feed_id, "old", &old.to_rfc3339());
        // Comfortably inside the window — must be kept.
        let recent = chrono::Utc::now() - chrono::Duration::days(1);
        insert_read_article_published(&conn, feed_id, "recent", &recent.to_rfc3339());

        let removed = cleanup_old_articles(&conn, 30).unwrap();
        assert_eq!(removed, 1, "exactly the past-cutoff article should go");

        let surviving: Vec<String> = conn
            .prepare("SELECT guid FROM articles WHERE guid IN ('old','recent')")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(surviving, ["recent"], "the old article must be deleted");
    }

    #[test]
    fn cleanup_keeps_starred_and_read_later_articles() {
        let (conn, _fixture) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let old = (chrono::Utc::now() - chrono::Duration::days(90)).to_rfc3339();
        insert_read_article_published(&conn, feed_id, "starred", &old);
        insert_read_article_published(&conn, feed_id, "later", &old);
        conn.execute(
            "UPDATE articles SET is_starred = 1 WHERE guid = 'starred'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE articles SET read_later = 1 WHERE guid = 'later'",
            [],
        )
        .unwrap();

        cleanup_old_articles(&conn, 30).unwrap();
        let kept: i64 = conn
            .query_row(
                "SELECT count(*) FROM articles WHERE guid IN ('starred','later')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 2, "starred / read-later articles are never purged");
    }

    #[test]
    fn cleanup_keeps_highlighted_articles() {
        // A read article the user has highlighted must survive retention: the
        // highlights cascade-delete with the article, so purging it would
        // silently destroy the user's annotations. An unhighlighted read
        // article of the same age is still purged.
        let (conn, _fixture) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let old = (chrono::Utc::now() - chrono::Duration::days(90)).to_rfc3339();
        insert_read_article_published(&conn, feed_id, "annotated", &old);
        insert_read_article_published(&conn, feed_id, "plain", &old);

        let annotated_id: i64 = conn
            .query_row(
                "SELECT id FROM articles WHERE guid = 'annotated'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        insert_highlight(
            &conn,
            &hl(annotated_id, "kept quote", "", "", 0, "yellow", ""),
        )
        .unwrap();

        let removed = cleanup_old_articles(&conn, 30).unwrap();
        assert_eq!(removed, 1, "only the unhighlighted read article is purged");

        let surviving: Vec<String> = conn
            .prepare("SELECT guid FROM articles WHERE guid IN ('annotated','plain')")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(surviving, ["annotated"], "the highlighted article is kept");
        // And its highlights are intact, not cascade-deleted.
        assert_eq!(list_highlights(&conn, annotated_id).unwrap().len(), 1);
    }

    #[test]
    fn cleanup_with_non_positive_days_is_a_no_op() {
        // A retention window of 0 days builds the modifier `'-0 days'`, whose
        // cutoff `datetime('now', '-0 days')` is *now* — left unguarded the
        // DELETE would purge every read article regardless of age. A negative
        // window builds a malformed `'--N days'` modifier. Both must be
        // rejected as no-ops so a bad caller / corrupt setting cannot trigger
        // a mass deletion.
        let (conn, _fixture) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        // A read article published just now — well inside any sane window,
        // yet `datetime('now', '-0 days')` would still sweep it.
        let now = chrono::Utc::now().to_rfc3339();
        insert_read_article_published(&conn, feed_id, "fresh", &now);

        assert_eq!(
            cleanup_old_articles(&conn, 0).unwrap(),
            0,
            "0 days deletes nothing"
        );
        assert_eq!(
            cleanup_old_articles(&conn, -30).unwrap(),
            0,
            "negative days deletes nothing"
        );

        let kept: i64 = conn
            .query_row(
                "SELECT count(*) FROM articles WHERE guid = 'fresh'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 1, "the fresh article survives a non-positive window");
    }

    /// Count `articles` rows carrying a given `(feed_id, guid)` — 0 or 1 given
    /// the `UNIQUE(feed_id, guid)` constraint.
    fn guid_count(conn: &Connection, feed_id: i64, guid: &str) -> i64 {
        conn.query_row(
            "SELECT count(*) FROM articles WHERE feed_id = ?1 AND guid = ?2",
            params![feed_id, guid],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn retention_tombstone_blocks_reingestion_of_purged_article() {
        // The #98 loop: a full-archive feed (Hugo's `index.xml` ships its entire
        // history) keeps every past item in the document, so a read article that
        // retention purges is re-fetched on the very next refresh. Without a
        // tombstone it lands again as fresh *unread*, resurfacing the whole
        // archive the user just cleared — every day the daily cleanup runs. The
        // purge records a tombstone so the re-fetch is dropped.
        let (conn, fixture) = test_db();
        let feed_id: i64 = conn
            .query_row(
                "SELECT feed_id FROM articles WHERE id = ?1",
                [fixture],
                |r| r.get(0),
            )
            .unwrap();

        let old = (chrono::Utc::now() - chrono::Duration::days(90)).to_rfc3339();
        insert_read_article_published(&conn, feed_id, "archived", &old);

        assert_eq!(cleanup_old_articles(&conn, 30).unwrap(), 1);
        assert_eq!(
            guid_count(&conn, feed_id, "archived"),
            0,
            "purged by retention"
        );

        // The next refresh re-fetches the still-in-feed item. dedup is off (the
        // default), so only the tombstone can suppress the re-insertion.
        let refetched = NewArticle {
            guid: "archived".into(),
            url: Some("https://example.com/archived".into()),
            title: "Archived".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: Some(old),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            !upsert_article(&conn, feed_id, &refetched, false, &[]).unwrap(),
            "a retention-purged article must not be re-ingested as new"
        );
        assert_eq!(
            guid_count(&conn, feed_id, "archived"),
            0,
            "the purged article stays gone across refreshes"
        );
    }

    #[test]
    fn tombstone_is_scoped_to_its_feed() {
        // The tombstone key is (feed_id, guid). A different feed carrying the
        // same guid is unaffected — its article ingests normally.
        let (conn, fixture) = test_db();
        let feed_a: i64 = conn
            .query_row(
                "SELECT feed_id FROM articles WHERE id = ?1",
                [fixture],
                |r| r.get(0),
            )
            .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://other.example/feed.xml",
            None,
            "Other",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let old = (chrono::Utc::now() - chrono::Duration::days(90)).to_rfc3339();
        insert_read_article_published(&conn, feed_a, "shared", &old);
        assert_eq!(cleanup_old_articles(&conn, 30).unwrap(), 1);

        let a = NewArticle {
            guid: "shared".into(),
            url: None,
            title: "T".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: Some(old),
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(
            upsert_article(&conn, feed_b, &a, false, &[]).unwrap(),
            "the same guid under a different feed is not tombstoned"
        );
    }

    // ── article-list chronological ordering ──────────────────────────

    #[test]
    fn list_articles_orders_mixed_date_formats_by_real_instant() {
        // The newest-first list sorts on COALESCE(published_at, fetched_at).
        // A feed-dated row carries `published_at` as RFC 3339 (`...T...+00:00`,
        // a `T` separator); a dateless row falls through to `fetched_at`, which
        // SQLite stores space-separated (`... ...`). A raw string `<` compares
        // the two formats byte-for-byte and the `T` (0x54) sorts *after* a
        // space (0x20), so a dated row looks up to a day newer than it is —
        // a list mixing both kinds of rows comes out subtly out of order.
        //
        // This pins that exact mix: a dateless row fetched *later* than a
        // dated row was published. The dateless one must sort first. Under a
        // string compare the dated row wins (the `T`); `datetime()` fixes it.
        let (conn, fixture) = test_db();
        let feed_id: i64 = conn
            .query_row(
                "SELECT feed_id FROM articles WHERE id = ?1",
                [fixture],
                |r| r.get(0),
            )
            .unwrap();
        // Drop the bare fixture article so only the two controlled rows remain.
        conn.execute("DELETE FROM articles WHERE id = ?1", [fixture])
            .unwrap();

        // Same calendar day so the format difference — not the date — decides:
        // the dated row published at 10:00, the dateless row fetched at 12:00.
        // '2024-01-15T10:00:00+00:00' > '2024-01-15 12:00:00' as raw strings
        // (T beats space) but the dateless row is the genuinely newer one.
        insert_read_article_published(&conn, feed_id, "dated", "2024-01-15T10:00:00+00:00");
        let dateless = NewArticle {
            guid: "dateless".into(),
            url: None,
            title: "T".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        upsert_article(&conn, feed_id, &dateless, false, &[]).unwrap();
        conn.execute(
            "UPDATE articles SET fetched_at = '2024-01-15 12:00:00' WHERE guid = 'dateless'",
            [],
        )
        .unwrap();

        // Newest-first: the dateless row (fetched 12:00) precedes the dated
        // row (published 10:00).
        let newest = list_articles_with_triage(
            &conn,
            &ArticleQuery::All,
            false,
            None,
            false,
            50,
            0,
            TriageFilter::All,
        )
        .unwrap();
        let newest_guids: Vec<i64> = newest.iter().map(|a| a.id).collect();
        let dated_id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'dated'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let dateless_id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'dateless'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            newest_guids,
            [dateless_id, dated_id],
            "newest-first: the later-fetched dateless article must come first"
        );

        // Oldest-first is the exact mirror.
        let oldest = list_articles_with_triage(
            &conn,
            &ArticleQuery::All,
            false,
            None,
            true,
            50,
            0,
            TriageFilter::All,
        )
        .unwrap();
        let oldest_guids: Vec<i64> = oldest.iter().map(|a| a.id).collect();
        assert_eq!(
            oldest_guids,
            [dated_id, dateless_id],
            "oldest-first: the earlier-published dated article must come first"
        );
    }

    // ── feed rename vs. refresh ──────────────────────────────────────

    #[test]
    fn manual_rename_survives_a_metadata_refresh() {
        // A user renames a feed; a later refresh pulls the feed document's own
        // `<title>` through `update_feed_meta`. The rename must stick — only
        // the other metadata (site_url, description, favicon) should update.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();

        rename_feed(&conn, feed_id, "My Custom Name").unwrap();

        // Simulate a refresh: the feed document still calls itself "Example Feed".
        update_feed_meta(
            &conn,
            feed_id,
            Some("Example Feed"),
            Some("https://example.com"),
            Some("A description"),
            None,
        )
        .unwrap();

        let (title, site_url): (String, Option<String>) = conn
            .query_row(
                "SELECT title, site_url FROM feeds WHERE id = ?1",
                [feed_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            title, "My Custom Name",
            "a manual rename must not be reverted by a refresh"
        );
        assert_eq!(
            site_url.as_deref(),
            Some("https://example.com"),
            "non-title metadata must still refresh normally"
        );
    }

    #[test]
    fn rename_feed_rejects_an_empty_title() {
        // An empty (or whitespace-only) rename must be refused: a rename sets
        // `custom_title = 1`, so an empty title would blank the feed in the
        // sidebar forever — `update_feed_meta` can no longer restore it. The
        // original title must be left untouched.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let original: String = conn
            .query_row("SELECT title FROM feeds WHERE id = ?1", [feed_id], |r| {
                r.get(0)
            })
            .unwrap();

        for blank in ["", "   ", "\t\n"] {
            let err = rename_feed(&conn, feed_id, blank).unwrap_err();
            assert!(
                err.to_string().contains("emptyFeedTitle"),
                "blank rename {blank:?} should be rejected, got: {err}"
            );
        }

        let (title, custom): (String, bool) = conn
            .query_row(
                "SELECT title, custom_title FROM feeds WHERE id = ?1",
                [feed_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            title, original,
            "a rejected rename must not alter the title"
        );
        assert!(
            !custom,
            "a rejected rename must not set the custom_title flag"
        );
    }

    #[test]
    fn rename_feed_trims_surrounding_whitespace() {
        // A padded name (`"  News  "`) is stored trimmed — the db function is
        // the single trimming chokepoint, so the command no longer trims.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        rename_feed(&conn, feed_id, "  Tech News  ").unwrap();
        let title: String = conn
            .query_row("SELECT title FROM feeds WHERE id = ?1", [feed_id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(title, "Tech News");
    }

    #[test]
    fn refresh_updates_title_when_not_renamed() {
        // A feed the user has never renamed should still pick up the feed
        // document's title on refresh — the guard only protects manual names.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();

        update_feed_meta(&conn, feed_id, Some("Renamed Upstream"), None, None, None).unwrap();

        let title: String = conn
            .query_row("SELECT title FROM feeds WHERE id = ?1", [feed_id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(title, "Renamed Upstream");
    }

    #[test]
    fn refresh_with_empty_title_keeps_existing_name() {
        // `feed-rs` parses `<title></title>` (or a stray empty title) as
        // `Some("")`, and the scheduler's refresh path forwards it straight
        // into `update_feed_meta`. An empty string must be treated like
        // `None` — the feed's good sidebar name must survive, not be wiped
        // blank. The other metadata columns get the same empty-string guard.
        let (conn, _aid) = test_db();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();

        // Seed real metadata first (the feed has never been renamed by hand).
        update_feed_meta(
            &conn,
            feed_id,
            Some("Good Feed Name"),
            Some("https://example.com"),
            Some("A description"),
            Some("https://example.com/favicon.ico"),
        )
        .unwrap();

        // A later refresh serves empty metadata — every field must be ignored.
        update_feed_meta(&conn, feed_id, Some(""), Some(""), Some(""), Some("")).unwrap();

        let (title, site_url, description, favicon): (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT title, site_url, description, favicon_url FROM feeds WHERE id = ?1",
                [feed_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            title, "Good Feed Name",
            "an empty <title> on refresh must not blank the sidebar name"
        );
        assert_eq!(site_url.as_deref(), Some("https://example.com"));
        assert_eq!(description.as_deref(), Some("A description"));
        assert_eq!(favicon.as_deref(), Some("https://example.com/favicon.ico"));
    }

    #[test]
    fn rename_tag_rejects_collision_with_another_tag() {
        let (conn, _aid) = test_db();
        let rust = create_tag(&conn, "Rust").unwrap();
        let go = create_tag(&conn, "Go").unwrap();

        // Renaming "Go" onto an exact match of "Rust" must be rejected with the
        // localisable code rather than the raw UNIQUE-constraint SQLite error.
        let err = rename_tag(&conn, go, "Rust").unwrap_err();
        assert!(
            matches!(err, AppError::Coded("tagNameExists")),
            "expected tagNameExists, got {err:?}"
        );
        // A *case variant* of another tag must be rejected too — otherwise it
        // would create the near-duplicate `create_tag` deliberately collapses.
        let err = rename_tag(&conn, go, "rust").unwrap_err();
        assert!(matches!(err, AppError::Coded("tagNameExists")));

        // The clash check did not corrupt either name.
        let name = |id| {
            conn.query_row("SELECT name FROM tags WHERE id = ?1", [id], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        assert_eq!(name(rust), "Rust");
        assert_eq!(name(go), "Go");
    }

    #[test]
    fn rename_tag_allows_genuine_rename_and_self_case_change() {
        let (conn, _aid) = test_db();
        let id = create_tag(&conn, "draft").unwrap();
        // A free name is accepted.
        rename_tag(&conn, id, "Reading").unwrap();
        // Re-casing the tag's *own* name is allowed (no other tag clashes).
        rename_tag(&conn, id, "READING").unwrap();
        let name: String = conn
            .query_row("SELECT name FROM tags WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "READING");
    }

    // --- folders: same name-uniqueness family as tags. `folders.name` has no
    //     UNIQUE constraint, so create/rename must dedup in code. ---

    #[test]
    fn create_folder_is_idempotent_on_name() {
        let (conn, _aid) = test_db();
        let first = create_folder(&conn, "Tech").unwrap();
        // Re-creating the same name returns the existing id, not a second row.
        assert_eq!(create_folder(&conn, "Tech").unwrap(), first);
        // Case-insensitive: "tech" resolves to the same folder as "Tech".
        assert_eq!(create_folder(&conn, "tech").unwrap(), first);
        assert_eq!(list_folders(&conn).unwrap().len(), 1);
    }

    #[test]
    fn migration_v50_adds_nullable_parent_id_preserving_existing_folders() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 49).unwrap();
        conn.execute(
            "INSERT INTO folders(name, position) VALUES ('Legacy', 1)",
            [],
        )
        .unwrap();

        MIGRATIONS.to_latest(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 50);

        let folders = list_folders(&conn).unwrap();
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].name, "Legacy");
        assert_eq!(folders[0].parent_id, None);
    }

    #[test]
    fn nested_folders_create_move_cycle_guard_and_delete_promotion() {
        let (conn, _aid) = test_db();
        let work = create_folder_with_parent(&conn, "Work", None).unwrap();
        let personal = create_folder_with_parent(&conn, "Personal", None).unwrap();
        // Same name under different parents is allowed.
        let work_news = create_folder_with_parent(&conn, "News", Some(work)).unwrap();
        let personal_news = create_folder_with_parent(&conn, "News", Some(personal)).unwrap();
        assert_ne!(work_news, personal_news);
        // Same name under the same parent is idempotent (case-insensitive).
        assert_eq!(
            create_folder_with_parent(&conn, "news", Some(work)).unwrap(),
            work_news
        );

        // Missing parent is rejected.
        let err = create_folder_with_parent(&conn, "Orphan", Some(999_999)).unwrap_err();
        assert!(matches!(err, AppError::Coded("parentFolderNotFound")));

        let deep = create_folder_with_parent(&conn, "Deep", Some(work_news)).unwrap();

        // Cycle checks on move_folder: self, direct child, deep descendant.
        assert!(matches!(
            move_folder(&conn, work, Some(work)).unwrap_err(),
            AppError::Coded("folderCycle")
        ));
        assert!(matches!(
            move_folder(&conn, work, Some(work_news)).unwrap_err(),
            AppError::Coded("folderCycle")
        ));
        assert!(matches!(
            move_folder(&conn, work, Some(deep)).unwrap_err(),
            AppError::Coded("folderCycle")
        ));
        assert!(matches!(
            move_folder(&conn, work, Some(888_888)).unwrap_err(),
            AppError::Coded("parentFolderNotFound")
        ));

        // Valid move: move `deep` under `personal`, then promote to top-level.
        move_folder(&conn, deep, Some(personal)).unwrap();
        let folders = list_folders(&conn).unwrap();
        assert_eq!(
            folders.iter().find(|f| f.id == deep).unwrap().parent_id,
            Some(personal)
        );
        move_folder(&conn, deep, None).unwrap();
        assert_eq!(
            list_folders(&conn)
                .unwrap()
                .iter()
                .find(|f| f.id == deep)
                .unwrap()
                .parent_id,
            None
        );

        // Re-attach `deep` under `work_news`, attach a feed to `work_news`, then delete `work_news`.
        move_folder(&conn, deep, Some(work_news)).unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://worknews.example/rss",
            None,
            "Work News Feed",
            None,
            SourceType::Rss,
            Some(work_news),
        )
        .unwrap();

        // Deleting `work_news` promotes its direct child `deep` to `work`,
        // while `feed_id` becomes ungrouped (`folder_id = None`).
        delete_folder(&conn, work_news).unwrap();
        let after_mid_delete = list_folders(&conn).unwrap();
        assert!(after_mid_delete.iter().all(|f| f.id != work_news));
        assert_eq!(
            after_mid_delete
                .iter()
                .find(|f| f.id == deep)
                .unwrap()
                .parent_id,
            Some(work)
        );
        assert_eq!(feed_folder_id(&conn, feed_id).unwrap(), None);

        // Deleting top-level `work` promotes `deep` to top-level (`None`).
        delete_folder(&conn, work).unwrap();
        let after_root_delete = list_folders(&conn).unwrap();
        assert_eq!(
            after_root_delete
                .iter()
                .find(|f| f.id == deep)
                .unwrap()
                .parent_id,
            None
        );
    }

    #[test]
    fn nested_folders_enforce_max_depth_and_rename_missing_returns_not_found() {
        let (conn, _aid) = test_db();
        assert!(matches!(
            rename_folder(&conn, 999_999, "Ghost").unwrap_err(),
            AppError::Coded("folderNotFound")
        ));

        let mut parent = None;
        let mut chain = Vec::new();
        for i in 0..MAX_FOLDER_DEPTH {
            let id = create_folder_with_parent(&conn, &format!("D{i}"), parent).unwrap();
            chain.push(id);
            parent = Some(id);
        }
        // Creating depth MAX_FOLDER_DEPTH + 1 is rejected.
        assert!(matches!(
            create_folder_with_parent(&conn, "TooDeep", parent).unwrap_err(),
            AppError::Coded("folderDepthExceeded")
        ));

        // Moving a 2-level subtree under depth MAX_FOLDER_DEPTH - 1 exceeds limit.
        let extra_root = create_folder_with_parent(&conn, "ExtraRoot", None).unwrap();
        let _extra_child =
            create_folder_with_parent(&conn, "ExtraChild", Some(extra_root)).unwrap();
        assert!(matches!(
            move_folder(&conn, extra_root, Some(chain[MAX_FOLDER_DEPTH - 2])).unwrap_err(),
            AppError::Coded("folderDepthExceeded")
        ));
    }

    #[test]
    fn nested_folder_subtree_articles_unread_aggregation_mark_all_read_and_refresh() {
        let (conn, _aid) = test_db();
        let root = create_folder_with_parent(&conn, "Tech", None).unwrap();
        let child = create_folder_with_parent(&conn, "Languages", Some(root)).unwrap();
        let leaf = create_folder_with_parent(&conn, "Rust", Some(child)).unwrap();
        let other = create_folder_with_parent(&conn, "Other", None).unwrap();

        let f_root = insert_feed(
            &conn,
            "https://root.example/rss",
            None,
            "Root Feed",
            None,
            SourceType::Rss,
            Some(root),
        )
        .unwrap();
        let f_child = insert_feed(
            &conn,
            "https://child.example/rss",
            None,
            "Child Feed",
            None,
            SourceType::Rss,
            Some(child),
        )
        .unwrap();
        let f_leaf = insert_feed(
            &conn,
            "https://leaf.example/rss",
            None,
            "Leaf Feed",
            None,
            SourceType::Rss,
            Some(leaf),
        )
        .unwrap();
        let f_other = insert_feed(
            &conn,
            "https://other.example/rss",
            None,
            "Other Feed",
            None,
            SourceType::Rss,
            Some(other),
        )
        .unwrap();

        let mk_article = |feed_id: i64, guid: &str| {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, is_read) VALUES (?1, ?2, ?2, 0)",
                params![feed_id, guid],
            )
            .unwrap();
        };
        mk_article(f_root, "a-root");
        mk_article(f_child, "a-child-1");
        mk_article(f_child, "a-child-2");
        mk_article(f_leaf, "a-leaf");
        mk_article(f_other, "a-other");

        // Unread counts aggregate across descendants without double-counting.
        let folders = list_folders(&conn).unwrap();
        let unread_of = |id: i64| folders.iter().find(|f| f.id == id).unwrap().unread_count;
        assert_eq!(unread_of(leaf), 1);
        assert_eq!(unread_of(child), 3);
        assert_eq!(unread_of(root), 4);
        assert_eq!(unread_of(other), 1);

        // Article queries on parent cover entire subtree.
        let root_articles = list_articles(
            &conn,
            &ArticleQuery::Folder(root),
            false,
            None,
            false,
            50,
            0,
        )
        .unwrap();
        assert_eq!(root_articles.len(), 4);
        let child_articles = list_articles(
            &conn,
            &ArticleQuery::Folder(child),
            false,
            None,
            false,
            50,
            0,
        )
        .unwrap();
        assert_eq!(child_articles.len(), 3);

        // Refresh scope on parent covers entire subtree.
        let refresh_ids: HashSet<i64> = feeds_to_refresh_in_folder(&conn, root)
            .unwrap()
            .into_iter()
            .map(|(id, _, _, _)| id)
            .collect();
        assert_eq!(refresh_ids, HashSet::from([f_root, f_child, f_leaf]));

        // Mark all read on `child` marks `child` + `leaf` (3 articles), leaving `root`'s own 1 unread.
        let marked = mark_all_read_ids(&conn, &ArticleQuery::Folder(child), false).unwrap();
        assert_eq!(marked.len(), 3);
        let folders_after = list_folders(&conn).unwrap();
        let unread_after = |id: i64| {
            folders_after
                .iter()
                .find(|f| f.id == id)
                .unwrap()
                .unread_count
        };
        assert_eq!(unread_after(leaf), 0);
        assert_eq!(unread_after(child), 0);
        assert_eq!(unread_after(root), 1);
        assert_eq!(unread_after(other), 1);
    }

    #[test]
    fn opml_nested_import_and_export_round_trip_with_db() {
        let (conn, _aid) = test_db();
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Engineering">
                <outline text="Backend">
                    <outline text="Rust">
                        <outline text="Rust Blog" xmlUrl="https://blog.rust-lang.org/feed.xml"/>
                    </outline>
                </outline>
            </outline>
            <outline text="Design">
                <outline text="Rust">
                    <outline text="Rust UI" xmlUrl="https://rust-ui.example/feed.xml"/>
                </outline>
            </outline>
            <outline text="Standalone" xmlUrl="https://standalone.example/feed.xml"/>
        </body></opml>"#;

        let imported = crate::opml::parse(xml).unwrap();
        for f in &imported {
            let fid = folder_id_by_path(&conn, &f.folder_path).unwrap();
            insert_feed(
                &conn,
                &f.feed_url,
                None,
                &f.title,
                None,
                SourceType::Rss,
                fid,
            )
            .unwrap();
        }

        // Two distinct "Rust" folders exist under different parents.
        let folders = list_folders(&conn).unwrap();
        let rust_folders: Vec<&Folder> = folders.iter().filter(|f| f.name == "Rust").collect();
        assert_eq!(rust_folders.len(), 2);
        assert_ne!(rust_folders[0].parent_id, rust_folders[1].parent_id);

        // Export back to nested OPML and verify paths round-trip cleanly.
        let export_feeds = feeds_for_nested_export(&conn).unwrap();
        let exported_xml = crate::opml::build_nested(&folders, &export_feeds).unwrap();
        let reparsed = crate::opml::parse(&exported_xml).unwrap();
        let path_of = |url: &str| {
            reparsed
                .iter()
                .find(|f| f.feed_url == url)
                .unwrap()
                .folder_path
                .clone()
        };
        assert_eq!(
            path_of("https://blog.rust-lang.org/feed.xml"),
            vec!["Engineering", "Backend", "Rust"]
        );
        assert_eq!(
            path_of("https://rust-ui.example/feed.xml"),
            vec!["Design", "Rust"]
        );
        assert!(path_of("https://standalone.example/feed.xml").is_empty());
    }

    #[test]
    fn folder_id_by_name_reuses_existing_folder_case_insensitively() {
        // OPML import attaches feeds via `folder_id_by_name`; an imported
        // folder whose name matches an existing one (in any case) must reuse
        // that folder rather than spawn a near-duplicate.
        let (conn, _aid) = test_db();
        let existing = create_folder(&conn, "News").unwrap();
        assert_eq!(folder_id_by_name(&conn, "news").unwrap(), existing);
        assert_eq!(list_folders(&conn).unwrap().len(), 1);
        // A genuinely new name still creates a folder.
        let fresh = folder_id_by_name(&conn, "Science").unwrap();
        assert_ne!(fresh, existing);
        assert_eq!(list_folders(&conn).unwrap().len(), 2);
    }

    #[test]
    fn rename_folder_rejects_collision_with_another_folder() {
        let (conn, _aid) = test_db();
        let tech = create_folder(&conn, "Tech").unwrap();
        let news = create_folder(&conn, "News").unwrap();

        // Renaming "News" onto an exact match of "Tech" is rejected with the
        // localisable code.
        let err = rename_folder(&conn, news, "Tech").unwrap_err();
        assert!(
            matches!(err, AppError::Coded("folderNameExists")),
            "expected folderNameExists, got {err:?}"
        );
        // A case variant of another folder is rejected too.
        let err = rename_folder(&conn, news, "tech").unwrap_err();
        assert!(matches!(err, AppError::Coded("folderNameExists")));

        // Neither name was corrupted by the clash check.
        let name = |id| {
            conn.query_row("SELECT name FROM folders WHERE id = ?1", [id], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        assert_eq!(name(tech), "Tech");
        assert_eq!(name(news), "News");
    }

    #[test]
    fn rename_folder_allows_genuine_rename_and_self_case_change() {
        let (conn, _aid) = test_db();
        let id = create_folder(&conn, "Misc").unwrap();
        // A free name is accepted.
        rename_folder(&conn, id, "Reading").unwrap();
        // Re-casing the folder's *own* name is allowed (no other folder clashes).
        rename_folder(&conn, id, "READING").unwrap();
        let name: String = conn
            .query_row("SELECT name FROM folders WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "READING");
    }

    #[test]
    fn create_folder_trims_whitespace_and_dedups_padded_names() {
        // An OPML-imported folder name carrying surrounding whitespace
        // (`<outline text=" Tech ">`) must resolve to the same folder as a
        // plain "Tech" — without the trim the `COLLATE NOCASE` lookup misses
        // it and a second, visually identical folder is spawned.
        let (conn, _aid) = test_db();
        let tech = create_folder(&conn, "Tech").unwrap();
        assert_eq!(create_folder(&conn, "  Tech  ").unwrap(), tech);
        assert_eq!(create_folder(&conn, "\tTech\n").unwrap(), tech);
        // The first creation also stores the trimmed form, not the padded one.
        let padded = create_folder(&conn, " News ").unwrap();
        let name: String = conn
            .query_row("SELECT name FROM folders WHERE id = ?1", [padded], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "News");
        assert_eq!(list_folders(&conn).unwrap().len(), 2);
    }

    #[test]
    fn rename_folder_rejects_whitespace_padded_collision() {
        // A rename to a whitespace-padded variant of another folder's name
        // must still be rejected — the trim makes the clash check see through
        // the padding instead of letting the near-duplicate slip past.
        let (conn, _aid) = test_db();
        let _tech = create_folder(&conn, "Tech").unwrap();
        let news = create_folder(&conn, "News").unwrap();
        let err = rename_folder(&conn, news, "  Tech  ").unwrap_err();
        assert!(matches!(err, AppError::Coded("folderNameExists")));
    }

    #[test]
    fn create_folder_rejects_an_empty_or_blank_name() {
        // An empty / whitespace-only name must be refused at the DB chokepoint:
        // `import_opml` reaches `create_folder` through `folder_id_by_name`
        // without the `PromptDialog` guard, so a blank label would otherwise
        // insert an unlabelled folder into the sidebar. No row may be created.
        let (conn, _aid) = test_db();
        for blank in ["", "   ", "\t\n"] {
            let err = create_folder(&conn, blank).unwrap_err();
            assert!(
                matches!(err, AppError::Coded("emptyFolderName")),
                "blank name {blank:?} must be rejected"
            );
        }
        assert!(list_folders(&conn).unwrap().is_empty());
    }

    #[test]
    fn rename_folder_rejects_an_empty_or_blank_name() {
        // Renaming a folder to a blank string would leave it unlabelled with
        // no recovery path — rejected the same way `create_folder` is.
        let (conn, _aid) = test_db();
        let tech = create_folder(&conn, "Tech").unwrap();
        for blank in ["", "   ", "\t\n"] {
            let err = rename_folder(&conn, tech, blank).unwrap_err();
            assert!(matches!(err, AppError::Coded("emptyFolderName")));
        }
        // The folder keeps its original name.
        let name: String = conn
            .query_row("SELECT name FROM folders WHERE id = ?1", [tech], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "Tech");
    }
    #[test]
    fn rsshub_route_registry_round_trips() {
        let conn = test_conn();
        assert!(rsshub_routes_list(&conn).unwrap().is_empty());

        rsshub_route_upsert(&conn, "/bilibili/user/video/:id").unwrap();
        rsshub_route_upsert(&conn, "/github/activity/:user").unwrap();
        let rows = rsshub_routes_list(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.enabled));

        // Re-installing keeps the configuration (enabled + env).
        rsshub_route_set_env(
            &conn,
            "/bilibili/user/video/:id",
            r#"{"BILIBILI_COOKIE_1":"x"}"#,
        )
        .unwrap();
        rsshub_route_set_enabled(&conn, "/bilibili/user/video/:id", false).unwrap();
        rsshub_route_upsert(&conn, "/bilibili/user/video/:id").unwrap();
        let row = rsshub_route_get(&conn, "/bilibili/user/video/:id")
            .unwrap()
            .unwrap();
        assert!(!row.enabled, "re-install must not re-enable");
        assert_eq!(row.env_json, r#"{"BILIBILI_COOKIE_1":"x"}"#);

        rsshub_route_delete(&conn, "/github/activity/:user").unwrap();
        assert!(rsshub_route_get(&conn, "/github/activity/:user")
            .unwrap()
            .is_none());
    }

    #[test]
    fn rsshub_enabled_env_merges_enabled_rows_only() {
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/a/one/:id").unwrap();
        rsshub_route_upsert(&conn, "/a/two/:id").unwrap();
        rsshub_route_upsert(&conn, "/a/three/:id").unwrap();
        rsshub_route_set_env(&conn, "/a/one/:id", r#"{"SHARED":"first","ONLY_A":"1"}"#).unwrap();
        rsshub_route_set_env(&conn, "/a/two/:id", r#"{"SHARED":"second","ONLY_B":"2"}"#).unwrap();
        // Disabled routes contribute nothing.
        rsshub_route_set_env(&conn, "/a/three/:id", r#"{"ONLY_C":"3"}"#).unwrap();
        rsshub_route_set_enabled(&conn, "/a/three/:id", false).unwrap();

        let env = rsshub_enabled_env(&conn);
        assert_eq!(env.get("SHARED").map(String::as_str), Some("second"));
        assert_eq!(env.get("ONLY_A").map(String::as_str), Some("1"));
        assert_eq!(env.get("ONLY_B").map(String::as_str), Some("2"));
        assert!(!env.contains_key("ONLY_C"));
        assert_eq!(env.len(), 3);
    }

    #[test]
    fn rsshub_enabled_env_defaults_the_unsafe_domain_opt_in() {
        // An enabled route whose catalog entry requires the unsafe-domain
        // opt-in (the /rsshub/transform/* family) gets the value the engine
        // needs by default — the user enabling the route is the consent, and
        // without it RSSHub refuses every fetch with a bare error page.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/rsshub/transform/html/:url/:routeParams").unwrap();
        let env = rsshub_enabled_env(&conn);
        assert_eq!(
            env.get("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN")
                .map(String::as_str),
            Some("true")
        );
        // A route without that requirement contributes nothing.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/a/plain/:id").unwrap();
        let env = rsshub_enabled_env(&conn);
        assert!(!env.contains_key("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN"));
        // A disabled transform route neither injects the value nor keeps it.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/rsshub/transform/html/:url/:routeParams").unwrap();
        rsshub_route_set_enabled(&conn, "/rsshub/transform/html/:url/:routeParams", false).unwrap();
        let env = rsshub_enabled_env(&conn);
        assert!(!env.contains_key("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN"));
    }

    #[test]
    fn rsshub_enabled_env_user_config_beats_the_unsafe_domain_default() {
        // An explicit user value — including a deliberate `false` — wins over
        // the default injection.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/rsshub/transform/html/:url/:routeParams").unwrap();
        rsshub_route_set_env(
            &conn,
            "/rsshub/transform/html/:url/:routeParams",
            r#"{"ALLOW_USER_SUPPLY_UNSAFE_DOMAIN":"false"}"#,
        )
        .unwrap();
        let env = rsshub_enabled_env(&conn);
        assert_eq!(
            env.get("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN")
                .map(String::as_str),
            Some("false")
        );
    }

    #[test]
    fn rsshub_enabled_env_skips_malformed_rows() {
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/a/broken/:id").unwrap();
        rsshub_route_upsert(&conn, "/a/good/:id").unwrap();
        rsshub_route_set_env(&conn, "/a/broken/:id", "not json").unwrap();
        rsshub_route_set_env(&conn, "/a/good/:id", r#"{"OK":"yes"}"#).unwrap();
        let env = rsshub_enabled_env(&conn);
        assert_eq!(env.get("OK").map(String::as_str), Some("yes"));
        assert_eq!(env.len(), 1);
    }

    #[test]
    fn rsshub_enabled_env_drops_entries_exec_cannot_carry() {
        // The command layer validates on save; a stale, older or hand-edited
        // row must not wedge the engine spawn with an unexplainable OS error.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/a/hostile/:id").unwrap();
        rsshub_route_set_env(
            &conn,
            "/a/hostile/:id",
            r#"{"GOOD":"1","BAD\u0000KEY":"2","EQ=KEY":"3","NUL_VAL":"a\u0000b"}"#,
        )
        .unwrap();
        let env = rsshub_enabled_env(&conn);
        assert_eq!(env.get("GOOD").map(String::as_str), Some("1"));
        assert_eq!(env.len(), 1);
    }

    #[test]
    fn rsshub_enabled_env_drops_over_long_entries_from_old_rows() {
        // Rows written before the save path grew its length limits may carry
        // entries past the execve E2BIG threshold — filtered at merge time so
        // one bad value cannot stall every RSSHub subscription.
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/a/legacy/:id").unwrap();
        let long_key = "K".repeat(rsshub::MAX_ENV_KEY_BYTES + 1);
        let long_value = "v".repeat(rsshub::MAX_ENV_VALUE_BYTES + 1);
        let json = format!(r#"{{"GOOD":"1","{long_key}":"2","LONG_VAL":"{long_value}"}}"#);
        rsshub_route_set_env(&conn, "/a/legacy/:id", &json).unwrap();
        let env = rsshub_enabled_env(&conn);
        assert_eq!(env.get("GOOD").map(String::as_str), Some("1"));
        assert_eq!(env.len(), 1);
    }

    #[test]
    fn rsshub_enabled_env_drops_dangerous_system_keys_from_legacy_rows() {
        let conn = test_conn();
        rsshub_route_upsert(&conn, "/rsshub/transform/html/:url/:routeParams").unwrap();
        rsshub_route_set_env(
            &conn,
            "/rsshub/transform/html/:url/:routeParams",
            r#"{
                "GOOD_TOKEN":"secret",
                "LD_PRELOAD":"/tmp/evil.so",
                "DYLD_INSERT_LIBRARIES":"/tmp/evil.dylib",
                "NODE_OPTIONS":"--require /tmp/evil.js",
                "NODE_TLS_REJECT_UNAUTHORIZED":"0",
                "PATH":"/tmp/evil-bin",
                "path":"/tmp/evil-bin-lower",
                "http_proxy":"http://127.0.0.1:9999",
                "ld_preload":"/tmp/evil-lower.so"
            }"#,
        )
        .unwrap();

        let env = rsshub_enabled_env(&conn);
        assert_eq!(env.get("GOOD_TOKEN").map(String::as_str), Some("secret"));
        assert_eq!(
            env.get("ALLOW_USER_SUPPLY_UNSAFE_DOMAIN")
                .map(String::as_str),
            Some("true")
        );
        for blocked in [
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "NODE_OPTIONS",
            "NODE_TLS_REJECT_UNAUTHORIZED",
            "PATH",
            "path",
            "http_proxy",
            "ld_preload",
        ] {
            assert!(
                !env.contains_key(blocked),
                "expected legacy dangerous key `{blocked}` to be filtered out"
            );
        }
        assert_eq!(env.len(), 2);
    }

    #[test]
    fn rsshub_feed_queries_track_the_dedicated_source_type() {
        let conn = test_conn();
        let rss = insert_feed(
            &conn,
            "https://example.com/rss",
            None,
            "rss",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let hub = insert_feed(
            &conn,
            "rsshub:///github/activity/DIYgod",
            None,
            "hub",
            None,
            SourceType::Rsshub,
            None,
        )
        .unwrap();
        let nl = insert_feed(
            &conn,
            "imap://box",
            None,
            "nl",
            None,
            SourceType::Newsletter,
            None,
        )
        .unwrap();
        let x = insert_feed(
            &conn,
            "https://x.com/jack",
            None,
            "x",
            None,
            SourceType::X,
            None,
        )
        .unwrap();

        // The plain-HTTP set excludes newsletters, parser and rsshub sources.
        let http: Vec<i64> = feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(id, _, _, _)| id)
            .collect();
        assert_eq!(http, vec![rss]);

        // The engine leg sees exactly the rsshub feeds, with revalidators.
        let hub_feeds = rsshub_feeds_to_refresh(&conn).unwrap();
        assert_eq!(hub_feeds.len(), 1);
        assert_eq!(hub_feeds[0].0, hub);
        assert_eq!(hub_feeds[0].1, "rsshub:///github/activity/DIYgod");
        assert!(hub_feeds[0].2.is_none());

        // Per-feed and per-folder scoping.
        assert_eq!(rsshub_feeds_for_feed(&conn, rss).unwrap().len(), 0);
        assert_eq!(rsshub_feeds_for_feed(&conn, hub).unwrap().len(), 1);
        // OPML export and sync never leak rsshub:// URLs.
        let export = feeds_for_export(&conn).unwrap();
        assert!(export
            .iter()
            .all(|(_, url, _)| !url.starts_with("rsshub://")));
        assert_eq!(export.len(), 1, "only the plain rss feed exports");
        let sync = feed_urls_for_sync(&conn).unwrap();
        assert!(sync.iter().all(|u| !u.starts_with("rsshub://")));

        let _ = (nl, x);
    }

    #[test]
    fn v27_adds_the_usage_ledger_and_records_round_trip() {
        let mut conn = Connection::open_in_memory().unwrap();
        MIGRATIONS.to_version(&mut conn, 26).unwrap();
        let has_table = |c: &Connection| -> bool {
            c.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='ai_usage_logs'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
                > 0
        };
        assert!(!has_table(&conn), "v26 must not have the usage ledger");

        MIGRATIONS.to_version(&mut conn, 27).unwrap();
        assert!(has_table(&conn), "v27 creates ai_usage_logs");

        // A local call (free) and a cloud call (billed) in the same month.
        record_ai_usage(
            &conn,
            &NewAiUsageLog {
                task_kind: "summary",
                tier: "fast",
                provider: "ollama",
                model: "qwen2.5:7b",
                is_local: true,
                input_tokens: 1000,
                output_tokens: 200,
                estimated_usd: 0.0,
                is_estimated: true,
                latency_ms: 42,
                status: "ok",
            },
        )
        .unwrap();
        record_ai_usage(
            &conn,
            &NewAiUsageLog {
                task_kind: "briefing",
                tier: "strong",
                provider: "anthropic",
                model: "claude-sonnet-4-20250514",
                is_local: false,
                input_tokens: 2000,
                output_tokens: 500,
                estimated_usd: 0.0135,
                is_estimated: false,
                latency_ms: 900,
                status: "ok",
            },
        )
        .unwrap();

        // Pin both rows to the current month's start so a run at a UTC month
        // boundary cannot split them across two windows.
        conn.execute(
            "UPDATE ai_usage_logs SET created_at = datetime('now', 'start of month')",
            [],
        )
        .unwrap();
        assert!((current_month_cloud_usd(&conn).unwrap() - 0.0135).abs() < 1e-9);

        let summary = get_ai_usage_summary(&conn, 0).unwrap();
        assert_eq!(summary.total_requests, 2);
        assert_eq!(summary.local_requests, 1);
        assert_eq!(summary.total_input_tokens, 3000);
        assert_eq!(summary.total_output_tokens, 700);
        assert!((summary.cloud_estimated_usd - 0.0135).abs() < 1e-9);
        assert_eq!(summary.by_task.len(), 2);
        let briefing = summary
            .by_task
            .iter()
            .find(|t| t.task_kind == "briefing")
            .unwrap();
        assert_eq!(briefing.request_count, 1);
        assert_eq!(briefing.local_count, 0);
        assert!((briefing.estimated_usd - 0.0135).abs() < 1e-9);

        assert_eq!(clear_ai_usage_logs(&conn).unwrap(), 2);
        assert_eq!(get_ai_usage_summary(&conn, 0).unwrap().total_requests, 0);
        // Clearing history must not reset the month's cloud budget.
        assert!((current_month_cloud_usd(&conn).unwrap() - 0.0135).abs() < 1e-9);
    }

    #[test]
    fn clear_ai_usage_logs_is_atomic_across_the_carry_write_and_delete() {
        let conn = open(Path::new(":memory:")).unwrap();
        record_ai_usage(
            &conn,
            &NewAiUsageLog {
                task_kind: "chat",
                tier: "strong",
                provider: "openai",
                model: "gpt-4o-mini",
                is_local: false,
                input_tokens: 10,
                output_tokens: 10,
                estimated_usd: 5.0,
                is_estimated: false,
                latency_ms: 1,
                status: "ok",
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE ai_usage_logs SET created_at = datetime('now', 'start of month')",
            [],
        )
        .unwrap();
        // A successful clear leaves only the carry: the ledger is empty and the
        // month's spend is unchanged (counted once, not twice).
        assert_eq!(clear_ai_usage_logs(&conn).unwrap(), 1);
        let usage_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ai_usage_logs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(usage_count, 0);
        assert!((current_month_cloud_usd(&conn).unwrap() - 5.0).abs() < 1e-9);

        // If the DELETE cannot proceed, the carry write must roll back with it:
        // the ledger stays and no carry is recorded, so spend is not doubled
        // and a retry cannot add the same $5 twice.
        record_ai_usage(
            &conn,
            &NewAiUsageLog {
                task_kind: "chat",
                tier: "strong",
                provider: "openai",
                model: "gpt-4o-mini",
                is_local: false,
                input_tokens: 10,
                output_tokens: 10,
                estimated_usd: 5.0,
                is_estimated: false,
                latency_ms: 1,
                status: "ok",
            },
        )
        .unwrap();
        conn.execute_batch(
            "UPDATE ai_usage_logs SET created_at = datetime('now', 'start of month');
             CREATE TRIGGER fail_usage_delete BEFORE DELETE ON ai_usage_logs
             BEGIN SELECT RAISE(ABORT, 'delete blocked'); END;",
        )
        .unwrap();
        let prior_carry: f64 = setting_parsed(&conn, "ai_budget_cleared_usd", 0.0);
        let prior_month = get_setting(&conn, "ai_budget_cleared_month")
            .unwrap()
            .unwrap_or_default();
        assert!(clear_ai_usage_logs(&conn).is_err());
        let usage_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ai_usage_logs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(usage_count, 1);
        assert_eq!(
            get_setting(&conn, "ai_budget_cleared_month")
                .unwrap()
                .unwrap_or_default(),
            prior_month
        );
        assert!(
            (setting_parsed::<f64>(&conn, "ai_budget_cleared_usd", 0.0) - prior_carry).abs() < 1e-9
        );
        assert!((current_month_cloud_usd(&conn).unwrap() - 10.0).abs() < 1e-9);
    }

    #[test]
    fn csv_export_guards_spreadsheet_formulas_without_corrupting_names() {
        let conn = open(Path::new(":memory:")).unwrap();
        // Every character that makes a spreadsheet evaluate a cell, plus a
        // legitimate model name that merely contains a hyphen.
        let models = ["=1+1", "+1", "-1", "@x", "\tTAB", "\rCR", "gpt-4o-mini"];
        for model in models {
            record_ai_usage(
                &conn,
                &NewAiUsageLog {
                    task_kind: "chat",
                    tier: "strong",
                    provider: "openai",
                    model,
                    is_local: false,
                    input_tokens: 1,
                    output_tokens: 1,
                    estimated_usd: 0.0,
                    is_estimated: false,
                    latency_ms: 1,
                    status: "ok",
                },
            )
            .unwrap();
        }
        let csv = export_ai_usage_csv(&conn, 0).unwrap();
        for guarded in ["'=1+1", "'+1", "'-1", "'@x", "'\tTAB", "'\rCR"] {
            assert!(
                csv.contains(&format!("\"{guarded}\"")),
                "formula cell {guarded:?} must be prefixed"
            );
        }
        // A real name must pass through unchanged — no false apostrophe.
        assert!(csv.contains("\"gpt-4o-mini\""));
        assert!(!csv.contains("\"'gpt-4o-mini\""));
    }

    #[test]
    fn migration_v27_to_v28_backfills_trigram_and_creates_embeddings() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        MIGRATIONS.to_version(&mut conn, 27).unwrap();

        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        // v27 wrote the effective body (feed summary or extracted full text)
        // into the Porter index only; `body_text` kept the feed summary.
        for (title, body, fts_body) in [
            (
                "端侧推理实践",
                "手机上的模型部署",
                "手机上的模型部署 量子计算",
            ),
            ("Redis queues", "production", "production"),
        ] {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text, content_html)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![feed_id, title, title, body, format!("<p>{body}</p>")],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO articles_fts(rowid, title, body) VALUES (?1, ?2, ?3)",
                params![id, title, fts_body],
            )
            .unwrap();
        }

        MIGRATIONS.to_latest(&mut conn).unwrap();
        register_functions(&conn).unwrap();
        let backfilled: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles_fts_trigram", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(backfilled, 2);
        // The trigram index must carry the effective (extracted) body, not the
        // stale feed summary — "量子计算" exists only in the Porter body.
        let extracted: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts_trigram WHERE articles_fts_trigram MATCH '\"量子计算\"'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(extracted, 1);

        // The v28 delete trigger must clear both FTS tables and the vector row.
        let id: i64 = conn
            .query_row("SELECT id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let (title, feed_title, effective_body): (String, String, String) = conn
            .query_row(
                "SELECT a.title, f.title, COALESCE(fts.body, a.body_text, '')
                 FROM articles a JOIN feeds f ON f.id = a.feed_id
                 LEFT JOIN articles_fts fts ON fts.rowid = a.id WHERE a.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let hash =
            crate::embeddings::content_hash_for_embedding(&title, &feed_title, &effective_body);
        upsert_article_embedding(&conn, id, "m", 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0]).unwrap();
        let seeded: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM article_embeddings WHERE article_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(seeded, 1);
        conn.execute("DELETE FROM articles WHERE id = ?1", params![id])
            .unwrap();
        let fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE rowid = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        let trigram: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts_trigram WHERE rowid = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        let vectors: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM article_embeddings WHERE article_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!((fts, trigram, vectors), (0, 0, 0));
    }

    #[test]
    fn content_hash_detects_fulltext_extraction_update() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text, content_html)
             VALUES (?1, 'g', 'Title', 'short body', '<p>short body</p>')",
            params![feed_id],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        sync_article_fts(&conn, id, "Title", "short body").unwrap();

        let model = "test-model";
        assert_eq!(
            list_articles_needing_embedding(&conn, model, 0, 10)
                .unwrap()
                .len(),
            1
        );
        let hash = crate::embeddings::content_hash_for_embedding("Title", "Feed", "short body");
        upsert_article_embedding(&conn, id, model, 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0]).unwrap();
        assert!(list_articles_needing_embedding(&conn, model, 0, 10)
            .unwrap()
            .is_empty());

        // Full-text extraction rewrites the effective body (Porter index only,
        // leaving `body_text` alone) → the article must be re-embedded, and the
        // pending row must hand the model the extracted text.
        set_extracted_html(&conn, id, "<p>a much longer extracted body</p>", None).unwrap();
        let pending = list_articles_needing_embedding(&conn, model, 0, 10).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, id);
        assert_eq!(pending[0].3, "a much longer extracted body");
    }

    #[test]
    fn stale_vector_outside_the_scope_window_is_still_requeued() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://e.com/f', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text, fetched_at)
             VALUES (?1, 'old', 'Title', 'body', datetime('now', '-200 days'))",
            params![feed_id],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        let model = "m";
        let hash = crate::embeddings::content_hash_for_embedding("Title", "Feed", "body");
        upsert_article_embedding(&conn, id, model, 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0]).unwrap();
        // Indexed and far outside the 30-day scope: nothing to do.
        assert!(list_articles_needing_embedding(&conn, model, 30, 10)
            .unwrap()
            .is_empty());

        // A feed rename changes the passage input of an already-indexed article.
        // That row must be re-embedded even though it is outside the scope, or
        // its vector silently drops out of semantic search for good.
        conn.execute(
            "UPDATE feeds SET title = 'Renamed' WHERE id = ?1",
            params![feed_id],
        )
        .unwrap();
        let pending = list_articles_needing_embedding(&conn, model, 30, 10).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, id);
    }

    #[test]
    fn candidate_scoped_embedding_load_returns_only_requested_articles() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://e.com/f', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let model = "m";
        let mut ids = Vec::new();
        for (guid, title) in [("a", "First"), ("b", "Second")] {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text) VALUES (?1, ?2, ?3, 'body')",
                params![feed_id, guid, title],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            let hash = crate::embeddings::content_hash_for_embedding(title, "Feed", "body");
            upsert_article_embedding(&conn, id, model, 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0])
                .unwrap();
            ids.push(id);
        }
        let got = load_embeddings_for_articles(&conn, model, &ids[..1]).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, ids[0]);
        assert!(load_embeddings_for_articles(&conn, model, &[])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn embedding_counts_respect_the_scope_window() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        for (guid, fetched_at) in [
            ("old", "datetime('now', '-200 days')"),
            ("new", "datetime('now')"),
        ] {
            conn.execute(
                &format!(
                    "INSERT INTO articles(feed_id, guid, title, body_text, fetched_at)
                     VALUES (?1, ?2, 'T', 'body', {fetched_at})"
                ),
                params![feed_id, guid],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            sync_article_fts(&conn, id, "T", "body").unwrap();
            let hash = crate::embeddings::content_hash_for_embedding("T", "Feed", "body");
            upsert_article_embedding(&conn, id, "m", 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0])
                .unwrap();
        }
        // The old vector is outside the 90-day window, so it must not inflate
        // the "indexed" count past "eligible".
        assert_eq!(embedding_counts(&conn, "m", 90).unwrap(), (1, 1));
        assert_eq!(embedding_counts(&conn, "m", 0).unwrap(), (2, 2));

        // A vector computed from the previous body is stale once extraction
        // rewrites it: it must stop counting as indexed until recomputed.
        let new_id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'new'", [], |r| {
                r.get(0)
            })
            .unwrap();
        set_extracted_html(&conn, new_id, "<p>extracted body</p>", None).unwrap();
        assert_eq!(embedding_counts(&conn, "m", 90).unwrap(), (0, 1));
        let hash = crate::embeddings::content_hash_for_embedding("T", "Feed", "extracted body");
        upsert_article_embedding(&conn, new_id, "m", 2, &hash, &[0, 0, 128, 63, 0, 0, 0, 0])
            .unwrap();
        assert_eq!(embedding_counts(&conn, "m", 90).unwrap(), (1, 1));
    }

    #[test]
    fn exact_title_ids_trim_tabs_and_case() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text)
             VALUES (?1, 'g', char(9) || 'CAFÉ', 'body')",
            params![feed_id],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        sync_article_fts(&conn, id, "\tCAFÉ", "body").unwrap();
        // Stored title has a leading tab; the query has surrounding spaces. Both
        // sides must normalise the same whitespace set (a plain SQL `trim()`
        // only removes spaces and would miss this row).
        assert_eq!(
            exact_title_article_ids(&conn, "  café  ").unwrap(),
            std::collections::HashSet::from([id])
        );
    }

    #[test]
    fn exact_title_article_ids_uses_fts5_and_matches_baseline() {
        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();

        let insert = |guid: &str, title: &str| -> i64 {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text)
                 VALUES (?1, ?2, ?3, 'body')",
                params![feed_id, guid, title],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            sync_article_fts(&conn, id, title, "body").unwrap();
            id
        };

        let ai_agents = insert("g1", "AI agents");
        let _ai_agents_longer = insert("g2", "AI agents in production");
        let go = insert("g3", "Go");
        let cafe = insert("g4", "\tCAFÉ\n");
        let ops = insert("g5", "AND OR NOT");
        let punct = insert("g6", "---");
        let short_cjk = insert("g7", "芯片");
        let long_cjk = insert("g8", "端侧推理");
        let mixed_spaced = insert("g9", "芯片 AI 的未来");
        let mixed_unspaced = insert("g10", "芯片AI的未来");
        let mixed_accent = insert("g11", "端侧CAFÉ");

        let explain = |query: &str| -> Vec<String> {
            let plan = build_exact_title_query_plan(&conn, query).expect("expected plan");
            let explain_sql = format!("EXPLAIN QUERY PLAN {}", plan.sql);
            let mut stmt = conn.prepare(&explain_sql).unwrap();
            stmt.query_map(params_from_iter(plan.params), |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };

        let assert_fts_plan = |query: &str| {
            let lines = explain(query);
            assert!(
                lines.iter().any(|l| l.contains("VIRTUAL TABLE INDEX 0:M")),
                "expected FTS5 MATCH index for `{query}`, got: {lines:?}"
            );
            assert!(
                !lines.iter().any(|l| l.contains("SCAN articles")),
                "unexpected SCAN articles for `{query}`, got: {lines:?}"
            );
            assert!(
                !lines
                    .iter()
                    .any(|l| l.ends_with("SCAN fts VIRTUAL TABLE INDEX 0:")),
                "unexpected full FTS scan for `{query}`, got: {lines:?}"
            );
        };

        for (query, expected) in [
            ("AI agents", ai_agents),
            ("  ai agents  ", ai_agents),
            ("Go", go),
            ("  café  ", cafe),
            ("and or not", ops),
            ("端侧推理", long_cjk),
            ("芯片 AI 的未来", mixed_spaced),
            ("芯片AI的未来", mixed_unspaced),
            ("端侧café", mixed_accent),
        ] {
            assert_fts_plan(query);
            assert_eq!(
                exact_title_article_ids(&conn, query).unwrap(),
                std::collections::HashSet::from([expected]),
                "exact title mismatch for `{query}`"
            );
        }

        // Non-indexable titles (punctuation-only and 1-2 char CJK) still match via fallback.
        assert_eq!(
            exact_title_article_ids(&conn, "---").unwrap(),
            std::collections::HashSet::from([punct])
        );
        assert_eq!(
            exact_title_article_ids(&conn, "芯片").unwrap(),
            std::collections::HashSet::from([short_cjk])
        );

        // Pre-v28 database compatibility: drop trigram table and verify everything still works.
        conn.execute("DROP TABLE articles_fts_trigram", []).unwrap();
        assert_fts_plan("AI agents");
        assert_fts_plan("芯片 AI 的未来");
        assert_eq!(
            exact_title_article_ids(&conn, "AI agents").unwrap(),
            std::collections::HashSet::from([ai_agents])
        );
        assert_eq!(
            exact_title_article_ids(&conn, "端侧推理").unwrap(),
            std::collections::HashSet::from([long_cjk])
        );
        assert_eq!(
            exact_title_article_ids(&conn, "芯片AI的未来").unwrap(),
            std::collections::HashSet::from([mixed_unspaced])
        );
    }

    #[test]
    fn cleanup_old_articles_keeps_a_pinned_milestone_parent() {
        let (conn, pinned_id) = test_db();
        conn.execute(
            "UPDATE articles SET is_read = 1, published_at = datetime('now','-400 days') WHERE id = ?1",
            params![pinned_id],
        )
        .unwrap();
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Keep me",
                description: "",
                color: "clay",
                seed_tags: &no_tags,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        upsert_topic_milestone(&conn, topic_id, pinned_id, "keep").unwrap();

        // A plain read+old article is still purged; the pinned one survives.
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id,guid,title,body_text,is_read,published_at)
             VALUES(?1,'plain','Plain','body',1,datetime('now','-400 days'))",
            params![feed_id],
        )
        .unwrap();
        assert_eq!(cleanup_old_articles(&conn, 30).unwrap(), 1);
        let kept: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE id = ?1",
                params![pinned_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 1, "a user-pinned milestone must survive retention");
    }

    #[test]
    fn topic_scoped_triage_candidates_include_untriaged_articles() {
        let (conn, article_id) = test_db();
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Empty lane",
                description: "",
                color: "clay",
                seed_tags: &no_tags,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        // The topic has no match rows yet — the triage run must still see the
        // untriaged article, or it could never produce a first match.
        let rows = pending_triage_articles(&conn, &ArticleQuery::Topic(topic_id), false, false, 10)
            .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![article_id]
        );

        // Scoped like the matcher: it only ever places standard articles
        // inside the rematch window, so those are the only candidates worth a
        // model call.
        conn.execute(
            "INSERT INTO articles(feed_id,guid,title,body_text,article_kind,published_at)
             SELECT feed_id, 'merged', 'Merged', 'body', 'ai_merged',
                    strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
             FROM articles WHERE id = ?1",
            params![article_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(feed_id,guid,title,body_text,article_kind,published_at)
             SELECT feed_id, 'old', 'Old', 'body', 'standard',
                    strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?2)
             FROM articles WHERE id = ?1",
            params![
                article_id,
                format!("-{} days", crate::topics::REMATCH_WINDOW_DAYS + 1)
            ],
        )
        .unwrap();
        let rows = pending_triage_articles(&conn, &ArticleQuery::Topic(topic_id), false, false, 10)
            .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![article_id]
        );
    }

    #[test]
    fn topic_milestones_are_indexed_by_article() {
        let conn = test_conn();
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name = 'idx_topic_milestones_article'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 1);
    }

    #[test]
    fn replace_topic_matches_never_leaves_a_transaction_open() {
        let (conn, article_id) = test_db();
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Lane",
                description: "",
                color: "clay",
                seed_tags: &no_tags,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        let count = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1",
                params![topic_id],
                |r| r.get(0),
            )
            .unwrap()
        };

        // No enclosing transaction: RELEASE is the commit and the connection
        // must be left idle afterwards.
        replace_topic_matches(&conn, topic_id, &[(article_id, 0.9, "vector", None)]).unwrap();
        assert!(conn.is_autocommit());
        assert_eq!(count(&conn), 1);

        // A row that fails mid-way (unknown article, FK enforced) must roll
        // back to the savepoint, not leave a write transaction holding locks,
        // and must keep the rows written by the previous call.
        let bad = replace_topic_matches(
            &conn,
            topic_id,
            &[(article_id, 0.5, "tag", None), (999_999, 0.4, "tag", None)],
        );
        assert!(bad.is_err());
        assert!(conn.is_autocommit());
        assert_eq!(count(&conn), 1);
        let score: f64 = conn
            .query_row(
                "SELECT match_score FROM topic_articles WHERE topic_id = ?1",
                params![topic_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(score, 0.9);

        // Inside an outer transaction the savepoint only unwinds itself; the
        // outer transaction keeps the commit decision.
        conn.execute_batch("BEGIN").unwrap();
        replace_topic_matches(&conn, topic_id, &[(article_id, 0.8, "both", None)]).unwrap();
        assert!(!conn.is_autocommit());
        assert_eq!(count(&conn), 1);
        let failed = replace_topic_matches(&conn, topic_id, &[(999_999, 0.4, "tag", None)]);
        assert!(failed.is_err());
        assert!(
            !conn.is_autocommit(),
            "outer transaction must survive a failed savepoint"
        );
        conn.execute_batch("ROLLBACK").unwrap();
        assert!(conn.is_autocommit());
        assert_eq!(count(&conn), 1);
    }

    #[test]
    fn ingest_places_an_untriaged_article_in_a_title_matched_topic() {
        let (conn, _) = test_db();
        let seed: Vec<String> = vec!["article".into()];
        let no_tags: Vec<String> = Vec::new();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Articles",
                description: "",
                color: "clay",
                seed_tags: &seed,
                muted_tags: &no_tags,
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        let feed_id: i64 = conn
            .query_row("SELECT id FROM feeds", [], |r| r.get(0))
            .unwrap();
        let a = NewArticle {
            guid: "g2".into(),
            url: Some("https://example.com/a2".into()),
            title: "Another article about agents".into(),
            author: None,
            summary: None,
            content_html: Some("<p>body</p>".into()),
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &a, false, &[]).unwrap());
        let id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'g2'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1 AND article_id = ?2",
                params![topic_id, id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);
    }

    #[test]
    fn embedding_lookup_requires_the_current_content_hash() {
        let (conn, id) = test_db();
        conn.execute(
            "INSERT INTO article_embeddings(article_id,model_id,dim,content_hash,vector,is_stale)
             VALUES(?1,'m',1,'stale',X'00000000',1)",
            params![id],
        )
        .unwrap();
        // The stored vector belongs to an older body: it must not be scored.
        assert!(article_embedding_for_model(&conn, id, "m")
            .unwrap()
            .is_none());
        let (title, feed_title, body): (String, String, String) = conn
            .query_row(
                "SELECT a.title, f.title, COALESCE(fts.body, a.body_text, '')
                 FROM articles a
                 JOIN feeds f ON f.id = a.feed_id
                 LEFT JOIN articles_fts fts ON fts.rowid = a.id
                 WHERE a.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let hash = crate::embeddings::content_hash_for_embedding(&title, &feed_title, &body);
        conn.execute(
            "UPDATE article_embeddings SET content_hash = ?2 WHERE article_id = ?1",
            params![id, hash],
        )
        .unwrap();
        assert!(article_embedding_for_model(&conn, id, "m")
            .unwrap()
            .is_some());
    }

    #[test]
    fn list_articles_needing_embedding_query_plan_uses_partial_stale_index() {
        let conn = open(Path::new(":memory:")).unwrap();
        let sql = format!("EXPLAIN QUERY PLAN {LIST_ARTICLES_NEEDING_EMBEDDING_SQL}");
        let mut stmt = conn.prepare(&sql).unwrap();
        let plan: Vec<String> = stmt
            .query_map(params!["m", 30i64, "-30 days", 16i64], |r| {
                r.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let joined = plan.join("\n");
        assert!(
            joined.contains("idx_article_embeddings_stale"),
            "stale branch must use partial index idx_article_embeddings_stale:\n{joined}"
        );
        assert!(
            joined.contains("idx_articles_fetched_at"),
            "missing branch must use idx_articles_fetched_at:\n{joined}"
        );
        assert!(
            !plan
                .iter()
                .any(|line| line.contains("SCAN") && line.contains("articles_fts")),
            "query plan must never SCAN articles_fts:\n{joined}"
        );
    }

    #[test]
    fn idle_queries_invoke_zero_content_hashes_on_1000_articles() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let model = "m";
        let blob = crate::embeddings::encode_f32_le(&[1.0, 0.0]);
        let tx = conn.unchecked_transaction().unwrap();
        let mut ids = Vec::with_capacity(1000);
        for i in 0..1000 {
            let guid = format!("g-{i}");
            let title = format!("Title {i}");
            let body = format!("Body text for article {i}");
            tx.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text) VALUES (?1, ?2, ?3, ?4)",
                params![feed_id, guid, title, body],
            )
            .unwrap();
            let id = tx.last_insert_rowid();
            sync_article_fts(&tx, id, &title, &body).unwrap();
            let hash = crate::embeddings::content_hash_for_embedding(&title, "Feed", &body);
            upsert_article_embedding(&tx, id, model, 2, &hash, &blob).unwrap();
            ids.push(id);
        }
        tx.commit().unwrap();

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        conn.create_scalar_function(
            "papr_content_hash",
            3,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            move |ctx| {
                calls_clone.fetch_add(1, Ordering::Relaxed);
                let title: Option<String> = ctx.get(0)?;
                let feed_title: Option<String> = ctx.get(1)?;
                let body: Option<String> = ctx.get(2)?;
                Ok(crate::embeddings::content_hash_for_embedding(
                    &title.unwrap_or_default(),
                    &feed_title.unwrap_or_default(),
                    &body.unwrap_or_default(),
                ))
            },
        )
        .unwrap();

        // Idle pending selection must do zero hashes.
        let pending = list_articles_needing_embedding(&conn, model, 0, 16).unwrap();
        assert!(pending.is_empty());
        assert_eq!(
            calls.load(Ordering::Relaxed),
            0,
            "idle list_articles_needing_embedding must invoke papr_content_hash 0 times"
        );

        // Progress counts on clean rows must do zero hashes.
        assert_eq!(embedding_counts(&conn, model, 0).unwrap(), (1000, 1000));
        assert_eq!(
            calls.load(Ordering::Relaxed),
            0,
            "idle embedding_counts must invoke papr_content_hash 0 times"
        );

        // Freshness lookups on clean rows must also short-circuit with zero hashes.
        assert_eq!(
            fresh_embedding_ids(&conn, model, &ids[..50]).unwrap().len(),
            50
        );
        assert_eq!(
            load_embeddings_for_articles(&conn, model, &ids[..50])
                .unwrap()
                .len(),
            50
        );
        assert!(article_embedding_for_model(&conn, ids[0], model)
            .unwrap()
            .is_some());
        assert_eq!(
            calls.load(Ordering::Relaxed),
            0,
            "clean vector lookups must invoke papr_content_hash 0 times"
        );
    }

    #[test]
    fn write_paths_mark_embeddings_stale_and_requeue_immediately() {
        let conn = open(Path::new(":memory:")).unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/feed",
            None,
            "Feed One",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let model = "m";
        let blob = crate::embeddings::encode_f32_le(&[1.0, 0.0]);
        let article = NewArticle {
            guid: "g-1".into(),
            url: Some("https://example.com/1".into()),
            title: "Original Title".into(),
            author: None,
            summary: Some("Original body".into()),
            content_html: Some("<p>Original body</p>".into()),
            body_text: "Original body".into(),
            image_url: None,
            published_at: None,
            enclosures: vec![],
            ..Default::default()
        };
        assert!(upsert_article(&conn, feed_id, &article, false, &[]).unwrap());
        let id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'g-1'", [], |r| {
                r.get(0)
            })
            .unwrap();

        let re_embed = |conn: &Connection| {
            let pending = list_articles_needing_embedding(conn, model, 0, 10).unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].0, id);
            let (_, title, feed_title, body) = &pending[0];
            let hash = crate::embeddings::content_hash_for_embedding(title, feed_title, body);
            assert_eq!(
                upsert_article_embedding(conn, id, model, 2, &hash, &blob).unwrap(),
                1
            );
            let is_stale: i64 = conn
                .query_row(
                    "SELECT is_stale FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                    params![id, model],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(is_stale, 0);
            assert!(list_articles_needing_embedding(conn, model, 0, 10)
                .unwrap()
                .is_empty());
        };
        let assert_stale = |conn: &Connection, label: &str| {
            let is_stale: i64 = conn
                .query_row(
                    "SELECT is_stale FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                    params![id, model],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(is_stale, 1, "{label} must set is_stale = 1");
            let pending = list_articles_needing_embedding(conn, model, 0, 10).unwrap();
            assert_eq!(pending.len(), 1, "{label} must requeue affected article");
            assert_eq!(pending[0].0, id);
        };

        // Initial embedding.
        re_embed(&conn);

        // 1. Extraction (set_extracted_html)
        set_extracted_html(&conn, id, "<p>Extracted full body</p>", None).unwrap();
        assert_stale(&conn, "set_extracted_html");
        re_embed(&conn);

        // 2. update_feed_meta with unchanged title must NOT mark stale.
        update_feed_meta(&conn, feed_id, Some("Feed One"), None, None, None).unwrap();
        let is_stale: i64 = conn
            .query_row(
                "SELECT is_stale FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                params![id, model],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(is_stale, 0, "no-op update_feed_meta must not mark stale");

        // 3. update_feed_meta with new title
        update_feed_meta(&conn, feed_id, Some("Feed Two"), None, None, None).unwrap();
        assert_stale(&conn, "update_feed_meta");
        re_embed(&conn);

        // 4. edit_feed_url with new title
        edit_feed_url(
            &conn,
            feed_id,
            "https://example.com/feed2",
            SourceType::Rss,
            "Feed Three",
        )
        .unwrap();
        assert_stale(&conn, "edit_feed_url");
        re_embed(&conn);

        // 5. rename_feed
        rename_feed(&conn, feed_id, "Feed Four").unwrap();
        assert_stale(&conn, "rename_feed");
        re_embed(&conn);

        // 6. Direct SQL UPDATE feeds
        conn.execute(
            "UPDATE feeds SET title = 'Feed Five' WHERE id = ?1",
            params![feed_id],
        )
        .unwrap();
        assert_stale(&conn, "direct UPDATE feeds");
        re_embed(&conn);

        // 7. Rewrite rule (apply_rule_to_existing)
        let conds = vec![vec![RuleCondition {
            field: "title".into(),
            operator: "contains".into(),
            value: "Original".into(),
        }]];
        let rewrites = vec![RuleRewrite {
            from: "Original".into(),
            to: "Rewritten".into(),
        }];
        let changed =
            apply_rule_to_existing(&conn, Some(feed_id), &conds, "rewrite", &rewrites).unwrap();
        assert_eq!(changed, 1);
        assert_stale(&conn, "apply_rule_to_existing");
        re_embed(&conn);

        // 8. Parser refresh (refresh_parser_article)
        let refreshed = NewArticle {
            guid: "g-1".into(),
            url: Some("https://example.com/1".into()),
            title: "Parser Refreshed Title".into(),
            author: None,
            summary: Some("Parser refreshed body".into()),
            content_html: Some("<p>Parser refreshed body</p>".into()),
            body_text: "Parser refreshed body".into(),
            image_url: None,
            published_at: None,
            enclosures: vec![],
            ..Default::default()
        };
        assert!(refresh_parser_article(&conn, feed_id, &refreshed).unwrap());
        assert_stale(&conn, "refresh_parser_article");
        re_embed(&conn);
    }

    #[test]
    fn edit_past_1200_chars_clears_dirty_flag_without_reembedding_or_miscounting() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO feeds(feed_url, title) VALUES ('https://example.com/feed', 'Feed')",
            [],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        let prefix = "A".repeat(1300);
        let body_v1 = format!("{prefix} tail-one");
        let body_v2 = format!("{prefix} tail-two-edited-past-1200");
        conn.execute(
            "INSERT INTO articles(feed_id, guid, title, body_text) VALUES (?1, 'g', 'Title', ?2)",
            params![feed_id, body_v1],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        sync_article_fts(&conn, id, "Title", &body_v1).unwrap();

        let model = "m";
        let hash = crate::embeddings::content_hash_for_embedding("Title", "Feed", &body_v1);
        let blob = crate::embeddings::encode_f32_le(&[1.0, 0.0]);
        upsert_article_embedding(&conn, id, model, 2, &hash, &blob).unwrap();

        // Edit body past 1200 chars: trigger marks is_stale = 1, but the
        // truncated 1200-char content hash is unchanged.
        conn.execute(
            "UPDATE articles SET body_text = ?2 WHERE id = ?1",
            params![id, body_v2],
        )
        .unwrap();
        sync_article_fts(&conn, id, "Title", &body_v2).unwrap();
        let is_stale_before: i64 = conn
            .query_row(
                "SELECT is_stale FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                params![id, model],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(is_stale_before, 1);

        // embedding_counts must still count the row as indexed (1, 1).
        assert_eq!(embedding_counts(&conn, model, 0).unwrap(), (1, 1));

        // list_articles_needing_embedding must return empty (no endless loop)
        // and clear is_stale = 0 during batch inspection.
        let pending = list_articles_needing_embedding(&conn, model, 0, 16).unwrap();
        assert!(pending.is_empty());
        let is_stale_after: i64 = conn
            .query_row(
                "SELECT is_stale FROM article_embeddings WHERE article_id = ?1 AND model_id = ?2",
                params![id, model],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(is_stale_after, 0);

        // Subsequent calls must invoke papr_content_hash 0 times.
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        conn.create_scalar_function(
            "papr_content_hash",
            3,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            move |ctx| {
                calls_clone.fetch_add(1, Ordering::Relaxed);
                let title: Option<String> = ctx.get(0)?;
                let feed_title: Option<String> = ctx.get(1)?;
                let body: Option<String> = ctx.get(2)?;
                Ok(crate::embeddings::content_hash_for_embedding(
                    &title.unwrap_or_default(),
                    &feed_title.unwrap_or_default(),
                    &body.unwrap_or_default(),
                ))
            },
        )
        .unwrap();
        assert!(list_articles_needing_embedding(&conn, model, 0, 16)
            .unwrap()
            .is_empty());
        assert_eq!(embedding_counts(&conn, model, 0).unwrap(), (1, 1));
        assert_eq!(calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn filter_known_or_tombstoned_guids_checks_articles_tombstones_and_chunks() {
        let mut conn = test_conn();
        let add_feed = |conn: &Connection, url: &str| {
            insert_feed(conn, url, None, url, None, SourceType::Rss, None).unwrap()
        };
        let feed_id = add_feed(&conn, "https://example.com/archive.xml");
        let other_feed = add_feed(&conn, "https://example.com/other.xml");

        // 1_100 stored articles + 1_050 tombstones = 2_150 known GUIDs, so a
        // single lookup of all of them crosses five chunk boundaries
        // (4 x 500 + 150). A full-archive feed keeps purged items in its
        // document, so both kinds arrive as candidates on every refresh.
        let stored: Vec<String> = (0..1_100).map(|i| format!("stored-{i:04}")).collect();
        let purged: Vec<String> = (0..1_050).map(|i| format!("purged-{i:04}")).collect();
        let tx = conn.transaction().unwrap();
        {
            let mut ins = tx
                .prepare("INSERT INTO articles(feed_id, guid, title) VALUES (?1, ?2, 't')")
                .unwrap();
            for g in &stored {
                ins.execute(params![feed_id, g]).unwrap();
            }
        }
        {
            let mut ins = tx
                .prepare("INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, ?2)")
                .unwrap();
            for g in &purged {
                ins.execute(params![feed_id, g]).unwrap();
            }
        }
        // GUIDs that exist only under the *other* feed must never match.
        tx.execute(
            "INSERT INTO articles(feed_id, guid, title) VALUES (?1, 'foreign-stored', 't')",
            params![other_feed],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, 'foreign-purged')",
            params![other_feed],
        )
        .unwrap();
        tx.commit().unwrap();

        let mut candidates = stored.clone();
        candidates.extend(purged.iter().cloned());
        candidates
            .extend(["foreign-stored", "foreign-purged", "fresh-1", "fresh-2"].map(String::from));
        // A feed may repeat a GUID; duplicates must be harmless.
        candidates.push(stored[499].clone());

        let known = filter_known_or_tombstoned_guids(&conn, feed_id, &candidates).unwrap();
        assert_eq!(known.len(), stored.len() + purged.len());
        for g in stored.iter().chain(purged.iter()) {
            assert!(
                known.contains(g),
                "known GUID {g} dropped by the chunked lookup"
            );
        }
        for g in ["foreign-stored", "foreign-purged", "fresh-1", "fresh-2"] {
            assert!(!known.contains(g), "{g} must not be known for this feed");
        }

        // Feed scoping cuts both ways: the other feed only knows its own rows.
        let known_other = filter_known_or_tombstoned_guids(
            &conn,
            other_feed,
            &["foreign-stored", "foreign-purged", "stored-0000"].map(String::from),
        )
        .unwrap();
        assert_eq!(
            known_other,
            ["foreign-stored", "foreign-purged"]
                .into_iter()
                .map(String::from)
                .collect::<HashSet<_>>()
        );

        // Exact chunk boundaries: 501 tombstoned GUIDs looked up as inputs of
        // 499, 500 and 501 (and as the lone second chunk) must all come back
        // complete — an off-by-one in the chunker would drop index 499 or 500.
        let edge_feed = add_feed(&conn, "https://example.com/edge.xml");
        let edge: Vec<String> = (0..501).map(|i| format!("edge-{i:03}")).collect();
        let tx = conn.transaction().unwrap();
        {
            let mut ins = tx
                .prepare("INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, ?2)")
                .unwrap();
            for g in &edge {
                ins.execute(params![edge_feed, g]).unwrap();
            }
        }
        tx.commit().unwrap();
        for len in [499usize, 500, 501] {
            let known = filter_known_or_tombstoned_guids(&conn, edge_feed, &edge[..len]).unwrap();
            assert_eq!(
                known.len(),
                len,
                "the first {len} edge GUIDs must all be known"
            );
        }
        let tail = filter_known_or_tombstoned_guids(&conn, edge_feed, &edge[500..]).unwrap();
        assert_eq!(tail.len(), 1, "the lone second-chunk GUID must be found");

        // Empty and all-unknown inputs answer with an empty set.
        assert!(filter_known_or_tombstoned_guids(&conn, feed_id, &[])
            .unwrap()
            .is_empty());
        assert!(filter_known_or_tombstoned_guids(
            &conn,
            feed_id,
            &["nope-1".to_string(), "nope-2".to_string()]
        )
        .unwrap()
        .is_empty());

        // Both halves of every chunk must be served by the (feed_id, guid)
        // indexes rather than a scan of the feed's rows — on a large feed a
        // per-chunk scan would cost more than the sanitizing the pre-filter
        // saves. Fresh schema, no ANALYZE: the plan must not depend on stats.
        let explain = |n: usize| -> Vec<String> {
            let mut stmt = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {}", known_guid_chunk_sql(n)))
                .unwrap();
            let mut bind: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(feed_id)];
            for _ in 0..n {
                bind.push(Box::new(String::from("g")));
            }
            let refs: Vec<&dyn rusqlite::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
            stmt.query_map(refs.as_slice(), |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        for n in [1usize, 2, GUID_LOOKUP_CHUNK_SIZE] {
            let plan = explain(n).join("\n");
            assert!(
                plan.contains("SEARCH articles USING COVERING INDEX"),
                "articles half must use its covering index:\n{plan}"
            );
            assert!(
                plan.contains("SEARCH article_tombstones USING COVERING INDEX"),
                "article_tombstones half must use its covering index:\n{plan}"
            );
            assert!(!plan.contains("SCAN"), "no table scan expected:\n{plan}");
        }
    }

    #[tokio::test]
    async fn db_pool_revision_tracks_writes_and_external_wal_changes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("revision-test.db");
        let pool = DbPool::open_with_readers(&db_path, 2).unwrap();

        let rev0 = pool.revision();
        let tok0 = pool.revision_token();

        // Read-only operations must not bump revision or revision_token.
        let count: i64 = pool
            .read(|conn| {
                conn.query_row("SELECT COUNT(*) FROM folders", [], |r| r.get(0))
                    .unwrap()
            })
            .await;
        assert_eq!(count, 0);
        assert_eq!(pool.revision(), rev0);
        assert_eq!(pool.revision_token(), tok0);

        // A write_mut that makes no row changes must not bump revision.
        pool.write_mut(|conn| {
            let _: i64 = conn
                .query_row("SELECT COUNT(*) FROM folders", [], |r| r.get(0))
                .unwrap();
        })
        .await;
        assert_eq!(pool.revision(), rev0);

        // A real write through write_mut increments revision and changes token.
        pool.write_mut(|conn| {
            create_folder(conn, "Tech").unwrap();
        })
        .await;
        let rev1 = pool.revision();
        let tok1 = pool.revision_token();
        assert_eq!(rev1, rev0 + 1);
        assert_ne!(tok1, tok0);

        // Subsequent reads keep revision and token stable.
        let folders = pool.read(|conn| list_folders(conn).unwrap()).await;
        assert_eq!(folders.len(), 1);
        assert_eq!(pool.revision(), rev1);
        assert_eq!(pool.revision_token(), tok1);

        // An external SQLite connection (simulating CLI mutation) invalidates
        // revision_token without requiring any SQLite query on the pool.
        let ext = Connection::open(&db_path).unwrap();
        ext.pragma_update(None, "busy_timeout", 5000).unwrap();
        create_folder(&ext, "External").unwrap();
        drop(ext);

        let tok2 = pool.revision_token();
        assert_ne!(
            tok2, tok1,
            "external SQLite write must change revision_token"
        );
    }

    #[test]
    fn topic_queries_use_indexed_union_cte_without_scanning_articles() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/topic-plan.xml",
            None,
            "Topic Plan Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Plan Topic",
                description: "",
                color: "#3b82f6",
                seed_tags: &[],
                muted_tags: &[],
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();

        let assert_plans = |conn: &Connection, label: &str| {
            let match_plan: Vec<String> = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {TOPIC_MATCH_ROWS_SQL}"))
                .unwrap()
                .query_map(params![topic_id], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let match_joined = match_plan.join("\n");
            assert!(
                !match_plan
                    .iter()
                    .any(|line| line.contains("SCAN a") || line.contains("SCAN articles")),
                "topic_match_rows ({label}) must not scan articles:\n{match_joined}"
            );
            assert!(
                match_joined.contains("SEARCH topic_articles USING COVERING INDEX")
                    || match_joined.contains("SEARCH topic_articles USING INDEX"),
                "topic_match_rows ({label}) must search topic_articles via index:\n{match_joined}"
            );
            assert!(
                match_joined.contains("SEARCH topic_milestones USING COVERING INDEX")
                    || match_joined.contains("SEARCH topic_milestones USING INDEX"),
                "topic_match_rows ({label}) must search topic_milestones via index:\n{match_joined}"
            );
            assert!(
                match_joined.contains("SEARCH a USING INTEGER PRIMARY KEY"),
                "topic_match_rows ({label}) must look up articles by primary key:\n{match_joined}"
            );

            let timeline_plan: Vec<String> = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {TOPIC_TIMELINE_ROWS_SQL}"))
                .unwrap()
                .query_map(params![topic_id, 30i64], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let timeline_joined = timeline_plan.join("\n");
            assert!(
                !timeline_plan
                    .iter()
                    .any(|line| line.contains("SCAN a") || line.contains("SCAN articles")),
                "topic_timeline_rows ({label}) must not scan articles:\n{timeline_joined}"
            );
            assert!(
                timeline_joined.contains("SEARCH topic_articles USING COVERING INDEX")
                    || timeline_joined.contains("SEARCH topic_articles USING INDEX"),
                "topic_timeline_rows ({label}) must search topic_articles via index:\n{timeline_joined}"
            );
            assert!(
                timeline_joined.contains("SEARCH topic_milestones USING COVERING INDEX")
                    || timeline_joined.contains("SEARCH topic_milestones USING INDEX"),
                "topic_timeline_rows ({label}) must search topic_milestones via index:\n{timeline_joined}"
            );
            assert!(
                timeline_joined.contains("SEARCH a USING INTEGER PRIMARY KEY"),
                "topic_timeline_rows ({label}) must look up articles by primary key:\n{timeline_joined}"
            );
        };

        // Check on fresh schema without ANALYZE stats.
        assert_plans(&conn, "fresh schema");

        // Populate a realistic corpus and run ANALYZE to ensure the planner
        // still drives from the UNION CTE rather than scanning articles.
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..500 {
            tx.execute(
                "INSERT INTO articles(feed_id, guid, title, body_text, published_at, fetched_at)
                 VALUES (?1, ?2, ?3, 'body', datetime('now', ?4), datetime('now', ?4))",
                params![
                    feed_id,
                    format!("p-{i}"),
                    format!("Art {i}"),
                    format!("-{i} hours")
                ],
            )
            .unwrap();
            let aid = tx.last_insert_rowid();
            if i < 10 {
                tx.execute(
                    "INSERT INTO topic_articles(topic_id, article_id, match_score, match_source, matched_tag)
                     VALUES (?1, ?2, 0.9, 'tag', 'rust')",
                    params![topic_id, aid],
                )
                .unwrap();
            }
            if i == 0 || i == 250 {
                tx.execute(
                    "INSERT INTO topic_milestones(topic_id, article_id, note) VALUES (?1, ?2, 'pin')",
                    params![topic_id, aid],
                )
                .unwrap();
            }
        }
        tx.commit().unwrap();
        conn.execute_batch("ANALYZE").unwrap();

        assert_plans(&conn, "after ANALYZE");
    }

    #[test]
    fn topic_match_and_timeline_rows_preserve_semantics() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/topic-sem.xml",
            None,
            "Topic Sem Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Primary Topic",
                description: "",
                color: "#3b82f6",
                seed_tags: &["rust".to_string()],
                muted_tags: &[],
                threshold: 0.6,
                pinned: true,
            },
        )
        .unwrap();
        let other_topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Other Topic",
                description: "",
                color: "#ef4444",
                seed_tags: &[],
                muted_tags: &[],
                threshold: 0.6,
                pinned: false,
            },
        )
        .unwrap();

        let insert_art = |guid: &str,
                          title: &str,
                          pub_expr: Option<&str>,
                          fetch_expr: &str,
                          is_read: bool|
         -> i64 {
            match pub_expr {
                Some(p) => conn
                    .execute(
                        &format!(
                            "INSERT INTO articles(feed_id, guid, title, body_text, published_at, fetched_at, is_read)
                             VALUES (?1, ?2, ?3, 'body', {p}, {fetch_expr}, ?4)"
                        ),
                        params![feed_id, guid, title, is_read as i64],
                    )
                    .unwrap(),
                None => conn
                    .execute(
                        &format!(
                            "INSERT INTO articles(feed_id, guid, title, body_text, published_at, fetched_at, is_read)
                             VALUES (?1, ?2, ?3, 'body', NULL, {fetch_expr}, ?4)"
                        ),
                        params![feed_id, guid, title, is_read as i64],
                    )
                    .unwrap(),
            };
            conn.last_insert_rowid()
        };

        // 1. Matched-only, inside 30-day window.
        let a_matched_recent = insert_art(
            "m-recent",
            "Matched Recent",
            Some("datetime('now', '-2 days')"),
            "datetime('now', '-2 days')",
            false,
        );
        // 2. Matched-only, outside 30-day window (in topic_match_rows, excluded from 30d timeline).
        let a_matched_old = insert_art(
            "m-old",
            "Matched Old",
            Some("datetime('now', '-60 days')"),
            "datetime('now', '-60 days')",
            true,
        );
        // 3. Milestone-only, older than 30-day window (in both, defaults preserved).
        let a_milestone_old = insert_art(
            "ms-old",
            "Milestone Old",
            Some("datetime('now', '-90 days')"),
            "datetime('now', '-90 days')",
            false,
        );
        // 4. Both matched and pinned, older than 30-day window (in both, real match metadata preserved, deduplicated).
        let a_both_old = insert_art(
            "both-old",
            "Both Old",
            Some("datetime('now', '-45 days')"),
            "datetime('now', '-45 days')",
            true,
        );
        // 5. Future-dated matched article (timeline day bucket clamped to date('now')).
        let a_future = insert_art(
            "future",
            "Future Article",
            Some("datetime('now', '+5 days')"),
            "datetime('now')",
            false,
        );
        // 6. Matched article with NULL published_at falling back to fetched_at.
        let a_null_pub = insert_art(
            "null-pub",
            "Null Pub",
            None,
            "datetime('now', '-1 day')",
            false,
        );
        // 7. Article belonging only to another topic (must not leak in).
        let a_other_topic = insert_art(
            "other",
            "Other Topic Article",
            Some("datetime('now', '-1 day')"),
            "datetime('now', '-1 day')",
            false,
        );
        // 8. Unrelated article.
        let _a_unrelated = insert_art(
            "unrelated",
            "Unrelated",
            Some("datetime('now', '-1 day')"),
            "datetime('now', '-1 day')",
            false,
        );

        replace_topic_matches(
            &conn,
            topic_id,
            &[
                (a_matched_recent, 0.88, "tag", Some("rust".to_string())),
                (a_matched_old, 0.72, "vector", None),
                (a_both_old, 0.95, "both", Some("sqlite".to_string())),
                (a_future, 0.80, "tag", Some("rust".to_string())),
                (a_null_pub, 0.75, "vector", None),
            ],
        )
        .unwrap();
        replace_topic_matches(
            &conn,
            other_topic_id,
            &[(a_other_topic, 0.99, "tag", Some("other".to_string()))],
        )
        .unwrap();

        upsert_topic_milestone(&conn, topic_id, a_milestone_old, "old pin").unwrap();
        upsert_topic_milestone(&conn, topic_id, a_both_old, "both pin").unwrap();
        upsert_topic_milestone(&conn, other_topic_id, a_other_topic, "other pin").unwrap();

        // --- Verify topic_match_rows ---
        let matches = topic_match_rows(&conn, topic_id).unwrap();
        assert_eq!(
            matches.len(),
            6,
            "each candidate article must appear exactly once"
        );
        let by_id: HashMap<i64, &TopicMatchRow> =
            matches.iter().map(|r| (r.article_id, r)).collect();
        assert!(!by_id.contains_key(&a_other_topic));

        let m_recent = by_id[&a_matched_recent];
        assert!((m_recent.match_score - 0.88).abs() < 1e-9);
        assert_eq!(m_recent.match_source, "tag");
        assert_eq!(m_recent.matched_tag.as_deref(), Some("rust"));
        assert!(!m_recent.is_milestone);
        assert!(!m_recent.is_read);

        let m_ms_only = by_id[&a_milestone_old];
        assert!((m_ms_only.match_score - 0.0).abs() < 1e-9);
        assert_eq!(m_ms_only.match_source, "milestone");
        assert_eq!(m_ms_only.matched_tag, None);
        assert!(m_ms_only.is_milestone);

        let m_both = by_id[&a_both_old];
        assert!((m_both.match_score - 0.95).abs() < 1e-9);
        assert_eq!(m_both.match_source, "both");
        assert_eq!(m_both.matched_tag.as_deref(), Some("sqlite"));
        assert!(m_both.is_milestone);
        assert!(m_both.is_read);

        assert!(by_id.contains_key(&a_matched_old));
        assert!(by_id.contains_key(&a_future));
        assert!(by_id.contains_key(&a_null_pub));

        // --- Verify topic_timeline_rows ---
        let timeline = topic_timeline_rows(&conn, topic_id, 30).unwrap();
        let timeline_ids: Vec<i64> = timeline.iter().map(|(a, _, _, _, _)| a.id).collect();
        // Expected order (newest first):
        // a_future (+5d), a_null_pub (-1d), a_matched_recent (-2d), a_both_old (-45d, pinned), a_milestone_old (-90d, pinned).
        // a_matched_old (-60d, not pinned) is excluded by the 30-day window.
        assert_eq!(
            timeline_ids,
            vec![
                a_future,
                a_null_pub,
                a_matched_recent,
                a_both_old,
                a_milestone_old,
            ]
        );

        let today: String = conn
            .query_row("SELECT date('now')", [], |r| r.get(0))
            .unwrap();
        // Future-dated article day bucket is clamped to date('now').
        assert_eq!(timeline[0].4, today);
        // Both matched + pinned old milestone keeps real match metadata.
        assert!((timeline[3].1 - 0.95).abs() < 1e-9);
        assert_eq!(timeline[3].2, "both");
        assert_eq!(timeline[3].3.as_deref(), Some("sqlite"));
        // Milestone-only old article keeps milestone defaults.
        assert!((timeline[4].1 - 0.0).abs() < 1e-9);
        assert_eq!(timeline[4].2, "milestone");
        assert_eq!(timeline[4].3, None);
    }

    #[test]
    fn refresh_queries_cover_all_four_scopes_across_source_families() {
        use crate::ingestion::newsletter::NewsletterConfig;

        let conn = test_conn();
        let folder_a = create_folder(&conn, "Folder A").unwrap();
        let folder_b = create_folder(&conn, "Folder B").unwrap();

        // Insert two feeds per family: one in folder_a, one in folder_b.
        let http_a = insert_feed(
            &conn,
            "https://example.com/a.xml",
            None,
            "HTTP A",
            None,
            SourceType::Rss,
            Some(folder_a),
        )
        .unwrap();
        let http_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "HTTP B",
            None,
            SourceType::Rss,
            Some(folder_b),
        )
        .unwrap();
        set_feed_fetch_state(
            &conn,
            http_a,
            Some("\"etag-a\""),
            Some("Mon, 01 Jan 2024 00:00:00 GMT"),
            None,
        )
        .unwrap();

        let nl_cfg_a = NewsletterConfig {
            host: "imap.a.example".into(),
            port: 993,
            username: "alice@a.example".into(),
            password: "secret-a".into(),
            folder: "INBOX".into(),
        };
        let nl_cfg_b = NewsletterConfig {
            host: "imap.b.example".into(),
            port: 1993,
            username: "bob@b.example".into(),
            password: "secret-b".into(),
            folder: "Newsletters".into(),
        };
        let nl_a = insert_newsletter_source(&conn, "imap://a", "NL A", &nl_cfg_a).unwrap();
        let nl_b = insert_newsletter_source(&conn, "imap://b", "NL B", &nl_cfg_b).unwrap();
        move_feed(&conn, nl_a, Some(folder_a)).unwrap();
        move_feed(&conn, nl_b, Some(folder_b)).unwrap();

        let parser_a = insert_feed(
            &conn,
            "https://x.com/alice",
            None,
            "Parser A",
            None,
            SourceType::X,
            Some(folder_a),
        )
        .unwrap();
        let parser_b = insert_feed(
            &conn,
            "https://x.com/bob",
            None,
            "Parser B",
            None,
            SourceType::X,
            Some(folder_b),
        )
        .unwrap();

        let rsshub_a = insert_feed(
            &conn,
            "rsshub:///github/a",
            None,
            "Hub A",
            None,
            SourceType::Rsshub,
            Some(folder_a),
        )
        .unwrap();
        let rsshub_b = insert_feed(
            &conn,
            "rsshub:///github/b",
            None,
            "Hub B",
            None,
            SourceType::Rsshub,
            Some(folder_b),
        )
        .unwrap();
        set_feed_fetch_state(
            &conn,
            rsshub_a,
            Some("\"hub-etag\""),
            Some("Tue, 02 Jan 2024 00:00:00 GMT"),
            None,
        )
        .unwrap();

        let html_a = insert_feed(
            &conn,
            "https://html.a.example/news",
            None,
            "HTML A",
            None,
            SourceType::HtmlSelector,
            Some(folder_a),
        )
        .unwrap();
        let html_b = insert_feed(
            &conn,
            "https://html.b.example/news",
            None,
            "HTML B",
            None,
            SourceType::HtmlSelector,
            Some(folder_b),
        )
        .unwrap();
        let recipe_a = HtmlSelectorRecipe {
            target_url: "https://html.a.example/news".into(),
            item_selector: "article".into(),
            title_selector: "h2".into(),
            link_selector: Some("a".into()),
            summary_selector: None,
            date_selector: None,
            image_selector: None,
            link_attr: None,
        };
        let recipe_b = HtmlSelectorRecipe {
            target_url: "https://html.b.example/news".into(),
            ..recipe_a.clone()
        };
        upsert_html_selector_recipe(&conn, html_a, &recipe_a).unwrap();
        upsert_html_selector_recipe(&conn, html_b, &recipe_b).unwrap();

        // --- All scope ---
        let mut http_all: Vec<i64> = feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(id, ..)| id)
            .collect();
        http_all.sort();
        assert_eq!(http_all, vec![http_a, http_b]);

        let mut nl_all = newsletter_sources_to_poll(&conn).unwrap();
        nl_all.sort_by_key(|(id, _)| *id);
        assert_eq!(nl_all.len(), 2);
        assert_eq!(nl_all[0].0, nl_a);
        assert_eq!(nl_all[0].1.host, "imap.a.example");
        assert_eq!(nl_all[0].1.port, 993u16);
        assert_eq!(nl_all[0].1.username, "alice@a.example");
        assert_eq!(nl_all[0].1.password, "secret-a");
        assert_eq!(nl_all[0].1.folder, "INBOX");
        assert_eq!(nl_all[1].0, nl_b);
        assert_eq!(nl_all[1].1.port, 1993u16);

        let mut parser_all: Vec<i64> = parser_feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(id, ..)| id)
            .collect();
        parser_all.sort();
        assert_eq!(parser_all, vec![parser_a, parser_b]);

        let mut rsshub_all: Vec<i64> = rsshub_feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(id, ..)| id)
            .collect();
        rsshub_all.sort();
        assert_eq!(rsshub_all, vec![rsshub_a, rsshub_b]);

        let mut html_all: Vec<i64> = html_selector_feeds_to_refresh(&conn)
            .unwrap()
            .into_iter()
            .map(|(id, ..)| id)
            .collect();
        html_all.sort();
        assert_eq!(html_all, vec![html_a, html_b]);

        // --- Feed scope (matching, cross-family mismatch, unknown id) ---
        let http_one = feeds_to_refresh_for_feed(&conn, http_a).unwrap();
        assert_eq!(
            http_one,
            vec![(
                http_a,
                "https://example.com/a.xml".to_string(),
                Some("\"etag-a\"".to_string()),
                Some("Mon, 01 Jan 2024 00:00:00 GMT".to_string()),
            )]
        );
        assert!(feeds_to_refresh_for_feed(&conn, nl_a).unwrap().is_empty());
        assert!(feeds_to_refresh_for_feed(&conn, 999_999)
            .unwrap()
            .is_empty());

        let nl_one = newsletter_sources_for_feed(&conn, nl_a).unwrap();
        assert_eq!(nl_one.len(), 1);
        assert_eq!(nl_one[0].0, nl_a);
        assert_eq!(nl_one[0].1.port, 993u16);
        assert!(newsletter_sources_for_feed(&conn, http_a)
            .unwrap()
            .is_empty());

        let parser_one = parser_feeds_for_feed(&conn, parser_a).unwrap();
        assert_eq!(
            parser_one,
            vec![(parser_a, "x".to_string(), "https://x.com/alice".to_string())]
        );
        assert!(parser_feeds_for_feed(&conn, http_a).unwrap().is_empty());

        let rsshub_one = rsshub_feeds_for_feed(&conn, rsshub_a).unwrap();
        assert_eq!(
            rsshub_one,
            vec![(
                rsshub_a,
                "rsshub:///github/a".to_string(),
                Some("\"hub-etag\"".to_string()),
                Some("Tue, 02 Jan 2024 00:00:00 GMT".to_string()),
            )]
        );
        assert!(rsshub_feeds_for_feed(&conn, http_a).unwrap().is_empty());

        let html_one = html_selector_feeds_for_feed(&conn, html_a).unwrap();
        assert_eq!(html_one.len(), 1);
        assert_eq!(html_one[0].0, html_a);
        assert_eq!(html_one[0].3.target_url, "https://html.a.example/news");
        assert!(html_selector_feeds_for_feed(&conn, http_a)
            .unwrap()
            .is_empty());

        // --- Folder scope ---
        assert_eq!(
            feeds_to_refresh_in_folder(&conn, folder_a)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![http_a]
        );
        assert_eq!(
            newsletter_sources_in_folder(&conn, folder_a)
                .unwrap()
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            vec![nl_a]
        );
        assert_eq!(
            parser_feeds_in_folder(&conn, folder_a)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![parser_a]
        );
        assert_eq!(
            rsshub_feeds_in_folder(&conn, folder_a)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![rsshub_a]
        );
        assert_eq!(
            html_selector_feeds_in_folder(&conn, folder_a)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![html_a]
        );

        // --- Due scope across all families ---
        // Mark `*_a` feeds as just fetched (not due under 30m global) while
        // `*_b` feeds still have `last_fetched_at IS NULL` (always due).
        for id in [http_a, nl_a, parser_a, rsshub_a, html_a] {
            set_feed_fetch_state(&conn, id, None, None, None).unwrap();
        }
        assert_eq!(
            feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![http_b]
        );
        assert_eq!(
            newsletter_sources_due_to_poll(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            vec![nl_b]
        );
        assert_eq!(
            parser_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![parser_b]
        );
        assert_eq!(
            rsshub_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![rsshub_b]
        );
        assert_eq!(
            html_selector_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![html_b]
        );

        // Backdate `*_a` feeds 20 minutes and give them a 15-minute override -> due.
        // Opt `*_b` feeds out with REFRESH_OFF_MINUTES even though last_fetched_at IS NULL -> not due.
        for id in [http_a, nl_a, parser_a, rsshub_a, html_a] {
            conn.execute(
                "UPDATE feeds SET last_fetched_at = datetime('now', '-20 minutes') WHERE id = ?1",
                params![id],
            )
            .unwrap();
            set_feed_refresh_interval(&conn, id, Some(15)).unwrap();
        }
        for id in [http_b, nl_b, parser_b, rsshub_b, html_b] {
            set_feed_refresh_interval(&conn, id, Some(REFRESH_OFF_MINUTES)).unwrap();
        }

        assert_eq!(
            feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![http_a]
        );
        assert_eq!(
            newsletter_sources_due_to_poll(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            vec![nl_a]
        );
        assert_eq!(
            parser_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![parser_a]
        );
        assert_eq!(
            rsshub_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![rsshub_a]
        );
        assert_eq!(
            html_selector_feeds_due_for_refresh(&conn, 30)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![html_a]
        );

        // Global REFRESH_OFF_MINUTES excludes never-fetched feeds with no per-feed override,
        // while keeping overdue feeds that explicitly set a shorter per-feed interval.
        for id in [http_b, nl_b, parser_b, rsshub_b, html_b] {
            set_feed_refresh_interval(&conn, id, None).unwrap();
        }
        assert_eq!(
            feeds_due_for_refresh(&conn, REFRESH_OFF_MINUTES)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![http_a]
        );
        assert_eq!(
            newsletter_sources_due_to_poll(&conn, REFRESH_OFF_MINUTES)
                .unwrap()
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            vec![nl_a]
        );
        assert_eq!(
            parser_feeds_due_for_refresh(&conn, REFRESH_OFF_MINUTES)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![parser_a]
        );
        assert_eq!(
            rsshub_feeds_due_for_refresh(&conn, REFRESH_OFF_MINUTES)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![rsshub_a]
        );
        assert_eq!(
            html_selector_feeds_due_for_refresh(&conn, REFRESH_OFF_MINUTES)
                .unwrap()
                .into_iter()
                .map(|(id, ..)| id)
                .collect::<Vec<_>>(),
            vec![html_a]
        );
    }

    #[test]
    fn article_index_matches_list_articles_across_queries_ties_null_dates_and_triage() {
        let conn = test_conn();
        let folder_a = create_folder(&conn, "Folder A").unwrap();
        let folder_b = create_folder(&conn, "Folder B").unwrap();
        let feed_a = insert_feed(
            &conn,
            "https://example.com/a.xml",
            None,
            "Feed A",
            None,
            SourceType::Rss,
            Some(folder_a),
        )
        .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://example.com/b.xml",
            None,
            "Feed B",
            None,
            SourceType::Rss,
            Some(folder_b),
        )
        .unwrap();
        let tag_rust = create_tag(&conn, "rust").unwrap();
        let topic_id = create_topic(
            &conn,
            &TopicWrite {
                name: "Systems",
                description: "",
                color: "#3b82f6",
                seed_tags: &[],
                muted_tags: &[],
                threshold: 0.6,
                pinned: false,
            },
        )
        .unwrap();

        #[allow(clippy::too_many_arguments)]
        let insert_row = |feed_id: i64,
                          guid: &str,
                          published_at: Option<&str>,
                          fetched_at: &str,
                          is_read: bool,
                          is_starred: bool,
                          read_later: bool,
                          article_kind: &str,
                          triage_status: Option<&str>|
         -> i64 {
            conn.execute(
                "INSERT INTO articles
                    (feed_id, guid, title, body_text, published_at, fetched_at,
                     is_read, is_starred, read_later, article_kind)
                 VALUES (?1, ?2, ?2, 'body', ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    feed_id,
                    guid,
                    published_at,
                    fetched_at,
                    is_read,
                    is_starred,
                    read_later,
                    article_kind,
                ],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            if let Some(status) = triage_status {
                conn.execute(
                    "INSERT INTO article_triage (article_id, status, base_score, final_score)
                     VALUES (?1, ?2, 5.0, 5.0)",
                    params![id, status],
                )
                .unwrap();
            }
            id
        };

        // Mix of distinct timestamps, duplicate timestamps (RFC 3339 + space
        // form resolving to the exact same `datetime(...)`), NULL published_at
        // falling back to fetched_at, and unparseable timestamps whose
        // `datetime(...)` evaluates to SQL NULL.
        let id_newest = insert_row(
            feed_a,
            "newest",
            Some("2025-05-10T12:00:00+00:00"),
            "2025-05-10 12:00:00",
            false,
            true,
            false,
            "normal",
            Some("high"),
        );
        let id_tie_1 = insert_row(
            feed_a,
            "tie-1",
            Some("2025-05-09T08:30:00Z"),
            "2025-05-09 08:30:00",
            false,
            false,
            true,
            "normal",
            Some("normal"),
        );
        let id_tie_2 = insert_row(
            feed_b,
            "tie-2",
            None,
            "2025-05-09 08:30:00",
            true,
            true,
            true,
            "normal",
            Some("low"),
        );
        let id_tie_3 = insert_row(
            feed_a,
            "tie-3",
            Some("2025-05-09T10:30:00+02:00"),
            "2025-05-09 09:00:00",
            false,
            false,
            false,
            "ai_merged",
            Some("rescued"),
        );
        let id_older = insert_row(
            feed_b,
            "older",
            Some("2025-05-01T00:00:00Z"),
            "2025-05-01 00:00:00",
            false,
            false,
            false,
            "normal",
            Some("failed"),
        );
        let id_null_dt_1 = insert_row(
            feed_a,
            "null-dt-1",
            Some("not-a-valid-date"),
            "2025-05-08 00:00:00",
            false,
            true,
            false,
            "normal",
            None,
        );
        let id_null_dt_2 = insert_row(
            feed_b,
            "null-dt-2",
            Some("also-invalid"),
            "2025-05-07 00:00:00",
            true,
            false,
            true,
            "ai_merged",
            Some("low"),
        );

        set_article_tag(&conn, id_newest, tag_rust, true).unwrap();
        set_article_tag(&conn, id_tie_2, tag_rust, true).unwrap();
        set_article_tag(&conn, id_null_dt_1, tag_rust, true).unwrap();
        replace_topic_matches(
            &conn,
            topic_id,
            &[
                (id_tie_1, 0.9, "tag", Some("rust".into())),
                (id_tie_3, 0.8, "vector", None),
                (id_null_dt_2, 0.7, "tag", Some("rust".into())),
            ],
        )
        .unwrap();

        let all_ids = [
            id_newest,
            id_tie_1,
            id_tie_2,
            id_tie_3,
            id_older,
            id_null_dt_1,
            id_null_dt_2,
            999_999, // nonexistent ID
        ];
        let queries = [
            ArticleQuery::All,
            ArticleQuery::Unread,
            ArticleQuery::Starred,
            ArticleQuery::ReadLater,
            ArticleQuery::Feed(feed_a),
            ArticleQuery::Feed(feed_b),
            ArticleQuery::Folder(folder_a),
            ArticleQuery::Folder(folder_b),
            ArticleQuery::Tag(tag_rust),
            ArticleQuery::Topic(topic_id),
            ArticleQuery::AiDedup,
        ];
        let triage_filters = [
            None,
            Some(TriageFilter::All),
            Some(TriageFilter::Pick),
            Some(TriageFilter::Untriaged),
            Some(TriageFilter::Low),
        ];

        for query in &queries {
            for unread_only in [false, true] {
                for oldest_first in [false, true] {
                    for triage_filter in triage_filters {
                        let listed = match triage_filter {
                            None => {
                                list_articles(&conn, query, unread_only, None, oldest_first, 100, 0)
                                    .unwrap()
                            }
                            Some(tf) => list_articles_with_triage(
                                &conn,
                                query,
                                unread_only,
                                None,
                                oldest_first,
                                100,
                                0,
                                tf,
                            )
                            .unwrap(),
                        };
                        let expected_positions: HashMap<i64, i64> = listed
                            .iter()
                            .enumerate()
                            .map(|(idx, item)| (item.id, idx as i64))
                            .collect();

                        for &aid in &all_ids {
                            let actual = article_index(
                                &conn,
                                query,
                                unread_only,
                                oldest_first,
                                aid,
                                triage_filter,
                            )
                            .unwrap();
                            let expected = expected_positions.get(&aid).copied();
                            assert_eq!(
                                actual, expected,
                                "mismatch for query={query:?} unread_only={unread_only} oldest_first={oldest_first} triage={triage_filter:?} aid={aid}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn article_index_query_plan_avoids_window_and_temp_btree_sorts() {
        let conn = test_conn();
        let folder_id = create_folder(&conn, "Tech").unwrap();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/plan.xml",
            None,
            "Plan Feed",
            None,
            SourceType::Rss,
            Some(folder_id),
        )
        .unwrap();
        let tag_id = create_tag(&conn, "perf").unwrap();
        add_article(&conn, feed_id, "p1", "Title", "body");
        let aid: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'p1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        set_article_tag(&conn, aid, tag_id, true).unwrap();

        let explain = |query: &ArticleQuery, oldest_first: bool| -> String {
            let (where_clauses, base_binds) = article_filter(&conn, query, false);
            let (sql, binds) = article_index_count_query(
                &where_clauses,
                &base_binds,
                oldest_first,
                Some("2025-05-01 00:00:00"),
                aid,
            );
            conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .unwrap()
                .query_map(params_from_iter(binds), |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .join(" | ")
        };

        for (label, query) in [
            ("All", ArticleQuery::All),
            ("Folder", ArticleQuery::Folder(folder_id)),
            ("Feed", ArticleQuery::Feed(feed_id)),
            ("Tag", ArticleQuery::Tag(tag_id)),
        ] {
            for oldest_first in [false, true] {
                let p = explain(&query, oldest_first);
                assert!(
                    !p.contains("USE TEMP B-TREE FOR ORDER BY"),
                    "{label} (oldest_first={oldest_first}) must not sort with temp B-tree: {p}"
                );
                assert!(
                    !p.contains("CO-ROUTINE"),
                    "{label} (oldest_first={oldest_first}) must not use a window co-routine: {p}"
                );
                if matches!(query, ArticleQuery::All) {
                    assert!(
                        p.contains("idx_articles_sort"),
                        "All (oldest_first={oldest_first}) must use idx_articles_sort range searches: {p}"
                    );
                }
            }
        }
    }

    #[test]
    fn briefing_schedule_crud_and_idempotent_runs() {
        let (conn, _feed_id) = test_db();
        let created = create_briefing_schedule(
            &conn,
            &BriefingScheduleInput {
                name: "Morning Unread".to_string(),
                cadence: "daily".to_string(),
                time_of_day: "07:30".to_string(),
                day_of_week: None,
                scope_kind: "unread".to_string(),
                folder_id: None,
                feed_id: None,
                scope_label: "Unread".to_string(),
                days: 1,
                enabled: true,
                backfill_days: 3,
                auto_backfill: true,
                webhook_ids: vec!["wh-1".to_string()],
                email_to: "reader@example.com".to_string(),
            },
        )
        .unwrap();
        assert_eq!(created.time_of_day, "07:30");
        assert_eq!(created.webhook_ids, vec!["wh-1"]);
        assert_eq!(list_briefing_schedules(&conn).unwrap().len(), 1);

        let paused = set_briefing_schedule_enabled(&conn, created.id, false).unwrap();
        assert!(!paused.enabled);

        // First claim succeeds; duplicate claim for the same date returns None.
        let run_id = claim_briefing_run(&conn, created.id, "2026-05-10", "scheduled", false)
            .unwrap()
            .expect("first claim should succeed");
        assert!(
            claim_briefing_run(&conn, created.id, "2026-05-10", "scheduled", false)
                .unwrap()
                .is_none()
        );

        // Mark failed, then retry claim with allow_retry=true succeeds while allow_retry=false skips.
        complete_briefing_run_failure(
            &conn,
            run_id,
            created.id,
            "2026-05-10",
            "failed",
            "budget cap reached",
        )
        .unwrap();
        assert!(
            claim_briefing_run(&conn, created.id, "2026-05-10", "scheduled", false)
                .unwrap()
                .is_none()
        );
        let retried = claim_briefing_run(&conn, created.id, "2026-05-10", "manual_retry", true)
            .unwrap()
            .expect("retry claim should reuse failed row");
        assert_eq!(retried, run_id);

        // Save briefing with schedule provenance and complete run; retries must now be refused.
        let briefing = save_ai_briefing_with_schedule(
            &conn,
            "Unread · 1d · 2026-05-10",
            "Unread",
            1,
            5,
            "## Summary\nHello",
            Some(created.id),
            Some("2026-05-10"),
        )
        .unwrap();
        complete_briefing_run_success(&conn, run_id, created.id, "2026-05-10", briefing.id)
            .unwrap();
        assert!(
            claim_briefing_run(&conn, created.id, "2026-05-10", "manual_retry", true)
                .unwrap()
                .is_none()
        );

        let log = BriefingDeliveryLog {
            channel: "webhook".to_string(),
            target_id: "wh-1".to_string(),
            target_label: "Slack".to_string(),
            status: "ok".to_string(),
            error: None,
            delivered_at: "2026-05-10T07:31:00Z".to_string(),
        };
        update_briefing_run_delivery_logs(&conn, run_id, std::slice::from_ref(&log)).unwrap();
        let runs = list_briefing_runs(&conn, Some(created.id), 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "succeeded");
        assert_eq!(runs[0].delivery_logs, vec![log]);

        delete_briefing_schedule(&conn, created.id).unwrap();
        assert!(list_briefing_schedules(&conn).unwrap().is_empty());
    }

    #[test]
    fn prefetch_candidates_target_extracted_feeds_and_saved_articles_only() {
        let conn = test_conn();
        let extracted_feed = insert_feed(
            &conn,
            "https://extracted.example/rss",
            None,
            "Extracted",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        set_feed_open_mode(&conn, extracted_feed, Some("extracted")).unwrap();

        let reader_feed = insert_feed(
            &conn,
            "https://reader.example/rss",
            None,
            "Reader",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let parser_feed = insert_feed(
            &conn,
            "https://x.com/user",
            None,
            "X Feed",
            None,
            SourceType::X,
            None,
        )
        .unwrap();
        set_feed_open_mode(&conn, parser_feed, Some("extracted")).unwrap();

        let insert_and_id = |feed_id: i64, art: NewArticle| -> i64 {
            let guid = art.guid.clone();
            upsert_article(&conn, feed_id, &art, false, &[]).unwrap();
            conn.query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, guid],
                |r| r.get(0),
            )
            .unwrap()
        };

        let a_extracted = insert_and_id(
            extracted_feed,
            NewArticle {
                guid: "e1".into(),
                url: Some("https://extracted.example/p1".into()),
                title: "Extracted Post".into(),
                image_url: Some("https://extracted.example/thumb.jpg".into()),
                ..Default::default()
            },
        );
        let a_reader_plain = insert_and_id(
            reader_feed,
            NewArticle {
                guid: "r1".into(),
                url: Some("https://reader.example/p1".into()),
                title: "Plain Reader Post".into(),
                ..Default::default()
            },
        );
        let a_starred = insert_and_id(
            reader_feed,
            NewArticle {
                guid: "r2".into(),
                url: Some("https://reader.example/p2".into()),
                title: "Starred Post".into(),
                image_url: Some("https://reader.example/star-lead.jpg".into()),
                content_html: Some(
                    r#"<p><img src="https://reader.example/star-body.png"></p>"#.into(),
                ),
                ..Default::default()
            },
        );
        set_starred(&conn, a_starred, true).unwrap();

        let a_later = insert_and_id(
            reader_feed,
            NewArticle {
                guid: "r3".into(),
                url: Some("https://reader.example/p3".into()),
                title: "Read Later Post".into(),
                image_url: Some("https://reader.example/later-lead.jpg".into()),
                ..Default::default()
            },
        );
        set_read_later(&conn, a_later, true).unwrap();

        let a_parser = insert_and_id(
            parser_feed,
            NewArticle {
                guid: "p1".into(),
                url: Some("https://x.com/user/status/1".into()),
                title: "Parser Post".into(),
                ..Default::default()
            },
        );

        let candidates = list_prefetch_candidates(&conn, 20).unwrap();
        let by_id: std::collections::HashMap<i64, PrefetchCandidate> =
            candidates.into_iter().map(|c| (c.id, c)).collect();

        assert!(by_id.get(&a_extracted).is_some_and(|c| c.needs_extraction));
        assert!(by_id.get(&a_starred).is_some_and(|c| c.needs_extraction));
        assert!(by_id.get(&a_later).is_some_and(|c| c.needs_extraction));
        assert!(!by_id.contains_key(&a_reader_plain));
        // Parser feed must never be flagged for full-text extraction.
        assert!(by_id.get(&a_parser).is_none_or(|c| !c.needs_extraction));

        let saved_imgs = saved_article_image_urls(&conn).unwrap();
        assert!(saved_imgs.contains(&"https://reader.example/star-lead.jpg".to_string()));
        assert!(saved_imgs.contains(&"https://reader.example/star-body.png".to_string()));
        assert!(saved_imgs.contains(&"https://reader.example/later-lead.jpg".to_string()));
        assert!(!saved_imgs.contains(&"https://extracted.example/thumb.jpg".to_string()));
    }

    #[test]
    fn playback_position_store_reconciles_latest_timestamp_and_clears_near_end() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/pod.xml",
            None,
            "Podcast Feed",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();
        add_article(&conn, feed_id, "ep-1", "Episode 1", "Show notes");
        let aid: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'ep-1'", [], |r| {
                r.get(0)
            })
            .unwrap();

        // Initially absent.
        assert_eq!(get_playback_position(&conn, aid).unwrap(), None);

        // Save initial progress.
        let saved = upsert_playback_position(&conn, aid, 120.5, Some(1800.0), 1_000)
            .unwrap()
            .expect("position saved");
        assert_eq!(saved.article_id, aid);
        assert_eq!(saved.position_secs, 120.5);
        assert_eq!(saved.duration_secs, Some(1800.0));
        assert_eq!(saved.updated_at, 1_000);

        // Stale write with older updated_at must NOT rewind newer progress.
        let kept = upsert_playback_position(&conn, aid, 45.0, Some(1800.0), 900)
            .unwrap()
            .expect("newer position preserved");
        assert_eq!(kept.position_secs, 120.5);
        assert_eq!(kept.updated_at, 1_000);

        // Stale near-end clear with older updated_at must NOT clear newer progress.
        let kept_after_stale_clear =
            upsert_playback_position(&conn, aid, 1795.0, Some(1800.0), 950)
                .unwrap()
                .expect("newer position preserved over stale clear");
        assert_eq!(kept_after_stale_clear.position_secs, 120.5);

        // Newer write advances progress.
        let advanced = upsert_playback_position(&conn, aid, 420.0, Some(1800.0), 2_000)
            .unwrap()
            .expect("position updated");
        assert_eq!(advanced.position_secs, 420.0);
        assert_eq!(advanced.updated_at, 2_000);

        // Within 15s of completion clears the saved position.
        let cleared = upsert_playback_position(&conn, aid, 1786.0, Some(1800.0), 3_000).unwrap();
        assert_eq!(cleared, None);
        assert_eq!(get_playback_position(&conn, aid).unwrap(), None);

        // Missing article returns not found error.
        let missing_err =
            upsert_playback_position(&conn, 999_999, 60.0, Some(600.0), 4_000).unwrap_err();
        assert!(missing_err.to_string().contains("not found"));
    }

    #[test]
    fn tool_article_queries_cover_search_recent_and_window_filters() {
        let conn = test_conn();
        let folder_a = create_folder(&conn, "Tech").unwrap();
        let folder_b = create_folder(&conn, "News").unwrap();
        let feed_a = insert_feed(
            &conn,
            "https://tech.example/rss",
            None,
            "Tech Feed",
            None,
            SourceType::Rss,
            Some(folder_a),
        )
        .unwrap();
        let feed_b = insert_feed(
            &conn,
            "https://news.example/rss",
            None,
            "News Feed",
            None,
            SourceType::Rss,
            Some(folder_b),
        )
        .unwrap();
        let tag_rust = create_tag(&conn, "rust").unwrap();

        let insert_with_ts = |feed_id: i64, guid: &str, title: &str, body: &str, ts: &str| -> i64 {
            upsert_article(
                &conn,
                feed_id,
                &NewArticle {
                    guid: guid.into(),
                    url: Some(format!("https://example.com/{guid}")),
                    title: title.into(),
                    author: Some("Alice".into()),
                    body_text: body.into(),
                    published_at: Some(ts.into()),
                    ..Default::default()
                },
                false,
                &[],
            )
            .unwrap();
            conn.query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = ?2",
                params![feed_id, guid],
                |r| r.get(0),
            )
            .unwrap()
        };

        let recent_ts: String = conn
            .query_row("SELECT datetime('now', '-1 day')", [], |r| r.get(0))
            .unwrap();
        let old_ts = "2025-01-10 12:00:00";
        let mid_ts = "2025-01-15 12:00:00";

        let a1 = insert_with_ts(
            feed_a,
            "t1",
            "Rust compiler update",
            "Rust async borrow checker notes",
            &recent_ts,
        );
        let a2 = insert_with_ts(
            feed_b,
            "t2",
            "Rust weekly roundup",
            "Rust ecosystem highlights",
            mid_ts,
        );
        let a3 = insert_with_ts(
            feed_a,
            "t3",
            "Database indexing",
            "SQLite B-tree deep dive",
            old_ts,
        );

        set_article_tag(&conn, a1, tag_rust, true).unwrap();
        set_starred(&conn, a1, true).unwrap();
        set_read_later(&conn, a1, true).unwrap();
        set_read(&conn, a2, true).unwrap();

        // FTS search with combined filters matches only a1.
        let hits = tool_search_articles(
            &conn,
            "Rust",
            Some(feed_a),
            Some(folder_a),
            Some(tag_rust),
            true,
            true,
            true,
            Some(7),
            10,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, a1);
        assert_eq!(hits[0].feed_title, "Tech Feed");
        assert!(hits[0].is_starred);
        assert!(!hits[0].is_read);

        // Blank search falls back to tool_list_recent_articles ordering.
        let fallback = tool_search_articles(
            &conn, "   ", None, None, None, false, false, false, None, 10,
        )
        .unwrap();
        let recent =
            tool_list_recent_articles(&conn, None, None, None, false, false, false, None, 10)
                .unwrap();
        let fallback_ids: Vec<i64> = fallback.iter().map(|h| h.id).collect();
        let recent_ids: Vec<i64> = recent.iter().map(|h| h.id).collect();
        assert_eq!(fallback_ids, recent_ids);
        assert_eq!(recent_ids, vec![a1, a2, a3]);

        // Window query returns only articles inside [until_utc - days, until_utc].
        let windowed = tool_list_articles_window(
            &conn,
            None,
            None,
            false,
            false,
            3,
            "2025-01-16 00:00:00",
            10,
        )
        .unwrap();
        assert_eq!(windowed.len(), 1);
        assert_eq!(windowed[0].id, a2);
        assert!(windowed[0].is_read);
    }

    #[test]
    fn ai_briefings_and_schedule_normalization_round_trip() {
        let (conn, _feed_id) = test_db();

        // Empty name & scope_label fall back to normalized defaults on create and update.
        let created = create_briefing_schedule(
            &conn,
            &BriefingScheduleInput {
                name: "   ".into(),
                cadence: "weekly".into(),
                time_of_day: "8:05".into(),
                day_of_week: Some(2),
                scope_kind: "starred".into(),
                folder_id: None,
                feed_id: None,
                scope_label: "  ".into(),
                days: 99,
                enabled: true,
                backfill_days: 99,
                auto_backfill: false,
                webhook_ids: vec!["wh-a".into()],
                email_to: "  digest@example.com  ".into(),
            },
        )
        .unwrap();
        assert_eq!(created.name, " · 30d");
        assert_eq!(created.scope_label, "starred");
        assert_eq!(created.time_of_day, "08:05");
        assert_eq!(created.days, 30);
        assert_eq!(created.backfill_days, 7);
        assert_eq!(created.email_to, "digest@example.com");

        let updated = update_briefing_schedule(
            &conn,
            created.id,
            &BriefingScheduleInput {
                name: "  ".into(),
                cadence: "daily".into(),
                time_of_day: "09:15".into(),
                day_of_week: Some(5),
                scope_kind: "unread".into(),
                folder_id: None,
                feed_id: None,
                scope_label: "  My Unread  ".into(),
                days: 3,
                enabled: false,
                backfill_days: 2,
                auto_backfill: true,
                webhook_ids: vec![],
                email_to: " ".into(),
            },
        )
        .unwrap();
        assert_eq!(updated.name, "My Unread · 3d");
        assert_eq!(updated.scope_label, "My Unread");
        assert_eq!(updated.day_of_week, None);
        assert_eq!(updated.email_to, "");

        // Save, fetch, and list AI briefings via shared selector and row mapper.
        let b1 = save_ai_briefing(&conn, "Daily Brief", "All", 1, 4, "Body 1").unwrap();
        let b2 = save_ai_briefing_with_schedule(
            &conn,
            "Scheduled Brief",
            "My Unread",
            3,
            7,
            "Body 2",
            Some(created.id),
            Some("2026-05-11"),
        )
        .unwrap();
        let fetched = get_ai_briefing(&conn, b2.id).unwrap();
        assert_eq!(fetched.title, "Scheduled Brief");
        assert_eq!(fetched.schedule_id, Some(created.id));
        assert_eq!(fetched.scheduled_date.as_deref(), Some("2026-05-11"));
        assert_eq!(fetched.article_count, 7);

        let listed = list_ai_briefings(&conn, 10).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, b2.id);
        assert_eq!(listed[1].id, b1.id);
    }

    #[test]
    fn undo_dedup_run_enqueues_freshrss_sync_only_when_connected() {
        let conn = test_conn();
        let folder = create_folder(&conn, "SyncTest").unwrap();
        let feed = insert_feed(
            &conn,
            "https://sync.example/rss",
            None,
            "Sync Feed",
            None,
            SourceType::Rss,
            Some(folder),
        )
        .unwrap();
        add_article(&conn, feed, "s1", "Item One", "Body one");
        add_article(&conn, feed, "s2", "Item Two", "Body two");

        let candidates =
            list_dedup_candidates(&conn, &ArticleQuery::Folder(folder), 72, 20).unwrap();
        assert_eq!(candidates.len(), 2);
        create_dedup_run(&conn, "run-sync", "folder", Some(folder), 72, 2).unwrap();
        commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-sync".into(),
                cluster_index: 1,
                query: ArticleQuery::Folder(folder),
                title: "Merged".into(),
                reason: "dup".into(),
                published_at: None,
                content_html: "<p>m</p>".into(),
                summary: None,
                body_text: "m".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates,
            },
        )
        .unwrap();

        set_setting(&conn, "freshrss_url", "https://fresh.example.com").unwrap();
        let res = undo_dedup_run(&conn, "run-sync").unwrap();
        assert_eq!(res.removed_merged_count, 1);
        assert_eq!(res.restored_article_ids.len(), 2);

        let queued_unread: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_queue WHERE field = 'read' AND value = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued_unread, 2);
    }

    #[test]
    fn ordering_indexes_eliminate_temp_btrees_for_highlights_briefings_and_sessions() {
        let conn = test_conn();

        let explain = |sql: &str, bind_params: &[&dyn rusqlite::ToSql]| -> String {
            conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .unwrap()
                .query_map(bind_params, |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .join(" | ")
        };

        let highlights_page_plan = explain(
            &format!(
                "{HIGHLIGHT_WITH_ARTICLE_SELECT}
                 ORDER BY h.created_at DESC, h.id DESC
                 LIMIT ?1 OFFSET ?2"
            ),
            &[&20i64, &0i64],
        );
        assert!(
            highlights_page_plan.contains("idx_highlights_created"),
            "expected idx_highlights_created in list_all_highlights_page plan: {highlights_page_plan}"
        );
        assert!(
            !highlights_page_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in list_all_highlights_page plan: {highlights_page_plan}"
        );

        let highlights_cursor_first_plan = explain(
            &format!(
                "{HIGHLIGHT_WITH_ARTICLE_SELECT} ORDER BY h.created_at DESC, h.id DESC LIMIT ?1"
            ),
            &[&20i64],
        );
        assert!(
            highlights_cursor_first_plan.contains("idx_highlights_created"),
            "expected idx_highlights_created in list_all_highlights_cursor(None): {highlights_cursor_first_plan}"
        );
        assert!(
            !highlights_cursor_first_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in list_all_highlights_cursor(None): {highlights_cursor_first_plan}"
        );

        let highlights_cursor_next_plan = explain(
            &format!(
                "{HIGHLIGHT_WITH_ARTICLE_SELECT} WHERE (h.created_at, h.id) < (?1, ?2)
                 ORDER BY h.created_at DESC, h.id DESC LIMIT ?3"
            ),
            &[&"2026-01-01 00:00:00", &10i64, &20i64],
        );
        assert!(
            highlights_cursor_next_plan.contains("idx_highlights_created"),
            "expected idx_highlights_created in list_all_highlights_cursor(Some): {highlights_cursor_next_plan}"
        );
        assert!(
            !highlights_cursor_next_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in list_all_highlights_cursor(Some): {highlights_cursor_next_plan}"
        );

        let search_highlights_unfiltered_plan = explain(
            "SELECT h.id, h.article_id, a.title, f.title, h.quote, h.note, h.created_at
             FROM highlights h
             JOIN articles a ON a.id = h.article_id
             JOIN feeds f ON f.id = a.feed_id
             ORDER BY h.created_at DESC, h.id DESC
             LIMIT ?1",
            &[&30i64],
        );
        assert!(
            search_highlights_unfiltered_plan.contains("idx_highlights_created"),
            "expected idx_highlights_created in unfiltered tool_search_highlights: {search_highlights_unfiltered_plan}"
        );
        assert!(
            !search_highlights_unfiltered_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in unfiltered tool_search_highlights: {search_highlights_unfiltered_plan}"
        );

        let briefings_plan = explain(
            "SELECT id, title, scope_label, days, article_count, content, created_at,
                    schedule_id, scheduled_date
             FROM ai_briefings
             ORDER BY created_at DESC, id DESC
             LIMIT ?1",
            &[&20i64],
        );
        assert!(
            briefings_plan.contains("idx_ai_briefings_created"),
            "expected idx_ai_briefings_created in list_ai_briefings: {briefings_plan}"
        );
        assert!(
            !briefings_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in list_ai_briefings: {briefings_plan}"
        );

        let briefed_ids_plan = explain(
            "SELECT content, created_at FROM ai_briefings
             ORDER BY created_at DESC, id DESC LIMIT 200",
            &[],
        );
        assert!(
            briefed_ids_plan.contains("idx_ai_briefings_created"),
            "expected idx_ai_briefings_created in briefed_article_ids: {briefed_ids_plan}"
        );
        assert!(
            !briefed_ids_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in briefed_article_ids: {briefed_ids_plan}"
        );

        let sessions_plan = explain(
            "SELECT id, title, created_at, updated_at
             FROM ai_chat_sessions
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?1",
            &[&20i64],
        );
        assert!(
            sessions_plan.contains("idx_ai_chat_sessions_updated"),
            "expected idx_ai_chat_sessions_updated in list_ai_sessions: {sessions_plan}"
        );
        assert!(
            !sessions_plan.contains("USE TEMP B-TREE"),
            "unexpected temp B-tree in list_ai_sessions: {sessions_plan}"
        );
    }

    #[test]
    fn ordering_tie_breakers_match_desc_id_and_rowid_and_cursor_pagination() {
        let conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/order.xml",
            None,
            "Order Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        add_article(&conn, feed_id, "a1", "Article 1", "Body 1");
        let aid: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'a1'", [], |r| {
                r.get(0)
            })
            .unwrap();

        // Highlights with identical timestamps must tie-break by id DESC, and
        // cursor pagination must produce the exact same sequence as full paging.
        let h1 = insert_highlight(
            &conn,
            &NewHighlight {
                article_id: aid,
                quote: "q1",
                prefix: "",
                suffix: "",
                text_offset: 0,
                color: "yellow",
                note: "",
            },
        )
        .unwrap();
        let h2 = insert_highlight(
            &conn,
            &NewHighlight {
                article_id: aid,
                quote: "q2",
                prefix: "",
                suffix: "",
                text_offset: 1,
                color: "yellow",
                note: "",
            },
        )
        .unwrap();
        let h3 = insert_highlight(
            &conn,
            &NewHighlight {
                article_id: aid,
                quote: "q3",
                prefix: "",
                suffix: "",
                text_offset: 2,
                color: "yellow",
                note: "",
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE highlights SET created_at = '2026-05-01 12:00:00' WHERE id IN (?1, ?2)",
            params![h1, h2],
        )
        .unwrap();
        conn.execute(
            "UPDATE highlights SET created_at = '2026-05-02 12:00:00' WHERE id = ?1",
            params![h3],
        )
        .unwrap();

        let paged = list_all_highlights_page(&conn, 10, 0).unwrap();
        let paged_ids: Vec<i64> = paged.iter().map(|h| h.highlight.id).collect();
        assert_eq!(paged_ids, vec![h3, h2, h1]);

        let page1 = list_all_highlights_cursor(&conn, 2, None).unwrap();
        assert_eq!(
            page1.iter().map(|h| h.highlight.id).collect::<Vec<_>>(),
            vec![h3, h2]
        );
        let last = &page1[1].highlight;
        let page2 =
            list_all_highlights_cursor(&conn, 2, Some((&last.created_at, last.id))).unwrap();
        assert_eq!(
            page2.iter().map(|h| h.highlight.id).collect::<Vec<_>>(),
            vec![h1]
        );

        let search_hits = tool_search_highlights(&conn, None, 10).unwrap();
        assert_eq!(
            search_hits.iter().map(|h| h.id).collect::<Vec<_>>(),
            vec![h3, h2, h1]
        );

        // AI briefings with identical timestamps must tie-break by id DESC.
        let b1 = save_ai_briefing(&conn, "B1", "All", 1, 1, "c1").unwrap().id;
        let b2 = save_ai_briefing(&conn, "B2", "All", 1, 1, "c2").unwrap().id;
        let b3 = save_ai_briefing(&conn, "B3", "All", 1, 1, "c3").unwrap().id;
        conn.execute(
            "UPDATE ai_briefings SET created_at = '2026-05-01 12:00:00' WHERE id IN (?1, ?2)",
            params![b1, b2],
        )
        .unwrap();
        conn.execute(
            "UPDATE ai_briefings SET created_at = '2026-05-02 12:00:00' WHERE id = ?1",
            params![b3],
        )
        .unwrap();
        let briefings = list_ai_briefings(&conn, 10).unwrap();
        assert_eq!(
            briefings.iter().map(|b| b.id).collect::<Vec<_>>(),
            vec![b3, b2, b1]
        );

        // AI chat sessions with identical updated_at must tie-break by rowid DESC.
        conn.execute(
            "INSERT INTO ai_chat_sessions(id, title, created_at, updated_at)
             VALUES ('s1', 'First', '2026-05-01 10:00:00', '2026-05-01 12:00:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ai_chat_sessions(id, title, created_at, updated_at)
             VALUES ('s2', 'Second', '2026-05-01 10:00:00', '2026-05-01 12:00:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ai_chat_sessions(id, title, created_at, updated_at)
             VALUES ('s3', 'Third', '2026-05-02 10:00:00', '2026-05-02 12:00:00')",
            [],
        )
        .unwrap();
        let sessions = list_ai_sessions(&conn, 10).unwrap();
        assert_eq!(
            sessions.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["s3", "s2", "s1"]
        );
    }

    #[test]
    fn duplicate_article_upsert_skips_noop_updates_and_backfills_null_podcast_metadata_once() {
        let mut conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/pod-dup.xml",
            None,
            "Podcast Dup",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();

        let large_html = format!("<p>{}</p>", "x".repeat(12_000));
        let large_body = "y".repeat(12_000);

        let plain_article = NewArticle {
            guid: "plain-1".into(),
            url: Some("https://example.com/plain-1".into()),
            title: "Plain Article".into(),
            content_html: Some(large_html.clone()),
            body_text: large_body.clone(),
            ..Default::default()
        };
        let ep_initial = NewArticle {
            guid: "ep-1".into(),
            url: Some("https://example.com/ep-1".into()),
            title: "Episode 1".into(),
            content_html: Some(large_html.clone()),
            body_text: large_body.clone(),
            enclosures: vec![Enclosure {
                url: "https://cdn.example.com/ep-1.mp3".into(),
                mime_type: Some("audio/mpeg".into()),
                length: Some(123_456),
            }],
            ..Default::default()
        };

        let tx = conn.transaction().unwrap();
        let summary = upsert_articles_in_tx(
            &tx,
            feed_id,
            &[plain_article.clone(), ep_initial.clone()],
            false,
            &[],
            BatchErrorMode::FailFast,
        )
        .unwrap();
        assert_eq!(summary.inserted, 2);
        tx.commit().unwrap();

        // Mark read/starred to verify duplicate conflict never clobbers user state.
        let ep_id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'ep-1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        set_read(&conn, ep_id, true).unwrap();
        set_starred(&conn, ep_id, true).unwrap();

        // Re-upserting identical articles with no new podcast metadata must make
        // zero SQLite changes.
        let changes_before = conn.total_changes();
        let tx = conn.transaction().unwrap();
        let dup_summary = upsert_articles_in_tx(
            &tx,
            feed_id,
            &[plain_article, ep_initial],
            false,
            &[],
            BatchErrorMode::FailFast,
        )
        .unwrap();
        tx.commit().unwrap();
        assert_eq!(dup_summary.inserted, 0);
        assert_eq!(
            conn.total_changes() - changes_before,
            0,
            "duplicate upsert with no backfillable metadata must produce 0 SQLite changes"
        );

        // Re-upserting ep-1 with newly added podcast metadata must update exactly
        // 1 row (filling only NULL columns), not duplicate enclosures or FTS rows.
        let ep_backfill = NewArticle {
            guid: "ep-1".into(),
            url: Some("https://example.com/ep-1".into()),
            title: "Episode 1".into(),
            content_html: Some(large_html),
            body_text: large_body,
            duration_secs: Some(1800),
            transcript_url: Some("https://cdn.example.com/ep-1.vtt".into()),
            transcript_type: Some("text/vtt".into()),
            chapters_url: Some("https://cdn.example.com/ep-1.chapters.json".into()),
            chapters_json: Some(r#"[{"startTime":0,"title":"Intro"}]"#.into()),
            enclosures: vec![Enclosure {
                url: "https://cdn.example.com/ep-1.mp3".into(),
                mime_type: Some("audio/mpeg".into()),
                length: Some(123_456),
            }],
            ..Default::default()
        };
        let changes_before_backfill = conn.total_changes();
        let tx = conn.transaction().unwrap();
        let bf_summary = upsert_articles_in_tx(
            &tx,
            feed_id,
            std::slice::from_ref(&ep_backfill),
            false,
            &[],
            BatchErrorMode::FailFast,
        )
        .unwrap();
        tx.commit().unwrap();
        assert_eq!(bf_summary.inserted, 0);
        assert_eq!(
            conn.total_changes() - changes_before_backfill,
            1,
            "backfilling NULL podcast columns must perform exactly 1 row update"
        );

        // Running the exact same backfill upsert a second time must be a complete
        // no-op (0 changes).
        let changes_before_second = conn.total_changes();
        let tx = conn.transaction().unwrap();
        let bf_again = upsert_articles_in_tx(
            &tx,
            feed_id,
            std::slice::from_ref(&ep_backfill),
            false,
            &[],
            BatchErrorMode::FailFast,
        )
        .unwrap();
        tx.commit().unwrap();
        assert_eq!(bf_again.inserted, 0);
        assert_eq!(
            conn.total_changes() - changes_before_second,
            0,
            "repeating backfill once columns are populated must produce 0 SQLite changes"
        );

        // Verify metadata was backfilled, user flags preserved, and enclosures/FTS
        // were not duplicated.
        let detail = get_article(&conn, ep_id).unwrap();
        assert!(detail.is_read);
        assert!(detail.is_starred);
        assert_eq!(detail.duration_secs, Some(1800));
        assert_eq!(
            detail.transcript_url.as_deref(),
            Some("https://cdn.example.com/ep-1.vtt")
        );
        assert_eq!(detail.transcript_type.as_deref(), Some("text/vtt"));
        assert_eq!(
            detail.chapters_url.as_deref(),
            Some("https://cdn.example.com/ep-1.chapters.json")
        );
        assert_eq!(detail.enclosures.len(), 1);
        let fts_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE rowid = ?1",
                params![ep_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_count, 1);
    }

    #[test]
    fn inspect_known_or_tombstoned_guids_reports_null_flags_tombstones_and_chunks() {
        let mut conn = test_conn();
        let feed_id = insert_feed(
            &conn,
            "https://example.com/inspect.xml",
            None,
            "Inspect Feed",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();
        let other_feed = insert_feed(
            &conn,
            "https://example.com/other-inspect.xml",
            None,
            "Other Feed",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();

        let tx = conn.transaction().unwrap();
        for i in 0..520 {
            let guid = format!("complete-{i:04}");
            tx.execute(
                "INSERT INTO articles
                    (feed_id, guid, title, duration_secs, transcript_url, transcript_type, chapters_url, chapters_json)
                 VALUES (?1, ?2, 't', 60, 'https://t', 'text/vtt', 'https://c', '[]')",
                params![feed_id, guid],
            )
            .unwrap();
        }
        tx.execute(
            "INSERT INTO articles(feed_id, guid, title, duration_secs)
             VALUES (?1, 'partial-meta', 't', 90)",
            params![feed_id],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO article_tombstones(feed_id, guid) VALUES (?1, 'tomb-1')",
            params![feed_id],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO articles(feed_id, guid, title) VALUES (?1, 'foreign-1', 't')",
            params![other_feed],
        )
        .unwrap();
        tx.commit().unwrap();

        let mut candidates: Vec<String> = (0..520).map(|i| format!("complete-{i:04}")).collect();
        candidates.extend(
            ["partial-meta", "tomb-1", "foreign-1", "unseen-1"]
                .into_iter()
                .map(String::from),
        );

        let inspected = inspect_known_or_tombstoned_guids(&conn, feed_id, &candidates).unwrap();
        assert_eq!(inspected.len(), 522);
        assert_eq!(
            inspected.get("complete-0519"),
            Some(&KnownGuidStatus::Existing(ArticlePodcastNullFlags {
                duration_secs_null: false,
                transcript_url_null: false,
                transcript_type_null: false,
                chapters_url_null: false,
                chapters_json_null: false,
            }))
        );
        assert_eq!(
            inspected.get("partial-meta"),
            Some(&KnownGuidStatus::Existing(ArticlePodcastNullFlags {
                duration_secs_null: false,
                transcript_url_null: true,
                transcript_type_null: true,
                chapters_url_null: true,
                chapters_json_null: true,
            }))
        );
        assert_eq!(inspected.get("tomb-1"), Some(&KnownGuidStatus::Tombstoned));
        assert!(!inspected.contains_key("foreign-1"));
        assert!(!inspected.contains_key("unseen-1"));
    }

    #[tokio::test]
    async fn db_pool_open_read_only_uses_query_only_skips_migrations_and_rejects_writes_cleanly() {
        let path = std::env::temp_dir().join(format!(
            "papr-ro-pool-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));

        // Create an older-schema database (v44) so we can verify open_read_only
        // does not run migrations.
        {
            let mut conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "journal_mode", "WAL").unwrap();
            MIGRATIONS.to_version(&mut conn, 44).unwrap();
            conn.execute(
                "INSERT INTO feeds(id, feed_url, title) VALUES (1, 'https://example.com/rss', 'RO Test')",
                [],
            )
            .unwrap();
        }

        let pool = DbPool::open_read_only(&path).unwrap();
        assert!(pool.is_read_only());

        let (query_only, version, title): (i64, i64, String) = pool
            .read(|conn| {
                let qo: i64 = conn
                    .pragma_query_value(None, "query_only", |r| r.get(0))
                    .unwrap();
                let ver: i64 = conn
                    .pragma_query_value(None, "user_version", |r| r.get(0))
                    .unwrap();
                let title: String = conn
                    .query_row("SELECT title FROM feeds WHERE id = 1", [], |r| r.get(0))
                    .unwrap();
                (qo, ver, title)
            })
            .await;
        assert_eq!(query_only, 1);
        assert_eq!(version, 44, "open_read_only must not run migrations");
        assert_eq!(title, "RO Test");

        // try_write / try_write_mut return clean errors immediately.
        assert!(pool.try_write(|_| ()).await.is_err());
        assert!(pool.try_write_mut(|_| ()).await.is_err());

        // Calling write / write_mut directly must never panic and must reject
        // SQL writes cleanly via PRAGMA query_only.
        let write_res: AppResult<usize> = pool
            .write(|conn| {
                conn.execute("UPDATE feeds SET title = 'Mutated' WHERE id = 1", [])
                    .map_err(AppError::from)
            })
            .await;
        assert!(write_res.is_err());
        let write_mut_res: AppResult<usize> = pool
            .write_mut(|conn| {
                conn.execute("UPDATE feeds SET title = 'Mutated' WHERE id = 1", [])
                    .map_err(AppError::from)
            })
            .await;
        assert!(write_mut_res.is_err());

        drop(pool);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn delete_dedup_digest_cascades_provenance_fts_embeddings_and_keeps_sources_read() {
        let conn = test_conn();
        let feed = insert_feed(
            &conn,
            "https://example.com/rss",
            None,
            "Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let id1 = seed_dedup_article(&conn, feed, "g1", "Launch One", "-1 hour", false);
        let id2 = seed_dedup_article(&conn, feed, "g2", "Launch Two", "-2 hours", false);
        let candidates = list_dedup_candidates(&conn, &ArticleQuery::All, 72, 100).unwrap();
        create_dedup_run(&conn, "run-del-1", "all", None, 72, candidates.len()).unwrap();
        let merged_id = commit_dedup_cluster(
            &conn,
            &CommitDedupCluster {
                run_id: "run-del-1".into(),
                cluster_index: 0,
                query: ArticleQuery::All,
                title: "Merged Launch".into(),
                reason: "same launch".into(),
                published_at: None,
                content_html: "<p>UniqueTokenZeta merged digest body</p>".into(),
                summary: None,
                body_text: "UniqueTokenZeta merged digest body".into(),
                image_url: None,
                virtual_feed_title: "AI Merged".into(),
                sources: candidates,
            },
        )
        .unwrap();
        finish_dedup_run(&conn, "run-del-1", "completed", 1, 2).unwrap();

        // Attach an embedding to the digest to verify ON DELETE CASCADE cleans it up.
        conn.execute(
            "INSERT INTO article_embeddings(article_id, model_id, dim, content_hash, vector)
             VALUES (?1, 'test-model', 2, 'hash', X'0000803F00000000')",
            params![merged_id],
        )
        .unwrap();

        // Non-digest article ID must be rejected as a safe no-op.
        assert_eq!(delete_dedup_digest(&conn, id1).unwrap(), 0);
        let still_there: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE id = ?1",
                params![id1],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(still_there, 1);

        // Delete the digest itself.
        assert_eq!(delete_dedup_digest(&conn, merged_id).unwrap(), 1);
        // Idempotent second delete.
        assert_eq!(delete_dedup_digest(&conn, merged_id).unwrap(), 0);

        // Digest, dedup_merges, dedup_merge_sources, embeddings, FTS, and orphan run are gone.
        let digest_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles WHERE id = ?1",
                params![merged_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(digest_rows, 0);
        let merge_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM dedup_merges", [], |r| r.get(0))
            .unwrap();
        assert_eq!(merge_rows, 0);
        let source_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM dedup_merge_sources", [], |r| r.get(0))
            .unwrap();
        assert_eq!(source_rows, 0);
        let emb_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM article_embeddings WHERE article_id = ?1",
                params![merged_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(emb_rows, 0);
        let fts_hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH 'UniqueTokenZeta'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_hits, 0);
        let orphan_runs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM dedup_runs WHERE id = 'run-del-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphan_runs, 0);

        // Originals remain present and marked read, so the next dedup run does NOT re-merge them.
        for src_id in [id1, id2] {
            let is_read: i64 = conn
                .query_row(
                    "SELECT is_read FROM articles WHERE id = ?1",
                    params![src_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(is_read, 1);
        }
        let next_candidates = list_dedup_candidates(&conn, &ArticleQuery::All, 72, 100).unwrap();
        assert!(
            next_candidates.is_empty(),
            "deleting a digest must not re-expose read originals as unread dedup candidates"
        );
    }

    #[test]
    fn cleanup_dedup_digests_modes_protection_and_stats() {
        let conn = test_conn();
        let vfeed = ensure_dedup_virtual_feed(&conn, None, "AI Merged").unwrap();
        let insert_digest = |guid: &str,
                             age_modifier: &str,
                             is_read: i64,
                             is_starred: i64,
                             read_later: i64|
         -> i64 {
            conn.execute(
                "INSERT INTO articles
                    (feed_id, guid, title, body_text, published_at, is_read, is_starred, read_later, article_kind)
                 VALUES (?1, ?2, ?2, 'body', datetime('now', ?3), ?4, ?5, ?6, 'ai_merged')",
                params![vfeed, guid, age_modifier, is_read, is_starred, read_later],
            )
            .unwrap();
            conn.last_insert_rowid()
        };

        // 1. Standard article (must never be touched by dedup digest cleanup)
        let normal_feed = insert_feed(
            &conn,
            "https://example.com/normal",
            None,
            "Normal",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let normal_id = seed_dedup_article(&conn, normal_feed, "norm", "Normal", "-100 days", true);

        // 2. Digests covering every state & protection flag:
        let old_read = insert_digest("d-old-read", "-45 days", 1, 0, 0);
        let old_unread = insert_digest("d-old-unread", "-45 days", 0, 0, 0);
        let fresh_read = insert_digest("d-fresh-read", "-5 days", 1, 0, 0);
        let fresh_unread = insert_digest("d-fresh-unread", "-5 days", 0, 0, 0);
        let starred_old = insert_digest("d-starred", "-60 days", 1, 1, 0);
        let later_old = insert_digest("d-later", "-60 days", 1, 0, 1);
        let highlighted_old = insert_digest("d-highlighted", "-60 days", 1, 0, 0);
        conn.execute(
            "INSERT INTO highlights(article_id, quote, color) VALUES (?1, 'key quote', 'yellow')",
            params![highlighted_old],
        )
        .unwrap();

        let stats = dedup_digest_stats(&conn).unwrap();
        assert_eq!(stats.total, 7);
        assert_eq!(stats.unread, 2);
        assert_eq!(stats.read, 5);
        assert_eq!(stats.protected, 3);

        // Expired with non-positive / None days is a safe no-op.
        assert_eq!(
            cleanup_dedup_digests(&conn, DedupCleanupMode::Expired, None, false)
                .unwrap()
                .removed_count,
            0
        );
        assert_eq!(
            cleanup_dedup_digests(&conn, DedupCleanupMode::Expired, Some(0), false)
                .unwrap()
                .removed_count,
            0
        );

        // Expired (30d, read_only = true): only `old_read` is removed.
        let exp_read =
            cleanup_dedup_digests(&conn, DedupCleanupMode::Expired, Some(30), true).unwrap();
        assert_eq!(exp_read.removed_count, 1);
        assert_eq!(exp_read.removed_article_ids, vec![old_read]);

        // Expired (30d, read_only = false): now removes `old_unread`, keeps fresh & protected.
        let exp_all =
            cleanup_dedup_digests(&conn, DedupCleanupMode::Expired, Some(30), false).unwrap();
        assert_eq!(exp_all.removed_count, 1);
        assert_eq!(exp_all.removed_article_ids, vec![old_unread]);
        // Idempotent repeat.
        assert_eq!(
            cleanup_dedup_digests(&conn, DedupCleanupMode::Expired, Some(30), false)
                .unwrap()
                .removed_count,
            0
        );

        // Mode Read: removes `fresh_read`, keeps `fresh_unread` and all 3 protected digests.
        let read_res = cleanup_dedup_digests(&conn, DedupCleanupMode::Read, None, false).unwrap();
        assert_eq!(read_res.removed_count, 1);
        assert_eq!(read_res.removed_article_ids, vec![fresh_read]);

        // Mode All: removes `fresh_unread`, still preserves starred / read-later / highlighted.
        let all_res = cleanup_dedup_digests(&conn, DedupCleanupMode::All, None, false).unwrap();
        assert_eq!(all_res.removed_count, 1);
        assert_eq!(all_res.removed_article_ids, vec![fresh_unread]);

        let final_stats = dedup_digest_stats(&conn).unwrap();
        assert_eq!(final_stats.total, 3);
        assert_eq!(final_stats.protected, 3);

        // Verify the standard article and all 3 protected digests survived untouched.
        for alive_id in [normal_id, starred_old, later_old, highlighted_old] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM articles WHERE id = ?1",
                    params![alive_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1);
        }
    }

    #[test]
    fn list_ai_briefings_before_filters_before_limit_and_normalizes_rfc3339() {
        let conn = open(Path::new(":memory:")).unwrap();

        // Older briefings that should be returned on a historical backfill.
        let old1 = save_ai_briefing(&conn, "Old 1", "All", 1, 2, "old content 1")
            .unwrap()
            .id;
        let old2 = save_ai_briefing(&conn, "Old 2", "All", 1, 2, "old content 2")
            .unwrap()
            .id;
        conn.execute(
            "UPDATE ai_briefings SET created_at = '2026-12-20 08:00:00' WHERE id = ?1",
            params![old1],
        )
        .unwrap();
        conn.execute(
            "UPDATE ai_briefings SET created_at = '2026-12-25 08:00:00' WHERE id = ?1",
            params![old2],
        )
        .unwrap();

        // A future briefing on the same calendar day with space separator
        // (`'2026-12-25 23:00:00' < '2026-12-25T08:00:00Z'` lexicographically).
        let same_day_future = save_ai_briefing(&conn, "Same Day Future", "All", 1, 2, "future")
            .unwrap()
            .id;
        conn.execute(
            "UPDATE ai_briefings SET created_at = '2026-12-25 23:00:00' WHERE id = ?1",
            params![same_day_future],
        )
        .unwrap();

        // Insert 15 newer briefings so naive `LIMIT 12` before filtering drops all older rows.
        for i in 1..=15 {
            let id = save_ai_briefing(&conn, &format!("New {i}"), "All", 1, 2, "newer")
                .unwrap()
                .id;
            conn.execute(
                "UPDATE ai_briefings SET created_at = ?1 WHERE id = ?2",
                params![format!("2026-12-26 {:02}:00:00", i), id],
            )
            .unwrap();
        }

        // RFC3339 upper bound must exclude same-day 23:00:00 and all 15 newer rows.
        let hits = list_ai_briefings_before(&conn, "2026-12-25T08:00:00Z", 12).unwrap();
        assert_eq!(
            hits.iter().map(|b| b.id).collect::<Vec<_>>(),
            vec![old2, old1]
        );

        // Positive timezone offset (`+02:00` == `06:00:00Z`) must exclude `08:00:00Z`.
        let offset_hits = list_ai_briefings_before(&conn, "2026-12-25T08:00:00+02:00", 12).unwrap();
        assert_eq!(
            offset_hits.iter().map(|b| b.id).collect::<Vec<_>>(),
            vec![old1]
        );

        // Invalid cutoff yields zero rows instead of leaking future briefings.
        assert!(list_ai_briefings_before(&conn, "not-a-timestamp", 12)
            .unwrap()
            .is_empty());
    }
}
