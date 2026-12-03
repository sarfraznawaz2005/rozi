import { afterEach, describe, expect, it, vi } from "vitest";

/** The edition is a build-time constant. Here it is set as a global before the modules load. */
async function load(edition: "public" | "personal" | undefined) {
	vi.resetModules();
	if (edition) vi.stubGlobal("__ROZI_EDITION__", edition);
	const ed = await import("../src/shared/edition");
	const ai = await import("../src/shared/ipc/ai");
	return { ...ed, PICKABLE_KINDS: ai.PICKABLE_KINDS };
}

afterEach(() => vi.unstubAllGlobals());

describe("edition", () => {
	it("tests and dev runs are personal: the Claude subscription can be added", async () => {
		const e = await load(undefined);
		expect(e.EDITION).toBe("personal");
		expect(e.PICKABLE_KINDS).toContain("claude-subscription");
	});

	it("public build: the Claude subscription is not offered", async () => {
		const e = await load("public");
		expect(e.EDITION).toBe("public");
		expect(e.HAS_SUBSCRIPTION).toBe(false);
		expect(e.PICKABLE_KINDS).not.toContain("claude-subscription");
		expect(e.PICKABLE_KINDS).toContain("openai");
	});

	it("public stub refuses the subscription and never finds Claude Code", async () => {
		const pub = await import("../src/main/edition/public");
		expect(pub.SUBSCRIPTION_AVAILABLE).toBe(false);
		expect(pub.claudeCliFound()).toBe(false);
		expect(() => pub.subscriptionAdapter({ id: "x", name: "x", kind: "claude-subscription", apiKey: "", baseUrl: null, defaultModel: null })).toThrow(/not part of this build/);
		expect(() => pub.subscriptionRunner({ resolve: async () => ({ kind: "claude-subscription", modelId: "m", providerId: "p", providerName: "n" }) })).toThrow(/not part of this build/);
	});

	it("the public stub does not import the Agent SDK", async () => {
		const { readFileSync } = await import("node:fs");
		const src = readFileSync("src/main/edition/public.ts", "utf8");
		expect(src).not.toMatch(/from\s+["'](?!\.\/personal)[^"']*(claude|agents|providers)/);
		expect(src).toMatch(/import type \* as Personal/);
	});
});
