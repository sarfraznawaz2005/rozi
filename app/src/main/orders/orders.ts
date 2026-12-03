import type { OrderFilter, OrderStage, OrderView, PayMethod } from "@shared/ipc/orders";
import type { Order, OrderPayment } from "@shared/models";
import { inTransaction, type Db } from "../db/connection";
import type { Repos } from "../db/repos";
import { localDay } from "../dashboard/dashboard";
import { filesDueAt, type FileStats } from "../privacy/customer-files";
import { checklistFor, checklistState } from "@shared/orders/checklists";
import { refusalText } from "@shared/orders/rules";

/**
 * Local Services orders (TASK-066). Plain code, no AI: the owner records each step by hand.
 * An order is open, then delivered (or cancelled). Payments are separate rows, so part payment
 * (for example 50% first, PLAN "Ranked ways") and a payment made by mistake can be shown and undone.
 * The database triggers (migration 6) also refuse overpayment and payments on cancelled orders.
 */

export class OrderError extends Error {}

export type OrderEditInput = { id: string; customerName?: string; customerContact?: string | null; service?: string; request?: string; pricePkr?: number };

export function stageOf(o: Pick<Order, "status" | "pricePkr">, paidPkr: number): OrderStage {
	if (o.status === "cancelled") return "cancelled";
	const paidInFull = paidPkr >= o.pricePkr;
	if (o.status === "delivered") return paidInFull ? "done" : "delivered";
	if (paidInFull) return "paid";
	return paidPkr > 0 ? "part_paid" : "new";
}

