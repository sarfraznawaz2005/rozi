// TASK-047: checks tray behaviour on the INSTALLED Rozi.
// Usage: node scripts/verify-tray.mjs            (automatic part)
//        node scripts/verify-tray.mjs --owner    (waits for the owner to use the tray menu)
// Uses a remote-debugging port to see whether the window exists and is visible.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const exe = join(process.env.LOCALAPPDATA, 'Programs', 'rozi', 'Rozi.exe');
if (!existsSync(exe)) throw new Error(`Rozi.exe not found: ${exe}`);
const PORT = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const running = () => ps("@(Get-Process Rozi -ErrorAction SilentlyContinue).Count") !== '0';
// Windows gives a process a MainWindowHandle only while it has a visible top-level window.
const visibleWindows = () => Number(ps("@(Get-Process Rozi -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count"));
const killAll = async () => {
  ps('Get-Process Rozi -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0');
  for (let i = 0; i < 20 && running(); i++) await sleep(250);
};
const targets = async () => {
  try {
    return (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.type === 'page');
  } catch {
    return null;
  }
};
const start = (args) => spawn(exe, [`--remote-debugging-port=${PORT}`, ...args], { detached: true, stdio: 'ignore' }).unref();
async function waitPort() {
  for (let i = 0; i < 40; i++) {
    if ((await targets()) !== null) return true;
    await sleep(500);
  }
  return false;
}

const checks = {};
const info = {};
const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

if (process.argv.includes('--owner')) {
  // Owner part: Rozi runs hidden. The owner opens it from the tray, closes the window, then quits from the tray.
  await killAll();
  const startedAt = new Date().toISOString();
  start(['--hidden']);
  await waitPort();
  console.log('Rozi is running in the tray. Do these steps now:');
  console.log('  1. Right-click the Rozi tray icon (green, near the clock; maybe under the ^ arrow). Click "Open Rozi".');
  console.log('  2. Close the Rozi window with the X.');
  console.log('  3. Right-click the tray icon again. Click "Quit Rozi".');
  const seen = { opened: false, hiddenAfterClose: false, quit: false };
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline && !seen.quit) {
    await sleep(700);
    if (!running()) {
      seen.quit = seen.opened;
      if (!seen.opened) break;
      continue;
    }
    const v = visibleWindows();
    if (v > 0) seen.opened = true;
    if (seen.opened && v === 0 && running()) seen.hiddenAfterClose = true;
  }
  // Rozi's own log, lines written since this run started, in order.
  const log = readFileSync(join(process.env.APPDATA, 'Rozi', 'logs', 'app.log'), 'utf8').split(/\r?\n/).filter((l) => l.slice(0, 24) >= startedAt);
  const order = ['tray: open', 'window closed to tray', 'tray: quit'].map((m) => log.findIndex((l) => l.includes(m)));
  seen.log = log.filter((l) => /tray|window closed/.test(l)).map((l) => l.slice(25));
  seen.logOrderOk = order.every((i) => i >= 0) && order[0] < order[1] && order[1] < order[2];
  const ok = seen.opened && seen.quit && seen.logOrderOk;
  const result = { at: new Date().toISOString(), part: 'owner', ok, seen };
  writeFileSync(new URL('./verify-tray-owner.json', import.meta.url), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  process.exit(ok ? 0 : 1);
}

// 1. A normal start shows the window and writes the login entry with --hidden.
await killAll();
start([]);
checks.normalStartUp = await waitPort();
await sleep(2500);
checks.normalStartVisible = visibleWindows() > 0;
const runValue = ps(`(Get-ItemProperty -Path '${RUN_KEY}' -Name Rozi -ErrorAction SilentlyContinue).Rozi`);
info.runValue = runValue.replace(process.env.LOCALAPPDATA, '%LOCALAPPDATA%');
checks.loginEntryHidden = runValue.toLowerCase().includes('rozi.exe') && runValue.includes('--hidden');

// 2. The window close button hides to the tray. The app keeps running.
ps("Get-Process Rozi | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }");
await sleep(2000);
checks.closeKeepsRunning = running();
checks.closeHidesWindow = visibleWindows() === 0 && (await targets())?.length === 1;

// 3. A second launch (Start menu) shows the window again and exits by itself.
const second = spawn(exe, [], { stdio: 'ignore' });
const secondExit = await Promise.race([new Promise((r) => second.on('exit', (c) => r(c))), sleep(8000).then(() => 'still running')]);
info.secondExit = secondExit;
await sleep(1500);
let shown = 0;
for (let i = 0; i < 10 && !shown; i++) (shown = visibleWindows()) || (await sleep(500));
checks.secondLaunchShows = secondExit !== 'still running' && shown > 0;

// 4. The exact login command (--hidden) starts Rozi with no window.
await killAll();
start(['--hidden']);
checks.hiddenStartUp = await waitPort();
await sleep(3000);
checks.hiddenStartNoWindow = running() && (await targets())?.length === 0 && visibleWindows() === 0;
await killAll();

const ok = Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), part: 'auto', ok, checks, info };
writeFileSync(new URL('./verify-tray.json', import.meta.url), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
