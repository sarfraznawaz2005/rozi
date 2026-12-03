// TASK-097 release check: a REAL Windows notification in the INSTALLED Rozi, clicked by the owner.
// Run after installing dist\Rozi Setup <version>.exe: node scripts/verify-installed-notify.mjs
// WARNING: the installed app uses the owner's real data folder (%APPDATA%\Rozi). Ask the owner first.
// It adds a "TEST backup" schedule 1-2 minutes ahead and closes the window to the tray. When its slot asks,
// a notification shows; the OWNER clicks it. The check then looks for the opened item, answers No (no backup
// is made), deletes the test schedule and quits Rozi.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 9375;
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
let itemId = null;

try {
  checks.isInstalledRelease = (await invoke('app:info', undefined)).isPackaged === true;
  const prefs = (await invoke('settings:get', undefined)).notifications;
  checks.permissionTypeOn = prefs.permission === true;
  const { timeZone } = await invoke('schedules:zone', undefined);
  const ahead = new Date().getSeconds() > 40 ? 2 : 1;
  const time = new Date(Date.now() + ahead * 60_000).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  const before = scheduledBackups().length;
  const s = await invoke('schedules:save', { name: 'TEST backup', job: 'backup', time, days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'skip' });
  schedId = s.id;
  notes.push(`schedule at ${time} ${timeZone}`);
  await page.evaluate(() => (location.hash = '#/'));

  const appBefore = logOf('app').length;
  execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid}).CloseMainWindow() | Out-Null`]);
  await sleep(2000);
  checks.closedToTray = /window closed to tray/.test(logOf('app').slice(appBefore));
  const notifyBefore = logOf('notify').length;

  // The slot asks; the notification shows.
  let item;
  for (let i = 0; i < 90 && !item; i++) {
    await sleep(2000);
    item = (await invoke('approvals:state', undefined)).waiting.find((x) => x.source === 'schedule' && x.title.includes('TEST backup'));
  }
  itemId = item?.id ?? null;
  await sleep(3000);
  const shown = logOf('notify').slice(notifyBefore);
  checks.realToastShown = !!item && /notification shown \(permission\): Run "TEST backup" now\?/.test(shown);
  console.log('>>> The notification "Run "TEST backup" now?" is on the screen. Please click it once. Waiting up to 4 minutes...');

  // The owner clicks it.
  let clicked = '';
  for (let i = 0; i < 240 && !clicked; i++) {
    await sleep(1000);
    const m = logOf('notify').slice(notifyBefore).match(/notification clicked \(permission\): opens (\S+) (\S+)/);
    if (m) clicked = `${m[1]} ${m[2]}`;
  }
  checks.ownerClicked = clicked === `/approvals ${itemId}`;
  await sleep(1500);
  const opened = await page.evaluate((id) => ({ hash: location.hash, ring: !!document.querySelector(`[data-testid="approval-item"][data-item="${CSS.escape(id)}"].ring-2`), visible: document.visibilityState }), itemId ?? '');
  checks.clickOpenedExactItem = opened.hash.startsWith('#/approvals') && opened.ring;
  notes.push(`after the click: ${JSON.stringify(opened)}`);
  const tray = logOf('app');
  void tray;

  // No: nothing runs.
  if (itemId) await invoke('approvals:decide', { id: itemId, action: 'no' });
  await sleep(1000);
  checks.noMeansNoBackup = scheduledBackups().length === before;
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  if (schedId) {
    await invoke('schedules:remove', { id: schedId }).catch((e) => notes.push(`test schedule not removed: ${e.message}`));
    checks.testScheduleRemoved = !(await invoke('schedules:state', undefined).catch(() => ({ schedules: [{ id: schedId }] }))).schedules.some((x) => x.id === schedId);
  }
  await browser.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
