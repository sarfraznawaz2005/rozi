import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { formulaProblem, writeXlsx } from "../src/main/docs/write";
import { createOrders } from "../src/main/orders/orders";
import { createSheetService, sheetBook, SheetError } from "../src/main/orders/sheets";
import { SheetWork, sheetChannels, type SheetWorkInput } from "../src/shared/ipc/sheets";
import { tempDir } from "./helpers";
import { evaluator, readBook, type Book } from "./xlsx-eval";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const DAY = new Date(2026, 10, 6);
const ITEMS = [
	{ name: "Rice 50kg bag", unit: "bag", price: 9000, opening: 10, reorder: 3 },
	{ name: "Sugar", unit: "kg", price: 150, opening: 40, reorder: 10 },
];
const CUSTOMERS = [
	{ name: "Ahmed Ali", phone: "0300 1112223", opening: 1000 },
	{ name: "Bilal", phone: "", opening: null },
];

async function book(input: SheetWorkInput): Promise<Book> {
	return readBook(await writeXlsx(sheetBook(SheetWork.parse(input), DAY)));
}
/** The shop types a value into a cell, as in Excel. */
const type = (b: Book, sheet: string, addr: string, value: string | number) => b.sheets.get(sheet)!.set(addr, { value });

describe("Excel formula safety (TASK-079)", () => {
	it("allows only safe functions, and no links to other files or programs", () => {
		expect(formulaProblem(`IF($A2="","",SUMIF('Stock in and out'!$B:$B,$A2,'Stock in and out'!$C:$C))`)).toBeNull();
		expect(formulaProblem("=SUM(A1:A3)")).toMatch(/without =/);
		expect(formulaProblem('HYPERLINK("http://x.example","click")')).toMatch(/HYPERLINK is not allowed/);
		expect(formulaProblem("WEBSERVICE(A1)")).toMatch(/not allowed/);
		expect(formulaProblem("[other.xlsx]Sheet1!A1")).toMatch(/another file/);
		expect(formulaProblem("cmd|' /c calc'!A0")).toMatch(/another file or program/);
		expect(formulaProblem('IF(A1="HYPERLINK(","x","y")')).toBeNull();
	});

	it("the writer refuses a bad formula and writes good ones without the = in front", async () => {
		await expect(writeXlsx({ sheets: [{ name: "S", rows: [[{ formula: "INDIRECT(A1)" }]] }] })).rejects.toThrow(/INDIRECT is not allowed/);
		const b = readBook(await writeXlsx({ sheets: [{ name: "S", header: false, rows: [[2, 3, { formula: "A1*B1", format: "money" }]] }] }));
		expect(b.sheets.get("S")!.get("C1")).toEqual({ formula: "A1*B1" });
		expect(evaluator(b).value("S", "C1")).toBe(6);
	});
});

describe("stock sheet (TASK-079)", () => {
	it("works out stock in, out, in hand, status and value from the stock moves", async () => {
		const b = await book({ kind: "stock", lang: "en", shopName: "Ali Store", items: ITEMS });
		expect(b.order).toEqual(["Stock", "Stock in and out", "How to use"]);
		const x = evaluator(b);
		expect(x.errors()).toEqual([]);
		// Practice rows: Rice +10 and -3, Sugar -2.
		expect(["E2", "F2", "G2", "I2", "J2"].map((a) => x.value("Stock", a))).toEqual([10, 3, 17, "OK", 153000]);
		expect(["E3", "F3", "G3", "I3", "J3"].map((a) => x.value("Stock", a))).toEqual([0, 2, 38, "OK", 5700]);
		// Empty item rows show nothing.
		expect(["E4", "G4", "I4", "J4"].map((a) => x.value("Stock", a))).toEqual(["", "", "", ""]);
		const total = `J${2 + ITEMS.length + 30}`;
		expect(x.value("Stock", "A" + (2 + ITEMS.length + 30))).toBe("Total");
		expect(x.value("Stock", total)).toBe(158700);
	});

	it("a sale the shop types moves the stock, and low stock says Reorder and turns red", async () => {
		const b = await book({ kind: "stock", lang: "en", items: ITEMS });
		type(b, "Stock in and out", "B5", "Sugar");
		type(b, "Stock in and out", "D5", 30);
		const x = evaluator(b);
		expect(x.value("Stock", "G3")).toBe(8);
		expect(x.value("Stock", "I3")).toBe("Reorder");
		const sheet1 = [...b.xml.entries()].find(([k]) => k.endsWith("sheet1.xml"))![1];
		expect(sheet1).toContain("conditionalFormatting");
		expect(sheet1).toContain('$I2="Reorder"');
		expect(sheet1).not.toMatch(/<f>=/);
	});

	it("without practice rows the moves sheet is empty, and the stock is the opening stock", async () => {
		const x = evaluator(await book({ kind: "stock", lang: "en", items: ITEMS, practice: false }));
		expect(x.value("Stock", "G2")).toBe(10);
		expect(x.value("Stock in and out", "B2")).toBeNull();
	});

	it("Urdu: sheet names, words and status are Urdu, sheets are right to left, and formulas still work", async () => {
		const b = await book({ kind: "stock", lang: "ur", items: [{ name: "چاول", unit: "بوری", price: 9000, opening: 2, reorder: 3 }] });
		expect(b.order).toEqual(["اسٹاک", "اسٹاک آمد و خرچ", "طریقہ"]);
		const x = evaluator(b);
		expect(x.errors()).toEqual([]);
		expect(x.value("اسٹاک", "A1")).toBe("چیز");
		// 2 + 10 - 3 - 2 (practice rows use the one item twice) = 7, above 3.
		expect(x.value("اسٹاک", "G2")).toBe(7);
		expect(x.value("اسٹاک", "I2")).toBe("ٹھیک");
		expect([...b.xml.entries()].filter(([k]) => /sheet\d\.xml$/.test(k)).every(([, v]) => v.includes('rightToLeft="1"'))).toBe(true);
	});
});

