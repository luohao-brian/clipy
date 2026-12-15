import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
  const dir = join(home, "Library/Application Support/online.clipy.local");
  mkdirSync(dir, { recursive: true });
  const doctor = profile => {
    writeFileSync(join(dir, "agent-plan.json"), JSON.stringify(profile));
    return spawnSync(process.execPath, ["dist/index.js", "doctor", "--json"], {
      encoding: "utf8", timeout: 8000, env: { HOME: home, ARK_AGENT_PLAN_API_KEY: "dummy-plan", ARK_API_KEY: "dummy-api", ARK_TTS_X_API_KEY: "dummy-speech" }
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
  const bad = join(dir, "invalid.mp4");
  writeFileSync(bad, "not a movie");
  const output = join(dir,"failed");
  const res = run("context", "import", bad, "--out",output,"--storage","light");
  assert.notEqual(res.status,0);
  assert.deepEqual(readFileSync(join(output,"recording.mp4")), readFileSync(bad));
});

test("library defaults, local pin and user preferences agree with the app", () => {
  const home = mkdtempSync(join(tmpdir(), "clipy-home-"));
  const profile = join(home, "Library/Application Support/online.clipy.local");
  mkdirSync(profile, {recursive:true});
  const root = () => {
    const res = spawnSync(process.execPath, ["dist/index.js", "doctor", "--json"], {
      env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 8000,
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
