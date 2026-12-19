import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appData } from "./platform.js";
import { pipeline } from "node:stream/promises";
import type { Deps, LocalConfig, TranscribeResult } from "./ports.js";

const routes = {
  "ark-agent-plan": "https://ark.cn-beijing.volces.com/api/plan/v3",
  "ark-api": "https://ark.cn-beijing.volces.com/api/v3",
};
type Provider = keyof typeof routes;
type Profile = { model: string; apiModel: string; provider: Provider };
const lite = "doubao-seed-2-1-lite-260915";
const defaults: Profile = { model: lite, apiModel: lite, provider: "ark-agent-plan" };
export const profile = join(appData, "agent-plan.json");
function recordingRoot(): string {
  const dir = dirname(profile);
  const settings = (file: string) => {
    try { return JSON.parse(readFileSync(join(dir, file), "utf8")); }
    catch { return undefined; }
  };
  const stored = settings("settings.json")?.recordings_location;
  const folder = (stored === undefined ? settings("default-library.json") : stored)?.folder;
  if (typeof folder === "string" && isAbsolute(folder)) return folder;
  return stored === undefined ? join(homedir(), "Movies/Clipy") : dir;
}
export const recordings = recordingRoot();
const bin = dirname(fileURLToPath(import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
export const helper = join(bin, "clipy-plan-asr" + exe);
export const ffmpeg = (process.platform === "darwin" ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
  : process.platform === "win32" ? [join(bin, "ffmpeg.exe")] : [join(bin, "ffmpeg"), "/usr/bin/ffmpeg"]).find(existsSync);

function readProfile(): Profile {
  const valid = (id: unknown) => typeof id === "string" && [lite, "deepseek-v4-1-flash-261017", "glm-5-3-flash-260828"].includes(id);
  const provider = (p: unknown) => p === "ark-api" || p === "ark-agent-plan";
  try {
    const p = JSON.parse(readFileSync(profile, "utf8"));
    if (valid(p?.model)) {
      if (Object.keys(p).length === 1) return { ...defaults, model: p.model };
      if (valid(p.apiModel)) {
        const { model, apiModel } = p;
        if (Object.keys(p).length === 3 && provider(p.provider)) return { provider: p.provider, model, apiModel };
        // Accept the previous split profile only if both routes already agree.
        if (Object.keys(p).length === 4 && provider(p.textProvider) && p.speechProvider === p.textProvider)
          return { provider: p.textProvider, model, apiModel };
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaults;
  }
  throw new Error("方舟配置无效，已停用远程处理。请在 Clipy Local 设置中重新保存。");
}

const slots = {
  plan: ["ark-agent-plan", "online.clipy.local.agent-plan", "ARK_AGENT_PLAN_API_KEY"],
  api: ["ark-api", "online.clipy.local.ark-api", "ARK_API_KEY"],
  speech: ["ark-speech", "online.clipy.local.ark-speech", "ARK_TTS_X_API_KEY"],
};
function readKey(slot: keyof typeof slots) {
  const [account, service, env] = slots[slot];
  try {
    const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 } as const;
    let key = "";
    if (process.platform === "darwin") {
      key = execFileSync("/usr/bin/security", ["find-generic-password", "-a", account, "-s", service, "-w"],
        { ...options, stdio: [...options.stdio] }).trim();
    } else if (process.platform === "linux") {
      key = execFileSync("/usr/bin/secret-tool", ["lookup", "service", service, "account", account],
        { ...options, stdio: [...options.stdio] }).trim();
    } else if (process.platform === "win32" && existsSync(join(appData, service + ".dpapi"))) {
      const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      key = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
        "$b=[IO.File]::ReadAllBytes((Join-Path $env:APPDATA 'online.clipy.local\\" + service + ".dpapi')); " +
        "[Console]::Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))"],
        { ...options, stdio: [...options.stdio] }).trim();
    }
    if (key) return key;
  } catch { /* Only consult the environment variable for this exact credential. */ }
  return process.env[env]?.trim() ?? "";
}

export function config(): LocalConfig {
  const p = readProfile();
  const api = p.provider === "ark-api";
  const plan = api ? "" : readKey("plan");
  return {
    telemetry: false,
    modelPreset: p.provider,
    model: { model: api ? p.apiModel : p.model, baseUrl: routes[p.provider], apiKey: api ? readKey("api") : plan },
    transcription: { kind: p.provider, apiKey: api ? readKey("speech") : plan,
      model: "volc.seedasr.sauc.duration" },
  };
}

// CLI setup, status, file reads, and the local bridge need no fetch at all.
export function restrictNetwork() {
  const send = globalThis.fetch;
  let endpoint = "";
  globalThis.fetch = (input, init) => {
    if (!endpoint || input !== endpoint || init?.method !== "POST")
      throw new Error("仅允许使用已选定的方舟文本服务。");
    return send(input, { ...init, redirect: "error" });
  };
  return (cfg: LocalConfig) => {
    endpoint = "";
    if (cfg.transcription.kind !== cfg.modelPreset) throw new Error("语音和文本必须使用同一套方舟服务。");
    if (cfg.modelPreset !== "ark-api" && cfg.modelPreset !== "ark-agent-plan") throw new Error("未知服务");
    endpoint = routes[cfg.modelPreset] + "/chat/completions";
  };
}

export const transcribe: Deps["transcribe"] = async (input, cfg, options) => {
  if (!ffmpeg || (cfg.kind !== "ark-agent-plan" && cfg.kind !== "ark-api") || !cfg.apiKey) throw new Error("缺少 ffmpeg 或所选方舟语音密钥");
  const signal = options?.signal;
  const audio = spawn(ffmpeg, ["-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
    "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg", "-i", input,
    "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
    { signal, windowsHide: true, env: {}, stdio: ["ignore", "pipe", "ignore"] });
  const env = cfg.kind === "ark-api" ? "ARK_TTS_X_API_KEY" : "ARK_AGENT_PLAN_API_KEY";
  const asr = spawn(helper, [cfg.kind], { signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { [env]: cfg.apiKey } });
  let text = "";
  asr.stdout.setEncoding("utf8").on("data", chunk => { text += chunk; });
  asr.stderr.resume();
  const finish = (proc: typeof audio | typeof asr, error: string) => new Promise<void>((ok, fail) => {
    proc.on("error", () => fail(new Error(error)));
    proc.on("close", (code) => code === 0 ? ok() : fail(new Error(error)));
  });
  try {
    await Promise.all([finish(audio, "无法解码本地音频"), finish(asr, "方舟语音识别失败"),
      pipeline(audio.stdout, asr.stdin, { signal })]);
    const result: TranscribeResult = JSON.parse(text);
    if (!Array.isArray(result.segments) || result.language !== "zh") throw new Error("无效的中文转写结果");
    return result;
  } finally {
    if (audio.exitCode === null) audio.kill();
    if (asr.exitCode === null) asr.kill();
  }
};
