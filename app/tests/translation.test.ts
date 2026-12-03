import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import type { CheckedRequest } from "../src/main/ai/structured";
import { readDocument } from "../src/main/docs/read";
import { createOrders } from "../src/main/orders/orders";
import {
	createTranslationService,
	DEFAULT_GLOSSARY,
	englishNames,
	holdPersonal,
	latinIn,
	partProblems,
	restorePersonal,
	syncParts,
	translationPage,
	TranslationError,
	workProblems,
} from "../src/main/orders/translation";
import { buildPage } from "../src/main/render/page";
import { translationChannels } from "../src/shared/ipc/translation";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const SOURCE = `Notice for the customers of Hussain Electronics, Multan.
From 1 December 2026, the shop opens at 10 am and closes at 9 pm.
Mr. Imran Qureshi is the new manager. Call him at 0300 1234567 or write to imran.q@gmail.com.
A CNIC copy is needed for every installment plan of 25,000 rupees or more.`;

/** A good AI translation of SOURCE, as the AI sees it: personal data as [[KEEP-X]] labels. */
const GOOD = {
	parts: [
		{ n: 1, text: "حسین الیکٹرانکس، ملتان کے گاہکوں کے لیے اطلاع۔", names: [{ from: "Hussain Electronics", to: "حسین الیکٹرانکس" }, { from: "Multan", to: "ملتان" }] },
		{ n: 2, text: "1 دسمبر 2026 سے دکان صبح 10 بجے کھلے گی اور رات 9 بجے بند ہوگی۔", names: [] },
		{ n: 3, text: "عمران قریشی نئے مینیجر ہیں۔ انہیں [[KEEP-A]] پر کال کریں یا [[KEEP-B]] پر لکھیں۔", names: [{ from: "Imran Qureshi", to: "عمران قریشی" }] },
		{ n: 4, text: "25,000 روپے یا اس سے زیادہ کے ہر قسط پلان کے لیے شناختی کارڈ کی کاپی ضروری ہے۔", names: [{ from: "CNIC", to: "شناختی کارڈ" }] },
	],
};

/** The same, with two planted errors: 10 am became 11, and Imran Qureshi is cut to "Imran" and left off the names list. */
const PLANTED = {
	parts: [
		GOOD.parts[0],
		{ n: 2, text: "1 دسمبر 2026 سے دکان صبح 11 بجے کھلے گی اور رات 9 بجے بند ہوگی۔", names: [] },
		{ n: 3, text: "عمران نئے مینیجر ہیں۔ انہیں [[KEEP-A]] پر کال کریں یا [[KEEP-B]] پر لکھیں۔", names: [] },
		GOOD.parts[3],
	],
};

const BACK = {
	parts: [
		{ n: 1, text: "Notice for the customers of Hussain Electronics, Multan." },
		{ n: 2, text: "From 1 December 2026 the shop will open at 10 in the morning and close at 9 at night." },
		{ n: 3, text: "Imran Qureshi is the new manager. Call him at [[KEEP-A]] or write at [[KEEP-B]]." },
		{ n: 4, text: "For every installment plan of 25,000 rupees or more, a copy of the CNIC is needed." },
	],
};

type Seen = { purpose: string; system: string; prompt: string; customer: boolean; problems: string[][] };

/** A fake AI: replies come one by one from a queue per purpose, and each goes through the real check. */
function fakeAi(queues: Record<string, unknown[]>) {
	const seen: Seen[] = [];
	return {
		seen,
		ai: () => ({
			describeSlot: () => ({ providerName: "Fake", kind: "ollama", modelId: "fake-model" }),
			async generateChecked<T>(req: CheckedRequest<T>, ctx: { purpose: string; customer?: boolean }) {
				const s: Seen = { purpose: ctx.purpose, system: req.system, prompt: req.prompt, customer: !!ctx.customer, problems: [] };
				seen.push(s);
				const q = queues[ctx.purpose] ?? [];
				for (let i = 1; q.length; i++) {
					const c = await req.check({ text: JSON.stringify(q.shift()) } as never, i);
					if (c.ok) return { value: c.value, attempts: i, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: undefined };
					s.problems.push(c.problems);
				}
				throw new Error(`no good reply: ${s.problems.at(-1)?.[0]}`);
			},
		}),
	};
}

