import { app } from 'electron';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestResult } from './harness';

type Migration = { version: number; name: string; sql: string };

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'create_settings',
    sql: `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`,
  },
  {
    version: 2,
    name: 'create_activity_log',
    sql: `CREATE TABLE activity_log (
            id INTEGER PRIMARY KEY,
            at TEXT NOT NULL,
            agent TEXT NOT NULL,
            message TEXT NOT NULL
          ) STRICT;
          CREATE INDEX activity_log_at ON activity_log(at);`,
  },
];

/** Applies pending migrations in one transaction each. Uses PRAGMA user_version. */
export function migrate(db: DatabaseSync): number[] {
  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  const applied: number[] = [];
  for (const m of MIGRATIONS.filter((x) => x.version > current)) {
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
      applied.push(m.version);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return applied;
}

export async function sqliteTest(): Promise<TestResult> {
  const file = join(app.getPath('userData'), 'p01-test.db');
  // Only removes the test's own database file, so each run starts clean.
  rmSync(file, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });

  const db1 = new DatabaseSync(file);
  db1.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const firstRun = migrate(db1);
  db1.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('country', 'PK');
  db1.prepare('INSERT INTO activity_log (at, agent, message) VALUES (?, ?, ?)').run(new Date().toISOString(), 'spike', 'hello');
  db1.close();

  // Reopen: data must persist and migrations must not run again.
  const db2 = new DatabaseSync(file);
  const secondRun = migrate(db2);
  const country = (db2.prepare('SELECT value FROM settings WHERE key = ?').get('country') as { value: string } | undefined)?.value;
  const logCount = Number((db2.prepare('SELECT COUNT(*) AS n FROM activity_log').get() as { n: number }).n);
  const version = Number((db2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  const sqliteVersion = (db2.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;

  // A bad migration must roll back fully.
  let rollbackWorked = false;
  db2.exec('BEGIN');
  try {
    db2.exec('CREATE TABLE temp_bad (x INTEGER); INSERT INTO nope VALUES (1);');
    db2.exec('COMMIT');
  } catch {
    db2.exec('ROLLBACK');
    const t = db2.prepare("SELECT name FROM sqlite_master WHERE name = 'temp_bad'").get();
    rollbackWorked = t === undefined;
  }
  db2.close();

  const ok =
    firstRun.join(',') === '1,2' && secondRun.length === 0 && country === 'PK' && logCount === 1 && version === 2 && rollbackWorked;
  return { ok, details: { file, firstRun, secondRun, country, logCount, version, sqliteVersion, rollbackWorked } };
}
