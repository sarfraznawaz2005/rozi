// TASK-074 dev check: the Sales Kit on the Local Services page.
// Run: npx electron-vite build && node scripts/verify-sales-kit.mjs [--claude]
//   Default: a fake OpenAI-compatible server on 127.0.0.1. Its first reply has a price the owner did not set,
//   so the repair round is checked too. --claude also makes one kit with the owner's Claude subscription (haiku).
// Uses a fresh temp data folder. Writes scripts/shots/kit-*.png.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9357;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-kit-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const MARK = 'SAMPLE / نمونہ: made-up details, not a real customer.';

// ---------- fake OpenAI-compatible server ----------
const KIT = {
  olxTitle: 'Restaurant menu and price list in Urdu and English',
  olxBody: 'A clear menu for your restaurant or tea stall. Menu text in Urdu and English: Rs 700. Menu with a print-ready price list: Rs 1,200. Made with AI help and checked by hand. Pay by Raast or mobile wallet, 50% first.\nاردو اور انگریزی میں مینو۔',
  statusText: 'New menu for your shop? Urdu and English, Rs 700. مینو بنوائیں۔',
  sampleTitle: 'Sample menu',
  sampleText: 'Chaye Khana Example (made-up shop)\nDoodh patti chai: Rs 80\nAloo paratha: Rs 150\nChicken karahi (half): Rs 900\nOrders: 0300 1234567',
};
let replies = [];
const chats = [];
const answer = (text) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats.push(JSON.parse(body || '{}'));
      return res.end(JSON.stringify(answer(replies.shift() ?? 'no reply left')));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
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
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('main h1').first().waitFor();
  return {
    page,
    // Read the Windows clipboard with PowerShell, as the owner's paste would.
    clipboard: async () =>
      (await import('node:child_process'))
        .execFileSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'utf8' })
        .replace(/\r\n/g, '\n')
        .replace(/\n$/, ''),
    close: async () => {
      await browser.close().catch(() => {});
      child.kill();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    },
  };
}
const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const amounts = (t) => [...t.matchAll(/(?:\brs\.?|\bpkr|روپے)\s*:?\s*(\d[\d,]*)/gi)].map((m) => Number(m[1].replaceAll(',', '')));

