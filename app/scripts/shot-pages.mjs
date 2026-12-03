// Dev check for TASK-048: opens every route in light and dark theme on the quick dev build.
// Run: npx electron-vite build && node scripts/shot-pages.mjs
// Writes scripts/shots/<theme>-<page>.png and scripts/shots/result.json. Uses a temp data folder.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9343;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ROZI_USER_DATA: mkdtempSync(join(tmpdir(), 'rozi-shots-')) },
  stdio: 'ignore',
});
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
const result = { pages: [], errors: [] };
try {
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => result.errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && result.errors.push(m.text()));
  await page.setViewportSize({ width: 1280, height: 800 });
  // Since TASK-049 a new profile opens the setup wizard. Finish setup first so the sidebar shows.
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => window.rozi.invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false }));
  await page.reload();
  await page.locator('aside a').nth(16).waitFor();
  const links = await page.locator('aside a').evaluateAll((as) => as.map((a) => ({ href: a.getAttribute('href'), label: a.textContent.trim() })));
  for (const theme of ['Light', 'Dark']) {
    await page.evaluate(() => (location.hash = '#/settings'));
    await page.getByRole('radio', { name: theme }).or(page.getByRole('button', { name: theme })).first().click();
    await sleep(300);
    for (const l of [...links, { href: '#/setup', label: 'Set up Rozi' }]) {
      await page.evaluate((h) => (location.hash = '#' + (h.split('#')[1] ?? h)), l.href);
      await sleep(350);
      const h1 = (await page.locator('main h1').first().textContent({ timeout: 3000 }).catch(() => 'NO-H1 at ' + page.url()))?.trim();
      const dark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
      result.pages.push({ theme, href: l.href, label: l.label, h1, ok: h1 === l.label || (l.href === '#/setup' && h1 === 'Set up Rozi'), darkClass: dark });
      const name = (l.href.split('#')[1] ?? '').replaceAll('/', '') || 'dashboard';
      if (['dashboard', 'approvals', 'settings', 'setup'].includes(name)) writeFileSync(new URL(`${theme.toLowerCase()}-${name}.png`, out), await page.screenshot());
    }
  }
} finally {
  await browser?.close().catch(() => {});
  child.kill();
}
result.ok = result.errors.length === 0 && result.pages.length > 0 && result.pages.every((p) => p.ok && p.darkClass === (p.theme === 'Dark'));
writeFileSync(new URL('result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok: result.ok, count: result.pages.length, bad: result.pages.filter((p) => !p.ok || p.darkClass !== (p.theme === 'Dark')), errors: result.errors }, null, 2));
process.exit(result.ok ? 0 : 1);
