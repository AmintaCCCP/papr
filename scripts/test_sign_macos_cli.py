#!/usr/bin/env python3
"""Unit tests for scripts/sign-macos-cli.py."""

from __future__ import annotations

import base64
import importlib.util
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "sign-macos-cli.py"
SPEC = importlib.util.spec_from_file_location("sign_macos_cli", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
sign_cli = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sign_cli
SPEC.loader.exec_module(sign_cli)


CERT_RAW_BYTES = b"dummy-pkcs12-certificate-payload"
CERT_B64 = base64.b64encode(CERT_RAW_BYTES).decode("ascii")


def make_env(runner_temp: Path) -> dict[str, str]:
    return {
        "APPLE_CERTIFICATE": f"{CERT_B64[:12]}\n{CERT_B64[12:]}",
        "APPLE_CERTIFICATE_PASSWORD": "super-secret-cert-password",
        "APPLE_SIGNING_IDENTITY": "Developer ID Application: Example Corp (TEAM123456)",
        "KEYCHAIN_PASSWORD": "super-secret-keychain-password",
        "APPLE_ID": "release-bot@example.com",
        "APPLE_PASSWORD": "super-secret-app-specific-password",
        "APPLE_TEAM_ID": "TEAM123456",
        "RUNNER_TEMP": str(runner_temp),
    }


class TestParseKeychainList(unittest.TestCase):
    def test_parses_indented_quoted_paths_including_spaces(self) -> None:
        sample = (
            '    "/Users/runner/Library/Keychains/login.keychain-db"\n'
            '    "/Users/runner/Library/Keychains/My Custom Signing.keychain-db"\n'
            '\t"/Library/Keychains/System.keychain"\n'
        )
        self.assertEqual(
            sign_cli.parse_keychain_list(sample),
            [
                "/Users/runner/Library/Keychains/login.keychain-db",
                "/Users/runner/Library/Keychains/My Custom Signing.keychain-db",
                "/Library/Keychains/System.keychain",
            ],
        )

    def test_handles_empty_whitespace_and_unquoted_lines(self) -> None:
        self.assertEqual(sign_cli.parse_keychain_list(""), [])
        self.assertEqual(sign_cli.parse_keychain_list("   \n\t\r\n  "), [])
        self.assertEqual(
            sign_cli.parse_keychain_list('  login.keychain  \r\n  ""  \r\n'),
            ["login.keychain"],
        )


class TestSignAndNotarizeCli(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self._tmpdir.name)
        self.runner_temp = self.root / "runner_temp"
        self.runner_temp.mkdir()
        self.binary = self.root / "papr"
        self.binary.write_bytes(b"fake-mach-o-binary")
        self.env = make_env(self.runner_temp)
        self.config = sign_cli.load_config(str(self.binary), env=self.env)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_happy_path_command_order_preserves_spaced_keychains_and_cleans_up(
        self,
    ) -> None:
        existing_output = (
            '    "/Users/runner/Library/Keychains/login.keychain-db"\n'
            '    "/Users/runner/Library/Keychains/Team Certs With Spaces.keychain-db"\n'
        )
        keychain_str = str(self.runner_temp / "papr-cli.keychain-db")
        cert_path = self.runner_temp / "cert.p12"
        zip_path = self.runner_temp / "papr-cli.zip"

        recorded: list[list[str]] = []
        cert_bytes_seen_at_import: list[bytes] = []

        def fake_runner(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            if cmd == ["security", "list-keychains", "-d", "user"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=existing_output, stderr="")
            if cmd[:2] == ["security", "import"]:
                cert_bytes_seen_at_import.append(cert_path.read_bytes())
            if cmd[:3] == ["ditto", "-c", "-k"]:
                zip_path.write_bytes(b"fake-zip-archive")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        sign_cli.sign_and_notarize_cli(self.config, runner=fake_runner)

        self.assertEqual(cert_bytes_seen_at_import, [CERT_RAW_BYTES])
        self.assertFalse(cert_path.exists())
        self.assertFalse(zip_path.exists())

        expected_commands = [
            ["security", "list-keychains", "-d", "user"],
            [
                "security",
                "create-keychain",
                "-p",
                self.env["KEYCHAIN_PASSWORD"],
                keychain_str,
            ],
            ["security", "set-keychain-settings", "-lut", "21600", keychain_str],
            [
                "security",
                "unlock-keychain",
                "-p",
                self.env["KEYCHAIN_PASSWORD"],
                keychain_str,
            ],
            [
                "security",
                "import",
                str(cert_path),
                "-P",
                self.env["APPLE_CERTIFICATE_PASSWORD"],
                "-A",
                "-t",
                "cert",
                "-f",
                "pkcs12",
                "-k",
                keychain_str,
            ],
            [
                "security",
                "set-key-partition-list",
                "-S",
                "apple-tool:,apple:,codesign:",
                "-s",
                "-k",
                self.env["KEYCHAIN_PASSWORD"],
                keychain_str,
            ],
            [
                "security",
                "list-keychains",
                "-d",
                "user",
                "-s",
                keychain_str,
                "/Users/runner/Library/Keychains/login.keychain-db",
                "/Users/runner/Library/Keychains/Team Certs With Spaces.keychain-db",
            ],
            [
                "codesign",
                "--force",
                "--options",
                "runtime",
                "--timestamp",
                "--sign",
                self.env["APPLE_SIGNING_IDENTITY"],
                str(self.binary),
            ],
            [
                "codesign",
                "--verify",
                "--strict",
                "--verbose=2",
                str(self.binary),
            ],
            ["ditto", "-c", "-k", str(self.binary), str(zip_path)],
            [
                "xcrun",
                "notarytool",
                "submit",
                str(zip_path),
                "--apple-id",
                self.env["APPLE_ID"],
                "--password",
                self.env["APPLE_PASSWORD"],
                "--team-id",
                self.env["APPLE_TEAM_ID"],
                "--wait",
            ],
            [
                "security",
                "list-keychains",
                "-d",
                "user",
                "-s",
                "/Users/runner/Library/Keychains/login.keychain-db",
                "/Users/runner/Library/Keychains/Team Certs With Spaces.keychain-db",
            ],
            ["security", "delete-keychain", keychain_str],
        ]
        self.assertEqual(recorded, expected_commands)

    def test_empty_original_keychain_list_falls_back_to_login_keychain(self) -> None:
        keychain_str = str(self.runner_temp / "papr-cli.keychain-db")
        recorded: list[list[str]] = []

        def fake_runner(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            if cmd == ["security", "list-keychains", "-d", "user"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="\n", stderr="")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        sign_cli.sign_and_notarize_cli(self.config, runner=fake_runner)

        self.assertIn(
            [
                "security",
                "list-keychains",
                "-d",
                "user",
                "-s",
                keychain_str,
                "login.keychain",
            ],
            recorded,
        )
        self.assertEqual(
            recorded[-2:],
            [
                ["security", "list-keychains", "-d", "user", "-s", "login.keychain"],
                ["security", "delete-keychain", keychain_str],
            ],
        )

    def test_codesign_failure_still_restores_keychains_and_cleans_temp_files(
        self,
    ) -> None:
        existing_output = (
            '    "/Users/runner/Library/Keychains/login.keychain-db"\n'
            '    "/Users/runner/Library/Keychains/Work Space.keychain-db"\n'
        )
        keychain_str = str(self.runner_temp / "papr-cli.keychain-db")
        cert_path = self.runner_temp / "cert.p12"
        zip_path = self.runner_temp / "papr-cli.zip"
        recorded: list[list[str]] = []

        def fake_runner(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            if cmd == ["security", "list-keychains", "-d", "user"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=existing_output, stderr="")
            if cmd[0] == "codesign":
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="errSecInternalComponent")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with self.assertRaises(sign_cli.SigningError) as ctx:
            sign_cli.sign_and_notarize_cli(self.config, runner=fake_runner)

        self.assertFalse(cert_path.exists())
        self.assertFalse(zip_path.exists())
        self.assertEqual(
            recorded[-2:],
            [
                [
                    "security",
                    "list-keychains",
                    "-d",
                    "user",
                    "-s",
                    "/Users/runner/Library/Keychains/login.keychain-db",
                    "/Users/runner/Library/Keychains/Work Space.keychain-db",
                ],
                ["security", "delete-keychain", keychain_str],
            ],
        )
        error_text = str(ctx.exception)
        for secret in self.config.secrets:
            self.assertNotIn(secret, error_text)

    def test_notarytool_failure_restores_keychains_deletes_zip_and_redacts_secrets(
        self,
    ) -> None:
        existing_output = '    "/Users/runner/Library/Keychains/login.keychain-db"\n'
        keychain_str = str(self.runner_temp / "papr-cli.keychain-db")
        cert_path = self.runner_temp / "cert.p12"
        zip_path = self.runner_temp / "papr-cli.zip"
        recorded: list[list[str]] = []

        def fake_runner(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            if cmd == ["security", "list-keychains", "-d", "user"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=existing_output, stderr="")
            if cmd[:3] == ["ditto", "-c", "-k"]:
                zip_path.write_bytes(b"fake-zip-archive")
            if cmd[:2] == ["xcrun", "notarytool"]:
                return subprocess.CompletedProcess(cmd, 65, stdout="", stderr="notarization failed")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with self.assertRaises(sign_cli.SigningError) as ctx:
            sign_cli.sign_and_notarize_cli(self.config, runner=fake_runner)

        self.assertFalse(cert_path.exists())
        self.assertFalse(zip_path.exists())
        self.assertEqual(
            recorded[-2:],
            [
                [
                    "security",
                    "list-keychains",
                    "-d",
                    "user",
                    "-s",
                    "/Users/runner/Library/Keychains/login.keychain-db",
                ],
                ["security", "delete-keychain", keychain_str],
            ],
        )
        error_text = str(ctx.exception)
        self.assertIn("[REDACTED]", error_text)
        for secret in self.config.secrets:
            self.assertNotIn(secret, error_text)

    def test_import_failure_cleans_up_without_restoring_unmodified_search_list(
        self,
    ) -> None:
        keychain_str = str(self.runner_temp / "papr-cli.keychain-db")
        cert_path = self.runner_temp / "cert.p12"
        recorded: list[list[str]] = []

        def fake_runner(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            recorded.append(list(cmd))
            if cmd == ["security", "list-keychains", "-d", "user"]:
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout='    "/Users/runner/Library/Keychains/login.keychain-db"\n',
                    stderr="",
                )
            if cmd[:2] == ["security", "import"]:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="bad passphrase")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with self.assertRaises(sign_cli.SigningError) as ctx:
            sign_cli.sign_and_notarize_cli(self.config, runner=fake_runner)

        self.assertFalse(cert_path.exists())
        self.assertEqual(recorded[-1], ["security", "delete-keychain", keychain_str])
        self.assertFalse(
            any(cmd[:4] == ["security", "list-keychains", "-d", "user"] and "-s" in cmd for cmd in recorded)
        )
        for secret in self.config.secrets:
            self.assertNotIn(secret, str(ctx.exception))

    def test_validation_errors_and_main_exit_code(self) -> None:
        incomplete_env = dict(self.env)
        del incomplete_env["APPLE_PASSWORD"]
        with self.assertRaises(sign_cli.SigningError) as ctx:
            sign_cli.load_config(str(self.binary), env=incomplete_env)
        self.assertIn("APPLE_PASSWORD", str(ctx.exception))

        with self.assertRaises(sign_cli.SigningError):
            sign_cli.decode_certificate("not-valid-base64!!!")

        stderr_buf = io.StringIO()
        with mock.patch.dict("os.environ", incomplete_env, clear=True):
            with mock.patch("sys.stderr", stderr_buf):
                rc = sign_cli.main(["--binary", str(self.binary)])
        self.assertEqual(rc, 1)
        self.assertIn("APPLE_PASSWORD", stderr_buf.getvalue())
        for secret in self.config.secrets:
            self.assertNotIn(secret, stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
