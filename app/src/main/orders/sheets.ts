import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SheetWork, type SheetFile, type SheetKind, type SheetLang, type SheetView } from "@shared/ipc/sheets";
import type { Order } from "@shared/models";
import type { createRepos } from "../db/repos";
import { writeXlsx, type XlsxSpec } from "../docs/write";
import { safeName } from "./cv";

/**
 * Excel stock, udhaar and invoice sheets (TASK-079). Code builds each workbook from a template:
 * - Stock: an item list and a "stock in and out" sheet. In hand = opening + in - out, by SUMIF on the
 *   item name. Status says Reorder at or below the reorder level, and the row turns red.
 * - Udhaar: a customer list and an entries sheet. Balance due = old balance + udhaar given - paid back.
 *   A customer who owes money is marked.
 * - Invoice: one bill with 15 lines, amount = qty x rate, subtotal, discount, total, paid and balance.
 * Every workbook has a "How to use" sheet for training the shop. Formula cells are grey: do not type there.
 * Formulas are written without "=" and Excel works them out when it opens the file.
 */

export class SheetError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type Cell = XlsxSpec["sheets"][number]["rows"][number][number];
type Row = Cell[];

const GREY = "#EEF2F1";
const RED = "#FADBD8";
const AMBER = "#FCEBC5";
const ITEM_ROWS_EXTRA = 30;
const INVOICE_LINES = 15;

const L = {
	en: {
		stock: "Stock",
		moves: "Stock in and out",
		customers: "Customers",
		entries: "Udhaar entries",
		invoice: "Invoice",
		prices: "Price list",
		how: "How to use",
		item: "Item",
		unit: "Unit",
		price: "Price (Rs)",
		opening: "Opening stock",
		in: "Stock in",
		out: "Stock out",
		inHand: "In hand",
		reorderAt: "Reorder at",
		status: "Status",
		value: "Value (Rs)",
		reorder: "Reorder",
		ok: "OK",
		date: "Date",
		inQty: "In (qty)",
		outQty: "Out (qty)",
		note: "Note",
		total: "Total",
		name: "Name",
		phone: "Phone",
		oldBalance: "Old balance (Rs)",
		given: "Udhaar given (Rs)",
		paidBack: "Paid back (Rs)",
		due: "Balance due (Rs)",
		customer: "Customer",
		invoiceNo: "Invoice no",
		qty: "Qty",
		rate: "Rate (Rs)",
		amount: "Amount (Rs)",
		subtotal: "Subtotal",
		discount: "Discount",
		paid: "Paid",
		balance: "Balance",
		thanks: "Thank you for shopping with us.",
		practice: "Practice row: delete after training",
		file: { stock: "Stock sheet", udhaar: "Udhaar sheet", invoice: "Invoice sheet" },
	},
	ur: {
		stock: "اسٹاک",
		moves: "اسٹاک آمد و خرچ",
		customers: "گاہک",
		entries: "ادھار اندراج",
		invoice: "بل",
		prices: "ریٹ لسٹ",
		how: "طریقہ",
		item: "چیز",
		unit: "یونٹ",
		price: "قیمت (روپے)",
		opening: "شروع کا اسٹاک",
		in: "آیا",
		out: "گیا",
		inHand: "موجود",
		reorderAt: "کب منگوائیں",
		status: "حالت",
		value: "مالیت (روپے)",
		reorder: "منگوائیں",
		ok: "ٹھیک",
		date: "تاریخ",
		inQty: "آیا (تعداد)",
		outQty: "گیا (تعداد)",
		note: "نوٹ",
		total: "کل",
		name: "نام",
		phone: "فون",
		oldBalance: "پرانا بقایا (روپے)",
		given: "ادھار دیا (روپے)",
		paidBack: "واپس ملا (روپے)",
		due: "بقایا (روپے)",
		customer: "گاہک",
		invoiceNo: "بل نمبر",
		qty: "تعداد",
		rate: "ریٹ (روپے)",
		amount: "رقم (روپے)",
		subtotal: "میزان",
		discount: "رعایت",
		paid: "ادا کیا",
		balance: "بقایا",
		thanks: "ہم سے خریداری کا شکریہ۔",
		practice: "مشق کی لائن: سیکھنے کے بعد مٹا دیں",
		file: { stock: "Stock sheet", udhaar: "Udhaar sheet", invoice: "Invoice sheet" },
	},
} as const;

