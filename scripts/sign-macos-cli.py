#!/usr/bin/env python3
"""Sign and notarize the macOS `papr` CLI binary with safe keychain cleanup.

Reads Apple signing/notarization credentials and `RUNNER_TEMP` from environment
variables, creates an isolated temporary keychain, prepends it to the user's
keychain search list without clobbering existing entries, signs & verifies the
CLI binary with `codesign`, notarizes it via `xcrun notarytool submit`, and
unconditionally restores the original user keychain search list and deletes
temporary artifacts in a `try ... finally` block.
"""

from __future__ import annotations

import argparse
import base64
import binascii
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import sys

DEFAULT_FALLBACK_KEYCHAIN = "login.keychain"

REQUIRED_ENV_VARS: tuple[str, ...] = (
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "KEYCHAIN_PASSWORD",
    "APPLE_ID",
    "APPLE_PASSWORD",
    "APPLE_TEAM_ID",
    "RUNNER_TEMP",
)


class SigningError(RuntimeError):
    """Error raised during macOS CLI signing or notarization (secret-safe)."""


@dataclass(frozen=True)
class SigningConfig:
    """Validated inputs for signing and notarizing the macOS CLI binary."""

    binary_path: Path
    runner_temp: Path
    apple_certificate: str
    apple_certificate_password: str
    apple_signing_identity: str
    keychain_password: str
    apple_id: str
    apple_password: str
    apple_team_id: str

    @property
    def secrets(self) -> tuple[str, ...]:
        """Sensitive credential values that must never appear in logs/errors."""
        return (
            self.apple_certificate,
            self.apple_certificate_password,
            self.keychain_password,
            self.apple_id,
            self.apple_password,
            self.apple_team_id,
        )


def parse_keychain_list(output: str) -> list[str]:
    """Parse `security list-keychains -d user` output into keychain paths.

    Strips leading/trailing whitespace and outer double quotes from each line
    while preserving internal spaces in keychain paths.
    """
    keychains: list[str] = []
    for raw_line in output.splitlines():
        entry = raw_line.strip()
        if not entry:
            continue
        if len(entry) >= 2 and entry[0] == '"' and entry[-1] == '"':
            entry = entry[1:-1]
        if entry:
            keychains.append(entry)
    return keychains


def load_config(binary: str, env: Mapping[str, str] | None = None) -> SigningConfig:
    """Load and validate required environment variables and binary path."""
    source = os.environ if env is None else env
    missing = [name for name in REQUIRED_ENV_VARS if not source.get(name)]
    if missing:
        raise SigningError(
            "Missing required environment variable(s): " + ", ".join(missing)
        )

    binary_path = Path(binary)
    if not binary_path.is_file():
        raise SigningError(f"CLI binary not found: {binary_path}")

    runner_temp = Path(source["RUNNER_TEMP"])
    if not runner_temp.is_dir():
        raise SigningError(f"RUNNER_TEMP directory does not exist: {runner_temp}")

    return SigningConfig(
        binary_path=binary_path,
        runner_temp=runner_temp,
        apple_certificate=source["APPLE_CERTIFICATE"],
        apple_certificate_password=source["APPLE_CERTIFICATE_PASSWORD"],
        apple_signing_identity=source["APPLE_SIGNING_IDENTITY"],
        keychain_password=source["KEYCHAIN_PASSWORD"],
        apple_id=source["APPLE_ID"],
        apple_password=source["APPLE_PASSWORD"],
        apple_team_id=source["APPLE_TEAM_ID"],
    )


def decode_certificate(certificate_b64: str) -> bytes:
    """Decode a base64-encoded PKCS#12 certificate without leaking its value."""
    compact = "".join(certificate_b64.split())
    if not compact:
        raise SigningError("APPLE_CERTIFICATE is empty after stripping whitespace.")
    try:
        return base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SigningError(
            "Failed to base64-decode APPLE_CERTIFICATE (invalid base64 data)."
        ) from exc


def redact_command(
    cmd: Sequence[str],
    secret_values: Sequence[str] = (),
) -> list[str]:
    """Return a copy of `cmd` with secret arguments redacted."""
    secret_set = {value for value in secret_values if value}
    redacted: list[str] = []
    for arg in cmd:
        if arg in secret_set:
            redacted.append("[REDACTED]")
        else:
            masked = arg
            for secret in secret_set:
                if secret in masked:
                    masked = masked.replace(secret, "[REDACTED]")
            redacted.append(masked)
    return redacted


