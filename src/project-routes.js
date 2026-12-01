import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { db } from './state-db.js';
import { sessionScope, stateError } from './session-manager.js';
import { indexRepository, listIndexedFiles } from './repo-index.js';
import { upsertProjectMemory } from './memory-store.js';
import { listAllSkills, upsertCustomSkill } from './skills-engine.js';

export const projectRoutes = Router();

function route(handler) {
  return (req, res, next) => {
    Promise.resolve().then(() => handler(req, res)).catch(next);
  };
}

projectRoutes.post('/projects/index', route(async (req, res) => {
  const rootPath = req.body?.root_path;
  if (typeof rootPath !== 'string' || !rootPath.trim()) {
    throw stateError('A local root_path string is required.', 400, 'invalid_root_path');
  }
  const resolved = path.resolve(rootPath);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isDirectory()) throw stateError('root_path must point to an existing directory.', 400, 'invalid_root_path');
  const summary = await indexRepository(sessionScope(req), resolved);
  res.json(summary);
}));

projectRoutes.get('/projects/files', route(async (req, res) => {
  const includeStale = req.query.include_stale === 'true';
  const files = await listIndexedFiles(sessionScope(req), { includeStale, limit: Number(req.query.limit) || 100 });
  res.json({ files });
}));

projectRoutes.get('/projects/memories', route(async (req, res) => {
  const includeStale = req.query.include_stale === 'true';
  const { rows } = await db.query(`
    SELECT kind, mem_key, summary, content, source_files, stale, updated_at
    FROM bridge_project_memories
    WHERE scope_hash = $1 AND ($2::boolean OR stale = false)
    ORDER BY updated_at DESC LIMIT 100`, [sessionScope(req), includeStale]);
  res.json({ memories: rows });
}));

const memoryKinds = new Set(['fact', 'decision', 'error', 'solution', 'architecture', 'file_summary', 'convention', 'debt']);

function validMemoryPayload(kind, key, body) {
  return memoryKinds.has(kind) && Boolean(key) && key.length <= 256 && typeof body?.summary === 'string';
}

projectRoutes.put('/projects/memories/:kind/:key', route(async (req, res) => {
  const { kind, key } = req.params;
  if (!validMemoryPayload(kind, key, req.body)) {
    throw stateError('Valid memory kind, key, and summary are required.', 400, 'invalid_memory');
  }
  await upsertProjectMemory(sessionScope(req), {
    kind,
    memKey: key,
    summary: req.body.summary,
    content: req.body.content ?? { summary: req.body.summary },
    sourceFiles: Array.isArray(req.body.source_files) ? req.body.source_files : [],
    sourceHashes: req.body.source_hashes ?? {}
  });
  res.sendStatus(204);
}));

projectRoutes.get('/skills', route(async (req, res) => {
  res.json({ skills: await listAllSkills(sessionScope(req)) });
}));

projectRoutes.put('/skills/:id', route(async (req, res) => {
  const { id } = req.params;
  if (!/^[a-z0-9_-]{2,64}$/i.test(id) || typeof req.body?.guidance !== 'string' || !req.body.guidance.trim()) {
    throw stateError('Valid skill id and non-empty guidance are required.', 400, 'invalid_skill');
  }
  await upsertCustomSkill(sessionScope(req), id, req.body);
  res.sendStatus(204);
}));
