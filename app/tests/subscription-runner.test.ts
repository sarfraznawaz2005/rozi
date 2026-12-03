import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentRunRequest } from "../src/main/agents/runner";
import { BUILT_IN_TOOLS, createSubscriptionRunner, onlyRoziTools, type SubscriptionRunnerDeps } from "../src/main/agents/subscription-runner";
import { defineTool } from "../src/main/agents/tools/registry";
import { resolveClaudeCliPath } from "../src/main/ai/providers/claude-subscription";

/* ---------- helpers ---------- */

const addNumbers = defineTool({
	name: "add_numbers",
	description: "Add two numbers and return the sum.",
	input: z.object({ a: z.number(), b: z.number() }),
	approval: "none",
	handler: async ({ a, b }) => ({ sum: a + b }),
});

const request = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
	runId: "run-1",
	agent: "market-finder",
	slot: "main",
	system: "You are a test agent.",
	prompt: "Add 2 and 3.",
	tools: [addNumbers],
	maxSteps: 5,
	runTokens: 10_000,
	signal: new AbortController().signal,
	...over,
});

const init = (tools: string[]) => ({ type: "system", subtype: "init", tools, mcp_servers: [{ name: "app", status: "connected" }], permissionMode: "dontAsk" }) as unknown as SDKMessage;
const assistant = (id: string, text: string, input = 100, output = 20, error?: string) =>
	({ type: "assistant", message: { id, content: [{ type: "text", text }], usage: { input_tokens: input, output_tokens: output } }, parent_tool_use_id: null, error }) as unknown as SDKMessage;
const result = (subtype: string, extra: Record<string, unknown> = {}) =>
	({ type: "result", subtype, is_error: subtype !== "success", result: "", usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0.01, ...extra }) as unknown as SDKMessage;

type Script = (opts: Options) => AsyncGenerator<SDKMessage>;
function fake(script: Script) {
	const seen: { prompt: string; options: Options }[] = [];
	const query = ((p: { prompt: string; options: Options }) => {
		seen.push(p);
		return script(p.options);
	}) as unknown as NonNullable<SubscriptionRunnerDeps["query"]>;
	return { query, seen };
}

function setup(script: Script, over: Partial<SubscriptionRunnerDeps> = {}) {
	const { query, seen } = fake(script);
	const rows: unknown[] = [];
	const runner = createSubscriptionRunner({
		resolve: async () => ({ kind: "claude-subscription", modelId: "claude-sonnet-5-5", providerId: "p1", providerName: "Claude" }),
		record: (r) => rows.push(r),
		query,
		cliPath: () => "C:\\fake\\claude.exe",
		...over,
	});
	return { runner, seen, rows };
}

const waitForAbort = (opts: Options) =>
	new Promise<never>((_, reject) => {
		const fail = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
		const signal = opts.abortController!.signal;
		if (signal.aborted) fail();
		else signal.addEventListener("abort", fail);
	});

/* ---------- tests ---------- */

