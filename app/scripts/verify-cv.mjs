// TASK-077 dev check: the CV and cover letter service, in English and Urdu.
// Run: npx electron-vite build && node scripts/verify-cv.mjs [--claude]
//   Default: a fake Ollama server on 127.0.0.1 (customer text may go only to private-data providers).
//   Its first reply has a number that is not in the facts, so the repair round is checked too.
//   --claude also makes one English and one Urdu CV with the owner's Claude subscription (haiku).
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. Writes scripts/shots/cv-*.{png,pdf,json}.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { extractText, getDocumentProxy } from 'unpdf';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9359;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-cv-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const FACTS = `Ayesha Khan, Multan. 0300 1234567, ayesha.khan@gmail.com. CNIC 36302-1234567-2.
Wants a job as an accountant at a bank.
Work: Accounts assistant at Ali Traders, 2019 to 2022. Kept the daily cash book and made monthly sales reports in Excel.
Now: Cashier at City Pharmacy since 2022.
Education: B.Com from Bahauddin Zakariya University, 2018, 3.1 CGPA. Intermediate from Govt College Multan, 2015.
Skills: Excel, Tally, QuickBooks. Languages: Urdu, English, Punjabi.`;

const EN = {
  resume: {
    basics: { name: 'Ayesha Khan', label: 'Accountant', location: { city: 'Multan' }, summary: 'Accounts assistant and cashier. Keeps clean daily cash records and makes monthly sales reports in Excel.' },
    work: [
      { name: 'City Pharmacy', position: 'Cashier', startDate: '2022', endDate: 'Present', highlights: ['Runs the daily cash counter.'] },
      { name: 'Ali Traders', position: 'Accounts assistant', startDate: '2019', endDate: '2022', highlights: ['Kept the daily cash book.', 'Made monthly sales reports in Excel.'] },
    ],
    education: [
      { institution: 'Bahauddin Zakariya University', studyType: 'B.Com', endDate: '2018', score: '3.1 CGPA' },
      { institution: 'Govt College Multan', studyType: 'Intermediate', endDate: '2015' },
    ],
    skills: [{ name: 'Excel' }, { name: 'Tally' }, { name: 'QuickBooks' }],
    languages: [{ language: 'Urdu' }, { language: 'English' }, { language: 'Punjabi' }],
  },
  letter: {
    to: 'Hiring Manager',
    subject: 'Accountant job',
    paragraphs: [
      'I am writing to apply for the accountant job at your bank.',
      'At Ali Traders I kept the daily cash book and made monthly sales reports in Excel. Now I run the cash counter at City Pharmacy.',
      'I hold a B.Com from Bahauddin Zakariya University. I would be glad to meet you.',
    ],
    closing: 'Yours sincerely',
  },
};
const BAD = structuredClone(EN);
BAD.resume.work[0].highlights.push('Served 500 customers a day.');

const UR = {
  resume: {
    basics: { name: 'عائشہ خان', label: 'اکاؤنٹنٹ', location: { city: 'ملتان' }, summary: 'اکاؤنٹس اسسٹنٹ اور کیشیئر۔ روزانہ کیش کا صاف حساب اور ایکسل میں ماہانہ سیلز رپورٹس۔' },
    work: [
      { name: 'سٹی فارمیسی', position: 'کیشیئر', startDate: '2022', endDate: 'Present', highlights: ['روزانہ کیش کاؤنٹر سنبھالتی ہیں۔'] },
      { name: 'علی ٹریڈرز', position: 'اکاؤنٹس اسسٹنٹ', startDate: '2019', endDate: '2022', highlights: ['روزانہ کیش بک رکھی۔', 'ایکسل میں ماہانہ سیلز رپورٹس بنائیں۔'] },
    ],
    education: [
      { institution: 'بہاءالدین زکریا یونیورسٹی', studyType: 'بی کام', endDate: '2018', score: '3.1 CGPA' },
      { institution: 'گورنمنٹ کالج ملتان', studyType: 'انٹرمیڈیٹ', endDate: '2015' },
    ],
    skills: [{ name: 'Excel' }, { name: 'Tally' }, { name: 'QuickBooks' }],
    languages: [{ language: 'اردو' }, { language: 'انگریزی' }, { language: 'پنجابی' }],
  },
  letter: {
    to: 'محترم مینیجر صاحب',
    subject: 'اکاؤنٹنٹ کی نوکری',
    paragraphs: ['میں آپ کے بینک میں اکاؤنٹنٹ کی نوکری کے لیے درخواست دیتی ہوں۔', 'علی ٹریڈرز میں میں نے روزانہ کیش بک رکھی اور ایکسل میں ماہانہ رپورٹس بنائیں۔'],
    closing: 'آپ کی مخلص',
  },
};

