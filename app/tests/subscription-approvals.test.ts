import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgentHost, MAX_OWNER_ASKS, type RunTask, type WorkerHandle } from "../src/main/agents/host";
import type { AgentRunResult } from "../src/main/agents/runner";
import { askOwnerTool } from "../src/main/agents/tools/ask-owner";
import { requestCredentialTool } from "../src/main/agents/tools/credential";
import { defineTool, runTool, type ToolContext, toOwnerAnswer } from "../src/main/agents/tools/registry";
import type { FromWorker, ToWorker } from "../src/main/agents/worker/protocol";
import { agentSource } from "../src/main/approvals/sources";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { tempDir } from "./helpers";

/**
 * TASK-218: owner approvals for SubscriptionRunner runs. The fake worker runs the real registry (runTool) with the
 * same ctx.approve as worker.ts (rpc "approve" read by toOwnerAnswer); only Claude Code is replaced by a script.
 */
const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const effects: string[] = [];
const notes: (string | undefined)[] = [];
/** An owner-approval tool with a visible effect. */
const payTool = defineTool({ name: "post_listing", description: "Post a listing.", input: z.object({ amount: z.number() }), approval: "owner", handler: async ({ amount }) => (effects.push(`posted ${amount}`), "paid") });
/** No approval; it shows how often the earlier step ran. */
const clickTool = defineTool({ name: "click", description: "Click.", input: z.object({ what: z.string() }), approval: "none", handler: async ({ what }) => (effects.push(`click ${what}`), "ok") });
const ask = askOwnerTool();
const card = { goal: "Sign in to the shop", done: ["Opened the page"], why: "A sign-in is needed", steps: ["Sign in", "Press Done"] };

type Script = (call: (name: "post_listing" | "click" | "ask_owner" | "request_credential", input: unknown) => Promise<{ ok: boolean; result?: unknown; error?: string }>, prompt: string) => Promise<string>;

function fakeWorker(script: Script, log: { jobs: unknown[]; handles: { die(): void }[] }): WorkerHandle {
	const listeners: ((m: FromWorker) => void)[] = [];
	const exits: ((c: number) => void)[] = [];
	const rpcs = new Map<number, (v: unknown) => void>();
	let n = 0;
	const ac = new AbortController();
	const emit = (m: FromWorker) => listeners.forEach((f) => f(m));
	const rpc = (method: "approve", args: unknown) => new Promise<unknown>((res) => (rpcs.set(++n, res), emit({ t: "rpc", id: n, method, args })));
	const h: WorkerHandle & { die(): void } = {
		post(msg: ToWorker) {
			if (msg.t === "run") {
				log.jobs.push(msg.job);
				const ctx: ToolContext = { runId: msg.job.runId, agent: msg.job.agent, signal: ac.signal, code: "c0de", taint: { untrusted: false, sources: [] }, approve: async (c) => toOwnerAnswer(await rpc("approve", c)) };
				const defs = { post_listing: payTool, click: clickTool, ask_owner: ask, request_credential: requestCredentialTool() } as const;
				const prompt = msg.job.prompt ?? (msg.job.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
				void script((name, input) => runTool(defs[name] as never, input, name === "ask_owner" ? { ...ctx, get ownerNote() { return undefined; } } : ctx), prompt).then((text) => {
					const result: AgentRunResult = { stopReason: ac.signal.aborted ? "aborted" : "done", text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: null, steps: 1, messages: [], state: msg.job.state ?? ({} as never), pending: [] };
					emit({ t: "result", result });
				});
			} else if (msg.t === "rpc-result") rpcs.get(msg.id)?.(msg.ok ? msg.value : false);
			else if (msg.t === "abort") ac.abort();
		},
		onMessage(fn) {
			listeners.push(fn);
			if (listeners.length === 1) setTimeout(() => emit({ t: "ready" }), 0);
		},
		onExit: (fn) => void exits.push(fn),
		kill: () => ac.abort(),
		die: () => exits.forEach((f) => f(1)),
	};
	log.handles.push(h);
	return h;
}

const task: RunTask = { agent: "shop-helper", slot: "main", system: "Test.", prompt: "Click, ask the owner, then pay.", toolNames: [], maxSteps: 6, runTokens: 100_000 };

async function setup(script: Script, ownerWaitMs?: number, credentialFor?: (requestId: string) => string | null) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const log = { jobs: [] as unknown[], handles: [] as { die(): void }[] };
	const host = createAgentHost({
		repos,
		spawn: () => fakeWorker(script, log),
		resolve: async () => ({ runner: "subscription", target: { kind: "claude-subscription", modelId: "claude-haiku-4-5-20251001", providerId: "s1", providerName: "Claude" } }),
		shellMode: () => "off",
		workRoot: tempDir(),
		stopGraceMs: 30,
		...(ownerWaitMs ? { ownerWaitMs } : {}),
	});
	// The same list the app uses (approvals/index.ts): needs_approval runs and running runs with a live card.
	const source = agentSource({
		waiting: () => [...repos.agentRuns.list({ where: { status: "needs_approval" } }), ...repos.agentRuns.list({ where: { status: "running" } }).filter((r) => Array.isArray(r.pending) && r.pending.length > 0)],
		resume: (id, a) => host.resume(id, a),
		cancel: (id) => void host.cancel(id),
		...(credentialFor ? { credentialFor } : {}),
	});
	return { host, repos, source, log };
}
async function until(cond: () => boolean, ms = 2_000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}
const reset = () => ((effects.length = 0), (notes.length = 0));

