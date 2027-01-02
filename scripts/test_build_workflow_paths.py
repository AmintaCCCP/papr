#!/usr/bin/env python3
"""Drift-prevention tests for `.github/workflows/build.yml` `on.push.paths-ignore`."""

from __future__ import annotations

from pathlib import Path
import re
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILD_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "build.yml"

# Workflows and scripts that desktop packaging in `build.yml` directly depends on
# (e.g. `select-macos-runner` invokes `scripts/select-macos-runner.py`, which
# dispatches `.github/workflows/macos-runner-probe.yml`). Changes to these files
# MUST continue to trigger `build.yml` on push.
DESKTOP_BUILD_DEPENDENCIES: frozenset[str] = frozenset(
    {
        ".github/workflows/build.yml",
        ".github/workflows/macos-runner-probe.yml",
        "scripts/select-macos-runner.py",
    }
)


def _strip_yaml_comment(line: str) -> str:
    """Strip an unquoted `#` comment from a YAML line."""
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if in_double:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                in_single = False
        else:
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch == "#" and (idx == 0 or line[idx - 1].isspace()):
                return line[:idx]
    return line


def _unquote_yaml_scalar(raw: str) -> str:
    value = raw.strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        return value[1:-1]
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def parse_push_paths_ignore(workflow_text: str) -> list[str]:
    """Extract `on.push.paths-ignore` string entries from a GitHub Actions workflow."""
    lines = workflow_text.splitlines()

    on_indent: int | None = None
    push_indent: int | None = None
    paths_ignore_indent: int | None = None
    patterns: list[str] = []

    for raw_line in lines:
        cleaned = _strip_yaml_comment(raw_line).rstrip()
        if not cleaned.strip():
            continue

        stripped = cleaned.lstrip(" ")
        indent = len(cleaned) - len(stripped)

        if paths_ignore_indent is not None:
            if indent <= paths_ignore_indent:
                break
            if not stripped.startswith("- "):
                raise ValueError(
                    f"Unexpected non-list line inside on.push.paths-ignore: {raw_line!r}"
                )
            patterns.append(_unquote_yaml_scalar(stripped[2:]))
            continue

        if push_indent is not None:
            if indent <= push_indent:
                push_indent = None
            elif stripped == "paths-ignore:":
                paths_ignore_indent = indent
                continue

        if on_indent is not None:
            if indent <= on_indent:
                on_indent = None
            elif stripped == "push:":
                push_indent = indent
                continue

        if on_indent is None and indent == 0 and stripped == "on:":
            on_indent = indent

    if paths_ignore_indent is None:
        raise ValueError("Could not find `on.push.paths-ignore` in workflow YAML")

    return patterns


def _glob_char_class(pattern: str, start: int) -> tuple[str, int] | None:
    """Parse a GitHub filter-pattern `[...]` character class at `start`."""
    end = pattern.find("]", start + 1)
    if end == -1:
        return None
    inner = pattern[start + 1 : end]
    if not inner:
        return None
    if inner[0] == "!":
        inner = "^" + inner[1:]
    # Escape backslashes and regex metacharacters that keep their literal
    # meaning inside a character class while preserving ranges and `^`.
    escaped = []
    for idx, ch in enumerate(inner):
        if ch in "\\]":
            escaped.append("\\" + ch)
        elif ch == "-" and (idx == 0 or idx == len(inner) - 1):
            escaped.append("\\-")
        else:
            escaped.append(ch)
    return "[" + "".join(escaped) + "]", end + 1


