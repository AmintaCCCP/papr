//! Composable query DSL parser, validator, and parameterized SQL compiler for
//! Saved Views (Smart Views).
//!
//! Supported operators (all support `-` negation prefix):
//! - `state:` (`unread`, `read`, `starred`, `read_later`)
//! - `tag:` (matches user `tags` and `article_ai_tags`, case-insensitive)
//! - `feed:` (matches `feeds.title` substring case-insensitively, or numeric feed id)
//! - `folder:` (matches `folders.name` substring case-insensitively, including
//!   descendant folders; matches individual folder names, not `Parent / Child` paths)
//! - `has:` (`highlights`, `notes`, `summary`, `fulltext`, `translated`/`translation`, `audio`)
//! - `saved:` relative time ranges (`7d..`, `..24h`, `30d..7d`) against
//!   `COALESCE(a.published_at, a.fetched_at)`
//! - `triage:` (`must_read`, `worth_reading`, `skippable`, `archived`, `high`, `normal`, `low`, `rescued`, `failed`, `untriaged`)
//! - `score:` numeric threshold (`>=`, `>`, `<=`, `<`, `=`) supporting 0–10 native scale and 0–100 percentage scale
//! - `minutes:` estimated reading time in minutes (`<5`, `<=5`, `>15`, `>=15`, `=10`, `5..15`, `..5`, `15..`)
//! - `type:` (`rss`, `youtube`, `podcast`, `newsletter`, `social`, `web`, `local`, plus exact `SourceType` values)
//! - `author:` case-insensitive substring match against `articles.author`
//! - `site:` / `domain:` host-boundary match against `articles.url` and `feeds.site_url`
//! - Free-text terms (compiled via `search::build_lexical_where_clause` FTS5/trigram/LIKE)
//!
//! **SQL safety invariant**: every user-supplied value is bound via
//! `rusqlite::types::Value` — raw user strings are never concatenated into SQL.

use crate::error::{AppError, AppResult};
use crate::models::{SavedViewPreview, SavedViewValidation};
use crate::search;
use rusqlite::{params_from_iter, types::Value, Connection};

const ARTICLE_TIME_EXPR: &str = "datetime(COALESCE(a.published_at, a.fetched_at))";

/// Maximum allowed byte length for a DSL query string.
pub const MAX_QUERY_LEN: usize = 1024;
/// Maximum allowed total tokens (structured operators + free-text terms).
pub const MAX_QUERY_TOKENS: usize = 32;

/// Supported `state:` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateFilter {
    Unread,
    Read,
    Starred,
    ReadLater,
}

/// Supported `has:` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HasFilter {
    Highlights,
    Notes,
    Summary,
    Fulltext,
    Translated,
    Audio,
}

/// Supported `triage:` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriageFilter {
    MustRead,
    WorthReading,
    Skippable,
    Archived,
    High,
    Normal,
    Low,
    Rescued,
    Failed,
    Untriaged,
}

/// Comparison operator for `score:`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScoreOp {
    Gte,
    Gt,
    Lte,
    Lt,
    Eq,
}

impl ScoreOp {
    fn as_sql(self) -> &'static str {
        match self {
            ScoreOp::Gte => ">=",
            ScoreOp::Gt => ">",
            ScoreOp::Lte => "<=",
            ScoreOp::Lt => "<",
            ScoreOp::Eq => "=",
        }
    }
}

/// Numeric threshold for `score:`, normalized to the 0.0–10.0 `article_triage.final_score` scale.
#[derive(Debug, Clone, Copy)]
pub struct ScoreFilter {
    pub op: ScoreOp,
    pub threshold_10: f64,
}

impl PartialEq for ScoreFilter {
    fn eq(&self, other: &Self) -> bool {
        self.op == other.op && self.threshold_10.to_bits() == other.threshold_10.to_bits()
    }
}

impl Eq for ScoreFilter {}

/// Reading-time filter for `minutes:`, comparing against `articles.reading_time_mins`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinutesFilter {
    Compare { op: ScoreOp, mins: i64 },
    Range { min: Option<i64>, max: Option<i64> },
}

/// Supported `type:` values (semantic categories + exact `SourceType` values).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeFilter {
    Social,
    Web,
    Local,
    Exact(&'static str),
}

/// A parsed relative duration in SQLite `datetime('now', ...)` modifier form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelativeDuration {
    /// Positive number of units.
    pub amount: i64,
    /// Unit in SQLite modifier syntax (`minutes`, `hours`, `days`).
    pub unit: &'static str,
    /// Equivalent duration in minutes, used to validate range ordering.
    pub minutes: i64,
}

impl RelativeDuration {
    /// Format as a negative SQLite `datetime('now', ?)` modifier such as `"-7 days"`.
    pub fn sqlite_modifier(&self) -> String {
        format!("-{} {}", self.amount, self.unit)
    }
}

/// A relative time range for `saved:`.
///
/// - `7d..` => `from = Some(7d), to = None` (within the last 7 days)
/// - `..24h` => `from = None, to = Some(24h)` (older than 24 hours ago)
/// - `30d..7d` => `from = Some(30d), to = Some(7d)` (between 30 days ago and 7 days ago)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedRange {
    pub from: Option<RelativeDuration>,
    pub to: Option<RelativeDuration>,
}

/// One structured filter predicate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterPredicate {
    State(StateFilter),
    Tag(String),
    Feed(String),
    Folder(String),
    Has(HasFilter),
    Saved(SavedRange),
    Triage(TriageFilter),
    Score(ScoreFilter),
    Minutes(MinutesFilter),
    Type(TypeFilter),
    Author(String),
    Site(String),
}

/// A single structured term with optional negation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructuredTerm {
    pub negated: bool,
    pub predicate: FilterPredicate,
}

/// A parsed composable query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuery {
    pub terms: Vec<StructuredTerm>,
    pub free_text: Vec<String>,
}

/// Detailed syntax error with offending token and actionable suggestion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pub message: String,
    pub invalid_token: String,
    pub suggestion: Option<String>,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// Compiled parameterized SQL `WHERE` fragments (using anonymous `?` binds)
/// assuming `articles a JOIN feeds f ON f.id = a.feed_id`.
#[derive(Debug, Clone)]
pub struct CompiledQuery {
    pub clauses: Vec<String>,
    pub binds: Vec<Value>,
}

/// Validate a DSL query string and return structured diagnostics for the UI.
pub fn validate_query(input: &str) -> SavedViewValidation {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return SavedViewValidation {
            valid: false,
            error: Some("Query cannot be empty".into()),
            suggestion: Some("Try state:unread saved:7d..".into()),
            invalid_token: None,
            operator_count: 0,
            free_text_terms: 0,
        };
    }
    match parse_query(trimmed) {
        Ok(parsed) => SavedViewValidation {
            valid: true,
            error: None,
            suggestion: None,
            invalid_token: None,
            operator_count: parsed.terms.len(),
            free_text_terms: parsed.free_text.len(),
        },
        Err(err) => SavedViewValidation {
            valid: false,
            error: Some(err.message),
            suggestion: err.suggestion,
            invalid_token: Some(err.invalid_token),
            operator_count: 0,
            free_text_terms: 0,
        },
    }
}

