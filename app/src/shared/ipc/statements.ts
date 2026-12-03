import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Personal statement editing (TASK-088, PLAN "Local services": edits the student's true text; the owner
 * does an ethics check). Rozi never writes a statement from nothing: the student's own draft (at least
 * PS_MIN_WORDS words) is required. The AI fixes language, order and length only. Code compares the edit
 * with the draft: a number, a name or a claim word (award, president, published ...) that is not in the
 * draft is sent back for repair, and shown to the owner when the owner types it. Output: Word and PDF.
 */

export const PS_MIN_WORDS = 120;
export const PS_SOURCE_MAX = 15_000;

const T = (max: number) => z.string().trim().max(max);

export const PsWork = z.object({
	/** What it is for, for example "MSc Data Science, University of Leeds". */
	purpose: T(160).default(""),
	/** Words at most. null: no limit. */
	wordLimit: z.number().int().min(100).max(3000).nullable().default(null),
	/** The student's own draft. */
	source: z.string().max(PS_SOURCE_MAX).default(""),
	/** The edited text. The owner can change it. */
	edited: z.string().max(PS_SOURCE_MAX * 2).default(""),
	/** What the AI changed, in short lines, for the owner and the student. */
	changes: z.array(z.string().max(300)).max(30).default([]),
	/** The draft the edit was made from. When the draft changes, the edit is old. */
	editedFrom: z.string().max(PS_SOURCE_MAX).default(""),
});
export type PsWork = z.infer<typeof PsWork>;
export type PsWorkInput = z.input<typeof PsWork>;

export const PsFile = z.object({ name: z.string(), kind: z.enum(["pdf", "docx"]), bytes: z.number().int(), madeAt: z.string() });
export type PsFile = z.infer<typeof PsFile>;

export const PsView = z.object({
	orderId: z.string(),
	work: PsWork,
	madeAt: z.string().nullable(),
	model: z.string().nullable(),
	blockers: z.array(z.string()),
	checks: z.array(z.string()),
	words: z.object({ source: z.number().int(), edited: z.number().int() }),
	files: z.array(PsFile),
});
export type PsView = z.infer<typeof PsView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const statementChannels = {
	get: defineChannel("statements:get", OrderId, PsView),
	save: defineChannel("statements:save", OrderId.extend({ work: PsWork }), PsView),
	/** The AI edits the student's draft. Code checks that no fact was added. */
	edit: defineChannel("statements:edit", OrderId, PsView),
	/** Makes "Personal statement - Name.docx" and ".pdf" in the order's folder. */
	make: defineChannel("statements:make", OrderId, PsView),
	open: defineChannel("statements:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

export const wordCount = (s: string) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
