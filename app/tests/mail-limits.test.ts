import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderKind } from "../src/shared/ipc/ai";
import { SUBSCRIPTION_TRAINING_OFF_KEY } from "../src/main/ai/routing";
import type { ProviderAdapter, ProviderConfig } from "../src/main/ai/providers/types";
import { createAiService } from "../src/main/ai/service";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { mailGenerate } from "../src/main/mail/ai";
import { addressHash, createMailLimits, isAutoReply, MAIL_LIMITS } from "../src/main/mail/limits";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { tempDir } from "./helpers";

const fakeSealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`sealed:${Buffer.from(plain).toString("base64")}`)),
	open: async (sealed) => Buffer.from(Buffer.from(sealed).toString("utf8").replace(/^sealed:/, ""), "base64").toString("utf8"),
};
const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});
async function newDb() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	return d;
}

describe("mail AI calls use only providers allowed for private data (TASK-158)", () => {
	async function service() {
		const d = await newDb();
		const repos = createRepos(() => d);
		const store = createAiStore({ repos, keystore: createKeystore(fakeSealer), getDb: () => d });
		const add = (kind: ProviderKind, name: string, model: string) =>
			store.save({ kind, name, apiKey: kind === "claude-subscription" || kind === "ollama" ? undefined : "test-key-000000000000", baseUrl: kind === "ollama" || kind === "custom" ? "http://localhost:11434/v1" : null, defaultModel: model });
		const seen: { kind: string; prompt: string }[] = [];
		const buildAdapter = (c: ProviderConfig) =>
			({
				config: c,
				createModel: () =>
					new MockLanguageModelV4({
						doGenerate: async (o) => {
							seen.push({ kind: c.kind, prompt: JSON.stringify(o.prompt) });
							return { content: [{ type: "text", text: "Thanks for your message." }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
						},
					}),
			}) as unknown as ProviderAdapter;
		const ai = createAiService({ store, prices: { price: async () => null } as never, buildAdapter });
		const draft = () => mailGenerate(ai, { system: "s", prompt: "Customer wrote: call me on 0300-1234567 about my order.", check: (r) => ({ ok: true, value: r.text }), repair: () => "again" }, { purpose: "mail.support-draft" });
		return { repos, store, add, seen, draft };
	}

	it("refuses free Gemini, OpenRouter, a custom server and the subscription with training on, before any call", async () => {
		const { store, add, seen, draft } = await service();
		const g = await add("google", "Gemini", "gemini-2.5-flash");
		await add("openrouter", "OpenRouter", "free-model");
		await add("custom", "Custom", "x");
		const sub = await add("claude-subscription", "Subscription", "claude-haiku-4-5-20251001");
		store.markTested(sub.id, { success: true });
		store.setSlot("main", { providerId: g.id, modelId: "gemini-2.5-flash" });
		await expect(draft()).rejects.toThrow(/private data/);
		expect(seen).toEqual([]);
	});

	it("uses the subscription only after training is off, then a local or paid provider; customer numbers are removed", async () => {
		const { repos, store, add, seen, draft } = await service();
		await add("google", "Gemini", "gemini-2.5-flash");
		const sub = await add("claude-subscription", "Subscription", "claude-haiku-4-5-20251001");
		store.markTested(sub.id, { success: true });
		repos.settings.set(SUBSCRIPTION_TRAINING_OFF_KEY, true);
		await draft();
		await add("ollama", "Ollama", "llama3.2");
		await draft();
		await add("anthropic", "Claude API", "claude-haiku-4-5-20251001");
		await draft();
		expect(seen.map((x) => x.kind)).toEqual(["claude-subscription", "ollama", "anthropic"]);
		for (const x of seen) {
			expect(x.prompt).not.toContain("0300-1234567");
			expect(x.prompt).toContain("[PHONE]");
		}
	});

	it("no file in src/main/mail calls AI except through mailGenerate", () => {
		const dir = join(import.meta.dirname, "..", "src/main/mail");
		for (const f of readdirSync(dir)) {
			const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
			if (f === "ai.ts") continue;
			expect(src, f).not.toMatch(/from "\.\.\/ai"|from "\.\.\/ai\/index"|\bai\(\)|generate(Text|Checked|Structured)\s*[(<]|directAgentCall|agents\//);
		}
	});
});

describe("mail send limits (TASK-158)", () => {
	it("counts per hour, per day, per address, with a cooldown; refusals are recorded; a restart keeps the counts", async () => {
		const d = await newDb();
		let t = new Date("2026-12-03T08:00:00Z");
		const logs: string[] = [];
		const mk = () => createMailLimits({ getDb: () => d, now: () => t, log: (o, s) => logs.push(`${o}: ${s}`) });
		let L = mk();
		const tick = (min: number) => (t = new Date(t.getTime() + min * 60_000));
		expect(L.decide("Buyer@Example.com")).toEqual({ ok: true });
		tick(1);
		const again = L.decide("buyer@example.com ");
		expect(again).toMatchObject({ ok: false, reason: expect.stringMatching(/less than 15 minutes ago/) });
		tick(MAIL_LIMITS.cooldownMinutes);
		expect(L.decide("buyer@example.com").ok).toBe(true);
		// The hour limit, across a "restart" (a new limiter on the same database).
		for (let i = 0; i < MAIL_LIMITS.perHour - 2; i++) expect(L.decide(`b${i}@example.com`).ok).toBe(true);
		L = mk();
		expect(L.decide("other@example.com")).toMatchObject({ ok: false, reason: expect.stringMatching(/in the last hour\. The limit is 10/) });
		// Per address per day.
		tick(61);
		for (let i = 0; i < 3; i++) {
			expect(L.decide("buyer@example.com").ok, `send ${i}`).toBe(true);
			tick(16);
		}
		expect(L.decide("buyer@example.com")).toMatchObject({ ok: false, reason: expect.stringMatching(/to this address in the last 24 hours\. The limit is 5/) });
		// The day limit.
		tick(61);
		let sent = 0;
		for (let i = 0; i < 40; i++) {
			if (!L.decide(`c${i}@example.com`).ok) break;
			sent++;
			if (sent % 9 === 0) tick(61);
		}
		// 10 + 3 earlier, so 27 more fill the day.
		expect(sent).toBe(MAIL_LIMITS.perDay - 13);
		expect(L.decide("new@example.com")).toMatchObject({ ok: false, reason: expect.stringMatching(/last 24 hours\. The limit is 40\./) });
		// The log: every decision, refused ones too; the address is stored only as a hash.
		const rows = d.prepare("SELECT to_hash, outcome FROM mail_sends ORDER BY decided_at, rowid").all() as { to_hash: string; outcome: string }[];
		expect(rows.some((r) => r.outcome === "refused")).toBe(true);
		expect(rows[0]!.to_hash).toBe(addressHash("buyer@example.com"));
		expect(JSON.stringify(d.prepare("SELECT * FROM mail_sends").all())).not.toContain("@");
		expect(logs.some((x) => /^failed: Mail send refused/.test(x))).toBe(true);
		expect(() => d.prepare("UPDATE mail_sends SET outcome = 'allowed'").run()).toThrow(/does not change/);
	});

	it("no replies to auto-replies, lists or no-reply senders", () => {
		expect(isAutoReply({ "Auto-Submitted": "auto-replied" }, "a@x.com")).toBe(true);
		expect(isAutoReply({ "auto-submitted": "no" }, "a@x.com")).toBe(false);
		expect(isAutoReply({ Precedence: "bulk" }, "a@x.com")).toBe(true);
		expect(isAutoReply({ "List-Unsubscribe": "<mailto:u@x.com>" }, "a@x.com")).toBe(true);
		expect(isAutoReply({ "X-Autoreply": "yes" }, "a@x.com")).toBe(true);
		expect(isAutoReply({}, "no-reply@shop.com")).toBe(true);
		expect(isAutoReply({}, "noreply+abc@shop.com")).toBe(true);
		expect(isAutoReply({}, "MAILER-DAEMON@x.com")).toBe(true);
		expect(isAutoReply({ Subject: "Out of office" }, "ali@shop.com")).toBe(false);
	});
});
