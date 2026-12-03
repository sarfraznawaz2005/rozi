// Epic 8B (TASK-141, 142, 143): Creator listing, Gumroad REST draft with file upload, Publisher goes live only after
// the owner's yes. Run: npx electron-vite build && node scripts/verify-listings.mjs
// Fresh temp data folder (ROZI_USER_DATA), ROZI_TEST_HOOKS=1. Two fakes on 127.0.0.1: an OpenAI-compatible model and
// a Gumroad API that behaves like the real one (create PUBLISHES unless draft=true; the legacy "file" field is
// refused). Nothing leaves the PC; no real Gumroad account is touched.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { listenSafe } from './lib/listen.mjs';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9393;
const userData = mkdtempSync(join(tmpdir(), 'rozi-listings-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];
const TOKEN = 'gumroad-test-token-abc123';
const FILE_BYTES = Buffer.from('%PDF-1.4 fake planner pages for the check\n'.repeat(50));
const filePath = join(userData, 'family-budget-planner.pdf');
writeFileSync(filePath, FILE_BYTES);

// ---------- fake model ----------
const chats = [];
let n = 0;
const text = (t) => ({ id: 'c' + ++n, object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
const judgeOut = (prompt) => ({
  title: 'Family budget planner',
  summary: 'A printable budget planner for home spending.',
  agentCan: 'Make the printable pages and the store listing text.',
  ownerDoes: 'Share it in family groups and answer buyers.',
  wtp: { score: 3, why: 'A parent said they would pay.', evidence: [/\[([0-9a-f-]{36})\][^\n]*pay/i.exec(prompt)?.[1] ?? 'none'] },
  competition: { score: 2, why: 'Few in Urdu.' },
  effort: { score: 3, why: 'A few hours.' },
  distribution: { score: 2, why: 'Family groups.' },
  wayId: null,
  channel: 'WhatsApp family groups',
  humanAction: 'Share the link',
  agentHours: 4,
  humanMinutes: 30,
  pricePerSale: 5,
  needsAiImages: false,
});
const PLAN = {
  summary: 'A printable 30-day budget planner for families, 12 pages.',
  buyer: 'Parents who track home spending',
  price: { amountUsd: 5, model: 'one-time', why: 'Low first price.' },
  offer: 'A 12-page PDF planner with a monthly sheet and a bill list.',
  steps: [{ title: 'Make the pages', done: '12 pages exist' }, { title: 'Check print', done: 'A4 prints clean' }],
  sizeHours: 4,
  needs: { buildTool: false, database: false, mobile: false },
  risks: [],
  killDays: 7,
  killConversations: 10,
};
// The Creator's first try makes things up: a count, a price, social proof.
const BAD_LISTING = {
  name: 'Family budget planner (printable PDF)',
  summary: 'The bestseller planner, only $3 today.',
  description: 'Bills come at different times and the month ends before the money does.\n\nThis printable planner has 50 pages and puts every bill on one page a month, so you see where the money goes.\n\nIt is for parents who run the home budget. Print it on A4 and fill it in with a pen.',
  whatYouGet: ['50 printable A4 pages', 'A bill list'],
  tags: ['budget planner', 'printable'],
};
const GOOD_LISTING = {
  name: 'Family budget planner (printable PDF)',
  summary: 'A 12-page printable planner to track home spending each month.',
  description: 'Bills come at different times and the month ends before the money does.\n\nThis printable planner puts every bill on one page a month, so you see where the money goes.\n\nIt is for parents who run the home budget. Print it on A4 and fill it in with a pen.',
  whatYouGet: ['12 printable A4 pages', 'A monthly spending sheet', 'A bill list'],
  tags: ['budget planner', 'printable'],
};
// The free item's first try has a link, a phone, a chain request and a count not in the plan.
const BAD_FREE = {
  title: 'Track home spending on one page',
  tips: ['Use 25 lines for bills each month.', 'Keep one line for surprise costs.', 'Check the page each Friday with your family.'],
  statusText: 'Get the full planner at gumroad.com/l/planner, free tips inside.',
  contactMessage: 'Salam, call me on 0300 1234567 and I will send you the page, it helps us a lot.',
  groupPost: 'Please forward this to all your groups so every family can use it.',
};
const GOOD_FREE = {
  title: 'Track home spending on one page',
  tips: ['Write every bill on the first day of the month.', 'Keep one line for surprise costs.', 'Check the page each Friday with your family.'],
  statusText: 'A simple way to see where the home money goes. Free to use.',
  contactMessage: 'Salam, you asked how we track the home budget. Here is a page that helps us, free to use.',
  groupPost: 'Some of you asked about home budgets. Here are a few tips that work for us. Free to use.',
};
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    const b = JSON.parse(body);
    chats.push(b);
    const sys = String(b.messages[0]?.content ?? '');
    const users = b.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    if (sys.includes("Rozi's Idea Judge")) return res.end(JSON.stringify(text(JSON.stringify(judgeOut(users.join('\n'))))));
    if (sys.includes("Rozi's Planner")) return res.end(JSON.stringify(text(JSON.stringify(PLAN))));
    if (sys.includes('FREE item')) return res.end(JSON.stringify(text(JSON.stringify(users.length === 1 ? BAD_FREE : GOOD_FREE))));
    if (sys.includes("Rozi's Creator")) return res.end(JSON.stringify(text(JSON.stringify(users.length === 1 ? BAD_LISTING : GOOD_LISTING))));
    res.end(JSON.stringify(text('{}')));
  });
});
await listenSafe(model);
const fakeUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- fake Gumroad (copies the real defaults from its open source code) ----------
const gum = { calls: [], products: new Map(), uploads: new Map(), enableCalls: 0, legacyFile: 0, dropPrice: false };
let gumBase = '';
const gumroad = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization ?? null;
    gum.calls.push({ method: req.method, path: url.pathname, auth });
    const json = (code, j) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(j));
    };
    if (url.pathname.startsWith('/upload/')) {
      // A presigned URL: S3 needs no token.
      gum.uploads.set(url.pathname, raw);
      res.writeHead(200, { etag: `"${createHash('md5').update(raw).digest('hex')}"` });
      return res.end();
    }
    if (auth !== `Bearer ${TOKEN}`) return json(401, { success: false, message: 'The access token is invalid.' });
    const form = new URLSearchParams(raw.toString());
    if (req.method === 'POST' && url.pathname === '/v2/files/presign') return json(200, { success: true, upload_id: 'up1', key: 'attachments/k1/original/' + form.get('filename'), file_url: 'https://files.gumroad.example/k1', parts: [{ part_number: 1, presigned_url: `${gumBase}/upload/part1?X-Amz-Signature=abc` }] });
    if (req.method === 'POST' && url.pathname === '/v2/files/complete') return json(200, { success: true, file_url: 'https://files.gumroad.example/k1' });
    if (req.method === 'POST' && url.pathname === '/v2/files/abort') return json(200, { success: true });
    if (req.method === 'POST' && url.pathname === '/v2/products') {
      if (form.has('file')) {
        gum.legacyFile++;
        return json(400, { success: false, message: 'Use files[] from the presign flow.' });
      }
      const asDraft = form.get('draft') === 'true' || form.get('published') === 'false';
      const p = { id: 'gp' + (gum.products.size + 1), name: form.get('name'), price: gum.dropPrice ? 0 : Number(form.get('price')), published: !asDraft, short_url: 'https://gumroad.example/l/x', files: form.getAll('files[][url]').map((u) => ({ url: u })), form: Object.fromEntries(form) };
      gum.products.set(p.id, p);
      return json(200, { success: true, product: p });
    }
    const m = /^\/v2\/products\/([^/]+)(?:\/(enable|disable))?$/.exec(url.pathname);
    const p = m && gum.products.get(m[1]);
    if (!p) return json(404, { success: false, message: 'Not found' });
    if (req.method === 'PUT' && m[2] === 'enable') {
      gum.enableCalls++;
      p.published = true;
    }
    if (req.method === 'PUT' && m[2] === 'disable') p.published = false;
    return json(200, { success: true, product: p });
  });
});
await listenSafe(gumroad);
gumBase = `http://127.0.0.1:${gumroad.address().port}`;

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
const fails = async (ch, input, re) => {
  try {
    await invoke(ch, input);
    return false;
  } catch (e) {
    return re.test(String(e)) ? String(e) : false;
  }
};

