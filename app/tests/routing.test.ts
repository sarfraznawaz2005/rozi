import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderKind } from "../src/shared/ipc/ai";
import { createAgentHost, type RunTask } from "../src/main/agents/host";
import { SUBSCRIPTION_TRAINING_OFF_KEY } from "../src/main/ai/routing";
import { OllamaAdapter } from "../src/main/ai/providers/ollama";
import type { ProviderAdapter, ProviderConfig } from "../src/main/ai/providers/types";
import { createAiService } from "../src/main/ai/service";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { verifierTask } from "../src/main/work/work";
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
const closers: (() => void)[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
	for (const c of closers.splice(0)) c();
});

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const store = createAiStore({ repos, keystore: createKeystore(fakeSealer), getDb: () => d });
	const add = async (kind: ProviderKind, name: string, opts: { model?: string; testOk?: boolean } = {}) => {
		const p = await store.save({
			kind,
			name,
			apiKey: kind === "claude-subscription" || kind === "ollama" ? undefined : "test-key-000000000000",
			baseUrl: kind === "ollama" ? "http://localhost:11434/v1" : null,
			defaultModel: opts.model ?? null,
		});
		if (opts.testOk !== undefined) store.markTested(p.id, { success: opts.testOk, ...(opts.testOk ? {} : { error: "Not signed in." }) });
		return p;
	};
	return { d, repos, store, add };
}

const pick = (r: { provider: { name: string }; modelId: string; reason: string }) => [r.provider.name, r.modelId, r.reason];

/* ---------- routing ---------- */

describe("routine work goes to a cheap model, final judgment to a better one", () => {
	it("one provider: the routine slot takes its small model, main takes its strong one", async () => {
		const { store, add } = await setup();
		await add("anthropic", "Claude API", { model: "claude-sonnet-5-5" });
		expect(pick(store.resolveSlot("cheap"))).toEqual(["Claude API", "claude-haiku-5-5", "default"]);
		expect(pick(store.resolveSlot("main"))).toEqual(["Claude API", "claude-sonnet-5-5", "default"]);
	});

	it("uses the provider's live model list when Rozi has it", async () => {
		const { store, add } = await setup();
		const p = await add("openai", "OpenAI", { model: "gpt-5" });
		store.storeModels(p.id, ["gpt-5", "gpt-5-mini", "gpt-4o-mini", "gpt-realtime-mini"]);
		expect(store.resolveSlot("cheap").modelId).toBe("gpt-5-mini");
		expect(store.resolveSlot("main").modelId).toBe("gpt-5");
	});

	it("the Verifier (final judgment) runs on the main slot", () => {
		expect(verifierTask({ kind: "k", title: "t", payload: {} }, { name: "v", criteria: ["c"] }).slot).toBe("main");
	});
});

describe("subscription first where possible", () => {
	it("puts the Claude subscription before a paid key, also when a slot names the paid key", async () => {
		const { store, add } = await setup();
		const api = await add("anthropic", "Claude API", { model: "claude-opus-5-5" });
		store.setSlot("main", { providerId: api.id, modelId: "claude-opus-5-5" });
		await add("claude-subscription", "Subscription", { model: "claude-sonnet-5-5", testOk: true });
		expect(pick(store.resolveSlot("main"))).toEqual(["Subscription", "claude-sonnet-5-5", "subscription"]);
		expect(pick(store.resolveSlot("cheap"))).toEqual(["Subscription", "claude-haiku-5-5", "subscription"]);
	});

	it("goes back to the paid key when the subscription is off or its test failed", async () => {
		const { store, add } = await setup();
		const api = await add("anthropic", "Claude API", { model: "claude-opus-5-5" });
		store.setSlot("main", { providerId: api.id, modelId: "claude-opus-5-5" });
		const sub = await add("claude-subscription", "Subscription", { testOk: false });
		expect(pick(store.resolveSlot("main"))).toEqual(["Claude API", "claude-opus-5-5", "slot"]);
		store.markTested(sub.id, { success: true });
		store.setEnabled(sub.id, false);
		expect(pick(store.resolveSlot("main"))).toEqual(["Claude API", "claude-opus-5-5", "slot"]);
	});

	it("keeps a slot the owner set to local Ollama", async () => {
		const { store, add } = await setup();
		await add("claude-subscription", "Subscription", { testOk: true });
		const local = await add("ollama", "Ollama", { model: "qwen3:8b" });
		store.setSlot("cheap", { providerId: local.id, modelId: "qwen3:8b" });
		expect(pick(store.resolveSlot("cheap"))).toEqual(["Ollama", "qwen3:8b", "slot"]);
		expect(store.resolveSlot("main").provider.name).toBe("Subscription");
	});
});

