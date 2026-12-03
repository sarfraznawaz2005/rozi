import type { Orders } from "../src/main/orders/orders";
import type { OrderView } from "../src/shared/ipc/orders";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A fresh temp folder per test. The OS cleans the temp root. */
export function tempDir(prefix = "rozi-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/** Ticks every check-before-delivery item, then delivers (TASK-072). */
export function deliverChecked(orders: Orders, id: string): OrderView {
	for (const i of orders.get(id).checklist.items) orders.check(id, i.id, true);
	return orders.deliver(id);
}
