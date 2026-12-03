import { z } from "zod";
import { CredentialForm } from "../credentials";
import { defineChannel, NoInput, Ok } from "./channels";

/**
 * One approval engine (TASK-096). It lists everything that waits for the owner and sends the answer back to
 * the thing that asked. It keeps no copy of its own: each item lives where it was made, so it survives a
 * restart with that thing (schedule slots and agent runs are in the database; the run queue is in memory,
 * like the queue itself).
 *
 * - "approval": the owner says yes or no (a schedule slot, a tool call of an agent, a paid key for one run).
 * - "needs_you": an agent stopped and asks the owner to do a step (TASK-098). Done, continue / Cannot do / Cancel.
 *
 * Denied or unanswered means nothing happens. A notification only opens the item; the answer is given in the app.
 */

export const ItemKind = z.enum(["approval", "needs_you"]);
export type ItemKind = z.infer<typeof ItemKind>;
/** "resume": a run that was cut off (power cut, crash, lost internet) asks before it goes on (TASK-101). */
/** "way-test": the owner tests an earning way with a real account (TASK-107). */
/** "publish": a store draft waits for the owner's go-live answer (TASK-143). */
export const ItemSource = z.enum(["schedule", "agent", "paid-key", "resume", "way-test", "browser", "publish", "share", "sell", "mail"]);
export type ItemSource = z.infer<typeof ItemSource>;

/** One tool call that waits for the owner. `input` is shown as text, never run in the page. */
export const CallView = z.object({ tool: z.string(), input: z.string(), reason: z.string().nullable() });
export type CallView = z.infer<typeof CallView>;

/** The Needs You card (TASK-098). The agent writes it: the page shows it as plain text. */
export const NeedsYouCard = z.object({
	goal: z.string(),
	done: z.array(z.string()),
	links: z.array(z.string()),
	/** File names inside the run's work folder. The page asks main for each image. */
	screenshots: z.array(z.string()),
	why: z.string(),
	steps: z.array(z.string()),
});
export type NeedsYouCard = z.infer<typeof NeedsYouCard>;

export const OwnerItem = z.object({
	/** `${source}:${ref}`. Stable while the item waits. */
	id: z.string(),
	kind: ItemKind,
	source: ItemSource,
	/** Slot id, run id, or queue entry id. */
	ref: z.string(),
	title: z.string(),
	summary: z.string(),
	createdAt: z.string(),
	/** When no answer turns into "no" (schedule slots). Null: it waits until answered. */
	expiresAt: z.string().nullable(),
	/** It acts outside the PC (publish, send, submit). The page says so. */
	outside: z.boolean(),
	calls: z.array(CallView),
	card: NeedsYouCard.nullable(),
	/** A credential request (TASK-114): the form the owner fills in. The values go on their own channel. */
	form: CredentialForm.optional(),
	/** Why the last answer could not be carried out (for example no tokens left today). The item still waits. */
	error: z.string().nullable(),
});
export type OwnerItem = z.infer<typeof OwnerItem>;

export const Action = z.enum(["yes", "no", "done", "cannot", "cancel"]);
export type Action = z.infer<typeof Action>;

/** An answered item, kept in memory for the page and for "work done / failed" notifications. */
export const AnsweredItem = z.object({
	item: OwnerItem,
	action: Action,
	note: z.string().nullable(),
	at: z.string(),
	/** What happened after the answer: running, done, failed, stopped, or skipped. */
	outcome: z.string(),
	detail: z.string().nullable(),
});
export type AnsweredItem = z.infer<typeof AnsweredItem>;

export const ApprovalsState = z.object({ waiting: z.array(OwnerItem), answered: z.array(AnsweredItem) });
export type ApprovalsState = z.infer<typeof ApprovalsState>;

export const approvalsChannels = {
	state: defineChannel("approvals:state", NoInput, ApprovalsState),
	decide: defineChannel("approvals:decide", z.object({ id: z.string().min(1).max(200), action: Action, note: z.string().max(1000).optional() }), Ok),
	/** One screenshot of a Needs You card, read from inside the run's work folder only. */
	screenshot: defineChannel("approvals:screenshot", z.object({ id: z.string().min(1).max(200), name: z.string().min(1).max(200) }), z.object({ dataUrl: z.string().nullable() })),
	/** The page asks where a notification click wants to go. Taken once. */
	takeOpen: defineChannel("app:open:take", NoInput, z.object({ route: z.string().nullable(), focus: z.string().nullable() })),
};

export const approvalsEvents = {
	/** The list changed. The page fetches again. */
	changed: "approvals:changed",
	/** A notification was clicked. The page calls app:open:take. */
	open: "app:open",
} as const;

/** Which actions fit which kind. */
export const ACTIONS: Record<ItemKind, Action[]> = {
	approval: ["yes", "no"],
	needs_you: ["done", "cannot", "cancel"],
};

/** The agent tool that elevates to Needs You (TASK-098). */
export const ASK_OWNER_TOOL = "ask_owner";
