import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { answerKeyPage, createWorksheetService, questionProblems, WorksheetError, worksheetPage, worksheetProblems } from "../src/main/orders/worksheets";
import { totalMarks, worksheetChannels, WsWork, type WsQuestion, type WsWorkInput } from "../src/shared/ipc/worksheets";
import { fakeAi } from "./fake-ai";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const BASE: WsWorkInput = { school: "Iqra Public School", subject: "Science", grade: "Class 6", topic: "Plants", minutes: 40, counts: { mcq: 2, blank: 1, truefalse: 1, short: 1, long: 0 }, marks: { mcq: 1, blank: 1, truefalse: 1, short: 2, long: 5 } };
export const GOOD: { questions: WsQuestion[] } = {
	questions: [
		{ type: "mcq", text: "Which part of a plant makes food?", options: ["Root", "Leaf", "Stem", "Flower"], answer: "B" },
		{ type: "mcq", text: "Plants take in which gas for photosynthesis?", options: ["Oxygen", "Nitrogen", "Carbon dioxide", "Hydrogen"], answer: "c" },
		{ type: "blank", text: "The green colour of leaves comes from ____.", options: [], answer: "chlorophyll" },
		{ type: "truefalse", text: "Roots take in water from the soil.", options: [], answer: "true" },
		{ type: "short", text: "Name two uses of the stem.", options: [], answer: "It holds the plant up; it carries water and food." },
	],
};
/** Planted errors: 3 options, a blank without ____, and one MCQ too few. */
const BAD = {
	questions: [
		{ type: "mcq", text: "Which part of a plant makes food?", options: ["Root", "Leaf", "Stem"], answer: "B" },
		{ type: "blank", text: "The green colour of leaves comes from chlorophyll.", options: [], answer: "chlorophyll" },
		{ type: "truefalse", text: "Roots take in water from the soil.", options: [], answer: "Yes" },
		{ type: "short", text: "Name two uses of the stem.", options: [], answer: "It holds the plant up." },
	],
};

describe("question checks (TASK-083)", () => {
	it("checks the form of each type", () => {
		const q = (x: Partial<WsQuestion>): WsQuestion => ({ type: "mcq", text: "Q?", options: ["a", "b", "c", "d"], answer: "A", ...x });
		expect(questionProblems(q({}), "en", "Q1")).toEqual([]);
		expect(questionProblems(q({ options: ["a", "b", "b", "d"] }), "en", "Q1")).toEqual(["Q1 has the same option twice."]);
		expect(questionProblems(q({ answer: "E" }), "en", "Q1")[0]).toMatch(/A, B, C or D/);
		expect(questionProblems(q({ type: "blank", options: [], answer: "x" }), "en", "Q1")[0]).toMatch(/needs a blank/);
		expect(questionProblems(q({ type: "truefalse", options: [], answer: "maybe" }), "en", "Q1")[0]).toMatch(/True or False/);
		expect(questionProblems(q({ type: "short", answer: "" }), "en", "Q1").join(" ")).toMatch(/no options.*no answer/);
		expect(questionProblems(q({ text: "Plants?" }), "ur", "Q1")).toEqual(["Q1 is not in Urdu."]);
	});

	it("code counts the marks; asked-for counts and repeats are checks; no topic blocks", () => {
		const w = WsWork.parse({ ...BASE, questions: [...GOOD.questions, GOOD.questions[0]!] });
		expect(totalMarks(w)).toBe(1 + 1 + 1 + 1 + 2 + 1);
		const p = worksheetProblems(w);
		expect(p.blockers).toEqual([]);
		expect(p.checks.join(" ")).toMatch(/asked for 2, the paper has 3.*Question 6 is the same as question 1.*draft/);
		expect(worksheetProblems(WsWork.parse({})).blockers).toEqual(["Add the topic.", "Write the questions first."]);
	});
});

describe("pages (TASK-083)", () => {
	const w = WsWork.parse({ ...BASE, questions: GOOD.questions.map((q) => ({ ...q, answer: q.type === "mcq" ? q.answer.toUpperCase() : q.answer })) });

	it("the paper has the header, sections, options, a blank line and no answers", () => {
		const p = worksheetPage(w);
		expect(p.body).toContain("Iqra Public School");
		expect(p.body).toContain('Total marks: <bdi dir="ltr">6</bdi>');
		expect(p.body).toContain("Section A: Multiple choice questions");
		expect(p.body).toContain("(b) Leaf");
		expect(p.body).toContain('<span class="blank"></span>');
		expect(p.body).not.toContain("chlorophyll");
		expect(p.body).not.toContain("It holds the plant up");
	});

	it("the answer key says it is a draft for the teacher, and gives each answer", () => {
		const k = answerKeyPage(w);
		expect(k.body.match(/Draft for the teacher/g)).toHaveLength(2);
		expect(k.body).toContain("(b) Leaf");
		expect(k.body).toContain("chlorophyll");
		expect(k.body).toContain("True");
	});

	it("an Urdu paper is right to left with Urdu words", () => {
		const ur = WsWork.parse({ ...BASE, lang: "ur", topic: "پودے", questions: [{ type: "truefalse", text: "جڑیں مٹی سے پانی لیتی ہیں۔", answer: "True" }] });
		const p = worksheetPage(ur);
		expect(p.lang).toBe("ur");
		expect(p.body).toContain("درست / غلط");
		expect(answerKeyPage(ur).body).toContain("استاد کے لیے مسودہ");
	});
});