const HOW: Record<SheetKind, Record<SheetLang, string[]>> = {
	stock: {
		en: [
			"How to use this stock sheet",
			"1. On the Stock sheet, write each item once: name, unit, price, opening stock and the reorder level.",
			"2. Each time stock comes in or goes out, add one line on the Stock in and out sheet: date, item, and the quantity in or out.",
			"3. Write the item name exactly as on the Stock sheet. Copy and paste it if you can.",
			"4. Do not type in the grey cells. They work out stock in, stock out, in hand, status and value.",
			"5. A red row means the stock is at or below the reorder level. Order more.",
			"6. The practice lines are for training. Delete them before real use.",
			"7. Save a copy every week (File, Save As) in case the PC breaks.",
		],
		ur: [
			"یہ اسٹاک شیٹ کیسے استعمال کریں",
			"1۔ اسٹاک شیٹ پر ہر چیز ایک بار لکھیں: نام، یونٹ، قیمت، شروع کا اسٹاک اور کب منگوائیں۔",
			"2۔ جب بھی مال آئے یا جائے، آمد و خرچ شیٹ پر ایک لائن لکھیں: تاریخ، چیز، اور آیا یا گیا کی تعداد۔",
			"3۔ چیز کا نام بالکل ویسا لکھیں جیسا اسٹاک شیٹ پر ہے۔ ہو سکے تو کاپی پیسٹ کریں۔",
			"4۔ سرمئی خانوں میں کچھ نہ لکھیں۔ یہ خود حساب کرتے ہیں۔",
			"5۔ سرخ لائن کا مطلب ہے اسٹاک کم ہے۔ مال منگوائیں۔",
			"6۔ مشق کی لائنیں سیکھنے کے لیے ہیں۔ اصل کام سے پہلے مٹا دیں۔",
			"7۔ ہر ہفتے ایک کاپی محفوظ کریں (File، Save As)۔",
		],
	},
	udhaar: {
		en: [
			"How to use this udhaar sheet",
			"1. On the Customers sheet, write each customer once: name, phone and any old balance.",
			"2. Each time a customer takes goods on udhaar or pays back, add one line on the Udhaar entries sheet: date, customer, and the amount given or paid back.",
			"3. Write the customer name exactly as on the Customers sheet.",
			"4. Do not type in the grey cells. Balance due is worked out for you.",
			"5. A yellow row means the customer still owes money.",
			"6. The practice lines are for training. Delete them before real use.",
			"7. Save a copy every week (File, Save As) in case the PC breaks.",
		],
		ur: [
			"یہ ادھار شیٹ کیسے استعمال کریں",
			"1۔ گاہک شیٹ پر ہر گاہک ایک بار لکھیں: نام، فون اور پرانا بقایا۔",
			"2۔ جب بھی گاہک ادھار لے یا پیسے واپس دے، ادھار اندراج شیٹ پر ایک لائن لکھیں: تاریخ، گاہک، اور رقم۔",
			"3۔ گاہک کا نام بالکل ویسا لکھیں جیسا گاہک شیٹ پر ہے۔",
			"4۔ سرمئی خانوں میں کچھ نہ لکھیں۔ بقایا خود حساب ہوتا ہے۔",
			"5۔ پیلی لائن کا مطلب ہے گاہک کے ذمے پیسے ہیں۔",
			"6۔ مشق کی لائنیں سیکھنے کے لیے ہیں۔ اصل کام سے پہلے مٹا دیں۔",
			"7۔ ہر ہفتے ایک کاپی محفوظ کریں (File، Save As)۔",
		],
	},
	invoice: {
		en: [
			"How to use this invoice sheet",
			"1. For each sale, change the invoice number and date, and write the customer name.",
			"2. Write each item, its quantity and its rate. The amount is worked out for you.",
			"3. Write any discount and the amount paid. Total and balance are worked out for you.",
			"4. Do not type in the grey cells.",
			"5. Print it (File, Print) or save it as PDF and send it on WhatsApp.",
			"6. Then save the file under a new name, for example Invoice 2, for the next sale.",
		],
		ur: [
			"یہ بل شیٹ کیسے استعمال کریں",
			"1۔ ہر بکری پر بل نمبر اور تاریخ بدلیں، اور گاہک کا نام لکھیں۔",
			"2۔ ہر چیز، اس کی تعداد اور ریٹ لکھیں۔ رقم خود حساب ہوتی ہے۔",
			"3۔ رعایت اور ادا کی گئی رقم لکھیں۔ کل اور بقایا خود حساب ہوتے ہیں۔",
			"4۔ سرمئی خانوں میں کچھ نہ لکھیں۔",
			"5۔ پرنٹ کریں (File، Print) یا PDF بنا کر واٹس ایپ پر بھیجیں۔",
			"6۔ پھر اگلی بکری کے لیے فائل نئے نام سے محفوظ کریں۔",
		],
	},
};

