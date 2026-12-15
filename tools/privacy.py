#!/usr/bin/env python3
"""Check the staged objects and the complete ancestry of Clipy publication refs."""
from __future__ import annotations

from pathlib import Path
import os
import re
import shutil
import subprocess
import sys

MAX_SIZE = 1024 * 1024
TEXT = frozenset("ts tsx mjs js cjs rs m h swift css json md yml yaml toml lock sh py plist xml html txt desktop".split())
NAMES = {".gitignore", ".gitkeep", ".gitattributes", "LICENSE", "LICENSE-APACHE", "NOTICE", "SHA256SUMS"}
PRIVATE = re.compile(
    r"(?i)(?:^|/)(?:\.?env(?:\.|$)|\.?traces?(?:[._/-]|$)|\.?secrets?(?:[._/-]|$)|"
    r"credentials?(?:[._/-]|$)|(?:key|keys|tokens?)(?:[./]|$)|(?:local-)?recordings/|"
    r"agent-plan\.json$|agent-consent\.json$|transcript(?:\.live)?\.json$|"
    r"(?:settings|disclosure|speech-words|frames|clipboard-history|default-library)\.json$)|"
    r"[._-](?:traces?|keys?|tokens?|secrets?|cursor|credentials?)\.(?:json|txt)$|"
    r"\.(?:mp4|png|jpg|gif|mov|wav|webp|arec|pem|p12|trace|key|env)\."
)
PATTERNS = {
    "local path": re.compile(r"(?i)/[U]sers/[\w.-]+/|/var/[f]olders/|/private/(?:tmp|var)/|/[V]olumes/[\w.-]+/|[\\/]codex-clipboard-"),
    "private key": re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    "credential": re.compile(r"(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|clipy_sk_live_\w+|sk-[\w-]{20,}|AKIA[A-Z0-9]{16}|AKLT[\w]{20,}|xox[baprs]-[\w-]{15,})"),
    "authorization": re.compile(r"(?i)\b(?:bearer|basic)\s+[a-z0-9_./+=-]{20,}|https?://[^\s/:@]+:[^\s/@]+@"),
    "secret literal": re.compile(r"""(?i)\b(?:[\w-]{0,48}(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token)|password|token)\b["']?\s*[:=]\s*["'](?!(?-i:[A-Z_]+_API_KEY)\b)[\w+/=.-]{20,}["']"""),
    "embedded media": re.compile(r"(?m)^GIT binary patch$|data:[^\s,]{1,88};base64,[a-zA-Z0-9+/]{80,}|[a-zA-Z0-9+/]{512,}"),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data)


def check_name(name):
    p = Path(name)
    require(p.name in NAMES or p.suffix[1:] in TEXT, f"Unreviewed file type: {name}")
    require(not PRIVATE.search(name), f"Private file: {name}")
    require(not name.startswith(".github/") or name == ".github/workflows/verify.yml",
            f"Unreviewed workflow: {name}")


def check_text(label, data):
    require(len(data) <= MAX_SIZE and b"\0" not in data, f"Non-text or oversized: {label}")
    try:
        text = data.decode("utf-8")
    except UnicodeError:
        raise ValueError(f"Non-text: {label}") from None
    for reason, rule in PATTERNS.items():
        match = rule.search(text)
        if match:
            number = text.count("\n", 0, match.start()) + 1
            raise ValueError(f"{label}:{number}: {reason}")


