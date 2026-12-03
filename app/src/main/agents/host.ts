import { IMAGE_TOOL } from "./tools/image";
import { TEST_CREDENTIAL_TOOL } from "./tools/credential";
import { BROWSER_TOOLS } from "./tools/browser";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import type { ModelSlot, ProviderKind } from "@shared/ipc/ai";
import type { ShellMode } from "@shared/ipc/settings";
import type { AgentRun } from "@shared/models";
import type { Price } from "../ai/pricing";
import { maxCallUsd, MoneyCapError } from "../ai/money-cap";
import { LimitPause, type DataClass } from "../ai/routing";
import type { Repos } from "../db/repos";
import { scrubCustomerText } from "../privacy/pii";
import { redact } from "../security/redact";
import { BudgetError, type Budget } from "./budget";
import type { SkillStore } from "./skills";
import { wrapUntrusted } from "./tools/untrusted";
import { newRunState, type AgentRunResult, type ApprovalAnswer, type Checkpoint, type PendingApproval, type RunState } from "./runner";
import type { FromWorker, RpcMethod, ToWorker, WorkerJob, WorkerTarget } from "./worker/protocol";
import { ASK_OWNER_TOOL } from "@shared/ipc/approvals";
import { OWNER_WAIT_MS, type OwnerAnswer, type ToolDone } from "./tools/registry";
import { pendingFrom } from "./api-runner";
import { cleanResult, serializeError } from "./worker/proxy-model";

/**
 * Runs agents in workers (utilityProcess), one worker per run (PLAN section 9).
 * Main keeps the database and all secrets; the worker gets no key.
 * After each step the worker sends a checkpoint, saved in agent_runs.
 * When a worker dies, the run is "interrupted"; resume() starts a new worker from the last checkpoint,
 * so finished steps and their tool calls are not repeated.
 */

export interface RunTask {
	agent: string;
	/** A short name for the Activity Log and the pages ("Write the menu for Café X"). Not the prompt. */
	title?: string;
	/** The earning way the run is for (Activity Log filter). */
	way?: string;
	/** The site or platform the run works on (Activity Log filter). */
	platform?: string;
	slot: ModelSlot;
	/** "private" for customer email or app code: only providers that may see it (ai/routing.ts). */
	data?: DataClass;
	/** The owner said yes to a paid key for this run while the subscription is at its limit (run queue). */
	paidFallback?: boolean;
	/**
	 * The prompt or attachments hold customer data. start() removes CNIC, phones, emails, cards and
	 * IBANs (privacy/pii.ts) before anything is saved or sent, and the run is routed as private data.
	 */
	customer?: boolean;
	system: string;
	prompt: string;
	toolNames: string[];
	/**
	 * Skills to put in the system prompt in full (skills.ts). Each must be one of the agent's skills.
	 * Missing: the agent gets the list of its skills and reads them with skill_file.
	 */
	skills?: string[];
	maxSteps: number;
	runTokens: number;
	maxOutputTokens?: number;
	/**
	 * The websites the run may use in the browser (TASK-122, ids from shared/browser/sites.ts). Its domain list:
	 * each site's own hosts. Missing or empty: no website.
	 */
	sites?: string[];
	/** Loop breaker: the Nth identical tool call stops the run. Default 3. */
	maxRepeats?: number;
	/** Steps in a row without an artifact before the run stops. Default 8; 0 = off. Only for agents with artifact tools. */
	noArtifactSteps?: number;
	/**
	 * Outside or agent-made text for the prompt (for example the work a Verifier checks).
	 * start() wraps each one in the run's untrusted-content tags and adds it to the prompt.
	 */
	attachments?: { source: string; text: string }[];
}

/** One started worker. utilityProcess fits this (agents/index.ts); tests use an in-process worker. */
export interface WorkerHandle {
	readonly pid?: number;
	post(msg: ToWorker): void;
	onMessage(fn: (msg: FromWorker) => void): void;
	onExit(fn: (code: number) => void): void;
	kill(): void;
}

export interface ResolvedRun {
	runner: "api" | "subscription";
	target: WorkerTarget;
	/** The real model, with its key. Stays in main. Missing for the subscription. */
	model?: LanguageModelV4;
}

