import { shell } from "electron";
import { cvChannels } from "@shared/ipc/cv";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { readDocument } from "../docs/read";
import { createCvService, type CvService } from "../orders/cv";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: CvService | null = null;

/** The CV and cover letter service (TASK-077). Files go to the order's customer folder. */
export function cvService(): CvService {
	instance ??= createCvService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		ai,
		render: renderer,
		dirFor: (id) => customerFiles().dirFor(id),
		readDocument,
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerCvIpc(): void {
	handle(cvChannels.get, ({ orderId }) => cvService().get(orderId));
	handle(cvChannels.save, ({ orderId, work }) => cvService().save(orderId, work));
	handle(cvChannels.addFile, ({ orderId, name, bytes }) => cvService().addFile(orderId, name, bytes));
	handle(cvChannels.draft, ({ orderId }) => cvService().draft(orderId));
	handle(cvChannels.preview, ({ orderId, kind }) => cvService().preview(orderId, kind));
	handle(cvChannels.make, ({ orderId }) => cvService().make(orderId));
	handle(cvChannels.open, async ({ orderId, name }) => {
		await cvService().open(orderId, name);
		return { ok: true as const };
	});
}
