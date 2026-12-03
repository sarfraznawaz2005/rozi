import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BLANK, totalMarks, WS_TYPE_INFO, WS_TYPES, WsQuestion, WsWork, type WsFile, type WsLang, type WsType, type WsView } from "@shared/ipc/worksheets";
import type { Order } from "@shared/models";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";
import { pdfPageCount } from "./menus";
import { norm, type TrAi } from "./translation";

/**
 * Worksheets and exam papers (TASK-083). The AI drafts questions and answers; code checks the form of
 * each question, counts the marks, and lays out the paper and the answer key. The answer key says on
 * every page that it is a draft the teacher checks. Code cannot judge if an answer is right: the
 * teacher does (order checklist item "ws-answers").
 */

export class WorksheetError extends Error {}

type Repos = ReturnType<typeof createRepos>;

const LETTERS = ["A", "B", "C", "D"] as const;
const URDU = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;

/** Problems in one question. Used for the AI's reply (repair) and for the owner's edits (blockers). */
export function questionProblems(q: WsQuestion, lang: WsLang, at: string): string[] {
	const p: string[] = [];
	if (!q.text.trim()) return [`${at} has no question text.`];
	if (lang === "ur" && !URDU.test(q.text)) p.push(`${at} is not in Urdu.`);
	if (lang === "en" && !LATIN.test(q.text)) p.push(`${at} is not in English.`);
	if (q.type === "mcq") {
		const opts = q.options.map((o) => o.trim());
		if (opts.length !== 4 || opts.some((o) => !o)) p.push(`${at} needs exactly 4 options.`);
		else if (new Set(opts.map(norm)).size !== 4) p.push(`${at} has the same option twice.`);
		if (!LETTERS.includes(q.answer.trim().toUpperCase() as (typeof LETTERS)[number])) p.push(`${at}: the answer must be one letter, A, B, C or D.`);
	} else if (q.options.some((o) => o.trim())) p.push(`${at} is not multiple choice, so it has no options.`);
	if (q.type === "truefalse" && !/^(true|false)$/i.test(q.answer.trim())) p.push(`${at}: the answer must be True or False.`);
	if (q.type === "blank" && !BLANK.test(q.text)) p.push(`${at} needs a blank: write ____ where the answer goes.`);
	if (!q.answer.trim()) p.push(`${at} has no answer.`);
	return p;
}

const label = (i: number, q: WsQuestion) => `Question ${i + 1} (${WS_TYPE_INFO[q.type].label})`;

export function worksheetProblems(w: WsWork): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!w.topic.trim()) blockers.push("Add the topic.");
	if (!WS_TYPES.some((t) => w.counts[t] > 0)) blockers.push("Ask for at least one question.");
	// Only the topic. Chapter notes may say "homework" (the order request is checked when it is made).
	const refused = refusalText(w.topic);
	if (refused) blockers.push(refused);
	if (!w.questions.length) {
		blockers.push("Write the questions first.");
		return { blockers, checks };
	}
	w.questions.forEach((q, i) => blockers.push(...questionProblems(q, w.lang, label(i, q))));
	for (const t of WS_TYPES) {
		const have = w.questions.filter((q) => q.type === t).length;
		if (have !== w.counts[t]) checks.push(`${WS_TYPE_INFO[t].en}: the teacher asked for ${w.counts[t]}, the paper has ${have}.`);
	}
	const seen = new Map<string, number>();
	w.questions.forEach((q, i) => {
		const k = norm(q.text);
		if (seen.has(k)) checks.push(`Question ${i + 1} is the same as question ${seen.get(k)! + 1}.`);
		else seen.set(k, i);
	});
	if (!w.school.trim()) checks.push("No school name on the paper.");
	checks.push("The answer key is a draft. The teacher checks every question and answer before the paper is used.");
	return { blockers, checks };
}

/* ---------- pages ---------- */

