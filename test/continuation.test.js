import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tempStoreDir = await mkdtemp(path.join(os.tmpdir(), 'bridge-file-cont-'));
process.env.BRIDGE_DATABASE_URL = '';
process.env.RESPONSE_STORE_DIR = tempStoreDir;
process.env.LOCAL_API_KEY = 'bridge-test-auth';
process.env.LOG_FORMAT = 'none';

const { filtered } = await import('../src/context-engine.js');
const { optimizeFlatItems, optimizeResponsesContext } = await import('../src/context-optimizer.js');
const { parseEnvelope, isValidEnvelope, envelopeToResponses } = await import('../src/envelope.js');
const { validateRequestTools } = await import('../src/tools.js');
const { runEnvelopeRepairLoop } = await import('../src/browser-ui-service.js');
const { app, browserService } = await import('../src/server.js');

test.after(() => rm(tempStoreDir, { recursive: true, force: true }));

test('envelope extracts balanced JSON past prose decoys and normalizes stringified arguments', () => {
  const messy = 'Thinking about {not: json} first...\n```json\n{"kind":"tool_calls","tool_calls":[{"id":"call_str_1","name":"read_file","arguments":"{\\"path\\":\\"src/app.js\\"}"}]}\n```';
  const env = parseEnvelope(messy);
  assert.equal(isValidEnvelope(env), true);
  assert.equal(env.kind, 'tool_calls');
  assert.deepEqual(env.tool_calls[0].arguments, { path: 'src/app.js' });
  const tool = { type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
  assert.doesNotThrow(() => validateRequestTools(env, { tools: [tool] }, 'responses'));
});

test('in-browser repair loop fixes unknown tool names and schema errors before failing', async () => {
  const tool = { type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } };
  const metrics = {};
  const prompts = [];
  const repaired = await runEnvelopeRepairLoop({
    raw: '{"kind":"tool_calls","tool_calls":[{"id":"c1","name":"hallucinated_tool","arguments":{}}]}',
    validateEnvelope: env => validateRequestTools(env, { tools: [tool] }, 'responses'),
    metrics,
    requestRepair: async ({ reason, attempt }) => {
      prompts.push(reason);
      if (attempt === 1) return '{"kind":"tool_calls","tool_calls":[{"id":"c1","name":"read_file","arguments":{"path":123}}]}';
      return '{"kind":"tool_calls","tool_calls":[{"id":"c1","name":"read_file","arguments":{"path":"src/index.js"}}]}';
    }
  });
  assert.equal(repaired.tool_calls[0].name, 'read_file');
  assert.equal(repaired.tool_calls[0].arguments.path, 'src/index.js');
  assert.equal(metrics.repair_count, 2);
  assert.match(prompts[0], /hallucinated_tool/);
  assert.match(prompts[1], /schema/i);
});

test('secret redaction scrubs inline bearer tokens, keys, URLs, and PEM blocks', () => {
  const sample = {
    msg: 'Bearer secretTokenValue123456 sk-abcdefghijklmnopqrstuvwxyz012345 postgresql://bridge:mySecretPass@127.0.0.1:5432/db',
    pem: '-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----'
  };
  const clean = filtered(sample);
  assert.ok(!JSON.stringify(clean).includes('secretTokenValue123456'));
  assert.ok(!JSON.stringify(clean).includes('sk-abcdefghijklmnopqrstuvwxyz012345'));
  assert.ok(!JSON.stringify(clean).includes('mySecretPass'));
  assert.ok(!JSON.stringify(clean).includes('abc123'));
  assert.ok(clean.pem.includes('[REDACTED_PRIVATE_KEY]'));
});

