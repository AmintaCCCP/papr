//! Composable query DSL parser, validator, and parameterized SQL compiler for
//! Saved Views (Smart Views).
//!
//! Supported operators (all support `-` negation prefix):
//! - `state:` (`unread`, `read`, `starred`, `read_later`)
//! - `tag:` (matches user `tags` and `article_ai_tags`, case-insensitive)
//! - `feed:` (matches `feeds.title` substring case-insensitively, or numeric feed id)
//! - `folder:` (matches `folders.name` substring case-insensitively, including
//!   descendant folders; matches individual folder names, not `Parent / Child` paths)
//! - `has:` (`highlights`, `notes`)
//! - `saved:` relative time ranges (`7d..`, `..24h`, `30d..7d`) against
//!   `COALESCE(a.published_at, a.fetched_at)`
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

/// Returns true when the input contains at least one structured DSL operator
/// token (used by CommandPalette to switch to DSL preview mode).
pub fn looks_like_dsl(input: &str) -> bool {
    let Ok(tokens) = tokenize(input) else {
        // Still treat partially typed operator syntax like `saved:` as DSL so
        // CommandPalette shows feedback rather than bogus FTS matches.
        return input.contains(':');
    };
    tokens.iter().any(|tok| split_operator(tok).is_some())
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
                suggestion: Some(
                    "Supported operators: state:, tag:, feed:, folder:, has:, saved:".into(),
                ),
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
                        Value::Text(format!("%{}%", escape_like(&trimmed.to_lowercase()))),
                    ],
                )
            } else {
                (
                    "unicode_lower(f.title) LIKE ? ESCAPE '\\'".into(),
                    vec![Value::Text(format!(
                        "%{}%",
                        escape_like(&trimmed.to_lowercase())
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
                escape_like(&folder.trim().to_lowercase())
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
    }
}

fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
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

fn operator_suggestion(key: &str) -> Option<String> {
    match key.to_ascii_lowercase().as_str() {
        "state" => Some("Use state:unread, state:read, state:starred, or state:read_later".into()),
        "tag" => Some("Example: tag:ai or -tag:digest".into()),
        "feed" => Some("Example: feed:\"Hacker News\"".into()),
        "folder" => Some("Example: folder:Tech".into()),
        "has" => Some("Use has:highlights or has:notes".into()),
        "saved" => {
            Some("Use relative ranges like saved:7d.., saved:..24h, or saved:30d..7d".into())
        }
        _ => Some("Supported operators: state:, tag:, feed:, folder:, has:, saved:".into()),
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
            _ => Err(ParseError {
                message: format!("Unknown has value '{value}'"),
                invalid_token: raw.to_string(),
                suggestion: operator_suggestion("has"),
            }),
        },
        "saved" => parse_saved_range(value, raw).map(FilterPredicate::Saved),
        _ => Err(ParseError {
            message: format!("Unknown operator '{key}:'"),
            invalid_token: raw.to_string(),
            suggestion: Some(
                "Supported operators: state:, tag:, feed:, folder:, has:, saved:".into(),
            ),
        }),
    }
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
}
