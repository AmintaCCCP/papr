#!/usr/bin/env python3
"""Resilient GitHub Release management and asset upload/download helper.

Decouples native desktop builds from GitHub Release network operations so that
transient timeouts, HTTP 5xx/429 responses, or connection resets retry with
exponential backoff and `--clobber` idempotency without re-running builds.

Subcommands:
  ensure-release  Verify a release exists for a tag, or create it as a draft.
  upload          Upload explicit files and/or Tauri desktop bundles one by one.
  download        Download release assets with retry and exponential backoff.
"""

from __future__ import annotations

import argparse
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import time

DEFAULT_MAX_ATTEMPTS = 5
DEFAULT_BASE_DELAY_SECONDS = 5.0
DEFAULT_MAX_DELAY_SECONDS = 60.0
DEFAULT_TIMEOUT_SECONDS = 600.0
DEFAULT_RELEASE_NOTES = "See the assets below to download and install this version."

MACOS_ARCH_BY_TARGET: dict[str, str] = {
    "aarch64-apple-darwin": "aarch64",
    "x86_64-apple-darwin": "x64",
}

# Patterns that indicate permanent client/auth/input errors that must fail fast.
NON_RETRYABLE_PATTERNS: tuple[str, ...] = (
    "http 401",
    "401 unauthorized",
    "bad credentials",
    "requires authentication",
    "gh auth login",
    "not logged into any github hosts",
    "http 404",
    "404 not found",
    "release not found",
    "repository not found",
    "http 422",
    "422 unprocessable",
    "validation failed",
    "resource not accessible by integration",
    "unknown flag",
    "unknown command",
    "accepts ",
    "no such file or directory",
)

# Patterns that indicate transient network, TLS, rate-limit, or server errors.
RETRYABLE_PATTERNS: tuple[str, ...] = (
    "timeout",
    "timed out",
    "headers timeout",
    "deadline exceeded",
    "unexpected eof",
    "eof",
    "connection reset",
    "connection refused",
    "connection closed",
    "connection aborted",
    "broken pipe",
    "tls",
    "handshake",
    "temporary failure",
    "try again",
    "no such host",
    "could not resolve host",
    "network is unreachable",
    "i/o timeout",
    "http 429",
    "status 429",
    "rate limit",
    "abuse detection",
    "http 500",
    "http 502",
    "http 503",
    "http 504",
    "status 500",
    "status 502",
    "status 503",
    "status 504",
    "500 internal server error",
    "502 bad gateway",
    "503 service unavailable",
    "504 gateway timeout",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "server error",
    "stream error",
    "http2:",
    "goaway",
    "refused_stream",
    "something went wrong",
)

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]
SleepFn = Callable[[float], None]
JitterFn = Callable[[float], float]


class ReleaseUploadError(RuntimeError):
    """Raised when a release operation fails permanently or exhausts retries."""


@dataclass(frozen=True)
class RetryConfig:
    """Retry and timeout settings for `gh` CLI invocations."""

    max_attempts: int = DEFAULT_MAX_ATTEMPTS
    base_delay: float = DEFAULT_BASE_DELAY_SECONDS
    max_delay: float = DEFAULT_MAX_DELAY_SECONDS
    timeout: float = DEFAULT_TIMEOUT_SECONDS

    def validate(self) -> None:
        if self.max_attempts < 1:
            raise ReleaseUploadError("--max-attempts must be >= 1")
        if self.base_delay < 0:
            raise ReleaseUploadError("--base-delay must be >= 0")
        if self.max_delay < 0:
            raise ReleaseUploadError("--max-delay must be >= 0")
        if self.timeout <= 0:
            raise ReleaseUploadError("--timeout must be > 0")


@dataclass(frozen=True)
class StagedAsset:
    """Represents a local bundle file and the filename it should have on GitHub."""

    source_path: Path
    upload_name: str


def default_jitter(delay: float) -> float:
    """Return bounded additive jitter up to 25% of the backoff delay."""
    if delay <= 0:
        return 0.0
    return random.uniform(0.0, delay * 0.25)


