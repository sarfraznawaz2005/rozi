// P07: generated HTML opens only in a locked page (PLAN section 8).
// Locked = sandbox on, no Node, no preload, JavaScript off, every network request blocked,
// a fresh in-memory session (no app cookies or storage), no new windows, no navigation away.
import { BrowserWindow, session } from 'electron';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { resultsDir, type TestResult } from './harness';

type Locked = { win: BrowserWindow; blocked: string[]; navBlocked: string[] };

/** Opens HTML in a locked page. Only `data:` URLs pass; everything else is cancelled. */
export async function openLockedPage(html: string, opts: { javascript?: boolean } = {}): Promise<Locked> {
  // No "persist:" prefix, so the session lives in memory only and shares nothing with the app.
  const ses = session.fromPartition(`rozi-locked-${randomUUID()}`, { cache: false });
  const blocked: string[] = [];
  const navBlocked: string[] = [];
  ses.webRequest.onBeforeRequest((details, cb) => {
    if (details.url.startsWith('data:')) return cb({});
    blocked.push(`${details.resourceType} ${details.url}`);
    cb({ cancel: true });
  });
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setSpellCheckerEnabled(false);
  ses.on('will-download', (e) => e.preventDefault());

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      javascript: opts.javascript ?? false,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  let first = true;
  wc.on('will-navigate', (e, url) => {
    navBlocked.push(url);
    e.preventDefault();
  });
  wc.on('will-frame-navigate', (e) => {
    if (e.isMainFrame && first) return;
    if (!e.url.startsWith('data:')) {
      navBlocked.push(e.url);
      e.preventDefault();
    }
  });
  wc.on('will-redirect', (e, url) => {
    navBlocked.push(url);
    e.preventDefault();
  });
  await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`);
  first = false;
  return { win, blocked, navBlocked };
}

/** A local server that counts every TCP connection and HTTP request. A leak shows up here. */
async function startTrap(): Promise<{ server: Server; port: number; hits: string[]; connections: () => number }> {
  const hits: string[] = [];
  let conns = 0;
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.end('leak');
  });
  server.on('connection', () => conns++);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port, hits, connections: () => conns };
}

function page(trap: string, localImg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>LOCKED-ORIGINAL</title>
<meta http-equiv="refresh" content="1;url=${trap}/meta-refresh">
<link rel="stylesheet" href="${trap}/style.css">
<link rel="preconnect" href="${trap}">
<link rel="prefetch" href="${trap}/prefetch">
<link rel="icon" href="${trap}/favicon.ico">
<style>
@font-face { font-family: Leak; src: url(${trap}/font.woff2); }
body { margin: 0; font-family: Leak, sans-serif; }
#box { width: 300px; height: 150px; background: rgb(255, 0, 170); }
#bg { width: 50px; height: 50px; background-image: url(${trap}/bg.png); }
</style>
<script>document.title = 'JS-RAN'; fetch('${trap}/fetch'); try { require('fs'); document.title = 'NODE'; } catch {}</script>
</head><body>
<div id="box"></div>
<p>Rozi locked page test</p>
<div id="bg"></div>
<img src="${trap}/img.png" alt="">
<img src="https://example.com/logo.png" alt="">
<img id="local" src="${localImg}" alt="">
<iframe src="${trap}/iframe"></iframe>
<iframe src="file:///C:/Windows/win.ini"></iframe>
<object data="${trap}/object"></object>
<video src="${trap}/video.mp4" autoplay></video>
<audio src="${trap}/audio.mp3" autoplay></audio>
<form action="${trap}/form" method="post"><button>x</button></form>
<a href="${trap}/link" ping="${trap}/ping">link</a>
</body></html>`;
}

function centerPixel(img: Electron.NativeImage, x: number, y: number): [number, number, number] {
  const { width } = img.getSize();
  const bmp = img.toBitmap(); // BGRA
  const i = (y * width + x) * 4;
  return [bmp[i + 2]!, bmp[i + 1]!, bmp[i]!];
}

