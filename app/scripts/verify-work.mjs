// TASK-060 dev check: code decides "done". An agent's claim of done does not make work done;
// the checks must pass, the database refuses "done" otherwise, and the Verifier gets no maker context.
// Run: npx electron-vite build && node scripts/verify-work.mjs [--claude]
//   Default: a fake OpenAI-compatible server on 127.0.0.1. --claude adds a real Verifier on the owner's Claude subscription.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9353;
const userData = mkdtempSync(join(tmpdir(), 'rozi-work-'));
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
const provider = await invoke(page, 'ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-work-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });

const GOOD = 'Ali Mobiles in Lahore sells phone covers and chargers.';
const NO_CITY = 'A small shop that sells phone covers and chargers.';
const PASS = '{"verdict": "pass", "findings": []}';
const userText = (chat) => JSON.stringify(chat?.messages ?? []);

// 1. A maker agent says it is done. Its work is too short: the code check fails, no Verifier run.
script = [answer('All done! The work is complete and checked.')];
const { id: makerId } = await invoke(page, 'test:agents:start', { agent: 'creator', slot: 'main', system: 'You write shop notes. MAKER-SECRET-NOTE.', prompt: 'Write a note.', toolNames: [], maxSteps: 2, runTokens: 50000 });
const maker = await invoke(page, 'test:agents:wait', { id: makerId });
const short = await invoke(page, 'test:work:create', { title: 'Short', text: 'too short', makerRunId: makerId });
const chatsBefore = chats.length;
const shortAfter = await invoke(page, 'test:work:claim', { id: short.id });
checks.makerSaidDone = /All done/.test(maker.text ?? '');
checks.claimWithFailingCodeCheckStaysOpen = shortAfter.status === 'open' && !shortAfter.checks[0].passed && chats.length === chatsBefore;

// 2. Buggy code cannot set done: the database refuses it.
const forced = await invoke(page, 'test:work:forceDone', { id: short.id });
notes.push(`force done: ${JSON.stringify(forced)}`);
checks.databaseRefusesDone = forced.refused && /every check passes/.test(forced.error ?? '');

// 3. The Verifier fails it: still not done.
script = ['{"verdict": "fail", "findings": ["No city is named."]}'].map(answer);
const failed1 = await invoke(page, 'test:work:claim', { id: (await invoke(page, 'test:work:create', { title: 'No city', text: NO_CITY, makerRunId: makerId })).id });
checks.verifierFailStaysOpen = failed1.status === 'open' && failed1.checks[0].passed && !failed1.checks[1].passed && failed1.checks[1].detail === 'No city is named.';

// 4. Every check passes: done. The Verifier saw only the criteria and the work.
script = [answer(PASS)];
const good = await invoke(page, 'test:work:create', { title: 'Good', text: GOOD, makerRunId: makerId });
const goodAfter = await invoke(page, 'test:work:claim', { id: good.id });
const vChat = chats.at(-1);
checks.allPassIsDone = goodAfter.status === 'done' && goodAfter.checks.every((c) => c.passed) && !!goodAfter.doneAt;
checks.verifierHasNoMakerContext = vChat.messages.length === 2 && !userText(vChat).includes('MAKER-SECRET-NOTE') && !userText(vChat).includes('All done') && userText(vChat).includes('Ali Mobiles') && !vChat.tools;
const vRun = await invoke(page, 'test:agents:get', { id: goodAfter.checks[1].runId });
checks.verifierIsOwnRun = vRun.id !== makerId && vRun.runner === 'api';

// 5. Optional: a real Verifier on the owner's Claude subscription (two small checks).
if (process.argv.includes('--claude')) {
  const claude = await invoke(page, 'ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
  const realGood = await invoke(page, 'test:work:claim', { id: (await invoke(page, 'test:work:create', { title: 'Good', text: GOOD, makerRunId: makerId })).id });
  const realBad = await invoke(page, 'test:work:claim', { id: (await invoke(page, 'test:work:create', { title: 'No city', text: NO_CITY, makerRunId: makerId })).id });
  notes.push(`claude verifier: good=${realGood.status} (${realGood.checks[1].detail}) | no city=${realBad.status} (${realBad.checks[1].detail})`);
  checks.claudeVerifierPassesGood = realGood.status === 'done';
  checks.claudeVerifierFailsNoCity = realBad.status === 'open' && !realBad.checks[1].passed;
}

await app.close();
server.close();
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`
${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
