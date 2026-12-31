import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { recordings } from "./agentPlan.js";
import { assertLocalPath } from "./platform.js";
import { storageInfo } from "./storage.js";
import type { BridgeSources } from "../macBridge.js";

// Run the pinned CLI in a separate process. Each take resolves its current
// provider once. The server never accepts a command line, URL or credential.
const entry = fileURLToPath(import.meta.url);
type Result = Record<string, unknown>;
type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
function reply(value: unknown, isError = false): Reply {
  return { content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}
function cli(...args: string[]): Promise<Result> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [entry, "--json", ...args], {
      encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      try {
        const result = JSON.parse(stdout);
        if (error && !result.arec && !(args[0] === "doctor" && result.local))
          return reject(new Error(result.error || "Clipy 命令未完成"));
        resolve(result);
      } catch { reject(new Error("Clipy 没有返回有效的 JSON 回执")); }
    });
  });
}

async function openApp() {
  const current = await cli("doctor");
  if (current.app) return current;
  const mac = process.platform === "darwin";
  const exe = mac ? "/usr/bin/open" : join(dirname(entry), process.platform === "win32" ? "clipy-desktop.exe" : "clipy-desktop");
  const args = mac ? ["/Applications/Clipy Local.app"] : [];
  if (!existsSync(exe)) throw new Error("找不到随包安装的 Clipy Local。");
  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  child.unref();
  for (let i = 0; i < 24; i++) {
    await delay(500);
    const state = await cli("doctor");
    if (state.app) return state;
  }
  throw new Error("请检查桌面上的 Clipy Local 设置和启动状态。");
}

const empty = z.strictObject({});
const text = z.string().trim().min(1).max(1000);
const file = text.refine(path => {
  try { assertLocalPath(path); return isAbsolute(path); } catch { return false; }
}, "必须是桌面上的本地绝对路径");
const storage = z.enum(["light", "full"]).optional();
const seconds = z.number().int().min(1).max(1800);
const page = { offset: z.number().int().nonnegative().default(0) };
const id = z.string().regex(/^[0-9]+$/);
const take = { recordingId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) };
const common = {
  title: text.optional(), storage,
  notes: z.array(z.strictObject({ startMs: z.number().int().min(0).max(86400000), text })).max(30).optional(),
};
const capture = z.strictObject({
  ...common, window: id.optional(), display: id.optional(),
  mic: z.boolean().default(false), systemAudio: z.boolean().default(false),
});
function commonArgs(a: z.infer<typeof capture> | z.infer<typeof imported>) {
  const args = [];
  if (a.title) args.push("--title=" + a.title);
  if (a.storage) args.push("--storage=" + a.storage);
  for (const note of a.notes ?? []) args.push("--note=" + note.startMs / 1000 + ":" + note.text);
  return args;
}
function sourceArgs(a: z.infer<typeof capture>) {
  if (!!a.window === !!a.display) throw new Error("必须且只能指定一个窗口或显示器 ID。");
  const args = [a.window ? "--window=" + a.window : "--display=" + a.display, ...commonArgs(a)];
  if (a.mic) args.push("--mic");
  if (a.systemAudio) args.push("--system-audio");
  return args;
}
const imported = z.strictObject({ ...common, path: file, transcript: file.optional(), out: file.optional() });

// A long model call can outlive CUA's per-call deadline. Keep its receipt in
// this stdio session instead of sending a second stop or import.
const jobs = new Map<string, Reply | null>();
async function waitFor(work: Promise<Result>) {
  // Keep a usable AREC accessible when a provider failed. CUA hides
  // isError payloads from some clients, including their output paths.
  const result = work.then(value => {
    if (value.arec && value.status !== "failed" && (value.ok === false || value.storageWarning))
      return reply({ ...value, ok: false, status: "partial" });
    return reply(value, value.status === "failed" || value.ok === false);
  }, e => reply({ error: e.message }, true));
  const done = await Promise.race([result, delay(8000, null, { ref: false })]);
  if (done) return done;
  const jobId = randomUUID();
  jobs.set(jobId, null);
  void result.then(r => jobs.set(jobId, r));
  return reply({ jobId, status: "processing", next: "job_status" });
}