def github_glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Convert a GitHub Actions path filter glob into a compiled regex.

    Follows GitHub's documented filter pattern syntax, including `*`, `**`,
    `?` (zero or one of the preceding character), `+` (one or more of the
    preceding character), bracketed ranges, and backslash escapes.
    """
    atoms: list[str] = []
    idx = 0
    length = len(pattern)

    while idx < length:
        if pattern.startswith("/**/", idx):
            atoms.append("(?:/|/.+/)")
            idx += 4
        elif idx == 0 and pattern.startswith("**/", idx):
            atoms.append("(?:.*/)?")
            idx += 3
        elif pattern.startswith("/**", idx) and idx + 3 == length:
            atoms.append("/.*")
            idx += 3
        elif pattern.startswith("**", idx):
            atoms.append(".*")
            idx += 2
        elif pattern[idx] == "*":
            atoms.append("[^/]*")
            idx += 1
        elif pattern[idx] in "?+":
            quantifier = pattern[idx]
            idx += 1
            if atoms:
                atoms[-1] = f"(?:{atoms[-1]}){quantifier}"
            else:
                atoms.append(re.escape(quantifier))
        elif pattern[idx] == "[":
            parsed = _glob_char_class(pattern, idx)
            if parsed is None:
                atoms.append(re.escape(pattern[idx]))
                idx += 1
            else:
                atom, idx = parsed
                atoms.append(atom)
        elif pattern[idx] == "\\" and idx + 1 < length:
            atoms.append(re.escape(pattern[idx + 1]))
            idx += 2
        else:
            atoms.append(re.escape(pattern[idx]))
            idx += 1

    return re.compile("^" + "".join(atoms) + "$")


def is_ignored_path(rel_path: str, patterns: list[str]) -> bool:
    """Evaluate GitHub Actions `paths-ignore` patterns in order for a POSIX path."""
    ignored = False
    for pattern in patterns:
        if pattern.startswith("!"):
            if github_glob_to_regex(pattern[1:]).match(rel_path):
                ignored = False
        else:
            if github_glob_to_regex(pattern).match(rel_path):
                ignored = True
    return ignored


def iter_tracked_workflow_and_script_files(repo_root: Path) -> list[str]:
    """Collect non-Markdown `.github/**` governance/workflow files and `scripts/**` paths."""
    found: list[str] = []

    github_dir = repo_root / ".github"
    if github_dir.is_dir():
        for path in sorted(github_dir.rglob("*")):
            if not path.is_file():
                continue
            if path.suffix.lower() == ".md":
                continue
            if (
                "__pycache__" in path.parts
                or path.suffix in {".pyc", ".pyo", ".tmp", ".swp"}
                or path.name == ".DS_Store"
                or path.name.endswith("~")
            ):
                continue
            found.append(path.relative_to(repo_root).as_posix())

    scripts_dir = repo_root / "scripts"
    if scripts_dir.is_dir():
        for path in sorted(scripts_dir.rglob("*")):
            if not path.is_file():
                continue
            if (
                "__pycache__" in path.parts
                or path.suffix in {".pyc", ".pyo", ".tmp", ".swp"}
                or path.name == ".DS_Store"
                or path.name.endswith("~")
            ):
                continue
            found.append(path.relative_to(repo_root).as_posix())

    return found


class TestBuildWorkflowPathsIgnore(unittest.TestCase):
    def setUp(self) -> None:
        self.patterns = parse_push_paths_ignore(
            BUILD_WORKFLOW_PATH.read_text(encoding="utf-8")
        )

    def test_paths_ignore_is_non_empty(self) -> None:
        self.assertTrue(
            self.patterns,
            "Expected `.github/workflows/build.yml` to define non-empty `on.push.paths-ignore`.",
        )

    def test_desktop_build_dependencies_are_not_ignored(self) -> None:
        for rel_path in sorted(DESKTOP_BUILD_DEPENDENCIES):
            with self.subTest(path=rel_path):
                self.assertTrue(
                    (REPO_ROOT / rel_path).is_file(),
                    f"Desktop build dependency `{rel_path}` does not exist; update DESKTOP_BUILD_DEPENDENCIES.",
                )
                self.assertFalse(
                    is_ignored_path(rel_path, self.patterns),
                    f"Desktop build dependency `{rel_path}` must NOT match `on.push.paths-ignore` in build.yml.",
                )

    def test_known_non_desktop_files_and_self_are_ignored(self) -> None:
        expected_ignored = [
            ".github/dependabot.yml",
            ".github/rulesets/main-protection.json",
            ".github/workflows/build-neutts-sidecar.yml",
            "scripts/upload-release-assets.py",
            "scripts/test_upload_release_assets.py",
            "scripts/test_finalize_updater.py",
            "scripts/test_build_workflow_paths.py",
        ]
        for rel_path in expected_ignored:
            with self.subTest(path=rel_path):
                self.assertTrue(
                    is_ignored_path(rel_path, self.patterns),
                    f"Expected `{rel_path}` to match `on.push.paths-ignore` in build.yml.",
                )

    def test_all_other_workflows_and_scripts_are_covered_by_paths_ignore(self) -> None:
        uncovered: list[str] = []
        for rel_path in iter_tracked_workflow_and_script_files(REPO_ROOT):
            if rel_path in DESKTOP_BUILD_DEPENDENCIES:
                continue
            if not is_ignored_path(rel_path, self.patterns):
                uncovered.append(rel_path)

        if uncovered:
            formatted = "\n".join(f"  - {path}" for path in uncovered)
            self.fail(
                "The following `.github/` governance/workflow or `scripts/` file(s) are not "
                "covered by `on.push.paths-ignore` in `.github/workflows/build.yml`:\n"
                f"{formatted}\n"
                "Add each non-desktop file to `on.push.paths-ignore` in `.github/workflows/build.yml`, "
                "or add it to `DESKTOP_BUILD_DEPENDENCIES` in `scripts/test_build_workflow_paths.py` "
                "if desktop packaging genuinely depends on it."
            )


class TestBuildWorkflowPathsHelpers(unittest.TestCase):
    def test_parse_push_paths_ignore_handles_quotes_and_comments(self) -> None:
        sample = """
