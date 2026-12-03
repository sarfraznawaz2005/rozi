// TASK-057 dev check: agents run in a utilityProcess, save a checkpoint after each step,
// and a killed run goes on from its last checkpoint without repeating finished tool calls.
// Run: npx electron-vite build && node scripts/verify-agent-worker.mjs [--claude]
//   Default: a fake OpenAI-compatible server on 127.0.0.1 (no cost, nothing leaves the PC).
//   --claude also runs one small agent task on the owner's Claude subscription inside the worker.
// Uses a fresh temp data folder and the dev-only test hooks (ROZI_TEST_HOOKS=1).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9351;
const userData = mkdtempSync(join(tmpdir(), 'rozi-worker-'));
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
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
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
let { page } = app;
await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
const provider = await invoke(page, 'ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-worker-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
await invoke(page, 'settings:save', { shellMode: 'always' });

// 1. Kill the worker in the middle of step 2. Step 1 (one shell command) is saved.
script = [toolCall(1, LOG_CMD), 'hang', answer('done')];
const { id } = await invoke(page, 'test:agents:start', TASK);
const mid = await until(async () => {
  const r = await invoke(page, 'test:agents:get', { id });
  return r.steps === 1 && chats.length === 2 ? r : null;
});
checks.workerIsOwnProcess = !!mid.workerPid && mid.workerPid !== app.pid && alive(mid.workerPid);
checks.step1RanOnce = logLines(mid.workdir) === 1;
execFileSync('taskkill', ['/PID', String(mid.workerPid), '/F']);
const killed = await invoke(page, 'test:agents:wait', { id });
checks.killedIsInterrupted = killed.status === 'interrupted' && killed.steps === 1 && !killed.live;
notes.push(`after kill: ${JSON.stringify({ status: killed.status, steps: killed.steps, error: killed.error })}`);

// 2. Resume: a new worker goes on from the checkpoint. The shell command does not run again.
await invoke(page, 'test:agents:resume', { id });
const done = await invoke(page, 'test:agents:wait', { id });
checks.resumedDone = done.status === 'finished' && done.stopReason === 'done' && done.text === 'done' && done.starts === 2;
checks.toolNotRepeated = logLines(done.workdir) === 1;
const resumedPrompt = JSON.stringify(chats[2]?.messages ?? []);
checks.resumeSentCheckpoint = chats.length === 3 && resumedPrompt.includes('"role":"tool"') && resumedPrompt.includes('exitCode');
checks.keyNotInWorkerJob = !resumedPrompt.includes('sk-test-worker-123456');

// 3. Rozi closes in the middle of a run. At the next start the run is interrupted and can go on.
script = ['hang', answer('done after restart')];
const { id: id2 } = await invoke(page, 'test:agents:start', { ...TASK, prompt: 'Say done.' });
await until(async () => chats.length === 4);
const r2 = await invoke(page, 'test:agents:get', { id: id2 });
// Windows keeps the key that unlocks saved API keys only after a short delay (about 10 s) after the first save.
// A hard kill before that loses it: see the separate task on safeStorage. Wait, so this check tests the restart, not that bug.
await sleep(15000);
await app.close();
await sleep(1000);
checks.workerEndsWithApp = !alive(r2.workerPid);
app = await launch();
page = app.page;
const after = await invoke(page, 'test:agents:get', { id: id2 });
checks.restartMarksInterrupted = after.status === 'interrupted';
await invoke(page, 'test:agents:resume', { id: id2 });
const done2 = await invoke(page, 'test:agents:wait', { id: id2 });
notes.push(`after restart: ${JSON.stringify(done2)} chats=${chats.length}`);
checks.resumedAfterRestart = done2.status === 'finished' && done2.text === 'done after restart';
const usage = await invoke(page, 'ai:usage:recent', { limit: 50 });
notes.push(`usage rows: ${usage.map((u) => u.purpose + ':' + u.ok).join(' ')}`);
checks.usageRecordedInMain = usage.filter((u) => u.purpose === 'agent.checker' && u.ok).length === 3;

// 4. Optional: the owner's Claude subscription inside the worker, with a Rozi tool.
if (process.argv.includes('--claude')) {
  const claude = await invoke(page, 'ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  await invoke(page, 'ai:slots:set', { slot: 'cheap', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
  const { id: id3 } = await invoke(page, 'test:agents:start', { ...TASK, slot: 'cheap', prompt: 'Use the run_shell tool to run exactly: Write-Output (6*7). Then reply with only the number it printed.', runTokens: 300000 });
  const r3 = await invoke(page, 'test:agents:wait', { id: id3 });
  notes.push(`claude: ${JSON.stringify({ status: r3.status, stop: r3.stopReason, text: r3.text, tokens: r3.usedTokens, error: r3.error })}`);
  checks.claudeInWorker = r3.runner === 'subscription' && r3.stopReason === 'done' && /42/.test(r3.text ?? '');
}

await app.close();
server.close();
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
