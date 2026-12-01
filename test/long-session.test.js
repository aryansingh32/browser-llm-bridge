import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

test('PostgreSQL 35-turn coding session: compaction, recovery, branching, skills, repo index, stale invalidation and metrics', {
  skip: !process.env.TEST_BRIDGE_DATABASE_URL
}, async t => {
  process.env.BRIDGE_DATABASE_URL = process.env.TEST_BRIDGE_DATABASE_URL;
  process.env.LOCAL_API_KEY = 'bridge-test-auth';
  process.env.LOG_FORMAT = 'none';
  process.env.BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS = '3500';
  process.env.BRIDGE_RECENT_VERBATIM_TURNS = '4';
  process.env.BRIDGE_LARGE_OUTPUT_CHARS = '800';

  const { app, browserService } = await import('../src/server.js');
  const { db, migrate } = await import('../src/state-db.js');
  await migrate();
  t.after(() => db.end());

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'bridge-repo-idx-'));
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src/auth.js'), 'export function verifyToken(t) { return Boolean(t); }\n');
  t.after(() => rm(workspace, { recursive: true, force: true }));

  let lastPrompt = '';
  let turnCounter = 0;
  browserService.sendPrompt = async (prompt, opts = {}) => {
    lastPrompt = prompt;
    turnCounter += 1;
    if (prompt.includes('trigger_tool_call')) {
      const env = { kind: 'tool_calls', tool_calls: [{ id: `call_auto_${turnCounter}`, name: 'edit_file', arguments: { path: 'src/auth.js' } }] };
      opts.validateEnvelope?.(env);
      return env;
    }
    return { kind: 'final', content: `ack_${turnCounter}` };
  };

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const scope = randomUUID();
  const headers = { Authorization: 'Bearer bridge-test-auth', 'Content-Type': 'application/json', 'X-Bridge-Project': scope };
  const req = (p, method, body, extra = {}) => fetch(base + p, {
    method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body)
  });

  // Index repository & add custom skill
  const idxRes = await req('/admin/state/projects/index', 'POST', { root_path: workspace });
  assert.equal(idxRes.status, 200);
  assert.equal((await idxRes.json()).indexed, 1);
  assert.equal((await req('/admin/state/skills/custom-auth-audit', 'PUT', {
    name: 'Auth Audit', guidance: 'Always validate token expiration.', triggers: ['verifytoken', 'auth']
  })).status, 204);

  const tools = [
    { type: 'function', name: 'edit_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { type: 'function', name: 'run_tests', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }
  ];

  // Create session & run 32+ turns with large tool outputs, errors, and edits
  const { id: sessionId } = await (await req('/admin/state/sessions', 'POST', { title: 'Long coding task' })).json();
  t.after(() => db.ended ? undefined : db.query('DELETE FROM bridge_sessions WHERE id = $1', [sessionId]));
  const sessHdr = { 'X-Bridge-Session-Id': sessionId };

  let prev = (await (await req('/v1/responses', 'POST', {
    instructions: 'Follow repository conventions strictly. '.repeat(20),
    input: 'OBJECTIVE_LONG_35: Fix verifyToken in src/auth.js and verify tests pass.',
    tools
  }, sessHdr)).json()).id;

  for (let i = 2; i <= 32; i += 1) {
    const isToolTrigger = i === 10 || i === 25;
    const isErrorTurn = i === 12;
    const input = isToolTrigger
      ? 'trigger_tool_call on src/auth.js'
      : [{
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: isErrorTurn ? 'TypeError: token invalid\n' + 'log\n'.repeat(300) : `Iteration ${i} check src/auth.js verifyToken ${'padding '.repeat(120)}` }]
      }];
    const res = await req('/v1/responses', 'POST', {
      previous_response_id: prev,
      instructions: 'Follow repository conventions strictly. '.repeat(20),
      input,
      tools
    }, sessHdr);
    assert.equal(res.status, 200);
    const body = await res.json();
    prev = body.id;
    if (isToolTrigger) {
      const callId = body.output[0].call_id;
      const follow = await req('/v1/responses', 'POST', {
        previous_response_id: prev,
        tools,
        input: [{ type: 'function_call_output', call_id: callId, output: i === 10 ? 'FAIL: TypeError in src/auth.js\n' + 'trace '.repeat(250) : 'PASS: all tests passed' }]
      }, sessHdr);
      assert.equal(follow.status, 200);
      prev = (await follow.json()).id;
    }
  }

  // Verify original objective survived compaction + instructions deduplicated + custom skill injected
  assert.ok(lastPrompt.includes('OBJECTIVE_LONG_35'), 'Original objective must survive compaction');
  assert.ok(lastPrompt.includes('Always validate token expiration'), 'Custom skill should inject on auth/verifyToken query');

  // Verify resume recovery
  const resumed = await (await req(`/admin/state/sessions/${sessionId}/resume`, 'POST')).json();
  assert.equal(resumed.resumable_previous_response_id, prev);
  assert.ok(resumed.turn_count >= 33);

  // Verify session branching isolation
  const branch = await (await req(`/admin/state/sessions/${sessionId}/branch`, 'POST', { title: 'Alt branch' })).json();
  t.after(() => db.ended ? undefined : db.query('DELETE FROM bridge_sessions WHERE id = $1', [branch.id]));
  assert.notEqual(branch.id, sessionId);
  const branchFollow = await req('/v1/responses', 'POST', {
    previous_response_id: branch.head_response_id,
    input: 'Explore alternative solution on branch',
    tools
  }, { 'X-Bridge-Session-Id': branch.id });
  assert.equal(branchFollow.status, 200);

  // Verify session listing, project isolation, stale invalidation after file change, and telemetry metrics
  const listed = await (await req('/admin/state/sessions', 'GET')).json();
  assert.ok(listed.sessions.some(s => s.id === sessionId));
  assert.ok(listed.sessions.some(s => s.id === branch.id));

  const foreignListed = await (await req('/admin/state/sessions', 'GET', undefined, { 'X-Bridge-Project': randomUUID() })).json();
  assert.equal(foreignListed.sessions.length, 0);
  const foreignSkills = await (await req('/admin/state/skills', 'GET', undefined, { 'X-Bridge-Project': randomUUID() })).json();
  assert.equal(foreignSkills.skills.some(s => s.id === 'custom-auth-audit'), false);

  await writeFile(path.join(workspace, 'src/auth.js'), 'export function verifyToken(t) { return typeof t === "string" && t.length > 0; }\n');
  const reindexed = await (await req('/admin/state/projects/index', 'POST', { root_path: workspace })).json();
  assert.equal(reindexed.updated, 1);

  const metrics = await (await req('/admin/state/metrics', 'GET')).json();
  assert.ok(metrics.counters.requests >= 33);
  assert.ok(metrics.context_savings.saved_percent > 20);
  assert.ok(metrics.latencies_ms.gateway_ms.p95 < 200, `Expected p95 < 200ms, got ${metrics.latencies_ms.gateway_ms.p95}`);
  assert.ok(metrics.resources.rss_mb < 350);

  // Verify /clear and /new commands
  const cleared = await req('/v1/responses', 'POST', { input: '/clear' }, sessHdr);
  assert.equal(cleared.status, 200);
  const newSess = await req('/v1/responses', 'POST', { input: '/new' }, sessHdr);
  assert.equal(newSess.status, 200);
  const newSessionId = newSess.headers.get('x-bridge-session-id');
  assert.notEqual(newSessionId, sessionId);
  t.after(() => db.ended ? undefined : db.query('DELETE FROM bridge_sessions WHERE id = $1', [newSessionId]));
});