def _run_checked(
    cmd: Sequence[str],
    *,
    runner: Callable[..., subprocess.CompletedProcess[str]],
    secrets: Sequence[str],
    capture_stdout: bool = False,
    suppress_stdout: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Execute a command and raise a secret-safe `SigningError` on failure."""
    kwargs: dict[str, object] = {"check": False}
    if capture_stdout:
        kwargs["stdout"] = subprocess.PIPE
        kwargs["text"] = True
    elif suppress_stdout:
        kwargs["stdout"] = subprocess.DEVNULL

    try:
        result = runner(list(cmd), **kwargs)
    except OSError as exc:
        safe_cmd = " ".join(redact_command(cmd, secrets))
        raise SigningError(f"Failed to execute command ({safe_cmd}): {exc.strerror or exc}") from None

    if result.returncode != 0:
        safe_cmd = " ".join(redact_command(cmd, secrets))
        raise SigningError(
            f"Command exited with status {result.returncode}: {safe_cmd}"
        )
    return result


def sign_and_notarize_cli(
    config: SigningConfig,
    *,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
    log: Callable[[str], None] | None = None,
) -> None:
    """Sign and notarize the macOS CLI binary, always restoring keychain state."""
    run = subprocess.run if runner is None else runner
    emit = (lambda msg: print(msg, file=sys.stderr)) if log is None else log

    cert_bytes = decode_certificate(config.apple_certificate)
    keychain_path = config.runner_temp / "papr-cli.keychain-db"
    cert_path = config.runner_temp / "cert.p12"
    zip_path = config.runner_temp / "papr-cli.zip"
    keychain_str = str(keychain_path)
    cert_str = str(cert_path)
    zip_str = str(zip_path)
    binary_str = str(config.binary_path)
    secrets = config.secrets

    # Capture the user's current keychain search list before creating or
    # modifying anything so we can restore it verbatim on exit.
    list_result = _run_checked(
        ["security", "list-keychains", "-d", "user"],
        runner=run,
        secrets=secrets,
        capture_stdout=True,
    )
    original_keychains = parse_keychain_list(list_result.stdout or "")
    restore_keychains = [
        kc for kc in original_keychains if kc != keychain_str
    ] or [DEFAULT_FALLBACK_KEYCHAIN]
    search_keychains = [keychain_str, *restore_keychains]

    search_list_modified = False
    try:
        _run_checked(
            ["security", "create-keychain", "-p", config.keychain_password, keychain_str],
            runner=run,
            secrets=secrets,
        )
        _run_checked(
            ["security", "set-keychain-settings", "-lut", "21600", keychain_str],
            runner=run,
            secrets=secrets,
        )
        _run_checked(
            ["security", "unlock-keychain", "-p", config.keychain_password, keychain_str],
            runner=run,
            secrets=secrets,
        )

        cert_path.write_bytes(cert_bytes)
        try:
            os.chmod(cert_path, 0o600)
        except OSError:
            pass

        _run_checked(
            [
                "security",
                "import",
                cert_str,
                "-P",
                config.apple_certificate_password,
                "-A",
                "-t",
                "cert",
                "-f",
                "pkcs12",
                "-k",
                keychain_str,
            ],
            runner=run,
            secrets=secrets,
        )
        _run_checked(
            [
                "security",
                "set-key-partition-list",
                "-S",
                "apple-tool:,apple:,codesign:",
                "-s",
                "-k",
                config.keychain_password,
                keychain_str,
            ],
            runner=run,
            secrets=secrets,
            suppress_stdout=True,
        )
        _run_checked(
            ["security", "list-keychains", "-d", "user", "-s", *search_keychains],
            runner=run,
            secrets=secrets,
        )
        search_list_modified = True

        # Hardened runtime + secure timestamp, same posture as the app bundle.
        _run_checked(
            [
                "codesign",
                "--force",
                "--options",
                "runtime",
                "--timestamp",
                "--sign",
                config.apple_signing_identity,
                binary_str,
            ],
            runner=run,
            secrets=secrets,
        )
        _run_checked(
            ["codesign", "--verify", "--strict", "--verbose=2", binary_str],
            runner=run,
            secrets=secrets,
        )

        # Notarize. A bare executable cannot be stapled (stapling requires an
        # app/dmg/pkg container), so submit a zip of the binary; the ticket
        # binds to the code signature's cdhash and Gatekeeper checks it online.
        _run_checked(
            ["ditto", "-c", "-k", binary_str, zip_str],
            runner=run,
            secrets=secrets,
        )
        _run_checked(
            [
                "xcrun",
                "notarytool",
                "submit",
                zip_str,
                "--apple-id",
                config.apple_id,
                "--password",
                config.apple_password,
                "--team-id",
                config.apple_team_id,
                "--wait",
            ],
            runner=run,
            secrets=secrets,
        )
    finally:
        if search_list_modified:
            try:
                restore_res = run(
                    ["security", "list-keychains", "-d", "user", "-s", *restore_keychains],
                    check=False,
                )
                if restore_res.returncode != 0:
                    emit(
                        "Warning: failed to restore user keychain search list "
                        f"(exit {restore_res.returncode})."
                    )
            except OSError as exc:
                emit(
                    "Warning: failed to restore user keychain search list: "
                    f"{exc.strerror or exc}"
                )

        try:
            run(
                ["security", "delete-keychain", keychain_str],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
        except OSError:
            pass

        for artifact in (cert_path, zip_path):
            try:
                artifact.unlink(missing_ok=True)
            except OSError:
                pass


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Sign and notarize the macOS papr CLI binary."
    )
    parser.add_argument(
        "--binary",
        required=True,
        help="Path to the compiled macOS papr CLI binary.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        config = load_config(args.binary)
        sign_and_notarize_cli(config)
    except SigningError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
