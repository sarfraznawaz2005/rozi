import { existsSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CoverLetter, CV_SOURCE_MAX, CvDraft, CvWork, Resume, type CvFile, type CvLang, type CvView } from "@shared/ipc/cv";
import type { Order, ServiceWork } from "@shared/models";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";
import type { AiService } from "../ai/service";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import type { ReadDoc } from "../docs/read";
import { escapeHtml, type PageInput } from "../render/page";

/**
 * CV and cover letter service (TASK-077, PLAN "How each service works": read the old CV, make a JSON
 * Resume structure, render one single-column template; Urdu uses dir="rtl").
 *
 * Code, not the AI, holds the truth rules that it can check:
 * - Every number in the draft (years, marks, counts) must be in the customer's facts.
 * - In an English CV, every company and school name must be in the facts.
 * - Gaps are written [ADD: ...]. The PDF is refused until the owner fills every gap.
 * - The email and phone come from the facts by code. The AI sees them only as [EMAIL] and [PHONE]
 *   (customer text is filtered before any AI call, TASK-071).
 * - A draft that offers refused work (TASK-075) goes back for repair, and the PDF is refused.
 */

export class CvError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type CvAi = Pick<AiService, "generateChecked" | "describeSlot">;
type Rendered = { bytes: Buffer; width: number; height: number };

/* ---------- page templates ---------- */

const LABELS: Record<CvLang, Record<"summary" | "work" | "education" | "skills" | "languages" | "certificates" | "present" | "subject", string>> = {
	en: { summary: "Profile", work: "Experience", education: "Education", skills: "Skills", languages: "Languages", certificates: "Certificates", present: "Present", subject: "Subject" },
	ur: { summary: "تعارف", work: "تجربہ", education: "تعلیم", skills: "مہارتیں", languages: "زبانیں", certificates: "سرٹیفکیٹ", present: "تاحال", subject: "موضوع" },
};

const e = escapeHtml;
/** Numbers, emails and dates stay left to right inside an Urdu line. */
const ltr = (s: string) => `<bdi dir="ltr">${e(s)}</bdi>`;
const hasLatinOrDigit = (s: string) => /[A-Za-z0-9@]/.test(s);
const mixed = (s: string, lang: CvLang) => (lang === "ur" && hasLatinOrDigit(s) && !/[؀-ۿ]/.test(s) ? ltr(s) : e(s));

function dates(start: string, end: string, lang: CvLang): string {
	if (!start && !end) return "";
	const t = (s: string) => (/^present$/i.test(s) ? LABELS[lang].present : s);
	const a = start ? t(start) : "";
	const b = end ? t(end) : "";
	// Urdu: each part keeps its own direction, so the start date is on the right, where an Urdu reader starts.
	if (lang === "ur") return `<span class="when">${[a, b].filter(Boolean).map((x) => mixed(x, lang)).join(" – ")}</span>`;
	return `<span class="when">${e(a && b ? `${a} – ${b}` : a || b)}</span>`;
}

const CSS = `
.page{padding:52px 60px}
h1{font-size:30px;font-weight:700;margin:0;letter-spacing:-0.01em}
.label{font-size:16px;color:#0f766e;font-weight:600;margin-top:2px}
.contact{font-size:13px;color:#444;margin-top:6px;display:flex;flex-wrap:wrap;gap:4px 18px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#0f766e;margin:22px 0 6px;padding-bottom:4px;border-bottom:1.5px solid #0f766e}
.item{margin:0 0 10px;break-inside:avoid}
.row{display:flex;justify-content:space-between;gap:16px;align-items:baseline}
.what{font-weight:600;font-size:14.5px}
.where{color:#333;font-size:14px}
.when{color:#555;font-size:13px;white-space:nowrap}
ul{margin:4px 0 0;padding-inline-start:18px}
li{font-size:13.5px;margin:2px 0}
p{margin:0;font-size:14px}
.tags{font-size:13.5px}
.letter p{margin:0 0 12px;font-size:14.5px}
.letter .to{margin:26px 0 14px;font-size:14px;white-space:pre-line}
.letter .date{font-size:13px;color:#555;margin-top:18px}
.letter .subject{font-weight:600;margin-bottom:14px}
.letter .sign{margin-top:22px}
`;

