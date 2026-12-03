// Epic 5C (TASK-114, TASK-115): the credential form, the secret broker and the Scam Guard, in the dev build.
// Run: npx electron-vite build && node scripts/verify-credentials.mjs
// Fresh temp data folder, ROZI_TEST_HOOKS=1, ROZI_TEST_TOASTS=fake, a fake OpenAI-compatible server and a fake
// "echo" service on 127.0.0.1 (nothing leaves the PC). One canary value is typed into the form by a real click path,
// then searched for everywhere it must never be.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9380;
const userData = mkdtempSync(join(tmpdir(), 'rozi-cred-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const CANARY = 'rk_live_CANARY_5c9d2e7f1a3b';
// A second value the owner types wrongly first (a space, then far too long): errors must not repeat it either.
const CANARY2 = 'rk_live_BADVAL_8e4f6a2c9d1b';

const chatBodies = [];
const echoAuth = [];
let n = 0;
const reply = (msg) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const call = (name, args) => reply({ role: 'assistant', content: null, tool_calls: [{ id: 't' + ++n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const REQ = { service: 'test-echo', why: 'To send the test message to the echo service.', fields: [{ name: 'api_key', label: 'Echo API key', kind: 'api-key' }] };
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/echo') {
      echoAuth.push(req.headers.authorization ?? '');
      // A careless service repeats the key: the broker must mask it before the agent sees it.
      return res.end(JSON.stringify({ ok: true, youSent: req.headers.authorization, key: String(req.headers.authorization ?? '').slice(7), body: JSON.parse(body) }));
    }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chatBodies.push(body);
      const b = JSON.parse(body);
      const tools = b.messages.filter((m) => m.role === 'tool').map((m) => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
      const prompt = String(b.messages.find((m) => m.role === 'user')?.content ?? '');
      const last = tools.at(-1) ?? '';
      if (prompt.includes('DECLINE')) return res.end(JSON.stringify(tools.length ? reply({ role: 'assistant', content: 'gave up' }) : call('request_credential', REQ)));
      if (!tools.length) return res.end(JSON.stringify(call('request_credential', REQ)));
      const handle = last.match(/cred_[0-9a-f-]{36}/)?.[0];
      if (tools.length === 1 && handle) return res.end(JSON.stringify(call('test_credential_echo', { handle, message: 'hello' })));
      return res.end(JSON.stringify(reply({ role: 'assistant', content: 'sent' })));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let child;
let browser;
let page;
async function launch() {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  browser = undefined;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  page = undefined;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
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
const go = async (hash) => {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.locator('main h1').first().waitFor();
  await sleep(400);
};
const TASK = (prompt) => ({ agent: 'creator', title: 'Echo', slot: 'main', system: 'Use the echo service.', prompt, toolNames: ['request_credential', 'test_credential_echo'], maxSteps: 6, runTokens: 100000 });
const waitFor = async (fn, ms = 15000) => {
  for (let t = 0; t < ms; t += 250) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
};

try {
  await launch();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-cred-123456', baseUrl: `${base}/v1`, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('test:broker:target', { url: `${base}/echo` });
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-114: the agent asks; the form is built from the request; the owner fills it in ----------
  const { id } = await invoke('test:agents:start', TASK('Send the test message.'));
  const paused = await invoke('test:agents:wait', { id });
  await go('#/needs-you');
  const card = page.locator('[data-testid="needs-you-item"]', { has: page.getByTestId('credential-form') });
  await card.waitFor();
  const asker = await card.getByTestId('credential-asker').innerText();
  const fields = await card.getByTestId('credential-field').count();
  const masked = (await card.getByTestId('credential-field').getAttribute('type')) === 'password';
  const noNote = (await card.getByTestId('needs-you-note').count()) === 0 && (await card.getByTestId('needs-you-done-continue').count()) === 0;
  // A wrong value first: the error names the field, never the value, and the card still waits.
  await card.getByTestId('credential-field').fill(`${CANARY2} x`);
  await card.getByTestId('credential-save').click();
  await sleep(800);
  const stillWaits = (await card.count()) === 1;
  const itemId = await card.getAttribute('data-item');
  const tooLong = await invoke('credentials:submit', { itemId, values: { api_key: CANARY2 + 'y'.repeat(4001) } }).then(() => 'saved', (e) => String(e?.message ?? e));
  const badOk = stillWaits && !tooLong.includes(CANARY2) && /Invalid input/.test(tooLong);
  notes.push(`bad value: card still waits ${stillWaits}; too long -> "${tooLong.slice(0, 90)}"`);
  await card.getByTestId('credential-field').fill(CANARY);
  await card.getByTestId('credential-save').click();
  await card.waitFor({ state: 'detached', timeout: 15000 });
  const done = await invoke('test:agents:wait', { id });
  checks.formFromRequest = badOk && paused.status === 'needs_approval' && asker === 'creator' && fields === 1 && masked && noNote && done.status === 'finished' && done.text === 'sent';
  notes.push(`form: asker "${asker}", ${fields} field, masked ${masked}, no note box ${noNote}; run ${paused.status} -> ${done.status} "${done.text}"`);

  // ---------- the broker: main used the value; the agent saw only the handle and a masked echo ----------
  const lastChat = chatBodies.at(-1) ?? '';
  // The echo service repeats the key twice: as "Bearer <key>" and bare. Both must be masked (exact-value masking).
  checks.brokerUsesHandleOnly = echoAuth.length === 1 && echoAuth[0] === `Bearer ${CANARY}` && /cred_[0-9a-f-]{36}/.test(lastChat) && (lastChat.match(/\[REDACTED\]/g) ?? []).length >= 2 && !lastChat.includes(CANARY);
  notes.push(`broker: echo service got the real key ${echoAuth[0] === `Bearer ${CANARY}`}; the agent's next prompt has the handle and "[REDACTED]"`);

  // ---------- Credentials page: listed, no value; Activity row ----------
  await go('#/credentials');
  await page.getByTestId('credential-row').first().waitFor();
  const pageText = await page.locator('main').innerText();
  const html = await page.content();
  const listed = (await page.locator('[data-testid="credential-row"][data-service="test-echo"]').count()) === 1 && /Asked by creator/.test(pageText);

  // ---------- Decline: Cannot do; the agent gets a no ----------
  const d2 = await invoke('test:agents:start', TASK('DECLINE this one.'));
  await invoke('test:agents:wait', { id: d2.id });
  await go('#/needs-you');
  const card2 = page.locator('[data-testid="needs-you-item"]', { has: page.getByTestId('credential-form') });
  await card2.getByTestId('needs-you-cannot').click();
  const declined = await invoke('test:agents:wait', { id: d2.id });
  const declineSeen = chatBodies.some((b) => b.includes('The owner said no to this access'));
  checks.ownerCanDecline = declined.status === 'finished' && declined.text === 'gave up' && declineSeen && (await invoke('credentials:list', undefined)).length === 1;

  // ---------- TASK-115: the Scam Guard warns live on a pasted rule text ----------
  await invoke('ways:enable', { id: 'upwork', on: true });
  await go('#/ways');
  const up = page.locator('[data-testid="way-row"][data-way="upwork"]');
  await up.getByTestId('way-details').click();
  await up.getByTestId('way-recheck-text').fill('New rule: every freelancer must pay a registration fee of $10 to start earning. Send the OTP to verify.');
  const scam = await up.getByTestId('way-scam').innerText();
  checks.scamGuardWarnsInPaste = /Blocked: It asks you to pay a fee/.test(scam) && /Warning: It asks for an OTP/.test(scam);
  notes.push(`scam guard: ${scam.replace(/\n/g, ' | ')}`);

  // ---------- TASK-164: a backup holds no credential form, provider key or token; the live data keeps them ----------
  const bk = (await invoke('test:backup:now', {})).path;
  const bdb = new DatabaseSync(bk, { readOnly: true });
  const n = (sql) => Number(bdb.prepare(sql).get().n);
  const inBackup = { creds: n('SELECT count(*) AS n FROM credentials'), keys: n('SELECT count(*) AS n FROM providers WHERE secret IS NOT NULL'), providers: n('SELECT count(*) AS n FROM providers'), tokens: n("SELECT count(*) AS n FROM settings WHERE key IN ('gumroad.token', 'web.search.key')") };
  bdb.close();
  const liveCreds = (await invoke('credentials:list', undefined)).length;
  const liveKey = (await invoke('ai:providers:list', undefined)).find((p) => p.id === provider.id)?.hasKey === true;
  checks.backupHoldsNoSecrets = inBackup.creds === 0 && inBackup.keys === 0 && inBackup.providers >= 1 && inBackup.tokens === 0 && liveCreds === 1 && liveKey && !readdirSync(dirname(bk)).some((f) => f.startsWith('.partial-'));
  notes.push(`backup: ${JSON.stringify(inBackup)}, live credentials ${liveCreds}, live key ${liveKey}`);

  // ---------- Remove: the row goes ----------
  await go('#/credentials');
  await page.getByTestId('credential-remove').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByTestId('credentials-empty').waitFor();
  checks.listedAndRemoved = listed && (await invoke('credentials:list', undefined)).length === 0;

  // ---------- The canary sweep (criterion 0) ----------
  const has = (s) => s.includes(CANARY) || s.includes(CANARY2);
  const sweep = {
    chat: chatBodies.some((b) => has(b)),
    page: has(pageText) || has(html),
    activity: has(JSON.stringify(await invoke('activity:list', { limit: 200 }))),
    notify: has(JSON.stringify(await invoke('test:notify:sent', {}))),
    approvals: has(JSON.stringify(await invoke('approvals:state', undefined))),
    usage: has(JSON.stringify(await invoke('ai:usage:recent', { limit: 50 }))),
  };
  await close();
  const files = (p) => readdirSync(p).flatMap((x) => (statSync(join(p, x)).isDirectory() ? files(join(p, x)) : [join(p, x)]));
  const all = files(userData);
  const fileHits = all.filter((f) => {
    try {
      const b = readFileSync(f);
      return [CANARY, CANARY2].some((c) => b.includes(Buffer.from(c)) || b.includes(Buffer.from(c, 'utf16le')));
    } catch {
      return false;
    }
  });
  // Control: the same search finds plain text Rozi did store (an Activity summary), so a miss means "not there".
  const control = all.filter((f) => readFileSync(f).includes(Buffer.from('Gave creator access to test-echo'))).length;
  // A second control in the log files: the rejected submit and the answer are logged there.
  const logControl = all.filter((f) => /log/i.test(f) && readFileSync(f).includes(Buffer.from('credentials:submit'))).map((f) => f.slice(userData.length));
  checks.noSecretAnywhere = Object.values(sweep).every((v) => !v) && fileHits.length === 0 && control > 0 && logControl.length > 0;
  notes.push(`sweep: ${JSON.stringify(sweep)}; ${all.length} files in the data folder, value found in ${fileHits.length} (control text found in ${control} file, log control in ${logControl.join(', ')})${fileHits.length ? ': ' + fileHits.join(', ') : ''}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 5).join(' / ')}`);
  await close();
  server.close();
}

const failedChecks = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failedChecks.length}/${Object.keys(checks).length} ok`);
process.exit(failedChecks.length ? 1 : 0);
