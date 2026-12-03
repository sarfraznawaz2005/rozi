// TASK-073 dev check: receipts.
// Run: npx electron-vite build && node scripts/verify-receipts.mjs
// Uses a fresh temp data folder. No AI. Writes scripts/shots/receipt-*.png and the sample receipts
// scripts/shots/samples/receipt-{en,ur}.{pdf,png}.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9363;
const out = new URL('./shots/', import.meta.url);
const samples = new URL('./shots/samples/', import.meta.url);
mkdirSync(samples, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-receipts-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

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

async function makeAndCopy(order, sample) {
  const before = await page.getByTestId('receipt-file').count();
  await page.getByTestId('receipt-make').click();
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="receipt-file"]').length >= Math.max(n, 2), before, { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('[data-testid="receipt-make"]')?.hasAttribute('disabled'), null, { timeout: 15000 });
  const pdf = readFileSync(join(folderOf(order.id), 'Receipt - Ayesha Khan.pdf'));
  const png = readFileSync(join(folderOf(order.id), 'Receipt - Ayesha Khan.png'));
  copyFileSync(join(folderOf(order.id), 'Receipt - Ayesha Khan.pdf'), new URL(`${sample}.pdf`, samples));
  copyFileSync(join(folderOf(order.id), 'Receipt - Ayesha Khan.png'), new URL(`${sample}.png`, samples));
  return { pdf, png };
}

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const order = await invoke('orders:create', { customerName: 'Ayesha Khan', customerContact: '0300 1234567', service: 'cv', request: 'CV for a bank job.', pricePkr: 1500 });
  const unpaid = await invoke('orders:create', { customerName: 'Bilal', customerContact: null, service: 'menu', request: 'Menu', pricePkr: 800 });
  await invoke('orders:pay', { id: order.id, amountPkr: 750, method: 'raast' });
  await invoke('orders:pay', { id: order.id, amountPkr: 250, method: 'wallet' });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. An order with no payment has no receipt button; main refuses it too.
  const cards = page.getByTestId('order-card');
  await cards.filter({ hasText: 'Bilal' }).getByRole('button', { name: /Bilal/ }).click();
  checks.noButtonWithoutPayment = (await cards.filter({ hasText: 'Bilal' }).getByTestId('order-receipt').count()) === 0;
  checks.mainRefusesUnpaid = /Record a payment first/.test((await invoke('receipts:get', { orderId: unpaid.id })).blocked ?? '');

  // 2. Part paid: English receipt with the balance due.
  const card = cards.filter({ hasText: 'Ayesha Khan' });
  await card.getByRole('button', { name: /Ayesha Khan/ }).click();
  await card.getByTestId('order-receipt').click();
  await page.getByTestId('receipt-work').waitFor();
  checks.numberShown = /^R-\d{8}-[A-Z0-9]{5}$/.test(await page.getByTestId('receipt-number').textContent());
  await page.getByTestId('receipt-make').click();
  await page.getByTestId('receipt-error').waitFor({ timeout: 10000 });
  checks.needsBusinessName = /business name/.test(await page.getByTestId('receipt-error').textContent());
  await page.getByTestId('receipt-business').fill('Rozi Services');
  await page.getByTestId('receipt-phone').fill('0300 1112223');
  const en = await makeAndCopy(order, 'receipt-en');
  checks.pdfMade = en.pdf.subarray(0, 5).toString() === '%PDF-';
  const s = pngSize(en.png);
  checks.pngSharp = s.w === 1440 && s.h === 2000;
  notes.push(`en: pdf ${en.pdf.length} bytes, png ${s.w}x${s.h}`);
  await page.getByTestId('receipt-preview-btn').click();
  await page.getByTestId('receipt-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('receipt-dialog.png', out), await page.screenshot());

  // 3. Paid in full, Urdu. The business name is kept for the next receipt.
  await page.keyboard.press('Escape');
  await invoke('orders:pay', { id: order.id, amountPkr: 500, method: 'raast' });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
  const card2 = page.getByTestId('order-card').filter({ hasText: 'Ayesha Khan' });
  await card2.getByRole('button', { name: /Ayesha Khan/ }).click();
  await card2.getByTestId('order-receipt').click();
  await page.getByTestId('receipt-work').waitFor();
  checks.businessKept = (await page.getByTestId('receipt-business').inputValue()) === 'Rozi Services';
  await page.getByRole('radio', { name: /Urdu/ }).click();
  const ur = await makeAndCopy(order, 'receipt-ur');
  checks.urduMade = ur.pdf.subarray(0, 5).toString() === '%PDF-' && ur.png.length > 10000;
  checks.twoFilesListed = (await page.getByTestId('receipt-file').count()) === 2;
  checks.openRefusesOtherFiles = /did not make/.test(await invoke('receipts:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message)));
  const [o] = (await invoke('orders:list', { filter: 'all' })).filter((x) => x.id === order.id);
  checks.filesCounted = o.files.count >= 2;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('receipt-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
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
