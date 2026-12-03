// TASK-047 owner check on the quick dev build (no installer).
// Run: npx electron-vite build && node scripts/verify-tray-dev.mjs
// Starts Rozi hidden with a temp data folder, then reads Rozi's own log for the owner's tray steps.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const electron = createRequire(import.meta.url)('electron'); // path to electron.exe
const userData = mkdtempSync(join(tmpdir(), 'rozi-tray-'));
const logFile = join(userData, 'logs', 'app.log');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(electron, ['.', '--hidden'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData }, stdio: 'ignore' });
let exited = false;
child.on('exit', () => (exited = true));

console.log('Rozi (dev) is running in the tray, with no window. Do these steps now:');
console.log('  1. Right-click the Rozi tray icon. Click "Open Rozi".');
console.log('  2. Close the Rozi window with the X.');
console.log('  3. Right-click the tray icon again. Click "Quit Rozi".');

const steps = ['tray: open', 'window closed to tray', 'tray: quit'];
const lines = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split(/\r?\n/) : []);
const deadline = Date.now() + 300_000;
let startedHidden = null;
while (Date.now() < deadline && !exited) {
  await sleep(500);
  // Before the owner clicks Open, a hidden start has logged "started" but no window event.
  if (startedHidden === null && lines().some((l) => l.includes('started v'))) startedHidden = !lines().some((l) => l.includes('tray: open'));
}
if (!exited) child.kill();

const log = lines();
const at = steps.map((s) => log.findIndex((l) => l.includes(s)));
const ok = startedHidden === true && exited && at.every((i) => i >= 0) && at[0] < at[1] && at[1] < at[2];
const result = { at: new Date().toISOString(), part: 'owner-dev', ok, startedHidden, quitByTray: exited, events: log.filter((l) => /tray|window closed|started/.test(l)).map((l) => l.slice(25)) };
writeFileSync(new URL('./verify-tray-owner.json', import.meta.url), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
