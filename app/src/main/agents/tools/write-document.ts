import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { DocxSpec, writeDocx, writeXlsx, XlsxSpec } from "../../docs/write";
import { defineTool, type ToolDef } from "./registry";

/**
 * write_document: saves a Word (.docx) or Excel (.xlsx) file in the run's work folder (TASK-069).
 * - Only inside the work folder: no "..", no absolute path, and the real folder is checked after it is made.
 * - Only .docx and .xlsx, so an agent cannot write scripts or programs with it.
 * - The file is an artifact of the run (progress.ts).
 */
export const WRITE_DOCUMENT_TOOL = "write_document";

const FILE = /^[\w\- .()؀-ۿ]+$/;

const Input = z.object({
	path: z.string().trim().min(6).max(200).describe('Where to save, relative to your work folder: "cv.docx" or "prices.xlsx". The ending picks the file type.'),
	document: DocxSpec.optional().describe("For .docx: optional title, lang (en or ur), and blocks (heading, paragraph, bullets, table, pageBreak)."),
	workbook: XlsxSpec.optional().describe("For .xlsx: sheets, each with a name and rows of cells. The first row is a bold header unless header is false."),
});

/** The full path for a new file, or an error if the path leaves the work folder. Makes the sub folders. */
export async function newFileInWorkdir(workdir: string, path: string, ext: string): Promise<string> {
	if (isAbsolute(path) || /^[a-z]:/i.test(path)) throw new Error("Give a path relative to the work folder.");
	const parts = normalize(path).split(sep);
	if (parts.some((p) => p === ".." || p === "")) throw new Error("The path must stay inside the work folder.");
	const name = basename(path);
	if (extname(name).toLowerCase() !== ext) throw new Error(`The file name must end with ${ext}.`);
	if (!FILE.test(name)) throw new Error("Use letters, numbers, spaces, - _ . ( ) in the file name.");
	const root = await realpath(workdir);
	const folder = resolve(root, dirname(path));
	await mkdir(folder, { recursive: true });
	const realFolder = await realpath(folder);
	const rel = relative(root, realFolder);
	if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("The path must stay inside the work folder.");
	return resolve(realFolder, name);
}

export function writeDocumentTool(): ToolDef<typeof Input> {
	return defineTool({
		name: WRITE_DOCUMENT_TOOL,
		description: "Saves a Word (.docx) or Excel (.xlsx) file in your work folder. Describe the content as blocks or rows; Rozi makes the file.",
		input: Input,
		approval: "none",
		artifact: true,
		timeoutMs: 60_000,
		handler: async (input, ctx) => {
			if (!ctx.workdir) throw new Error("This run has no work folder, so it cannot save files.");
			const ext = extname(input.path).toLowerCase();
			let bytes: Buffer;
			if (ext === ".docx") {
				if (!input.document || input.workbook) throw new Error("A .docx file needs `document` and no `workbook`.");
				bytes = await writeDocx(input.document);
			} else if (ext === ".xlsx") {
				if (!input.workbook || input.document) throw new Error("An .xlsx file needs `workbook` and no `document`.");
				bytes = await writeXlsx(input.workbook);
			} else throw new Error("The file name must end with .docx or .xlsx.");
			const file = await newFileInWorkdir(ctx.workdir, input.path, ext);
			await writeFile(file, bytes);
			return { saved: input.path, format: ext.slice(1), bytes: bytes.length };
		},
	});
}
