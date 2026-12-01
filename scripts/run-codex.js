#!/usr/bin/env node
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../src/config.js';
import { getActiveBrowserService } from '../src/services/index.js';

const service = await getActiveBrowserService();
const baseUrl = `http://${config.HOST}:${config.PORT}`;
const provider = 'browser_llm_bridge';
const env = { ...process.env };
if (config.LOCAL_API_KEY) env.LOCAL_API_KEY = config.LOCAL_API_KEY;
const codexEnv = { ...env };
delete codexEnv.BRIDGE_DATABASE_URL;
delete codexEnv.BRIDGE_POSTGRES_PASSWORD;

function projectScope(args) {
  const index = args.findIndex(arg => arg === '-C' || arg === '--cd' || arg.startsWith('--cd='));
  const flag = args[index];
  const directory = flag?.startsWith('--cd=') ? flag.slice(5) : args[index + 1];
  const root = index < 0 ? process.cwd() : path.resolve(directory ?? '.');
  const identity = process.env.BRIDGE_PROJECT_SCOPE ?? root;
  return createHash('sha256').update(identity).digest('hex');
}


function launch(command, args, options) {
  const child = spawn(command, args, options);
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, done };
}

async function checkBridge() {
  const health = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
  if (!health) return null;
  const status = await health.json().catch(() => null);
  if (status?.backend !== service.backend || status.model !== service.localModelId) {
    throw new Error(`Unexpected service at ${baseUrl}. Check HOST and PORT.`);
  }
  if (Boolean(status.state?.enabled) !== Boolean(config.BRIDGE_DATABASE_URL)) {
    throw new Error('The running bridge uses a different state mode. Restart it with the current configuration.');
  }
  if (status.state?.enabled && !status.state.ready) {
    throw new Error('The bridge database is unavailable. Start PostgreSQL and run npm run db:migrate.');
  }
  const headers = config.LOCAL_API_KEY ? { Authorization: `Bearer ${config.LOCAL_API_KEY}` } : {};
  const models = await fetch(`${baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(4000) });
  if (!models.ok) throw new Error(`Bridge model check failed (HTTP ${models.status}). Check LOCAL_API_KEY.`);
  return status;
}

function codexConfig() {
  const prefix = `model_providers.${provider}`;
  const settings = {
    model_provider: provider,
    model: service.localModelId,
    [`${prefix}.name`]: 'Browser LLM Bridge',
    [`${prefix}.base_url`]: `${baseUrl}/v1`,
    [`${prefix}.wire_api`]: 'responses',
    [`${prefix}.http_headers.x-bridge-project`]: projectScope(process.argv.slice(2)),
    [`${prefix}.http_headers.x-bridge-agent`]: 'codex',
    [`${prefix}.requires_openai_auth`]: false,
    [`${prefix}.supports_websockets`]: false,
    [`${prefix}.request_max_retries`]: 0,
    [`${prefix}.stream_max_retries`]: 0,
    [`${prefix}.stream_idle_timeout_ms`]: config.BROWSER_ACTION_TIMEOUT_MS * 3 + config.BROWSER_MAX_RESPONSE_WAIT_MS * 3,
    ...(config.LOCAL_API_KEY ? { [`${prefix}.env_key`]: 'LOCAL_API_KEY' } : {})
  };
  return Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
}

async function waitForBridge(server) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const status = await checkBridge();
    if (status?.browser?.cdp_available) return;
    const exited = await Promise.race([server.done, delay(250, null)]);
    if (exited) throw exited.error ?? new Error('The bridge server exited during startup.');
  }
  throw new Error(`The bridge or its Chrome connection did not become ready at ${baseUrl}.`);
}

async function run() {
  if (!['127.0.0.1', 'localhost'].includes(config.HOST)) {
    throw new Error('Set HOST to 127.0.0.1 or localhost for the local Codex launcher.');
  }

  const codexCommand = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const version = await launch(codexCommand, ['--version'], { env: codexEnv, stdio: 'ignore' }).done;
  if (version.code !== 0) throw new Error(`Install ${codexCommand} and make it available on PATH.`);

  const existing = await checkBridge();
  let server;
  let codex;
  let chrome;
  let signalReceived;
  const stop = (signal) => {
    signalReceived ??= signal;
    codex?.child.kill(signal);
    server?.child.kill(signal);
    chrome?.child.kill(signal);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const options = { cwd: config.projectRoot, env, stdio: 'inherit' };
    if (!existing?.browser?.cdp_available) {
      chrome = launch(process.execPath, ['scripts/start-chrome-debug.js'], options);
      const result = await chrome.done;
      if (signalReceived) return signalReceived === 'SIGINT' ? 130 : 143;
      if (result.code !== 0) throw result.error ?? new Error('The dedicated Chrome launcher failed.');
    }
    if (!existing) server = launch(process.execPath, ['src/server.js'], { ...options, stdio: ['ignore', 'inherit', 'inherit'] });
    if (server) await waitForBridge(server);
    else if (!(await checkBridge())?.browser?.cdp_available) throw new Error('The running bridge cannot reach Chrome.');
    if (signalReceived) return signalReceived === 'SIGINT' ? 130 : 143;

    codex = launch(codexCommand, [...codexConfig(), ...process.argv.slice(2)], { env: codexEnv, stdio: 'inherit' });
    const result = await codex.done;
    if (result.error) throw result.error;
    if (result.signal === 'SIGINT' || signalReceived === 'SIGINT') return 130;
    return result.code ?? (result.signal === 'SIGTERM' || signalReceived === 'SIGTERM' ? 143 : 1);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (server) {
      server.child.kill();
      await server.done;
    }
  }
}

try {
  process.exitCode = await run();
} catch (error) {
  console.error(`Could not start Codex with the browser bridge: ${error.message}`);
  process.exitCode = 1;
}
