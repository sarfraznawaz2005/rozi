import { shell } from "electron";
import { subtitleChannels } from "@shared/ipc/subtitles";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createSubtitleService, type SubtitleService } from "../orders/subtitles";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: SubtitleService | null = null;

/** Subtitles and Urdu copy (TASK-086). Files go to the order's customer folder. */
export function subtitleService(): SubtitleService {
	instance ??= createSubtitleService({
		repos,
		workChanged: (id) => orders().workChanged(id),
		ai,
		dirFor: (id) => customerFiles().dirFor(id),
		openFile: async (path) => {
			const err = await shell.openPath(path);
			if (err) throw new Error(`Windows could not open the file: ${err}`);
		},
	});
	return instance;
}

export function registerSubtitleIpc(): void {
	const s = subtitleService;
	handle(subtitleChannels.get, ({ orderId }) => s().get(orderId));
	handle(subtitleChannels.save, ({ orderId, work }) => s().save(orderId, work));
	handle(subtitleChannels.load, ({ orderId, srt }) => s().load(orderId, srt));
	handle(subtitleChannels.translate, ({ orderId, all }) => s().translate(orderId, { all }));
	handle(subtitleChannels.make, ({ orderId }) => s().make(orderId));
	handle(subtitleChannels.open, async ({ orderId, name }) => {
		await s().open(orderId, name);
		return { ok: true as const };
	});
}
