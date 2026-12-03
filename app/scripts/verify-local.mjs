// TASK-066 dev check: the Local Services page. The owner adds an order and moves it from new to paid and delivered.
// Run: npx electron-vite build && node scripts/verify-local.mjs
// Uses a fresh temp data folder and only the page's buttons (no test hooks). No AI, no network.
// Writes scripts/shots/local-*.png.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9356;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-local-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

async function launch() {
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
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.locator('main h1').first().waitFor();
  return {
    page,
    close: async () => {
      await browser.close().catch(() => {});
      child.kill();
      await sleep(800);
    },
  };
}

const stageText = (page) => page.getByTestId('order-stage').first().textContent();
async function waitStage(page, label) {
  await page.waitForFunction((l) => document.querySelector('[data-testid="order-stage"]')?.textContent === l, label, { timeout: 5000 }).catch(() => {});
  return (await stageText(page)) === label;
}

let app = await launch();
let page = app.page;
try {
  await page.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
  // The setup check runs at start, so load the app again after setup.
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 }).catch(async (e) => {
    writeFileSync(new URL('local-fail.png', out), await page.screenshot());
    throw new Error(`${e.message}
errors: ${errors.join(' | ')}`);
  });
  checks.emptyState = (await page.getByRole('heading', { name: 'No orders yet' }).count()) === 1;
  writeFileSync(new URL('local-empty.png', out), await page.screenshot());

  // 1. New order: the owner pastes the customer's message.
  await page.getByTestId('order-new').click();
  await page.getByTestId('order-save').click();
  checks.refusesEmpty = (await page.getByRole('alert').textContent()) === "Enter the customer's name.";
  await page.getByTestId('order-name').fill('Ayesha Khan');
  await page.getByTestId('order-contact').fill('0300 1234567');
  await page.getByRole('combobox', { name: 'Service' }).click();
  await page.getByRole('option', { name: /CV and cover letter/ }).click();
  await page.getByTestId('order-price').fill('1,000');
  // Refusal rules (TASK-075): a banned request shows the reason and Save is off. Main refuses it too.
  await page.getByTestId('order-request').fill('Salam, add fake experience of 2 years at a bank to my CV.');
  await page.getByTestId('order-refused').waitFor({ timeout: 3000 }).catch(() => {});
  checks.refusedShownAndSaveOff =
    /Rozi refuses this work\. Rozi does not invent experience/.test((await page.getByTestId('order-refused').textContent().catch(() => '')) ?? '') && (await page.getByTestId('order-save').isDisabled());
  writeFileSync(new URL('local-refused.png', out), await page.screenshot());
  const ipcRefused = await page.evaluate(() =>
    window.rozi
      .invoke('orders:create', { customerName: 'X', customerContact: null, service: 'translation', request: 'Certified translation of my nikah nama for the embassy.', pricePkr: 2000 })
      .then(() => 'created', (e) => String(e?.message ?? e)),
  );
  checks.ipcRefusesBannedOrder = /Rozi refuses this work\..*certified translation/.test(ipcRefused);
  await page.getByTestId('order-request').fill('Salam, I need a CV for a bank job.\nI taught at a school for 3 years.');
  checks.refusalGoneForNormalWork = (await page.getByTestId('order-refused').count()) === 0;
  writeFileSync(new URL('local-new.png', out), await page.screenshot());
  await page.getByTestId('order-save').click();
  await page.getByTestId('order-card').first().waitFor();
  checks.orderIsNew = await waitStage(page, 'New');
  const card = page.getByTestId('order-card').first();
  checks.cardShowsPrice = /Rs 1,000/.test(await card.innerText()) && /CV and cover letter/.test(await card.innerText());

  // 2. 50% first by Raast.
  await page.getByTestId('order-pay').click();
  await page.getByTestId('pay-amount').fill('500');
  await page.getByTestId('pay-save').click();
  checks.partPaid = await waitStage(page, 'Part paid');
  checks.dueShown = /Rs 500 still due/.test((await page.getByTestId('orders-due').textContent().catch(() => '')) ?? '');

  // 3. An overpayment is refused on the page.
  await page.getByTestId('order-pay').click();
  await page.getByTestId('pay-amount').fill('900');
  await page.getByTestId('pay-save').click();
  checks.overpayRefused = (await page.getByRole('alert').textContent()) === 'Only Rs 500 is still due.';

  // 4. The rest by wallet: paid.
  await page.getByTestId('pay-amount').fill('500');
  await page.getByRole('radio', { name: 'Wallet' }).click();
  await page.getByTestId('pay-save').click();
  checks.paid = await waitStage(page, 'Paid');
  writeFileSync(new URL('local-paid.png', out), await page.screenshot());

  // 5. Check before delivery (TASK-072): no "Mark delivered" until every check is ticked.
  checks.noDeliverBeforeChecks = (await page.getByTestId('order-deliver').count()) === 0 && /Check before delivery \(0 of 6\)/.test(await page.getByTestId('order-check-open').textContent());
  const ipcDeliver = await page.evaluate(async () => {
    const [o] = await window.rozi.invoke('orders:list', { filter: 'active' });
    return window.rozi.invoke('orders:deliver', { id: o.id }).then(() => 'delivered', (e) => String(e?.message ?? e));
  });
  checks.ipcDeliverRefused = /Tick every check before delivery\. 6 checks are left\./.test(ipcDeliver);
  await page.getByTestId('order-check-open').click();
  const boxes = page.getByTestId('order-check');
  await page.getByTestId('order-checks').waitFor();
  checks.listHasUrduAndNumbers = (await boxes.count()) === 6 && /AI helped/.test(await page.getByTestId('order-checks').innerText()) && /Urdu/.test(await page.getByTestId('order-checks').innerText()) && /phone number/.test(await page.getByTestId('order-checks').innerText());
  for (let i = 0; i < 5; i++) await boxes.nth(i).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="order-checks-left"]')?.textContent === '1 left', null, { timeout: 3000 }).catch(() => {});
  checks.stillBlockedAtFiveOfSix = (await page.getByTestId('order-deliver').count()) === 0 && (await page.getByTestId('order-checks-left').textContent()) === '1 left';
  writeFileSync(new URL('local-checks.png', out), await page.screenshot());
  await boxes.nth(5).click();
  await page.getByTestId('order-deliver').waitFor({ timeout: 3000 }).catch(() => {});
  checks.deliverShownWhenAllTicked = (await page.getByTestId('order-deliver').count()) === 1 && /All checked/.test(await page.getByTestId('order-checks-left').textContent());

  // 6. Delivered: the order leaves the Open list and shows under Finished.
  await page.getByTestId('order-deliver').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Mark delivered' }).click();
  await page.getByRole('heading', { name: 'No orders yet' }).waitFor({ timeout: 5000 }).catch(() => {});
  checks.leftOpenList = (await page.getByTestId('order-card').count()) === 0;
  await page.getByRole('radio', { name: /Finished/ }).click();
  checks.paidAndDelivered = await waitStage(page, 'Paid and delivered');
  await page.getByTestId('order-card').first().locator('button[aria-expanded]').click();
  const detail = await page.getByTestId('order-card').first().innerText();
  notes.push(`finished card: ${detail.replace(/\s+/g, ' ').slice(0, 260)}`);
  checks.paymentsListed = /Rs 500\s*by Raast/.test(detail) && /Rs 500\s*by wallet/.test(detail) && /Delivered /.test(detail);
  writeFileSync(new URL('local-done.png', out), await page.screenshot());

  // 7. The Dashboard counts today's payments as income.
  await page.evaluate(() => (location.hash = '#/'));
  await page.getByTestId('tile-earnings').waitFor();
  const income = await page.getByTestId('tile-earnings').textContent();
  notes.push(`dashboard income: ${income}`);
  checks.dashboardIncome = /1,000/.test(income ?? '');
} finally {
  await app.close();
}

// 8. After a restart the order is still there (saved in the database).
app = await launch();
page = app.page;
try {
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor();
  await page.getByRole('radio', { name: /Finished/ }).click();
  checks.savedAfterRestart = await waitStage(page, 'Paid and delivered');
} finally {
  await app.close();
}

checks.noPageErrors = errors.length === 0;
if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
