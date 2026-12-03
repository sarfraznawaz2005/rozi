import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { type IdeaEvidence, JudgeOut, scoreIdea } from "@shared/ideas/judge";
import { JobFacts, jobGate, JOB_SITE_LABEL, type JobSite } from "@shared/ideas/jobs";
import { PlanOut } from "@shared/ideas/plan";
import { checkDraft, ProposalOut } from "@shared/ideas/proposal";
import { extractJson } from "../ai/structured";
import { ideasChannels, ideasEvents, type IdeaView } from "@shared/ipc/ideas";
import { GATE_LIMITS, type QuickGateInput } from "@shared/ways/quick-gate";
import { activity } from "../activity";
import { ai } from "../ai";
import { createSkillStore } from "../agents/skills";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { evidence } from "../evidence";
import { handle } from "../ipc/register";
import { getSetup } from "../setup/setup";
import { gateSettings, ways } from "../ways";
import { createIdeas, type Ideas } from "./store";
import { directAgentCall, eachUntilStopped } from "./stopped";

/**
 * Idea Judge (TASK-134), Ideas page (TASK-135), Planner (TASK-136) and Job Leads (TASK-137).
 * The Judge, the Planner and the job reader are one model call each, with no tools; outside text is wrapped as
 * untrusted. Their calls count under their agent name (purpose "agent.<name>"), in the money cap and the day's token
 * limit, and Stop all aborts them. Code checks every number and citation; the model never sets a status.
 */

const direct = directAgentCall;

const notify = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(ideasEvents.changed);
};

/** Quick gate facts: payout, route and AI rule from the way (never from the model); estimates from judge and plan. */
export function ideaFacts(wayId: string | null, judge: JudgeOut, plan: PlanOut | null): Partial<QuickGateInput> {
	// Callers pass a way only when the owner confirmed it.
	const way = wayId ? ways().get(wayId) : null;
	const f = (way?.facts ?? {}) as Partial<QuickGateInput>;
	return {
		...f,
		aiRule: way ? way.aiPolicy : "unknown",
		aiImagesOn: getSetup(repos).aiImages,
		agentHours: plan?.sizeHours ?? judge.agentHours,
		humanMinutes: judge.humanMinutes,
		pricePerSale: plan?.price.amountUsd ?? judge.pricePerSale,
		channel: f.channel ?? judge.channel,
		humanAction: f.humanAction ?? judge.humanAction,
		// Rozi's default kill rule (the gate's limits) until the plan sets its own.
		killDays: plan?.killDays ?? f.killDays ?? GATE_LIMITS.killDaysMax,
		killConversations: plan?.killConversations ?? f.killConversations ?? GATE_LIMITS.killConversationsMax,
	};
}

let store: Ideas | null = null;
export function ideas(): Ideas {
	store ??= createIdeas({
		getDb: db,
		onChange: notify,
		rescore: ({ judge, evidence: ev, wayId, wayConfirmed, plan }) =>
			scoreIdea({ judge, evidence: ev, facts: ideaFacts(wayConfirmed ? wayId : null, judge, plan), now: new Date(), unconfirmedWay: wayId && !wayConfirmed ? (ways().get(wayId)?.name ?? wayId) : null }),
	});
	return store;
}

const slotName = () => {
	const s = ai().describeSlot("main");
	return `${s.providerName} (${s.modelId})`;
};

const JUDGE_SYSTEM = `You are Rozi's Idea Judge. Rozi is a desktop app that helps one person earn small, quick money with AI agents.
You get one demand item: what people asked for, with quotes. Each quote has an id. You have no tools.
Turn it into one practical idea that Rozi's agents can make or do in a day or two (a small app, tool, template or service).
Score each part from 0 to 3, honestly. 3 is good for the idea:
- wtp (willingness to pay): 0 no sign, 1 a hint, 2 someone says they would pay or names a price, 3 people already pay for something like it.
  List in wtp.evidence the ids of the quotes that show paying or price. No id, no score: Rozi counts it as 0.
- competition: 3 few or weak competitors, 0 many strong free ones.
- effort (build effort): 3 a few hours, 0 weeks.
- distribution: 3 a named place where these buyers already are, 0 none.
Pick wayId only from the list of earning ways, or null. Do not guess payout facts: Rozi takes them from the way.
Estimates (agentHours, humanMinutes, pricePerSale in US dollars) are estimates: keep them honest and small.
Say plainly what Rozi's agents can do (agentCan) and what the owner must do (ownerDoes).`;

