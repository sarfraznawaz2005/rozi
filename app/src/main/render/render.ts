import { BrowserWindow, nativeImage, session, type Session } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildPage, pagePixels, RENDER_CSP, type FontFile, type PageInput } from "./page";

/**
 * Render engine (TASK-068): HTML template -> PDF (printToPDF) or PNG (Chromium screenshot, see png()).
 * Each job gets its own hidden, locked window (PLAN section 8):
 * sandbox on, no Node, no preload, JavaScript off, a private in-memory session, every network request blocked,
 * no permissions, no navigation, no pop-ups. The fonts are bundled in app/fonts and go in as data: URLs.
 */

const FONTS: { file: string; family: string; weight: string; unicodeRange: string }[] = [
	{ file: "inter-latin.woff2", family: "Inter Variable", weight: "100 900", unicodeRange: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" },
	{ file: "inter-latin-ext.woff2", family: "Inter Variable", weight: "100 900", unicodeRange: "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF" },
	...(["400", "700"] as const).map((weight) => ({
		file: `noto-nastaliq-urdu-${weight}.woff2`,
		family: "Noto Nastaliq Urdu",
		weight,
		unicodeRange: "U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0897-08E1,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC",
	})),
];

const PARTITION = "rozi-render"; // no "persist:" prefix: in memory only, nothing is written to disk

export type PngOptions = { /** 2 gives a sharper image for print or zoom. */ scale?: 1 | 2 | 3 };
export type Rendered = { bytes: Buffer; width: number; height: number; title: string };

export function createRenderer(deps: { fontsDir: string; onBlocked?: (url: string) => void }) {
	let fonts: FontFile[] | undefined;
	const loadFonts = () => (fonts ??= FONTS.map((f) => ({ family: f.family, weight: f.weight, unicodeRange: f.unicodeRange, woff2Base64: readFileSync(join(deps.fontsDir, f.file)).toString("base64") })));

	let ses: Session | undefined;
	function lockedSession(): Session {
		if (ses) return ses;
		ses = session.fromPartition(PARTITION, { cache: false });
		ses.webRequest.onBeforeRequest((d, cb) => {
			const ok = d.url.startsWith("data:");
			if (!ok) deps.onBlocked?.(d.url);
			cb({ cancel: !ok });
		});
		ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
		ses.setPermissionCheckHandler(() => false);
		ses.on("will-download", (e) => e.preventDefault());
		return ses;
	}

	/** One window per job, so no state leaks from one customer's file to the next. */
	async function withPage<T>(input: PageInput | { raw: string }, fn: (win: BrowserWindow) => Promise<T>): Promise<T> {
		const win = new BrowserWindow({
			show: false,
			// The size does not matter: PDF uses the page size, PNG sets its own size.
			width: 800,
			height: 600,
			useContentSize: true,
			frame: false,
			resizable: false,
			skipTaskbar: true,
			paintWhenInitiallyHidden: true,
			webPreferences: {
				session: lockedSession(),
				offscreen: true,
				sandbox: true,
				nodeIntegration: false,
				nodeIntegrationInSubFrames: false,
				contextIsolation: true,
				javascript: false,
				webSecurity: true,
				webgl: false,
				spellcheck: false,
				backgroundThrottling: false,
			},
		});
		const wc = win.webContents;
		wc.setWindowOpenHandler(() => ({ action: "deny" }));
		wc.on("will-navigate", (e) => e.preventDefault());
		wc.on("will-redirect", (e) => e.preventDefault());
		try {
			const html = "raw" in input ? lockRaw(input.raw) : buildPage(input, loadFonts());
			await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`);
			// Fonts are data: URLs and font-display is "block", so they are ready at load. One more frame for paint.
			await new Promise((r) => setTimeout(r, 150));
			return await fn(win);
		} finally {
			win.destroy();
		}
	}

	return {
		/**
		 * The locked page for agent-written HTML (TASK-146, PLAN section 8). The same locked window as above:
		 * JavaScript off, every request that is not data: blocked, no navigation, no Node. A CSP meta is added too.
		 * Returns a PNG of the page, 1280 px wide, up to maxHeight px tall. The app window never shows the HTML.
		 */
		async preview(html: string, opts: { width?: number; maxHeight?: number } = {}): Promise<Rendered & { fullHeight: number }> {
			const width = opts.width ?? 1280;
			const maxHeight = opts.maxHeight ?? 4000;
			return withPage({ raw: html }, async (win) => {
				const dbg = win.webContents.debugger;
				dbg.attach("1.3");
				try {
					await dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
					await dbg.sendCommand("Emulation.setScrollbarsHidden", { hidden: true });
					const m = (await dbg.sendCommand("Page.getLayoutMetrics")) as { cssContentSize?: { height: number }; contentSize: { height: number } };
					const fullHeight = Math.ceil((m.cssContentSize ?? m.contentSize).height);
					const height = Math.max(200, Math.min(fullHeight, maxHeight));
					const shot = (await dbg.sendCommand("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: true, fromSurface: true })) as { data: string };
					const bytes = Buffer.from(shot.data, "base64");
					const size = nativeImage.createFromBuffer(bytes).getSize();
					return { bytes, width: size.width, height: size.height, title: win.webContents.getTitle(), fullHeight };
				} finally {
					dbg.detach();
				}
			});
		},

		/** A4 or fixed-size PDF. Chromium writes RGB colour only. */
		async pdf(input: PageInput): Promise<Rendered> {
			const { width, height } = pagePixels(input.size);
			return withPage(input, async (win) => {
				const bytes = await win.webContents.printToPDF({
					printBackground: true,
					preferCSSPageSize: true,
					margins: { top: 0, bottom: 0, left: 0, right: 0 },
					displayHeaderFooter: false,
					generateDocumentOutline: false,
				});
				return { bytes, width, height, title: win.webContents.getTitle() };
			});
		},

		/**
		 * PNG of the fixed canvas. Not capturePage: Windows makes a window no bigger than the screen,
		 * and capturePage follows the display scaling. Chromium's own screenshot command (local DevTools
		 * protocol on this one window) gives exact pixels at any size: 1080 x 1080 at scale 2 is 2160 x 2160.
		 */
		async png(input: PageInput, opts: PngOptions = {}): Promise<Rendered> {
			const scale = opts.scale ?? 1;
			const { width, height } = pagePixels(input.size);
			return withPage(input, async (win) => {
				const dbg = win.webContents.debugger;
				dbg.attach("1.3");
				try {
					await dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
					await dbg.sendCommand("Emulation.setScrollbarsHidden", { hidden: true });
					const shot = (await dbg.sendCommand("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: true, fromSurface: true })) as { data: string };
					const bytes = Buffer.from(shot.data, "base64");
					const size = nativeImage.createFromBuffer(bytes).getSize();
					return { bytes, width: size.width, height: size.height, title: win.webContents.getTitle() };
				} finally {
					dbg.detach();
				}
			});
		},
	};
}

export type Renderer = ReturnType<typeof createRenderer>;

/** Adds Rozi's CSP to an agent-written page, first thing in its head. Belt and braces: the window already blocks requests and scripts. */
export function lockRaw(html: string): string {
	const meta = `<meta http-equiv="Content-Security-Policy" content="${RENDER_CSP}">`;
	const head = /<head(\s[^>]*)?>/i.exec(html);
	if (head) return html.slice(0, head.index + head[0].length) + meta + html.slice(head.index + head[0].length);
	const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
	if (doctype) return `${doctype[0]}<head>${meta}</head>${html.slice(doctype[0].length)}`;
	return `<head>${meta}</head>${html}`;
}
