import { BrowserWindow } from "electron";
import { approvalsEvents } from "@shared/ipc/approvals";
import type { Target } from "../notify/notify";

/**
 * Where a notification click wants to go. Main keeps it until the page takes it, because an event sent to a
 * hidden or still-loading page can be lost. The page takes it at start and on the "app:open" event.
 */
let pending: Target | null = null;

export function requestOpen(t: Target, show: () => void): void {
	pending = t;
	show();
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(approvalsEvents.open);
}

export function takeOpen(): { route: string | null; focus: string | null } {
	const t = pending;
	pending = null;
	return { route: t?.route ?? null, focus: t?.focus ?? null };
}
