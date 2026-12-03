import { servicesChannels } from "@shared/ipc/services";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { createServiceTrials, type ServiceTrials } from "../orders/services";
import { gates } from "./gates";
import { notifyOrdersChanged } from "./orders";
import { handle } from "./register";

let instance: ServiceTrials | null = null;

/** Kill rule trials (TASK-076). A change tells the Local Services page, the same as an order change. */
export function serviceTrials(): ServiceTrials {
	instance ??= createServiceTrials({ repos, db, onChange: notifyOrdersChanged, offReason: (s) => gates().offReason(s) });
	return instance;
}

export function registerServicesIpc(): void {
	handle(servicesChannels.list, () => serviceTrials().list());
	handle(servicesChannels.start, ({ service }) => serviceTrials().start(service));
	handle(servicesChannels.chat, ({ service, delta }) => serviceTrials().chat(service, delta));
	handle(servicesChannels.stop, ({ service, how }) => serviceTrials().stop(service, how));
}
