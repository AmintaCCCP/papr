//! Self-contained pure-Rust FSRS-4.5 spaced repetition scheduler for highlights.
//!
//! Computes next review intervals, stability, difficulty, and card state transitions
//! for `Again`, `Hard`, `Good`, and `Easy` ratings with zero external runtime dependencies.

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use std::str::FromStr;

/// Default FSRS-4.5 parameter weights (17 parameters).
const W: [f64; 17] = [
    0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234, 1.616, 0.1544, 1.0824, 1.9813,
    0.0953, 0.2975, 2.2042, 0.2407, 2.9466,
];

/// Power forgetting curve constants (FSRS-4.5).
const DECAY: f64 = -0.5;
const FACTOR: f64 = 19.0 / 81.0;

/// Target recall probability at review time.
pub const DEFAULT_RETENTION: f64 = 0.9;

/// Short re-learning delay for an `Again` rating (10 minutes).
const AGAIN_DELAY_MINUTES: i64 = 10;

/// Maximum scheduled interval in days (10 years).
const MAX_INTERVAL_DAYS: f64 = 3650.0;

/// User recall rating for a highlight review.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rating {
    Again = 1,
    Hard = 2,
    Good = 3,
    Easy = 4,
}

impl Rating {
    pub fn as_f64(self) -> f64 {
        match self {
            Rating::Again => 1.0,
            Rating::Hard => 2.0,
            Rating::Good => 3.0,
            Rating::Easy => 4.0,
        }
    }
}

impl FromStr for Rating {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "again" | "1" => Ok(Rating::Again),
            "hard" | "2" => Ok(Rating::Hard),
            "good" | "3" => Ok(Rating::Good),
            "easy" | "4" => Ok(Rating::Easy),
            other => Err(format!("invalid FSRS rating: {other}")),
        }
    }
}

/// FSRS card lifecycle state stored in SQLite (`highlights.state`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CardState {
    #[default]
    New,
    Learning,
    Review,
    Relearning,
}

impl CardState {
    pub fn as_str(self) -> &'static str {
        match self {
            CardState::New => "new",
            CardState::Learning => "learning",
            CardState::Review => "review",
            CardState::Relearning => "relearning",
        }
    }

    pub fn from_db(s: Option<&str>) -> Self {
        match s.unwrap_or("new") {
            "learning" => CardState::Learning,
            "review" => CardState::Review,
            "relearning" => CardState::Relearning,
            _ => CardState::New,
        }
    }
}

/// Current FSRS state of a highlight prior to a review.
#[derive(Debug, Clone, Default)]
pub struct FsrsState {
    pub stability: Option<f64>,
    pub difficulty: Option<f64>,
    pub reps: i64,
    pub lapses: i64,
    pub state: CardState,
    pub last_reviewed_at: Option<DateTime<Utc>>,
}

/// Computed FSRS state after applying a review rating.
#[derive(Debug, Clone, PartialEq)]
pub struct ScheduleOutcome {
    pub stability: f64,
    pub difficulty: f64,
    pub reps: i64,
    pub lapses: i64,
    pub state: CardState,
    /// Scheduled interval in days (fractional for sub-day relearning delays).
    pub interval_days: f64,
    pub last_reviewed_at: DateTime<Utc>,
    pub due_at: DateTime<Utc>,
}

/// Preview of next review intervals (in days, fractional for sub-day delays)
/// for all four FSRS ratings.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewIntervalPreview {
    pub again_days: f64,
    pub hard_days: f64,
    pub good_days: f64,
    pub easy_days: f64,
}

/// Compute interval previews for all four ratings without mutating state.
pub fn preview_intervals(current: &FsrsState, now: DateTime<Utc>) -> ReviewIntervalPreview {
    ReviewIntervalPreview {
        again_days: schedule(current, Rating::Again, now).interval_days,
        hard_days: schedule(current, Rating::Hard, now).interval_days,
        good_days: schedule(current, Rating::Good, now).interval_days,
        easy_days: schedule(current, Rating::Easy, now).interval_days,
    }
}

