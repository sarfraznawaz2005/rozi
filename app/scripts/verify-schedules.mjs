// Epic 4A dev check: scheduler (TASK-092), missed slots (TASK-093), keep awake (TASK-094), Schedules page (TASK-095).
// Run: npx electron-vite build && node scripts/verify-schedules.mjs
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. No AI and no network. Takes about 2 minutes:
// it waits for a real slot to come due while the window is hidden in the tray.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const PORT = 9372;
const userData = mkdtempSync(join(tmpdir(), 'rozi-sched-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
let page;
for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.setViewportSize({ width: 1300, height: 950 });
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const state = () => invoke('schedules:state', undefined);
const log = () => {
  const f = join(userData, 'logs', 'schedule.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};
async function openSchedules() {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/schedules'));
  await page.getByRole('heading', { name: 'Schedules' }).first().waitFor({ timeout: 10000 });
}
/** HH:MM in a time zone, `ahead` minutes from now. */
const hhmm = (zone, ahead) => new Date(Date.now() + ahead * 60_000).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false });

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const { timeZone } = await invoke('schedules:zone', undefined);
  await openSchedules();
  checks.sleepNoteShown = /A sleeping or switched-off PC runs nothing/.test(await page.getByTestId('schedules-sleep-note').textContent());

  // TASK-095: add through the page.
  const ahead = new Date().getSeconds() > 40 ? 2 : 1;
  const time = hhmm(timeZone, ahead);
  await page.getByTestId('schedule-new').click();
  await page.getByTestId('schedule-form').waitFor();
  await page.getByTestId('schedule-name').fill('Backup soon');
  await page.getByTestId('schedule-time').fill(time);
  await page.getByTestId('schedule-save').click();
  await page.getByTestId('schedule-row').first().waitFor();
  let st = await state();
  const sched = st.schedules[0];
  checks.addedFromPage = st.schedules.length === 1 && sched.time === time && sched.days.length === 7 && sched.timeZone === timeZone && !!sched.nextRunAt;
  notes.push(`added "${sched.name}" at ${time} ${timeZone}; next ${sched.nextRunAt}`);

  // Duplicate slot refused (same job, time, day).
  await page.getByTestId('schedule-new').click();
  await page.getByTestId('schedule-name').fill('Same time');
  await page.getByTestId('schedule-time').fill(time);
  await page.getByTestId('schedule-save').click();
  await page.getByTestId('schedule-error').waitFor();
  checks.duplicateRefused = /Two slots at the same time are not allowed/.test(await page.getByTestId('schedule-error').textContent());
  await page.keyboard.press('Escape');

  // TASK-092: hide the window to the tray, then wait for the slot. It only asks.
  await invoke('test:window:show', { show: false });
  await sleep(1500);
  const vis = await invoke('test:window:show', {});
  const hidden = vis.visible ? 'visible' : 'hidden';
  const due = Date.parse(sched.nextRunAt);
  let asking = [];
  for (let i = 0; i < 80 && !asking.length; i++) {
    await sleep(2000);
    asking = (await state()).asking;
  }
  const firedAt = Date.now();
  const stillHidden = !(await invoke('test:window:show', {})).visible;
  checks.firesFromTray = hidden === 'hidden' && stillHidden && asking.length === 1 && !asking[0].missed && firedAt - due < 45_000;
  notes.push(`window ${hidden}; slot asked ${Math.round((firedAt - due) / 1000)} s after its time`);
  checks.onlyAsks = (await state()).recent.every((x) => x.state === 'asking') && !readdirSync(join(userData, 'data', 'backups')).some((f) => f.includes('scheduled'));

  // The owner says yes: it runs once, with the PC kept awake during the run.
  const slotId = asking[0].id;
  await invoke('schedules:slot:run', { id: slotId });
  const twice = await invoke('schedules:slot:run', { id: slotId }).then(() => 'ran', (e) => String(e.message));
  for (let i = 0; i < 20; i++) {
    st = await state();
    if (st.recent[0]?.state !== 'running') break;
    await sleep(300);
  }
  const done = st.recent.find((x) => x.id === slotId);
  const backups = readdirSync(join(userData, 'data', 'backups')).filter((f) => f.includes('scheduled'));
  checks.runsOnceAfterYes = done?.state === 'done' && /already running|is done/.test(twice) && backups.length === 1;
  const l = log();
  checks.keepAwakeDuringRun = /keep awake: on/.test(l) && /keep awake: off/.test(l) && l.indexOf('keep awake: on') < l.indexOf('run done') && l.indexOf('run done') < l.lastIndexOf('keep awake: off');
  checks.awakeOffAfterRun = (await invoke('test:schedule:awake', undefined)).active === false;
  notes.push(`run result: ${done?.result}`);

  // Show the window again, as a tray click does.
  await invoke('test:window:show', { show: true });

  // TASK-093: a missed slot follows its setting. Ask: one question. Skip: recorded, no run.
  const ask = await invoke('schedules:save', { name: 'Missed ask', job: 'backup', time: '03:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'ask' });
  const skip = await invoke('schedules:save', { name: 'Missed skip', job: 'backup', time: '03:10', days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'skip' });
  await invoke('test:schedule:backdate', { id: ask.id, minutes: 30 });
  await invoke('test:schedule:backdate', { id: skip.id, minutes: 30 });
  await invoke('test:schedule:resume', undefined); // simulated wake from sleep
  await sleep(500);
  st = await state();
  const a = st.recent.find((x) => x.scheduleId === ask.id);
  const k = st.recent.find((x) => x.scheduleId === skip.id);
  checks.missedAsk = a?.state === 'asking' && a.missed && /found at resume\)\. Run it now\?/.test(a.reason);
  checks.missedSkip = k?.state === 'skipped' && k.missed && /skips missed slots/.test(k.reason);
  checks.missedNeverRanAlone = readdirSync(join(userData, 'data', 'backups')).filter((f) => f.includes('scheduled')).length === 1;
  // Skip the asking one from the page.
  await openSchedules();
  await page.locator(`[data-testid="slot-ask"][data-slot="${a.id}"]`).getByTestId('slot-skip').click();
  await sleep(800);
  checks.skipFromPage = (await state()).recent.find((x) => x.id === a.id)?.state === 'skipped';

  // TASK-095: change and pause from the page.
  const row = page.locator(`[data-testid="schedule-row"][data-schedule="${sched.id}"]`);
  await row.getByTestId('schedule-edit').click();
  await page.getByTestId('schedule-time').fill('07:15');
  await page.getByTestId('schedule-day-0').click(); // Sunday off
  await page.getByTestId('schedule-save').click();
  await sleep(800);
  let s1 = (await state()).schedules.find((x) => x.id === sched.id);
  checks.changedFromPage = s1.time === '07:15' && s1.days.join() === '1,2,3,4,5,6' && /Mon to Sat at 07:15/.test(await row.getByTestId('schedule-detail').textContent());
  await row.getByRole('switch').click();
  await sleep(800);
  s1 = (await state()).schedules.find((x) => x.id === sched.id);
  checks.pausedFromPage = s1.paused && s1.nextRunAt === null && (await row.getByTestId('schedule-paused').count()) === 1;
  await row.getByRole('switch').click();
  await sleep(800);
  s1 = (await state()).schedules.find((x) => x.id === sched.id);
  checks.resumedNotMissed = !s1.paused && Date.parse(s1.nextRunAt) > Date.now();

  // Every job is built since Epic 7B, so the "not built yet" skip is covered only by tests/schedules.test.ts
  // (a saved job this version does not know).

  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser.close().catch(() => {});
  child.kill();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
