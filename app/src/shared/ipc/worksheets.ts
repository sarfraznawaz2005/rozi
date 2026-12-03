import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Worksheets and exam papers (TASK-083, PLAN "Local services": the agent drafts, a teacher checks).
 * The teacher (the customer) gives the class, subject, topic and how many questions of each type, and can
 * paste the chapter's notes. The AI drafts the questions and answers. Code checks the form of every
 * question (4 different options and one right letter, a blank to fill, True or False) and counts the
 * marks itself. The owner and the teacher edit. Output: the paper (PDF) and an answer key (PDF) that says
 * it is a draft for the teacher to check. This is for teachers, never a student's homework (TASK-075).
 */

export const WsLang = z.enum(["en", "ur"]);
export type WsLang = z.infer<typeof WsLang>;
export const WS_TYPES = ["mcq", "blank", "truefalse", "short", "long"] as const;
export const WsType = z.enum(WS_TYPES);
export type WsType = z.infer<typeof WsType>;

export const WS_TYPE_INFO: Record<WsType, { en: string; ur: string; marks: number; label: string }> = {
	mcq: { en: "Multiple choice questions", ur: "کثیر الانتخابی سوالات", marks: 1, label: "Multiple choice" },
	blank: { en: "Fill in the blanks", ur: "خالی جگہ پُر کریں", marks: 1, label: "Fill in the blank" },
	truefalse: { en: "True or false", ur: "درست یا غلط", marks: 1, label: "True or false" },
	short: { en: "Short questions", ur: "مختصر سوالات", marks: 2, label: "Short question" },
	long: { en: "Long questions", ur: "تفصیلی سوالات", marks: 5, label: "Long question" },
};
export const WS_MAX_PER_TYPE = 30;
export const WS_NOTES_MAX = 12_000;
/** A blank in the question text: three or more underscores. */
export const BLANK = /_{3,}/;

const T = (max: number) => z.string().trim().max(max);

export const WsQuestion = z.object({
	type: WsType,
	text: z.string().max(600),
	/** Multiple choice only: 4 options. */
	options: z.array(z.string().max(160)).max(4).default([]),
	/** mcq: the letter A-D. truefalse: "True" or "False". Others: the answer or the points a good answer has. */
	answer: z.string().max(1200).default(""),
});
export type WsQuestion = z.infer<typeof WsQuestion>;

const Count = z.number().int().min(0).max(WS_MAX_PER_TYPE);
const Mark = z.number().min(0.5).max(20);

export const WsWork = z.object({
	lang: WsLang.default("en"),
	school: T(80).default(""),
	subject: T(60).default(""),
	/** The class, for example "Class 6" or "Grade 8". */
	grade: T(30).default(""),
	topic: T(120).default(""),
	minutes: z.number().int().min(5).max(240).default(30),
	/** The chapter text or the teacher's notes. Optional. */
	notes: z.string().max(WS_NOTES_MAX).default(""),
	/** How many questions of each type the teacher wants. */
	counts: z.object({ mcq: Count.default(10), blank: Count.default(5), truefalse: Count.default(5), short: Count.default(3), long: Count.default(0) }).default({ mcq: 10, blank: 5, truefalse: 5, short: 3, long: 0 }),
	/** Marks for one question of each type. */
	marks: z.object({ mcq: Mark.default(1), blank: Mark.default(1), truefalse: Mark.default(1), short: Mark.default(2), long: Mark.default(5) }).default({ mcq: 1, blank: 1, truefalse: 1, short: 2, long: 5 }),
	questions: z.array(WsQuestion).max(WS_MAX_PER_TYPE * WS_TYPES.length).default([]),
});
export type WsWork = z.infer<typeof WsWork>;
export type WsWorkInput = z.input<typeof WsWork>;

export const WsFile = z.object({ name: z.string(), kind: z.enum(["pdf"]), bytes: z.number().int(), madeAt: z.string(), pages: z.number().int().optional() });
export type WsFile = z.infer<typeof WsFile>;

export const WsView = z.object({
	orderId: z.string(),
	work: WsWork,
	madeAt: z.string().nullable(),
	model: z.string().nullable(),
	/** Marks for the whole paper, counted by code. */
	totalMarks: z.number(),
	blockers: z.array(z.string()),
	checks: z.array(z.string()),
	files: z.array(WsFile),
});
export type WsView = z.infer<typeof WsView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const worksheetChannels = {
	get: defineChannel("worksheets:get", OrderId, WsView),
	save: defineChannel("worksheets:save", OrderId.extend({ work: WsWork }), WsView),
	/** The AI writes the questions that are still missing (all: every question again). */
	write: defineChannel("worksheets:write", OrderId.extend({ all: z.boolean().default(false) }), WsView),
	/** The paper page 1 as a PNG. */
	preview: defineChannel("worksheets:preview", OrderId, z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Makes "Worksheet - Topic.pdf" and "Answer key - Topic.pdf" in the order's folder. */
	make: defineChannel("worksheets:make", OrderId, WsView),
	open: defineChannel("worksheets:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

/** Marks for the paper: the questions there are, times the marks for their type. */
export function totalMarks(w: Pick<WsWork, "questions" | "marks">): number {
	return Math.round(w.questions.reduce((n, q) => n + w.marks[q.type], 0) * 100) / 100;
}
