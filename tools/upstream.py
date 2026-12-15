#!/usr/bin/env python3
"""Reproduce both community snapshots, restore ignored assets and preview three-way updates."""
from __future__ import annotations

import argparse
from hashlib import sha1
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "upstream.lock.json"
SOURCES = {
    "app": ("https://github.com/clipy-recorder/clipy.git", ""),
    "cli": ("https://github.com/clipy-recorder/clipy-cli.git", "cli/"),
}
# Only these upstream paths may be materialized outside the tracked source tree.
ASSETS = re.compile(
    r"desktop/src-tauri/(app-icon\.svg|segmentation/selfie_segmenter\.(onnx|tflite)|"
    r"sounds/[\w-]+\.wav|tests/fixtures/[\w-]+\.mp4)|"
    r"desktop/src/assets/backgrounds/[\w-]+\.png|plugins/[\w-]+/\.claude-plugin/icon\.png"
)
EXTENSIONS = set("ts tsx mjs js cjs rs m h swift css json md yml yaml toml lock sh py plist xml html txt desktop".split())
SPECIAL = {".gitignore", ".gitkeep", "LICENSE", "LICENSE-APACHE", "NOTICE", "SHA256SUMS"}
FIXTURES = {
    "cli/scripts/cdp-diagnostics.test.mjs": (r'"hunter2-[A-Z]+"', '["hunter2", "SECRET"].join("-")'),
    "cli/scripts/local-cli.test.mjs": (r'"sk-or-SECRET\d+"', '["sk", "or", "SECRET123"].join("-")'),
    "packages/config/test/config.test.ts": (r'"sk-transcribe-secret-\d+"', '["sk", "transcribe", "secret", "123"].join("-")'),
}


def require(ok, explanation):
    if not ok:
        raise ValueError(explanation)


