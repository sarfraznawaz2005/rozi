import { createRateLimiter, findBrowser, looksSignedOut, NO_BROWSER, onSite, RATE, SNAPSHOT_MAX_CHARS, type BrowserChannel, type SiteDef, type SiteState, type SiteView } from "@shared/browser/sites";
import { classifyPage, PURCHASE_NAME, STOP_KINDS, STOP_TEXT, type Stop, type StopKind } from "@shared/browser/stops";
import { STOP_PREFIX, type FromHost, type HostOp, type HostOps, type PageInfo, type ToHost } from "./protocol";

/**
 * Browser manager (TASK-117, TASK-118). Main owns it. It keeps:
 * - one saved profile per site (a Chrome user data folder) and the browser that made it (Chrome or Edge);
 * - at most one browser on a profile at a time: the owner's sign-in window, or one Playwright host;
 * - a rate limit per site, and the rule that every page stays on its own site.
 *
 * Sign-in (TASK-118): normal Chrome opens on the profile with no debug switches. The owner signs in and closes
 * it. Then Rozi opens the profile under Playwright and checks the account page. Signed out: a password field,
 * or the sign-in path. Cookie values are never read.
 */

export class BrowserError extends Error {}

export type ActOp = "goto" | "snapshot" | "click" | "type" | "screenshot";
/** Who acts: the run, and the sites its task may use (its domain list). Missing sites: any site (owner checks). */
export interface RunScope {
	runId: string | null;
	agent?: string;
	sites?: readonly string[];
}
/** A hand-off that waits for the owner (a Needs You card). */
export interface HandoffView {
	id: string;
	site: string;
	siteName: string;
	runId: string | null;
	agent: string | null;
	kind: StopKind;
	reason: string;
	url: string;
	op: ActOp;
	createdAt: string;
}

export interface HostHandle {
	post(m: ToHost): void;
	onMessage(fn: (m: FromHost) => void): void;
	onExit(fn: (code: number | null) => void): void;
	kill(): void;
}
export interface ChromeHandle {
	readonly pid: number | undefined;
	onExit(fn: () => void): void;
	/** Asks the window to close, as the owner's close button does (dev check only). */
	close(): void;
}
export interface SiteRow {
	channel: BrowserChannel | null;
	state: SiteState;
	checkedAt: string | null;
	signedInAt: string | null;
}
export interface BrowserActivity {
	site: SiteDef;
	runId: string | null;
	outcome: "ok" | "failed" | "stopped" | "waiting";
	summary: string;
}

export interface BrowserDeps {
	sites(): readonly SiteDef[];
	store: { get(id: string): SiteRow | null; put(id: string, row: SiteRow): void };
	profileDir(id: string): string;
	env: Record<string, string | undefined>;
	exists(path: string): boolean;
	spawnHost(): HostHandle;
	spawnChrome(exe: string, args: string[]): ChromeHandle;
	/** Is a browser still running on this profile? (Chrome's lock file in the profile folder.) */
	profileBusy(dir: string): boolean;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Close an idle Playwright host after this long. */
	idleMs?: number;
	minimize?: boolean;
	onChange?: () => void;
	onActivity?: (a: BrowserActivity) => void;
	/** The list of hand-offs changed (the approval engine looks again). */
	onHandoff?: () => void;
	/** Is the run still going? A hand-off of a run that ended closes. */
	runActive?: (runId: string) => boolean;
	/** The owner pressed Cancel on a hand-off: the run ends. */
	cancelRun?: (runId: string) => void;
	/** How often a hand-off looks at the page, and how long it waits for the owner. */
	pollMs?: number;
	maxWaitMs?: number;
}

interface Session {
	host: HostHandle;
	calls: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
	next: number;
	alive: boolean;
	idle?: ReturnType<typeof setTimeout>;
}

