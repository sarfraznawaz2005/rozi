import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MockImageModelV4, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createImageService, IMAGE_TOKENS } from "../src/main/ai/image";
import { createAgentHost, type HostDeps, type RunTask } from "../src/main/agents/host";
import { checkImagePrompt, IMAGE_TOOL, imageTool } from "../src/main/agents/tools/image";
import { createToolRegistry, defineTool, markImageTool } from "../src/main/agents/tools/registry";
import type { ToWorker } from "../src/main/agents/worker/protocol";
import { builtInTools } from "../src/main/agents/worker/worker";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { countryGate } from "../src/shared/ways/catalog";
import { quickGate } from "../src/shared/ways/quick-gate";
import { SEED_WAYS } from "../src/shared/ways/seed";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});
async function repos() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return createRepos(() => d);
}

const PNG = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const callImage = (id: string, prompt: string) => ({
	content: [{ type: "tool-call" as const, toolCallId: id, toolName: IMAGE_TOOL, input: JSON.stringify({ prompt, size: "1024x1024", path: "logo-1.png" }) }],
	finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
	usage,
	warnings: [],
});
const answer = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] });
const task: RunTask = { agent: "creator", slot: "main", system: "Test.", prompt: "Make a logo.", toolNames: [IMAGE_TOOL, "write_document"], maxSteps: 4, runTokens: 100_000 };

async function host(on: () => boolean, image?: HostDeps["image"]) {
	const sent: ToWorker[] = [];
	const replies = [callImage("c1", "A round bakery logo with a wheat icon, flat colours"), answer("done")];
	let i = 0;
	const model = new MockLanguageModelV4({ doGenerate: async () => replies[i++] ?? answer("x") });
	const h = createAgentHost({
		repos: await repos(),
		spawn: () => {
			const w = inProcessWorkerWith();
			return { ...w, pid: w.pid, post: (m: ToWorker) => (sent.push(m), w.post(m)) };
		},
		resolve: async () => ({ runner: "api", target: { kind: "openai", modelId: "gpt-test", providerId: "p1", providerName: "Test" }, model }),
		shellMode: () => "off",
		workRoot: tempDir(),
		stopGraceMs: 50,
		aiImagesOn: on,
		image,
	});
	return { h, sent };
}
const jobOf = (sent: ToWorker[]) => (sent.find((m) => m.t === "run") as Extract<ToWorker, { t: "run" }>).job;

describe("AI image switch (TASK-109)", () => {
	it("off: the run does not get the image tool, and no image is made", async () => {
		const made: string[] = [];
		const { h, sent } = await host(() => false, async (_id, i) => (made.push(i.prompt), { base64: PNG, tokens: 1 }));
		const id = await h.start(task);
		const run = await h.wait(id);
		expect(jobOf(sent).toolNames).toEqual(["write_document"]);
		expect(made).toEqual([]);
		expect(existsSync(join(run!.workdir!, "logo-1.png"))).toBe(false);
	});

	it("on: the run gets the tool, main makes the image, and it is saved in the work folder", async () => {
		const made: string[] = [];
		const { h, sent } = await host(() => true, async (_id, i) => (made.push(i.prompt), { base64: PNG, tokens: IMAGE_TOKENS }));
		const run = await h.wait(await h.start(task));
		expect(jobOf(sent).toolNames).toEqual([IMAGE_TOOL, "write_document"]);
		expect(made).toHaveLength(1);
		expect(readFileSync(join(run!.workdir!, "logo-1.png")).toString("base64")).toBe(PNG);
	});

	it("turned off during a run: main refuses the image call (second gate)", async () => {
		let on = true;
		const made: string[] = [];
		const { h } = await host(
			() => {
				const v = on;
				on = false; // on when the run starts, off by the time the tool calls main
				return v;
			},
			async (_id, i) => (made.push(i.prompt), { base64: PNG, tokens: 1 }),
		);
		const run = await h.wait(await h.start(task));
		expect(made).toEqual([]);
		expect(JSON.stringify(run!.messages)).toMatch(/AI image generation is off/);
	});

	it("the image ban stays: only the marked generate_image passes; other image tools are refused", () => {
		expect(() => defineTool({ name: "make_image", description: "x", input: z.object({}), approval: "none", handler: async () => null })).toThrow(/not allowed/);
		expect(() => defineTool({ name: "generate_image", description: "x", input: z.object({}), approval: "none", handler: async () => null })).toThrow(/not allowed/);
		expect(() => defineTool(markImageTool({ name: "other_image", description: "x", input: z.object({}), approval: "none", handler: async () => null }))).toThrow(/not allowed/);
		expect(imageTool(async () => ({ base64: PNG })).name).toBe(IMAGE_TOOL);
		// The worker has the tool only when main gives it a way to make images; picking it needs its name.
		const reg = createToolRegistry(builtInTools({ mode: () => "off", readSkill: async () => "" }));
		expect(() => reg.pick([IMAGE_TOOL], "creator")).toThrow();
	});

	it("never Urdu in an AI image", () => {
		expect(() => checkImagePrompt("A shop sign that says خوش آمدید")).toThrow(/Never put Urdu/);
		expect(() => checkImagePrompt("A poster with Urdu text on top")).toThrow(/Never put Urdu/);
		expect(() => checkImagePrompt("A plain blue bakery logo with a wheat icon")).not.toThrow();
	});

	it("off hides the AI image ways, and the gate rejects AI image ideas", () => {
		const logos = SEED_WAYS.find((w) => w.id === "local-logos")!;
		const s = { country: "PK", payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false };
		expect(countryGate(logos, s).shows).toBe(false);
		expect(countryGate(logos, { ...s, aiImages: true }).shows).toBe(true);
		const full = { agentHours: 2, humanMinutes: 30, payoutDaysWorst: 0, payoutMinimum: 0, upfrontCost: 0, namedBuyer: "A shop", route: "test-only" as const, aiRule: "disclose" as const, channel: "Shops", humanAction: "Visit", killDays: 7, killConversations: 10 };
		expect(quickGate({ ...full, needsAiImages: true, aiImagesOn: false }, new Date()).failed).toEqual([1]);
		expect(quickGate({ ...full, needsAiImages: true, aiImagesOn: false }, new Date()).rules[0]!.note).toMatch(/AI image generation is off/);
		expect(quickGate({ ...full, needsAiImages: true, aiImagesOn: true }, new Date()).passed).toBe(true);
	});
});

