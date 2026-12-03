// TASK-090 release check: one full order in the INSTALLED Rozi (not the dev build).
// Run after installing dist\Rozi Setup <version>.exe: node scripts/verify-release-order.mjs [--claude]
// WARNING: the installed app uses the owner's real data folder (%APPDATA%\Rozi). Ask the owner first.
// It adds one order "TEST - Rozi release check" for Rs 1 (paid, delivered, so it shows as Rs 1 income),
// with a menu PDF and PNG. No receipt (it would save a test business name in the owner's settings). --claude also adds the Claude subscription provider, makes the
// Sales Kit for menus on Haiku (no customer data), then removes the provider again.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 9371;
const CLAUDE = process.argv.includes('--claude');
const exe = join(process.env.LOCALAPPDATA, 'Programs', 'rozi', 'Rozi.exe');
const data = join(process.env.APPDATA, 'Rozi');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const child = spawn(exe, [`--remote-debugging-port=${PORT}`], { stdio: 'ignore', detached: false });
let browser;
for (let i = 0; i < 60 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
if (!browser) {
  console.log('FAIL could not reach the installed app on the debug port');
  process.exit(1);
}
let page;
for (let i = 0; i < 40 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
page.on('pageerror', (e) => errors.push(String(e)));
await page.locator('main h1').first().waitFor({ timeout: 30000 });
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
let claudeId = null;

try {
  const info = await invoke('app:info', undefined);
  checks.isInstalledRelease = info.isPackaged === true;
  notes.push(`app ${JSON.stringify({ version: info.version, isPackaged: info.isPackaged })}`);
  checks.noTestHooks = /No handler|not registered|unknown/i.test(await invoke('test:subscription:trainingOff', { off: true }).then(() => 'ok', (e) => String(e.message)));

  // One full order: create, make the menu (locked render window and bundled fonts), checks, payment, receipt, deliver.
  // A run that stopped early leaves its open order: use it again, so there is only one test order.
  const NAME = 'TEST - Rozi release check';
  const o = (await invoke('orders:list', { filter: 'active' })).find((x) => x.customerName === NAME && !x.deliveredAt && !x.cancelledAt) ?? (await invoke('orders:create', { customerName: NAME, customerContact: null, service: 'menu', request: 'Release check menu', pricePkr: 1 }));
  await invoke('menus:save', {
    orderId: o.id,
    work: {
      lang: 'both', style: 'classic', kind: 'menu', shopName: 'Test Tikka', shopNameUr: 'ٹیسٹ تکہ', phone: '0300 0000000', address: 'Test', footer: '',
      sections: [{ title: 'Tikka', titleUr: 'تکہ', columns: [], items: [{ name: 'Chicken tikka', nameUr: 'چکن تکہ', prices: [450], note: '' }] }],
    },
  });
  const m = await invoke('menus:make', { orderId: o.id });
  const dir = join(data, 'customers', o.id);
  const pdf = m.files.find((f) => f.kind === 'pdf');
  const png = m.files.find((f) => f.kind === 'png');
  checks.menuFilesMade = !!pdf && !!png && existsSync(join(dir, pdf.name)) && readFileSync(join(dir, pdf.name)).subarray(0, 4).toString() === '%PDF' && png.bytes > 10000;
  notes.push(`menu: ${m.files.map((f) => `${f.name} ${f.bytes} bytes`).join(', ')}`);
  // No receipt: it would save a test business name in the owner's receipt settings.
  let v = await invoke('orders:get', { id: o.id }).catch(() => o);
  if (v.paidPkr < v.pricePkr) v = await invoke('orders:pay', { id: o.id, amountPkr: v.pricePkr - v.paidPkr, method: 'raast' });
  for (const item of v.checklist.items) v = await invoke('orders:check', { id: o.id, item: item.id, ticked: true });
  v = await invoke('orders:deliver', { id: o.id });
  checks.orderDone = v.stage === 'done';
  notes.push(`order ${o.id}: stage ${v.stage}, paid Rs ${v.paidPkr}`);

  if (CLAUDE) {
    claudeId = (await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude (release check)', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' })).id;
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: claudeId, modelId: 'claude-haiku-4-5-20251001' } });
    await invoke('salesKit:prices:set', { service: 'menu', prices: [{ item: 'One page menu (English and Urdu)', pricePkr: 1000 }] });
    const k = await invoke('salesKit:make', { service: 'menu' });
    checks.claudeSalesKit = !!k.kit?.olxTitle && /haiku/.test(k.kit.model);
    notes.push(`sales kit by ${k.kit?.model}: "${k.kit?.olxTitle}"`);
  }
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  if (claudeId) {
    await invoke('ai:slots:set', { slot: 'main', value: null }).catch(() => {});
    await invoke('ai:providers:remove', { id: claudeId }).catch((e) => notes.push(`provider not removed: ${e.message}`));
  }
  await browser.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T'], { stdio: 'ignore' });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
