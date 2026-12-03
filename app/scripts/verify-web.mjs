// Epic 6C (TASK-120, 121): page reading and web search, in the dev build.
// Run: npx electron-vite build && node scripts/verify-web.mjs
//      node scripts/verify-web.mjs --real-search   (also one real Tavily search: the owner types the key in the app)
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Local test pages on 127.0.0.1, a fake OpenAI-compatible
// model and a fake search service. Without --real-search nothing leaves the PC. With it, one search goes to Tavily.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9384;
const REAL = process.argv.includes('--real-search');
const userData = mkdtempSync(join(tmpdir(), 'rozi-web-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- test pages ----------
const FILLER = 'Sellers keep their payout records for tax time and compare fees before they pick a method. '.repeat(5);
const site = createServer((req, res) => {
  const html = (b) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(b);
  };
  if (req.url === '/article')
    return html(`<html><head><title>Payout guide</title></head><body><nav>Home Menu Login</nav><article><h1>How payouts work</h1><p>ARTICLE-MARK-7741: sellers in Pakistan get paid by bank transfer after a 14 day hold. ${FILLER}</p><h2>Steps</h2><ul><li>Add a bank account.</li><li>Wait for the first sale.</li></ul><script>window.BAD=1</script><img src="banner.png" alt="BANNER-IMG"></article><footer>FOOTER-MARK</footer></body></html>`);
  if (req.url === '/spa')
    // The text exists only after JavaScript runs.
    return html(`<html><head><title>Shop app</title></head><body><div id="root"></div><noscript>Enable JavaScript to run this app.</noscript><script>document.getElementById('root').innerHTML = '<article><h1>Rendered page</h1><p>SPA-MARK-3310: this text was written by JavaScript. ${FILLER}</p></article>'</script></body></html>`);
  res.statusCode = 404;
  res.end();
});
await listenSafe(site);
const origin = `http://127.0.0.1:${site.address().port}`;

// ---------- fake search service (Tavily's shape) ----------
const searchCalls = [];
const fakeSearch = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    searchCalls.push({ auth: req.headers.authorization ?? '', body });
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer tvly-fake-key-5512') {
      res.statusCode = 401;
      return res.end('{"detail":{"error":"Unauthorized"}}');
    }
    res.end(JSON.stringify({ results: [{ title: 'SEARCH-MARK result', url: 'https://example.org/payouts', content: 'How to get paid in Pakistan.' }] }));
  });
});
await listenSafe(fakeSearch);
const fakeSearchUrl = `http://127.0.0.1:${fakeSearch.address().port}/search`;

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
    const prompt = String(b.messages.find((m) => m.role === 'user')?.content ?? '');
    let r;
    if (prompt.includes('READ')) {
      r = [
        () => call('web_read', { url: `${origin}/article` }),
        () => call('web_read', { url: `${origin}/spa` }),
        () => call('web_read', { url: 'http://192.168.1.1/admin' }),
        () => call('web_read', { url: 'file:///C:/Windows/win.ini' }),
        () => done('read done'),
      ][tools.length]?.();
    } else if (prompt.includes('SEARCH')) {
      r = tools.length ? done('search done') : call('web_search', { query: 'payout methods Pakistan freelancers', max: 3 });
    }
    res.end(JSON.stringify(r ?? done()));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- the app ----------
