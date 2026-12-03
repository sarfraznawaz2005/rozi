// TASK-053 dev check: add, test and use AI providers on the AI Providers page.
// Run: npx electron-vite build && node scripts/verify-providers.mjs [--claude]
//   Default: a fake OpenAI-compatible server on 127.0.0.1 (no cost, nothing leaves the PC).
//   --claude also adds the owner's Claude subscription and runs one tiny real test call.
// Uses a fresh temp data folder. Writes scripts/shots/providers-*.png and scripts/shots/providers-result.json.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9349;
const out = new URL('./shots/', import.meta.url);
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-providers-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const errors = [];
const KEY = 'sk-test-' + Math.random().toString(36).slice(2, 14);

// Fake OpenAI-compatible server: lists two models and answers chat calls.
const seen = { models: 0, chats: 0, auth: new Set() };
const server = createServer((req, res) => {
  seen.auth.add(req.headers.authorization ?? '');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      seen.models++;
      return res.end(JSON.stringify({ data: [{ id: 'fake-large' }, { id: 'fake-small' }] }));
    }
    if (req.url === '/v1/chat/completions') {
      seen.chats++;
      const model = JSON.parse(body || '{}').model;
      return res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          created: 0,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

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
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  };
  return { page, close };
}
const invoke = (page, ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const dialog = (page) => page.getByRole('dialog');

let app = await launch();
let { page } = app;
await invoke(page, 'setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
await page.reload();
await page.locator('aside').waitFor();
await page.evaluate(() => (location.hash = '#/providers'));
await page.getByRole('heading', { name: 'AI Providers', exact: true }).waitFor();
checks.emptyState = (await page.getByText('No AI provider yet').count()) === 1;
writeFileSync(new URL('providers-1-empty.png', out), await page.screenshot());

// The picker lists the providers, without OpenCode.
await page.getByRole('button', { name: 'Add provider' }).first().click();
await dialog(page).waitFor();
const kinds = await dialog(page).locator('button').allTextContents();
checks.pickerHasNoOpenCode = !kinds.some((t) => /opencode/i.test(t)) && kinds.some((t) => t.includes('Ollama')) && kinds.some((t) => t.includes('Claude subscription'));
writeFileSync(new URL('providers-2-picker.png', out), await page.screenshot());

// Add a Custom provider on the fake server, with a key.
await dialog(page).getByRole('button', { name: /^Custom/ }).click();
await dialog(page).getByLabel('Name').fill('Fake local server');
await dialog(page).getByLabel('Address').fill(fakeUrl);
await dialog(page).getByLabel(/API key/i).fill(KEY);
await sleep(1500); // the form loads the model list after typing stops
await dialog(page).getByRole('button', { name: 'Test' }).click();
await dialog(page).getByText(/works|answered|OK/i).first().waitFor({ timeout: 15000 }).catch(() => {});
writeFileSync(new URL('providers-3-form.png', out), await page.screenshot());
await dialog(page).getByRole('button', { name: 'Add provider' }).click();
await page.getByText('Working').first().waitFor({ timeout: 15000 }).catch(() => {});
await sleep(500);
checks.addedAndTested = (await page.getByText('Working').count()) >= 1;

const list = await invoke(page, 'ai:providers:list');
checks.keyNeverSentToPage = list.length === 1 && list[0].hasKey === true && !JSON.stringify(list).includes(KEY) && !(await page.content()).includes(KEY);
checks.keySentToServer = seen.auth.has(`Bearer ${KEY}`);
checks.modelsListed = seen.models > 0;
checks.realGeneration = seen.chats > 0;
const slots = await invoke(page, 'ai:slots:get');
checks.slotsFilled = !!slots.main && slots.main.providerId === list[0].id;
writeFileSync(new URL('providers-4-added.png', out), await page.screenshot({ fullPage: true }));

// Optional: the owner's Claude subscription, one tiny real call.
if (process.argv.includes('--claude')) {
  await page.getByRole('button', { name: 'Add provider' }).first().click();
  await dialog(page).getByRole('button', { name: /^Claude subscription/ }).click();
  await dialog(page).getByText('Claude Code found').waitFor({ timeout: 5000 }).catch(() => {});
  checks.claudeFound = (await dialog(page).getByText('Claude Code found').count()) === 1;
  await dialog(page).getByRole('button', { name: 'Add provider' }).click();
  await page.waitForFunction(() => document.body.innerText.match(/Working/g)?.length >= 2 || /Failed/.test(document.body.innerText), null, { timeout: 90000 }).catch(() => {});
  const all = await invoke(page, 'ai:providers:list');
  const claude = all.find((p) => p.kind === 'claude-subscription');
  checks.claudeWorks = claude?.testOk === true;
  if (!checks.claudeWorks) errors.push(`claude test: ${claude?.testError}`);
  writeFileSync(new URL('providers-5-claude.png', out), await page.screenshot({ fullPage: true }));
}
await app.close();

// After a restart the provider is still there, the key is still saved and sealed.
app = await launch();
page = app.page;
const again = await invoke(page, 'ai:providers:list');
checks.survivesRestart = again.some((p) => p.name === 'Fake local server' && p.hasKey && p.testOk === true);
const test = await invoke(page, 'ai:providers:test', { id: again.find((p) => p.name === 'Fake local server').id, modelId: 'fake-small' });
checks.testAfterRestart = test.ok === true && test.model === 'fake-small';
await app.close();
server.close();
checks.keyNotPlainInDb = !readFileSync(join(userData, 'data', 'rozi.db')).includes(Buffer.from(KEY));

const ok = errors.length === 0 && Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), ok, checks, seen: { models: seen.models, chats: seen.chats }, errors };
writeFileSync(new URL('providers-result.json', out), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
