import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createWays } from "../src/main/ways/ways";
import { wayTestSource } from "../src/main/approvals/sources";
import { countryGate, WaySeed, type GateSettings } from "../src/shared/ways/catalog";
import { QuickGateInput, quickGate } from "../src/shared/ways/quick-gate";
import { compareRules, type RuleFacts } from "../src/shared/ways/recheck";
import { SEED_WAYS } from "../src/shared/ways/seed";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const NOW = new Date("2026-12-02T06:00:00.000Z");
async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const ways = createWays({ getDb: () => d, now: () => NOW });
	return { d, ways };
}

const PK_OFF: GateSettings = { country: "PK", payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false };
const PK_ON: GateSettings = { ...PK_OFF, payout: { ...PK_OFF.payout, payoneer: true } };
const byId = (id: string) => SEED_WAYS.find((w) => w.id === id)!;

describe("Ways catalog schema (TASK-105)", () => {
	it("stores a way with its country rows and reads it back", async () => {
		const { ways } = await setup();
		expect(ways.seed([byId("freelancer")])).toBe(1);
		const w = ways.get("freelancer")!;
		expect(w).toMatchObject({ name: "Freelancer.com quick small fixes", category: "ranked", botPolicy: "paste", enabled: false, source: "seed" });
		expect(w.countries).toEqual([expect.objectContaining({ country: "PK", status: "reported", methods: ["localBank"], evidenceUrl: null, checkedOn: "2026-10-31" })]);
		expect(w.humanSteps.length).toBeGreaterThan(0);
		expect(w.facts).toMatchObject({ payoutMinimum: 50 });
	});

	it("refuses bad rows: unknown status, an empty reason, verified with no link, a new way that starts on", async () => {
		const { d, ways } = await setup();
		ways.seed([byId("upwork")]);
		const t = NOW.toISOString();
		const ins = (status: string, reason: string, url: string | null) => () =>
			d.prepare("INSERT INTO way_countries (way_id, country, status, methods, evidence_url, reason, created_at, updated_at) VALUES ('upwork', 'IN', ?, '[]', ?, ?, ?, ?)").run(status, url, reason, t, t);
		expect(ins("maybe", "x", null)).toThrow(/CHECK/);
		expect(ins("reported", "  ", null)).toThrow(/CHECK/);
		expect(ins("verified", "x", null)).toThrow(/CHECK/);
		expect(ins("verified", "x", "http://example.com")).toThrow(/CHECK/);
		expect(ins("verified", "x", "https://example.com/payouts")).not.toThrow();
		expect(() =>
			d.prepare("INSERT INTO ways (id, name, category, summary, ai_policy, bot_policy, enabled, source, created_at, updated_at) VALUES ('x-1', 'X', 'ranked', 's', 'unknown', 'unknown', 1, 'owner', ?, ?)").run(t, t),
		).toThrow(/starts off/);
		expect(() => d.prepare("INSERT INTO ways (id, name, category, summary, ai_policy, bot_policy, source, created_at, updated_at) VALUES ('Bad Id', 'X', 'ranked', 's', 'unknown', 'unknown', 'owner', ?, ?)").run(t, t)).toThrow(/CHECK/);
	});

	it("the database refuses to turn on a blocked, test-needed or hidden way, and turns a way off when its route goes", async () => {
		const { d, ways } = await setup();
		ways.seed(SEED_WAYS);
		const on = (id: string) => () => d.prepare("UPDATE ways SET enabled = 1 WHERE id = ?").run(id);
		expect(on("textbroker")).toThrow(/verified or reported/);
		expect(on("workchest")).toThrow(/verified or reported/);
		expect(on("whop")).toThrow(/verified or reported/);
		expect(on("upwork")).not.toThrow();
		expect(() => d.prepare("UPDATE ways SET hidden = 1 WHERE id = 'upwork'").run()).toThrow(/verified or reported/);
		d.prepare("UPDATE way_countries SET status = 'blocked', updated_at = 'x' WHERE way_id = 'upwork'").run();
		expect(ways.get("upwork")!.enabled).toBe(false);
		on("local-cv")();
		d.prepare("DELETE FROM way_countries WHERE way_id = 'local-cv'").run();
		expect(ways.get("local-cv")!.enabled).toBe(false);
	});

	it("seed is safe to run again: nothing doubles, and the owner's switch survives", async () => {
		const { ways } = await setup();
		expect(ways.seed(SEED_WAYS)).toBe(SEED_WAYS.length);
		ways.setEnabled("local-cv", true, PK_OFF);
		expect(ways.seed(SEED_WAYS)).toBe(0);
		expect(ways.list(PK_OFF)).toHaveLength(SEED_WAYS.length);
		expect(ways.get("local-cv")!.enabled).toBe(true);
	});
});

