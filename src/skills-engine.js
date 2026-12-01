import { config } from './config.js';
import { fingerprint } from './context-engine.js';
import { db } from './state-db.js';

const BUILTIN_SKILLS = [
  {
    id: 'coding',
    name: 'Software Development',
    version: '1.1.0',
    description: 'Clean modular code, SOLID boundaries, and minimal diffs.',
    triggers: ['implement', 'feature', 'refactor', 'class', 'module', 'function', 'clean code', 'solid'],
    guidance: 'Prefer focused modular changes that preserve existing entry points, avoid duplication, and follow repository conventions.'
  },
  {
    id: 'backend',
    name: 'Backend Engineering',
    version: '1.0.0',
    description: 'REST APIs, concurrency, caching, transactions, and resilience.',
    triggers: ['api', 'endpoint', 'route', 'express', 'server', 'http', 'cache', 'queue', 'concurrency', 'middleware', 'webhook'],
    guidance: 'Enforce input validation, bounded queues, idempotency, short transactions, and explicit error status mapping.'
  },
  {
    id: 'frontend',
    name: 'Frontend Engineering',
    version: '1.0.0',
    description: 'UI components, accessibility, keyboard navigation, and responsive layout.',
    triggers: ['ui', 'css', 'html', 'react', 'component', 'dom', 'aria', 'accessibility', 'responsive', 'dashboard', 'frontend'],
    guidance: 'Preserve semantic HTML, keyboard focus order, accessible labels, responsive layout, and clean state updates.'
  },
  {
    id: 'database',
    name: 'Database Engineering',
    version: '1.1.0',
    description: 'SQL schema design, indexes, migrations, and query performance.',
    triggers: ['sql', 'postgres', 'postgresql', 'migration', 'index', 'query', 'schema', 'transaction', 'foreign key', 'deadlock'],
    guidance: 'Use parameterized queries, appropriate indexes, short non-blocking transactions, and strict relational constraints.'
  },
  {
    id: 'debugging',
    name: 'Advanced Debugging',
    version: '1.1.0',
    description: 'Root cause analysis from stack traces and failing tests.',
    triggers: ['bug', 'error', 'fail', 'failing', 'exception', 'traceback', 'crash', 'broken', 'fix', 'debug', 'typeerror', 'enoent'],
    guidance: 'Separate verified observations from hypotheses, locate the minimal root cause from logs/tests, and verify the fix.'
  },
  {
    id: 'defensive-security',
    name: 'Defensive Cybersecurity',
    version: '1.1.0',
    description: 'Defensive audits, auth boundaries, injection prevention, and secret hygiene.',
    triggers: ['security', 'auth', 'token', 'secret', 'redaction', 'xss', 'csrf', 'injection', 'ssrf', 'sanitize', 'permission', 'vulnerability'],
    guidance: 'Validate all trust boundaries, prevent injection/traversal, redact credentials, and apply least-privilege defaults.'
  },
  {
    id: 'research',
    name: 'Deep Research',
    version: '1.0.0',
    description: 'Evidence-based repository and specification investigation.',
    triggers: ['research', 'audit', 'analyze', 'investigate', 'compare', 'architecture', 'evaluate', 'evidence'],
    guidance: 'Verify claims against primary files or tool outputs and explicitly separate observed facts from inferences.'
  },
  {
    id: 'architecture',
    name: 'System Design',
    version: '1.1.0',
    description: 'Component boundaries, data flow, scalability, and failure isolation.',
    triggers: ['design', 'architecture', 'scalable', 'isolation', 'boundary', 'protocol', 'pipeline', 'distributed'],
    guidance: 'Define explicit ownership, failure boundaries, bounded resources, and clean interfaces before changing code.'
  },
  {
    id: 'testing',
    name: 'Testing & Verification',
    version: '1.1.0',
    description: 'Unit, integration, regression tests, and TDD loops.',
    triggers: ['test', 'tests', 'spec', 'assert', 'regression', 'coverage', 'mock', 'tdd', 'verify'],
    guidance: 'Test behavior through real entry points, include cases that reproduce the defect, and avoid relaxed assertions.'
  },
  {
    id: 'performance',
    name: 'Performance Optimization',
    version: '1.1.0',
    description: 'Latency profiling, query round-trips, memory budgets, and caching.',
    triggers: ['performance', 'latency', 'p95', 'p50', 'slow', 'bottleneck', 'benchmark', 'memory', 'ram', 'cpu', 'optimize'],
    guidance: 'Measure before and after on equivalent workloads, eliminating redundant I/O, allocations, and repeated work.'
  },
  {
    id: 'devops',
    name: 'DevOps & Containers',
    version: '1.0.0',
    description: 'Docker Compose, CI/CD, healthchecks, and environment management.',
    triggers: ['docker', 'compose', 'container', 'ci', 'deploy', 'env', 'healthcheck', 'port', 'linux'],
    guidance: 'Keep local services bound safely, use explicit healthchecks, and document reproducible startup commands.'
  },
  {
    id: 'ai-engineering',
    name: 'AI & Context Engineering',
    version: '1.0.0',
    description: 'Prompt efficiency, tool schemas, RAG retrieval, and agent loops.',
    triggers: ['prompt', 'context', 'token', 'compaction', 'tool_call', 'envelope', 'rag', 'memory', 'agent', 'llm'],
    guidance: 'Minimize redundant prompt tokens, validate structured outputs strictly, and preserve critical task state across turns.'
  },
  {
    id: 'dsa',
    name: 'Algorithms & Data Structures',
    version: '1.0.0',
    description: 'Complexity analysis, graph/tree traversal, and edge-case correctness.',
    triggers: ['algorithm', 'complexity', 'graph', 'tree', 'dp', 'dynamic programming', 'sort', 'search', 'o(n)', 'leetcode'],
    guidance: 'State time/space complexity, handle empty/degenerate edge cases, and prefer deterministic optimal algorithms.'
  },
  {
    id: 'documentation',
    name: 'Technical Documentation',
    version: '1.0.0',
    description: 'Accurate README, OpenAPI, and operational docs.',
    triggers: ['readme', 'docs', 'openapi', 'document', 'changelog', 'guide'],
    guidance: 'Verify every documented command, flag, and endpoint against actual implementation files.'
  }
];

