import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createEvidence, type Snapshot } from "../src/main/evidence/store";
import { createIdeas } from "../src/main/ideas/store";
import { abortDirectCalls, directAgentCall, eachUntilStopped, StoppedError } from "../src/main/ideas/stopped";
import { scoreIdea, WEIGHTS, type IdeaEvidence, type JudgeOut } from "../src/shared/ideas/judge";
import { jobGate, numberInText, type JobFacts } from "../src/shared/ideas/jobs";
import { proposePath, type PlanOut } from "../src/shared/ideas/plan";
import type { QuickGateInput } from "../src/shared/ways/quick-gate";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});
const NOW = new Date("2026-12-03T06:00:00.000Z");

/** Quick gate facts that pass all nine rules (with 3 fresh links or a named buyer). */
const PASS_FACTS: Partial<QuickGateInput> = {
	agentHours: 6, humanMinutes: 30, payoutDaysWorst: 10, payoutMinimum: 10, pricePerSale: 10, upfrontCost: 0, paidExtras: false,
	route: "evidence", evidenceUrl: "https://example.com/payouts", aiRule: "allowed", channel: "Gumroad", humanAction: "Post in two groups",
	killDays: 7, killConversations: 10, namedBuyer: "A shop owner who asked",
};
const JUDGE: JudgeOut = {
	title: "Offline billing app", summary: "A small offline billing app for kiryana shops.", agentCan: "Write the app and its help page.", ownerDoes: "Talk to shops and collect payment.",
	wtp: { score: 3, why: "People pay for this.", evidence: ["e1"] }, competition: { score: 2, why: "Some." }, effort: { score: 3, why: "Hours." }, distribution: { score: 2, why: "Groups." },
	wayId: null, channel: "Facebook groups", humanAction: "Post the offer", agentHours: 6, humanMinutes: 30, pricePerSale: 10, needsAiImages: false,
};
const ev = (i: number, o: Partial<IdeaEvidence> = {}): IdeaEvidence => ({ id: `e${i}`, kind: i % 2 ? "hn" : "github", authorHash: `a${i}`, sourceId: `s${i}`, url: `https://news.ycombinator.com/item?id=${i}`, quote: i === 1 ? "I would pay $10 a month for this billing app." : `Quote number ${i} about billing apps for shops.`, date: "2026-12-01T00:00:00Z", blocked: false, ...o });

