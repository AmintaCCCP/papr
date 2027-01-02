//! Unified Stage 0 / Stage 0.5 / Stage 1 (batched) / Stage 2 AI deduplication
//! orchestrator shared by the desktop Tauri command (`commands::ai_dedup_articles`)
//! and the LAN mobile web endpoint (`web_server::dedup_run_web`).
//!
//! Both entry points execute the exact same hybrid pipeline:
//! 1. Stage 0: load settings, language labels, and unread standard candidates.
//! 2. Stage 0.5: read warm in-memory vectors via `EmbeddingManager::with_vector_index`,
//!    compute bounded on-demand embeddings for unindexed unread candidates, and
//!    build calibrated candidate neighborhoods + bounded Stage 1 batches
//!    (`dedup::plan_stage1_batches`). High-confidence singletons are pruned
//!    locally when embeddings are ready; disabled/unavailable embeddings fall
//!    back cleanly to lexical blocking + batched Stage 1.
//! 3. Stage 1 (batched): resolve each batch through `commands::resolve_for_ui`
//!    (`AiTaskKind::DedupCluster`), record `UsageStamp`, size output tokens per
//!    batch (`dedup::stage1_batch_max_tokens`), validate IDs, and merge clusters
//!    across batches with global ID uniqueness.
//! 4. Stage 2 (concurrent): synthesize each cluster through `AiTaskKind::DedupMerge`,
//!    record `UsageStamp`, commit atomically via `db::commit_dedup_cluster`, and
//!    refresh unread surfaces live.

use crate::ai_pipelines::{dedup_scope_kind, resolve_stage1_for_candidates};
use crate::commands::{resolve_for_ui, usage_status, UsageStamp};
use crate::models::ArticleQuery as DedupArticleQuery;
use crate::state::{AppState, DedupWebJob, DedupWebPhase};
use papr_core::ai::{self, CancelSignal};
use papr_core::db;
use papr_core::dedup;
use papr_core::embeddings::{self, EmbeddingSettings};
use papr_core::error::{AppError, AppResult};
use papr_core::models::{AiTaskKind, ArticleQuery, DedupEvent};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};

const STAGE2_ERROR_MAX_CHARS: usize = 240;
const STAGE2_TRANSIENT_RETRY_DELAY: Duration = Duration::from_millis(1200);
const STAGE2_COMPACT_RETRY_SUFFIX: &str = "\n\nIMPORTANT: Produce a complete, self-contained merged article within the output token budget. Keep every distinct fact, number, quote, and citation, but write concisely without repetition so the output is never cut off.";

/// Sanitize and bound a Stage 2 error string before logging or surfacing it to
/// desktop/mobile clients:
/// - Redacts Bearer tokens, API key prefixes (`sk-`, `AIza`, `xai-`, `gsk_`),
///   and `api_key=...` / `key=...` query/header assignments.
/// - Flattens newlines and collapses repeated whitespace into single spaces.
/// - Truncates to [`STAGE2_ERROR_MAX_CHARS`] characters on a UTF-8 boundary.
pub(crate) fn sanitize_dedup_error(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(STAGE2_ERROR_MAX_CHARS + 16));
    let mut redact_next = false;

    for token in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        if redact_next {
            out.push_str("[REDACTED]");
            redact_next = false;
            continue;
        }
        let lower = token.to_ascii_lowercase();
        // A scheme/header/key name whose value is the next whitespace-delimited
        // token (`Authorization: Bearer <token>`, `x-api-key: <key>`).
        // `authorization:` is covered by its `Bearer` suffix.
        if matches!(
            lower.as_str(),
            "bearer"
                | "bearer:"
                | "api_key:"
                | "apikey:"
                | "api-key:"
                | "x-api-key:"
                | "access_token:"
                | "token:"
                | "key:"
        ) {
            out.push_str(token);
            redact_next = true;
            continue;
        }
        out.push_str(&redact_error_token(token));
    }

    let char_count = out.chars().count();
    if char_count <= STAGE2_ERROR_MAX_CHARS {
        out
    } else {
        let mut truncated: String = out
            .chars()
            .take(STAGE2_ERROR_MAX_CHARS.saturating_sub(1))
            .collect();
        while truncated.ends_with(' ') {
            truncated.pop();
        }
        truncated.push('…');
        truncated
    }
}

fn redact_error_token(token: &str) -> String {
    // JSON payloads quote keys and values (`"api_key":"sk-…"`), so match on a
    // quote-free projection and redact in that projection — the redacted text
    // is what gets logged anyway, and no quoting survives the flatten step.
    let stripped: String = token.chars().filter(|c| *c != '"' && *c != '\'').collect();
    let lower = stripped.to_ascii_lowercase();

    // `key=value` (query strings, env-style assignments).
    for key_prefix in [
        "api_key=",
        "apikey=",
        "api-key=",
        "x-api-key=",
        "access_token=",
        "token=",
        "key=",
    ] {
        if let Some(pos) = lower.find(key_prefix) {
            let value_start = pos + key_prefix.len();
            if value_start < stripped.len() {
                return redact_value_at(&stripped, value_start, &['&', ',', ';', ')', '}', ']']);
            }
        }
    }

    // `key: value` (header dumps, JSON payloads). A bare `key:` is handled by
    // the caller, which redacts the following whitespace-delimited token.
    for key_prefix in [
        "api_key:",
        "apikey:",
        "api-key:",
        "x-api-key:",
        "access_token:",
        "token:",
        "key:",
        "authorization:",
    ] {
        if let Some(pos) = lower.find(key_prefix) {
            let value_start = pos + key_prefix.len();
            if value_start >= stripped.len() {
                return stripped;
            }
            return redact_value_at(&stripped, value_start, &[',', ';', ')', '}', ']']);
        }
    }

    let trimmed = stripped.trim_matches(['(', ')', '[', ']', '{', '}', ',', ';', '.', ':']);
    if looks_like_secret_key(trimmed) {
        return stripped.replacen(trimmed, "[REDACTED]", 1);
    }

    stripped
}

/// Replace the value starting at `value_start` with `[REDACTED]`, stopping at
/// the first delimiter in `stop` or at the end of the token.
fn redact_value_at(value: &str, value_start: usize, stop: &[char]) -> String {
    let rest = &value[value_start..];
    if rest.is_empty() {
        return value.to_string();
    }
    let mut out = value[..value_start].to_string();
    out.push_str("[REDACTED]");
    let tail_end = rest.find(stop).unwrap_or(rest.len());
    out.push_str(&rest[tail_end..]);
    out
}