def check_files(snapshot, seen):
    # ls-files reads the index, even when a private file was cleaned up after git add.
    rows = git("ls-tree", "-rz", snapshot) if snapshot else git("ls-files", "-sz")
    pending, paths = {}, []
    changed = None if snapshot else set(git(
        "diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ACMRT", "-z"
    ).split(b"\0"))
    for row in rows.split(b"\0"):
        if not row:
            continue
        meta, path = row.split(b"\t", 1)
        mode, second, third = meta.split()
        name = path.decode()
        check_name(name)
        require(mode in (b"100644", b"100755"), f"Link or submodule: {name}")
        require(snapshot or third == b"0", "Resolve index conflicts first")
        blob = third if snapshot else second
        paths.append(path)
        if blob not in seen and (changed is None or path in changed):
            pending[blob] = name
    if paths and not snapshot:
        check = subprocess.run(["git", "check-ignore", "--no-index", "-z", "--stdin"],
                               input=b"\0".join(paths) + b"\0", capture_output=True)
        require(check.returncode in (0, 1), "Could not check ignore policy")
        if check.stdout:
            raise ValueError("Ignored path in index: " + os.fsdecode(check.stdout.split(b"\0")[0]))
    if not pending:
        return
    with subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as cat:
        for blob, name in pending.items():
            cat.stdin.write(blob + b"\n")
            cat.stdin.flush()
            header = cat.stdout.readline().split()
            require(len(header) == 3 and header[:2] == [blob, b"blob"], f"Cannot read {name}")
            size = int(header[2])
            require(size <= MAX_SIZE, f"Oversized blob: {name}")
            data = cat.stdout.read(size)
            require(len(data) == size and cat.stdout.read(1) == b"\n", "Truncated object")
            check_text(name, data)
            seen.add(blob)
    require(cat.returncode == 0, "Incomplete object scan")


def history(refs):
    require(git("rev-parse", "--is-shallow-repository").strip() == b"false",
            "Full publication history required. Fetch upstream sources without shallow boundaries.")
    seen = set()
    commits = git("rev-list", *refs, "--").decode().splitlines()
    for commit in commits:
        info = git("show", "-s", "--format=%ae%n%ce%n%an%n%cn%n%B", commit)
        check_text(commit[:10], info)
        for email in info.splitlines()[:2]:
            require(email.endswith(b"@users.noreply.github.com") or email == b"noreply@github.com",
                    f"{commit[:10]}: use a GitHub noreply email")
        check_files(commit, seen)
    print(f"Verified {len(commits)} commits and {len(seen)} unique text blobs.")


def install():
    help_text = subprocess.run(["git", "hook", "-h"], capture_output=True)
    require(b"hook list" in help_text.stdout + help_text.stderr, "Use Git with named hook support")
    dest = Path(git("rev-parse", "--git-path", "clipy-privacy.py").decode().strip())
    dest.write_bytes(Path(__file__).read_bytes())
    for op, event in (("staged", "pre-commit"), ("push", "pre-push")):
        key = "hook.clipy-privacy-" + event
        command = 'python3 "$(git rev-parse --git-path clipy-privacy.py)" ' + op
        git("config", "--local", key + ".command", command)
        git("config", "--local", "--replace-all", key + ".event", event)
        require(("clipy-privacy-" + event).encode() in git("hook", "list", event), "Hook not installed")


def main():
    os.environ["GIT_NO_REPLACE_OBJECTS"] = "1"
    require(shutil.which("gitleaks"), "Install Gitleaks 8.30 or later")
    op = sys.argv[1] if len(sys.argv) > 1 else ""
    if op == "install":
        return install()
    if op == "staged":
        check_files(None, set())
        flags = ["--pre-commit", "--staged"]
    else:
        if op == "audit":
            refs = ["HEAD"]
        elif op == "push":
            refs = []
            for line in sys.stdin:
                _, new, remote, _ = line.split()
                if new.strip("0"):
                    require(remote.startswith("refs/heads/") and git("cat-file", "-t", new) == b"commit\n",
                            "Publish explicit branches only")
                    refs.append(new)
            if not refs:
                return
        else:
            raise ValueError("Use install, staged, audit or push")
        history(refs)
        flags = ["--log-opts=" + " ".join(refs) + " --full-history"]
    subprocess.run(["gitleaks", "git", "--redact=100", "--no-banner", "--ignore-gitleaks-allow",
                    *flags, "."], check=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Publication blocked: {error}")