const WORDS = {
	en: { time: "Time", minutes: "minutes", total: "Total marks", name: "Name", roll: "Roll no.", date: "Date", section: "Section", each: (m: number) => `${m} mark${m === 1 ? "" : "s"} each`, true: "True", false: "False", key: "Answer key", draft: "Draft for the teacher. Check every answer before the paper is used.", subject: "Subject", class: "Class" },
	ur: { time: "وقت", minutes: "منٹ", total: "کل نمبر", name: "نام", roll: "رول نمبر", date: "تاریخ", section: "حصہ", each: (m: number) => `ہر سوال ${m} نمبر`, true: "درست", false: "غلط", key: "جوابات", draft: "یہ استاد کے لیے مسودہ ہے۔ پرچہ استعمال کرنے سے پہلے ہر جواب چیک کریں۔", subject: "مضمون", class: "جماعت" },
};
const SECTION_UR = ["الف", "ب", "ج", "د", "ہ"];
const OPTION_UR = ["الف", "ب", "ج", "د"];

const e = escapeHtml;
/** Urdu text: Latin and digit runs keep their own direction. Cut first, then escape each piece. */
const t = (s: string, lang: WsLang) =>
	lang === "ur"
		? s
				.split(/([A-Za-z0-9@+][A-Za-z0-9@+._:/ ,-]*[A-Za-z0-9]|[A-Za-z0-9])/)
				.map((x, i) => (i % 2 ? `<bdi dir="ltr">${e(x)}</bdi>` : e(x)))
				.join("")
		: e(s);
/** The blank as a line to write on. */
const withBlanks = (s: string, lang: WsLang) => t(s, lang).replace(/_{3,}/g, '<span class="blank"></span>');

const CSS = `
.page{padding:40px 48px}
.head{text-align:center;border-bottom:2px solid #111;padding-bottom:8px;margin-bottom:10px}
.school{font-size:20px;font-weight:800}
.sub{font-size:14px;margin-top:2px}
.meta{display:flex;justify-content:space-between;font-size:13px;margin:6px 0 2px}
.who{display:flex;gap:18px;font-size:13px;margin:8px 0 14px}
.who span{flex:1;border-bottom:1px solid #555;padding-bottom:2px}
h2{font-size:15px;margin:16px 0 6px;padding:3px 8px;background:#eee;display:flex;justify-content:space-between}
h2 small{font-weight:400;font-size:12px}
ol{margin:0;padding-inline-start:26px}
li{margin:0 0 9px;font-size:14px;break-inside:avoid}
.opts{display:grid;grid-template-columns:1fr 1fr;gap:2px 24px;margin-top:3px}
.blank{display:inline-block;min-width:120px;border-bottom:1px solid #111;margin:0 4px}
.tf{margin-inline-start:12px;font-weight:600;white-space:nowrap}
.lines{margin-top:4px}
.lines div{border-bottom:1px solid #bbb;height:24px}
.draft{border:2px solid #b45309;color:#92400e;padding:6px 10px;font-size:13px;font-weight:600;margin-bottom:10px}
.ans{white-space:pre-wrap}
`;
const CSS_UR = `
.school{font-size:22px;font-weight:700}
h2{font-size:16px;line-height:2}
li{font-size:15px;margin:0 0 4px}
.lines div{height:30px}
.draft{font-size:14px}
`;

function header(w: WsWork, marks: number, key: boolean): string {
	const W = WORDS[w.lang];
	const sub = [w.subject ? `${W.subject}: ${t(w.subject, w.lang)}` : "", w.grade ? `${W.class}: ${t(w.grade, w.lang)}` : "", t(w.topic, w.lang)].filter(Boolean).join(" · ");
	return `<div class="head">${w.school ? `<div class="school">${t(w.school, w.lang)}</div>` : ""}<div class="sub">${key ? `<b>${W.key}</b> · ` : ""}${sub}</div></div>
<div class="meta"><span>${W.time}: <bdi dir="ltr">${w.minutes}</bdi> ${W.minutes}</span><span>${W.total}: <bdi dir="ltr">${marks}</bdi></span></div>`;
}

