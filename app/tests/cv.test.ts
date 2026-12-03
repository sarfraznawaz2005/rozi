import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import type { CheckedRequest } from "../src/main/ai/structured";
import { readDocument } from "../src/main/docs/read";
import { contactFrom, createCvService, cvPage, CvError, factProblems, letterPage, numbersIn, safeName } from "../src/main/orders/cv";
import { createOrders } from "../src/main/orders/orders";
import { buildPage } from "../src/main/render/page";
import { cvChannels, CvDraft, type CvDraft as Draft } from "../src/shared/ipc/cv";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const FACTS = `Ayesha Khan, Multan. 0300 1234567, ayesha.khan@example.com. CNIC 36302-1234567-2.
Wants a job as an accountant at a bank.
Work: Accounts assistant at Ali Traders, 2019 to 2022. Kept the daily cash book and made monthly sales reports in Excel.
Now: Cashier at City Pharmacy since 2022.
Education: B.Com from Bahauddin Zakariya University, 2018, 3.1 CGPA. Intermediate from Govt College Multan, 2015.
Skills: Excel, Tally, QuickBooks. Languages: Urdu, English, Punjabi.`;

const draft: Draft = CvDraft.parse({
	resume: {
		basics: { name: "Ayesha Khan", label: "Accountant", email: "", phone: "", location: { city: "Multan" }, summary: "Accounts assistant and cashier with daily cash and Excel report work." },
		work: [
			{ name: "City Pharmacy", position: "Cashier", startDate: "2022", endDate: "Present", highlights: ["Handled the daily cash counter."] },
			{ name: "Ali Traders", position: "Accounts assistant", startDate: "2019", endDate: "2022", highlights: ["Kept the daily cash book.", "Made monthly sales reports in Excel."] },
		],
		education: [
			{ institution: "Bahauddin Zakariya University", studyType: "B.Com", endDate: "2018", score: "3.1 CGPA" },
			{ institution: "Govt College Multan", studyType: "Intermediate", endDate: "2015" },
		],
		skills: [{ name: "Excel" }, { name: "Tally" }, { name: "QuickBooks" }],
		languages: [{ language: "Urdu" }, { language: "English" }, { language: "Punjabi" }],
	},
	letter: {
		to: "Hiring Manager",
		subject: "Accountant job",
		paragraphs: ["I want to apply for the accountant job at your bank.", "At Ali Traders I kept the daily cash book and made monthly sales reports in Excel."],
		closing: "Yours sincerely",
	},
});

const urduDraft: Draft = CvDraft.parse({
	resume: {
		basics: { name: "عائشہ خان", label: "اکاؤنٹنٹ", location: { city: "ملتان" }, summary: "روزانہ کیش اور ایکسل رپورٹس کا تجربہ۔" },
		work: [{ name: "علی ٹریڈرز", position: "اکاؤنٹس اسسٹنٹ", startDate: "2019", endDate: "2022", highlights: ["روزانہ کیش بک رکھی۔"] }],
		education: [{ institution: "بہاءالدین زکریا یونیورسٹی", studyType: "بی کام", endDate: "۲۰۱۸" }],
		skills: [{ name: "Excel" }, { name: "Tally" }],
		languages: [{ language: "اردو" }, { language: "انگریزی" }],
	},
	letter: { to: "محترم مینیجر صاحب", paragraphs: ["میں آپ کے بینک میں اکاؤنٹنٹ کی نوکری کے لیے درخواست دیتی ہوں۔"], closing: "آپ کی مخلص" },
});