fn clamp_difficulty(d: f64) -> f64 {
    d.clamp(1.0, 10.0)
}

fn initial_stability(rating: Rating) -> f64 {
    let idx = match rating {
        Rating::Again => 0,
        Rating::Hard => 1,
        Rating::Good => 2,
        Rating::Easy => 3,
    };
    W[idx].max(0.1)
}

fn initial_difficulty(rating: Rating) -> f64 {
    clamp_difficulty(W[4] - (rating.as_f64() - 3.0) * W[5])
}

/// Power forgetting curve retrievability R(t, S).
pub fn retrievability(elapsed_days: f64, stability: f64) -> f64 {
    let t = elapsed_days.max(0.0);
    let s = stability.max(0.1);
    (1.0 + FACTOR * t / s).powf(DECAY)
}

/// Optimal interval in days for stability `s` and desired retention `r`.
fn next_interval_days(stability: f64, desired_retention: f64) -> f64 {
    let r = desired_retention.clamp(0.7, 0.99);
    let raw = (stability / FACTOR) * (r.powf(1.0 / DECAY) - 1.0);
    raw.round().clamp(1.0, MAX_INTERVAL_DAYS)
}

fn next_difficulty(d: f64, rating: Rating) -> f64 {
    let next_d = d - W[6] * (rating.as_f64() - 3.0);
    let d0_good = initial_difficulty(Rating::Good);
    clamp_difficulty(W[7] * d0_good + (1.0 - W[7]) * next_d)
}

fn next_recall_stability(d: f64, s: f64, r: f64, rating: Rating) -> f64 {
    let hard_penalty = if rating == Rating::Hard { W[15] } else { 1.0 };
    let easy_bonus = if rating == Rating::Easy { W[16] } else { 1.0 };
    let growth = W[8].exp()
        * (11.0 - d)
        * s.powf(-W[9])
        * (((1.0 - r) * W[10]).exp() - 1.0)
        * hard_penalty
        * easy_bonus;
    (s * (growth + 1.0)).max(0.1)
}

fn next_forget_stability(d: f64, s: f64, r: f64) -> f64 {
    let sf = W[11] * d.powf(-W[12]) * ((s + 1.0).powf(W[13]) - 1.0) * ((1.0 - r) * W[14]).exp();
    sf.min(s).max(0.1)
}