describe("SubscriptionRunner lock", () => {
	it("passes every lock to Claude Code", async () => {
		const { runner, seen } = setup(async function* () {
			yield init(["mcp__app__add_numbers"]);
			yield assistant("m1", "5");
			yield result("success", { is_error: false, result: "5" });
		});
		const r = await runner.run(request());
		const o = seen[0]!.options;
		expect(o.settingSources).toEqual([]);
		expect(o.strictMcpConfig).toBe(true);
		expect(o.permissionMode).toBe("dontAsk");
		expect(o.allowedTools).toEqual(["mcp__app__*"]);
		expect(o.tools).toEqual([]);
		for (const t of ["Bash", "PowerShell", "Read", "Write", "Edit", "WebFetch", "WebSearch", "Agent", "Task", "Skill"]) expect(o.disallowedTools).toContain(t);
		expect(o.persistSession).toBe(false);
		expect(Object.keys(o.mcpServers ?? {})).toEqual(["app"]);
		expect(o.maxTurns).toBe(5);
		expect(o.systemPrompt).toContain(`code="${r.state.code}"`);
	});

	it("never passes API keys or tokens to Claude Code", async () => {
		process.env.ANTHROPIC_API_KEY = "sk-ant-test-should-not-pass";
		try {
			const { runner, seen } = setup(async function* () {
				yield result("success", { is_error: false, result: "ok" });
			});
			await runner.run(request());
			const env = seen[0]!.options.env ?? {};
			expect(env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(Object.keys(env).some((k) => /key|token|secret/i.test(k))).toBe(false);
		} finally {
			delete process.env.ANTHROPIC_API_KEY;
		}
	});

	it("stops the run when system/init lists a tool that is not Rozi's", async () => {
		const { runner } = setup(async function* (opts) {
			yield init(["Bash", "mcp__app__add_numbers"]);
			await waitForAbort(opts);
		});
		const r = await runner.run(request());
		expect(r.stopReason).toBe("error");
		expect(r.error).toContain("Bash");
	});

	it("onlyRoziTools accepts only mcp__app__ names", () => {
		expect(onlyRoziTools(["mcp__app__x", "mcp__app__y"])).toBe(true);
		expect(onlyRoziTools(["mcp__app__x", "mcp__other__y"])).toBe(false);
		expect(onlyRoziTools(["Read"])).toBe(false);
		expect(BUILT_IN_TOOLS).toContain("Bash");
	});
});

describe("SubscriptionRunner stops", () => {
	it("done: text, usage, cost estimate and one subscription usage row", async () => {
		const { runner, rows } = setup(async function* () {
			yield init(["mcp__app__add_numbers"]);
			yield assistant("m1", "Let me add.", 100, 20);
			yield assistant("m1", "Let me add.", 100, 20); // same reply again: counted once
			yield assistant("m2", "The sum is 5.", 150, 10);
			yield result("success", { is_error: false, result: "The sum is 5.", usage: { input_tokens: 250, output_tokens: 30 }, total_cost_usd: 0.002 });
		});
		const r = await runner.run(request());
		expect(r.stopReason).toBe("done");
		expect(r.text).toBe("The sum is 5.");
		expect(r.steps).toBe(2);
		expect(r.usage).toMatchObject({ inputTokens: 250, outputTokens: 30 });
		expect(r.costUsd).toBe(0.002);
		expect(r.state.usedTokens).toBe(280);
		expect(rows).toEqual([expect.objectContaining({ billing: "subscription", ok: true })]);
		expect(r.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	it("max_steps: error_max_turns", async () => {
		const { runner } = setup(async function* () {
			yield assistant("m1", "still going");
			yield result("error_max_turns");
		});
		expect((await runner.run(request({ maxSteps: 1 }))).stopReason).toBe("max_steps");
	});

	it("budget: stops Claude Code when the run limit is reached", async () => {
		const { runner } = setup(async function* (opts) {
			yield assistant("m1", "a", 600, 100);
			yield assistant("m2", "b", 600, 100);
			await waitForAbort(opts);
		});
		const r = await runner.run(request({ runTokens: 1_000 }));
		expect(r.stopReason).toBe("budget");
		expect(r.state.usedTokens).toBe(1_400);
	});

	it("budget: a resumed run with no tokens left does not start Claude Code", async () => {
		const { runner, seen } = setup(async function* () {
			yield result("success", { is_error: false, result: "never" });
		});
		const r = await runner.run(request({ state: { code: "C", taint: { untrusted: false, sources: [] }, usedTokens: 10_000, approvalSecret: "s" } }));
		expect(r.stopReason).toBe("budget");
		expect(seen).toHaveLength(0);
	});

	it("aborted: Stop all ends Claude Code", async () => {
		const ac = new AbortController();
		const { runner } = setup(async function* (opts) {
			yield init(["mcp__app__add_numbers"]);
			setTimeout(() => ac.abort(), 10);
			await waitForAbort(opts);
		});
		expect((await runner.run(request({ signal: ac.signal }))).stopReason).toBe("aborted");
	});

	it("rate_limited: a rejected rate_limit_event stops the run and says when it resets", async () => {
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		const { runner } = setup(async function* (opts) {
			yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } } as unknown as SDKMessage;
			await waitForAbort(opts);
		});
		const r = await runner.run(request());
		expect(r.stopReason).toBe("rate_limited");
		expect(r.retryAfterMs).toBeGreaterThan(3_500_000);
		expect(r.error).toContain("five_hour");
	});

	it("rate_limited: an assistant rate_limit error counts too; a warning does not stop", async () => {
		const { runner } = setup(async function* (opts) {
			yield { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } } as unknown as SDKMessage;
			yield assistant("m1", "", 1, 1, "rate_limit");
			await waitForAbort(opts);
		});
		expect((await runner.run(request())).stopReason).toBe("rate_limited");
	});

	it("error: refuses a slot that is not the Claude subscription", async () => {
		const { runner, seen } = setup(async function* () {}, { resolve: async () => ({ kind: "openai", modelId: "gpt", providerId: "p", providerName: "OpenAI" }) });
		expect((await runner.run(request())).stopReason).toBe("error");
		expect(seen).toHaveLength(0);
	});

	it("resume: earlier messages become one prompt", async () => {
		const { runner, seen } = setup(async function* () {
			yield result("success", { is_error: false, result: "ok" });
		});
		await runner.run(request({ prompt: "Go on.", messages: [{ role: "user", content: "Find 3 ideas." }, { role: "assistant", content: "Idea 1." }] }));
		expect(seen[0]!.prompt).toContain("Find 3 ideas.");
		expect(seen[0]!.prompt).toContain("Idea 1.");
		expect(seen[0]!.prompt).toContain("Go on.");
	});
});

/**
 * Real Claude Code, with the owner's own sign-in. Off by default, because it uses plan quota.
 * Run: ROZI_REAL_CLAUDE=1 npx vitest run tests/subscription-runner.test.ts
 */
describe.runIf(process.env.ROZI_REAL_CLAUDE === "1" && !!resolveClaudeCliPath())("SubscriptionRunner with real Claude Code", () => {
	it("system/init lists only Rozi tools, and Claude calls a Rozi tool", { timeout: 180_000 }, async () => {
		let initTools: string[] = [];
		let calls = 0;
		const counted = defineTool({ ...addNumbers, handler: async (i: { a: number; b: number }) => (calls++, { sum: i.a + i.b }) });
		const runner = createSubscriptionRunner({
			resolve: async () => ({ kind: "claude-subscription", modelId: "claude-haiku-4-5-20251001", providerId: "p1", providerName: "Claude" }),
			onInit: (i) => (initTools = i.tools),
		});
		const r = await runner.run(request({ tools: [counted], prompt: "Use the add_numbers tool to add 2 and 3. Then reply with only the number.", maxSteps: 4, runTokens: 200_000 }));
		console.log("init tools:", initTools, "stop:", r.stopReason, "text:", r.text, "tokens:", r.state.usedTokens, "error:", r.error);
		expect(initTools.length).toBeGreaterThan(0);
		expect(onlyRoziTools(initTools)).toBe(true);
		expect(initTools).toContain("mcp__app__add_numbers");
		expect(r.stopReason).toBe("done");
		expect(calls).toBe(1);
		expect(r.text).toContain("5");
	});
});

/* ---------- loop breaker and no-artifact stop (TASK-059) ---------- */

/** Calls a Rozi tool on the in-process MCP server, as Claude Code would. Uses the MCP SDK's tool table. */
async function callMcp(opts: Options, name: string, args: unknown): Promise<{ isError?: boolean }> {
	const server = opts.mcpServers!.app as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, extra: unknown) => Promise<{ isError?: boolean }> }> } };
	return server.instance._registeredTools[name]!.handler(args, {});
}

