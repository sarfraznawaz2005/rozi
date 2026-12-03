// TASK-089 dev check: the simple shop website is off until the quick earning gate passes.
// Run: npx electron-vite build && node scripts/verify-website.mjs
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. No AI and no network. Sample files go to %TEMP%\claude-shots\website\.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const PORT = 9370;
const outDir = join(process.env.TEMP ?? tmpdir(), 'claude-shots', 'website');
mkdirSync(outDir, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-website-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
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
const err = (p) => p.then(() => 'ok', (e) => String(e.message));
const today = new Date();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function openLocal(tab) {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
  if (tab) await page.getByRole('radio', { name: tab }).click();
}
const websiteRow = () => page.locator('[data-testid="service-row"][data-service="website"]');
async function serviceOptions() {
  await page.getByRole('button', { name: 'New order' }).first().click();
  await page.getByRole('combobox', { name: 'Service' }).click();
  const names = await page.getByRole('option').allTextContents();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await sleep(300);
  return names;
}
const ORDER = { customerName: 'Bilal Barber', customerContact: null, service: 'website', request: 'A small site for my barber shop', pricePkr: 4000 };

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });

  // 1. Off by default: main refuses, the Services tab says so, the New order list leaves it out.
  const e1 = await err(invoke('orders:create', ORDER));
  checks.offRefusesOrder = /Simple shop website is off/.test(e1);
  checks.offRefusesTrial = /is off/.test(await err(invoke('services:start', { service: 'website' })));
  checks.offRefusesSalesKit = /is off/.test(await err(invoke('salesKit:prices:set', { service: 'website', prices: [{ item: 'One page site', pricePkr: 4000 }] })));
  await openLocal('Services');
  checks.offShownOnServicesTab = (await websiteRow().getAttribute('data-state')) === 'off' && /quick earning gate/.test(await websiteRow().getByTestId('service-detail').textContent());
  await openLocal();
  const opts1 = await serviceOptions();
  checks.offNotInNewOrderList = opts1.length > 5 && !opts1.some((o) => /Simple shop website/.test(o));

  // 2. A fail through the gate window: the result is recorded, the service stays off.
  await openLocal('Services');
  await websiteRow().getByTestId('service-gate').click();
  await page.getByTestId('gate').waitFor();
  checks.gateShowsNineRules = (await page.getByTestId('gate-rule').count()) === 9 && /Never checked/.test(await page.getByTestId('gate-result').textContent());
  await page.getByTestId('gate-minutes').fill('120');
  await page.getByTestId('gate-check').click();
  await page.getByText('Not passed. The service stays off.').waitFor();
  const failedRules = await page.locator('[data-testid="gate-rule"][data-pass="false"]').count();
  const rec = await invoke('gates:get', { service: 'website' });
  checks.failRecorded = rec.record?.passed === false && rec.record.input.humanMinutes === 120 && failedRules === 3;
  notes.push(`fail recorded at ${rec.record?.checkedAt}; failed rules: ${rec.rules.filter((r) => !r.pass).map((r) => r.n).join(', ')}`);
  await page.keyboard.press('Escape');
  await sleep(400);
  checks.failStaysOff = (await websiteRow().getAttribute('data-state')) === 'off' && /rule 1, rule 4, rule 5 failed/.test(await err(invoke('orders:create', ORDER)));

  // 3. A pass turns it on.
  await websiteRow().getByTestId('service-gate').click();
  await page.getByTestId('gate').waitFor();
  await page.getByTestId('gate-minutes').fill('45');
  await page.getByTestId('gate-free').click();
  await page.getByTestId('gate-links').fill('https://www.olx.com.pk/item/a\nhttps://www.olx.com.pk/item/b\nhttps://www.olx.com.pk/item/c');
  await page.getByTestId('gate-seen').fill(ymd(today));
  await page.getByTestId('gate-check').click();
  await page.getByText('Passed. The service is on.').waitFor();
  await page.keyboard.press('Escape');
  await sleep(400);
  checks.passTurnsOn = (await websiteRow().getAttribute('data-state')) === 'not_started';
  await openLocal();
  checks.passInNewOrderList = (await serviceOptions()).some((o) => /Simple shop website/.test(o));

  // 4. A website order: the site window, the HTML file and the phone picture (real locked render window).
  const order = await invoke('orders:create', ORDER);
  await openLocal();
  await page.getByTestId('order-website').click();
  await page.getByTestId('site-work').waitFor();
  await page.getByTestId('site-shopNameUr').fill('بلال ہیئر کٹنگ');
  await page.getByTestId('site-tagline').fill('Haircuts and shaves for men and boys');
  await page.getByTestId('site-about').fill('A family barber shop since 2015.');
  await page.getByTestId('site-hours').fill('Every day 10am-10pm');
  await page.getByTestId('site-address').fill('Shop 4, Main Bazar, Samanabad, Lahore');
  await page.getByTestId('site-whatsapp').fill('0300 1234567');
  await page.getByTestId('site-mapLink').fill('https://evil.example/maps');
  await page.getByTestId('site-items').fill('Haircut | بال کٹوائی | 300\nShave | شیو | 150\nKids haircut | بچوں کی کٹنگ | 200');
  await page.getByTestId('site-save').click();
  await page.getByTestId('site-blocker').first().waitFor();
  checks.badMapLinkBlocked = /Google Maps share link/.test(await page.getByTestId('site-blocker').first().textContent()) && (await page.getByTestId('site-make').isDisabled());
  await page.getByTestId('site-mapLink').fill('https://maps.app.goo.gl/AbC123');
  await page.getByTestId('site-make').click();
  await page.getByTestId('site-file').nth(1).waitFor({ timeout: 30000 });
  const v = await invoke('website:get', { orderId: order.id });
  const dir = join(userData, 'customers', order.id);
  const html = readFileSync(join(dir, 'Website - Bilal Barber.html'), 'utf8');
  const png = readFileSync(join(dir, 'Website - Bilal Barber (phone).png'));
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  checks.htmlSafe = !/<script|<iframe|<form|<img|<link|@import|url\(/i.test(html) && html.includes("default-src 'none'") && hrefs.every((x) => /^(tel:|https:\/\/wa\.me\/|https:\/\/maps\.app\.goo\.gl\/)/.test(x));
  checks.htmlHasFacts = html.includes('https://wa.me/923001234567') && html.includes('بال کٹوائی') && html.includes('Rs 300') && html.includes('Samanabad');
  checks.phonePicture = w === 780 && h >= 1688 && png.length > 20000;
  notes.push(`files: ${v.files.map((f) => `${f.name} (${f.bytes} bytes)`).join(', ')}; picture ${w} x ${h}`);
  copyFileSync(join(dir, 'Website - Bilal Barber.html'), join(outDir, 'website.html'));
  copyFileSync(join(dir, 'Website - Bilal Barber (phone).png'), join(outDir, 'website-phone.png'));
  await page.keyboard.press('Escape');
  await invoke('orders:cancel', { id: order.id });

  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  writeFileSync(join(outDir, 'website-fail.png'), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(e);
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