/// Schedule the next review for a highlight given its current [`FsrsState`],
/// the user's [`Rating`], and the current UTC timestamp `now`.
pub fn schedule(current: &FsrsState, rating: Rating, now: DateTime<Utc>) -> ScheduleOutcome {
    let is_first_review = current.state == CardState::New
        || current.stability.is_none()
        || current.difficulty.is_none();

    if is_first_review {
        let s = initial_stability(rating);
        let d = initial_difficulty(rating);
        let (next_state, interval_days, due_at, lapses) = match rating {
            Rating::Again => (
                CardState::Learning,
                (AGAIN_DELAY_MINUTES as f64) / (24.0 * 60.0),
                now + Duration::minutes(AGAIN_DELAY_MINUTES),
                current.lapses,
            ),
            Rating::Hard => {
                let days = next_interval_days(s, DEFAULT_RETENTION).max(1.0);
                (
                    CardState::Review,
                    days,
                    now + Duration::days(days as i64),
                    current.lapses,
                )
            }
            Rating::Good => {
                let days = next_interval_days(s, DEFAULT_RETENTION).max(1.0);
                (
                    CardState::Review,
                    days,
                    now + Duration::days(days as i64),
                    current.lapses,
                )
            }
            Rating::Easy => {
                let days = next_interval_days(s, DEFAULT_RETENTION).max(4.0);
                (
                    CardState::Review,
                    days,
                    now + Duration::days(days as i64),
                    current.lapses,
                )
            }
        };

        return ScheduleOutcome {
            stability: s,
            difficulty: d,
            reps: current.reps + 1,
            lapses,
            state: next_state,
            interval_days,
            last_reviewed_at: now,
            due_at,
        };
    }

    let prev_s = current
        .stability
        .unwrap_or_else(|| initial_stability(Rating::Good))
        .max(0.1);
    let prev_d = clamp_difficulty(
        current
            .difficulty
            .unwrap_or_else(|| initial_difficulty(Rating::Good)),
    );
    let elapsed_days = current
        .last_reviewed_at
        .map(|prev| ((now - prev).num_seconds().max(0) as f64) / 86_400.0)
        .unwrap_or(0.0);
    let r = retrievability(elapsed_days, prev_s);
    let new_d = next_difficulty(prev_d, rating);

    match rating {
        Rating::Again => {
            let new_s = next_forget_stability(prev_d, prev_s, r);
            let next_lapses = if current.state == CardState::Review {
                current.lapses + 1
            } else {
                current.lapses
            };
            ScheduleOutcome {
                stability: new_s,
                difficulty: new_d,
                reps: current.reps + 1,
                lapses: next_lapses,
                state: CardState::Relearning,
                interval_days: (AGAIN_DELAY_MINUTES as f64) / (24.0 * 60.0),
                last_reviewed_at: now,
                due_at: now + Duration::minutes(AGAIN_DELAY_MINUTES),
            }
        }
        Rating::Hard | Rating::Good | Rating::Easy => {
            let new_s = next_recall_stability(prev_d, prev_s, r, rating);
            let mut days = next_interval_days(new_s, DEFAULT_RETENTION);

            // Preserve strict monotonic ordering across Hard <= Good <= Easy.
            if rating == Rating::Good {
                let hard_s = next_recall_stability(prev_d, prev_s, r, Rating::Hard);
                let hard_days = next_interval_days(hard_s, DEFAULT_RETENTION);
                days = days.max(hard_days);
            } else if rating == Rating::Easy {
                let good_s = next_recall_stability(prev_d, prev_s, r, Rating::Good);
                let good_days = next_interval_days(good_s, DEFAULT_RETENTION);
                days = days.max(good_days + 1.0).min(MAX_INTERVAL_DAYS);
            }

            ScheduleOutcome {
                stability: new_s,
                difficulty: new_d,
                reps: current.reps + 1,
                lapses: current.lapses,
                state: CardState::Review,
                interval_days: days,
                last_reviewed_at: now,
                due_at: now + Duration::days(days as i64),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn t0() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 22, 9, 0, 0).unwrap()
    }

    #[test]
    fn first_review_intervals_are_monotonic() {
        let now = t0();
        let state = FsrsState::default();
        let again = schedule(&state, Rating::Again, now);
        let hard = schedule(&state, Rating::Hard, now);
        let good = schedule(&state, Rating::Good, now);
        let easy = schedule(&state, Rating::Easy, now);

        assert_eq!(again.state, CardState::Learning);
        assert_eq!(hard.state, CardState::Review);
        assert_eq!(good.state, CardState::Review);
        assert_eq!(easy.state, CardState::Review);

        assert!(again.due_at > now);
        assert!(again.interval_days < hard.interval_days);
        assert!(hard.interval_days <= good.interval_days);
        assert!(good.interval_days < easy.interval_days);
        assert_eq!(good.reps, 1);
        assert_eq!(good.lapses, 0);
    }

    #[test]
    fn subsequent_good_reviews_grow_stability_and_interval() {
        let now = t0();
        let first = schedule(&FsrsState::default(), Rating::Good, now);

        let second_time = first.due_at;
        let second = schedule(
            &FsrsState {
                stability: Some(first.stability),
                difficulty: Some(first.difficulty),
                reps: first.reps,
                lapses: first.lapses,
                state: first.state,
                last_reviewed_at: Some(first.last_reviewed_at),
            },
            Rating::Good,
            second_time,
        );

        assert_eq!(second.reps, 2);
        assert_eq!(second.lapses, 0);
        assert!(second.stability > first.stability);
        assert!(second.interval_days > first.interval_days);
    }

    #[test]
    fn again_on_review_card_records_lapse_and_relearning_state() {
        let now = t0();
        let first = schedule(&FsrsState::default(), Rating::Good, now);
        let lapse_time = first.due_at;

        let lapsed = schedule(
            &FsrsState {
                stability: Some(first.stability),
                difficulty: Some(first.difficulty),
                reps: first.reps,
                lapses: first.lapses,
                state: first.state,
                last_reviewed_at: Some(first.last_reviewed_at),
            },
            Rating::Again,
            lapse_time,
        );

        assert_eq!(lapsed.state, CardState::Relearning);
        assert_eq!(lapsed.lapses, 1);
        assert_eq!(lapsed.reps, 2);
        assert!(lapsed.stability <= first.stability);
        assert!(lapsed.difficulty >= first.difficulty);
        assert_eq!(
            lapsed.due_at,
            lapse_time + Duration::minutes(AGAIN_DELAY_MINUTES)
        );
    }

    #[test]
    fn difficulty_stays_within_bounds_after_repeated_extreme_ratings() {
        let mut now = t0();
        let mut state = FsrsState::default();
        for _ in 0..20 {
            let out = schedule(&state, Rating::Again, now);
            assert!((1.0..=10.0).contains(&out.difficulty));
            now = out.due_at + Duration::days(1);
            state = FsrsState {
                stability: Some(out.stability),
                difficulty: Some(out.difficulty),
                reps: out.reps,
                lapses: out.lapses,
                state: out.state,
                last_reviewed_at: Some(out.last_reviewed_at),
            };
        }
        for _ in 0..20 {
            let out = schedule(&state, Rating::Easy, now);
            assert!((1.0..=10.0).contains(&out.difficulty));
            now = out.due_at;
            state = FsrsState {
                stability: Some(out.stability),
                difficulty: Some(out.difficulty),
                reps: out.reps,
                lapses: out.lapses,
                state: out.state,
                last_reviewed_at: Some(out.last_reviewed_at),
            };
        }
    }

    #[test]
    fn rating_from_str_parses_names_and_numbers() {
        assert_eq!("again".parse::<Rating>().unwrap(), Rating::Again);
        assert_eq!("1".parse::<Rating>().unwrap(), Rating::Again);
        assert_eq!("Hard".parse::<Rating>().unwrap(), Rating::Hard);
        assert_eq!("2".parse::<Rating>().unwrap(), Rating::Hard);
        assert_eq!("GOOD".parse::<Rating>().unwrap(), Rating::Good);
        assert_eq!("3".parse::<Rating>().unwrap(), Rating::Good);
        assert_eq!("easy".parse::<Rating>().unwrap(), Rating::Easy);
        assert_eq!("4".parse::<Rating>().unwrap(), Rating::Easy);
        assert!("bogus".parse::<Rating>().is_err());
    }

    #[test]
    fn preview_intervals_matches_schedule_outcomes() {
        let now = t0();
        let state = FsrsState::default();
        let preview = preview_intervals(&state, now);
        assert_eq!(
            preview.again_days,
            schedule(&state, Rating::Again, now).interval_days
        );
        assert_eq!(
            preview.hard_days,
            schedule(&state, Rating::Hard, now).interval_days
        );
        assert_eq!(
            preview.good_days,
            schedule(&state, Rating::Good, now).interval_days
        );
        assert_eq!(
            preview.easy_days,
            schedule(&state, Rating::Easy, now).interval_days
        );
        assert!(preview.again_days < preview.hard_days);
        assert!(preview.hard_days <= preview.good_days);
        assert!(preview.good_days < preview.easy_days);
    }
}