describe("Seed from PLAN section 3 (TASK-106)", () => {
	// The names under each heading of PLAN section 3, written out by hand so a missing seed way fails here.
	const PLAN_NAMES: Record<string, string[]> = {
		ranked: ["Local CV and cover letters", "Local English-Urdu translation", "Shop social posts with Urdu captions", "Local text-and-template flyers", "Upwork small fixed jobs", "Freelancer.com quick small fixes", "Lemon Squeezy small products", "Gumroad small products"],
		moreLocal: ["Excel stock, udhaar, invoice sheets", "Menus and price lists", "Worksheets and exam papers", "Google Business Profile setup", "WhatsApp Business app setup", "Subtitles and Urdu copy", "Property listings", "Personal statement editing", "Simple shop website"],
		aiImages: ["Local logos", "Flyers or posts with AI images"],
		longTerm: ["Amazon KDP"],
		testOnly: ["WorkChest", "Polar", "Framer Marketplace with Polar checkout", "Notion Marketplace", "Fourthwall", "Topcoder"],
		off: ["Microsoft Store", "Paddle", "YouTube", "AdSense"],
		payoneer: ["Fiverr", "Etsy", "Adobe Stock", "Freepik", "Spring", "itch.io", "PeoplePerHour"],
		hidden: ["Whop", "Apify", "Guru", "Algora", "Superteam", "Contra", "Creative Market", "Payhip", "Sellfy", "Selar", "PromptBase", "Canva Creator"],
		blocked: ["Dodo", "Podia", "SendOwl", "GitHub Sponsors", "Mercor", "Remotasks", "DataAnnotation", "Shutterstock", "Envato", "Medium paywall", "Redbubble", "Ko-fi", "Substack", "TikTok rewards", "99designs", "Replit Bounties"],
		humanOnly: ["Clickworker", "Appen", "Prolific"],
		aiMarket: ["MCPize", "Poe", "Zyla", "Dify plugins", "dealwork.ai", "Salesforce", "AWS", "Smithery", "Make", "Replicate", "Hugging Face", "Outlier", "Mindrift", "Alignerr", "Handshake", "Toloka", "Sapien", "Virtuals ACP", "x402", "ClawGig", "Fetch.ai", "Olas", "n8n paid templates", "Claude skill stores"],
		failed: ["Textbroker", "freeCodeCamp", "Gengo", "Rev", "DigitalOcean", "Google Play Books", "Draft2Digital", "Chrome Web Store", "Buy Me a Coffee", "Microworkers", "Chegg", "Studypool", "JustAnswer", "Kaggle", "Zindi", "Devpost"],
		slow: ["Affiliate programs", "Faceless channels", "Print on demand", "Dropshipping", "Hostinger"],
		unchecked: ["iWriter", "WriterAccess", "Smartling", "Unbabel", "ProZ", "GoTranscript", "TranscribeMe", "Codeable", "Arc", "Webflow", "Figma", "Shopify", "TemplateMonster", "Workana", "Truelancer", "Kwork"],
		training: ["DigiSkills"],
	};
	const all = Object.values(PLAN_NAMES).flat();
	// PLAN.md is private (not in the public repo). The section 3 check runs only where the file is.
	const planPath = join(__dirname, "..", "..", "PLAN.md");
	const section3 = (() => {
		if (!existsSync(planPath)) return null;
		const plan = readFileSync(planPath, "utf8");
		return plan.slice(plan.indexOf("## 3. Earning ways"), plan.indexOf("## 4. Agents")).toLowerCase();
	})();

	it("has every way named in section 3, and nothing else", () => {
		const names = SEED_WAYS.map((w) => w.name);
		expect(new Set(names).size).toBe(names.length);
		expect(new Set(SEED_WAYS.map((w) => w.id)).size).toBe(SEED_WAYS.length);
		expect([...names].sort()).toEqual([...all].sort());
		if (section3) for (const n of names) expect(section3, `"${n}" is not in PLAN section 3`).toContain(n.toLowerCase());
	});

	it("every way is valid and has a Pakistan row with a status and a reason", async () => {
		for (const w of SEED_WAYS) {
			expect(() => WaySeed.parse(w), w.id).not.toThrow();
			const pk = w.countries.find((c) => c.country === "PK");
			expect(pk, w.id).toBeDefined();
			expect(pk!.reason.trim().length, w.id).toBeGreaterThan(5);
		}
		const { ways } = await setup();
		expect(ways.seed(SEED_WAYS)).toBe(SEED_WAYS.length);
		// Every way read back from the database has its Pakistan row.
		for (const v of ways.list(PK_OFF)) expect(v.way.countries.map((c) => c.country), v.way.id).toEqual(["PK"]);
	});

	it("gate facts use only quick gate fields, with valid values", () => {
		const keys = Object.keys(QuickGateInput.shape);
		for (const w of SEED_WAYS) {
			for (const k of Object.keys(w.facts)) expect(keys, `${w.id}: "${k}"`).toContain(k);
			expect(() => QuickGateInput.parse(w.facts), w.id).not.toThrow();
		}
		// No online way claims "test-only" unless PLAN calls it that; with no stored link, rule 6 fails.
		for (const id of ["upwork", "freelancer", "lemon-squeezy", "gumroad", "fiverr", "etsy"]) expect(quickGate(byId(id).facts, NOW).failed, id).toContain(6);
	});

	it("statuses follow PLAN: off, long-term, crypto, hidden, human-only and blocked ways cannot be turned on", () => {
		const status = (id: string) => byId(id).countries[0]!.status;
		for (const id of ["amazon-kdp", "microsoft-store", "paddle", "youtube", "adsense", "virtuals-acp", "x402", "olas", "clickworker", "outlier", "dodo", "kwork", "digiskills"]) expect(status(id), id).toBe("blocked");
		for (const id of ["workchest", "polar", "notion-marketplace", "adobe-stock", "n8n-templates"]) expect(status(id), id).toBe("test-needed");
		for (const id of ["local-cv", "upwork", "freelancer", "gumroad", "fiverr", "etsy"]) expect(status(id), id).toBe("reported");
		expect(SEED_WAYS.filter((w) => w.category === "hidden").every((w) => w.hidden)).toBe(true);
		expect(SEED_WAYS.some((w) => w.countries.some((c) => c.status === "verified"))).toBe(false);
		expect(byId("amazon-kdp").countries[0]!.reason).toMatch(/60-95 days/);
		expect(byId("virtuals-acp").countries[0]!.reason).toMatch(/legal review/);
	});
});

