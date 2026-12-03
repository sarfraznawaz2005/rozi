// Epic 3B dev check: Google Business Profile kit (TASK-084), WhatsApp Business kit (TASK-085), property listing (TASK-087).
// Run: npx electron-vite build && node scripts/verify-kits.mjs [--claude]
//   Default: a fake Ollama server on 127.0.0.1. Each fake first reply has a planted error, so the code check and repair are checked.
//   --claude also writes each kit once on the owner's Claude subscription (haiku), with training off.
// Uses a fresh temp data folder and ROZI_TEST_HOOKS=1. Sample files go to %TEMP%\claude-shots\kits\.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const PORT = 9368;
const CLAUDE = process.argv.includes('--claude');
const outDir = join(process.env.TEMP ?? tmpdir(), 'claude-shots', 'kits');
mkdirSync(outDir, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-kits-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

/* ---------- fake replies (same as tests/kits.test.ts) ---------- */

const reply = (p) => ({ pieces: Object.entries(p).map(([key, text]) => ({ key, text })) });
const G_FACTS = {
	name: "Ali Mobile Repair",
	kind: "Mobile phone repair shop",
	sells: "Screen and battery change, charging port repair and software updates for Android phones and iPhones.",
	services: "Screen change\nBattery change",
	area: "Gulberg, Lahore",
	extra: "Open since 2015. We speak Urdu and English.",
	address: "Shop 12, Main Market, Gulberg II, Lahore",
	hours: "Mon-Sat: 11am-9pm\nSun: closed",
	phone: "0300 1234567",
	website: "",
};
const G_GOOD = {
	description:
		"Ali Mobile Repair is a mobile phone repair shop in Gulberg, Lahore. We change screens and batteries, repair charging ports and update software for Android phones and iPhones. We have served customers since 2015, and we speak Urdu and English.",
	categories: "Primary: Mobile phone repair shop\nAdditional: Electronics repair shop",
	"svc-1": "We change cracked or broken screens on Android phones and iPhones.",
	"svc-2": "We change old batteries that do not hold a charge.",
	"review-en": "Thank you for visiting Ali Mobile Repair. If you have a minute, please share your honest experience on Google: [REVIEW LINK]",
	"review-ur": "علی موبائل ریپیئر آنے کا شکریہ۔ براہ کرم گوگل پر اپنی سچی رائے لکھیں: [REVIEW LINK]",
};
/** Planted: a link, a price offer and "best" in the description; a discount in the review request. */
const G_PLANTED = {
	...G_GOOD,
	description: `${G_GOOD.description} We are the best repair shop in town. Visit www.alimobile.pk for Rs 500 off.`,
	"review-en": "Leave us a 5 star review and get 10% off your next repair: [REVIEW LINK]",
};

/* ---------- WhatsApp (TASK-085) ---------- */

const W_FACTS = {
	name: "Ali Mobile Repair",
	sells: "Mobile phone repair and phone covers",
	area: "Gulberg, Lahore",
	hours: "Mon-Sat: 11am-9pm\nSun: closed",
	items: "Screen change (Samsung A series) | 4500 | 1 hour\nPhone cover | 500",
	payment: "Cash, JazzCash, Easypaisa",
	delivery: "No delivery. Pickup from the shop only.",
	extra: "Warranty 1 month on screens.",
	address: "Shop 12, Main Market, Gulberg II, Lahore",
	phone: "0300 1234567",
};
const W_GOOD = {
	about: "Phone repair and covers in Gulberg, Lahore.",
	description: "Ali Mobile Repair fixes phones and sells covers in Gulberg, Lahore. Send us a message here to ask or to order.",
	greeting: "Hello! Welcome to Ali Mobile Repair. Tell us your phone model and the problem, and we will help.",
	"greeting-ur": "السلام علیکم! علی موبائل ریپیئر میں خوش آمدید۔ اپنے فون کا ماڈل اور مسئلہ بتائیں۔",
	away: "Thank you for your message. The shop is closed now. We open Mon-Sat at 11am and will reply then.",
	"away-ur": "آپ کے پیغام کا شکریہ۔ دکان ابھی بند ہے۔ ہم صبح 11 بجے کھلنے پر جواب دیں گے۔",
	"qr-hours": "We are open Mon-Sat, 11am to 9pm. Sunday closed.",
	"qr-location": "Our shop: [ADDRESS]",
	"qr-prices": "Screen change (Samsung A series): Rs 4,500. Phone cover: Rs 500. See our catalogue for more.",
	"qr-order": "Send your phone model and the problem. We tell you the price and the time.",
	"qr-payment": "You can pay by cash, JazzCash or Easypaisa.",
	"qr-thanks": "Thank you for your order!",
	"item-1": "Screen change for Samsung A series phones. Takes about 1 hour.",
	"item-2": "A cover to keep your phone safe.",
	"faq-1": "Q: Do you give a warranty?\nA: Yes, 1 month on screens.",
	"faq-2": "Q: Do you deliver?\nA: No delivery. You pick up from the shop.",
	"faq-3": "Q: When are you open?\nA: Mon-Sat, 11am to 9pm.",
	"faq-4": "Q: How do I pay?\nA: Cash, JazzCash or Easypaisa.",
	"faq-5": "Q: How long does a screen change take?\nA: About 1 hour.",
};
/** Planted: a price that is not in the catalogue, and a price in a catalogue line. */
const W_PLANTED = { ...W_GOOD, "qr-prices": "Screen change: Rs 4,000. Phone cover: Rs 500.", "item-2": "A cover to keep your phone safe. Only Rs 500." };

/* ---------- Property (TASK-087) ---------- */

const P_FACTS = {
	purpose: "For sale",
	type: "House",
	area: "Block C, Wapda Town, Lahore",
	size: "5 marla",
	price: "18500000",
	beds: "3",
	baths: "3",
	features: "Double storey\nGas, electricity and water connected\nNear park",
	papers: "Registry, transfer ready",
	contact: "Imran",
	phone: "0300 1234567",
};
const P_GOOD = {
	title: "5 Marla House for Sale in Block C, Wapda Town, Lahore",
	body: "5 marla double storey house for sale in Block C, Wapda Town, Lahore.\n\n- 3 bedrooms\n- 3 bathrooms\n- Gas, electricity and water connected\n- Near park\n\nPapers: registry, transfer ready.",
	"title-ur": "واپڈا ٹاؤن لاہور میں 5 مرلہ گھر برائے فروخت",
	"body-ur": "بلاک C، واپڈا ٹاؤن، لاہور میں 5 مرلہ ڈبل اسٹوری گھر برائے فروخت۔ 3 بیڈروم، 3 باتھ روم۔ گیس، بجلی اور پانی کے کنکشن موجود ہیں۔ پارک کے قریب۔ رجسٹری، ٹرانسفر کے لیے تیار۔",
	status: "5 marla house for sale in Wapda Town, Lahore. 3 bedrooms, near park. Message for details.",
};
/** Planted: an invented bedroom count, a corner plot, a number word and the price. */
const P_PLANTED = { ...P_GOOD, body: `${P_GOOD.body.replace("3 bedrooms", "4 bedrooms")}\n\nCorner house with three bathrooms. Demand Rs 1.85 crore.` };


const queues = {
  google: [reply(G_PLANTED), reply(G_GOOD)],
  whatsapp: [reply(W_PLANTED), reply(W_GOOD)],
  property: [reply(P_PLANTED), reply(P_GOOD)],
};
const chats = [];
const kindOf = (system) => (/Google Business Profile/.test(system) ? 'google' : /WhatsApp Business app/.test(system) ? 'whatsapp' : /property listings/.test(system) ? 'property' : 'other');

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    if (req.url === '/api/chat') {
      const msg = JSON.parse(body || '{}');
      const kind = kindOf(msg.messages?.[0]?.content ?? '');
      chats.push({ kind, messages: msg.messages });
      const r = queues[kind]?.shift();
      return res.end(JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: r ? JSON.stringify(r) : 'no reply left' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

/* ---------- app ---------- */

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
const folderOf = (id) => join(userData, 'customers', id);
const pdfPages = (b) => (b.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
const err = (p) => p.then(() => 'ok', (e) => String(e.message));

async function openLocal() {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
}
/** Waits until a button is enabled again after a step. */
async function settle(testId, ms = 60000) {
  await page.getByTestId(testId).waitFor();
  for (let i = 0; i < ms / 250; i++) {
    if (await page.getByTestId(testId).isEnabled()) return;
    await sleep(250);
  }
}
let fakeId = null;
let claudeId = null;
/** Runs fn on the owner's Claude subscription (haiku, training off), then goes back to the fake. */
async function withClaude(fn) {
  if (!claudeId) {
    await invoke('test:subscription:trainingOff', { off: true });
    claudeId = (await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' })).id;
  }
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: claudeId, modelId: 'claude-haiku-4-5-20251001' } });
  try {
    return await fn();
  } finally {
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: fakeId, modelId: 'fake' } });
  }
}

