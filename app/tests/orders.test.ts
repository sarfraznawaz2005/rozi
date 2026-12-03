import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NewOrder, OrderEdit, ordersChannels } from "../src/shared/ipc/orders";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { localDay } from "../src/main/dashboard/dashboard";
import { createOrders, OrderError, stageOf } from "../src/main/orders/orders";
import { deliverChecked, tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

async function setup(now = () => new Date()) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	let changes = 0;
	const orders = createOrders({ repos: createRepos(() => d), db: () => d, now, onChange: () => changes++ });
	return { d, orders, changes: () => changes };
}

const order = { customerName: "Ayesha Khan", customerContact: "0300 1234567", service: "cv", request: "CV for a bank job. I worked 3 years at a school.", pricePkr: 1000 };

describe("orders: refusal rules (TASK-075)", () => {
	it("refuses a banned request when the order is made or changed", async () => {
		const { orders } = await setup();
		expect(() => orders.create({ ...order, request: "Please do my assignment on climate change." })).toThrow(OrderError);
		expect(() => orders.create({ ...order, request: "Add fake experience of 2 years." })).toThrow(/Rozi refuses this work. Rozi does not invent experience/);
		expect(orders.list("all")).toHaveLength(0);
		const o = orders.create(order);
		expect(() => orders.update({ id: o.id, request: "Also make an experience letter." })).toThrow(/Rozi refuses this work/);
		expect(orders.get(o.id).request).toBe(order.request);
		expect(orders.update({ id: o.id, customerName: "Aisha" }).customerName).toBe("Aisha");
	});
});

describe("orders: new to paid and delivered", () => {
	it("an order moves from new to part paid, paid, and paid and delivered", async () => {
		const { orders, changes } = await setup();
		const o = orders.create(order);
		expect(o).toMatchObject({ stage: "new", pricePkr: 1000, paidPkr: 0, deliveredAt: null, payments: [] });
		expect(orders.pay(o.id, 500, "raast")).toMatchObject({ stage: "part_paid", paidPkr: 500 });
		expect(orders.pay(o.id, 500, "wallet")).toMatchObject({ stage: "paid", paidPkr: 1000 });
		const done = deliverChecked(orders, o.id);
		expect(done.stage).toBe("done");
		expect(done.deliveredAt).not.toBeNull();
		expect(done.payments.map((p) => [p.amountPkr, p.method])).toEqual([
			[500, "raast"],
			[500, "wallet"],
		]);
		expect(changes()).toBe(10); // create, 2 payments, 6 checks, deliver
		expect(orders.list("active")).toEqual([]);
		expect(orders.list("done").map((v) => v.id)).toEqual([o.id]);
	});

	it("delivered before full payment shows the money still due, and finishes when paid", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		orders.pay(o.id, 500, "raast");
		expect(deliverChecked(orders, o.id).stage).toBe("delivered");
		expect(orders.counts()).toEqual({ active: 1, done: 0, duePkr: 500 });
		expect(orders.pay(o.id, 500, "raast").stage).toBe("done");
		expect(orders.counts()).toEqual({ active: 0, done: 1, duePkr: 0 });
	});

	it("refuses overpayment, double delivery, and changes after delivery", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		expect(() => orders.pay(o.id, 1001, "raast")).toThrow(/Rs 1,000 is still due/);
		orders.pay(o.id, 1000, "raast");
		expect(() => orders.pay(o.id, 1, "raast")).toThrow(/already paid in full/);
		deliverChecked(orders, o.id);
		expect(() => orders.deliver(o.id)).toThrow(/already delivered/);
		expect(() => orders.update({ id: o.id, pricePkr: 2000 })).toThrow(/delivered order cannot be changed/);
		expect(() => orders.cancel(o.id)).toThrow(/delivered order cannot be cancelled/);
	});

	it("a cancelled order keeps its payments, takes no new ones, and cannot be delivered", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		orders.pay(o.id, 300, "wallet");
		const c = orders.cancel(o.id);
		expect(c).toMatchObject({ stage: "cancelled", paidPkr: 300 });
		expect(() => orders.pay(o.id, 100, "raast")).toThrow(OrderError);
		expect(() => orders.deliver(o.id)).toThrow(/cancelled order cannot be delivered/);
		expect(orders.list("done").map((v) => v.stage)).toEqual(["cancelled"]);
	});

	it("edits while open; the price cannot go below what was paid", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		orders.pay(o.id, 600, "raast");
		expect(orders.update({ id: o.id, pricePkr: 1500, customerContact: "" })).toMatchObject({ pricePkr: 1500, customerContact: null, stage: "part_paid" });
		expect(() => orders.update({ id: o.id, pricePkr: 500 })).toThrow(/price cannot be less than what the customer already paid/);
	});

	it("a payment recorded by mistake can be removed", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		const p = orders.pay(o.id, 1000, "raast").payments[0]!;
		expect(orders.removePayment(p.id)).toMatchObject({ stage: "new", paidPkr: 0 });
	});

	it("income today counts payments by local day", async () => {
		let t = new Date();
		const { orders } = await setup(() => t);
		const o = orders.create({ ...order, pricePkr: 5000 });
		orders.pay(o.id, 700, "raast");
		t = new Date(Date.now() - 3 * 86_400_000);
		orders.pay(o.id, 300, "raast");
		expect(orders.incomeOn(localDay(new Date()))).toBe(700);
		expect(orders.incomeOn(localDay(t))).toBe(300);
	});
});

