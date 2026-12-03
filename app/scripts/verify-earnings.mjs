// Epic 8E (TASK-149, TASK-150): the Accountant records real earnings with a source; the Projects page shows each
// approved idea's steps and approvals. Run: npx electron-vite build && node scripts/verify-earnings.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Fakes on 127.0.0.1: an OpenAI-compatible model and a
// Gumroad sales API (2 pages, buyer emails in every sale, a refund on the second read, a 403 for a token without
// view_sales). Nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9397;
const userData = mkdtempSync(join(tmpdir(), 'rozi-earnings-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const TOKEN = 'gumroad-sales-token-abc123';
const EMAIL = 'ayesha.buyer@example.net';

// ---------- fake model ----------
const chats = [];
let n = 0;
const text = (t) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const judgeOut = (prompt) => ({
  title: 'Home bills app',
  summary: 'A desktop app that tracks home bills.',
  agentCan: 'Write the brief.',
  ownerDoes: 'Build it with a coding tool.',
  wtp: { score: 3, why: 'A parent said they would pay.', evidence: [/\[([0-9a-f-]{36})\][^\n]*pay/i.exec(prompt)?.[1] ?? 'none'] },
  competition: { score: 2, why: 'Few.' },
  effort: { score: 2, why: 'Medium.' },
  distribution: { score: 2, why: 'Groups.' },
  wayId: null,
  channel: 'WhatsApp',
  humanAction: 'Share',
  agentHours: 4,
  humanMinutes: 30,
  pricePerSale: 9,
  needsAiImages: false,
});
const PLAN = {
  summary: 'A desktop app for home bills with a local database.',
  buyer: 'Parents who run the home budget',
  price: { amountUsd: 9, model: 'one-time', why: 'Low first price.' },
  offer: 'A desktop bills app.',
  steps: [{ title: 'Build', done: 'It works' }, { title: 'Check', done: 'It passes' }],
  sizeHours: 30,
  needs: { buildTool: true, database: true, mobile: false },
  risks: [],
  killDays: 7,
  killConversations: 10,
};
const BRIEF = {
  goal: { what: 'A desktop app that tracks home bills and shows what is due this week.', forWhom: 'Parents who run the home budget' },
  design: { parts: [{ name: 'Window', job: 'Shows the bills.' }, { name: 'Store', job: 'Keeps bills in SQLite.' }], connections: 'The window uses the store.', data: [{ name: 'Bill', fields: ['name', 'amount'] }], mermaid: 'flowchart LR\n  Window --> Store' },
  tech: [{ name: 'Electron', version: '45', license: 'MIT', why: 'Free desktop shell.' }],
  screens: [{ name: 'Bills', purpose: 'List bills.', fields: ['Name'], actions: ['Add a bill'], errors: [] }],
  tasks: [
    { title: 'Set up the project', details: '', criteria: ['The window opens'], test: 'Start the app and see the list.' },
    { title: 'Add bills', details: '', criteria: ['A bill is saved'], test: 'Add a bill and restart.' },
    { title: 'Week view', details: '', criteria: ['Due bills show'], test: 'A bill due tomorrow shows.' },
  ],
};
// The pasted Freelancer page. Line numbers are after Rozi removes empty lines.
const PASTE = [
  'Transaction History',
  'Date Description Amount',
  'Nov 28, 2026 Payment for Fix WordPress menu (Project 4411) $45.00',
  'Nov 28, 2026 Project fee for Project 4411 -$4.50',
  'Nov 30, 2026 Withdrawal to bank account -$40.00',
  'Contact: ali.khan.lhr88@gmail.com',
  'Balance $0.50',
].join('\n\n');
// The Accountant's first try invents a payment and changes an amount.
const BAD_ROWS = { rows: [{ line: 3, kind: 'payment', amountText: '$54.00', dateText: 'Nov 28, 2026', refText: 'Project 4411' }, { line: 4, kind: 'fee', amountText: '-$4.50', dateText: 'Nov 28, 2026', refText: null }, { line: 9, kind: 'payment', amountText: '$100.00', dateText: null, refText: null }] };
const GOOD_ROWS = { rows: [{ line: 3, kind: 'payment', amountText: '$45.00', dateText: 'Nov 28, 2026', refText: 'Project 4411' }, { line: 4, kind: 'fee', amountText: '-$4.50', dateText: 'Nov 28, 2026', refText: null }, { line: 5, kind: 'payout', amountText: '-$40.00', dateText: 'Nov 30, 2026', refText: null }] };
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
    if (sys.includes("Rozi's Planner")) return reply(PLAN);
    if (sys.includes('writing a build brief')) return reply(BRIEF);
    if (sys.includes("Rozi's Accountant")) return reply(users.length === 1 ? BAD_ROWS : GOOD_ROWS);
    res.end(JSON.stringify(text('{}')));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- fake Gumroad sales API ----------
let reads = 0;
let denyScope = false;
const gumCalls = [];
const sale = (id, extra = {}) => ({ id, email: EMAIL, purchase_email: EMAIL, full_name: 'Ayesha Buyer', created_at: '2026-11-30T10:00:00Z', product_id: 'gp1', product_name: 'Home bills planner', price: 900, gumroad_fee: 107, currency_symbol: '$', refunded: false, partially_refunded: false, chargedback: false, disputed: false, order_id: 5511, ...extra });
const gumroad = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  gumCalls.push(`${req.method} ${url.pathname}${url.search}`);
  res.setHeader('content-type', 'application/json');
  if (req.headers.authorization !== `Bearer ${TOKEN}` || denyScope) {
    res.writeHead(403);
    return res.end(JSON.stringify({ success: false, message: 'The access token does not have the view_sales scope.' }));
  }
  if (url.pathname !== '/v2/sales' || req.method !== 'GET') {
    res.writeHead(404);
    return res.end(JSON.stringify({ success: false }));
  }
  if (!url.searchParams.get('page_key')) reads++;
  if (url.searchParams.get('page_key') === 'k2') return res.end(JSON.stringify({ success: true, sales: [sale('s3', { refunded: reads >= 2, price: 1500 }), sale('s4', { price: 0 }), sale('s5', { currency_symbol: '¥', price: 700 })] }));
  res.end(JSON.stringify({ success: true, sales: [sale('s1'), sale('s2', { chargedback: false })], next_page_key: 'k2', next_page_url: '/v2/sales?page_key=k2' }));
});
await listenSafe(gumroad);
const gumBase = `http://127.0.0.1:${gumroad.address().port}`;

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
const filesHolding = (dir, needle) => {
  const hits = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 50_000_000 && readFileSync(p).includes(needle)) hits.push(p.slice(userData.length));
    }
  };
  walk(dir);
  return hits;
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
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-earnings-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('test:gumroad:base', { url: `${gumBase}/v2` });
  await invoke('listings:gumroad:save', { token: TOKEN });
  await win.reload();
  await win.locator('main h1').first().waitFor();

  // ---------- TASK-149: Gumroad sales by API ----------
  await win.evaluate(() => (location.hash = '#/earnings'));
  await win.getByTestId('earnings-sync').click();
  await until(async () => (await win.getByTestId('earning-row').count()) === 3);
  const first = (await invoke('earnings:list', undefined)).records;
  const again = await invoke('earnings:gumroad:sync', undefined);
  const afterRefund = (await invoke('earnings:list', undefined)).records;
  denyScope = true;
  const scope = await fails('earnings:gumroad:sync', undefined, /view_sales/);
  denyScope = false;
  const s1 = first.find((r) => r.sourceRef === 's1');
  checks.gumroadSalesRecordedWithSource =
    first.length === 3 &&
    first.every((r) => r.kind === 'sale' && r.platform === 'gumroad' && r.wayId === 'gumroad' && r.sourceUrl === `https://api.gumroad.com/v2/sales/${r.sourceRef}` && r.status === 'recorded') &&
    s1.amountMinor === 900 &&
    s1.feeMinor === 107 &&
    s1.currency === 'USD' &&
    s1.occurredOn === '2026-11-30' &&
    !first.some((r) => r.sourceRef === 's4' || r.sourceRef === 's5') &&
    gumCalls.some((c) => c === 'GET /v2/sales?page_key=k2');
  checks.secondSyncAddsNothingRefundFlagged = again.added === 0 && again.updated === 1 && afterRefund.length === 3 && afterRefund.find((r) => r.sourceRef === 's3').refunded === true && afterRefund.find((r) => r.sourceRef === 's3').amountMinor === 1500 && !!scope;
  notes.push(`second sync: ${JSON.stringify(again)}; 403: ${String(scope).slice(0, 160)}`);

  // ---------- TASK-149: a pasted Freelancer page (UI) ----------
  await win.getByTestId('earnings-platform').selectOption('freelancer');
  await win.getByTestId('earnings-url').fill('https://www.freelancer.com/payments/transactions');
  await win.getByTestId('earnings-text').fill(PASTE);
  await win.getByTestId('earnings-read').click();
  await until(async () => (await win.getByTestId('earning-proposed').count()) === 3);
  const acc = chats.filter((c) => String(c.messages[0].content).includes("Rozi's Accountant"));
  const firstPrompt = String(acc[0]?.messages.filter((m) => m.role === 'user')[0].content ?? '');
  const repair = String(acc.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const proposed = (await invoke('earnings:list', undefined)).proposed;
  const pay = proposed.find((r) => r.kind === 'payment');
  checks.pasteReadByCodeNotModel =
    /"\$54.00" is not written on that line/.test(repair) &&
    /Line 9 does not exist/.test(repair) &&
    pay.amountMinor === 4500 &&
    pay.occurredOn === '2026-11-28' &&
    pay.evidence.includes('$45.00') &&
    pay.sourceUrl === 'https://www.freelancer.com/payments/transactions' &&
    pay.wayId === 'freelancer' &&
    proposed.find((r) => r.kind === 'payout').amountMinor === 4000 &&
    !firstPrompt.includes('ali.khan.lhr88@gmail.com') &&
    proposed.every((r) => r.status === 'proposed');
  if (!checks.pasteReadByCodeNotModel) notes.push(`paste debug: ${JSON.stringify(proposed.map((r) => [r.kind, r.amountMinor, r.occurredOn, r.wayId, r.evidence]))} emailInPrompt=${firstPrompt.includes('ali.khan.lhr88@gmail.com')}`);
  notes.push(`accountant repair asked for: ${repair.replace(/\s+/g, ' ').slice(0, 220)}`);
  // The owner says yes to two rows and no to one (real buttons).
  const card = (kind) => win.locator(`[data-testid="earning-proposed"][data-id="${proposed.find((r) => r.kind === kind).id}"]`);
  await card('payment').getByTestId('earning-yes').click();
  await card('payout').getByTestId('earning-yes').click();
  await card('fee').getByTestId('earning-no').click();
  await until(async () => (await win.getByTestId('earning-proposed').count()) === 0);
  const final = (await invoke('earnings:list', undefined)).records;
  const dup = await invoke('earnings:paste', { platform: 'freelancer', url: 'https://www.freelancer.com/payments/transactions', text: PASTE });
  const badUrl = await fails('earnings:paste', { platform: 'freelancer', url: 'https://www.freelancer.com/p?session=abc', text: PASTE }, /key or token/);
  checks.ownerConfirmsEachPastedRow = final.length === 5 && final.filter((r) => r.platform === 'freelancer').length === 2 && dup.proposed.length === 0 && dup.duplicates === 3 && !!badUrl;
  checks.everyRecordHasASource = final.every((r) => /^https:\/\//.test(r.sourceUrl) && r.evidence.length > 0) && (await win.getByTestId('earning-source').count()) === 5;

  // ---------- TASK-162 / TASK-163: totals per way, and the tax export matches them ----------
  const sum = await invoke('earnings:summary', { from: null, to: null });
  await win.getByTestId('earnings-tile').first().waitFor();
  const tiles = await win.getByTestId('earnings-tile').evaluateAll((els) => els.map((e) => [e.getAttribute('data-currency'), Number(e.getAttribute('data-net'))]));
  const wayRows = await win.getByTestId('earnings-way-row').count();
  const usdChart = await win.getByTestId('earnings-chart-USD').count();
  checks.totalsMatchRecords = tiles.length === sum.currencies.length && sum.currencies.every((c) => tiles.some(([k, n]) => k === c.currency && n === c.netMinor)) && wayRows === sum.ways.length && sum.ways.reduce((n, w) => n + (w.currency === 'USD' ? w.netMinor : 0), 0) === (sum.currencies.find((c) => c.currency === 'USD')?.netMinor ?? 0);
  notes.push(`totals: ${JSON.stringify(sum.currencies)} ways ${JSON.stringify(sum.ways.map((w) => [w.wayId, w.currency, w.netMinor]))} USD chart ${usdChart}`);
  const shots = join(tmpdir(), 'claude-shots');
  mkdirSync(shots, { recursive: true });
  await win.getByTestId('earnings-totals').screenshot({ path: join(shots, 'earnings-totals.png') });
  const csvPath = join(userData, 'income.csv');
  const ex = await invoke('test:earnings:export', { from: null, to: null, path: csvPath });
  const csv = readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
  const rows = csv.trim().split('\r\n').map((r) => r.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
  const head = rows[0];
  const byCur = new Map();
  for (const r of rows.slice(1)) byCur.set(r[head.indexOf('Currency')], (byCur.get(r[head.indexOf('Currency')]) ?? 0) + Math.round(Number(r[head.indexOf('Net')]) * 100));
  checks.exportMatchesPage = ex.path === csvPath && ex.lines === rows.length - 1 && sum.currencies.every((c) => byCur.get(c.currency) === c.netMinor) && !/@/.test(csv);
  if (!checks.exportMatchesPage) notes.push(`export: ${JSON.stringify([...byCur])} lines ${ex.lines}/${rows.length - 1}`);

  // ---------- TASK-150: Projects shows every step and approval ----------
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${41230000 + i}` : `https://github.com/example/home/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  await invoke('test:demand:seed', { title: 'Home bills app', sources: [1, 2, 3, 4, 5].map((i) => src(i, i % 2 ? 'hn' : 'github', i === 1 ? 'I would pay for a home bills app for my family.' : `We need a bills app, item ${i}.`)) });
  await invoke('ideas:judge:now', undefined);
  const idea = await until(async () => (await invoke('ideas:list', undefined)).find((v) => v.title === 'Home bills app'));
  await invoke('ideas:decide', { id: idea.id, yes: true, note: 'worth a try', confirm: true });
  await win.evaluate(() => (location.hash = '#/projects'));
  const pcard = win.locator(`[data-testid="project-card"][data-idea="${idea.id}"]`);
  await pcard.waitFor();
  const stateOf = async (k) => pcard.locator(`[data-testid="project-step"][data-step="${k}"]`).getAttribute('data-state');
  const early = { plan: await stateOf('plan'), build: await stateOf('build') };
  await invoke('ideas:plan', { id: idea.id });
  await invoke('ideas:plan:decide', { id: idea.id, yes: true, note: null, confirm: true });
  await invoke('ideas:build', { id: idea.id, confirm: true });
  await until(async () => (await stateOf('build')) === 'done');
  await pcard.getByTestId('build-make').click();
  await until(async () => (await stateOf('made')) === 'done');
  const out = (await invoke('builds:list', undefined))[0].output;
  await invoke('builds:approve', { id: out.id });
  await until(async () => (await stateOf('brief-ok')) === 'done');
  const p = (await invoke('projects:list', undefined)).find((x) => x.ideaId === idea.id);
  await pcard.getByTestId('project-history-toggle').click();
  const hist = await pcard.getByTestId('project-history').innerText();
  const appr = await pcard.getByTestId('project-approvals').innerText();
  checks.projectShowsStepsAndApprovals =
    early.plan === 'waiting-owner' &&
    early.build === 'not-yet' &&
    p.steps.map((s) => s.key).join(',') === 'idea,plan,build,made,brief-ok,export,listing,draft,live-ok,live,share,earning' &&
    p.steps.find((s) => s.key === 'export').state === 'waiting-owner' &&
    p.steps.find((s) => s.key === 'listing').state === 'not-yet' &&
    p.approvals.map((a) => a.what).join(',') === 'Idea,Plan v1,Build brief (exact files)' &&
    /worth a try/.test(appr) &&
    /Approved plan v1/.test(hist) &&
    /Owner approved the build brief/.test(hist) &&
    (await pcard.getByTestId('build-card').count()) === 1;
  notes.push(`steps: ${p.steps.map((s) => `${s.key}=${s.state}`).join(' ')}`);

  const ov = await invoke('agents:overview', undefined);
  const accountant = ov.agents.find((a) => a.name === 'accountant');
  checks.accountantBuiltAndCounted = accountant?.notBuilt === null && accountant.tokensToday > 0;
  const act = (await invoke('activity:list', { limit: 80 })).entries;
  checks.activityLogged = act.some((e) => e.actor === 'accountant' && /Gumroad sales/.test(e.summary)) && act.some((e) => e.actor === 'accountant' && /Removed before reading: 1 EMAIL/.test(e.summary)) && act.some((e) => /Rejected a freelancer fee/.test(e.summary));
  if (!checks.activityLogged) notes.push(`activity: ${act.filter((e) => e.actor === "accountant" || e.actor === "owner").map((e) => e.summary).slice(0, 6).join(" | ")}`);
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
  gumroad.close();
  await sleep(1500);
  // After the app is closed, so no file is locked.
  try {
    const hits = [...filesHolding(userData, EMAIL), ...filesHolding(userData, 'ali.khan.lhr88@gmail.com')];
    checks.noBuyerOrClientEmailStored = hits.length === 0;
    if (hits.length) notes.push(`email found in: ${hits.join(', ')}`);
  } catch (e) {
    checks.noBuyerOrClientEmailStored = false;
    notes.push(`email scan: ${e}`);
  }
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
