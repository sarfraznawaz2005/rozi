// TASK-080 dev check: menus and price lists.
// Run: npx electron-vite build && node scripts/verify-menus.mjs
// Uses a fresh temp data folder. No AI. Writes scripts/shots/menu-*.png and the sample menus
// scripts/shots/samples/menu-{both,ur,en}.{pdf,png}.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9362;
const out = new URL('./shots/', import.meta.url);
const samples = new URL('./shots/samples/', import.meta.url);
mkdirSync(samples, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-menus-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const LINES = `# Karahi | کڑاہی | Half / Full
Chicken karahi | چکن کڑاہی | 950 / 1,800
Mutton karahi | مٹن کڑاہی | 1,600 / 3,100 | Fresh daily
White karahi | وائٹ کڑاہی | 1,050 / 2,000
# BBQ | باربی کیو
Chicken tikka | چکن تکہ | 450 | Leg or chest
Seekh kabab (4) | سیخ کباب | 600
Malai boti | ملائی بوٹی | 750
# Bread | روٹی
Roti | روٹی | 25
Naan | نان | 40
Garlic naan | لہسن نان | 90
# Drinks | مشروبات
Tea | چائے | 80
Lassi | لسی | 150
Soft drink 500ml | کولڈ ڈرنک | 120`;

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

/** Clicks Make, waits for new files, and copies them to the samples folder. */
async function makeFiles(order, sample) {
  const before = await invoke('menus:get', { orderId: order.id });
  const stamp = before.files.filter((f) => f.kind === 'pdf').map((f) => f.madeAt).sort().pop() ?? '';
  await page.getByTestId('menu-make').click();
  let v;
  for (let i = 0; i < 60; i++) {
    v = await invoke('menus:get', { orderId: order.id });
    const pdf = v.files.filter((f) => f.kind === 'pdf').sort((a, b) => b.madeAt.localeCompare(a.madeAt))[0];
    if (pdf && pdf.madeAt !== stamp && (await page.getByTestId('menu-make').isEnabled())) break;
    await sleep(250);
  }
  const newest = (kind) => v.files.filter((f) => f.kind === kind).sort((a, b) => b.madeAt.localeCompare(a.madeAt))[0];
  const pdf = newest('pdf');
  const png = newest('png');
  copyFileSync(join(folderOf(order.id), pdf.name), new URL(`${sample}.pdf`, samples));
  copyFileSync(join(folderOf(order.id), png.name), new URL(`${sample}.png`, samples));
  return { v, pdf, png, pdfBytes: readFileSync(join(folderOf(order.id), pdf.name)), pngBytes: readFileSync(join(folderOf(order.id), png.name)) };
}

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const order = await invoke('orders:create', { customerName: 'Ali Tikka House', customerContact: '0300 1112223', service: 'menu', request: 'Menu card in Urdu and English for my tikka shop.', pricePkr: 1200 });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. A menu order has "Make menu". It starts with the shop's name and "Both".
  await page.getByTestId('order-menu').click();
  await page.getByTestId('menu-work').waitFor();
  checks.shopFromOrder = (await page.getByTestId('menu-shop').inputValue()) === 'Ali Tikka House';
  checks.bothFirst = (await page.getByRole('radio', { name: 'Both' }).getAttribute('aria-checked')) === 'true';
  checks.blockedWithoutItems = await page.getByTestId('menu-make').isDisabled();

  // 2. Both languages, classic look.
  await page.getByTestId('menu-shop-ur').fill('علی تکہ ہاؤس');
  await page.getByTestId('menu-phone').fill('0300 1112223');
  await page.getByTestId('menu-lines').fill(LINES);
  const both = await makeFiles(order, 'menu-both');
  checks.itemsSaved = both.v.work.sections.length === 4 && both.v.work.sections[0].items[1].prices.join('/') === '1600/3100' && both.v.work.sections[0].columns.join('/') === 'Half/Full';
  checks.bothFiles = JSON.stringify(both.v.files.map((f) => f.name)) === JSON.stringify(['Menu - Ali Tikka House.pdf', 'Menu - Ali Tikka House.png']);
  checks.pdfIsPdf = both.pdfBytes.subarray(0, 5).toString() === '%PDF-' && both.pdf.pages === 1;
  const s = pngSize(both.pngBytes);
  checks.pngSharp = s.w === 794 * 2 && s.h === 1123 * 2;
  notes.push(`both: pdf ${both.pdfBytes.length} bytes, ${both.pdf.pages} page(s); png ${s.w}x${s.h}`);
  checks.noBlockers = both.v.blockers.length === 0 && (await page.getByTestId('menu-blocker').count()) === 0;
  checks.readCheckShown = (await page.getByTestId('menu-check').allTextContents()).some((t) => /Read every name and price/.test(t));

  await page.getByTestId('menu-preview-btn').click();
  await page.getByTestId('menu-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('menu-dialog-both.png', out), await page.screenshot());

  // 3. Urdu, bold look.
  await page.getByRole('radio', { name: /Urdu/ }).click();
  await page.getByRole('radio', { name: 'Bold' }).click();
  const ur = await makeFiles(order, 'menu-ur');
  checks.urduFiles = ur.v.work.lang === 'ur' && ur.v.work.style === 'bold' && ur.pdf.pages === 1;

  // 4. English, black and white, as a price list. Different file names; the menu files stay.
  await page.getByRole('radio', { name: 'English' }).click();
  await page.getByRole('radio', { name: 'Black and white' }).click();
  await page.getByRole('radio', { name: 'Price list' }).click();
  const en = await makeFiles(order, 'menu-en');
  checks.priceListFiles = en.v.files.length === 4 && en.pdf.name === 'Price list - Ali Tikka House.pdf' && en.v.work.lang === 'en';

  // 5. A missing price shows as a check, not a block.
  await page.getByTestId('menu-lines').fill(LINES + '\nRaita | رائتہ');
  await page.getByTestId('menu-save').click();
  await page.getByTestId('menu-check').first().waitFor();
  checks.missingPriceCheck = (await page.getByTestId('menu-check').allTextContents()).some((t) => /No price yet.*Raita/.test(t));

  // 6. The order's checks clear when the menu changes. Main refuses other files and other orders.
  await invoke('orders:check', { id: order.id, item: 'names', ticked: true });
  const cur = await invoke('menus:get', { orderId: order.id });
  await invoke('menus:save', { orderId: order.id, work: { ...cur.work, footer: 'Home delivery 12 pm - 11 pm' } });
  const [o] = await invoke('orders:list', { filter: 'active' });
  checks.editClearedChecks = o.checklist.items.every((i) => i.tickedAt === null);
  checks.openRefusesOtherFiles = /did not make/.test(await invoke('menus:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message)));
  const cv = await invoke('orders:create', { customerName: 'Ayesha', customerContact: null, service: 'cv', request: 'CV please', pricePkr: 800 });
  checks.refusesOtherOrders = /not a menu/.test(await invoke('menus:get', { orderId: cv.id }).then(() => 'ok', (e) => String(e.message)));
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('menu-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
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
