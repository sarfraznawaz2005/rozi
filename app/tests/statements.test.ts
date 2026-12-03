import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { createStatementService, editProblems, factDiff, StatementError, statementProblems } from "../src/main/orders/statements";
import { PsWork, statementChannels, wordCount } from "../src/shared/ipc/statements";
import { fakeAi } from "./fake-ai";
import { tempDir } from "./helpers";

const mammoth = createRequire(import.meta.url)("mammoth") as { extractRawText(o: { path: string }): Promise<{ value: string }> };

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

export const DRAFT = `i am Ayesha Khan from Multan and i want to study MSc Data Science at University of Leeds. i finish my BS Computer Science from Bahauddin Zakariya University in 2024 with CGPA 3.6. in my final year project i make a app that predict wheat crop yield for farmers in my area using weather data, it was very hard but i learn a lot about Python and machine learning.

after graduation i work at Systems Limited as junior data analyst for 1 year. i clean data and make dashboards in Power BI for a bank client. i see how data help people make better decision and this make me want to learn more deep.

i also teach free computer classes to 15 girls in my village on weekends because many girls there never use a computer. this teach me patience and how to explain hard things simple.

i choose Leeds because the course have modules in machine learning and data visualisation and i want to go back to Pakistan and help farmers with data. my email is ayesha.khan@gmail.com.`;

const EDIT = `I am Ayesha Khan from Multan, and I wish to study the MSc Data Science at the University of Leeds. I completed my BS Computer Science at Bahauddin Zakariya University in 2024 with a CGPA of 3.6. For my final year project, I built an app that predicts wheat crop yield for farmers in my area using weather data. It was hard, but I learned a great deal about Python and machine learning.

After graduation, I worked at Systems Limited as a junior data analyst for 1 year. I cleaned data and built dashboards in Power BI for a bank client. I saw how data helps people make better decisions, and this made me want to learn more deeply.

I also teach free computer classes to 15 girls in my village at weekends, because many girls there have never used a computer. This has taught me patience and how to explain hard ideas simply.

I chose Leeds because the course has modules in machine learning and data visualisation. I want to return to Pakistan and help farmers with data. My email is [[KEEP-A]].`;

/** The fake AI adds a number (CGPA 3.9), a name (Google) and an award. Code must catch each one. */
const INVENTED = EDIT.replace("CGPA of 3.6", "CGPA of 3.9")
	.replace("in Power BI for a bank client.", "in Power BI for a bank client and Google.")
	.replace("learned a great deal", "won an award and learned a great deal");

describe("fact checks (TASK-088)", () => {
	it("a good edit adds nothing", () => {
		const { added } = factDiff(DRAFT.replace("ayesha.khan@gmail.com", "[[KEEP-A]]"), EDIT);
		expect(added).toEqual([]);
	});

	it("finds an invented number, name and award, and lost facts", () => {
		const { added } = factDiff(DRAFT, INVENTED);
		expect(added).toEqual(expect.arrayContaining(["the number 3.9", 'the name "Google"', 'the claim word "award"', 'the claim word "won / winner"']));
		const { lost } = factDiff(DRAFT, EDIT.replace(" with a CGPA of 3.6", "").replace("Bahauddin Zakariya University", "my university"));
		expect(lost).toEqual(expect.arrayContaining(["the number 3.6", 'the name "Bahauddin Zakariya University"']));
	});

	it("a number written as a word, or a name with a small word added, is not lost", () => {
		expect(factDiff("I taught 15 girls for 1 year. I did BS Computer Science.", "I taught fifteen girls for one year. I did a BS in Computer Science.").lost).toEqual([]);
	});

	it("a word in another form is the same claim (researching -> research); a stronger claim is caught (helped -> led)", () => {
		expect(factDiff("I was researching soil.", "I researched soil.").added).toEqual([]);
		expect(factDiff("I helped the team.", "I led the team.").added).toEqual(['the claim word "led / leader"']);
	});

	it("over the word limit goes back to the AI; a summary instead of an edit too", () => {
		expect(editProblems(DRAFT, EDIT, 100).join(" ")).toMatch(/The limit is 100/);
		expect(editProblems(DRAFT, "I like data.", null).join(" ")).toMatch(/do not summarise/);
	});

	it("a true draft that says thesis, dissertation or coursework is not refused", () => {
		const w = PsWork.parse({ source: `${DRAFT}\nI wrote my thesis on wheat yield. My coursework included statistics and my dissertation used Python.`, edited: EDIT, editedFrom: "" });
		expect(statementProblems({ ...w, editedFrom: w.source }).blockers).toEqual([]);
	});

	it("Rozi does not write from nothing: a short draft blocks", () => {
		const w = PsWork.parse({ source: "Write my personal statement for a UK master's in data science please." });
		expect(statementProblems(w).blockers[0]).toMatch(/does not write it.*at least 120 words/);
		expect(wordCount(DRAFT)).toBeGreaterThan(120);
	});
});

