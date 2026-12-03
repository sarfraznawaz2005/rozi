// TASK-071 dev check: customer privacy. The CNIC and phone filter in the app, and customer file deletion
// on the Local Services page (shown first, owner clicks Delete, per-order Keep).
// Run: npx electron-vite build && node scripts/verify-privacy.mjs
// Uses a temp data folder. No AI call. Writes scripts/shots/privacy-*.png and scripts/shots/privacy-result.json.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9353;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const errors = [];
const userData = mkdtempSync(join(tmpdir(), 'rozi-privacy-'));

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' },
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
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.locator('main h1').first().waitFor();
  await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });

  // 1. The filter, inside the built app (bundled @openredaction/core loads in main).
  const s = await invoke(page, 'test:privacy:scrub', { text: 'Ali, CNIC ۳۵۲۰۲-۱۲۳۴۵۶۷-۱, phone +92 300 1234567, shop 042-35761234, ali.khan@gmail.com. CV for Rs 1500 on 12/05/2026.' });
  checks.scrubRemovesAll = !/[۳۵۲]{5}|1234567|35761234|ali\.khan/.test(s.text);
  checks.scrubKeepsText = s.text.startsWith('Ali, CNIC [CNIC], phone [PHONE], shop [PHONE], ') && s.text.endsWith('CV for Rs 1500 on 12/05/2026.');
  checks.scrubCounts = s.found.cnic === 1 && s.found.phone === 2 && s.found.EMAIL === 1;

  // 2. Three orders with files: one ended 31 days ago, one ended 31 days ago but kept, one still open.
  const mk = (name) => invoke(page, 'orders:create', { customerName: name, customerContact: '0300-1234567', service: 'cv', request: 'CV please', pricePkr: 1000 });
  const old = await mk('Ali Old');
  const kept = await mk('Sara Kept');
  const open = await mk('Bilal Open');
  for (const o of [old, kept, open]) await invoke(page, 'test:orders:putFile', { id: o.id, name: 'cv.docx', text: 'customer data' });
  await invoke(page, 'test:orders:putFile', { id: old.id, name: 'cnic-photo.jpg', text: 'x'.repeat(2000) });
  for (const o of [old, kept]) {
    for (const i of o.checklist.items) await invoke(page, 'orders:check', { id: o.id, item: i.id, ticked: true });
    await invoke(page, 'orders:deliver', { id: o.id });
    await invoke(page, 'test:orders:age', { id: o.id, days: 31 });
  }
  const customers = join(userData, 'customers');
  checks.filesOnDisk = [old, kept, open].every((o) => existsSync(join(customers, o.id, 'cv.docx')));

  await page.evaluate(() => (location.hash = '#/local'));
  await page.reload();
  const card = page.getByTestId('files-due');
  await card.waitFor();
  checks.shownFirstBothDue = (await page.getByTestId('files-due-row').count()) === 2;

  // Per-order setting: Keep on the list.
  await page.getByTestId('files-due-row').filter({ hasText: 'Sara Kept' }).getByTestId('files-keep').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="files-due-row"]').length === 1, null, { timeout: 3000 }).catch(() => {});
  checks.keepRemovesFromList = (await page.getByTestId('files-due-row').count()) === 1 && (await page.getByTestId('files-due-row').textContent()).includes('Ali Old');
  writeFileSync(new URL('privacy-1-due.png', out), await page.screenshot());

  // Shown, not deleted: still on disk.
  checks.notDeletedBeforeClick = existsSync(join(customers, old.id, 'cnic-photo.jpg'));

  // The owner clicks Delete, sees the confirm, says no: nothing goes.
  await page.getByTestId('files-delete').click();
  const dlg = page.getByRole('alertdialog').or(page.getByRole('dialog'));
  await dlg.first().waitFor();
  checks.confirmSaysWhat = /Delete customer files of 1 order\?/.test(await dlg.first().textContent()) && /2 files/.test(await dlg.first().textContent());
  writeFileSync(new URL('privacy-2-confirm.png', out), await page.screenshot());
  await dlg.first().getByRole('button', { name: /Cancel/ }).click();
  await sleep(300);
  checks.cancelKeepsFiles = existsSync(join(customers, old.id, 'cnic-photo.jpg'));

  // Now yes.
  await page.getByTestId('files-delete').click();
  await dlg.first().getByRole('button', { name: 'Delete files' }).click();
  await card.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  checks.listGoneAfterDelete = (await card.count()) === 0;
  checks.oldDeleted = !existsSync(join(customers, old.id));
  checks.keptStays = existsSync(join(customers, kept.id, 'cv.docx'));
  checks.openStays = existsSync(join(customers, open.id, 'cv.docx'));
  checks.onlyOrderFoldersTouched = readdirSync(customers).sort().join() === [kept.id, open.id].sort().join();

  // The order card shows the setting and the dates.
  await page.getByRole('radio', { name: 'All' }).click();
  await page.getByTestId('order-card').filter({ hasText: 'Sara Kept' }).getByRole('button', { expanded: false }).first().click();
  const keptFiles = page.getByTestId('order-files');
  await keptFiles.first().waitFor();
  checks.cardShowsKept = (await page.getByTestId('order-files-when').first().textContent()).startsWith('Kept.');
  checks.oldOrderStillListed = (await page.getByTestId('order-card').filter({ hasText: 'Ali Old' }).count()) === 1;
  writeFileSync(new URL('privacy-3-order.png', out), await page.screenshot());

  // A direct IPC call cannot delete a kept or open order's files.
  const r = await invoke(page, 'orders:files:delete', { ids: [kept.id, open.id] });
  checks.ipcSkipsKeptAndOpen = r.deleted.length === 0 && r.skipped.length === 2;
} finally {
  await browser?.close().catch(() => {});
  child.kill();
}
const ok = errors.length === 0 && Object.keys(checks).length > 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, errors };
writeFileSync(new URL('privacy-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