// Only reads of Clipy state and local recordings qualify. Enumerating
// other windows and launching the desktop require separate permissions.
const localReads = new Set(["doctor", "recording_status", "job_status", "list_recordings", "read_arec"]);
function tool<S extends z.ZodType>(name: string, description: string, schema: S, run: (args: z.infer<S>) => Promise<Reply>) {
  return {
    name, description, inputSchema: z.toJSONSchema(schema, { io: "input" }),
    ...(localReads.has(name) && { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }),
    call: (args: unknown) => run(schema.parse(args)),
  };
}
const tools = [
  tool("doctor", "检查本地版、语音与文本配置、解码器及桌面连接。hasKey 和 hasSpeechKey 只返回布尔值。", empty,
    async () => reply(await cli("doctor"))),
  tool("open_app", "打开本桌面安装的 Clipy Local。首次录制需要在桌面确认授权。", empty, async () => reply(await openApp())),
  tool("list_sources", "按应用名或标题筛选窗口，使用返回的数字字符串 id。仅在明确要求整屏时选显示器。", z.strictObject({ query: text.optional(), ...page }),
    async ({ query, offset }) => {
      const { windows, displays } = await cli("sources") as unknown as BridgeSources;
      const matches = windows.filter(w => !query || (w.app_name + " " + w.title).toLowerCase().includes(query.toLowerCase()));
      const label = <T extends { id: number }>(value: T) => ({ ...value, id: String(value.id) });
      return reply({ windows: matches.slice(offset, offset + 30).map(label), displays: query ? [] : displays.map(label),
        total: matches.length, nextOffset: offset + 30 < matches.length ? offset + 30 : null });
    }),
  tool("start_recording", "开始录制。window 或 display 二选一，默认静音。首次需桌面授权，收到 jobId 时用 job_status 等待 recordingId。", capture.extend({ maxSeconds: seconds.default(300) }),
    async a => waitFor(cli("session", "start", "--max=" + a.maxSeconds, ...sourceArgs(a)))),
  tool("record", "定时录制指定窗口或显示器。超过等待时间用 job_status 取回结果。", capture.extend({ seconds }),
    async a => waitFor(cli("record", "--for=" + a.seconds, ...sourceArgs(a)))),
  tool("recording_status", "查看录制状态、活动编号、音频、标记数和处理状态。", empty, async () => reply(await cli("session", "status"))),
  tool("mark", "为本次启动的录制添加本地标记并按时间截图。标记与语音转写分开保存。", z.strictObject({ ...take, text }),
    async a => reply(await cli("mark", "--recording-id=" + a.recordingId, "--", a.text))),
  tool("stop_recording", "停止指定录制并生成本地 AREC。若返回 jobId，调用 job_status，避免重复停止。", z.strictObject(take),
    async a => waitFor(cli("session", "stop", "--recording-id=" + a.recordingId))),
  tool("abort_recording", "丢弃指定录制。仅在确认要放弃时使用。", z.strictObject({ ...take, discard: z.literal(true) }),
    async a => reply(await cli("session", "abort", "--recording-id=" + a.recordingId))),
  tool("import_video", "从本桌面导入视频，可指定本地字幕和新目录。保留源文件。", imported,
    async a => waitFor(cli("context", "import", a.path, ...commonArgs(a), ...(a.transcript ? ["--transcript=" + a.transcript] : []), ...(a.out ? ["--out=" + a.out] : [])))),
  tool("job_status", "查询同一 MCP 会话中进行的录制、停止或导入任务。", z.strictObject({ jobId: z.uuid() }),
    async ({ jobId }) => {
      if (!jobs.has(jobId)) throw new Error("本会话中找不到该任务。");
      return jobs.get(jobId) ?? reply({ jobId, status: "processing" });
    }),
  tool("list_recordings", "列出当前资料库中的录制和导入文件。", z.strictObject(page), async ({ offset }) => {
    const paths: string[] = [];
    for (const root of [recordings, join(recordings, "local-recordings")]) {
      if (!existsSync(root)) continue;
      for (const dir of await readdir(root, { withFileTypes: true })) {
        const path = join(root, dir.name, "recording.arec");
        if (dir.isDirectory() && existsSync(path)) paths.push(path);
      }
    }
    paths.sort().reverse();
    return reply({ recordings: paths.slice(offset, offset + 30).map(arec => ({ arec, ...storageInfo(dirname(arec)) })),
      total: paths.length, nextOffset: paths.length > offset + 30 ? offset + 30 : null });
  }),
  tool("read_arec", "在本桌面分页读取 AREC。path 指向文件或录制目录，nextOffset 用于下一页。", z.strictObject({ path: file, ...page }),
    async ({ path, offset }) => {
      const info = await cli("context", "read", path);
      const body = String(info.content);
      let end = Math.min(body.length, offset + 12000);
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
      return reply({ ...info, content: body.slice(offset, end), nextOffset: end < body.length ? end : null });
    }),
];

