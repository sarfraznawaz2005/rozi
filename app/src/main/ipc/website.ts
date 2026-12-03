import { shell } from "electron";
import { websiteChannels } from "@shared/ipc/website";
import { repos } from "../db/repos";
import { createWebsiteService, type WebsiteService } from "../orders/website";
import { renderer } from "../render";
import { gates } from "./gates";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: WebsiteService | null = null;

/** Simple shop website (TASK-089, test-only). Files go to the order's customer folder. */
export function websiteService(): WebsiteService {
	instance ??= createWebsiteService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		render: renderer,
		dirFor: (id) => customerFiles().dirFor(id),
		offReason: (s) => gates().offReason(s),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
		showInFolder: (path) => shell.showItemInFolder(path),
	});
	return instance;
}

export function registerWebsiteIpc(): void {
	handle(websiteChannels.get, ({ orderId }) => websiteService().get(orderId));
	handle(websiteChannels.save, ({ orderId, work }) => websiteService().save(orderId, work));
	handle(websiteChannels.make, ({ orderId }) => websiteService().make(orderId));
	handle(websiteChannels.open, async ({ orderId, name }) => {
		await websiteService().open(orderId, name);
		return { ok: true as const };
	});
}
