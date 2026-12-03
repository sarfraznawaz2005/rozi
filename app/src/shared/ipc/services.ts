import { z } from "zod";
import { defineChannel, NoInput } from "./channels";
import { ServiceId } from "./orders";

/**
 * Kill rule for Local Services (TASK-076, PLAN "Quick earning gate" rule 9):
 * stop a service after 7 days or 10 human conversations with no paying customer.
 *
 * A trial starts when the owner clicks Start, or with the first order for the service.
 * Conversations = the chats the owner counts by hand (people who asked and did not buy)
 * + the orders added since the start. A payment on a not-cancelled order of the service,
 * made since the start, is a paying customer: the rule then no longer applies.
 * When the rule fires, the owner pauses or retires the service, or tries again (a new start).
 */
export const KILL_DAYS = 7;
export const KILL_CONVERSATIONS = 10;

/** What the database keeps per service. No row: the owner has not started it yet. */
export const TrialState = z.enum(["trying", "paused", "retired"]);
export type TrialState = z.infer<typeof TrialState>;

/**
 * What the owner sees:
 * not_started, trying (inside the rule), earning (a paying customer came), kill (the rule fired),
 * paused, retired, off (the quick earning gate did not pass yet, TASK-089: no orders, no trial, no Sales Kit).
 */
export const ServiceState = z.enum(["not_started", "trying", "earning", "kill", "paused", "retired", "off"]);
export type ServiceState = z.infer<typeof ServiceState>;

/** "Other" is not one service, so it has no trial. */
export const TrialService = ServiceId.exclude(["other"]);
export type TrialService = z.infer<typeof TrialService>;

export const ServiceStatus = z.object({
	service: TrialService,
	label: z.string(),
	state: ServiceState,
	startedAt: z.string().nullable(),
	stoppedAt: z.string().nullable(),
	/** Whole days since the start. */
	days: z.number().int(),
	/** Chats the owner counted by hand. */
	chats: z.number().int(),
	/** Orders added since the start. */
	orders: z.number().int(),
	/** chats + orders. */
	conversations: z.number().int(),
	/** Rupees paid since the start, on orders that are not cancelled. */
	paidPkr: z.number().int(),
	/** kill: why, in words for the owner. */
	reason: z.string().nullable(),
});
export type ServiceStatus = z.infer<typeof ServiceStatus>;

export const servicesChannels = {
	list: defineChannel("services:list", NoInput, z.array(ServiceStatus)),
	/** Start, or start again after a pause, a retire or the kill rule: the clock and the chats go back to 0. */
	start: defineChannel("services:start", z.object({ service: TrialService }), ServiceStatus),
	/** One more (or one less, for a mistake) conversation with no sale. Trying services only. */
	chat: defineChannel("services:chat", z.object({ service: TrialService, delta: z.union([z.literal(1), z.literal(-1)]) }), ServiceStatus),
	stop: defineChannel("services:stop", z.object({ service: TrialService, how: z.enum(["paused", "retired"]) }), ServiceStatus),
};
