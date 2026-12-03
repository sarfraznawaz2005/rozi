import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRateLimiter, findBrowser, looksSignedOut, NO_BROWSER, onSite, type SiteDef } from "../src/shared/browser/sites";
import { createBrowserManager, type BrowserDeps, type ChromeHandle, type HostHandle, type SiteRow } from "../src/main/browser/manager";
import type { FromHost, ToHost } from "../src/main/browser/protocol";
import { classifyPage, PURCHASE_NAME, type PageSignals } from "../src/shared/browser/stops";
import { folderLayout } from "../src/main/app/folders";
import { BROWSER_TOOLS } from "../src/main/agents/tools/browser";
import { builtInTools } from "../src/main/agents/worker/worker";

const SITE: SiteDef = { id: "shop", name: "Shop", origin: "https://www.shop.example", hosts: ["login.shop.example"], signInUrl: "https://login.shop.example/in", checkUrl: "https://www.shop.example/account", signedOutPath: "^/in", blockedPaths: [], devOnly: false };
const DEV: SiteDef = { id: "test-site", name: "Test", origin: "http://127.0.0.1:5000", hosts: [], signInUrl: "http://127.0.0.1:5000/login", checkUrl: "http://127.0.0.1:5000/account", signedOutPath: "^/login", blockedPaths: [], devOnly: true };

