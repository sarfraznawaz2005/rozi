// TASK-068 dev check: the render engine makes PDF and PNG files from HTML templates, in English and Urdu.
// Run: npx electron-vite build && node scripts/verify-render.mjs
//      node scripts/verify-render.mjs --update   (writes new reference images; look at them before you keep them)
// Reference images: tests/render-ref/{en,ur}.png. Output: scripts/shots/render-*.{png,pdf}.
// Uses a temp data folder and ROZI_TEST_HOOKS=1. No AI. The only network use is a local server that must get no request.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { extractText, getDocumentProxy } from 'unpdf';

const update = process.argv.includes('--update');
const electron = createRequire(import.meta.url)('electron');
const PORT = 9358;
const out = new URL('./shots/', import.meta.url);
const refDir = new URL('../tests/render-ref/', import.meta.url);
mkdirSync(out, { recursive: true });
mkdirSync(refDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];
const errors = [];

// A page that tries to reach this server must never reach it.
let hits = 0;
const server = createServer((_req, res) => {
  hits++;
  res.end('no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const spy = `http://127.0.0.1:${server.address().port}`;

const SAMPLES = {
  en: {
    lang: 'en',
    title: 'Price list',
    size: { kind: 'px', width: 800, height: 600 },
    css: `.card{padding:48px}h1{font-size:40px;font-weight:700;margin:0 0 8px}p{margin:0 0 24px;color:#444}
      table{width:100%;border-collapse:collapse;font-size:22px}td{padding:10px 0;border-bottom:1px solid #ddd}td.p{text-align:end;font-weight:600}
      .band{margin-top:28px;background:#0f766e;color:#fff;padding:14px 20px;border-radius:10px;font-weight:600}`,
    body: `<div class="card"><h1>Karachi Tea House</h1><p>Fresh every day. Prices in rupees.</p>
      <table><tr><td>Chai</td><td class="p">Rs 100</td></tr><tr><td>Samosa (2)</td><td class="p">Rs 80</td></tr><tr><td>Chicken roll</td><td class="p">Rs 250</td></tr></table>
      <div class="band">Open 8 am to 11 pm. Call 0300 1234567.</div></div>`,
  },
  ur: {
    lang: 'ur',
    title: 'قیمتوں کی فہرست',
    size: { kind: 'px', width: 800, height: 600 },
    css: `.card{padding:40px 48px}h1{font-size:40px;font-weight:700;margin:0 0 4px}p{margin:0 0 12px;color:#444;font-size:20px}
      table{width:100%;border-collapse:collapse;font-size:24px}td{padding:2px 0;border-bottom:1px solid #ddd}td.p{text-align:end;font-weight:700}
      .band{margin-top:16px;background:#0f766e;color:#fff;padding:4px 20px;border-radius:10px;font-size:20px}`,
    body: `<div class="card"><h1>کراچی ٹی ہاؤس</h1><p>روزانہ تازہ۔ قیمتیں روپے میں ہیں۔</p>
      <table><tr><td>چائے</td><td class="p">100 روپے</td></tr><tr><td>سموسہ (2)</td><td class="p">80 روپے</td></tr><tr><td>چکن رول</td><td class="p">250 روپے</td></tr></table>
      <div class="band">صبح 8 بجے سے رات 11 بجے تک کھلا ہے۔</div></div>`,
  },
};

const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ROZI_USER_DATA: mkdtempSync(join(tmpdir(), 'rozi-render-')), ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' },
  stdio: 'ignore',
});
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
try {
  let page;
  for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.locator('main h1').first().waitFor();
  const render = (input) => page.evaluate((i) => window.rozi.invoke('test:render', i), input);
  const diff = (a, b) => page.evaluate((x) => window.rozi.invoke('test:render:diff', x), { a, b, tolerance: 24 });
  const near = (d) => d.sameSize && d.diffPixels / (d.width * d.height) < 0.002; // under 0.2% of pixels differ

  // 1. Reference images, English and Urdu.
  for (const id of ['en', 'ur']) {
    const r = await render({ format: 'png', ...SAMPLES[id] });
    writeFileSync(new URL(`render-${id}.png`, out), Buffer.from(r.base64, 'base64'));
    checks[`${id}PngSize`] = r.width === 800 && r.height === 600;
    const refFile = new URL(`${id}.png`, refDir);
    if (update || !existsSync(refFile)) {
      writeFileSync(refFile, Buffer.from(r.base64, 'base64'));
      notes.push(`wrote reference tests/render-ref/${id}.png`);
    }
    const ref = readFileSync(refFile).toString('base64');
    const d = await diff(r.base64, ref);
    notes.push(`${id}: ${d.diffPixels} of ${d.width * d.height} pixels differ from the reference (max delta ${d.maxDelta})`);
    checks[`${id}MatchesReference`] = near(d);
    // The same page again gives the same image (no timing or font-loading race).
    const again = await render({ format: 'png', ...SAMPLES[id] });
    checks[`${id}Stable`] = near(await diff(again.base64, r.base64));
  }

  // 2. Urdu really uses the bundled Nastaliq font: a system font gives a different picture.
  const plainFont = await render({ format: 'png', ...SAMPLES.ur, css: `${SAMPLES.ur.css}\nbody,h1,td,p,.band{font-family:Arial,sans-serif !important}` });
  writeFileSync(new URL('render-ur-arial.png', out), Buffer.from(plainFont.base64, 'base64'));
  const fontDiff = await diff(plainFont.base64, readFileSync(new URL('ur.png', refDir)).toString('base64'));
  checks.urduUsesNastaliq = fontDiff.sameSize && fontDiff.diffPixels / (fontDiff.width * fontDiff.height) > 0.01;

  // 3. Urdu runs right to left: the heading ink starts at the right side.
  const rtl = await render({ format: 'png', lang: 'ur', title: 'rtl', size: { kind: 'px', width: 400, height: 120 }, body: '<div style="padding:10px;font-size:28px">سلام</div>' });
  const ltr = await render({ format: 'png', lang: 'en', title: 'ltr', size: { kind: 'px', width: 400, height: 120 }, body: '<div style="padding:10px;font-size:28px">Salam</div>' });
  const inkSide = (b64) =>
    page.evaluate(async (src) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const c = new OffscreenCanvas(img.width, img.height);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const { data } = g.getImageData(0, 0, img.width, img.height);
      let left = 0, right = 0;
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (data[(y * img.width + x) * 4] < 128) x < img.width / 2 ? left++ : right++;
      return { left, right };
    }, b64);
  const sideUr = await inkSide(rtl.base64);
  const sideEn = await inkSide(ltr.base64);
  notes.push(`ink left/right: ur ${sideUr.left}/${sideUr.right}, en ${sideEn.left}/${sideEn.right}`);
  checks.urduIsRtl = sideUr.right > 0 && sideUr.left === 0 && sideEn.left > 0 && sideEn.right === 0;

  // 4. A4 PDFs, English and Urdu: RGB only, one A4 page, fonts embedded, text readable.
  for (const id of ['en', 'ur']) {
    const r = await render({ format: 'pdf', ...SAMPLES[id], size: { kind: 'a4' } });
    const bytes = Buffer.from(r.base64, 'base64');
    writeFileSync(new URL(`render-${id}.pdf`, out), bytes);
    const raw = bytes.toString('latin1');
    checks[`${id}PdfIsPdf`] = raw.startsWith('%PDF-');
    checks[`${id}PdfRgbOnly`] = !/\/DeviceCMYK|\/Separation|\/DeviceN|\/CalCMYK/.test(raw);
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const p1 = await pdf.getPage(1);
    const [, , w, h] = p1.view;
    checks[`${id}PdfOneA4Page`] = pdf.numPages === 1 && Math.abs(w - 595) < 3 && Math.abs(h - 842) < 3;
    const { text } = await extractText(pdf, { mergePages: true });
    notes.push(`${id} pdf: ${pdf.numPages} page, ${Math.round(w)} x ${Math.round(h)} pt, ${bytes.length} bytes, text "${text.replace(/\s+/g, ' ').slice(0, 70)}"`);
    // Urdu: Chromium's PDF text layer does not map joined Nastaliq letters back in order, so copy and search give
    // broken words. The page looks right (reference image). Here we only check that Urdu text is in the file.
    checks[`${id}PdfText`] = id === 'en' ? /Karachi Tea House/.test(text) && /Rs 250/.test(text) : /[؀-ۿ]/.test(text);
    if (id === 'ur') checks.urPdfEmbedsNastaliq = /NotoNastaliqUrdu/.test(raw);
  }

  // 5. Line height: Urdu below 1.8 is raised to 1.8, so a smaller wanted value gives the same picture.
  const lh = { format: 'png', lang: 'ur', title: 'lh', size: { kind: 'px', width: 400, height: 300 }, body: '<p style="margin:10px;font-size:22px">پہلی سطر<br>دوسری سطر<br>تیسری سطر</p>' };
  const lh18 = await render({ ...lh, lineHeight: 1.8 });
  const lh12 = await render({ ...lh, lineHeight: 1.2 });
  const lh24 = await render({ ...lh, lineHeight: 2.4 });
  checks.urduMinLineHeight = near(await diff(lh12.base64, lh18.base64)) && !near(await diff(lh24.base64, lh18.base64));

  // 6. The page is locked: scripts do not run, and nothing outside loads.
  const locked = await render({
    format: 'png',
    lang: 'en',
    title: 'before',
    size: { kind: 'px', width: 300, height: 200 },
    body: `<script>document.title='script ran'</script><img src="${spy}/img.png"><link rel="stylesheet" href="${spy}/x.css"><iframe src="${spy}/frame"></iframe><div style="background:url(${spy}/bg.png)">x</div>`,
  });
  await sleep(500);
  notes.push(`locked page: title "${locked.title}", blocked by the engine ${locked.blocked.length}, server hits ${hits}`);
  checks.noScripts = locked.title === 'before';
  checks.noNetwork = hits === 0;

  // 7. Scale 2 gives a twice-as-big PNG for print.
  const big = await render({ format: 'png', ...SAMPLES.en, scale: 2 });
  writeFileSync(new URL('render-en@2x.png', out), Buffer.from(big.base64, 'base64'));
  checks.scale2 = big.width === 1600 && big.height === 1200;
  // 8. A canvas bigger than the screen (a 1080 x 1350 post) is not cut.
  const post = await render({ format: 'png', lang: 'en', title: 'post', size: { kind: 'px', width: 1080, height: 1350 }, css: 'body{background:#0f766e}', body: '' });
  const postRef = await render({ format: 'png', lang: 'en', title: 'post', size: { kind: 'px', width: 1080, height: 1350 }, css: 'body{background:#0f766e}', body: '' });
  checks.bigCanvas = post.width === 1080 && post.height === 1350 && near(await diff(post.base64, postRef.base64));
} finally {
  await browser?.close().catch(() => {});
  child.kill();
  server.close();
}

checks.noPageErrors = errors.length === 0;
if (errors.length) notes.push(`errors: ${errors.slice(0, 3).join(' | ')}`);
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
