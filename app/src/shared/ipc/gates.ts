import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Quick earning gate for a Local Service that may be too slow (TASK-089, PLAN section 3 "Quick earning gate").
 * Only the simple shop website has a gate: PLAN says it "may fail the 1-hour limit".
 * The service is off until the owner records a gate check that passes all nine rules.
 * Unknown counts as a fail, the same as PLAN rule 6 ("No evidence means blocked").
 *
 * The owner enters three facts that code cannot know:
 * - rule 1: the human minutes for one trial site, timed from the first talk to the hand-over;
 * - rule 4: whether the site can go live with $0 upfront (free hosting, no paid domain);
 * - rule 5: three live priced listings for shop websites, seen in the last 7 days, with links.
 * Rules 2, 3, 6, 7, 8 and 9 are the same as for every other Local Service.
 */

export const GATED_SERVICES = ["website"] as const;
export const GatedService = z.enum(GATED_SERVICES);
export type GatedService = z.infer<typeof GatedService>;
export const isGated = (service: string): service is GatedService => (GATED_SERVICES as readonly string[]).includes(service);

export const GATE_MAX_HUMAN_MINUTES = 60;
export const GATE_DEMAND_DAYS = 7;
export const GATE_DEMAND_LINKS = 3;

export const GateInput = z.object({
	/** Owner minutes for one trial job. null: not timed yet. */
	humanMinutes: z.number().int().min(1).max(10_000).nullable().default(null),
	/** The site goes live with no money paid first. */
	freeToPublish: z.boolean().default(false),
	/** Links to live priced listings or job posts for this service. */
	demandLinks: z.array(z.string().trim().max(500)).max(10).default([]),
	/** The day the owner saw the listings (YYYY-MM-DD). */
	demandSeenOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
});
export type GateInput = z.infer<typeof GateInput>;

export const GateRule = z.object({ n: z.number().int(), title: z.string(), pass: z.boolean(), note: z.string() });
export type GateRule = z.infer<typeof GateRule>;

/** What the database keeps, under the settings key "gate:<service>". */
export const GateRecord = z.object({ input: GateInput, rules: z.array(GateRule), passed: z.boolean(), checkedAt: z.string() });
export type GateRecord = z.infer<typeof GateRecord>;

export const GateView = z.object({
	service: GatedService,
	label: z.string(),
	/** null: never checked, so the service is off. */
	record: GateRecord.nullable(),
	/** The rules for the record, or for an empty check when there is no record. */
	rules: z.array(GateRule),
	passed: z.boolean(),
});
export type GateView = z.infer<typeof GateView>;

const DAY_MS = 86_400_000;
const isLink = (s: string) => /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(s);

/** The nine rules for one input. Pure: tests and the page call it with any clock. */
export function checkGate(input: GateInput, now: Date): GateRule[] {
	const m = input.humanMinutes;
	const links = [...new Set(input.demandLinks.map((l) => l.trim()).filter(isLink))];
	const seen = input.demandSeenOn ? Date.parse(`${input.demandSeenOn}T00:00:00`) : NaN;
	const age = Number.isNaN(seen) ? null : Math.floor((now.getTime() - seen) / DAY_MS);
	const demandNote =
		links.length < GATE_DEMAND_LINKS
			? `${links.length} of ${GATE_DEMAND_LINKS} links to live priced listings or job posts.`
			: age === null
				? "Enter the day you saw the listings."
				: age < 0
					? "The day you saw the listings is in the future."
					: age > GATE_DEMAND_DAYS
						? `The listings were seen ${age} days ago. Look again: the rule is ${GATE_DEMAND_DAYS} days.`
						: `${links.length} live listings, seen ${age === 0 ? "today" : `${age} days ago`}.`;
	return [
		{
			n: 1,
			title: "Build: 1 hour of human time at most",
			pass: m !== null && m <= GATE_MAX_HUMAN_MINUTES,
			note:
				m === null
					? "Not timed yet. Time one trial site: the talk with the shop, the facts, the check, putting it online and teaching the shop."
					: m <= GATE_MAX_HUMAN_MINUTES
						? `${m} minutes for one trial site.`
						: `${m} minutes for one trial site. The limit is ${GATE_MAX_HUMAN_MINUTES}.`,
		},
		{ n: 2, title: "Payout: 30 days at most", pass: true, note: "The shop pays you by Raast or wallet, the same day." },
		{ n: 3, title: "Minimum: reachable in 5 sales", pass: true, note: "No payout minimum." },
		{
			n: 4,
			title: "Cost: $0 upfront",
			pass: input.freeToPublish,
			note: input.freeToPublish
				? "The site goes online with free hosting and no paid domain."
				: "Not confirmed. A paid domain or paid hosting fails this rule, unless the shop pays for it first.",
		},
		{ n: 5, title: `Demand: ${GATE_DEMAND_LINKS} live priced listings in the last ${GATE_DEMAND_DAYS} days`, pass: links.length >= GATE_DEMAND_LINKS && age !== null && age >= 0 && age <= GATE_DEMAND_DAYS, note: demandNote },
		{ n: 6, title: "Route: payout evidence or test-only", pass: true, note: "Marked test-only (PLAN section 3)." },
		{ n: 7, title: "Rules: the site's AI rule is known", pass: true, note: "A local service. No AI writes the site: code builds it from the facts you type." },
		{ n: 8, title: "Distribution: a named channel and action", pass: true, note: "You offer it to shops you know, by hand. No bulk messages." },
		{ n: 9, title: "Kill rule", pass: true, note: "The kill rule starts with the first order: 7 days or 10 conversations." },
	];
}

export const gatesChannels = {
	get: defineChannel("gates:get", z.object({ service: GatedService }), GateView),
	/** Checks the input against the nine rules and records the result. A fail keeps (or turns) the service off. */
	check: defineChannel("gates:check", z.object({ service: GatedService, input: GateInput }), GateView),
};