describe("site rules (TASK-117)", () => {
	it("keeps every page on the site's own hosts, https only", () => {
		expect(onSite("https://www.shop.example/a?b=1", SITE)).toBe(true);
		expect(onSite("https://login.shop.example/in", SITE)).toBe(true);
		expect(onSite("http://www.shop.example/", SITE)).toBe(false);
		expect(onSite("https://evil.example/www.shop.example", SITE)).toBe(false);
		expect(onSite("https://www.shop.example.evil.example/", SITE)).toBe(false);
		expect(onSite("https://user:pw@www.shop.example/", SITE)).toBe(false);
		expect(onSite("javascript:alert(1)", SITE)).toBe(false);
		expect(onSite("not a url", SITE)).toBe(false);
	});

	it("allows http only for a dev site on 127.0.0.1, same port", () => {
		expect(onSite("http://127.0.0.1:5000/x", DEV)).toBe(true);
		expect(onSite("http://127.0.0.1:5001/x", DEV)).toBe(false);
		expect(onSite("http://127.0.0.1:5000/x", { ...DEV, devOnly: false })).toBe(false);
	});

	it("finds Chrome first, then Edge; a profile keeps its browser; none gives the install guidance", () => {
		const env = { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86", LOCALAPPDATA: "C:\\L" };
		const has = (...p: string[]) => (x: string) => p.includes(x);
		expect(findBrowser(env, has("C:\\PF\\Google\\Chrome\\Application\\chrome.exe", "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"))).toEqual({ channel: "chrome", exe: "C:\\PF\\Google\\Chrome\\Application\\chrome.exe" });
		expect(findBrowser(env, has("C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"))?.channel).toBe("msedge");
		expect(findBrowser(env, has("C:\\L\\Google\\Chrome\\Application\\chrome.exe"))?.channel).toBe("chrome");
		expect(findBrowser(env, has("C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"), "chrome")).toBeNull();
		expect(findBrowser(env, has())).toBeNull();
		expect(NO_BROWSER).toMatch(/google\.com\/chrome/);
	});

	it("reads signed out from the page, never from cookies", () => {
		expect(looksSignedOut(SITE, "https://login.shop.example/in?next=/account", false)).toBe(true);
		expect(looksSignedOut(SITE, "https://www.shop.example/account", true)).toBe(true);
		expect(looksSignedOut(SITE, "https://www.shop.example/account", false)).toBe(false);
		expect(looksSignedOut({ signedOutPath: null }, "https://x.example/in", false)).toBe(false);
	});

	it("rate limit: a gap between actions and at most N page loads a minute", () => {
		let t = 0;
		const r = createRateLimiter({ gapMs: 1000, perMinute: 3, now: () => t });
		expect(r.take("a", true)).toBe(0);
		expect(r.take("a", false)).toBe(1000);
		expect(r.take("b", true)).toBe(0); // per site
		t = 5000;
		expect(r.take("a", true)).toBe(0);
		t = 6000;
		expect(r.take("a", true)).toBe(0); // 3 loads at 0, 5000, 6000
		t = 7000;
		expect(r.take("a", true)).toBe(53_000); // the 4th waits until a minute after the first
	});
});

/* ---------- manager with a fake host and a fake Chrome ---------- */

function fakes(o: { signedOut?: boolean; pageUrl?: string; noBrowser?: boolean; sites?: SiteDef[] } = {}) {
	const rows = new Map<string, SiteRow>();
	const calls: { op: string; args: unknown }[] = [];
	const chromes: { exe: string; args: string[]; exit: () => void }[] = [];
	let hosts = 0;
	const opened: string[] = [];
	let killed = 0;
	let busy = false;
	const slept: number[] = [];
	/** What the fake page shows (for the stop rules). Tests change it. */
	const page: { signals: Partial<PageSignals>; refused: string[]; typeError?: string } = { signals: {}, refused: [] };
	const deps: BrowserDeps = {
		sites: () => o.sites ?? [SITE],
		store: { get: (id) => rows.get(id) ?? null, put: (id, r) => void rows.set(id, r) },
		profileDir: (id) => join("C:\\R\\browser", id),
		env: { ProgramFiles: "C:\\PF" },
		exists: (p) => !o.noBrowser && p === "C:\\PF\\Google\\Chrome\\Application\\chrome.exe",
		spawnHost(): HostHandle {
			hosts++;
			let fn: (m: FromHost) => void = () => {};
			let url = SITE.checkUrl;
			return {
				post(m: ToHost) {
					calls.push({ op: m.op, args: m.args });
					let value: unknown = null;
					if (m.op === "check") url = (m.args as { url: string }).url;
					if (m.op === "check") value = { finalUrl: o.signedOut ? "https://login.shop.example/in" : SITE.checkUrl, hasPasswordField: false };
					if (m.op === "goto") url = (m.args as { url: string }).url;
					if (m.op === "click") url = o.pageUrl ?? url;
					if (m.op === "where" || m.op === "goto" || m.op === "click") value = { url, title: "t" };
					if (m.op === "where") value = { url, title: "t", refused: page.refused.splice(0) };
					if (m.op === "inspect") value = { url, status: 200, title: "t", text: "a normal page with enough words on it", passwordField: false, otpField: false, paymentField: false, frames: [], controls: 5, ...page.signals };
					if (m.op === "type" && page.typeError) {
						const error = page.typeError;
						queueMicrotask(() => fn({ t: "result", id: m.id, ok: false, error }));
						return;
					}
					if (m.op === "open") {
						value = { version: "1" };
						opened.push((m.args as { dir: string }).dir);
					}
					queueMicrotask(() => fn({ t: "result", id: m.id, ok: true, value }));
				},
				onMessage: (f) => void (fn = f),
				onExit: () => {},
				kill: () => void killed++,
			};
		},
		spawnChrome(exe, args): ChromeHandle {
			let done: () => void = () => {};
			const c = { exe, args, exit: () => done() };
			chromes.push(c);
			return { pid: 1, onExit: (f) => void (done = f), close: () => c.exit() };
		},
		profileBusy: () => busy,
		sleep: async (ms) => void slept.push(ms),
		minimize: false,
	};
	return { deps, page, rows, calls, chromes, slept, opened, hosts: () => hosts, killed: () => killed, setBusy: (b: boolean) => (busy = b) };
}

describe("browser manager (TASK-117, TASK-118)", () => {
	it("sign-in opens normal Chrome with no debug switches, then checks the profile under Playwright", async () => {
		const f = fakes();
		const m = createBrowserManager(f.deps);
		const r = await m.signIn("shop");
		expect(r.view.state).toBe("signing-in");
		expect(f.chromes).toHaveLength(1);
		const args = f.chromes[0]!.args;
		expect(args).toEqual([`--user-data-dir=${join("C:\\R\\browser", "shop")}`, "--no-first-run", "--no-default-browser-check", SITE.signInUrl]);
		expect(args.join(" ")).not.toMatch(/remote-debugging|enable-automation|headless|user-agent|disable-blink/);
		expect(f.hosts()).toBe(0); // nothing drives the owner's window
		// One browser per profile: an agent cannot open the site while the owner signs in.
		await expect(m.act("shop", "snapshot", { maxChars: 100 })).rejects.toThrow(/signing in/);
		f.chromes[0]!.exit();
		expect(await r.done).toBe("signed-in");
		expect(f.rows.get("shop")).toMatchObject({ channel: "chrome", state: "signed-in" });
		expect(f.calls.map((c) => c.op)).toEqual(["open", "check", "close"]);
		expect(f.calls[0]!.args).toMatchObject({ channel: "chrome", dir: join("C:\\R\\browser", "shop") });
		expect(m.list()[0]).toMatchObject({ state: "signed-in", open: false });
	});

	it("an agent action on a signed-out site stops and says to ask the owner", async () => {
		const f = fakes({ signedOut: true });
		const m = createBrowserManager(f.deps);
		await expect(m.act("shop", "snapshot", { maxChars: 100 })).rejects.toThrow(/not signed in to Shop/);
		expect(f.rows.get("shop")?.state).toBe("signed-out");
		expect(m.openCount().sessions).toBe(0);
	});

	it("refuses other sites, goes back when a click leaves the site, and spaces actions", async () => {
		const f = fakes({ pageUrl: "https://evil.example/x" });
		const m = createBrowserManager(f.deps);
		await expect(m.act("shop", "goto", { url: "https://evil.example/" })).rejects.toThrow(/not on Shop/);
		expect(f.hosts()).toBe(0);
		await m.act("shop", "goto", { url: "https://www.shop.example/a" });
		await expect(m.act("shop", "click", { ref: "e2", name: "Out" })).rejects.toThrow(/another site \(evil\.example\)/);
		expect(f.calls.at(-1)).toEqual({ op: "goto", args: { url: SITE.checkUrl } });
		expect(f.slept.some((x) => x > 0)).toBe(true);
	});

	it("a profile still in use is not opened twice; Stop all closes agent browsers", async () => {
		const f = fakes();
		const m = createBrowserManager(f.deps);
		f.setBusy(true);
		await expect(m.act("shop", "snapshot", { maxChars: 100 })).rejects.toThrow(/still open/);
		f.setBusy(false);
		await m.act("shop", "snapshot", { maxChars: 100 });
		expect(m.openCount().sessions).toBe(1);
		expect(m.closeAll()).toBe(1);
		expect(m.openCount().sessions).toBe(0);
		expect(f.calls.at(-1)?.op).toBe("close");
	});

	it("each site opens its own saved profile, in its own browser host", async () => {
		const other: SiteDef = { ...SITE, id: "market", name: "Market", origin: "https://market.example", hosts: [], checkUrl: "https://market.example/me" };
		const f = fakes({ sites: [SITE, other] });
		const m = createBrowserManager(f.deps);
		await m.act("shop", "snapshot", { maxChars: 100 });
		await m.act("market", "snapshot", { maxChars: 100 });
		expect(f.opened).toEqual([join("C:\\R\\browser", "shop"), join("C:\\R\\browser", "market")]);
		expect(f.hosts()).toBe(2);
		expect(m.openCount().sessions).toBe(2);
		// A page of one site is refused on the other.
		await expect(m.act("market", "goto", { url: "https://www.shop.example/" })).rejects.toThrow(/not on Market/);
	});

	it("sign-in waits for an agent's browser on the profile to close, and refuses while it is still open", async () => {
		const f = fakes();
		const m = createBrowserManager(f.deps);
		await m.act("shop", "snapshot", { maxChars: 100 });
		f.setBusy(true);
		await expect(m.signIn("shop")).rejects.toThrow(/still open/);
		expect(f.chromes).toHaveLength(0);
		expect(m.openCount().sessions).toBe(0); // the agent's browser was asked to close first
		f.setBusy(false);
		await m.signIn("shop");
		expect(f.chromes).toHaveLength(1);
	});

	it("after the browser closed (a slow yes), the next action goes back to the last page first", async () => {
		const f = fakes();
		const m = createBrowserManager(f.deps);
		await m.act("shop", "goto", { url: "https://www.shop.example/draft/7" });
		m.closeAll();
		f.calls.length = 0;
		await m.act("shop", "click", { ref: "e4", name: "Save" });
		expect(f.calls.map((c) => c.op)).toEqual(["open", "check", "goto", "inspect", "click", "where", "inspect"]);
		expect(f.calls[2]!.args).toEqual({ url: "https://www.shop.example/draft/7" });
	});

	it("no Chrome or Edge: the install guidance", async () => {
		const f = fakes({ noBrowser: true });
		const m = createBrowserManager(f.deps);
		await expect(m.signIn("shop")).rejects.toThrow(NO_BROWSER);
		await expect(m.act("shop", "snapshot", { maxChars: 100 })).rejects.toThrow(NO_BROWSER);
	});
});

describe("profiles are secrets (TASK-125)", () => {
	it("the profile folder is outside data/ (backups copy only the database)", () => {
		const f = folderLayout("C:\\R");
		expect(f.browser).toBe(join("C:\\R", "browser"));
		expect(f.browser.startsWith(f.data)).toBe(false);
		expect(f.browser.startsWith(f.backups)).toBe(false);
		expect(f.browser.startsWith(f.logs)).toBe(false);
	});
});

describe("page tools (TASK-119)", () => {
	it("are only there with a browser, names pass the payment-name rule, click and type ask the owner", () => {
		const none = builtInTools({ mode: () => "off", readSkill: async () => "" }).map((d) => d.name);
		for (const n of BROWSER_TOOLS) expect(none).not.toContain(n);
		const tools = builtInTools({ mode: () => "off", readSkill: async () => "", useBrowser: async () => null });
		const mine = tools.filter((d) => (BROWSER_TOOLS as readonly string[]).includes(d.name));
		expect(mine.map((d) => d.name)).toEqual([...BROWSER_TOOLS]);
		for (const d of mine) expect(d.name).not.toMatch(/qr|pay|raast|iban|wallet|transfer/);
		expect(Object.fromEntries(mine.map((d) => [d.name, d.approval]))).toEqual({ browser_open: "none", browser_snapshot: "none", browser_click: "owner", browser_type: "owner", browser_screenshot: "none" });
		for (const d of mine.filter((x) => x.name !== "browser_screenshot")) expect(d.untrustedOutput).toBeTruthy();
	});
});

/* ---------- Epic 6B: domain lists, stops, hand-off ---------- */

/** Real short waits for the hand-off watcher (a fake sleep that returns at once would loop without end). A 60 s poll never fires. */
const tick = (ms: number) => (ms >= 60_000 ? new Promise<void>(() => {}) : new Promise<void>((r) => setTimeout(r, 2)));

const CLEAN: PageSignals = { url: "https://www.shop.example/dash", status: 200, title: "Dashboard", text: "your orders and messages are here today", passwordField: false, otpField: false, paymentField: false, frames: [], controls: 8 };
const pg = (p: Partial<PageSignals>): PageSignals => ({ ...CLEAN, ...p });

describe("domain lists (TASK-122)", () => {
	it("host patterns: exact and *.domain; nothing else", () => {
		const s = { ...SITE, hosts: ["*.shopcdn.example", "pay-help.example"] };
		expect(onSite("https://a.b.shopcdn.example/x", s)).toBe(true);
		expect(onSite("https://shopcdn.example/x", s)).toBe(true);
		expect(onSite("https://evilshopcdn.example/x", s)).toBe(false);
		expect(onSite("https://pay-help.example/", s)).toBe(true);
		expect(onSite("https://x.pay-help.example/", s)).toBe(false);
	});

	it("a run may use only its task's sites; page text cannot add one", async () => {
		const f = fakes({ sites: [SITE, { ...SITE, id: "other", name: "Other", origin: "https://other.example", hosts: [] }] });
		const m = createBrowserManager(f.deps);
		await expect(m.act("other", "snapshot", { maxChars: 100 }, { runId: "r1", sites: ["shop"] })).rejects.toThrow(/only shop.*"other" is not on its list/);
		await expect(m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1", sites: [] })).rejects.toThrow(/no website/);
		expect(f.calls).toHaveLength(0); // nothing opened
	});

	it("navigation off the list is refused: by address, and by the browser when a page jumps", async () => {
		const f = fakes();
		const m = createBrowserManager(f.deps);
		await expect(m.act("shop", "goto", { url: "https://evil.example/" })).rejects.toThrow(/not on Shop's list/);
		expect(f.calls).toHaveLength(0);
		await m.act("shop", "goto", { url: "https://www.shop.example/a" });
		const open = f.calls.find((c) => c.op === "open")!.args as { site: { origin: string; hosts: string[] } };
		expect(open.site).toEqual({ origin: SITE.origin, hosts: SITE.hosts, devOnly: false }); // the browser holds the list too
		f.page.refused.push("evil.example");
		await expect(m.act("shop", "click", { ref: "e1", name: "Read more" })).rejects.toThrow(/tried to open evil\.example.*Rozi stopped it/);
	});
});

describe("stops (TASK-123)", () => {
	const cases: [string, Partial<PageSignals>, string][] = [
		["login", { url: "https://www.shop.example/login", passwordField: true }, "login"],
		["captcha frame", { frames: ["https://www.google.com/recaptcha/api2/anchor?k=1"] }, "captcha"],
		["captcha text", { text: "please verify you are human to go on" }, "captcha"],
		["2FA field", { otpField: true }, "2fa"],
		["2FA text", { text: "enter the 6-digit code we sent to your phone" }, "2fa"],
		["ID", { text: "to go on, verify your identity with a passport" }, "id"],
		["tax", { text: "complete the w-8ben tax form before payouts" }, "tax"],
		["bank page", { url: "https://www.shop.example/payouts/setup" }, "bank"],
		["card field", { paymentField: true }, "card"],
		["purchase", { url: "https://www.shop.example/checkout" }, "purchase"],
		["unclear: error page", { url: "chrome-error://chromewebdata/", status: null }, "unclear"],
		["unclear: 500", { status: 502 }, "unclear"],
		["unclear: empty", { text: "", controls: 0 }, "unclear"],
		["block: 429", { status: 429 }, "blocked"],
		["block: text", { text: "sorry, we detected unusual traffic from your network" }, "blocked"],
	];
	for (const [name, p, kind] of cases) it(`${name} → ${kind}`, () => expect(classifyPage(pg(p))?.kind).toBe(kind));

	it("a normal page and menu words do not stop; a site's own pattern does", () => {
		expect(classifyPage(CLEAN)).toBeNull();
		expect(classifyPage(pg({ text: "menu: payouts, payment methods, billing, help. your gigs are listed below" }))).toBeNull();
		expect(classifyPage(pg({ url: "https://www.shop.example/settings/danger" }), { blockedPaths: ["^/settings/danger"] })?.kind).toBe("site-page");
		expect(classifyPage(pg({}), { blockedPaths: ["(bad"] })).toBeNull(); // a bad pattern never blocks
	});

	it("purchase names: buy, pay, subscribe stop; save and publish do not", () => {
		for (const n of ["Buy now", "Pay $5", "Place order", "Subscribe", "Upgrade to Pro", "Checkout"]) expect(PURCHASE_NAME.test(n), n).toBe(true);
		for (const n of ["Save draft", "Publish", "Send message", "Payment history", "Display"]) expect(PURCHASE_NAME.test(n), n).toBe(false);
	});

	it("each case stops the agent and hands the page to the owner (cancel ends it)", async () => {
		for (const [, p, kind] of cases.filter((c) => c[2] !== "blocked")) {
			const f = fakes();
			const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1 });
			f.page.signals = pg(p);
			const act = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1", agent: "Writer" });
			await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
			expect(m.handoffs()[0]).toMatchObject({ kind, site: "shop", runId: "r1", agent: "Writer" });
			expect(f.calls.some((c) => c.op === "show" && (c.args as { front: boolean }).front)).toBe(true);
			await m.answerHandoff(m.handoffs()[0]!.id, "cannot", "no time");
			await expect(act).rejects.toThrow(/could not do it: no time/);
			expect(m.handoffs()).toHaveLength(0);
		}
	});

	it("a purchase click stops before the click; a card field refuses typing", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1 });
		const act = m.act("shop", "click", { ref: "e4", name: "Buy now" }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		expect(m.handoffs()[0]!.kind).toBe("purchase");
		expect(f.calls.map((c) => c.op)).not.toContain("click");
		await m.answerHandoff(m.handoffs()[0]!.id, "cannot", null);
		await expect(act).rejects.toThrow();
		f.page.typeError = 'STOP:card:"Card number" is a card or bank field. Agents never type in one.';
		const t = m.act("shop", "type", { ref: "e5", name: "Card number", text: "4111" }, { runId: "r1" });
		await new Promise((r) => setTimeout(r, 50)); // the watcher looks many times: the page looks clear, yet it waits
		expect(m.handoffs()).toHaveLength(1);
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		expect(m.handoffs()[0]).toMatchObject({ kind: "card", reason: expect.stringMatching(/Card number/) });
		await m.answerHandoff(m.handoffs()[0]!.id, "cannot", null);
		await expect(t).rejects.toThrow();
		// The owner presses Buy in the window: the page goes on to a new address, and the run goes on.
		const b = m.act("shop", "click", { ref: "e4", name: "Buy now" }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		f.page.signals = { url: "https://www.shop.example/thanks" };
		await expect(b).resolves.toMatchObject({ handedOver: expect.stringMatching(/a purchase/) });
	});

	it("a block is a stop signal: no hand-off wait, and the site stays stopped until the owner checks it", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1 });
		f.page.signals = { status: 403 };
		await expect(m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1" })).rejects.toThrow(/STOP: Shop blocked Rozi.*do not try again/);
		expect(m.handoffs()[0]!.kind).toBe("blocked"); // the owner sees a card
		f.page.signals = {};
		await expect(m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r2" })).rejects.toThrow(/blocked Rozi earlier/);
		await m.answerHandoff(m.handoffs()[0]!.id, "done", null);
		expect(m.handoffs()).toHaveLength(0); // the card closes
		await m.check("shop");
		await m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r3" }); // goes on (the fake snapshot value is null)
	});
});

