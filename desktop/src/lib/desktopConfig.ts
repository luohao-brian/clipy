/// <reference types="vite/client" />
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

// This build has no remote switches or vendor configuration.
export function cachedDesktopConfig(): DesktopConfig { return OFF; }
export async function fetchDesktopConfig(_signal?: AbortSignal): Promise<DesktopConfig> { return OFF; }
