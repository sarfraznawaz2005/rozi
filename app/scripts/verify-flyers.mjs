// TASK-082 dev check: text-and-template flyers.
// Run: npx electron-vite build && node scripts/verify-flyers.mjs
// Uses a fresh temp data folder. No AI. Writes scripts/shots/flyer-*.png and the sample flyers
// scripts/shots/samples/flyer-{a4-both,a5-ur,square-en}.{pdf,png}.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9366;
const out = new URL('./shots/', import.meta.url);
const samples = new URL('./shots/samples/', import.meta.url);
mkdirSync(samples, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-flyers-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const POINTS = `Free home delivery in Saddar | صدر میں مفت ہوم ڈیلیوری
Fresh every morning | ہر صبح تازہ
Wedding boxes on order | شادی کے ڈبے آرڈر پر`;

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData }, stdio: 'ignore' });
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
const pngSize = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });
const pdfPages = (b) => (b.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
const rgbOnly = (b) => !/\/DeviceCMYK|\/Separation|\/DeviceN|\/CalCMYK/.test(b.toString('latin1'));
/** MediaBox of the first page, in PDF points (72 per inch). */
const mediaBox = (b) => (/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(b.toString('latin1')) ?? []).slice(3, 5).map(Number);

async function pick(label, option) {
  await page.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option }).click();
}

