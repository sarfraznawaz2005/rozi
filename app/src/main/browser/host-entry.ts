import type { BrowserContext, Locator, Page } from "playwright-core";
import { onSite } from "@shared/browser/sites";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPrivateAddress } from "../web/net";
import { STOP_PREFIX, type Found, type FromHost, type HostOps, type ToHost } from "./protocol";

/**
 * Browser host (TASK-117): a utilityProcess that runs Playwright for one site profile. Main starts one per open
 * site and talks to it by messages. Playwright talks to Chrome over a pipe, never a debug port.
 *
 * No anti-bot changes (PLAN section 2 rule 1): no extra args, no ignoreDefaultArgs, no user agent, no init
 * scripts. Chrome runs with Playwright's defaults on the site's own profile.
 */

let ctx: BrowserContext | null = null;
let page: Page | null = null;
/** HTTP status of the last main page load (a 403 or 429 is a block). */
let lastStatus: number | null = null;
/** The domain list guard; off while the owner has the window. */
let guardOn = true;
/** Main-window jumps the domain list stopped, since main last looked. */
const refused: string[] = [];
/** The host name answers only with public addresses (checked once per host name while rendering). */
async function isPublicHost(host: string): Promise<boolean> {
	const h = host.replace(/^\[|\]$/g, "").toLowerCase();
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return false;
	if (isIP(h)) return !isPrivateAddress(h);
	try {
		const list = await lookup(h, { all: true });
		return list.length > 0 && list.every((x) => !isPrivateAddress(x.address));
	} catch {
		return false;
	}
}
const safeHost = (u: string) => {
	try {
		return new URL(u).host;
	} catch {
		return "?";
	}
};

/** Runs in the page: what the stop rules need. Visible fields only; field values are never read. */
const PAGE_SIGNALS = () => {
	const visible = (el: Element) => {
		const r = (el as HTMLElement).getBoundingClientRect();
		const s = getComputedStyle(el);
		return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
	};
	const inputs = [...document.querySelectorAll("input, select, textarea")].filter(visible) as HTMLInputElement[];
	const words = (i: HTMLInputElement) => `${i.name} ${i.id} ${i.getAttribute("aria-label") ?? ""} ${i.placeholder ?? ""} ${i.labels ? [...i.labels].map((l) => l.textContent).join(" ") : ""}`.toLowerCase();
	const PAY = /card.?number|cardnumber|cc-?num|\bcvv\b|\bcvc\b|\bcsc\b|security code|expir|\biban\b|account.?number|routing|sort.?code|\bswift\b|\bbic\b/;
	return {
		text: (document.body?.innerText ?? "").toLowerCase().slice(0, 20_000),
		passwordField: inputs.some((i) => i.type === "password"),
		otpField: inputs.some((i) => i.autocomplete === "one-time-code"),
		paymentField: inputs.some((i) => /^cc-/.test(i.autocomplete ?? "") || PAY.test(words(i))),
		controls: [...document.querySelectorAll("a[href], button, input, select, textarea, [role=button], [role=link]")].filter(visible).length,
	};
};

/** Runs on one field: is it a card or bank field? */
const IS_PAYMENT_FIELD = (el: Element) => {
	const i = el as HTMLInputElement;
	const words = `${i.name ?? ""} ${i.id} ${i.getAttribute("aria-label") ?? ""} ${i.placeholder ?? ""} ${i.labels ? [...i.labels].map((l) => l.textContent).join(" ") : ""}`.toLowerCase();
	return /^cc-/.test(i.autocomplete ?? "") || /card.?number|cardnumber|cc-?num|\bcvv\b|\bcvc\b|\bcsc\b|security code|expir|\biban\b|account.?number|routing|sort.?code|\bswift\b|\bbic\b/.test(words);
};

const T = { action: 10_000, nav: 30_000, snap: 15_000, shot: 15_000 } as const;

