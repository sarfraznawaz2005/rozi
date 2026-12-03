import { shell } from "electron";
import { receiptChannels } from "@shared/ipc/receipts";
import { repos } from "../db/repos";
import { createReceiptService, type ReceiptService } from "../orders/receipts";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: ReceiptService | null = null;

/** Receipts (TASK-073). Files go to the order's customer folder. */
export function receiptService(): ReceiptService {
	instance ??= createReceiptService({
		repos,
		getOrder: (id) => orders().get(id),
		render: renderer,
		dirFor: (id) => customerFiles().dirFor(id),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerReceiptIpc(): void {
	handle(receiptChannels.get, ({ orderId }) => receiptService().get(orderId));
	handle(receiptChannels.preview, ({ orderId, business, lang }) => receiptService().preview(orderId, business, lang));
	handle(receiptChannels.make, ({ orderId, business, lang }) => receiptService().make(orderId, business, lang));
	handle(receiptChannels.open, async ({ orderId, name }) => {
		await receiptService().open(orderId, name);
		return { ok: true as const };
	});
}
