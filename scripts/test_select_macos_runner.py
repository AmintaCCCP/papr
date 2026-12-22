#!/usr/bin/env python3
"""Unit tests for scripts/select-macos-runner.py."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "select-macos-runner.py"
SPEC = importlib.util.spec_from_file_location("select_macos_runner", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
selector = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = selector
SPEC.loader.exec_module(selector)


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now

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
) -> dict:
    return {
        "id": run_id,
        "display_title": selector.format_probe_title(runner, request_id),
        "status": status,
        "conclusion": conclusion,
    }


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
        self.assertEqual(client.poll_count, 0)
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

        self.assertEqual(result[0]["platform"], "macos-15")
        # All pending probes (including fallback pool 701) are cancelled on timeout
        self.assertEqual(sorted(client.cancelled), [701, 702, 703])

    def test_default_timeout_is_90_seconds_and_falls_back_promptly(self) -> None:
        self.assertEqual(selector.DEFAULT_TIMEOUT_SECONDS, 90.0)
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
        self.assertEqual(clock.now, 90.0)
        self.assertEqual(sorted(client.cancelled), [711, 712, 713])
        self.assertTrue(any("after 90s" in line for line in logs))

    def test_late_appearing_loser_is_cancelled_during_cleanup_sweep(self) -> None:
        req_id = "build-9-1-aarch64-apple-darwin-9999"
        specs = selector.parse_target_specs(
            '[{"target":"aarch64-apple-darwin","candidates":["macos-15","xcode-27"]}]'
        )
        client = FakeActionsClient(
            poll_snapshots=[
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


if __name__ == "__main__":
    unittest.main()
