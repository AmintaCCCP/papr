//! Recurring AI briefing scheduler, bounded missed-day backfill, and retry
//! orchestration.
//!
//! Invoked asynchronously from [`crate::scheduler::spawn_scheduler`] after feed
//! refreshes so slow LLM calls never block feed polling. Every run:
//! - Respects single-flight locking (`AppState::briefing_scheduler_lock`) and
//!   yields when an interactive AI chat/briefing stream is active.
//! - Uses `ai_pipelines::run_briefing` so Papr's existing AI routing and daily
//!   budget limits apply unchanged.
//! - Claims `(schedule_id, scheduled_date)` idempotently in SQLite so retries
//!   and restarts never create duplicate briefings for the same date.
//! - Caps missed-day backfill to at most 7 dates per schedule, executing
//!   chronologically with a short delay between runs to avoid rate-limit spikes.

use crate::ai_pipelines::{self, BriefingOutcome, BriefingRequest};
use crate::briefing_delivery::dispatch_briefing_deliveries;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::models::{BriefingGap, BriefingRun, BriefingSchedule};
use crate::notify;
use crate::state::AppState;
use chrono::{
    Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc,
};
use std::collections::HashMap;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Maximum number of missed calendar days any schedule may backfill.
pub const MAX_BACKFILL_DAYS: i64 = 7;

/// Pacing pause between consecutive backfill runs to avoid LLM rate-limit spikes.
const BACKFILL_PACE_DELAY: Duration = Duration::from_secs(3);

/// A concrete `(schedule, scheduled_date, trigger_kind)` slot ready to execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PendingSlot {
    pub schedule_id: i64,
    pub scheduled_date: NaiveDate,
    pub trigger_kind: &'static str,
}

/// Parse `"HH:MM"` into a `NaiveTime`.
pub(crate) fn parse_time_of_day(raw: &str) -> Option<NaiveTime> {
    let mut parts = raw.trim().split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    NaiveTime::from_hms_opt(h, m, 0)
}

/// Whether `date` matches a schedule's cadence (`daily` matches every day;
/// `weekly` matches `day_of_week` where `0` = Sunday .. `6` = Saturday).
pub(crate) fn date_matches_cadence(schedule: &BriefingSchedule, date: NaiveDate) -> bool {
    match schedule.cadence.as_str() {
        "weekly" => {
            let target = schedule.day_of_week.unwrap_or(0).clamp(0, 6) as u32;
            date.weekday().num_days_from_sunday() == target
        }
        _ => true,
    }
}