/** A sheet name inside a formula. */
const ref = (sheet: string) => `'${sheet.replace(/'/g, "''")}'`;
const f = (formula: string, more: { format?: "money" | "whole"; bold?: boolean } = {}): Cell => ({ formula, fill: GREY, ...more });
const money = (v: number | null): Cell => (v === null ? null : { value: v, format: "money" });
const bold = (value: string): Cell => ({ value, bold: true });
/** An Excel date number (days from 30 Dec 1899) for a local day. */
const excelDay = (d: Date): Cell => ({ value: Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 86_400_000), format: "date" });

function howSheet(kind: SheetKind, lang: SheetLang, name: string): XlsxSpec["sheets"][number] {
	const [title, ...steps] = HOW[kind][lang];
	return { name, header: false, rightToLeft: lang === "ur", widths: [100], rows: [[bold(title!)], [null], ...steps.map((s) => [s] as Row)] };
}

function stockBook(w: SheetWork, today: Date): XlsxSpec {
	const t = L[w.lang];
	const M = ref(t.moves);
	const last = 1 + w.items.length + ITEM_ROWS_EXTRA;
	const rows: Row[] = [[t.item, t.unit, t.price, t.opening, t.in, t.out, t.inHand, t.reorderAt, t.status, t.value]];
	for (let r = 2; r <= last; r++) {
		const it = w.items[r - 2];
		rows.push([
			it?.name ?? null,
			it?.unit || null,
			money(it?.price ?? null),
			it?.opening ?? null,
			f(`IF($A${r}="","",SUMIF(${M}!$B:$B,$A${r},${M}!$C:$C))`),
			f(`IF($A${r}="","",SUMIF(${M}!$B:$B,$A${r},${M}!$D:$D))`),
			f(`IF($A${r}="","",D${r}+E${r}-F${r})`, { bold: true }),
			it?.reorder ?? null,
			f(`IF($A${r}="","",IF(G${r}<=H${r},"${t.reorder}","${t.ok}"))`),
			f(`IF($A${r}="","",G${r}*C${r})`, { format: "money" }),
		]);
	}
	rows.push([bold(t.total), null, null, null, null, null, null, null, null, f(`SUM(J2:J${last})`, { format: "money", bold: true })]);
	const moves: Row[] = [[t.date, t.item, t.inQty, t.outQty, t.note]];
	if (w.practice && w.items.length) {
		const a = w.items[0]!.name;
		const b = (w.items[1] ?? w.items[0]!).name;
		moves.push([excelDay(today), a, 10, null, t.practice], [excelDay(today), a, null, 3, t.practice], [excelDay(today), b, null, 2, t.practice]);
	}
	for (let i = moves.length; i <= w.rows; i++) moves.push([null, null, null, null, null]);
	const rtl = w.lang === "ur";
	return {
		sheets: [
			{ name: t.stock, header: true, rightToLeft: rtl, rows, widths: [26, 8, 12, 13, 11, 11, 11, 12, 12, 14], highlight: [{ from: { row: 2, column: 1 }, to: { row: last, column: 10 }, formula: `$I2="${t.reorder}"`, fill: RED }] },
			{ name: t.moves, header: true, rightToLeft: rtl, rows: moves, widths: [13, 26, 10, 10, 34] },
			howSheet("stock", w.lang, t.how),
		],
	};
}

