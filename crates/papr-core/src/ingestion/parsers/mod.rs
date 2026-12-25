//! Built-in feed parsers — papr's answer to RSSHub-style routes.
//!
//! A parser recognizes a class of URLs (e.g. `x.com/<user>`) and produces
//! feed data by talking to the site directly, without the site offering an
//! RSS document. Each parser is a module under [`self`], is switched on in
//! Settings → Parsers, and may carry its own credentials there.
//!
//! The registry is deliberately tiny: parser ids live in [`PARSER_IDS`], and
//! per-parser configuration persists as one JSON blob under the `parsers`
//! setting — the same shape/Trade-off as the `integrations` blob (plaintext
//! in the local SQLite settings table; the database never leaves the user's
//! machine). Feeds served by a parser are ordinary `feeds` rows whose
//! `source_type` names the parser's kind, excluded from the plain-HTTP
//! refresh queries and polled by a dedicated leg in `refresh_core` — the
//! exact pattern the newsletter sources already follow.

pub mod kuaishou;
pub mod transport;
pub mod x;
pub mod xiaohongshu;

use crate::db;
use crate::models::SourceType;
use rusqlite::Connection;
use serde::Deserialize;

/// The X (Twitter) parser's registry id.
pub const X: &str = "x";
/// The Xiaohongshu (RED) parser's registry id.
pub const XIAOHONGSHU: &str = "xiaohongshu";
/// The Kuaishou parser's registry id.
pub const KUAISHOU: &str = "kuaishou";

/// Every parser id papr ships, in settings-page display order.
pub const PARSER_IDS: &[&str] = &[X, XIAOHONGSHU, KUAISHOU];

/// `true` when `source_type` belongs to a built-in parser. Such feeds are
/// excluded from the plain-HTTP refresh / OPML-export / sync queries and are
/// handled by the parser leg instead. Grows with [`PARSER_IDS`] as new
/// parsers land.
pub fn is_parser_source_type(source_type: &str) -> bool {
    source_type == SourceType::X.as_str()
        || source_type == SourceType::Xiaohongshu.as_str()
        || source_type == SourceType::Kuaishou.as_str()
}

/// Default per-refresh cap on Xiaohongshu note-detail fetches when enabled.
pub const DEFAULT_XHS_MAX_DETAILS_PER_REFRESH: usize = 3;
/// Hard upper bound on Xiaohongshu note-detail fetches per refresh cycle.
pub const MAX_XHS_DETAILS_HARD_CAP: usize = 10;

/// Configuration of one parser, edited by the settings UI inside the `parsers`
/// blob. Only fields a parser needs are ever written; the rest stay absent.
#[derive(Debug, Clone, Default, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ParserConfig {
    pub enabled: bool,
    /// X: the `auth_token` session cookie.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
    /// X: the `ct0` CSRF cookie (sent back as `X-CSRF-Token`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ct0: Option<String>,
    /// Xiaohongshu / Kuaishou: the pasted `Cookie` header from a logged-in
    /// browser session. Kuaishou's live-api answers anonymous requests with
    /// the captcha gate, so there the cookie is required; xiaohongshu's SSR
    /// also only serves browser-fingerprinted clients anonymously — the
    /// cookie is the reliable path for both.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cookie: Option<String>,
    /// Xiaohongshu: whether to fetch full note detail pages in addition to
    /// profile cards. When absent it follows the cookie — on for a signed-in
    /// session, off for anonymous use (see [`Self::effective_fetch_details`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_details: Option<bool>,
    /// Xiaohongshu: maximum number of note detail pages fetched in a single
    /// refresh cycle when detail fetching is enabled. Defaults to 3 and is
    /// clamped to `0..=10`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_details_per_refresh: Option<usize>,
}

impl ParserConfig {
    /// Effective Xiaohongshu detail-fetch toggle. An explicit setting wins;
    /// absent, a configured cookie means the user is in signed-in mode —
    /// whose whole point is full note detail — while anonymous use stays on
    /// profile cards.
    pub fn effective_fetch_details(&self) -> bool {
        self.fetch_details.unwrap_or_else(|| {
            self.cookie
                .as_deref()
                .is_some_and(|cookie| !cookie.trim().is_empty())
        })
    }

