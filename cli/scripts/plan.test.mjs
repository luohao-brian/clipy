import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const support = process.platform === "linux" ? ".local/share" : process.platform === "win32" ? "AppData/Roaming" : "Library/Application Support";
const isolated = home => ({ HOME: home, USERPROFILE: home, APPDATA: join(home, support), SystemRoot: process.env.SystemRoot });
const run = (...args) => spawnSync(process.execPath, ["dist/index.js", ...args, "--json"], {
  encoding: "utf8", timeout: 8000, env: { ...process.env, CLIPY_MODEL_BASE_URL: "https://invalid.invalid", CLIPY_TRANSCRIBE: "openai", CLIPY_API_URL: "https://invalid.invalid" }
});

for (const argv of [["login"],["upload","a.mp4"],["update"],["share"],["models","download"],["local","setup"],
  ["record","--source","chrome"],["context","import","https://example.invalid/a.mp4"],
  ["context","import","file://localhost/a.mov"],["context","import","a.mp4","--sync"],["record","--api-url","https://example.invalid"]]) {
  test("deny " + argv[0] + " " + (argv[1] || ""), () => {
    const res = run(...argv);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).ok, false);
  });
}
test("public status has only allowed providers and no credentials", () => {
  const res = run("doctor");
  const state = JSON.parse(res.stdout);
  for (const provider of [state.provider,state.speechProvider]) assert.ok(["ark-agent-plan","ark-api"].includes(provider));
  assert.equal(state.provider, state.speechProvider);
  assert.equal(state.language,"zh-CN");
  assert.equal(state.speech,"volc.seedasr.sauc.duration");
  assert.doesNotMatch(res.stdout,/invalid\.invalid|apiKey|bearer|token/i);
});
test("shipped command has no vendor host, uploader or speech installer", () => {
  const source = readFileSync("dist/index.js","utf8");
  assert.doesNotMatch(source, /clipy\.online|clipy upload|npm install|yt-dlp|sherpa-onnx/);
});
test("muted input stays local and produces a timeline gap without credentials", () => {
  const res = spawnSync("dist/clipy-plan-asr", [], {
    input: Buffer.alloc(32000), env: { ARK_AGENT_PLAN_API_KEY: "" }, timeout: 3000, encoding: "utf8",
  });
  assert.equal(res.status, 0);
  const outcome = JSON.parse(res.stdout);
  assert.equal(outcome.engine, "silence");
  assert.equal(outcome.gaps[0].endMs, 1000);
  assert.deepEqual(outcome.segments, []);
});

test("ASR rejects an unknown route before reading stdin", () => {
  const res = spawnSync("dist/clipy-plan-asr", ["other"], { input: Buffer.alloc(32000), env: {}, encoding: "utf8" });
  assert.notEqual(res.status, 0);
});
test("ARK API speech cannot reuse a Plan key", () => {
  const res = spawnSync("dist/clipy-plan-asr", ["ark-api"], { input: Buffer.alloc(32000), env: { ARK_AGENT_PLAN_API_KEY: "not-a-credential" }, encoding: "utf8" });
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stderr, /not-a-credential/);
});