const BUILTIN_MAP = new Map(BUILTIN_SKILLS.map(skill => [skill.id, skill]));

async function loadEnabledSkills(scopeHash = '') {
  const merged = new Map(BUILTIN_SKILLS.map(s => [s.id, { ...s, custom: false, enabled: true }]));
  if (!db) return merged;
  try {
    const { rows } = await db.query(
      'SELECT id, name, version, description, guidance, triggers, custom, enabled, usage_count, success_count FROM bridge_skills WHERE scope_hash = $1',
      [scopeHash ?? '']
    );
    for (const row of rows) {
      if (!row.enabled) {
        merged.delete(row.id);
        continue;
      }
      merged.set(row.id, row);
    }
  } catch {
    // Table may not exist before migrations run; fall back cleanly to built-ins.
  }
  return merged;
}

function scoreSkill(skill, lowerText) {
  let score = 0;
  for (const term of Array.isArray(skill.triggers) ? skill.triggers : []) {
    if (lowerText.includes(String(term).toLowerCase())) score += 1;
  }
  return score;
}

function toSkillEntry(skill) {
  return { id: skill.id, version: skill.version ?? fingerprint(skill.guidance).slice(0, 12), guidance: skill.guidance };
}

function scoreCandidates(skillMap, lowerText, alreadySelected) {
  const scored = [];
  for (const skill of skillMap.values()) {
    if (alreadySelected.has(skill.id)) continue;
    const score = scoreSkill(skill, lowerText);
    if (score > 0) scored.push({ skill, score });
  }
  return scored.sort((a, b) => b.score - a.score);
}

