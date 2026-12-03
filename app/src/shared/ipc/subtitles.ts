import { z } from "zod";
import { defineChannel } from "./channels";
import { TrDirection, TrName } from "./translation";

/**
 * Subtitles and Urdu copy (TASK-086, PLAN "Local services": the agent drafts, the owner reviews and
 * labels uncertified work "not certified"). The owner pastes the video's SRT file (English or Urdu).
 * Code reads the cues; only the cue text goes to the AI, never the times, so the timing cannot change.
 * The AI translates with the same number, name and glossary checks as the translation service.
 * Output: the translated SRT and a Word "copy" (the full text, for a description or a script). Both
 * file names, and the copy's first line, say "draft, not certified". No line is added to the video.
 */

export const SUB_CUES_MAX = 2_000;
export const SUB_CUE_MAX = 400;
export const SUB_SRT_MAX = 200_000;
/** Netflix-style limits: 42 letters on a line, 2 lines, about 20 letters a second. */
export const SUB_LINE_MAX = 42;
export const SUB_CPS_MAX = 20;
export const SUB_LABEL = "draft, not certified";
export const SUB_NOTE = {
	en: "Draft translation made with AI help and checked by hand. It is not a certified translation.",
	ur: "یہ اے آئی کی مدد سے بنا مسودہ ترجمہ ہے جسے ہاتھ سے چیک کیا گیا۔ یہ تصدیق شدہ ترجمہ نہیں ہے۔",
};

export const SubCue = z.object({
	/** Milliseconds from the start of the video. */
	start: z.number().int().min(0),
	end: z.number().int().min(0),
	/** The original text. Lines are cut by "\n". */
	source: z.string().max(SUB_CUE_MAX),
	target: z.string().max(SUB_CUE_MAX * 2).default(""),
	/** The names in this cue and how the translation writes them. */
	names: z.array(TrName).max(20).default([]),
});
export type SubCue = z.infer<typeof SubCue>;

export const SubWork = z.object({
	direction: TrDirection.default("en-ur"),
	/** For the file names, for example "Cooking video 3". */
	title: z.string().trim().max(120).default(""),
	cues: z.array(SubCue).max(SUB_CUES_MAX).default([]),
});
export type SubWork = z.infer<typeof SubWork>;
export type SubWorkInput = z.input<typeof SubWork>;

export const SubFile = z.object({ name: z.string(), kind: z.enum(["srt", "docx"]), bytes: z.number().int(), madeAt: z.string() });
export type SubFile = z.infer<typeof SubFile>;

export const SubView = z.object({
	orderId: z.string(),
	work: SubWork,
	madeAt: z.string().nullable(),
	model: z.string().nullable(),
	blockers: z.array(z.string()),
	checks: z.array(z.string()),
	files: z.array(SubFile),
});
export type SubView = z.infer<typeof SubView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const subtitleChannels = {
	get: defineChannel("subtitles:get", OrderId, SubView),
	/** Saves the title, direction and the owner's edited lines. */
	save: defineChannel("subtitles:save", OrderId.extend({ work: SubWork }), SubView),
	/** Reads a new SRT. A cue with the same time and text keeps its translation. */
	load: defineChannel("subtitles:load", OrderId.extend({ srt: z.string().max(SUB_SRT_MAX) }), SubView),
	/** The AI translates every cue with no translation (all: every cue again). */
	translate: defineChannel("subtitles:translate", OrderId.extend({ all: z.boolean().default(false) }), SubView),
	/** Makes the SRT and the Word copy in the order's folder. */
	make: defineChannel("subtitles:make", OrderId, SubView),
	open: defineChannel("subtitles:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

/* ---------- SRT ---------- */

const TIME = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
const ARROW = new RegExp(`^\\s*${TIME.source}\\s*-->\\s*${TIME.source}`);
const ms = (h: string, m: string, s: string, f: string) => ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(f.padEnd(3, "0"));

export class SrtError extends Error {}

/** Reads SRT (and simple WebVTT) text. Cue numbers are not needed. Throws SrtError with the line number. */
export function parseSrt(text: string): { start: number; end: number; text: string }[] {
	const lines = text.replace(/^﻿/, "").split(/\r?\n/);
	const cues: { start: number; end: number; text: string }[] = [];
	let i = 0;
	if (/^WEBVTT/.test(lines[0] ?? "")) while (i < lines.length && lines[i]!.trim()) i++;
	while (i < lines.length) {
		if (!lines[i]!.trim()) {
			i++;
			continue;
		}
		if (/^\d+\s*$/.test(lines[i]!) && ARROW.test(lines[i + 1] ?? "")) i++;
		const m = ARROW.exec(lines[i]!);
		if (!m) throw new SrtError(`Line ${i + 1} should be a time line like "00:00:01,000 --> 00:00:03,500".`);
		const start = ms(m[1]!, m[2]!, m[3]!, m[4]!);
		const end = ms(m[5]!, m[6]!, m[7]!, m[8]!);
		const at = i + 1;
		i++;
		const body: string[] = [];
		while (i < lines.length && lines[i]!.trim()) body.push(lines[i++]!.trim());
		const t = body.join("\n").replace(/<[^>]{1,20}>/g, "");
		if (!t.trim()) continue;
		if (t.length > SUB_CUE_MAX) throw new SrtError(`The cue at line ${at} is too long.`);
		cues.push({ start, end, text: t });
		if (cues.length > SUB_CUES_MAX) throw new SrtError(`The file has more than ${SUB_CUES_MAX} cues. Split the video into two orders.`);
	}
	if (!cues.length) throw new SrtError("No subtitles found. Paste the text of an SRT file.");
	return cues;
}

export function srtTime(t: number): string {
	const p = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${p(Math.floor(t / 3_600_000))}:${p(Math.floor(t / 60_000) % 60)}:${p(Math.floor(t / 1000) % 60)},${p(t % 1000, 3)}`;
}

/** SRT text with CRLF line ends (players on Windows expect them). */
export function formatSrt(cues: { start: number; end: number; text: string }[]): string {
	return cues.map((c, i) => `${i + 1}\r\n${srtTime(c.start)} --> ${srtTime(c.end)}\r\n${c.text.replace(/\r?\n/g, "\r\n")}\r\n`).join("\r\n");
}

/** Puts a long line on two lines, cut at the space nearest the middle. Text with a line break stays as it is. */
export function wrapCue(text: string, max = SUB_LINE_MAX): string {
	const t = text.trim();
	if (t.includes("\n") || t.length <= max) return t;
	const mid = Math.floor(t.length / 2);
	let best = -1;
	for (let k = 0; k < t.length; k++) if (t[k] === " " && (best < 0 || Math.abs(k - mid) < Math.abs(best - mid))) best = k;
	return best < 0 ? t : `${t.slice(0, best)}\n${t.slice(best + 1)}`;
}
