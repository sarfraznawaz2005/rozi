import { shell } from "electron";
import { worksheetChannels } from "@shared/ipc/worksheets";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createWorksheetService, type WorksheetService } from "../orders/worksheets";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: WorksheetService | null = null;

/** Worksheets and exam papers (TASK-083). Files go to the order's customer folder. */
export function worksheetService(): WorksheetService {
	instance ??= createWorksheetService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		ai,
		render: renderer,
		dirFor: (id) => customerFiles().dirFor(id),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerWorksheetIpc(): void {
	const s = worksheetService;
	handle(worksheetChannels.get, ({ orderId }) => s().get(orderId));
	handle(worksheetChannels.save, ({ orderId, work }) => s().save(orderId, work));
	handle(worksheetChannels.write, ({ orderId, all }) => s().write(orderId, { all }));
	handle(worksheetChannels.preview, ({ orderId }) => s().preview(orderId));
	handle(worksheetChannels.make, ({ orderId }) => s().make(orderId));
	handle(worksheetChannels.open, async ({ orderId, name }) => {
		await s().open(orderId, name);
		return { ok: true as const };
	});
}
