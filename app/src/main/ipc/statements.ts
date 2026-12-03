import { shell } from "electron";
import { statementChannels } from "@shared/ipc/statements";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createStatementService, type StatementService } from "../orders/statements";
import { renderer } from "../render";
import { customerFiles, orders } from "./orders";
import { handle } from "./register";

let instance: StatementService | null = null;

/** Personal statement editing (TASK-088). Files go to the order's customer folder. */
export function statementService(): StatementService {
	instance ??= createStatementService({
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

export function registerStatementIpc(): void {
	const s = statementService;
	handle(statementChannels.get, ({ orderId }) => s().get(orderId));
	handle(statementChannels.save, ({ orderId, work }) => s().save(orderId, work));
	handle(statementChannels.edit, ({ orderId }) => s().edit(orderId));
	handle(statementChannels.make, ({ orderId }) => s().make(orderId));
	handle(statementChannels.open, async ({ orderId, name }) => {
		await s().open(orderId, name);
		return { ok: true as const };
	});
}
