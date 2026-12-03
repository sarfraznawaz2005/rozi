// TASK-070 dev check: the daily money cap per paid key, on the AI Providers page and for agent runs.
// Run: npx electron-vite build && node scripts/verify-money-cap.mjs
// Uses a temp data folder and a fake API key. No AI call is made: the made-up spend comes from a dev-only test hook.
// Writes scripts/shots/money-cap-*.png and scripts/shots/money-cap-result.json.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9351;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const errors = [];

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ROZI_USER_DATA: mkdtempSync(join(tmpdir(), 'rozi-cap-')), ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' },
  stdio: 'ignore',
});
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
try {
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('main h1').first().waitFor();
  await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });

  // One paid key (fake key; it is never called) and one free local provider.
  const paid = await invoke(page, 'ai:providers:save', { kind: 'openai', name: 'OpenAI test', apiKey: 'sk-test-0000000000000000000000', baseUrl: null, defaultModel: 'gpt-test' });
  const local = await invoke(page, 'ai:providers:save', { kind: 'ollama', name: 'Local test', baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'llama-test' });
  checks.defaultCapIsOneDollar = JSON.stringify(paid.moneyCap) === JSON.stringify({ capUsd: 1, spentUsd: 0, reached: false });
  checks.freeKindHasNoCap = local.moneyCap === null;
  await invoke(page, 'ai:providers:setEnabled', { id: local.id, enabled: false });

  await page.evaluate(() => (location.hash = '#/providers'));
  await page.reload();
  const badge = page.getByTestId('money-cap');
  await badge.first().waitFor();
  checks.oneBadgeForPaidKeyOnly = (await badge.count()) === 1;
  checks.badgeShowsDefault = (await badge.textContent()).trim() === '$0 of $1.00 today';

  // The owner changes the cap in the menu.
  await page.getByRole('button', { name: 'More actions for OpenAI test' }).click();
  await page.getByRole('menuitem', { name: /Daily money cap/ }).click();
  const dlg = page.getByRole('dialog');
  await dlg.waitFor();
  await dlg.locator('#money-cap').fill('0');
  checks.zeroRefusedInForm = await dlg.getByRole('button', { name: 'Save cap' }).isDisabled();
  await dlg.locator('#money-cap').fill('0.5');
  writeFileSync(new URL('money-cap-1-dialog.png', out), await page.screenshot());
  await dlg.getByRole('button', { name: 'Save cap' }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="money-cap"]')?.textContent?.trim() === '$0 of $0.50 today', null, { timeout: 3000 }).catch(() => {});
  checks.badgeShowsNewCap = (await badge.textContent()).trim() === '$0 of $0.50 today';
  checks.ipcRefusesBadCap = await invoke(page, 'ai:providers:setMoneyCap', { id: paid.id, usd: 0 }).then(() => false, () => true);

  // Spend reaches the cap.
  await invoke(page, 'test:usage:add', { providerId: paid.id, usd: 0.5 });
  await page.reload();
  await badge.first().waitFor();
  checks.badgeShowsCapReached = (await badge.textContent()).trim() === 'Cap reached · $0.50 of $0.50 today';
  writeFileSync(new URL('money-cap-2-reached.png', out), await page.screenshot());

  // An agent run on the capped key stops; no AI call is made.
  const TASK = { agent: 'writer', slot: 'main', system: 'You are a test agent.', prompt: 'Say: ok', toolNames: [], maxSteps: 2, runTokens: 20000 };
  const { id } = await invoke(page, 'test:agents:start', TASK);
  const run = await invoke(page, 'test:agents:wait', { id });
  checks.runStopsAtCap = run.status === 'finished' && run.stopReason === 'money_cap' && run.steps === 0;
  checks.runTellsOwner = /OpenAI test reached its daily money cap \(\$0\.50 of \$0\.50 spent today\)/.test(run.error ?? '');
  const usage = await invoke(page, 'ai:usage:recent', { limit: 10 });
  checks.noModelCall = usage.length === 1 && usage[0].purpose === 'test.money-cap';

  // A higher cap frees the key again. (The run is not resumed here: the fake key would send a real request.
  // tests/money-cap.test.ts covers resume after a raised cap.)
  await invoke(page, 'ai:providers:setMoneyCap', { id: paid.id, usd: 2 });
  const list = await invoke(page, 'ai:providers:list');
  checks.raisedCap = JSON.stringify(list.find((p) => p.id === paid.id).moneyCap) === JSON.stringify({ capUsd: 2, spentUsd: 0.5, reached: false });
} finally {
  await browser?.close().catch(() => {});
  child.kill();
}
const ok = errors.length === 0 && Object.keys(checks).length > 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, errors };
writeFileSync(new URL('money-cap-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
