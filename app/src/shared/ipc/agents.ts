import { z } from "zod";
import { defineChannel, NoInput, Ok } from "./channels";

/** One run in the queue, as the window sees it. */
export const QueueEntryView = z.object({
	id: z.string(),
	agent: z.string(),
	state: z.enum(["waiting", "running", "paused", "needs_consent", "done"]),
	runId: z.string().nullable(),
	/** paused / needs_consent: when the limit ends (ISO). */
	until: z.string().nullable(),
	message: z.string().nullable(),
	/** needs_consent: the paid key that could do the run now. */
	paidProvider: z.string().nullable(),
	consent: z.boolean().nullable(),
	addedAt: z.string(),
});
export type QueueEntryView = z.infer<typeof QueueEntryView>;

/** A provider at a plan or rate limit. */
export const LimitView = z.object({
	providerId: z.string(),
	providerName: z.string(),
	kind: z.enum(["session", "weekly", "rate"]),
	until: z.string(),
	message: z.string(),
	at: z.string(),
});
export type LimitView = z.infer<typeof LimitView>;

export const QueueStatus = z.object({ entries: z.array(QueueEntryView), limits: z.array(LimitView) });
export type QueueStatus = z.infer<typeof QueueStatus>;

/** One agent on the Agents and Budget page (TASK-102). Numbers come from today's records. */
export const AgentRow = z.object({
	name: z.string(),
	label: z.string(),
	job: z.string(),
	/** Null when built; else the build phase that adds it. */
	notBuilt: z.string().nullable(),
	skills: z.number(),
	runsToday: z.number(),
	tokensToday: z.number(),
	/** Known API cost today. */
	usdToday: z.number(),
	/** Paid calls today with an unknown price (not in usdToday). */
	unpricedToday: z.number(),
	working: z.number(),
	waiting: z.number(),
	lastRunAt: z.string().nullable(),
});
export type AgentRow = z.infer<typeof AgentRow>;

export const LiveRun = z.object({ id: z.string(), agent: z.string(), title: z.string(), steps: z.number(), usedTokens: z.number(), tokenLimit: z.number(), since: z.string() });
export type LiveRun = z.infer<typeof LiveRun>;

export const KeyCap = z.object({ id: z.string(), name: z.string(), capUsd: z.number(), spentUsd: z.number(), reached: z.boolean() });
export type KeyCap = z.infer<typeof KeyCap>;

export const AgentsOverview = z.object({
	day: z.string(),
	budget: z.object({ dailyLimit: z.number(), runLimit: z.number(), used: z.number(), reserved: z.number(), left: z.number() }),
	agents: z.array(AgentRow),
	/** AI calls today that were not agent runs (Local Services work, tests of a key). */
	other: z.object({ calls: z.number(), tokens: z.number(), usdToday: z.number(), unpricedToday: z.number() }),
	keys: z.array(KeyCap),
	limits: z.array(LimitView),
	live: z.array(LiveRun),
	queued: z.number(),
});
export type AgentsOverview = z.infer<typeof AgentsOverview>;

export const agentsChannels = {
	queue: defineChannel("agents:queue", NoInput, QueueStatus),
	/** The owner's answer about a paid key, for one run. */
	consent: defineChannel("agents:queue:consent", z.object({ id: z.uuid(), yes: z.boolean() }), Ok),
	/** Agents and Budget page (TASK-102). */
	overview: defineChannel("agents:overview", NoInput, AgentsOverview),
	/** "Stop all" (TASK-100): stops every running run and empties the queue. */
	stopAll: defineChannel("agents:stopAll", NoInput, z.object({ runs: z.number(), queued: z.number() })),
	/** Stops one running run. */
	stop: defineChannel("agents:stop", z.object({ id: z.uuid() }), Ok),
};

/** Push event: the queue or a limit changed. The window fetches again. */
export const agentsEvents = { changed: "agents:queue:changed" } as const;