export function createBrowserManager(deps: BrowserDeps) {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const iso = () => new Date(now()).toISOString();
	const idleMs = deps.idleMs ?? 180_000;
	const pollMs = deps.pollMs ?? 2_000;
	const maxWaitMs = deps.maxWaitMs ?? 30 * 60_000;
	const rate = createRateLimiter({ ...RATE, now });
	const sessions = new Map<string, Session>();
	const signIns = new Map<string, ChromeHandle>();
	const chains = new Map<string, Promise<unknown>>();
	/** The last page each site was on, so a run that waited for the owner (and the browser closed) goes on there. */
	const lastUrl = new Map<string, string>();

	const site = (id: string): SiteDef => {
		const s = deps.sites().find((x) => x.id === id);
		if (!s) throw new BrowserError(`Rozi has no website "${id}".`);
		return s;
	};
	const row = (id: string): SiteRow => deps.store.get(id) ?? { channel: null, state: "unknown", checkedAt: null, signedInAt: null };
	const put = (id: string, patch: Partial<SiteRow>) => {
		deps.store.put(id, { ...row(id), ...patch });
		deps.onChange?.();
	};

	/** One thing at a time per site: a sign-in, a check or a tool call. */
	function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const p = (chains.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
		chains.set(id, p);
		return p;
	}

	function browserFor(id: string): { channel: BrowserChannel; exe: string } {
		const want = row(id).channel;
		const b = findBrowser(deps.env, deps.exists, want);
		if (!b) throw new BrowserError(want ? `This site's profile was made with ${want === "chrome" ? "Google Chrome" : "Microsoft Edge"}, and it is not on this PC now. ${NO_BROWSER}` : NO_BROWSER);
		if (!want) put(id, { channel: b.channel });
		return b;
	}

	function closeSession(id: string): void {
		const s = sessions.get(id);
		if (!s) return;
		sessions.delete(id);
		clearTimeout(s.idle);
		s.alive = false;
		for (const c of s.calls.values()) c.reject(new BrowserError("The browser was closed."));
		s.calls.clear();
		// Ask Playwright to close Chrome cleanly (so the profile is saved), then end the host.
		try {
			s.host.post({ t: "call", id: 0, op: "close", args: {} });
		} catch {
			/* already gone */
		}
		setTimeout(() => s.host.kill(), 3_000);
		deps.onChange?.();
	}

	function hostCall<K extends HostOp>(id: string, s: Session, op: K, args: HostOps[K]["args"]): Promise<HostOps[K]["value"]> {
		if (!s.alive) return Promise.reject(new BrowserError("The browser was closed."));
		return new Promise((resolve, reject) => {
			const callId = ++s.next;
			s.calls.set(callId, { resolve: resolve as (v: unknown) => void, reject });
			s.host.post({ t: "call", id: callId, op, args });
		}).finally(() => {
			clearTimeout(s.idle);
			s.idle = setTimeout(() => closeSession(id), idleMs);
		}) as Promise<HostOps[K]["value"]>;
	}

	async function open(id: string): Promise<Session> {
		const live = sessions.get(id);
		if (live?.alive) return live;
		if (signIns.has(id)) throw new BrowserError(`The owner is signing in to ${site(id).name} now. Wait until the owner closes that window.`);
		const dir = deps.profileDir(id);
		if (deps.profileBusy(dir)) throw new BrowserError(`A browser is still open on the ${site(id).name} profile. Close it first.`);
		const b = browserFor(id);
		const s: Session = { host: deps.spawnHost(), calls: new Map(), next: 0, alive: true };
		s.host.onMessage((m) => {
			if (m.t !== "result") return;
			const c = s.calls.get(m.id);
			if (!c) return;
			s.calls.delete(m.id);
			if (m.ok) c.resolve(m.value);
			else c.reject(new BrowserError(m.error));
		});
		s.host.onExit(() => {
			if (sessions.get(id) === s) closeSession(id);
		});
		sessions.set(id, s);
		try {
			const def = site(id);
			await hostCall(id, s, "open", { dir, channel: b.channel, minimize: deps.minimize ?? true, site: { origin: def.origin, hosts: def.hosts, devOnly: def.devOnly } });
		} catch (err) {
			closeSession(id);
			const msg = (err as Error).message;
			throw new BrowserError(/executable doesn't exist|not found|ENOENT/i.test(msg) ? NO_BROWSER : `The browser did not start: ${msg}`);
		}
		deps.onChange?.();
		return s;
	}

	/** Opens the check page and records signed in or out. */
	async function checkNow(id: string): Promise<SiteState> {
		const def = site(id);
		const s = await open(id);
		const r = await hostCall(id, s, "check", { url: def.checkUrl });
		const out = looksSignedOut(def, r.finalUrl, r.hasPasswordField) ? "signed-out" : "signed-in";
		put(id, { state: out, checkedAt: iso(), ...(out === "signed-in" ? { signedInAt: row(id).signedInAt ?? iso() } : {}) });
		return out;
	}

	async function waitFree(dir: string): Promise<void> {
		for (let i = 0; i < 40 && deps.profileBusy(dir); i++) await sleep(250);
	}

	/** A hand-off that waits: the owner finishes the step in the restored window. */
	interface Handoff {
		/** Changes when the page shows another stop (Done on a sign-in that led to 2FA). */
		view: HandoffView;
		finish(r: { ok: true; how: "owner" | "page"; note?: string | null } | { ok: false; error: string }): void;
	}
	const handoffs = new Map<string, Handoff>();
	/** Sites that blocked Rozi: no action until the owner checks the site (Websites, Check). */
	const blocked = new Map<string, string>();
	let handoffSeq = 0;

	/**
	 * Hand-off (TASK-124). The agent's call waits; the window comes to the front; a Needs You card and a
	 * notification tell the owner what to do. It goes on when the owner presses Done and the page no longer shows
	 * the stop, or when the page changed and the stop is gone (the owner finished in the window). A block is not
	 * handed over: it is a stop signal.
	 */
	async function handOver(id: string, s: Session, stop: Stop, run: RunScope, op: ActOp, onPage = true): Promise<PageInfo & { handedOver: string }> {
		const def = site(id);
		const where = await hostCall(id, s, "where", {}).catch(() => ({ url: def.checkUrl, title: "", refused: [] }));
		const hid = `${id}-${++handoffSeq}`;
		let finish!: Handoff["finish"];
		const answered = new Promise<Parameters<Handoff["finish"]>[0]>((r) => (finish = r));
		const view: HandoffView = { id: hid, site: id, siteName: def.name, runId: run.runId, agent: run.agent ?? null, kind: stop.kind, reason: stop.reason, url: where.url, op, createdAt: iso() };
		const h: Handoff = { view, finish: (r) => finish(r) };
		handoffs.set(hid, h);
		deps.onHandoff?.();
		if (stop.kind === "blocked") {
			// No wait: the card only tells the owner. Any answer closes it.
			h.finish = () => {
				handoffs.delete(hid);
				deps.onHandoff?.();
			};
			blocked.set(id, stop.reason);
			deps.onActivity?.({ site: def, runId: run.runId, outcome: "stopped", summary: `${def.name} blocked Rozi: ${stop.reason} The agent stopped.` });
			throw new BrowserError(`STOP: ${def.name} blocked Rozi (${stop.reason}). A block is a stop signal: do not try again. End the task and tell the owner.`);
		}
		deps.onActivity?.({ site: def, runId: run.runId, outcome: "waiting", summary: `${def.name}: ${STOP_TEXT[stop.kind]}. The agent waits for the owner. ${stop.reason}` });
		await hostCall(id, s, "show", { front: true }).catch(() => {});
		await hostCall(id, s, "guard", { on: false }).catch(() => {});
		const started = now();
		let clear = 0;
		const watch = (async () => {
			while (handoffs.get(hid) === h) {
				await sleep(pollMs);
				if (handoffs.get(hid) !== h) return;
				if (!s.alive) return finish({ ok: false, error: "The browser was closed (Stop all, or the window was closed)." });
				// The run ended another way (the owner stopped it on the Agents page): the card goes, the site is free.
				if (run.runId && deps.runActive && !deps.runActive(run.runId)) return finish({ ok: false, error: "The run is no longer active." });
				if (now() - started > maxWaitMs) return finish({ ok: false, error: `The owner did not finish in ${Math.round(maxWaitMs / 60_000)} minutes. Stop, and ask the owner with ask_owner.` });
				const sig = await hostCall(id, s, "inspect", {}).catch(() => null);
				if (!sig) continue;
				const again = classifyPage(sig, def);
				const kind = h.view.kind;
				if (again && again.kind !== kind && again.kind !== "blocked") {
					h.view = { ...h.view, kind: again.kind, reason: again.reason };
					deps.onHandoff?.();
				}
				// The owner finished in the window: the stop is gone twice in a row. A stop the page does not show (a
				// "Buy" button, a card field) is finished only when the page went somewhere else.
				const done = !again && (onPage || sig.url !== where.url);
				clear = done ? clear + 1 : 0;
				if (clear >= 2) return finish({ ok: true, how: "page" });
			}
		})();
		const r = await answered;
		handoffs.delete(hid);
		deps.onHandoff?.();
		void watch;
		if (s.alive) {
			await hostCall(id, s, "guard", { on: true }).catch(() => {});
			await hostCall(id, s, "show", { front: false }).catch(() => {});
		}
		if (!r.ok) {
			deps.onActivity?.({ site: def, runId: run.runId, outcome: "stopped", summary: `${def.name}: the hand-off ended. ${r.error}` });
			throw new BrowserError(r.error);
		}
		let after = await hostCall(id, s, "where", {});
		// The owner may have ended on another site: the agent goes on from the site's own page.
		if (!onSite(after.url, def)) {
			await hostCall(id, s, "goto", { url: def.checkUrl });
			after = await hostCall(id, s, "where", {});
		}
		lastUrl.set(id, after.url);
		deps.onActivity?.({ site: def, runId: run.runId, outcome: "ok", summary: `${def.name}: the owner finished ${STOP_TEXT[stop.kind]}; the agent goes on.` });
		const note = r.how === "owner" && r.note ? ` The owner's note: ${r.note}` : "";
		return { url: after.url, title: after.title, handedOver: `Rozi stopped at ${STOP_TEXT[stop.kind]} (${stop.reason}) and the owner finished it in the window.${note} The page may have changed: take a new snapshot before you go on. Do not repeat finished steps.` };
	}

	const hostOf = (u: string) => {
		try {
			return new URL(u).host;
		} catch {
			return "another site";
		}
	};

	const view = (def: SiteDef): SiteView => {
		const r = row(def.id);
		return { id: def.id, name: def.name, origin: def.origin, channel: r.channel, state: signIns.has(def.id) ? "signing-in" : r.state === "signing-in" ? "unknown" : r.state, checkedAt: r.checkedAt, signedInAt: r.signedInAt, open: sessions.has(def.id) || signIns.has(def.id), devOnly: def.devOnly };
	};

	return {
		list: (): SiteView[] => deps.sites().map(view),

		/**
		 * Opens normal Chrome (or Edge) on the site's profile at its sign-in page. No debug switches: the owner signs
		 * in as on any day. When the owner closes it, Rozi checks the account page under Playwright.
		 * Resolves when the window is open; `done` resolves after the check.
		 */
		async signIn(id: string): Promise<{ view: SiteView; done: Promise<SiteState> }> {
			const def = site(id);
			if (signIns.has(id)) throw new BrowserError(`The ${def.name} sign-in window is open already.`);
			const dir = deps.profileDir(id);
			const b = browserFor(id);
			// After any tool call or check of this site: an agent's Chrome on the profile closes and is gone before the
			// owner's window opens (two browsers on one profile would hand the page to the automated one).
			const chrome = await serial(id, async () => {
				if (signIns.has(id)) throw new BrowserError(`The ${def.name} sign-in window is open already.`);
				closeSession(id);
				await waitFree(dir);
				if (deps.profileBusy(dir)) throw new BrowserError(`A browser is still open on the ${def.name} profile. Wait a moment and try again.`);
				const c = deps.spawnChrome(b.exe, [`--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", def.signInUrl]);
				signIns.set(id, c);
				return c;
			});
			deps.onActivity?.({ site: def, runId: null, outcome: "waiting", summary: `Opened ${def.name} for the owner to sign in` });
			deps.onChange?.();
			const done = new Promise<void>((r) => chrome.onExit(r)).then(() =>
				serial(id, async () => {
					await waitFree(dir);
					signIns.delete(id);
					try {
						const st = await checkNow(id);
						deps.onActivity?.({ site: def, runId: null, outcome: st === "signed-in" ? "ok" : "failed", summary: st === "signed-in" ? `The owner signed in to ${def.name}` : `${def.name} is still signed out after the sign-in window closed` });
						return st;
					} catch (err) {
						deps.onActivity?.({ site: def, runId: null, outcome: "failed", summary: `Could not check ${def.name}: ${(err as Error).message}` });
						throw err;
					} finally {
						closeSession(id);
						deps.onChange?.();
					}
				}),
			);
			done.catch(() => {});
			return { view: view(def), done };
		},

		/** Checks signed in or out now (the owner's "Check" button). */
		check(id: string): Promise<SiteState> {
			return serial(id, async () => {
				// The owner looked at the site again: a block from before no longer stops agents.
				if (blocked.delete(id)) deps.onActivity?.({ site: site(id), runId: null, outcome: "ok", summary: `The owner checked ${site(id).name} again after a block` });
				try {
					return await checkNow(id);
				} finally {
					closeSession(id);
				}
			});
		},

		/**
		 * One page action for an agent run.
		 * - Domain list (TASK-122): the run may use only the sites its task names; every address must be on the
		 *   site's list, and the browser itself stops a jump to any other host.
		 * - Stops (TASK-123): after each action code reads the page; on sign-in, captcha, 2FA, ID, tax, bank, card,
		 *   purchase, a page the site keeps for the owner, or an unclear page, the owner takes over (TASK-124).
		 *   A block is a stop signal: the run stops and the site is not used again until the owner checks it.
		 * - The site must be signed in (checked when the browser opens); actions are spaced by the rate limit.
		 */
		act<K extends ActOp>(id: string, op: K, args: HostOps[K]["args"], run: RunScope = { runId: null }): Promise<HostOps[K]["value"] & { handedOver?: string }> {
			// The task's list first: an agent never learns which other sites exist.
			if (run.sites && !run.sites.includes(id))
				return Promise.reject(new BrowserError(`This task may use only ${run.sites.length ? run.sites.join(", ") : "no website"}. "${id}" is not on its list.`));
			const def = site(id);
			return serial(id, async () => {
				const stopped = blocked.get(id);
				if (stopped) throw new BrowserError(`STOP: ${def.name} blocked Rozi earlier (${stopped}). A block is a stop signal: do not try again. End the task and tell the owner.`);
				if (op === "goto" && !onSite((args as { url: string }).url, def)) throw new BrowserError(`That address is not on ${def.name}'s list (${def.origin}). Rozi opens only the site's own pages.`);
				const fresh = !sessions.get(id)?.alive;
				const s = await open(id);
				if (fresh && (await checkNow(id)) === "signed-out") {
					closeSession(id);
					throw new BrowserError(`The owner is not signed in to ${def.name}. Stop, and ask the owner to sign in (Credentials page, Websites).`);
				}
				const back = lastUrl.get(id);
				if (fresh && op !== "goto" && back && onSite(back, def)) await hostCall(id, s, "goto", { url: back });
				// The page may have changed since the agent last looked (a timer, the owner): no click or typing on a stop page.
				if (op === "click" || op === "type") {
					const pre = classifyPage(await hostCall(id, s, "inspect", {}), def);
					if (pre) return (await handOver(id, s, pre, run, op)) as never;
				}
				// Money stop before the click: a button that buys, pays or subscribes is the owner's to press.
				if (op === "click") {
					const name = (args as { name: string }).name;
					if (PURCHASE_NAME.test(name)) return (await handOver(id, s, { kind: "purchase", reason: `"${name}" buys, pays or subscribes.` }, run, op, false)) as never;
				}
				const wait = rate.take(id, op === "goto" || op === "click");
				if (wait > 0) await sleep(wait);
				let value: HostOps[K]["value"];
				try {
					value = await hostCall(id, s, op, args);
				} catch (err) {
					const m = (err as Error).message;
					if (!m.startsWith(STOP_PREFIX)) throw err;
					const [, kind = "unclear", ...rest] = m.split(":");
					return (await handOver(id, s, { kind: (STOP_KINDS as readonly string[]).includes(kind) ? (kind as StopKind) : "unclear", reason: rest.join(":") }, run, op, false)) as never;
				}
				const where = await hostCall(id, s, "where", {});
				if (where.refused.length) throw new BrowserError(`The page tried to open ${[...new Set(where.refused)].join(", ")}, which is not on ${def.name}'s list. Rozi stopped it; the page stayed on ${def.name}.`);
				// Also a jump that got past the list (a redirect): go back to the site's page and say so.
				if (!onSite(where.url, def)) {
					await hostCall(id, s, "goto", { url: def.checkUrl }).catch(() => {});
					throw new BrowserError(`The page went to another site (${hostOf(where.url)}). Rozi went back to ${def.name}.`);
				}
				lastUrl.set(id, where.url);
				const stop = classifyPage(await hostCall(id, s, "inspect", {}), def);
				if (stop) return (await handOver(id, s, stop, run, op)) as never;
				return value;
			});
		},

		/** Hand-offs that wait for the owner now (Needs You items). */
		handoffs: (): HandoffView[] => [...handoffs.values()].map((h) => h.view),

		/**
		 * The owner's answer on a hand-off card. Done: Rozi looks at the page again; while it still shows the stop,
		 * the card stays (with the reason). Cannot do: the agent gets a no. Cancel: the run ends.
		 */
		async answerHandoff(hid: string, action: "done" | "cannot" | "cancel", note: string | null): Promise<void> {
			const h = handoffs.get(hid);
			if (!h) throw new BrowserError("This hand-off no longer waits.");
			if (h.view.kind === "blocked") return h.finish({ ok: true, how: "owner" });
			if (action === "done") {
				const s = sessions.get(h.view.site);
				if (!s?.alive) return h.finish({ ok: false, error: "The browser was closed." });
				const still = classifyPage(await hostCall(h.view.site, s, "inspect", {}), site(h.view.site));
				if (still && still.kind === h.view.kind) throw new BrowserError(`The page still shows ${STOP_TEXT[still.kind]}. Finish it in the Chrome window, then press Done.`);
				// Another stop now (a sign-in that led to a 2FA page): the card changes to it and goes on waiting.
				if (still) {
					h.view = { ...h.view, kind: still.kind, reason: still.reason };
					deps.onHandoff?.();
					throw new BrowserError(`The page now shows ${STOP_TEXT[still.kind]}. Finish it in the Chrome window (or go to a normal page of the site), then press Done.`);
				}
				return h.finish({ ok: true, how: "owner", note });
			}
			if (action === "cancel" && h.view.runId) deps.cancelRun?.(h.view.runId);
			return h.finish({ ok: false, error: action === "cancel" ? "The owner cancelled this task." : `The owner could not do it${note ? `: ${note}` : "."} Stop, and tell the owner what you need.` });
		},

		snapshotMax: SNAPSHOT_MAX_CHARS,

		/** Dev check only: closes the sign-in window as the owner's close button does. */
		closeSignInWindow(id: string): boolean {
			const c = signIns.get(id);
			if (!c) return false;
			c.close();
			return true;
		},

		/** Stop all: every agent's browser closes. The owner's own sign-in window stays open. */
		closeAll(): number {
			const n = sessions.size;
			for (const h of [...handoffs.values()]) h.finish({ ok: false, error: "Stop all: the owner stopped every agent." });
			for (const id of [...sessions.keys()]) closeSession(id);
			return n;
		},

		/** Open browsers now (sessions, sign-in windows). */
		openCount: () => ({ sessions: sessions.size, signIns: signIns.size }),
	};
}

export type BrowserManager = ReturnType<typeof createBrowserManager>;
