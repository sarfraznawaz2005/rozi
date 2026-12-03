import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestedTest, runTest, type TestFn } from './tests/harness';
import { sqliteTest } from './tests/sqlite';
import { agentTest } from './tests/agent';
import { approvalResume, approvalStart } from './tests/approval';
import { renderTest } from './tests/render';
import { scheduleSleepTest, scheduleTest } from './tests/schedule';
import { subscriptionTest } from './tests/subscription';
import { depsTest } from './tests/deps';
import { lockedTest } from './tests/locked';
import { registerToastActivation, toastColdArmTest, toastColdCheckTest, toastRunningTest } from './tests/toast';
import { chromeMinimizedTest, chromeSignInTest } from './tests/chrome';

const TESTS: Record<string, TestFn> = {
  p01: sqliteTest,
  p02: agentTest,
  p03a: approvalStart,
  p03b: approvalResume,
  p10: renderTest,
  p06: scheduleTest,
  p06sleep: scheduleSleepTest,
  p09: subscriptionTest,
  p12: depsTest,
  p07: lockedTest,
  p05a: toastRunningTest,
  p05b: toastColdArmTest,
  p05c: toastColdCheckTest,
  p04a: chromeSignInTest,
  p04b: chromeMinimizedTest,
};

const here = fileURLToPath(new URL('.', import.meta.url));
const APP_ID = 'com.rozi.spike';

app.setAppUserModelId(APP_ID);
registerToastActivation(); // fixed CLSID + cold-start toast record (P05)

const testName = requestedTest();
if (testName) {
  // Test mode: no window, no single-instance lock. Run one test, write the result, exit.
  void app.whenReady().then(async () => app.exit(await runTest(testName, TESTS)));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app.whenReady().then(createWindow);
}

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 900,
    height: 640,
    show: false,
    title: 'Rozi Spike',
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  win.once('ready-to-show', () => win?.show());

  // No new windows; outside links open in the default browser only if https.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(here, '../renderer/index.html'));
}

ipcMain.handle('spike:info', () => ({
  app: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  chrome: process.versions.chrome,
  packaged: app.isPackaged,
  exe: process.execPath,
}));

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('web-contents-created', (_e, contents) => {
  contents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
});

app.on('window-all-closed', () => {
  if (!testName) app.quit();
});
