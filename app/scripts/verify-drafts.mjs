// Epic 3A dev check: subtitles (TASK-086), personal statements (TASK-088), worksheets (TASK-083).
// Run: npx electron-vite build && node scripts/verify-drafts.mjs [--claude] [--only=subtitles,statement,worksheet]
//   Default: a fake Ollama server on 127.0.0.1 (customer text may go only to private-data providers).
//   Each fake first reply has a planted error, so the code check and the repair round are checked.
//   --claude also runs each service once on the owner's Claude subscription (haiku), with training off.
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. Sample files go to %TEMP%\claude-shots\drafts\.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const mammoth = require('mammoth');
const PORT = 9367;
const CLAUDE = process.argv.includes('--claude');
const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '--only=subtitles,statement,worksheet').slice(7).split(',');
const outDir = join(process.env.TEMP ?? tmpdir(), 'claude-shots', 'drafts');
mkdirSync(outDir, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-drafts-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

/* ---------- fake replies ---------- */

const SRT = `1
00:00:01,000 --> 00:00:03,500
Welcome to Ali's Kitchen in Lahore.

2
00:00:04,000 --> 00:00:07,000
Today we make chicken karahi
for 4 people.

3
00:00:07,500 --> 00:00:10,000
You need 1 kg chicken and 3 tomatoes.

4
00:00:10,500 --> 00:00:13,000
Call 0300 1234567 to order.
`;
const SUB_GOOD = {
  parts: [
    { n: 1, text: 'لاہور میں علی کچن میں خوش آمدید۔', names: [{ from: "Ali's Kitchen", to: 'علی کچن' }, { from: 'Lahore', to: 'لاہور' }] },
    { n: 2, text: 'آج ہم 4 لوگوں کے لیے چکن کڑاہی بنائیں گے۔', names: [] },
    { n: 3, text: 'آپ کو 1 کلو چکن اور 3 ٹماٹر چاہئیں۔', names: [] },
    { n: 4, text: 'آرڈر کے لیے [[KEEP-A]] پر کال کریں۔', names: [] },
  ],
};
const SUB_PLANTED = structuredClone(SUB_GOOD);
SUB_PLANTED.parts[2].text = 'آپ کو 2 کلو چکن اور 3 ٹماٹر چاہئیں۔';

const PS_DRAFT = `i am Ayesha Khan from Multan and i want to study MSc Data Science at University of Leeds. i finish my BS Computer Science from Bahauddin Zakariya University in 2024 with CGPA 3.6. in my final year project i make a app that predict wheat crop yield for farmers in my area using weather data, it was very hard but i learn a lot about Python and machine learning.

after graduation i work at Systems Limited as junior data analyst for 1 year. i clean data and make dashboards in Power BI for a bank client. i see how data help people make better decision and this make me want to learn more deep.

i also teach free computer classes to 15 girls in my village on weekends because many girls there never use a computer. this teach me patience and how to explain hard things simple.

i choose Leeds because the course have modules in machine learning and data visualisation and i want to go back to Pakistan and help farmers with data. my email is ayesha.khan@gmail.com.`;
const PS_EDIT = `I am Ayesha Khan from Multan, and I wish to study the MSc Data Science at the University of Leeds. I completed my BS Computer Science at Bahauddin Zakariya University in 2024 with a CGPA of 3.6. For my final year project, I built an app that predicts wheat crop yield for farmers in my area using weather data. It was hard, but I learned a great deal about Python and machine learning.

After graduation, I worked at Systems Limited as a junior data analyst for 1 year. I cleaned data and built dashboards in Power BI for a bank client. I saw how data helps people make better decisions, and this made me want to learn more deeply.

I also teach free computer classes to 15 girls in my village at weekends, because many girls there have never used a computer. This has taught me patience and how to explain hard ideas simply.

I chose Leeds because the course has modules in machine learning and data visualisation. I want to return to Pakistan and help farmers with data. My email is [[KEEP-A]].`;
// Planted: the AI adds a CGPA it was not given, a company name, and an award.
const PS_INVENTED = PS_EDIT.replace('CGPA of 3.6', 'CGPA of 3.9').replace('for a bank client.', 'for a bank client and Google.').replace('learned a great deal', 'won an award and learned a great deal');

const WS_GOOD = {
  questions: [
    { type: 'mcq', text: 'Which part of a plant makes food?', options: ['Root', 'Leaf', 'Stem', 'Flower'], answer: 'B' },
    { type: 'mcq', text: 'Plants take in which gas for photosynthesis?', options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Hydrogen'], answer: 'C' },
    { type: 'blank', text: 'The green colour of leaves comes from ____.', options: [], answer: 'chlorophyll' },
    { type: 'truefalse', text: 'Roots take in water from the soil.', options: [], answer: 'True' },
    { type: 'short', text: 'Name two uses of the stem.', options: [], answer: 'It holds the plant up; it carries water and food.' },
  ],
};
// Planted: an MCQ with 3 options and one MCQ missing, a blank with no ____, and a True/False answer "Yes".
const WS_BAD = {
  questions: [
    { type: 'mcq', text: 'Which part of a plant makes food?', options: ['Root', 'Leaf', 'Stem'], answer: 'B' },
    { type: 'blank', text: 'The green colour of leaves comes from chlorophyll.', options: [], answer: 'chlorophyll' },
    { type: 'truefalse', text: 'Roots take in water from the soil.', options: [], answer: 'Yes' },
    { type: 'short', text: 'Name two uses of the stem.', options: [], answer: 'It holds the plant up.' },
  ],
};

const queues = {
  subtitles: [SUB_PLANTED, SUB_GOOD],
  worksheet: [WS_BAD, WS_GOOD],
  statement: [{ edited: PS_INVENTED, changes: ['Fixed grammar'] }, { edited: PS_EDIT, changes: ['Fixed grammar and tense', 'Joined short sentences'] }],
};
const chats = [];
const kindOf = (system) => (/translate text/i.test(system) ? 'subtitles' : /personal statement/i.test(system) ? 'statement' : /worksheet|exam paper/i.test(system) ? 'worksheet' : 'other');

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    if (req.url === '/api/chat') {
      const msg = JSON.parse(body || '{}');
      const kind = kindOf(msg.messages?.[0]?.content ?? '');
      chats.push({ kind, messages: msg.messages });
      const r = queues[kind]?.shift();
      return res.end(JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: r ? JSON.stringify(r) : 'no reply left' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

/* ---------- app ---------- */

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
let page;
for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.setViewportSize({ width: 1400, height: 950 });
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const folderOf = (id) => join(userData, 'customers', id);
const docxText = async (path) => (await mammoth.extractRawText({ path })).value;
const pdfPages = (b) => (b.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
const err = (p) => p.then(() => 'ok', (e) => String(e.message));

async function openLocal() {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
}
/** Waits until a button is enabled again after a step. */
async function settle(testId, ms = 60000) {
  await page.getByTestId(testId).waitFor();
  for (let i = 0; i < ms / 250; i++) {
    if (await page.getByTestId(testId).isEnabled()) return;
    await sleep(250);
  }
}
let fakeId = null;
let claudeId = null;
/** Runs fn on the owner's Claude subscription (haiku, training off), then goes back to the fake. */
async function withClaude(fn) {
  if (!claudeId) {
    await invoke('test:subscription:trainingOff', { off: true });
    claudeId = (await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' })).id;
  }
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: claudeId, modelId: 'claude-haiku-4-5-20251001' } });
  try {
    return await fn();
  } finally {
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: fakeId, modelId: 'fake' } });
  }
}