/** A fake AI: the replies come one by one, and each one goes through the real check. */
function fakeAi(replies: unknown[]) {
	const seen = { system: "", prompt: "", problems: [] as string[][], customer: false };
	return {
		seen,
		ai: () => ({
			describeSlot: () => ({ providerName: "Fake", kind: "ollama", modelId: "fake-model" }),
			async generateChecked<T>(req: CheckedRequest<T>, ctx: { customer?: boolean }) {
				seen.system = req.system;
				seen.prompt = req.prompt;
				seen.customer = !!ctx.customer;
				for (let i = 0; i < replies.length; i++) {
					const c = await req.check({ text: JSON.stringify(replies[i]) } as never, i + 1);
					if (c.ok) return { value: c.value, attempts: i + 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: undefined };
					seen.problems.push(c.problems);
				}
				throw new Error(`no good reply: ${seen.problems.at(-1)?.[0]}`);
			},
		}),
	};
}

async function setup(replies: unknown[] = [draft]) {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi(replies);
	const rendered: { kind: string; lang: string; body: string }[] = [];
	const opened: string[] = [];
	const cv = createCvService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		ai: fake.ai as never,
		render: () => ({
			pdf: async (p) => (rendered.push({ kind: "pdf", lang: p.lang, body: p.body }), { bytes: Buffer.from(`%PDF ${p.title}`), width: 794, height: 1123 }),
			png: async (p) => (rendered.push({ kind: "png", lang: p.lang, body: p.body }), { bytes: Buffer.from("png"), width: 794, height: 1123 }),
		}),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		readDocument,
		openFile: async (p) => void opened.push(p),
	});
	const order = orders.create({ customerName: "Ayesha Khan", customerContact: null, service: "cv", request: FACTS, pricePkr: 800 });
	return { cv, orders, order, fake, rendered, opened, root, repos };
}

