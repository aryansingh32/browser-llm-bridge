import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const directory = await mkdtemp(path.join(os.tmpdir(), 'bridge-long-bench-'));
const databaseUrl = process.env.TEST_BRIDGE_DATABASE_URL ?? '';
process.env.BRIDGE_DATABASE_URL = databaseUrl;
process.env.RESPONSE_STORE_DIR = directory;
process.env.LOCAL_API_KEY = 'benchmark-fixture';
process.env.LOG_FORMAT = 'none';
process.env.BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS = '3500';
process.env.BRIDGE_RECENT_VERBATIM_TURNS = '4';
process.env.BRIDGE_LARGE_OUTPUT_CHARS = '1000';

const { app, browserService } = await import('../src/server.js');
const { db, migrate } = databaseUrl ? await import('../src/state-db.js') : {};
if (db) await migrate();

const tools = [
  { type: 'function', name: 'run_step', parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } }
];
const repeatedInstructions = 'Follow clean architecture, modular tests, and strict schema validation. '.repeat(25);
const sessions = new Set();

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const headers = { Authorization: 'Bearer benchmark-fixture', 'Content-Type': 'application/json' };

async function post(p, body) {
  const res = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const sid = res.headers.get('x-bridge-session-id');
  if (sid) sessions.add(sid);
  assert.equal(res.status, 200);
  return res.json();
}

async function runModeBenchmark(mode) {
  let transmittedChars = 0;
  let baselineChars = 0;
  let objectiveLost = 0;

  browserService.sendPrompt = async (prompt, opts = {}) => {
    transmittedChars += prompt.length;
    if (!prompt.includes('OBJECTIVE_30_TURN')) objectiveLost += 1;
    const env = {
      kind: 'tool_calls',
      tool_calls: [{ id: `call_${Math.random().toString(16).slice(2, 10)}`, name: 'run_step', arguments: { file: 'src/worker.js' } }]
    };
    opts.validateEnvelope?.(env);
    return env;
  };

  const durations = [];
  let prev = null;
  let cumulativePayload = 0;
  const fullHistory = [
    { type: 'message', role: 'developer', content: repeatedInstructions },
    { type: 'message', role: 'user', content: 'OBJECTIVE_30_TURN: Implement and verify worker retry logic across 30 turns.' }
  ];

  for (let turn = 1; turn <= 30; turn += 1) {
    const start = performance.now();
    let body;
    if (mode === 'chain') {
      const input = turn === 1
        ? 'OBJECTIVE_30_TURN: Implement and verify worker retry logic across 30 turns.'
        : (prev && turn > 2
          ? [{ type: 'function_call_output', call_id: prev.callId, output: turn % 4 === 0 ? 'FAIL error retry mismatch\n' + 'stack '.repeat(350) : 'read worker content\n' + 'code '.repeat(350) }]
          : `Turn ${turn} follow-up`);
      body = turn === 1 ? { instructions: repeatedInstructions, input, tools } : { previous_response_id: prev.id, instructions: repeatedInstructions, input, tools };
      cumulativePayload += repeatedInstructions.length + JSON.stringify(input).length + JSON.stringify(tools).length + 1200;
      baselineChars += cumulativePayload;
    } else {
      if (prev && turn > 1) {
        fullHistory.push({ type: 'function_call', call_id: prev.callId, name: 'run_step', arguments: '{"file":"src/worker.js"}' });
        fullHistory.push({ type: 'function_call_output', call_id: prev.callId, output: turn % 4 === 0 ? 'FAIL error retry mismatch\n' + 'stack '.repeat(350) : 'read worker content\n' + 'code '.repeat(350) });
      }
      body = { input: [...fullHistory], tools };
      baselineChars += JSON.stringify(body).length + 1200;
    }

    const resp = await post('/v1/responses', body);
    durations.push(performance.now() - start);
    const call = resp.output?.find(o => o.type === 'function_call');
    prev = { id: resp.id, callId: call?.call_id ?? null };
  }

  durations.sort((a, b) => a - b);
  const pct = f => Number(durations[Math.ceil(durations.length * f) - 1].toFixed(1));
  const savedPct = Number((((baselineChars - transmittedChars) / baselineChars) * 100).toFixed(2));
  return {
    store: db ? 'postgres' : 'file',
    mode,
    turns: 30,
    p50_ms: pct(0.5),
    p95_ms: pct(0.95),
    uncompacted_baseline_chars: baselineChars,
    transmitted_chars: transmittedChars,
    context_reduction_percent: savedPct,
    objective_lost_turns: objectiveLost,
    rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1))
  };
}

try {
  const results = [
    await runModeBenchmark('chain'),
    await runModeBenchmark('full_history')
  ];
  console.log(JSON.stringify(results));
} finally {
  server.close();
  if (db) {
    await db.query('DELETE FROM bridge_sessions WHERE id = ANY($1::uuid[])', [[...sessions]]);
    await db.end();
  }
  await rm(directory, { recursive: true, force: true });
}
