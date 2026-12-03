// Epic 4C dev check: Activity Log (TASK-099), Stop all (TASK-100), power-cut recovery (TASK-101),
// Agents and Budget page (TASK-102), daily summary (TASK-103).
// Run: npx electron-vite build && node scripts/verify-control.mjs [--claude]
//   --claude also runs Stop all on a real agent run on the owner's Claude subscription (Haiku, a few tokens):
//   no Claude Code process and no shell process of that run may be left.
// Uses a fresh temp data folder, ROZI_TEST_HOOKS=1, ROZI_TEST_TOASTS=fake, and a fake OpenAI-compatible server on
// 127.0.0.1 (no cost, nothing leaves the PC). The forced kill is real: the whole dev Electron process tree is
// killed with taskkill /F in the middle of a model call, then Rozi starts again on the same data folder.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9376;
const userData = mkdtempSync(join(tmpdir(), 'rozi-control-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- fake OpenAI-compatible server with a script ----------
let script = [];
let chats = 0;
let n = 0;
const call = (name, args) => ({
  id: 'c' + ++n,
  object: 'chat.completion',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
});
const LOG_CMD = 'Add-Content -Path log.txt -Value ran';
const SLEEP_CMD = 'Start-Sleep -Seconds 120; Add-Content -Path slept.txt -Value done';
const shell = (command) => call('run_shell', { command, reason: 'A step of the check.' });
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats++;
      const next = script.shift() ?? answer('no script left');
      if (next === 'reset') return req.socket.destroy(); // like a lost internet connection
      if (next === 'hang') return; // never answers (the PC is killed in the middle)
      return res.end(JSON.stringify(next));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
let child;
async function launch() {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  let browser;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.setViewportSize({ width: 1300, height: 950 });
  await page.locator('main h1').first().waitFor();
  return { browser, page };
}
let { browser, page } = await launch();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const get = (id) => invoke('test:agents:get', { id });
const lines = (dir, f = 'log.txt') => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean).length : 0);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(250);
  }
}
async function go(hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.waitForFunction((h) => location.hash === h, hash);
  await sleep(500);
}
/** Every process under the dev Electron (its workers, their shells, Claude Code). */
const descendants = (root) => {
  const all = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'], { maxBuffer: 64 * 1024 * 1024 }).toString());
  const out = [];
  const walk = (pid) => {
    for (const p of all) if (p.ParentProcessId === pid && !out.includes(p)) (out.push(p), walk(p.ProcessId));
  };
  walk(root);
  return out;
};
const sleepers = () => {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*Start-Sleep -Seconds 120*' -and $_.CommandLine -notlike '*Get-CimInstance*' }).Count"]).toString().trim();
  return Number(out) || 0;
};
const activityOf = async (q = {}) => (await invoke('activity:list', { limit: 200, ...q })).entries;
const TASK = { agent: 'checker', title: 'Check task', way: 'test-way', platform: 'TestSite', slot: 'main', system: 'You are a test agent.', prompt: 'Do the steps, then say done.', toolNames: ['run_shell'], maxSteps: 8, runTokens: 100000 };

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-control-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('settings:save', { shellMode: 'always' });
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-099: every action appears with its way and time ----------
  script = [shell(LOG_CMD), answer('Wrote one line.')];
  const r1 = (await invoke('test:agents:start', TASK)).id;
  const f1 = await invoke('test:agents:wait', { id: r1 });
  await sleep(400);
  const a1 = (await activityOf()).filter((e) => e.runId === r1).reverse();
  checks.activityHasEveryAction =
    f1.stopReason === 'done' &&
    a1.map((e) => `${e.kind}:${e.outcome}`).join(',') === 'run:null,tool:ok,run:ok' &&
    a1.every((e) => e.way === 'test-way' && e.platform === 'TestSite' && e.actor === 'checker' && !Number.isNaN(Date.parse(e.at))) &&
    a1[1].summary === `Used run_shell: ${LOG_CMD}`;
  notes.push(`run 1 entries: ${a1.map((e) => e.summary).join(' | ')}`);
  await go('#/activity');
  await page.getByTestId('activity-row').first().waitFor();
  const rows = await page.getByTestId('activity-row').count();
  const shownWay = await page.locator(`[data-testid="activity-row"][data-run="${r1}"]`).first().textContent();
  checks.activityPageShowsRows = rows >= 3 && shownWay.includes('Way: test-way') && shownWay.includes('TestSite');
  // Append only (the database refuses UPDATE and DELETE): tests/activity.test.ts.

  // ---------- TASK-102: the page updates by itself while a run works ----------
  await go('#/agents');
  await page.getByTestId('tokens-used').waitFor();
  const usedAt = async () => Number(await page.getByTestId('tokens-used').getAttribute('data-used'));
  const used0 = await usedAt();
  script = [shell('Start-Sleep -Seconds 4; Add-Content -Path log.txt -Value ran'), answer('Done slowly.')];
  const rL = (await invoke('test:agents:start', TASK)).id;
  const appeared = await until(async () => (await page.locator(`[data-testid="live-run"][data-run="${rL}"]`).count()) === 1, 10000).catch(() => false);
  await invoke('test:agents:wait', { id: rL });
  const gone = await until(async () => (await page.locator(`[data-testid="live-run"][data-run="${rL}"]`).count()) === 0, 10000).catch(() => false);
  const used1 = await until(async () => ((await usedAt()) > used0 ? usedAt() : 0), 10000).catch(() => used0);
  checks.agentsPageUpdatesLive = !!appeared && !!gone && used1 >= used0 + 220 && (await page.evaluate(() => location.hash)) === '#/agents';
  notes.push(`live page: run row appeared ${!!appeared}, went away ${!!gone}, tokens ${used0} -> ${used1}, no navigation`);

  // ---------- TASK-102: live usage and limits ----------
  // ---------- TASK-100: Stop all stops a run with a long shell command, and empties the queue ----------
  script = [shell(SLEEP_CMD), answer('should not come')];
  const r2 = (await invoke('test:agents:start', TASK)).id;
  await until(() => sleepers() > 0, 30000);
  await invoke('test:limits:record', { providerId: provider.id, message: 'Rate limit reached. Try again in 30 minutes.' });
  const q1 = (await invoke('test:queue:add', { ...TASK, title: 'Queued 1' })).id;
  const q2 = (await invoke('test:queue:add', { ...TASK, title: 'Queued 2' })).id;
  await sleep(500);
  const queueBefore = (await invoke('agents:queue', undefined)).entries.filter((e) => e.state === 'paused').length;
  await go('#/agents');
  await page.getByTestId('live-run').first().waitFor({ timeout: 10000 });
  const ov = await invoke('agents:overview', undefined);
  const checkerRow = ov.agents.find((a) => a.name === 'checker');
  const uiUsed = Number(await page.getByTestId('tokens-used').getAttribute('data-used'));
  checks.agentsPageLive =
    (await page.locator(`[data-testid="live-run"][data-run="${r2}"]`).count()) === 1 &&
    ov.budget.used >= 220 &&
    uiUsed === ov.budget.used &&
    ov.budget.dailyLimit === 500000 &&
    checkerRow.tokensToday >= 220 &&
    (await page.locator('[data-testid="agent-row"][data-agent="support"]').textContent()).includes('Not built yet') &&
    (await page.locator('[data-testid="cap-row"][data-key="Fake server"]').count()) === 1 &&
    (await page.getByTestId('limit-row').count()) >= 1;
  notes.push(`agents page: used ${ov.budget.used} of ${ov.budget.dailyLimit}, reserved ${ov.budget.reserved}, checker ${checkerRow.tokensToday} tokens, cap ${JSON.stringify(ov.keys[0])}`);

  const t0 = Date.now();
  await page.getByTestId('stop-all').click();
  const f2 = await until(async () => {
    const r = await get(r2);
    return r.status === 'finished' && !r.live ? r : null;
  }, 15000);
  const stopMs = Date.now() - t0;
  await until(() => sleepers() === 0, 10000).catch(() => null);
  const q1r = await invoke('test:queue:wait', { id: q1 });
  const q2r = await invoke('test:queue:wait', { id: q2 });
  const queueAfter = (await invoke('agents:queue', undefined)).entries.length;
  await invoke('test:limits:clear', { id: provider.id });
  await sleep(1500);
  const stopRow = (await activityOf({ kind: 'stop_all' }))[0];
  checks.stopAllStopsWithinSeconds = f2.stopReason === 'aborted' && stopMs < 8000 && sleepers() === 0 && lines(f2.workdir, 'slept.txt') === 0;
  checks.stopAllEmptiesQueue = queueBefore === 2 && q1r === null && q2r === null && queueAfter === 0 && !!stopRow && stopRow.summary.includes('1 running and 2 waiting');
  notes.push(`stop all: run stopped in ${stopMs} ms, shell sleeper processes left ${sleepers()}, queue ${queueBefore} -> ${queueAfter}; log: ${stopRow?.summary}`);
  checks.queuedRunsNeverStarted = (await activityOf()).filter((e) => e.kind === 'run' && /Queued/.test(e.summary)).length === 0;

  // ---------- TASK-101: lost internet -> the run asks before it goes on ----------
  script = [shell(LOG_CMD), 'reset', 'reset', 'reset', 'reset', answer('Done after the internet came back.')];
  const r3 = (await invoke('test:agents:start', TASK)).id;
  const f3 = await invoke('test:agents:wait', { id: r3 });
  const i3 = await until(async () => (await invoke('approvals:state', undefined)).waiting.find((i) => i.id === `resume:${r3}`), 10000).catch(() => null);
  checks.lostInternetAsks = f3.status === 'interrupted' && f3.stopReason === 'offline' && f3.steps === 1 && !!i3;
  notes.push(`lost internet: ${f3.status}/${f3.stopReason}, steps ${f3.steps}, error: ${f3.error}`);
  script = script.filter((s) => s !== 'reset');
  if (i3) {
    await go('#/approvals');
    const card = page.locator(`[data-testid="approval-item"][data-item="resume:${r3}"]`);
    await card.waitFor();
    await card.getByTestId('approval-yes').click();
  }
  const g3 = await until(async () => {
    const r = await get(r3);
    return r.status === 'finished' ? r : null;
  }, 20000);
  checks.lostInternetGoesOnAfterYes = g3.stopReason === 'done' && lines(g3.workdir) === 1;
  notes.push(`after yes: ${g3.status}/${g3.stopReason}, steps ${g3.steps}, log lines ${lines(g3.workdir)}`);

  // ---------- TASK-101: a forced kill (power cut) leads to a resume question ----------
  script = [shell(LOG_CMD), 'hang'];
  const r4 = (await invoke('test:agents:start', TASK)).id;
  await until(async () => (await get(r4)).steps === 1 && script.length === 0, 20000);
  await sleep(500);
  const killPid = child.pid;
  await browser.close().catch(() => {});
  execFileSync('taskkill', ['/PID', String(killPid), '/T', '/F'], { stdio: 'ignore' });
  await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  await sleep(1000);
  const chatsBefore = chats;
  ({ browser, page } = await launch());
  await sleep(2000);
  const k4 = await get(r4);
  const st = await invoke('approvals:state', undefined);
  const i4 = st.waiting.find((i) => i.id === `resume:${r4}`);
  const told = (await invoke('test:notify:sent', {})).find((s) => /cut off/.test(s.title));
  const recovery = (await activityOf({ kind: 'recovery' }))[0];
  checks.forcedKillAsksToResume =
    k4.status === 'interrupted' && k4.steps === 1 && !!i4 && i4.summary.includes('goes on after step 1') && i4.summary.includes('paid key "Fake server"') && !!told && !!recovery && !!(await activityOf()).find((e) => e.runId === r4 && e.outcome === 'stopped');
  notes.push(`after the kill: ${k4.status}, question: ${i4?.title} / ${i4?.summary}; notification: ${told?.title}`);
  await sleep(3000);
  checks.nothingRunsBeforeYes = chats === chatsBefore && (await get(r4)).status === 'interrupted';
  script = [answer('Finished after the power cut.')];
  await go('#/approvals');
  const card4 = page.locator(`[data-testid="approval-item"][data-item="resume:${r4}"]`);
  await card4.waitFor();
  checks.resumeQuestionOnPage = (await card4.textContent()).includes('Go on with the checker run');
  await card4.getByTestId('approval-yes').click();
  const g4 = await until(async () => {
    const r = await get(r4);
    return r.status === 'finished' ? r : null;
  }, 20000);
  checks.resumesFromCheckpointNoRepeat = g4.stopReason === 'done' && g4.starts === 2 && lines(g4.workdir) === 1 && chats === chatsBefore + 1;
  await sleep(800);
  const ans4 = (await invoke('approvals:state', undefined)).answered.find((a) => a.item.id === `resume:${r4}`);
  const done4 = (await invoke('test:notify:sent', {})).find((x) => x.type === 'workDone' && x.title === 'Done: checker');
  checks.resumedRunReportsBack = ans4?.outcome === 'done' && !!done4;
  notes.push(`answered "Go on?": outcome ${ans4?.outcome}; notification: ${done4?.type} ${done4?.title}`);
  notes.push(`after yes: ${g4.status}/${g4.stopReason}, starts ${g4.starts}, log lines ${lines(g4.workdir)}, model calls after the kill ${chats - chatsBefore}`);

  // ---------- TASK-103: the daily summary from real records ----------
  await go('#/activity');
  await page.getByTestId('summary-line').first().waitFor();
  const sum = await page.getByTestId('summary-line').allTextContents();
  const s = await invoke('activity:summary', {});
  checks.dailySummaryFromRecords =
    s.runs.started === 5 && s.runs.finished === 4 && s.stopAll === 1 && s.ai.calls >= 8 && s.toolCalls >= 3 && sum.some((l) => l.startsWith('Agents: 5 runs started')) && sum.some((l) => l.startsWith('AI: ')) && sum.some((l) => l.includes('Stop all'));
  notes.push(`summary: ${sum.join(' | ')}`);
  await page.getByTestId('summary-prev').click();
  await sleep(600);
  const prev = await page.getByTestId('summary-line').allTextContents();
  checks.emptyDaySaysSo = prev.length === 1 && prev[0].startsWith('Nothing happened');

  // ---------- --claude: Stop all on a real Claude subscription run ----------
  if (process.argv.includes('--claude')) {
    const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'cheap', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    const rc = (await invoke('test:agents:start', { ...TASK, slot: 'cheap', prompt: `Use the run_shell tool to run exactly this command: ${SLEEP_CMD}  Then reply with the word done.`, runTokens: 300000 })).id;
    const started = await until(() => sleepers() > 0, 90000).catch(() => false);
    const before = descendants(child.pid);
    const claudeBefore = before.filter((p) => /claude/i.test(p.Name)).length;
    const t1 = Date.now();
    await page.getByTestId('stop-all').click();
    const fc = await until(async () => {
      const r = await get(rc);
      return r.status === 'finished' && !r.live ? r : null;
    }, 20000);
    const stopMs1 = Date.now() - t1;
    await sleep(3000);
    const after = descendants(child.pid);
    const leftClaude = after.filter((p) => /claude/i.test(p.Name)).length;
    checks.claudeRunStopsAndLeavesNothing = !!started && fc.runner === 'subscription' && fc.stopReason === 'aborted' && claudeBefore > 0 && leftClaude === 0 && sleepers() === 0;
    notes.push(`claude: shell started ${!!started}, Claude Code processes under Rozi before ${claudeBefore}, after ${leftClaude}; stopped in ${stopMs1} ms; sleeper shells left ${sleepers()}; ${fc.runner}/${fc.stopReason}`);
  }
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 5).join(' / ')}`);
  await browser.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  server.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