test("one provider controls both routes, compatible old profiles only", t => {
  const home = mkdtempSync(join(tmpdir(), "clipy-profile-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, support, "online.clipy.local");
  mkdirSync(dir, { recursive: true });
  const doctor = profile => {
    writeFileSync(join(dir, "agent-plan.json"), JSON.stringify(profile));
    return spawnSync(process.execPath, ["dist/index.js", "doctor", "--json"], {
      encoding: "utf8", timeout: 8000, env: { ...isolated(home), ARK_AGENT_PLAN_API_KEY: "dummy-plan", ARK_API_KEY: "dummy-api", ARK_TTS_X_API_KEY: "dummy-speech" }
    });
  };
  const ids = { model: "doubao-seed-2-1-lite-260915", apiModel: "glm-5-3-flash-260828" };
  const plan = "ark-agent-plan", api = "ark-api";
  for (const [profile, provider] of [
    [{ model: ids.model }, plan],
    [{ ...ids, provider: plan }, plan],
    [{ ...ids, provider: api }, api],
    [{ ...ids, textProvider: api, speechProvider: api }, api],
  ]) {
    const res = doctor(profile);
    assert.equal(res.status, 0);
    const state = JSON.parse(res.stdout);
    assert.equal(state.provider, provider);
    assert.equal(state.speechProvider, provider);
    assert.equal(state.model, provider === api ? ids.apiModel : ids.model);
    assert.doesNotMatch(res.stdout, /dummy-/);
  }
  for (const profile of [
    { ...ids, textProvider: plan, speechProvider: api },
    { ...ids, provider: "other" },
    { ...ids, provider: plan, speechProvider: plan },
    { ...ids, provider: api, apiModel: "custom-ep-1" },
  ]) {
    const res = doctor(profile);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).ok, false);
    assert.match(res.stdout, /配置无效/);
  }
});

test("reject invalid storage modes and flags on read-only commands", () => {
  for (const args of [["record","--storage","delete"],["doctor","--storage","light"],["session","stop","--storage","full"]]) {
    const res = run(...args);
    assert.equal(res.status, 2);
    assert.match(JSON.parse(res.stdout).error, /storage/);
  }
});