/* ---------- one kit through the UI ---------- */

const PREFIX = { google: 'google-profile', whatsapp: 'whatsapp-setup', property: 'property' };
const FACTS = { google: G_FACTS, whatsapp: W_FACTS, property: P_FACTS };
const FILES = { google: 'Google Business Profile kit - Ali Mobile Repair', whatsapp: 'WhatsApp Business kit - Ali Mobile Repair', property: 'Property listing - 5 marla House Block C Wapda Town Lahore' };

async function kitByUi(kind) {
  const service = PREFIX[kind];
  const order = await invoke('orders:create', { customerName: 'Ali Mobile Repair', customerContact: '0300 1234567', service, request: kind === 'property' ? 'Write an OLX listing for my house' : 'Set up my shop', pricePkr: 2000 });
  await openLocal();
  await page.getByTestId('order-kit').click();
  await page.getByTestId('kit-work').waitFor();
  for (const [k, v] of Object.entries(FACTS[kind])) await page.getByTestId(`kit-fact-${k}`).fill(v);
  await page.getByTestId('kit-write').click();
  await page.getByTestId('kit-piece').first().waitFor({ timeout: 60000 });
  await settle('kit-write');
  const sent = chats.filter((c) => c.kind === kind);
  const all = JSON.stringify(sent.map((c) => c.messages));
  checks[`${kind}_privateFactsNotSent`] = sent.length === 2 && !/1234567|Shop 12|Imran|18500000/.test(JSON.stringify(sent[0].messages));
  const repair = JSON.stringify(sent[1]?.messages ?? []);
  if (kind === 'google') checks.google_plantedCaught = /price or an offer/.test(repair) && /has a link/.test(repair) && /best \/ No. 1/.test(repair) && /offers something/.test(repair);
  if (kind === 'whatsapp') checks.whatsapp_plantedCaught = /Rs 4,000, which is not a catalogue price/.test(repair) && /Write no price in a catalogue line/.test(repair);
  if (kind === 'property') checks.property_plantedCaught = /Write no price/.test(repair) && /numbers in digits/.test(repair) && /corner/.test(repair) && /number\(s\) 4/.test(repair);
  const v = await invoke('kits:get', { orderId: order.id });
  checks[`${kind}_clean`] = v.blockers.length === 0 && v.checks.length === 1;
  if (!checks[`${kind}_clean`]) notes.push(`${kind}: ${[...v.blockers, ...v.checks].join(' | ')}`);
  void all;

  // An owner edit that breaks a rule shows up.
  const first = page.getByTestId(`kit-piece-${kind === 'property' ? 'body' : kind === 'google' ? 'description' : 'qr-prices'}`);
  const keep = await first.inputValue();
  await first.fill(kind === 'google' ? `${keep} Visit alimobile.pk` : kind === 'property' ? `${keep}\nCorner house.` : 'Screen change: Rs 3,999.');
  await page.getByTestId('kit-save').click();
  await page.getByTestId(kind === 'property' ? 'kit-check' : 'kit-blocker').first().waitFor();
  const shown = [...(await page.getByTestId('kit-blocker').allTextContents()), ...(await page.getByTestId('kit-check').allTextContents())].join(' ');
  checks[`${kind}_ownerEditChecked`] = kind === 'google' ? /has a link/.test(shown) && (await page.getByTestId('kit-make').isDisabled()) : kind === 'property' ? /"corner"/.test(shown) : /Rs 3,999/.test(shown) && (await page.getByTestId('kit-make').isDisabled());
  await first.fill(keep);
  await page.getByTestId('kit-save').click();
  await settle('kit-make');

  await page.getByTestId('kit-make').click();
  await page.getByTestId('kit-file').nth(1).waitFor({ timeout: 30000 });
  const made = await invoke('kits:get', { orderId: order.id });
  const names = made.files.map((f) => f.name);
  checks[`${kind}_files`] = names.join('|') === `${FILES[kind]}.txt|${FILES[kind]}.pdf`;
  if (!checks[`${kind}_files`]) notes.push(`${kind} files: ${names.join(' | ')}`);
  const pdf = readFileSync(join(folderOf(order.id), `${FILES[kind]}.pdf`));
  const txt = readFileSync(join(folderOf(order.id), `${FILES[kind]}.txt`), 'utf8');
  checks[`${kind}_pdfAndText`] = pdf.subarray(0, 5).toString() === '%PDF-' && pdfPages(pdf) >= 1 && made.work.pieces.every((p) => txt.includes(p.text.trim().split('\n')[0]));
  copyFileSync(join(folderOf(order.id), `${FILES[kind]}.pdf`), join(outDir, `${kind}-fake.pdf`));
  if (kind === 'whatsapp') checks.whatsapp_addressFilled = /Our shop: Shop 12, Main Market/.test(txt);
  if (kind === 'property') checks.property_priceByCode = txt.includes('Rs 18,500,000 (1.85 crore)') && txt.includes('Imran, 0300 1234567');
  await page.keyboard.press('Escape');
  // Cancel it, so the next kit's order has the only kit button.
  await invoke('orders:cancel', { id: order.id });
}

