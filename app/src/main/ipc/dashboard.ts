import { BrowserWindow } from "electron";
import { dashboardChannels, dashboardEvents } from "@shared/ipc/dashboard";
import { loginPref } from "../app/prefs";
import { repos } from "../db/repos";
import { getToday, type DashboardSources } from "../dashboard/dashboard";
import { handle } from "./register";

const sources: DashboardSources = {};

/** Later features call this once at start (for example approvals in Phase 4). */
export function registerDashboardSource<K extends keyof DashboardSources>(key: K, fn: NonNullable<DashboardSources[K]>): void {
	if (sources[key]) throw new Error(`Dashboard source registered twice: ${key}`);
	sources[key] = fn;
}

/** Tells open windows to fetch the Dashboard again. Call after any change it shows. */
export function notifyDashboardChanged(): void {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(dashboardEvents.changed);
}

export function registerDashboardIpc(): void {
	handle(dashboardChannels.today, () => getToday(repos, loginPref, sources));
}
