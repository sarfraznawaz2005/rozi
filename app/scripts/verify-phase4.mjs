// Phase 4 gate (TASK-091): a scheduled agent asks permission, runs, logs, notifies, and can be stopped, from the tray.
// Run: npx electron-vite build && node scripts/verify-phase4.mjs
// Fresh temp data folder, ROZI_TEST_HOOKS=1, ROZI_TEST_TOASTS=fake, a fake OpenAI-compatible server on 127.0.0.1.
// The schedule uses the dev-only "test-agent" job (one agent run through the run queue). The window is closed
// to the tray first. The tray item "Stop all agents" is clicked with its own click handler (test:tray:click),
// the same handler Windows calls; a script cannot click the real tray menu.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9377;
const userData = mkdtempSync(join(tmpdir(), 'rozi-phase4-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

let script = [];
let n = 0;
const call = (name, args) => ({
  id: 'c' + ++n,
  object: 'chat.completion',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
});
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify(script.shift() ?? answer('no script left')));
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
let page;
for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(250);
  }
}
const sleepers = () => Number(execFileSync('powershell', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*Start-Sleep -Seconds 120*' -and $_.CommandLine -notlike '*Get-CimInstance*' }).Count"]).toString().trim()) || 0;
const sent = () => invoke('test:notify:sent', {});
const runsOf = async () => (await invoke('activity:list', { limit: 200, kind: 'run' })).entries;

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-phase4-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('settings:save', { shellMode: 'always' });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  const { timeZone } = await invoke('schedules:zone', undefined);
  const s = await invoke('schedules:save', { name: 'Test agent', job: 'test-agent', time: '03:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'ask' });
  await page.evaluate(() => (location.hash = '#/schedules'));
  await sleep(500);

  // The window goes to the tray. Everything below happens with no window on screen until the owner answers.
  execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid}).CloseMainWindow() | Out-Null`]);
  await sleep(1500);
  checks.windowInTray = (await invoke('test:window:show', {})).visible === false;

  // 1. It asks permission: the slot comes due, a "permission needed" notification, an Approvals item. Nothing runs.
  script = [call('run_shell', { command: 'Add-Content -Path log.txt -Value ran', reason: 'step 1' }), call('run_shell', { command: 'Start-Sleep -Seconds 120; Add-Content -Path slept.txt -Value done', reason: 'step 2' }), answer('should not come')];
  await invoke('test:schedule:backdate', { id: s.id, minutes: 1 });
  await invoke('test:schedule:resume', undefined);
  const item = await until(async () => (await invoke('approvals:state', undefined)).waiting.find((i) => i.source === 'schedule' && i.title.includes('Test agent')));
  const ask = (await sent()).find((x) => x.type === 'permission' && x.title.includes('Test agent'));
  await sleep(1500);
  checks.asksPermission = !!item && !!ask && (await runsOf()).length === 0 && script.length === 3;
  notes.push(`asks: "${item?.title}", notification: ${ask?.type} "${ask?.title}"`);

  // The owner clicks the notification and says yes in the window.
  const idx = (await sent()).findIndex((x) => x === ask || (x.type === ask.type && x.title === ask.title));
  const click = await invoke('test:notify:click', { index: idx });
  const opened = await until(() => page.evaluate(() => location.hash.startsWith('#/approvals')), 10000).catch(() => false);
  if (!opened) throw new Error(`the notification click did not open Approvals: idx ${idx}, ${JSON.stringify(click)}, hash ${await page.evaluate(() => location.hash)}, shown ${JSON.stringify(await invoke('test:window:show', {}))}`);
  const card = page.locator(`[data-testid="approval-item"][data-item="${item.id}"]`);
  await card.waitFor();
  await card.getByTestId('approval-yes').click();

  // 2. It runs: the agent run starts through the queue and its shell step works.
  await until(() => sleepers() > 0, 30000);
  const live = await until(async () => (await invoke('agents:overview', undefined)).live[0]);
  const awake = await invoke('test:schedule:awake', {});
  const r = live.id;
  const workdir = (await invoke('test:agents:get', { id: r })).workdir;
  checks.runs = !!live && live.title === 'Scheduled test agent' && existsSync(join(workdir, 'log.txt')) && awake.active;
  notes.push(`runs: ${live?.agent} "${live?.title}" step ${live?.steps}, keep awake ${awake.active}`);

  // Close the window again, then stop from the tray.
  execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid}).CloseMainWindow() | Out-Null`]);
  await sleep(1000);
  const hidden = (await invoke('test:window:show', {})).visible === false;
  const t0 = Date.now();
  const clicked = (await invoke('test:tray:click', { id: 'stop-all' })).clicked;
  const stopped = await until(async () => {
    const x = await invoke('test:agents:get', { id: r });
    return x.status === 'finished' && !x.live ? x : null;
  }, 15000);
  const ms = Date.now() - t0;
  await until(() => sleepers() === 0, 10000).catch(() => null);
  const slot = await until(async () => (await invoke('schedules:state', undefined)).recent.find((x) => x.scheduleId === s.id && x.state !== 'running' && x.state !== 'asking'), 15000).catch(() => null);
  await sleep(1500);
  const awakeAfter = await invoke('test:schedule:awake', {});
  checks.stoppedFromTray = hidden && clicked && stopped.stopReason === 'aborted' && ms < 8000 && sleepers() === 0 && !existsSync(join(workdir, 'slept.txt')) && slot?.state === 'failed' && !awakeAfter.active;
  notes.push(`tray stop: clicked ${clicked} with the window hidden ${hidden}, run ${stopped.status}/${stopped.stopReason} in ${ms} ms, shells left ${sleepers()}, slot ${slot?.state}: ${slot?.result}, keep awake after ${awakeAfter.active}`);

  // 3. It notifies: work failed (stopped) for the scheduled job.
  const failed = (await sent()).find((x) => x.type === 'workFailed' && x.title === 'Failed: Test agent');
  checks.notifies = !!ask && !!failed && failed.target.route === '/schedules';
  notes.push(`notifications: ${(await sent()).map((x) => `${x.type}: ${x.title}`).join(' | ')}`);

  // 4. It logs: the Activity Log has the whole chain.
  const all = (await invoke('activity:list', { limit: 200 })).entries.reverse();
  const chain = all.map((e) => `${e.actor}/${e.kind}/${e.outcome ?? '-'}`);
  const has = (actor, kind, outcome) => all.some((e) => e.actor === actor && e.kind === kind && (outcome === undefined || e.outcome === outcome));
  checks.logs = has('scheduler', 'slot', 'waiting') && has('owner', 'answer') && has('checker', 'run', null) && has('checker', 'tool', 'ok') && has('owner', 'stop_all') && has('checker', 'run', 'stopped') && has('scheduler', 'slot', 'failed') && all.filter((e) => e.runId === r).every((e) => e.way === 'test-way');
  notes.push(`activity: ${all.map((e) => e.summary).join(' | ')}`);
  void chain;
  void readFileSync;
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

const failedChecks = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failedChecks.length}/${Object.keys(checks).length} ok`);
process.exit(failedChecks.length ? 1 : 0);
