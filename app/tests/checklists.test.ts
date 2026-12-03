import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { SERVICES } from "../src/shared/ipc/orders";
import { checklistFor } from "../src/shared/orders/checklists";
import { deliverChecked, tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

async function setup(migrations = MIGRATIONS) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, migrations);
	const orders = createOrders({ repos: createRepos(() => d), db: () => d });
	return { d, orders };
}
const order = { customerName: "Ayesha Khan", customerContact: "0300 1234567", service: "cv", request: "CV please", pricePkr: 1000 };

describe("check-before-delivery lists (TASK-072)", () => {
	it("every service has a short list for names, numbers, dates and Urdu text", () => {
		for (const s of SERVICES) {
			const ids = checklistFor(s.id).map((i) => i.id);
			expect(ids.slice(0, 4), s.id).toEqual(["names", "numbers", "dates", "urdu"]);
			expect(ids.length, s.id).toBeLessThanOrEqual(6);
			expect(ids[4], s.id).toBe("ai-told");
			expect(new Set(ids).size, s.id).toBe(ids.length);
		}
		expect(checklistFor("cv").map((i) => i.id)).toContain("cv-contact");
	});

	it("delivery is blocked until every check is ticked", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		expect(o.checklist).toMatchObject({ complete: false, left: 6 });
		expect(() => orders.deliver(o.id)).toThrow("Tick every check before delivery. 6 checks are left.");
		const items = o.checklist.items.map((i) => i.id);
		for (const id of items.slice(0, -1)) orders.check(o.id, id, true);
		expect(() => orders.deliver(o.id)).toThrow("Tick every check before delivery. 1 check is left.");
		expect(orders.get(o.id).stage).toBe("new");
		const ready = orders.check(o.id, items.at(-1)!, true);
		expect(ready.checklist).toMatchObject({ complete: true, left: 0 });
		expect(ready.checklist.items.every((i) => i.tickedAt)).toBe(true);
		expect(orders.deliver(o.id).deliveredAt).not.toBeNull();
	});

	it("unticking one check blocks delivery again", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		for (const i of o.checklist.items) orders.check(o.id, i.id, true);
		expect(orders.check(o.id, "dates", false).checklist).toMatchObject({ complete: false, left: 1 });
		expect(() => orders.deliver(o.id)).toThrow(/1 check is left/);
	});

	it("an edit to the order clears the ticks; an edit with the same values does not", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		for (const i of o.checklist.items) orders.check(o.id, i.id, true);
		expect(orders.update({ id: o.id, customerName: "Ayesha Khan" }).checklist.complete).toBe(true);
		expect(orders.update({ id: o.id, customerName: "Aisha Khan" }).checklist).toMatchObject({ complete: false, left: 6 });
		// A new service gets its own list.
		for (const i of orders.get(o.id).checklist.items) orders.check(o.id, i.id, true);
		const t = orders.update({ id: o.id, service: "translation" });
		expect(t.checklist.items.map((i) => i.id)).toContain("tr-complete");
		expect(t.checklist.complete).toBe(false);
		expect(() => orders.deliver(o.id)).toThrow(/Tick every check/);
	});

	it("refuses checks that are not on the list, and checks on delivered or cancelled orders", async () => {
		const { orders } = await setup();
		const o = orders.create(order);
		expect(() => orders.check(o.id, "tr-complete", true)).toThrow(/not on the order's list/);
		deliverChecked(orders, o.id);
		expect(() => orders.check(o.id, "names", false)).toThrow(/already delivered/);
		const c = orders.create(order);
		orders.cancel(c.id);
		expect(() => orders.check(c.id, "names", true)).toThrow(/cancelled order has no checks/);
	});

	it("the database refuses delivery without checks, even if app code skips them", async () => {
		const { d, orders } = await setup();
		const o = orders.create(order);
		expect(() => d.prepare("UPDATE orders SET status = 'delivered', delivered_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(o.id)).toThrow(/Tick every check before delivery/);
		d.prepare("UPDATE orders SET checked_at = 'x' WHERE id = ?").run(o.id);
		d.prepare("UPDATE orders SET status = 'delivered', delivered_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(o.id);
		expect(orders.get(o.id).stage).toBe("delivered");
	});

	it("orders delivered before the lists existed stay delivered and count as checked", async () => {
		const { d } = await setup(MIGRATIONS.filter((m) => m.version < 8));
		d.prepare("INSERT INTO orders (id, customer_name, service, request, price_pkr, status, delivered_at, created_at, updated_at) VALUES ('old', 'Ali', 'cv', '', 500, 'delivered', '2026-10-01T00:00:00.000Z', 'x', 'x')").run();
		d.prepare("INSERT INTO orders (id, customer_name, service, request, price_pkr, status, created_at, updated_at) VALUES ('open', 'Sara', 'cv', '', 500, 'open', 'x', 'x')").run();
		await runMigrations(d, MIGRATIONS);
		const orders = createOrders({ repos: createRepos(() => d), db: () => d });
		expect(d.prepare("SELECT checked_at AS c FROM orders WHERE id = 'old'").get()).toEqual({ c: "2026-10-01T00:00:00.000Z" });
		expect(orders.get("open").checklist.complete).toBe(false);
		expect(() => orders.deliver("open")).toThrow(/Tick every check/);
	});
});