/* ---------- subtitles (TASK-086) ---------- */

async function subtitles() {
  const order = await invoke('orders:create', { customerName: "Ali's Kitchen", customerContact: '0300 1234567', service: 'subtitles', request: 'Urdu subtitles for my cooking video', pricePkr: 1500 });
  await openLocal();
  await page.getByTestId('order-subtitles').click();
  await page.getByTestId('sub-work').waitFor();
  await page.getByTestId('sub-title').fill('Karahi video');
  await page.getByTestId('sub-srt').fill(SRT);
  await page.getByTestId('sub-load').click();
  await page.getByTestId('sub-cue').nth(3).waitFor();
  checks.sub_loaded = (await page.getByTestId('sub-cue').count()) === 4 && (await page.getByTestId('sub-make').isDisabled());

  await page.getByTestId('sub-translate').click();
  await page.getByTestId('sub-count').filter({ hasText: '4 of 4' }).waitFor({ timeout: 60000 });
  const sent = chats.filter((c) => c.kind === 'subtitles');
  const allSent = JSON.stringify(sent.map((c) => c.messages));
  checks.sub_noTimesOrPhoneSent = sent.length === 2 && !/00:00|-->|0300 1234567/.test(allSent);
  checks.sub_repairRound = /number\(s\) 1/.test(JSON.stringify(sent[1]?.messages ?? []));
  const v = await invoke('subtitles:get', { orderId: order.id });
  checks.sub_phoneBack = v.work.cues[3].target.includes('0300 1234567') && v.blockers.length === 0;

  // An owner edit with a wrong number shows a check.
  await page.getByTestId('sub-target').nth(1).fill('آج ہم 6 لوگوں کے لیے چکن کڑاہی بنائیں گے۔');
  await page.getByTestId('sub-save').click();
  await page.getByTestId('sub-check').first().waitFor();
  checks.sub_editChecked = (await page.getByTestId('sub-check').allTextContents()).some((t) => /Cue 2: the number\(s\) 4/.test(t));
  await page.getByTestId('sub-target').nth(1).fill('آج ہم 4 لوگوں کے لیے چکن کڑاہی بنائیں گے۔');

  await page.getByTestId('sub-make').click();
  await page.getByTestId('sub-file').nth(1).waitFor({ timeout: 30000 });
  const made = await invoke('subtitles:get', { orderId: order.id });
  const names = made.files.map((f) => f.name);
  checks.sub_labelledNames = JSON.stringify(names) === JSON.stringify(['Subtitles (draft, not certified) - Karahi video.srt', 'Subtitles text (draft, not certified) - Karahi video.docx']);
  const srt = readFileSync(join(folderOf(order.id), names[0]), 'utf8');
  const times = [...srt.matchAll(/(\d\d:\d\d:\d\d,\d\d\d) --> (\d\d:\d\d:\d\d,\d\d\d)/g)].map((m) => `${m[1]}-${m[2]}`);
  const srcTimes = [...SRT.matchAll(/(\d\d:\d\d:\d\d,\d\d\d) --> (\d\d:\d\d:\d\d,\d\d\d)/g)].map((m) => `${m[1]}-${m[2]}`);
  checks.sub_srtTimesSame = srt.startsWith('\uFEFF1\r\n') && JSON.stringify(times) === JSON.stringify(srcTimes) && srt.includes('علی کچن');
  const copy = await docxText(join(folderOf(order.id), names[1]));
  checks.sub_copyLabelled = copy.includes('تصدیق شدہ ترجمہ نہیں') && copy.includes('آج ہم 4 لوگوں');
  copyFileSync(join(folderOf(order.id), names[0]), join(outDir, 'subtitles-fake.srt'));
  copyFileSync(join(folderOf(order.id), names[1]), join(outDir, 'subtitles-fake.docx'));
  checks.sub_openRefusesOther = /did not make/.test(await err(invoke('subtitles:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' })));
  await page.keyboard.press('Escape');

  if (CLAUDE) await withClaude(async () => {
    const real = await invoke('orders:create', { customerName: "Ali's Kitchen", customerContact: null, service: 'subtitles', request: 'Urdu subtitles for my cooking video', pricePkr: 1500 });
    await invoke('subtitles:load', { orderId: real.id, srt: SRT });
    const t0 = Date.now();
    const r = await invoke('subtitles:translate', { orderId: real.id, all: false }).catch((e) => ({ error: String(e.message) }));
    if (r.error) {
      checks.sub_claude = false;
      notes.push(`subtitles claude: ${r.error}`);
    } else {
      checks.sub_claude = r.model === 'claude-haiku-4-5-20251001' && r.work.cues.every((c) => /[؀-ۿ]/.test(c.target)) && r.blockers.length === 0;
      notes.push(`subtitles claude in ${Math.round((Date.now() - t0) / 1000)}s; checks ${r.checks.length}: ${r.checks.slice(0, 3).join(' | ')}`);
      const m = await invoke('subtitles:make', { orderId: real.id });
      copyFileSync(join(folderOf(real.id), m.files[0].name), join(outDir, 'subtitles-claude.srt'));
    }
  });
}

