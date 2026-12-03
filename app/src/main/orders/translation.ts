import { existsSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import {
	Glossary,
	TR_PART_MAX,
	TR_PARTS_MAX,
	TR_SOURCE_MAX,
	TrName,
	TrWork,
	type GlossaryEntry,
	type TrDirection,
	type TrFile,
	type TrPart,
	type TrView,
} from "@shared/ipc/translation";
import type { Order, ServiceWork } from "@shared/models";
import { refusalText, screenRequest, TRUTH_RULES } from "@shared/orders/rules";
import type { AiService } from "../ai/service";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import type { ReadDoc } from "../docs/read";
import { writeDocx, type DocBlock } from "../docs/write";
import { pakistanIdSpans } from "../privacy/pii";
import { escapeHtml, type PageInput } from "../render/page";
import { numbersIn, safeName } from "./cv";

/**
 * English-Urdu translation service (TASK-078, PLAN "How each service works": an app glossary, code
 * checks on numbers and names, a back-translation check, cloud models by default, the owner proofreads).
 *
 * Code, not the AI, holds the checks:
 * - Each part (one line of the original) must have the same numbers as the original.
 * - Every name code finds in the original must be in the part's name list, and each listed name must
 *   be in the translation. The same name must be written the same way in every part.
 * - Glossary terms in the original must use the glossary words.
 * - CNIC, phone numbers and emails never go to the AI. Code puts [[KEEP-A]] labels in their place and
 *   puts the real text back after. A label that is lost or changed is a problem.
 * - The back-translation must have the same numbers as the original.
 * The AI's own draft must pass these checks (else it is sent back for repair). The owner's edits are
 * checked again, and anything code finds is listed for the owner.
 * Refused work (legal or certified translation, TASK-075) is refused before any AI call.
 */

export class TranslationError extends Error {}

type Repos = ReturnType<typeof createRepos>;
export type TrAi = Pick<AiService, "generateChecked" | "describeSlot">;
type Rendered = { bytes: Buffer; width: number; height: number };

export const GLOSSARY_KEY = "translation.glossary";

/** The first glossary. The owner can change it. Common terms in Pakistan papers and letters. */
export const DEFAULT_GLOSSARY: GlossaryEntry[] = [
	{ en: "CNIC", ur: "شناختی کارڈ" },
	{ en: "Union Council", ur: "یونین کونسل" },
	{ en: "Matric", ur: "میٹرک" },
	{ en: "Intermediate", ur: "انٹرمیڈیٹ" },
	{ en: "Principal", ur: "پرنسپل" },
	{ en: "Headmaster", ur: "ہیڈ ماسٹر" },
	{ en: "Deputy Commissioner", ur: "ڈپٹی کمشنر" },
	{ en: "rupees", ur: "روپے" },
];

const fromLang = (d: TrDirection) => (d === "en-ur" ? "en" : "ur");
const toLang = (d: TrDirection) => (d === "en-ur" ? "ur" : "en");

/* ---------- text helpers ---------- */

/** Lower case, letters and digits only, one space. Urdu letter forms that people type two ways are made one. */
export function norm(s: string): string {
	return s
		.normalize("NFKD")
		.replace(/[يى]/g, "ی")
		.replace(/ك/g, "ک")
		.replace(/ه/g, "ہ")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}
const has = (hay: string, needle: string) => {
	const n = norm(needle);
	return !!n && ` ${norm(hay)} `.includes(` ${n} `);
};

const GAP = /\[ADD:[^\]]*\]/gi;
const KEEP = /\[\[KEEP-([A-Z]+)\]\]/g;
/** Labels the customer-data filter puts in place of personal data. In a translation they are lost data. */
const LABEL = /\[(?:PHONE|CNIC|EMAIL|CREDIT_CARD|IBAN)[^\]]*\]/;

/** One line of the original is one part. Long lines are refused, not cut. */
export function splitParts(source: string): string[] {
	return source
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
}

