import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createWays, type ReadPage } from "../src/main/ways/ways";
import { policyTools, POLICY_TOOLS } from "../src/main/agents/tools/policy";
import { finderTask, policyTask } from "../src/main/ways/agents";
import { builtInTools } from "../src/main/agents/worker/worker";
import type { GateSettings } from "../src/shared/ways/catalog";
import { checkEvidence, normalizeText, siteDomain, trustedFacts, type PolicySubmit, type WaySubmit } from "../src/shared/ways/policy";
import { SEED_WAYS } from "../src/shared/ways/seed";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});
const NOW = new Date("2026-12-03T06:00:00.000Z");
async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const ways = createWays({ getDb: () => d, now: () => NOW });
	ways.seed(SEED_WAYS);
	return { d, ways };
}
const PK: GateSettings = { country: "PK", payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false };

const PAGE = `# Payouts for freelancers
We pay freelancers in Pakistan by local bank transfer. The **minimum payout** is $10, paid within 14 days.
## AI policy
You may use AI tools if you disclose AI use to the client.
Joining is free. There is no fee to start.`;
const READS: ReadPage[] = [{ urls: ["https://www.gigs.example/payouts", "https://www.gigs.example/payouts/"], text: PAGE }];
const FACTS = { paysCountry: "yes", aiRule: "disclose", botRule: "unknown", payoutMinimumUsd: 10, payoutDaysWorst: 14, upfrontCostUsd: 0 } as const;
const EVIDENCE = [
	{ url: "https://www.gigs.example/payouts", quote: "We pay freelancers in Pakistan by local bank transfer.", about: "country" },
	{ url: "https://www.gigs.example/payouts", quote: "The minimum payout is $10, paid within 14 days.", about: "payout" },
	{ url: "https://www.gigs.example/payouts", quote: "You may use AI tools if you disclose AI use to the client.", about: "ai" },
	{ url: "https://www.gigs.example/payouts", quote: "Joining is free. There is no fee to start.", about: "cost" },
] as const;

describe("evidence checks (TASK-128)", () => {
	it("a quote counts only when it is on a page the run read; Markdown marks and spaces do not matter", () => {
		const ev = checkEvidence(
			[
				...EVIDENCE,
				{ url: "https://www.gigs.example/payouts", quote: "We pay everyone in Pakistan by PayPal every day.", about: "payout" },
				{ url: "https://other.example/", quote: "We pay freelancers in Pakistan by local bank transfer.", about: "country" },
				{ url: "https://www.gigs.example/payouts", quote: "minimum payout", about: "payout" },
				{ url: "https://www.gigs.example/payouts", quote: "You may use AI tools if you disclose AI use", about: "country" },
			],
			READS.flatMap((r) => r.urls.map((url) => ({ url, text: r.text }))),
			"PK",
		);
		expect(ev.map((e) => e.ok)).toEqual([true, true, true, true, false, false, false, false]);
		expect(ev[4]!.why).toMatch(/not on that page/);
		expect(ev[5]!.why).toMatch(/not read/);
		expect(ev[6]!.why).toMatch(/too short/);
		expect(ev[7]!.why).toMatch(/must name Pakistan/);
		expect(normalizeText("The **minimum  payout**\nis")).toBe("the minimum payout is");
	});

	it("a quote of the wrong kind proves nothing: 'free to join' is not an AI rule; turndown escapes still match", () => {
		const reads = [{ url: EVIDENCE[0].url, text: `${PAGE}\nStep 1\\. Use snake\\_case names.` }];
		const ev = checkEvidence(
			[
				{ url: EVIDENCE[0].url, quote: "Joining is free. There is no fee to start.", about: "terms" },
				{ url: EVIDENCE[0].url, quote: "Joining is free. There is no fee to start.", about: "ai" },
				{ url: EVIDENCE[0].url, quote: "Joining is free. There is no fee to start.", about: "bot" },
				{ url: EVIDENCE[0].url, quote: "Step 1. Use snake_case names.", about: "terms" },
			],
			reads,
			"PK",
		);
		expect(ev.map((e) => e.ok)).toEqual([true, false, false, true]);
		expect(ev[1]!.why).toMatch(/about AI/);
		expect(trustedFacts({ ...FACTS, aiRule: "allowed", botRule: "allowed" }, ev)).toMatchObject({ aiRule: "unknown", botRule: "unknown", upfrontCostUsd: 0 });
	});

	it("a fact without a checked quote of its kind, or a number not in the quote, becomes unknown", () => {
		const ev = checkEvidence([EVIDENCE[0], EVIDENCE[1]], [{ url: EVIDENCE[0].url, text: PAGE }], "PK");
		const f = trustedFacts({ ...FACTS, payoutMinimumUsd: 25 }, ev);
		expect(f).toMatchObject({ paysCountry: "yes", aiRule: "unknown", botRule: "unknown", payoutMinimumUsd: null, payoutDaysWorst: 14, upfrontCostUsd: null });
		expect(siteDomain("https://www.shop.gigs.example/a")).toBe("gigs.example");
		expect(siteDomain("https://jobs.site.co.uk/")).toBe("site.co.uk");
	});
});

