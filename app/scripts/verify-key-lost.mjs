// TASK-188 dev check: save an API key, kill Rozi by force within 2 s, start it again.
// Run: npx electron-vite build && node scripts/verify-key-lost.mjs
// Pass: the key opens after the restart, or the provider shows "Enter key again" and the key can be entered again.
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. No real key and no network call: the key is a fake text.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const PORT = 9369;
const userData = mkdtempSync(join(tmpdir(), 'rozi-keylost-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const FAKE_KEY = 'sk-fake-not-a-real-key-188';

async function start(dir = userData) {
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: dir, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  let browser;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  await page.locator('main h1').first().waitFor();
  const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
  return { child, browser, page, invoke };
}
const kill = (child) => {
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
};
const localStateHasKey = (dir = userData) => {
  const f = join(dir, 'Local State');
  return existsSync(f) && /os_crypt/.test(readFileSync(f, 'utf8'));
};

let a;
try {
  // 1. First start: save a key, then kill by force at once.
  a = await start();
  await a.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const before = localStateHasKey();
  const t0 = Date.now();
  const p = await a.invoke('ai:providers:save', { kind: 'openai', name: 'Test OpenAI', apiKey: FAKE_KEY, baseUrl: null, defaultModel: null });
  kill(a.child);
  const ms = Date.now() - t0;
  checks.killedWithin2s = ms < 2000;
  notes.push(`killed ${ms} ms after the save; Local State had the os_crypt key before the save: ${before}, after the kill: ${localStateHasKey()}`);
  await a.browser.close().catch(() => {});
  await sleep(1500);

  // 2. Second start: the key opens, or the provider says "Enter key again".
  a = await start();
  await sleep(2500); // the key check runs right after start
  const list = await a.invoke('ai:providers:list', undefined);
  const v = list.find((x) => x.id === p.id);
  // The start check (aiStore.checkKeys) opens every saved key. Not marked = the key opened.
  const opened = v.testOk === null && v.testError === null;
  const marked = v.testOk === false && /could not open the saved API key/.test(v.testError ?? '');
  checks.keyOpensOrOwnerIsTold = opened || marked;
  notes.push(opened ? 'the key opened after the restart' : marked ? 'the key was lost; the provider is marked "Enter key again"' : `neither: view=${JSON.stringify(v)}`);
  if (marked) {
    await a.page.evaluate(() => (location.hash = '#/providers'));
    await sleep(1500);
    checks.badgeShown = (await a.page.getByTestId('provider-key-lost').count()) > 0;
    // 3. The owner enters the key again: it works and survives a normal restart.
    await a.invoke('ai:providers:save', { id: p.id, kind: 'openai', name: 'Test OpenAI', apiKey: FAKE_KEY, baseUrl: null, defaultModel: null });
    const after = (await a.invoke('ai:providers:list', undefined)).find((x) => x.id === p.id);
    checks.newKeyClearsMark = after.testOk === null && after.testError === null;
  }
  await a.browser.close().catch(() => {});
  kill(a.child);
  await sleep(1500);

  // 4. A new install: Rozi makes the sealing key at start. After 12 s (the owner is still typing), a key
  //    saved and killed at once must open after the restart.
  const fresh = mkdtempSync(join(tmpdir(), 'rozi-keylost2-'));
  a = await start(fresh);
  await a.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  await sleep(12000);
  const q = await a.invoke('ai:providers:save', { kind: 'openai', name: 'Test OpenAI', apiKey: FAKE_KEY, baseUrl: null, defaultModel: null });
  kill(a.child);
  await a.browser.close().catch(() => {});
  await sleep(1500);
  a = await start(fresh);
  await sleep(2500);
  const w = (await a.invoke('ai:providers:list', undefined)).find((x) => x.id === q.id);
  checks.warmedKeySurvivesKill = w.testOk === null && w.testError === null;
  notes.push(`after warm-up: Local State has the key: ${localStateHasKey(fresh)}; provider ${JSON.stringify({ testOk: w.testOk, testError: w.testError })}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await a?.browser.close().catch(() => {});
  if (a) kill(a.child);
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