export async function serve(version: string) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (id: unknown, body: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
  let initialized = false;
  for await (const line of input) {
    let request;
    try { request = JSON.parse(line); }
    catch { send(null, { error: { code: -32700, message: "Parse error" } }); continue; }
    if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      send(null, { error: { code: -32600, message: "Invalid request" } }); continue;
    }
    const { id, method, params } = request;
    if (id === undefined) continue;
    if (method === "initialize") {
      initialized = true;
      const supported = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
      send(id, { result: { protocolVersion: supported.includes(params?.protocolVersion) ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} }, serverInfo: { name: "clipy", version } } });
    } else if (method === "ping") send(id, { result: {} });
    else if (!initialized) send(id, { error: { code: -32002, message: "Initialize first" } });
    else if (method === "tools/list") send(id, { result: { tools: tools.map(({ call, ...tool }) => tool) } });
    else if (method === "tools/call") {
      const item = tools.find(t => t.name === params?.name);
      if (!item) send(id, { error: { code: -32602, message: "Unknown tool" } });
      else {
        try { send(id, { result: await item.call(params.arguments ?? {}) }); }
        catch (e) { send(id, { result: reply({ error: e instanceof Error ? e.message : "调用失败" }, true) }); }
      }
    } else send(id, { error: { code: -32601, message: "Method not found" } });
  }
}

// A one-shot stdio client for CUA versions that expose a terminal but have
// no software MCP broker. Keep the same child through any pending job.
export async function client(command: string, name?: string, input = "{}") {
  if (command !== "list" && !name) throw Error("请指定工具名。");
  const params = command === "call" ? JSON.parse(input === "-" ? await new Promise<string>((resolve, reject) => {
    let raw = "";
    process.stdin.setEncoding("utf8").on("data", data => { raw += data; }).on("end", () => resolve(raw)).on("error", reject);
  }) : input) : {};
  const child = spawn(process.execPath, [entry, "mcp"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  async function rpc(method: string, params: object) {
    send({ id: ++serial, method, params });
    const line = await lines.next();
    if (line.done) throw Error("Clipy MCP 连接已关闭。");
    const response = JSON.parse(line.value);
    if (response.id !== serial || response.error) throw Error(response.error?.message || "MCP 回执编号不匹配。");
    return response.result;
  }
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "clipy-cli", version: "1" } });
    send({ method: "notifications/initialized" });
    if (command !== "call") {
      const list = (await rpc("tools/list", {})).tools as Array<{ name: string; description: string }>;
      if (command === "list") return list.map(({ name, description }) => ({ name, description }));
      const item = list.find(tool => tool.name === name);
      if (!item) throw Error("未知的 Clipy 工具。");
      return item;
    }
    const call = async (tool: string, args: object) => {
      const result = await rpc("tools/call", { name: tool, arguments: args }) as Reply;
      const data = JSON.parse(result.content[0].text);
      if (result.isError) throw Error(data.error || "Clipy 工具调用失败。");
      return data;
    };
    let result = await call(name!, params);
    while (result.jobId && result.status === "processing") {
      await delay(750);
      result = await call("job_status", { jobId: result.jobId });
    }
    return result;
  } finally {
    child.stdin.end();
  }
}