describe("Country and payout gate (TASK-107)", () => {
	it("Pakistan with Payoneer off hides Fiverr and Etsy; Upwork and the local ways still show", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		const shown = (s: GateSettings) => new Set(ways.list(s).filter((v) => v.gate.shows).map((v) => v.way.id));
		const off = shown(PK_OFF);
		expect(off.has("fiverr")).toBe(false);
		expect(off.has("etsy")).toBe(false);
		expect(ways.view("fiverr", PK_OFF).gate.reason).toMatch(/Payoneer/);
		for (const id of ["upwork", "freelancer", "gumroad", "local-cv", "shop-website", "workchest"]) expect(off.has(id), id).toBe(true);
		// TASK-011: Lemon Squeezy is closing (no sign-ups, sales stop 2027-03-31) and is blocked for Pakistan.
		expect(off.has("lemon-squeezy")).toBe(false);
		expect(ways.view("lemon-squeezy", PK_OFF).gate.reason).toMatch(/March 31, 2027/);
		const on = shown(PK_ON);
		expect(on.has("fiverr")).toBe(true);
		expect(on.has("etsy")).toBe(true);
		expect(on.has("adobe-stock")).toBe(true);
	});

	it("denies by default: no country, another country, blocked, hidden, AI images off, no method on", () => {
		const local = byId("local-cv");
		expect(countryGate(local, { ...PK_OFF, country: null })).toMatchObject({ shows: false, reason: expect.stringMatching(/country/) });
		expect(countryGate(local, { ...PK_OFF, country: "IN" })).toMatchObject({ shows: false, reason: "No payout for IN is known." });
		expect(countryGate(byId("textbroker"), PK_ON)).toMatchObject({ shows: false, status: "blocked", reason: "Fails: AI banned." });
		expect(countryGate({ ...local, hidden: true }, PK_OFF).shows).toBe(false);
		expect(countryGate(byId("local-logos"), PK_OFF)).toMatchObject({ shows: false, reason: expect.stringMatching(/AI image/) });
		expect(countryGate(byId("local-logos"), { ...PK_OFF, aiImages: true }).shows).toBe(true);
		expect(countryGate(local, { ...PK_OFF, payout: { localBank: false, mobileWallet: false, payoneer: true } })).toMatchObject({ shows: false, reason: expect.stringMatching(/Local bank or Mobile wallet/) });
		expect(countryGate(local, { ...PK_OFF, payout: { localBank: false, mobileWallet: true, payoneer: false } })).toMatchObject({ shows: true, methods: ["mobileWallet"] });
		expect(countryGate(byId("n8n-templates"), PK_ON)).toMatchObject({ shows: false, reason: "No payout method is known." });
	});

	it("only verified and reported ways can be turned on, for the owner's own country", async () => {
		const { d, ways } = await setup();
		ways.seed(SEED_WAYS);
		expect(ways.setEnabled("upwork", true, PK_OFF).gate.active).toBe(true);
		expect(() => ways.setEnabled("workchest", true, PK_OFF)).toThrow(/Test it with a real account first/);
		expect(() => ways.setEnabled("fiverr", true, PK_OFF)).toThrow(/Payoneer/);
		expect(() => ways.setEnabled("textbroker", true, PK_ON)).toThrow(/AI banned/);
		// Reported for another country but blocked for Pakistan: the owner in Pakistan cannot turn it on.
		const t = NOW.toISOString();
		d.prepare("INSERT INTO way_countries (way_id, country, status, methods, reason, created_at, updated_at) VALUES ('textbroker', 'US', 'reported', '[\"localBank\"]', 'x', ?, ?)").run(t, t);
		expect(() => ways.setEnabled("textbroker", true, PK_OFF)).toThrow(/AI banned/);
		// A way that was on stops running when Payoneer is turned off again.
		ways.setEnabled("fiverr", true, PK_ON);
		expect(ways.view("fiverr", PK_ON).gate.active).toBe(true);
		expect(ways.view("fiverr", PK_OFF).gate.active).toBe(false);
	});

	it("test-needed makes an owner task; the owner's answer sets the status", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		expect(ways.view("workchest", PK_OFF).gate).toMatchObject({ shows: true, needsTest: true, canEnable: false });
		expect(() => ways.requestTest("upwork", PK_OFF)).toThrow(/does not need a test/);
		expect(() => ways.requestTest("adobe-stock", PK_OFF)).toThrow(/Payoneer/);
		ways.requestTest("workchest", PK_OFF);
		ways.requestTest("polar", PK_OFF);
		expect(ways.testTasks().map((w) => w.id)).toEqual(["polar", "workchest"]);
		const w = ways.answerTest("workchest", "PK", "worked", "First $25 reached Meezan.");
		expect(w.countries[0]).toMatchObject({ status: "reported", checkedOn: "2026-12-02", evidenceNote: "Owner test on 2026-12-02." });
		expect(w.testRequestedAt).toBeNull();
		expect(ways.setEnabled("workchest", true, PK_OFF).gate.active).toBe(true);
		expect(ways.answerTest("polar", "PK", "failed", "Stripe refused the PKR account.").countries[0]!.status).toBe("blocked");
		expect(ways.testTasks()).toEqual([]);
		expect(() => ways.answerTest("polar", "PK", "worked", null)).toThrow(/no open test/);
	});
});

