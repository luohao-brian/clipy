import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { desktopPaths, environmentRecord, installIdentity } from "./install-desktop.mjs";

for (const platform of ["linux", "win32"]) {
  test(platform + " upgrades keep the installed profile and reject a changed app identity", () => {
    const home = join("/", "Test User");
    const env = { LOCALAPPDATA: join(home, "Local"), APPDATA: join(home, "Roaming"), XDG_DATA_HOME: join(home, "data") };
    const { app } = desktopPaths(home, env, platform);
    const native = { identifier: "online.clipy.local", edition: "local" };
    const identity = installIdentity(home, env, platform, app, native);
    const base = platform === "win32" ? env.APPDATA : env.XDG_DATA_HOME;
    assert.equal(identity.data, join(base, native.identifier));
    assert.deepEqual(installIdentity(home, env, platform, app, native, identity), identity);
    for (const changed of [{ identifier: "online.clipy.local.dev" }, { edition: "cloud" }]) {
      assert.throws(() => installIdentity(home, env, platform, app, { ...native, ...changed }, identity), /身份/);
    }
    const moved = { ...env, APPDATA: join(home, "moved"), XDG_DATA_HOME: join(home, "moved") };
    assert.throws(() => installIdentity(home, moved, platform, app, native, identity), /授权目录/);
    assert.throws(() => installIdentity(home, env, platform, join(app, "v2"), native, identity), /授权目录/);
    assert.throws(() => installIdentity(home, env, platform, identity.data, native), /授权目录/);
  });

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
    assert.equal(entry.name, "Clipy Local");
    assert.ok(entry.aliases.includes("clipy.local"));
    const [cli, gui] = entry.interfaces;
    assert.deepEqual(entry.interfaces.map(v => [v.id, v.type]), [["cli", "cli"], ["desktop", "gui"]]);
    assert.equal(entry.entrypoints[cli.entrypoint], win ? node : paths.launcher);
    assert.deepEqual(cli.prefix, win ? [join(paths.app, "index.mjs")] : []);
    assert.equal(entry.entrypoints[gui.entrypoint], join(paths.app, win ? "clipy-desktop.exe" : "clipy-desktop"));
    if (win) assert.equal(cli.entrypoint, entry.mcp.entrypoint);
    assert.equal(entry.entrypoints[entry.mcp.entrypoint], node);
    assert.deepEqual(entry.mcp, { id: "clipy", transport: "stdio", entrypoint: 2, args: [join(paths.app, "index.mjs"), "mcp"] });
    assert.ok(Buffer.byteLength(entry.purpose) <= 256);
    assert.ok(entry.usage.examples.some(x => x.includes("doctor")));
  });
}
