#!/usr/bin/env python3
"""
Audit, pack (.smpkg), generate Symedia third-party market index.json,
and optionally refresh GitHub Releases download statistics in README.md.

Usage:
  python scripts/build_index.py \
      --repo noway2004/Symedia-Extensions \
      --mode release \
      --update-stats
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.request
import zipfile
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT_ROOT = os.path.join(ROOT, "extensions")
DIST_ROOT = os.path.join(ROOT, "dist")
INDEX_PATH = os.path.join(ROOT, "index.json")
README_PATH = os.path.join(ROOT, "README.md")

ID_RE = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+){2,}$")
VER_RE = re.compile(r"^[A-Za-z0-9]+(?:[.+_-][A-Za-z0-9]+)*$")
ALLOWED_FILES = {"manifest.json", "main.js", "icon.png"}
FORBIDDEN_JS_PATTERNS = [
    (r"\beval\s*\(", "eval() is forbidden by Symedia sandbox audit"),
    (r"\bnew\s+Function\b", "new Function() is forbidden by Symedia sandbox audit"),
    (r"__proto__", "__proto__ access is forbidden"),
    (r"\.prototype\b", ".prototype mutation is forbidden"),
    (r"\.constructor\b", ".constructor access is forbidden"),
    (r"\basync\s+function\b", "async/await is not supported in goja sandbox"),
    (r"\bawait\b", "await is not supported in goja sandbox"),
    (r"\bsetTimeout\b", "setTimeout is not available in Symedia sandbox"),
    (r"\bfetch\s*\(", "fetch() is not available; use symedia.http.request"),
    (r"\brequire\s*\(", "require() is not available in Symedia sandbox"),
]


def audit_extension_dir(ext_dir: str) -> tuple[dict, list[str]]:
    entries = sorted(os.listdir(ext_dir))
    files: list[str] = []
    for name in entries:
        full = os.path.join(ext_dir, name)
        if os.path.islink(full):
            raise ValueError(f"{ext_dir}: symlinks are forbidden ({name})")
        if os.path.isdir(full):
            raise ValueError(f"{ext_dir}: subdirectories are forbidden ({name})")
        if name not in ALLOWED_FILES:
            raise ValueError(f"{ext_dir}: unexpected file '{name}' (only manifest.json, main.js, icon.png allowed)")
        files.append(name)

    if "manifest.json" not in files or "main.js" not in files:
        raise ValueError(f"{ext_dir}: manifest.json and main.js are required")

    manifest_path = os.path.join(ext_dir, "manifest.json")
    main_path = os.path.join(ext_dir, "main.js")
    icon_path = os.path.join(ext_dir, "icon.png")

    m_bytes = open(manifest_path, "rb").read()
    j_bytes = open(main_path, "rb").read()
    if len(m_bytes) > 64 * 1024:
        raise ValueError(f"{manifest_path}: exceeds 64 KiB ({len(m_bytes)} bytes)")
    if len(j_bytes) > 512 * 1024:
        raise ValueError(f"{main_path}: exceeds 512 KiB ({len(j_bytes)} bytes)")
    if os.path.exists(icon_path) and os.path.getsize(icon_path) > 256 * 1024:
        raise ValueError(f"{icon_path}: exceeds 256 KiB")

    manifest = json.loads(m_bytes.decode("utf-8"))
    ext_id = manifest.get("id", "")
    version = manifest.get("version", "")
    sdk_version = manifest.get("sdk_version", "")
    name = manifest.get("name", "")

    if not ID_RE.match(ext_id):
        raise ValueError(f"{manifest_path}: invalid id '{ext_id}'")
    if not VER_RE.match(version):
        raise ValueError(f"{manifest_path}: invalid version '{version}'")
    if sdk_version != "2":
        raise ValueError(f"{manifest_path}: sdk_version must be '2', got '{sdk_version}'")
    if not name or len(name) > 128:
        raise ValueError(f"{manifest_path}: invalid name")

    js_text = j_bytes.decode("utf-8")
    for pat, msg in FORBIDDEN_JS_PATTERNS:
        if re.search(pat, js_text):
            raise ValueError(f"{main_path}: {msg}")

    try:
        res = subprocess.run(["node", "--check", main_path], capture_output=True, text=True)
        if res.returncode != 0:
            raise ValueError(f"{main_path}: JS syntax error:\n{res.stderr.strip()}")
    except FileNotFoundError:
        pass

    return manifest, files


def pack_deterministic(ext_dir: str, files: list[str], out_path: str) -> tuple[int, str]:
    """Pack a deterministic flat .smpkg zip (fixed timestamps for stable SHA-256)."""
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name in sorted(files):
            full = os.path.join(ext_dir, name)
            data = open(full, "rb").read()
            zi = zipfile.ZipInfo(filename=name, date_time=(2026, 1, 1, 0, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            zf.writestr(zi, data)

    pkg_bytes = open(out_path, "rb").read()
    if len(pkg_bytes) > 2 * 1024 * 1024:
        raise ValueError(f"{out_path}: exceeds 2 MiB package limit ({len(pkg_bytes)} bytes)")
    return len(pkg_bytes), hashlib.sha256(pkg_bytes).hexdigest()


def release_tag(ext_id: str, version: str) -> str:
    return f"{ext_id.removeprefix('org.symedia.')}-v{version}"


def fetch_release_download_counts(repo: str) -> dict[str, int]:
    """Sum GitHub Releases asset download_count per extension ID across all releases."""
    counts: dict[str, int] = {}
    url = f"https://api.github.com/repos/{repo}/releases?per_page=100"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "Symedia-Extensions-Builder"}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        releases = []
        page = 1
        while True:
            req = urllib.request.Request(f"{url}&page={page}", headers=headers)
            with urllib.request.urlopen(req, timeout=20) as resp:
                batch = json.load(resp)
            releases.extend(batch)
            if len(batch) < 100:
                break
            page += 1
        for rel in releases:
            if rel.get("draft"):
                continue
            for asset in rel.get("assets") or []:
                aname = str(asset.get("name") or "")
                if not aname.endswith(".smpkg"):
                    continue
                # Format: <id>-<version>.smpkg
                stem = aname[:-6]
                m = re.match(r"^([a-z0-9-]+(?:\.[a-z0-9-]+){2,})-(.+)$", stem)
                if m:
                    ext_id = m.group(1)
                    counts[ext_id] = counts.get(ext_id, 0) + int(asset.get("download_count") or 0)
    except Exception as exc:
        print(f"[WARN] failed to fetch GitHub Releases stats: {exc}", file=sys.stderr)
        return {}
    return counts


def update_readme_stats(entries: list[dict], counts: dict[str, int]) -> None:
    if not os.path.exists(README_PATH):
        return
    txt = open(README_PATH, encoding="utf-8").read()
    start_marker = "<!-- STATS_START -->"
    end_marker = "<!-- STATS_END -->"
    if start_marker not in txt or end_marker not in txt:
        return

    lines = [
        "| 扩展 | 最新版本与说明 | 安装包 | 累计下载 |",
        "| :--- | :--- | :--- | ---: |",
    ]
    for e in entries:
        dl = counts.get(e["id"], 0)
        url = e["download_url"]
        page = (url.replace("/releases/download/", "/releases/tag/").rsplit("/", 1)[0]
                if "/releases/download/" in url else e["homepage"])
        lines.append(
            f"| **{e['name']}** | [v{e['version']}]({page}) | [下载 .smpkg]({url}) | {dl} |"
        )
    table_md = "\n".join(lines)
    new_block = f"{start_marker}\n{table_md}\n{end_marker}"
    updated = re.sub(
        re.escape(start_marker) + r"[\s\S]*?" + re.escape(end_marker),
        new_block,
        txt,
        count=1,
    )
    if updated != txt:
        with open(README_PATH, "w", encoding="utf-8", newline="\n") as f:
            f.write(updated)
        print("[OK] updated README.md install stats table")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Symedia extension packages and index.json")
    parser.add_argument("--repo", default="noway2004/Symedia-Extensions", help="GitHub owner/repo")
    parser.add_argument("--branch", default="main", help="Git branch for homepage & raw URLs")
    parser.add_argument("--mode", choices=["release", "raw"], default="release", help="Download URL hosting mode")
    parser.add_argument("--update-stats", action="store_true", help="Refresh README.md install counts from GitHub Releases")
    args = parser.parse_args()

    if not os.path.isdir(EXT_ROOT):
        print(f"Extensions directory not found: {EXT_ROOT}", file=sys.stderr)
        return 1

    os.makedirs(DIST_ROOT, exist_ok=True)
    expected_pkgs: set[str] = set()
    entries: list[dict] = []

    subdirs = sorted(
        d for d in os.listdir(EXT_ROOT)
        if os.path.isdir(os.path.join(EXT_ROOT, d)) and not d.startswith(".")
    )

    for dirname in subdirs:
        ext_dir = os.path.join(EXT_ROOT, dirname)
        manifest, files = audit_extension_dir(ext_dir)
        ext_id = manifest["id"]
        version = manifest["version"]
        pkg_name = f"{ext_id}-{version}.smpkg"
        out_path = os.path.join(DIST_ROOT, pkg_name)
        size, sha256 = pack_deterministic(ext_dir, files, out_path)
        expected_pkgs.add(pkg_name)

        if args.mode == "release":
            tag = release_tag(ext_id, version)
            download_url = f"https://github.com/{args.repo}/releases/download/{tag}/{pkg_name}"
        else:
            download_url = f"https://raw.githubusercontent.com/{args.repo}/{args.branch}/dist/{pkg_name}"

        entry = {
            "id": ext_id,
            "version": version,
            "sdk_version": str(manifest["sdk_version"]),
            "name": manifest["name"],
            "description": manifest.get("description", ""),
            "download_url": download_url,
            "size": size,
            "sha256": sha256,
            "homepage": f"https://github.com/{args.repo}/tree/{args.branch}/extensions/{dirname}",
        }
        if manifest.get("min_host_version"):
            entry["min_host_version"] = manifest["min_host_version"]
        entries.append(entry)
        print(f"[OK] {ext_id}@{version} -> dist/{pkg_name} ({size} bytes, sha256={sha256[:12]}...)")

    for fn in os.listdir(DIST_ROOT):
        if fn.endswith(".smpkg") and fn not in expected_pkgs:
            os.remove(os.path.join(DIST_ROOT, fn))
            print(f"[CLEAN] removed stale dist/{fn}")

    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if os.path.exists(INDEX_PATH):
        try:
            old = json.loads(open(INDEX_PATH, encoding="utf-8").read())
            if old.get("entries") == entries and old.get("generated_at"):
                generated_at = old["generated_at"]
        except Exception:
            pass

    index_doc = {
        "generated_at": generated_at,
        "entries": entries,
    }
    with open(INDEX_PATH, "w", encoding="utf-8", newline="\n") as f:
        json.dump(index_doc, f, ensure_ascii=False, indent=2)
        f.write("\n")

    if args.update_stats:
        counts = fetch_release_download_counts(args.repo)
        if counts:
            update_readme_stats(entries, counts)

    print(f"[DONE] wrote {INDEX_PATH} with {len(entries)} extension(s) (mode={args.mode})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
