import { z } from "zod";

/**
 * Quick earning gate (TASK-110, PLAN section 3 "Quick earning gate", rule 11). Code rejects an idea or a way on
 * any failure. Unknown counts as a failure: "No evidence means blocked" and "Unknown means blocked".
 * Pure: the finders (Phase 7), the Ideas page and tests call it with any clock.
 *
 * The Local Services website gate (src/shared/ipc/gates.ts, TASK-089) asks the owner for the three facts a
 * local service needs; this one takes every fact, for any way.
 */

export const GATE_LIMITS = {
	/** Rule 1: agent time per item. The target is 8 hours. */
	agentHoursMax: 48,
	agentHoursTarget: 8,
	/** Rule 1: human time per item. */
	humanMinutesMax: 60,
	/** Rule 2: hold + cycle + bank time, worst case. */
	payoutDaysMax: 30,
	/** Rule 3: the payout minimum is reached within this many sales. */
	salesForMinimum: 5,
	/** Rule 5: live priced listings or job posts, seen in the last N days. */
	demandLinks: 3,
	demandDays: 7,
	/** Rule 9: the kill rule. */
	killDaysMax: 7,
	killConversationsMax: 10,
} as const;

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const QuickGateInput = z.object({
	/** Rule 1: the item needs AI images, and whether AI image generation is on in Settings (TASK-109). */
	needsAiImages: z.boolean().default(false),
	aiImagesOn: z.boolean().default(false),
	/** Rule 1. null: not known. */
	agentHours: z.number().min(0).nullable().default(null),
	humanMinutes: z.number().min(0).nullable().default(null),
	/** Rule 2: hold + payout cycle + bank time, worst case, in days. */
	payoutDaysWorst: z.number().min(0).nullable().default(null),
	/** Rule 3: in one currency. Minimum 0 means no minimum. */
	payoutMinimum: z.number().min(0).nullable().default(null),
	pricePerSale: z.number().min(0).nullable().default(null),
	/** Rule 4: money to pay before the first sale (fees, deposits, tools). */
	upfrontCost: z.number().min(0).nullable().default(null),
	/** Rule 4: paid boosts, subscriptions or bought Connects are needed. */
	paidExtras: z.boolean().default(false),
	/** Rule 5. */
	namedBuyer: z.string().trim().max(200).nullable().default(null),
	demandLinks: z.array(z.object({ url: z.string().trim().max(500), seenOn: Day })).max(20).default([]),
	/** Rule 6: "evidence" needs an https link to the official payout page. */
	route: z.enum(["evidence", "test-only", "none"]).default("none"),
	evidenceUrl: z.string().trim().max(500).nullable().default(null),
	/** Rule 7: the site's rule on AI-made work. */
	aiRule: z.enum(["allowed", "disclose", "banned", "unknown"]).default("unknown"),
	/** Rule 8. */
	channel: z.string().trim().max(200).nullable().default(null),
	humanAction: z.string().trim().max(200).nullable().default(null),
	/** Rule 9: the plan stops after this many days or conversations with no paying customer. */
	killDays: z.number().int().min(0).nullable().default(null),
	killConversations: z.number().int().min(0).nullable().default(null),
});
export type QuickGateInput = z.infer<typeof QuickGateInput>;

export const QuickGateRule = z.object({ n: z.number().int(), title: z.string(), pass: z.boolean(), note: z.string() });
export type QuickGateRule = z.infer<typeof QuickGateRule>;
export const QuickGateResult = z.object({ passed: z.boolean(), rules: z.array(QuickGateRule), failed: z.array(z.number().int()) });
export type QuickGateResult = z.infer<typeof QuickGateResult>;

const DAY_MS = 86_400_000;
const isHttps = (s: string | null) => !!s && /^https:\/\/[^\s/]+\.[^\s]+$/i.test(s);
const isLink = (s: string) => /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(s);
const filled = (s: string | null) => !!s && s.trim().length > 0;
const n = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(2));