describe("Way test as a Needs You task (TASK-107)", () => {
	it("lists each open test as a Needs You card; Done, Cannot do and Cancel set the status", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		const finished: string[] = [];
		const src = wayTestSource({
			tasks: () => ways.testTasks().map((w) => ({ id: w.id, name: w.name, country: "PK", reason: w.countries[0]!.reason, humanSteps: w.humanSteps, requestedAt: w.testRequestedAt! })),
			answer: (id, c, o, n) => void ways.answerTest(id, c, o, n),
			finished: (ref, o) => void finished.push(`${ref}=${o}`),
		});
		expect(src.list()).toEqual([]);
		ways.requestTest("polar", PK_OFF);
		ways.requestTest("workchest", PK_OFF);
		ways.requestTest("fourthwall", PK_OFF);
		const listed = src.list();
		expect(listed.map((i) => i.id)).toEqual(["way-test:fourthwall:PK", "way-test:polar:PK", "way-test:workchest:PK"]);
		const items = ["polar", "workchest", "fourthwall"].map((id) => listed.find((i) => i.ref === `${id}:PK`)!);
		expect(items[0]).toMatchObject({ kind: "needs_you", title: "Test Polar with a real account", outside: false });
		expect(items[0]!.card!.steps).toContain("Complete Polar's Stripe onboarding with a personal PKR bank account");
		const full = (i: (typeof items)[number]) => ({ ...i, error: null });
		await src.answer(full(items[0]!), "done", "Paid");
		await src.answer(full(items[1]!), "cannot", "Refused");
		await src.answer(full(items[2]!), "cancel", null);
		expect(() => src.answer(full(items[0]!), "yes", null)).toThrow();
		expect(finished).toEqual(["polar:PK=done", "workchest:PK=failed", "fourthwall:PK=stopped"]);
		expect(ways.get("polar")!.countries[0]!.status).toBe("reported");
		expect(ways.get("workchest")!.countries[0]!.status).toBe("blocked");
		expect(ways.get("fourthwall")!.countries[0]!.status).toBe("test-needed");
		expect(src.list()).toEqual([]);
	});
});

