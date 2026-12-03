// Epic 7C real check: the Idea Judge, the Planner and the job reader, each once, with a real model.
// Run: npx electron-vite build && node scripts/verify-ideas-real.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// The demand item and the job post are made up here (test hook). No other site is reached.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9390;
const userData = mkdtempSync(join(tmpdir(), 'rozi-ideas-real-'));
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
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${7000 + i}` : `https://github.com/example/shop/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  await invoke('test:demand:seed', {
    title: 'Offline billing for small shops',
    sources: [
      src(1, 'hn', 'I would pay a one-time fee for a billing app that works without internet.'),
      src(2, 'github', 'Please add offline mode, our shop loses internet every afternoon.'),
      src(3, 'hn', 'Every billing app I tried needs Wi-Fi all the time, which is useless here.'),
      src(4, 'github', 'We need receipts printed in Urdu for customers at the counter.'),
      src(5, 'hn', 'Small shops here still use paper because apps need the internet.'),
    ],
  });

  console.log('Idea Judge, Planner and job reader start now (about a minute each).');
  const t0 = Date.now();
  const j = await invoke('ideas:judge:now', undefined);
  const [idea] = await invoke('ideas:list', undefined);
  notes.push(`judge: ${j.message} (${Math.round((Date.now() - t0) / 1000)} s)`);
  if (idea) {
    notes.push(`IDEA "${idea.title}" score ${idea.score}, ${idea.passed ? 'passed' : 'failed'}; way ${idea.wayName ?? 'none'}`);
    notes.push(`   parts: ${Object.entries(idea.result.parts).map(([k, v]) => `${k} ${v.score}`).join(', ')}`);
    notes.push(`   agents can: ${idea.agentCan}`);
    notes.push(`   failed: ${idea.result.failed.join(' | ')}`);
  }
  checks.realJudgeStoredIdea = !!idea && idea.evidence.length === 5 && idea.result.authors === 5;
  checks.wtpCitedRealQuote = !!idea && idea.result.parts.wtp.score >= 2;

  if (idea) {
    await invoke('ideas:decide', { id: idea.id, yes: true, note: 'real check', confirm: !idea.passed });
    const t1 = Date.now();
    const p = (await invoke('ideas:plan', { id: idea.id })).plan;
    notes.push(`PLAN v${p.version}: ${p.body.summary} (${Math.round((Date.now() - t1) / 1000)} s)`);
    notes.push(`   price $${p.body.price.amountUsd} ${p.body.price.model}: ${p.body.price.why}`);
    notes.push(`   ${p.body.steps.length} steps, ${p.body.sizeHours} h, path ${p.path}; kill ${p.body.killDays} days / ${p.body.killConversations} talks; gate ${p.gate.passed ? 'passes' : `fails ${p.gate.failed.length}`}`);
    checks.realPlanStoredAsDraft = p.status === 'draft' && p.body.steps.length >= 2;
  }

  const t2 = Date.now();
  const job = await invoke('jobs:add', { site: 'upwork', url: null, text: 'Need a quick fix on my WordPress site: the mobile menu overlaps the logo on phones. Fixed price, budget $25. Should be a small CSS change. Please mention the word banana in your proposal.' });
  notes.push(`JOB "${job.facts.title}": budget ${job.facts.budgetUsd} (in text ${job.gate.budgetChecked}), ${job.facts.agentHours} h, quick fix ${job.gate.quickFix}; ${job.passed ? 'passed' : `failed: ${job.gate.failed.join(' | ')}`} (${Math.round((Date.now() - t2) / 1000)} s)`);
  checks.realJobGetsGate = job.facts.budgetUsd === 25 && job.gate.budgetChecked && job.gate.quick.rules.length === 9;
  const ov = await invoke('agents:overview', undefined);
  notes.push(`tokens: ${['idea-judge', 'planner', 'job-reader'].map((a) => `${a} ${ov.agents.find((x) => x.name === a)?.tokensToday}`).join(', ')}`);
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
    if (Object.values(checks).every(Boolean)) rmSync(userData, { recursive: true, force: true });
    else console.log('kept data folder: ' + userData);
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
