import { z } from "zod";
import { EarningKind, PastePlatform } from "../earnings/earnings";
import { EarningsSummary } from "../earnings/summary";
import { defineChannel, NoInput } from "./channels";

/**
 * Earnings records (TASK-149). Gumroad sales by its API (plain code); other platforms from a pasted page, where the
 * Accountant points at lines, code reads the numbers, and the owner confirms each row. Every row has its source.
 */
export const EarningView = z.object({
	id: z.string(),
	sourceKind: z.enum(["gumroad_api", "paste"]),
	sourceRef: z.string(),
	sourceUrl: z.string(),
	platform: z.string(),
	wayId: z.string().nullable(),
	listingId: z.string().nullable(),
	kind: EarningKind,
	amountMinor: z.number(),
	currency: z.string(),
	feeMinor: z.number().nullable(),
	occurredOn: z.string().nullable(),
	label: z.string().nullable(),
	/** The exact line from the paste, or the Gumroad fields Rozi kept. */
	evidence: z.string(),
	refunded: z.boolean(),
	chargedback: z.boolean(),
	status: z.enum(["proposed", "recorded", "rejected"]),
	readBy: z.string(),
	createdAt: z.string(),
	decidedAt: z.string().nullable(),
});
export type EarningView = z.infer<typeof EarningView>;

/** A period as YYYY-MM-DD days, both ends included. Missing ends mean "all". */
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const Period = z.object({ from: Day.nullable(), to: Day.nullable() });

export const SyncResult = z.object({ added: z.number(), updated: z.number(), pages: z.number(), skipped: z.array(z.string()) });

export const earningsChannels = {
	list: defineChannel("earnings:list", NoInput, z.object({ records: z.array(EarningView), proposed: z.array(EarningView) })),
	/** Reads all sales from Gumroad's API (scope view_sales). New sales are recorded; refunds update their flag. */
	gumroadSync: defineChannel("earnings:gumroad:sync", NoInput, SyncResult),
	/** The owner pastes a platform page. Rows wait for the owner's yes. */
	paste: defineChannel("earnings:paste", z.object({ platform: PastePlatform, url: z.string().min(9).max(1000), text: z.string().min(10).max(50_000) }), z.object({ proposed: z.array(EarningView), duplicates: z.number() })),
	/** Totals per way and currency, and tokens per way (TASK-162). Same lines and rules as the export. */
	summary: defineChannel("earnings:summary", Period, EarningsSummary),
	/** The income export (TASK-163): main asks where to save the CSV file. Null when the owner cancels. */
	export: defineChannel("earnings:export", Period, z.object({ path: z.string().nullable(), lines: z.number() })),
	decide: defineChannel("earnings:decide", z.object({ id: z.string().min(1).max(100), yes: z.boolean() }), EarningView),
};
export const earningsEvents = { changed: "earnings:changed" } as const;
