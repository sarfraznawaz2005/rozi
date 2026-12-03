import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PS_MIN_WORDS, PsWork, wordCount, type PsFile, type PsView } from "@shared/ipc/statements";
import type { Order } from "@shared/models";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import { writeDocx, type DocBlock } from "../docs/write";
import { escapeHtml, type PageInput } from "../render/page";
import type { Rendered } from "../render/render";
import { numbersIn, safeName } from "./cv";
import { englishNames, holdPersonal, norm, restorePersonal, type TrAi } from "./translation";

/**
 * Personal statement editing (TASK-088). The AI edits the student's own draft: grammar, flow, order and
 * length. It may not add facts. Code checks the edit against the draft, both ways:
 * - new: a number, a name, or a claim word (award, president, published ...) that the draft does not have.
 *   In an AI reply this goes back for repair; in the owner's text it is shown as a check.
 * - lost: a number or a name of the draft that the edit dropped (shown; cutting for length can do this).
 * Known limit: code cannot see a new claim with no number, name or claim word ("I am a natural leader"
 * when the draft did not say it). The owner and the student read the edit; the order checklist asks for it.
 */

export class StatementError extends Error {}

type Repos = ReturnType<typeof createRepos>;

const GAP = /\[ADD:[^\]]*\]/gi;
const KEEP = /\[\[KEEP-[A-Z]+\]\]/g;

/** Words that make a claim about the student. A claim word in the edit must be in the draft too. */
const CLAIMS: [string, RegExp][] = [
	["award", /\baward/i],
	["prize", /\bprize/i],
	["won / winner", /\bwon\b|\bwinn/i],
	["medal", /\bmedal/i],
	["scholarship", /\bscholarship/i],
	["first / top position", /\b(first|1st|top)\s+position\b|\btopper/i],
	["distinction", /\bdistinction/i],
	["honours", /\bhonou?rs\b/i],
	["published", /\bpublish|\bpublication|\bjournal/i],
	["patent", /\bpatent/i],
	["president", /\bpresident|\bchair(man|person|ed)?\b/i],
	["captain", /\bcaptain/i],
	["head boy / head girl / prefect", /\bhead\s+(boy|girl)\b|\bprefect/i],
	["founded", /\bfound(ed|er|ing)\b|\bco-?found|\bstarted my own/i],
	["led / leader", /\bled\b|\blead|\bmanag|\bsupervis/i],
	["internship", /\bintern\b|\binterns\b|\binternship/i],
	["volunteer", /\bvolunteer/i],
	["research", /\bresearch/i],
	["certificate", /\bcertifi/i],
	["fluent", /\bfluent/i],
];

const NUMBER_WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const has = (text: string, name: string) => ` ${norm(text)} `.includes(` ${norm(name)} `);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

/** What the edit has that the draft does not (`added`), and what the draft has that the edit lost (`lost`). */
export function factDiff(source: string, edited: string): { added: string[]; lost: string[] } {
	const clean = (s: string) => s.replace(KEEP, " ").replace(GAP, " ");
	const src = clean(source);
	const out = clean(edited);
	const added: string[] = [];
	const lost: string[] = [];
	const srcNums = new Set(numbersIn(src));
	const outNums = new Set(numbersIn(out));
	for (const n of uniq(numbersIn(out))) if (!srcNums.has(n)) added.push(`the number ${n}`);
	// A number written as a word ("1" -> "one") is not lost.
	for (const n of uniq(numbersIn(src))) if (!outNums.has(n) && !(NUMBER_WORDS[Number(n)] && new RegExp(`\\b${NUMBER_WORDS[Number(n)]}\\b`, "i").test(out))) lost.push(`the number ${n}`);
	for (const name of englishNames(out)) if (!has(src, name)) added.push(`the name "${name}"`);
	// A name with a small word added ("BS Computer Science" -> "BS in Computer Science") is not lost.
	for (const name of englishNames(src)) if (!has(out, name) && !norm(name).split(" ").every((w) => has(out, w))) lost.push(`the name "${name}"`);
	for (const [word, re] of CLAIMS) if (re.test(out) && !re.test(src)) added.push(`the claim word "${word}"`);
	const ks = uniq([...source.matchAll(KEEP)].map((m) => m[0]));
	for (const k of ks) if (!edited.includes(k)) lost.push(`the label ${k}`);
	return { added, lost };
}

