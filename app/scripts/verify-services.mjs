// TASK-076 dev check: the kill rule for Local Services.
// Run: npx electron-vite build && node scripts/verify-services.mjs
// Uses a fresh temp data folder. No AI. Between two app starts it moves one trial's start 8 days back
// in the database, as if a week had passed. Writes scripts/shots/services-*.png.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9364;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-services-'));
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
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.locator('main h1').first().waitFor();
  const close = async () => {
    await browser.close().catch(() => {});
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    await sleep(500);
  };
  return { page, close };
}

const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const openLocal = async (page) => {
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
};
const row = (page, service) => page.locator(`[data-testid="service-row"][data-service="${service}"]`);
const waitState = (page, service, state) =>
  page.waitForFunction(([s, st]) => document.querySelector(`[data-testid="service-row"][data-service="${s}"]`)?.getAttribute('data-state') === st, [service, state], { timeout: 5000 });

let app;
try {
  // Part 1: the first order starts a trial; 10 conversations fire the rule.
  app = await launch();
  let page = app.page;
  await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  await invoke(page, 'orders:create', { customerName: 'Ayesha Khan', customerContact: null, service: 'cv', request: 'CV', pricePkr: 800 });
  const menuOrder = await invoke(page, 'orders:create', { customerName: 'Bilal', customerContact: null, service: 'menu', request: 'Menu', pricePkr: 800 });
  const paid = await invoke(page, 'orders:create', { customerName: 'Sara', customerContact: null, service: 'translation', request: 'Page', pricePkr: 2000 });
  await invoke(page, 'orders:pay', { id: paid.id, amountPkr: 1000, method: 'raast' });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await openLocal(page);
  checks.noBannerAtStart = (await page.getByTestId('kill-banner').count()) === 0;
  await page.getByRole('radio', { name: /Services/ }).click();
  await page.getByTestId('services').waitFor();
  checks.firstOrderStartsTrial = (await row(page, 'cv').getAttribute('data-state')) === 'trying' && /Day 0 of 7\. 1 of 10 conversations/.test(await row(page, 'cv').getByTestId('service-detail').textContent());
  checks.paymentIsEarning = (await row(page, 'translation').getAttribute('data-state')) === 'earning';
  checks.otherHasNoRow = (await row(page, 'other').count()) === 0;
  checks.notStartedShown = (await row(page, 'flyer').getAttribute('data-state')) === 'not_started';
  for (let i = 1; i <= 9; i++) {
    await row(page, 'menu').getByTestId('service-chat').click();
    await page.waitForFunction(
      (n) => document.querySelector('[data-testid="service-row"][data-service="menu"] [data-testid="service-detail"]')?.textContent?.includes(n < 9 ? `(${n} chat${n === 1 ? '' : 's'},` : 'conversations and no paying'),
      i,
      { timeout: 5000 },
    );
  }
  await waitState(page, 'menu', 'kill');
  checks.tenConversationsFlagged = /10 conversations and no paying customer/.test(await row(page, 'menu').getByTestId('service-detail').textContent());
  writeFileSync(new URL('services-panel.png', out), await page.screenshot());
  await page.getByRole('radio', { name: /Orders/ }).click();
  await page.getByTestId('kill-banner').waitFor({ timeout: 5000 });
  checks.bannerNamesMenu = /Menu or price list: 10 conversations/.test(await page.getByTestId('kill-banner-names').textContent());
  writeFileSync(new URL('services-banner.png', out), await page.screenshot());
  // A cancelled order still was a conversation.
  await invoke(page, 'orders:cancel', { id: menuOrder.id });
  await app.close();

  // Between starts: one week passes for the CV trial.
  const db = new DatabaseSync(join(userData, 'data', 'rozi.db'));
  db.prepare("UPDATE service_trials SET started_at = ? WHERE id = 'cv'").run(new Date(Date.now() - 8 * 86_400_000).toISOString());
  db.close();

  // Part 2: 7 days fire the rule; pause, retire and try again; stopped services leave the lists.
  app = await launch();
  page = app.page;
  await openLocal(page);
  await page.getByTestId('kill-banner').waitFor({ timeout: 10000 });
  const names = await page.getByTestId('kill-banner-names').textContent();
  checks.sevenDaysFlagged = /CV and cover letter: 8 days and no paying customer/.test(names) && /Menu or price list/.test(names);
  notes.push(`banner: ${names}`);
  await page.getByTestId('kill-banner-open').click();
  await page.getByTestId('services').waitFor();
  await row(page, 'menu').getByTestId('service-retire').click();
  await waitState(page, 'menu', 'retired');
  await row(page, 'cv').getByTestId('service-pause').click();
  await waitState(page, 'cv', 'paused');
  checks.stoppedShowDate = /Paused on/.test(await row(page, 'cv').getByTestId('service-detail').textContent()) && /Retired on/.test(await row(page, 'menu').getByTestId('service-detail').textContent());
  await page.getByRole('radio', { name: /Orders/ }).click();
  checks.bannerGoneWhenStopped = (await page.getByTestId('kill-banner').count()) === 0;
  await page.getByTestId('order-new').click();
  await page.getByRole('combobox', { name: 'Service' }).click();
  const options = await page.getByRole('option').allTextContents();
  checks.stoppedLeaveNewOrder = !options.some((o) => /CV and cover letter|Menu or price list/.test(o)) && options.some((o) => /English-Urdu translation/.test(o));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('radio', { name: /Sales Kit/ }).click();
  await page.getByTestId('sales-kit').waitFor({ timeout: 10000 });
  const kits = await page.locator('[data-testid="kit-card"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-service')));
  checks.stoppedLeaveSalesKit = !kits.includes('cv') && !kits.includes('menu') && kits.includes('translation');
  await page.getByRole('radio', { name: /Services/ }).click();
  await row(page, 'cv').getByTestId('service-retry').click();
  await waitState(page, 'cv', 'trying');
  checks.tryAgainResets = /Day 0 of 7\. 0 of 10 conversations/.test(await row(page, 'cv').getByTestId('service-detail').textContent());
  checks.mainRefusesOther = (await invoke(page, 'services:start', { service: 'other' }).then(() => 'started', (e) => String(e.message))) !== 'started';
  writeFileSync(new URL('services-after.png', out), await page.screenshot());
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('services-fail.png', out), (await app?.page.screenshot().catch(() => null)) ?? Buffer.alloc(0));
  console.error(err);
  checks.ranToEnd = false;
} finally {
  await app?.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
