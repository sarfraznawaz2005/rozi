import { z } from "zod";
import type { QuickGateInput } from "./quick-gate";

/**
 * Earning ways catalog (TASK-105, PLAN section 3 "Country gate"). Each way stores, per country: the payout
 * methods that work, the evidence, the day it was checked, and a status. It also stores the site's AI rule,
 * its bot rule, its API, its cost and the owner's steps.
 *
 * Status per country:
 * - verified: an official page shows the payout works (needs a link);
 * - reported: a source says it works, not yet seen on an official page or a real account;
 * - test-needed: the owner tests it with a real account first (a Needs You task);
 * - blocked: it does not work, or it fails a rule. The reason says why.
 */

export const WAY_STATUSES = ["verified", "reported", "test-needed", "blocked"] as const;
export const WayStatus = z.enum(WAY_STATUSES);
export type WayStatus = z.infer<typeof WayStatus>;

/** The same keys as the Setup payout methods (src/shared/ipc/setup.ts PayoutMethods). */
export const PayoutMethod = z.enum(["localBank", "mobileWallet", "payoneer"]);
export type PayoutMethod = z.infer<typeof PayoutMethod>;
export const METHOD_LABEL: Record<PayoutMethod, string> = { localBank: "Local bank", mobileWallet: "Mobile wallet", payoneer: "Payoneer" };

/** Where PLAN section 3 lists the way. */
export const WayCategory = z.enum(["local", "ranked", "test_only", "payoneer", "hidden", "blocked", "human_only", "ai_marketplace", "crypto", "long_term", "off", "slow", "failed", "unchecked", "training"]);
export type WayCategory = z.infer<typeof WayCategory>;
export const CATEGORY_LABEL: Record<WayCategory, string> = {
	local: "Local Services",
	ranked: "Ranked ways",
	test_only: "Test one real account first",
	payoneer: "Payoneer on",
	hidden: "Hidden until a real payout",
	blocked: "Blocked",
	human_only: "Human-only work",
	ai_marketplace: "AI marketplaces",
	crypto: "Crypto agent networks",
	long_term: "Long-term",
	off: "Off: too slow or too much",
	slow: "Slow",
	failed: "Failed a check",
	unchecked: "Not checked yet",
	training: "Training, not income",
};

export const AiPolicy = z.enum(["allowed", "disclose", "banned", "unknown"]);
export type AiPolicy = z.infer<typeof AiPolicy>;
/** How Rozi may touch the site: its API, the owner pastes, the browser with the owner, never, or no site at all. */
export const BotPolicy = z.enum(["api", "paste", "browser", "banned", "none", "unknown"]);
export type BotPolicy = z.infer<typeof BotPolicy>;

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const WayCountry = z.object({
	country: z.string().length(2),
	status: WayStatus,
	methods: z.array(PayoutMethod),
	evidenceUrl: z.string().regex(/^https:\/\/\S+$/).nullable(),
	evidenceNote: z.string().nullable(),
	checkedOn: Day.nullable(),
	reason: z.string().trim().min(1),
});
export type WayCountry = z.infer<typeof WayCountry>;

/** Facts for the quick earning gate (src/shared/ways/quick-gate.ts). Estimates from PLAN; null is unknown. */
export type WayFacts = Partial<QuickGateInput>;

export const WaySeed = z.object({
	id: z.string().regex(/^[a-z0-9-]{2,60}$/),
	name: z.string().min(1),
	category: WayCategory,
	summary: z.string().min(1),
	agentDoes: z.string().nullable(),
	ownerDoes: z.string().nullable(),
	aiPolicy: AiPolicy,
	botPolicy: BotPolicy,
	api: z.string().nullable(),
	cost: z.string().nullable(),
	humanSteps: z.array(z.string()),
	facts: z.record(z.string(), z.unknown()),
	needsAiImages: z.boolean(),
	hidden: z.boolean(),
	countries: z.array(WayCountry).min(1),
});
export type WaySeed = z.infer<typeof WaySeed>;

/** active: it runs when on. paused: it stays on, but nothing runs. retired: off for good (kept, so the seed does not add it again). */
export const WayState = z.enum(["active", "paused", "retired"]);
export type WayState = z.infer<typeof WayState>;

