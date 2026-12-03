// Epic 5B (TASK-108, 109, 111, 112, 113): the Earning Ways page, payout and AI image settings, readiness, recheck.
// Run: npx electron-vite build && node scripts/verify-ways-page.mjs [--claude]
// Fresh temp data folder, ROZI_TEST_HOOKS=1, ROZI_TEST_TOASTS=fake, a fake OpenAI-compatible server on 127.0.0.1
// (chat and images; nothing leaves the PC). The owner's steps are real clicks on the pages.
//   --claude also reads one pasted rule text with the owner's Claude subscription (Haiku, a few tokens).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9379;
const userData = mkdtempSync(join(tmpdir(), 'rozi-ways-page-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

let chat = [];
let imageCalls = 0;
let n = 0;
const reply = (msg) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/images/generations') {
      imageCalls++;
      return res.end(JSON.stringify({ created: 0, data: [{ b64_json: PNG }] }));
    }
    if (req.url === '/v1/chat/completions') {
      const b = JSON.parse(body);
      const system = b.messages.find((m) => m.role === 'system')?.content ?? '';
      if (String(system).includes('You read the rules of one earning website')) {
        // The rule reader: the pasted text says AI work is banned now and the minimum is $100.
        return res.end(JSON.stringify(reply({ role: 'assistant', content: JSON.stringify({ paysCountry: 'yes', aiRule: 'banned', botRule: 'unknown', payoutMinimumUsd: 100, payoutDaysWorst: null, upfrontCostUsd: 0, notes: ['AI-generated work is not allowed.'] }) })));
      }
      return res.end(JSON.stringify(reply(chat.shift() ?? { role: 'assistant', content: 'done' })));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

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
const row = (id) => page.locator(`[data-testid="way-row"][data-way="${id}"]`);
const pick = async (label, option) => {
  await page.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
  await sleep(300);
};
const confirmWith = async (label, text) => {
  const dlg = page.getByRole('alertdialog');
  await dlg.waitFor();
  const shown = await dlg.innerText();
  await dlg.getByRole('button', { name: label, exact: true }).click();
  await dlg.waitFor({ state: 'detached' });
  return text ? shown.includes(text) : shown;
};
const view = async (id) => (await invoke('ways:list', undefined)).ways.find((v) => v.way.id === id);

try {
  await launch();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-ways-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await page.reload();
  await page.locator('main h1').first().waitFor();

  // ---------- TASK-108: Payoneer off hides Fiverr; turning it on in Settings (fee shown) shows the extra ways ----------
  await go('#/ways');
  const before = await page.locator('[data-testid="way-row"]').count();
  const fiverrHidden = (await row('fiverr').count()) === 0 && (await row('etsy').count()) === 0;
  await go('#/settings');
  await page.getByRole('switch', { name: 'Payoneer' }).click();
  const feeShown = await confirmWith('Turn on', '$29.95');
  await go('#/ways');
  await row('fiverr').waitFor({ timeout: 10000 });
  checks.payoneerOnShowsExtraWays = fiverrHidden && feeShown && (await row('etsy').count()) === 1 && (await page.locator('[data-testid="way-row"]').count()) > before;
  notes.push(`ways page: ${before} rows with Payoneer off, ${await page.locator('[data-testid="way-row"]').count()} after turning it on in Settings; fee shown in the dialog ${feeShown}`);

  // ---------- TASK-111: enable, pause, resume, disable, retire, bring back (clicks) ----------
  const up = row('upwork');
  await up.getByRole('switch').click();
  const gateWarned = await confirmWith('Turn on', 'quick earning gate');
  await up.getByText('Running').waitFor();
  await up.getByTestId('way-pause').click();
  await up.getByText('Paused', { exact: true }).waitFor();
  const pausedRuns = (await view('upwork')).gate.active;
  await up.getByTestId('way-pause').click();
  await up.getByText('Running').waitFor();
  await up.getByRole('switch').click();
  await up.getByText('Running').waitFor({ state: 'detached' });
  const offOk = (await view('upwork')).way.enabled === false;
  await up.getByRole('switch').click();
  await confirmWith('Turn on');
  await up.getByText('Running').waitFor();
  // workchest needs a test: its switch is off and disabled.
  const testDisabled = await row('workchest').getByRole('switch').isDisabled();
  await row('freelancer').getByRole('switch').click();
  await confirmWith('Turn on');
  await row('freelancer').getByTestId('way-retire').click();
  await confirmWith('Retire');
  await row('freelancer').waitFor({ state: 'detached' });
  await pick('Show', 'Retired');
  await row('freelancer').waitFor();
  const retired = await view('freelancer');
  await row('freelancer').getByTestId('way-restore').click();
  await row('freelancer').waitFor({ state: 'detached' });
  await pick('Show', 'You can use');
  const back = await view('freelancer');
  checks.enableDisablePauseRetire = gateWarned && pausedRuns === false && offOk && testDisabled && retired.way.state === 'retired' && !retired.way.enabled && back.way.state === 'active' && !back.way.enabled;
  notes.push(`controls: gate warning ${gateWarned}, paused runs ${pausedRuns}, off ${offOk}, workchest switch disabled ${testDisabled}, retired ${retired.way.state}/${retired.way.enabled}, back ${back.way.state}/${back.way.enabled}`);

  // ---------- TASK-112: readiness shows for each enabled way; ticking the steps makes it ready ----------
  const readyText = await up.getByTestId('way-readiness').innerText();
  await up.getByTestId('way-details').click();
  const steps = up.getByTestId('way-step');
  const nSteps = await steps.count();
  for (let i = 0; i < nSteps; i++) {
    await steps.nth(i).getByRole('checkbox').click();
    await sleep(300);
  }
  await up.getByText('Ready: earnings can arrive.').waitFor();
  const onWays = (await invoke('ways:list', undefined)).ways.filter((v) => v.way.enabled);
  checks.readinessPerEnabledWay = /3 of 5 things left/.test(readyText) && nSteps === 3 && onWays.every((v) => v.readiness.items.length >= 2) && (await page.locator('[data-testid="way-readiness"]').count()) === onWays.length;
  notes.push(`readiness: before "${readyText}", ${nSteps} steps ticked, enabled ways ${onWays.map((v) => v.way.id).join(', ')}`);

  // ---------- TASK-113: a changed rule makes an owner alert (pasted text, fake AI reader) ----------
  await up.getByTestId('way-recheck-text').fill('Upwork terms, December 2026: AI-generated work is not allowed on Upwork. The minimum withdrawal is $100 to a local bank in PKR.');
  await up.getByTestId('way-recheck-go').click();
  await up.getByText('Paused', { exact: true }).waitFor({ timeout: 15000 });
  const reason = await up.getByTestId('way-state-reason').innerText();
  const alert = (await invoke('test:notify:sent', {})).find((x) => x.type === 'humanAction' && x.title === 'Rules changed: Upwork small fixed jobs');
  const act = (await invoke('activity:list', { limit: 50 })).entries.find((e) => e.kind === 'way' && /Rules changed/.test(e.summary));
  checks.changedRuleAlertsOwner = !!alert && alert.target.route === '/ways' && alert.target.focus === 'upwork' && /AI rule is now "banned"/.test(reason) && !!act && (await view('upwork')).gate.active === false;
  notes.push(`recheck: "${reason}" | alert ${alert?.title} -> ${alert?.target.route} | activity "${act?.summary}"`);


  // ---------- TASK-109: AI images off removes the tool and hides the ways; on adds them and makes an image ----------
  const logosHidden = (await view('local-logos')).gate.shows === false;
  chat = [{ role: 'assistant', content: null, tool_calls: [{ id: 'i1', type: 'function', function: { name: 'generate_image', arguments: JSON.stringify({ prompt: 'A round bakery logo with a wheat icon, flat colours', size: '1024x1024', path: 'logo.png' }) } }] }, { role: 'assistant', content: 'done' }];
  const TASK = { agent: 'creator', title: 'Logo', slot: 'main', system: 'Make a logo.', prompt: 'Make one logo.', toolNames: ['generate_image'], maxSteps: 4, runTokens: 100000 };
  const r1 = await invoke('test:queue:wait', { id: (await invoke('test:queue:add', TASK)).id });
  const offRun = { calls: imageCalls, file: existsSync(join(r1.workdir, 'logo.png')) };
  await go('#/settings');
  await page.getByRole('switch', { name: 'Make images with AI' }).click();
  await page.getByTestId('image-provider').waitFor();
  await page.getByTestId('image-provider-save').click();
  await sleep(500);
  await go('#/ways');
  const logosShown = (await row('local-logos').count()) === 1;
  chat = [{ role: 'assistant', content: null, tool_calls: [{ id: 'i2', type: 'function', function: { name: 'generate_image', arguments: JSON.stringify({ prompt: 'A round bakery logo with a wheat icon, flat colours', size: '1024x1024', path: 'logo.png' }) } }] }, { role: 'assistant', content: 'done' }];
  const r2 = await invoke('test:queue:wait', { id: (await invoke('test:queue:add', TASK)).id });
  const png = join(r2.workdir, 'logo.png');
  const usage = (await invoke('ai:usage:recent', { limit: 20 })).find((u) => u.slot === 'image');
  checks.aiImageSwitch = logosHidden && offRun.calls === 0 && !offRun.file && logosShown && imageCalls === 1 && existsSync(png) && readFileSync(png).toString('base64') === PNG && !!usage && usage.ok;
  notes.push(`images: off -> logos hidden ${logosHidden}, image calls ${offRun.calls}, file ${offRun.file}; on -> logos shown ${logosShown}, image calls ${imageCalls}, file ${existsSync(png)}, usage row ${usage?.slot} ${usage?.outputTokens} tokens`);

  // ---------- restart: everything survives; a recheck that came due asks at start ----------
  // Upwork was turned on and last checked 31 days ago (dev-only hook). Rozi looks for due rechecks at start.
  await invoke('test:ways:backdate', { id: 'upwork', days: 31 });
  await close();
  await launch();
  const after = { up: await view('upwork'), free: await view('freelancer') };
  checks.survivesRestart = after.up.way.enabled && after.up.way.state === 'paused' && after.up.readiness.ready && after.free.way.state === 'active' && after.up.way.aiPolicy === 'banned';
  const due = await (async () => {
    for (let i = 0; i < 20; i++) {
      const x = (await invoke('test:notify:sent', {})).find((m) => m.type === 'humanAction' && m.title === 'Recheck the rules of Upwork small fixed jobs');
      if (x) return x;
      await sleep(250);
    }
  })();
  await go('#/ways');
  await pick('Show', 'On');
  const badge = (await row('upwork').getByText('Recheck due').count()) === 1;
  const dueRow = (await invoke('activity:list', { limit: 50 })).entries.find((e) => e.kind === 'way' && /Monthly rule recheck due/.test(e.summary));
  checks.monthlyRecheckAsks = !!due && due.target.route === '/ways' && due.target.focus === 'upwork' && badge && !!dueRow && after.up.recheckDue;
  notes.push(`monthly: notification "${due?.title}", badge ${badge}, activity "${dueRow?.summary}"`);

  // ---------- --claude: one real rule read on the Claude subscription (Haiku) ----------
  if (process.argv.includes('--claude')) {
    const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    await invoke('ways:pause', { id: 'upwork', paused: false });
    const real = await invoke('ways:recheck', {
      id: 'upwork',
      text: 'Upwork payout terms (owner paste, December 2026). Freelancers in Pakistan can withdraw to a local bank account in PKR. The minimum withdrawal amount is $100. Using AI tools to create work is allowed only when you disclose it to the client. Bots and automated scripts are not allowed on Upwork.',
    });
    checks.claudeReadsRules = real.found.payoutMinimumUsd === 100 && real.found.aiRule === 'disclose' && real.found.botRule === 'banned' && real.found.paysCountry === 'yes';
    notes.push(`claude: found ${JSON.stringify({ ...real.found, notes: real.found.notes.length })}, outcome ${real.outcome}: ${real.changes.map((c) => c.text).join(' ')}`);
  }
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
