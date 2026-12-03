import { app, dialog } from 'electron';
import { handleAppScheme, registerAppScheme } from './app/app-protocol';
import { bootData } from './app/boot';
import { writeLog } from './app/logger';
import { initTheme } from './app/theme';
import { applyLoginItem, createTray, markQuitting, startedHidden } from './app/tray';
import { showWindow } from './app/window';
import { closeDatabase } from './db/connection';
import { aiStore } from './ai';
import { warmKeystore } from './security/safe-storage';
import { registerAiIpc } from './ipc/ai';
import { registerAppIpc } from './ipc/app';
import { registerAgentsIpc } from './ipc/agents';
import { registerDashboardIpc } from './ipc/dashboard';
import { registerOrdersIpc } from './ipc/orders';
import { registerSalesKitIpc } from './ipc/sales-kit';
import { registerCvIpc } from './ipc/cv';
import { registerTranslationIpc } from './ipc/translation';
import { registerSheetIpc } from './ipc/sheets';
import { registerMenuIpc } from './ipc/menus';
import { registerReceiptIpc } from './ipc/receipts';
import { registerServicesIpc } from './ipc/services';
import { registerGatesIpc } from './ipc/gates';
import { registerWaysIpc, seedWays, startWayRechecks } from './ways';
import { registerCredentialsIpc, startCredentials } from './broker';
import { registerBrowserIpc } from './browser';
import { registerWebIpc } from './web';
import { registerEvidenceIpc } from './evidence';
import { registerIdeasIpc } from './ideas';
import { registerListingsIpc } from './listings';
import { registerBuildsIpc } from './builds';
import { registerEarningsIpc } from './earnings';
import { registerProjectsIpc } from './projects';
import { registerSellIpc } from './sell';
import { registerMailIpc, startMailReader, stopMailReader } from './mail/inbox';

/** Epic 5B: rule recheck alerts open the Earning Ways page at the way. */
const wayAlert = (title: string, body: string, focus: string) => void notifications().notify('humanAction', title, body, { route: '/ways', focus });
import { registerWebsiteIpc } from './ipc/website';
import { registerScheduleIpc, startScheduler, stopScheduler } from './schedule';
import { notifications, registerApprovalsIpc, startApprovals, tellCutOffRuns } from './approvals';
import { registerActivityIpc } from './activity';
import { registerSocialIpc } from './ipc/social';
import { registerFlyerIpc } from './ipc/flyers';
import { registerSubtitleIpc } from './ipc/subtitles';
import { registerStatementIpc } from './ipc/statements';
import { registerKitIpc } from './ipc/kits';
import { registerWorksheetIpc } from './ipc/worksheets';
import { registerSettingsIpc } from './ipc/settings';
import { registerSetupIpc } from './ipc/setup';
import { registerTestHooks } from './ipc/test-hooks';
import { recoverWorkItems } from './work';
import { agentHost, shutdownAgents, stopAllAgents } from './agents';
import { startAiDevtools } from '@ai-devtools';

export const APP_ID = app.isPackaged ? 'com.rozi.app' : 'com.rozi.app.dev';

// Development builds only: tests can use their own data folder, never the owner's.
if (!app.isPackaged && process.env['ROZI_USER_DATA']) app.setPath('userData', process.env['ROZI_USER_DATA']);

// The window loads from rozi://app/ (see app-protocol.ts). Must be registered before ready.
registerAppScheme();

