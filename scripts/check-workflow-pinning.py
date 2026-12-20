#!/usr/bin/env python3
"""Verify every GitHub Actions `uses:` reference is pinned to a 40-char commit SHA."""

import glob
import re
import sys
from pathlib import Path
from typing import Iterator

# A `uses:` key in a block mapping (optionally after `- `) or a flow mapping
# (`- {name: …, uses: …}`). The value stops at whitespace, quotes, a comma or
# the closing brace so flow-style mappings are checked too.
USES_RE = re.compile(r"""(?:^|[\s,{])['"]?uses['"]?\s*:\s*['"]?([^'"\s,}\]]+)['"]?""")
SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
# `run: |` / `run: >` style block scalars: their contents are script text, not
# workflow YAML, so a `uses:` example inside cannot be a reference.
BLOCK_SCALAR_RE = re.compile(
    r""":\s*[|>][-+]?\d*\s*(?:#.*)?$|^\s*-\s*[|>][-+]?\d*\s*$"""
)


def iter_uses(path: Path) -> Iterator[tuple[int, str, str]]:
    """Yield (line_number, trimmed_line, ref) for each `uses:` outside scalars."""
    lines = path.read_text(encoding="utf-8").splitlines()
    block_indent: int | None = None
    for lineno, line in enumerate(lines, 1):
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        if block_indent is not None:
            if not stripped or indent > block_indent:
                continue
            block_indent = None
        if not USES_RE.search(line) and BLOCK_SCALAR_RE.search(line):
            block_indent = indent
            continue
        for match in USES_RE.finditer(line):
            yield lineno, line.strip(), match.group(1)


def main(argv: list[str]) -> int:
    if argv:
        paths = [Path(arg) for arg in argv]
    else:
        paths = [
            Path(p)
            for pattern in (".github/workflows/*.yml", ".github/workflows/*.yaml")
            for p in sorted(glob.glob(pattern))
        ]

    if not paths:
        print("No workflow files found to check.", file=sys.stderr)
        return 1

    violations: list[str] = []
    checked_refs = 0

    for path in paths:
        for lineno, text, ref in iter_uses(path):
            # Local composite actions (`./…`) are not actions from a remote
            # repository; container refs are pinned by digest instead.
            if ref.startswith(("./", "docker://")):
                continue
            checked_refs += 1
            if not SHA_PIN_RE.search(ref):
                violations.append(f"{path}:{lineno}: {text}")

    if violations:
        print(
            "Unpinned GitHub Actions references found (must use @<40-char lowercase hex SHA>):",
            file=sys.stderr,
        )
        for violation in violations:
            print(f"  {violation}", file=sys.stderr)
        return 1

    print(
        f"Verified {checked_refs} GitHub Actions references across {len(paths)} workflow file(s) are SHA-pinned."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
