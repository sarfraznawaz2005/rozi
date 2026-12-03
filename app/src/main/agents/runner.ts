import { randomBytes } from "node:crypto";
import type { ModelMessage } from "ai";
import type { ModelSlot } from "@shared/ipc/ai";
import type { CallUsage } from "../ai/providers/types";
import type { ToolContext, ToolDef, ToolDone } from "./tools/registry";
import { newRunCode } from "./tools/untrusted";
import { copyProgress, newProgress, type ProgressLimits, type ProgressState } from "./progress";

/**
 * One interface for both runners (PLAN "Agent runner"):
 * - ApiRunner: AI SDK ToolLoopAgent, for API key providers.
 * - SubscriptionRunner: Claude Agent SDK (TASK-056).
 *
 * A run ends with one stop reason. The caller (queue, TASK-057) decides what happens next.
 */
export type StopReason =
	/** The model finished its answer. */
	| "done"
	/** The step limit was reached while the model still wanted to call tools. */
	| "max_steps"
	/** The run's token limit was reached. */
	| "budget"
	/** The paid key reached its daily money cap (ai/money-cap.ts). See error. */
	| "money_cap"
	/** "Stop all" or another cancel. */
	| "aborted"
	/** No connection to the AI provider (internet lost). The run is interrupted and can go on after the owner's yes. */
	| "offline"
	/** The provider said "too many requests" or a plan limit was hit. See retryAfterMs. */
	| "rate_limited"
	/** A tool call waits for the owner. Resume with `approvals`. */
	| "needs_approval"
	/** The answer stopped at the output limit of one step. */
	| "cut_off"
	/** The loop breaker tripped: the same tool call again and again. See error. */
	| "loop"
	/** Too many steps in a row without an artifact. See error. */
	| "no_progress"
	/** Any other failure. See error. */
	| "error";

/** Carried from one call of run() to the next (resume after approval or restart). Store it with the run. */
export interface RunState {
	/** Untrusted-content tag code. Old messages use it, so it must not change during a run. */
	code: string;
	taint: { untrusted: boolean; sources: string[] };
	/** Tokens used by earlier calls of this run. Counts against the run limit. */
	usedTokens: number;
	/** Signs approval requests, so only Rozi can answer them. */
	approvalSecret: string;
	/** Loop breaker and no-artifact counts (progress.ts). Missing in runs saved before TASK-059. */
	progress?: ProgressState;
}

export interface ApprovalAnswer {
	approvalId: string;
	approved: boolean;
	reason?: string;
}

export interface PendingApproval {
	approvalId: string;
	tool: string;
	input: unknown;
	reason?: string;
}

export interface AgentRunRequest {
	runId: string;
	/** Agent name, e.g. "market-finder". */
	agent: string;
	slot: ModelSlot;
	/** Agent rules. The untrusted-content rules are added by the runner. */
	system: string;
	/** First call: the task. */
	prompt?: string;
	/** Resume: the messages from the last result. */
	messages?: ModelMessage[];
	/** Resume after needs_approval: the owner's answers. */
	approvals?: ApprovalAnswer[];
	state?: RunState;
	tools: ToolDef[];
	maxSteps: number;
	/** Token limit for the whole run (input plus output, all steps, all resumes). */
	runTokens: number;
	/** Output limit for one step. Lowered when the run limit is close. */
	maxOutputTokens?: number;
	/** Loop breaker and no-artifact stop. Defaults in progress.ts. */
	limits?: ProgressLimits;
	signal: AbortSignal;
	workdir?: string;
	/** For tools that need the owner inside a step (SubscriptionRunner path). */
	approve?: ToolContext["approve"];
	/**
	 * Called after each finished step with everything needed to go on from there.
	 * The host saves it, so a killed run restarts from its last step and does not repeat finished tool calls.
	 */
	onCheckpoint?: (c: Checkpoint) => void | Promise<void>;
	/** After every tool call, for the Activity Log (TASK-099). */
	onTool?: (c: ToolDone) => void;
}

export interface Checkpoint {
	/** All messages so far, the same shape as AgentRunResult.messages. */
	messages: ModelMessage[];
	state: RunState;
	steps: number;
}

export interface AgentRunResult {
	stopReason: StopReason;
	/** The model's last text. */
	text: string;
	/** Usage of this call only. */
	usage: CallUsage;
	/** Cost of this call in USD, when known. Null when the price is unknown. */
	costUsd: number | null;
	steps: number;
	/** All messages so far. Pass them back to resume. */
	messages: ModelMessage[];
	state: RunState;
	pending: PendingApproval[];
	retryAfterMs?: number;
	/** Redacted, short. */
	error?: string;
}

export interface AgentRunner {
	readonly kind: "api" | "subscription";
	run(req: AgentRunRequest): Promise<AgentRunResult>;
}

export const tokensOf = (u: CallUsage) => u.inputTokens + u.outputTokens;

export function addUsage(a: CallUsage, b: CallUsage): CallUsage {
	return {
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
	};
}

export function newRunState(): RunState {
	return { code: newRunCode(), taint: { untrusted: false, sources: [] }, usedTokens: 0, approvalSecret: randomBytes(32).toString("base64url"), progress: newProgress() };
}

/** A copy of the state that this run may change without touching the caller's object. */
export const copyState = (s: RunState): RunState => ({ ...s, taint: { ...s.taint, sources: [...s.taint.sources] }, progress: copyProgress(s.progress) });
