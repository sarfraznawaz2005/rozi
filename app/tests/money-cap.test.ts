import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ProviderKind } from "../src/shared/ipc/ai";
import { createAgentHost, type RunTask } from "../src/main/agents/host";
import { defineTool } from "../src/main/agents/tools/registry";
import { createMoneyCap, DEFAULT_MONEY_CAP_USD, maxCallUsd, MONEY_CAP_KEY, MoneyCapError } from "../src/main/ai/money-cap";
import type { ProviderAdapter, ProviderConfig } from "../src/main/ai/providers/types";
import { createAiService } from "../src/main/ai/service";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

/* ---------- helpers ---------- */

/** Reversible fake: never use outside tests. */
const fakeSealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`sealed:${Buffer.from(plain).toString("base64")}`)),
	open: async (sealed) => Buffer.from(Buffer.from(sealed).toString("utf8").replace(/^sealed:/, ""), "base64").toString("utf8"),
};

const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const store = createAiStore({ repos, keystore: createKeystore(fakeSealer), getDb: () => d });
	const add = (kind: ProviderKind, name: string, model = "m-1") =>
		store.save({ kind, name, apiKey: kind === "claude-subscription" || kind === "ollama" ? undefined : "test-key-000000000000", baseUrl: kind === "ollama" ? "http://localhost:11434/v1" : null, defaultModel: model });
	/** One paid call in the usage log, `usd` dollars, at `at` (default now). */
	const spend = (p: { id: string; name: string; kind: string }, usd: number, at?: Date, billing: "api" | "free" | "subscription" | "unknown" = "api") => {
		const row = store.recordUsage({ providerId: p.id, providerKind: p.kind, providerName: p.name, model: "m-1", slot: "main", purpose: "test", ok: true, error: null, costUsd: billing === "unknown" ? null : usd, billing });
		if (at) d.prepare("UPDATE ai_usage SET created_at = ? WHERE id = ?").run(at.toISOString(), row.id);
	};
	return { d, repos, store, add, spend };
}

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const callNote = (i: number) => ({
	content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: "save_note", input: JSON.stringify({ text: `n${i}` }) }],
	finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
	usage,
	warnings: [],
});
const noteTool = () => defineTool({ name: "save_note", description: "Save a note.", input: z.object({ text: z.string() }), approval: "none", handler: async ({ text }) => ({ saved: text }) });

/** A model that calls the note tool forever. Counts the calls that reached it. */
function loopModel() {
	let calls = 0;
	const model = new MockLanguageModelV4({ doGenerate: async () => callNote(calls++) });
	return { model, calls: () => calls };
}

const task: RunTask = { agent: "market-finder", slot: "main", system: "Test agent.", prompt: "Save notes.", toolNames: ["save_note"], maxSteps: 50, runTokens: 1_000_000, maxOutputTokens: 10 };

/** $1,000 per 1M tokens: one step (100 in, 10 out) costs $0.11. */
const PRICE = { input: 1_000, output: 1_000 };

/* ---------- tests ---------- */

