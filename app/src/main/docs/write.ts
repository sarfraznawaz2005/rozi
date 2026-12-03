import { z } from "zod";

/**
 * File writers (TASK-069, PLAN "Tools for the ways").
 * - DOCX: `docx`. A small block list (headings, paragraphs, bullets, tables), so a model can describe a
 *   CV or a letter as JSON and get a real Word file. Urdu gets right-to-left paragraphs and the
 *   Noto Nastaliq Urdu font name (Word uses it when the font is on the PC; else a fallback font).
 * - Excel: `write-excel-file`. Sheets of rows; the first row can be a bold header. Cells can have a
 *   formula (TASK-079), bold text, a fill colour and a number format. Formulas use only the functions
 *   in SAFE_FUNCTIONS and cannot point to another file or program.
 * No macros, no links that run anything, no network use.
 */

const Run = z.object({
	text: z.string().max(5_000),
	bold: z.boolean().optional(),
	italic: z.boolean().optional(),
});
/** A paragraph's text: plain, or runs with bold and italic parts. */
const Text = z.union([z.string().max(10_000), z.array(Run).min(1).max(100)]);

export const DocBlock = z.discriminatedUnion("type", [
	z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(3), text: z.string().min(1).max(500) }),
	z.object({ type: z.literal("paragraph"), text: Text }),
	z.object({ type: z.literal("bullets"), items: z.array(Text).min(1).max(200) }),
	z.object({ type: z.literal("table"), header: z.array(z.string().max(500)).max(20).optional(), rows: z.array(z.array(z.string().max(2_000)).max(20)).min(1).max(500) }),
	z.object({ type: z.literal("pageBreak") }),
]);
export type DocBlock = z.infer<typeof DocBlock>;

export const DocxSpec = z.object({
	title: z.string().max(200).optional(),
	lang: z.enum(["en", "ur"]).default("en"),
	blocks: z.array(DocBlock).min(1).max(2_000),
});
export type DocxSpec = z.input<typeof DocxSpec>;

/** Functions a formula may use. No HYPERLINK, WEBSERVICE, INDIRECT, CALL or other function that reaches out. */
export const SAFE_FUNCTIONS = new Set(["SUM", "SUMIF", "SUMIFS", "COUNT", "COUNTA", "COUNTIF", "COUNTIFS", "AVERAGE", "IF", "IFERROR", "AND", "OR", "NOT", "MAX", "MIN", "ROUND", "ABS", "TODAY"]);

/** Why a formula is not allowed, or null. Formulas are written without the "=" in front. */
export function formulaProblem(f: string): string | null {
	if (f.startsWith("=")) return "Write the formula without = in front.";
	const code = f.replace(/"[^"]*"/g, '""').replace(/'[^']*'!/g, "S!");
	if (/[[\]|{}\\]/.test(code)) return "A formula cannot point to another file or program.";
	for (const m of code.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) if (!SAFE_FUNCTIONS.has(m[1]!.toUpperCase())) return `The formula function ${m[1]} is not allowed.`;
	return null;
}
const Formula = z
	.string()
	.min(1)
	.max(2_000)
	.superRefine((f, ctx) => {
		const p = formulaProblem(f);
		if (p) ctx.addIssue({ code: "custom", message: p });
	});
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "A colour is #RRGGBB.");
const FORMATS = { money: "#,##0", whole: "0", date: "dd-mm-yyyy" } as const;
const Plain = z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]);
/** A cell with a style or a formula. Empty input cells stay plain null, so typed numbers add up. */
const Styled = z
	.object({
		value: z.union([z.string().max(10_000), z.number(), z.boolean()]).optional(),
		formula: Formula.optional(),
		bold: z.boolean().optional(),
		fill: Hex.optional(),
		format: z.enum(["money", "whole", "date"]).optional(),
	})
	.refine((c) => (c.value === undefined) !== (c.formula === undefined), "A styled cell has a value or a formula (one of them).");
const Cell = z.union([Plain, Styled]);
/** Colour the cells in a range when a formula is true for the row, for example $I2="Reorder". */
const Highlight = z.object({
	from: z.object({ row: z.number().int().min(1), column: z.number().int().min(1) }),
	to: z.object({ row: z.number().int().min(1), column: z.number().int().min(1) }),
	formula: Formula,
	fill: Hex,
});
export const XlsxSpec = z.object({
	sheets: z
		.array(
			z.object({
				name: z.string().trim().min(1).max(31).regex(/^[^\\/?*[\]:]+$/, "A sheet name cannot have \\ / ? * [ ] or :"),
				/** The first row is a bold header that stays on top when scrolling. */
				header: z.boolean().default(true),
				rightToLeft: z.boolean().optional(),
				rows: z.array(z.array(Cell).max(100)).min(1).max(20_000),
				/** Column widths in characters. Missing: from the text. */
				widths: z.array(z.number().min(3).max(100)).max(100).optional(),
				highlight: z.array(Highlight).max(20).optional(),
			}),
		)
		.min(1)
		.max(20)
		.refine((s) => new Set(s.map((x) => x.name.toLowerCase())).size === s.length, "Two sheets have the same name."),
});
export type XlsxSpec = z.input<typeof XlsxSpec>;

