// P06: a schedule fires while the app lives only in the tray, and missed slots are detected.
// p06: automatic test with a simulated missed slot and a simulated resume event.
// p06sleep: real test. The owner puts the PC to sleep for 3+ minutes, then wakes it.
import { app, BrowserWindow, nativeImage, powerMonitor, Tray } from 'electron';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createScheduleTables, Scheduler } from '../scheduler';
import type { TestResult } from './harness';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function trayIcon(): Electron.NativeImage {
  const px = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < px.length; i += 4) px.set([0x57, 0x8b, 0x2e, 0xff], i); // BGRA green square
  return nativeImage.createFromBitmap(px, { width: 16, height: 16 });
}

function freshDb(name: string): DatabaseSync {
  const file = join(app.getPath('userData'), name);
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  createScheduleTables(db);
  return db;
}

const events = (db: DatabaseSync) =>
  db.prepare('SELECT schedule_id AS id, kind, reason FROM schedule_events ORDER BY id').all() as { id: number; kind: string; reason: string }[];

export async function scheduleTest(): Promise<TestResult> {
  const tray = new Tray(trayIcon());
  tray.setToolTip('Rozi Spike: schedule test');
  const db = freshDb('p06-test.db');
  const ins = db.prepare('INSERT INTO schedules (id, name, pattern, missed_policy, next_run_at) VALUES (?, ?, ?, ?, ?)');
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  ins.run(1, 'every 2 seconds', '*/2 * * * * *', 'ask', null);
  ins.run(2, 'daily 9:00, missed, ask', '0 0 9 * * *', 'ask', tenMinAgo);
  ins.run(3, 'daily 9:00, missed, skip', '0 0 9 * * *', 'skip', tenMinAgo);

  let fired = 0;
  const s = new Scheduler(db, () => fired++);
  s.start();
  await sleep(7_000);

  // Simulated wake: schedule 2 looks missed again, then the resume event arrives.
  db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = 2').run(new Date(Date.now() - 5 * 60_000).toISOString());
  powerMonitor.emit('resume');
  s.stop();

  const ev = events(db);
  const windows = BrowserWindow.getAllWindows().length;
  const startupMissed = ev.filter((e) => e.reason === 'startup').map((e) => `${e.id}:${e.kind}`);
  const resumeMissed = ev.filter((e) => e.reason === 'resume').map((e) => `${e.id}:${e.kind}`);
  const next2 = (db.prepare('SELECT next_run_at FROM schedules WHERE id = 2').get() as { next_run_at: string }).next_run_at;
  db.close();
  tray.destroy();

  const ok =
    windows === 0 &&
    fired >= 3 &&
    startupMissed.join(',') === '2:missed-ask,3:missed-skip' &&
    resumeMissed.join(',') === '2:missed-ask' &&
    Date.parse(next2) > Date.now();
  return { ok, details: { windows, trayCreated: true, fired, startupMissed, resumeMissed, nextRunOfMissedSchedule: next2 } };
}

/** Real sleep test: waits up to 20 minutes for a real resume and a detected missed slot. */
export async function scheduleSleepTest(): Promise<TestResult> {
  const tray = new Tray(trayIcon());
  tray.setToolTip('Rozi Spike: sleep test running. Sleep the PC for 3 minutes, then wake it.');
  const db = freshDb('p06sleep-test.db');
  db.prepare('INSERT INTO schedules (id, name, pattern, missed_policy, next_run_at) VALUES (1, ?, ?, ?, NULL)').run('every minute', '0 * * * * *', 'ask');
  let fired = 0;
  let resumed: string | null = null;
  let suspended: string | null = null;
  powerMonitor.on('suspend', () => (suspended = new Date().toISOString()));
  powerMonitor.on('resume', () => (resumed = new Date().toISOString()));
  const s = new Scheduler(db, () => fired++);
  s.start();
  const deadline = Date.now() + 20 * 60_000;
  let ev = events(db);
  while (Date.now() < deadline) {
    await sleep(5_000);
    ev = events(db);
    if (resumed && ev.some((e) => e.kind === 'missed-ask')) break;
  }
  s.stop();
  db.close();
  tray.destroy();
  const missed = ev.filter((e) => e.kind !== 'fired');
  const ok = resumed !== null && missed.length > 0;
  return { ok, details: { suspended, resumed, firedBeforeOrAfter: fired, missed } };
}