describe("Quick earning gate (TASK-110)", () => {
	const PASS: Partial<QuickGateInput> = {
		agentHours: 8,
		humanMinutes: 45,
		payoutDaysWorst: 20,
		payoutMinimum: 50,
		pricePerSale: 10,
		upfrontCost: 0,
		paidExtras: false,
		demandLinks: [
			{ url: "https://www.olx.com.pk/item/cv-1", seenOn: "2026-11-30" },
			{ url: "https://www.olx.com.pk/item/cv-2", seenOn: "2026-12-01" },
			{ url: "https://www.olx.com.pk/item/cv-3", seenOn: "2026-12-02" },
		],
		route: "evidence",
		evidenceUrl: "https://example.com/payouts/pakistan",
		aiRule: "disclose",
		channel: "WhatsApp Status",
		humanAction: "The owner messages 10 known shops",
		killDays: 7,
		killConversations: 10,
	};
	const failed = (over: Partial<QuickGateInput>) => quickGate({ ...PASS, ...over }, NOW).failed;

	it("passes a full idea, and fails all nine rules when nothing is known", () => {
		expect(quickGate(PASS, NOW)).toMatchObject({ passed: true, failed: [] });
		const empty = quickGate({}, NOW);
		expect(empty.passed).toBe(false);
		expect(empty.failed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(empty.rules.map((r) => r.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
	});

	it("rule 1, build: 48 agent hours and 60 human minutes at most", () => {
		expect(failed({ agentHours: 48, humanMinutes: 60 })).toEqual([]);
		expect(failed({ agentHours: 49 })).toEqual([1]);
		expect(failed({ humanMinutes: 61 })).toEqual([1]);
		expect(failed({ agentHours: null })).toEqual([1]);
		expect(quickGate({ ...PASS, agentHours: 20 }, NOW).rules[0]!.note).toMatch(/target 8/);
	});

	it("rule 2, payout: 30 days at most, worst case (KDP fails)", () => {
		expect(failed({ payoutDaysWorst: 30 })).toEqual([]);
		expect(failed({ payoutDaysWorst: 31 })).toEqual([2]);
		expect(failed({ payoutDaysWorst: null })).toEqual([2]);
		expect(quickGate(byId("amazon-kdp").facts, NOW).failed).toContain(2);
	});

	it("rule 3, minimum: reached within 5 sales (Gumroad at $100 fails)", () => {
		expect(failed({ payoutMinimum: 50, pricePerSale: 10 })).toEqual([]);
		expect(failed({ payoutMinimum: 51, pricePerSale: 10 })).toEqual([3]);
		expect(failed({ payoutMinimum: 0, pricePerSale: null })).toEqual([]);
		expect(failed({ pricePerSale: null })).toEqual([3]);
		expect(quickGate(byId("gumroad").facts, NOW).failed).toContain(3);
		expect(quickGate(byId("freelancer").facts, NOW).failed).not.toContain(3);
	});

	it("rule 4, cost: $0 upfront, no paid boosts or Connects", () => {
		expect(failed({ upfrontCost: 1 })).toEqual([4]);
		expect(failed({ paidExtras: true })).toEqual([4]);
		expect(failed({ upfrontCost: null })).toEqual([4]);
		expect(quickGate(byId("etsy").facts, NOW).failed).toContain(4);
	});

	it("rule 5, demand: a named buyer, or 3 live listings seen in the last 7 days", () => {
		const links = PASS.demandLinks!;
		expect(failed({ demandLinks: links.slice(0, 2) })).toEqual([5]);
		expect(failed({ demandLinks: [...links.slice(0, 2), { ...links[0]! }] })).toEqual([5]);
		expect(failed({ demandLinks: [...links.slice(0, 2), { url: "https://x.pk/a", seenOn: "2026-11-25" }] })).toEqual([]);
		expect(failed({ demandLinks: [...links.slice(0, 2), { url: "https://x.pk/a", seenOn: "2026-11-24" }] })).toEqual([5]);
		expect(failed({ demandLinks: [...links.slice(0, 2), { url: "https://x.pk/a", seenOn: "2026-12-05" }] })).toEqual([5]);
		expect(failed({ demandLinks: [...links.slice(0, 2), { url: "not a link", seenOn: "2026-12-01" }] })).toEqual([5]);
		expect(failed({ demandLinks: [], namedBuyer: "Ali's bakery, Saddar" })).toEqual([]);
	});

	it("rule 6, route: official evidence with an https link, or test-only; none is blocked", () => {
		expect(failed({ route: "none" })).toEqual([6]);
		expect(failed({ route: "evidence", evidenceUrl: null })).toEqual([6]);
		expect(failed({ route: "evidence", evidenceUrl: "http://example.com/payouts" })).toEqual([6]);
		expect(failed({ route: "test-only", evidenceUrl: null })).toEqual([]);
	});

	it("rule 7, rules: the AI rule is known and allows the work", () => {
		expect(failed({ aiRule: "allowed" })).toEqual([]);
		expect(failed({ aiRule: "unknown" })).toEqual([7]);
		expect(failed({ aiRule: "banned" })).toEqual([7]);
	});

	it("rule 8, distribution: a named channel and a named human action", () => {
		expect(failed({ channel: null })).toEqual([8]);
		expect(failed({ channel: "   " })).toEqual([8]);
		expect(failed({ humanAction: null })).toEqual([8]);
	});

	it("rule 9, kill rule: stop after 7 days or 10 conversations at most", () => {
		expect(failed({ killDays: 5, killConversations: 8 })).toEqual([]);
		expect(failed({ killDays: 8 })).toEqual([9]);
		expect(failed({ killConversations: 11 })).toEqual([9]);
		expect(failed({ killDays: null })).toEqual([9]);
	});

	it("no seed way passes the quick gate today (each needs facts the owner must still bring)", () => {
		expect(SEED_WAYS.filter((w) => quickGate({ ...w.facts, aiRule: w.aiPolicy, needsAiImages: w.needsAiImages, aiImagesOn: true }, NOW).passed)).toEqual([]);
	});

	it("the local seed ways fail only on facts the owner must still bring (build time and demand)", () => {
		expect(quickGate(byId("local-cv").facts, NOW).failed).toEqual([1, 5]);
	});
});

describe("Earning Ways controls (TASK-111)", () => {
	it("enable, disable, pause, resume, retire and bring back; only an active way that is on runs", async () => {
		const { d, ways } = await setup();
		ways.seed(SEED_WAYS);
		const a = (id: string) => ways.view(id, PK_OFF).gate.active;
		ways.setEnabled("upwork", true, PK_OFF);
		expect(a("upwork")).toBe(true);
		expect(ways.get("upwork")!.enabledAt).toBe(NOW.toISOString());
		ways.setPaused("upwork", true, null, PK_OFF);
		expect(ways.get("upwork")).toMatchObject({ enabled: true, state: "paused", stateReason: "Paused by you." });
		expect(a("upwork")).toBe(false);
		ways.setPaused("upwork", false, null, PK_OFF);
		expect(a("upwork")).toBe(true);
		ways.setEnabled("upwork", false, PK_OFF);
		expect(a("upwork")).toBe(false);
		ways.setEnabled("upwork", true, PK_OFF);
		ways.setRetired("upwork", true, "Earned nothing in 7 days.", PK_OFF);
		expect(ways.get("upwork")).toMatchObject({ enabled: false, state: "retired", stateReason: "Earned nothing in 7 days." });
		expect(() => ways.setEnabled("upwork", true, PK_OFF)).toThrow(/retired/);
		expect(() => ways.setPaused("upwork", true, null, PK_OFF)).toThrow(/retired/);
		expect(() => d.prepare("UPDATE ways SET enabled = 1 WHERE id = 'upwork'").run()).toThrow(/retired way cannot be on/);
		// The seed never brings a retired way back.
		expect(ways.seed(SEED_WAYS)).toBe(0);
		expect(ways.get("upwork")!.state).toBe("retired");
		ways.setRetired("upwork", false, null, PK_OFF);
		expect(ways.get("upwork")).toMatchObject({ enabled: false, state: "active", stateReason: null });
		expect(ways.setEnabled("upwork", true, PK_OFF).gate.active).toBe(true);
	});

	it("the quick gate result follows the AI image setting", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		expect(ways.view("local-logos", PK_OFF).quick.rules[0]!.note).toMatch(/AI image generation is off/);
		expect(ways.view("local-logos", { ...PK_OFF, aiImages: true }).quick.rules[0]!.note).not.toMatch(/AI image/);
	});
});

describe("Payout readiness (TASK-112)", () => {
	it("each enabled way lists what is left; ticking every step makes it ready", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		let v = ways.setEnabled("freelancer", true, PK_OFF);
		expect(v.readiness.items.map((i) => [i.kind, i.done])).toEqual([["auto", true], ["auto", true], ["step", false], ["step", false], ["step", false]]);
		expect(v.readiness).toMatchObject({ ready: false, left: 3 });
		for (const step of byId("freelancer").humanSteps) v = ways.tickStep("freelancer", step, true, PK_OFF);
		expect(v.readiness).toMatchObject({ ready: true, left: 0 });
		expect(v.readiness.items[2]!.at).toBe("2026-12-02");
		v = ways.tickStep("freelancer", "Finish KYC", false, PK_OFF);
		expect(v.readiness.left).toBe(1);
		expect(() => ways.tickStep("freelancer", "Not a step", true, PK_OFF)).toThrow(/not a step/);
		// No payout method for the way: the auto item is not done.
		expect(ways.view("freelancer", { ...PK_OFF, payout: { localBank: false, mobileWallet: true, payoneer: false } }).readiness.items[0]!.done).toBe(false);
	});
});

describe("Monthly rule recheck (TASK-113)", () => {
	const facts = (over: Partial<RuleFacts> = {}): RuleFacts => ({ paysCountry: "yes", aiRule: "unknown", botRule: "unknown", payoutMinimumUsd: 50, payoutDaysWorst: null, upfrontCostUsd: 0, notes: [], ...over });
	const reader = (f: RuleFacts) => async () => ({ facts: f, by: "Test AI" });
	const TEXT = "Payouts to Pakistani bank accounts in PKR. The minimum withdrawal is $50 and the fee is $1.";

	it("compares rules: a known change, or bad news, is a change; unknown is never a change", () => {
		const before = facts();
		expect(compareRules(before, facts())).toEqual([]);
		expect(compareRules(before, facts({ payoutMinimumUsd: null, aiRule: "unknown" }))).toEqual([]);
		expect(compareRules(before, facts({ payoutMinimumUsd: 100 })).map((c) => c.field)).toEqual(["payoutMinimumUsd"]);
		expect(compareRules(before, facts({ paysCountry: "no" }))[0]!.text).toMatch(/no longer pays/);
		expect(compareRules(before, facts({ aiRule: "banned" })).map((c) => c.field)).toEqual(["aiRule"]);
		expect(compareRules(before, facts({ aiRule: "allowed" }))).toEqual([]);
		expect(compareRules(before, facts({ botRule: "banned" }))).toEqual([]);
		expect(compareRules({ ...before, botRule: "allowed" }, facts({ botRule: "banned" })).map((c) => c.field)).toEqual(["botRule"]);
		expect(compareRules({ ...before, upfrontCostUsd: null }, facts({ upfrontCostUsd: 5 })).map((c) => c.field)).toEqual(["upfrontCostUsd"]);
		expect(compareRules({ ...before, payoutDaysWorst: null }, facts({ payoutDaysWorst: 20 }))).toEqual([]);
	});

	it("due 30 days after it was turned on or last checked, asked once, not for local services", async () => {
		const { d, ways } = await setup();
		ways.seed(SEED_WAYS);
		ways.setEnabled("freelancer", true, PK_OFF);
		ways.setEnabled("local-cv", true, PK_OFF);
		expect(ways.takeNewDue()).toEqual([]);
		d.prepare("UPDATE ways SET enabled_at = '2026-11-01T00:00:00.000Z'").run();
		expect(ways.view("freelancer", PK_OFF).recheckDue).toBe(true);
		expect(ways.view("local-cv", PK_OFF).recheckDue).toBe(false);
		expect(ways.takeNewDue().map((w) => w.id)).toEqual(["freelancer"]);
		expect(ways.takeNewDue()).toEqual([]);
	});

	it("same rules: recorded, not due any more; changed rules: the way pauses with the reason, and the new rules are stored", async () => {
		const { d, ways } = await setup();
		ways.seed(SEED_WAYS);
		ways.setEnabled("freelancer", true, PK_OFF);
		d.prepare("UPDATE ways SET enabled_at = '2026-11-01T00:00:00.000Z' WHERE id = 'freelancer'").run();
		await expect(ways.recheck("freelancer", "too short", "PK", reader(facts()))).rejects.toThrow(/Paste/);
		const same = await ways.recheck("freelancer", TEXT, "PK", reader(facts()));
		expect(same.outcome).toBe("same");
		expect(ways.view("freelancer", PK_OFF)).toMatchObject({ recheckDue: false, gate: { active: true } });
		const changed = await ways.recheck("freelancer", TEXT, "PK", reader(facts({ payoutMinimumUsd: 100, aiRule: "banned" })));
		expect(changed.outcome).toBe("changed");
		expect(changed.changes.map((c) => c.field)).toEqual(["aiRule", "payoutMinimumUsd"]);
		const w = ways.get("freelancer")!;
		expect(w).toMatchObject({ state: "paused", aiPolicy: "banned", enabled: true });
		expect(w.stateReason).toMatch(/Rules changed .*no longer|Rules changed/);
		expect((w.facts as { payoutMinimum: number }).payoutMinimum).toBe(100);
		expect(ways.view("freelancer", PK_OFF).gate.active).toBe(false);
		expect(ways.rechecks("freelancer").map((r) => r.outcome)).toEqual(["changed", "same"]);
		expect(() => d.prepare("UPDATE way_rechecks SET outcome = 'same'").run()).toThrow(/append only/);
		// The quick gate reads the AI rule the recheck stored: rule 7 now fails.
		expect(ways.view("freelancer", PK_OFF).quick.failed).toContain(7);
		// The next month compares with the new rules: the same text is no change now.
		expect((await ways.recheck("freelancer", TEXT, "PK", reader(facts({ payoutMinimumUsd: 100, aiRule: "banned" })))).outcome).toBe("same");
		// A bad reply from the reader records nothing.
		await expect(ways.recheck("freelancer", TEXT, "PK", async () => ({ facts: { bad: 1 } as never, by: "x" }))).rejects.toThrow();
		expect(ways.rechecks("freelancer")).toHaveLength(3);
	});

	it("Scam Guard in the pasted rules (TASK-115): signs warn the owner and do not pause the way by themselves", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		ways.setEnabled("freelancer", true, PK_OFF);
		const warn = await ways.recheck("freelancer", `${TEXT} Our support team will never ask for your password.`, "PK", reader(facts()));
		expect(warn.outcome).toBe("same");
		expect(warn.warnings.map((h) => h.sign)).toEqual(["asks-password"]);
		const pay = await ways.recheck("freelancer", `${TEXT} New members pay a registration fee of $10 to start earning.`, "PK", reader(facts()));
		expect(pay.outcome).toBe("same");
		expect(pay.warnings.map((h) => [h.sign, h.blocks])).toEqual([["upfront-fee", true]]);
		// The AI reader finds the upfront cost in the same text: that change pauses the way.
		const cost = await ways.recheck("freelancer", `${TEXT} New members pay a registration fee of $10 to start earning.`, "PK", reader(facts({ upfrontCostUsd: 10 })));
		expect(cost.outcome).toBe("changed");
		expect(ways.get("freelancer")!.state).toBe("paused");
	});
});