async function setup(queue: unknown[]) {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi({ "worksheet.write": queue });
	const rendered: string[] = [];
	const ws = createWorksheetService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		ai: fake.ai as never,
		render: () => ({
			pdf: async (p) => (rendered.push(p.title), { bytes: Buffer.from("%PDF /Type /Page"), width: 794, height: 1123, title: p.title }),
			png: async (p) => ({ bytes: Buffer.from("PNG"), width: 794, height: 1123, title: p.title }),
		}),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		now: () => new Date(2026, 11, 2),
	});
	const order = orders.create({ customerName: "Iqra Public School", customerContact: null, service: "worksheet", request: "Class 6 science worksheet on plants with answer key", pricePkr: 1000 });
	return { ws, orders, order, fake, rendered };
}

describe("worksheet service (TASK-083)", () => {
	it("a reply with bad questions goes back for repair; then makes the paper and the answer key", async () => {
		const { ws, order, fake, rendered } = await setup([BAD, GOOD]);
		ws.save(order.id, WsWork.parse(BASE));
		const v = await ws.write(order.id);
		const repair = fake.seen[0]!.problems[0]!.join("\n");
		expect(fake.seen[0]!.customer).toBe(true);
		expect(repair).toMatch(/exactly 2 questions of type mcq/);
		expect(repair).toMatch(/needs exactly 4 options/);
		expect(repair).toMatch(/needs a blank/);
		expect(repair).toMatch(/True or False/);
		expect(v.work.questions.map((q) => q.answer).slice(0, 2)).toEqual(["B", "C"]);
		expect(v.totalMarks).toBe(6);
		expect(v.blockers).toEqual([]);
		const made = await ws.make(order.id);
		expect(made.files.map((f) => [f.name, f.pages])).toEqual([
			["Worksheet - Plants.pdf", 1],
			["Answer key - Plants.pdf", 1],
		]);
		expect(rendered).toEqual(["Worksheet - Plants", "Answer key - Plants"]);
		await expect(ws.open(order.id, "..\\rozi.db")).rejects.toThrow(WorksheetError);
	});

	it("writes only the missing questions, and never repeats one on the paper", async () => {
		const more = { questions: [{ type: "mcq", text: "Which part of a plant makes food?", options: ["Root", "Leaf", "Stem", "Seed"], answer: "B" }] };
		const fresh = { questions: [{ type: "mcq", text: "Where are seeds made?", options: ["Root", "Leaf", "Flower", "Stem"], answer: "C" }] };
		const { ws, order, fake } = await setup([GOOD, more, fresh]);
		ws.save(order.id, WsWork.parse(BASE));
		await ws.write(order.id);
		const w = ws.get(order.id).work;
		ws.save(order.id, { ...w, counts: { ...w.counts, mcq: 3 } });
		const v = await ws.write(order.id);
		expect(fake.seen[1]!.prompt).toMatch(/- mcq: 1/);
		expect(fake.seen[1]!.problems[0]!.join(" ")).toMatch(/already on the paper/);
		expect(v.work.questions.filter((q) => q.type === "mcq").map((q) => q.text)).toEqual(["Which part of a plant makes food?", "Plants take in which gas for photosynthesis?", "Where are seeds made?"]);
		await expect(ws.write(order.id)).rejects.toThrow(/every question the teacher asked for/);
	});

	it("an owner edit that breaks a question blocks the files and clears the order checks", async () => {
		const { ws, order, orders } = await setup([GOOD]);
		ws.save(order.id, WsWork.parse(BASE));
		await ws.write(order.id);
		orders.check(order.id, "ws-answers", true);
		const w = ws.get(order.id).work;
		const v = ws.save(order.id, { ...w, questions: w.questions.map((q, i) => (i === 0 ? { ...q, answer: "" } : q)) });
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(v.blockers.join(" ")).toMatch(/Question 1 \(Multiple choice\)/);
		await expect(ws.make(order.id)).rejects.toThrow(/Fix these first/);
	});

	it("refuses other orders, and the channels exist", async () => {
		const { ws, orders } = await setup([]);
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => ws.get(cv.id)).toThrow(/not a worksheet/);
		expect(Object.values(worksheetChannels).map((c) => c.name)).toEqual(["worksheets:get", "worksheets:save", "worksheets:write", "worksheets:preview", "worksheets:make", "worksheets:open"]);
	});
});
