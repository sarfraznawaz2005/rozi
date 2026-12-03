import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { createServiceTrials, serviceStatus, ServiceTrialError, TRIAL_SERVICES } from "../src/main/orders/services";
import { servicesChannels } from "../src/shared/ipc/services";
import type { ServiceTrial } from "../src/shared/models";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

// Five days before now: orders get the real clock, so they must fall between at(0) and at(10).
const START = new Date(Date.now() - 5 * 86_400_000);
const at = (days: number, hours = 0) => new Date(START.getTime() + days * 86_400_000 + hours * 3_600_000);
const trial = (over: Partial<ServiceTrial> = {}): ServiceTrial => ({ id: "cv", state: "trying", startedAt: START.toISOString(), chats: 0, stoppedAt: null, createdAt: "", updatedAt: "", ...over });

describe("kill rule (TASK-076)", () => {
	it("not started, then trying inside 7 days and 10 conversations", () => {
		expect(serviceStatus("cv", null, { orders: 0, paidPkr: 0 }, at(0)).state).toBe("not_started");
		const s = serviceStatus("cv", trial({ chats: 6 }), { orders: 3, paidPkr: 0 }, at(6, 23));
		expect(s).toMatchObject({ state: "trying", days: 6, conversations: 9, reason: null });
	});

	it("fires on day 7 with no paying customer", () => {
		const s = serviceStatus("cv", trial(), { orders: 0, paidPkr: 0 }, at(7));
		expect(s.state).toBe("kill");
		expect(s.reason).toBe("7 days and no paying customer.");
	});

	it("fires at 10 conversations (chats + orders) before day 7", () => {
		const s = serviceStatus("menu", trial({ id: "menu", chats: 8 }), { orders: 2, paidPkr: 0 }, at(2));
		expect(s.state).toBe("kill");
		expect(s.reason).toBe("10 conversations and no paying customer.");
	});

	it("a paying customer passes the rule, even after day 7", () => {
		expect(serviceStatus("cv", trial({ chats: 30 }), { orders: 1, paidPkr: 500 }, at(20)).state).toBe("earning");
	});

	it("paused and retired stay so; the rule does not fire for them", () => {
		expect(serviceStatus("cv", trial({ state: "paused", stoppedAt: at(8).toISOString() }), { orders: 0, paidPkr: 0 }, at(30)).state).toBe("paused");
		expect(serviceStatus("cv", trial({ state: "retired", stoppedAt: at(8).toISOString() }), { orders: 0, paidPkr: 0 }, at(30)).state).toBe("retired");
	});
});

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	let clock = at(0);
	const orders = createOrders({ repos, db: () => d, now: () => clock });
	let changes = 0;
	const trials = createServiceTrials({ repos, db: () => d, now: () => clock, onChange: () => changes++ });
	return { orders, trials, setClock: (t: Date) => (clock = t), changes: () => changes, db: d };
}

describe("service trials in the database (TASK-076)", () => {
	it("lists every service except Other, not started", async () => {
		const { trials } = await setup();
		const list = trials.list();
		expect(list.map((s) => s.service)).toEqual(TRIAL_SERVICES);
		expect(list.map((s) => s.service)).not.toContain("other");
		expect(list.every((s) => s.state === "not_started")).toBe(true);
	});

	it("the first order starts the trial; the app flags the service after 7 days with no payment", async () => {
		const { orders, trials, setClock } = await setup();
		const o = orders.create({ customerName: "Ali", customerContact: null, service: "cv", request: "", pricePkr: 800 });
		trials.noteOrder(o);
		trials.noteOrder({ service: "other", createdAt: o.createdAt });
		expect(trials.get("cv")).toMatchObject({ state: "trying", startedAt: o.createdAt, orders: 1, conversations: 1 });
		// The database stamps the order with the real clock, so the 7 days count from that time.
		setClock(new Date(Date.parse(o.createdAt) + 7 * 86_400_000 - 60_000));
		expect(trials.get("cv").state).toBe("trying");
		setClock(new Date(Date.parse(o.createdAt) + 7 * 86_400_000));
		expect(trials.get("cv")).toMatchObject({ state: "kill", reason: "7 days and no paying customer." });
	});

	it("counts chats by hand and fires at 10; a cancelled paid order does not count as paying", async () => {
		const { orders, trials, setClock } = await setup();
		trials.start("menu");
		const o = orders.create({ customerName: "Bilal", customerContact: null, service: "menu", request: "", pricePkr: 800 });
		orders.pay(o.id, 400, "raast");
		orders.cancel(o.id);
		setClock(at(1));
		for (let i = 0; i < 9; i++) trials.chat("menu", 1);
		trials.chat("menu", -1);
		trials.chat("menu", 1);
		expect(trials.get("menu")).toMatchObject({ state: "kill", chats: 9, orders: 1, conversations: 10, paidPkr: 0 });
	});

	it("a payment makes it earning; pause, retire and try again", async () => {
		const { orders, trials, setClock, changes } = await setup();
		trials.start("translation");
		const o = orders.create({ customerName: "Sara", customerContact: null, service: "translation", request: "", pricePkr: 2000 });
		orders.pay(o.id, 1000, "wallet");
		setClock(at(9));
		expect(trials.get("translation")).toMatchObject({ state: "earning", paidPkr: 1000 });
		expect(trials.stop("translation", "paused").state).toBe("paused");
		expect(() => trials.chat("translation", 1)).toThrow(ServiceTrialError);
		expect(trials.stop("translation", "retired")).toMatchObject({ state: "retired", stoppedAt: at(9).toISOString() });
		setClock(at(10));
		// Try again: a new clock. Money from before the new start does not count.
		expect(trials.start("translation")).toMatchObject({ state: "trying", days: 0, chats: 0, orders: 0, paidPkr: 0, stoppedAt: null });
		expect(changes()).toBe(4);
	});

	it("refuses Other, a stop before a start, and a bad state in the database", async () => {
		const { trials, db } = await setup();
		expect(() => trials.start("other")).toThrow(/no kill rule/);
		expect(() => trials.stop("cv", "paused")).toThrow(/never started/);
		expect(() => db.prepare("INSERT INTO service_trials (id, state, started_at, created_at, updated_at) VALUES ('cv', 'paused', 'x', 'x', 'x')").run()).toThrow();
	});

	it("the channels exist", () => {
		expect(Object.values(servicesChannels).map((c) => c.name)).toEqual(["services:list", "services:start", "services:chat", "services:stop"]);
	});
});
