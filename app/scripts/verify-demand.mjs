// Epic 7B (TASK-133, 130, 131, 132): evidence store, demand tools, paste box and Demand Scout, in the dev build.
// Run: npx electron-vite build && node scripts/verify-demand.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Fake Hacker News and GitHub services, a local Atom
// page and a fake OpenAI-compatible model, all on 127.0.0.1. Nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9387;
const userData = mkdtempSync(join(tmpdir(), 'rozi-demand-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const json = (res, v) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(v));
};
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();

// ---------- fake Hacker News (Algolia shape) ----------
const hnCalls = [];
const hn = createServer((req, res) => {
  hnCalls.push({ at: Date.now(), url: req.url });
  json(res, {
    hits: [
      { objectID: '4101', title: 'Ask HN: Simple offline invoice app for small shops?', story_text: 'My father runs a shop. I would happily pay $10 a month for a simple invoice tool that works offline and prints in Urdu.', points: 41, num_comments: 17, author: 'shopkid', created_at: iso(3) },
      { objectID: '4102', title: 'Old thread', story_text: 'This is from long ago and must be dropped by the date window.', points: 900, num_comments: 300, author: 'oldie', created_at: iso(400) },
    ],
  });
});
await listenSafe(hn);
const hnOrigin = `http://127.0.0.1:${hn.address().port}`;

// ---------- fake GitHub search ----------
const ghCalls = [];
const gh = createServer((req, res) => {
  ghCalls.push({ at: Date.now(), url: req.url, accept: req.headers.accept });
  json(res, { items: [{ id: 9901, title: 'Export invoices to Excel', body: 'Our shop needs to export every invoice to Excel at the end of the month. Please add this.', html_url: 'https://github.com/example/invoices/issues/12', user: { login: 'ghuser' }, created_at: iso(5), reactions: { total_count: 23 }, comments: 6 }] });
});
await listenSafe(gh);
const ghOrigin = `http://127.0.0.1:${gh.address().port}`;

// ---------- a local Atom page (arXiv-like) ----------
const site = createServer((req, res) => {
  res.setHeader('content-type', 'application/atom+xml; charset=utf-8');
  res.end('<?xml version="1.0"?><feed><entry><title>Offline billing for micro shops</title><summary>Small shops in South Asia keep paper invoices because billing apps need internet.</summary><published>2026-11-28T00:00:00Z</published></entry></feed>');
});
await listenSafe(site);
const origin = `http://127.0.0.1:${site.address().port}`;

// ---------- fake model ----------
let n = 0;
const chats = [];
const reply = (msg) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const call = (name, args) => reply({ role: 'assistant', content: null, tool_calls: [{ id: 't' + ++n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const done = (t = 'done') => reply({ role: 'assistant', content: t });
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(body);
    const tools = b.messages.filter((m) => m.role === 'tool');
    const all = tools.map((m) => String(m.content)).join('\n');
    const pasteRef = /paste:[0-9a-f-]{36}/.exec(all)?.[0] ?? 'paste:none';
    const steps = [
      () => call('hn_search', { query: 'offline invoice', days: 30 }),
      () => call('github_search', { query: 'export invoices', days: 30 }),
      () => call('github_search', { query: 'invoice excel', days: 14 }),
      () => call('read_pastes', {}),
      () => call('web_read', { url: 'https://www.reddit.com/r/smallbusiness/' }),
      () => call('web_read', { url: `${origin}/atom` }),
      () =>
        call('submit_demand', {
          title: 'Offline invoice tool for small shops',
          need: 'Shop owners want simple invoices that work offline, print in Urdu and export to Excel.',
          who: 'Small shop owners',
          payHint: 'yes',
          needsAiImages: false,
          evidence: [
            { ref: 'hn:4101', quote: 'I would happily pay $10 a month for a simple invoice tool that works offline' },
            { ref: 'gh:9901', quote: 'Our shop needs to export every invoice to Excel at the end of the month.' },
            { ref: pasteRef, quote: 'I need a simple stock and invoice register for my kiryana shop' },
            { ref: `${origin}/atom`, quote: 'Small shops in South Asia keep paper invoices because billing apps need internet.' },
            { ref: 'hn:4101', quote: 'MADE-UP: I will pay $500 for any invoice app today, guaranteed.' },
          ],
        }),
      () => call('submit_demand', { title: 'Made-up need', need: 'Nobody asked for this at all.', who: 'Nobody', payHint: 'yes', needsAiImages: false, evidence: [{ ref: 'hn:4101', quote: 'Everyone wants a crypto robot that prints money every day.' }] }),
      () => done('scout done'),
    ];
    res.end(JSON.stringify(String(b.messages[0]?.content ?? '').includes("Rozi's Demand Scout") ? (steps[tools.length]?.() ?? done()) : done()));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- the app ----------
let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 90000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(300);
  }
}
const toolTexts = () => chats.flatMap((c) => JSON.parse(c).messages.filter((m) => m.role === 'tool')).map((m) => String(m.content));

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
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-demand-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('test:demand:bases', { hn: hnOrigin, github: ghOrigin });
  await invoke('test:web:allowLocal', { origin });
  await win.reload();
  await win.locator('main h1').first().waitFor();

  // ---------- TASK-131: the owner pastes a post on the Ideas page ----------
  await win.evaluate(() => (location.hash = '#/ideas'));
  await win.getByTestId('paste-box').waitFor();
  await sleep(1500);
  const PASTE = 'I need a simple stock and invoice register for my kiryana shop in Lahore. Will pay Rs 3000 if it works without internet. Join our WhatsApp group and pay a Rs 500 registration fee to get more such work.';
  await win.getByTestId('paste-url').fill('https://www.reddit.com/r/pakistan/comments/abc123/');
  await win.getByTestId('paste-text').fill(PASTE);
  await sleep(500);
  if ((await win.getByTestId('paste-text').inputValue()) !== PASTE) notes.push('paste text was reset before save');
  const liveWarn = await win.getByTestId('paste-scam').count();
  await win.getByTestId('paste-save').click();
  await until(async () => (await win.getByTestId('paste-item').count()) === 1);
  const [paste] = await invoke('evidence:pastes', undefined);
  const badge = (await win.getByTestId('paste-item').first().textContent()) ?? '';
  checks.pasteBecomesOwnerPasteEvidence = paste.from === 'reddit' && paste.text === PASTE && paste.warnings.length > 0 && liveWarn === 1 && /Owner paste/.test(badge);
  notes.push(`paste: from ${paste.from}, ${paste.warnings.length} Scam Guard warning(s): ${paste.warnings.join(' | ').slice(0, 160)}`);

  // ---------- TASK-132 + 130: the Demand Scout from the page ----------
  await win.getByTestId('scout-topics').fill('invoices for small shops');
  await win.getByTestId('scout-topics-save').click();
  await win.getByTestId('scout-now').click();
  await until(async () => (await win.getByTestId('demand-item').count()) > 0, 150000);
  await sleep(1500);
  const items = await invoke('evidence:demand', undefined);
  const it = items[0];
  const kinds = [...new Set(it.evidence.map((e) => e.kind))].sort();
  checks.runStoresCitedDemandItems = items.length === 1 && it.title === 'Offline invoice tool for small shops' && it.evidence.length === 4 && kinds.join(',') === 'github,hn,owner_paste,web' && it.authors >= 3 && it.evidence.every((e) => e.capturedAt) && (await win.getByTestId('demand-quote').count()) === 4;
  notes.push(`item: "${it?.title}", ${it?.evidence.length} quotes from ${kinds.join(', ')}, ${it?.authors} authors, ${it?.sources} sources`);
  const madeUp = toolTexts().find((t) => /MADE-UP/.test(t) && /Not used/.test(t)) ?? '';
  const refused = toolTexts().find((t) => /Not stored: no quote was found/.test(t)) ?? '';
  checks.madeUpQuoteRejected = !!madeUp && !!refused && !it.evidence.some((e) => /MADE-UP/.test(e.quote)) && !items.some((x) => x.title === 'Made-up need');
  notes.push(`made-up quote: ${madeUp ? 'dropped' : 'NOT dropped'}; item with only a made-up quote: ${refused ? 'not stored' : 'STORED'}`);

  const hnHit = toolTexts().find((t) => /hn:4101/.test(t)) ?? '';
  const gap = ghCalls.length >= 2 ? ghCalls[1].at - ghCalls[0].at : 0;
  checks.datedResultsWithinRateLimits = /\\?"date\\?":\s*\\?"20\d\d-/.test(hnHit) && !/hn:4102/.test(hnHit) && /droppedOutsideWindow/.test(hnHit) && ghCalls.length === 2 && gap >= 6000 && /vnd\.github/.test(ghCalls[0].accept ?? '') && /created_at_i%3E|created_at_i>/.test(hnCalls[0].url);
  notes.push(`HN: dated hit kept, old hit dropped ${!/hn:4102/.test(hnHit)}; GitHub calls ${ghCalls.length}, gap ${(gap / 1000).toFixed(1)} s (limit 6.5 s)`);
  const reddit = toolTexts().find((t) => /does not read this site/.test(t)) ?? '';
  const atom = toolTexts().find((t) => /Offline billing for micro shops/.test(t)) ?? '';
  checks.bannedSiteRefusedAtomRead = /Reddit/.test(reddit) && !!atom;
  notes.push(`reddit read: "${reddit.replace(/\s+/g, ' ').slice(0, 140)}"; Atom page read ${!!atom}`);
  const wrapped = toolTexts().filter((t) => /hn:4101|gh:9901|paste:/.test(t)).every((t) => /untrusted-content/.test(t) || /Stored|Not stored/.test(t));
  checks.sourcesWrappedUntrusted = wrapped;

  // ---------- TASK-132: the schedule job ----------
  const zone = (await invoke('schedules:zone', undefined)).timeZone;
  const sch = await invoke('schedules:save', { name: 'Demand Scout', job: 'demand-scout', time: '05:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone: zone, missedPolicy: 'ask' });
  await invoke('test:schedule:backdate', { id: sch.id, minutes: 1 });
  await invoke('test:schedule:resume', undefined);
  const slot = await until(async () => (await invoke('schedules:state', undefined)).asking.find((s) => s.scheduleId === sch.id));
  await invoke('schedules:slot:run', { id: slot.id });
  const fin = await until(async () => (await invoke('schedules:state', undefined)).recent.find((s) => s.id === slot.id && s.state !== 'running' && s.state !== 'asking'), 150000);
  checks.scheduledJobRuns = fin.state === 'done' && /Demand Scout: finished.*1 demand item\(s\) stored/.test(String(fin.result));
  notes.push(`schedule slot ${fin.state}: ${fin.result}`);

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
  await sleep(1500);
  for (const s of [hn, gh, site, model]) s.close();
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
