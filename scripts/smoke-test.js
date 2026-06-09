#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function readDotEnv() {
  const envPath = path.join(projectRoot, '.env');
  if (!fs.existsSync(envPath)) return {};

  const result = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index < 0) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
    result[key] = value;
  }
  return result;
}

const envFile = readDotEnv();
const host = process.env.HOST || envFile.HOST || '127.0.0.1';
const port = process.env.PORT || envFile.PORT || '11434';
const token = process.env.CODEX_PROXY_API_KEY || process.env.LOCAL_API_KEY || envFile.LOCAL_API_KEY || 'local-dev-token';
const url = `http://${host}:${port}/v1/chat/completions`;

const body = {
  model: process.env.LOCAL_MODEL_ID || envFile.LOCAL_MODEL_ID || 'browser-llm-bridge',
  messages: [{ role: 'user', content: 'Reply with only: proxy-ok' }],
  temperature: 0
};

const response = await fetch(url, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify(body)
});

const text = await response.text();
if (!response.ok) {
  console.error(`Smoke test failed: HTTP ${response.status}`);
  console.error(text);
  process.exit(1);
}

try {
  console.log(JSON.stringify(JSON.parse(text), null, 2));
} catch {
  console.log(text);
}
