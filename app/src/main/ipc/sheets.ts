import { shell } from "electron";
import { sheetChannels } from "@shared/ipc/sheets";
import { repos } from "../db/repos";
import { createSheetService, type SheetService } from "../orders/sheets";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: SheetService | null = null;

/** Excel stock, udhaar and invoice sheets (TASK-079). Files go to the order's customer folder. */
export function sheetService(): SheetService {
	instance ??= createSheetService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		dirFor: (id) => customerFiles().dirFor(id),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerSheetIpc(): void {
	handle(sheetChannels.get, ({ orderId }) => sheetService().get(orderId));
	handle(sheetChannels.save, ({ orderId, work }) => sheetService().save(orderId, work));
	handle(sheetChannels.make, ({ orderId }) => sheetService().make(orderId));
	handle(sheetChannels.open, async ({ orderId, name }) => {
		await sheetService().open(orderId, name);
		return { ok: true as const };
	});
}