/** Judges one demand item and stores the idea. Returns the idea id. */
export async function judgeItem(itemId: string): Promise<string> {
	const item = evidence()
		.demandItems(500)
		.find((i) => i.id === itemId);
	if (!item) throw new Error("This demand item is gone.");
	const s = gateSettings();
	const wayList = ways()
		.list(s)
		.filter((v) => !v.way.hidden && v.gate.shows)
		.map((v) => `- ${v.way.id}: ${v.way.name}. ${v.way.summary}`)
		.join("\n");
	const code = randomBytes(9).toString("base64url");
	const quotes = item.evidence.map((e) => `[${e.id}] (${e.kind}, ${e.publishedAt?.slice(0, 10) ?? e.capturedAt.slice(0, 10)}) ${e.quote}`).join("\n");
	const by = slotName();
	const r = await direct((signal) =>
		ai().generateStructured(
			{
				schema: JudgeOut,
				system: `${JUDGE_SYSTEM}\n${getSetup(repos).aiImages ? "" : "AI images are off: needsAiImages true means the idea fails.\n"}\n${untrustedRules(code)}`,
				prompt: `Earning ways:\n${wayList || "(none)"}\n\nDemand item: ${item.title}\nWho: ${item.who}\nNeed: ${item.need}\n\nQuotes:\n${wrapUntrusted(quotes, "demand quotes", code)}`,
			},
			{ slot: "main", purpose: "agent.idea-judge", abortSignal: signal },
		),
	);
	const judge = r.value;
	const wayId = judge.wayId && ways().get(judge.wayId) ? judge.wayId : null;
	// The first score is a placeholder: add() scores again from the stored rows (real source ids, Scam Guard marks).
	const ev: IdeaEvidence[] = item.evidence.map((e) => ({ id: e.id, kind: e.kind, authorHash: e.authorHash, sourceId: e.id, url: e.url, quote: e.quote, date: e.publishedAt ?? e.capturedAt, blocked: false }));
	const id = ideas().add({ judge: { ...judge, wayId }, result: scoreIdea({ judge, evidence: ev, facts: ideaFacts(null, judge, null), now: new Date() }), evidenceIds: item.evidence.map((e) => e.id), origin: "demand", demandItemId: item.id, wayId, judgedBy: by });
	const v = ideas().view(id);
	activity().add({ actor: "idea-judge", kind: "run", ref: id, outcome: "ok", summary: `Idea Judge: "${v.title}" scored ${v.score}${v.passed ? ", passed the gates" : `, failed ${v.result.failed.length} gate check(s)`}.` });
	return id;
}

/** Judges demand items with no idea yet. */
export async function judgeNew(max = 3): Promise<{ judged: number; message: string }> {
	const done = ideas().judgedItems();
	const todo = evidence()
		.demandItems(500)
		.filter((i) => !done.has(i.id))
		.slice(0, max);
	// Stop all ends the loop: no next item starts.
	const r = await eachUntilStopped(todo, async (it) => void (await judgeItem(it.id)));
	const judged = r.done;
	const errors = r.errors.map((e) => `"${e.item.title}": ${e.error.message}`);
	for (const e of r.errors) writeLog("ideas", "error", `Idea Judge failed on ${e.item.id}`, e.error);
	if (r.stopped) errors.push("Stopped by Stop all.");
	const message = todo.length === 0 ? "No new demand items to judge." : `Idea Judge: ${judged} of ${todo.length} item(s) judged.${errors.length ? ` Failed: ${errors.join("; ")}` : ""}`;
	return { judged, message };
}

const PLANNER_SYSTEM = `You are Rozi's Planner. You write a short plan for one idea the owner approved. You have no tools.
Small apps and tools only. Rozi never runs code; a small app is written by Rozi's Builder, a bigger one gets a build brief
for an outside coding tool that the owner runs. Be honest about size: sizeHours is agent hours to build.
needs.buildTool: the app needs a build tool chain (bundler, compiler). needs.database: it needs a database server. needs.mobile: a mobile build.
Use the pricing and offers skills for the price and the offer. Each step needs a "done" line the Verifier can check.
Pick a kill rule: stop after killDays days or killConversations buyer talks with no sale (at most 7 days and 10 talks for a quick idea).
Only $0 tools. No secrets, no customer data, no telemetry.`;

let skills: ReturnType<typeof createSkillStore> | null = null;

