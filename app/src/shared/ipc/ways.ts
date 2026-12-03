import { z } from "zod";
import { Way, WayGate } from "../ways/catalog";
import { QuickGateResult } from "../ways/quick-gate";
import { RuleFacts } from "../ways/recheck";
import { PolicyCheckView } from "../ways/policy";
import { defineChannel, NoInput } from "./channels";

/**
 * Earning ways catalog (Epic 5A: TASK-105 to 107, TASK-110). The Ways page itself is TASK-111.
 * Every way comes with its country and payout gate for the owner's settings, and its quick earning gate.
 */

export const ReadinessItem = z.object({ text: z.string(), kind: z.enum(["auto", "step"]), done: z.boolean(), at: z.string().nullable() });
export const RuleChange = z.object({ field: z.string(), before: z.string(), after: z.string(), text: z.string() });
export const ScamHit = z.object({ sign: z.string(), blocks: z.boolean(), text: z.string(), match: z.string() });
export const WayView = z.object({
	way: Way,
	gate: WayGate,
	quick: QuickGateResult,
	readiness: z.object({ items: z.array(ReadinessItem), ready: z.boolean(), left: z.number() }),
	/** The monthly rule recheck is due (TASK-113). */
	recheckDue: z.boolean(),
});
export type WayView = z.infer<typeof WayView>;

const Id = z.object({ id: z.string().min(1).max(60) });

export const waysChannels = {
	list: defineChannel("ways:list", NoInput, z.object({ ways: z.array(WayView) })),
	/** The owner's switch. On is refused unless the way is verified or reported and shows for the owner. */
	enable: defineChannel("ways:enable", Id.extend({ on: z.boolean() }), WayView),
	/** The owner asks to test a "test-needed" way with a real account: a Needs You task. */
	requestTest: defineChannel("ways:test:request", Id, WayView),
	/** Pause (stays on, nothing runs) or resume. */
	pause: defineChannel("ways:pause", Id.extend({ paused: z.boolean(), reason: z.string().trim().max(300).optional() }), WayView),
	/** Retire (off for good, kept in the list) or bring back. */
	retire: defineChannel("ways:retire", Id.extend({ retired: z.boolean(), reason: z.string().trim().max(300).optional() }), WayView),
	/** Tick or untick one of the way's steps (payout readiness, TASK-112). */
	/** The owner's link to the official payout page (gate rule 6). null clears it. */
	payoutLink: defineChannel("ways:payout-link", Id.extend({ url: z.string().trim().max(500).nullable() }), WayView),
	tick: defineChannel("ways:tick", Id.extend({ step: z.string().min(1).max(300), done: z.boolean() }), WayView),
	/** Monthly rule recheck (TASK-113): the owner pastes the site's current rules; an AI with no tools reads them. */
	recheck: defineChannel(
		"ways:recheck",
		Id.extend({ text: z.string().max(40_000) }),
		z.object({ outcome: z.enum(["same", "changed"]), found: RuleFacts, changes: z.array(RuleChange), warnings: z.array(ScamHit), view: WayView }),
	),
	rechecks: defineChannel("ways:rechecks", Id, z.array(z.object({ at: z.string(), outcome: z.string(), changes: z.array(RuleChange), by: z.string() }))),
	/** Policy Checker (TASK-128): an agent reads the site's own pages. Adds a run to the run queue (its queue entry id); the result comes as a check. */
	policyCheck: defineChannel("ways:policy:check", Id, z.object({ queueId: z.string() })),
	/** The agent checks and finds of a way, with each quote and code's verdict, newest first. */
	policyChecks: defineChannel("ways:policy:list", Id, z.array(PolicyCheckView)),
};

/** Push event: a way changed. The window fetches again. */
export const waysEvents = { changed: "ways:changed" } as const;
