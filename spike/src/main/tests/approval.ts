// P03: a pending tool approval survives an app restart.
// p03a (process 1): run stops at an approval request; state is saved in SQLite; app exits.
// p03b (process 2): reads the saved state, applies owner Approve and Deny, and the run goes on.
import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInWorker } from './agent';
import type { TestResult } from './harness';

const dbFile = () => join(app.getPath('userData'), 'p03-test.db');

function open(): DatabaseSync {
  const db = new DatabaseSync(dbFile());
  db.exec(`CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY,
    approval_id TEXT NOT NULL UNIQUE,
    messages TEXT NOT NULL,
    secret TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    pid_created INTEGER NOT NULL
  ) STRICT;`);
  return db;
}

export async function approvalStart(): Promise<TestResult> {
  rmSync(dbFile(), { force: true });
  // Test-only random value. In Rozi this secret is sealed with safeStorage.
  const secret = randomBytes(32).toString('hex');
  const reply = await runInWorker({ kind: 'p03-start', secret });
  const r = reply.result ?? {};
  const approvalIds = (r['approvalIds'] as string[] | undefined) ?? [];
  const db = open();
  if (approvalIds[0]) {
    db.prepare('INSERT INTO approvals (approval_id, messages, secret, status, pid_created) VALUES (?, ?, ?, ?, ?)').run(
      approvalIds[0],
      JSON.stringify(r['messages']),
      secret,
      'pending',
      process.pid,
    );
  }
  db.close();
  const ok = reply.ok && r['toolRuns'] === 0 && approvalIds.length === 1;
  return { ok, details: { mainPid: process.pid, toolRuns: r['toolRuns'], finishReason: r['finishReason'], approvalIds, error: reply.error } };
}

export async function approvalResume(): Promise<TestResult> {
  const db = open();
  const row = db.prepare("SELECT approval_id, messages, secret, pid_created FROM approvals WHERE status = 'pending'").get() as
    | { approval_id: string; messages: string; secret: string; pid_created: number }
    | undefined;
  if (!row) {
    db.close();
    return { ok: false, details: { error: 'no pending approval found; run p03a first' } };
  }
  const base = { secret: row.secret, messages: JSON.parse(row.messages), approvalId: row.approval_id };

  // Owner clicks Deny on a copy: the tool must not run.
  const denied = await runInWorker({ kind: 'p03-resume', ...base, approved: false });
  // Owner clicks Approve: the tool runs and the agent finishes.
  const approved = await runInWorker({ kind: 'p03-resume', ...base, approved: true });
  db.prepare("UPDATE approvals SET status = 'approved' WHERE approval_id = ?").run(row.approval_id);
  db.close();

  const d = denied.result ?? {};
  const a = approved.result ?? {};
  const aResults = (a['toolResults'] as { output: { sum: number } }[] | undefined) ?? [];
  const ok =
    row.pid_created !== process.pid &&
    denied.ok &&
    d['toolRuns'] === 0 &&
    approved.ok &&
    a['toolRuns'] === 1 &&
    aResults[0]?.output.sum === 5 &&
    a['text'] === 'The sum is 5.';
  return {
    ok,
    details: {
      createdByPid: row.pid_created,
      resumedByPid: process.pid,
      denied: { toolRuns: d['toolRuns'], text: d['text'], error: denied.error },
      approved: { toolRuns: a['toolRuns'], text: a['text'], toolResults: aResults, error: approved.error },
    },
  };
}
