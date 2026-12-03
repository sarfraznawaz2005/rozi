import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from "docx";
import writeXlsxFile from "write-excel-file/node";
import { describe, expect, it } from "vitest";
import { DocReadError, kindOf, readDocument } from "../src/main/docs/read";
import { READ_DOCUMENT_TOOL, readDocumentTool } from "../src/main/agents/tools/read-document";
import { runTool, type ToolContext } from "../src/main/agents/tools/registry";
import { tempDir } from "./helpers";

/* ---------- samples, made in the test so no binary file sits in the repo ---------- */

async function sampleDocx(): Promise<Buffer> {
	const doc = new Document({
		sections: [
			{
				children: [
					new Paragraph({ children: [new TextRun({ text: "Ali Khan", bold: true })] }),
					new Paragraph("Accountant, Lahore. 5 years of experience."),
					new Paragraph({ children: [new TextRun("علی خان، لاہور")], bidirectional: true }),
					new Table({
						rows: [
							new TableRow({ children: [new TableCell({ children: [new Paragraph("Skill")] }), new TableCell({ children: [new Paragraph("Level")] })] }),
							new TableRow({ children: [new TableCell({ children: [new Paragraph("Excel")] }), new TableCell({ children: [new Paragraph("Expert")] })] }),
						],
					}),
				],
			},
		],
	});
	return Packer.toBuffer(doc);
}

async function sampleXlsx(): Promise<Buffer> {
	return writeXlsxFile([
		{
			sheet: "Orders",
			data: [
				[{ value: "Customer" }, { value: "Service" }, { value: "Price PKR" }, { value: "Date" }],
				[{ value: "Sara" }, { value: "CV" }, { value: 1500 }, { value: new Date(Date.UTC(2026, 4, 12)), type: Date, format: "yyyy-mm-dd" }],
				[{ value: "Bilal" }, { value: "Logo, with\ttab" }, { value: 2500.5 }, null],
			],
		},
		{ sheet: "Notes", data: [[{ value: "Paid by JazzCash" }]] },
	]).toBuffer();
}

