import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { db, transaction } from './state-db.js';
import { fingerprint, filtered, redactString } from './context-engine.js';

const sessionWork = new Map();
const sessionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const idPattern = /^[A-Za-z0-9_-]{1,256}$/;

export function stateError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export async function serializeSession(id, operation) {
  if (!id) return operation();
  const prior = sessionWork.get(id) ?? Promise.resolve();
  const current = prior.catch(() => {}).then(operation);
  sessionWork.set(id, current);
  try {
    return await current;
  } finally {
    if (sessionWork.get(id) === current) sessionWork.delete(id);
  }
}

export function sessionScope(req) {
  return fingerprint([req.get('x-bridge-project') ?? '', req.get('x-bridge-agent') ?? '']);
}

export function rawProjectScope(req) {
  return req.get('x-bridge-project') ?? '';
}

export async function createSession(scope, { title = null, parentSessionId = null, branchedFromTurnId = null } = {}) {
  const id = randomUUID();
  await db.query(
    'INSERT INTO bridge_sessions (id, scope_hash, title, parent_session_id, branched_from_turn_id) VALUES ($1, $2, $3, $4, $5)',
    [id, scope, title, parentSessionId, branchedFromTurnId]
  );
  return id;
}

export async function requireSession(id, scope) {
  if (!sessionPattern.test(id)) throw stateError('Invalid bridge session ID.', 400, 'invalid_session');
  const result = await db.query(
    "SELECT id, created_at, touched_at, title, parent_session_id, branched_from_turn_id, status, active_checkpoint_id FROM bridge_sessions WHERE id = $1 AND scope_hash = $2 AND touched_at >= now() - $3 * interval '1 day'",
    [id, scope, config.BRIDGE_SESSION_RETENTION_DAYS]
  );
  if (!result.rowCount) throw stateError('Bridge session is unavailable or expired.', 404, 'unknown_session');
  return result.rows[0];
}

function codexClientKey(req) {
  const thread = req.body?.client_metadata?.thread_id;
  if (typeof thread !== 'string' || !sessionPattern.test(thread) || req.get('x-client-request-id') !== thread) return null;
  return fingerprint([thread, req.body.client_metadata['x-codex-installation-id'] ?? null]);
}

async function resolveClientSession(scope, clientKey) {
  if (!clientKey) return { id: await createSession(scope), fresh: true };
  const { rows: [row] } = await db.query(`
    INSERT INTO bridge_sessions (id, scope_hash, client_key) VALUES ($1,$2,$3)
    ON CONFLICT (scope_hash, client_key) DO UPDATE SET client_key = EXCLUDED.client_key
    RETURNING id, (xmax = 0) AS fresh, touched_at >= now() - $4 * interval '1 day' AS active`,
  [randomUUID(), scope, clientKey, config.BRIDGE_SESSION_RETENTION_DAYS]);
  if (!row.active) throw stateError('Bridge session is unavailable or expired.', 404, 'unknown_session');
  return { id: row.id, fresh: row.fresh };
}

async function resolveParent(previous) {
  if (previous === null || previous === undefined || previous === '') return null;
  if (typeof previous !== 'string' || !idPattern.test(previous)) {
    throw stateError('Invalid previous_response_id.', 400, 'invalid_previous_response_id');
  }
  const { rows: [parent] } = await db.query(
    'SELECT turn.session_id, session.client_key FROM bridge_turns turn JOIN bridge_sessions session ON session.id = turn.session_id WHERE turn.id = $1',
    [previous]
  );
  if (!parent) throw stateError('Unknown previous_response_id in the selected store.', 400, 'unknown_previous_response_id');
  return parent;
}

function assertContinuationOwner(explicit, parent, clientKey) {
  if (!parent) return;
  const matches = explicit ? explicit === parent.session_id : !clientKey || clientKey === parent.client_key;
  if (!matches) throw stateError('Continuation belongs to a different session.', 409, 'session_mismatch');
}

async function findIdempotentSession(scope, key) {
  if (!key || !idPattern.test(key)) return null;
  const { rows: [row] } = await db.query(`
    SELECT t.session_id FROM bridge_turns t
    JOIN bridge_sessions s ON s.id = t.session_id
    WHERE s.scope_hash = $1 AND t.request_key = $2 AND s.touched_at >= now() - $3 * interval '1 day'
    LIMIT 1`, [scope, key, config.BRIDGE_SESSION_RETENTION_DAYS]);
  return row?.session_id ?? null;
}

async function resolveSessionId(scope, { explicit, parent, clientKey, idempotencyKey }) {
  if (explicit) {
    await requireSession(explicit, scope);
    return explicit;
  }
  if (parent) {
    await requireSession(parent.session_id, scope);
    return parent.session_id;
  }
  if (!clientKey && idempotencyKey) {
    const existing = await findIdempotentSession(scope, idempotencyKey);
    if (existing) return existing;
  }
  return (await resolveClientSession(scope, clientKey)).id;
}

function optionalSessionInput(forceNew, value) {
  return forceNew ? undefined : value;
}

export async function resolveSession(req, previous = null, { forceNew = false } = {}) {
  const normalizedPrevious = previous === '' ? null : previous;
  const scope = sessionScope(req);
  const explicit = optionalSessionInput(forceNew, req.get('x-bridge-session-id'))?.toLowerCase();
  const parent = forceNew ? null : await resolveParent(normalizedPrevious);
  const clientKey = forceNew ? null : codexClientKey(req);
  assertContinuationOwner(explicit, parent, clientKey);
  const idempotencyKey = optionalSessionInput(forceNew, req.get('idempotency-key'));
  const id = await resolveSessionId(scope, { explicit, parent, clientKey, idempotencyKey });
  return { id, scope, previous: normalizedPrevious };
}

