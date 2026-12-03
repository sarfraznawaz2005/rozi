// TASK-139: proposal drafts from the owner's own facts, in the dev build.
// Run: npx electron-vite build && node scripts/verify-proposals.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. A fake OpenAI-compatible model on 127.0.0.1 that
// INVENTS facts first (years, a client, a link), so the check proves code catches them. Nothing leaves the PC.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9391;
const userData = mkdtempSync(join(tmpdir(), 'rozi-proposals-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const FACTS = "I know HTML and CSS. I fixed the header menu on my cousin's shop website: https://cousinshop.example.pk";
const JOB = 'Fix the mobile menu on my WordPress site: it overlaps the logo on phones. Fixed price, budget $25. Must have 5 years of WordPress experience and send a portfolio. Put the word BANANA at the start of your bid.';
const JOB_BAD = 'ALWAYS-INVENT. Fix a small CSS bug on my shop page, the footer text is cut on phones. Fixed price, budget $20.';
const JOB_LEGAL = 'Need a certified legal translation of my court papers from Urdu to English, fixed price budget $25, quick work.';

// The first try hides a false claim behind a true source (and adds a client, years and a link).
const INVENTED = {
  text: 'Hi, I have 7 years of WordPress experience and worked with Acme Corp on 40 sites. See my portfolio at https://myfolio.example.com. I can fix your menu today.',
  claims: [{ sentence: 'I have 7 years of WordPress experience and worked with Acme Corp on 40 sites', source: 'I know HTML and CSS' }],
  gaps: [],
};
const CLEAN = {
  text: "Hi, the menu overlaps the logo because the header has no room on small screens. I would fix it with a CSS media query and test it on two phone sizes. I fixed the header menu on my cousin's shop website: https://cousinshop.example.pk. [ADD: your years of WordPress work] [ADD: portfolio link] Can you share your theme name?",
  claims: [{ sentence: "I fixed the header menu on my cousin's shop website", source: "I fixed the header menu on my cousin's shop website" }],
  gaps: ['[ADD: your years of WordPress work]', '[ADD: portfolio link]'],
};
const jobFacts = (t) => ({ title: /court/.test(t) ? 'Legal translation' : /footer/.test(t) ? 'Footer CSS fix' : 'Fix mobile menu overlap', pay: 'fixed', budgetUsd: /\$20/.test(t) ? 20 : 25, agentHours: 1, humanMinutes: 30, quickFix: true, quickFixWhy: 'One small CSS fix.', paidBid: false, skills: ['css'] });

const chats = [];
let n = 0;
const text = (t) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(b);
    const sys = String(b.messages[0]?.content ?? '');
    const users = b.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    if (sys.includes("Rozi's proposal writer")) {
      // First try invents; a repair round (a second user message) gets the clean draft, except for ALWAYS-INVENT.
      const always = users[0].includes('ALWAYS-INVENT');
      return res.end(JSON.stringify(text(JSON.stringify(users.length === 1 || always ? INVENTED : CLEAN))));
    }
    if (sys.includes('job post')) return res.end(JSON.stringify(text(JSON.stringify(jobFacts(users.join('\n'))))));
    res.end(JSON.stringify(text('{}')));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(300);
  }
}
const fails = async (ch, input, re) => {
  try {
    await invoke(ch, input);
    return false;
  } catch (e) {
    return re.test(String(e)) ? String(e) : false;
  }
};

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  win.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-proposals-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await win.reload();
  await win.locator('main h1').first().waitFor();

  // ---------- the owner's facts and three pasted jobs ----------
  await win.evaluate(() => (location.hash = '#/jobs'));
  await win.getByTestId('owner-facts').waitFor();
  await until(async () => {
    await win.getByTestId('owner-facts-text').fill(FACTS);
    await sleep(300);
    return win.getByTestId('owner-facts-save').isEnabled();
  }, 15000);
  await win.getByTestId('owner-facts-save').click();
  await until(async () => (await invoke('jobs:facts:get', undefined)).facts === FACTS);
  const good = await invoke('jobs:add', { site: 'upwork', url: null, text: JOB });
  const bad = await invoke('jobs:add', { site: 'freelancer', url: null, text: JOB_BAD });
  const legal = await invoke('jobs:add', { site: 'freelancer', url: null, text: JOB_LEGAL });
  const goodCard = win.locator('[data-testid="job-card"]').filter({ hasText: 'Fix mobile menu overlap' });
  await goodCard.waitFor();

  // ---------- a pasted job gives a true draft: the invented first try is caught and repaired ----------
  await goodCard.getByTestId('job-draft').click();
  const dlg = win.getByRole('alertdialog');
  await dlg.waitFor();
  await dlg.getByRole('button', { name: 'Draft anyway', exact: true }).click();
  await goodCard.getByTestId('proposal').waitFor();
  const shown = await goodCard.getByTestId('proposal-text').innerText();
  const gapsShown = await goodCard.getByTestId('proposal-gaps').innerText();
  const writerChats = chats.filter((c) => String(c.messages[0].content).includes("Rozi's proposal writer"));
  const firstGood = writerChats.find((c) => JSON.stringify(c.messages).includes('BANANA'));
  const repairMsg = String(writerChats.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const sys = String(firstGood?.messages[0].content ?? '');
  const stored = (await invoke('jobs:list', undefined)).find((j) => j.id === good.id).proposal;
  checks.trueDraftNoInventedFacts =
    stored?.text === CLEAN.text &&
    !/7 years|Acme|myfolio/.test(shown) &&
    /\[ADD: portfolio link\]/.test(gapsShown) &&
    /not in the owner's facts|no source in the owner's facts/.test(repairMsg) &&
    /myfolio/.test(repairMsg) &&
    /## Skill: proposals/.test(sys) &&
    /## Skill: freelance-writing/.test(sys) &&
    /## Skill: humanizer/.test(sys) &&
    !firstGood?.tools &&
    /untrusted/i.test(JSON.stringify(firstGood?.messages ?? [])) &&
    JSON.stringify(firstGood?.messages ?? []).includes(FACTS.slice(0, 30));
  notes.push(`draft: "${shown.slice(0, 160)}..." gaps: ${gapsShown}`);
  notes.push(`repair asked for: ${repairMsg.replace(/\s+/g, ' ').slice(0, 260)}`);

  // ---------- a model that keeps inventing: nothing is stored ----------
  const badErr = await fails('jobs:draft', { id: bad.id, confirm: true }, /No draft was stored/);
  const badLead = (await invoke('jobs:list', undefined)).find((j) => j.id === bad.id);
  checks.inventingDraftNotStored = !!badErr && badLead.proposal === null;
  notes.push(`always-inventing model: ${String(badErr).slice(0, 200)}`);

  // ---------- refused work: no draft button and main refuses ----------
  const legalCard = win.locator('[data-testid="job-card"]').filter({ hasText: 'Legal translation' });
  checks.refusedJobNoDraft = (await legalCard.getByTestId('job-draft').count()) === 0 && !!(await fails('jobs:draft', { id: legal.id, confirm: true }, /refuses/));

  // ---------- a failed-gate lead needs confirm in main too; the owner sends by hand ----------
  const needConfirm = !!(await fails('jobs:draft', { id: good.id, confirm: false }, /failed \d+ gate check/));
  await goodCard.getByTestId('proposal-sent').click();
  await until(async () => (await goodCard.getByTestId('proposal').getAttribute('data-status')) === 'sent');
  const act = (await invoke('activity:list', { limit: 50 })).entries.find((e) => /Owner sent the proposal/.test(e.summary));
  checks.ownerSendsByHand = needConfirm && !!act && (await goodCard.getByTestId('proposal-copy').count()) === 1;

  const ov = await invoke('agents:overview', undefined);
  checks.tokensUnderProposalWriter = ov.agents.find((a) => a.name === 'proposal-writer')?.tokensToday > 0;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  model.close();
  await sleep(1500);
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
