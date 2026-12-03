import type { ModelMessage } from "ai";
import type { ModelSlot, ProviderKind } from "@shared/ipc/ai";
import type { ShellMode } from "@shared/ipc/settings";
import type { ProgressLimits } from "../progress";
import type { AgentRunResult, ApprovalAnswer, Checkpoint, RunState } from "../runner";
import type { ToolDone } from "../tools/registry";

/**
 * Messages between main and one agent worker (utilityProcess, one per run).
 *
 * Main owns the database and all secrets. The worker never gets an API key:
 * every model call goes back to main ("model.generate"), which holds the real model.
 * The worker runs the agent loop and the tools, and reports a checkpoint after each step.
 */

/** Provider facts the worker may know. No key. */
export interface WorkerTarget {
	kind: ProviderKind;
	modelId: string;
	providerId: string;
	providerName: string;
}

export interface WorkerJob {
	runId: string;
	agent: string;
	slot: ModelSlot;
	runner: "api" | "subscription";
	target: WorkerTarget;
	system: string;
	prompt?: string;
	messages?: ModelMessage[];
	approvals?: ApprovalAnswer[];
	state?: RunState;
	toolNames: string[];
	/** Add the skill_file tool (skills.ts). Its reads go to main ("skill"), which checks the agent. */
	skillTool?: boolean;
	maxSteps: number;
	runTokens: number;
	maxOutputTokens?: number;
	limits?: ProgressLimits;
	workdir: string;
	shellMode: ShellMode;
	/** Customer run: read_document removes CNIC, phones, emails and cards from file text (TASK-067). */
	customer?: boolean;
}

export type RpcMethod = "model.generate" | "model.abort" | "price" | "record" | "approve" | "skill" | "image" | "credential" | "browser" | "web";

export type ToWorker =
	| { t: "run"; job: WorkerJob }
	| { t: "rpc-result"; id: number; ok: true; value: unknown }
	| { t: "rpc-result"; id: number; ok: false; error: SerializedError }
	| { t: "abort" }
	| { t: "shellMode"; mode: ShellMode };

export type FromWorker =
	| { t: "ready" }
	| { t: "rpc"; id: number; method: RpcMethod; args: unknown }
	| { t: "checkpoint"; checkpoint: Checkpoint }
	/** One finished tool call, for the Activity Log. */
	| { t: "tool"; call: ToolDone }
	| { t: "result"; result: AgentRunResult }
	| { t: "fatal"; error: string };

/** Errors cross the process line as plain data; provider errors keep their status and headers. */
export interface SerializedError {
	name: string;
	message: string;
	statusCode?: number;
	isRetryable?: boolean;
	responseHeaders?: Record<string, string>;
	responseBody?: string;
	url?: string;
}

/** The two ends talk through this. utilityProcess and parentPort both fit it; tests use an in-memory pair. */
export interface Port<In, Out> {
	post(msg: Out): void;
	onMessage(fn: (msg: In) => void): void;
}
