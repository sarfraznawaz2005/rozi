// Epic 8D real check: the Idea Judge and the Planner for two ideas, then the Builder once for a small template and once
// for a build brief, with a real model. Run: npx electron-vite build && node scripts/verify-builds-real.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// The demand quotes are made up here. Nothing the Builder writes is run; the locked page renders the HTML once.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9396;
const userData = mkdtempSync(join(tmpdir(), 'rozi-builds-real-'));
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
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${41230000 + i}` : `https://github.com/example/home/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  await invoke('test:demand:seed', {
    title: 'Printable weekly meal planner',
    sources: [
      src(1, 'hn', 'I would pay a few dollars for a printable weekly meal planner page, apps are too much.'),
      src(2, 'github', 'Please add a printable weekly meal sheet with a shopping list.'),
      src(3, 'hn', 'My mother wants a paper meal plan for the week she can stick on the fridge.'),
      src(4, 'github', 'A one-page meal planner with breakfast, lunch and dinner rows would help.'),
      src(5, 'hn', 'We plan meals on paper every Sunday; a clean template would save time.'),
    ],
  });
  await invoke('test:demand:seed', {
    title: 'Desktop home bills tracker',
    sources: [
      src(11, 'hn', 'I would pay for a simple desktop app that tracks home bills and due dates offline.'),
      src(12, 'github', 'Need a bill tracker that saves bills locally and shows what is due this week.'),
      src(13, 'hn', 'Every bills app wants an account; I want a local desktop app with a small database.'),
      src(14, 'github', 'Please add reminders for electricity and gas bills in a desktop app.'),
      src(15, 'hn', 'A desktop bills tracker with a week view would help our family.'),
    ],
  });
  console.log('Judge and Planner for two ideas, then the Builder twice (a few minutes).');
  await invoke('ideas:judge:now', undefined);
  const list = await invoke('ideas:list', undefined);
  notes.push(`ideas: ${list.map((i) => i.title).join(' | ')}`);
  const pick = (re) => list.find((i) => re.test(`${i.title} ${i.summary}`));
  const small = pick(/meal/i);
  const large = pick(/bill/i);
  checks.twoIdeas = !!small && !!large && small.id !== large.id;
  const ready = async (idea, path) => {
    await invoke('ideas:decide', { id: idea.id, yes: true, note: 'real check', confirm: true });
    const p = (await invoke('ideas:plan', { id: idea.id })).plan;
    notes.push(`plan for "${idea.title}": ${p.body.sizeHours} h, needs ${JSON.stringify(p.body.needs)}, proposed ${p.proposedPath}`);
    if (p.path !== path) await invoke('ideas:plan:path', { id: idea.id, path });
    await invoke('ideas:plan:decide', { id: idea.id, yes: true, note: 'real check', confirm: true });
    await invoke('ideas:build', { id: idea.id, confirm: true });
  };
  await ready(small, 'builder');
  await ready(large, 'brief');
  const builds = await invoke('builds:list', undefined);
  for (const b of builds) {
    const t0 = Date.now();
    let v = null;
    try {
      v = await invoke('builds:make', { id: b.id });
    } catch (e) {
      notes.push(`${b.path} failed: ${String(e).slice(0, 600)}`);
    }
    const o = v?.output;
    notes.push(`${b.path} (${Math.round((Date.now() - t0) / 1000)} s): ${o ? `${o.files.map((f) => `${f.path} ${f.size} B`).join(', ')}; scan ${o.scan.length}, verify ${o.verify.length}` : 'none'}`);
    if (b.path === 'builder') {
      checks.realBuilderFilesStored = !!o && o.kind === 'files' && o.files.length >= 1 && o.scan.length === 0;
      const html = o?.files.find((f) => /\.html$/.test(f.path));
      if (html) {
        const shot = await invoke('builds:preview', { id: o.id, path: html.path });
        notes.push(`locked page preview: ${shot.fullHeight} px tall, title "${shot.title}"`);
        checks.realHtmlPreviewed = shot.dataUrl.startsWith('data:image/png;base64,');
      }
      if (o) notes.push(`owner steps: ${JSON.stringify(o.ownerSteps).slice(0, 400)}`);
    } else {
      checks.realBriefPassesChecks = !!o && o.kind === 'brief' && o.files.length === 9 && o.scan.length === 0 && o.verify.length === 0;
      if (o) {
        const dir = join(userData, 'projects', o.slug, 'build-brief');
        notes.push(`03-tech.md:
${readFileSync(join(dir, '03-tech.md'), 'utf8').slice(0, 700)}`);
        notes.push(`05-tasks.md (start):
${readFileSync(join(dir, '05-tasks.md'), 'utf8').slice(0, 700)}`);
        try {
          await invoke('builds:approve', { id: o.id });
          const x = await invoke('builds:export', { id: o.id });
          checks.realBriefExportsAfterApproval = x.output.status === 'exported';
        } catch (e) {
          notes.push(`approve/export failed: ${String(e).slice(0, 400)}`);
          checks.realBriefExportsAfterApproval = false;
        }
      }
    }
  }
  const ov = await invoke('agents:overview', undefined);
  notes.push(`tokens: builder ${ov.agents.find((a) => a.name === 'builder')?.tokensToday}, planner ${ov.agents.find((a) => a.name === 'planner')?.tokensToday}, judge ${ov.agents.find((a) => a.name === 'idea-judge')?.tokensToday}`);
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
