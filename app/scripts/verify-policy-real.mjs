// Epic 7A real check (owner approved, 2026-12-03): one Policy Checker run with a real model on one real site.
// Run: npx electron-vite build && node scripts/verify-policy-real.mjs [way-id]   (default: iwriter)
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// The owner types the Tavily key in the app (Settings, Web search). The agent reads real public pages.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9386;
const WAY = process.argv[2] ?? 'iwriter';
const userData = mkdtempSync(join(tmpdir(), 'rozi-policy-real-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(1000);
  }
}

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
  await win.reload();
  await win.locator('main h1').first().waitFor();
  await win.evaluate(() => (location.hash = '#/settings'));
  await win.locator('main h1').first().waitFor();
  await sleep(1500);
  await win.locator('text=Web search').first().scrollIntoViewIfNeeded().catch(() => {});
  await win.bringToFront();
  console.log('\n>>> OWNER: in the Rozi window, Settings, Web search: choose "Tavily key", paste your key, press Save. Waiting up to 3 minutes...\n');
  await until(async () => (await invoke('web:search:get', undefined)).hasKey, 180_000);
  console.log('Key saved. The Policy Checker starts now (a few minutes).');

  const before = (await invoke('ways:list', undefined)).ways.find((v) => v.way.id === WAY).way;
  const { queueId } = await invoke('ways:policy:check', { id: WAY });
  const run = await invoke('test:queue:wait', { id: queueId });
  const after = (await invoke('ways:list', undefined)).ways.find((v) => v.way.id === WAY).way;
  const [c] = await invoke('ways:policy:list', { id: WAY });
  const search = await invoke('web:search:get', undefined);
  notes.push(`run: ${run.status} / ${run.stopReason}, ${run.steps} steps, ${run.usedTokens} tokens${run.error ? `, error: ${run.error}` : ''}`);
  notes.push(`searches used: ${search.usedToday}/${search.dailyLimit}`);
  if (c) {
    notes.push(`check: ${c.outcome}; facts ${JSON.stringify(c.found)}`);
    notes.push(`summary: ${c.summary}`);
    for (const e of c.evidence) notes.push(`  ${e.ok ? 'KEPT' : 'DROP'} [${e.about}] "${e.quote.slice(0, 140)}" (${e.url})${e.ok ? '' : ` -> ${e.why}`}`);
  } else notes.push('no check stored');
  notes.push(`way before: AI ${before.aiPolicy}, PK ${before.countries[0].status}, on ${before.enabled}; after: AI ${after.aiPolicy}, PK ${after.countries[0].status}, on ${after.enabled}, site ${after.website}`);
  checks.realRunFinished = run.status === 'finished';
  checks.checkStored = !!c;
  checks.wayStillOff = !after.enabled;
  // The temp folder (with the sealed key) is deleted below; remove the key first anyway.
  await invoke('web:search:save', { provider: null, apiKey: '' });
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
