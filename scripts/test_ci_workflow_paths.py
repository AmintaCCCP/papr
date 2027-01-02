#!/usr/bin/env python3
"""Path-routing and cross-layer contract test coverage checks for `.github/workflows/ci.yml`."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile
import textwrap
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"

# Matches references to `crates/` or `src-tauri/` outside `src-tauri/mobile-web/`
# (which already triggers full `frontend=true` in `.github/workflows/ci.yml`).
CROSS_LAYER_REF_RE = re.compile(r"(?:crates/|src-tauri/(?!mobile-web(?:/|\b)))")
VITEST_FILE_RE = re.compile(r"\.(?:test|spec)\.[jt]sx?$")


def extract_filter_script(workflow_text: str) -> str:
    """Extract the shell script body of the `id: filter` step from `ci.yml`."""
    lines = workflow_text.splitlines()
    in_filter_step = False
    run_indent: int | None = None
    script_lines: list[str] = []

    for line in lines:
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)

        if not in_filter_step:
            if stripped == "id: filter":
                in_filter_step = True
            continue

        if run_indent is None:
            if stripped == "run: |":
                run_indent = indent
            elif stripped.startswith("- ") and indent <= 6:
                break
            continue

        if line.strip() == "":
            script_lines.append("")
            continue

        if indent <= run_indent:
            break

        script_lines.append(line[run_indent + 2 :])

    if not script_lines:
        raise ValueError(
            "Could not extract `id: filter` `run: |` script from `.github/workflows/ci.yml`."
        )

    return "\n".join(script_lines) + "\n"


def extract_contract_test_files(workflow_text: str) -> list[str]:
    """Extract Vitest file arguments from the targeted cross-layer contract test step."""
    lines = workflow_text.splitlines()
    in_step = False
    command: str | None = None

    for line in lines:
        stripped = line.strip()
        if not in_step:
            if stripped == "- name: Run cross-layer contract tests (vitest)":
                in_step = True
            continue

        if stripped.startswith("- name:"):
            break
        if stripped.startswith("run:"):
            command = stripped.removeprefix("run:").strip()
            break

    if not command:
        raise ValueError(
            "Could not find `Run cross-layer contract tests (vitest)` step command in `.github/workflows/ci.yml`."
        )

    tokens = shlex.split(command)
    prefix = ["pnpm", "exec", "vitest", "run"]
    if tokens[: len(prefix)] != prefix:
        raise ValueError(
            f"Unexpected cross-layer contract test command in `ci.yml`: {command!r}"
        )

    files = [tok for tok in tokens[len(prefix) :] if not tok.startswith("-")]
    if not files:
        raise ValueError(
            "Targeted cross-layer contract test command in `ci.yml` lists no test files."
        )
    return files


def discover_cross_layer_vitest_files(repo_root: Path) -> list[str]:
    """Find Vitest files under `src/` that reference `crates/` or non-mobile `src-tauri/`."""
    src_dir = repo_root / "src"
    if not src_dir.is_dir():
        return []

    matched: list[str] = []
    for path in sorted(src_dir.rglob("*")):
        if not path.is_file() or not VITEST_FILE_RE.search(path.name):
            continue
        content = path.read_text(encoding="utf-8")
        if CROSS_LAYER_REF_RE.search(content):
            matched.append(path.relative_to(repo_root).as_posix())
    return matched


def find_uncovered_cross_layer_tests(
    discovered: list[str], configured: list[str]
) -> list[str]:
    """Return cross-layer Vitest files not present in the configured CI command."""
    configured_set = set(configured)
    return [path for path in discovered if path not in configured_set]


def run_ci_filter_script(
    script_body: str,
    *,
    event_name: str = "pull_request",
    before_sha: str = "",
    changed_files: list[str] | None = None,
    has_head_parent: bool = True,
    before_sha_reachable: bool = True,
) -> dict[str, str]:
    """Execute the extracted `ci.yml` filter bash script against a mocked `git` shim."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir()

        git_shim = bin_dir / "git"
        git_shim.write_text(
            textwrap.dedent(
                """\
                #!/usr/bin/env bash
                set -euo pipefail
                # Skip leading `-c key=val` options used by `git -c core.quotepath=false ...`
                while [ "${1:-}" = "-c" ]; do
                  shift 2
                done
                cmd="${1:-}"
                case "$cmd" in
                  rev-parse)
                    if [ "${MOCK_HAS_HEAD_PARENT:-1}" = "1" ]; then
                      echo "deadbeef"
                      exit 0
                    fi
                    exit 1
                    ;;
                  cat-file)
                    if [ "${MOCK_BEFORE_SHA_REACHABLE:-1}" = "1" ]; then
                      exit 0
                    fi
                    exit 1
                    ;;
                  fetch)
                    exit 0
                    ;;
                  diff)
                    printf '%s' "${MOCK_CHANGED_FILES:-}"
                    exit 0
                    ;;
                  *)
                    echo "Unexpected git command in test shim: $*" >&2
                    exit 2
                    ;;
                esac
                """
            ),
            encoding="utf-8",
        )
        git_shim.chmod(git_shim.stat().st_mode | stat.S_IXUSR)

        github_output = tmp_path / "github_output.txt"
        github_output.write_text("", encoding="utf-8")

        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["GITHUB_OUTPUT"] = str(github_output)
        env["EVENT_NAME"] = event_name
        env["BEFORE_SHA"] = before_sha
        env["MOCK_HAS_HEAD_PARENT"] = "1" if has_head_parent else "0"
        env["MOCK_BEFORE_SHA_REACHABLE"] = "1" if before_sha_reachable else "0"
        env["MOCK_CHANGED_FILES"] = (
            "\n".join(changed_files) + "\n" if changed_files else ""
        )

        result = subprocess.run(
            ["bash", "-c", script_body],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            raise AssertionError(
                f"Filter script exited with {result.returncode}.\n"
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
            )

        outputs: dict[str, str] = {}
        for line in github_output.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                outputs[key] = value
        return outputs


class TestCiWorkflowPathRouting(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.filter_script = extract_filter_script(cls.workflow_text)

    def test_rust_and_tauri_contract_paths_enable_rust_and_contract_tests(
        self,
    ) -> None:
        for rel_path in [
            "crates/papr-core/src/error.rs",
            "src-tauri/src/lib.rs",
            "src-tauri/tauri.conf.json",
        ]:
            with self.subTest(path=rel_path):
                outputs = run_ci_filter_script(
                    self.filter_script, changed_files=[rel_path]
                )
                self.assertEqual(
                    outputs,
                    {
                        "frontend": "false",
                        "rust": "true",
                        "workflows": "false",
                        "contract_tests": "true",
                    },
                )

    def test_mobile_web_still_enables_frontend_and_rust(self) -> None:
        outputs = run_ci_filter_script(
            self.filter_script, changed_files=["src-tauri/mobile-web/index.html"]
        )
        self.assertEqual(
            outputs,
            {
                "frontend": "true",
                "rust": "true",
                "workflows": "false",
                "contract_tests": "false",
            },
        )

    def test_cargo_lock_and_cli_paths_enable_rust_only(self) -> None:
        for rel_path in ["Cargo.lock", "crates/papr-cli/src/main.rs"]:
            with self.subTest(path=rel_path):
                outputs = run_ci_filter_script(
                    self.filter_script, changed_files=[rel_path]
                )
                self.assertEqual(
                    outputs,
                    {
                        "frontend": "false",
                        "rust": "true",
                        "workflows": "false",
                        "contract_tests": "false",
                    },
                )

    def test_governance_files_route_to_workflows_only(self) -> None:
        for rel_path in [
            ".github/rulesets/main-protection.json",
            ".github/dependabot.yml",
        ]:
            with self.subTest(path=rel_path):
                outputs = run_ci_filter_script(
                    self.filter_script, changed_files=[rel_path]
                )
                self.assertEqual(
                    outputs,
                    {
                        "frontend": "false",
                        "rust": "false",
                        "workflows": "true",
                        "contract_tests": "false",
                    },
                )

    def test_gitignore_is_ignored(self) -> None:
        outputs = run_ci_filter_script(
            self.filter_script, changed_files=[".gitignore"]
        )
        self.assertEqual(
            outputs,
            {
                "frontend": "false",
                "rust": "false",
                "workflows": "false",
                "contract_tests": "false",
            },
        )

    def test_ci_workflow_self_change_enables_all_outputs(self) -> None:
        outputs = run_ci_filter_script(
            self.filter_script, changed_files=[".github/workflows/ci.yml"]
        )
        self.assertEqual(
            outputs,
            {
                "frontend": "true",
                "rust": "true",
                "workflows": "true",
                "contract_tests": "true",
            },
        )

    def test_unknown_path_falls_back_to_frontend_and_rust(self) -> None:
        outputs = run_ci_filter_script(
            self.filter_script, changed_files=["unexpected-root-config.toml"]
        )
        self.assertEqual(
            outputs,
            {
                "frontend": "true",
                "rust": "true",
                "workflows": "false",
                "contract_tests": "false",
            },
        )

    def test_fail_open_enables_all_outputs(self) -> None:
        expected_all = {
            "frontend": "true",
            "rust": "true",
            "workflows": "true",
            "contract_tests": "true",
        }
        cases = [
            (
                "missing_pr_merge_base",
                {"event_name": "pull_request", "has_head_parent": False},
            ),
            (
                "empty_push_before_sha",
                {"event_name": "push", "before_sha": ""},
            ),
            (
                "zero_push_before_sha",
                {
                    "event_name": "push",
                    "before_sha": "0000000000000000000000000000000000000000",
                },
            ),
            (
                "unreachable_push_before_sha",
                {
                    "event_name": "push",
                    "before_sha": "1234567890abcdef1234567890abcdef12345678",
                    "before_sha_reachable": False,
                },
            ),
            (
                "unknown_event",
                {"event_name": "workflow_dispatch"},
            ),
        ]
        for label, kwargs in cases:
            with self.subTest(case=label):
                self.assertEqual(
                    run_ci_filter_script(self.filter_script, **kwargs),
                    expected_all,
                )


class TestCiWorkflowContractCoverage(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")

    def test_workflow_declares_contract_tests_wiring_and_stable_gate(self) -> None:
        self.assertIn(
            "contract_tests: ${{ steps.filter.outputs.contract_tests }}",
            self.workflow_text,
        )
        self.assertIn(
            "if: needs.changes.outputs.frontend == 'true' || needs.changes.outputs.workflows == 'true' || needs.changes.outputs.contract_tests == 'true'",
            self.workflow_text,
        )
        self.assertIn(
            "if: needs.changes.outputs.frontend != 'true' && needs.changes.outputs.contract_tests == 'true'",
            self.workflow_text,
        )
        self.assertIn(
            "needs: [changes, frontend, rust, rust-windows]",
            self.workflow_text,
        )

    def test_all_cross_layer_vitest_files_are_covered_by_ci_contract_step(
        self,
    ) -> None:
        configured = extract_contract_test_files(self.workflow_text)
        for rel_path in configured:
            with self.subTest(configured_path=rel_path):
                self.assertTrue(
                    (REPO_ROOT / rel_path).is_file(),
                    f"Configured contract test `{rel_path}` in `.github/workflows/ci.yml` does not exist.",
                )

        discovered = discover_cross_layer_vitest_files(REPO_ROOT)
        self.assertTrue(
            discovered,
            "Expected to discover at least one cross-layer Vitest file under `src/`.",
        )

        uncovered = find_uncovered_cross_layer_tests(discovered, configured)
        if uncovered:
            formatted = "\n".join(f"  - {path}" for path in uncovered)
            self.fail(
                "The following cross-layer Vitest file(s) reference `crates/` or `src-tauri/` "
                "but are missing from the targeted contract test step in `.github/workflows/ci.yml`:\n"
                f"{formatted}\n"
                "Add them to `Run cross-layer contract tests (vitest)` in `.github/workflows/ci.yml`."
            )

    def test_coverage_helper_detects_missing_cross_layer_file(self) -> None:
        discovered = [
            "src/lib/i18nSync.test.ts",
            "src/lib/tauriCsp.test.ts",
            "src/lib/windowChrome.test.ts",
            "src/themes.test.ts",
        ]
        configured_missing_one = discovered[:-1]
        self.assertEqual(
            find_uncovered_cross_layer_tests(discovered, configured_missing_one),
            ["src/themes.test.ts"],
        )


if __name__ == "__main__":
    unittest.main()