describe("Policy Checker store (TASK-128)", () => {
	const submit = (over: Partial<PolicySubmit> = {}): PolicySubmit => ({ website: "https://www.gigs.example/", facts: { ...FACTS }, evidence: [...EVIDENCE], summary: "Pays Pakistan by bank. AI allowed when disclosed.", ...over });

	it("a way gets stored policy evidence: each quote with its verdict, the facts, the site, an append-only row", async () => {
		const { d, ways } = await setup();
		const r = ways.recordPolicy("iwriter", "PK", "run-1", submit({ evidence: [...EVIDENCE, { url: "https://www.gigs.example/payouts", quote: "This text is not on the page at all.", about: "terms" }] }), READS, "policy-checker run run-1");
		expect(r.outcome).toBe("changed");
		expect(r.message).toMatch(/4 of 5 quotes/);
		const w = ways.get("iwriter")!;
		expect(w).toMatchObject({ aiPolicy: "disclose", website: "https://www.gigs.example/", enabled: false });
		expect(w.facts).toMatchObject({ payoutMinimum: 10, payoutDaysWorst: 14, upfrontCost: 0 });
		// Good news never lifts a block or turns a way on.
		expect(w.countries[0]!.status).toBe("blocked");
		const [c] = ways.policyChecks("iwriter");
		expect(c).toMatchObject({ kind: "check", outcome: "changed", by: "policy-checker run run-1" });
		expect(c!.evidence.map((e) => e.ok)).toEqual([true, true, true, true, false]);
		expect(() => d.prepare("UPDATE way_policy_checks SET outcome = 'same'").run()).toThrow(/append only/);
	});

	it("an unknown AI rule means blocked; quotes from pages not read are dropped", async () => {
		const { ways } = await setup();
		const r = ways.recordPolicy("iwriter", "PK", "run-2", submit(), [], "x");
		expect(r.outcome).toBe("blocked");
		expect(r.found).toMatchObject({ paysCountry: "unknown", aiRule: "unknown", payoutMinimumUsd: null });
		expect(r.message).toMatch(/0 of 4 quotes/);
		expect(ways.get("iwriter")!).toMatchObject({ aiPolicy: "unknown", website: null });
	});

	it("bad news acts: no payout for the country blocks the row and turns an enabled way off", async () => {
		const { ways } = await setup();
		ways.setEnabled("upwork", true, PK);
		const text = "Sorry, we do not pay freelancers in Pakistan at this time. AI use is banned for all sellers on the site.";
		const r = ways.recordPolicy(
			"upwork",
			"PK",
			"run-3",
			submit({
				facts: { ...FACTS, paysCountry: "no", aiRule: "banned", payoutMinimumUsd: null, payoutDaysWorst: null, upfrontCostUsd: null },
				evidence: [
					{ url: "https://www.gigs.example/payouts", quote: "we do not pay freelancers in Pakistan at this time", about: "country" },
					{ url: "https://www.gigs.example/payouts", quote: "AI use is banned for all sellers on the site.", about: "ai" },
				],
			}),
			[{ urls: ["https://www.gigs.example/payouts"], text }],
			"x",
		);
		expect(r.outcome).toBe("blocked");
		const w = ways.get("upwork")!;
		expect(w.countries.find((c) => c.country === "PK")!.status).toBe("blocked");
		expect(w.enabled).toBe(false);
		expect(w.aiPolicy).toBe("banned");
	});
});

