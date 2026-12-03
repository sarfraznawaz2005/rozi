import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderKind } from "../src/shared/ipc/ai";
import { createAgentHost, type RunTask } from "../src/main/agents/host";
import { createRunQueue, probeWith, type QueueEntry } from "../src/main/agents/queue";
import { createLimits, parseLimitMessage } from "../src/main/ai/limits";
import { LimitPause } from "../src/main/ai/routing";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

/* ---------- helpers ---------- */

const fakeSealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`sealed:${Buffer.from(plain).toString("base64")}`)),
	open: async (sealed) => Buffer.from(Buffer.from(sealed).toString("utf8").replace(/^sealed:/, ""), "base64").toString("utf8"),
};

const dbs: Db[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
	for (const s of stops.splice(0)) s();
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] });

/** Waits until `fn` is true (the queue works in the background). */
let dbg: (() => unknown) | undefined;
async function until(fn: () => boolean, what: string) {
	for (let i = 0; i < 200; i++) {
		if (fn()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for: ${what} ${JSON.stringify(dbg?.())}`);
}

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	let clock = Date.parse("2026-11-06T09:00:00Z");
	const now = () => clock;
	const limits = createLimits({ repos, now: () => new Date(clock) });
	const store = createAiStore({ repos, keystore: createKeystore(fakeSealer), getDb: () => d, limits });
	const add = async (kind: ProviderKind, name: string, model: string) => {
		const p = await store.save({ kind, name, apiKey: kind === "claude-subscription" || kind === "ollama" ? undefined : "test-key-000000000000", baseUrl: kind === "ollama" ? "http://localhost:11434/v1" : null, defaultModel: model });
		store.markTested(p.id, { success: true });
		return p;
	};

	/** Calls per provider name. The subscription answers "limit reached" while `subLimited` is true. */
	const calls: string[] = [];
	const state = { subLimited: true };
	const modelFor = (name: string) =>
		new MockLanguageModelV4({
			doGenerate: async () => {
				calls.push(name);
				if (name === "Subscription" && state.subLimited) throw new Error("Claude usage limit reached. Try again in 2 hours.");
				return say(`done by ${name}`);
			},
		});

	const host = createAgentHost({
		repos,
		spawn: () => inProcessWorkerWith(),
		resolve: async (slot, data, opts) => {
			const r = store.resolveSlot(slot, data, opts);
			// The ApiRunner stands in for the SubscriptionRunner here; the provider id and name stay real.
			return { runner: "api", target: { kind: r.kind === "claude-subscription" ? "anthropic" : r.kind, modelId: r.modelId, providerId: r.provider.id, providerName: r.provider.name }, model: modelFor(r.provider.name) };
		},
		shellMode: () => "off",
		workRoot: tempDir(),
		stopGraceMs: 50,
		limits,
	});
	const asked: QueueEntry[] = [];
	const timers: { fn: () => void; at: number }[] = [];
	const queue = createRunQueue({
		host,
		probe: probeWith((task, paidFallback) => store.resolveSlot(task.slot, task.data ?? "normal", { paidFallback })),
		now,
		onAsk: (e) => asked.push(e),
		setTimer: (fn, ms) => {
			const t = { fn, at: clock + ms };
			timers.push(t);
			return { cancel: () => void (timers.includes(t) && timers.splice(timers.indexOf(t), 1)) };
		},
	});
	stops.push(() => queue.stop());
	/** Moves the clock and fires timers that are due. */
	const advance = (ms: number) => {
		clock += ms;
		const due = timers.filter((x) => x.at <= clock);
		for (const t of due) timers.splice(timers.indexOf(t), 1);
		for (const t of due) t.fn();
	};
	const task = (agent = "writer"): RunTask => ({ agent, slot: "main", system: "s", prompt: "Write one line.", toolNames: [], maxSteps: 2, runTokens: 20_000 });
	const entry = (id: string) => queue.list().find((e) => e.id === id)!;
	dbg = () => ({ q: queue.list(), runs: queue.list().map((e) => e.runId && host.get(e.runId)).map((r) => r && { s: r.status, sr: r.stopReason, e: r.error }), calls });
	return { repos, store, limits, host, queue, add, calls, state, asked, advance, task, entry, now };
}

/* ---------- limit messages ---------- */

describe("limit messages", () => {
	const now = new Date(2026, 10, 6, 10, 0, 0); // Fri 6 Nov 2026, 10:00 local

	it("reads session and weekly limits and their reset times", () => {
		const at = (h: number, m = 0, dayAdd = 0) => new Date(2026, 10, 6 + dayAdd, h, m, 0).getTime();
		expect(parseLimitMessage("You've hit your session limit · resets 3pm", now)).toMatchObject({ kind: "session" });
		expect(parseLimitMessage("You've hit your session limit · resets 3pm", now).resetsAt?.getTime()).toBe(at(15));
		expect(parseLimitMessage("5-hour limit reached ∙ resets 1am", now).resetsAt?.getTime()).toBe(at(1, 0, 1));
		expect(parseLimitMessage("5-hour limit reached ∙ resets 3:30 pm", now).resetsAt?.getTime()).toBe(at(15, 30));
		const weekly = parseLimitMessage("Weekly limit reached · resets Mon 9am", now);
		expect(weekly.kind).toBe("weekly");
		expect(weekly.resetsAt?.getTime()).toBe(at(9, 0, 3));
		expect(parseLimitMessage("Claude plan limit reached (seven_day).", now).kind).toBe("weekly");
		const unix = Math.floor(now.getTime() / 1000) + 3600;
		expect(parseLimitMessage(`Claude AI usage limit reached|${unix}`, now)).toEqual({ kind: "session", resetsAt: new Date(unix * 1000) });
		expect(parseLimitMessage("429 Too Many Requests. Please try again in 20s.", now)).toEqual({ kind: "rate", resetsAt: new Date(now.getTime() + 20_000) });
		expect(parseLimitMessage("Rate limit reached", now)).toEqual({ kind: "rate", resetsAt: null });
	});

	it("a limit ends by itself at its time, and a time from the provider wins", async () => {
		const { limits, store, add, advance } = await setup();
		const sub = await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		const l = limits.record(sub, "Claude usage limit reached. Try again in 2 hours.");
		expect(l).toMatchObject({ kind: "session", until: "2026-11-06T11:00:00.000Z" });
		expect(limits.record(sub, "rate limited", "2026-11-06T09:05:00.000Z").until).toBe("2026-11-06T09:05:00.000Z");
		expect(limits.list()).toHaveLength(1);
		expect(store.limits.active(sub.id)).not.toBeNull();
		advance(5 * 60_000);
		expect(limits.active(sub.id)).toBeNull();
		expect(limits.record(sub, "Rate limit reached").until).toBe("2026-11-06T09:06:00.000Z"); // default wait: 1 minute
	});
});

/* ---------- routing with limits ---------- */

describe("routing skips a provider at its limit", () => {
	it("the subscription at its limit: a paid key needs consent, Ollama does not", async () => {
		const { store, limits, add } = await setup();
		const sub = await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		await add("anthropic", "Claude API", "claude-sonnet-5-5");
		limits.record(sub, "Claude usage limit reached. Try again in 2 hours.");
		let err: unknown;
		try {
			store.resolveSlot("main");
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(LimitPause);
		expect(err).toMatchObject({ until: "2026-11-06T11:00:00.000Z", providerName: "Subscription", paidInstead: { providerName: "Claude API" } });
		expect(store.resolveSlot("main", "normal", { paidFallback: true }).provider.name).toBe("Claude API");
		await add("ollama", "Ollama", "llama3.2");
		expect(store.resolveSlot("cheap").provider.name).toBe("Ollama");
	});

	it("only the subscription: it waits, with no paid offer", async () => {
		const { store, limits, add } = await setup();
		const sub = await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		limits.record(sub, "Weekly limit reached · resets Mon 9am");
		expect(() => store.resolveSlot("main")).toThrow(LimitPause);
		try {
			store.resolveSlot("main");
		} catch (e) {
			expect((e as LimitPause).paidInstead).toBeNull();
			expect((e as Error).message).toMatch(/Work can go on at/);
		}
	});
});

/* ---------- the queue ---------- */

describe("the run queue", () => {
	it("pauses on a simulated limit and asks before a paid key; yes runs this one run on the paid key", async () => {
		const { queue, add, calls, asked, entry, host, task, limits } = await setup();
		await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		await add("anthropic", "Claude API", "claude-sonnet-5-5");

		const id = queue.add(task());
		await until(() => entry(id).state === "needs_consent", "the ask");
		// The subscription said "limit reached"; the paid key was not used without consent.
		expect(calls).toEqual(["Subscription"]);
		expect(limits.list()[0]).toMatchObject({ providerName: "Subscription", kind: "session", until: "2026-11-06T11:00:00.000Z" });
		expect(entry(id)).toMatchObject({ paidProvider: "Claude API", until: "2026-11-06T11:00:00.000Z", consent: null });
		expect(entry(id).message).toMatch(/costs money/);
		expect(asked).toHaveLength(1);
		const runId = entry(id).runId!;
		expect(host.get(runId)).toMatchObject({ status: "finished", stopReason: "rate_limited" });

		// A second run asks on its own: one answer is for one run.
		const id2 = queue.add(task("seller"));
		await until(() => entry(id2).state === "needs_consent", "the second ask");
		expect(asked).toHaveLength(2);

		queue.consent(id, true);
		const run = await queue.wait(id);
		expect(run).toMatchObject({ id: runId, status: "finished", stopReason: "done", text: "done by Claude API", starts: 2 });
		expect((run!.task as RunTask).paidFallback).toBe(true);
		expect(calls).toEqual(["Subscription", "Claude API"]);
		// The other run still waits for its own answer.
		expect(entry(id2).state).toBe("needs_consent");
	});

	it("no: the run waits, and goes on by itself on the subscription when the limit ends", async () => {
		const { queue, add, calls, entry, task, state, advance } = await setup();
		await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		await add("anthropic", "Claude API", "claude-sonnet-5-5");
		const id = queue.add(task());
		await until(() => entry(id).state === "needs_consent", "the ask");
		queue.consent(id, false);
		await until(() => entry(id).state === "paused", "paused");
		expect(entry(id).until).toBe("2026-11-06T11:00:00.000Z");

		advance(60 * 60_000); // 1 hour: still at the limit
		await new Promise((r) => setTimeout(r, 30));
		expect(entry(id).state).toBe("paused");

		state.subLimited = false;
		advance(61 * 60_000); // the limit has ended: the timer wakes the queue
		const run = await queue.wait(id);
		expect(run).toMatchObject({ stopReason: "done", text: "done by Subscription", starts: 2 });
		expect(calls).not.toContain("Claude API");
	});

	it("with only the subscription it waits without asking", async () => {
		const { queue, add, asked, entry, task } = await setup();
		await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		const id = queue.add(task());
		await until(() => entry(id).state === "paused", "paused");
		expect(asked).toHaveLength(0);
		expect(entry(id).message).toMatch(/Work can go on at/);
	});

	it("a run that waits for an answer goes on for free when the limit ends first", async () => {
		const { queue, add, calls, entry, task, state, advance } = await setup();
		await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		await add("anthropic", "Claude API", "claude-sonnet-5-5");
		const id = queue.add(task());
		await until(() => entry(id).state === "needs_consent", "the ask");
		state.subLimited = false;
		advance(2 * 60 * 60_000 + 1_000);
		const run = await queue.wait(id);
		expect(run).toMatchObject({ stopReason: "done", text: "done by Subscription" });
		expect(calls).not.toContain("Claude API");
	});

	it("runs one at a time", async () => {
		const { queue, add, entry, task, state } = await setup();
		state.subLimited = false;
		await add("claude-subscription", "Subscription", "claude-sonnet-5-5");
		const a = queue.add(task("a"));
		const b = queue.add(task("b"));
		expect(entry(a).state).toBe("running");
		expect(entry(b).state).toBe("waiting");
		await queue.wait(b);
		expect(entry(a).state).toBe("done");
	});
});
