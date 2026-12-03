import { BrowserWindow } from "electron";
import { ordersChannels, ordersEvents } from "@shared/ipc/orders";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { appFolders } from "../app/folders";
import { writeLog } from "../app/logger";
import { createOrders, type Orders } from "../orders/orders";
import { createCustomerFiles, type CustomerFiles } from "../privacy/customer-files";
import { notifyDashboardChanged, registerDashboardSource } from "./dashboard";
import { handle } from "./register";
import { gates } from "./gates";
import { serviceTrials } from "./services";

let instance: Orders | null = null;
let files: CustomerFiles | null = null;

/** Tells open windows that orders (or service trials) changed. */
export const notifyOrdersChanged = (): void => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(ordersEvents.changed);
	notifyDashboardChanged();
};

/** Customer files, one folder per order under customers/ (TASK-071). */
export function customerFiles(): CustomerFiles {
	files ??= createCustomerFiles({ root: appFolders().customers, repos, onChange: notifyOrdersChanged });
	return files;
}

/** The app's orders. Every change tells open windows (Local Services page and Dashboard). */
export function orders(): Orders {
	instance ??= createOrders({ repos, db, onChange: notifyOrdersChanged, filesOf: (id) => customerFiles().statsOf(id), offReason: (s) => gates().offReason(s) });
	return instance;
}

export function registerOrdersIpc(): void {
	handle(ordersChannels.list, (input) => orders().list(input?.filter ?? "active"));
	handle(ordersChannels.create, (input) => {
		const o = orders().create(input);
		// The first order for a service starts its kill rule trial (TASK-076).
		serviceTrials().noteOrder(o);
		return o;
	});
	handle(ordersChannels.update, (input) => orders().update(input));
	handle(ordersChannels.pay, ({ id, amountPkr, method }) => orders().pay(id, amountPkr, method));
	handle(ordersChannels.removePayment, ({ paymentId }) => orders().removePayment(paymentId));
	handle(ordersChannels.check, ({ id, item, ticked }) => orders().check(id, item, ticked));
	handle(ordersChannels.deliver, ({ id }) => orders().deliver(id));
	handle(ordersChannels.cancel, ({ id }) => orders().cancel(id));
	handle(ordersChannels.counts, () => orders().counts());
	handle(ordersChannels.keepFiles, ({ id, keep }) => {
		customerFiles().setKeep(id, keep);
		return orders().get(id);
	});
	handle(ordersChannels.filesDue, () => customerFiles().due());
	handle(ordersChannels.deleteFiles, ({ ids }) => {
		const r = customerFiles().deleteDue(ids);
		for (const d of r.deleted) writeLog("privacy", "info", `customer files deleted by the owner: order ${d.orderId}, ${d.count} files, ${d.bytes} bytes`);
		return r;
	});
	// Money the owner recorded today counts as income on the Dashboard.
	registerDashboardSource("incomePkr", (day) => orders().incomeOn(day));
}
