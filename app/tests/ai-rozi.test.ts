import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_KINDS, PROVIDER_META } from "../src/shared/ipc/ai";
import { createAiStore } from "../src/main/ai/store";
import { createProviderAdapter } from "../src/main/ai/providers";
import { STATIC_MODELS } from "../src/main/ai/providers/models";
import { dayRange } from "../src/main/dashboard/dashboard";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore } from "../src/main/security/keystore";
import { tempDir } from "./helpers";

function files(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory() ? files(p) : [p];
	});
}
const SRC = files(join(import.meta.dirname, "..", "src")).filter((f) => /\.(ts|tsx)$/.test(f));

describe("removed from the copied provider code (PLAN section 10)", () => {
	it("has no readToken, no credential file reads, and no OpenCode free-tier shim", () => {
		for (const f of SRC) {
			const text = readFileSync(f, "utf8");
			expect(text, f).not.toMatch(/readToken|\.credentials\.json|claudeAiOauth|oauth-2025/);
			expect(text, f).not.toMatch(/opencode/i);
		}
		expect(SRC.some((f) => /opencode/i.test(f))).toBe(false);
		expect(PROVIDER_KINDS).not.toContain("opencode");
	});

	it("the Claude subscription model list is static and makes no network call", async () => {
		const spy = vi.spyOn(globalThis, "fetch");
		const a = createProviderAdapter({ id: "x", name: "Claude", kind: "claude-subscription", apiKey: "", baseUrl: null, defaultModel: null });
		expect(await a.listModels()).toEqual(STATIC_MODELS["claude-subscription"]);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("ai_usage has no draft_id column", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		await runMigrations(d, MIGRATIONS);
		const cols = (d.prepare("PRAGMA table_info(ai_usage)").all() as { name: string }[]).map((c) => c.name);
		d.close();
		expect(cols).toContain("purpose");
		expect(cols).not.toContain("draft_id");
	});

	it("every provider kind has a label, and every kind can build an adapter", () => {
		for (const kind of PROVIDER_KINDS) {
			expect(PROVIDER_META[kind].label.length).toBeGreaterThan(0);
			const a = createProviderAdapter({ id: "x", name: kind, kind, apiKey: "k", baseUrl: "http://localhost:1/v1", defaultModel: null });
			expect(a.config.kind).toBe(kind);
		}
	});
});

const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

describe("usage for the Dashboard", () => {
	it("sums tokens and known API cost for one local day only", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		dbs.push(d);
		await runMigrations(d, MIGRATIONS);
		const repos = createRepos(() => d);
		const sealer = { available: async () => true, seal: async (p: string) => new Uint8Array(Buffer.from(p)), open: async (s: Uint8Array) => Buffer.from(s).toString() };
		const store = createAiStore({ repos, keystore: createKeystore(sealer), getDb: () => d });
		const base = { providerId: null, providerKind: "anthropic", providerName: "A", model: "m", slot: "main", purpose: "t", ok: true, error: null, cacheReadTokens: 0, cacheWriteTokens: 0 };
		const { from, to } = dayRange("2026-11-05");
		const at = (iso: string) => d.prepare("UPDATE ai_usage SET created_at = ? WHERE id = (SELECT id FROM ai_usage ORDER BY rowid DESC LIMIT 1)").run(iso);
		store.recordUsage({ ...base, inputTokens: 1000, outputTokens: 200, costUsd: 0.01, billing: "api" });
		at(from);
		store.recordUsage({ ...base, inputTokens: 500, outputTokens: 0, costUsd: 0.5, billing: "subscription" });
		at(new Date(Date.parse(to) - 1000).toISOString());
		store.recordUsage({ ...base, inputTokens: 9999, outputTokens: 9999, costUsd: 9, billing: "api" });
		at(to); // the next day
		const u = store.usageBetween(from, to);
		expect(u.tokens).toBe(1700);
		expect(u.usd).toBeCloseTo(0.01);
	});
});

describe("slot suggestions", () => {
	it("a provider with no default model takes the first live model", async () => {
		const { suggestModels } = await import("../src/main/ai/providers/defaults");
		expect(suggestModels("custom", ["fake-large", "fake-small"], null)).toEqual({ main: "fake-large", vision: "fake-large", cheap: "fake-large" });
		expect(suggestModels("ollama", ["qwen3:8b"], null).main, "only pulled models can run").toBe("qwen3:8b");
		expect(suggestModels("ollama", ["llama3.2", "qwen3:8b"], null).main).toBe("llama3.2");
		expect(suggestModels("openai", ["babbage-002", "gpt-4o"], null).main, "API providers keep the static default").toBe("gpt-4o");
	});
});