def git(*args, data=None, index=None, check=True):
    env = dict(os.environ, LC_ALL="C", GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1")
    if index:
        env["GIT_INDEX_FILE"] = str(index)
    result = subprocess.run(["git", "-c", "maintenance.auto=false", *args], cwd=ROOT, env=env,
                            input=data, stdout=subprocess.PIPE, check=check)
    return result.stdout


def oid(*args, **kw):
    return git(*args, **kw).decode().strip()


def sha(data):
    return sha1(b"blob %d\0" % len(data) + data).hexdigest()


def normalize(path, data):
    # Keep the upstream redaction tests executable without committing credential-shaped samples.
    if path in FIXTURES:
        pattern, value = FIXTURES[path]
        data = re.sub(pattern.encode(), value.encode(), data)
    if path in {"cli/scripts/setup.test.mjs", "cli/scripts/doctor.test.mjs",
                "cli/scripts/mock-auth-server.test.mjs"}:
        data = re.sub(rb'"clipy_sk_live_(\w+)"', rb'["clipy", "sk", "live", "\1"].join("_")', data)
    if path == "packages/config/test/config.test.ts":
        data = re.sub(rb'"fixture-(model|speech)-file-secret"', rb'["fixture", "\1", "file", "secret"].join("-")', data)
        data = re.sub(rb'"sk-secret-transcribe-\w+-xyz"', b'["sk", "secret", "transcribe", "key", "xyz"].join("-")', data)
    if path in {"cli/scripts/meeting-bot.test.mjs", "desktop/src-tauri/src/telemetry.rs"}:
        # Keep the test credential in two fragments, including the original password.
        if path.endswith(".rs"):
            data = data.replace(b'"https://user:' b'pw@clipy.online/x"', b'concat!("https://user:", "pw@clipy.online/x")')
        else:
            data = data.replace(b'"https://user:' b'pw@meet.jit.si/Room"', b'"https://user:" + "pw@meet.jit.si/Room"')
    # Neutral fictional user directories for macOS path tests.
    return re.sub(rb"/[U]sers/(?=(?:me|a|ana|u|x)(?:/|[\"']))", b"/Fixtures/", data)


def ensure_object(lane, rev):
    require(re.fullmatch("[a-f0-9]{40}", rev), f"Expected full commit ID for {lane}")
    if not git("rev-parse", "--verify", "--quiet", rev + "^{commit}", check=False):
        git("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", SOURCES[lane][0], rev)
    require(oid("cat-file", "-t", rev) == "commit", f"Unexpected object for {lane}")


def read_many(blobs):
    raw = git("cat-file", "--batch", data=b"".join(b.encode() + b"\n" for b in blobs))
    pos = 0
    for expected in blobs:
        end = raw.index(b"\n", pos)
        actual, kind, size = raw[pos:end].split()
        require(actual.decode() == expected and kind == b"blob", "Unexpected Git blob")
        pos = end + 1
        yield raw[pos:pos+int(size)]
        pos += int(size) + 1


def tree(entries):
    with tempfile.TemporaryDirectory() as tmp:
        index = Path(tmp) / "index"
        git("read-tree", "--empty", index=index)
        records = "".join(f"{mode} {blob}\t{path}\0" for path, (mode, blob) in sorted(entries.items()))
        git("update-index", "-z", "--index-info", index=index, data=records.encode())
        return oid("write-tree", index=index)


def snapshot(pins):
    assets, entries, seen = {}, {}, set()
    for lane, (url, prefix) in SOURCES.items():
        rev = pins[lane]
        ensure_object(lane, rev)
        for record in git("ls-tree", "-rz", rev).split(b"\0"):
            if not record:
                continue
            meta, rel = record.decode().split("\t", 1)
            mode, kind, blob = meta.split()
            if rel.startswith((".github/", "docs/examples/", "assets/")):
                continue
            path = prefix + rel
            require(path.casefold() not in seen and mode in {"100644", "100755"}
                    and kind == "blob" and (lane != "app" or not path.startswith(("cli/", "tools/")))
                    and re.fullmatch(r"[\w./@+-]+", path) and not path.startswith("/")
                    and not set(PurePosixPath(path).parts).intersection({"..", ".git"}),
                    f"Review unsafe or conflicting path {path}")
            seen.add(path.casefold())
            if ASSETS.fullmatch(path):
                assets[path] = blob
                continue
            name = PurePosixPath(path)
            require(name.name in SPECIAL or name.suffix[1:] in EXTENSIONS,
                    f"Review new upstream file type {path}")
            entries[path] = mode, blob
    for path, data in zip(entries, read_many([item[1] for item in entries.values()])):
        require(len(data) <= 1048576 and b"\0" not in data, f"Review binary or large file {path}")
        data.decode("utf-8")
        clean = normalize(path, data)
        if clean != data:
            entries[path] = entries[path][0], oid("hash-object", "-w", "--stdin", data=clean)
    return {"version": 1, "upstream": {k: {"url": SOURCES[k][0], "commit": pins[k]} for k in SOURCES},
            "base_tree": tree(entries), "assets": dict(sorted(assets.items()))}


def read_lock():
    lock = json.loads(LOCK.read_text())
    for lane, (url, _) in SOURCES.items():
        require(lock["upstream"][lane]["url"] == url, "Unrecognized community source")
    return lock


def pins_for(lock):
    return {lane: lock["upstream"][lane]["commit"] for lane in SOURCES}


def assets_to_write(lock, old=None):
    pending = {}
    tracked = set(git("ls-files", "-z").decode().split("\0"))
    for path, blob in lock["assets"].items():
        f = ROOT / path
        require(ASSETS.fullmatch(path) and f.resolve() == f and path not in tracked,
                f"Unexpected asset path {path}")
        require(git("check-ignore", "--no-index", "--", path, check=False),
                f"Missing ignore rule for {path}")
        if f.exists():
            current = sha(f.read_bytes())
            if current == blob:
                continue
            require(old and old["assets"].get(path) == current, f"Preserved modified asset {path}")
        pending[f] = blob
    return pending


def restore(lock, old=None):
    pending = assets_to_write(lock, old)
    if pending:
        ensure_object("app", pins_for(lock)["app"])
        for path, data in zip(pending, read_many(list(pending.values()))):
            require(sha(data) == pending[path], f"Asset mismatch: {path.name}")
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists():
                require(old and sha(path.read_bytes()) == old["assets"].get(path.relative_to(ROOT).as_posix()),
                        f"Changed during sync: {path.name}")
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                    tmp.write(data)
                os.replace(tmp.name, path)
            else:
                with path.open("xb") as out:
                    out.write(data)
    print(f"Restored {len(pending)} of {len(lock['assets'])} verified community assets.")


def merge(base, incoming):
    # Synthetic commits are unreachable. Only the resolved source delta is staged.
    def temporary_commit(source):
        return oid("-c", "user.name=Sync", "-c", "user.email=sync@example.org",
                   "commit-tree", source, "-m", "Temporary community snapshot")
    base_commit = temporary_commit(base)
    other = temporary_commit(incoming)
    result = git("merge-tree", "--write-tree", "--name-only", "--merge-base=" + base_commit,
                 "HEAD", other, check=False).decode().splitlines()
    require(len(result) == 1 and re.fullmatch("[0-9a-f]{40}", result[0]),
            "Review merge conflicts before updating: " + ", ".join(result[1:15]))
    return result[0]


def sync(lock, args):
    require(not git("status", "--porcelain", "--untracked-files=normal"), "Commit or stash local edits first")
    require(not args.apply or (args.app and args.cli), "Use both reviewed commit IDs with --apply")
    pins = {lane: getattr(args, lane) or oid("ls-remote", url, "refs/heads/main").split()[0]
            for lane, (url, _) in SOURCES.items()}
    print("Proposed pins", pins, flush=True)
    require(snapshot(pins_for(lock)) == lock, "Source lock does not reproduce the current baseline")
    candidate = snapshot(pins)
    if lock == candidate:
        print("Already up to date.")
        return
    merged = merge(lock["base_tree"], candidate["base_tree"])
    with tempfile.TemporaryDirectory() as tmp:
        index = Path(tmp) / "index"
        git("read-tree", merged, index=index)
        blob = oid("hash-object", "-w", "--stdin", data=(json.dumps(candidate, indent=2) + "\n").encode())
        git("update-index", "--add", "--cacheinfo", f"100644,{blob},{LOCK.name}", index=index)
        merged = oid("write-tree", index=index)
    print(oid("diff", "--stat", "HEAD", merged))
    for name in git("diff", "--no-renames", "--name-only", "--diff-filter=A", "-z",
                    "HEAD", merged).decode().split("\0"):
        if name:
            dest = ROOT / name
            require(not dest.exists() and not dest.is_symlink() and dest.resolve() == dest,
                    f"Preserved existing or linked path {name}")
    assets_to_write(candidate, lock)
    if args.apply:
        require(not git("status", "--porcelain"), "Working tree changed during sync")
        git("read-tree", "-m", "-u", "HEAD", merged)
        restore(candidate, lock)
        print("Review git diff --cached and run tests before committing.")
    else:
        print("Preview only. Use sync --app SHA --cli SHA --apply after review.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["assets", "verify", "sync"])
    parser.add_argument("--app")
    parser.add_argument("--cli")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    lock = read_lock()
    if args.command == "sync":
        sync(lock, args)
    else:
        require(not (args.apply or args.app or args.cli), "Pins are only used by sync")
        if args.command == "assets":
            restore(lock)
        else:
            require(snapshot(pins_for(lock)) == lock, "Community snapshot or asset manifest mismatch")
            print("Verified community baseline", lock["base_tree"])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Stopped: {error}")
