import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentRun } from "../src/shared/models";
import { createApprovals, type ItemSourceImpl } from "../src/main/approvals/engine";
import { agentSource, scheduleSource } from "../src/main/approvals/sources";
import { createApiRunner } from "../src/main/agents/api-runner";
import type { AgentRunRequest, ApprovalAnswer, PendingApproval } from "../src/main/agents/runner";
import { askOwnerTool } from "../src/main/agents/tools/ask-owner";
import { defineTool } from "../src/main/agents/tools/registry";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createNotifier, type Toast } from "../src/main/notify/notify";
import { createScheduler } from "../src/main/schedule/scheduler";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});
const MIN = 60_000;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** A database, a scheduler on a fake clock, and the engine over it. `file` lets a test "restart" on the same database. */
async function setup(start: string, file = join(tempDir(), "rozi.db")) {
	const d = openFile(file);
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const clock = { t: new Date(start) };
	const ran: string[] = [];
	const s = createScheduler({
		repos,
		db: () => d,
		runJob: async (j) => {
			ran.push(j);
			return "Backup made: test.db";
		},
		now: () => clock.t,
	});
	const fresh: string[] = [];
	const counts: number[] = [];
	const e = createApprovals({ sources: [scheduleSource(s)], now: () => clock.t, onNew: (i) => fresh.push(i.id), onChange: (c) => counts.push(c.approvals) });
	return { d, repos, s, e, clock, ran, fresh, counts, file };
}

/** A schedule whose slot came due just now: one asking slot after tick(). */
function dueSlot(t: Awaited<ReturnType<typeof setup>>) {
	const v = t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
	t.repos.schedules.update(v.id, { nextRunAt: new Date(t.clock.t.getTime() - 5_000).toISOString() });
	t.s.tick();
	return v;
}

