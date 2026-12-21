#!/usr/bin/env python3
"""Generation-based GitHub Actions cache pruner.

Keeps only the newest generation per logical Rust (`v0-rust-*`) and pnpm
(`node-cache-*-pnpm-*`) cache slot on `refs/heads/main`, removes non-main
Rust caches immediately, prunes stale/excluded/deleted-branch non-main
`node-cache-*` entries, and enforces a 7 GiB total-size safety backstop.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
import re
import subprocess
import sys
from typing import Any, Callable, Iterable

MAIN_REF = "refs/heads/main"
HEADS_PREFIX = "refs/heads/"
EXCLUDED_BRANCHES = frozenset({"stitch/pr-assets"})
DEFAULT_MAX_BYTES = 7 * 1024 * 1024 * 1024  # 7 GiB
DEFAULT_NON_MAIN_MAX_AGE_HOURS = 24.0

# swatinem/rust-cache v2 keys end with `-<env_hash>-<lock_hash>` (8-char hex).
RUST_TWO_HASH_RE = re.compile(
    r"^(v0-rust-.+?)-[0-9a-fA-F]{8,64}-[0-9a-fA-F]{8,64}$"
)
RUST_ONE_HASH_RE = re.compile(r"^(v0-rust-.+?)-[0-9a-fA-F]{8,64}$")

# actions/setup-node pnpm keys end with `-pnpm-<lockfile_sha256>`.
PNPM_HASH_RE = re.compile(r"^(node-cache-.+-pnpm)-[0-9a-fA-F]{8,64}$")
NODE_HASH_RE = re.compile(r"^(node-cache-.+?)-[0-9a-fA-F]{16,64}$")


@dataclass(frozen=True)
class PlannedDeletion:
    cache: dict[str, Any]
    reason: str


@dataclass(frozen=True)
class PrunePlan:
    deletions: list[PlannedDeletion]
    kept: list[dict[str, Any]]
    total_bytes: int
    reclaimed_bytes: int
    remaining_bytes: int
    exceeds_backstop: bool


def parse_timestamp(value: str) -> datetime:
    """Parse an ISO-8601 UTC timestamp returned by the GitHub REST API."""
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def logical_slot(key: str) -> str:
    """Return the logical cache slot prefix for a cache key."""
    if key.startswith("v0-rust-"):
        match = RUST_TWO_HASH_RE.match(key) or RUST_ONE_HASH_RE.match(key)
        return match.group(1) if match else key
    if key.startswith("node-cache-"):
        match = PNPM_HASH_RE.match(key) or NODE_HASH_RE.match(key)
        return match.group(1) if match else key
    return key


def cache_sort_key(cache: dict[str, Any]) -> tuple[datetime, int]:
    """Sort key using creation time with cache ID as a deterministic tie-breaker."""
    return (parse_timestamp(cache["created_at"]), int(cache["id"]))


def format_gib(num_bytes: int) -> str:
    return f"{num_bytes / (1024 ** 3):.3f} GiB"


def plan_prune(
    caches: Iterable[dict[str, Any]],
    *,
    now: datetime,
    active_branches: set[str] | None,
    max_bytes: int = DEFAULT_MAX_BYTES,
    non_main_max_age_hours: float = DEFAULT_NON_MAIN_MAX_AGE_HOURS,
    excluded_branches: frozenset[str] = EXCLUDED_BRANCHES,
) -> PrunePlan:
    """Compute which caches to delete and which to retain."""
    all_caches = list(caches)
    total_bytes = sum(int(c.get("size_in_bytes", 0)) for c in all_caches)
    non_main_cutoff = now - timedelta(hours=non_main_max_age_hours)

    deletions: list[PlannedDeletion] = []
    latest_main_ids: set[int] = set()
    kept: list[dict[str, Any]] = []

    main_slots: dict[str, list[dict[str, Any]]] = {}
    non_main_caches: list[dict[str, Any]] = []

    for cache in all_caches:
        if cache.get("ref") == MAIN_REF:
            slot = logical_slot(str(cache.get("key", "")))
            main_slots.setdefault(slot, []).append(cache)
        else:
            non_main_caches.append(cache)

    # 1. On refs/heads/main, keep only the newest entry per logical slot by created_at,
    #    ignoring last_accessed_at so stale branch fallback restores cannot pin old entries.
    for slot, entries in sorted(main_slots.items()):
        ordered = sorted(entries, key=cache_sort_key, reverse=True)
        newest = ordered[0]
        latest_main_ids.add(int(newest["id"]))
        kept.append(newest)
        for superseded in ordered[1:]:
            deletions.append(
                PlannedDeletion(
                    cache=superseded,
                    reason=f"superseded main generation in slot '{slot}'",
                )
            )

    # 2. On non-main refs, delete v0-rust-* immediately and prune node-cache-*
    #    when belonging to excluded/deleted branches or exceeding the 24h window.
    for cache in non_main_caches:
        key = str(cache.get("key", ""))
        ref = str(cache.get("ref", ""))
        created_at = parse_timestamp(cache["created_at"])

        if key.startswith("v0-rust-"):
            deletions.append(
                PlannedDeletion(
                    cache=cache,
                    reason=f"non-main Rust cache on '{ref}'",
                )
            )
            continue

        if key.startswith("node-cache-"):
            branch = ref[len(HEADS_PREFIX) :] if ref.startswith(HEADS_PREFIX) else None
            if branch is not None and branch in excluded_branches:
                deletions.append(
                    PlannedDeletion(
                        cache=cache,
                        reason=f"excluded branch '{branch}'",
                    )
                )
                continue
            if (
                branch is not None
                and active_branches is not None
                and branch not in active_branches
            ):
                deletions.append(
                    PlannedDeletion(
                        cache=cache,
                        reason=f"deleted branch '{branch}'",
                    )
                )
                continue
            if created_at < non_main_cutoff:
                deletions.append(
                    PlannedDeletion(
                        cache=cache,
                        reason=f"non-main node-cache older than {non_main_max_age_hours:g}h",
                    )
                )
                continue

        kept.append(cache)

    # 3. 7 GiB total-size safety backstop: delete oldest non-latest entries by created_at.
    remaining_bytes = sum(int(c.get("size_in_bytes", 0)) for c in kept)
    if remaining_bytes > max_bytes:
        non_latest = sorted(
            (c for c in kept if int(c["id"]) not in latest_main_ids),
            key=cache_sort_key,
        )
        evicted_ids: set[int] = set()
        for candidate in non_latest:
            if remaining_bytes <= max_bytes:
                break
            evicted_ids.add(int(candidate["id"]))
            remaining_bytes -= int(candidate.get("size_in_bytes", 0))
            deletions.append(
                PlannedDeletion(
                    cache=candidate,
                    reason=f"total cache size safety backstop ({format_gib(max_bytes)})",
                )
            )
        if evicted_ids:
            kept = [c for c in kept if int(c["id"]) not in evicted_ids]

    reclaimed_bytes = sum(
        int(item.cache.get("size_in_bytes", 0)) for item in deletions
    )
    return PrunePlan(
        deletions=deletions,
        kept=kept,
        total_bytes=total_bytes,
        reclaimed_bytes=reclaimed_bytes,
        remaining_bytes=remaining_bytes,
        exceeds_backstop=remaining_bytes > max_bytes,
    )


def flatten_cache_pages(payload: Any) -> list[dict[str, Any]]:
    """Flatten `gh api --paginate --slurp` output for the Actions caches endpoint."""
    if isinstance(payload, dict):
        return list(payload.get("actions_caches", []))
    if isinstance(payload, list):
        caches: list[dict[str, Any]] = []
        for page in payload:
            if isinstance(page, dict) and "actions_caches" in page:
                caches.extend(page.get("actions_caches", []))
            elif isinstance(page, dict) and "id" in page:
                caches.append(page)
        return caches
    return []


def flatten_branch_pages(payload: Any) -> set[str]:
    """Flatten `gh api --paginate --slurp` output for the branches endpoint."""
    branches: set[str] = set()
    if not isinstance(payload, list):
        return branches
    for item in payload:
        if isinstance(item, list):
            for entry in item:
                if isinstance(entry, dict) and "name" in entry:
                    branches.add(str(entry["name"]))
        elif isinstance(item, dict) and "name" in item:
            branches.add(str(item["name"]))
    return branches


def _run_gh_json(args: list[str]) -> Any:
    result = subprocess.run(
        ["gh", *args],
        check=True,
        capture_output=True,
        text=True,
    )
    stdout = result.stdout.strip()
    return json.loads(stdout) if stdout else []


def fetch_all_caches(repo: str) -> list[dict[str, Any]]:
    payload = _run_gh_json(
        ["api", "--paginate", "--slurp", f"repos/{repo}/actions/caches?per_page=100"]
    )
    return flatten_cache_pages(payload)


def fetch_active_branches(repo: str) -> set[str] | None:
    try:
        payload = _run_gh_json(
            ["api", "--paginate", "--slurp", f"repos/{repo}/branches?per_page=100"]
        )
    except (subprocess.CalledProcessError, json.JSONDecodeError, OSError) as exc:
        print(
            f"::warning::Failed to list repository branches ({exc}); "
            "skipping deleted-branch check for non-main node-cache entries",
            file=sys.stderr,
        )
        return None
    return flatten_branch_pages(payload)


def delete_cache(repo: str, cache_id: int) -> None:
    subprocess.run(
        ["gh", "api", "-X", "DELETE", f"repos/{repo}/actions/caches/{cache_id}"],
        check=True,
        capture_output=True,
        text=True,
    )


def execute_deletions(
    repo: str,
    deletions: Iterable[PlannedDeletion],
    *,
    dry_run: bool = False,
    deleter: Callable[[str, int], None] = delete_cache,
) -> tuple[int, int, int]:
    """Execute planned deletions, treating deletion errors as non-fatal warnings.

    Returns (deleted_count, failed_count, deleted_bytes).
    """
    deleted_count = 0
    failed_count = 0
    deleted_bytes = 0

    for item in deletions:
        cache = item.cache
        cache_id = int(cache["id"])
        key = str(cache.get("key", ""))
        ref = str(cache.get("ref", ""))
        size_bytes = int(cache.get("size_in_bytes", 0))

        if dry_run:
            print(
                f"[dry-run] would delete id={cache_id} size={format_gib(size_bytes)} "
                f"ref={ref} key={key} ({item.reason})"
            )
            deleted_count += 1
            deleted_bytes += size_bytes
            continue

        try:
            deleter(repo, cache_id)
        except Exception as exc:  # noqa: BLE001 - treat any API error as non-fatal
            failed_count += 1
            detail = getattr(exc, "stderr", None) or str(exc)
            print(
                f"::warning::Failed to delete cache id={cache_id} key={key}: "
                f"{str(detail).strip()}"
            )
            continue

        deleted_count += 1
        deleted_bytes += size_bytes
        print(
            f"pruned id={cache_id} size={format_gib(size_bytes)} "
            f"ref={ref} key={key} ({item.reason})"
        )

    return deleted_count, failed_count, deleted_bytes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Prune stale GitHub Actions caches by generation and size backstop."
    )
    parser.add_argument(
        "--repo",
        default=os.environ.get("REPO") or os.environ.get("GITHUB_REPOSITORY"),
        help="GitHub repository in owner/name format (defaults to $REPO or $GITHUB_REPOSITORY).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned deletions without deleting any caches.",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=DEFAULT_MAX_BYTES,
        help=f"Total-size safety backstop in bytes (default: {DEFAULT_MAX_BYTES}).",
    )
    parser.add_argument(
        "--non-main-max-age-hours",
        type=float,
        default=DEFAULT_NON_MAIN_MAX_AGE_HOURS,
        help=(
            "Maximum age in hours for non-main node-cache entries "
            f"(default: {DEFAULT_NON_MAIN_MAX_AGE_HOURS:g})."
        ),
    )
    args = parser.parse_args(argv)

    if not args.repo:
        print("::warning::Missing repository (--repo or GITHUB_REPOSITORY); skipping cache prune")
        return 0

    try:
        caches = fetch_all_caches(args.repo)
    except (subprocess.CalledProcessError, json.JSONDecodeError, OSError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        print(f"::warning::Failed to list Actions caches: {str(detail).strip()}")
        return 0

    active_branches = fetch_active_branches(args.repo)
    now = datetime.now(timezone.utc)
    plan = plan_prune(
        caches,
        now=now,
        active_branches=active_branches,
        max_bytes=args.max_bytes,
        non_main_max_age_hours=args.non_main_max_age_hours,
    )

    print(
        f"Evaluated {len(caches)} cache(s) totaling {format_gib(plan.total_bytes)}; "
        f"planned {len(plan.deletions)} deletion(s) reclaiming {format_gib(plan.reclaimed_bytes)}."
    )

    deleted_count, failed_count, deleted_bytes = execute_deletions(
        args.repo,
        plan.deletions,
        dry_run=args.dry_run,
    )

    actual_remaining = plan.total_bytes - deleted_bytes
    if plan.exceeds_backstop:
        print(
            f"::warning::Remaining latest caches ({format_gib(plan.remaining_bytes)}) "
            f"still exceed the {format_gib(args.max_bytes)} safety backstop."
        )

    print(
        f"Cache prune complete: deleted={deleted_count}, failed={failed_count}, "
        f"kept={len(plan.kept)}, remaining≈{format_gib(actual_remaining)}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
