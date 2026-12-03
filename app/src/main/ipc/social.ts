import { shell } from "electron";
import { socialChannels } from "@shared/ipc/social";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createSocialService, type SocialService } from "../orders/social";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: SocialService | null = null;

/** Shop social posts (TASK-081). Files go to the order's customer folder. */
export function socialService(): SocialService {
	instance ??= createSocialService({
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

export function registerSocialIpc(): void {
	const s = socialService;
	handle(socialChannels.get, ({ orderId }) => s().get(orderId));
	handle(socialChannels.save, ({ orderId, work }) => s().save(orderId, work));
	handle(socialChannels.write, ({ orderId }) => s().write(orderId));
	handle(socialChannels.preview, ({ orderId, index }) => s().preview(orderId, index));
	handle(socialChannels.make, ({ orderId }) => s().make(orderId));
	handle(socialChannels.open, async ({ orderId, name }) => {
		await s().open(orderId, name);
		return { ok: true as const };
	});
}