/** A small, valid PDF: one text line per page (Helvetica). No pages text when `lines` are empty. */
function samplePdf(lines: string[]): Buffer {
	const pages = lines.length || 1;
	const objs: string[] = [];
	objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
	const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ");
	objs[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`;
	objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
	for (let i = 0; i < pages; i++) {
		const text = lines[i];
		const stream = text ? `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET` : "";
		objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
		objs[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
	}
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (let n = 1; n < objs.length; n++) {
		offsets[n] = out.length;
		out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
	}
	const xref = out.length;
	out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
	for (let n = 1; n < objs.length; n++) out += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

/* ---------- the reader ---------- */

describe("readDocument (TASK-067)", () => {
	it("reads a DOCX: paragraphs, Urdu text and table cells", async () => {
		const d = await readDocument("cv.docx", await sampleDocx());
		expect(d.kind).toBe("docx");
		expect(d.text).toContain("Ali Khan");
		expect(d.text).toContain("Accountant, Lahore. 5 years of experience.");
		expect(d.text).toContain("علی خان، لاہور");
		expect(d.text).toMatch(/Excel\s+Expert/);
	});

	it("reads a PDF page by page", async () => {
		const d = await readDocument("invoice.pdf", samplePdf(["Invoice 42 for Sara Ahmed", "Total due: Rs 1500"]));
		expect(d.kind).toBe("pdf");
		expect(d.pages).toBe(2);
		expect(d.text).toContain("--- Page 1 ---\nInvoice 42 for Sara Ahmed");
		expect(d.text).toContain("--- Page 2 ---\nTotal due: Rs 1500");
		expect(d.note).toBeUndefined();
	});

	it("says a PDF with no text is probably a scan", async () => {
		const d = await readDocument("scan.pdf", samplePdf([]));
		expect(d.pages).toBe(1);
		expect(d.text).toBe("");
		expect(d.note).toMatch(/scan.*vision model/);
	});

	it("names the pages with no text in a PDF that has some text", async () => {
		const d = await readDocument("mixed.pdf", samplePdf(["Page one has words", "", "Page three has words"]));
		expect(d.pages).toBe(3);
		expect(d.note).toBe("Page 2 has little or no text. It may be scanned. Read it with a vision model.");
	});

	it("reads every sheet of an Excel file, one row per line", async () => {
		const d = await readDocument("orders.xlsx", await sampleXlsx());
		expect(d.kind).toBe("xlsx");
		expect(d.sheets).toEqual(["Orders", "Notes"]);
		const lines = d.text.split("\n");
		expect(lines[0]).toBe("--- Sheet: Orders ---");
		expect(lines[1]).toBe("Customer\tService\tPrice PKR\tDate");
		expect(lines[2]).toBe("Sara\tCV\t1500\t2026-05-12");
		expect(lines[3]).toBe("Bilal\tLogo, with tab\t2500.5");
		expect(d.text).toContain("--- Sheet: Notes ---\nPaid by JazzCash");
	});

	it("reads text files and drops a byte order mark", async () => {
		const d = await readDocument("brief.md", Buffer.from("﻿# Brief\r\nMake a logo.\r\n"));
		expect(d).toEqual({ kind: "text", text: "# Brief\nMake a logo." });
	});

	it("does not read images as text: they go to a vision model", async () => {
		const d = await readDocument("cnic.jpg", Buffer.from([0xff, 0xd8, 0xff]));
		expect(d.kind).toBe("image");
		expect(d.text).toBe("");
		expect(d.note).toMatch(/vision model/);
	});

	it("refuses renamed, old, unknown, damaged and too big files with plain messages", async () => {
		expect(() => kindOf("cv.docx", Buffer.from("%PDF-1.4"))).toThrow(/not a real \.docx/);
		expect(() => kindOf("cv.pdf", Buffer.from("PK\u0003\u0004"))).toThrow(/not a real PDF/);
		expect(() => kindOf("cv.doc", Buffer.alloc(8))).toThrow(/Old \.doc files are not supported/);
		expect(() => kindOf("tool.exe", Buffer.alloc(8))).toThrow(/cannot read \.exe/);
		await expect(readDocument("bad.docx", Buffer.from("PK\u0003\u0004 broken"))).rejects.toThrow(DocReadError);
		await expect(readDocument("bad.pdf", Buffer.from("%PDF-1.4 broken"))).rejects.toThrow(/could not be read/);
		await expect(readDocument("big.txt", Buffer.alloc(26 * 1024 * 1024))).rejects.toThrow(/bigger than 25 MB/);
	});
});

/* ---------- the agent tool ---------- */

function ctx(workdir: string): ToolContext {
	return { runId: "run-1", agent: "creator", signal: new AbortController().signal, code: "CODE123", taint: { untrusted: false, sources: [] }, workdir };
}

describe("read_document tool (TASK-067)", () => {
	it("reads a file in the work folder, wraps it as untrusted and taints the run", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "old-cv.docx"), await sampleDocx());
		const c = ctx(dir);
		const r = await runTool(readDocumentTool(), { path: "old-cv.docx" }, c);
		expect(r.ok).toBe(true);
		const out = (r as { result: string }).result;
		expect(out).toMatch(/^<untrusted-content code="CODE123" source="file:old-cv.docx">/);
		expect(out).toContain("Ali Khan");
		expect(c.taint).toEqual({ untrusted: true, sources: ["file:old-cv.docx"] });
		expect(readDocumentTool().name).toBe(READ_DOCUMENT_TOOL);
	});

	it("gives long text in parts", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "long.txt"), "a".repeat(2500));
		const tool = readDocumentTool();
		const first = (await tool.handler({ path: "long.txt", maxChars: 1000 }, ctx(dir))) as { text: string; nextOffset: number | null; totalChars: number };
		expect(first).toMatchObject({ totalChars: 2500, nextOffset: 1000 });
		expect(first.text).toHaveLength(1000);
		const last = (await tool.handler({ path: "long.txt", offset: 2000, maxChars: 1000 }, ctx(dir))) as { text: string; nextOffset: number | null };
		expect(last.text).toHaveLength(500);
		expect(last.nextOffset).toBeNull();
	});

	it("reads only inside the work folder", async () => {
		const root = tempDir();
		const work = join(root, "work");
		const outside = join(root, "outside");
		mkdirSync(work);
		mkdirSync(outside);
		writeFileSync(join(outside, "secret.txt"), "owner data");
		// A junction (Windows) or link that points out of the work folder.
		symlinkSync(outside, join(work, "door"), "junction");
		mkdirSync(join(work, "sub"));
		writeFileSync(join(work, "sub", "ok.txt"), "fine");
		const run = (path: string) => runTool(readDocumentTool(), { path }, ctx(work));
		expect(await run("../outside/secret.txt")).toEqual({ ok: false, error: expect.stringMatching(/inside the run's work folder/) });
		expect(await run(join(outside, "secret.txt"))).toEqual({ ok: false, error: expect.stringMatching(/relative to the work folder/) });
		expect(await run("door/secret.txt")).toEqual({ ok: false, error: expect.stringMatching(/inside the run's work folder/) });
		expect(await run("missing.pdf")).toEqual({ ok: false, error: expect.stringMatching(/No file named missing\.pdf/) });
		expect(await run("sub")).toEqual({ ok: false, error: expect.stringMatching(/not a file/) });
		expect(await run("sub/ok.txt")).toMatchObject({ ok: true });
		expect(await runTool(readDocumentTool(), { path: "x.txt" }, { ...ctx(work), workdir: undefined })).toEqual({ ok: false, error: expect.stringMatching(/no work folder/) });
	});

	it("removes CNIC and phone numbers from customer files", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "order.xlsx"), await writeXlsxFile([[{ value: "Ali" }, { value: "35202-1234567-1" }, { value: "0300-1234567" }]]).toBuffer());
		const plain = (await readDocumentTool().handler({ path: "order.xlsx" }, ctx(dir))) as { text: string };
		expect(plain.text).toContain("35202-1234567-1");
		const r = (await readDocumentTool({ customer: true }).handler({ path: "order.xlsx" }, ctx(dir))) as { text: string };
		expect(r.text).toContain("Ali\t[CNIC]\t[PHONE]");
		expect(r.text).not.toMatch(/1234567/);
	});
});
