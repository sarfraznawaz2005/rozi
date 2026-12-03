// TASK-058 dev check: token limits per run and per day, holds for live runs, and the usage ledger.
// Also TASK-059: the loop breaker stops a real worker that repeats one tool call.
// Run: npx electron-vite build && node scripts/verify-budget.mjs
// A fake OpenAI-compatible server on 127.0.0.1 (no cost, nothing leaves the PC). Fresh temp data folder, dev test hooks.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9352;
const userData = mkdtempSync(join(tmpdir(), 'rozi-budget-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];

// ---------- fake OpenAI-compatible server with a script ----------
// Each chat call takes the next reply. "hang" holds the answer until the caller goes away.
const LOG_CMD = 'Add-Content -Path log.txt -Value ran';
let script = [];
const chats = [];
const toolCall = (id, command) => ({
  id: 'c' + id,
  object: 'chat.completion',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + id, type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command, reason: 'Write one log line for the check.' }) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 },
});
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats.push(JSON.parse(body || '{}'));
      const next = script.shift() ?? answer('no script left');
      if (next === 'hang') return; // never answered; the socket closes when the worker dies
      return res.end(JSON.stringify(next));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
async function launch() {
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  let browser;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  await page.locator('main h1').first().waitFor();
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  };
  return { page, close, pid: child.pid };
}
const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(200);
  }
}
const logLines = (dir) => (existsSync(join(dir, 'log.txt')) ? readFileSync(join(dir, 'log.txt'), 'utf8').split(/\r?\n/).filter(Boolean).length : 0);
const TASK = { agent: 'checker', slot: 'main', system: 'You are a test agent.', prompt: 'Write one log line, then say done.', toolNames: ['run_shell'], maxSteps: 5, runTokens: 100000 };

let app = await launch();
const { page } = app;
await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
const provider = await invoke(page, 'ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-budget-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
// Small limits for the check: 3,000 tokens a day and a run. Each fake step uses 1,000.
await invoke(page, 'settings:save', { shellMode: 'always', budget: { dailyTokens: 3000, runTokens: 3000 } });

// 1. The task asks for 100,000 tokens; Settings caps it at 3,000. The model never stops calling the tool.
script = Array.from({ length: 10 }, (_, i) => toolCall(i + 1, LOG_CMD));
const { id } = await invoke(page, 'test:agents:start', TASK);
const during = await invoke(page, 'ai:budget:today');
const run = await invoke(page, 'test:agents:wait', { id });
notes.push(`run: ${JSON.stringify({ status: run.status, stop: run.stopReason, steps: run.steps, used: run.usedTokens })}`);
checks.heldWhileRunning = during.reserved > 0 && during.liveRuns === 1;
checks.runStopsAtLimit = run.status === 'finished' && run.stopReason === 'budget' && run.usedTokens <= 3000 && run.steps === 2;
checks.modelCalledOnlyForFittingSteps = chats.length === 2;
const caps = chats.map((c) => c.max_completion_tokens ?? c.max_tokens);
notes.push(`output caps sent: ${caps.join(', ')}`);
checks.outputCapLowered = caps[0] === 3000 && caps[1] === 2000;

// 2. The ledger: usage rows carry the run id and add up to the run's tokens; no hold is left.
const usage = await invoke(page, 'ai:usage:recent', { limit: 50 });
const mine = usage.filter((u) => u.runId === id);
checks.rowsCarryRunId = mine.length === 2 && mine.every((u) => u.purpose === 'agent.checker');
checks.ledgerMatchesRun = mine.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0) === run.usedTokens;
const after = await invoke(page, 'ai:budget:today');
notes.push(`budget after: ${JSON.stringify(after)}`);
checks.budgetAfter = after.used === run.usedTokens && after.reserved === 0 && after.left === 3000 - run.usedTokens && after.liveRuns === 0;

// 3. Usage page data and the Dashboard read the same ledger.
const byDay = await invoke(page, 'ai:usage:byDay', { days: 7 });
const byPurpose = await invoke(page, 'ai:usage:byPurpose', { days: 7 });
const dash = await invoke(page, 'dashboard:today');
checks.usagePageData = byDay.length === 1 && byDay[0].key === after.day && byDay[0].tokens === run.usedTokens && byPurpose[0]?.key === 'agent.checker';
checks.dashboardSameNumbers = dash.cost.tokensUsed === run.usedTokens && dash.cost.tokenLimit === 3000;

// 4. A new run with less than 2,000 tokens left today does not start, and the model is not called.
const { id: id2 } = await invoke(page, 'test:agents:start', TASK);
const refused = await invoke(page, 'test:agents:get', { id: id2 });
notes.push(`second run: ${JSON.stringify({ status: refused.status, stop: refused.stopReason, error: refused.error })}`);
checks.newRunRefusedAtDailyLimit = refused.status === 'finished' && refused.stopReason === 'budget' && /daily token limit/.test(refused.error ?? '') && chats.length === 2;

// 5. TASK-059 in a real worker: the model asks for the same shell command again and again.
await invoke(page, 'settings:save', { budget: { dailyTokens: 500000, runTokens: 100000 } });
const before = chats.length;
script = Array.from({ length: 6 }, (_, i) => toolCall(100 + i, LOG_CMD));
const { id: id3 } = await invoke(page, 'test:agents:start', { ...TASK, maxSteps: 10 });
const looped = await invoke(page, 'test:agents:wait', { id: id3 });
notes.push(`loop run: ${JSON.stringify({ stop: looped.stopReason, steps: looped.steps, error: looped.error })}`);
checks.loopBreakerInWorker = looped.stopReason === 'loop' && logLines(looped.workdir) === 2 && chats.length - before === 3;

await app.close();
server.close();
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`
${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