/** Writes (or rewrites) the plan for an approved idea. The database refuses it for an idea that is not approved. */
export async function planIdea(id: string): Promise<IdeaView> {
	const v = ideas().view(id);
	if (v.status !== "approved") throw new Error("Approve the idea first. The plan comes after your first approval.");
	if (v.build) throw new Error("A build was already asked for this plan.");
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const code = randomBytes(9).toString("base64url");
	const quotes = v.evidence.map((e) => `- (${e.kind}) ${e.quote}`).join("\n");
	const by = slotName();
	const r = await direct((signal) =>
		ai().generateStructured(
			{
				schema: PlanOut,
				system: `${skills!.systemFor("planner", PLANNER_SYSTEM, ["pricing", "offers"])}\n\n${untrustedRules(code)}`,
				prompt: `Idea: ${v.title}\n${v.summary}\nWhat Rozi's agents can do: ${v.agentCan}\nWhat the owner does: ${v.ownerDoes}\nWay: ${v.wayName ?? "none picked"}\n\nEvidence:\n${wrapUntrusted(quotes, "idea evidence", code)}`,
			},
			{ slot: "main", purpose: "agent.planner", abortSignal: signal },
		),
	);
	const out = ideas().addPlan(id, r.value, by);
	activity().add({ actor: "planner", kind: "run", ref: id, outcome: "ok", summary: `Planner: plan v${out.plan!.version} for "${v.title}" (${out.plan!.path === "builder" ? "Builder writes it" : "build brief"}, about ${r.value.sizeHours} h). Waits for your approval.` });
	return out;
}

const JOB_SYSTEM = `You read one job post that Rozi's owner pasted from a freelance site. You have no tools.
Read only what the text says. A number you give for the budget must be written in the post; otherwise null.
agentHours and humanMinutes are your honest estimates. quickFix: a small, clear fix or task, done in a day or less.
paidBid: the post or the site needs bought Connects, a paid bid or a paid plan to apply.`;

/** Reads one pasted job post (never fetches its link) and stores it with its gate result. */
export async function addJob(i: { site: JobSite; url: string | null; text: string }) {
	const text = i.text.trim();
	if (text.length < 40) throw new Error("Paste the whole job post (title, details and budget).");
	const host = i.site === "upwork" ? /^https:\/\/([a-z0-9-]+\.)*upwork\.com\//i : /^https:\/\/([a-z0-9-]+\.)*freelancer\.com\//i;
	if (i.url && !host.test(i.url)) throw new Error(`The link must be an https link on ${JOB_SITE_LABEL[i.site]}.`);
	const code = randomBytes(9).toString("base64url");
	const by = slotName();
	const r = await direct((signal) =>
		ai().generateStructured(
			{ schema: JobFacts, system: `${JOB_SYSTEM}\n\n${untrustedRules(code)}`, prompt: `Site: ${JOB_SITE_LABEL[i.site]}\n\n${wrapUntrusted(text, `job post from ${JOB_SITE_LABEL[i.site]}`, code)}` },
			{ slot: "main", purpose: "agent.job-reader", abortSignal: signal },
		),
	);
	const way = ways().get(i.site);
	const gate = jobGate({ site: i.site, text, facts: r.value, way: { ...((way?.facts ?? {}) as Partial<QuickGateInput>), aiRule: way?.aiPolicy ?? "unknown", aiImagesOn: getSetup(repos).aiImages }, now: new Date() });
	const lead = ideas().addJob({ site: i.site, url: i.url, text, facts: r.value, gate, readBy: by });
	activity().add({ actor: "owner", kind: "run", ref: lead.id, outcome: gate.passed ? "ok" : "failed", summary: `Job lead (${JOB_SITE_LABEL[i.site]}): "${r.value.title}" ${gate.passed ? "passed the gate" : `failed ${gate.failed.length} check(s)`}.` });
	return lead;
}

const FACTS_KEY = "jobs.ownerFacts";
export const ownerFacts = (): string => repos.settings.get<string>(FACTS_KEY) ?? "";

const PROPOSAL_SYSTEM = `You are Rozi's proposal writer. You draft one proposal for a job the owner pasted. You have no tools.
The owner reads the draft and sends it by hand. Follow the proposals skill exactly: claims about the owner only from the
owner's facts, with their source words; gaps like [ADD: ...] for anything missing; JSON only.`;

