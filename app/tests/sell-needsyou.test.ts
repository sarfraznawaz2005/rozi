import { describe, expect, it } from "vitest";
import { sellSource } from "../src/main/approvals/sources";

describe("Sell My App questions in Needs You (TASK-182)", () => {
	it("one card per app; Done waits for the answers; Cancel hides it until the questions change", async () => {
		let waiting = [{ appId: "a1", name: "Notes", questions: ["Did you make this app yourself?", "Which refund rule do you give buyers?"], hash: "h1", checkedAt: "2026-12-03T10:00:00Z" }];
		const dismissed: string[] = [];
		const finished: string[] = [];
		const src = sellSource({
			list: () => waiting.filter((q) => !dismissed.includes(`${q.appId}:${q.hash}`)),
			dismiss: (id, h) => void dismissed.push(`${id}:${h}`),
			finished: (ref, outcome) => void finished.push(`${ref}:${outcome}`),
		});
		const [item] = src.list();
		expect(item).toMatchObject({ id: "sell:a1", kind: "needs_you", source: "sell", outside: false, title: 'Answer 2 questions for "Notes"' });
		expect(item!.card!.steps.join(" ")).toContain("Which refund rule");
		const full = { ...item!, error: null };
		expect(() => src.answer(full, "done", null)).toThrow(/2 question\(s\) still wait/);
		await src.answer(full, "cancel", null);
		expect(src.list()).toEqual([]);
		// New questions (a new hash) show the card again.
		waiting = [{ ...waiting[0]!, hash: "h2", questions: ["Did you test the install?"] }];
		expect(src.list()).toHaveLength(1);
		waiting = [];
		await src.answer(full, "done", null);
		expect(finished).toEqual(["a1:done"]);
	});
});
