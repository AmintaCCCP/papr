#!/usr/bin/env python3
"""Dynamic multi-pool GitHub-hosted macOS runner selector.

Races candidate macOS runner pools (e.g. `macos-15`, `macos-26`, `xcode-27` for
Apple Silicon, or `macos-15-intel`, `macos-26-intel` for Intel) by dispatching
lightweight, cancelable probe runs of `.github/workflows/macos-runner-probe.yml`.

As soon as any candidate pool for a target acquires a runner (`in_progress` or
`completed` with `success`), that pool wins and all other queued/pending probe
runs for that target are immediately cancelled. Because probes run in separate
workflow runs, cancelling losing pools never marks the parent Build or Release
workflow run cancelled or failed.

Pre-merge / fork / fallback safety:
- If the probe workflow does not exist on the target ref yet (HTTP 404/422,
  such as on a PR before the probe workflow is merged to `main`) or the token
  lacks dispatch permission (HTTP 403 on fork PRs), falls back cleanly by
  rotating across the eligible candidate pools.
- If all probes fail or time out before acquiring a runner, cancels pending
  probes and falls back by rotating across the successfully dispatched pools
  (or all configured candidates if none were dispatched).
"""

from __future__ import annotations

import argparse
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import time
from typing import Any, Callable


DEFAULT_PROBE_WORKFLOW = "macos-runner-probe.yml"
DEFAULT_PROBE_REF = "main"
DEFAULT_LOCAL_RUNNER_LABEL = "local-mac-runner"
DEFAULT_TIMEOUT_SECONDS = 240.0
DEFAULT_POLL_INTERVAL_SECONDS = 5.0
DEFAULT_CLEANUP_SWEEP_ATTEMPTS = 2
DEFAULT_CLEANUP_SWEEP_INTERVAL_SECONDS = 3.0
DEFAULT_API_TIMEOUT_SECONDS = 30.0
DEFAULT_FRESH_WIN_WINDOW_SECONDS = 120.0
DEFAULT_COALESCE_WINDOW_SECONDS = 60.0

ACTIVE_PROBE_STATUSES = frozenset({"queued", "in_progress", "pending", "waiting"})

TERMINAL_FAILED_CONCLUSIONS = frozenset(
    {"failure", "cancelled", "timed_out", "startup_failure", "action_required", "stale"}
)

_PROBE_TITLE_RE = re.compile(
    r"^macOS Pool Probe \((?P<runner>.+?) / (?P<request_id>.+)\)$"
)


class ProbeInterrupted(Exception):
    """Raised when SIGINT/SIGTERM interrupts probing so cleanup can run."""