describe("money cap (TASK-070)", () => {
	it("each paid key has a daily cap, $1 by default; the owner can change it", async () => {
		const { store, add } = await setup();
		const p = await add("openai", "OpenAI");
		expect(DEFAULT_MONEY_CAP_USD).toBe(1);
		expect(store.moneyCap.capOf(p.id)).toBe(1);
		store.moneyCap.setCap(p.id, 2.505);
		expect(store.moneyCap.capOf(p.id)).toBe(2.51);
		expect(() => store.moneyCap.setCap(p.id, 0)).toThrow(/between/);
		expect(() => store.moneyCap.setCap(p.id, 5_000)).toThrow(/between/);
		expect(() => store.moneyCap.setCap(p.id, Number.NaN)).toThrow(/between/);
		// The provider view shows the cap and today's spend for paid keys only.
		const sub = await add("claude-subscription", "Claude");
		const views = store.list();
		expect(views.find((v) => v.id === p.id)?.moneyCap).toEqual({ capUsd: 2.51, spentUsd: 0, reached: false });
		expect(views.find((v) => v.id === sub.id)?.moneyCap).toBeNull();
		// Deleting a key deletes its cap.
		store.remove(p.id);
		expect(store.moneyCap.capOf(p.id)).toBe(1);
	});

	it("counts only this key's known API cost for today", async () => {
		const { store, add, spend } = await setup();
		const a = await add("openai", "OpenAI");
		const b = await add("groq", "Groq");
		spend(a, 0.4);
		spend(a, 0.3);
		spend(b, 5);
		spend(a, 9, new Date(Date.now() - 2 * 86_400_000)); // two days ago
		spend(a, 9, undefined, "subscription");
		spend(a, 0, undefined, "unknown");
		expect(store.moneyCap.status(a.id)).toMatchObject({ capUsd: 1, reached: false });
		expect(store.moneyCap.status(a.id).spentUsd).toBeCloseTo(0.7, 6);
		spend(a, 0.3);
		expect(store.moneyCap.status(a.id).reached).toBe(true);
	});

	it("check(): refuses at the cap, and refuses a call that could go past it", () => {
		let spent = 0.9;
		const settings = new Map<string, unknown>();
		const cap = createMoneyCap({ settings: { get: <T>(k: string) => settings.get(k) as T, set: (k, v) => settings.set(k, v) }, spentToday: () => spent });
		const p = { id: "p1", name: "OpenAI", kind: "openai" as const };
		expect(() => cap.check(p, 0.05)).not.toThrow();
		expect(() => cap.check(p, 0.2)).toThrow(MoneyCapError);
		spent = 1;
		expect(() => cap.check(p)).toThrow(/reached its daily money cap \(\$1\.00 of \$1\.00/);
		// Free and subscription kinds have no cap.
		expect(() => cap.check({ ...p, kind: "ollama" })).not.toThrow();
		expect(() => cap.check({ ...p, kind: "claude-subscription" })).not.toThrow();
		expect(settings.has(MONEY_CAP_KEY)).toBe(false);
		// The most a call can cost: its prompt (about 4 characters a token) and its output limit.
		expect(maxCallUsd({ input: 1_000, output: 2_000 }, "x".repeat(398), 100)).toBeCloseTo((100 * 1_000 + 100 * 2_000) / 1e6, 9);
	});

	it("the router skips a paid key at its cap, and stops paid work when no other provider is left", async () => {
		const { store, add, spend } = await setup();
		const a = await add("openai", "OpenAI", "gpt-test");
		const b = await add("groq", "Groq", "llama-test");
		store.setSlot("main", { providerId: a.id, modelId: "gpt-test" });
		expect(store.resolveSlot("main").provider.name).toBe("OpenAI");
		spend(a, 1);
		expect(store.resolveSlot("main").provider.name).toBe("Groq");
		spend(b, 1);
		expect(() => store.resolveSlot("main")).toThrow(MoneyCapError);
		expect(() => store.resolveSlot("main")).toThrow(/money cap/);
		// Ollama costs nothing: it still works.
		await add("ollama", "Local", "llama3.2");
		expect(store.resolveSlot("main").provider.name).toBe("Local");
		// A higher cap lets the key work again today.
		store.moneyCap.setCap(a.id, 3);
		expect(store.resolveSlot("main").provider.name).toBe("OpenAI");
	});

	it("one-off AI calls are refused at the cap", async () => {
		const { store, add, spend } = await setup();
		const a = await add("openai", "OpenAI", "gpt-test");
		let built = 0;
		const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }) });
		const buildAdapter = (c: ProviderConfig) => ({ config: c, createModel: () => (built++, model) }) as unknown as ProviderAdapter;
		const ai = createAiService({ store, prices: { price: async () => ({ input: 1, output: 1 }) } as never, buildAdapter });
		expect(await ai.generateText({ system: "s", prompt: "Hi" }, { slot: "main", purpose: "test" })).toBe("ok");
		spend(a, 1);
		await expect(ai.generateText({ system: "s", prompt: "Hi" }, { slot: "main", purpose: "test" })).rejects.toThrow(/money cap/);
		expect(built).toBe(1);
	});

	it("a run stops at the cap: no model call goes past it, and the owner is told", async () => {
		const { d, store, add } = await setup();
		const p = await add("openai", "OpenAI", "gpt-test");
		const { model, calls } = loopModel();
		const told: string[] = [];
		const host = createAgentHost({
			repos: createRepos(() => d),
			spawn: () => inProcessWorkerWith(() => [noteTool()]),
			resolve: async (slot, data, opts) => {
				const r = store.resolveSlot(slot, data, opts);
				return { runner: "api", target: { kind: r.kind, modelId: r.modelId, providerId: r.provider.id, providerName: r.provider.name }, model };
			},
			price: async () => PRICE,
			// Like agents/index.ts: each step's cost goes into the usage log.
			record: (row) => {
				const r = row as { runId: string; target: { kind: string; providerId: string; providerName: string; modelId: string }; usage: { inputTokens: number; outputTokens: number }; costUsd: number | null; billing: "api"; ok: boolean; error: string | null };
				store.recordUsage({ providerId: r.target.providerId, providerKind: r.target.kind, providerName: r.target.providerName, model: r.target.modelId, slot: "main", purpose: "agent.test", ok: r.ok, error: r.error, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, costUsd: r.costUsd, billing: r.billing, runId: r.runId });
			},
			moneyCap: store.moneyCap,
			onMoneyCap: (_run, message) => told.push(message),
			shellMode: () => "off",
			workRoot: tempDir(),
			stopGraceMs: 50,
		});

		const id = await host.start(task);
		const run = await host.wait(id);
		expect(run).toMatchObject({ status: "finished", stopReason: "money_cap" });
		expect(run.error).toMatch(/OpenAI reached its daily money cap/);
		expect(told).toEqual([run.error]);
		// It did real work first, then stopped. Every call that reached the model was paid for within the cap.
		const s = store.moneyCap.status(p.id);
		expect(run.steps).toBeGreaterThanOrEqual(2);
		expect(calls()).toBe(run.steps);
		expect(s.spentUsd).toBeCloseTo(run.steps * 0.11, 6);
		expect(s.spentUsd).toBeLessThanOrEqual(1);
		// A new run on the same day has a short prompt, so it may fit a few small steps. It still stops within the cap.
		const second = await host.wait(await host.start(task));
		expect(second.stopReason).toBe("money_cap");
		expect(store.moneyCap.status(p.id).spentUsd).toBeLessThanOrEqual(1);
		expect(calls()).toBe(run.steps + second.steps);

		// At the cap the router has nothing left: the run stops before a worker starts.
		const { spend } = { spend: (usd: number) => store.recordUsage({ providerId: p.id, providerKind: "openai", providerName: "OpenAI", model: "gpt-test", slot: "main", purpose: "test", ok: true, error: null, costUsd: usd, billing: "api" }) };
		spend(1 - store.moneyCap.status(p.id).spentUsd);
		const third = await host.wait(await host.start(task));
		expect(third).toMatchObject({ stopReason: "money_cap", steps: 0, workerPid: null });
		expect(third.error).toMatch(/money cap/);

		// The owner raises the cap: the stopped run can go on from its checkpoint. It keeps its finished steps
		// (Epic 4C: the messages of finished steps are kept when a call fails), so its prompt is long and each
		// call can cost more: the cap is raised enough for more steps.
		store.moneyCap.setCap(p.id, 3);
		await host.resume(id);
		const resumed = await host.wait(id);
		expect(resumed.stopReason).toBe("money_cap");
		expect(resumed.steps).toBeGreaterThan(run.steps);
		expect(store.moneyCap.status(p.id).spentUsd).toBeLessThanOrEqual(3);
	});

	it("subscription work is not stopped by a paid key's cap", async () => {
		const { store, add, spend } = await setup();
		const a = await add("openai", "OpenAI", "gpt-test");
		await add("claude-subscription", "Claude", "claude-haiku-4-5-20251001");
		spend(a, 5);
		expect(store.resolveSlot("main")).toMatchObject({ kind: "claude-subscription", reason: "subscription" });
	});
});
