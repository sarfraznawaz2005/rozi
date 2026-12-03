// TASK-062 dev check: the run queue pauses on plan and rate limits and asks before a paid key.
// Run: npx electron-vite build && node scripts/verify-queue.mjs [--claude]
//   The "paid key" is a fake OpenAI-compatible server on 127.0.0.1 (no cost, nothing leaves the PC).
//   The subscription limit is simulated with a test hook. --claude also lets one tiny run go on the real
//   Claude subscription after the limit is cleared (haiku).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9354;
const REAL = process.argv.includes('--claude');
const userData = mkdtempSync(join(tmpdir(), 'rozi-queue-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];

// ---------- fake paid provider ----------
let script = [];
const chats = [];
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats.push(JSON.parse(body || '{}'));
      const next = script.shift() ?? answer('done by the paid key');
      if (next === '429') {
        res.statusCode = 429;
        return res.end(JSON.stringify({ error: { message: 'Rate limit reached for requests. Please try again in 20 minutes.', type: 'rate_limit_exceeded' } }));
      }
      return res.end(JSON.stringify(next));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
let page;
for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}
const entry = async (id) => (await invoke('agents:queue')).entries.find((e) => e.id === id);
const TASK = { agent: 'writer', slot: 'main', system: 'You are a test agent. Reply with one short line.', prompt: 'Say: queue ok', toolNames: [], maxSteps: 2, runTokens: 20000 };

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const sub = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  const paid = await invoke('ai:providers:save', { kind: 'custom', name: 'Paid key', apiKey: 'sk-test-queue-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: paid.id, modelId: 'fake' } });
  await page.evaluate(() => (location.hash = '#/'));
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // 1. A simulated session limit on the subscription. The run does not go to the paid key: Rozi asks.
  const { until: subUntil } = await invoke('test:limits:record', { providerId: sub.id, message: "You've hit your session limit · resets 11:59pm" });
  const { id: a } = await invoke('test:queue:add', TASK);
  const asked = await until(async () => (await entry(a))?.state === 'needs_consent' && (await entry(a)), 'the ask');
  notes.push(`ask: ${JSON.stringify({ state: asked.state, paid: asked.paidProvider, until: asked.until, message: asked.message })}`);
  checks.pausesAndAsks = asked.paidProvider === 'Paid key' && asked.until === subUntil && chats.length === 0;
  const status = await invoke('agents:queue');
  checks.showsWhenWorkGoesOn = status.limits.some((l) => l.providerName === 'Claude' && l.kind === 'session' && l.until === subUntil);

  // 2. The Dashboard shows the limit and the question.
  const card = page.getByTestId('queue-card');
  await card.waitFor({ timeout: 10000 });
  const cardText = await card.innerText();
  notes.push(`card: ${cardText.replace(/\s+/g, ' ').slice(0, 220)}`);
  checks.dashboardShowsLimitAndAsk = /Claude reached its session limit/.test(cardText) && /Work can go on at/.test(cardText) && /Use Paid key for one writer run\?/.test(cardText);

  // 3. "Yes, for this run": this one run goes on the paid key.
  await page.getByTestId('consent-yes').first().click();
  const runA = await invoke('test:queue:wait', { id: a });
  notes.push(`after yes: ${JSON.stringify({ stop: runA?.stopReason, text: runA?.text, starts: runA?.starts })}`);
  checks.yesRunsOnPaidKey = runA?.stopReason === 'done' && runA.text === 'done by the paid key' && chats.length === 1;

  // 4. The next run asks again: one yes is for one run. "No, wait": it waits for the subscription.
  const { id: b } = await invoke('test:queue:add', TASK);
  await until(async () => (await entry(b))?.state === 'needs_consent', 'the second ask');
  await page.getByTestId('consent-no').first().click();
  const pausedB = await until(async () => (await entry(b))?.state === 'paused' && (await entry(b)), 'paused after no');
  checks.askedAgainAndNoWaits = pausedB.until === subUntil && chats.length === 1;

  // 5. A real "429 rate limit" from the paid key while it works: Rozi notes the limit and the run waits.
  script = ['429', '429', '429'];
  const { id: c } = await invoke('test:queue:add', TASK);
  await until(async () => (await entry(c))?.state === 'needs_consent', 'the third ask');
  await invoke('agents:queue:consent', { id: c, yes: true });
  const pausedC = await until(async () => (await entry(c))?.state === 'paused' && (await entry(c)), 'paused on the 429', 90000);
  const limits = (await invoke('agents:queue')).limits;
  notes.push(`429: ${JSON.stringify({ state: pausedC.state, message: pausedC.message, limits: limits.map((l) => [l.providerName, l.kind, l.until]) })}`);
  const paidLimit = limits.find((l) => l.providerName === 'Paid key');
  checks.realRateLimitDetected = !!paidLimit && paidLimit.kind === 'rate' && Math.abs(Date.parse(paidLimit.until) - Date.now() - 20 * 60000) < 2 * 60000;

  // 6. --claude: the subscription limit ends; the waiting run goes on by itself on the subscription, at no extra cost.
  if (REAL) {
    const before = chats.length;
    await invoke('test:limits:clear', { id: sub.id });
    const runB = await invoke('test:queue:wait', { id: b });
    notes.push(`claude after the limit: ${JSON.stringify({ stop: runB?.stopReason, text: runB?.text, starts: runB?.starts, runner: runB?.runner, error: runB?.error })}`);
    // It never started while it waited, so this is its first start. (A run cut off mid-way resumes: tests/queue.test.ts.)
    checks.goesOnWhenLimitEnds = runB?.stopReason === 'done' && runB.runner === 'subscription' && runB.starts === 1 && chats.length === before;
  }
} finally {
  await browser.close().catch(() => {});
  child.kill();
  server.close();
}
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
