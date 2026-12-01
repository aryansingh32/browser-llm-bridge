import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { db } from './state-db.js';
import { filtered, fingerprint, redactString } from './context-engine.js';
import { callListFromItem, extractPathHint, isOutputItem, isRealErrorLine, outputCallId, textOf } from './context-archive.js';

const writeToolRe = /(write|edit|patch|create|update|delete|remove|apply_patch)/i;
const testToolRe = /(test|check|lint|build|verify|exec|shell|bash|cmd)/i;
const archiveTagRe = /\barchived:([a-f0-9]{8,64})/gi;

function rawOutputText(item) {
  if (typeof item?.output === 'string') return item.output;
  if (item?.output !== undefined) return JSON.stringify(item.output);
  return textOf(item?.content);
}

export async function upsertProjectMemory(scopeHash, entry) {
  if (!db) return;
  const files = Array.isArray(entry.sourceFiles) ? entry.sourceFiles : [];
  const safeSummary = redactString(String(entry.summary ?? ''));
  const safeContent = filtered(entry.content ?? {});
  await db.query(`
    INSERT INTO bridge_project_memories
      (id, scope_hash, kind, mem_key, summary, content, source_files, source_hashes, stale, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,now())
    ON CONFLICT (scope_hash, kind, mem_key) DO UPDATE SET
      summary = EXCLUDED.summary, content = EXCLUDED.content,
      source_files = EXCLUDED.source_files, source_hashes = EXCLUDED.source_hashes,
      stale = false, updated_at = now()`,
  [randomUUID(), scopeHash, entry.kind, entry.memKey, safeSummary, JSON.stringify(safeContent), files, JSON.stringify(entry.sourceHashes ?? {})]);
}

export async function invalidateFiles(scopeHash, filePaths) {
  if (!db || !filePaths.length) return;
  await db.query(
    'UPDATE bridge_project_files SET stale = true, updated_at = now() WHERE scope_hash = $1 AND file_path = ANY($2::text[])',
    [scopeHash, filePaths]
  ).catch(() => {});
  await db.query(
    'UPDATE bridge_project_memories SET stale = true, updated_at = now() WHERE scope_hash = $1 AND source_files && $2::text[]',
    [scopeHash, filePaths]
  ).catch(() => {});
}

function recordCallSignals(item, callsById, modifiedFiles) {
  for (const call of callListFromItem(item)) {
    const fn = call.function ?? call;
    const name = fn.name ?? '';
    const pathHint = extractPathHint(fn.arguments);
    callsById.set(call.call_id ?? call.id, { name, pathHint });
    if (pathHint && writeToolRe.test(name)) modifiedFiles.add(pathHint);
  }
}