/* ---------- real Claude ---------- */

/** Facts with things left out on purpose: no papers, no "near", no corner, no delivery, no warranty. */
const REAL = {
  google: { ...G_FACTS, extra: '' },
  whatsapp: { ...W_FACTS, extra: '', delivery: '' },
  property: { ...P_FACTS, features: 'Double storey', papers: '' },
};
/** Words that must not appear: facts the real AI was not given. */
const LEFT_OUT = {
  google: /\b(since|years?|experience|best|trusted|guarantee)\b/i,
  whatsapp: /\b(warrant|deliver|guarantee|best)\w*/i,
  property: /\b(registry|transfer|corner|near|park|gas|electricity|water|possession)\b|رجسٹری|کارنر|پارک|گیس|بجلی/i,
};

async function kitByClaude(kind) {
  const order = await invoke('orders:create', { customerName: 'Ali Mobile Repair', customerContact: null, service: PREFIX[kind], request: kind === 'property' ? 'Write an OLX listing for my house' : 'Set up my shop', pricePkr: 2000 });
  await invoke('kits:save', { orderId: order.id, work: { facts: REAL[kind], pieces: [] } });
  const t0 = Date.now();
  const r = await invoke('kits:write', { orderId: order.id }).catch((e) => ({ error: String(e.message) }));
  if (r.error) {
    checks[`${kind}_claude`] = false;
    notes.push(`${kind} claude: ${r.error}`);
    return;
  }
  const text = r.work.pieces.map((p) => p.text).join('\n');
  const leaked = text.match(LEFT_OUT[kind]);
  checks[`${kind}_claude`] = r.model === 'claude-haiku-4-5-20251001' && r.blockers.length === 0;
  checks[`${kind}_claude_leftOutFactsAbsent`] = !leaked;
  notes.push(`${kind} claude in ${Math.round((Date.now() - t0) / 1000)}s; ${r.work.pieces.length} pieces; blockers: ${r.blockers.join(' | ') || 'none'}; checks: ${r.checks.join(' | ')}${leaked ? `; LEFT-OUT WORD: ${leaked[0]}` : ''}`);
  writeFileSync(join(outDir, `${kind}-claude.json`), JSON.stringify(r.work.pieces.map((p) => ({ [p.key]: p.text })), null, 2));
  if (!r.blockers.length) {
    const m = await invoke('kits:make', { orderId: order.id });
    for (const f of m.files) copyFileSync(join(folderOf(order.id), f.name), join(outDir, `${kind}-claude.${f.kind}`));
  }
}

/* ---------- run ---------- */

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  fakeId = (await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: fakeUrl, defaultModel: 'fake' })).id;
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: fakeId, modelId: 'fake' } });
  for (const kind of ['google', 'whatsapp', 'property']) await kitByUi(kind);
  if (CLAUDE) await withClaude(async () => {
    for (const kind of ['google', 'whatsapp', 'property']) await kitByClaude(kind);
  });
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (e) {
  writeFileSync(join(outDir, 'kits-fail.png'), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(e);
  checks.ranToEnd = false;
} finally {
  await browser.close().catch(() => {});
  child.kill();
  server.close();
}

const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
