#!/usr/bin/env node
import { assertLocalPath } from "./local/platform.js";
import { client, serve } from "./local/mcp.js";
import { parseArgs } from "node:util";
import { storageInfo, storageMode } from "./local/storage.js";
import { basename, dirname, extname, join, resolve } from "node:path";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { bridgeRequest, listSources, readBridgeInfo, resolveCaptureSource } from "./macBridge.js";
import { config, ffmpeg, helper, profile, recordings, restrictNetwork, transcribe } from "./local/agentPlan.js";
import { processRecording } from "./local/pipeline.js";
import { readTranscriptFile } from "./local/transcriptFile.js";

const version = "0.24.0-local.9";
const help = `Clipy Local ${version} · 简体中文 · 方舟 Agent Plan / 方舟 API
clipy mcp                                         启动本地 stdio MCP 服务
clipy list | clipy describe <工具名> | clipy call <工具名> [JSON 或 -]
clipy doctor [--json]                              检查共享配置和本地录制器
clipy context import <本地视频> [--out 新目录] [--transcript 字幕文件] [--note "3.5:保存失败"]
clipy context read <目录或 recording.arec>          仅在本机读取
clipy sources                                     查看可录制窗口
clipy record --window <窗口名或 ID> --for 15 [--mic] [--system-audio]
clipy session start --display <显示器 ID> [--max 300] [--mic]
clipy mark "说明" | clipy session status|stop|abort
record、session start、context import 支持 --storage light|full。
默认跟随偏好设置。轻量模式校验成功后移除录制原片或导入副本，保留 AREC、截图和 JSON。不会删除导入源文件。
默认 --local，支持 --json。录制须指定 --window 或 --display，默认不录音。
音频、转写和操作信息仅交给所选方舟服务。录屏、截图及 AREC 文件保存在本机。`;

function localFile(input: string, allowed: string[]) {
  assertLocalPath(input);
  const file = realpathSync(input);
  assertLocalPath(file);
  if (!statSync(file).isFile() || !allowed.includes(extname(file).toLowerCase())) throw new Error("不支持此本地文件格式。");
  return file;
}

function seconds(value: string | undefined, fallback: number) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1800) throw new Error("录制时长必须为 1 至 1800 秒。");
  return n;
}

async function waitOrStop(sec: number) {
  await new Promise<void>(done => {
    const timer = setTimeout(finish, sec * 1000);
    function finish() {
      clearTimeout(timer);
      for (const sig of ["SIGINT","SIGTERM"]) process.off(sig, finish);
      done();
    }
    for (const sig of ["SIGINT","SIGTERM"]) process.once(sig, finish);
  });
}