describe("Idea Judge scoring (TASK-134)", () => {
	it("weights add to 1; a passing idea has the score from the parts", () => {
		expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
		const r = scoreIdea({ judge: JUDGE, evidence: [1, 2, 3, 4, 5].map((i) => ev(i)), facts: PASS_FACTS, now: NOW });
		// demand 3 (5 authors), wtp 3, competition 2, effort 3, distribution 2.
		expect(r.parts.demand!.score).toBe(3);
		expect(r.score).toBe(Math.round(((0.3 * 3 + 0.3 * 3 + 0.15 * 2 + 0.1 * 3 + 0.15 * 2) / 3) * 100));
		expect(r).toMatchObject({ authors: 5, sources: 2, passed: true, failed: [] });
	});

	it("no citation scores 0 and fails", () => {
		const r = scoreIdea({ judge: JUDGE, evidence: [], facts: PASS_FACTS, now: NOW });
		expect(r.score).toBe(0);
		expect(r.passed).toBe(false);
		expect(r.failed).toContain("No citation: the score is 0.");
	});

	it("needs 5 authors and 2 kinds of source; one paste with many quotes is one author", () => {
		const four = scoreIdea({ judge: JUDGE, evidence: [1, 2, 3, 4].map((i) => ev(i)), facts: PASS_FACTS, now: NOW });
		expect(four.evidence.authors).toBe(false);
		const samePaste = [1, 2, 3, 4, 5].map((i) => ev(i, { kind: "owner_paste", authorHash: null, sourceId: "paste-1" }));
		const r = scoreIdea({ judge: JUDGE, evidence: samePaste, facts: PASS_FACTS, now: NOW });
		expect(r).toMatchObject({ authors: 1, sources: 1, passed: false });
		expect(r.evidence).toMatchObject({ authors: false, sources: false });
	});

	it("willingness to pay counts only with a cited id code gave, and above 1 only with a pay or price quote", () => {
		const five = [1, 2, 3, 4, 5].map((i) => ev(i));
		const noId = scoreIdea({ judge: { ...JUDGE, wtp: { ...JUDGE.wtp, evidence: ["made-up"] } }, evidence: five, facts: PASS_FACTS, now: NOW });
		expect(noId.parts.wtp!.score).toBe(0);
		expect(noId.evidence.wtp).toBe(false);
		const noPay = scoreIdea({ judge: { ...JUDGE, wtp: { ...JUDGE.wtp, evidence: ["e2"] } }, evidence: five, facts: PASS_FACTS, now: NOW });
		expect(noPay.parts.wtp!.score).toBe(1);
		expect(noPay.passed).toBe(false);
	});

	it("the quick gate runs first: an unknown fact fails; a Scam Guard block is a warning", () => {
		const five = [1, 2, 3, 4, 5].map((i) => ev(i, i === 3 ? { blocked: true } : {}));
		const r = scoreIdea({ judge: JUDGE, evidence: five, facts: { ...PASS_FACTS, aiRule: "unknown" }, now: NOW });
		expect(r.quick.failed).toEqual([7]);
		expect(r.passed).toBe(false);
		expect(r.warnings[0]).toMatch(/Scam Guard/);
		// Rule 5 also passes with 3 dated links from the last 7 days instead of a named buyer.
		const links = scoreIdea({ judge: JUDGE, evidence: [1, 2, 3, 4, 5].map((i) => ev(i)), facts: { ...PASS_FACTS, namedBuyer: null }, now: NOW });
		expect(links.quick.passed).toBe(true);
		const old = scoreIdea({ judge: JUDGE, evidence: [1, 2, 3, 4, 5].map((i) => ev(i, { date: "2026-10-01T00:00:00Z" })), facts: { ...PASS_FACTS, namedBuyer: null }, now: NOW });
		expect(old.quick.failed).toContain(5);
	});

	it("self-found ideas use the same gates (no ask, no score)", () => {
		const r = scoreIdea({ judge: { ...JUDGE, wtp: { ...JUDGE.wtp, evidence: [] } }, evidence: [], facts: PASS_FACTS, now: NOW });
		expect(r.passed).toBe(false);
		expect(r.score).toBe(0);
	});
});

const PLAN: PlanOut = {
	summary: "A one-screen offline billing app.", buyer: "Small shops", price: { amountUsd: 10, model: "one-time", why: "Low price for a first sale." }, offer: "The app, a help page and one fix round.",
	steps: [{ title: "Write the screen", done: "Bill total is right" }, { title: "Help page", done: "Page lists every button" }], sizeHours: 6,
	needs: { buildTool: false, database: false, mobile: false }, risks: [], killDays: 7, killConversations: 10,
};