fn looks_like_secret_key(s: &str) -> bool {
    let Some(rest) = s
        .strip_prefix("sk-")
        .or_else(|| s.strip_prefix("AIza"))
        .or_else(|| s.strip_prefix("xai-"))
        .or_else(|| s.strip_prefix("gsk_"))
    else {
        return false;
    };
    rest.len() >= 8
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// Returns `true` when a Stage 2 error looks like a transient network or
/// upstream rate-limit/5xx failure worth bounded retry. Hard quota/free-tier
/// exhaustion (`AiRateLimitKind::QuotaExhausted`) is NOT transient.
fn is_transient_stage2_error(err: &AppError) -> bool {
    if let Some(rl) = ai::parse_ai_rate_limit(err) {
        return rl.kind == ai::AiRateLimitKind::Transient;
    }
    match err {
        // Only genuinely transient transport failures retry: a DNS, TLS, or
        // decoding error is deterministic, so retrying it just doubles the wait.
        AppError::Http(e) => e.is_timeout() || e.is_connect(),
        AppError::Other(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("ai api error 500")
                || lower.contains("ai api error 502")
                || lower.contains("ai api error 503")
                || lower.contains("ai api error 504")
                || lower.contains("timed out")
                || lower.contains("timeout")
                || lower.contains("connection reset")
                || lower.contains("temporarily unavailable")
                || lower.contains("overloaded")
        }
        _ => false,
    }
}

/// Tuning parameters for the run-level AI dedup rate-limit coordinator.
#[derive(Debug, Clone)]
struct RateLimitPolicy {
    /// Initial request concurrency before any 429 is observed.
    initial_concurrency: usize,
    /// Base backoff delay when the server does not return a `Retry-After` header.
    base_backoff: Duration,
    /// Upper bound for exponential backoff + jitter.
    max_backoff: Duration,
    /// Maximum random jitter added to exponential backoff.
    max_jitter: Duration,
    /// Gentle minimum spacing enforced between requests after recovering from a 429.
    degraded_pacing: Duration,
    /// Consecutive transient 429s across the run before tripping the circuit breaker.
    max_consecutive_rate_limits: u32,
    /// Maximum transient 429 retries per Stage 1 batch or Stage 2 cluster.
    max_retries_per_item: u32,
}

impl Default for RateLimitPolicy {
    fn default() -> Self {
        Self {
            initial_concurrency: dedup::STAGE2_CONCURRENCY,
            base_backoff: Duration::from_secs(2),
            max_backoff: Duration::from_secs(30),
            max_jitter: Duration::from_millis(500),
            degraded_pacing: Duration::from_millis(1500),
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 2,
        }
    }
}

#[derive(Debug, Default)]
struct RateLimitState {
    degraded_to_serial: bool,
    consecutive_rate_limits: u32,
    cooldown_until: Option<tokio::time::Instant>,
    next_pacing_at: Option<tokio::time::Instant>,
    tripped_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RateLimitDecision {
    /// Cooldown was recorded; caller may retry after `before_request` waits it out.
    RetryAfterCooldown,
    /// Run-level circuit breaker tripped; abort remaining batches/clusters with this summary.
    CircuitTripped(String),
}

struct RateLimitRequestSlot {
    _sem_permit: tokio::sync::OwnedSemaphorePermit,
    _serial_permit: Option<tokio::sync::OwnedMutexGuard<()>>,
}

/// Format a clear, sanitized, actionable circuit-breaker message that
/// distinguishes hard free-tier/account quota limits from sustained RPM limits.
fn format_rate_limit_breaker_message(kind: ai::AiRateLimitKind, raw_err: &AppError) -> String {
    let raw_sanitized = sanitize_dedup_error(&raw_err.to_string());
    let summary = match kind {
        ai::AiRateLimitKind::QuotaExhausted => format!(
            "AI API quota/free-tier limit reached (HTTP 429); skipped remaining clusters. Switch model/provider or upgrade plan ({raw_sanitized})"
        ),
        ai::AiRateLimitKind::Transient => format!(
            "AI API rate limit (HTTP 429) persisted after backoff; skipped remaining clusters. Retry later or switch to a higher-limit model ({raw_sanitized})"
        ),
    };
    sanitize_dedup_error(&summary)
}

/// Run-level shared rate-limit coordinator spanning Stage 1 and Stage 2:
/// - Adaptive concurrency: drops effective concurrency to 1 (serialized) on the
///   first HTTP 429 / 529 and keeps gentle pacing after recovery.
/// - Shared cooldown: all workers honor a shared cooldown deadline (preferring
///   server `Retry-After`, else exponential backoff + jitter).
/// - Circuit breaker: immediately trips on hard quota/free-tier exhaustion or
///   after repeated consecutive 429s so remaining clusters fail fast without
///   hammering the API.
/// - Cancellable: all waits respond immediately to `CancelSignal` or breaker trip.
struct DedupRateLimitCoordinator {
    policy: RateLimitPolicy,
    concurrency_sem: Arc<tokio::sync::Semaphore>,
    serial_gate: Arc<tokio::sync::Mutex<()>>,
    breaker_notify: tokio::sync::Notify,
    state: std::sync::Mutex<RateLimitState>,
}

impl DedupRateLimitCoordinator {
    fn new(policy: RateLimitPolicy) -> Self {
        let initial = policy.initial_concurrency.max(1);
        Self {
            policy,
            concurrency_sem: Arc::new(tokio::sync::Semaphore::new(initial)),
            serial_gate: Arc::new(tokio::sync::Mutex::new(())),
            breaker_notify: tokio::sync::Notify::new(),
            state: std::sync::Mutex::new(RateLimitState::default()),
        }
    }

    fn max_retries_per_item(&self) -> u32 {
        self.policy.max_retries_per_item
    }

    fn breaker_error(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tripped_reason
            .clone()
    }

    fn is_tripped(&self) -> bool {
        self.breaker_error().is_some()
    }

    #[cfg(test)]
    fn is_degraded_to_serial(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .degraded_to_serial
    }

    async fn wait_or_abort<F, T>(&self, cancel: &CancelSignal, fut: F) -> AppResult<Option<T>>
    where
        F: std::future::Future<Output = T>,
    {
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let notified = self.breaker_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(reason) = self.breaker_error() {
            return Err(AppError::other(reason));
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(None),
            _ = &mut notified => {
                if let Some(reason) = self.breaker_error() {
                    Err(AppError::other(reason))
                } else {
                    Ok(None)
                }
            }
            val = fut => Ok(Some(val)),
        }
    }

    async fn acquire_stage2_admission(
        &self,
        sem: &Arc<tokio::sync::Semaphore>,
        cancel: &CancelSignal,
    ) -> AppResult<Option<tokio::sync::OwnedSemaphorePermit>> {
        match self
            .wait_or_abort(cancel, Arc::clone(sem).acquire_owned())
            .await?
        {
            Some(Ok(permit)) => Ok(Some(permit)),
            Some(Err(e)) => Err(AppError::other(e.to_string())),
            None => Ok(None),
        }
    }

    async fn sleep_cancellable(&self, dur: Duration, cancel: &CancelSignal) -> AppResult<bool> {
        if dur.is_zero() {
            return Ok(!cancel.is_cancelled());
        }
        Ok(self
            .wait_or_abort(cancel, tokio::time::sleep(dur))
            .await?
            .is_some())
    }

    async fn before_request(
        &self,
        cancel: &CancelSignal,
    ) -> AppResult<Option<RateLimitRequestSlot>> {
        let sem_permit = match self
            .wait_or_abort(cancel, Arc::clone(&self.concurrency_sem).acquire_owned())
            .await?
        {
            Some(Ok(permit)) => permit,
            Some(Err(e)) => return Err(AppError::other(e.to_string())),
            None => return Ok(None),
        };

        let mut serial_permit: Option<tokio::sync::OwnedMutexGuard<()>> = None;
        loop {
            if cancel.is_cancelled() {
                return Ok(None);
            }
            let (need_serial, wait_until, tripped) = {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(reason) = st.tripped_reason.clone() {
                    (false, None, Some(reason))
                } else if st.degraded_to_serial && serial_permit.is_none() {
                    (true, None, None)
                } else {
                    let now = tokio::time::Instant::now();
                    let target = match (st.cooldown_until, st.next_pacing_at) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (Some(a), None) | (None, Some(a)) => Some(a),
                        (None, None) => None,
                    };
                    if let Some(deadline) = target {
                        if deadline > now {
                            (false, Some(deadline), None)
                        } else {
                            st.cooldown_until = None;
                            if st.degraded_to_serial && !self.policy.degraded_pacing.is_zero() {
                                st.next_pacing_at = Some(now + self.policy.degraded_pacing);
                            } else {
                                st.next_pacing_at = None;
                            }
                            (false, None, None)
                        }
                    } else {
                        if st.degraded_to_serial && !self.policy.degraded_pacing.is_zero() {
                            st.next_pacing_at = Some(now + self.policy.degraded_pacing);
                        }
                        (false, None, None)
                    }
                }
            };

            if let Some(reason) = tripped {
                return Err(AppError::other(reason));
            }
            if need_serial {
                let Some(guard) = self
                    .wait_or_abort(cancel, Arc::clone(&self.serial_gate).lock_owned())
                    .await?
                else {
                    return Ok(None);
                };
                serial_permit = Some(guard);
                continue;
            }
            if let Some(deadline) = wait_until {
                if self
                    .wait_or_abort(cancel, tokio::time::sleep_until(deadline))
                    .await?
                    .is_none()
                {
                    return Ok(None);
                }
                continue;
            }
            return Ok(Some(RateLimitRequestSlot {
                _sem_permit: sem_permit,
                _serial_permit: serial_permit,
            }));
        }
    }

    fn record_success(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.consecutive_rate_limits = 0;
        st.cooldown_until = None;
        if st.degraded_to_serial && !self.policy.degraded_pacing.is_zero() {
            let next = tokio::time::Instant::now() + self.policy.degraded_pacing;
            st.next_pacing_at = Some(st.next_pacing_at.map_or(next, |prev| prev.max(next)));
        }
    }

    fn compute_backoff(&self, consecutive: u32) -> Duration {
        let shift = consecutive.saturating_sub(1).min(10);
        let factor = 1u32 << shift;
        let base = self
            .policy
            .base_backoff
            .saturating_mul(factor)
            .min(self.policy.max_backoff);
        let jitter_ms = self.policy.max_jitter.as_millis() as u64;
        let jitter = if jitter_ms > 0 {
            use rand::Rng;
            Duration::from_millis(rand::thread_rng().gen_range(0..=jitter_ms))
        } else {
            Duration::ZERO
        };
        base.saturating_add(jitter).min(self.policy.max_backoff)
    }

    fn record_rate_limit(
        &self,
        info: ai::AiRateLimitInfo,
        raw_err: &AppError,
    ) -> RateLimitDecision {
        let mut should_notify = false;
        let decision = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(reason) = st.tripped_reason.clone() {
                RateLimitDecision::CircuitTripped(reason)
            } else {
                st.degraded_to_serial = true;
                if info.kind == ai::AiRateLimitKind::QuotaExhausted {
                    let msg = format_rate_limit_breaker_message(info.kind, raw_err);
                    st.tripped_reason = Some(msg.clone());
                    should_notify = true;
                    RateLimitDecision::CircuitTripped(msg)
                } else {
                    st.consecutive_rate_limits = st.consecutive_rate_limits.saturating_add(1);
                    if st.consecutive_rate_limits >= self.policy.max_consecutive_rate_limits.max(1)
                    {
                        let msg = format_rate_limit_breaker_message(info.kind, raw_err);
                        st.tripped_reason = Some(msg.clone());
                        should_notify = true;
                        RateLimitDecision::CircuitTripped(msg)
                    } else {
                        let delay = info
                            .retry_after
                            .unwrap_or_else(|| self.compute_backoff(st.consecutive_rate_limits));
                        let deadline = tokio::time::Instant::now() + delay;
                        st.cooldown_until = Some(
                            st.cooldown_until
                                .map_or(deadline, |prev| prev.max(deadline)),
                        );
                        RateLimitDecision::RetryAfterCooldown
                    }
                }
            }
        };
        if should_notify {
            self.breaker_notify.notify_waiters();
        }
        decision
    }
}

/// Execute a single Stage 2 cluster synthesis call with bounded recovery and
/// run-level rate-limit coordination:
/// - Acquires a concurrency/cooldown slot via `coordinator` before each request.
/// - On `outcome.completed == false` (`aiDedupIncomplete`), retries once with a
///   concise anti-redundancy suffix.
/// - On HTTP 429 / 529 rate limits, delegates to `coordinator` for adaptive
///   serialization, shared cooldown (`Retry-After` or exponential backoff), and
///   circuit breaking (immediate on free-tier/account quota exhaustion).
/// - On non-429 transient network / 5xx errors, sleeps briefly (cancellable)
///   and retries once.
async fn run_stage2_with_recovery<F, Fut>(
    base_user_prompt: &str,
    cancel: &CancelSignal,
    retry_delay: Duration,
    coordinator: &DedupRateLimitCoordinator,
    mut call: F,
) -> AppResult<Option<ai::ChatOutcome>>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<ai::ChatOutcome>>,
{
    let mut prompt = base_user_prompt.to_string();
    let mut retried_incomplete = false;
    let mut retried_transient = false;
    let mut rate_limit_retries = 0u32;

    loop {
        let Some(slot) = coordinator.before_request(cancel).await? else {
            return Ok(None);
        };
        let call_res = call(prompt.clone()).await;
        // Release the concurrency/serial slot immediately after the HTTP call
        // finishes so cooldown sleeps or circuit-breaker transitions never
        // hold locks longer than needed.
        drop(slot);

        match call_res {
            Ok(outcome) => {
                coordinator.record_success();
                if cancel.is_cancelled() {
                    return Ok(None);
                }
                if outcome.completed {
                    return Ok(Some(outcome));
                }
                if !retried_incomplete {
                    retried_incomplete = true;
                    prompt = format!("{base_user_prompt}{STAGE2_COMPACT_RETRY_SUFFIX}");
                    continue;
                }
                return Err(AppError::code("aiDedupIncomplete"));
            }
            Err(err) => {
                if cancel.is_cancelled() {
                    return Ok(None);
                }
                if let Some(rl_info) = ai::parse_ai_rate_limit(&err) {
                    match coordinator.record_rate_limit(rl_info, &err) {
                        RateLimitDecision::CircuitTripped(msg) => {
                            return Err(AppError::other(msg));
                        }
                        RateLimitDecision::RetryAfterCooldown => {
                            if rate_limit_retries < coordinator.max_retries_per_item() {
                                rate_limit_retries += 1;
                                continue;
                            }
                            return Err(err);
                        }
                    }
                }
                if !retried_transient && is_transient_stage2_error(&err) {
                    retried_transient = true;
                    if !coordinator.sleep_cancellable(retry_delay, cancel).await? {
                        return Ok(None);
                    }
                    continue;
                }
                return Err(err);
            }
        }
    }
}

/// Progress reporting target for a unified dedup run.
#[derive(Clone)]
pub(crate) enum DedupProgressSink {
    /// Desktop Tauri IPC channel streaming `DedupEvent` frames to the webview.
    Desktop(Channel<DedupEvent>),
    /// LAN mobile web job status stored in `AppState.dedup_web_job`.
    Web,
}

struct ClusterMergeNotification<'a> {
    run_id: &'a str,
    index: usize,
    total: usize,
    merged_article_id: i64,
    title: &'a str,
    source_article_ids: &'a [i64],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DedupDoneReport {
    candidate_count: usize,
    merged_count: usize,
    source_count: usize,
    failed_count: usize,
    cancelled: bool,
    first_merged_article_id: Option<i64>,
    stage1_incomplete: bool,
}

impl DedupDoneReport {
    fn empty(candidate_count: usize, cancelled: bool) -> Self {
        Self {
            candidate_count,
            merged_count: 0,
            source_count: 0,
            failed_count: 0,
            cancelled,
            first_merged_article_id: None,
            stage1_incomplete: false,
        }
    }
}

impl DedupProgressSink {
    fn patch_web(state: &AppState, run_id: &str, f: impl FnOnce(&mut DedupWebJob)) {
        let mut guard = state
            .dedup_web_job
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(job) = guard.as_mut() {
            if job.run_id == run_id {
                f(job);
            }
        }
    }

