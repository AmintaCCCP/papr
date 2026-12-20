#!/usr/bin/env python3
"""Unit tests for scripts/prune-actions-caches.py."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import importlib.util
from pathlib import Path
import sys
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "prune-actions-caches.py"
SPEC = importlib.util.spec_from_file_location("prune_actions_caches", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
pruner = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = pruner
SPEC.loader.exec_module(pruner)

GIB = 1024 ** 3


def make_cache(
    cache_id: int,
    key: str,
    *,
    ref: str = "refs/heads/main",
    created_at: str = "2026-12-20T10:00:00Z",
    last_accessed_at: str | None = None,
    size_in_bytes: int = 100 * 1024 * 1024,
) -> dict:
    return {
        "id": cache_id,
        "ref": ref,
        "key": key,
        "created_at": created_at,
        "last_accessed_at": last_accessed_at or created_at,
        "size_in_bytes": size_in_bytes,
    }


class TestLogicalSlot(unittest.TestCase):
    def test_rust_ci_and_build_slots_strip_env_and_lockfile_hashes(self) -> None:
        self.assertEqual(
            pruner.logical_slot("v0-rust-rust-Linux-x64-0c0b627b-e724c802"),
            "v0-rust-rust-Linux-x64",
        )
        self.assertEqual(
            pruner.logical_slot("v0-rust-rust-Linux-x64-deadbeef-f1c0c9b8"),
            "v0-rust-rust-Linux-x64",
        )
        self.assertEqual(
            pruner.logical_slot(
                "v0-rust-build-x86_64-unknown-linux-gnu-11223344-292fa8f2"
            ),
            "v0-rust-build-x86_64-unknown-linux-gnu",
        )
        self.assertEqual(
            pruner.logical_slot(
                "v0-rust-build-macos-aarch64-apple-darwin-55667788-69135c7b"
            ),
            "v0-rust-build-macos-aarch64-apple-darwin",
        )

    def test_pnpm_slot_strips_lockfile_hash(self) -> None:
        h1 = "a" * 64
        h2 = "b" * 64
        self.assertEqual(
            pruner.logical_slot(f"node-cache-Linux-x64-pnpm-{h1}"),
            "node-cache-Linux-x64-pnpm",
        )
        self.assertEqual(
            pruner.logical_slot(f"node-cache-macOS-arm64-pnpm-{h2}"),
            "node-cache-macOS-arm64-pnpm",
        )

    def test_unknown_key_kept_distinct(self) -> None:
        self.assertEqual(pruner.logical_slot("custom-tool-v1-abc"), "custom-tool-v1-abc")


class TestPrunePlan(unittest.TestCase):
    def test_acceptance_snapshot_retains_only_newest_main_per_slot(self) -> None:
        """Snapshot with 3 main Rust generations, refreshed 3-day-old f1c0c9b8,
        main pnpm caches, and stitch/pr-assets pnpm caches."""
        now = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
        h_old = "1" * 64
        h_new = "2" * 64

        caches = [
            # Older 3-day-old main Linux Rust cache restored minutes ago by stale branch
            make_cache(
                100,
                "v0-rust-rust-Linux-x64-0c0b627b-f1c0c9b8",
                created_at="2026-12-17T08:00:00Z",
                last_accessed_at="2026-12-20T11:18:00Z",
                size_in_bytes=int(0.572 * GIB),
            ),
            # Generation 1 (oldest of the 3): e724c802
            make_cache(
                101,
                "v0-rust-rust-Linux-x64-0c0b627b-e724c802",
                created_at="2026-12-19T08:00:00Z",
                size_in_bytes=int(1.19 * GIB),
            ),
            make_cache(
                102,
                "v0-rust-build-x86_64-unknown-linux-gnu-11111111-e724c802",
                created_at="2026-12-19T08:10:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                103,
                "v0-rust-build-x86_64-pc-windows-msvc-22222222-e724c802",
                created_at="2026-12-19T08:12:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                104,
                "v0-rust-build-macos-aarch64-apple-darwin-33333333-e724c802",
                created_at="2026-12-19T08:15:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            # Generation 2: 292fa8f2
            make_cache(
                201,
                "v0-rust-rust-Linux-x64-0c0b627b-292fa8f2",
                created_at="2026-12-19T20:00:00Z",
                size_in_bytes=int(1.19 * GIB),
            ),
            make_cache(
                202,
                "v0-rust-build-x86_64-unknown-linux-gnu-11111111-292fa8f2",
                created_at="2026-12-19T20:10:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                203,
                "v0-rust-build-x86_64-pc-windows-msvc-22222222-292fa8f2",
                created_at="2026-12-19T20:12:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                204,
                "v0-rust-build-macos-aarch64-apple-darwin-33333333-292fa8f2",
                created_at="2026-12-19T20:15:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            # Generation 3 (newest): 69135c7b
            make_cache(
                301,
                "v0-rust-rust-Linux-x64-0c0b627b-69135c7b",
                created_at="2026-12-20T09:00:00Z",
                size_in_bytes=int(1.19 * GIB),
            ),
            make_cache(
                302,
                "v0-rust-build-x86_64-unknown-linux-gnu-11111111-69135c7b",
                created_at="2026-12-20T09:10:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                303,
                "v0-rust-build-x86_64-pc-windows-msvc-22222222-69135c7b",
                created_at="2026-12-20T09:12:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            make_cache(
                304,
                "v0-rust-build-macos-aarch64-apple-darwin-33333333-69135c7b",
                created_at="2026-12-20T09:15:00Z",
                size_in_bytes=int(0.61 * GIB),
            ),
            # Main pnpm caches (older + newer generation per platform)
            make_cache(
                401,
                f"node-cache-Linux-x64-pnpm-{h_old}",
                created_at="2026-12-18T10:00:00Z",
                last_accessed_at="2026-12-20T11:50:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            make_cache(
                402,
                f"node-cache-Linux-x64-pnpm-{h_new}",
                created_at="2026-12-20T09:00:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            make_cache(
                403,
                f"node-cache-Windows-x64-pnpm-{h_new}",
                created_at="2026-12-20T09:05:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            make_cache(
                404,
                f"node-cache-macOS-arm64-pnpm-{h_new}",
                created_at="2026-12-20T09:06:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            # stitch/pr-assets pnpm caches written minutes ago
            make_cache(
                501,
                f"node-cache-Linux-x64-pnpm-{h_new}",
                ref="refs/heads/stitch/pr-assets",
                created_at="2026-12-20T11:18:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            make_cache(
                502,
                f"node-cache-Windows-x64-pnpm-{h_new}",
                ref="refs/heads/stitch/pr-assets",
                created_at="2026-12-20T11:18:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
            make_cache(
                503,
                f"node-cache-macOS-arm64-pnpm-{h_new}",
                ref="refs/heads/stitch/pr-assets",
                created_at="2026-12-20T11:18:00Z",
                size_in_bytes=75 * 1024 * 1024,
            ),
        ]

        plan = pruner.plan_prune(
            caches,
            now=now,
            active_branches={"main", "stitch/pr-assets"},
        )

        kept_ids = {c["id"] for c in plan.kept}
        deleted_ids = {d.cache["id"] for d in plan.deletions}

        self.assertEqual(kept_ids, {301, 302, 303, 304, 402, 403, 404})
        self.assertIn(100, deleted_ids)  # f1c0c9b8 deleted despite fresh last_accessed_at
        self.assertTrue({101, 102, 103, 104, 201, 202, 203, 204}.issubset(deleted_ids))
        self.assertTrue({401, 501, 502, 503}.issubset(deleted_ids))
        self.assertLess(plan.remaining_bytes, 4 * GIB)
        self.assertFalse(plan.exceeds_backstop)

    def test_non_main_rust_deleted_immediately_and_node_cache_rules(self) -> None:
        now = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
        h = "a" * 64
        caches = [
            # Non-main Rust on active branch (brand new) -> delete immediately
            make_cache(
                1,
                "v0-rust-rust-Linux-x64-0c0b627b-69135c7b",
                ref="refs/heads/feat/live",
                created_at="2026-12-20T11:59:00Z",
            ),
            # Release tag Rust cache (brand new) -> delete immediately
            make_cache(
                2,
                "v0-rust-release-x86_64-unknown-linux-gnu-11111111-69135c7b",
                ref="refs/tags/v0.20.0",
                created_at="2026-12-20T11:55:00Z",
            ),
            # Non-main node-cache on deleted branch (brand new) -> delete immediately
            make_cache(
                3,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/merged",
                created_at="2026-12-20T11:50:00Z",
            ),
            # Non-main node-cache on active branch, 2h old -> keep
            make_cache(
                4,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/live",
                created_at="2026-12-20T10:00:00Z",
            ),
            # Non-main node-cache on active branch, 25h old -> delete
            make_cache(
                5,
                f"node-cache-Windows-x64-pnpm-{h}",
                ref="refs/heads/feat/live",
                created_at="2026-12-19T11:00:00Z",
                last_accessed_at="2026-12-20T11:59:00Z",
            ),
            # PR merge ref node-cache, 3h old -> keep
            make_cache(
                6,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/pull/42/merge",
                created_at="2026-12-20T09:00:00Z",
            ),
            # PR merge ref node-cache, 26h old -> delete
            make_cache(
                7,
                f"node-cache-macOS-arm64-pnpm-{h}",
                ref="refs/pull/42/merge",
                created_at="2026-12-19T10:00:00Z",
            ),
        ]

        plan = pruner.plan_prune(
            caches,
            now=now,
            active_branches={"main", "feat/live"},
        )

        self.assertEqual({c["id"] for c in plan.kept}, {4, 6})
        self.assertEqual({d.cache["id"] for d in plan.deletions}, {1, 2, 3, 5, 7})

    def test_branch_lookup_failure_skips_deleted_branch_check_only(self) -> None:
        now = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
        h = "c" * 64
        caches = [
            make_cache(
                1,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/recent",
                created_at="2026-12-20T10:00:00Z",
            ),
            make_cache(
                2,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/stitch/pr-assets",
                created_at="2026-12-20T11:00:00Z",
            ),
            make_cache(
                3,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/old",
                created_at="2026-12-19T10:00:00Z",
            ),
        ]

        plan = pruner.plan_prune(caches, now=now, active_branches=None)
        self.assertEqual({c["id"] for c in plan.kept}, {1})
        self.assertEqual({d.cache["id"] for d in plan.deletions}, {2, 3})

    def test_size_backstop_evicts_oldest_non_latest_entries(self) -> None:
        now = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
        h = "d" * 64
        caches = [
            # Latest main entry: 5 GiB (protected as latest)
            make_cache(
                10,
                "v0-rust-rust-Linux-x64-0c0b627b-69135c7b",
                ref="refs/heads/main",
                created_at="2026-12-20T01:00:00Z",
                size_in_bytes=5 * GIB,
            ),
            # Three recent active-branch non-latest caches of 1 GiB each -> total 8 GiB > 7 GiB
            make_cache(
                11,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/a",
                created_at="2026-12-20T02:00:00Z",
                size_in_bytes=1 * GIB,
            ),
            make_cache(
                12,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/b",
                created_at="2026-12-20T05:00:00Z",
                size_in_bytes=1 * GIB,
            ),
            make_cache(
                13,
                f"node-cache-Linux-x64-pnpm-{h}",
                ref="refs/heads/feat/c",
                created_at="2026-12-20T09:00:00Z",
                size_in_bytes=1 * GIB,
            ),
        ]

        plan = pruner.plan_prune(
            caches,
            now=now,
            active_branches={"main", "feat/a", "feat/b", "feat/c"},
            max_bytes=7 * GIB,
        )

        # Oldest non-latest (id=11) is evicted to bring total from 8 GiB to 7 GiB.
        self.assertEqual({d.cache["id"] for d in plan.deletions}, {11})
        self.assertEqual({c["id"] for c in plan.kept}, {10, 12, 13})
        self.assertEqual(plan.remaining_bytes, 7 * GIB)
        self.assertFalse(plan.exceeds_backstop)

    def test_pagination_flattens_over_100_entries(self) -> None:
        base = datetime(2026, 12, 19, 0, 0, 0, tzinfo=timezone.utc)
        page1 = {
            "total_count": 120,
            "actions_caches": [
                make_cache(
                    i,
                    f"v0-rust-rust-Linux-x64-0c0b627b-{i:08x}",
                    created_at=(base + timedelta(minutes=i)).strftime(
                        "%Y-%m-%dT%H:%M:%SZ"
                    ),
                )
                for i in range(1, 101)
            ],
        }
        page2 = {
            "total_count": 120,
            "actions_caches": [
                make_cache(
                    i,
                    f"v0-rust-rust-Linux-x64-0c0b627b-{i:08x}",
                    created_at=(base + timedelta(minutes=i)).strftime(
                        "%Y-%m-%dT%H:%M:%SZ"
                    ),
                )
                for i in range(101, 121)
            ],
        }
        caches = pruner.flatten_cache_pages([page1, page2])
        self.assertEqual(len(caches), 120)

        plan = pruner.plan_prune(
            caches,
            now=base + timedelta(hours=10),
            active_branches={"main"},
        )
        self.assertEqual([c["id"] for c in plan.kept], [120])
        self.assertEqual(len(plan.deletions), 119)

    def test_flatten_branch_pages_handles_slurped_lists(self) -> None:
        pages = [
            [{"name": "main"}, {"name": "feat/a"}],
            [{"name": "feat/b"}],
        ]
        self.assertEqual(
            pruner.flatten_branch_pages(pages),
            {"main", "feat/a", "feat/b"},
        )

    def test_execute_deletions_treats_errors_as_non_fatal(self) -> None:
        deletions = [
            pruner.PlannedDeletion(make_cache(1, "k1", size_in_bytes=10), "test"),
            pruner.PlannedDeletion(make_cache(2, "k2", size_in_bytes=20), "test"),
            pruner.PlannedDeletion(make_cache(3, "k3", size_in_bytes=30), "test"),
        ]
        attempted: list[int] = []

        def flaky_deleter(_repo: str, cache_id: int) -> None:
            attempted.append(cache_id)
            if cache_id == 2:
                raise RuntimeError("HTTP 500 transient error")

        deleted_count, failed_count, deleted_bytes = pruner.execute_deletions(
            "owner/repo",
            deletions,
            deleter=flaky_deleter,
        )

        self.assertEqual(attempted, [1, 2, 3])
        self.assertEqual(deleted_count, 2)
        self.assertEqual(failed_count, 1)
        self.assertEqual(deleted_bytes, 40)


if __name__ == "__main__":
    unittest.main()
