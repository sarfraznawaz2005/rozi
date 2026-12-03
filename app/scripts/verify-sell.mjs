// Epic 8bA (TASK-171..174): Ask box, app type detection, safe read-only folder reader, App Inspector.
// Run: npx electron-vite build && node scripts/verify-sell.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Made-up app folders in the temp folder. One fake model
// server on 127.0.0.1 answers as an OpenAI-compatible "custom" provider (not allowed for app code) and as Ollama
// (allowed). The folder dialog is answered by a test hook (Playwright cannot click a native dialog). Nothing leaves the PC.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9399;
const userData = mkdtempSync(join(tmpdir(), 'rozi-sell-'));
const apps = mkdtempSync(join(tmpdir(), 'rozi-sell-apps-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
// Made at run time, so no key-like text is in the repo.
const FAKE_KEY = `sk-proj${'Qw7'}${'r9t8y7u6i5o4p3a2s1d0'.split('').reverse().join('')}`;
const ENV_MARKER = 'ENV_ONLY_MARKER_93a1';
// More secret shapes (made at run time): name-based values, an underscore payment key, a password in an address, a key block.
const rev = (x) => x.split('').reverse().join('');
const EXTRA = { pw: `pw${rev('k3Jd9Qm2Lx7Rt5Vz')}`, stripe: `sk_${'live'}_${rev('a8Sd7Fg6Hj5Kl4Zx3C')}`, url: `u${rev('p0Oi9Uy8Tr7Ee6')}`, pem: `PEM${rev('m1Nb2Vc3Xz4Lk5Jh')}` };

// ---------- made-up app folders ----------
const write = (root, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
};
const notesApp = join(apps, 'NotesApp');
write(notesApp, {
  'package.json': JSON.stringify({ name: 'quick-notes', version: '2.4.1', main: 'src/main.js', dependencies: { electron: '^33.0.0', 'better-sqlite3': '^11.0.0' }, config: { apiKey: FAKE_KEY } }, null, 2),
  'README.md': `# Quick Notes\n\nA small desktop notes app. Notes are saved in a local SQLite file.\n\n## Features\n- Tags\n- Search\n- Export to Markdown\n\nDev only: OPENAI_API_KEY=${FAKE_KEY}\nDB_PASSWORD=${EXTRA.pw}\nDATABASE_URL=postgres://notes:${EXTRA.url}@localhost/notes\n\n-----BEGIN RSA PRIVATE KEY-----\n${EXTRA.pem}\n-----END RSA PRIVATE KEY-----\n`,
  'electron-builder.json': JSON.stringify({ appId: 'com.example.notes', publish: { token: EXTRA.pw }, extraMetadata: { stripeKey: EXTRA.stripe, cert: `-----BEGIN PRIVATE KEY-----\n${EXTRA.pem}\n-----END PRIVATE KEY-----` } }),
  'LICENSE': 'MIT License',
  'src/main.ts': 'import { app } from "electron";',
  'src/search.ts': 'export function search() {}',
  'src/export.ts': 'export function toMarkdown() {}',
  '.env': `OPENAI_API_KEY=${FAKE_KEY}\n${ENV_MARKER}=1`,
  'certs/sign.pfx': ENV_MARKER,
  'secrets/prod.json': `{"k": "${ENV_MARKER}"}`,
  'node_modules/electron/package.json': `{"name": "electron", "x": "${ENV_MARKER}"}`,
  'dist/QuickNotes.exe': ENV_MARKER,
});
const oddApp = join(apps, 'OddThing');
write(oddApp, { 'notes.txt': 'my thing', 'run.bat': 'echo hi' });
const snapshot = (root) => {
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
const before = snapshot(apps);

// ---------- fake model (OpenAI-compatible and Ollama) ----------
const bodies = [];
let inspectTries = 0;
const goodReport = {
  name: 'Quick Notes',
  summary: 'A small desktop notes app that saves notes in a local SQLite file.',
  audience: null,
  features: [
    { what: 'Tags and search for notes', files: ['README.md', 'src/search.ts'] },
    { what: 'Export notes to Markdown', files: ['src/export.ts'] },
  ],
  gaps: [{ what: 'No changelog', file: null }, { what: 'No install steps in the README', file: 'README.md' }],
};
function answer(sys, users) {
  if (sys.includes('may name the folder it is in')) {
    const req = JSON.parse(users[0].replace(/^Request: /, ''));
    if (/notes/i.test(req) && /[A-Z]:\\/.test(req)) return { path: /([A-Z]:\\[^\s"]+)/.exec(req)[1] };
    return { path: 'C:\\Windows\\System32' }; // a made-up path: code must refuse it
  }
  if (sys.includes("Rozi's App Inspector")) {
    inspectTries++;
    return inspectTries === 1 ? { ...goodReport, features: [...goodReport.features, { what: 'Cloud sync', files: ['src/sync.ts'] }] } : goodReport;
  }
  return {};
}
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    bodies.push(body);
    const b = JSON.parse(body || '{}');
    const msgs = b.messages ?? [];
    const sys = String(msgs[0]?.content ?? b.system ?? '');
    const users = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));
    const out = JSON.stringify(answer(sys, users));
    if (req.url === '/api/chat') return res.end(JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: out }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }));
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: out }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
  });
});
await listenSafe(model);
const base = `http://127.0.0.1:${model.address().port}`;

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
const filesHolding = (dir, needle) => {
  const hits = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 50_000_000 && readFileSync(p).includes(needle)) hits.push(p.slice(dir.length));
    }
  };
  walk(dir);
  return hits;
};

