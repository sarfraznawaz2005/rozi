import { app, Menu, nativeImage, Tray } from "electron";
import { join } from "node:path";
import { writeLog } from "./logger";
import { getPref, setPref } from "./prefs";

/**
 * Rozi lives in the tray (PLAN section "Shell"). Closing the window hides it; only "Quit Rozi" quits.
 * The Tray object is kept in a module variable: if it is garbage collected, the icon disappears.
 */
let tray: Tray | null = null;
let trayMenu: Menu | null = null;

/** Dev checks: clicks a tray menu item the way Windows does (its own click handler runs). */
export function clickTrayItem(id: string): boolean {
	const item = trayMenu?.getMenuItemById(id);
	if (!item) return false;
	item.click();
	return true;
}
let quitting = false;

export const isQuitting = (): boolean => quitting;

/** Marks a real quit (before-quit, Windows sign-out or shutdown) so the window may close. */
export function markQuitting(): void {
	quitting = true;
}

/** Real quit from the tray menu. */
export function quitApp(): void {
	quitting = true;
	app.quit();
}

const trayIcon = () => join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources"), "tray.png");

export function createTray(showWindow: () => void, stopAll?: () => void): Tray {
	if (tray && !tray.isDestroyed()) return tray;
	const icon = nativeImage.createFromPath(trayIcon());
	if (icon.isEmpty()) writeLog("app", "warn", "tray icon not found, using an empty icon");
	tray = new Tray(icon);
	tray.setToolTip("Rozi");
	trayMenu = Menu.buildFromTemplate([
			{ label: "Open Rozi", click: () => (writeLog("app", "info", "tray: open"), showWindow()) },
			// TASK-100: Stop all works with the window hidden too.
			...(stopAll ? [{ id: "stop-all", label: "Stop all agents", click: () => (writeLog("app", "info", "tray: stop all"), stopAll()) }] : []),
			{ type: "separator" },
			{ label: "Quit Rozi", click: () => (writeLog("app", "info", "tray: quit"), quitApp()) },
		]);
	tray.setContextMenu(trayMenu);
	tray.on("click", showWindow);
	tray.on("double-click", showWindow);
	return tray;
}

let baseIcon: Electron.NativeImage | null = null;
let badgeIcon: Electron.NativeImage | null = null;
let trayCount = 0;
let trayTip = "Rozi";

/** The tray icon with a red dot at the bottom right. Made from the icon's pixels, so no extra file ships. */
export function withDot(icon: Electron.NativeImage): Electron.NativeImage {
	const { width, height } = icon.getSize();
	if (!width || !height) return icon;
	const px = Buffer.from(icon.toBitmap());
	const r = Math.max(3, Math.round(Math.min(width, height) * 0.28));
	const cx = width - r - 1;
	const cy = height - r - 1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const d = Math.hypot(x - cx, y - cy);
			if (d > r + 0.5) continue;
			const i = (y * width + x) * 4;
			// BGRA. A white ring makes the dot readable on a red or dark taskbar.
			const ring = d > r - 1;
			px[i] = ring ? 255 : 40;
			px[i + 1] = ring ? 255 : 40;
			px[i + 2] = ring ? 255 : 220;
			px[i + 3] = 255;
		}
	}
	return nativeImage.createFromBitmap(px, { width, height });
}

/**
 * Tray badge (TASK-097): Windows tray icons have no number badge, so the icon gets a red dot and the tooltip
 * says how many items wait. The count is the in-app list, the source of truth.
 */
export function setTrayCount(n: number, text?: string): void {
	trayCount = n;
	trayTip = n > 0 ? `Rozi: ${text ?? `${n} waiting for you`}` : "Rozi";
	if (!tray || tray.isDestroyed()) return;
	if (!baseIcon) {
		baseIcon = nativeImage.createFromPath(trayIcon());
		badgeIcon = baseIcon.isEmpty() ? baseIcon : withDot(baseIcon);
	}
	tray.setImage(n > 0 && badgeIcon ? badgeIcon : baseIcon);
	tray.setToolTip(trayTip);
}

/** What the tray shows now (dev checks). */
export const trayState = (): { count: number; tooltip: string; dot: boolean } => ({ count: trayCount, tooltip: trayTip, dot: trayCount > 0 && !!badgeIcon && !badgeIcon.isEmpty() });

/** One-time hint the first time the window is closed to the tray. */
export function trayHintOnce(): void {
	if (!tray || tray.isDestroyed() || getPref<boolean>("tray:hintShown")) return;
	setPref("tray:hintShown", true);
	if (process.platform === "win32") {
		tray.displayBalloon({
			iconType: "info",
			title: "Rozi is still running",
			content: "Rozi keeps working in the tray. Right-click the tray icon and choose Quit Rozi to stop it.",
		});
	}
}

/** Start with Windows, hidden in the tray. Release builds only, so dev runs never touch the Run key. */
export const LOGIN_ITEM_NAME = "Rozi";
export function applyLoginItem(): void {
	if (!app.isPackaged) return;
	const enabled = getPref<boolean>("startAtLogin") ?? true;
	app.setLoginItemSettings({ openAtLogin: enabled, name: LOGIN_ITEM_NAME, args: ["--hidden"] });
}

export const startedHidden = (): boolean => process.argv.includes("--hidden");