/* ---------- personal statement (TASK-088) ---------- */

async function statement() {
  const order = await invoke('orders:create', { customerName: 'Ayesha Khan', customerContact: null, service: 'personal-statement', request: 'Edit my personal statement for Leeds', pricePkr: 2000 });
  await openLocal();
  await page.getByTestId('order-statement').click();
  await page.getByTestId('ps-work').waitFor();
  await page.getByTestId('ps-source').fill('Please write my statement for Leeds.');
  checks.ps_shortDraftNoEdit = await page.getByTestId('ps-edit').isDisabled();
  await page.getByTestId('ps-purpose').fill('MSc Data Science, University of Leeds');
  await page.getByTestId('ps-limit').fill('500');
  await page.getByTestId('ps-source').fill(PS_DRAFT);
  await page.getByTestId('ps-edit').click();
  await page.getByTestId('ps-changes').waitFor({ timeout: 60000 });
  const sent = chats.filter((c) => c.kind === 'statement');
  const repair = JSON.stringify(sent[1]?.messages ?? []);
  checks.ps_inventedCaught = sent.length === 2 && /adds the number 3.9/.test(repair) && /adds the name \\"Google\\"/.test(repair) && /claim word \\"award\\"/.test(repair);
  checks.ps_emailNotSent = !JSON.stringify(sent.map((c) => c.messages)).includes('ayesha.khan@gmail.com');
  const v = await invoke('statements:get', { orderId: order.id });
  checks.ps_factsKept = v.work.edited.includes('CGPA of 3.6') && v.work.edited.includes('ayesha.khan@gmail.com') && !/3\.9|Google|award/.test(v.work.edited) && v.blockers.length === 0;

  // The owner types a new fact: shown as a check, not hidden.
  await page.getByTestId('ps-edited').fill(v.work.edited.replace('for 1 year', 'for 2 years'));
  await page.getByTestId('ps-save').click();
  await page.getByTestId('ps-check').first().waitFor();
  checks.ps_ownerEditChecked = (await page.getByTestId('ps-check').allTextContents()).some((t) => /the number 2, but the draft does not/.test(t));
  await page.getByTestId('ps-edited').fill(v.work.edited);
  await page.getByTestId('ps-make').click();
  await page.getByTestId('ps-file').nth(1).waitFor({ timeout: 30000 });
  const made = await invoke('statements:get', { orderId: order.id });
  const [docx, pdf] = made.files.map((f) => join(folderOf(order.id), f.name));
  const text = await docxText(docx);
  checks.ps_files = made.files.map((f) => f.name).join('|') === 'Personal statement - Ayesha Khan.docx|Personal statement - Ayesha Khan.pdf' && text.includes('CGPA of 3.6') && pdfPages(readFileSync(pdf)) >= 1;
  copyFileSync(docx, join(outDir, 'statement-fake.docx'));
  await page.keyboard.press('Escape');

  if (CLAUDE) await withClaude(async () => {
    const real = await invoke('orders:create', { customerName: 'Ayesha Khan', customerContact: null, service: 'personal-statement', request: 'Edit my personal statement for Leeds', pricePkr: 2000 });
    const cur = await invoke('statements:get', { orderId: real.id });
    await invoke('statements:save', { orderId: real.id, work: { ...cur.work, source: PS_DRAFT, purpose: 'MSc Data Science, University of Leeds', wordLimit: 400 } });
    const t0 = Date.now();
    const r = await invoke('statements:edit', { orderId: real.id }).catch((e) => ({ error: String(e.message) }));
    if (r.error) {
      checks.ps_claude = false;
      notes.push(`statement claude: ${r.error}`);
      return;
    }
    const newFacts = r.checks.filter((c) => /but the draft does not/.test(c));
    checks.ps_claude = r.model === 'claude-haiku-4-5-20251001' && r.blockers.length === 0 && newFacts.length === 0 && r.words.edited <= 400;
    notes.push(`statement claude in ${Math.round((Date.now() - t0) / 1000)}s; ${r.words.source} -> ${r.words.edited} words; checks: ${r.checks.join(' | ')}`);
    writeFileSync(join(outDir, 'statement-claude.txt'), `${r.work.edited}\n\nChanges:\n- ${r.work.changes.join('\n- ')}\n`);
  });
}

