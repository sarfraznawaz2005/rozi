import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApiRunner, isRateLimit, type ApiRunnerDeps, type ResolvedModel, type StepUsageRow } from "../src/main/agents/api-runner";
import type { AgentRunRequest } from "../src/main/agents/runner";
import { defineTool } from "../src/main/agents/tools/registry";

/* ---------- helpers ---------- */

const usage = (input: number, output: number) => ({ inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: output, reasoning: 0 } });
let callNo = 0;
const callTool = (toolName: string, input: unknown, tokens: [number, number] = [10, 5]) => ({
	content: [{ type: "tool-call" as const, toolCallId: `call-${++callNo}`, toolName, input: JSON.stringify(input) }],
	finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
	usage: usage(...tokens),
	warnings: [],
});
const answer = (text: string, tokens: [number, number] = [10, 5], reason: "stop" | "length" = "stop") => ({
	content: [{ type: "text" as const, text }],
	finishReason: { unified: reason, raw: reason },
	usage: usage(...tokens),
	warnings: [],
});
type Reply = ReturnType<typeof callTool> | ReturnType<typeof answer>;

const added: { a: number; b: number }[] = [];
const addNumbers = defineTool({
	name: "add_numbers",
	description: "Add two numbers.",
	input: z.object({ a: z.number(), b: z.number() }),
	approval: "none",
	handler: async ({ a, b }) => {
		added.push({ a, b });
		return { sum: a + b };
	},
});
const published: string[] = [];
const publishDraft = defineTool({
	name: "publish_draft",
	description: "Publish a draft. Needs the owner.",
	input: z.object({ id: z.string() }),
	approval: "owner",
	handler: async ({ id }) => {
		published.push(id);
		return { published: id };
	},
});

function setup(model: MockLanguageModelV4, over: Partial<ApiRunnerDeps> = {}) {
	const rows: StepUsageRow[] = [];
	const target: ResolvedModel = { model, kind: "openai", modelId: "gpt-test", providerId: "p1", providerName: "Test" };
	const runner = createApiRunner({
		resolve: async () => target,
		// $1 per million input tokens, $2 per million output tokens.
		price: async () => ({ input: 1, output: 2 }),
		record: (r) => rows.push(r),
		maxRetries: 0,
		...over,
	});
	return { runner, rows };
}

const request = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
	runId: "run-1",
	agent: "market-finder",
	slot: "main",
	system: "You are a test agent.",
	prompt: "Add 2 and 3.",
	tools: [addNumbers, publishDraft],
	maxSteps: 5,
	runTokens: 10_000,
	signal: new AbortController().signal,
	...over,
});

const mock = (replies: Reply[]) => new MockLanguageModelV4({ doGenerate: replies });

/* ---------- tests ---------- */