/** Problems for the AI's edit. Each one goes back to the AI. */
export function editProblems(source: string, edited: string, wordLimit: number | null): string[] {
	const p: string[] = [];
	const { added, lost } = factDiff(source, edited);
	for (const a of added) p.push(`The edit adds ${a}, which is not in the student's draft. Remove it. Use only the student's facts.`);
	for (const l of lost.filter((x) => x.startsWith("the label"))) p.push(`Keep ${l} exactly as it is.`);
	if (wordLimit && wordCount(edited) > wordLimit) p.push(`The edit has ${wordCount(edited)} words. The limit is ${wordLimit}. Cut words, not facts.`);
	if (wordCount(edited) < Math.min(80, wordCount(source) / 3)) p.push("The edit is far shorter than the draft. Edit the draft; do not summarise it.");
	return p;
}

export function statementProblems(w: PsWork): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	const n = wordCount(w.source);
	if (!w.source.trim()) return { blockers: ["Paste the student's own draft first."], checks };
	if (n < PS_MIN_WORDS) blockers.push(`The draft has ${n} words. Rozi edits the student's own text and does not write it. Ask the student for a first draft of at least ${PS_MIN_WORDS} words.`);
	// Only what the customer asks for. A true draft may say "my thesis" or "coursework" (the order request is checked when it is made).
	const refused = refusalText(w.purpose);
	if (refused) blockers.push(refused);
	if (!w.edited.trim()) {
		blockers.push("Edit the draft first.");
		return { blockers, checks };
	}
	if (w.editedFrom.trim() !== w.source.trim()) blockers.push("The draft changed after the edit. Edit it again, or put the old draft back.");
	for (const g of w.edited.match(GAP) ?? []) blockers.push(`Fill or remove the gap ${g}.`);
	const { added, lost } = factDiff(w.source, w.edited);
	for (const a of added) checks.push(`The edit has ${a}, but the draft does not. Ask the student. Remove it if it is not true.`);
	for (const l of lost) checks.push(`The draft has ${l}, but the edit does not. Check that nothing important was cut.`);
	if (w.wordLimit && wordCount(w.edited) > w.wordLimit) checks.push(`The edit has ${wordCount(w.edited)} words. The limit is ${w.wordLimit}.`);
	checks.push("Read the edit with the student. Every fact must be theirs and true.");
	return { blockers, checks };
}

/* ---------- files ---------- */

const paragraphs = (s: string) =>
	s
		.split(/\n\s*\n/)
		.map((p) => p.replace(/\s*\n\s*/g, " ").trim())
		.filter(Boolean);

export function statementPage(w: PsWork, name: string): PageInput {
	const body = `<div class="page">${w.purpose ? `<div class="for">${escapeHtml(name)} · ${escapeHtml(w.purpose)}</div>` : ""}${paragraphs(w.edited)
		.map((p) => `<p>${escapeHtml(p)}</p>`)
		.join("\n")}</div>`;
	return {
		lang: "en",
		title: `Personal statement - ${name}`,
		size: { kind: "a4" },
		lineHeight: 1.6,
		css: ".page{padding:64px 72px}.for{font-size:12px;color:#666;margin-bottom:22px}p{margin:0 0 14px;font-size:15px;text-align:justify}",
		body,
	};
}

export function statementDocx(w: PsWork, name: string): Promise<Buffer> {
	const blocks: DocBlock[] = paragraphs(w.edited).map((p) => ({ type: "paragraph", text: p }));
	return writeDocx({ title: `Personal statement - ${name}`, lang: "en", blocks });
}

/* ---------- the AI call ---------- */

const Reply = z.object({ edited: z.string().trim().min(1).max(40_000), changes: z.array(z.string().trim().min(1).max(300)).max(30).default([]) });
type Reply = z.infer<typeof Reply>;

const SYSTEM = (limit: number | null) =>
	[
		"You are an editor of personal statements for university, scholarship and job applications.",
		"You edit the student's own draft. You never write new content for them.",
		"Fix grammar, spelling and unclear sentences. Improve the order of paragraphs and the flow. Keep the student's voice and first person.",
		limit ? `Make it ${limit} words or fewer. Cut repeated or weak words, never facts.` : "Keep about the same length.",
		"Do not add any fact: no new number, grade, year, name, school, company, award, position, role, skill, activity or result. Do not make a claim stronger than the draft does (helped is not led).",
		"Keep every label like [[KEEP-A]] exactly as it is. Rozi puts personal data back there.",
		"Paragraphs: separate them with one empty line. No title, no greeting, no notes in the text.",
		"In `changes`, list what you changed in short plain lines (at most 10), for the student to read.",
		"",
		TRUTH_RULES,
		"",
		jsonInstructions(Reply),
	].join("\n");

