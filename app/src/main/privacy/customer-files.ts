import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Order } from "@shared/models";
import type { Repos } from "../db/repos";

/**
 * Customer files (PLAN section 10a, TASK-071).
 *
 * Each order's files live in `customers/<order id>`. They stay on this PC and are not in backups.
 * 30 days after an order is delivered or cancelled, its files are due for deletion.
 * Deletion is shown first: Rozi lists the due files, and nothing is deleted until the owner
 * clicks Delete (owner's choice, 2026-11-06). The owner can keep the files of one order;
 * then they are never due.
 */

export const FILE_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
/** Order ids are UUIDs. Anything else is never turned into a path. */
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FileStats = { count: number; bytes: number };

export interface DueFiles extends FileStats {
	orderId: string;
	customerName: string;
	service: string;
	/** When the order was delivered or cancelled. */
	closedAt: string;
	/** closedAt + 30 days. */
	dueAt: string;
}

export class CustomerFilesError extends Error {}

/** When an order's files become due for deletion, or null while the order is open or kept. */
export function filesDueAt(o: Pick<Order, "deliveredAt" | "cancelledAt" | "keepFiles">): string | null {
	const closed = o.deliveredAt ?? o.cancelledAt;
	if (!closed || o.keepFiles) return null;
	return new Date(Date.parse(closed) + FILE_RETENTION_DAYS * DAY_MS).toISOString();
}

export function createCustomerFiles(deps: { root: string; repos: Pick<Repos, "orders">; now?: () => Date; onChange?: () => void }) {
	const root = resolve(deps.root);
	const now = () => deps.now?.() ?? new Date();
	const orders = deps.repos.orders;

	/** The order's folder path. Throws for an id that is not a UUID or that would leave the customers folder. */
	const pathOf = (orderId: string): string => {
		if (!SAFE_ID.test(orderId)) throw new CustomerFilesError("Not an order id.");
		const dir = resolve(root, orderId);
		const rel = relative(root, dir);
		if (!rel || rel.includes(sep) || rel.startsWith("..")) throw new CustomerFilesError("Not an order folder.");
		return dir;
	};

	const mustGet = (orderId: string): Order => {
		const o = orders.get(orderId);
		if (!o) throw new CustomerFilesError("Order not found.");
		return o;
	};

	/** Files and bytes in a folder tree. Links are counted, never followed. Missing folder: 0. */
	const statsOf = (orderId: string): FileStats => {
		let count = 0;
		let bytes = 0;
		const walk = (d: string) => {
			let entries;
			try {
				entries = readdirSync(d, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of entries) {
				const p = join(d, e.name);
				if (e.isDirectory()) walk(p);
				else {
					count++;
					try {
						bytes += lstatSync(p).size;
					} catch {
						/* removed while walking */
					}
				}
			}
		};
		walk(pathOf(orderId));
		return { count, bytes };
	};

	const isDue = (o: Order): boolean => {
		const due = filesDueAt(o);
		return !!due && Date.parse(due) <= now().getTime();
	};

	return {
		root,
		statsOf,

		/** The order's folder, made if missing. Services and receipts write the customer's files here. */
		dirFor(orderId: string): string {
			mustGet(orderId);
			const dir = pathOf(orderId);
			mkdirSync(dir, { recursive: true });
			return dir;
		},

		/** The owner keeps (or stops keeping) this order's files. */
		setKeep(orderId: string, keep: boolean): void {
			mustGet(orderId);
			orders.update(orderId, { keepFiles: keep });
			deps.onChange?.();
		},

		/** Orders whose files are due for deletion now, oldest first. Shown to the owner before anything is deleted. */
		due(): DueFiles[] {
			const out: DueFiles[] = [];
			for (const o of orders.list({ orderBy: "createdAt", desc: false })) {
				if (!isDue(o)) continue;
				const s = statsOf(o.id);
				if (!s.count) continue;
				out.push({ orderId: o.id, customerName: o.customerName, service: o.service, closedAt: (o.deliveredAt ?? o.cancelledAt)!, dueAt: filesDueAt(o)!, ...s });
			}
			return out.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
		},

		/**
		 * The owner clicked Delete on the list. Each order is checked again: an order that is kept,
		 * open again, or not yet due is skipped. Only that order's folder inside customers/ is removed.
		 */
		deleteDue(orderIds: string[]): { deleted: (FileStats & { orderId: string })[]; skipped: { orderId: string; reason: string }[] } {
			const deleted: (FileStats & { orderId: string })[] = [];
			const skipped: { orderId: string; reason: string }[] = [];
			for (const id of new Set(orderIds)) {
				const o = orders.get(id);
				if (!o) {
					skipped.push({ orderId: id, reason: "Order not found." });
					continue;
				}
				if (o.keepFiles) {
					skipped.push({ orderId: id, reason: "You keep this order's files." });
					continue;
				}
				if (!isDue(o)) {
					skipped.push({ orderId: id, reason: "Not due yet." });
					continue;
				}
				const s = statsOf(id);
				rmSync(pathOf(id), { recursive: true, force: true });
				orders.update(id, { filesDeletedAt: now().toISOString() });
				deleted.push({ orderId: id, ...s });
			}
			if (deleted.length) deps.onChange?.();
			return { deleted, skipped };
		},
	};
}

export type CustomerFiles = ReturnType<typeof createCustomerFiles>;
