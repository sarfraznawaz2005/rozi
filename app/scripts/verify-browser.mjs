// Epic 6A (TASK-117, 118, 119, 125): browser manager, owner sign-in flow, page tools, profile protection.
// Run: npx electron-vite build && node scripts/verify-browser.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Uses the installed Google Chrome on a NEW profile
// under that temp folder (never the owner's own Chrome profile). A local test website on 127.0.0.1 and a fake
// OpenAI-compatible model server: nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9382;
const userData = mkdtempSync(join(tmpdir(), 'rozi-browser-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- the test website ----------
const CANARY = 'rozi-canary-cookie-7f3a9c2e51';
// A saved password with characters YAML quotes or escapes. PW_MARK is its plain middle, for searching.
const PW_MARK = '4b81d0qz';
const PW_CANARY = `pw"x:${PW_MARK}#\\q`;
const CONTROL = 'CTRL-PAGE-5521';
let valid = false;
let clicks = 0;
const clicked = [];
const site = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const signed = valid && (req.headers.cookie ?? '').includes(`sid=${CANARY}`);
  const html = (body) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>Test site</title></head><body>${body}</body></html>`);
  };
  if (u.pathname === '/login' && u.searchParams.get('owner') === '1') {
    // The owner "signs in": a persistent session cookie (Max-Age), as real sites set.
    valid = true;
    res.setHeader('set-cookie', `sid=${CANARY}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax`);
    return html('<h1>Signed in. Close this window.</h1>');
  }
  if (u.pathname === '/login') return html('<h1>Sign in</h1><form><label>Email <input name="email"></label><label>Password <input type="password" name="pw"></label><button>Sign in</button></form>');
  if (u.pathname === '/clicked' && req.method === 'POST') {
    clicks++;
    clicked.push(u.searchParams.get('b'));
    return res.end('ok');
  }
  if (u.pathname === '/test/logout') {
    valid = false;
    return res.end('ok');
  }
  if (!signed) {
    res.statusCode = 302;
    res.setHeader('location', '/login?next=' + encodeURIComponent(u.pathname));
    return res.end();
  }
  if (u.pathname === '/account')
    return html(`<h1>Account ${CONTROL}</h1><section><h2>Draft 1</h2><button onclick="fetch('/clicked?b=1',{method:'POST'}).then(()=>{document.querySelector('h1').textContent='Saved'})">Save draft</button></section><section><h2>Draft 2</h2><button onclick="fetch('/clicked?b=2',{method:'POST'})">Save draft</button></section><label>Title <input name="title"></label><a href="/settings">Settings</a>`);
  if (u.pathname === '/settings') return html(`<h1>Settings</h1><label>Password <input type="password" name="pw" value="${PW_CANARY.replaceAll('"', '&quot;')}"></label><button>Change</button>`);
  res.statusCode = 404;
  res.end();
});
await listenSafe(site);
const origin = `http://127.0.0.1:${site.address().port}`;

