import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const directory = await mkdtemp(path.join(os.tmpdir(), 'bridge-benchmark-'));
const databaseUrl = process.env.TEST_BRIDGE_DATABASE_URL ?? '';
process.env.BRIDGE_DATABASE_URL = databaseUrl;
process.env.RESPONSE_STORE_DIR = directory;
process.env.LOCAL_API_KEY = 'benchmark-fixture';
process.env.LOG_FORMAT = 'none';
const root = process.env.BENCH_BRIDGE_ROOT
  ? pathToFileURL(path.resolve(process.env.BENCH_BRIDGE_ROOT) + path.sep)
  : new URL('../', import.meta.url);
const { app, browserService } = await import(new URL('src/server.js', root));
const { db, migrate } = databaseUrl ? await import(new URL('src/state-db.js', root)) : {};

if (db) await migrate();
let transmitted = 0;
browserService.sendPrompt = async prompt => {
  transmitted += prompt.length;
  if (/"output":\s*"fixture tested"/.test(prompt)) return { kind: 'final', content: 'fixture passed' };
  const read = /"output":\s*"fixture read"/.test(prompt);
  return { kind: 'tool_calls', tool_calls: [{
    id: read ? 'call_verify' : 'call_read', name: read ? 'verify_fixture' : 'read_fixture',
    arguments: { path: 'fixture.txt' }
  }] };
};
const tools = ['read_fixture', 'verify_fixture'].map(name => ({
  type: 'function', name, parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
}));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const headers = { Authorization: 'Bearer benchmark-fixture', 'Content-Type': 'application/json' };
const sessions = new Set();

async function call(body) {
  const response = await fetch(base + '/v1/responses', { method: 'POST', headers, body: JSON.stringify(body) });
  const session = response.headers.get('x-bridge-session-id');
  if (session) sessions.add(session);
  assert.equal(response.status, 200);
  return response.json();
}

function follow(previous, output) {
  return {
    previous_response_id: previous.id, tools,
    input: [{ type: 'function_call_output', call_id: previous.output[0].call_id, output }]
  };
}

try {
  const durations = [];
  for (let index = 0; index < 22; index += 1) {
    if (index === 2) transmitted = 0;
    const start = performance.now();
    const read = await call({ input: 'Read and verify the simple fixture.', tools });
    assert.equal(read.output[0].name, 'read_fixture');
    const verify = await call(follow(read, 'fixture read'));
    assert.equal(verify.output[0].name, 'verify_fixture');
    const finish = await call(follow(verify, 'fixture tested'));
    assert.equal(finish.output_text, 'fixture passed');
    if (index >= 2) durations.push(performance.now() - start);
  }
  durations.sort((left, right) => left - right);
  const percentile = fraction => Number(durations[Math.ceil(durations.length * fraction) - 1].toFixed(1));
  console.log(JSON.stringify({ store: db ? 'postgres' : 'file', tasks: durations.length,
    p50_ms: percentile(.5), p95_ms: percentile(.95), mean_prompt_characters: Math.round(transmitted / 60) }));
} finally {
  server.close();
  if (db) {
    await db.query('DELETE FROM bridge_sessions WHERE id = ANY($1::uuid[])', [[...sessions]]);
    await db.end();
  }
  await rm(directory, { recursive: true, force: true });
}
