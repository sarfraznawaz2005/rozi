// TASK-104 Phase 5 gate: "Earning Ways shows only ways that fit the country, payout, and image settings, and each
// needs enabling".
// Run: npx electron-vite build && node scripts/verify-phase5.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. No AI call, no network.
// For each settings set, the rows on the Earning Ways page ("You can use") are compared with a list this script
// works out by itself from the catalog facts (country row, status, hidden, AI images, payout methods).
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9381;
const userData = mkdtempSync(join(tmpdir(), 'rozi-phase5-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

let child;
let browser;
let page;
async function launch() {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.locator('h1').first().waitFor();
}
async function close() {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  await sleep(1500);
}
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const list = async () => (await invoke('ways:list', undefined)).ways;
const row = (id) => page.locator(`[data-testid="way-row"][data-way="${id}"]`);

/** The script's own copy of the rule, from the catalog facts only (not from the gate answer). */
function expected(ways, s) {
  return ways
    .filter(({ way }) => {
      if (way.state === 'retired') return false;
      const r = way.countries.find((c) => c.country === s.country);
      if (!r || r.status === 'blocked' || way.hidden) return false;
      if (way.needsAiImages && !s.aiImages) return false;
      return r.methods.some((m) => s.payout[m]);
    })
    .map(({ way }) => way.id)
    .sort();
}

/** The rows the owner sees on the page, after the settings change and a reload. */
async function shown() {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/ways'));
  await page.locator('[data-testid="ways-counts"]').waitFor();
  await sleep(500);
  return (await page.locator('[data-testid="way-row"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-way')))).sort();
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

try {
  await launch();

  // ---------- no country yet: nothing shows, nothing can be turned on ----------
  const fresh = await list();
  const enableNoCountry = await invoke('ways:enable', { id: 'upwork', on: true }).then(() => 'allowed', (e) => String(e.message ?? e));
  checks.noCountryShowsNothing = fresh.length >= 130 && fresh.every((v) => !v.gate.shows && !v.gate.canEnable && !v.way.enabled) && /cannot be turned on/.test(enableNoCountry);
  notes.push(`no country: ${fresh.length} ways in the catalog, ${fresh.filter((v) => v.gate.shows).length} show; enable answer "${enableNoCountry.slice(0, 90)}"`);

  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });

  // ---------- each settings set: the page shows exactly the ways that fit ----------
  const SETS = [
    { name: 'PK, bank + wallet', country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false },
    { name: 'PK, + Payoneer', country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: true }, aiImages: false },
    { name: 'PK, + AI images', country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: true },
    { name: 'PK, all on', country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: true }, aiImages: true },
    { name: 'PK, Payoneer only', country: 'PK', payout: { localBank: false, mobileWallet: false, payoneer: true }, aiImages: false },
    { name: 'PK, wallet only', country: 'PK', payout: { localBank: false, mobileWallet: true, payoneer: false }, aiImages: false },
    { name: 'US (no payout data)', country: 'US', payout: { localBank: true, mobileWallet: true, payoneer: true }, aiImages: true },
  ];
  const seen = {};
  let allMatch = true;
  for (const s of SETS) {
    await invoke('settings:save', { country: s.country, payout: s.payout, aiImages: s.aiImages });
    const ways = await list();
    const want = expected(ways, s);
    const got = await shown();
    const gateSays = ways.filter((v) => v.gate.shows && v.way.state !== 'retired').map((v) => v.way.id).sort();
    const ok = same(got, want) && same(gateSays, want);
    allMatch &&= ok;
    seen[s.name] = new Set(got);
    const counts = await page.getByTestId('ways-counts').innerText();
    notes.push(`${ok ? 'match' : 'DIFF '} ${s.name}: page ${got.length}, expected ${want.length} | "${counts.replace(/\s+/g, ' ').slice(0, 80)}"`);
    if (!ok) notes.push(`   only page: ${got.filter((x) => !want.includes(x)).join(', ')} | only expected: ${want.filter((x) => !got.includes(x)).join(', ')}`);
  }
  const base = seen['PK, bank + wallet'];
  const anchors = {
    fiverrNeedsPayoneer: !base.has('fiverr') && seen['PK, + Payoneer'].has('fiverr'),
    logosNeedImages: !base.has('local-logos') && seen['PK, + AI images'].has('local-logos'),
    payoneerOnlyDropsLocal: !seen['PK, Payoneer only'].has('upwork') || !seen['PK, Payoneer only'].has('local-logos'),
    usShowsNone: seen['US (no payout data)'].size === 0 && (await page.getByTestId('ways-empty').count()) === 1,
    basePk: base.size > 0,
  };
  checks.pageShowsOnlyFittingWays = allMatch && Object.values(anchors).every(Boolean);
  notes.push(`anchors: ${JSON.stringify(anchors)}`);

  // ---------- each needs enabling: with every setting on, all shown ways start off ----------
  await invoke('settings:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: true }, aiImages: true });
  const allOn = await shown();
  const views = await list();
  const switches = page.locator('[data-testid="way-row"] [role="switch"]');
  const nSwitch = await switches.count();
  const checked = await switches.evaluateAll((els) => els.filter((e) => e.getAttribute('aria-checked') === 'true').length);
  checks.allStartOff = views.every((v) => !v.way.enabled && !v.gate.active && v.way.enabledAt === null) && nSwitch === allOn.length && checked === 0;
  notes.push(`start: ${allOn.length} ways show, ${nSwitch} switches, ${checked} on, ${views.filter((v) => v.gate.active).length} run`);

  // ---------- enabling: only by the owner's click and Yes; only that one way runs ----------
  const needsTest = views.find((v) => v.gate.shows && v.gate.needsTest);
  const testSwitchOff = needsTest ? await row(needsTest.way.id).getByRole('switch').isDisabled() : false;
  const testRefused = needsTest ? await invoke('ways:enable', { id: needsTest.way.id, on: true }).then(() => false, () => true) : false;
  const up = row('upwork');
  await up.getByRole('switch').click();
  const dlg = page.getByRole('alertdialog');
  await dlg.waitFor();
  const asked = await dlg.innerText();
  await dlg.getByRole('button', { name: 'Not now', exact: true }).click();
  await dlg.waitFor({ state: 'detached' });
  const afterCancel = (await list()).find((v) => v.way.id === 'upwork');
  await up.getByRole('switch').click();
  await dlg.waitFor();
  await dlg.getByRole('button', { name: 'Turn on', exact: true }).click();
  await dlg.waitFor({ state: 'detached' });
  await up.getByText('Running').waitFor();
  const running = (await list()).filter((v) => v.gate.active).map((v) => v.way.id);
  checks.eachNeedsEnabling = !!needsTest && testSwitchOff && testRefused && /quick earning gate/.test(asked) && !afterCancel.way.enabled && running.length === 1 && running[0] === 'upwork';
  notes.push(`enable: test-needed "${needsTest?.way.id}" switch disabled ${testSwitchOff}, refused ${testRefused}; Cancel keeps off ${!afterCancel.way.enabled}; after Yes running: ${running.join(', ')}`);

  // ---------- a later settings change stops a way that no longer fits ----------
  await invoke('settings:save', { country: 'US' });
  const inUs = (await list()).find((v) => v.way.id === 'upwork');
  const usRows = await shown();
  await invoke('settings:save', { country: 'PK' });
  const backPk = (await list()).find((v) => v.way.id === 'upwork');
  checks.settingsChangeStopsWay = inUs.way.enabled && !inUs.gate.active && !inUs.gate.shows && usRows.length === 0 && backPk.gate.active;
  notes.push(`country US: upwork on ${inUs.way.enabled}, runs ${inUs.gate.active}, page rows ${usRows.length}; back to PK runs ${backPk.gate.active}`);

  // ---------- restart: the settings and the one enabled way survive ----------
  await close();
  browser = undefined;
  page = undefined;
  await launch();
  const after = await list();
  checks.survivesRestart = after.filter((v) => v.gate.active).map((v) => v.way.id).join() === 'upwork' && after.filter((v) => v.way.enabled).length === 1;
  notes.push(`restart: running ${after.filter((v) => v.gate.active).map((v) => v.way.id).join(', ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 5).join(' / ')}`);
  await close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const x of notes) console.log(`     ${x}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