/** New parts for a new source. A line that did not change keeps its translation, names and back-translation. */
export function syncParts(source: string, old: TrPart[]): TrPart[] {
	const lines = splitParts(source);
	if (lines.length > TR_PARTS_MAX) throw new TranslationError(`The original has ${lines.length} lines. Rozi translates up to ${TR_PARTS_MAX} lines in one order.`);
	const long = lines.findIndex((l) => l.length > TR_PART_MAX);
	if (long >= 0) throw new TranslationError(`Line ${long + 1} of the original is too long. Put a line break after some sentences.`);
	const unused = [...old];
	return lines.map((line, i) => {
		const same = old[i]?.source === line && unused.includes(old[i]!) ? old[i]! : unused.find((p) => p.source === line);
		if (same) {
			unused.splice(unused.indexOf(same), 1);
			return same;
		}
		return { source: line, target: "", names: [], back: "", backOf: "" };
	});
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const IBAN = /\bPK\d{2}\s?[A-Z]{4}(?:\s?\d{4}){4}\b/gi;
const LONG_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

const keepName = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : keepName(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/**
 * Puts [[KEEP-A]], [[KEEP-B]] ... in place of CNIC, phone numbers, emails, IBANs and card numbers.
 * The same value gets the same label. `held` is the real text for each label, in order.
 */
export function holdPersonal(text: string, held: string[] = []): { text: string; held: string[] } {
	const spans: { start: number; end: number }[] = [];
	const add = (start: number, end: number) => {
		if (!spans.some((s) => start < s.end && end > s.start)) spans.push({ start, end });
	};
	for (const m of text.matchAll(EMAIL)) add(m.index, m.index + m[0].length);
	for (const m of text.matchAll(IBAN)) add(m.index, m.index + m[0].length);
	for (const s of pakistanIdSpans(text)) add(s.start, s.end);
	const plain = text.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));
	for (const m of plain.matchAll(LONG_NUMBER)) add(m.index, m.index + m[0].length);
	spans.sort((a, b) => a.start - b.start);
	let out = "";
	let at = 0;
	for (const s of spans) {
		const value = text.slice(s.start, s.end);
		let i = held.indexOf(value);
		if (i < 0) i = held.push(value) - 1;
		out += text.slice(at, s.start) + `[[KEEP-${keepName(i)}]]`;
		at = s.end;
	}
	return { text: out + text.slice(at), held };
}

/** Puts the real text back in place of each [[KEEP-X]] label. */
export function restorePersonal(text: string, held: string[]): string {
	return text.replace(KEEP, (m, name: string) => {
		let i = 0;
		for (const c of name) i = i * 26 + (c.charCodeAt(0) - 64);
		return held[i - 1] ?? m;
	});
}

const keepsIn = (s: string) => [...s.matchAll(KEEP)].map((m) => m[0]).sort();

const MONTHS_DAYS = new Set(
	"january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday".split(" "),
);
const LEAD = new Set(
	"the a an this that these those my our your his her their its we i you he she it they please dear to from in on at for and of with by as if when sir madam mr mrs ms miss dr subject date re respected kindly".split(" "),
);

/**
 * Names in English text: runs of words that start with a capital letter, and words in capitals
 * ("CNIC", "WAPDA"). A one-word run at the start of a sentence is a name only if the same word also
 * has a capital in the middle of a sentence. Titles (Mr, Dr) and month and day names are left out.
 */