    /// Effective per-refresh Xiaohongshu detail-fetch cap (defaults to 3,
    /// clamped to `0..=MAX_XHS_DETAILS_HARD_CAP`).
    pub fn effective_max_details_per_refresh(&self) -> usize {
        self.max_details_per_refresh
            .unwrap_or(DEFAULT_XHS_MAX_DETAILS_PER_REFRESH)
            .min(MAX_XHS_DETAILS_HARD_CAP)
    }
}

/// The whole `parsers` settings blob: one entry per parser id.
#[derive(Debug, Clone, Default, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct ParsersSettings {
    pub x: ParserConfig,
    pub xiaohongshu: ParserConfig,
    pub kuaishou: ParserConfig,
}

impl ParsersSettings {
    pub fn config(&self, id: &str) -> &ParserConfig {
        match id {
            X => &self.x,
            XIAOHONGSHU => &self.xiaohongshu,
            KUAISHOU => &self.kuaishou,
            _ => {
                debug_assert!(false, "unknown parser id {id}");
                // A static empty config keeps callers total on stale ids.
                static EMPTY: std::sync::LazyLock<ParserConfig> =
                    std::sync::LazyLock::new(ParserConfig::default);
                &EMPTY
            }
        }
    }
}

/// Read the `parsers` settings blob. A missing, empty or malformed value
/// degrades to the default (nothing enabled) rather than failing — the
/// settings UI owns the blob's shape and repairs it on the next save.
pub fn load_settings(conn: &Connection) -> ParsersSettings {
    db::get_setting(conn, "parsers")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Update only the `cookie` field for `id` inside the persisted `parsers` JSON
/// blob while preserving all other parsers and fields (including unknown future
/// keys written by the frontend).
pub fn set_parser_cookie(
    conn: &Connection,
    id: &str,
    cookie: Option<&str>,
) -> crate::error::AppResult<()> {
    let mut root: serde_json::Value = db::get_setting(conn, "parsers")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .filter(|v: &serde_json::Value| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));

    let root_obj = root
        .as_object_mut()
        .expect("root JSON value was normalized to an object");
    let entry = root_obj
        .entry(id.to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !entry.is_object() {
        *entry = serde_json::json!({});
    }
    let entry_obj = entry.as_object_mut().expect("parser entry is an object");
    match cookie.map(str::trim).filter(|c| !c.is_empty()) {
        Some(value) => {
            entry_obj.insert(
                "cookie".into(),
                serde_json::Value::String(value.to_string()),
            );
        }
        None => {
            entry_obj.remove("cookie");
        }
    }

    let serialized = serde_json::to_string(&root)
        .map_err(|e| crate::error::AppError::other(format!("serialize parsers setting: {e}")))?;
    db::set_setting(conn, "parsers", &serialized)?;
    Ok(())
}

/// `true` when parser `id` is switched on. Unknown ids are always off.
pub fn parser_enabled(conn: &Connection, id: &str) -> bool {
    load_settings(conn).config(id).enabled
}

/// The parser's `(auth_token, ct0)` pair, both non-empty. `None` when either
/// cookie is missing/blank — callers must treat credentials as required,
/// never fall back to an unauthenticated scrape.
pub fn x_credentials(conn: &Connection) -> Option<(String, String)> {
    let settings = load_settings(conn);
    let cfg = settings.config(X);
    let auth = cfg.auth_token.as_deref()?.trim();
    let ct0 = cfg.ct0.as_deref()?.trim();
    if auth.is_empty() || ct0.is_empty() {
        return None;
    }
    Some((auth.to_string(), ct0.to_string()))
}

/// A parser's pasted `Cookie` header value (xiaohongshu / kuaishou), trimmed.
/// `None` when absent or blank — callers treat that as "anonymous mode".
pub fn cookie_credentials(conn: &Connection, id: &str) -> Option<String> {
    let settings = load_settings(conn);
    let cfg = settings.config(id);
    let cookie = cfg.cookie.as_deref()?.trim();
    (!cookie.is_empty()).then(|| cookie.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        crate::db::test_conn()
    }

    #[test]
    fn missing_blob_means_default_settings() {
        let conn = conn();
        let settings = load_settings(&conn);
        assert!(!settings.x.enabled);
        assert!(!parser_enabled(&conn, X));
        assert!(x_credentials(&conn).is_none());
    }

    #[test]
    fn malformed_blob_degrades_to_default() {
        let conn = conn();
        db::set_setting(&conn, "parsers", "not json at all").unwrap();
        assert!(!parser_enabled(&conn, X));
        assert!(x_credentials(&conn).is_none());
    }

    #[test]
    fn blob_round_trips_enabled_and_credentials() {
        let conn = conn();
        db::set_setting(
            &conn,
            "parsers",
            r#"{"x":{"enabled":true,"authToken":"abc","ct0":"123"}}"#,
        )
        .unwrap();
        assert!(parser_enabled(&conn, X));
        assert_eq!(x_credentials(&conn), Some(("abc".into(), "123".into())));
    }

    #[test]
    fn blank_credential_fields_are_not_credentials() {
        let conn = conn();
        db::set_setting(
            &conn,
            "parsers",
            r#"{"x":{"enabled":true,"authToken":"  ","ct0":"123"}}"#,
        )
        .unwrap();
        assert!(x_credentials(&conn).is_none());
    }

    #[test]
    fn parser_source_type_matches_only_x() {
        assert!(is_parser_source_type("x"));
        assert!(is_parser_source_type("xiaohongshu"));
        assert!(is_parser_source_type("kuaishou"));
        assert!(!is_parser_source_type("rss"));
        assert!(!is_parser_source_type("newsletter"));
        assert!(!is_parser_source_type("rsshub"));
    }

    #[test]
    fn cookie_credentials_round_trip_and_blank_handling() {
        let conn = conn();
        assert!(cookie_credentials(&conn, XIAOHONGSHU).is_none());
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"cookie":" a=1; b=2 "}}"#,
        )
        .unwrap();
        assert_eq!(
            cookie_credentials(&conn, XIAOHONGSHU).as_deref(),
            Some("a=1; b=2")
        );
        // A blank cookie is not a credential; an unrelated parser stays empty.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"cookie":"   "},"kuaishou":{"enabled":true}}"#,
        )
        .unwrap();
        assert!(cookie_credentials(&conn, XIAOHONGSHU).is_none());
        assert!(cookie_credentials(&conn, KUAISHOU).is_none());
    }

    #[test]
    fn new_parser_configs_default_off() {
        let conn = conn();
        assert!(!parser_enabled(&conn, XIAOHONGSHU));
        assert!(!parser_enabled(&conn, KUAISHOU));
        db::set_setting(&conn, "parsers", "not json").unwrap();
        assert!(!parser_enabled(&conn, XIAOHONGSHU));
    }

    #[test]
    fn registry_and_db_source_type_lists_agree() {
        // The refresh leg filters by `db::PARSER_SOURCE_TYPES_IN`; the plain
        // HTTP queries exclude everything it names plus newsletter/rsshub.
        // A new parser registered in one place but not the other would either
        // never refresh or be fetched as a feed document — pin the two.
        let parser_ids: Vec<&str> = PARSER_IDS.to_vec();
        for id in parser_ids {
            assert!(
                db::PARSER_SOURCE_TYPES_IN.contains(format!("'{id}'").as_str()),
                "parser '{id}' missing from db::PARSER_SOURCE_TYPES_IN"
            );
            assert!(
                db::NON_HTTP_SOURCE_TYPES.contains(format!("'{id}'").as_str()),
                "parser '{id}' missing from db::NON_HTTP_SOURCE_TYPES"
            );
            assert!(
                is_parser_source_type(id),
                "registry id '{id}' is not a parser source type"
            );
        }
        // The SQL lists name no parser the registry does not know.
        for quoted in ["'x'", "'xiaohongshu'", "'kuaishou'"] {
            let id = quoted.trim_matches('\'');
            assert!(
                PARSER_IDS.contains(&id),
                "db list has unknown parser '{id}'"
            );
        }
    }

    #[test]
    fn xhs_detail_settings_default_safely_and_deserialize_legacy_blobs() {
        let conn = conn();
        // Legacy blob without fetchDetails / maxDetailsPerRefresh must still deserialize.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"cookie":"web_session=abc"}}"#,
        )
        .unwrap();
        let settings = load_settings(&conn);
        assert!(settings.xiaohongshu.enabled);
        assert_eq!(
            settings.xiaohongshu.cookie.as_deref(),
            Some("web_session=abc")
        );
        // Frontend-shaped blob: no `fetchDetails`, but a cookie is configured
        // — signed-in mode fetches note details, as it did before the field
        // existed (the lower cap and throttles still apply).
        assert!(settings.xiaohongshu.effective_fetch_details());
        assert_eq!(
            settings.xiaohongshu.effective_max_details_per_refresh(),
            DEFAULT_XHS_MAX_DETAILS_PER_REFRESH
        );

        // An explicit `false` keeps a signed-in session on profile cards.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"cookie":"web_session=abc","fetchDetails":false}}"#,
        )
        .unwrap();
        assert!(!load_settings(&conn).xiaohongshu.effective_fetch_details());

        // Anonymous use stays on profile cards.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"cookie":"   "}}"#,
        )
        .unwrap();
        assert!(!load_settings(&conn).xiaohongshu.effective_fetch_details());

        // Explicit values are respected and upper-clamped to MAX_XHS_DETAILS_HARD_CAP.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"fetchDetails":true,"maxDetailsPerRefresh":999}}"#,
        )
        .unwrap();
        let settings = load_settings(&conn);
        assert!(settings.xiaohongshu.effective_fetch_details());
        assert_eq!(
            settings.xiaohongshu.effective_max_details_per_refresh(),
            MAX_XHS_DETAILS_HARD_CAP
        );

        // Zero cap is respected.
        db::set_setting(
            &conn,
            "parsers",
            r#"{"xiaohongshu":{"enabled":true,"fetchDetails":true,"maxDetailsPerRefresh":0}}"#,
        )
        .unwrap();
        let settings = load_settings(&conn);
        assert_eq!(settings.xiaohongshu.effective_max_details_per_refresh(), 0);
    }

    #[test]
    fn set_parser_cookie_preserves_other_parsers_and_fields() {
        let conn = conn();
        db::set_setting(
            &conn,
            "parsers",
            r#"{"x":{"enabled":true,"authToken":"t1","ct0":"c1"},"xiaohongshu":{"enabled":true,"fetchDetails":true,"maxDetailsPerRefresh":2,"extraUiFlag":42}}"#,
        )
        .unwrap();

        set_parser_cookie(&conn, XIAOHONGSHU, Some(" web_session=xyz; a1=123 ")).unwrap();
        let settings = load_settings(&conn);
        assert_eq!(x_credentials(&conn), Some(("t1".into(), "c1".into())));
        assert!(settings.xiaohongshu.enabled);
        assert!(settings.xiaohongshu.effective_fetch_details());
        assert_eq!(settings.xiaohongshu.effective_max_details_per_refresh(), 2);
        assert_eq!(
            cookie_credentials(&conn, XIAOHONGSHU).as_deref(),
            Some("web_session=xyz; a1=123")
        );
        // Unknown frontend field survives untouched.
        let raw = db::get_setting(&conn, "parsers").unwrap().unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["xiaohongshu"]["extraUiFlag"], 42);

        // Clearing cookie removes only cookie, keeping enabled and settings.
        set_parser_cookie(&conn, XIAOHONGSHU, None).unwrap();
        assert!(cookie_credentials(&conn, XIAOHONGSHU).is_none());
        assert!(parser_enabled(&conn, XIAOHONGSHU));
    }
}
