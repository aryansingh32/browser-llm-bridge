import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { config } from './config.js';
import { findChromeExecutable } from './chrome-paths.js';
import { prepareChromeLaunchProfile } from './chrome-profile.js';

let browserPromise;
let launchedChromeProcess;

async function fetchJson(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function isChromeCdpAvailable() {
  try {
    await fetchJson(`${config.chromeDebugUrl}/json/version`);
    return true;
  } catch {
    return false;
  }
}

export async function ensureChromeCdp({ startUrl = 'about:blank' } = {}) {
  if (await isChromeCdpAvailable()) return;

  if (!config.CHROME_AUTO_LAUNCH) {
    throw new Error(
      `Chrome CDP is not reachable at ${config.chromeDebugUrl}. Start Chrome with npm run start:chrome, or set CHROME_AUTO_LAUNCH=true.`
    );
  }

  const chromePath = config.CHROME_PATH ?? findChromeExecutable();
  if (!chromePath) {
    throw new Error('Could not find Chrome. Set CHROME_PATH in .env.');
  }

  if (config.CHROME_DEBUG_HOST !== '127.0.0.1' && config.CHROME_DEBUG_HOST !== 'localhost') {
    throw new Error(`Refusing to launch Chrome with non-local debug host: ${config.CHROME_DEBUG_HOST}.`);
  }

  const launchProfile = prepareChromeLaunchProfile({
    userDataDir: config.CHROME_USER_DATA_DIR,
    profileDirectory: config.CHROME_PROFILE_DIRECTORY
  });

  const args = [
    `--remote-debugging-address=${config.CHROME_DEBUG_HOST}`,
    `--remote-debugging-port=${config.CHROME_DEBUG_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    `--user-data-dir=${launchProfile.userDataDir}`
  ];

  if (launchProfile.profileDirectory) args.push(`--profile-directory=${launchProfile.profileDirectory}`);
  args.push(startUrl);

  launchedChromeProcess = spawn(chromePath, args, {
    detached: true,
    stdio: 'ignore'
  });
  launchedChromeProcess.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isChromeCdpAvailable()) return;
    await delay(300);
  }

  throw new Error(`Chrome was launched with the dedicated profile at ${launchProfile.userDataDir}, but CDP did not become available at ${config.chromeDebugUrl}. Check whether that dedicated profile is already open or whether the debug port is blocked.`);
}

export async function getBrowser({ startUrl = 'about:blank' } = {}) {
  if (!browserPromise) {
    browserPromise = (async () => {
      await ensureChromeCdp({ startUrl });
      return chromium.connectOverCDP(config.chromeDebugUrl, {
        timeout: config.BROWSER_ACTION_TIMEOUT_MS
      });
    })();
  }
  return browserPromise;
}

export async function disconnectBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise;
  await browser.close();
  browserPromise = undefined;
}

process.on('exit', () => {
  if (launchedChromeProcess && !launchedChromeProcess.killed) {
    try {
      launchedChromeProcess.kill();
    } catch {
      // ignore shutdown failures
    }
  }
});
