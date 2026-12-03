import { ToolLoopAgent, type LanguageModel, type ModelMessage, type StepResult, type ToolSet } from "ai";
import type { ModelSlot, ProviderKind } from "@shared/ipc/ai";
import type { Price } from "../ai/pricing";
import { priceCall } from "../ai/pricing";
import { describeProviderError } from "../ai/providers/errors";
import type { CallUsage } from "../ai/providers/types";
import { fromAiUsage, NO_USAGE } from "../ai/run";
import { redact } from "../security/redact";
import { toAiSdkTools } from "./tools/ai-sdk";
import { hasArtifactTools, type ToolContext } from "./tools/registry";
import { createProgressGuard, newProgress } from "./progress";
import { untrustedRules } from "./tools/untrusted";
import { addUsage, copyState, newRunState, tokensOf, type AgentRunner, type AgentRunRequest, type AgentRunResult, type PendingApproval, type RunState, type StopReason } from "./runner";

/** The model behind a slot, ready for the AI SDK. */
export interface ResolvedModel {
	model: LanguageModel;
	kind: ProviderKind;
	modelId: string;
	providerId: string;
	providerName: string;
}

/** One model call (one step), for the usage table. */
export interface StepUsageRow {
	runId: string;
	agent: string;
	slot: ModelSlot;
	target: ResolvedModel;
	usage: CallUsage;
	costUsd: number | null;
	billing: ReturnType<typeof priceCall>["billing"];
	ok: boolean;
	error: string | null;
	durationMs: number;
}

export interface ApiRunnerDeps {
	resolve: (slot: ModelSlot) => Promise<ResolvedModel>;
	price?: (kind: ProviderKind, modelId: string) => Promise<Price | null>;
	record?: (row: StepUsageRow) => void;
	/** Retries inside the AI SDK for 429 and 5xx. Default 2. */
	maxRetries?: number;
}

export const DEFAULT_STEP_OUTPUT_TOKENS = 8_000;
/** A step is not started with room for less output than this. */
export const MIN_STEP_OUTPUT_TOKENS = 256;

/**
 * A rough token count for text the model will read. On the safe side (about 3 characters a token),
 * so the runner stops a little early rather than late. Only used to predict, never to bill.
 */
export const estimateTokens = (value: unknown): number => Math.ceil((typeof value === "string" ? value : JSON.stringify(value ?? "")).length / 3);

const RATE_LIMIT_TEXT = /rate.?limit|too many requests|quota|usage limit|resource.?exhausted/i;

export function isRateLimit(err: unknown): { yes: boolean; retryAfterMs?: number } {
	const f = describeProviderError(err);
	return { yes: f.statusCode === 429 || RATE_LIMIT_TEXT.test(f.message), retryAfterMs: f.retryAfterMs };
}

export { isOffline } from "./offline";
import { isOffline } from "./offline";

const isAbort = (err: unknown, signal: AbortSignal) => signal.aborted || (err as { name?: string })?.name === "AbortError";

/** Approval requests in the last assistant message, with the tool name and input of each call. */
export function pendingFrom(messages: ModelMessage[]): PendingApproval[] {
	const last = messages.at(-1);
	if (!last || last.role !== "assistant" || !Array.isArray(last.content)) return [];
	const calls = new Map<string, { toolName: string; input: unknown }>();
	for (const p of last.content) if (p.type === "tool-call") calls.set(p.toolCallId, { toolName: p.toolName, input: p.input });
	const out: PendingApproval[] = [];
	for (const p of last.content) {
		if (p.type !== "tool-approval-request") continue;
		const c = calls.get(p.toolCallId);
		out.push({ approvalId: p.approvalId, tool: c?.toolName ?? "unknown", input: c?.input, reason: p.reason });
	}
	return out;
}

/** Notes the owner sent with a yes, by tool call id (ask_owner reads its note, TASK-098). */
function ownerNotesOf(req: AgentRunRequest): Record<string, string> {
	const out: Record<string, string> = {};
	const yes = new Map((req.approvals ?? []).filter((a) => a.approved && a.reason).map((a) => [a.approvalId, a.reason!]));
	if (!yes.size) return out;
	for (const m of req.messages ?? []) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const p of m.content) if (p.type === "tool-approval-request" && yes.has(p.approvalId)) out[p.toolCallId] = yes.get(p.approvalId)!;
	}
	return out;
}