/// Parse a DSL query string into structured predicates and free-text terms.
pub fn parse_query(input: &str) -> Result<ParsedQuery, ParseError> {
    if input.len() > MAX_QUERY_LEN {
        return Err(ParseError {
            message: format!("Query exceeds maximum length of {MAX_QUERY_LEN} bytes"),
            invalid_token: String::new(),
            suggestion: Some("Shorten the query or remove redundant terms".into()),
        });
    }
    let tokens = tokenize(input)?;
    if tokens.is_empty() {
        return Err(ParseError {
            message: "Query cannot be empty".into(),
            invalid_token: String::new(),
            suggestion: Some("Try state:unread saved:7d..".into()),
        });
    }
    if tokens.len() > MAX_QUERY_TOKENS {
        return Err(ParseError {
            message: format!("Query exceeds maximum of {MAX_QUERY_TOKENS} terms"),
            invalid_token: tokens[MAX_QUERY_TOKENS].clone(),
            suggestion: Some("Reduce the number of operators or keywords".into()),
        });
    }

    let mut terms = Vec::new();
    let mut free_text = Vec::new();

    for raw in tokens {
        if let Some((negated, key, value)) = split_operator(&raw) {
            let key_owned = key.to_string();
            if value.is_empty() {
                return Err(ParseError {
                    message: format!("Missing value for operator '{key_owned}:'"),
                    invalid_token: raw,
                    suggestion: operator_suggestion(&key_owned),
                });
            }
            let predicate = parse_operator(&key_owned, &value, &raw)?;
            terms.push(StructuredTerm { negated, predicate });
        } else if raw.starts_with('-') && raw.len() > 1 && raw.contains(':') {
            return Err(ParseError {
                message: format!("Invalid operator syntax '{raw}'"),
                invalid_token: raw,
                suggestion: Some(SUPPORTED_OPERATORS_HINT.into()),
            });
        } else {
            free_text.push(raw);
        }
    }

    Ok(ParsedQuery { terms, free_text })
}

/// Compile a DSL query string directly into parameterized SQL clauses & binds.
pub fn compile_to_sql(conn: &Connection, query_text: &str) -> AppResult<CompiledQuery> {
    let parsed = parse_query(query_text)
        .map_err(|e| AppError::other(format!("Invalid smart view query: {}", e.message)))?;
    Ok(compile_parsed(conn, &parsed))
}

/// Compile a parsed query into parameterized SQL clauses & binds (`?` placeholders).
pub fn compile_parsed(conn: &Connection, parsed: &ParsedQuery) -> CompiledQuery {
    let mut clauses: Vec<String> = Vec::new();
    let mut binds: Vec<Value> = Vec::new();

    for term in &parsed.terms {
        let (expr, mut term_binds) = compile_predicate(&term.predicate);
        if term.negated {
            clauses.push(format!("NOT ({expr})"));
        } else {
            clauses.push(expr);
        }
        binds.append(&mut term_binds);
    }

    if !parsed.free_text.is_empty() {
        let joined = parsed.free_text.join(" ");
        if let Some((fts_clause, mut fts_binds)) = search::build_lexical_where_clause(conn, &joined)
        {
            clauses.push(fts_clause);
            binds.append(&mut fts_binds);
        } else {
            // Punctuation-only free text yields no searchable tokens; emit a
            // false predicate instead of silently dropping it and matching all.
            clauses.push("1=0".into());
        }
    }

    CompiledQuery { clauses, binds }
}

/// Preview a draft query: validates syntax and returns total + unread counts.
pub fn preview_query(conn: &Connection, query_text: &str) -> AppResult<SavedViewPreview> {
    let validation = validate_query(query_text);
    if !validation.valid {
        return Ok(SavedViewPreview {
            validation,
            total_count: 0,
            unread_count: 0,
        });
    }
    let compiled = compile_to_sql(conn, query_text)?;
    let (total_count, unread_count) = count_compiled(conn, &compiled)?;
    Ok(SavedViewPreview {
        validation,
        total_count,
        unread_count,
    })
}

/// Execute a parameterized `COUNT(*)` + unread count for a compiled query.
pub fn count_compiled(conn: &Connection, compiled: &CompiledQuery) -> AppResult<(i64, i64)> {
    let where_sql = if compiled.clauses.is_empty() {
        "1=1".to_string()
    } else {
        compiled.clauses.join(" AND ")
    };
    let sql = format!(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN a.is_read = 0 THEN 1 ELSE 0 END), 0)
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE {where_sql}"
    );
    let (total, unread): (i64, i64) = conn
        .prepare(&sql)?
        .query_row(params_from_iter(compiled.binds.iter()), |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    Ok((total, unread))
}

