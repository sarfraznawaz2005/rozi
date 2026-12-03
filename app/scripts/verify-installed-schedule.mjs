// TASK-092 release check: a schedule fires from the tray in the INSTALLED Rozi.
// Run after installing dist\Rozi Setup <version>.exe: node scripts/verify-installed-schedule.mjs
// WARNING: the installed app uses the owner's real data folder (%APPDATA%\Rozi). Ask the owner first.
// It adds a "TEST backup" schedule 1-2 minutes ahead, closes the window to the tray with a real WM_CLOSE
// (the same as the close button), waits for the slot to ask, says yes once (one backup file), then
// deletes the test schedule and quits Rozi.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 9373;
const exe = join(process.env.LOCALAPPDATA, 'Programs', 'rozi', 'Rozi.exe');
const data = join(process.env.APPDATA, 'Rozi');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const logOf = (area) => {
  const f = join(data, 'logs', `${area}.log`);
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};
const scheduledBackups = () => readdirSync(join(data, 'data', 'backups')).filter((f) => f.includes('-scheduled'));

const child = spawn(exe, [`--remote-debugging-port=${PORT}`], { stdio: 'ignore' });
let browser;
for (let i = 0; i < 60 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
if (!browser) {
  console.log('FAIL could not reach the installed app on the debug port');
  process.exit(1);
}
let page;
for (let i = 0; i < 40 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
await page.locator('main h1').first().waitFor({ timeout: 30000 });
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
let schedId = null;

try {
  const info = await invoke('app:info', undefined);
  checks.isInstalledRelease = info.isPackaged === true;
  const { timeZone } = await invoke('schedules:zone', undefined);
  const ahead = new Date().getSeconds() > 40 ? 2 : 1;
  const time = new Date(Date.now() + ahead * 60_000).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  const before = scheduledBackups().length;
  const s = await invoke('schedules:save', { name: 'TEST backup', job: 'backup', time, days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'skip' });
  schedId = s.id;
  notes.push(`schedule at ${time} ${timeZone}, next ${s.nextRunAt}`);

  // Close the window to the tray: WM_CLOSE to Rozi's main window, as the close button sends.
  const logBefore = logOf('app').length;
  execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid}).CloseMainWindow() | Out-Null`]);
  await sleep(2000);
  checks.closedToTray = /window closed to tray/.test(logOf('app').slice(logBefore)) && !!(await page.evaluate(() => true));

  // Wait for the slot. It only asks.
  let asking = [];
  for (let i = 0; i < 80 && !asking.length; i++) {
    await sleep(2000);
    asking = (await invoke('schedules:state', undefined)).asking.filter((x) => x.scheduleId === schedId);
  }
  const lag = Math.round((Date.now() - Date.parse(s.nextRunAt)) / 1000);
  checks.firesFromTray = asking.length === 1 && !asking[0].missed && lag < 45;
  checks.onlyAsks = scheduledBackups().length === before;
  notes.push(`slot asked about ${lag} s after its time, with the window in the tray`);

  // Yes, once: one backup, PC kept awake during the run.
  await invoke('schedules:slot:run', { id: asking[0].id });
  let slot;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    slot = (await invoke('schedules:state', undefined)).recent.find((x) => x.id === asking[0].id);
    if (slot?.state !== 'running') break;
  }
  const sl = logOf('schedule');
  checks.ranAfterYes = slot?.state === 'done' && scheduledBackups().length === before + 1;
  checks.keepAwakeOnOff = sl.lastIndexOf('keep awake: on') > -1 && sl.lastIndexOf('keep awake: off') > sl.lastIndexOf('keep awake: on');
  notes.push(`result: ${slot?.result}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  if (schedId) {
    await invoke('schedules:remove', { id: schedId }).catch((e) => notes.push(`test schedule not removed: ${e.message}`));
    checks.testScheduleRemoved = !(await invoke('schedules:state', undefined).catch(() => ({ schedules: [{ id: schedId }] }))).schedules.some((x) => x.id === schedId);
  }
  await browser.close().catch(() => {});
  // Rozi hides on a normal close, so end it by force. Its database is in WAL mode and survives this.
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
