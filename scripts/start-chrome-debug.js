#!/usr/bin/env node
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { findChromeExecutable } from '../src/chrome-paths.js';
import { prepareChromeLaunchProfile } from '../src/chrome-profile.js';
import { getBrowserServiceDefinition } from '../src/services/index.js';

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const [rawKey, inlineValue] = arg.slice(2).split('=', 2);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = inlineValue ?? argv[i + 1];
    if (inlineValue === undefined) i += 1;
    parsed[key] = value;
  }
  return parsed;
}

function env(name, fallback) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

async function isCdpReachable(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`${url}/json/version`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

const cli = parseArgs(process.argv.slice(2));
const serviceId = cli.service ?? env('BROWSER_SERVICE', 'chatgpt');
const service = await getBrowserServiceDefinition(serviceId);
const host = cli.host ?? env('CHROME_DEBUG_HOST', '127.0.0.1');
const port = cli.port ?? env('CHROME_DEBUG_PORT', '9222');
const chromePath = cli.chromePath ?? env('CHROME_PATH', findChromeExecutable());
const startUrl = cli.url ?? env('SERVICE_BASE_URL', service.defaultBaseUrl);
const debugUrl = `http://${host}:${port}`;

if (!chromePath) {
  console.error('Chrome/Chromium was not found. Set CHROME_PATH and retry.');
  process.exit(1);
}

if (host !== '127.0.0.1' && host !== 'localhost') {
  console.error(`Refusing to start Chrome with non-local debug host: ${host}`);
  console.error('Keep CHROME_DEBUG_HOST bound to 127.0.0.1 for this project.');
  process.exit(1);
}

if (await isCdpReachable(debugUrl)) {
  console.log(`Chrome CDP is already reachable at ${debugUrl}`);
  process.exit(0);
}

const launchProfile = prepareChromeLaunchProfile({
  userDataDir: cli.userDataDir,
  profileDirectory: cli.profileDirectory
});

console.log(`Starting: ${chromePath}`);
console.log(`Browser service: ${service.displayName} (${service.id})`);
console.log('Profile mode: dedicated');
console.log(`User data dir: ${launchProfile.userDataDir}`);
console.log(`Profile directory: ${launchProfile.profileDirectory}`);
console.log(`Debug URL: ${debugUrl}`);
console.log(`Start URL: ${startUrl}`);
console.log(launchProfile.note);

const args = [
  `--remote-debugging-address=${host}`,
  `--remote-debugging-port=${port}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--new-window',
  `--user-data-dir=${launchProfile.userDataDir}`
];

if (launchProfile.profileDirectory) args.push(`--profile-directory=${launchProfile.profileDirectory}`);
args.push(startUrl);

const child = spawn(chromePath, args, {
  detached: true,
  stdio: 'ignore'
});
child.unref();

const deadline = Date.now() + 15000;
while (Date.now() < deadline) {
  if (await isCdpReachable(debugUrl)) {
    console.log(`Chrome CDP is ready at ${debugUrl}`);
    console.log(`Open the Chrome window, log in to ${service.displayName} once, then keep using this dedicated profile for future runs.`);
    process.exit(0);
  }
  await delay(300);
}

console.error(`Chrome was started, but CDP did not become reachable at ${debugUrl}.`);
console.error(`Dedicated user data dir: ${launchProfile.userDataDir}`);
console.error('Close any existing Chrome window using this dedicated profile, or choose another CHROME_DEBUG_PORT.');
process.exit(1);