/** Sections in type order. Question numbers run on through the paper. */
function sections(w: WsWork) {
	let n = 0;
	return WS_TYPES.map((type) => ({ type, items: w.questions.filter((q) => q.type === type).map((q) => ({ q, n: ++n })) })).filter((s) => s.items.length);
}

export function worksheetPage(w: WsWork): PageInput {
	const W = WORDS[w.lang];
	const marks = totalMarks(w);
	const body = sections(w)
		.map((s, si) => {
			const info = WS_TYPE_INFO[s.type];
			const name = w.lang === "ur" ? `${W.section} ${SECTION_UR[si]}: ${info.ur}` : `${W.section} ${String.fromCharCode(65 + si)}: ${info.en}`;
			const items = s.items
				.map(({ q, n }) => {
					let extra = "";
					if (q.type === "mcq") extra = `<div class="opts">${q.options.map((o, i) => `<span>(${w.lang === "ur" ? OPTION_UR[i] : LETTERS[i]!.toLowerCase()}) ${t(o, w.lang)}</span>`).join("")}</div>`;
					if (q.type === "truefalse") extra = `<span class="tf">${W.true} / ${W.false}</span>`;
					if (q.type === "short" || q.type === "long") extra = `<div class="lines">${"<div></div>".repeat(q.type === "short" ? 3 : 8)}</div>`;
					return `<li value="${n}">${withBlanks(q.text, w.lang)}${extra}</li>`;
				})
				.join("");
			return `<h2><span>${name}</span><small>${W.each(w.marks[s.type])}</small></h2><ol start="${s.items[0]!.n}">${items}</ol>`;
		})
		.join("");
	return {
		lang: w.lang,
		title: `Worksheet - ${w.topic}`,
		size: { kind: "a4" },
		lineHeight: w.lang === "ur" ? 1.9 : 1.45,
		css: CSS + (w.lang === "ur" ? CSS_UR : ""),
		body: `<div class="page">${header(w, marks, false)}<div class="who"><span>${W.name}:</span><span>${W.roll}:</span><span>${W.date}:</span></div>${body}</div>`,
	};
}

/** The answer key. The draft note is at the top and again at the end. */
export function answerKeyPage(w: WsWork): PageInput {
	const W = WORDS[w.lang];
	const answer = (q: WsQuestion) => {
		if (q.type === "mcq") {
			const i = LETTERS.indexOf(q.answer.trim().toUpperCase() as (typeof LETTERS)[number]);
			return `(${w.lang === "ur" ? OPTION_UR[i] : q.answer.trim().toLowerCase()}) ${t(q.options[i] ?? "", w.lang)}`;
		}
		if (q.type === "truefalse") return /^true$/i.test(q.answer.trim()) ? W.true : W.false;
		return `<span class="ans">${t(q.answer, w.lang)}</span>`;
	};
	const body = sections(w)
		.map((s, si) => {
			const info = WS_TYPE_INFO[s.type];
			const name = w.lang === "ur" ? `${W.section} ${SECTION_UR[si]}: ${info.ur}` : `${W.section} ${String.fromCharCode(65 + si)}: ${info.en}`;
			return `<h2><span>${name}</span></h2><ol start="${s.items[0]!.n}">${s.items.map(({ q, n }) => `<li value="${n}">${answer(q)}</li>`).join("")}</ol>`;
		})
		.join("");
	return {
		lang: w.lang,
		title: `Answer key - ${w.topic}`,
		size: { kind: "a4" },
		lineHeight: w.lang === "ur" ? 1.9 : 1.45,
		css: CSS + (w.lang === "ur" ? CSS_UR : ""),
		body: `<div class="page">${header(w, totalMarks(w), true)}<div class="draft">${W.draft}</div>${body}<div class="draft">${W.draft}</div></div>`,
	};
}

