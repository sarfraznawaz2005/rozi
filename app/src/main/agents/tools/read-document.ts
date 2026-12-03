import { realpath, stat, readFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { DocReadError, MAX_DOC_BYTES, readDocument } from "../../docs/read";
import { scrubCustomerText } from "../../privacy/pii";
import { defineTool, type ToolDef } from "./registry";

/**
 * read_document: reads the text of a DOCX, PDF, Excel or text file in the run's work folder (TASK-067).
 * - Only files inside the work folder. Links that point outside it are refused (realpath check).
 * - The text is outside content: wrapped in untrusted tags, and the run is tainted (registry.ts).
 * - Customer runs (RunTask.customer): CNIC, phones, emails and cards are removed before the model sees the text.
 * - Long text comes in parts: `offset` and `maxChars`; `nextOffset` says where the next part starts.
 */
export const READ_DOCUMENT_TOOL = "read_document";
export const DEFAULT_DOC_CHARS = 30_000;

const Input = z.object({
	path: z.string().trim().min(1).max(260).describe("The file, relative to the run's work folder, for example \"old-cv.docx\"."),
	offset: z.number().int().min(0).optional().describe("Start at this character. Default 0. Use nextOffset from the last answer."),
	maxChars: z.number().int().min(1_000).max(100_000).optional().describe(`Most characters to return. Default ${DEFAULT_DOC_CHARS}.`),
});

/** The file's real path, or an error if it is not inside the work folder. */
export async function insideWorkdir(workdir: string, path: string): Promise<string> {
	if (isAbsolute(path)) throw new DocReadError("Give a path relative to the work folder.");
	const root = await realpath(workdir);
	let real: string;
	try {
		real = await realpath(resolve(root, path));
	} catch {
		throw new DocReadError(`No file named ${path} in the work folder.`);
	}
	const rel = relative(root, real);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new DocReadError("Only files inside the run's work folder can be read.");
	return real;
}

export function readDocumentTool(opts: { customer?: boolean } = {}): ToolDef<typeof Input> {
	return defineTool({
		name: READ_DOCUMENT_TOOL,
		description: "Reads the text of a .docx, .pdf, .xlsx, .txt, .md or .csv file in your work folder. Images and scanned PDFs need a vision model.",
		input: Input,
		approval: "none",
		timeoutMs: 90_000,
		untrustedOutput: { source: (i) => `file:${basename(i.path)}` },
		handler: async ({ path, offset = 0, maxChars = DEFAULT_DOC_CHARS }, ctx) => {
			if (!ctx.workdir) throw new Error("This run has no work folder, so it cannot read files.");
			const file = await insideWorkdir(ctx.workdir, path);
			const s = await stat(file);
			if (!s.isFile()) throw new DocReadError(`${path} is not a file.`);
			if (s.size > MAX_DOC_BYTES) throw new DocReadError(`${path} is bigger than ${MAX_DOC_BYTES / 1024 / 1024} MB.`);
			const doc = await readDocument(basename(file), await readFile(file));
			const all = opts.customer ? (await scrubCustomerText(doc.text)).text : doc.text;
			const text = all.slice(offset, offset + maxChars);
			const end = offset + text.length;
			return {
				file: path,
				kind: doc.kind,
				...(doc.pages !== undefined ? { pages: doc.pages } : {}),
				...(doc.sheets ? { sheets: doc.sheets } : {}),
				...(doc.note ? { note: doc.note } : {}),
				totalChars: all.length,
				nextOffset: end < all.length ? end : null,
				text,
			};
		},
	});
}