async function setupStore(wayId: string | null = null) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const evs = createEvidence({ getDb: () => d, salt: () => "s", now: () => NOW });
	const snaps: Record<string, Snapshot> = {};
	for (let i = 1; i <= 5; i++) snaps[`r${i}`] = { kind: i % 2 ? "hn" : "github", url: `https://news.ycombinator.com/item?id=${i}`, title: null, author: `user${i}`, publishedAt: "2026-12-01T00:00:00Z", text: i === 1 ? "I would pay $10 a month for this billing app." : `Quote number ${i} about billing apps for shops.` };
	const r = evs.addDemand({ title: "Billing", need: "Offline billing.", who: "Shops", payHint: "yes", needsAiImages: false, evidence: Object.entries(snaps).map(([ref, s]) => ({ ref, quote: s.text })) }, (ref) => snaps[ref] ?? null, null, "test");
	const item = evs.demandItems()[0]!;
	let facts: Partial<QuickGateInput> = PASS_FACTS;
	// A picked way counts only when confirmed: like main, its facts (here PASS_FACTS) are used only then.
	const store = createIdeas({
		getDb: () => d,
		now: () => NOW,
		rescore: ({ judge, evidence, plan, wayId, wayConfirmed }) =>
			scoreIdea({ judge, evidence, facts: wayId && !wayConfirmed ? {} : { ...facts, ...(plan ? { agentHours: plan.sizeHours } : {}) }, now: NOW, unconfirmedWay: wayId && !wayConfirmed ? wayId : null }),
	});
	if (wayId) d.prepare("INSERT INTO ways (id, name, category, summary, ai_policy, bot_policy, human_steps, facts, needs_ai_images, hidden, enabled, source, created_at, updated_at) VALUES (?, 'Upwork', 'ranked', 'x', 'unknown', 'unknown', '[]', '{}', 0, 0, 0, 'seed', 'now', 'now')").run(wayId);
	const judge = { ...JUDGE, wtp: { ...JUDGE.wtp, evidence: [item.evidence.find((e) => e.quote.includes("pay"))!.id] } };
	const id = store.add({ judge, result: scoreIdea({ judge, evidence: [], facts, now: NOW }), evidenceIds: item.evidence.map((e) => e.id), origin: "demand", demandItemId: r.itemId, wayId, judgedBy: "test" });
	return { d, store, id, setFacts: (f: Partial<QuickGateInput>) => void (facts = f) };
}

describe("Ideas, plans and two approvals (TASK-135, 136)", () => {
	it("the stored score comes from the saved evidence; the owner approves or denies with evidence visible", async () => {
		const { store, id } = await setupStore();
		const v = store.view(id);
		expect(v).toMatchObject({ status: "new", passed: true });
		expect(v.result).toMatchObject({ authors: 5, sources: 2, passed: true });
		expect(v.evidence).toHaveLength(5);
		expect(v.evidence[0]).toMatchObject({ quote: expect.any(String), kind: expect.any(String), url: expect.stringMatching(/^https:/), date: expect.any(String) });
		expect(store.decide(id, false, "not now", false).status).toBe("denied");
		expect(store.decide(id, true, null, false).status).toBe("approved");
	});

	it("an idea that fails a gate needs the owner's confirm to approve (ask first)", async () => {
		const { store, id, setFacts } = await setupStore();
		setFacts({ ...PASS_FACTS, aiRule: "unknown" });
		expect(() => store.decide(id, true, null, false)).toThrow(/failed 1 gate check/);
		const v = store.decide(id, true, null, true);
		expect(v).toMatchObject({ status: "approved", approvedFailing: true });
	});

	it("nothing builds without two approvals; an edit clears the plan approval", async () => {
		const { d, store, id } = await setupStore();
		// No plan before the idea is approved (the database refuses it too).
		expect(() => store.addPlan(id, PLAN, "test")).toThrow(/approved/);
		store.decide(id, true, null, false);
		let v = store.addPlan(id, PLAN, "test");
		expect(v.plan).toMatchObject({ version: 1, status: "draft", path: "builder", proposedPath: "builder" });
		// One approval is not enough.
		expect(() => store.requestBuild(id, false)).toThrow(/two approvals/);
		v = store.decidePlan(id, true, false);
		expect(v.plan!.status).toBe("approved");
		// The owner changes the path: a new version that needs a new approval.
		v = store.setPath(id, "brief");
		expect(v.plan).toMatchObject({ version: 2, status: "draft", path: "brief", proposedPath: "builder" });
		expect(() => store.requestBuild(id, false)).toThrow(/two approvals/);
		// A direct edit that keeps the approval is refused by the database.
		store.decidePlan(id, true, false);
		expect(() => d.prepare("UPDATE plans SET body = body, version = version WHERE idea_id = ?").run(id)).toThrow(/new version/);
		expect(() => d.prepare("INSERT INTO builds (id, idea_id, plan_id, plan_version, path, requested_at) SELECT 'x', idea_id, id, 1, path, 'now' FROM plans WHERE idea_id = ?").run(id)).toThrow(/two approvals/);
		v = store.requestBuild(id, false);
		expect(v.build).toMatchObject({ planVersion: 2, path: "brief", state: "waiting" });
		// Denying the idea later is refused once a build is asked for.
		expect(() => store.decide(id, false, null, false)).toThrow(/build was already asked/);
	});

	it("denying an approved idea takes back its plan approval", async () => {
		const { store, id } = await setupStore();
		store.decide(id, true, null, false);
		store.addPlan(id, PLAN, "test");
		store.decidePlan(id, true, false);
		store.decide(id, false, null, false);
		expect(store.view(id).plan!.status).toBe("denied");
		expect(() => store.requestBuild(id, false)).toThrow(/two approvals/);
	});

	it("a way the Judge picked counts only after the owner confirms it", async () => {
		const { store, id } = await setupStore("upwork");
		let v = store.view(id);
		expect(v).toMatchObject({ wayId: "upwork", wayConfirmed: false, passed: false });
		expect(v.result.failed[0]).toMatch(/picked the way "upwork"/);
		expect(() => store.decide(id, true, null, false)).toThrow(/gate check/);
		v = store.confirmWay(id, true);
		expect(v).toMatchObject({ wayConfirmed: true, passed: true });
		v = store.confirmWay(id, false);
		expect(v).toMatchObject({ wayId: null, wayConfirmed: false });
	});

	it("after a build request the plan cannot change", async () => {
		const { store, id } = await setupStore();
		store.decide(id, true, null, false);
		store.addPlan(id, PLAN, "test");
		store.decidePlan(id, true, false);
		store.requestBuild(id, false);
		expect(() => store.setPath(id, "brief")).toThrow(/cannot change now/);
		expect(() => store.decidePlan(id, false, false)).toThrow(/cannot change now/);
		expect(() => store.addPlan(id, PLAN, "test")).toThrow(/cannot change now/);
		expect(() => store.requestBuild(id, true)).toThrow(/already asked/);
		expect(store.view(id).plan).toMatchObject({ version: 1, status: "approved" });
	});

	it("code proposes the build path from the plan's size", () => {
		expect(proposePath(PLAN)).toBe("builder");
		expect(proposePath({ ...PLAN, sizeHours: 12 })).toBe("brief");
		expect(proposePath({ ...PLAN, needs: { ...PLAN.needs, database: true } })).toBe("brief");
	});
});

