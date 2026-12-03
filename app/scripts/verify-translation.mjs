// TASK-078 dev check: the English-Urdu translation service.
// Run: npx electron-vite build && node scripts/verify-translation.mjs [--claude]
//   Default: a fake Ollama server on 127.0.0.1 (customer text may go only to private-data providers).
//   Its first translation has two planted errors (a changed number, a dropped name), so the repair round is checked.
//   --claude also translates with the owner's Claude subscription (haiku), English to Urdu and Urdu to English.
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. Writes scripts/shots/tr-*.{png,pdf,docx,json}.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const mammoth = require('mammoth');
const PORT = 9360;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-tr-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const SOURCE = `Notice for the customers of Hussain Electronics, Multan.
From 1 December 2026, the shop opens at 10 am and closes at 9 pm.
Mr. Imran Qureshi is the new manager. Call him at 0300 1234567 or write to imran.q@gmail.com.
A CNIC copy is needed for every installment plan of 25,000 rupees or more.`;

const GOOD = {
  parts: [
    { n: 1, text: 'حسین الیکٹرانکس، ملتان کے گاہکوں کے لیے اطلاع۔', names: [{ from: 'Hussain Electronics', to: 'حسین الیکٹرانکس' }, { from: 'Multan', to: 'ملتان' }] },
    { n: 2, text: '1 دسمبر 2026 سے دکان صبح 10 بجے کھلے گی اور رات 9 بجے بند ہوگی۔', names: [] },
    { n: 3, text: 'عمران قریشی نئے مینیجر ہیں۔ انہیں [[KEEP-A]] پر کال کریں یا [[KEEP-B]] پر لکھیں۔', names: [{ from: 'Imran Qureshi', to: 'عمران قریشی' }] },
    { n: 4, text: '25,000 روپے یا اس سے زیادہ کے ہر قسط پلان کے لیے شناختی کارڈ کی کاپی ضروری ہے۔', names: [{ from: 'CNIC', to: 'شناختی کارڈ' }] },
  ],
};
// Planted errors: 10 am became 11, and "Imran Qureshi" became "Imran" and left the names list.
const PLANTED = structuredClone(GOOD);
PLANTED.parts[1].text = PLANTED.parts[1].text.replace('10', '11');
PLANTED.parts[2] = { n: 3, text: 'عمران نئے مینیجر ہیں۔ انہیں [[KEEP-A]] پر کال کریں یا [[KEEP-B]] پر لکھیں۔', names: [] };
const BACK = {
  parts: [
    { n: 1, text: 'Notice for the customers of Hussain Electronics, Multan.' },
    { n: 2, text: 'From 1 December 2026 the shop will open at 10 in the morning and close at 9 at night.' },
    { n: 3, text: 'Imran Qureshi is the new manager. Call him at [[KEEP-A]] or write at [[KEEP-B]].' },
    { n: 4, text: 'For every installment plan of 25,000 rupees or more, a copy of the CNIC is needed.' },
  ],
};
const UR_SOURCE = 'میں Excel اور QuickBooks جانتا ہوں۔ میری تنخواہ 40000 روپے ہے۔';
const UR_EN = { parts: [{ n: 1, text: 'I know Excel and QuickBooks. My salary is 40000 rupees.', names: [] }] };
const UR_BACK = { parts: [{ n: 1, text: 'میں Excel اور QuickBooks جانتا ہوں۔ میری تنخواہ 40000 روپے ہے۔' }] };