test('context optimizer deduplicates instructions, supersedes repeated reads, and preserves objective and pending calls', () => {
  const bigBody = 'line ok\n'.repeat(600);
  const input = [
    { role: 'developer', content: 'System instruction block A' },
    { role: 'user', content: 'ORIGINAL OBJECTIVE: Refactor auth middleware without breaking tests.' },
    { type: 'function_call', call_id: 'call_r1', name: 'read_file', arguments: '{"path":"src/auth.js"}' },
    { type: 'function_call_output', call_id: 'call_r1', output: bigBody },
    { role: 'developer', content: 'System instruction block A' }
  ];
  for (let i = 2; i <= 14; i += 1) {
    input.push({ type: 'function_call', call_id: `call_step_${i}`, name: 'exec_cmd', arguments: JSON.stringify({ cmd: `step ${i}` }) });
    input.push({ type: 'function_call_output', call_id: `call_step_${i}`, output: `FAIL error on step ${i}\n` + 'x'.repeat(2600) });
  }
  input.push({ type: 'function_call', call_id: 'call_r2', name: 'read_file', arguments: '{"path":"src/auth.js"}' });
  input.push({ type: 'function_call_output', call_id: 'call_r2', output: 'updated auth content' });
  input.push({ type: 'function_call', call_id: 'call_pending_now', name: 'run_tests', arguments: '{}' });

  const optimized = optimizeFlatItems(input, { extraOverheadChars: 500 });
  assert.ok(optimized.stats.deduplicated_items >= 1);
  assert.ok(optimized.stats.superseded_outputs >= 1);
  assert.ok(optimized.stats.archived_outputs >= 1);
  assert.equal(optimized.stats.original_objective_preserved, true);
  assert.equal(optimized.stats.pending_calls_preserved, 1);
  assert.ok(optimized.blobsToStore.length >= 2);
  const serialized = JSON.stringify(optimized.items);
  assert.ok(serialized.includes('ORIGINAL OBJECTIVE: Refactor auth middleware'));
  assert.ok(serialized.includes('call_pending_now'));
  assert.ok(serialized.includes('updated auth content'));
  assert.ok(optimized.stats.saved_percent > 35, `Expected >35% savings, got ${optimized.stats.saved_percent}%`);

  // Verify adaptive middle-turn compaction triggers when overhead exceeds soft threshold
  const compacted = optimizeFlatItems(input, { extraOverheadChars: 96000 });
  assert.equal(compacted.stats.compaction_triggered, true);
  assert.ok(compacted.stats.compacted_turns >= 6);
  assert.ok(compacted.stats.saved_percent > 50, `Expected >50% savings after compaction, got ${compacted.stats.saved_percent}%`);
  const compactedText = JSON.stringify(compacted.items);
  assert.ok(compactedText.includes('ORIGINAL OBJECTIVE: Refactor auth middleware'));
  assert.ok(compactedText.includes('call_pending_now'));

  const chainOpt = optimizeResponsesContext({
    body: { instructions: 'Common instructions', input: 'next turn' },
    chain: [
      { id: 'r1', request: { instructions: 'Common instructions', input: 'ORIGINAL GOAL: fix bug' }, response: { id: 'r1', output: [] } },
      { id: 'r2', request: { instructions: 'Common instructions', input: 'step 2' }, response: { id: 'r2', output: [] } }
    ]
  });
  assert.equal(chainOpt.stats.deduplicated_items, 2);
});

test('file mode handles 55-turn continuation with /v1/responses/compact anchor', async t => {
  browserService.sendPrompt = async prompt => ({
    kind: 'final',
    content: prompt.includes('ORIGINAL_TASK_55') ? 'turn-ok-with-goal' : 'missing-goal'
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer bridge-test-auth', 'Content-Type': 'application/json' };
  const call = (p, body) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) }).then(r => r.json());

  let prev = (await call('/v1/responses', { input: 'ORIGINAL_TASK_55: preserve goal over 55 turns' })).id;
  for (let i = 2; i <= 55; i += 1) {
    if (i === 30) {
      const cmp = await call('/v1/responses/compact', { previous_response_id: prev, input: 'checkpoint at turn 30' });
      assert.equal(cmp.object, 'response.compaction');
      prev = cmp.id;
      continue;
    }
    const resp = await call('/v1/responses', { previous_response_id: prev, input: `turn ${i}` });
    assert.equal(resp.output_text, 'turn-ok-with-goal');
    prev = resp.id;
  }
});

test('supports Codex additional_tools, namespace, custom tools, and preserves objective past <environment_context>', () => {
  const body = {
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{
          type: 'namespace',
          name: 'functions',
          tools: [{ type: 'custom', name: 'exec', description: 'Run JS', format: { type: 'grammar' } }]
        }]
      },
      { type: 'message', role: 'user', content: '<environment_context>\n<cwd>/tmp/demo</cwd>\n</environment_context>' },
      { type: 'message', role: 'user', content: 'REAL_OBJECTIVE: Fix the parser without breaking CLI flags.' },
      ...Array.from({ length: 14 }, (_, idx) => ({ type: 'message', role: 'assistant', content: `step ${idx} `.repeat(300) }))
    ]
  };
  const env = parseEnvelope('{"kind":"tool_calls","tool_calls":[{"id":"call_c1","name":"exec","arguments":{"input":"tools.exec_command({cmd:\\"npm test\\"})"}}]}');
  assert.doesNotThrow(() => validateRequestTools(env, body, 'responses'));
  const mapped = envelopeToResponses(body, env, { backend: 'mock', localModelId: 'gpt-6.2-sol' });
  assert.equal(mapped.output[0].type, 'custom_tool_call');
  assert.equal(mapped.output[0].name, 'exec');
  assert.match(mapped.output[0].input, /exec_command/);

  const opt = optimizeResponsesContext({ body, chain: [] });
  assert.ok(JSON.stringify(opt.input).includes('REAL_OBJECTIVE: Fix the parser'));
  assert.ok(!JSON.stringify(opt.input).includes('"type":"additional_tools"'));
});
