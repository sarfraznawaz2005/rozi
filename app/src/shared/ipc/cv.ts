import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * CV and cover letter service (TASK-077, PLAN "How each service works").
 *
 * The resume is Rozi's own copy of a small part of the JSON Resume schema (jsonresume.org, v1.0.0):
 * the same field names, fewer fields. It is not loaded from the web. The CV page is one column.
 * Urdu pages are right to left.
 *
 * Flow: the owner pastes the customer's facts (and can add the old CV file), the AI makes a draft,
 * code checks the draft against the facts, the owner edits it, and Rozi makes the PDF files in the
 * order's folder. The owner checks every fact before delivery.
 */

export const CvLang = z.enum(["en", "ur"]);
export type CvLang = z.infer<typeof CvLang>;

const T = (max: number) => z.string().trim().max(max);
/** A date as the customer wrote it: "2019", "Mar 2021", "2021-03", "Present". */
const When = T(30).default("");

export const Resume = z.object({
	basics: z.object({
		name: T(80).min(1, "Enter the customer's name."),
		/** The job title the CV is for, for example "Accountant". */
		label: T(80).default(""),
		email: T(120).default(""),
		phone: T(40).default(""),
		location: z.object({ city: T(60).default("") }).default({ city: "" }),
		summary: T(800).default(""),
	}),
	work: z
		.array(
			z.object({
				name: T(100).min(1, "Each job needs the company or place name."),
				position: T(100).default(""),
				startDate: When,
				endDate: When,
				highlights: z.array(T(300).min(1)).max(8).default([]),
			}),
		)
		.max(12)
		.default([]),
	education: z
		.array(
			z.object({
				institution: T(120).min(1, "Each education line needs the school or university."),
				studyType: T(80).default(""),
				area: T(100).default(""),
				startDate: When,
				endDate: When,
				score: T(40).default(""),
			}),
		)
		.max(8)
		.default([]),
	skills: z.array(z.object({ name: T(80).min(1) })).max(30).default([]),
	languages: z.array(z.object({ language: T(40).min(1), fluency: T(40).default("") })).max(8).default([]),
	certificates: z.array(z.object({ name: T(120).min(1), issuer: T(100).default(""), date: When })).max(10).default([]),
});
export type Resume = z.infer<typeof Resume>;
export type ResumeInput = z.input<typeof Resume>;

export const CoverLetter = z.object({
	/** "Hiring Manager, ABC Bank, Multan". */
	to: T(200).default(""),
	subject: T(150).default(""),
	paragraphs: z.array(T(1500).min(1)).min(1, "The letter needs at least one paragraph.").max(6),
	/** "Yours sincerely". */
	closing: T(60).default(""),
});
export type CoverLetter = z.infer<typeof CoverLetter>;

/** What the AI writes. */
export const CvDraft = z.object({ resume: Resume, letter: CoverLetter });
export type CvDraft = z.infer<typeof CvDraft>;

export const CV_SOURCE_MAX = 30_000;

export const CvWork = z.object({
	lang: CvLang,
	/** The job the customer wants. Optional. */
	targetJob: T(120).default(""),
	/** The customer's facts: the request, the text of the old CV, and notes. Only these facts go in the CV. */
	source: z.string().max(CV_SOURCE_MAX).default(""),
	resume: Resume.nullable().default(null),
	letter: CoverLetter.nullable().default(null),
});
export type CvWork = z.infer<typeof CvWork>;
export type CvWorkInput = z.input<typeof CvWork>;

export const CvFile = z.object({ name: z.string(), kind: z.enum(["cv", "letter"]), bytes: z.number().int(), madeAt: z.string() });
export type CvFile = z.infer<typeof CvFile>;

export const CvView = z.object({
	orderId: z.string(),
	work: CvWork,
	/** Set when the AI made the draft. */
	madeAt: z.string().nullable(),
	model: z.string().nullable(),
	/** Problems code found in the saved draft, for the owner to fix. Empty: none found. */
	problems: z.array(z.string()),
	files: z.array(CvFile),
});
export type CvView = z.infer<typeof CvView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const cvChannels = {
	get: defineChannel("cv:get", OrderId, CvView),
	/** Save the owner's edits. The work changed, so the order's checks start again. */
	save: defineChannel("cv:save", OrderId.extend({ work: CvWork }), CvView),
	/** Read an old CV file (DOCX, PDF or text) and add its text to the facts. The file is kept in the order's folder. */
	addFile: defineChannel(
		"cv:file:add",
		OrderId.extend({ name: z.string().min(1).max(200), bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= 25 * 1024 * 1024, "The file is bigger than 25 MB.") }),
		z.object({ view: CvView, note: z.string().nullable() }),
	),
	/** The AI makes a draft from the facts. Code checks it, and sends it back for repair if needed. */
	draft: defineChannel("cv:draft", OrderId, CvView),
	/** A picture of page 1 of the CV or the letter, from the saved work. */
	preview: defineChannel("cv:preview", OrderId.extend({ kind: z.enum(["cv", "letter"]) }), z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Make the PDF files in the order's folder. */
	make: defineChannel("cv:make", OrderId, CvView),
	/** Open one of the order's CV PDF files in the PC's PDF app. */
	open: defineChannel("cv:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};
