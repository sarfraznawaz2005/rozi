// TASK-218: owner approvals in Claude subscription runs, with the real Claude Code and Haiku.
// Uses a fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1 and the owner's signed-in Claude subscription.
// Run A: write_document (a visible effect), then ask_owner. The card waits on Needs You for HOLD_MS (the MCP call stays
// open), then Done with a note. Checks: the run ends done, the note reaches the model, the file was written once.
// Run B: the same task; Rozi is closed while the card waits. After a new start the run is needs_approval with the
// same card, and the ask_owner step did not run. Done starts it again and it asks again live; Cancel ends it. Port 9408.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9408;
const HOLD_MS = Number(process.env.HOLD_MS ?? 190_000);
const userData = mkdtempSync(join(tmpdir(), 'rozi-subask-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];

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
  return { page, close };
}
const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 180_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(500);
  }
}
const files = (dir) => (dir && existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.xlsx')) : []);

const NOTE = 'BLUE-42';
const TASK = {
  agent: 'checker',
  slot: 'main',
  system: 'You are a test agent. Follow the steps exactly.',
  prompt:
    'Step 1: call write_document once to save step1.xlsx with one sheet named "S" and one row ["started"]. ' +
    'Step 2: call ask_owner once with goal "Sign in to the test shop", done ["Saved step1.xlsx"], why "A person must sign in", steps ["Sign in", "Press Done"]. ' +
    'Step 3: when ask_owner returns, reply with only the owner\'s note text, nothing else. Do not call write_document again.',
  toolNames: ['write_document', 'ask_owner'],
  maxSteps: 8,
  runTokens: 400000,
};

let app = await launch();
let { page } = app;
await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
await page.reload();
await page.locator('main h1').first().waitFor();
const claude = await invoke(page, 'ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });

const cardOf = (id) => page.locator(`[data-testid="needs-you-item"][data-item="agent:${id}"]`);

// Run A: live wait, a long hold, then Done.
const a = (await invoke(page, 'test:agents:start', TASK)).id;
await page.evaluate(() => (location.hash = '#/needs-you'));
await until(async () => (await cardOf(a).count()) === 1 || (await invoke(page, 'test:agents:get', { id: a })).status !== 'running');
const rowA = await invoke(page, 'test:agents:get', { id: a });
checks.cardWhileRunning = rowA.status === 'running' && rowA.runner === 'subscription' && rowA.live === true;
checks.cardGoal = (await cardOf(a).getByTestId('needs-you-goal').textContent()) === 'Sign in to the test shop';
checks.firstStepDoneBeforeAsk = files(rowA.workdir).length === 1;
await sleep(HOLD_MS);
const held = await invoke(page, 'test:agents:get', { id: a });
checks.stillWaitsAfterHold = held.status === 'running' && held.live === true && (await cardOf(a).count()) === 1;
notes.push(`held ${Math.round(HOLD_MS / 1000)}s: ${held.status}`);
await cardOf(a).getByTestId('needs-you-note').fill(NOTE);
await cardOf(a).getByTestId('needs-you-done-continue').click();
const endA = await invoke(page, 'test:agents:wait', { id: a });
notes.push(`A: ${JSON.stringify({ status: endA.status, stop: endA.stopReason, text: endA.text, starts: endA.starts, tokens: endA.usedTokens, error: endA.error })}`);
checks.doneContinuesSameRun = endA.status === 'finished' && endA.stopReason === 'done' && endA.starts === 1;
checks.noteReachesModel = (endA.text ?? '').includes(NOTE);
checks.firstStepRanOnce = files(endA.workdir).length === 1;
checks.cardGone = (await cardOf(a).count()) === 0;

// Run B: Rozi closes while the card waits.
const b = (await invoke(page, 'test:agents:start', TASK)).id;
await until(async () => (await cardOf(b).count()) === 1);
const rowB = await invoke(page, 'test:agents:get', { id: b });
await app.close();
app = await launch();
({ page } = app);
const afterB = await invoke(page, 'test:agents:get', { id: b });
notes.push(`B after restart: ${JSON.stringify({ status: afterB.status, error: afterB.error })}`);
await page.evaluate(() => (location.hash = '#/needs-you'));
await until(async () => (await cardOf(b).count()) === 1, 20_000).catch(() => null);
checks.restartKeepsCard = afterB.status === 'needs_approval' && (await cardOf(b).count()) === 1 && /did not do the step/.test(afterB.error ?? '');
checks.nothingRanAfterRestart = files(rowB.workdir).length <= 1 && !afterB.live;
// Done after the restart: the run starts again from its task (no kept yes) and asks again live.
await cardOf(b).getByTestId('needs-you-note').fill('RED-7');
await cardOf(b).getByTestId('needs-you-done-continue').click();
await until(async () => (await invoke(page, 'test:agents:get', { id: b })).starts === 2 && (await cardOf(b).count()) === 1);
const again = await invoke(page, 'test:agents:get', { id: b });
notes.push(`B after Done: ${JSON.stringify({ status: again.status, starts: again.starts, live: again.live })}`);
checks.doneAfterRestartAsksAgain = again.status === 'running' && again.starts === 2 && again.live === true;
await cardOf(b).getByTestId('needs-you-cancel').click();
await page.getByRole('button', { name: 'Cancel task' }).click();
await until(async () => (await invoke(page, 'test:agents:get', { id: b })).status === 'finished', 20_000);
checks.cancelEnds = (await invoke(page, 'test:agents:get', { id: b })).stopReason === 'aborted';

await app.close();
for (const n of notes) console.log(n);
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
console.log(`${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
