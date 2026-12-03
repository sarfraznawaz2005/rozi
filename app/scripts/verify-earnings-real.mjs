// Epic 8E real check: the Accountant reads two pasted pages with a real model. Run: npx electron-vite build && node scripts/verify-earnings-real.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Model: the owner's Claude subscription (Haiku 4.5).
// The pages are made up here. Code reads every number; the model only points at lines.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9398;
const userData = mkdtempSync(join(tmpdir(), 'rozi-earnings-real-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);

const FREELANCER = `Freelancer
Dashboard  Browse  Manage  Messages
Transaction History
Show: All transactions   From: Nov 1, 2026   To: Nov 30, 2026
Date | Description | Amount | Balance
Nov 30, 2026 | Withdrawal to Local Bank Transfer (Request 88213) | -$60.00 | $7.50
Nov 27, 2026 | Project Fee for "Fix contact form" (Project #39114552) | -$3.00 | $67.50
Nov 27, 2026 | Milestone payment released for "Fix contact form" from client hassan_dev | $30.00 | $70.50
Nov 21, 2026 | Project Fee for "WordPress menu fix" (Project #39102231) | -$4.50 | $40.50
Nov 21, 2026 | Milestone payment released for "WordPress menu fix" from client sara.k | $45.00 | $45.00
Total credits: $75.00   Total debits: -$67.50
Need help? Write to ali.khan.lhr88@gmail.com or call 0300-1234567
Account balance: $7.50`;
const WANT_FL = [
  ['payout', 6000],
  ['fee', 300],
  ['payment', 3000],
  ['fee', 450],
  ['payment', 4500],
];
const WALLET = `JazzCash  Transaction History
Date Time Type Amount Status
02 Dec 2026 10:14 Money received from Payoneer (TID 4471982233) Rs. 16,450.00 Successful
01 Dec 2026 18:02 Mobile load 0301-7654321 Rs. 200.00 Successful
Available balance Rs. 16,250.00`;

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });

  let t = Date.now();
  const fl = await invoke('earnings:paste', { platform: 'freelancer', url: 'https://www.freelancer.com/payments/transactions', text: FREELANCER });
  notes.push(`freelancer (${Math.round((Date.now() - t) / 1000)} s): ${fl.proposed.map((r) => `${r.kind} ${r.amountMinor} ${r.currency} ${r.occurredOn} "${r.label ?? ''}"`).join(' | ')}`);
  const got = fl.proposed.map((r) => [r.kind, r.amountMinor]);
  const key = (x) => `${x[0]}:${x[1]}`;
  checks.freelancerRowsAllRealNoTotals = got.length > 0 && got.every((g) => WANT_FL.some((w) => key(w) === key(g))) && !fl.proposed.some((r) => /Total|balance/i.test(r.evidence.split('|')[1] ?? r.evidence) && !/Withdrawal|Fee|payment/i.test(r.evidence));
  checks.freelancerFoundMost = WANT_FL.filter((w) => got.some((g) => key(g) === key(w))).length >= 4 && fl.proposed.every((r) => r.currency === 'USD' && /^2026-11-\d\d$/.test(r.occurredOn ?? ''));

  t = Date.now();
  const jc = await invoke('earnings:paste', { platform: 'bank', url: 'https://www.jazzcash.com.pk/transactions', text: WALLET });
  notes.push(`wallet (${Math.round((Date.now() - t) / 1000)} s): ${jc.proposed.map((r) => `${r.kind} ${r.amountMinor} ${r.currency} ${r.occurredOn}`).join(' | ')}`);
  checks.walletPkrRead = jc.proposed.some((r) => r.amountMinor === 1645000 && r.currency === 'PKR' && r.occurredOn === '2026-12-02') && !jc.proposed.some((r) => r.amountMinor === 1625000);

  const act = (await invoke('activity:list', { limit: 20 })).entries.filter((e) => e.actor === 'accountant');
  checks.emailAndPhoneRemoved = act.some((e) => /Removed before reading: .*EMAIL/.test(e.summary) && /phone/.test(e.summary));
  notes.push(`activity: ${act.map((e) => e.summary).join(' | ')}`);
  const ov = await invoke('agents:overview', undefined);
  notes.push(`tokens: accountant ${ov.agents.find((a) => a.name === 'accountant')?.tokensToday}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {}
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
