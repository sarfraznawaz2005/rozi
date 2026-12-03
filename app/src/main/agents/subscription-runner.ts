/**
 * SubscriptionRunner: one agent run through the owner's own, signed-in Claude Code (Claude Agent SDK).
 * Personal build only. The public build never imports this file (src/main/edition).
 *
 * Lock (PLAN "Agent runner"):
 * - settingSources []          : no CLAUDE.md, no user or project settings, hooks or skills.
 * - strictMcpConfig            : only the MCP servers given here.
 * - permissionMode "dontAsk"   : Claude Code never asks; anything not allowed is refused.
 * - allowedTools mcp__app__*   : only Rozi's tools.
 * - tools [] + disallowedTools : no built-in tool (Bash, Read, Edit, WebFetch, ...).
 * Rozi also checks the tool list in system/init and stops the run if anything else is there.
 * Rozi never reads Claude's credential files. API keys are removed from Claude Code's environment,
 * so a run cannot fall back to paid API billing by accident.
 */
import { tmpdir } from "node:os";
import { query as sdkQuery, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ModelMessage } from "ai";
import type { ModelSlot, ProviderKind } from "@shared/ipc/ai";
import { priceCall, type Price } from "../ai/pricing";
import { resolveClaudeCliPath, toUsage, type ResultUsage } from "../ai/providers/claude-subscription";
import type { CallUsage } from "../ai/providers/types";
import { NO_USAGE } from "../ai/run";
import { redact } from "../security/redact";
import type { StepUsageRow } from "./api-runner";
import { isOffline } from "./offline";
import { copyState, newRunState, tokensOf, type AgentRunner, type AgentRunRequest, type AgentRunResult, type RunState, type StopReason } from "./runner";
import { ALLOWED_TOOLS, MCP_SERVER_NAME, toClaudeMcpServer } from "./tools/claude-sdk";
import { hasArtifactTools, type ToolContext } from "./tools/registry";
import { createProgressGuard, newProgress } from "./progress";
import { cleanEnv } from "./tools/shell";
import { untrustedRules } from "./tools/untrusted";

/** Every Claude Code built-in tool we know of. `tools: []` already removes them; this list is the second lock. */
export const BUILT_IN_TOOLS = [
	"Agent", "Task", "Bash", "BashOutput", "KillShell", "KillBash", "PowerShell", "Monitor",
	"Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "LS", "NotebookEdit", "NotebookRead", "LSP",
	"WebFetch", "WebSearch", "TodoWrite", "ExitPlanMode", "EnterPlanMode", "AskUserQuestion",
	"Skill", "SlashCommand", "ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool", "RefreshMcpTools",
	"TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "TaskStop", "TaskOutput", "Workflow",
	"CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "PushNotification", "ReadNotifications",
	"EnterWorktree", "ExitWorktree", "SendMessage", "SendFeedback", "ReportFindings", "Artifact", "ClaudeDesign", "Projects",
	"ProposeSkills", "ProposeGoal", "OfferChromeSetup", "ShowOnboardingRolePicker",
] as const;

/** True when every tool Claude Code reports is one of Rozi's MCP tools. */
export const onlyRoziTools = (tools: string[]) => tools.every((t) => t.startsWith(`mcp__${MCP_SERVER_NAME}__`));

export interface SubscriptionTarget {
	kind: ProviderKind;
	modelId: string;
	providerId: string;
	providerName: string;
}

export interface SubscriptionRunnerDeps {
	resolve: (slot: ModelSlot) => Promise<SubscriptionTarget>;
	price?: (kind: ProviderKind, modelId: string) => Promise<Price | null>;
	record?: (row: Omit<StepUsageRow, "target"> & { target: SubscriptionTarget }) => void;
	/** The Agent SDK query(). Tests pass a fake. */
	query?: typeof sdkQuery;
	cliPath?: () => string | undefined;
	/** Called with Claude Code's system/init message (tests check the tool list). */
	onInit?: (init: { tools: string[]; mcpServers: { name: string; status: string }[]; permissionMode: string }) => void;
}

/** The locked query options. Exported so tests can check every lock. */
/** No connection to Claude (internet lost): the run is cut off and asks before it starts again (TASK-101). */
const offline = (msg: string): { reason: StopReason; error: string } => ({ reason: "offline", error: `The internet connection was lost (${redact(msg).slice(0, 300)}). The task can start again after your yes.` });