describe("approval engine (TASK-096)", () => {
	it("a slot that asks is an approval item; the first look after launch does not notify, a later new item does", async () => {
		const t = await setup("2026-12-02T04:00:10Z");
		expect(t.e.refresh()).toEqual([]);
		dueSlot(t);
		const items = t.e.refresh();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ kind: "approval", source: "schedule", title: 'Run "Backup" now?', error: null });
		expect(items[0]!.expiresAt).toBe("2026-12-02T05:00:10.000Z"); // 60 minutes after it asked
		expect(t.fresh).toEqual([items[0]!.id]);
		expect(t.e.counts()).toEqual({ approvals: 1, needsYou: 0 });
		expect(t.counts.at(-1)).toBe(1);
	});

	it("deny: the slot is skipped and the job never runs", async () => {
		const t = await setup("2026-12-02T04:00:10Z");
		dueSlot(t);
		const [item] = t.e.refresh();
		await t.e.decide(item!.id, "no");
		expect(t.repos.scheduleSlots.get(item!.ref)!.state).toBe("skipped");
		expect(t.e.refresh()).toEqual([]);
		t.clock.t = new Date(t.clock.t.getTime() + 2 * 60 * MIN);
		t.s.tick();
		expect(t.ran).toEqual([]);
		expect(t.e.state().answered[0]).toMatchObject({ action: "no", outcome: "skipped" });
	});

	it("no answer: after 60 minutes the item expires and the job never runs", async () => {
		const t = await setup("2026-12-02T04:00:10Z");
		dueSlot(t);
		const [item] = t.e.refresh();
		t.clock.t = new Date(t.clock.t.getTime() + 61 * MIN);
		t.s.tick();
		expect(t.e.refresh()).toEqual([]);
		expect(t.repos.scheduleSlots.get(item!.ref)!.state).toBe("expired");
		await expect(t.e.decide(item!.id, "yes")).rejects.toThrow(/no longer waits/);
		expect(t.ran).toEqual([]);
	});

	it("yes runs the slot once; a second yes is refused", async () => {
		const t = await setup("2026-12-02T04:00:10Z");
		dueSlot(t);
		const [item] = t.e.refresh();
		await t.e.decide(item!.id, "yes");
		await expect(t.e.decide(item!.id, "yes")).rejects.toThrow(/no longer waits/);
		await t.s.wait(item!.ref);
		expect(t.ran).toEqual(["backup"]);
		expect(t.e.finished("schedule", item!.ref, "done", "Backup made: test.db")).toMatchObject({ outcome: "done" });
	});

	it("a waiting item survives a restart, and is answered after it", async () => {
		const a = await setup("2026-12-02T04:00:10Z");
		dueSlot(a);
		const [item] = a.e.refresh();
		a.d.close();
		open.splice(open.indexOf(a.d), 1);
		const b = await setup("2026-12-02T04:20:00Z", a.file);
		const after = b.e.refresh();
		expect(after.map((i) => i.id)).toEqual([item!.id]);
		expect(b.fresh).toEqual([]); // old items are not shown again as notifications
		await b.e.decide(item!.id, "yes");
		await b.s.wait(item!.ref);
		expect(b.ran).toEqual(["backup"]);
	});

	it("an answer the source refuses leaves the item waiting, with the reason; wrong actions are refused", async () => {
		const src: ItemSourceImpl = {
			name: "agent",
			list: () => [{ id: "agent:r1", kind: "approval", source: "agent", ref: "r1", title: "t", summary: "s", createdAt: "2026-12-02T00:00:00Z", expiresAt: null, outside: false, calls: [], card: null }],
			answer: () => {
				throw new Error("No tokens left today.");
			},
		};
		const e = createApprovals({ sources: [src] });
		await expect(e.decide("agent:r1", "done")).rejects.toThrow(/not an answer/);
		await expect(e.decide("agent:r1", "yes")).rejects.toThrow(/No tokens left today/);
		expect(e.state().waiting[0]!.error).toBe("No tokens left today.");
		expect(e.state().answered).toEqual([]);
	});

	it("one answer at a time per item", async () => {
		let release!: () => void;
		const calls: string[] = [];
		const src: ItemSourceImpl = {
			name: "agent",
			list: () => [{ id: "agent:r1", kind: "approval", source: "agent", ref: "r1", title: "t", summary: "s", createdAt: "2026-12-02T00:00:00Z", expiresAt: null, outside: false, calls: [], card: null }],
			answer: (_i, a) => {
				calls.push(a);
				return new Promise<void>((r) => (release = r));
			},
		};
		const e = createApprovals({ sources: [src] });
		const first = e.decide("agent:r1", "yes");
		await expect(e.decide("agent:r1", "yes")).rejects.toThrow(/being answered/);
		release();
		await first;
		expect(calls).toEqual(["yes"]);
	});
});

/* ---------- agent runs ---------- */

const run = (id: string, pending: PendingApproval[], agent = "creator"): AgentRun =>
	({ id, agent, status: "needs_approval", pending, checkpointAt: "2026-12-02T01:00:00Z", updatedAt: "2026-12-02T01:00:00Z" }) as unknown as AgentRun;

function agentSetup(runs: AgentRun[], resumeError?: Error) {
	const resumed: { id: string; answers: ApprovalAnswer[] }[] = [];
	const cancelled: string[] = [];
	const src = agentSource({
		waiting: () => runs,
		resume: async (id, answers) => {
			if (resumeError) throw resumeError;
			resumed.push({ id, answers });
		},
		cancel: (id) => void cancelled.push(id),
	});
	return { e: createApprovals({ sources: [src] }), resumed, cancelled };
}

