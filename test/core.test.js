import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCheckpoint, validateContinuation } from '../src/checkpoints.js';
import { describeHistory, filtered, fingerprint, measureContext } from '../src/context-engine.js';
import { parseEnvelope } from '../src/envelope.js';
import { validateRequestTools } from '../src/tools.js';
import { serializeSession } from '../src/session-manager.js';

const tool = { type: 'function', name: 'inspect_fixture', parameters: {
  type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
} };
const call = { id: 'call_one', name: tool.name, arguments: { path: 'fixture.txt' } };
const envelope = { kind: 'tool_calls', tool_calls: [call] };

test('tool schema, authorization, shape and unique ID constraints', () => {
  assert.doesNotThrow(() => validateRequestTools(envelope, { tools: [tool] }, 'responses'));
  const wrong = { kind: 'tool_calls', tool_calls: [{ ...call, arguments: { path: 7 } }] };
  assert.throws(() => validateRequestTools(wrong, { tools: [tool] }, 'responses'), /schema/);
  assert.throws(() => validateRequestTools(envelope, { tool_choice: 'none', tools: [tool] }, 'responses'), /disabled/i);
  assert.throws(() => validateRequestTools({ kind: 'final' }, { tool_choice: 'required' }, 'chat'), /required/);
  const double = { kind: 'tool_calls', tool_calls: [call, call] };
  assert.throws(() => validateRequestTools(double, { tools: [tool] }, 'responses'), /Duplicate/);
  assert.throws(() => validateRequestTools(double, { tools: [tool], parallel_tool_calls: false }, 'responses'), /Parallel/);
  assert.ok(parseEnvelope('{"kind":"tool_calls","tool_calls":[null]}').parse_error);
  assert.notEqual(fingerprint(tool), fingerprint({ ...tool, parameters: { type: 'object' } }));
});

test('lossless checkpoint preserves unresolved call and exact user input', () => {
  const pending = { type: 'function_call', call_id: 'call_one', name: 'inspect_fixture', arguments: '{"path":"fixture.txt"}' };
  const chain = [{ id: 'resp_1', request: { input: 'Preserve spacing\n  exactly' }, response: { output: [pending] } }];
  const { output, checkpoint } = buildCheckpoint({ input: [] }, chain);
  assert.deepEqual(checkpoint.source_response_ids, ['resp_1']);
  assert.deepEqual(checkpoint.pending_tool_calls, [pending]);
  assert.equal(output[0].content[0].text, 'Preserve spacing\n  exactly');
  const result = { type: 'function_call_output', call_id: 'call_one', output: 'result' };
  assert.doesNotThrow(() => validateContinuation([result], chain));
  assert.throws(() => validateContinuation([result, result], chain), /pending/);
});

test('stable hashes detect exact duplicates and sensitive structured fields are redacted', () => {
  assert.equal(fingerprint({ b: 2, a: 1 }), fingerprint({ a: 1, b: 2 }));
  assert.equal(describeHistory([{ a: 1 }, { a: 1 }, { a: 2 }]).unique_items, 2);
  assert.deepEqual(filtered({ nested: [{ Authorization: 'value', content: 'ok', refresh_token: 'value' }] }),
    { nested: [{ Authorization: '[REDACTED]', content: 'ok', refresh_token: '[REDACTED]' }] });
  assert.deepEqual(measureContext('界界'), { characters: 2, estimated_tokens: 2 });
});

test('same-session operations serialize while independent sessions can progress', async () => {
  const events = [];
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const first = serializeSession('first', async () => { events.push('first-start'); await paused; events.push('first-end'); });
  const second = serializeSession('first', () => events.push('second'));
  await serializeSession('other', () => events.push('other'));
  assert.deepEqual(events, ['first-start', 'other']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'other', 'first-end', 'second']);
});
