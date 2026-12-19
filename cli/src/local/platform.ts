import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Tauri's app_data_dir and the bridge's sibling discovery directory.
export function appSupportDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
  if (platform === "linux") {
    const xdg = process.env.XDG_DATA_HOME;
    return xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share");
  }
  return join(homedir(), "Library", "Application Support");
}

export const appData = join(appSupportDir(), "online.clipy.local");

export function assertLocalPath(path: string, windows = process.platform === "win32") {
  // Allow a drive letter only as part of an absolute Windows path. UNC,
  // device namespaces, alternate streams and URL schemes are never inputs.
  const rest = windows ? path.replace(/^[A-Za-z]:(?=[\\/])/, "") : path;
  if (!rest || /^[\\/]{2}/.test(rest) || /^[a-z][a-z0-9.+-]*:/i.test(rest) || (windows && rest.includes(":")))
    throw new Error("只接受本地路径。");
}

export function localEndpoint(address: string, windows = process.platform === "win32") {
  return windows ? /^\\\\\.\\pipe\\clipy-agent-bridge-local-[a-f0-9]{64}$/.test(address)
    : address === join(appData, "agent-bridge.sock");
}