const app = await launch();
const { page } = app;
try {
  await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke(page, 'ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-kit-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });

  // 1. The Sales Kit part lists every active service.
  await page.getByRole('radio', { name: 'Sales Kit' }).click();
  await page.getByTestId('sales-kit').waitFor();
  const services = await page.getByTestId('kit-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-service')));
  // The simple shop website stays hidden until its quick earning gate passes (TASK-089).
  checks.everyServiceHasKit = services.length === 12 && !services.includes('other') && services.includes('cv') && !services.includes('website');
  checks.newOrderHidden = (await page.getByTestId('order-new').count()) === 0;
  notes.push(`kits: ${services.join(', ')}`);

  // 2. No prices: the Make button is off.
  const menu = page.locator('[data-testid="kit-card"][data-service="menu"]');
  await menu.locator('button[aria-expanded]').click();
  checks.makeNeedsPrices = await menu.getByTestId('kit-make').isDisabled();

  // 3. The owner sets two prices.
  await menu.getByTestId('kit-price-item').nth(0).fill('Menu text in Urdu and English');
  await menu.getByTestId('kit-price-amount').nth(0).fill('700');
  await menu.getByTestId('kit-price-add').click();
  await menu.getByTestId('kit-price-item').nth(1).fill('Menu with print-ready price list');
  await menu.getByTestId('kit-price-amount').nth(1).fill('1,200');
  checks.makeOffWhileUnsaved = await menu.getByTestId('kit-make').isDisabled();
  await menu.getByTestId('kit-prices-save').click();
  await menu.getByTestId('kit-price-list').waitFor();
  const priceList = await menu.getByTestId('kit-price-list').textContent();
  checks.priceListFromOwner = priceList.includes('• Menu text in Urdu and English: Rs 700') && priceList.includes('• Menu with print-ready price list: Rs 1,200');

  // 4. Make the kit. The fake AI first writes a price the owner did not set; Rozi sends it back.
  replies = [JSON.stringify({ ...KIT, statusText: 'Big sale! Menu only Rs 199 today. مینو بنوائیں۔' }), JSON.stringify(KIT)];
  await menu.getByTestId('kit-make').click();
  await menu.getByTestId('kit-sample').waitFor({ timeout: 20000 });
  checks.repairedWrongPrice = chats.length === 2 && JSON.stringify(chats[1].messages).includes('Rs 199 are not the owner');
  checks.promptHasOwnerPrices = JSON.stringify(chats[0].messages).includes('Menu text in Urdu and English: Rs 700');
  checks.statusIsFixed = (await menu.getByTestId('kit-status-text').textContent()) === KIT.statusText;
  checks.olxAdShown = (await menu.getByTestId('kit-olx-title').textContent()) === KIT.olxTitle && (await menu.getByTestId('kit-olx-body').textContent()).includes('Rs 1,200');
  const sample = await menu.getByTestId('kit-sample').textContent();
  checks.sampleMarkedTopAndEnd = sample.startsWith(MARK) && sample.endsWith(MARK);
  checks.samplePhoneRemoved = !sample.includes('0300 1234567');
  checks.statusReady = (await menu.getByTestId('kit-status').textContent()) === 'Ready';
  writeFileSync(new URL('kit-menu.png', out), await page.screenshot({ fullPage: true }));

  // 5. Copy button.
  await menu.getByTestId('kit-copy').first().click();
  const toastText = await page.locator('[data-sonner-toast]').filter({ hasText: /copied|Could not copy/ }).first().textContent({ timeout: 5000 }).catch(() => 'no toast');
  checks.copyWorks = toastText.includes('Price list copied');
  const pasted = await app.clipboard();
  checks.copyPutsPriceList = pasted === priceList;
  if (!checks.copyWorks) notes.push(`copy toast: ${toastText}`);

  // 6. A price change makes the kit stale. It is saved after a restart (here: a fresh load).
  await menu.getByTestId('kit-price-amount').nth(0).fill('800');
  await menu.getByTestId('kit-prices-save').click();
  await menu.getByTestId('kit-stale').waitFor();
  checks.staleAfterPriceChange = (await menu.getByTestId('kit-status').textContent()) === 'Old prices';
  const listed = (await invoke(page, 'salesKit:list')).find((k) => k.service === 'menu');
  checks.savedInDatabase = listed.stale === true && listed.kit.sample.text.startsWith(MARK) && listed.prices[0].pricePkr === 800;

  // 7. Optional: one real kit on the owner's Claude subscription (haiku).
  if (process.argv.includes('--claude')) {
    const claude = await invoke(page, 'ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke(page, 'ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    const cvPrices = [
      { item: 'Basic CV', pricePkr: 500 },
      { item: 'CV with cover letter', pricePkr: 900 },
    ];
    await invoke(page, 'salesKit:prices:set', { service: 'cv', prices: cvPrices });
    const t0 = Date.now();
    const real = await invoke(page, 'salesKit:make', { service: 'cv' });
    const all = `${real.kit.olxTitle}\n${real.kit.olxBody}\n${real.kit.statusText}`;
    const found = amounts(all);
    checks.claudeKitMade = !!real.kit && real.kit.model === 'claude-haiku-4-5-20251001';
    checks.claudeOnlyOwnerPrices = found.every((n) => n === 500 || n === 900);
    checks.claudeNoPhone = !/\d{10,}/.test(all.replace(/(?<=\d)[\s-]+(?=\d)/g, ''));
    checks.claudeSampleMarked = real.kit.sample.text.startsWith(MARK) && real.kit.sample.text.endsWith(MARK);
    checks.claudeHasUrdu = /[؀-ۿ]/.test(real.kit.olxBody) && /[؀-ۿ]/.test(real.kit.statusText);
    notes.push(`claude kit in ${Math.round((Date.now() - t0) / 1000)}s, amounts ${JSON.stringify(found)}, title "${real.kit.olxTitle}"`);
    writeFileSync(new URL('kit-claude.json', out), JSON.stringify(real, null, 2));
  }
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('kit-fail.png', out), await page.screenshot({ fullPage: true }).catch(() => Buffer.alloc(0)));
  console.error(err);
  checks.ranToEnd = false;
} finally {
  await app.close();
  server.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