async function main() {
  if (process.platform !== "win32") process.umask(0o077);
  if (process.argv.length === 3 && process.argv[2] === "mcp") return serve(version);
  const allowText = restrictNetwork();
  const { values: v, positionals: args } = parseArgs({ allowPositionals: true, strict: true, options: {
    local: { type: "boolean" }, json: { type: "boolean" }, version: { type: "boolean", short: "v" },
    help: { type: "boolean", short: "h" }, out: { type: "string" }, output: { type: "string" }, title: { type: "string" },
    "recording-id": { type: "string" }, source: { type: "string" }, window: { type: "string" }, display: { type: "string" },
    storage: { type: "string" }, for: { type: "string" }, max: { type: "string" }, mic: { type: "boolean" }, "system-audio": { type: "boolean" },
    transcript: { type: "string" }, note: { type: "string", multiple: true },
  } });
  const [cmd, sub, arg] = args;
  if (v.storage !== undefined && (v.storage !== "full" && v.storage !== "light" ||
      !(cmd === "record" || cmd === "session" && sub === "start" || cmd === "context" && sub === "import"))) {
    throw new Error("仅录制或导入时可以指定 --storage light 或 full。");
  }
  if (v.version) return console.log(version);
  if (!cmd || v.help || cmd === "help") return console.log(help);
  if (v.source && !["screen","mac-screen"].includes(v.source)) throw new Error("仅允许本机屏幕或窗口。");
  const print = (obj: unknown, plain?: string) => console.log(!v.json && plain ? plain : JSON.stringify(obj, null, v.json ? 0 : 2));
  if (cmd === "list" && !sub || cmd === "describe" && !arg || cmd === "call" && args.length <= 3)
    return print(await client(cmd, sub, arg));
  const notes = (v.note ?? []).map(raw => {
    const m = /^(\d+(?:\.\d+)?):\s*(.+)$/.exec(raw);
    if (!m) throw new Error('标记格式示例 --note "3.5:保存失败"');
    return { startMs: Math.round(Number(m[1]) * 1000), text: m[2] };
  });
  if (cmd === "context" && sub === "read" && args.length === 3) {
    assertLocalPath(arg);
    const p = statSync(arg).isDirectory() ? join(arg, "recording.arec") : arg;
    const path = localFile(p, [".arec"]);
    const content = readFileSync(path, "utf8");
    return print({ ok: true, path, content, ...storageInfo(dirname(path)) }, content);
  }
  if ((cmd === "doctor" && !sub) || (cmd === "local" && sub === "status" && !arg)) {
    const cfg = config();
    let app: unknown = null;
    try { app = await bridgeRequest(readBridgeInfo("local"), "status"); } catch { /* useful even without desktop */ }
    const speechKey = "apiKey" in cfg.transcription && !!cfg.transcription.apiKey;
    const ok = Boolean(cfg.model?.apiKey && speechKey && ffmpeg && existsSync(helper));
    print({ ok, local: true, storageMode: storageMode(), provider: cfg.modelPreset, model: cfg.model?.model, hasKey: Boolean(cfg.model?.apiKey),
      speechProvider: cfg.transcription.kind, hasSpeechKey: speechKey,
      speech: "model" in cfg.transcription && cfg.transcription.model, language: "zh-CN",
      profile, recordings, ffmpeg, asr: existsSync(helper), app });
    if (!ok) process.exitCode = 1;
    return;
  }
  if (cmd === "context" && sub === "import" && args.length === 3) {
    const file = localFile(arg, [".mp4", ".m4v", ".mov", ".mkv", ".avi", ".webm", ".ts", ".mpg", ".mpeg"]);
    const transcript = v.transcript ? await readTranscriptFile(localFile(v.transcript, [".vtt",".srt",".json"])) : null;
    const cfg = config();
    if (!ffmpeg || !existsSync(helper)) throw new Error("缺少解码或转写工具，请运行 clipy doctor。");
    if (!cfg.model?.apiKey) cfg.model = null;
    allowText(cfg);
    const out = v.out ?? v.output;
    if (out) assertLocalPath(out);
    const dir = out ? resolve(out) : join(recordings, "import-" + new Date().toISOString().replaceAll(":", "-"));
    if (!out) await mkdir(recordings, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 }); // Never merge with, overwrite or delete an existing take.
    const result = await processRecording({
      storageMode: v.storage ?? storageMode(), dir, videoPath: file, deps: { transcribe }, config: cfg, ffmpegPath: ffmpeg, transcript,
      title: v.title || basename(file), narration: notes, compiler: "Clipy Local " + version,
      origin: { kind: "import", fileName: basename(file) },
    });
    const ok = !result.storageWarning && !result.modelFallback && !result.warnings.some(w => w.startsWith("Transcription failed:"));
    print({ ok, local: true, provider: cfg.modelPreset, speechProvider: cfg.transcription.kind, ...result, arec: result.arecPath, video: result.videoRetained ? join(dir, "recording.mp4") : null },
      [...result.warnings, result.arecPath].join("\n"));
    if (!ok) process.exitCode = 1;
    return;
  }
  const once = cmd === "record" && args.length === 1;
  const start = once || cmd === "session" && sub === "start" && !arg;
  const control = cmd === "session" && ["stop", "abort", "status"].includes(sub) && !arg;
  const mark = cmd === "mark" && args.length === 2 && sub.trim();
  if (!start && !control && !mark && !(cmd === "sources" && !sub)) throw new Error("本地版未开放该命令。运行 clipy --help 查看可用功能。");
  const info = readBridgeInfo("local");
  const status = await bridgeRequest(info, "status");
  if (status.edition !== "local" || status.signedIn !== false || status.localTakes !== true)
    throw new Error("录制器不是已验证的本地版本。");
  if (cmd === "sources") return print(await listSources(info));
  const recordingId = v["recording-id"];
  const activeId = (status.agentSession as { recordingId?: string } | null)?.recordingId;
  if (recordingId && recordingId !== activeId && !(sub === "stop" && !activeId))
    throw new Error("录制编号与当前会话不匹配。");
  if (mark) return print(await bridgeRequest(info, "mark", { text: sub, recordingId }));
  let startedId: unknown;
  if (start) {
    if (!v.window && !v.display) throw new Error("请先用 clipy sources 确认要录制的窗口或屏幕。");
    const target = await resolveCaptureSource(info, { window: v.window, display: v.display });
    const sec = seconds(v.for ?? v.max, once ? 15 : 300);
    if (status.storageMode !== "light" && status.storageMode !== "full") throw new Error("请启动支持保存方式的 Clipy Local。");
    const mode = v.storage ?? status.storageMode;
    const result = await bridgeRequest(info, "start", {
      storageMode: mode,
      local: true, maxSec: Math.min(1800, sec + (once ? 10 : 0)), title: v.title,
      source: target.source, notes, audio: { includeMic: !!v.mic, includeSystemAudio: !!v["system-audio"] },
    });
    startedId = result.recordingId;
    const echo = result.audio as { includeMic?: boolean; includeSystemAudio?: boolean } | undefined;
    if (result.storageMode !== mode || result.local !== true || (v.window && result.windowCapture !== "window") ||
        echo?.includeMic !== !!v.mic || echo?.includeSystemAudio !== !!v["system-audio"]) {
      await bridgeRequest(info, "abort", { recordingId: startedId });
      throw new Error("本地保存、窗口范围或音频选项不符，已中止。");
    }
    if (!once) return print(result);
    await waitOrStop(sec);
  }
  const result = await bridgeRequest(info, once ? "stop" : sub, { recordingId: startedId ?? recordingId });
  if (result.status === "failed" || result.storageWarning) process.exitCode = 1;
  print({ ...result, arec: result.arecPath });
}

main().catch((error: Error) => {
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(error.message);
  process.exitCode = 2;
});
