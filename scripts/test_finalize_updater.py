#!/usr/bin/env python3
"""Unit tests for scripts/finalize-updater.py."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "finalize-updater.py"
SPEC = importlib.util.spec_from_file_location("finalize_updater", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
finalize_mod = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = finalize_mod
SPEC.loader.exec_module(finalize_mod)


EXPECTED_SIG_FILES = [
    "Papr_0.23.0_aarch64.app.tar.gz.sig",
    "Papr_0.23.0_x64.app.tar.gz.sig",
    "Papr_0.23.0_amd64.AppImage.sig",
    "Papr_0.23.0_amd64.deb.sig",
    "Papr-0.23.0-1.x86_64.rpm.sig",
    "Papr_0.23.0_x64_en-US.msi.sig",
    "Papr_0.23.0_x64-setup.exe.sig",
]


class TestFinalizeUpdater(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self._tmpdir.name)
        for name in EXPECTED_SIG_FILES:
            (self.root / name).write_text(f"sig-for-{name}\n", encoding="utf-8")

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_creates_latest_json_from_scratch_when_absent(self) -> None:
        manifest_path = finalize_mod.finalize_updater(
            self.root,
            "v0.23.0",
            "AmintaCCCP/papr",
            pub_date="2026-12-30T12:00:00Z",
        )
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(data["version"], "0.23.0")
        self.assertEqual(data["pub_date"], "2026-12-30T12:00:00Z")
        self.assertEqual(data["notes"], finalize_mod.DEFAULT_RELEASE_NOTES)
        self.assertEqual(
            data["platforms"]["darwin-aarch64"],
            {
                "signature": "sig-for-Papr_0.23.0_aarch64.app.tar.gz.sig",
                "url": "https://github.com/AmintaCCCP/papr/releases/download/v0.23.0/Papr_0.23.0_aarch64.app.tar.gz",
            },
        )
        self.assertEqual(
            data["platforms"]["linux-x86_64-appimage"]["signature"],
            "sig-for-Papr_0.23.0_amd64.AppImage.sig",
        )
        self.assertEqual(len(data["platforms"]), 11)

    def test_updates_existing_latest_json_and_preserves_metadata(self) -> None:
        existing = {
            "version": "v0.23.0",
            "notes": "Custom release notes",
            "pub_date": "2026-12-29T00:00:00Z",
            "platforms": {"stale-key": {"signature": "old", "url": "old"}},
        }
        (self.root / "latest.json").write_text(json.dumps(existing), encoding="utf-8")

        manifest_path = finalize_mod.finalize_updater(
            self.root,
            "v0.23.0",
            "AmintaCCCP/papr",
        )
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(data["notes"], "Custom release notes")
        self.assertEqual(data["pub_date"], "2026-12-29T00:00:00Z")
        self.assertNotIn("stale-key", data["platforms"])
        self.assertIn("windows-x86_64-nsis", data["platforms"])


if __name__ == "__main__":
    unittest.main()