/** The nine rules. `passed` is true only when every rule passes. */
export function quickGate(raw: Partial<QuickGateInput>, now: Date): QuickGateResult {
	const i = QuickGateInput.parse(raw);
	const L = GATE_LIMITS;
	const rules: QuickGateRule[] = [];
	const add = (num: number, title: string, pass: boolean, note: string) => rules.push({ n: num, title, pass, note });

	// 1. Build
	{
		const a = i.agentHours;
		const h = i.humanMinutes;
		const noImages = i.needsAiImages && !i.aiImagesOn;
		const pass = !noImages && a !== null && h !== null && a <= L.agentHoursMax && h <= L.humanMinutesMax;
		const parts = [
			...(noImages ? ["it needs AI images, and AI image generation is off in Settings"] : []),
			a === null ? "agent time not known" : a > L.agentHoursMax ? `${n(a)} agent hours (limit ${L.agentHoursMax})` : `${n(a)} agent hours${a > L.agentHoursTarget ? ` (target ${L.agentHoursTarget})` : ""}`,
			h === null ? "human time not known" : h > L.humanMinutesMax ? `${n(h)} human minutes (limit ${L.humanMinutesMax})` : `${n(h)} human minutes`,
		];
		add(1, `Build: ${L.agentHoursMax / 24} days of agent time and ${L.humanMinutesMax} human minutes per item at most`, pass, `${parts.join(", ")}.`);
	}
	// 2. Payout
	{
		const d = i.payoutDaysWorst;
		add(2, `Payout: ${L.payoutDaysMax} days at most, worst case`, d !== null && d <= L.payoutDaysMax, d === null ? "Payout time not known." : `${n(d)} days from sale to bank, worst case${d > L.payoutDaysMax ? ` (limit ${L.payoutDaysMax})` : ""}.`);
	}
	// 3. Minimum
	{
		const m = i.payoutMinimum;
		const p = i.pricePerSale;
		const pass = m === 0 || (m !== null && p !== null && p > 0 && m <= L.salesForMinimum * p);
		const note = m === null ? "Payout minimum not known." : m === 0 ? "No payout minimum." : p === null || p <= 0 ? `Minimum ${n(m)}, but the price per sale is not known.` : `Minimum ${n(m)} needs ${Math.ceil(m / p)} sales at ${n(p)}${m > L.salesForMinimum * p ? ` (limit ${L.salesForMinimum})` : ""}.`;
		add(3, `Minimum: reached within ${L.salesForMinimum} sales`, pass, note);
	}
	// 4. Cost
	{
		const c = i.upfrontCost;
		const pass = c === 0 && !i.paidExtras;
		add(4, "Cost: $0 upfront, no paid boosts, subscriptions or Connects", pass, c === null ? "Upfront cost not known." : c > 0 ? `${n(c)} must be paid first.` : i.paidExtras ? "It needs paid boosts, a subscription or bought Connects." : "Nothing to pay first.");
	}
	// 5. Demand
	{
		const fresh = new Map<string, number>();
		for (const l of i.demandLinks) {
			if (!isLink(l.url)) continue;
			const age = Math.floor((now.getTime() - Date.parse(`${l.seenOn}T00:00:00`)) / DAY_MS);
			if (age >= 0 && age <= L.demandDays) fresh.set(l.url.toLowerCase(), age);
		}
		const buyer = filled(i.namedBuyer);
		const pass = buyer || fresh.size >= L.demandLinks;
		add(5, `Demand: a named buyer, or ${L.demandLinks} live priced listings or job posts in the last ${L.demandDays} days`, pass, buyer ? `Named buyer: ${i.namedBuyer}.` : `${fresh.size} of ${L.demandLinks} live listings seen in the last ${L.demandDays} days, with links.`);
	}
	// 6. Route
	{
		const pass = (i.route === "evidence" && isHttps(i.evidenceUrl)) || i.route === "test-only";
		add(6, "Route: official payout evidence, or marked test-only", pass, i.route === "test-only" ? "Marked test-only: the owner tests it with a real account first." : i.route === "evidence" ? (isHttps(i.evidenceUrl) ? `Payout evidence: ${i.evidenceUrl}` : "Evidence is named, but there is no https link to it.") : "No payout evidence. No evidence means blocked.");
	}
	// 7. Rules
	{
		const r = i.aiRule;
		add(7, "Rules: the site's AI rule is checked and allows the work", r === "allowed" || r === "disclose", r === "unknown" ? "The site's AI rule is not known. Unknown means blocked." : r === "banned" ? "The site bans AI-made work." : r === "disclose" ? "AI is allowed when it is disclosed." : "AI-made work is allowed.");
	}
	// 8. Distribution
	{
		const pass = filled(i.channel) && filled(i.humanAction);
		add(8, "Distribution: a named channel and a named human action before the build", pass, pass ? `${i.channel}; the owner: ${i.humanAction}.` : !filled(i.channel) ? "No channel is named." : "No human action is named.");
	}
	// 9. Kill rule
	{
		const d = i.killDays;
		const c = i.killConversations;
		const pass = d !== null && c !== null && d <= L.killDaysMax && c <= L.killConversationsMax;
		add(9, `Kill rule: stop after ${L.killDaysMax} days or ${L.killConversationsMax} conversations with no paying customer`, pass, d === null || c === null ? "No kill rule is set." : pass ? `Stops after ${d} days or ${c} conversations.` : `Stops only after ${d} days or ${c} conversations (limit ${L.killDaysMax} and ${L.killConversationsMax}).`);
	}
	const failed = rules.filter((r) => !r.pass).map((r) => r.n);
	return { passed: failed.length === 0, rules, failed };
}