describe("udhaar sheet (TASK-079)", () => {
	it("works out udhaar given, paid back and balance due per customer, and the totals", async () => {
		const b = await book({ kind: "udhaar", lang: "en", customers: CUSTOMERS });
		expect(b.order).toEqual(["Customers", "Udhaar entries", "How to use"]);
		const x = evaluator(b);
		expect(x.errors()).toEqual([]);
		// Practice: Ahmed +1500 -500, Bilal +800.
		expect(["D2", "E2", "F2"].map((a) => x.value("Customers", a))).toEqual([1500, 500, 2000]);
		expect(["D3", "E3", "F3"].map((a) => x.value("Customers", a))).toEqual([800, 0, 800]);
		expect(x.value("Customers", "B2")).toBe("0300 1112223");
		const t = 2 + CUSTOMERS.length + 30;
		expect(["C", "D", "E", "F"].map((c) => x.value("Customers", `${c}${t}`))).toEqual([1000, 2300, 500, 2800]);
		type(b, "Udhaar entries", "B5", "Bilal");
		type(b, "Udhaar entries", "D5", 800);
		expect(evaluator(b).value("Customers", "F3")).toBe(0);
	});
});

describe("invoice sheet (TASK-079)", () => {
	it("works out line amounts, subtotal, total after discount, and balance after payment", async () => {
		const b = await book({ kind: "invoice", lang: "en", shopName: "Ali Store", shopPhone: "0300 1112223", items: ITEMS });
		expect(b.order).toEqual(["Invoice", "Price list", "How to use"]);
		let x = evaluator(b);
		expect(x.errors()).toEqual([]);
		expect(x.value("Invoice", "A1")).toBe("Ali Store");
		expect(x.value("Invoice", "D10")).toBe(18000);
		expect(x.value("Invoice", "D11")).toBe("");
		expect(x.value("Invoice", "D25")).toBe(18000);
		type(b, "Invoice", "A11", "Sugar");
		type(b, "Invoice", "B11", 5);
		type(b, "Invoice", "C11", 150);
		type(b, "Invoice", "D26", 750);
		type(b, "Invoice", "D28", 10000);
		x = evaluator(b);
		expect(["D11", "D25", "D27", "D29"].map((a) => x.value("Invoice", a))).toEqual([750, 18750, 18000, 8000]);
		expect(x.value("Invoice", "C27")).toBe("Total");
		expect(x.value("Invoice", "C29")).toBe("Balance");
	});

	it("an invoice without items has no price list and no practice line", async () => {
		const b = await book({ kind: "invoice", lang: "en" });
		expect(b.order).toEqual(["Invoice", "How to use"]);
		expect(evaluator(b).value("Invoice", "D25")).toBe(0);
	});
});

async function setup(request = "Stock register for my kiryana shop") {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const opened: string[] = [];
	const sheets = createSheetService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		openFile: async (p) => void opened.push(p),
		now: () => DAY,
	});
	const order = orders.create({ customerName: "Ali Store", customerContact: null, service: "excel", request, pricePkr: 2000 });
	return { sheets, orders, order, root, opened };
}

describe("sheet service (TASK-079)", () => {
	it("guesses the kind from the order's request", async () => {
		const k = await setup();
		expect(k.sheets.get(k.order.id).work.kind).toBe("stock");
		const s = await setup("Udhaar khata sheet please");
		expect(s.sheets.get(s.order.id).work).toMatchObject({ kind: "udhaar", lang: "en", shopName: "Ali Store", practice: true });
		const i = await setup("Bill book in Excel");
		expect(i.sheets.get(i.order.id).work.kind).toBe("invoice");
	});

	it("saves the work, clears the order's checks, and makes the file in the order's folder", async () => {
		const { sheets, orders, order, root, opened } = await setup();
		await expect(sheets.make(order.id)).rejects.toThrow(/at least one item/);
		orders.check(order.id, "names", true);
		const v = sheets.save(order.id, { ...sheets.get(order.id).work, items: ITEMS });
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(v.work.items).toHaveLength(2);
		const m = await sheets.make(order.id);
		expect(m.files.map((f) => f.name)).toEqual(["Stock sheet - Ali Store.xlsx"]);
		const path = join(root, "customers", order.id, "Stock sheet - Ali Store.xlsx");
		expect(existsSync(path)).toBe(true);
		expect(evaluator(readBook(readFileSync(path))).value("Stock", "G2")).toBe(17);
		// Making it again replaces the file; it is listed once.
		expect((await sheets.make(order.id)).files).toHaveLength(1);
		await sheets.open(order.id, "Stock sheet - Ali Store.xlsx");
		expect(opened).toEqual([path]);
		await expect(sheets.open(order.id, "..\\rozi.db")).rejects.toThrow(SheetError);
	});

	it("only works on open Excel orders", async () => {
		const { sheets, orders, order } = await setup();
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => sheets.get(cv.id)).toThrow(/not an Excel sheet order/);
		orders.cancel(order.id);
		expect(() => sheets.save(order.id, sheets.get(order.id).work)).toThrow(/cancelled/);
	});

	it("the channels exist", () => {
		expect(Object.values(sheetChannels).map((c) => c.name)).toEqual(["sheets:get", "sheets:save", "sheets:make", "sheets:open"]);
	});
});
