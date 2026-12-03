// TASK-043 (Phase 1 end) check on the INSTALLED Rozi: it opens, stays in the tray, and finishes the setup wizard.
// Usage: node scripts/verify-phase1.mjs [--install]
//   --install  runs "dist/Rozi Setup <version>.exe /S" first (per-user, silent).
// Uses the owner's real Rozi profile (%APPDATA%\Rozi). It stops if setup is already complete there.
// Writes scripts/verify-phase1.json and scripts/shots/phase1-*.png.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const exe = join(process.env.LOCALAPPDATA, 'Programs', 'rozi', 'Rozi.exe');
const PORT = 9348;
const shots = new URL('./shots/', import.meta.url);
mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const running = () => ps('@(Get-Process Rozi -ErrorAction SilentlyContinue).Count') !== '0';
const visibleWindows = () => Number(ps('@(Get-Process Rozi -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count'));
const killAll = async () => {
  ps('Get-Process Rozi -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0');
  for (let i = 0; i < 20 && running(); i++) await sleep(250);
};
const checks = {};
const info = {};
const errors = [];

if (process.argv.includes('--install')) {
  const setup = join(import.meta.dirname, '..', 'dist', `Rozi Setup ${pkg.version}.exe`);
  await killAll();
  info.install = spawnSync(setup, ['/S'], { stdio: 'ignore' }).status;
  await sleep(3000);
  // The installer starts Rozi when it ends. Stop it, so this check starts it with a debug port.
  await killAll();
}
if (!existsSync(exe)) throw new Error(`Rozi.exe not found: ${exe}`);
info.exeVersion = ps(`(Get-Item '${exe}').VersionInfo.ProductVersion`);

async function launch() {
  spawn(exe, [`--remote-debugging-port=${PORT}`], { detached: true, stdio: 'ignore' }).unref();
  let browser;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser?.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.locator('main h1').first().waitFor();
  return { browser, page };
}
const h1 = (page) => page.locator('main h1').first().textContent();

// 1. Opens: a normal start shows a window with the setup wizard.
await killAll();
let { browser, page } = await launch();
const before = await page.evaluate(() => window.rozi.invoke('setup:get'));
if (before.completedAt) {
  await browser.close().catch(() => {});
  await killAll();
  throw new Error('Setup is already complete in this profile. The wizard check needs a profile without setup.');
}
await sleep(1000);
checks.opensWithWindow = visibleWindows() > 0;
checks.wizardShown = (await h1(page)) === 'Set up Rozi' && (await page.locator('aside').count()) === 0;
writeFileSync(new URL('phase1-1-wizard.png', shots), await page.screenshot());

// 2. Finishes the wizard: Pakistan, default payouts (bank and wallet on, Payoneer off), AI images off.
await page.getByRole('combobox', { name: 'Country' }).click();
await page.keyboard.type('Pakistan');
await sleep(250);
await page.keyboard.press('Enter');
await sleep(250);
// 4 steps to the last one, "This PC" (TASK-165 added it).
for (let i = 0; i < 4; i++) {
  await page.getByRole('button', { name: 'Next' }).click();
  await sleep(250);
}
await page.getByRole('button', { name: 'Finish' }).click();
await page.locator('aside').waitFor({ timeout: 5000 }).catch(() => {});
checks.wizardFinishes = (await h1(page)) === 'Dashboard';
writeFileSync(new URL('phase1-2-dashboard.png', shots), await page.screenshot());
await browser.close().catch(() => {});

// 3. Stays in the tray: the close button hides the window, and Rozi keeps running.
ps('Get-Process Rozi | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }');
await sleep(2000);
checks.closeKeepsRunning = running();
checks.closeHidesWindow = visibleWindows() === 0;

// 4. After a full restart, the wizard does not come back and the choices are saved.
await killAll();
({ browser, page } = await launch());
const saved = await page.evaluate(() => window.rozi.invoke('setup:get'));
checks.restartSkipsWizard = (await h1(page)) === 'Dashboard' && (await page.locator('aside').count()) === 1;
checks.choicesSaved = saved.country === 'PK' && saved.payout.localBank && saved.payout.mobileWallet && !saved.payout.payoneer && !saved.aiImages && !!saved.completedAt;
await browser.close().catch(() => {});
await killAll();

const ok = errors.length === 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, info, saved, errors };
writeFileSync(new URL('./verify-phase1.json', import.meta.url), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