/** Clicks Make, waits for new files, and copies them to the samples folder. */
async function makeFiles(order, sample) {
  const before = await invoke('flyers:get', { orderId: order.id });
  const stamp = before.files.find((f) => f.kind === 'pdf')?.madeAt ?? '';
  await page.getByTestId('flyer-make').click();
  let v;
  for (let i = 0; i < 60; i++) {
    v = await invoke('flyers:get', { orderId: order.id });
    const pdf = v.files.find((f) => f.kind === 'pdf');
    if (pdf && pdf.madeAt !== stamp && (await page.getByTestId('flyer-make').isEnabled())) break;
    await sleep(250);
  }
  const pdf = v.files.find((f) => f.kind === 'pdf');
  const png = v.files.find((f) => f.kind === 'png');
  copyFileSync(join(folderOf(order.id), pdf.name), new URL(`${sample}.pdf`, samples));
  copyFileSync(join(folderOf(order.id), png.name), new URL(`${sample}.png`, samples));
  const pdfBytes = readFileSync(join(folderOf(order.id), pdf.name));
  const pngBytes = readFileSync(join(folderOf(order.id), png.name));
  notes.push(`${sample}: pdf ${pdfBytes.length} bytes, ${pdfPages(pdfBytes)} page(s), box ${mediaBox(pdfBytes).join('x')} pt; png ${pngSize(pngBytes).w}x${pngSize(pngBytes).h}`);
  return { v, pdf, png, pdfBytes, pngBytes };
}
const goodPdf = (b, w, h) => {
  const [bw, bh] = mediaBox(b);
  return b.subarray(0, 5).toString() === '%PDF-' && pdfPages(b) === 1 && rgbOnly(b) && Math.abs(bw - w) < 2 && Math.abs(bh - h) < 2;
};

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const order = await invoke('orders:create', { customerName: 'Karachi Sweets', customerContact: '0300 1112223', service: 'flyer', request: 'Eid sale flyer for my mithai shop, Urdu and English.', pricePkr: 800 });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. A flyer order has "Make flyer". It starts with the shop's name, Both, A4. No headline blocks Make.
  await page.getByTestId('order-flyer').click();
  await page.getByTestId('flyer-work').waitFor();
  checks.shopFromOrder = (await page.getByTestId('flyer-shop').inputValue()) === 'Karachi Sweets';
  checks.bothFirst = (await page.getByRole('radio', { name: 'Both' }).getAttribute('aria-checked')) === 'true';
  checks.blockedWithoutHeadline = (await page.getByTestId('flyer-make').isDisabled()) && (await page.getByTestId('flyer-blocker').allTextContents()).includes('Add a headline.');

  // 2. A4, both languages, sunrise look. The owner types every word.
  await page.getByTestId('flyer-shop-ur').fill('کراچی سویٹس');
  await page.getByTestId('flyer-headline').fill('Eid sale on all mithai');
  await page.getByTestId('flyer-headline-ur').fill('تمام مٹھائی پر عید سیل');
  await page.getByTestId('flyer-offer').fill('20% OFF');
  await page.getByTestId('flyer-offer-ur').fill('۲۰ فیصد رعایت');
  await page.getByTestId('flyer-until').fill('Till 30 November');
  await page.getByTestId('flyer-until-ur').fill('30 نومبر تک');
  await page.getByTestId('flyer-phone').fill('0300 1112223');
  await page.getByTestId('flyer-address').fill('Saddar, Karachi');
  await page.getByTestId('flyer-points').fill(POINTS);
  await pick('Flyer icon', 'gift');
  const a4 = await makeFiles(order, 'flyer-a4-both');
  checks.wordsSaved = a4.v.work.points.length === 3 && a4.v.work.points[0].ur === 'صدر میں مفت ہوم ڈیلیوری' && a4.v.work.icon === 'gift';
  checks.a4Files = JSON.stringify(a4.v.files.map((f) => f.name)) === JSON.stringify(['Flyer - Karachi Sweets.pdf', 'Flyer - Karachi Sweets.png']);
  checks.a4PdfRgbOnePage = goodPdf(a4.pdfBytes, 595.3, 842); // A4 in points
  checks.a4PngSharp = pngSize(a4.pngBytes).w === 794 * 2 && pngSize(a4.pngBytes).h === 1123 * 2;
  checks.noBlockers = a4.v.blockers.length === 0 && (await page.getByTestId('flyer-blocker').count()) === 0;
  const shown = (await page.getByTestId('flyer-check').allTextContents()).join('\n');
  checks.amountsListed = /Amounts on the flyer: 20%\. Check each one with the shop\./.test(shown) && /Read every word and price/.test(shown);

  await page.getByTestId('flyer-preview-btn').click();
  await page.getByTestId('flyer-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('flyer-dialog-a4.png', out), await page.screenshot());

  // 3. A5 handbill in Urdu, ocean look.
  await page.getByRole('radio', { name: /Urdu/ }).click();
  await page.getByRole('radio', { name: 'Ocean' }).click();
  await pick('Flyer size', /A5/);
  const a5 = await makeFiles(order, 'flyer-a5-ur');
  checks.a5Urdu = a5.v.work.lang === 'ur' && a5.v.work.look === 'ocean' && a5.v.work.size === 'a5';
  checks.a5PdfRgbOnePage = goodPdf(a5.pdfBytes, 419.25, 595.5); // 559 x 794 px at 72/96
  checks.a5PngSharp = pngSize(a5.pngBytes).w === 559 * 2 && pngSize(a5.pngBytes).h === 794 * 2;

  // 4. Square for WhatsApp in English, black and white. Same file names, so the files are replaced.
  await page.getByRole('radio', { name: 'English' }).click();
  await page.getByRole('radio', { name: 'Black and white' }).click();
  await pick('Flyer size', /Square/);
  const sq = await makeFiles(order, 'flyer-square-en');
  checks.squarePng = pngSize(sq.pngBytes).w === 1080 && pngSize(sq.pngBytes).h === 1080 && sq.v.files.length === 2;
  checks.squarePdfRgbOnePage = goodPdf(sq.pdfBytes, 810, 810);

  // 5. A price in a point shows in the amounts check. A missing phone shows as a check, not a block.
  await page.getByTestId('flyer-points').fill(POINTS + '\nBox of 1 kg Rs 1,500 | ایک کلو کا ڈبہ ۱۵۰۰ روپے');
  await page.getByTestId('flyer-phone').fill('');
  await page.getByTestId('flyer-save').click();
  await page.getByTestId('flyer-check').first().waitFor();
  const after = (await page.getByTestId('flyer-check').allTextContents()).join('\n');
  checks.priceAndPhoneChecks = /Rs 1,500/.test(after) && /No phone number/.test(after) && (await page.getByTestId('flyer-make').isEnabled());

  // 6. The order's checks clear when the flyer changes. Main refuses other files and other orders.
  await invoke('orders:check', { id: order.id, item: 'flyer-print', ticked: true });
  const cur = await invoke('flyers:get', { orderId: order.id });
  await invoke('flyers:save', { orderId: order.id, work: { ...cur.work, phone: '0300 1112223' } });
  const [o] = await invoke('orders:list', { filter: 'active' });
  checks.editClearedChecks = o.checklist.items.every((i) => i.tickedAt === null);
  checks.openRefusesOtherFiles = /did not make/.test(await invoke('flyers:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message)));
  const cv = await invoke('orders:create', { customerName: 'Ayesha', customerContact: null, service: 'cv', request: 'CV please', pricePkr: 800 });
  checks.refusesOtherOrders = /not a flyer/.test(await invoke('flyers:get', { orderId: cv.id }).then(() => 'ok', (e) => String(e.message)));
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('flyer-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(err);
  checks.ranToEnd = false;
} finally {
  await browser.close().catch(() => {});
  child.kill();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
