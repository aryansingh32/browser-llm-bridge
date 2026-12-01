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

function assertAutoLaunchAllowed() {
  if (config.CHROME_AUTO_LAUNCH) return;
  throw new Error(
    `Chrome CDP is not reachable at ${config.chromeDebugUrl}. Start Chrome with npm run start:chrome, or set CHROME_AUTO_LAUNCH=true.`
  );
}

function getChromePath() {
  const chromePath = config.CHROME_PATH ?? findChromeExecutable();
  if (chromePath) return chromePath;
  throw new Error('Could not find Chrome. Set CHROME_PATH in .env.');
}

function assertLocalDebugHost() {
  const allowedHosts = new Set(['127.0.0.1', 'localhost']);
  if (allowedHosts.has(config.CHROME_DEBUG_HOST)) return;
  throw new Error(`Refusing to launch Chrome with non-local debug host: ${config.CHROME_DEBUG_HOST}.`);
}

function buildChromeArgs(launchProfile, startUrl) {
  const args = [
    `--remote-debugging-address=${config.CHROME_DEBUG_HOST}`,
    `--remote-debugging-port=${config.CHROME_DEBUG_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    `--user-data-dir=${launchProfile.userDataDir}`
  ];

  if (launchProfile.profileDirectory) {
    args.push(`--profile-directory=${launchProfile.profileDirectory}`);
  }

  args.push(startUrl);
  return args;
}

function startChromeProcess(chromePath, args) {
  launchedChromeProcess = spawn(chromePath, args, {
    detached: true,
    stdio: 'ignore'
  });
  launchedChromeProcess.unref();
}

async function waitForCdp(deadlineMs = 15000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await isChromeCdpAvailable()) return true;
    await delay(300);
  }
  return false;
}

async function launchChromeForCdp(startUrl) {
  const chromePath = getChromePath();
  assertLocalDebugHost();

  const launchProfile = prepareChromeLaunchProfile({
    userDataDir: config.CHROME_USER_DATA_DIR,
    profileDirectory: config.CHROME_PROFILE_DIRECTORY
  });

  startChromeProcess(chromePath, buildChromeArgs(launchProfile, startUrl));

  if (await waitForCdp()) return;
  throw new Error(`Chrome was launched with the dedicated profile at ${launchProfile.userDataDir}, but CDP did not become available at ${config.chromeDebugUrl}. Check whether that dedicated profile is already open or whether the debug port is blocked.`);
}

export async function ensureChromeCdp({ startUrl = 'about:blank' } = {}) {
  assertLocalDebugHost();
  if (await isChromeCdpAvailable()) return;
  assertAutoLaunchAllowed();
  await launchChromeForCdp(startUrl);
}

export async function getBrowser({ startUrl = 'about:blank' } = {}) {
  const current = browserPromise;
  if (current) {
    const existing = await current.catch(() => null);
    if (existing?.isConnected()) return existing;
    if (browserPromise === current) browserPromise = undefined;
  }
  if (!browserPromise) {
    const pending = (async () => {
      await ensureChromeCdp({ startUrl });
      const browser = await chromium.connectOverCDP(config.chromeDebugUrl, {
        timeout: config.BROWSER_ACTION_TIMEOUT_MS
      });
      browser.once('disconnected', () => {
        if (browserPromise === pending) browserPromise = undefined;
      });
      return browser;
    })();
    browserPromise = pending;
  }
  return browserPromise;
}

export async function disconnectBrowser() {
  const current = browserPromise;
  browserPromise = undefined;
  if (!current) return;
  try {
    const browser = await current;
    await browser?.close();
  } catch {
    // ignore shutdown or failed-connect errors
  }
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
