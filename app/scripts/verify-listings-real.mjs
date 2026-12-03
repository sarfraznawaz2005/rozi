// Epic 8B/8C real check: the Idea Judge, the Planner and the Creator (listing and free item), each once, with a real model, for a printable
// product. Run: npx electron-vite build && node scripts/verify-listings-real.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// The demand quotes are made up here. Gumroad is NOT reached: the Gumroad part is proven by verify-listings.mjs with
// a fake server, and a real Gumroad draft is TASK-041 (needs the owner's token).
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9394;
const userData = mkdtempSync(join(tmpdir(), 'rozi-listings-real-'));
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
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${8100 + i}` : `https://github.com/example/budget/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  await invoke('test:demand:seed', {
    title: 'Printable family budget planner',
    sources: [
      src(1, 'hn', 'I would pay a few dollars for a printable budget planner for my family, the apps are too complex.'),
      src(2, 'github', 'Please add a printable monthly sheet, we track home spending on paper.'),
      src(3, 'hn', 'Every budget app needs a phone, my parents want a paper planner they can fill in.'),
      src(4, 'github', 'A bill list page would help us not miss the electricity and gas bills.'),
      src(5, 'hn', 'We print our budget every month; a clean A4 template would save time.'),
    ],
  });
  console.log('Judge, Planner and Creator start now (about a minute each).');
  await invoke('ideas:judge:now', undefined);
  const [idea] = await invoke('ideas:list', undefined);
  notes.push(`idea: ${idea?.title}`);
  await invoke('ideas:decide', { id: idea.id, yes: true, note: 'real check', confirm: !idea.passed });
  const plan = (await invoke('ideas:plan', { id: idea.id })).plan;
  notes.push(`plan: $${plan.body.price.amountUsd} ${plan.body.price.model}; ${plan.body.offer}`);
  await invoke('ideas:plan:decide', { id: idea.id, yes: true, note: 'real check', confirm: !plan.gate.passed });
  const t0 = Date.now();
  let l = null;
  try {
    l = await invoke('listings:make', { ideaId: idea.id });
  } catch (e) {
    notes.push(`Creator refused or failed: ${String(e).slice(0, 500)}`);
  }
  notes.push(`listing (${Math.round((Date.now() - t0) / 1000)} s): ${l ? JSON.stringify(l.body) : 'none'}`);
  checks.realListingStored = !!l && l.status === 'draft';
  checks.priceFromPlan = !!l && l.priceCents === Math.round(plan.body.price.amountUsd * 100);
  checks.noSocialProofOrPromise = !!l && !/bestsell|review|rated|trusted by|guarantee|make money|passive income|\$\d/i.test(JSON.stringify(l.body));
  // TASK-148: a free item to share, with a real model.
  if (l) {
    const t1 = Date.now();
    let f = null;
    try {
      f = (await invoke('listings:free:make', { id: l.id })).freeItem;
    } catch (e) {
      notes.push(`free item failed: ${String(e).slice(0, 500)}`);
    }
    notes.push(`free item (${Math.round((Date.now() - t1) / 1000)} s): ${f ? JSON.stringify(f.body) : 'none'}`);
    const img = f ? (await invoke('listings:free:image', { id: l.id })).dataUrl ?? '' : '';
    const png = Buffer.from(img.replace(/^data:image\/png;base64,/, ''), 'base64');
    checks.realFreeItemStored = !!f && f.status === 'waiting' && png.length > 24 && png.readUInt32BE(16) === 1080 && png.readUInt32BE(20) === 1920;
    checks.freeItemNoLinksOrSelling = !!f && !/https?:|www\.|\.com|buy|discount|forward|\$\d/i.test(JSON.stringify(f.body));
    const share = (await invoke('approvals:state', undefined)).waiting.find((i) => i.id === `share:${f?.id}`);
    checks.shareCardWaits = !!share && share.kind === 'needs_you';
  }
  const ov = await invoke('agents:overview', undefined);
  notes.push(`tokens: creator ${ov.agents.find((a) => a.name === 'creator')?.tokensToday}, planner ${ov.agents.find((a) => a.name === 'planner')?.tokensToday}`);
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
