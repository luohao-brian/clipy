// Stage only the Local runtime. Source directories, settings, user data and
// credentials must never be copied into a desktop bundle.
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target, release, destination, ffmpeg] = process.argv.slice(2);
const win = target === "win32";
if (!["linux", "win32"].includes(target) || !release || !destination || win && !ffmpeg)
  throw Error("node scripts/package-desktop.mjs linux|win32 <release-dir> <new-dir> [ffmpeg-dir]");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(destination, "app");
await mkdir(destination);
await mkdir(app);
await copyFile(join(root, "scripts/install-desktop.mjs"), join(destination, "install-desktop.mjs"));
for (const [path, name] of [
  ["cli/dist/index.js", "index.mjs"], ["cli/skills/clipy/SKILL.md", "SKILL.md"],
  ["desktop/src-tauri/icons/icon.png", "icon.png"], ["LICENSE", "LICENSE"], ["NOTICE", "NOTICE"],
  ["cli/LICENSE", "LICENSE-CLI"], ["cli/LICENSE-APACHE", "LICENSE-APACHE"],
]) await copyFile(join(root, path), join(app, name));

for (const binary of ["clipy-desktop", "clipy-plan-asr"]) {
  const name = binary + (win ? ".exe" : "");
  await copyFile(join(release, name), join(app, name));
}
if (win) {
  for (const lib of await readdir(release)) {
    if (/^(?:(?:avcodec|avdevice|avfilter|avformat|avutil|postproc|swresample|swscale)-\d+|onnxruntime(?:_providers_shared)?|sherpa-onnx-c(?:xx)?-api|WebView2Loader)\.dll$/i.test(lib))
      await copyFile(join(release, lib), join(app, lib));
  }
  const assets = join(app, "segmentation");
  await mkdir(assets);
  for (const name of ["selfie_segmenter.onnx", "selfie_segmenter.tflite"])
    await copyFile(join(release, "segmentation", name), join(assets, name));
  for (const name of ["vision_wasm_internal.js", "vision_wasm_internal.wasm"])
    await copyFile(join(root, "desktop/node_modules/@mediapipe/tasks-vision/wasm", name), join(assets, name));
  await copyFile(join(ffmpeg, "bin/ffmpeg.exe"), join(app, "ffmpeg.exe"));
  await copyFile(join(ffmpeg, "LICENSE"), join(app, "LICENSE-FFmpeg"));
}