export function englishNames(text: string): string[] {
	const t = text.replace(KEEP, " . ").replace(GAP, " . ");
	type W = { w: string; at: number; start: boolean };
	const words: W[] = [];
	for (const m of t.matchAll(/[A-Za-z][A-Za-z'’&.-]*[A-Za-z]|[A-Za-z]/g)) {
		const before = t.slice(0, m.index);
		const prev = words.at(-1);
		const afterTitle = !!prev && /^(mr|mrs|ms|dr|st)$/i.test(prev.w) && /^\.?\s+$/.test(t.slice(prev.at + prev.w.length, m.index));
		words.push({ w: m[0], at: m.index, start: !afterTitle && /(^\s*|[.!?:;]\s+|\n\s*|["“(]\s*)$/.test(before) });
	}
	const cap = (w: string) => /^[A-Z]/.test(w);
	const caps = (w: string) => /^[A-Z]{2,}$/.test(w);
	const midCaps = new Set(words.filter((x) => cap(x.w) && !x.start).map((x) => x.w));
	const runs: W[][] = [];
	let cur: W[] = [];
	const flush = () => {
		if (cur.length) runs.push(cur);
		cur = [];
	};
	for (const x of words) {
		const prev = cur.at(-1);
		const joins = !!prev && /^\s+$/.test(t.slice(prev.at + prev.w.length, x.at)) && !x.start;
		if (!cap(x.w)) {
			flush();
			continue;
		}
		if (!joins) flush();
		cur.push(x);
	}
	flush();
	const out: string[] = [];
	for (const run of runs) {
		let r = run;
		while (r.length && LEAD.has(r[0]!.w.toLowerCase()) && !caps(r[0]!.w)) r = r.slice(1);
		r = r.filter((x) => !MONTHS_DAYS.has(x.w.toLowerCase()));
		if (!r.length) continue;
		// One word at the start of a sentence ("Please", "Shop") is a name only if it also has a capital mid-sentence.
		if (r.length === 1 && r[0]!.start && !caps(r[0]!.w) && !midCaps.has(r[0]!.w)) continue;
		const name = r.map((x) => x.w).join(" ");
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

/** Words in English letters inside Urdu text: names, brands and terms the English must keep. */
export function latinIn(urdu: string): string[] {
	const t = urdu.replace(KEEP, " ").replace(GAP, " ");
	return [...new Set([...t.matchAll(/[A-Za-z][A-Za-z0-9.&'’-]*(?:\s+[A-Za-z0-9][A-Za-z0-9.&'’-]*)*/g)].map((m) => m[0].replace(/[.]+$/, "")).filter((w) => /[A-Za-z]{2,}/.test(w)))];
}

function numberDiff(source: string, target: string): { missing: string[]; extra: string[] } {
	const clean = (s: string) => s.replace(KEEP, " ").replace(GAP, " ");
	const a = numbersIn(clean(source));
	const b = numbersIn(clean(target));
	const left = [...b];
	const missing: string[] = [];
	for (const n of a) {
		const i = left.indexOf(n);
		if (i >= 0) left.splice(i, 1);
		else missing.push(n);
	}
	return { missing: [...new Set(missing)], extra: [...new Set(left)] };
}

export type PartProblems = { fix: string[]; check: string[] };

/**
 * What code finds wrong in one translated part. `fix`: the files cannot be made. `check`: the owner reads it.
 * The source and target are given with [[KEEP-X]] labels (AI draft) or with the real text (owner edits).
 */
export function partProblems(p: { source: string; target: string; names: TrName[] }, direction: TrDirection, glossary: GlossaryEntry[], at: string): PartProblems {
	const fix: string[] = [];
	const check: string[] = [];
	const { source, target } = p;
	if (!target.trim()) return { fix: [`${at} is not translated yet.`], check };
	for (const g of target.match(GAP) ?? []) fix.push(`${at}: fill the gap ${g}.`);
	if (LABEL.test(target)) fix.push(`${at}: personal data was hidden from the AI here (${LABEL.exec(target)![0]}). Type the real text in by hand.`);
	const ks = keepsIn(source);
	const kt = keepsIn(target);
	const lost = ks.filter((k) => !kt.includes(k));
	const extra = kt.filter((k) => !ks.includes(k));
	if (lost.length) fix.push(`${at}: the label(s) ${[...new Set(lost)].join(", ")} must stay in the translation exactly as written.`);
	if (extra.length) fix.push(`${at}: the label(s) ${[...new Set(extra)].join(", ")} are not in this part of the original.`);
	const n = numberDiff(source, target);
	if (n.missing.length) check.push(`${at}: the number(s) ${n.missing.join(", ")} of the original are not in the translation.`);
	if (n.extra.length) check.push(`${at}: the number(s) ${n.extra.join(", ")} are in the translation but not in the original.`);
	// Names.
	const listed = new Set(p.names.flatMap((x) => norm(x.from).split(" ")));
	const found = direction === "en-ur" ? englishNames(source) : latinIn(source);
	for (const name of found) {
		const kept = has(target, name);
		if (direction === "ur-en") {
			if (!kept) check.push(`${at}: "${name}" is in the original but not in the translation.`);
		} else if (!kept && !norm(name).split(" ").every((w) => listed.has(w))) check.push(`${at}: the name "${name}" is not in the names list. List it with the way the translation writes it.`);
	}
	for (const x of p.names) {
		if (!has(source, x.from)) check.push(`${at}: the name "${x.from}" is not in the original.`);
		if (!has(target, x.to)) check.push(`${at}: the name "${x.from}" should be written "${x.to}", but "${x.to}" is not in the translation.`);
	}
	// Glossary.
	for (const g of glossary) {
		const [term, must] = direction === "en-ur" ? [g.en, g.ur] : [g.ur, g.en];
		if (has(source, term) && !has(target, must)) check.push(`${at}: the glossary says "${term}" is "${must}". Use it.`);
	}
	return { fix, check };
}

/**
 * The refused-work check for the text being translated. Only the legal or certified translation rule runs
 * on it: a court paper shows in its text. The other rules run on the order request (when the order is
 * made) and the title, because a true document may say "homework" or "assignment".
 */
export function textRefusal(text: string): string | null {
	const r = screenRequest(text).filter((x) => x.rule === "legal-translation");
	return r.length ? `Rozi refuses this work. ${r.map((x) => x.reason).join(" ")}` : null;
}

/** All problems in the saved work: per part, names written two ways, refused work, and old or wrong back-translations. */
export function workProblems(parts: TrPart[], direction: TrDirection, glossary: GlossaryEntry[]): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!parts.length) return { blockers: ["Add the original text first."], checks };
	const ways = new Map<string, { from: string; to: Set<string> }>();
	parts.forEach((p, i) => {
		const at = `Line ${i + 1}`;
		const r = partProblems(p, direction, glossary, at);
		blockers.push(...r.fix);
		checks.push(...r.check);
		for (const x of p.names) {
			const k = norm(x.from);
			const w = ways.get(k) ?? { from: x.from, to: new Set<string>() };
			w.to.add(x.to.trim());
			ways.set(k, w);
		}
		if (p.back && p.target.trim()) {
			if (p.backOf !== p.target) checks.push(`${at}: the back-translation is old. Make it again after your edits.`);
			else {
				const n = numberDiff(p.source, p.back);
				if (n.missing.length || n.extra.length) checks.push(`${at}: the back-translation has other numbers (${[...n.missing, ...n.extra].join(", ")}). Read this line again.`);
				// A glossary term comes back as its meaning ("CNIC" -> "identity card"), so it is not checked here.
				const terms = new Set(glossary.map((g) => norm(g.en)));
				if (direction === "en-ur") for (const name of englishNames(p.source)) if (!terms.has(norm(name)) && !has(p.back, name)) checks.push(`${at}: "${name}" did not come back in the back-translation. Check how the name is written.`);
			}
		}
	});
	for (const w of ways.values()) if (w.to.size > 1) checks.push(`The name "${w.from}" is written in ${w.to.size} ways: ${[...w.to].join(", ")}. Use one.`);
	const refused = textRefusal(parts.map((p) => `${p.source}\n${p.target}`).join("\n"));
	if (refused) blockers.unshift(refused);
	return { blockers, checks };
}

/* ---------- pages and files ---------- */

const NOTE = {
	en: "This is a plain translation. It is not a certified or legal translation.",
	ur: "یہ عام ترجمہ ہے۔ یہ تصدیق شدہ یا قانونی ترجمہ نہیں ہے۔",
};

const CSS = `
.page{padding:56px 64px}
h1{font-size:22px;font-weight:700;margin:0 0 18px}
p{margin:0 0 10px;font-size:15px}
.note{margin-top:28px;padding-top:8px;border-top:1px solid #ccc;font-size:11.5px;color:#666}
`;
const CSS_UR = `
h1{font-size:24px;line-height:2}
p{font-size:16px;margin:0 0 6px}
.note{font-size:13px}
`;

/** The translation as one A4 document in the target language. Numbers and Latin words stay left to right. */
export function translationPage(parts: TrPart[], title: string, direction: TrDirection): PageInput {
	const lang = toLang(direction);
	// Urdu: runs of Latin letters and digits keep their own direction. Cut first, then escape each piece.
	const line = (s: string) =>
		lang === "ur"
			? s
					.split(/([A-Za-z0-9@+][A-Za-z0-9@+._:/ ,-]*[A-Za-z0-9]|[A-Za-z0-9])/)
					.map((x, i) => (i % 2 ? `<bdi dir="ltr">${escapeHtml(x)}</bdi>` : escapeHtml(x)))
					.join("")
			: escapeHtml(s);
	const body = [title ? `<h1>${line(title)}</h1>` : "", ...parts.map((p) => `<p>${line(p.target)}</p>`), `<div class="note">${escapeHtml(NOTE[lang])}</div>`].join("\n");
	return { lang, title: title || "Translation", size: { kind: "a4" }, css: lang === "ur" ? CSS + CSS_UR : CSS, body: `<div class="page">${body}</div>` };
}

export function translationDocx(parts: TrPart[], title: string, direction: TrDirection): Promise<Buffer> {
	const lang = toLang(direction);
	const blocks: DocBlock[] = [...(title ? [{ type: "heading" as const, level: 1, text: title }] : []), ...parts.map((p) => ({ type: "paragraph" as const, text: p.target })), { type: "paragraph", text: [{ text: NOTE[lang], italic: true }] }];
	return writeDocx({ title: title || "Translation", lang, blocks });
}

/* ---------- the AI calls ---------- */

const LANG_NAME = { en: "English", ur: "Urdu (Urdu script)" };

const SYSTEM = (d: TrDirection) =>
	[
		`You translate text from ${LANG_NAME[fromLang(d)]} to ${LANG_NAME[toLang(d)]} for a small translation service in Pakistan.`,
		"Translate each part fully and in plain, natural words. Do not add, leave out, or explain anything. One part in, one part out.",
		"Keep every number as digits (0-9), the same numbers as the original: years, dates, amounts, counts.",
		"Keep every label like [[KEEP-A]] exactly as it is, in the same part. Rozi puts personal data back there.",
		d === "en-ur"
			? "Names of people, companies, places and schools: write them in Urdu script the way people in Pakistan write them, or keep them in English letters if that is clearer. List every name of the part in `names`: `from` as in the original, `to` exactly as it is in your text."
			: "Names of people, companies, places and schools: write them in English letters the way the person would. Keep words that are in English letters in the original exactly as they are. List every name of the part in `names`: `from` as in the original, `to` exactly as it is in your text.",
		"If a word of the original cannot be read or understood, write [ADD: the word] in its place.",
		"",
		TRUTH_RULES,
	].join("\n");

const BatchReply = z.object({ parts: z.array(z.object({ n: z.number().int().min(1), text: z.string().trim().min(1).max(TR_PART_MAX * 2), names: z.array(TrName).max(40).default([]) })) });
type BatchReply = z.infer<typeof BatchReply>;
const BackReply = z.object({ parts: z.array(z.object({ n: z.number().int().min(1), text: z.string().trim().min(1).max(TR_PART_MAX * 2) })) });
type BackReply = z.infer<typeof BackReply>;

/** Parts in groups the model can answer in one reply. */
function batches<T extends { text: string }>(items: T[], maxChars = 3_500, maxItems = 40): T[][] {
	const out: T[][] = [];
	let cur: T[] = [];
	let size = 0;
	for (const it of items) {
		if (cur.length && (size + it.text.length > maxChars || cur.length >= maxItems)) {
			out.push(cur);
			cur = [];
			size = 0;
		}
		cur.push(it);
		size += it.text.length;
	}
	if (cur.length) out.push(cur);
	return out;
}

function parseReply<S extends z.ZodType>(schema: S, text: string, want: number[]): Check<z.output<S>> {
	let raw: unknown;
	try {
		raw = extractJson(text);
	} catch (err) {
		return { ok: false, problems: [(err as Error).message] };
	}
	const r = schema.safeParse(raw);
	if (!r.success) return { ok: false, problems: describeIssues(r.error) };
	const got = (r.data as { parts: { n: number }[] }).parts.map((p) => p.n);
	const missing = want.filter((n) => !got.includes(n));
	const extra = got.filter((n) => !want.includes(n));
	const twice = got.filter((n, i) => got.indexOf(n) !== i);
	const problems = [
		...(missing.length ? [`Parts ${missing.join(", ")} are missing. Translate every part.`] : []),
		...(extra.length ? [`Parts ${extra.join(", ")} were not asked for.`] : []),
		...(twice.length ? [`Parts ${[...new Set(twice)].join(", ")} are in the reply more than once.`] : []),
	];
	return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
}

/**
 * Translates numbered parts (personal data already held as [[KEEP-X]] labels) in groups, with the number,
 * name, label and glossary checks and a repair round. Used by translation and subtitles (TASK-086).
 * The reply gets the legal-translation check (textRefusal); `refusalCheck: false` skips it (subtitles). Returns the text and names per n.
 */
export async function translateItems(
	ai: TrAi,
	items: { n: number; text: string }[],
	direction: TrDirection,
	gl: GlossaryEntry[],
	opts: { purpose: string; signal?: AbortSignal; refusalCheck?: boolean },
): Promise<Map<number, { text: string; names: TrName[] }>> {
	const out = new Map<number, { text: string; names: TrName[] }>();
	for (const group of batches(items)) {
		const want = group.map((g) => g.n);
		const terms = gl.filter((g) => group.some((x) => has(x.text, direction === "en-ur" ? g.en : g.ur)));
		const check = (text: string): Check<BatchReply> => {
			const r = parseReply(BatchReply, text, want);
			if (!r.ok) return r;
			const problems = r.value.parts.flatMap((x) => {
				const src = group.find((g) => g.n === x.n)!.text;
				const pr = partProblems({ source: src, target: x.text, names: x.names }, direction, gl, `Part ${x.n}`);
				// Labels from the data filter cannot be fixed by the AI. The owner fixes them.
				return [...pr.fix.filter((f) => !f.includes("personal data was hidden") && !f.includes("fill the gap")), ...pr.check];
			});
			const refusedOut = opts.refusalCheck === false ? null : textRefusal(r.value.parts.map((x) => x.text).join("\n"));
			if (refusedOut) problems.unshift(`The translation offers refused work. ${refusedOut}`);
			return problems.length ? { ok: false, problems } : r;
		};
		const r = await ai.generateChecked<BatchReply>(
			{
				system: `${SYSTEM(direction)}\n${terms.length ? `\nGlossary. Use these words exactly:\n${terms.map((g) => (direction === "en-ur" ? `- ${g.en} = ${g.ur}` : `- ${g.ur} = ${g.en}`)).join("\n")}\n` : ""}\n${jsonInstructions(BatchReply)}`,
				prompt: `Translate these parts. Reply with one item for each n.\n<original>\n${JSON.stringify({ parts: group })}\n</original>`,
				check: (reply) => check(reply.text),
				repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
				failure: (tries, problems) => `The AI could not make a translation that passes the number and name checks after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
			},
			{ slot: "main", purpose: opts.purpose, customer: true, abortSignal: opts.signal, maxOutputTokens: 8000 },
		);
		for (const x of r.value.parts) out.set(x.n, { text: x.text, names: x.names });
	}
	return out;
}

/* ---------- the service ---------- */

const TR_FILE_RE = /^Translation - .+\.(pdf|docx)$/;

type Saved = TrWork & { files: TrFile[] };

export function createTranslationService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork" | "settings">;
	workChanged: (orderId: string) => void;
	ai: () => TrAi;
	render: () => { pdf(i: PageInput): Promise<Rendered>; png(i: PageInput): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	readDocument: (name: string, bytes: Buffer) => Promise<ReadDoc>;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const busy = new Set<string>();

	const glossary = (): GlossaryEntry[] => {
		const g = Glossary.safeParse(deps.repos.settings.get(GLOSSARY_KEY));
		return g.success ? g.data : DEFAULT_GLOSSARY;
	};

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new TranslationError("Order not found.");
		if (o.service !== "translation") throw new TranslationError("This order is not a translation order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new TranslationError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its translation cannot change.");
		return o;
	};

	const load = (o: Order): { saved: Saved; row: ServiceWork | null } => {
		const row = deps.repos.serviceWork.get(o.id);
		const raw = (row?.data ?? {}) as Partial<Saved>;
		const parsed = TrWork.safeParse({ direction: "en-ur", ...raw });
		const work = parsed.success ? parsed.data : TrWork.parse({ direction: "en-ur" });
		return { saved: { ...work, files: Array.isArray(raw.files) ? raw.files : [] }, row };
	};

	const store = (o: Order, saved: Saved, made?: { model: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		const at = now().toISOString();
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...(made ? { madeAt: at, model: made.model } : {}) });
		else deps.repos.serviceWork.create({ id: o.id, service: "translation", data, madeAt: made ? at : null, model: made?.model ?? null });
	};

	const view = (orderId: string): TrView => {
		const o = orderOf(orderId);
		const { saved, row } = load(o);
		const { files, ...work } = saved;
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		const present = dir ? files.filter((f) => existsSync(join(dir, f.name))) : [];
		const p = workProblems(work.parts, work.direction, glossary());
		return { orderId: o.id, work, madeAt: row?.madeAt ?? null, model: row?.model ?? null, blockers: p.blockers, checks: p.checks, files: present };
	};

	const locked = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
		if (busy.has(id)) throw new TranslationError("Rozi is already working on this translation.");
		busy.add(id);
		try {
			return await fn();
		} finally {
			busy.delete(id);
		}
	};

	/** Translates parts back to the original language, so the owner can compare. Changes `parts` in place. */
	const backTranslate = async (parts: TrPart[], direction: TrDirection, signal?: AbortSignal) => {
		const ai = deps.ai();
		const held: string[] = [];
		const todo = parts.map((p, i) => ({ n: i + 1, text: holdPersonal(p.target, held).text })).filter((_, i) => parts[i]!.target.trim());
		for (const group of batches(todo)) {
			const want = group.map((g) => g.n);
			const r = await ai.generateChecked<BackReply>(
				{
					system: [
						`You translate text from ${LANG_NAME[toLang(direction)]} back to ${LANG_NAME[fromLang(direction)]}, word for word, so a checker can compare it with the original.`,
						"Do not fix or improve anything. Keep every number as digits. Keep every label like [[KEEP-A]] exactly as it is.",
						"",
						jsonInstructions(BackReply),
					].join("\n"),
					prompt: `Translate these parts back. Reply with one item for each n.\n<parts>\n${JSON.stringify({ parts: group })}\n</parts>`,
					check: (reply) => parseReply(BackReply, reply.text, want),
					repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
					failure: (tries, problems) => `The AI could not make the back-translation after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
				},
				{ slot: "main", purpose: "translation.back", customer: true, abortSignal: signal, maxOutputTokens: 8000 },
			);
			for (const x of r.value.parts) {
				const p = parts[x.n - 1]!;
				p.back = restorePersonal(x.text, held);
				p.backOf = p.target;
			}
		}
	};

	return {
		get: view,
		glossary,

		saveGlossary(g: GlossaryEntry[]): GlossaryEntry[] {
			const seen = new Set<string>();
			const clean = Glossary.parse(g).filter((x) => {
				const k = norm(x.en);
				if (seen.has(k)) return false;
				seen.add(k);
				return true;
			});
			deps.repos.settings.set(GLOSSARY_KEY, clean);
			return clean;
		},

		save(orderId: string, work: TrWork): TrView {
			const o = openOrder(orderId);
			const w = TrWork.parse(work);
			const { saved } = load(o);
			const parts = syncParts(w.source, w.parts.length ? w.parts : saved.parts);
			store(o, { ...w, parts, files: saved.files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** Reads a DOCX, PDF or text file. Its text becomes the original (after any text already there). */
		async addFile(orderId: string, name: string, bytes: Uint8Array): Promise<{ view: TrView; note: string | null }> {
			const o = openOrder(orderId);
			const file = safeName(basename(name).replace(/\.[^.]+$/, "")) + (/\.[A-Za-z0-9]{1,5}$/.exec(name)?.[0]?.toLowerCase() ?? "");
			const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const doc = await deps.readDocument(file, buf);
			if (!doc.text.trim()) throw new TranslationError(doc.note ?? `${file} has no text that Rozi can read. Type the text in by hand.`);
			const { saved } = load(o);
			const source = `${saved.source.trim()}\n\n${doc.text.trim()}`.trim();
			if (source.length > TR_SOURCE_MAX) throw new TranslationError("The text is too long for one order. Split it into two orders.");
			const refused = textRefusal(source);
			if (refused) throw new TranslationError(refused);
			const parts = syncParts(source, saved.parts);
			writeFileSync(join(deps.dirFor(o.id), `original - ${file}`), buf);
			store(o, { ...saved, source, parts });
			deps.workChanged(o.id);
			return { view: view(o.id), note: doc.note ?? null };
		},

		/** The AI translates the parts with no translation (or every part), then translates the result back. */
		async translate(orderId: string, opts: { all?: boolean } = {}, signal?: AbortSignal): Promise<TrView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const parts = syncParts(saved.source, saved.parts).map((p) => (opts.all ? { ...p, target: "", names: [], back: "", backOf: "" } : { ...p }));
			if (!parts.length) throw new TranslationError("Add the original text first.");
			const refused = refusalText(saved.title) ?? textRefusal(saved.source);
			if (refused) throw new TranslationError(refused);
			const todo = parts.map((p, i) => ({ n: i + 1, p })).filter((x) => !x.p.target.trim());
			if (!todo.length) throw new TranslationError("Every line has a translation. Use Translate all again, or clear a line first.");
			return locked(o.id, async () => {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const held: string[] = [];
				const items = todo.map((x) => ({ n: x.n, text: holdPersonal(x.p.source, held).text }));
				const done = await translateItems(ai, items, saved.direction, glossary(), { purpose: "translation.draft", signal });
				for (const [n, x] of done) {
					const p = parts[n - 1]!;
					p.target = restorePersonal(x.text, held);
					p.names = x.names.map((nm) => ({ from: restorePersonal(nm.from, held), to: restorePersonal(nm.to, held) }));
					p.back = "";
					p.backOf = "";
				}
				await backTranslate(parts, saved.direction, signal);
				const cur = load(o).saved;
				store(o, { ...cur, parts }, { model });
				deps.workChanged(o.id);
				return view(o.id);
			});
		},

		/** A new back-translation of the current translation (after the owner's edits). */
		async back(orderId: string, signal?: AbortSignal): Promise<TrView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const parts = saved.parts.map((p) => ({ ...p }));
			if (!parts.some((p) => p.target.trim())) throw new TranslationError("Translate the text first.");
			return locked(o.id, async () => {
				await backTranslate(parts, saved.direction, signal);
				store(o, { ...load(o).saved, parts });
				return view(o.id);
			});
		},

		async preview(orderId: string): Promise<{ png: string; width: number; height: number }> {
			const { saved } = load(orderOf(orderId));
			if (!saved.parts.some((p) => p.target.trim())) throw new TranslationError("Translate the text first.");
			const r = await deps.render().png(translationPage(saved.parts, saved.title, saved.direction));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		/** Makes "Translation - Title.pdf" and "Translation - Title.docx" in the order's folder. */
		async make(orderId: string): Promise<TrView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const p = workProblems(saved.parts, saved.direction, glossary());
			if (p.blockers.length) throw new TranslationError(`Fix these first (${p.blockers.length}): ${p.blockers[0]}`);
			const dir = deps.dirFor(o.id);
			const who = safeName(saved.title || o.customerName);
			const at = now().toISOString();
			const pdf = await deps.render().pdf(translationPage(saved.parts, saved.title, saved.direction));
			const docx = await translationDocx(saved.parts, saved.title, saved.direction);
			const made: TrFile[] = [
				{ name: `Translation - ${who}.pdf`, kind: "pdf", bytes: pdf.bytes.length, madeAt: at },
				{ name: `Translation - ${who}.docx`, kind: "docx", bytes: docx.length, madeAt: at },
			];
			writeFileSync(join(dir, made[0]!.name), pdf.bytes);
			writeFileSync(join(dir, made[1]!.name), docx);
			store(o, { ...saved, files: made });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			const { saved } = load(o);
			if (!TR_FILE_RE.test(name) || !saved.files.some((f) => f.name === name)) throw new TranslationError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new TranslationError("The file is gone. Make the files again.");
			await deps.openFile?.(path);
		},
	};
}

export type TranslationService = ReturnType<typeof createTranslationService>;
