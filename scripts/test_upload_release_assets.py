#!/usr/bin/env python3
"""Unit tests for scripts/upload-release-assets.py."""

from __future__ import annotations

import importlib.util
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "upload-release-assets.py"
SPEC = importlib.util.spec_from_file_location("upload_release_assets", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
uploader = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = uploader
SPEC.loader.exec_module(uploader)


def zero_jitter(_delay: float) -> float:
    return 0.0


class TestErrorClassificationAndBackoff(unittest.TestCase):
    def test_transient_errors_are_retryable(self) -> None:
        transient_samples = [
            "Headers Timeout Error",
            "Post https://uploads.github.com/...: context deadline exceeded (Client.Timeout)",
            "HTTP 502: Bad Gateway",
            "HTTP 503: Service Unavailable",
            "HTTP 504: Gateway Timeout",
            "HTTP 500: Internal Server Error",
            "HTTP 429: API rate limit exceeded",
            "HTTP 403: You have exceeded a secondary rate limit",
            "read tcp 10.0.0.1->140.82.114.6:443: read: connection reset by peer",
            "unexpected EOF while uploading asset",
            "TLS handshake timeout",
            "stream error: stream ID 7; INTERNAL_ERROR",
        ]
        for sample in transient_samples:
            with self.subTest(sample=sample):
                self.assertTrue(uploader.is_retryable_output("", sample))

    def test_permanent_errors_are_not_retryable(self) -> None:
        permanent_samples = [
            "HTTP 401: Bad credentials",
            "HTTP 403: Resource not accessible by integration",
            "HTTP 404: release not found",
            "HTTP 422: Validation Failed",
            "unknown flag: --bogus",
            "open /tmp/missing.dmg: no such file or directory",
            "some unrecognized fatal error",
        ]
        for sample in permanent_samples:
            with self.subTest(sample=sample):
                self.assertFalse(uploader.is_retryable_output("", sample))

    def test_exponential_backoff_is_capped_by_max_delay(self) -> None:
        cfg = uploader.RetryConfig(max_attempts=5, base_delay=5.0, max_delay=30.0, timeout=60.0)
        delays = [
            uploader.compute_backoff_delay(attempt, cfg, jitter_fn=zero_jitter)
            for attempt in range(1, 5)
        ]
        self.assertEqual(delays, [5.0, 10.0, 20.0, 30.0])

    def test_backoff_respects_jitter_and_cap(self) -> None:
        cfg = uploader.RetryConfig(max_attempts=4, base_delay=10.0, max_delay=25.0, timeout=60.0)
        self.assertEqual(
            uploader.compute_backoff_delay(1, cfg, jitter_fn=lambda d: d * 0.2),
            12.0,
        )
        self.assertEqual(
            uploader.compute_backoff_delay(2, cfg, jitter_fn=lambda d: d * 0.5),
            25.0,
        )


class TestRunWithRetry(unittest.TestCase):
    def test_recovers_after_timeout_and_502_with_exponential_backoff(self) -> None:
        cfg = uploader.RetryConfig(max_attempts=4, base_delay=2.0, max_delay=20.0, timeout=30.0)
        sleeps: list[float] = []
        calls = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal calls
            calls += 1
            self.assertEqual(kwargs.get("timeout"), 30.0)
            if calls == 1:
                raise subprocess.TimeoutExpired(cmd=cmd, timeout=30.0)
            if calls == 2:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="HTTP 502: Bad Gateway")
            return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

        proc = uploader.run_with_retry(
            ["gh", "release", "upload"],
            "Upload test.dmg",
            cfg,
            runner=fake_runner,
            sleep_fn=sleeps.append,
            jitter_fn=zero_jitter,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(calls, 3)
        self.assertEqual(sleeps, [2.0, 4.0])

    def test_non_retryable_error_fails_immediately_without_sleep(self) -> None:
        cfg = uploader.RetryConfig(max_attempts=5, base_delay=5.0, max_delay=60.0, timeout=30.0)
        sleeps: list[float] = []
        calls = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal calls
            calls += 1
            return subprocess.CompletedProcess(
                cmd, 1, stdout="", stderr="HTTP 403: Resource not accessible by integration"
            )

        with self.assertRaises(uploader.ReleaseUploadError) as ctx:
            uploader.run_with_retry(
                ["gh", "release", "upload"],
                "Upload test.dmg",
                cfg,
                runner=fake_runner,
                sleep_fn=sleeps.append,
                jitter_fn=zero_jitter,
            )

        self.assertEqual(calls, 1)
        self.assertEqual(sleeps, [])
        self.assertIn("non-retryable", str(ctx.exception))

    def test_exhausted_retries_raises_error(self) -> None:
        cfg = uploader.RetryConfig(max_attempts=3, base_delay=1.0, max_delay=10.0, timeout=15.0)
        sleeps: list[float] = []
        calls = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal calls
            calls += 1
            return subprocess.CompletedProcess(
                cmd, 1, stdout="", stderr="Headers Timeout Error"
            )

        with self.assertRaises(uploader.ReleaseUploadError) as ctx:
            uploader.run_with_retry(
                ["gh", "release", "upload"],
                "Upload Papr_0.23.0_aarch64.dmg",
                cfg,
                runner=fake_runner,
                sleep_fn=sleeps.append,
                jitter_fn=zero_jitter,
            )

        self.assertEqual(calls, 3)
        self.assertEqual(sleeps, [1.0, 2.0])
        self.assertIn("failed after 3 attempt(s)", str(ctx.exception))


class TestBundleCollectionAndUpload(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_collects_macos_bundles_and_renames_unversioned_updater_archive(self) -> None:
        bundle_dir = self.root / "bundle"
        (bundle_dir / "dmg").mkdir(parents=True)
        (bundle_dir / "macos" / "Papr.app").mkdir(parents=True)

        (bundle_dir / "dmg" / "Papr_0.23.0_aarch64.dmg").write_bytes(b"dmg-data")
        (bundle_dir / "dmg" / "rw.12345.Papr_0.23.0_aarch64.dmg").write_bytes(b"temp-dmg")
        (bundle_dir / "macos" / "Papr.app.tar.gz").write_bytes(b"tar-gz-data")
        (bundle_dir / "macos" / "Papr.app.tar.gz.sig").write_text("sig-data", encoding="utf-8")

        assets = uploader.collect_bundle_assets(
            bundle_dir,
            target="aarch64-apple-darwin",
            version="0.23.0",
        )
        self.assertEqual(
            [a.upload_name for a in assets],
            [
                "Papr_0.23.0_aarch64.dmg",
                "Papr_0.23.0_aarch64.app.tar.gz",
                "Papr_0.23.0_aarch64.app.tar.gz.sig",
            ],
        )

    def test_collects_macos_x64_and_preserves_already_versioned_name(self) -> None:
        bundle_dir = self.root / "bundle"
        (bundle_dir / "dmg").mkdir(parents=True)
        (bundle_dir / "macos").mkdir(parents=True)

        (bundle_dir / "dmg" / "Papr_0.23.0_x64.dmg").write_bytes(b"dmg")
        (bundle_dir / "macos" / "Papr_0.23.0_x64.app.tar.gz").write_bytes(b"tar")
        (bundle_dir / "macos" / "Papr_0.23.0_x64.app.tar.gz.sig").write_text("sig", encoding="utf-8")

        assets = uploader.collect_bundle_assets(
            bundle_dir,
            target="x86_64-apple-darwin",
            version="0.23.0",
        )
        self.assertEqual(
            [a.upload_name for a in assets],
            [
                "Papr_0.23.0_x64.dmg",
                "Papr_0.23.0_x64.app.tar.gz",
                "Papr_0.23.0_x64.app.tar.gz.sig",
            ],
        )

    def test_collects_unsigned_macos_dmg_only(self) -> None:
        bundle_dir = self.root / "bundle"
        (bundle_dir / "dmg").mkdir(parents=True)
        (bundle_dir / "macos" / "Papr.app").mkdir(parents=True)
        (bundle_dir / "dmg" / "Papr_0.23.0_aarch64.dmg").write_bytes(b"dmg")

        assets = uploader.collect_bundle_assets(
            bundle_dir,
            target="aarch64-apple-darwin",
            version="0.23.0",
        )
        self.assertEqual([a.upload_name for a in assets], ["Papr_0.23.0_aarch64.dmg"])

    def test_collects_linux_and_windows_bundles_with_sigs(self) -> None:
        linux_dir = self.root / "linux-bundle"
        (linux_dir / "appimage" / "Papr.AppDir").mkdir(parents=True)
        (linux_dir / "deb").mkdir(parents=True)
        (linux_dir / "rpm").mkdir(parents=True)
        for rel in (
            "appimage/Papr_0.23.0_amd64.AppImage",
            "appimage/Papr_0.23.0_amd64.AppImage.sig",
            "deb/Papr_0.23.0_amd64.deb",
            "deb/Papr_0.23.0_amd64.deb.sig",
            "rpm/Papr-0.23.0-1.x86_64.rpm",
            "rpm/Papr-0.23.0-1.x86_64.rpm.sig",
        ):
            (linux_dir / rel).write_bytes(b"data")

        linux_assets = uploader.collect_bundle_assets(
            linux_dir,
            target="x86_64-unknown-linux-gnu",
            version="0.23.0",
        )
        self.assertEqual(
            [a.upload_name for a in linux_assets],
            [
                "Papr_0.23.0_amd64.AppImage",
                "Papr_0.23.0_amd64.AppImage.sig",
                "Papr_0.23.0_amd64.deb",
                "Papr_0.23.0_amd64.deb.sig",
                "Papr-0.23.0-1.x86_64.rpm",
                "Papr-0.23.0-1.x86_64.rpm.sig",
            ],
        )

        win_dir = self.root / "win-bundle"
        (win_dir / "msi").mkdir(parents=True)
        (win_dir / "nsis").mkdir(parents=True)
        for rel in (
            "msi/Papr_0.23.0_x64_en-US.msi",
            "msi/Papr_0.23.0_x64_en-US.msi.sig",
            "nsis/Papr_0.23.0_x64-setup.exe",
            "nsis/Papr_0.23.0_x64-setup.exe.sig",
        ):
            (win_dir / rel).write_bytes(b"data")

        win_assets = uploader.collect_bundle_assets(
            win_dir,
            target="x86_64-pc-windows-msvc",
            version="0.23.0",
        )
        self.assertEqual(
            [a.upload_name for a in win_assets],
            [
                "Papr_0.23.0_x64_en-US.msi",
                "Papr_0.23.0_x64_en-US.msi.sig",
                "Papr_0.23.0_x64-setup.exe",
                "Papr_0.23.0_x64-setup.exe.sig",
            ],
        )

    def test_upload_uses_clobber_and_retries_only_failed_file(self) -> None:
        file_a = self.root / "Papr_0.23.0_aarch64.dmg"
        file_b = self.root / "Papr.app.tar.gz"
        file_a.write_bytes(b"dmg-payload")
        file_b.write_bytes(b"tar-payload")

        assets = [
            uploader.StagedAsset(file_a, "Papr_0.23.0_aarch64.dmg"),
            uploader.StagedAsset(file_b, "Papr_0.23.0_aarch64.app.tar.gz"),
        ]
        recorded: list[list[str]] = []
        sleeps: list[float] = []
        file_b_attempts = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal file_b_attempts
            recorded.append(list(cmd))
            uploaded_path = Path(cmd[4])
            self.assertTrue(uploaded_path.is_file())
            self.assertIn("--clobber", cmd)
            if uploaded_path.name == "Papr_0.23.0_aarch64.app.tar.gz":
                file_b_attempts += 1
                if file_b_attempts == 1:
                    return subprocess.CompletedProcess(
                        cmd, 1, stdout="", stderr="unexpected EOF"
                    )
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        cfg = uploader.RetryConfig(max_attempts=3, base_delay=3.0, max_delay=30.0, timeout=120.0)
        uploaded = uploader.upload_assets(
            assets,
            tag="v0.23.0",
            repo="AmintaCCCP/papr",
            config=cfg,
            runner=fake_runner,
            sleep_fn=sleeps.append,
            jitter_fn=zero_jitter,
        )

        self.assertEqual(uploaded, ["Papr_0.23.0_aarch64.dmg", "Papr_0.23.0_aarch64.app.tar.gz"])
        # file_a uploaded once; file_b attempted twice (retry did not re-upload file_a)
        self.assertEqual(len(recorded), 3)
        self.assertEqual(Path(recorded[0][4]).name, "Papr_0.23.0_aarch64.dmg")
        self.assertEqual(Path(recorded[1][4]).name, "Papr_0.23.0_aarch64.app.tar.gz")
        self.assertEqual(Path(recorded[2][4]).name, "Papr_0.23.0_aarch64.app.tar.gz")
        self.assertEqual(sleeps, [3.0])


class TestEnsureReleaseAndDownload(unittest.TestCase):
    def test_ensure_release_reuses_existing_release(self) -> None:
        recorded: list[list[str]] = []

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0, stdout="tag: v0.23.0", stderr="")

        created = uploader.ensure_release(
            tag="v0.23.0",
            repo="AmintaCCCP/papr",
            title="Papr v0.23.0",
            notes="Notes",
            draft=True,
            config=uploader.RetryConfig(max_attempts=3, base_delay=1.0, max_delay=5.0, timeout=30.0),
            runner=fake_runner,
            sleep_fn=lambda _: None,
            jitter_fn=zero_jitter,
        )
        self.assertFalse(created)
        self.assertEqual(recorded, [["gh", "release", "view", "v0.23.0", "--repo", "AmintaCCCP/papr"]])

    def test_ensure_release_creates_draft_when_missing_and_retries_transient_error(self) -> None:
        recorded: list[list[str]] = []
        sleeps: list[float] = []
        create_calls = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal create_calls
            recorded.append(list(cmd))
            if cmd[:3] == ["gh", "release", "view"]:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="release not found")
            create_calls += 1
            if create_calls == 1:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="HTTP 503: Service Unavailable")
            return subprocess.CompletedProcess(cmd, 0, stdout="https://github.com/...", stderr="")

        created = uploader.ensure_release(
            tag="v0.23.0",
            repo="AmintaCCCP/papr",
            title="Papr v0.23.0",
            notes="Notes",
            draft=True,
            config=uploader.RetryConfig(max_attempts=3, base_delay=2.0, max_delay=10.0, timeout=30.0),
            runner=fake_runner,
            sleep_fn=sleeps.append,
            jitter_fn=zero_jitter,
        )
        self.assertTrue(created)
        self.assertEqual(sleeps, [2.0])
        self.assertEqual(
            recorded[-1],
            [
                "gh",
                "release",
                "create",
                "v0.23.0",
                "--repo",
                "AmintaCCCP/papr",
                "--title",
                "Papr v0.23.0",
                "--notes",
                "Notes",
                "--draft",
            ],
        )

    def test_ensure_release_handles_concurrent_create_race(self) -> None:
        view_calls = 0

        def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal view_calls
            if cmd[:3] == ["gh", "release", "view"]:
                view_calls += 1
                if view_calls == 1:
                    return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="release not found")
                return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")
            return subprocess.CompletedProcess(
                cmd, 1, stdout="", stderr="HTTP 422: Validation Failed (already_exists)"
            )

        created = uploader.ensure_release(
            tag="v0.23.0",
            repo="AmintaCCCP/papr",
            title="Papr v0.23.0",
            notes="Notes",
            draft=True,
            config=uploader.RetryConfig(max_attempts=2, base_delay=1.0, max_delay=5.0, timeout=30.0),
            runner=fake_runner,
            sleep_fn=lambda _: None,
            jitter_fn=zero_jitter,
        )
        self.assertFalse(created)
        self.assertEqual(view_calls, 2)

    def test_download_retries_transient_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            dest = Path(tmpdir) / "assets"
            attempts = 0
            recorded: list[list[str]] = []

            def fake_runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                nonlocal attempts
                attempts += 1
                recorded.append(list(cmd))
                if attempts == 1:
                    return subprocess.CompletedProcess(
                        cmd, 1, stdout="", stderr="connection reset by peer"
                    )
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            uploader.download_assets(
                tag="v0.23.0",
                repo="AmintaCCCP/papr",
                dest_dir=dest,
                patterns=["*.sig"],
                clobber=True,
                config=uploader.RetryConfig(max_attempts=3, base_delay=1.0, max_delay=5.0, timeout=30.0),
                runner=fake_runner,
                sleep_fn=lambda _: None,
                jitter_fn=zero_jitter,
            )

            self.assertTrue(dest.is_dir())
            self.assertEqual(attempts, 2)
            self.assertEqual(
                recorded[0],
                [
                    "gh",
                    "release",
                    "download",
                    "v0.23.0",
                    "--repo",
                    "AmintaCCCP/papr",
                    "--pattern",
                    "*.sig",
                    "--dir",
                    str(dest),
                    "--clobber",
                ],
            )

    def test_main_returns_nonzero_when_missing_file(self) -> None:
        stderr_buf = io.StringIO()
        with mock.patch("sys.stderr", stderr_buf):
            rc = uploader.main(
                [
                    "upload",
                    "--tag",
                    "v0.23.0",
                    "--repo",
                    "AmintaCCCP/papr",
                    "/nonexistent/path/to/asset.dmg",
                ]
            )
        self.assertEqual(rc, 1)
        self.assertIn("Asset file not found", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