fn compile_predicate(pred: &FilterPredicate) -> (String, Vec<Value>) {
    match pred {
        FilterPredicate::State(StateFilter::Unread) => ("a.is_read = 0".into(), vec![]),
        FilterPredicate::State(StateFilter::Read) => ("a.is_read = 1".into(), vec![]),
        FilterPredicate::State(StateFilter::Starred) => ("a.is_starred = 1".into(), vec![]),
        FilterPredicate::State(StateFilter::ReadLater) => ("a.read_later = 1".into(), vec![]),
        FilterPredicate::Tag(tag) => {
            let needle = tag.to_lowercase();
            (
                "(EXISTS (SELECT 1 FROM article_tags at JOIN tags tg ON tg.id = at.tag_id WHERE at.article_id = a.id AND unicode_lower(tg.name) = ?) OR EXISTS (SELECT 1 FROM article_ai_tags ait WHERE ait.article_id = a.id AND ait.tag_norm = ?))".into(),
                vec![Value::Text(needle.clone()), Value::Text(needle)],
            )
        }
        FilterPredicate::Feed(feed) => {
            let trimmed = feed.trim();
            if let Ok(id) = trimmed.parse::<i64>() {
                (
                    "(f.id = ? OR unicode_lower(f.title) LIKE ? ESCAPE '\\')".into(),
                    vec![
                        Value::Integer(id),
                        Value::Text(format!(
                            "%{}%",
                            search::escape_like(&trimmed.to_lowercase())
                        )),
                    ],
                )
            } else {
                (
                    "unicode_lower(f.title) LIKE ? ESCAPE '\\'".into(),
                    vec![Value::Text(format!(
                        "%{}%",
                        search::escape_like(&trimmed.to_lowercase())
                    ))],
                )
            }
        }
        FilterPredicate::Folder(folder) => (
            "f.folder_id IN (\
                WITH RECURSIVE matched(id) AS (\
                    SELECT id FROM folders WHERE unicode_lower(name) LIKE ? ESCAPE '\\' \
                    UNION \
                    SELECT fl.id FROM folders fl JOIN matched m ON fl.parent_id = m.id\
                ) \
                SELECT id FROM matched\
            )"
            .into(),
            vec![Value::Text(format!(
                "%{}%",
                search::escape_like(&folder.trim().to_lowercase())
            ))],
        ),
        FilterPredicate::Has(HasFilter::Highlights) => (
            "EXISTS (SELECT 1 FROM highlights h WHERE h.article_id = a.id)".into(),
            vec![],
        ),
        FilterPredicate::Has(HasFilter::Notes) => (
            "EXISTS (SELECT 1 FROM highlights h WHERE h.article_id = a.id AND TRIM(COALESCE(h.note, '')) != '')".into(),
            vec![],
        ),
        FilterPredicate::Has(HasFilter::Summary) => (
            "TRIM(COALESCE(a.ai_summary, '')) != ''".into(),
            vec![],
        ),
        FilterPredicate::Has(HasFilter::Fulltext) => (
            "TRIM(COALESCE(a.extracted_html, '')) != ''".into(),
            vec![],
        ),
        FilterPredicate::Has(HasFilter::Translated) => (
            "TRIM(COALESCE(a.translated_html, '')) != ''".into(),
            vec![],
        ),
        FilterPredicate::Has(HasFilter::Audio) => (
            "EXISTS (SELECT 1 FROM enclosures e WHERE e.article_id = a.id AND unicode_lower(COALESCE(e.mime_type, '')) LIKE ?)"
                .into(),
            vec![Value::Text("audio/%".into())],
        ),
        FilterPredicate::Saved(range) => {
            let mut parts = Vec::new();
            let mut binds = Vec::new();
            if let Some(from) = &range.from {
                parts.push(format!("{ARTICLE_TIME_EXPR} >= datetime('now', ?)"));
                binds.push(Value::Text(from.sqlite_modifier()));
            }
            if let Some(to) = &range.to {
                parts.push(format!("{ARTICLE_TIME_EXPR} <= datetime('now', ?)"));
                binds.push(Value::Text(to.sqlite_modifier()));
            }
            (format!("({})", parts.join(" AND ")), binds)
        }
        FilterPredicate::Triage(tf) => match tf {
            TriageFilter::MustRead => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status IN (?, ?))"
                    .into(),
                vec![Value::Text("high".into()), Value::Text("rescued".into())],
            ),
            TriageFilter::WorthReading | TriageFilter::Normal => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?)"
                    .into(),
                vec![Value::Text("normal".into())],
            ),
            TriageFilter::Skippable | TriageFilter::Low => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?)"
                    .into(),
                vec![Value::Text("low".into())],
            ),
            TriageFilter::Archived => (
                "(a.is_read = 1 AND EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?))"
                    .into(),
                vec![Value::Text("low".into())],
            ),
            TriageFilter::High => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?)"
                    .into(),
                vec![Value::Text("high".into())],
            ),
            TriageFilter::Rescued => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?)"
                    .into(),
                vec![Value::Text("rescued".into())],
            ),
            TriageFilter::Failed => (
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status = ?)"
                    .into(),
                vec![Value::Text("failed".into())],
            ),
            TriageFilter::Untriaged => (
                "NOT EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.status != 'failed')"
                    .into(),
                vec![],
            ),
        },
        FilterPredicate::Score(score) => (
            format!(
                "EXISTS (SELECT 1 FROM article_triage t WHERE t.article_id = a.id AND t.final_score IS NOT NULL AND t.final_score {} ?)",
                score.op.as_sql()
            ),
            vec![Value::Real(score.threshold_10)],
        ),
        FilterPredicate::Minutes(minutes) => match minutes {
            MinutesFilter::Compare { op, mins } => (
                format!(
                    "(a.reading_time_mins IS NOT NULL AND a.reading_time_mins {} ?)",
                    op.as_sql()
                ),
                vec![Value::Integer(*mins)],
            ),
            MinutesFilter::Range { min, max } => {
                let mut parts = vec!["a.reading_time_mins IS NOT NULL".to_string()];
                let mut binds = Vec::new();
                if let Some(lo) = min {
                    parts.push("a.reading_time_mins >= ?".into());
                    binds.push(Value::Integer(*lo));
                }
                if let Some(hi) = max {
                    parts.push("a.reading_time_mins <= ?".into());
                    binds.push(Value::Integer(*hi));
                }
                (format!("({})", parts.join(" AND ")), binds)
            }
        },
        FilterPredicate::Type(tf) => match tf {
            TypeFilter::Social => (
                "f.source_type IN (?, ?, ?, ?, ?, ?)".into(),
                vec![
                    Value::Text("mastodon".into()),
                    Value::Text("bluesky".into()),
                    Value::Text("reddit".into()),
                    Value::Text("x".into()),
                    Value::Text("xiaohongshu".into()),
                    Value::Text("kuaishou".into()),
                ],
            ),
            TypeFilter::Web => (
                "f.source_type IN (?, ?)".into(),
                vec![
                    Value::Text("web_clip".into()),
                    Value::Text("html_selector".into()),
                ],
            ),
            TypeFilter::Local => (
                "f.source_type = ?".into(),
                vec![Value::Text("local_document".into())],
            ),
            TypeFilter::Exact(src) => (
                "f.source_type = ?".into(),
                vec![Value::Text((*src).into())],
            ),
        },
        FilterPredicate::Author(author) => (
            "unicode_lower(COALESCE(a.author, '')) LIKE ? ESCAPE '\\'".into(),
            vec![Value::Text(format!(
                "%{}%",
                search::escape_like(&author.trim().to_lowercase())
            ))],
        ),
        FilterPredicate::Site(domain) => {
            let escaped = search::escape_like(domain);
            (
                "EXISTS (\
                    SELECT 1 FROM (\
                        SELECT CASE WHEN instr(h3, ':') > 0 THEN substr(h3, 1, instr(h3, ':') - 1) ELSE h3 END AS host \
                        FROM (\
                            SELECT CASE WHEN instr(h2, '#') > 0 THEN substr(h2, 1, instr(h2, '#') - 1) ELSE h2 END AS h3 \
                            FROM (\
                                SELECT CASE WHEN instr(h1, '?') > 0 THEN substr(h1, 1, instr(h1, '?') - 1) ELSE h1 END AS h2 \
                                FROM (\
                                    SELECT CASE WHEN instr(h0, '/') > 0 THEN substr(h0, 1, instr(h0, '/') - 1) ELSE h0 END AS h1 \
                                    FROM (\
                                        SELECT CASE WHEN instr(u, '://') > 0 THEN substr(u, instr(u, '://') + 3) ELSE u END AS h0 \
                                        FROM (\
                                            SELECT unicode_lower(a.url) AS u WHERE a.url IS NOT NULL AND a.url != '' \
                                            UNION ALL \
                                            SELECT unicode_lower(f.site_url) AS u WHERE f.site_url IS NOT NULL AND f.site_url != ''\
                                        )\
                                    )\
                                )\
                            )\
                        )\
                    ) \
                    WHERE host = ? OR host LIKE ? ESCAPE '\\'\
                )"
                .into(),
                vec![
                    Value::Text(domain.clone()),
                    Value::Text(format!("%.{}", escaped)),
                ],
            )
        }
    }
}

/// Split input into whitespace-separated tokens, respecting `"..."` and `'...'`
/// quotes (both standalone quoted terms and `op:"quoted value"`).
fn tokenize(input: &str) -> Result<Vec<String>, ParseError> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
        } else {
            match ch {
                '"' | '\'' => {
                    quote = Some(ch);
                }
                c if c.is_whitespace() => {
                    if !current.is_empty() {
                        tokens.push(std::mem::take(&mut current));
                    }
                }
                _ => current.push(ch),
            }
        }
    }

    if quote.is_some() {
        return Err(ParseError {
            message: "Unclosed quote in query".into(),
            invalid_token: current,
            suggestion: Some("Close matching quotes around values containing spaces".into()),
        });
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

/// Split `[-]<key>:<value>` if `<key>` is a non-empty ASCII alphabetic identifier.
fn split_operator(token: &str) -> Option<(bool, &str, String)> {
    let (negated, rest) = match token.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, token),
    };
    let (key, val) = rest.split_once(':')?;
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    Some((negated, key, val.to_string()))
}

const SUPPORTED_OPERATORS_HINT: &str = "Supported operators: state:, tag:, feed:, folder:, has:, saved:, triage:, score:, minutes:, type:, author:, site:/domain:";

