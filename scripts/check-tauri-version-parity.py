#!/usr/bin/env python3
"""Verify Tauri Rust (Cargo.lock) and JS (pnpm-lock.yaml) major.minor version parity."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import sys
import tomllib

CORE_PAIRS: tuple[tuple[str, str], ...] = (
    ("tauri", "@tauri-apps/api"),
    ("tauri", "@tauri-apps/cli"),
)
JS_PLUGIN_PREFIX = "@tauri-apps/plugin-"
RUST_PLUGIN_PREFIX = "tauri-plugin-"
DEPENDENCY_SECTIONS = frozenset(
    {"dependencies", "devDependencies", "optionalDependencies"}
)
SEMVER_MAJOR_MINOR_RE = re.compile(r"^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$")


@dataclass(frozen=True)
class ParityViolation:
    rust_pkg: str
    js_pkg: str
    rust_version: str
    js_version: str
    reason: str


def strip_yaml_quotes(value: str) -> str:
    """Strip matching single or double quotes from a YAML scalar."""
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def split_yaml_mapping_line(stripped: str) -> tuple[str, str] | None:
    """Parse a single YAML `key: value` line, respecting quoted keys."""
    if not stripped or stripped.startswith("#") or stripped.startswith("- "):
        return None

    if stripped[0] in ("'", '"'):
        quote = stripped[0]
        end_quote = stripped.find(quote, 1)
        if end_quote == -1:
            return None
        rest = stripped[end_quote + 1 :].lstrip()
        if not rest.startswith(":"):
            return None
        key = stripped[1:end_quote]
        value = rest[1:].strip()
        return key, value

    colon = stripped.find(":")
    if colon == -1:
        return None
    key = stripped[:colon].strip()
    value = stripped[colon + 1 :].strip()
    return key, value


def normalize_pnpm_version(raw_version: str) -> str:
    """Strip YAML quotes and pnpm peer-dependency suffixes like `(react@19.2.6)`.

    Non-registry specifiers (`link:`, `workspace:`, `file:`) are left untouched
    so `check_parity` reports them as unparseable; Tauri packages must resolve
    to published versions.
    """
    unquoted = strip_yaml_quotes(raw_version)
    if "(" in unquoted:
        unquoted = unquoted.split("(", 1)[0]
    return unquoted.strip()


def parse_major_minor(version: str) -> tuple[int, int] | None:
    """Extract `(major, minor)` from a semantic version string."""
    match = SEMVER_MAJOR_MINOR_RE.match(version.strip())
    if match is None:
        return None
    return int(match.group(1)), int(match.group(2))


def parse_cargo_lock(path: Path) -> dict[str, list[str]]:
    """Read Cargo.lock and return `{crate_name: [sorted unique versions]}`."""
    with path.open("rb") as fh:
        data = tomllib.load(fh)

    packages = data.get("package")
    if not isinstance(packages, list):
        raise ValueError(f"{path}: expected [[package]] array in Cargo.lock")

    versions_by_name: dict[str, set[str]] = {}
    for entry in packages:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        version = entry.get("version")
        if isinstance(name, str) and isinstance(version, str):
            versions_by_name.setdefault(name, set()).add(version)

    return {name: sorted(versions) for name, versions in versions_by_name.items()}


def parse_pnpm_lock_root_deps(path: Path) -> dict[str, str]:
    """Extract locked versions from `importers['.']` dependencies in pnpm-lock.yaml."""
    lines = path.read_text(encoding="utf-8").splitlines()

    importers_indent: int | None = None
    root_indent: int | None = None
    section_indent: int | None = None
    pkg_indent: int | None = None
    current_pkg: str | None = None
    found_root_importer = False

    deps: dict[str, str] = {}

    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue

        indent = len(line) - len(line.lstrip(" "))

        if importers_indent is None:
            parsed = split_yaml_mapping_line(stripped)
            if parsed is not None and parsed[0] == "importers" and parsed[1] == "":
                importers_indent = indent
            continue

        if indent <= importers_indent:
            break

        if root_indent is not None and indent <= root_indent:
            # Left `importers['.']` for another importer.
            break

        if section_indent is not None and indent <= section_indent:
            section_indent = None
            pkg_indent = None
            current_pkg = None

        if pkg_indent is not None and indent <= pkg_indent:
            current_pkg = None

        parsed = split_yaml_mapping_line(stripped)
        if parsed is None:
            continue
        key, value = parsed

        if root_indent is None:
            if key == "." and value == "":
                root_indent = indent
                found_root_importer = True
            continue

        if section_indent is None:
            if key in DEPENDENCY_SECTIONS and value == "":
                section_indent = indent
            continue

        if pkg_indent is None or indent == pkg_indent:
            pkg_indent = indent
            current_pkg = key
            continue

        if current_pkg is not None and key == "version" and value:
            deps[current_pkg] = normalize_pnpm_version(value)

    if not found_root_importer:
        raise ValueError(f"{path}: could not find `importers['.']` in pnpm-lock.yaml")

    return deps


def check_parity(
    cargo_versions: dict[str, list[str]],
    pnpm_versions: dict[str, str],
) -> tuple[list[tuple[str, str]], list[ParityViolation]]:
    """Compare Tauri Rust and JS package major.minor versions."""
    pairs: list[tuple[str, str]] = list(CORE_PAIRS)

    for js_pkg in sorted(pnpm_versions):
        if js_pkg.startswith(JS_PLUGIN_PREFIX):
            plugin_suffix = js_pkg[len(JS_PLUGIN_PREFIX) :]
            if plugin_suffix:
                pairs.append((f"{RUST_PLUGIN_PREFIX}{plugin_suffix}", js_pkg))

    violations: list[ParityViolation] = []

    for rust_pkg, js_pkg in pairs:
        rust_vers = cargo_versions.get(rust_pkg, [])
        js_ver = pnpm_versions.get(js_pkg)

        if not rust_vers and js_ver is None:
            violations.append(
                ParityViolation(
                    rust_pkg=rust_pkg,
                    js_pkg=js_pkg,
                    rust_version="<missing>",
                    js_version="<missing>",
                    reason="missing from both Cargo.lock and pnpm-lock.yaml",
                )
            )
            continue

        if not rust_vers:
            violations.append(
                ParityViolation(
                    rust_pkg=rust_pkg,
                    js_pkg=js_pkg,
                    rust_version="<missing>",
                    js_version=js_ver or "<missing>",
                    reason="missing from Cargo.lock",
                )
            )
            continue

        if js_ver is None:
            violations.append(
                ParityViolation(
                    rust_pkg=rust_pkg,
                    js_pkg=js_pkg,
                    rust_version=", ".join(rust_vers),
                    js_version="<missing>",
                    reason="missing from pnpm-lock.yaml",
                )
            )
            continue

        js_mm = parse_major_minor(js_ver)
        if js_mm is None:
            violations.append(
                ParityViolation(
                    rust_pkg=rust_pkg,
                    js_pkg=js_pkg,
                    rust_version=", ".join(rust_vers),
                    js_version=js_ver,
                    reason=f"unparseable JS version '{js_ver}'",
                )
            )
            continue

        for rust_ver in rust_vers:
            rust_mm = parse_major_minor(rust_ver)
            if rust_mm is None:
                violations.append(
                    ParityViolation(
                        rust_pkg=rust_pkg,
                        js_pkg=js_pkg,
                        rust_version=rust_ver,
                        js_version=js_ver,
                        reason=f"unparseable Rust version '{rust_ver}'",
                    )
                )
            elif rust_mm != js_mm:
                violations.append(
                    ParityViolation(
                        rust_pkg=rust_pkg,
                        js_pkg=js_pkg,
                        rust_version=rust_ver,
                        js_version=js_ver,
                        reason=(
                            f"major.minor mismatch "
                            f"({rust_mm[0]}.{rust_mm[1]} != {js_mm[0]}.{js_mm[1]})"
                        ),
                    )
                )

    return pairs, violations


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Verify Tauri Rust (Cargo.lock) and JS (pnpm-lock.yaml) "
            "major.minor version parity."
        )
    )
    parser.add_argument(
        "--cargo-lock",
        type=Path,
        default=Path("Cargo.lock"),
        help="Path to Cargo.lock (default: Cargo.lock)",
    )
    parser.add_argument(
        "--pnpm-lock",
        type=Path,
        default=Path("pnpm-lock.yaml"),
        help="Path to pnpm-lock.yaml (default: pnpm-lock.yaml)",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)

    try:
        cargo_versions = parse_cargo_lock(args.cargo_lock)
    except (OSError, tomllib.TOMLDecodeError, ValueError) as exc:
        print(f"Failed to read {args.cargo_lock}: {exc}", file=sys.stderr)
        return 1

    try:
        pnpm_versions = parse_pnpm_lock_root_deps(args.pnpm_lock)
    except (OSError, ValueError) as exc:
        print(f"Failed to read {args.pnpm_lock}: {exc}", file=sys.stderr)
        return 1

    pairs, violations = check_parity(cargo_versions, pnpm_versions)

    if violations:
        print(
            "Found Tauri Rust/JS major.minor version parity violation(s):",
            file=sys.stderr,
        )
        for v in violations:
            print(
                f"  - {v.rust_pkg} ({v.rust_version}) <-> {v.js_pkg} ({v.js_version}): {v.reason}",
                file=sys.stderr,
            )
        print(
            "Keep matching major.minor versions between Cargo.lock and pnpm-lock.yaml "
            "before committing or pushing.",
            file=sys.stderr,
        )
        return 1

    print(
        f"Verified {len(pairs)} Tauri Rust/JS package pair(s) have matching major.minor versions."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