/** The ApiRunner: one agent run on an API key provider, with tools, limits and usage records. */
export function createApiRunner(deps: ApiRunnerDeps): AgentRunner {
	return {
		kind: "api",
		async run(req: AgentRunRequest): Promise<AgentRunResult> {
			const state: RunState = req.state ? copyState(req.state) : newRunState();
			const progress = createProgressGuard((state.progress ??= newProgress()), { ...req.limits, hasArtifactTools: hasArtifactTools(req.tools) });
			let messages: ModelMessage[] = [...(req.messages ?? [])];
			if (req.approvals?.length) {
				messages.push({ role: "tool", content: req.approvals.map((a) => ({ type: "tool-approval-response" as const, approvalId: a.approvalId, approved: a.approved, reason: a.reason })) });
			}
			if (!messages.length) {
				if (!req.prompt) throw new Error("A run needs a prompt or messages.");
				messages = [{ role: "user", content: req.prompt }];
			}

			let usage = NO_USAGE;
			let costUsd: number | null = 0;
			let steps = 0;
			const result = (stopReason: StopReason, extra: Partial<AgentRunResult> = {}): AgentRunResult => ({
				stopReason,
				text: "",
				usage,
				costUsd,
				steps,
				messages,
				state: { ...state, usedTokens: state.usedTokens + tokensOf(usage) },
				pending: [],
				...extra,
			});

			const used = () => state.usedTokens + tokensOf(usage);
			if (req.signal.aborted) return result("aborted");
			if (used() >= req.runTokens) return result("budget");
			// The first step reads the whole prompt. Do not start it when the prompt alone does not fit.
			if (used() + estimateTokens(req.system) + estimateTokens(messages) + MIN_STEP_OUTPUT_TOKENS > req.runTokens) return result("budget");

			let target: ResolvedModel;
			try {
				target = await deps.resolve(req.slot);
			} catch (err) {
				return result("error", { error: redact((err as Error).message ?? String(err)) });
			}
			if (target.kind === "claude-subscription") return result("error", { error: "The Claude subscription runs agents through the SubscriptionRunner, not the ApiRunner." });
			const price = (deps.price?.(target.kind, target.modelId) ?? Promise.resolve(null)).catch(() => null);

			// The tool context is shared by all tool calls of this call; taint set by a tool stays in `state`.
			const ctx: ToolContext = { runId: req.runId, agent: req.agent, signal: req.signal, code: state.code, taint: state.taint, workdir: req.workdir, approve: req.approve, progress, ownerNotes: ownerNotesOf(req), onToolDone: req.onTool };
			const { tools, toolApproval } = toAiSdkTools(req.tools, ctx);
			const stepCap = req.maxOutputTokens ?? DEFAULT_STEP_OUTPUT_TOKENS;
			let stepStarted = Date.now();
			const done: ModelMessage[] = [];
			// The next step reads at least what this step read, plus this step's answer and tool results.
			let nextNeed = 0;
			let noRoom = false;

			const record = async (u: CallUsage, ok: boolean, error: string | null) => {
				const { billing, costUsd: c } = priceCall(target.kind, await price, u);
				costUsd = costUsd === null || c === null ? null : costUsd + c;
				try {
					deps.record?.({ runId: req.runId, agent: req.agent, slot: req.slot, target, usage: u, costUsd: c, billing, ok, error, durationMs: Date.now() - stepStarted });
				} catch {
					// The usage table must never stop a run.
				}
			};

			const agent = new ToolLoopAgent({
				model: target.model,
				instructions: `${req.system}\n\n${untrustedRules(state.code)}`,
				tools: tools as ToolSet,
				toolApproval,
				experimental_toolApprovalSecret: state.approvalSecret,
				toolCallConcurrency: 1,
				maxRetries: deps.maxRetries ?? 2,
				// Stops after a tool step when the step limit or the token limit is reached.
				// The third one stops before a step that would go past the limit (onStepEnd runs before these).
				stopWhen: [
					({ steps: s }) => s.length >= req.maxSteps,
					() => used() >= req.runTokens,
					() => (noRoom = used() + nextNeed > req.runTokens),
					() => progress.tripped !== null,
				],
				prepareStep: () => ({ maxOutputTokens: Math.max(1, Math.min(stepCap, req.runTokens - used())) }),
				onStepEnd: async (step: StepResult<ToolSet>) => {
					steps += 1;
					const u = fromAiUsage(step.usage);
					usage = addUsage(usage, u);
					progress.endStep();
					nextNeed = u.inputTokens + estimateTokens(step.response.messages) + MIN_STEP_OUTPUT_TOKENS;
					// Each step reports only its own messages; keep them for the checkpoint.
					done.push(...step.response.messages);
					await record(u, true, null);
					stepStarted = Date.now();
					if (req.onCheckpoint) {
						try {
							await req.onCheckpoint({ messages: [...messages, ...done], state: { ...state, usedTokens: used() }, steps });
						} catch {
							// A failed save must not break the run; the next step saves again.
						}
					}
				},
			});

			let r: Awaited<ReturnType<typeof agent.generate>>;
			try {
				r = await agent.generate({ messages, abortSignal: req.signal });
			} catch (err) {
				// The failed call may have used tokens the provider does not report; the earlier steps are already counted.
				const error = redact(describeProviderError(err).message).slice(0, 500);
				await record(NO_USAGE, false, error);
				// Keep the finished steps: a resume goes on after them, not from the start (same as the last checkpoint).
				messages = [...messages, ...done];
				if (isAbort(err, req.signal)) return result("aborted");
				const rl = isRateLimit(err);
				if (rl.yes) return result("rate_limited", { retryAfterMs: rl.retryAfterMs, error });
				if (isOffline(err)) return result("offline", { error: `The internet connection was lost (${error}). The run can go on from its last step.` });
				return result("error", { error });
			}

			messages = [...messages, ...r.responseMessages];
			const pending = pendingFrom(messages);
			const last = r.steps.at(-1);
			const text = r.text;
			const trip = progress.tripped;
			if (trip) return result(trip.reason, { text, error: trip.message });
			if (pending.length) return result("needs_approval", { text, pending });
			if (last?.finishReason === "tool-calls") {
				if (used() >= req.runTokens || noRoom) return result("budget", { text });
				return result("max_steps", { text });
			}
			if (last?.finishReason === "length") return result(used() >= req.runTokens ? "budget" : "cut_off", { text });
			return result("done", { text });
		},
	};
}