/// Parse a schedule's SQLite UTC `created_at` (`YYYY-MM-DD HH:MM:SS`) into a
/// local calendar date so newly created schedules do not automatically backfill
/// days prior to their creation.
fn schedule_created_local_date(created_at: &str) -> Option<NaiveDate> {
    if let Ok(dt) = NaiveDateTime::parse_from_str(created_at.trim(), "%Y-%m-%d %H:%M:%S") {
        let utc_dt = Utc.from_utc_datetime(&dt);
        return Some(utc_dt.with_timezone(&Local).date_naive());
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(created_at.trim()) {
        return Some(dt.with_timezone(&Local).date_naive());
    }
    created_at
        .get(..10)
        .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
}

/// Compute all missed past slots (chronological, oldest first) and today's due
/// slot (if `now.time() >= target_time`) for one schedule.
///
/// - Past dates are bounded to `[today - backfill_days.clamp(0, 7) .. today - 1]`
///   and never earlier than `created_local_date` (when provided).
/// - Any date already present in `existing_statuses` (whether `succeeded`,
///   `running`, `failed`, or `skipped_empty`) is skipped so automatic ticks
///   never duplicate or infinite-loop on failed runs.
pub(crate) fn compute_due_and_missed_slots(
    schedule: &BriefingSchedule,
    now_local: NaiveDateTime,
    existing_statuses: &HashMap<String, String>,
    created_local_date: Option<NaiveDate>,
    include_backfill: bool,
) -> Vec<PendingSlot> {
    if !schedule.enabled {
        return Vec::new();
    }
    let Some(target_time) = parse_time_of_day(&schedule.time_of_day) else {
        return Vec::new();
    };
    let today = now_local.date();
    let mut slots = Vec::new();

    // 1. Missed past dates in chronological order (oldest -> newest).
    let lookback = schedule.backfill_days.clamp(0, MAX_BACKFILL_DAYS);
    if include_backfill && lookback > 0 {
        for offset in (1..=lookback).rev() {
            let date = today - ChronoDuration::days(offset);
            if let Some(created) = created_local_date {
                if date < created {
                    continue;
                }
            }
            if !date_matches_cadence(schedule, date) {
                continue;
            }
            let key = date.format("%Y-%m-%d").to_string();
            if existing_statuses.contains_key(&key) {
                continue;
            }
            slots.push(PendingSlot {
                schedule_id: schedule.id,
                scheduled_date: date,
                trigger_kind: "backfill",
            });
        }
    }

    // 2. Today's slot once local time reaches `target_time`.
    if date_matches_cadence(schedule, today) && now_local.time() >= target_time {
        let key = today.format("%Y-%m-%d").to_string();
        if !existing_statuses.contains_key(&key) {
            slots.push(PendingSlot {
                schedule_id: schedule.id,
                scheduled_date: today,
                trigger_kind: "scheduled",
            });
        }
    }

    slots
}

/// Convert a schedule's `(scheduled_date, time_of_day)` into an optional UTC
/// upper bound (`YYYY-MM-DD HH:MM:SS`) for historical backfill queries.
/// For today's live run, returns `None` so `tool_list_recent_articles` runs
/// against `'now'`.
fn backfill_until_utc(
    scheduled_date: NaiveDate,
    time_of_day: &str,
    today_local: NaiveDate,
) -> Option<String> {
    if scheduled_date >= today_local {
        return None;
    }
    let time = parse_time_of_day(time_of_day)
        .unwrap_or_else(|| NaiveTime::from_hms_opt(23, 59, 59).expect("valid constant time"));
    let naive_local = scheduled_date.and_time(time);
    let utc_dt = Local
        .from_local_datetime(&naive_local)
        .earliest()
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|| Utc.from_utc_datetime(&naive_local));
    Some(utc_dt.format("%Y-%m-%d %H:%M:%S").to_string())
}

/// Resolve a schedule's scope fields for `BriefingRequest`.
fn schedule_scope_args(schedule: &BriefingSchedule) -> (Option<i64>, Option<i64>, bool, bool) {
    match schedule.scope_kind.as_str() {
        "unread" => (None, None, true, false),
        "starred" => (None, None, false, true),
        "folder" => (schedule.folder_id, None, false, false),
        "feed" => (None, schedule.feed_id, false, false),
        _ => (None, None, false, false),
    }
}

/// Inspect all missed schedule dates within each enabled schedule's backfill
/// window (capped at 7 days, chronological order).
pub(crate) async fn list_missed_gaps(app: &AppHandle) -> AppResult<Vec<BriefingGap>> {
    let state = app.state::<AppState>();
    let now_local = Local::now().naive_local();
    state
        .db
        .read(move |conn| {
            let schedules = db::list_briefing_schedules(conn)?;
            let mut gaps = Vec::new();
            for s in schedules {
                if !s.enabled || s.backfill_days <= 0 {
                    continue;
                }
                let statuses = db::list_briefing_run_statuses_for_schedule(conn, s.id)?;
                let created = schedule_created_local_date(&s.created_at);
                let slots = compute_due_and_missed_slots(&s, now_local, &statuses, created, true);
                for slot in slots {
                    if slot.trigger_kind == "backfill" {
                        gaps.push(BriefingGap {
                            schedule_id: s.id,
                            schedule_name: s.name.clone(),
                            scheduled_date: slot.scheduled_date.format("%Y-%m-%d").to_string(),
                            scope_label: s.scope_label.clone(),
                            days: s.days,
                        });
                    }
                }
            }
            gaps.sort_by(|a, b| {
                a.scheduled_date
                    .cmp(&b.scheduled_date)
                    .then(a.schedule_id.cmp(&b.schedule_id))
            });
            Ok(gaps)
        })
        .await
}

