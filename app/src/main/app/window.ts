import { app, BrowserWindow, dialog, screen, shell } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mainDir } from "./main-dir";
import { classifyLink } from "../security/links";
import { APP_INDEX } from "./app-protocol";
import { writeLog } from "./logger";
import { getPref, setPref } from "./prefs";
import { themeBackground, themeState } from "./theme";
import { isQuitting, markQuitting, trayHintOnce } from "./tray";

// ESM main process: no __dirname. Built files sit in out/main, out/preload, out/renderer.
const here = mainDir(import.meta.url);
const APP_ID = app.isPackaged ? "com.rozi.app" : "com.rozi.app.dev";

let win: BrowserWindow | null = null;

/** Window and taskbar icon. The release exe also has it built in. */
const appIcon = () => (app.isPackaged ? join(process.resourcesPath, "icon.png") : join(app.getAppPath(), "resources", "icon.png"));

/**
 * Dev only: the taskbar takes its button icon from the program file (electron.exe) unless the window names an icon.
 * Windows wants an .ico there: resources/icon.ico is icon.png inside a one-image .ico. The release build does not
 * need it: Rozi.exe has the icon built in.
 */
function devTaskbarIcon(): string | undefined {
	if (app.isPackaged) return undefined;
	const ico = join(app.getAppPath(), "resources", "icon.ico");
	return existsSync(ico) ? ico : undefined;
}

/**
 * Dev only: Electron writes a Start menu shortcut "Electron.lnk" for Rozi's dev app id (for notifications), with the
 * Electron icon, and Windows takes the taskbar icon from it. Rozi sets that shortcut's icon to its own icon.
 * It changes only a shortcut that points to this electron.exe and carries the dev app id; nothing else.
 */
function fixDevShortcut(ico: string): void {
	try {
		const lnk = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Electron.lnk");
		const cur = shell.readShortcutLink(lnk);
		if (cur.target.toLowerCase() !== process.execPath.toLowerCase() || cur.appUserModelId !== APP_ID) return;
		if (cur.icon === ico && cur.iconIndex === 0) return;
		shell.writeShortcutLink(lnk, "update", { target: cur.target, icon: ico, iconIndex: 0, description: "Rozi (dev)" });
	} catch {
		// No shortcut yet, or Windows refused: the window icon still works.
	}
}

interface Bounds {
	x?: number;
	y?: number;
	width: number;
	height: number;
	maximized?: boolean;
}

export const TITLEBAR_HEIGHT = 40;

/** Normal size: 1440x900, but never more than 90% of the screen. */
function defaultSize(): Bounds {
	const a = screen.getPrimaryDisplay().workArea;
	return { width: Math.min(1440, Math.round(a.width * 0.9)), height: Math.min(900, Math.round(a.height * 0.9)) };
}

/** Last saved bounds, shrunk to fit and re-centred if the saved spot is off every screen. */
function savedBounds(): Bounds {
	const b = getPref<Bounds>("window:bounds");
	if (!b) return defaultSize();
	const area = screen.getDisplayMatching({ x: b.x ?? 0, y: b.y ?? 0, width: b.width, height: b.height }).workArea;
	const width = Math.min(b.width, area.width);
	const height = Math.min(b.height, area.height);
	if (b.x !== undefined && b.y !== undefined) {
		const visible = screen.getAllDisplays().some((d) => {
			const a = d.workArea;
			return b.x! < a.x + a.width - 100 && b.x! + width > a.x + 100 && b.y! >= a.y - 50 && b.y! < a.y + a.height - 100;
		});
		if (!visible) return { width, height, maximized: b.maximized };
	}
	return { ...b, width, height };
}

export function getMainWindow(): BrowserWindow | null {
	return win && !win.isDestroyed() ? win : null;
}

/** Only our own pages may load in the app window: the dev server in development, the bundled file in production. */
function isAppUrl(url: string): boolean {
	const dev = process.env.ELECTRON_RENDERER_URL;
	if (dev) return url.startsWith(dev);
	// Production: only rozi://app/index.html (any hash route). No file:// page counts as the app.
	return url === APP_INDEX || url.startsWith(`${APP_INDEX}#`);
}