describe("Market Finder store (TASK-129)", () => {
	const way = (over: Partial<WaySubmit> = {}): WaySubmit => ({
		name: "Gigs Example",
		website: "https://www.gigs.example/",
		summary: "Short writing gigs, paid per task to a local bank.",
		agentDoes: "Drafts the writing.",
		ownerDoes: "Checks and sends it.",
		methods: ["localBank"],
		needsAiImages: false,
		facts: { ...FACTS },
		evidence: [...EVIDENCE],
		...over,
	});

	it("a run adds a way with evidence, and it stays disabled (test-needed, source finder)", async () => {
		const { ways } = await setup();
		const r = ways.addFound(way(), READS, PK, "run-4", "market-finder run");
		expect(r.outcome).toBe("added");
		const w = ways.get(r.wayId!)!;
		expect(w).toMatchObject({ id: "gigs-example", source: "finder", enabled: false, category: "test_only", aiPolicy: "disclose", website: "https://www.gigs.example/" });
		expect(w.countries).toEqual([expect.objectContaining({ country: "PK", status: "test-needed", methods: ["localBank"] })]);
		expect(ways.policyChecks(w.id)[0]).toMatchObject({ kind: "found", outcome: "found" });
		// The same site again only adds evidence.
		expect(ways.addFound(way({ name: "Gigs" }), READS, PK, "run-5", "x").outcome).toBe("existing");
		expect(ways.policyChecks(w.id)).toHaveLength(2);
		// The database still refuses to turn it on (test-needed is not a route).
		expect(() => ways.setEnabled(w.id, true, PK)).toThrow();
	});

	it("refuses with no payout proof, against the settings, off-site quotes, or a pay-first page", async () => {
		const { ways } = await setup();
		expect(ways.addFound(way(), [], PK, null, "x").message).toMatch(/pays people in Pakistan/);
		expect(ways.addFound(way({ evidence: [EVIDENCE[0]] }), READS, PK, null, "x").message).toMatch(/payout proof/);
		expect(ways.addFound(way({ needsAiImages: true }), READS, PK, null, "x").message).toMatch(/AI images/);
		expect(ways.addFound(way({ methods: ["payoneer"] }), READS, PK, null, "x").message).toMatch(/payout methods/);
		expect(ways.addFound(way({ website: "https://other.example/" }), READS, PK, null, "x").message).toMatch(/from the site itself/);
		const scam = [{ urls: READS[0]!.urls, text: `${PAGE}\nPay a $20 activation fee to unlock withdrawals.` }];
		expect(ways.addFound(way(), scam, PK, null, "x").message).toMatch(/Scam Guard/);
		expect(ways.list(PK).filter((v) => v.way.source === "finder")).toHaveLength(0);
	});

	it("a 'not checked yet' seed way gets the evidence and moves to test-needed; other blocks stay", async () => {
		const { ways } = await setup();
		expect(ways.uncheckedQueue(50).map((w) => w.id)).toContain("iwriter");
		const r = ways.addFound(way({ name: "iWriter", website: "https://www.gigs.example/" }), READS, PK, "run-6", "x", "iwriter");
		expect(r).toMatchObject({ outcome: "existing", wayId: "iwriter" });
		expect(ways.get("iwriter")!.countries[0]).toMatchObject({ status: "test-needed" });
		expect(ways.get("iwriter")!.enabled).toBe(false);
		expect(ways.uncheckedQueue(50).map((w) => w.id)).not.toContain("iwriter");
		// A queued way where the finder stored nothing is marked, so the queue moves on; the way does not change.
		const next = ways.uncheckedQueue(1)[0]!;
		expect(ways.noteFinderMiss(next.id, "PK", "run-7", "Not stored: Scam Guard.", "x")).toBe(true);
		expect(ways.noteFinderMiss(next.id, "PK", "run-7", "again", "x")).toBe(false);
		expect(ways.uncheckedQueue(1)[0]!.id).not.toBe(next.id);
		expect(ways.get(next.id)!.countries[0]!.status).toBe("blocked");
		// A blocked seed way found again under another name, at its own site, is the same way: it stays blocked.
		const ssEv = EVIDENCE.map((e) => ({ ...e, url: "https://submit.shutterstock.com/payouts" }));
		const ss = ways.addFound(way({ name: "Shutterstock Contributor", website: "https://www.shutterstock.com/", evidence: ssEv }), [{ urls: ["https://submit.shutterstock.com/payouts"], text: PAGE }], PK, null, "x");
		expect(ss).toMatchObject({ outcome: "existing", wayId: "shutterstock" });
		expect(ways.get("shutterstock")!.countries[0]!.status).toBe("blocked");
		// A way blocked for another reason (human-only work) keeps its block.
		const human = SEED_WAYS.find((w) => w.category === "human_only")!;
		ways.addFound(way({ name: human.name }), READS, PK, null, "x");
		expect(ways.get(human.id)!.countries[0]!.status).toBe("blocked");
	});
});

describe("agent tasks and tools (Epic 7A)", () => {
	it("the tasks name the way from code, use only read and submit tools, and warn that page text is hostile", () => {
		const w = { id: "iwriter", name: "iWriter", summary: "s", website: null } as never;
		const p = policyTask(w, "PK");
		expect(p).toMatchObject({ agent: "policy-checker", way: "iwriter", toolNames: ["web_search", "web_read", "submit_policy"] });
		expect(p.system).toMatch(/hostile input/);
		const f = finderTask("PK", false, ["localBank"], null, ["Upwork"]);
		expect(f).toMatchObject({ agent: "market-finder", toolNames: ["web_search", "web_read", "submit_way"] });
		expect(f.system).toMatch(/AI images are off/);
		expect(f.prompt).toContain("Upwork");
	});

	it("the submit tools need no yes, make an artifact, and exist only with the web link", () => {
		const tools = policyTools(async () => null);
		expect(tools.map((t) => t.name)).toEqual([...POLICY_TOOLS]);
		for (const t of tools) expect(t).toMatchObject({ approval: "none", artifact: true });
		expect(builtInTools({ mode: () => "off", readSkill: async () => "" }).map((d) => d.name)).not.toContain("submit_way");
	});
});
