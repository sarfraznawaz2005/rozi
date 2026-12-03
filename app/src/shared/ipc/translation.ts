import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/**
 * English-Urdu translation service (TASK-078, PLAN "How each service works": an app glossary, code
 * checks on numbers and names, and a back-translation check; the owner proofreads).
 *
 * Flow: the owner pastes the original text (or adds a DOCX, PDF or text file). Code cuts it into parts,
 * one part per line. The AI translates the parts. Code checks every part: the same numbers, every name
 * and glossary term, and no hidden personal data left as a label. A second AI call translates the
 * result back, so the owner can compare it with the original. The owner edits, then Rozi makes a PDF
 * and a Word file in the order's folder. Rozi never does legal or certified translation (TASK-075).
 */

export const TrDirection = z.enum(["en-ur", "ur-en"]);
export type TrDirection = z.infer<typeof TrDirection>;

const T = (max: number) => z.string().trim().max(max);

/** One app glossary line: an English term and the Urdu words Rozi must use for it (and back). */
export const GlossaryEntry = z.object({ en: T(80).min(1, "Each glossary line needs the English term."), ur: T(80).min(1, "Each glossary line needs the Urdu term.") });
export type GlossaryEntry = z.infer<typeof GlossaryEntry>;
export const Glossary = z.array(GlossaryEntry).max(300);
export type Glossary = z.infer<typeof Glossary>;

/** How the translation writes one name: "Ali Traders" -> "علی ٹریڈرز". */
export const TrName = z.object({ from: T(120).min(1), to: T(120).min(1) });
export type TrName = z.infer<typeof TrName>;

export const TR_PART_MAX = 4_000;
export const TR_SOURCE_MAX = 30_000;
export const TR_PARTS_MAX = 400;

export const TrPart = z.object({
	/** One line of the original. Code sets it from the source. */
	source: z.string().max(TR_PART_MAX),
	target: z.string().max(TR_PART_MAX * 2).default(""),
	/** The names in this line and how the translation writes them. */
	names: z.array(TrName).max(40).default([]),
	/** The back-translation, and the target it was made from (so an old one is shown as old). */
	back: z.string().max(TR_PART_MAX * 2).default(""),
	backOf: z.string().max(TR_PART_MAX * 2).default(""),
});
export type TrPart = z.infer<typeof TrPart>;

export const TrWork = z.object({
	direction: TrDirection,
	/** A title for the files, for example "Shop rent letter". Optional. */
	title: T(120).default(""),
	/** The original text. */
	source: z.string().max(TR_SOURCE_MAX).default(""),
	parts: z.array(TrPart).max(TR_PARTS_MAX).default([]),
});
export type TrWork = z.infer<typeof TrWork>;
export type TrWorkInput = z.input<typeof TrWork>;

export const TrFile = z.object({ name: z.string(), kind: z.enum(["pdf", "docx"]), bytes: z.number().int(), madeAt: z.string() });
export type TrFile = z.infer<typeof TrFile>;

export const TrView = z.object({
	orderId: z.string(),
	work: TrWork,
	madeAt: z.string().nullable(),
	model: z.string().nullable(),
	/** Must be fixed before the files can be made. */
	blockers: z.array(z.string()),
	/** Code found these. The owner reads them and decides. */
	checks: z.array(z.string()),
	files: z.array(TrFile),
});
export type TrView = z.infer<typeof TrView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const translationChannels = {
	get: defineChannel("translation:get", OrderId, TrView),
	/** Save the owner's edits. Parts follow the source lines; a line that did not change keeps its translation. */
	save: defineChannel("translation:save", OrderId.extend({ work: TrWork }), TrView),
	/** Read a DOCX, PDF or text file and use its text as the original. The file is kept in the order's folder. */
	addFile: defineChannel(
		"translation:file:add",
		OrderId.extend({ name: z.string().min(1).max(200), bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= 25 * 1024 * 1024, "The file is bigger than 25 MB.") }),
		z.object({ view: TrView, note: z.string().nullable() }),
	),
	/** The AI translates every part that has no translation yet (all: every part again), then translates the result back. */
	translate: defineChannel("translation:translate", OrderId.extend({ all: z.boolean().default(false) }), TrView),
	/** The AI translates the current translation back, so the owner can compare it with the original. */
	back: defineChannel("translation:back", OrderId, TrView),
	preview: defineChannel("translation:preview", OrderId, z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Make the PDF and the Word file in the order's folder. */
	make: defineChannel("translation:make", OrderId, TrView),
	open: defineChannel("translation:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
	/** The app glossary: the same terms for every customer. */
	glossary: defineChannel("translation:glossary:get", NoInput, Glossary),
	saveGlossary: defineChannel("translation:glossary:save", z.object({ glossary: Glossary }), Glossary),
};