function current(): Page {
	if (!page || page.isClosed()) throw new Error("The site's page is closed. Open it again.");
	return page;
}
const info = async (p: Page) => ({ url: p.url(), title: (await p.title().catch(() => "")).slice(0, 200) });

/** The last snapshot the agent got (before masking). Refs resolve against it. */
let lastSnap = "";

/** The role and name of the element with this ref in the last snapshot: `- button "Save draft" [ref=e3]`. */
function lineOf(ref: string): { role: string; name: string } | null {
	for (const line of lastSnap.split("\n")) {
		if (!line.includes(`[ref=${ref}]`)) continue;
		const m = /^\s*- ([\w-]+)(?: "((?:[^"\\]|\\.)*)")?/.exec(line);
		return m ? { role: m[1]!, name: (m[2] ?? "").replace(/\\(.)/g, "$1") } : null;
	}
	return null;
}

/**
 * The element behind a ref, after checking it is what the agent says it is: its name in the last snapshot must
 * equal `name` ("Save" is not "Save and publish"). No new snapshot is taken here: that would drop the refs.
 * An old ref (the page opened again after the owner's yes) falls back to the one element with exactly this name,
 * if there is only one.
 */
async function element(ref: string, name: string): Promise<{ loc: Locator; by: Found }> {
	if (!/^(?:f\d+)?e\d+$/.test(ref)) throw new Error(`"${ref}" is not a ref from the last snapshot (like e12).`);
	const want = name.trim().toLowerCase();
	const p = current();
	const line = lineOf(ref);
	if (line && line.name.trim().toLowerCase() === want && (await p.getByRef(ref).count().catch(() => 0)) === 1) return { loc: p.getByRef(ref), by: "ref" };
	let found: Locator | null = null;
	let count = 0;
	for (const role of ROLES) {
		const l = p.getByRole(role, { name: name.trim(), exact: true });
		const n = await l.count();
		count += n;
		if (n === 1) found = l;
	}
	if (count === 1 && found) return { loc: found, by: "name" };
	throw new Error(line ? `Ref ${ref} is not "${name}". Take a new snapshot and use the ref of the right element.` : `No element has ref ${ref}. Take a new snapshot first.`);
}
const isPassword = (loc: Locator) => loc.evaluate((el) => el instanceof HTMLInputElement && el.type.toLowerCase() === "password").catch(() => false);

/**
 * The snapshot shows a field's value, also a password field's (a saved or typed password). Those values never go
 * to an agent. Each line with a ref and a value is asked: is this a password input? (By ref, so frames, shadow DOM
 * and quoted or escaped values are covered.) Then the exact values of password inputs are masked too.
 */
async function maskPasswords(p: Page, raw: string): Promise<string> {
	const lines = raw.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const m = /^(\s*- [\w-]+.*?\[ref=((?:f\d+)?e\d+)\][^:]*): .+$/.exec(lines[i]!);
		if (m && (await isPassword(p.getByRef(m[2]!)))) lines[i] = `${m[1]}: ••••••`;
	}
	let out = lines.join("\n");
	const secrets = new Set<string>();
	for (const f of p.frames()) {
		const vals = await f.evaluate(() => [...document.querySelectorAll("input")].filter((i) => i.type.toLowerCase() === "password" && i.value).map((i) => i.value)).catch(() => [] as string[]);
		for (const v of vals) if (v.length >= 3) secrets.add(v);
	}
	for (const v of [...secrets].sort((x, y) => y.length - x.length)) out = out.split(v).join("••••••");
	return out;
}

