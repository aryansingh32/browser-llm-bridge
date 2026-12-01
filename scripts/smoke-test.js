#!/usr/bin/env node
import { config } from '../src/config.js';

const token = config.LOCAL_API_KEY ?? '';
const url = `http://${config.HOST}:${config.PORT}/v1/chat/completions`;

const body = {
  model: config.LOCAL_MODEL_ID ?? 'browser-llm-bridge',
  messages: [{ role: 'user', content: 'Set the content field of the bridge final JSON envelope to exactly proxy-ok.' }],
  temperature: 0
};

const startedAt = performance.now();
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

const completion = JSON.parse(text);
if (completion.choices?.[0]?.message?.content !== 'proxy-ok') {
  console.error('Smoke test failed: expected proxy-ok in the assistant message.');
  process.exit(1);
}
console.log(`Smoke test passed in ${Math.round(performance.now() - startedAt)} ms.`);
