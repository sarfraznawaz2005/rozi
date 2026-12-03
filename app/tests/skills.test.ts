import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHost, type RunTask } from "../src/main/agents/host";
import { AGENT_SKILLS, createSkillStore, SKILL_TOOL } from "../src/main/agents/skills";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

const ROOT = join(import.meta.dirname, "..", "skills");
const store = createSkillStore(ROOT);
const folders = readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const assigned = [...new Set(Object.values(AGENT_SKILLS).flat())].sort();
const heads = (system: string) => [...system.matchAll(/^## Skill: (\S+)/gm)].map((m) => m[1]).sort();

describe("skills: each agent loads only its skills", () => {
	it("every assigned skill exists and loads, and every bundled folder belongs to an agent", () => {
		expect(assigned).toEqual(folders);
		for (const agent of Object.keys(AGENT_SKILLS)) {
			expect(store.forAgent(agent).map((s) => s.name)).toEqual([...AGENT_SKILLS[agent]!]);
		}
	});

	it("the system prompt names only the agent's own skills", () => {
		for (const agent of Object.keys(AGENT_SKILLS)) {
			expect(heads(store.systemFor(agent, "Rules."))).toEqual([...AGENT_SKILLS[agent]!].sort());
		}
		const builder = store.systemFor("builder", "Builder rules.");
		expect(builder.startsWith("Builder rules.")).toBe(true);
		expect(builder).not.toMatch(/copywriting|humanizer/);
		// Agents without skills get their rules unchanged.
		expect(store.systemFor("market-finder", "Rules.")).toBe("Rules.");
		expect(store.systemFor("verifier", "Rules.")).toBe("Rules.");
		expect(store.wantsTool("verifier")).toBe(false);
	});

	it("tool agents get a list; support (no tools) gets its skills in full; a run can ask for one in full", () => {
		const humanizer = store.forAgent("support").find((s) => s.name === "humanizer")!;
		expect(store.systemFor("support", "S.")).toContain(store.forAgent("support").find((s) => s.name === "support-reply")!.body);
		expect(store.wantsTool("support")).toBe(false);
		expect(store.systemFor("support", "S.")).toContain(humanizer.body);
		expect(store.systemFor("publisher", "P.")).not.toContain(humanizer.body);
		expect(store.systemFor("publisher", "P.", ["humanizer"])).toContain(humanizer.body);
		expect(() => store.systemFor("builder", "B.", ["copywriting"])).toThrow(/does not have the skill "copywriting"/);
		expect(() => store.systemFor("market-finder", "M.", ["humanizer"])).toThrow(/has no skills/);
	});

	it("skill_file reads only listed text files of the agent's own skills", () => {
		expect(store.readFile("planner", "pricing")).toBe(store.forAgent("planner")[0]!.body);
		const ref = store.forAgent("planner")[0]!.files[0]!;
		expect(store.readFile("planner", "pricing", ref).length).toBeGreaterThan(100);
		expect(store.readFile("planner", "pricing", ref.replace(/\//g, "\\"))).toBe(store.readFile("planner", "pricing", ref));
		expect(() => store.readFile("planner", "copywriting")).toThrow(/does not have/);
		expect(() => store.readFile("verifier", "pricing")).toThrow(/does not have/);
		for (const bad of ["../copywriting/SKILL.md", "LICENSE", "SOURCE.md", join(ROOT, "pricing", "SKILL.md"), "references/../../offers/SKILL.md"]) {
			expect(() => store.readFile("planner", "pricing", bad), bad).toThrow(/has no file/);
		}
		// Fonts and license texts are never offered to the model.
		expect(store.forAgent("creator").flatMap((s) => s.files).some((f) => /OFL|LICENSE|\.ttf$/i.test(f))).toBe(false);
	});

	it("model-facing skill text has no AgentDesk tool names and no Reddit reading", () => {
		for (const agent of Object.keys(AGENT_SKILLS)) {
			for (const s of store.forAgent(agent)) {
				const text = [s.body, ...s.files.map((f) => store.readFile(agent, s.name, f))].join("\n");
				expect(text, s.name).not.toMatch(/\b(run_shell|http_request|read_skill|web_fetch)\b|yt-dlp|polymarket|agentdesk/i);
				expect(text, s.name).not.toMatch(/old\.reddit\.com\/search|reddit\.com\/[^\s`]*\.json/i);
			}
		}
	});
});

describe("skills: license files are kept", () => {
	const marketing = ["competitors", "copywriting", "customer-research", "offers", "pricing", "product-marketing", "social"];
	const apache = ["canvas-design", "frontend-design"];
	const own = ["freelance-writing", "gumroad-listing", "humanizer", "proposals", "public-pulse", "support-reply"];

	it("covers every bundled skill", () => {
		expect([...marketing, ...apache, ...own].sort()).toEqual(folders);
	});

	it("each skill has SOURCE.md and its license text", () => {
		for (const s of folders) expect(existsSync(join(ROOT, s, "SOURCE.md")), s).toBe(true);
		for (const s of marketing) {
			const l = readFileSync(join(ROOT, s, "LICENSE"), "utf8");
			expect(l, s).toMatch(/MIT License/);
			expect(l, s).toMatch(/Copyright \(c\) 2025 Corey Haines/);
		}
		for (const s of apache) {
			expect(readFileSync(join(ROOT, s, "LICENSE.txt"), "utf8"), s).toMatch(/Apache License\s+Version 2\.0/);
			// Apache-2.0 section 4(b): changed files carry a notice.
			expect(readFileSync(join(ROOT, s, "SOURCE.md"), "utf8"), s).toMatch(/4\(b\)/);
		}
		for (const s of own) expect(readFileSync(join(ROOT, s, "SOURCE.md"), "utf8"), s).toMatch(/owner's own text/);
	});

	it("every bundled font family has its OFL file", () => {
		const dir = join(ROOT, "canvas-design", "canvas-fonts");
		const files = readdirSync(dir);
		const families = new Set(files.filter((f) => f.endsWith(".ttf")).map((f) => f.replace(/-[^-]+\.ttf$/, "").replace(/\.ttf$/, "")));
		expect(families.size).toBeGreaterThan(0);
		for (const fam of families) expect(files.some((f) => f.startsWith(fam) && f.endsWith("-OFL.txt")), fam).toBe(true);
	});

	it("both builds pack the skills folder whole (with the license files)", () => {
		for (const f of ["electron-builder.yml", "electron-builder.public.yml"]) {
			expect(readFileSync(join(ROOT, "..", f), "utf8"), f).toMatch(/^\s+- skills\/\*\*\s*$/m);
		}
	});
});

/* ---------- through the agent host and a worker ---------- */

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const call = (id: string, input: unknown) => ({ content: [{ type: "tool-call" as const, toolCallId: id, toolName: SKILL_TOOL, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_use" }, usage, warnings: [] });
const answer = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] });

async function host(replies: unknown[]) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const prompts: LanguageModelV4CallOptions["prompt"][] = [];
	const tools: string[][] = [];
	let i = 0;
	const model = new MockLanguageModelV4({
		doGenerate: async (opts) => {
			prompts.push(opts.prompt);
			tools.push((opts.tools ?? []).map((t) => t.name));
			return replies[i++] as never;
		},
	});
	const h = createAgentHost({
		repos: createRepos(() => d),
		spawn: () => inProcessWorkerWith(),
		resolve: async () => ({ runner: "api", target: { kind: "openai", modelId: "gpt-test", providerId: "p1", providerName: "Test" }, model }),
		shellMode: () => "off",
		workRoot: tempDir(),
		skills: store,
	});
	return { h, prompts, tools };
}

const text = (p: LanguageModelV4CallOptions["prompt"]) => JSON.stringify(p);

describe("skills in a real run", () => {
	it("a builder run sees and reads its own skill, and is refused another agent's skill", async () => {
		const { h, prompts, tools } = await host([call("c1", { skill: "frontend-design" }), call("c2", { skill: "copywriting" }), answer("ok")]);
		const task: RunTask = { agent: "builder", slot: "main", system: "Builder rules.", prompt: "Plan a page.", toolNames: [], maxSteps: 4, runTokens: 100_000 };
		const run = await h.wait(await h.start(task));
		expect(run).toMatchObject({ status: "finished", stopReason: "done", text: "ok" });
		const system = prompts[0]!.find((m) => m.role === "system")!.content as string;
		expect(heads(system)).toEqual(["frontend-design"]);
		expect(tools[0]).toEqual([SKILL_TOOL]);
		const after = text(prompts[2]!);
		expect(after).toContain("Ground it in the subject"); // the frontend-design guide came back
		expect(after).toContain('does not have the skill \\"copywriting\\"');
	});

	it("a run that asks for a skill outside its agent's list does not start", async () => {
		const { h } = await host([]);
		await expect(h.start({ agent: "builder", slot: "main", system: "B.", prompt: "x", toolNames: [], skills: ["social"], maxSteps: 2, runTokens: 10_000 })).rejects.toThrow(/does not have the skill "social"/);
	});

	it("support gets humanizer in full and no tool", async () => {
		const { h, prompts, tools } = await host([answer("draft")]);
		await h.wait(await h.start({ agent: "support", slot: "main", system: "Support rules.", prompt: "Reply to this.", toolNames: [], maxSteps: 2, runTokens: 10_000 }));
		expect(text(prompts[0]!)).toContain("Humanizer: Remove AI Writing Patterns");
		expect(tools[0]).toEqual([]);
	});
});
