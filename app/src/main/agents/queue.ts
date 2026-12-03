import type { AgentRun } from "@shared/models";
import { LimitPause } from "../ai/routing";
import type { RunTask } from "./host";

/**
 * The run queue (PLAN section 9, "Rate limits").
 *
 * Runs wait here and start one after the other. Before each start the queue asks the router
 * where the run would go:
 * - The provider is at a plan or rate limit: the run waits ("paused") until the limit ends.
 *   The queue shows the time and starts it again by itself then.
 * - The subscription is at its limit and a paid key could do the run now: the queue asks the
 *   owner ("needs_consent"). One answer is for one run only. Yes: the run goes on the paid key.
 *   No: it waits for the subscription. When the limit ends first, the run goes on at no cost.
 * - A run that hits a limit while it works stops at its last checkpoint and waits the same way.
 *   It goes on from there; finished steps are not done again.
 *
 * The queue lives in memory. Runs and their checkpoints are in agent_runs.
 */

export type QueueState = "waiting" | "running" | "paused" | "needs_consent" | "done";

export interface QueueEntry {
	id: string;
	agent: string;
	state: QueueState;
	/** The agent run, once it started. */
	runId: string | null;
	/** paused / needs_consent: when the limit ends (ISO). */
	until: string | null;
	/** paused / needs_consent: why, in words for the owner. */
	message: string | null;
	/** needs_consent: the paid key that could do the run now. */
	paidProvider: string | null;
	/** The owner's answer about a paid key for this run. null: not asked or not answered. */
	consent: boolean | null;
	addedAt: string;
}

export interface QueueHost {
	start(task: RunTask): Promise<string>;
	resume(id: string, approvals?: undefined, opts?: { paidFallback?: boolean }): Promise<void>;
	wait(id: string): Promise<AgentRun>;
	get(id: string): AgentRun | null;
}

export interface QueueDeps {
	host: QueueHost;
	/** The router's answer for a task: null when it can start now, else the LimitPause. */
	probe: (task: RunTask, paidFallback: boolean) => LimitPause | null;
	/** Runs at the same time. Default 1. */
	concurrency?: number;
	now?: () => number;
	/** After every change (for the window and notifications). */
	onChange?: (entries: QueueEntry[]) => void;
	/** A run needs the owner's OK for a paid key. */
	onAsk?: (entry: QueueEntry) => void;
	setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

type Item = QueueEntry & { task: RunTask; waiters: ((r: AgentRun | null) => void)[]; result: AgentRun | null };

/** setTimeout cannot wait longer than about 24.8 days. Rozi wakes up earlier and checks again. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export function createRunQueue(deps: QueueDeps) {
	const items: Item[] = [];
	const now = () => deps.now?.() ?? Date.now();
	const limit = Math.max(1, deps.concurrency ?? 1);
	const setTimer =
		deps.setTimer ??
		((fn: () => void, ms: number) => {
			const t = setTimeout(fn, Math.min(MAX_TIMER_MS, Math.max(0, ms)));
			t.unref?.();
			return { cancel: () => clearTimeout(t) };
		});
	let timer: { cancel(): void } | null = null;
	let pumping = false;
	let again = false;

	const view = (it: Item): QueueEntry => ({
		id: it.id,
		agent: it.agent,
		state: it.state,
		runId: it.runId,
		until: it.until,
		message: it.message,
		paidProvider: it.paidProvider,
		consent: it.consent,
		addedAt: it.addedAt,
	});
	const changed = () => deps.onChange?.(items.map(view));
	const set = (it: Item, patch: Partial<QueueEntry>) => Object.assign(it, patch);

	/** Wakes the queue when the soonest limit ends. */
	const arm = () => {
		timer?.cancel();
		timer = null;
		const times = items.filter((i) => (i.state === "paused" || i.state === "needs_consent") && i.until).map((i) => Date.parse(i.until!));
		if (!times.length) return;
		timer = setTimer(() => {
			timer = null;
			void pump();
		}, Math.min(...times) - now() + 50);
	};

