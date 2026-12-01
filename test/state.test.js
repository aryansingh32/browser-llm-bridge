import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

test('PostgreSQL lifecycle, retries, continuation, compact recovery and SSE', {
  skip: !process.env.TEST_BRIDGE_DATABASE_URL
}, async t => {
  process.env.BRIDGE_DATABASE_URL = process.env.TEST_BRIDGE_DATABASE_URL;
  process.env.LOCAL_API_KEY = 'bridge-test-auth';
  process.env.LOG_FORMAT = 'none';
  const { app, browserService } = await import('../src/server.js');
  const { db, migrate } = await import('../src/state-db.js');
  await migrate();
  t.after(() => db.end());
  let count = 0;
  let delivered;
  browserService.sendPrompt = async prompt => {
    delivered = prompt;
    count++;
    return { kind: 'final', content: 'fixture-ok' };
  };
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const scope = randomUUID();
  const headers = { Authorization: 'Bearer bridge-test-auth', 'Content-Type': 'application/json', 'X-Bridge-Project': scope };
  const request = (path, method, body, extra = {}) => fetch(base + path, {
    method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body)
  });

  const created = await request('/admin/state/sessions', 'POST');
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const session = { 'X-Bridge-Session-Id': id };
  t.after(() => db.ended ? undefined : db.query('DELETE FROM bridge_sessions WHERE id = $1', [id]));
  const firstRequest = { input: 'prior context', instructions: 'first instructions' };
  const tagged = { ...session, 'Idempotency-Key': 'test1' };
  const initial = await request('/v1/responses', 'POST', firstRequest, tagged);
  assert.equal(initial.status, 200);
  const initialBody = await initial.json();
  const replay = await request('/v1/responses', 'POST', firstRequest, tagged);
  assert.equal((await replay.json()).id, initialBody.id);
  assert.equal(count, 1);
  const conflict = await request('/v1/responses', 'POST', { input: 'changed' }, tagged);
  assert.equal(conflict.status, 409);
  const isolated = await request('/v1/responses', 'POST', { previous_response_id: initialBody.id, input: 'blocked' },
    { 'X-Bridge-Project': 'foreign' });
  assert.equal(isolated.status, 404);

  const source = 'a'.repeat(64);
  const artifact = await request(`/admin/state/sessions/${id}/artifacts/memory/facts`, 'PUT',
    { source_hash: source, content: { fact: 'verified fact', cookie: 'private value' } });
  assert.equal(artifact.status, 204);
  const second = await request('/v1/responses', 'POST', {
    previous_response_id: initialBody.id, input: 'new context', instructions: 'changed instructions', stream: true,
    bridge_context: { skills: ['testing'], sources: { facts: source } }
  }, session);
  assert.match(await second.text(), /response\.completed/);
  for (const fragment of ['prior context', 'changed instructions', 'verified fact', '[REDACTED]']) {
    assert.ok(delivered.includes(fragment), fragment);
  }
  assert.ok(!delivered.includes('private value'));
  const compact = await request('/v1/responses/compact', 'POST', { previous_response_id: initialBody.id, input: 'next' }, session);
  const compactBody = await compact.json();
  assert.equal(compactBody.object, 'response.compaction');
  assert.equal(compactBody.output[1].content[0].text, 'prior context');
  const recovered = await request('/v1/responses', 'POST', { previous_response_id: compactBody.id, input: 'recover' }, session);
  assert.equal(recovered.status, 200);
  assert.equal(delivered.split('prior context').length, 2);
  const artifacts = await request(`/admin/state/sessions/${id}/artifacts`, 'GET');
  assert.ok((await artifacts.json()).artifacts.some(item => item.kind === 'checkpoint'));
  const chat = await request('/v1/chat/completions', 'POST', { messages: [{ role: 'user', content: 'hello' }], stream: true }, session);
  assert.match(await chat.text(), /chat\.completion\.chunk/);
  await t.test('a fresh process can recover a committed response and a failed transaction rolls back', async () => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { db } from './src/state-db.js';
      const {rows} = await db.query('SELECT response_data FROM bridge_turns WHERE id = $1', [process.argv[1]]);
      process.stdout.write(rows[0].response_data.output_text);
      await db.end();
    `, initialBody.id], { encoding: 'utf8' });
    assert.equal(output, 'fixture-ok');
    const { transaction } = await import('../src/state-db.js');
    await assert.rejects(transaction(db, async client => {
      await client.query('UPDATE bridge_sessions SET scope_hash = $2 WHERE id = $1', [id, 'should-roll-back']);
      await client.query('SELECT 1 / 0');
    }));
    assert.equal((await request(`/admin/state/sessions/${id}`, 'GET')).status, 200);
  });

  await t.test('cancellation and timeout leave the session usable', async () => {
    let begin;
    let canceled;
    const started = new Promise(resolve => { begin = resolve; });
    const finished = new Promise(resolve => { canceled = resolve; });
    browserService.sendPrompt = (_prompt, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { canceled(); reject(signal.reason); }, { once: true });
      begin();
    });
    const controller = new AbortController();
    const cancellation = assert.rejects(fetch(base + '/v1/responses', {
      method: 'POST', headers: { ...headers, ...session, 'Idempotency-Key': 'canceled' },
      body: JSON.stringify({ input: 'cancel this request' }), signal: controller.signal
    }), { name: 'AbortError' });
    await started;
    controller.abort();
    await cancellation;
    await finished;
    const { rowCount } = await db.query("SELECT 1 FROM bridge_turns WHERE request_key = 'canceled' AND session_id = $1", [id]);
    assert.equal(rowCount, 0);

    browserService.sendPrompt = async () => { throw Object.assign(new Error('Provider timeout.'), { status: 504 }); };
    assert.equal((await request('/v1/responses', 'POST', { input: 'timeout' }, session)).status, 504);
    browserService.sendPrompt = async prompt => {
      assert.ok(prompt.includes('finish-marker'));
      return { kind: 'final', content: 'fixture-ok' };
    };
    const large = await request('/v1/responses', 'POST', { input: '0123456789'.repeat(34800) + 'finish-marker' }, session);
    assert.equal((await large.json()).output_text, 'fixture-ok');
  });

  const metrics = await request(`/admin/state/sessions/${id}/attempts`, 'GET');
  const attempts = (await metrics.json()).attempts;
  assert.ok(attempts.some(item => item.outcome === 'replayed'));
  assert.ok(attempts.some(item => item.outcome === 'failed' && item.status === 504));
  assert.ok(attempts.some(item => item.outcome === 'canceled'));
  assert.equal((await request(`/admin/state/sessions/${id}/reset`, 'POST')).status, 204);
  assert.equal((await request('/v1/responses', 'POST', { previous_response_id: initialBody.id }, session)).status, 400);
  assert.equal((await request(`/admin/state/sessions/${id}`, 'DELETE')).status, 204);
  assert.equal((await request(`/admin/state/sessions/${id}`, 'GET')).status, 404);
});
