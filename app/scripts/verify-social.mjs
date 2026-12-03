// TASK-081 dev check: shop social posts with Urdu captions.
// Run: npx electron-vite build && node scripts/verify-social.mjs [--claude]
// Uses a fresh temp data folder and a fake Ollama server: its first reply has a wrong price, so the
// repair round must fix it. --claude also writes one real pack on the owner's Claude subscription (haiku).
// Writes scripts/shots/social-*.png and the sample pack scripts/shots/samples/social-*.png and .txt.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9365;
const out = new URL('./shots/', import.meta.url);
const samples = new URL('./shots/samples/', import.meta.url);
mkdirSync(samples, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'rozi-social-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

const IDEAS = `Eid sale on lawn suits, 20% off | 2,500
New stock of kids' shoes | 1,800
Free home delivery in Gulberg`;

const post = (n, over) => ({
  n,
  icon: 'shirt',
  headline: 'Eid Lawn Sale',
  headlineUr: 'عید لان سیل',
  line: '20% off every lawn suit this Eid',
  lineUr: 'اس عید ہر لان سوٹ پر 20% رعایت',
  captionEn: 'Fresh lawn suits for Eid, now Rs 2,500 with 20% off. Send us a message on WhatsApp to order.',
  captionUr: 'عید کے لیے نئے لان سوٹ، اب 2500 روپے، 20% رعایت کے ساتھ۔ آرڈر کے لیے واٹس ایپ پر میسج کریں۔',
  hashtags: ['#EidSale', '#LawnSuits', '#Lahore'],
  ...over,
});
const GOOD = {
  posts: [
    post(1),
    post(2, { icon: 'baby', headline: 'New Kids Shoes', headlineUr: 'بچوں کے نئے جوتے', line: 'Soft, strong shoes for school and play', lineUr: 'اسکول اور کھیل کے لیے نرم اور مضبوط جوتے', captionEn: "New stock of kids' shoes is here at Rs 1,800. Visit the shop or send us a message.", captionUr: 'بچوں کے جوتوں کا نیا اسٹاک آ گیا ہے، صرف 1800 روپے۔ دکان پر آئیں یا میسج کریں۔', hashtags: ['#KidsShoes', '#Gulberg'] }),
    post(3, { icon: 'truck', headline: 'Free Home Delivery', headlineUr: 'مفت ہوم ڈیلیوری', line: 'Anywhere in Gulberg', lineUr: 'گلبرگ میں ہر جگہ', captionEn: 'We deliver to your door in Gulberg for free. Send us your order on WhatsApp.', captionUr: 'گلبرگ میں آپ کے گھر تک مفت ڈیلیوری۔ واٹس ایپ پر آرڈر بھیجیں۔', hashtags: ['#FreeDelivery', '#Gulberg'] }),
  ],
};
// Planted error: post 1 says Rs 1,999, and post 3 (no price) gets a price.
const PLANTED = structuredClone(GOOD);
PLANTED.posts[0].captionEn = 'Lawn suits for Eid at only Rs 1,999. Send us a message on WhatsApp.';
PLANTED.posts[2].captionUr = 'مفت ڈیلیوری، 500 روپے سے زیادہ کے آرڈر پر۔';

// ---------- fake Ollama server (native /api/chat) ----------
const replies = [PLANTED, GOOD];
const chats = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake', model: 'fake' }] }));
    if (req.url === '/api/chat') {
      chats.push(JSON.parse(body || '{}').messages);
      const r = replies.shift();
      return res.end(JSON.stringify({ model: 'fake', created_at: new Date().toISOString(), message: { role: 'assistant', content: r ? JSON.stringify(r) : 'no reply left' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50 }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

// ---------- app ----------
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
await page.setViewportSize({ width: 1440, height: 950 });
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const folderOf = (id) => join(userData, 'customers', id);
const pngSize = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

async function openDialog(name) {
  await page.reload();
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => (location.hash = '#/local'));
  await page.getByRole('heading', { name: 'Local Services' }).waitFor({ timeout: 10000 });
  const card = page.getByTestId('order-card').filter({ hasText: name });
  await card.getByRole('button', { name: new RegExp(name) }).first().click();
  await card.getByTestId('order-social').click();
  await page.getByTestId('social-work').waitFor();
}

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const provider = await invoke('ai:providers:save', { kind: 'ollama', name: 'Fake Ollama', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: provider.id, modelId: 'fake' } });
  const order = await invoke('orders:create', { customerName: 'Noor Fabrics', customerContact: '0300 1234567', service: 'social-posts', request: 'Eid posts for my clothes shop.', pricePkr: 3000 });
  await openDialog('Noor Fabrics');

  // 1. Shop details and ideas. Make is refused before the words exist.
  await page.getByTestId('social-shop-ur').fill('نور فیبرکس');
  await page.getByTestId('social-phone').fill('0300 1234567');
  await page.getByTestId('social-area').fill('Gulberg, Lahore');
  await page.getByTestId('social-sells').fill("Ladies' lawn suits and kids' clothes and shoes");
  await page.getByTestId('social-ideas').fill(IDEAS);
  await page.getByTestId('social-save').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="social-post"]').length === 3);
  checks.threePostsFromIdeas = true;
  checks.blockedWithoutWords = (await page.getByTestId('social-blocker').count()) === 3;

  // 2. The AI writes. The planted wrong prices go back for repair.
  await page.getByTestId('social-write').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="social-headline"]')?.value === 'Eid Lawn Sale', null, { timeout: 30000 });
  const repair = chats[1]?.at(-1)?.content ?? '';
  checks.repairRoundRan = chats.length === 2 && /Rs 1,999, but its price is Rs 2,500/.test(repair) && /Post 3 Urdu caption has Rs 500, but this post has no price/.test(repair);
  checks.phoneNotSentToAi = !chats.flat().some((m) => /0300/.test(m.content ?? ''));
  checks.noBlockersAfterWrite = (await page.getByTestId('social-blocker').count()) === 0;
  checks.urduCaptionShown = /واٹس ایپ/.test(await page.getByTestId('social-caption-ur').first().inputValue());
  checks.hashtagsClean = (await page.getByTestId('social-tags').first().inputValue()) === '#EidSale #LawnSuits #Lahore';

  // 3. An owner edit with a wrong price blocks Make; fixing it unblocks.
  await page.getByTestId('social-caption-en').nth(1).fill("New kids' shoes, now Rs 1,500.");
  await page.getByTestId('social-save').click();
  await page.getByTestId('social-blocker').first().waitFor({ timeout: 5000 });
  checks.editedPriceBlocked = /Post 2 English caption has Rs 1,500, but its price is Rs 1,800/.test(await page.getByTestId('social-blocker').first().textContent());
  await page.getByTestId('social-caption-en').nth(1).fill("New stock of kids' shoes is here at Rs 1,800. Visit the shop or send us a message.");
  await page.getByTestId('social-save').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="social-blocker"]').length === 0, null, { timeout: 5000 });

  // 4. Preview and Make: three PNGs at 1080 x 1080 and the captions file.
  await page.getByTestId('social-show').first().click();
  await page.getByTestId('social-preview').waitFor({ timeout: 15000 });
  await sleep(300);
  writeFileSync(new URL('social-dialog.png', out), await page.screenshot());
  await page.getByTestId('social-make').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="social-file"]').length === 4, null, { timeout: 30000 });
  const dir = folderOf(order.id);
  const sizes = [1, 2, 3].map((n) => pngSize(readFileSync(join(dir, `Post ${n} - Noor Fabrics.png`))));
  checks.pngsSquare = sizes.every((s) => s.w === 1080 && s.h === 1080);
  const txt = readFileSync(join(dir, 'Captions - Noor Fabrics.txt'), 'utf8');
  checks.captionsFile = txt.includes('#EidSale') && txt.includes('واٹس ایپ') && txt.includes('Post 3: Free home delivery in Gulberg');
  for (const n of [1, 2, 3]) copyFileSync(join(dir, `Post ${n} - Noor Fabrics.png`), new URL(`social-fresh-${n}.png`, samples));
  copyFileSync(join(dir, 'Captions - Noor Fabrics.txt'), new URL('social-captions.txt', samples));

  // 5. Status size and the night look.
  await invoke('social:save', { orderId: order.id, work: { ...(await invoke('social:get', { orderId: order.id })).work, size: 'status', look: 'night' } });
  const tall = await invoke('social:preview', { orderId: order.id, index: 0 });
  writeFileSync(new URL('social-night-status.png', samples), Buffer.from(tall.png, 'base64'));
  checks.statusSize = tall.width === 1080 && tall.height === 1920;
  await invoke('social:save', { orderId: order.id, work: { ...(await invoke('social:get', { orderId: order.id })).work, size: 'portrait', look: 'warm' } });
  const warm = await invoke('social:preview', { orderId: order.id, index: 1 });
  writeFileSync(new URL('social-warm-portrait.png', samples), Buffer.from(warm.png, 'base64'));
  checks.portraitSize = warm.width === 1080 && warm.height === 1350;
  checks.openRefusesOtherFiles = /did not make/.test(await invoke('social:open', { orderId: order.id, name: '..\\..\\data\\rozi.db' }).then(() => 'opened', (e) => String(e.message)));

  // 6. Optional: one real pack on the owner's Claude subscription (haiku). Customer text needs training off.
  if (process.argv.includes('--claude')) {
    await invoke('test:subscription:trainingOff', { off: true });
    const claude = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: claude.id, modelId: 'claude-haiku-4-5-20251001' } });
    const real = await invoke('orders:create', { customerName: 'Karachi Sweets', customerContact: null, service: 'social-posts', request: 'Posts for our mithai shop.', pricePkr: 2500 });
    const w = (await invoke('social:get', { orderId: real.id })).work;
    const ideas = [
      { topic: 'Fresh gulab jamun every morning', price: 900 },
      { topic: 'Wedding mithai boxes, 10% off on orders of 10 boxes', price: 1500 },
      { topic: 'Open till midnight in Ramzan', price: null },
    ];
    await invoke('social:save', { orderId: real.id, work: { ...w, shopName: 'Karachi Sweets', shopNameUr: 'کراچی سویٹس', area: 'Saddar, Karachi', phone: '0321 0000000', sells: 'Mithai, nimko and bakery items', look: 'warm', posts: ideas.map((t) => ({ ...t })) } });
    const t0 = Date.now();
    const v = await invoke('social:write', { orderId: real.id }).catch((e) => ({ error: String(e.message) }));
    if (v.error) {
      checks.claude_written = false;
      notes.push(`claude: ${v.error}`);
    } else {
      checks.claude_written = v.model === 'claude-haiku-4-5-20251001' && v.work.posts.every((p) => p.headline && p.captionEn && /[؀-ۿ]/.test(p.captionUr));
      checks.claude_noBlockers = v.blockers.length === 0;
      notes.push(`claude in ${Math.round((Date.now() - t0) / 1000)}s; blockers ${JSON.stringify(v.blockers)}`);
      writeFileSync(new URL('social-claude.json', out), JSON.stringify(v.work.posts, null, 2));
      const made = await invoke('social:make', { orderId: real.id });
      for (const [i, f] of made.files.filter((f) => f.kind === 'png').entries()) copyFileSync(join(folderOf(real.id), f.name), new URL(`social-claude-${i + 1}.png`, samples));
      copyFileSync(join(folderOf(real.id), 'Captions - Karachi Sweets.txt'), new URL('social-claude-captions.txt', samples));
    }
  }
  checks.noPageErrors = errors.length === 0;
  if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
} catch (err) {
  writeFileSync(new URL('social-fail.png', out), await page.screenshot().catch(() => Buffer.alloc(0)));
  console.error(err);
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