export interface HostDeps {
	repos: Pick<Repos, "agentRuns">;
	spawn: () => WorkerHandle;
	resolve: (slot: ModelSlot, data: DataClass, opts: { paidFallback: boolean }) => Promise<ResolvedRun>;
	/** Notes a plan or rate limit on the provider a run used (ai/limits.ts). */
	limits?: { record(p: { id: string; name: string }, message: string, retryAfter?: string | null): unknown };
	price?: (kind: ProviderKind, modelId: string) => Promise<Price | null>;
	record?: (row: unknown) => void;
	/** How long one SubscriptionRunner call waits live for the owner (TASK-218). Default OWNER_WAIT_MS; tests shorten it. */
	ownerWaitMs?: number;
	shellMode: () => ShellMode;
	/** Each run gets its own work folder in here. */
	workRoot: string;
	/** Time a worker has to stop by itself after "abort", before it is killed. */
	stopGraceMs?: number;
	onChange?: (run: AgentRun) => void;
	/** Daily and per-run token limits. Without it, only the task's own runTokens applies (tests). */
	budget?: Budget;
	/** The bundled skills. Without it, runs get no skills (tests). */
	skills?: SkillStore;
	/** Daily money cap per paid key (ai/money-cap.ts). Checked before each model call. Without it, no cap (tests). */
	moneyCap?: { check(p: { id: string; name: string; kind: ProviderKind }, maxUsd?: number): void };
	/** A run stopped at the money cap: tell the owner. */
	onMoneyCap?: (run: AgentRun, message: string) => void;
	/** One finished tool call of a run (Activity Log). */
	onTool?: (run: AgentRun, call: ToolDone) => void;
	/** "Make images with AI" in Settings (TASK-109). Off or missing: a run never gets generate_image. */
	aiImagesOn?: () => boolean;
	/** Makes one image for a run. Returns the tokens it counts in the daily limit. Missing: image calls fail. */
	/** The secret broker (TASK-114): main uses the credential behind a handle; the result is redacted. */
	credential?: (runId: string, handle: string, service: string, input: unknown) => Promise<string>;
	/** The browser manager (TASK-117): one page action on one site for a run. Missing: page tools fail. */
	browser?: (runId: string, op: string, site: string, args: unknown, scope: { agent: string; sites: string[] }) => Promise<unknown>;
	/** Epic 6C: read a public page, or search with the owner's search service. */
	web?: (runId: string, op: string, args: unknown, scope: { agent: string; way: string | null }) => Promise<unknown>;
	/** Dev-only tools (test hooks on): without it, they are removed from every run. */
	testTools?: () => boolean;
	image?: (runId: string, input: { prompt: string; size: string }, opts: { customer: boolean }) => Promise<{ base64: string; tokens: number }>;
}


/** A SubscriptionRunner call that waits live for the owner (TASK-218). `settle` answers it once. */
type LiveAsk = { p: PendingApproval; settle: (a: { approved: boolean; reason?: string }) => void };
type Live = { handle: WorkerHandle; target: ResolvedRun; calls: Map<number, AbortController>; ended: boolean; waiters: (() => void)[]; baseSteps: number; capHit: string | null; ask?: LiveAsk; asks: number };

/**
 * A subscription run may ask the owner this many times per start. More asks are refused (a loop, or page text).
 * Browser clicks and typing always ask, so it must leave room for a normal browser task.
 */
export const MAX_OWNER_ASKS = 30;

const RESUMABLE: AgentRun["status"][] = ["interrupted", "needs_approval"];
/**
 * A run stopped by a plan or rate limit goes on from its checkpoint when the limit ends.
 * A run stopped at the money cap goes on only when the owner resumes it (next day, or after a higher cap).
 */
/**
 * A run cut off with no result (killed worker, power cut, Rozi closed). When its saved messages end with tool
 * calls that wait for an answer (the owner said yes, and the run was cut off before its next checkpoint), it
 * waits for the owner again: a resume with no answers would fail, and the call must not run unasked.
 */
