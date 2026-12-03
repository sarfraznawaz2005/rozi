import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { mainDir } from "../app/main-dir";
import { BrowserWindow, utilityProcess } from "electron";
import { BUILT_IN_SITES, SITE_ID_RE, type SiteDef, type SiteState } from "@shared/browser/sites";
import { browserChannels, browserEvents } from "@shared/ipc/browser";
import { activity } from "../activity";
import { approvalHub } from "../approvals/hub";
import { appFolders } from "../app/folders";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { handle } from "../ipc/register";
import { cleanEnv } from "../agents/tools/shell";
import { BrowserError, createBrowserManager, type BrowserManager, type ChromeHandle, type HostHandle, type SiteRow } from "./manager";
import type { FromHost } from "./protocol";

/** Dev check only (test hooks): the local test site. A packaged Rozi never has one. */
const devSites = new Map<string, SiteDef>();
export function addDevSite(def: SiteDef): void {
	devSites.set(def.id, { ...def, devOnly: true });
}

const pushChanged = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(browserEvents.changed);
};

/** The host gets no keys, no tokens and no debug switches (DEBUG would make Playwright log page data). */
function hostEnv(): Record<string, string> {
	const env = cleanEnv(process.env) as Record<string, string>;
	for (const k of Object.keys(env)) if (/^(DEBUG|PWDEBUG|PLAYWRIGHT_.*|ELECTRON_RUN_AS_NODE)$/i.test(k)) delete env[k];
	return env;
}

export function spawnHost(): HostHandle {
	const entry = join(mainDir(import.meta.url), "browser-host.js");
	// stdio "ignore": Chrome's and Playwright's output never reaches a log (TASK-125: no page or profile data in logs).
	const child = utilityProcess.fork(entry, [], { serviceName: "rozi-browser", stdio: "ignore", env: hostEnv() });
	return {
		post: (m) => child.postMessage(m),
		onMessage: (fn) => child.on("message", (m: FromHost) => fn(m)),
		onExit: (fn) =>
			child.on("exit", (code) => {
				if (code !== 0) writeLog("browser", "warn", `browser host exited with ${code}`);
				fn(code);
			}),
		kill: () => void child.kill(),
	};
}

/** Normal Chrome for the owner: no debug port, no pipe, nothing Rozi can drive. */
function spawnChrome(exe: string, args: string[]): ChromeHandle {
	const child = spawn(exe, args, { stdio: "ignore", detached: true, windowsHide: false });
	child.unref();
	return {
		pid: child.pid,
		onExit: (fn) => child.once("exit", () => fn()),
		// taskkill without /F asks the window to close, like the close button: Chrome saves the profile first.
		close: () => child.pid && execFile("taskkill", ["/PID", String(child.pid)], () => {}),
	};
}

const store = {
	get(id: string): SiteRow | null {
		const r = db().prepare("SELECT channel, state, checked_at, signed_in_at FROM browser_sites WHERE id = ?").get(id) as Record<string, string | null> | undefined;
		return r ? { channel: (r.channel as SiteRow["channel"]) ?? null, state: r.state as SiteState, checkedAt: r.checked_at ?? null, signedInAt: r.signed_in_at ?? null } : null;
	},
	put(id: string, row: SiteRow): void {
		// "signing-in" lives only in memory: after a restart the site is checked again.
		const state = row.state === "signing-in" ? "unknown" : row.state;
		db()
			.prepare(
				"INSERT INTO browser_sites (id, channel, state, checked_at, signed_in_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET channel = excluded.channel, state = excluded.state, checked_at = excluded.checked_at, signed_in_at = excluded.signed_in_at, updated_at = excluded.updated_at",
			)
			.run(id, row.channel, state, row.checkedAt, row.signedInAt, new Date().toISOString());
	},
};

let manager: BrowserManager | null = null;
/** The agents module, loaded late (it imports this one). */
let agentsModule: typeof import("../agents") | null = null;

export function browser(): BrowserManager {
	if (!agentsModule) void import("../agents").then((m) => (agentsModule = m));
	manager ??= createBrowserManager({
		sites: () => [...BUILT_IN_SITES, ...devSites.values()],
		store,
		profileDir: (id) => {
			if (!SITE_ID_RE.test(id)) throw new BrowserError("Bad site id.");
			const dir = join(appFolders().browser, id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		env: process.env,
		exists: existsSync,
		spawnHost,
		spawnChrome,
		profileBusy: (dir) => existsSync(join(dir, "lockfile")),
		onChange: pushChanged,
		// TASK-124: a hand-off is a Needs You card (the engine notifies), and Cancel there ends the run.
		onHandoff: () => approvalHub.changed(),
		runActive: (runId) => {
			const r = agentsModule?.agentHost().get(runId);
			return !r || r.status === "running";
		},
		cancelRun: (runId) => void import("../agents").then((m) => m.agentHost().cancel(runId, "The owner cancelled it at a browser hand-off.")),
		onActivity: (a) => activity().add({ actor: "owner", kind: "browser", platform: a.site.name, runId: a.runId, outcome: a.outcome, summary: a.summary }),
	});
	return manager;
}

export function registerBrowserIpc(): void {
	const view = (id: string) => {
		const v = browser()
			.list()
			.find((s) => s.id === id);
		if (!v) throw new BrowserError(`Rozi has no website "${id}".`);
		return v;
	};
	handle(browserChannels.list, () => browser().list());
	handle(browserChannels.signIn, async ({ id }) => {
		const r = await browser().signIn(id);
		r.done.catch((err) => writeLog("browser", "warn", `sign-in check for ${id} failed: ${(err as Error).message}`));
		return r.view;
	});
	handle(browserChannels.check, async ({ id }) => {
		await browser().check(id);
		return view(id);
	});
}

/** Stop all, and quit: every agent's browser closes. */
export function closeAllBrowsers(): number {
	return manager?.closeAll() ?? 0;
}
