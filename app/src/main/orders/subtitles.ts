import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Glossary, type GlossaryEntry, type TrDirection } from "@shared/ipc/translation";
import {
	formatSrt,
	parseSrt,
	SrtError,
	SUB_CPS_MAX,
	SUB_LABEL,
	SUB_LINE_MAX,
	SUB_NOTE,
	SubWork,
	wrapCue,
	type SubCue,
	type SubFile,
	type SubView,
} from "@shared/ipc/subtitles";
import type { Order } from "@shared/models";
import { refusalText } from "@shared/orders/rules";
import type { createRepos } from "../db/repos";
import { writeDocx, type DocBlock } from "../docs/write";
import { safeName } from "./cv";
import { DEFAULT_GLOSSARY, GLOSSARY_KEY, holdPersonal, partProblems, restorePersonal, translateItems, type TrAi } from "./translation";

/**
 * Subtitles and Urdu copy (TASK-086). Code reads the SRT; the AI sees only the cue text (numbered), so
 * times, cue count and order never change. The translation checks (numbers, names, [[KEEP-X]] labels for
 * personal data, glossary) come from the translation service. Code adds subtitle checks: line length,
 * reading speed, and times. The owner edits every cue. Files: the SRT and a Word copy, both labelled
 * "draft, not certified" in the file name; the copy also says it in its first line.
 */

export class SubtitleError extends Error {}

type Repos = ReturnType<typeof createRepos>;

/** One line of text for the AI and the checks: the cue's lines joined by a space. */
const flat = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const toLang = (d: TrDirection) => (d === "en-ur" ? "ur" : "en");
const at = (i: number) => `Cue ${i + 1}`;

/** Subtitle rules for one translated cue. Times come from the original, so the owner can only fix the text. */
export function cueChecks(c: { start: number; end: number; target: string }, label: string): string[] {
	const out: string[] = [];
	const lines = wrapCue(c.target).split("\n");
	if (lines.length > 2) out.push(`${label} has ${lines.length} lines. Two lines at most.`);
	const long = lines.filter((l) => l.length > SUB_LINE_MAX);
	if (long.length) out.push(`${label}: a line has more than ${SUB_LINE_MAX} letters. Make it shorter.`);
	const secs = (c.end - c.start) / 1000;
	const letters = flat(c.target).length;
	if (secs > 0 && letters / secs > SUB_CPS_MAX) out.push(`${label} is too fast to read (${Math.round(letters / secs)} letters a second). Make it shorter.`);
	return out;
}

export function subtitleProblems(w: SubWork, gl: GlossaryEntry[]): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!w.cues.length) return { blockers: ["Paste the SRT file first."], checks };
	w.cues.forEach((c, i) => {
		const label = at(i);
		if (c.end <= c.start) blockers.push(`${label}: the end time is not after the start time. Fix it in the original SRT.`);
		const prev = w.cues[i - 1];
		if (prev && c.start < prev.end) checks.push(`${label} starts before cue ${i} ends. Two subtitles show at once.`);
		const r = partProblems({ source: flat(c.source), target: flat(c.target), names: c.names }, w.direction, gl, label);
		blockers.push(...r.fix);
		checks.push(...r.check);
		if (c.target.trim()) checks.push(...cueChecks(c, label));
	});
	// Only the title. A video may say "homework" or "assignment" (the order request is checked when it is made).
	const refused = refusalText(w.title);
	if (refused) blockers.unshift(refused);
	return { blockers, checks };
}

/** The copy: the full translated text in one Word file, with the note first. */
export function subtitleCopy(w: SubWork): Promise<Buffer> {
	const lang = toLang(w.direction);
	const blocks: DocBlock[] = [
		...(w.title ? [{ type: "heading" as const, level: 1, text: w.title }] : []),
		{ type: "paragraph", text: [{ text: SUB_NOTE[lang], italic: true }] },
		...w.cues.map((c) => ({ type: "paragraph" as const, text: flat(c.target) })),
	];
	return writeDocx({ title: w.title || "Subtitles", lang, blocks });
}

const FILE_RE = /^Subtitles(?: text)? \(draft, not certified\) - .+\.(srt|docx)$/;
type Saved = SubWork & { files: SubFile[] };