function cutOff(row: AgentRun, error: string): Partial<AgentRun> {
	// A subscription run cut off while a call waited live for the owner: that call did not run. Its card stays.
	const live = row.runner === "subscription" && Array.isArray(row.pending) ? (row.pending as unknown as PendingApproval[]) : [];
	if (live.length) return { status: "needs_approval", stopReason: "needs_approval", pending: live as never, error: `${error} It did not do the step it asked you about. When you answer, the run starts again from its task and asks again at that step.`, workerPid: null };
	const pending = pendingFrom((Array.isArray(row.messages) ? row.messages : []) as ModelMessage[]);
	if (pending.length) return { status: "needs_approval", stopReason: "needs_approval", pending, error: `${error} It waits for your answer again; the step may have started before the cut.`, workerPid: null };
	return { status: "interrupted", error, workerPid: null };
}

const canResume = (r: AgentRun) => RESUMABLE.includes(r.status) || (r.status === "finished" && (r.stopReason === "rate_limited" || r.stopReason === "money_cap"));

class StoppedByStopAll extends Error {}

/**
 * The messages for a subscription run that starts again after needs_approval (TASK-218). The task stays first; one
 * code-made note says what the owner answered: fixed text, tool names and the owner's own words. No text the model
 * or a page wrote (the ask_owner goal, a call's input) is added.
 */
