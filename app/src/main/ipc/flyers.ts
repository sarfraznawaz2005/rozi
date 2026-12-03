import { shell } from "electron";
import { flyerChannels } from "@shared/ipc/flyers";
import { repos } from "../db/repos";
import { createFlyerService, type FlyerService } from "../orders/flyers";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: FlyerService | null = null;

/** Text-and-template flyers (TASK-082). Files go to the order's customer folder. */
export function flyerService(): FlyerService {
	instance ??= createFlyerService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		render: renderer,
		dirFor: (id) => customerFiles().dirFor(id),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerFlyerIpc(): void {
	handle(flyerChannels.get, ({ orderId }) => flyerService().get(orderId));
	handle(flyerChannels.save, ({ orderId, work }) => flyerService().save(orderId, work));
	handle(flyerChannels.preview, ({ orderId }) => flyerService().preview(orderId));
	handle(flyerChannels.make, ({ orderId }) => flyerService().make(orderId));
	handle(flyerChannels.open, async ({ orderId, name }) => {
		await flyerService().open(orderId, name);
		return { ok: true as const };
	});
}
