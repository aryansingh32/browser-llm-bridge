import os from 'node:os';
import path from 'node:path';

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function getDefaultDedicatedChromeUserDataDir() {
  const home = os.homedir();
  if (home) return path.join(home, '.browser-llm-bridge', 'chrome-user-data');
  return path.join(os.tmpdir(), 'browser-llm-bridge', 'chrome-user-data');
}

function firstText(...values) {
  for (const value of values) {
    if (hasText(value)) return value.trim();
  }
  return undefined;
}

export function prepareChromeLaunchProfile(options = {}) {
  const userDataDir = firstText(
    options.userDataDir,
    process.env.CHROME_USER_DATA_DIR
  ) ?? getDefaultDedicatedChromeUserDataDir();

  const profileDirectory = firstText(
    options.profileDirectory,
    process.env.CHROME_PROFILE_DIRECTORY
  ) ?? 'Default';

  return {
    mode: 'dedicated',
    userDataDir: path.resolve(userDataDir),
    profileDirectory,
    note: 'Uses a separate persistent Chrome profile dedicated to this proxy. Log in to the configured browser service once in this window; later runs reuse the same profile.'
  };
}