// ---------- the fake model: it reads the snapshot and uses the refs it finds ----------
let n = 0;
const chats = [];
const reply = (msg) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const call = (name, args) => reply({ role: 'assistant', content: null, tool_calls: [{ id: 't' + ++n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const done = (t = 'done') => reply({ role: 'assistant', content: t });
const S = 'test-site';
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(body);
    const tools = b.messages.filter((m) => m.role === 'tool').map((m) => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    const prompt = String(b.messages.find((m) => m.role === 'user')?.content ?? '');
    const last = tools.at(-1) ?? '';
    // The snapshot sits in JSON inside JSON: quotes come with one or more backslashes.
    const ref = (role, name) => last.match(new RegExp(`${role} [\\\\"]*${name}[\\\\"]* \\[ref=(\\w+)\\]`))?.[1];
    let r;
    if (prompt.includes('READ-CLICK')) {
      r = [
        () => call('browser_open', { site: S, url: `${origin}/account` }),
        () => call('browser_snapshot', { site: S }),
        () => call('browser_click', { site: S, ref: ref('button', 'Save draft') ?? 'e999', name: 'Save draft' }),
        // A saved file early: the no-progress rule counts steps without one.
        () => call('browser_screenshot', { site: S, path: 'page.png' }),
        // 6B: /settings has a password field, so the open stops and hands the page to the owner (here: "Cannot do").
        // The type below still tries the field by its name: the host refuses a password field on its own too.
        () => call('browser_open', { site: S, url: `${origin}/settings` }),
        () => call('browser_type', { site: S, ref: ref('textbox', 'Password') ?? 'e999', name: 'Password', text: 'agent-typed-this' }),
        () => call('browser_open', { site: S, url: 'https://example.com/' }),
        () => done('read and clicked'),
      ][tools.length]?.();
    } else if (prompt.includes('SIGNED-OUT')) {
      r = tools.length ? done('stopped') : call('browser_snapshot', { site: S });
    } else if (prompt.includes('STOP-ALL')) {
      if (tools.length === 1) await sleep(25_000); // the run is busy while the browser is open
      r = tools.length ? done('late') : call('browser_open', { site: S, url: `${origin}/account` });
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
  browser = undefined;
  page = undefined;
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
async function close() {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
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
const siteRow = () => page.locator('[data-testid="website-row"][data-site="test-site"]');
const siteState = async () => (await invoke('browser:sites:list', undefined)).find((s) => s.id === S);
/** Chrome processes on the test profile, with their command lines (PowerShell, read only). */
function chromeOn(profile) {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${profile.replaceAll("'", "''")}*' } | ForEach-Object { $_.CommandLine }`;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean);
}
/** Every file under a folder (no links followed). */
function files(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}
const TASK = (prompt) => ({ agent: 'publisher', title: 'Browser check', slot: 'main', system: 'You are a test agent.', prompt, toolNames: ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot'], sites: [S], maxSteps: 14, runTokens: 200000 });
/** Runs a task to its end; every page action that waits for the owner gets Yes on the Approvals page. */
/** Epic 6B: a page with a password field is a sign-in page; the agent stops and the owner gets it. Here the owner says "Cannot do". */
const handoffs = [];
async function answerHandoffs(stop) {
  while (!stop.done) {
    const st = await invoke('approvals:state', undefined).catch(() => null);
    for (const it of st?.waiting.filter((x) => x.source === 'browser') ?? []) {
      handoffs.push(it.title);
      await invoke('approvals:decide', { id: it.id, action: 'cannot', note: 'check script' }).catch(() => {});
    }
    await sleep(500);
  }
}
async function drive(id, yes = []) {
  const stop = { done: false };
  void answerHandoffs(stop);
  try {
    return await driveInner(id, yes);
  } finally {
    stop.done = true;
  }
}
async function driveInner(id, yes) {
  for (let i = 0; i < 10; i++) {
    const v = await invoke('test:agents:wait', { id });
    if (v.status !== 'needs_approval') return v;
    const item = await until(async () => (await invoke('approvals:state', undefined)).waiting.find((x) => x.ref === id));
    yes.push(item.calls?.[0]?.tool ?? item.title);
    await go('#/approvals');
    const card = page.locator(`[data-testid="approval-item"][data-item="${item.id}"]`);
    await card.getByTestId('approval-yes').click();
    await until(async () => !(await invoke('approvals:state', undefined)).waiting.find((x) => x.id === item.id));
    await sleep(500);
  }
  throw new Error('too many approvals');
}

let profile = '';
try {
  await launch();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  profile = join((await invoke('test:browser:open', {})).profileRoot, S);
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-118: owner sign-in in normal Chrome (no debug switches), then the profile under Playwright ----------
  await go('#/credentials');
  await siteRow().waitFor();
  const before = await siteRow().getByTestId('website-state').getAttribute('data-state');
  await siteRow().getByTestId('website-signin').click();
  await until(async () => (await siteState()).state === 'signing-in');
  await until(async () => chromeOn(profile).length > 0, 20000);
  await sleep(3000); // the sign-in page sets the session
  const signInProcs = chromeOn(profile);
  const noDebug = signInProcs.every((c) => !/remote-debugging|enable-automation|--headless/.test(c));
  const agentBlocked = await invoke('browser:sites:check', { id: S }).then(() => 'allowed', (e) => String(e.message ?? e));
  // The owner closes the window (the same message as the close button).
  await invoke('test:browser:closeSignIn', { id: S });
  await until(async () => (await siteState()).state === 'signed-in', 40000);
  await siteRow().locator('[data-state="signed-in"]').waitFor();
  const afterSignIn = await siteState();
  const cookieFile = existsSync(join(profile, 'Default', 'Network', 'Cookies'));
  notes.push(`sign-in: before "${before}", ${signInProcs.length} chrome processes, no debug switches ${noDebug}, check during sign-in "${agentBlocked.slice(-90)}", after: ${afterSignIn.state} (${afterSignIn.channel}), profile cookie file ${cookieFile}`);

  // Restart Rozi: the site is still signed in; "Check" opens the profile under Playwright and sees the account.
  await close();
  await launch();
  await go('#/credentials');
  await siteRow().waitFor();
  await siteRow().getByTestId('website-check').click();
  await until(async () => (await siteState()).checkedAt !== afterSignIn.checkedAt, 40000);
  const afterRestart = await siteState();
  // The AI key is saved now, after the forced restart (a key saved right before a forced kill can be lost).
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-browser-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  checks.staysSignedIn = before === 'unknown' && noDebug && /signing in/.test(agentBlocked) && afterSignIn.state === 'signed-in' && afterSignIn.channel === 'chrome' && cookieFile && afterRestart.state === 'signed-in' && (await siteRow().locator('[data-state="signed-in"]').count()) === 1;
  notes.push(`restart + Check: ${afterRestart.state}, checked ${afterRestart.checkedAt}`);

  // ---------- TASK-117: each site opens its own saved profile ----------
  // ---------- TASK-119: the agent reads the page and clicks by ref ----------
  const yes = [];
  const r1 = (await invoke('test:agents:start', TASK('READ-CLICK: open the account page, save the draft.'))).id;
  await until(async () => chromeOn(profile).length > 0, 30000).catch(async (e) => {
    console.error('DEBUG run', JSON.stringify(await invoke('test:agents:get', { id: r1 })), 'chats', chats.length, chats.at(-1)?.slice(-1500));
    throw e;
  });
  const procs = chromeOn(profile);
  const ownProfile = procs.length > 0 && procs.every((c) => c.includes(`--user-data-dir=${profile}`) || c.includes(`--user-data-dir="${profile}"`));
  const pipeOnly = procs.some((c) => c.includes('--remote-debugging-pipe')) && procs.every((c) => !/--remote-debugging-port/.test(c));
  const v1 = await drive(r1, yes);
  const bodies = chats.join('\n');
  if (process.env.ROZI_CHECK_DUMP) (await import('node:fs')).writeFileSync(process.env.ROZI_CHECK_DUMP, bodies);
  // Two buttons have the name "Save draft": finding by name refuses, so only the ref can click the first one.
  const byRef = /by[\\"]*:[\\"]*ref/.test(bodies) && !/by[\\"]*:[\\"]*name/.test(bodies);
  const snapSeen = bodies.includes(`Account ${CONTROL}`) && /Save draft[\\"]* \[ref=(?:f\d+)?e\d+\]/.test(bodies);
  const pwHidden = !bodies.includes(PW_MARK);
  // 6B: the settings page has a password field, so it is a sign-in page: the agent stops there and the owner gets it.
  // The browser_type result: the host's own refusal, or (6B) the hand-off before typing ended with "Cannot do".
  const lastTools = JSON.parse(chats.filter((c) => c.includes('READ-CLICK')).at(-1)).messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  const typeResult = lastTools[5] ?? ''; // open, snapshot, click, screenshot, open /settings, type
  const typedRefused = /password field|could not do it/.test(typeResult);
  const offSite = /not on Test site/.test(bodies);
  const shot = join(v1.workdir, 'page.png');
  const png = existsSync(shot) ? readFileSync(shot) : Buffer.alloc(0);
  const pngOk = png.subarray(1, 4).toString() === 'PNG' && png.length > 1000;
  const untrusted = bodies.includes('untrusted-content') && bodies.includes('browser:test-site');
  checks.eachSiteOwnProfile = ownProfile && pipeOnly;
  checks.agentReadsAndClicksByRef = v1.status === 'finished' && clicks === 1 && clicked[0] === '1' && byRef && snapSeen && yes.filter((t) => t === 'browser_click').length === 1 && pngOk && offSite && untrusted;
  // 6B: two hand-offs, both at the password page: the open, and the page check before typing. Any other names a false stop.
  checks.passwordNeverTyped = pwHidden && typedRefused && yes.includes('browser_type') && handoffs.length === 2 && handoffs.every((t) => /sign-in page/.test(t));
  notes.push(`hand-offs: [${handoffs.join('; ')}]`);
  notes.push(`profile: ${procs.length} chrome processes, all on the site profile ${ownProfile}, pipe not port ${pipeOnly}`);
  notes.push(`run: ${v1.status}/${v1.stopReason}, owner yes for [${yes.join(', ')}], server clicks ${clicks} (button ${clicked.join(',')}), found by ref ${byRef}, snapshot in model call ${snapSeen}, untrusted wrap ${untrusted}, off-site refused ${offSite}, screenshot ${png.length} bytes`);
  notes.push(`password: prefilled value absent from snapshots ${pwHidden}, typing refused ${typedRefused}`);

  // ---------- TASK-118: a signed-out site is detected; the agent stops and asks ----------
  await invoke('agents:stopAll', undefined); // closes the idle browser of the last run
  await until(async () => chromeOn(profile).length === 0, 20000);
  await fetch(`${origin}/test/logout`);
  const r2 = (await invoke('test:agents:start', TASK('SIGNED-OUT: read the page.'))).id;
  const v2 = await drive(r2);
  const outState = await siteState();
  await go('#/credentials');
  checks.detectsSignedOut = v2.status === 'finished' && chats.at(-1).includes('not signed in to Test site') && outState.state === 'signed-out' && (await siteRow().locator('[data-state="signed-out"]').count()) === 1;
  notes.push(`signed out: run ${v2.status}, site ${outState.state}`);

  // ---------- Stop all closes the agent's browser ----------
  await fetch(`${origin}/login?owner=1`); // the server takes the session again
  const r3 = (await invoke('test:agents:start', TASK('STOP-ALL: open the page.'))).id;
  await until(async () => (await invoke('test:browser:open', {})).sessions === 1 && chromeOn(profile).length > 0, 30000);
  const t0 = Date.now();
  await page.getByTestId('stop-all').click();
  await until(async () => chromeOn(profile).length === 0, 20000);
  const stopMs = Date.now() - t0;
  const v3 = await invoke('test:agents:get', { id: r3 });
  checks.stopAllClosesBrowser = (await invoke('test:browser:open', {})).sessions === 0 && v3.status !== 'running';
  notes.push(`stop all: chrome gone after ${stopMs} ms, run ${v3.status}/${v3.stopReason}`);

  // ---------- TASK-125: backups and logs contain no profile data ----------
  const backup = (await invoke('test:backup:now', {})).path;
  await close();
  const roots = readdirSync(userData);
  const searched = files(userData).filter((f) => !f.startsWith(profile + '\\') && !f.startsWith(join(userData, 'browser') + '\\') && statSync(f).size < 200_000_000);
  const hits = (text) => searched.filter((f) => readFileSync(f).includes(text));
  const canaryHits = [...hits(CANARY), ...hits(PW_MARK)];
  const backups = files(join(userData, 'data', 'backups'));
  const inBackups = backups.filter((f) => /Cookies|Login Data|Local State|browser[\\/]/i.test(f));
  const logFiles = files(join(userData, 'logs'));
  const control = { db: hits(CONTROL).some((f) => /rozi\.db/.test(f)), logs: logFiles.some((f) => readFileSync(f).includes(r1)) };
  const profileHere = files(profile).length;
  checks.noProfileDataInBackupsOrLogs = canaryHits.length === 0 && inBackups.length === 0 && existsSync(backup) && control.db && control.logs && profileHere > 20;
  notes.push(`TASK-125: searched ${searched.length} files (folders ${roots.join(', ')}; the profile itself left out), canary hits ${canaryHits.length}${canaryHits.length ? ` (${canaryHits.slice(0, 3).join(', ')})` : ''}; backups ${backups.length}, profile files in backups ${inBackups.length}; controls found: database ${control.db}, logs ${control.logs}; profile folder has ${profileHere} files`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 5).join(' / ')}`);
  if (child && !child.killed) await close();
  site.close();
  model.close();
  // No Chrome may be left on the test profile.
  if (profile) {
    for (let i = 0; i < 20 && chromeOn(profile).length; i++) await sleep(500);
    checks.noChromeLeft = chromeOn(profile).length === 0;
  }
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
