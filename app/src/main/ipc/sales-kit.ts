import { salesKitChannels } from "@shared/ipc/sales-kit";
import { ai } from "../ai";
import { repos } from "../db/repos";
import { createSalesKit, type SalesKits } from "../orders/sales-kit";
import { gates } from "./gates";
import { handle } from "./register";

let instance: SalesKits | null = null;

/** The app's Sales Kits (TASK-074). The AI service is built on first use. */
export function salesKits(): SalesKits {
	instance ??= createSalesKit({ repos, ai, offReason: (s) => gates().offReason(s) });
	return instance;
}

export function registerSalesKitIpc(): void {
	handle(salesKitChannels.list, () => salesKits().list());
	handle(salesKitChannels.setPrices, ({ service, prices }) => salesKits().setPrices(service, prices));
	handle(salesKitChannels.make, ({ service }) => salesKits().make(service));
}
