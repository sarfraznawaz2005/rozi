import { describe, expect, it } from "vitest";
import { z } from "zod";
import { callFingerprint, createProgressGuard, newProgress } from "../src/main/agents/progress";
import { defineTool, runTool, type ToolContext } from "../src/main/agents/tools/registry";

describe("loop breaker", () => {
	it("the same call is the same fingerprint, whatever the key order", () => {
		expect(callFingerprint("t", { a: 1, b: [1, { y: 2, x: 1 }] })).toBe(callFingerprint("t", { b: [1, { x: 1, y: 2 }], a: 1 }));
		expect(callFingerprint("t", { a: 1 })).not.toBe(callFingerprint("t", { a: 2 }));
		expect(callFingerprint("t", { a: 1 })).not.toBe(callFingerprint("u", { a: 1 }));
	});

	it("trips on the third identical call; other calls do not count", () => {
		const trips: string[] = [];
		const g = createProgressGuard(newProgress(), { hasArtifactTools: false, onTrip: (t) => trips.push(t.reason) });
		expect(g.beforeCall("search", { q: "x" })).toBeNull();
		expect(g.beforeCall("search", { q: "y" })).toBeNull();
		expect(g.beforeCall("search", { q: "x" })).toBeNull();
		expect(g.tripped).toBeNull();
		expect(g.beforeCall("search", { q: "x" })).toMatch(/already made 2 times/);
		expect(g.tripped).toMatchObject({ reason: "loop" });
		expect(trips).toEqual(["loop"]);
		// After a trip, nothing else runs.
		expect(g.beforeCall("other", {})).toMatch(/stopping/);
	});

	it("a looping call does not run and the owner is not asked", async () => {
		let ran = 0;
		let asked = 0;
		const t = defineTool({ name: "post_ad", description: "Post.", input: z.object({ text: z.string() }), approval: "owner", handler: async () => ++ran });
		const ctx: ToolContext = {
			runId: "r",
			agent: "a",
			signal: new AbortController().signal,
			code: "C",
			taint: { untrusted: false, sources: [] },
			approve: async () => (++asked, true),
			progress: createProgressGuard(newProgress(), { hasArtifactTools: false, maxRepeats: 2 }),
		};
		expect((await runTool(t, { text: "hi" }, ctx)).ok).toBe(true);
		const second = await runTool(t, { text: "hi" }, ctx);
		expect(second).toMatchObject({ ok: false });
		expect(ran).toBe(1);
		expect(asked).toBe(1);
	});
});

describe("no-artifact stop", () => {
	it("trips after N steps in a row without an artifact; an artifact resets the count", () => {
		const s = newProgress();
		const g = createProgressGuard(s, { hasArtifactTools: true, noArtifactSteps: 3 });
		g.endStep();
		g.endStep();
		g.afterCall(true); // step 3 makes an artifact
		g.endStep();
		expect(s).toMatchObject({ stepsSinceArtifact: 0, artifacts: 1 });
		g.endStep();
		g.endStep();
		expect(g.tripped).toBeNull();
		g.endStep();
		expect(g.tripped).toMatchObject({ reason: "no_progress" });
		expect(g.tripped!.message).toMatch(/3 steps/);
	});

	it("is off for agents without artifact tools, and with noArtifactSteps 0", () => {
		for (const g of [createProgressGuard(newProgress(), { hasArtifactTools: false }), createProgressGuard(newProgress(), { hasArtifactTools: true, noArtifactSteps: 0 })]) {
			for (let i = 0; i < 50; i++) g.endStep();
			expect(g.tripped).toBeNull();
		}
	});

	it("an artifact function decides per call", async () => {
		const s = newProgress();
		const ctx: ToolContext = { runId: "r", agent: "a", signal: new AbortController().signal, code: "C", taint: { untrusted: false, sources: [] }, progress: createProgressGuard(s, { hasArtifactTools: true }) };
		const save = defineTool({ name: "save_lead", description: "Save.", input: z.object({ url: z.string() }), approval: "none", artifact: (_i, r) => (r as { saved: boolean }).saved, handler: async ({ url }) => ({ saved: url.startsWith("https://") }) });
		await runTool(save, { url: "http://x" }, ctx);
		expect(s.artifacts).toBe(0);
		await runTool(save, { url: "https://x" }, ctx);
		expect(s.artifacts).toBe(1);
	});
});