    fn on_scanning(&self, state: &AppState, run_id: &str, candidate_count: usize) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::Scanning {
                    run_id: run_id.to_string(),
                    candidate_count,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| job.candidate_count = candidate_count);
            }
        }
    }

    fn on_clusters_found(
        &self,
        state: &AppState,
        run_id: &str,
        cluster_count: usize,
        total_sources: usize,
    ) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClustersFound {
                    run_id: run_id.to_string(),
                    cluster_count,
                    total_sources,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    job.cluster_count = cluster_count;
                    job.phase = DedupWebPhase::Merging;
                });
            }
        }
    }

    fn on_cluster_started(&self, run_id: &str, index: usize, total: usize, topic: &str) {
        if let Self::Desktop(ch) = self {
            let _ = ch.send(DedupEvent::ClusterStarted {
                run_id: run_id.to_string(),
                index,
                total,
                topic: topic.to_string(),
            });
        }
    }

    fn on_cluster_merged(&self, state: &AppState, info: ClusterMergeNotification<'_>) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClusterMerged {
                    run_id: info.run_id.to_string(),
                    index: info.index,
                    total: info.total,
                    merged_article_id: info.merged_article_id,
                    title: info.title.to_string(),
                    source_article_ids: info.source_article_ids.to_vec(),
                });
            }
            Self::Web => {
                Self::patch_web(state, info.run_id, |job| {
                    job.done_clusters += 1;
                    job.merged_clusters += 1;
                    job.merged_source_count += info.source_article_ids.len();
                    if job.first_merged_article_id.is_none() {
                        job.first_merged_article_id = Some(info.merged_article_id);
                    }
                });
            }
        }
    }

    fn on_cluster_skipped(&self, state: &AppState, run_id: &str) {
        if let Self::Web = self {
            Self::patch_web(state, run_id, |job| job.done_clusters += 1);
        }
    }

    fn on_cluster_failed(
        &self,
        state: &AppState,
        run_id: &str,
        index: usize,
        total: usize,
        topic: &str,
        error: &str,
    ) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::ClusterFailed {
                    run_id: run_id.to_string(),
                    index,
                    total,
                    topic: topic.to_string(),
                    error: error.to_string(),
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    job.done_clusters += 1;
                    job.failed_count += 1;
                    if !error.is_empty() {
                        job.last_error = Some(error.to_string());
                    }
                });
            }
        }
    }

    fn on_done(&self, state: &AppState, run_id: &str, report: DedupDoneReport) {
        match self {
            Self::Desktop(ch) => {
                let _ = ch.send(DedupEvent::Done {
                    run_id: run_id.to_string(),
                    candidate_count: report.candidate_count,
                    merged_count: report.merged_count,
                    source_count: report.source_count,
                    failed_count: report.failed_count,
                    cancelled: report.cancelled,
                    first_merged_article_id: report.first_merged_article_id,
                });
            }
            Self::Web => {
                Self::patch_web(state, run_id, |job| {
                    if report.cancelled {
                        job.phase = DedupWebPhase::Cancelled;
                    } else if report.stage1_incomplete {
                        job.phase = DedupWebPhase::Error;
                        job.failed_count = report.failed_count.max(1);
                    } else {
                        job.phase = DedupWebPhase::Done;
                    }
                });
            }
        }
    }

    fn on_empty_done(
        &self,
        state: &AppState,
        run_id: &str,
        candidate_count: usize,
        cancelled: bool,
    ) {
        self.on_done(
            state,
            run_id,
            DedupDoneReport::empty(candidate_count, cancelled),
        );
    }
}

async fn finish_dedup_run_best_effort(
    state: &AppState,
    run_id: &str,
    status: &'static str,
    merged_count: usize,
    source_count: usize,
) {
    let run_id_w = run_id.to_string();
    state
        .db
        .write(move |conn| {
            let _ = db::finish_dedup_run(conn, &run_id_w, status, merged_count, source_count);
        })
        .await;
}

async fn finish_dedup_run_checked(
    state: &AppState,
    run_id: &str,
    status: &'static str,
    merged_count: usize,
    source_count: usize,
) -> AppResult<()> {
    let run_id_w = run_id.to_string();
    state
        .db
        .write(move |conn| {
            db::finish_dedup_run(conn, &run_id_w, status, merged_count, source_count)
        })
        .await
}

async fn cancel_persisted_dedup_run(
    state: &AppState,
    sink: &DedupProgressSink,
    run_id: &str,
    candidate_count: usize,
) {
    finish_dedup_run_best_effort(state, run_id, "cancelled", 0, 0).await;
    sink.on_empty_done(state, run_id, candidate_count, true);
}

#[derive(Clone)]
struct Stage1BatchContext {
    app: AppHandle,
    http: reqwest::Client,
    bypass_budget_once: bool,
    cancel: Arc<CancelSignal>,
    rate_limiter: Arc<DedupRateLimitCoordinator>,
}

fn collect_stage1_batch_sources(
    article_ids: &[i64],
    candidates_by_id: &HashMap<i64, db::DedupStage1Candidate>,
) -> Option<Vec<db::DedupStage1Candidate>> {
    let batch_sources: Vec<db::DedupStage1Candidate> = article_ids
        .iter()
        .filter_map(|id| candidates_by_id.get(id).cloned())
        .collect();
    if batch_sources.len() < 2 {
        None
    } else {
        Some(batch_sources)
    }
}

async fn run_stage1_batch_step(
    ctx: &Stage1BatchContext,
    batch: &dedup::Stage1Batch,
    candidates_by_id: &HashMap<i64, db::DedupStage1Candidate>,
    first_resolved: &mut Option<crate::commands::ResolvedAiCall>,
) -> AppResult<Option<Stage1BatchOutcome>> {
    if ctx.cancel.is_cancelled() {
        return Ok(Some(Stage1BatchOutcome::Cancelled));
    }
    let Some(batch_sources) = collect_stage1_batch_sources(&batch.article_ids, candidates_by_id)
    else {
        return Ok(None);
    };
    let state = ctx.app.state::<AppState>();
    verify_stage1_batch_with_recovery(
        &ctx.app,
        &state,
        &ctx.http,
        &batch_sources,
        batch.lead_chars,
        ctx.bypass_budget_once,
        ctx.cancel.as_ref(),
        ctx.rate_limiter.as_ref(),
        first_resolved,
    )
    .await
    .map(Some)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage1WaveMode {
    /// Stage 1 primary batches: batch 0 BudgetExceeded fails the run; later
    /// batch BudgetExceeded stops dispatching new batches while keeping
    /// completed clusters; fatal errors abort remaining tasks and fail the run.
    Primary,
    /// Stage 1.5 cross-batch reconciliation: best-effort; BudgetExceeded or
    /// rate-limiter breaker trip stops dispatching and aborts remaining tasks
    /// while preserving completed reconciliation clusters.
    Reconciliation,
}

enum Stage1WaveResult {
    Completed {
        ordered_batches: Vec<Vec<dedup::ValidatedCluster>>,
        succeeded_batches: usize,
        last_parse_err: Option<AppError>,
    },
    Cancelled,
    Failed(AppError),
}

/// Schedule Stage 1 or Stage 1.5 batches concurrently via a bounded `JoinSet`,
/// `Semaphore` (`dedup::STAGE2_CONCURRENCY`), and shared `DedupRateLimitCoordinator`,
/// collecting results into original `batch_idx` slots for deterministic merging.
async fn run_stage1_batches_concurrent<F, Fut>(
    batch_count: usize,
    concurrency: usize,
    cancel: Arc<CancelSignal>,
    rate_limiter: Arc<DedupRateLimitCoordinator>,
    mode: Stage1WaveMode,
    mut make_batch_fut: F,
) -> Stage1WaveResult
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = AppResult<Option<Stage1BatchOutcome>>> + Send + 'static,
{
    let bound = concurrency.max(1);
    let sem = Arc::new(tokio::sync::Semaphore::new(bound));
    let mut tasks: tokio::task::JoinSet<(usize, AppResult<Option<Stage1BatchOutcome>>)> =
        tokio::task::JoinSet::new();
    let mut slots: Vec<Option<Vec<dedup::ValidatedCluster>>> = vec![None; batch_count];
    let mut succeeded_batches = 0usize;
    let mut last_parse_err: Option<AppError> = None;
    let mut next_idx = 0usize;
    let mut stop_dispatch = false;

    while (!stop_dispatch && next_idx < batch_count) || !tasks.is_empty() {
        while !stop_dispatch && next_idx < batch_count && tasks.len() < bound {
            if cancel.is_cancelled() {
                tasks.abort_all();
                return Stage1WaveResult::Cancelled;
            }
            if let Some(reason) = rate_limiter.breaker_error() {
                tasks.abort_all();
                return match mode {
                    Stage1WaveMode::Primary => Stage1WaveResult::Failed(AppError::other(reason)),
                    Stage1WaveMode::Reconciliation => Stage1WaveResult::Completed {
                        ordered_batches: slots.into_iter().flatten().collect(),
                        succeeded_batches,
                        last_parse_err,
                    },
                };
            }
            let batch_idx = next_idx;
            next_idx += 1;
            let fut = make_batch_fut(batch_idx);
            let sem_task = Arc::clone(&sem);
            let cancel_task = Arc::clone(&cancel);
            let rate_limiter_task = Arc::clone(&rate_limiter);
            tasks.spawn(async move {
                let permit = match rate_limiter_task
                    .acquire_stage2_admission(&sem_task, cancel_task.as_ref())
                    .await
                {
                    Ok(Some(p)) => p,
                    Ok(None) => return (batch_idx, Ok(Some(Stage1BatchOutcome::Cancelled))),
                    Err(e) => return (batch_idx, Err(e)),
                };
                let res = fut.await;
                drop(permit);
                (batch_idx, res)
            });
        }

        let joined = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                tasks.abort_all();
                return Stage1WaveResult::Cancelled;
            }
            res = tasks.join_next() => match res {
                Some(j) => j,
                None => break,
            }
        };

        let (batch_idx, outcome) = match joined {
            Ok(pair) => pair,
            Err(join_err) if join_err.is_cancelled() => continue,
            Err(join_err) => {
                tasks.abort_all();
                return match mode {
                    Stage1WaveMode::Primary => Stage1WaveResult::Failed(AppError::other(format!(
                        "dedup stage1 batch task failed: {join_err}"
                    ))),
                    Stage1WaveMode::Reconciliation => Stage1WaveResult::Completed {
                        ordered_batches: slots.into_iter().flatten().collect(),
                        succeeded_batches,
                        last_parse_err,
                    },
                };
            }
        };

        match outcome {
            Ok(None) => {}
            Ok(Some(Stage1BatchOutcome::Clusters(parsed))) => {
                succeeded_batches += 1;
                slots[batch_idx] = Some(parsed);
            }
            Ok(Some(Stage1BatchOutcome::Cancelled)) => {
                tasks.abort_all();
                return Stage1WaveResult::Cancelled;
            }
            Ok(Some(Stage1BatchOutcome::BudgetExceeded(err))) => match mode {
                Stage1WaveMode::Primary => {
                    if batch_idx == 0 {
                        tasks.abort_all();
                        return Stage1WaveResult::Failed(err);
                    }
                    stop_dispatch = true;
                }
                Stage1WaveMode::Reconciliation => {
                    stop_dispatch = true;
                    tasks.abort_all();
                }
            },
            Ok(Some(Stage1BatchOutcome::ParseOrIncomplete(e))) => match mode {
                Stage1WaveMode::Primary => {
                    last_parse_err = Some(e);
                }
                Stage1WaveMode::Reconciliation => {
                    if rate_limiter.is_tripped() {
                        stop_dispatch = true;
                        tasks.abort_all();
                    }
                }
            },
            Err(e) => match mode {
                Stage1WaveMode::Primary => {
                    tasks.abort_all();
                    return Stage1WaveResult::Failed(e);
                }
                Stage1WaveMode::Reconciliation => {
                    if rate_limiter.is_tripped() {
                        stop_dispatch = true;
                        tasks.abort_all();
                    }
                }
            },
        }
    }

    Stage1WaveResult::Completed {
        ordered_batches: slots.into_iter().flatten().collect(),
        succeeded_batches,
        last_parse_err,
    }
}