describe("orders: the database holds the money rules too", () => {
	it("triggers refuse overpayment, payments on cancelled orders, and delivering a cancelled order", async () => {
		const { d, orders } = await setup();
		const o = orders.create(order);
		const ins = (amount: number) => d.prepare("INSERT INTO order_payments (id, order_id, amount_pkr, method, paid_at, created_at, updated_at) VALUES (?, ?, ?, 'raast', 'x', 'x', 'x')").run(crypto.randomUUID(), o.id, amount);
		ins(900);
		expect(() => ins(200)).toThrow(/more than the order price/);
		expect(() => d.prepare("UPDATE orders SET price_pkr = 100 WHERE id = ?").run(o.id)).toThrow(/price cannot be less/);
		d.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = 'x' WHERE id = ?").run(o.id);
		expect(() => ins(1)).toThrow(/cancelled order cannot get a payment/);
		expect(() => d.prepare("UPDATE orders SET status = 'delivered', delivered_at = 'x', cancelled_at = NULL WHERE id = ?").run(o.id)).toThrow(/cancelled order cannot be delivered/);
		expect(() => d.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").run(o.id)).toThrow();
	});

	it("deleting an order deletes its payments", async () => {
		const { d, orders } = await setup();
		const o = orders.create(order);
		orders.pay(o.id, 100, "raast");
		d.prepare("DELETE FROM orders WHERE id = ?").run(o.id);
		expect((d.prepare("SELECT count(*) AS n FROM order_payments").get() as { n: number }).n).toBe(0);
	});
});

describe("orders: input checks", () => {
	it("refuses a missing name, an unknown service, and a price that is not whole rupees", () => {
		expect(NewOrder.safeParse({ ...order, customerName: "  " }).success).toBe(false);
		expect(NewOrder.safeParse({ ...order, service: "logo" }).success).toBe(false);
		expect(NewOrder.safeParse({ ...order, pricePkr: 0 }).success).toBe(false);
		expect(NewOrder.safeParse({ ...order, pricePkr: 99.5 }).success).toBe(false);
		expect(NewOrder.parse({ customerName: " Ali ", service: "menu", pricePkr: 800 })).toEqual({ customerName: "Ali", customerContact: null, service: "menu", request: "", pricePkr: 800 });
		expect(OrderEdit.safeParse({ id: "x", pricePkr: -1 }).success).toBe(false);
		expect(ordersChannels.pay.input.safeParse({ id: "x", amountPkr: 10, method: "cash" }).success).toBe(false);
	});

	it("no AI logo service while AI images are off (PLAN: logo work is hidden)", () => {
		expect(NewOrder.shape.service.options).not.toContain("logo");
	});

	it("stage names", () => {
		expect(stageOf({ status: "open", pricePkr: 10 }, 0)).toBe("new");
		expect(stageOf({ status: "open", pricePkr: 10 }, 10)).toBe("paid");
		expect(stageOf({ status: "delivered", pricePkr: 10 }, 5)).toBe("delivered");
		expect(stageOf({ status: "cancelled", pricePkr: 10 }, 10)).toBe("cancelled");
	});
});
