import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/** A number on the Dashboard. null means the feature that makes it is not built yet. */
const Count = z.number().int().min(0).nullable();

export const DashboardToday = z.object({
	/** Local date, YYYY-MM-DD. The Dashboard always shows today only. */
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	approvals: Count,
	needsYou: Count,
	/** Income recorded today, in Pakistani rupees. */
	incomePkr: z.number().min(0).nullable(),
	cost: z.object({
		tokensUsed: Count,
		/** Daily token limit from Settings. */
		tokenLimit: z.number().int().min(0),
		usd: z.number().min(0).nullable(),
	}),
	/** Setup summary, so the owner sees what the earning ways are filtered by. */
	country: z.string().nullable(),
	payoutMethods: z.number().int().min(0).max(3),
});
export type DashboardToday = z.infer<typeof DashboardToday>;

export const dashboardChannels = {
	today: defineChannel("dashboard:today", NoInput, DashboardToday),
};

/** Push event: something on the Dashboard changed. The page fetches again. */
export const dashboardEvents = { changed: "dashboard:changed" } as const;
