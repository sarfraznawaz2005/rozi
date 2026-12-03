// Epic 7B real check (needs the owner's yes): one Demand Scout run with a real model on real Hacker News and GitHub.
// Run: npx electron-vite build && node scripts/verify-demand-real.mjs ["topics"]
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// No search key: the scout uses hn_search, github_search and web_read only. One owner paste (made up here) is added.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9388;
const TOPICS = process.argv[2] ?? 'invoice and billing tools for small shops';
const userData = mkdtempSync(join(tmpdir(), 'rozi-demand-real-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);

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
  await invoke('evidence:paste:add', { text: 'Does anyone know a simple billing app for a small kiryana shop that works without internet? I would pay a one-time fee, not monthly. The ones I tried need Wi-Fi all the time.', from: 'other', url: null });
  await invoke('evidence:topics:set', { topics: TOPICS });
  console.log(`Demand Scout starts now on "${TOPICS}" (a few minutes).`);
  const { queueId } = await invoke('evidence:scout:now', undefined);
  const run = await invoke('test:queue:wait', { id: queueId });
  const items = await invoke('evidence:demand', undefined);
  notes.push(`run: ${run?.status} / ${run?.stopReason}, ${run?.steps} steps, ${run?.usedTokens} tokens${run?.error ? `, error: ${run.error}` : ''}`);
  for (const it of items) {
    notes.push(`ITEM "${it.title}" (${it.authors} authors, ${it.sources} sources, pay ${it.payHint}): ${it.need}`);
    for (const e of it.evidence) notes.push(`   [${e.kind}${e.publishedAt ? ` ${e.publishedAt.slice(0, 10)}` : ''}] "${e.quote.slice(0, 150)}" ${e.url ?? ''}`);
  }
  checks.realRunFinished = run?.status === 'finished';
  checks.storedCitedItems = items.length > 0 && items.every((i) => i.evidence.length > 0);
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