const URDU_FONT = "Noto Nastaliq Urdu";
const LATIN_FONT = "Calibri";

/** Makes a .docx file. Throws a zod error for a bad spec. */
export async function writeDocx(input: DocxSpec): Promise<Buffer> {
	const spec = DocxSpec.parse(input);
	const d = await import("docx");
	const rtl = spec.lang === "ur";
	const font = rtl ? URDU_FONT : LATIN_FONT;
	const runs = (t: z.infer<typeof Text>) => (typeof t === "string" ? [{ text: t }] : t).map((r) => new d.TextRun({ text: r.text, bold: r.bold, italics: r.italic, font, rightToLeft: rtl }));
	const para = (t: z.infer<typeof Text>, extra: Record<string, unknown> = {}) => new d.Paragraph({ children: runs(t), bidirectional: rtl, ...extra });
	const cell = (text: string, bold = false) => new d.TableCell({ children: [new d.Paragraph({ children: [new d.TextRun({ text, bold, font, rightToLeft: rtl })], bidirectional: rtl })] });
	const HEAD = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3] as const;

	const children = spec.blocks.flatMap((b) => {
		switch (b.type) {
			case "heading":
				return [para(b.text, { heading: HEAD[b.level - 1] })];
			case "paragraph":
				return [para(b.text)];
			case "bullets":
				return b.items.map((i) => para(i, { bullet: { level: 0 } }));
			case "pageBreak":
				return [new d.Paragraph({ children: [new d.PageBreak()] })];
			case "table": {
				const width = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 1);
				const pad = (r: string[]) => [...r, ...Array<string>(width - r.length).fill("")];
				const rows = [...(b.header ? [new d.TableRow({ tableHeader: true, children: pad(b.header).map((h) => cell(h, true)) })] : []), ...b.rows.map((r) => new d.TableRow({ children: pad(r).map((c) => cell(c)) }))];
				return [new d.Table({ rows, width: { size: 100, type: d.WidthType.PERCENTAGE }, visuallyRightToLeft: rtl }), new d.Paragraph({})];
			}
		}
	});
	const doc = new d.Document({
		title: spec.title,
		creator: "Rozi",
		styles: { default: { document: { run: { font, size: rtl ? 26 : 22 } } } },
		sections: [{ children }],
	});
	return d.Packer.toBuffer(doc);
}

/** Makes an .xlsx file. Throws a zod error for a bad spec. */
export async function writeXlsx(input: XlsxSpec): Promise<Buffer> {
	const spec = XlsxSpec.parse(input);
	const { default: writeXlsxFile } = await import("write-excel-file/node");
	const sheets = spec.sheets.map((s) => {
		const width = Math.max(...s.rows.map((r) => r.length), 1);
		const text = (v: z.infer<typeof Cell> | undefined) => (v !== null && typeof v === "object" ? String(v.value ?? "") : String(v ?? ""));
		const columns = Array.from({ length: width }, (_, c) => ({ width: s.widths?.[c] ?? Math.min(60, Math.max(8, ...s.rows.slice(0, 200).map((r) => text(r[c]).length + 2))) }));
		const data = s.rows.map((r, i) =>
			r.map((v) => {
				const head = s.header && i === 0;
				if (v === null) return null;
				if (typeof v !== "object") return { value: v, ...(head ? { fontWeight: "bold" as const } : {}) };
				const style = { ...(v.bold || head ? { fontWeight: "bold" as const } : {}), ...(v.fill ? { backgroundColor: v.fill } : {}), ...(v.format ? { format: FORMATS[v.format] } : {}) };
				return v.formula !== undefined ? { type: "Formula" as const, value: v.formula, ...style } : { value: v.value, ...style };
			}),
		);
		const conditionalFormatting = s.highlight?.map((h) => ({ cellRange: { from: h.from, to: h.to }, condition: { formula: `=${h.formula}` }, style: { backgroundColor: h.fill } }));
		return { sheet: s.name, data, columns, rightToLeft: s.rightToLeft, ...(s.header && s.rows.length > 1 ? { stickyRowsCount: 1 } : {}), ...(conditionalFormatting?.length ? { conditionalFormatting } : {}) };
	});
	return writeXlsxFile(sheets).toBuffer();
}
