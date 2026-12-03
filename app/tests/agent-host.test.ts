import { join } from "node:path";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { BudgetError, createBudget } from "../src/main/agents/budget";
import { createAgentHost, type HostDeps, type RunTask, type WorkerHandle } from "../src/main/agents/host";
import { defineTool, type ToolDef } from "../src/main/agents/tools/registry";
import type { FromWorker, ToWorker } from "../src/main/agents/worker/protocol";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

/* ---------- helpers ---------- */

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

async function db() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return createRepos(() => d);
}

/** Counts real tool runs across workers (a resumed run must not repeat a finished step). */
const toolRuns: string[] = [];
const noteTool = (): ToolDef =>
	defineTool({
		name: "save_note",
		description: "Save a note.",
		input: z.object({ text: z.string() }),
		approval: "none",
		handler: async ({ text }) => {
			toolRuns.push(text);
			return { saved: text };
		},
	});

/** An in-process worker with the note tool (see worker-helpers.ts). */
const inProcessWorker = (tool: () => ToolDef = noteTool): WorkerHandle => inProcessWorkerWith(() => [tool()]);

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const callNote = (id: string, text: string, u = usage) => ({
	content: [{ type: "tool-call" as const, toolCallId: id, toolName: "save_note", input: JSON.stringify({ text }) }],
	finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
	usage: u,
	warnings: [],
});
/** A step that reads `input` tokens and writes `output` tokens. */
const big = (input: number, output: number) => ({ inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: output, reasoning: 0 } });
const answer = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] });
type Reply = ReturnType<typeof callNote> | ReturnType<typeof answer> | "hang";