function pickAutoSkills({ skillMap, text, alreadySelected, maxAuto, maxChars }) {
  if (!config.BRIDGE_AUTO_SKILLS || !text) return [];
  const scored = scoreCandidates(skillMap, text.toLowerCase(), alreadySelected);
  const picked = [];
  let chars = 0;
  for (const { skill } of scored) {
    if (picked.length >= maxAuto) break;
    if (chars + skill.guidance.length > maxChars) continue;
    chars += skill.guidance.length;
    picked.push(toSkillEntry(skill));
  }
  return picked;
}

function collectExplicitSkills(skillMap, explicitIds) {
  const explicitSet = new Set();
  const selected = [];
  const list = Array.isArray(explicitIds) ? explicitIds.slice(0, 12) : [];
  for (const rawId of list) {
    if (typeof rawId !== 'string' || explicitSet.has(rawId)) continue;
    const skill = skillMap.get(rawId);
    if (!skill) continue;
    explicitSet.add(rawId);
    selected.push(toSkillEntry(skill));
  }
  return { explicitSet, selected };
}

export async function selectSkills({ scopeHash = '', explicitIds = [], queryText = '', maxAuto = 2, maxChars = 750 } = {}) {
  const skillMap = await loadEnabledSkills(scopeHash);
  const { explicitSet, selected } = collectExplicitSkills(skillMap, explicitIds);
  const usedChars = selected.reduce((sum, s) => sum + s.guidance.length, 0);
  const remainingChars = Math.max(0, maxChars - usedChars);
  const autoPicked = pickAutoSkills({ skillMap, text: queryText, alreadySelected: explicitSet, maxAuto, maxChars: remainingChars });
  return [...selected, ...autoPicked];
}

export async function listAllSkills(scopeHash = '') {
  const map = await loadEnabledSkills(scopeHash);
  return [...map.values()];
}

function normalizeSkillPayload(id, payload) {
  return {
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : id,
    description: typeof payload.description === 'string' ? payload.description : '',
    version: typeof payload.version === 'string' && payload.version.trim() ? payload.version.trim() : '1.0.0',
    triggers: Array.isArray(payload.triggers) ? payload.triggers.filter(t => typeof t === 'string') : [],
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : true
  };
}

export async function upsertCustomSkill(scopeHash, id, payload) {
  const { name, description, version, triggers, enabled } = normalizeSkillPayload(id, payload);
  await db.query(`
    INSERT INTO bridge_skills (scope_hash, id, name, description, version, guidance, triggers, custom, enabled, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, now())
    ON CONFLICT (scope_hash, id) DO UPDATE SET
      name = EXCLUDED.name, description = EXCLUDED.description, version = EXCLUDED.version,
      guidance = EXCLUDED.guidance, triggers = EXCLUDED.triggers, enabled = EXCLUDED.enabled,
      custom = true, updated_at = now()`,
  [scopeHash ?? '', id, name, description, version, payload.guidance, JSON.stringify(triggers), enabled]);
}

async function recordSingleSkillOutcome(scope, id, delta) {
  const skill = BUILTIN_MAP.get(id);
  if (!skill) {
    await db.query(
      'UPDATE bridge_skills SET usage_count = usage_count + 1, success_count = success_count + $3, updated_at = now() WHERE scope_hash = $1 AND id = $2',
      [scope, id, delta]
    ).catch(() => {});
    return;
  }
  await db.query(`
    INSERT INTO bridge_skills (scope_hash, id, name, description, version, guidance, triggers, custom, enabled, usage_count, success_count)
    VALUES ($1, $2, $3, $4, $5, $6, $7, false, true, 1, $8)
    ON CONFLICT (scope_hash, id) DO UPDATE SET
      usage_count = bridge_skills.usage_count + 1,
      success_count = bridge_skills.success_count + $8,
      updated_at = now()`,
  [scope, skill.id, skill.name, skill.description, skill.version, skill.guidance, JSON.stringify(skill.triggers), delta]
  ).catch(() => {});
}

export async function recordSkillOutcome(scopeHash, skillIds, succeeded) {
  if (!db || !Array.isArray(skillIds) || !skillIds.length) return;
  const scope = scopeHash ?? '';
  const delta = succeeded ? 1 : 0;
  for (const id of skillIds) {
    await recordSingleSkillOutcome(scope, id, delta);
  }
}
