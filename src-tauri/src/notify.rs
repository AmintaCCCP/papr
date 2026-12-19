//! System notifications for new articles and the Dock unread badge.

use crate::db;
use crate::db::setting_flag as flag;
use crate::state::AppState;
use chrono::{Local, Timelike};
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

/// Apply a pre-fetched unread count to the Dock badge (or clear it when disabled).
pub fn apply_badge(app: &AppHandle, unread: i64, notify_badge: bool) {
    let count = if notify_badge { unread } else { 0 };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_badge_count(if count > 0 { Some(count) } else { None });
    }
}

/// Refresh the Dock badge to the unread count (or clear it when disabled).
pub async fn update_badge(app: &AppHandle) {
    let (unread, notify_badge) = {
        let state = app.state::<AppState>();
        state
            .db
            .read(|conn| {
                let enabled = flag(conn, "notify_badge", true);
                let unread = if enabled {
                    db::count_unread(conn).unwrap_or(0)
                } else {
                    0
                };
                (unread, enabled)
            })
            .await
    };
    apply_badge(app, unread, notify_badge);
}

/// Localised "new articles" notification body for the active UI language.
fn new_articles_body(lang: &str, count: usize) -> String {
    // Defaults to English — the app's fallback language — when unset.
    match lang {
        "zh" => format!("{count} 篇新文章"),
        "ja" => format!("新着記事 {count} 件"),
        _ => format!("{count} new article{}", if count == 1 { "" } else { "s" }),
    }
}

/// Localised "rule matched" notification body for the active UI language.
fn rule_match_body(lang: &str, titles: &[String]) -> String {
    let first = titles
        .first()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("New matching article");
    let extra = titles.len().saturating_sub(1);
    if extra == 0 {
        return first.to_string();
    }
    match lang {
        "zh" => format!("{first}（另有 {extra} 篇匹配）"),
        "ja" => format!("{first}（他 {extra} 件）"),
        _ => format!("{first} (+{extra} more)"),
    }
}

/// Check whether an OS notification should fire right now: skips when the main
/// window is focused, when `notify_enabled` is off, or during night DND hours.
/// Returns `(sound, lang)` when eligible.
async fn notification_prefs(app: &AppHandle) -> Option<(bool, String)> {
    // Skip the notification when the window is already focused — the new
    // articles just appear in the list; an OS notification would only
    // interrupt content the user is actively looking at.
    let focused = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    if focused {
        return None;
    }
    let state = app.state::<AppState>();
    state
        .db
        .read(|conn| {
            if !flag(conn, "notify_enabled", true) {
                return None;
            }
            if flag(conn, "notify_dnd_night", false) {
                let hour = Local::now().hour();
                if !(8..22).contains(&hour) {
                    return None;
                }
            }
            let lang = db::get_setting(conn, "language")
                .ok()
                .flatten()
                .unwrap_or_default();
            Some((flag(conn, "notify_sound", false), lang))
        })
        .await
}

/// Show a "new articles" notification, honouring the notification preferences
/// (enabled, sound, night do-not-disturb window).
pub async fn notify_new_articles(app: &AppHandle, count: usize) {
    if count == 0 {
        return;
    }
    let Some((sound, lang)) = notification_prefs(app).await else {
        return;
    };

    let mut builder = app
        .notification()
        .builder()
        .title("Papr")
        .body(new_articles_body(&lang, count));
    if sound {
        builder = builder.sound("default");
    }
    let _ = builder.show();
}

/// Show a desktop notification for articles matched by a `notify` rule,
/// obeying the same focus, `notify_enabled`, `notify_dnd_night`, and
/// `notify_sound` preferences as [`notify_new_articles`].
pub async fn notify_rule_matches(app: &AppHandle, titles: &[String]) {
    if titles.is_empty() {
        return;
    }
    let Some((sound, lang)) = notification_prefs(app).await else {
        return;
    };

    let mut builder = app
        .notification()
        .builder()
        .title("Papr")
        .body(rule_match_body(&lang, titles));
    if sound {
        builder = builder.sound("default");
    }
    let _ = builder.show();
}