async function setup(queue: unknown[]) {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi({ "statement.edit": queue });
	const ps = createStatementService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		ai: fake.ai as never,
		render: () => ({ pdf: async (p) => ({ bytes: Buffer.from(`%PDF ${p.title}`), width: 794, height: 1123, title: p.title }) }),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		now: () => new Date(2026, 11, 2),
	});
	const order = orders.create({ customerName: "Ayesha Khan", customerContact: null, service: "personal-statement", request: "Edit my personal statement for Leeds", pricePkr: 2000 });
	return { ps, orders, order, fake, root };
}

describe("statement service (TASK-088)", () => {
	it("an edit that invents facts goes back for repair; the kept edit has only the student's facts", async () => {
		const { ps, order, fake } = await setup([{ edited: INVENTED, changes: ["Fixed grammar"] }, { edited: EDIT, changes: ["Fixed grammar", "Joined short sentences"] }]);
		ps.save(order.id, PsWork.parse({ source: DRAFT, purpose: "MSc Data Science, University of Leeds", wordLimit: 500 }));
		const v = await ps.edit(order.id);
		const seen = fake.seen[0]!;
		expect(seen.customer).toBe(true);
		expect(seen.prompt).not.toContain("ayesha.khan@gmail.com");
		const repair = seen.problems[0]!.join("\n");
		expect(repair).toMatch(/adds the number 3\.9/);
		expect(repair).toMatch(/adds the name "Google"/);
		expect(repair).toMatch(/adds the claim word "award"/);
		expect(v.work.edited).toContain("ayesha.khan@gmail.com");
		expect(v.work.edited).toContain("CGPA of 3.6");
		expect(v.blockers).toEqual([]);
		expect(v.checks).toEqual(["Read the edit with the student. Every fact must be theirs and true."]);
		expect(v.work.changes).toHaveLength(2);
	});

	it("the owner's text is checked too; a changed draft makes the edit old; files are Word and PDF", async () => {
		const { ps, order, orders, root } = await setup([{ edited: EDIT, changes: [] }]);
		ps.save(order.id, PsWork.parse({ source: DRAFT }));
		await ps.edit(order.id);
		orders.check(order.id, "ps-facts", true);
		const w = ps.get(order.id).work;
		const typed = ps.save(order.id, { ...w, edited: w.edited.replace("1 year", "2 years") });
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(typed.checks.join(" ")).toMatch(/the number 2, but the draft does not/);
		ps.save(order.id, { ...w });
		const made = await ps.make(order.id);
		expect(made.files.map((f) => f.name)).toEqual(["Personal statement - Ayesha Khan.docx", "Personal statement - Ayesha Khan.pdf"]);
		const text = (await mammoth.extractRawText({ path: join(root, "customers", order.id, made.files[0]!.name) })).value;
		expect(text).toContain("CGPA of 3.6");
		expect(readFileSync(join(root, "customers", order.id, made.files[1]!.name), "latin1")).toMatch(/^%PDF/);
		const changed = ps.save(order.id, { ...w, source: `${DRAFT}\nI like cricket.` });
		expect(changed.blockers.join(" ")).toMatch(/draft changed after the edit/);
		await expect(ps.make(order.id)).rejects.toThrow(StatementError);
	});

	it("refuses a short draft before any AI call, other orders, and files it did not make", async () => {
		const { ps, order, orders, fake } = await setup([]);
		ps.save(order.id, PsWork.parse({ source: "Please write my statement." }));
		await expect(ps.edit(order.id)).rejects.toThrow(/does not write it/);
		expect(fake.seen).toHaveLength(0);
		await expect(ps.open(order.id, "..\\rozi.db")).rejects.toThrow(/did not make/);
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => ps.get(cv.id)).toThrow(/not a personal statement/);
		expect(Object.values(statementChannels).map((c) => c.name)).toEqual(["statements:get", "statements:save", "statements:edit", "statements:make", "statements:open"]);
	});
});