	async function run(it: Item): Promise<void> {
		const paid = it.consent === true;
		try {
			if (it.runId) await deps.host.resume(it.runId, undefined, { paidFallback: paid });
			else {
				it.runId = await deps.host.start({ ...it.task, paidFallback: paid });
				changed();
			}
			const r = await deps.host.wait(it.runId);
			if (r.status === "finished" && r.stopReason === "rate_limited") {
				// Hit a limit while it worked (or just before it started). Probe again on the next pump.
				set(it, { state: "waiting" });
			} else finish(it, r);
		} catch (err) {
			// resume() refuses (for example the day's token limit): end the entry, keep the run as it is.
			finish(it, it.runId ? deps.host.get(it.runId) : null, (err as Error).message);
		}
	}

	function finish(it: Item, r: AgentRun | null, message?: string) {
		set(it, { state: "done", until: null, message: message ?? null, paidProvider: null });
		it.result = r;
		for (const w of it.waiters.splice(0)) w(r);
	}

	async function pump(): Promise<void> {
		if (pumping) {
			again = true;
			return;
		}
		pumping = true;
		try {
			do {
				again = false;
				for (const it of items) {
					if (items.filter((i) => i.state === "running").length >= limit) break;
					if (it.state === "done" || it.state === "running") continue;
					// needs_consent stays until the owner answers, unless the limit ends first.
					const p = deps.probe(it.task, it.consent === true);
					if (p) {
						const ask = !!p.paidInstead && it.consent === null;
						const before = it.state;
						set(it, { state: ask ? "needs_consent" : "paused", until: p.until, message: p.message, paidProvider: p.paidInstead?.providerName ?? null });
						if (ask && before !== "needs_consent") deps.onAsk?.(view(it));
						continue;
					}
					set(it, { state: "running", until: null, message: null, paidProvider: null });
					void run(it).then(() => {
						changed();
						void pump();
					});
				}
			} while (again);
		} finally {
			pumping = false;
		}
		arm();
		changed();
	}

	return {
		/** Adds a run. It starts when it is its turn and the router has a provider for it. */
		add(task: RunTask): string {
			const it: Item = {
				id: crypto.randomUUID(),
				agent: task.agent,
				state: "waiting",
				runId: null,
				until: null,
				message: null,
				paidProvider: null,
				consent: null,
				addedAt: new Date(now()).toISOString(),
				task,
				waiters: [],
				result: null,
			};
			items.push(it);
			void pump();
			return it.id;
		},

		/** The owner's answer about a paid key, for this one run. */
		consent(id: string, yes: boolean): void {
			const it = items.find((i) => i.id === id);
			if (!it) throw new Error("This run is no longer in the queue.");
			if (it.state !== "needs_consent") throw new Error("This run is not waiting for an answer.");
			set(it, { consent: yes, state: yes ? "waiting" : "paused" });
			void pump();
		},

		/** Check again now (at resume from sleep, or after the owner cleared a limit). */
		pump: () => pump(),

		/** Resolves when the entry is done, with its run (null when it never started). */
		wait(id: string): Promise<AgentRun | null> {
			const it = items.find((i) => i.id === id);
			if (!it) return Promise.reject(new Error("Not in the queue."));
			if (it.state === "done") return Promise.resolve(it.result);
			return new Promise((r) => it.waiters.push(r));
		},

		list: (): QueueEntry[] => items.map(view),

		/** Removes done entries. */
		prune(): void {
			for (let i = items.length - 1; i >= 0; i--) if (items[i]!.state === "done") items.splice(i, 1);
			changed();
		},

		/**
		 * "Stop all" (TASK-100): every run that waits in the queue (waiting, paused at a limit, or asking about a
		 * paid key) is taken out and never starts. Runs that work now are stopped by the host. Returns how many.
		 */
		stopAll(): number {
			timer?.cancel();
			timer = null;
			let n = 0;
			for (const it of items) {
				if (it.state === "done" || it.state === "running") continue;
				finish(it, it.runId ? deps.host.get(it.runId) : null, "Stopped by Stop all.");
				n++;
			}
			changed();
			return n;
		},

		stop(): void {
			timer?.cancel();
			timer = null;
		},
	};
}

export type RunQueue = ReturnType<typeof createRunQueue>;

/** The app's probe: route the task and catch the pause. Other errors are left for start() to save. */
export function probeWith(resolve: (task: RunTask, paidFallback: boolean) => unknown): QueueDeps["probe"] {
	return (task, paidFallback) => {
		try {
			resolve(task, paidFallback);
			return null;
		} catch (err) {
			return err instanceof LimitPause ? err : null;
		}
	};
}