async function setup(queues: Record<string, unknown[]> = { "translation.draft": [GOOD], "translation.back": [BACK] }, request = "Translate the shop notice into Urdu.") {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi(queues);
	const rendered: { kind: string; lang: string; body: string }[] = [];
	const tr = createTranslationService({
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
	});
	const order = orders.create({ customerName: "Hussain Electronics", customerContact: null, service: "translation", request, pricePkr: 1500 });
	return { tr, orders, order, fake, rendered, root, repos };
}

describe("translation checks (TASK-078)", () => {
	it("finds names in English text, but not sentence-start words, titles or months", () => {
		expect(englishNames(SOURCE)).toEqual(["Hussain Electronics", "Multan", "Imran Qureshi", "CNIC"]);
		expect(englishNames("Please come on Monday. Ali Raza and Ali Raza's brother will help.")).toEqual(["Ali Raza", "Ali Raza's"]);
		expect(englishNames("Shop is closed.")).toEqual([]);
	});

	it("finds English words inside Urdu text", () => {
		expect(latinIn("میں Excel اور QuickBooks جانتا ہوں۔")).toEqual(["Excel", "QuickBooks"]);
	});

	it("keeps phones, CNIC and emails away from the AI and puts them back", () => {
		const h = holdPersonal("Call 0300 1234567 or ۰۳۰۰۱۲۳۴۵۶۷, CNIC 36302-1234567-2, imran.q@gmail.com. Again 0300 1234567.");
		expect(h.text).toBe("Call [[KEEP-A]] or [[KEEP-B]], CNIC [[KEEP-C]], [[KEEP-D]]. Again [[KEEP-A]].");
		expect(h.held).toEqual(["0300 1234567", "۰۳۰۰۱۲۳۴۵۶۷", "36302-1234567-2", "imran.q@gmail.com"]);
		expect(restorePersonal(h.text, h.held)).toBe("Call 0300 1234567 or ۰۳۰۰۱۲۳۴۵۶۷, CNIC 36302-1234567-2, imran.q@gmail.com. Again 0300 1234567.");
	});

	it("passes a good translation", () => {
		const held = holdPersonal(SOURCE.split("\n")[2]!).text;
		for (const [i, line] of SOURCE.split("\n").entries()) {
			const p = partProblems({ source: i === 2 ? held : line, target: GOOD.parts[i]!.text, names: GOOD.parts[i]!.names }, "en-ur", DEFAULT_GLOSSARY, `Part ${i + 1}`);
			expect(p, `line ${i + 1}`).toEqual({ fix: [], check: [] });
		}
	});

	it("catches a planted number error and a planted name error", () => {
		const lines = SOURCE.split("\n");
		const n = partProblems({ source: lines[1]!, target: PLANTED.parts[1]!.text, names: [] }, "en-ur", DEFAULT_GLOSSARY, "Part 2");
		expect(n.check).toEqual(["Part 2: the number(s) 10 of the original are not in the translation.", "Part 2: the number(s) 11 are in the translation but not in the original."]);
		const nm = partProblems({ source: holdPersonal(lines[2]!).text, target: PLANTED.parts[2]!.text, names: [] }, "en-ur", DEFAULT_GLOSSARY, "Part 3");
		expect(nm.check).toEqual(['Part 3: the name "Imran Qureshi" is not in the names list. List it with the way the translation writes it.']);
		// A listed name that is not written in the text is caught too.
		const listed = partProblems({ source: lines[2]!, target: PLANTED.parts[2]!.text.replace("[[KEEP-A]]", "0300 1234567").replace("[[KEEP-B]]", "imran.q@gmail.com"), names: [{ from: "Imran Qureshi", to: "عمران قریشی" }] }, "en-ur", DEFAULT_GLOSSARY, "Line 3");
		expect(listed.check).toEqual(['Line 3: the name "Imran Qureshi" should be written "عمران قریشی", but "عمران قریشی" is not in the translation.']);
	});

	it("catches a lost personal-data label, a label from the data filter, a glossary miss, and Urdu digits count as digits", () => {
		const p = partProblems({ source: "Call [[KEEP-A]] about the CNIC.", target: "[PHONE] پر کال کریں۔", names: [] }, "en-ur", DEFAULT_GLOSSARY, "Part 1");
		expect(p.fix).toEqual(["Part 1: personal data was hidden from the AI here ([PHONE]). Type the real text in by hand.", "Part 1: the label(s) [[KEEP-A]] must stay in the translation exactly as written."]);
		expect(p.check).toEqual(['Part 1: the name "CNIC" is not in the names list. List it with the way the translation writes it.', 'Part 1: the glossary says "CNIC" is "شناختی کارڈ". Use it.']);
		expect(partProblems({ source: "Rs 2,500 on 5 May", target: "۵ مئی کو ۲۵۰۰ روپے", names: [] }, "en-ur", [], "x")).toEqual({ fix: [], check: [] });
	});

	it("Urdu to English: English words in the original must stay, and a planted number error is caught", () => {
		const src = "میں Excel اور QuickBooks جانتا ہوں۔ میری تنخواہ 40000 روپے ہے۔";
		expect(partProblems({ source: src, target: "I know Excel and QuickBooks. My salary is 40000 rupees.", names: [] }, "ur-en", DEFAULT_GLOSSARY, "x")).toEqual({ fix: [], check: [] });
		const bad = partProblems({ source: src, target: "I know Excel. My salary is 45000 rupees.", names: [] }, "ur-en", DEFAULT_GLOSSARY, "x");
		expect(bad.check).toEqual(["x: the number(s) 40000 of the original are not in the translation.", "x: the number(s) 45000 are in the translation but not in the original.", 'x: "QuickBooks" is in the original but not in the translation.']);
	});

	it("names written two ways and a back-translation with other numbers are listed for the owner", () => {
		const parts = [
			{ source: "Ali Raza works here.", target: "علی رضا یہاں کام کرتے ہیں۔", names: [{ from: "Ali Raza", to: "علی رضا" }], back: "Ali Raza works here.", backOf: "علی رضا یہاں کام کرتے ہیں۔" },
			{ source: "Ali Raza has 3 shops.", target: "علی رضا کی 3 دکانیں ہیں۔ عالی رضا", names: [{ from: "Ali Raza", to: "عالی رضا" }], back: "Ali Raza has 4 shops.", backOf: "علی رضا کی 3 دکانیں ہیں۔ عالی رضا" },
		];
		const w = workProblems(parts, "en-ur", []);
		const card = workProblems([{ source: "Bring a CNIC copy.", target: "شناختی کارڈ کی کاپی لائیں۔", names: [{ from: "CNIC", to: "شناختی کارڈ" }], back: "Bring a copy of the identity card.", backOf: "شناختی کارڈ کی کاپی لائیں۔" }], "en-ur", DEFAULT_GLOSSARY);
		expect(card.checks).toEqual([]);
		expect(w.blockers).toEqual([]);
		expect(w.checks).toEqual(["Line 2: the back-translation has other numbers (3, 4). Read this line again.", 'The name "Ali Raza" is written in 2 ways: علی رضا, عالی رضا. Use one.']);
	});

	it("keeps a line's translation when the original changes in another line", () => {
		const old = [{ source: "One.", target: "ایک۔", names: [], back: "", backOf: "" }, { source: "Two.", target: "دو۔", names: [], back: "", backOf: "" }];
		const parts = syncParts("Zero.\nOne.\n\nTwo.", old);
		expect(parts.map((p) => [p.source, p.target])).toEqual([["Zero.", ""], ["One.", "ایک۔"], ["Two.", "دو۔"]]);
		expect(() => syncParts("x".repeat(4001), [])).toThrow(/too long/);
	});

	it("the Urdu page is right to left, numbers stay left to right, the note says it is not certified, and text is escaped", () => {
		const page = translationPage([{ source: "", target: "دکان 10 بجے <b>کھلے</b> گی & Co", names: [], back: "", backOf: "" }], "اطلاع", "en-ur");
		expect(page.lang).toBe("ur");
		expect(page.body).toContain('<bdi dir="ltr">10</bdi>');
		expect(translationPage([{ source: "", target: "25,000 روپے", names: [], back: "", backOf: "" }], "", "en-ur").body).toContain('<bdi dir="ltr">25,000</bdi>');
		expect(page.body).not.toContain("<b>");
		expect(page.body).toContain("&lt;<bdi");
		expect(page.body).toContain('&amp; <bdi dir="ltr">Co</bdi>');
		expect(page.body).toContain("یہ تصدیق شدہ یا قانونی ترجمہ نہیں ہے");
		expect(buildPage(page, [])).toContain('dir="rtl"');
		expect(translationPage([{ source: "", target: "Hello", names: [], back: "", backOf: "" }], "", "ur-en").body).toContain("It is not a certified or legal translation.");
	});

	it("the channels exist", () => {
		expect(Object.values(translationChannels).map((c) => c.name)).toContain("translation:translate");
	});
});

