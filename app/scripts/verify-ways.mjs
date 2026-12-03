// Epic 5A (TASK-105 to 107, 110): the earning ways catalog in the real app.
// Run: npx electron-vite build && node scripts/verify-ways.mjs
// Fresh temp data folder, ROZI_TEST_HOOKS=1, ROZI_TEST_TOASTS=fake. No AI, no network.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9378;
const userData = mkdtempSync(join(tmpdir(), 'rozi-ways-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
let child;
let browser;

async function launch() {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  browser = undefined;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.locator('main h1, h1').first().waitFor();
  return page;
}
async function close() {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
}

let page = await launch();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const fails = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i).then(() => null, (e) => String(e?.message ?? e)), [ch, input]);
const list = async () => (await invoke('ways:list', undefined)).ways;
const byId = (ws, id) => ws.find((v) => v.way.id === id);

try {
  // Before setup: no country, so no way shows.
  const before = await list();
  checks.seededAtStart = before.length >= 100 && before.every((v) => !v.gate.shows);
  notes.push(`${before.length} ways in the catalog at first start; before setup ${before.filter((v) => v.gate.shows).length} show`);

  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  let ws = await list();
  const shown = ws.filter((v) => v.gate.shows).map((v) => v.way.id);
  checks.payoneerOffHidesFiverrEtsy = !shown.includes('fiverr') && !shown.includes('etsy') && ['upwork', 'freelancer', 'gumroad', 'local-cv', 'workchest'].every((id) => shown.includes(id)) && /Payoneer/.test(byId(ws, 'fiverr').gate.reason);
  notes.push(`PK, Payoneer off: ${shown.length} show. Fiverr: "${byId(ws, 'fiverr').gate.reason}"`);
  checks.logosHiddenWithImagesOff = !shown.includes('local-logos');

  // Only verified or reported ways turn on; main refuses the rest.
  const up = await invoke('ways:enable', { id: 'upwork', on: true });
  const e1 = await fails('ways:enable', { id: 'workchest', on: true });
  const e2 = await fails('ways:enable', { id: 'fiverr', on: true });
  const e3 = await fails('ways:enable', { id: 'textbroker', on: true });
  checks.onlyReportedCanEnable = up.gate.active && !!e1 && !!e2 && !!e3;
  notes.push(`enable refused: workchest "${e1}" | fiverr "${e2}" | textbroker "${e3}"`);

  // Quick gate result comes with each way.
  checks.quickGateShown = byId(ws, 'amazon-kdp').quick.failed.includes(2) && byId(ws, 'gumroad').quick.failed.includes(3) && byId(ws, 'local-cv').quick.rules.length === 9;

  // test-needed makes a Needs You task; Done makes the way reported.
  await invoke('ways:test:request', { id: 'workchest' });
  const item = await (async () => {
    for (let i = 0; i < 20; i++) {
      const it = (await invoke('approvals:state', undefined)).waiting.find((x) => x.source === 'way-test');
      if (it) return it;
      await sleep(250);
    }
  })();
  const note = (await invoke('test:notify:sent', {})).find((x) => x.type === 'humanAction' && x.title.includes('WorkChest'));
  // The owner answers on the Needs You page, as a person would.
  await page.evaluate(() => (location.hash = '#/needs-you'));
  const card = page.locator(`[data-testid="needs-you-item"][data-item="${item.id}"]`);
  await card.waitFor({ timeout: 10000 });
  const cardText = await card.innerText();
  checks.cardRenders = cardText.includes('Find out if WorkChest really pays you in PK.') && cardText.includes('Way test') && /Open an account with your real name/.test(cardText);
  await card.getByTestId('needs-you-note').fill('First payout reached the bank.');
  await card.getByTestId('needs-you-done-continue').click();
  await card.waitFor({ state: 'detached', timeout: 10000 });
  ws = await list();
  const wc = byId(ws, 'workchest');
  const answered = (await invoke('approvals:state', undefined)).answered.find((a) => a.item.id === item.id);
  checks.testTaskFlow = item.kind === 'needs_you' && !!note && wc.gate.status === 'reported' && wc.gate.canEnable && answered?.outcome === 'done';
  notes.push(`test task: "${item.title}", notification ${!!note}, after Done: ${wc.gate.status}, answered ${answered?.outcome}`);

  // Payoneer on shows Fiverr and Etsy.
  await invoke('settings:save', { payout: { localBank: true, mobileWallet: true, payoneer: true } });
  ws = await list();
  checks.payoneerOnShows = byId(ws, 'fiverr').gate.shows && byId(ws, 'etsy').gate.shows;

  // Restart: the owner's switch and the test answer survive; the seed adds nothing twice.
  await close();
  page = await launch();
  ws = await list();
  checks.survivesRestart = ws.length === before.length && byId(ws, 'upwork').way.enabled && byId(ws, 'workchest').gate.status === 'reported';
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 5).join(' / ')}`);
  await close();
}

const failedChecks = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failedChecks.length}/${Object.keys(checks).length} ok`);
process.exit(failedChecks.length ? 1 : 0);