def compute_backoff_delay(
    attempt: int,
    config: RetryConfig,
    jitter_fn: JitterFn = default_jitter,
) -> float:
    """Compute exponential backoff delay for 1-based failed `attempt`."""
    raw = min(config.max_delay, config.base_delay * (2 ** (attempt - 1)))
    jitter = max(0.0, jitter_fn(raw))
    return min(config.max_delay, raw + jitter) if config.max_delay > 0 else 0.0


def is_retryable_output(stdout: str, stderr: str) -> bool:
    """Classify whether a failed `gh` invocation should be retried."""
    combined = f"{stderr}\n{stdout}".lower()

    # Rate-limit 403s (including GitHub secondary rate limits) are retryable.
    if "rate limit" in combined or "abuse detection" in combined:
        return True

    # Non-rate-limit HTTP 403 is a permission/token failure; fail fast.
    if "http 403" in combined or "403 forbidden" in combined:
        return False

    for pattern in NON_RETRYABLE_PATTERNS:
        if pattern in combined:
            return False

    for pattern in RETRYABLE_PATTERNS:
        if pattern in combined:
            return True

    return False


def is_release_not_found(stdout: str, stderr: str) -> bool:
    """Return True when `gh release view` reports the release does not exist."""
    combined = f"{stderr}\n{stdout}".lower()
    return (
        "release not found" in combined
        or "not found" in combined
        or "http 404" in combined
    )


def is_release_already_exists(stdout: str, stderr: str) -> bool:
    """Return True when `gh release create` loses a race against an existing release."""
    combined = f"{stderr}\n{stdout}".lower()
    return "already_exists" in combined or "already exists" in combined


def _format_output(stdout: str, stderr: str) -> str:
    parts = [part.strip() for part in (stderr, stdout) if part and part.strip()]
    return " | ".join(parts) if parts else "<no output>"


