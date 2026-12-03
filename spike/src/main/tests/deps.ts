// P12: every plan package loads in the packaged main process, and the document tools round-trip.
import { app } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resultsDir, type TestResult } from './harness';

const RUNTIME = [
  'react', 'react-dom/server', 'radix-ui', '@tanstack/react-router', '@tanstack/react-query', 'zustand', 'recharts',
  'ai', 'ai-sdk-ollama', '@ai-sdk/anthropic', '@ai-sdk/openai', '@ai-sdk/google', '@ai-sdk/mcp', 'zod',
  'linkedom', '@mozilla/readability', 'turndown', 'dompurify', 'mammoth', 'docx', 'unpdf',
  'read-excel-file/node', 'write-excel-file/node', 'qrcode-generator', '@openredaction/core', 'tesseract.js',
  'playwright-core', 'croner', '@googleapis/gmail', 'google-auth-library', '@anthropic-ai/claude-agent-sdk',
];

type Check = { ok: boolean; info?: unknown; error?: string };
async function check(fn: () => Promise<unknown>): Promise<Check> {
  try {
    return { ok: true, info: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function depsTest(): Promise<TestResult> {
  const loads: Record<string, Check> = {};
  for (const name of RUNTIME) loads[name] = await check(async () => Object.keys(await import(name)).length);

  const fn: Record<string, Check> = {};

  fn['docx write + mammoth read'] = await check(async () => {
    const { Document, Packer, Paragraph } = await import('docx');
    const mammoth = (await import('mammoth')).default;
    const doc = new Document({ sections: [{ children: [new Paragraph('Rozi CV test روزی')] }] });
    const buf = await Packer.toBuffer(doc);
    const { value } = await mammoth.extractRawText({ buffer: buf });
    if (!value.includes('Rozi CV test') || !value.includes('روزی')) throw new Error(`read back: ${value}`);
    return value.trim();
  });

  fn['write-excel-file + read-excel-file'] = await check(async () => {
    const writeXlsxFile = (await import('write-excel-file/node')).default as unknown as (
      data: unknown[][],
    ) => { toBuffer: () => Promise<Buffer> };
    const readXlsxFile = (await import('read-excel-file/node')).default as unknown as (input: Buffer) => Promise<unknown>;
    const buf = await writeXlsxFile([
      [{ value: 'Item' }, { value: 'Price' }],
      [{ value: 'CV' }, { value: 500, type: Number }],
    ]).toBuffer();
    const out = await readXlsxFile(buf);
    const text = JSON.stringify(out);
    if (!text.includes('500') || !text.includes('CV')) throw new Error(`read back: ${text}`);
    return out;
  });

  fn['unpdf reads the P10 PDF'] = await check(async () => {
    const pdfPath = join(resultsDir(), 'p10.pdf');
    if (!existsSync(pdfPath)) throw new Error('run p10 first');
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(readFileSync(pdfPath)));
    const { text } = await extractText(pdf, { mergePages: true });
    if (!String(text).includes('Rozi sample')) throw new Error(`text: ${String(text).slice(0, 120)}`);
    return String(text).slice(0, 60);
  });

  fn['linkedom + readability + turndown'] = await check(async () => {
    const { parseHTML } = await import('linkedom');
    const { Readability } = await import('@mozilla/readability');
    const TurndownService = (await import('turndown')).default;
    const page = `<html><head><title>Gig</title></head><body><nav>menu</nav><article><h1>Need a CV</h1>
      <p>I need a CV in English and Urdu. Budget Rs 800. Please send samples of your work soon.</p>
      <p>More text so Readability keeps this article body for the test run here.</p></article></body></html>`;
    const { document } = parseHTML(page);
    const art = new Readability(document as unknown as Document).parse();
    const md = new TurndownService().turndown(art?.content ?? '');
    if (!md.includes('Budget Rs 800')) throw new Error(`md: ${md}`);
    return md.slice(0, 60);
  });

  const DIRTY = '<p>hi</p><img src="https://x.test/a.png" onerror="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)">x</a>';

  // Finding: DOMPurify on linkedom returns the input unchanged. It must never be used for safety.
  fn['dompurify on linkedom is NOT safe (expected)'] = await check(async () => {
    const { parseHTML } = await import('linkedom');
    const createDOMPurify = (await import('dompurify')).default;
    const { window } = parseHTML('<html><body></body></html>');
    const purify = createDOMPurify(window as unknown as Window & typeof globalThis);
    const clean = purify.sanitize(DIRTY);
    return { isSupported: purify.isSupported, unchanged: clean === DIRTY };
  });

  // Safe path: DOMPurify inside a sandboxed Chromium page.
  fn['dompurify in a sandboxed Chromium page'] = await check(async () => {
    const { BrowserWindow } = await import('electron');
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const code = readFileSync(join(dirname(req.resolve('dompurify')), 'purify.min.js'), 'utf8');
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    try {
      await win.loadURL('about:blank');
      await win.webContents.executeJavaScript(code);
      const clean = (await win.webContents.executeJavaScript(
        `DOMPurify.sanitize(${JSON.stringify(DIRTY)}, { FORBID_TAGS: ['img'] })`,
      )) as string;
      if (/script|onerror|javascript:|<img/i.test(clean)) throw new Error(`not clean: ${clean}`);
      return clean;
    } finally {
      win.destroy();
    }
  });

  fn['qrcode-generator'] = await check(async () => {
    const qrcode = (await import('qrcode-generator')).default;
    const qr = qrcode(0, 'M');
    qr.addData('https://example.com/rozi');
    qr.make();
    return qr.getModuleCount();
  });

  fn['openredaction on Pakistan sample'] = await check(async () => {
    const { OpenRedaction } = await import('@openredaction/core');
    const r = new OpenRedaction({ enableLearning: false, enableAuditLog: false, enableMetrics: false });
    // Note: example.com is skipped on purpose by openredaction (test domain), so use a real-looking domain.
    const sample = 'Email ali.khan@gmail.com or call 03001234567. CNIC 35202-1234567-1. Card 4111 1111 1111 1111.';
    const res = await r.detect(sample);
    const leaks = ['ali.khan@gmail.com', '03001234567', '35202-1234567-1', '4111 1111 1111 1111'].filter((x) => res.redacted.includes(x));
    // Email, phone, and card must go. CNIC needs Rozi's own rule (plan section 4 tools), so it is only reported.
    const mustGo = leaks.filter((x) => x !== '35202-1234567-1');
    if (mustGo.length) throw new Error(`not removed: ${mustGo.join(', ')} in ${res.redacted}`);
    return { redacted: res.redacted, types: res.detections.map((d) => d.type), stillVisible: leaks };
  });

  fn['lucide-static icon file'] = await check(async () => {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const svg = readFileSync(join(req.resolve('lucide-static/package.json'), '..', 'icons', 'phone.svg'), 'utf8');
    if (!svg.includes('<svg')) throw new Error('not svg');
    return svg.length;
  });

  const allLoads = Object.values(loads).every((c) => c.ok);
  const allFn = Object.values(fn).every((c) => c.ok);
  return { ok: allLoads && allFn, details: { userData: app.getPath('userData'), loads, fn } };
}