name: Build
on:
  push:
    branches: ["**"]
    paths-ignore:
      # docs and workflows
      - "**.md"
      - '.github/workflows/ci.yml'
      - scripts/test_*.py # unit tests
  workflow_dispatch:
"""
        self.assertEqual(
            parse_push_paths_ignore(sample),
            ["**.md", ".github/workflows/ci.yml", "scripts/test_*.py"],
        )

    def test_parse_push_paths_ignore_raises_when_missing(self) -> None:
        with self.assertRaises(ValueError):
            parse_push_paths_ignore("name: Build\non:\n  push:\n    branches: [main]\n")

    def test_glob_matching_semantics(self) -> None:
        self.assertTrue(
            is_ignored_path("scripts/test_foo.py", ["scripts/test_*.py"])
        )
        self.assertFalse(
            is_ignored_path("scripts/sub/test_foo.py", ["scripts/test_*.py"])
        )
        self.assertTrue(is_ignored_path("README.md", ["**.md"]))
        self.assertTrue(is_ignored_path("docs/guide/intro.md", ["**.md"]))
        self.assertTrue(is_ignored_path("docs/a/b.txt", ["docs/**"]))
        self.assertFalse(is_ignored_path("docs2/a.txt", ["docs/**"]))
        self.assertFalse(
            is_ignored_path(
                "scripts/select-macos-runner.py",
                ["scripts/*.py", "!scripts/select-macos-runner.py"],
            )
        )
        # GitHub's `?`/`+` apply to the preceding character, unlike fnmatch.
        self.assertTrue(is_ignored_path("v", ["v1?"]))
        self.assertTrue(is_ignored_path("v1", ["v1?"]))
        self.assertFalse(is_ignored_path("v12", ["v1?"]))
        self.assertFalse(is_ignored_path("v", ["v1+"]))
        self.assertTrue(is_ignored_path("v11", ["v1+"]))
        self.assertTrue(is_ignored_path("scripts/a.py", ["scripts/[ab].py"]))
        self.assertTrue(is_ignored_path("scripts/v1.py", ["scripts/v1\\.py"]))

    def test_iter_tracked_files_scans_github_governance_and_skips_md_and_temp(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in [
                ".github/dependabot.yml",
                ".github/rulesets/main-protection.json",
                ".github/rulesets/README.md",
                ".github/workflows/ci.yml",
                ".github/.DS_Store",
                ".github/rulesets/scratch.tmp",
                "scripts/helper.py",
                "scripts/__pycache__/helper.cpython-312.pyc",
            ]:
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("", encoding="utf-8")

            self.assertEqual(
                iter_tracked_workflow_and_script_files(root),
                [
                    ".github/dependabot.yml",
                    ".github/rulesets/main-protection.json",
                    ".github/workflows/ci.yml",
                    "scripts/helper.py",
                ],
            )


if __name__ == "__main__":
    unittest.main()
