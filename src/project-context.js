import { config } from './config.js';
import { db } from './state-db.js';
import { selectSkills } from './skills-engine.js';
import { retrieveRelevantMemory } from './memory-store.js';

async function verifiedMemory(sessionId, request) {
  const sources = request?.sources;
  if (!db || !sessionId || !sources || typeof sources !== 'object' || Array.isArray(sources)) return [];
  const keys = Object.keys(sources).slice(0, 32);
  if (!keys.length) return [];
  const { rows } = await db.query(
    "SELECT key, source_hash, content FROM bridge_artifacts WHERE session_id = $1 AND kind = 'memory' AND key = ANY($2::text[]) ORDER BY key",
    [sessionId, keys]
  );
  return rows.filter(row => row.source_hash === sources[row.key]);
}

function mergeMemories(verified, automatic) {
  if (!automatic.length) return verified;
  const seenKeys = new Set(verified.map(item => item.key));
  const extra = automatic.filter(item => !seenKeys.has(item.key));
  return [...verified, ...extra];
}

export async function projectContext(request, sessionId, { scopeHash = null, queryText = '' } = {}) {
  const [skills, verified, autoContext] = await Promise.all([
    selectSkills({ scopeHash: scopeHash ?? '', explicitIds: request?.skills, queryText }),
    verifiedMemory(sessionId, request),
    config.BRIDGE_AUTO_MEMORY && scopeHash
      ? retrieveRelevantMemory({ scopeHash, queryText })
      : Promise.resolve({ memories: [], files: [], staleSkipped: 0, recoveredBlobs: [] })
  ]);

  return {
    skills,
    memories: mergeMemories(verified, autoContext.memories),
    files: autoContext.files,
    recovered_blobs: autoContext.recoveredBlobs,
    stale_memories_skipped: autoContext.staleSkipped
  };
}
