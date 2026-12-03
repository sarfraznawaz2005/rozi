import { z } from "zod";
import { quickGate, type QuickGateInput, type QuickGateResult } from "../ways/quick-gate";

/**
 * Idea Judge scoring (TASK-134, PLAN "Idea scoring"). Pure, like quickGate: the Ideas page, the Judge and tests call
 * it with any clock.
 *
 * Score: 0.30 Demand + 0.30 Willingness to pay + 0.15 Competition + 0.10 Build effort + 0.15 Distribution.
 * Each part is 0 to 3 (Rozi's scale, written in PLAN): 3 is always good for the idea.
 * - Demand (code): different authors among the cited quotes. 0 none, 1 one or two, 2 three or four, 3 five or more.
 * - Willingness to pay (model, checked): 0 no sign, 1 a hint, 2 someone says they would pay or names a price,
 *   3 people already pay for something like it. It counts only with an evidence id code gave the model, and above 1
 *   only when one of those quotes talks about paying or price.
 * - Competition (model): 3 few or weak competitors, 0 many strong free ones.
 * - Build effort (model): 3 a few hours, 0 weeks.
 * - Distribution (model): 3 a named channel where the buyers already are, 0 none.
 * Gates: the quick earning gate first, then at least 5 authors, 2 source kinds and willingness to pay 2 or more.
 * An idea with no citation scores 0.
 */

export const PART_KEYS = ["demand", "wtp", "competition", "effort", "distribution"] as const;
export type PartKey = (typeof PART_KEYS)[number];
export const WEIGHTS: Record<PartKey, number> = { demand: 0.3, wtp: 0.3, competition: 0.15, effort: 0.1, distribution: 0.15 };
export const PART_LABEL: Record<PartKey, string> = { demand: "Demand", wtp: "Willingness to pay", competition: "Competition", effort: "Build effort", distribution: "Distribution" };
export const MIN_AUTHORS = 5;
export const MIN_SOURCES = 2;
export const MIN_WTP = 2;

const Part = z.object({ score: z.number().int().min(0).max(3), why: z.string().trim().min(1).max(300) });

/** What the Judge model returns. It never sees author names; it cites evidence by the ids code gave it. */
export const JudgeOut = z.object({
	title: z.string().trim().min(5).max(120).describe("The product or service idea, in a few words."),
	summary: z.string().trim().min(10).max(600).describe("What Rozi would make or do, and for whom."),
	agentCan: z.string().trim().min(5).max(400).describe("What Rozi's agents can do for this idea."),
	ownerDoes: z.string().trim().min(5).max(400).describe("What the owner must do (talk to buyers, publish, get paid)."),
	wtp: Part.extend({ evidence: z.array(z.string().max(60)).max(10).describe("Ids of the quotes that show paying or price.") }),
	competition: Part,
	effort: Part,
	distribution: Part,
	wayId: z.string().max(60).nullable().describe("The id of the earning way (from the list) where it would sell, or null."),
	channel: z.string().trim().max(200).nullable().describe("Where the buyers are (a named place)."),
	humanAction: z.string().trim().max(200).nullable().describe("The one thing the owner does to reach buyers."),
	agentHours: z.number().min(0).max(500).nullable(),
	humanMinutes: z.number().min(0).max(10000).nullable(),
	pricePerSale: z.number().min(0).max(100000).nullable().describe("In US dollars."),
	needsAiImages: z.boolean(),
});
export type JudgeOut = z.infer<typeof JudgeOut>;

/** One cited quote as code knows it. */
export interface IdeaEvidence {
	id: string;
	kind: string;
	/** Salted author hash, or null (then the source counts as one author). */
	authorHash: string | null;
	sourceId: string;
	url: string | null;
	quote: string;
	/** When the item was written or pasted (ISO). */
	date: string | null;
	/** Scam Guard said "Blocked" on this source. */
	blocked: boolean;
}

export const PAY_WORDS = /\b(?:pay|paid|paying|price|priced|pricing|buy|bought|purchase|subscription|subscribe|fee|cost|costs|charge|charged|worth|budget|rs\.?|pkr|usd|dollars?|rupees?)\b|[$€£₨]/i;

