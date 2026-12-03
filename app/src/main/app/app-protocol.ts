import { protocol } from "electron";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, relative, isAbsolute } from "node:path";
import { mainDir } from "./main-dir";

/**
 * The app window loads from rozi://app/ instead of file://.
 * Why: the GrantFileProtocolExtraPrivileges fuse is off, so file:// pages cannot read app.asar.
 * A private scheme also means no other local file can ever count as the app (Electron security checklist).
 * Only files inside out/renderer are served. Read-only, GET only.
 */
export const APP_SCHEME = "rozi";
export const APP_ORIGIN = `${APP_SCHEME}://app`;
export const APP_INDEX = `${APP_ORIGIN}/index.html`;

const here = mainDir(import.meta.url);
const rendererDir = () => join(here, "../renderer");

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
};

/** Call before app ready. */
export function registerAppScheme(): void {
	protocol.registerSchemesAsPrivileged([
		{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
	]);
}

/** Maps a rozi://app/... URL to a file inside out/renderer, or null when it points anywhere else. */
export function resolveAppFile(rawUrl: string, root = rendererDir()): string | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return null;
	}
	if (url.protocol !== `${APP_SCHEME}:` || url.host !== "app") return null;
	let path: string;
	try {
		path = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	if (path.includes("\0")) return null;
	const file = normalize(join(root, path === "/" ? "index.html" : path));
	const rel = relative(root, file);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
	return file;
}

/** Call after app ready. */
export function handleAppScheme(): void {
	protocol.handle(APP_SCHEME, async (req) => {
		if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
		const file = resolveAppFile(req.url);
		if (!file) return new Response("not found", { status: 404 });
		try {
			const body = await readFile(file);
			return new Response(body, {
				headers: { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "x-content-type-options": "nosniff" },
			});
		} catch {
			return new Response("not found", { status: 404 });
		}
	});
}
