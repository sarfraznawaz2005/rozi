// TASK-165: first-run checks in the real app. Run: npx electron-vite build && node scripts/verify-pc-checks.mjs
// Fresh temp data folder (ROZI_USER_DATA) each run; port 9409. Nothing leaves the PC.
// Run 1: the owner walks the setup wizard; its last step "This PC" lists the browser, disk and data-folder checks.
// Run 2: Program Files and LOCALAPPDATA point to empty temp folders, so no Chrome or Edge is found: the check fails
// with the Chrome download page, and Settings shows the same rows.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const electron = createRequire(import.meta.url)('electron');
const PORT = 9409;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const temps = [];
const temp = (p) => {
  const d = mkdtempSync(join(tmpdir(), p));
  temps.push(d);
  return d;
};

async function launch(extraEnv) {
  const userData = temp('rozi-pcchecks-');
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake', ...extraEnv }, stdio: 'ignore' });
  let browser;
  let win;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  win.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await win.locator('h1').first().waitFor();
  const close = async () => {
    await browser?.close().catch(() => {});
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    await sleep(1500);
  };
  return { win, close };
}
const rows = (win) => win.getByTestId('pc-check').evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-id'), level: e.getAttribute('data-level'), text: e.innerText.replace(/\s+/g, ' ') })));

let app;
try {
  // ---------- Run 1: the wizard on this PC ----------
  app = await launch({});
  const { win } = app;
  await win.getByText('Set up Rozi').waitFor();
  const stepsText = await win.getByRole('list', { name: 'Steps' }).innerText();
  await win.getByRole('button', { name: /Use Pakistan/ }).click();
  for (let i = 0; i < 4; i++) await win.getByRole('button', { name: /Next/ }).click();
  await win.getByText('Check this PC').waitFor();
  await win.getByTestId('pc-check').nth(2).waitFor();
  const r1 = await rows(win);
  const providerText = await win.evaluate(() => document.body.innerText.includes('That page comes in the next build phase'));
  checks.wizardLastStepChecksThisPc =
    /This PC/.test(stepsText) && r1.map((r) => r.id).join(',') === 'browser,disk,data-folder' && r1.find((r) => r.id === 'browser').level === 'ok' && r1.find((r) => r.id === 'data-folder').level === 'ok' && r1.find((r) => r.id === 'disk').level !== 'fail' && !providerText;
  notes.push(`run 1: ${r1.map((r) => `${r.id}=${r.level} "${r.text}"`).join(' | ')}`);
  await win.getByRole('button', { name: /Finish/ }).click();
  await win.getByText('Set up Rozi').waitFor({ state: 'detached' });
  checks.finishWorks = (await win.evaluate(() => window.rozi.invoke('setup:get', undefined))).completedAt !== null;
  await app.close();
  app = null;

  // ---------- Run 2: no Chrome or Edge ----------
  const empty = temp('rozi-nobrowser-');
  app = await launch({ ProgramFiles: empty, 'ProgramFiles(x86)': empty, ProgramW6432: empty, LOCALAPPDATA: empty });
  const w2 = app.win;
  await w2.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
  await w2.reload();
  await w2.locator('main h1').first().waitFor();
  await w2.evaluate(() => (location.hash = '#/settings'));
  await w2.getByTestId('pc-check').nth(2).waitFor();
  const r2 = await rows(w2);
  const link = await w2.getByTestId('pc-check-link').getAttribute('href');
  await w2.getByTestId('pc-checks-again').click();
  await w2.getByTestId('pc-check').nth(2).waitFor();
  const r2b = await rows(w2);
  checks.noBrowserGuidance = r2.find((r) => r.id === 'browser').level === 'fail' && /No Chrome or Edge/.test(r2.find((r) => r.id === 'browser').text) && link === 'https://www.google.com/chrome/' && r2b.length === 3;
  notes.push(`run 2: ${r2.map((r) => `${r.id}=${r.level}`).join(' | ')} link ${link}`);
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await app?.close();
  for (const d of temps)
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
}
for (const n of notes) console.log(`     ${n}`);
const names = Object.keys(checks);
for (const k of names) console.log(`${checks[k] ? 'ok  ' : 'FAIL'} ${k}`);
const ok = names.filter((k) => checks[k]).length;
console.log(`\n${ok}/${names.length} ok`);
process.exit(ok === names.length ? 0 : 1);
