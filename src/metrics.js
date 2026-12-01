import { db, dbPoolStats } from './state-db.js';

const MAX_SAMPLES = 500;
const samples = [];
const counters = {
  requests: 0,
  completed: 0,
  replayed: 0,
  failed: 0,
  canceled: 0,
  compactions: 0,
  repairs: 0,
  tool_call_turns: 0
};

function updateCounters({ outcome, api, metrics, envelope }) {
  counters.requests += 1;
  if (Object.hasOwn(counters, outcome)) counters[outcome] += 1;
  if (api === 'compact' || metrics.compaction_triggered) counters.compactions += 1;
  if (metrics.repair_count) counters.repairs += metrics.repair_count;
  if (envelope?.kind === 'tool_calls') counters.tool_call_turns += 1;
}

function metricNum(metrics, key) {
  return metrics[key] ?? 0;
}

function buildLatencySample(metrics) {
  const total = metricNum(metrics, 'total_ms');
  const gateway = Math.max(0, total - metricNum(metrics, 'provider_ms') - metricNum(metrics, 'browser_queue_ms'));
  return {
    gateway_ms: gateway,
    total_ms: total,
    provider_ms: metricNum(metrics, 'provider_ms'),
    context_ms: metricNum(metrics, 'context_ms'),
    database_read_ms: metricNum(metrics, 'database_read_ms'),
    database_write_ms: metricNum(metrics, 'database_write_ms'),
    validation_ms: metricNum(metrics, 'validation_ms'),
    raw_characters: metrics.raw_characters ?? metricNum(metrics, 'characters'),
    opt_characters: metrics.optimized_characters ?? metricNum(metrics, 'characters'),
    optimized_characters: metricNum(metrics, 'characters'),
    saved_characters: metricNum(metrics, 'saved_characters')
  };
}

export function recordMetricsSample({ outcome, api, metrics = {}, envelope }) {
  updateCounters({ outcome, api, metrics, envelope });
  samples.push(buildLatencySample(metrics));
  if (samples.length > MAX_SAMPLES) samples.shift();
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function summarizeLatencies() {
  const keys = ['gateway_ms', 'total_ms', 'provider_ms', 'context_ms', 'database_read_ms', 'database_write_ms', 'validation_ms'];
  const summary = {};
  for (const key of keys) {
    const vals = samples.map(s => s[key]);
    summary[key] = { p50: percentile(vals, 0.5), p95: percentile(vals, 0.95) };
  }
  return summary;
}

function summarizeContextSavings() {
  const raw = samples.reduce((sum, s) => sum + s.raw_characters, 0);
  const opt = samples.reduce((sum, s) => sum + s.opt_characters, 0);
  const transmitted = samples.reduce((sum, s) => sum + s.optimized_characters, 0);
  const saved = samples.reduce((sum, s) => sum + s.saved_characters, 0);
  return {
    raw_characters: raw,
    optimized_context_characters: opt,
    transmitted_characters: transmitted,
    saved_characters: saved,
    saved_percent: raw > 0 ? Number(((saved / raw) * 100).toFixed(2)) : 0
  };
}

export function systemResourceSnapshot() {
  const mem = process.memoryUsage();
  const toMb = bytes => Number((bytes / (1024 * 1024)).toFixed(2));
  return {
    rss_mb: toMb(mem.rss),
    heap_used_mb: toMb(mem.heapUsed),
    heap_total_mb: toMb(mem.heapTotal),
    uptime_seconds: Math.round(process.uptime()),
    cpu_user_ms: Math.round(process.cpuUsage().user / 1000)
  };
}

async function databaseTelemetry(scopeHash) {
  if (!db) return { enabled: false };
  const [counts, memories, files, blobs] = await Promise.all([
    db.query('SELECT COUNT(*)::int AS sessions FROM bridge_sessions WHERE scope_hash = $1', [scopeHash]),
    db.query('SELECT COUNT(*) FILTER (WHERE stale = false)::int AS active, COUNT(*) FILTER (WHERE stale = true)::int AS stale FROM bridge_project_memories WHERE scope_hash = $1', [scopeHash]),
    db.query('SELECT COUNT(*) FILTER (WHERE stale = false)::int AS active, COUNT(*) FILTER (WHERE stale = true)::int AS stale FROM bridge_project_files WHERE scope_hash = $1', [scopeHash]),
    db.query('SELECT COUNT(*)::int AS count, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM bridge_blobs WHERE scope_hash = $1', [scopeHash])
  ]);
  return {
    enabled: true,
    pool: dbPoolStats(),
    sessions: counts.rows[0].sessions,
    memories: memories.rows[0],
    files: files.rows[0],
    blobs: { count: blobs.rows[0].count, bytes: Number(blobs.rows[0].bytes) }
  };
}

export async function buildTelemetryReport({ scopeHash, browserHealth }) {
  return {
    counters: { ...counters },
    latencies_ms: summarizeLatencies(),
    context_savings: summarizeContextSavings(),
    resources: systemResourceSnapshot(),
    database: await databaseTelemetry(scopeHash).catch(() => ({ enabled: true, error: 'query_failed' })),
    browser: browserHealth
  };
}