fn operator_suggestion(key: &str) -> Option<String> {
    match key.to_ascii_lowercase().as_str() {
        "state" => Some("Use state:unread, state:read, state:starred, or state:read_later".into()),
        "tag" => Some("Example: tag:ai or -tag:digest".into()),
        "feed" => Some("Example: feed:\"Hacker News\"".into()),
        "folder" => Some("Example: folder:Tech".into()),
        "has" => Some(
            "Use has:highlights, has:notes, has:summary, has:fulltext, has:translated, or has:audio"
                .into(),
        ),
        "saved" => {
            Some("Use relative ranges like saved:7d.., saved:..24h, or saved:30d..7d".into())
        }
        "triage" => Some(
            "Use triage:must_read, triage:worth_reading, triage:skippable, triage:archived, triage:high, triage:normal, triage:low, triage:rescued, triage:failed, or triage:untriaged"
                .into(),
        ),
        "score" => Some(
            "Use score:>=80, score:>7.5, score:<=40, or score:=90 (supports 0-10 or 0-100 scale)"
                .into(),
        ),
        "minutes" => Some(
            "Use minutes:<=5, minutes:5..15, minutes:>=15, minutes:<5, minutes:=10, or -minutes:<5"
                .into(),
        ),
        "type" => Some(
            "Use type:rss, type:podcast, type:newsletter, type:youtube, type:social, type:web, or type:local"
                .into(),
        ),
        "author" => Some("Example: author:\"Paul Graham\"".into()),
        "site" | "domain" => Some("Example: site:paulgraham.com or -site:example.com".into()),
        _ => Some(SUPPORTED_OPERATORS_HINT.into()),
    }
}

fn parse_operator(key: &str, value: &str, raw: &str) -> Result<FilterPredicate, ParseError> {
    match key.to_ascii_lowercase().as_str() {
        "state" => match value.to_ascii_lowercase().as_str() {
            "unread" => Ok(FilterPredicate::State(StateFilter::Unread)),
            "read" => Ok(FilterPredicate::State(StateFilter::Read)),
            "starred" => Ok(FilterPredicate::State(StateFilter::Starred)),
            "read_later" | "readlater" | "read-later" => {
                Ok(FilterPredicate::State(StateFilter::ReadLater))
            }
            _ => Err(ParseError {
                message: format!("Unknown state value '{value}'"),
                invalid_token: raw.to_string(),
                suggestion: operator_suggestion("state"),
            }),
        },
        "tag" => Ok(FilterPredicate::Tag(value.to_string())),
        "feed" => Ok(FilterPredicate::Feed(value.to_string())),
        "folder" => Ok(FilterPredicate::Folder(value.to_string())),
        "has" => match value.to_ascii_lowercase().as_str() {
            "highlights" | "highlight" => Ok(FilterPredicate::Has(HasFilter::Highlights)),
            "notes" | "note" => Ok(FilterPredicate::Has(HasFilter::Notes)),
            "summary" => Ok(FilterPredicate::Has(HasFilter::Summary)),
            "fulltext" | "full_text" | "full-text" => Ok(FilterPredicate::Has(HasFilter::Fulltext)),
            "translated" | "translation" => Ok(FilterPredicate::Has(HasFilter::Translated)),
            "audio" => Ok(FilterPredicate::Has(HasFilter::Audio)),
            _ => Err(ParseError {
                message: format!("Unknown has value '{value}'"),
                invalid_token: raw.to_string(),
                suggestion: operator_suggestion("has"),
            }),
        },
        "saved" => parse_saved_range(value, raw).map(FilterPredicate::Saved),
        "triage" => match value.to_ascii_lowercase().as_str() {
            "must_read" | "must-read" | "mustread" => {
                Ok(FilterPredicate::Triage(TriageFilter::MustRead))
            }
            "worth_reading" | "worth-reading" | "worthreading" => {
                Ok(FilterPredicate::Triage(TriageFilter::WorthReading))
            }
            "skippable" => Ok(FilterPredicate::Triage(TriageFilter::Skippable)),
            "archived" => Ok(FilterPredicate::Triage(TriageFilter::Archived)),
            "high" => Ok(FilterPredicate::Triage(TriageFilter::High)),
            "normal" => Ok(FilterPredicate::Triage(TriageFilter::Normal)),
            "low" => Ok(FilterPredicate::Triage(TriageFilter::Low)),
            "rescued" => Ok(FilterPredicate::Triage(TriageFilter::Rescued)),
            "failed" => Ok(FilterPredicate::Triage(TriageFilter::Failed)),
            "untriaged" => Ok(FilterPredicate::Triage(TriageFilter::Untriaged)),
            _ => Err(ParseError {
                message: format!("Unknown triage value '{value}'"),
                invalid_token: raw.to_string(),
                suggestion: operator_suggestion("triage"),
            }),
        },
        "score" => parse_score_filter(value, raw).map(FilterPredicate::Score),
        "minutes" => parse_minutes_filter(value, raw).map(FilterPredicate::Minutes),
        "type" => parse_type_filter(value, raw).map(FilterPredicate::Type),
        "author" => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(ParseError {
                    message: "Missing value for operator 'author:'".into(),
                    invalid_token: raw.to_string(),
                    suggestion: operator_suggestion("author"),
                });
            }
            Ok(FilterPredicate::Author(trimmed.to_string()))
        }
        "site" | "domain" => parse_site_filter(value, raw).map(FilterPredicate::Site),
        _ => Err(ParseError {
            message: format!("Unknown operator '{key}:'"),
            invalid_token: raw.to_string(),
            suggestion: Some(SUPPORTED_OPERATORS_HINT.into()),
        }),
    }
}

