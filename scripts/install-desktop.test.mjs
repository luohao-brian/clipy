import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { desktopPaths, environmentRecord } from "./install-desktop.mjs";

for (const platform of ["linux", "win32"]) {
  test(platform + " installs a user-scoped CUA stdio server with absolute, separate arguments", () => {
    const home = join("/", "Test User");
    const env = { LOCALAPPDATA: join(home, "Local"), APPDATA: join(home, "Roaming"), XDG_DATA_HOME: join(home, "data") };
    const paths = desktopPaths(home, env, platform);
    const win = platform === "win32";
    const node = win ? join(home, "Node JS", "node.exe") : "/usr/bin/node";
    assert.equal(paths.record, join(win ? env.LOCALAPPDATA : join(home, ".local", "share"), "my-cua", "software", "clipy.environment.json"));
    assert.equal(paths.skill, join(home, ".agents", "skills", "clipy", "SKILL.md"));
    if (win) assert.equal(paths.launcher, join(env.APPDATA, "npm", "clipy.cmd"));
    else assert.equal(paths.shortcut, join(env.XDG_DATA_HOME, "applications", "clipy-local.desktop"));
    const record = environmentRecord(paths, "0.24.0-local.6", node, platform);
    assert.equal(record.schema_version, 2);
    assert.equal(record.writer, "desktop_install");
    assert.equal(record.operation_id, null);
    assert.equal(record.entries.length, 1);
    const [entry] = record.entries;
    assert.equal(entry.id, "clipy");
    assert.equal(entry.scope, "user");
    assert.equal(entry.entrypoints[entry.mcp.entrypoint], node);
    assert.deepEqual(entry.mcp, { id: "clipy", transport: "stdio", entrypoint: 2, args: [join(paths.app, "index.mjs"), "mcp"] });
    assert.ok(Buffer.byteLength(entry.purpose) <= 256);
    assert.ok(entry.usage.examples.some(x => x.includes("doctor")));
  });
}
