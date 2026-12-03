import { extname } from "node:path";

/**
 * Reads the text of a document (TASK-067, PLAN "Tools for the ways").
 * - DOCX: mammoth (raw text, no images, no links followed).
 * - PDF: unpdf (pdf.js serverless build), page by page, from bytes only. A PDF with almost no text
 *   is a scan: the result says so, and the caller sends it to a vision model.
 * - Excel (.xlsx): read-excel-file, every sheet, one row per line, cells split by tabs.
 * - .txt, .md, .csv: UTF-8 text.
 * - Images: not read here. Tesseract is weak on Urdu Nastaliq, so scans go to a vision model.
 * Old .doc and .xls files are not supported. Nothing here makes a network request.
 */

export const MAX_DOC_BYTES = 25 * 1024 * 1024;
export const DOC_KINDS = ["docx", "pdf", "xlsx", "text"] as const;
const IMAGE = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"];
const TEXT = [".txt", ".md", ".csv"];
/** A PDF page with fewer letters than this is taken as a scan (or a picture page). */
const SCAN_CHARS_PER_PAGE = 10;

export type DocKind = (typeof DOC_KINDS)[number] | "image";

export interface ReadDoc {
	kind: DocKind;
	text: string;
	/** PDF: number of pages. */
	pages?: number;
	/** Excel: sheet names, in order. */
	sheets?: string[];
	/** Something the reader must know: a scan, an image, warnings. */
	note?: string;
}

export class DocReadError extends Error {}

const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isPdf = (b: Uint8Array) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46; // %PDF

/** Kind from the file name, checked against the first bytes, so a renamed file cannot pick the wrong reader. */
export function kindOf(name: string, bytes: Uint8Array): DocKind {
	const ext = extname(name).toLowerCase();
	if (IMAGE.includes(ext)) return "image";
	if (TEXT.includes(ext)) return "text";
	if (ext === ".docx" || ext === ".xlsx") {
		if (!isZip(bytes)) throw new DocReadError(`${name} is not a real ${ext} file.`);
		return ext === ".docx" ? "docx" : "xlsx";
	}
	if (ext === ".pdf") {
		if (!isPdf(bytes)) throw new DocReadError(`${name} is not a real PDF file.`);
		return "pdf";
	}
	if (ext === ".doc" || ext === ".xls") throw new DocReadError(`Old ${ext} files are not supported. Save the file as ${ext}x and try again.`);
	throw new DocReadError(`Rozi cannot read ${ext || "files without an extension"}. It reads .docx, .pdf, .xlsx, .txt, .md and .csv.`);
}

const tidy = (s: string) =>
	s
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

function cell(v: unknown): string {
	if (v === null || v === undefined) return "";
	if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, v.getUTCHours() || v.getUTCMinutes() ? 16 : 10);
	return String(v).replace(/[\t\r\n]+/g, " ");
}

async function readDocx(bytes: Buffer): Promise<ReadDoc> {
	const mammoth = (await import("mammoth")).default;
	const r = await mammoth.extractRawText({ buffer: bytes });
	const warn = r.messages.filter((m) => m.type === "error").length;
	return { kind: "docx", text: tidy(r.value), ...(warn ? { note: `${warn} part(s) of the file could not be read.` } : {}) };
}

async function readPdf(bytes: Buffer): Promise<ReadDoc> {
	const { extractText, getDocumentProxy } = await import("unpdf");
	// A copy: pdf.js takes over (detaches) the buffer it gets.
	const doc = await getDocumentProxy(new Uint8Array(bytes), { disableFontFace: true, useSystemFonts: false });
	try {
		const { totalPages, text } = await extractText(doc, { mergePages: false });
		const pages = text.map(tidy);
		const body = pages.length > 1 ? pages.map((p, i) => `--- Page ${i + 1} ---\n${p}`).join("\n\n") : (pages[0] ?? "");
		const low = pages.flatMap((p, i) => (p.replace(/\s/g, "").length < SCAN_CHARS_PER_PAGE ? [i + 1] : []));
		const many = low.length > 1;
		const note =
			low.length === pages.length
				? "This PDF has little or no text. It is probably a scan. Read it with a vision model."
				: low.length
					? `Page${many ? "s" : ""} ${low.join(", ")} ${many ? "have" : "has"} little or no text. ${many ? "They" : "It"} may be scanned. Read ${many ? "them" : "it"} with a vision model.`
					: null;
		return { kind: "pdf", text: body, pages: totalPages, ...(note ? { note } : {}) };
	} finally {
		await doc.loadingTask.destroy().catch(() => {});
	}
}

async function readXlsx(bytes: Buffer): Promise<ReadDoc> {
	const { default: readXlsxFile } = await import("read-excel-file/node");
	const sheets = await readXlsxFile(bytes);
	const text = sheets
		.map((s) => {
			const rows = s.data.map((row) => row.map(cell).join("\t").replace(/\t+$/, "")).filter((l) => l.length);
			return `--- Sheet: ${s.sheet} ---\n${rows.join("\n")}`;
		})
		.join("\n\n");
	return { kind: "xlsx", text, sheets: sheets.map((s) => s.sheet) };
}

/** Reads one document. Throws DocReadError with a plain message for files Rozi cannot read. */
export async function readDocument(name: string, bytes: Buffer): Promise<ReadDoc> {
	if (bytes.length > MAX_DOC_BYTES) throw new DocReadError(`${name} is bigger than ${MAX_DOC_BYTES / 1024 / 1024} MB.`);
	const kind = kindOf(name, bytes);
	try {
		if (kind === "image") return { kind, text: "", note: "Images are not read as text. Look at the image with a vision model (Urdu Nastaliq scans too)." };
		if (kind === "text") return { kind, text: tidy(new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "")) };
		if (kind === "docx") return await readDocx(bytes);
		if (kind === "pdf") return await readPdf(bytes);
		return await readXlsx(bytes);
	} catch (err) {
		if (err instanceof DocReadError) throw err;
		const why = (err as Error)?.message ?? String(err);
		throw new DocReadError(/password/i.test(why) ? `${name} has a password. Rozi cannot open it.` : `${name} could not be read. It may be damaged. (${why.slice(0, 200)})`);
	}
}
