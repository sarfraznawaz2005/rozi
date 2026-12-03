// P05: Windows toast with Approve and Deny buttons, from the NSIS install.
// p05a: app running. Owner clicks a button. Instance event and handleActivation must both fire.
// p05b: shows a toast, arms a marker, and exits. Owner clicks a button later (cold start).
//       Windows starts the app; index.ts records the activation to p05-cold.json.
// p05c: reads p05-cold.json and checks it.
import { app, Notification } from 'electron';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resultsDir, type TestResult } from './harness';

export const TOAST_CLSID = '{6B0C8F2E-3D4A-4E59-9B7C-2A61D5F0C7A1}';
const ACTIONS = [
  { type: 'button' as const, text: 'Approve' },
  { type: 'button' as const, text: 'Deny' },
];

const armFile = () => join(resultsDir(), 'p05-cold-armed');
const coldFile = () => join(resultsDir(), 'p05-cold.json');

/** Call before app ready in every mode. Records a cold-start activation when the p05b marker is armed. */
export function registerToastActivation(): void {
  app.setToastActivatorCLSID(TOAST_CLSID);
  if (!existsSync(armFile())) return;
  const log = (m: string) => appendFileSync(join(resultsDir(), 'p05-cold.log'), `${new Date().toISOString()} ${m}\n`);
  log('start argv=' + JSON.stringify(process.argv));
  // Finding: Electron registers the toast COM receiver only inside Notification.isSupported().
  // A cold start must call it, or the click is lost. Pending clicks are replayed to handleActivation.
  void app.whenReady().then(() => {
    log('ready isSupported=' + Notification.isSupported());
    setTimeout(() => { log('no activation after 30 s'); app.quit(); }, 30_000);
  }).then(() => Notification.handleActivation((d) => {
    log('activation ' + JSON.stringify(d));
    writeFileSync(
      coldFile(),
      JSON.stringify({ at: new Date().toISOString(), argv: process.argv, details: d, clsid: app.toastActivatorCLSID }, null, 2),
    );
    rmSync(armFile(), { force: true });
    setTimeout(() => app.quit(), 1000);
  }));
}

export async function toastRunningTest(): Promise<TestResult> {
  if (!Notification.isSupported()) return { ok: false, details: { error: 'notifications not supported' } };
  const seen: { source: string; index?: number; type?: string }[] = [];
  Notification.handleActivation((d) => seen.push({ source: 'handleActivation', index: d.actionIndex, type: d.type }));
  const n = new Notification({
    title: 'Rozi test P05a',
    body: 'Please click Approve.',
    actions: ACTIONS,
    timeoutType: 'never',
  });
  n.on('action', (_e, index) => seen.push({ source: 'instance', index }));
  n.show();
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline && !(seen.some((s) => s.source === 'instance') && seen.some((s) => s.source === 'handleActivation'))) {
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 1000));
  const instance = seen.find((s) => s.source === 'instance');
  const ok = instance?.index === 0;
  return { ok, details: { clsid: app.toastActivatorCLSID, seen, expected: 'Approve = index 0' } };
}

export async function toastColdArmTest(): Promise<TestResult> {
  rmSync(coldFile(), { force: true });
  writeFileSync(armFile(), new Date().toISOString());
  const n = new Notification({
    title: 'Rozi test P05b',
    body: 'Wait until Rozi closes, then click Deny.',
    actions: ACTIONS,
    timeoutType: 'never',
  });
  n.show();
  await new Promise((r) => setTimeout(r, 3000));
  return { ok: true, details: { armed: true, clsid: app.toastActivatorCLSID, next: 'click Deny, then run p05c' } };
}

export async function toastColdCheckTest(): Promise<TestResult> {
  if (!existsSync(coldFile())) return { ok: false, details: { error: 'no cold-start activation recorded', armed: existsSync(armFile()) } };
  const rec = JSON.parse(readFileSync(coldFile(), 'utf8')) as { details: { actionIndex?: number; type: string } };
  const ok = rec.details.type === 'action' && rec.details.actionIndex === 1;
  return { ok, details: { ...rec, expected: 'Deny = index 1' } };
}
