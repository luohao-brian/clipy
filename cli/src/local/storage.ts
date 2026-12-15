import { lstatSync, readFileSync } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ArecFrame } from "./arec.js";
import { runFfmpeg } from "./media.js";

export type StorageMode = "light" | "full";

// Same preference and fail-safe as the desktop, including offline imports.
export function storageMode(): StorageMode {
  const path = join(homedir(), "Library/Application Support/online.clipy.local/recording-storage.json");
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return "light";
    return JSON.parse(readFileSync(path, "utf8")) === "light" ? "light" : "full";
  } catch {
    return "full";
  }
}

export function storageInfo(dir: string) {
  const video = join(dir, "recording.mp4");
  const retained = lstatSync(video, { throwIfNoEntry: false })?.isFile() ?? false;
  const result = { videoRetained: retained, video: retained ? video : null };
  try {
    const path = join(dir, "metadata.json");
    if (lstatSync(path).isFile()) {
      const m = JSON.parse(readFileSync(path, "utf8"));
      return { ...result, storageMode: m.storageMode ?? null, storageWarning: m.storageWarning ?? null };
    }
  } catch { /* A standalone AREC has no metadata. */ }
  return result;
}

// Only the import's private copy in the newly created output directory is
// disposable. Never accept a path to delete from an AREC, a model or metadata.
export async function checkImport(dir: string, input: string, frames: ArecFrame[], ffmpeg: string,
  document: string, signal?: AbortSignal) {
  const video = join(dir, "recording.mp4");
  const original = await stat(input);
  const copy = await lstat(video);
  if (!copy.isFile() || !copy.size || (copy.dev === original.dev && copy.ino === original.ino) ||
      !(await lstat(dir)).isDirectory() || !(await lstat(join(dir, "frames"))).isDirectory()) {
    throw new Error("导入副本与源文件未隔离");
  }
  const read = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));
  const index = await read("frames.json");
  const transcript = await read("transcript.json");
  const metadata = await read("metadata.json");
  if (!frames.length || index.length !== frames.length || !Array.isArray(transcript.segments) ||
      !metadata.duration_ms || transcript.through_ms !== metadata.duration_ms ||
      document !== await readFile(join(dir, "recording.arec"), "utf8")) throw new Error("索引校验失败");
  for (const [i, frame] of frames.entries()) {
    const path = join(dir, frame.file);
    if (!/^frames\/\d+\.jpg$/.test(frame.file) || index[i].frame !== frame.file ||
        !document.includes("](" + frame.file + ")") || !(await lstat(path)).isFile()) throw new Error("缺少关键截图");
    const run = await runFfmpeg(ffmpeg, ["-nostdin", "-loglevel", "error", "-xerror", "-f", "image2",
      "-pattern_type", "none", "-i", path, "-frames:v", "1", "-f", "null", "-"], signal);
    if (run.code !== 0 || run.stderr.trim()) throw new Error("截图解码失败");
  }
  return copy;
}
