import { z } from "zod";

/**
 * Planner output and build path (TASK-136, PLAN section 4 "Flow for app ideas" and 7c "When to use it").
 * Flow: idea -> gate -> owner approves -> plan -> owner approves -> build -> verify -> owner approves publish.
 * Code proposes the path from the plan's size; the owner can change it (a change is a new plan version).
 */

export const PlanOut = z.object({
	summary: z.string().trim().min(10).max(800).describe("What Rozi makes, for whom, in plain words."),
	buyer: z.string().trim().min(3).max(300).describe("Who pays, and where they are."),
	price: z.object({
		amountUsd: z.number().min(0).max(10000),
		model: z.enum(["one-time", "monthly", "per-job"]),
		why: z.string().trim().min(5).max(400).describe("From the pricing skill: why this price."),
	}),
	offer: z.string().trim().min(5).max(600).describe("From the offers skill: what the buyer gets, the promise, and the limits."),
	steps: z
		.array(z.object({ title: z.string().trim().min(3).max(200), done: z.string().trim().min(5).max(300).describe("How the Verifier knows this step is done.") }))
		.min(2)
		.max(12),
	sizeHours: z.number().min(0.5).max(500).describe("Agent hours to build, an honest estimate."),
	needs: z.object({ buildTool: z.boolean(), database: z.boolean(), mobile: z.boolean() }),
	risks: z.array(z.string().trim().min(3).max(200)).max(5),
	killDays: z.number().int().min(1).max(60).describe("Stop after this many days with no paying customer."),
	killConversations: z.number().int().min(1).max(100).describe("Stop after this many buyer talks with no sale."),
});
export type PlanOut = z.infer<typeof PlanOut>;

export const BuildPath = z.enum(["builder", "brief"]);
export type BuildPath = z.infer<typeof BuildPath>;

/** Small: about 1 day of agent work or less (8 hours), no build tool chain, database or mobile build. */
export const SMALL_HOURS = 8;
export function proposePath(p: Pick<PlanOut, "sizeHours" | "needs">): BuildPath {
	return p.sizeHours <= SMALL_HOURS && !p.needs.buildTool && !p.needs.database && !p.needs.mobile ? "builder" : "brief";
}