describe("payout page link (gate rule 6)", () => {
	it("the owner's https link makes rule 6 pass; clearing it fails rule 6 again", async () => {
		const { ways } = await setup();
		ways.seed(SEED_WAYS);
		const rule6 = () => ways.view("upwork", PK_OFF).quick.rules.find((r) => r.n === 6)!.pass;
		expect(rule6()).toBe(false);
		expect(() => ways.setPayoutLink("upwork", "http://example.com/pay", PK_OFF)).toThrow(/https/);
		expect(() => ways.setPayoutLink("upwork", "javascript:alert(1)", PK_OFF)).toThrow(/https/);
		const v = ways.setPayoutLink("upwork", "https://support.example.com/payouts", PK_OFF);
		expect(v.way.facts).toMatchObject({ route: "evidence", evidenceUrl: "https://support.example.com/payouts" });
		expect(rule6()).toBe(true);
		ways.setPayoutLink("upwork", null, PK_OFF);
		expect(rule6()).toBe(false);
	});
});

describe("Lemon Squeezy closing (TASK-011, migration 23)", () => {
	it("an install that had Lemon Squeezy reported and on gets it blocked and off", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		await runMigrations(d, MIGRATIONS.filter((m) => m.version <= 22));
		const t = "2026-12-01T00:00:00.000Z";
		d.prepare("INSERT INTO ways (id, name, category, summary, ai_policy, bot_policy, human_steps, facts, needs_ai_images, hidden, enabled, source, created_at, updated_at) VALUES ('lemon-squeezy', 'Lemon Squeezy small products', 'ranked', 'old', 'unknown', 'paste', '[]', '{}', 0, 0, 0, 'seed', ?, ?)").run(t, t);
		d.prepare("INSERT INTO way_countries (way_id, country, status, methods, reason, created_at, updated_at) VALUES ('lemon-squeezy', 'PK', 'reported', '[\"localBank\"]', 'old', ?, ?)").run(t, t);
		d.prepare("UPDATE ways SET enabled = 1 WHERE id = 'lemon-squeezy'").run();
		await runMigrations(d, MIGRATIONS);
		expect(d.prepare("SELECT status, reason FROM way_countries WHERE way_id = 'lemon-squeezy' AND country = 'PK'").get()).toMatchObject({ status: "blocked", reason: expect.stringMatching(/March 31, 2027/) });
		expect(d.prepare("SELECT enabled FROM ways WHERE id = 'lemon-squeezy'").get()).toMatchObject({ enabled: 0 });
		d.close();
	});
});