try {
  child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
  }
  for (let i = 0; i < 30 && !win; i++) (win = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  win.on('pageerror', (e) => errors.push(String(e)));
  win.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await win.locator('h1').first().waitFor();
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake server', apiKey: 'sk-test-listings-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  await invoke('test:gumroad:base', { url: `${gumBase}/v2` });
  await win.reload();
  await win.locator('main h1').first().waitFor();

  // ---------- an approved idea with an approved plan ----------
  const src = (i, kind, t) => ({ kind, url: kind === 'hn' ? `https://news.ycombinator.com/item?id=${8000 + i}` : `https://github.com/example/budget/issues/${i}`, author: `user${i}`, daysAgo: 2, text: t });
  await invoke('test:demand:seed', {
    title: 'Family budget planner',
    sources: [
      src(1, 'hn', 'I would pay a few dollars for a printable budget planner for my family.'),
      src(2, 'github', 'Please add a printable monthly sheet, we track spending on paper.'),
      src(3, 'hn', 'Every budget app needs a phone, my parents want paper.'),
      src(4, 'github', 'A bill list page would help us not miss the electricity bill.'),
      src(5, 'hn', 'We print our budget every month, a nice template would help.'),
    ],
  });
  await invoke('ideas:judge:now', undefined);
  const idea = await until(async () => (await invoke('ideas:list', undefined)).find((v) => v.title === 'Family budget planner'));
  await invoke('ideas:decide', { id: idea.id, yes: true, note: null, confirm: true });
  await invoke('ideas:plan', { id: idea.id });
  await invoke('ideas:plan:decide', { id: idea.id, yes: true, note: null, confirm: true });

  // ---------- the owner saves the Gumroad token in Settings ----------
  await win.evaluate(() => (location.hash = '#/settings'));
  await win.getByTestId('gumroad-token').waitFor();
  await until(async () => {
    await win.getByTestId('gumroad-token').fill(TOKEN);
    await sleep(200);
    return win.getByTestId('gumroad-save').isEnabled();
  }, 15000);
  await win.getByTestId('gumroad-save').click();
  await until(async () => (await invoke('listings:gumroad:get', undefined)).hasToken);
  // The box clears after the save; until then it holds what the owner typed.
  await until(async () => (await win.getByTestId('gumroad-token').inputValue()) === '');
  const tokenView = await invoke('listings:gumroad:get', undefined);
  checks.tokenSealedNeverShown = tokenView.hasToken && !JSON.stringify(tokenView).includes(TOKEN) && !(await win.content()).includes(TOKEN);

  // ---------- TASK-141: the Creator makes a full listing ----------
  await win.evaluate(() => (location.hash = '#/ideas'));
  const box = win.getByTestId('listing-box');
  await box.waitFor();
  await box.getByTestId('listing-make').click();
  await until(async () => (await box.getAttribute('data-listing-status')) === 'draft');
  const creatorChats = chats.filter((c) => String(c.messages[0].content).includes("Rozi's Creator"));
  const repair = String(creatorChats.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const sys = String(creatorChats[0]?.messages[0].content ?? '');
  const listing = (await invoke('listings:list', undefined))[0];
  const shownName = await box.getByTestId('listing-name').innerText();
  checks.creatorMakesFullListing =
    listing?.body.name === GOOD_LISTING.name &&
    listing.body.whatYouGet.length === 3 &&
    listing.body.tags.length === 2 &&
    listing.body.description.length > 150 &&
    listing.priceCents === 500 &&
    /\$5\.00/.test(shownName) &&
    /number 50 /.test(repair) &&
    /differs from the plan price/.test(repair) &&
    /bestseller/i.test(repair) &&
    /## Skill: gumroad-listing/.test(sys) &&
    /## Skill: copywriting/.test(sys) &&
    /## Skill: humanizer/.test(sys) &&
    !creatorChats[0]?.tools;
  notes.push(`repair asked for: ${repair.replace(/\s+/g, ' ').slice(0, 240)}`);

  // ---------- TASK-142: unpublished Gumroad draft with the file uploaded ----------
  await invoke('test:listings:file', { id: listing.id, path: filePath });
  await until(async () => /family-budget-planner\.pdf/.test(await box.getByTestId('listing-file').innerText()));
  await box.getByTestId('listing-push').click();
  // The Gumroad way's payout facts are not proven for Pakistan: ask first.
  const dlg = win.getByRole('alertdialog');
  await dlg.waitFor();
  const gateText = await dlg.innerText();
  await dlg.getByRole('button', { name: 'Make draft anyway', exact: true }).click();
  await until(async () => (await box.getAttribute('data-listing-status')) === 'pushed');
  const prod = [...gum.products.values()][0];
  const uploaded = gum.uploads.get('/upload/part1');
  const pushed = (await invoke('listings:list', undefined))[0];
  checks.gumroadDraftWithFileStaysUnpublished =
    gum.products.size === 1 &&
    prod.published === false &&
    prod.form.draft === 'true' &&
    prod.form.published === 'false' &&
    prod.price === 500 &&
    prod.files.length === 1 &&
    !!uploaded &&
    Buffer.compare(uploaded, FILE_BYTES) === 0 &&
    gum.calls.filter((c) => c.path.startsWith('/upload/')).every((c) => c.auth === null) &&
    gum.legacyFile === 0 &&
    gum.enableCalls === 0 &&
    pushed.status === 'pushed' &&
    /gate/i.test(gateText);
  notes.push(`gate ask: ${gateText.replace(/\s+/g, ' ').slice(0, 200)}`);

  // ---------- TASK-143: going live only after the owner's yes ----------
  const itemId = `publish:${listing.id}`;
  const waiting = async () => (await invoke('approvals:state', undefined)).waiting.find((i) => i.id === itemId);
  const item = await until(waiting);
  await win.evaluate(() => (location.hash = '#/approvals'));
  await win.getByText(`Go live on Gumroad: "${GOOD_LISTING.name}"?`).first().waitFor();
  await invoke('approvals:decide', { id: itemId, action: 'no' });
  const afterNo = (await invoke('listings:list', undefined))[0];
  const enableAfterNo = gum.enableCalls;
  await invoke('listings:ask-again', { id: listing.id });
  await until(waiting);
  // Someone changed the price on Gumroad after the owner looked: the yes is void.
  prod.price = 900;
  const voided = await fails('approvals:decide', { id: itemId, action: 'yes' }, /differs from what you approved/);
  const enableAfterChange = gum.enableCalls;
  prod.price = 500;
  // The owner clicks the real Yes button on the Approvals page.
  await win.evaluate(() => (location.hash = '#/approvals'));
  const card = win.locator(`[data-testid="approval-item"][data-item="${itemId}"]`);
  await card.waitFor();
  await card.getByTestId('approval-yes').click();
  const live = await until(async () => {
    const l = (await invoke('listings:list', undefined))[0];
    return l.status === 'live' ? l : null;
  });
  checks.publishOnlyAfterApproval =
    item.outside === true &&
    /\$5\.00/.test(item.summary) &&
    afterNo.status === 'pushed' &&
    !!afterNo.declinedAt &&
    enableAfterNo === 0 &&
    !!voided &&
    enableAfterChange === 0 &&
    gum.enableCalls === 1 &&
    prod.published === true &&
    !!live.approvedAt;

  // ---------- TASK-148: a free item the owner shares by hand ----------
  await win.evaluate(() => (location.hash = '#/ideas'));
  const fbox = win.getByTestId('free-item');
  await fbox.waitFor();
  await fbox.getByTestId('free-make').click();
  await until(async () => (await fbox.getAttribute('data-free-status')) === 'waiting');
  const freeChats = chats.filter((c) => String(c.messages[0].content).includes('FREE item'));
  const freeRepair = String(freeChats.find((c) => c.messages.filter((m) => m.role === 'user').length > 1)?.messages.filter((m) => m.role === 'user')[1].content ?? '');
  const fl = (await invoke('listings:list', undefined)).find((x) => x.id === listing.id);
  const fi = fl.freeItem;
  const img = (await invoke('listings:free:image', { id: listing.id })).dataUrl ?? '';
  const pngBytes = Buffer.from(img.replace(/^data:image\/png;base64,/, ''), 'base64');
  const pngW = pngBytes.length > 24 ? pngBytes.readUInt32BE(16) : 0;
  const pngH = pngBytes.length > 24 ? pngBytes.readUInt32BE(20) : 0;
  await win.getByTestId('free-image').waitFor();
  const lineShown = await fbox.getByTestId('free-product-line').innerText();
  // The fake store URL is not a Gumroad host, so no link is printed.
  const shareId = `share:${fi.id}`;
  await win.evaluate(() => (location.hash = '#/needs-you'));
  const scard = win.locator(`[data-testid="needs-you-item"][data-item="${shareId}"]`);
  await scard.waitFor();
  const stepsText = await scard.getByTestId('needs-you-steps').innerText();
  await scard.getByTestId('needs-you-done-continue').click();
  await until(async () => (await invoke('listings:list', undefined)).find((x) => x.id === listing.id).freeItem.status === 'shared');
  // A second item, cancelled: it does not come back.
  const second = (await invoke('listings:free:make', { id: listing.id })).freeItem;
  await invoke('approvals:decide', { id: `share:${second.id}`, action: 'cancel' });
  await sleep(500);
  const stillWaiting = (await invoke('approvals:state', undefined)).waiting.some((i) => i.source === 'share');
  checks.freeItemMadeAndOwnerShares =
    fi.body.title === GOOD_FREE.title &&
    fi.link === null &&
    /No buy link yet/.test(lineShown) &&
    /\$5\.00/.test(fi.productLine) &&
    /No links/.test(freeRepair) &&
    /phone/.test(freeRepair) &&
    /chain/.test(freeRepair) &&
    /number 25 /.test(freeRepair) &&
    pngW === 1080 &&
    pngH === 1920 &&
    /once/.test(stepsText) &&
    !stillWaiting &&
    (await invoke('listings:list', undefined)).find((x) => x.id === listing.id).freeItem.status === 'cancelled';
  notes.push(`free item repair asked for: ${freeRepair.replace(/\s+/g, ' ').slice(0, 220)}`);
  notes.push(`free item picture ${pngW}x${pngH}, ${pngBytes.length} bytes`);

  // ---------- Gumroad drops the price at create: it never reaches the owner's yes, and no second product ----------
  const l2 = await invoke('listings:make', { ideaId: idea.id });
  await invoke('test:listings:file', { id: l2.id, path: filePath });
  gum.dropPrice = true;
  const dropped = await fails('listings:push', { id: l2.id, confirm: true }, /differs from the listing/);
  const again = await fails('listings:push', { id: l2.id, confirm: true }, /earlier try/);
  const l2After = (await invoke('listings:list', undefined)).find((x) => x.id === l2.id);
  const l2Item = (await invoke('approvals:state', undefined)).waiting.find((i) => i.id === `publish:${l2.id}`);
  checks.droppedPriceNeverOffered = !!dropped && !!again && l2After.status === 'draft' && l2After.storeId === 'gp2' && !l2Item && gum.products.size === 2 && gum.products.get('gp2').published === false && gum.enableCalls === 1;
  notes.push(`dropped price: ${String(dropped).slice(0, 200)}`);
  const act = (await invoke('activity:list', { limit: 80 })).entries;
  checks.activityLogged = act.some((e) => e.actor === 'creator') && act.some((e) => e.actor === 'publisher' && /unpublished Gumroad draft/.test(e.summary)) && act.some((e) => e.actor === 'publisher' && /is live/.test(e.summary));
  const ov = await invoke('agents:overview', undefined);
  checks.creatorTokensCounted = ov.agents.find((a) => a.name === 'creator')?.tokensToday > 0;
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  console.error(e);
  checks.ranToEnd = false;
  if (errors.length) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
} finally {
  await browser?.close().catch(() => {});
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  model.close();
  gumroad.close();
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
