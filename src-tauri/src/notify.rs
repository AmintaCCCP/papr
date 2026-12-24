//! System notifications for new articles and the Dock unread badge.

use crate::db;
use crate::db::setting_flag as flag;
use crate::state::AppState;
use chrono::{Local, Timelike};
use tauri::{AppHandle, Emitter, Manager};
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

/// Localised briefing completion notification title & body.
fn briefing_completed_copy(lang: &str, title: &str, article_count: i64) -> (String, String) {
    let trimmed = title.trim();
    let label = if trimmed.is_empty() {
        "AI Briefing"
    } else {
        trimmed
    };
    match lang {
        "zh" => (
            "Papr · 简报已生成".to_string(),
            format!("{label}（共 {article_count} 篇文章）"),
        ),
        "ja" => (
            "Papr · ブリーフィング完了".to_string(),
            format!("{label}（{article_count} 件の記事）"),
        ),
        _ => (
            "Papr · Briefing ready".to_string(),
            format!(
                "{label} ({article_count} article{})",
                if article_count == 1 { "" } else { "s" }
            ),
        ),
    }
}

/// Localize standard AI briefing error codes for desktop notifications;
/// unknown or free-form reasons pass through unchanged.
fn localize_briefing_failure_reason(lang: &str, reason: &str) -> String {
    match (lang, reason.trim()) {
        ("zh", "aiIncompleteResponse") => "AI 响应在完成前中断，请重试".to_string(),
        ("ja", "aiIncompleteResponse") => {
            "AI の応答が途中で途切れました。もう一度お試しください".to_string()
        }
        (_, "aiIncompleteResponse") => {
            "AI response was cut off before completion — please try again".to_string()
        }
        ("zh", "aiEmptyResponse") => "服务商返回了空摘要——请检查模型与提示词".to_string(),
        ("ja", "aiEmptyResponse") => {
            "プロバイダが空の要約を返しました — モデルとプロンプトを確認してください".to_string()
        }
        (_, "aiEmptyResponse") => {
            "The provider returned an empty summary — check the model and prompt".to_string()
        }
        (_, other) => other.to_string(),
    }
}

/// Localised briefing failure notification title & body (redacted reason).
fn briefing_failed_copy(lang: &str, schedule_name: &str, reason: &str) -> (String, String) {
    let trimmed = schedule_name.trim();
    let name = if trimmed.is_empty() {
        "Scheduled briefing"
    } else {
        trimmed
    };
    let localized = localize_briefing_failure_reason(lang, reason);
    let short_reason: String = localized.chars().take(120).collect();
    match lang {
        "zh" => (
            "Papr · 定时简报失败".to_string(),
            if short_reason.is_empty() {
                format!("{name} 生成失败，点击查看并重试")
            } else {
                format!("{name}：{short_reason}")
            },
        ),
        "ja" => (
            "Papr · 定時ブリーフィング失敗".to_string(),
            if short_reason.is_empty() {
                format!("{name} の生成に失敗しました")
            } else {
                format!("{name}: {short_reason}")
            },
        ),
        _ => (
            "Papr · Briefing failed".to_string(),
            if short_reason.is_empty() {
                format!("{name} failed — open Papr to retry")
            } else {
                format!("{name}: {short_reason}")
            },
        ),
    }
}

/// Check notification preferences for scheduled briefings: skips when the main
/// window is focused, when `notify_enabled` or `notify_briefing` is off, or
/// during night DND hours.
async fn briefing_notification_prefs(app: &AppHandle) -> Option<(bool, String)> {
    let (sound, lang) = notification_prefs(app).await?;
    let state = app.state::<AppState>();
    let allowed = state
        .db
        .read(|conn| flag(conn, "notify_briefing", true))
        .await;
    if !allowed {
        return None;
    }
    Some((sound, lang))
}

/// Focus the main window and navigate to the AI Briefing view (optionally
/// selecting a specific `briefing_id`).
pub fn focus_briefing_view(app: &AppHandle, briefing_id: Option<i64>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let _ = app.emit(
        "open-briefing",
        serde_json::json!({ "briefingId": briefing_id }),
    );
}

