"""Rebuild the updater manifest after every platform upload has completed."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys

DEFAULT_RELEASE_NOTES = "See the assets below to download and install this version."


def finalize_updater(
    root: Path,
    tag: str,
    repo: str,
    *,
    notes: str = DEFAULT_RELEASE_NOTES,
    pub_date: str | None = None,
) -> Path:
    """Create or update `latest.json` from all finalized platform `.sig` files."""
    version = tag.removeprefix("v")
    manifest_path = root / "latest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert manifest["version"].removeprefix("v") == version
    else:
        manifest = {
            "version": version,
            "notes": notes,
            "pub_date": pub_date
            or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }

    platforms = {}
    for keys, filename in [
        # tauri-apps/tauri-action v1 now inserts the app version into `.app.tar.gz`
        # asset names: `Papr_<version>_<arch>.app.tar.gz`.
        (
            ["darwin-aarch64", "darwin-aarch64-app"],
            f"Papr_{version}_aarch64.app.tar.gz",
        ),
        (
            ["darwin-x86_64", "darwin-x86_64-app"],
            f"Papr_{version}_x64.app.tar.gz",
        ),
        (["linux-x86_64", "linux-x86_64-appimage"], f"Papr_{version}_amd64.AppImage"),
        (["linux-x86_64-deb"], f"Papr_{version}_amd64.deb"),
        (["linux-x86_64-rpm"], f"Papr-{version}-1.x86_64.rpm"),
        (["windows-x86_64", "windows-x86_64-msi"], f"Papr_{version}_x64_en-US.msi"),
        (["windows-x86_64-nsis"], f"Papr_{version}_x64-setup.exe"),
    ]:
        signature = (root / (filename + ".sig")).read_text(encoding="utf-8").strip()
        assert signature, f"Empty signature: {filename}"
        for key in keys:
            platforms[key] = {
                "signature": signature,
                "url": f"https://github.com/{repo}/releases/download/{tag}/{filename}",
            }

    manifest["platforms"] = platforms
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest_path


def main(argv: list[str]) -> int:
    finalize_updater(Path(argv[1]), argv[2], argv[3])
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