describe("hand-off (TASK-124)", () => {
	it("a captcha pauses; Done while the captcha is still there keeps waiting; after the owner clears it the run goes on", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 60_000 });
		f.page.signals = { frames: ["https://www.google.com/recaptcha/api2/anchor"] };
		const act = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1", agent: "Writer" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		const id = m.handoffs()[0]!.id;
		await expect(m.answerHandoff(id, "done", null)).rejects.toThrow(/still shows a captcha/);
		expect(m.handoffs()).toHaveLength(1);
		f.page.signals = {}; // the owner solved it
		await m.answerHandoff(id, "done", "solved it");
		const r = (await act) as { handedOver: string };
		expect(r.handedOver).toMatch(/owner finished it.*solved it.*take a new snapshot/);
		expect(f.calls.filter((c) => c.op === "show").map((c) => (c.args as { front: boolean }).front)).toEqual([true, false]);
	});

	it("resumes by itself when the page changes and the stop is gone", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1 });
		f.page.signals = { otpField: true };
		const act = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		f.page.signals = {};
		await expect(act).resolves.toMatchObject({ handedOver: expect.stringMatching(/two-step/) });
		expect(m.handoffs()).toHaveLength(0);
	});

	it("Cancel ends the run; Stop all ends every wait; too long ends it", async () => {
		const f = fakes();
		const cancelled: string[] = [];
		let t = 0;
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1, now: () => t, maxWaitMs: 1000, cancelRun: (r) => void cancelled.push(r) });
		f.page.signals = { passwordField: true };
		const a = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		await m.answerHandoff(m.handoffs()[0]!.id, "cancel", null);
		await expect(a).rejects.toThrow(/cancelled/);
		expect(cancelled).toEqual(["r1"]);
		const b = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r2" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		m.closeAll();
		await expect(b).rejects.toThrow(/Stop all/);
		const c = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r3" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		t = 5000;
		await expect(c).rejects.toThrow(/did not finish in/);
	});
});

