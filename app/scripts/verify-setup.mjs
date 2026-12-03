// TASK-049 dev check: drives the setup wizard on the quick dev build with a fresh temp data folder.
// Run: npx electron-vite build && node scripts/verify-setup.mjs
// Writes scripts/shots/setup-*.png and scripts/shots/setup-result.json.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9345;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-setup-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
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
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('main h1').first().waitFor();
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  };
  return { page, close };
}
const shot = async (page, name) => writeFileSync(new URL(`setup-${name}.png`, out), await page.screenshot());
const checked = (page, name) => page.getByRole('switch', { name, exact: true }).getAttribute('aria-checked');
const next = (page) => page.getByRole('button', { name: 'Next' });

// Run 1: a new profile.
let app = await launch();
let { page } = app;
checks.wizardFirst = (await page.locator('main h1').first().textContent()) === 'Set up Rozi';
checks.noSidebar = (await page.locator('aside').count()) === 0;
checks.nextDisabledWithoutCountry = await next(page).isDisabled();
await shot(page, '1-country');
// Try to get around it: change the route by hand. The wizard must stay.
await page.evaluate(() => (location.hash = '#/approvals'));
await sleep(500);
checks.routeCannotSkip = (await page.locator('main h1').first().textContent()) === 'Set up Rozi' && (await page.locator('aside').count()) === 0;

// Pick Pakistan by typing, like a person.
await page.getByRole('combobox', { name: 'Country' }).click();
await page.keyboard.type('Pakistan');
await sleep(200);
await page.keyboard.press('Enter');
await sleep(200);
checks.nextEnabledAfterCountry = await next(page).isEnabled();
await next(page).click();

checks.bankDefaultOn = (await checked(page, 'Local bank account')) === 'true';
checks.walletDefaultOn = (await checked(page, 'Mobile wallet')) === 'true';
checks.payoneerDefaultOff = (await checked(page, 'Payoneer')) === 'false';
// Turning on Payoneer asks first and shows the fee. Cancel keeps it off.
await page.getByRole('switch', { name: 'Payoneer', exact: true }).click();
await sleep(300);
const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog'));
checks.payoneerAsksFirst = (await dialog.count()) > 0 && /\$29\.95/.test(await dialog.first().textContent());
await shot(page, '2-payoneer-confirm');
await page.getByRole('button', { name: 'Cancel' }).click();
await sleep(300);
checks.payoneerStaysOffOnCancel = (await checked(page, 'Payoneer')) === 'false';
await shot(page, '2-payouts');
await next(page).click();

checks.aiImagesDefaultOff = (await checked(page, 'Make images with AI')) === 'false';
await shot(page, '3-ai-images');
await next(page).click();
await shot(page, '4-provider');
checks.providerStepIsCurrent = !(await page.getByText('That page comes in the next build phase').count());
await next(page).click();
// TASK-165: the last step checks this PC (browser, disk, data folder).
await page.getByTestId('pc-check').nth(2).waitFor();
checks.thisPcStepShowsChecks = (await page.getByTestId('pc-check').count()) === 3;
await shot(page, '5-this-pc');
await page.getByRole('button', { name: 'Finish' }).click();
await page.locator('aside').waitFor({ timeout: 5000 }).catch(() => {});
checks.finishOpensApp = (await page.locator('aside').count()) === 1 && (await page.locator('main h1').first().textContent()) === 'Dashboard';
await shot(page, '5-dashboard');
await app.close();

// Run 2: same data folder. The wizard must not come back, and the choices must be there.
app = await launch();
page = app.page;
checks.savedAfterRestart = (await page.locator('aside').count()) === 1 && (await page.locator('main h1').first().textContent()) === 'Dashboard';
const saved = await page.evaluate(() => window.rozi.invoke('setup:get'));
checks.savedValues = saved.country === 'PK' && saved.payout.localBank && saved.payout.mobileWallet && !saved.payout.payoneer && saved.aiImages === false && !!saved.completedAt;
await app.close();

const ok = errors.length === 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, saved, errors };
writeFileSync(new URL('setup-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
