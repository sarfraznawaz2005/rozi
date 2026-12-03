// TASK-079 dev check: Excel stock, udhaar and invoice sheets.
// Run: npx electron-vite build && node scripts/verify-sheets.mjs
// Uses a fresh temp data folder. No AI. Writes scripts/shots/sheet-*.png and the sample workbooks
// scripts/shots/samples/*.xlsx (open them in Excel to see the formulas work).
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import readXlsxFile from 'read-excel-file/node';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9361;
const out = new URL('./shots/', import.meta.url);
const samples = new URL('./shots/samples/', import.meta.url);
mkdirSync(samples, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-sheets-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const ITEMS = 'Rice 50kg bag, bag, 9000, 10, 3\nSugar, kg, 150, 40, 10\nCooking oil 5L, tin, 2600, 6, 2';
const CUSTOMERS = 'Ahmed Ali, 0300 1112223, 1000\nBilal Khan, , 0\nNasreen Bibi, 0333 4445556';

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

/** Clicks Make, waits for the file, copies it to the samples folder, and reads it back. */
async function makeAndRead(order, fileName, sample) {
  const before = await page.getByTestId('sheet-file').count();
  await page.getByTestId('sheet-make').click();
  await page.waitForFunction(([n, name]) => [...document.querySelectorAll('[data-testid="sheet-file"]')].length >= n && [...document.querySelectorAll('[data-testid="sheet-file"]')].some((e) => e.textContent.includes(name)), [before, fileName], { timeout: 15000 });
  const path = join(folderOf(order.id), fileName);
  copyFileSync(path, new URL(sample, samples));
  const sheets = await readXlsxFile(readFileSync(path));
  const names = sheets.map((s) => s.sheet);
  const first = sheets[0].data;
  return { names, first, path };
}

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const order = await invoke('orders:create', { customerName: 'Ali Store', customerContact: '0300 1112223', service: 'excel', request: 'Stock register for my kiryana shop, and an udhaar khata.', pricePkr: 2500 });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. An Excel order has "Make sheet". The request says udhaar, so the kind starts as udhaar.
  await page.getByTestId('order-sheet').click();
  await page.getByTestId('sheet-work').waitFor();
  checks.kindGuessed = (await page.getByRole('radio', { name: 'Udhaar' }).getAttribute('aria-checked')) === 'true';
  checks.shopFromOrder = (await page.getByTestId('sheet-shop').inputValue()) === 'Ali Store';

  // 2. Stock sheet in English.
  await page.getByRole('radio', { name: 'Stock' }).click();
  await page.getByTestId('sheet-make').click();
  await page.getByTestId('sheet-error').waitFor({ timeout: 10000 });
  checks.stockNeedsItems = /at least one item/.test(await page.getByTestId('sheet-error').textContent());
  await page.getByTestId('sheet-items').fill(ITEMS);
  const stock = await makeAndRead(order, 'Stock sheet - Ali Store.xlsx', 'stock-en.xlsx');
  checks.stockSheets = JSON.stringify(stock.names) === JSON.stringify(['Stock', 'Stock in and out', 'How to use']);
  checks.stockRows = stock.first[0][0] === 'Item' && stock.first[1][0] === 'Rice 50kg bag' && stock.first[3][2] === 2600;
  const saved = await invoke('sheets:get', { orderId: order.id });
  checks.itemsParsed = saved.work.items.length === 3 && saved.work.items[1].reorder === 10 && saved.work.items[2].unit === 'tin';
  await sleep(300);
  writeFileSync(new URL('sheet-dialog-stock.png', out), await page.screenshot());

  // 3. Udhaar sheet.
  await page.getByRole('radio', { name: 'Udhaar' }).click();
  await page.getByTestId('sheet-customers').fill(CUSTOMERS);
  const udhaar = await makeAndRead(order, 'Udhaar sheet - Ali Store.xlsx', 'udhaar-en.xlsx');
  checks.udhaarSheets = JSON.stringify(udhaar.names) === JSON.stringify(['Customers', 'Udhaar entries', 'How to use']);
  checks.udhaarPhoneKept = udhaar.first[1][1] === '0300 1112223';

  // 4. Invoice sheet.
  await page.getByRole('radio', { name: 'Invoice' }).click();
  const invoice = await makeAndRead(order, 'Invoice sheet - Ali Store.xlsx', 'invoice-en.xlsx');
  checks.invoiceSheets = JSON.stringify(invoice.names) === JSON.stringify(['Invoice', 'Price list', 'How to use']);
  checks.invoiceHeader = invoice.first[0][0] === 'Ali Store';

  // 5. Urdu stock sheet. The same file name replaces the English stock sheet.
  await page.getByRole('radio', { name: 'Stock' }).click();
  await page.getByRole('radio', { name: /Urdu/ }).click();
  const ur = await makeAndRead(order, 'Stock sheet - Ali Store.xlsx', 'stock-ur.xlsx');
  checks.urduSheets = JSON.stringify(ur.names) === JSON.stringify(['اسٹاک', 'اسٹاک آمد و خرچ', 'طریقہ']) && ur.first[0][0] === 'چیز';
  checks.threeFilesListed = (await page.getByTestId('sheet-file').count()) === 3;

  // 6. The order's checks clear when the sheet work changes. Main refuses other files and other orders.
  await invoke('orders:check', { id: order.id, item: 'names', ticked: true });
  const cur = await invoke('sheets:get', { orderId: order.id });
  await invoke('sheets:save', { orderId: order.id, work: { ...cur.work, shopPhone: '0300 1112223' } });
  const [o] = await invoke('orders:list', { filter: 'active' });
  checks.editClearedChecks = o.checklist.items.every((i) => i.tickedAt === null);
  checks.openRefusesOtherFiles = /did not make/.test(await invoke('sheets:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message)));
  const cv = await invoke('orders:create', { customerName: 'Ayesha', customerContact: null, service: 'cv', request: 'CV please', pricePkr: 800 });
  checks.refusesOtherOrders = /not an Excel sheet order/.test(await invoke('sheets:get', { orderId: cv.id }).then(() => 'ok', (e) => String(e.message)));
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('sheet-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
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
