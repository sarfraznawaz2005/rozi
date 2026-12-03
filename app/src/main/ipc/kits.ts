import { shell } from "electron";
import { kitChannels } from "@shared/ipc/kits";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createKitService, type KitService } from "../orders/kits";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: KitService | null = null;

/** Text kits: Google profile, WhatsApp Business, property listings (Epic 3B). Files go to the order's customer folder. */
export function kitService(): KitService {
	instance ??= createKitService({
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

export function registerKitIpc(): void {
	const s = kitService;
	handle(kitChannels.get, ({ orderId }) => s().get(orderId));
	handle(kitChannels.save, ({ orderId, work }) => s().save(orderId, work));
	handle(kitChannels.write, ({ orderId }) => s().write(orderId));
	handle(kitChannels.make, ({ orderId }) => s().make(orderId));
	handle(kitChannels.open, async ({ orderId, name }) => {
		await s().open(orderId, name);
		return { ok: true as const };
	});
}