/// Emit `"briefings-updated"` so open briefing views refresh history, runs, and
/// gap banners immediately.
fn emit_briefings_updated(
    app: &AppHandle,
    schedule_id: i64,
    scheduled_date: &str,
    briefing_id: Option<i64>,
    status: &str,
) {
    let _ = app.emit(
        "briefings-updated",
        serde_json::json!({
            "scheduleId": schedule_id,
            "scheduledDate": scheduled_date,
            "briefingId": briefing_id,
            "status": status,
        }),
    );
}

/// Execute one claimed schedule slot end-to-end: generate briefing via
/// `ai_pipelines::run_briefing`, record terminal status, emit UI event, send
/// desktop notification, and dispatch outbound webhooks/email outside SQLite
/// write transactions.
async fn execute_schedule_slot(
    app: &AppHandle,
    schedule: &BriefingSchedule,
    scheduled_date: NaiveDate,
    trigger_kind: &str,
    allow_retry: bool,
) -> AppResult<Option<BriefingRun>> {
    let state = app.state::<AppState>();
    let date_str = scheduled_date.format("%Y-%m-%d").to_string();
    let sid = schedule.id;
    let date_for_claim = date_str.clone();
    let trigger_owned = trigger_kind.to_string();

    let Some(run_id) = state
        .db
        .write(move |conn| {
            db::claim_briefing_run(conn, sid, &date_for_claim, &trigger_owned, allow_retry)
        })
        .await?
    else {
        return Ok(None);
    };

    emit_briefings_updated(app, sid, &date_str, None, "running");

    let (folder_id, feed_id, unread_only, starred_only) = schedule_scope_args(schedule);
    let today_local = Local::now().date_naive();
    let as_of_utc = backfill_until_utc(scheduled_date, &schedule.time_of_day, today_local);

    let req = BriefingRequest {
        days: schedule.days,
        folder_id,
        feed_id,
        unread_only,
        starred_only,
        scope_label: schedule.scope_label.clone(),
        bypass_budget_once: false,
        cancel: None,
        as_of_utc,
        schedule_id: Some(sid),
        scheduled_date: Some(date_str.clone()),
    };

    let outcome = ai_pipelines::run_briefing(app, req, |_tok| true).await;
    match outcome {
        Ok(BriefingOutcome::Saved(briefing)) => {
            let bid = briefing.id;
            let date_db = date_str.clone();
            state
                .db
                .write(move |conn| {
                    db::complete_briefing_run_success(conn, run_id, sid, &date_db, bid)
                })
                .await?;
            emit_briefings_updated(app, sid, &date_str, Some(bid), "succeeded");

            notify::notify_briefing_completed(app, &briefing.title, briefing.article_count, bid)
                .await;

            // Outbound delivery runs strictly outside SQLite write transactions.
            let delivery_logs = dispatch_briefing_deliveries(app, schedule, &briefing).await;
            if !delivery_logs.is_empty() {
                let logs_db = delivery_logs.clone();
                let _ = state
                    .db
                    .write(move |conn| {
                        db::update_briefing_run_delivery_logs(conn, run_id, &logs_db)
                    })
                    .await;
                emit_briefings_updated(app, sid, &date_str, Some(bid), "succeeded");
            }
        }
        Ok(BriefingOutcome::Incomplete) => {
            let reason = briefing_outcome_error_code(&BriefingOutcome::Incomplete)
                .unwrap_or("aiIncompleteResponse")
                .to_string();
            let date_db = date_str.clone();
            let reason_db = reason.clone();
            state
                .db
                .write(move |conn| {
                    db::complete_briefing_run_failure(
                        conn, run_id, sid, &date_db, "failed", &reason_db,
                    )
                })
                .await?;
            emit_briefings_updated(app, sid, &date_str, None, "failed");
            notify::notify_briefing_failed(app, &schedule.name, &reason).await;
        }
        Ok(outcome @ (BriefingOutcome::Empty | BriefingOutcome::Cancelled)) => {
            let reason = briefing_outcome_error_code(&outcome)
                .unwrap_or("aiEmptyResponse")
                .to_string();
            let date_db = date_str.clone();
            let reason_db = reason.clone();
            state
                .db
                .write(move |conn| {
                    db::complete_briefing_run_failure(
                        conn, run_id, sid, &date_db, "failed", &reason_db,
                    )
                })
                .await?;
            emit_briefings_updated(app, sid, &date_str, None, "failed");
            notify::notify_briefing_failed(app, &schedule.name, &reason).await;
        }
        Ok(BriefingOutcome::StreamError(e)) | Err(e) => {
            let err_str = e.to_string();
            let (status, should_notify) = if err_str.contains("noArticles") {
                ("skipped_empty", false)
            } else {
                ("failed", true)
            };
            let date_db = date_str.clone();
            let err_db = err_str.clone();
            state
                .db
                .write(move |conn| {
                    db::complete_briefing_run_failure(conn, run_id, sid, &date_db, status, &err_db)
                })
                .await?;
            emit_briefings_updated(app, sid, &date_str, None, status);
            if should_notify {
                notify::notify_briefing_failed(app, &schedule.name, &err_str).await;
            }
        }
    }

    state
        .db
        .read(move |conn| db::get_briefing_run(conn, run_id))
        .await
}