describe("agent items (TASK-096, TASK-098)", () => {
	const card = { goal: "List the product on Gumroad", done: ["Wrote the page"], links: ["https://gumroad.com/x"], screenshots: ["step-2.png"], why: "Gumroad asks for a sign-in.", steps: ["Sign in", "Press Done"] };

	it("a tool approval is one item per run; no sends a no for every call, and nothing runs", async () => {
		const t = agentSetup([
			run("r1", [
				{ approvalId: "a1", tool: "publish_draft", input: { id: "d1" }, reason: "Publishes." },
				{ approvalId: "a2", tool: "run_shell", input: { command: "dir" } },
			]),
		]);
		const [item] = t.e.refresh();
		expect(item).toMatchObject({ id: "agent:r1", kind: "approval", outside: true, card: null });
		expect(item!.calls.map((c) => c.tool)).toEqual(["publish_draft", "run_shell"]);
		await t.e.decide("agent:r1", "no", "Not today");
		expect(t.resumed[0]!.answers).toEqual([
			{ approvalId: "a1", approved: false, reason: "The owner said no: Not today Do not try it again in this run." },
			{ approvalId: "a2", approved: false, reason: "The owner said no: Not today Do not try it again in this run." },
		]);
	});

	it("an ask_owner call is a Needs You card; Done sends the note with the yes, Cannot do a no, Cancel ends the run", async () => {
		const runs = [run("r2", [{ approvalId: "q1", tool: "ask_owner", input: card }])];
		const t = agentSetup(runs);
		const [item] = t.e.refresh();
		expect(item).toMatchObject({ kind: "needs_you", title: "creator needs you: List the product on Gumroad", summary: "Gumroad asks for a sign-in.", card });
		await t.e.decide(item!.id, "done", "Signed in as the shop account");
		expect(t.resumed[0]!.answers).toEqual([{ approvalId: "q1", approved: true, reason: "Signed in as the shop account" }]);
		await t.e.decide(item!.id, "cannot", "No phone for 2FA");
		expect(t.resumed[1]!.answers[0]).toMatchObject({ approved: false, reason: expect.stringMatching(/^The owner cannot do this step: No phone for 2FA/) });
		await t.e.decide(item!.id, "cancel");
		expect(t.cancelled).toEqual(["r2"]);
		await expect(t.e.decide(item!.id, "yes")).rejects.toThrow(/not an answer/);
	});

	it("bad card input still shows as text, and only http links stay", async () => {
		const t = agentSetup([run("r3", [{ approvalId: "q", tool: "ask_owner", input: { goal: 5, links: ["javascript:alert(1)", "https://ok.example"] } }])]);
		const [item] = t.e.refresh();
		expect(item!.card).toMatchObject({ goal: "The agent did not say.", links: [], steps: [] });
	});

	it("a resume the host refuses (no tokens) keeps the item waiting", async () => {
		const t = agentSetup([run("r4", [{ approvalId: "a", tool: "publish_draft", input: {} }])], new Error("The day's token budget is used up."));
		await expect(t.e.decide("agent:r4", "yes")).rejects.toThrow(/token budget/);
		expect(t.e.state().waiting[0]!.error).toMatch(/token budget/);
	});
});