export const IdeaResult = z.object({
	score: z.number().min(0).max(100),
	parts: z.record(z.string(), z.object({ score: z.number(), why: z.string() })),
	authors: z.number(),
	sources: z.number(),
	citations: z.number(),
	quick: z.object({ passed: z.boolean(), failed: z.array(z.number()), rules: z.array(z.object({ n: z.number(), title: z.string(), pass: z.boolean(), note: z.string() })) }),
	/** The evidence gates after the quick gate. */
	evidence: z.object({ authors: z.boolean(), sources: z.boolean(), wtp: z.boolean() }),
	passed: z.boolean(),
	/** Plain reasons for each failed gate. */
	failed: z.array(z.string()),
	warnings: z.array(z.string()),
});
export type IdeaResult = z.infer<typeof IdeaResult>;

const demandScore = (authors: number) => (authors >= 5 ? 3 : authors >= 3 ? 2 : authors >= 1 ? 1 : 0);

/**
 * Scores one idea. `facts` are the quick gate facts from the way (payout, route, AI rule) and from the plan
 * estimates; demand links come from the dated, linked evidence of the last 7 days.
 */
export function scoreIdea(o: {
	judge: JudgeOut;
	evidence: IdeaEvidence[];
	facts: Partial<QuickGateInput>;
	now: Date;
	/** The way the Judge picked, when the owner has not confirmed it yet: its facts do not count, and it is a failed check. */
	unconfirmedWay?: string | null;
}): IdeaResult {
	const ev = o.evidence;
	const ids = new Set(ev.map((e) => e.id));
	const authors = new Set(ev.map((e) => e.authorHash ?? `src:${e.sourceId}`)).size;
	const sources = new Set(ev.map((e) => e.kind)).size;
	const cited = o.judge.wtp.evidence.filter((id) => ids.has(id));
	const payQuote = ev.some((e) => cited.includes(e.id) && PAY_WORDS.test(e.quote));
	const wtp = cited.length === 0 ? 0 : payQuote ? o.judge.wtp.score : Math.min(1, o.judge.wtp.score);
	const parts: Record<PartKey, { score: number; why: string }> = {
		demand: { score: demandScore(authors), why: `${authors} different author(s) in ${ev.length} quote(s).` },
		wtp: { score: wtp, why: cited.length === 0 ? "No quote was cited for paying, so it counts 0." : !payQuote && o.judge.wtp.score > 1 ? `Capped at 1: no cited quote talks about paying or price. ${o.judge.wtp.why}` : o.judge.wtp.why },
		competition: { score: o.judge.competition.score, why: o.judge.competition.why },
		effort: { score: o.judge.effort.score, why: o.judge.effort.why },
		distribution: { score: o.judge.distribution.score, why: o.judge.distribution.why },
	};
	const raw = PART_KEYS.reduce((s, k) => s + WEIGHTS[k] * parts[k].score, 0);
	const score = ev.length === 0 ? 0 : Math.round((raw / 3) * 100);
	// Rule 5: dated links from the last 7 days count as "real asks" (PLAN: demand with URLs from the evidence store).
	const week = o.now.getTime() - 7 * 86_400_000;
	const demandLinks = ev
		.filter((e) => e.url && e.date && Date.parse(e.date) >= week)
		.map((e) => ({ url: e.url!, seenOn: e.date!.slice(0, 10) }))
		.filter((l, i, a) => a.findIndex((x) => x.url === l.url) === i)
		.slice(0, 20);
	const quick: QuickGateResult = quickGate({ ...o.facts, demandLinks, needsAiImages: o.judge.needsAiImages }, o.now);
	const gates = { authors: authors >= MIN_AUTHORS, sources: sources >= MIN_SOURCES, wtp: wtp >= MIN_WTP };
	const failed = [
		...(o.unconfirmedWay ? [`The Judge picked the way "${o.unconfirmedWay}". Its payout facts count only after you confirm it fits.`] : []),
		...quick.rules.filter((r) => !r.pass).map((r) => `Quick gate rule ${r.n} (${r.title}): ${r.note}`),
		...(ev.length === 0 ? ["No citation: the score is 0."] : []),
		...(!gates.authors ? [`${authors} author(s); at least ${MIN_AUTHORS} are needed.`] : []),
		...(!gates.sources ? [`${sources} kind(s) of source; at least ${MIN_SOURCES} are needed.`] : []),
		...(!gates.wtp ? [`Willingness to pay is ${wtp}; at least ${MIN_WTP} is needed.`] : []),
	];
	const warnings = ev.some((e) => e.blocked) ? ["Scam Guard said Blocked on a cited source. Check it before you approve."] : [];
	return { score, parts, authors, sources, citations: ev.length, quick, evidence: gates, passed: !o.unconfirmedWay && quick.passed && ev.length > 0 && gates.authors && gates.sources && gates.wtp, failed, warnings };
}
