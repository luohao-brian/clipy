import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const marker = ".clipy-local-install.json";
const product = "online.clipy.local";
const win = process.platform === "win32";
const executable = win ? "clipy-desktop.exe" : "clipy-desktop";

// Tauri's app_data_dir is per user and identifier, never per release. Both
// "granted" and "denied" belong to that profile. Never ship or copy a decision.
export function installIdentity(home, env, platform, app, native, previous) {
  const base = platform === "win32" ? env.APPDATA :
    env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share");
  if (!base || !isAbsolute(base) || native.identifier !== product || native.edition !== "local")
    throw Error("安装包身份或用户数据目录不符，已保留现有安装和授权");
  const identity = { identifier: product, app, data: join(base, product) };
  const contains = (a, b) => {
    const path = relative(a, b);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  };
  if (contains(app, identity.data) || contains(identity.data, app) ||
      previous && Object.keys(identity).some(key => identity[key] !== previous[key]))
    throw Error("升级会改变应用或授权目录，已保留现有安装和授权");
  return identity;
}

export function desktopPaths(home, env, platform) {
  const windows = platform === "win32";
  const data = windows ? env.LOCALAPPDATA : join(home, ".local", "share");
  return {
    app: windows ? join(data, "Programs", "Clipy Local") : join(home, ".local", "opt", "clipy"),
    launcher: windows ? join(env.APPDATA, "npm", "clipy.cmd") : join(home, ".local", "bin", "clipy"),
    shortcut: windows ? join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Clipy Local.lnk")
      : join(env.XDG_DATA_HOME || data, "applications", "clipy-local.desktop"),
    skill: join(home, ".agents", "skills", "clipy", "SKILL.md"),
    record: join(data, "my-cua", "software", "clipy.environment.json"),
  };
}

export function environmentRecord(paths, version, node, platform) {
  const windows = platform === "win32";
  const app = join(paths.app, windows ? "clipy-desktop.exe" : "clipy-desktop");
  const cli = join(paths.app, "index.mjs");
  return {
    schema_version: 2, writer: "desktop_install", operation_id: null, machine_id: null, recorded_at: new Date().toISOString(),
    entries: [{
      id: "clipy", scope: "user", version, artifact_sha256: null, artifact_format: null,
      name: "Clipy Local", aliases: ["Clipy", "clipy.local"],
      entrypoints: [paths.launcher, app, node],
      // Keep the installed MCP index stable. Windows runs the CLI via Node, never the .cmd shim.
      interfaces: [
        { id: "cli", type: "cli", entrypoint: windows ? 2 : 0, prefix: windows ? [cli] : [], purpose: "录屏 操作录制 关键截图" },
        { id: "desktop", type: "gui", entrypoint: 1, prefix: [], purpose: "Clipy Local 录制器" },
      ],
      // Use node directly. CUA starts stdio without a shell, including on Windows.
      mcp: { id: "clipy", transport: "stdio", entrypoint: 2, args: [cli, "mcp"] },
      purpose: "Record a selected window, add timed notes, import video and read local AREC evidence.",
      usage: {
        environment: "Use doctor and open_app, then list_sources. For a terminal-only gateway use clipy list, clipy describe and clipy call. Select one window by id. Audio is off by default. Keep recordingId for mark and stop_recording. Use read_arec on the same desktop.",
        examples: ["<entrypoint> doctor --json", "<entrypoint> sources --json", "<entrypoint> session status --json", "<entrypoint> mcp", "<entrypoint> list", "<entrypoint> call doctor"],
      },
    }],
  };
}

const inspect = async path => lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
async function inventory(dir, root = true) {
  const result = {};
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (root && entry.name === marker) continue;
    if (entry.name.toLowerCase() === "agent-consent.json") throw Error("安装包不能包含录制授权");
    const file = join(dir, entry.name);
    if (entry.isDirectory()) result[entry.name] = await inventory(file, false);
    else if (entry.isFile()) result[entry.name] = await hash(file);
    else throw Error("不能安装链接或特殊文件 " + entry.name);
  }
  return result;
}

async function verifyOwned(paths) {
  const installed = await inspect(paths.app);
  if (installed && !installed.isDirectory()) throw Error("安装目标不是普通目录");
  if (installed && !(await inspect(join(paths.app, marker)))?.isFile()) throw Error("现有目录不属于 Clipy Local 安装器");
  const note = installed && JSON.parse(await readFile(join(paths.app, marker), "utf8"));
  if (installed && (note.product !== product || JSON.stringify(note.files) !== JSON.stringify(await inventory(paths.app))))
    throw Error("已保留被修改的应用目录");
  for (const [name, path] of Object.entries(paths)) {
    if ((await inspect(dirname(path)))?.isSymbolicLink()) throw Error("安装目录为符号链接");
    if (name === "app") continue;
    const info = await inspect(path);
    if (info && (!info.isFile() || !note || note[name] !== await hash(path))) throw Error("已保留现有文件 " + path);
  }
  if (installed) {
    const doctor = spawnSync(process.execPath, [join(paths.app, "index.mjs"), "doctor", "--json"],
      { encoding: "utf8", windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "ignore"] });
    // doctor also exits with 1 when no model credentials have been supplied.
    if (![0, 1].includes(doctor.status) || JSON.parse(doctor.stdout).app !== null) throw Error("请先退出 Clipy Local");
  }
  return note;
}

