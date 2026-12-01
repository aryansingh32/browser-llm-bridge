import { db, migrate } from '../src/state-db.js';

try {
  await migrate();
  console.log('Bridge database migrations applied.');
} catch {
  console.error('Could not migrate the bridge database. Check BRIDGE_DATABASE_URL, server health, and database permissions.');
  process.exitCode = 1;
} finally {
  await db?.end();
}