describe("private data (customer email, app code)", () => {
	it("never goes to free tiers or to the subscription while training may be on", async () => {
		const { store, add } = await setup();
		const g = await add("google", "Gemini");
		await add("openrouter", "OpenRouter");
		await add("claude-subscription", "Subscription", { testOk: true });
		store.setSlot("main", { providerId: g.id, modelId: "gemini-2.5-pro" });
		expect(() => store.resolveSlot("main", "private")).toThrow(/private data/);
		// Normal work still runs.
		expect(store.resolveSlot("main").provider.name).toBe("Subscription");
	});

	it("uses a paid key first, then local Ollama, then the subscription after training is turned off", async () => {
		const { repos, store, add } = await setup();
		await add("google", "Gemini");
		const sub = await add("claude-subscription", "Subscription", { testOk: true });
		repos.settings.set(SUBSCRIPTION_TRAINING_OFF_KEY, true);
		expect(pick(store.resolveSlot("main", "private"))).toEqual(["Subscription", "claude-sonnet-5-5", "private"]);
		const local = await add("ollama", "Ollama", { model: "llama3.2" });
		expect(pick(store.resolveSlot("main", "private"))).toEqual(["Ollama", "llama3.2", "private"]);
		await add("openai", "OpenAI", { model: "gpt-5" });
		expect(pick(store.resolveSlot("main", "private"))).toEqual(["OpenAI", "gpt-5", "private"]);
		// A slot set to a provider that may see the data is kept.
		store.setSlot("main", { providerId: local.id, modelId: "qwen3:8b" });
		expect(pick(store.resolveSlot("main", "private"))).toEqual(["Ollama", "qwen3:8b", "slot"]);
		store.setSlot("main", { providerId: sub.id, modelId: "claude-opus-5-5" });
		expect(pick(store.resolveSlot("main", "private"))).toEqual(["Subscription", "claude-opus-5-5", "slot"]);
		repos.settings.set(SUBSCRIPTION_TRAINING_OFF_KEY, "yes");
		expect(store.resolveSlot("main", "private").provider.name).toBe("OpenAI");
	});

	it("the AI service sends a private call only to an allowed provider", async () => {
		const { store, add } = await setup();
		await add("google", "Gemini", { model: "gemini-2.5-flash" });
		await add("ollama", "Ollama", { model: "llama3.2" });
		const used: string[] = [];
		const model = new MockLanguageModelV4({
			doGenerate: async () => ({
				content: [{ type: "text", text: "ok" }],
				finishReason: { unified: "stop", raw: "stop" },
				usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
				warnings: [],
			}),
		});
		const buildAdapter = (c: ProviderConfig) => ({ config: c, createModel: () => (used.push(c.kind), model) }) as unknown as ProviderAdapter;
		const ai = createAiService({ store, prices: { price: async () => null } as never, buildAdapter });
		await ai.generateText({ system: "s", prompt: "Reply to this customer email." }, { slot: "main", data: "private", purpose: "support.draft" });
		await ai.generateText({ system: "s", prompt: "Tag this idea." }, { slot: "cheap", purpose: "ideas.tag" });
		expect(used).toEqual(["ollama", "google"]);
	});

	it("the agent host routes a run with private data the same way", async () => {
		const { d, store, add } = await setup();
		await add("google", "Gemini");
		const asked: [string, string][] = [];
		const host = createAgentHost({
			repos: createRepos(() => d),
			spawn: () => inProcessWorkerWith(),
			resolve: async (slot, data) => {
				asked.push([slot, data]);
				store.resolveSlot(slot, data);
				throw new Error("unreachable");
			},
			shellMode: () => "off",
			workRoot: tempDir(),
			stopGraceMs: 50,
		});
		const task: RunTask = { agent: "support", slot: "main", data: "private", system: "s", prompt: "p", toolNames: [], maxSteps: 1, runTokens: 10_000 };
		const run = await host.wait(await host.start(task));
		expect(asked).toEqual([["main", "private"]]);
		expect(run).toMatchObject({ status: "finished", stopReason: "error", error: expect.stringMatching(/private data/) });
	});
});

/* ---------- Ollama through ai-sdk-ollama ---------- */

describe("local Ollama", () => {
	it("talks to Ollama's native /api/chat, also when the saved address ends in /v1", async () => {
		const seen: { url: string; body: { model: string; messages: { role: string; content: string }[] } }[] = [];
		const server = createServer(async (req: IncomingMessage, res) => {
			let raw = "";
			for await (const c of req) raw += c;
			seen.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") });
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					model: "llama3.2",
					created_at: new Date().toISOString(),
					message: { role: "assistant", content: "Salaam from Ollama." },
					done: true,
					done_reason: "stop",
					prompt_eval_count: 12,
					eval_count: 4,
				}),
			);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		closers.push(() => server.close());
		const port = (server.address() as AddressInfo).port;
		const adapter = new OllamaAdapter({ id: "o", name: "Ollama", kind: "ollama", apiKey: "", baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: "llama3.2" });
		const r = await generateText({ model: adapter.createModel("llama3.2"), prompt: "Say hello." });
		expect(r.text).toBe("Salaam from Ollama.");
		expect(r.usage).toMatchObject({ inputTokens: 12, outputTokens: 4 });
		expect(seen[0]!.url).toBe("/api/chat");
		expect(seen[0]!.body.model).toBe("llama3.2");
		expect(seen[0]!.body.messages.at(-1)).toMatchObject({ role: "user", content: "Say hello." });
	});
});