/* ---------- worksheet (TASK-083) ---------- */

async function worksheet() {
  const order = await invoke('orders:create', { customerName: 'Iqra Public School', customerContact: null, service: 'worksheet', request: 'Class 6 science worksheet on plants with answer key', pricePkr: 1000 });
  await openLocal();
  await page.getByTestId('order-worksheet').click();
  await page.getByTestId('ws-work').waitFor();
  await page.getByTestId('ws-school').fill('Iqra Public School');
  await page.getByTestId('ws-subject').fill('Science');
  await page.getByTestId('ws-grade').fill('Class 6');
  await page.getByTestId('ws-topic').fill('Plants');
  for (const [t, n] of Object.entries({ mcq: 2, blank: 1, truefalse: 1, short: 1, long: 0 })) await page.getByTestId(`ws-count-${t}`).fill(String(n));
  await page.getByTestId('ws-write').click();
  await page.getByTestId('ws-question').nth(4).waitFor({ timeout: 60000 });
  const sent = chats.filter((c) => c.kind === 'worksheet');
  const repair = JSON.stringify(sent[1]?.messages ?? []);
  checks.ws_badFormCaught = sent.length === 2 && /exactly 2 questions of type mcq/.test(repair) && /needs exactly 4 options/.test(repair) && /needs a blank/.test(repair) && /True or False/.test(repair);
  checks.ws_marksByCode = /total marks 6/.test(await page.getByTestId('ws-total').innerText());

  // A broken edit blocks Make; putting it back unblocks it.
  await page.getByTestId('ws-q-answer').nth(0).fill('E');
  await page.getByTestId('ws-save').click();
  await page.getByTestId('ws-blocker').first().waitFor();
  checks.ws_editChecked = (await page.getByTestId('ws-blocker').allTextContents()).some((t) => /Question 1 .*A, B, C or D/.test(t)) && (await page.getByTestId('ws-make').isDisabled());
  await page.getByTestId('ws-q-answer').nth(0).fill('B');

  await page.getByTestId('ws-make').click();
  await page.getByTestId('ws-file').nth(1).waitFor({ timeout: 30000 });
  const made = await invoke('worksheets:get', { orderId: order.id });
  checks.ws_files = made.files.map((f) => f.name).join('|') === 'Worksheet - Plants.pdf|Answer key - Plants.pdf' && made.files.every((f) => f.pages >= 1) && made.blockers.length === 0;
  for (const f of made.files) {
    const b = readFileSync(join(folderOf(order.id), f.name));
    checks[`ws_pdf_${f.name.startsWith('Worksheet') ? 'paper' : 'key'}`] = b.subarray(0, 5).toString() === '%PDF-' && pdfPages(b) === f.pages;
    copyFileSync(join(folderOf(order.id), f.name), join(outDir, f.name.startsWith('Worksheet') ? 'worksheet-fake.pdf' : 'answer-key-fake.pdf'));
  }
  const pv = await invoke('worksheets:preview', { orderId: order.id });
  writeFileSync(join(outDir, 'worksheet-page1.png'), Buffer.from(pv.png, 'base64'));
  await page.keyboard.press('Escape');

  if (CLAUDE) await withClaude(async () => {
    for (const lang of ['en', 'ur']) {
      const real = await invoke('orders:create', { customerName: 'Iqra Public School', customerContact: null, service: 'worksheet', request: 'Class 6 science worksheet on plants', pricePkr: 1000 });
      const cur = await invoke('worksheets:get', { orderId: real.id });
      await invoke('worksheets:save', { orderId: real.id, work: { ...cur.work, lang, school: 'Iqra Public School', subject: lang === 'ur' ? 'سائنس' : 'Science', grade: lang === 'ur' ? 'جماعت ششم' : 'Class 6', topic: lang === 'ur' ? 'پودے' : 'Plants', counts: { mcq: 5, blank: 3, truefalse: 3, short: 2, long: 1 } } });
      const t0 = Date.now();
      const r = await invoke('worksheets:write', { orderId: real.id, all: false }).catch((e) => ({ error: String(e.message) }));
      if (r.error) {
        checks[`ws_claude_${lang}`] = false;
        notes.push(`worksheet claude ${lang}: ${r.error}`);
        continue;
      }
      checks[`ws_claude_${lang}`] = r.model === 'claude-haiku-4-5-20251001' && r.blockers.length === 0 && r.work.questions.length === 14 && r.totalMarks === 5 + 3 + 3 + 4 + 5;
      notes.push(`worksheet claude ${lang} in ${Math.round((Date.now() - t0) / 1000)}s; ${r.work.questions.length} questions, ${r.totalMarks} marks`);
      const m = await invoke('worksheets:make', { orderId: real.id });
      for (const f of m.files) copyFileSync(join(folderOf(real.id), f.name), join(outDir, `${f.name.startsWith('Worksheet') ? 'worksheet' : 'answer-key'}-claude-${lang}.pdf`));
      writeFileSync(join(outDir, `worksheet-claude-${lang}.json`), JSON.stringify(r.work.questions, null, 2));
    }
  });
}

/* ---------- run ---------- */

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  fakeId = (await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: fakeUrl, defaultModel: 'fake' })).id;
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: fakeId, modelId: 'fake' } });
  const steps = { subtitles, statement, worksheet };
  const fake = Object.entries(steps).filter(([k]) => only.includes(k));
  for (const [, fn] of fake) await fn();
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  writeFileSync(join(outDir, 'drafts-fail.png'), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(e);
  checks.ranToEnd = false;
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