/** Urdu: Nastaliq needs more room, and the section titles are not upper case. */
const CSS_UR = `
h1{font-size:28px;letter-spacing:0}
h2{text-transform:none;letter-spacing:0;font-size:17px;line-height:1.9;margin:18px 0 12px;padding-bottom:10px}
.what{font-size:15px}.where,p,li,.tags{font-size:14px}
.item{margin:0 0 8px}
.contact{margin-top:10px}
`;

function header(r: Resume, lang: CvLang): string {
	const b = r.basics;
	const contact = [b.phone, b.email, b.location.city].filter(Boolean).map((x) => `<span>${mixed(x, lang)}</span>`).join("");
	return `<h1>${e(b.name)}</h1>${b.label ? `<div class="label">${e(b.label)}</div>` : ""}${contact ? `<div class="contact">${contact}</div>` : ""}`;
}

/** The CV: one column, A4. */
export function cvPage(r: Resume, lang: CvLang): PageInput {
	const L = LABELS[lang];
	const parts: string[] = [header(r, lang)];
	if (r.basics.summary) parts.push(`<h2>${L.summary}</h2><p>${e(r.basics.summary)}</p>`);
	if (r.work.length)
		parts.push(
			`<h2>${L.work}</h2>` +
				r.work
					.map(
						(w) =>
							`<div class="item"><div class="row"><div><span class="what">${e(w.position || w.name)}</span>${w.position ? ` <span class="where">· ${e(w.name)}</span>` : ""}</div>${dates(w.startDate, w.endDate, lang)}</div>${
								w.highlights.length ? `<ul>${w.highlights.map((h) => `<li>${e(h)}</li>`).join("")}</ul>` : ""
							}</div>`,
					)
					.join(""),
		);
	if (r.education.length)
		parts.push(
			`<h2>${L.education}</h2>` +
				r.education
					.map((d) => {
						const what = [d.studyType, d.area].filter(Boolean).join(", ");
						return `<div class="item"><div class="row"><div><span class="what">${e(what || d.institution)}</span>${what ? ` <span class="where">· ${e(d.institution)}</span>` : ""}${d.score ? ` <span class="where">· ${mixed(d.score, lang)}</span>` : ""}</div>${dates(d.startDate, d.endDate, lang)}</div></div>`;
					})
					.join(""),
		);
	if (r.certificates.length)
		parts.push(
			`<h2>${L.certificates}</h2>` +
				r.certificates.map((c) => `<div class="item"><div class="row"><div><span class="what">${e(c.name)}</span>${c.issuer ? ` <span class="where">· ${e(c.issuer)}</span>` : ""}</div>${dates(c.date, "", lang)}</div></div>`).join(""),
		);
	if (r.skills.length) parts.push(`<h2>${L.skills}</h2><p class="tags">${r.skills.map((s) => mixed(s.name, lang)).join(" · ")}</p>`);
	if (r.languages.length) parts.push(`<h2>${L.languages}</h2><p class="tags">${r.languages.map((l) => `${e(l.language)}${l.fluency ? ` (${e(l.fluency)})` : ""}`).join(" · ")}</p>`);
	return { lang, title: r.basics.name, size: { kind: "a4" }, css: lang === "ur" ? CSS + CSS_UR : CSS, body: `<div class="page">${parts.join("\n")}</div>` };
}

/** The cover letter: the same header as the CV, A4. */
export function letterPage(letter: CoverLetter, r: Resume, lang: CvLang, date: Date): PageInput {
	const day = date.toLocaleDateString(lang === "ur" ? "ur-PK" : "en-GB", { day: "numeric", month: "long", year: "numeric" });
	const body = [
		header(r, lang),
		`<div class="letter"><div class="date">${e(day)}</div>`,
		letter.to ? `<div class="to">${e(letter.to)}</div>` : `<div class="to"></div>`,
		letter.subject ? `<div class="subject">${LABELS[lang].subject}: ${e(letter.subject)}</div>` : "",
		...letter.paragraphs.map((p) => `<p>${e(p)}</p>`),
		`<div class="sign">${e(letter.closing || (lang === "ur" ? "آپ کا مخلص" : "Yours sincerely"))}${lang === "ur" ? "،" : ","}<br><strong>${e(r.basics.name)}</strong></div></div>`,
	].join("\n");
	return { lang, title: `${r.basics.name} cover letter`, size: { kind: "a4" }, css: lang === "ur" ? CSS + CSS_UR : CSS, body: `<div class="page">${body}</div>` };
}

/* ---------- fact checks ---------- */

