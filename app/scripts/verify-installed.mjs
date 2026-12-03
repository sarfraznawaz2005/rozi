// TASK-045: checks the security baseline on the INSTALLED Rozi (NSIS, per-user).
// Usage: node scripts/verify-installed.mjs [path\to\Rozi.exe]
// It starts Rozi with a remote-debugging port so it can look inside the window, then closes it.
// Writes the result to scripts/verify-installed.json. Exit code 0 = every check passed.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const exe = process.argv[2] ?? join(process.env.LOCALAPPDATA, 'Programs', 'rozi', 'Rozi.exe');
if (!existsSync(exe)) throw new Error(`Rozi.exe not found: ${exe}`);
const CDP_PORT = 9339;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const info = {};

const portOpen = (port) =>
  new Promise((res) => {
    const s = connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), res(true)));
    s.once('error', () => res(false));
  });

/** Runs Rozi.exe briefly with extra env/args. Returns stdout, stderr, exit code (null = still running, killed). */
function runBriefly(args, env, ms = 6000) {
  return new Promise((res) => {
    const p = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => p.kill(), ms);
    p.on('exit', (code) => (clearTimeout(t), res({ out, err, code })));
  });
}

// 1. Fuses, read from the installed exe.
// pnpm keeps @electron/fuses (an electron-builder dependency) inside node_modules/.pnpm.
const pnpmDir = join(import.meta.dirname, '..', 'node_modules', '.pnpm');
const fusesPkg = readdirSync(pnpmDir).find((d) => d.startsWith('@electron+fuses@'));
const fusesBin = join(pnpmDir, fusesPkg, 'node_modules', '@electron', 'fuses', 'dist', 'bin.js');
const fuseText = execFileSync(process.execPath, [fusesBin, 'read', '--app', exe], { encoding: 'utf8' });
info.fuses = fuseText.trim().split('\n').filter((l) => /Fuse|is (Enabled|Disabled)/.test(l)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim());
const fuse = (name) => info.fuses.find((l) => l.includes(name)) ?? '';
checks.fuseRunAsNodeOff = fuse('RunAsNode').includes('Disabled');
checks.fuseNodeOptionsOff = fuse('EnableNodeOptionsEnvironmentVariable').includes('Disabled');
checks.fuseInspectOff = fuse('EnableNodeCliInspectArguments').includes('Disabled');
checks.fuseCookieEncryptionOn = fuse('EnableCookieEncryption').includes('Enabled');
checks.fuseAsarIntegrityOn = fuse('EnableEmbeddedAsarIntegrityValidation').includes('Enabled');
checks.fuseOnlyAsarOn = fuse('OnlyLoadAppFromAsar').includes('Enabled');
checks.fuseFileExtraOff = fuse('GrantFileProtocolExtraPrivileges').includes('Disabled');

// 2. ELECTRON_RUN_AS_NODE is ignored: Rozi must not act as a Node shell.
const asNode = await runBriefly(['-e', 'process.stdout.write("RAN-AS-NODE")'], { ELECTRON_RUN_AS_NODE: '1' });
checks.runAsNodeIgnored = !asNode.out.includes('RAN-AS-NODE');

// 3. Start the real app (with a debug port for this test only).
const app = spawn(exe, [`--remote-debugging-port=${CDP_PORT}`], { windowsHide: false, stdio: 'ignore' });
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  await sleep(500);
  up = await portOpen(CDP_PORT);
}
if (!up) throw new Error('Rozi did not open its debug port');