/// Map non-stream failure `BriefingOutcome` variants to standard i18n error codes
/// persisted in `briefing_runs.error_message` and `briefing_schedules.last_error`.
fn briefing_outcome_error_code(outcome: &BriefingOutcome) -> Option<&'static str> {
    match outcome {
        BriefingOutcome::Incomplete => Some("aiIncompleteResponse"),
        BriefingOutcome::Empty | BriefingOutcome::Cancelled => Some("aiEmptyResponse"),
        BriefingOutcome::Saved(_) | BriefingOutcome::StreamError(_) => None,
    }
}

/// Spawn a non-blocking background evaluation of all due briefing schedules
/// (and automatic missed-day backfill for schedules with `auto_backfill = true`).
/// Safe to call on every 60-second scheduler tick: bows out immediately if a
/// background briefing run is already active or if the user has an interactive
/// AI stream in flight.
pub fn spawn_due_briefings(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let Ok(_guard) = state.briefing_scheduler_lock.try_lock() else {
            return;
        };
        if state.has_active_interactive_ai_run() {
            log::debug!("deferring scheduled briefings while interactive AI run is active");
            return;
        }

        let now_local = Local::now().naive_local();
        let work: Vec<(BriefingSchedule, Vec<PendingSlot>)> = match state
            .db
            .read(move |conn| {
                let schedules = db::list_briefing_schedules(conn)?;
                let mut out = Vec::new();
                for s in schedules {
                    if !s.enabled {
                        continue;
                    }
                    let statuses = db::list_briefing_run_statuses_for_schedule(conn, s.id)?;
                    let created = schedule_created_local_date(&s.created_at);
                    let slots = compute_due_and_missed_slots(
                        &s,
                        now_local,
                        &statuses,
                        created,
                        s.auto_backfill,
                    );
                    if !slots.is_empty() {
                        out.push((s, slots));
                    }
                }
                Ok::<_, AppError>(out)
            })
            .await
        {
            Ok(w) => w,
            Err(e) => {
                log::warn!("failed to evaluate due briefing schedules: {e}");
                return;
            }
        };

        let mut backfill_executed = 0usize;
        for (schedule, slots) in work {
            for slot in slots {
                if state.has_active_interactive_ai_run() {
                    log::debug!("pausing background briefing queue for interactive AI run");
                    return;
                }
                if slot.trigger_kind == "backfill" && backfill_executed > 0 {
                    tokio::time::sleep(BACKFILL_PACE_DELAY).await;
                }
                match execute_schedule_slot(
                    &app,
                    &schedule,
                    slot.scheduled_date,
                    slot.trigger_kind,
                    false,
                )
                .await
                {
                    Ok(Some(_)) => {
                        if slot.trigger_kind == "backfill" {
                            backfill_executed += 1;
                        }
                    }
                    Ok(None) => {}
                    Err(e) => {
                        log::warn!(
                            "scheduled briefing {} for {} failed: {e}",
                            schedule.id,
                            slot.scheduled_date
                        );
                    }
                }
            }
        }
    });
}