/* ---------- the AI call ---------- */

const Reply = z.object({ questions: z.array(WsQuestion).max(150) });
type Reply = z.infer<typeof Reply>;

const SYSTEM = (lang: WsLang) =>
	[
		"You write a worksheet or exam paper for a school teacher in Pakistan. The teacher checks every question and answer.",
		`Write every question, option and answer in ${lang === "ur" ? "Urdu (Urdu script). Numbers may be digits" : "simple English"}.`,
		"Questions must fit the class and the topic. Use the teacher's notes when they are given, and only facts from them or from standard school books.",
		"Types: mcq = one question, exactly 4 different options, answer is the letter A, B, C or D of the right option. blank = a sentence with ____ where the missing word goes, answer = the missing word. truefalse = a statement, answer = True or False. short = a question with a 2-4 line answer, answer = the key points. long = a question with a long answer, answer = the key points a good answer has.",
		"Mix easy and harder questions. Do not repeat a question. Put the right MCQ answer in different letters.",
		"",
		TRUTH_RULES,
		"",
		jsonInstructions(Reply),
	].join("\n");

const FILE_RE = /^(Worksheet|Answer key) - .+\.pdf$/;
type Saved = WsWork & { files: WsFile[] };

export function createWorksheetService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	ai: () => TrAi;
	render: () => { pdf(i: PageInput): Promise<Rendered>; png(i: PageInput, o?: PngOptions): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const busy = new Set<string>();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new WorksheetError("Order not found.");
		if (o.service !== "worksheet") throw new WorksheetError("This order is not a worksheet order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new WorksheetError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its paper cannot change.");
		return o;
	};
	const load = (o: Order) => {
		const row = deps.repos.serviceWork.get(o.id);
		const raw = (row?.data ?? {}) as Partial<Saved>;
		const parsed = WsWork.safeParse(raw);
		const saved: Saved = { ...(parsed.success ? parsed.data : WsWork.parse({})), files: Array.isArray(raw.files) ? raw.files : [] };
		return { saved, madeAt: row?.madeAt ?? null, model: row?.model ?? null };
	};
	const store = (o: Order, saved: Saved, made?: { model: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		const stamp = now().toISOString();
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...(made ? { madeAt: stamp, model: made.model } : {}) });
		else deps.repos.serviceWork.create({ id: o.id, service: "worksheet", data, madeAt: made ? stamp : null, model: made?.model ?? null });
	};
	const view = (orderId: string): WsView => {
		const o = orderOf(orderId);
		const { saved, madeAt, model } = load(o);
		const { files, ...work } = saved;
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, madeAt, model, totalMarks: totalMarks(work), ...worksheetProblems(work), files: dir ? files.filter((f) => existsSync(join(dir, f.name))) : [] };
	};

	return {
		get: view,

		save(orderId: string, work: WsWork): WsView {
			const o = openOrder(orderId);
			const w = WsWork.parse(work);
			store(o, { ...w, files: load(o).saved.files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** Writes the questions still missing for each type (all: every question again). */
		async write(orderId: string, opts: { all?: boolean } = {}, signal?: AbortSignal): Promise<WsView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			if (!saved.topic.trim()) throw new WorksheetError("Add the topic.");
			const refused = refusalText(`${saved.topic}\n${o.request}`);
			if (refused) throw new WorksheetError(refused);
			const keep = opts.all ? [] : saved.questions;
			const want = Object.fromEntries(WS_TYPES.map((t) => [t, Math.max(0, saved.counts[t] - keep.filter((q) => q.type === t).length)])) as Record<WsType, number>;
			if (!WS_TYPES.some((t) => want[t] > 0)) throw new WorksheetError("The paper has every question the teacher asked for. Use Write all again, or ask for more.");
			if (busy.has(o.id)) throw new WorksheetError("Rozi is already writing this paper.");
			busy.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const check = (text: string): Check<Reply> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = Reply.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const qs = r.data.questions;
					const problems: string[] = [];
					for (const t of WS_TYPES) {
						const n = qs.filter((q) => q.type === t).length;
						if (n !== want[t]) problems.push(`Write exactly ${want[t]} questions of type ${t}. Your reply has ${n}.`);
					}
					qs.forEach((q, i) => problems.push(...questionProblems(q, saved.lang, `Question ${i + 1} (${q.type})`)));
					const old = new Set(keep.map((q) => norm(q.text)));
					qs.forEach((q, i) => old.has(norm(q.text)) && problems.push(`Question ${i + 1} is already on the paper. Write a new one.`));
					if (new Set(qs.map((q) => norm(q.text))).size !== qs.length) problems.push("Two of your questions are the same.");
					// No refusal word check on the questions: a paper for a teacher may say "exam" or "homework".
					// The topic, the notes and the order are checked before the AI call.
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const ask = WS_TYPES.filter((t) => want[t] > 0)
					.map((t) => `- ${t}: ${want[t]}`)
					.join("\n");
				const prompt = [
					`Class: ${saved.grade || "not given"}. Subject: ${saved.subject || "not given"}. Topic: ${saved.topic}.`,
					`Write these questions:\n${ask}`,
					keep.length ? `These are already on the paper. Do not repeat them:\n${keep.map((q) => `- ${q.text}`).join("\n")}` : "",
					saved.notes.trim() ? `The teacher's notes:\n<notes>\n${saved.notes.trim()}\n</notes>` : "",
				]
					.filter(Boolean)
					.join("\n\n");
				const r = await ai.generateChecked<Reply>(
					{
						system: SYSTEM(saved.lang),
						prompt,
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not write questions that pass the checks after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: "worksheet.write", customer: true, abortSignal: signal, maxOutputTokens: 12000 },
				);
				const clean = r.value.questions.map((q) => ({ ...q, answer: q.type === "mcq" ? q.answer.trim().toUpperCase() : q.type === "truefalse" ? (/^true$/i.test(q.answer.trim()) ? "True" : "False") : q.answer }));
				const questions = WS_TYPES.flatMap((t) => [...keep.filter((q) => q.type === t), ...clean.filter((q) => q.type === t)]);
				store(o, { ...load(o).saved, questions }, { model });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				busy.delete(o.id);
			}
		},

		async preview(orderId: string): Promise<{ png: string; width: number; height: number }> {
			const { saved } = load(orderOf(orderId));
			if (!saved.questions.length) throw new WorksheetError("Write the questions first.");
			const r = await deps.render().png(worksheetPage(saved));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		async make(orderId: string): Promise<WsView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const { files: _, ...w } = saved;
			const p = worksheetProblems(w);
			if (p.blockers.length) throw new WorksheetError(`Fix these first (${p.blockers.length}): ${p.blockers[0]}`);
			const dir = deps.dirFor(o.id);
			const topic = safeName(w.topic || o.customerName);
			const stamp = now().toISOString();
			const paper = await deps.render().pdf(worksheetPage(w));
			const key = await deps.render().pdf(answerKeyPage(w));
			const made: WsFile[] = [
				{ name: `Worksheet - ${topic}.pdf`, kind: "pdf", bytes: paper.bytes.length, madeAt: stamp, pages: pdfPageCount(paper.bytes) },
				{ name: `Answer key - ${topic}.pdf`, kind: "pdf", bytes: key.bytes.length, madeAt: stamp, pages: pdfPageCount(key.bytes) },
			];
			writeFileSync(join(dir, made[0]!.name), paper.bytes);
			writeFileSync(join(dir, made[1]!.name), key.bytes);
			store(o, { ...saved, files: made });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).saved.files.some((f) => f.name === name)) throw new WorksheetError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new WorksheetError("The file is gone. Make the files again.");
			await deps.openFile?.(path);
		},
	};
}

export type WorksheetService = ReturnType<typeof createWorksheetService>;
