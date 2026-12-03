// P10: English and Urdu render correctly with printToPDF and capturePage.
import { app, BrowserWindow, nativeImage } from 'electron';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resultsDir, type TestResult } from './harness';

const requireFromHere = createRequire(import.meta.url);

const URDU = 'روزی: آپ کی روزانہ روزی کا ساتھی۔ سی وی کی قیمت ۵۰۰ روپے ہے۔ رابطہ کریں اور آج ہی آرڈر دیں۔';
// English runs inside Urdu go in their own LTR span with an English font, so they do not collide.
const L = (t: string): string => `<span class="lat" dir="ltr">${t}</span>`;
const MIXED = `${L('Rozi CV')} پیکج: ${L('2')} صفحات، ${L('PDF')} فائل، قیمت ${L('Rs 500')}`;

function html(fontUrl: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<style>
@font-face { font-family: "Noto Nastaliq Urdu"; src: url("${fontUrl}") format("woff2"); font-weight: 400; }
body { margin: 32px; width: 736px; font-family: "Segoe UI", sans-serif; color: #111; background: #fff; }
h1 { font-size: 26px; margin: 0 0 12px; }
p.en { font-size: 16px; line-height: 1.5; }
.ur { font-family: "Noto Nastaliq Urdu", "Segoe UI", sans-serif; font-size: 22px; line-height: 1.8; direction: rtl; text-align: right; }
.lat { font-family: "Segoe UI", sans-serif; font-size: 0.8em; unicode-bidi: isolate; display: inline-block; margin-inline: 0.5em; }
#probe-a, #probe-b { font-size: 40px; position: absolute; top: -1000px; white-space: nowrap; }
#probe-a { font-family: "Noto Nastaliq Urdu", serif; }
#probe-b { font-family: serif; }
</style></head><body>
<h1>Rozi sample: English and Urdu</h1>
<p class="en">This page checks that English and Urdu text render together in PDF and PNG output.</p>
<p class="ur" id="ur" dir="rtl" lang="ur">${URDU}</p>
<p class="ur" id="mixed" dir="rtl" lang="ur">${MIXED}</p>
<span id="probe-a">${URDU.slice(0, 20)}</span><span id="probe-b">${URDU.slice(0, 20)}</span>
</body></html>`;
}

/** Share of pixels that differ by more than a small amount per channel. */
function diffRatio(a: Electron.NativeImage, b: Electron.NativeImage): number {
  const sa = a.getSize();
  const sb = b.getSize();
  if (sa.width !== sb.width || sa.height !== sb.height) return 1;
  const pa = a.toBitmap();
  const pb = b.toBitmap();
  let bad = 0;
  for (let i = 0; i < pa.length; i += 4) {
    if (Math.abs(pa[i]! - pb[i]!) > 24 || Math.abs(pa[i + 1]! - pb[i + 1]!) > 24 || Math.abs(pa[i + 2]! - pb[i + 2]!) > 24) bad++;
  }
  return bad / (pa.length / 4);
}

export async function renderTest(): Promise<TestResult> {
  const work = join(app.getPath('userData'), 'p10');
  mkdirSync(work, { recursive: true });
  const fontSrc = join(dirname(requireFromHere.resolve('@fontsource/noto-nastaliq-urdu/package.json')), 'files', 'noto-nastaliq-urdu-arabic-400-normal.woff2');
  const fontDst = join(work, 'nastaliq.woff2');
  copyFileSync(fontSrc, fontDst);
  const page = join(work, 'sample.html');
  writeFileSync(page, html(pathToFileURL(fontDst).href), 'utf8');

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: false },
  });
  try {
    await win.loadFile(page);
    const probe = (await win.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      await document.fonts.load('22px "Noto Nastaliq Urdu"', 'اردو');
      const a = document.getElementById('probe-a').getBoundingClientRect();
      const b = document.getElementById('probe-b').getBoundingClientRect();
      const ur = document.getElementById('ur');
      const lineHeight = parseFloat(getComputedStyle(ur).lineHeight);
      const fontSize = parseFloat(getComputedStyle(ur).fontSize);
      const loaded = [...document.fonts].filter(f => f.family.includes('Nastaliq')).map(f => f.status);
      document.getElementById('probe-a').remove(); document.getElementById('probe-b').remove();
      return {
        fontCheck: document.fonts.check('22px "Noto Nastaliq Urdu"', 'اردو'),
        loaded,
        nastaliqWidth: a.width, nastaliqHeight: a.height, fallbackWidth: b.width, fallbackHeight: b.height,
        lineHeightRatio: lineHeight / fontSize,
        urDir: getComputedStyle(ur).direction,
        contentHeight: document.documentElement.scrollHeight,
      };
    })()`)) as Record<string, unknown> & { contentHeight: number; nastaliqHeight: number; fallbackHeight: number; nastaliqWidth: number; fallbackWidth: number; lineHeightRatio: number; fontCheck: boolean; loaded: string[]; urDir: string };

    win.setContentSize(800, Math.ceil(probe.contentHeight));
    await new Promise((r) => setTimeout(r, 300));
    const img = await win.webContents.capturePage();
    const pngPath = join(resultsDir(), 'p10.png');
    writeFileSync(pngPath, img.toPNG());

    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
    const pdfPath = join(resultsDir(), 'p10.pdf');
    writeFileSync(pdfPath, pdf);
    const pdfText = pdf.toString('latin1');
    const fontNames = [...new Set(pdfText.match(/\/BaseFont\s*\/[A-Z]{6}\+[A-Za-z0-9-]+/g) ?? [])];
    const nastaliqInPdf = fontNames.some((n) => /Nastaliq/i.test(n));

    // Reference image guard. --rozi-ref=<png>: compare; if the file is missing, create it.
    const refArg = process.argv.find((a) => a.startsWith('--rozi-ref='))?.slice('--rozi-ref='.length);
    let reference: Record<string, unknown> = { mode: 'none' };
    if (refArg) {
      if (existsSync(refArg)) {
        const ratio = diffRatio(img, nativeImage.createFromBuffer(readFileSync(refArg)));
        reference = { mode: 'compared', file: refArg, diffRatio: ratio, pass: ratio < 0.01 };
      } else {
        writeFileSync(refArg, img.toPNG());
        reference = { mode: 'created', file: refArg };
      }
    }

    const shaped = Math.abs(probe.nastaliqWidth - probe.fallbackWidth) > 5 || Math.abs(probe.nastaliqHeight - probe.fallbackHeight) > 5;
    const ok =
      probe.fontCheck &&
      probe.loaded.includes('loaded') &&
      shaped &&
      probe.lineHeightRatio >= 1.79 &&
      probe.urDir === 'rtl' &&
      nastaliqInPdf &&
      (reference['mode'] !== 'compared' || reference['pass'] === true);
    return { ok, details: { probe, shaped, pngPath, pdfPath, pdfBytes: pdf.length, fontNames, nastaliqInPdf, reference } };
  } finally {
    win.destroy();
  }
}
