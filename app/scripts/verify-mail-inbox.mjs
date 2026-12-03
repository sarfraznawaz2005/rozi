// TASK-157: the Email Inbox page shows mail as plain text, and rich mail in a sandboxed frame where no remote image,
// style, font, frame, form or script loads. A loopback server counts every request a planted vector could make.
// There is no Gmail in this check: a test hook adds the sample mail. Run: npx electron-vite build && node scripts/verify-mail-inbox.mjs
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9407;
const userData = mkdtempSync(join(tmpdir(), 'rozi-inbox-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const hits = [];
const server = createServer((req, res) => {
  hits.push(req.url);
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('x');
});
await listenSafe(server);
const H = `http://127.0.0.1:${server.address().port}`;
// Control: the server answers (from Node).
const control = await fetch(`${H}/control`).then((r) => r.ok, () => false);
hits.length = 0;

const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const html = `<html><head><link rel="stylesheet" href="${H}/v-link-css"><style>@import url("${H}/v-import"); @font-face{font-family:x;src:url("${H}/v-font")} body{background:url("${H}/v-css-bg")}</style>
<meta http-equiv="refresh" content="0;url=${H}/v-refresh"><base href="${H}/v-base/"></head>
<body background="${H}/v-body-bg" onload="fetch('${H}/v-onload')">
<p>Hello Sara, here is your <b>order</b>.</p>
<img src="${H}/v-img"><img srcset="${H}/v-srcset 2x"><img src="x" onerror="fetch('${H}/v-onerror')">
<img src="data:image/png;base64,${DOT}" alt="dot">
<div style="background-image:url('${H}/v-style-attr')">styled</div>
<video poster="${H}/v-poster" src="${H}/v-video"></video><audio src="${H}/v-audio"></audio>
<iframe src="${H}/v-iframe"></iframe><object data="${H}/v-object"></object><embed src="${H}/v-embed">
<svg><image href="${H}/v-svg-image"></image></svg>
<script src="${H}/v-script-src"></script><script>fetch('${H}/v-script-inline')</script>
<form action="${H}/v-form"><input type="image" src="${H}/v-input-image"><button>Send</button></form>
<a href="${H}/v-link-click" id="lnk">Track my order</a> <a href="javascript:fetch('${H}/v-js-link')">js link</a>
<table background="${H}/v-table-bg"><tr><td>row</td></tr></table>
</body></html>`;
const VECTORS = (html.match(/\/v-[a-z-]+/g) ?? []).length;

let child;
let browser;
let win;
const invoke = (ch, input) => win.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(300);
  }
}

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  await invoke('test:mail:add', { id: 'm1', from: 'Sara <sara@example.com>', subject: 'My order', receivedAt: '2026-12-03T09:00:00Z', text: null, html });
  await win.reload();
  await win.locator('main h1').first().waitFor();
  await win.evaluate(() => (location.hash = '#/inbox'));
  await win.getByTestId('inbox-not-linked').waitFor();
  await win.getByTestId('inbox-item').first().click();

  // Plain text first: made by code, shown as text.
  const text = await win.getByTestId('inbox-text').innerText();
  await sleep(1500);
  checks.plainTextByDefault = /Hello Sara, here is your order\./.test(text) && !/fetch\(|<img/.test(text) && (await win.getByTestId('inbox-frame').count()) === 0 && hits.length === 0;

  // Formatted view.
  await win.getByTestId('inbox-rich').click();
  const frameEl = win.getByTestId('inbox-frame');
  await frameEl.waitFor();
  const attrs = await frameEl.evaluate((f) => ({ sandbox: f.getAttribute('sandbox'), src: f.getAttribute('src'), doc: f.getAttribute('srcdoc'), ref: f.getAttribute('referrerpolicy') }));
  checks.frameIsSandboxed = attrs.sandbox === '' && attrs.src === null && attrs.ref === 'no-referrer' && attrs.doc.startsWith(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:;`);
  // The cleaned HTML has no load vector left: no address of the test server in any tag attribute, no script, no handler.
  const body = attrs.doc.split('<body>')[1] ?? '';
  const tags = body.match(/<[^>]*>/g) ?? [];
  const bad = tags.filter((t) => t.includes(H) || /\bon[a-z]+\s*=|\b(srcset|style|background|poster|href|action|data)\s*=|<(script|style|link|meta|base|iframe|object|embed|video|audio|svg|form|input)\b/i.test(t) || (/\bsrc\s*=/.test(t) && !/src="data:image\/png;base64,/.test(t)));
  checks.cleanedHtmlHasNoLoadVector = bad.length === 0 && body.includes('Hello Sara') && body.includes(`[${H}/v-link-click]`) && body.includes('data:image/png;base64,');
  if (bad.length) notes.push(`left in the cleaned HTML: ${bad.slice(0, 4).join(' ')}`);
  // The frame shows the mail; a click on the old link opens nothing.
  const frame = await until(async () => win.frames().find((f) => f !== win.mainFrame() && f.parentFrame() === win.mainFrame()));
  const shown = await until(async () => {
    const t = await frame.locator('body').innerText();
    return t.includes('Hello Sara') ? t : null;
  }, 15000);
  await frame.getByText('Track my order').click();
  await frame.getByText('js link').click().catch(() => {});
  await sleep(3000);
  checks.noRemoteLoadOrScript = hits.length === 0 && shown.includes(`${H}/v-link-click`);
  notes.push(`vectors planted: ${VECTORS}; server hits after view and clicks: ${hits.length}${hits.length ? ` (${hits.join(', ')})` : ''}`);
  notes.push(`server reachable from Node: ${control}. Not proven: that the renderer could reach it, because the app's own CSP (img-src 'self' data:) also blocks remote loads; so the 0 hits rest on 3 layers together: the cleaner, the frame sandbox and CSP, and the app CSP.`);
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser?.close().catch(() => {});
  server.close();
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