export function createOrders(deps: {
	repos: Pick<Repos, "orders" | "orderPayments">;
	db: () => Db;
	now?: () => Date;
	onChange?: () => void;
	/** Customer files of an order (privacy/customer-files.ts). Missing: none (tests). */
	filesOf?: (orderId: string) => FileStats;
	/** Why a service takes no new orders (quick earning gate, TASK-089). null: it does. */
	offReason?: (service: string) => string | null;
}) {
	const { orders, orderPayments } = deps.repos;
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const changed = () => deps.onChange?.();

	const paymentsOf = (orderId: string): OrderPayment[] => orderPayments.list({ where: { orderId }, orderBy: "paidAt", desc: false });

	function view(o: Order): OrderView {
		const payments = paymentsOf(o.id);
		const paidPkr = payments.reduce((n, p) => n + p.amountPkr, 0);
		return {
			id: o.id,
			customerName: o.customerName,
			customerContact: o.customerContact,
			service: o.service,
			request: o.request,
			pricePkr: o.pricePkr,
			paidPkr,
			stage: stageOf(o, paidPkr),
			deliveredAt: o.deliveredAt,
			cancelledAt: o.cancelledAt,
			createdAt: o.createdAt,
			payments: payments.map((p) => ({ id: p.id, amountPkr: p.amountPkr, method: p.method, paidAt: p.paidAt })),
			files: deps.filesOf?.(o.id) ?? { count: 0, bytes: 0 },
			keepFiles: o.keepFiles,
			filesDueAt: filesDueAt(o),
			filesDeletedAt: o.filesDeletedAt,
			checklist: checklistState(o.service, o.checks),
		};
	}

	function mustGet(id: string): Order {
		const o = orders.get(id);
		if (!o) throw new OrderError("Order not found.");
		return o;
	}

	/** Database rule errors come back as plain words for the owner. */
	function guard<T>(fn: () => T): T {
		try {
			return inTransaction(fn, deps.db());
		} catch (err) {
			if (err instanceof OrderError) throw err;
			const m = /(Payments cannot be more[^.]*\.|A cancelled order[^.]*\.|The price cannot be less[^.]*\.|Tick every check before delivery\.)/.exec((err as Error).message);
			if (m) throw new OrderError(m[1]);
			throw err;
		}
	}

	return {
		list(filter: OrderFilter = "active"): OrderView[] {
			const all = orders.list({ orderBy: "createdAt" }).map(view);
			if (filter === "all") return all;
			const finished = (v: OrderView) => v.stage === "done" || v.stage === "cancelled";
			return all.filter((v) => (filter === "done" ? finished(v) : !finished(v)));
		},

		get: (id: string): OrderView => view(mustGet(id)),

		create(input: { customerName: string; customerContact: string | null; service: string; request: string; pricePkr: number }): OrderView {
			// Refusal rules (TASK-075): banned work never becomes an order.
			const refused = refusalText(input.request);
			if (refused) throw new OrderError(refused);
			const off = deps.offReason?.(input.service);
			if (off) throw new OrderError(off);
			const o = orders.create({ customerName: input.customerName, customerContact: input.customerContact || null, service: input.service, request: input.request, pricePkr: input.pricePkr });
			changed();
			return view(o);
		},

		/** Details can change while the order is open. The work changed, so the checks start again. */
		update(input: OrderEditInput): OrderView {
			const o = guard(() => {
				const cur = mustGet(input.id);
				if (cur.status !== "open") throw new OrderError(cur.status === "cancelled" ? "A cancelled order cannot be changed." : "A delivered order cannot be changed.");
				const { id, ...patch } = input;
				const refused = patch.request !== undefined ? refusalText(patch.request) : null;
				if (refused) throw new OrderError(refused);
				const off = patch.service !== undefined && patch.service !== cur.service ? deps.offReason?.(patch.service) : null;
				if (off) throw new OrderError(off);
				if (patch.customerContact !== undefined) patch.customerContact = patch.customerContact || null;
				const changes = (Object.keys(patch) as (keyof typeof patch)[]).some((k) => patch[k] !== undefined && patch[k] !== cur[k]);
				return orders.update(id, changes ? { ...patch, checks: {}, checkedAt: null } : patch)!;
			});
			changed();
			return view(o);
		},

		/** The service work changed (TASK-077): the checks start again. Only open orders have work to change. */
		workChanged(id: string): void {
			const cur = mustGet(id);
			if (cur.status !== "open") throw new OrderError(cur.status === "cancelled" ? "A cancelled order cannot be changed." : "A delivered order cannot be changed.");
			if (Object.keys(cur.checks).length || cur.checkedAt) {
				orders.update(id, { checks: {}, checkedAt: null });
				changed();
			}
		},

		pay(id: string, amountPkr: number, method: PayMethod): OrderView {
			guard(() => {
				const o = mustGet(id);
				if (o.status === "cancelled") throw new OrderError("A cancelled order cannot get a payment.");
				const due = o.pricePkr - paymentsOf(id).reduce((n, p) => n + p.amountPkr, 0);
				if (due <= 0) throw new OrderError("This order is already paid in full.");
				if (amountPkr > due) throw new OrderError(`Payments cannot be more than the order price. Rs ${due.toLocaleString("en")} is still due.`);
				orderPayments.create({ orderId: id, amountPkr, method, paidAt: now() });
			});
			changed();
			return view(mustGet(id));
		},

		removePayment(paymentId: string): OrderView {
			const p = orderPayments.get(paymentId);
			if (!p) throw new OrderError("Payment not found.");
			orderPayments.remove(paymentId);
			changed();
			return view(mustGet(p.orderId));
		},

		/** Ticks or unticks one item of the order's check-before-delivery list. */
		check(id: string, item: string, ticked: boolean): OrderView {
			const o = guard(() => {
				const cur = mustGet(id);
				if (cur.status !== "open") throw new OrderError(cur.status === "cancelled" ? "A cancelled order has no checks." : "This order is already delivered.");
				if (!checklistFor(cur.service).some((i) => i.id === item)) throw new OrderError("This check is not on the order's list.");
				const checks = { ...cur.checks };
				if (ticked) checks[item] ??= now();
				else delete checks[item];
				const done = checklistState(cur.service, checks).complete;
				return orders.update(id, { checks, checkedAt: done ? (cur.checkedAt ?? now()) : null })!;
			});
			changed();
			return view(o);
		},

		/** The owner delivered the work. Refused until every check is ticked (TASK-072). */
		deliver(id: string): OrderView {
			const o = guard(() => {
				const cur = mustGet(id);
				if (cur.status === "cancelled") throw new OrderError("A cancelled order cannot be delivered.");
				if (cur.status === "delivered") throw new OrderError("This order is already delivered.");
				const list = checklistState(cur.service, cur.checks);
				if (!list.complete || !cur.checkedAt) throw new OrderError(`Tick every check before delivery. ${list.left} ${list.left === 1 ? "check is" : "checks are"} left.`);
				return orders.update(id, { status: "delivered", deliveredAt: now() })!;
			});
			changed();
			return view(o);
		},

		/** Payments stay on record, so the owner sees any money to give back. */
		cancel(id: string): OrderView {
			const o = guard(() => {
				const cur = mustGet(id);
				if (cur.status === "delivered") throw new OrderError("A delivered order cannot be cancelled.");
				if (cur.status === "cancelled") throw new OrderError("This order is already cancelled.");
				return orders.update(id, { status: "cancelled", cancelledAt: now() })!;
			});
			changed();
			return view(o);
		},

		counts(): { active: number; done: number; duePkr: number } {
			const all = orders.list({}).map(view);
			const finished = (v: OrderView) => v.stage === "done" || v.stage === "cancelled";
			const active = all.filter((v) => !finished(v));
			return { active: active.length, done: all.length - active.length, duePkr: active.reduce((n, v) => n + (v.pricePkr - v.paidPkr), 0) };
		},

		/** Rupees received on one local day (Dashboard "Income today"). */
		incomeOn(day: string): number {
			// paid_at is UTC; the local day can start up to 14 h earlier or later. Read a wide window, then filter.
			const [y, m, d] = day.split("-").map(Number);
			const from = new Date(Date.UTC(y!, m! - 1, d!) - 86_400_000).toISOString();
			const to = new Date(Date.UTC(y!, m! - 1, d!) + 2 * 86_400_000).toISOString();
			const rows = deps.db().prepare("SELECT amount_pkr AS a, paid_at AS t FROM order_payments WHERE paid_at >= ? AND paid_at < ?").all(from, to) as { a: number; t: string }[];
			return rows.filter((r) => localDay(new Date(r.t)) === day).reduce((n, r) => n + r.a, 0);
		},
	};
}

export type Orders = ReturnType<typeof createOrders>;
