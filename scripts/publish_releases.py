"""Publish each Symedia extension version once, with its own Markdown notes."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

from build_index import ROOT, release_tag


def gh(*args: str) -> str:
    return subprocess.check_output(["gh", *args], encoding="utf-8")


def verify(release: dict, filename: str, digest: str) -> None:
    assets = release["assets"]
    if (release.get("draft") or len(assets) != 1 or assets[0]["name"] != filename
            or assets[0].get("digest") != "sha256:" + digest):
        raise ValueError(f"{filename}: published asset mismatch. Check the release or bump the version.")


def publish(repo: str, target: str, root: Path) -> None:
    entries = json.loads((root / "index.json").read_text(encoding="utf-8"))["entries"]
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100"))
    existing = {r["tag_name"]: r for page in pages for r in page}
    pending = {}
    for entry in entries:
        tag = release_tag(entry["id"], entry["version"])
        filename = f"{entry['id']}-{entry['version']}.smpkg"
        package = root / "dist" / filename
        notes = root / "releases" / f"{tag}.md"
        expected = f"https://github.com/{repo}/releases/download/{tag}/{filename}"
        if entry["download_url"] != expected:
            raise ValueError(f"{tag}: unexpected download URL")
        digest = hashlib.sha256(package.read_bytes()).hexdigest()
        if digest != entry["sha256"] or package.stat().st_size != entry["size"]:
            raise ValueError(f"{filename}: package and index do not match")
        if tag in existing:
            verify(existing[tag], filename, digest)
            print(f"[KEEP] {tag}")
            continue
        if tag in pending or not notes.read_text(encoding="utf-8").strip():
            raise ValueError(f"{tag}: duplicate tag or empty release notes")
        pending[tag] = (entry, package, notes)

    for tag, (entry, package, notes) in pending.items():
        gh("release", "create", tag, str(package), "--repo", repo, "--target", target,
           "--title", f"{entry['name']} v{entry['version']}", "--notes-file", str(notes), "--latest")
        published = json.loads(gh("api", f"repos/{repo}/releases/tags/{tag}"))
        verify(published, package.name, entry["sha256"])
        print(f"[PUBLISHED] {tag}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    args = parser.parse_args()
    publish(args.repo, os.environ["GITHUB_SHA"], Path(ROOT))