/// Run bounded manual gap backfill (for all enabled schedules or one specific
/// `schedule_id`), returning the created/updated [`BriefingRun`] records.
pub(crate) async fn run_manual_backfill(
    app: &AppHandle,
    schedule_id: Option<i64>,
) -> AppResult<Vec<BriefingRun>> {
    let state = app.state::<AppState>();
    let _guard = state.briefing_scheduler_lock.lock().await;
    let now_local = Local::now().naive_local();

    let work: Vec<(BriefingSchedule, Vec<PendingSlot>)> = state
        .db
        .read(move |conn| {
            let schedules = db::list_briefing_schedules(conn)?;
            let mut out = Vec::new();
            for s in schedules {
                if !s.enabled || s.backfill_days <= 0 {
                    continue;
                }
                if let Some(target_sid) = schedule_id {
                    if s.id != target_sid {
                        continue;
                    }
                }
                let statuses = db::list_briefing_run_statuses_for_schedule(conn, s.id)?;
                let created = schedule_created_local_date(&s.created_at);
                let slots: Vec<PendingSlot> =
                    compute_due_and_missed_slots(&s, now_local, &statuses, created, true)
                        .into_iter()
                        .filter(|slot| slot.trigger_kind == "backfill")
                        .collect();
                if !slots.is_empty() {
                    out.push((s, slots));
                }
            }
            Ok::<_, AppError>(out)
        })
        .await?;

    let mut runs = Vec::new();
    for (schedule, slots) in work {
        for (idx, slot) in slots.into_iter().enumerate() {
            if idx > 0 {
                tokio::time::sleep(BACKFILL_PACE_DELAY).await;
            }
            if let Some(run) =
                execute_schedule_slot(app, &schedule, slot.scheduled_date, "backfill", false)
                    .await?
            {
                runs.push(run);
            }
        }
    }
    Ok(runs)
}