const FILE_RE = /^Personal statement - .+\.(pdf|docx)$/;
type Saved = PsWork & { files: PsFile[] };

export function createStatementService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	ai: () => TrAi;
	render: () => { pdf(i: PageInput): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const busy = new Set<string>();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new StatementError("Order not found.");
		if (o.service !== "personal-statement") throw new StatementError("This order is not a personal statement order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new StatementError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its statement cannot change.");
		return o;
	};
	const load = (o: Order) => {
		const row = deps.repos.serviceWork.get(o.id);
		const raw = (row?.data ?? {}) as Partial<Saved>;
		const parsed = PsWork.safeParse(raw);
		const saved: Saved = { ...(parsed.success ? parsed.data : PsWork.parse({})), files: Array.isArray(raw.files) ? raw.files : [] };
		return { saved, madeAt: row?.madeAt ?? null, model: row?.model ?? null };
	};
	const store = (o: Order, saved: Saved, made?: { model: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		const stamp = now().toISOString();
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...(made ? { madeAt: stamp, model: made.model } : {}) });
		else deps.repos.serviceWork.create({ id: o.id, service: "personal-statement", data, madeAt: made ? stamp : null, model: made?.model ?? null });
	};
	const view = (orderId: string): PsView => {
		const o = orderOf(orderId);
		const { saved, madeAt, model } = load(o);
		const { files, ...work } = saved;
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return {
			orderId: o.id,
			work,
			madeAt,
			model,
			...statementProblems(work),
			words: { source: wordCount(work.source), edited: wordCount(work.edited) },
			files: dir ? files.filter((f) => existsSync(join(dir, f.name))) : [],
		};
	};

	return {
		get: view,

		save(orderId: string, work: PsWork): PsView {
			const o = openOrder(orderId);
			const w = PsWork.parse(work);
			const { saved } = load(o);
			// editedFrom and changes come from the AI step only.
			store(o, { ...saved, purpose: w.purpose, wordLimit: w.wordLimit, source: w.source, edited: w.edited.replace(/\r/g, "") });
			deps.workChanged(o.id);
			return view(o.id);
		},

		async edit(orderId: string, signal?: AbortSignal): Promise<PsView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const pre = statementProblems({ ...saved, edited: "x", editedFrom: saved.source }).blockers;
			if (pre.length) throw new StatementError(pre[0]!);
			if (busy.has(o.id)) throw new StatementError("Rozi is already editing this statement.");
			busy.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const { text: draft, held } = holdPersonal(saved.source);
				const check = (text: string): Check<Reply> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = Reply.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const problems = editProblems(draft, r.data.edited, saved.wordLimit);
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const r = await ai.generateChecked<Reply>(
					{
						system: SYSTEM(saved.wordLimit),
						prompt: `${saved.purpose ? `The statement is for: ${saved.purpose}\n` : ""}Edit this draft.\n<draft>\n${draft}\n</draft>`,
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not make an edit that keeps the student's facts after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: "statement.edit", customer: true, abortSignal: signal, maxOutputTokens: 8000 },
				);
				const edited = restorePersonal(r.value.edited, held).replace(/\r/g, "");
				store(o, { ...load(o).saved, edited, changes: r.value.changes.map((c) => restorePersonal(c, held)), editedFrom: saved.source }, { model });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				busy.delete(o.id);
			}
		},

		async make(orderId: string): Promise<PsView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const { files: _, ...w } = saved;
			const p = statementProblems(w);
			if (p.blockers.length) throw new StatementError(p.blockers[0]!);
			const dir = deps.dirFor(o.id);
			const who = safeName(o.customerName);
			const stamp = now().toISOString();
			const pdf = await deps.render().pdf(statementPage(w, o.customerName));
			const docx = await statementDocx(w, o.customerName);
			const made: PsFile[] = [
				{ name: `Personal statement - ${who}.docx`, kind: "docx", bytes: docx.length, madeAt: stamp },
				{ name: `Personal statement - ${who}.pdf`, kind: "pdf", bytes: pdf.bytes.length, madeAt: stamp },
			];
			writeFileSync(join(dir, made[0]!.name), docx);
			writeFileSync(join(dir, made[1]!.name), pdf.bytes);
			store(o, { ...saved, files: made });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).saved.files.some((f) => f.name === name)) throw new StatementError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new StatementError("The file is gone. Make the files again.");
			await deps.openFile?.(path);
		},
	};
}

export type StatementService = ReturnType<typeof createStatementService>;
