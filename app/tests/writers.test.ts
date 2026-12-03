import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import readXlsxFile from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import { icon, linkQr, PaymentQrRefused, qrRefusal } from "../src/main/docs/graphics";
import { readDocument } from "../src/main/docs/read";
import { writeDocx, writeXlsx } from "../src/main/docs/write";
import { defineTool, runTool, type ToolContext } from "../src/main/agents/tools/registry";
import { WRITE_DOCUMENT_TOOL, writeDocumentTool } from "../src/main/agents/tools/write-document";
import { builtInTools } from "../src/main/agents/worker/worker";
import { z } from "zod";
import { tempDir } from "./helpers";

/* ---------- DOCX ---------- */

describe("writeDocx (TASK-069)", () => {
	it("makes a valid Word file that reads back with headings, runs, bullets and a table", async () => {
		const bytes = await writeDocx({
			title: "CV",
			blocks: [
				{ type: "heading", level: 1, text: "Sara Ahmed" },
				{ type: "paragraph", text: [{ text: "Teacher", bold: true }, { text: " in Multan." }] },
				{ type: "bullets", items: ["Urdu and English", "MS Office"] },
				{ type: "table", header: ["Year", "School"], rows: [["2020", "City School"], ["2023"]] },
				{ type: "pageBreak" },
				{ type: "paragraph", text: "Page two." },
			],
		});
		expect(bytes.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
		const d = await readDocument("cv.docx", bytes);
		expect(d.note).toBeUndefined();
		for (const s of ["Sara Ahmed", "Teacher in Multan.", "Urdu and English", "MS Office", "City School", "Page two."]) expect(d.text).toContain(s);
		expect(d.text).toMatch(/Year\s+School\s+2020\s+City School\s+2023/);
	});

	it("writes Urdu right to left with the Nastaliq font", async () => {
		const bytes = await writeDocx({ lang: "ur", blocks: [{ type: "heading", level: 1, text: "سی وی" }, { type: "paragraph", text: "میرا نام سارہ ہے۔" }] });
		const { default: mammoth } = await import("mammoth");
		expect((await mammoth.extractRawText({ buffer: bytes })).value).toContain("میرا نام سارہ ہے۔");
		// The document XML: right-to-left paragraphs and runs, and the Urdu font.
		// jszip comes with docx; it is not a direct dependency.
		const req = createRequire(createRequire(import.meta.url).resolve("docx"));
		const JSZip = req("jszip") as { loadAsync(b: Buffer): Promise<{ file(n: string): { async(t: "string"): Promise<string> } | null }> };
		const xml = await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string");
		expect(xml).toContain("<w:bidi/>");
		expect(xml).toContain("<w:rtl/>");
		expect(xml).toContain('w:ascii="Noto Nastaliq Urdu"');
	});

	it("refuses a bad spec", async () => {
		await expect(writeDocx({ blocks: [] })).rejects.toThrow();
		await expect(writeDocx({ blocks: [{ type: "heading", level: 7, text: "x" } as never] })).rejects.toThrow();
	});
});

/* ---------- Excel ---------- */

describe("writeXlsx (TASK-069)", () => {
	it("makes a valid Excel file with several sheets that reads back", async () => {
		const bytes = await writeXlsx({
			sheets: [
				{ name: "Prices", rows: [["Service", "Price PKR", "Popular"], ["CV", 1500, true], ["Logo", 2500.5, false], ["Flyer", null, null]] },
				{ name: "اردو", rightToLeft: true, header: false, rows: [["سی وی", 1500]] },
			],
		});
		const sheets = await readXlsxFile(bytes);
		expect(sheets.map((s) => s.sheet)).toEqual(["Prices", "اردو"]);
		expect(sheets[0]!.data).toEqual([
			["Service", "Price PKR", "Popular"],
			["CV", 1500, true],
			["Logo", 2500.5, false],
			["Flyer", null, null],
		]);
		expect(sheets[1]!.data).toEqual([["سی وی", 1500]]);
		const d = await readDocument("prices.xlsx", bytes);
		expect(d.text).toContain("CV\t1500\ttrue");
	});

	it("refuses bad sheet names and two sheets with one name", async () => {
		await expect(writeXlsx({ sheets: [{ name: "a:b", rows: [["x"]] }] })).rejects.toThrow(/cannot have/);
		await expect(writeXlsx({ sheets: [{ name: "A", rows: [["x"]] }, { name: "a", rows: [["y"]] }] })).rejects.toThrow(/same name/);
	});
});

/* ---------- icons ---------- */

describe("icon (TASK-069)", () => {
	it("gives a Lucide icon as SVG with the size and colour asked for", () => {
		const svg = icon("phone", { size: 40, color: "#0a7f5a", strokeWidth: 1.5 });
		expect(svg).toMatch(/^<svg aria-hidden="true" /);
		expect(svg).toContain('width="40"');
		expect(svg).toContain('height="40"');
		expect(svg).toContain('stroke="#0a7f5a"');
		expect(svg).toContain('stroke-width="1.5"');
		expect(svg).not.toContain("<!--");
		expect(svg).toMatch(/<\/svg>$/);
	});

	it("refuses unknown names and paths, and cleans the colour", () => {
		expect(() => icon("no-such-icon-xyz")).toThrow(/Unknown icon/);
		expect(() => icon("../../package")).toThrow(/Unknown icon/);
		expect(() => icon("star", { color: 'red" onload="alert(1)' })).toThrow(/Not a colour/);
		expect(icon("star", { color: "rgb(10, 20, 30)" })).toContain('stroke="rgb(10, 20, 30)"');
		expect(icon("star", { color: "teal" })).toContain('stroke="teal"');
	});
});

/* ---------- link QR codes, never payment QR codes ---------- */

describe("linkQr (TASK-069)", () => {
	it("makes a QR code for a web link and for a WhatsApp chat link", async () => {
		const svg = await linkQr("https://example.pk/menu");
		expect(svg).toMatch(/^<svg /);
		expect(svg).toContain("viewBox");
		expect(svg).toMatch(/<path d="M\d/);
		expect(await linkQr("https://wa.me/923001234567?text=Hello")).toMatch(/^<svg /);
		// A longer link makes a bigger code.
		const big = await linkQr(`https://example.pk/${"a".repeat(300)}`);
		expect(big.length).toBeGreaterThan(svg.length);
	});

	it.each([
		["EMVCo / Raast payload", "00020101021226550012com.raast0110PK36SCBL0000001123456702080300123452045999530358654041500"],
		["Raast word", "https://example.pk/raast/pay-me"],
		["IBAN", "https://example.pk/?to=PK36SCBL0000001123456702"],
		["account number in a link", "https://example.pk/?acct=03001234567890"],
		["payment page", "https://shop.example.pk/checkout"],
		["pay path", "https://example.pk/pay"],
		["PayPal", "https://paypal.me/someone"],
		["JazzCash site", "https://www.jazzcash.com.pk/"],
		["wallet scheme", "jazzcash:03001234567"],
		["UPI", "upi://pay?pa=someone@bank"],
		["payment text in a chat link", "https://wa.me/923001234567?text=Raast%20account%20for%20payment"],
	])("refuses a payment code: %s", async (_why, text) => {
		expect(qrRefusal(text)).toMatch(/does not make payment QR codes/);
		await expect(linkQr(text)).rejects.toThrow(PaymentQrRefused);
	});

	it.each(["javascript:alert(1)", "ftp://example.pk/file", "plain words", "https://user:pw@example.pk/", ""])("refuses what is not a plain web link: %s", async (text) => {
		await expect(linkQr(text)).rejects.toThrow(PaymentQrRefused);
	});
});

/* ---------- no payment QR tool can exist ---------- */

describe("no payment QR tool (TASK-069)", () => {
	const t = (name: string) => () => defineTool({ name, description: "x", input: z.object({}), approval: "none", handler: async () => null });

	it("the registry refuses payment and Raast tool names", () => {
		for (const bad of ["raast_qr", "make_raast_code", "payment_qr", "pay_qr", "qr_pay", "iban_qr", "send_payment"]) expect(t(bad), bad).toThrow(/not allowed/);
	});

	it("the worker's tools have no QR, payment or Raast tool, and write_document is there", () => {
		const names = builtInTools({ mode: () => "off", readSkill: async () => "" }).map((d) => d.name);
		expect(names).toEqual(["run_shell", "skill_file", "read_document", WRITE_DOCUMENT_TOOL, "ask_owner", "request_credential"]);
		for (const n of names) expect(n).not.toMatch(/qr|pay|raast|iban|wallet|transfer/);
	});
});

/* ---------- write_document tool ---------- */

function ctx(workdir: string | undefined): ToolContext {
	return { runId: "run-1", agent: "creator", signal: new AbortController().signal, code: "CODE123", taint: { untrusted: false, sources: [] }, workdir };
}

describe("write_document tool (TASK-069)", () => {
	const doc = { blocks: [{ type: "paragraph" as const, text: "Hello" }] };
	const book = { sheets: [{ name: "S", rows: [["a", 1]] }] };

	it("saves a .docx and an .xlsx in the work folder", async () => {
		const dir = tempDir();
		const a = await runTool(writeDocumentTool(), { path: "cv.docx", document: doc }, ctx(dir));
		expect(a).toMatchObject({ ok: true, result: { saved: "cv.docx", format: "docx" } });
		expect((await readDocument("cv.docx", readFileSync(join(dir, "cv.docx")))).text).toBe("Hello");
		const b = await runTool(writeDocumentTool(), { path: "out/prices.xlsx", workbook: book }, ctx(dir));
		expect(b).toMatchObject({ ok: true, result: { saved: "out/prices.xlsx", format: "xlsx" } });
		expect((await readXlsxFile(readFileSync(join(dir, "out", "prices.xlsx"))))[0]!.data).toEqual([["a", 1]]);
		expect(writeDocumentTool().artifact).toBe(true);
	});

	it("writes only .docx and .xlsx, only inside the work folder", async () => {
		const root = tempDir();
		const work = join(root, "work");
		const outside = join(root, "outside");
		mkdirSync(work);
		mkdirSync(outside);
		symlinkSync(outside, join(work, "door"), "junction");
		const run = (input: unknown) => runTool(writeDocumentTool(), input, ctx(work));
		expect(await run({ path: "../x.docx", document: doc })).toEqual({ ok: false, error: expect.stringMatching(/inside the work folder/) });
		expect(await run({ path: join(outside, "x.docx"), document: doc })).toEqual({ ok: false, error: expect.stringMatching(/relative/) });
		expect(await run({ path: "door/x.docx", document: doc })).toEqual({ ok: false, error: expect.stringMatching(/inside the work folder/) });
		expect(await run({ path: "run.ps1", document: doc })).toEqual({ ok: false, error: expect.stringMatching(/\.docx or \.xlsx/) });
		expect(await run({ path: "x.docx.exe", document: doc })).toEqual({ ok: false, error: expect.stringMatching(/\.docx or \.xlsx/) });
		expect(await run({ path: "x.docx", workbook: book })).toEqual({ ok: false, error: expect.stringMatching(/needs `document`/) });
		expect(await run({ path: "x.xlsx", document: doc, workbook: book })).toEqual({ ok: false, error: expect.stringMatching(/no `document`/) });
		expect(await runTool(writeDocumentTool(), { path: "x.docx", document: doc }, ctx(undefined))).toEqual({ ok: false, error: expect.stringMatching(/no work folder/) });
		expect(existsSync(join(outside, "x.docx"))).toBe(false);
		expect(existsSync(join(root, "x.docx"))).toBe(false);
	});
});
