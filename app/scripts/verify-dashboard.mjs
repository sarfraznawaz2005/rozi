// TASK-051 dev check: the Dashboard on a fresh profile (empty state) and live updates.
// Run: npx electron-vite build && node scripts/verify-dashboard.mjs
// Writes scripts/shots/dashboard-*.png and scripts/shots/dashboard-result.json. Uses a temp data folder.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9347;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const errors = [];

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ROZI_USER_DATA: mkdtempSync(join(tmpdir(), 'rozi-dash-')) },
  stdio: 'ignore',
});
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
try {
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
  await page.reload();
  await page.getByTestId('token-limit').waitFor();
  const text = (id) => page.getByTestId(id).textContent();

  // Empty state on a new profile.
  const today = new Date().toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  checks.showsToday = (await page.locator('main p').first().textContent()) === today;
  checks.tilesShowNotBuilt =
    (await text('tile-approvals')) === '0' && (await text('tile-needs-you')) === '0' && /^PKR\s0$/.test(await text('tile-earnings')) && (await text('tile-agents')) === '$0'; // AI usage is live since TASK-053, order payments since TASK-066, approvals and Needs You since Epic 4B
  checks.phaseHints = (await page.getByText('Comes in Phase 4').count()) === 0 && (await page.getByText('Comes in Phase 10').count()) === 0;
  checks.emptyState = (await page.getByRole('heading', { name: 'Nothing needs you now' }).count()) === 1;
  checks.tokenLimitFromSettings = (await text('token-limit')) === '0 of 500,000 tokens';
  checks.setupSummary = (await text('setup-summary')).includes('Pakistan and 2 payout methods');
  writeFileSync(new URL('dashboard-light.png', out), await page.screenshot());

  // Live: a change saved elsewhere shows on the open Dashboard without a reload.
  await page.evaluate(() =>
    window.rozi.invoke('settings:save', { budget: { dailyTokens: 80000, runTokens: 20000 }, country: 'AE', payout: { localBank: true, mobileWallet: false, payoneer: false } }),
  );
  await page.waitForFunction(() => document.querySelector('[data-testid="token-limit"]')?.textContent === '0 of 80,000 tokens', null, { timeout: 3000 }).catch(() => {});
  checks.liveTokenLimit = (await text('token-limit')) === '0 of 80,000 tokens';
  checks.liveSummary = (await text('setup-summary')).includes('United Arab Emirates and 1 payout method.');

  // Tiles open their pages.
  await page.getByRole('link', { name: /Approvals/ }).filter({ has: page.getByTestId('tile-approvals') }).click();
  await sleep(300);
  checks.tileOpensPage = (await page.locator('main h1').first().textContent()) === 'Approvals';
  await page.evaluate(() => (location.hash = '#/'));
  await page.getByTestId('token-limit').waitFor();

  // Dark theme screenshot.
  await page.evaluate(() => window.rozi.invoke('app:theme:set', { pref: 'dark' }));
  await sleep(400);
  writeFileSync(new URL('dashboard-dark.png', out), await page.screenshot());
} finally {
  await browser?.close().catch(() => {});
  child.kill();
}
const ok = errors.length === 0 && Object.keys(checks).length > 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, errors };
writeFileSync(new URL('dashboard-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