class GitHubAPIError(RuntimeError):
    """Error raised when a `gh api` invocation fails."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass
class TargetSpec:
    """One macOS build target and its ordered candidate runner pools."""

    target: str
    candidates: list[str]
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def fallback_runner(self) -> str:
        return self.candidates[0]


@dataclass
class TargetRace:
    """Mutable state for racing candidate runner pools for one target."""

    spec: TargetSpec
    request_id: str
    fallback_seed: int = 0
    dispatched: list[str] = field(default_factory=list)
    run_ids: dict[str, int] = field(default_factory=dict)
    run_statuses: dict[str, tuple[str, str | None]] = field(default_factory=dict)
    cancelled_run_ids: set[int] = field(default_factory=set)
    winner: str | None = None
    winner_reason: str = ""
    cancel_all_probes: bool = False
    joined_request_id: str | None = None
    joined_run_statuses: dict[str, tuple[str, str | None]] = field(default_factory=dict)
    fallback_dispatched: bool = False

    def expected_title(self, runner: str) -> str:
        return format_probe_title(runner, self.request_id)

    def fallback_pool(self) -> list[str]:
        return self.dispatched if self.dispatched else self.spec.candidates

    def select_fallback_runner(self) -> str:
        pool = self.fallback_pool()
        return pool[self.fallback_seed % len(pool)]

    def resolved_entry(self) -> dict[str, Any]:
        runner = self.winner or self.select_fallback_runner()
        entry = dict(self.spec.extra)
        entry["platform"] = runner
        if "target" not in entry:
            entry["target"] = self.spec.target
        return entry


def _parse_non_negative_int(value: str | None) -> int | None:
    if value is None:
        return None
    stripped = value.strip()
    if not stripped:
        return None
    try:
        parsed = int(stripped)
    except ValueError:
        return None
    return parsed if parsed >= 0 else None


def derive_fallback_seed(
    request_prefix: str = "",
    env: Mapping[str, str] | None = None,
) -> int:
    """Derive a deterministic rotation index for fallback runner selection.

    Combines a run base (`GITHUB_RUN_NUMBER`, `GITHUB_RUN_ID`, or the run
    segment of `request_prefix` such as `build-<run_id>-<attempt>`) with the
    1-based attempt number (`base + max(attempt - 1, 0)`) so consecutive runs
    distribute across candidate pools and retry attempts (`GITHUB_RUN_ATTEMPT`)
    step to the next candidate pool.
    """
    env_map = env if env is not None else {}

    run_number = _parse_non_negative_int(env_map.get("GITHUB_RUN_NUMBER"))
    run_id = _parse_non_negative_int(env_map.get("GITHUB_RUN_ID"))
    env_attempt = _parse_non_negative_int(env_map.get("GITHUB_RUN_ATTEMPT"))

    prefix_run: int | None = None
    prefix_attempt: int | None = None
    match = re.search(r"-(\d+)-(\d+)$", request_prefix.strip())
    if match:
        prefix_run = int(match.group(1))
        prefix_attempt = int(match.group(2))

    if run_number is not None:
        base = run_number
    elif run_id is not None:
        base = run_id
    elif prefix_run is not None:
        base = prefix_run
    else:
        base = 0

    if env_attempt is not None:
        attempt = env_attempt
    elif prefix_attempt is not None:
        attempt = prefix_attempt
    else:
        attempt = 1

    return base + max(attempt - 1, 0)


def format_probe_title(runner: str, request_id: str) -> str:
    """Return the exact `run-name` / `display_title` emitted by macos-runner-probe.yml."""
    return f"macOS Pool Probe ({runner} / {request_id})"


def parse_probe_title(title: str) -> tuple[str, str] | None:
    """Parse `macOS Pool Probe (<runner> / <request_id>)` into `(runner, request_id)`."""
    match = _PROBE_TITLE_RE.match(title.strip())
    if not match:
        return None
    runner = match.group("runner").strip()
    request_id = match.group("request_id").strip()
    if not runner or not request_id:
        return None
    return runner, request_id


def parse_github_timestamp(value: Any) -> datetime | None:
    """Parse a GitHub API ISO-8601 UTC timestamp string into an aware UTC datetime."""
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = f"{raw[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _is_winning_probe_status(status: str, conclusion: str | None) -> bool:
    return status == "in_progress" or (status == "completed" and conclusion == "success")


def _find_fresh_winning_runner(
    candidates: list[str],
    runs: list[dict[str, Any]],
    *,
    now: datetime,
    window_seconds: float,
) -> tuple[str, int | None, datetime] | None:
    """Return `(runner, run_id, timestamp)` for the freshest winning candidate probe.

    Picks the candidate with the newest timestamp within `window_seconds`; ties
    are broken by `candidates` preference order.
    """
    if window_seconds <= 0:
        return None
    candidate_rank = {runner: idx for idx, runner in enumerate(candidates)}
    best: tuple[datetime, int, str, int | None] | None = None

    for run in runs:
        title = str(run.get("display_title") or run.get("name") or "")
        parsed = parse_probe_title(title)
        if parsed is None:
            continue
        runner, _req_id = parsed
        rank = candidate_rank.get(runner)
        if rank is None:
            continue
        status = str(run.get("status") or "")
        raw_conclusion = run.get("conclusion")
        conclusion = str(raw_conclusion) if raw_conclusion is not None else None
        if not _is_winning_probe_status(status, conclusion):
            continue
        ts = parse_github_timestamp(run.get("updated_at")) or parse_github_timestamp(
            run.get("created_at")
        )
        if ts is None:
            continue
        if (now - ts).total_seconds() > window_seconds:
            continue
        run_id_raw = run.get("id")
        run_id = int(run_id_raw) if run_id_raw is not None else None
        candidate_key = (ts, -rank)
        if best is None or candidate_key > (best[0], best[1]):
            best = (ts, -rank, runner, run_id)

    if best is None:
        return None
    return best[2], best[3], best[0]


def _find_coalesceable_wave(
    candidates: list[str],
    runs: list[dict[str, Any]],
    *,
    own_request_id: str,
    now: datetime,
    window_seconds: float,
) -> str | None:
    """Return the newest active sibling `request_id` covering `candidates` within `window_seconds`."""
    if window_seconds <= 0:
        return None
    candidate_set = set(candidates)
    wave_runners: dict[str, set[str]] = {}
    wave_latest_active: dict[str, datetime] = {}

    for run in runs:
        title = str(run.get("display_title") or run.get("name") or "")
        parsed = parse_probe_title(title)
        if parsed is None:
            continue
        runner, req_id = parsed
        if req_id == own_request_id or runner not in candidate_set:
            continue
        wave_runners.setdefault(req_id, set()).add(runner)
        status = str(run.get("status") or "")
        if status not in ACTIVE_PROBE_STATUSES:
            continue
        ts = parse_github_timestamp(run.get("created_at")) or parse_github_timestamp(
            run.get("updated_at")
        )
        if ts is None:
            continue
        if (now - ts).total_seconds() > window_seconds:
            continue
        prev = wave_latest_active.get(req_id)
        if prev is None or ts > prev:
            wave_latest_active[req_id] = ts

    best_req_id: str | None = None
    best_ts: datetime | None = None
    for req_id, latest_ts in wave_latest_active.items():
        if not candidate_set.issubset(wave_runners.get(req_id, set())):
            continue
        if best_ts is None or latest_ts > best_ts:
            best_ts = latest_ts
            best_req_id = req_id

    return best_req_id


def parse_target_specs(raw_json: str) -> list[TargetSpec]:
    """Parse a JSON array of target specifications.

    Each item must be an object containing:
      - `candidates`: non-empty list of runner label strings (in preference order)
      - `target` (or `cli_target`): target triple string
    Any additional keys (e.g. `os`, `args`, `cli_target`) are preserved verbatim
    in the resolved matrix output alongside `"platform": <winning_runner>`.
    """
    payload = json.loads(raw_json)
    if not isinstance(payload, list):
        raise ValueError("targets JSON must be a list")

    specs: list[TargetSpec] = []
    for index, item in enumerate(payload):
        if not isinstance(item, dict):
            raise ValueError(f"target spec at index {index} must be an object")
        candidates = item.get("candidates")
        if (
            not isinstance(candidates, list)
            or not candidates
            or not all(isinstance(c, str) and c.strip() for c in candidates)
        ):
            raise ValueError(
                f"target spec at index {index} requires a non-empty string list 'candidates'"
            )
        target = item.get("target") or item.get("cli_target")
        if not isinstance(target, str) or not target.strip():
            raise ValueError(
                f"target spec at index {index} requires a non-empty 'target' or 'cli_target'"
            )
        # Deduplicate while preserving preference order.
        deduped = list(dict.fromkeys(c.strip() for c in candidates))
        extra = {k: v for k, v in item.items() if k != "candidates"}
        specs.append(TargetSpec(target=target.strip(), candidates=deduped, extra=extra))

    return specs


def _extract_http_status(text: str) -> int | None:
    """Best-effort extraction of HTTP status code from `gh api` error output."""
    for code in (401, 403, 404, 409, 422, 429, 500, 502, 503, 504):
        if f"HTTP {code}" in text or f"({code})" in text or f"status {code}" in text:
            return code
    return None


class GitHubActionsClient:
    """Thin wrapper around `gh api` for dispatching, listing, and cancelling probe runs."""

    def __init__(self, *, api_timeout_seconds: float = DEFAULT_API_TIMEOUT_SECONDS) -> None:
        self.api_timeout_seconds = api_timeout_seconds

    def _run_gh(self, cmd: list[str], *, action: str) -> subprocess.CompletedProcess[str]:
        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=self.api_timeout_seconds,
            )
        except subprocess.TimeoutExpired as exc:
            raise GitHubAPIError(
                f"gh api {action} timed out after {self.api_timeout_seconds:g}s"
            ) from exc
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "").strip()
            raise GitHubAPIError(
                detail or f"gh api {action} failed with exit code {result.returncode}",
                status_code=_extract_http_status(detail),
            )
        return result

    def dispatch_probe(
        self,
        repo: str,
        workflow: str,
        ref: str,
        runner: str,
        request_id: str,
    ) -> None:
        cmd = [
            "gh",
            "api",
            "-X",
            "POST",
            f"repos/{repo}/actions/workflows/{workflow}/dispatches",
            "-f",
            f"ref={ref}",
            "-f",
            f"inputs[runner]={runner}",
            "-f",
            f"inputs[request_id]={request_id}",
        ]
        self._run_gh(cmd, action="dispatch")

    def list_probe_runs(self, repo: str, workflow: str) -> list[dict[str, Any]]:
        cmd = [
            "gh",
            "api",
            f"repos/{repo}/actions/workflows/{workflow}/runs?event=workflow_dispatch&per_page=100",
        ]
        result = self._run_gh(cmd, action="list runs")
        payload = json.loads(result.stdout or "{}")
        runs = payload.get("workflow_runs", [])
        return runs if isinstance(runs, list) else []

    def cancel_run(self, repo: str, run_id: int) -> None:
        cmd = [
            "gh",
            "api",
            "-X",
            "POST",
            f"repos/{repo}/actions/runs/{run_id}/cancel",
        ]
        self._run_gh(cmd, action="cancel")


def _make_request_id(prefix: str, target: str, nonce: str) -> str:
    safe_target = target.replace("/", "-")
    return f"{prefix}-{safe_target}-{nonce}"


def _cancel_run_safe(
    client: Any,
    repo: str,
    run_id: int,
    *,
    reason: str,
    log: Callable[[str], None],
) -> bool:
    """Attempt to cancel a probe run; return True if cancelled or terminally uncancelable."""
    try:
        client.cancel_run(repo, run_id)
        log(f"Cancelled probe run {run_id} ({reason})")
        return True
    except GitHubAPIError as exc:
        log(f"Note: could not cancel probe run {run_id} ({reason}): {exc}")
        # 404 (gone) and 409 (already completed/cannot cancel) are terminal;
        # transient errors (5xx, 429, timeout) return False so sweeps retry.
        return exc.status_code in (404, 409)
    except Exception as exc:  # noqa: BLE001 - best-effort cleanup
        log(f"Note: could not cancel probe run {run_id} ({reason}): {exc}")
        return False


def _update_race_observations(
    races: list[TargetRace],
    runs: list[dict[str, Any]],
) -> None:
    """Match observed workflow runs to own dispatched probes and joined sibling waves.

    `race.run_ids` is strictly populated for probes dispatched by this invocation
    (`race.request_id`), preserving cancellation ownership isolation.
    """
    own_title_lookup: dict[str, tuple[TargetRace, str]] = {}
    joined_title_lookup: dict[str, list[tuple[TargetRace, str]]] = {}
    for race in races:
        for runner in race.dispatched:
            own_title_lookup[race.expected_title(runner)] = (race, runner)
        if race.joined_request_id:
            for runner in race.spec.candidates:
                title = format_probe_title(runner, race.joined_request_id)
                joined_title_lookup.setdefault(title, []).append((race, runner))

    for run in runs:
        title = str(run.get("display_title") or run.get("name") or "")
        status = str(run.get("status") or "")
        conclusion = run.get("conclusion")
        status_pair = (status, str(conclusion) if conclusion is not None else None)

        matched_own = own_title_lookup.get(title)
        if matched_own is not None:
            race, runner = matched_own
            run_id = run.get("id")
            if run_id is not None:
                race.run_ids[runner] = int(run_id)
                race.run_statuses[runner] = status_pair

        matched_joined = joined_title_lookup.get(title)
        if matched_joined:
            for race, runner in matched_joined:
                race.joined_run_statuses[runner] = status_pair


def _cancel_losers_for_race(
    race: TargetRace,
    client: Any,
    repo: str,
    *,
    cancel_all: bool,
    log: Callable[[str], None],
) -> None:
    """Cancel all non-winning (or all) known non-completed probe runs for a race."""
    for runner in race.dispatched:
        if not cancel_all and runner == race.winner:
            continue
        run_id = race.run_ids.get(runner)
        if run_id is None or run_id in race.cancelled_run_ids:
            continue
        status, _ = race.run_statuses.get(runner, ("", None))
        if status == "completed":
            continue
        reason = (
            f"cleanup for {race.spec.target}/{runner}"
            if cancel_all
            else f"lost race to {race.winner} for {race.spec.target}"
        )
        if _cancel_run_safe(client, repo, run_id, reason=reason, log=log):
            race.cancelled_run_ids.add(run_id)


def _has_pending_losers(races: list[TargetRace], *, cancel_all: bool) -> bool:
    for race in races:
        cancel_race_all = cancel_all or race.cancel_all_probes
        for runner in race.dispatched:
            if not cancel_race_all and runner == race.winner:
                continue
            run_id = race.run_ids.get(runner)
            if run_id is None:
                return True
            status, _ = race.run_statuses.get(runner, ("", None))
            if status != "completed" and run_id not in race.cancelled_run_ids:
                return True
    return False


def _dispatch_probes_for_race(
    race: TargetRace,
    *,
    client: Any,
    repo: str,
    probe_workflow: str,
    probe_ref: str,
    log: Callable[[str], None],
) -> tuple[bool, str]:
    """Dispatch probes for all candidates in `race`.

    Returns `(workflow_unavailable, unavailable_detail)`. Sets `race.winner` to
    fallback if zero probes were dispatched.
    """
    workflow_unavailable = False
    unavailable_detail = ""
    dispatch_errors: list[str] = []

    for runner in race.spec.candidates:
        try:
            client.dispatch_probe(
                repo,
                probe_workflow,
                probe_ref,
                runner,
                race.request_id,
            )
            race.dispatched.append(runner)
            log(
                f"Dispatched probe for {race.spec.target} on '{runner}' "
                f"(request_id={race.request_id})"
            )
        except GitHubAPIError as exc:
            dispatch_errors.append(f"{runner}: {exc}")
            if exc.status_code in (401, 403, 404):
                workflow_unavailable = True
                unavailable_detail = str(exc)
                log(
                    f"::notice::Cannot dispatch '{probe_workflow}' on ref '{probe_ref}' "
                    f"({exc}); falling back to rotated macOS runner pools."
                )
                break
            log(
                f"::warning::Failed to dispatch probe for {race.spec.target} "
                f"on '{runner}': {exc}"
            )
        except Exception as exc:  # noqa: BLE001 - fall back cleanly on unexpected error
            dispatch_errors.append(f"{runner}: {exc}")
            log(
                f"::warning::Unexpected error dispatching probe for {race.spec.target} "
                f"on '{runner}': {exc}"
            )

    if not race.dispatched:
        race.winner = race.select_fallback_runner()
        detail = unavailable_detail or "; ".join(dispatch_errors) or "dispatch failed"
        race.winner_reason = f"fallback after dispatch failure ({detail})"
        log(
            f"::notice::No probes dispatched for {race.spec.target}; "
            f"falling back to '{race.winner}'."
        )

    return workflow_unavailable, unavailable_detail


def parse_bool_flag(value: str | None) -> bool:
    """Return True only when `value` is 'true' (ignoring surrounding whitespace and case)."""
    if value is None:
        return False
    return value.strip().lower() == "true"


def normalize_local_runner_label(value: str | None) -> str:
    """Normalize the custom local runner label, falling back to DEFAULT_LOCAL_RUNNER_LABEL."""
    if value is None:
        return DEFAULT_LOCAL_RUNNER_LABEL
    cleaned = value.strip()
    return cleaned if cleaned else DEFAULT_LOCAL_RUNNER_LABEL


def resolve_local_macos_runners(
    specs: list[TargetSpec],
    *,
    local_runner_label: str = DEFAULT_LOCAL_RUNNER_LABEL,
    log: Callable[[str], None] = lambda msg: print(msg, file=sys.stderr),
) -> list[dict[str, Any]]:
    """Resolve all targets to the local self-hosted macOS runner without cloud probing."""
    label = normalize_local_runner_label(local_runner_label)
    platform = ["self-hosted", "macOS", label]
    resolved: list[dict[str, Any]] = []
    for spec in specs:
        entry = dict(spec.extra)
        entry["platform"] = list(platform)
        if "target" not in entry:
            entry["target"] = spec.target
        resolved.append(entry)
        log(
            f"Target {spec.target}: selected local Mac runner {platform}; "
            "skipped cloud macOS runner pool probing."
        )
    return resolved


def select_macos_runners(
    specs: list[TargetSpec],
    *,
    repo: str,
    client: Any,
    probe_workflow: str = DEFAULT_PROBE_WORKFLOW,
    probe_ref: str = DEFAULT_PROBE_REF,
    request_prefix: str = "probe",
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    cleanup_sweep_attempts: int = DEFAULT_CLEANUP_SWEEP_ATTEMPTS,
    cleanup_sweep_interval_seconds: float = DEFAULT_CLEANUP_SWEEP_INTERVAL_SECONDS,
    fresh_win_window_seconds: float = DEFAULT_FRESH_WIN_WINDOW_SECONDS,
    coalesce_window_seconds: float = DEFAULT_COALESCE_WINDOW_SECONDS,
    fallback_seed: int | None = None,
    use_local: bool = False,
    local_runner_label: str = DEFAULT_LOCAL_RUNNER_LABEL,
    monotonic: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
    now_utc: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    nonce_factory: Callable[[], str] = lambda: secrets.token_hex(4),
    log: Callable[[str], None] = lambda msg: print(msg, file=sys.stderr),
) -> list[dict[str, Any]]:
    """Race candidate macOS runner pools for each target spec and return resolved entries."""
    if not specs:
        return []

    if use_local:
        return resolve_local_macos_runners(
            specs,
            local_runner_label=local_runner_label,
            log=log,
        )

    resolved_fallback_seed = (
        fallback_seed
        if fallback_seed is not None
        else derive_fallback_seed(request_prefix=request_prefix, env=None)
    )

    races: list[TargetRace] = [
        TargetRace(
            spec=spec,
            request_id=_make_request_id(request_prefix, spec.target, nonce_factory()),
            fallback_seed=resolved_fallback_seed,
        )
        for spec in specs
    ]

    # Single-candidate specs do not need probing at all.
    active_races: list[TargetRace] = []
    for race in races:
        if len(race.spec.candidates) == 1:
            race.winner = race.spec.candidates[0]
            race.winner_reason = "only candidate pool configured"
            log(
                f"Target {race.spec.target}: selected '{race.winner}' "
                f"({race.winner_reason})."
            )
        else:
            active_races.append(race)

    if not active_races:
        return [race.resolved_entry() for race in races]

    # 1. Check recent probe runs to reuse fresh winners or coalesce onto active sibling waves.
    initial_runs: list[dict[str, Any]] = []
    if fresh_win_window_seconds > 0 or coalesce_window_seconds > 0:
        try:
            initial_runs = client.list_probe_runs(repo, probe_workflow)
        except Exception as exc:  # noqa: BLE001 - pre-dispatch list failure should degrade gracefully
            log(
                f"::warning::Failed to list recent probe runs before dispatch ({exc}); "
                "proceeding with probe dispatch."
            )
            initial_runs = []

    pre_dispatch_now = now_utc()
    workflow_unavailable = False
    unavailable_detail = ""
    for race in active_races:
        fresh_match = _find_fresh_winning_runner(
            race.spec.candidates,
            initial_runs,
            now=pre_dispatch_now,
            window_seconds=fresh_win_window_seconds,
        )
        if fresh_match is not None:
            winner_runner, winner_run_id, _winner_ts = fresh_match
            race.winner = winner_runner
            race.winner_reason = (
                f"reused fresh winning probe (run_id={winner_run_id})"
                if winner_run_id is not None
                else "reused fresh winning probe"
            )
            log(
                f"Target {race.spec.target}: '{race.winner}' selected "
                f"({race.winner_reason}); skipped probe dispatch."
            )
            continue

        sibling_req_id = _find_coalesceable_wave(
            race.spec.candidates,
            initial_runs,
            own_request_id=race.request_id,
            now=pre_dispatch_now,
            window_seconds=coalesce_window_seconds,
        )
        if sibling_req_id is not None:
            race.joined_request_id = sibling_req_id
            log(
                f"Target {race.spec.target}: coalesced onto active sibling probe wave "
                f"(request_id={sibling_req_id}); skipped probe dispatch."
            )
            continue

        if workflow_unavailable:
            race.winner = race.select_fallback_runner()
            race.winner_reason = f"probe workflow unavailable ({unavailable_detail})"
            continue

        workflow_unavailable, unavailable_detail = _dispatch_probes_for_race(
            race,
            client=client,
            repo=repo,
            probe_workflow=probe_workflow,
            probe_ref=probe_ref,
            log=log,
        )

    if initial_runs:
        _update_race_observations(
            [r for r in active_races if r.joined_request_id is not None],
            initial_runs,
        )

    interrupted = False
    try:
        # 2. Poll until every active race has a winner or timeout expires.
        deadline = monotonic() + timeout_seconds
        while any(race.winner is None for race in active_races):
            try:
                runs = client.list_probe_runs(repo, probe_workflow)
                _update_race_observations(active_races, runs)
            except Exception as exc:  # noqa: BLE001 - transient API error should not abort race
                log(f"::warning::Transient error listing probe runs: {exc}")
                runs = []

            poll_now = now_utc()
            for race in active_races:
                if race.winner is not None:
                    # Cancel any late-appearing losers while other targets are still racing.
                    _cancel_losers_for_race(
                        race,
                        client,
                        repo,
                        cancel_all=race.cancel_all_probes,
                        log=log,
                    )
                    continue

                # Evaluate own dispatched candidates in preference order so same-poll
                # ties prefer earlier pools (e.g. macos-15 over macos-26 over xcode-27).
                for runner in race.dispatched:
                    status, conclusion = race.run_statuses.get(runner, ("", None))
                    if _is_winning_probe_status(status, conclusion):
                        race.winner = runner
                        race.winner_reason = (
                            f"acquired runner first (status={status}"
                            + (f", conclusion={conclusion}" if conclusion else "")
                            + ")"
                        )
                        log(
                            f"Target {race.spec.target}: '{race.winner}' won "
                            f"({race.winner_reason})."
                        )
                        _cancel_losers_for_race(
                            race, client, repo, cancel_all=False, log=log
                        )
                        break

                # Evaluate joined sibling wave in preference order.
                if race.winner is None and race.joined_request_id:
                    for runner in race.spec.candidates:
                        status, conclusion = race.joined_run_statuses.get(
                            runner, ("", None)
                        )
                        if _is_winning_probe_status(status, conclusion):
                            race.winner = runner
                            race.winner_reason = (
                                f"coalesced sibling probe won "
                                f"(request_id={race.joined_request_id}, status={status}"
                                + (f", conclusion={conclusion}" if conclusion else "")
                                + ")"
                            )
                            log(
                                f"Target {race.spec.target}: '{race.winner}' won "
                                f"({race.winner_reason})."
                            )
                            break

                # Check for any fresh cross-run winning probe for this target's candidates.
                if race.winner is None and runs:
                    fresh_match = _find_fresh_winning_runner(
                        race.spec.candidates,
                        runs,
                        now=poll_now,
                        window_seconds=fresh_win_window_seconds,
                    )
                    if fresh_match is not None:
                        ext_runner, ext_run_id, _ext_ts = fresh_match
                        race.winner = ext_runner
                        race.winner_reason = (
                            f"reused fresh external probe win (run_id={ext_run_id})"
                            if ext_run_id is not None
                            else "reused fresh external probe win"
                        )
                        log(
                            f"Target {race.spec.target}: '{race.winner}' selected "
                            f"({race.winner_reason})."
                        )
                        if race.dispatched:
                            race.cancel_all_probes = True
                            _cancel_losers_for_race(
                                race, client, repo, cancel_all=True, log=log
                            )

                # Handle terminal failure of joined sibling wave or own dispatched probes.
                if race.winner is None and race.joined_request_id and not race.dispatched:
                    sibling_all_failed = all(
                        race.joined_run_statuses.get(r, ("", None))[0] == "completed"
                        and race.joined_run_statuses.get(r, ("", None))[1]
                        in TERMINAL_FAILED_CONCLUSIONS
                        for r in race.spec.candidates
                    )
                    if sibling_all_failed:
                        failed_sibling_id = race.joined_request_id
                        race.joined_request_id = None
                        if (
                            not race.fallback_dispatched
                            and not workflow_unavailable
                            and (deadline - monotonic()) > 0
                        ):
                            race.fallback_dispatched = True
                            log(
                                f"::notice::Coalesced sibling probe wave "
                                f"(request_id={failed_sibling_id}) ended without success "
                                f"for {race.spec.target}; dispatching own probe wave."
                            )
                            workflow_unavailable, unavailable_detail = (
                                _dispatch_probes_for_race(
                                    race,
                                    client=client,
                                    repo=repo,
                                    probe_workflow=probe_workflow,
                                    probe_ref=probe_ref,
                                    log=log,
                                )
                            )
                        else:
                            race.winner = race.select_fallback_runner()
                            race.winner_reason = (
                                "coalesced sibling probe wave ended without success"
                            )
                            log(
                                f"::warning::Coalesced sibling probe wave "
                                f"(request_id={failed_sibling_id}) ended without success "
                                f"for {race.spec.target}; falling back to '{race.winner}'."
                            )
                elif race.winner is None and race.dispatched:
                    all_failed = all(
                        race.run_statuses.get(r, ("", None))[0] == "completed"
                        and race.run_statuses.get(r, ("", None))[1]
                        in TERMINAL_FAILED_CONCLUSIONS
                        for r in race.dispatched
                    )
                    if all_failed:
                        race.winner = race.select_fallback_runner()
                        race.winner_reason = "all probe runs ended without success"
                        log(
                            f"::warning::All probe runs failed/cancelled for "
                            f"{race.spec.target}; falling back to '{race.winner}'."
                        )

            if all(race.winner is not None for race in active_races):
                break

            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            sleep(min(poll_interval_seconds, remaining))

        # 3. Any still-unresolved races hit timeout -> cancel all pending probes
        #    (including the fallback pool's probe so it won't compete with the
        #    actual build job) and fall back to a rotated eligible candidate.
        for race in active_races:
            if race.winner is None:
                race.winner = race.select_fallback_runner()
                race.winner_reason = f"timed out after {timeout_seconds:g}s"
                race.cancel_all_probes = True
                log(
                    f"::warning::Timed out waiting for macOS probe runner for "
                    f"{race.spec.target} after {timeout_seconds:g}s; "
                    f"falling back to '{race.winner}'."
                )
    except ProbeInterrupted:
        interrupted = True
        log("::notice::Probe interrupted by signal; cancelling pending probe runs.")
        raise
    finally:
        # 4. Always cancel losing (or all, if interrupted/timed out) probe runs,
        #    including a brief sweep for late-appearing runs not yet visible.
        dispatched_races = [r for r in active_races if r.dispatched]
        if dispatched_races:
            for race in dispatched_races:
                _cancel_losers_for_race(
                    race,
                    client,
                    repo,
                    cancel_all=interrupted or race.cancel_all_probes,
                    log=log,
                )
            sweeps = 0
            while (
                not interrupted
                and sweeps < cleanup_sweep_attempts
                and _has_pending_losers(dispatched_races, cancel_all=False)
            ):
                sweeps += 1
                if cleanup_sweep_interval_seconds > 0:
                    sleep(cleanup_sweep_interval_seconds)
                try:
                    runs = client.list_probe_runs(repo, probe_workflow)
                    _update_race_observations(dispatched_races, runs)
                except Exception as exc:  # noqa: BLE001
                    log(f"Note: cleanup sweep failed to list probe runs: {exc}")
                    break
                for race in dispatched_races:
                    _cancel_losers_for_race(
                        race,
                        client,
                        repo,
                        cancel_all=race.cancel_all_probes,
                        log=log,
                    )

    return [race.resolved_entry() for race in races]


def write_github_output(output_path: str, name: str, value: str) -> None:
    with open(output_path, "a", encoding="utf-8") as fh:
        fh.write(f"{name}={value}\n")


def _install_signal_handlers() -> None:
    interrupted = False

    def _handle_signal(signum: int, _frame: Any) -> None:
        nonlocal interrupted
        if interrupted:
            # Allow in-flight finally-block probe cancellation to finish cleanly.
            return
        interrupted = True
        raise ProbeInterrupted(f"received signal {signum}")

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, _handle_signal)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Dynamically select fastest available GitHub-hosted macOS runner pool(s)."
    )
    parser.add_argument(
        "--repo",
        default=os.environ.get("REPO") or os.environ.get("GITHUB_REPOSITORY"),
        help="GitHub repository in owner/name format (defaults to $REPO or $GITHUB_REPOSITORY).",
    )
    parser.add_argument(
        "--targets",
        required=True,
        help="JSON array of target specs with 'target'/'cli_target' and 'candidates'.",
    )
    parser.add_argument(
        "--probe-workflow",
        default=DEFAULT_PROBE_WORKFLOW,
        help=f"Probe workflow filename (default: {DEFAULT_PROBE_WORKFLOW}).",
    )
    parser.add_argument(
        "--probe-ref",
        default=DEFAULT_PROBE_REF,
        help=f"Git ref to dispatch the probe workflow on (default: {DEFAULT_PROBE_REF}).",
    )
    parser.add_argument(
        "--request-prefix",
        default="probe",
        help="Prefix for probe correlation IDs (e.g. build-<run_id>-<attempt>).",
    )
    parser.add_argument(
        "--timeout-seconds",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"Maximum wait time in seconds before falling back (default: {DEFAULT_TIMEOUT_SECONDS:g}).",
    )
    parser.add_argument(
        "--poll-interval-seconds",
        type=float,
        default=DEFAULT_POLL_INTERVAL_SECONDS,
        help=f"Polling interval in seconds (default: {DEFAULT_POLL_INTERVAL_SECONDS:g}).",
    )
    parser.add_argument(
        "--fresh-win-window-seconds",
        type=float,
        default=DEFAULT_FRESH_WIN_WINDOW_SECONDS,
        help=(
            "Reuse a recent winning probe within this many seconds before dispatching "
            f"(default: {DEFAULT_FRESH_WIN_WINDOW_SECONDS:g})."
        ),
    )
    parser.add_argument(
        "--coalesce-window-seconds",
        type=float,
        default=DEFAULT_COALESCE_WINDOW_SECONDS,
        help=(
            "Coalesce onto an active sibling probe wave started within this many seconds "
            f"(default: {DEFAULT_COALESCE_WINDOW_SECONDS:g})."
        ),
    )
    parser.add_argument(
        "--github-output",
        default=os.environ.get("GITHUB_OUTPUT"),
        help="Optional path to $GITHUB_OUTPUT file.",
    )
    parser.add_argument(
        "--output-name",
        default="macos",
        help="Output variable name written to --github-output (default: macos).",
    )
    parser.add_argument(
        "--fallback-seed",
        type=int,
        default=None,
        help="Optional integer seed for rotating fallback runner selection.",
    )
    parser.add_argument(
        "--use-local",
        default="",
        help="Set to 'true' (case-insensitive) to route macOS builds to the local self-hosted runner and skip cloud probing.",
    )
    parser.add_argument(
        "--local-runner-label",
        default=DEFAULT_LOCAL_RUNNER_LABEL,
        help=f"Custom label for the local self-hosted macOS runner (default: {DEFAULT_LOCAL_RUNNER_LABEL}).",
    )
    args = parser.parse_args(argv)

    specs = parse_target_specs(args.targets)
    if not specs:
        compact = "[]"
        print(compact)
        if args.github_output:
            write_github_output(args.github_output, args.output_name, compact)
        return 0

    if parse_bool_flag(args.use_local):
        resolved = resolve_local_macos_runners(
            specs,
            local_runner_label=args.local_runner_label,
        )
    else:
        fallback_seed = (
            args.fallback_seed
            if args.fallback_seed is not None
            else derive_fallback_seed(request_prefix=args.request_prefix, env=os.environ)
        )

        if not args.repo:
            print(
                "::warning::Missing repository (--repo or GITHUB_REPOSITORY); "
                "falling back to rotated macOS runner pools.",
                file=sys.stderr,
            )
            resolved = [
                TargetRace(
                    spec=spec,
                    request_id="fallback",
                    fallback_seed=fallback_seed,
                ).resolved_entry()
                for spec in specs
            ]
        else:
            _install_signal_handlers()
            client = GitHubActionsClient()
            try:
                resolved = select_macos_runners(
                    specs,
                    repo=args.repo,
                    client=client,
                    probe_workflow=args.probe_workflow,
                    probe_ref=args.probe_ref,
                    request_prefix=args.request_prefix,
                    timeout_seconds=args.timeout_seconds,
                    poll_interval_seconds=args.poll_interval_seconds,
                    fresh_win_window_seconds=args.fresh_win_window_seconds,
                    coalesce_window_seconds=args.coalesce_window_seconds,
                    fallback_seed=fallback_seed,
                )
            except ProbeInterrupted:
                return 130

    compact = json.dumps(resolved, separators=(",", ":"))
    print(compact)
    if args.github_output:
        write_github_output(args.github_output, args.output_name, compact)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