describe("ApiRunner", () => {
	it("done: runs a tool, returns text, usage, cost and one usage row per step", async () => {
		added.length = 0;
		const model = mock([callTool("add_numbers", { a: 2, b: 3 }, [100, 20]), answer("The sum is 5.", [200, 30])]);
		const { runner, rows } = setup(model);
		const r = await runner.run(request());
		expect(r.stopReason).toBe("done");
		expect(r.text).toBe("The sum is 5.");
		expect(added).toEqual([{ a: 2, b: 3 }]);
		expect(r.steps).toBe(2);
		expect(r.usage).toMatchObject({ inputTokens: 300, outputTokens: 50 });
		expect(r.costUsd).toBeCloseTo((300 * 1 + 50 * 2) / 1_000_000, 12);
		expect(r.state.usedTokens).toBe(350);
		expect(rows).toHaveLength(2);
		expect(rows.every((x) => x.ok && x.billing === "api" && x.runId === "run-1")).toBe(true);
	});

	it("adds the untrusted-content rules with the run's code to the system prompt", async () => {
		const model = mock([answer("ok")]);
		const { runner } = setup(model);
		const r = await runner.run(request());
		const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
		expect(prompt).toContain("You are a test agent.");
		expect(prompt).toContain(`code=\\"${r.state.code}\\"`);
	});

	it("max_steps: stops when the model keeps calling tools", async () => {
		added.length = 0;
		const model = mock([callTool("add_numbers", { a: 1, b: 1 }), callTool("add_numbers", { a: 2, b: 2 }), callTool("add_numbers", { a: 3, b: 3 }), answer("never")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ maxSteps: 2 }));
		expect(r.stopReason).toBe("max_steps");
		expect(r.steps).toBe(2);
		expect(added).toHaveLength(2);
		expect(model.doGenerateCalls).toHaveLength(2);
	});

	it("budget: stops before a step that cannot fit, so the run stays under its limit", async () => {
		// Step 1 reads 600 and writes 100. Step 2 would read at least 700, but only 300 are left.
		const model = mock([callTool("add_numbers", { a: 1, b: 1 }, [600, 100]), callTool("add_numbers", { a: 2, b: 2 }, [600, 100]), answer("never")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ runTokens: 1_000, maxOutputTokens: 500 }));
		expect(r.stopReason).toBe("budget");
		expect(r.steps).toBe(1);
		expect(model.doGenerateCalls).toHaveLength(1);
		expect(model.doGenerateCalls[0]!.maxOutputTokens).toBe(500);
		expect(r.state.usedTokens).toBe(700);
	});

	it("budget: lowers the output limit of the last step that fits", async () => {
		const model = mock([callTool("add_numbers", { a: 1, b: 1 }, [300, 100]), callTool("add_numbers", { a: 2, b: 2 }, [300, 100]), answer("never")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ runTokens: 1_200, maxOutputTokens: 2_000 }));
		expect(r.stopReason).toBe("budget");
		expect(r.steps).toBe(2);
		expect(model.doGenerateCalls[0]!.maxOutputTokens).toBe(1_200);
		// 1,200 - 400 used = 800 left for the second step.
		expect(model.doGenerateCalls[1]!.maxOutputTokens).toBe(800);
		expect(r.state.usedTokens).toBeLessThanOrEqual(1_200);
	});

	it("budget: does not start when the prompt alone does not fit", async () => {
		const model = mock([answer("never")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ prompt: "x".repeat(9_000), runTokens: 2_000 }));
		expect(r.stopReason).toBe("budget");
		expect(model.doGenerateCalls).toHaveLength(0);
	});

	it("budget: a resumed run that has no tokens left does not call the model", async () => {
		const model = mock([answer("never")]);
		const { runner } = setup(model);
		const first = await runner.run(request({ runTokens: 1_000 }));
		const r = await runner.run(request({ prompt: "again", runTokens: 1_000, state: { ...first.state, usedTokens: 1_000 } }));
		expect(r.stopReason).toBe("budget");
		expect(model.doGenerateCalls).toHaveLength(1);
	});

	it("budget: an answer cut off at the last tokens counts as budget, not done", async () => {
		const model = mock([answer("half an ans", [900, 100], "length")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ runTokens: 1_000 }));
		expect(r.stopReason).toBe("budget");
		expect(r.text).toBe("half an ans");
	});

	it("aborted: Stop all ends the run during a model call", async () => {
		const ac = new AbortController();
		const model = new MockLanguageModelV4({
			doGenerate: (opts) =>
				new Promise((_, reject) => {
					opts.abortSignal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
					setTimeout(() => ac.abort(), 10);
				}),
		});
		const { runner } = setup(model);
		const r = await runner.run(request({ signal: ac.signal }));
		expect(r.stopReason).toBe("aborted");
	});

	it("aborted: an already stopped signal does not call the model", async () => {
		const ac = new AbortController();
		ac.abort();
		const model = mock([answer("never")]);
		const { runner } = setup(model);
		expect((await runner.run(request({ signal: ac.signal }))).stopReason).toBe("aborted");
		expect(model.doGenerateCalls).toHaveLength(0);
	});

	it("rate_limited: a 429 stops the run with the wait time, and the failed call is recorded", async () => {
		const model = new MockLanguageModelV4({
			doGenerate: async () => {
				throw new APICallError({ message: "Too Many Requests", url: "https://x.test", requestBodyValues: {}, statusCode: 429, responseHeaders: { "retry-after": "30" }, isRetryable: true });
			},
		});
		const { runner, rows } = setup(model);
		const r = await runner.run(request());
		expect(r.stopReason).toBe("rate_limited");
		expect(r.retryAfterMs).toBe(30_000);
		expect(rows.at(-1)).toMatchObject({ ok: false });
	});

	it("rate_limited: a plan limit message counts too; other errors are errors", () => {
		expect(isRateLimit(new Error("You have reached your usage limit. Resets at 5pm.")).yes).toBe(true);
		expect(isRateLimit(new Error("Invalid API key")).yes).toBe(false);
	});

	it("error: other failures stop with a redacted message", async () => {
		const model = new MockLanguageModelV4({
			doGenerate: async () => {
				throw new APICallError({ message: "Bad key sk-abcdefghijklmnopqrstuvwxyz123456", url: "https://x.test", requestBodyValues: {}, statusCode: 401, isRetryable: false });
			},
		});
		const { runner } = setup(model);
		const r = await runner.run(request());
		expect(r.stopReason).toBe("error");
		expect(r.error).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
	});

	it("needs_approval: stops before the tool runs; a yes resumes and runs it once", async () => {
		published.length = 0;
		const model = mock([callTool("publish_draft", { id: "d1" }), answer("Published d1.")]);
		const { runner } = setup(model);
		const first = await runner.run(request({ prompt: "Publish d1." }));
		expect(first.stopReason).toBe("needs_approval");
		expect(first.pending).toEqual([expect.objectContaining({ tool: "publish_draft", input: { id: "d1" } })]);
		expect(published).toEqual([]);

		const second = await runner.run(request({ messages: first.messages, state: first.state, approvals: [{ approvalId: first.pending[0]!.approvalId, approved: true }] }));
		expect(second.stopReason).toBe("done");
		expect(second.text).toBe("Published d1.");
		expect(published).toEqual(["d1"]);
		expect(second.state.usedTokens).toBe(first.state.usedTokens + 15);
	});

	it("needs_approval: a no tells the model, and the tool does not run", async () => {
		published.length = 0;
		const model = mock([callTool("publish_draft", { id: "d2" }), answer("OK, not published.")]);
		const { runner } = setup(model);
		const first = await runner.run(request({ prompt: "Publish d2." }));
		const second = await runner.run(request({ messages: first.messages, state: first.state, approvals: [{ approvalId: first.pending[0]!.approvalId, approved: false, reason: "Not now." }] }));
		expect(second.stopReason).toBe("done");
		expect(published).toEqual([]);
		expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain("Not now.");
	});

	it("refuses the Claude subscription (that is the SubscriptionRunner's job)", async () => {
		const model = mock([answer("never")]);
		const { runner } = setup(model, { resolve: async () => ({ model, kind: "claude-subscription", modelId: "sonnet", providerId: "p", providerName: "Claude" }) });
		const r = await runner.run(request());
		expect(r.stopReason).toBe("error");
		expect(model.doGenerateCalls).toHaveLength(0);
	});

	it("unknown price: cost is null, not zero", async () => {
		const model = mock([answer("ok")]);
		const { runner, rows } = setup(model, { price: async () => null });
		const r = await runner.run(request());
		expect(r.costUsd).toBeNull();
		expect(rows[0]!.billing).toBe("unknown");
	});
});