export function createSubtitleService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork" | "settings">;
	workChanged: (orderId: string) => void;
	ai: () => TrAi;
	dirFor: (orderId: string) => string;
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
		if (!o) throw new SubtitleError("Order not found.");
		if (o.service !== "subtitles") throw new SubtitleError("This order is not a subtitles order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new SubtitleError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its subtitles cannot change.");
		return o;
	};
	const load = (o: Order): { saved: Saved; madeAt: string | null; model: string | null } => {
		const row = deps.repos.serviceWork.get(o.id);
		const raw = (row?.data ?? {}) as Partial<Saved>;
		const parsed = SubWork.safeParse(raw);
		return { saved: { ...(parsed.success ? parsed.data : SubWork.parse({})), files: Array.isArray(raw.files) ? raw.files : [] }, madeAt: row?.madeAt ?? null, model: row?.model ?? null };
	};
	const store = (o: Order, saved: Saved, made?: { model: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		const stamp = now().toISOString();
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...(made ? { madeAt: stamp, model: made.model } : {}) });
		else deps.repos.serviceWork.create({ id: o.id, service: "subtitles", data, madeAt: made ? stamp : null, model: made?.model ?? null });
	};
	const view = (orderId: string): SubView => {
		const o = orderOf(orderId);
		const { saved, madeAt, model } = load(o);
		const { files, ...work } = saved;
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, madeAt, model, ...subtitleProblems(work, glossary()), files: dir ? files.filter((f) => existsSync(join(dir, f.name))) : [] };
	};

	return {
		get: view,

		/** Saves the title, direction and edited text. The times and the original text always stay as loaded. */
		save(orderId: string, work: SubWork): SubView {
			const o = openOrder(orderId);
			const w = SubWork.parse(work);
			const { saved } = load(o);
			if (w.cues.length !== saved.cues.length) throw new SubtitleError("The subtitles changed. Load the SRT again.");
			const cues = saved.cues.map((c, i) => ({ ...c, target: w.cues[i]!.target.replace(/\r/g, ""), names: w.cues[i]!.names }));
			store(o, { ...saved, title: w.title, direction: w.direction, cues });
			deps.workChanged(o.id);
			return view(o.id);
		},

		load(orderId: string, srt: string): SubView {
			const o = openOrder(orderId);
			let parsed: ReturnType<typeof parseSrt>;
			try {
				parsed = parseSrt(srt);
			} catch (err) {
				if (err instanceof SrtError) throw new SubtitleError(err.message);
				throw err;
			}
			const { saved } = load(o);
			const cues: SubCue[] = parsed.map((c) => {
				const same = saved.cues.find((x) => x.start === c.start && x.end === c.end && x.source === c.text);
				return same ?? { start: c.start, end: c.end, source: c.text, target: "", names: [] };
			});
			store(o, { ...saved, cues });
			deps.workChanged(o.id);
			return view(o.id);
		},

		async translate(orderId: string, opts: { all?: boolean } = {}, signal?: AbortSignal): Promise<SubView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			if (!saved.cues.length) throw new SubtitleError("Paste the SRT file first.");
			const cues = saved.cues.map((c) => (opts.all ? { ...c, target: "", names: [] } : { ...c }));
			const todo = cues.map((c, i) => ({ n: i + 1, c })).filter((x) => !x.c.target.trim());
			if (!todo.length) throw new SubtitleError("Every cue has a translation. Use Translate all again, or clear a cue first.");
			if (busy.has(o.id)) throw new SubtitleError("Rozi is already working on these subtitles.");
			busy.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const held: string[] = [];
				const items = todo.map((x) => ({ n: x.n, text: holdPersonal(flat(x.c.source), held).text }));
				const done = await translateItems(ai, items, saved.direction, glossary(), { purpose: "subtitles.draft", signal, refusalCheck: false });
				for (const [n, x] of done) {
					const c = cues[n - 1]!;
					c.target = wrapCue(restorePersonal(x.text, held));
					c.names = x.names.map((nm) => ({ from: restorePersonal(nm.from, held), to: restorePersonal(nm.to, held) }));
				}
				store(o, { ...load(o).saved, cues }, { model });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				busy.delete(o.id);
			}
		},

		/** "Subtitles (draft, not certified) - Title.srt" (UTF-8 with BOM, CRLF) and "Subtitles text (...) - Title.docx". */
		async make(orderId: string): Promise<SubView> {
			const o = openOrder(orderId);
			const { saved } = load(o);
			const { files: _, ...w } = saved;
			const p = subtitleProblems(w, glossary());
			if (p.blockers.length) throw new SubtitleError(`Fix these first (${p.blockers.length}): ${p.blockers[0]}`);
			const dir = deps.dirFor(o.id);
			const who = safeName(w.title || o.customerName);
			const stamp = now().toISOString();
			const srt = Buffer.from(`﻿${formatSrt(w.cues.map((c) => ({ start: c.start, end: c.end, text: wrapCue(c.target) })))}`, "utf8");
			const docx = await subtitleCopy(w);
			const made: SubFile[] = [
				{ name: `Subtitles (${SUB_LABEL}) - ${who}.srt`, kind: "srt", bytes: srt.length, madeAt: stamp },
				{ name: `Subtitles text (${SUB_LABEL}) - ${who}.docx`, kind: "docx", bytes: docx.length, madeAt: stamp },
			];
			writeFileSync(join(dir, made[0]!.name), srt);
			writeFileSync(join(dir, made[1]!.name), docx);
			store(o, { ...saved, files: made });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).saved.files.some((f) => f.name === name)) throw new SubtitleError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new SubtitleError("The file is gone. Make the files again.");
			await deps.openFile?.(path);
		},
	};
}

export type SubtitleService = ReturnType<typeof createSubtitleService>;
