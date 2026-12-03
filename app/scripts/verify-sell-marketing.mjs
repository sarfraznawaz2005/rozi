// Epic 8bD (TASK-180): the marketing kit for a Ready app. A fake local model (Ollama shape) answers the App Inspector
// and the Creator. Run: npx electron-vite build && node scripts/verify-sell-marketing.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. No AI is used: every status is code or the owner.
// A made-up app folder in the temp folder; the folder dialogs are answered by a test hook. Nothing leaves the PC.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9403;
const userData = mkdtempSync(join(tmpdir(), 'rozi-sellmk-'));
const apps = mkdtempSync(join(tmpdir(), 'rozi-sellmk-apps-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const KEY = `sk-proj${'Lp3'}${'z9y8x7w6v5u4t3s2r1q0'.split('').reverse().join('')}`;

const root = join(apps, 'Notes');
const write = (rel, text) => {
  const p = join(root, ...rel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};
const lock = (pk) => JSON.stringify({ name: 'notes', lockfileVersion: 3, packages: { '': { name: 'notes' }, ...pk } });
// A Ready app from the start.
write('package.json', JSON.stringify({ name: 'notes', version: '1.2.0', main: 'src/main.js', dependencies: { electron: '^33', 'electron-updater': '^6' } }));
write('package-lock.json', lock({ 'node_modules/electron-updater': { version: '6.3.0', license: 'MIT' } }));
write('src/main.js', "const { app } = require('electron');\nif (!app.isPackaged) console.log('dev');\n");
write('src/export.js', "exports.toText = (notes) => notes.join('\\n');\n");
write('src/license.js', 'exports.check = (key) => fetch("https://api.gumroad.com/v2/licenses/verify", { method: "POST", body: new URLSearchParams({ product_id: "p1", license_key: key }) });');
write('README.md', '# Notes\nWrite and search short notes.\n## Install\nRun Notes Setup. Windows may show a SmartScreen warning: click More info, then Run anyway.\n## FAQ\nAsk us.\n## Uninstall\nUse Apps in Windows Settings.\n## Support\nWrite to help@notes.example.com\n');
write('CHANGELOG.md', '# 1.2.0\nSearch.');
write('EULA.txt', 'End-user licence for Notes. All rights reserved.');
write('PRIVACY.md', 'Notes keeps your notes on your PC and sends nothing.');
const snapshot = () => {
  const out = {};
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[p] = `${createHash('sha256').update(readFileSync(p)).digest('hex')}:${st.mtimeMs}`;
    }
  };
  walk(root);
  return JSON.stringify(out);
};
const out = join(apps, 'NotesBuild');
mkdirSync(join(out, 'win-unpacked'), { recursive: true });
writeFileSync(join(out, 'Notes Setup 1.0.0.exe'), 'MZ');
writeFileSync(join(out, 'win-unpacked', 'Notes.exe'), 'MZ');

let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(300);
  }
}
const card = () => win.locator('[data-testid="sell-app"]').first();
const areaOf = (id) => card().locator(`[data-testid="sell-area"][data-area="${id}"]`);
const statusOf = async (id) => areaOf(id).getAttribute('data-status');
const verdict = async () => card().getByTestId('sell-checklist').getAttribute('data-verdict');
const view = async () => (await invoke('sell:list', undefined))[0];
async function recheck() {
  const before = (await view()).check?.checkedAt ?? '';
  await card().getByTestId('sell-recheck').click();
  await until(async () => ((await view()).check?.checkedAt ?? '') !== before);
  await sleep(300);
}