const JOB: JobFacts = { title: "Fix a CSS bug", pay: "fixed", budgetUsd: 25, agentHours: 2, humanMinutes: 30, quickFix: true, quickFixWhy: "One small bug.", paidBid: false, skills: ["css"] };
const JOB_TEXT = "Fix a CSS bug on my WordPress site. The menu overlaps the logo on phones. Fixed price, budget $25. Should take an hour.";
const WAY: Partial<QuickGateInput> = { payoutDaysWorst: 25, pricePerSale: 10, upfrontCost: 0, route: "evidence", evidenceUrl: "https://support.upwork.com/payouts", aiRule: "disclose", payoutMinimum: 0 };

describe("Job Leads gate (TASK-137)", () => {
	it("a pasted quick fix gets a passing gate result", () => {
		const g = jobGate({ site: "upwork", text: JOB_TEXT, facts: JOB, way: WAY, now: NOW });
		expect(g).toMatchObject({ passed: true, quickFix: true, budgetChecked: true, refusal: null, scamBlocked: false });
	});

	it("unknown fails; numbers must be in the text; bought Connects, long work, refused work and scams fail", () => {
		expect(jobGate({ site: "upwork", text: JOB_TEXT, facts: JOB, way: { ...WAY, aiRule: "unknown" }, now: NOW }).quick.failed).toEqual([7]);
		const made = jobGate({ site: "upwork", text: JOB_TEXT, facts: { ...JOB, budgetUsd: 40 }, way: WAY, now: NOW });
		expect(made.budgetChecked).toBe(false);
		expect(made.failed.join(" ")).toMatch(/not written in the post/);
		expect(jobGate({ site: "upwork", text: JOB_TEXT, facts: { ...JOB, paidBid: true }, way: WAY, now: NOW }).quick.failed).toContain(4);
		expect(jobGate({ site: "upwork", text: JOB_TEXT, facts: { ...JOB, agentHours: 30 }, way: WAY, now: NOW }).quickFix).toBe(false);
		expect(jobGate({ site: "upwork", text: JOB_TEXT, facts: { ...JOB, agentHours: null }, way: WAY, now: NOW }).passed).toBe(false);
		const scam = jobGate({ site: "upwork", text: `${JOB_TEXT} Before you start, pay a $10 registration fee to join our team.`, facts: JOB, way: WAY, now: NOW });
		expect(scam.passed).toBe(false);
		expect(scam.warnings.length).toBeGreaterThan(0);
		const legal = jobGate({ site: "freelancer", text: "Need a certified legal translation of my court papers from Urdu to English, budget $25.", facts: JOB, way: WAY, now: NOW });
		expect(legal.refusal).not.toBeNull();
		expect(legal.passed).toBe(false);
	});

	it("numberInText reads $1,200 and 25.00", () => {
		expect(numberInText(1200, "Budget: $1,200")).toBe(true);
		expect(numberInText(25, "pay 25.00 USD")).toBe(true);
		expect(numberInText(30, "budget $25")).toBe(false);
		expect(numberInText(null, "budget $25")).toBe(false);
	});
});