def run_with_retry(
    cmd: Sequence[str],
    description: str,
    config: RetryConfig,
    *,
    runner: CommandRunner = subprocess.run,
    sleep_fn: SleepFn = time.sleep,
    jitter_fn: JitterFn = default_jitter,
    non_retryable_predicate: Callable[[str, str], bool] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a command with per-attempt timeout and exponential backoff retries."""
    config.validate()
    cmd_list = list(cmd)

    for attempt in range(1, config.max_attempts + 1):
        try:
            proc = runner(
                cmd_list,
                capture_output=True,
                text=True,
                check=False,
                timeout=config.timeout,
            )
        except subprocess.TimeoutExpired as exc:
            detail = f"timed out after {config.timeout:.1f}s"
            if attempt >= config.max_attempts:
                raise ReleaseUploadError(
                    f"{description} failed after {attempt} attempt(s): {detail}"
                ) from exc
            delay = compute_backoff_delay(attempt, config, jitter_fn=jitter_fn)
            print(
                f"[retry] {description} {detail} (attempt {attempt}/{config.max_attempts}); "
                f"retrying in {delay:.1f}s...",
                file=sys.stderr,
                flush=True,
            )
            sleep_fn(delay)
            continue

        if proc.returncode == 0:
            return proc

        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        detail = _format_output(stdout, stderr)

        if non_retryable_predicate is not None and non_retryable_predicate(stdout, stderr):
            return proc

        if not is_retryable_output(stdout, stderr):
            raise ReleaseUploadError(
                f"{description} failed with non-retryable error (exit {proc.returncode}): {detail}"
            )

        if attempt >= config.max_attempts:
            raise ReleaseUploadError(
                f"{description} failed after {attempt} attempt(s) (exit {proc.returncode}): {detail}"
            )

        delay = compute_backoff_delay(attempt, config, jitter_fn=jitter_fn)
        print(
            f"[retry] {description} hit transient error (attempt {attempt}/{config.max_attempts}, "
            f"exit {proc.returncode}): {detail}; retrying in {delay:.1f}s...",
            file=sys.stderr,
            flush=True,
        )
        sleep_fn(delay)

    raise AssertionError("unreachable")


def ensure_release(
    *,
    tag: str,
    repo: str,
    title: str,
    notes: str,
    draft: bool,
    config: RetryConfig,
    runner: CommandRunner = subprocess.run,
    sleep_fn: SleepFn = time.sleep,
    jitter_fn: JitterFn = default_jitter,
) -> bool:
    """Ensure a GitHub Release exists for `tag`, creating it if absent.

    Returns True if a new release was created, False if it already existed.
    """
    view_cmd = ["gh", "release", "view", tag, "--repo", repo]
    view_proc = run_with_retry(
        view_cmd,
        f"Check release {tag}",
        config,
        runner=runner,
        sleep_fn=sleep_fn,
        jitter_fn=jitter_fn,
        non_retryable_predicate=is_release_not_found,
    )
    if view_proc.returncode == 0:
        print(f"Release {tag} already exists in {repo}.", flush=True)
        return False

    create_cmd = [
        "gh",
        "release",
        "create",
        tag,
        "--repo",
        repo,
        "--title",
        title,
        "--notes",
        notes,
    ]
    if draft:
        create_cmd.append("--draft")

    create_proc = run_with_retry(
        create_cmd,
        f"Create release {tag}",
        config,
        runner=runner,
        sleep_fn=sleep_fn,
        jitter_fn=jitter_fn,
        non_retryable_predicate=is_release_already_exists,
    )
    if create_proc.returncode == 0:
        print(f"Created {'draft ' if draft else ''}release {tag} in {repo}.", flush=True)
        return True

    # Another concurrent process created the release between view and create.
    verify_proc = run_with_retry(
        view_cmd,
        f"Verify release {tag} after concurrent create",
        config,
        runner=runner,
        sleep_fn=sleep_fn,
        jitter_fn=jitter_fn,
    )
    if verify_proc.returncode == 0:
        print(f"Release {tag} already exists in {repo} (created concurrently).", flush=True)
        return False

    raise ReleaseUploadError(f"Failed to verify release {tag} in {repo}")


def normalize_macos_updater_name(filename: str, version: str, target: str) -> str:
    """Insert `_<version>_<arch>` into unversioned macOS `.app.tar.gz[.sig]` names.

    Raw `tauri-bundler` writes `Papr.app.tar.gz` and `Papr.app.tar.gz.sig` on
    both arm64 and x64 runners. `tauri-action` v1 renames these to
    `Papr_<version>_aarch64.app.tar.gz[.sig]` and
    `Papr_<version>_x64.app.tar.gz[.sig]` during upload, which
    `scripts/finalize-updater.py` expects.
    """
    arch = MACOS_ARCH_BY_TARGET.get(target)
    if not arch:
        return filename

    for suffix in (".app.tar.gz.sig", ".app.tar.gz"):
        if filename.endswith(suffix):
            stem = filename[: -len(suffix)]
            version_marker = f"_{version}_"
            if version_marker in stem:
                return filename
            return f"{stem}_{version}_{arch}{suffix}"

    return filename


def collect_bundle_assets(
    bundle_dir: Path,
    *,
    target: str,
    version: str,
) -> list[StagedAsset]:
    """Collect uploadable Tauri desktop bundle files and `.sig` files."""
    if not bundle_dir.is_dir():
        raise ReleaseUploadError(f"Bundle directory not found: {bundle_dir}")

    assets: list[StagedAsset] = []

    def add_matches(subdir: str, patterns: Sequence[str], *, is_macos_updater: bool = False) -> None:
        folder = bundle_dir / subdir
        if not folder.is_dir():
            return
        seen: set[Path] = set()
        for pattern in patterns:
            for path in sorted(folder.glob(pattern)):
                if not path.is_file() or path in seen:
                    continue
                if subdir == "dmg" and path.name.startswith("rw."):
                    continue
                seen.add(path)
                upload_name = (
                    normalize_macos_updater_name(path.name, version, target)
                    if is_macos_updater
                    else path.name
                )
                assets.append(StagedAsset(source_path=path, upload_name=upload_name))

    if target in MACOS_ARCH_BY_TARGET:
        add_matches("dmg", ("*.dmg",))
        add_matches("macos", ("*.app.tar.gz", "*.app.tar.gz.sig"), is_macos_updater=True)
    elif "linux" in target:
        add_matches("appimage", ("*.AppImage", "*.AppImage.sig"))
        add_matches("deb", ("*.deb", "*.deb.sig"))
        add_matches("rpm", ("*.rpm", "*.rpm.sig"))
    elif "windows" in target:
        add_matches("msi", ("*.msi", "*.msi.sig"))
        add_matches("nsis", ("*.exe", "*.exe.sig"))
    else:
        raise ReleaseUploadError(f"Unsupported bundle target triple: {target}")

    if not assets:
        raise ReleaseUploadError(
            f"No desktop bundle assets found in {bundle_dir} for target {target}"
        )

    # Guard against duplicate target upload names within the same job.
    names = [asset.upload_name for asset in assets]
    if len(names) != len(set(names)):
        raise ReleaseUploadError(f"Duplicate upload asset names detected: {names}")

    return assets


def upload_assets(
    assets: Sequence[StagedAsset],
    *,
    tag: str,
    repo: str,
    config: RetryConfig,
    runner: CommandRunner = subprocess.run,
    sleep_fn: SleepFn = time.sleep,
    jitter_fn: JitterFn = default_jitter,
) -> list[str]:
    """Upload each asset individually with `--clobber` and retry resilience."""
    if not assets:
        raise ReleaseUploadError("No assets specified to upload")

    for asset in assets:
        if not asset.source_path.is_file():
            raise ReleaseUploadError(f"Asset file not found: {asset.source_path}")

    uploaded_names: list[str] = []
    with tempfile.TemporaryDirectory(prefix="papr-release-upload-") as tmpdir:
        stage_dir = Path(tmpdir)
        for asset in assets:
            if asset.source_path.name == asset.upload_name:
                upload_path = asset.source_path
            else:
                upload_path = stage_dir / asset.upload_name
                shutil.copy2(asset.source_path, upload_path)

            size_mib = upload_path.stat().st_size / (1024 * 1024)
            print(
                f"Uploading {asset.upload_name} ({size_mib:.2f} MiB) to {repo}@{tag}...",
                flush=True,
            )
            cmd = [
                "gh",
                "release",
                "upload",
                tag,
                str(upload_path),
                "--clobber",
                "--repo",
                repo,
            ]
            run_with_retry(
                cmd,
                f"Upload {asset.upload_name}",
                config,
                runner=runner,
                sleep_fn=sleep_fn,
                jitter_fn=jitter_fn,
            )
            print(f"Uploaded {asset.upload_name}.", flush=True)
            uploaded_names.append(asset.upload_name)

    return uploaded_names


def download_assets(
    *,
    tag: str,
    repo: str,
    dest_dir: Path | None,
    patterns: Sequence[str],
    clobber: bool,
    config: RetryConfig,
    runner: CommandRunner = subprocess.run,
    sleep_fn: SleepFn = time.sleep,
    jitter_fn: JitterFn = default_jitter,
) -> None:
    """Download release assets with retry resilience."""
    cmd = ["gh", "release", "download", tag, "--repo", repo]
    for pattern in patterns:
        cmd.extend(["--pattern", pattern])
    if dest_dir is not None:
        dest_dir.mkdir(parents=True, exist_ok=True)
        cmd.extend(["--dir", str(dest_dir)])
    if clobber:
        cmd.append("--clobber")

    desc = f"Download release assets for {tag}"
    if patterns:
        desc += f" ({', '.join(patterns)})"

    run_with_retry(
        cmd,
        desc,
        config,
        runner=runner,
        sleep_fn=sleep_fn,
        jitter_fn=jitter_fn,
    )


def _add_retry_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--max-attempts",
        type=int,
        default=DEFAULT_MAX_ATTEMPTS,
        help=f"Maximum attempts per operation (default: {DEFAULT_MAX_ATTEMPTS})",
    )
    parser.add_argument(
        "--base-delay",
        type=float,
        default=DEFAULT_BASE_DELAY_SECONDS,
        help=f"Initial exponential backoff delay in seconds (default: {DEFAULT_BASE_DELAY_SECONDS})",
    )
    parser.add_argument(
        "--max-delay",
        type=float,
        default=DEFAULT_MAX_DELAY_SECONDS,
        help=f"Maximum backoff delay in seconds (default: {DEFAULT_MAX_DELAY_SECONDS})",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"Per-attempt command timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS})",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Resilient GitHub Release creation, upload, and download helper.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    ensure_p = subparsers.add_parser(
        "ensure-release",
        help="Ensure a GitHub Release exists for the tag, creating a draft if absent.",
    )
    ensure_p.add_argument("--tag", required=True, help="Release tag (e.g. v0.23.0)")
    ensure_p.add_argument("--repo", required=True, help="Repository in owner/repo format")
    ensure_p.add_argument("--title", default=None, help="Release title (default: Papr <tag>)")
    ensure_p.add_argument("--notes", default=DEFAULT_RELEASE_NOTES, help="Release body notes")
    ensure_p.add_argument(
        "--draft",
        action="store_true",
        default=False,
        help="Create the release as a draft when it does not exist yet",
    )
    _add_retry_args(ensure_p)

    upload_p = subparsers.add_parser(
        "upload",
        help="Upload explicit files and/or Tauri desktop bundles with retries.",
    )
    upload_p.add_argument("--tag", required=True, help="Release tag (e.g. v0.23.0)")
    upload_p.add_argument("--repo", required=True, help="Repository in owner/repo format")
    upload_p.add_argument(
        "--bundle-dir",
        type=Path,
        default=None,
        help="Tauri bundle directory (e.g. target/<triple>/release/bundle)",
    )
    upload_p.add_argument(
        "--target",
        default=None,
        help="Target triple (required with --bundle-dir)",
    )
    upload_p.add_argument(
        "--version",
        default=None,
        help="App version for macOS updater asset naming (default: tag without leading 'v')",
    )
    upload_p.add_argument(
        "files",
        nargs="*",
        type=Path,
        help="Explicit asset file paths to upload",
    )
    _add_retry_args(upload_p)

    download_p = subparsers.add_parser(
        "download",
        help="Download release assets with retries.",
    )
    download_p.add_argument("--tag", required=True, help="Release tag (e.g. v0.23.0)")
    download_p.add_argument("--repo", required=True, help="Repository in owner/repo format")
    download_p.add_argument(
        "--dir",
        dest="dest_dir",
        type=Path,
        default=None,
        help="Destination directory for downloaded assets",
    )
    download_p.add_argument(
        "--pattern",
        action="append",
        default=[],
        help="Asset filename glob pattern (may be repeated)",
    )
    download_p.add_argument(
        "--clobber",
        action="store_true",
        default=False,
        help="Overwrite existing local files",
    )
    _add_retry_args(download_p)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    config = RetryConfig(
        max_attempts=args.max_attempts,
        base_delay=args.base_delay,
        max_delay=args.max_delay,
        timeout=args.timeout,
    )

    try:
        if args.command == "ensure-release":
            title = args.title or f"Papr {args.tag}"
            ensure_release(
                tag=args.tag,
                repo=args.repo,
                title=title,
                notes=args.notes,
                draft=args.draft,
                config=config,
            )
            return 0

        if args.command == "upload":
            staged: list[StagedAsset] = []
            if args.bundle_dir is not None:
                if not args.target:
                    raise ReleaseUploadError("--target is required when --bundle-dir is provided")
                version = args.version or args.tag.removeprefix("v")
                staged.extend(
                    collect_bundle_assets(
                        args.bundle_dir,
                        target=args.target,
                        version=version,
                    )
                )
            for file_path in args.files:
                staged.append(StagedAsset(source_path=file_path, upload_name=file_path.name))
            upload_assets(staged, tag=args.tag, repo=args.repo, config=config)
            return 0

        if args.command == "download":
            download_assets(
                tag=args.tag,
                repo=args.repo,
                dest_dir=args.dest_dir,
                patterns=args.pattern,
                clobber=args.clobber,
                config=config,
            )
            return 0

        raise ReleaseUploadError(f"Unsupported command: {args.command}")
    except ReleaseUploadError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