/** Opens a link in the system browser after the allowlist check (see security/links.ts). */
export async function openExternalSafe(url: string): Promise<boolean> {
	const { verdict, host } = classifyLink(url);
	if (verdict === "block") {
		writeLog("security", "warn", `blocked link with scheme or form not allowed: ${url.slice(0, 200)}`);
		return false;
	}
	if (verdict === "ask") {
		const parent = getMainWindow();
		const opts = {
			type: "question" as const,
			buttons: ["Open link", "Cancel"],
			defaultId: 1,
			cancelId: 1,
			title: "Open link?",
			message: `Open this link in your browser?`,
			detail: `${host}

${url.slice(0, 500)}`,
		};
		const { response } = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
		if (response !== 0) return false;
	}
	await shell.openExternal(url);
	return true;
}

/** Shows the main window, creating it if needed. Used by the tray, a second launch, and normal start. */
export function showWindow(): void {
	const w = getMainWindow();
	if (!w) {
		createWindow({ show: true });
		return;
	}
	if (w.isMinimized()) w.restore();
	w.show();
	w.focus();
}

export function createWindow(opts: { show: boolean } = { show: true }): BrowserWindow {
	const b = savedBounds();
	const dark = themeState().resolved === "dark";
	win = new BrowserWindow({
		center: b.x === undefined || b.y === undefined,
		x: b.x,
		y: b.y,
		width: b.width,
		height: b.height,
		minWidth: 1100,
		minHeight: 700,
		show: false,
		title: "Rozi",
		icon: appIcon(),
		backgroundColor: themeBackground(),
		// Frameless look with native window buttons drawn over our own title bar.
		titleBarStyle: "hidden",
		titleBarOverlay: { color: themeBackground(), symbolColor: dark ? "#e4e4e7" : "#27272a", height: TITLEBAR_HEIGHT },
		autoHideMenuBar: true,
		webPreferences: {
			preload: join(here, "../preload/index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			webSecurity: true,
			spellcheck: false,
		},
	});
	if (b.maximized) win.maximize();
	if (process.platform === "win32") {
		const ico = devTaskbarIcon();
		win.setAppDetails({ appId: APP_ID, relaunchDisplayName: "Rozi", ...(ico ? { appIconPath: ico, appIconIndex: 0 } : {}) });
		if (ico) {
			// Electron writes the shortcut at start; fix it now and once more after that.
			fixDevShortcut(ico);
			setTimeout(() => fixDevShortcut(ico), 5000).unref();
		}
	}
	if (opts.show) win.once("ready-to-show", () => win?.show());

	let saveTimer: NodeJS.Timeout | null = null;
	const saveNow = () => {
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = null;
		if (!win || win.isDestroyed() || win.isMinimized()) return;
		setPref("window:bounds", { ...win.getNormalBounds(), maximized: win.isMaximized() });
	};
	const saveSoon = () => {
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(saveNow, 500);
	};
	win.on("resize", saveSoon);
	win.on("move", saveSoon);
	win.on("maximize", saveNow);
	win.on("unmaximize", saveNow);
	// Close hides to the tray. Only a real quit (tray menu, sign-out, shutdown) closes the window.
	win.on("close", (e) => {
		saveNow();
		if (isQuitting()) return;
		e.preventDefault();
		win?.hide();
		writeLog("app", "info", "window closed to tray");
		trayHintOnce();
	});
	win.on("session-end", markQuitting);
	win.on("closed", () => {
		win = null;
	});

	// No new windows. Links go through the allowlist: known hosts open, others ask first, other schemes are dropped.
	win.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalSafe(url);
		return { action: "deny" };
	});
	// The app window never navigates away from the app.
	win.webContents.on("will-navigate", (e, url) => {
		if (!isAppUrl(url)) e.preventDefault();
	});

	// No frames inside the app window. Generated pages open only in the locked page (PLAN section 8).
	win.webContents.on("will-frame-navigate", (e) => {
		if (!e.isMainFrame) {
			writeLog("security", "warn", `blocked a frame navigation: ${e.url.slice(0, 200)}`);
			e.preventDefault();
		}
	});
	if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
	else void win.loadURL(APP_INDEX);
	return win;
}