struct MergedClusterOutcome {
    merged_article_id: i64,
    source_count: usize,
}

enum ClusterOutcome {
    Merged(MergedClusterOutcome),
    Skipped,
    Failed,
}

enum Stage1BatchOutcome {
    Clusters(Vec<dedup::ValidatedCluster>),
    Cancelled,
    BudgetExceeded(AppError),
    ParseOrIncomplete(AppError),
}

/// Run synchronous Stage 0.5 feature extraction + `O(M^2 * D)` pairwise vector
/// calibration on Tokio's blocking thread pool with zero-clone ownership
/// transfer, dropping `vectors` once the plan is built.
async fn plan_stage1_batches_blocking(
    candidates: Vec<db::DedupCandidateRow>,
    vectors: HashMap<i64, Vec<f32>>,
    cfg: dedup::PreclusterConfig,
) -> AppResult<(dedup::PreclusterPlan, Vec<db::DedupCandidateRow>)> {
    tokio::task::spawn_blocking(move || {
        let plan = dedup::plan_stage1_batches(&candidates, &vectors, &cfg);
        drop(vectors);
        (plan, candidates)
    })
    .await
    .map_err(|e| AppError::other(format!("dedup precluster task failed: {e}")))
}

async fn resolve_stage1_config(
    app: &AppHandle,
    state: &AppState,
    bypass_budget_once: bool,
    first_resolved: &mut Option<crate::commands::ResolvedAiCall>,
) -> AppResult<Result<crate::commands::ResolvedAiCall, AppError>> {
    if let Some(r) = first_resolved.take() {
        return Ok(Ok(r));
    }
    let app_db = app.clone();
    match state
        .db
        .read(move |conn| {
            resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
        })
        .await
    {
        Ok(r) => Ok(Ok(r)),
        Err(e) if e.code_str() == "aiBudgetExceeded" => Ok(Err(e)),
        Err(e) => Err(e),
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_stage1_call(
    http: &reqwest::Client,
    state: &AppState,
    resolved: &crate::commands::ResolvedAiCall,
    user_prompt: &str,
    max_tokens: u32,
    valid_ids: &HashSet<i64>,
    cancel: &CancelSignal,
    rate_limiter: &DedupRateLimitCoordinator,
) -> AppResult<Stage1BatchOutcome> {
    let mut rate_limit_retries = 0u32;
    let outcome = loop {
        let Some(slot) = rate_limiter.before_request(cancel).await? else {
            return Ok(Stage1BatchOutcome::Cancelled);
        };
        let stamp = UsageStamp::new(resolved);
        let res = ai::complete_chat_cancellable(
            http,
            &resolved.cfg,
            dedup::STAGE1_SYSTEM_PROMPT,
            user_prompt,
            max_tokens,
            Some(cancel),
        )
        .await;
        drop(slot);

        match res {
            Ok(outcome) => {
                rate_limiter.record_success();
                let status = usage_status(outcome.completed, cancel.is_cancelled());
                stamp.record_pool(&state.db, outcome.usage, status).await;
                break outcome;
            }
            Err(e) => {
                stamp
                    .record_pool(&state.db, ai::TokenUsage::default(), "error")
                    .await;
                if cancel.is_cancelled() {
                    return Ok(Stage1BatchOutcome::Cancelled);
                }
                if let Some(rl_info) = ai::parse_ai_rate_limit(&e) {
                    match rate_limiter.record_rate_limit(rl_info, &e) {
                        RateLimitDecision::CircuitTripped(msg) => {
                            return Err(AppError::other(msg));
                        }
                        RateLimitDecision::RetryAfterCooldown => {
                            if rate_limit_retries < rate_limiter.max_retries_per_item() {
                                rate_limit_retries += 1;
                                continue;
                            }
                            return Err(e);
                        }
                    }
                }
                return Err(e);
            }
        }
    };

    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }
    if !outcome.completed {
        return Ok(Stage1BatchOutcome::ParseOrIncomplete(AppError::code(
            "aiDedupIncomplete",
        )));
    }
    match dedup::parse_and_validate_clusters(&outcome.text, valid_ids) {
        Ok(clusters) => Ok(Stage1BatchOutcome::Clusters(clusters)),
        Err(e) => Ok(Stage1BatchOutcome::ParseOrIncomplete(e)),
    }
}

/// Execute one Stage 1 batch with structured reliability recovery:
/// 1. Initial call with standard batch prompt.
/// 2. On truncation or unparseable JSON, 1 automatic retry with an explicit
///    corrective JSON hint and boosted token cap.
/// 3. If retry still fails and the batch has >= 4 articles, split the batch
///    in half and verify each half independently.
#[allow(clippy::too_many_arguments)]
async fn verify_stage1_batch_with_recovery(
    app: &AppHandle,
    state: &AppState,
    http: &reqwest::Client,
    batch_sources: &[db::DedupStage1Candidate],
    lead_chars: usize,
    bypass_budget_once: bool,
    cancel: &CancelSignal,
    rate_limiter: &DedupRateLimitCoordinator,
    first_resolved: &mut Option<crate::commands::ResolvedAiCall>,
) -> AppResult<Stage1BatchOutcome> {
    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }
    if let Some(reason) = rate_limiter.breaker_error() {
        return Err(AppError::other(reason));
    }
    let resolved =
        match resolve_stage1_config(app, state, bypass_budget_once, first_resolved).await? {
            Ok(r) => r,
            Err(e) => return Ok(Stage1BatchOutcome::BudgetExceeded(e)),
        };

    let valid_ids: HashSet<i64> = batch_sources.iter().map(|c| c.id).collect();
    let base_tokens = dedup::stage1_batch_max_tokens(batch_sources.len());
    let prompt = dedup::build_stage1_batch_prompt(batch_sources, lead_chars);

    let first = execute_stage1_call(
        http,
        state,
        &resolved,
        &prompt,
        base_tokens,
        &valid_ids,
        cancel,
        rate_limiter,
    )
    .await?;
    let first_err = match first {
        Stage1BatchOutcome::ParseOrIncomplete(e) => e,
        other => return Ok(other),
    };

    if cancel.is_cancelled() {
        return Ok(Stage1BatchOutcome::Cancelled);
    }

    // Automatic corrective retry (1 attempt) with boosted token budget.
    let retry_resolved =
        match resolve_stage1_config(app, state, bypass_budget_once, &mut None).await? {
            Ok(r) => r,
            Err(e) => return Ok(Stage1BatchOutcome::BudgetExceeded(e)),
        };
    let retry_tokens = base_tokens
        .saturating_mul(2)
        .min(ai::DEDUP_CLUSTER_MAX_TOKENS);
    let retry_prompt = dedup::build_stage1_retry_prompt(batch_sources, lead_chars);
    let retry_res = execute_stage1_call(
        http,
        state,
        &retry_resolved,
        &retry_prompt,
        retry_tokens,
        &valid_ids,
        cancel,
        rate_limiter,
    )
    .await?;
    let retry_err = match retry_res {
        Stage1BatchOutcome::ParseOrIncomplete(e) => e,
        other => return Ok(other),
    };

    // If the batch is large enough, sub-split into two halves to recover from
    // context/formatting overload on weaker models.
    if batch_sources.len() >= 4 && !cancel.is_cancelled() {
        let mid = batch_sources.len() / 2;
        let mut combined = Vec::new();
        let mut any_half_ok = false;
        for half in [&batch_sources[..mid], &batch_sources[mid..]] {
            if cancel.is_cancelled() {
                return Ok(Stage1BatchOutcome::Cancelled);
            }
            if half.len() < 2 {
                continue;
            }
            let half_resolved =
                match resolve_stage1_config(app, state, bypass_budget_once, &mut None).await? {
                    Ok(r) => r,
                    Err(_) => break,
                };
            let half_ids: HashSet<i64> = half.iter().map(|c| c.id).collect();
            let half_prompt = dedup::build_stage1_batch_prompt(half, lead_chars);
            let half_tokens = dedup::stage1_batch_max_tokens(half.len());
            match execute_stage1_call(
                http,
                state,
                &half_resolved,
                &half_prompt,
                half_tokens,
                &half_ids,
                cancel,
                rate_limiter,
            )
            .await?
            {
                Stage1BatchOutcome::Clusters(c) => {
                    any_half_ok = true;
                    combined.extend(c);
                }
                Stage1BatchOutcome::Cancelled => return Ok(Stage1BatchOutcome::Cancelled),
                Stage1BatchOutcome::BudgetExceeded(_) => break,
                Stage1BatchOutcome::ParseOrIncomplete(_) => {}
            }
        }
        if any_half_ok {
            return Ok(Stage1BatchOutcome::Clusters(combined));
        }
    }

    let _ = first_err;
    Ok(Stage1BatchOutcome::ParseOrIncomplete(retry_err))
}