// ---------- fake Ollama server (native /api/chat) ----------
const draftReplies = [PLANTED, GOOD, UR_EN];
const backReplies = [BACK, BACK, UR_BACK];
const chats = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    if (req.url === '/api/chat') {
      const msg = JSON.parse(body || '{}');
      const isBack = /back to/.test(msg.messages?.[0]?.content ?? '');
      chats.push({ kind: isBack ? 'back' : 'draft', messages: msg.messages });
      const r = (isBack ? backReplies : draftReplies).shift();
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
const folderOf = (id) => join(userData, 'customers', id);
const savePreview = async (orderId, name) => {
  const p = await invoke('translation:preview', { orderId });
  writeFileSync(new URL(name, out), Buffer.from(p.png, 'base64'));
  return p;
};
const target = (i) => page.getByTestId('tr-target').nth(i);

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  const order = await invoke('orders:create', { customerName: 'Hussain Electronics', customerContact: '0300 1234567', service: 'translation', request: 'Shop notice for customers, into Urdu.', pricePkr: 1500 });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. The translation order has a "Translate" button. The owner pastes the original.
  await page.getByTestId('order-translate').click();
  await page.getByTestId('tr-work').waitFor();
  await page.getByTestId('tr-source').fill(SOURCE);
  await page.getByTestId('tr-title').fill('Shop notice');

  // 2. Translate. The first reply has the planted errors: code sends it back, the second passes. Then the back-translation.
  await page.getByTestId('tr-translate').click();
  await page.getByTestId('tr-back').nth(3).waitFor({ timeout: 20000 });
  checks.fourLines = (await page.getByTestId('tr-part').count()) === 4;
  const drafts = chats.filter((c) => c.kind === 'draft');
  const repairText = JSON.stringify(drafts[1]?.messages ?? []);
  checks.plantedNumberCaught = /number\(s\) 10 of the original are not in the translation/.test(repairText) && /number\(s\) 11 are in the translation/.test(repairText);
  checks.plantedNameCaught = /the name \\"Imran Qureshi\\" is not in the names list/.test(repairText);
  if (!checks.plantedNameCaught || !checks.plantedNumberCaught) notes.push(`repair: ${repairText.slice(-600)}`);
  const sent = JSON.stringify(chats.map((c) => c.messages));
  checks.aiSawNoPersonalData = !sent.includes('1234567') && !sent.includes('imran.q@') && sent.includes('[[KEEP-A]]') && sent.includes('Hussain Electronics');
  checks.personalDataPutBack = (await target(2).inputValue()).includes('0300 1234567') && (await target(2).inputValue()).includes('imran.q@gmail.com');
  checks.targetRtl = (await target(0).evaluate((el) => getComputedStyle(el).direction)) === 'rtl';
  checks.backShown = /Imran Qureshi is the new manager\. Call him at 0300 1234567/.test(await page.getByTestId('tr-back').nth(2).textContent());
  checks.noProblems = (await page.getByTestId('tr-ok').count()) === 1;
  await page.getByTestId('tr-preview-btn').click();
  await page.getByTestId('tr-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('tr-dialog-en-ur.png', out), await page.screenshot());

  // 3. A planted error in the owner's edit is listed, the back-translation is marked old, and the order's checks clear.
  await invoke('orders:check', { id: order.id, item: 'names', ticked: true });
  const line4 = await target(3).inputValue();
  await target(3).fill(line4.replace('25,000', '2,500'));
  await page.getByTestId('tr-save').click();
  await page.getByTestId('tr-checks').waitFor({ timeout: 10000 });
  const listed = await page.getByTestId('tr-checks').textContent();
  checks.ownerEditErrorListed = /Line 4: the number\(s\) 25000 of the original are not in the translation/.test(listed) && /back-translation is old/.test(listed);
  const [afterEdit] = await invoke('orders:list', { filter: 'active' });
  checks.editClearedChecks = afterEdit.checklist.items.every((i) => i.tickedAt === null);

  // 4. A gap blocks the files.
  await target(3).fill(`${line4} [ADD: unclear word]`);
  await page.getByTestId('tr-make').click();
  await page.getByTestId('tr-error').waitFor({ timeout: 10000 });
  checks.gapBlocksFiles = /Fix these first/.test(await page.getByTestId('tr-error').textContent()) && /fill the gap/.test(await page.getByTestId('tr-blockers').textContent());
  await target(3).fill(line4);
  await page.getByTestId('tr-back-btn').click();
  await page.getByTestId('tr-ok').waitFor({ timeout: 15000 });
  checks.backAgainClears = (await page.getByTestId('tr-checks').count()) === 0;

  // 5. Make the files: a PDF and a Word file in the order's folder.
  await page.getByTestId('tr-make').click();
  await page.getByTestId('tr-file').nth(1).waitFor({ timeout: 20000 });
  const names = await page.getByTestId('tr-file').allInnerTexts();
  checks.twoFilesListed = /Translation - Shop notice\.pdf/.test(names[0]) && /Translation - Shop notice\.docx/.test(names[1]);
  const pdf = join(folderOf(order.id), 'Translation - Shop notice.pdf');
  const docx = join(folderOf(order.id), 'Translation - Shop notice.docx');
  checks.pdfMade = existsSync(pdf) && readFileSync(pdf).subarray(0, 5).toString() === '%PDF-' && statSync(pdf).size > 5000;
  const docText = (await mammoth.extractRawText({ path: docx })).value;
  checks.docxHasText = docText.includes('عمران قریشی') && docText.includes('0300 1234567') && docText.includes('یہ تصدیق شدہ یا قانونی ترجمہ نہیں ہے');
  writeFileSync(new URL('tr-en-ur.pdf', out), readFileSync(pdf));
  writeFileSync(new URL('tr-en-ur.docx', out), readFileSync(docx));
  const pv = await savePreview(order.id, 'tr-en-ur.png');
  checks.previewIsA4 = pv.width === 794 && pv.height === 1123;

  // 6. The app glossary: 8 starting terms; the owner adds one.
  await page.locator('summary', { hasText: 'App glossary' }).click();
  await page.getByTestId('tr-glossary').waitFor();
  checks.glossaryStarts = (await page.getByTestId('tr-gl-en').count()) === 8;
  await page.getByTestId('tr-gl-add').click();
  await page.getByTestId('tr-gl-en').nth(8).fill('Hussain Electronics');
  await page.getByTestId('tr-gl-ur').nth(8).fill('حسین الیکٹرانکس');
  await page.getByTestId('tr-gl-save').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tr-gl-save"]')?.textContent === 'Saved', null, { timeout: 10000 });
  const gl = await invoke('translation:glossary:get', undefined);
  checks.glossarySaved = gl.length === 9 && gl.some((g) => g.en === 'Hussain Electronics');
  await page.keyboard.press('Escape');

  // 7. Main refuses legal translation, files Rozi did not make, and non-translation orders.
  const o2 = await invoke('orders:create', { customerName: 'Bilal', customerContact: null, service: 'translation', request: 'Some papers into Urdu.', pricePkr: 900 });
  const cur2 = await invoke('translation:get', { orderId: o2.id });
  await invoke('translation:save', { orderId: o2.id, work: { ...cur2.work, source: 'Please translate my court papers for the legal case.\nCase 1234.' } });
  const legal = await invoke('translation:translate', { orderId: o2.id }).then(() => 'translated', (e) => String(e.message));
  checks.refusesLegal = /legal or certified translation/.test(legal);
  const badOpen = await invoke('translation:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message));
  checks.openRefusesOtherFiles = /did not make/.test(badOpen);
  const cv = await invoke('orders:create', { customerName: 'Ayesha', customerContact: null, service: 'cv', request: 'CV please', pricePkr: 800 });
  checks.refusesNonTranslation = /not a translation order/.test(await invoke('translation:get', { orderId: cv.id }).then(() => 'ok', (e) => String(e.message)));

  // 8. Urdu to English: English words in the original stay.
  const o3 = await invoke('orders:create', { customerName: 'Kashif', customerContact: null, service: 'translation', request: 'My profile into English.', pricePkr: 800 });
  const cur3 = await invoke('translation:get', { orderId: o3.id });
  await invoke('translation:save', { orderId: o3.id, work: { ...cur3.work, direction: 'ur-en', source: UR_SOURCE } });
  const v3 = await invoke('translation:translate', { orderId: o3.id });
  checks.urduToEnglish = v3.work.parts[0].target === UR_EN.parts[0].text && v3.blockers.length === 0 && v3.checks.length === 0;
  const urEnSystem = chats.filter((c) => c.kind === 'draft').at(-1).messages[0].content;
  checks.urduToEnglishPrompt = /from Urdu \(Urdu script\) to English/.test(urEnSystem) && /روپے = rupees/.test(urEnSystem);

  // 9. Optional: real translations on the owner's Claude subscription (haiku). Customer text needs training off.
  if (process.argv.includes('--claude')) {
    await invoke('test:subscription:trainingOff', { off: true });
    const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    for (const [dir, src] of [
      ['en-ur', SOURCE],
      ['ur-en', `${UR_SOURCE}\nمیں نے 2019 سے 2023 تک ملتان میں علی ٹریڈرز میں کام کیا۔ میرا نمبر 0301 7654321 ہے۔`],
    ]) {
      const o = await invoke('orders:create', { customerName: 'Claude test', customerContact: null, service: 'translation', request: 'Translate this.', pricePkr: 800 });
      const cur = await invoke('translation:get', { orderId: o.id });
      await invoke('translation:save', { orderId: o.id, work: { ...cur.work, direction: dir, source: src, title: dir === 'en-ur' ? 'اطلاع' : 'Profile' } });
      const t0 = Date.now();
      const v = await invoke('translation:translate', { orderId: o.id }).catch((e) => ({ error: String(e.message) }));
      if (v.error) {
        checks[`claude_${dir}_translated`] = false;
        notes.push(`claude ${dir}: ${v.error}`);
        continue;
      }
      checks[`claude_${dir}_translated`] = v.model === 'claude-haiku-4-5-20251001' && v.work.parts.every((p) => p.target.trim() && p.back.trim());
      checks[`claude_${dir}_noBlockers`] = v.blockers.length === 0;
      checks[`claude_${dir}_phoneKept`] = v.work.parts.some((p) => p.target.includes(dir === 'en-ur' ? '0300 1234567' : '0301 7654321'));
      checks[`claude_${dir}_rightScript`] = v.work.parts.every((p) => (dir === 'en-ur' ? /[؀-ۿ]/.test(p.target) : /^[\x20-\x7E’]+$/.test(p.target)));
      notes.push(`claude ${dir} in ${Math.round((Date.now() - t0) / 1000)}s; blockers ${JSON.stringify(v.blockers)}; checks ${JSON.stringify(v.checks)}`);
      writeFileSync(new URL(`tr-claude-${dir}.json`, out), JSON.stringify(v.work, null, 2));
      if (!v.blockers.length) {
        await invoke('translation:make', { orderId: o.id });
        await savePreview(o.id, `tr-claude-${dir}.png`);
      }
    }
  }
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('tr-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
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