/// Show a desktop notification when a scheduled or backfill briefing succeeds,
/// honouring window focus, `notify_enabled`, `notify_briefing`,
/// `notify_dnd_night`, and `notify_sound`.
pub async fn notify_briefing_completed(
    app: &AppHandle,
    title: &str,
    article_count: i64,
    briefing_id: i64,
) {
    let Some((sound, lang)) = briefing_notification_prefs(app).await else {
        return;
    };
    let (notif_title, notif_body) = briefing_completed_copy(&lang, title, article_count);
    let mut builder = app
        .notification()
        .builder()
        .title(&notif_title)
        .body(&notif_body)
        .extra("route", "briefing")
        .extra("briefingId", briefing_id.to_string());
    if sound {
        builder = builder.sound("default");
    }
    let _ = builder.show();
}

/// Show a desktop notification when a scheduled or backfill briefing fails
/// (e.g. AI provider error or budget cap), honouring window focus,
/// `notify_enabled`, `notify_briefing`, `notify_dnd_night`, and `notify_sound`.
pub async fn notify_briefing_failed(app: &AppHandle, schedule_name: &str, reason: &str) {
    let Some((sound, lang)) = briefing_notification_prefs(app).await else {
        return;
    };
    let (notif_title, notif_body) = briefing_failed_copy(&lang, schedule_name, reason);
    let mut builder = app
        .notification()
        .builder()
        .title(&notif_title)
        .body(&notif_body)
        .extra("route", "briefing");
    if sound {
        builder = builder.sound("default");
    }
    let _ = builder.show();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn briefing_completed_copy_is_localized() {
        let (t_en, b_en) = briefing_completed_copy("en", "Unread · 1d", 1);
        assert_eq!(t_en, "Papr · Briefing ready");
        assert_eq!(b_en, "Unread · 1d (1 article)");

        let (_, b_en_plural) = briefing_completed_copy("en", "Unread · 1d", 5);
        assert_eq!(b_en_plural, "Unread · 1d (5 articles)");

        let (t_zh, b_zh) = briefing_completed_copy("zh", "未读 · 1d", 8);
        assert!(t_zh.contains("简报已生成"));
        assert!(b_zh.contains("8"));

        let (t_ja, b_ja) = briefing_completed_copy("ja", "未読 · 1d", 3);
        assert!(t_ja.contains("ブリーフィング完了"));
        assert!(b_ja.contains("3"));
    }

    #[test]
    fn briefing_failed_copy_is_localized_and_bounded() {
        let long_err = "x".repeat(250);
        let (t_en, b_en) = briefing_failed_copy("en", "Morning Digest", &long_err);
        assert_eq!(t_en, "Papr · Briefing failed");
        assert!(b_en.starts_with("Morning Digest: "));
        assert!(b_en.chars().count() < 150);

        let (t_zh, _) = briefing_failed_copy("zh", "晨报", "budget exceeded");
        assert!(t_zh.contains("定时简报失败"));

        let (t_ja, _) = briefing_failed_copy("ja", "朝刊", "budget exceeded");
        assert!(t_ja.contains("定時ブリーフィング失敗"));
    }

    #[test]
    fn briefing_failed_copy_localizes_standard_ai_error_codes() {
        let (_, b_en_inc) = briefing_failed_copy("en", "Morning Digest", "aiIncompleteResponse");
        assert!(b_en_inc.contains("cut off before completion"));
        assert!(!b_en_inc.contains("aiIncompleteResponse"));

        let (_, b_zh_inc) = briefing_failed_copy("zh", "晨报", "aiIncompleteResponse");
        assert!(b_zh_inc.contains("中断"));
        assert!(!b_zh_inc.contains("aiIncompleteResponse"));

        let (_, b_ja_empty) = briefing_failed_copy("ja", "朝刊", "aiEmptyResponse");
        assert!(b_ja_empty.contains("空の要約"));
        assert!(!b_ja_empty.contains("aiEmptyResponse"));
    }
}