/** Drafts a proposal for one lead (TASK-139). Stores nothing if code still finds a problem after the repair rounds. */
export async function draftProposal(leadId: string, confirm: boolean) {
	const lead = ideas().job(leadId);
	if (lead.gate.refusal) throw new Error(`Rozi refuses this work. ${lead.gate.refusal}`);
	if (lead.gate.scamBlocked) throw new Error("Scam Guard blocked this job post. Rozi does not draft a proposal for it.");
	if (!lead.passed && !confirm) throw new Error(`This job failed ${lead.gate.failed.length} gate check(s). Look at them, then ask again to confirm.`);
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const facts = ownerFacts().trim();
	const code = randomBytes(9).toString("base64url");
	const by = slotName();
	let gaps: string[] = [];
	const r = await direct((signal) =>
		ai().generateChecked<ProposalOut>(
			{
				system: `${skills!.systemFor("proposal-writer", PROPOSAL_SYSTEM)}

${untrustedRules(code)}`,
				prompt: `Site: ${JOB_SITE_LABEL[lead.site]}

The owner's facts (the only source for claims about the owner):
${facts ? `<<<OWNER FACTS
${facts}
OWNER FACTS>>>` : "(empty: the owner gave no facts, so every claim about the owner must be an [ADD: ...] gap)"}

Job post:
${wrapUntrusted(lead.text, `job post from ${JOB_SITE_LABEL[lead.site]}`, code)}`,
				check: (reply) => {
					let parsed: ProposalOut;
					try {
						parsed = ProposalOut.parse(extractJson(reply.text));
					} catch {
						return { ok: false, problems: ['Return JSON only: {"text": ..., "claims": [...], "gaps": [...]}.'] };
					}
					const c = checkDraft(parsed, lead.text, facts);
					gaps = c.gaps;
					return c.ok ? { ok: true, value: parsed } : { ok: false, problems: c.problems };
				},
				repair: (problems) => `Rozi checked your draft and found problems:
${problems.map((p) => `- ${p}`).join("\n")}
Write the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `No draft was stored: after ${tries} tries the draft still had problems: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", purpose: "agent.proposal-writer", abortSignal: signal },
		),
	);
	const out = ideas().addProposal(leadId, r.value, gaps, by);
	activity().add({ actor: "proposal-writer", kind: "run", ref: leadId, outcome: "ok", summary: `Proposal draft for "${lead.facts.title}" (${JOB_SITE_LABEL[lead.site]}): ${gaps.length} gap(s) for you to fill. You send it.` });
	return out;
}

/** The scheduled Idea Judge job. */
export async function runIdeaJudge(): Promise<string> {
	return (await judgeNew(3)).message;
}

export function registerIdeasIpc(): void {
	const log = (v: IdeaView, summary: string) => activity().add({ actor: "owner", kind: "run", ref: v.id, outcome: "ok", summary });
	handle(ideasChannels.list, () => ideas().list(100));
	handle(ideasChannels.decide, ({ id, yes, note, confirm }) => {
		const v = ideas().decide(id, yes, note, confirm);
		log(v, `${yes ? "Approved" : "Denied"} idea "${v.title}"${yes && v.approvedFailing ? " (it failed a gate; owner confirmed)" : ""}.`);
		return v;
	});
	handle(ideasChannels.judgeNow, () => judgeNew(3));
	handle(ideasChannels.way, ({ id, fits }) => {
		const before = ideas().view(id).wayName;
		const v = ideas().confirmWay(id, fits);
		log(v, fits ? `Confirmed the way "${before}" for idea "${v.title}".` : `Dropped the way "${before}" from idea "${v.title}".`);
		return v;
	});
	handle(ideasChannels.plan, ({ id }) => planIdea(id));
	handle(ideasChannels.planPath, ({ id, path }) => {
		const before = ideas().view(id).plan?.path;
		const v = ideas().setPath(id, path);
		if (before !== path) log(v, `Changed the build path of "${v.title}" to ${path === "builder" ? "Rozi writes it (Builder)" : "build brief"} (plan v${v.plan!.version}; it needs your approval again).`);
		return v;
	});
	handle(ideasChannels.planDecide, ({ id, yes, confirm }) => {
		const v = ideas().decidePlan(id, yes, confirm);
		log(v, `${yes ? "Approved" : "Denied"} plan v${v.plan!.version} for "${v.title}".`);
		return v;
	});
	handle(ideasChannels.build, ({ id, confirm }) => {
		const v = ideas().requestBuild(id, confirm);
		log(v, `Build asked for "${v.title}" (plan v${v.build!.planVersion}, ${v.build!.path === "builder" ? "Builder" : "build brief"}). Start it on the Projects page.`);
		return v;
	});
	handle(ideasChannels.jobs, () => ideas().jobs(100));
	handle(ideasChannels.jobAdd, (i) => addJob(i));
	handle(ideasChannels.factsGet, () => ({ facts: ownerFacts() }));
	handle(ideasChannels.factsSet, ({ facts }) => {
		repos.settings.set(FACTS_KEY, facts.trim());
		return { facts: ownerFacts() };
	});
	handle(ideasChannels.draft, ({ id, confirm }) => draftProposal(id, confirm));
	handle(ideasChannels.sent, ({ id }) => {
		const j = ideas().markSent(id);
		activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Owner sent the proposal for "${j.facts.title}" (${JOB_SITE_LABEL[j.site]}) by hand.` });
		return j;
	});
	handle(ideasChannels.jobDismiss, ({ id }) => {
		ideas().dismissJob(id);
		return { ok: true as const };
	});
}