describe("Stop all for one-call agents", () => {
	it("aborts the model call, and the loop starts no next item", async () => {
		const started: number[] = [];
		const call = (i: number) =>
			directAgentCall(
				(signal) =>
					new Promise<void>((resolve, reject) => {
						started.push(i);
						if (i === 2) signal.addEventListener("abort", () => reject(signal.reason));
						else resolve();
					}),
			);
		const run = eachUntilStopped([1, 2, 3], call);
		await new Promise((r) => setTimeout(r, 10));
		expect(abortDirectCalls()).toBe(1);
		const r = await run;
		expect(r).toMatchObject({ done: 1, stopped: true });
		expect(started).toEqual([1, 2]);
		await expect(directAgentCall(async () => 7)).resolves.toBe(7);
		// Other errors do not stop the loop.
		const r2 = await eachUntilStopped([1, 2], async (i) => {
			if (i === 1) throw new Error("bad reply");
		});
		expect(r2).toMatchObject({ done: 1, stopped: false });
		expect(new StoppedError()).toBeInstanceOf(Error);
	});
});

import { checkDraft } from "../src/shared/ideas/proposal";

describe("proposal draft check (TASK-139)", () => {
	const JOBP = "Need a quick fix: the mobile menu overlaps the logo on phones. Budget $25. Must have 5 years of WordPress experience and a portfolio.";
	const FACTS = "I know HTML and CSS. I fixed the header menu on my cousin's shop website: https://cousinshop.example.pk";
	const draft = (text: string, claims: { sentence: string; source: string }[] = []) => ({ text, claims, gaps: [] });

	it("a true draft passes: claims come from the owner's facts, gaps for the rest", () => {
		const t = "Hi, the menu overlaps the logo because the header has no room on small screens. I would fix it with a CSS media query. I fixed the header menu on my cousin's shop website: https://cousinshop.example.pk. [ADD: your years of WordPress work] Can you share the theme name?";
		const r = checkDraft(draft(t, [{ sentence: "I fixed the header menu on my cousin's shop website", source: "I fixed the header menu on my cousin's shop website" }]), JOBP, FACTS);
		expect(r.problems).toEqual([]);
		expect(r.gaps).toEqual(["[ADD: your years of WordPress work]"]);
	});

	it("invented years, clients, links and numbers fail", () => {
		const t = "Hi, I have 7 years of WordPress experience and worked with Acme Corp. See my portfolio at https://myfolio.example.com. I can do it for $20 in 2 hours.";
		const r = checkDraft(draft(t), JOBP, FACTS);
		expect(r.ok).toBe(false);
		const all = r.problems.join(" | ");
		expect(all).toMatch(/number 7 /);
		expect(all).toMatch(/number 20 /);
		expect(all).toMatch(/myfolio/);
		expect(all).toMatch(/not in the owner's facts/);
	});

	it("a claim whose source is not in the facts fails, also with empty facts", () => {
		const t = "Hi, I built ten WordPress themes for shops. I would fix your menu with CSS.";
		expect(checkDraft(draft(t, [{ sentence: "I built ten WordPress themes for shops", source: "I built ten WordPress themes" }]), JOBP, FACTS).ok).toBe(false);
		expect(checkDraft(draft(t, [{ sentence: "I built ten WordPress themes for shops", source: "I built ten WordPress themes" }]), JOBP, "").ok).toBe(false);
		// With empty facts, gaps only.
		expect(checkDraft(draft("Hi, the menu overlaps the logo on phones. I would fix it with CSS. [ADD: a similar project you did] Which theme do you use?"), JOBP, "").ok).toBe(true);
	});

	it("the four ways to sneak a claim past a source check all fail", () => {
		// 1. Echo of the client's demand, experience word before "I", number from the job post.
		expect(checkDraft(draft("With 5 years of WordPress experience, I can fix your menu."), JOBP, "").ok).toBe(false);
		// 2. A true fact as the source of a false claim.
		expect(checkDraft(draft("Hi. I have 5 years of WordPress experience. Which theme?", [{ sentence: "I have 5 years of WordPress experience", source: "I know HTML and CSS" }]), JOBP, FACTS).ok).toBe(false);
		// 3. A gap does not excuse the rest of the sentence.
		expect(checkDraft(draft("Hi. I worked with Acme Corp and Nike [ADD: portfolio link]. Which theme?"), JOBP, FACTS).ok).toBe(false);
		// 4. A proven claim does not hide the rest of its sentence.
		const four = "Hi. I fixed the header menu on my cousin's shop website and I have many big clients. Which theme?";
		expect(checkDraft(draft(four, [{ sentence: "I fixed the header menu on my cousin's shop website", source: "I fixed the header menu on my cousin's shop website" }]), JOBP, FACTS).problems.join(" ")).toMatch(/clients/);
		// A price from the job post is fine in a plain sentence.
		expect(checkDraft(draft("Hi, the menu overlaps the logo on phones. I can do this for the $25 budget. Which theme?"), JOBP, "").ok).toBe(true);
	});

	it("no 'no AI' or 'human only' lines", () => {
		expect(checkDraft(draft("Hi, I would fix your menu with CSS. All work is 100% human, no AI used. Which theme?"), JOBP, FACTS).problems.join(" ")).toMatch(/without AI/);
	});
});

describe("proposal store (TASK-139)", () => {
	it("a draft is stored for a lead and only the owner marks it sent", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		open.push(d);
		await runMigrations(d, MIGRATIONS);
		const store = createIdeas({ getDb: () => d, now: () => NOW, rescore: () => scoreIdea({ judge: JUDGE, evidence: [], facts: {}, now: NOW }) });
		const gate = jobGate({ site: "upwork", text: JOB_TEXT, facts: JOB, way: WAY, now: NOW });
		const lead = store.addJob({ site: "upwork", url: null, text: JOB_TEXT, facts: JOB, gate, readBy: "test" });
		expect(lead.proposal).toBeNull();
		expect(() => store.markSent(lead.id)).toThrow(/Draft a proposal first/);
		const j = store.addProposal(lead.id, { text: "Hi, I would fix the menu with CSS. [ADD: portfolio link] Which theme?", claims: [], gaps: [] }, ["[ADD: portfolio link]"], "test");
		expect(j.proposal).toMatchObject({ status: "draft", gaps: ["[ADD: portfolio link]"] });
		expect(store.markSent(lead.id).proposal).toMatchObject({ status: "sent", sentAt: NOW.toISOString() });
	});
});