describe("translation service (TASK-078)", () => {
	it("cuts the order's text into lines after the owner pastes the original", async () => {
		const { tr, order } = await setup();
		const v0 = tr.get(order.id);
		expect(v0.work.parts).toEqual([]);
		expect(v0.blockers).toEqual(["Add the original text first."]);
		const v = tr.save(order.id, { ...v0.work, source: SOURCE });
		expect(v.work.parts.map((p) => p.source)).toEqual(SOURCE.split("\n"));
		expect(v.blockers[0]).toBe("Line 1 is not translated yet.");
	});

	it("sends a planted error back for repair, keeps personal data from the AI, and back-translates", async () => {
		const { tr, order, fake } = await setup({ "translation.draft": [PLANTED, GOOD], "translation.back": [BACK] });
		tr.save(order.id, { direction: "en-ur", title: "", source: SOURCE, parts: [] });
		const v = await tr.translate(order.id);
		const draft = fake.seen.find((s) => s.purpose === "translation.draft")!;
		expect(draft.customer).toBe(true);
		expect(draft.problems).toHaveLength(1);
		expect(draft.problems[0]).toEqual([
			"Part 2: the number(s) 10 of the original are not in the translation.",
			"Part 2: the number(s) 11 are in the translation but not in the original.",
			'Part 3: the name "Imran Qureshi" is not in the names list. List it with the way the translation writes it.',
		]);
		for (const s of fake.seen) {
			expect(s.prompt).not.toContain("1234567");
			expect(s.prompt).not.toContain("gmail");
			expect(s.customer).toBe(true);
		}
		expect(draft.prompt).toContain("[[KEEP-A]]");
		expect(draft.system).toContain("CNIC = شناختی کارڈ");
		expect(v.work.parts[2]!.target).toBe("عمران قریشی نئے مینیجر ہیں۔ انہیں 0300 1234567 پر کال کریں یا imran.q@gmail.com پر لکھیں۔");
		expect(v.work.parts[2]!.back).toBe("Imran Qureshi is the new manager. Call him at 0300 1234567 or write at imran.q@gmail.com.");
		expect(v.blockers).toEqual([]);
		expect(v.checks).toEqual([]);
		expect(v.model).toBe("fake-model");
	});

	it("a planted error in the owner's edit is listed, and the back-translation is marked old", async () => {
		const { tr, order } = await setup();
		tr.save(order.id, { direction: "en-ur", title: "", source: SOURCE, parts: [] });
		const v = await tr.translate(order.id);
		const parts = v.work.parts.map((p, i) => (i === 3 ? { ...p, target: p.target.replace("25,000", "2,500") } : p));
		const e = tr.save(order.id, { ...v.work, parts });
		expect(e.checks).toEqual([
			"Line 4: the number(s) 25000 of the original are not in the translation.",
			"Line 4: the number(s) 2500 are in the translation but not in the original.",
			"Line 4: the back-translation is old. Make it again after your edits.",
		]);
		expect(e.blockers).toEqual([]);
	});

	it("refuses legal translation before any AI call", async () => {
		const { tr, order, fake } = await setup();
		tr.save(order.id, { direction: "en-ur", title: "", source: "Please translate my court papers for the legal case.\nCase number 1234.", parts: [] });
		await expect(tr.translate(order.id)).rejects.toThrow(/legal or certified translation/);
		expect(fake.seen).toHaveLength(0);
	});

	it("a document that says homework or assignment is not refused; a title that asks for homework is", async () => {
		const reply = { parts: [{ n: 1, text: "امتحان سے پہلے اپنا ہوم ورک کریں۔", names: [] }] };
		const { tr, order } = await setup({ "translation.draft": [reply], "translation.back": [{ parts: [{ n: 1, text: "Do your homework before the exam." }] }] });
		tr.save(order.id, { direction: "en-ur", title: "School notice", source: "Do your homework before the exam.", parts: [] });
		const v = await tr.translate(order.id);
		expect(v.blockers).toEqual([]);
		tr.save(order.id, { ...v.work, title: "Do my homework" });
		expect(tr.get(order.id).blockers).toEqual([]);
		await expect(tr.translate(order.id, { all: true })).rejects.toThrow(/school or university work/);
	});

	it("an AI that keeps the planted error fails after the tries, and nothing is saved", async () => {
		const { tr, order } = await setup({ "translation.draft": [PLANTED, PLANTED, PLANTED], "translation.back": [] });
		tr.save(order.id, { direction: "en-ur", title: "", source: SOURCE, parts: [] });
		await expect(tr.translate(order.id)).rejects.toThrow(/no good reply/);
		expect(tr.get(order.id).work.parts.every((p) => !p.target)).toBe(true);
	});

	it("makes the PDF and Word files only when nothing blocks them", async () => {
		const { tr, order, rendered, root } = await setup();
		tr.save(order.id, { direction: "en-ur", title: "Shop notice", source: SOURCE, parts: [] });
		await expect(tr.make(order.id)).rejects.toThrow(/Fix these first \(4\): Line 1 is not translated yet\./);
		const v = await tr.translate(order.id);
		const gap = tr.save(order.id, { ...v.work, parts: v.work.parts.map((p, i) => (i === 0 ? { ...p, target: `${p.target} [ADD: unclear word]` } : p)) });
		expect(gap.blockers).toEqual(["Line 1: fill the gap [ADD: unclear word]."]);
		await expect(tr.make(order.id)).rejects.toThrow(/fill the gap/);
		tr.save(order.id, v.work);
		const m = await tr.make(order.id);
		expect(m.files.map((f) => f.name)).toEqual(["Translation - Shop notice.pdf", "Translation - Shop notice.docx"]);
		expect(rendered.at(-1)!.lang).toBe("ur");
		expect(rendered.at(-1)!.body).toContain("عمران قریشی");
		for (const f of m.files) expect(existsSync(join(root, "customers", order.id, f.name))).toBe(true);
		expect(readFileSync(join(root, "customers", order.id, "Translation - Shop notice.docx")).subarray(0, 2).toString()).toBe("PK");
		await expect(tr.open(order.id, "../rozi.db")).rejects.toThrow(TranslationError);
	});

	it("the app glossary is saved, deduped, and used in the checks", async () => {
		const { tr, order, repos, fake } = await setup();
		expect(tr.glossary()).toEqual(DEFAULT_GLOSSARY);
		const g = tr.saveGlossary([{ en: "Hussain Electronics", ur: "حسین الیکٹرونکس" }, { en: "hussain electronics", ur: "x" }]);
		expect(g).toEqual([{ en: "Hussain Electronics", ur: "حسین الیکٹرونکس" }]);
		expect(repos.settings.get("translation.glossary")).toEqual(g);
		tr.save(order.id, { direction: "en-ur", title: "", source: SOURCE, parts: [] });
		// GOOD writes الیکٹرانکس, the glossary says الیکٹرونکس: the AI is asked to fix it.
		await expect(tr.translate(order.id)).rejects.toThrow(/no good reply/);
		expect(fake.seen[0]!.system).toContain("Hussain Electronics = حسین الیکٹرونکس");
		expect(fake.seen[0]!.problems[0]).toContain('Part 1: the glossary says "Hussain Electronics" is "حسین الیکٹرونکس". Use it.');
	});

	it("reads an original from a text file and keeps it in the order's folder", async () => {
		const { tr, order, root } = await setup();
		const r = await tr.addFile(order.id, "notice.txt", new TextEncoder().encode(SOURCE));
		expect(r.view.work.parts).toHaveLength(4);
		const f = join(root, "customers", order.id, "original - notice.txt");
		expect(existsSync(f)).toBe(true);
		expect(readFileSync(f, "utf8")).toBe(SOURCE);
	});

	it("only works on open translation orders", async () => {
		const { tr, orders, order } = await setup();
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => tr.get(cv.id)).toThrow(/not a translation order/);
		orders.cancel(order.id);
		expect(() => tr.save(order.id, { direction: "en-ur", title: "", source: "Hi.", parts: [] })).toThrow(/cancelled/);
	});
});
