import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { db, transaction } from './state-db.js';

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'target', '.cache', '.turbo'
]);

const EXT_LANG = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'javascript'],
  ['.ts', 'typescript'], ['.tsx', 'typescript'], ['.py', 'python'], ['.sql', 'sql'],
  ['.go', 'go'], ['.rs', 'rust'], ['.java', 'java'], ['.json', 'json'],
  ['.yaml', 'yaml'], ['.yml', 'yaml'], ['.md', 'markdown'], ['.sh', 'shell'],
  ['.css', 'css'], ['.html', 'html']
]);

function detectLanguage(filePath) {
  return EXT_LANG.get(path.extname(filePath).toLowerCase()) ?? 'unknown';
}

function extractRegexMatches(text, regex, groupIndex = 1, max = 40) {
  const results = [];
  const seen = new Set();
  for (const match of text.matchAll(regex)) {
    const val = match[groupIndex]?.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    results.push(val);
    if (results.length >= max) break;
  }
  return results;
}

export function extractFileMetadata(relPath, content) {
  const language = detectLanguage(relPath);
  const imports = [
    ...extractRegexMatches(content, /(?:import\s+[^\n;]{1,200}?\s+from\s+|require\s*\(\s*)['"]([^'"]+)['"]/g),
    ...extractRegexMatches(content, /^\s*(?:from|import)\s+([a-zA-Z0-9_.]+)/gm)
  ].slice(0, 30);
  const symbols = [
    ...extractRegexMatches(content, /\b(?:export\s+(?:async\s+)?)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g),
    ...extractRegexMatches(content, /\bexport\s+(?:const|let|type|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g),
    ...extractRegexMatches(content, /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/gm),
    ...extractRegexMatches(content, /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_.]+)/gi)
  ].slice(0, 40);
  const lines = content.split(/\r?\n/).length;
  const symPreview = symbols.slice(0, 6).join(', ');
  const summary = `${language} (${lines} lines)${symPreview ? `: ${symPreview}` : ''}`;
  return { language, symbols, imports, summary };
}

function shouldSkipEntry(entry) {
  return entry.name.startsWith('.') && entry.name !== '.env.example';
}

async function handleDirectoryEntry(entry, ctx) {
  const fullPath = path.join(ctx.currentDir, entry.name);
  if (entry.isDirectory()) {
    if (!IGNORE_DIRS.has(entry.name)) {
      await collectFiles(ctx.rootDir, fullPath, ctx.results, ctx.maxFiles);
    }
    return;
  }
  if (!entry.isFile()) return;
  const ext = path.extname(entry.name).toLowerCase();
  if (!EXT_LANG.has(ext)) return;
  ctx.results.push({ fullPath, relPath: path.relative(ctx.rootDir, fullPath).replaceAll('\\', '/') });
}

async function collectFiles(rootDir, currentDir, results, maxFiles) {
  if (results.length >= maxFiles) return;
  const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (results.length >= maxFiles) break;
    if (shouldSkipEntry(entry)) continue;
    await handleDirectoryEntry(entry, { rootDir, currentDir, results, maxFiles });
  }
}

async function readIndexableFile({ fullPath, relPath }, maxBytes) {
  const stat = await fs.stat(fullPath).catch(() => null);
  if (!stat || stat.size > maxBytes) return null;
  const content = await fs.readFile(fullPath, 'utf8').catch(() => null);
  if (content === null || content.includes('\0')) return null;
  const hash = createHash('sha256').update(content).digest('hex');
  return { relPath, hash, ...extractFileMetadata(relPath, content) };
}

async function applyFileUpdates(client, scopeHash, records, existingMap) {
  let updated = 0;
  let unchanged = 0;
  const stalePaths = [];
  for (const rec of records) {
    const prevHash = existingMap.get(rec.relPath);
    if (prevHash === rec.hash) {
      unchanged += 1;
      continue;
    }
    updated += 1;
    if (prevHash) stalePaths.push(rec.relPath);
    await client.query(`
      INSERT INTO bridge_project_files (scope_hash, file_path, content_hash, language, symbols, imports, summary, stale, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, false, now())
      ON CONFLICT (scope_hash, file_path) DO UPDATE SET
        content_hash = EXCLUDED.content_hash, language = EXCLUDED.language,
        symbols = EXCLUDED.symbols, imports = EXCLUDED.imports,
        summary = EXCLUDED.summary, stale = false, updated_at = now()`,
    [scopeHash, rec.relPath, rec.hash, rec.language, JSON.stringify(rec.symbols), JSON.stringify(rec.imports), rec.summary]);
  }
  return { updated, unchanged, stalePaths };
}

export async function indexRepository(scopeHash, rootPath, { maxFiles = 600, maxBytes = 200000 } = {}) {
  if (!db) throw new Error('PostgreSQL state must be enabled to index a repository.');
  const resolvedRoot = path.resolve(rootPath);
  const candidates = [];
  await collectFiles(resolvedRoot, resolvedRoot, candidates, maxFiles);
  const records = (await Promise.all(candidates.map(item => readIndexableFile(item, maxBytes)))).filter(Boolean);
  const currentSet = new Set(records.map(r => r.relPath));

  return transaction(db, async client => {
    const { rows: existing } = await client.query(
      'SELECT file_path, content_hash FROM bridge_project_files WHERE scope_hash = $1',
      [scopeHash]
    );
    const existingMap = new Map(existing.map(row => [row.file_path, row.content_hash]));
    const { updated, unchanged, stalePaths } = await applyFileUpdates(client, scopeHash, records, existingMap);

    const deleted = existing.map(r => r.file_path).filter(p => !currentSet.has(p));
    if (deleted.length) {
      await client.query('UPDATE bridge_project_files SET stale = true, updated_at = now() WHERE scope_hash = $1 AND file_path = ANY($2::text[])', [scopeHash, deleted]);
    }
    const invalidated = [...stalePaths, ...deleted];
    if (invalidated.length) {
      await client.query(
        'UPDATE bridge_project_memories SET stale = true, updated_at = now() WHERE scope_hash = $1 AND source_files && $2::text[]',
        [scopeHash, invalidated]
      );
    }
    return { indexed: records.length, updated, unchanged, invalidated: invalidated.length };
  });
}

export async function listIndexedFiles(scopeHash, { includeStale = false, limit = 100 } = {}) {
  if (!db) return [];
  const parsed = Number.parseInt(String(limit ?? '100'), 10);
  const safeLimit = Number.isFinite(parsed) ? Math.min(Math.max(1, parsed), 500) : 100;
  const { rows } = await db.query(`
    SELECT file_path, content_hash, language, symbols, imports, summary, stale, updated_at
    FROM bridge_project_files
    WHERE scope_hash = $1 AND ($2::boolean OR stale = false)
    ORDER BY file_path
    LIMIT $3`, [scopeHash, includeStale, safeLimit]);
  return rows;
}