export function lockedOptions(req: AgentRunRequest, ctx: ToolContext, extra: { model: string; abortController: AbortController; cliPath?: string }): Options {
	return {
		model: extra.model,
		systemPrompt: `${req.system}\n\n${untrustedRules(ctx.code)}`,
		mcpServers: { [MCP_SERVER_NAME]: toClaudeMcpServer(req.tools, ctx) },
		tools: [],
		allowedTools: [...ALLOWED_TOOLS],
		disallowedTools: [...BUILT_IN_TOOLS],
		permissionMode: "dontAsk",
		settingSources: [],
		strictMcpConfig: true,
		persistSession: false,
		maxTurns: req.maxSteps,
		cwd: req.workdir ?? tmpdir(),
		// No API keys or tokens: Claude Code uses its own sign-in, never a key from Rozi's environment.
		env: { ...cleanEnv(process.env) } as Record<string, string | undefined>,
		pathToClaudeCodeExecutable: extra.cliPath,
		abortController: extra.abortController,
	};
}

/** Earlier messages as one prompt (Claude Code takes one prompt per run; sessions are not saved). */
function promptOf(req: AgentRunRequest): string {
	const msgs = req.messages ?? [];
	const text = (m: ModelMessage) => (typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p && typeof p.text === "string" ? p.text : "")).join(""));
	const past = msgs.filter((m) => m.role === "user" || m.role === "assistant").map((m) => `[${m.role === "user" ? "Task" : "Your earlier answer"}]\n${text(m)}`);
	if (req.prompt) past.push(msgs.length ? `[Task]\n${req.prompt}` : req.prompt);
	if (!past.length) throw new Error("A run needs a prompt or messages.");
	return past.join("\n\n");
}

type Assistant = Extract<SDKMessage, { type: "assistant" }>;