// The page may redraw while it loads; type again until the button is ready.
async function askInUi(text) {
  await until(async () => {
    await win.getByTestId('sell-text').fill(text);
    await sleep(200);
    return (await win.getByTestId('sell-text').inputValue()) === text && (await win.getByTestId('sell-ask-button').isEnabled());
  });
  await win.getByTestId('sell-ask-button').click();
}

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
  const custom = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake custom', apiKey: 'sk-test-sell-123456', baseUrl: `${base}/v1`, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: custom.id, modelId: 'fake' } });
  await win.reload();
  await win.locator('main h1').first().waitFor();
  await win.evaluate(() => (location.hash = '#/sell'));
  await win.getByTestId('sell-ask').waitFor();

  // ---------- TASK-171: the request opens the dialog at the guess; Cancel reads nothing ----------
  const request = `In ${notesApp} there is an app, let us sell it`;
  await invoke('test:sell:dialog', { answer: null });
  await askInUi(request);
  const s1 = await until(async () => {
    const s = await invoke('test:sell:dialogSeen', {});
    return s.opened === 1 ? s : null;
  });
  await sleep(500);
  const afterCancel = await invoke('sell:list', undefined);
  checks.requestOpensPickerAtGuess = s1.defaultPath === notesApp;
  checks.nothingReadBeforeConfirm = s1.fsCalls === 0 && afterCancel.length === 0;
  // A path the model made up (not in the request) is not used.
  await invoke('test:sell:dialog', { answer: null });
  await invoke('sell:ask', { text: 'please sell my app' });
  const s2 = await invoke('test:sell:dialogSeen', {});
  checks.madeUpPathRefused = s2.opened === 2 && s2.defaultPath === null && s2.fsCalls === 0;
  // The owner picks the folder.
  await invoke('test:sell:dialog', { answer: notesApp });
  await askInUi(request);
  const card = win.locator('[data-testid="sell-app"]').first();
  await card.waitFor();
  const app1 = (await invoke('sell:list', undefined))[0];
  notes.push(`notes app: ${app1.framework}, files ${app1.listing.files}, secret names ${app1.listing.secretNames.join(' ')}, skipped ${app1.listing.skippedDirs.join(' ')}`);

  // ---------- TASK-172 / 173: type by code; secret files only named ----------
  checks.typeFoundByCode = app1.framework === 'electron' && app1.kind === 'desktop' && app1.typeBy === 'code' && (await card.getAttribute('data-framework')) === 'electron';
  checks.secretFilesOnlyNamed = ['.env', 'certs/sign.pfx', 'secrets/'].every((n) => app1.listing.secretNames.includes(n)) && app1.listing.files === 7 && (await card.getByTestId('sell-secret-names').innerText()).includes('.env');

  // ---------- TASK-174: a disallowed provider is refused ----------
  const sentBefore = bodies.length;
  let refused = '';
  try {
    await invoke('sell:inspect', { id: app1.id });
  } catch (e) {
    refused = String(e);
  }
  checks.disallowedProviderRefused = /private data/.test(refused) && bodies.length === sentBefore;
  notes.push(`refused: ${refused.replace(/^.*Error: /, '').slice(0, 200)}`);

  // Allowed: Ollama (local).
  const ollama = await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: `${base}/v1`, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: ollama.id, modelId: 'fake' } });
  await card.getByTestId('sell-inspect').click();
  await card.getByTestId('sell-report').waitFor({ timeout: 60000 });
  const app2 = (await invoke('sell:list', undefined)).find((a) => a.id === app1.id);
  const inspectBodies = bodies.filter((b) => b.includes("Rozi's App Inspector"));
  const repair = inspectBodies[1] ?? '';
  checks.inspectorReportChecked =
    inspectTries === 2 &&
    /src\/sync\.ts\\" is not in the file tree|src\/sync\.ts" is not in the file tree/.test(repair) &&
    app2.report.name === 'Quick Notes' &&
    app2.report.features.length === 2 &&
    app2.report.facts.version === '2.4.1' &&
    app2.report.facts.docs.includes('README.md') &&
    app2.report.facts.secretsRemoved.some((x) => x.startsWith('README.md line')) &&
    app2.report.facts.secretsRemoved.some((x) => x.startsWith('package.json line'));
  checks.inspectorGetsTreeManifestsDocsOnly = inspectBodies[0].includes('src/main.ts') && inspectBodies[0].includes('manifest package.json') && inspectBodies[0].includes('doc README.md') && !inspectBodies[0].includes('import { app } from') && !inspectBodies[0].includes('node_modules/electron') && !inspectBodies[0].includes('QuickNotes.exe');
  checks.fakeKeyNeverInPrompt = !bodies.some((b) => [FAKE_KEY, ENV_MARKER, ...Object.values(EXTRA)].some((x) => b.includes(x))) && inspectBodies[0].includes('manifest electron-builder.json');

  // ---------- TASK-172: unknown folder asks the owner ----------
  await invoke('test:sell:dialog', { answer: oddApp });
  await invoke('sell:ask', { text: `sell ${oddApp}` });
  const odd = win.locator('[data-testid="sell-app"]').first();
  await odd.getByTestId('sell-type-question').waitFor();
  const q = await odd.getByTestId('sell-type-question').innerText();
  await odd.getByTestId('sell-type-select').selectOption('static-html');
  await odd.getByTestId('sell-type-save').click();
  await until(async () => (await odd.getAttribute('data-framework')) === 'static-html');
  const oddView = (await invoke('sell:list', undefined))[0];
  checks.unknownAsksOwner = /could not find what kind of app/.test(q) && oddView.typeBy === 'owner' && oddView.kind === 'web';

  // ---------- the owner's "training off" switch on the subscription row (no model call is made) ----------
  const sub = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: sub.id, modelId: 'claude-haiku-4-5-20251001' } });
  await win.evaluate(() => (location.hash = '#/providers'));
  const sw = win.getByTestId('training-off').getByRole('switch');
  await sw.waitFor();
  const offAtStart = (await sw.getAttribute('aria-checked')) === 'false';
  await sw.click();
  await win.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  const stillOff = (await invoke('ai:subscription:trainingOff:get', undefined)).on === false;
  await sw.click();
  await win.getByRole('alertdialog').getByRole('button', { name: 'Yes, training is off' }).click();
  await until(async () => (await sw.getAttribute('aria-checked')) === 'true');
  const nowOn = (await invoke('ai:subscription:trainingOff:get', undefined)).on === true;
  const logged = (await invoke('activity:list', { limit: 20 })).entries.some((e) => e.actor === 'owner' && /training is off/.test(e.summary));
  await sw.click();
  await until(async () => (await sw.getAttribute('aria-checked')) === 'false');
  const offAgain = (await invoke('ai:subscription:trainingOff:get', undefined)).on === false;
  checks.trainingOffSwitchAsksFirst = offAtStart && stillOff && nowOn && logged && offAgain;
  notes.push(`switch: start off ${offAtStart}, cancel keeps off ${stillOff}, yes turns on ${nowOn}, logged ${logged}, off again ${offAgain}`);

  const ov = await invoke('agents:overview', undefined);
  const ins = ov.agents.find((a) => a.name === 'app-inspector');
  checks.inspectorBuiltAndCounted = ins?.notBuilt === null && ins.tokensToday > 0;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  model.close();
  await sleep(1500);
  try {
    checks.appFoldersUnchanged = snapshot(apps) === before;
    const hits = [FAKE_KEY, ENV_MARKER, ...Object.values(EXTRA)].flatMap((x) => filesHolding(userData, x));
    checks.fakeKeyNeverStoredOrLogged = hits.length === 0;
    if (hits.length) notes.push(`found in: ${hits.join(', ')}`);
  } catch (e) {
    checks.fakeKeyNeverStoredOrLogged = false;
    notes.push(`scan: ${e}`);
  }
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