export const Way = WaySeed.extend({
	/** Empty when every country row was removed: the way then shows nowhere. */
	countries: z.array(WayCountry),
	enabled: z.boolean(),
	state: WayState,
	stateReason: z.string().nullable(),
	enabledAt: z.string().nullable(),
	/** The owner's ticks on the way's steps: step text -> the day it was done. */
	readiness: z.record(z.string(), z.string()),
	recheckedAt: z.string().nullable(),
	recheckAskedAt: z.string().nullable(),
	source: z.enum(["seed", "finder", "owner"]),
	/** The site's address as an agent found it (TASK-128/129). Never proof on its own. */
	website: z.string().nullable().default(null),
	testRequestedAt: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type Way = z.infer<typeof Way>;

/** What the owner's settings say. */
export interface GateSettings {
	country: string | null;
	payout: Record<PayoutMethod, boolean>;
	aiImages: boolean;
}

export const WayGate = z.object({
	/** The way shows in the list of ways the owner can use. */
	shows: z.boolean(),
	/** The owner may turn it on (verified or reported, and it shows). */
	canEnable: z.boolean(),
	/** The owner must test it with a real account first. */
	needsTest: z.boolean(),
	/** It runs: it is on, not paused or retired, and it still passes the gate now (a later change of country or payout stops it). */
	active: z.boolean(),
	status: WayStatus.nullable(),
	/** Why it is hidden, or what it needs. Plain words for the page. */
	reason: z.string(),
	/** The owner's payout methods that work for it. */
	methods: z.array(PayoutMethod),
});
export type WayGate = z.infer<typeof WayGate>;

/**
 * Country and payout gate (TASK-107). Pure, and it denies by default: no country, no row for the country,
 * "blocked", a hidden way, an AI image way with AI images off, or no enabled payout method all mean hidden.
 */
export function countryGate(way: Pick<Way, "hidden" | "needsAiImages" | "countries"> & { enabled?: boolean; state?: WayState }, s: GateSettings): WayGate {
	const hide = (reason: string, status: WayStatus | null = null): WayGate => ({ shows: false, canEnable: false, needsTest: false, active: false, status, reason, methods: [] });
	if (!s.country) return hide("Pick your country in Setup first.");
	const row = way.countries.find((c) => c.country === s.country);
	if (!row) return hide(`No payout for ${s.country} is known.`);
	if (row.status === "blocked") return hide(row.reason, row.status);
	if (way.hidden) return hide(row.reason, row.status);
	if (way.needsAiImages && !s.aiImages) return hide("It needs AI images. AI image generation is off in Settings.", row.status);
	const methods = row.methods.filter((m) => s.payout[m]);
	if (methods.length === 0) {
		const want = row.methods.map((m) => METHOD_LABEL[m]).join(" or ");
		return hide(want ? `It pays only by ${want}. Turn it on in Settings to see this way.` : "No payout method is known.", row.status);
	}
	const canEnable = row.status === "verified" || row.status === "reported";
	const needsTest = row.status === "test-needed";
	return {
		shows: true,
		canEnable,
		needsTest,
		// Paused and retired ways never run.
		active: canEnable && !!way.enabled && (way.state ?? "active") === "active",
		status: row.status,
		reason: needsTest ? `Test it with a real account first. ${row.reason}` : row.reason,
		methods,
	};
}

export interface ReadinessItem {
	text: string;
	/** "auto": Rozi knows it from the settings and the catalog. "step": the owner ticks it. */
	kind: "auto" | "step";
	done: boolean;
	/** The day the owner ticked it. */
	at: string | null;
}

/**
 * Payout readiness (TASK-112): what the owner must finish before earnings from this way can arrive.
 * Two items come from Rozi's own facts (a payout method that works is on; the payout works for the country),
 * the rest are the way's owner steps, ticked by the owner.
 */
export function readinessOf(way: Pick<Way, "humanSteps" | "readiness" | "countries" | "hidden" | "needsAiImages">, gate: WayGate): { items: ReadinessItem[]; ready: boolean; left: number } {
	const items: ReadinessItem[] = [
		{ text: gate.methods.length ? `A payout method it pays by is on (${gate.methods.map((m) => METHOD_LABEL[m]).join(", ")})` : "A payout method it pays by is on", kind: "auto", done: gate.methods.length > 0, at: null },
		{ text: "Its payout is known to work for your country", kind: "auto", done: gate.status === "verified" || gate.status === "reported", at: null },
		...way.humanSteps.map((t) => ({ text: t, kind: "step" as const, done: !!way.readiness[t], at: way.readiness[t] ?? null })),
	];
	const left = items.filter((i) => !i.done).length;
	return { items, ready: left === 0, left };
}
