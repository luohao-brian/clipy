/// <reference types="vite/client" />
/**
 * Remote switches for the official app, from clipy.online
 * (`app/api/desktop/config`), so they change without a release. The last
 * answer is kept, so the app behaves the same offline; with no answer yet
 * every switch is off.
 */

/** `VITE_DESKTOP_CONFIG_URL` points a dev run at a local webapp; release builds ignore it. */
const DEV_CONFIG_URL: string | undefined = import.meta.env.DEV ? import.meta.env.VITE_DESKTOP_CONFIG_URL : undefined;
export const DESKTOP_CONFIG_URL = DEV_CONFIG_URL || "https://clipy.online/api/desktop/config";
const CACHE_KEY = "clipy:desktop-config";
const GITHUB_INSTALL_KEY = "clipy:github-install";

/** The install came from the GitHub package (`distribution.json`), as last
 *  read from the app; kept so the first screen is right before it answers. */
export function cachedGithubInstall(): boolean {
  try {
    return localStorage.getItem(GITHUB_INSTALL_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveGithubInstall(github: boolean): void {
  try {
    if (github) localStorage.setItem(GITHUB_INSTALL_KEY, "1");
    else localStorage.removeItem(GITHUB_INSTALL_KEY);
  } catch {
    // Storage blocked: read again next launch.
  }
}

/** "Use without an account" is offered to GitHub installs, and to everyone
 *  while the remote switch is on. */
export function guestModeAvailable(config: DesktopConfig, githubInstall: boolean): boolean {
  return githubInstall || config.guestMode;
}

export interface DesktopConfig {
  /** The sign-in screen offers "Use without an account". */
  guestMode: boolean;
}

const OFF: DesktopConfig = { guestMode: false };

export function parseDesktopConfig(raw: unknown): DesktopConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const { version, guestMode } = raw as { version?: unknown; guestMode?: unknown };
  if (version !== 1) return null;
  return { guestMode: guestMode === true };
}

export function cachedDesktopConfig(): DesktopConfig {
  try {
    return parseDesktopConfig(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null")) ?? OFF;
  } catch {
    return OFF;
  }
}

/** The current answer, saved for next time; the cached one when offline. */
export async function fetchDesktopConfig(signal?: AbortSignal): Promise<DesktopConfig> {
  try {
    const res = await fetch(DESKTOP_CONFIG_URL, { signal, credentials: "omit", cache: "no-store" });
    const body: unknown = res.ok ? await res.json() : null;
    const config = parseDesktopConfig(body);
    if (!config) return cachedDesktopConfig();
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ version: 1, ...config }));
    } catch {
      // Storage blocked: this launch still uses the answer.
    }
    return config;
  } catch {
    return cachedDesktopConfig();
  }
}