/// Retry one failed or skipped scheduled briefing run by `(schedule_id, scheduled_date)`.
pub(crate) async fn retry_briefing_run(
    app: &AppHandle,
    schedule_id: i64,
    scheduled_date: &str,
) -> AppResult<BriefingRun> {
    let date = NaiveDate::parse_from_str(scheduled_date.trim(), "%Y-%m-%d")
        .map_err(|_| AppError::other("invalid scheduled_date (expected YYYY-MM-DD)"))?;
    let state = app.state::<AppState>();
    let _guard = state.briefing_scheduler_lock.lock().await;
    let schedule = state
        .db
        .read(move |conn| db::get_briefing_schedule(conn, schedule_id))
        .await?
        .ok_or_else(|| AppError::other("briefing schedule not found"))?;

    execute_schedule_slot(app, &schedule, date, "manual_retry", true)
        .await?
        .ok_or_else(|| AppError::other("briefing slot already completed or running"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_schedule(
        cadence: &str,
        time: &str,
        dow: Option<i64>,
        backfill_days: i64,
    ) -> BriefingSchedule {
        BriefingSchedule {
            id: 1,
            name: "Morning".to_string(),
            cadence: cadence.to_string(),
            time_of_day: time.to_string(),
            day_of_week: dow,
            scope_kind: "unread".to_string(),
            folder_id: None,
            feed_id: None,
            scope_label: "Unread".to_string(),
            days: 1,
            enabled: true,
            backfill_days,
            auto_backfill: true,
            webhook_ids: Vec::new(),
            email_to: String::new(),
            last_run_at: None,
            last_run_date: None,
            last_status: None,
            last_error: None,
            created_at: "2026-01-01 00:00:00".to_string(),
            updated_at: "2026-01-01 00:00:00".to_string(),
        }
    }

    #[test]
    fn daily_due_only_after_target_time_and_skips_completed() {
        let sched = sample_schedule("daily", "07:30", None, 0);
        let before =
            NaiveDateTime::parse_from_str("2026-05-10 07:29:00", "%Y-%m-%d %H:%M:%S").unwrap();
        let at = NaiveDateTime::parse_from_str("2026-05-10 07:30:00", "%Y-%m-%d %H:%M:%S").unwrap();
        let created = NaiveDate::from_ymd_opt(2026, 5, 1);

        assert!(
            compute_due_and_missed_slots(&sched, before, &HashMap::new(), created, true).is_empty()
        );

        let due = compute_due_and_missed_slots(&sched, at, &HashMap::new(), created, true);
        assert_eq!(due.len(), 1);
        assert_eq!(
            due[0].scheduled_date,
            NaiveDate::from_ymd_opt(2026, 5, 10).unwrap()
        );
        assert_eq!(due[0].trigger_kind, "scheduled");

        // Once recorded (succeeded or failed), automatic tick skips it.
        let mut existing = HashMap::new();
        existing.insert("2026-05-10".to_string(), "succeeded".to_string());
        assert!(compute_due_and_missed_slots(&sched, at, &existing, created, true).is_empty());
    }

    #[test]
    fn missed_day_backfill_is_chronological_capped_at_7_and_skips_existing() {
        // Request 14 backfill days — must be clamped to MAX_BACKFILL_DAYS (7).
        let sched = sample_schedule("daily", "07:30", None, 14);
        let now =
            NaiveDateTime::parse_from_str("2026-05-10 08:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
        let created = NaiveDate::from_ymd_opt(2026, 4, 1);

        let mut existing = HashMap::new();
        existing.insert("2026-05-05".to_string(), "succeeded".to_string());

        let slots = compute_due_and_missed_slots(&sched, now, &existing, created, true);
        // 7 past days (May 3..May 9) minus May 5 = 6 backfill slots + May 10 scheduled = 7 total.
        let backfill_dates: Vec<String> = slots
            .iter()
            .filter(|s| s.trigger_kind == "backfill")
            .map(|s| s.scheduled_date.format("%Y-%m-%d").to_string())
            .collect();
        assert_eq!(
            backfill_dates,
            vec![
                "2026-05-03",
                "2026-05-04",
                "2026-05-06",
                "2026-05-07",
                "2026-05-08",
                "2026-05-09",
            ]
        );
        assert_eq!(slots.last().unwrap().trigger_kind, "scheduled");
        assert_eq!(
            slots.last().unwrap().scheduled_date,
            NaiveDate::from_ymd_opt(2026, 5, 10).unwrap()
        );
    }

    #[test]
    fn weekly_schedule_matches_configured_weekday_only() {
        // 2026-05-10 is Sunday (day_of_week = 0).
        let sched = sample_schedule("weekly", "19:00", Some(0), 7);
        let sunday_evening =
            NaiveDateTime::parse_from_str("2026-05-10 19:05:00", "%Y-%m-%d %H:%M:%S").unwrap();
        let created = NaiveDate::from_ymd_opt(2026, 4, 1);

        let slots =
            compute_due_and_missed_slots(&sched, sunday_evening, &HashMap::new(), created, true);
        // May 3 (previous Sunday) as backfill + May 10 (today) as scheduled.
        assert_eq!(slots.len(), 2);
        assert_eq!(
            slots[0].scheduled_date,
            NaiveDate::from_ymd_opt(2026, 5, 3).unwrap()
        );
        assert_eq!(slots[0].trigger_kind, "backfill");
        assert_eq!(
            slots[1].scheduled_date,
            NaiveDate::from_ymd_opt(2026, 5, 10).unwrap()
        );
        assert_eq!(slots[1].trigger_kind, "scheduled");
    }

    #[test]
    fn newly_created_schedule_does_not_backfill_days_before_creation() {
        let sched = sample_schedule("daily", "07:30", None, 3);
        let now =
            NaiveDateTime::parse_from_str("2026-05-10 14:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
        let created = NaiveDate::from_ymd_opt(2026, 5, 10);

        let slots = compute_due_and_missed_slots(&sched, now, &HashMap::new(), created, true);
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].trigger_kind, "scheduled");
        assert_eq!(
            slots[0].scheduled_date,
            NaiveDate::from_ymd_opt(2026, 5, 10).unwrap()
        );
    }

    #[test]
    fn briefing_outcome_error_codes_use_standard_i18n_keys() {
        assert_eq!(
            briefing_outcome_error_code(&BriefingOutcome::Incomplete),
            Some("aiIncompleteResponse")
        );
        assert_eq!(
            briefing_outcome_error_code(&BriefingOutcome::Empty),
            Some("aiEmptyResponse")
        );
        assert_eq!(
            briefing_outcome_error_code(&BriefingOutcome::Cancelled),
            Some("aiEmptyResponse")
        );
    }
}
