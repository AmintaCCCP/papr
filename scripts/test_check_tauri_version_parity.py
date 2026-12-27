#!/usr/bin/env python3
"""Unit tests for scripts/check-tauri-version-parity.py."""

from __future__ import annotations

import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "check-tauri-version-parity.py"
SPEC = importlib.util.spec_from_file_location("check_tauri_version_parity", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
checker = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = checker
SPEC.loader.exec_module(checker)

REPO_ROOT = Path(__file__).resolve().parent.parent


def make_cargo_lock(packages: list[tuple[str, str]]) -> str:
    blocks = ['version = 4\n']
    for name, version in packages:
        blocks.append(f'[[package]]\nname = "{name}"\nversion = "{version}"\n')
    return "\n".join(blocks)


def make_pnpm_lock(
    dependencies: dict[str, str],
    dev_dependencies: dict[str, str] | None = None,
    *,
    optional_dependencies: dict[str, str] | None = None,
    extra_importers: str = "",
) -> str:
    lines = [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .:",
    ]
    if dependencies:
        lines.append("    dependencies:")
        for name, version in dependencies.items():
            lines.append(f"      '{name}':")
            lines.append(f"        specifier: ^{version.split('(', 1)[0]}")
            lines.append(f"        version: {version}")
    if dev_dependencies:
        lines.append("    devDependencies:")
        for name, version in dev_dependencies.items():
            lines.append(f"      '{name}':")
            lines.append(f"        specifier: ^{version.split('(', 1)[0]}")
            lines.append(f"        version: {version}")
    if optional_dependencies:
        lines.append("    optionalDependencies:")
        for name, version in optional_dependencies.items():
            lines.append(f"      '{name}':")
            lines.append(f"        specifier: ^{version.split('(', 1)[0]}")
            lines.append(f"        version: {version}")
    if extra_importers:
        lines.append(extra_importers.rstrip("\n"))
    lines.extend(
        [
            "",
            "packages:",
            "  '@tauri-apps/api@2.12.0':",
            "    resolution: {integrity: sha512-dummy}",
            "",
        ]
    )
    return "\n".join(lines)


class TestCheckTauriVersionParity(unittest.TestCase):
    def run_cli(self, cargo_content: str | None, pnpm_content: str | None) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cargo_path = tmp / "Cargo.lock"
            pnpm_path = tmp / "pnpm-lock.yaml"
            if cargo_content is not None:
                cargo_path.write_text(cargo_content, encoding="utf-8")
            if pnpm_content is not None:
                pnpm_path.write_text(pnpm_content, encoding="utf-8")

            stdout = io.StringIO()
            stderr = io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = checker.main(
                    ["--cargo-lock", str(cargo_path), "--pnpm-lock", str(pnpm_path)]
                )
            return code, stdout.getvalue(), stderr.getvalue()

    def test_repo_lockfiles_pass_parity_check(self) -> None:
        cargo_path = REPO_ROOT / "Cargo.lock"
        pnpm_path = REPO_ROOT / "pnpm-lock.yaml"
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = checker.main(
                ["--cargo-lock", str(cargo_path), "--pnpm-lock", str(pnpm_path)]
            )
        self.assertEqual(code, 0, msg=stderr.getvalue())
        self.assertRegex(
            stdout.getvalue(), r"Verified \d+ Tauri Rust/JS package pair\(s\)"
        )

    def test_all_aligned_with_patch_difference_and_rust_only_plugins_passes(self) -> None:
        cargo = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri-plugin-autostart", "2.7.0"),
                ("tauri-plugin-opener", "2.7.3"),
                ("tauri-plugin-process", "2.4.0"),
                ("tauri-plugin-updater", "2.14.1"),
                # Pure Rust plugins without JS bindings must not cause false positives
                ("tauri-plugin-os", "2.4.0"),
                ("tauri-plugin-window-state", "2.5.1"),
            ]
        )
        pnpm = make_pnpm_lock(
            dependencies={
                "@tauri-apps/api": "2.13.0",
                "@tauri-apps/plugin-autostart": "2.7.2",
                "@tauri-apps/plugin-opener": "2.7.0",
                "@tauri-apps/plugin-process": "2.4.1",
                "@tauri-apps/plugin-updater": "2.14.0",
            },
            dev_dependencies={
                "@tauri-apps/cli": "2.13.1",
            },
        )
        code, stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 0, msg=stderr)
        self.assertIn("Verified 6 Tauri Rust/JS package pair(s)", stdout)
        self.assertEqual(stderr, "")

    def test_regression_pr280_dcd4aa6_four_major_minor_mismatches(self) -> None:
        """Reproduce the exact 4 mismatches from PR #280 commit dcd4aa6."""
        cargo = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri-plugin-autostart", "2.7.0"),
                ("tauri-plugin-opener", "2.7.3"),
                ("tauri-plugin-process", "2.4.0"),
                ("tauri-plugin-updater", "2.14.1"),
            ]
        )
        pnpm = make_pnpm_lock(
            dependencies={
                "@tauri-apps/api": "2.12.5",
                "@tauri-apps/plugin-autostart": "2.5.1",
                "@tauri-apps/plugin-opener": "2.5.4",
                "@tauri-apps/plugin-process": "2.3.1",
                "@tauri-apps/plugin-updater": "2.14.1",
            },
            dev_dependencies={
                "@tauri-apps/cli": "2.13.1",
            },
        )
        code, _stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("tauri (2.13.1) <-> @tauri-apps/api (2.12.5)", stderr)
        self.assertIn(
            "tauri-plugin-autostart (2.7.0) <-> @tauri-apps/plugin-autostart (2.5.1)",
            stderr,
        )
        self.assertIn(
            "tauri-plugin-opener (2.7.3) <-> @tauri-apps/plugin-opener (2.5.4)",
            stderr,
        )
        self.assertIn(
            "tauri-plugin-process (2.4.0) <-> @tauri-apps/plugin-process (2.3.1)",
            stderr,
        )
        self.assertNotIn("tauri-plugin-updater", stderr)

    def test_cli_major_minor_mismatch_fails(self) -> None:
        cargo = make_cargo_lock([("tauri", "2.13.1")])
        pnpm = make_pnpm_lock(
            dependencies={"@tauri-apps/api": "2.13.0"},
            dev_dependencies={"@tauri-apps/cli": "2.12.0"},
        )
        code, _stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("tauri (2.13.1) <-> @tauri-apps/cli (2.12.0)", stderr)

    def test_dynamically_discovers_new_plugin_pair(self) -> None:
        cargo = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri-plugin-dialog", "2.9.0"),
            ]
        )
        pnpm = make_pnpm_lock(
            dependencies={
                "@tauri-apps/api": "2.13.0",
                "@tauri-apps/plugin-dialog": "2.8.0",
            },
            dev_dependencies={"@tauri-apps/cli": "2.13.1"},
        )
        code, _stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 1)
        self.assertIn(
            "tauri-plugin-dialog (2.9.0) <-> @tauri-apps/plugin-dialog (2.8.0)", stderr
        )

    def test_strips_pnpm_peer_dependency_suffix_and_quotes(self) -> None:
        cargo = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri-plugin-dialog", "2.9.0"),
            ]
        )
        pnpm = make_pnpm_lock(
            dependencies={
                "@tauri-apps/api": "'2.13.0(react@19.2.6)'",
                "@tauri-apps/plugin-dialog": "2.9.1(@tauri-apps/api@2.13.0)(react@19.2.6)",
            },
            dev_dependencies={
                "@tauri-apps/cli": '"2.13.1(typescript@5.8.3)"',
            },
            extra_importers=(
                "  packages/other:\n"
                "    dependencies:\n"
                "      '@tauri-apps/api':\n"
                "        specifier: ^1.0.0\n"
                "        version: 1.0.0\n"
            ),
        )
        code, stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 0, msg=stderr)
        self.assertIn("Verified 3 Tauri Rust/JS package pair(s)", stdout)

    def test_optional_dependencies_checked_and_all_rust_versions_must_match(self) -> None:
        cargo = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri-plugin-dialog", "2.9.0"),
            ]
        )
        pnpm = make_pnpm_lock(
            dependencies={"@tauri-apps/api": "2.13.0"},
            dev_dependencies={"@tauri-apps/cli": "2.13.1"},
            optional_dependencies={"@tauri-apps/plugin-dialog": "2.9.1"},
        )
        code, stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 0, msg=stderr)
        self.assertIn("Verified 3 Tauri Rust/JS package pair(s)", stdout)

        cargo_multi = make_cargo_lock(
            [
                ("tauri", "2.13.1"),
                ("tauri", "2.12.0"),
                ("tauri-plugin-dialog", "2.9.0"),
            ]
        )
        code, _stdout, stderr = self.run_cli(cargo_multi, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("tauri (2.12.0) <-> @tauri-apps/api (2.13.0)", stderr)

    def test_missing_rust_counterpart_for_js_plugin_fails(self) -> None:
        cargo = make_cargo_lock([("tauri", "2.13.1")])
        pnpm = make_pnpm_lock(
            dependencies={
                "@tauri-apps/api": "2.13.0",
                "@tauri-apps/plugin-fs": "2.8.0",
            },
            dev_dependencies={"@tauri-apps/cli": "2.13.1"},
        )
        code, _stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("tauri-plugin-fs (<missing>) <-> @tauri-apps/plugin-fs (2.8.0)", stderr)

    def test_missing_core_package_in_pnpm_lock_fails(self) -> None:
        cargo = make_cargo_lock([("tauri", "2.13.1")])
        pnpm = make_pnpm_lock(
            dependencies={"@tauri-apps/api": "2.13.0"},
            dev_dependencies={},
        )
        code, _stdout, stderr = self.run_cli(cargo, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("tauri (2.13.1) <-> @tauri-apps/cli (<missing>)", stderr)

    def test_missing_lockfiles_return_nonzero_with_error(self) -> None:
        pnpm = make_pnpm_lock(
            dependencies={"@tauri-apps/api": "2.13.0"},
            dev_dependencies={"@tauri-apps/cli": "2.13.1"},
        )
        code, _stdout, stderr = self.run_cli(None, pnpm)
        self.assertEqual(code, 1)
        self.assertIn("Cargo.lock", stderr)

        cargo = make_cargo_lock([("tauri", "2.13.1")])
        code, _stdout, stderr = self.run_cli(cargo, None)
        self.assertEqual(code, 1)
        self.assertIn("pnpm-lock.yaml", stderr)


if __name__ == "__main__":
    unittest.main()