const plainDigits = (s: string) => s.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));
/** Numbers in a text, as digit strings ("3.5" and "2,000" count as "3.5" and "2000"). */
export function numbersIn(text: string): string[] {
	return [...plainDigits(text).matchAll(/\d+(?:[.,]\d+)*/g)].map((m) => m[0].replace(/,(?=\d{3}\b)/g, ""));
}

/** Lower case, letters and digits only, one space. For "is this name in the facts". */
const norm = (s: string) =>
	s
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const GAP = /\[ADD:[^\]]*\]/gi;
const HAS_GAP = /\[ADD:/i;

/** Every text the customer will read, with its place, for the checks. Email and phone are left out: code fills them. */
function textsOf(r: Resume, l: CoverLetter | null): { at: string; text: string }[] {
	const out: { at: string; text: string }[] = [];
	const add = (at: string, text: string) => text && out.push({ at, text });
	add("name", r.basics.name);
	add("job title", r.basics.label);
	add("city", r.basics.location.city);
	add("profile", r.basics.summary);
	r.work.forEach((w, i) => {
		add(`job ${i + 1}`, w.name);
		add(`job ${i + 1} title`, w.position);
		add(`job ${i + 1} dates`, `${w.startDate} ${w.endDate}`.trim());
		w.highlights.forEach((h) => add(`job ${i + 1}`, h));
	});
	r.education.forEach((d, i) => {
		add(`education ${i + 1}`, `${d.institution} ${d.studyType} ${d.area}`.trim());
		add(`education ${i + 1} dates`, `${d.startDate} ${d.endDate}`.trim());
		add(`education ${i + 1} marks`, d.score);
	});
	r.certificates.forEach((c, i) => add(`certificate ${i + 1}`, `${c.name} ${c.issuer} ${c.date}`.trim()));
	r.skills.forEach((s) => add("skills", s.name));
	r.languages.forEach((x) => add("languages", `${x.language} ${x.fluency}`.trim()));
	if (l) {
		add("letter", l.to);
		add("letter", l.subject);
		l.paragraphs.forEach((p, i) => add(`letter paragraph ${i + 1}`, p));
	}
	return out;
}

export type FactProblems = { gaps: string[]; facts: string[]; refused: string | null };

/**
 * What code finds wrong in a CV and letter, against the customer's facts.
 * gaps: [ADD: ...] places. facts: numbers or names that are not in the facts. refused: refused work.
 */
export function factProblems(r: Resume, l: CoverLetter | null, source: string, lang: CvLang): FactProblems {
	const texts = textsOf(r, l);
	const known = new Set(numbersIn(source));
	const src = ` ${norm(source)} `;
	const gaps: string[] = [];
	const facts: string[] = [];
	for (const { at, text } of texts) {
		for (const g of text.match(GAP) ?? []) gaps.push(`${at}: ${g}`);
		const bad = [...new Set(numbersIn(text.replace(GAP, "")).filter((n) => !known.has(n)))];
		if (bad.length) facts.push(`${at}: the number(s) ${bad.join(", ")} are not in the customer's facts.`);
	}
	// Company and school names must come from the facts. An Urdu CV may write them in Urdu, so only English is checked.
	if (lang === "en") {
		const names = [...r.work.map((w, i) => ({ at: `job ${i + 1}`, name: w.name })), ...r.education.map((d, i) => ({ at: `education ${i + 1}`, name: d.institution }))];
		for (const { at, name } of names) if (!HAS_GAP.test(name) && norm(name) && !src.includes(` ${norm(name)} `)) facts.push(`${at}: "${name}" is not in the customer's facts.`);
	}
	const refused = refusalText(texts.map((t) => t.text).join("\n"));
	return { gaps, facts, refused };
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
const MOBILE = /(?<!\d)(?:(?:\+|00)\s?92[-\s]?|0)3\d{2}[-\s]?\d{3}[-\s]?\d{4}(?!\d)/;
/** The first email and Pakistan mobile number in the facts. Read by code; the AI never sees them. */
export function contactFrom(source: string): { email: string; phone: string } {
	const s = plainDigits(source);
	return { email: EMAIL.exec(s)?.[0] ?? "", phone: MOBILE.exec(s)?.[0] ?? "" };
}

/* ---------- the AI draft ---------- */

const SYSTEM = (lang: CvLang) =>
	[
		"You make a CV and a cover letter for a customer of a small CV service in Pakistan.",
		"The CV is one column and fits one or two A4 pages. Write short, clear lines. Start job lines with a verb.",
		lang === "ur"
			? "Write every text in Urdu (Urdu script). Keep company names, school names, degree names and dates as the customer wrote them if they are in English letters."
			: "Write every text in English. Keep names of people, companies and schools exactly as the customer wrote them.",
		"The customer's email, phone and ID numbers are hidden as labels in square brackets. Leave basics.email and basics.phone empty; Rozi fills them. Never copy a label into the CV.",
		"Never write a number (year, marks, count, salary) that is not in the customer's facts.",
		"Write dates as the customer wrote them, for example 2019 or Mar 2021. Use Present for a job that has not ended.",
		"The cover letter is 3 or 4 short paragraphs for the job the customer wants. It uses only the same facts.",
		"",
		TRUTH_RULES,
	].join("\n");

function prompt(w: CvWork, order: Pick<Order, "customerName">): string {
	return [
		`Customer: ${order.customerName}`,
		w.targetJob ? `Job the customer wants: ${w.targetJob}` : "Job the customer wants: not given. Write a general CV and a general cover letter.",
		"",
		"The customer's facts (the only facts you may use):",
		"<facts>",
		w.source,
		"</facts>",
	].join("\n");
}

/* ---------- the service ---------- */

const CV_FILE_RE = /^(CV|Cover letter) - .+\.pdf$/;
/** A file name the customer will see. Only letters, digits, space, dot, dash. */
export function safeName(s: string): string {
	return (
		s
			.normalize("NFC")
			.replace(/[^\p{L}\p{N} .-]+/gu, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 60) || "Customer"
	);
}

type Saved = CvWork & { files: CvFile[] };

export function createCvService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	/** Clears the order's checks: the work changed. */
	workChanged: (orderId: string) => void;
	ai: () => CvAi;
	render: () => { pdf(i: PageInput): Promise<Rendered>; png(i: PageInput): Promise<Rendered> };
	/** The order's customer folder (made if missing). */
	dirFor: (orderId: string) => string;
	readDocument: (name: string, bytes: Buffer) => Promise<ReadDoc>;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const drafting = new Set<string>();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new CvError("Order not found.");
		if (o.service !== "cv") throw new CvError("This order is not a CV order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new CvError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its CV cannot change.");
		return o;
	};

	const load = (o: Order): { saved: Saved; row: ServiceWork | null } => {
		const row = deps.repos.serviceWork.get(o.id);
		const raw = (row?.data ?? {}) as Partial<Saved>;
		const parsed = CvWork.safeParse({ lang: "en", source: o.request, ...raw });
		const work = parsed.success ? parsed.data : CvWork.parse({ lang: "en", source: o.request });
		return { saved: { ...work, files: Array.isArray(raw.files) ? raw.files : [] }, row };
	};

	const store = (o: Order, saved: Saved, made?: { model: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		const at = now().toISOString();
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...(made ? { madeAt: at, model: made.model } : {}) });
		else deps.repos.serviceWork.create({ id: o.id, service: "cv", data, madeAt: made ? at : null, model: made?.model ?? null });
	};

	const problemsOf = (w: CvWork): string[] => {
		if (!w.resume) return [];
		const p = factProblems(w.resume, w.letter, w.source, w.lang);
		return [...(p.refused ? [p.refused] : []), ...p.gaps.map((g) => `Fill the gap: ${g}`), ...p.facts.map((f) => `Check: ${f}`)];
	};

	const view = (orderId: string): CvView => {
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
		return { orderId: o.id, work, madeAt: row?.madeAt ?? null, model: row?.model ?? null, problems: problemsOf(work), files: present };
	};

	const pages = (w: CvWork) => {
		if (!w.resume) throw new CvError("Make or write the CV first.");
		const letter = w.letter;
		return { cv: cvPage(w.resume, w.lang), letter: letter ? letterPage(letter, w.resume, w.lang, now()) : null };
	};

	return {
		get: view,

		save(orderId: string, work: CvWork): CvView {
			const o = openOrder(orderId);
			const w = CvWork.parse(work);
			const { saved } = load(o);
			store(o, { ...w, files: saved.files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** Reads an old CV file, keeps it in the order's folder, and adds its text to the facts. */
		async addFile(orderId: string, name: string, bytes: Uint8Array): Promise<{ view: CvView; note: string | null }> {
			const o = openOrder(orderId);
			const file = safeName(basename(name).replace(/\.[^.]+$/, "")) + (/\.[A-Za-z0-9]{1,5}$/.exec(name)?.[0]?.toLowerCase() ?? "");
			const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const doc = await deps.readDocument(file, buf);
			if (!doc.text.trim()) throw new CvError(doc.note ?? `${file} has no text that Rozi can read. Type the facts in by hand.`);
			writeFileSync(join(deps.dirFor(o.id), `old - ${file}`), buf);
			const { saved } = load(o);
			const source = `${saved.source.trim()}\n\n--- Old CV (${file}) ---\n${doc.text.trim()}`.trim();
			if (source.length > CV_SOURCE_MAX) throw new CvError("The facts are too long with this file. Remove some text first.");
			store(o, { ...saved, source });
			deps.workChanged(o.id);
			return { view: view(o.id), note: doc.note ?? null };
		},

		/** The AI makes a draft from the facts. Code checks it; a bad draft goes back for repair. */
		async draft(orderId: string, signal?: AbortSignal): Promise<CvView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			if (saved.source.trim().length < 20) throw new CvError("Add the customer's facts first (their old CV, jobs, education).");
			const refused = refusalText(`${saved.source}\n${saved.targetJob}`);
			if (refused) throw new CvError(refused);
			if (drafting.has(o.id)) throw new CvError("Rozi is already making this CV.");
			drafting.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const check = (text: string): Check<CvDraft> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = CvDraft.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const p = factProblems(r.data.resume, r.data.letter, saved.source, saved.lang);
					const problems = [...(p.refused ? [`The CV offers refused work. ${p.refused}`] : []), ...p.facts.map((f) => `${f} Use only the customer's facts, or write [ADD: what is missing].`)];
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const r = await ai.generateChecked<CvDraft>(
					{
						system: `${SYSTEM(saved.lang)}\n\n${jsonInstructions(CvDraft)}`,
						prompt: prompt(saved, o),
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not make a CV that uses only the customer's facts after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: "cv.draft", customer: true, abortSignal: signal, maxOutputTokens: 6000 },
				);
				const contact = contactFrom(saved.source);
				const resume: Resume = { ...r.value.resume, basics: { ...r.value.resume.basics, email: contact.email, phone: contact.phone } };
				const cur = load(o).saved;
				store(o, { ...cur, resume, letter: r.value.letter }, { model });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				drafting.delete(o.id);
			}
		},

		/** Page 1 of the CV or the letter as a PNG, from the saved work. */
		async preview(orderId: string, kind: "cv" | "letter"): Promise<{ png: string; width: number; height: number }> {
			const { saved } = load(orderOf(orderId));
			const p = pages(saved);
			const page = kind === "cv" ? p.cv : p.letter;
			if (!page) throw new CvError("Write the cover letter first.");
			const r = await deps.render().png(page);
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		/** Makes "CV - Name.pdf" and "Cover letter - Name.pdf" in the order's folder. */
		async make(orderId: string): Promise<CvView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const p = pages(saved);
			const fp = factProblems(saved.resume!, saved.letter, saved.source, saved.lang);
			if (fp.refused) throw new CvError(fp.refused);
			if (fp.gaps.length) throw new CvError(`Fill every [ADD: ...] gap first. ${fp.gaps.length} ${fp.gaps.length === 1 ? "gap is" : "gaps are"} left: ${fp.gaps[0]}`);
			const dir = deps.dirFor(o.id);
			const who = safeName(saved.resume!.basics.name);
			const made: CvFile[] = [];
			const at = now().toISOString();
			const write = async (kind: "cv" | "letter", page: PageInput) => {
				const name = `${kind === "cv" ? "CV" : "Cover letter"} - ${who}.pdf`;
				const r = await deps.render().pdf(page);
				writeFileSync(join(dir, name), r.bytes);
				made.push({ name, kind, bytes: r.bytes.length, madeAt: at });
			};
			await write("cv", p.cv);
			if (p.letter) await write("letter", p.letter);
			const keep = saved.files.filter((f) => !made.some((m) => m.name === f.name) && f.kind !== "cv" && f.kind !== "letter");
			store(o, { ...saved, files: [...keep, ...made] });
			return view(o.id);
		},

		/** Opens one of the order's CV PDFs. Only a name Rozi made for this order. */
		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			const { saved } = load(o);
			if (!CV_FILE_RE.test(name) || !saved.files.some((f) => f.name === name)) throw new CvError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new CvError("The file is gone. Make the PDFs again.");
			await deps.openFile?.(path);
		},
	};
}

export type CvService = ReturnType<typeof createCvService>;
