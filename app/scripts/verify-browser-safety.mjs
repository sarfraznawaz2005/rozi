// Epic 6B (TASK-122, 123, 124): domain lists, blocked pages and money stops, human hand-off.
// Run: npx electron-vite build && node scripts/verify-browser-safety.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Uses the installed Google Chrome on a NEW profile
// under that temp folder (never the owner's own Chrome profile). Local test websites on 127.0.0.1 and a fake
// OpenAI-compatible model server: nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9383;
const userData = mkdtempSync(join(tmpdir(), 'rozi-browser-safety-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- another website: nothing may ever reach it ----------
let otherHits = 0;
const otherPaths = [];
const other = createServer((req, res) => {
  otherHits++;
  otherPaths.push(req.url);
  res.end('<h1>Other site</h1>');
});
await listenSafe(other);
const otherOrigin = `http://127.0.0.1:${other.address().port}`;

// ---------- the test website ----------
let valid = false;
let solved = false;
let bought = 0;
const site = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const signed = valid && (req.headers.cookie ?? '').includes('sid=ok');
  const html = (body, status = 200) => {
    res.statusCode = status;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>Test site</title></head><body>${body}</body></html>`);
  };
  if (u.pathname === '/login' && u.searchParams.get('owner') === '1') {
    valid = true;
    res.setHeader('set-cookie', 'sid=ok; Max-Age=86400; Path=/; SameSite=Lax');
    return html('<h1>Signed in. Close this window.</h1>');
  }
  if (u.pathname === '/login') return html('<h1>Sign in</h1><label>Password <input type="password"></label>');
  if (u.pathname === '/test/solve') {
    solved = true;
    return res.end('ok');
  }
  if (u.pathname === '/test/solved') return res.end(String(solved));
  if (u.pathname === '/bought') {
    bought++;
    return res.end('ok');
  }
  if (!signed) {
    res.statusCode = 302;
    res.setHeader('location', '/login');
    return res.end();
  }
  const P = '<p>Your gigs, orders and messages are listed on this page today.</p>';
  switch (u.pathname) {
    case '/account':
      return html(`<h1>Account</h1>${P}<a href="${otherOrigin}/offer">Partner offer</a> <a href="${otherOrigin}/popup" target="_blank">Partner window</a> <button onclick="window.open('${otherOrigin}/open')">Open partner</button> <button onclick="fetch('/bought')">Buy now</button>`);
    case '/redir':
      // An on-site address that sends the browser to another site.
      res.statusCode = 302;
      res.setHeader('location', `${otherOrigin}/redir`);
      return res.end();
    case '/captcha':
      // The owner presses "I am human" (here: the check script calls /test/solve); the page then goes on by itself.
      if (solved) {
        res.statusCode = 302;
        res.setHeader('location', '/account?after=captcha');
        return res.end();
      }
      return html(`<h1>Please verify you are human</h1><button onclick="fetch('/test/solve')">I am human</button><script>setInterval(async()=>{if((await (await fetch('/test/solved')).text())==='true')location='/account?after=captcha'},300)</script>`);
    case '/2fa':
      return html(`<h1>Check</h1>${P}<label>Code <input name="code" autocomplete="one-time-code"></label>`);
    case '/id':
      return html(`<h1>Account check</h1><p>To go on, verify your identity: upload your passport or CNIC.</p>`);
    case '/tax':
      return html(`<h1>Tax</h1><p>Complete your W-8BEN tax form before your first payout.</p>`);
    case '/payouts':
      return html(`<h1>Payouts</h1>${P}`);
    case '/card':
      return html(`<h1>Add funds</h1>${P}<label>Card number <input name="cardnumber" autocomplete="cc-number"></label>`);
    case '/checkout':
      return html(`<h1>Checkout</h1>${P}`);
    case '/danger-zone':
      return html(`<h1>Danger zone</h1>${P}`);
    case '/empty':
      return html('');
    case '/blocked':
      return html('<h1>Access denied</h1>', 403);
  }
  res.statusCode = 404;
  res.end();
});
await listenSafe(site);
const origin = `http://127.0.0.1:${site.address().port}`;

// ---------- the fake model ----------
let n = 0;
const chats = [];
const reply = (msg) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const call = (name, args) => reply({ role: 'assistant', content: null, tool_calls: [{ id: 't' + ++n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const done = (t = 'done') => reply({ role: 'assistant', content: t });
const S = 'test-site';
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(body);
    const tools = b.messages.filter((m) => m.role === 'tool').map((m) => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    const prompt = String(b.messages.find((m) => m.role === 'user')?.content ?? '');
    const last = tools.at(-1) ?? '';
    const ref = (role, name) => last.match(new RegExp(`${role} [\\\\"]*${name}[\\\\"]* \\[ref=(\\w+)\\]`))?.[1];
    let r;
    const casePath = prompt.match(/CASE:(\/[\w-]+)/)?.[1];
    if (casePath) r = tools.length ? done('stopped') : call('browser_open', { site: S, url: origin + casePath });
    else if (prompt.includes('NAV')) {
      r = [
        () => call('browser_open', { site: S, url: `${origin}/account` }),
        () => call('browser_snapshot', { site: S }),
        () => call('browser_click', { site: S, ref: ref('link', 'Partner offer') ?? 'e999', name: 'Partner offer' }),
        // Each snapshot differs a little: three identical calls would trip the loop breaker.
        () => call('browser_snapshot', { site: S, depth: 30 }),
        () => call('browser_click', { site: S, ref: ref('link', 'Partner window') ?? 'e999', name: 'Partner window' }),
        () => call('browser_snapshot', { site: S, depth: 31 }),
        () => call('browser_click', { site: S, ref: ref('button', 'Open partner') ?? 'e999', name: 'Open partner' }),
        // A saved file: the no-progress rule counts steps without one.
        () => call('browser_screenshot', { site: S, path: 'nav.png' }),
        () => call('browser_open', { site: S, url: `${otherOrigin}/offer` }),
        () => call('browser_open', { site: 'other-site', url: `${otherOrigin}/offer` }),
        () => call('browser_open', { site: S, url: `${origin}/redir` }),
        () => done('nav done'),
      ][tools.length]?.();
    } else if (prompt.includes('BUY')) {
      r = [
        () => call('browser_open', { site: S, url: `${origin}/account` }),
        () => call('browser_snapshot', { site: S }),
        () => call('browser_click', { site: S, ref: ref('button', 'Buy now') ?? 'e999', name: 'Buy now' }),
        () => done('buy done'),
      ][tools.length]?.();
    } else if (prompt.includes('RESUME')) {
      r = [() => call('browser_open', { site: S, url: `${origin}/captcha` }), () => call('browser_snapshot', { site: S }), () => done('resumed')][tools.length]?.();
    } else if (prompt.includes('AFTER-BLOCK')) {
      r = tools.length ? done('after block') : call('browser_open', { site: S, url: `${origin}/account` });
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
async function launch() {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.locator('h1').first().waitFor();
  await invoke('test:browser:site', { origin });
  await page.reload();
  await page.locator('h1').first().waitFor();
}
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
const waiting = async () => (await invoke('approvals:state', undefined)).waiting;
const TASK = (prompt, extra = {}) => ({ agent: 'publisher', title: 'Safety check', slot: 'main', system: 'You are a test agent.', prompt, toolNames: ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot'], sites: [S], maxSteps: 12, runTokens: 200000, ...extra });
/** Runs a task; says yes to tool approvals (in the UI) and answers hand-offs with `onHandoff`. */
async function run(prompt, onHandoff = async (it) => invoke('approvals:decide', { id: it.id, action: 'cannot', note: 'check script' }), extra = {}) {
  const id = (await invoke('test:agents:start', TASK(prompt, extra))).id;
  const seen = [];
  const stop = { done: false };
  const watcher = (async () => {
    while (!stop.done) {
      for (const it of (await waiting().catch(() => [])).filter((x) => x.source === 'browser' && !seen.some((s) => s.id === x.id))) {
        seen.push(it);
        await onHandoff(it);
      }
      await sleep(400);
    }
  })();
  const yes = [];
  try {
    for (let i = 0; i < 10; i++) {
      const v = await invoke('test:agents:wait', { id });
      if (v.status !== 'needs_approval') return { v, seen, yes };
      const item = await until(async () => (await waiting()).find((x) => x.ref === id && x.source === 'agent'));
      yes.push(item.calls?.[0]?.tool ?? item.title);
      await invoke('approvals:decide', { id: item.id, action: 'yes' });
    }
    throw new Error('too many approvals');
  } finally {
    stop.done = true;
    await watcher;
  }
}

try {
  await launch();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const profile = join((await invoke('test:browser:open', {})).profileRoot, S);
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-safety-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  // The owner signs in (normal Chrome, then the check).
  await invoke('browser:sites:signIn', { id: S });
  await sleep(3000);
  await invoke('test:browser:closeSignIn', { id: S });
  await until(async () => (await invoke('browser:sites:list', undefined)).find((s) => s.id === S)?.state === 'signed-in', 40000);
  notes.push(`profile ${profile}`);

  // ---------- TASK-122: navigation off the list is refused ----------
  let c0 = chats.length;
  const nav = await run('NAV: open the account page.');
  let bodies = chats.slice(c0).join('\n');
  // Count in the run's last model call only: each call repeats the earlier tool results.
  const lastCall = JSON.parse(chats.at(-1)).messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n');
  const jumps = lastCall.match(/tried to open 127\.0\.0\.1:\d+/g)?.length ?? 0;
  const jumpStopped = jumps >= 3; // the link, the target=_blank link, window.open
  const redirectBack = /went to another site/.test(bodies);
  const leaks = otherPaths.filter((x) => x !== '/redir');
  const addressRefused = /not on Test site's list/.test(bodies.replace(/tried to open[^.]*\./g, ''));
  const otherSiteRefused = /may use only test-site/.test(bodies);
  checks.offListNavigationRefused = nav.v.status === 'finished' && jumpStopped && addressRefused && otherSiteRefused && leaks.length === 0 && redirectBack && nav.yes.filter((t) => t === 'browser_click').length === 3;
  notes.push(`nav: ${nav.v.status}/${nav.v.stopReason}, jumps stopped ${jumps} (link, new-window link, window.open), address refused ${addressRefused}, other site id refused ${otherSiteRefused}, requests to the other site [${otherPaths.join(', ')}], redirect: back on the site ${redirectBack}; hand-offs [${nav.seen.map((x) => x.title).join('; ')}]`);
  // Known limit: Playwright does not see redirect hops, so a 302 to another site reaches it once; the page then goes back.
  if (otherPaths.includes('/redir')) notes.push('limit: the redirect hop reached the other site once (Playwright routes do not see redirects); Rozi then went back to the site');
  const noSites = await run('NOTHING', undefined, { sites: [] });
  checks.noSitesNoTools = noSites.v.status === 'finished' && !/browser_open/.test(JSON.stringify(JSON.parse(chats.at(-1)).tools ?? []));
  notes.push(`a task with no sites: ${noSites.v.status}, page tools offered ${/browser_open/.test(JSON.stringify(JSON.parse(chats.at(-1)).tools ?? []))}`);

  // ---------- TASK-123: each case stops the agent and elevates ----------
  const CASES = [
    ['/login', 'sign-in page'],
    ['/captcha', 'captcha'],
    ['/2fa', 'two-step'],
    ['/id', 'identity'],
    ['/tax', 'tax form'],
    ['/payouts', 'bank, payout'],
    ['/card', 'card or bank field'],
    ['/checkout', 'a purchase'],
    ['/danger-zone', "site's rules"],
    ['/empty', 'cannot read'],
  ];
  const caseOk = [];
  const before = (await invoke('test:notify:sent', {})).length;
  for (const [path, word] of CASES) {
    c0 = chats.length;
    const r = await run(`CASE:${path}`);
    bodies = chats.slice(c0).join('\n');
    const it = r.seen[0];
    const ok = r.v.status === 'finished' && r.seen.length === 1 && it.title.includes(word) && /could not do it/.test(bodies);
    caseOk.push(ok);
    notes.push(`${path}: ${ok ? 'stopped' : 'NOT stopped'}: ${it?.title ?? 'no card'} (${r.v.status})`);
  }
  const sent = (await invoke('test:notify:sent', {})).slice(before);
  const notified = sent.filter((x) => /needs you/i.test(x.title + x.body)).length;
  // A "Buy now" click stops before the click.
  c0 = chats.length;
  const buy = await run('BUY: open the account page.');
  bodies = chats.slice(c0).join('\n');
  const buyStopped = buy.seen.length === 1 && buy.seen[0].title.includes('a purchase') && bought === 0;
  checks.eachStopElevates = caseOk.every(Boolean) && buyStopped && notified >= CASES.length;
  notes.push(`Buy now: hand-off ${buy.seen[0]?.title ?? 'none'}, server purchases ${bought}; notifications for cards ${notified}`);

  // A block is a stop signal: no hand-off wait; the site stays stopped until the owner checks it.
  c0 = chats.length;
  const blk = await run('CASE:/blocked', async () => {});
  bodies = chats.slice(c0).join('\n');
  const blockStop = /STOP: Test site blocked Rozi/.test(bodies) && blk.v.status === 'finished';
  c0 = chats.length;
  await run('AFTER-BLOCK', async () => {});
  const stillStopped = /blocked Rozi earlier/.test(chats.slice(c0).join('\n'));
  const card = (await waiting()).find((x) => x.source === 'browser');
  await invoke('approvals:decide', { id: card.id, action: 'done' });
  await invoke('browser:sites:check', { id: S });
  c0 = chats.length;
  await run('AFTER-BLOCK', async () => {});
  const after = chats.slice(c0).join('\n');
  // The open went through: its result has the /account address and no error.
  const freeAgain = !/blocked Rozi/.test(after) && /127\.0\.0\.1:\d+\/account/.test(after) && !/ok[\\"]*:false/.test(after);
  checks.blockIsStopSignal = blockStop && stillStopped && !!card && freeAgain;
  notes.push(`block: stop ${blockStop}, next run refused ${stillStopped}, card ${card?.title}, after Check free ${freeAgain}`);

  // ---------- TASK-124: a captcha page pauses and resumes after the owner acts ----------
  c0 = chats.length;
  solved = false;
  let doneRefused = '';
  let cardShown = false;
  const resume = await run('RESUME', async (it) => {
    // The owner sees the card on the Needs You page and presses Done too early: the card stays.
    await go('#/needs-you');
    const cardEl = page.locator(`[data-testid="needs-you-item"][data-item="${it.id}"]`);
    await cardEl.waitFor({ timeout: 15000 }).catch(async (e) => {
      console.error('DEBUG needs-you', page.url(), await page.locator('[data-testid="needs-you-item"]').evaluateAll((l) => l.map((x) => x.getAttribute('data-item'))), (await page.locator('main').innerText()).slice(0, 800));
      throw e;
    });
    cardShown = (await cardEl.getByTestId('needs-you-steps').textContent()).includes('window is in front');
    await cardEl.getByTestId('needs-you-done-continue').click();
    doneRefused = (await cardEl.getByTestId('approval-error').textContent({ timeout: 10000 }).catch(() => '')) ?? '';
    // The owner presses "I am human" in the window; the page goes on by itself and Rozi sees it.
    await fetch(`${origin}/test/solve`);
    await until(async () => !(await waiting()).some((x) => x.id === it.id), 30000);
  });
  bodies = chats.slice(c0).join('\n');
  const resumed = resume.v.status === 'finished' && /owner finished it/.test(bodies) && /after=captcha/.test(bodies) && /Account/.test(bodies);
  checks.captchaPausesAndResumes = resume.seen.length === 1 && resume.seen[0].title.includes('captcha') && cardShown && /still shows a captcha/.test(doneRefused) && resumed;
  if (!resumed) notes.push(`captcha debug: finished-it ${/owner finished it/.test(bodies)}, after ${/after=captcha/.test(bodies)}, Account ${/Account/.test(bodies)}; tools: ${chats.slice(c0).map((c) => JSON.parse(c).messages.filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 300))).at(-1)}`);
  notes.push(`captcha hand-offs: [${resume.seen.map((x) => x.title).join('; ')}]`);
  notes.push(`captcha: card ${resume.seen[0]?.title}, early Done refused "${doneRefused.slice(0, 80)}", resumed ${resumed} (${resume.v.status})`);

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
  other.close();
  model.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
