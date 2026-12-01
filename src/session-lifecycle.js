import { randomUUID } from 'node:crypto';
import { db, transaction } from './state-db.js';
import { config } from './config.js';
import { buildCheckpoint } from './checkpoints.js';
import { fingerprint, pendingCalls } from './context-engine.js';
import { loadSessionChain, persistBlobs, requireSession, saveArtifact, stateError } from './session-manager.js';

export async function listSessions(scope, { status = null, limit = 50 } = {}) {
  const parsed = Number.parseInt(String(limit ?? '50'), 10);
  const safeLimit = Number.isFinite(parsed) ? Math.min(Math.max(1, parsed), 200) : 50;
  const { rows } = await db.query(`
    SELECT s.id, s.title, s.status, s.parent_session_id, s.branched_from_turn_id,
           s.active_checkpoint_id, s.created_at, s.touched_at,
           COUNT(t.id)::int AS turn_count,
           (SELECT id FROM bridge_turns lt WHERE lt.session_id = s.id ORDER BY lt.created_at DESC, lt.id DESC LIMIT 1) AS head_turn_id
    FROM bridge_sessions s
    LEFT JOIN bridge_turns t ON t.session_id = s.id
    WHERE s.scope_hash = $1
      AND s.touched_at >= now() - $2 * interval '1 day'
      AND ($3::text IS NULL OR s.status = $3)
    GROUP BY s.id
    ORDER BY s.touched_at DESC
    LIMIT $4`, [scope, config.BRIDGE_SESSION_RETENTION_DAYS, status, safeLimit]);
  return rows;
}

async function resolveBranchAnchor(sessionId, fromTurnId) {
  if (fromTurnId) {
    const { rows: [turn] } = await db.query(
      'SELECT id FROM bridge_turns WHERE session_id = $1 AND id = $2',
      [sessionId, fromTurnId]
    );
    if (!turn) throw stateError('Requested branch turn does not exist in this session.', 404, 'unknown_turn');
    return turn.id;
  }
  const { rows: [latest] } = await db.query(
    'SELECT id FROM bridge_turns WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
    [sessionId]
  );
  return latest?.id ?? null;
}

export async function branchSession(scope, sourceId, { fromTurnId = null, title = null } = {}) {
  const source = await requireSession(sourceId, scope);
  const anchorId = await resolveBranchAnchor(source.id, fromTurnId);
  const chain = anchorId ? await loadSessionChain(source.id, anchorId) : [];
  const { output, checkpoint, blobsToStore } = buildCheckpoint({ input: [], instructions: null }, chain);
  const branchId = randomUUID();
  const branchTurnId = anchorId ? `cmp_branch_${randomUUID().replaceAll('-', '')}` : null;

  await transaction(db, async client => {
    await client.query(
      'INSERT INTO bridge_sessions (id, scope_hash, title, parent_session_id, branched_from_turn_id, active_checkpoint_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [branchId, scope, title ?? source.title, source.id, anchorId, branchTurnId]
    );
    await client.query(
      "INSERT INTO bridge_artifacts (session_id, kind, key, source_hash, content) SELECT $2, kind, key, source_hash, content FROM bridge_artifacts WHERE session_id = $1 AND kind IN ('memory', 'snapshot')",
      [source.id, branchId]
    );
    await persistBlobs(client, scope, blobsToStore);
    if (!branchTurnId) return;
    const response = {
      id: branchTurnId,
      object: 'response.compaction',
      created_at: Math.floor(Date.now() / 1000),
      output,
      usage: null
    };
    await client.query(
      `INSERT INTO bridge_turns (id, session_id, parent_id, endpoint, request_hash, instructions_hash, tools_hash, request_data, response_data, metrics, replayable)
       VALUES ($1,$2,NULL,'compact',$3,$4,$5,'{}'::jsonb,$6,$7,true)`,
      [branchTurnId, branchId, fingerprint(['branch', source.id, anchorId]), fingerprint([]), fingerprint([]), response, { branched_from: anchorId }]
    );
    await saveArtifact(client, branchId, { kind: 'checkpoint', key: branchTurnId, content: checkpoint });
  });

  return { id: branchId, parent_session_id: source.id, branched_from_turn_id: anchorId, head_response_id: branchTurnId };
}

export async function clearSession(scope, sessionId, { keepMemories = true } = {}) {
  await requireSession(sessionId, scope);
  await transaction(db, async client => {
    await client.query('DELETE FROM bridge_attempts WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM bridge_turns WHERE session_id = $1', [sessionId]);
    const artifactFilter = keepMemories ? "AND kind = 'checkpoint'" : '';
    await client.query(`DELETE FROM bridge_artifacts WHERE session_id = $1 ${artifactFilter}`, [sessionId]);
    await client.query("UPDATE bridge_sessions SET touched_at = now(), status = 'cleared', active_checkpoint_id = NULL WHERE id = $1", [sessionId]);
  });
}

function turnInputItems(turn) {
  if (Array.isArray(turn.request?.input)) return turn.request.input;
  if (Array.isArray(turn.request?.messages)) return turn.request.messages;
  return [];
}

function turnResponseItems(turn) {
  const out = Array.isArray(turn.response?.output) ? turn.response.output : [];
  const choices = turn.response?.choices?.map(c => c.message).filter(Boolean) ?? [];
  return [...out, ...choices];
}

export async function resumeSession(scope, sessionId) {
  const session = await requireSession(sessionId, scope);
  const { rows: [latest] } = await db.query(
    'SELECT id, parent_id, endpoint, created_at FROM bridge_turns WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
    [session.id]
  );
  const chain = latest ? await loadSessionChain(session.id, latest.id) : [];
  const allItems = chain.flatMap(turn => [...turnInputItems(turn), ...turnResponseItems(turn)]);
  const { rows: [{ count: turnCount }] } = await db.query(
    'SELECT COUNT(*)::int AS count FROM bridge_turns WHERE session_id = $1',
    [session.id]
  );
  return {
    session,
    turn_count: turnCount,
    head_turn: latest ?? null,
    pending_tool_calls: pendingCalls(allItems),
    resumable_previous_response_id: latest?.id ?? null
  };
}

export async function loadBlobByPrefix(scope, prefix) {
  if (!/^[a-f0-9]{8,64}$/i.test(prefix ?? '')) return null;
  const { rows: [row] } = await db.query(
    'SELECT content_hash, kind, byte_size, content FROM bridge_blobs WHERE scope_hash = $1 AND content_hash LIKE $2 LIMIT 1',
    [scope, `${prefix.toLowerCase()}%`]
  );
  return row ?? null;
}
