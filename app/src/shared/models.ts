/**
 * Row shapes for the app database, as main and the renderer see them (camelCase).
 * JSON columns are typed loosely here; their real schemas arrive with the features that own them.
 */
type Json = unknown;
type Stamps = { createdAt: string; updatedAt: string };

export type Provider = Stamps & {
	id: string;
	kind: string;
	name: string;
	baseUrl: string | null;
	/** Cached model list: { ids: string[], fetchedAt: string }. */
	models: Json;
	/** Sealed with safeStorage. Never sent to the renderer. */
	secret: Uint8Array | null;
	enabled: boolean;
	defaultModel: string | null;
	isDefault: boolean;
	/** Result of the last connection test; null = never tested. */
	testOk: boolean | null;
	testError: string | null;
	testedAt: string | null;
};

/** One model call. Written for every attempt, failed ones included. */
export type AiUsage = Stamps & {
	id: string;
	providerId: string | null;
	providerKind: string;
	providerName: string;
	model: string;
	slot: string | null;
	purpose: string;
	attempt: number;
	ok: boolean;
	error: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** null when the price of the model is not known. */
	costUsd: number | null;
	billing: "api" | "free" | "subscription" | "unknown";
	durationMs: number;
	/** The agent run this call belongs to; null for calls outside an agent run. */
	runId: string | null;
};

/** One agent run. Main saves a checkpoint after every step, so a killed run goes on from its last step. */
export type AgentRun = Stamps & {
	id: string;
	agent: string;
	slot: string;
	runner: "api" | "subscription";
	status: "running" | "needs_approval" | "interrupted" | "finished";
	/** Set when the run ends or pauses: done, max_steps, budget, aborted, rate_limited, needs_approval, cut_off, loop, no_progress, error. */
	stopReason: string | null;
	/** What to do: system rules, prompt, tool names, limits. */
	task: Json;
	/** Messages up to the last checkpoint. */
	messages: Json;
	/** RunState: tag code, taint, used tokens, approval secret. Never sent to the renderer. */
	state: Json;
	/** Tool calls that wait for the owner. */
	pending: Json;
	steps: number;
	usedTokens: number;
	text: string | null;
	error: string | null;
	retryAfter: string | null;
	workerPid: number | null;
	workdir: string | null;
	/** How many times a worker was started for this run. */
	starts: number;
	checkpointAt: string | null;
};

/** One check on a work item. Every check starts failing (passed: false). */
export type WorkCheck = {
	name: string;
	/** "code": a function decides. "verifier": a separate Verifier agent run decides. */
	by: "code" | "verifier";
	passed: boolean;
	detail: string | null;
	at: string | null;
	/** The Verifier run that decided, for "verifier" checks. */
	runId: string | null;
};

/**
 * One piece of agent work (an idea, a listing, a brief...). Code decides "done" (PLAN rule 8):
 * the status is "done" only when every check passed. A database trigger enforces it too.
 */
export type WorkItem = Stamps & {
	id: string;
	kind: string;
	title: string;
	payload: Json;
	/** The agent run that made it. Its Verifier must be a different, fresh run. */
	makerRunId: string | null;
	status: "open" | "checking" | "done";
	checks: WorkCheck[];
	claimedAt: string | null;
	doneAt: string | null;
};

/** A Local Services order (TASK-066). Customer data stays on this PC. */
export type Order = Stamps & {
	id: string;
	customerName: string;
	customerContact: string | null;
	service: string;
	request: string;
	pricePkr: number;
	status: "open" | "delivered" | "cancelled";
	deliveredAt: string | null;
	cancelledAt: string | null;
	/** The owner keeps this order's customer files: they are never due for deletion (TASK-071). */
	keepFiles: boolean;
	/** When the owner last deleted the order's customer files. */
	filesDeletedAt: string | null;
	/** Check before delivery (TASK-072): ticked item id -> when. */
	checks: Record<string, string>;
	/** Set when every item of the service's list is ticked. Delivery needs it (migration 8 trigger). */
	checkedAt: string | null;
};

/** One payment the owner recorded by hand. */
export type OrderPayment = Stamps & {
	id: string;
	orderId: string;
	amountPkr: number;
	method: "raast" | "wallet";
	paidAt: string;
};

/** One Sales Kit (TASK-074). id is the service id. */
export type SalesKit = Stamps & {
	id: string;
	prices: { item: string; pricePkr: number }[];
	pricesAt: string | null;
	kit: { olxTitle: string; olxBody: string; statusText: string; sampleTitle: string; sampleText: string } | null;
	madeAt: string | null;
	model: string | null;
};

/** The work Rozi makes for one order (TASK-077). id is the order id. data depends on the service. */
export type ServiceWork = Stamps & {
	id: string;
	service: string;
	data: Record<string, unknown>;
	madeAt: string | null;
	model: string | null;
};

/** Kill rule trial of one Local Service (TASK-076). id is the service id. */
export type ServiceTrial = Stamps & {
	id: string;
	state: "trying" | "paused" | "retired";
	startedAt: string;
	chats: number;
	stoppedAt: string | null;
};

/** Scheduler (TASK-092). */
export type Schedule = Stamps & {
	id: string;
	name: string;
	job: string;
	way: string | null;
	/** "HH:MM", 24 hours, in timeZone. */
	time: string;
	/** Weekdays, 0 = Sunday. */
	days: number[];
	timeZone: string;
	missedPolicy: "ask" | "skip";
	paused: boolean;
	nextRunAt: string | null;
};

export type ScheduleSlot = Stamps & {
	id: string;
	scheduleId: string;
	slotAt: string;
	state: "asking" | "running" | "done" | "failed" | "skipped" | "expired";
	missed: boolean;
	reason: string | null;
	result: string | null;
	decidedAt: string | null;
	finishedAt: string | null;
};