function udhaarBook(w: SheetWork, today: Date): XlsxSpec {
	const t = L[w.lang];
	const E = ref(t.entries);
	const last = 1 + w.customers.length + ITEM_ROWS_EXTRA;
	const rows: Row[] = [[t.name, t.phone, t.oldBalance, t.given, t.paidBack, t.due]];
	for (let r = 2; r <= last; r++) {
		const c = w.customers[r - 2];
		rows.push([
			c?.name ?? null,
			c?.phone || null,
			money(c?.opening ?? null),
			f(`IF($A${r}="","",SUMIF(${E}!$B:$B,$A${r},${E}!$C:$C))`, { format: "money" }),
			f(`IF($A${r}="","",SUMIF(${E}!$B:$B,$A${r},${E}!$D:$D))`, { format: "money" }),
			f(`IF($A${r}="","",C${r}+D${r}-E${r})`, { format: "money", bold: true }),
		]);
	}
	const sum = (c: string) => f(`SUM(${c}2:${c}${last})`, { format: "money", bold: true });
	rows.push([bold(t.total), null, sum("C"), sum("D"), sum("E"), sum("F")]);
	const entries: Row[] = [[t.date, t.customer, t.given, t.paidBack, t.note]];
	if (w.practice && w.customers.length) {
		const a = w.customers[0]!.name;
		const b = (w.customers[1] ?? w.customers[0]!).name;
		entries.push([excelDay(today), a, money(1500), null, t.practice], [excelDay(today), a, null, money(500), t.practice], [excelDay(today), b, money(800), null, t.practice]);
	}
	for (let i = entries.length; i <= w.rows; i++) entries.push([null, null, null, null, null]);
	const rtl = w.lang === "ur";
	return {
		sheets: [
			{ name: t.customers, header: true, rightToLeft: rtl, rows, widths: [26, 15, 16, 17, 15, 17], highlight: [{ from: { row: 2, column: 1 }, to: { row: last, column: 6 }, formula: `AND($A2<>"",$F2>0)`, fill: AMBER }] },
			{ name: t.entries, header: true, rightToLeft: rtl, rows: entries, widths: [13, 26, 17, 15, 34] },
			howSheet("udhaar", w.lang, t.how),
		],
	};
}

function invoiceBook(w: SheetWork, today: Date): XlsxSpec {
	const t = L[w.lang];
	const rows: Row[] = [[{ value: w.shopName || t.invoice, bold: true }], [w.shopAddress || null], [w.shopPhone || null], [null]];
	rows.push([bold(t.invoiceNo), 1], [bold(t.date), excelDay(today)], [bold(t.customer), null], [null]);
	rows.push([bold(t.item), bold(t.qty), bold(t.rate), bold(t.amount)]);
	const first = rows.length + 1;
	const lastLine = first + INVOICE_LINES - 1;
	const sample = w.practice ? w.items[0] : undefined;
	for (let r = first; r <= lastLine; r++) {
		const p = r === first && sample ? sample : undefined;
		rows.push([p?.name ?? null, p ? 2 : null, p ? money(p.price ?? 100) : null, f(`IF(OR(B${r}="",C${r}=""),"",B${r}*C${r})`, { format: "money" })]);
	}
	const sub = lastLine + 1;
	rows.push([null, null, bold(t.subtotal), f(`SUM(D${first}:D${lastLine})`, { format: "money" })]);
	rows.push([null, null, bold(t.discount), null]);
	rows.push([null, null, bold(t.total), f(`D${sub}-D${sub + 1}`, { format: "money", bold: true })]);
	rows.push([null, null, bold(t.paid), null]);
	rows.push([null, null, bold(t.balance), f(`D${sub + 2}-D${sub + 3}`, { format: "money", bold: true })]);
	rows.push([null], [t.thanks]);
	const rtl = w.lang === "ur";
	const sheets: XlsxSpec["sheets"] = [{ name: t.invoice, header: false, rightToLeft: rtl, rows, widths: [30, 10, 14, 16] }];
	if (w.items.length) sheets.push({ name: t.prices, header: true, rightToLeft: rtl, rows: [[t.item, t.unit, t.price], ...w.items.map((i) => [i.name, i.unit || null, money(i.price)] as Row)], widths: [30, 10, 14] });
	sheets.push(howSheet("invoice", w.lang, t.how));
	return { sheets };
}