export async function loadSessionChain(id, previous) {
  if (!previous) return [];
  const { rows } = await db.query(`
    WITH RECURSIVE chain AS (
      SELECT id, parent_id, request_data, response_data, endpoint, 1 AS depth
      FROM bridge_turns WHERE session_id = $1 AND id = $2
      UNION ALL
      SELECT turn.id, turn.parent_id, turn.request_data, turn.response_data, turn.endpoint, chain.depth + 1
      FROM bridge_turns turn JOIN chain ON turn.id = chain.parent_id
      WHERE turn.session_id = $1 AND chain.depth < $3 AND chain.endpoint <> 'compact'
    )
    SELECT id, parent_id, endpoint, request_data AS request, response_data AS response
    FROM chain ORDER BY depth DESC`, [id, previous, config.BRIDGE_MAX_CHAIN_DEPTH]);
  if (!rows.length) throw stateError('Continuation was removed.', 409, 'continuation_unavailable');
  if (rows[0].parent_id && rows[0].endpoint !== 'compact') {
    throw stateError('Continuation exceeds the replay limit. Supply a compacted input explicitly.', 413, 'continuation_limit');
  }
  return rows;
}

function issuedTools(response) {
  return response.output?.some(item => item.type === 'function_call') ||
    response.choices?.some(choice => choice.message?.tool_calls?.length);
}

function assertReplayValid(row, hash) {
  if (row.request_hash !== hash) throw stateError('Idempotency-Key was used with a different request.', 409, 'idempotency_conflict');
  if (!row.replayable) throw stateError('This response contained redacted fields and cannot be replayed safely.', 409, 'redacted_replay');
  if (issuedTools(row.response_data)) {
    throw stateError('This request already issued tool calls. Recover its call IDs before continuing.', 409, 'tool_calls_already_issued');
  }
}

export async function loadSessionAndReplay(session, key, hash) {
  if (key && !idPattern.test(key)) throw stateError('Invalid Idempotency-Key.', 400, 'invalid_idempotency_key');
  const query = key
    ? `SELECT s.id, t.request_hash, t.response_data, t.replayable
       FROM bridge_sessions s
       LEFT JOIN bridge_turns t ON t.session_id = s.id AND t.request_key = $3
       WHERE s.id = $1 AND s.scope_hash = $2 AND s.touched_at >= now() - $4 * interval '1 day'`
    : `SELECT s.id FROM bridge_sessions s
       WHERE s.id = $1 AND s.scope_hash = $2 AND s.touched_at >= now() - $3 * interval '1 day'`;
  const params = key
    ? [session.id, session.scope, key, config.BRIDGE_SESSION_RETENTION_DAYS]
    : [session.id, session.scope, config.BRIDGE_SESSION_RETENTION_DAYS];
  const { rows: [row] } = await db.query(query, params);
  if (!row) throw stateError('Bridge session is unavailable or expired.', 404, 'unknown_session');
  if (!key || !row.request_hash) return null;
  assertReplayValid(row, hash);
  return row.response_data;
}

export async function persistBlobs(client, scopeHash, blobs) {
  if (!Array.isArray(blobs) || !blobs.length) return;
  for (const blob of blobs) {
    await client.query(`INSERT INTO bridge_blobs (scope_hash, content_hash, kind, byte_size, content)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT (scope_hash, content_hash) DO NOTHING`,
    [scopeHash, blob.contentHash, blob.kind, blob.byteSize, JSON.stringify(filtered(blob.content))]);
  }
}

export async function saveArtifact(client, id, { kind, key, content, sourceHash = null }) {
  await client.query(`INSERT INTO bridge_artifacts (session_id, kind, key, content, source_hash)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (session_id, kind, key) DO UPDATE
    SET content = EXCLUDED.content, source_hash = EXCLUDED.source_hash, updated_at = now()`,
  [id, kind, key, JSON.stringify(filtered(content)), sourceHash]);
}

export async function saveSessionTurn(session, turn) {
  await transaction(db, async client => {
    const checkpointId = turn.checkpoint ? turn.response.id : null;
    const safeTitle = typeof turn.title === 'string' ? redactString(turn.title) : null;
    const touched = await client.query(
      'UPDATE bridge_sessions SET touched_at = now(), status = \'active\', title = COALESCE(title, $3), active_checkpoint_id = COALESCE($4, active_checkpoint_id) WHERE id = $1 AND scope_hash = $2',
      [session.id, session.scope, safeTitle, checkpointId]
    );
    if (!touched.rowCount) throw stateError('Session was removed before the turn completed.', 409, 'session_removed');
    const response = filtered(turn.response);
    const replayable = fingerprint(response) === fingerprint(turn.response);
    await client.query(`INSERT INTO bridge_turns
      (id, session_id, parent_id, endpoint, request_key, request_hash, instructions_hash, tools_hash, request_data, response_data, metrics, replayable)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
      turn.response.id, session.id, session.previous, turn.endpoint, turn.key, turn.hash,
      fingerprint(turn.instructions), fingerprint(turn.tools), filtered(turn.request), response, turn.metrics, replayable
    ]);
    if (turn.checkpoint) await saveArtifact(client, session.id, { kind: 'checkpoint', key: turn.response.id, content: turn.checkpoint });
    await persistBlobs(client, session.scope, turn.blobsToStore);
    turn.signal?.throwIfAborted();
  });
}

export async function purgeExpiredSessions() {
  return db.query("DELETE FROM bridge_sessions WHERE touched_at < now() - $1 * interval '1 day'",
    [config.BRIDGE_SESSION_RETENTION_DAYS]);
}
