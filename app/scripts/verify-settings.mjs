// TASK-050 dev check: changes every setting through the Settings page, restarts, and checks each one.
// Run: npx electron-vite build && node scripts/verify-settings.mjs
// Uses a fresh temp data folder. Writes scripts/shots/settings-*.png and scripts/shots/settings-result.json.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9346;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-settings-'));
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
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('main h1').first().waitFor();
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  };
  return { page, close };
}
const sw = (page, name) => page.getByRole('switch', { name, exact: true });
const isOn = async (page, name) => (await sw(page, name).getAttribute('aria-checked')) === 'true';
const openSettings = async (page) => {
  await page.evaluate(() => (location.hash = '#/settings'));
  await page.getByRole('switch', { name: 'Payoneer', exact: true }).waitFor();
};
const pick = async (page, comboName, text) => {
  await page.getByRole('combobox', { name: comboName }).click();
  await page.keyboard.type(text);
  await sleep(250);
  await page.keyboard.press('Enter');
  await sleep(300);
};

// Run 1: finish setup (Pakistan, defaults), then change every setting on the page.
let app = await launch();
let { page } = app;
await page.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
await page.reload();
await page.locator('aside').waitFor();
await openSettings(page);
checks.pageShowsSetupChoices =
  (await page.getByRole('combobox', { name: 'Country' }).textContent()).includes('Pakistan') && !(await isOn(page, 'Payoneer')) && !(await isOn(page, 'Make images with AI'));
writeFileSync(new URL('settings-1-before.png', out), await page.screenshot({ fullPage: true }));

await pick(page, 'Country', 'United Arab Emirates');
await sw(page, 'Local bank account').click();
await sleep(200);
await sw(page, 'Payoneer').click();
await page.getByRole('button', { name: 'Turn on' }).click();
await sleep(300);
await sw(page, 'Make images with AI').click();
await sleep(200);
await sw(page, 'Work done').click();
await sleep(200);
await sw(page, 'Human action needed').click();
await sleep(200);

// A run limit above the daily limit is refused with a message, and the old value comes back.
const run = page.getByRole('textbox', { name: 'Token limit for one run' });
await run.fill('900000');
await run.press('Enter');
await sleep(400);
checks.badBudgetRefused = (await page.getByText('cannot be more than the daily limit').count()) === 1 && (await run.inputValue()) === '100000';
const daily = page.getByRole('textbox', { name: 'Daily token limit' });
await daily.fill('250000');
await daily.press('Enter');
await sleep(300);
await run.fill('40000');
await run.press('Enter');
await sleep(300);

await pick(page, 'Time zone', 'Asia/Dubai');
await page.getByRole('combobox', { name: 'Wait for your answer' }).click();
await page.getByRole('option', { name: '1 hour', exact: true }).click();
await sleep(300);
await page.getByRole('radio', { name: 'Skip it' }).click();
await sleep(200);
checks.shellDefaultAsk = (await page.getByRole('radiogroup', { name: 'Shell commands' }).getByRole('radio', { name: 'Ask every time' }).getAttribute('aria-checked')) === 'true';
// Always allow asks first with a warning. Cancel keeps Ask; confirm saves Always.
await page.getByRole('radio', { name: 'Always allow' }).click();
await page.getByRole('button', { name: 'Cancel' }).click();
await sleep(300);
checks.shellCancelKeepsAsk = (await page.getByRole('radio', { name: 'Ask every time' }).getAttribute('aria-checked')) === 'true';
await page.getByRole('radio', { name: 'Always allow' }).click();
checks.shellWarns = (await page.getByRole('alertdialog').or(page.getByRole('dialog')).first().textContent()).includes('without asking you');
await page.getByRole('button', { name: 'Always allow' }).last().click();
await sleep(300);
await sw(page, 'Start with Windows').click();
await sleep(300);
await page.getByRole('radio', { name: 'Dark' }).click();
await sleep(300);
writeFileSync(new URL('settings-2-changed.png', out), await page.screenshot({ fullPage: true }));
await app.close();

// Run 2: same data folder. Every change must still be there.
app = await launch();
page = app.page;
checks.noWizardAfterRestart = (await page.locator('aside').count()) === 1;
await openSettings(page);
const saved = await page.evaluate(() => window.rozi.invoke('settings:get'));
checks.country = saved.country === 'AE' && (await page.getByRole('combobox', { name: 'Country' }).textContent()).includes('United Arab Emirates');
checks.payout = !saved.payout.localBank && saved.payout.mobileWallet && saved.payout.payoneer && !(await isOn(page, 'Local bank account')) && (await isOn(page, 'Payoneer'));
checks.aiImages = saved.aiImages === true && (await isOn(page, 'Make images with AI'));
checks.notifications =
  saved.notifications.permission && !saved.notifications.humanAction && !saved.notifications.workDone && saved.notifications.workFailed && !(await isOn(page, 'Work done'));
checks.budget = saved.budget.dailyTokens === 250000 && saved.budget.runTokens === 40000 && (await page.getByRole('textbox', { name: 'Token limit for one run' }).inputValue()) === '40000';
checks.schedule = saved.schedule.timeZone === 'Asia/Dubai' && saved.schedule.askMinutes === 60 && saved.schedule.onMissed === 'skip';
checks.startAtLogin = saved.startAtLogin === false && !(await isOn(page, 'Start with Windows'));
checks.shellSaved = saved.shellMode === 'always' && (await page.getByRole('radio', { name: 'Always allow' }).getAttribute('aria-checked')) === 'true';
checks.theme = await page.evaluate(() => document.documentElement.classList.contains('dark'));
const setup = await page.evaluate(() => window.rozi.invoke('setup:get'));
checks.setupStoreAgrees = setup.country === 'AE' && setup.payout.payoneer === true && setup.aiImages === true;
writeFileSync(new URL('settings-3-after-restart.png', out), await page.screenshot({ fullPage: true }));
await app.close();

const log = readFileSync(join(userData, 'logs', 'app.log'), 'utf8');
checks.savesLogged = (log.match(/settings saved:/g) ?? []).length >= 10;
const ok = errors.length === 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, saved, errors };
writeFileSync(new URL('settings-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
