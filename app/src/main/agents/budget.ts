import type { BudgetPrefs } from "@shared/ipc/settings";

/**
 * Token limits (PLAN section 5): one limit per run and one per local day, both from Settings.
 *
 * The ledger for a day is the usage log (ai_usage) plus holds. Before a run starts, the host
 * reserves the tokens the run may use. The hold shrinks as the run's usage rows arrive
 * and ends when the worker ends. So two runs that start together cannot both take the
 * last tokens of the day, and a run never gets more than the day has left.
 */

/** A run is not started with less than this. Smaller grants would stop at the first step. */
export const MIN_RUN_TOKENS = 2_000;

export interface BudgetStatus {
	dailyLimit: number;
	runLimit: number;
	/** Tokens in today's usage rows. */
	used: number;
	/** Tokens held for live runs and not yet in the usage rows. */
	reserved: number;
	/** What a new run or call can still use today. Never below 0. */
	left: number;
}

export class BudgetError extends Error {
	constructor(
		message: string,
		readonly reason: "daily" | "run",
	) {
		super(message);
		this.name = "BudgetError";
	}
}

export interface BudgetDeps {
	limits: () => BudgetPrefs;
	/** Tokens (input + output) in today's usage rows, for the owner's local day. */
	usedToday: () => number;
}

type Hold = { amount: number; recorded: number };

export function createBudget(deps: BudgetDeps) {
	const holds = new Map<string, Hold>();

	const reserved = () => {
		let n = 0;
		for (const h of holds.values()) n += Math.max(0, h.amount - h.recorded);
		return n;
	};

	const status = (): BudgetStatus => {
		const l = deps.limits();
		const used = deps.usedToday();
		const r = reserved();
		return { dailyLimit: l.dailyTokens, runLimit: l.runTokens, used, reserved: r, left: Math.max(0, l.dailyTokens - used - r) };
	};

	return {
		status,

		/**
		 * Holds tokens for one start of a run. Returns the new token limit for the run
		 * (a total, counted like RunState.usedTokens). Throws BudgetError when the run
		 * or the day has too little left. Synchronous, so two starts cannot race.
		 */
		reserve(runId: string, taskRunTokens: number, alreadyUsed: number): number {
			if (holds.has(runId)) throw new Error("This run already holds tokens.");
			const s = status();
			const runLimit = Math.min(taskRunTokens, s.runLimit);
			const want = runLimit - alreadyUsed;
			if (want <= 0) throw new BudgetError(`This run has used its token limit (${runLimit.toLocaleString("en-US")} tokens).`, "run");
			const grant = Math.min(want, s.left);
			if (grant < Math.min(MIN_RUN_TOKENS, want)) {
				throw new BudgetError(
					`The daily token limit is reached (${s.dailyLimit.toLocaleString("en-US")} tokens). The run can start tomorrow, or after you raise the limit in Settings.`,
					"daily",
				);
			}
			holds.set(runId, { amount: grant, recorded: 0 });
			return alreadyUsed + grant;
		},

		/** A usage row of this run reached the log: that part of the hold is now in `used`. */
		recorded(runId: string, tokens: number): void {
			const h = holds.get(runId);
			if (h && tokens > 0) h.recorded += tokens;
		},

		/** The run's worker ended. Its usage rows stay; the rest of the hold is free again. */
		release(runId: string): void {
			holds.delete(runId);
		},

		/** For one-off AI calls outside agent runs. Throws when the day has nothing left. */
		check(): void {
			const s = status();
			if (s.left <= 0) throw new BudgetError(`The daily token limit is reached (${s.dailyLimit.toLocaleString("en-US")} tokens). Raise it in Settings, or wait until tomorrow.`, "daily");
		},

		holds: () => holds.size,
	};
}

export type Budget = ReturnType<typeof createBudget>;