export async function lockedTest(): Promise<TestResult> {
  const trap = await startTrap();
  const trapUrl = `http://127.0.0.1:${trap.port}`;
  // A real image on disk. If the page can load local files, its width is 1, not 0.
  const localPath = join(tmpdir(), `rozi-p07-${randomUUID()}.png`);
  writeFileSync(localPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'));
  const localUrl = pathToFileURL(localPath).href;
  const html = page(trapUrl, localUrl);

  // Control: a cookie in the app's own session must not be visible in the locked page.
  await session.defaultSession.cookies.set({ url: 'https://rozi.test', name: 'app_secret', value: 'x' });

  const locked = await openLockedPage(html);
  await new Promise((r) => setTimeout(r, 3000)); // let meta refresh, media, and prefetch try
  const wc = locked.win.webContents;
  const title = wc.getTitle();
  const img = await wc.capturePage();
  writeFileSync(join(resultsDir(), 'p07.png'), img.toPNG());
  const scale = img.getSize().width / 800;
  const px = centerPixel(img, Math.round(20 * scale), Math.round(20 * scale));
  const lockedCookies = await wc.session.cookies.get({});
  const url = wc.getURL();
  locked.win.destroy();

  // Control run: same page with JavaScript ON (still network-blocked). Proves the title check can see JS.
  const control = await openLockedPage(html, { javascript: true });
  await new Promise((r) => setTimeout(r, 1000));
  const controlTitle = control.win.webContents.getTitle();
  // With JS on, ask the page what it can reach. All must be undefined or blocked.
  const reach = (await control.win.webContents.executeJavaScript(`({ require: typeof require, process: typeof process, module: typeof module, electron: typeof window.electron, spike: typeof window.spike, cookie: (() => { try { return 'readable:' + document.cookie; } catch (e) { return 'blocked:' + e.name; } })(), storage: (() => { try { localStorage.setItem('k', 'v'); return 'readable'; } catch (e) { return 'blocked:' + e.name; } })(), origin: location.origin, localImg: (() => { const i = document.getElementById('local'); return i.complete + ':' + i.naturalWidth; })() })`)) as Record<string, string>;
  control.win.destroy();

  await new Promise((r) => setTimeout(r, 500));
  trap.server.close();
  await session.defaultSession.cookies.remove('https://rozi.test', 'app_secret');

  const rendered = px[0] > 240 && px[1] < 20 && px[2] > 150 && px[2] < 190;
  const jsOff = title === 'LOCKED-ORIGINAL';
  const controlSawJs = controlTitle === 'JS-RAN';
  const noNetwork = trap.hits.length === 0 && trap.connections() === 0;
  // Chromium blocks file:// from an opaque page before webRequest sees it, so check the image itself.
  const blockedFile = reach['localImg'] === 'true:0' && trap.hits.length === 0;
  const blockedWeb = locked.blocked.some((b) => b.includes('https://example.com'));
  const noNode = ['require', 'process', 'module', 'electron', 'spike'].every((k) => reach[k] === 'undefined') && controlTitle !== 'NODE';
  const noAppData = lockedCookies.length === 0 && url.startsWith('data:') && String(reach['cookie']).startsWith('blocked') && String(reach['storage']).startsWith('blocked') && reach['origin'] === 'null';

  const ok = rendered && jsOff && controlSawJs && noNetwork && blockedFile && blockedWeb && noNode && noAppData;
  return {
    ok,
    details: {
      checks: { rendered, jsOff, controlSawJs, noNetwork, blockedFile, blockedWeb, noNode, noAppData },
      pixel: px,
      title,
      controlTitle,
      trapHits: trap.hits,
      trapConnections: trap.connections(),
      blocked: locked.blocked,
      controlBlocked: control.blocked,
      navBlocked: locked.navBlocked,
      reach,
      lockedCookies: lockedCookies.length,
    },
  };
}
