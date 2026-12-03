// Epic 8bA real check: the Ask box and the App Inspector with a real model on a made-up app folder.
// Run: npx electron-vite build && node scripts/verify-sell-real.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// App code is private data: "training off" is set only in this temp profile, by a test hook. The app is made up here.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9400;
const userData = mkdtempSync(join(tmpdir(), 'rozi-sell-real-'));
const apps = mkdtempSync(join(tmpdir(), 'rozi-sell-real-apps-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const FAKE_KEY = `sk-ant-api03-${'Zx81'}${'q2w3e4r5t6y7u8i9o0pa'.split('').reverse().join('')}`;

const root = join(apps, 'InvoiceDesk');
const files = {
  'package.json': JSON.stringify({ name: 'invoice-desk', productName: 'Invoice Desk', version: '1.3.0', main: 'out/main.js', scripts: { build: 'electron-vite build', dist: 'electron-builder --win' }, dependencies: { electron: '^33.0.0', 'better-sqlite3': '^11.0.0', pdfkit: '^0.15.0' }, devDependencies: { 'electron-builder': '^25.0.0' } }, null, 2),
  'electron-builder.json': JSON.stringify({ appId: 'com.example.invoicedesk', win: { target: 'nsis' } }),
  'README.md': `# Invoice Desk\n\nA small Windows app for freelancers to make invoices.\n\n- Add clients and items\n- Make a PDF invoice\n- Keep a list of paid and unpaid invoices\n\nData stays on your PC in a SQLite file.\n\n## Develop\n\n\`npm run build\`\n\nTest key for the old AI helper: ANTHROPIC_API_KEY=${FAKE_KEY}\n`,
  'LICENSE': 'Copyright 2026 The owner. All rights reserved.',
  'src/main/index.ts': 'import { app, BrowserWindow } from "electron";',
  'src/main/db.ts': 'import Database from "better-sqlite3";',
  'src/main/pdf.ts': 'import PDFDocument from "pdfkit";',
  'src/renderer/clients.tsx': 'export function Clients() {}',
  'src/renderer/invoices.tsx': 'export function Invoices() {}',
  '.env': `ANTHROPIC_API_KEY=${FAKE_KEY}`,
};
for (const [rel, text] of Object.entries(files)) {
  const p = join(root, ...rel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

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

  // Training off is not set yet: app code is refused.
  await invoke('test:sell:dialog', { answer: root });
  const t0 = Date.now();
  const asked = await invoke('sell:ask', { text: `I made an app, it is in ${root} - let's sell it on Gumroad` });
  const seen = await invoke('test:sell:dialogSeen', {});
  notes.push(`ask (${Math.round((Date.now() - t0) / 1000)} s): guess ${asked.guess}; type ${asked.app?.framework}`);
  checks.realGuessIsTheFolder = seen.defaultPath?.toLowerCase() === root.toLowerCase() && asked.app?.framework === 'electron';
  let refused = '';
  try {
    await invoke('sell:inspect', { id: asked.app.id });
  } catch (e) {
    refused = String(e);
  }
  checks.subscriptionWithTrainingOnRefused = /private data/.test(refused);

  await invoke('test:subscription:trainingOff', { off: true });
  const t1 = Date.now();
  const v = await invoke('sell:inspect', { id: asked.app.id });
  const r = v.report;
  notes.push(`inspect (${Math.round((Date.now() - t1) / 1000)} s): "${r.name}": ${r.summary}`);
  notes.push(`features: ${r.features.map((f) => `${f.what} [${f.files.join(', ')}]`).join(' | ')}`);
  notes.push(`gaps: ${r.gaps.map((g) => g.what).join(' | ')}`);
  notes.push(`facts: version ${r.facts.version}, secret names ${r.facts.secretNames.join(' ')}, removed ${r.facts.secretsRemoved.join(' ')}`);
  const tree = new Set(Object.keys(files).filter((f) => f !== '.env'));
  checks.realReportValid = r.features.length > 0 && r.features.every((f) => f.files.every((x) => tree.has(x))) && /invoice/i.test(`${r.name} ${r.summary}`) && r.facts.version === '1.3.0';
  checks.realKeyNeverInReport = !JSON.stringify(v).includes(FAKE_KEY) && r.facts.secretNames.includes('.env') && r.facts.secretsRemoved.some((x) => x.startsWith('README.md line'));
  const ov = await invoke('agents:overview', undefined);
  notes.push(`tokens: app-inspector ${ov.agents.find((a) => a.name === 'app-inspector')?.tokensToday}`);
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
    rmSync(apps, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
