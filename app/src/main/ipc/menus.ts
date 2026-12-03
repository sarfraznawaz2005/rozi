import { shell } from "electron";
import { menuChannels } from "@shared/ipc/menus";
import { repos } from "../db/repos";
import { createMenuService, type MenuService } from "../orders/menus";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: MenuService | null = null;

/** Menus and price lists (TASK-080). Files go to the order's customer folder. */
export function menuService(): MenuService {
	instance ??= createMenuService({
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

export function registerMenuIpc(): void {
	handle(menuChannels.get, ({ orderId }) => menuService().get(orderId));
	handle(menuChannels.save, ({ orderId, work }) => menuService().save(orderId, work));
	handle(menuChannels.preview, ({ orderId }) => menuService().preview(orderId));
	handle(menuChannels.make, ({ orderId }) => menuService().make(orderId));
	handle(menuChannels.open, async ({ orderId, name }) => {
		await menuService().open(orderId, name);
		return { ok: true as const };
	});
}