test("light import drops only the private copy, full keeps a playable copy, errors keep both", t => {
  const dir = mkdtempSync(join(tmpdir(), "clipy-archive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "source.mp4");
  const make = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=160x100:d=2", "-an", "-c:v", "libx264", file]);
  assert.equal(make.status, 0);
  const original = readFileSync(file);
  for (const mode of ["light","full"]) {
    const output = join(dir, mode);
    const res = run("context", "import", file, "--out", output, "--storage", mode);
    assert.equal(res.status, 0, res.stdout);
    const data = JSON.parse(res.stdout);
    assert.equal(data.videoRetained, mode === "full");
    assert.equal(data.storageMode, mode);
    assert.deepEqual(readFileSync(file), original);
    const read = JSON.parse(run("context", "read", output).stdout);
    assert.equal(read.videoRetained, data.videoRetained);
    assert.equal(read.content.includes("[recording.mp4](recording.mp4)"), mode === "full");
    assert.equal(read.content.includes("- Storage: light"), mode === "light");
    if (mode === "full") assert.deepEqual(readFileSync(data.video), original);
    else assert.throws(() => readFileSync(join(output,"recording.mp4")), {code:"ENOENT"});
  }
  const marked = join(dir, "marked");
  const notes = run("context", "import", file, "--out", marked, "--storage", "light",
    "--note", "0.5:First mark", "--note", "0.5:Second mark");
  assert.equal(notes.status, 0, notes.stdout);
  const result = JSON.parse(notes.stdout);
  assert.equal(result.planner, "rules");
  assert.equal(result.modelFallback, null);
  assert.equal(result.videoRetained, false);
  const read = name => JSON.parse(readFileSync(join(marked, name + ".json"), "utf8"));
  assert.deepEqual(read("transcript").segments, []);
  assert.deepEqual(read("agent-marks").map(n => n.text), ["First mark", "Second mark"]);
  assert.deepEqual(read("frames").map(f => [f.source, f.timestampMs]), [["narration", 500]]);
  const arec = readFileSync(result.arec, "utf8");
  assert.match(arec, /## Agent marks\n\n> 500 ms: First mark\n\n> 500 ms: Second mark/);
  assert.doesNotMatch(arec.split("## Transcript\n")[1], /First mark|Second mark/);
  const bad = join(dir, "invalid.mp4");
  writeFileSync(bad, "not a movie");
  const output = join(dir,"failed");
  const res = run("context", "import", bad, "--out",output,"--storage","light");
  assert.notEqual(res.status,0);
  assert.deepEqual(readFileSync(join(output,"recording.mp4")), readFileSync(bad));
});

test("library defaults, local pin and user preferences agree with the app", () => {
  const home = mkdtempSync(join(tmpdir(), "clipy-home-"));
  const profile = join(home, support, "online.clipy.local");
  mkdirSync(profile, {recursive:true});
  const root = () => {
    const res = spawnSync(process.execPath, ["dist/index.js", "doctor", "--json"], {
      env: { ...isolated(home), PATH: process.env.PATH }, encoding: "utf8", timeout: 8000,
    });
    return JSON.parse(res.stdout).recordings;
  };
  try {
    assert.equal(root(), join(home, "Movies/Clipy"));
    writeFileSync(join(profile, "default-library.json"), JSON.stringify({folder:home}));
    assert.equal(root(), home);
    writeFileSync(join(profile, "settings.json"), JSON.stringify({recordings_location:{folder:join(home,"custom")}}));
    assert.equal(root(), join(home,"custom"));
    writeFileSync(join(profile, "settings.json"), JSON.stringify({recordings_location:{folder:null}}));
    assert.equal(root(), profile);
  } finally { rmSync(home, { recursive:true, force:true }); }
});

function mcp(...calls) {
  const requests = [{ method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { method: "notifications/initialized" }, { method: "tools/list" },
    ...calls.map(([name, args]) => ({ method: "tools/call", params: { name, arguments: args } }))];
  const input = requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", ...(id === 1 ? {} : { id }), ...r })).join("\n") + "\n";
  const { status, stdout } = spawnSync(process.execPath, ["dist/index.js", "mcp"], { input, encoding: "utf8", timeout: 20000 });
  assert.equal(status, 0);
  const results = stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(results.map(r => r.id), requests.map((_, i) => i).filter(i => i !== 1));
  return results.map(r => r.result);
}

test("stdio MCP exposes the Local workflow, validates recording scopes and never takes credentials", () => {
  const [init, list, ...denied] = mcp(
    ["start_recording", {}], ["start_recording", { window: "1", display: "2" }],
    ["record", { window: "3", seconds: 1801 }], ["mark", { text: "note" }],
    ["abort_recording", { recordingId: "abc" }], ["stop_recording", {}],
    ["import_video", { path: "https://invalid.invalid/a.mp4" }],
    ["read_arec", { path: "\\\\share\\file.arec" }], ["doctor", { apiKey: "secret" }]);
  assert.equal(init.serverInfo.name, "clipy");
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.deepEqual(list.tools.map(t => t.name).sort(), ["abort_recording", "doctor", "import_video", "job_status",
    "list_recordings", "list_sources", "mark", "open_app", "read_arec", "record", "recording_status",
    "start_recording", "stop_recording"]);
  assert.equal(list.tools.every(t => t.inputSchema.type === "object" && !t.inputSchema.additionalProperties), true);
  const reads = list.tools.filter(t => t.annotations?.readOnlyHint);
  assert.deepEqual(reads.map(t => t.name).sort(), ["doctor", "job_status", "list_recordings", "read_arec", "recording_status"]);
  for (const t of reads) {
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.annotations.openWorldHint, false);
  }
  for (const r of denied) assert.equal(r.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /secret/);
});

test("stdio reads AREC in pages without splitting Unicode or requiring a running desktop", t => {
  const path = mkdtempSync(join(tmpdir(), "clipy-mcp-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const content = "录".repeat(11999) + "🎬结束";
  writeFileSync(join(path, "recording.arec"), content);
  const pages = mcp(["read_arec", { path }], ["read_arec", { path, offset: 11999 }]).slice(2)
    .map(r => JSON.parse(r.content[0].text));
  assert.equal(pages[0].nextOffset, 11999);
  assert.equal(pages[1].nextOffset, null);
  assert.equal(pages[0].content + pages[1].content, content);
});

test("terminal-only clients can discover and call the same stdio tools", () => {
  assert.equal(JSON.parse(run("list").stdout).length, 13);
  assert.equal(JSON.parse(run("describe", "record").stdout).inputSchema.properties.seconds.maximum, 1800);
  assert.equal(JSON.parse(run("call", "doctor").stdout).local, true);
  assert.equal(run("call", "abort_recording", "{}").status, 2);
});