function shortcut(path, app) {
  const env = { ...process.env, CLIPY_SHORTCUT: path, CLIPY_APP: app };
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CLIPY_SHORTCUT); " +
    "$s.TargetPath=$env:CLIPY_APP; $s.WorkingDirectory=Split-Path $env:CLIPY_APP; $s.Save()"],
    { env, windowsHide: true, timeout: 15000 });
}

async function stage(paths, tmp, bundle, previous) {
  const packaged = join(bundle, "app");
  await inventory(packaged);
  await cp(packaged, tmp.app, { recursive: true, force: false, errorOnExist: true });
  const app = join(paths.app, executable);
  const cli = join(paths.app, "index.mjs");
  const asr = "clipy-plan-asr" + (win ? ".exe" : "");
  for (const file of [executable, asr, "index.mjs", "SKILL.md"]) {
    if (!(await inspect(join(tmp.app, file)))?.isFile()) throw Error("缺少 " + file);
  }
  if (!win) for (const file of [executable, asr]) await chmod(join(tmp.app, file), 0o755);
  const run = (path, args) => execFileSync(path, args, { windowsHide: true, encoding: "utf8", timeout: 20000 }).trim();
  const version = run(process.execPath, [join(tmp.app, "index.mjs"), "--version"]);
  if (!/^\d+\.\d+\.\d+-local\.\d+$/.test(version)) throw Error("需要 Clipy Local CLI");
  if (!run(win ? join(tmp.app, "ffmpeg.exe") : "/usr/bin/ffmpeg", ["-version"]).startsWith("ffmpeg version"))
    throw Error("缺少 FFmpeg");
  if (!win && run("/usr/bin/ldd", [join(tmp.app, executable)]).includes("not found")) throw Error("桌面端缺少共享库，请先检查 ldd");
  const native = JSON.parse(run(join(tmp.app, executable), ["--clipy-install-identity"]));
  const identity = installIdentity(homedir(), process.env, process.platform, paths.app, native, previous?.identity);
  const quote = path => "'" + path.replaceAll("'", "'\\''") + "'";
  const script = win ? '@echo off\r\n"' + process.execPath + '" "' + cli + '" %*\r\n'
    : '#!/bin/sh\nexec ' + quote(process.execPath) + " " + quote(cli) + ' "$@"\n';
  await writeFile(tmp.launcher, script, { mode: 0o755, flag: "wx" });
  if (win) shortcut(tmp.shortcut, app);
  else {
    const escaped = app.replace(/["`$\\]/g, "\\$&").replaceAll("%", "%%");
    await writeFile(tmp.shortcut, '[Desktop Entry]\nType=Application\nName=Clipy Local\nTerminal=false\nCategories=AudioVideo;Recorder;\nExec="' +
      escaped + '"\nIcon=' + join(paths.app, "icon.png") + "\n", { flag: "wx" });
  }
  await writeFile(tmp.skill, await readFile(join(tmp.app, "SKILL.md")), { mode: 0o600, flag: "wx" });
  await writeFile(tmp.record, JSON.stringify(environmentRecord(paths, version, process.execPath, process.platform)) + "\n", { mode: 0o600, flag: "wx" });
  const note = { product, identity, files: await inventory(tmp.app) };
  for (const k of Object.keys(paths)) if (k !== "app") note[k] = await hash(tmp[k]);
  await writeFile(join(tmp.app, marker), JSON.stringify(note), { flag: "wx", mode: 0o600 });
}

export async function installDesktop(bundle, remove = false) {
  if (!["win32", "linux"].includes(process.platform) || Number(process.versions.node.split(".")[0]) < 22)
    throw Error("需要 Windows 或 Linux 和 Node 22+");
  const paths = desktopPaths(homedir(), process.env, process.platform);
  const id = randomUUID(), temporary = {}, installed = [], saved = [];
  const previous = await verifyOwned(paths);
  if (!previous && remove) throw Error("没有本安装器维护的 Clipy Local");
  try {
    if (!remove) {
      for (const [key, path] of Object.entries(paths)) {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        temporary[key] = path + "." + id + (win && key === "shortcut" ? ".lnk" : "");
      }
      await stage(paths, temporary, bundle, previous);
      // The recorder checks that its library is reachable before writing.
      // A new desktop may have no Movies folder. Keep existing preferences intact.
      await mkdir(join(homedir(), "Movies", "Clipy"), { recursive: true, mode: 0o700 });
    }
    for (const [key, path] of Object.entries(paths).reverse()) {
      if (!await inspect(path)) continue;
      if (!previous) throw Error("目标已存在 " + path);
      const backup = path + "." + id + ".old";
      await rename(path, backup);
      saved.push([path, backup]);
    }
    if (!remove) for (const [key, path] of Object.entries(paths)) {
      await rename(temporary[key], path);
      installed.push(path);
    }
  } catch (e) {
    for (const path of installed.reverse()) await rm(path, { recursive: true, force: true });
    for (const [path, backup] of saved.reverse()) await rename(backup, path);
    throw e;
  } finally {
    for (const path of Object.values(temporary)) await rm(path, { recursive: true, force: true });
  }
  for (const [, backup] of saved) await rm(backup, { recursive: true, force: true });
  return paths;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  if (!["install", "uninstall"].includes(action)) throw Error("node install-desktop.mjs install|uninstall");
  console.log(JSON.stringify(await installDesktop(dirname(fileURLToPath(import.meta.url)), action === "uninstall")));
}
