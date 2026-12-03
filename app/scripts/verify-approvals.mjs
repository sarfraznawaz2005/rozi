// Epic 4B dev check: approval engine (TASK-096), desktop notifications and tray badge (TASK-097), Needs You (TASK-098).
// Run: npx electron-vite build && node scripts/verify-approvals.mjs
// Uses a fresh temp data folder, ROZI_TEST_HOOKS=1, and a fake OpenAI-compatible server on 127.0.0.1
// (no cost, nothing leaves the PC). A script cannot click a real Windows notification: the check sends the
// same "click" event Windows sends (test:notify:click), so the click is simulated. ROZI_TEST_TOASTS=fake keeps
// the notifications off the real desktop, so no real click can answer an item during the check.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9374;
const userData = mkdtempSync(join(tmpdir(), 'rozi-approvals-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// ---------- fake OpenAI-compatible server with a script ----------
const LOG_CMD = 'Add-Content -Path log.txt -Value ran';
let script = [];
const chats = [];
let n = 0;
const call = (name, args) => ({
  id: 'c' + ++n,
  object: 'chat.completion',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + n, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
});
const shell = () => call('run_shell', { command: LOG_CMD, reason: 'Write one log line for the check.' });
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const CARD = {
  goal: 'Publish the test product page',
  done: ['Wrote the product page', 'Wrote one log line'],
  links: ['https://example.com/sign-in'],
  screenshots: ['step-2.png'],
  why: 'The site asks for a sign-in, and only the owner may sign in.',
  steps: ['Open the sign-in link', 'Sign in with the shop account', 'Press Done, continue'],
};
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats.push(JSON.parse(body || '{}'));
      const next = script.shift() ?? answer('no script left');
      if (next === 'fail') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: { message: 'Bad request from the fake server.', type: 'invalid_request_error' } }));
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
async function launch() {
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
  await page.setViewportSize({ width: 1300, height: 950 });
  await page.locator('main h1').first().waitFor();
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  };
  return { page, close };
}
let app = await launch();
let page = app.page;
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const state = () => invoke('approvals:state', undefined);
const sent = () => invoke('test:notify:sent', {});
const logLines = (dir) => (existsSync(join(dir, 'log.txt')) ? readFileSync(join(dir, 'log.txt'), 'utf8').split(/\r?\n/).filter(Boolean).length : 0);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(250);
  }
}
const waiting = async (id) => (await state()).waiting.find((i) => i.ref === id);
async function go(hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.waitForFunction((h) => location.hash === h, hash);
  await sleep(400);
}
const TASK = { agent: 'checker', slot: 'main', system: 'You are a test agent.', prompt: 'Write one log line, then say done.', toolNames: ['run_shell', 'ask_owner'], maxSteps: 6, runTokens: 100000 };

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-approvals-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('settings:save', { shellMode: 'ask' });
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-096: an agent tool call waits; No means it never runs ----------
  script = [shell(), answer('OK, I did not write it.')];
  const r1 = (await invoke('test:agents:start', TASK)).id;
  const w1 = await invoke('test:agents:wait', { id: r1 });
  const i1 = await until(() => waiting(r1));
  checks.toolCallWaits = w1.status === 'needs_approval' && i1.kind === 'approval' && i1.calls[0]?.tool === 'run_shell';
  await go('#/approvals');
  const card1 = page.locator(`[data-testid="approval-item"][data-item="${i1.id}"]`);
  await card1.waitFor();
  checks.approvalShownOnPage = (await card1.getByTestId('approval-title').textContent()).includes('checker wants to use run_shell');
  await card1.getByTestId('approval-no').click();
  const d1 = await invoke('test:agents:wait', { id: r1 });
  await until(async () => (await invoke('test:agents:get', { id: r1 })).status === 'finished');
  const f1 = await invoke('test:agents:get', { id: r1 });
  checks.denyMeansNoRun = f1.status === 'finished' && logLines(f1.workdir) === 0 && !(await waiting(r1));
  notes.push(`deny: ${f1.status}/${f1.stopReason}, log lines ${logLines(f1.workdir)}; chat after no mentions it: ${JSON.stringify(chats.at(-1)?.messages ?? []).includes('The owner said no')}`);
  void d1;

  // ---------- TASK-096: no answer means no run, and the item survives a restart ----------
  script = [shell(), answer('Wrote it after your yes.')];
  const r2 = (await invoke('test:agents:start', TASK)).id;
  await invoke('test:agents:wait', { id: r2 });
  const i2 = await until(() => waiting(r2));
  const permission = (await sent()).find((s) => s.type === 'permission' && s.target.focus === i2.id);
  checks.permissionNotified = !!permission && permission.target.route === '/approvals';
  const tray1 = await invoke('test:tray:state', {});
  checks.trayBadge = tray1.count === 1 && tray1.dot && /1 approval waiting/.test(tray1.tooltip);
  const dash = await invoke('dashboard:today', undefined);
  checks.dashboardCounts = dash.approvals === 1 && dash.needsYou === 0;
  notes.push(`tray: ${JSON.stringify(tray1)}`);

  // Notification click (simulated): the window is hidden in the tray, the click shows it and opens the item.
  await go('#/');
  await invoke('test:window:show', { show: false });
  await sleep(500);
  const all = await sent();
  const clickIdx = all.findIndex((s) => s.target.focus === i2.id);
  await invoke('test:notify:click', { index: clickIdx });
  await page.waitForFunction(() => location.hash.startsWith('#/approvals'), null, { timeout: 10000 });
  await page.locator(`[data-testid="approval-item"][data-item="${i2.id}"].ring-2`).waitFor({ timeout: 10000 });
  checks.clickOpensExactItem = (await invoke('test:window:show', {})).visible === true;

  await sleep(12000); // let Windows keep the key that unlocks saved API keys before the restart
  const dir2 = (await invoke('test:agents:get', { id: r2 })).workdir;
  await app.close();
  await sleep(1000);
  checks.noAnswerNoRun = logLines(dir2) === 0;
  app = await launch();
  page = app.page;
  const after = await waiting(r2);
  checks.survivesRestart = !!after && after.id === i2.id;
  checks.oldItemsNotReplayed = (await sent()).length === 0 && (await invoke('test:tray:state', {})).count === 1;

  // Yes after the restart: the call runs once, then a "work done" notification opens the answered item.
  await go('#/approvals');
  await page.locator(`[data-testid="approval-item"][data-item="${i2.id}"]`).getByTestId('approval-yes').click();
  await until(async () => (await invoke('test:agents:get', { id: r2 })).status === 'finished');
  checks.yesRunsOnce = logLines(dir2) === 1 && (await invoke('test:agents:get', { id: r2 })).stopReason === 'done';
  const doneNote = await until(async () => (await sent()).find((s) => s.type === 'workDone' && s.target.focus === i2.id));
  checks.workDoneNotified = doneNote.target.route === '/approvals';
  await until(async () => (await state()).answered.find((a) => a.item.id === i2.id && a.outcome === 'done'));
  await invoke('test:notify:click', { index: (await sent()).findIndex((s) => s.type === 'workDone' && s.target.focus === i2.id) });
  await page.locator(`[data-testid="answered-row"][data-item="${i2.id}"][data-outcome="done"].ring-2`).waitFor({ timeout: 10000 });
  checks.workDoneOpensItem = true;

  // ---------- "work failed": a run that fails after the owner's yes ----------
  script = [shell(), 'fail'];
  const r3 = (await invoke('test:agents:start', TASK)).id;
  await invoke('test:agents:wait', { id: r3 });
  const i3 = await until(() => waiting(r3));
  await invoke('approvals:decide', { id: i3.id, action: 'yes' });
  await until(async () => (await invoke('test:agents:get', { id: r3 })).status === 'finished');
  const failNote = await until(async () => (await sent()).find((s) => s.type === 'workFailed' && s.target.focus === i3.id));
  checks.workFailedNotified = !!failNote;

  // ---------- TASK-098: Needs You. One step runs, the agent elevates, Rozi restarts, Done continues ----------
  await invoke('settings:save', { shellMode: 'always' });
  script = [shell(), call('ask_owner', CARD)];
  const r4 = (await invoke('test:agents:start', TASK)).id;
  const w4 = await invoke('test:agents:wait', { id: r4 });
  const i4 = await until(() => waiting(r4));
  writeFileSync(join(w4.workdir, 'step-2.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  checks.elevated = w4.status === 'needs_approval' && i4.kind === 'needs_you' && logLines(w4.workdir) === 1;
  const human = (await sent()).find((s) => s.type === 'humanAction' && s.target.focus === i4.id);
  checks.humanActionNotified = !!human && human.target.route === '/needs-you';
  const t4 = await invoke('test:tray:state', {});
  checks.trayCountsNeedsYou = /1 Needs You waiting/.test(t4.tooltip);

  await app.close();
  await sleep(1000);
  app = await launch();
  page = app.page;
  await go('#/needs-you');
  const card4 = page.locator(`[data-testid="needs-you-item"][data-item="${i4.id}"]`);
  await card4.waitFor();
  const steps = await card4.getByTestId('needs-you-steps').locator('li').allTextContents();
  const shotOk = await card4.getByTestId('needs-you-shot').count();
  checks.cardComplete =
    (await card4.getByTestId('needs-you-goal').textContent()) === CARD.goal &&
    (await card4.getByTestId('needs-you-done').locator('li').count()) === 2 &&
    (await card4.getByTestId('needs-you-why').textContent()) === CARD.why &&
    steps.join('|') === CARD.steps.join('|') &&
    (await card4.locator('a[href="https://example.com/sign-in"]').count()) === 1 &&
    shotOk === 1;
  script = [answer('I checked the sign-in and finished the page.')];
  const before = chats.length;
  await card4.getByTestId('needs-you-note').fill('Signed in as the shop account');
  await card4.getByTestId('needs-you-done-continue').click();
  await until(async () => (await invoke('test:agents:get', { id: r4 })).status === 'finished');
  const f4 = await invoke('test:agents:get', { id: r4 });
  const resumed = JSON.stringify(chats[before]?.messages ?? []);
  checks.resumesFromCheckpoint = f4.stopReason === 'done' && chats.length === before + 1 && resumed.includes('Done, continue') && resumed.includes('Signed in as the shop account');
  checks.finishedStepNotRepeated = logLines(f4.workdir) === 1;
  notes.push(`needs you: ${f4.status}/${f4.stopReason} "${f4.text}"; log lines ${logLines(f4.workdir)}; ${resumed.split('"role":"user"').length - 1} user message(s) sent after Done`);
  const done4 = await until(async () => (await sent()).find((s) => s.type === 'workDone' && s.target.focus === i4.id));
  checks.needsYouDoneNotified = done4.target.route === '/needs-you';

  // Cannot do: the agent is told; Cancel: the run ends and never runs again.
  script = [call('ask_owner', CARD), answer('The owner cannot sign in, so I stop here.')];
  const r5 = (await invoke('test:agents:start', TASK)).id;
  await invoke('test:agents:wait', { id: r5 });
  const i5 = await until(() => waiting(r5));
  await go('#/needs-you');
  const card5 = page.locator(`[data-testid="needs-you-item"][data-item="${i5.id}"]`);
  await card5.getByTestId('needs-you-note').fill('No phone for the code');
  await card5.getByTestId('needs-you-cannot').click();
  await until(async () => (await invoke('test:agents:get', { id: r5 })).status === 'finished');
  checks.cannotDoTellsAgent = JSON.stringify(chats.at(-1)?.messages ?? []).includes('The owner cannot do this step: No phone for the code');

  script = [call('ask_owner', CARD)];
  const r6 = (await invoke('test:agents:start', TASK)).id;
  await invoke('test:agents:wait', { id: r6 });
  const i6 = await until(() => waiting(r6));
  const chatsBefore6 = chats.length;
  await page.locator(`[data-testid="needs-you-item"][data-item="${i6.id}"]`).getByTestId('needs-you-cancel').click();
  await page.getByRole('button', { name: 'Cancel task' }).click();
  await until(async () => (await invoke('test:agents:get', { id: r6 })).status === 'finished');
  const f6 = await invoke('test:agents:get', { id: r6 });
  const resumeAfterCancel = await invoke('test:agents:resume', { id: r6 }).then(() => 'resumed', (e) => String(e.message));
  checks.cancelEndsRun = f6.stopReason === 'aborted' && chats.length === chatsBefore6 && /cannot go on/.test(resumeAfterCancel) && !(await waiting(r6));

  // ---------- schedule slot: the same engine; the slot's notification opens Approvals; done opens Schedules ----------
  const { timeZone } = await invoke('schedules:zone', undefined);
  const sch = await invoke('schedules:save', { name: 'Check backup', job: 'backup', time: '03:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'ask' });
  await invoke('test:schedule:backdate', { id: sch.id, minutes: 1 });
  await invoke('test:schedule:resume', undefined);
  const slotItem = await until(async () => (await state()).waiting.find((i) => i.source === 'schedule'));
  const slotNote = await until(async () => (await sent()).find((s) => s.type === 'permission' && s.target.focus === slotItem.id));
  await go('#/');
  void slotNote;
  await invoke('test:notify:click', { index: (await sent()).findIndex((s) => s.type === 'permission' && s.target.focus === slotItem.id) });
  const slotCard = page.locator(`[data-testid="approval-item"][data-item="${slotItem.id}"].ring-2`);
  await slotCard.waitFor({ timeout: 10000 });
  await slotCard.getByTestId('approval-yes').click();
  const slotDone = await until(async () => (await sent()).find((s) => s.type === 'workDone' && s.target.route === '/schedules'));
  await invoke('test:notify:click', { index: (await sent()).findIndex((s) => s.type === 'workDone' && s.target.route === '/schedules') });
  await page.locator(`[data-testid="slot-row"][data-focus-id="${slotItem.ref}"].ring-2`).waitFor({ timeout: 10000 });
  checks.slotThroughEngine = slotDone.target.focus === slotItem.ref;

  // ---------- each type can be off ----------
  await invoke('settings:save', { notifications: { permission: false, humanAction: true, workDone: true, workFailed: true } });
  const countBefore = (await sent()).length;
  await invoke('settings:save', { shellMode: 'ask' });
  script = [shell(), answer('ok')];
  const r7 = (await invoke('test:agents:start', TASK)).id;
  await invoke('test:agents:wait', { id: r7 });
  await until(() => waiting(r7));
  await sleep(500);
  const notifyLog = readFileSync(join(userData, 'logs', 'notify.log'), 'utf8');
  checks.typeOffNotShown = (await sent()).length === countBefore && /notification permission is off in Settings/.test(notifyLog);
  await invoke('approvals:decide', { id: `agent:${r7}`, action: 'no' });
  await until(async () => (await invoke('test:agents:get', { id: r7 })).status === 'finished');

  // ---------- a slot that asks at the launch check (missed while Rozi was closed) is notified ----------
  await invoke('settings:save', { notifications: { permission: true, humanAction: true, workDone: true, workFailed: true } });
  script = [shell(), answer('ok')];
  const r8 = (await invoke('test:agents:start', TASK)).id; // waits from before the restart: counted, not notified again
  await invoke('test:agents:wait', { id: r8 });
  await until(() => waiting(r8));
  const late = await invoke('schedules:save', { name: 'Launch ask', job: 'backup', time: '04:00', days: [0, 1, 2, 3, 4, 5, 6], timeZone, missedPolicy: 'ask' });
  await app.close();
  await sleep(500);
  // While Rozi is closed its slot time passes: set it in the database file through a short launch of the hook.
  app = await launch();
  page = app.page;
  await invoke('test:schedule:backdate', { id: late.id, minutes: 30 });
  await app.close();
  await sleep(500);
  app = await launch();
  page = app.page;
  const lateItem = await until(async () => (await state()).waiting.find((i) => i.source === 'schedule' && i.title.includes('Launch ask')));
  await sleep(500);
  const afterLaunch = await sent();
  checks.launchAskNotified = afterLaunch.some((x) => x.type === 'permission' && x.target.focus === lateItem.id) && !afterLaunch.some((x) => x.target.focus === `agent:${r8}`);
  notes.push(`after the launch: ${afterLaunch.map((x) => `${x.type} ${x.target.focus}`).join(', ')}`);
  await invoke('approvals:decide', { id: lateItem.id, action: 'no' });
  await invoke('approvals:decide', { id: `agent:${r8}`, action: 'no' });

  notes.push(`${(await sent()).length} notifications sent (silent test notifications; the real Windows notification is checked in the installed app)`);
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await app.close().catch(() => {});
  server.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