/// Run the full hybrid AI deduplication pipeline for either desktop or web.
///
/// The caller owns the single-flight `dedup_running` guard and `register_ai_run`
/// / `finish_ai_run` lifecycle.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_dedup_job(
    app: AppHandle,
    run_id: String,
    query: DedupArticleQuery,
    window_hours: i64,
    bypass_budget_once: bool,
    cancel: Arc<CancelSignal>,
    sink: DedupProgressSink,
) -> AppResult<()> {
    let state = app.state::<AppState>();
    let window_hours = window_hours.clamp(12, 168);

    // ── Stage 0: load settings, language labels, candidates, and warm vectors ─
    let (scope_kind, scope_id) = dedup_scope_kind(&query);
    let query: ArticleQuery = query.into();
    let query_db = query.clone();
    let embeddings_for_read = Arc::clone(&state.embeddings);
    let (
        target_lang,
        references_heading,
        virtual_feed_title,
        candidates,
        embedding_settings,
        mut vectors,
    ) = state
        .db
        .read(move |conn| {
            let ui_language = db::get_setting(conn, "language")
                .ok()
                .flatten()
                .filter(|s| !s.trim().is_empty());
            let target_lang = dedup::resolve_target_language(
                db::get_setting(conn, "list_translate_mode")
                    .ok()
                    .flatten()
                    .as_deref(),
                db::get_setting(conn, "translate_target_lang")
                    .ok()
                    .flatten()
                    .as_deref(),
                ui_language.as_deref(),
            );
            let (references_heading, virtual_feed_title) = match ui_language.as_deref() {
                Some("zh") => ("引用原文", "AI 合并"),
                Some("ja") => ("引用元の記事", "AI 統合"),
                _ => ("Sources", "AI Merged"),
            };
            let candidates = db::list_dedup_candidates(
                conn,
                &query_db,
                window_hours,
                dedup::candidate_cap(
                    db::get_setting(conn, "dedup_max_candidates")
                        .ok()
                        .flatten()
                        .as_deref(),
                ),
            )?;
            let embedding_settings = EmbeddingSettings::from_conn(conn);
            let model_id = embedding_settings.model_id();
            let vectors = if candidates.len() >= 2 && embedding_settings.engine != "disabled" {
                dedup::collect_indexed_vectors(&embeddings_for_read, conn, &model_id, &candidates)
                    .unwrap_or_default()
            } else {
                HashMap::new()
            };
            Ok::<_, AppError>((
                target_lang,
                references_heading,
                virtual_feed_title,
                candidates,
                embedding_settings,
                vectors,
            ))
        })
        .await?;

    let candidate_count = candidates.len();
    sink.on_scanning(&state, &run_id, candidate_count);
    if candidate_count < 2 {
        // Nothing to compare — zero tokens spent, zero writes, never triggers
        // budget caps.
        sink.on_empty_done(&state, &run_id, candidate_count, false);
        return Ok(());
    }

    // ── Stage 0.5: on-demand embeddings + calibrated local pre-clustering ────
    if embedding_settings.engine != "disabled" && !cancel.is_cancelled() {
        let computed = dedup::embed_missing_candidates(
            &state.embeddings,
            &embedding_settings,
            &candidates,
            &mut vectors,
            &dedup::OnDemandEmbedConfig::default(),
            Some(cancel.as_ref()),
        )
        .await;
        if !computed.is_empty() {
            let model_id = embedding_settings.model_id();
            let rows_to_write: Vec<(i64, usize, String, Vec<u8>)> = computed
                .into_iter()
                .map(|c| {
                    let dim = c.vector.len();
                    let blob = embeddings::encode_f32_le(&c.vector);
                    (c.article_id, dim, c.content_hash, blob)
                })
                .collect();
            let _ = state
                .db
                .write(move |conn| {
                    let _ =
                        db::upsert_article_embeddings_batch_ids(conn, &model_id, &rows_to_write);
                })
                .await;
        }
    }

    if cancel.is_cancelled() {
        sink.on_empty_done(&state, &run_id, candidate_count, true);
        return Ok(());
    }

    let precluster_cfg = dedup::PreclusterConfig::for_model_id(&embedding_settings.model_id());
    let (plan, candidates) =
        plan_stage1_batches_blocking(candidates, vectors, precluster_cfg.clone()).await?;
    if cancel.is_cancelled() {
        sink.on_empty_done(&state, &run_id, candidate_count, true);
        return Ok(());
    }
    if plan.batches.is_empty() {
        // Every candidate was pruned locally as a high-confidence singleton —
        // zero Stage 1 LLM tokens spent, zero merges needed.
        sink.on_clusters_found(&state, &run_id, 0, 0);
        sink.on_empty_done(&state, &run_id, candidate_count, false);
        return Ok(());
    }

    // Resolve Stage 1 for the first batch BEFORE creating the `dedup_runs` row
    // so an immediate hard budget block fails cleanly without leaving a stray
    // `running` row.
    let first_stage1_resolved = resolve_stage1_for_candidates(
        plan.batches
            .first()
            .map(|b| b.article_ids.len())
            .unwrap_or(0),
        || {
            let app_db = app.clone();
            let db = state.db.clone();
            async move {
                db.read(move |conn| {
                    resolve_for_ui(&app_db, conn, AiTaskKind::DedupCluster, bypass_budget_once)
                })
                .await
            }
        },
    )
    .await?;
    let Some(first_stage1_resolved) = first_stage1_resolved else {
        sink.on_clusters_found(&state, &run_id, 0, 0);
        sink.on_empty_done(&state, &run_id, candidate_count, false);
        return Ok(());
    };

    let _ = (scope_kind, scope_id);
    {
        let run_id_create = run_id.clone();
        state
            .db
            .write(move |conn| {
                db::create_dedup_run(
                    conn,
                    &run_id_create,
                    scope_kind,
                    scope_id,
                    window_hours,
                    candidate_count,
                )
            })
            .await?;
    }

    // ── Stage 1: batched cross-lingual LLM verification ──────────────────────
    let http = state.http();
    // PR #95 two-phase split, adapted onto the Stage 0.5 architecture:
    // Stage 0.5 planning needs full candidate features (body-text tokens,
    // URLs, timestamps — see `plan_stage1_batches`), so the full rows are
    // required up to that point. For Stage 1 we keep only the lightweight
    // `DedupStage1Candidate` projection (bounded 512-char lead, scan-time
    // identity) and drop the full rows; Stage 2 re-hydrates just the
    // shortlisted cluster ids afterwards.
    let stage1_by_id: Arc<HashMap<i64, db::DedupStage1Candidate>> = Arc::new(
        candidates
            .iter()
            .map(|c| {
                let projected = db::DedupStage1Candidate::from(c);
                (projected.id, projected)
            })
            .collect(),
    );
    drop(candidates);
    let rate_limiter = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy::default()));
    let stage1_ctx = Stage1BatchContext {
        app: app.clone(),
        http: http.clone(),
        bypass_budget_once,
        cancel: Arc::clone(&cancel),
        rate_limiter: Arc::clone(&rate_limiter),
    };
    let mut first_resolved = Some(first_stage1_resolved);
    let (batch_clusters, succeeded_batches, last_parse_err) = match run_stage1_batches_concurrent(
        plan.batches.len(),
        dedup::STAGE2_CONCURRENCY,
        Arc::clone(&cancel),
        Arc::clone(&rate_limiter),
        Stage1WaveMode::Primary,
        |batch_idx| {
            let ctx_task = stage1_ctx.clone();
            let batch_task = plan.batches[batch_idx].clone();
            let by_id_task = Arc::clone(&stage1_by_id);
            let mut resolved_task = if batch_idx == 0 {
                first_resolved.take()
            } else {
                None
            };
            async move {
                run_stage1_batch_step(&ctx_task, &batch_task, &by_id_task, &mut resolved_task).await
            }
        },
    )
    .await
    {
        Stage1WaveResult::Completed {
            ordered_batches,
            succeeded_batches,
            last_parse_err,
        } => (ordered_batches, succeeded_batches, last_parse_err),
        Stage1WaveResult::Cancelled => {
            cancel_persisted_dedup_run(&state, &sink, &run_id, candidate_count).await;
            return Ok(());
        }
        Stage1WaveResult::Failed(e) => {
            finish_dedup_run_best_effort(&state, &run_id, "failed", 0, 0).await;
            return Err(e);
        }
    };

    if succeeded_batches == 0 {
        let err = last_parse_err.unwrap_or_else(|| AppError::code("aiDedupParseError"));
        finish_dedup_run_best_effort(&state, &run_id, "failed", 0, 0).await;
        return Err(err);
    }

    let initial_clusters = dedup::merge_validated_clusters(batch_clusters);

    // ── Stage 1.5: cross-batch reconciliation for multi-batch runs ───────────
    let clusters = if plan.batches.len() > 1 && !cancel.is_cancelled() {
        let recon_plan = dedup::plan_cross_batch_reconciliation_batches(
            &plan.batches,
            &stage1_by_id,
            &initial_clusters,
            &precluster_cfg,
        );
        let recon_candidates = Arc::new(recon_plan.candidates);
        let recon_batches = recon_plan.batches;
        match run_stage1_batches_concurrent(
            recon_batches.len(),
            dedup::STAGE2_CONCURRENCY,
            Arc::clone(&cancel),
            Arc::clone(&rate_limiter),
            Stage1WaveMode::Reconciliation,
            |batch_idx| {
                let ctx_task = stage1_ctx.clone();
                let batch_task = recon_batches[batch_idx].clone();
                let by_id_task = Arc::clone(&recon_candidates);
                async move {
                    run_stage1_batch_step(&ctx_task, &batch_task, &by_id_task, &mut None).await
                }
            },
        )
        .await
        {
            Stage1WaveResult::Completed {
                ordered_batches, ..
            } => {
                let recon_clusters: Vec<dedup::ValidatedCluster> =
                    ordered_batches.into_iter().flatten().collect();
                dedup::apply_cross_batch_reconciliation(initial_clusters, recon_clusters)
            }
            Stage1WaveResult::Cancelled => {
                cancel_persisted_dedup_run(&state, &sink, &run_id, candidate_count).await;
                return Ok(());
            }
            Stage1WaveResult::Failed(_) => initial_clusters,
        }
    } else {
        initial_clusters
    };
    // Stage 1 is over: retain only the shortlisted scan-time identities and
    // drop the lightweight projection before Stage 2 hydration.
    let stage1_values: Vec<db::DedupStage1Candidate> = match Arc::try_unwrap(stage1_by_id) {
        Ok(map) => map.into_values().collect(),
        Err(arc) => arc.values().cloned().collect(),
    };
    let (shortlisted_ids, stage1_identities) =
        dedup::collect_shortlisted_identities(stage1_values, &clusters);
    let total = clusters.len();
    let total_sources: usize = clusters.iter().map(|c| c.article_ids.len()).sum();
    sink.on_clusters_found(&state, &run_id, total, total_sources);

    if total == 0 {
        finish_dedup_run_checked(&state, &run_id, "completed", 0, 0).await?;
        sink.on_empty_done(&state, &run_id, candidate_count, false);
        return Ok(());
    }

    // ── Stage 2 hydration ────────────────────────────────────────────────────
    // The full Stage 0 rows were dropped after the Stage 1 projection; load
    // only the shortlisted cluster ids in one batched query. Each hydrated row
    // is revalidated against its Stage 1 scan-time identity in
    // `resolve_cluster_sources` before Stage 2 synthesis.
    let hydrated = match state
        .db
        .read(move |conn| db::load_dedup_candidates_by_ids(conn, &shortlisted_ids))
        .await
    {
        Ok(rows) => rows,
        Err(e) => {
            finish_dedup_run_best_effort(&state, &run_id, "failed", 0, 0).await;
            return Err(e);
        }
    };

    // ── Stage 2: concurrent per-cluster synthesis + atomic commits ───────────
    let sem = Arc::new(tokio::sync::Semaphore::new(dedup::STAGE2_CONCURRENCY));
    let mut tasks = tokio::task::JoinSet::new();
    for (idx, cluster) in clusters.into_iter().enumerate() {
        let index = idx + 1; // 1-based: `{{current}}/{{total}}` in the UI.
        let app_task = app.clone();
        let sink_task = sink.clone();
        let http_task = http.clone();
        let cancel_task = Arc::clone(&cancel);
        let sem_task = Arc::clone(&sem);
        let rate_limiter_task = Arc::clone(&rate_limiter);
        let bypass_task = bypass_budget_once;
        let run_id_task = run_id.clone();
        let query_task = query.clone();
        let total_task = total;
        let heading_task = references_heading;
        let lang_task = target_lang;
        let feed_title_task = virtual_feed_title;
        // Stage 2 only ever sees hydrated rows for the shortlisted ids. Every
        // row must still match its Stage 1 scan-time identity
        // `(id, guid, feed_id, feed_url)`; a missing or drifted row (deleted,
        // marked read, or id recycled mid-run) skips the whole cluster.
        let Some(sources_task) =
            dedup::resolve_cluster_sources(&cluster, &hydrated, &stage1_identities)
        else {
            sink.on_cluster_skipped(&state, &run_id);
            continue;
        };
        let topic = dedup::cluster_topic(&cluster, &sources_task);
        tasks.spawn(async move {
            let mut provider_label = "unresolved".to_string();
            let mut model_label = "unresolved".to_string();
            let result: AppResult<Option<(i64, String, Vec<i64>)>> = async {
                let Some(_permit) = rate_limiter_task
                    .acquire_stage2_admission(&sem_task, cancel_task.as_ref())
                    .await?
                else {
                    return Ok(None);
                };
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }
                if let Some(reason) = rate_limiter_task.breaker_error() {
                    return Err(AppError::other(reason));
                }
                let resolved = {
                    let state_task = app_task.state::<AppState>();
                    let app_db = app_task.clone();
                    match state_task
                        .db
                        .read(move |conn| {
                            resolve_for_ui(&app_db, conn, AiTaskKind::DedupMerge, bypass_task)
                        })
                        .await
                    {
                        Ok(r) => r,
                        Err(e) if e.code_str() == "aiBudgetExceeded" => return Ok(None),
                        Err(e) => return Err(e),
                    }
                };
                provider_label = resolved.cfg.provider_str().to_string();
                model_label = resolved.cfg.model().to_string();
                sink_task.on_cluster_started(&run_id_task, index, total_task, &topic);
                let images = dedup::extract_cluster_images(&sources_task);
                let system_prompt = dedup::build_stage2_system_prompt(lang_task);
                let base_user_prompt =
                    dedup::build_stage2_user_prompt(&cluster, &sources_task, &images);
                let Some(outcome) = run_stage2_with_recovery(
                    &base_user_prompt,
                    cancel_task.as_ref(),
                    STAGE2_TRANSIENT_RETRY_DELAY,
                    rate_limiter_task.as_ref(),
                    |user_prompt| {
                        let app_call = app_task.clone();
                        let http_call = http_task.clone();
                        let cancel_call = Arc::clone(&cancel_task);
                        let cfg_call = resolved.cfg.clone();
                        let stamp_call = UsageStamp::new(&resolved);
                        let system_call = system_prompt.clone();
                        async move {
                            let res = ai::complete_chat_cancellable(
                                &http_call,
                                &cfg_call,
                                &system_call,
                                &user_prompt,
                                ai::DEDUP_MERGE_MAX_TOKENS,
                                Some(cancel_call.as_ref()),
                            )
                            .await;
                            let state_call = app_call.state::<AppState>();
                            match &res {
                                Ok(o) => {
                                    let status =
                                        usage_status(o.completed, cancel_call.is_cancelled());
                                    stamp_call
                                        .record_pool(&state_call.db, o.usage, status)
                                        .await;
                                }
                                Err(_) => {
                                    stamp_call
                                        .record_pool(
                                            &state_call.db,
                                            ai::TokenUsage::default(),
                                            "error",
                                        )
                                        .await;
                                }
                            }
                            res
                        }
                    },
                )
                .await?
                else {
                    return Ok(None);
                };
                if cancel_task.is_cancelled() {
                    return Ok(None);
                }
                let Some(merged) = dedup::assemble_merged_html(
                    &outcome.text,
                    &cluster,
                    &sources_task,
                    &images,
                    heading_task,
                ) else {
                    return Ok(None);
                };
                let state_task = app_task.state::<AppState>();
                let run_id_commit = run_id_task.clone();
                let cancel_commit = Arc::clone(&cancel_task);
                let reason_commit = cluster.reason.clone();
                let article_ids_commit = cluster.article_ids.clone();
                let merged_title = merged.title.clone();
                state_task
                    .db
                    .write(move |conn| {
                        if cancel_commit.is_cancelled() {
                            return Ok(None);
                        }
                        let merged_article_id = db::commit_dedup_cluster(
                            conn,
                            &db::CommitDedupCluster {
                                run_id: run_id_commit,
                                cluster_index: index,
                                query: query_task,
                                title: merged.title.clone(),
                                reason: reason_commit,
                                published_at: merged.published_at.clone(),
                                content_html: merged.html.clone(),
                                summary: None,
                                body_text: merged.body_text.clone(),
                                image_url: merged.cover_image_url.clone(),
                                virtual_feed_title: feed_title_task.to_string(),
                                sources: sources_task,
                            },
                        )?;
                        Ok(Some((merged_article_id, merged_title, article_ids_commit)))
                    })
                    .await
            }
            .await;

            let state_task = app_task.state::<AppState>();
            match result {
                Ok(Some((merged_article_id, title, source_article_ids))) => {
                    let _ = app_task.emit("feeds-updated", 0);
                    state_task.flush_unread_surfaces(&app_task).await;
                    sink_task.on_cluster_merged(
                        &state_task,
                        ClusterMergeNotification {
                            run_id: &run_id_task,
                            index,
                            total: total_task,
                            merged_article_id,
                            title: &title,
                            source_article_ids: &source_article_ids,
                        },
                    );
                    ClusterOutcome::Merged(MergedClusterOutcome {
                        merged_article_id,
                        source_count: source_article_ids.len(),
                    })
                }
                Ok(None) => {
                    sink_task.on_cluster_skipped(&state_task, &run_id_task);
                    ClusterOutcome::Skipped
                }
                Err(e) => {
                    if cancel_task.is_cancelled()
                        || matches!(
                            e,
                            AppError::Coded("dedupRunNotRunning" | "dedupSourceNotUnread")
                        )
                    {
                        sink_task.on_cluster_skipped(&state_task, &run_id_task);
                        ClusterOutcome::Skipped
                    } else {
                        let sanitized = sanitize_dedup_error(&e.to_string());
                        log::warn!(
                            "dedup stage 2 cluster failed: run_id={} cluster={}/{} topic={:?} provider={} model={} error={}",
                            run_id_task,
                            index,
                            total_task,
                            topic,
                            provider_label,
                            model_label,
                            sanitized
                        );
                        sink_task.on_cluster_failed(
                            &state_task,
                            &run_id_task,
                            index,
                            total_task,
                            &topic,
                            &sanitized,
                        );
                        ClusterOutcome::Failed
                    }
                }
            }
        });
    }

    let mut merged_count = 0usize;
    let mut source_count = 0usize;
    let mut failed_count = 0usize;
    let mut first_merged_article_id: Option<i64> = None;
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok(ClusterOutcome::Merged(merged)) => {
                merged_count += 1;
                source_count += merged.source_count;
                if first_merged_article_id.is_none() {
                    first_merged_article_id = Some(merged.merged_article_id);
                }
            }
            Ok(ClusterOutcome::Skipped) => {}
            Ok(ClusterOutcome::Failed) => failed_count += 1,
            Err(_) => {
                failed_count += 1;
                if let DedupProgressSink::Web = sink {
                    DedupProgressSink::patch_web(&state, &run_id, |job| {
                        job.done_clusters += 1;
                        job.failed_count += 1;
                    });
                }
            }
        }
    }

    let cancelled = cancel.is_cancelled();
    let status = if cancelled { "cancelled" } else { "completed" };
    finish_dedup_run_best_effort(&state, &run_id, status, merged_count, source_count).await;
    sink.on_done(
        &state,
        &run_id,
        DedupDoneReport {
            candidate_count,
            merged_count,
            source_count,
            failed_count,
            cancelled,
            first_merged_article_id,
            stage1_incomplete: false,
        },
    );
    if let DedupProgressSink::Web = sink {
        let _ = app.emit("mobile-sync", ());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_scope_kind_maps_all_article_queries() {
        assert_eq!(dedup_scope_kind(&DedupArticleQuery::All), ("all", None));
        assert_eq!(
            dedup_scope_kind(&DedupArticleQuery::Unread),
            ("unread", None)
        );
        assert_eq!(
            dedup_scope_kind(&DedupArticleQuery::Feed(7)),
            ("feed", Some(7))
        );
        assert_eq!(
            dedup_scope_kind(&DedupArticleQuery::Folder(3)),
            ("folder", Some(3))
        );
        assert_eq!(
            dedup_scope_kind(&DedupArticleQuery::Tag(9)),
            ("tag", Some(9))
        );
        assert_eq!(
            dedup_scope_kind(&DedupArticleQuery::Topic(11)),
            ("topic", Some(11))
        );
    }

    #[tokio::test]
    async fn zero_batch_plan_never_resolves_stage1_budget() {
        // Mirrors the singleton-pruned short-circuit in `run_dedup_job`:
        // when `plan.batches` is empty (first batch len == 0),
        // `resolve_stage1_for_candidates` returns Ok(None) without invoking the
        // budget-gated resolver.
        let called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called_c = Arc::clone(&called);
        let res = resolve_stage1_for_candidates(0, move || {
            called_c.store(true, std::sync::atomic::Ordering::SeqCst);
            async { Err(AppError::code("aiBudgetExceeded")) }
        })
        .await;
        assert!(res.unwrap().is_none());
        assert!(!called.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn plan_stage1_batches_blocking_matches_sync_plan_without_blocking_runtime() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::Duration;

        // Build 260 synthetic candidates with 384-dim narrow-cone vectors so
        // `plan_stage1_batches` performs ~33k pairwise 384-dim dot products.
        let n = 260i64;
        let dim = 384usize;
        let mut candidates = Vec::with_capacity(n as usize);
        let mut vectors = HashMap::with_capacity(n as usize);
        for id in 1..=n {
            let (title, body) = if id == 1 || id == 2 {
                (
                    "OpenAI launches GPT-5 with 256k context".to_string(),
                    "Unified reasoning model released today.".to_string(),
                )
            } else {
                (
                    format!("Synthetic dispatch item zx{id:04} m{}", id * 17),
                    format!("Independent news story body k{id} q{}.", id * 23),
                )
            };
            candidates.push(db::DedupCandidateRow {
                id,
                guid: format!("guid-{id}"),
                feed_id: id,
                feed_url: format!("https://example.com/feed-{id}.xml"),
                folder_id: None,
                feed_title: format!("Feed {id}"),
                title,
                url: Some(format!("https://example.com/post/{id}")),
                published_at: Some("2026-11-28T09:00:00+00:00".to_string()),
                effective_date: "2026-11-28 09:00:00".to_string(),
                content_html: Some(format!("<p>{body}</p>")),
                extracted_html: None,
                summary: None,
                body_text: body,
                image_url: None,
            });
            let mut v = vec![0.0f32; dim];
            v[0] = 0.92;
            if id == 1 || id == 2 {
                v[1] = 0.36;
                v[2] = if id == 1 { 0.08 } else { 0.05 };
            } else {
                let slot = 3 + ((id as usize) % (dim - 3));
                v[slot] = 0.39;
            }
            embeddings::l2_normalize(&mut v);
            vectors.insert(id, v);
        }

        let cfg = dedup::PreclusterConfig::default();
        let expected = dedup::plan_stage1_batches(&candidates, &vectors, &cfg);

        // Run a concurrent 1ms timer on this single-threaded runtime while
        // `plan_stage1_batches_blocking` executes on the blocking pool.
        let done = Arc::new(AtomicBool::new(false));
        let ticks = Arc::new(AtomicUsize::new(0));
        let done_t = Arc::clone(&done);
        let ticks_t = Arc::clone(&ticks);
        let ticker = tokio::spawn(async move {
            while !done_t.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(1)).await;
                ticks_t.fetch_add(1, Ordering::Relaxed);
            }
        });
        // Yield once so the ticker task starts before pre-clustering runs.
        tokio::task::yield_now().await;

        let (plan, returned_candidates) = plan_stage1_batches_blocking(candidates, vectors, cfg)
            .await
            .expect("blocking precluster succeeds");
        done.store(true, Ordering::Relaxed);
        let _ = ticker.await;

        assert_eq!(returned_candidates.len(), n as usize);
        assert_eq!(plan.used_vector_pruning, expected.used_vector_pruning);
        assert_eq!(plan.embedded_count, expected.embedded_count);
        assert_eq!(plan.edge_count, expected.edge_count);
        assert_eq!(plan.pruned_singleton_ids, expected.pruned_singleton_ids);
        assert_eq!(plan.batches.len(), expected.batches.len());
        for (actual, exp) in plan.batches.iter().zip(expected.batches.iter()) {
            assert_eq!(actual.article_ids, exp.article_ids);
            assert_eq!(actual.lead_chars, exp.lead_chars);
            assert_eq!(actual.has_cross_lingual, exp.has_cross_lingual);
            assert_eq!(actual.from_fallback, exp.from_fallback);
        }
        assert!(
            ticks.load(Ordering::Relaxed) > 0,
            "concurrent timer on current_thread runtime must keep ticking while pre-clustering runs"
        );
    }

    #[test]
    fn sanitize_dedup_error_redacts_secrets_flattens_and_truncates() {
        assert_eq!(
            sanitize_dedup_error("aiDedupIncomplete"),
            "aiDedupIncomplete"
        );
        assert_eq!(sanitize_dedup_error("noAiKey"), "noAiKey");

        let raw = "AI API error 401:\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret\nkey=sk-proj-1234567890abcdef and sk-ant-api03-abcdef123456";
        let sanitized = sanitize_dedup_error(raw);
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!sanitized.contains("sk-proj-1234567890abcdef"));
        assert!(!sanitized.contains("sk-ant-api03-abcdef123456"));
        assert!(sanitized.contains("Bearer [REDACTED]"));
        assert!(sanitized.contains("key=[REDACTED]"));

        let long = "x".repeat(400);
        let truncated = sanitize_dedup_error(&long);
        assert_eq!(truncated.chars().count(), STAGE2_ERROR_MAX_CHARS);
        assert!(truncated.ends_with('…'));
    }
    #[test]
    fn sanitize_dedup_error_redacts_header_and_json_assignments() {
        // Header dump: `x-api-key: <key>`.
        let header = sanitize_dedup_error("request failed (x-api-key: sk-header-value-12345)");
        assert!(
            !header.contains("sk-header-value-12345"),
            "leaked: {header}"
        );
        assert!(header.contains("x-api-key: [REDACTED]"), "{header}");

        // JSON body: `"api_key":"<key>"` collapses to `api_key:[REDACTED]`.
        let json = sanitize_dedup_error("{\"error\":{\"api_key\":\"sk-json-value-98765\"}}");
        assert!(!json.contains("sk-json-value-98765"), "leaked: {json}");
        assert!(json.contains("[REDACTED]"), "{json}");

        // Header name alone, value on the next token.
        let split = sanitize_dedup_error("Authorization: Bearer sk-split-token-4242");
        assert!(!split.contains("sk-split-token-4242"), "leaked: {split}");

        // A value without a known secret prefix is still redacted by key.
        let bare = sanitize_dedup_error("api_key: plainvalue12345");
        assert!(!bare.contains("plainvalue12345"), "leaked: {bare}");
    }

    #[test]
    fn is_transient_stage2_error_matches_rate_limit_and_5xx_only() {
        assert!(is_transient_stage2_error(&AppError::other(
            "AI API error 429 Too Many Requests: rate limit"
        )));
        assert!(is_transient_stage2_error(&AppError::other(
            "AI API error 503 Service Unavailable"
        )));
        assert!(is_transient_stage2_error(&AppError::other(
            "request timed out"
        )));
        assert!(!is_transient_stage2_error(&AppError::other(
            "AI API error 400 Bad Request: invalid model"
        )));
        assert!(!is_transient_stage2_error(&AppError::code("noAiKey")));
        // Free-user / hard quota 429 must NOT be treated as a transient retryable error.
        assert!(!is_transient_stage2_error(&AppError::other(
            "AI API error 429 Too Many Requests: You’ve reached the API rate limit for free users. Upgrade to an Agent Plan."
        )));
    }

    fn fast_test_coordinator() -> DedupRateLimitCoordinator {
        DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 2,
            base_backoff: Duration::ZERO,
            max_backoff: Duration::ZERO,
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::ZERO,
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 2,
        })
    }

    #[tokio::test]
    async fn run_stage2_with_recovery_retries_incomplete_once_with_compact_hint() {
        let cancel = CancelSignal::new();
        let coord = fast_test_coordinator();
        let mut prompts = Vec::new();
        let outcome =
            run_stage2_with_recovery("BASE PROMPT", &cancel, Duration::ZERO, &coord, |p| {
                prompts.push(p);
                let attempt = prompts.len();
                async move {
                    Ok(ai::ChatOutcome {
                        text: if attempt == 1 {
                            "partial".to_string()
                        } else {
                            "TITLE: Done\n\nBody.".to_string()
                        },
                        completed: attempt > 1,
                        usage: ai::TokenUsage::default(),
                    })
                }
            })
            .await
            .expect("retry succeeds")
            .expect("not cancelled");

        assert_eq!(prompts.len(), 2);
        assert_eq!(prompts[0], "BASE PROMPT");
        assert!(prompts[1].contains("IMPORTANT:"));
        assert!(outcome.completed);
        assert!(outcome.text.contains("TITLE: Done"));
    }

    #[tokio::test]
    async fn run_stage2_with_recovery_retries_transient_error_once_and_fails_fast_on_400() {
        let cancel = CancelSignal::new();
        let coord = fast_test_coordinator();
        let mut attempts = 0usize;
        let outcome = run_stage2_with_recovery("PROMPT", &cancel, Duration::ZERO, &coord, |_| {
            attempts += 1;
            let cur = attempts;
            async move {
                if cur == 1 {
                    Err(AppError::other("AI API error 429 Too Many Requests"))
                } else {
                    Ok(ai::ChatOutcome {
                        text: "TITLE: OK\n\nBody.".to_string(),
                        completed: true,
                        usage: ai::TokenUsage::default(),
                    })
                }
            }
        })
        .await
        .expect("transient error recovered")
        .expect("not cancelled");
        assert_eq!(attempts, 2);
        assert!(outcome.completed);

        let mut bad_attempts = 0usize;
        let err = match run_stage2_with_recovery("PROMPT", &cancel, Duration::ZERO, &coord, |_| {
            bad_attempts += 1;
            async move { Err(AppError::other("AI API error 400 Bad Request: bad model")) }
        })
        .await
        {
            Err(e) => e,
            Ok(_) => panic!("400 should not retry"),
        };
        assert_eq!(bad_attempts, 1);
        assert!(err.to_string().contains("400 Bad Request"));
    }

    #[tokio::test]
    async fn rate_limit_coordinator_degrades_to_serial_and_applies_shared_exponential_backoff() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let coord = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 2,
            base_backoff: Duration::from_millis(40),
            max_backoff: Duration::from_millis(200),
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::from_millis(20),
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 2,
        }));
        let cancel = Arc::new(CancelSignal::new());

        // First transient 429 degrades concurrency to 1 and sets ~40ms shared cooldown.
        assert!(!coord.is_degraded_to_serial());
        let err = AppError::other("AI API error 429 Too Many Requests: RPM limit");
        let info = ai::parse_ai_rate_limit(&err).unwrap();
        assert_eq!(
            coord.record_rate_limit(info, &err),
            RateLimitDecision::RetryAfterCooldown
        );
        assert!(coord.is_degraded_to_serial());

        // Exponential backoff doubles on 2nd consecutive 429: 40ms -> 80ms.
        assert_eq!(coord.compute_backoff(1), Duration::from_millis(40));
        assert_eq!(coord.compute_backoff(2), Duration::from_millis(80));
        assert_eq!(coord.compute_backoff(3), Duration::from_millis(160));
        assert_eq!(coord.compute_backoff(4), Duration::from_millis(200));

        // Spawn 3 concurrent workers after degradation; verify max in-flight concurrency == 1
        // and that the first worker waits out the shared cooldown.
        let started = tokio::time::Instant::now();
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mut join = tokio::task::JoinSet::new();
        for _ in 0..3 {
            let c = Arc::clone(&coord);
            let sig = Arc::clone(&cancel);
            let act = Arc::clone(&active);
            let max_act = Arc::clone(&max_active);
            join.spawn(async move {
                let slot = c.before_request(&sig).await.unwrap().unwrap();
                let cur = act.fetch_add(1, Ordering::SeqCst) + 1;
                max_act.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(15)).await;
                act.fetch_sub(1, Ordering::SeqCst);
                c.record_success();
                drop(slot);
            });
        }
        while let Some(res) = join.join_next().await {
            res.unwrap();
        }
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            1,
            "after 429 degradation, effective concurrency must drop to 1"
        );
        assert!(
            started.elapsed() >= Duration::from_millis(35),
            "workers must honor shared cooldown before issuing requests"
        );
    }

    #[tokio::test]
    async fn free_user_quota_429_trips_circuit_breaker_immediately_and_skips_remaining_clusters() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let coord = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 1,
            base_backoff: Duration::from_secs(5),
            max_backoff: Duration::from_secs(30),
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::ZERO,
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 2,
        }));
        let cancel = Arc::new(CancelSignal::new());
        let api_calls = Arc::new(AtomicUsize::new(0));
        let mut errors = Vec::new();

        for _ in 0..6 {
            let calls = Arc::clone(&api_calls);
            let res = run_stage2_with_recovery(
                "PROMPT",
                &cancel,
                Duration::ZERO,
                coord.as_ref(),
                |_| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Err(AppError::other(
                            "AI API error 429 Too Many Requests: {error:{code:,message:You’ve reached the API rate limit for free users. Upgrade to an Agent Plan to unlock higher limits and continue using the API without interruption.}}",
                        ))
                    }
                },
            )
            .await;
            errors.push(res.err().expect("cluster must fail").to_string());
        }

        assert_eq!(
            api_calls.load(Ordering::SeqCst),
            1,
            "hard free-user quota 429 must trip breaker on first call with zero retries and zero calls for remaining clusters"
        );
        assert!(coord.is_tripped());
        for msg in &errors {
            assert!(
                msg.contains("quota/free-tier") && msg.contains("upgrade plan"),
                "expected actionable quota summary, got: {msg}"
            );
        }
    }

    #[tokio::test]
    async fn consecutive_transient_429s_trip_circuit_breaker_and_stop_remaining_clusters() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let coord = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 1,
            base_backoff: Duration::from_millis(5),
            max_backoff: Duration::from_millis(20),
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::ZERO,
            max_consecutive_rate_limits: 3,
            max_retries_per_item: 2,
        }));
        let cancel = Arc::new(CancelSignal::new());
        let api_calls = Arc::new(AtomicUsize::new(0));
        let mut errors = Vec::new();

        for _ in 0..8 {
            let calls = Arc::clone(&api_calls);
            let res =
                run_stage2_with_recovery("PROMPT", &cancel, Duration::ZERO, coord.as_ref(), |_| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Err(AppError::other(
                            "AI API error 429 Too Many Requests: Rate limit reached for RPM",
                        ))
                    }
                })
                .await;
            errors.push(res.err().expect("cluster must fail").to_string());
        }

        assert_eq!(
            api_calls.load(Ordering::SeqCst),
            3,
            "circuit breaker must trip after 3 consecutive transient 429s and block the remaining clusters"
        );
        assert!(coord.is_tripped());
        for msg in &errors {
            assert!(
                msg.contains("persisted after backoff") && msg.contains("Retry later"),
                "expected actionable transient rate-limit summary, got: {msg}"
            );
        }
    }

    #[tokio::test]
    async fn cooldown_backoff_wait_responds_immediately_to_cancellation() {
        let coord = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 1,
            base_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(60),
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::ZERO,
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 2,
        }));
        let cancel = Arc::new(CancelSignal::new());

        // Trigger a 30-second cooldown.
        let err = AppError::other("AI API error 429 Too Many Requests (retry-after: 30s): RPM");
        let info = ai::parse_ai_rate_limit(&err).unwrap();
        assert_eq!(
            coord.record_rate_limit(info, &err),
            RateLimitDecision::RetryAfterCooldown
        );

        let cancel_trigger = Arc::clone(&cancel);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel_trigger.cancel();
        });

        let started = tokio::time::Instant::now();
        let slot = coord
            .before_request(&cancel)
            .await
            .expect("cancellation returns Ok(None)");
        assert!(slot.is_none(), "cancelled wait must return Ok(None)");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "cancellation must interrupt 30s backoff wait immediately (elapsed: {:?})",
            started.elapsed()
        );
    }

    #[test]
    fn dedup_done_report_empty_sets_zero_counts_and_cancelled_flag() {
        assert_eq!(
            DedupDoneReport::empty(12, false),
            DedupDoneReport {
                candidate_count: 12,
                merged_count: 0,
                source_count: 0,
                failed_count: 0,
                cancelled: false,
                first_merged_article_id: None,
                stage1_incomplete: false,
            }
        );
        assert_eq!(
            DedupDoneReport::empty(5, true),
            DedupDoneReport {
                candidate_count: 5,
                merged_count: 0,
                source_count: 0,
                failed_count: 0,
                cancelled: true,
                first_merged_article_id: None,
                stage1_incomplete: false,
            }
        );
    }

    #[test]
    fn collect_stage1_batch_sources_filters_missing_and_requires_at_least_two() {
        let make_candidate = |id: i64| db::DedupStage1Candidate {
            id,
            guid: format!("guid-{id}"),
            feed_id: id,
            feed_url: format!("https://example.com/feed-{id}.xml"),
            feed_title: format!("Feed {id}"),
            title: format!("Title {id}"),
            effective_date: "2026-12-24 00:00:00".to_string(),
            lead: format!("Lead {id}"),
        };
        let mut by_id = HashMap::new();
        by_id.insert(1, make_candidate(1));
        by_id.insert(2, make_candidate(2));
        by_id.insert(3, make_candidate(3));

        // Fewer than 2 resolved sources returns None so the caller skips the batch.
        assert!(collect_stage1_batch_sources(&[], &by_id).is_none());
        assert!(collect_stage1_batch_sources(&[1, 99], &by_id).is_none());

        // Preserves batch order and skips missing ids when >= 2 sources resolve.
        let resolved = collect_stage1_batch_sources(&[3, 99, 1], &by_id).expect("two sources");
        let resolved_ids: Vec<i64> = resolved.into_iter().map(|c| c.id).collect();
        assert_eq!(resolved_ids, vec![3, 1]);
    }

    #[tokio::test]
    async fn stage1_concurrent_scheduler_reaches_concurrency_2_and_preserves_batch_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak_in_flight = Arc::new(AtomicUsize::new(0));
        let cancel = Arc::new(CancelSignal::new());
        let rl = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy::default()));

        let res = run_stage1_batches_concurrent(
            4,
            dedup::STAGE2_CONCURRENCY,
            cancel,
            rl,
            Stage1WaveMode::Primary,
            |batch_idx| {
                let in_flight = Arc::clone(&in_flight);
                let peak = Arc::clone(&peak_in_flight);
                async move {
                    let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(cur, Ordering::SeqCst);
                    // Make earlier batches slower so completion order is reversed relative to batch_idx.
                    let delay_ms = match batch_idx {
                        0 => 60,
                        1 => 15,
                        2 => 50,
                        _ => 10,
                    };
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    Ok(Some(Stage1BatchOutcome::Clusters(vec![
                        dedup::ValidatedCluster {
                            topic: format!("batch-{batch_idx}"),
                            article_ids: vec![
                                (batch_idx as i64) * 10 + 1,
                                (batch_idx as i64) * 10 + 2,
                            ],
                            reason: String::new(),
                        },
                    ])))
                }
            },
        )
        .await;

        assert_eq!(
            peak_in_flight.load(Ordering::SeqCst),
            dedup::STAGE2_CONCURRENCY,
            "expected bounded concurrency of {}",
            dedup::STAGE2_CONCURRENCY
        );
        match res {
            Stage1WaveResult::Completed {
                ordered_batches,
                succeeded_batches,
                ..
            } => {
                assert_eq!(succeeded_batches, 4);
                let topics: Vec<String> = ordered_batches
                    .into_iter()
                    .flatten()
                    .map(|c| c.topic)
                    .collect();
                assert_eq!(topics, vec!["batch-0", "batch-1", "batch-2", "batch-3"]);
            }
            _ => panic!("expected Completed wave result"),
        }
    }

    #[tokio::test]
    async fn stage1_concurrent_scheduler_degrades_on_429_and_trips_breaker() {
        let cancel = Arc::new(CancelSignal::new());
        let rl = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy {
            initial_concurrency: 2,
            base_backoff: Duration::from_millis(10),
            max_backoff: Duration::from_millis(20),
            max_jitter: Duration::ZERO,
            degraded_pacing: Duration::ZERO,
            max_consecutive_rate_limits: 4,
            max_retries_per_item: 1,
        }));

        // Batch 0 hits transient 429 -> degrades to serial; batch 1 hits hard quota -> trips breaker.
        let rl_for_spawn = Arc::clone(&rl);
        let cancel_for_spawn = Arc::clone(&cancel);
        let dispatched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let dispatched_for_spawn = Arc::clone(&dispatched);

        let res = run_stage1_batches_concurrent(
            6,
            dedup::STAGE2_CONCURRENCY,
            Arc::clone(&cancel),
            Arc::clone(&rl),
            Stage1WaveMode::Primary,
            move |batch_idx| {
                let rl = Arc::clone(&rl_for_spawn);
                let cancel = Arc::clone(&cancel_for_spawn);
                let dispatched = Arc::clone(&dispatched_for_spawn);
                async move {
                    dispatched.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let Some(_slot) = rl.before_request(&cancel).await? else {
                        return Ok(Some(Stage1BatchOutcome::Cancelled));
                    };
                    if batch_idx == 0 {
                        let transient = AppError::other("AI API error 429 Too Many Requests: RPM");
                        let info = ai::parse_ai_rate_limit(&transient).unwrap();
                        assert_eq!(
                            rl.record_rate_limit(info, &transient),
                            RateLimitDecision::RetryAfterCooldown
                        );
                        assert!(rl.is_degraded_to_serial());
                        return Ok(Some(Stage1BatchOutcome::Clusters(vec![])));
                    }
                    let quota = AppError::other(
                        "AI API error 429 Too Many Requests: You exceeded your current quota",
                    );
                    let info = ai::parse_ai_rate_limit(&quota).unwrap();
                    match rl.record_rate_limit(info, &quota) {
                        RateLimitDecision::CircuitTripped(msg) => Err(AppError::other(msg)),
                        RateLimitDecision::RetryAfterCooldown => {
                            panic!("hard quota must trip circuit breaker immediately")
                        }
                    }
                }
            },
        )
        .await;

        assert!(rl.is_tripped(), "breaker must be tripped");
        assert!(matches!(res, Stage1WaveResult::Failed(_)));
        assert!(
            dispatched.load(std::sync::atomic::Ordering::SeqCst) < 6,
            "breaker must stop dispatching remaining batches"
        );
    }

    #[tokio::test]
    async fn stage1_concurrent_scheduler_aborts_on_cancel_and_batch0_budget_exceeded() {
        // 1. Cancellation aborts long-running in-flight tasks immediately.
        let cancel = Arc::new(CancelSignal::new());
        let rl = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy::default()));
        let cancel_trigger = Arc::clone(&cancel);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            cancel_trigger.cancel();
        });
        let started = tokio::time::Instant::now();
        let cancel_res = run_stage1_batches_concurrent(
            4,
            dedup::STAGE2_CONCURRENCY,
            cancel,
            rl,
            Stage1WaveMode::Primary,
            |_| async move {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(Some(Stage1BatchOutcome::Clusters(vec![])))
            },
        )
        .await;
        assert!(matches!(cancel_res, Stage1WaveResult::Cancelled));
        assert!(started.elapsed() < Duration::from_secs(1));

        // 2. Batch 0 BudgetExceeded fails immediately and aborts other in-flight tasks.
        let cancel2 = Arc::new(CancelSignal::new());
        let rl2 = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy::default()));
        let budget0_res = run_stage1_batches_concurrent(
            4,
            dedup::STAGE2_CONCURRENCY,
            cancel2,
            rl2,
            Stage1WaveMode::Primary,
            |batch_idx| async move {
                if batch_idx == 0 {
                    Ok(Some(Stage1BatchOutcome::BudgetExceeded(AppError::code(
                        "aiBudgetExceeded",
                    ))))
                } else {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    Ok(Some(Stage1BatchOutcome::Clusters(vec![])))
                }
            },
        )
        .await;
        match budget0_res {
            Stage1WaveResult::Failed(e) => assert_eq!(e.code_str(), "aiBudgetExceeded"),
            _ => panic!("expected Failed on batch 0 BudgetExceeded"),
        }

        // 3. Batch > 0 BudgetExceeded stops dispatching new batches and keeps completed results.
        let cancel3 = Arc::new(CancelSignal::new());
        let rl3 = Arc::new(DedupRateLimitCoordinator::new(RateLimitPolicy::default()));
        let budget_later = run_stage1_batches_concurrent(
            5,
            dedup::STAGE2_CONCURRENCY,
            cancel3,
            rl3,
            Stage1WaveMode::Primary,
            |batch_idx| async move {
                if batch_idx == 0 {
                    Ok(Some(Stage1BatchOutcome::Clusters(vec![
                        dedup::ValidatedCluster {
                            topic: "kept".to_string(),
                            article_ids: vec![1, 2],
                            reason: String::new(),
                        },
                    ])))
                } else {
                    Ok(Some(Stage1BatchOutcome::BudgetExceeded(AppError::code(
                        "aiBudgetExceeded",
                    ))))
                }
            },
        )
        .await;
        match budget_later {
            Stage1WaveResult::Completed {
                ordered_batches,
                succeeded_batches,
                ..
            } => {
                assert_eq!(succeeded_batches, 1);
                assert_eq!(ordered_batches.len(), 1);
                assert_eq!(ordered_batches[0][0].topic, "kept");
            }
            _ => panic!("expected Completed preserving batch 0 on later BudgetExceeded"),
        }
    }
}