// ---------- fake model (Ollama shape) ----------
const bodies = [];
let creatorMode = 'bad';
let creatorCalls = 0;
const report = {
  name: 'Notes',
  summary: 'Notes keeps short notes on your PC.',
  audience: null,
  features: [
    { what: 'Write and search notes', files: ['README.md', 'src/main.js'] },
    { what: 'Export notes to a text file', files: ['src/export.js'] },
  ],
  gaps: [],
};
const goodKit = {
  name: 'Notes',
  summary: 'Short notes on your PC, easy to find again.',
  intro: 'Notes is a small Windows app for people who keep many short notes and want to find them again without a big tool.',
  claims: [
    { text: 'Write notes and search them as you type', feature: 1 },
    { text: 'Export your notes to a plain text file', feature: 2 },
  ],
  tags: ['notes', 'windows app'],
  priceIdeas: [{ amountUsd: 9, why: 'Small desktop tools like this often sell for a few dollars.' }],
  faq: [
    { q: 'Does it need the internet?', a: 'No. Your notes stay on your PC.' },
    { q: 'How do I install it?', a: 'Run the setup file and follow the steps.' },
    { q: 'Can I get a refund?', a: 'Yes, within 30 days of purchase.' },
  ],
  posts: { whatsappStatus: 'I made a small notes app for Windows.', linkedin: 'I made Notes, a small Windows app to write and search short notes. It keeps them on your PC.', group: 'If the group allows it: I made a small notes app for Windows. Ask me if you want it.' },
  screenshots: [{ what: 'The search box with notes found', feature: 1 }, { what: 'The export of notes to a text file', feature: 2 }],
  page: { headline: 'Your notes, found fast', subhead: 'Write short notes & search them on your PC.', cta: 'Get Notes' },
};
function answer(sys) {
  if (sys.includes("Rozi's App Inspector")) return report;
  if (sys.includes('write the marketing words')) {
    creatorCalls++;
    // Always bad in mode "bad": a cloud claim on the search feature, and user counts.
    if (creatorMode === 'bad') return { ...goodKit, claims: [{ text: 'Syncs to the cloud on every device', feature: 1 }, { text: 'Used by 5000 people', feature: 2 }] };
    return goodKit;
  }
  return {};
}
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    bodies.push(body);
    const b = JSON.parse(body || '{}');
    const sys = String((b.messages ?? [])[0]?.content ?? b.system ?? '');
    const out = JSON.stringify(answer(sys));
    res.end(JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: out }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }));
  });
});
await listenSafe(model);
const base = `http://127.0.0.1:${model.address().port}`;
try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  win.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const ollama = await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: `${base}/v1`, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: ollama.id, modelId: 'fake' } });
  await invoke('test:ways:policyAdd', { id: 'gumroad', outcome: 'same', summary: 'Gumroad rules unchanged.' });
  for (const i of [1, 2, 3]) await invoke('evidence:paste:add', { text: `A paid notes app for Windows, item ${i}. People pay $9 for it.`, from: 'other', url: `https://apps.example.com/notes-${i}` });
  await win.reload();
  await win.locator('main h1').first().waitFor();
  const before = snapshot();

  // Page clicks only from here.
  await invoke('test:sell:dialog', { answer: root });
  await win.evaluate(() => (location.hash = '#/sell'));
  await win.getByTestId('sell-text').waitFor();
  await until(async () => {
    await win.getByTestId('sell-text').fill(`sell the notes app in ${root}`);
    await sleep(200);
    return (await win.getByTestId('sell-text').inputValue()) === `sell the notes app in ${root}` && (await win.getByTestId('sell-ask-button').isEnabled());
  });
  await win.getByTestId('sell-ask-button').click();
  await card().getByTestId('sell-inspect').waitFor();
  await card().getByTestId('sell-inspect').click();
  await card().getByTestId('sell-report').waitFor();
  await card().getByTestId('sell-recheck').click();
  await card().getByTestId('sell-checklist').waitFor();
  await until(async () => ((await view())?.check ?? null) !== null);
  await invoke('test:sell:dialog', { answer: out });
  await areaOf('builds').getByTestId('sell-build-folder').click();
  await until(async () => (await statusOf('builds')) === 'pass');
  await areaOf('demand').getByTestId('sell-demand-open').click();
  const items = areaOf('demand').getByTestId('sell-demand-item');
  await items.first().waitFor();
  for (let i = 0; i < (await items.count()); i++) await items.nth(i).check();
  await areaOf('demand').getByTestId('sell-demand-save').click();
  await until(async () => (await statusOf('demand')) === 'pass');
  for (let round = 0; round < 14; round++) {
    const btn = card().locator('[data-testid="sell-part"][data-status="needs-owner"] [data-testid="sell-answer"]').first();
    if (!(await btn.count())) break;
    const n = await card().locator('[data-testid="sell-part"][data-status="needs-owner"]').count();
    await btn.click();
    await until(async () => (await card().locator('[data-testid="sell-part"][data-status="needs-owner"]').count()) < n);
  }
  const v1 = await view();
  notes.push(`verdict ${v1.check.verdict}; open: ${v1.check.areas.filter((a) => a.status !== 'pass').map((a) => `${a.id}=${a.status}`).join(' ') || 'none'}`);
  checks.sampleAppReady = (await verdict()) === 'ready';

  // The Creator always breaks the claim rules: no kit, no file, the repair loop ran.
  await card().getByTestId('sell-marketing-make').click();
  await until(async () => creatorCalls >= 3);
  await sleep(1500);
  const repairBody = bodies.filter((b) => b.includes('write the marketing words')).at(-1) ?? '';
  checks.badClaimsRejected = creatorCalls === 3 && (await view()).marketing === null && /does not match feature 1/.test(repairBody) && /The number 5000/.test(repairBody) && !existsSync(join(userData, 'projects', readdirSync(join(userData, 'projects'))[0] ?? 'x', 'marketing-kit'));

  // A good kit: made, page loads nothing outside, approved.
  creatorMode = 'good';
  await card().getByTestId('sell-marketing-make').click();
  await card().getByTestId('sell-marketing-approve').waitFor();
  const m = (await view()).marketing;
  const html = readFileSync(join(m.dir, 'LANDING.html'), 'utf8');
  const tags = html.match(/<[^>]*>/g) ?? [];
  const loads = tags.filter((t) => /^<\s*(script|img|link|iframe|object|embed|source|video|audio|base|form)\b/i.test(t) || /\b(src|srcset|action|poster|data)\s*=|url\(|\bhref\s*=\s*(?!["']?#)/i.test(t));
  const creatorPrompt = bodies.filter((b) => b.includes('write the marketing words')).at(-1) ?? '';
  checks.kitMadeForReadyApp =
    m.status === 'draft' && m.dir.startsWith(userData) && /marketing-kit$/.test(m.dir) && m.files.length === 8 &&
    readFileSync(join(m.dir, 'LISTING.md'), 'utf8').includes('Write notes and search them as you type') &&
    readFileSync(join(m.dir, 'SUPPORT-FACTS.md'), 'utf8').includes('Export notes to a text file') &&
    (await card().getByTestId('sell-marketing-prices').innerText()).includes('$9') &&
    creatorPrompt.includes('1. Write and search notes') && !creatorPrompt.includes('help@notes');
  checks.landingPageLoadsNothingOutside = loads.length === 0 && /default-src 'none'/.test(html) && html.includes('Write short notes &amp; search them');
  notes.push(`kit: ${m.files.join(', ')}; outside loads: ${loads.length}`);
  await card().getByTestId('sell-marketing-approve').click();
  await until(async () => (await view()).marketing.status === 'approved');
  const act = (await invoke('activity:list', { limit: 40 })).entries;
  checks.approvedAndLogged = act.some((e) => /Owner approved the marketing kit/.test(e.summary)) && act.some((e) => /Creator: marketing kit for "Notes"/.test(e.summary));
  checks.appFolderUnchanged = snapshot() === before;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await browser?.close().catch(() => {});
  model.close();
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
