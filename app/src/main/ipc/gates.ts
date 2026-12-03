import { gatesChannels } from "@shared/ipc/gates";
import { repos } from "../db/repos";
import { createGates, type Gates } from "../orders/gates";
import { notifyOrdersChanged } from "./orders";
import { handle } from "./register";

let instance: Gates | null = null;

/** Quick earning gate records (TASK-089). A check tells the Local Services page, the same as an order change. */
export function gates(): Gates {
	instance ??= createGates({ repos, onChange: notifyOrdersChanged });
	return instance;
}

export function registerGatesIpc(): void {
	handle(gatesChannels.get, ({ service }) => gates().get(service));
	handle(gatesChannels.check, ({ service, input }) => gates().check(service, input));
}
