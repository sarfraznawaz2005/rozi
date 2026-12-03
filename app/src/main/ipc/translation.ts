import { shell } from "electron";
import { translationChannels } from "@shared/ipc/translation";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { readDocument } from "../docs/read";
import { createTranslationService, type TranslationService } from "../orders/translation";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: TranslationService | null = null;

/** The English-Urdu translation service (TASK-078). Files go to the order's customer folder. */
export function translationService(): TranslationService {
	instance ??= createTranslationService({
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

export function registerTranslationIpc(): void {
	const t = translationService;
	handle(translationChannels.get, ({ orderId }) => t().get(orderId));
	handle(translationChannels.save, ({ orderId, work }) => t().save(orderId, work));
	handle(translationChannels.addFile, ({ orderId, name, bytes }) => t().addFile(orderId, name, bytes));
	handle(translationChannels.translate, ({ orderId, all }) => t().translate(orderId, { all }));
	handle(translationChannels.back, ({ orderId }) => t().back(orderId));
	handle(translationChannels.preview, ({ orderId }) => t().preview(orderId));
	handle(translationChannels.make, ({ orderId }) => t().make(orderId));
	handle(translationChannels.open, async ({ orderId, name }) => {
		await t().open(orderId, name);
		return { ok: true as const };
	});
	handle(translationChannels.glossary, () => t().glossary());
	handle(translationChannels.saveGlossary, ({ glossary }) => t().saveGlossary(glossary));
}