/** The workbook for one sheet order, as a writer spec. */
export function sheetBook(work: SheetWork, today: Date = new Date()): XlsxSpec {
	const w = SheetWork.parse(work);
	if (w.kind === "stock") return stockBook(w, today);
	if (w.kind === "udhaar") return udhaarBook(w, today);
	return invoiceBook(w, today);
}

export function sheetFileName(w: Pick<SheetWork, "kind" | "lang" | "shopName">, fallback: string): string {
	return `${L[w.lang].file[w.kind]} - ${safeName(w.shopName || fallback)}.xlsx`;
}

/* ---------- the service ---------- */

const FILE_RE = /^(Stock|Udhaar|Invoice) sheet - .+\.xlsx$/;
type Saved = SheetWork & { files: SheetFile[] };

export function createSheetService(deps: { repos: Pick<Repos, "orders" | "serviceWork">; workChanged: (orderId: string) => void; dirFor: (orderId: string) => string; openFile?: (path: string) => Promise<void>; now?: () => Date }) {
	const now = () => deps.now?.() ?? new Date();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new SheetError("Order not found.");
		if (o.service !== "excel") throw new SheetError("This order is not an Excel sheet order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new SheetError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its sheet cannot change.");
		return o;
	};

	/** A new order guesses the kind from its request. */
	const guessKind = (request: string): SheetWork["kind"] => (/udhaar|udhar|credit|khata|ادھار|کھاتہ/i.test(request) ? "udhaar" : /invoice|bill|receipt|بل|رسید/i.test(request) ? "invoice" : "stock");

	const load = (o: Order): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const base = { kind: guessKind(o.request), lang: "en", shopName: o.customerName };
		const parsed = SheetWork.safeParse({ ...base, ...raw });
		return { ...(parsed.success ? parsed.data : SheetWork.parse(base)), files: Array.isArray(raw.files) ? raw.files : [] };
	};
	const store = (o: Order, saved: Saved) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data });
		else deps.repos.serviceWork.create({ id: o.id, service: "excel", data, madeAt: null, model: null });
	};
	const view = (orderId: string): SheetView => {
		const o = orderOf(orderId);
		const { files, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [] };
	};

	return {
		get: view,

		save(orderId: string, work: SheetWork): SheetView {
			const o = openOrder(orderId);
			const w = SheetWork.parse(work);
			store(o, { ...w, files: load(o).files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** Writes the workbook to the order's folder. */
		async make(orderId: string): Promise<SheetView> {
			const o = openOrder(orderId);
			const saved = load(o);
			const { files, ...w } = saved;
			if (w.kind === "stock" && !w.items.length) throw new SheetError("Add at least one item first.");
			if (w.kind === "udhaar" && !w.customers.length) throw new SheetError("Add at least one customer first.");
			const bytes = await writeXlsx(sheetBook(w, now()));
			const name = sheetFileName(w, o.customerName);
			writeFileSync(join(deps.dirFor(o.id), name), bytes);
			const file: SheetFile = { name, kind: w.kind, bytes: bytes.length, madeAt: now().toISOString() };
			store(o, { ...w, files: [...files.filter((x) => x.name !== name), file] });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new SheetError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new SheetError("The file is gone. Make it again.");
			await deps.openFile?.(path);
		},
	};
}

export type SheetService = ReturnType<typeof createSheetService>;