/** The usual script: click, ask the owner (keep the answer text), then pay. */
const usual: Script = async (call) => {
	await call("click", { what: "start" });
	const a = await call("ask_owner", card);
	if (!a.ok) return `stopped: ${a.error}`;
	notes.push(String(a.result));
	const p = await call("post_listing", { amount: 5 });
	return p.ok ? "done" : `not paid: ${p.error}`;
};

describe("owner approvals in Claude subscription runs (TASK-218)", () => {
	it("ask_owner shows a Needs You card; Done continues the same run once, with the owner's note", async () => {
		reset();
		const { host, source, log } = await setup(usual);
		const id = await host.start(task);
		await until(() => source.list().length === 1);
		const item = source.list()[0]!;
		expect(item).toMatchObject({ kind: "needs_you", source: "agent", card: { goal: "Sign in to the shop" } });
		expect(effects).toEqual(["click start"]);
		await source.answer(item as never, "done", "Signed in as the shop owner");
		// Now post_listing waits for its own yes.
		await until(() => source.list()[0]?.kind === "approval");
		const pay = source.list()[0]!;
		expect(pay.calls?.[0]?.tool).toBe("post_listing");
		await source.answer(pay as never, "yes", null);
		const end = await host.wait(id);
		expect(end).toMatchObject({ status: "finished", stopReason: "done", text: "done", pending: [] });
		expect(effects).toEqual(["click start", "posted 5"]);
		expect(notes[0]).toContain("Signed in as the shop owner");
		expect(log.handles).toHaveLength(1);
		// A second press on the same card does nothing: the run no longer waits.
		await expect(source.answer(item as never, "done", null)).rejects.toThrow();
		expect(effects).toEqual(["click start", "posted 5"]);
	});

	it("No means the tool does not run, and the owner's reason reaches the agent", async () => {
		reset();
		const { host, source } = await setup(async (call) => {
			const p = await call("post_listing", { amount: 9 });
			return p.ok ? "paid" : `refused: ${p.error}`;
		});
		const id = await host.start(task);
		await until(() => source.list().length === 1);
		await source.answer(source.list()[0]! as never, "no", "too expensive");
		const end = await host.wait(id);
		expect(effects).toEqual([]);
		expect(end.text).toMatch(/refused: The owner said no: too expensive/);
	});

	it("Stop all and Cancel during the wait: the tool does not run and the card goes", async () => {
		reset();
		const pay: Script = async (call) => ((await call("post_listing", { amount: 1 })).ok ? "paid" : "refused");
		const a = await setup(pay);
		const id1 = await a.host.start(task);
		await until(() => a.source.list().length === 1);
		a.host.stopAll();
		const e1 = await a.host.wait(id1);
		expect(e1.status).toBe("finished");
		expect(a.source.list()).toEqual([]);
		const b = await setup(pay);
		const id2 = await b.host.start(task);
		await until(() => b.source.list().length === 1);
		await b.source.answer(b.source.list()[0]! as never, "cancel", null);
		const e2 = await b.host.wait(id2);
		expect(e2.status).toBe("finished");
		expect(b.source.list()).toEqual([]);
		expect(effects).toEqual([]);
	});

	it("no answer in time: the run stops as needs_approval and frees the queue; Done starts it again with the note, without the old yes", async () => {
		reset();
		const { host, repos, source, log } = await setup(usual, 80);
		const id = await host.start(task);
		await until(() => repos.agentRuns.get(id)?.status === "needs_approval", 3_000);
		expect(host.liveIds()).toEqual([]);
		expect(source.list()).toHaveLength(1);
		expect(source.list()[0]!.summary).toMatch(/starts again from its task/);
		expect(effects).toEqual(["click start"]);
		await source.answer(source.list()[0]! as never, "done", "I signed in");
		await until(() => log.jobs.length === 2);
		const job = log.jobs[1] as { approvals?: unknown; messages?: { content: unknown }[] };
		expect(job.approvals).toBeUndefined();
		const text = (job.messages ?? []).map((m) => String(m.content)).join("\n");
		expect(text).toContain("Click, ask the owner, then pay.");
		// The note holds no text the model wrote (the ask_owner goal).
		expect(text.split("[Owner answers]")[1]).not.toContain("Sign in to the shop");
		expect(text).toMatch(/\[Owner answers\][\s\S]*ask_owner[\s\S]*Done, continue[\s\S]*I signed in/);
		// The new start asks again live (no kept yes); the test stops it here.
		await until(() => source.list().length === 1);
		host.stopAll();
		await host.wait(id);
		expect(effects.filter((e) => e.startsWith("posted"))).toEqual([]);
	});

	it("a credential form answered while the run waits gives the tool only the handle", async () => {
		reset();
		const HANDLE = "cred_00000000-0000-4000-8000-000000000001";
		const { host, source } = await setup(
			async (call) => {
				const r = await call("request_credential", { service: "test-api", why: "To read the shop orders", fields: [{ name: "api_key", label: "API key", kind: "api-key" }] });
				return r.ok ? String(r.result) : `refused: ${r.error}`;
			},
			undefined,
			() => HANDLE,
		);
		const id = await host.start(task);
		await until(() => source.list().length === 1);
		expect(source.list()[0]!.form?.service).toBe("test-api");
		await source.answer(source.list()[0]! as never, "done", null);
		const end = await host.wait(id);
		expect(end.text).toContain(`Your handle is ${HANDLE}`);
	});

	it("a worker that dies, or Rozi closing, while a call waits keeps the card and runs nothing", async () => {
		reset();
		const pay: Script = async (call) => ((await call("post_listing", { amount: 2 })).ok ? "paid" : "refused");
		const a = await setup(pay);
		const id = await a.host.start(task);
		await until(() => a.source.list().length === 1);
		a.log.handles[0]!.die();
		await until(() => a.repos.agentRuns.get(id)?.status === "needs_approval");
		expect(a.source.list()).toHaveLength(1);
		expect(a.repos.agentRuns.get(id)!.error).toMatch(/did not do the step/);
		// Rozi closed: a new host on the same database finds the run "running" with its card.
		const b = await setup(pay);
		const id2 = await b.host.start(task);
		await until(() => b.source.list().length === 1);
		const again = createAgentHost({ repos: b.repos, spawn: () => fakeWorker(pay, b.log), resolve: async () => ({ runner: "subscription", target: { kind: "claude-subscription", modelId: "m", providerId: "s1", providerName: "Claude" } }), shellMode: () => "off", workRoot: tempDir() });
		again.recover();
		expect(b.repos.agentRuns.get(id2)).toMatchObject({ status: "needs_approval" });
		expect((b.repos.agentRuns.get(id2)!.pending as { tool: string }[])[0]!.tool).toBe("post_listing");
		expect(effects).toEqual([]);
		b.host.stopAll();
	});

	it("one call waits at a time; a run may ask at most MAX_OWNER_ASKS times; an unclear reply is a no", async () => {
		reset();
		const { host, source } = await setup(async (call) => {
			const both = await Promise.all([call("post_listing", { amount: 1 }), call("post_listing", { amount: 2 })]);
			return both.map((x) => (x.ok ? "ok" : x.error)).join(" | ");
		});
		const id = await host.start(task);
		await until(() => source.list().length === 1);
		await source.answer(source.list()[0]! as never, "yes", null);
		expect((await host.wait(id)).text).toMatch(/^ok \| Another call waits for the owner now/);
		expect(effects).toEqual(["posted 1"]);

		reset();
		const many = await setup(async (call) => {
			const out: string[] = [];
			for (let i = 0; i < MAX_OWNER_ASKS + 1; i++) out.push((await call("post_listing", { amount: i })).ok ? "ok" : "no");
			return out.join(",");
		});
		const id2 = await many.host.start(task);
		for (let i = 0; i < MAX_OWNER_ASKS; i++) {
			await until(() => many.source.list().length === 1);
			await many.source.answer(many.source.list()[0]! as never, "no", null);
		}
		expect((await many.host.wait(id2)).text).toBe(`${Array(MAX_OWNER_ASKS).fill("no").join(",")},no`);
		expect(effects).toEqual([]);
		expect(toOwnerAnswer("yes")).toEqual({ approved: false });
		expect(toOwnerAnswer({ approved: "true" })).toEqual({ approved: false });
		expect(toOwnerAnswer(null)).toEqual({ approved: false });
	});
});