// One instance only: a second launch focuses the existing window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Windows shows notifications under this id (matches the installer shortcut).
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
  // A second launch (Start menu, shortcut) opens the window of the running app.
  app.on('second-instance', () => showWindow());

  // Deny every permission request (camera, mic, web notifications, ...). Nothing in the UI needs them.
  app.on('web-contents-created', (_e, contents) => {
    contents.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
    contents.session.setPermissionCheckHandler(() => false);
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });

  void app.whenReady().then(async () => {
    await startAiDevtools().catch((err) => console.error('[rozi] AI SDK DevTools did not start:', err));
    let boot;
    try {
      boot = await bootData();
    } catch (err) {
      writeLog('app', 'error', 'startup failed', err);
      dialog.showErrorBox('Rozi could not start', (err as Error)?.message ?? String(err));
      app.exit(1);
      return;
    }
    handleAppScheme();
    initTheme();
    registerAppIpc();
    registerSetupIpc();
    registerSettingsIpc();
    registerAiIpc();
    registerDashboardIpc();
    registerAgentsIpc();
    registerOrdersIpc();
    registerSalesKitIpc();
    registerCvIpc();
    registerTranslationIpc();
    registerSheetIpc();
    registerMenuIpc();
    registerReceiptIpc();
    registerServicesIpc();
    registerGatesIpc();
    registerWaysIpc(wayAlert);
    registerCredentialsIpc();
    registerBrowserIpc();
    registerWebIpc();
    registerEvidenceIpc();
    registerIdeasIpc();
    registerListingsIpc();
    registerBuildsIpc();
    registerEarningsIpc();
    registerProjectsIpc();
    registerSellIpc();
    registerMailIpc();
    registerWebsiteIpc();
    registerScheduleIpc();
    registerApprovalsIpc();
    registerActivityIpc();
    registerSocialIpc();
    registerFlyerIpc();
    registerSubtitleIpc();
    registerStatementIpc();
    registerKitIpc();
    registerWorksheetIpc();
    registerTestHooks();
    // Epic 5A: the earning ways from PLAN section 3. Missing seed ways are added; the owner's changes are kept.
    seedWays();
    // Runs that were going when Rozi last closed can go on from their last checkpoint.
    const interrupted = agentHost().recover();
    recoverWorkItems();
    if (interrupted) writeLog('agents', 'info', `${interrupted} run(s) were interrupted when Rozi last closed`);
    applyLoginItem();
    createTray(showWindow, () => void stopAllAgents('tray'));
    // Epic 4A: schedules are checked in main, so they work with the window hidden in the tray.
    // Epic 4B: one list of what waits for the owner, desktop notifications, and the tray badge. Started before the
    // scheduler, so a slot that asks at the launch check (a missed slot after login) gets its notification.
    startApprovals();
    // TASK-113: each enabled way's rules are rechecked monthly; a due recheck asks the owner once.
    startWayRechecks(wayAlert);
    void startCredentials();
    // TASK-101: runs cut off by a power cut, a crash or a forced close ask before they go on. Told once now.
    tellCutOffRuns(interrupted);
    startScheduler();
    startMailReader();
    // Login start passes --hidden: Rozi stays in the tray with no window. A restored database is always shown.
    if (!startedHidden() || boot.recovered) showWindow();
    if (boot.recovered) {
      const message = boot.recovered;
      void dialog.showMessageBox({ type: 'warning', title: 'Database restored', message });
    }
    // TASK-188: make the sealing key now, so it is on disk before the owner saves an API key.
    void warmKeystore().catch((err) => writeLog('ai', 'warn', 'keystore warm-up failed', err));
    // TASK-188: a key saved right before a hard kill may not open. Tell the owner once, at start.
    void aiStore
      .checkKeys()
      .then((lost) => {
        if (!lost.length) return;
        writeLog('ai', 'warn', `no usable API key for: ${lost.join(', ')}`);
        void dialog.showMessageBox({ type: 'warning', title: 'Enter your API key again', message: `Rozi has no usable API key for ${lost.join(', ')}.`, detail: 'This happens when Rozi is closed by force right after a key is saved, or after Rozi restored its data from a backup (backups hold no keys). Open Settings, AI providers, and enter the key again.' });
      })
      .catch((err) => writeLog('ai', 'error', 'key check failed', err));
    app.on('activate', () => showWindow());
  });

  app.on('will-quit', () => {
    // Workers end with the app. Their runs stay "running" and are marked interrupted at the next start.
    shutdownAgents();
    stopScheduler();
    stopMailReader();
    closeDatabase();
  });

  app.on('before-quit', markQuitting);

  // Rozi keeps running in the tray when no window is open. Quit only from the tray menu.
  app.on('window-all-closed', () => {});
}
