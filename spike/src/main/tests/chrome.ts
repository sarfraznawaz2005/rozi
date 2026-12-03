// P04: installed Chrome with a saved Rozi profile. No stealth flags.
// p04a: opens Hacker News sign-in in a Rozi profile. The owner signs in. Waits for the session cookie.
// p04b: restarts Chrome on the same profile, checks the session, minimizes the window,
//       then takes an aria snapshot and a screenshot (each with a timeout). Also tries Edge.
import { app } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resultsDir, type TestResult } from './harness';

// Owner picked Hacker News (2026-11-05). Signed in = a 'user' session cookie and a logout link on the page.
// Only presence is checked. The cookie value is never read into results.
const SITE = { name: 'hackernews', origin: 'https://news.ycombinator.com', login: 'https://news.ycombinator.com/login', check: 'https://news.ycombinator.com/news', cookie: 'user' };

function profileDir(browser: string): string {
  const dir = join(app.getPath('userData'), 'browser-profiles', `${browser}-${SITE.name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

async function signedIn(ctx: import('playwright-core').BrowserContext): Promise<boolean> {
  const cookies = await ctx.cookies(SITE.origin);
  return cookies.some((c) => c.name === SITE.cookie && c.value.length > 0);
}

export async function chromeSignInTest(): Promise<TestResult> {
  const { chromium } = await import('playwright-core');
  const ctx = await chromium.launchPersistentContext(profileDir('chrome'), { channel: 'chrome', headless: false, viewport: null });
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    if (!(await signedIn(ctx))) await page.goto(SITE.login);
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline && !(await signedIn(ctx))) await new Promise((r) => setTimeout(r, 2000));
    const ok = await signedIn(ctx);
    return { ok, details: { profile: profileDir('chrome'), signedIn: ok, browser: ctx.browser()?.version() ?? 'persistent' } };
  } finally {
    await ctx.close();
  }
}

type Step = { ok: boolean; ms: number; info?: unknown; error?: string };
async function step(fn: () => Promise<unknown>): Promise<Step> {
  const t = Date.now();
  try {
    const info = await fn();
    return { ok: true, ms: Date.now() - t, info };
  } catch (e) {
    return { ok: false, ms: Date.now() - t, error: e instanceof Error ? e.message : String(e) };
  }
}

async function minimizedRun(channel: 'chrome' | 'msedge', url: string, checkLogin: boolean): Promise<Record<string, Step | boolean>> {
  const { chromium } = await import('playwright-core');
  const ctx = await chromium.launchPersistentContext(profileDir(channel), { channel, headless: false, viewport: null });
  const out: Record<string, Step | boolean> = {};
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    if (checkLogin) out['cookieAfterRestart'] = await signedIn(ctx);
    out['goto'] = await step(async () => {
      await withTimeout(page.goto(url, { waitUntil: 'domcontentloaded' }), 30_000, 'goto');
      return page.url();
    });
    if (checkLogin) out['pageSignedIn'] = (await page.locator('a#logout').count()) > 0;

    out['minimize'] = await step(async () => {
      const cdp = await ctx.newCDPSession(page);
      const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await new Promise((r) => setTimeout(r, 1500));
      const { bounds } = (await cdp.send('Browser.getWindowBounds', { windowId })) as { bounds: { windowState: string } };
      if (bounds.windowState !== 'minimized') throw new Error(`state ${bounds.windowState}`);
      return bounds.windowState;
    });
    out['reloadWhileMinimized'] = await step(async () => {
      await withTimeout(page.reload({ waitUntil: 'domcontentloaded' }), 30_000, 'reload');
      return page.url();
    });
    out['ariaSnapshot'] = await step(async () => {
      const snap = await withTimeout(page.locator('body').ariaSnapshot({ timeout: 15_000 }), 20_000, 'ariaSnapshot');
      return { length: snap.length, head: snap.slice(0, 120) };
    });
    out['screenshot'] = await step(async () => {
      const buf = await withTimeout(page.screenshot({ timeout: 15_000 }), 20_000, 'screenshot');
      const file = join(resultsDir(), `p04-${channel}-minimized.png`);
      writeFileSync(file, buf);
      if (buf.length < 5_000) throw new Error(`screenshot too small: ${buf.length} bytes`);
      return { bytes: buf.length, file };
    });
  } finally {
    await ctx.close();
  }
  return out;
}

export async function chromeMinimizedTest(): Promise<TestResult> {
  const chrome = await minimizedRun('chrome', SITE.check, true);
  // Edge backup: no sign-in, a public page only.
  const edge = await step(() => minimizedRun('msedge', SITE.check, false));
  const pass = (k: string) => {
    const v = chrome[k];
    return typeof v === 'boolean' ? v : !!v?.ok;
  };
  const ok = ['cookieAfterRestart', 'pageSignedIn', 'minimize', 'ariaSnapshot', 'screenshot'].every(pass);
  return { ok, details: { chrome, edge } };
}
