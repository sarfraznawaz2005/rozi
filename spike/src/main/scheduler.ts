// Schedules that run from the tray and detect slots missed during sleep.
// A missed slot never runs silently: policy 'ask' makes an owner question, 'skip' only logs it.
import { powerMonitor } from 'electron';
import { Cron } from 'croner';
import type { DatabaseSync } from 'node:sqlite';

export type MissedPolicy = 'ask' | 'skip';
export type ScheduleRow = { id: number; name: string; pattern: string; missed_policy: MissedPolicy; next_run_at: string | null };

const GRACE_MS = 60_000; // a slot later than this is "missed"
const HEARTBEAT_MS = 30_000; // wall-clock gap check, in case the resume event is lost

export function createScheduleTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      pattern TEXT NOT NULL,
      missed_policy TEXT NOT NULL CHECK (missed_policy IN ('ask', 'skip')),
      next_run_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schedule_events (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER NOT NULL REFERENCES schedules(id),
      kind TEXT NOT NULL CHECK (kind IN ('fired', 'missed-ask', 'missed-skip')),
      slot_at TEXT,
      at TEXT NOT NULL,
      reason TEXT
    ) STRICT;`);
}

export class Scheduler {
  private jobs = new Map<number, Cron>();
  private heartbeat: NodeJS.Timeout | null = null;
  private lastBeat = Date.now();
  private readonly onResume = () => this.checkMissed('resume');

  constructor(
    private readonly db: DatabaseSync,
    private readonly onFire: (s: ScheduleRow) => void,
  ) {}

  start(): void {
    this.checkMissed('startup');
    for (const s of this.rows()) this.arm(s);
    powerMonitor.on('resume', this.onResume);
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      if (now - this.lastBeat > HEARTBEAT_MS * 3) this.checkMissed('clock-gap');
      this.lastBeat = now;
    }, HEARTBEAT_MS);
  }

  stop(): void {
    for (const j of this.jobs.values()) j.stop();
    this.jobs.clear();
    powerMonitor.off('resume', this.onResume);
    if (this.heartbeat) clearInterval(this.heartbeat);
  }

  /** Finds slots whose time passed while the app could not run them. Logs them, then moves next_run_at forward. */
  checkMissed(reason: string): number {
    const now = Date.now();
    let missed = 0;
    for (const s of this.rows()) {
      if (!s.next_run_at || Date.parse(s.next_run_at) > now - GRACE_MS) continue;
      const kind = s.missed_policy === 'ask' ? 'missed-ask' : 'missed-skip';
      this.event(s.id, kind, s.next_run_at, reason);
      missed++;
      this.setNext(s, new Cron(s.pattern).nextRun());
    }
    return missed;
  }

  private arm(s: ScheduleRow): void {
    const job = new Cron(s.pattern, { protect: true, catch: true }, () => {
      // After sleep, the timer can fire late. A late slot is a missed slot: it must not run silently.
      const row = this.rows().find((r) => r.id === s.id);
      if (row?.next_run_at && Date.now() - Date.parse(row.next_run_at) > GRACE_MS) {
        this.checkMissed('late-fire');
        return;
      }
      this.event(s.id, 'fired', new Date().toISOString(), null);
      this.setNext(s, job.nextRun());
      this.onFire(s);
    });
    this.jobs.set(s.id, job);
    if (!s.next_run_at) this.setNext(s, job.nextRun());
  }

  private rows(): ScheduleRow[] {
    return this.db.prepare('SELECT id, name, pattern, missed_policy, next_run_at FROM schedules').all() as ScheduleRow[];
  }

  private setNext(s: ScheduleRow, next: Date | null): void {
    this.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next ? next.toISOString() : null, s.id);
  }

  private event(id: number, kind: string, slotAt: string | null, reason: string | null): void {
    this.db
      .prepare('INSERT INTO schedule_events (schedule_id, kind, slot_at, at, reason) VALUES (?, ?, ?, ?, ?)')
      .run(id, kind, slotAt, new Date().toISOString(), reason);
  }
}
