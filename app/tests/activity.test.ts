import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRun } from "../src/shared/models";
import { createActivityLog, createRunRecorder, daySummary, toolHint } from "../src/main/activity/activity";
import { isOffline } from "../src/main/agents/api-runner";
import { agentsOverview } from "../src/main/agents/overview";
import { createRunQueue } from "../src/main/agents/queue";
import { LimitPause } from "../src/main/ai/routing";
import { resumeSource } from "../src/main/approvals/sources";
import { localDay } from "../src/main/dashboard/dashboard";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return { d, repos: createRepos(() => d), log: createActivityLog({ getDb: () => d }) };
}

const TASK = { agent: "creator", title: "Write the menu", way: "local-services", platform: "OLX", slot: "main", system: "s", prompt: "p", toolNames: [], maxSteps: 3, runTokens: 1000 };
const run = (p: Partial<AgentRun>): AgentRun =>
	({ id: "r1", agent: "creator", slot: "main", runner: "api", status: "running", stopReason: null, task: TASK, messages: [], state: {}, pending: [], steps: 0, usedTokens: 0, text: null, error: null, retryAfter: null, workerPid: null, workdir: null, starts: 1, checkpointAt: null, createdAt: "2026-12-02T05:00:00.000Z", updatedAt: "2026-12-02T05:00:00.000Z", ...p }) as AgentRun;

