import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { createReceiptService, receiptNumber, receiptPage, ReceiptError, RECEIPT_SETTINGS_KEY } from "../src/main/orders/receipts";
import type { PageInput } from "../src/main/render/page";
import type { OrderView } from "../src/shared/ipc/orders";
import { receiptChannels } from "../src/shared/ipc/receipts";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const DAY = new Date(2026, 10, 6, 12);
const BIZ = { name: "Rozi Services", phone: "0300 1112223" };

function order(over: Partial<OrderView> = {}): OrderView {
	return {
		id: "01JB2K3M4N5P6Q7R8S9TABCDE",
		customerName: "Ayesha Khan",
		customerContact: null,
		service: "cv",
		request: "",
		pricePkr: 1500,
		paidPkr: 1000,
		stage: "part_paid",
		deliveredAt: null,
		cancelledAt: null,
		createdAt: new Date(2026, 10, 2, 10).toISOString(),
		payments: [
			{ id: "p1", amountPkr: 750, method: "raast", paidAt: new Date(2026, 10, 2, 11).toISOString() },
			{ id: "p2", amountPkr: 250, method: "wallet", paidAt: new Date(2026, 10, 4, 11).toISOString() },
		],
		files: { count: 0, bytes: 0 },
		keepFiles: false,
		filesDueAt: null,
		filesDeletedAt: null,
		checklist: { items: [], complete: false, left: 0 },
		...over,
	};
}

describe("receipt page (TASK-073)", () => {
	it("has a stable number from the order's day and id", () => {
		expect(receiptNumber(order())).toBe("R-20261102-ABCDE");
	});

	it("English: business, customer, service, every payment, total paid and balance due", () => {
		const p = receiptPage(order(), BIZ, "en", DAY);
		expect(p.lang).toBe("en");
		expect(p.size).toEqual({ kind: "px", width: 720, height: 1000 });
		for (const s of ["Rozi Services", "Ayesha Khan", "CV and cover letter", "2 Nov 2026", "4 Nov 2026", "Raast", "Mobile wallet", "Rs 750", "Rs 250", "Rs 1,500", "Rs 1,000", "Balance due", "Rs 500", "R-20261102-ABCDE", "6 Nov 2026"]) expect(p.body).toContain(s);
		expect(p.body).not.toContain("Paid in full");
	});

	it("paid in full shows Paid in full, and the delivery date", () => {
		const p = receiptPage(order({ paidPkr: 1500, deliveredAt: new Date(2026, 10, 5).toISOString(), payments: [{ id: "p", amountPkr: 1500, method: "raast", paidAt: DAY.toISOString() }] }), BIZ, "en", DAY);
		expect(p.body).toContain("Paid in full");
		expect(p.body).toContain("5 Nov 2026");
		expect(p.body).not.toContain("Balance due");
	});

	it("Urdu: right to left, Urdu words and service name, amounts and dates left to right", () => {
		const p = receiptPage(order(), BIZ, "ur", DAY);
		expect(p.lang).toBe("ur");
		for (const s of ["رسید", "باقی رقم", "سی وی اور کور لیٹر", "راست", "موبائل والٹ", '<bdi dir="ltr">Rs 1,500</bdi>', '<bdi dir="ltr">2 Nov 2026</bdi>']) expect(p.body).toContain(s);
	});

	it("many payments: older ones are added into one line", () => {
		const payments = Array.from({ length: 13 }, (_, i) => ({ id: `p${i}`, amountPkr: 100, method: "raast" as const, paidAt: new Date(2026, 10, 1, i).toISOString() }));
		const p = receiptPage(order({ pricePkr: 2000, paidPkr: 1300, payments }), BIZ, "en", DAY);
		expect(p.body).toContain("3 earlier payments");
		expect(p.body.match(/<tr><td>/g)).toHaveLength(11);
	});

	it("escapes the owner's and the customer's text", () => {
		const p = receiptPage(order({ customerName: "<img src=x>" }), { name: "A & B", phone: "" }, "en", DAY);
		expect(p.body).not.toContain("<img");
		expect(p.body).toContain("A &amp; B");
	});
});

async function setup() {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const rendered: { how: string; page: PageInput; scale?: number }[] = [];
	const opened: string[] = [];
	const fake = (how: string) => async (page: PageInput, o?: { scale?: number }) => {
		rendered.push({ how, page, scale: o?.scale });
		return { bytes: Buffer.from(how), width: 720, height: 1000, title: page.title };
	};
	const receipts = createReceiptService({
		repos,
		getOrder: (id) => orders.get(id),
		render: () => ({ pdf: fake("pdf"), png: fake("png") }),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		openFile: async (p) => void opened.push(p),
		now: () => DAY,
	});
	const o = orders.create({ customerName: "Ayesha Khan", customerContact: null, service: "cv", request: "CV", pricePkr: 1500 });
	return { receipts, orders, o, root, repos, rendered, opened };
}

describe("receipt service (TASK-073)", () => {
	it("needs a payment and a business name, and refuses a cancelled order", async () => {
		const { receipts, orders, o } = await setup();
		expect(receipts.get(o.id).blocked).toMatch(/Record a payment first/);
		await expect(receipts.make(o.id, BIZ, "en")).rejects.toThrow(ReceiptError);
		orders.pay(o.id, 500, "raast");
		expect(receipts.get(o.id).blocked).toBeNull();
		await expect(receipts.make(o.id, { name: " ", phone: "" }, "en")).rejects.toThrow(/business name/);
		orders.cancel(o.id);
		expect(receipts.get(o.id).blocked).toMatch(/cancelled/);
	});

	it("makes the PDF and a sharp PNG for a paid order, keeps the business, and opens only its files", async () => {
		const { receipts, orders, o, root, repos, rendered, opened } = await setup();
		orders.pay(o.id, 1500, "wallet");
		const v = await receipts.make(o.id, BIZ, "ur");
		expect(v.files.map((f) => [f.name, f.kind])).toEqual([
			["Receipt - Ayesha Khan.pdf", "pdf"],
			["Receipt - Ayesha Khan.png", "png"],
		]);
		expect(existsSync(join(root, "customers", o.id, "Receipt - Ayesha Khan.pdf"))).toBe(true);
		expect(rendered.map((r) => [r.how, r.scale])).toEqual([
			["pdf", undefined],
			["png", 2],
		]);
		expect(rendered[0]!.page.body).toContain("پوری رقم ادا ہو گئی");
		expect(repos.settings.get(RECEIPT_SETTINGS_KEY)).toEqual({ business: BIZ, lang: "ur" });
		expect(receipts.get(o.id)).toMatchObject({ business: BIZ, lang: "ur", number: receiptNumber(orders.get(o.id)) });
		await receipts.open(o.id, "Receipt - Ayesha Khan.png");
		expect(opened).toEqual([join(root, "customers", o.id, "Receipt - Ayesha Khan.png")]);
		await expect(receipts.open(o.id, "..\\..\\rozi.db")).rejects.toThrow(/did not make/);
		await expect(receipts.open(o.id, "Receipt - Someone Else.pdf")).rejects.toThrow(/did not make/);
		expect((await receipts.preview(o.id, BIZ, "en")).png).toBe(Buffer.from("png").toString("base64"));
	});

	it("the channels exist", () => {
		expect(Object.values(receiptChannels).map((c) => c.name)).toEqual(["receipts:get", "receipts:preview", "receipts:make", "receipts:open"]);
	});
});
