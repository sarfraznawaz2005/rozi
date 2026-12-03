/**
 * One-call agents with no tools (Idea Judge, Planner, job reader): Stop all aborts their model calls. A call aborted
 * this way throws StoppedError, and loops stop on it instead of starting the next call.
 */
export class StoppedError extends Error {
	constructor() {
		super("Stopped by Stop all.");
		this.name = "StoppedError";
	}
}

const calls = new Set<AbortController>();

export async function directAgentCall<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const c = new AbortController();
	calls.add(c);
	try {
		return await fn(c.signal);
	} catch (err) {
		if (c.signal.aborted) throw new StoppedError();
		throw err;
	} finally {
		calls.delete(c);
	}
}

/** Stop all: aborts every one-call agent's model call. Returns how many. */
export function abortDirectCalls(): number {
	const n = calls.size;
	for (const c of calls) c.abort(new Error("Stopped by Stop all."));
	return n;
}

/** Runs `fn` on each item in turn. A StoppedError ends the loop; other errors are collected and the loop goes on. */
export async function eachUntilStopped<T>(items: T[], fn: (item: T) => Promise<void>): Promise<{ done: number; errors: { item: T; error: Error }[]; stopped: boolean }> {
	let done = 0;
	const errors: { item: T; error: Error }[] = [];
	for (const it of items) {
		try {
			await fn(it);
			done++;
		} catch (err) {
			if (err instanceof StoppedError) return { done, errors, stopped: true };
			errors.push({ item: it, error: err as Error });
		}
	}
	return { done, errors, stopped: false };
}
