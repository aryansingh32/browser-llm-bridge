import fs from 'node:fs/promises';
import { Pool } from 'pg';
import { config } from './config.js';

export const db = config.BRIDGE_DATABASE_URL ? new Pool({
  connectionString: config.BRIDGE_DATABASE_URL,
  max: 8,
  connectionTimeoutMillis: 3000,
  statement_timeout: 10000
}) : null;

db?.on('error', () => console.error('Bridge database idle connection failed.'));

export async function transaction(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

let latestMigration;

async function migrationFiles() {
  const directory = new URL('../migrations/', import.meta.url);
  return (await fs.readdir(directory)).filter(name => /^\d+_.+\.sql$/.test(name)).sort();
}

export async function migrate(pool = db) {
  if (!pool) throw new Error('Set BRIDGE_DATABASE_URL before running migrations.');
  const directory = new URL('../migrations/', import.meta.url);
  const files = await migrationFiles();
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(829190)');
    await client.query('CREATE TABLE IF NOT EXISTS bridge_migrations (name text PRIMARY KEY)');
    for (const name of files) {
      const existing = await client.query('SELECT 1 FROM bridge_migrations WHERE name = $1', [name]);
      if (existing.rowCount) continue;
      await client.query(await fs.readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO bridge_migrations (name) VALUES ($1)', [name]);
    }
  });
}

export function dbPoolStats() {
  if (!db) return null;
  return { total: db.totalCount, idle: db.idleCount, waiting: db.waitingCount };
}

export async function stateHealth() {
  if (!db) return { enabled: false };
  try {
    if (!latestMigration) {
      const files = await migrationFiles();
      latestMigration = files[files.length - 1] ?? '001_state.sql';
    }
    const { rows: [row] } = await db.query(
      'SELECT EXISTS (SELECT 1 FROM bridge_migrations WHERE name = $1) AS ready',
      [latestMigration]
    );
    return { enabled: true, ready: row.ready, latest_migration: latestMigration, pool: dbPoolStats() };
  } catch {
    return { enabled: true, ready: false, pool: dbPoolStats() };
  }
}