/* ---------- ask_owner in a real ApiRunner loop ---------- */

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
let n = 0;
const callTool = (toolName: string, input: unknown) => ({ content: [{ type: "tool-call" as const, toolCallId: `c${++n}`, toolName, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_use" }, usage, warnings: [] });
const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });

describe("elevation resumes from the checkpoint (TASK-098)", () => {
	const steps: string[] = [];
	const saveDraft = defineTool({ name: "save_draft", description: "Saves a draft.", input: z.object({ id: z.string() }), approval: "none", handler: async ({ id }) => (steps.push(id), { saved: id }) });
	const card = { goal: "Publish the draft", done: ["Saved d1"], why: "The site wants a sign-in.", steps: ["Sign in to the site"] };
	const runner = (model: MockLanguageModelV4) => createApiRunner({ resolve: async () => ({ model, kind: "openai", modelId: "m", providerId: "p", providerName: "P" }), price: async () => null, maxRetries: 0 });
	const req = (over: Partial<AgentRunRequest>): AgentRunRequest => ({ runId: "r", agent: "creator", slot: "main", system: "test", tools: [saveDraft, askOwnerTool()], maxSteps: 6, runTokens: 50_000, signal: new AbortController().signal, ...over });

	it("Done: the run goes on after ask_owner, gets the owner's note, and does not repeat the finished step", async () => {
		steps.length = 0;
		const model = new MockLanguageModelV4({ doGenerate: [callTool("save_draft", { id: "d1" }), callTool("ask_owner", card), say("Signed in is confirmed. Published.")] });
		const r = runner(model);
		const first = await r.run(req({ prompt: "Save d1, then publish." }));
		expect(first.stopReason).toBe("needs_approval");
		expect(first.pending).toEqual([expect.objectContaining({ tool: "ask_owner", input: expect.objectContaining({ goal: "Publish the draft" }) })]);
		expect(steps).toEqual(["d1"]);
		const second = await r.run(req({ messages: first.messages, state: first.state, approvals: [{ approvalId: first.pending[0]!.approvalId, approved: true, reason: "I signed in as Rozi Shop" }] }));
		expect(second.stopReason).toBe("done");
		expect(steps).toEqual(["d1"]); // not repeated
		const sent = JSON.stringify(model.doGenerateCalls[2]!.prompt);
		expect(sent).toContain("Done, continue");
		expect(sent).toContain("I signed in as Rozi Shop");
		expect(model.doGenerateCalls[2]!.prompt.filter((m) => m.role === "user")).toHaveLength(1); // the task is not sent again
	});

	it("Cannot do: the model is told why, and ask_owner's handler never ran", async () => {
		const model = new MockLanguageModelV4({ doGenerate: [callTool("ask_owner", card), say("Stopping: the owner cannot sign in.")] });
		const r = runner(model);
		const first = await r.run(req({ prompt: "Publish." }));
		const second = await r.run(req({ messages: first.messages, state: first.state, approvals: [{ approvalId: first.pending[0]!.approvalId, approved: false, reason: "The owner cannot do this step: no phone." }] }));
		expect(second.stopReason).toBe("done");
		const sent = JSON.stringify(model.doGenerateCalls[1]!.prompt);
		expect(sent).toContain("no phone");
		expect(sent).not.toContain("Done, continue");
	});
});

/* ---------- notifications ---------- */

function fakeToast() {
	const handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
	const t: Toast & { shown: boolean } = {
		shown: false,
		show() {
			this.shown = true;
			for (const h of handlers.show ?? []) h();
		},
		on(ev, fn) {
			(handlers[ev] ??= []).push(fn);
			return t;
		},
		emit(ev) {
			for (const h of handlers[ev] ?? []) h();
			return true;
		},
	};
	return t;
}

describe("notifications (TASK-097)", () => {
	it("each type can be off; a click opens the exact item and approves nothing", () => {
		const prefs = { permission: true, humanAction: false, workDone: true, workFailed: true };
		const opened: unknown[] = [];
		const toasts: ReturnType<typeof fakeToast>[] = [];
		const n = createNotifier({ prefs: () => prefs, supported: () => true, make: () => (toasts.push(fakeToast()), toasts.at(-1)!), open: (t) => opened.push(t) });
		expect(n.notify("humanAction", "creator needs you", "Sign in", { route: "/needs-you", focus: "agent:r1" })).toBe("off");
		expect(toasts).toHaveLength(0);
		expect(n.notify("permission", 'Run "Backup" now?', "Its time came.", { route: "/approvals", focus: "schedule:s1" })).toBe("sent");
		expect(toasts[0]!.shown).toBe(true);
		expect(n.sent()[0]).toMatchObject({ type: "permission", shown: true, target: { route: "/approvals", focus: "schedule:s1" } });
		expect(n.click(0)).toBe(true);
		expect(opened).toEqual([{ route: "/approvals", focus: "schedule:s1" }]);
		expect(n.live()).toBe(0);
	});

	it("unsupported: nothing is shown, and it says so", () => {
		const n = createNotifier({ prefs: () => ({ permission: true, humanAction: true, workDone: true, workFailed: true }), supported: () => false, make: () => fakeToast(), open: () => undefined });
		expect(n.notify("workFailed", "x", "y", { route: "/", focus: null })).toBe("unsupported");
	});
});
