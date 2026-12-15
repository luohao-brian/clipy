"""Local-only tests for the release boundary and two independent source imports."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import privacy
import upstream

ROOT = upstream.ROOT
SAMPLES = """
image.png frame.PnG image.jpg photo.HEIC preview.webP icon.svg clip.MP4 screen.mov audio.wav
local-recordings/sample/test.md recordings/test.txt screenshots/info.md captures/sample.txt
trace traces .trace trace.log trace.zip traces/data trace.json trace-user.json
test.trace data.trace.json session.har events.jsonl marker.ndjson sample.pcap crash.ips
key key.txt KEY.TXT keys.json client-token.json api-key.txt workspace.secret.txt
secrets.json signing.key signing.pem signing.p12 .env .env.local .npmrc id_ed25519
default-library.json settings.json agent-plan.json agent-consent.json clipboard-history.json
recording.arec recording.cursor.json transcript.live.json transcript.json frames.json
disclosure.json speech-words.json recording-storage.json capture.sqlite3
""".split()


class Project(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        self.addCleanup(patch.stopall)
        patch.object(upstream, "ROOT", self.dir).start()
        patch.object(upstream, "LOCK", self.dir / "upstream.lock.json").start()
        self.git("init", "-q", "--object-format=sha1")
        shutil.copy(ROOT / ".gitignore", self.dir)
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@users.noreply.github.com")

    def git(self, *args, data=None):
        return subprocess.check_output(["git", "-c", "core.ignorecase=false", *args],
                                       cwd=self.dir, input=data)

    def commit(self, files, parent=None):
        entries = {key: ("100644", upstream.oid("hash-object", "-w", "--stdin", data=val.encode()))
                   for key, val in files.items()}
        return upstream.oid("commit-tree", upstream.tree(entries), "-m", "Sample",
                            *(["-p", parent] if parent else []))

    def test_ignore_policy_and_source_exceptions(self):
        paths = {"nested/" + path for path in SAMPLES}
        keep = ["cli/src/local/agentPlan.ts", "desktop/src/vendor/lib/screenshots/render.ts",
                "desktop/src-tauri/src/agent_bridge.rs", "cli/skills/clipy/SKILL.md"]
        data = ("\n".join(sorted(paths) + keep) + "\n").encode()
        result = self.git("check-ignore", "--no-index", "--stdin", data=data)
        self.assertEqual(paths, set(result.decode().splitlines()))
        for path in keep:
            privacy.check_name(path)

    def test_synthetic_sensitive_values_never_appear_in_errors(self):
        for data in (b"sk-" + b"x" * 40, b"API_KEY='" + b"A1" * 24 + b"'", b"\0\x89PNG",
                     b"data:image/png;base64," + b"X" * 120, b"/" + b"Users/" + b"example/test"):
            with self.assertRaises(ValueError) as result:
                privacy.check_text("sample.py", data)
            self.assertNotIn(data, str(result.exception).encode())

    def test_only_the_staged_bytes_count(self):
        for name, text in [("demo.png", "text"), ("trace.json", "{}"), ("notes.md", "sk-" + "a" * 34)]:
            self.git("read-tree", "--empty")
            file = self.dir / name
            file.write_text(text)
            self.git("add", "-f", name)
            file.write_text("clean")
            result = subprocess.run([sys.executable, ROOT / "tools/privacy.py", "staged"],
                                    cwd=self.dir, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(name.encode(), result.stderr)

    def test_safe_tip_does_not_hide_unsafe_parent(self):
        parent = self.commit({"demo.mp4": "fake"})
        tip = self.commit({"safe.md": "hello"}, parent)
        ref = f"refs/heads/main {tip} refs/heads/main {'0' * 40}\n"
        result = subprocess.run([sys.executable, ROOT / "tools/privacy.py", "push"],
                                cwd=self.dir, text=True, input=ref, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("demo.mp4", result.stderr)

    def test_assets_are_ignored_and_modified_files_survive(self):
        name = "desktop/src-tauri/sounds/sample.wav"
        app = self.commit({"file.ts": "app", name: "test data"})
        cli = self.commit({"file.ts": "cli"})
        lock = upstream.snapshot(dict(app=app, cli=cli))
        upstream.restore(lock)
        self.assertEqual((self.dir / name).read_text(), "test data")
        (self.dir / name).write_text("user edit")
        with self.assertRaises(ValueError):
            upstream.restore(lock)
        self.assertEqual((self.dir / name).read_text(), "user edit")

    def test_two_sources_preview_apply_and_conflict(self):
        from argparse import Namespace
        base = self.commit({"core.ts": "upstream\n", "ui.ts": "old\n"})
        cli = self.commit({"main.ts": "cli v1\n"})
        lock = upstream.snapshot(dict(app=base, cli=cli))
        local = self.commit({"core.ts": "local\n", "ui.ts": "old\n", "cli/main.ts": "cli v1\n",
                             ".gitignore": (self.dir / ".gitignore").read_text(),
                             "upstream.lock.json": json.dumps(lock)})
        self.git("update-ref", "HEAD", local)
        self.git("read-tree", "-u", "--reset", local)
        app2 = self.commit({"core.ts": "upstream\n", "ui.ts": "new\n"}, base)
        cli2 = self.commit({"main.ts": "cli v2\n"}, cli)
        args = Namespace(app=app2, cli=cli2, apply=False)
        upstream.sync(lock, args)
        self.assertFalse(self.git("status", "--porcelain"))
        args.apply = True
        upstream.sync(lock, args)
        self.assertEqual((self.dir / "core.ts").read_text(), "local\n")
        self.assertEqual((self.dir / "ui.ts").read_text(), "new\n")
        self.assertEqual((self.dir / "cli/main.ts").read_text(), "cli v2\n")
        self.assertEqual(upstream.pins_for(upstream.read_lock()), {"app": app2, "cli": cli2})
        with self.assertRaises(ValueError):
            upstream.sync(lock, args)
        bad = self.commit({"core.ts": "conflict\n", "ui.ts": "old\n"}, base)
        other = upstream.snapshot(dict(app=bad, cli=cli))
        with self.assertRaisesRegex(ValueError, "conflicts"):
            upstream.merge(lock["base_tree"], other["base_tree"])
        self.assertEqual((self.dir / "core.ts").read_text(), "local\n")


if __name__ == "__main__":
    unittest.main()
