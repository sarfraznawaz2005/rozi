// Epic 8bB (TASK-175..179): the readiness checklist, dependency licences and notices, the owner build check, Re-check.
// Run: npx electron-vite build && node scripts/verify-sell-check.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. No AI is used: every status is code or the owner.
// A made-up app folder in the temp folder; the folder dialogs are answered by a test hook. Nothing leaves the PC.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9401;
const userData = mkdtempSync(join(tmpdir(), 'rozi-sellcheck-'));
const apps = mkdtempSync(join(tmpdir(), 'rozi-sellcheck-apps-'));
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
// A broken app first.
write('package.json', JSON.stringify({ name: 'notes', version: '1.0.0', scripts: { test: 'vitest run' }, dependencies: { electron: '^33', 'electron-updater': '^6', 'gpl-editor': '^2' }, devDependencies: { vitest: '^2' } }));
write('package-lock.json', lock({ 'node_modules/electron-updater': { version: '6.3.0', license: 'MIT' }, 'node_modules/gpl-editor': { version: '2.1.0', license: 'GPL-3.0-only' }, 'node_modules/vitest': { version: '2.1.0', license: 'MIT', dev: true } }));
write('src/main.ts', `win.webContents.openDevTools();\nconst apiKey = "${KEY}";`);
write('README.md', '# Notes\nA small notes app.\n');
write('.env', `OPENAI_API_KEY=${KEY}`);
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
  await win.reload();
  await win.locator('main h1').first().waitFor();
  const before = snapshot();

  // The owner picks the app (no model: the guess step fails quietly and the dialog opens without a guess).
  await invoke('test:sell:dialog', { answer: root });
  await invoke('sell:ask', { text: `sell the app in ${root}` });
  await win.evaluate(() => (location.hash = '#/sell'));
  await card().getByTestId('sell-recheck').waitFor();
  await recheck();

  // ---------- broken app: Not ready, with evidence ----------
  const v1 = await view();
  const parts1 = v1.check.areas.flatMap((a) => a.parts);
  const part = (id, v = v1) => v.check.areas.flatMap((a) => a.parts).find((p) => p.id === id);
  notes.push(`first check: ${v1.check.areas.map((a) => `${a.id}=${a.status}`).join(' ')}`);
  checks.brokenAppNotReady = (await verdict()) === 'not-ready' && (await statusOf('secrets')) === 'fail' && (await statusOf('quality')) === 'fail' && (await statusOf('help')) === 'fail' && part('secret-values').evidence.some((e) => /src\/main\.ts line 2/.test(e)) && !JSON.stringify(v1).includes(KEY);
  // TASK-176: licences listed, GPL flagged, dev package not counted, notices file in Rozi's own folder.
  const gpl = part('deps-copyleft');
  const noticesPath = part('notices').evidence[0];
  const noticesText = noticesPath && existsSync(noticesPath) ? readFileSync(noticesPath, 'utf8') : '';
  checks.licensesListedGplFlaggedNoticesMade =
    gpl.status === 'fail' &&
    gpl.evidence.join(' ').includes('gpl-editor@2.1.0: GPL-3.0-only') &&
    !gpl.evidence.join(' ').includes('vitest') &&
    noticesPath.startsWith(join(userData)) &&
    /sale-kit[\\/]THIRD-PARTY-NOTICES\.txt$/.test(noticesPath) &&
    /electron-updater 6\.3\.0: MIT/.test(noticesText) &&
    !/vitest/.test(noticesText);
  notes.push(`notices: ${noticesPath}`);

  // ---------- TASK-177: exact build steps; a pasted failing log, then the owner-picked output folder ----------
  const steps = await areaOf('builds').getByTestId('sell-build-steps').innerText();
  await areaOf('builds').getByTestId('sell-build-log').fill('src/main.ts(3,1): error TS2304: Cannot find name "x".\nFound 1 error.');
  await areaOf('builds').getByTestId('sell-build-log-save').click();
  await until(async () => (await statusOf('builds')) === 'fail');
  const logEvidence = part('build-result', await view()).evidence.join(' ');
  await invoke('test:sell:dialog', { answer: out });
  await areaOf('builds').getByTestId('sell-build-folder').click();
  await until(async () => (await statusOf('builds')) === 'pass');
  const v2 = await view();
  checks.buildStepsAndOwnerBuildRead = steps.includes('npm ci') && steps.includes('npx electron-builder --win') && /TS2304/.test(logEvidence) && part('installer', v2).status === 'pass' && part('installer', v2).evidence.includes('Notes Setup 1.0.0.exe');

  // ---------- TASK-178: the fix kit on the broken app ----------
  const beforeKit = snapshot();
  await card().getByTestId('sell-kit-make').click();
  await card().getByTestId('sell-kit-result').waitFor();
  const k = (await view()).kit;
  const kitFiles = k.files.map((f) => f.path);
  const kitDirOk = k.dir.startsWith(userData) && /sale-kit$/.test(k.dir);
  const eula = kitDirOk && existsSync(join(k.dir, 'EULA.txt')) ? readFileSync(join(k.dir, 'EULA.txt'), 'utf8') : '';
  const fixList = kitDirOk && existsSync(join(k.dir, 'FIX-LIST.md')) ? readFileSync(join(k.dir, 'FIX-LIST.md'), 'utf8') : '';
  notes.push(`fix kit: ${kitFiles.join(', ')}; code route ${k.code.route} (${k.code.parts.join(', ')})`);
  checks.fixKitDraftsInRoziFolderOnly =
    kitDirOk &&
    ['EULA.txt', 'INSTALL.md', 'FAQ.md', 'UNINSTALL.md', 'CHANGELOG.md', 'REFUND.md', 'FIX-LIST.md'].every((x) => kitFiles.includes(x)) &&
    !kitFiles.includes('README.md') &&
    /Add a support email or link to README\.md/.test(fixList) &&
    existsSync(join(k.dir, 'THIRD-PARTY-NOTICES.txt')) &&
    k.code.route === 'brief' &&
    (await card().getByTestId('sell-kit-brief').count()) === 1 &&
    /not legal advice/.test(eula) &&
    /src\/main\.ts line 2/.test(fixList) &&
    !fixList.includes(KEY) &&
    (await card().getByTestId('sell-kit-file').count()) === k.files.length &&
    snapshot() === beforeKit;

  // ---------- the owner fixes the app on disk ----------
  write('package.json', JSON.stringify({ name: 'notes', version: '1.0.0', scripts: { test: 'vitest run' }, dependencies: { electron: '^33', 'electron-updater': '^6' }, devDependencies: { vitest: '^2' } }));
  write('package-lock.json', lock({ 'node_modules/electron-updater': { version: '6.3.0', license: 'MIT' }, 'node_modules/vitest': { version: '2.1.0', license: 'MIT', dev: true } }));
  write('src/main.ts', "if (isDev) win.webContents.openDevTools();\nconst apiKey = settings.get('apiKey');");
  write('README.md', '# Notes\nA small notes app.\n## Install\nRun Notes Setup. Windows may show a SmartScreen warning: click More info, then Run anyway.\n## FAQ\nAsk us.\n## Uninstall\nUse Apps in Windows Settings.\n## Support\nWrite to help@notes.example.com\n');
  write('CHANGELOG.md', '# 1.0.0\nFirst version.');
  write('EULA.txt', 'End-user licence for Notes. All rights reserved.');
  write('PRIVACY.md', 'Notes keeps your notes on your PC and sends nothing.');
  write('src/license.ts', 'export const check = (key: string) => fetch("https://api.gumroad.com/v2/licenses/verify", { method: "POST", body: new URLSearchParams({ product_id: "p1", license_key: key }) });');
  const fixedSnapshot = snapshot();
  await recheck();
  await areaOf('quality').getByTestId('sell-test-log').fill(' Test Files  4 passed (4)\n      Tests  31 passed (31)');
  await areaOf('quality').getByTestId('sell-test-log-save').click();
  await until(async () => (await statusOf('quality')) === 'pass');

  // Demand: 3 saved pages with links, linked by the owner.
  for (const i of [1, 2, 3]) await invoke('evidence:paste:add', { text: `A paid notes app for Windows, item ${i}. People pay $9 for it.`, from: 'other', url: `https://apps.example.com/notes-${i}` });
  await areaOf('demand').getByTestId('sell-demand-open').click();
  const items = areaOf('demand').getByTestId('sell-demand-item');
  await items.first().waitFor();
  for (let i = 0; i < (await items.count()); i++) await items.nth(i).check();
  await areaOf('demand').getByTestId('sell-demand-save').click();
  await until(async () => (await statusOf('demand')) === 'pass');

  // The owner answers each question with the first answer (real buttons).
  for (let round = 0; round < 12; round++) {
    const btn = card().locator('[data-testid="sell-part"][data-status="needs-owner"] [data-testid="sell-answer"]').first();
    if (!(await btn.count())) break;
    const n = await card().locator('[data-testid="sell-part"][data-status="needs-owner"]').count();
    await btn.click();
    await until(async () => (await card().locator('[data-testid="sell-part"][data-status="needs-owner"]').count()) < n);
  }
  const v3 = await view();
  const open3 = v3.check.areas.filter((a) => a.status !== 'pass').map((a) => `${a.id}=${a.status}: ${a.parts.filter((p) => p.status !== 'pass').map((p) => p.evidence.join(';')).join(' / ')}`);
  notes.push(`after fixes: verdict ${v3.check.verdict}; open: ${open3.join(' | ') || 'none'}`);
  // Without a saved Policy Checker result for Gumroad, store fit stays Unknown: Rozi does not start a check or guess.
  checks.fixedAppOnlyPolicyLeft = v3.check.verdict === 'not-ready' && open3.length === 1 && open3[0].startsWith('store-fit=unknown') && /No Policy Checker result/.test(open3[0]);

  // A changed rules result is not a pass; a "same" result is. Then the fixed app is Ready in the real app.
  await invoke('test:ways:policyAdd', { id: 'gumroad', outcome: 'changed', summary: 'Gumroad changed its rules page.' });
  await recheck();
  const changedStatus = await statusOf('store-fit');
  await invoke('test:ways:policyAdd', { id: 'gumroad', outcome: 'same', summary: 'Gumroad rules unchanged.' });
  await recheck();
  const v5 = await view();
  notes.push(`after policy check: verdict ${v5.check.verdict}; open: ${v5.check.areas.filter((a) => a.status !== 'pass').map((a) => `${a.id}=${a.status}`).join(' ') || 'none'}`);
  checks.fixedAppReadyInRealApp = changedStatus === 'unknown' && v5.check.verdict === 'ready' && (await verdict()) === 'ready' && (await card().getByTestId('sell-verdict').innerText()).includes('Ready to sell');

  // An answer for a code part, or with an old hash, is refused.
  const refusedCode = await invoke('sell:answer', { id: v3.id, partId: 'secret-values', value: 'yes', hash: 'x' }).then(() => '', (e) => String(e));
  const refusedHash = await invoke('sell:answer', { id: v3.id, partId: 'own-made', value: 'yes', hash: 'deadbeef' }).then(() => '', (e) => String(e));
  checks.ownerOnlyAnswers = /Code decides this part/.test(refusedCode) && /facts changed/.test(refusedHash);

  // A new secret file changes the evidence: the old answer stops counting.
  write('.env.production', 'X=1');
  await recheck();
  const v4 = await view();
  checks.newEvidenceAsksAgain = part('secret-files', v4).status === 'needs-owner' && part('secret-files', v4).evidence.includes('.env.production');

  const act = (await invoke('activity:list', { limit: 60 })).entries;
  checks.activityLogged = act.some((e) => /Sell My App re-check of/.test(e.summary)) && act.some((e) => e.actor === 'owner' && /Sell My App: answered/.test(e.summary));
  checks.appFolderOnlyChangedByOwner = snapshot() !== fixedSnapshot && before !== fixedSnapshot && !existsSync(join(root, 'THIRD-PARTY-NOTICES.txt')) && !existsSync(join(root, 'sale-kit'));
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
  void parts1;
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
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
