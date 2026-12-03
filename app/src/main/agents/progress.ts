import { createHash } from "node:crypto";

/**
 * Failure controls (PLAN section 5):
 * - Loop breaker: the same tool with the same input, called `maxRepeats` times in one run, trips it.
 *   That call does not run, and the run stops with "loop".
 * - No-artifact stop: an agent that has tools which make artifacts (saved leads, ideas, drafts...)
 *   stops with "no_progress" after `noArtifactSteps` model steps in a row without one.
 *
 * Both runners use it through runTool (ToolContext.progress) and their step events.
 * The counts live in RunState.progress, so a resumed run goes on counting.
 */

export const DEFAULT_MAX_REPEATS = 3;
export const DEFAULT_NO_ARTIFACT_STEPS = 8;

export interface ProgressState {
	/** Call fingerprint -> times called. */
	calls: Record<string, number>;
	stepsSinceArtifact: number;
	artifacts: number;
}

export interface ProgressLimits {
	/** Identical calls allowed is this minus 1. Default 3 (the third identical call trips). */
	maxRepeats?: number;
	/** 0 turns it off. Default 8, only when the agent has an artifact tool. */
	noArtifactSteps?: number;
}

export type Trip = { reason: "loop" | "no_progress"; message: string };

export const newProgress = (): ProgressState => ({ calls: {}, stepsSinceArtifact: 0, artifacts: 0 });
export const copyProgress = (p: ProgressState | undefined): ProgressState => (p ? { calls: { ...p.calls }, stepsSinceArtifact: p.stepsSinceArtifact, artifacts: p.artifacts } : newProgress());

/** JSON with sorted keys, so {a,b} and {b,a} are the same call. */
function stable(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
	if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
	const o = v as Record<string, unknown>;
	return `{${Object.keys(o)
		.filter((k) => o[k] !== undefined)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
		.join(",")}}`;
}

export const callFingerprint = (tool: string, input: unknown): string => createHash("sha256").update(`${tool}\u0000${stable(input)}`).digest("hex").slice(0, 32);

export interface ProgressGuard {
	/** Before a tool runs. Returns an error text when the call must not run (the breaker tripped). */
	beforeCall(tool: string, input: unknown): string | null;
	/** After a tool ran with success. */
	afterCall(made: boolean): void;
	/** After each model step. */
	endStep(): void;
	readonly tripped: Trip | null;
	readonly state: ProgressState;
}

/**
 * `state` is changed in place (it is the run's RunState.progress).
 * `hasArtifactTools` decides if the no-artifact stop is on by default.
 */
export function createProgressGuard(state: ProgressState, opts: ProgressLimits & { hasArtifactTools: boolean; onTrip?: (t: Trip) => void }): ProgressGuard {
	const maxRepeats = Math.max(2, opts.maxRepeats ?? DEFAULT_MAX_REPEATS);
	const noArtifact = opts.hasArtifactTools ? (opts.noArtifactSteps ?? DEFAULT_NO_ARTIFACT_STEPS) : 0;
	let tripped: Trip | null = null;
	let madeSinceStep = false;
	const trip = (t: Trip) => {
		if (tripped) return;
		tripped = t;
		opts.onTrip?.(t);
	};

	return {
		beforeCall(tool, input) {
			if (tripped) return `The run is stopping: ${tripped.message}`;
			const key = callFingerprint(tool, input);
			const n = (state.calls[key] ?? 0) + 1;
			state.calls[key] = n;
			if (n >= maxRepeats) {
				trip({ reason: "loop", message: `The agent called ${tool} with the same input ${n} times. Rozi stopped the run so it does not loop.` });
				return `Not run: this exact ${tool} call was already made ${n - 1} times. The run is stopped.`;
			}
			return null;
		},
		afterCall(made) {
			if (!made) return;
			state.artifacts += 1;
			madeSinceStep = true;
		},
		endStep() {
			state.stepsSinceArtifact = madeSinceStep ? 0 : state.stepsSinceArtifact + 1;
			madeSinceStep = false;
			if (noArtifact > 0 && state.stepsSinceArtifact >= noArtifact && !tripped) {
				trip({ reason: "no_progress", message: `The agent made nothing to keep in ${state.stepsSinceArtifact} steps. Rozi stopped the run.` });
			}
		},
		get tripped() {
			return tripped;
		},
		state,
	};
}