let child;
let browser;
let page;
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(300);
  }
}
const go = async (hash) => {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.locator('main h1').first().waitFor();
  await sleep(400);
};
const TASK = (prompt) => ({ agent: 'publisher', title: 'Web check', slot: 'main', system: 'You are a test agent.', prompt, toolNames: ['web_read', 'web_search'], maxSteps: 10, runTokens: 200000 });
const lastTools = () => JSON.parse(chats.at(-1)).messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
/** A file Chromium holds open is skipped (it is a cache or lock, not Rozi's data). */
const readSafe = (f) => {
  try {
    return readFileSync(f);
  } catch {
    return Buffer.alloc(0);
  }
};
function files(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && statSync(p).size < 50_000_000) out.push(p);
    }
  };
  walk(dir);
  return out;
}

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-web-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('test:web:allowLocal', { origin });
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-120: article pages become clean Markdown ----------
  const r1 = (await invoke('test:agents:start', TASK('READ the pages.'))).id;
  const v1 = await invoke('test:agents:wait', { id: r1 });
  const [art, spa, lan, file] = lastTools();
  const clean = /# How payouts work/.test(art) && /ARTICLE-MARK-7741/.test(art) && /##\s+Steps/.test(art) && /-\s+Add a bank account/.test(art) && !/BANNER-IMG|FOOTER-MARK|window\.BAD|Menu Login/.test(art);
  const wrapped = /untrusted-content/.test(art) && /web:127\.0\.0\.1/.test(art);
  checks.articleBecomesMarkdown = v1.status === 'finished' && clean && wrapped;
  notes.push(`article: ${clean ? 'clean Markdown' : 'NOT clean'}, untrusted wrap ${wrapped}: ${art.replace(/\s+/g, ' ').slice(140, 400)}`);
  const rendered = /SPA-MARK-3310/.test(spa) && /rendered[\\"]*:\s*true/.test(spa);
  checks.javascriptPageRendered = rendered;
  notes.push(`JavaScript page: ${rendered ? 'rendered in a headless browser' : 'NOT rendered'}: ${spa.replace(/\s+/g, ' ').slice(140, 360)}`);
  checks.privateAndFileRefused = /only public web pages/.test(lan) && /Only http and https/.test(file);
  notes.push(`LAN: ${lan.slice(0, 160)} | file: ${file.slice(0, 120)}`);

  // ---------- TASK-121: search fails clearly without a key; works with one ----------
  await invoke('test:web:tavily', { url: fakeSearchUrl });
  const r2 = (await invoke('test:agents:start', TASK('SEARCH without a key.'))).id;
  await invoke('test:agents:wait', { id: r2 });
  const noKey = lastTools()[0] ?? '';
  const failsClearly = /Web search is not set up/.test(noKey) && searchCalls.length === 0;
  // The owner sets the key on the Settings page (the fake service's key).
  await go('#/settings');
  const sec = page.locator('text=Web search').first();
  await sec.scrollIntoViewIfNeeded();
  await page.getByRole('radio', { name: 'Tavily key' }).or(page.getByRole('button', { name: 'Tavily key' })).first().click();
  await page.getByTestId('search-key').fill('tvly-fake-key-5512');
  await page.getByTestId('search-save').click();
  await until(async () => (await invoke('web:search:get', undefined)).hasKey);
  await page.getByTestId('search-test').click();
  const testText = await page.getByTestId('search-test-result').textContent({ timeout: 20000 });
  const r3 = (await invoke('test:agents:start', TASK('SEARCH with a key.'))).id;
  const v3 = await invoke('test:agents:wait', { id: r3 });
  const withKey = lastTools()[0] ?? '';
  const works = v3.status === 'finished' && /SEARCH-MARK result/.test(withKey) && /untrusted-content/.test(withKey) && /It works: 1 results/.test(testText ?? '');
  const view = await invoke('web:search:get', undefined);
  checks.searchFailsWithoutKeyWorksWithKey = failsClearly && works && searchCalls.every((c) => !c.body.includes('tvly-fake'));
  notes.push(`no key: "${noKey.slice(0, 140)}"; with key: test button "${testText}", agent got results ${/SEARCH-MARK/.test(withKey)}; used today ${view.usedToday}/${view.dailyLimit}`);

  // The key is sealed: not in the database file, the logs, or the page.
  await sleep(1500);
  const hits = files(userData).filter((f) => !/[\\/](Cache|Code Cache|GPUCache|DawnGraphiteCache|DawnWebGPUCache|GrShaderCache|ShaderCache)[\\/]/.test(f) && readSafe(f).includes('tvly-fake-key-5512'));
  checks.keySealed = hits.length === 0 && !JSON.stringify(view).includes('tvly-fake');
  notes.push(`plain key found in ${hits.length} files${hits.length ? `: ${hits.slice(0, 3).join(', ')}` : ''}`);

  // ---------- optional: one real Tavily search with the owner's key ----------
  if (REAL) {
    await invoke('test:web:tavily', { url: null });
    await invoke('web:search:save', { provider: 'tavily', apiKey: '' });
    await page.bringToFront();
    await go('#/settings');
    await page.locator('text=Web search').first().scrollIntoViewIfNeeded();
    console.log('\n>>> OWNER: in the Rozi window, Settings, Web search: choose "Tavily key", paste your key, press Save. Waiting up to 10 minutes...\n');
    await until(async () => (await invoke('web:search:get', undefined)).hasKey, 600_000);
    const r = await invoke('web:search:test', undefined);
    checks.realSearchWithOwnerKey = r.ok && r.count > 0;
    notes.push(`real Tavily search: ok ${r.ok}, ${r.count} results${r.error ? `, error: ${r.error}` : ''}`);
    // The temp folder (with the sealed key) is deleted below.
    await invoke('web:search:save', { provider: null, apiKey: '' });
  }

  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ran = false;
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
  site.close();
  fakeSearch.close();
  model.close();
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
