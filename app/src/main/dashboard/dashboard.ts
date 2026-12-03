import type { DashboardToday } from "@shared/ipc/dashboard";
import type { Repos } from "../db/repos";
import { getSettings, type LoginPref } from "../settings/settings";

/**
 * Data sources for the Dashboard. Each later feature registers its own:
 * approvals (Phase 4), Needs You (Phase 4), income (Phase 10), AI usage and cost (Phase 2).
 * A source that is not registered shows as "not built yet" (null), never as a fake 0.
 */
export interface DashboardSources {
	approvals?: () => number;
	needsYou?: () => number;
	/** Rupees recorded for the given local day. */
	incomePkr?: (day: string) => number;
	/** Tokens and dollars used on the given local day. */
	usage?: (day: string) => { tokens: number; usd: number };
}

/** Local calendar day, YYYY-MM-DD (not UTC: Pakistan is UTC+5, so UTC would split the day at 5 am). */
export function localDay(now: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Start and end of a local day as ISO (UTC) times, for created_at range queries. */
export function dayRange(day: string): { from: string; to: string } {
	const [y, m, d] = day.split("-").map(Number);
	return { from: new Date(y!, m! - 1, d!).toISOString(), to: new Date(y!, m! - 1, d! + 1).toISOString() };
}

export function getToday(r: Repos, login: LoginPref, sources: DashboardSources, now = new Date()): DashboardToday {
	const day = localDay(now);
	const s = getSettings(r, login);
	const usage = sources.usage?.(day) ?? null;
	return {
		date: day,
		approvals: sources.approvals?.() ?? null,
		needsYou: sources.needsYou?.() ?? null,
		incomePkr: sources.incomePkr?.(day) ?? null,
		cost: { tokensUsed: usage?.tokens ?? null, tokenLimit: s.budget.dailyTokens, usd: usage?.usd ?? null },
		country: s.country,
		payoutMethods: Number(s.payout.localBank) + Number(s.payout.mobileWallet) + Number(s.payout.payoneer),
	};
}
