import { z } from "zod";
import type { Way } from "./catalog";

/**
 * Monthly rule recheck (TASK-113). The owner pastes the site's current payout
 * and AI rule text. An AI with no tools reads it as untrusted text and fills RuleFacts; code compares them with the
 * stored rules. A change pauses the way and alerts the owner. Unknown in the pasted text is never a change.
 */

export const RECHECK_DAYS = 30;

export const RuleFacts = z.object({
	/** The site pays people in the owner's country. */
	paysCountry: z.enum(["yes", "no", "unknown"]),
	aiRule: z.enum(["allowed", "disclose", "banned", "unknown"]),
	/** The site's rule on bots and automation. */
	botRule: z.enum(["allowed", "banned", "unknown"]),
	/** In US dollars. null: not stated. */
	payoutMinimumUsd: z.number().min(0).nullable(),
	/** Hold + payout cycle + bank time, worst case, in days. null: not stated. */
	payoutDaysWorst: z.number().min(0).nullable(),
	/** Money to pay before the first sale. null: not stated. */
	upfrontCostUsd: z.number().min(0).nullable(),
	/** One short sentence per fact, quoted or close to the text. */
	notes: z.array(z.string().max(300)).max(10),
});
export type RuleFacts = z.infer<typeof RuleFacts>;

export interface RuleChange {
	field: keyof Omit<RuleFacts, "notes">;
	before: string;
	after: string;
	/** Plain words for the alert. */
	text: string;
}

/** The stored rules of a way, in the same shape. */
export function storedRules(way: Pick<Way, "aiPolicy" | "botPolicy" | "facts" | "countries">, country: string | null): RuleFacts {
	const row = way.countries.find((c) => c.country === country);
	const f = way.facts as Record<string, unknown>;
	const num = (v: unknown) => (typeof v === "number" ? v : null);
	return {
		paysCountry: !row ? "unknown" : row.status === "verified" || row.status === "reported" ? "yes" : row.status === "blocked" ? "no" : "unknown",
		aiRule: way.aiPolicy,
		// Only ways Rozi touches by API or browser depend on the bot rule. Paste and local ways do not.
		botRule: way.botPolicy === "banned" ? "banned" : way.botPolicy === "api" || way.botPolicy === "browser" ? "allowed" : "unknown",
		payoutMinimumUsd: num(f["payoutMinimum"]),
		payoutDaysWorst: num(f["payoutDaysWorst"]),
		upfrontCostUsd: num(f["upfrontCost"]),
		notes: [],
	};
}

const show = (v: string | number | null) => (v === null ? "not known" : String(v));

/**
 * What changed. A known new value that differs from a known stored value is a change. Bad news is a change even
 * when the stored value was unknown: the site no longer pays the country, bans AI work, or costs money. The bot rule
 * counts only for ways Rozi touches by API or browser (stored "allowed").
 */
export function compareRules(before: RuleFacts, after: RuleFacts): RuleChange[] {
	const out: RuleChange[] = [];
	const add = (field: RuleChange["field"], text: string) => out.push({ field, before: show(before[field] as string | number | null), after: show(after[field] as string | number | null), text });
	if (after.paysCountry !== "unknown" && after.paysCountry !== before.paysCountry && (before.paysCountry !== "unknown" || after.paysCountry === "no"))
		add("paysCountry", after.paysCountry === "no" ? "The site no longer pays people in your country." : "The site now says it pays people in your country.");
	if (after.aiRule !== "unknown" && after.aiRule !== before.aiRule && (before.aiRule !== "unknown" || after.aiRule === "banned")) add("aiRule", `The AI rule is now "${after.aiRule}" (it was "${before.aiRule}").`);
	if (after.botRule !== "unknown" && before.botRule !== "unknown" && after.botRule !== before.botRule) add("botRule", `The bot rule is now "${after.botRule}" (it was "${before.botRule}").`);
	const num = (field: "payoutMinimumUsd" | "payoutDaysWorst" | "upfrontCostUsd", label: string, unit: string, badIfNew: boolean) => {
		const a = after[field];
		const b = before[field];
		if (a === null || a === b) return;
		if (b === null && !(badIfNew && a > 0)) return;
		add(field, `${label} is now ${a}${unit} (it was ${b === null ? "not known" : `${b}${unit}`}).`);
	};
	num("payoutMinimumUsd", "The payout minimum", " USD", false);
	num("payoutDaysWorst", "The payout time", " days", false);
	num("upfrontCostUsd", "The upfront cost", " USD", true);
	return out;
}

/** A recheck is due when the way is on and its last check (or the day it was turned on) is 30 days old or more. */
export function recheckDue(way: Pick<Way, "enabled" | "state" | "enabledAt" | "recheckedAt" | "category">, now: Date): boolean {
	if (!way.enabled || way.state === "retired" || way.category === "local") return false;
	const from = way.recheckedAt ?? way.enabledAt;
	if (!from) return false;
	return now.getTime() - Date.parse(from) >= RECHECK_DAYS * 86_400_000;
}