function recordOutputSignals(item, callsById, errors) {
  const raw = rawOutputText(item);
  const meta = callsById.get(outputCallId(item));
  const errLine = raw.split(/\r?\n/).find(isRealErrorLine);
  if (errLine) {
    errors.push({ line: errLine.trim().slice(0, 220), file: meta?.pathHint ?? null, tool: meta?.name ?? 'tool' });
    return false;
  }
  return Boolean(meta && testToolRe.test(meta.name) && /\b(pass(?:ed)?|ok|0 failed|# fail 0|success)\b/i.test(raw));
}

function collectTurnSignals(items) {
  const modifiedFiles = new Set();
  const callsById = new Map();
  const errors = [];
  let sawCleanTestPass = false;

  for (const item of items) {
    recordCallSignals(item, callsById, modifiedFiles);
    if (isOutputItem(item) && recordOutputSignals(item, callsById, errors)) {
      sawCleanTestPass = true;
    }
  }
  return { modifiedFiles: [...modifiedFiles], errors: errors.slice(0, 4), sawCleanTestPass };
}

async function saveTurnMemories(scopeHash, errors, modifiedFiles, sawCleanTestPass) {
  for (const err of errors) {
    await upsertProjectMemory(scopeHash, {
      kind: 'error',
      memKey: `err_${fingerprint(err.line).slice(0, 16)}`,
      summary: err.line,
      content: err,
      sourceFiles: err.file ? [err.file] : []
    }).catch(() => {});
  }
  if (!sawCleanTestPass || !modifiedFiles.length) return;
  await upsertProjectMemory(scopeHash, {
    kind: 'solution',
    memKey: `fix_${fingerprint(modifiedFiles).slice(0, 16)}`,
    summary: `Verified check pass after editing ${modifiedFiles.join(', ')}`,
    content: { files: modifiedFiles, verified: true },
    sourceFiles: modifiedFiles
  }).catch(() => {});
}

export async function learnFromTurn({ scopeHash, items }) {
  if (!db || !config.BRIDGE_AUTO_MEMORY || !scopeHash) return;
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return;
  const { modifiedFiles, errors, sawCleanTestPass } = collectTurnSignals(list);
  await invalidateFiles(scopeHash, modifiedFiles);
  await saveTurnMemories(scopeHash, errors, modifiedFiles, sawCleanTestPass);
}

function tokenizeQuery(text) {
  const words = String(text ?? '').toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? [];
  return [...new Set(words)].slice(0, 24);
}

function scoreRow(tokens, textBlob) {
  if (!tokens.length) return 1;
  const lower = textBlob.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (lower.includes(token)) score += 1;
  }
  return score;
}

function selectWithinBudget(scoredRows, maxItems, maxChars) {
  const picked = [];
  let chars = 0;
  for (const { item, score } of scoredRows) {
    if (score <= 0 || picked.length >= maxItems) continue;
    const serialized = JSON.stringify(item);
    if (chars + serialized.length > maxChars) continue;
    chars += serialized.length;
    picked.push(item);
  }
  return picked;
}

export async function retrieveRelevantMemory({ scopeHash, queryText, maxChars = 1800 }) {
  if (!db || !scopeHash || !queryText) return { memories: [], files: [], staleSkipped: 0, recoveredBlobs: [] };
  const tokens = tokenizeQuery(queryText);

  const [memResult, fileResult, staleResult] = await Promise.all([
    db.query(
      'SELECT kind, mem_key, summary, source_files, updated_at FROM bridge_project_memories WHERE scope_hash = $1 AND stale = false ORDER BY updated_at DESC LIMIT 60',
      [scopeHash]
    ),
    db.query(
      'SELECT file_path, language, symbols, imports, summary FROM bridge_project_files WHERE scope_hash = $1 AND stale = false ORDER BY updated_at DESC LIMIT 120',
      [scopeHash]
    ),
    db.query('SELECT COUNT(*)::int AS count FROM bridge_project_memories WHERE scope_hash = $1 AND stale = true', [scopeHash])
  ]);

  const scoredMems = memResult.rows
    .map(r => ({ item: { kind: r.kind, key: r.mem_key, summary: r.summary, files: r.source_files }, score: scoreRow(tokens, `${r.mem_key} ${r.summary} ${r.source_files.join(' ')}`) }))
    .sort((a, b) => b.score - a.score);
  const scoredFiles = fileResult.rows
    .map(f => ({ item: { path: f.file_path, summary: f.summary, imports: f.imports.slice(0, 8) }, score: scoreRow(tokens, `${f.file_path} ${f.summary} ${JSON.stringify(f.symbols)}`) }))
    .sort((a, b) => b.score - a.score);

  const recoveredBlobs = await recoverMentionedBlobs(scopeHash, queryText);
  return {
    memories: selectWithinBudget(scoredMems, 6, Math.floor(maxChars * 0.6)),
    files: selectWithinBudget(scoredFiles, 6, Math.floor(maxChars * 0.4)),
    staleSkipped: staleResult.rows[0]?.count ?? 0,
    recoveredBlobs
  };
}

async function recoverMentionedBlobs(scopeHash, queryText) {
  const prefixes = [...new Set([...String(queryText).matchAll(archiveTagRe)].map(m => m[1].toLowerCase()))].slice(0, 4);
  if (!prefixes.length) return [];
  const recovered = [];
  for (const prefix of prefixes) {
    const { rows: [row] } = await db.query(
      'SELECT content_hash, kind, content FROM bridge_blobs WHERE scope_hash = $1 AND content_hash LIKE $2 LIMIT 1',
      [scopeHash, `${prefix}%`]
    );
    if (!row) continue;
    const text = typeof row.content === 'string' ? row.content : JSON.stringify(row.content);
    recovered.push({ hash: row.content_hash.slice(0, 12), kind: row.kind, content: text.slice(0, 4000) });
  }
  return recovered;
}