describe("SubscriptionRunner failure controls", () => {
	it("loop: the third identical tool call is refused and Claude Code is stopped", async () => {
		let ran = 0;
		const counted = defineTool({ ...addNumbers, handler: async (i: { a: number; b: number }) => (ran++, { sum: i.a + i.b }) });
		const answers: (boolean | undefined)[] = [];
		const { runner } = setup(async function* (opts) {
			yield init(["mcp__app__add_numbers"]);
			for (let i = 1; i <= 3; i++) {
				yield assistant(`m${i}`, "adding", 50, 5);
				answers.push((await callMcp(opts, "add_numbers", { a: 1, b: 1 })).isError);
			}
			await waitForAbort(opts);
		});
		const r = await runner.run(request({ tools: [counted], maxSteps: 10 }));
		expect(r.stopReason).toBe("loop");
		expect(r.error).toMatch(/same input 3 times/);
		expect(ran).toBe(2);
		expect(answers).toEqual([undefined, undefined, true]);
	});

	it("no_progress: stops Claude Code after N replies without an artifact", async () => {
		const save = defineTool({ name: "save_idea", description: "Save.", input: z.object({ text: z.string() }), approval: "none", artifact: true, handler: async () => ({ saved: true }) });
		const { runner } = setup(async function* (opts) {
			yield init(["mcp__app__add_numbers", "mcp__app__save_idea"]);
			for (let i = 1; i <= 10; i++) yield assistant(`m${i}`, "thinking", 50, 5);
			await waitForAbort(opts);
		});
		const r = await runner.run(request({ tools: [addNumbers, save], maxSteps: 20, limits: { noArtifactSteps: 4 } }));
		expect(r.stopReason).toBe("no_progress");
		expect(r.steps).toBe(4);
		expect(r.state.progress).toMatchObject({ stepsSinceArtifact: 4, artifacts: 0 });
	});
});