describe("review fixes (Epic 6B)", () => {
	it("menu and footer words, and an invisible captcha badge, do not stop; a payment company's card frame does", () => {
		expect(classifyPage(pg({ text: "settings: two-factor authentication, tax information, kyc, protected by recaptcha. your gigs are below" }))).toBeNull();
		expect(classifyPage(pg({ frames: ["https://www.google.com/recaptcha/api2/anchor?ar=1&k=x&size=invisible"] }))).toBeNull();
		expect(classifyPage(pg({ frames: ["https://js.stripe.com/v3/elements-inner-card.html"] }))?.kind).toBe("card");
	});

	it("snapshot and screenshot tools pass a hand-off through (no snapshot, no picture of the stop page)", async () => {
		const handedOver = { url: "https://www.shop.example/a", title: "t", handedOver: "the owner finished it" };
		const tools = builtInTools({ mode: () => "off", readSkill: async () => "", useBrowser: async () => handedOver });
		const snap = tools.find((d) => d.name === "browser_snapshot")!;
		expect(await snap.handler({ site: "shop" } as never, {} as never)).toEqual(handedOver);
		const shot = tools.find((d) => d.name === "browser_screenshot")!;
		expect(await shot.handler({ site: "shop", path: "a.png" } as never, { workdir: "C:\nowhere" } as never)).toMatchObject({ saved: null, handedOver: "the owner finished it" });
	});

	it("Done while the page shows another stop: the card changes to it and keeps waiting", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 60_000 });
		f.page.signals = { passwordField: true };
		const act = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		f.page.signals = { otpField: true }; // the sign-in led to a code page
		await expect(m.answerHandoff(m.handoffs()[0]!.id, "done", null)).rejects.toThrow(/now shows a two-step/);
		expect(m.handoffs()[0]!.kind).toBe("2fa");
		f.page.signals = {};
		await m.answerHandoff(m.handoffs()[0]!.id, "done", null);
		await expect(act).resolves.toMatchObject({ handedOver: expect.any(String) });
		// The guard is off while the owner works, and on again after.
		const g = f.calls.filter((c) => c.op === "guard").map((c) => (c.args as { on: boolean }).on);
		expect(g).toEqual([false, true]);
	});

	it("a click on a page that turned into a stop is not done: the owner gets it first", async () => {
		const f = fakes();
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 60_000 });
		await m.act("shop", "goto", { url: "https://www.shop.example/a" });
		f.page.signals = { frames: ["https://www.google.com/recaptcha/api2/bframe"] };
		const act = m.act("shop", "click", { ref: "e1", name: "Save" }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		expect(f.calls.map((c) => c.op)).not.toContain("click");
		await m.answerHandoff(m.handoffs()[0]!.id, "cannot", null);
		await expect(act).rejects.toThrow();
	});

	it("a run that ended another way closes its hand-off and frees the site", async () => {
		const f = fakes();
		let active = true;
		const m = createBrowserManager({ ...f.deps, sleep: tick, pollMs: 1, runActive: () => active });
		f.page.signals = { passwordField: true };
		const act = m.act("shop", "snapshot", { maxChars: 100 }, { runId: "r1" });
		await vi.waitFor(() => expect(m.handoffs()).toHaveLength(1));
		active = false;
		await expect(act).rejects.toThrow(/no longer active/);
		expect(m.handoffs()).toHaveLength(0);
	});
});