export function subscriptionResume(row: AgentRun, answers: ApprovalAnswer[]): ModelMessage[] {
	const msgs = (Array.isArray(row.messages) ? row.messages : []) as ModelMessage[];
	const base: ModelMessage[] = msgs.length ? msgs : [{ role: "user", content: (row.task as RunTask).prompt }];
	const pending = (Array.isArray(row.pending) ? row.pending : []) as unknown as PendingApproval[];
	const lines = pending.flatMap((p) => {
		const a = answers.find((x) => x.approvalId === p.approvalId);
		if (!a) return [];
		const note = a.reason?.trim();
		if (p.tool === ASK_OWNER_TOOL) {
			return a.approved
				? [`Earlier in this run you asked the owner for a step with ask_owner. The owner pressed "Done, continue".${note ? ` The owner's note: ${note}` : ""} Check that the step really worked, then go on. Do not ask for the same step again.`]
				: [`Earlier in this run you asked the owner for a step with ask_owner. ${note ?? "The owner cannot do it."}`];
		}
		return a.approved
			? [`Earlier the owner said yes to ${p.tool}, but a yes is not kept when the run starts again. If you still need it, call it again: the owner is asked again.`]
			: [`The owner said no to ${p.tool}.${note ? ` ${note}` : ""} Do not try it again in this run.`];
	});
	return lines.length ? [...base, { role: "user", content: `[Owner answers]\n${lines.join("\n")}` }] : base;
}

export function createAgentHost(deps: HostDeps) {
	const live = new Map<string, Live>();
	const runs = deps.repos.agentRuns;
	/** Counts "Stop all" presses. A start that began before a press does not go on after it. */
	let stopEpoch = 0;

	const save = (id: string, patch: Partial<AgentRun>): AgentRun => {
		const row = runs.update(id, patch);
		if (!row) throw new Error(`Run not found: ${id}`);
		deps.onChange?.(row);
		return row;
	};

	const finishLive = (id: string) => {
		const l = live.get(id);
		if (!l || l.ended) return;
		// Fail closed: a call that waits for the owner gets "no" when its worker ends.
		l.ask?.settle({ approved: false, reason: "The run was stopped." });
		l.ended = true;
		for (const c of l.calls.values()) c.abort();
		live.delete(id);
		deps.budget?.release(id);
		try {
			l.handle.kill();
		} catch {
			// already gone
		}
		for (const w of l.waiters) w();
	};

	/** Holds tokens for one start. Returns the token limit for this start (a total, like usedTokens). */
	const reserve = (row: AgentRun): number => {
		const task = row.task as RunTask;
		return deps.budget ? deps.budget.reserve(row.id, task.runTokens, row.usedTokens) : task.runTokens;
	};

	async function rpc(id: string, l: Live, method: RpcMethod, args: unknown): Promise<unknown> {
		switch (method) {
			case "model.generate": {
				const { callId, options } = args as { callId: number; options: LanguageModelV4CallOptions };
				if (!l.target.model) throw new Error("This run has no API model.");
				if (deps.moneyCap) {
					// Hard money cap: refuse the call when the key is at its cap, or when this call could take it past.
					const t = l.target.target;
					const price = (await deps.price?.(t.kind, t.modelId).catch(() => null)) ?? null;
					const most = price ? maxCallUsd(price, options.prompt, options.maxOutputTokens ?? 8_000) : 0;
					try {
						deps.moneyCap.check({ id: t.providerId, name: t.providerName, kind: t.kind }, most);
					} catch (err) {
						if (err instanceof MoneyCapError) l.capHit = err.message;
						throw err;
					}
				}
				const ac = new AbortController();
				l.calls.set(callId, ac);
				try {
					return cleanResult(await l.target.model.doGenerate({ ...options, abortSignal: ac.signal }));
				} finally {
					l.calls.delete(callId);
				}
			}
			case "model.abort":
				l.calls.get((args as { callId: number }).callId)?.abort();
				return null;
			case "price": {
				const { kind, modelId } = args as { kind: ProviderKind; modelId: string };
				return (await deps.price?.(kind, modelId)) ?? null;
			}
			case "record": {
				const u = (args as { usage?: { inputTokens?: number; outputTokens?: number } }).usage;
				deps.record?.(args);
				// Synchronous: the row is in the log before a later "result" message releases the hold.
				deps.budget?.recorded(id, (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0));
				return null;
			}
			case "approve":
				return askOwner(id, l, args as { tool: string; input: unknown; reason?: string });
			case "image": {
				// Second gate: the switch is read again at each call, so turning it off stops images at once.
				if (!deps.aiImagesOn?.() || !deps.image) throw new Error("AI image generation is off in Settings. Make the work with templates, text and icons.");
				const input = args as { prompt: string; size: string };
				const customer = (runs.get(id)?.task as RunTask | undefined)?.customer === true;
				const r = await deps.image(id, { prompt: String(input.prompt), size: String(input.size) }, { customer });
				deps.budget?.recorded(id, r.tokens);
				return { base64: r.base64 };
			}
			case "credential": {
				// The secret broker (TASK-114). The worker sends a handle; main uses the value and returns redacted text.
				if (!deps.credential) throw new Error("No tool can use credentials in this run.");
				const a = args as { handle: string; service: string; input: unknown };
				return deps.credential(id, String(a.handle), String(a.service), a.input);
			}
			case "browser": {
				// TASK-117/119: main runs the page action in the site's browser host (on-site URLs only, rate limited).
				if (!deps.browser) throw new Error("This run has no browser.");
				const a = args as { op: string; site: string; args: unknown };
				// The sites come from the saved task, not from the worker: page text cannot add a site.
				const row = runs.get(id);
				return deps.browser(id, String(a.op), String(a.site), a.args, { agent: row?.agent ?? "", sites: (row?.task as RunTask | undefined)?.sites ?? [] });
			}
			case "web": {
				if (!deps.web) throw new Error("This run has no web tools.");
				const a = args as { op: string; args: unknown };
				// The agent and the way come from the saved task: page text cannot pick the way a finding goes to.
				const row = runs.get(id);
				return deps.web(id, String(a.op), a.args, { agent: row?.agent ?? "", way: (row?.task as RunTask | undefined)?.way ?? null });
			}
			case "skill": {
				// The agent comes from the saved run, not from the worker: a run reads only its own agent's skills.
				const agent = runs.get(id)?.agent ?? "";
				if (!deps.skills) throw new Error("This run has no skills.");
				const { skill, file } = args as { skill: string; file?: string };
				return deps.skills.readFile(agent, String(skill), file === undefined ? undefined : String(file));
			}
		}
	}

	function onCheckpoint(id: string, l: Live, c: Checkpoint) {
		save(id, { messages: c.messages, state: c.state, steps: l.baseSteps + c.steps, usedTokens: c.state.usedTokens, checkpointAt: new Date().toISOString() });
	}

	function onResult(id: string, l: Live, r: AgentRunResult) {
		// The worker saw a refused call; the run stopped because of the money cap, whatever the worker called it.
		if (l.capHit && r.stopReason !== "needs_approval") r = { ...r, stopReason: "money_cap", error: l.capHit };
		const saved = save(id, {
			// Lost internet: nothing is wrong with the run. It waits for the owner's yes to go on (TASK-101).
			status: r.stopReason === "needs_approval" ? "needs_approval" : r.stopReason === "offline" ? "interrupted" : "finished",
			stopReason: r.stopReason,
			messages: r.messages,
			state: r.state,
			pending: r.pending,
			steps: l.baseSteps + r.steps,
			usedTokens: r.state.usedTokens,
			text: r.text || null,
			error: r.error ?? null,
			retryAfter: r.retryAfterMs !== undefined ? new Date(Date.now() + r.retryAfterMs).toISOString() : null,
			workerPid: null,
			checkpointAt: new Date().toISOString(),
		});
		if (r.stopReason === "money_cap") tellCap(saved, r.error ?? "");
		if (r.stopReason === "rate_limited") {
			try {
				deps.limits?.record({ id: l.target.target.providerId, name: l.target.target.providerName }, r.error ?? "Rate limit reached.", runs.get(id)?.retryAfter);
			} catch {
				// A broken note must not lose the result.
			}
		}
	}

	const tellCap = (run: AgentRun, message: string) => {
		try {
			deps.onMoneyCap?.(run, message);
		} catch {
			// Telling the owner must not lose the result.
		}
	};

	/** `tokenCap` comes from reserve(): the caller holds the tokens before it calls this. */
	/**
	 * TASK-218: a SubscriptionRunner call that needs the owner. The call is saved as the run's pending card (the Needs
	 * You page lists it), and the tool waits here. Done or Yes runs it once; No, Cancel, Stop all and a worker exit mean
	 * it does not run. After `ownerWaitMs` the run stops as needs_approval and frees the queue; a Yes is never kept for
	 * a new start (Claude Code keeps no session, so a new start asks again at that step).
	 */
	function askOwner(id: string, l: Live, call: { tool: string; input: unknown; reason?: string }): Promise<OwnerAnswer> {
		if (l.target.runner !== "subscription" || l.ended) return Promise.resolve(false);
		if (l.ask) return Promise.resolve({ approved: false, reason: "Another call waits for the owner now. Wait for that answer, then try again if you still need it." });
		if (++l.asks > MAX_OWNER_ASKS) return Promise.resolve({ approved: false, reason: `This run asked the owner ${MAX_OWNER_ASKS} times. Do not ask again; finish with what you have, or stop and say why.` });
		const p: PendingApproval = { approvalId: crypto.randomUUID(), tool: String(call.tool), input: call.input, ...(call.reason ? { reason: String(call.reason) } : {}) };
		save(id, { pending: [p] as never });
		return new Promise<OwnerAnswer>((resolve) => {
			const timer = setTimeout(() => {
				if (l.ask !== ask) return;
				l.ask = undefined;
				const min = Math.round((deps.ownerWaitMs ?? OWNER_WAIT_MS) / 60_000);
				const waited = min >= 1 ? `${min} minutes` : "the wait time";
				save(id, { status: "needs_approval", stopReason: "needs_approval", pending: [p] as never, error: `It waited ${waited} for your answer, so it stopped and freed the queue. When you answer, the run starts again from its task and asks again at this step.`, workerPid: null });
				resolve({ approved: false, reason: "The owner did not answer in time. The run stops now." });
				finishLive(id);
			}, deps.ownerWaitMs ?? OWNER_WAIT_MS);
			const ask: LiveAsk = {
				p,
				settle: (a) => {
					if (l.ask !== ask) return;
					clearTimeout(timer);
					l.ask = undefined;
					// A worker that died while it waited keeps its card (cutOff saved it as needs_approval); else the card goes.
					if (runs.get(id)?.status === "running") {
						const r = runs.update(id, { pending: [] });
						if (r) deps.onChange?.(r);
					}
					resolve(a);
				},
			};
			l.ask = ask;
		});
	}

	async function startWorker(row: AgentRun, tokenCap: number, epoch: number, approvals?: ApprovalAnswer[]): Promise<void> {
		const task = row.task as RunTask;
		let target: ResolvedRun;
		try {
			target = await deps.resolve(task.slot, task.data ?? "normal", { paidFallback: task.paidFallback === true });
			if (epoch !== stopEpoch) throw new StoppedByStopAll();
		} catch (err) {
			if (err instanceof StoppedByStopAll) {
				deps.budget?.release(row.id);
				save(row.id, { status: "finished", stopReason: "aborted", error: "Stopped by Stop all before it started.", workerPid: null });
				return;
			}
			deps.budget?.release(row.id);
			if (err instanceof LimitPause) {
				// Not an error: the run waits for the limit to end (or for the owner's OK to a paid key). It can resume.
				save(row.id, { status: "finished", stopReason: "rate_limited", error: err.message, retryAfter: err.until });
				return;
			}
			if (err instanceof MoneyCapError) {
				// Every key that could do the run is at its money cap: paid work stops, and the owner is told.
				tellCap(save(row.id, { status: "finished", stopReason: "money_cap", error: err.message }), err.message);
				return;
			}
			save(row.id, { status: "finished", stopReason: "error", error: redact((err as Error).message ?? String(err)) });
			return;
		}
		let system: string;
		try {
			system = deps.skills ? deps.skills.systemFor(row.agent, task.system, task.skills) : task.system;
		} catch (err) {
			deps.budget?.release(row.id);
			save(row.id, { status: "finished", stopReason: "error", error: redact((err as Error).message ?? String(err)) });
			return;
		}
		const handle = deps.spawn();
		const l: Live = { handle, target, calls: new Map(), ended: false, waiters: [], baseSteps: row.steps, capHit: null, asks: 0 };
		live.set(row.id, l);
		save(row.id, { status: "running", stopReason: null, error: null, pending: [], starts: row.starts + 1, workerPid: handle.pid ?? null, runner: target.runner });

		const messages = row.messages as ModelMessage[];
		const job: WorkerJob = {
			runId: row.id,
			agent: row.agent,
			slot: task.slot,
			runner: target.runner,
			target: target.target,
			system,
			// The first start sends the task; a resume sends the saved messages instead.
			prompt: messages.length ? undefined : task.prompt,
			messages: messages.length ? messages : undefined,
			approvals,
			state: row.state as RunState,
			// First gate: with AI images off, the run does not get the image tool at all.
			toolNames: task.toolNames.filter((n) => (n !== IMAGE_TOOL || deps.aiImagesOn?.()) && (n !== TEST_CREDENTIAL_TOOL || deps.testTools?.()) && (!(BROWSER_TOOLS as readonly string[]).includes(n) || (task.sites?.length ?? 0) > 0)),
			skillTool: deps.skills?.wantsTool(row.agent) ?? false,
			maxSteps: task.maxSteps,
			runTokens: tokenCap,
			maxOutputTokens: task.maxOutputTokens,
			limits: { maxRepeats: task.maxRepeats, noArtifactSteps: task.noArtifactSteps },
			workdir: row.workdir ?? deps.workRoot,
			shellMode: deps.shellMode(),
			customer: task.customer === true,
		};

		handle.onMessage((msg) => {
			if (l.ended) return;
			if (msg.t === "ready") {
				// utilityProcess knows its pid only after it has started.
				if (handle.pid) save(row.id, { workerPid: handle.pid });
				handle.post({ t: "run", job });
			}
			else if (msg.t === "rpc") {
				rpc(row.id, l, msg.method, msg.args).then(
					(value) => !l.ended && handle.post({ t: "rpc-result", id: msg.id, ok: true, value }),
					(err: unknown) => !l.ended && handle.post({ t: "rpc-result", id: msg.id, ok: false, error: serializeError(err) }),
				);
			} else if (msg.t === "checkpoint") onCheckpoint(row.id, l, msg.checkpoint);
			else if (msg.t === "tool") {
				const r = runs.get(row.id);
				try {
					if (r) deps.onTool?.(r, msg.call);
				} catch {
					// The Activity Log must not break a run.
				}
			}
			else if (msg.t === "result") {
				onResult(row.id, l, msg.result);
				finishLive(row.id);
			} else if (msg.t === "fatal") {
				save(row.id, { status: "finished", stopReason: "error", error: redact(msg.error).slice(0, 500), workerPid: null });
				finishLive(row.id);
			}
		});
		handle.onExit(() => {
			if (l.ended) return;
			// Killed or crashed before it reported a result: go on later from the last checkpoint, after the owner's yes.
			save(row.id, cutOff(runs.get(row.id) ?? row, "The agent process stopped before the run ended."));
			finishLive(row.id);
		});
	}

	return {
		/** Saves a new run and starts its worker. Returns the run id at once; the run goes on in the background. */
		async start(task: RunTask): Promise<string> {
			const epoch = stopEpoch;
			// A skill the agent does not have fails here, before anything is saved.
			if (deps.skills) deps.skills.systemFor(task.agent, task.system, task.skills);
			const id = crypto.randomUUID();
			const workdir = join(deps.workRoot, id);
			mkdirSync(workdir, { recursive: true });
			const state: RunState = newRunState();
			if (task.customer) {
				const clean = async (s: string) => (await scrubCustomerText(s)).text;
				task = {
					...task,
					data: "private",
					prompt: await clean(task.prompt),
					attachments: task.attachments && (await Promise.all(task.attachments.map(async (a) => ({ ...a, text: await clean(a.text) })))),
				};
			}
			// The tag code is made with the run, so attachments are wrapped here, once.
			const { attachments, ...rest } = task;
			const saved: RunTask = attachments?.length ? { ...rest, prompt: [task.prompt, ...attachments.map((a) => wrapUntrusted(a.text, a.source, state.code))].join("\n\n") } : rest;
			const row = runs.create({ id, agent: task.agent, slot: task.slot, runner: "api", status: "running", stopReason: null, task: saved, state, text: null, error: null, retryAfter: null, workerPid: null, workdir, checkpointAt: null });
			let cap: number;
			try {
				cap = reserve(row);
			} catch (err) {
				if (!(err instanceof BudgetError)) throw err;
				// Kept as a finished run, so the owner sees why it did not start.
				save(id, { status: "finished", stopReason: "budget", error: err.message });
				return id;
			}
			await startWorker(row, cap, epoch);
			return id;
		},

		/** Goes on from the last checkpoint. After needs_approval, pass the owner's answers. */
		async resume(id: string, approvals?: ApprovalAnswer[], opts: { paidFallback?: boolean } = {}): Promise<void> {
			const epoch = stopEpoch;
			let row = runs.get(id);
			if (!row) throw new Error(`Run not found: ${id}`);
			const l = live.get(id);
			if (l) {
				// One answer path (TASK-218): an answer to a call that waits live goes to that call; no second worker.
				const a = l.ask ? approvals?.find((x) => x.approvalId === l.ask!.p.approvalId) : undefined;
				if (!a) throw new Error("This run is already running.");
				l.ask!.settle({ approved: a.approved === true, ...(a.reason ? { reason: a.reason } : {}) });
				return;
			}
			if (!canResume(row)) throw new Error(`This run cannot go on (status: ${row.status}).`);
			if (opts.paidFallback !== undefined && (row.task as RunTask).paidFallback !== opts.paidFallback) {
				row = runs.update(id, { task: { ...(row.task as RunTask), paidFallback: opts.paidFallback } })!;
			}
			if (row.status === "needs_approval") {
				const pending = row.pending as PendingApproval[];
				const answered = new Set((approvals ?? []).map((a) => a.approvalId));
				if (!pending.every((p) => answered.has(p.approvalId))) throw new Error("Answer every waiting tool call first.");
			}
			if (row.status === "needs_approval" && row.runner === "subscription") {
				// Claude Code keeps no session: the run starts again from its task. A yes is not kept for the new start
				// (the call asks again when the run gets there); the owner's words go in as text made by code.
				// Tokens first: a BudgetError leaves the run as it was, with no note added.
				const cap = reserve(row);
				row = runs.update(id, { messages: subscriptionResume(row, approvals ?? []) as never })!;
				await startWorker(row, cap, epoch, undefined);
				return;
			}
			// Throws BudgetError when the day or the run has no tokens left; the run stays as it was.
			const cap = reserve(row);
			await startWorker(row, cap, epoch, row.status === "needs_approval" ? approvals : undefined);
		},

		/** Stops one run. The worker gets a short time to stop by itself, then it is killed. */
		stop(id: string): void {
			const l = live.get(id);
			if (!l) return;
			l.ask?.settle({ approved: false, reason: "The run was stopped." });
			l.handle.post({ t: "abort" });
			setTimeout(() => {
				if (!l.ended) {
					save(id, { status: "finished", stopReason: "aborted", workerPid: null });
					finishLive(id);
				}
			}, deps.stopGraceMs ?? 5_000);
		},

		/**
		 * Ends a run that waits (needs_approval or interrupted) and has no worker: the owner said Cancel.
		 * It never runs again. A run with a live worker is stopped with stop() instead.
		 */
		cancel(id: string, why = "Cancelled by the owner."): AgentRun {
			const l = live.get(id);
			if (l?.ask) {
				// A subscription run that waits live (TASK-218): the call gets "no", then the run stops.
				l.ask.settle({ approved: false, reason: "The owner cancelled the run." });
				save(id, { error: why });
				this.stop(id);
				return runs.get(id)!;
			}
			if (l) throw new Error("This run is working now. Stop it instead.");
			const row = runs.get(id);
			if (!row) throw new Error(`Run not found: ${id}`);
			if (!RESUMABLE.includes(row.status)) throw new Error(`This run is not waiting (status: ${row.status}).`);
			return save(id, { status: "finished", stopReason: "aborted", error: why, pending: [], workerPid: null });
		},

		/**
		 * "Stop all" (TASK-100). Stops every live run, and a start that is between its save and its worker (it ends
		 * as stopped when it gets there). Returns the ids of the live runs it stopped.
		 */
		stopAll(): string[] {
			stopEpoch++;
			const ids = [...live.keys()];
			for (const id of ids) this.stop(id);
			return ids;
		},

		/** Runs that work now. */
		liveIds: (): string[] => [...live.keys()],

		/** Resolves when the run's current worker has ended. */
		wait(id: string): Promise<AgentRun> {
			const l = live.get(id);
			if (!l) return Promise.resolve(runs.get(id)!);
			return new Promise((resolve) => l.waiters.push(() => resolve(runs.get(id)!)));
		},

		/** Tells running workers that the shell setting changed. */
		setShellMode(mode: ShellMode): void {
			for (const l of live.values()) l.handle.post({ t: "shellMode", mode });
		},

		/** At start-up: runs that were "running" when Rozi closed or crashed are interrupted now. */
		recover(): number {
			let n = 0;
			for (const r of runs.list({ where: { status: "running" } })) {
				if (live.has(r.id)) continue;
				save(r.id, cutOff(r, "Rozi closed before the run ended (a power cut, a crash, or a forced close)."));
				n++;
			}
			return n;
		},

		/** On quit: kill workers without writing. Their runs stay "running" and become "interrupted" at the next start. */
		shutdown(): void {
			for (const [id, l] of [...live.entries()]) {
				l.ended = true;
				for (const c of l.calls.values()) c.abort();
				live.delete(id);
				deps.budget?.release(id);
				try {
					l.handle.kill();
				} catch {
					// already gone
				}
				for (const w of l.waiters) w();
			}
		},

		get: (id: string) => runs.get(id),
		isLive: (id: string) => live.has(id),
		/** Kills a worker without warning, as a crash would. For tests and diagnostics. */
		killWorker(id: string): boolean {
			const l = live.get(id);
			if (!l) return false;
			l.handle.kill();
			return true;
		},
	};
}

export type AgentHost = ReturnType<typeof createAgentHost>;