describe("Activity Log (TASK-099)", () => {
	it("is append only: the database refuses a change or a delete", async () => {
		const { d, log } = await setup();
		const e = log.add({ actor: "owner", kind: "stop_all", summary: "Stop all" })!;
		expect(() => d.prepare("UPDATE activity SET summary = 'x' WHERE id = ?").run(e.id)).toThrow(/append only/);
		expect(() => d.prepare("DELETE FROM activity WHERE id = ?").run(e.id)).toThrow(/append only/);
		expect(log.list({ limit: 10 }).entries).toHaveLength(1);
	});

	it("never throws when a write fails", () => {
		const errs: string[] = [];
		const log = createActivityLog({ getDb: () => { throw new Error("no db"); }, log: (t) => errs.push(t) });
		expect(log.add({ actor: "rozi", kind: "recovery", summary: "x" })).toBeNull();
		expect(errs).toHaveLength(1);
	});

	it("records each run change once, with its way and platform, also after a restart", async () => {
		const { log } = await setup();
		const rec = createRunRecorder(log);
		rec.changed(run({}));
		rec.changed(run({ steps: 1 })); // a checkpoint save: same status
		rec.changed(run({ steps: 2 }));
		rec.tool(run({}), { tool: "run_shell", input: { command: "Get-Date  -Format o" }, ok: true });
		rec.tool(run({}), { tool: "write_document", input: { path: "menu.docx" }, ok: false, error: "disk full" });
		rec.changed(run({ status: "needs_approval", stopReason: "needs_approval" }));
		// A restart: a new recorder sees the same state again and writes nothing.
		const again = createRunRecorder(log);
		again.changed(run({ status: "needs_approval", stopReason: "needs_approval" }));
		again.changed(run({ status: "running", starts: 2, steps: 2 }));
		again.changed(run({ status: "finished", stopReason: "done", starts: 2, text: "Menu written." }));
		const all = log.list({ limit: 50 }).entries.reverse();
		expect(all.map((e) => `${e.kind}:${e.outcome}:${e.summary}`)).toEqual([
			"run:null:Started: Write the menu",
			"tool:ok:Used run_shell: Get-Date -Format o",
			"tool:failed:write_document did not work (menu.docx): disk full",
			"run:waiting:Waits for you: Write the menu",
			"run:null:Went on from its last checkpoint (step 2): Write the menu",
			"run:ok:Finished: Write the menu. Menu written.",
		]);
		expect(all.every((e) => e.way === "local-services" && e.platform === "OLX" && e.runId === "r1" && e.actor === "creator")).toBe(true);
		expect(log.list({ way: "local-services", kind: "tool", limit: 10 }).entries).toHaveLength(2);
		expect(log.list({ platform: "Fiverr", limit: 10 }).entries).toHaveLength(0);
		expect(log.facets()).toEqual({ actors: ["creator"], ways: ["local-services"], platforms: ["OLX"] });
	});

	it("keeps no customer text: no tool input and no answer text for customer runs", async () => {
		const { log } = await setup();
		const rec = createRunRecorder(log);
		const c = run({ task: { ...TASK, customer: true } });
		rec.tool(c, { tool: "run_shell", input: { command: "echo Sara 0300-1234567" }, ok: true });
		rec.changed({ ...c, status: "finished", stopReason: "done", text: "Dear Sara, your CV is ready." });
		const text = JSON.stringify(log.list({ limit: 10 }));
		expect(text).not.toContain("Sara");
		expect(toolHint("run_shell", { command: "x" }, true)).toBe("");
		expect(toolHint("run_shell", { command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456'" }, false)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
	});

	it("pages with 'before' and filters by day", async () => {
		const { log } = await setup();
		for (let i = 0; i < 5; i++) log.add({ actor: "owner", kind: "answer", summary: `a${i}`, at: `2026-12-02T0${i}:00:00.000Z` });
		log.add({ actor: "owner", kind: "answer", summary: "old", at: "2026-11-01T06:00:00.000Z" });
		const p1 = log.list({ limit: 2 });
		expect(p1.entries.map((e) => e.summary)).toEqual(["a4", "a3"]);
		expect(p1.more).toBe(true);
		expect(log.list({ limit: 10, before: p1.entries[1]!.at }).entries.map((e) => e.summary)).toEqual(["a2", "a1", "a0", "old"]);
		expect(log.list({ limit: 10, day: localDay(new Date("2026-11-01T06:00:00.000Z")) }).entries.map((e) => e.summary)).toEqual(["old"]);
	});
});

describe("daily summary (TASK-103)", () => {
	it("an empty day says nothing happened", async () => {
		const { d } = await setup();
		const s = daySummary(d, "2026-12-01");
		expect(s.lines).toEqual(["Nothing happened on this day. No AI was used, so it cost nothing."]);
		expect(s.ai).toMatchObject({ calls: 0, usd: 0 });
	});

	it("counts runs, tools, answers, schedules, orders and AI cost from the records", async () => {
		const { d, repos, log } = await setup();
		const at = new Date();
		const day = localDay(at);
		const rec = createRunRecorder(log);
		rec.changed(run({}));
		rec.tool(run({}), { tool: "run_shell", input: {}, ok: true });
		rec.changed(run({ status: "finished", stopReason: "done" }));
		rec.changed(run({ id: "r2" }));
		rec.changed(run({ id: "r2", status: "finished", stopReason: "error", error: "boom" }));
		log.add({ actor: "owner", kind: "answer", summary: "yes" });
		log.add({ actor: "scheduler", kind: "slot", outcome: "waiting", summary: "asks", detail: { event: "ask" } });
		log.add({ actor: "scheduler", kind: "slot", outcome: "ok", summary: "ran", detail: { event: "end" } });
		log.add({ actor: "owner", kind: "stop_all", outcome: "stopped", summary: "Stop all" });
		const usage = (p: Partial<Parameters<typeof repos.aiUsage.create>[0]>) =>
			repos.aiUsage.create({ providerId: null, providerKind: "openai", providerName: "OpenAI", model: "m", slot: "main", purpose: "agent.creator", ok: true, error: null, inputTokens: 1000, outputTokens: 100, costUsd: 0.25, billing: "api", runId: "r1", ...p });
		usage({});
		usage({ costUsd: null }); // a paid call with an unknown price: not shown as $0
		usage({ providerName: "Claude", providerKind: "claude-subscription", billing: "subscription", costUsd: null, ok: false, error: "x" });
		const o = repos.orders.create({ customerName: "A", customerContact: null, service: "cv", request: "r", pricePkr: 1500, status: "delivered", deliveredAt: at.toISOString(), cancelledAt: null, checks: {}, checkedAt: at.toISOString() });
		repos.orderPayments.create({ orderId: o.id, amountPkr: 1000, method: "raast", paidAt: at.toISOString() });
		const s = daySummary(d, day);
		expect(s.runs).toMatchObject({ started: 2, finished: 1, failed: 1 });
		expect(s).toMatchObject({ toolCalls: 1, ownerAnswers: 1, stopAll: 1, scheduled: { asked: 1, done: 1, failed: 0 }, orders: { newOrders: 1, delivered: 1, paidPkr: 1000 } });
		expect(s.ai).toMatchObject({ calls: 3, failed: 1, tokens: 3300, usd: 0.25, unpriced: 1 });
		expect(s.lines.join(" ")).toContain("cost $0.25 plus 1 call with an unknown price");
		expect(s.lines.join(" ")).toContain("Rs 1,000 paid");
		// Another day sees none of it.
		expect(daySummary(d, "2020-01-01").ai.calls).toBe(0);
	});
});

describe("power-cut recovery question (TASK-101)", () => {
	const cut = run({ id: "c1", status: "interrupted", steps: 3, error: "Rozi closed before the run ended." });
	const make = (o: { online?: boolean; note?: string | null; runner?: "api" | "subscription" }) => {
		const done: string[] = [];
		const src = resumeSource({
			interrupted: () => [{ ...cut, runner: o.runner ?? "api" }],
			costNote: () => o.note ?? null,
			online: () => o.online ?? true,
			resume: async (id) => void done.push(`resume ${id}`),
			cancel: (id, why) => void done.push(`cancel ${id} ${why}`),
		});
		return { src, done };
	};

	it("asks before a cut-off run goes on, and names the paid key", () => {
		const { src } = make({ note: 'Going on uses the paid key "OpenAI". It costs money.' });
		const [item] = src.list();
		expect(item).toMatchObject({ id: "resume:c1", kind: "approval", source: "resume", ref: "c1", title: 'Go on with the creator run "Write the menu"?' });
		expect(item!.summary).toContain("goes on after step 3");
		expect(item!.summary).toContain('paid key "OpenAI"');
		expect(make({ runner: "subscription" }).src.list()[0]!.summary).toContain("starts this task again from the start");
	});

	it("yes goes on, no ends the run, and with no internet the answer waits", async () => {
		const a = make({});
		await a.src.answer(a.src.list()[0]! as never, "yes", null);
		await a.src.answer(a.src.list()[0]! as never, "no", null);
		expect(a.done).toEqual(["resume c1", "cancel c1 The owner chose not to go on after the stop."]);
		const off = make({ online: false });
		await expect(Promise.resolve(off.src.answer(off.src.list()[0]! as never, "yes", null))).rejects.toThrow(/no internet/);
		expect(off.done).toEqual([]);
	});

	it("knows a lost connection from a provider error", () => {
		expect(isOffline(new Error("Cannot connect to API: fetch failed"))).toBe(true);
		expect(isOffline(Object.assign(new Error("Failed after 3 attempts."), { lastError: Object.assign(new Error("x"), { cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND api.openai.com" } }) }))).toBe(true);
		expect(isOffline(Object.assign(new Error("Bad request"), { statusCode: 400 }))).toBe(false);
		expect(isOffline(new Error("Invalid input"))).toBe(false);
		expect(isOffline(new Error("API Error: Connection error."))).toBe(true); // Claude Code's text
	});
});

describe("Stop all in the queue (TASK-100)", () => {
	it("takes every waiting and paused run out; none of them starts later", async () => {
		const started: string[] = [];
		const q = createRunQueue({
			host: { start: async (t) => (started.push(t.agent), "x"), resume: async () => undefined, wait: async () => run({}), get: () => null },
			probe: () => new LimitPause("At its limit.", new Date(Date.now() + 60_000).toISOString(), "Free", null),
			setTimer: () => ({ cancel: () => undefined }),
		});
		const a = q.add({ ...TASK, agent: "a" } as never);
		q.add({ ...TASK, agent: "b" } as never);
		await new Promise((r) => setTimeout(r, 10));
		expect(q.list().map((e) => e.state)).toEqual(["paused", "paused"]);
		expect(q.stopAll()).toBe(2);
		expect(q.list().every((e) => e.state === "done" && e.message === "Stopped by Stop all.")).toBe(true);
		expect(await q.wait(a)).toBeNull();
		await q.pump();
		expect(started).toEqual([]);
	});
});

describe("Agents and Budget (TASK-102)", () => {
	it("shows each planned agent, today's use per agent and outside agents, and never a fake $0", async () => {
		const { d, repos } = await setup();
		repos.aiUsage.create({ providerId: null, providerKind: "openai", providerName: "OpenAI", model: "m", slot: "main", purpose: "agent.verifier", ok: true, error: null, inputTokens: 500, outputTokens: 50, costUsd: null, billing: "api", runId: "v" });
		repos.aiUsage.create({ providerId: null, providerKind: "openai", providerName: "OpenAI", model: "m", slot: "main", purpose: "cv.make", ok: true, error: null, inputTokens: 100, outputTokens: 10, costUsd: 0.01, billing: "api", runId: null });
		repos.agentRuns.create({ id: "w", agent: "checker", slot: "main", runner: "api", status: "needs_approval", stopReason: "needs_approval", task: TASK, state: {}, text: null, error: null, retryAfter: null, workerPid: null, workdir: null, checkpointAt: null });
		const o = agentsOverview(d, { day: localDay(new Date()), budget: { dailyLimit: 1000, runLimit: 500, used: 660, reserved: 100, left: 240 }, keys: [], limits: [], live: [], queued: 0 });
		expect(o.agents.slice(0, 12).map((a) => a.name)).toContain("market-finder");
		expect(o.agents.find((a) => a.name === "support")).toMatchObject({ notBuilt: "Phase 9", tokensToday: 0 });
		expect(o.agents.find((a) => a.name === "builder")).toMatchObject({ notBuilt: null, tokensToday: 0 });
		expect(o.agents.find((a) => a.name === "verifier")).toMatchObject({ notBuilt: null, tokensToday: 550, usdToday: 0, unpricedToday: 1 });
		expect(o.agents.find((a) => a.name === "checker")).toMatchObject({ waiting: 1, runsToday: 1 });
		expect(o.other).toMatchObject({ calls: 1, tokens: 110, usdToday: 0.01 });
	});
});
