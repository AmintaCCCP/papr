#!/usr/bin/env python3
"""Unit tests for scripts/select-macos-runner.py."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "select-macos-runner.py"
SPEC = importlib.util.spec_from_file_location("select_macos_runner", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
selector = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = selector
SPEC.loader.exec_module(selector)


class FakeClock:
    def __init__(self, start_utc: datetime | None = None) -> None:
        self.now = 0.0
        self.start_utc = start_utc or datetime(2026, 12, 23, 13, 7, 0, tzinfo=timezone.utc)

    def monotonic(self) -> float:
        return self.now

    def now_utc(self) -> datetime:
        return self.start_utc + timedelta(seconds=self.now)

    def sleep(self, seconds: float) -> None:
        self.now += max(0.0, seconds)


class FakeActionsClient:
    """In-memory fake GitHub Actions API client for deterministic testing."""

    def __init__(
        self,
        *,
        dispatch_errors: dict[str, Exception] | None = None,
        poll_snapshots: list[list[dict] | Exception] | None = None,
        cancel_errors: dict[int, Exception | list[Exception | None]] | None = None,
    ) -> None:
        self.dispatch_errors = dispatch_errors or {}
        self.poll_snapshots = list(poll_snapshots or [])
        self.cancel_errors: dict[int, Exception | list[Exception | None]] = {
            k: (list(v) if isinstance(v, list) else v)
            for k, v in (cancel_errors or {}).items()
        }
        self.dispatched: list[tuple[str, str, str, str, str]] = []
        self.cancelled: list[int] = []
        self.cancel_attempts: list[int] = []
        self.poll_count = 0

    def dispatch_probe(
        self,
        repo: str,
        workflow: str,
        ref: str,
        runner: str,
        request_id: str,
    ) -> None:
        if runner in self.dispatch_errors:
            raise self.dispatch_errors[runner]
        if "*" in self.dispatch_errors:
            raise self.dispatch_errors["*"]
        self.dispatched.append((repo, workflow, ref, runner, request_id))

    def list_probe_runs(self, _repo: str, _workflow: str) -> list[dict]:
        self.poll_count += 1
        if not self.poll_snapshots:
            return []
        item = (
            self.poll_snapshots.pop(0)
            if len(self.poll_snapshots) > 1
            else self.poll_snapshots[0]
        )
        if isinstance(item, Exception):
            raise item
        return item

    def cancel_run(self, _repo: str, run_id: int) -> None:
        self.cancel_attempts.append(run_id)
        if run_id in self.cancel_errors:
            err = self.cancel_errors[run_id]
            if isinstance(err, list):
                if err:
                    next_err = err.pop(0)
                    if next_err is not None:
                        raise next_err
            else:
                raise err
        self.cancelled.append(run_id)


def make_run(
    run_id: int,
    runner: str,
    request_id: str,
    *,
    status: str = "queued",
    conclusion: str | None = None,
    created_at: str | None = None,
    updated_at: str | None = None,
) -> dict:
    run: dict = {
        "id": run_id,
        "display_title": selector.format_probe_title(runner, request_id),
        "status": status,
        "conclusion": conclusion,
    }
    if created_at is not None:
        run["created_at"] = created_at
    if updated_at is not None:
        run["updated_at"] = updated_at
    return run


class TestParseTargetSpecs(unittest.TestCase):
    def test_parses_build_and_release_specs_and_deduplicates_candidates(self) -> None:
        raw = json.dumps(
            [
                {
                    "target": "aarch64-apple-darwin",
                    "candidates": ["macos-15", "macos-26", "macos-15", "xcode-27"],
                },
                {
                    "cli_target": "x86_64-apple-darwin",
                    "candidates": ["macos-15-intel", "macos-26-intel"],
                    "os": "macos",
                    "args": "--target x86_64-apple-darwin",
                },
            ]
        )
        specs = selector.parse_target_specs(raw)
        self.assertEqual(len(specs), 2)
        self.assertEqual(specs[0].target, "aarch64-apple-darwin")
        self.assertEqual(specs[0].candidates, ["macos-15", "macos-26", "xcode-27"])
        self.assertEqual(specs[1].target, "x86_64-apple-darwin")
        self.assertEqual(specs[1].candidates, ["macos-15-intel", "macos-26-intel"])
        self.assertEqual(specs[1].extra["os"], "macos")
        self.assertEqual(specs[1].extra["args"], "--target x86_64-apple-darwin")

    def test_rejects_invalid_specs(self) -> None:
        with self.assertRaises(ValueError):
            selector.parse_target_specs("{}")
        with self.assertRaises(ValueError):
            selector.parse_target_specs('[{"target": "aarch64-apple-darwin", "candidates": []}]')
        with self.assertRaises(ValueError):
            selector.parse_target_specs('[{"candidates": ["macos-15"]}]')


class TestSelectMacosRunners(unittest.TestCase):
    def test_fastest_pool_wins_and_cancels_queued_losers(self) -> None:
        req_id = "build-42-1-aarch64-apple-darwin-aaaa1111"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],
                [
                    make_run(101, "macos-15", req_id, status="queued"),
                    make_run(102, "macos-26", req_id, status="queued"),
                    make_run(103, "xcode-27", req_id, status="queued"),
                    # Unrelated concurrent run from another PR must never be cancelled
                    make_run(999, "macos-15", "build-99-1-aarch64-apple-darwin-ffff9999", status="queued"),
                ],
                [
                    make_run(101, "macos-15", req_id, status="queued"),
                    make_run(102, "macos-26", req_id, status="queued"),
                    make_run(103, "xcode-27", req_id, status="in_progress"),
                    make_run(999, "macos-15", "build-99-1-aarch64-apple-darwin-ffff9999", status="queued"),
                ],
            ]
        )
        clock = FakeClock()
        logs: list[str] = []

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-42-1",
            timeout_seconds=60.0,
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "aaaa1111",
            log=logs.append,
        )

        self.assertEqual(
            result,
            [{"platform": "xcode-27", "target": "aarch64-apple-darwin"}],
        )
        self.assertEqual(sorted(client.cancelled), [101, 102])
        self.assertNotIn(103, client.cancelled)
        self.assertNotIn(999, client.cancelled)

    def test_same_poll_tie_prefers_earlier_candidate_order(self) -> None:
        req_id = "build-1-1-aarch64-apple-darwin-12345678"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(201, "macos-15", req_id, status="completed", conclusion="success"),
                    make_run(202, "macos-26", req_id, status="in_progress"),
                    make_run(203, "xcode-27", req_id, status="queued"),
                ]
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-1-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "12345678",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(sorted(client.cancelled), [202, 203])

    def test_parallel_multi_target_racing_preserves_release_metadata(self) -> None:
        nonces = iter(["arm1", "x641"])
        arm_req = "release-7-1-aarch64-apple-darwin-arm1"
        x64_req = "release-7-1-x86_64-apple-darwin-x641"
        specs = selector.parse_target_specs(
            json.dumps(
                [
                    {
                        "target": "aarch64-apple-darwin",
                        "candidates": ["macos-15", "macos-26", "xcode-27"],
                        "os": "macos",
                        "args": "--target aarch64-apple-darwin",
                        "cli_target": "aarch64-apple-darwin",
                    },
                    {
                        "target": "x86_64-apple-darwin",
                        "candidates": ["macos-15-intel", "macos-26-intel"],
                        "os": "macos",
                        "args": "--target x86_64-apple-darwin",
                        "cli_target": "x86_64-apple-darwin",
                    },
                ]
            )
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],
                # Poll 1: arm64 won by macos-26; x64 still queued
                [
                    make_run(301, "macos-15", arm_req, status="queued"),
                    make_run(302, "macos-26", arm_req, status="in_progress"),
                    make_run(303, "xcode-27", arm_req, status="queued"),
                    make_run(401, "macos-15-intel", x64_req, status="queued"),
                    make_run(402, "macos-26-intel", x64_req, status="queued"),
                ],
                # Poll 2: x64 won by macos-15-intel
                [
                    make_run(301, "macos-15", arm_req, status="completed", conclusion="cancelled"),
                    make_run(302, "macos-26", arm_req, status="completed", conclusion="success"),
                    make_run(303, "xcode-27", arm_req, status="completed", conclusion="cancelled"),
                    make_run(401, "macos-15-intel", x64_req, status="in_progress"),
                    make_run(402, "macos-26-intel", x64_req, status="queued"),
                ],
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="release-7-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: next(nonces),
            log=lambda _m: None,
        )

        self.assertEqual(
            result,
            [
                {
                    "platform": "macos-26",
                    "target": "aarch64-apple-darwin",
                    "os": "macos",
                    "args": "--target aarch64-apple-darwin",
                    "cli_target": "aarch64-apple-darwin",
                },
                {
                    "platform": "macos-15-intel",
                    "target": "x86_64-apple-darwin",
                    "os": "macos",
                    "args": "--target x86_64-apple-darwin",
                    "cli_target": "x86_64-apple-darwin",
                },
            ],
        )
        self.assertEqual(sorted(client.cancelled), [301, 303, 402])

    def test_pre_merge_pr_404_falls_back_to_primary_pool(self) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            dispatch_errors={
                "*": selector.GitHubAPIError(
                    "gh: Not Found (HTTP 404)", status_code=404
                )
            }
        )
        clock = FakeClock()
        logs: list[str] = []

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            log=logs.append,
        )

        self.assertEqual(
            result,
            [{"platform": "macos-15", "target": "aarch64-apple-darwin"}],
        )
        # Only the single pre-dispatch list check runs; no post-dispatch polling occurs.
        self.assertEqual(client.poll_count, 1)
        self.assertEqual(client.dispatched, [])
        self.assertTrue(any("::notice::" in line for line in logs))

    def test_fork_pr_403_falls_back_cleanly(self) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"x86_64-apple-darwin","candidates":["macos-15-intel","macos-26-intel"]}]'
        )
        client = FakeActionsClient(
            dispatch_errors={
                "*": selector.GitHubAPIError(
                    "gh: Resource not accessible by integration (HTTP 403)",
                    status_code=403,
                )
            }
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            log=lambda _m: None,
        )

        self.assertEqual(
            result,
            [{"platform": "macos-15-intel", "target": "x86_64-apple-darwin"}],
        )

    def test_partial_dispatch_rejection_still_races_remaining_candidates(self) -> None:
        req_id = "build-5-1-aarch64-apple-darwin-abcd"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            dispatch_errors={
                "xcode-27": selector.GitHubAPIError(
                    "HTTP 422: invalid choice", status_code=422
                )
            },
            poll_snapshots=[
                [
                    make_run(501, "macos-15", req_id, status="queued"),
                    make_run(502, "macos-26", req_id, status="in_progress"),
                ]
            ],
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-5-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "abcd",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-26")
        self.assertEqual(client.cancelled, [501])

    def test_all_probes_failed_falls_back_immediately_without_timeout(self) -> None:
        req_id = "build-6-1-aarch64-apple-darwin-beef"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(601, "macos-15", req_id, status="completed", conclusion="cancelled"),
                    make_run(602, "xcode-27", req_id, status="completed", conclusion="failure"),
                ]
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-6-1",
            timeout_seconds=90.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "beef",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(clock.now, 0.0)

    def test_timeout_cancels_pending_probes_and_falls_back(self) -> None:
        req_id = "build-8-1-aarch64-apple-darwin-cafe"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(701, "macos-15", req_id, status="queued"),
                    make_run(702, "macos-26", req_id, status="queued"),
                    make_run(703, "xcode-27", req_id, status="queued"),
                ]
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-8-1",
            timeout_seconds=15.0,
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "cafe",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "xcode-27")
        # All pending probes (including fallback pool) are cancelled on timeout
        self.assertEqual(sorted(client.cancelled), [701, 702, 703])

    def test_default_timeout_is_240_seconds_and_falls_back_promptly(self) -> None:
        self.assertEqual(selector.DEFAULT_TIMEOUT_SECONDS, 240.0)
        req_id = "build-8b-1-aarch64-apple-darwin-9090"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(711, "macos-15", req_id, status="queued"),
                    make_run(712, "macos-26", req_id, status="queued"),
                    make_run(713, "xcode-27", req_id, status="queued"),
                ]
            ]
        )
        clock = FakeClock()
        logs: list[str] = []

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-8b-1",
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "9090",
            log=logs.append,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(clock.now, 240.0)
        self.assertEqual(sorted(client.cancelled), [711, 712, 713])
        self.assertTrue(any("after 240s" in line for line in logs))

    def test_late_appearing_loser_is_cancelled_during_cleanup_sweep(self) -> None:
        req_id = "build-9-1-aarch64-apple-darwin-9999"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],
                # Poll 1: macos-15 already won, xcode-27 hasn't appeared in API yet
                [make_run(801, "macos-15", req_id, status="in_progress")],
                # Cleanup sweep 1: xcode-27 appears and gets cancelled
                [
                    make_run(801, "macos-15", req_id, status="completed", conclusion="success"),
                    make_run(802, "xcode-27", req_id, status="queued"),
                ],
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-9-1",
            cleanup_sweep_attempts=2,
            cleanup_sweep_interval_seconds=3.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "9999",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(client.cancelled, [802])

    def test_transient_cancel_error_is_retried_during_cleanup_sweep(self) -> None:
        req_id = "build-10-1-aarch64-apple-darwin-1010"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],
                [
                    make_run(901, "macos-15", req_id, status="in_progress"),
                    make_run(902, "xcode-27", req_id, status="queued"),
                ],
                [
                    make_run(901, "macos-15", req_id, status="completed", conclusion="success"),
                    make_run(902, "xcode-27", req_id, status="queued"),
                ],
            ],
            cancel_errors={
                # First two attempts (poll + immediate finally) fail transiently;
                # cleanup sweep retries and succeeds.
                902: [
                    selector.GitHubAPIError("HTTP 502 Bad Gateway", status_code=502),
                    selector.GitHubAPIError("HTTP 503 Service Unavailable", status_code=503),
                    None,
                ],
            },
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-10-1",
            cleanup_sweep_attempts=2,
            cleanup_sweep_interval_seconds=3.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "1010",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(client.cancelled, [902])
        self.assertEqual(client.cancel_attempts, [902, 902, 902])

    def test_terminal_409_cancel_error_does_not_retry(self) -> None:
        req_id = "build-11-1-aarch64-apple-darwin-1111"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(911, "macos-15", req_id, status="in_progress"),
                    make_run(912, "xcode-27", req_id, status="queued"),
                ]
            ],
            cancel_errors={
                912: selector.GitHubAPIError(
                    "HTTP 409: Cannot cancel a workflow run that is completed",
                    status_code=409,
                )
            },
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-11-1",
            cleanup_sweep_attempts=2,
            cleanup_sweep_interval_seconds=3.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "1111",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(client.cancel_attempts, [912])
        self.assertEqual(clock.now, 0.0)

    def test_interrupt_cancels_all_known_pending_probes(self) -> None:
        req_id = "build-12-1-aarch64-apple-darwin-1212"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(921, "macos-15", req_id, status="queued"),
                    make_run(922, "xcode-27", req_id, status="queued"),
                ]
            ]
        )

        def interrupt_on_sleep(_seconds: float) -> None:
            raise selector.ProbeInterrupted("received signal 15")

        with self.assertRaises(selector.ProbeInterrupted):
            selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix="build-12-1",
                timeout_seconds=60.0,
                poll_interval_seconds=5.0,
                monotonic=lambda: 0.0,
                sleep=interrupt_on_sleep,
                nonce_factory=lambda: "1212",
                log=lambda _m: None,
            )

        self.assertEqual(sorted(client.cancelled), [921, 922])

    def test_fallback_rotates_across_consecutive_runs_on_timeout(self) -> None:
        specs = selector.parse_target_specs(
            json.dumps(
                [
                    {
                        "target": "aarch64-apple-darwin",
                        "candidates": ["macos-15", "macos-26", "xcode-27"],
                    },
                    {
                        "target": "x86_64-apple-darwin",
                        "candidates": ["macos-15-intel", "macos-26-intel"],
                    },
                ]
            )
        )
        arm_picks: list[str] = []
        x64_picks: list[str] = []
        for run_id in (100, 101, 102):
            prefix = f"release-{run_id}-1"
            arm_req = f"{prefix}-aarch64-apple-darwin-n1"
            x64_req = f"{prefix}-x86_64-apple-darwin-n2"
            nonces = iter(["n1", "n2"])
            client = FakeActionsClient(
                poll_snapshots=[
                    [
                        make_run(1001, "macos-15", arm_req, status="queued"),
                        make_run(1002, "macos-26", arm_req, status="queued"),
                        make_run(1003, "xcode-27", arm_req, status="queued"),
                        make_run(1004, "macos-15-intel", x64_req, status="queued"),
                        make_run(1005, "macos-26-intel", x64_req, status="queued"),
                    ]
                ]
            )
            clock = FakeClock()
            result = selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix=prefix,
                timeout_seconds=10.0,
                poll_interval_seconds=5.0,
                monotonic=clock.monotonic,
                sleep=clock.sleep,
                nonce_factory=lambda: next(nonces),
                log=lambda _m: None,
            )
            arm_picks.append(result[0]["platform"])
            x64_picks.append(result[1]["platform"])

        self.assertEqual(arm_picks, ["macos-26", "xcode-27", "macos-15"])
        self.assertEqual(x64_picks, ["macos-15-intel", "macos-26-intel", "macos-15-intel"])

    def test_fallback_rotates_across_retry_attempts_for_same_run(self) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        # 1. Timeout retries on the same run must step through all 3 distinct pools.
        timeout_picks: list[str] = []
        for attempt in (1, 2, 3):
            prefix = f"build-500-{attempt}"
            req_id = f"{prefix}-aarch64-apple-darwin-aaaa"
            client = FakeActionsClient(
                poll_snapshots=[
                    [
                        make_run(1101, "macos-15", req_id, status="queued"),
                        make_run(1102, "macos-26", req_id, status="queued"),
                        make_run(1103, "xcode-27", req_id, status="queued"),
                    ]
                ]
            )
            clock = FakeClock()
            result = selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix=prefix,
                timeout_seconds=10.0,
                poll_interval_seconds=5.0,
                monotonic=clock.monotonic,
                sleep=clock.sleep,
                nonce_factory=lambda: "aaaa",
                log=lambda _m: None,
            )
            timeout_picks.append(result[0]["platform"])
        self.assertEqual(len(set(timeout_picks)), 3)
        self.assertEqual(timeout_picks, ["xcode-27", "macos-15", "macos-26"])

        # 2. Dispatch error (403/404) retries also rotate across all 3 pools.
        dispatch_error_picks: list[str] = []
        for attempt in (1, 2, 3):
            client = FakeActionsClient(
                dispatch_errors={
                    "*": selector.GitHubAPIError("HTTP 403 Forbidden", status_code=403)
                }
            )
            result = selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix=f"build-500-{attempt}",
                log=lambda _m: None,
            )
            dispatch_error_picks.append(result[0]["platform"])
        self.assertEqual(dispatch_error_picks, ["xcode-27", "macos-15", "macos-26"])

        # 3. All-probes-failed retries also rotate across all 3 pools.
        failed_picks: list[str] = []
        for attempt in (1, 2, 3):
            prefix = f"build-500-{attempt}"
            req_id = f"{prefix}-aarch64-apple-darwin-bbbb"
            client = FakeActionsClient(
                poll_snapshots=[
                    [
                        make_run(1201, "macos-15", req_id, status="completed", conclusion="failure"),
                        make_run(1202, "macos-26", req_id, status="completed", conclusion="failure"),
                        make_run(1203, "xcode-27", req_id, status="completed", conclusion="cancelled"),
                    ]
                ]
            )
            clock = FakeClock()
            result = selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix=prefix,
                monotonic=clock.monotonic,
                sleep=clock.sleep,
                nonce_factory=lambda: "bbbb",
                log=lambda _m: None,
            )
            failed_picks.append(result[0]["platform"])
        self.assertEqual(failed_picks, ["xcode-27", "macos-15", "macos-26"])

    def test_partial_dispatch_rejection_fallback_rotates_among_dispatched_candidates(
        self,
    ) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        picks: list[str] = []
        for seed in (0, 1, 2, 3):
            req_id = f"build-77-{seed + 1}-aarch64-apple-darwin-cccc"
            client = FakeActionsClient(
                dispatch_errors={
                    "xcode-27": selector.GitHubAPIError(
                        "HTTP 422: invalid choice", status_code=422
                    )
                },
                poll_snapshots=[
                    [
                        make_run(1301, "macos-15", req_id, status="queued"),
                        make_run(1302, "macos-26", req_id, status="queued"),
                    ]
                ],
            )
            clock = FakeClock()
            result = selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client,
                request_prefix=f"build-77-{seed + 1}",
                timeout_seconds=10.0,
                poll_interval_seconds=5.0,
                fallback_seed=seed,
                monotonic=clock.monotonic,
                sleep=clock.sleep,
                nonce_factory=lambda: "cccc",
                log=lambda _m: None,
            )
            picks.append(result[0]["platform"])

        self.assertEqual(picks, ["macos-15", "macos-26", "macos-15", "macos-26"])
        self.assertNotIn("xcode-27", picks)

    def test_injectable_fallback_seed_does_not_affect_live_probe_racing(self) -> None:
        req_id = "build-1-1-aarch64-apple-darwin-live"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(1401, "macos-15", req_id, status="in_progress"),
                    make_run(1402, "macos-26", req_id, status="queued"),
                    make_run(1403, "xcode-27", req_id, status="queued"),
                ]
            ]
        )
        clock = FakeClock()
        # Even though fallback_seed=2 would pick xcode-27 on fallback, live racing
        # still prefers macos-15 because it acquired a runner first.
        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-1-1",
            fallback_seed=2,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "live",
            log=lambda _m: None,
        )
        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(sorted(client.cancelled), [1402, 1403])

    def test_main_uses_github_run_env_for_rotated_fallback(self) -> None:
        targets_json = '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        picks: list[str] = []
        for attempt in ("1", "2", "3"):
            stdout = io.StringIO()
            stderr = io.StringIO()
            env = {
                "GITHUB_RUN_NUMBER": "10",
                "GITHUB_RUN_ATTEMPT": attempt,
            }
            with (
                mock.patch.dict(selector.os.environ, env, clear=True),
                mock.patch.object(sys, "stdout", stdout),
                mock.patch.object(sys, "stderr", stderr),
            ):
                rc = selector.main(
                    [
                        "--targets",
                        targets_json,
                        "--request-prefix",
                        f"build-9999-{attempt}",
                    ]
                )
            self.assertEqual(rc, 0)
            parsed = json.loads(stdout.getvalue().strip())
            picks.append(parsed[0]["platform"])
        # base=10 -> attempts 1,2,3 yield seeds 10,11,12 -> indices 1,2,0
        self.assertEqual(picks, ["macos-26", "xcode-27", "macos-15"])

    def test_write_github_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "github_output"
            selector.write_github_output(
                str(out_path),
                "macos",
                '[{"platform":"macos-15","target":"aarch64-apple-darwin"}]',
            )
            self.assertEqual(
                out_path.read_text(encoding="utf-8"),
                'macos=[{"platform":"macos-15","target":"aarch64-apple-darwin"}]\n',
            )


class TestDeriveFallbackSeed(unittest.TestCase):
    def test_prefers_github_run_number_and_steps_with_attempt(self) -> None:
        self.assertEqual(
            selector.derive_fallback_seed(
                "build-999-1",
                {"GITHUB_RUN_NUMBER": "12", "GITHUB_RUN_ID": "999", "GITHUB_RUN_ATTEMPT": "1"},
            ),
            12,
        )
        self.assertEqual(
            selector.derive_fallback_seed(
                "build-999-2",
                {"GITHUB_RUN_NUMBER": "12", "GITHUB_RUN_ID": "999", "GITHUB_RUN_ATTEMPT": "2"},
            ),
            13,
        )
        self.assertEqual(
            selector.derive_fallback_seed(
                "build-999-3",
                {"GITHUB_RUN_NUMBER": "12", "GITHUB_RUN_ID": "999", "GITHUB_RUN_ATTEMPT": "3"},
            ),
            14,
        )

    def test_falls_back_to_run_id_then_request_prefix_then_zero(self) -> None:
        self.assertEqual(
            selector.derive_fallback_seed(
                "probe",
                {"GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "2"},
            ),
            43,
        )
        self.assertEqual(selector.derive_fallback_seed("release-7-1", None), 7)
        self.assertEqual(selector.derive_fallback_seed("release-7-2", None), 8)
        self.assertEqual(selector.derive_fallback_seed("probe", None), 0)
        self.assertEqual(
            selector.derive_fallback_seed(
                "probe",
                {"GITHUB_RUN_NUMBER": "invalid", "GITHUB_RUN_ATTEMPT": "0"},
            ),
            0,
        )


class TestProbeParsingAndClient(unittest.TestCase):
    def test_list_probe_runs_uses_per_page_100(self) -> None:
        client = selector.GitHubActionsClient()
        completed = mock.Mock(returncode=0, stdout='{"workflow_runs": []}', stderr="")
        with mock.patch.object(selector.subprocess, "run", return_value=completed) as run_mock:
            runs = client.list_probe_runs("AmintaCCCP/papr", "macos-runner-probe.yml")
        self.assertEqual(runs, [])
        cmd = run_mock.call_args.args[0]
        self.assertIn(
            "repos/AmintaCCCP/papr/actions/workflows/macos-runner-probe.yml/runs?event=workflow_dispatch&per_page=100",
            cmd,
        )

    def test_parse_probe_title(self) -> None:
        self.assertEqual(
            selector.parse_probe_title(
                "macOS Pool Probe (macos-26 / build-42-1-aarch64-apple-darwin-aaaa1111)"
            ),
            ("macos-26", "build-42-1-aarch64-apple-darwin-aaaa1111"),
        )
        self.assertIsNone(selector.parse_probe_title("macOS Runner Pool Probe"))
        self.assertIsNone(selector.parse_probe_title("macOS Pool Probe (macos-26)"))

    def test_parse_github_timestamp(self) -> None:
        parsed_z = selector.parse_github_timestamp("2026-12-23T13:07:22Z")
        self.assertEqual(
            parsed_z,
            datetime(2026, 12, 23, 13, 7, 22, tzinfo=timezone.utc),
        )
        parsed_offset = selector.parse_github_timestamp("2026-12-23T13:07:22+00:00")
        self.assertEqual(parsed_offset, parsed_z)
        self.assertIsNone(selector.parse_github_timestamp("not-a-timestamp"))
        self.assertIsNone(selector.parse_github_timestamp(None))


class TestFreshReuseAndCoalescing(unittest.TestCase):
    def test_reuses_fresh_completed_success_win_with_zero_dispatches_and_cancels(
        self,
    ) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 8, 0, tzinfo=timezone.utc))
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(
                        51339690537,
                        "macos-26",
                        "build-51339609961-1-aarch64-apple-darwin-1111",
                        status="completed",
                        conclusion="success",
                        created_at="2026-12-23T13:07:01Z",
                        updated_at="2026-12-23T13:07:22Z",
                    ),
                ]
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-51339634895-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )

        self.assertEqual(
            result,
            [{"platform": "macos-26", "target": "aarch64-apple-darwin"}],
        )
        self.assertEqual(client.dispatched, [])
        self.assertEqual(client.cancelled, [])
        self.assertEqual(client.poll_count, 1)

    def test_reuses_fresh_in_progress_win_with_zero_dispatches_and_cancels(
        self,
    ) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 30, tzinfo=timezone.utc))
        client = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(
                        2001,
                        "macos-15",
                        "build-100-1-aarch64-apple-darwin-abcd",
                        status="in_progress",
                        created_at="2026-12-23T13:07:10Z",
                        updated_at="2026-12-23T13:07:25Z",
                    ),
                ]
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(client.dispatched, [])
        self.assertEqual(client.cancelled, [])
        self.assertEqual(client.poll_count, 1)

    def test_fresh_win_prefers_newest_timestamp_and_breaks_ties_by_candidate_order(
        self,
    ) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 8, 0, tzinfo=timezone.utc))

        # Newer timestamp wins even if later in candidate order.
        client_newer = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(
                        2101,
                        "macos-15",
                        "build-1-1-aarch64-apple-darwin-a1",
                        status="completed",
                        conclusion="success",
                        updated_at="2026-12-23T13:07:10Z",
                    ),
                    make_run(
                        2102,
                        "macos-26",
                        "build-2-1-aarch64-apple-darwin-a2",
                        status="completed",
                        conclusion="success",
                        updated_at="2026-12-23T13:07:50Z",
                    ),
                ]
            ]
        )
        res_newer = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client_newer,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )
        self.assertEqual(res_newer[0]["platform"], "macos-26")
        self.assertEqual(client_newer.dispatched, [])

        # Equal timestamps prefer earlier candidate order (macos-15 over macos-26).
        client_tie = FakeActionsClient(
            poll_snapshots=[
                [
                    make_run(
                        2103,
                        "macos-26",
                        "build-3-1-aarch64-apple-darwin-a3",
                        status="completed",
                        conclusion="success",
                        updated_at="2026-12-23T13:07:45Z",
                    ),
                    make_run(
                        2104,
                        "macos-15",
                        "build-4-1-aarch64-apple-darwin-a4",
                        status="completed",
                        conclusion="success",
                        updated_at="2026-12-23T13:07:45Z",
                    ),
                ]
            ]
        )
        res_tie = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client_tie,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )
        self.assertEqual(res_tie[0]["platform"], "macos-15")
        self.assertEqual(client_tie.dispatched, [])

    def test_ignores_expired_winning_run_older_than_fresh_window(self) -> None:
        req_id = "build-50-1-aarch64-apple-darwin-fresh"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 10, 0, tzinfo=timezone.utc))
        stale_win = make_run(
            2200,
            "macos-26",
            "build-10-1-aarch64-apple-darwin-old",
            status="completed",
            conclusion="success",
            updated_at="2026-12-23T13:07:59Z",  # 121s old (> 120s)
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [stale_win],
                [
                    stale_win,
                    make_run(2201, "macos-15", req_id, status="in_progress"),
                    make_run(2202, "macos-26", req_id, status="queued"),
                    make_run(2203, "xcode-27", req_id, status="queued"),
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-50-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            nonce_factory=lambda: "fresh",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(len(client.dispatched), 3)
        self.assertEqual(sorted(client.cancelled), [2202, 2203])

    def test_coalesces_onto_active_sibling_wave_with_zero_dispatches_and_zero_cancels(
        self,
    ) -> None:
        sibling_req = "build-100-1-aarch64-apple-darwin-sib1"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        client = FakeActionsClient(
            poll_snapshots=[
                # Pre-dispatch: sibling wave is queued and within 60s coalesce window
                [
                    make_run(3001, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
                    make_run(3002, "macos-26", sibling_req, status="queued", created_at="2026-12-23T13:07:03Z"),
                    make_run(3003, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:04Z"),
                ],
                # Poll 1: still queued
                [
                    make_run(3001, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
                    make_run(3002, "macos-26", sibling_req, status="queued", created_at="2026-12-23T13:07:03Z"),
                    make_run(3003, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:04Z"),
                ],
                # Poll 2: sibling macos-26 acquires runner
                [
                    make_run(3001, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
                    make_run(
                        3002,
                        "macos-26",
                        sibling_req,
                        status="in_progress",
                        created_at="2026-12-23T13:07:03Z",
                        updated_at="2026-12-23T13:07:15Z",
                    ),
                    make_run(3003, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:04Z"),
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-101-1",
            timeout_seconds=60.0,
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-26")
        self.assertEqual(client.dispatched, [])
        self.assertEqual(client.cancelled, [])
        self.assertEqual(client.cancel_attempts, [])

    def test_coalesced_run_never_cancels_sibling_on_timeout_or_interrupt(self) -> None:
        sibling_req = "build-110-1-aarch64-apple-darwin-sib2"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        sibling_queued = [
            make_run(3101, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:00Z"),
            make_run(3102, "macos-26", sibling_req, status="queued", created_at="2026-12-23T13:07:01Z"),
            make_run(3103, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
        ]

        # 1. Timeout path must never cancel sibling runs.
        clock_timeout = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        client_timeout = FakeActionsClient(poll_snapshots=[sibling_queued])
        res_timeout = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client_timeout,
            fallback_seed=1,
            timeout_seconds=10.0,
            poll_interval_seconds=5.0,
            monotonic=clock_timeout.monotonic,
            sleep=clock_timeout.sleep,
            now_utc=clock_timeout.now_utc,
            log=lambda _m: None,
        )
        self.assertEqual(res_timeout[0]["platform"], "macos-26")
        self.assertEqual(client_timeout.dispatched, [])
        self.assertEqual(client_timeout.cancelled, [])
        self.assertEqual(client_timeout.cancel_attempts, [])

        # 2. ProbeInterrupted path must never cancel sibling runs.
        clock_interrupt = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        client_interrupt = FakeActionsClient(poll_snapshots=[sibling_queued])

        def interrupt_on_sleep(_seconds: float) -> None:
            raise selector.ProbeInterrupted("received signal 15")

        with self.assertRaises(selector.ProbeInterrupted):
            selector.select_macos_runners(
                specs,
                repo="AmintaCCCP/papr",
                client=client_interrupt,
                timeout_seconds=60.0,
                poll_interval_seconds=5.0,
                monotonic=clock_interrupt.monotonic,
                sleep=interrupt_on_sleep,
                now_utc=clock_interrupt.now_utc,
                log=lambda _m: None,
            )
        self.assertEqual(client_interrupt.dispatched, [])
        self.assertEqual(client_interrupt.cancelled, [])
        self.assertEqual(client_interrupt.cancel_attempts, [])

    def test_ignores_stale_sibling_wave_older_than_coalesce_window(self) -> None:
        own_req = "build-120-1-aarch64-apple-darwin-own1"
        stale_sib = "build-100-1-aarch64-apple-darwin-old1"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 8, 10, tzinfo=timezone.utc))
        stale_runs = [
            make_run(3201, "macos-15", stale_sib, status="queued", created_at="2026-12-23T13:07:00Z"),
            make_run(3202, "macos-26", stale_sib, status="queued", created_at="2026-12-23T13:07:01Z"),
            make_run(3203, "xcode-27", stale_sib, status="queued", created_at="2026-12-23T13:07:02Z"),
        ]
        client = FakeActionsClient(
            poll_snapshots=[
                stale_runs,
                stale_runs
                + [
                    make_run(3211, "macos-15", own_req, status="queued"),
                    make_run(3212, "macos-26", own_req, status="in_progress"),
                    make_run(3213, "xcode-27", own_req, status="queued"),
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-120-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            nonce_factory=lambda: "own1",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-26")
        self.assertEqual(len(client.dispatched), 3)
        self.assertEqual(sorted(client.cancelled), [3211, 3213])

    def test_coalesced_sibling_wave_all_failed_dispatches_own_probes_once(self) -> None:
        sibling_req = "build-130-1-aarch64-apple-darwin-sib3"
        own_req = "build-131-1-aarch64-apple-darwin-own2"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        sibling_cancelled = [
            make_run(3301, "macos-15", sibling_req, status="completed", conclusion="cancelled", created_at="2026-12-23T13:07:02Z"),
            make_run(3302, "macos-26", sibling_req, status="completed", conclusion="cancelled", created_at="2026-12-23T13:07:03Z"),
            make_run(3303, "xcode-27", sibling_req, status="completed", conclusion="failure", created_at="2026-12-23T13:07:04Z"),
        ]
        client = FakeActionsClient(
            poll_snapshots=[
                # Pre-dispatch: sibling wave is active
                [
                    make_run(3301, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
                    make_run(3302, "macos-26", sibling_req, status="queued", created_at="2026-12-23T13:07:03Z"),
                    make_run(3303, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:04Z"),
                ],
                # Poll 1: sibling wave all cancelled/failed -> triggers own fallback dispatch
                sibling_cancelled,
                # Poll 2: own probe on xcode-27 wins
                sibling_cancelled
                + [
                    make_run(3311, "macos-15", own_req, status="queued"),
                    make_run(3312, "macos-26", own_req, status="queued"),
                    make_run(3313, "xcode-27", own_req, status="in_progress"),
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-131-1",
            timeout_seconds=60.0,
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            nonce_factory=lambda: "own2",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "xcode-27")
        self.assertEqual(len(client.dispatched), 3)
        self.assertEqual(sorted(client.cancelled), [3311, 3312])
        for sib_id in (3301, 3302, 3303):
            self.assertNotIn(sib_id, client.cancel_attempts)

    def test_coalesced_sibling_wave_all_failed_without_budget_falls_back_without_dispatch(
        self,
    ) -> None:
        sibling_req = "build-140-1-aarch64-apple-darwin-sib4"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        sibling_queued = [
            make_run(3401, "macos-15", sibling_req, status="queued", created_at="2026-12-23T13:07:02Z"),
            make_run(3402, "macos-26", sibling_req, status="queued", created_at="2026-12-23T13:07:03Z"),
            make_run(3403, "xcode-27", sibling_req, status="queued", created_at="2026-12-23T13:07:04Z"),
        ]
        sibling_cancelled = [
            make_run(3401, "macos-15", sibling_req, status="completed", conclusion="cancelled", created_at="2026-12-23T13:07:02Z"),
            make_run(3402, "macos-26", sibling_req, status="completed", conclusion="cancelled", created_at="2026-12-23T13:07:03Z"),
            make_run(3403, "xcode-27", sibling_req, status="completed", conclusion="cancelled", created_at="2026-12-23T13:07:04Z"),
        ]
        client = FakeActionsClient(
            poll_snapshots=[
                sibling_queued,  # pre-dispatch
                sibling_queued,  # poll 1 at t=0
                sibling_cancelled,  # poll 2 at t=5 (remaining=0)
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            fallback_seed=2,
            timeout_seconds=5.0,
            poll_interval_seconds=5.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "xcode-27")
        self.assertEqual(client.dispatched, [])
        self.assertEqual(client.cancelled, [])

    def test_own_race_preempted_by_external_fresh_win_cancels_all_own_probes(
        self,
    ) -> None:
        own_req = "build-150-1-aarch64-apple-darwin-own3"
        ext_req = "build-149-1-aarch64-apple-darwin-ext1"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26","xcode-27"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        ext_win = make_run(
            3599,
            "macos-26",
            ext_req,
            status="completed",
            conclusion="success",
            created_at="2026-12-23T13:07:00Z",
            updated_at="2026-12-23T13:07:12Z",
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],  # Pre-dispatch: cold start -> dispatches 3 own probes
                # Poll 1: own macos-15 & macos-26 queued (xcode-27 late), external macos-26 won!
                [
                    make_run(3501, "macos-15", own_req, status="queued"),
                    make_run(3502, "macos-26", own_req, status="queued"),
                    ext_win,
                ],
                # Cleanup sweep 1: late-appearing own xcode-27 appears and must also be cancelled
                [
                    make_run(3501, "macos-15", own_req, status="completed", conclusion="cancelled"),
                    make_run(3502, "macos-26", own_req, status="completed", conclusion="cancelled"),
                    make_run(3503, "xcode-27", own_req, status="queued"),
                    ext_win,
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-150-1",
            cleanup_sweep_attempts=2,
            cleanup_sweep_interval_seconds=3.0,
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            nonce_factory=lambda: "own3",
            log=lambda _m: None,
        )

        self.assertEqual(result[0]["platform"], "macos-26")
        self.assertEqual(len(client.dispatched), 3)
        self.assertEqual(sorted(client.cancelled), [3501, 3502, 3503])
        self.assertNotIn(3599, client.cancel_attempts)

    def test_pre_dispatch_list_error_logs_warning_and_degrades_to_dispatch(
        self,
    ) -> None:
        own_req = "build-160-1-aarch64-apple-darwin-own4"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26"]}]'
        )
        clock = FakeClock(datetime(2026, 12, 23, 13, 7, 10, tzinfo=timezone.utc))
        logs: list[str] = []
        client = FakeActionsClient(
            poll_snapshots=[
                selector.GitHubAPIError("HTTP 403 Forbidden", status_code=403),
                [
                    make_run(3601, "macos-15", own_req, status="in_progress"),
                    make_run(3602, "macos-26", own_req, status="queued"),
                ],
            ]
        )

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-160-1",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            now_utc=clock.now_utc,
            nonce_factory=lambda: "own4",
            log=logs.append,
        )

        self.assertEqual(result[0]["platform"], "macos-15")
        self.assertEqual(len(client.dispatched), 2)
        self.assertEqual(client.cancelled, [3602])
        self.assertTrue(any("::warning::" in line for line in logs))


class TestLocalMacosRunnerMode(unittest.TestCase):
    def test_parse_bool_flag_and_normalize_label(self) -> None:
        self.assertTrue(selector.parse_bool_flag("true"))
        self.assertTrue(selector.parse_bool_flag("TRUE"))
        self.assertTrue(selector.parse_bool_flag("  True \n"))
        self.assertFalse(selector.parse_bool_flag("false"))
        self.assertFalse(selector.parse_bool_flag(""))
        self.assertFalse(selector.parse_bool_flag("   "))
        self.assertFalse(selector.parse_bool_flag(None))
        self.assertFalse(selector.parse_bool_flag("1"))
        self.assertFalse(selector.parse_bool_flag("yes"))

        self.assertEqual(
            selector.normalize_local_runner_label("  my-mac-studio  "),
            "my-mac-studio",
        )
        self.assertEqual(
            selector.normalize_local_runner_label(""),
            "local-mac-runner",
        )
        self.assertEqual(
            selector.normalize_local_runner_label("   \t\n "),
            "local-mac-runner",
        )
        self.assertEqual(
            selector.normalize_local_runner_label(None),
            "local-mac-runner",
        )

    def test_use_local_skips_all_cloud_probing_and_preserves_metadata(self) -> None:
        specs = selector.parse_target_specs(
            json.dumps(
                [
                    {
                        "target": "aarch64-apple-darwin",
                        "candidates": ["macos-15", "macos-26", "xcode-27"],
                    },
                    {
                        "target": "x86_64-apple-darwin",
                        "candidates": ["macos-15-intel", "macos-26-intel"],
                        "os": "macos",
                        "args": "--target x86_64-apple-darwin",
                        "cli_target": "x86_64-apple-darwin",
                    },
                ]
            )
        )
        client = FakeActionsClient(
            dispatch_errors={"*": AssertionError("dispatch_probe must not be called")},
            poll_snapshots=[AssertionError("list_probe_runs must not be called")],
        )
        logs: list[str] = []

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            use_local=True,
            log=logs.append,
        )

        self.assertEqual(
            result,
            [
                {
                    "platform": ["self-hosted", "macOS", "local-mac-runner"],
                    "target": "aarch64-apple-darwin",
                },
                {
                    "platform": ["self-hosted", "macOS", "local-mac-runner"],
                    "target": "x86_64-apple-darwin",
                    "os": "macos",
                    "args": "--target x86_64-apple-darwin",
                    "cli_target": "x86_64-apple-darwin",
                },
            ],
        )
        self.assertEqual(client.poll_count, 0)
        self.assertEqual(client.dispatched, [])
        self.assertEqual(client.cancelled, [])
        self.assertEqual(len(logs), 2)
        self.assertTrue(all("local Mac runner" in line for line in logs))

    def test_custom_local_runner_label_and_blank_fallback(self) -> None:
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26"]}]'
        )
        client = FakeActionsClient()

        custom = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            use_local=True,
            local_runner_label="  m4-max-builder  ",
            log=lambda _m: None,
        )
        self.assertEqual(
            custom,
            [
                {
                    "platform": ["self-hosted", "macOS", "m4-max-builder"],
                    "target": "aarch64-apple-darwin",
                }
            ],
        )

        blank = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            use_local=True,
            local_runner_label="   ",
            log=lambda _m: None,
        )
        self.assertEqual(
            blank,
            [
                {
                    "platform": ["self-hosted", "macOS", "local-mac-runner"],
                    "target": "aarch64-apple-darwin",
                }
            ],
        )
        self.assertEqual(client.poll_count, 0)
        self.assertEqual(client.dispatched, [])

    def test_use_local_false_preserves_cloud_racing(self) -> None:
        req_id = "build-200-1-aarch64-apple-darwin-c10d"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
                [],
                [
                    make_run(4101, "macos-15", req_id, status="queued"),
                    make_run(4102, "macos-26", req_id, status="in_progress"),
                ],
            ]
        )
        clock = FakeClock()

        result = selector.select_macos_runners(
            specs,
            repo="AmintaCCCP/papr",
            client=client,
            request_prefix="build-200-1",
            use_local=False,
            local_runner_label="custom-ignored",
            monotonic=clock.monotonic,
            sleep=clock.sleep,
            nonce_factory=lambda: "c10d",
            log=lambda _m: None,
        )

        self.assertEqual(
            result,
            [{"platform": "macos-26", "target": "aarch64-apple-darwin"}],
        )
        self.assertEqual(len(client.dispatched), 2)
        self.assertEqual(client.cancelled, [4101])

    def test_main_cli_local_mode_writes_single_line_github_output(self) -> None:
        targets_json = json.dumps(
            [
                {
                    "target": "aarch64-apple-darwin",
                    "candidates": ["macos-15", "macos-26", "xcode-27"],
                    "os": "macos",
                    "args": "--target aarch64-apple-darwin",
                    "cli_target": "aarch64-apple-darwin",
                },
                {
                    "target": "x86_64-apple-darwin",
                    "candidates": ["macos-15-intel", "macos-26-intel"],
                    "os": "macos",
                    "args": "--target x86_64-apple-darwin",
                    "cli_target": "x86_64-apple-darwin",
                },
            ]
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "github_output"
            stdout = io.StringIO()
            stderr = io.StringIO()
            with (
                mock.patch.dict(selector.os.environ, {}, clear=True),
                mock.patch.object(
                    selector,
                    "GitHubActionsClient",
                    side_effect=AssertionError("GitHubActionsClient must not be created in local mode"),
                ),
                mock.patch.object(sys, "stdout", stdout),
                mock.patch.object(sys, "stderr", stderr),
            ):
                rc = selector.main(
                    [
                        "--targets",
                        targets_json,
                        "--use-local",
                        " TRUE ",
                        "--local-runner-label",
                        "  local-mac-studio  ",
                        "--github-output",
                        str(out_path),
                        "--output-name",
                        "macos",
                    ]
                )

            self.assertEqual(rc, 0)
            raw_output = out_path.read_text(encoding="utf-8")
            lines = raw_output.splitlines()
            self.assertEqual(len(lines), 1)
            self.assertTrue(lines[0].startswith("macos="))
            payload_str = lines[0].removeprefix("macos=")
            self.assertEqual(stdout.getvalue().strip(), payload_str)
            parsed = json.loads(payload_str)
            self.assertEqual(
                parsed,
                [
                    {
                        "target": "aarch64-apple-darwin",
                        "os": "macos",
                        "args": "--target aarch64-apple-darwin",
                        "cli_target": "aarch64-apple-darwin",
                        "platform": ["self-hosted", "macOS", "local-mac-studio"],
                    },
                    {
                        "target": "x86_64-apple-darwin",
                        "os": "macos",
                        "args": "--target x86_64-apple-darwin",
                        "cli_target": "x86_64-apple-darwin",
                        "platform": ["self-hosted", "macOS", "local-mac-studio"],
                    },
                ],
            )

    def test_main_cli_use_local_false_uses_cloud_path(self) -> None:
        targets_json = '[{"target":"aarch64-apple-darwin","candidates":["macos-15","macos-26"]}]'
        stdout = io.StringIO()
        stderr = io.StringIO()
        with (
            mock.patch.dict(
                selector.os.environ,
                {"GITHUB_RUN_NUMBER": "1", "GITHUB_RUN_ATTEMPT": "1"},
                clear=True,
            ),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
        ):
            rc = selector.main(
                [
                    "--targets",
                    targets_json,
                    "--use-local",
                    "false",
                    "--local-runner-label",
                    "local-mac-runner",
                ]
            )
        self.assertEqual(rc, 0)
        parsed = json.loads(stdout.getvalue().strip())
        self.assertEqual(
            parsed,
            [{"target": "aarch64-apple-darwin", "platform": "macos-26"}],
        )


if __name__ == "__main__":
    unittest.main()
