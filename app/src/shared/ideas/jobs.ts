import { z } from "zod";
import { screenRequest } from "../orders/rules";
import { scamCheck } from "../scam/guard";
import { GATE_LIMITS, quickGate, type QuickGateInput, type QuickGateResult } from "../ways/quick-gate";

/**
 * Job Leads (TASK-137, PLAN "Job feeds"). The owner pastes one Upwork or Freelancer.com job. Rozi never fetches the
 * link, reads no feed and calls no API. A model with no tools reads the text (untrusted); code checks the numbers,
 * then runs the quick-fix filter, the refusal rules, Scam Guard and the quick earning gate. Unknown fails.
 */

export const JobSite = z.enum(["upwork", "freelancer"]);
export type JobSite = z.infer<typeof JobSite>;
export const JOB_SITE_LABEL: Record<JobSite, string> = { upwork: "Upwork", freelancer: "Freelancer.com" };

export const JobFacts = z.object({
	title: z.string().trim().min(3).max(200),
	pay: z.enum(["fixed", "hourly", "unknown"]),
	budgetUsd: z.number().min(0).max(1_000_000).nullable().describe("The budget as written in the post, in US dollars, or null."),
	agentHours: z.number().min(0).max(500).nullable().describe("Honest estimate of AI agent hours to do the work."),
	humanMinutes: z.number().min(0).max(10000).nullable().describe("Owner minutes: send the proposal, talk, deliver."),
	quickFix: z.boolean().describe("A small, clear fix or task, done in a day or less."),
	quickFixWhy: z.string().trim().min(3).max(300),
	paidBid: z.boolean().describe("The post or site needs bought Connects, a paid bid or a paid plan to apply."),
	skills: z.array(z.string().trim().min(1).max(60)).max(10),
});
export type JobFacts = z.infer<typeof JobFacts>;

/** A number from the model counts only when it is written in the pasted text ("$25", "25 USD", "25.00"). */
export function numberInText(n: number | null, text: string): boolean {
	if (n === null) return false;
	const nums = (text.replace(/,(?=\d{3}\b)/g, "").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
	return nums.some((x) => Math.abs(x - n) < 0.005);
}

export const JobGate = z.object({
	passed: z.boolean(),
	quickFix: z.boolean(),
	budgetChecked: z.boolean(),
	refusal: z.string().nullable(),
	scamBlocked: z.boolean(),
	quick: z.object({ passed: z.boolean(), failed: z.array(z.number()), rules: z.array(z.object({ n: z.number(), title: z.string(), pass: z.boolean(), note: z.string() })) }),
	failed: z.array(z.string()),
	warnings: z.array(z.string()),
});
export type JobGate = z.infer<typeof JobGate>;

/** `way` facts come from the upwork or freelancer way, never from the model. */
export function jobGate(o: { site: JobSite; text: string; facts: JobFacts; way: Partial<QuickGateInput>; now: Date }): JobGate {
	const f = o.facts;
	const budgetChecked = numberInText(f.budgetUsd, o.text);
	const quickFix = f.quickFix && f.agentHours !== null && f.agentHours <= GATE_LIMITS.agentHoursTarget;
	const refusals = screenRequest(o.text);
	const refusal = refusals.length ? refusals.map((r) => r.reason).join(" ") : null;
	const scam = scamCheck(o.text);
	const quick: QuickGateResult = quickGate(
		{
			...o.way,
			agentHours: f.agentHours,
			humanMinutes: f.humanMinutes,
			// The job's own budget is the price of this one sale; a budget not in the text is unknown.
			pricePerSale: budgetChecked ? f.budgetUsd : null,
			paidExtras: o.way.paidExtras || f.paidBid,
			// The client of this post is the buyer (rule 5); the owner sends each proposal (rule 8).
			namedBuyer: `The client of this ${JOB_SITE_LABEL[o.site]} job post`,
			channel: JOB_SITE_LABEL[o.site],
			humanAction: o.site === "upwork" ? "Send the proposal" : "Send the bid",
			killDays: GATE_LIMITS.killDaysMax,
			killConversations: 1,
		},
		o.now,
	);
	const failed = [
		...(!quickFix ? [`Not a quick fix: ${f.quickFix ? `about ${f.agentHours ?? "unknown"} agent hours; at most ${GATE_LIMITS.agentHoursTarget}.` : f.quickFixWhy}`] : []),
		...(f.budgetUsd !== null && !budgetChecked ? [`The budget $${f.budgetUsd} is not written in the post, so it counts as unknown.`] : []),
		...(refusal ? [`Rozi refuses this work. ${refusal}`] : []),
		...(scam.blocked ? ["Scam Guard said Blocked."] : []),
		...quick.rules.filter((r) => !r.pass).map((r) => `Quick gate rule ${r.n} (${r.title}): ${r.note}`),
	];
	const warnings = scam.hits.map((h) => `${h.blocks ? "Blocked" : "Warning"}: ${h.text}`);
	return { passed: quickFix && !refusal && !scam.blocked && quick.passed, quickFix, budgetChecked, refusal, scamBlocked: scam.blocked, quick, failed, warnings };
}