// ---------- fake Ollama server (native /api/chat) ----------
const replies = [BAD, EN, UR];
const chats = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    if (req.url === '/api/chat') {
      chats.push(JSON.parse(body || '{}'));
      const r = replies.shift();
      return res.end(
        JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: r ? JSON.stringify(r) : 'no reply left' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }),
      );
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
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
const pdfText = async (path) => (await extractText(await getDocumentProxy(new Uint8Array(readFileSync(path))), { mergePages: true })).text;
const folderOf = (id) => join(userData, 'customers', id);
const savePreview = async (orderId, kind, name) => {
  const p = await invoke('cv:preview', { orderId, kind });
  writeFileSync(new URL(name, out), Buffer.from(p.png, 'base64'));
  return p;
};

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  const order = await invoke('orders:create', { customerName: 'Ayesha Khan', customerContact: '0300 1234567', service: 'cv', request: FACTS, pricePkr: 800 });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. The CV order has a "Make CV" button. The work starts from the order's request.
  await page.getByTestId('order-cv').click();
  await page.getByTestId('cv-work').waitFor();
  checks.factsFromOrder = (await page.getByTestId('cv-source').inputValue()) === FACTS;

  // 2. Draft with AI (English). The first reply has an invented number: code sends it back, the second passes.
  await page.getByTestId('cv-draft').click();
  await page.getByTestId('cv-name').waitFor({ timeout: 20000 });
  checks.draftShown = (await page.getByTestId('cv-name').inputValue()) === 'Ayesha Khan' && (await page.getByTestId('cv-job').count()) === 2;
  checks.repairRound = chats.length === 2 && /500 are not in the customer's facts/.test(JSON.stringify(chats[1].messages));
  const sent = JSON.stringify(chats[0].messages);
  checks.aiSawNoContact = !sent.includes('1234567') && !sent.includes('ayesha.khan@') && sent.includes('Ali Traders');
  if (!checks.aiSawNoContact) notes.push(`sent: ${sent.slice(0, 300)} ... ${sent.match(/.{60}1234567.{20}|.{40}ayesha\.khan@.{20}/)?.[0]}`);
  checks.contactFilledByCode = (await page.getByTestId('cv-phone').inputValue()) === '0300 1234567' && (await page.getByTestId('cv-email').inputValue()) === 'ayesha.khan@gmail.com';
  checks.noProblems = (await page.getByTestId('cv-no-problems').count()) === 1;
  await page.getByTestId('cv-preview-cv').click();
  await page.getByTestId('cv-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('cv-dialog-en.png', out), await page.screenshot());

  // 3. Make the PDFs (English). They are in the order's folder and hold the facts.
  await page.getByTestId('cv-make').click();
  await page.getByTestId('cv-file').nth(1).waitFor({ timeout: 20000 });
  const names = await page.getByTestId('cv-file').allInnerTexts();
  checks.twoPdfsListed = names.length === 2 && /CV - Ayesha Khan\.pdf/.test(names[0]) && /Cover letter - Ayesha Khan\.pdf/.test(names[1]);
  const cvPdf = join(folderOf(order.id), 'CV - Ayesha Khan.pdf');
  const letterPdf = join(folderOf(order.id), 'Cover letter - Ayesha Khan.pdf');
  const cvText = await pdfText(cvPdf);
  const letterText = await pdfText(letterPdf);
  writeFileSync(new URL('cv-en.pdf', out), readFileSync(cvPdf));
  writeFileSync(new URL('cv-letter-en.pdf', out), readFileSync(letterPdf));
  checks.cvPdfHasFacts = /Ayesha Khan/.test(cvText) && /Ali Traders/.test(cvText) && /Bahauddin Zakariya University/.test(cvText) && /0300 1234567/.test(cvText) && /EXPERIENCE/.test(cvText);
  if (!checks.cvPdfHasFacts) notes.push(`cv pdf text: ${cvText.replace(/\s+/g, ' ').slice(0, 400)}`);
  checks.cvPdfNoCnic = !/36302/.test(cvText);
  checks.letterPdfHasText = /Hiring Manager/.test(letterText) && /apply for the accountant job/.test(letterText) && /Yours sincerely/.test(letterText);
  const enCv = await savePreview(order.id, 'cv', 'cv-en.png');
  await savePreview(order.id, 'letter', 'cv-letter-en.png');
  checks.previewIsA4 = enCv.width === 794 && enCv.height === 1123;

  // 4. An edit clears the order's checks. A gap blocks the PDF.
  await invoke('orders:check', { id: order.id, item: 'names', ticked: true });
  await page.getByTestId('cv-job').first().locator('input').nth(2).fill('[ADD: start month]');
  await page.getByTestId('cv-make').click();
  await page.getByTestId('cv-error').waitFor({ timeout: 10000 });
  checks.gapBlocksPdf = /Fill every \[ADD: \.\.\.\] gap first/.test(await page.getByTestId('cv-error').textContent());
  checks.gapListed = /Fill the gap: job 1 dates/.test((await page.getByTestId('cv-problems').textContent().catch(() => '')) ?? '');
  const [afterEdit] = await invoke('orders:list', { filter: 'active' });
  checks.editClearedChecks = afterEdit.checklist.items.every((i) => i.tickedAt === null);
  await page.getByTestId('cv-job').first().locator('input').nth(2).fill('2022');
  await page.getByTestId('cv-save').click();
  await page.getByTestId('cv-no-problems').waitFor({ timeout: 10000 });

  // 5. Urdu: switch the language and draft again. The page is right to left.
  await page.getByRole('radio', { name: /Urdu/ }).click();
  await page.getByTestId('cv-draft').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="cv-name"]')?.value === 'عائشہ خان', null, { timeout: 20000 });
  checks.urduDraft = (await page.getByTestId('cv-name').inputValue()) === 'عائشہ خان';
  checks.urduSystemPrompt = /Write every text in Urdu/.test(JSON.stringify(chats[2].messages));
  checks.urduEditorRtl = (await page.getByTestId('cv-name').evaluate((el) => getComputedStyle(el).direction)) === 'rtl';
  await page.getByTestId('cv-make').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="cv-file"]')].some((e) => e.textContent.includes('عائشہ خان')), null, { timeout: 20000 });
  const urNames = (await invoke('cv:get', { orderId: order.id })).files.map((f) => f.name);
  checks.urduPdfs = urNames.includes('CV - عائشہ خان.pdf') && urNames.includes('Cover letter - عائشہ خان.pdf');
  writeFileSync(new URL('cv-ur.pdf', out), readFileSync(join(folderOf(order.id), 'CV - عائشہ خان.pdf')));
  await savePreview(order.id, 'cv', 'cv-ur.png');
  await savePreview(order.id, 'letter', 'cv-letter-ur.png');
  await page.getByTestId('cv-preview-cv').click();
  await sleep(1200);
  writeFileSync(new URL('cv-dialog-ur.png', out), await page.screenshot());

  // 6. Main refuses: a file name Rozi did not make, and a draft for a non-CV order.
  const badOpen = await invoke('cv:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message));
  checks.openRefusesOtherFiles = /did not make/.test(badOpen);
  const tr = await invoke('orders:create', { customerName: 'Bilal', customerContact: null, service: 'translation', request: 'Translate my shop menu into Urdu.', pricePkr: 900 });
  const notCv = await invoke('cv:draft', { orderId: tr.id }).then(() => 'drafted', (e) => String(e.message));
  checks.refusesNonCvOrder = /not a CV order/.test(notCv);

  // 7. Optional: real CVs on the owner's Claude subscription (haiku). Customer text needs training off.
  if (process.argv.includes('--claude')) {
    await invoke('test:subscription:trainingOff', { off: true });
    const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    for (const lang of ['en', 'ur']) {
      const o = await invoke('orders:create', { customerName: 'Ayesha Khan', customerContact: null, service: 'cv', request: FACTS, pricePkr: 800 });
      const cur = await invoke('cv:get', { orderId: o.id });
      await invoke('cv:save', { orderId: o.id, work: { ...cur.work, lang, targetJob: 'Accountant at a bank' } });
      const t0 = Date.now();
      const v = await invoke('cv:draft', { orderId: o.id }).catch((e) => ({ error: String(e.message) }));
      if (v.error) {
        checks[`claude_${lang}_drafted`] = false;
        notes.push(`claude ${lang}: ${v.error}`);
        continue;
      }
      const r = v.work.resume;
      checks[`claude_${lang}_drafted`] = v.model === 'claude-haiku-4-5-20251001' && r.work.length >= 2 && v.work.letter.paragraphs.length >= 2;
      checks[`claude_${lang}_onlyFacts`] = v.problems.filter((p) => !p.startsWith('Fill the gap')).length === 0;
      checks[`claude_${lang}_contactByCode`] = r.basics.phone === '0300 1234567' && r.basics.email === 'ayesha.khan@gmail.com';
      if (lang === 'ur') checks.claude_ur_isUrdu = /[؀-ۿ]/.test(r.basics.summary || r.work[0].highlights.join(' ')) && /[؀-ۿ]/.test(v.work.letter.paragraphs[0]);
      notes.push(`claude ${lang} in ${Math.round((Date.now() - t0) / 1000)}s; problems: ${JSON.stringify(v.problems)}`);
      writeFileSync(new URL(`cv-claude-${lang}.json`, out), JSON.stringify(v.work, null, 2));
      if (!v.problems.some((p) => p.startsWith('Fill the gap'))) {
        await invoke('cv:make', { orderId: o.id });
        await savePreview(o.id, 'cv', `cv-claude-${lang}.png`);
        await savePreview(o.id, 'letter', `cv-claude-letter-${lang}.png`);
      } else notes.push(`claude ${lang}: left gaps for the owner, so no PDF was made`);
    }
  }
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('cv-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(err);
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
