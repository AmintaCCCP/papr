#!/usr/bin/env python3
"""Verify every GitHub Actions `uses:` reference is pinned to a 40-char commit SHA."""

import glob
import re
import sys
from pathlib import Path

USES_RE = re.compile(r"^\s*(?:-\s*)?uses:\s*['\"]?([^'\"\s#]+)['\"]?")
SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")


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
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            match = USES_RE.match(line)
            if not match:
                continue
            checked_refs += 1
            ref = match.group(1)
            if not SHA_PIN_RE.search(ref):
                violations.append(f"{path}:{lineno}: {line.strip()}")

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
