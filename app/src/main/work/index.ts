import { agentHost } from "../agents";
import { repos } from "../db/repos";
import { createWork, recoverWork, VERIFIER_AGENT, type Work, type WorkKind } from "./work";

/** Kinds of work. Each feature registers its own at start-up, before the first use of work(). */
const kinds: WorkKind[] = [];
let instance: Work | null = null;

export function registerWorkKind(kind: WorkKind): void {
	if (instance) throw new Error("Register work kinds before work() is first used.");
	if (kinds.some((k) => k.kind === kind.kind)) throw new Error(`Work kind registered twice: ${kind.kind}`);
	kinds.push(kind);
}

/**
 * At start-up. Does not need the kinds. Work being checked goes back to open (Claim done again), so a Verifier
 * run that was cut off is not needed: it ends, and does not ask "Go on?" (TASK-101).
 */
export const recoverWorkItems = (): number => {
	for (const r of repos.agentRuns.list({ where: { status: "interrupted", agent: VERIFIER_AGENT } })) agentHost().cancel(r.id, "The check starts again when you claim the work done; this Verifier run is not needed.");
	return recoverWork(repos);
};

/** The app's work items. The Verifier runs as a normal agent run (own worker, limits, usage rows). */
export function work(): Work {
	instance ??= createWork({
		repos,
		kinds,
		runVerifier: async (task) => {
			const host = agentHost();
			const run = await host.wait(await host.start(task));
			// Cut off (lost internet, killed worker): the check fails now and is done again with Claim done, so the
			// run itself ends and does not ask "Go on?" later.
			if (run.status === "interrupted") host.cancel(run.id, "The check failed because the run was cut off. Claim the work done again.");
			return run;
		},
	});
	return instance;
}