describe("Image service (TASK-109)", () => {
	const provider = { id: "p1", name: "OpenAI key", enabled: true, kind: "openai" };
	function service(over: { on?: boolean; kind?: string; guard?: () => void; fail?: boolean } = {}) {
		const rows: Record<string, unknown>[] = [];
		const capChecks: string[] = [];
		const prompts: string[] = [];
		const model = new MockImageModelV4({
			doGenerate: async (o) => {
				prompts.push(String(o.prompt));
				if (over.fail) throw new Error("boom");
				return { images: [PNG], warnings: [], response: { timestamp: new Date(), modelId: "img", headers: {} } };
			},
		});
		const svc = createImageService({
			store: {
				get: () => ({ ...provider, kind: over.kind ?? "openai" }),
				toConfig: async () => ({ id: "p1", name: "OpenAI key", kind: "openai", apiKey: "k", baseUrl: null, defaultModel: null }),
				recordUsage: (r) => (rows.push(r as Record<string, unknown>), r as never),
				moneyCap: { check: (p: { id: string }) => void capChecks.push(p.id) } as never,
			},
			kindOf: () => over.kind ?? "openai",
			choice: () => ({ providerId: "p1", modelId: "gpt-image-1" }),
			on: () => over.on ?? true,
			guard: over.guard,
			buildAdapter: () => ({ config: {} as never, createModel: () => null as never, listModels: async () => [], testConnection: async () => ({ success: true }), createImageModel: () => model }) as never,
		});
		return { svc, rows, capChecks, prompts };
	}

	it("makes one image, checks the money cap, and counts it in the daily limit", async () => {
		const { svc, rows, capChecks } = service();
		const r = await svc.make({ prompt: "A blue logo", size: "1024x1024" }, { purpose: "test" });
		expect(r).toEqual({ base64: PNG, tokens: IMAGE_TOKENS });
		expect(capChecks).toEqual(["p1"]);
		expect(rows).toEqual([expect.objectContaining({ slot: "image", ok: true, outputTokens: IMAGE_TOKENS, model: "gpt-image-1" })]);
	});

	it("customer work: personal numbers leave the prompt, and only a provider that may see private data is used", async () => {
		const { svc, prompts } = service();
		await svc.make({ prompt: "A flyer for Ali's shop, call 0300-1234567, flat colours", size: "1024x1024" }, { purpose: "t", customer: true });
		expect(prompts[0]).not.toContain("1234567");
		await expect(service({ kind: "custom" }).svc.make({ prompt: "A blue logo", size: "1024x1024" }, { purpose: "t", customer: true })).rejects.toThrow(/may not see customer data/);
	});

	it("refuses when off, at the daily limit, or with a provider that cannot make images; a failure is recorded", async () => {
		await expect(service({ on: false }).svc.make({ prompt: "x", size: "1024x1024" }, { purpose: "t" })).rejects.toThrow(/off in Settings/);
		await expect(service({ guard: () => { throw new Error("Daily limit reached"); } }).svc.make({ prompt: "x", size: "1024x1024" }, { purpose: "t" })).rejects.toThrow(/Daily limit/);
		await expect(service({ kind: "anthropic" }).svc.make({ prompt: "x", size: "1024x1024" }, { purpose: "t" })).rejects.toThrow(/cannot make images/);
		const f = service({ fail: true });
		await expect(f.svc.make({ prompt: "x", size: "1024x1024" }, { purpose: "t" })).rejects.toThrow();
		expect(f.rows).toEqual([expect.objectContaining({ ok: false, outputTokens: 0 })]);
	});
});