const ROLES = ["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "menuitem", "tab", "option", "switch"] as const;

async function settle(p: Page) {
	await p.waitForLoadState("domcontentloaded", { timeout: T.nav }).catch(() => {});
}

const ops: { [K in keyof HostOps]: (a: HostOps[K]["args"]) => Promise<HostOps[K]["value"]> } = {
	async open(a) {
		const { chromium } = await import("playwright-core");
		ctx = await chromium.launchPersistentContext(a.dir, { channel: a.channel, headless: false, viewport: null });
		ctx.setDefaultTimeout(T.action);
		// Domain list (TASK-122): a top-level jump to a host that is not on the site's list never happens. Frames
		// (a captcha, a payment form) and page files may load; only top-level pages are held to the list.
		// While the owner has the window (hand-off) the guard is off: a sign-in or a card check may use other sites.
		const site = a.site;
		await ctx.route("**/*", (route) => {
			const req = route.request();
			// Every top-level window: the agent's page and a pop-up (target=_blank, window.open) before it is closed.
			let top = false;
			const nav = req.isNavigationRequest();
			try {
				top = nav && !req.frame().parentFrame();
			} catch {
				// A new window's first page load has no frame yet: it is a top-level window.
				top = nav;
			}
			if (guardOn && top && !onSite(req.url(), site)) {
				refused.push(safeHost(req.url()));
				return route.abort("blockedbyclient");
			}
			return route.fallback();
		});
		// The owner closed the agent's window (or Chrome ended): the host ends too, so main opens a fresh one next time.
		ctx.on("close", () => setTimeout(() => process.exit(0), 200));
		page = ctx.pages()[0] ?? (await ctx.newPage());
		page.on("response", (r) => {
			if (r.request().isNavigationRequest() && r.frame() === page?.mainFrame()) lastStatus = r.status();
		});
		// One page per site. A page the site opens by itself (a pop-up) is closed: the agent works in one tab.
		ctx.on("page", (p) => {
			if (p !== page && guardOn) void p.close().catch(() => {});
		});
		if (a.minimize) {
			// Snapshots and screenshots work while minimized (Phase 0 test 4). The owner's screen stays free.
			try {
				const cdp = await ctx.newCDPSession(page);
				const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
				await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
				await cdp.detach();
			} catch {
				// Not minimized: it still works.
			}
		}
		return { version: ctx.browser()?.version() ?? "" };
	},
	async goto(a) {
		const p = current();
		await p.goto(a.url, { waitUntil: "domcontentloaded", timeout: T.nav });
		return info(p);
	},
	async snapshot(a) {
		const p = current();
		const raw = await p.ariaSnapshot({ mode: "ai", timeout: T.snap, ...(a.depth ? { depth: a.depth } : {}) });
		lastSnap = raw;
		const full = await maskPasswords(p, raw);
		const cut = full.length > a.maxChars;
		return { ...(await info(p)), text: cut ? full.slice(0, a.maxChars) : full, cut };
	},
	async click(a) {
		const p = current();
		const { loc, by } = await element(a.ref, a.name);
		await loc.click({ timeout: T.action });
		await settle(p);
		return { ...(await info(p)), by };
	},
	async type(a) {
		const p = current();
		const { loc, by } = await element(a.ref, a.name);
		// The owner types passwords. Rozi never fills a password field.
		if (await isPassword(loc)) throw new Error("That is a password field. Rozi never types passwords: the owner signs in.");
		// Money stop (TASK-123): agents never type in a card or bank field. Main hands the page to the owner.
		if (await loc.evaluate(IS_PAYMENT_FIELD).catch(() => false)) throw new Error(`${STOP_PREFIX}card:"${a.name}" is a card or bank field. Agents never type in one.`);
		await loc.fill(a.text, { timeout: T.action });
		return { ...(await info(p)), by };
	},
	async screenshot() {
		const buf = await current().screenshot({ timeout: T.shot, type: "png" });
		return { base64: buf.toString("base64") };
	},
	async check(a) {
		const p = current();
		await p.goto(a.url, { waitUntil: "domcontentloaded", timeout: T.nav });
		await p.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
		const hasPasswordField = (await p.locator('input[type="password"]').filter({ visible: true }).count()) > 0;
		return { finalUrl: p.url(), hasPasswordField };
	},
	async where() {
		const r = refused.splice(0);
		return { ...(await info(current())), refused: r };
	},
	async inspect() {
		const p = current();
		await p.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
		// A page that is still loading cannot be read: wait and try again (an empty read would look "unclear").
		let d: Awaited<ReturnType<typeof PAGE_SIGNALS>> | null = null;
		for (let i = 0; i < 4 && !d; i++) {
			if (i) await p.waitForTimeout(500);
			d = await p.evaluate(PAGE_SIGNALS).catch(() => null);
		}
		return {
			url: p.url(),
			status: lastStatus,
			title: (await p.title().catch(() => "")).slice(0, 200),
			text: d?.text ?? "",
			passwordField: d?.passwordField ?? false,
			otpField: d?.otpField ?? false,
			paymentField: d?.paymentField ?? false,
			// Child frames only: the page's own address is not a frame (a "?after=captcha" link is not a captcha).
			frames: p.frames().filter((f) => f !== p.mainFrame()).map((f) => f.url()).filter((u) => u && u !== "about:blank").slice(0, 30),
			controls: d?.controls ?? 0,
		};
	},
	async render(a) {
		const { chromium } = await import("playwright-core");
		const b = await chromium.launch({ channel: a.channel, headless: true });
		try {
			const c = await b.newContext({ serviceWorkers: "block", acceptDownloads: false, javaScriptEnabled: true });
			const local = new Set(a.allowLocal);
			const seen = new Map<string, Promise<boolean>>();
			// Every request of the page: public addresses only (a page may not load anything from this PC or the LAN).
			await c.route("**/*", async (route) => {
				const raw = route.request().url();
				if (/^(?:data|blob):/i.test(raw)) return route.fallback();
				let u: URL;
				try {
					u = new URL(raw);
				} catch {
					return route.abort("blockedbyclient");
				}
				if (local.has(u.origin)) return route.fallback();
				if (u.protocol !== "http:" && u.protocol !== "https:") return route.abort("blockedbyclient");
				let ok = seen.get(u.hostname);
				if (!ok) {
					ok = isPublicHost(u.hostname);
					seen.set(u.hostname, ok);
				}
				return (await ok) ? route.fallback() : route.abort("blockedbyclient");
			});
			const p = await c.newPage();
			const res = await p.goto(a.url, { waitUntil: "domcontentloaded", timeout: T.nav });
			await p.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
			return { url: p.url(), status: res?.status() ?? null, html: await p.content() };
		} finally {
			await b.close().catch(() => {});
			setTimeout(() => process.exit(0), 200);
		}
	},
	async guard(a) {
		guardOn = a.on;
		if (a.on) for (const p of ctx?.pages() ?? []) if (p !== page) await p.close().catch(() => {});
		return null;
	},
	async show(a) {
		const p = current();
		try {
			const cdp = await ctx!.newCDPSession(p);
			const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
			await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: a.front ? "normal" : "minimized" } });
			await cdp.detach();
		} catch {
			// The window state could not change: the page still works.
		}
		if (a.front) await p.bringToFront().catch(() => {});
		return null;
	},
	async close() {
		const c = ctx;
		ctx = null;
		page = null;
		await c?.close().catch(() => {});
		return null;
	},
};

const port = process.parentPort;
const send = (m: FromHost) => port.postMessage(m);
port.on("message", (e: { data: ToHost }) => {
	const m = e.data;
	if (m?.t !== "call" || !(m.op in ops)) return;
	(ops[m.op] as (a: unknown) => Promise<unknown>)(m.args).then(
		(value) => send({ t: "result", id: m.id, ok: true, value }),
		(err: unknown) => send({ t: "result", id: m.id, ok: false, error: ((err as Error)?.message ?? String(err)).split("\n")[0]!.slice(0, 500) }),
	);
});