describe("CV service (TASK-077)", () => {
	it("starts from the order's request, in English", async () => {
		const { cv, order } = await setup();
		const v = cv.get(order.id);
		expect(v.work.lang).toBe("en");
		expect(v.work.source).toBe(FACTS);
		expect(v.work.resume).toBeNull();
		expect(v.files).toEqual([]);
	});

	it("drafts a CV and letter, with the contact filled by code and the call marked as customer data", async () => {
		const { cv, order, fake } = await setup();
		const v = await cv.draft(order.id);
		expect(fake.seen.customer).toBe(true);
		expect(fake.seen.system).toMatch(/Truth rules/);
		expect(fake.seen.system).toMatch(/Never write a number/);
		expect(fake.seen.prompt).toContain("Ali Traders");
		expect(v.work.resume!.basics.email).toBe("ayesha.khan@example.com");
		expect(v.work.resume!.basics.phone).toBe("0300 1234567");
		expect(v.work.letter!.paragraphs).toHaveLength(2);
		expect(v.problems).toEqual([]);
		expect(v.model).toBe("fake-model");
	});

	it("sends back a draft with invented numbers or employers", async () => {
		const bad = structuredClone(draft);
		bad.resume.work[0]!.highlights.push("Served 500 customers a day.");
		bad.resume.work.push({ name: "Habib Bank", position: "Intern", startDate: "2017", endDate: "2017", highlights: [] });
		const { cv, order, fake } = await setup([bad, draft]);
		await cv.draft(order.id);
		const p = fake.seen.problems[0]!;
		expect(p.some((x) => /500 are not in the customer's facts/.test(x))).toBe(true);
		expect(p.some((x) => /2017 are not in the customer's facts/.test(x))).toBe(true);
		expect(p.some((x) => /"Habib Bank" is not in the customer's facts/.test(x))).toBe(true);
	});

	it("sends back a draft that offers refused work", async () => {
		const bad = structuredClone(draft);
		bad.letter.paragraphs.push("I can also give a fake experience letter.");
		const { cv, order, fake } = await setup([bad, draft]);
		await cv.draft(order.id);
		expect(fake.seen.problems[0]!.some((x) => /refused work/.test(x))).toBe(true);
	});

	it("refuses to draft from refused facts, or with no facts", async () => {
		const { cv, orders, order } = await setup();
		cv.save(order.id, { ...cv.get(order.id).work, source: "Add fake experience of 2 years at a bank to my CV." });
		await expect(cv.draft(order.id)).rejects.toThrow(/Rozi refuses this work/);
		cv.save(order.id, { ...cv.get(order.id).work, source: "hi" });
		await expect(cv.draft(order.id)).rejects.toThrow(CvError);
		const other = orders.create({ customerName: "B", customerContact: null, service: "translation", request: "x", pricePkr: 500 });
		expect(() => cv.get(other.id)).toThrow(/not a CV order/);
	});

	it("an [ADD: ...] gap is allowed in a draft, but the PDF is refused until it is filled", async () => {
		const gap = structuredClone(draft);
		gap.resume.work[0]!.startDate = "[ADD: start month]";
		const { cv, order } = await setup([gap]);
		const v = await cv.draft(order.id);
		expect(v.problems).toEqual(["Fill the gap: job 1 dates: [ADD: start month]"]);
		await expect(cv.make(order.id)).rejects.toThrow(/Fill every \[ADD: \.\.\.\] gap first/);
		const fixed = structuredClone(v.work);
		fixed.resume!.work[0]!.startDate = "2022";
		cv.save(order.id, fixed);
		expect(cv.get(order.id).problems).toEqual([]);
	});

	it("an owner edit with a new number is shown as a check, not blocked", async () => {
		const { cv, order } = await setup();
		const v = await cv.draft(order.id);
		const w = structuredClone(v.work);
		w.resume!.work[0]!.highlights.push("Trained 7 new cashiers.");
		const after = cv.save(order.id, w);
		expect(after.problems).toEqual(["Check: job 1: the number(s) 7 are not in the customer's facts."]);
		expect((await cv.make(order.id)).files).toHaveLength(2);
	});

	it("makes the CV and letter PDFs in the order's folder, and opens only those", async () => {
		const { cv, order, root, rendered, opened } = await setup();
		await cv.draft(order.id);
		const v = await cv.make(order.id);
		expect(v.files.map((f) => f.name)).toEqual(["CV - Ayesha Khan.pdf", "Cover letter - Ayesha Khan.pdf"]);
		const path = join(root, "customers", order.id, "CV - Ayesha Khan.pdf");
		expect(readFileSync(path, "latin1")).toMatch(/^%PDF/);
		expect(rendered.map((r) => r.kind)).toEqual(["pdf", "pdf"]);
		await cv.open(order.id, "CV - Ayesha Khan.pdf");
		expect(opened).toEqual([path]);
		await expect(cv.open(order.id, "..\\rozi.db")).rejects.toThrow(/did not make/);
		await expect(cv.open(order.id, "CV - Someone Else.pdf")).rejects.toThrow(/did not make/);
	});

	it("an edit to the CV clears the order's checks", async () => {
		const { cv, orders, order } = await setup();
		await cv.draft(order.id);
		const ticked = orders.check(order.id, "names", true);
		expect(ticked.checklist.items.find((i) => i.id === "names")!.tickedAt).not.toBeNull();
		cv.save(order.id, cv.get(order.id).work);
		expect(orders.get(order.id).checklist.items.every((i) => i.tickedAt === null)).toBe(true);
	});

	it("reads an old CV file, keeps it, and adds its text to the facts", async () => {
		const { cv, order, root } = await setup();
		const r = await cv.addFile(order.id, "old cv.txt", new TextEncoder().encode("Certificate: MS Office from NAVTTC, 2016."));
		expect(r.view.work.source).toContain("--- Old CV (old cv.txt) ---\nCertificate: MS Office from NAVTTC, 2016.");
		expect(existsSync(join(root, "customers", order.id, "old - old cv.txt"))).toBe(true);
		await expect(cv.addFile(order.id, "photo.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).rejects.toThrow(/Images are not read/);
	});

	it("a delivered order's CV cannot change", async () => {
		const { cv, orders, order } = await setup();
		await cv.draft(order.id);
		orders.pay(order.id, 800, "raast");
		for (const i of orders.get(order.id).checklist.items) orders.check(order.id, i.id, true);
		orders.deliver(order.id);
		expect(() => cv.save(order.id, cv.get(order.id).work)).toThrow(/already delivered/);
		await expect(cv.make(order.id)).rejects.toThrow(/already delivered/);
	});

	it("the IPC refuses bad input", () => {
		expect(cvChannels.preview.input.safeParse({ orderId: "x", kind: "photo" }).success).toBe(false);
		expect(cvChannels.save.input.safeParse({ orderId: "x", work: { lang: "fr" } }).success).toBe(false);
		expect(cvChannels.addFile.input.safeParse({ orderId: "x", name: "a.txt", bytes: "text" }).success).toBe(false);
	});
});

describe("CV pages (TASK-077)", () => {
	it("the English CV is one column with the facts, and text is escaped", () => {
		const r = structuredClone(draft.resume);
		r.basics.summary = "<script>alert(1)</script> Hard worker";
		const p = cvPage(r, "en");
		expect(p.size).toEqual({ kind: "a4" });
		expect(p.body).toContain("Accounts assistant");
		expect(p.body).toContain("Bahauddin Zakariya University");
		expect(p.body).toContain("&lt;script&gt;");
		expect(p.body).not.toContain("<script>");
		expect(p.css).not.toMatch(/grid-template-columns|column-count|columns:/);
		const html = buildPage(p, []);
		expect(html).toContain('dir="ltr"');
	});

	it("the Urdu CV and letter are right to left, with Urdu headings, and numbers stay left to right", () => {
		const p = cvPage(urduDraft.resume, "ur");
		const html = buildPage(p, []);
		expect(html).toContain('<html lang="ur" dir="rtl">');
		expect(p.body).toContain("تجربہ");
		expect(p.body).toContain("تعلیم");
		expect(p.body).toContain('<bdi dir="ltr">2019</bdi> – <bdi dir="ltr">2022</bdi>');
		const l = letterPage(urduDraft.letter, urduDraft.resume, "ur", new Date("2026-11-06T10:00:00Z"));
		expect(buildPage(l, [])).toContain('dir="rtl"');
		expect(l.body).toContain("آپ کی مخلص");
	});

	it("the letter has the date, the greeting line and the name", () => {
		const l = letterPage(draft.letter, draft.resume, "en", new Date("2026-11-06T10:00:00Z"));
		expect(l.body).toContain("6 November 2026");
		expect(l.body).toContain("Hiring Manager");
		expect(l.body).toContain("<strong>Ayesha Khan</strong>");
	});
});

describe("CV fact checks (TASK-077)", () => {
	it("finds numbers in English and Urdu digits", () => {
		expect(numbersIn("2019 to 2022, 3.1 CGPA, Rs 2,000")).toEqual(["2019", "2022", "3.1", "2000"]);
		expect(numbersIn("۲۰۱۸ میں")).toEqual(["2018"]);
	});

	it("passes the good drafts in English and Urdu", () => {
		expect(factProblems(draft.resume, draft.letter, FACTS, "en")).toEqual({ gaps: [], facts: [], refused: null });
		expect(factProblems(urduDraft.resume, urduDraft.letter, FACTS, "ur")).toEqual({ gaps: [], facts: [], refused: null });
	});

	it("reads the contact from the facts by code", () => {
		expect(contactFrom(FACTS)).toEqual({ email: "ayesha.khan@example.com", phone: "0300 1234567" });
		expect(contactFrom("no contact")).toEqual({ email: "", phone: "" });
	});

	it("file names are safe", () => {
		expect(safeName("Ayesha / Khan: <CV>")).toBe("Ayesha Khan CV");
		expect(safeName("..\\..\\x")).toBe(".. .. x");
		expect(safeName("عائشہ خان")).toBe("عائشہ خان");
		expect(safeName("***")).toBe("Customer");
	});
});