/** The real model in main. "hang" waits until the call is aborted (the worker died). */
function scriptedModel(replies: Reply[]) {
	const prompts: LanguageModelV4CallOptions["prompt"][] = [];
	let i = 0;
	const model = new MockLanguageModelV4({
		doGenerate: async (opts) => {
			prompts.push(opts.prompt);
			const r = replies[i++];
			if (!r) throw new Error("no more replies");
			if (r === "hang") return new Promise((_, reject) => opts.abortSignal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
			return r;
		},
	});
	return { model, prompts };
}

const task: RunTask = { agent: "market-finder", slot: "main", system: "Test agent.", prompt: "Save two notes, then say done.", toolNames: ["save_note"], maxSteps: 6, runTokens: 100_000 };

async function setup(model: MockLanguageModelV4, over: Partial<HostDeps> = {}) {
	const repos = await db();
	const rows: unknown[] = [];
	const checkpoints: number[] = [];
	const host = createAgentHost({
		repos,
		spawn: inProcessWorker,
		resolve: async () => ({ runner: "api", target: { kind: "openai", modelId: "gpt-test", providerId: "p1", providerName: "Test" }, model }),
		price: async () => ({ input: 1, output: 2 }),
		record: (r) => rows.push(r),
		shellMode: () => "off",
		workRoot: tempDir(),
		stopGraceMs: 50,
		onChange: (r) => r.checkpointAt && checkpoints.push(r.steps),
		...over,
	});
	return { host, repos, rows, checkpoints };
}

/** Waits until a condition is true (checkpoints arrive in the background). */
async function until(cond: () => boolean, ms = 2_000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

/* ---------- tests ---------- */

describe("agent host", () => {
	it("runs a task in a worker: checkpoint after each step, result saved, usage sent to main", async () => {
		toolRuns.length = 0;
		const { model } = scriptedModel([callNote("c1", "one"), callNote("c2", "two"), answer("done")]);
		const { host, rows, checkpoints } = await setup(model);
		const id = await host.start(task);
		const run = await host.wait(id);
		expect(run).toMatchObject({ status: "finished", stopReason: "done", text: "done", steps: 3, usedTokens: 330, starts: 1, workerPid: null });
		expect(toolRuns).toEqual(["one", "two"]);
		expect(checkpoints).toContain(1);
		expect(checkpoints).toContain(2);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toMatchObject({ runId: id, ok: true, target: { providerId: "p1" } });
	});

	it("a killed run resumes from its last checkpoint and does not repeat finished tool calls", async () => {
		toolRuns.length = 0;
		// Worker 1: step 1 saves "one", then the model call for step 2 hangs and the worker is killed.
		// Worker 2: goes on from the checkpoint: saves "two", then answers.
		const { model, prompts } = scriptedModel([callNote("c1", "one"), "hang", callNote("c2", "two"), answer("done")]);
		const { host } = await setup(model);
		const id = await host.start(task);
		await until(() => host.get(id)!.steps === 1 && prompts.length === 2);
		expect(host.killWorker(id)).toBe(true);
		const killed = await host.wait(id);
		expect(killed).toMatchObject({ status: "interrupted", steps: 1, usedTokens: 110 });
		expect(toolRuns).toEqual(["one"]);

		await host.resume(id);
		const run = await host.wait(id);
		expect(run).toMatchObject({ status: "finished", stopReason: "done", text: "done", steps: 3, starts: 2 });
		expect(toolRuns).toEqual(["one", "two"]); // "one" ran once
		// The resumed worker sent the saved step: the first prompt after the kill already has the tool result.
		expect(JSON.stringify(prompts[2])).toContain('"saved":"one"');
		expect(run.usedTokens).toBe(330);
		expect(run.state).toMatchObject({ code: (killed.state as { code: string }).code });
	});

	it("recover() marks runs left running by a crash as interrupted", async () => {
		const { model } = scriptedModel([]);
		const { host, repos } = await setup(model);
		repos.agentRuns.create({ id: "old", agent: "a", slot: "main", runner: "api", status: "running", stopReason: null, task, state: {}, text: null, error: null, retryAfter: null, workerPid: 99, workdir: null, checkpointAt: null });
		expect(host.recover()).toBe(1);
		expect(repos.agentRuns.get("old")).toMatchObject({ status: "interrupted", workerPid: null });
	});

	it("needs_approval: pauses, keeps the pending call, and resumes only with an answer", async () => {
		toolRuns.length = 0;
		const ask = (): ToolDef => defineTool({ name: "save_note", description: "Save a note. Needs the owner.", input: z.object({ text: z.string() }), approval: "owner", handler: async ({ text }) => (toolRuns.push(text), { saved: text }) });
		const { model } = scriptedModel([callNote("c1", "secret plan"), answer("saved")]);
		const { host } = await setup(model, { spawn: () => inProcessWorker(ask) });
		const id = await host.start(task);
		const paused = await host.wait(id);
		expect(paused).toMatchObject({ status: "needs_approval", stopReason: "needs_approval" });
		const pending = paused.pending as { approvalId: string; tool: string }[];
		expect(pending[0]!.tool).toBe("save_note");
		await expect(host.resume(id)).rejects.toThrow(/Answer every waiting tool call/);
		await host.resume(id, [{ approvalId: pending[0]!.approvalId, approved: true }]);
		const run = await host.wait(id);
		expect(run).toMatchObject({ status: "finished", stopReason: "done", text: "saved" });
		expect(toolRuns).toEqual(["secret plan"]);
	});

	it("stop: aborts the run; a finished run cannot be resumed", async () => {
		const { model } = scriptedModel(["hang"]);
		const { host } = await setup(model);
		const id = await host.start(task);
		await until(() => host.isLive(id));
		host.stop(id);
		const run = await host.wait(id);
		expect(run.status).toBe("finished");
		expect(run.stopReason).toBe("aborted");
		await expect(host.resume(id)).rejects.toThrow(/cannot go on/);
	});

	it("the worker never gets the model object or a key", async () => {
		const sent: ToWorker[] = [];
		const { model } = scriptedModel([answer("ok")]);
		const { host } = await setup(model, {
			spawn: () => {
				const h = inProcessWorker();
				return { ...h, pid: h.pid, post: (m: ToWorker) => (sent.push(m), h.post(m)) };
			},
		});
		const id = await host.start(task);
		await host.wait(id);
		const job = JSON.stringify(sent.find((m) => m.t === "run"));
		expect(job).not.toContain("apiKey");
		expect(job).not.toContain("doGenerate");
	});

	/* ---------- token budget (TASK-058) ---------- */

	/** A budget whose "today" is the usage rows the host recorded, as in the app. */
	function budgetOn(rows: unknown[], dailyTokens: number, runTokens = dailyTokens) {
		const tokens = (r: unknown) => {
			const u = (r as { usage: { inputTokens: number; outputTokens: number } }).usage;
			return u.inputTokens + u.outputTokens;
		};
		return createBudget({ limits: () => ({ dailyTokens, runTokens }), usedToday: () => rows.reduce<number>((n, r) => n + tokens(r), 0) });
	}

	it("budget: a run stops at the daily limit, and the ledger matches the run", async () => {
		const loop = Array.from({ length: 8 }, (_, i) => callNote(`c${i}`, `n${i}`, big(900, 100)));
		const { model } = scriptedModel(loop);
		const rows: unknown[] = [];
		const budget = budgetOn(rows, 3_000);
		const { host } = await setup(model, { budget, record: (r) => rows.push(r) });
		const id = await host.start({ ...task, maxSteps: 20 });
		// While it runs, the whole grant is held.
		expect(budget.status()).toMatchObject({ used: 0, reserved: 3_000, left: 0 });
		const run = await host.wait(id);
		// Step 3 would read about 2,000 more tokens; only 1,000 are left, so it is not started.
		expect(run).toMatchObject({ status: "finished", stopReason: "budget", steps: 2, usedTokens: 2_000 });
		expect(run.usedTokens).toBeLessThanOrEqual(3_000);
		expect(rows).toHaveLength(2);
		// The ledger: the usage rows add up to the run's tokens, and no hold is left.
		expect(budget.status()).toMatchObject({ used: 2_000, reserved: 0, left: 1_000 });
		expect(budget.holds()).toBe(0);
	});

	it("budget: a second run cannot take tokens held for a live run", async () => {
		const { model } = scriptedModel(["hang", answer("late")]);
		const rows: unknown[] = [];
		const budget = budgetOn(rows, 5_000);
		const { host } = await setup(model, { budget, record: (r) => rows.push(r) });
		const first = await host.start({ ...task, runTokens: 4_000 });
		await until(() => host.isLive(first));
		expect(budget.status()).toMatchObject({ reserved: 4_000, left: 1_000 });

		const second = await host.start({ ...task, runTokens: 4_000 });
		expect(host.get(second)).toMatchObject({ status: "finished", stopReason: "budget", starts: 0 });
		expect(host.get(second)!.error).toMatch(/daily token limit/);
		expect(host.isLive(second)).toBe(false);

		host.stop(first);
		await host.wait(first);
		expect(budget.status()).toMatchObject({ used: 0, reserved: 0, left: 5_000 });
	});

	it("budget: the Settings run limit caps a task that asks for more", async () => {
		const { model, prompts } = scriptedModel([answer("ok")]);
		const sent: ToWorker[] = [];
		const budget = budgetOn([], 500_000, 50_000);
		const { host } = await setup(model, {
			budget,
			spawn: () => {
				const h = inProcessWorker();
				return { ...h, pid: h.pid, post: (m: ToWorker) => (sent.push(m), h.post(m)) };
			},
		});
		await host.wait(await host.start({ ...task, runTokens: 400_000 }));
		const job = sent.find((m) => m.t === "run") as Extract<ToWorker, { t: "run" }>;
		expect(job.job.runTokens).toBe(50_000);
		expect(prompts).toHaveLength(1);
	});

	it("budget: resume is refused when the day is used up; the run stays resumable", async () => {
		const { model } = scriptedModel([callNote("c1", "one", big(1_500, 500)), "hang", answer("done")]);
		const rows: unknown[] = [];
		let daily = 10_000;
		const budget = createBudget({
			limits: () => ({ dailyTokens: daily, runTokens: 10_000 }),
			usedToday: () => rows.reduce<number>((n, r) => n + ((r as { usage: { inputTokens: number; outputTokens: number } }).usage.inputTokens + (r as { usage: { outputTokens: number } }).usage.outputTokens), 0),
		});
		const { host } = await setup(model, { budget, record: (r) => rows.push(r) });
		const id = await host.start(task);
		await until(() => host.get(id)!.steps === 1 && host.isLive(id));
		host.killWorker(id);
		const killed = await host.wait(id);
		expect(killed).toMatchObject({ status: "interrupted", usedTokens: 2_000 });
		expect(budget.status()).toMatchObject({ used: 2_000, reserved: 0 });

		daily = 3_000; // the owner lowers the limit: 1,000 left, less than a run needs
		await expect(host.resume(id)).rejects.toBeInstanceOf(BudgetError);
		expect(host.get(id)).toMatchObject({ status: "interrupted", starts: 1 });
		expect(budget.holds()).toBe(0);
	});
});

/* ---------- Epic 4C: Activity Log hooks, Stop all, power-cut recovery ---------- */

describe("agent host: Epic 4C", () => {
	it("tells about every tool call with its name, input and result (Activity Log, TASK-099)", async () => {
		toolRuns.length = 0;
		const { model } = scriptedModel([callNote("c1", "one"), callNote("c2", "two"), answer("done")]);
		const calls: { tool: string; input: unknown; ok: boolean }[] = [];
		const { host } = await setup(model, { onTool: (_run, c) => calls.push(c) });
		await host.wait(await host.start(task));
		await until(() => calls.length === 2);
		expect(calls).toEqual([
			{ tool: "save_note", input: { text: "one" }, ok: true },
			{ tool: "save_note", input: { text: "two" }, ok: true },
		]);
	});

	it("Stop all stops a working run and a run that is still starting (TASK-100)", async () => {
		const { model } = scriptedModel(["hang"]);
		let open!: () => void;
		const gate = new Promise<void>((r) => (open = r));
		let n = 0;
		const target = { runner: "api" as const, target: { kind: "openai" as const, modelId: "gpt-test", providerId: "p1", providerName: "Test" }, model };
		const { host } = await setup(model, { resolve: async () => (++n === 2 && (await gate), target) });
		const a = await host.start(task);
		await until(() => host.isLive(a));
		const bStarted = host.start(task);
		expect(host.stopAll()).toEqual([a]);
		open();
		const b = await bStarted;
		expect(await host.wait(a)).toMatchObject({ status: "finished", stopReason: "aborted" });
		expect(host.get(b)).toMatchObject({ status: "finished", stopReason: "aborted", error: "Stopped by Stop all before it started." });
		expect(host.isLive(b)).toBe(false);
	});

	it("lost internet: the run is interrupted with its finished steps and goes on after a yes (TASK-101)", async () => {
		toolRuns.length = 0;
		const replies: (Reply | "offline")[] = [callNote("c1", "one"), "offline", callNote("c2", "two"), answer("done")];
		let i = 0;
		const model = new MockLanguageModelV4({
			doGenerate: async () => {
				const r = replies[i++];
				if (r === "offline") throw new Error("Cannot connect to API: fetch failed (getaddrinfo ENOTFOUND api.example.com)");
				return r as Exclude<Reply, "hang">;
			},
		});
		const { host } = await setup(model);
		const id = await host.start(task);
		const cut = await host.wait(id);
		expect(cut).toMatchObject({ status: "interrupted", stopReason: "offline", steps: 1 });
		expect(cut.error).toMatch(/internet connection was lost/);
		expect(toolRuns).toEqual(["one"]);
		await host.resume(id);
		expect(await host.wait(id)).toMatchObject({ status: "finished", stopReason: "done", steps: 3 });
		expect(toolRuns).toEqual(["one", "two"]);
	});

	it("a cut right after the owner's yes asks again; the call never runs unasked (TASK-101)", async () => {
		toolRuns.length = 0;
		const ask = (): ToolDef => defineTool({ name: "save_note", description: "Save a note. Needs the owner.", input: z.object({ text: z.string() }), approval: "owner", handler: async ({ text }) => (toolRuns.push(text), { saved: text }) });
		const { model, prompts } = scriptedModel([callNote("c1", "plan"), "hang", answer("ok, not saved")]);
		const { host } = await setup(model, { spawn: () => inProcessWorker(ask) });
		const id = await host.start(task);
		const paused = await host.wait(id);
		const pending = paused.pending as { approvalId: string }[];
		await host.resume(id, [{ approvalId: pending[0]!.approvalId, approved: true }]);
		await until(() => prompts.length === 2);
		// The yes ran the call; the cut came before the next checkpoint.
		host.killWorker(id);
		const cut = await host.wait(id);
		expect(cut).toMatchObject({ status: "needs_approval", stopReason: "needs_approval" });
		expect((cut.pending as unknown[]).length).toBe(1);
		expect(cut.error).toMatch(/waits for your answer again/);
		await expect(host.resume(id)).rejects.toThrow(/Answer every waiting tool call/);
		await host.resume(id, [{ approvalId: (cut.pending as { approvalId: string }[])[0]!.approvalId, approved: false, reason: "no" }]);
		expect(await host.wait(id)).toMatchObject({ status: "finished", stopReason: "done" });
		expect(toolRuns).toEqual(["plan"]);
	});

	it("recover(): a run cut off while it waited for a tool answer waits again, not interrupted", async () => {
		const { model } = scriptedModel([]);
		const { host, repos } = await setup(model);
		const messages = [
			{ role: "user", content: "x" },
			{
				role: "assistant",
				content: [
					{ type: "tool-call", toolCallId: "t1", toolName: "save_note", input: { text: "a" } },
					{ type: "tool-approval-request", approvalId: "ap1", toolCallId: "t1" },
				],
			},
		];
		repos.agentRuns.create({ id: "cut", agent: "a", slot: "main", runner: "api", status: "running", stopReason: null, task, state: {}, messages, text: null, error: null, retryAfter: null, workerPid: 99, workdir: null, checkpointAt: null });
		expect(host.recover()).toBe(1);
		expect(repos.agentRuns.get("cut")).toMatchObject({ status: "needs_approval", pending: [{ approvalId: "ap1", tool: "save_note", input: { text: "a" } }] });
	});
});