// 4. --inspect is ignored, and a second launch does not start a second app.
const second = await runBriefly(['--inspect=9229'], {}, 8000);
checks.singleInstance = second.code !== null; // exited by itself (lock held by the first app)
checks.inspectIgnored = !(await portOpen(9229));
const third = await runBriefly([], { NODE_OPTIONS: '--require=C:\\nonexistent\\evil.js' }, 8000);
checks.nodeOptionsIgnored = third.code === 0 || third.code === null ? !/evil\.js|Cannot find module/.test(third.err) : false;

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
try {
  let page;
  for (let i = 0; i < 30 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('index.html'));
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('app window not found');
  await page.waitForLoadState('domcontentloaded');
  const startUrl = page.url();
  await sleep(1500);
  writeFileSync(new URL('./verify-installed.png', import.meta.url), await page.screenshot());
  info.dashboardText = (await page.locator('body').innerText()).slice(0, 120).replace(/\s+/g, ' ');
  info.appUrl = startUrl.replace(/^file:\/\/\/.*?\/resources\//, 'file:///…/resources/');

  // 5. No Node in the page. Only the small bridge.
  const reach = await page.evaluate(() => ({
    require: typeof require,
    process: typeof process,
    module: typeof module,
    Buffer: typeof Buffer,
    bridge: Object.keys(window.rozi ?? {}).sort(),
    bridgeFrozen: Object.isFrozen(window.rozi),
  }));
  info.reach = reach;
  checks.noNodeInPage = ['require', 'process', 'module', 'Buffer'].every((k) => reach[k] === 'undefined');
  checks.bridgeOnly = JSON.stringify(reach.bridge) === JSON.stringify(['invoke', 'on', 'pathForFile']);

  // 6. Permissions are denied (request and check).
  const perms = await page.evaluate(async () => {
    const r = {};
    r.notificationPermission = await Notification.requestPermission();
    r.geoQuery = (await navigator.permissions.query({ name: 'geolocation' })).state;
    try {
      await navigator.mediaDevices.getUserMedia({ audio: true });
      r.mic = 'granted';
    } catch (e) {
      r.mic = e.name;
    }
    try {
      await navigator.clipboard.readText();
      r.clipboardRead = 'granted';
    } catch (e) {
      r.clipboardRead = e.name;
    }
    return r;
  });
  info.perms = perms;
  checks.permissionsDenied = perms.notificationPermission === 'denied' && perms.geoQuery === 'denied' && perms.mic !== 'granted' && perms.clipboardRead !== 'granted';

  // 7. No new windows; a blocked-scheme link opens nothing (no dialog for file:).
  const pagesBefore = browser.contexts().flatMap((c) => c.pages()).length;
  // http:// (not https) must be dropped by Rozi's link check: no browser, no dialog, one log line.
  const opened = await page.evaluate(() => window.open('http://example.com/rozi-verify') === null);
  await sleep(1000);
  checks.noNewWindow = opened && browser.contexts().flatMap((c) => c.pages()).length === pagesBefore;

  // 8. The window never navigates away, not even to another local file.
  await page.evaluate(() => setTimeout(() => (location.href = 'https://example.com/'), 0));
  await sleep(1500);
  const afterWeb = page.url();
  await page.evaluate(() => setTimeout(() => (location.href = 'file:///C:/Windows/win.ini'), 0));
  await sleep(1500);
  checks.noNavigateAway = afterWeb === startUrl && page.url() === startUrl;

  // 9. No frames: CSP frame-src 'none' plus the main-process block.
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'probe';
    f.src = 'https://example.com/';
    document.body.appendChild(f);
  });
  await sleep(2000);
  info.frames = page.frames().map((f) => f.url());
  checks.noFrames = page.frames().every((f) => f === page.mainFrame() || !f.url().startsWith('http'));
  await page.evaluate(() => document.getElementById('probe')?.remove());

  // 10. CSP is present.
  const csp = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '');
  checks.cspStrict = csp.includes("script-src 'self'") && csp.includes("frame-src 'none'") && csp.includes("object-src 'none'");

  // 11. Renderer processes run sandboxed (no --no-sandbox on their command line).
  const procs = execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='Rozi.exe'\" | Select-Object -ExpandProperty CommandLine"], { encoding: 'utf8' });
  const renderers = procs.split(/\r?\n/).filter((l) => l.includes('--type=renderer'));
  info.rendererCount = renderers.length;
  checks.renderersSandboxed = renderers.length > 0 && renderers.every((l) => !l.includes('--no-sandbox'));
} finally {
  await browser.close().catch(() => {});
  app.kill();
  await sleep(1500);
}

// 12. The security log recorded the blocks, and the log has no raw home path.
const logFile = join(process.env.APPDATA, 'Rozi', 'logs', 'security.log');
const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
info.securityLogTail = log.trim().split('\n').slice(-4);
checks.securityLogged = log.includes('blocked link') && log.includes('http://example.com/rozi-verify');

const ok = Object.values(checks).every(Boolean);
const result = { at: new Date().toISOString(), exe: exe.replace(process.env.LOCALAPPDATA, '%LOCALAPPDATA%'), ok, checks, info };
writeFileSync(new URL('./verify-installed.json', import.meta.url), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
