import { Router } from 'express';
import { db, transaction } from './state-db.js';
import { createSession, purgeExpiredSessions, requireSession, saveArtifact, serializeSession, sessionScope, stateError } from './session-manager.js';
import { branchSession, clearSession, listSessions, loadBlobByPrefix, resumeSession } from './session-lifecycle.js';
import { projectRoutes } from './project-routes.js';
import { buildTelemetryReport } from './metrics.js';
import { getActiveBrowserService } from './services/index.js';

const artifactKinds = new Set(['checkpoint', 'memory', 'snapshot']);
export const stateRoutes = Router();

function route(handler) {
  return (req, res, next) => {
    Promise.resolve().then(() => handler(req, res)).catch(next);
  };
}

function scoped(handler) {
  return route((req, res) => serializeSession(req.params.id, async () => {
    const scope = sessionScope(req);
    const session = await requireSession(req.params.id, scope);
    await handler(req, res, session, scope);
  }));
}

stateRoutes.use((_req, _res, next) => {
  if (!db) return next(stateError('Enable bridge PostgreSQL state to use session administration.', 503, 'state_disabled'));
  return next();
});

stateRoutes.get('/sessions', route(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  const sessions = await listSessions(sessionScope(req), { status, limit: req.query.limit });
  res.json({ sessions });
}));

stateRoutes.post('/sessions', route(async (req, res) => {
  res.status(201).json({ id: await createSession(sessionScope(req), { title: req.body?.title ?? null }) });
}));

stateRoutes.post('/sessions/purge-expired', route(async (_req, res) => {
  res.json({ deleted: (await purgeExpiredSessions()).rowCount });
}));

stateRoutes.get('/sessions/:id', scoped(async (_req, res, session) => {
  const { rows: turns } = await db.query(
    'SELECT id, parent_id, endpoint, instructions_hash, tools_hash, metrics, created_at FROM bridge_turns WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100',
    [session.id]
  );
  res.json({ ...session, turns });
}));

stateRoutes.post('/sessions/:id/branch', scoped(async (req, res, session, scope) => {
  const branched = await branchSession(scope, session.id, {
    fromTurnId: req.body?.from_turn_id ?? null,
    title: req.body?.title ?? null
  });
  res.status(201).json(branched);
}));

stateRoutes.post('/sessions/:id/resume', scoped(async (_req, res, session, scope) => {
  res.json(await resumeSession(scope, session.id));
}));

stateRoutes.post('/sessions/:id/clear', scoped(async (req, res, session, scope) => {
  const keepMemories = req.body?.keep_memories !== false;
  await clearSession(scope, session.id, { keepMemories });
  res.sendStatus(204);
}));

stateRoutes.get('/sessions/:id/attempts', scoped(async (_req, res, session) => {
  const { rows } = await db.query(
    'SELECT endpoint, outcome, status, metrics, created_at FROM bridge_attempts WHERE session_id = $1 ORDER BY id DESC LIMIT 100',
    [session.id]
  );
  res.json({ attempts: rows });
}));

stateRoutes.get('/sessions/:id/turns/:turnId', scoped(async (req, res, session) => {
  const { rows: [turn] } = await db.query(
    'SELECT id, parent_id, endpoint, request_data, response_data, metrics FROM bridge_turns WHERE session_id = $1 AND id = $2',
    [session.id, req.params.turnId]
  );
  if (!turn) throw stateError('Unknown turn in this session.', 404, 'unknown_turn');
  res.json(turn);
}));

stateRoutes.post('/sessions/:id/reset', scoped(async (_req, res, session) => {
  await transaction(db, async client => {
    await client.query('DELETE FROM bridge_attempts WHERE session_id = $1', [session.id]);
    await client.query('DELETE FROM bridge_turns WHERE session_id = $1', [session.id]);
    await client.query('DELETE FROM bridge_artifacts WHERE session_id = $1', [session.id]);
    await client.query('UPDATE bridge_sessions SET touched_at = now(), active_checkpoint_id = NULL WHERE id = $1', [session.id]);
  });
  res.sendStatus(204);
}));

stateRoutes.get('/sessions/:id/artifacts', scoped(async (_req, res, session) => {
  const { rows } = await db.query(
    'SELECT kind, key, source_hash, content, updated_at FROM bridge_artifacts WHERE session_id = $1 ORDER BY kind, key',
    [session.id]
  );
  res.json({ artifacts: rows });
}));

stateRoutes.put('/sessions/:id/artifacts/:kind/:key', scoped(async (req, res, session) => {
  const { kind, key } = req.params;
  if (!['memory', 'snapshot'].includes(kind) || key.length > 256 || req.body?.content === undefined) {
    throw stateError('Expected a memory or snapshot key and content.', 400, 'invalid_artifact');
  }
  const sourceHash = req.body?.source_hash;
  if (typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/i.test(sourceHash)) {
    throw stateError('A SHA-256 source file hash is required.', 400, 'invalid_source_hash');
  }
  await saveArtifact(db, session.id, { kind, key, content: req.body.content, sourceHash: sourceHash.toLowerCase() });
  res.sendStatus(204);
}));

stateRoutes.delete('/sessions/:id/artifacts/:kind/:key', scoped(async (req, res, session) => {
  const { kind, key } = req.params;
  if (!artifactKinds.has(kind)) throw stateError('Unknown artifact kind.', 400, 'invalid_artifact');
  await db.query('DELETE FROM bridge_artifacts WHERE session_id = $1 AND kind = $2 AND key = $3', [session.id, kind, key]);
  res.sendStatus(204);
}));

stateRoutes.delete('/sessions/:id', scoped(async (_req, res, session) => {
  await db.query('DELETE FROM bridge_sessions WHERE id = $1', [session.id]);
  res.sendStatus(204);
}));

stateRoutes.get('/blobs/:prefix', route(async (req, res) => {
  const blob = await loadBlobByPrefix(sessionScope(req), req.params.prefix);
  if (!blob) throw stateError('Unknown archived blob prefix.', 404, 'unknown_blob');
  res.json(blob);
}));

stateRoutes.get('/metrics', route(async (req, res) => {
  const service = await getActiveBrowserService();
  res.json(await buildTelemetryReport({ scopeHash: sessionScope(req), browserHealth: await service.health() }));
}));

stateRoutes.use(projectRoutes);