export function createSubscriptionRunner(deps: SubscriptionRunnerDeps): AgentRunner {
	const query = deps.query ?? sdkQuery;
	const cliPath = deps.cliPath ?? resolveClaudeCliPath;
	return {
		kind: "subscription",
		async run(req: AgentRunRequest): Promise<AgentRunResult> {
			const state: RunState = req.state ? copyState(req.state) : newRunState();
			let messages: ModelMessage[] = [...(req.messages ?? [])];
			let usage: CallUsage = NO_USAGE;
			let costUsd: number | null = null;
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

			let target: SubscriptionTarget;
			let prompt: string;
			try {
				target = await deps.resolve(req.slot);
				prompt = promptOf(req);
			} catch (err) {
				return result("error", { error: redact((err as Error).message ?? String(err)) });
			}
			if (target.kind !== "claude-subscription") return result("error", { error: "The SubscriptionRunner runs only the Claude subscription." });
			const price = (deps.price?.(target.kind, target.modelId) ?? Promise.resolve(null)).catch(() => null);

			const ac = new AbortController();
			const onAbort = () => ac.abort();
			req.signal.addEventListener("abort", onAbort, { once: true });
			// Owner-approval tools ask through req.approve inside the MCP tool. Claude Code itself never asks.
			let stop: { reason: StopReason; error?: string; retryAfterMs?: number } | null = null;
			const halt = (reason: StopReason, more: { error?: string; retryAfterMs?: number } = {}) => {
				stop ??= { reason, ...more };
				ac.abort();
			};
			// The loop breaker sees each MCP tool call; a trip stops Claude Code at once.
			const progress = createProgressGuard((state.progress ??= newProgress()), { ...req.limits, hasArtifactTools: hasArtifactTools(req.tools), onTrip: (t) => halt(t.reason, { error: t.message }) });
			const ctx: ToolContext = { runId: req.runId, agent: req.agent, signal: ac.signal, code: state.code, taint: state.taint, workdir: req.workdir, approve: req.approve, progress, onToolDone: req.onTool };
			let text = "";
			let reported: CallUsage | null = null;
			const seen = new Map<string, CallUsage>();
			const started = Date.now();

			try {
				const stream = query({ prompt, options: lockedOptions(req, ctx, { model: target.modelId, abortController: ac, cliPath: cliPath() }) });
				for await (const m of stream as AsyncIterable<SDKMessage>) {
					if (m.type === "system" && m.subtype === "init") {
						deps.onInit?.({ tools: m.tools, mcpServers: m.mcp_servers, permissionMode: m.permissionMode });
						if (!onlyRoziTools(m.tools)) halt("error", { error: `Claude Code offered tools outside Rozi's list (${m.tools.filter((t) => !onlyRoziTools([t])).join(", ")}). The run was stopped.` });
					} else if (m.type === "assistant") {
						const a = m as Assistant;
						// One model reply can arrive in several messages with the same id and usage.
						if (a.message.id && !seen.has(a.message.id)) {
							seen.set(a.message.id, toUsage(a.message.usage as ResultUsage));
							steps = seen.size;
							progress.endStep();
							usage = [...seen.values()].reduce((x, y) => ({ inputTokens: x.inputTokens + y.inputTokens, outputTokens: x.outputTokens + y.outputTokens, cacheReadTokens: x.cacheReadTokens + y.cacheReadTokens, cacheWriteTokens: x.cacheWriteTokens + y.cacheWriteTokens }), NO_USAGE);
						}
						const t = a.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
						if (t) text = t;
						if (a.error === "rate_limit") halt("rate_limited", { error: "Claude plan limit reached." });
						// Claude Code keeps no session, so a restart runs the task again; the checkpoint keeps the token count right.
						void Promise.resolve(req.onCheckpoint?.({ messages, state: { ...state, usedTokens: used() }, steps })).catch(() => {});
						if (used() >= req.runTokens) halt("budget");
					} else if (m.type === "rate_limit_event") {
						const info = m.rate_limit_info;
						if (info.status === "rejected") halt("rate_limited", { error: `Claude plan limit reached (${info.rateLimitType ?? "limit"}).`, retryAfterMs: info.resetsAt ? Math.max(0, info.resetsAt * 1000 - Date.now()) : undefined });
					} else if (m.type === "result") {
						reported = toUsage(m.usage as ResultUsage);
						costUsd = m.total_cost_usd ?? null;
						if (m.subtype === "success" && !m.is_error) {
							text = m.result || text;
							stop ??= { reason: "done" };
						} else if (m.subtype === "error_max_turns") stop ??= { reason: "max_steps" };
						else if (m.subtype === "error_max_budget_usd") stop ??= { reason: "budget" };
						else {
							const errors = "errors" in m && Array.isArray(m.errors) ? m.errors.join("; ") : "";
							const msg = errors || (m.subtype === "success" ? m.result : "") || `Claude Code stopped with an error (${m.subtype}).`;
							stop ??= /rate.?limit|usage limit|limit reached/i.test(msg) ? { reason: "rate_limited", error: redact(msg).slice(0, 500) } : isOffline(new Error(msg)) ? offline(msg) : { reason: "error", error: redact(msg).slice(0, 500) };
						}
					}
					// Do not wait for Claude Code to notice the abort: leaving the loop closes the query.
					if (stop) break;
				}
			} catch (err) {
				if (!stop) {
					if (req.signal.aborted) stop = { reason: "aborted" };
					else {
						const msg = redact((err as Error).message ?? String(err)).slice(0, 500);
						stop = /rate.?limit|usage limit/i.test(msg) ? { reason: "rate_limited", error: msg } : isOffline(err) ? offline(msg) : { reason: "error", error: msg.includes("Native CLI binary") ? "Claude Code was not found. Install it and run `claude` once to sign in." : msg };
					}
				}
			} finally {
				req.signal.removeEventListener("abort", onAbort);
			}
			if (req.signal.aborted && stop?.reason !== "budget") stop = { reason: "aborted" };
			// The result message has Claude Code's own total. Use it when it is larger (it also counts tool-use turns we may not see).
			if (reported && tokensOf(reported) > tokensOf(usage)) usage = reported;

			const final: { reason: StopReason; error?: string; retryAfterMs?: number } = stop ?? { reason: "error", error: "No result from Claude Code." };
			const { billing, costUsd: estimate } = priceCall(target.kind, await price, usage, costUsd ?? undefined);
			costUsd = estimate;
			try {
				deps.record?.({ runId: req.runId, agent: req.agent, slot: req.slot, target, usage, costUsd, billing, ok: final.reason === "done", error: final.error ?? null, durationMs: Date.now() - started });
			} catch {
				// The usage table must never stop a run.
			}
			messages = [...messages, ...(req.prompt ? [{ role: "user" as const, content: req.prompt }] : []), ...(text ? [{ role: "assistant" as const, content: text }] : [])];
			return result(final.reason, { text, error: final.error, retryAfterMs: final.retryAfterMs });
		},
	};
}