/* ---------- loop breaker and no-artifact stop (TASK-059) ---------- */

describe("ApiRunner failure controls", () => {
	const ideas: string[] = [];
	const saveIdea = defineTool({
		name: "save_idea",
		description: "Save one idea.",
		input: z.object({ text: z.string() }),
		approval: "none",
		artifact: true,
		handler: async ({ text }) => (ideas.push(text), { saved: true }),
	});

	it("loop: the third identical tool call does not run, and the run stops", async () => {
		added.length = 0;
		const same = () => callTool("add_numbers", { a: 1, b: 1 });
		const model = mock([same(), same(), same(), same(), answer("never")]);
		const { runner } = setup(model);
		const r = await runner.run(request({ maxSteps: 10 }));
		expect(r.stopReason).toBe("loop");
		expect(r.error).toMatch(/add_numbers with the same input 3 times/);
		expect(added).toHaveLength(2);
		expect(r.steps).toBe(3);
		expect(model.doGenerateCalls).toHaveLength(3);
	});

	it("loop: the counts are kept in the state, so a resumed run does not start counting again", async () => {
		added.length = 0;
		const same = () => callTool("add_numbers", { a: 7, b: 7 });
		const first = await setup(mock([same(), same(), answer("pause")])).runner.run(request({ maxSteps: 10 }));
		expect(first.stopReason).toBe("done");
		const r = await setup(mock([same(), answer("never")])).runner.run(request({ prompt: undefined, messages: first.messages, state: first.state, maxSteps: 10 }));
		expect(r.stopReason).toBe("loop");
		expect(added).toHaveLength(2);
	});

	it("no_progress: an agent with an artifact tool stops after N steps without one", async () => {
		added.length = 0;
		ideas.length = 0;
		const model = mock([
			callTool("add_numbers", { a: 1, b: 2 }),
			callTool("save_idea", { text: "fix phones" }), // artifact: count goes back to 0
			callTool("add_numbers", { a: 2, b: 3 }),
			callTool("add_numbers", { a: 3, b: 4 }),
			callTool("add_numbers", { a: 4, b: 5 }),
			callTool("add_numbers", { a: 5, b: 6 }),
			answer("never"),
		]);
		const { runner } = setup(model);
		const r = await runner.run(request({ tools: [addNumbers, saveIdea], maxSteps: 20, limits: { noArtifactSteps: 3 } }));
		expect(r.stopReason).toBe("no_progress");
		expect(r.error).toMatch(/nothing to keep in 3 steps/);
		expect(ideas).toEqual(["fix phones"]);
		expect(r.steps).toBe(5);
		expect(r.state.progress).toMatchObject({ artifacts: 1, stepsSinceArtifact: 3 });
	});

	it("no_progress is off for an agent without artifact tools", async () => {
		const model = mock([...Array.from({ length: 9 }, (_, i) => callTool("add_numbers", { a: i, b: i })), answer("done")]);
		const r = await setup(model).runner.run(request({ maxSteps: 20 }));
		expect(r.stopReason).toBe("done");
	});
});
