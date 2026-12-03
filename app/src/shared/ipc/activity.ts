import { z } from "zod";
import { defineChannel } from "./channels";

/** Activity Log (TASK-099) and daily summary (TASK-103). */

export const ACTIVITY_KINDS = ["run", "tool", "slot", "answer", "stop_all", "recovery", "way", "credential", "browser"] as const;
export const ActivityKind = z.enum(ACTIVITY_KINDS);
export type ActivityKind = z.infer<typeof ActivityKind>;

export const ActivityOutcome = z.enum(["ok", "failed", "stopped", "waiting"]);
export type ActivityOutcome = z.infer<typeof ActivityOutcome>;

export const ActivityEntry = z.object({
	id: z.string(),
	at: z.string(),
	/** Agent name, "scheduler", "owner" or "rozi". */
	actor: z.string(),
	kind: ActivityKind,
	way: z.string().nullable(),
	platform: z.string().nullable(),
	runId: z.string().nullable(),
	ref: z.string().nullable(),
	outcome: ActivityOutcome.nullable(),
	summary: z.string(),
});
export type ActivityEntry = z.infer<typeof ActivityEntry>;

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const ActivityQuery = z.object({
	/** Local day YYYY-MM-DD. Missing: all days. */
	day: Day.optional(),
	actor: z.string().max(60).optional(),
	kind: ActivityKind.optional(),
	way: z.string().max(80).optional(),
	platform: z.string().max(80).optional(),
	/** Older than this time (ISO), for "Show more". */
	before: z.string().max(40).optional(),
	limit: z.number().int().min(1).max(500).default(100),
});
export type ActivityQuery = z.input<typeof ActivityQuery>;

export const ActivityFacets = z.object({ actors: z.array(z.string()), ways: z.array(z.string()), platforms: z.array(z.string()) });
export type ActivityFacets = z.infer<typeof ActivityFacets>;

export const ActivityPage = z.object({ entries: z.array(ActivityEntry), more: z.boolean(), facets: ActivityFacets });
export type ActivityPage = z.infer<typeof ActivityPage>;

/** What happened on one local day and what it cost. Built from the records, never by AI. */
export const DaySummary = z.object({
	day: z.string(),
	/** stopped: ended by Stop all or Cancel. cutOff: cut by a power cut, a crash or lost internet (they ask before going on). */
	runs: z.object({ started: z.number(), finished: z.number(), failed: z.number(), stopped: z.number(), cutOff: z.number(), waiting: z.number() }),
	toolCalls: z.number(),
	toolFailures: z.number(),
	ownerAnswers: z.number(),
	scheduled: z.object({ done: z.number(), failed: z.number(), asked: z.number() }),
	stopAll: z.number(),
	ai: z.object({
		calls: z.number(),
		failed: z.number(),
		tokens: z.number(),
		/** Known API cost in USD. */
		usd: z.number(),
		/** Paid calls whose price Rozi does not know: their cost is not in `usd`. */
		unpriced: z.number(),
		byProvider: z.array(z.object({ name: z.string(), calls: z.number(), tokens: z.number(), usd: z.number(), billing: z.string() })),
	}),
	orders: z.object({ newOrders: z.number(), delivered: z.number(), paidPkr: z.number() }),
	/** One line per fact, in plain words. Empty day: one line that says so. */
	lines: z.array(z.string()),
});
export type DaySummary = z.infer<typeof DaySummary>;

export const activityChannels = {
	list: defineChannel("activity:list", ActivityQuery, ActivityPage),
	summary: defineChannel("activity:summary", z.object({ day: Day.optional() }).optional(), DaySummary),
};

/** Push event: a new entry. The window fetches again. */
export const activityEvents = { changed: "activity:changed" } as const;