fn parse_score_filter(value: &str, raw: &str) -> Result<ScoreFilter, ParseError> {
    let trimmed = value.trim();
    let (op, num_str) = if let Some(rest) = trimmed.strip_prefix(">=") {
        (ScoreOp::Gte, rest)
    } else if let Some(rest) = trimmed.strip_prefix("<=") {
        (ScoreOp::Lte, rest)
    } else if let Some(rest) = trimmed.strip_prefix('>') {
        (ScoreOp::Gt, rest)
    } else if let Some(rest) = trimmed.strip_prefix('<') {
        (ScoreOp::Lt, rest)
    } else if let Some(rest) = trimmed.strip_prefix('=') {
        (ScoreOp::Eq, rest)
    } else {
        (ScoreOp::Eq, trimmed)
    };
    let num_trimmed = num_str.trim();
    let parsed: f64 = num_trimmed.parse().map_err(|_| ParseError {
        message: format!("Invalid score value '{value}'"),
        invalid_token: raw.to_string(),
        suggestion: operator_suggestion("score"),
    })?;
    if !parsed.is_finite() || !(0.0..=100.0).contains(&parsed) {
        return Err(ParseError {
            message: format!("Score '{value}' must be between 0 and 100"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("score"),
        });
    }
    let threshold_10 = if parsed > 10.0 { parsed / 10.0 } else { parsed };
    Ok(ScoreFilter { op, threshold_10 })
}

fn parse_minutes_value(num_str: &str, raw: &str) -> Result<i64, ParseError> {
    let trimmed = num_str.trim();
    let parsed: i64 = trimmed.parse().map_err(|_| ParseError {
        message: format!("Invalid minutes value '{num_str}'"),
        invalid_token: raw.to_string(),
        suggestion: operator_suggestion("minutes"),
    })?;
    if !(0..=10_000).contains(&parsed) {
        return Err(ParseError {
            message: format!("Minutes '{num_str}' must be between 0 and 10000"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("minutes"),
        });
    }
    Ok(parsed)
}

fn parse_minutes_filter(value: &str, raw: &str) -> Result<MinutesFilter, ParseError> {
    let trimmed = value.trim();
    if let Some((left, right)) = trimmed.split_once("..") {
        let left_t = left.trim();
        let right_t = right.trim();
        if left_t.is_empty() && right_t.is_empty() {
            return Err(ParseError {
                message: "Empty minutes range '..'".into(),
                invalid_token: raw.to_string(),
                suggestion: operator_suggestion("minutes"),
            });
        }
        let min = if left_t.is_empty() {
            None
        } else {
            Some(parse_minutes_value(left_t, raw)?)
        };
        let max = if right_t.is_empty() {
            None
        } else {
            Some(parse_minutes_value(right_t, raw)?)
        };
        if let (Some(lo), Some(hi)) = (min, max) {
            if lo > hi {
                return Err(ParseError {
                    message: format!(
                        "Invalid minutes range '{value}': minimum cannot exceed maximum"
                    ),
                    invalid_token: raw.to_string(),
                    suggestion: Some("Example: minutes:5..15".into()),
                });
            }
        }
        return Ok(MinutesFilter::Range { min, max });
    }

    let (op, num_str) = if let Some(rest) = trimmed.strip_prefix(">=") {
        (ScoreOp::Gte, rest)
    } else if let Some(rest) = trimmed.strip_prefix("<=") {
        (ScoreOp::Lte, rest)
    } else if let Some(rest) = trimmed.strip_prefix('>') {
        (ScoreOp::Gt, rest)
    } else if let Some(rest) = trimmed.strip_prefix('<') {
        (ScoreOp::Lt, rest)
    } else if let Some(rest) = trimmed.strip_prefix('=') {
        (ScoreOp::Eq, rest)
    } else {
        (ScoreOp::Eq, trimmed)
    };
    let mins = parse_minutes_value(num_str, raw)?;
    Ok(MinutesFilter::Compare { op, mins })
}

fn parse_type_filter(value: &str, raw: &str) -> Result<TypeFilter, ParseError> {
    match value.trim().to_ascii_lowercase().as_str() {
        "social" => Ok(TypeFilter::Social),
        "web" => Ok(TypeFilter::Web),
        "local" => Ok(TypeFilter::Local),
        "rss" => Ok(TypeFilter::Exact("rss")),
        "youtube" => Ok(TypeFilter::Exact("youtube")),
        "podcast" => Ok(TypeFilter::Exact("podcast")),
        "newsletter" => Ok(TypeFilter::Exact("newsletter")),
        "mastodon" => Ok(TypeFilter::Exact("mastodon")),
        "bluesky" => Ok(TypeFilter::Exact("bluesky")),
        "reddit" => Ok(TypeFilter::Exact("reddit")),
        "x" => Ok(TypeFilter::Exact("x")),
        "xiaohongshu" => Ok(TypeFilter::Exact("xiaohongshu")),
        "kuaishou" => Ok(TypeFilter::Exact("kuaishou")),
        "rsshub" => Ok(TypeFilter::Exact("rsshub")),
        "html_selector" | "html-selector" => Ok(TypeFilter::Exact("html_selector")),
        "custom_script" | "custom-script" => Ok(TypeFilter::Exact("custom_script")),
        "ai_dedup" | "ai-dedup" => Ok(TypeFilter::Exact("ai_dedup")),
        "local_document" | "local-document" => Ok(TypeFilter::Exact("local_document")),
        "web_clip" | "web-clip" => Ok(TypeFilter::Exact("web_clip")),
        _ => Err(ParseError {
            message: format!("Unknown type value '{value}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("type"),
        }),
    }
}

fn parse_site_filter(value: &str, raw: &str) -> Result<String, ParseError> {
    let mut s = value.trim().to_ascii_lowercase();
    if let Some(idx) = s.find("://") {
        s = s[idx + 3..].to_string();
    }
    if let Some(idx) = s.find(['/', '?', '#', ':']) {
        s.truncate(idx);
    }
    let trimmed = s.trim_matches('.');
    let without_www = trimmed.strip_prefix("www.").unwrap_or(trimmed);
    let normalized = without_www.trim_matches('.');
    if normalized.is_empty()
        || normalized.chars().any(|c| c.is_whitespace())
        || !normalized.contains('.')
    {
        return Err(ParseError {
            message: format!("Invalid site domain '{value}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("site"),
        });
    }
    Ok(normalized.to_string())
}

fn parse_saved_range(value: &str, raw: &str) -> Result<SavedRange, ParseError> {
    let Some((left, right)) = value.split_once("..") else {
        // Also accept single shorthand `saved:7d` as `7d..`? No — require valid
        // range or reject `saved:abc` cleanly. Let's accept `7d..`, `..24h`, `30d..7d`.
        return Err(ParseError {
            message: format!("Invalid saved range '{value}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("saved"),
        });
    };
    if left.is_empty() && right.is_empty() {
        return Err(ParseError {
            message: "Empty saved range '..'".into(),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("saved"),
        });
    }
    let from = if left.is_empty() {
        None
    } else {
        Some(parse_duration(left, raw)?)
    };
    let to = if right.is_empty() {
        None
    } else {
        Some(parse_duration(right, raw)?)
    };
    if let (Some(f), Some(t)) = (&from, &to) {
        if f.minutes < t.minutes {
            return Err(ParseError {
                message: format!(
                    "Invalid saved range '{value}': start bound must be older than end bound"
                ),
                invalid_token: raw.to_string(),
                suggestion: Some(
                    "Example: saved:30d..7d (between 30 days ago and 7 days ago)".into(),
                ),
            });
        }
    }
    Ok(SavedRange { from, to })
}

fn parse_duration(spec: &str, raw: &str) -> Result<RelativeDuration, ParseError> {
    let s = spec.trim();
    let Some((split_idx, unit_ch)) = s.char_indices().next_back() else {
        return Err(ParseError {
            message: format!("Invalid duration '{spec}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("saved"),
        });
    };
    let num_part = &s[..split_idx];
    if num_part.is_empty() {
        return Err(ParseError {
            message: format!("Invalid duration '{spec}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("saved"),
        });
    }
    let amount: i64 = num_part.parse().map_err(|_| ParseError {
        message: format!("Invalid duration number in '{spec}'"),
        invalid_token: raw.to_string(),
        suggestion: operator_suggestion("saved"),
    })?;
    if amount <= 0 || amount > 36_500 {
        return Err(ParseError {
            message: format!("Duration out of range in '{spec}'"),
            invalid_token: raw.to_string(),
            suggestion: operator_suggestion("saved"),
        });
    }
    match unit_ch.to_ascii_lowercase() {
        'm' => Ok(RelativeDuration {
            amount,
            unit: "minutes",
            minutes: amount,
        }),
        'h' => Ok(RelativeDuration {
            amount,
            unit: "hours",
            minutes: amount.saturating_mul(60),
        }),
        'd' => Ok(RelativeDuration {
            amount,
            unit: "days",
            minutes: amount.saturating_mul(60 * 24),
        }),
        'w' => Ok(RelativeDuration {
            amount: amount.saturating_mul(7),
            unit: "days",
            minutes: amount.saturating_mul(60 * 24 * 7),
        }),
        _ => Err(ParseError {
            message: format!("Unknown duration unit '{unit_ch}' in '{spec}'"),
            invalid_token: raw.to_string(),
            suggestion: Some("Use m (minutes), h (hours), d (days), or w (weeks)".into()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::models::{ArticleQuery, SourceType};

    fn test_conn() -> Connection {
        let path = std::env::temp_dir().join(format!(
            "papr-saved-views-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = db::open(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        conn
    }

    #[test]
    fn parses_composable_query_with_negation_quotes_and_ranges() {
        let parsed = parse_query(
            r#"state:unread saved:7d.. -tag:digest feed:"Hacker News" folder:"AI Lab" has:highlights reasoning"#,
        )
        .unwrap();
        assert_eq!(parsed.terms.len(), 6);
        assert_eq!(parsed.free_text, vec!["reasoning"]);
        assert_eq!(
            parsed.terms[0],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::State(StateFilter::Unread),
            }
        );
        assert_eq!(
            parsed.terms[2],
            StructuredTerm {
                negated: true,
                predicate: FilterPredicate::Tag("digest".into()),
            }
        );
        assert_eq!(
            parsed.terms[3],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::Feed("Hacker News".into()),
            }
        );
        assert_eq!(
            parsed.terms[4],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::Folder("AI Lab".into()),
            }
        );
        assert_eq!(
            parsed.terms[5],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::Has(HasFilter::Highlights),
            }
        );
    }

    #[test]
    fn parses_all_saved_range_forms() {
        let p1 = parse_query("saved:7d..").unwrap();
        assert_eq!(
            p1.terms[0].predicate,
            FilterPredicate::Saved(SavedRange {
                from: Some(RelativeDuration {
                    amount: 7,
                    unit: "days",
                    minutes: 7 * 1440,
                }),
                to: None,
            })
        );

        let p2 = parse_query("saved:..24h").unwrap();
        assert_eq!(
            p2.terms[0].predicate,
            FilterPredicate::Saved(SavedRange {
                from: None,
                to: Some(RelativeDuration {
                    amount: 24,
                    unit: "hours",
                    minutes: 24 * 60,
                }),
            })
        );

        let p3 = parse_query("saved:30d..7d").unwrap();
        assert_eq!(
            p3.terms[0].predicate,
            FilterPredicate::Saved(SavedRange {
                from: Some(RelativeDuration {
                    amount: 30,
                    unit: "days",
                    minutes: 30 * 1440,
                }),
                to: Some(RelativeDuration {
                    amount: 7,
                    unit: "days",
                    minutes: 7 * 1440,
                }),
            })
        );
    }

    #[test]
    fn rejects_invalid_syntax_with_actionable_diagnostics() {
        let v_empty = validate_query("   ");
        assert!(!v_empty.valid);
        assert!(v_empty.error.is_some());

        let v_saved = validate_query("saved:abc");
        assert!(!v_saved.valid);
        assert_eq!(v_saved.invalid_token.as_deref(), Some("saved:abc"));
        assert!(v_saved.suggestion.is_some());

        let v_inverted = validate_query("saved:7d..30d");
        assert!(!v_inverted.valid);

        let v_unknown = validate_query("foo:bar");
        assert!(!v_unknown.valid);
        assert_eq!(v_unknown.invalid_token.as_deref(), Some("foo:bar"));

        let v_state = validate_query("state:archived");
        assert!(!v_state.valid);

        let v_has = validate_query("has:videos");
        assert!(!v_has.valid);

        let v_quote = validate_query(r#"feed:"unclosed"#);
        assert!(!v_quote.valid);
    }

    #[test]
    fn compiles_and_executes_all_operators_with_bound_parameters() {
        let conn = test_conn();
        let folder_id = db::folder_id_by_name(&conn, "Research").unwrap();
        let feed_id = db::insert_feed(
            &conn,
            "https://research.example.com/rss",
            None,
            "Anthropic Research",
            None,
            SourceType::Rss,
            Some(folder_id),
        )
        .unwrap();

        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, published_at, is_read, is_starred, read_later)
             VALUES (1, ?1, 'g1', 'Tracing Reasoning Circuits', 'Sparse autoencoders for reasoning', datetime('now', '-2 days'), 0, 1, 0),
                    (2, ?1, 'g2', 'Weekly Digest', 'Summary digest of links', datetime('now', '-2 days'), 0, 0, 1),
                    (3, ?1, 'g3', 'Old Reasoning Essay', 'Historic reasoning note', datetime('now', '-20 days'), 1, 0, 0)",
            [feed_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles_fts(rowid, title, body)
             SELECT id, title, body_text FROM articles",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tags(id, name) VALUES (1, 'ai'), (2, 'digest')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO article_tags(article_id, tag_id) VALUES (1, 1), (2, 2), (3, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO highlights(article_id, quote, note) VALUES (1, 'Sparse autoencoders', 'Key insight')",
            [],
        )
        .unwrap();

        // Ensure SQL injection payloads are strictly bound as parameters and never executed.
        let injection = r#"tag:"ai' OR 1=1 --""#;
        let compiled_inj = compile_to_sql(&conn, injection).unwrap();
        assert!(!compiled_inj.clauses.join(" ").contains("OR 1=1"));
        let (inj_total, _) = count_compiled(&conn, &compiled_inj).unwrap();
        assert_eq!(inj_total, 0);

        // Multi-operator + FTS5 free-text query
        let preview = preview_query(
            &conn,
            r#"state:unread saved:7d.. -tag:digest feed:"Anthropic" folder:Research has:highlights has:notes reasoning"#,
        )
        .unwrap();
        assert!(preview.validation.valid);
        assert_eq!(preview.total_count, 1);
        assert_eq!(preview.unread_count, 1);

        // Older range 30d..7d + state:read
        let old_preview = preview_query(&conn, "state:read saved:30d..7d tag:ai").unwrap();
        assert_eq!(old_preview.total_count, 1);
        assert_eq!(old_preview.unread_count, 0);

        // Save view and verify ArticleQuery::SavedView works in list_articles and article_index
        let view = db::create_saved_view(
            &conn,
            &crate::models::SavedViewInput {
                name: "Unread AI Research".into(),
                icon: Some("sparkle".into()),
                query_text: "state:unread saved:7d.. -tag:digest reasoning".into(),
                search_mode: Some("exact".into()),
                pinned: Some(true),
            },
        )
        .unwrap();

        let listed = db::list_articles(
            &conn,
            &ArticleQuery::SavedView(view.id),
            false,
            None,
            false,
            50,
            0,
        )
        .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, 1);

        let idx = db::article_index(
            &conn,
            &ArticleQuery::SavedView(view.id),
            false,
            false,
            1,
            None,
        )
        .unwrap();
        assert_eq!(idx, Some(0));

        let counts = db::list_pinned_saved_view_counts(&conn).unwrap();
        assert_eq!(counts.len(), 1);
        assert_eq!(counts[0].id, view.id);
        assert_eq!(counts[0].total_count, 1);
        assert_eq!(counts[0].unread_count, 1);
    }

    #[test]
    fn rejects_multibyte_utf8_duration_units_without_panicking() {
        for bad in ["saved:7天..", "saved:..3時", "saved:€..", "saved:天.."] {
            let res = validate_query(bad);
            assert!(!res.valid, "expected invalid for {bad}");
            assert!(res.error.is_some());
        }
    }

    #[test]
    fn enforces_max_query_length_and_token_count() {
        let too_long = "a".repeat(MAX_QUERY_LEN + 1);
        let v_long = validate_query(&too_long);
        assert!(!v_long.valid);
        assert!(v_long.error.as_deref().unwrap_or("").contains("length"));

        let too_many = (0..=MAX_QUERY_TOKENS)
            .map(|i| format!("tag:t{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        let v_tokens = validate_query(&too_many);
        assert!(!v_tokens.valid);
        assert!(v_tokens.error.as_deref().unwrap_or("").contains("terms"));
    }

    #[test]
    fn punctuation_only_free_text_matches_nothing() {
        let conn = test_conn();
        let feed_id = db::insert_feed(
            &conn,
            "https://p.example.com/rss",
            None,
            "Punct Feed",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, published_at, is_read)
             VALUES (1, ?1, 'p1', 'Normal Article', 'Body text', datetime('now'), 0)",
            [feed_id],
        )
        .unwrap();

        let compiled = compile_to_sql(&conn, "!@#$").unwrap();
        assert_eq!(compiled.clauses, vec!["1=0"]);
        let (total, unread) = count_compiled(&conn, &compiled).unwrap();
        assert_eq!((total, unread), (0, 0));

        let combined = preview_query(&conn, "state:unread !@#$").unwrap();
        assert_eq!(combined.total_count, 0);
        assert_eq!(combined.unread_count, 0);
    }

    #[test]
    fn supports_negated_numeric_feed_id_and_rfc3339_saved_ranges() {
        let conn = test_conn();
        let f1 = db::insert_feed(
            &conn,
            "https://one.example.com/rss",
            None,
            "Feed One",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f2 = db::insert_feed(
            &conn,
            "https://two.example.com/rss",
            None,
            "Feed Two",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();

        let recent_rfc3339: String = conn
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 days')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let old_rfc3339: String = conn
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-20 days')",
                [],
                |r| r.get(0),
            )
            .unwrap();

        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, published_at, is_read)
             VALUES (1, ?1, 'g1', 'Recent One', 'body', ?3, 0),
                    (2, ?2, 'g2', 'Recent Two', 'body', ?3, 0),
                    (3, ?2, 'g3', 'Old Two', 'body', ?4, 0)",
            rusqlite::params![f1, f2, recent_rfc3339, old_rfc3339],
        )
        .unwrap();

        let negated = preview_query(&conn, &format!("-feed:{f1} saved:7d..")).unwrap();
        assert!(negated.validation.valid);
        assert_eq!(negated.total_count, 1);

        let older = preview_query(&conn, "saved:30d..7d").unwrap();
        assert_eq!(older.total_count, 1);
    }

    #[test]
    fn folder_operator_matches_nested_subfolders_and_terminates_on_cycle() {
        let conn = test_conn();
        let tech = db::create_folder_with_parent(&conn, "Tech", None).unwrap();
        let lang = db::create_folder_with_parent(&conn, "Languages", Some(tech)).unwrap();
        let rust = db::create_folder_with_parent(&conn, "Rust", Some(lang)).unwrap();
        let other = db::create_folder_with_parent(&conn, "Other", None).unwrap();

        let f_rust = db::insert_feed(
            &conn,
            "https://rust.example/rss",
            None,
            "Rust Feed",
            None,
            SourceType::Rss,
            Some(rust),
        )
        .unwrap();
        let f_other = db::insert_feed(
            &conn,
            "https://other.example/rss",
            None,
            "Other Feed",
            None,
            SourceType::Rss,
            Some(other),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, is_read)
             VALUES (1, ?1, 'g1', 'Nested Rust', 'body', 0),
                    (2, ?2, 'g2', 'Unrelated', 'body', 0)",
            rusqlite::params![f_rust, f_other],
        )
        .unwrap();

        let res = preview_query(&conn, "folder:Tech").unwrap();
        assert!(res.validation.valid);
        assert_eq!(res.total_count, 1);

        // Inject a cycle (Tech -> Rust -> Languages -> Tech) and verify UNION terminates.
        conn.execute(
            "UPDATE folders SET parent_id = ?1 WHERE id = ?2",
            rusqlite::params![rust, tech],
        )
        .unwrap();
        let cyclic = preview_query(&conn, "folder:Tech").unwrap();
        assert!(cyclic.validation.valid);
        assert_eq!(cyclic.total_count, 1);
    }

    #[test]
    fn parses_new_operators_and_rejects_invalid_values() {
        let parsed = parse_query(
            r#"triage:must_read score:>=80 -score:<4.5 type:podcast author:"Paul Graham" site:paulgraham.com -domain:evil.org has:summary has:fulltext has:translation has:audio"#,
        )
        .unwrap();
        assert_eq!(parsed.terms.len(), 11);
        assert_eq!(
            parsed.terms[0].predicate,
            FilterPredicate::Triage(TriageFilter::MustRead)
        );
        assert_eq!(
            parsed.terms[1].predicate,
            FilterPredicate::Score(ScoreFilter {
                op: ScoreOp::Gte,
                threshold_10: 8.0,
            })
        );
        assert!(parsed.terms[2].negated);
        assert_eq!(
            parsed.terms[2].predicate,
            FilterPredicate::Score(ScoreFilter {
                op: ScoreOp::Lt,
                threshold_10: 4.5,
            })
        );
        assert_eq!(
            parsed.terms[3].predicate,
            FilterPredicate::Type(TypeFilter::Exact("podcast"))
        );
        assert_eq!(
            parsed.terms[4].predicate,
            FilterPredicate::Author("Paul Graham".into())
        );
        assert_eq!(
            parsed.terms[5].predicate,
            FilterPredicate::Site("paulgraham.com".into())
        );
        assert!(parsed.terms[6].negated);
        assert_eq!(
            parsed.terms[6].predicate,
            FilterPredicate::Site("evil.org".into())
        );
        assert_eq!(
            parsed.terms[7].predicate,
            FilterPredicate::Has(HasFilter::Summary)
        );
        assert_eq!(
            parsed.terms[8].predicate,
            FilterPredicate::Has(HasFilter::Fulltext)
        );
        assert_eq!(
            parsed.terms[9].predicate,
            FilterPredicate::Has(HasFilter::Translated)
        );
        assert_eq!(
            parsed.terms[10].predicate,
            FilterPredicate::Has(HasFilter::Audio)
        );

        // Score boundary normalization: 10 stays 10.0, 100 becomes 10.0, 0 stays 0.0
        assert_eq!(
            parse_query("score:>=10").unwrap().terms[0].predicate,
            FilterPredicate::Score(ScoreFilter {
                op: ScoreOp::Gte,
                threshold_10: 10.0,
            })
        );
        assert_eq!(
            parse_query("score:<=100").unwrap().terms[0].predicate,
            FilterPredicate::Score(ScoreFilter {
                op: ScoreOp::Lte,
                threshold_10: 10.0,
            })
        );
        assert_eq!(
            parse_query("score:=0").unwrap().terms[0].predicate,
            FilterPredicate::Score(ScoreFilter {
                op: ScoreOp::Eq,
                threshold_10: 0.0,
            })
        );

        // Invalid values return actionable errors + suggestions
        for bad in [
            "triage:unknown",
            "score:>=101",
            "score:<=-1",
            "score:abc",
            "score:NaN",
            "type:fax",
            "site:localhost",
            "domain:not a domain",
            "author:",
            "has:video",
        ] {
            let v = validate_query(bad);
            assert!(!v.valid, "expected invalid for {bad}");
            assert!(v.error.is_some(), "expected error message for {bad}");
            assert!(v.suggestion.is_some(), "expected suggestion for {bad}");
        }
    }

    #[test]
    fn executes_triage_score_type_author_site_and_has_extensions() {
        let conn = test_conn();
        let f_rss = db::insert_feed(
            &conn,
            "https://paulgraham.com/rss.xml",
            Some("https://paulgraham.com"),
            "Paul Graham Essays",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let f_pod = db::insert_feed(
            &conn,
            "https://pod.example.org/feed.xml",
            Some("https://pod.example.org"),
            "AI Podcast",
            None,
            SourceType::Podcast,
            None,
        )
        .unwrap();
        let f_social = db::insert_feed(
            &conn,
            "https://mastodon.social/@rust.rss",
            Some("https://mastodon.social"),
            "Rust Mastodon",
            None,
            SourceType::Mastodon,
            None,
        )
        .unwrap();
        let f_web = db::insert_feed(
            &conn,
            "https://evil.com/rss",
            Some("https://notpaulgraham.com"),
            "Lookalike Blog",
            None,
            SourceType::WebClip,
            None,
        )
        .unwrap();

        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, url, title, author, body_text, extracted_html, ai_summary, translated_html, published_at, is_read)
             VALUES
               (1, ?1, 'a1', 'https://www.paulgraham.com/superlinear.html', 'Superlinear Returns', 'Paul Graham', 'essay body', '<p>full</p>', 'Great summary', '<p>译文</p>', datetime('now', '-1 days'), 0),
               (2, ?2, 'a2', 'https://pod.example.org/ep1', 'Deep Learning Pod', 'Lex Host', 'podcast notes', NULL, 'Pod summary', NULL, datetime('now', '-2 days'), 0),
               (3, ?3, 'a3', 'https://mastodon.social/@rust/123', 'Rust 1.90', 'Rust Team', 'release', NULL, NULL, NULL, datetime('now', '-3 days'), 1),
               (4, ?4, 'a4', 'https://evil.com/a.paulgraham.com/fake', 'Fake PG', 'Impostor', 'spam', NULL, NULL, NULL, datetime('now', '-1 days'), 0)",
            rusqlite::params![f_rss, f_pod, f_social, f_web],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO enclosures(article_id, url, mime_type, length)
             VALUES (2, 'https://pod.example.org/ep1.mp3', 'audio/mpeg', 12345)",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO article_triage(article_id, status, final_score)
             VALUES (1, 'high', 8.8), (2, 'rescued', 8.5), (3, 'low', 2.5)",
            [],
        )
        .unwrap();

        // triage:must_read matches high + rescued (articles 1 & 2)
        assert_eq!(
            preview_query(&conn, "triage:must_read")
                .unwrap()
                .total_count,
            2
        );
        // triage:archived matches low + is_read = 1 (article 3)
        assert_eq!(
            preview_query(&conn, "triage:archived").unwrap().total_count,
            1
        );
        // triage:untriaged matches article 4
        assert_eq!(
            preview_query(&conn, "triage:untriaged")
                .unwrap()
                .total_count,
            1
        );
        // Negated triage
        assert_eq!(
            preview_query(&conn, "-triage:untriaged")
                .unwrap()
                .total_count,
            3
        );

        // score: 0-100 and 0-10 equivalence
        assert_eq!(preview_query(&conn, "score:>=85").unwrap().total_count, 2);
        assert_eq!(preview_query(&conn, "score:>8.5").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "score:<=40").unwrap().total_count, 1);
        assert_eq!(
            preview_query(&conn, "state:unread triage:must_read score:>=80 saved:7d..")
                .unwrap()
                .total_count,
            2
        );

        // type: exact + grouped (social, web)
        assert_eq!(
            preview_query(&conn, "type:podcast has:audio -state:read")
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(preview_query(&conn, "type:social").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "type:web").unwrap().total_count, 1);

        // author: case-insensitive + SQL injection safe
        assert_eq!(
            preview_query(&conn, r#"author:"paul graham""#)
                .unwrap()
                .total_count,
            1
        );
        let inj = compile_to_sql(&conn, r#"author:"' OR 1=1 --""#).unwrap();
        assert!(!inj.clauses.join(" ").contains("OR 1=1"));
        assert_eq!(count_compiled(&conn, &inj).unwrap().0, 0);

        // site:/domain: host boundary must match www.paulgraham.com, NOT notpaulgraham.com or evil.com/a.paulgraham.com
        assert_eq!(
            preview_query(&conn, "site:paulgraham.com")
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(
            preview_query(&conn, "domain:paulgraham.com")
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(
            preview_query(&conn, "-site:paulgraham.com")
                .unwrap()
                .total_count,
            3
        );

        // has: extensions
        assert_eq!(preview_query(&conn, "has:summary").unwrap().total_count, 2);
        assert_eq!(preview_query(&conn, "has:fulltext").unwrap().total_count, 1);
        assert_eq!(
            preview_query(&conn, "has:translated").unwrap().total_count,
            1
        );
        assert_eq!(
            preview_query(&conn, "has:translation").unwrap().total_count,
            1
        );
        assert_eq!(preview_query(&conn, "has:audio").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "-has:audio").unwrap().total_count, 3);

        // Failed triage rows are treated as untriaged, matching db::triage_condition.
        conn.execute(
            "INSERT INTO article_triage(article_id, status, final_score) VALUES (4, 'failed', NULL)",
            [],
        )
        .unwrap();
        assert_eq!(
            preview_query(&conn, "triage:untriaged")
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(
            preview_query(&conn, "-triage:untriaged")
                .unwrap()
                .total_count,
            3
        );
        assert_eq!(
            preview_query(&conn, "triage:failed").unwrap().total_count,
            1
        );
    }

    #[test]
    fn parse_and_execute_minutes_filter() {
        // Parse comparisons, closed/half-open ranges, and negation.
        let p = parse_query("minutes:<5 minutes:<=10 minutes:>15 minutes:>=20 minutes:=12 minutes:5..15 -minutes:<3").unwrap();
        assert_eq!(p.terms.len(), 7);
        assert_eq!(
            p.terms[0],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::Minutes(MinutesFilter::Compare {
                    op: ScoreOp::Lt,
                    mins: 5,
                }),
            }
        );
        assert_eq!(
            p.terms[5],
            StructuredTerm {
                negated: false,
                predicate: FilterPredicate::Minutes(MinutesFilter::Range {
                    min: Some(5),
                    max: Some(15),
                }),
            }
        );
        assert_eq!(
            p.terms[6],
            StructuredTerm {
                negated: true,
                predicate: FilterPredicate::Minutes(MinutesFilter::Compare {
                    op: ScoreOp::Lt,
                    mins: 3,
                }),
            }
        );

        // Validation errors.
        assert!(parse_query("minutes:").is_err());
        assert!(parse_query("minutes:abc").is_err());
        assert!(parse_query("minutes:..").is_err());
        assert!(parse_query("minutes:15..5").is_err());
        assert!(parse_query("minutes:-5").is_err());

        // Live SQLite execution including NULL handling & negation.
        let conn = test_conn();
        conn.execute(
            "INSERT INTO feeds(id, feed_url, title) VALUES (1, 'https://example.com/rss', 'Feed')",
            [],
        )
        .unwrap();
        for (guid, mins) in [
            ("a1", Some(3_i64)),
            ("a2", Some(5_i64)),
            ("a3", Some(10_i64)),
            ("a4", Some(20_i64)),
            ("a5", None),
        ] {
            conn.execute(
                "INSERT INTO articles(feed_id, guid, title, reading_time_mins) VALUES (1, ?1, ?1, ?2)",
                rusqlite::params![guid, mins],
            )
            .unwrap();
        }

        assert_eq!(preview_query(&conn, "minutes:<5").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "minutes:<=5").unwrap().total_count, 2);
        assert_eq!(preview_query(&conn, "minutes:>15").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "minutes:>=15").unwrap().total_count, 1);
        assert_eq!(preview_query(&conn, "minutes:=10").unwrap().total_count, 1);
        assert_eq!(
            preview_query(&conn, "minutes:5..15").unwrap().total_count,
            2
        );
        // Negation excludes only rows matching minutes:<5 (a1), keeping a2, a3, a4, and NULL a5.
        assert_eq!(preview_query(&conn, "-minutes:<5").unwrap().total_count, 4);
    }
}
